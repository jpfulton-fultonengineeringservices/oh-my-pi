import type { AgentSession } from "../session/agent-session";
import { executeAcpBuiltinSlashCommand } from "./acp-builtins";
import { parseSlashCommand } from "./helpers/parse";
import type { SlashCommandRuntime } from "./types";

/** Outcome of one extension-invoked slash command. */
export interface ExtensionSlashCommandResult {
	/** True when the command handled the input successfully. */
	ok: boolean;
	/** Captured handler output (newline-joined), empty when none was emitted. */
	output: string;
	/** Error text when `ok` is false. */
	error?: string;
	/** True when the command scheduled a real agent turn. */
	agentInvoked?: boolean;
}

/**
 * Execute one slash command on behalf of an extension host (e.g. the
 * session-live plugin's NATS command subject).
 *
 * The runtime deliberately omits `runCommandInBackground` so backgrounded
 * handlers (`/compact`, bare `/rename`) await inline and their output is
 * captured instead of racing the caller. Handler throws become honest
 * `{ ok: false }` results rather than unhandled rejections. TUI-only
 * commands (no headless `handle`) report they are not available headlessly.
 */
export async function runExtensionSlashCommand(
	session: AgentSession,
	text: string,
): Promise<ExtensionSlashCommandResult> {
	const outputs: string[] = [];
	const runtime: SlashCommandRuntime = {
		session,
		sessionManager: session.sessionManager,
		settings: session.settings,
		cwd: session.sessionManager.getCwd(),
		output: text => {
			outputs.push(text);
		},
		refreshCommands: () => {},
		reloadPlugins: async () => {
			await session.refreshSkillsAndCommands();
		},
	};
	try {
		const result = await executeAcpBuiltinSlashCommand(text, runtime);
		if (result === false) {
			const parsed = parseSlashCommand(text);
			return {
				ok: false,
				output: outputs.join("\n"),
				error: parsed ? `command is not available headlessly: /${parsed.name}` : "not a slash command",
			};
		}
		if ("prompt" in result) {
			return {
				ok: false,
				output: outputs.join("\n"),
				error: "command requires an agent turn",
			};
		}
		return {
			ok: !result.failed,
			output: outputs.join("\n"),
			...(result.failed ? { error: outputs.join("\n") || "command failed" } : {}),
			...(result.agentInvoked ? { agentInvoked: true } : {}),
		};
	} catch (error) {
		return {
			ok: false,
			output: outputs.join("\n"),
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
