// The preview dialog's per-series flags are worked out once per values object (preview.ts rowFlagsOf): the dialog,
// open while the Data tab loads, rebuilds its rows as each series arrives. Counts passes, not wall-clock.
import { describe, expect, it, vi } from 'vitest';
import * as engine from '@water-management/engine';
import { defaultProjectSettings, type ProjectSettings, type SeriesMeta } from '@water-management/engine';
import type { Daily } from './coverage';

vi.mock('@water-management/engine', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@water-management/engine')>();
	return { ...actual, seriesRowFlags: vi.fn(actual.seriesRowFlags) };
});

const { buildPreviewRows } = await import('./preview');
const rowFlags = vi.mocked(engine.seriesRowFlags);

const rec = (n: number): Daily => ({ startDate: '2020-01-01', values: Array.from({ length: n }, (_, i) => (i % 5 ? i : -1)) });
const meta = (id: string, length: number): SeriesMeta => ({ id, kind: 'rain_catchment_mm', name: id, unit: 'mm', startDate: '2020-01-01', length });

describe('buildPreviewRows while the series arrive one at a time', () => {
	it('flags each series once, not once per arrival (was N(N+1)/2), with the same flags as computing at once', () => {
		const N = 12;
		const list = Array.from({ length: N }, (_, i) => meta(`s${i}`, 30 + i));
		const recs = Object.fromEntries(list.map((s) => [s.id, rec(s.length)]));
		const settings = defaultProjectSettings();
		rowFlags.mockClear();
		let values: Record<string, Daily> = {};
		let rows = buildPreviewRows(list, values, settings);
		for (const s of list) {
			values = { ...values, [s.id]: recs[s.id]! };
			rows = buildPreviewRows(list, values, settings);
		}
		expect(rowFlags).toHaveBeenCalledTimes(N);
		// The negative days are still flagged on every series.
		expect(rows[5]!.series.s0!.flags).toContain('negative');
		expect(rows[5]!.series[`s${N - 1}`]!.flags).toContain('negative');
	});

	it('flags again for a new values object or new data-quality limits', () => {
		const list = [meta('a', 20)];
		const a = rec(20);
		const settings = defaultProjectSettings();
		rowFlags.mockClear();
		buildPreviewRows(list, { a }, settings);
		buildPreviewRows(list, { a }, settings);
		expect(rowFlags).toHaveBeenCalledTimes(1);
		// An edit loads a new object for the series.
		buildPreviewRows(list, { a: { ...a, values: [...a.values] } }, settings);
		expect(rowFlags).toHaveBeenCalledTimes(2);
		// The project's limits changed.
		const changed: ProjectSettings = { ...settings, dataQuality: { ...(settings.dataQuality ?? {}) } };
		buildPreviewRows(list, { a }, changed);
		expect(rowFlags).toHaveBeenCalledTimes(3);
	});
});
