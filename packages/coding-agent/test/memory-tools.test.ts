/**
 * Contract tests for the three shared memory tool factories.
 *
 * These exercise the public tool surface (factory gating + execute path) against the
 * backends the tools can actually write to: the knowledge service, spied on at
 * `memvidkbBackend`, and mnemopi's local bank, driven through a real per-session state.
 * We deliberately do not boot a real session — these tools only need a populated state
 * accessor and Settings. The retired backends are pinned from the outside only: no
 * memory tool mounts for one, and an execute that somehow reaches one names the backend
 * instead of falling through to a writer that no longer exists.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { mkdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { getManagedSkillsDir } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createMemoryRuntimeContext } from "@oh-my-pi/pi-coding-agent/memory-backend";
import {
	RETIRED_MEMORY_BACKENDS,
	retiredMemoryBackendMessage,
} from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import type { MemoryBackendSaveInput } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { memvidkbBackend } from "@oh-my-pi/pi-coding-agent/memvidkb/backend";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { loadMnemopiConfig, type MnemopiBackendConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import {
	getMnemopiScopedDbPaths,
	getMnemopiSessionState,
	loadMnemopi,
	loadMnemopiCore,
	MnemopiSessionState,
	setMnemopiSessionState,
} from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { AgentSessionEventListener } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { LearnTool } from "@oh-my-pi/pi-coding-agent/tools/learn";
import { MemoryEditTool } from "@oh-my-pi/pi-coding-agent/tools/memory-edit";
import { MemoryListTool } from "@oh-my-pi/pi-coding-agent/tools/memory-list";
import { MemoryRecallTool } from "@oh-my-pi/pi-coding-agent/tools/memory-recall";
import { MemorySearchTool } from "@oh-my-pi/pi-coding-agent/tools/memory-search";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";
import { resetMemoryForTests } from "@oh-my-pi/pi-mnemopi";
import { currentLoopPhase, logger, TempDir } from "@oh-my-pi/pi-utils";

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const TEST_SESSION_ID = "test-session-id";
/** The bearer the workspace `.memvidkb` names; the mount requires it to resolve a binding. */
const TOKEN_ENV = "MEMVIDKB_PARITY_TEST_TOKEN";
const TOKEN = "kb-parity-test-bearer";

let registeredMnemopiState: MnemopiSessionState | undefined;
let tempDbPath: string | undefined;
let tempDbDir: TempDir | undefined;

function makeSession(
	settings: Settings,
	sessionId: string | null = TEST_SESSION_ID,
	// The memvidkb mount decides on the workspace's `.memvidkb` binding (see
	// `src/memvidkb/binding.ts`), so an arm that asserts the KB tools mount has to name
	// the directory that carries the document; `/tmp` is what the arms that never touch
	// the KB gate leave it at.
	cwd = "/tmp",
): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionId: () => sessionId,
		getSessionSpawns: () => null,
		getMnemopiSessionState: () => (sessionId === TEST_SESSION_ID ? registeredMnemopiState : undefined),
	} as unknown as ToolSession;
}

function makeMnemopiConfig(
	overrides: (Partial<MnemopiBackendConfig> & Record<string, unknown>) | undefined = {},
): MnemopiBackendConfig {
	if (!tempDbPath) {
		tempDbDir = TempDir.createSync(`@mnemopi-test-${Date.now()}-`);
		tempDbPath = tempDbDir.join("mnemopi.db");
	}
	return {
		dbPath: tempDbPath,
		bank: "test-bank",
		autoRecall: true,
		autoRetain: true,
		polyphonicRecall: false,
		enhancedRecall: false,
		proactiveLinking: false,
		retainEveryNTurns: 3,
		recallLimit: 10,
		recallContextTurns: 1,
		recallMaxQueryChars: 800,
		injectionTokenLimit: 1024,
		debug: false,
		providerOptions: {
			noEmbeddings: true,
			embeddingModel: undefined,
			embeddingApiUrl: undefined,
			embeddingApiKey: undefined,
			llm: false,
		},
		llmMode: "none",
		llmBaseUrl: undefined,
		llmApiKey: undefined,
		llmModel: undefined,
		...overrides,
	};
}

interface RegisterMnemopiStateOptions {
	cwd?: string;
	sessionId?: string;
	entries?: () => unknown[];
	listeners?: Set<AgentSessionEventListener>;
}

function registerMnemopiState(
	config?: MnemopiBackendConfig,
	options: RegisterMnemopiStateOptions = {},
): MnemopiSessionState {
	const finalConfig = config ?? makeMnemopiConfig();
	const sessionId = options.sessionId ?? TEST_SESSION_ID;
	registeredMnemopiState = new MnemopiSessionState({
		sessionId,
		config: finalConfig,
		session: {
			sessionId,
			settings: Settings.isolated({
				"memory.backend": "mnemopi",
				"mnemopi.noEmbeddings": true,
				"mnemopi.llmMode": "none",
			}),
			modelRegistry: {
				getApiKeyForProvider: async () => undefined,
				resolver: () => async () => undefined,
			} as never,
			sessionManager: {
				getEntries: options.entries ?? (() => []),
				getBranch: options.entries ?? (() => []),
				appendCustomEntry: () => "",
				getCwd: () => options.cwd ?? "/tmp",
			} as never,
			emitNotice: () => {},
			getHindsightSessionState: () => undefined,
			subscribe: (listener: AgentSessionEventListener) => {
				options.listeners?.add(listener);
				return () => options.listeners?.delete(listener);
			},
		} as never,
	});
	setMnemopiSessionState(registeredMnemopiState.session as never, registeredMnemopiState);
	return registeredMnemopiState;
}

describe("Mnemopi tool factories", () => {
	beforeEach(() => {
		resetSettingsForTest();
		registeredMnemopiState = undefined;
		tempDbPath = undefined;
		tempDbDir = undefined;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await registeredMnemopiState?.dispose();
		registeredMnemopiState = undefined;
		await tempDbDir?.remove();
		tempDbDir = undefined;
		tempDbPath = undefined;
	});

	it("memory tool factories gate on supported backends", () => {
		const offSettings = Settings.isolated({ "memory.backend": "off", "memories.enabled": false });
		const localSession = makeSession(Settings.isolated({ "memory.backend": "local", "memories.enabled": false }));
		expect(MemoryRetainTool.createIf(localSession)).toBeNull();
		expect(MemoryRecallTool.createIf(localSession)).toBeNull();
		expect(MemorySearchTool.createIf(localSession)).toBeNull();
		expect(MemoryEditTool.createIf(makeSession(offSettings))).toBeNull();
	});

	it("retain/recall/memory_search/edit/list factories return tool instances when memory.backend === memvidkb", async () => {
		// The KB is the backend these verbs were written for, so the gate above is not
		// "only mnemopi gets tools": a configured KB session gets all five, and `memory_list`
		// — which has no local equivalent — is offered for the KB and nothing else.
		//
		// The mount decides on the workspace's `.memvidkb` binding, so the document goes at the
		// session's cwd — the directory the session's own sessions name — and not into agentDir,
		// which no binding reader looks at. `TOKEN_ENV` is what the token env var names, so both
		// halves of the binding are present before the factory is asked.
		const workspace = TempDir.createSync("@memvidkb-gating-");
		const originalToken = process.env[TOKEN_ENV];
		// The unbound arm gets its **own** root: nested under `workspace`, the authoritative
		// reader's upward walk would find the parent `.memvidkb` and call it a binding, which
		// is the opposite of what this arm asserts.
		const unboundWorkspace = TempDir.createSync("@memvidkb-unbound-");
		try {
			process.env[TOKEN_ENV] = TOKEN;
			await fs.writeFile(
				path.join(workspace.path(), ".memvidkb"),
				JSON.stringify({
					schema: 1,
					baseUrl: "http://127.0.0.1:9",
					// The authoritative reader requires `tracks` to be a `string[]`; the config
					// repo's object shape is refused as INVALID_CONFIG and never was a binding.
					context: "fulton",
					tokenEnvVar: TOKEN_ENV,
					providers: ["litellm"],
					tracks: ["dev", "notes"],
					consent: { discover: "on", remember: "ask", reflect: "on", share: "off" },
				}),
				"utf8",
			);
			const session = makeSession(
				Settings.isolated({ "memory.backend": "memvidkb" }),
				TEST_SESSION_ID,
				workspace.path(),
			);
			expect(MemoryRetainTool.createIf(session)).toBeInstanceOf(MemoryRetainTool);
			expect(MemoryRecallTool.createIf(session)).toBeInstanceOf(MemoryRecallTool);
			expect(MemorySearchTool.createIf(session)).toBeInstanceOf(MemorySearchTool);
			expect(MemoryEditTool.createIf(session)).toBeInstanceOf(MemoryEditTool);
			expect(MemoryListTool.createIf(session)).toBeInstanceOf(MemoryListTool);
			// The negative control for the whole arm: a memvidkb selection with **no** binding at
			// the session cwd mounts nothing, which is the defect this gate closes.
			const unbound = makeSession(
				Settings.isolated({ "memory.backend": "memvidkb", "memories.enabled": false }),
				TEST_SESSION_ID,
				unboundWorkspace.path(),
			);
			expect(MemoryListTool.createIf(unbound)).toBeNull();
			expect(MemoryRecallTool.createIf(unbound)).toBeNull();
			expect(MemoryRetainTool.createIf(unbound)).toBeNull();
			expect(MemorySearchTool.createIf(unbound)).toBeNull();
			expect(MemoryEditTool.createIf(unbound)).toBeNull();
			expect(
				MemoryListTool.createIf(
					makeSession(Settings.isolated({ "memory.backend": "off", "memories.enabled": false })),
				),
			).toBeNull();
		} finally {
			if (originalToken === undefined) delete process.env[TOKEN_ENV];
			else process.env[TOKEN_ENV] = originalToken;
			await workspace.remove();
			await unboundWorkspace.remove();
		}
	});

	it("retain/recall/memory_search/edit factories return tool instances when memory.backend === mnemopi", () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const session = makeSession(settings);
		expect(MemoryRetainTool.createIf(session)).toBeInstanceOf(MemoryRetainTool);
		expect(MemoryRecallTool.createIf(session)).toBeInstanceOf(MemoryRecallTool);
		expect(MemorySearchTool.createIf(session)).toBeInstanceOf(MemorySearchTool);
		expect(MemoryEditTool.createIf(session)).toBeInstanceOf(MemoryEditTool);
	});

	it("names sibling memory tools by their xd:// URL only when they are mounted as devices", () => {
		const session = makeSession(Settings.isolated({ "memory.backend": "mnemopi" }));
		const recall = new MemoryRecallTool(session);
		const reflect = new MemorySearchTool(session);
		const edit = new MemoryEditTool(session);
		const tools = new Map<string, Tool>([
			["recall", recall],
			["reflect", reflect],
			["memory_edit", edit],
		]);
		session.xdev = {
			tools,
			mountedNames: new Set(["recall", "memory_edit"]),
			builtInNames: new Set(tools.keys()),
			isActive: name => name === "reflect",
		};

		expect(reflect.description).toContain("unlike `xd://recall`, blends them");
		// The sibling is named by its post-rename tool name: `reflect` is no longer a key in
		// MEMORY_BACKEND_TOOL_NAMES, so a prompt citing it would render an empty ref.
		expect(recall.description).toContain("`memory_search`: synthesized answer");
		expect(recall.description).toContain("Before any `xd://memory_edit update`");
		expect(edit.description).toContain("Only ids returned by `xd://recall`.");

		// A mounted device without a summary makes catalog summaries read its description;
		// rendering refs must not depend on them, or this recurses without bound.
		Object.assign(recall, { summary: undefined });
		expect(recall.description).toContain("`memory_search`: synthesized answer");
	});
});

