import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as hindsightBackend from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { memvidkbBackend } from "@oh-my-pi/pi-coding-agent/memvidkb/backend";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { getProjectAgentDir, getProjectDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("createAgentSession cwd after /move", () => {
	let kit: LeanSessionKit;
	let cwdA: string;
	let cwdB: string;
	let agentDir: string;
	beforeEach(() => {
		kit = new LeanSessionKit("pi-sdk-move-cwd-", { keys: ["openai"] });
		[cwdA, cwdB, agentDir] = ["cwd-a", "cwd-b", "agent"].map(name => kit.dir.join(name));
	});
	afterEach(async () => {
		await kit.disposeSessions();
		// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
		AgentStorage.close();
		await kit[Symbol.asyncDispose]();
	});

	/** Writes each cwd's project config, then loads cwd-a's settings the way a real launch does. */
	async function loadProjectSettings(config: (cwd: string) => Record<string, unknown>) {
		for (const cwd of [cwdA, cwdB]) {
			await Bun.write(path.join(getProjectAgentDir(cwd), "config.yml"), Bun.YAML.stringify(config(cwd)));
		}
		return Settings.loadIsolated({ cwd: cwdA, agentDir });
	}

	/** Starts a persisted session in cwd-a, with its session dir under the agent dir. */
	async function startInA(options: Partial<CreateAgentSessionOptions>) {
		const sessionManager = SessionManager.create(cwdA, SessionManager.getDefaultSessionDir(cwdA, agentDir));
		const session = await kit.start({
			cwd: cwdA,
			agentDir,
			sessionManager,
			toolNames: ["read"],
			rules: [],
			...options,
		});
		return { session, sessionManager };
	}

	it("runs tools from the moved session directory", async () => {
		fs.mkdirSync(cwdA);
		await Bun.write(path.join(cwdB, "moved.txt"), "moved cwd");
		const { session, sessionManager } = await startInA({ settings: Settings.isolated() });
		await sessionManager.moveTo(cwdB);
		expect(sessionManager.getSessionDir().startsWith(`${agentDir}${path.sep}`)).toBe(true);
		// A relative read proves cwd rebinding without creating the process-scoped shell snapshot cache.
		const result = await session.getToolByName("read")!.execute("read-after-move", { path: "moved.txt" });
		expect(result.content.map(block => (block.type === "text" ? block.text : "")).join("\n")).toContain("moved cwd");
	});

	it.each(["hindsight", "mnemopi"] as const)("keeps %s disabled in restricted sessions after /move", async backend => {
		const settings = await loadProjectSettings(() => ({
			memory: { backend },
			hindsight: { apiUrl: "http://127.0.0.1:1", mentalModelsEnabled: false },
			mnemopi: { noEmbeddings: true, llmMode: "none" },
		}));
		const { session, sessionManager } = await startInA({ settings, restrictToolNames: true });
		const expectNoMemory = () => {
			expect(session.getHindsightSessionState()).toBeUndefined();
			expect(session.getMnemopiSessionState()).toBeUndefined();
		};
		const originalProjectDir = getProjectDir();
		try {
			expectNoMemory();
			const output: string[] = [];
			await executeAcpBuiltinSlashCommand(`/move ${cwdB}`, {
				session,
				sessionManager,
				settings,
				cwd: cwdA,
				output: text => void output.push(text),
				refreshCommands: () => {},
				reloadPlugins: async () => {},
			});
			expect(output.join("\n")).toContain("Moved to ");
			expect(sessionManager.getCwd()).toBe(cwdB);
			expect(sessionManager.getSessionDir().startsWith(`${agentDir}${path.sep}`)).toBe(true);
			expectNoMemory();
			// Explicit backend reapplication must preserve the same startup policy.
			await session.applyMemoryBackend();
			expectNoMemory();
			expect(session.getActiveToolNames()).toEqual(["read"]);
		} finally {
			setProjectDir(originalProjectDir);
		}
	});
	it("applies the destination project's memory backend after /move", async () => {
		// Both projects select `memvidkb` through identical settings and differ only in the
		// per-project `.memvidkb`. The settings reload `/move` performs therefore changes no
		// setting, so it cannot be what builds the destination's memory state: only the cwd
		// rebind can (see the note on `rebindMemoryBackendForCwd`). This pins that wiring for
		// its four production callers — three in `interactive-mode.ts` and this `/move`
		// handler — end to end through the real slash command.
		const moveDir = kit.dir.join("move-targets");
		const srcCwd = path.join(moveDir, "cwd-a");
		const dstCwd = path.join(moveDir, "cwd-b");
		fs.mkdirSync(srcCwd, { recursive: true });
		fs.mkdirSync(dstCwd, { recursive: true });
		const tokenEnv = "OMP_SDK_MOVE_KB_TOKEN";
		process.env[tokenEnv] = "sdk-move-test-bearer";
		const writeKbConfig = (cwd: string, context: string, track: string) =>
			Bun.write(
				path.join(cwd, ".memvidkb"),
				JSON.stringify({
					version: 1,
					context,
					baseUrl: "http://127.0.0.1:1",
					tokenEnvVar: tokenEnv,
					providers: ["litellm"],
					tracks: [track],
					remember: "on",
					injectRecall: false,
				}),
			);
		await Promise.all([
			writeKbConfig(srcCwd, "context-alpha", "alpha"),
			writeKbConfig(dstCwd, "context-beta", "beta"),
		]);

		const agentDir = kit.dir.join("agent");
		const settings = await Settings.loadIsolated({ cwd: srcCwd, agentDir });
		const sessionManager = SessionManager.create(srcCwd, SessionManager.getDefaultSessionDir(srcCwd, agentDir));
		const originalProjectDir = getProjectDir();
		const startSpy = vi.spyOn(memvidkbBackend, "start");
		let session: AgentSession | undefined;
		let applySpy: ReturnType<typeof vi.spyOn> | undefined;
		let rebindSpy: { mockRestore: () => void } | undefined;
		try {
			session = await kit.start({ cwd: srcCwd, agentDir, sessionManager, settings });
			if (!session) throw new Error("Expected a session");
			// Nothing constructs the backend at startup — a settings change can construct one
			// too, so the clean slate here is what makes the post-move call evidence rather
			// than an accident of construction.
			expect(startSpy.mock.calls).toHaveLength(0);
			// `applyMemoryBackend({ retainMnemopi: false })` is the teardown-retention
			// contract: the cwd rebind is the only caller that applies a backend with
			// retention suppressed, and that suppression is what stops the outgoing scope's
			// transcript being captured while the move's own backend rebuild drains it
			// (`session-memory.ts:330`).
			applySpy = vi.spyOn(session, "applyMemoryBackend");
			// The rebind is a module-level function the /move path imports, not a session
			// method, so the arm counts real invocations by wrapping the module export the
			// way the caller sees it. Without this, a spy over the rebind — or a /move path
			// that stopped calling it — would leave every assertion below satisfied while
			// the code under test never ran.
			const hindsightModule = hindsightBackend as {
				rebindMemoryBackendForCwd: (moved: AgentSession, before: unknown) => Promise<unknown>;
			};
			const originalRebind = hindsightModule.rebindMemoryBackendForCwd;
			let rebindInvocations = 0;
			rebindSpy = vi
				.spyOn(hindsightModule, "rebindMemoryBackendForCwd")
				.mockImplementation(async (moved, before) => {
					rebindInvocations += 1;
					return await originalRebind(moved, before);
				});

			const output: string[] = [];
			await executeAcpBuiltinSlashCommand("/move " + dstCwd, {
				session,
				sessionManager,
				settings,
				cwd: srcCwd,
				output: text => {
					output.push(text);
				},
				refreshCommands: () => {},
				reloadPlugins: async () => {},
			});
			expect(output.join("\n")).toContain("Moved to ");
			expect(sessionManager.getCwd()).toBe(dstCwd);
			// Vacuity guard, checked before any other leg: an arm whose rebind never ran
			// must fail loudly rather than pass on effects some other path produced.
			if (rebindInvocations === 0) {
				throw new Error("rebindMemoryBackendForCwd was not invoked by the time the session moved");
			}
			// The move itself must build the destination's backend state — through the
			// destination session, draining the source's writes without capturing the
			// transcript under either transient scope — and not merely report success.
			expect(startSpy.mock.calls.map(call => call[0].session.sessionManager.getCwd())).toContain(dstCwd);
			expect(
				applySpy.mock.calls.some((call: [{ retainMnemopi?: boolean }]) => call[0]?.retainMnemopi === false),
			).toBe(true);
			// The state now live is the destination's own knowledge binding.
			const prompt = session.systemPrompt.join("\n");
			expect(prompt).toContain("`beta`");
			expect(prompt).not.toContain("`alpha`");
		} finally {
			rebindSpy?.mockRestore();
			applySpy?.mockRestore();
			startSpy.mockRestore();
			delete process.env[tokenEnv];
			setProjectDir(originalProjectDir);
		}
	});
});
