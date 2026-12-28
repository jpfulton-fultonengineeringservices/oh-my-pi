/**
 * Wire protocol of the agent mesh: omp instances messaging each other's
 * agents through the daemon's `agents` room unit, and — over the optional
 * NATS relay configured by `MeshCrossHostConfig` — through the same relay
 * across machines.
 *
 * Each instance attaches one tunnel (LF-delimited JSON) to the daemon's single
 * global room and advertises its project directory; listings default to the
 * instance's own project, while addressing by pid works across projects.
 * An instance is addressed by its pid: `agent://<pid>` is its main agent,
 * `agent://<pid>/<id>` one of its subagents. The room only forwards; delivery
 * semantics (inject, wake, revive) stay with the recipient's local IrcBus.
 *
 * Implementations: `daemon/modules/agents.ts` (room), `irc/mesh.ts` (instance).
 */
import type { AgentStatus } from "../registry/agent-hub-types";
import type { IrcDeliveryReceipt, MeshPriority } from "./irc-types";

/** Daemon module kind and `caps` key. */
export const AGENT_MESH_KIND = "agents";
/** Bumped on incompatible changes to the messages below. */
export const AGENT_MESH_VERSION = 4;
/** Key of the one room unit, in the global scope. */
export const AGENT_MESH_ROOM_KEY = "room";

/** Status and transcript location published by a subagent's owning process. */
export interface MeshSubagent {
	id: string;
	status: AgentStatus;
	sessionFile: string;
	/** Current model selector (`provider/id`); absent when none is selected. */
	model?: string;
}

/** Current registry state advertised by an instance. */
export interface MeshState {
	/** Canonical project directory (`canonicalProjectDir`) the instance runs in. */
	project: string;
	/** Root transcript; its artifact directory holds the published outputs. */
	sessionFile: string | null;
	/** Id of the root session (`--resume <id>`). Optional: older builds omit it. */
	sessionId?: string;
	/** Runtime cwd of the root session; differs from {@link project} after `/move`. Optional: older builds omit it. */
	cwd?: string;
	status: AgentStatus | "unknown";
	/**
	 * Epoch ms of the main agent's last activity the registry recorded, as of this
	 * publish. Republished on status transitions, not per event. Optional: older builds omit it.
	 */
	lastActivity?: number;
	agents: MeshSubagent[];
	/** Title of the root session; peers show it in place of the pid. */
	title?: string;
	/**
	 * Friendly instance name advertised in the roster: auto-derived from the
	 * project and title, overridable per instance (mesh API `setName`).
	 * Optional: older builds omit it.
	 */
	name?: string;
	/** Current model selector (`provider/id`) of the main agent; absent when none is selected. */
	model?: string;
}

/** One instance in the room, as the roster shows it. */
export interface MeshPeer extends MeshState {
	pid: number;
	/** Host of that instance; undefined (or this machine) means local. */
	host?: string;
}

/** Instance → room. */
export type MeshUp =
	| { t: "state"; state: MeshState }
	| {
			t: "send";
			id: string;
			toPid: number;
			to: string;
			from: string;
			body: string;
			progress?: boolean;
			priority?: MeshPriority;
	  }
	| { t: "receipt"; id: string; receipt: IrcDeliveryReceipt };

/** Room → instance. */
export type MeshDown =
	| { t: "roster"; peers: MeshPeer[] }
	| { t: "peer"; peer: MeshPeer }
	| {
			t: "deliver";
			id: string;
			fromPid: number;
			from: string;
			to: string;
			body: string;
			progress?: boolean;
			priority?: MeshPriority;
	  }
	| { t: "receipt"; id: string; receipt: IrcDeliveryReceipt };

/** Split LF-delimited JSON from a tunnel's byte stream. */
export function lineReader(onMessage: (message: unknown) => void): (chunk: Uint8Array) => void {
	const decoder = new TextDecoder();
	let buffered = "";
	return chunk => {
		buffered += decoder.decode(chunk, { stream: true });
		for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
			const line = buffered.slice(0, newline).trim();
			buffered = buffered.slice(newline + 1);
			if (!line) continue;
			try {
				onMessage(JSON.parse(line));
			} catch {
				// Malformed line from a mismatched build: skip it.
			}
		}
	};
}

/**
 * A remote mesh address: `<pid>` (its main agent), `<pid>/<id>`, or
 * `host:pid[/id]` for an instance on another host (cross-host relay).
 */
export interface PeerAddress {
	/** Hostname of that instance's host; undefined means the local machine. */
	host?: string;
	pid: number;
	/** Agent id inside that instance; undefined means its main agent. */
	id?: string;
}

/** Parse `<pid>` / `<pid>/<id>` (local) or `host:pid[/id]` (remote); undefined when unparseable. */
export function parsePeerAddress(address: string): PeerAddress | undefined {
	const local = /^(\d+)(?:\/([A-Za-z0-9_.-]+))?$/.exec(address);
	if (local) return { pid: Number(local[1]), ...(local[2] ? { id: local[2] } : {}) };
	const remote = /^([A-Za-z0-9._-]+):(\d+)(?:\/([A-Za-z0-9_.-]+))?$/.exec(address);
	if (!remote) return undefined;
	return { host: remote[1], pid: Number(remote[2]), ...(remote[3] ? { id: remote[3] } : {}) };
}

/** Text form of a {@link PeerAddress}, as used for `IrcMessage.from`/`to`. */
export function formatPeerAddress(address: PeerAddress): string {
	const pid = address.id ? `${address.pid}/${address.id}` : String(address.pid);
	return address.host ? `${address.host}:${pid}` : pid;
}

/** Wire form of a session's model: `provider/id` of the selected model, else the persisted resolved selector. */
export function meshModelSelector(
	model: { provider: string; id: string } | undefined,
	resolvedModel?: string,
): string | undefined {
	if (model && model.provider !== "" && model.id !== "") return `${model.provider}/${model.id}`;
	return resolvedModel !== undefined && resolvedModel.length > 0 ? resolvedModel : undefined;
}

/** NATS relay settings that extend the mesh beyond this machine. */
export interface MeshCrossHostConfig {
	/** NATS server URLs, e.g. `["nats://nats.internal:4222"]`. */
	servers: string[];
	/** NATS token auth (preferred over user/pass when both are set). */
	token?: string;
	user?: string;
	pass?: string;
}

/** Relay lifecycle of one instance. */
export type MeshCrossHostState = "off" | "connecting" | "up" | "down";

/** Relay status surfaced by `mesh.crossHostStatus()`. */
export interface MeshCrossHostStatus {
	/** Whether a relay was configured at all. */
	enabled: boolean;
	state: MeshCrossHostState;
	/** Remote instances currently known through the relay. */
	peers: number;
	/** Last relay or delivery error, when the relay reported one. */
	lastError?: string;
}
