import { beforeAll, describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { renderSegment } from "../src/status-line/segments";
import type { SegmentContext } from "../src/status-line/types";
import { initTheme } from "../src/theme";

beforeAll(async () => {
	await initTheme();
});

interface CostCtxOptions {
	cost?: number;
	/** Task-result portion of `cost`. */
	subagentCost?: number;
	subagentTreeCost?: number;
	advisorCost?: number;
	model?: Model;
	now?: Date;
	usingSubscription?: boolean;
	premiumRequests?: number;
	onAdvisorSubscriptionProbe: () => void;
	treeMainCost?: number;
	treeChildrenCost?: number;
	treeAdvisorCost?: number;
	treeComplete?: boolean;
	focusedAgentId?: string;
}

function costCtx(options: CostCtxOptions): SegmentContext {
	return {
		now: options.now,
		usageStats: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			premiumRequests: options.premiumRequests ?? 0,
			cost: options.cost ?? 0,
			subagentCost: options.subagentCost,
			tokensPerSecond: null,
		},
		subagentTreeCost: options.subagentTreeCost,
		treeMainCost: options.treeMainCost,
		treeChildrenCost: options.treeChildrenCost,
		treeAdvisorCost: options.treeAdvisorCost,
		treeComplete: options.treeComplete,
		focusedAgentId: options.focusedAgentId,
		session: {
			state: { model: options.model },
			getAdvisorCost: () => options.advisorCost ?? 0,
			isAdvisorUsingSubscription: () => {
				options.onAdvisorSubscriptionProbe();
				return false;
			},
			modelRegistry: { isUsingSubscription: () => options.usingSubscription ?? false },
		},
	} as unknown as SegmentContext;
}

const baseCtx = costCtx({ onAdvisorSubscriptionProbe: () => {} });
const strip = (s: { content: string }) => stripVTControlCharacters(s.content);

