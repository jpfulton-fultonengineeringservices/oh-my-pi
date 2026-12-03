/**
 * Durability contract for the native `memvidkb` recall freeze.
 *
 * A frozen recall exists so a resumed conversation reproduces the exact prompt bytes it
 * was cached on. Three things can silently break that, and each is pinned here:
 *
 *  - `start()` re-running the `startupRecall` queries on resume, overwriting the block the
 *    transcript already carries;
 *  - the `injectRecall` consent flag also gating *replay* of a block that was already
 *    delivered, so a consent refusal discards prompt bytes the conversation had;
 *  - the persisted memories carrying a bare uri instead of the record id a write verb
 *    addresses, so a later change report cannot name the record it describes.
 *
 * The service is stubbed in-process with `Bun.serve` exactly as
 * `test/memvidkb-injection.test.ts` does; the client is never mocked.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { memvidkbBackend } from "../src/memvidkb/backend";
import { MEMORY_RECALL_ENTRY_TYPE } from "../src/memory-backend/recall-entry";

const TOKEN = "kb-recall-durability-bearer";
const TOKEN_ENV = "MEMVIDKB_DURABILITY_TEST_TOKEN";
const SCOPE = "memvidkb:fulton:dev";
const FROZEN_TEXT = "## Memvid recall\n\nROLL THE GATEWAY FIRST.";
const FRESH_SNIPPET = "A DIFFERENT BLOCK WRITTEN LATER";
const SECRET = `ghp_${"Z".repeat(36)}`;
/** The record an edit arm rewrites, and the stamp that proves it was read. */
const PRIOR_ID = "prior-1";
const PRIOR_CAPTURED_AT = "2026-11-16T04:00:00Z";

type Recorded = { method: string; path: string; body: string };

let temp: TempDir;
let server: Bun.Server<undefined>;
let baseUrl = "";
let requests: Recorded[] = [];
let snippet = FRESH_SNIPPET;
let hitUri = "mv2://dev/records/rec-9";

function findBody(): unknown {
	return {
		query: "q",
		limit: 5,
		offset: 0,
		total: 1,
		mode: "hybrid",
		results: [
			{
				frameId: "frame-0",
				documentId: "mv2://dev/records/rec-9",
				uri: hitUri,
				score: 0.75,
				textSnippet: snippet,
				title: "Deploy",
				timestamp: 1_763_000_000,
			},
		],
	};
}

async function writeConfigTo(dir: string, overrides: Record<string, unknown> = {}): Promise<void> {
	const doc = {
		version: 1,
		context: "fulton",
		baseUrl,
		tokenEnvVar: TOKEN_ENV,
		providers: ["litellm"],
		tracks: ["dev", "notes"],
		remember: "on",
		injectRecall: true,
		...overrides,
	};
	await Bun.write(`${dir}/.memvidkb`, JSON.stringify(doc));
}

interface FakeRecallSession {
	agent: { state: { messages: unknown[] } };
	sessionManager: {
		getCwd: () => string;
		getSessionFile: () => string | null;
		getBranch: () => unknown[];
		appendCustomEntry: (customType: string, data: unknown) => void;
	};
}

/**
 * A session whose branch already carries one delivered freeze: the recall entry, then the
 * user turn that followed it — the ordering `findPersistedRecall` requires to treat the
 * block as adopted rather than merely staged.
 */
function resumedSession(cwd: string, sessionFile: string, text = FROZEN_TEXT): FakeRecallSession {
	const branch: unknown[] = [];
	const session: FakeRecallSession = {
		agent: { state: { messages: [] } },
		sessionManager: {
			getCwd: () => cwd,
			getSessionFile: () => sessionFile,
			getBranch: () => branch,
			appendCustomEntry: (customType, data) => {
				branch.push({ type: "custom", customType, data });
			},
		},
	};
	session.sessionManager.appendCustomEntry(MEMORY_RECALL_ENTRY_TYPE, {
		version: 1,
		scope: SCOPE,
		text,
		memories: [{ id: "rec-9", text: "Roll the gateway first." }],
	});
	branch.push({ type: "message", message: { role: "user", content: "deploy", timestamp: 0 } });
	return session;
}

