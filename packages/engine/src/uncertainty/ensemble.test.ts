import { describe, expect, it } from 'vitest';
import { dayText, fromEpochDay, toEpochDay } from '../calendar';
import { ERA5L_SERIES_KEY, IMERG_SERIES_PREFIX, type ModelInput, type NetworkNode } from '../project';
import { prepareRun } from '../prepare';
import { Rng } from '../random';
import { runModel } from '../run';
import { GR4J_PARAMS } from '../runoff/params';
import { band, bandHolds, MIN_BAND_MEMBERS, quantileSorted } from './bands';
import {
	bandCoverage,
	ensembleContext,
	ensembleMembers,
	memberInput,
	memberMetrics,
	memberSupplyFraction,
	rejectReasons,
	resolveEnsembleOptions,
	runEnsemble,
	shiftPan,
	summariseEnsemble,
	type MemberMetrics,
	type MemberScores
} from './ensemble';
import { pairedNeedsRerun, pairedRefusal, runPairedEnsemble, summarisePaired } from './paired';
import { ENGINE_VERSION } from '../version';
import { latinHypercube } from './sample';
import { memberMismatches, pickCheckedMembers, sampleMismatches, verifyEnsemble, verifyPaired } from './verify';
import { diffEnsembleOptions, type AcceptanceThresholds } from './options';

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

/** Seasonal synthetic rain: wet winters, dry summers, the odd storm. */
function rain(days: number, start: string, seed: number): number[] {
	const rng = new Rng(seed);
	const d0 = toEpochDay(start);
	return Array.from({ length: days }, (_, t) => {
		const m = new Date((d0 + t) * 86_400_000).getUTCMonth() + 1;
		const wet = [5, 6, 7, 8, 9].includes(m) ? 0.35 : 0.08;
		return rng.bool(wet) ? Math.round(rng.logFloat(0.5, rng.bool(0.05) ? 150 : 40) * 10) / 10 : 0;
	});
}

const TRUTH = { x1: 420, x2: 0, x3: 85, x4: 2.1 };

/**
 * Two farms draining to a gauge; the gauge record is the model's own outflow
 * under TRUTH with multiplicative noise, the logger the same with other
 * noise; CHIRPS is the station rain × 0.9 with noise. Synthetic throughout.
 */
function synthetic(opts: { years?: number; params?: typeof TRUTH; dam?: boolean } = {}): ModelInput {
	const start = '1990-10-01';
	const days = Math.round((opts.years ?? 5) * 365.25);
	const r = rain(days, start, 7);
	const noise = new Rng(11);
	const input: ModelInput = {
		settings: {
			runoffModel: 'gr4j',
			apanMm: apan as never,
			gr4j: { ...TRUTH, warmupDays: 365 },
			ewrPragmaticM3PerDay: [9000, 9000, 6000, 4000, 4000, 5000, 8000, 12000, 15000, 15000, 12000, 10000] as never
		},
		model: {
			nodes: [
				node({ id: 'G', name: 'Gauge', kind: 'gauge' }),
				node({ id: 'F1', name: 'Farm one', downstreamNodeId: 'G', areaKm2: 25 }),
				node({
					id: 'F2',
					name: 'Farm two',
					downstreamNodeId: 'G',
					areaKm2: 15,
					...(opts.dam ? { pctRunoffToDam: 1, damCapacityM3: 2e6, damInitialPct: 0, damAreaFullM2: 4e5 } : {})
				})
			],
			crops: [],
			cropAreas: [],
			transfers: []
		},
		series: {
			rain_catchment_mm: { startDate: start, values: r },
			rain_chirps_mm: { startDate: start, values: r.map((v) => Math.round(v * 0.9 * noise.float(0.7, 1.3) * 10) / 10) }
		}
	};
	const flow = runModel(input).series.find((s) => s.key === 'simulated_outflow')!.values;
	input.series.flow_observed_m3s = { startDate: start, values: flow.map((q) => (q / 86_400) * noise.float(0.85, 1.15)) };
	input.series.flow_logger_m3s = { startDate: start, values: flow.map((q, t) => (t % 3 === 0 ? null : (q / 86_400) * noise.float(0.8, 1.2))) };
	input.settings.gr4j = { ...(opts.params ?? TRUTH), warmupDays: 365 };
	return input;
}

/** FNV-1a (32-bit) of a value's JSON: a short pin of a whole result. */
function fingerprint(v: unknown): string {
	const text = JSON.stringify(v);
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return `${h.toString(16).padStart(8, '0')}:${text.length}`;
}

/** Loose enough that most members of the synthetic catchment pass. */
const LOOSE: Partial<AcceptanceThresholds> = { minSkill: 0.3, maxLowFlowBiasPct: 200 };

describe('Latin hypercube sample', () => {
	it('puts exactly one point in each of n strata of every dimension', () => {
		const n = 37;
		const rows = latinHypercube(n, 4, 5);
		for (let j = 0; j < 4; j++) {
			const strata = rows.map((r) => Math.floor(r[j]! * n)).sort((a, b) => a - b);
			expect(strata).toEqual(Array.from({ length: n }, (_, i) => i));
		}
	});

	it('is deterministic for a seed and differs across seeds', () => {
		expect(latinHypercube(20, 3, 9)).toEqual(latinHypercube(20, 3, 9));
		expect(latinHypercube(20, 3, 9)).not.toEqual(latinHypercube(20, 3, 10));
	});
});

describe('ensembleContext: a record with no day to judge a member on (ER-NEW-H4d)', () => {
	it('leaves out, refuses or throws on a record whose observed days all fall after the split, instead of rejecting every member judged on it', () => {
		const input = synthetic({ years: 4 });
		const logger = input.series.flow_logger_m3s!;
		// The logger starts in the last quarter of the record: every scored day is after the gauge record's midpoint.
		const late = { ...input, series: { ...input.series, flow_logger_m3s: { ...logger, values: logger.values.map((v, t) => (t < logger.values.length * 0.8 ? null : v)) } } };
		// By default it is left out, with a note, so the ensemble still runs on the gauge record.
		const { options, notes } = resolveEnsembleOptions(late, { members: 40 });
		expect(options.records).toEqual(['flow_observed_m3s']);
		expect(notes.some((n) => /logger record is not varied: it has no observed day before/.test(n))).toBe(true);
		expect(() => ensembleContext(late, options)).not.toThrow();
		// Asked for, it is refused when the ensemble is started, with words a user can act on.
		expect(() => resolveEnsembleOptions(late, { members: 40, records: ['flow_observed_m3s', 'flow_logger_m3s'] })).toThrow(/logger record has no observed day before .* to judge a member on/);
		// Options resolved on the whole record and run on the late one: the context refuses it rather than rejecting every member judged on it.
		const both = resolveEnsembleOptions(input, { members: 40 }).options;
		expect(both.records).toEqual(['flow_observed_m3s', 'flow_logger_m3s']);
		expect(() => ensembleContext(late, both)).toThrow(/logger record has no observed day before .* to judge a member on/);
	});
});

