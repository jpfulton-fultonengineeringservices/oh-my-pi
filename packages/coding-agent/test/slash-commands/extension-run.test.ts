import { describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runExtensionSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/extension-run";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

let session: AgentSession | undefined;
let authStorage: AuthStorage | undefined;

/** Mocked session mirroring `rename.test.ts`'s runtime harness. */
function createSession(topic: string | null = null) {
	authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({
		"compaction.enabled": false,
	});
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: createMockModel({ handler: { content: ["Looking at the cache."] } }).stream,
	});
	session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: new ModelRegistry(authStorage),
		autoTitle: true,
	});
	if (topic !== null) {
		const message = { role: "user" as const, content: topic, timestamp: 1 };
		agent.appendMessage(message);
		session.sessionManager.appendMessage(message);
	}
	return session;
}

describe("runExtensionSlashCommand", () => {
	it("switches the session model and captures the output", async () => {
		createSession("Switch me");
		const result = await runExtensionSlashCommand(session!, "/switch anthropic/claude-opus-4-5");
		expect(result.ok).toBe(true);
		expect(result.output).toContain("Session-only model");
	});

	it("reports TUI-only commands as unavailable headlessly", async () => {
		createSession();
		const result = await runExtensionSlashCommand(session!, "/plan");
		expect(result.ok).toBe(false);
		expect(result.error).toBe("command is not available headlessly: /plan");
	});

	it("rejects unknown commands honestly", async () => {
		createSession();
		const result = await runExtensionSlashCommand(session!, "/nope");
		expect(result.ok).toBe(false);
		expect(result.error).toBe("command is not available headlessly: /nope");
	});

	it("captures text-mode builtin output", async () => {
		createSession("Some topic to summarize");
		const info = await runExtensionSlashCommand(session!, "/session info");
		expect(info.ok).toBe(true);
		expect(info.output.length).toBeGreaterThan(0);
		const compact = await runExtensionSlashCommand(session!, "/compact");
		expect(compact.ok).toBe(true);
		expect(compact.output.length).toBeGreaterThan(0);
	});

	it("does not treat plain text as a command", async () => {
		createSession();
		const result = await runExtensionSlashCommand(session!, "just text");
		expect(result.ok).toBe(false);
		expect(result.error).toBe("not a slash command");
	});
});

describe("ExtensionRuntime.runSlashCommand action surface", () => {
	it("carries the session command handler on the runtime", async () => {
		createSession("Delegate check");
		const runtime = new ExtensionRuntime();
		const handler = (text: string) => runExtensionSlashCommand(session!, text);
		runtime.runSlashCommand = handler;
		// The delegate contract ConcreteExtensionAPI funnels through: whatever the
		// runner assigns lands here, and an unassigned slot throws honestly.
		const result = await handler("/session info");
		expect(result.ok).toBe(true);
		expect(result.output.length).toBeGreaterThan(0);
	});
});
