// The Map's data step reads (startData.ts), latest wins (docs/architecture.md
// § Stale responses): they are read again after each change on the tab, and
// a slower earlier read must not set the to-do list back to how it was before
// that change.
import { api } from '#lib/api/index.js';
import { latestCall, type Latest } from '#lib/api/latest.js';
import type { DataFeed, DataInput, DataSeries } from './startData';

/** What the data step reads; one that can't be read is null, so its items stay Checking. */
export interface StartDataRead {
	settings: DataInput['settings'];
	feeds: DataFeed[] | null;
	series: DataSeries[] | null;
	/** Whether an A-pan grid is loaded (startData.ts DataInput.apanGrid): read only while the A-pan row is unset, else null. */
	apanGrid?: boolean | null;
}

/** The A-pan row is unset: only then does the list ask whether an A-pan grid could propose it. Pure. */
export const needsApanGrid = (settings: DataInput['settings']): boolean => !!settings && !settings.apanMm.some((v) => v > 0);

async function read(projectId: string): Promise<StartDataRead> {
	const [st, fd, sr] = await Promise.allSettled([
		api.projects.get(projectId).then((p) => p.settings),
		api.request<{ feeds: DataFeed[] }>('GET', `/projects/${encodeURIComponent(projectId)}/feeds`).then((r) => r.feeds),
		api.series.list(projectId)
	]);
	const settings = st.status === 'fulfilled' ? st.value : null;
	// Which grids Evaporation from the map has (issue #646 item 5): a reference ET grid proposes GR4J's PE, never the A-pan.
	const apanGrid = needsApanGrid(settings)
		? await api.evaporation.get(projectId).then(
				(r) => r.datasets.some((d) => d.kind === 'apan'),
				() => null
			)
		: null;
	return {
		settings,
		feeds: fd.status === 'fulfilled' ? fd.value : null,
		series: sr.status === 'fulfilled' ? sr.value : null,
		apanGrid
	};
}

/** The data step's reads, latest call only (`{ current: false }` once a later read began). */
export function startDataLoader(load: (projectId: string) => Promise<StartDataRead> = read): (projectId: string) => Promise<Latest<StartDataRead>> {
	return latestCall(load);
}
