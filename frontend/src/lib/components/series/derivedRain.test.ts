// The Data tab's derived rain lines (issue #553 round 5): the rain used is the
// run's own, to the bit, and the corrected CHIRPS and station × ratio are the
// products the run makes on its CHIRPS and station days. Synthetic catchment:
// invented values only (public repo).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fromEpochDay, runModel, stationSeriesKey, toEpochDay, type ModelInput, type RainStationSettings } from '@water-management/engine';
import { areaRainLines, isChain, prepareFor, unitChainLines } from './derivedRain';
import { areaCell, areaViewColumns } from './preview';
import { fmtNum } from '#lib/format/number.js';
import { sourceCounts, sourceLanes, sourceSummary } from './rainSources';

// Rule 7: dates, so under a skewed TZ (UTC+14 would move a local-midnight date a day).
let tz: string | undefined;
beforeAll(() => {
	tz = process.env.TZ;
	process.env.TZ = 'Pacific/Kiritimati';
});
afterAll(() => {
	process.env.TZ = tz;
});

const apan = [150, 180, 200, 210, 180, 150, 100, 60, 40, 40, 60, 100];
const START = '2015-01-01';
const D0 = toEpochDay(START);
const DAYS = toEpochDay('2021-01-01') - D0; // six whole calendar years
const rainOf = (k: number, phase = 0) => Array.from({ length: DAYS }, (_, i) => ((i + phase) % 13 === 0 ? 30 * k : (i + phase) % 4 === 0 ? 2 * k : 0));
const toIso = (t: number) => fromEpochDay(D0 + t);
const GAP = [69, 70, 71]; // 11–13 March 2015: S has no reading

function input(rainStations: RainStationSettings): ModelInput {
	const node = { sortOrder: 0, pctUpstreamToDam: 0, pctRunoffToDam: 0, damCapacityM3: 0, damInitialPct: 0, damMinPct: 0, divertCapacityM3Day: 0, irrigationEfficiency: 0.8, returnFlowFraction: 0, damAreaFullM2: 0, damAreaExponent: 0.7, damSeepagePerDay: 0 };
	const unit = (id: string, areaKm2: number, mapMm: number) => ({ ...node, id, name: `Unit ${id}`, kind: 'farm' as const, downstreamNodeId: 'G', areaKm2, mapMm, mapSource: 'invented' });
	const s: (number | null)[] = rainOf(1.6, 1);
	for (const t of GAP) s[t] = null;
	return {
		settings: { runoffModel: 'gr4j', apanMm: apan as never, unitRain: { mode: 'perUnit' }, rainStations },
		model: {
			nodes: [{ ...node, id: 'G', name: 'Gauge', kind: 'gauge', downstreamNodeId: null, areaKm2: 0 }, unit('A', 10, 900), unit('B', 6, 600)],
			crops: [],
			cropAreas: [],
			transfers: []
		},
		series: {
			rain_catchment_mm: { startDate: START, values: rainOf(1) },
			rain_chirps_mm: { startDate: START, values: rainOf(0.7, 2) },
			'rain_chirps_mm@A': { startDate: START, values: rainOf(0.8, 1) },
			'rain_chirps_mm@B': { startDate: START, values: rainOf(0.5, 3) },
			[stationSeriesKey('S')]: { startDate: START, values: s },
			// Four complete calendar years only: a pairing on T is refused.
			[stationSeriesKey('T')]: { startDate: '2017-01-01', values: rainOf(1.2, 5).slice(toEpochDay('2017-01-01') - D0) },
			flow_observed_m3s: { startDate: START, values: Array.from({ length: DAYS }, (_, i) => 0.1 + 0.4 * Math.exp(-(i % 13) / 3)) }
		},
		stations: {
			S: { name: 'Station S', mapMm: 600, mapSource: 'invented', lat: null, lon: null },
			T: { name: 'Station T', mapMm: 500, mapSource: 'invented', lat: null, lon: null }
		}
	};
}

type Out = ReturnType<typeof runModel>;
const col = (out: Out, key: string, nodeId: string | null = null) => out.series.find((s) => s.nodeId === nodeId && s.key === key)!.values;
const SITES = { S: { unitId: 'A' } };