describe("retain.execute (Mnemopi backend)", () => {
	beforeEach(() => {
		resetSettingsForTest();
		registeredMnemopiState = undefined;
		tempDbPath = undefined;
		tempDbDir = undefined;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await registeredMnemopiState?.dispose();
		registeredMnemopiState = undefined;
		await tempDbDir?.remove();
		tempDbDir = undefined;
		tempDbPath = undefined;
	});

	it("writes memories synchronously and returns a stored success message", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		registerMnemopiState();

		const tool = MemoryRetainTool.createIf(makeSession(settings))!;
		const result = await tool.execute("call-mnemopi-1", {
			items: [{ content: "user prefers tabs", context: "editor configuration" }],
		});

		// The tool also names the id it wrote, so the count sentence is asserted as the
		// line it is rather than as the whole result; test/memory-retain-ids.test.ts
		// pins the id text itself.
		expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining("1 memory stored.") });

		// Verify the memory was actually stored by recalling it
		const recallTool = MemoryRecallTool.createIf(makeSession(settings))!;
		const recallResult = await recallTool.execute("call-mnemopi-recall", { query: "user preferences" });

		const text = (recallResult.content[0] as { text: string }).text;
		expect(text).toContain("user prefers tabs");
	});

	it("stores multiple memories and returns correct count", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		registerMnemopiState();

		const tool = MemoryRetainTool.createIf(makeSession(settings))!;
		const result = await tool.execute("call-mnemopi-multi", {
			items: [
				{ content: "fact one" },
				{ content: "fact two", context: "additional context" },
				{ content: "fact three" },
			],
		});

		expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining("3 memories stored.") });

		// Verify all memories are recallable
		const recallTool = MemoryRecallTool.createIf(makeSession(settings))!;
		const recallResult = await recallTool.execute("call-mnemopi-recall-multi", { query: "facts" });

		const text = (recallResult.content[0] as { text: string }).text;
		expect(text).toContain("fact one");
		expect(text).toContain("fact two");
		expect(text).toContain("fact three");
	});

	// A failed write stored nothing, so reporting the whole batch as stored
	// misleads the caller about the failure, its cause, and what was kept.
	it("reports what a batch stored and why a later write failed instead of claiming success", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const state = registerMnemopiState();
		const memory = state.getScopedRetainTarget().memory;
		const remember = memory.remember.bind(memory);
		const storedIds: string[] = [];
		let writes = 0;
		vi.spyOn(memory, "remember").mockImplementation((content, options) => {
			writes += 1;
			if (writes === 2) throw new Error("database or disk is full");
			const id = remember(content, options);
			storedIds.push(id);
			return id;
		});

		const tool = MemoryRetainTool.createIf(makeSession(settings))!;
		const error = await tool
			.execute("call-mnemopi-partial", {
				items: [{ content: "fact kept" }, { content: "fact lost" }, { content: "fact never tried" }],
			})
			.catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("did not store item 2 of 3: database or disk is full.");
		expect((error as Error).message).toContain(`item 1 (id ${storedIds[0]})`);
		expect((error as Error).message).toContain("Later items were not attempted.");
		expect(writes).toBe(2);
		expect(memory.get(storedIds[0]!)).toMatchObject({ content: "fact kept" });
	});

	it("does not claim untried items when the last item of a batch fails", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const state = registerMnemopiState();
		vi.spyOn(state.getScopedRetainTarget().memory, "remember").mockImplementation(() => {
			throw new Error("database or disk is full");
		});

		const tool = MemoryRetainTool.createIf(makeSession(settings))!;
		const error = await tool
			.execute("call-mnemopi-last", { items: [{ content: "only fact" }] })
			.catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("item 1 of 1: database or disk is full. Nothing was stored.");
		expect((error as Error).message).not.toContain("Later items");
	});

	it("stores explicitly global items only in the shared bank", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const state = registerMnemopiState(
			makeMnemopiConfig({
				scoping: "per-project-tagged",
				bank: "project-alpha",
				globalBank: "default",
				retainBank: "project-alpha",
				recallBanks: ["project-alpha", "default"],
			}),
			{ cwd: "/work/project-alpha" },
		);

		const result = await MemoryRetainTool.createIf(makeSession(settings))!.execute("call-mnemopi-global", {
			items: [{ content: "the user prefers zsh across projects", scope: "global" }],
		});

		expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining("1 memory stored.") });
		const projectRows = state.memory.beam.db.query("SELECT content FROM working_memory").all() as Array<{
			content: string;
		}>;
		const globalRows = state.globalMemory?.beam.db.query("SELECT content FROM working_memory").all() as
			| Array<{ content: string }>
			| undefined;
		expect(projectRows).toEqual([]);
		expect(globalRows).toEqual([{ content: "the user prefers zsh across projects" }]);
	});

	it("stores global items in the retain bank when scoping is global", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const state = registerMnemopiState(
			makeMnemopiConfig({
				scoping: "global",
				bank: "default",
				globalBank: "default",
				retainBank: "default",
				recallBanks: ["default"],
			}),
		);

		await MemoryRetainTool.createIf(makeSession(settings))!.execute("call-mnemopi-global-bank", {
			items: [{ content: "the user prefers fish across projects", scope: "global" }],
		});

		expect(state.globalMemory).toBeUndefined();
		expect(state.memory.beam.db.query("SELECT content FROM working_memory").all()).toEqual([
			{ content: "the user prefers fish across projects" },
		]);
	});

	it("rejects an unsupported global scope before storing earlier batch items", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const state = registerMnemopiState(
			makeMnemopiConfig({
				scoping: "per-project",
				bank: "project-alpha",
				retainBank: "project-alpha",
				recallBanks: ["project-alpha"],
			}),
		);

		await expect(
			MemoryRetainTool.createIf(makeSession(settings))!.execute("call-mnemopi-unsupported-global", {
				items: [{ content: "must remain unstored" }, { content: "global item", scope: "global" }],
			}),
		).rejects.toThrow(/requires global or per-project-tagged scoping/i);
		expect(state.memory.beam.db.query("SELECT content FROM working_memory").all()).toEqual([]);
	});

	it("reports a global storage failure separately from unsupported scoping", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const state = registerMnemopiState(
			makeMnemopiConfig({
				scoping: "per-project-tagged",
				bank: "project-alpha",
				globalBank: "default",
				retainBank: "project-alpha",
				recallBanks: ["project-alpha", "default"],
			}),
		);
		vi.spyOn(state.globalMemory!, "remember").mockImplementation(() => {
			throw new Error("global bank unavailable");
		});

		await expect(
			MemoryRetainTool.createIf(makeSession(settings))!.execute("call-mnemopi-global-failure", {
				items: [{ content: "global item", scope: "global" }],
			}),
		).rejects.toThrow("Mnemopi did not store item 1 of 1: global bank unavailable. Nothing was stored.");
	});

	it("isolates memories between projects when scoping is per-project", async () => {
		const settings = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.scoping": "per-project",
		});
		const alphaConfig = makeMnemopiConfig({ scoping: "per-project", bank: "project-alpha" });
		const betaConfig = makeMnemopiConfig({ scoping: "per-project", bank: "project-beta" });
		registerMnemopiState(alphaConfig, { cwd: "/work/project-alpha" });
		await MemoryRetainTool.createIf(makeSession(settings))!.execute("call-mnemopi-alpha-store", {
			items: [{ content: "alpha uses tabs" }],
		});
		await registeredMnemopiState?.dispose();
		registerMnemopiState(betaConfig, { cwd: "/work/project-beta" });
		const betaRecall = await MemoryRecallTool.createIf(makeSession(settings))!.execute("call-mnemopi-beta-recall", {
			query: "tabs",
		});
		expect(betaRecall.content[0]).toEqual({ type: "text", text: "No relevant memories found." });
		await registeredMnemopiState?.dispose();
		registerMnemopiState(alphaConfig, { cwd: "/work/project-alpha" });
		const alphaRecall = await MemoryRecallTool.createIf(makeSession(settings))!.execute("call-mnemopi-alpha-recall", {
			query: "tabs",
		});
		expect((alphaRecall.content[0] as { text: string }).text).toContain("alpha uses tabs");
	});
	it("throws when no per-session Mnemopi state is registered", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const tool = MemoryRetainTool.createIf(makeSession(settings))!;
		await expect(tool.execute("call-mnemopi-no-state", { items: [{ content: "x" }] })).rejects.toThrow(
			/not initialised/i,
		);
	});
});

