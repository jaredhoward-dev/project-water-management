// Calibration zones and the stepwise fit (engine 1.106.0, issue #555,
// docs/model.md §2.10n): each ticked gauge's land units on their own GR4J
// parameters, fitted upstream first.
import { describe, expect, it } from 'vitest';
import { COVERAGE_SLOWDOWN } from '../testing/coverageSlowdown';
import { toEpochDay } from '../calendar';
import { gaugeSeriesKey, type Gr4jSettings, type ModelInput, type NetworkNode } from '../project';
import { mergeSettings } from '../prepare';
import { Rng } from '../random';
import { runModel, runModelChecked } from '../run';
import { sameOutput } from '../testing/invariants';
import type { Gr4jParams } from '../runoff/params';
import { calibrate, prepareCalibration, zoneNote } from './calibrate';
import { applyStepwise, calibrateStepwise, zoneFitPlan } from './stepwise';
import {
	calibrationZoneError,
	calibrationZonesError,
	newCalibrationZone,
	resolveZones,
	sanitizeCalibrationZones,
	spannedWaterYears,
	zoneCalibrationSettings,
	zoneCompleteWaterYears,
	zoneCoverageNotes,
	type CalibrationZone
} from './zones';

const apan = [150, 180, 200, 210, 180, 150, 100, 60, 40, 40, 60, 100];
const node = (over: Partial<NetworkNode>): NetworkNode => ({
	id: 'x',
	name: 'x',
	kind: 'farm',
	downstreamNodeId: null,
	sortOrder: 0,
	areaKm2: 0,
	pctUpstreamToDam: 0,
	pctRunoffToDam: 0,
	damCapacityM3: 0,
	damInitialPct: 0,
	damMinPct: 0,
	divertCapacityM3Day: 0,
	irrigationEfficiency: 1,
	returnFlowFraction: 0,
	damAreaFullM2: 0,
	damAreaExponent: 0.7,
	damSeepagePerDay: 0,
	...over
});

function rain(days: number, start: string, seed: number): number[] {
	const rng = new Rng(seed);
	const d0 = toEpochDay(start);
	return Array.from({ length: days }, (_, t) => {
		const m = new Date((d0 + t) * 86_400_000).getUTCMonth() + 1;
		const wet = [5, 6, 7, 8, 9].includes(m) ? 0.35 : 0.08;
		return rng.bool(wet) ? Math.round(rng.logFloat(0.5, rng.bool(0.05) ? 150 : 40) * 10) / 10 : 0;
	});
}

const START = '1990-10-01';
const DAYS = Math.round(6 * 365.25);
/** The upstream zone's truth (farm A, above the weir H) and the outlet zone's (farm B), far apart. */
const TRUTH_H: Gr4jParams = { x1: 900, x2: 0, x3: 220, x4: 3.1 };
const TRUTH_G: Gr4jParams = { x1: 220, x2: 0, x3: 50, x4: 1.3 };
const START_P: Gr4jSettings = { x1: 350, x2: 0, x3: 90, x4: 1.7, warmupDays: 365 };

const zone = (nodeId: string, over: Partial<CalibrationZone> = {}): CalibrationZone => ({ ...newCalibrationZone(nodeId), enabled: true, ...over });

/**
 * Farm A (40 km²) drains to the weir H, which drains to the outlet G; farm B
 * (60 km²) and farm C (20 km², on the bare gauge K) drain to G. Per unit flow
 * generation on the catchment rain (each unit with its own wetter or drier
 * gauge, so the zones see different rain). H's and G's records are the truth:
 * A on TRUTH_H, B and C on TRUTH_G.
 */
