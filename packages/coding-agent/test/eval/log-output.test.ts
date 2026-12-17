/**
 * `log(message)` is documented as a progress line, so its text has to reach the
 * model-visible cell output — not only the TUI card's status tree. Both runtimes
 * print it through the same sink `print` uses and keep emitting the `log` status
 * event, which is what the card renders.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { disposeAllKernelSessions } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { disposePyToolBridge } from "@oh-my-pi/pi-coding-agent/eval/py/tool-bridge";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import type { EvalCellResult, EvalToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { createRoot, resolveChildren, type JSXNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { $which, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { evalPresenter } from "../../src/ui/tools/eval";
import "../../src/ui/styles/tools";

const paintEnv = staticEnvironment(loadThemeSync("dark"));

let temp: TempDir;
let settingsState: SettingsTestState;

beforeEach(() => {
	settingsState = beginSettingsTest();
	temp = TempDir.createSync("@eval-log-output-");
	setAgentDir(path.join(temp.path(), "agent"));
});

afterEach(async () => {
	await disposeAllVmContexts();
	await disposeAllKernelSessions();
	await disposePyToolBridge();
	restoreSettingsTestState(settingsState);
	// The tools opened `<agentDir>/agent.db`; Windows cannot delete an open database.
	AgentStorage.close();
	temp.removeSync();
});

function makeSession(): ToolSession {
	const id = `log-output-${crypto.randomUUID()}`;
	return {
		cwd: temp.path(),
		hasUI: false,
		settings: Settings.isolated({
			"eval.autoProvision": false,
			"python.interpreter": Bun.env.PYTHON ?? $which("python3") ?? $which("python") ?? "",
		}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
		getSessionId: () => id,
		getEvalSessionId: () => id,
		getToolByName: () => undefined,
	};
}

// Real Python kernels only under PI_PYTHON_INTEGRATION=1, like the other real-kernel suites.
const PYTHON_INTEGRATION = Bun.env.PI_PYTHON_INTEGRATION === "1";

const LOG_ONLY = 'log("only this")';
const CELLS = { js: `${LOG_ONLY}; print("printed")`, py: `${LOG_ONLY}\nprint("printed")` };

// v19.7.1's eval tool appends the cell's `log()` lines as a `log():` block
// after the printed output (src/tools/eval.ts formatLogLines), so the model
// reads the logged line twice: once printed, once in the block. The fork's
// assertions pinned the printed output exactly; the intent survives as: the
// printed lines lead, in call order, and the log block carries the logged line.
const LOG_BLOCK = "log():";

function resultText(result: { content: { type: string; text?: string }[] }): string {
	return result.content.map(part => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

/** The model-visible text split into the printed lines and the `log():` block. */
function splitResult(result: { content: { type: string; text?: string }[] }): { printed: string[]; logged: string } {
	const text = resultText(result).trim();
	const cut = text.indexOf(`\n\n${LOG_BLOCK}`);
	if (cut === -1) return { printed: text.split("\n"), logged: "" };
	return { printed: text.slice(0, cut).split("\n"), logged: text.slice(cut + 2 + LOG_BLOCK.length).trim() };
}

function logEvents(cell: EvalCellResult | undefined) {
	return (cell?.statusEvents ?? []).filter(event => event.op === "log");
}

interface NativeLike {
	k?: string;
	c?: readonly unknown[];
	p?: Record<string, unknown>;
}

function nodes(children: readonly unknown[] | undefined): NativeLike[] {
	return (children ?? []).filter((child): child is NativeLike => typeof child === "object" && child !== null);
}

/**
 * The eval card as one described native tree at `expanded`. v19.7.1 renders
 * through `evalPresenter` into `JSXNode` trees, so the card is built in a
 * reactive root and described with `describeTree` (`{k, p, c}` nodes).
 */
function describedCard(details: EvalToolDetails | undefined, expanded: boolean): NativeLike {
	const result = createRoot(dispose => {
		try {
			const view = evalPresenter.result!(
				{ content: [{ type: "text", text: "" }], details },
				{ expanded, isPartial: false, argsComplete: true, executionStarted: true, renderContext: { expanded } },
			);
			const body = view?.body;
			if (body == null || typeof body !== "object") throw new Error("eval presenter rendered no body");
			const nodes = resolveChildren(body as JSXNode)();
			if (nodes.length === 0) throw new Error("eval presenter rendered an empty body");
			if (nodes.length === 1) return describeTree(nodes[0]!, paintEnv, 200) as NativeLike;
			return { k: "col", c: nodes.map(node => describeTree(node, paintEnv, 200)) } as NativeLike;
		} finally {
			dispose();
		}
	});
	return result;
}

