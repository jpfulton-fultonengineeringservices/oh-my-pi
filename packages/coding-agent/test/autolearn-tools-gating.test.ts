import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getManagedSkillsDir } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetActiveSkillsForTests, type Skill, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ManageSkillTool } from "@oh-my-pi/pi-coding-agent/tools/manage-skill";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

function makeSession(settingsOverrides: Record<string, unknown> = {}, extra: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		skipPythonPreflight: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(settingsOverrides),
		...extra,
	};
}

describe("autolearn tool gating", () => {
	it("offers manage_skill but not learn by default", async () => {
		const names = (await createTools(makeSession())).map(t => t.name);
		expect(names).toContain("manage_skill");
		expect(names).not.toContain("learn");
	});

	it("learn still gated on autolearn enabled and capable backend", async () => {
		const names = (await createTools(makeSession({ "autolearn.enabled": true, "memory.backend": "off" }))).map(
			t => t.name,
		);
		expect(names).toContain("manage_skill");
		expect(names).not.toContain("learn");
	});

	it("offers both tools, marked essential, when enabled with a live backend", async () => {
		const tools = await createTools(makeSession({ "autolearn.enabled": true, "memory.backend": "memvidkb" }));
		const learn = tools.find(t => t.name === "learn");
		const manage = tools.find(t => t.name === "manage_skill");
		expect(learn).toBeDefined();
		expect(manage).toBeDefined();
		// loadMode "essential" is what keeps them active under tools.discoveryMode "all".
		expect(learn?.loadMode).toBe("essential");
		expect(manage?.loadMode).toBe("essential");
	});

	it("force-includes the tools into an explicit restricted toolNames list", async () => {
		// A session created with autolearn on but a narrow tool list still gets the
		// controller/guidance, so the tools the nudge points at must be present.
		const withBackend = (
			await createTools(makeSession({ "autolearn.enabled": true, "memory.backend": "memvidkb" }), ["read"])
		).map(t => t.name);
		expect(withBackend).toContain("manage_skill");
		expect(withBackend).toContain("learn");

		const noBackend = (
			await createTools(makeSession({ "autolearn.enabled": true, "memory.backend": "off" }), ["read"])
		).map(t => t.name);
		expect(noBackend).toContain("manage_skill");
		expect(noBackend).not.toContain("learn");
	});

	it("excludes the tools from a subagent when not in the explicit list", async () => {
		// taskDepth > 0: the controller never runs here, so a subagent's explicit
		// whitelist must not be silently widened with write-capable tools.
		const sub = (
			await createTools(makeSession({ "autolearn.enabled": true, "memory.backend": "memvidkb" }, { taskDepth: 1 }), [
				"read",
			])
		).map(t => t.name);
		expect(sub).not.toContain("manage_skill");
		expect(sub).not.toContain("learn");

		// Nor via discovery (no explicit list) at depth.
		const subDiscovered = (
			await createTools(makeSession({ "autolearn.enabled": true, "memory.backend": "memvidkb" }, { taskDepth: 1 }))
		).map(t => t.name);
		expect(subDiscovered).not.toContain("manage_skill");
		expect(subDiscovered).not.toContain("learn");
	});

	it("allows the tools in a subagent when explicitly requested in toolNames", async () => {
		// Frontmatter tools: list overrides the taskDepth gate.
		const sub = (
			await createTools(makeSession({ "autolearn.enabled": true, "memory.backend": "memvidkb" }, { taskDepth: 1 }), [
				"manage_skill",
				"learn",
			])
		).map(t => t.name);
		expect(sub).toContain("manage_skill");
		expect(sub).toContain("learn");
	});

	it("offers no learn for a retired id, even force-included", async () => {
		// The retired ids are still real `MemoryBackendId` values, so a stale config must mount
		// nothing. `createIf` and both `createTools` gates read `LEARN_CAPABLE_BACKENDS`, which
		// holds only `memvidkb`: widen that list and this arm reddens.
		for (const retired of ["local", "mnemopi", "hindsight"] as const) {
			const names = (await createTools(makeSession({ "autolearn.enabled": true, "memory.backend": retired }))).map(
				t => t.name,
			);
			expect(names).not.toContain("learn");
			// `manage_skill` needs only `autolearn.enabled`, so it still mounts.
			expect(names).toContain("manage_skill");
			const restricted = (
				await createTools(makeSession({ "autolearn.enabled": true, "memory.backend": retired }), ["read"])
			).map(t => t.name);
			expect(restricted).not.toContain("learn");
		}
	});
});

function withManagedSkills(resetSkills = false): () => string {
	let home: string;
	let originalAgentDir: string;
	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-autolearn-"));
		spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
	});
	afterEach(async () => {
		spyOn(os, "homedir").mockRestore();
		setAgentDir(originalAgentDir);
		if (resetSkills) resetActiveSkillsForTests();
		await removeWithRetries(home);
	});
	return () => home;
}

describe("manage_skill execute", () => {
	const home = withManagedSkills(true);

	const tool = () => ManageSkillTool.createIf(makeSession({ "autolearn.enabled": true }))!;

	it("create writes the managed SKILL.md; delete removes it", async () => {
		const file = path.join(getManagedSkillsDir(), "demo", "SKILL.md");
		await tool().execute("1", { action: "create", name: "demo", description: "When to demo.", body: "# Demo" });
		expect(await Bun.file(file).exists()).toBe(true);

		await tool().execute("2", { action: "delete", name: "demo" });
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it("rejects create without a body and delete of a missing skill", async () => {
		await expect(tool().execute("3", { action: "create", name: "nobody", description: "d" })).rejects.toThrow(
			/requires/,
		);
		await expect(tool().execute("4", { action: "delete", name: "absent" })).rejects.toThrow(/does not exist/);
	});

	it("schema rejects create/update without description+body but allows delete", () => {
		const schema = tool().parameters;
		expect(schema({ action: "create", name: "x" }) instanceof type.errors).toBe(true);
		expect(schema({ action: "update", name: "x", description: "d" }) instanceof type.errors).toBe(true);
		expect(schema({ action: "create", name: "x", description: "d", body: "b" }) instanceof type.errors).toBe(false);
		expect(schema({ action: "delete", name: "x" }) instanceof type.errors).toBe(false);
	});

	it("refuses to create a managed skill an authored skill of the same name would shadow", async () => {
		const authored: Skill = {
			name: "demo",
			description: "An authored demo skill.",
			filePath: path.join(home(), "authored", "demo", "SKILL.md"),
			baseDir: path.join(home(), "authored", "demo"),
			source: "native:user",
			_source: {
				provider: "native",
				providerName: "Pi",
				path: path.join(home(), "authored", "demo", "SKILL.md"),
				level: "user",
			},
		};
		setActiveSkills([authored]);

		const result = await tool().execute("c", {
			action: "create",
			name: "demo",
			description: "When to demo.",
			body: "# Demo",
		});

		// Reported as an error, not a false "Created".
		expect(result.isError).toBe(true);
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		expect(text).toMatch(/authored skill/i);
		expect(text).not.toContain("Created");
		// Nothing was written, so the managed skill can never surface.
		expect(await Bun.file(path.join(getManagedSkillsDir(), "demo", "SKILL.md")).exists()).toBe(false);
	});
});
