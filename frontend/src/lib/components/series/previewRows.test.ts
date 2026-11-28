// The preview dialog's rows as its series arrive one at a time (preview.ts previewRowsBuilder): the run's derived
// rain columns (prepareRun over the whole record) only when what a run reads changed, and each series' cells once per
// values object, not every row's again on each arrival. Counts calls and reused cells, not wall-clock.
import { describe, expect, it, vi } from 'vitest';
import * as engine from '@water-management/engine';
import { defaultProjectSettings, type ProjectSettings, type SeriesMeta } from '@water-management/engine';
import type { Daily } from './coverage';

vi.mock('@water-management/engine', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@water-management/engine')>();
	return { ...actual, prepareRun: vi.fn(actual.prepareRun) };
});

const { buildPreviewRows, previewRowsBuilder } = await import('./preview');
const { ERA5L_SERIES_KEY } = engine;
const prepareRun = vi.mocked(engine.prepareRun);

const rec = (n: number, start = '2020-01-01'): Daily => ({ startDate: start, values: Array.from({ length: n }, (_, i) => (i % 7 ? i % 13 : -1)) });
const meta = (id: string, kind: SeriesMeta['kind'], length: number, start = '2020-01-01'): SeriesMeta => ({ id, kind, name: id, unit: kind.startsWith('flow_') ? 'm³/s' : 'mm', startDate: start, length });

// A rain record a run reads (the first catchment rain by name, `a0`), CHIRPS, the observed flow (`flow`), and N more catchment rain records it doesn't.
const N = 10;
const list: SeriesMeta[] = [
	meta('a0', 'rain_catchment_mm', 400),
	meta('chirps', 'rain_chirps_mm', 420, '2019-12-20'),
	meta('flow', 'flow_observed_m3s', 380),
	...Array.from({ length: N }, (_, i) => meta(`r${i}`, 'rain_catchment_mm', 300 + i * 10, '2020-02-01'))
];
const recs: Record<string, Daily> = Object.fromEntries(list.map((s) => [s.id, rec(s.length, s.startDate)]));

/** Every row's cells and derived columns, read out as plain data. */
const plain = (rows: ReturnType<typeof buildPreviewRows>) => rows.map((r) => ({ date: r.date, series: r.series, derived: r.derived }));

describe('previewRowsBuilder while the series arrive one at a time', () => {
	it('prepares the run once, not once per arrival, and gives the rows computing at once gives', () => {
		const settings = defaultProjectSettings();
		const build = previewRowsBuilder();
		prepareRun.mockClear();
		let values: Record<string, Daily> = {};
		let rows = build(list, values, settings);
		for (const s of list) {
			values = { ...values, [s.id]: recs[s.id]! };
			rows = build(list, values, settings);
		}
		// When a0, CHIRPS and the flow arrived: the other N records are none a run reads.
		expect(prepareRun).toHaveBeenCalledTimes(3);
		// A fresh build each time (as before) prepared on every arrival after the first rain.
		prepareRun.mockClear();
		let fresh: Record<string, Daily> = {};
		for (const s of list) {
			fresh = { ...fresh, [s.id]: recs[s.id]! };
			buildPreviewRows(list, fresh, settings);
		}
		expect(prepareRun).toHaveBeenCalledTimes(list.length);
		// Same rows, cell for cell.
		expect(plain(rows)).toEqual(plain(buildPreviewRows(list, values, settings)));
		expect(rows.some((r) => r.derived.rainSource === 'catchment')).toBe(true);
		expect(rows.find((r) => r.date === '2020-01-01')!.series.a0!.flags).toContain('negative');
		expect(rows.find((r) => r.date === '2020-01-02')!.series.flow!.m3Day).toBe(86_400);
	});

	it('keeps the cells of the series already there when another arrives, and makes a row’s cells only when it is read', () => {
		const settings = defaultProjectSettings();
		const build = previewRowsBuilder();
		let values: Record<string, Daily> = { a0: recs.a0!, chirps: recs.chirps!, flow: recs.flow! };
		const before = build(list, values, settings);
		const cell = before[100]!.series.a0!;
		const derived = before[100]!.derived;
		for (let i = 0; i < N; i++) {
			values = { ...values, [`r${i}`]: recs[`r${i}`]! };
			const rows = build(list, values, settings);
			// The same cell object and derived cell: nothing about a0, or the day's rain used, was worked out again.
			expect(rows[100]!.series.a0).toBe(cell);
			expect(rows[100]!.derived).toBe(derived);
		}
		// Not read yet: the row's cells are still a getter, not built.
		const rows = build(list, values, settings);
		expect(Object.getOwnPropertyDescriptor(rows[200]!, 'series')!.get).toBeDefined();
		expect(rows[200]!.series.r0).toBeDefined();
		expect(Object.getOwnPropertyDescriptor(rows[200]!, 'series')!.get).toBeUndefined();
	});

	it('works the derived columns out again for settings edited in place, a new record a run reads, or new gap-fill inputs', () => {
		const settings: ProjectSettings = defaultProjectSettings();
		const build = previewRowsBuilder();
		const values = { a0: recs.a0!, chirps: recs.chirps! };
		prepareRun.mockClear();
		build(list, values, settings);
		build(list, values, settings);
		expect(prepareRun).toHaveBeenCalledTimes(1);
		// A $state settings object edited in place: the same object, new content.
		settings.calibrationExclusions = [{ start: '2020-01-10', end: '2020-01-12', reason: 'pump test' }];
		const rows = build(list, values, settings);
		expect(prepareRun).toHaveBeenCalledTimes(2);
		expect(rows.find((r) => r.date === '2020-01-11')!.derived).toMatchObject({ excluded: true, exclusionReason: 'pump test' });
		// An edit loads a new object for the record a run reads.
		const edited = { ...values, a0: rec(400) };
		build(list, edited, settings);
		expect(prepareRun).toHaveBeenCalledTimes(3);
		// New gap-filling product inputs (issue #604 R4-E).
		build(list, edited, settings, { [ERA5L_SERIES_KEY]: rec(400) });
		expect(prepareRun).toHaveBeenCalledTimes(4);
	});
});