describe("global memory scope exposure", () => {
	const offersScope = (tool: MemoryRetainTool | LearnTool) => ({
		schema: JSON.stringify(tool.parameters.toJsonSchema()).includes('"scope"'),
		prompt: tool.description.includes("scope: global"),
	});
	const expectOffered = (session: ToolSession, offered: boolean) => {
		// Only the retain tool is asserted here. `learn` mounts for `memvidkb` alone (its own
		// gating is covered in test/autolearn-tools-gating.test.ts and
		// test/autolearn-learn-memvidkb.test.ts), so for these retired ids it has no schema to
		// compare — asserting on it would test a tool that is never constructed.
		expect(offersScope(MemoryRetainTool.createIf(session)!)).toEqual({ schema: offered, prompt: offered });
	};
	const memorySettings = (backend: "mnemopi" | "local", overrides: Record<string, unknown> = {}) =>
		Settings.isolated({
			"memory.backend": backend,
			"autolearn.enabled": true,
			...overrides,
		});

	it.each([
		["per-project", false],
		["per-project-tagged", true],
		["global", true],
	] as const)("mnemopi backend with %s scoping offers scope: %p", (scoping, offered) => {
		expectOffered(makeSession(memorySettings("mnemopi", { "mnemopi.scoping": scoping })), offered);
	});

	it("requires write approval only for global writes", () => {
		const session = makeSession(
			Settings.isolated({
				"memory.backend": "mnemopi",
				"mnemopi.scoping": "per-project-tagged",
				"autolearn.enabled": true,
			}),
		);
		const retain = MemoryRetainTool.createIf(session)!;
		expect(retain.approval({ items: [{ content: "x" }, { content: "y", scope: "global" }] })).toBe("write");
		expect(retain.approval({ items: [{ content: "x", scope: "project" }] })).toBe("read");
	});
});

