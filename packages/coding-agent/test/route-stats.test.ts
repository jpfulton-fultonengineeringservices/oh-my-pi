import { describe, expect, it } from "bun:test";
import {
	aggregateRouteSamples,
	collectRouteSamples,
	routeKey,
	routeSampleFromEntry,
	seriesStats,
	tokPerSecFor,
} from "@oh-my-pi/pi-coding-agent/session/route-stats";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

let nextId = 0;

function assistantEntry(options: {
	provider?: string;
	model?: string;
	servedModel?: string;
	timestamp?: number;
	duration?: number;
	completedAt?: number;
	output?: number;
	cost?: number;
	usage?: unknown;
}): SessionEntry {
	const message = {
		role: "assistant" as const,
		content: [] as unknown[],
		api: "openai-completions",
		provider: options.provider ?? "litellm",
		model: options.model ?? "cluster/model-a",
		servedModel: options.servedModel,
		timestamp: options.timestamp ?? 1_000,
		duration: options.duration,
		completedAt: options.completedAt,
		usage:
			"usage" in options
				? options.usage
				: {
						input: 10,
						output: options.output ?? 100,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 110,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: options.cost ?? 0.01 },
					},
		stopReason: "stop",
	};
	return {
		type: "message",
		id: `e${nextId++}`,
		parentId: null,
		timestamp: new Date(message.timestamp).toISOString(),
		message,
	} as unknown as SessionEntry;
}

describe("seriesStats", () => {
	it("returns null for an empty series", () => {
		expect(seriesStats([])).toBeNull();
	});

	it("computes odd-count median and population variance", () => {
		const stats = seriesStats([1, 2, 3])!;
		expect(stats.count).toBe(3);
		expect(stats.mean).toBe(2);
		expect(stats.median).toBe(2);
		expect(stats.min).toBe(1);
		expect(stats.max).toBe(3);
		expect(stats.variance).toBeCloseTo(2 / 3, 12);
		expect(stats.stddev).toBeCloseTo(Math.sqrt(2 / 3), 12);
	});

	it("averages the two middle values for even count", () => {
		const stats = seriesStats([4, 1, 3, 2])!;
		expect(stats.median).toBe(2.5);
		expect(stats.mean).toBe(2.5);
		expect(stats.variance).toBeCloseTo(1.25, 12);
	});
});

describe("routeKey", () => {
	it("joins provider and model with a slash", () => {
		expect(routeKey("litellm", "cluster/qwen")).toBe("litellm/cluster/qwen");
	});
});

describe("tokPerSecFor", () => {
	it("returns null below the 50 ms duration floor", () => {
		expect(tokPerSecFor(100, 49, 1_000, undefined)).toBeNull();
		expect(tokPerSecFor(100, 25, 1_000, 1_049)).toBeNull();
	});

	it("measures from duration when it clears the floor", () => {
		expect(tokPerSecFor(100, 50, 0, undefined)).toBe(2_000);
		expect(tokPerSecFor(100, 1_000, 0, undefined)).toBe(100);
	});

	it("falls back to completedAt - timestamp", () => {
		expect(tokPerSecFor(100, undefined, 1_000, 1_500)).toBe(200);
	});

	it("returns null when no output tokens were produced", () => {
		expect(tokPerSecFor(0, 1_000, 0, undefined)).toBeNull();
	});
});