function network(): ModelInput {
	const base = rain(DAYS, START, 11);
	const scaled = (k: number) => ({ startDate: START, values: base.map((v) => v * k) });
	const input: ModelInput = {
		settings: { runoffModel: 'gr4j', apanMm: apan as never, gr4j: { ...TRUTH_G, warmupDays: 365 }, unitRain: { mode: 'perUnit' } },
		model: {
			nodes: [
				node({ id: 'G', name: 'Outlet', kind: 'gauge' }),
				node({ id: 'H', name: 'Weir', kind: 'gauge', downstreamNodeId: 'G', sortOrder: 1 }),
				node({ id: 'K', name: 'Bare gauge', kind: 'gauge', downstreamNodeId: 'G', sortOrder: 2 }),
				node({ id: 'A', name: 'Farm A', downstreamNodeId: 'H', areaKm2: 40, sortOrder: 3 }),
				node({ id: 'B', name: 'Farm B', downstreamNodeId: 'G', areaKm2: 60, sortOrder: 4 }),
				node({ id: 'C', name: 'Farm C', downstreamNodeId: 'K', areaKm2: 20, sortOrder: 5 })
			],
			crops: [],
			cropAreas: [],
			transfers: []
		},
		series: {
			rain_catchment_mm: { startDate: START, values: base },
			'rain_catchment_mm@A': scaled(1.4),
			'rain_catchment_mm@B': scaled(0.8),
			'rain_catchment_mm@C': scaled(0.9)
		}
	};
	const truth = runModel({ ...input, settings: { ...input.settings, calibrationZones: [zone('H', { gr4j: TRUTH_H })] } });
	const at = (nodeId: string | null, key: string) => truth.series.find((s) => s.nodeId === nodeId && s.key === key)!.values;
	input.series[gaugeSeriesKey('flow_observed_m3s', 'H')] = { startDate: START, values: at('H', 'outflow').map((q) => q / 86_400) };
	input.series.flow_observed_m3s = { startDate: START, values: at(null, 'simulated_outflow').map((q) => q / 86_400) };
	input.settings.gr4j = { ...START_P };
	return input;
}
const withZones = (input: ModelInput, zones: CalibrationZone[] | null | undefined, over: Partial<ModelInput['settings']> = {}): ModelInput => ({
	...input,
	settings: { ...input.settings, calibrationZones: zones as never, ...over }
});
const unitRunoff = (out: ReturnType<typeof runModel>, id: string) => out.series.find((s) => s.nodeId === id && s.key === 'runoff_natural')!.values;

