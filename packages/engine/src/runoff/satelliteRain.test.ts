// A land unit's satellite rain (settings.unitRain.satelliteUnits, engine ≥ 1.126.0, issue #1007, docs/model.md §2.4h
// *A unit's satellite rain*): IMERG, CHIRPS with its gaps from IMERG, or IMERG with its gaps from CHIRPS stands in the
// place of the unit's own CHIRPS for every reader. The checks here: a unit left out runs as before to the bit, whatever
// IMERG the input holds; a unit on IMERG runs to the bit as one whose CHIRPS *is* that IMERG (so the level to the MAP, a
// CHIRPS driver and a station's pairing all apply to it unchanged); a gap combination fills only the main product's
// gaps, with the filler brought to its level month by month; a choice with no IMERG in the input runs on CHIRPS and
// warns; the fit's fingerprint changes with the choice.
// Synthetic catchment: invented values only (public repo).
import { describe, expect, it } from 'vitest';
import { fromEpochDay, monthOfEpochDay, toEpochDay } from '../calendar';
import { calibrate } from '../calibrate/calibrate';
import { fitRecordFromReport, fitRecordStatus } from '../calibrate/provenance';
import { prepareRun } from '../prepare';
import { unitRainText } from '../compare';
import { resolveUnitRain, stationSeriesKey, unitImergSeriesKey, unitRainError, type DailySeries, type ModelInput, type UnitRainSettings } from '../project';
import { runModel } from '../run';
import { applyScenario } from '../scenario/overrides';
import { ensembleContext, resolveEnsembleOptions } from '../uncertainty/ensemble';
import { sensitivityPlan } from '../uncertainty/sensitivity';
import { SENSITIVITY_RANGES } from '../uncertainty/sensitivityVerdict';
import { checkInvariants } from '../testing/invariants';
import { checkResume } from '../testing/warmstartInvariants';
import { satelliteFillFactors, unitSatellite, unitSatelliteSeries } from './satelliteRain';
import { unitRainFingerprintChanged, unitRainFingerprintOfSummary } from './unitRain';
import { unitRainFingerprint } from './unitRainFingerprint';

const apan = [150, 180, 200, 210, 180, 150, 100, 60, 40, 40, 60, 100]; // Oct … Sep
const START = '2015-01-01';
const D0 = toEpochDay(START);
const DAYS = toEpochDay('2021-01-01') - D0; // six whole calendar years
const rainOf = (k: number, phase = 0, days = DAYS) => Array.from({ length: days }, (_, i) => ((i + phase) % 13 === 0 ? 30 * k : (i + phase) % 4 === 0 ? 2 * k : 0));

/**
 * A gauge with two land units above it, both on their own CHIRPS: A (MAP 800) and B (MAP 900, a rainfall station S
 * when `station`). Each has an IMERG record of its own, different from its CHIRPS, unless `imerg` is false.
 */
