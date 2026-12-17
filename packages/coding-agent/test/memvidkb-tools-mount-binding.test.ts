/**
 * The mount half of the workspace-binding contract (F-23).
 *
 * `memory.backend` defaults to `memvidkb` so a session that never configured memory gets
 * the KB verbs; that default is only honest when the workspace actually resolves a
 * `.memvidkb` binding. Before this gate a defaulted selection mounted `recall`/`retain`/
 * `memory_search`/`memory_edit`/`memory_list` in every session — including one with no
 * `.memvidkb`, no context, and no granted track — so the model was offered five verbs that
 * could only refuse with `knowledge_invalid_config:` on their first call.
 *
 * Hermetic: each arm names its own temp root, writes (or withholds) the authoritative
 * `.memvidkb` document there, and sets the bearer env var the document names. Nothing here
 * reads the ambient `MEMVID_KB_TOKEN` or the repo root's own `.memvidkb`: the reader walks
 * up ten levels, so a temp root under the workstation home would inherit a real binding and
 * make the absence arm pass for the wrong reason.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { hasMemvidkbBinding } from "@oh-my-pi/pi-coding-agent/memvidkb/binding";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { MemoryEditTool } from "@oh-my-pi/pi-coding-agent/tools/memory-edit";
import { MemoryListTool } from "@oh-my-pi/pi-coding-agent/tools/memory-list";
import { MemoryRecallTool } from "@oh-my-pi/pi-coding-agent/tools/memory-recall";
import { MemorySearchTool } from "@oh-my-pi/pi-coding-agent/tools/memory-search";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";
import { TempDir } from "@oh-my-pi/pi-utils";

const TOKEN_ENV = "MEMVIDKB_MOUNT_BINDING_TOKEN";
const TOKEN = "mount-binding-test-bearer";
const TEST_SESSION_ID = "mount-binding-session";

const FACTORY_NAMES = ["retain", "recall", "memory_search", "memory_edit", "memory_list"] as const;

function makeSession(settings: Settings, cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionId: () => TEST_SESSION_ID,
		getSessionSpawns: () => null,
	} as unknown as ToolSession;
}

/** The five factories, keyed by the name each one mounts under, in a stable order. */
const factories = {
	retain: MemoryRetainTool.createIf,
	recall: MemoryRecallTool.createIf,
	memory_search: MemorySearchTool.createIf,
	memory_edit: MemoryEditTool.createIf,
	memory_list: MemoryListTool.createIf,
} as const;

/** Whether each factory mounted, keyed the same way the assertion reports it. */
function mountedNames(session: ToolSession): Record<string, boolean> {
	return Object.fromEntries(FACTORY_NAMES.map(name => [name, factories[name](session) !== null]));
}

function allNull(): Record<string, boolean> {
	return Object.fromEntries(FACTORY_NAMES.map(name => [name, false]));
}

function allMounted(): Record<string, boolean> {
	return Object.fromEntries(FACTORY_NAMES.map(name => [name, true]));
}

/** The authoritative `.memvidkb` document — the exact shape `loadMemvidkb` accepts. */
async function writeBinding(cwd: string, overrides: Record<string, unknown> = {}): Promise<void> {
	await fs.writeFile(
		path.join(cwd, ".memvidkb"),
		JSON.stringify({
			version: 1,
			context: "fulton",
			baseUrl: "http://127.0.0.1:9",
			tokenEnvVar: TOKEN_ENV,
			providers: ["litellm"],
			tracks: ["dev"],
			remember: "on",
			...overrides,
		}),
		"utf8",
	);
}

const memvidkbSettings = () => Settings.isolated({ "memory.backend": "memvidkb", "memories.enabled": false });

let tempDirs: TempDir[] = [];
let originalToken: string | undefined;

function makeTempDir(): TempDir {
	const dir = TempDir.createSync("@memvidkb-mount-binding-");
	tempDirs.push(dir);
	return dir;
}

beforeEach(() => {
	originalToken = process.env[TOKEN_ENV];
	delete process.env[TOKEN_ENV];
});

afterEach(async () => {
	if (originalToken === undefined) delete process.env[TOKEN_ENV];
	else process.env[TOKEN_ENV] = originalToken;
	for (const dir of tempDirs) await dir.remove();
	tempDirs = [];
});

describe("memvidkb tool mount follows the workspace binding, not the setting", () => {
	it("mounts nothing for a defaulted memvidkb selection with no .memvidkb at the session cwd", () => {
		// The red-before witness for F-23: this is the defect. `memory.backend` defaults to
		// memvidkb, so before the gate every one of these five was an instance that could
		// only refuse on execute. Restore the setting-only mount and this arm fails with all
		// five names flipped to true — that is the evidence the gate, not the setting, decides.
		//
		// The selection is pinned to `memvidkb` explicitly rather than left to the default: a
		// `memories.enabled: false` override migrates the selector to `off` at load, and an `off`
		// selection mounts nothing whether or not the gate exists — the arm would pass for the
		// wrong reason and prove nothing (it did, before this was pinned).
		const unbound = makeTempDir();
		const settings = Settings.isolated({ "memory.backend": "memvidkb" });
		expect(mountedNames(makeSession(settings, unbound.path()))).toEqual(allNull());
	});

	it("mounts all five once the workspace resolves a .memvidkb binding and its bearer", async () => {
		// The positive control: absence must be the gate refusing a missing binding, not a
		// gate that refuses everything. Both halves of the binding — the document and the
		// token env var it names — are supplied, and the mount has to flip.
		const workspace = makeTempDir();
		process.env[TOKEN_ENV] = TOKEN;
		await writeBinding(workspace.path());
		expect(mountedNames(makeSession(memvidkbSettings(), workspace.path()))).toEqual(allMounted());
	});

	it("mounts nothing when the binding resolves but its bearer env var is unset", async () => {
		// A document whose token is unset is not a binding: `loadMemvidkb` refuses it at the
		// accept/reject line both readers share, so a tool that could not authenticate is not
		// advertised. This is the arm that pins the bearer half of the decision.
		const workspace = makeTempDir();
		await writeBinding(workspace.path());
		expect(hasMemvidkbBinding(workspace.path())).toBe(false);
		expect(mountedNames(makeSession(memvidkbSettings(), workspace.path()))).toEqual(allNull());
	});

	it("mounts nothing for an explicit off selection even when a binding exists", () => {
		// The gate is an addition to the existing opt-out, never a replacement: `off` stays
		// absent for a fully-bound workspace, exactly as it was before.
		const workspace = makeTempDir();
		const settings = Settings.isolated({ "memory.backend": "off", "memories.enabled": false });
		expect(mountedNames(makeSession(settings, workspace.path()))).toEqual(allNull());
	});

	it("keeps the mnemopi carve-out independent of the memvidkb binding", () => {
		// `mnemopi` is retired at the selector but still mounts its own four verbs (no
		// `memory_list`) and must not be dragged behind the memvidkb binding: a workspace with
		// no `.memvidkb` that selects mnemopi keeps its tools.
		const unbound = makeTempDir();
		const session = makeSession(
			Settings.isolated({ "memory.backend": "mnemopi", "memories.enabled": false }),
			unbound.path(),
		);
		expect(mountedNames(session)).toEqual({
			...allNull(),
			retain: true,
			recall: true,
			memory_search: true,
			memory_edit: true,
		});
	});
});
