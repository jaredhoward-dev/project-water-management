import { defaultProjectSettings, fromEpochDay, SERIES_KINDS, stationSeriesKey, toEpochDay, type ModelInput, type NetworkNode, type ProjectSettings, type SeriesMeta } from '@water-management/engine';
import { describe, expect, it } from 'vitest';
import type { Daily } from './coverage';
import { helpFor } from '#lib/help/content.js';
import { areaRainLines, type AreaRainLines, type UnitChainLines } from './derivedRain';
import {
	areaCell,
	areaColumnCell,
	areaColumnId,
	areaViewColumns,
	buildAreaColumns,
	chirpsLevelText,
	buildPreviewColumns,
	buildPreviewRows,
	columnsForView,
	filterPreviewRows,
	headerUnit,
	m3DayColumnId,
	parseValueComparison,
	PREVIEW_DATE_HELP_KEY,
	previewViews,
	resolveView,
	seriesColumnId,
	shownSeriesIds,
	type PreviewRow
} from './preview';

const meta = (over: Partial<SeriesMeta>): SeriesMeta => ({
	...(over.siteNodeId ? { siteNodeId: over.siteNodeId } : {}),
	id: over.id ?? 'id',
	kind: over.kind ?? 'rain_catchment_mm',
	name: over.name ?? '',
	unit: over.unit ?? 'mm',
	startDate: over.startDate ?? '2020-01-01',
	length: over.length ?? 1
});

describe('buildPreviewColumns', () => {
	const list: SeriesMeta[] = [
		meta({ id: 'a', kind: 'rain_catchment_mm', unit: 'mm' }),
		meta({ id: 'b', kind: 'flow_observed_m3s', name: 'Gauge W7', unit: 'm³/s' })
	];

	it('has one column per series, in the same order, before the derived columns', () => {
		const cols = buildPreviewColumns(list);
		expect(cols[0]).toMatchObject({ id: seriesColumnId('a'), label: 'Rainfall — catchment', unit: 'mm', group: 'series', seriesId: 'a' });
		expect(cols[1]).toMatchObject({ id: seriesColumnId('b'), label: 'Flow — observed gauge · Gauge W7', unit: 'm³/s', group: 'series', seriesId: 'b' });
	});

	it('adds a m³/day column for each flow series, none for rain', () => {
		const cols = buildPreviewColumns(list);
		const ids = cols.map((c) => c.id);
		expect(ids).toContain(m3DayColumnId('b'));
		expect(ids).not.toContain(m3DayColumnId('a'));
	});

	it('adds "Rain used" only when a rain series exists, and CHIRPS columns only when a CHIRPS series exists', () => {
		expect(buildPreviewColumns([meta({ id: 'a', kind: 'flow_observed_m3s' })]).map((c) => c.id)).not.toContain('rainUsed');
		expect(buildPreviewColumns([meta({ id: 'a', kind: 'rain_catchment_mm' })]).map((c) => c.id)).toEqual(expect.arrayContaining(['rainUsed']));
		expect(buildPreviewColumns([meta({ id: 'a', kind: 'rain_catchment_mm' })]).map((c) => c.id)).not.toContain('chirpsFactor');
		const withChirps = buildPreviewColumns([meta({ id: 'a', kind: 'rain_chirps_mm' })]).map((c) => c.id);
		expect(withChirps).toEqual(expect.arrayContaining(['chirpsFactor', 'chirpsCorrected']));
	});

	it('always includes the "excluded from calibration" column, even with no series', () => {
		expect(buildPreviewColumns([]).map((c) => c.id)).toEqual(['excluded']);
	});

	it('shows each header unit once: not again after a label that already ends with it', () => {
		const cols = buildPreviewColumns(list);
		const byId = (id: string) => cols.find((c) => c.id === id)!;
		expect(headerUnit(byId(seriesColumnId('b')))).toBe('m³/s');
		expect(byId(m3DayColumnId('b')).label).toBe('Flow — observed gauge · Gauge W7 (m³/day)');
		expect(headerUnit(byId(m3DayColumnId('b')))).toBeNull();
		expect(headerUnit(byId('rainUsed'))).toBe('mm');
		expect(headerUnit(byId('excluded'))).toBeNull();
	});

	it('gives every column, for every series kind, a help key that resolves: series.<kind> for raw series, its own preview.* entry for each derived column', () => {
		const all = SERIES_KINDS.map((kind, i) => meta({ id: `s${i}`, kind }));
		const cols = buildPreviewColumns(all);
		for (const c of cols) expect(helpFor(c.helpKey), `${c.id} → ${c.helpKey}`).toBeDefined();
		for (const c of cols.filter((c) => c.group === 'series')) expect(c.helpKey).toBe(`series.${all.find((s) => s.id === c.seriesId)!.kind}`);
		expect(helpFor(PREVIEW_DATE_HELP_KEY)).toBeDefined();
		// Each derived column explains itself, not a neighbour's (or a raw series') text.
		const derived = [PREVIEW_DATE_HELP_KEY, ...new Set(cols.filter((c) => c.group === 'derived').map((c) => c.helpKey))];
		expect(derived).toEqual(['preview.date', 'preview.flowM3Day', 'preview.rainUsed', 'preview.chirpsFactor', 'preview.chirpsCorrected', 'preview.excluded']);
		expect(new Set(derived.map((k) => helpFor(k)!.id)).size).toBe(derived.length);
	});
});

describe('buildPreviewRows: joining series with different periods', () => {
	// A: 2020-01-01..05 (rain). B: 2020-01-04..07 (flow) — a 2-day overlap, each
	// with 2 days the other doesn't cover, so the union runs 01-01..01-07.
	const a = meta({ id: 'a', kind: 'rain_catchment_mm', unit: 'mm', startDate: '2020-01-01', length: 5 });
	const b = meta({ id: 'b', kind: 'flow_observed_m3s', unit: 'm³/s', startDate: '2020-01-04', length: 4 });
	const valuesById: Record<string, Daily> = {
		a: { startDate: '2020-01-01', values: [1, -2, 3, 4, 5] },
		b: { startDate: '2020-01-04', values: [0.5, 0.6, null, 0.8] }
	};
	const settings = defaultProjectSettings();
	const rows = buildPreviewRows([a, b], valuesById, settings);

	it('spans the union of every series with loaded values', () => {
		expect(rows.map((r) => r.date)).toEqual(['2020-01-01', '2020-01-02', '2020-01-03', '2020-01-04', '2020-01-05', '2020-01-06', '2020-01-07']);
	});

	it('a series column is null (and flagged missing, same as an in-period gap) outside that series’ own period', () => {
		expect(rows[0]!.series.b).toEqual({ value: null, flags: ['missing'], m3Day: null });
		expect(rows[6]!.series.a).toEqual({ value: null, flags: ['missing'], m3Day: null });
	});

	it('carries each series’ own value and quality flags into its column', () => {
		expect(rows[1]!.series.a).toMatchObject({ value: -2, flags: ['negative'] }); // 2020-01-02
		expect(rows[5]!.series.b).toMatchObject({ value: null, flags: ['missing'] }); // 2020-01-06, b[null]
	});

	it('flags flat stretches by the project’s data-quality limits (engine 1.20.0), not only the defaults', () => {
		const flat = { c: { startDate: '2020-01-01', values: [1, 3, 3, 3, 3, 2] } };
		const c = meta({ id: 'c', kind: 'rain_catchment_mm' });
		const flags = (s: ProjectSettings) => buildPreviewRows([c], flat, s).map((r) => r.series.c!.flags.includes('flatline'));
		expect(flags(settings)).toEqual([false, false, false, false, false, false]); // 4 days: under the default 5
		const three = { ...settings, dataQuality: { ...settings.dataQuality, flatlineRainDays: 3 } };
		expect(flags(three)).toEqual([false, true, true, true, true, false]);
	});

	it('adds a m³/day figure for a flow series’ value, and none for rain', () => {
		expect(rows[3]!.series.b!.m3Day).toBeCloseTo(0.5 * 86_400, 6); // 2020-01-04
		expect(rows[0]!.series.a!.m3Day).toBeNull();
	});
});

