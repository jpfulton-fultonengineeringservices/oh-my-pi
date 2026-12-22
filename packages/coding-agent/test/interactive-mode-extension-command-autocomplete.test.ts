/**
 * Extension commands may supply a live, display-only autocomplete description via
 * `getAutocompleteDescription`; a "Label: state" description is split by the provider
 * into the static description as detail and the state as the right-aligned value.
 *
 * Covers the full chain: extension loader -> ExtensionRunner -> the InteractiveMode
 * hook-command mapping -> CombinedAutocompleteProvider (nativeDetail/state split).
 */
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { BUILTIN_SLASH_COMMAND_RESERVED_NAMES } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

/** Extension source: `body` runs inside the default export with `pi` in scope. */
const ext = (body: string) => `export default function(pi) {\n${body}\n}\n`;

/**
 * Registers one command with a live description reading `globalThis.__guardState`
 * (the test flips it to prove liveness) and one control command without a live
 * description.
 */
const GUARD_EXTENSION = ext(`
	pi.registerCommand("worktree-guard", {
		description: "Toggle the worktree guard for this agent",
		getAutocompleteDescription: () => "Worktree Guard: " + (globalThis.__guardState ?? "off"),
		handler: async () => {},
	});
	pi.registerCommand("plain-cmd", {
		description: "Static description only",
		handler: async () => {},
	});
`);

/** Writes the extension into `extensionsDir` and loads it. */
const loadGuardExtension = async (extensionsDir: string) => {
	fs.mkdirSync(extensionsDir, { recursive: true });
	const extPath = `${extensionsDir}/worktree-guard.ts`;
	fs.writeFileSync(extPath, GUARD_EXTENSION);
	return loadExtensions([extPath], extensionsDir);
};

describe("extension command autocomplete description", () => {
	let tempDir: TempDir | undefined;
	// ModelRegistry's constructor loads every bundled model; build it once per file.
	let sharedTempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		sharedTempDir = TempDir.createSync("pi-guard-shared-");
		authStorage = await AuthStorage.create(path.join(sharedTempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
		sharedTempDir.removeSync();
	});

	afterEach(() => {
		Reflect.deleteProperty(globalThis, "__guardState");
		tempDir?.removeSync();
		tempDir = undefined;
		vi.restoreAllMocks();
	});

	it("is not filtered by the builtin reserved names", () => {
		expect(BUILTIN_SLASH_COMMAND_RESERVED_NAMES.has("worktree-guard")).toBe(false);
	});

	it("keeps getAutocompleteDescription on the registered command and reads it live", async () => {
		tempDir = TempDir.createSync("pi-guard-runner-");
		const loaded = await loadGuardExtension(`${tempDir.path()}/extensions`);
		const runner = new ExtensionRunner(
			loaded.extensions,
			loaded.runtime,
			tempDir.path(),
			SessionManager.inMemory(),
			modelRegistry,
		);

		const command = runner.getCommand("worktree-guard");
		expect(typeof command?.getAutocompleteDescription).toBe("function");
		expect(command?.getAutocompleteDescription?.()).toBe("Worktree Guard: off");

		// The description is read when called, not snapshotted at registration.
		Reflect.set(globalThis, "__guardState", "on");
		expect(runner.getCommand("worktree-guard")?.getAutocompleteDescription?.()).toBe("Worktree Guard: on");

		// The reserved-name filter used by the picker keeps extension commands intact.
		expect(runner.getRegisteredCommands(BUILTIN_SLASH_COMMAND_RESERVED_NAMES).map(c => c.name)).toEqual([
			"worktree-guard",
			"plain-cmd",
		]);
	});
});

describe("InteractiveMode extension command autocomplete", () => {
	const originalHome = process.env.HOME;
	let h: ModeHarness | undefined;

	afterEach(async () => {
		await h?.dispose();
		h = undefined;
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		vi.restoreAllMocks();
	});

	async function setup() {
		const tempDir = TempDir.createSync("pi-guard-mode-");
		const loaded = await loadGuardExtension(`${tempDir.path()}/extensions`);

		h = await createModeHarness({
			setup: ({ dir, authStorage: storage }) => {
				process.env.HOME = dir;
				vi.spyOn(os, "homedir").mockReturnValue(dir);
				cfgStartupQuiet.set(Settings.instance, true);
				storage.keys.setRuntime("anthropic", "test-key");
			},
			session: ({ sessionManager, modelRegistry: registry }) => ({
				extensionRunner: new ExtensionRunner(
					loaded.extensions,
					loaded.runtime,
					tempDir.path(),
					sessionManager,
					registry,
				),
			}),
		});
		const slot: { current: AutocompleteProvider | undefined } = { current: undefined };
		// The mode hands the composer its own provider (with inline hints); the composer's type is narrower.
		vi.spyOn(h.mode.composer, "setAutocomplete").mockImplementation(provider => {
			slot.current = provider as AutocompleteProvider | undefined;
		});
		return { ...h, slot, tempDir };
	}

	async function items(provider: AutocompleteProvider | undefined, query: string) {
		return (await provider!.getSuggestions([query], 0, query.length))?.items ?? [];
	}

	it("surfaces the live description as detail and state, refreshing without a rebuild", async () => {
		const { mode, dir, slot, tempDir } = await setup();
		try {
			await mode.refreshSlashCommandState(dir);

			const guard = (await items(slot.current, "/worktree-guard")).find(item => item.value === "worktree-guard");
			expect(guard?.description).toBe("Worktree Guard: off");
			expect(guard?.nativeDetail).toBe("Toggle the worktree guard for this agent");
			expect(guard?.state).toBe("off");

			// No picker rebuild: the provider reads the live description at suggestion time.
			Reflect.set(globalThis, "__guardState", "on");
			const flipped = (await items(slot.current, "/worktree-guard")).find(item => item.value === "worktree-guard");
			expect(flipped?.description).toBe("Worktree Guard: on");
			expect(flipped?.state).toBe("on");

			// The control command keeps its static description and carries no split state.
			const plain = (await items(slot.current, "/plain-cmd")).find(item => item.value === "plain-cmd");
			expect(plain?.description).toBe("Static description only");
			expect(plain?.nativeDetail).toBeUndefined();
			expect(plain?.state).toBeUndefined();
		} finally {
			tempDir.removeSync();
		}
	});
});
