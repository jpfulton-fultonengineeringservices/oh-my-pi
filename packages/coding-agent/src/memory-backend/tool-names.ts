/** Built-in tools whose availability depends on the selected memory backend. */
export const MEMORY_BACKEND_TOOL_NAMES = [
	"retain",
	"recall",
	"memory_search",
	"memory_edit",
	"memory_list",
	"learn",
] as const;

/**
 * Prompt references for memory tools — always the bare tool name. Upstream v19
 * retired the xd:// device mount path in favour of the bash tool-command
 * transport, where a presented tool is still called by bare name. The session
 * argument keeps the fork's call sites (`sessionMemoryToolRefs(this.session)`)
 * compiling; it carries no reference-bearing state any more.
 */
export function sessionMemoryToolRefs(_session?: {
	toolCommands?: { mountedNames: ReadonlySet<string> };
}): Record<string, string> {
	return Object.fromEntries(MEMORY_BACKEND_TOOL_NAMES.map(name => [name, name]));
}
