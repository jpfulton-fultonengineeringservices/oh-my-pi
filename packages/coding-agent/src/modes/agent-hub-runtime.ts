import * as fs from "node:fs";
import type { AgentHubDeps, AgentHubRemote } from "@oh-my-pi/pi-tui/overlays/agent-hub";
import type { AgentRecordLike } from "@oh-my-pi/pi-tui/overlays/agent-hub-types";
import { type AgentCostSnapshot, aggregateCost } from "@oh-my-pi/pi-tui/overlays/agent-hub-projection";
import type { AgentTranscriptSource } from "@oh-my-pi/pi-tui/overlays/agent-transcript-viewer";
import type { ObservableSession, SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import { AgentActivityIndex } from "../activity";
import { getRoleInfo } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { IrcBus, type IrcBusApi } from "../irc/bus";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import { registerPersistedSubagents, sessionFileBelongsToRoot } from "../registry/persisted-agents";
import { normalizeAssistantUsage, parseSessionEntries } from "../session/session-loader";
import type { UsageStatistics } from "../session/session-entries";
import type { SessionTreeUsage, SessionTreeUsageNode } from "../extensibility/extensions/types";

/** Filesystem and parser used by local and host-backed transcript viewers. */
export const agentTranscriptSource: AgentTranscriptSource = {
	fs,
	parseEntries: text => {
		const entries = parseSessionEntries(text).filter(
			entry => entry.type === "message" || entry.type === "model_change",
		);
		for (const entry of entries) {
			if (entry.type === "message" && entry.message.role === "assistant") normalizeAssistantUsage(entry.message);
		}
		return entries;
	},
};

/** Host services used by the roster, without exposing runtime implementation to tui. */
export function createAgentHubRuntime(
	options: {
		registry?: AgentRegistryApi;
		lifecycle?: AgentLifecycleApi;
		irc?: IrcBusApi;
		activity?: AgentActivityIndex;
		remote?: AgentHubRemote;
		settings?: Settings;
		sessionFile?: string | null;
	} = {},
): Pick<
	AgentHubDeps<AgentRef>,
	| "registry"
	| "inSession"
	| "lifecycle"
	| "irc"
	| "activity"
	| "manageActivityLive"
	| "transcript"
	| "loadPersisted"
	| "getRoleInfo"
> {
	const registry = options.registry ?? AgentRegistry.global();
	const rootSessionFile = options.sessionFile?.endsWith(".jsonl") ? options.sessionFile : undefined;
	const copied = new Set<AgentRecordLike>();
	return {
		registry,
		// Local roster only: a collab guest mirrors the host's registry, whose
		// transcript paths never sit under the guest's replica session.
		inSession:
			rootSessionFile && !options.remote
				? ref => !ref.sessionFile || sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile) || copied.has(ref)
				: undefined,
		lifecycle: () => options.lifecycle ?? AgentLifecycleManager.global(),
		irc: options.irc ?? IrcBus.global(),
		activity: options.activity ?? new AgentActivityIndex({ remote: options.remote }),
		manageActivityLive: !options.activity,
		transcript: agentTranscriptSource,
		loadPersisted: shouldContinue =>
			registerPersistedSubagents(registry, options.sessionFile, {
				shouldContinue,
				onCopiedRef: ref => copied.add(ref),
			}),
		getRoleInfo: options.settings ? role => getRoleInfo(role, options.settings!) : undefined,
	};
}

/**
 * Agent Hub cost total for the main session's subagent tree (descendants
 * included). Excludes the main session's own advisors, which the status line
 * bills separately. Refs with a transcript count only inside `rootSessionFile`'s
 * artifacts tree (the process-global registry keeps earlier sessions' agents);
 * file-less refs count only while this session's observer tracks them.
 */
export function sumSubagentTreeCost(args: {
	refs: readonly AgentRef[];
	observers: SessionObserverRegistry;
	rootSessionFile: string | undefined;
	sessionCosts: WeakMap<object, AgentCostSnapshot>;
}): number {
	const { observers, rootSessionFile, sessionCosts } = args;
	const rows: AgentRef[] = [];
	const observedById = new Map<string, ObservableSession>();
	for (const ref of args.refs) {
		if (ref.id === MAIN_AGENT_ID) continue;
		if (ref.kind === "advisor" && (ref.parentId ?? MAIN_AGENT_ID) === MAIN_AGENT_ID) continue;
		const observed = observers.getSession(ref.id);
		const inTree = ref.sessionFile
			? rootSessionFile !== undefined && sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile)
			: observed !== undefined;
		if (!inTree) continue;
		rows.push(ref);
		if (observed) observedById.set(ref.id, observed);
	}
	return aggregateCost({ rows, observedById, sessionCosts });
}

/** Read the direct cost from a live session handle: cost - subagentCost. */
function readLiveDirectCost(
	usage: UsageStatistics,
): { cost: number; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } } | undefined {
	const direct = usage.cost - usage.subagentCost;
	if (!Number.isFinite(direct) || direct < 0) return undefined;
	return {
		cost: direct,
		tokens: {
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead,
			cacheWrite: usage.cacheWrite,
		},
	};
}

/**
 * Build a tree-shaped usage snapshot for the full session tree (root + children + advisors).
 *
 * This is the single authority for tree cost. Callers must not maintain their own
 * cost accumulators alongside this; the gateway feed is metadata-only.
 */