describe('areaRainLines for a unit', () => {
	const x = input({ units: { A: { stationId: 'S' }, B: { stationId: 'S', correctAgainst: 'T' } }, sites: SITES });
	const out = runModel(x);

	it('the rain used is the run’s rain_unit, to the bit, with the run’s day counts', () => {
		const a = areaRainLines(x, 'A')!;
		expect(a.rainUsed).toEqual(col(out, 'rain_unit', 'A'));
		const forcing = out.summary.stations!.units.find((u) => u.nodeId === 'A')!;
		expect(a.forcing).toEqual(forcing);
		expect(sourceCounts(a.source).station).toBe(forcing.days.station);
		expect(sourceCounts(a.source).chirps).toBe(forcing.days.chirps);
		expect(a.forcing.ratio).toBe(900 / 600);
	});

	it('on a station day the rain used is the station × ratio, on a CHIRPS day the corrected CHIRPS', () => {
		const a = areaRainLines(x, 'A')!;
		const fit = out.summary.stations!.pairings.find((p) => p.stationId === 'S')!;
		expect(a.factors).toEqual(fit.months.map((m) => m.factor));
		let station = 0;
		let chirps = 0;
		for (let t = 0; t < a.rainUsed.length; t++) {
			if (a.source[t] === 'station') {
				station++;
				expect(a.rainUsed[t]).toBe(a.stationScaled[t]);
			} else if (a.source[t] === 'chirps') {
				chirps++;
				expect(a.rainUsed[t]).toBe(a.chirpsCorrected![t]);
			}
		}
		expect(station).toBeGreaterThan(0);
		expect(chirps).toBe(GAP.length);
		// The corrected CHIRPS covers every day of the unit's CHIRPS, not only the gaps: raw × the month's factor.
		const march = 70; // 12 March 2015
		expect(a.chirpsCorrected![march]).toBe(a.chirpsRaw![march]! * a.factors![2]!);
		expect(a.chirpsRaw).toEqual(rainOf(0.8, 1));
		expect(a.stationRaw[GAP[0]!]).toBeNull();
	});

	it('a pairing too short to fit levels the unit’s CHIRPS to its MAP (engine ≥ 1.124.0): one factor, the column and the source say so', () => {
		const b = areaRainLines(x, 'B')!;
		expect(b.correctAgainst).toBe('T');
		// T has four complete years only: B's CHIRPS can't be bias-corrected against it, so it is levelled to T's MAP × B's
		// ratio (500 × 600 ÷ 500 = B's MAP 600) ÷ B's CHIRPS mean annual rain.
		expect(b.refused).toBeNull();
		expect(b.levelled).toMatchObject({ levelMm: 600, inPeriod: false });
		const k = b.levelled!.factor;
		expect(b.factors).toEqual(new Array(12).fill(k));
		const raw = rainOf(0.5, 3);
		expect(b.chirpsCorrected).toEqual(raw.map((v) => v * k));
		expect(b.rainUsed).toEqual(col(out, 'rain_unit', 'B'));
		// The run reads the levelled CHIRPS on S's gap days, as the preview says.
		const chirpsDays = b.source.flatMap((src, t) => (src === 'chirps' ? [t] : []));
		expect(chirpsDays.length).toBeGreaterThan(0);
		for (const t of chirpsDays) expect(b.rainUsed[t]).toBe(Math.max(0, raw[t]! * k));
		expect(areaCell(b, 'source', toIso(chirpsDays[0]!))).toBe('CHIRPS levelled to MAP');
		const label = areaViewColumns({ nodeId: 'B', name: 'Unit B', lines: b }, (id) => (id === 'T' ? 'Station T' : null)).find((c) => c.id.endsWith('chirpsCorrected'))!.label;
		expect(label).toBe(`Unit B CHIRPS levelled to Unit B’s MAP (× ${fmtNum(k, 3)}, too short to fit against Station T)`);
	});

	it('a pairing that can’t be levelled either (no station MAP) gives no corrected CHIRPS and says why; its gaps fall to the next fallback', () => {
		const y = input({ units: { B: { stationId: 'S', correctAgainst: 'T' } }, sites: SITES });
		y.stations = { ...y.stations!, T: { ...y.stations!.T!, mapMm: null } };
		const b = areaRainLines(y, 'B')!;
		expect(b.refused).toMatch(/4 complete calendar years/);
		expect(b.notLevelled).toBe('the station has no MAP to level its CHIRPS to');
		expect(b.levelled).toBeNull();
		expect(b.factors).toBeNull();
		expect(b.chirpsCorrected).toBeNull();
		expect(b.chirpsRaw).not.toBeNull();
		expect(b.rainUsed).toEqual(col(runModel(y), 'rain_unit', 'B'));
		expect(sourceCounts(b.source).chirps).toBe(0);
	});

	it('null for a unit without a station', () => {
		expect(areaRainLines(input({ units: { A: { stationId: 'S' } }, sites: SITES }), 'B')).toBeNull();
	});
});