describe("Mnemopi backend lifecycle", () => {
	beforeEach(() => {
		resetSettingsForTest();
		registeredMnemopiState = undefined;
		tempDbPath = undefined;
		tempDbDir = undefined;
		// Close any leaked default Mnemopi instance from a prior test so its
		// SQLite handle doesn't keep the next test's DB files locked on Windows.
		resetMemoryForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await registeredMnemopiState?.dispose();
		registeredMnemopiState = undefined;
		// Close the mnemopi default instance so its SQLite handle doesn't keep
		// the temp DB files locked on Windows.
		resetMemoryForTests();
		await tempDbDir?.remove().catch(() => {});
		tempDbDir = undefined;
		tempDbPath = undefined;
	});

	it("keeps background auto-recall engine failures from escaping", async () => {
		const entries = [{ type: "message", message: { role: "user", content: "existing memory" } }];
		const state = registerMnemopiState(makeMnemopiConfig({ autoRecall: true }), {
			entries: () => entries,
		});
		vi.spyOn(state.getScopedRecallTargets()[0].memory, "recallEnhanced").mockRejectedValue(
			new TypeError("mmrRerankIndices is not a function"),
		);

		await expect(state.maybeRecallOnAgentStart()).resolves.toBeUndefined();
		expect(state.hasRecalledForFirstTurn).toBe(false);
	});

	it("contains unavailable-bank failures from agent-end retention", async () => {
		const listeners = new Set<AgentSessionEventListener>();
		const entries = [{ type: "message", message: { role: "user", content: "turn one" } }];
		const state = registerMnemopiState(makeMnemopiConfig({ retainEveryNTurns: 1 }), {
			entries: () => entries,
			listeners,
		});
		state.attachSessionListeners();
		state.memory.beam.db.close();
		const warning = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn").mockImplementation((message, context) => {
			if (message === "Mnemopi: lifecycle hook failed") warning.resolve();
			void context;
		});

		for (const listener of listeners) listener({ type: "agent_end", messages: [] } as never);
		await warning.promise;

		expect(warn).toHaveBeenCalledWith("Mnemopi: lifecycle hook failed", {
			banks: ["test-bank"],
			operation: "agent_end retention",
			error: "Cannot use a closed database",
		});
	});

	it("contains failures before agent-start recall reaches its internal bank guard", async () => {
		const listeners = new Set<AgentSessionEventListener>();
		const state = registerMnemopiState(makeMnemopiConfig(), {
			entries: () => {
				throw new Error("session journal unavailable");
			},
			listeners,
		});
		state.attachSessionListeners();
		const warning = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn").mockImplementation((message, context) => {
			if (message === "Mnemopi: lifecycle hook failed") warning.resolve();
			void context;
		});

		for (const listener of listeners) listener({ type: "agent_start" } as never);
		await warning.promise;

		expect(warn).toHaveBeenCalledWith("Mnemopi: lifecycle hook failed", {
			banks: ["test-bank"],
			operation: "agent_start recall",
			error: "session journal unavailable",
		});
	});
	it("auto-retain stores only the not-yet-retained suffix", async () => {
		const entries = Array.from({ length: 4 }, (_, index) => ({
			type: "message",
			message: { role: "user", content: `turn ${index + 1}` },
		}));
		const state = registerMnemopiState(makeMnemopiConfig({ retainEveryNTurns: 2 }), {
			cwd: "/work/project-alpha",
			entries: () => entries,
		});
		state.lastRetainedTurn = 2;
		const retainSpy = vi.spyOn(state, "retainMessages").mockResolvedValue();

		await state.maybeRetainOnAgentEnd([{ role: "user", content: [{ type: "text", text: "turn 4" }] }] as never);

		expect(retainSpy).toHaveBeenCalledTimes(1);
		expect(retainSpy.mock.calls[0][0]).toEqual([
			{ role: "user", content: "turn 3" },
			{ role: "user", content: "turn 4" },
		]);
		expect(state.lastRetainedTurn).toBe(4);
	});

	it("does not retain the current session on dispose when auto-retain is disabled", async () => {
		const entries = [{ type: "message", message: { role: "user", content: "private turn" } }];
		const state = registerMnemopiState(makeMnemopiConfig({ autoRetain: false }), {
			entries: () => entries,
		});
		const dbPath = state.memory.dbPath;
		if (!dbPath) throw new Error("Expected a file-backed Mnemopi database");

		await state.dispose();

		const db = new Database(dbPath, { readonly: true });
		const row = db
			.prepare<{ count: number }, []>(`
				SELECT COUNT(*) AS count
				FROM working_memory
				WHERE source = 'coding-agent-transcript'
			`)
			.get();
		db.close();
		expect(row?.count).toBe(0);
	});

	it("explicit enqueue retains the current session when auto-retain is disabled", async () => {
		const entries = [{ type: "message", message: { role: "user", content: "explicitly retained turn" } }];
		const state = registerMnemopiState(makeMnemopiConfig({ autoRetain: false }), {
			entries: () => entries,
		});
		const retainMemory = state.getScopedRetainTarget().memory;
		vi.spyOn(retainMemory, "sleepAllSessions");

		await mnemopiBackend.enqueue(path.dirname(tempDbPath!), "/tmp", state.session);

		const row = retainMemory.beam.db
			.prepare<{ count: number }, []>(`
				SELECT COUNT(*) AS count
				FROM working_memory
				WHERE source = 'coding-agent-transcript'
			`)
			.get();
		expect(row?.count).toBe(1);
		expect(retainMemory.sleepAllSessions).toHaveBeenCalledTimes(1);
	});

	it("stores an explicit memory save as stated, not as an unlabelled transcript row", async () => {
		const state = registerMnemopiState();
		const result = await mnemopiBackend.save!(
			{ agentDir: path.dirname(tempDbPath!), cwd: "/tmp", session: state.session },
			{ content: "The greenhouse sprinklers run at dawn." },
		);
		expect(result.stored).toBe(1);

		const row = state
			.getScopedRetainTarget()
			.memory.beam.db.prepare<{ veracity: string }, [string]>("SELECT veracity FROM working_memory WHERE id = ?")
			.get(result.ids?.[0] ?? "");
		expect(row?.veracity).toBe("stated");
	});

	it("promotes aged working memory when the backend starts a top-level session (#10770)", async () => {
		// Resolve seed and started session to the SAME bank/db: `global` scoping
		// with the shared `default` bank maps the retain bank straight to dbPath.
		const settings = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"mnemopi.scoping": "global",
			"mnemopi.bank": "default",
			"mnemopi.dbPath": makeMnemopiConfig().dbPath,
		});
		// Seed an aged, unconsolidated retain row, then close the bank handles so
		// backend.start reopens the same DB file from disk.
		const seed = registerMnemopiState(makeMnemopiConfig({ scoping: "global", bank: "default" }));
		const seedMemory = seed.getScopedRetainTarget().memory;
		const retainId = seedMemory.remember("aged durable lesson", {
			source: "coding-agent-retain",
			scope: "bank",
			extract: false,
		});
		seedMemory.beam.db.run("UPDATE working_memory SET timestamp = ? WHERE id = ?", [
			new Date(Date.now() - 48 * 3_600_000).toISOString(),
			retainId,
		]);
		await seed.dispose({ consolidate: false });
		registeredMnemopiState = undefined;
		resetMemoryForTests();

		const modelRegistry = { getApiKeyForProvider: async () => undefined, resolver: () => async () => undefined };
		const session = {
			sessionId: TEST_SESSION_ID,
			settings,
			modelRegistry,
			sessionManager: { getEntries: () => [], getCwd: () => "/tmp" },
			emitNotice: () => {},
			getHindsightSessionState: () => undefined,
			subscribe: () => () => {},
		} as never;
		await mnemopiBackend.start({
			session,
			settings,
			modelRegistry: modelRegistry as never,
			agentDir: path.dirname(tempDbPath!),
			taskDepth: 0,
		});

		const started = getMnemopiSessionState(session);
		expect(started).toBeDefined();
		registeredMnemopiState = started;
		const memory = started!.getScopedRetainTarget().memory;
		// The row must have survived start into the reopened bank, and a later
		// write (which triggers trimWorkingMemory) must not remove it — start
		// promoted it to episodic, so the TTL trim skips it.
		expect(memory.get(retainId)).not.toBeNull();
		memory.remember("a fresh note after start", { source: "coding-agent-transcript", scope: "bank" });
		expect(memory.get(retainId)).not.toBeNull();
	});

	it("does not re-store retained turns during consolidation or after resume", async () => {
		const entries = Array.from({ length: 6 }, (_, index) => ({
			type: "message",
			message: { role: "user", content: `turn ${index + 1}` },
		}));
		let visibleTurns = 2;
		const config = makeMnemopiConfig({ retainEveryNTurns: 2 });
		const state = registerMnemopiState(config, {
			cwd: "/work/project-alpha",
			entries: () => entries.slice(0, visibleTurns),
		});

		await state.maybeRetainOnAgentEnd([] as never);
		visibleTurns = 4;
		await state.maybeRetainOnAgentEnd([] as never);
		await state.forceRetainCurrentSession();
		await state.dispose({ consolidate: false });

		visibleTurns = 6;
		const resumed = registerMnemopiState(config, {
			cwd: "/work/project-alpha",
			entries: () => entries.slice(0, visibleTurns),
		});
		await resumed.forceRetainCurrentSession();

		const rows = resumed.memory.beam.db
			.prepare<{ content: string; retainedThroughUserTurn: number }, [string]>(`
				SELECT
					content,
					CAST(json_extract(metadata_json, '$.retained_through_user_turn') AS INTEGER)
						AS retainedThroughUserTurn
				FROM working_memory
				WHERE source = 'coding-agent-transcript'
				  AND json_extract(metadata_json, '$.session_id') = ?
				ORDER BY rowid
			`)
			.all(TEST_SESSION_ID);
		expect(rows.map(row => row.content.match(/turn \d+/g))).toEqual([
			["turn 1", "turn 2"],
			["turn 3", "turn 4"],
			["turn 5", "turn 6"],
		]);
		expect(rows.map(row => row.retainedThroughUserTurn)).toEqual([2, 4, 6]);
	});

	it("labels the synchronous retain gate on turns that do not retain", async () => {
		let observing = false;
		const phases: (string | undefined)[] = [];
		const state = registerMnemopiState(makeMnemopiConfig({ retainEveryNTurns: 4 }), {
			cwd: "/work/project-alpha",
			entries: () => {
				if (observing) phases.push(currentLoopPhase());
				return [{ type: "message", message: { role: "user", content: "turn 1" } }];
			},
		});
		const retainSpy = vi.spyOn(state, "retainMessages");

		observing = true;
		await state.maybeRetainOnAgentEnd([] as never);
		observing = false;

		// 1 of 4 turns: the gate skips extraction, but still labels its cursor scan and turn count.
		expect(retainSpy).not.toHaveBeenCalled();
		expect(phases.length).toBeGreaterThan(0);
		expect(phases.every(phase => phase === "mnemopi.retain")).toBe(true);
		expect(currentLoopPhase()).toBeUndefined();
	});

	it("reads retain-turn history under mnemopi.retain", async () => {
		let observing = false;
		const phases: (string | undefined)[] = [];
		const state = registerMnemopiState(makeMnemopiConfig({ retainEveryNTurns: 1 }), {
			cwd: "/work/project-alpha",
			entries: () => {
				if (observing) phases.push(currentLoopPhase());
				return [{ type: "message", message: { role: "user", content: "turn 1" } }];
			},
		});
		const retainSpy = vi.spyOn(state, "retainMessages");

		observing = true;
		await state.maybeRetainOnAgentEnd([] as never);
		observing = false;

		expect(retainSpy).toHaveBeenCalledTimes(1);
		expect(phases.length).toBeGreaterThan(0);
		expect(phases.every(phase => phase === "mnemopi.retain")).toBe(true);
		expect(currentLoopPhase()).toBeUndefined();
	});

	it("does not over-count legacy cumulative resumed rows when restoring the cursor", async () => {
		const entries = Array.from({ length: 8 }, (_, index) => ({
			type: "message",
			message: { role: "user", content: `turn ${index + 1}` },
		}));
		const config = makeMnemopiConfig({ retainEveryNTurns: 2 });
		const seed = registerMnemopiState(config, { cwd: "/work/project-alpha" });
		const turn = (index: number) => ({ role: "user", content: `turn ${index}` });
		// Legacy pre-fix bank: two incremental rows plus a cumulative row written
		// by a resumed session whose in-memory cursor had reset to zero. None of
		// them carry retained_through_user_turn metadata.
		await seed.retainMessages([turn(1), turn(2)], `${TEST_SESSION_ID}-1`);
		await seed.retainMessages([turn(3), turn(4)], `${TEST_SESSION_ID}-2`);
		await seed.retainMessages([turn(1), turn(2), turn(3), turn(4), turn(5), turn(6)], `${TEST_SESSION_ID}-3`);
		await seed.dispose({ consolidate: false });

		const resumed = registerMnemopiState(config, {
			cwd: "/work/project-alpha",
			entries: () => entries,
		});
		await resumed.maybeRetainOnAgentEnd([] as never);

		const rows = resumed.memory.beam.db
			.prepare<{ content: string }, [string]>(`
				SELECT content
				FROM working_memory
				WHERE source = 'coding-agent-transcript'
				  AND json_extract(metadata_json, '$.session_id') = ?
				ORDER BY rowid
			`)
			.all(TEST_SESSION_ID);
		expect(rows).toHaveLength(4);
		expect(rows.at(-1)?.content.match(/turn \d+/g)).toEqual(["turn 7", "turn 8"]);
	});

	it("retains the full transcript but extracts and embeds clean projections", async () => {
		const state = registerMnemopiState(makeMnemopiConfig(), { cwd: "/work/project-alpha" });
		const rememberSpy = vi.spyOn(state, "rememberInScope").mockReturnValue("memory-id");

		await state.retainMessages(
			[
				{ role: "user", content: "I always prefer tabs" },
				{ role: "assistant", content: "the parser never initializes and reorder never activates" },
				{ role: "user", content: "I never use semicolons" },
			],
			"source-1",
		);

		expect(rememberSpy).toHaveBeenCalledTimes(1);
		const [storedTranscript, options] = rememberSpy.mock.calls[0];
		if (options === undefined) throw new Error("retainMessages did not pass remember options");
		expect(storedTranscript).toContain("[role: assistant]");
		expect(storedTranscript).toContain("reorder never activates");
		expect(options.extract).toBe(true);
		expect(options.extractEntities).toBe(true);
		expect(options.extractText).toContain("I always prefer tabs");
		expect(options.extractText).toContain("I never use semicolons");
		expect(options.extractText).not.toContain("parser never initializes");
		expect(options.embedText).toContain("I always prefer tabs");
		expect(options.embedText).toContain("parser never initializes");
		expect(options.embedText).toContain("I never use semicolons");
		expect(options.embedText).not.toContain("[role:");
		expect(options.embedText).not.toContain(":end]");
	});

	it("labels retention's synchronous work as mnemopi.retain for the loop watchdog", async () => {
		const state = registerMnemopiState(makeMnemopiConfig(), { cwd: "/work/project-alpha" });
		let phaseDuringRemember: string | undefined;
		vi.spyOn(state, "rememberInScope").mockImplementation(() => {
			phaseDuringRemember = currentLoopPhase();
			return "memory-id";
		});

		await state.retainMessages([{ role: "user", content: "I always prefer tabs" }], "source-1");

		// remember()'s SQLite writes and graph linking block the UI loop on large banks.
		expect(phaseDuringRemember).toBe("mnemopi.retain");
		expect(currentLoopPhase()).toBeUndefined();
	});

	it("flushes extractions and closes every owned bank on session shutdown (#2320)", async () => {
		const config = makeMnemopiConfig({
			scoping: "per-project-tagged",
			bank: "project-alpha",
			globalBank: "default",
			retainBank: "project-alpha",
			recallBanks: ["project-alpha", "default"],
		});
		const state = registerMnemopiState(config, { cwd: "/work/project-alpha" });
		// Seed working memory in each owned bank so the SQL consolidation path
		// has rows to walk and the sleep call is not a trivial no-op.
		state.rememberInScope("project-alpha note", { scope: "bank", extract: false, source: "test" });
		state.globalMemory?.remember("default-bank note", { scope: "bank", extract: false, source: "test" });

		const retainMemory = state.getScopedRetainTarget().memory;
		const ownedMemories = [retainMemory];
		if (state.globalMemory && state.globalMemory !== retainMemory) {
			ownedMemories.push(state.globalMemory);
		}

		const retainSpy = vi.spyOn(state, "forceRetainCurrentSession").mockResolvedValue();
		const perBank = ownedMemories.map(memory => ({
			memory,
			flush: vi.spyOn(memory, "flushExtractions"),
			sleep: vi.spyOn(memory, "sleep"),
			close: vi.spyOn(memory, "close"),
		}));

		await state.dispose();

		expect(retainSpy).toHaveBeenCalledTimes(1);
		for (const bank of perBank) {
			expect(bank.flush).toHaveBeenCalledTimes(1);
			expect(bank.sleep).not.toHaveBeenCalled();
			expect(bank.close).toHaveBeenCalledTimes(1);
			const flushedAt = bank.flush.mock.invocationCallOrder[0];
			const closedAt = bank.close.mock.invocationCallOrder[0];
			expect(flushedAt).toBeLessThan(closedAt);
			expect(retainSpy.mock.invocationCallOrder[0]).toBeLessThan(closedAt);
		}
		// State already consumed its owned resources; the afterEach hook would
		// otherwise re-enter dispose on closed handles.
		registeredMnemopiState = undefined;
	});

	it("dispose({ timeoutMs }) returns within the budget when consolidate stalls (#3641)", async () => {
		const state = registerMnemopiState();
		const retainMemory = state.getScopedRetainTarget().memory;
		// Hold flushExtractions hostage longer than any reasonable shutdown budget
		// so the race exclusively settles via the timeout branch.
		const flushStall = Promise.withResolvers<void>();
		let flushCalls = 0;
		const flushSpy = vi.spyOn(retainMemory, "flushExtractions").mockImplementation(async () => {
			flushCalls++;
			await flushStall.promise;
		});
		const closeDone = Promise.withResolvers<void>();
		const close = retainMemory.close.bind(retainMemory);
		const closeSpy = vi.spyOn(retainMemory, "close").mockImplementation(() => {
			close();
			closeDone.resolve();
		});

		const BUDGET_MS = 20;
		const start = Bun.nanoseconds();
		await state.dispose({ timeoutMs: BUDGET_MS });
		const elapsedMs = (Bun.nanoseconds() - start) / 1_000_000;

		// Dispose must surrender within the budget; the in-flight consolidate is
		// detached, not awaited. The ceiling is only there to catch a hang, so
		// it absorbs a full second of timer/scheduling delay on a loaded runner.
		expect(elapsedMs).toBeLessThan(BUDGET_MS + 1_000);
		expect(elapsedMs).toBeGreaterThanOrEqual(BUDGET_MS - 10);
		expect(flushSpy).toHaveBeenCalled();
		expect(flushCalls).toBe(1);
		// `close()` is deferred so SQLite writes don't race a closed handle.
		expect(closeSpy).not.toHaveBeenCalled();

		// Release the stall and confirm the deferred close runs once consolidate
		// settles — i.e. the SQLite handle still ends up released eventually.
		flushStall.resolve();
		await closeDone.promise;
		expect(closeSpy).toHaveBeenCalledTimes(1);

		registeredMnemopiState = undefined;
	});

	it("bounds synchronous SQLite lock waits on every owned bank during final retention (#7351)", async () => {
		// per-project-tagged owns a project retain bank AND the shared bank; lock the
		// shared bank so a retain-only busy-timeout fix would still stall teardown.
		const config = makeMnemopiConfig({
			scoping: "per-project-tagged",
			bank: "project-alpha",
			globalBank: "default",
		});
		const entries = [
			{ type: "message", message: { role: "user", content: "hello" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
		];
		const state = registerMnemopiState(config, { cwd: "/work/project-alpha", entries: () => entries });
		const ownedDbPaths = getMnemopiScopedDbPaths(config);
		const sharedDbPath = ownedDbPaths.find(dbPath => dbPath === config.dbPath);
		const lock = new Database(sharedDbPath!);
		lock.exec("BEGIN IMMEDIATE");
		const sharedMemory = state.globalMemory;
		const sharedFlushCalled = Promise.withResolvers<void>();
		const sharedFlushSpy = vi.spyOn(sharedMemory!, "flushExtractions").mockImplementation(async () => {
			// Signal first: the exec below may throw SQLITE_BUSY while the lock is
			// still held, and the call itself is what the test awaits.
			sharedFlushCalled.resolve();
			// Model a pending extraction/embedding commit. An idle shared bank performs
			// no SQLite work during flush, so merely locking it would not exercise its
			// connection's busy timeout.
			sharedMemory!.beam.db.exec("PRAGMA user_version=7351");
		});

		const started = performance.now();
		try {
			await state.dispose({ timeoutMs: 50 });
		} finally {
			lock.exec("ROLLBACK");
			lock.close();
		}
		const elapsedMs = performance.now() - started;

		try {
			expect(elapsedMs).toBeLessThan(500);
			// When the shutdown budget expires mid-consolidate, dispose detaches the
			// pass instead of abandoning it (#3641) — so on a slow runner the shared
			// flush may not have run yet when dispose returns. The lock is released
			// above, so the detached pass must still reach the shared bank; await
			// the call itself instead of asserting synchronously.
			await sharedFlushCalled.promise;
			expect(sharedFlushSpy).toHaveBeenCalledTimes(1);
		} finally {
			registeredMnemopiState = undefined;
		}
	});

	it.each([{ retain: false }])("unbounded dispose drains and closes without sleeping (options: %j)", async options => {
		const state = registerMnemopiState();
		const retainMemory = state.getScopedRetainTarget().memory;
		const flushSpy = vi.spyOn(retainMemory, "flushExtractions").mockResolvedValue();
		const sleepSpy = vi.spyOn(retainMemory, "sleep");
		const closeSpy = vi.spyOn(retainMemory, "close");

		await state.dispose(options);

		// Unbounded dispose still runs the consolidate-then-close pipeline, but
		// skips the synchronous bank sleep so the interactive shutdown path stays
		// fast (#3641). Full consolidation remains reachable via `/memory enqueue`.
		expect(flushSpy).toHaveBeenCalledTimes(1);
		expect(sleepSpy).not.toHaveBeenCalled();
		expect(closeSpy).toHaveBeenCalledTimes(1);

		registeredMnemopiState = undefined;
	});

	it("dispose retains the current session without scheduling LLM fact extraction", async () => {
		const state = registerMnemopiState();
		const retainSpy = vi.spyOn(state, "forceRetainCurrentSession").mockResolvedValue();

		await state.dispose();

		expect(retainSpy).toHaveBeenCalledTimes(1);
		expect(retainSpy).toHaveBeenCalledWith({ extract: false });

		registeredMnemopiState = undefined;
	});

	it("skips consolidation when disposing an aliased subagent state (#2320)", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const parentState = registerMnemopiState();
		const parentMemory = parentState.getScopedRetainTarget().memory;
		const childSession = {
			sessionId: "child-session-id",
			settings,
			sessionManager: { getEntries: () => [], getCwd: () => "/tmp" },
			emitNotice: () => {},
		} as never;
		await mnemopiBackend.start({
			session: childSession,
			settings,
			modelRegistry: {} as never,
			agentDir: path.dirname(tempDbPath!),
			taskDepth: 1,
			parentMnemopiSessionState: parentState,
		});
		const childState = getMnemopiSessionState(childSession);
		expect(childState?.aliasOf).toBe(parentState);

		const flushSpy = vi.spyOn(parentMemory, "flushExtractions");
		const sleepSpy = vi.spyOn(parentMemory, "sleepAllSessions");
		const closeSpy = vi.spyOn(parentMemory, "close");
		const parentRetainSpy = vi.spyOn(parentState, "forceRetainCurrentSession");

		await childState?.dispose();

		// Alias dispose must not touch the parent's owned memories or trigger
		// parent retention; the parent state outlives the subagent.
		expect(flushSpy).not.toHaveBeenCalled();
		expect(sleepSpy).not.toHaveBeenCalled();
		expect(closeSpy).not.toHaveBeenCalled();
		expect(parentRetainSpy).not.toHaveBeenCalled();
	});

	it("aliased subagent enqueue still flushes and sleeps the parent's shared banks (#2327 review)", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const parentState = registerMnemopiState();
		const parentMemory = parentState.getScopedRetainTarget().memory;
		const childSession = {
			sessionId: "child-session-id",
			settings,
			sessionManager: { getEntries: () => [], getCwd: () => "/tmp" },
			emitNotice: () => {},
			modelRegistry: {} as never,
			getMnemopiSessionState: () => getMnemopiSessionState(childSession),
		} as never;
		await mnemopiBackend.start({
			session: childSession,
			settings,
			modelRegistry: {} as never,
			agentDir: path.dirname(tempDbPath!),
			taskDepth: 1,
			parentMnemopiSessionState: parentState,
		});
		const childState = getMnemopiSessionState(childSession);
		expect(childState?.aliasOf).toBe(parentState);

		const flushSpy = vi.spyOn(parentMemory, "flushExtractions");
		const sleepSpy = vi.spyOn(parentMemory, "sleepAllSessions");
		const parentRetainSpy = vi.spyOn(parentState, "forceRetainCurrentSession");
		const childRetainSpy = vi.spyOn(childState!, "forceRetainCurrentSession");

		await mnemopiBackend.enqueue(path.dirname(tempDbPath!), "/tmp", childSession);

		// /memory enqueue from a subagent must still consolidate the shared
		// banks; `forceRetainCurrentSession` is the one piece that the alias
		// guard short-circuits (the subagent's transcript is the parent's
		// concern), but the SQL-level flush and sleep must reach every owned
		// bank or the user's enqueue silently no-ops.
		expect(flushSpy).toHaveBeenCalledTimes(1);
		expect(sleepSpy).toHaveBeenCalledTimes(1);
		expect(sleepSpy).toHaveBeenCalledWith(false);
		expect(childRetainSpy).toHaveBeenCalledTimes(1);
		expect(parentRetainSpy).not.toHaveBeenCalled();
	});

	it("clears scoped Mnemopi data and rehydrates active state", async () => {
		const config = makeMnemopiConfig({
			scoping: "per-project-tagged",
			bank: "project-alpha",
			globalBank: "default",
			retainBank: "project-alpha",
			recallBanks: ["project-alpha", "default"],
		});
		const listeners = new Set<AgentSessionEventListener>();
		const state = registerMnemopiState(config, { cwd: "/work/project-alpha", listeners });
		state.rememberInScope("project clear marker", { scope: "bank", extract: false, source: "test" });
		state.globalMemory?.remember("global clear marker", { scope: "bank", extract: false, source: "test" });
		const session = state.session;
		setMnemopiSessionState(session, state);

		await mnemopiBackend.clear(path.dirname(config.dbPath), "/work/project-alpha", session);

		const rehydrated = getMnemopiSessionState(session);
		if (!rehydrated) throw new Error("Mnemopi state was not rehydrated");
		expect(rehydrated).not.toBe(state);
		expect(listeners.size).toBe(1);
		const remaining = await rehydrated.recallResultsScoped("clear marker");
		expect(remaining.some(hit => String(hit.content).includes("clear marker"))).toBe(false);
		expect(rehydrated.rememberScoped("after-clear", { source: "test", scope: "bank", extract: false })).toEqual(
			expect.any(String),
		);
		registeredMnemopiState = rehydrated;
	});
	it("attaches listeners when enqueue rehydrates missing state", async () => {
		const config = makeMnemopiConfig();
		const listeners = new Set<AgentSessionEventListener>();
		const seed = registerMnemopiState(config, { listeners });
		const session = seed.session;
		setMnemopiSessionState(session, undefined);
		await seed.dispose({ consolidate: false });
		registeredMnemopiState = undefined;

		await mnemopiBackend.enqueue(path.dirname(config.dbPath), "/tmp", session);

		registeredMnemopiState = getMnemopiSessionState(session);
		expect(registeredMnemopiState).toBeDefined();
		expect(listeners.size).toBe(1);
	});

	it("clear() skips consolidation before deleting the DBs (#2327 review)", async () => {
		const config = makeMnemopiConfig({
			scoping: "per-project-tagged",
			bank: "project-alpha",
			globalBank: "default",
			retainBank: "project-alpha",
			recallBanks: ["project-alpha", "default"],
		});
		const state = registerMnemopiState(config, { cwd: "/work/project-alpha" });
		const ownedMemories = [state.getScopedRetainTarget().memory];
		if (state.globalMemory && state.globalMemory !== ownedMemories[0]) {
			ownedMemories.push(state.globalMemory);
		}

		const retainSpy = vi.spyOn(state, "forceRetainCurrentSession");
		const consolidateSpy = vi.spyOn(state, "consolidate");
		const perBank = ownedMemories.map(memory => ({
			flush: vi.spyOn(memory, "flushExtractions"),
			sleep: vi.spyOn(memory, "sleepAllSessions"),
			close: vi.spyOn(memory, "close"),
		}));

		const session = state.session;
		setMnemopiSessionState(session, state);

		await mnemopiBackend.clear(path.dirname(config.dbPath), "/work/project-alpha", session);

		// `/memory clear` is about to delete the SQLite files: spending tokens
		// and time consolidating memory that will be wiped is wasted work.
		expect(retainSpy).not.toHaveBeenCalled();
		expect(consolidateSpy).not.toHaveBeenCalled();
		for (const bank of perBank) {
			expect(bank.flush).not.toHaveBeenCalled();
			expect(bank.sleep).not.toHaveBeenCalled();
			expect(bank.close).toHaveBeenCalledTimes(1);
		}
		registeredMnemopiState = getMnemopiSessionState(session);
		expect(registeredMnemopiState).toBeDefined();
	});

	it("exposes direct mnemopi runtime status and search/save results", async () => {
		const config = makeMnemopiConfig({
			scoping: "per-project-tagged",
			bank: "project-alpha",
			globalBank: "default",
			retainBank: "project-alpha",
			recallBanks: ["project-alpha", "default"],
		});
		const state = registerMnemopiState(config, { cwd: "/work/project-alpha" });
		const session = state.session;
		setMnemopiSessionState(session, state);

		const save = await mnemopiBackend.save!(
			{ agentDir: path.dirname(config.dbPath), cwd: "/work/project-alpha", session },
			{
				content: "the user prefers dark mode in their editor",
				source: "test-source",
				context: "editor preferences",
				importance: 0.8,
			},
		);
		expect(save).toMatchObject({ backend: "mnemopi", stored: 1, ids: [expect.any(String)] });

		const status = await mnemopiBackend.status!({
			agentDir: path.dirname(config.dbPath),
			cwd: "/work/project-alpha",
			session,
		});
		expect(status).toMatchObject({
			backend: "mnemopi",
			active: true,
			writable: true,
			searchable: true,
			retainBank: "project-alpha",
		});
		expect(status.recallBanks).toEqual(expect.arrayContaining(["project-alpha", "default"]));

		const search = await mnemopiBackend.search!(
			{ agentDir: path.dirname(config.dbPath), cwd: "/work/project-alpha", session },
			"dark mode",
		);
		expect(search.backend).toBe("mnemopi");
		expect(search.count).toBeGreaterThan(0);
		expect(search.items[0]).toMatchObject({
			content: expect.stringContaining("dark mode"),
			source: "test-source",
			score: expect.any(Number),
		});
	});

	it("redacts credentials in saved content and metadata context before they reach the bank", async () => {
		const config = makeMnemopiConfig({ bank: "project-alpha", retainBank: "project-alpha" });
		const state = registerMnemopiState(config, { cwd: "/work/project-alpha" });
		const session = state.session;
		setMnemopiSessionState(session, state);
		const dbPath = state.memory.dbPath;
		if (!dbPath) throw new Error("Expected a file-backed Mnemopi database");

		const token = `npm_${"aB3dEfGh1JkLmN0pQrStUvWxYz2345678901".slice(0, 36)}`;
		const save = await mnemopiBackend.save!(
			{ agentDir: path.dirname(config.dbPath), cwd: "/work/project-alpha", session },
			{
				content: `publish the package with ${token}`,
				source: "test-source",
				context: `registry auth uses ${token}`,
				importance: 0.8,
			},
		);
		expect(save).toMatchObject({ backend: "mnemopi", stored: 1 });

		const db = new Database(dbPath, { readonly: true });
		const row = db
			.prepare<{ content: string; embed_text: string | null; metadata_json: string | null }, []>(`
				SELECT content, embed_text, metadata_json
				FROM working_memory
				WHERE source = 'test-source'
			`)
			.get();
		const ftsHits = db
			.prepare<{ count: number }, [string]>(`
				SELECT COUNT(*) AS count FROM fts_working WHERE fts_working MATCH ?
			`)
			.get(token);
		db.close();

		expect(row).toBeDefined();
		expect(row?.content).toBe("publish the package with [REDACTED]");
		expect(row?.embed_text ?? "").not.toContain("npm_");
		expect(JSON.parse(row?.metadata_json ?? "{}").context).toBe("registry auth uses [REDACTED]");
		expect(ftsHits?.count ?? 0).toBe(0);
	});

	it("reports aborted searches and failed saves", async () => {
		const state = registerMnemopiState();
		const session = state.session;
		setMnemopiSessionState(session, state);

		const controller = new AbortController();
		controller.abort();
		await expect(
			mnemopiBackend.search!({ agentDir: "/tmp/agent", cwd: "/tmp", session }, "anything", {
				signal: controller.signal,
			}),
		).resolves.toMatchObject({
			backend: "mnemopi",
			count: 0,
			message: "Search aborted.",
		});

		const rememberSpy = vi.spyOn(state, "rememberScoped").mockImplementation(() => {
			throw new Error("database or disk is full");
		});
		await expect(
			mnemopiBackend.save!({ agentDir: "/tmp/agent", cwd: "/tmp", session }, { content: "memory that fails" }),
		).resolves.toMatchObject({
			backend: "mnemopi",
			stored: 0,
			message: "Mnemopi did not store the memory: database or disk is full",
		});
		rememberSpy.mockRestore();
	});

	it("derives valid project banks from the absolute project root", async () => {
		const rootDir = TempDir.createSync(`@mnemopi-bank-${Date.now()}-`);
		const root = rootDir.path();
		const alphaCwd = path.join(root, "a", "api");
		const betaCwd = path.join(root, "b", "api");
		mkdirSync(alphaCwd, { recursive: true });
		mkdirSync(betaCwd, { recursive: true });
		try {
			const base = Settings.isolated({
				"memory.backend": "mnemopi",
				"mnemopi.scoping": "per-project",
				"mnemopi.bank": "../../bad bank name with spaces and punctuation!",
			});
			const alpha = loadMnemopiConfig(await base.cloneForCwd(alphaCwd), root);
			const beta = loadMnemopiConfig(await base.cloneForCwd(betaCwd), root);

			expect(alpha.bank).not.toBe(beta.bank);
			const banks = [alpha.bank, beta.bank, alpha.globalBank, beta.globalBank].filter(
				(bank): bank is string => typeof bank === "string",
			);
			for (const bank of banks) {
				expect(bank).toMatch(/^[A-Za-z0-9_-]+$/);
				expect(bank.length).toBeLessThanOrEqual(64);
			}
			expect(alpha.globalBank).toBe("bad-bank-name-with-spaces-and-punctuation");
		} finally {
			rootDir.removeSync();
		}
	});
});