describe('calibration zone settings', () => {
	it('absent, null, [] and every row unticked read as no zone; a stored list is sanitised', () => {
		expect(mergeSettings({}, []).calibrationZones).toBeUndefined();
		expect(mergeSettings({ calibrationZones: [] } as never, []).calibrationZones).toBeUndefined();
		expect(mergeSettings({ calibrationZones: null } as never, []).calibrationZones).toBeUndefined();
		const warnings: string[] = [];
		const z = sanitizeCalibrationZones(
			[{ nodeId: 'H', enabled: true, gr4j: { x1: 5, x2: 0, x3: 1, x4: 1 } }, { nodeId: 'H', enabled: false }, { enabled: true }, { nodeId: 'K', enabled: 'yes', calibrationStart: 'soon', calibrationFlowKind: 'flow_logger_m3s' }],
			warnings
		);
		expect(z.map((x) => [x.nodeId, x.enabled, x.gr4j, x.calibrationStart, x.calibrationFlowKind])).toEqual([
			['H', true, null, null, null],
			['K', false, null, null, 'flow_logger_m3s']
		]);
		expect(warnings).toHaveLength(3);
		expect(warnings[0]).toMatch(/X1 must be 10–3000 mm/);
		// An unticked row's bad fields don't warn: it changes nothing a run does.
		const quiet: string[] = [];
		sanitizeCalibrationZones([{ nodeId: 'H', enabled: false, gr4j: { x1: 5, x2: 0, x3: 1, x4: 1 }, calibrationExclusions: [{ waterYear: 'x' }] }], quiet);
		expect(quiet).toEqual([]);
	});

	it('refuses a row that is gone, not a gauge or the outlet, and a repeat; the site and below it are allowed (engine 1.110.0)', () => {
		const { nodes } = network().model;
		expect(calibrationZoneError(nodes, null, 'gone')).toMatch(/no longer in the model/);
		expect(calibrationZoneError(nodes, null, 'A')).toMatch(/not a gauge/);
		expect(calibrationZoneError(nodes, null, 'G')).toMatch(/is the outlet/);
		// Calibration locations are equals (issue #659): a row may be the headline's own gauge, or lie below it.
		expect(calibrationZoneError(nodes, 'H', 'H')).toBeNull();
		const below = [...nodes, node({ id: 'L', name: 'Low weir', kind: 'gauge', downstreamNodeId: 'G' })].map((n) => (n.id === 'H' ? { ...n, downstreamNodeId: 'L' } : n));
		expect(calibrationZoneError(below, 'H', 'L')).toBeNull();
		expect(calibrationZoneError(nodes, null, 'H')).toBeNull();
		expect(calibrationZonesError(nodes, null, [zone('H'), zone('H', { enabled: false })])).toMatch(/two rows/);
		expect(calibrationZonesError(nodes, null, [{ nodeId: 'A', enabled: false }])).toBeNull();
		expect(calibrationZonesError(nodes, null, [{ nodeId: 'A', enabled: true }])).toMatch(/not a gauge/);
	});

	it('assigns each land unit to the first ticked gauge below it, upstream first, the rest to the site', () => {
		const input = network();
		const s = mergeSettings(withZones(input, [zone('K'), zone('H', { gr4j: TRUTH_H })]).settings, []);
		const a = resolveZones(input.model.nodes, s, START_P, [])!;
		// Neither drains through the other: by name.
		expect(a.zones.map((z) => [z.nodeId, z.units, z.fitted])).toEqual([
			['K', ['C'], false],
			['H', ['A'], true]
		]);
		expect(a.primaryUnits).toEqual(['B']);
		// A gauge above another comes first.
		const chain = input.model.nodes.map((n) => (n.id === 'K' ? { ...n, downstreamNodeId: 'H' } : n));
		expect(resolveZones(chain, s, START_P, [])!.zones.map((z) => [z.nodeId, z.units])).toEqual([
			['K', ['C']],
			['H', ['A']]
		]);
		// Unticking merges into the next ticked gauge down: with K off, C is in the site's zone.
		const off = mergeSettings(withZones(input, [zone('K', { enabled: false }), zone('H')]).settings, []);
		expect(resolveZones(chain, off, START_P, [])!.zones.map((z) => [z.nodeId, z.units])).toEqual([['H', ['A', 'C']]]);
	});

	it('settings without unitRain (the retired Fragmentation) apply the ticked rows as Per unit does (engine ≥ 1.109.0)', () => {
		const input = network();
		const warnings: string[] = [];
		const perWarnings: string[] = [];
		const s = mergeSettings(withZones(input, [zone('H', { gr4j: TRUTH_H })], { unitRain: null }).settings, []);
		const per = mergeSettings(withZones(input, [zone('H', { gr4j: TRUTH_H })]).settings, []);
		expect(resolveZones(input.model.nodes, s, START_P, warnings)).toEqual(resolveZones(input.model.nodes, per, START_P, perWarnings));
		expect(warnings).toEqual(perWarnings);
		expect(warnings.some((w) => /need Per unit/.test(w))).toBe(false);
	});

	it('a zone fit reads the zone’s own window, exclusions, record and start parameters', () => {
		const s = mergeSettings(
			withZones(network(), [zone('H', { calibrationStart: '1991-10-01', calibrationEnd: '1994-09-30', calibrationExclusions: [{ waterYear: 1992, reason: 'weir rebuilt' }], gr4j: TRUTH_H, qualityFlags: { suspect: 'include' } })]).settings,
			[]
		);
		const v = zoneCalibrationSettings(s, 'H');
		expect([v.calibrationSiteNodeId, v.calibrationStart, v.calibrationEnd, v.calibrationExclusions.length, v.qualityFlags.suspect, v.gr4j.x1, v.gr4j.warmupDays]).toEqual(['H', '1991-10-01', '1994-09-30', 1, 'include', 900, 365]);
		expect(zoneCalibrationSettings(s, null)).toBe(s);
		expect(() => zoneCalibrationSettings(s, 'K')).toThrow(/no calibration location/);
	});

	it('coverage: complete water years scored, the span of a record, and the notes', () => {
		const d0 = toEpochDay('2000-10-01');
		const year = Array.from({ length: 365 }, (_, t) => t);
		expect(zoneCompleteWaterYears('2000-10-01', [...year, ...year.slice(0, 300).map((t) => t + 365)])).toEqual([2000]);
		expect(d0).toBeGreaterThan(0);
		expect(spannedWaterYears('2021-05-01', '2023-09-30')).toBe(2);
		expect(spannedWaterYears('2021-10-01', '2023-09-29')).toBe(1);
		expect(spannedWaterYears(null, '2023-09-30')).toBe(0);
		expect(zoneCoverageNotes('Weir', 1, false)).toHaveLength(2);
		expect(zoneCoverageNotes('Weir', 2, true)).toEqual([]);
	});
});