describe('areaRainLines for the catchment', () => {
	it('the rain used is the run’s catchment rain (rain_final), the catchment CHIRPS corrected against the catchment’s station', () => {
		const x = input({ catchment: { stationId: 'S' }, sites: SITES });
		const out = runModel(x);
		const c = areaRainLines(x, null)!;
		// Per unit (the only method, issue #658): GR4J's rain_used is the units' own, so the catchment's is the final catchment rain.
		expect(c.rainUsed).toEqual(col(out, 'rain_final'));
		expect(c.chirpsRaw).toEqual(rainOf(0.7, 2));
		for (let t = 0; t < c.rainUsed.length; t++) if (c.source[t] === 'chirps') expect(c.rainUsed[t]).toBe(c.chirpsCorrected![t]);
		const map = (10 * 900 + 6 * 600) / 16;
		expect(c.forcing.ratio).toBe(map / 600);
		expect(c.factors).toEqual(out.summary.stations!.pairings.find((p) => p.stationId === 'S')!.months.map((m) => m.factor));
		expect(c.refused).toBeNull();
		for (let t = 0; t < c.rainUsed.length; t++) if (c.source[t] === 'station') expect(c.rainUsed[t]).toBe(Math.max(0, c.stationScaled[t]!));
		expect(areaRainLines(input({ units: { A: { stationId: 'S' } } }), null)).toBeNull();
	});
});

describe('areaRainLines: the edges', () => {
	it('a unit without CHIRPS of its own: no CHIRPS lines, its station gaps from the next fallback, still the run’s rain', () => {
		const x = input({ units: { A: { stationId: 'S' } }, sites: SITES });
		delete (x.series as Record<string, unknown>)['rain_chirps_mm@A'];
		const out = runModel(x);
		const a = areaRainLines(x, 'A')!;
		expect(a.chirpsRaw).toBeNull();
		expect(a.chirpsCorrected).toBeNull();
		expect(a.rainUsed).toEqual(col(out, 'rain_unit', 'A'));
		expect(sourceCounts(a.source).fallback).toBe(GAP.length);
		expect(sourceCounts(a.source).chirps).toBe(0);
	});

	it('a station that starts after the window reads as no reading before its first day', () => {
		const x = input({ units: { A: { stationId: 'T', correctAgainst: 'S' } }, sites: SITES });
		const a = areaRainLines(x, 'A')!;
		const first = toEpochDay('2017-01-01') - toEpochDay(a.startDate);
		expect(a.stationRaw.slice(0, first).every((v) => v === null)).toBe(true);
		expect(a.stationRaw[first]).not.toBeNull();
		expect(a.forcing.ratio).toBe(900 / 500);
		// Corrected against S: its gaps (every day before T starts) read A’s CHIRPS × S’s factors.
		expect(a.correctAgainst).toBe('S');
		expect(a.source[0]).toBe('chirps');
		expect(a.rainUsed[0]).toBe(a.chirpsCorrected![0]);
		expect(a.rainUsed).toEqual(col(runModel(x), 'rain_unit', 'A'));
	});

	it('a patch station’s days (issue #612) name it and its place: the run’s rain to the bit', () => {
		const x = input({ units: { A: { stationId: 'S', patch: [{ source: 'station', stationId: 'T' }, { source: 'chirps' }] } }, sites: SITES });
		// T covers S's gaps here: give it a record from the start.
		x.series = { ...x.series, [stationSeriesKey('T')]: { startDate: START, values: rainOf(1.2, 5) } };
		const a = areaRainLines(x, 'A')!;
		expect(a.rainUsed).toEqual(col(runModel(x), 'rain_unit', 'A'));
		expect(sourceCounts(a.source).patch).toBe(GAP.length);
		for (const t of GAP) {
			expect(a.source[t]).toBe('patch');
			expect(a.patchFrom[t]).toBe('patch 1: Station T');
		}
		expect(a.patchFrom.filter((v) => v !== null)).toHaveLength(GAP.length);
	});

	it('each patch station’s lines (issue #613 slice 3): its record and × unit MAP ÷ its MAP, by place; on a patch day the rain used is that line', () => {
		// CHIRPS first, T second: T keeps its place 2. A station listed but with no record is skipped: no lines.
		const x = input({ units: { A: { stationId: 'S', patch: [{ source: 'chirps' }, { source: 'station', stationId: 'T' }, { source: 'station', stationId: 'U' }] } }, sites: SITES });
		x.series = { ...x.series, [stationSeriesKey('T')]: { startDate: START, values: rainOf(1.2, 5) } };
		x.stations = { ...x.stations, U: { name: 'Station U', mapMm: 700, mapSource: 'invented', lat: null, lon: null } };
		const a = areaRainLines(x, 'A')!;
		expect(a.patches!.map((p) => [p.place, p.stationId, p.stationName, p.ratio])).toEqual([[2, 'T', 'Station T', 900 / 500]]);
		const t = a.patches![0]!;
		const rec = rainOf(1.2, 5);
		expect(t.raw).toEqual(rec);
		expect(t.scaled).toEqual(rec.map((v) => v * (900 / 500)));
		// T first in the priority: every gap day is T × 1.8, to the bit.
		const y = input({ units: { A: { stationId: 'S', patch: [{ source: 'station', stationId: 'T' }, { source: 'chirps' }] } }, sites: SITES });
		y.series = x.series;
		const b = areaRainLines(y, 'A')!;
		expect(b.patches!.map((p) => p.place)).toEqual([1]);
		for (const d of GAP) expect(b.rainUsed[d]).toBe(b.patches![0]!.scaled[d]);
		// Without a patch list: CHIRPS alone, no patch station lines.
		expect(areaRainLines(input({ units: { A: { stationId: 'S' } }, sites: SITES }), 'A')!.patches).toEqual([]);
	});

	it('several areas read from one preparation give the same lines as each read alone', () => {
		const x = input({ catchment: { stationId: 'S' }, units: { A: { stationId: 'S' }, B: { stationId: 'S' } }, sites: SITES });
		const prep = prepareFor(x);
		for (const id of [null, 'A', 'B']) expect(areaRainLines(x, id, prep)).toEqual(areaRainLines(x, id));
	});
});