describe('buildPreviewRows: a rain-source period’s series is the rain (engine ≥ 1.69.0)', () => {
	const alt = meta({ id: 'alt', kind: 'rain_catchment_alt_mm', startDate: '2020-01-01', length: 3 });
	const valuesById: Record<string, Daily> = { alt: { startDate: '2020-01-01', values: [4, 6, 2] } };
	const period = { start: '2020-01-01', end: '2020-01-03', series: 'rain_catchment_alt_mm' as const, factors: Array(12).fill(1), provenance: { source: 'invented', fittedFrom: '2019-01-01', fittedTo: '2019-12-31', method: 'invented' }, reason: 'invented' };

	it('fills "Rain used" from the period’s series when it is the only rain', () => {
		const rows = buildPreviewRows([alt], valuesById, { ...defaultProjectSettings(), rainSource: [period] } as never);
		expect(rows.map((r) => r.derived?.rainUsedMm)).toEqual([4, 6, 2]);
	});

	it('leaves it empty when no period uses the series (positive control)', () => {
		const rows = buildPreviewRows([alt], valuesById, defaultProjectSettings());
		expect(rows.map((r) => r.derived?.rainUsedMm ?? null)).toEqual([null, null, null]);
	});
});

describe('buildPreviewRows: rain gap-fill source, via the engine’s own prepareRun', () => {
	// catchment covers 01-01..03 with a gap on 01-02; chirps covers 01-01..04;
	// forecast only covers 01-04..05 — so day 5 falls back all the way to forecast.
	const catchment = meta({ id: 'cat', kind: 'rain_catchment_mm', startDate: '2020-01-01', length: 3 });
	const chirps = meta({ id: 'chi', kind: 'rain_chirps_mm', startDate: '2020-01-01', length: 4 });
	const forecast = meta({ id: 'fc', kind: 'rain_forecast_mm', startDate: '2020-01-04', length: 2 });
	const valuesById: Record<string, Daily> = {
		cat: { startDate: '2020-01-01', values: [5, null, 3] },
		chi: { startDate: '2020-01-01', values: [1, 1, 1, 1] },
		fc: { startDate: '2020-01-04', values: [9, 9] }
	};
	const settings = defaultProjectSettings();
	const rows = buildPreviewRows([catchment, chirps, forecast], valuesById, settings);
	const byDate = new Map(rows.map((r) => [r.date, r]));

	it('picks catchment first when it has a reading', () => {
		expect(byDate.get('2020-01-01')!.derived).toMatchObject({ rainSource: 'catchment', rainUsedMm: 5 });
		expect(byDate.get('2020-01-03')!.derived).toMatchObject({ rainSource: 'catchment', rainUsedMm: 3 });
	});

	it('falls back to CHIRPS when catchment is blank that day', () => {
		expect(byDate.get('2020-01-02')!.derived).toMatchObject({ rainSource: 'chirps', rainUsedMm: 1 });
		expect(byDate.get('2020-01-04')!.derived).toMatchObject({ rainSource: 'chirps', rainUsedMm: 1 });
	});

	it('falls back to forecast when neither catchment nor CHIRPS has a reading', () => {
		expect(byDate.get('2020-01-05')!.derived).toMatchObject({ rainSource: 'forecast', rainUsedMm: 9 });
	});

	it('is null (outside the model’s run window) before/after every rain series, not "none"', () => {
		// The run window here is exactly the rain series' own span (01-01..05); nothing lies outside it.
		expect(rows).toHaveLength(5);
	});

	it('is null when a settings window (simulationEnd) cuts the run short of a series’ own data', () => {
		const cut: ProjectSettings = { ...settings, simulationStart: '2020-01-01', simulationEnd: '2020-01-03' };
		const cutRows = buildPreviewRows([catchment, chirps, forecast], valuesById, cut);
		const cutByDate = new Map(cutRows.map((r) => [r.date, r]));
		expect(cutByDate.get('2020-01-04')!.derived.rainSource).toBeNull();
		expect(cutByDate.get('2020-01-04')!.derived.rainUsedMm).toBeNull();
		// Still within the window: unaffected.
		expect(cutByDate.get('2020-01-01')!.derived.rainSource).toBe('catchment');
	});
});

describe('buildPreviewRows: of two series of a kind, the one a run reads (issue #523)', () => {
	it('uses the first by the name’s bytes, as the backend’s COLLATE "C", not localeCompare', () => {
		// localeCompare puts "average gauge" first; byte order (and so every run) puts "RAIN-B logger" first.
		const gauge = meta({ id: 'g', kind: 'rain_catchment_mm', name: 'average gauge', startDate: '2020-01-01', length: 1 });
		const logger = meta({ id: 'l', kind: 'rain_catchment_mm', name: 'RAIN-B logger', startDate: '2020-01-01', length: 1 });
		const valuesById: Record<string, Daily> = { g: { startDate: '2020-01-01', values: [5] }, l: { startDate: '2020-01-01', values: [8] } };
		const rows = buildPreviewRows([gauge, logger], valuesById, defaultProjectSettings());
		expect(rows[0]!.derived).toMatchObject({ rainSource: 'catchment', rainUsedMm: 8 });
	});
});

describe('buildPreviewRows: CHIRPS bias correction, via the engine’s own rain.ts', () => {
	// 100 days, one calendar month each of Jan–Apr: not enough days in any one
	// month to fit that month's own factor, but enough pooled (>= 90 days, >=
	// 50mm CHIRPS) to fit the pooled factor catchment/chirps = 10/5 = 2. One day
	// (index 50) has no catchment reading, so CHIRPS fills in there.
	const days = 100;
	const FALLBACK_INDEX = 50;
	const catchmentValues = Array.from({ length: days }, (_, i) => (i === FALLBACK_INDEX ? null : 10));
	const chirpsValues = Array.from({ length: days }, () => 5);
	const catchment = meta({ id: 'cat', kind: 'rain_catchment_mm', startDate: '2020-01-01', length: days });
	const chirps = meta({ id: 'chi', kind: 'rain_chirps_mm', startDate: '2020-01-01', length: days });
	const valuesById: Record<string, Daily> = {
		cat: { startDate: '2020-01-01', values: catchmentValues },
		chi: { startDate: '2020-01-01', values: chirpsValues }
	};
	const settings = defaultProjectSettings(); // chirpsBiasCorrection: 'monthly'
	const rows = buildPreviewRows([catchment, chirps], valuesById, settings);

	it('bias-corrects CHIRPS only on the fallback day, by the pooled factor', () => {
		expect(rows[FALLBACK_INDEX]!.derived).toMatchObject({ rainSource: 'chirps', chirpsFactor: 2, chirpsCorrectedMm: 10 });
	});

	it('leaves CHIRPS at its raw value on a day it is not the fallback (catchment already has a reading)', () => {
		expect(rows[0]!.derived).toMatchObject({ rainSource: 'catchment', rainUsedMm: 10, chirpsCorrectedMm: 5 });
	});

	it('shows the month’s factor on every day, not only the fallback day (context, not just when applied)', () => {
		expect(rows[0]!.derived.chirpsFactor).toBe(2);
	});

	it('mode "none" leaves CHIRPS raw even on the fallback day (respects settings.chirpsBiasCorrection)', () => {
		const off: ProjectSettings = { ...settings, chirpsBiasCorrection: 'none' };
		const offRows = buildPreviewRows([catchment, chirps], valuesById, off);
		expect(offRows[FALLBACK_INDEX]!.derived.chirpsCorrectedMm).toBe(5);
	});
});

