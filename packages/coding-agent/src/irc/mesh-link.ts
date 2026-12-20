/**
 * Instance side of the agent mesh (see `mesh-protocol.ts`): joins the
 * daemon's global room, mirrors its roster, sends messages to agents of other
 * omp instances (any project) and hands theirs to the local {@link IrcBus}.
 *
 * Bound to the interactive or RPC main session's settings by {@link bindAgentMesh};
 * without a daemon (or one lacking the `agents` module) the mesh stays empty
 * and every remote send fails with a clear receipt.
 */
import type { IrcDeliveryReceipt, MeshPriority } from "./irc-types";
import { isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import { canonicalProjectDir, daemonClient } from "../daemon/client";
import { type DaemonClient, type DaemonTunnel, GLOBAL_SCOPE } from "../daemon/protocol";
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import { sessionFileBelongsToRoot } from "../registry/persisted-agents";
import { IrcBus } from "./bus";
import { toPeerInfo } from "./mesh-api";
import {
	AGENT_MESH_KIND,
	AGENT_MESH_ROOM_KEY,
	AGENT_MESH_VERSION,
	formatPeerAddress,
	lineReader,
	type MeshDown,
	type MeshPeer,
	type MeshSubagent,
	type MeshUp,
	type PeerAddress,
} from "./mesh-protocol";

/** Wakes one remote instance may cause here per {@link WAKE_WINDOW_MS}; beyond it, sends are refused. */
const WAKE_BUDGET = 20;
/** Urgent wakes allowed per {@link WAKE_WINDOW_MS} on their own budget: urgent traffic must not exhaust normal wakes. */
const URGENT_WAKE_BUDGET = 5;
const WAKE_WINDOW_MS = 10 * 60_000;

/**
 * Per-peer wake budget. Bounds how long two instances can keep waking each
 * other unattended: ping-pong between models stops at the budget instead of
 * running forever. A person typing here attends the conversations this
 * instance took part in, so those peers' budgets start over.
 */
export class WakeBudget {
	readonly #budget: number;
	readonly #windowMs: number;
	readonly #wakes = new Map<number, number[]>();
	/** When this instance last messaged each peer. */
	readonly #sentTo = new Map<number, number>();

	constructor(budget = WAKE_BUDGET, windowMs = WAKE_WINDOW_MS) {
		this.#budget = budget;
		this.#windowMs = windowMs;
	}

	/** Count one message from `pid`; false once its budget for the window is spent. */
	spend(pid: number, now = Date.now()): boolean {
		const recent = (this.#wakes.get(pid) ?? []).filter(at => now - at < this.#windowMs);
		if (recent.length >= this.#budget) {
			this.#wakes.set(pid, recent);
			return false;
		}
		recent.push(now);
		this.#wakes.set(pid, recent);
		return true;
	}

	/** Record a message from this instance to `pid`. */
	sent(pid: number, now = Date.now()): void {
		this.#sentTo.set(pid, now);
	}

	/**
	 * User input arrived here: reset the budgets of peers this instance messaged
	 * within the window. A peer it never answered keeps its count.
	 */
	attended(now = Date.now()): void {
		for (const [pid, at] of this.#sentTo) {
			if (now - at < this.#windowMs) this.#wakes.delete(pid);
			else this.#sentTo.delete(pid);
		}
	}
}

const RECEIPT_TIMEOUT_MS = 40_000;
const REJOIN_DELAY_MS = 1_000;

/** The mesh link of this process. */
export class AgentMesh {
	readonly #projectDir: string;
	/** Canonical {@link #projectDir}, resolved on the first join. */
	#project: string | undefined;
	readonly #session: AgentSession;
	readonly #unsubscribeSession: (() => void)[];
	readonly #lifetime = new AbortController();
	#unsubscribeReconnect?: () => void;
	#unsubscribeRegistry?: () => void;
	#client: DaemonClient | undefined;
	#tunnel: DaemonTunnel | undefined;
	#lease: string | undefined;
	#joining: Promise<void> | undefined;
	/** Daemon-client factory; injectable in tests, defaults to the process daemon connection. */
	#connectClient: () => Promise<DaemonClient>;
	#peers = new Map<number, MeshPeer>();
	readonly #pending = new Map<string, { resolve: (receipt: IrcDeliveryReceipt) => void; timer: NodeJS.Timeout }>();
	readonly #wakes = new WakeBudget();
	readonly #urgentWakes = new WakeBudget(URGENT_WAKE_BUDGET);
	/** Instance-name override set through the mesh API (`setName`); replaces the derived name. */
	#aliasName: string | undefined;
	/** Name this instance published last, for collision reconciliation. */
	#publishedName: string | undefined;
	#publishQueued = false;

	constructor(projectDir: string, session: AgentSession, connect?: () => Promise<DaemonClient>) {
		this.#projectDir = projectDir;
		this.#session = session;
		this.#connectClient = connect ?? daemonClient;
		// A rename, a switch to another session or a `/move` changes what peers see of this instance.
		this.#unsubscribeSession = [
			session.sessionManager.onSessionNameChanged(() => this.#schedulePublish()),
			session.sessionManager.onLocationChanged(() => this.#schedulePublish()),
			session.registerSessionChangeCallback(() => this.#schedulePublish()),
		];
		this.#rejoin();
	}

	/** Canonical project directory this instance advertises; undefined until it first joins. */
	get project(): string | undefined {
		return this.#project;
	}

	/** Live instances in this project, or in every project with `allProjects`; this one excluded. */
	peers(options?: { allProjects?: boolean }): MeshPeer[] {
		return [...this.#peers.values()].filter(
			peer => peer.pid !== process.pid && (options?.allProjects || peer.project === this.#project),
		);
	}

	/** A live instance by pid, whatever its project. */
	peer(pid: number): MeshPeer | undefined {
		return pid === process.pid ? undefined : this.#peers.get(pid);
	}

	/**
	 * Display name of a remote agent: its instance's session title in place of
	 * the pid (`<title>/<id>` for a subagent). Undefined while that instance has
	 * no title; messages still address {@link formatPeerAddress}.
	 */
	label(address: PeerAddress): string | undefined {
		const title = this.peer(address.pid)?.title;
		if (!title) return undefined;
		return address.id ? `${title}/${address.id}` : title;
	}

	/** Deliver `body` from local agent `from` to a remote agent; resolves with the recipient's receipt. */
	send(
		to: PeerAddress,
		from: string,
		body: string,
		progress?: boolean,
		priority?: MeshPriority,
	): Promise<IrcDeliveryReceipt> {
		const address = formatPeerAddress(to);
		const tunnel = this.#tunnel;
		if (!tunnel)
			return Promise.resolve({ to: address, outcome: "failed", error: "Not connected to the agent mesh." });
		if (!this.#peers.has(to.pid)) {
			return Promise.resolve({
				to: address,
				outcome: "failed",
				error: `No live omp instance with pid ${to.pid}.`,
			});
		}
		this.#wakes.sent(to.pid);
		if (priority === "urgent") this.#urgentWakes.sent(to.pid);
		const id = crypto.randomUUID();
		const { promise, resolve } = Promise.withResolvers<IrcDeliveryReceipt>();
		const timer = setTimeout(() => {
			if (this.#pending.delete(id))
				resolve({ to: address, outcome: "failed", error: "Delivery unconfirmed (timed out)." });
		}, RECEIPT_TIMEOUT_MS);
		timer.unref();
		this.#pending.set(id, {
			resolve: receipt => resolve({ ...receipt, to: address }),
			timer,
		});
		this.#emit({
			t: "send",
			id,
			toPid: to.pid,
			to: to.id ?? MAIN_AGENT_ID,
			from,
			body,
			...(progress ? { progress } : {}),
			...(priority ? { priority } : {}),
		});
		return promise;
	}

	/** A person submitted input to this instance; see {@link WakeBudget.attended}. */
	noteUserInput(): void {
		this.#wakes.attended();
		this.#urgentWakes.attended();
	}

	/**
	 * Override the name this instance advertises (mesh API `setName`). `undefined`
	 * restores the derived `<project>-<title>` name.
	 */
	setName(name: string | undefined) {
		this.#aliasName = name;
		this.#schedulePublish();
	}

	/** Leave the room and dispose subscriptions and pending deliveries. */
	stop(): void {
		this.#lifetime.abort();
		for (const unsubscribe of this.#unsubscribeSession) unsubscribe();
		this.#unsubscribeReconnect?.();
		this.#unsubscribeRegistry?.();
		this.#tunnel?.close();
		this.#clearConnection();
	}

	#clearConnection(): void {
		this.#tunnel = undefined;
		for (const peer of this.#peers.values()) {
			if (peer.pid !== process.pid) this.#emitPeerEvent("down", peer);
		}
		this.#peers.clear();
		const lease = this.#lease;
		this.#lease = undefined;
		if (lease) void this.#client?.release(lease).catch(() => {});
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.resolve({ to: "", outcome: "failed", error: "Agent mesh connection closed." });
		}
		this.#pending.clear();
	}

	#rejoin(): void {
		if (this.#lifetime.signal.aborted || this.#joining || this.#tunnel) return;
		this.#joining = this.#connect()
			.catch(error => {
				logger.debug("agent mesh unavailable", { error: toError(error).message });
			})
			.finally(() => {
				this.#joining = undefined;
			});
	}

	async #connect(): Promise<void> {
		const signal = this.#lifetime.signal;
		this.#project ??= await canonicalProjectDir(this.#projectDir);
		if (signal.aborted) return;
		const client = await this.#connectClient();
		if (signal.aborted || client.welcome.caps[AGENT_MESH_KIND] !== AGENT_MESH_VERSION) return;
		if (!this.#client) {
			this.#client = client;
			// Leases and tunnels die with the daemon connection.
			this.#unsubscribeReconnect = client.onReconnect(() => {
				this.#tunnel?.close();
				this.#clearConnection();
				this.#rejoin();
			});
			this.#unsubscribeRegistry = AgentRegistry.global().onChange(event => {
				if (event.type !== "metadata_changed" && event.ref.kind !== "advisor") this.#schedulePublish();
			});
		}
		const opened = await client.open({
			kind: AGENT_MESH_KIND,
			scope: GLOBAL_SCOPE,
			key: AGENT_MESH_ROOM_KEY,
			label: "agent mesh",
		});
		this.#lease = opened.lease;
		if (signal.aborted) {
			this.#clearConnection();
			return;
		}
		let tunnel: DaemonTunnel;
		try {
			tunnel = await client.attach(opened.unit.id, undefined, signal);
		} catch (error) {
			this.#clearConnection();
			throw error;
		}
		if (signal.aborted) {
			tunnel.close();
			return;
		}
		this.#tunnel = tunnel;
		tunnel.start(
			lineReader(message => {
				if (this.#tunnel === tunnel && isRecord(message)) this.#onMessage(message as unknown as MeshDown);
			}),
			() => {
				if (this.#tunnel !== tunnel) return;
				this.#clearConnection();
				if (!signal.aborted) setTimeout(() => this.#rejoin(), REJOIN_DELAY_MS).unref();
			},
		);
		this.#publishState();
	}

	/** Publish state once per microtask, however many changes land in it. */
	#schedulePublish(): void {
		if (this.#publishQueued) return;
		this.#publishQueued = true;
		queueMicrotask(() => {
			this.#publishQueued = false;
			this.#publishState();
		});
	}

	#publishState(): void {
		const project = this.#project;
		if (!this.#tunnel || project === undefined) return;
		const registry = AgentRegistry.global();
		const main = registry.get(MAIN_AGENT_ID);
		const sessionManager = this.#session.sessionManager;
		// The live session, not the registry ref: `/resume`, `/new` and `/move` repoint it without re-registering.
		const sessionFile = sessionManager.getSessionFile() ?? null;
		const agents: MeshSubagent[] = [];
		if (sessionFile) {
			for (const ref of registry.list()) {
				if (ref.kind === "sub" && ref.sessionFile && sessionFileBelongsToRoot(ref.sessionFile, sessionFile)) {
					agents.push({ id: ref.id, status: ref.status, sessionFile: ref.sessionFile });
				}
			}
		}
		const name = this.#resolveName(this.#aliasName ?? this.#deriveName());
		this.#publishedName = name;
		this.#emit({
			t: "state",
			state: {
				project,
				sessionFile,
				sessionId: sessionManager.getSessionId(),
				cwd: sessionManager.getCwd(),
				status: main?.status ?? "unknown",
				lastActivity: main?.lastActivity,
				agents,
				title: sessionManager.getSessionName(),
				...(name ? { name } : {}),
			},
		});
	}

	/** Derived instance name: `<project-slug>-<title-slug>`; the title part is omitted without a session title. */
	#deriveName() {
		const project = this.#project ?? this.#projectDir;
		const projectSlug = slugify(project.split("/").filter(Boolean).pop() ?? project);
		if (!projectSlug) return undefined;
		const titleSlug = slugify(this.#session.sessionManager.getSessionName() ?? "");
		return titleSlug ? `${projectSlug}-${titleSlug}` : projectSlug;
	}

	/**
	 * Collision-resolve `name` against the roster mirror: the lower pid keeps the
	 * base name and this instance takes `-2`, `-3`, ... so two instances that
	 * derive the same name converge without a round trip with the room.
	 */
	#resolveName(name: string | undefined) {
		if (!name) return undefined;
		let candidate = name;
		for (let suffix = 2; ; suffix++) {
			const held = [...this.#peers.values()].some(
				peer => peer.pid !== process.pid && peer.name === candidate && peer.pid < process.pid,
			);
			if (!held) return candidate;
			candidate = `${name}-${suffix}`;
		}
	}

	/**
	 * Another instance advertises the name this instance published last:
	 * republish so {@link #resolveName} moves one of the two off the collision.
	 */
	#reconcileName() {
		const ours = this.#publishedName;
		if (!ours) return;
		if ([...this.#peers.values()].some(peer => peer.pid !== process.pid && peer.name === ours)) {
			this.#schedulePublish();
		}
	}

	#emit(message: MeshUp): void {
		this.#tunnel?.send(`${JSON.stringify(message)}\n`);
	}

	/** Announce a roster change to this session's extensions (`mesh:peer`). */
	#emitPeerEvent(action: "up" | "down", peer: MeshPeer) {
		this.#session.emitMeshExtensionEvent({ type: "mesh:peer", action, peer: toPeerInfo(peer) });
	}

	#onMessage(message: MeshDown): void {
		switch (message.t) {
			case "roster": {
				const previous = this.#peers;
				this.#peers = new Map(message.peers.map(peer => [peer.pid, peer]));
				for (const peer of previous.values()) {
					if (peer.pid !== process.pid && !this.#peers.has(peer.pid)) this.#emitPeerEvent("down", peer);
				}
				for (const peer of this.#peers.values()) {
					if (peer.pid !== process.pid && !previous.has(peer.pid)) this.#emitPeerEvent("up", peer);
				}
				this.#reconcileName();
				return;
			}
			case "peer": {
				const known = this.#peers.has(message.peer.pid);
				this.#peers.set(message.peer.pid, message.peer);
				if (!known && message.peer.pid !== process.pid) this.#emitPeerEvent("up", message.peer);
				this.#reconcileName();
				return;
			}
			case "receipt": {
				const pending = this.#pending.get(message.id);
				if (!pending) return;
				this.#pending.delete(message.id);
				clearTimeout(pending.timer);
				pending.resolve(message.receipt);
				return;
			}
			case "deliver":
				void this.#deliver(message);
				return;
		}
	}

	async #deliver(message: Extract<MeshDown, { t: "deliver" }>): Promise<void> {
		let receipt: IrcDeliveryReceipt;
		const refusal = this.#wakeRefusal(message);
		if (refusal) {
			receipt = { to: message.to, outcome: "failed", error: refusal };
		} else {
			const sender: PeerAddress = {
				pid: message.fromPid,
				...(message.from === MAIN_AGENT_ID ? {} : { id: message.from }),
			};
			const fromLabel = this.label(sender);
			try {
				receipt = await IrcBus.global().send({
					from: formatPeerAddress(sender),
					...(fromLabel ? { fromLabel } : {}),
					to: message.to,
					body: message.body,
					localOnly: true,
					...(message.progress ? { progress: true } : {}),
					...(message.priority ? { priority: message.priority } : {}),
				});
			} catch (error) {
				receipt = { to: message.to, outcome: "failed", error: toError(error).message };
			}
		}
		this.#emit({ t: "receipt", id: message.id, receipt });
	}

	/**
	 * Wake-budget verdict for an incoming remote message: `"low"` is buffered by
	 * the bus and never spends a wake; `"urgent"` spends the separate urgent
	 * budget; anything else spends the normal budget. `progress` messages are
	 * never wakes.
	 */
	#wakeRefusal(message: Extract<MeshDown, { t: "deliver" }>) {
		if (message.progress || message.priority === "low") return undefined;
		const minutes = WAKE_WINDOW_MS / 60_000;
		if (message.priority === "urgent") {
			if (this.#urgentWakes.spend(message.fromPid)) return undefined;
			return `Refused: instance ${process.pid} accepts at most ${URGENT_WAKE_BUDGET} urgent messages per ${minutes} minutes from one peer until its user types.`;
		}
		if (this.#wakes.spend(message.fromPid)) return undefined;
		return `Refused: instance ${process.pid} accepts at most ${WAKE_BUDGET} messages per ${minutes} minutes from one peer until its user types.`;
	}
}

/** Lowercase `[a-z0-9-]` slug of `value`, for derived instance names. */
function slugify(value: string) {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}