describe("recall.execute (Mnemopi backend)", () => {
	beforeEach(() => {
		resetSettingsForTest();
		registeredMnemopiState = undefined;
		tempDbPath = undefined;
		tempDbDir = undefined;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await registeredMnemopiState?.dispose();
		registeredMnemopiState = undefined;
		await tempDbDir?.remove();
		tempDbDir = undefined;
		tempDbPath = undefined;
	});

	it("surfaces recall engine failures instead of the no-results sentinel", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const state = registerMnemopiState();
		const failure = new TypeError("mmrRerankIndices is not a function");
		vi.spyOn(state.getScopedRecallTargets()[0].memory, "recallEnhanced").mockRejectedValue(failure);

		const tool = MemoryRecallTool.createIf(makeSession(settings))!;
		await expect(tool.execute("call-mnemopi-failure", { query: "existing memory" })).rejects.toThrow(failure);
	});

	it("keeps healthy scoped targets available when another target fails", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const state = registerMnemopiState(
			makeMnemopiConfig({
				scoping: "per-project-tagged",
				bank: "project-bank",
				globalBank: "global-bank",
			}),
		);
		vi.spyOn(state.getScopedRecallTargets()[0].memory, "recallEnhanced").mockRejectedValue(
			new Error("project bank unavailable"),
		);

		const tool = MemoryRecallTool.createIf(makeSession(settings))!;
		const result = await tool.execute("call-mnemopi-partial-failure", { query: "nonexistent query" });
		expect(result.content[0]).toEqual({ type: "text", text: "No relevant memories found." });
	});

	it("returns a populated text block when a retained memory exists", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		registerMnemopiState();

		// First, store a memory
		const retainTool = MemoryRetainTool.createIf(makeSession(settings))!;
		await retainTool.execute("call-mnemopi-store", {
			items: [{ content: "the user prefers dark mode in their editor" }],
		});

		// Then recall it
		const recallTool = MemoryRecallTool.createIf(makeSession(settings))!;
		const result = await recallTool.execute("call-mnemopi-query", { query: "editor preferences" });

		const text = (result.content[0] as { text: string }).text;
		expect(text).toMatch(/\(id: [^)]+\)/);
		expect(text).toContain("Found 1 relevant memory");
		expect(text).toContain("the user prefers dark mode in their editor");
	});

	it("shares memories across projects when scoping is global", async () => {
		const settings = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.scoping": "global",
		});
		const config = makeMnemopiConfig({ scoping: "global", bank: "default" });
		registerMnemopiState(config, { cwd: "/work/project-alpha" });
		await MemoryRetainTool.createIf(makeSession(settings))!.execute("call-mnemopi-global-store", {
			items: [{ content: "global memory survives project switches" }],
		});
		registeredMnemopiState?.dispose();
		registerMnemopiState(config, { cwd: "/work/project-beta" });
		const result = await MemoryRecallTool.createIf(makeSession(settings))!.execute("call-mnemopi-global-recall", {
			query: "project switches",
		});
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("global memory survives project switches");
	});

	it("merges global and project-local memories on recall when scoping is per-project-tagged", async () => {
		const settings = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.scoping": "per-project-tagged",
		});
		// Store a global memory (uses default/global bank)
		registerMnemopiState(makeMnemopiConfig({ scoping: "global", bank: "default", globalBank: "default" }), {
			cwd: "/work/project-alpha",
		});
		await MemoryRetainTool.createIf(makeSession(settings))!.execute("call-mnemopi-tagged-global", {
			items: [{ content: "the user likes concise CLI output" }],
		});
		// Store project-alpha local memory
		registeredMnemopiState?.dispose();
		registerMnemopiState(
			makeMnemopiConfig({ scoping: "per-project-tagged", bank: "project-alpha", globalBank: "default" }),
			{ cwd: "/work/project-alpha" },
		);
		await MemoryRetainTool.createIf(makeSession(settings))!.execute("call-mnemopi-tagged-local", {
			items: [{ content: "project alpha uses pnpm workspaces" }],
		});
		// Store project-beta local memory
		registeredMnemopiState?.dispose();
		registerMnemopiState(
			makeMnemopiConfig({ scoping: "per-project-tagged", bank: "project-beta", globalBank: "default" }),
			{ cwd: "/work/project-beta" },
		);
		await MemoryRetainTool.createIf(makeSession(settings))!.execute("call-mnemopi-tagged-other", {
			items: [{ content: "project beta deploys to staging first" }],
		});
		// Recall from project-alpha should merge global + alpha, exclude beta
		registeredMnemopiState?.dispose();
		registerMnemopiState(
			makeMnemopiConfig({ scoping: "per-project-tagged", bank: "project-alpha", globalBank: "default" }),
			{ cwd: "/work/project-alpha" },
		);
		const result = await MemoryRecallTool.createIf(makeSession(settings))!.execute("call-mnemopi-tagged-recall", {
			query: "what should I know about this user and project alpha?",
		});
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("the user likes concise CLI output");
		expect(text).toContain("project alpha uses pnpm workspaces");
		expect(text).not.toContain("project beta deploys to staging first");
	});

	it("throws when no per-session Mnemopi state is registered", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const tool = MemoryRecallTool.createIf(makeSession(settings))!;
		await expect(tool.execute("call-mnemopi-no-state", { query: "anything" })).rejects.toThrow(/not initialised/i);
	});
});