/** One status row's drawn text: the status row plus every span-bearing child. */
function rowText(node: NativeLike): string {
	const spans = (node.p?.spans as { t: string }[] | undefined) ?? [];
	const text = typeof node.p?.text === "string" ? (node.p.text as string) : "";
	const drawn = nodes(node.c).flatMap(rowText);
	return [...spans.map(span => span.t), text, ...drawn].join("");
}

/**
 * The eval card's status lines, one entry per status row. v19.7.1 draws each
 * status event as an `omp.tool.eval.status` row inside the `omp.run.status`
 * section (the fork's flat `omp.run.status` rows became one row per event).
 */
function statusLines(details: EvalToolDetails | undefined): string[] {
	const card = describedCard(details, false);
	return findRole(card, "omp.tool.eval.status").map(rowText);
}

function collectStrings(value: unknown, out: string[] = []): string[] {
	if (typeof value === "string") out.push(value);
	else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
	else if (value && typeof value === "object") for (const nested of Object.values(value)) collectStrings(nested, out);
	return out;
}

function findRole(node: NativeLike | undefined, role: string, out: NativeLike[] = []): NativeLike[] {
	if (!node) return out;
	if (node.p?.role === role) out.push(node);
	for (const child of nodes(node.c)) findRole(child, role, out);
	return out;
}

/**
 * The text of the nodes carrying a role: an `ansi` output block's `text` prop
 * plus any nested string, so a block's own text is counted once, not twice.
 */
function roleText(details: EvalToolDetails | undefined, role: string): string {
	const card = describedCard(details, true);
	return findRole(card, role)
		.flatMap(node => collectStrings(node))
		.join("\n");
}

describe("eval log() output", () => {
	beforeAll(async () => {
		await initTheme();
	});

	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: prints the line into the cell output the model reads, in call order`,
			async () => {
				const result = await new EvalTool(makeSession()).execute("call", {
					language,
					code: CELLS[language],
					timeout: 0,
				});
				expect(result.isError).not.toBe(true);
				const { printed, logged } = splitResult(result);
				expect(printed).toEqual(["only this", "printed"]);
				expect(logged).toBe("only this");
			},
		);

		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: a cell whose only statement is log() is no longer reported as (no output)`,
			async () => {
				const result = await new EvalTool(makeSession()).execute("call", { language, code: LOG_ONLY, timeout: 0 });
				expect(result.isError).not.toBe(true);
				// The logged line reaches the model and the cell is no longer "(no output)":
				// v19.7.1 prints it into the cell output AND keeps the `log():` block.
				const { printed, logged } = splitResult(result);
				expect(printed).toEqual(["only this"]);
				expect(logged).toBe("only this");
			},
		);

		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: still emits the log status event, which is what the TUI card renders`,
			async () => {
				const result = await new EvalTool(makeSession()).execute("call", {
					language,
					code: CELLS[language],
					timeout: 0,
				});
				expect(logEvents(result.details?.cells?.[0])).toEqual([
					expect.objectContaining({ op: "log", message: "only this" }),
				]);
				// The card renders that same event as its own status line, unchanged by the print.
				expect(statusLines(result.details).some(line => line.includes("log") && line.includes("only this"))).toBe(
					true,
				);
			},
		);

		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: the logged line also lands in the card's cell output block`,
			async () => {
				const result = await new EvalTool(makeSession()).execute("call", {
					language,
					code: CELLS[language],
					timeout: 0,
				});
				const output = roleText(result.details, "omp.tool.eval.output");
				// Once in the output block, once in the status row below it: the print is new,
				// the status row is the pre-existing affordance the brief asks to keep.
				expect(output.split("only this").length - 1).toBe(1);
				expect(output).toContain("printed");
				expect(
					statusLines(result.details).filter(line => line.includes("log") && line.includes("only this")),
				).toHaveLength(1);
			},
		);
	}

	it.skipIf(!PYTHON_INTEGRATION)(
		"py: a log() before an exception still reaches the model (the frame is flushed, not buffered)",
		async () => {
			const result = await new EvalTool(makeSession()).execute("call", {
				language: "py",
				code: 'log("logged before failure")\nraise RuntimeError("boom")',
				timeout: 0,
			});
			expect(result.isError).toBe(true);
			expect(resultText(result)).toContain("logged before failure");
		},
	);
});