describe('resolveEnsembleOptions', () => {
	const input = synthetic({ years: 4 });

	it('varies the free parameters, the pan coefficient, the rain source and the record when the project has them', () => {
		const { options, notes } = resolveEnsembleOptions(input, { members: 40 });
		expect(options.dimensions.map((d) => (d.kind === 'param' ? d.key : d.kind))).toEqual(['x1', 'x3', 'x4', 'pan', 'rain', 'record']);
		expect(options.records).toEqual(['flow_observed_m3s', 'flow_logger_m3s']);
		expect(options.rainSources).toEqual(['recorded', 'chirps']);
		expect(options.bounds).toBe('typical');
		expect(options.thresholds).toEqual({ objective: 'kgePrime', minSkill: 0.5, wr2012MaxLevel: 'query', maxLowFlowBiasPct: 50 });
		expect(notes).toContain('The WR2012 check does not filter members: the project has no WR2012 reference.');
	});

	it('samples a range spanning a factor of ten or more log-uniformly, a narrower one linearly', () => {
		const wide = resolveEnsembleOptions(input, { members: 40, bounds: 'wide' }).options;
		const dim = (o: typeof wide, k: string) => o.dimensions.find((d) => d.kind === 'param' && d.key === k);
		const x1 = GR4J_PARAMS.find((p) => p.key === 'x1')!;
		expect(dim(wide, 'x1')).toEqual({ kind: 'param', key: 'x1', min: x1.min, max: x1.max, scale: 'log' });
		expect(dim(wide, 'x3')).toMatchObject({ scale: 'log' });
		expect(dim(wide, 'x4')).toMatchObject({ min: 0.5, max: 10, scale: 'log' });
		const typical = resolveEnsembleOptions(input, { members: 40, bounds: 'typical' }).options;
		expect(dim(typical, 'x4')).toMatchObject({ min: 1.1, max: 2.9, scale: 'linear' });
		expect(dim(typical, 'x1')).toMatchObject({ min: 100, max: 1200, scale: 'log' });
	});

	it('puts the primary record first: the one the run calibrates against', () => {
		const logger = { ...input, settings: { ...input.settings, calibrationFlowKind: 'flow_logger_m3s' as const } };
		expect(resolveEnsembleOptions(logger, { members: 40 }).options.records).toEqual(['flow_logger_m3s', 'flow_observed_m3s']);
	});

	it('does not vary the pan coefficient when GR4J runs on a monthly PE row, and says so (engine ≥ 0.31.0)', () => {
		const pe = { kind: 'monthly' as const, mm: [110, 130, 150, 160, 140, 115, 75, 45, 30, 30, 45, 75] as never, source: 'invented monthly PE' };
		const monthly = { ...input, settings: { ...input.settings, pe } };
		for (const req of [{ members: 40 }, { members: 40, panOffset: 0.1 }]) {
			const { options, notes } = resolveEnsembleOptions(monthly, req);
			expect(options.panOffset).toBe(0);
			expect(options.dimensions.some((d) => d.kind === 'pan')).toBe(false);
			expect(notes.join(' ')).toMatch(/pan coefficient is not varied: GR4J’s potential evaporation comes from the monthly PE row/);
			// Every member runs the monthly row unshifted.
			const ctx = ensembleContext(monthly, options);
			for (const m of ensembleMembers(options, ctx.startParams)) {
				expect(m.panOffset).toBe(0);
				expect(memberInput(ctx, m).settings.pe).toEqual(pe);
			}
		}
		// Positive control: under pan × A-pan the default varies it, with no such note.
		const pan = resolveEnsembleOptions(input, { members: 40 });
		expect(pan.options.panOffset).toBeGreaterThan(0);
		expect(pan.options.dimensions.some((d) => d.kind === 'pan')).toBe(true);
		expect(pan.notes.join(' ')).not.toMatch(/monthly PE row/);
	});

	it('refuses what the project cannot run', () => {
		expect(() => resolveEnsembleOptions(input, { members: 29 })).toThrow(/members must be/);
		expect(() => resolveEnsembleOptions(input, { members: 1001 })).toThrow(/members must be/);
		expect(() => resolveEnsembleOptions(input, { free: ['nope'] })).toThrow(/not a gr4j parameter/);
		expect(() => resolveEnsembleOptions(input, { panOffset: 0.5 })).toThrow(/pan offset/);
		const noChirps = { ...input, series: { ...input.series, rain_chirps_mm: undefined } };
		expect(() => resolveEnsembleOptions(noChirps, { rainSources: ['chirps'] })).toThrow(/CHIRPS-only rain source is not available/);
		const noFlow = { ...input, series: { rain_catchment_mm: input.series.rain_catchment_mm } };
		expect(() => resolveEnsembleOptions(noFlow)).toThrow(/needs an observed flow record/);
	});
});

describe('the sample', () => {
	const input = synthetic({ years: 4 });
	const { options } = resolveEnsembleOptions(input, { members: 60, bounds: 'wide' });
	const ctx = ensembleContext(input, options);
	const members = ensembleMembers(options, ctx.startParams);

	it('starts with the run itself: its own parameters, no pan shift, its rain and record', () => {
		expect(members[0]).toEqual({ index: 0, reference: true, params: { ...TRUTH }, panOffset: 0, rain: 'recorded', record: 'flow_observed_m3s' });
		expect(members).toHaveLength(61);
	});

	it('keeps every sampled value inside its bounds and splits categories evenly', () => {
		for (const d of options.dimensions) {
			if (d.kind === 'param') for (const m of members.slice(1)) expect(m.params[d.key]).toBeGreaterThanOrEqual(d.min), expect(m.params[d.key]).toBeLessThanOrEqual(d.max);
			if (d.kind === 'pan') for (const m of members.slice(1)) expect(Math.abs(m.panOffset)).toBeLessThanOrEqual(d.max);
		}
		const count = (f: (m: (typeof members)[number]) => boolean) => members.slice(1).filter(f).length;
		expect(count((m) => m.rain === 'chirps')).toBe(30);
		expect(count((m) => m.record === 'flow_logger_m3s')).toBe(30);
		expect(members.slice(1).every((m) => m.params.x2 === 0)).toBe(true);
	});

	it('keeps member 0 on the run’s own rain even when only CHIRPS is sampled', () => {
		const only = resolveEnsembleOptions(input, { members: 30, rainSources: ['chirps'] }).options;
		const m = ensembleMembers(only, ctx.startParams);
		expect(m[0]!.rain).toBe('recorded');
		expect(m.slice(1).every((x) => x.rain === 'chirps')).toBe(true);
	});

	it('is the same for the same seed and differs for another', () => {
		expect(ensembleMembers(options, ctx.startParams)).toEqual(members);
		expect(ensembleMembers({ ...options, seed: 2 }, ctx.startParams)).not.toEqual(members);
	});

	it('shifts the pan coefficient inside the FAO-56 range, never away from an out-of-range project value', () => {
		expect(shiftPan([0.7, 0.8, 0.4], 0.1)).toEqual([0.7999999999999999, 0.85, 0.5]);
		expect(shiftPan([0.7, 0.4], -0.1)).toEqual([0.6, 0.35]);
		expect(shiftPan([0.9], 0.1)).toEqual([0.9]);
	});
});