describe('buildPreviewRows: excluded from calibration', () => {
	const a = meta({ id: 'a', kind: 'flow_observed_m3s', startDate: '2020-01-01', length: 5 });
	const valuesById: Record<string, Daily> = { a: { startDate: '2020-01-01', values: [1, 1, 1, 1, 1] } };
	const settings: ProjectSettings = {
		...defaultProjectSettings(),
		calibrationExclusions: [{ start: '2020-01-02', end: '2020-01-03', reason: 'logger fault' }]
	};
	const rows = buildPreviewRows([a], valuesById, settings);
	const byDate = new Map(rows.map((r) => [r.date, r]));

	it('flags only the days inside an exclusion range, with its reason', () => {
		expect(byDate.get('2020-01-01')!.derived).toMatchObject({ excluded: false, exclusionReason: null });
		expect(byDate.get('2020-01-02')!.derived).toMatchObject({ excluded: true, exclusionReason: 'logger fault' });
		expect(byDate.get('2020-01-03')!.derived).toMatchObject({ excluded: true, exclusionReason: 'logger fault' });
		expect(byDate.get('2020-01-04')!.derived).toMatchObject({ excluded: false, exclusionReason: null });
	});
});

describe('parseValueComparison', () => {
	it('parses each supported operator', () => {
		expect(parseValueComparison('> 20')!(21)).toBe(true);
		expect(parseValueComparison('> 20')!(20)).toBe(false);
		expect(parseValueComparison('>=20')!(20)).toBe(true);
		expect(parseValueComparison('< 5')!(4)).toBe(true);
		expect(parseValueComparison('<=5')!(5)).toBe(true);
		expect(parseValueComparison('= 0')!(0)).toBe(true);
		expect(parseValueComparison('==0')!(0)).toBe(true);
		expect(parseValueComparison('=0')!(1)).toBe(false);
	});

	it('accepts a negative or decimal operand', () => {
		expect(parseValueComparison('< -0.5')!(-1)).toBe(true);
		expect(parseValueComparison('>1.5')!(1.6)).toBe(true);
	});

	it('returns null for anything that is not a comparison', () => {
		expect(parseValueComparison('2015')).toBeNull();
		expect(parseValueComparison('2015-03')).toBeNull();
		expect(parseValueComparison('')).toBeNull();
		expect(parseValueComparison('> abc')).toBeNull();
	});
});

describe('filterPreviewRows', () => {
	const row = (date: string, av: number | null, af: PreviewRow['series']['a']['flags'], bv: number | null, bf: PreviewRow['series']['a']['flags']): PreviewRow => ({
		date,
		series: {
			a: { value: av, flags: af, m3Day: null },
			b: { value: bv, flags: bf, m3Day: null }
		},
		derived: { rainUsedMm: null, rainSource: null, chirpsFactor: null, chirpsCorrectedMm: null, excluded: false, exclusionReason: null }
	});
	const rows: PreviewRow[] = [
		row('2015-03-14', 20, [], 1, []),
		row('2015-03-15', null, ['missing'], 1, []),
		row('2015-04-01', -1, ['negative'], null, ['missing']),
		row('2016-01-01', 20, [], 2, [])
	];

	it('with no query and no toggles, returns every row unchanged', () => {
		expect(filterPreviewRows(rows, { query: '', missingOnly: false, flaggedOnly: false, visibleSeriesIds: ['a', 'b'] })).toEqual(rows);
	});

	it('matches a year, year-month or full date prefix, regardless of which series are visible', () => {
		expect(filterPreviewRows(rows, { query: '2015', missingOnly: false, flaggedOnly: false, visibleSeriesIds: ['a'] }).map((r) => r.date)).toEqual([
			'2015-03-14',
			'2015-03-15',
			'2015-04-01'
		]);
		expect(filterPreviewRows(rows, { query: '2015-03', missingOnly: false, flaggedOnly: false, visibleSeriesIds: [] }).map((r) => r.date)).toEqual([
			'2015-03-14',
			'2015-03-15'
		]);
	});

	it('finds days as the table shows them, day first: a month or a whole day', () => {
		const dates = (query: string) => filterPreviewRows(rows, { query, missingOnly: false, flaggedOnly: false, visibleSeriesIds: ['a'] }).map((r) => r.date);
		expect(dates('Mar 2015')).toEqual(['2015-03-14', '2015-03-15']);
		expect(dates('03/2015')).toEqual(['2015-03-14', '2015-03-15']);
		expect(dates('14 Mar 2015')).toEqual(['2015-03-14']);
		expect(dates('1/4/2015')).toEqual(['2015-04-01']);
	});

	it('Missing only looks only at the visible series’ columns', () => {
		// Only 'a' visible: row 2015-04-01 (a=-1, not missing) is excluded even though b is missing there.
		expect(filterPreviewRows(rows, { query: '', missingOnly: true, flaggedOnly: false, visibleSeriesIds: ['a'] }).map((r) => r.date)).toEqual(['2015-03-15']);
		// Both visible: both missing-in-any-visible-series rows show.
		expect(filterPreviewRows(rows, { query: '', missingOnly: true, flaggedOnly: false, visibleSeriesIds: ['a', 'b'] }).map((r) => r.date)).toEqual([
			'2015-03-15',
			'2015-04-01'
		]);
	});

	it('Flagged only looks only at the visible series’ columns', () => {
		expect(filterPreviewRows(rows, { query: '', missingOnly: false, flaggedOnly: true, visibleSeriesIds: ['b'] }).map((r) => r.date)).toEqual(['2015-04-01']);
	});

	it('a value comparison tests the visible series only, skipping a missing value', () => {
		expect(filterPreviewRows(rows, { query: '> 0', missingOnly: false, flaggedOnly: false, visibleSeriesIds: ['a'] }).map((r) => r.date)).toEqual([
			'2015-03-14',
			'2016-01-01'
		]);
		expect(filterPreviewRows(rows, { query: '= 2', missingOnly: false, flaggedOnly: false, visibleSeriesIds: ['b'] }).map((r) => r.date)).toEqual(['2016-01-01']);
	});

	it('returns an empty array when nothing matches', () => {
		expect(filterPreviewRows(rows, { query: '2099', missingOnly: false, flaggedOnly: false, visibleSeriesIds: ['a', 'b'] })).toEqual([]);
		expect(filterPreviewRows(rows, { query: '', missingOnly: false, flaggedOnly: false, visibleSeriesIds: [] }).length).toBe(rows.length);
		expect(filterPreviewRows(rows, { query: '> 1000', missingOnly: false, flaggedOnly: false, visibleSeriesIds: ['a', 'b'] })).toEqual([]);
	});
});

