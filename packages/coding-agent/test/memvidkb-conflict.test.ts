/**
 * What one HTTP 409 means, per the code the service puts in its envelope.
 *
 * The service emits 409 for four unrelated store states and names each one in
 * `{"error":{"code","message"}}` (`src/error/response.rs:32,39,62`):
 *
 *   - `file_locked` — a live record already owns the id, or the prior record is already
 *     superseded (`src/api/records/write.rs:177-181,:347-356`);
 *   - `capability_unavailable` — the store never enabled the index the requested mode
 *     needs (`src/error.rs:90-95`);
 *   - `lex_index_incomplete` / `index_unusable` — the index is present but cannot be
 *     trusted to answer (`src/error.rs:97-117`).
 *
 * The status alone therefore says "conflict" and nothing more. Reporting every 409 as
 * `file_locked` told an operator to hunt a concurrent writer when the actual remedy was
 * to enable or repair an index, so these arms pin the wording each code earns, and pin
 * that a body without a code is reported as a plain conflict rather than guessed at.
 *
 * The stub is the house transport pattern (`test/memvidkb-client.test.ts:117-149`):
 * `Bun.serve` on an ephemeral port with a captured request log and no real service.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { findTrack, rememberRecord, type MemvidkbEndpoint } from "../src/memvidkb/client";
import { supersedeRecord } from "../src/memvidkb/client-records";
import { KNOWLEDGE_ERROR_PREFIX } from "../src/memvidkb/errors";

const TOKEN = "kb-conflict-bearer-4b21";
const TOKEN_ENV = "MEMVIDKB_CONFLICT_TEST_TOKEN";

type Recorded = { method: string; path: string; body: string };

let server: Bun.Server<undefined>;
let baseUrl = "";
let requests: Recorded[] = [];
let respond: (() => Response) | undefined;

function endpoint(): MemvidkbEndpoint {
	return { baseUrl, tokenEnvVar: TOKEN_ENV, token: TOKEN };
}

/**
 * The refusal the client renders for one request, verbatim.
 *
 * `toEqual` on the whole string, not `toContain`, so the arm fixes the sentence — the
 * prefix, the reason, the `(409 <code>)` label, and the service's own detail — and red
 * means the contract moved, not that some substring survived by accident.
 */
function expected(structural: string, reason: string, label: string, detail: string): string {
	return `${KNOWLEDGE_ERROR_PREFIX.unavailable}POST ${structural} for find on track "dev" against ${baseUrl} was refused because ${reason} (409 ${label}): ${detail}`;
}

/** A 409 envelope as `src/error/response.rs:129-131` serializes it. */
function envelope(code: string, message: string): Response {
	return Response.json({ error: { code, message } }, { status: 409 });
}

beforeEach(async () => {
	requests = [];
	respond = undefined;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			requests.push({ method: request.method, path: url.pathname, body: await request.text() });
			return respond ? respond() : new Response("ok");
		},
	});
	baseUrl = `http://127.0.0.1:${(server as unknown as { port: number }).port}`;
});

afterEach(() => {
	respond = undefined;
	server.stop(true);
});

