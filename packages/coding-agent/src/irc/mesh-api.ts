/**
 * The extension-facing mesh surface (`pi.mesh`): roster, direct send,
 * broadcast, and this instance's roster name.
 *
 * Split out of `mesh-link.ts` so the extension loader can reference the
 * unavailable stub without pulling the mesh link's static graph, and so
 * `mesh.ts` can apply a name alias set before the link existed.
 */
import type { MeshActions } from "../extensibility/extensions/types";
import type { MeshPeerInfo } from "../extensibility/shared-events";
import { AgentRegistry } from "../registry/agent-registry";
import { IrcBus } from "./bus";
import type { IrcDeliveryReceipt, MeshPriority } from "./irc-types";
import { agentMesh } from "./mesh";
import { formatPeerAddress, parsePeerAddress } from "./mesh-protocol";
import type { MeshCrossHostConfig, MeshCrossHostStatus, MeshPeer } from "./mesh-protocol";

/**
 * Roster name set before the mesh link existed. A link that did not exist has
 * published nothing, so an alias of `undefined` (restore the derived name)
 * needs no storage: the link publishes the derived name when it joins.
 */
let pendingNameAlias: string | undefined;

/** Remembers a `setName` that arrived before the mesh link existed. */
export function setMeshNameAlias(name: string | undefined) {
	pendingNameAlias = name;
}

/** Consumes the pending name alias; `undefined` when none is waiting. */
export function takeMeshNameAlias() {
	const name = pendingNameAlias;
	pendingNameAlias = undefined;
	return name;
}

/** Remembers a cross-host relay config that arrived before the mesh link existed. */
let pendingCrossHost: MeshCrossHostConfig | undefined;

/** Remembers a `setCrossHost` that arrived before the mesh link existed. */
export function setMeshCrossHost(config: MeshCrossHostConfig | undefined) {
	pendingCrossHost = config;
}

/** Consumes the pending cross-host config; `undefined` when none is waiting. */
export function takeMeshCrossHost() {
	const config = pendingCrossHost;
	pendingCrossHost = undefined;
	return config;
}

/** Projects a roster peer into the extension-facing shape. */
export function toPeerInfo(peer: MeshPeer) {
	return {
		pid: peer.pid,
		...(peer.host !== undefined ? { host: peer.host } : {}),
		...(peer.name !== undefined ? { name: peer.name } : {}),
		...(peer.title !== undefined ? { title: peer.title } : {}),
		project: peer.project,
		...(peer.sessionId !== undefined ? { sessionId: peer.sessionId } : {}),
		status: peer.status,
		...(peer.cwd !== undefined ? { cwd: peer.cwd } : {}),
	} satisfies MeshPeerInfo;
}

/**
 * Builds the `pi.mesh` surface for one sender agent. Addressing follows the
 * IRC bus: `<pid>` / `<pid>/<id>` names another instance's agent, any other
 * id a local one.
 */
export function createMeshApi(senderId: string) {
	return {
		peers() {
			return (agentMesh()?.peers({ allProjects: true }) ?? []).map(toPeerInfo);
		},
		async send({ to, body, priority }: { to: string; body: string; priority?: MeshPriority }) {
			const address = parsePeerAddress(to);
			const mesh = agentMesh();
			if (mesh && address && (address.host !== undefined || address.pid !== process.pid)) {
				return mesh.send(address, senderId, body, undefined, priority);
			}
			return IrcBus.global().send({
				from: senderId,
				to,
				body,
				localOnly: false,
				...(priority !== undefined ? { priority } : {}),
			});
		},
		async broadcast({
			target,
			body,
			priority,
		}: {
			target: "all" | "project" | string[];
			body: string;
			priority?: MeshPriority;
		}) {
			const mesh = agentMesh();
			const recipients = new Set<string>();
			if (target === "all" || target === "project") {
				for (const peer of mesh?.peers({ allProjects: target === "all" }) ?? []) {
					recipients.add(formatPeerAddress(peer));
				}
				for (const ref of AgentRegistry.global().listVisibleTo(senderId)) {
					if (ref.id !== senderId) recipients.add(ref.id);
				}
			} else {
				for (const id of target) recipients.add(id);
			}
			const receipts: IrcDeliveryReceipt[] = [];
			for (const to of recipients) {
				receipts.push(
					await IrcBus.global().send({
						from: senderId,
						to,
						body,
						localOnly: false,
						broadcast: true,
						...(priority !== undefined ? { priority } : {}),
					}),
				);
			}
			return receipts;
		},
		setName(name: string | undefined) {
			const mesh = agentMesh();
			if (mesh) {
				mesh.setName(name);
				return;
			}
			setMeshNameAlias(name);
		},
		setCrossHost(config: MeshCrossHostConfig | null) {
			const mesh = agentMesh();
			if (mesh) {
				mesh.setCrossHost(config);
				return;
			}
			setMeshCrossHost(config ?? undefined);
		},
		crossHostStatus(): MeshCrossHostStatus {
			return agentMesh()?.crossHostStatus() ?? { enabled: false, state: "off", peers: 0 };
		},
	} satisfies MeshActions;
}

const MESH_UNAVAILABLE = "Agent mesh is not connected — cross-instance messaging is unavailable in this session.";

const unavailableMesh: MeshActions = {
	peers: () => [],
	send: async ({ to }) => ({ to, outcome: "failed", error: MESH_UNAVAILABLE }),
	broadcast: async () => [{ to: "*", outcome: "failed", error: MESH_UNAVAILABLE }],
	// Config pushes stash rather than drop: a factory-time capture (before the
	// session's wiring lands) survives until bindAgentMesh creates the link and
	// applies the pending name alias and cross-host config.
	setName: (name) => {
		setMeshNameAlias(name);
	},
	setCrossHost: (config) => {
		setMeshCrossHost(config ?? undefined);
	},
	crossHostStatus: () => ({ enabled: false, state: "off", peers: 0 }),
};

/**
 * Frozen `pi.mesh` stub for sessions without mesh wiring, and for factory
 * captures made before the session's wiring lands. Extensions should access
 * `pi.mesh` inside handlers and tool executes, not at factory time. Config
 * pushes (`setName`, `setCrossHost`) are the exception: they stash here and
 * are applied when the link joins, so factory-time configuration is not lost.
 */
export const UNAVAILABLE_MESH: MeshActions = Object.freeze(unavailableMesh);