describe('each area’s derived rain (issue #553)', () => {
	const lines = (over: Partial<AreaRainLines> = {}): AreaRainLines =>
		({
			startDate: '2020-01-01',
			rainUsed: [4, 0, 2.5],
			source: ['station', 'none', 'chirps'],
			stationRaw: [3, null, null],
			stationScaled: [4, null, null],
			chirpsRaw: [1, 0, 2],
			chirpsCorrected: [1.25, 0, 2.5],
			factors: null,
			refused: null,
			correctAgainst: 'st',
			forcing: {} as AreaRainLines['forcing'],
			warnings: [],
			...over
		}) as AreaRainLines;

	it('has the Full CSV’s columns per area, in its order and words, each its own help key and marked derived', () => {
		const cols = buildAreaColumns([
			{ nodeId: null, name: 'ignored', lines: lines() },
			{ nodeId: 'u1', name: 'Upper unit', lines: lines({ chirpsCorrected: null }) },
			{ nodeId: 'u2', name: 'Lower unit', lines: null, error: 'unavailable' }
		]);
		expect(cols.map((c) => c.label)).toEqual([
			'Average catchment rainfall: station × ratio',
			'Average catchment rainfall: CHIRPS corrected',
			'Average catchment rainfall: rain used',
			'Average catchment rainfall: rain used from',
			// No CHIRPS of its own: no corrected column.
			'Upper unit: station × ratio',
			'Upper unit: rain used',
			'Upper unit: rain used from'
		]);
		expect(cols.every((c) => c.group === 'area')).toBe(true);
		expect(cols[0]).toMatchObject({ id: areaColumnId(null, 'stationScaled'), unit: 'mm', area: { nodeId: null, line: 'stationScaled' } });
		expect(cols[3]).toMatchObject({ id: 'area:catchment:source', unit: '' });
		expect(cols[4]!.id).toBe('area:u1:stationScaled');
		for (const c of cols) expect(helpFor(c.helpKey), c.helpKey).toBeTruthy();
	});

	it('reads a day’s value by date, the source in words, blank outside the run window', () => {
		const l = lines();
		expect(areaCell(l, 'rainUsed', '2020-01-01')).toBe(4);
		expect(areaCell(l, 'stationScaled', '2020-01-02')).toBeNull();
		expect(areaCell(l, 'chirpsCorrected', '2020-01-03')).toBe(2.5);
		expect(areaCell(l, 'source', '2020-01-02')).toBe('no source (dry)');
		// A patch day names its station and place (issue #612); without the label, the plain words.
		const p = lines({ source: ['station', 'patch', 'patch'], patchFrom: [null, 'patch 1: Ridge', null] });
		expect(areaCell(p, 'source', '2020-01-02')).toBe('patch 1: Ridge');
		expect(areaCell(p, 'source', '2020-01-03')).toBe('patch station');
		expect(areaCell(l, 'source', '2020-01-03')).toBe('corrected CHIRPS');
		expect(areaCell(l, 'rainUsed', '2019-12-31')).toBeNull();
		expect(areaCell(l, 'rainUsed', '2020-01-04')).toBeNull();
		expect(areaCell(lines({ chirpsCorrected: null }), 'chirpsCorrected', '2020-01-01')).toBeNull();
	});
});