describe("memory_edit.execute (Mnemopi backend)", () => {
	beforeEach(() => {
		resetSettingsForTest();
		registeredMnemopiState = undefined;
		tempDbPath = undefined;
		tempDbDir = undefined;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await registeredMnemopiState?.dispose();
		registeredMnemopiState = undefined;
		await tempDbDir?.remove();
		tempDbDir = undefined;
		tempDbPath = undefined;
	});

	async function retainAndRecallId(settings: Settings, content: string, query: string): Promise<string> {
		await MemoryRetainTool.createIf(makeSession(settings))!.execute("call-memory-edit-store", {
			items: [{ content }],
		});
		const id = (await registeredMnemopiState?.recallResultsScoped(query))?.[0]?.id;
		return id!;
	}

	it("updates a working memory by recall id", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		registerMnemopiState();
		const id = await retainAndRecallId(settings, "editor accent color is blue", "accent color");

		const result = await MemoryEditTool.createIf(makeSession(settings))!.execute("call-memory-edit-update", {
			op: "update",
			id,
			content: "editor accent color is green",
			importance: 2,
			reason: "the stored editor accent colour changed from blue to green",
		});

		expect((result.content[0] as { text: string }).text).toContain("updated");
		const recalled = await registeredMnemopiState!.recallResultsScoped("accent color");
		expect(recalled.map(memory => memory.content)).toContain("editor accent color is green");
	});

	it("forgets a working memory by recall id", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		registerMnemopiState();
		const id = await retainAndRecallId(settings, "temporary deployment note can be deleted", "deployment note");

		const result = await MemoryEditTool.createIf(makeSession(settings))!.execute("call-memory-edit-forget", {
			op: "forget",
			id,
			reason: "the deployment note was temporary and is no longer needed",
		});

		expect((result.content[0] as { text: string }).text).toContain("deleted");
		const recalled = await registeredMnemopiState!.recallResultsScoped("deployment note");
		expect(recalled.map(memory => memory.content)).not.toContain("temporary deployment note can be deleted");
	});

	it("invalidates a working memory by recall id", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		registerMnemopiState();
		const id = await retainAndRecallId(settings, "stale api key rotation policy", "api key rotation");

		const result = await MemoryEditTool.createIf(makeSession(settings))!.execute("call-memory-edit-invalidate", {
			op: "invalidate",
			id,
			reason: "the stored api key rotation policy is stale",
		});

		expect((result.content[0] as { text: string }).text).toContain("invalidated");
		const recalled = await registeredMnemopiState!.recallResultsScoped("api key rotation");
		expect(recalled.map(memory => memory.content)).not.toContain("stale api key rotation policy");
	});

	it("reports not_found for unknown ids", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		registerMnemopiState();

		const result = await MemoryEditTool.createIf(makeSession(settings))!.execute("call-memory-edit-missing", {
			op: "forget",
			id: "missing-memory-id",
			reason: "attempt to forget an id the backend has never stored",
		});

		expect(result.details).toEqual({ status: "not_found" });
		expect((result.content[0] as { text: string }).text).toContain("not found");
	});

	it("throws when no per-session Mnemopi state is registered", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const tool = MemoryEditTool.createIf(makeSession(settings))!;
		await expect(
			tool.execute("call-memory-edit-no-state", {
				op: "forget",
				id: "anything",
				reason: "attempt to forget a memory with no per-session state registered",
			}),
		).rejects.toThrow(/not initialised/i);
	});

	it("renders backend stats and diagnostics for scoped banks", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const state = registerMnemopiState();
		await retainAndRecallId(settings, "stats fixture memory for mnemopi", "stats fixture");

		const stats = await mnemopiBackend.stats?.("/tmp/agent", "/tmp", state.session);
		const diagnose = await mnemopiBackend.diagnose?.("/tmp/agent", "/tmp", state.session);

		expect(stats).toContain("# Mnemopi Memory Stats");
		expect(stats).toContain("test-bank");
		expect(diagnose).toContain("# Mnemopi Memory Diagnostics");
		expect(diagnose).toContain("test-bank");
	});
});

