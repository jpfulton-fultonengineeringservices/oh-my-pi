/**
 * Whether a workspace has a usable `.memvidkb` binding — the fact the memory-tool mount
 * decides on.
 *
 * `memory.backend` defaults to `memvidkb` (`../memory-backend/settings.ts`), so a setting
 * check alone is not a mount test: it mounts the five memory verbs in every session,
 * including the ones whose workspace has no `.memvidkb`, no context, and no granted track.
 * Those tools are advertised, described to the model, and then refuse on their first call
 * with `knowledge_invalid_config:`. The backend already treats that state as inert —
 * `start()` loads the same document, logs, and stays out of the way
 * (`./backend:602-611`) — and the `knowledge://` host refuses to advertise the scheme
 * without it (`../internal-urls/memory-protocol.ts:144-148`). The mount was the one place
 * that disagreed, so the model could only discover the difference by trying.
 *
 * The question is asked through the fork's single reader (`loadMemvidkb`), never a second
 * parser, and includes the reader's bearer check: a document whose token env var is unset
 * is not a binding, because a tool that cannot authenticate has nothing to offer. It is
 * answered synchronously because the mount is: `createIf` and the `createTools` plan are
 * sync, and so is every other setting a mount decision reads.
 */

import { loadMemvidkb } from "../internal-urls/knowledge-config";

/**
 * @param cwd - Workspace root the upward `.memvidkb` search starts from, i.e. the session's cwd.
 * @returns True only when a document resolves, validates, and its bearer is set.
 */
export function hasMemvidkbBinding(cwd: string): boolean {
	return "ok" in loadMemvidkb(cwd);
}