describe('the View select’s views and their columns (issue #613)', () => {
	const unit = (id: string, name: string, kind = 'farm'): NetworkNode => ({ id, name, kind, areaKm2: 10 }) as unknown as NetworkNode;
	const nodes = [unit('g', 'Outflow gauge', 'gauge'), unit('u1', 'Upper unit'), unit('u2', 'Lower unit')];
	const list = [
		meta({ id: 'berg', kind: 'rain_catchment_mm', name: 'Bergwater' }),
		meta({ id: 'kloof', kind: 'rain_catchment_mm', name: 'Kloof' }),
		meta({ id: 'chc', kind: 'rain_chirps_mm', name: 'CHIRPS catchment' }),
		meta({ id: 'chu1', kind: 'rain_chirps_mm', name: 'CHIRPS Upper', siteNodeId: 'u1' }),
		meta({ id: 'gu1', kind: 'flow_observed_m3s', name: 'Upper weir', unit: 'm³/s', siteNodeId: 'u1' }),
		meta({ id: 'weir', kind: 'flow_observed_m3s', name: 'Outlet weir', unit: 'm³/s' })
	];
	const lines = (over: Partial<AreaRainLines> = {}): AreaRainLines =>
		({
			startDate: '2020-01-01',
			rainUsed: [4, 0],
			source: ['station', 'chirps'],
			stationRaw: [3.45, null],
			stationScaled: [4, null],
			chirpsRaw: [1, 0],
			chirpsCorrected: [1.25, 0],
			factors: Array.from({ length: 12 }, () => 1.25),
			refused: null,
			correctAgainst: 'berg',
			forcing: { stationId: 'berg', stationName: 'Bergwater', ratio: 863.1 / 745 } as AreaRainLines['forcing'],
			warnings: [],
			...over
		}) as AreaRainLines;
	const areas = [
		{ nodeId: null, name: 'Average catchment rainfall', lines: lines() },
		{ nodeId: 'u1', name: 'Upper unit', lines: lines() }
	];
	const all = [...buildPreviewColumns(list), ...buildAreaColumns(areas)];
	const ctx = { list, areas };
	const settings = { ...defaultProjectSettings(), rainStations: { catchment: { stationId: 'berg' } } } as ProjectSettings;

	it('lists All, each land unit in the model’s order, then the groups; the catchment only when it has a station', () => {
		expect(previewViews(nodes, settings, list).map((v) => [v.id, v.label, v.kind])).toEqual([
			['all', 'All', 'all'],
			['unit:u1', 'Upper unit', 'unit'],
			['unit:u2', 'Lower unit', 'unit'],
			['stations', 'All rainfall stations', 'group'],
			['catchment', 'Average catchment rainfall', 'group'],
			['flow', 'All flow', 'group']
		]);
		// No station assigned to the catchment, no station or flow stored: those groups aren't offered.
		expect(previewViews(nodes, defaultProjectSettings(), [list[2]!]).map((v) => v.id)).toEqual(['all', 'unit:u1', 'unit:u2']);
	});

	it('reads a view it doesn’t offer (a deleted unit, a stale link) as All', () => {
		const views = previewViews(nodes, settings, list);
		expect(resolveView(views, 'unit:u2')).toBe('unit:u2');
		expect(resolveView(views, 'unit:gone')).toBe('all');
		expect(resolveView(views, 'unit:g')).toBe('all'); // a gauge isn't a land unit
		expect(resolveView(views, null)).toBe('all');
	});

	it('All is today’s table: every column, in order, without the raw lines', () => {
		expect(columnsForView('all', all, ctx)).toEqual(all);
		expect(all.some((c) => c.area?.line === 'stationRaw' || c.area?.line === 'chirpsRaw')).toBe(false);
	});

	it('a unit: station raw and adjusted, CHIRPS raw and bias-corrected, rain used and its source, then the other series stored at it', () => {
		const cols = columnsForView('unit:u1', all, ctx);
		expect(cols.map((c) => c.label)).toEqual([
			'Bergwater raw',
			'Bergwater adjusted to Upper unit (× 1.159)',
			'Upper unit CHIRPS raw',
			'Upper unit CHIRPS bias-corrected (f(m) against Bergwater)',
			'Upper unit rain used',
			'Upper unit rain used from',
			// The CHIRPS series is its raw line already; the gauge stored at it follows, with its m³/day.
			'Flow — observed gauge · Upper weir',
			'Flow — observed gauge · Upper weir (m³/day)'
		]);
		expect(cols.slice(0, 6).map((c) => c.id)).toEqual(['stationRaw', 'stationScaled', 'chirpsRaw', 'chirpsCorrected', 'rainUsed', 'source'].map((l) => `area:u1:${l}`));
		for (const c of cols) expect(helpFor(c.helpKey), c.helpKey).toBeTruthy();
	});

	it('a unit corrected against another station names it; one without CHIRPS has no CHIRPS lines', () => {
		const other = { nodeId: 'u1', name: 'Upper unit', lines: lines({ correctAgainst: 'kloof', chirpsRaw: null, chirpsCorrected: null }) };
		expect(areaViewColumns(other, (id) => (id === 'kloof' ? 'Kloof' : null)).map((c) => c.area!.line)).toEqual(['stationRaw', 'stationScaled', 'rainUsed', 'source']);
		const refused = { nodeId: 'u1', name: 'Upper unit', lines: lines({ correctAgainst: 'kloof', chirpsCorrected: null }) };
		expect(areaViewColumns(refused, (id) => (id === 'kloof' ? 'Kloof' : null)).map((c) => c.label)).toEqual([
			'Bergwater raw',
			'Bergwater adjusted to Upper unit (× 1.159)',
			'Upper unit CHIRPS raw',
			'Upper unit rain used',
			'Upper unit rain used from'
		]);
		const kloof = { nodeId: 'u1', name: 'Upper unit', lines: lines({ correctAgainst: 'kloof' }) };
		expect(areaViewColumns(kloof, (id) => (id === 'kloof' ? 'Kloof' : null))[3]!.label).toBe('Upper unit CHIRPS bias-corrected (f(m) against Kloof)');
	});

	it('a unit without lines (no station, or they failed) shows only the series stored at it, its CHIRPS included', () => {
		expect(columnsForView('unit:u2', all, ctx)).toEqual([]);
		const failed = { list, areas: [{ nodeId: 'u1', name: 'Upper unit', lines: null, error: 'unavailable' }] };
		expect(columnsForView('unit:u1', all, failed).map((c) => c.id)).toEqual([seriesColumnId('chu1'), seriesColumnId('gu1'), m3DayColumnId('gu1')]);
	});

	it('the groups: the stations; the average catchment rainfall’s lines and the catchment’s own rain; every flow record with its m³/day and the exclusions', () => {
		expect(columnsForView('stations', all, ctx).map((c) => c.id)).toEqual([seriesColumnId('berg'), seriesColumnId('kloof')]);
		expect(columnsForView('catchment', all, ctx).map((c) => c.label)).toEqual([
			'Bergwater raw',
			'Bergwater adjusted to the catchment (× 1.159)',
			'Catchment CHIRPS raw',
			'Catchment CHIRPS bias-corrected (f(m) against Bergwater)',
			'Catchment rain used',
			'Catchment rain used from'
		]);
		expect(columnsForView('flow', all, ctx).map((c) => c.id)).toEqual([seriesColumnId('gu1'), m3DayColumnId('gu1'), seriesColumnId('weir'), m3DayColumnId('weir'), 'excluded']);
	});

	it('reads the raw lines by date; the toggles look only at the series a view shows', () => {
		const l = lines();
		expect(areaCell(l, 'stationRaw', '2020-01-01')).toBe(3.45);
		expect(areaCell(l, 'chirpsRaw', '2020-01-02')).toBe(0);
		expect(areaCell(lines({ chirpsRaw: null }), 'chirpsRaw', '2020-01-01')).toBeNull();

		// The raw lines read their stored series (the station, the CHIRPS a run reads), so the toggles and the search
		// work on them; the column checkboxes hide columns inside the view, and the toggles read only what's left.
		const unitCols = columnsForView('unit:u1', all, ctx);
		expect(unitCols.filter((c) => c.area && c.seriesId).map((c) => [c.area!.line, c.seriesId])).toEqual([
			['stationRaw', 'berg'],
			['chirpsRaw', 'chu1']
		]);
		expect(shownSeriesIds(unitCols)).toEqual(['berg', 'chu1', 'gu1']);
		const visibleSeriesIds = shownSeriesIds(unitCols.filter((c) => c.id !== seriesColumnId('gu1')));
		expect(visibleSeriesIds).toEqual(['berg', 'chu1']);
		const cell = (value: number | null) => ({ value, flags: value === null ? (['missing'] as const) : [], m3Day: null }) as PreviewRow['series'][string];
		const rows: PreviewRow[] = [
			{ date: '2020-01-01', series: { berg: cell(3), chu1: cell(1), gu1: cell(null), weir: cell(1) }, derived: {} as PreviewRow['derived'] },
			{ date: '2020-01-02', series: { berg: cell(null), chu1: cell(24), gu1: cell(1), weir: cell(1) }, derived: {} as PreviewRow['derived'] }
		];
		expect(filterPreviewRows(rows, { query: '', missingOnly: true, flaggedOnly: false, visibleSeriesIds }).map((r) => r.date)).toEqual(['2020-01-02']);
		expect(filterPreviewRows(rows, { query: '> 20', missingOnly: false, flaggedOnly: false, visibleSeriesIds }).map((r) => r.date)).toEqual(['2020-01-02']);
		const flowIds = shownSeriesIds(columnsForView('flow', all, ctx));
		expect(filterPreviewRows(rows, { query: '', missingOnly: true, flaggedOnly: false, visibleSeriesIds: flowIds }).map((r) => r.date)).toEqual(['2020-01-01']);
	});
});

