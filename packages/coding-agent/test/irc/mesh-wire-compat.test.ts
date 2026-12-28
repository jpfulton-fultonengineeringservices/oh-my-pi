import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonClient, DaemonTunnel } from "../../src/daemon/protocol";
import { IrcBus } from "../../src/irc/bus";
import { AgentMesh } from "../../src/irc/mesh-link";
import { meshModelSelector } from "../../src/irc/mesh-protocol";
import type { NatsClientLike, NatsMsgLike } from "../../src/irc/mesh-nats";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";

/** A fake mesh room: captures everything this instance sends and can feed MeshDown messages. */
interface FakeRoom {
	mesh: AgentMesh;
	sent: string[];
	connectDone: Promise<void>;
	feed: (message: unknown) => void;
	feedRaw: (line: string) => void;
}

function fakeRoom(caps: Record<string, number>, projectDir: string) {
	const sent: string[] = [];
	let onData: ((chunk: Uint8Array) => void) | undefined;
	const encoder = new TextEncoder();
	const { promise: connectDone, resolve: markConnectDone } = Promise.withResolvers<void>();
	const tunnel = {
		send: (data: string | Uint8Array) => {
			sent.push(typeof data === "string" ? data : new TextDecoder().decode(data));
			return true;
		},
		start: (startOnData: (chunk: Uint8Array) => void, _onClose: (reason: string | null) => void) => {
			onData = startOnData;
		},
		close: () => {},
	} as unknown as DaemonTunnel;
	const client = {
		welcome: { caps },
		open: async () => ({ lease: "lease-1", unit: { id: "unit-1" } }),
		release: async () => {},
		attach: async () => tunnel,
		onReconnect: () => () => {},
		close: () => {},
	} as unknown as DaemonClient;
	const session = {
		sessionManager: {
			getSessionFile: () => null,
			getSessionId: () => "wire-compat-session",
			getSessionName: () => undefined,
			getCwd: () => projectDir,
			onSessionNameChanged: () => () => {},
			onLocationChanged: () => () => {},
		},
		registerSessionChangeCallback: () => () => {},
		emitMeshExtensionEvent: () => {},
		subscribe: () => () => {},
		model: { provider: "litellm", id: "cluster/wire-model" },
	} as unknown as AgentSession;
	const mesh = new AgentMesh(projectDir, session, async () => {
		markConnectDone();
		return client;
	});
	return {
		mesh,
		sent,
		connectDone,
		feed: (message: unknown) => onData?.(encoder.encode(`${JSON.stringify(message)}\n`)),
		feedRaw: (line: string) => onData?.(encoder.encode(line)),
	};
}

async function settle(ms = 25) {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	await promise;
}

function parsedMessages(room: FakeRoom) {
	return room.sent.map(raw => JSON.parse(raw) as Record<string, any>);
}

async function waitForLink(room: FakeRoom) {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (parsedMessages(room).some(message => message.t === "state")) return;
		await settle(5);
	}
	throw new Error("mesh link never published state");
}

async function waitForReceipts(room: FakeRoom, count: number) {
	for (let attempt = 0; attempt < 400; attempt++) {
		if (parsedMessages(room).filter(message => message.t === "receipt").length >= count) return;
		await settle(5);
	}
	throw new Error("expected receipts the fake room never produced");
}

function liveSession(delivered: Array<Record<string, any>>) {
	return {
		isStreaming: false,
		hasIrcInterrupts: false,
		deliverIrcMessage: (message: Record<string, any>) => {
			delivered.push(message);
		},
	} as unknown as AgentSession;
}

const relayEncoder = new TextEncoder();

/** An async queue whose iterable yields pushed values, bridging sync pushes to `for await`. */
function asyncQueue<T>() {
	const queue: T[] = [];
	let wake = Promise.withResolvers<void>();
	return {
		push(value: T) {
			queue.push(value);
			wake.resolve();
			wake = Promise.withResolvers<void>();
		},
		iterable: {
			async *[Symbol.asyncIterator]() {
				for (;;) {
					while (queue.length > 0) yield queue.shift()!;
					await wake.promise;
				}
			},
		},
	};
}

/** The NATS subset the relay bridge uses, with a pushable announce queue. */
class FakeNats implements NatsClientLike {
	readonly announceQueue = asyncQueue<NatsMsgLike>();
	readonly idleQueue = asyncQueue<NatsMsgLike>();
	readonly statusQueue = asyncQueue<{ type: string }>();
	requestImpl?: (subject: string, payload?: Uint8Array) => Promise<NatsMsgLike>;

