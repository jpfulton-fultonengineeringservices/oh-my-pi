import * as fs from "node:fs";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentHubRemote } from "./view-model/overlays/agent-hub";
import { type AgentCostSnapshot, type AgentTreeSpend, aggregateCost } from "./view-model/overlays/agent-hub-projection";
import type { AgentTranscriptEntry, AgentTranscriptSource } from "./view-model/overlays/agent-transcript-viewer";
import type { ObservableSession, SessionObserverRegistry } from "../task/session-observer-registry";
import { AgentActivityIndex } from "../activity";
import { getRoleInfo } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { IrcBus, type IrcBusApi } from "../irc/bus";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import { isSessionTreeRef, registerPersistedSubagents, sessionFileBelongsToRoot } from "../registry/persisted-agents";
import type { SessionTreeUsage, SessionTreeUsageNode } from "../extensibility/extensions/types";
import { type AiuTotals, sessionAiu } from "../session/aiu-billing";
import type { UsageStatistics } from "../session/session-entries";
import { normalizeAssistantUsage, parseSessionEntries } from "../session/session-loader";
import {
	aggregateRouteSamples,
	collectSessionRouteSamples,
	type RouteKind,
	type RouteRequestSample,
	type SessionRouteSample,
	type SessionRouteStats,
} from "../session/route-stats";
import type { SessionEntry } from "../session/session-entries";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE, isIdleCompactionMarkerInfo } from "../session/compaction/labels";
import { SHAKE_DELTA_TYPE } from "../session/compaction/types";
import { createCompactionMarker } from "../session/transcript/idle-compaction-marker";
import { customMessageEntryMessage } from "../session/transcript/transcript-entry";
import { jobResultOf } from "../session/transcript/tool-execution";
import type { AgentHubProps } from "../ui/overlays/pickers/agent-hub";

/** Filesystem and parser used by local and host-backed transcript viewers. */
export const agentTranscriptSource: AgentTranscriptSource = {
	fs,
	parseEntries: text => {
		const entries: AgentTranscriptEntry[] = [];
		for (const entry of parseSessionEntries(text)) {
			if (entry.type === "message") {
				if (entry.message.role === "assistant") normalizeAssistantUsage(entry.message);
				entries.push(entry);
			} else if (
				entry.type === "compaction" ||
				entry.type === "model_change" ||
				(entry.type === "custom" && jobResultOf(entry))
			) {
				entries.push(entry);
			} else if (
				entry.type === "custom_message" &&
				entry.display !== false &&
				(entry.customType === "handoff" || entry.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE)
			) {
				const message = customMessageEntryMessage(entry);
				if (message) {
					const { id, parentId, timestamp } = entry;
					entries.push({ type: "message", id, parentId, timestamp, message });
				}
			} else if (
				entry.type === "custom" &&
				entry.customType === SHAKE_DELTA_TYPE &&
				isRecord(entry.data) &&
				isIdleCompactionMarkerInfo(entry.data.marker)
			) {
				entries.push({
					type: "message",
					id: entry.id,
					parentId: entry.parentId,
					timestamp: entry.timestamp,
					message: createCompactionMarker(entry.data.marker, entry.timestamp),
				});
			}
		}
		return entries;
	},
};

/** Host services the Agent Hub reads (registry, lifecycle, IRC, activity), plus the transcript source its viewer reads. */
export function createAgentHubRuntime(
	options: {
		registry?: AgentRegistryApi;
		lifecycle?: AgentLifecycleApi;
		irc?: IrcBusApi;
		activity?: AgentActivityIndex;
		remote?: AgentHubRemote;
		settings?: Settings;
		sessionFile?: string | null;
		/** Id of the session whose tree the hub lists; refs whose record names it are in scope. */
		sessionId?: string | null;
	} = {},
): Pick<
	AgentHubProps<AgentRef>,
	"registry" | "inSession" | "lifecycle" | "irc" | "activity" | "manageActivityLive" | "loadPersisted" | "getRoleInfo"
> & { transcript: AgentTranscriptSource } {
	const registry = options.registry ?? AgentRegistry.global();
	const rootSessionFile = options.sessionFile?.endsWith(".jsonl") ? options.sessionFile : undefined;
	const rootSessionId = options.sessionId ?? undefined;
	// Keyed by id and source transcript, not ref identity: reviving a killed copy
	// (`AgentRegistry.reopen`) swaps in a new ref on the same transcript.
	const copied = new Set<string>();
	const copyKey = (ref: { id: string; sessionFile: string | null }): string => `${ref.id}\0${ref.sessionFile}`;
	return {
		registry,
		// Local roster only: a collab guest mirrors the host's registry, whose
		// transcript paths never sit under the guest's replica session. A ref that
		// names this session as its root belongs wherever its transcript lives
		// (a security scan keeps its tree in the security store).
		inSession:
			rootSessionFile && !options.remote
				? ref =>
						(rootSessionId !== undefined && ref.history?.rootSessionId === rootSessionId) ||
						isSessionTreeRef(ref, rootSessionFile) ||
						copied.has(copyKey(ref))
				: undefined,
		lifecycle: () => options.lifecycle ?? AgentLifecycleManager.global(),
		irc: options.irc ?? IrcBus.global(),
		activity: options.activity ?? new AgentActivityIndex({ remote: options.remote }),
		manageActivityLive: !options.activity,
		transcript: agentTranscriptSource,
		loadPersisted: shouldContinue =>
			registerPersistedSubagents(registry, options.sessionFile, {
				shouldContinue,
				onCopiedRef: ref => copied.add(copyKey(ref)),
			}),
		getRoleInfo: options.settings ? role => getRoleInfo(role, options.settings!) : undefined,
	};
}