function catchment(opts: { satelliteUnits?: UnitRainSettings['satelliteUnits']; imerg?: boolean; station?: boolean; chirpsUnits?: UnitRainSettings['chirpsUnits'] } = {}): ModelInput {
	const node = { sortOrder: 0, pctUpstreamToDam: 0, pctRunoffToDam: 0, damCapacityM3: 0, damInitialPct: 0, damMinPct: 0, divertCapacityM3Day: 0, irrigationEfficiency: 0.8, returnFlowFraction: 0, damAreaFullM2: 0, damAreaExponent: 0.7, damSeepagePerDay: 0 };
	const unit = (id: string, areaKm2: number, mapMm: number) => ({ ...node, id, name: `Unit ${id}`, kind: 'farm' as const, downstreamNodeId: 'G', areaKm2, mapMm, mapSource: 'invented' });
	const unitRain: UnitRainSettings = {
		mode: 'perUnit',
		...(opts.satelliteUnits !== undefined ? { satelliteUnits: opts.satelliteUnits } : {}),
		...(opts.chirpsUnits !== undefined ? { chirpsUnits: opts.chirpsUnits } : {})
	};
	const series: Record<string, DailySeries> = {
		rain_catchment_mm: { startDate: START, values: rainOf(1) },
		flow_observed_m3s: { startDate: START, values: Array.from({ length: DAYS }, (_, i) => 0.1 + 0.4 * Math.exp(-(i % 13) / 3)) },
		'rain_chirps_mm@A': { startDate: START, values: rainOf(0.7, 1) },
		'rain_chirps_mm@B': { startDate: START, values: rainOf(0.6, 2) }
	};
	if (opts.imerg !== false) {
		series[unitImergSeriesKey('A')] = { startDate: START, values: rainOf(0.5, 3) };
		series[unitImergSeriesKey('B')] = { startDate: START, values: rainOf(0.45, 1) };
	}
	const input: ModelInput = {
		settings: { runoffModel: 'gr4j', apanMm: apan as never, unitRain },
		model: {
			nodes: [{ ...node, id: 'G', name: 'Gauge', kind: 'gauge', downstreamNodeId: null, areaKm2: 0 }, unit('A', 4, 800), unit('B', 6, 900)],
			crops: [{ id: 'c', name: 'Lucerne', cropFactor: [0.8, 0.9, 1, 1, 1, 0.9, 0.8, 0.6, 0.5, 0.5, 0.6, 0.7] }],
			cropAreas: [{ nodeId: 'A', cropId: 'c', areaM2: 100_000 }],
			transfers: []
		},
		series: series as ModelInput['series']
	};
	if (opts.station) {
		// Station S for B: four years of record in the middle of the six, so its gaps take B's corrected satellite rain.
		const s = rainOf(1.1, 4).map((v, i) => (i >= 365 && i < 365 * 5 ? v : null));
		(input.series as Record<string, DailySeries>)[stationSeriesKey('S')] = { startDate: START, values: s, seriesId: 'S' };
		input.stations = { S: { name: 'Station S', mapMm: 950, mapSource: 'invented', lat: null, lon: null } };
		input.settings.rainStations = { units: { B: { stationId: 'S' } } };
	}
	return input;
}

type Out = ReturnType<typeof runModel>;
const col = (out: Out, key: string, nodeId: string | null = null) => out.series.find((s) => s.nodeId === nodeId && s.key === key)?.values;
const unitOf = (out: Out, id: string) => out.summary.unitRain!.units.find((u) => u.nodeId === id)!;
/** The input with unit `id`'s CHIRPS replaced by `series` and every IMERG record removed: what a choice must run as. */
function swapped(x: ModelInput, id: string, s: DailySeries): ModelInput {
	const series = Object.fromEntries(Object.entries(x.series).filter(([k]) => !k.startsWith('rain_imerg_mm@')));
	series[`rain_chirps_mm@${id}`] = s;
	const { satelliteUnits: _s, ...unitRain } = x.settings.unitRain!;
	return { ...x, settings: { ...x.settings, unitRain: unitRain as UnitRainSettings }, series: series as ModelInput['series'] };
}

describe('the setting', () => {
	it('accepts each choice and refuses anything else; absent, null and {} resolve as before', () => {
		for (const c of ['imerg', 'chirpsThenImerg', 'imergThenChirps']) expect(unitRainError({ mode: 'perUnit', satelliteUnits: { A: c } })).toBeNull();
		expect(unitRainError({ mode: 'perUnit', satelliteUnits: { A: 'chirps' } })).toMatch(/CHIRPS alone is none/);
		expect(unitRainError({ mode: 'perUnit', satelliteUnits: ['imerg'] })).toMatch(/map of unit/);
		expect(unitRainError({ mode: 'perUnit', satelliteUnits: { '': 'imerg' } })).toMatch(/needs its unit/);
		expect(resolveUnitRain({ mode: 'perUnit', satelliteUnits: {} }, [])).toEqual(resolveUnitRain({ mode: 'perUnit' }, []));
		expect(resolveUnitRain({ mode: 'perUnit', satelliteUnits: { B: 'imerg', A: 'chirpsThenImerg' } }, []).satelliteUnits).toEqual({ A: 'chirpsThenImerg', B: 'imerg' });
		expect(unitRainText({ mode: 'perUnit', satelliteUnits: { A: 'imergThenChirps' } })).toMatch(/satellite rain IMERG, gaps from CHIRPS at the unit A/);
	});
});