describe('runs under calibration zones', () => {
	it('no ticked zone runs bit-identically to no zones at all (absent, [], unticked rows)', () => {
		const input = network();
		const bare = runModel(input);
		for (const z of [null, [], [zone('H', { enabled: false, gr4j: TRUTH_H })]]) expect(sameOutput(bare, runModel(withZones(input, z as never))), JSON.stringify(z)).toBe(true);
		expect(bare.summary.unitRain?.zones).toBeUndefined();
	});

	it('a ticked zone runs its units on its parameters and the rest on settings.gr4j; the summary says so', () => {
		const input = network();
		const bare = runModel(input);
		const zoned = runModel(withZones(input, [zone('H', { gr4j: TRUTH_H })]));
		expect(unitRunoff(zoned, 'B')).toEqual(unitRunoff(bare, 'B'));
		expect(unitRunoff(zoned, 'C')).toEqual(unitRunoff(bare, 'C'));
		expect(unitRunoff(zoned, 'A')).not.toEqual(unitRunoff(bare, 'A'));
		// A on TRUTH_H is the run with TRUTH_H everywhere, unit by unit.
		const all = runModel({ ...input, settings: { ...input.settings, gr4j: { ...TRUTH_H, warmupDays: 365 } } });
		expect(unitRunoff(zoned, 'A')).toEqual(unitRunoff(all, 'A'));
		expect(zoned.summary.unitRain?.zones).toEqual([
			{ nodeId: 'H', name: 'Weir', units: ['A'], params: TRUTH_H, fitted: true, kind: 'gauge', borrowed: [], rest: [] },
			{ nodeId: null, name: 'Outlet', units: ['B', 'C'], params: { x1: 350, x2: 0, x3: 90, x4: 1.7 }, fitted: true, kind: 'outlet', headline: true, borrowed: [], rest: [] }
		]);
		// Each unit's parameter source (engine 1.110.0, issue #659).
		expect(zoned.summary.unitRain?.paramSource).toEqual({ A: { from: 'H', how: 'zone' }, B: { from: null, how: 'zone' }, C: { from: null, how: 'zone' } });
	});

	it('the run’s self-checks pass with a zone’s X1 far above the site’s (the store cap is each unit’s zone’s X1)', () => {
		const input = withZones(network(), [zone('H', { gr4j: { x1: 2500, x2: 0, x3: 220, x4: 3.1 } })], { gr4j: { x1: 100, x2: 0, x3: 50, x4: 1.3, warmupDays: 365 } });
		const out = runModelChecked(input);
		expect(out.summary.verification?.passed, JSON.stringify(out.summary.verification)).toBe(true);
		expect(Math.max(...out.series.find((x) => x.nodeId === null && x.key === 'production_store')!.values)).toBeGreaterThan(100);
		expect(out.summary.warnings.some((w) => /^Calibration zones: 1 land unit ran on a calibration zone’s own GR4J parameters/.test(w))).toBe(true);
	});

	it('the exchange series follows a zone’s X2 only when the zone has land units', () => {
		// Farm C moved off the bare gauge K, so K's zone has no land unit.
		const net = network();
		const input = { ...net, model: { ...net.model, nodes: net.model.nodes.map((n) => (n.id === 'C' ? { ...n, downstreamNodeId: 'G' } : n)) } };
		const has = (z: CalibrationZone[]) => runModel(withZones(input, z)).series.some((x) => x.key === 'exchange');
		expect(has([zone('H', { gr4j: { ...TRUTH_H, x2: -0.5 } })])).toBe(true);
		expect(has([zone('K', { gr4j: { ...TRUTH_H, x2: -0.5 } })])).toBe(false);
	});

	it('a zone with no parameters yet runs on the catchment’s, with a warning; settings without unitRain run the zones too', () => {
		const input = network();
		const bare = runModel(input);
		const unfitted = runModel(withZones(input, [zone('H')]));
		expect(unitRunoff(unfitted, 'A')).toEqual(unitRunoff(bare, 'A'));
		expect(unfitted.summary.warnings.some((w) => /"Weir" has no parameters of its own yet/.test(w))).toBe(true);
		// No unitRain stored (a project once on Fragmentation): the zones apply, as under Per unit (engine ≥ 1.109.0).
		const frag = withZones(input, null, { unitRain: null });
		const fragZoned = runModel(withZones(frag, [zone('H', { gr4j: TRUTH_H })]));
		expect(JSON.stringify(fragZoned)).toBe(JSON.stringify(runModel(withZones(input, [zone('H', { gr4j: TRUTH_H })]))));
	});
});

