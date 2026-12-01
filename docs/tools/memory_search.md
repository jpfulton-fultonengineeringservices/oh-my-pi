# memory_search

> Search the active long-term memory backend and synthesize an answer over what it finds.

`recall` returns ranked rows; `memory_search` answers a question with them. On `memvidkb` the synthesis is retrieval plus attribution, not a generated paraphrase: the service's own answer route (`POST /memories/{track}/ask`) is deliberately outside this client's surface, so the honest output is the retrieved set, numbered and sourced.

## Source

- Entry: `packages/coding-agent/src/tools/memory-search.ts` (`MemorySearchTool`)
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/memory-search.md`
- `packages/coding-agent/src/memvidkb/backend.ts` — knowledge-service `search`, refusal messages, and rendered output.
- `packages/coding-agent/src/mnemopi/state.ts` — scoped local recall (`recallResultsScoped`) and context formatting (`formatContextScoped`).
- `docs/tools/retain.md` — shared backend, storage, scoping, and retention behavior.

## Registration / Visibility

- Tool metadata: `approval = "read"`, `strict = true`, `loadMode = "discoverable"`; label `Memory Search`, summary `Search and synthesize from long-term memory`.
- Help entry: `memory_search: { summary: "Synthesize an answer from long-term memory", defaultState: "on" }` in `packages/coding-agent/src/tools/builtin-names.ts`.
- Mounted only for `memory.backend = "memvidkb"` or `"mnemopi"` — a hand-literal in `MemorySearchTool.createIf`, not `isLiveMemoryBackend`. The retired `hindsight` id is excluded on purpose: the mount pin in `test/memory-tools.test.ts` refuses that registration. A retired id reaching `execute` asserts (`The reflect tool has no storage path for the <backend> memory backend.`) rather than falling through to an empty result.
- In unrestricted sessions with an explicit tool list, registration auto-includes the shared `recall`/`retain`/`memory_search` set; restricted lists are not widened.
- In an ordinary `tools.xdev` session, discoverable built-ins may be presented as `xd://memory_search`; an explicitly requested tool remains top-level.
- Execution is single-shot and emits no progress updates.

## Inputs

| Field     | Type     | Required | Description                                                                                       |
| --------- | -------- | -------: | ------------------------------------------------------------------------------------------------- |
| `query`   | `string` |      Yes | Question to answer from long-term memory.                                                         |
| `context` | `string` |       No | Extra guidance; on both backends appended to the query under `Additional context:` when non-blank. |

## Behaviour

A non-empty `context` is folded into the query as `<query>\n\nAdditional context:\n<context>` on both paths.

- **memvidkb**: `memvidkbBackend.search({ agentDir, cwd }, query, { signal, limit: 12 })`. The source page is `REFLECT_SOURCE_LIMIT = 12`, deliberately smaller than `recall`'s ceiling: a synthesis reads a handful of the best-matching records, and a wider page costs context without changing the answer. A `message` on the result is logged (`logger.warn("reflect failed", ...)`) and thrown as `Error`; a zero-count result returns the no-information text.
- **mnemopi**: `state.recallResultsScoped(query)` with the same scoping and merge behavior as `recall`, then `state.formatContextScoped(results)`. Throws `Mnemopi backend is not initialised for this session.` when the session holds no backend state.

The historical name survives in internal strings — the `REFLECT_SOURCE_LIMIT` constant, the `"reflect failed"` log tag, and the storage-path guard message — so grep for both words when tracing.

## Outputs

Returns a single-shot tool result with `details = {}`.

- No hits (either backend): `content[0].text = "No relevant information found to reflect on."`
- Hits: `content[0].text = "Based on recalled memories:\n\n<summary>"`, where on memvidkb `<summary>` is numbered attribution bullets `- [N] (<source or id>) <content>` with whitespace collapsed to single spaces, and on mnemopi it is the scoped context block from `formatContextScoped`.

## Errors

- A failed search **throws**; it never degrades to the no-information text — "the service was unreachable" and "nothing matched" must not read alike.
- memvidkb refusals surface as the rendered `knowledge_*` messages from `memvidkbBackend.search`; the prefix table lives in `docs/tools/memory-list.md`.
- mnemopi errors are logged (`logger.warn("reflect failed", ...)`) and rethrown via `toError`; a multi-bank failure may arrive as `AggregateError`.

## Notes

- Shared backend details are in `docs/tools/retain.md`: storage, subagent aliasing, bank scoping.
- `reflect` remains a request-time alias resolving to `memory_search` via `LEGACY_BUILTIN_TOOL_NAME_ALIASES` in `packages/coding-agent/src/tools/builtin-names.ts`; the tool registers only under the canonical name.
- The tool was named `reflect` until the F-17 rename (`9108f6b380`); source, prompts, and fixtures moved with it, and this page is the docs-side of that rename.