function findRequests(): Recorded[] {
	return requests.filter(recorded => recorded.path === "/memories/dev/find");
}

function recallEntries(branch: readonly unknown[]): Array<{ data: { text: string; memories: unknown[] } }> {
	return branch.filter(
		entry =>
			(entry as { type?: string }).type === "custom" &&
			(entry as { customType?: string }).customType === MEMORY_RECALL_ENTRY_TYPE,
	) as Array<{ data: { text: string; memories: unknown[] } }>;
}

beforeEach(async () => {
	temp = TempDir.createSync("@memvidkb-durability-test-");
	requests = [];
	snippet = FRESH_SNIPPET;
	hitUri = "mv2://dev/records/rec-9";
	process.env[TOKEN_ENV] = TOKEN;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const recorded: Recorded = { method: request.method, path: url.pathname, body: await request.text() };
			requests.push(recorded);
			if (recorded.path === "/healthz") return new Response("ok", { headers: { "content-type": "text/plain" } });
			if (recorded.path.endsWith("/find")) return Response.json(findBody());
			if (recorded.path.endsWith("/records") && recorded.method === "POST") {
				return Response.json({
					id: "rec-42",
					uri: "mv2://dev/records/rec-42",
					frameId: "frame-42",
					track: "dev",
					title: null,
					tags: [],
					originActor: "fulton",
					capturedAt: "2026-11-16T04:00:00Z",
					derivedFrom: null,
				});
			}
			// The row a destructive edit must be seen before it may be overwritten; the edit
			// path refuses to send a supersede unless the caller proves it read this stamp.
			if (recorded.method === "GET" && recorded.path === `/memories/dev/records/${PRIOR_ID}`) {
				return Response.json({
					id: PRIOR_ID,
					track: "dev",
					uri: `mv2://dev/records/${PRIOR_ID}`,
					title: "Deploy",
					tags: [],
					text: "Roll the gateway before the router.",
					originActor: "fulton",
					capturedAt: PRIOR_CAPTURED_AT,
					lastVerifiedAt: null,
					derivedFrom: null,
					supersededBy: null,
				});
			}
			if (recorded.method === "POST" && recorded.path.endsWith("/supersede")) {
				return Response.json({
					priorId: PRIOR_ID,
					newId: "succ-77",
					priorUri: `mv2://dev/records/${PRIOR_ID}`,
					newUri: "mv2://dev/records/succ-77",
				});
			}
			return new Response("not found", { status: 404 });
		},
	});
	baseUrl = `http://127.0.0.1:${(server as unknown as { port: number }).port}`;
	await writeConfigTo(temp.path(), { startupRecall: ["deploy order"] });
});

afterEach(() => {
	server.stop(true);
	delete process.env[TOKEN_ENV];
	void temp.remove();
});

describe("memvidkb startup recall on resume", () => {
	it("replays the transcript's freeze instead of re-querying and re-persisting", async () => {
		const session = resumedSession(temp.path(), "/sessions/resume.jsonl");

		await memvidkbBackend.start({ session } as never);

		// The transcript already carries the block the conversation was cached on. A startup
		// query here would answer from today's track and persist a *different* block, so the
		// resumed prompt bytes would differ from the original run.
		expect(findRequests()).toHaveLength(0);
		const entries = recallEntries(session.sessionManager.getBranch());
		expect(entries).toHaveLength(1);
		expect(entries[0]?.data.text).toBe(FROZEN_TEXT);
	});

	it("issues the startup query when no freeze has been persisted yet", async () => {
		const branch: unknown[] = [];
		const session: FakeRecallSession = {
			agent: { state: { messages: [] } },
			sessionManager: {
				getCwd: () => temp.path(),
				getSessionFile: () => "/sessions/fresh.jsonl",
				getBranch: () => branch,
				appendCustomEntry: (customType, data) => {
					branch.push({ type: "custom", customType, data });
				},
			},
		};

		await memvidkbBackend.start({ session } as never);

		expect(findRequests()).toHaveLength(1);
		expect(recallEntries(branch)).toHaveLength(1);
	});

	it("does not run startup queries while .memvidkb keeps injectRecall off", async () => {
		// `injectRecall` is the operator's standing refusal of unprompted recall; a startup
		// query is unprompted recall, so it must not run behind that refusal either.
		await writeConfigTo(temp.path(), { startupRecall: ["deploy order"], injectRecall: false });
		const branch: unknown[] = [];
		const session: FakeRecallSession = {
			agent: { state: { messages: [] } },
			sessionManager: {
				getCwd: () => temp.path(),
				getSessionFile: () => "/sessions/off.jsonl",
				getBranch: () => branch,
				appendCustomEntry: (customType, data) => {
					branch.push({ type: "custom", customType, data });
				},
			},
		};

		await memvidkbBackend.start({ session } as never);

		expect(findRequests()).toHaveLength(0);
		expect(recallEntries(branch)).toHaveLength(0);
	});
});

