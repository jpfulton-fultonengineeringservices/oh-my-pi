import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getSessionRouteStats } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { MAIN_AGENT_ID, type AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { SessionRouteSample } from "@oh-my-pi/pi-coding-agent/session/route-stats";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";

function tempRoot(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-route-stats-"));
	return path.join(dir, "root.jsonl");
}

function sample(overrides: Partial<SessionRouteSample> = {}): SessionRouteSample {
	return {
		t: 1_000,
		route: "litellm/cluster/model-a",
		outputTokens: 100,
		cost: 0.01,
		durationMs: 1_000,
		tokPerSec: 100,
		...overrides,
	};
}

function ref(
	id: string,
	overrides: {
		parentId?: string;
		sessionFile?: string | null;
		kind?: "advisor";
		liveSamples?: readonly SessionRouteSample[];
	} = {},
): AgentRef {
	const liveSamples = overrides.liveSamples;
	return {
		id,
		generation: 1,
		displayName: id,
		kind: overrides.kind ?? (id === MAIN_AGENT_ID ? ("main" as const) : ("sub" as const)),
		parentId: overrides.parentId ?? (id === MAIN_AGENT_ID ? undefined : MAIN_AGENT_ID),
		status: "parked",
		session:
			liveSamples !== undefined
				? ({ sessionManager: { getRouteSamples: () => liveSamples } } as unknown as AgentRef["session"])
				: null,
		sessionFile: overrides.sessionFile ?? (id === MAIN_AGENT_ID ? null : null),
		createdAt: Date.now(),
		lastActivity: Date.now(),
	};
}

function mainManager(samples: readonly SessionRouteSample[], file: string | undefined, sid = "root-session") {
	return {
		getSessionId: () => sid,
		getSessionFile: () => file,
		getRouteSamples: () => samples,
	};
}

function writeChildTranscript(file: string, provider: string, model: string, output: number, cost: number): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const timestamp = 2_000;
	const lines = [
		JSON.stringify({
			type: "session",
			id: path.basename(file, ".jsonl"),
			timestamp: new Date(timestamp).toISOString(),
			cwd: os.tmpdir(),
		}),
		JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: new Date(timestamp).toISOString(),
			message: {
				role: "assistant",
				content: [],
				api: "openai-completions",
				provider,
				model,
				servedModel: "served-persisted",
				timestamp,
				duration: 1_000,
				usage: {
					input: 1,
					output,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: output + 1,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
				},
				stopReason: "stop",
			},
		}),
	];
	fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
}

