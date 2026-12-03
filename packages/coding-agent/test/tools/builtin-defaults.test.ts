import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveBuiltinToolPlan, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BUILTIN_TOOL_HELP, BUILTIN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("BUILTIN_TOOL_HELP", () => {
	// `omp --help` groups tools by this map; it must match what a default session actually gets.
	test("matches the tools a top-level session allows under default settings", async () => {
		// The memory verbs mount on the workspace's `.memvidkb` binding (F-23,
		// `src/memvidkb/binding.ts`), so the "default settings" session this pin describes has to
		// carry the binding a defaulted `memory.backend: memvidkb` requires: the document at the
		// session cwd, and the bearer its `tokenEnvVar` names. Without it this arm would assert
		// `defaultState: "on"` against a session that mounts nothing, which is the gate doing its
		// job rather than a help-table drift.
		const TOKEN_ENV = "MEMVIDKB_BUILTIN_DEFAULTS_TOKEN";
		const workspace = TempDir.createSync("@memvidkb-builtin-defaults-");
		const originalToken = process.env[TOKEN_ENV];
		try {
			process.env[TOKEN_ENV] = "builtin-defaults-test-bearer";
			await fs.writeFile(
				path.join(workspace.path(), ".memvidkb"),
				JSON.stringify({
					schema: 1,
					baseUrl: "http://127.0.0.1:9",
					// The authoritative reader requires `tracks` to be a `string[]`.
					context: "fulton",
					tokenEnvVar: TOKEN_ENV,
					providers: ["litellm"],
					tracks: ["dev", "notes"],
					consent: { discover: "on", remember: "ask", reflect: "on", share: "off" },
				}),
				"utf8",
			);
			const session: ToolSession = {
				cwd: workspace.path(),
				hasUI: true,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated(),
				skipPythonPreflight: true,
			};
			const plan = await resolveBuiltinToolPlan(session);
			// `detected` tools depend on the host (an IDA install, a judge model), not on settings.
			const settled = BUILTIN_TOOL_NAMES.filter(name => BUILTIN_TOOL_HELP[name].defaultState !== "detected");
			const actual = Object.fromEntries(settled.map(name => [name, plan.isAllowed(name) ? "on" : "off"]));
			const declared = Object.fromEntries(settled.map(name => [name, BUILTIN_TOOL_HELP[name].defaultState]));
			expect(actual).toEqual(declared);
		} finally {
			if (originalToken === undefined) delete process.env[TOKEN_ENV];
			else process.env[TOKEN_ENV] = originalToken;
			await workspace.remove();
		}
	});
});