describe('the fill factors', () => {
	it('bring the filler to the main level month by month, and take the whole overlap’s ratio for a month short of the sample', () => {
		// Four years (over 90 shared days a month): the filler is half the main in every month but March, which has rain on only a few days.
		const n = 1461;
		const main = { startDate: '2019-01-01', values: Array.from({ length: n }, (_, i) => (monthOfEpochDay(toEpochDay('2019-01-01') + i) === 3 ? (i % 30 === 0 ? 4 : 0) : 2)) };
		const filler = { startDate: '2019-01-01', values: main.values.map((v) => v / 2) };
		const { factors, pooledMonths } = satelliteFillFactors(main, filler);
		// March's filler has a handful of 2 mm days, under 50 mm: it takes the whole overlap's ratio (2 as well here).
		expect(pooledMonths).toEqual([3]);
		for (const f of factors) expect(f).toBeCloseTo(2, 12);
	});

	it('clamps to 0.25–4, and is 1 with no overlap to fit', () => {
		const main = { startDate: '2019-01-01', values: new Array<number>(400).fill(10) };
		expect(satelliteFillFactors(main, { startDate: '2019-01-01', values: new Array<number>(400).fill(1) }).factors.every((f) => f === 4)).toBe(true);
		const late = satelliteFillFactors(main, { startDate: '2021-01-01', values: new Array<number>(30).fill(1) });
		expect(late.factors).toEqual(new Array(12).fill(1));
		expect(late.pooledMonths).toHaveLength(12);
	});

	it('fills only the main product’s gaps, × its month’s factor, over both spans together', () => {
		const x = catchment({ satelliteUnits: { A: 'chirpsThenImerg' } });
		const chirps = { startDate: '2016-01-01', values: [1, null, -1, 3] };
		const imerg = { startDate: '2015-12-31', values: [7, 8, 9, 10, 11, 12] };
		const s = { ...x.series, 'rain_chirps_mm@A': chirps, [unitImergSeriesKey('A')]: imerg } as ModelInput['series'];
		const got = unitSatellite(x.settings, s, 'A')!;
		const k = got.summary.fillFactors!; // no overlap of 90 days: every month is 1 (pooled)
		expect(k).toEqual(new Array(12).fill(1));
		expect(got.series).toEqual({ startDate: '2015-12-31', values: [7, 1, 9, 10, 3, 12] });
		expect(got.summary).toMatchObject({ choice: 'chirpsThenImerg', ran: 'chirpsThenImerg', chirpsDays: 2, imergDays: 4, imergFrom: '2015-12-31', imergTo: '2016-01-05' });
		// Memoised: the same two series give the same object.
		expect(unitSatellite(x.settings, s, 'A')).toBe(got);
		expect(unitSatelliteSeries({}, s, 'A')).toBe(chirps);
	});
});

