/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Memory tools: `retain` (the memories being stored, as a list, each carrying the
 * id the backend assigned it), `recall` (the query and what was found),
 * `memory_search` (the query and the answer as markdown) and `memory_list` (the
 * stored inventory). Each head is the tool name with its query and outcome.
 *
 * Terminal look: `memory` (`src/ui/styles/tools/memory.ts`).
 */
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { MemoryRetainDetails } from "../../tools/details/memory";
import type { ToolPresenter, ToolResult, ToolView } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

/** Terminal facts of the `memory` look. */
export type MemoryTerm = {
	readonly look: "memory";
	readonly result?: boolean;
	/** `Retain`, `Recall`, `Reflect`. */
	readonly title: string;
	readonly query?: string;
	/** The outcome after the query (`3 found`, `no matches`, `9 memories stored`). */
	readonly outcome?: string;
	/** Retained memories. */
	readonly items?: readonly string[];
	/** Recalled or reflected lines. */
	readonly lines?: readonly string[];
	/** Lines shown while collapsed (recall: none, reflect: three). */
	readonly collapsedLines?: number;
	/** Lines shown expanded before `… N more lines`. */
	readonly expandedLines?: number;
	readonly error?: string;
};

/** Retain args. */
export interface RetainArgs {
	readonly items?: readonly { readonly content?: string }[];
}

/** Recall / reflect args. */
export interface QueryArgs {
	readonly query?: string;
}

/** Body rows shown while collapsed. */
const RETAIN_PREVIEW = 8;
const REFLECT_PREVIEW = 3;
/** Reflect answer lines the native view carries; the rest stay in the terminal's expanded view. */
const REFLECT_NATIVE_LINES = 5;
const REFLECT_EXPANDED_LINES = 10;

function label(title: string, ...parts: (string | undefined)[]): TspSpan[] {
	const spans: TspSpan[] = [{ s: "toolTitle strong", t: title }];
	for (const part of parts) if (part) spans.push({ t: " " }, { s: "muted", t: part });
	return spans;
}

function queryOf(args: QueryArgs | undefined): string | undefined {
	const query = args?.query?.trim();
	return query ? replaceTabs(query) : undefined;
}

function errorView(title: string, result: ToolResult, query: string | undefined): ToolView {
	const message = resultText(result).trim() || `${title} failed`;
	return {
		label: label(title, query),
		tone: "error",
		body: <text role="omp.tool.error" spans={[{ s: "error", t: message }]} wrap="word" />,
		term: {
			look: "memory",
			result: true,
			title,
			query,
			error: message,
		} satisfies MemoryTerm,
	};
}

/** One rendered item: the text to show, and the slot in `items` it came from. */
interface RetainContent {
	content: string;
	index: number;
}

/**
 * The items worth rendering, each tagged with the index of the `items` entry it came
 * from. The blank ones are skipped — nothing is worth showing for them — but the
 * numbering survives, because the backend wrote them and holds an id for them: pairing
 * `details.ids` by rendered position instead of source index would slide every later
 * id onto the content of another item, and the id is the handle `memory_edit` takes.
 */
function retainItems(args: RetainArgs | undefined): RetainContent[] {
	const items = args?.items;
	if (!Array.isArray(items)) return [];
	const contents: RetainContent[] = [];
	for (const [index, item] of items.entries()) {
		const content = item?.content?.trim();
		if (content) contents.push({ content: replaceTabs(content), index });
	}
	return contents;
}

/**
 * The tool's own status line: the count sentence of its result, minus the trailing
 * period and minus a lone item's id. The id belongs on the item's own line below,
 * where `memory_edit`'s handle reads next to the content it names; the header would
 * only say it twice.
 */
function retainSummary(output: string): string {
	return output
		.split("\n", 1)[0]!
		.trim()
		.replace(/\s+id=\S+$/, "")
		.replace(/\.$/, "");
}

function retainView(
	args: RetainArgs | undefined,
	outcome: string | undefined,
	result: boolean,
	ids?: readonly string[],
): ToolView {
	const items = retainItems(args);
	return {
		label: label("Retain", outcome),
		preview: { lines: RETAIN_PREVIEW },
		body:
			items.length > 0 ? (
				<list>
					{items.map(({ content, index }) => (
						<item key={String(index)} label={content} detail={ids?.[index] ? `id=${ids[index]}` : undefined} />
					))}
				</list>
			) : undefined,
		term: {
			look: "memory",
			result,
			title: "Retain",
			outcome,
			items: items.map(({ content, index }) => (ids?.[index] ? `${content}  id=${ids[index]}` : content)),
		} satisfies MemoryTerm,
	};
}

export const retainPresenter: ToolPresenter<RetainArgs, MemoryRetainDetails> = {
	inline: true,
	merge: true,
	call: args => retainView(args, undefined, false),
	result(result, _state, args) {
		if (result.isError) return errorView("Retain", result, undefined);
		const text = retainSummary(resultText(result));
		return retainView(args, text || undefined, true, result.details?.ids);
	},
};

const FOUND = /^Found (\d+) relevant memor(?:y|ies)/;

