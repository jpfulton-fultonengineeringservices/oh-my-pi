import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonClient, DaemonTunnel } from "../../src/daemon/protocol";
import { IrcBus } from "../../src/irc/bus";
import { createMeshApi } from "../../src/irc/mesh-api";
import { AgentMesh } from "../../src/irc/mesh-link";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";

/**
 * Delivery witnesses: the wake budgets (20 normal / 5 urgent per 10 minutes),
 * the low-progress queued path, and failed receipts for unknown broadcast legs.
 * Each test is a red-before witness: mutate the budget or receipt logic and the
 * matching assertion goes red.
 */

/** A fake mesh room: captures everything this instance sends and can feed MeshDown messages. */
interface FakeRoom {
	mesh: AgentMesh;
	sent: string[];
	connectDone: Promise<void>;
	feed: (message: unknown) => void;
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
			getSessionId: () => "witness-session",
			getSessionName: () => undefined,
			getCwd: () => projectDir,
			onSessionNameChanged: () => () => {},
			onLocationChanged: () => () => {},
		},
		registerSessionChangeCallback: () => () => {},
		emitMeshExtensionEvent: () => {},
		subscribe: () => () => {},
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

function feedDelivers(room: FakeRoom, prefix: string, count: number, priority?: string) {
	for (let i = 0; i < count; i++) {
		room.feed({
			t: "deliver",
			id: `${prefix}-${i}`,
			fromPid: 424242,
			from: "main",
			to: "Main",
			body: `${prefix} ${i}`,
			...(priority ? { priority } : {}),
		});
	}
}

describe("mesh delivery witnesses", () => {
	let dir: string;
	const rooms: AgentMesh[] = [];

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		dir = mkdtempSync(join(tmpdir(), "mesh-witness-"));
	});

	afterEach(() => {
		for (const mesh of rooms.splice(0)) mesh.stop();
		rmSync(dir, { recursive: true, force: true });
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	test("W2: low progress never consumes the normal wake budget", async () => {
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
		feedDelivers(room, "low", 20, "low");
		await waitForReceipts(room, 20);
		let receipts = parsedMessages(room)
			.filter(message => message.t === "receipt")
			.map(message => message.receipt);
		expect(receipts.every(receipt => receipt.outcome === "queued")).toBe(true);
		expect(delivered.filter(message => String(message.body).startsWith("low "))).toHaveLength(0);
		// The normal budget is untouched: 20 normals from the same peer all deliver.
		feedDelivers(room, "normal", 20);
		await waitForReceipts(room, 40);
		receipts = parsedMessages(room)
			.filter(message => message.t === "receipt")
			.map(message => message.receipt);
		expect(receipts.slice(20).every(receipt => receipt.outcome !== "failed" && receipt.outcome !== "queued")).toBe(
			true,
		);
		expect(delivered.filter(message => String(message.body).startsWith("normal "))).toHaveLength(20);
	});

	test("W3: urgent budget is independent of the normal budget and enforced", async () => {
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
		feedDelivers(room, "urgent", 5, "urgent");
		await waitForReceipts(room, 5);
		expect(delivered.filter(message => String(message.body).startsWith("urgent "))).toHaveLength(5);
		// The 6th urgent is refused; the refusal names the urgent cap.
		room.feed({
			t: "deliver",
			id: "urgent-6",
			fromPid: 424242,
			from: "main",
			to: "Main",
			body: "urgent 6",
			priority: "urgent",
		});
		await waitForReceipts(room, 6);
		let receipts = parsedMessages(room)
			.filter(message => message.t === "receipt")
			.map(message => message.receipt);
		expect(receipts[5]!.outcome).toBe("failed");
		expect(receipts[5]!.error).toContain("at most 5 urgent messages");
		// The normal budget is still whole: 20 normals all deliver.
		feedDelivers(room, "normal", 20);
		await waitForReceipts(room, 26);
		receipts = parsedMessages(room)
			.filter(message => message.t === "receipt")
			.map(message => message.receipt);
		expect(receipts.slice(6, 26).every(receipt => receipt.outcome !== "failed" && receipt.outcome !== "queued")).toBe(
			true,
		);
		expect(delivered.filter(message => String(message.body).startsWith("normal "))).toHaveLength(20);
		// The 21st normal is refused by the normal cap.
		room.feed({ t: "deliver", id: "normal-20", fromPid: 424242, from: "main", to: "Main", body: "normal 20" });
		await waitForReceipts(room, 27);
		receipts = parsedMessages(room)
			.filter(message => message.t === "receipt")
			.map(message => message.receipt);
		expect(receipts[26]!.outcome).toBe("failed");
		expect(receipts[26]!.error).toContain("at most 20 messages");
		expect(delivered.filter(message => String(message.body).startsWith("normal "))).toHaveLength(20);
	});

	test("W4a: broadcast to unknown agents fails every leg with a receipt", async () => {
		const api = createMeshApi("Witness");
		const receipts = await api.broadcast({ target: ["ghost-1", "ghost-2"], body: "into the void" });
		expect(receipts).toHaveLength(2);
		expect(receipts.every(receipt => receipt.outcome === "failed")).toBe(true);
		expect(receipts.every(receipt => receipt.error?.includes("Unknown agent"))).toBe(true);
	});

	test("W4b: broadcast mixes delivered and failed legs per agent", async () => {
		IrcBus.resetGlobalForTests();
		AgentRegistry.global().register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: liveSession([]),
			status: "running",
		});
		const api = createMeshApi("Witness");
		const receipts = await api.broadcast({ target: ["Main", "ghost"], body: "mixed bag" });
		expect(receipts).toHaveLength(2);
		expect(receipts[0]!.outcome).not.toBe("failed");
		expect(receipts[1]!.outcome).toBe("failed");
		expect(receipts[1]!.error).toContain("Unknown agent");
	});
});