/**
 * Agent Hub spend (dollars and AI credits) for the main session's subagent tree
 * (descendants included). Excludes the main session's own advisors, which the
 * status line bills separately. With `rootSessionId`, a ref whose record names
 * its main session (`history.rootSessionId`, written at spawn and restore)
 * counts when that is `rootSessionId`, with or without a transcript (a run with
 * no session keeps its subagents' transcripts outside any session tree). Any
 * other ref with a transcript counts only inside `rootSessionFile`'s artifacts
 * tree (the process-global registry keeps earlier sessions' agents); a
 * file-less one counts only while this session's observer tracks it, so
 * without `observers` only transcript-backed refs count.
 */
export function sumSubagentTreeCost(args: {
	refs: readonly AgentRef[];
	observers?: SessionObserverRegistry;
	rootSessionFile: string | undefined;
	/** Id of the main session whose tree is summed; undefined for a subagent's own tree. */
	rootSessionId?: string;
	sessionCosts: WeakMap<object, AgentCostSnapshot>;
}): AgentTreeSpend {
	const { observers, rootSessionFile, rootSessionId, sessionCosts } = args;
	const rows: AgentRef[] = [];
	const observedById = new Map<string, ObservableSession>();
	// Multi-session hosts (ACP, SDK) register each root as `kind: "main"` under
	// its own id, not `MAIN_AGENT_ID`. A root and its advisors are billed apart
	// from the tree, and a root's transcript always belongs to itself. A `main`
	// session that names this tree's root (a security scan) is a member, not a root.
	const mainIds = new Set([MAIN_AGENT_ID]);
	for (const ref of args.refs) {
		if (ref.kind === "main" && (rootSessionId === undefined || ref.history?.rootSessionId !== rootSessionId)) {
			mainIds.add(ref.id);
		}
	}
	for (const ref of args.refs) {
		if (mainIds.has(ref.id)) continue;
		if (ref.kind === "advisor" && mainIds.has(ref.parentId ?? MAIN_AGENT_ID)) continue;
		const observed = observers?.getSession(ref.id);
		const refRootSessionId = ref.history?.rootSessionId;
		const inTree =
			rootSessionId !== undefined && refRootSessionId !== undefined
				? refRootSessionId === rootSessionId
				: ref.sessionFile
					? Boolean(rootSessionFile) && isSessionTreeRef(ref, rootSessionFile)
					: observed !== undefined;
		if (!inTree) continue;
		rows.push(ref);
		if (observed) observedById.set(ref.id, observed);
	}
	return aggregateCost({ rows, observedById, sessionCosts });
}

/**
 * A session's server-reported AI credits: its own recorded calls (`usage`, its usage index) plus
 * its subagent tree's (`tree`, from {@link sumSubagentTreeCost}). Undefined until a call reported
 * a charge or missed its frame.
 */
export function sessionTreeAiu(
	usage: Pick<UsageStatistics, "aiuNano" | "aiuUnknownCalls">,
	tree: AgentTreeSpend,
): AiuTotals | undefined {
	return sessionAiu({ nano: usage.aiuNano, unknownCalls: usage.aiuUnknownCalls }, tree.aiu);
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

interface PersistedRouteSampleCacheEntry {
	mtimeMs: number;
	size: number;
	samples: readonly SessionRouteSample[];
}

const PERSISTED_ROUTE_SAMPLE_CACHE_LIMIT = 128;
const persistedRouteSampleCache = new Map<string, PersistedRouteSampleCacheEntry>();

/**
 * Route samples from a persisted child/advisor transcript, or `undefined` when
 * the file cannot be read. Stat-keyed memo keeps repeat snapshots off disk.
 */
function readPersistedRouteSamples(file: string): readonly SessionRouteSample[] | undefined {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(file);
	} catch {
		persistedRouteSampleCache.delete(file);
		return undefined;
	}
	const cached = persistedRouteSampleCache.get(file);
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.samples;
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		persistedRouteSampleCache.delete(file);
		return undefined;
	}
	const entries = parseSessionEntries(text).filter((entry): entry is SessionEntry => entry.type !== "session");
	const samples = collectSessionRouteSamples(entries);
	persistedRouteSampleCache.delete(file);
	persistedRouteSampleCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, samples });
	if (persistedRouteSampleCache.size > PERSISTED_ROUTE_SAMPLE_CACHE_LIMIT) {
		const oldest = persistedRouteSampleCache.keys().next().value;
		if (oldest !== undefined) persistedRouteSampleCache.delete(oldest);
	}
	return samples;
}

