import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { getSessionTreeUsage } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { MAIN_AGENT_ID, type AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";

/** Resolved root session file — children live in the artifacts dir (stem minus .jsonl). */
const rootFile = path.resolve("sessions", "root.jsonl");
const artifactsDir = rootFile.slice(0, -".jsonl".length);

function ref(
	id: string,
	overrides: {
		parentId?: string;
		sessionFile?: string | null;
		cost?: number;
		kind?: "advisor";
		session?: AgentRef["session"];
	} = {},
): AgentRef {
	const cost = overrides.cost;
	const metrics = cost === undefined ? undefined : { tokens: 1, requests: 1, tools: 0, cost, durationMs: 0 };
	return {
		id,
		generation: 1,
		displayName: id,
		kind: overrides.kind ?? (id === MAIN_AGENT_ID ? ("main" as const) : ("sub" as const)),
		parentId: overrides.parentId ?? (id === MAIN_AGENT_ID ? undefined : MAIN_AGENT_ID),
		status: overrides.session === undefined ? ("parked" as const) : ("running" as const),
		session: overrides.session ?? null,
		sessionFile: overrides.sessionFile ?? (id === MAIN_AGENT_ID ? rootFile : null),
		createdAt: Date.now(),
		lastActivity: Date.now(),
		history: cost !== undefined ? { directCost: cost, metrics } : undefined,
	};
}

/** A live session handle whose usage statistics the tree snapshot reads cost and tokens from. */
function liveHandle(
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number },
	cost: number,
	subagentCost = 0,
) {
	return {
		sessionManager: {
			getUsageStatistics: () => ({
				input: tokens.input,
				output: tokens.output,
				cacheRead: tokens.cacheRead,
				cacheWrite: tokens.cacheWrite,
				orchestrationInput: 0,
				orchestrationOutput: 0,
				orchestrationCacheRead: 0,
				premiumRequests: 0,
				totalTokens: tokens.input + tokens.output,
				cost,
				subagentCost,
			}),
		},
	} as unknown as AgentRef["session"];
}

function makeMainSessionManager(directCost: number, file: string, sid = "main-session") {
	return {
		getSessionId: () => sid,
		getSessionFile: () => file || undefined,
		getUsageStatistics: () => ({
			input: 10000,
			output: 5000,
			cacheRead: 2000,
			cacheWrite: 500,
			orchestrationInput: 0,
			orchestrationOutput: 0,
			orchestrationCacheRead: 0,
			premiumRequests: 0,
			totalTokens: 17000,
			cost: directCost,
			subagentCost: 0,
			aiuNano: 0,
			aiuUnknownCalls: 0,
		}),
	};
}

/** A registry wired to a fake bus: lifecycle payloads make refs `observed`, which is
 * what the child loop reads live token breakdowns through. */
function observedRegistry(ids: readonly string[]): SessionObserverRegistry {
	const lifecycleListeners: Array<(data: unknown) => void> = [];
	const bus = {
		on: (channel: string, listener: (data: unknown) => void) => {
			// Only the lifecycle channel is exercised; the progress handler would
			// dereference payload.progress.id and reject a lifecycle-shaped payload.
			if (channel === "task:subagent:lifecycle") lifecycleListeners.push(listener);
			return () => {};
		},
	};
	const registry = new SessionObserverRegistry();
	registry.subscribeToEventBus(bus, bus);
	for (const id of ids) {
		for (const listener of lifecycleListeners) {
			listener({ id, agent: "test", description: id, status: "started", index: 0 });
		}
	}
	return registry;
}

