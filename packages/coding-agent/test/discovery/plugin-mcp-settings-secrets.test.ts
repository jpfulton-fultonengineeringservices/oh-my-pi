import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { enableProvider, loadCapability } from "@oh-my-pi/pi-coding-agent/capability";
import type { MCPServer } from "@oh-my-pi/pi-coding-agent/capability/mcp";
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import "@oh-my-pi/pi-coding-agent/discovery/claude-plugins";
import "@oh-my-pi/pi-coding-agent/discovery/omp-plugins";

/**
 * `${OMP_SECRET_<SETTING_KEY>}` plugin-settings secret resolution for MCP
 * configs served by the marketplace provider (and its linked-root parity arm).
 */
describe("plugin MCP settings secrets", () => {
	/** Built by concatenation so no literal placeholder text transits tool I/O masking. */
	const SECRET_HEADER_PLACEHOLDER = "$" + "{OMP_SECRET_GRAFANATOKEN}";

	let tempDir: string;
	let testAgentDir: string;
	let projectDir: string;
	let originalHome: string | undefined;
	let originalAgentDirEnv: string | undefined;
	let originalOmpProfileEnv: string | undefined;
	let originalPiProfileEnv: string | undefined;
	let originalClaudeConfigDir: string | undefined;

	beforeEach(async () => {
		clearClaudePluginRootsCache();
		clearFsCache();
		originalHome = process.env.HOME;
		originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
		originalOmpProfileEnv = process.env.OMP_PROFILE;
		originalPiProfileEnv = process.env.PI_PROFILE;
		originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
		delete process.env.CLAUDE_CONFIG_DIR;
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-secrets-home-"));
		testAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-secrets-agent-"));
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-secrets-project-"));
		process.env.HOME = tempDir;
		vi.spyOn(os, "homedir").mockReturnValue(tempDir);
		setAgentDir(testAgentDir);
		enableProvider("claude-plugins");
		enableProvider("omp-plugins");
	});

	afterEach(async () => {
		clearClaudePluginRootsCache();
		clearFsCache();
		vi.restoreAllMocks();
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		if (originalOmpProfileEnv === undefined) delete process.env.OMP_PROFILE;
		else process.env.OMP_PROFILE = originalOmpProfileEnv;
		if (originalPiProfileEnv === undefined) delete process.env.PI_PROFILE;
		else process.env.PI_PROFILE = originalPiProfileEnv;
		if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
		if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
		__resetDirsFromEnvForTests();
		await removeWithRetries(tempDir);
		await removeWithRetries(testAgentDir);
		await removeWithRetries(projectDir);
	});

	/** Install a user-scope marketplace plugin with a manifest-declared .mcp.json. */
	async function installPlugin(options?: { lockSettings?: Record<string, unknown>; packageName?: string }): Promise<void> {
		const pluginsDir = path.join(tempDir, ".omp", "plugins");
		const pluginPath = path.join(pluginsDir, "fulton-dev-tools");
		const registryPath = path.join(pluginsDir, "installed_plugins.json");
		await fs.mkdir(pluginPath, { recursive: true });
		await fs.mkdir(path.join(pluginPath, ".omp-plugin"), { recursive: true });
		await fs.writeFile(
			path.join(pluginPath, ".omp-plugin", "plugin.json"),
			JSON.stringify({ mcpServers: "./.mcp.json" }),
		);
		await fs.writeFile(
			path.join(pluginPath, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					"secret-server": {
						type: "http",
						url: "https://example.invalid/mcp",
						headers: { Authorization: SECRET_HEADER_PLACEHOLDER },
						enabled: true,
					},
					"plain-server": { command: "npx", args: ["echo"], enabled: true },
				},
			}),
		);
		if (options === undefined || options.packageName !== "") {
			await fs.writeFile(
				path.join(pluginPath, "package.json"),
				JSON.stringify({ name: options?.packageName ?? "@fulton/omp-dev-tools-plugin", version: "0.1.0" }),
			);
		}
		await fs.writeFile(
			registryPath,
			JSON.stringify({
				version: 2,
				plugins: {
					"fulton-dev-tools@fulton-marketplace": [
						{ scope: "user", installPath: pluginPath, version: "0.1.0" },
					],
				},
			}),
		);
		if (options?.lockSettings !== undefined) {
			await fs.writeFile(
				path.join(pluginsDir, "omp-plugins.lock.json"),
				JSON.stringify({ plugins: {}, settings: { "@fulton/omp-dev-tools-plugin": options.lockSettings } }),
			);
		}
		// Root discovery may have cached readFile results for these paths; the
		// secret lookup must see the fixture's fresh bytes.
		clearFsCache();
	}

	async function loadMarketplaceServers(): Promise<{ items: MCPServer[]; warnings: string[] }> {
		const result = await loadCapability<MCPServer>("mcps", { cwd: projectDir, providers: ["claude-plugins"] });
		return { items: result.items, warnings: result.warnings };
	}

	test("interpolates a stored setting into url headers", async () => {
		await installPlugin({ lockSettings: { grafanaToken: "tok-123" } });

		const { items } = await loadMarketplaceServers();
		const server = items.find(i => i.name === "fulton-dev-tools:secret-server");

		expect(server).toBeDefined();
		expect(server!.headers as Record<string, string>).toStrictEqual({ Authorization: "tok-123" });
	});

	test("skips the server when the setting is missing", async () => {
		await installPlugin({ lockSettings: {} });

		const { items, warnings } = await loadMarketplaceServers();

		expect(items.find(i => i.name === "fulton-dev-tools:secret-server")).toBeUndefined();
		expect(warnings.some(w => w.includes("Skipping MCP server") && w.includes("secret-server"))).toBe(true);
	});

	test("does not flag non-secret placeholder defaults", async () => {
		const pluginPath = path.join(tempDir, ".omp", "plugins", "fulton-defaults");
		const registryPath = path.join(tempDir, ".omp", "plugins", "installed_plugins.json");
		await fs.mkdir(pluginPath, { recursive: true });
		await fs.writeFile(
			path.join(pluginPath, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					"defaulted-server": {
						command: "bash",
						args: ["run.sh"],
						env: {
							GHIDRA_INSTALL_DIR: "$" + "{GHIDRA_INSTALL_DIR:-/opt/ghidra}",
							JAVA_HOME: "$" + "{JAVA_HOME:-/opt/java}",
						},
						enabled: true,
					},
				},
			}),
		);
		await fs.writeFile(
			registryPath,
			JSON.stringify({
				version: 2,
				plugins: { "fulton-defaults@fulton-marketplace": [{ scope: "user", installPath: pluginPath, version: "0.1.0" }] },
			}),
		);

		const { items, warnings } = await loadMarketplaceServers();
		const server = items.find(i => i.name === "fulton-defaults:defaulted-server");

		expect(server).toBeDefined();
		expect(warnings.some(w => w.includes("defaulted-server") && w.includes("placeholder"))).toBe(false);
	});

	test("project overrides win over the user lockfile lane", async () => {
		await installPlugin({ lockSettings: { grafanaToken: "user-token" } });
		await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });
		await fs.writeFile(
			path.join(projectDir, ".omp", "plugin-overrides.json"),
			JSON.stringify({ settings: { "@fulton/omp-dev-tools-plugin": { grafanaToken: "project-token" } } }),
		);

		const { items } = await loadMarketplaceServers();
		const server = items.find(i => i.name === "fulton-dev-tools:secret-server");

		expect(server).toBeDefined();
		expect(server!.headers as Record<string, string>).toStrictEqual({ Authorization: "project-token" });
	});

	test("linked extension roots resolve secrets through the omp-plugins provider", async () => {
		// A linked root routed through the omp-plugins provider: no marketplace
		// registry entry, discovered via the configured `extensions` setting.
		const extPath = path.join(tempDir, "agent-extensions", "dev-tools-ext");
		await fs.mkdir(extPath, { recursive: true });
		await fs.writeFile(
			path.join(extPath, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					linked: {
						type: "http",
						url: "https://example.invalid/mcp",
						headers: { Authorization: SECRET_HEADER_PLACEHOLDER },
						enabled: true,
					},
				},
			}),
		);
		await fs.mkdir(path.join(tempDir, ".omp", "plugins"), { recursive: true });
		await fs.writeFile(
			path.join(tempDir, ".omp", "plugins", "omp-plugins.lock.json"),
			JSON.stringify({
				plugins: {},
				settings: { "@fulton/omp-dev-tools-plugin": { grafanaToken: "link-token" } },
			}),
		);
		// The configured-extensions lane reads the user agent dir's settings.
		await fs.writeFile(
			path.join(testAgentDir, "settings.json"),
			JSON.stringify({ extensions: [extPath] }),
		);
		clearFsCache();

		const result = await loadCapability<MCPServer>("mcps", { cwd: projectDir, providers: ["omp-plugins"] });
		const server = result.items.find(i => i.name === "linked");

		expect(server).toBeDefined();
		expect(server!.headers as Record<string, string>).toStrictEqual({ Authorization: "link-token" });
	});
});