describe('acceptance filters', () => {
	const t: AcceptanceThresholds = { objective: 'kgePrime', minSkill: 0.5, wr2012MaxLevel: 'query', maxLowFlowBiasPct: 50 };
	const s = (over: Partial<MemberScores>): MemberScores => ({ skill: 0.7, lowFlowBiasPct: 10, wr2012Level: null, wr2012MarMm3: null, wr2012InBand: null, ...over });

	it('keeps a member passing every check', () => {
		expect(rejectReasons(t, s({}))).toEqual([]);
		expect(rejectReasons(t, s({ skill: 0.5, lowFlowBiasPct: -50, wr2012Level: 'query' }))).toEqual([]);
	});
	it('rejects on the skill score, including one that cannot be computed', () => {
		expect(rejectReasons(t, s({ skill: 0.49 }))).toEqual(['skill']);
		expect(rejectReasons(t, s({ skill: null }))).toEqual(['skill']);
	});
	it('rejects on the WR2012 flag and the MAR band; "unusable" switches the check off', () => {
		expect(rejectReasons(t, s({ wr2012Level: 'unusable' }))).toEqual(['wr2012']);
		expect(rejectReasons({ ...t, wr2012MaxLevel: 'note' }, s({ wr2012Level: 'query' }))).toEqual(['wr2012']);
		expect(rejectReasons(t, s({ wr2012Level: 'ok', wr2012InBand: false }))).toEqual(['wr2012']);
		expect(rejectReasons({ ...t, wr2012MaxLevel: 'unusable' }, s({ wr2012Level: 'unusable', wr2012InBand: false }))).toEqual([]);
	});
	it('rejects on the low-flow bias either way, and one that cannot be computed; null switches it off', () => {
		expect(rejectReasons(t, s({ lowFlowBiasPct: 51 }))).toEqual(['lowFlow']);
		expect(rejectReasons(t, s({ lowFlowBiasPct: -51 }))).toEqual(['lowFlow']);
		expect(rejectReasons(t, s({ lowFlowBiasPct: null }))).toEqual(['lowFlow']);
		expect(rejectReasons({ ...t, maxLowFlowBiasPct: null }, s({ lowFlowBiasPct: null }))).toEqual([]);
	});
	it('lists every failed check', () => {
		expect(rejectReasons(t, s({ skill: 0, wr2012Level: 'unusable', lowFlowBiasPct: 90 }))).toEqual(['skill', 'wr2012', 'lowFlow']);
	});
});

describe('bands', () => {
	it('show no percentiles with fewer than 30 values, and do with 30', () => {
		const v = Array.from({ length: MIN_BAND_MEMBERS - 1 }, (_, i) => i);
		expect(band(v)).toEqual({ n: 29, p5: null, p50: null, p95: null, min: 0, max: 28 });
		const b = band([...v, 29]);
		expect(b.n).toBe(30);
		expect(b.p5).toBeCloseTo(1.45, 12);
		expect(b.p50).toBeCloseTo(14.5, 12);
		expect(b.p95).toBeCloseTo(27.55, 12);
	});

	it('use the linear (type 7) percentile and ignore missing values', () => {
		expect(quantileSorted([1, 2, 3, 4], 50)).toBe(2.5);
		expect(quantileSorted([7], 95)).toBe(7);
		expect(quantileSorted([], 50)).toBeNull();
		expect(band([1, null, 2, undefined, NaN, 3], 1)).toMatchObject({ n: 3, p50: 2 });
	});

	it('always contain the median (invariant, random ensembles)', () => {
		const rng = new Rng(3);
		for (let k = 0; k < 200; k++) {
			const v = Array.from({ length: rng.int(30, 200) }, () => (rng.bool(0.3) ? rng.int(0, 5) : rng.logFloat(0.01, 1e6)) * (rng.bool(0.2) ? -1 : 1));
			const b = band(v);
			expect(b.min!).toBeLessThanOrEqual(b.p5!);
			expect(b.p5!).toBeLessThanOrEqual(b.p50!);
			expect(b.p50!).toBeLessThanOrEqual(b.p95!);
			expect(b.p95!).toBeLessThanOrEqual(b.max!);
			expect(bandHolds(b, b.p50!)).toBe(true);
		}
	});
});

describe('coverage statistic', () => {
	it('counts observations inside the day-by-day 5–95 % band', () => {
		// 100 members valued 1 … 100 every day: the band is [5.95, 95.05].
		const sims = Array.from({ length: 100 }, (_, i) => [i + 1, i + 1, i + 1, i + 1, i + 1]);
		expect(bandCoverage(sims, [50, 5.95, 95.05, 5, 96])).toBe(3);
	});
	it('reads each day on its own', () => {
		const sims = Array.from({ length: 40 }, (_, i) => [i, 100 + i]);
		expect(bandCoverage(sims, [20, 20])).toBe(1);
	});
});

