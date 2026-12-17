import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { memvidkbBackend } from "@oh-my-pi/pi-coding-agent/memvidkb/backend";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

// An explicit `toolNames` whitelist would drop force-included tools from the active set, so the SDK must
// re-activate them (mirroring the `yield` invariant), or guidance points at a tool the model cannot call.
describe("createAgentSession force-included tool activation", () => {
	const kit = new LeanSessionKit("pi-autolearn-active-");
	afterAll(() => kit[Symbol.asyncDispose]());

	it.each<{
		name: string;
		settings: Record<string, unknown>;
		options: Partial<CreateAgentSessionOptions>;
		active: string[];
		inactive?: string[];
	}>([
		{
			name: "activates manage_skill in a restricted auto-learn session",
			settings: { "autolearn.enabled": true },
			options: { toolNames: ["read"] },
			active: ["read", "manage_skill"],
		},
		{
			name: "includes manage_skill even without autolearn enabled",
			settings: {},
			options: { toolNames: ["read"] },
			active: ["read", "manage_skill"],
		},
		{
			name: "activates checkpoint with an explicit rewind",
			settings: { "checkpoint.enabled": true },
			options: { toolNames: ["rewind"], requireYieldTool: true },
			active: ["checkpoint", "rewind"],
		},
		{
			name: "activates rewind with an explicit checkpoint in a restricted session",
			settings: { "checkpoint.enabled": true },
			options: { toolNames: ["checkpoint"], requireYieldTool: true, restrictToolNames: true },
			active: ["checkpoint", "rewind"],
		},
	])("$name", async ({ settings, options, active, inactive = [] }) => {
		const names = (await kit.start({ settings: Settings.isolated(settings), ...options })).getActiveToolNames();
		for (const name of active) expect(names).toContain(name);
		for (const name of inactive) expect(names).not.toContain(name);
	});

	it("initializes the selected memory backend before an auto-learn session can run", async () => {
		// The arm's subject is initialisation ordering, not one backend's state: it used to
		// probe the Hindsight session-state slot, which a selectable id never populates. It
		// now spies the resolved backend's own `start`, so skipping the call reddens it.
		const startSpy = spyOn(memvidkbBackend, "start").mockResolvedValue(undefined);
		try {
			await kit.start({
				settings: Settings.isolated({
					"autolearn.enabled": true,
					// A selectable id: a retired id now refuses to resolve at all.
					"memory.backend": "memvidkb",
				}),
				toolNames: ["read"],
			});
			expect(startSpy).toHaveBeenCalledTimes(1);
		} finally {
			startSpy.mockRestore();
		}
	});
});
