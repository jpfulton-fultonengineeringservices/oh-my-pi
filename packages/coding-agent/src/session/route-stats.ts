/**
 * Per-request model-route telemetry: pure sample extraction and descriptive
 * statistics over a session's assistant turns. No I/O lives here.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionEntry } from "./session-entries";

/** Which part of the session tree produced a request sample. */
export type RouteKind = "main" | "subagent" | "advisor";

/** Descriptive statistics over one numeric series. */
export interface RouteSeriesStats {
	count: number;
	mean: number;
	median: number;
	min: number;
	max: number;
	stddev: number;
	variance: number;
}

/** One assistant turn reduced to the fields route statistics need. */
export interface SessionRouteSample {
	/** message.timestamp (ms) */
	t: number;
	/** `${provider}/${model}` */
	route: string;
	/** assistantMessage.servedModel, absent when the gateway reported none */
	servedModel?: string;
	outputTokens: number;
	/** usage.cost.total */
	cost: number;
	durationMs?: number;
	tokPerSec: number | null;
}

/** A {@link SessionRouteSample} tagged with the tree part that produced it. */
export interface RouteRequestSample extends SessionRouteSample {
	kind: RouteKind;
}

export interface RouteServedModelStats {
	servedModel: string;
	requests: number;
	totalCost: number;
}

export interface RouteKindStats {
	kind: RouteKind;
	requests: number;
	totalCost: number;
}

export interface ModelRouteStats {
	route: string;
	requests: number;
	totalCost: number;
	tokPerSec: RouteSeriesStats | null;
	costPerRequest: RouteSeriesStats | null;
	servedModels: readonly RouteServedModelStats[];
	unattributedServed: number;
	byKind: readonly RouteKindStats[];
}

export interface SessionRouteStats {
	rootSessionId: string;
	rootSessionFile: string | undefined;
	generatedAt: number;
	complete: boolean;
	requests: number;
	totalCost: number;
	tokPerSec: RouteSeriesStats | null;
	routes: readonly ModelRouteStats[];
	/** Present only when the snapshot was requested with `includeSamples: true`. */
	samples?: readonly RouteRequestSample[];
}

/** Minimum duration (ms) a turn must span for a tok/s rate to be measured. */
const MIN_RATE_DURATION_MS = 50;

/**
 * Descriptive statistics over `values`; `null` for an empty series.
 * Variance and stddev are the population forms (divide by n, not n - 1).
 */
export function seriesStats(values: readonly number[]): RouteSeriesStats | null {
	const count = values.length;
	if (count === 0) return null;
	let sum = 0;
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const value of values) {
		sum += value;
		if (value < min) min = value;
		if (value > max) max = value;
	}
	const mean = sum / count;
	let squaredError = 0;
	for (const value of values) {
		const delta = value - mean;
		squaredError += delta * delta;
	}
	const variance = squaredError / count;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(count / 2);
	const median = count % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
	return { count, mean, median, min, max, stddev: Math.sqrt(variance), variance };
}

/** Route identity key: the requested `provider/model` pair. */
export function routeKey(provider: string, model: string): string {
	return `${provider}/${model}`;
}

/**
 * Output tokens per second for one turn, or `null` when unmeasurable.
 * Duration prefers `durationMs`, falling back to `completedAt - timestamp`;
 * either candidate must be finite and span at least 50 ms.
 */
export function tokPerSecFor(
	outputTokens: number,
	durationMs: number | undefined,
	timestamp: number,
	completedAt: number | undefined,
): number | null {
	const duration = durationCandidate(durationMs, timestamp, completedAt);
	if (!(outputTokens > 0) || duration === undefined) return null;
	return (outputTokens * 1000) / duration;
}

function durationCandidate(
	durationMs: number | undefined,
	timestamp: number,
	completedAt: number | undefined,
): number | undefined {
	if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= MIN_RATE_DURATION_MS) return durationMs;
	if (
		completedAt !== undefined &&
		Number.isFinite(completedAt) &&
		Number.isFinite(timestamp) &&
		completedAt - timestamp >= MIN_RATE_DURATION_MS
	) {
		return completedAt - timestamp;
	}
	return undefined;
}