describe('a unit’s patch stations (issue #613 slice 3)', () => {
	const list = [
		meta({ id: 'berg', kind: 'rain_catchment_mm', name: 'Bergwater' }),
		meta({ id: 'ridge', kind: 'rain_catchment_mm', name: 'Ridge' }),
		meta({ id: 'vlei', kind: 'rain_catchment_mm', name: 'Vlei' }),
		meta({ id: 'chu1', kind: 'rain_chirps_mm', name: 'CHIRPS Upper', siteNodeId: 'u1' })
	];
	const lines = (over: Partial<AreaRainLines> = {}): AreaRainLines =>
		({
			startDate: '2020-01-01',
			rainUsed: [4, 5, 2.4],
			source: ['station', 'patch', 'patch'],
			patchFrom: [null, 'patch 1: Ridge', 'patch 3: Vlei'],
			// Place 2 is CHIRPS, which isn't a station line: the numbers stay the priority's.
			patches: [
				{ place: 1, stationId: 'ridge', stationName: 'Ridge', ratio: 1.25, raw: [3, 4, null], scaled: [3.75, 5, null] },
				{ place: 3, stationId: 'vlei', stationName: 'Vlei', ratio: 0.8, raw: [null, null, 3], scaled: [null, null, 2.4] }
			],
			stationRaw: [3.2, null, null],
			stationScaled: [4, null, null],
			chirpsRaw: [1, 0, 0],
			chirpsCorrected: [1.25, 0, 0],
			factors: Array.from({ length: 12 }, () => 1.25),
			refused: null,
			correctAgainst: 'berg',
			forcing: { stationId: 'berg', stationName: 'Bergwater', ratio: 1.25 } as AreaRainLines['forcing'],
			warnings: [],
			...over
		}) as AreaRainLines;
	const areas = [{ nodeId: 'u1', name: 'Upper unit', lines: lines() }];
	const all = [...buildPreviewColumns(list), ...buildAreaColumns(areas)];

	it('the unit view: the main station, each patch station raw and adjusted in priority order, then the CHIRPS', () => {
		const cols = columnsForView('unit:u1', all, { list, areas });
		expect(cols.map((c) => c.label)).toEqual([
			'Bergwater raw',
			'Bergwater adjusted to Upper unit (× 1.250)',
			'Patch 1: Ridge raw',
			'Patch 1: Ridge adjusted to Upper unit (× 1.250)',
			'Patch 3: Vlei raw',
			'Patch 3: Vlei adjusted to Upper unit (× 0.800)',
			'Upper unit CHIRPS raw',
			'Upper unit CHIRPS bias-corrected (f(m) against Bergwater)',
			'Upper unit rain used',
			'Upper unit rain used from'
		]);
		expect(cols.slice(2, 6).map((c) => c.id)).toEqual(['area:u1:patchRaw:1', 'area:u1:patchScaled:1', 'area:u1:patchRaw:3', 'area:u1:patchScaled:3']);
		for (const c of cols) expect(helpFor(c.helpKey), c.helpKey).toBeTruthy();
		// A patch station's raw line reads its stored series, so Missing only and the search read it in this view.
		expect(shownSeriesIds(cols)).toEqual(['berg', 'ridge', 'vlei', 'chu1']);
		// No CHIRPS of its own: the patch stations still follow the main station's lines.
		const bare = areaViewColumns({ nodeId: 'u1', name: 'Upper unit', lines: lines({ chirpsRaw: null, chirpsCorrected: null }) });
		expect(bare.map((c) => c.area!.line)).toEqual(['stationRaw', 'stationScaled', 'patchRaw:1', 'patchScaled:1', 'patchRaw:3', 'patchScaled:3', 'rainUsed', 'source']);
	});

	it('All gains each patch station × its ratio after the station’s (the Full CSV’s), not its raw record', () => {
		expect(buildAreaColumns(areas).map((c) => c.label)).toEqual([
			'Upper unit: station × ratio',
			'Upper unit: patch 1: Ridge × ratio',
			'Upper unit: patch 3: Vlei × ratio',
			'Upper unit: CHIRPS corrected',
			'Upper unit: rain used',
			'Upper unit: rain used from'
		]);
	});

	it('reads a patch line by date; the rain used from names the patch station and its place', () => {
		const l = lines();
		expect(areaCell(l, 'patchRaw:1', '2020-01-02')).toBe(4);
		expect(areaCell(l, 'patchScaled:1', '2020-01-02')).toBe(5);
		expect(areaCell(l, 'patchScaled:3', '2020-01-02')).toBeNull();
		expect(areaCell(l, 'patchScaled:3', '2020-01-03')).toBe(2.4);
		expect(areaCell(l, 'patchRaw:2', '2020-01-03')).toBeNull();
		expect(areaCell(l, 'source', '2020-01-02')).toBe('patch 1: Ridge');
		expect(areaCell(l, 'source', '2020-01-03')).toBe('patch 3: Vlei');
		expect(areaCell(lines({ patches: undefined }), 'patchRaw:1', '2020-01-01')).toBeNull();
	});
});

describe('a unit without a station: its §2.4h chain (issue #613 slice 2)', () => {
	const chain = (over: Partial<UnitChainLines> = {}, recipe: Partial<UnitChainLines['recipe']> = {}): UnitChainLines =>
		({
			startDate: '2020-01-01',
			nodeId: 'u2',
			rule: 'unitGauge',
			recipe: { nodeId: 'u2', rule: 'unitGauge', hasGauge: true, gaugeMapFactor: 1.4, gaugeMapOwnFactor: 1.4, gaugeMapClamped: false, gaugeMapOutsideBand: false, chirps: { source: 'map', factor: 1.2345 }, ...recipe },
			mapMm: 700,
			gaugeMapMm: 500,
			rainUsed: [5, 2.4, 1.2, 0],
			source: ['unitGauge', 'unitChirps', 'gaugeMap', 'none'],
			ownGauge: [5, null, null, null],
			gaugeScaled: [7, 1.4, 1.2, null],
			chirpsRaw: [1, 2, null, null],
			chirpsLevelled: [1.2, 2.4, null, null],
			warnings: [],
			...over
		}) as UnitChainLines;
	const list = [meta({ id: 'chu2', kind: 'rain_chirps_mm', name: 'CHIRPS Lower', siteNodeId: 'u2' }), meta({ id: 'gau2', kind: 'rain_catchment_mm', name: 'Lower gauge', siteNodeId: 'u2' })];
	const areas = [{ nodeId: 'u2', name: 'Lower unit', lines: null, chain: chain() }];
	const all = [...buildPreviewColumns(list), ...buildAreaColumns(areas)];

	it('its view: own gauge (checked), the catchment gauge × its ratio, CHIRPS raw and levelled, rain used and its source, then the gauge stored at it', () => {
		const cols = columnsForView('unit:u2', all, { list, areas });
		expect(cols.map((c) => c.label)).toEqual([
			'Lower unit own gauge (checked)',
			'Catchment gauge adjusted to Lower unit (× 1.400)',
			'Lower unit CHIRPS raw',
			'Lower unit CHIRPS levelled (× 1.235 to its MAP)',
			'Lower unit rain used',
			'Lower unit rain used from',
			// The stored gauge as recorded (its CHIRPS is the raw line already).
			'Rainfall — catchment · Lower gauge'
		]);
		expect(cols.slice(0, 6).map((c) => c.id)).toEqual(['ownGauge', 'gaugeScaled', 'chirpsRaw', 'chirpsLevelled', 'rainUsed', 'source'].map((l) => `area:u2:${l}`));
		expect(cols[2]!.seriesId).toBe('chu2');
		for (const c of cols) expect(helpFor(c.helpKey), c.helpKey).toBeTruthy();
	});

	it('All has its derived links (the Full CSV’s), not the raw CHIRPS', () => {
		expect(buildAreaColumns(areas).map((c) => c.label)).toEqual([
			'Lower unit: own gauge (checked)',
			'Lower unit: catchment gauge × MAP ratio',
			'Lower unit: CHIRPS levelled',
			'Lower unit: rain used',
			'Lower unit: rain used from'
		]);
	});

	it('only the links its rule reads: rule 3 has no gauge lines, rule 4 only the rain used and its source', () => {
		const r3 = { nodeId: 'u2', name: 'Lower unit', lines: null, chain: chain({ rule: 'unitChirps', ownGauge: null, gaugeScaled: null }, { gaugeMapFactor: null }) };
		expect(areaViewColumns(r3).map((c) => c.area!.line)).toEqual(['chirpsRaw', 'chirpsLevelled', 'rainUsed', 'source']);
		const r4 = { nodeId: 'u2', name: 'Lower unit', lines: null, chain: chain({ rule: 'catchment', ownGauge: null, gaugeScaled: null, chirpsRaw: null, chirpsLevelled: null }, { gaugeMapFactor: null, chirps: null }) };
		expect(areaViewColumns(r4).map((c) => c.label)).toEqual(['Lower unit rain used', 'Lower unit rain used from']);
	});

	it('reads each link by date, the source as the link in words', () => {
		const l = chain();
		expect(areaCell(l, 'ownGauge', '2020-01-01')).toBe(5);
		expect(areaCell(l, 'gaugeScaled', '2020-01-03')).toBe(1.2);
		expect(areaCell(l, 'chirpsLevelled', '2020-01-02')).toBe(2.4);
		expect(areaCell(l, 'chirpsRaw', '2020-01-03')).toBeNull();
		expect(['2020-01-01', '2020-01-02', '2020-01-03', '2020-01-04'].map((d) => areaCell(l, 'source', d))).toEqual(['own gauge', 'own CHIRPS (levelled)', 'catchment gauge × MAP ratio', 'no source (dry)']);
		expect(areaCell(l, 'rainUsed', '2020-01-05')).toBeNull();
	});

	it('says how its CHIRPS is levelled', () => {
		expect(chirpsLevelText(chain({}, { chirps: { source: 'bias' } }))).toBe('× the catchment’s monthly bias factors × 1.400');
		expect(chirpsLevelText(chain({}, { gaugeMapFactor: null, chirps: { source: 'bias' } }))).toBe('× the catchment’s monthly bias factors');
		expect(chirpsLevelText(chain({}, { chirps: { source: 'reference', factors: [], kUnit: { factor: 0.9 } } as never }))).toBe('× the reference gauge’s f(m) × k_unit 0.900');
		expect(chirpsLevelText(chain({}, { chirps: { source: 'raw' } }))).toBe('raw: nothing to level it with');
	});
});

