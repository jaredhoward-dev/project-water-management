// The run pages' Run menu and their #anchor links that also pick a run (Outputs, EWR, Dams,
// Allocations, Calibration).
//
// settleSelect: a <select> whose bound value didn't change keeps whatever the person picked.
// When the navigation the pick starts is stopped (the leave guard's Stay over unsaved work or a
// field holding text it can't take), the page still shows the run before, so the menu has to be
// put back on it, or it names a run the page isn't showing.
//
// runLanding: a page that lands on its #anchor once the run's record is in landed only for the
// first run it showed, so a link that picks another run and names a section (`?run=r2#out-licence`)
// arrived while the run before was still on screen and never landed on the new run's section.
// It lands once per run shown, after the picked run's record is in (as Runs & results' landOnceShown).

/** Put `select` back on the value `current` gives once `nav` settles, if the pick didn't take. */
export function settleSelect(select: { value: string }, nav: PromiseLike<unknown> | void, current: () => string | null | undefined): Promise<void> {
	const settle = () => {
		const want = current();
		if (want != null && select.value !== want) select.value = want;
	};
	return Promise.resolve(nav).then(settle, settle);
}

export interface RunLanding {
	/** The run picked is on screen: land on `hash` (decoded, '' for none) if this run hasn't been landed on yet. */
	shown(runId: string, hash: string): void;
	/** End the landing under way (the page goes). */
	stop(): void;
}

/** One landing per run shown; `land` starts one (it ignores an id that isn't the page's) and returns its release. */
export function runLanding(land: (hash: string) => () => void): RunLanding {
	let landedFor: string | null = null;
	let release = () => {};
	return {
		shown(runId, hash) {
			if (runId === landedFor) return;
			landedFor = runId;
			release();
			release = hash ? land(hash) : () => {};
		},
		stop() {
			release();
			release = () => {};
		}
	};
}