describe('a run', () => {
	it('a unit left out runs as before, to the bit, whatever IMERG the input holds', () => {
		const without = runModel(catchment({ imerg: false }));
		const withImerg = runModel(catchment());
		expect(withImerg.series).toEqual(without.series);
		expect(withImerg.summary.warnings).toEqual(without.summary.warnings);
		expect(unitOf(withImerg, 'A').satellite).toBeUndefined();
	});

	it('IMERG: runs to the bit as a unit whose CHIRPS is its IMERG (levelled to its MAP), and says so', () => {
		const x = catchment({ satelliteUnits: { A: 'imerg' } });
		const out = runModel(x);
		const ref = runModel(swapped(x, 'A', x.series[unitImergSeriesKey('A')]!));
		expect(col(out, 'rain_unit', 'A')).toEqual(col(ref, 'rain_unit', 'A'));
		expect(col(out, 'rain_unit', 'B')).toEqual(col(ref, 'rain_unit', 'B'));
		expect(unitOf(out, 'A').chirps).toEqual(unitOf(ref, 'A').chirps);
		expect(unitOf(out, 'A').satellite).toMatchObject({ choice: 'imerg', ran: 'imerg', chirpsDays: 0, imergDays: x.series[unitImergSeriesKey('A')]!.values.filter((v) => v !== null).length, fillFactors: null });
		// The IMERG as read, beside the unit's rain in the exports; only on the unit that reads it.
		expect(col(out, 'rain_imerg', 'A')).toEqual(x.series[unitImergSeriesKey('A')]!.values);
		expect(col(out, 'rain_imerg', 'B')).toBeUndefined();
		expect(out.summary.warnings.some((w) => /"Unit A" reads IMERG as its satellite rain/.test(w))).toBe(true);
	});

	it('a CHIRPS driver and a station’s pairing read the chosen rain too', () => {
		const x = catchment({ satelliteUnits: { A: 'imergThenChirps', B: 'chirpsThenImerg' }, station: true, chirpsUnits: { A: { correction: 'raw' } } });
		const out = runModel(x);
		const a = unitSatellite(x.settings, x.series, 'A')!.series!;
		const b = unitSatellite(x.settings, x.series, 'B')!.series!;
		const ref = runModel(swapped(swapped(x, 'A', a), 'B', b));
		expect(col(out, 'rain_unit', 'A')).toEqual(col(ref, 'rain_unit', 'A'));
		expect(col(out, 'rain_unit', 'B')).toEqual(col(ref, 'rain_unit', 'B'));
		expect(out.summary.stations).toEqual(ref.summary.stations);
		expect(unitOf(out, 'A').chirpsChoice).toBe('raw');
	});

	it('a choice with no IMERG in the input runs on CHIRPS, to the bit, and warns', () => {
		const x = catchment({ satelliteUnits: { A: 'imerg' }, imerg: false });
		const out = runModel(x);
		const ref = runModel(catchment({ imerg: false }));
		expect(col(out, 'rain_unit', 'A')).toEqual(col(ref, 'rain_unit', 'A'));
		expect(unitOf(out, 'A').satellite).toMatchObject({ choice: 'imerg', ran: 'chirps' });
		expect(col(out, 'rain_imerg', 'A')).toBeUndefined();
		expect(out.summary.warnings.some((w) => /"Unit A": its satellite rain is IMERG, but the run has no IMERG for it/.test(w))).toBe(true);
	});

	it('IMERG from 1998, CHIRPS before it: IMERG, gaps from CHIRPS covers the whole run, the CHIRPS days at the IMERG level', () => {
		const x = catchment({ satelliteUnits: { A: 'imergThenChirps' } });
		// IMERG over the last three years only.
		const late = toEpochDay('2018-01-01') - D0;
		(x.series as Record<string, DailySeries>)[unitImergSeriesKey('A')] = { startDate: fromEpochDay(D0 + late), values: rainOf(0.5, 3).slice(late) };
		const out = runModel(x);
		const s = unitOf(out, 'A').satellite!;
		expect(s.imergFrom).toBe('2018-01-01');
		expect(s.chirpsDays).toBe(late);
		// Three years in common: CHIRPS is brought to IMERG's level (IMERG is 0.5 ÷ 0.7 of it, shifted by two days) month by
		// month, and no run day of A falls to the catchment's rain.
		expect(s.fillFactors).toHaveLength(12);
		for (const k of s.fillFactors!) expect(k).toBeGreaterThan(0.5), expect(k).toBeLessThan(0.9);
		// February has 85 shared days in three years, under the 90-day sample: it takes the whole overlap's ratio.
		expect(s.fillPooledMonths).toEqual([2]);
		expect(unitOf(out, 'A').days.catchment).toBe(0);
	});
});