// Production, web@0.10.0: a unit on its rainfall station (2009–2024) with its own CHIRPS of 1981–1998 only, so the
// pairing is refused (no year in common). The run window follows the catchment's rain (model.md §2.1, §2.4i), so it
// starts with the station; the unit's view showed "–" for its CHIRPS raw in 1990, though the CHIRPS is stored there,
// because the raw line took the stored series' place and covers only the run window. Invented values (public repo).
describe('a unit’s raw lines outside the run window (station 2009–2024, its CHIRPS 1981–1998)', () => {
	const ST = '2009-10-01';
	const ST_DAYS = toEpochDay('2024-06-02') - toEpochDay(ST) + 1;
	const CH = '1981-01-01';
	const CH_DAYS = toEpochDay('1998-01-31') - toEpochDay(CH) + 1;
	const wet = (n: number, k: number) => Array.from({ length: n }, (_, i) => (i % 9 === 0 ? 12 * k : i % 4 === 0 ? 1.5 * k : 0));
	// About 5% of the station's days missing.
	const station: (number | null)[] = wet(ST_DAYS, 1).map((v, i) => (i % 20 === 9 ? null : v));
	const chirps = wet(CH_DAYS, 0.8);
	const node = { sortOrder: 0, pctUpstreamToDam: 0, pctRunoffToDam: 0, damCapacityM3: 0, damInitialPct: 0, damMinPct: 0, divertCapacityM3Day: 0, irrigationEfficiency: 0.8, returnFlowFraction: 0, damAreaFullM2: 0, damAreaExponent: 0.7, damSeepagePerDay: 0 };
	const settings = {
		...defaultProjectSettings(),
		runoffModel: 'gr4j',
		unitRain: { mode: 'perUnit' },
		rainStations: { units: { kunje: { stationId: 'kst' } } }
	} as ProjectSettings;
	const input: ModelInput = {
		settings: settings as ModelInput['settings'],
		model: {
			nodes: [
				{ ...node, id: 'g', name: 'Gauge', kind: 'gauge', downstreamNodeId: null, areaKm2: 0 },
				{ ...node, id: 'kunje', name: 'Kunje', kind: 'farm', downstreamNodeId: 'g', areaKm2: 12, mapMm: 745, mapSource: 'invented' }
			],
			crops: [],
			cropAreas: [],
			transfers: []
		} as unknown as ModelInput['model'],
		series: {
			// The catchment's own rain (no station): the run window follows it (model.md §2.1).
			rain_catchment_mm: { startDate: ST, values: wet(ST_DAYS, 0.9) },
			[stationSeriesKey('kst')]: { startDate: ST, values: station },
			'rain_chirps_mm@kunje': { startDate: CH, values: chirps }
		},
		stations: { kst: { name: 'Kunje rainfall station', mapMm: 745, mapSource: 'invented', lat: null, lon: null } }
	};
	const list = [
		meta({ id: 'kst', kind: 'rain_catchment_mm', name: 'Kunje rainfall station', startDate: ST, length: ST_DAYS }),
		meta({ id: 'chk', kind: 'rain_chirps_mm', name: 'Kunje’s own rain', siteNodeId: 'kunje', startDate: CH, length: CH_DAYS })
	];
	const values: Record<string, Daily> = { kst: { startDate: ST, values: station }, chk: { startDate: CH, values: chirps } };
	const lines = areaRainLines(input, 'kunje')!;
	const areas = [{ nodeId: 'kunje', name: 'Kunje', lines }];
	const cols = columnsForView('unit:kunje', [...buildPreviewColumns(list), ...buildAreaColumns(areas)], { list, areas });
	const rows = buildPreviewRows(list, values, settings);
	const row = (date: string) => rows.find((r) => r.date === date)!;
	const col = (line: string) => cols.find((c) => c.area?.line === line)!;
	const cell = (line: string, date: string) => areaColumnCell(col(line), row(date), lines);

	it('the run reads the unit from the station’s first day; the pairing can’t be fitted, and its levelled CHIRPS ends before the run, so its gaps take the next fallback', () => {
		expect(lines.startDate).toBe(ST);
		// No year in common: levelled to the MAP instead (engine ≥ 1.124.0), but the CHIRPS stops in 1998, before the run window.
		expect(lines.refused).toBeNull();
		expect(lines.levelled!.why).toMatch(/so they don’t overlap$/);
		expect(lines.chirpsCorrected!.every((v) => v === null)).toBe(true);
		expect(lines.source.filter((s) => s === 'fallback').length).toBe(station.filter((v) => v === null).length);
		// The table spans every stored series, from the CHIRPS' first day.
		expect(rows[0]!.date).toBe(CH);
	});

	it('the CHIRPS raw line shows the CHIRPS as stored on every day, 1990 included (it is the stored series’ only column here)', () => {
		expect(cols.some((c) => c.group === 'series' && c.seriesId === 'chk')).toBe(false);
		expect(col('chirpsRaw').seriesId).toBe('chk');
		const d = '1990-06-15';
		const stored = chirps[toEpochDay(d) - toEpochDay(CH)]!;
		expect(row(d).series.chk!.value).toBe(stored);
		expect(cell('chirpsRaw', d).value).toBe(stored);
		// Every 1990 day with a stored value shows it.
		const y1990 = rows.filter((r) => r.date.startsWith('1990'));
		expect(y1990.map((r) => areaColumnCell(col('chirpsRaw'), r, lines).value)).toEqual(y1990.map((r) => r.series.chk!.value));
		// Inside the run window it has none, as stored.
		expect(cell('chirpsRaw', '2015-03-01').value).toBeNull();
	});

	it('the station raw line is the station as stored; the run’s own lines stay blank outside the run window', () => {
		expect(cell('stationRaw', '1990-06-15').value).toBeNull();
		expect(cell('stationRaw', ST).value).toBe(station[0]);
		// 1990 is before the run window (the catchment's rain starts in 2009): the run reads no rain there, so no source.
		expect(cell('rainUsed', '1990-06-15').value).toBeNull();
		expect(cell('source', '1990-06-15').value).toBeNull();
		expect(cell('stationScaled', '1990-06-15').value).toBeNull();
		// A station gap inside the window: the next fallback, the catchment's rain as is (model.md §2.4i).
		const gap = fromEpochDay(toEpochDay(ST) + 9);
		expect(station[9]).toBeNull();
		expect(cell('source', gap).value).toBe('next fallback');
		expect(cell('rainUsed', gap).value).toBe(wet(ST_DAYS, 0.9)[9]);
	});

	it('a raw line shows the stored cell with its check flags; without the series loaded, the line; a derived line never reads the stored series', () => {
		const c = col('chirpsRaw');
		const r = { date: '1990-06-15', series: { chk: { value: -9999, flags: ['negative'], m3Day: null } } } as Pick<PreviewRow, 'date' | 'series'>;
		expect(areaColumnCell(c, r, lines)).toEqual({ value: -9999, flags: ['negative'] });
		expect(areaColumnCell(c, { date: '1990-06-15', series: {} }, lines)).toEqual({ value: null, flags: [] });
		expect(areaColumnCell(col('stationRaw'), { date: ST, series: {} }, lines).value).toBe(station[0]);
		expect(areaColumnCell({ ...col('rainUsed'), seriesId: 'chk' }, r, lines).value).toBeNull();
	});
});