describe("getSessionTreeUsage — advisor token accounting", () => {
	it("carries the live root advisor's token breakdown beside its cost", () => {
		const result = getSessionTreeUsage({
			refs: [
				ref(`${MAIN_AGENT_ID}/advisor`, {
					kind: "advisor",
					parentId: MAIN_AGENT_ID,
					session: liveHandle({ input: 800, output: 120, cacheRead: 300, cacheWrite: 0 }, 0.5, 0.1),
				}),
			],
			observers: new SessionObserverRegistry(),
			rootSessionFile: rootFile,
			sessionCosts: new WeakMap(),
			mainSessionManager: makeMainSessionManager(1.0, rootFile),
			mainAdvisorCost: 0,
			epoch: 1,
		});
		const advisor = result.nodes.find(n => n.kind === "advisor");
		expect(advisor).not.toBeUndefined();
		// direct cost excludes the subagent spend the handle reports
		expect(advisor!.directCost).toBe(0.4);
		expect(advisor!.directTokens).toEqual({ input: 800, output: 120, cacheRead: 300, cacheWrite: 0 });
	});

	it("keeps a parked root advisor at cost-only: tokens are a live-handle read, never invented", () => {
		const rootAdvFile = path.join(artifactsDir, "__advisor.jsonl");
		const result = getSessionTreeUsage({
			refs: [
				ref(`${MAIN_AGENT_ID}/advisor`, {
					kind: "advisor",
					parentId: MAIN_AGENT_ID,
					sessionFile: rootAdvFile,
					cost: 0.4,
				}),
			],
			observers: new SessionObserverRegistry(),
			rootSessionFile: rootFile,
			sessionCosts: new WeakMap(),
			mainSessionManager: makeMainSessionManager(1.0, rootFile),
			mainAdvisorCost: 0,
			epoch: 1,
		});
		const advisor = result.nodes.find(n => n.kind === "advisor");
		expect(advisor).not.toBeUndefined();
		expect(advisor!.directCost).toBe(0.4);
		expect(advisor!.directTokens).toBeUndefined();
	});

	it("carries tokens for a child advisor paired to a live subagent through the child loop", () => {
		const result = getSessionTreeUsage({
			refs: [
				ref("Child", {
					parentId: MAIN_AGENT_ID,
					sessionFile: path.join(artifactsDir, "Child.jsonl"),
					session: liveHandle({ input: 500, output: 90, cacheRead: 0, cacheWrite: 0 }, 2.0),
				}),
				ref("Child/advisor", {
					kind: "advisor",
					parentId: "Child",
					sessionFile: path.join(artifactsDir, "Child", "__advisor.jsonl"),
					session: liveHandle({ input: 111, output: 22, cacheRead: 7, cacheWrite: 3 }, 0.1),
				}),
			],
			observers: observedRegistry(["Child", "Child/advisor"]),
			rootSessionFile: rootFile,
			sessionCosts: new WeakMap(),
			mainSessionManager: makeMainSessionManager(1.0, rootFile),
			mainAdvisorCost: 0,
			epoch: 1,
		});
		const childAdvisor = result.nodes.find(n => n.id === "Child/advisor");
		expect(childAdvisor).not.toBeUndefined();
		expect(childAdvisor!.kind).toBe("advisor");
		expect(childAdvisor!.directTokens).toEqual({ input: 111, output: 22, cacheRead: 7, cacheWrite: 3 });
		const child = result.nodes.find(n => n.id === "Child");
		expect(child!.directTokens).toEqual({ input: 500, output: 90, cacheRead: 0, cacheWrite: 0 });
	});

	it("leaves the synthetic mainAdvisorCost node cost-only when no advisor ref exists", () => {
		const result = getSessionTreeUsage({
			refs: [],
			observers: new SessionObserverRegistry(),
			rootSessionFile: rootFile,
			sessionCosts: new WeakMap(),
			mainSessionManager: makeMainSessionManager(1.0, rootFile),
			mainAdvisorCost: 0.35,
			epoch: 1,
		});
		const advisor = result.nodes.find(n => n.kind === "advisor");
		expect(advisor).not.toBeUndefined();
		expect(advisor!.directCost).toBe(0.35);
		expect(advisor!.directTokens).toBeUndefined();
	});
});