describe('the stepwise fit', () => {
	it('without a ticked zone it is one step, calibrate() itself to the bit', () => {
		const input = network();
		expect(zoneFitPlan(input)).toBeNull();
		const one = calibrate(input, { budget: 60, validate: false, seed: 2 });
		const step = calibrateStepwise(withZones(input, []), { budget: 60, validate: false, seed: 2 });
		expect(step.steps).toHaveLength(1);
		expect(step.steps[0]!.report).toEqual(one);
	});

	it('plans upstream first and refuses a zone, or a site, with no land unit', () => {
		const input = network();
		expect(zoneFitPlan(withZones(input, [zone('H')]))!.map((s) => [s.zoneNodeId, s.name, s.units])).toEqual([
			['H', 'Weir', ['A']],
			[null, 'Outlet', ['B', 'C']]
		]);
		const empty = { ...input, model: { ...input.model, nodes: input.model.nodes.map((n) => (n.id === 'A' ? { ...n, downstreamNodeId: 'G' } : n)) } };
		expect(() => zoneFitPlan(withZones(empty, [zone('H')]))).toThrow(/"Weir" has no land unit/);
		const allUp = { ...input, model: { ...input.model, nodes: input.model.nodes.map((n) => (n.id === 'B' || n.id === 'C' ? { ...n, downstreamNodeId: 'H' } : n)) } };
		expect(() => zoneFitPlan(withZones(allUp, [zone('H')]))).toThrow(/"Outlet" has no land unit in its group/);
		// An inner site whose own zone's units all drain beside it: its step's score couldn't move.
		const inner = { ...input, model: { ...input.model, nodes: [...input.model.nodes.map((n) => (n.id === 'H' ? { ...n, downstreamNodeId: 'S' } : n)), node({ id: 'S', name: 'Site weir', kind: 'gauge', downstreamNodeId: 'G', sortOrder: 6 })] } };
		expect(() => zoneFitPlan(withZones(inner, [zone('H')], { calibrationSiteNodeId: 'S' }))).toThrow(/drains through it/);
		// With a unit of its own above it, it fits.
		const own = { ...inner, model: { ...inner.model, nodes: inner.model.nodes.map((n) => (n.id === 'C' ? { ...n, downstreamNodeId: 'S' } : n)) } };
		// The site is its own location since engine 1.110.0 (normalizeCalibrationLocations): the same units, by its gauge.
		expect(zoneFitPlan(withZones(own, [zone('H')], { calibrationSiteNodeId: 'S' }))!.map((s) => [s.zoneNodeId, s.units])).toEqual([
			['H', ['A']],
			['S', ['B', 'C']]
		]);
	});

	it('a zone fit moves only its own units and scores its own gauge', () => {
		const input = withZones(network(), [zone('H')]);
		const pb = prepareCalibration(input, [], undefined, 'H');
		expect([pb.siteNodeId, pb.zoneNodeId, pb.zoneUnits, pb.marPenalty]).toEqual(['H', 'H', ['A'], null]);
		const site = prepareCalibration(input);
		expect([site.siteNodeId, site.zoneNodeId, site.zoneUnits]).toEqual([null, null, ['B', 'C']]);
		// B and C don't reach the weir: their parameters can't change its score.
		const a = pb.simulate({ ...TRUTH_H });
		const b = prepareCalibration(withZones(network(), [zone('H')], { gr4j: { x1: 1500, x2: 0, x3: 400, x4: 6, warmupDays: 365 } }), [], undefined, 'H').simulate({ ...TRUTH_H });
		expect(Array.from(b)).toEqual(Array.from(a));
		expect(() => prepareCalibration(input, [], undefined, 'K')).toThrow(/no ticked calibration location/);
		// The truth reproduces the weir's record on every scored day.
		for (const t of pb.scoredDays) expect(a[t]).toBeCloseTo(pb.observed[t]!, 6);
	});

	it('recovers each zone’s true parameters, upstream first, and applies them as one', { timeout: 120_000 * COVERAGE_SLOWDOWN }, () => {
		const input = withZones(network(), [zone('H')]);
		const r = calibrateStepwise(input, { budget: 1200, validate: false, seed: 3 });
		expect(r.cancelled).toBe(false);
		expect(r.steps.map((s) => s.zoneNodeId)).toEqual(['H', null]);
		const [h, g] = r.steps.map((s) => s.report);
		expect(h!.siteNodeId).toBe('H');
		expect(h!.notes).toContain(zoneNote('Weir', 1));
		expect(g!.siteNodeId).toBeNull();
		for (const [rep, truth] of [
			[h!, TRUTH_H],
			[g!, TRUTH_G]
		] as const) {
			expect(rep.fit.scores.kgePrime).toBeGreaterThan(0.99);
			expect(Math.abs(rep.params.x1! - truth.x1) / truth.x1).toBeLessThan(0.1);
			expect(Math.abs(rep.params.x3! - truth.x3) / truth.x3).toBeLessThan(0.15);
			expect(Math.abs(rep.params.x4! - truth.x4)).toBeLessThan(0.3);
		}
		const applied = applyStepwise(mergeSettings(input.settings, []), r, (s) => ({ step: s.zoneNodeId }) as never);
		expect(applied.gr4j.x1).toBe(g!.params.x1);
		expect(applied.gr4j.warmupDays).toBe(365);
		expect(applied.calibrationZones![0]!.gr4j!.x1).toBe(h!.params.x1);
		expect(applied.fitRecord).toEqual({ step: null });
		expect(applied.calibrationZones![0]!.fitRecord).toEqual({ step: 'H' });
		// The applied settings run each zone at its fit's scores.
		const out = runModel({ ...input, settings: applied as unknown as ModelInput['settings'] });
		expect(out.summary.calibration?.nse).toBeGreaterThan(0.99);
	});

	it('a cancelled step stops the fit, and it is never applied', () => {
		const input = withZones(network(), [zone('H')]);
		const r = calibrateStepwise(input, { budget: 50, validate: false, seed: 1, onProgress: (p) => p.step === 1 && p.evaluations > 5 });
		expect(r.cancelled).toBe(true);
		expect(r.steps).toHaveLength(1);
		expect(() => applyStepwise(mergeSettings(input.settings, []), r, () => ({}) as never)).toThrow(/cancelled/);
	});

	it('warns at a ticked gauge with a short record or no dry year', () => {
		const input = withZones(network(), [zone('H', { calibrationStart: '1991-10-01', calibrationEnd: '1992-09-30' })]);
		const r = calibrate(input, { zone: 'H', budget: 30, seed: 1 });
		expect(r.notes.some((n) => /record at "Weir" has 1 complete water year/.test(n))).toBe(true);
		expect(r.notes.some((n) => /record at "Weir" has no dry year/.test(n))).toBe(true);
	});
});

