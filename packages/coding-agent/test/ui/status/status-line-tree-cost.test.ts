/**
 * The `cost` segment's session-tree-authority branch (fork rebase-v19.7.1):
 * while no subagent is focused and the tree snapshot carries a main cost, the
 * billing summary is built from the snapshot's main/children/advisor sums —
 * not from the session's usage stats — and an incomplete snapshot is marked
 * with the `≥` lower-bound prefix.
 */
import { describe, expect, it } from "bun:test";
import type { StatusFacts } from "../../../src/ui/status/facts";
import { effectiveStatusSettings, segmentView } from "../../../src/ui/status/segments";

/** Minimal facts: the cost segment reads usage.premiumRequests and the billing fields only. */
function treeFacts(overrides: Partial<StatusFacts> = {}): StatusFacts {
	return {
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, premiumRequests: 0, cost: 0.99 },
		usingSubscription: false,
		context: { tokens: 0, window: 0, percent: null },
		autoCompact: false,
		cwd: "/work",
		now: 0,
		subagents: 0,
		jobs: 0,
		activeMs: 0,
		hooks: [],
		...overrides,
	};
}

function costText(facts: StatusFacts): string | undefined {
	const settings = effectiveStatusSettings({ preset: "custom", sessionAccent: false, leftSegments: ["cost"] });
	return segmentView("cost", facts, settings)
		?.spans.map(part => part.t)
		.join("");
}

describe("status line cost segment tree authority", () => {
	it("bills from the tree snapshot when complete, without the ≥ marker", () => {
		expect(
			costText(treeFacts({ treeMainCost: 1.5, treeChildrenCost: 0.25, treeAdvisorCost: 0.1, treeComplete: true })),
		).toBe("$1.50 (+0.25) + 👁 0.10");
	});

	it("marks an incomplete tree snapshot with the ≥ lower-bound prefix", () => {
		expect(
			costText(treeFacts({ treeMainCost: 1.5, treeChildrenCost: 0.25, treeAdvisorCost: 0.1, treeComplete: false })),
		).toBe("≥ $1.50 (+0.25) + 👁 0.10");
	});

	it("keeps the usage-stats billing while a subagent is focused", () => {
		// The tree numbers must not drive the text: the session's own usage.cost does.
		expect(
			costText(
				treeFacts({
					focusedAgentId: "sub-1",
					treeMainCost: 1.5,
					treeChildrenCost: 0.25,
					treeAdvisorCost: 0.1,
					treeComplete: false,
				}),
			),
		).toBe("$0.99");
	});

	it("folds the advisor tree cost into the billing summary", () => {
		const text = costText(treeFacts({ treeMainCost: 1.5, treeComplete: true, treeAdvisorCost: 0.1 }));
		expect(text).toContain("👁 0.10");
		expect(text).toBe("$1.50 + 👁 0.10");
	});

	it("suppresses the legacy billing when the tree snapshot bills nothing", () => {
		// Single authority: a taken tree branch with no billable amounts shows no segment,
		// even though the session's usage.stats carry a cost.
		expect(costText(treeFacts({ treeMainCost: 0, treeComplete: true }))).toBeUndefined();
	});
});