describe('runEnsemble on a synthetic catchment', () => {
	const input = synthetic({ years: 5 });
	const { options } = resolveEnsembleOptions(input, { members: 45, thresholds: LOOSE });
	const result = runEnsemble(input, options);
	const summary = summariseEnsemble(result);

	it('is reproducible: the same seed and options give the same ensemble, another seed another', () => {
		expect(runEnsemble(input, options)).toEqual(result);
		const other = runEnsemble(input, { ...options, seed: 99 });
		expect(other.members.slice(1).map((m) => m.params)).not.toEqual(result.members.slice(1).map((m) => m.params));
	});

	it('keeps exactly the members that pass the stored thresholds, with outputs only for them', () => {
		expect(result.members).toHaveLength(46);
		for (const m of result.members) {
			expect(m.accepted).toBe(rejectReasons(options.thresholds, m.scores).length === 0);
			expect(m.metrics === null).toBe(!m.accepted);
		}
		expect(summary.accepted).toBe(result.members.filter((m) => m.accepted).length);
		expect(summary.accepted).toBeGreaterThanOrEqual(MIN_BAND_MEMBERS);
		expect(summary.gated).toBe(false);
	});

	it('member 0 is the run itself: its outputs are the plain run’s', () => {
		const ref = result.members[0]!;
		expect(ref.reference && ref.accepted).toBe(true);
		const ctx = ensembleContext(input, options);
		expect(ref.metrics).toEqual(memberMetrics(ctx, runModel(input)));
		expect(ref.metrics!.ewrDaysNotMet).toBe(runModel(input).summary.catchment.ewrDaysNotMet);
		expect(summary.reference).toEqual(ref.metrics);
	});

	it('invariant: the best-fit run lies within [min, max] of the ensemble when it passes acceptance', () => {
		const ref = result.members[0]!.metrics!;
		const within = (b: { min: number | null; max: number | null }, x: number) => {
			expect(b.min!).toBeLessThanOrEqual(x);
			expect(b.max!).toBeGreaterThanOrEqual(x);
		};
		const b = summary.bands;
		within(b.ewrDaysNotMet, ref.ewrDaysNotMet);
		within(b.shortfallMm3, ref.shortfallMm3);
		within(b.marNaturalMm3, ref.marNaturalMm3);
		within(b.marOutflowMm3, ref.marOutflowMm3);
		b.ewrDaysNotMetByMonth.forEach((x, i) => within(x, ref.ewrDaysNotMetByMonth[i]!));
		b.annual.forEach((y, i) => within(y.outflow, ref.annualOutflowMm3[i]!));
		b.curtailment.forEach((f) => within(f.band, ref.curtailmentM3Day[f.nodeId]!));
		b.fdc.forEach((m, i) => m.points.forEach((p, j) => within(p, ref.fdcM3Day[i]![j]!)));
	});

	it('invariant: every band contains its median', () => {
		const all = [
			summary.bands.ewrDaysNotMet,
			summary.bands.shortfallMm3,
			summary.bands.marNaturalMm3,
			...summary.bands.ewrDaysNotMetByMonth,
			...summary.bands.annual.flatMap((y) => [y.natural, y.outflow]),
			...summary.bands.fdc.flatMap((m) => m.points)
		];
		for (const b of all) expect(bandHolds(b, b.p50!)).toBe(true);
	});

	it('reports coverage of the held-out half for each record, and the rule it used', () => {
		expect(result.coverage.map((c) => c.record)).toEqual(['flow_observed_m3s', 'flow_logger_m3s']);
		for (const c of result.coverage) {
			expect(c.heldOutDays).toBeGreaterThan(300);
			expect(c.fraction).toBeCloseTo(c.inside! / c.heldOutDays, 5);
			expect(c.warning).toBe(c.fraction! < 0.7);
		}
		expect(result.header.splitDate > '1992-10-01' && result.header.splitDate < '1994-06-01').toBe(true);
		expect(summary.decisionRule).toContain(`KGE′ ≥ 0.30 against its observed record before ${dayText(result.header.splitDate)}`);
		expect(summary.decisionRule).toContain('a low-flow FDC bias within ±200 %');
		expect(summary.decisionRule).toContain('shown only with at least 30 kept');
		expect(summary.decisionRule).toContain('seed 1');
	});

	it('bands every output the criteria ask for', () => {
		const b = summary.bands;
		expect(b.ewrDaysNotMetByMonth).toHaveLength(12);
		expect(b.curtailment.map((f) => f.name)).toEqual(['Farm one', 'Farm two']);
		expect(b.annual.map((y) => y.waterYear)).toEqual([1990, 1991, 1992, 1993, 1994]);
		expect(b.annual.every((y) => y.days >= 365)).toBe(true);
		expect(b.fdc).toHaveLength(12);
		expect(b.fdc[0]!.month).toBe(10);
		expect(b.fdc[0]!.ewrM3Day).toBe(9000);
		expect(b.fdc[0]!.points).toHaveLength(result.header.fdcPoints.length);
		// A flow-duration curve never rises with exceedance.
		for (const m of b.fdc) for (let j = 1; j < m.points.length; j++) expect(m.points[j]!.p50!).toBeLessThanOrEqual(m.points[j - 1]!.p50! + 1e-9);
	});

	it('shows no percentiles when fewer than 30 members pass, and says so', () => {
		const strict = runEnsemble(input, { ...options, members: 30, thresholds: { ...options.thresholds, minSkill: 0.999 } });
		const s = summariseEnsemble(strict);
		expect(s.gated).toBe(true);
		expect(s.bands.ewrDaysNotMet.p50).toBeNull();
		expect(strict.coverage.every((c) => c.fraction === null)).toBe(true);
		expect(s.notes.join(' ')).toMatch(/fewer than 30, so no percentiles are shown/);
		expect(s.notes.join(' ')).toMatch(/run's own parameters fail the rule \(skill score\)/);
	});

	it('stops when asked and marks the result cancelled', () => {
		const r = runEnsemble(input, options, { onProgress: (p) => p.done >= 5 });
		expect(r.cancelled).toBe(true);
		expect(r.members).toHaveLength(5);
	});

	it('verifies an honest ensemble and catches a tampered one', () => {
		const ctx = ensembleContext(input, options);
		expect(sampleMismatches(ctx, result.members)).toEqual([]);
		const verified = verifyEnsemble(input, options, result.members, 3, new Rng(1).next.bind(new Rng(1)));
		expect(verified.mismatches).toEqual([]);
		expect(verified.header).toEqual(result.header);
		const moved = result.members.map((m, i) => (i === 7 ? { ...m, params: { ...m.params, x1: m.params.x1! * 1.01 } } : m));
		expect(sampleMismatches(ctx, moved)[0]).toMatch(/^member 7 \.params\.x1|^member 7\.params\.x1/);
		const kept = result.members.findIndex((m, i) => i > 0 && m.accepted);
		const forged = result.members.map((m, i) => (i === kept ? { ...m, metrics: { ...m.metrics!, ewrDaysNotMet: m.metrics!.ewrDaysNotMet + 50 } } : m));
		expect(memberMismatches(ctx, forged, [kept]).join(' ')).toMatch(/ewrDaysNotMet/);
		const flipped = result.members.map((m, i) => (i === kept ? { ...m, accepted: false } : m));
		expect(memberMismatches(ctx, flipped, [kept]).join(' ')).toMatch(/kept false, recomputed true/);
	});

	it('carries the evidence measures (engine ≥ 1.33.0) as the run’s summary has them, and the server catches a member without them', () => {
		const out = runModel(input);
		const m = result.members[0]!.metrics!;
		expect(m.noFlowDays).toBe(out.summary.catchment.noFlow!.days);
		expect(m.ewrSiteDaysNotMet).toEqual({ outlet: out.summary.catchment.ewrDaysNotMet });
		expect(Object.keys(m.unitDemandM3Day!)).toEqual(['F1', 'F2']);
		expect(memberSupplyFraction(m, 'F1')).toBeCloseTo(out.summary.farms[0]!.fractionSupplied, 5);
		expect(result.header.units).toEqual([
			{ nodeId: 'F1', name: 'Farm one' },
			{ nodeId: 'F2', name: 'Farm two' }
		]);
		expect(result.header.ewrSites).toEqual([{ key: 'outlet', name: 'Gauge' }]);
		expect(summary.bands.noFlowDays!.n).toBe(summary.accepted);
		expect(summary.bands.ewrSites!.map((x) => [x.key, x.band.n])).toEqual([['outlet', summary.accepted]]);
		expect(summary.bands.supply!.map((x) => x.nodeId)).toEqual(['F1', 'F2']);
		// No rule table: no Reserve FDC.
		expect(summary.bands.reserveFdc).toEqual([]);
		// A client can't drop a measure from a checked member.
		const ctx = ensembleContext(input, options);
		const kept = result.members.findIndex((x, i) => i > 0 && x.accepted);
		const { noFlowDays: _drop, ...rest } = result.members[kept]!.metrics!;
		const thinned = result.members.map((x, i) => (i === kept ? { ...x, metrics: rest } : x));
		expect(memberMismatches(ctx, thinned, [kept]).join(' ')).toMatch(/noFlowDays/);
	});

	it('picks distinct members to check, kept ones first', () => {
		const picks = pickCheckedMembers(result.members, 3, new Rng(4).next.bind(new Rng(4)));
		expect(new Set(picks).size).toBe(3);
		expect(picks.filter((i) => result.members[i]!.accepted).length).toBeGreaterThanOrEqual(2);
		expect(pickCheckedMembers([{ accepted: true }, { accepted: true }], 3, Math.random)).toEqual([0, 1]);
	});

	it('is unchanged for a project with no gap-filling product (issue #834): the same rain sources, and the default written out runs as absent', () => {
		expect(input.settings.gapRain).toBeUndefined();
		expect(options.rainSources).toEqual(['recorded', 'chirps']);
		expect(options.dimensions.find((d) => d.kind === 'rain')).toEqual({ kind: 'rain', values: ['recorded', 'chirps'] });
		// The whole result, pinned as computed on the engine before #834 (origin/main at 66f424485).
		expect(fingerprint({ options: result.options, header: result.header, members: result.members, coverage: result.coverage })).toBe('a3cdec17:73838');
		// The default written out ({ product: 'chirps', imergLate: false }) runs as absent: the same ensemble.
		const written = { ...input, settings: { ...input.settings, gapRain: { product: 'chirps' as const, imergLate: false } } };
		const o = resolveEnsembleOptions(written, { members: 45, thresholds: LOOSE }).options;
		expect(o).toEqual(options);
		expect(runEnsemble(written, o).members).toEqual(result.members);
	});

	it('diffs two ensembles’ rules, thresholds first', () => {
		const b = resolveEnsembleOptions(input, { members: 45, thresholds: { ...LOOSE, minSkill: 0.6 }, seed: 5 }).options;
		expect(diffEnsembleOptions(options, b)).toEqual([
			{ label: 'Lowest skill kept', a: '0.3', b: '0.6' },
			{ label: 'Seed', a: '1', b: '5' }
		]);
		expect(diffEnsembleOptions(options, options)).toEqual([]);
	});
});

describe('a run shorter than a year', () => {
	it('has no flow-duration curve for the months it has no day in, and nothing that does not survive JSON', () => {
		const input = synthetic({ years: 0.33 });
		const { options } = resolveEnsembleOptions(input, { members: 30, thresholds: { minSkill: -10, maxLowFlowBiasPct: null } });
		const r = runEnsemble(input, options);
		expect(JSON.parse(JSON.stringify(r))).toEqual(r);
		const m = r.members[0]!.metrics!;
		expect(m.fdcM3Day.map((x) => x.length)).toEqual([10, 10, 10, 10, 0, 0, 0, 0, 0, 0, 0, 0]);
		expect(r.header.monthDays.slice(0, 5)).toEqual([31, 30, 31, 29, 0]); // 0.33 × 365.25 = 121 days from 1 Oct: to 29 Jan
		expect(summariseEnsemble(r).bands.fdc.map((f) => f.month)).toEqual([10, 11, 12, 1]);
	});
});

describe('rain-source members per gap-filling product (issue #834)', () => {
	/** synthetic() with a year of catchment rain blank and ERA5-Land (synthetic: the rain smeared and drizzled) over the whole record. */
	function withEra5(gapRain: NonNullable<ModelInput['settings']['gapRain']>, imergDays = 0): ModelInput {
		const base = synthetic({ years: 4 });
		const r = base.series.rain_catchment_mm!;
		const d0 = toEpochDay(r.startDate);
		const gapFrom = toEpochDay('1992-10-01') - d0;
		const values = r.values as number[];
		const era5 = values.map((_, i) => {
			let s = 0;
			for (let k = -2; k <= 2; k++) s += values[i + k] ?? 0;
			return Math.round((0.3 + (1.1 * s) / 5) * 10) / 10;
		});
		const imerg = imergDays ? { [`${IMERG_SERIES_PREFIX}V07`]: { startDate: fromEpochDay(d0 + values.length - imergDays), values: values.slice(-imergDays).map((v) => v * 0.8) } } : {};
		return {
			...base,
			settings: { ...base.settings, gapRain },
			series: {
				...base.series,
				rain_catchment_mm: { startDate: r.startDate, values: values.map((v, i) => (i >= gapFrom && i < gapFrom + 365 ? null : v)) },
				[ERA5L_SERIES_KEY]: { startDate: r.startDate, values: era5 },
				...imerg
			} as ModelInput['series']
		};
	}

	it('adds an ERA5-Land member the run reads, split evenly with the others', () => {
		const input = withEra5({ product: 'chirpsThenEra5l', imergLate: false });
		const { options, notes } = resolveEnsembleOptions(input, { members: 60, bounds: 'wide' });
		expect(options.rainSources).toEqual(['recorded', 'chirps', 'era5l']);
		expect(options.dimensions.find((d) => d.kind === 'rain')).toEqual({ kind: 'rain', values: ['recorded', 'chirps', 'era5l'] });
		expect(notes.join(' ')).not.toMatch(/rain source/);
		const ctx = ensembleContext(input, options, false);
		const members = ensembleMembers(options, ctx.startParams);
		expect(members[0]!.rain).toBe('recorded');
		for (const src of ['recorded', 'chirps', 'era5l'] as const) expect(members.slice(1).filter((m) => m.rain === src)).toHaveLength(20);
	});

	it('runs the ERA5-Land member on ERA5-Land alone, every day corrected as the run corrects the days it fills', () => {
		const input = withEra5({ product: 'era5l', imergLate: false });
		const { options } = resolveEnsembleOptions(input, { members: 30, rainSources: ['era5l'] });
		const ctx = ensembleContext(input, options, false);
		const m = memberInput(ctx, { index: 1, reference: false, params: ctx.startParams, panOffset: 0, rain: 'era5l', record: options.records[0]! });
		expect(m.settings.gapRain).toBeNull();
		expect(m.series.rain_catchment_mm).toBeUndefined();
		const member = prepareRun(m);
		expect(member.gapRain).toBeNull();
		const used = member.aligned('rain_chirps_mm');
		// On the base run's gap days the base fills with ERA5-Land × its fit and map: the member reads the same there.
		const base = prepareRun(input);
		expect(base.gapRain!.info.products[0]!.days).toBeGreaterThan(300);
		const filled = base.aligned('rain_chirps_mm');
		const catchment = base.aligned('rain_catchment_mm');
		let n = 0;
		for (let t = 0; t < base.days; t++) {
			if (catchment[t] != null || base.gapRain!.code[t]! < 0) continue;
			expect(used[t]).toBeCloseTo(filled[t]!, 9);
			n++;
		}
		expect(n).toBeGreaterThan(300);
		// And ERA5-Land on every other day too, not the station rain or CHIRPS.
		expect(used.every((v) => v !== null)).toBe(true);
		expect(used).not.toEqual(prepareRun(memberInput(ctx, { index: 1, reference: false, params: ctx.startParams, panOffset: 0, rain: 'recorded', record: options.records[0]! })).aligned('rain_chirps_mm'));
	});

	it('names each member’s rain source in the result, and verifies', () => {
		const input = withEra5({ product: 'chirpsThenEra5l', imergLate: false });
		const { options } = resolveEnsembleOptions(input, { members: 30, thresholds: { minSkill: -10, maxLowFlowBiasPct: null, wr2012MaxLevel: 'unusable' } });
		const r = runEnsemble(input, options);
		expect(new Set(r.members.slice(1).map((m) => m.rain))).toEqual(new Set(['recorded', 'chirps', 'era5l']));
		expect(r.options.rainSources).toEqual(['recorded', 'chirps', 'era5l']);
		const era5 = r.members.find((m) => m.rain === 'era5l')!;
		const rec = r.members.find((m) => m.rain === 'recorded' && !m.reference)!;
		expect(era5.metrics!.marNaturalMm3).not.toBe(rec.metrics!.marNaturalMm3);
		// The server's re-run of a member reproduces an ERA5-Land member as posted.
		const ctx = ensembleContext(input, options);
		expect(sampleMismatches(ctx, r.members)).toEqual([]);
		expect(memberMismatches(ctx, r.members, [0, ...r.members.filter((m) => m.rain === 'era5l').slice(0, 2).map((m) => m.index)])).toEqual([]);
	});

	it('leaves out a product too short for a member (IMERG Late’s 30 days), with a note, and refuses it when asked for', () => {
		const input = withEra5({ product: 'chirpsThenEra5l', imergLate: true }, 30);
		const { options, notes } = resolveEnsembleOptions(input, { members: 30 });
		expect(options.rainSources).toEqual(['recorded', 'chirps', 'era5l']);
		expect(notes).toContain("IMERG Late alone is not one of the rain sources: IMERG Late covers only 2 % of the run's days (at least 99 % needed).");
		expect(() => resolveEnsembleOptions(input, { members: 30, rainSources: ['imerg_late'] })).toThrow(/IMERG Late-only rain source is not available: IMERG Late covers only/);
	});

	it('offers no product the run does not read', () => {
		const input = withEra5({ product: 'chirps', imergLate: false });
		expect(resolveEnsembleOptions(input, { members: 30 }).options.rainSources).toEqual(['recorded', 'chirps']);
		expect(() => resolveEnsembleOptions(input, { members: 30, rainSources: ['era5l'] })).toThrow(/ERA5-Land-only rain source is not available/);
	});

	// Invariants on the gap-filled ensemble (round 2026-11-28 lane A: no stored input exercised them).
	describe('invariants with ERA5-Land members', () => {
		const input = withEra5({ product: 'chirpsThenEra5l', imergLate: false });
		const all = { minSkill: -10, maxLowFlowBiasPct: null, wr2012MaxLevel: 'unusable' } as const;
		const { options } = resolveEnsembleOptions(input, { members: 33, thresholds: all });
		const baseline = runEnsemble(input, options);

		it('is deterministic under its seed, and another seed draws another sample', () => {
			expect(fingerprint(runEnsemble(input, options).members)).toBe(fingerprint(baseline.members));
			const other = resolveEnsembleOptions(input, { members: 33, seed: 2, thresholds: all }).options;
			expect(fingerprint(runEnsemble(input, other).members)).not.toBe(fingerprint(baseline.members));
		});

		it('gives a paired band of exactly zero on the same inputs, ERA5-Land pairs included', () => {
			const paired = runPairedEnsemble(input, baseline);
			const byIndex = new Map(baseline.members.map((m) => [m.index, m]));
			expect(paired.members.some((p) => byIndex.get(p.index)!.rain === 'era5l')).toBe(true);
			// Each pair's other side is the baseline member's own figures, to the bit.
			for (const p of paired.members) expect(p.metrics).toEqual(byIndex.get(p.index)!.metrics);
			const s = summarisePaired(baseline, paired);
			expect(s.members).toBe(pairedMembersOf(baseline));
			for (const b of [s.ewrDaysNotMet, s.shortfallMm3, s.marOutflowMm3, s.marNaturalMm3, s.noFlowDays!, ...s.ewrDaysNotMetByMonth, ...s.annual.map((y) => y.outflow)]) {
				expect([b.p5, b.p50, b.p95, b.min, b.max]).toEqual([0, 0, 0, 0, 0]);
			}
		});

		it('leaves the natural flow unchanged in every pair when the application only adds a dam, and the dam lowers the outflow in every pair', () => {
			const withDam = synthetic({ years: 4, dam: true });
			const application: ModelInput = { ...input, model: withDam.model };
			const s = summarisePaired(baseline, runPairedEnsemble(application, baseline));
			expect([s.marNaturalMm3.min, s.marNaturalMm3.max]).toEqual([0, 0]);
			expect(s.marOutflowMm3.max!).toBeLessThan(0);
		});
	});
});

const pairedMembersOf = (r: { members: readonly { accepted: boolean; metrics?: unknown }[] }) => r.members.filter((m) => m.accepted && m.metrics).length;

describe('paired bands on the difference between a run and its baseline', () => {
	const base = synthetic({ years: 5 });
	const withDam = synthetic({ years: 5, dam: true });
	// The application's inputs: the baseline's observed record, with a new dam on farm two.
	const application: ModelInput = { ...base, model: withDam.model };
	const { options } = resolveEnsembleOptions(base, { members: 40, thresholds: LOOSE });
	const baseline = runEnsemble(base, options);

	it('are exactly zero when the other run has the same inputs', () => {
		const same = summarisePaired(baseline, runPairedEnsemble(base, baseline));
		expect(same.members).toBe(baseline.members.filter((m) => m.accepted).length);
		for (const b of [same.ewrDaysNotMet, same.shortfallMm3, same.marOutflowMm3, ...same.ewrDaysNotMetByMonth]) {
			expect([b.p5, b.p50, b.p95, b.min, b.max]).toEqual([0, 0, 0, 0, 0]);
		}
		expect(same.ewrDaysNotMetWorse).toBe(0);
	});

	it('take the difference member by member, so the new dam’s impact is banded', () => {
		const paired = runPairedEnsemble(application, baseline);
		const s = summarisePaired(baseline, paired);
		const keptBase = baseline.members.filter((m) => m.accepted);
		const diffs = paired.members.map((p, i) => p.metrics.marOutflowMm3 - keptBase[i]!.metrics!.marOutflowMm3);
		expect(s.marOutflowMm3).toEqual(band(diffs));
		// A dam that stores and evaporates water lowers the outflow in every member.
		expect(s.marOutflowMm3.max!).toBeLessThan(0);
		expect(s.marNaturalMm3.max).toBe(0);
		expect(s.ewrDaysNotMet.min!).toBeGreaterThanOrEqual(0);
		expect(s.ewrDaysNotMetWorse!).toBeGreaterThan(0.5);
		expect(s.curtailment.map((f) => f.nodeId)).toEqual(['F1', 'F2']);
		expect(s.decisionRule).toMatch(/percentiles of the difference \(other − baseline\)/);
		// The server's check agrees, and catches a forged pair.
		const kept = baseline.members.filter((m) => m.accepted);
		const verified = verifyPaired(application, options, baseline.header, kept, paired.members, 3, new Rng(2).next.bind(new Rng(2)));
		expect(verified.mismatches).toEqual([]);
		expect(verified.header).toEqual(paired.header);
		const forged = paired.members.map((p) => ({ ...p, metrics: { ...p.metrics, ewrDaysNotMet: 0 } }));
		expect(verifyPaired(application, options, baseline.header, kept, forged, 1, () => 0).mismatches.join(' ')).toMatch(/ewrDaysNotMet/);
	});

	it('band the evidence measures member by member, and give no pairs where the baseline’s members predate them (engine < 1.33.0)', () => {
		const paired = runPairedEnsemble(application, baseline);
		const s = summarisePaired(baseline, paired, { own: ['F2'] });
		const kept = baseline.members.filter((m) => m.accepted);
		expect(s.noFlowDays).toEqual(band(paired.members.map((p, i) => p.metrics.noFlowDays! - kept[i]!.metrics!.noFlowDays!)));
		expect(s.ewrSites!.map((x) => x.key)).toEqual(['outlet']);
		expect(s.ewrSites![0]!.band).toEqual(band(paired.members.map((p, i) => p.metrics.ewrSiteDaysNotMet!.outlet! - kept[i]!.metrics!.ewrSiteDaysNotMet!.outlet!)));
		expect(s.ewrSites![0]!.worse).toBe(s.ewrDaysNotMetWorse);
		expect(s.supply!.map((x) => x.nodeId)).toEqual(['F1', 'F2']);
		// No crops here: every unit is "supplied" in full (no demand), so the change is 0 and the own group has no demand.
		expect(s.supply![0]!.band.p50).toBe(0);
		expect(s.ownSupply!.band.n).toBe(0);
		expect(summarisePaired(baseline, paired).ownSupply).toBeUndefined();
		// Members stored before engine 1.33.0: no measure, so no pairs and no worse-share, never a zero.
		const strip = (m: MemberMetrics): MemberMetrics => {
			const { noFlowDays: _a, ewrSiteDaysNotMet: _b, unitDemandM3Day: _c, unitSuppliedM3Day: _d, reserveFdc: _e, ...old } = m;
			return old;
		};
		const { units: _u, ewrSites: _w, ...oldHeader } = baseline.header;
		const old = { ...baseline, header: oldHeader, members: baseline.members.map((m) => (m.metrics ? { ...m, metrics: strip(m.metrics) } : m)) };
		const o = summarisePaired(old, paired, { own: ['F2'] });
		expect([o.noFlowDays!.n, o.noFlowDaysWorse, o.ewrSites![0]!.band.n, o.ewrSites![0]!.worse, o.supply![0]!.band.n]).toEqual([0, null, 0, null, 0]);
		expect([s.carriesMeasures, o.carriesMeasures]).toEqual([true, false]);
		// The measures it always had are unchanged.
		expect(o.ewrDaysNotMet).toEqual(summarisePaired(baseline, paired).ewrDaysNotMet);
	});

	it('on the baseline’s own engine, re-run nothing and use its stored figures, as before issue #897', () => {
		expect(pairedNeedsRerun(baseline)).toBe(false);
		expect(pairedNeedsRerun({ engineVersion: undefined })).toBe(false);
		const paired = runPairedEnsemble(application, baseline);
		expect(paired).not.toHaveProperty('rerun');
		// Bit for bit the stored-figures path: no engine version given is the same run, and the summary adds no key.
		expect(runPairedEnsemble(application, { ...baseline, engineVersion: undefined })).toEqual(paired);
		const s = summarisePaired(baseline, paired);
		expect(s).not.toHaveProperty('baselineRerunFrom');
		expect(s.decisionRule).not.toMatch(/engine/);
	});

	describe('a baseline stored on another engine (issue #897)', () => {
		// Its stored figures as another engine might have left them: every number nudged, so subtracting them would band the engine's change.
		const nudge = (m: MemberMetrics): MemberMetrics =>
			JSON.parse(JSON.stringify(m), (_k, v: unknown) => (typeof v === 'number' && v !== 0 ? v * 1.01 + 0.5 : v)) as MemberMetrics;
		const older = { ...baseline, engineVersion: '0.0.0-older', members: baseline.members.map((m) => (m.metrics ? { ...m, metrics: nudge(m.metrics) } : m)) };
		const kept = baseline.members.filter((m) => m.accepted);

		it('needs the baseline run’s inputs, re-runs its kept sets on them, and gives exactly zero for the same inputs', () => {
			expect(pairedNeedsRerun(older)).toBe(true);
			expect(() => runPairedEnsemble(base, older)).toThrow(/stored on engine 0\.0\.0-older: its run's inputs are needed/);
			const same = runPairedEnsemble(base, older, { baselineInput: base });
			expect(same.engineVersion).toBe(ENGINE_VERSION);
			expect(same.rerun!.baselineEngineVersion).toBe('0.0.0-older');
			expect(same.rerun!.members.map((m) => m.index)).toEqual(kept.map((m) => m.index));
			const s = summarisePaired(older, same, { own: ['F2'] });
			expect(s.members).toBe(kept.length);
			for (const b of [s.ewrDaysNotMet, s.shortfallMm3, s.marOutflowMm3, s.marNaturalMm3, s.noFlowDays!, ...s.ewrDaysNotMetByMonth, ...s.annual.map((y) => y.outflow)]) {
				expect([b.p5, b.p50, b.p95, b.min, b.max]).toEqual([0, 0, 0, 0, 0]);
			}
			expect([s.ewrDaysNotMetWorse, s.shortfallWorse, s.noFlowDaysWorse]).toEqual([0, 0, 0]);
			expect(s.baselineRerunFrom).toBe('0.0.0-older');
			expect(s.decisionRule).toMatch(/run on engine 0\.0\.0-older; its sets were run again on both runs' inputs on one engine/);
			// Without the re-run, the stored figures would put the engine's own change into the band.
			const stale = summarisePaired(older, { header: same.header, members: same.members });
			expect(stale.marOutflowMm3.max).not.toBe(0);
		});

		it('band the application’s change exactly as on the baseline’s own engine', () => {
			const now = summarisePaired(baseline, runPairedEnsemble(application, baseline), { own: ['F2'] });
			const { baselineRerunFrom, decisionRule, ...across } = summarisePaired(older, runPairedEnsemble(application, older, { baselineInput: base }), { own: ['F2'] });
			const { decisionRule: rule, ...want } = now;
			expect(across).toEqual(want);
			expect(baselineRerunFrom).toBe('0.0.0-older');
			expect(decisionRule.startsWith(rule)).toBe(true);
		});

		it('the server’s check of the re-run catches a forged baseline set', () => {
			const r = runPairedEnsemble(application, older, { baselineInput: base });
			const random = new Rng(3).next.bind(new Rng(3));
			expect(verifyPaired(base, options, older.header, kept, r.rerun!.members, 3, random).mismatches).toEqual([]);
			const forged = r.rerun!.members.map((p) => ({ ...p, metrics: { ...p.metrics, marOutflowMm3: p.metrics.marOutflowMm3 + 1 } }));
			expect(verifyPaired(base, options, older.header, kept, forged, 1, () => 0).mismatches.join(' ')).toMatch(/marOutflowMm3/);
		});

		it('refuses baseline inputs its stored ensemble can’t run on as stored, before re-running anything', () => {
			let calls = 0;
			const onProgress = () => {
				calls++;
			};
			const shorter = { ...base, settings: { ...base.settings, simulationEnd: '1994-09-30' } };
			expect(() => runPairedEnsemble(application, older, { baselineInput: shorter, onProgress })).toThrow(/the baseline run's inputs don't match its stored ensemble: the runs cover different periods/);
			const pe = { kind: 'monthly' as const, mm: new Array(12).fill(100) as never, source: 'invented' };
			expect(() => runPairedEnsemble(application, older, { baselineInput: { ...base, settings: { ...base.settings, pe } }, onProgress })).toThrow(
				/the baseline run's inputs don't match its stored ensemble: .*monthly PE row does not use/
			);
			expect(calls).toBe(0);
			// The other run is still checked first, as before.
			expect(() => runPairedEnsemble({ ...application, settings: { ...application.settings, simulationEnd: '1994-09-30' } }, older, { baselineInput: base })).toThrow(/^the runs cover different periods/);
		});

		it('stops when cancelled during the baseline’s re-run, with progress over both sides', () => {
			const seen: number[] = [];
			const r = runPairedEnsemble(application, older, {
				baselineInput: base,
				onProgress: (p) => {
					seen.push(p.total);
					return p.done === 2;
				}
			});
			expect(r.cancelled).toBe(true);
			expect(r.members).toEqual([]);
			expect(r.rerun!.members).toHaveLength(2);
			expect(seen[0]).toBe(2 * kept.length);
		});
	});

	it('refuse two runoff models (never pooled) and two different periods', () => {
		// A baseline band stored from a legacy run (engine < 1.0.0) is never paired with a GR4J one.
		const legacyBaseline = { ...baseline, options: { ...baseline.options, model: 'legacy' as never } };
		expect(pairedRefusal(application, legacyBaseline)).toMatch(/different runoff models/);
		// The baseline's members shift the pan coefficient, which a monthly PE never reads: the pairs wouldn't match.
		expect(baseline.options.panOffset).toBeGreaterThan(0);
		const pe = { kind: 'monthly' as const, mm: new Array(12).fill(100) as never, source: 'invented' };
		expect(pairedRefusal({ ...application, settings: { ...application.settings, pe } }, baseline)).toMatch(/monthly PE row does not use/);
		expect(() => runPairedEnsemble(application, legacyBaseline)).toThrow(/different runoff models/);
		const shorter = { ...application, settings: { ...application.settings, simulationEnd: '1994-09-30' } };
		expect(pairedRefusal(shorter, baseline)).toMatch(/different periods/);
		expect(pairedRefusal(application, baseline)).toBeNull();
	});
});