describe('a location row’s window, read as the top level’s (round 4 H3, ER-45)', () => {
	it('a reversed window scores the whole record, warned, in the run and the fit alike', () => {
		const reversed = withZones(network(), [zone('H', { gr4j: TRUTH_H, calibrationStart: '1994-09-30', calibrationEnd: '1991-10-01' })]);
		const open = withZones(network(), [zone('H', { gr4j: TRUTH_H })]);
		const statsAt = (input: ModelInput) => runModel(input).summary.calibrationZones!.find((z) => z.siteNodeId === 'H')!;
		// The top level's reversed window has always read as none (prepare.ts): the gauge's row now reads the same.
		expect(statsAt(reversed).days).toBe(statsAt(open).days);
		expect(statsAt(reversed).days).toBeGreaterThan(1000);
		const { summary } = runModel(reversed);
		expect(summary.warningCodes!.find((c) => c.code === 'calibration.zone.windowReversed')!.params).toEqual({ node: 'H', start: '1994-09-30', end: '1991-10-01' });
		// The fit at the row scores the whole record too, as the run's statistics do, instead of refusing for no days.
		expect(prepareCalibration(reversed, [], undefined, 'H').scoredDays.length).toBe(prepareCalibration(open, [], undefined, 'H').scoredDays.length);
	});

	it('an impossible day is no bound, as at the top level, instead of failing the run', () => {
		const warnings: string[] = [];
		const [z] = sanitizeCalibrationZones([{ nodeId: 'H', enabled: true, calibrationStart: '1991-02-30', calibrationEnd: '0000-01-01' }], warnings);
		expect([z!.calibrationStart, z!.calibrationEnd]).toEqual([null, null]);
		expect(() => runModel(withZones(network(), [zone('H', { gr4j: TRUTH_H, calibrationStart: '1991-02-30' })]))).not.toThrow();
	});
});

