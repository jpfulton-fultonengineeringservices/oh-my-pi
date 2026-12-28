/**
 * Cross-host relay bridge tests: a fake in-memory NATS client drives the
 * bridge through announce, bye, TTL eviction, inbox delivery and the
 * request/reply failure modes.
 */
import { hostname } from "node:os";
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { MeshNatsBridge } from "../../src/irc/mesh-nats";
import type { MeshNatsHost, NatsClientLike, NatsMsgLike, RemoteDeliveryEnvelope } from "../../src/irc/mesh-nats";
import type { IrcDeliveryReceipt } from "../../src/irc/irc-types";
import type { MeshState } from "../../src/irc/mesh-protocol";

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const ANNOUNCE = "omp.mesh.v4.announce";
const BYE = "omp.mesh.v4.bye";
const PEER_TTL_MS = 90_000;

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

/** The NATS subset the bridge uses, recorded per subject. */
class FakeNats implements NatsClientLike {
	readonly published: { subject: string; payload: Record<string, unknown> | undefined }[] = [];
	readonly announceQueue = asyncQueue<NatsMsgLike>();
	readonly byeQueue = asyncQueue<NatsMsgLike>();
	readonly inboxQueue = asyncQueue<NatsMsgLike>();
	readonly statusQueue = asyncQueue<{ type: string }>();
	requestHandler:
		| ((subject: string, payload: Record<string, unknown> | undefined) => Promise<NatsMsgLike>)
		| undefined;
	closed = false;

	publish(subject: string, payload?: Uint8Array) {
		this.published.push({
			subject,
			payload: payload ? (JSON.parse(decoder.decode(payload)) as Record<string, unknown>) : undefined,
		});
	}

	async request(subject: string, payload?: Uint8Array, _opts?: { timeout?: number }) {
		if (!this.requestHandler) throw Object.assign(new Error("no route"), { code: "503" });
		return this.requestHandler(
			subject,
			payload ? (JSON.parse(decoder.decode(payload)) as Record<string, unknown>) : undefined,
		);
	}

	subscribe(subject: string) {
		if (subject === ANNOUNCE) return this.announceQueue.iterable;
		if (subject === BYE) return this.byeQueue.iterable;
		return this.inboxQueue.iterable;
	}

	async close() {
		this.closed = true;
	}

	status() {
		return this.statusQueue.iterable;
	}
}

function fakeState(overrides: Partial<MeshState> = {}) {
	return {
		project: "/tmp/mesh-nats",
		sessionFile: null,
		status: "unknown",
		agents: [],
		...overrides,
	} satisfies MeshState;
}

function fakeHost(overrides: Partial<MeshNatsHost> = {}) {
	const announced: { host: string; pid: number; state: MeshState }[] = [];
	const gone: { host: string; pid: number }[] = [];
	const delivered: RemoteDeliveryEnvelope[] = [];
	return {
		announced,
		gone,
		delivered,
		host: {
			currentState: () => fakeState(),
			peerAnnounced: (host, pid, state) => {
				announced.push({ host, pid, state });
			},
			peerGone: (host, pid) => {
				gone.push({ host, pid });
			},
			deliverRemote: async envelope => {
				delivered.push(envelope);
				const receipt: IrcDeliveryReceipt = { to: envelope.to, outcome: "injected" };
				return receipt;
			},
			...overrides,
		} satisfies MeshNatsHost,
	};
}

function remoteAnnounce(host: string, pid: number) {
	return encoder.encode(JSON.stringify({ host, pid, ...fakeState() }));
}

function envelope(overrides: Partial<RemoteDeliveryEnvelope> = {}) {
	return {
		id: "d1",
		fromHost: "otherhost",
		fromPid: 4242,
		from: "4242",
		to: "Main",
		body: "hello",
		...overrides,
	} satisfies RemoteDeliveryEnvelope;
}

/** Let the bridge's microtask chain (connect, subscribe, handle) settle. */
async function flush(rounds = 30) {
	for (let i = 0; i < rounds; i++) await Promise.resolve();
}