describe("memvidkb persisted freeze replay", () => {
	it("replays a delivered freeze even when injectRecall is off", async () => {
		// Replay injects nothing new: the block is the one this conversation already carried.
		// Refusing it because new recall is disabled changes prompt bytes mid-conversation and
		// throws away the prompt-cache entries the block was frozen to protect.
		await writeConfigTo(temp.path(), { injectRecall: false, startupRecall: [] });
		const session = resumedSession(temp.path(), "/sessions/replay-off.jsonl");

		const preparation = await memvidkbBackend.beforeAgentStartPrompt(session as never, "how do I deploy?");

		expect(preparation?.context).toBe(FROZEN_TEXT);
		expect(findRequests()).toHaveLength(0);
		expect(preparation?.commit()).toBe(true);
	});

	it("still refuses a fresh recall while injectRecall is off", async () => {
		// The replay arm above must not become a way to read the service unprompted.
		await writeConfigTo(temp.path(), { injectRecall: false, startupRecall: [] });
		const branch: unknown[] = [];
		const session: FakeRecallSession = {
			agent: { state: { messages: [] } },
			sessionManager: {
				getCwd: () => temp.path(),
				getSessionFile: () => "/sessions/fresh-off.jsonl",
				getBranch: () => branch,
				appendCustomEntry: (customType, data) => {
					branch.push({ type: "custom", customType, data });
				},
			},
		};

		const preparation = await memvidkbBackend.beforeAgentStartPrompt(session as never, "how do I deploy?");

		expect(preparation).toBeUndefined();
		expect(findRequests()).toHaveLength(0);
	});
});

describe("memvidkb persisted memories carry the record handle", () => {
	it("names a record hit by its record id, which is what the write verbs address", async () => {
		const branch: unknown[] = [];
		const session: FakeRecallSession = {
			agent: { state: { messages: [] } },
			sessionManager: {
				getCwd: () => temp.path(),
				getSessionFile: () => "/sessions/record-id.jsonl",
				getBranch: () => branch,
				appendCustomEntry: (customType, data) => {
					branch.push({ type: "custom", customType, data });
				},
			},
		};

		await memvidkbBackend.start({ session } as never);

		const [entry] = recallEntries(branch);
		expect(entry?.data.memories).toEqual([{ id: "rec-9", text: FRESH_SNIPPET }]);
	});

	it("keeps the uri for a hit that names no record", async () => {
		// A document chunk is not addressable by any write verb, so the uri stays the only
		// handle it has — inventing a record id from it would fail on the next call.
		hitUri = "mv2://dev/deploy.md#chunk-0";
		const branch: unknown[] = [];
		const session: FakeRecallSession = {
			agent: { state: { messages: [] } },
			sessionManager: {
				getCwd: () => temp.path(),
				getSessionFile: () => "/sessions/doc-uri.jsonl",
				getBranch: () => branch,
				appendCustomEntry: (customType, data) => {
					branch.push({ type: "custom", customType, data });
				},
			},
		};

		await memvidkbBackend.start({ session } as never);

		const [entry] = recallEntries(branch);
		expect(entry?.data.memories).toEqual([{ id: "mv2://dev/deploy.md#chunk-0", text: FRESH_SNIPPET }]);
	});
});