describe('the zone warnings’ codes (Warnings page, issue #611)', () => {
	/** The run's coded zone warnings as [code, params], after checking each one's text is exactly one of its warnings. */
	const zoneCodes = (input: ModelInput): [string, unknown][] => {
		const { summary } = runModel(input);
		const coded = (summary.warningCodes ?? []).filter((c) => c.code.startsWith('calibration.zone.'));
		for (const c of coded) expect(summary.warnings, c.code).toContain(c.text);
		return coded.map((c) => [c.code, c.params]);
	};

	it('codes a row that is listed twice, has no gauge or isn’t a gauge, and the parts that read only the site’s zone', () => {
		const rows = [zone('H', { gr4j: TRUTH_H }), zone('H'), zone('A'), { enabled: true }] as never;
		expect(zoneCodes(withZones(network(), rows))).toEqual([
			['calibration.zone.duplicate', { node: 'H' }],
			['calibration.zone.noGauge', {}],
			['calibration.zone.unusable', { node: 'A', reason: '"Farm A" is not a gauge' }],
			['calibration.zone.siteOnlyElsewhere', { units: 1, zones: 1 }]
		]);
	});

	it('codes parameters out of bounds and a zone not fitted yet', () => {
		const rows = [zone('H', { gr4j: { x1: 5, x2: 0, x3: 90, x4: 1.7 } })];
		expect(zoneCodes(withZones(network(), rows))).toEqual([
			['calibration.zone.badParams', { node: 'H', reason: 'Production store capacity X1 must be 10–3000 mm' }],
			['calibration.zone.unfitted', { node: 'H', name: 'Weir' }],
			['calibration.zone.siteOnlyElsewhere', { units: 1, zones: 1 }]
		]);
	});

	it('codes zones that are not a list', () => {
		expect(zoneCodes(withZones(network(), 'H' as never))).toEqual([['calibration.zone.notList', {}]]);
	});
});