describe('the source strip and summary', () => {
	it('one lane per source other than the station, its days as ranges and in words', () => {
		const lanes = sourceLanes('2021-01-30', ['station', 'chirps', 'chirps', 'station', 'fallback', 'chirps']);
		expect(lanes.map((l) => l.label)).toEqual(['Corrected CHIRPS', 'Next fallback']);
		expect(lanes[0]!.ranges).toEqual([
			{ start: '2021-01-31', end: '2021-02-01' },
			{ start: '2021-02-04', end: '2021-02-04' }
		]);
		expect(lanes[0]!.text).toBe('3 days from corrected CHIRPS (the station has no reading, or it was set aside)');
		expect(lanes[1]!.text).toMatch(/^1 day from the next fallback/);
		expect(sourceLanes('2021-01-01', ['station', 'station'])).toEqual([]);
		expect(sourceSummary(['station', 'station', 'chirps', 'none'])).toBe('2 days from the station, 1 from corrected CHIRPS, 1 with no rain from any source.');
		expect(sourceSummary(['station', 'fallback', 'fallback'])).toBe('1 day from the station, 2 from the next fallback.');
		expect(sourceLanes('2021-01-01', ['station', 'patch']).map((l) => [l.label, l.text])).toEqual([['Patch station', '1 day from a patch station × its MAP ratio (the station has no reading, or it was set aside)']]);
		expect(sourceSummary(['station', 'patch', 'patch', 'chirps'])).toBe('1 day from the station, 2 from a patch station, 1 from corrected CHIRPS.');
		const none = sourceLanes('2021-01-01', ['none', 'none']);
		expect(none.map((l) => [l.label, l.text])).toEqual([['No rain', '2 days from no rain from any source (read as dry)']]);
	});
});

describe('unitChainLines for a unit without a station (issue #613 slice 2)', () => {
	// B has no station: under per-unit rain it runs its §2.4h chain (its own CHIRPS levelled to its MAP).
	const x = input({ units: { A: { stationId: 'S' } }, sites: SITES });
	const out = runModel(x);

	it('the rain used is the run’s rain_unit to the bit, each day the link its source names', () => {
		const b = unitChainLines(x, 'B', prepareFor(x))!;
		expect(b.rule).toBe('unitChirps');
		expect(b.rainUsed).toEqual(col(out, 'rain_unit', 'B'));
		expect(b.chirpsRaw).not.toBeNull();
		for (let t = 0; t < b.rainUsed.length; t++) if (b.source[t] === 'unitChirps') expect(b.rainUsed[t]).toBe(b.chirpsLevelled![t]);
		expect(isChain(b)).toBe(true);
		expect(isChain(areaRainLines(x, 'A')!)).toBe(false);
	});

	it('none for a unit on its station; areaRainLines has none for the chain unit', () => {
		expect(unitChainLines(x, 'A')).toBeNull();
		expect(areaRainLines(x, 'B')).toBeNull();
	});
});