export function getSessionTreeUsage(args: {
	refs: readonly AgentRef[];
	observers: SessionObserverRegistry;
	rootSessionFile: string | undefined;
	sessionCosts: WeakMap<object, AgentCostSnapshot>;
	mainSessionManager: {
		getUsageStatistics(): UsageStatistics;
		getSessionId(): string;
		getSessionFile(): string | undefined;
	};
	mainAdvisorCost: number;
	epoch: number;
}): SessionTreeUsage {
	const { refs, observers, rootSessionFile, sessionCosts, mainSessionManager, mainAdvisorCost, epoch } = args;
	const nodes: SessionTreeUsageNode[] = [];
	const seenSessionFiles = new Set<string>();
	let complete = true;

	// --- Main session node ---
	const mainUsage = mainSessionManager.getUsageStatistics();
	const mainDirect = readLiveDirectCost(mainUsage);
	const rootSessionId = mainSessionManager.getSessionId();
	const rootSessionFileResolved = mainSessionManager.getSessionFile();
	nodes.push({
		id: MAIN_AGENT_ID,
		parentId: undefined,
		kind: "main",
		directCost: mainDirect?.cost,
		directTokens: mainDirect?.tokens,
		live: true,
	});
	if (!mainDirect) complete = false;
	if (rootSessionFileResolved) seenSessionFiles.add(rootSessionFileResolved);

	// --- Child nodes (subagents) ---
	for (const ref of refs) {
		if (ref.id === MAIN_AGENT_ID) continue;
		if (ref.kind === "advisor" && (ref.parentId ?? MAIN_AGENT_ID) === MAIN_AGENT_ID) continue;
		const observed = observers.getSession(ref.id);
		const inTree = ref.sessionFile
			? rootSessionFile !== undefined && sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile)
			: observed !== undefined;
		if (!inTree) continue;
		// Dedupe by sessionFile
		if (ref.sessionFile && seenSessionFiles.has(ref.sessionFile)) continue;
		if (ref.sessionFile) seenSessionFiles.add(ref.sessionFile);

		let directCost: number | undefined;
		let directTokens: SessionTreeUsageNode["directTokens"] | undefined;
		let live = ref.session !== null;

		if (observed) {
			// Live child — read direct cost from the ref's session handle.
			// Observability is evidence of liveness; the actual handle is on ref.session.
			const handle = ref.session;
			if (handle?.sessionManager) {
				const usage = handle.sessionManager.getUsageStatistics();
				const d = readLiveDirectCost(usage);
				if (d) {
					directCost = d.cost;
					directTokens = d.tokens;
				}
			}
		}
		if (directCost === undefined) {
			// Fall back to cached or persisted history cost
			const cached = sessionCosts.get(ref);
			if (cached?.cost !== undefined) {
				directCost = cached.cost;
			} else if (ref.history?.directCost !== undefined) {
				directCost = ref.history.directCost;
				live = false;
			}
		}
		if (directCost === undefined) complete = false;

		nodes.push({
			id: ref.id,
			parentId: ref.parentId,
			kind: ref.kind === "advisor" ? "advisor" : "child",
			directCost,
			directTokens,
			live,
		});
	}

	// --- Advisor nodes ---
	// Root-level advisors (parentId === undefined or MAIN_AGENT_ID)
	const advisorIds = new Set<string>();
	for (const ref of refs) {
		if (ref.id === MAIN_AGENT_ID) continue;
		if (ref.kind !== "advisor") continue;
		const parentIsRoot = !ref.parentId || ref.parentId === MAIN_AGENT_ID;
		if (!parentIsRoot) continue; // Child advisors are folded into their owning child's cost
		// Skip if this advisor's sessionFile was already counted
		if (ref.sessionFile && seenSessionFiles.has(ref.sessionFile)) continue;
		if (ref.sessionFile) seenSessionFiles.add(ref.sessionFile);
		if (advisorIds.has(ref.id)) continue;
		advisorIds.add(ref.id);

		let directCost: number | undefined;
		let directTokens: SessionTreeUsageNode["directTokens"] | undefined;
		let live = ref.session !== null;

		if (live && ref.session) {
			const usage = ref.session.sessionManager.getUsageStatistics();
			const d = readLiveDirectCost(usage);
			if (d) {
				directCost = d.cost;
				directTokens = d.tokens;
			}
		}
		if (directCost === undefined) {
			const cached = sessionCosts.get(ref);
			if (cached?.cost !== undefined) {
				directCost = cached.cost;
			} else if (ref.history?.directCost !== undefined) {
				directCost = ref.history.directCost;
				live = false;
			}
		}
		// Also check main session advisor cost if no ref-based advisor was found for the root
		if (directCost === undefined && ref.id === `${MAIN_AGENT_ID}/advisor` && mainAdvisorCost > 0) {
			directCost = mainAdvisorCost;
		}
		if (directCost === undefined) complete = false;

		nodes.push({
			id: ref.id,
			parentId: ref.parentId ?? MAIN_AGENT_ID,
			kind: "advisor",
			directCost,
			directTokens,
			live,
		});
	}

	// If no root advisor ref was found in the registry but mainAdvisorCost > 0, emit a synthetic node
	if (advisorIds.size === 0 && mainAdvisorCost > 0) {
		nodes.push({
			id: `${MAIN_AGENT_ID}/advisor`,
			parentId: MAIN_AGENT_ID,
			kind: "advisor",
			directCost: mainAdvisorCost,
			live: true,
		});
	}

	return {
		rootSessionId,
		rootSessionFile: rootSessionFileResolved,
		epoch,
		complete,
		nodes,
	};
}
