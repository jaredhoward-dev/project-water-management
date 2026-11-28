// "Who can see your figures" on the river card (RiverCard): the people who can read one farm's figures, asked the
// first time the list is opened and kept while that farm is shown. The card is not remounted when the page moves to
// another unit (the unit picker, a pasted link), so the list is keyed by the farm: a new farm drops the last farm's
// list, and an answer still out for the farm left behind never lands on the new one (docs/architecture.md § Stale
// responses).
import type { FarmAccessPerson } from '#lib/api/index.js';
import { latestOnly } from '#lib/api/latest.js';

export class FarmAccessList {
	/** The farm's people, once loaded; null before (or after a failure). */
	people = $state<FarmAccessPerson[] | null>(null);
	/** The last ask for the farm shown failed: the card shows the roles-only list. */
	failed = $state(false);
	#key = '';
	readonly #latest = latestOnly();
	readonly #fetch: (projectId: string, nodeId: string) => Promise<FarmAccessPerson[]>;

	constructor(fetch: (projectId: string, nodeId: string) => Promise<FarmAccessPerson[]>) {
		this.#fetch = fetch;
	}

	/** The card now shows this farm: another farm's list (and any answer still out for it) is dropped. */
	show(projectId: string, nodeId: string): void {
		const key = `${projectId}|${nodeId}`;
		if (key === this.#key) return;
		this.#key = key;
		this.#latest.begin();
		this.people = null;
		this.failed = false;
	}

	/** Load the shown farm's list unless it is already here; only the latest ask for the farm shown lands. */
	async load(projectId: string, nodeId: string): Promise<void> {
		this.show(projectId, nodeId);
		if (this.people) return;
		this.failed = false;
		const current = this.#latest.begin();
		try {
			const people = await this.#fetch(projectId, nodeId);
			if (current()) this.people = people;
		} catch {
			if (current()) this.failed = true;
		}
	}
}