export const recallPresenter: ToolPresenter<QueryArgs> = {
	inline: true,
	merge: true,
	call: args => {
		const query = queryOf(args);
		return {
			label: label("Recall", query),
			term: { look: "memory", title: "Recall", query } satisfies MemoryTerm,
		};
	},
	result(result, _state, args): ToolView {
		const query = queryOf(args);
		if (result.isError) return errorView("Recall", result, query);
		const text = resultText(result).trim();
		const found = FOUND.exec(text);
		if (!found) {
			return {
				label: label("Recall", query, "no matches"),
				tone: "warning",
				term: {
					look: "memory",
					result: true,
					title: "Recall",
					query,
					outcome: "no matches",
				} satisfies MemoryTerm,
			};
		}
		const outcome = `${found[1]} found`;
		const lines = text
			.split("\n")
			.slice(1)
			.filter(line => line.trim() !== "")
			.map(replaceTabs);
		return {
			label: label("Recall", query, outcome),
			preview: { lines: 0 },
			body: <text spans={[{ s: "muted", t: lines.join("\n") }]} wrap="word" />,
			term: {
				look: "memory",
				result: true,
				title: "Recall",
				query,
				outcome,
				lines,
				collapsedLines: 0,
			} satisfies MemoryTerm,
		};
	},
};

/** The answer cut after its `count`-th non-blank line. */
function firstLines(text: string, count: number): string {
	const lines = text.split("\n");
	let seen = 0;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i]!.trim() === "") continue;
		seen++;
		if (seen === count) return lines.slice(0, i + 1).join("\n");
	}
	return text;
}

export const memorySearchPresenter: ToolPresenter<QueryArgs> = {
	inline: true,
	merge: true,
	call: args => {
		const query = queryOf(args);
		return {
			label: label("Memory Search", query),
			term: { look: "memory", title: "Memory Search", query } satisfies MemoryTerm,
		};
	},
	result(result, _state, args): ToolView {
		const query = queryOf(args);
		if (result.isError) return errorView("Memory Search", result, query);
		const text = resultText(result).trim();
		const lines = text
			.split("\n")
			.filter(line => line.trim() !== "")
			.map(replaceTabs);
		return {
			label: label("Memory Search", query),
			preview: { lines: REFLECT_PREVIEW },
			body: text ? <md role="omp.memory.reflect" text={firstLines(text, REFLECT_NATIVE_LINES)} /> : undefined,
			term: {
				look: "memory",
				result: true,
				title: "Memory Search",
				query,
				lines,
				collapsedLines: REFLECT_PREVIEW,
				expandedLines: REFLECT_EXPANDED_LINES,
			} satisfies MemoryTerm,
		};
	},
};

/** `memory_list` args: how many records to list and how far to page. */
export interface MemoryListArgs {
	readonly limit?: number;
	readonly offset?: number;
}

/** `memory_list`: the stored inventory as the tool reports it, the head the scope it listed. */
function memoryListView(
	args: MemoryListArgs | undefined,
	outcome: string | undefined,
	result: boolean,
	lines: readonly string[] | undefined,
): ToolView {
	return {
		label: label("Memory List", outcome),
		preview: { lines: RETAIN_PREVIEW },
		body: lines && lines.length > 0 ? <text spans={[{ s: "muted", t: lines.join("\n") }]} wrap="word" /> : undefined,
		term: {
			look: "memory",
			result,
			title: "Memory List",
			outcome,
			lines,
		} satisfies MemoryTerm,
	};
}

export const memoryListPresenter: ToolPresenter<MemoryListArgs> = {
	inline: true,
	merge: true,
	call: args => memoryListView(args, undefined, false, undefined),
	result(result, _state, args) {
		if (result.isError) return errorView("Memory List", result, undefined);
		const text = resultText(result).trim();
		const lines = text
			.split("\n")
			.map(replaceTabs)
			.filter(line => line.trim() !== "");
		const outcome = lines.length > 0 ? lines[0]! : undefined;
		return memoryListView(args, outcome, true, lines.length > 0 ? lines.slice(1) : undefined);
	},
};

/** Learn args: the lesson, its source context and scope (a managed skill rides along). */
export interface LearnArgs {
	readonly memory?: string;
	readonly context?: string;
	readonly scope?: string;
	readonly skill?: { readonly name?: string };
}

/** Learn: the lesson as Markdown and its source context muted, so the card opens onto what was stored. */
function learnView(args: LearnArgs | undefined, outcome: string | undefined, result: boolean): ToolView {
	const memory = args?.memory?.trim() ?? "";
	const context = args?.context?.trim() ?? "";
	const scope = args?.scope === "global" ? "global" : undefined;
	const skill = args?.skill?.name?.trim();
	return {
		label: label("Learn", scope, skill ? `skill ${skill}` : undefined, outcome),
		preview: { lines: RETAIN_PREVIEW },
		body:
			memory || context ? (
				<col>
					{memory ? <md role="omp.memory.learn" text={memory} stream={!result} /> : undefined}
					{context ? <text spans={[{ s: "muted", t: replaceTabs(context) }]} wrap="word" /> : undefined}
				</col>
			) : undefined,
		term: {
			look: "memory",
			result,
			title: "Learn",
			outcome,
			items: memory ? [replaceTabs(memory)] : [],
		} satisfies MemoryTerm,
	};
}

export const learnPresenter: ToolPresenter<LearnArgs> = {
	inline: true,
	merge: true,
	call: args => learnView(args, undefined, false),
	result(result, _state, args) {
		if (result.isError) return errorView("Learn", result, undefined);
		return learnView(args, undefined, true);
	},
};

registerToolPresenter("learn", learnPresenter);
registerToolPresenter("retain", retainPresenter);
registerToolPresenter("recall", recallPresenter);
registerToolPresenter("memory_search", memorySearchPresenter);
registerToolPresenter("memory_list", memoryListPresenter);