describe("MeshNatsBridge", () => {
	let bridge: MeshNatsBridge | undefined;

	afterEach(() => {
		bridge?.stop();
		bridge = undefined;
	});

	function start(host: MeshNatsHost, client: FakeNats) {
		const created = new MeshNatsBridge(host, { servers: ["nats://fake:4222"] }, async () => client);
		created.start();
		bridge = created;
		return created;
	}

	test("announces itself on connect and tracks a remote peer", async () => {
		const client = new FakeNats();
		const host = fakeHost();
		start(host.host, client);
		await flush();
		expect(bridge?.state).toBe("up");
		const own = client.published.filter(message => message.subject === ANNOUNCE);
		expect(own.length).toBeGreaterThan(0);
		expect(own[0]?.payload?.host).toBe(hostname());
		expect(own[0]?.payload?.pid).toBe(process.pid);

		client.announceQueue.push({ data: remoteAnnounce("otherhost", 4242), respond: () => true });
		await flush();
		expect(host.announced).toHaveLength(1);
		expect(host.announced[0]?.host).toBe("otherhost");
		expect(host.announced[0]?.pid).toBe(4242);
	});

	test("carries the announced model of the main agent and every subagent through parseState", async () => {
		const client = new FakeNats();
		const host = fakeHost();
		start(host.host, client);
		await flush();
		const payload = {
			host: "otherhost",
			pid: 4242,
			...fakeState({
				model: "litellm/cluster/main-model",
				agents: [{ id: "0-Explore", status: "idle", sessionFile: "/x/sub.jsonl", model: "openai/gpt-5" }],
			}),
		};
		client.announceQueue.push({ data: encoder.encode(JSON.stringify(payload)), respond: () => true });
		await flush();
		expect(host.announced).toHaveLength(1);
		expect(host.announced[0]?.state.model).toBe("litellm/cluster/main-model");
		expect(host.announced[0]?.state.agents[0]?.model).toBe("openai/gpt-5");
	});

	test("ignores an announce echoing this instance", async () => {
		const client = new FakeNats();
		const host = fakeHost();
		start(host.host, client);
		await flush();
		client.announceQueue.push({ data: remoteAnnounce(hostname(), process.pid), respond: () => true });
		await flush();
		expect(host.announced).toHaveLength(0);
	});

	test("drops a peer on bye", async () => {
		const client = new FakeNats();
		const host = fakeHost();
		start(host.host, client);
		await flush();
		client.announceQueue.push({ data: remoteAnnounce("otherhost", 4242), respond: () => true });
		await flush();
		expect(host.announced).toHaveLength(1);
		client.byeQueue.push({
			data: encoder.encode(JSON.stringify({ host: "otherhost", pid: 4242 })),
			respond: () => true,
		});
		await flush();
		expect(host.gone).toEqual([{ host: "otherhost", pid: 4242 }]);
	});

	test("delivers an inbox envelope and replies with the receipt", async () => {
		const client = new FakeNats();
		const host = fakeHost();
		start(host.host, client);
		await flush();
		let replied: Record<string, unknown> | undefined;
		client.inboxQueue.push({
			data: encoder.encode(JSON.stringify(envelope())),
			respond: data => {
				replied = data ? (JSON.parse(decoder.decode(data)) as Record<string, unknown>) : undefined;
				return true;
			},
		});
		await flush();
		expect(host.delivered).toHaveLength(1);
		expect(host.delivered[0]?.body).toBe("hello");
		expect(replied).toMatchObject({ to: "Main", outcome: "injected" });
	});

	test("answers malformed and non-envelope inbox requests with failed receipts", async () => {
		const client = new FakeNats();
		const host = fakeHost();
		start(host.host, client);
		await flush();
		let replied: Record<string, unknown> | undefined;
		const respond = (data?: Uint8Array) => {
			replied = data ? (JSON.parse(decoder.decode(data)) as Record<string, unknown>) : undefined;
			return true;
		};
		client.inboxQueue.push({ data: encoder.encode("{not json"), respond });
		await flush();
		expect(host.delivered).toHaveLength(0);
		expect(replied).toMatchObject({ outcome: "failed" });
		expect(String(replied?.error)).toContain("Malformed");

		client.inboxQueue.push({ data: encoder.encode(JSON.stringify({ hello: "world" })), respond });
		await flush();
		expect(host.delivered).toHaveLength(0);
		expect(replied).toMatchObject({ outcome: "failed" });
	});

	test("answers a throwing deliverRemote with a failed receipt", async () => {
		const client = new FakeNats();
		const host = fakeHost({
			deliverRemote: async () => {
				throw new Error("bus down");
			},
		});
		start(host.host, client);
		await flush();
		let replied: Record<string, unknown> | undefined;
		client.inboxQueue.push({
			data: encoder.encode(JSON.stringify(envelope())),
			respond: data => {
				replied = data ? (JSON.parse(decoder.decode(data)) as Record<string, unknown>) : undefined;
				return true;
			},
		});
		await flush();
		expect(replied).toMatchObject({ outcome: "failed" });
		expect(String(replied?.error)).toBe("bus down");
	});

	test("sendRequest refuses while the relay is not up", async () => {
		const client = new FakeNats();
		const host = fakeHost();
		const idle = new MeshNatsBridge(host.host, { servers: ["nats://fake:4222"] }, async () => client);
		const receipt = await idle.sendRequest({ host: "otherhost", pid: 4242 }, envelope());
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toBe("Cross-host mesh relay is not connected.");
		expect(receipt.to).toBe("otherhost:4242");
	});

	test("sendRequest maps no-responder and timeout errors", async () => {
		const client = new FakeNats();
		const host = fakeHost();
		const bridge = start(host.host, client);
		await flush();
		client.requestHandler = async () => {
			throw Object.assign(new Error("no responders"), { code: "503" });
		};
		const noRoute = await bridge.sendRequest({ host: "otherhost", pid: 4242 }, envelope());
		expect(noRoute.error).toBe("No cross-host instance listening at otherhost:4242.");
		client.requestHandler = async () => {
			throw Object.assign(new Error("timeout"), { code: "TIMEOUT" });
		};
		const timedOut = await bridge.sendRequest({ host: "otherhost", pid: 4242 }, envelope());
		expect(timedOut.error).toBe("Delivery unconfirmed (timed out).");
	});

	test("sendRequest parses a well-formed reply", async () => {
		const client = new FakeNats();
		const host = fakeHost();
		const bridge = start(host.host, client);
		await flush();
		client.requestHandler = async () => ({
			data: encoder.encode(JSON.stringify({ to: "Main", outcome: "injected" })),
			respond: () => true,
		});
		const receipt = await bridge.sendRequest({ host: "otherhost", pid: 4242 }, envelope());
		expect(receipt.outcome).toBe("injected");
	});

	test("follows connection status and re-announces on reconnect", async () => {
		const client = new FakeNats();
		const host = fakeHost();
		const bridge = start(host.host, client);
		await flush();
		expect(bridge.state).toBe("up");
		const announcesBefore = client.published.filter(message => message.subject === ANNOUNCE).length;

		client.statusQueue.push({ type: "disconnect" });
		await flush();
		expect(bridge.state).toBe("down");

		client.statusQueue.push({ type: "reconnect" });
		await flush();
		expect(bridge.state).toBe("up");
		expect(client.published.filter(message => message.subject === ANNOUNCE).length).toBeGreaterThan(announcesBefore);
	});

	test("stop publishes bye and closes the client", async () => {
		const client = new FakeNats();
		const host = fakeHost();
		const bridge = start(host.host, client);
		await flush();
		bridge.stop();
		expect(client.closed).toBe(true);
		const byes = client.published.filter(message => message.subject === BYE);
		expect(byes.length).toBeGreaterThan(0);
		expect(byes.at(-1)?.payload?.host).toBe(hostname());
		expect(byes.at(-1)?.payload?.pid).toBe(process.pid);
	});
});

describe("MeshNatsBridge peer TTL", () => {
	beforeEach(() => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date("2026-01-01T00:00:00Z"));
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	test("evicts a peer unseen past the TTL on a heartbeat", async () => {
		const client = new FakeNats();
		const host = fakeHost();
		const bridge = new MeshNatsBridge(host.host, { servers: ["nats://fake:4222"] }, async () => client);
		bridge.start();
		await flush();
		client.announceQueue.push({ data: remoteAnnounce("otherhost", 4242), respond: () => true });
		await flush();
		expect(host.announced).toHaveLength(1);

		jest.setSystemTime(Date.now() + PEER_TTL_MS + 1_000);
		jest.advanceTimersByTime(PEER_TTL_MS + 1_000);
		await flush();
		expect(host.gone).toEqual([{ host: "otherhost", pid: 4242 }]);
		bridge.stop();
	});
});