describe("memvidkb client conflict taxonomy", () => {
	it("says a genuine file lock is a lock, naming the record the service named", async () => {
		// `Error::FileLockFailed` (`src/error/response.rs:62`): the one 409 that really is
		// about a taken identifier.
		respond = () => envelope("file_locked", "record rec-42 already exists in track dev");
		const outcome = await findTrack(endpoint(), "dev", "q");
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.error).toEqual(
			expected(
				"/memories/dev/find",
				"the target is locked or already carries a successor",
				"file_locked",
				"file_locked: record rec-42 already exists in track dev",
			),
		);
	});

	it("does not call a missing capability a lock", async () => {
		// `Error::CapabilityUnavailable` is 409 too, and its remedy is enabling the index —
		// never retrying a write against a concurrent reader.
		respond = () => envelope("capability_unavailable", "lexical index is not enabled for track dev");
		const outcome = await findTrack(endpoint(), "dev", "q");
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.error).toEqual(
			expected(
				"/memories/dev/find",
				"the store does not provide a capability this request needs",
				"capability_unavailable",
				"capability_unavailable: lexical index is not enabled for track dev",
			),
		);
		expect(outcome.error).not.toContain("file_locked");
		expect(outcome.error).not.toContain("locked");
	});

	it("keeps an enabled-but-broken index distinct from both the lock and the never-enabled case", async () => {
		for (const [code, reason] of [
			["lex_index_incomplete", "the store's lexical index is present but cannot serve"],
			["index_unusable", "the store's index is present but cannot be trusted to answer"],
		] as const) {
			respond = () => envelope(code, "segments disagree with the frame count");
			const outcome = await findTrack(endpoint(), "dev", "q");
			expect(outcome.ok, code).toBe(false);
			if (outcome.ok) continue;
			expect(outcome.error).toEqual(
				expected("/memories/dev/find", reason, code, `${code}: segments disagree with the frame count`),
			);
			// Each class stands alone: no arm may borrow another's wording.
			expect(outcome.error, code).not.toContain("file_locked");
			expect(outcome.error, code).not.toContain("capability_unavailable");
		}
	});

	it("reports a 409 with no envelope code as a plain conflict instead of guessing a lock", async () => {
		// No code means the client cannot know which precondition failed. A generic but
		// truthful label is the only honest answer; `file_locked` would be an invented
		// claim about a writer this client never saw.
		respond = () => new Response("torn write refused", { status: 409 });
		const outcome = await findTrack(endpoint(), "dev", "q");
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.error).toEqual(
			expected(
				"/memories/dev/find",
				"the store's current state refuses this request and the service sent no conflict code",
				"conflict",
				"torn write refused",
			),
		);
	});

	it("keeps a 409 it has no wording for on the code the service sent", async () => {
		// A code this build has never seen must still reach the operator verbatim: the
		// client is not the authority on the service's conflict taxonomy.
		respond = () => envelope("supersession_cycle", "rec-7 already supersedes itself");
		const outcome = await findTrack(endpoint(), "dev", "q");
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.error).toEqual(
			expected(
				"/memories/dev/find",
				"the store refused this request and only its own code names why",
				"supersession_cycle",
				"supersession_cycle: rec-7 already supersedes itself",
			),
		);
	});

	it("never echoes the bearer, even inside the code it prints", async () => {
		// The label is service-controlled text on its way to the model, and it is
		// interpolated outside the detail's own redaction, so it must not carry the
		// bearer out either. Whole-string, and asserted on the label itself: the old
		// client already redacted the detail, so `not.toContain` alone passed there too.
		respond = () => envelope(`conflict_${TOKEN}`, "see the note above");
		const outcome = await findTrack(endpoint(), "dev", "q");
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.error).toEqual(
			`${KNOWLEDGE_ERROR_PREFIX.unavailable}POST /memories/dev/find for find on track "dev" against ${baseUrl} ` +
				"was refused because the store refused this request and only its own code names why " +
				"(409 conflict_[redacted]): conflict_[redacted]: see the note above",
		);
		expect(outcome.error).not.toContain(TOKEN);
	});

	it("carries the code mapping onto the write verbs, where a conflict decides the retry", async () => {
		// A remember against a taken id is the `file_locked` case an operator retries with
		// a fresh id (`src/api/records/write.rs:116-120`); a supersede of an already
		// superseded record is the same code (`:300-302`). Both must read as a lock.
		respond = () => envelope("file_locked", "record rec-42 already exists in track dev");
		const stored = await rememberRecord(endpoint(), { track: "dev", content: "x", originActor: "user" });
		expect(stored.ok).toBe(false);
		if (stored.ok) return;
		expect(stored.error).toEqual(
			`${KNOWLEDGE_ERROR_PREFIX.unavailable}POST /memories/dev/records for remember into track "dev" against ${baseUrl} ` +
				"was refused because the target is locked or already carries a successor (409 file_locked): " +
				"file_locked: record rec-42 already exists in track dev",
		);

		respond = () => envelope("capability_unavailable", "the requested mode needs an index this store lacks");
		const swapped = await supersedeRecord(endpoint(), {
			track: "dev",
			recordId: "rec-42",
			content: "y",
			originActor: "user",
			reason: "restating the note",
		});
		expect(swapped.ok).toBe(false);
		if (swapped.ok) return;
		// Whole-string, like the remember arm: a wording regression that merely kept the
		// code in the parenthetical must not stay green.
		expect(swapped.error).toEqual(
			`${KNOWLEDGE_ERROR_PREFIX.unavailable}POST /memories/dev/records/rec-42/supersede for supersede of record "rec-42" in track "dev" ` +
				`against ${baseUrl} was refused because the store does not provide a capability this request needs ` +
				"(409 capability_unavailable): capability_unavailable: the requested mode needs an index this store lacks",
		);
	});
});