/**
 * Build a per-request route statistics snapshot for the full session tree
 * (main + subagents + advisors). Node membership mirrors {@link getSessionTreeUsage}
 * so the row and the tree-wide totals cover the same tree.
 */
export function getSessionRouteStats(args: {
	refs: readonly AgentRef[];
	observers: SessionObserverRegistry;
	rootSessionFile: string | undefined;
	mainSessionManager: {
		getSessionId(): string;
		getSessionFile(): string | undefined;
		getRouteSamples(): readonly SessionRouteSample[];
	};
	advisorSamples?: readonly SessionRouteSample[];
	includeSamples?: boolean;
}): SessionRouteStats {
	const { refs, observers, rootSessionFile, mainSessionManager, advisorSamples, includeSamples } = args;
	const samples: RouteRequestSample[] = [];
	let complete = true;
	const seenSessionFiles = new Set<string>();
	const rootSessionId = mainSessionManager.getSessionId();
	const rootSessionFileResolved = mainSessionManager.getSessionFile();
	if (rootSessionFileResolved) seenSessionFiles.add(rootSessionFileResolved);
	if (rootSessionFile) seenSessionFiles.add(rootSessionFile);
	const seenSampleKeys = new Set<string>();
	const pushSample = (sample: RouteRequestSample): void => {
		const key = `${sample.kind}|${sample.t}|${sample.route}|${sample.outputTokens}`;
		if (seenSampleKeys.has(key)) return;
		seenSampleKeys.add(key);
		samples.push(sample);
	};

	for (const sample of mainSessionManager.getRouteSamples()) {
		pushSample({ ...sample, kind: "main" });
	}

	for (const sample of advisorSamples ?? []) {
		pushSample({ ...sample, kind: "advisor" });
	}

	for (const ref of refs) {
		if (ref.id === MAIN_AGENT_ID) continue;
		if (ref.kind === "advisor" && (ref.parentId ?? MAIN_AGENT_ID) === MAIN_AGENT_ID) continue;
		const observed = observers.getSession(ref.id);
		const inTree = ref.sessionFile
			? rootSessionFile !== undefined && sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile)
			: observed !== undefined;
		if (!inTree) continue;
		if (ref.sessionFile && seenSessionFiles.has(ref.sessionFile)) continue;
		if (ref.sessionFile) seenSessionFiles.add(ref.sessionFile);
		const kind: RouteKind = ref.kind === "advisor" ? "advisor" : "subagent";
		const liveSamples = ref.session?.sessionManager?.getRouteSamples?.();
		if (liveSamples) {
			for (const sample of liveSamples) pushSample({ ...sample, kind });
			continue;
		}
		if (!ref.sessionFile) {
			complete = false;
			continue;
		}
		const persisted = readPersistedRouteSamples(ref.sessionFile);
		if (!persisted) {
			complete = false;
			continue;
		}
		for (const sample of persisted) pushSample({ ...sample, kind });
	}

	const advisorIds = new Set<string>();
	for (const ref of refs) {
		if (ref.id === MAIN_AGENT_ID) continue;
		if (ref.kind !== "advisor") continue;
		const parentIsRoot = !ref.parentId || ref.parentId === MAIN_AGENT_ID;
		if (!parentIsRoot) continue;
		if (ref.sessionFile && seenSessionFiles.has(ref.sessionFile)) continue;
		if (ref.sessionFile) seenSessionFiles.add(ref.sessionFile);
		if (advisorIds.has(ref.id)) continue;
		advisorIds.add(ref.id);
		const liveSamples = ref.session?.sessionManager?.getRouteSamples?.();
		if (liveSamples) {
			for (const sample of liveSamples) pushSample({ ...sample, kind: "advisor" });
			continue;
		}
		if (!ref.sessionFile) {
			complete = false;
			continue;
		}
		const persisted = readPersistedRouteSamples(ref.sessionFile);
		if (!persisted) {
			complete = false;
			continue;
		}
		for (const sample of persisted) pushSample({ ...sample, kind: "advisor" });
	}

	const aggregate = aggregateRouteSamples(samples);
	const stats: SessionRouteStats = {
		rootSessionId,
		rootSessionFile: rootSessionFileResolved,
		generatedAt: Date.now(),
		complete,
		requests: aggregate.requests,
		totalCost: aggregate.totalCost,
		tokPerSec: aggregate.tokPerSec,
		routes: aggregate.routes,
	};
	if (includeSamples) stats.samples = samples;
	return stats;
}