// A unit's satellite rain (issue #1007): its CHIRPS lines are the chosen rain's and say so; its CHIRPS as stored keeps
// the stored series' place, and its IMERG as read is a line of its own, in All and the Full CSV.
describe('a unit’s satellite rain in its view and in All (issue #1007)', () => {
	const list = [meta({ id: 'berg', kind: 'rain_catchment_mm', name: 'Bergwater' }), meta({ id: 'chu1', kind: 'rain_chirps_mm', name: 'CHIRPS Upper', siteNodeId: 'u1' })];
	const satellite = (choice: 'imerg' | 'chirpsThenImerg' | 'imergThenChirps', ran: string = choice) => ({ choice, ran, chirpsDays: 5, imergDays: 9, imergFrom: '2020-01-01', imergTo: '2020-01-02', fillFactors: null }) as AreaRainLines['satellite'];
	const lines = (over: Partial<AreaRainLines> = {}): AreaRainLines =>
		({
			startDate: '2020-01-01',
			rainUsed: [4, 0.9],
			source: ['station', 'chirps'],
			stationRaw: [3.45, null],
			stationScaled: [4, null],
			chirpsRaw: [0.8, 0.6],
			chirpsCorrected: [1.2, 0.9],
			factors: Array.from({ length: 12 }, () => 1.5),
			refused: null,
			levelled: null,
			correctAgainst: 'berg',
			forcing: { stationId: 'berg', stationName: 'Bergwater', ratio: 1.2 } as AreaRainLines['forcing'],
			warnings: [],
			satellite: satellite('imergThenChirps'),
			chirpsStored: [1, 0],
			imerg: [0.8, null],
			...over
		}) as AreaRainLines;
	const view = (l: AreaRainLines) => {
		const areas = [{ nodeId: 'u1', name: 'Upper unit', lines: l }];
		return columnsForView('unit:u1', [...buildPreviewColumns(list), ...buildAreaColumns(areas)], { list, areas });
	};

	it('its view: the station, its CHIRPS as stored (the stored series’ place), its IMERG as read, then the chosen rain raw and corrected, named', () => {
		const cols = view(lines());
		expect(cols.map((c) => c.label)).toEqual([
			'Bergwater raw',
			'Bergwater adjusted to Upper unit (× 1.200)',
			'Upper unit CHIRPS as stored',
			'Upper unit IMERG as read (Final, else Late)',
			'Upper unit IMERG, gaps from CHIRPS, raw',
			'Upper unit IMERG, gaps from CHIRPS, bias-corrected (f(m) against Bergwater)',
			'Upper unit rain used',
			'Upper unit rain used from'
		]);
		// The stored CHIRPS is its own line, bound to the stored series; the chosen rain's raw line isn't.
		expect(cols.find((c) => c.area?.line === 'chirpsStored')!.seriesId).toBe('chu1');
		expect(cols.find((c) => c.area?.line === 'chirpsRaw')!.seriesId).toBeUndefined();
		expect(cols.some((c) => c.group === 'series' && c.seriesId === 'chu1')).toBe(false);
		for (const c of cols) expect(helpFor(c.helpKey), c.helpKey).toBeTruthy();
		const l = lines();
		expect(areaCell(l, 'imerg', '2020-01-01')).toBe(0.8);
		expect(areaCell(l, 'imerg', '2020-01-02')).toBeNull();
		expect(areaCell(l, 'chirpsStored', '2020-01-01')).toBe(1);
		expect(areaCell(l, 'source', '2020-01-02')).toBe('corrected IMERG, gaps from CHIRPS');
		// The raw satellite line is the line, never the stored CHIRPS cell.
		const raw = cols.find((c) => c.area?.line === 'chirpsRaw')!;
		expect(areaColumnCell(raw, { date: '2020-01-01', series: { chu1: { value: 1, flags: [], m3Day: null } } }, l).value).toBe(0.8);
	});

	it('IMERG alone has no separate raw line (the IMERG line is it); IMERG with no input to read stays CHIRPS’s lines', () => {
		expect(view(lines({ satellite: satellite('imerg'), chirpsRaw: [0.8, null] })).map((c) => c.area?.line)).toEqual(['stationRaw', 'stationScaled', 'chirpsStored', 'imerg', 'chirpsCorrected', 'rainUsed', 'source']);
		const fellBack = view(lines({ satellite: satellite('imerg', 'chirps'), chirpsStored: null, imerg: null }));
		expect(fellBack.map((c) => c.label)).toContain('Upper unit CHIRPS bias-corrected (f(m) against Bergwater)');
		expect(fellBack.find((c) => c.area?.line === 'chirpsRaw')!.seriesId).toBe('chu1');
	});

	it('All has its IMERG as read and names the chosen rain on the corrected column; its CHIRPS as stored stays the series’ own column', () => {
		const cols = buildAreaColumns([{ nodeId: 'u1', name: 'Upper unit', lines: lines() }]);
		expect(cols.map((c) => c.label)).toEqual(['Upper unit: station × ratio', 'Upper unit: IMERG as read', 'Upper unit: IMERG, gaps from CHIRPS: corrected', 'Upper unit: rain used', 'Upper unit: rain used from']);
		expect(cols[1]!.helpKey).toBe('preview.areaImerg');
	});
});
