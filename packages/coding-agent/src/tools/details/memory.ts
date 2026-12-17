/** Memories accepted by retain, and the ids the backend assigned them. */
export interface MemoryRetainDetails {
	count: number;
	/**
	 * The record ids in item order, so a rendered item carries the very handle
	 * `memory_edit` takes back. Absent when the backend answers a write without
	 * ids (the queued hindsight path, and any older recorded result).
	 */
	ids?: string[];
}