describe("routeSampleFromEntry", () => {
	it("skips model_usage entries, non-assistant messages, and missing usage", () => {
		const modelUsage = {
			type: "model_usage",
			id: "mu1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			purpose: "title",
			provider: "litellm",
			model: "m",
		} as unknown as SessionEntry;
		expect(routeSampleFromEntry(modelUsage)).toBeUndefined();

		const toolResult = {
			type: "message",
			id: "tr1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { role: "toolResult", toolCallId: "c1", toolName: "ping", content: [], isError: false, timestamp: 1 },
		} as unknown as SessionEntry;
		expect(routeSampleFromEntry(toolResult)).toBeUndefined();

		expect(routeSampleFromEntry(assistantEntry({ usage: undefined }))).toBeUndefined();
	});

	it("reduces a well-formed assistant turn", () => {
		const sample = routeSampleFromEntry(
			assistantEntry({
				provider: "litellm",
				model: "cluster/qwen",
				servedModel: "served-qwen",
				timestamp: 5_000,
				output: 250,
				duration: 2_500,
				cost: 0.04,
			}),
		)!;
		expect(sample).toEqual({
			t: 5_000,
			route: "litellm/cluster/qwen",
			servedModel: "served-qwen",
			outputTokens: 250,
			cost: 0.04,
			durationMs: 2_500,
			tokPerSec: 100,
		});
	});

	it("omits servedModel and durationMs when absent", () => {
		const sample = routeSampleFromEntry(assistantEntry({ timestamp: 1_000, output: 10 }))!;
		expect(sample.servedModel).toBeUndefined();
		expect(sample.durationMs).toBeUndefined();
		expect(sample.tokPerSec).toBeNull();
	});
});

describe("collectRouteSamples", () => {
	it("tags each sample with its kind", () => {
		const entries = [assistantEntry({ timestamp: 1_000, duration: 500 })];
		const samples = collectRouteSamples(entries, "subagent");
		expect(samples).toHaveLength(1);
		expect(samples[0].kind).toBe("subagent");
	});
});

describe("aggregateRouteSamples", () => {
	const samples = [
		...collectRouteSamples(
			[
				assistantEntry({ timestamp: 1_000, output: 100, duration: 1_000, cost: 0.01, servedModel: "served-a" }),
				assistantEntry({ timestamp: 2_000, output: 200, duration: 4_000, cost: 0.03, servedModel: "served-b" }),
			],
			"main",
		),
		...collectRouteSamples(
			[
				assistantEntry({
					provider: "openai",
					model: "gpt-x",
					timestamp: 3_000,
					output: 80,
					duration: 1_000,
					cost: 0.02,
				}),
			],
			"advisor",
		),
	];

	it("groups routes, served models, kinds and totals", () => {
		const result = aggregateRouteSamples(samples);
		expect(result.requests).toBe(3);
		expect(result.totalCost).toBeCloseTo(0.06, 12);
		expect(result.routes.map(r => r.route)).toEqual(["litellm/cluster/model-a", "openai/gpt-x"]);

		const routeA = result.routes[0];
		expect(routeA.requests).toBe(2);
		expect(routeA.totalCost).toBeCloseTo(0.04, 12);
		expect(routeA.tokPerSec).toMatchObject({ count: 2, mean: 75, median: 75, min: 50, max: 100 });
		expect(routeA.tokPerSec!.stddev).toBeCloseTo(25, 10);
		expect(routeA.tokPerSec!.variance).toBeCloseTo(625, 8);
		expect(routeA.costPerRequest!.count).toBe(2);
		expect(routeA.costPerRequest!.mean).toBeCloseTo(0.02, 12);
		expect(routeA.costPerRequest!.median).toBeCloseTo(0.02, 12);
		expect(routeA.servedModels.map(s => s.servedModel)).toEqual(["served-b", "served-a"]);
		expect(routeA.unattributedServed).toBe(0);
		expect(routeA.byKind).toEqual([{ kind: "main", requests: 2, totalCost: 0.04 }]);

		const routeB = result.routes[1];
		expect(routeB.servedModels).toEqual([]);
		expect(routeB.unattributedServed).toBe(1);
		expect(routeB.byKind).toEqual([{ kind: "advisor", requests: 1, totalCost: 0.02 }]);

		expect(result.tokPerSec!.count).toBe(3);
		expect(result.tokPerSec!.median).toBe(80);
		expect(result.tokPerSec!.min).toBe(50);
		expect(result.tokPerSec!.max).toBe(100);
	});
});