describe('the model’s own checks', () => {
	it('every invariant holds, and a resumed run is the uninterrupted one', () => {
		const x = catchment({ satelliteUnits: { A: 'imerg', B: 'chirpsThenImerg' }, station: true });
		expect(checkInvariants(x, runModel(x))).toBeNull();
		expect(checkResume(x, Math.floor(DAYS / 2))).toBeNull();
	});
});

describe('the fit', () => {
	it('records the choice, so changing it reads "Forcing changed since fit"', () => {
		const out = runModel(catchment({ satelliteUnits: { A: 'imerg' } }));
		const fp = unitRainFingerprintOfSummary(out.summary.unitRain, out.summary.stations);
		expect(fp!.units.find((u) => u.nodeId === 'A')!.satellite).toBe('imerg');
		expect(fp!.units.find((u) => u.nodeId === 'B')!.satellite).toBeUndefined();
		const before = unitRainFingerprintOfSummary(runModel(catchment()).summary.unitRain, null);
		expect(unitRainFingerprintChanged(fp, before)).toBe(true);
		expect(unitRainFingerprintChanged(fp, fp)).toBe(false);
		// The same from the recipes, as a fit records it.
		const fromRecipes = unitRainFingerprint({ mode: 'perUnit', satelliteUnits: { A: 'imerg' } }, [{ nodeId: 'A', rule: 'unitChirps', hasGauge: false, gaugeMapFactor: null, gaugeMapOwnFactor: null, gaugeMapClamped: false, gaugeMapOutsideBand: false, chirps: null }]);
		expect(fromRecipes!.units[0]!.satellite).toBe('imerg');
		// The settings alone: another choice than the fit's units read is a change.
		const x = catchment({ satelliteUnits: { A: 'imerg' } });
		const settings = prepareRun(x).settings;
		const record = fitRecordFromReport(calibrate(x, { budget: 6, seed: 1 }), { settings, validate: false, validationRecord: null, engineVersion: 'test', fittedAt: '2026-12-09T00:00:00Z' });
		expect(record.forcing!.unitRain!.units.find((u) => u.nodeId === 'A')!.satellite).toBe('imerg');
		const status = (c: UnitRainSettings['satelliteUnits']) => fitRecordStatus({ ...settings, unitRain: { ...settings.unitRain!, satelliteUnits: c } }, record).forcingChanged;
		expect(status({ A: 'imerg' })).toBe(false);
		expect(status({ A: 'chirpsThenImerg' })).toBe(true);
		expect(status(null)).toBe(true);
	});
});

describe('a unit’s IMERG under scenarios, the sensitivity and the ensemble (engine ≥ 1.126.0)', () => {
	it('series.scale on a unit’s CHIRPS moves its IMERG over the same dates, so an IMERG unit’s rain moves too', () => {
		const x = catchment({ satelliteUnits: { A: 'imerg' } });
		const r = applyScenario(x, [{ op: 'series.scale', kind: 'rain_chirps_mm@A', factor: 1.5, from: '2016-01-01', to: '2016-12-31' }]);
		expect(r.problems).toEqual([]);
		const before = x.series[unitImergSeriesKey('A')]!.values;
		const after = r.input.series[unitImergSeriesKey('A')]!.values;
		const at = (day: string) => toEpochDay(day) - D0;
		expect(after[at('2016-01-01')]).toBe(before[at('2016-01-01')]! * 1.5);
		expect(after[at('2016-12-31')]).toBe(before[at('2016-12-31')]! * 1.5);
		expect(after[at('2015-12-31')]).toBe(before[at('2015-12-31')]);
		expect(after[at('2017-01-01')]).toBe(before[at('2017-01-01')]);
		// B's IMERG is B's: untouched.
		expect(r.input.series[unitImergSeriesKey('B')]).toBe(x.series[unitImergSeriesKey('B')]);
		// The positive control: the scenario's rain on A is the base's × 1.5 in 2016.
		const base = runModel(x);
		const scen = runModel(r.input);
		const sum = (v: readonly (number | null)[] | undefined) => (v ?? []).slice(at('2016-01-01'), at('2017-01-01')).reduce<number>((a, b) => a + (b ?? 0), 0);
		expect(sum(col(scen, 'rain_imerg', 'A'))).toBeCloseTo(1.5 * sum(col(base, 'rain_imerg', 'A')), 6);
	});

	it('the rain sensitivity scales a unit’s IMERG once, with its CHIRPS', () => {
		const x = catchment({ satelliteUnits: { A: 'imerg', B: 'chirpsThenImerg' } });
		const { plans } = sensitivityPlan(x, runModel(x), SENSITIVITY_RANGES);
		const rain = plans.find((p) => p.factor === 'rain')!;
		const k = rain.high.setting;
		const scaledIn = rain.high.adjust!(applyScenario(x, rain.high.ops).input);
		for (const id of ['A', 'B']) {
			const before = x.series[unitImergSeriesKey(id)]!.values;
			const after = scaledIn.series[unitImergSeriesKey(id)]!.values;
			const i = before.findIndex((v) => (v ?? 0) > 0);
			expect(after[i]).toBeCloseTo(before[i]! * k, 9);
		}
	});
});