// A unit's satellite rain (issue #1007, engine ≥ 1.126.0): its IMERG (`rain_imerg_mm@<unit>`, invented values) stands
// where its CHIRPS is read. A on its station with IMERG, gaps from CHIRPS; B on its chain with IMERG alone.
describe('a unit’s satellite rain (issue #1007)', () => {
	// IMERG from 2016 only: before it, A's gaps come from its CHIRPS at IMERG's level.
	const IMERG_FROM = toEpochDay('2016-01-01') - D0;
	const imergOf = (k: number, phase: number) => ({ startDate: '2016-01-01', values: rainOf(k, phase).slice(IMERG_FROM) });
	const base = input({ units: { A: { stationId: 'S' } }, sites: SITES });
	const x: ModelInput = {
		...base,
		settings: { ...base.settings, unitRain: { mode: 'perUnit', satelliteUnits: { A: 'imergThenChirps', B: 'imerg' } } },
		series: { ...base.series, 'rain_imerg_mm@A': imergOf(0.9, 2), 'rain_imerg_mm@B': imergOf(0.6, 4) }
	};
	const out = runModel(x);

	it('a station unit: the rain used is still the run’s rain_unit to the bit; the corrected line is the merged rain × its factor', () => {
		const a = areaRainLines(x, 'A')!;
		expect(a.rainUsed).toEqual(col(out, 'rain_unit', 'A'));
		expect(a.satellite).toMatchObject({ choice: 'imergThenChirps', ran: 'imergThenChirps' });
		// Its CHIRPS as stored and its IMERG as read sit beside the merged record the pairing was fitted on.
		expect(a.chirpsStored).toEqual(rainOf(0.8, 1));
		expect(a.imerg!.slice(0, IMERG_FROM).every((v) => v === null)).toBe(true);
		expect(a.imerg!.slice(IMERG_FROM)).toEqual(rainOf(0.9, 2).slice(IMERG_FROM));
		// From 2016 the merged record is IMERG; before it, CHIRPS × its month's fill factor.
		expect(a.chirpsRaw!.slice(IMERG_FROM)).toEqual(a.imerg!.slice(IMERG_FROM));
		const k = a.satellite!.fillFactors!;
		expect(a.chirpsRaw![10]).toBeCloseTo(rainOf(0.8, 1)[10]! * k[0]!, 12);
		for (let t = 0; t < a.rainUsed.length; t++) if (a.source[t] === 'chirps') expect(a.rainUsed[t]).toBe(a.chirpsCorrected![t]);
		// The run's own IMERG column for the unit, as read.
		expect(out.series.some((s) => s.nodeId === 'A' && s.key === 'rain_imerg')).toBe(true);
	});

	it('a chain unit: its CHIRPS link reads its IMERG; the run’s rain_unit to the bit', () => {
		const b = unitChainLines(x, 'B', prepareFor(x))!;
		expect(b.rainUsed).toEqual(col(out, 'rain_unit', 'B'));
		expect(b.satellite).toMatchObject({ choice: 'imerg', ran: 'imerg', chirpsDays: 0 });
		expect(b.chirpsRaw!.slice(IMERG_FROM)).toEqual(b.imerg!.slice(IMERG_FROM));
		expect(b.chirpsStored).toEqual(rainOf(0.5, 3));
		const v = areaViewColumns({ nodeId: 'B', name: 'Unit B', lines: null, chain: b });
		expect(v.map((c) => c.label)).toEqual(['Unit B CHIRPS as stored', 'Unit B IMERG as read (Final, else Late)', `Unit B IMERG, levelled (${'× ' + fmtNum(b.recipe.chirps!.source === 'map' ? b.recipe.chirps!.factor : 0, 3)} to its MAP)`, 'Unit B rain used', 'Unit B rain used from']);
		const day = b.source.findIndex((s) => s === 'unitChirps');
		expect(areaCell(b, 'source', fromEpochDay(toEpochDay(b.startDate) + day))).toBe('own IMERG (levelled)');
	});

	it('a choice with no IMERG in the input runs on the stored CHIRPS: the lines stay CHIRPS’s, with no stored or IMERG line', () => {
		const none: ModelInput = { ...x, series: base.series };
		const a = areaRainLines(none, 'A')!;
		expect(a.satellite).toMatchObject({ choice: 'imergThenChirps', ran: 'chirps' });
		expect(a.chirpsRaw).toEqual(rainOf(0.8, 1));
		expect(a.chirpsStored).toBeNull();
		expect(a.imerg).toBeNull();
		// And a unit with no choice has none of it.
		expect(areaRainLines(base, 'A')).toMatchObject({ satellite: null, chirpsStored: null, imerg: null });
	});
});