function finiteField(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Extracts the route sample for one session entry. Counted entries are
 * `message` entries with `role: "assistant"`; auxiliary `model_usage` entries
 * and malformed/legacy usage records yield `undefined`.
 */
export function routeSampleFromMessage(message: AgentMessage): SessionRouteSample | undefined {
	if (message.role !== "assistant") return undefined;
	const { provider, model } = message;
	if (!provider || !model) return undefined;
	const usage = message.usage as
		| { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; cost?: { total?: unknown } }
		| undefined;
	const input = finiteField(usage?.input);
	const output = finiteField(usage?.output);
	const cacheRead = finiteField(usage?.cacheRead);
	const cacheWrite = finiteField(usage?.cacheWrite);
	const costTotal = finiteField(usage?.cost?.total);
	if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) {
		return undefined;
	}
	if (costTotal === undefined) return undefined;
	const timestamp = message.timestamp;
	const completedAt = (message as { completedAt?: number }).completedAt;
	const durationMs = durationCandidate((message as { duration?: number }).duration, timestamp, completedAt);
	const sample: SessionRouteSample = {
		t: timestamp,
		route: routeKey(provider, model),
		outputTokens: output,
		cost: costTotal,
		tokPerSec: tokPerSecFor(output, durationMs, timestamp, completedAt),
	};
	const servedModel = (message as { servedModel?: string }).servedModel?.trim();
	if (servedModel) sample.servedModel = servedModel;
	if (durationMs !== undefined) sample.durationMs = durationMs;
	return sample;
}

/** Extracts route sample for one session entry; non-message entries yield `undefined`. */
export function routeSampleFromEntry(entry: SessionEntry): SessionRouteSample | undefined {
	if (entry.type !== "message") return undefined;
	return routeSampleFromMessage(entry.message);
}

/** Kindless route samples for every counted assistant turn in `entries`. */
export function collectSessionRouteSamples(entries: readonly SessionEntry[]): SessionRouteSample[] {
	const samples: SessionRouteSample[] = [];
	for (const entry of entries) {
		const sample = routeSampleFromEntry(entry);
		if (sample) samples.push(sample);
	}
	return samples;
}

/** Route samples for `entries`, tagged with the tree part that produced them. */
export function collectRouteSamples(entries: readonly SessionEntry[], kind: RouteKind): RouteRequestSample[] {
	return collectSessionRouteSamples(entries).map(sample => ({ ...sample, kind }));
}

const KIND_ORDER: readonly RouteKind[] = ["main", "subagent", "advisor"];

/** Aggregates samples into session-level and per-route statistics. */
export function aggregateRouteSamples(samples: readonly RouteRequestSample[]): {
	requests: number;
	totalCost: number;
	tokPerSec: RouteSeriesStats | null;
	routes: ModelRouteStats[];
} {
	const byRoute = new Map<string, RouteRequestSample[]>();
	let totalCost = 0;
	for (const sample of samples) {
		totalCost += sample.cost;
		const group = byRoute.get(sample.route);
		if (group) group.push(sample);
		else byRoute.set(sample.route, [sample]);
	}

	const routes: ModelRouteStats[] = [];
	for (const [route, group] of byRoute) {
		let routeCost = 0;
		const rates: number[] = [];
		const costs: number[] = [];
		const servedByModel = new Map<string, { requests: number; totalCost: number }>();
		const kindByKind = new Map<RouteKind, { requests: number; totalCost: number }>();
		let unattributedServed = 0;
		for (const sample of group) {
			routeCost += sample.cost;
			costs.push(sample.cost);
			if (sample.tokPerSec !== null) rates.push(sample.tokPerSec);
			if (sample.servedModel) {
				const served = servedByModel.get(sample.servedModel);
				if (served) {
					served.requests += 1;
					served.totalCost += sample.cost;
				} else {
					servedByModel.set(sample.servedModel, { requests: 1, totalCost: sample.cost });
				}
			} else {
				unattributedServed += 1;
			}
			const kindEntry = kindByKind.get(sample.kind);
			if (kindEntry) {
				kindEntry.requests += 1;
				kindEntry.totalCost += sample.cost;
			} else {
				kindByKind.set(sample.kind, { requests: 1, totalCost: sample.cost });
			}
		}
		const servedModels: RouteServedModelStats[] = [...servedByModel.entries()]
			.map(([servedModel, stats]) => ({ servedModel, ...stats }))
			.sort(
				(a, b) =>
					b.requests - a.requests || b.totalCost - a.totalCost || a.servedModel.localeCompare(b.servedModel),
			);
		const byKind: RouteKindStats[] = [];
		for (const kind of KIND_ORDER) {
			const stats = kindByKind.get(kind);
			if (stats && stats.requests > 0) byKind.push({ kind, ...stats });
		}
		routes.push({
			route,
			requests: group.length,
			totalCost: routeCost,
			tokPerSec: seriesStats(rates),
			costPerRequest: seriesStats(costs),
			servedModels,
			unattributedServed,
			byKind,
		});
	}
	routes.sort((a, b) => b.requests - a.requests || b.totalCost - a.totalCost || a.route.localeCompare(b.route));

	const rates: number[] = [];
	for (const sample of samples) {
		if (sample.tokPerSec !== null) rates.push(sample.tokPerSec);
	}
	return {
		requests: samples.length,
		totalCost,
		tokPerSec: seriesStats(rates),
		routes,
	};
}
