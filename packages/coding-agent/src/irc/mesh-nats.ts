/**
 * Cross-host relay bridge for the agent mesh: this instance announces itself
 * on a NATS subject, listens for other instances' announcements and delivery
 * requests, and routes remote sends to each instance's inbox subject.
 *
 * Subjects (versioned with `AGENT_MESH_VERSION`):
 * - `omp.mesh.v4.announce` — heartbeats of every reachable instance; a peer
 *   that stops announcing for {@link PEER_TTL_MS} is dropped from the roster.
 * - `omp.mesh.v4.bye` — published best-effort on shutdown so peers drop us
 *   immediately instead of waiting for the TTL.
 * - `omp.mesh.v4.inbox.<host>.<pid>` — one delivery request per instance;
 *   the reply carries the recipient's delivery receipt.
 *
 * The bridge owns no delivery logic: every received request is handed to the
 * {@link MeshNatsHost} (an {@link AgentMesh}), which applies the same wake
 * budget, registry lookup and refusal rules as a local delivery.
 */
import { connect } from "nats";
import { isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import { hostname } from "node:os";
import type { IrcDeliveryReceipt, MeshPriority } from "./irc-types";
import { formatPeerAddress } from "./mesh-protocol";
import type { MeshCrossHostConfig, MeshCrossHostState, MeshState } from "./mesh-protocol";

/** Subject every instance announces its state on (heartbeat). */
const ANNOUNCE_SUBJECT = "omp.mesh.v4.announce";
/** Subject an instance publishes on shutdown so peers drop it immediately. */
const BYE_SUBJECT = "omp.mesh.v4.bye";
/** Prefix of each instance's delivery-request inbox. */
const INBOX_PREFIX = "omp.mesh.v4.inbox";
/** How often an instance re-announces itself. */
const HEARTBEAT_MS = 30_000;
/** A peer unseen for this long is considered gone. */
const PEER_TTL_MS = 90_000;
/** Upper bound on one cross-host delivery request. */
const REQUEST_TIMEOUT_MS = 40_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The subset of a NATS message this bridge uses (tests substitute fakes). */
export interface NatsMsgLike {
	data: Uint8Array;
	respond(data?: Uint8Array): boolean;
}

/** The subset of a NATS connection this bridge uses. */
export interface NatsClientLike {
	publish(subject: string, payload?: Uint8Array): void;
	request(subject: string, payload?: Uint8Array, opts?: { timeout?: number }): Promise<NatsMsgLike>;
	subscribe(subject: string): AsyncIterable<NatsMsgLike>;
	close(): Promise<void>;
	status(): AsyncIterable<{ type: string }>;
}

/** One remote delivery request carried on an inbox subject. */
export interface RemoteDeliveryEnvelope {
	id: string;
	fromHost: string;
	fromPid: number;
	/** Sender address text (`pid` or `pid/agent`). */
	from: string;
	/** Recipient address text on the target host (agent id or `pid/agent`). */
	to: string;
	body: string;
	progress?: boolean;
	priority?: MeshPriority;
}

/** The instance-side callbacks the bridge drives. */
export interface MeshNatsHost {
	/** Current local state, announced on join, heartbeat and reconnect. */
	currentState(): MeshState;
	/** A remote instance announced itself (or refreshed its state). */
	peerAnnounced(host: string, pid: number, state: MeshState): void;
	/** A remote instance left (bye) or its heartbeat expired. */
	peerGone(host: string, pid: number): void;
	/** Handle one remote delivery; the receipt goes back on the request reply. */
	deliverRemote(envelope: RemoteDeliveryEnvelope): Promise<IrcDeliveryReceipt>;
}

/** A remote peer as tracked by the bridge's TTL sweep. */
interface SeenPeer {
	host: string;
	pid: number;
	at: number;
}

/** Parse a JSON payload into a record, or undefined. */
function parsePayload(data: Uint8Array) {
	try {
		const parsed: unknown = JSON.parse(decoder.decode(data));
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** Extract the {@link MeshState} an announce payload carries, or undefined. */
function parseState(payload: Record<string, unknown>) {
	if (typeof payload.project !== "string" || typeof payload.status !== "string" || !Array.isArray(payload.agents)) {
		return undefined;
	}
	return {
		project: payload.project,
		sessionFile: typeof payload.sessionFile === "string" ? payload.sessionFile : null,
		...(typeof payload.sessionId === "string" ? { sessionId: payload.sessionId } : {}),
		...(typeof payload.cwd === "string" ? { cwd: payload.cwd } : {}),
		status: payload.status as MeshState["status"],
		...(typeof payload.lastActivity === "number" ? { lastActivity: payload.lastActivity } : {}),
		agents: payload.agents as MeshState["agents"],
		...(typeof payload.title === "string" ? { title: payload.title } : {}),
		...(typeof payload.name === "string" ? { name: payload.name } : {}),
		...(typeof payload.model === "string" ? { model: payload.model } : {}),
	};
}

/** The nats.js error code of a thrown value, when it carries one. */
function natsErrorCode(error: unknown) {
	const candidate = error as { code?: unknown };
	return typeof candidate.code === "string" ? candidate.code : undefined;
}

/** A failed receipt for `to`, for when delivery could not happen at all. */
function failedReceipt(to: string, error: string) {
	return { to, outcome: "failed", error } satisfies IrcDeliveryReceipt;
}

/** Open the real NATS connection behind {@link NatsClientLike}. */
async function connectNats(config: MeshCrossHostConfig) {
	return connect({
		servers: config.servers,
		token: config.token,
		user: config.user,
		pass: config.pass,
		name: `omp-mesh-${process.pid}`,
		maxReconnectAttempts: -1,
	});
}

/**
 * One instance's cross-host relay connection. Created by {@link AgentMesh}
 * when a `MeshCrossHostConfig` is configured; `start()` connects, announces
 * and consumes the subjects, `stop()` says bye and closes.
 */
export class MeshNatsBridge {
	readonly #host: MeshNatsHost;
	readonly #config: MeshCrossHostConfig;
	readonly #connect: (config: MeshCrossHostConfig) => Promise<NatsClientLike>;
	readonly #inbox: string;
	readonly #ownHost: string;
	readonly #ownPid: number;
	#client: NatsClientLike | undefined;
	#state: MeshCrossHostState = "off";
	#lastError: string | undefined;
	#stopped = false;
	#heartbeat: ReturnType<typeof setInterval> | undefined;
	#seen = new Map<string, SeenPeer>();

	constructor(
		host: MeshNatsHost,
		config: MeshCrossHostConfig,
		connectFn: (config: MeshCrossHostConfig) => Promise<NatsClientLike> = connectNats,
	) {
		this.#host = host;
		this.#config = config;
		this.#connect = connectFn;
		this.#ownHost = hostname();
		this.#ownPid = process.pid;
		this.#inbox = `${INBOX_PREFIX}.${this.#ownHost}.${this.#ownPid}`;
	}

	/** Relay lifecycle state. */
	get state() {
		return this.#state;
	}

	/** Last relay or delivery error, when one was recorded. */
	get lastError() {
		return this.#lastError;
	}

	/** Connect and start announcing. Idempotent while running. */
	start() {
		if (this.#stopped || this.#client) return;
		this.#state = "connecting";
		void this.#run();
	}

	/** Say bye, stop the heartbeat and close. Safe to call more than once. */
	stop() {
		this.#stopped = true;
		if (this.#heartbeat) {
			clearInterval(this.#heartbeat);
			this.#heartbeat = undefined;
		}
		const client = this.#client;
		this.#client = undefined;
		this.#seen.clear();
		this.#state = "off";
		if (client) {
			try {
				client.publish(BYE_SUBJECT, encoder.encode(JSON.stringify({ host: this.#ownHost, pid: this.#ownPid })));
			} catch {
				// Best-effort: peers drop us on the TTL anyway.
			}
			void client.close().catch(() => {});
		}
	}

	/** Send one delivery request to a remote instance's inbox. */
	async sendRequest(target: { host: string; pid: number }, envelope: RemoteDeliveryEnvelope) {
		const to = formatPeerAddress({ host: target.host, pid: target.pid });
		const client = this.#client;
		if (this.#state !== "up" || !client) {
			return failedReceipt(to, "Cross-host mesh relay is not connected.");
		}
		try {
			const msg = await client.request(
				`${INBOX_PREFIX}.${target.host}.${target.pid}`,
				encoder.encode(JSON.stringify(envelope)),
				{
					timeout: REQUEST_TIMEOUT_MS,
				},
			);
			return parseReceipt(parsePayload(msg.data), to);
		} catch (error) {
			const code = natsErrorCode(error);
			if (code === "503") return failedReceipt(to, `No cross-host instance listening at ${to}.`);
			if (code === "TIMEOUT") return failedReceipt(to, "Delivery unconfirmed (timed out).");
			this.#lastError = toError(error).message;
			return failedReceipt(to, this.#lastError);
		}
	}

	async #run() {
		let client: NatsClientLike;
		try {
			client = await this.#connect(this.#config);
		} catch (error) {
			this.#state = "down";
			this.#lastError = toError(error).message;
			logger.debug("cross-host mesh relay connect failed", { error: this.#lastError });
			return;
		}
		if (this.#stopped) {
			void client.close().catch(() => {});
			return;
		}
		this.#client = client;
		this.#state = "up";
		this.#lastError = undefined;
		this.#consume(client.subscribe(ANNOUNCE_SUBJECT), msg => this.#handleAnnounce(msg));
		this.#consume(client.subscribe(BYE_SUBJECT), msg => this.#handleBye(msg));
		this.#consume(client.subscribe(this.#inbox), msg => this.#handleInbox(msg));
		this.#consume(client.status(), status => this.#handleStatus(status));
		this.announce();
		this.#heartbeat = setInterval(() => this.#heartbeatTick(), HEARTBEAT_MS);
		this.#heartbeat.unref?.();
	}

	/** Run one subscription loop, logging (never throwing) on stream failure. */
	#consume<T>(stream: AsyncIterable<T>, handle: (value: T) => Promise<void> | void) {
		void (async () => {
			try {
				for await (const value of stream) {
					await handle(value);
				}
			} catch (error) {
				logger.debug("cross-host mesh relay stream ended", { error: toError(error).message });
			}
		})();
	}

	/**
	 * Announce this instance on the relay. Pass a freshly built state to
	 * piggyback a roster change; defaults to the host's current state.
	 */
	announce(state?: MeshState) {
		const client = this.#client;
		if (!client || this.#state !== "up") return;
		const payload = { ...(state ?? this.#host.currentState()), host: this.#ownHost, pid: this.#ownPid };
		client.publish(ANNOUNCE_SUBJECT, encoder.encode(JSON.stringify(payload)));
	}

	#heartbeatTick() {
		this.announce();
		const now = Date.now();
		for (const [key, peer] of this.#seen) {
			if (now - peer.at < PEER_TTL_MS) continue;
			this.#seen.delete(key);
			this.#host.peerGone(peer.host, peer.pid);
		}
	}

	async #handleAnnounce(msg: NatsMsgLike) {
		const payload = parsePayload(msg.data);
		if (!payload) return;
		const host = payload.host;
		const pid = payload.pid;
		if (typeof host !== "string" || typeof pid !== "number") return;
		if (host === this.#ownHost && pid === this.#ownPid) return;
		const state = parseState(payload);
		if (!state) return;
		this.#seen.set(`${host}:${pid}`, { host, pid, at: Date.now() });
		this.#host.peerAnnounced(host, pid, state);
	}

	async #handleBye(msg: NatsMsgLike) {
		const payload = parsePayload(msg.data);
		if (!payload) return;
		const host = payload.host;
		const pid = payload.pid;
		if (typeof host !== "string" || typeof pid !== "number") return;
		if (host === this.#ownHost && pid === this.#ownPid) return;
		this.#seen.delete(`${host}:${pid}`);
		this.#host.peerGone(host, pid);
	}

	async #handleInbox(msg: NatsMsgLike) {
		const payload = parsePayload(msg.data);
		const envelope = payload && isDeliveryEnvelope(payload) ? payload : undefined;
		let receipt: IrcDeliveryReceipt;
		if (!envelope) {
			receipt = failedReceipt("", "Malformed cross-host delivery request.");
		} else {
			try {
				receipt = await this.#host.deliverRemote(envelope);
			} catch (error) {
				receipt = failedReceipt(envelope.to, toError(error).message);
			}
		}
		try {
			msg.respond(encoder.encode(JSON.stringify(receipt)));
		} catch {
			// The requester timed out or disconnected; the receipt is lost, nothing else to do.
		}
	}

	#handleStatus(status: { type: string }) {
		if (status.type === "reconnect") {
			this.#state = "up";
			this.#lastError = undefined;
			this.announce();
		} else if (status.type === "disconnect" || status.type === "close") {
			this.#state = "down";
		}
	}
}

/** True when a parsed inbox payload has the shape of a delivery envelope. */
function isDeliveryEnvelope(payload: unknown): payload is RemoteDeliveryEnvelope {
	if (!isRecord(payload)) return false;
	return (
		typeof payload.id === "string" &&
		typeof payload.fromHost === "string" &&
		typeof payload.fromPid === "number" &&
		typeof payload.from === "string" &&
		typeof payload.to === "string" &&
		typeof payload.body === "string"
	);
}

function isReceiptOutcome(value: unknown): value is IrcDeliveryReceipt["outcome"] {
	return value === "injected" || value === "woken" || value === "revived" || value === "queued" || value === "failed";
}

/** Parse an inbox reply into a receipt; anything malformed is a failed receipt. */
function parseReceipt(payload: Record<string, unknown> | undefined, to: string) {
	if (!payload) return failedReceipt(to, "Cross-host delivery returned no receipt.");
	const outcome = payload.outcome;
	if (!isReceiptOutcome(outcome)) {
		return failedReceipt(to, "Cross-host delivery returned an invalid receipt.");
	}
	const receipt: IrcDeliveryReceipt = {
		to,
		outcome,
		...(typeof payload.error === "string" ? { error: payload.error } : {}),
	};
	return receipt;
}