describe("memory_search.execute (Mnemopi backend)", () => {
	beforeEach(() => {
		resetSettingsForTest();
		registeredMnemopiState = undefined;
		tempDbPath = undefined;
		tempDbDir = undefined;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await registeredMnemopiState?.dispose();
		registeredMnemopiState = undefined;
		await tempDbDir?.remove();
		tempDbDir = undefined;
		tempDbPath = undefined;
	});

	it("returns the no-results sentinel when empty", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		registerMnemopiState();

		const tool = MemorySearchTool.createIf(makeSession(settings))!;
		const result = await tool.execute("call-mnemopi-reflect-empty", {
			query: "what does the user prefer?",
		});

		expect(result.content[0]).toEqual({
			type: "text",
			text: "No relevant information found to reflect on.",
		});
	});

	it("returns a synthesized text block based on recalled memories when data exists", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		registerMnemopiState();

		// First, store memories
		const retainTool = MemoryRetainTool.createIf(makeSession(settings))!;
		await retainTool.execute("call-mnemopi-store-reflect", {
			items: [
				{ content: "the user prefers dark mode in their editor" },
				{ content: "the user uses Vim keybindings" },
				{ content: "the user likes tabs over spaces" },
			],
		});

		// Then reflect on them
		const reflectTool = MemorySearchTool.createIf(makeSession(settings))!;
		const result = await reflectTool.execute("call-mnemopi-reflect-query", {
			query: "what are the user's editor preferences?",
		});

		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("Based on recalled memories");
		expect(text).toContain("dark mode");
		expect(text).toContain("Vim");
		expect(text).toContain("tabs");
	});

	it("merges global and project-local memories on reflect when scoping is per-project-tagged", async () => {
		const settings = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.scoping": "per-project-tagged",
		});
		// Store a global memory (uses default/global bank)
		registerMnemopiState(makeMnemopiConfig({ scoping: "global", bank: "default", globalBank: "default" }), {
			cwd: "/work/project-alpha",
		});
		await MemoryRetainTool.createIf(makeSession(settings))!.execute("call-mnemopi-reflect-global", {
			items: [{ content: "the user prefers concise summaries" }],
		});
		// Store project-alpha local memory
		registeredMnemopiState?.dispose();
		registerMnemopiState(
			makeMnemopiConfig({ scoping: "per-project-tagged", bank: "project-alpha", globalBank: "default" }),
			{ cwd: "/work/project-alpha" },
		);
		await MemoryRetainTool.createIf(makeSession(settings))!.execute("call-mnemopi-reflect-local", {
			items: [{ content: "project alpha uses turbo for task orchestration" }],
		});
		const result = await MemorySearchTool.createIf(makeSession(settings))!.execute("call-mnemopi-reflect-tagged", {
			query: "what matters for this user working in project alpha?",
		});
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("Based on recalled memories");
		expect(text).toContain("the user prefers concise summaries");
		expect(text).toContain("project alpha uses turbo for task orchestration");
	});

	it("throws when no per-session Mnemopi state is registered", async () => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const tool = MemorySearchTool.createIf(makeSession(settings))!;
		await expect(tool.execute("call-mnemopi-reflect-no-state", { query: "anything" })).rejects.toThrow(
			/not initialised/i,
		);
	});
});