	publish() {}

	async request(subject: string, payload?: Uint8Array): Promise<NatsMsgLike> {
		if (this.requestImpl) return this.requestImpl(subject, payload);
		throw Object.assign(new Error("no route"), { code: "503" });
	}

	subscribe(subject: string) {
		return subject === "omp.mesh.v4.announce" ? this.announceQueue.iterable : this.idleQueue.iterable;
	}

	async close() {}

	status() {
		return this.statusQueue.iterable;
	}
}

async function waitForRelayUp(room: FakeRoom) {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (room.mesh.crossHostStatus().state === "up") return;
		await settle(5);
	}
	throw new Error("cross-host relay never came up");
}

async function waitForPeer(room: FakeRoom, check: () => boolean) {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (check()) return;
		await settle(5);
	}
	throw new Error("peer never appeared in the roster");
}

describe("meshModelSelector", () => {
	test("prefers the live model selector", () => {
		expect(meshModelSelector({ provider: "litellm", id: "a/b" })).toBe("litellm/a/b");
		expect(meshModelSelector({ provider: "litellm", id: "a/b" }, "openai/fallback")).toBe("litellm/a/b");
	});

	test("falls back to the persisted resolved selector", () => {
		expect(meshModelSelector(undefined, "openai/gpt-5")).toBe("openai/gpt-5");
		expect(meshModelSelector({ provider: "", id: "x" }, "openai/gpt-5")).toBe("openai/gpt-5");
		expect(meshModelSelector({ provider: "litellm", id: "" }, "openai/gpt-5")).toBe("openai/gpt-5");
	});

	test("yields undefined without anything selectable", () => {
		expect(meshModelSelector(undefined)).toBeUndefined();
		expect(meshModelSelector(undefined, "")).toBeUndefined();
		expect(meshModelSelector(undefined, undefined)).toBeUndefined();
		expect(meshModelSelector({ provider: "", id: "" })).toBeUndefined();
	});
});