describe('a unit’s IMERG in the ensemble’s CHIRPS-only members (engine ≥ 1.126.0)', () => {
	it('carries the base run’s §2.4b factors, as the unit’s CHIRPS does, when the unit levels by them', () => {
		const x = catchment({ satelliteUnits: { A: 'imerg' } });
		// A without a MAP levels its satellite rain by the catchment's §2.4b factors (rule 3 without k_unit).
		x.model.nodes = x.model.nodes.map((n) => (n.id === 'A' ? { ...n, mapMm: null, mapSource: null } : n));
		x.settings = { ...x.settings, chirpsBiasCorrection: 'monthly' };
		(x.series as Record<string, DailySeries>).rain_chirps_mm = { startDate: START, values: rainOf(0.8, 0) };
		const ctx = ensembleContext(x, resolveEnsembleOptions(x, { members: 30, rainSources: ['chirps'] }).options, false);
		const member = ctx.chirps!.series as Record<string, DailySeries>;
		const ratio = (key: string) => {
			const b = (x.series as Record<string, DailySeries>)[key]!.values;
			return member[key]!.values.map((v, i) => ((b[i] ?? 0) > 0 ? v! / b[i]! : null));
		};
		const chirps = ratio('rain_chirps_mm@A');
		const imerg = ratio(unitImergSeriesKey('A'));
		// Both moved by the same factor of each day's month; the factors are not all 1 (the positive control).
		const byMonth = (r: (number | null)[]) => {
			const out = new Map<number, number>();
			r.forEach((v, i) => v !== null && out.set(monthOfEpochDay(D0 + i), v));
			return out;
		};
		const c = byMonth(chirps);
		const m = byMonth(imerg);
		expect([...c.values()].some((v) => Math.abs(v - 1) > 1e-6)).toBe(true);
		for (const [month, f] of m) expect(f).toBeCloseTo(c.get(month)!, 9);
	});
});

describe('a unit’s IMERG versions in its summary (for the run’s data credits)', () => {
	it('copies its input series’ provenance version; absent when the input names none', () => {
		const x = catchment({ satelliteUnits: { A: 'imerg' } });
		const key = unitImergSeriesKey('A');
		(x.series as Record<string, DailySeries>)[key] = { ...x.series[key]!, provenance: { product: 'IMERG (Final, else Late)', version: 'Final V07, Late V08' } };
		expect(unitOf(runModel(x), 'A').satellite?.imergVersions).toBe('Final V07, Late V08');
		expect(unitOf(runModel(catchment({ satelliteUnits: { A: 'imerg' } })), 'A').satellite).not.toHaveProperty('imergVersions');
	});
});