describe("memory.backend retirement", () => {
	beforeEach(() => {
		resetSettingsForTest();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("mounts the memvidkb memory tools for a session that never chose a backend", async () => {
		// The retirement made the knowledge service the default, so a session with no
		// `memory.backend` gets the KB verbs rather than no memory tools at all — once the
		// workspace resolves a `.memvidkb` binding. This is the whole effect of the default
		// flip on the tool surface: revert the default and `memory_list` disappears here.
		const workspace = TempDir.createSync("@memvidkb-default-flip-");
		const originalToken = process.env[TOKEN_ENV];
		try {
			process.env[TOKEN_ENV] = TOKEN;
			await fs.writeFile(
				path.join(workspace.path(), ".memvidkb"),
				JSON.stringify({
					schema: 1,
					baseUrl: "http://127.0.0.1:9",
					context: "fulton",
					tokenEnvVar: TOKEN_ENV,
					providers: ["litellm"],
					tracks: ["dev", "notes"],
					consent: { discover: "on", remember: "ask", reflect: "on", share: "off" },
				}),
				"utf8",
			);
			expect(
				MemoryListTool.createIf(makeSession(Settings.isolated({}), TEST_SESSION_ID, workspace.path())),
			).toBeInstanceOf(MemoryListTool);
			// ...and `off` is still an explicit opt-out, not an absent default.
			expect(
				MemoryListTool.createIf(
					makeSession(Settings.isolated({ "memory.backend": "off" }), TEST_SESSION_ID, workspace.path()),
				),
			).toBeNull();
		} finally {
			if (originalToken === undefined) delete process.env[TOKEN_ENV];
			else process.env[TOKEN_ENV] = originalToken;
			await workspace.remove();
		}
	});

	it("refuses retired backends through the shared memory runtime the tools and /memory use", async () => {
		// Tool factories gate on the raw setting and stay settings-driven; the selector is
		// what retires a backend. A retired selection must therefore fail at the shared
		// runtime entry point rather than report an empty `off` backend, which a caller
		// would read as "the memory is empty" instead of "your config names a retired path".
		for (const retired of RETIRED_MEMORY_BACKENDS) {
			const memory = createMemoryRuntimeContext({
				agentDir: "/tmp/agent",
				cwd: "/tmp/project",
				session: { settings: Settings.isolated({ "memory.backend": retired }) } as never,
			});
			const expected = retiredMemoryBackendMessage(retired);
			await expect(memory.status()).rejects.toThrow(expected);
			await expect(memory.list()).rejects.toThrow(expected);
		}
	});

	it("mounts no memory tool for a retired backend id", () => {
		// The three tools used to branch on the retired ids themselves, so a retired
		// selection reached a client call no session could service. Their gates now name
		// only the backends they can write to, which is what makes every retired branch
		// unreachable — this is the assertion that keeps it that way.
		//
		// `mnemopi` is the one carve-out, stated rather than assumed: it is retired at the
		// selector (the runtime arm above refuses it, so its branches are policy-dead too),
		// but the branches read and write a local SQLite bank rather than a retired HTTP
		// client, so deleting them belongs to the separate retired-backend removal (F-19b).
		for (const retired of RETIRED_MEMORY_BACKENDS.filter(backend => backend !== "mnemopi")) {
			const session = makeSession(Settings.isolated({ "memory.backend": retired }));
			expect(MemoryRetainTool.createIf(session)).toBeNull();
			expect(MemoryRecallTool.createIf(session)).toBeNull();
			expect(MemorySearchTool.createIf(session)).toBeNull();
		}
		const mnemopiSession = makeSession(Settings.isolated({ "memory.backend": "mnemopi" }));
		expect(MemoryRetainTool.createIf(mnemopiSession)).toBeInstanceOf(MemoryRetainTool);
		expect(MemoryRecallTool.createIf(mnemopiSession)).toBeInstanceOf(MemoryRecallTool);
		expect(MemorySearchTool.createIf(mnemopiSession)).toBeInstanceOf(MemorySearchTool);
	});

	it("names the backend when an execute reaches one the tools do not serve", async () => {
		// Constructed directly: `createIf` refuses these ids, so this is the shape a
		// re-introduced retired-id gate would produce. The execute path must fail at the
		// storage boundary naming the backend, never return a result from a writer that
		// no longer exists.
		const session = makeSession(Settings.isolated({ "memory.backend": "hindsight" }));
		await expect(new MemoryRetainTool(session).execute("call-x", { items: [{ content: "x" }] })).rejects.toThrow(
			/no storage path for the hindsight memory backend/,
		);
		await expect(new MemoryRecallTool(session).execute("call-y", { query: "x" })).rejects.toThrow(
			/no storage path for the hindsight memory backend/,
		);
		await expect(new MemorySearchTool(session).execute("call-z", { query: "x" })).rejects.toThrow(
			/no storage path for the hindsight memory backend/,
		);
	});

	it("does not import the retired hindsight runtime into the live tools", async () => {
		// The behavioural arms above cannot see a stale `import { … } from "../hindsight/…"`:
		// an unused import keeps every test green while still pulling the retired runtime —
		// its client, bank provisioning, session state and outbox — into a session that never
		// selects it. There is no survivor any more: the three live tools import nothing from
		// `../hindsight/`, each stamping its own preamble with a local `formatCurrentTime`
		// rather than the retired `hindsight/content` one (which only `mnemopi/state.ts`, itself
		// retired, still reaches). The per-file list is therefore empty — anything added here
		// is a regression, not an allowance.
		const retiredRuntimeModules = ["client", "bank", "state", "config", "outbox"];
		const survivors: Record<string, string[]> = {
			"memory-retain.ts": [],
			"memory-recall.ts": [],
			"memory-search.ts": [],
		};
		for (const file of ["memory-retain.ts", "memory-recall.ts", "memory-search.ts"]) {
			const source = await fs.readFile(path.join(import.meta.dir, "..", "src", "tools", file), "utf8");
			const imports = [...source.matchAll(/from "\.\.\/hindsight\/([^"]+)"/g)].map(match => match[1] ?? "");
			expect({ file, retired: imports.filter(module => retiredRuntimeModules.includes(module)) }).toEqual({
				file,
				retired: [],
			});
			expect({ file, imports }).toEqual({ file, imports: survivors[file] ?? [] });
		}
	});
});

/**
 * The `providers` grant in `.memvidkb` only means anything if a write arrives carrying the
 * producer it names, and the only honest source of that name is the model the session is
 * actually running. These arms pin the tool→backend half of that wire: the backend and
 * client specs prove the gate fires on what arrives here.
 */
describe("memvidkb retain write attribution", () => {
	beforeEach(() => {
		resetSettingsForTest();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function kbSessionWithModel(provider: string | undefined): ToolSession {
		const session = makeSession(Settings.isolated({ "memory.backend": "memvidkb" }));
		if (provider !== undefined) {
			(session as unknown as { getActiveModel: () => { provider: string } }).getActiveModel = () => ({
				provider,
			});
		}
		return session;
	}

	function captureSaves(): MemoryBackendSaveInput[] {
		const calls: MemoryBackendSaveInput[] = [];
		vi.spyOn(memvidkbBackend, "save").mockImplementation(async (_context, input) => {
			calls.push(input);
			return { backend: "memvidkb", stored: 1, ids: [`rec-${String(calls.length)}`] };
		});
		return calls;
	}

	it("names the session's active model provider on every retained item", async () => {
		const calls = captureSaves();
		const result = await new MemoryRetainTool(kbSessionWithModel("litellm")).execute("call-1", {
			items: [{ content: "first fact" }, { content: "second fact", context: "deploy order" }],
		});
		expect(result.details?.count).toBe(2);
		expect(calls).toHaveLength(2);
		expect(calls.map(call => call.provider)).toEqual(["litellm", "litellm"]);
	});

	it("names no provider when the session cannot resolve a model", async () => {
		// A model the session cannot name is not a licence to guess one: the field stays
		// unset, the grant admits it as "no producer named", and the service decides.
		const calls = captureSaves();
		await new MemoryRetainTool(kbSessionWithModel(undefined)).execute("call-2", {
			items: [{ content: "a fact with no resolvable model" }],
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.provider).toBeUndefined();
	});
});