describe("cost status-line segment", () => {
	// Regression for #10129: the advisor-subscription probe walks the full model
	// catalog (getAvailable() → hasAuth per provider → credential-file reads) when
	// no advisors are active. The status line re-renders at the animation cadence
	// while the agent works, so calling it every frame — for a value used only
	// when advisor spend exists — pinned 20-30% CPU on WSL.
	it("does not probe advisor subscription state when there is no advisor cost", () => {
		let probes = 0;
		const ctx = costCtx({ cost: 0.5, advisorCost: 0, onAdvisorSubscriptionProbe: () => probes++ });

		const rendered = renderSegment("cost", ctx);

		expect(probes).toBe(0);
		expect(stripVTControlCharacters(rendered.content)).toContain("$0.50");
	});

	it("still probes advisor subscription state exactly once when advisor cost is present", () => {
		let probes = 0;
		const ctx = costCtx({ cost: 0, advisorCost: 0.25, onAdvisorSubscriptionProbe: () => probes++ });

		const rendered = renderSegment("cost", ctx);

		expect(probes).toBe(1);
		expect(stripVTControlCharacters(rendered.content)).toContain("0.25");
	});

	it("shows the active scheduled tariff without repricing accumulated spend", () => {
		const model: Model = getBundledModel("deepseek", "deepseek-v4-flash");
		const ctx = costCtx({
			cost: 1.25,
			model,
			now: new Date("2026-09-10T03:59:59.999Z"),
			onAdvisorSubscriptionProbe: () => {},
		});
		expect(stripVTControlCharacters(renderSegment("cost", ctx).content)).toBe("$1.25 ↑");
		ctx.now = new Date("2026-09-10T04:00:00Z");
		expect(stripVTControlCharacters(renderSegment("cost", ctx).content)).toBe("$1.25 ↓");

		// History and accumulated spend stay put; only the active model changes.
		const { timeBased: _schedule, ...flatCost } = model.cost;
		ctx.session.state.model = { ...model, provider: "openrouter", cost: flatCost };
		expect(stripVTControlCharacters(renderSegment("cost", ctx).content)).toBe("$1.25");
		expect(ctx.usageStats.cost).toBe(1.25);
	});

	it("shows a scheduled tariff before the first paid request but keeps ordinary zero spend hidden", () => {
		const ctx = costCtx({
			model: getBundledModel("deepseek", "deepseek-v4-flash"),
			now: new Date("2026-09-12T02:00:00Z"),
			onAdvisorSubscriptionProbe: () => {},
		});
		const rendered = renderSegment("cost", ctx);
		expect(rendered.visible).toBe(true);
		expect(stripVTControlCharacters(rendered.content)).toBe("$0.00 ↓");
		const { timeBased: _schedule, ...flatCost } = ctx.session.state.model!.cost;
		ctx.session.state.model = { ...ctx.session.state.model!, cost: flatCost };
		expect(renderSegment("cost", ctx).visible).toBe(false);
	});

	it("keeps the tariff adjacent to primary spend before credits and advisor billing", () => {
		const ctx = costCtx({
			cost: 1.25,
			advisorCost: 0.5,
			premiumRequests: 2,
			usingSubscription: true,
			model: getBundledModel("deepseek", "deepseek-v4-flash"),
			now: new Date("2026-09-10T02:00:00Z"),
			onAdvisorSubscriptionProbe: () => {},
		});
		const rendered = stripVTControlCharacters(renderSegment("cost", ctx).content);
		expect(rendered).toMatch(/1\.25.*↑ ★ 2 \+ .*0\.50/);
		expect(rendered).not.toContain("↓");
	});

	it("splits subagent spend out of the session's own cost", () => {
		const noop = () => {};
		const render = (options: Partial<CostCtxOptions>) =>
			stripVTControlCharacters(
				renderSegment("cost", costCtx({ onAdvisorSubscriptionProbe: noop, ...options })).content,
			);

		// Task results inside `cost` move to the suffix; the `$` is printed once.
		expect(render({ cost: 0.5, subagentCost: 0.12 })).toBe("$0.38 (+0.12)");
		// The tree total (grandchildren, running/async agents) wins when larger.
		expect(render({ cost: 0.5, subagentCost: 0.12, subagentTreeCost: 0.4 })).toBe("$0.38 (+0.40)");
		// A lagging tree total (roster not hydrated yet) never drops below task results.
		expect(render({ cost: 0.5, subagentCost: 0.12, subagentTreeCost: 0.05 })).toBe("$0.38 (+0.12)");
		// Subscription spend keeps the icon only on the session's own amount.
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		expect(render({ cost: 0.38, subagentTreeCost: 0.2, usingSubscription: true, model })).toMatch(
			/0\.38 \(\+0\.20\)$/,
		);
		// No subagent spend: no suffix.
		expect(render({ cost: 0.38 })).toBe("$0.38");
	});

	it("never repeats a billing unit symbol across session and advisor spend", () => {
		const render = (options: Partial<CostCtxOptions>) =>
			stripVTControlCharacters(
				renderSegment("cost", costCtx({ onAdvisorSubscriptionProbe: () => {}, ...options })).content,
			);
		const metered = render({ cost: 0.42, subagentTreeCost: 0.1, advisorCost: 0.08 });
		expect(metered.split("$")).toHaveLength(2);
		expect(metered).toMatch(/^\$0\.42 \(\+0\.10\) \+ .*0\.08/);
		// Differently billed advisor spend keeps its own unit.
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		expect(render({ cost: 0.42, advisorCost: 0.08, usingSubscription: true, model })).toMatch(/\$0\.08/);
	});

	it("uses the tree snapshot when available, showing main children and advisor aggregates", () => {
		const rendered = renderSegment("cost", {
			...baseCtx,
			treeMainCost: 1.0,
			treeChildrenCost: 2.0,
			treeAdvisorCost: 0.4,
			treeComplete: true,
		});
		expect(stripVTControlCharacters(rendered.content)).toMatch(/\+ 👁 0\.40/);
	});

	it("prefixes with ≥ when the tree snapshot is incomplete", () => {
		const rendered = renderSegment("cost", {
			...baseCtx,
			treeMainCost: 0.5,
			treeChildrenCost: 1.5,
			treeComplete: false,
		});
		expect(stripVTControlCharacters(rendered.content)).toMatch(/≥/);
	});

	it("skips the tree snapshot when a subagent is focused", () => {
		const rendered = renderSegment("cost", {
			...baseCtx,
			focusedAgentId: "Sub1",
			treeMainCost: 10.0,
			treeChildrenCost: 20.0,
		});
		// Focused view should not show the main tree's $30 — falls through to legacy path which returns empty
		expect(stripVTControlCharacters(rendered.content)).toBe("");
	});

	it("falls through to legacy arithmetic when tree snapshot is absent", () => {
		const rendered = renderSegment(
			"cost",
			costCtx({ onAdvisorSubscriptionProbe: () => {}, cost: 1.5, subagentCost: 0.5, subagentTreeCost: 0.6 }),
		);
		const cleaned = stripVTControlCharacters(rendered.content);
		expect(cleaned).not.toMatch(/tree unavailable/);
	});
});