describe("agent mesh v3/v4 wire compatibility", () => {
	let dir: string;
	const rooms: AgentMesh[] = [];

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		dir = mkdtempSync(join(tmpdir(), "mesh-wire-compat-"));
	});

	afterEach(() => {
		for (const mesh of rooms.splice(0)) mesh.stop();
		rmSync(dir, { recursive: true, force: true });
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	test("a room advertising agents caps 3 is never joined (v3 peer)", async () => {
		const room = fakeRoom({ agents: 3 }, dir);
		rooms.push(room.mesh);
		await room.connectDone;
		// The caps gate refuses before open/attach, so nothing is ever emitted.
		expect(room.sent).toHaveLength(0);
		const receipt = await room.mesh.send({ pid: 424242 }, "Main", "hello from a v3 peer");
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain("Not connected to the agent mesh.");
	});

	test("a room advertising agents caps 4 is joined and publishes state", async () => {
		const room = fakeRoom({ agents: 4 }, dir);
		rooms.push(room.mesh);
		await waitForLink(room);
		const state = parsedMessages(room).find(message => message.t === "state");
		expect(state?.state.project).toBe(room.mesh.project);
		expect(state?.state.sessionFile).toBeNull();
		expect(state?.state.model).toBe("litellm/cluster/wire-model");
	});

	test("send omits priority when unset and carries it when set", async () => {
		const room = fakeRoom({ agents: 4 }, dir);
		rooms.push(room.mesh);
		await waitForLink(room);
		room.feed({ t: "peer", peer: { pid: 424242, project: room.mesh.project, status: "idle" } });
		void room.mesh.send({ pid: 424242 }, "Main", "no priority here");
		void room.mesh.send({ pid: 424242 }, "Main", "urgent body", undefined, "urgent");
		const sends = parsedMessages(room).filter(message => message.t === "send");
		expect(sends).toHaveLength(2);
		expect(sends[0]!.toPid).toBe(424242);
		expect(sends[0]!.from).toBe("Main");
		expect(sends[0]!.body).toBe("no priority here");
		expect("priority" in sends[0]!).toBe(false);
		expect(sends[1]!.priority).toBe("urgent");
	});

	test("send to an unknown pid returns a failed receipt instead of vanishing", async () => {
		const room = fakeRoom({ agents: 4 }, dir);
		rooms.push(room.mesh);
		await waitForLink(room);
		const receipt = await room.mesh.send({ pid: 777777 }, "Main", "is anyone there?");
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain("No live omp instance with pid 777777");
	});

	test("send to a remote host without a relay refuses with a failed receipt", async () => {
		const room = fakeRoom({ agents: 4 }, dir);
		rooms.push(room.mesh);
		await waitForLink(room);
		const receipt = await room.mesh.send({ host: "otherhost", pid: 4242 }, "Main", "cross-host?");
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain("Cross-host mesh relay is not configured.");
		expect(receipt.to).toBe("otherhost:4242");
	});

	test("send to a bridge inbox at pid 0 skips the announce check and reaches the NATS inbox", async () => {
		const room = fakeRoom({ agents: 4 }, dir);
		rooms.push(room.mesh);
		await waitForLink(room);
		const requests: Array<{ subject: string; envelope: Record<string, unknown> }> = [];
		const fake = new FakeNats();
		fake.requestImpl = async (subject, payload) => {
			requests.push({ subject, envelope: JSON.parse(new TextDecoder().decode(payload!)) });
			return {
				data: relayEncoder.encode(JSON.stringify({ outcome: "injected" })),
				respond: () => true,
			} as NatsMsgLike;
		};
		room.mesh.setCrossHost({ servers: ["nats://fake:4222"] }, async () => fake);
		await waitForRelayUp(room);
		const receipt = await room.mesh.send({ host: "herald-bridge", pid: 0, id: "operator" }, "Main", "ack");
		expect(receipt).toEqual({ to: "herald-bridge:0/operator", outcome: "injected" });
		expect(requests).toHaveLength(1);
		expect(requests[0]!.subject).toBe("omp.mesh.v4.inbox.herald-bridge.0");
		expect(requests[0]!.envelope).toMatchObject({ from: "Main", to: "operator", body: "ack" });
	});

	test("a same-host peer announced on the relay before the roster names it appears once", async () => {
		const room = fakeRoom({ agents: 4 }, dir);
		rooms.push(room.mesh);
		await waitForLink(room);
		const project = room.mesh.project!;
		const fake = new FakeNats();
		room.mesh.setCrossHost({ servers: ["nats://fake:4222"] }, async () => fake);
		await waitForRelayUp(room);
		// Another instance on THIS host announces on the relay before the room roster names it.
		fake.announceQueue.push({
			data: relayEncoder.encode(
				JSON.stringify({
					host: hostname(),
					pid: 555001,
					project,
					sessionFile: null,
					status: "unknown",
					agents: [],
				}),
			),
			respond: () => true,
		});
		await waitForPeer(room, () => room.mesh.remotePeer(hostname(), 555001) !== undefined);
		expect(room.mesh.peers().filter(peer => peer.pid === 555001)).toHaveLength(1);
		// The roster now names the same pid locally: the relay copy must not double it.
		room.feed({ t: "roster", peers: [{ pid: 555001, project, status: "idle" }] });
		await waitForPeer(room, () => room.mesh.peer(555001) !== undefined);
		expect(room.mesh.peers().filter(peer => peer.pid === 555001)).toHaveLength(1);
	});

	test("a v3-shaped deliver (no priority key) degrades to a normal wake", async () => {
		const room = fakeRoom({ agents: 4 }, dir);
		rooms.push(room.mesh);
		await waitForLink(room);
		const delivered: Array<Record<string, any>> = [];
		AgentRegistry.global().register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: liveSession(delivered),
			status: "running",
		});
		room.feed({ t: "deliver", id: "d1", fromPid: 424242, from: "main", to: "Main", body: "legacy peer message" });
		await waitForReceipts(room, 1);
		const receipt = parsedMessages(room).find(message => message.t === "receipt");
		expect(receipt!.receipt.outcome).not.toBe("failed");
		expect(receipt!.receipt.outcome).not.toBe("queued");
		expect(delivered).toHaveLength(1);
		expect(delivered[0]!.priority).toBeUndefined();
		// The normal budget was spent once: the same peer can still send.
		room.feed({ t: "deliver", id: "d2", fromPid: 424242, from: "main", to: "Main", body: "again" });
		await waitForReceipts(room, 2);
		expect(delivered).toHaveLength(2);
	});

	test("a malformed line never breaks delivery of the messages around it", async () => {
		const room = fakeRoom({ agents: 4 }, dir);
		rooms.push(room.mesh);
		await waitForLink(room);
		const delivered: Array<Record<string, any>> = [];
		AgentRegistry.global().register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: liveSession(delivered),
			status: "running",
		});
		room.feedRaw("{not json\n");
		room.feed({ t: "deliver", id: "d1", fromPid: 424242, from: "main", to: "Main", body: "after garbage" });
		await waitForReceipts(room, 1);
		expect(delivered).toHaveLength(1);
	});
});