describe("memvidkb write path scrubs every field it sends", () => {
	it("redacts a credential carried in the caller's context tag", async () => {
		// `content` and `title` are scrubbed; the `context=` tag is the same caller text on a
		// different field, and a token pasted there would otherwise be durable and readable
		// from every workspace bound to this context.
		const result = await memvidkbBackend.save!(
			{ agentDir: temp.path(), cwd: temp.path() },
			{ content: "Roll the gateway before the router.", context: `deploy ${SECRET}` },
		);
		expect(result.stored).toBe(1);
		const posted = requests.filter(recorded => recorded.method === "POST" && recorded.path.endsWith("/records"));
		expect(posted).toHaveLength(1);
		const body = JSON.parse(posted[0]?.body ?? "{}") as { tags?: string[] };
		expect(body.tags).toEqual(["context=deploy [REDACTED]"]);
		expect(JSON.stringify(body)).not.toContain(SECRET);
	});

	it("carries caller-supplied tags beside the derived context tag", async () => {
		// `save()` dropped `tags` on the floor before: the route documents the field and the
		// client sends it, so every record the backend wrote was untagged and unlistable by
		// any label the caller chose.
		const result = await memvidkbBackend.save!(
			{ agentDir: temp.path(), cwd: temp.path() },
			{ content: "Roll the gateway before the router.", context: "deploy order", tags: ["infra", "runbook"] },
		);
		expect(result.stored).toBe(1);
		const posted = requests.filter(recorded => recorded.method === "POST" && recorded.path.endsWith("/records"));
		const body = JSON.parse(posted[0]?.body ?? "{}") as { tags?: string[] };
		expect(body.tags).toEqual(["context=deploy order", "infra", "runbook"]);
	});

	it("scrubs a credential carried in a caller-supplied tag", async () => {
		await memvidkbBackend.save!(
			{ agentDir: temp.path(), cwd: temp.path() },
			{ content: "Roll the gateway before the router.", tags: [`token ${SECRET}`] },
		);
		const posted = requests.filter(recorded => recorded.method === "POST" && recorded.path.endsWith("/records"));
		const body = JSON.parse(posted[0]?.body ?? "{}") as { tags?: string[] };
		expect(body.tags).toEqual(["token [REDACTED]"]);
		expect(JSON.stringify(body)).not.toContain(SECRET);
	});

	it("scrubs a credential carried in the caller-supplied source", async () => {
		// `source` becomes the record's `originActor` metadata and the service validates it
		// only for being non-empty (`require_origin_actor`, `write.rs:35-43`), so nothing
		// downstream would catch a credential written here.
		await memvidkbBackend.save!(
			{ agentDir: temp.path(), cwd: temp.path() },
			{ content: "Roll the gateway before the router.", source: `session ${SECRET}` },
		);
		const posted = requests.filter(recorded => recorded.method === "POST" && recorded.path.endsWith("/records"));
		const body = JSON.parse(posted[0]?.body ?? "{}") as { originActor?: string };
		expect(body.originActor).toBe("session [REDACTED]");
		expect(JSON.stringify(body)).not.toContain(SECRET);
	});
});

describe("memvidkb edit update scrubs the successor it mints", () => {
	it("redacts the corrected content, its derived title, and the recorded reason", async () => {
		// Supersede is a write path like `save`: the service stores `content` verbatim as the
		// successor's frame text and records `reason` in its audit row, and no read-path
		// scrub can undo a credential that reached either.
		const corrected = `Rotate the token ${SECRET} before deploying.`;
		const result = await memvidkbBackend.edit!(
			{ agentDir: temp.path(), cwd: temp.path() },
			{
				op: "update",
				id: PRIOR_ID,
				content: corrected,
				reason: `correcting a leak of ${SECRET}`,
				expectedCapturedAt: PRIOR_CAPTURED_AT,
			},
		);
		expect(result.status).toBe("updated");
		const posted = requests.filter(recorded => recorded.method === "POST" && recorded.path.endsWith("/supersede"));
		expect(posted).toHaveLength(1);
		const body = JSON.parse(posted[0]?.body ?? "{}") as { content?: string; reason?: string; title?: string };
		expect(body.content).toBe("Rotate the token [REDACTED] before deploying.");
		expect(body.reason).toBe("correcting a leak of [REDACTED]");
		expect(body.title).toBe("Rotate the token [REDACTED] before deploying.");
		expect(JSON.stringify(body)).not.toContain(SECRET);
	});
});