describe("getSessionRouteStats", () => {
	it("aggregates main-only samples and omits samples unless requested", () => {
		const rootFile = tempRoot();
		const stats = getSessionRouteStats({
			refs: [],
			observers: new SessionObserverRegistry(),
			rootSessionFile: rootFile,
			mainSessionManager: mainManager(
				[sample({ t: 1_000, outputTokens: 100, durationMs: 1_000, tokPerSec: 100, cost: 0.01 })],
				rootFile,
			),
		});
		expect(stats.rootSessionId).toBe("root-session");
		expect(stats.complete).toBe(true);
		expect(stats.requests).toBe(1);
		expect(stats.totalCost).toBeCloseTo(0.01, 12);
		expect(stats.samples).toBeUndefined();
		expect(stats.tokPerSec).toMatchObject({ count: 1, mean: 100, median: 100 });
		expect(stats.routes).toHaveLength(1);
		expect(stats.routes[0].route).toBe("litellm/cluster/model-a");
		expect(stats.routes[0].byKind).toEqual([{ kind: "main", requests: 1, totalCost: 0.01 }]);
	});

	it("returns samples when includeSamples is true", () => {
		const rootFile = tempRoot();
		const stats = getSessionRouteStats({
			refs: [],
			observers: new SessionObserverRegistry(),
			rootSessionFile: rootFile,
			mainSessionManager: mainManager([sample()], rootFile),
			includeSamples: true,
		});
		expect(stats.samples).toHaveLength(1);
		expect(stats.samples![0].kind).toBe("main");
	});

	it("includes live child, root advisor, and child advisor with correct kinds, deduping by session file", () => {
		const rootFile = tempRoot();
		const artifactsDir = rootFile.slice(0, -".jsonl".length);
		const childFile = path.join(artifactsDir, "Child.jsonl");
		const rootAdvisorFile = path.join(artifactsDir, "__advisor.jsonl");
		const childAdvisorFile = path.join(artifactsDir, "Child", "__advisor.jsonl");
		const stats = getSessionRouteStats({
			refs: [
				ref("Child", {
					sessionFile: childFile,
					liveSamples: [sample({ route: "litellm/child-route", cost: 0.02, tokPerSec: 200 })],
				}),
				// Same sessionFile as Child — deduped.
				ref("ChildDup", {
					sessionFile: childFile,
					liveSamples: [sample({ route: "litellm/dup-route", cost: 9 })],
				}),
				ref(`${MAIN_AGENT_ID}/advisor`, {
					kind: "advisor",
					parentId: MAIN_AGENT_ID,
					sessionFile: rootAdvisorFile,
					liveSamples: [sample({ route: "litellm/root-advisor-route", cost: 0.04 })],
				}),
				ref("Child/advisor", {
					kind: "advisor",
					parentId: "Child",
					sessionFile: childAdvisorFile,
					liveSamples: [sample({ route: "litellm/child-advisor-route", cost: 0.08 })],
				}),
			],
			observers: new SessionObserverRegistry(),
			rootSessionFile: rootFile,
			mainSessionManager: mainManager([sample({ cost: 0.01 })], rootFile),
		});
		expect(stats.complete).toBe(true);
		expect(stats.requests).toBe(4);
		expect(stats.totalCost).toBeCloseTo(0.15, 12);

		const byRoute = new Map(stats.routes.map(r => [r.route, r]));
		expect(byRoute.get("litellm/cluster/model-a")!.byKind).toEqual([{ kind: "main", requests: 1, totalCost: 0.01 }]);
		expect(byRoute.get("litellm/child-route")!.byKind).toEqual([{ kind: "subagent", requests: 1, totalCost: 0.02 }]);
		expect(byRoute.get("litellm/root-advisor-route")!.byKind).toEqual([
			{ kind: "advisor", requests: 1, totalCost: 0.04 },
		]);
		expect(byRoute.get("litellm/child-advisor-route")!.byKind).toEqual([
			{ kind: "advisor", requests: 1, totalCost: 0.08 },
		]);
		expect(byRoute.get("litellm/dup-route")).toBeUndefined();
	});

	it("parses a persisted child transcript and counts its assistant turns", () => {
		const rootFile = tempRoot();
		const artifactsDir = rootFile.slice(0, -".jsonl".length);
		const childFile = path.join(artifactsDir, "Persisted.jsonl");
		writeChildTranscript(childFile, "litellm", "cluster/persisted", 250, 0.05);
		const stats = getSessionRouteStats({
			refs: [ref("Persisted", { sessionFile: childFile })],
			observers: new SessionObserverRegistry(),
			rootSessionFile: rootFile,
			mainSessionManager: mainManager([sample()], rootFile),
			includeSamples: true,
		});
		expect(stats.complete).toBe(true);
		expect(stats.requests).toBe(2);
		const persisted = stats.routes.find(r => r.route === "litellm/cluster/persisted")!;
		expect(persisted.requests).toBe(1);
		expect(persisted.totalCost).toBeCloseTo(0.05, 12);
		expect(persisted.servedModels).toEqual([{ servedModel: "served-persisted", requests: 1, totalCost: 0.05 }]);
		expect(persisted.tokPerSec).toMatchObject({ count: 1, median: 250 });
		expect(stats.samples!.some(s => s.kind === "subagent" && s.route === "litellm/cluster/persisted")).toBe(true);
	});

	it("marks the snapshot incomplete when a persisted child file cannot be read", () => {
		const rootFile = tempRoot();
		const artifactsDir = rootFile.slice(0, -".jsonl".length);
		const missingFile = path.join(artifactsDir, "Missing.jsonl");
		const readableFile = path.join(artifactsDir, "Readable.jsonl");
		writeChildTranscript(readableFile, "litellm", "cluster/readable", 100, 0.03);
		const stats = getSessionRouteStats({
			refs: [ref("Missing", { sessionFile: missingFile }), ref("Readable", { sessionFile: readableFile })],
			observers: new SessionObserverRegistry(),
			rootSessionFile: rootFile,
			mainSessionManager: mainManager([sample()], rootFile),
		});
		expect(stats.complete).toBe(false);
		expect(stats.routes.find(r => r.route === "litellm/cluster/readable")?.requests).toBe(1);
	});

	it("counts live advisor samples and dedupes them against a persisted advisor ref", () => {
		const rootFile = tempRoot();
		const artifactsDir = rootFile.slice(0, -".jsonl".length);
		const advisorFile = path.join(artifactsDir, "__advisor.jsonl");
		writeChildTranscript(advisorFile, "litellm", "auto/chat-economy", 120, 0.07);
		const liveAdvisorSample = sample({
			t: 2_000,
			route: "litellm/auto/chat-economy",
			outputTokens: 120,
			cost: 0.07,
			durationMs: 1_000,
			tokPerSec: 120,
		});
		const stats = getSessionRouteStats({
			refs: [
				ref(`${MAIN_AGENT_ID}/advisor`, { parentId: MAIN_AGENT_ID, kind: "advisor", sessionFile: advisorFile }),
			],
			observers: new SessionObserverRegistry(),
			rootSessionFile: rootFile,
			mainSessionManager: mainManager([], rootFile),
			advisorSamples: [liveAdvisorSample],
			includeSamples: true,
		});
		expect(stats.complete).toBe(true);
		expect(stats.requests).toBe(1);
		expect(stats.routes).toHaveLength(1);
		expect(stats.routes[0].route).toBe("litellm/auto/chat-economy");
		expect(stats.routes[0].byKind).toEqual([{ kind: "advisor", requests: 1, totalCost: 0.07 }]);
		expect(stats.samples?.filter(s => s.kind === "advisor")).toHaveLength(1);
	});
});
