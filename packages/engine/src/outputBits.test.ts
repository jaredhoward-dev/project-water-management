// Every number of a run's output, pinned to the bit (issue #973,
// docs/engine-audit.md § Day loops and kept objects).
//
// The summary builders' day loops were moved into functions of their own
// (`…Over`) so that no kept row is built beside a day loop. Such a move must
// change no figure: the additions keep their order and operands. The other
// tests would let a changed ORDER OF ADDITIONS through (they compare within a
// tolerance, or two runs of the same code), so this one hashes the float64
// bit pattern of every number in the output of a few runs and compares the
// hashes with the committed ones (../fixtures/output-bits.pins.json), per
// summary field, so a failure names the field.
//
// Covered: what runModel returns (every series, and the summary: unit EWR,
// drought restriction, land cover, Reserve months and compliance,
// calibration statistics, the water balance's rows, the allocation
// comparison, the cap's years, a full allocation's factors) on the invented
// catchment in each allocation mode, resumed from a snapshot, on the capped
// network of fixtures/limit-bound-summing-noise.input.json and on seeded
// random networks. The builders a run does not call (forecast summary, farm
// projection, outlook member, rain quality, accumulations, gap filling, fit
// scores, recession analysis, an ensemble member's measures, the limit-bound
// replay, water-year classes, the run comparison's shared days, the heavy-day
// share) have their own cases and pins file further down ("The builders a run
// does not call").
//
// Three of the runs are there for paths of the allocation code the others
// do not enter (`reaching` below): a full allocation with demand objects and
// no demand factor (mode.ts totalOver), a water year with no licence in
// force (the factor's fill with 1), a forecast tail that starts inside a
// water year (demandOver with a seed), a dam filled at a river intake
// (compare.ts yearUseOver's at-intake branch), that run resumed inside a
// water year without a cap (the pinned first year) and resumed as an outlook
// reads the snapshot (factorBefore's figure, which a snapshot stores and
// only such a resume uses; the snapshot itself is not hashed). Each of them
// first asserts, on the run's output, that its path ran (`reached…`), so a
// pin cannot stay green while its case stops reaching the path. A new path
// that must not move gets a case and a `reached…` check the same way.
//
// The first seventeen cases' pins were written at 1ebc313ba, before the
// sweep that moved the allocation loops; the three `reaching` cases' pins
// were written by running this file on that same commit's engine, so they
// too compare the moved loops with the code before the move.
//
// Linux x64 only: the same code gives last-bit different floats on macOS
// arm64 (issue #553, ./testing/golden.ts), so the pins hold where they were
// made, which is also what CI runs.
//
// WHEN IT FAILS. A reshape, a refactor or a dependency bump changed a
// figure: that is a bug in the change unless the change is meant to move
// figures. The pins are regenerated only together with an ENGINE_VERSION
// bump (./version.ts; a change in the engine's behaviour always moves it):
//
//   OUTPUT_BITS=write pnpm -C packages/engine exec vitest run --project unit src/outputBits.test.ts
//
// and the diff of the pins file then shows which fields moved; say why in
// the commit. Never regenerate to get a refactor through. `write` rewrites
// both pins files; OUTPUT_BITS=write-builders only the builders'. Run the
// whole file when writing: a case a `-t` filter skips is dropped from the
// pins.
import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { detectAccumulations, rainAccumulations } from './accumulation';
import type { AllocationEntry } from './allocations/compare';
import { INTAKE_SERIES } from './allocations/intake';
import { replayLimitBound } from './allocations/limitBoundReplay';
import { ALLOCATION_SERIES } from './allocations/mode';
import { fdcSignatures, fitScores } from './calibrate/objective';
import { toEpochDay, waterYearOf } from './calendar';
import { checkPeriods } from './checkPeriods';
import { sharedDaysChange } from './compare';
import { runApanRows } from './evaporation/apanUnits';
import { fillFlowGaps, fitDonor, type FlowGapFillSpec } from './flowGapFill';
import { runForecastChecked } from './forecast';
import { outlookAnalogues, outlookBaseAndSnapshot, runOutlookMember } from './outlook/outlook';
import type { OutlookSeason } from './outlook/season';
import { testCatchment } from './outlook/testCatchment';
import { recessionHoldout } from './plausibility/signatures';
import { defaultZeroRainSettings, type DailySeries, type DemandObject, type ModelInput, type ModelOutput } from './project';
import { zeroRainRuns } from './quality';
import { heavyDayShare } from './quantileMap';
import { chirpsBiasFactors } from './rain';
import { fitRecession, recessionPoints } from './recession/analysis';
import { recessionSegments } from './recession/segments';
import { captureModelState, runModel, runModelFrom } from './run';
import { randomInput } from './testing/fuzz';
import { ensembleContext, memberMetrics, resolveEnsembleOptions } from './uncertainty/ensemble';
import { ENGINE_VERSION } from './version';
import { analyseSeason, farmProjection, windowSummary, type ProjectionRun } from './views/farmProjection';
import { classifyWaterYears, YEAR_CLASS_IDS, YEAR_CLASS_QUINTILE_MIN_YEARS } from './views/yearClasses';
import { Hasher } from './warmstart/plain';
import { openSnapshot, withAllocationKnownBefore, type ModelStateSnapshot } from './warmstart/snapshot';

const PINS = new URL('../fixtures/output-bits.pins.json', import.meta.url);
const BUILDER_PINS = new URL('../fixtures/output-bits.builders.pins.json', import.meta.url);
const WRITE = process.env.OUTPUT_BITS === 'write';
/** `OUTPUT_BITS=write-builders` rewrites only the builders' pins (the second file), leaving the runs' alone. */
const WRITE_BUILDERS = WRITE || process.env.OUTPUT_BITS === 'write-builders';

/** One run's hashes: its series together, and each summary field apart. */
type Fingerprint = Record<string, string>;
interface Pins {
	/** The ENGINE_VERSION the pins were written on. */
	engineVersion: string;
	platform: string;
	cases: Record<string, Fingerprint>;
}

/**
 * Feed every number under `v` to the hash as its 64 bits (−0 and 0 differ, a
 * last-bit difference shows), with the keys and lengths around it, keys in
 * sorted order. Text values are left out: the engine version and the
 * warnings' wording are not figures. A NaN is one marker, whatever its bits.
 */
function feed(h: Hasher, v: unknown): void {
	if (typeof v === 'number') {
		if (v !== v) h.text('NaN');
		else h.number(v);
	} else if (v === null || v === undefined) h.text('null');
	else if (typeof v === 'boolean') h.text(v ? 'true' : 'false');
	else if (typeof v === 'string') return;
	else if (Array.isArray(v) || ArrayBuffer.isView(v)) {
		const a = v as unknown as ArrayLike<unknown>;
		h.number(a.length);
		for (let i = 0; i < a.length; i++) feed(h, a[i]);
	} else {
		const o = v as Record<string, unknown>;
		for (const k of Object.keys(o).sort()) {
			if (o[k] === undefined) continue;
			h.text(k);
			feed(h, o[k]);
		}
	}
}

const bitsOf = (v: unknown) => {
	const h = new Hasher();
	feed(h, v);
	return h.digest();
};

function fingerprint(out: ModelOutput): Fingerprint {
	const f: Fingerprint = { series: bitsOf(out.series.map((s) => s.values)) };
	const summary = out.summary as unknown as Record<string, unknown>;
	for (const k of Object.keys(summary).sort()) if (summary[k] !== undefined && typeof summary[k] !== 'string') f[`summary.${k}`] = bitsOf(summary[k]);
	return f;
}

const withAllocations = (allocations: AllocationEntry[], mode: 'none' | 'cap' | 'fullAllocation', edit?: (x: ModelInput) => void): ModelInput => {
	const x = testCatchment({ recordWide: true });
	x.model.allocations = allocations;
	x.settings.allocationMode = mode;
	edit?.(x);
	return x;
};

// Invented volumes, a little under Farm A's mean use (about 460 000 m³ a year), so that a cap binds in some years and not in others.
const SURFACE: AllocationEntry = { id: 's', nodeId: 'a', waterSource: 'surface', volumeM3PerYear: 400_000 };
const GROUNDWATER: AllocationEntry = { id: 'g', nodeId: 'a', waterSource: 'groundwater', volumeM3PerYear: 9_000 };
const borehole = (x: ModelInput) => {
	x.model.boreholes = [{ id: 'bh', nodeId: 'a', name: 'Borehole', capacityM3Day: 1e6, annualCapM3: null, mode: 'supplemental', emergencyBelowPct: 0, target: 'direct', depletionFactor: 0.5 }];
};
const capped = () => withAllocations([SURFACE, GROUNDWATER], 'cap', borehole);

// The paths the day-loop sweep reshaped that the cases above do not reach (allocations/mode.ts totalOver,
// fullAllocationFactors' unlicensed-year fill, pinned first year and forecast-tail sum, factorBefore;
// allocations/compare.ts yearUseOver's at-intake branch), in one invented catchment: a full allocation with no demand
// factor anywhere; two demand objects on Farm A; Farm A's licences lapsed for the water year October 2004 to
// September 2005; Farm B's dam beside the river, filled by a diversion, so its surface use is measured at the intake;
// and a forecast tail from 1 April 2013 that runs past the next 1 October. Invented values throughout.
const LAPSE_FROM = '2004-10-01';
const LAPSE_TO = '2005-09-30';
const TAIL_FROM = '2013-04-01';
const TAIL_TO = '2014-03-31';
const RESUME_ON = '2009-05-17';
const object = (over: Pick<DemandObject, 'id' | 'name' | 'category' | 'priority' | 'returnPct'> & { m3Day: number; population?: number }): DemandObject => {
	const { m3Day, ...rest } = over;
	return { nodeId: 'a', sizing: 'monthly', monthlyM3Day: new Array(12).fill(m3Day), count: null, litresPerUnitDay: null, lossPct: 0, monthlyFactor: null, destination: 'internal', enabled: true, note: '', ...rest };
};
const reaching = (): ModelInput => {
	const x = testCatchment({ recordWide: true, end: '2013-03-31' });
	x.settings.allocationMode = 'fullAllocation';
	x.model.nodes = x.model.nodes.map((n) => (n.id === 'b' ? { ...n, pctUpstreamToDam: 0, divertCapacityM3Day: 3_000 } : n));
	x.model.demandObjects = [
		object({ id: 'town', name: 'Village supply', category: 'municipal', priority: 'first', returnPct: 0.3, m3Day: 60, population: 900 }),
		object({ id: 'stock', name: 'Stock watering', category: 'livestock', priority: 'shared', returnPct: 0, m3Day: 35 })
	];
	x.model.allocations = [
		{ id: 'a1', nodeId: 'a', waterSource: 'surface', volumeM3PerYear: 400_000, validTo: '2004-09-30' },
		{ id: 'a2', nodeId: 'a', waterSource: 'surface', volumeM3PerYear: 380_000, validFrom: '2005-10-01' },
		{ id: 'a3', nodeId: 'a', waterSource: 'groundwater', volumeM3PerYear: 9_000, validFrom: '2005-10-01' },
		{ id: 'b1', nodeId: 'b', waterSource: 'surface', volumeM3PerYear: 170_000 }
	];
	borehole(x);
	const f0 = toEpochDay(TAIL_FROM);
	const forecast = Array.from({ length: toEpochDay(TAIL_TO) - f0 + 1 }, (_, i) => {
		const m = new Date((f0 + i) * 86_400_000).getUTCMonth() + 1;
		return i % 4 === 0 ? (m >= 5 && m <= 9 ? 17 : 3) : 0;
	});
	x.series.rain_forecast_mm = { startDate: TAIL_FROM, values: forecast };
	return x;
};

const valuesOf = (out: ModelOutput, nodeId: string, key: string) => out.series.find((s) => s.nodeId === nodeId && s.key === key)?.values;
const dayOf = (out: ModelOutput, iso: string) => toEpochDay(iso) - toEpochDay(out.startDate);
const FACTOR = ALLOCATION_SERIES.demandFactor.key;

// Each `reached…` is true of a run's output only when the path it names ran: the pins then cover that path, and
// a case edited so that it no longer does fails here and not silently.

/** A full allocation, not a cap, scaled Farm A, which has demand objects and no demand factor: planAllocations took the objects' total from totalOver. */
function reachedObjectsTotal(input: ModelInput, out: ModelOutput): void {
	expect(input.model.nodes.every((n) => n.demandFactor == null && n.partDemandFactor == null && !n.demandFactorWindows?.length), 'no unit has a demand factor').toBe(true);
	expect(out.summary.allocations?.mode).toBe('fullAllocation');
	expect(valuesOf(out, 'a', ALLOCATION_SERIES.surfaceRoom.key), 'no cap: no allocation room series').toBeUndefined();
	const factor = valuesOf(out, 'a', FACTOR);
	expect(factor, "Farm A's demand factor series").toBeDefined();
	expect(factor!.some((v) => v !== 1 && v > 0), 'a year of Farm A is scaled').toBe(true);
	const objects = out.summary.farms.find((n) => n.nodeId === 'a')?.demandObjects;
	expect(objects?.map((o) => o.id).sort(), "Farm A's demand objects ran").toEqual(['stock', 'town']);
	expect(objects!.every((o) => o.avgDemandM3Day > 0)).toBe(true);
}

/** The lapsed water year keeps the modelled demand (factor exactly 1 on each of its days, and not on the days either side) and is not among the scaled years. */
function reachedUnlicensedYear(out: ModelOutput): void {
	const factor = valuesOf(out, 'a', FACTOR)!;
	const from = dayOf(out, LAPSE_FROM);
	const to = dayOf(out, LAPSE_TO);
	expect(from, 'the lapse is inside the run').toBeGreaterThan(0);
	expect(Array.from(factor.slice(from, to + 1)).every((v) => v === 1), 'factor 1 on every lapsed day').toBe(true);
	expect(factor[from - 1]).not.toBe(1);
	expect(factor[to + 1]).not.toBe(1);
	const scaled = out.summary.allocations!.nodes.find((n) => n.nodeId === 'a')!.scaled!;
	const all = out.summary.allocations!.nodes.find((n) => n.nodeId === 'b')!.scaled!;
	expect(scaled.length, 'one water year of Farm A is not scaled').toBe(all.length - 1);
	expect(all.map((y) => y.waterYear).filter((wy) => !scaled.some((y) => y.waterYear === wy))).toHaveLength(1);
}

/** The run has days after its record, the tail starts inside a water year with demand before it, and that year's tail days keep its historical days' factor: its row summed the tail's demand onto the historical days' (demandOver with a seed). */
function reachedForecastTail(out: ModelOutput): void {
	const factor = valuesOf(out, 'a', FACTOR)!;
	const tail = dayOf(out, TAIL_FROM);
	expect(out.summary.historyDays, 'the historical days end where the forecast starts').toBe(tail);
	expect(factor.length, 'forecast days beyond the record').toBe(dayOf(out, TAIL_TO) + 1);
	const yearEnd = dayOf(out, '2013-09-30');
	expect(factor[tail - 1]).toBeGreaterThan(0);
	expect(Array.from(factor.slice(tail, yearEnd + 1)).every((v) => v === factor[tail - 1]), 'the tail days of the year keep its factor').toBe(true);
	expect(factor[yearEnd + 1], 'the tail goes on into the next water year').toBeDefined();
	const rain = valuesOf(out, null as never, 'rain_final');
	expect(rain, 'the final rain series').toBeDefined();
	expect(Array.from(rain!.slice(tail)).some((v) => v > 0), 'the tail has forecast rain').toBe(true);
}

/** Farm B's surface use is measured at the intake, and its intake took water: compareAllocations summed it in yearUseOver's at-intake branch. */
function reachedIntake(out: ModelOutput): void {
	const surface = out.summary.allocations!.nodes.find((n) => n.nodeId === 'b')!.sources.find((s) => s.waterSource === 'surface')!;
	expect(surface.measuredAt).toBe('intake');
	expect(surface.meanModelledM3PerYear, 'a take at the intake').toBeGreaterThan(0);
	const take = valuesOf(out, 'b', INTAKE_SERIES.take.key);
	expect(take, "Farm B's intake take series").toBeDefined();
	expect(Array.from(take!).reduce((s, v) => s + v, 0)).toBeGreaterThan(0);
}

function reachedByThePlainRun(out: ModelOutput): void {
	reachedObjectsTotal(reaching(), out);
	reachedUnlicensedYear(out);
	reachedForecastTail(out);
	reachedIntake(out);
}

/** The factors a snapshot holds for Farm A's water year in progress: the capture run's, and the one fitted on the days before the snapshot's. */
function snapshotFactors(snapshot: ModelStateSnapshot, input: ModelInput): { factor: number | undefined; before: number | undefined } {
	const i = input.model.nodes.findIndex((n) => n.id === 'a');
	const node = openSnapshot(snapshot, input).nodes[i]!;
	return { factor: node.allocationFactor, before: node.allocationFactorBefore };
}

/** Resumed inside a licensed water year under a full allocation (no cap): the first year's factor is the snapshot's, so fullAllocationFactors took its pinned branch. */
function reachedPinnedFirst(out: ModelOutput): void {
	const { factor } = snapshotFactors(captureModelState(reaching(), RESUME_ON), reaching());
	expect(out.startDate).toBe(RESUME_ON);
	expect(out.summary.allocations?.mode).toBe('fullAllocation');
	expect(valuesOf(out, 'a', ALLOCATION_SERIES.surfaceRoom.key), 'no cap: no allocation room series').toBeUndefined();
	expect(factor, 'the snapshot holds a factor').toBeGreaterThan(0);
	expect(factor).not.toBe(1);
	const got = valuesOf(out, 'a', FACTOR)!;
	expect(Array.from(got.slice(0, dayOf(out, '2009-09-30') + 1)).every((v) => v === factor), 'the resumed days of the year keep the pinned factor').toBe(true);
}

/** Resumed from the snapshot as an outlook reads it: the first year's factor is factorBefore's figure, which is not the capture run's, so this run's output carries it. */
function reachedFactorBefore(out: ModelOutput): void {
	const { factor, before } = snapshotFactors(captureModelState(reaching(), RESUME_ON), reaching());
	expect(before, 'the snapshot holds the factor fitted on the days before it').toBeGreaterThan(0);
	expect(before).not.toBe(factor);
	expect(valuesOf(out, 'a', FACTOR)![0]).toBe(before);
}

const cases: [name: string, run: () => ModelOutput, reached?: (out: ModelOutput) => void][] = [
	['invented catchment', () => runModel(testCatchment())],
	['invented catchment, record-wide statistics, allocations compared', () => runModel(withAllocations([SURFACE, GROUNDWATER], 'none', borehole))],
	['invented catchment, capped, with a borehole', () => runModel(capped())],
	['invented catchment, capped, resumed on 2006-10-01', () => runModelFrom(captureModelState(capped(), '2006-10-01'), capped())],
	['invented catchment, capped, resumed on 2009-05-17', () => runModelFrom(captureModelState(capped(), '2009-05-17'), capped())],
	['invented catchment, full allocation', () => runModel(withAllocations([SURFACE, GROUNDWATER], 'fullAllocation', borehole))],
	['invented catchment, full allocation: demand objects, a lapsed licence year, a take at the intake, a forecast tail', () => runModel(reaching()), reachedByThePlainRun],
	['the same, resumed on 2009-05-17 (not capped)', () => runModelFrom(captureModelState(reaching(), RESUME_ON), reaching()), reachedPinnedFirst],
	['the same, resumed on 2009-05-17 knowing only the days before it', () => runModelFrom(withAllocationKnownBefore(captureModelState(reaching(), RESUME_ON), reaching()), reaching()), reachedFactorBefore],
	['the capped network of limit-bound-summing-noise', () => runModel(JSON.parse(readFileSync(new URL('../fixtures/limit-bound-summing-noise.input.json', import.meta.url), 'utf8')) as ModelInput)],
	// Seeds chosen for what they hold: 5 a drought restriction and land cover on 20 units, 8 and 26 caps that are reached
	// (26 on groundwater), 18 a full allocation, 36 allocations compared on 25 units over 8 years, 11 and 13 the longest plain runs.
	...[5, 8, 11, 13, 18, 26, 36].map((seed): [string, () => ModelOutput] => [`random network, seed ${seed}`, () => runModel(randomInput(seed))]),
	// 15, 24 and 26: units with allocations whose dam rules send water out of the catchment.
	...[15, 24, 26].map((seed): [string, () => ModelOutput] => [`random network with base flow and transfers out, seed ${seed}`, () => runModel(randomInput(seed, { baseflow: true, externalTransfers: true }))])
];

describe.skipIf(!(process.platform === 'linux' && process.arch === 'x64'))('the output of a run, to the bit', () => {
	const pins = JSON.parse(readFileSync(PINS, 'utf8')) as Pins;
	const written: Pins = { engineVersion: ENGINE_VERSION, platform: `${process.platform}/${process.arch}`, cases: {} };

	for (const [name, run, reached] of cases) {
		it(name, () => {
			const out = run();
			// Before the hashes, and in write mode too: a case that no longer reaches its path fails here.
			reached?.(out);
			const got = fingerprint(out);
			written.cases[name] = got;
			if (WRITE) return;
			const want = pins.cases[name];
			expect(want, `no pin for "${name}": see the head of this file`).toBeDefined();
			const moved = [...new Set([...Object.keys(want!), ...Object.keys(got)])].filter((k) => want![k] !== got[k]).sort();
			expect(
				moved,
				pins.engineVersion === ENGINE_VERSION
					? `these fields' numbers changed at least one bit with ENGINE_VERSION still ${ENGINE_VERSION}: a change that is not meant to move figures moved them (the head of this file)`
					: `these fields' numbers changed since the pins were written on engine ${pins.engineVersion}: if the bump to ${ENGINE_VERSION} is meant to move them, regenerate the pins (the head of this file)`
			).toEqual([]);
		});
	}

	it('pins every case, and no case that is gone', () => {
		if (WRITE) return;
		expect(Object.keys(pins.cases).sort()).toEqual(cases.map(([name]) => name).sort());
	});

	afterAll(() => {
		if (WRITE) writeFileSync(PINS, `${JSON.stringify(written, null, '\t')}\n`);
	});
});

// ---------------------------------------------------------------------------
// The builders a run does not call
// ---------------------------------------------------------------------------
//
// The second day-loop sweep (6cae9b8ab) also moved loops in functions that
// runModel never reaches, or reaches only on inputs the runs above do not
// hold: the rain record's checks, the CHIRPS fit's keep-dry guard, the
// accumulation windows, the flow record's gap filling, the fit scores, the
// recession analysis and its hold-out, an ensemble member's measures, an
// outlook member's season and the farm view's projection. Each gets a case
// here on invented records of twelve years (long enough for on-stack
// replacement, the reason the loops were moved), its result hashed field by
// field against ../fixtures/output-bits.builders.pins.json, and each first
// asserts on its own result that the moved loop ran. replayLimitBound
// (allocations/limitBoundReplay.ts, test support that tests read `limitBound`
// against) is pinned the same way, and was before its own loop moved to
// replayOver: a one-bit change to the room it sums again fails both of its
// cases (tried once, 2026-12-26).
//
// These pins were written by running this file, unchanged, on origin/main at
// d847c9b87, the engine before that sweep (and before replayLimitBound's
// loop moved), so a pass here compares the moved loops with the code before
// the move. Five cases pin code whose loops the first sweep had already moved
// at d847c9b87 (the forecast summary; the farm view's window figures; and
// classifyWaterYears, sharedDaysChange and heavyDayShare, added later the
// same day with their pins from d847c9b87 too). So the file was also run on
// d6b71ea83, the engine before that first sweep: every builder's hashes are
// the same there, except replayLimitBound's, which did not exist yet.
//
// A pin fails on a changed order of additions only where its values make the
// rounding depend on the order. Each sum was reversed on its own in a scratch
// copy to see that it does (docs/engine-audit.md § Day loops and kept
// objects, with the sums that cannot show it and why). A new case needs the
// same check: whole numbers, one value or a rounded result hide the order.

const RECORD_FROM = '2001-10-01';
const RECORD_DAYS = toEpochDay('2013-09-30') - toEpochDay(RECORD_FROM) + 1;
const R0 = toEpochDay(RECORD_FROM);
const monthAt = (i: number) => new Date((R0 + i) * 86_400_000).getUTCMonth() + 1;
const recordDay = (iso: string) => toEpochDay(iso) - R0;
const winter = (m: number) => m >= 5 && m <= 9;
/** A fixed sequence in [0, 1) (a 32-bit linear congruential generator): the same floats on every machine. */
function sequence(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
		return s / 4_294_967_296;
	};
}

// Invented records, winter rain: a gauge's rain, CHIRPS beside it (wetter, and scattered about it), the flow those
// rains would give a small river (a store that drains a little every day), a model's attempt at it and a
// neighbouring record.
const ZERO_FROM = '2005-06-01';
const ZERO_TO = '2005-08-15';
const BLANK_WINDOWS = ['2003-01-11', '2006-02-03', '2008-12-20', '2011-01-07'];
const OUTAGE_FROM = '2009-03-01';
const OUTAGE_DAYS = 20;
function inventedRecords() {
	const r = sequence(973);
	const gauge: (number | null)[] = new Array(RECORD_DAYS);
	const chirps: (number | null)[] = new Array(RECORD_DAYS);
	const flow = new Float64Array(RECORD_DAYS);
	const model = new Float64Array(RECORD_DAYS);
	const neighbour: (number | null)[] = new Array(RECORD_DAYS);
	let store = 4;
	for (let i = 0; i < RECORD_DAYS; i++) {
		const w = winter(monthAt(i));
		const rain = r() < (w ? 0.42 : 0.1) ? r() * r() * (w ? 70 : 28) : 0;
		gauge[i] = rain;
		chirps[i] = rain * (0.75 + 0.9 * r()) + (r() < 0.08 ? r() * 6 : 0);
		store = store * 0.965 + rain * 0.11 + 0.01;
		flow[i] = store * 0.3;
		model[i] = flow[i]! * (0.7 + 0.55 * r()) + 0.004;
		neighbour[i] = flow[i]! * 1.35 * (0.85 + 0.3 * r());
	}
	return { gauge, chirps, flow, model, neighbour };
}

/** The gauge's rain as a record with faults: a zero run through a winter that CHIRPS saw rain in, four short blanks and an outage each ended by one large reading, three negative days and an impossible one. */
function faultyRain() {
	const { gauge, chirps } = inventedRecords();
	const values = [...gauge];
	const sat = [...chirps];
	for (let i = recordDay(ZERO_FROM); i <= recordDay(ZERO_TO); i++) values[i] = 0;
	for (const [k, iso] of BLANK_WINDOWS.entries()) {
		const i = recordDay(iso);
		for (let j = 0; j < 5; j++) values[i + j] = null;
		values[i + 5] = 48.25 + k * 7.5;
		// CHIRPS saw the rain inside the blank days and next to none round the reading.
		sat[i + 1] = 18.125;
		sat[i + 2] = 21.5 + k;
		sat[i + 3] = 14.75;
		sat[i + 4] = 0;
		sat[i + 5] = 0.5;
		sat[i + 6] = 0;
	}
	const o = recordDay(OUTAGE_FROM);
	for (let j = 0; j < OUTAGE_DAYS; j++) {
		values[o + j] = null;
		sat[o + j] = j >= 12 && j <= 17 ? 11.25 + j / 8 : 0;
	}
	values[o + OUTAGE_DAYS] = 61.5;
	sat[o + OUTAGE_DAYS] = 0.25;
	sat[o + OUTAGE_DAYS + 1] = 0;
	const series = { rain_catchment_mm: { startDate: RECORD_FROM, values }, rain_chirps_mm: { startDate: RECORD_FROM, values: sat } };
	return { series, catchment: series.rain_catchment_mm as DailySeries, chirps: series.rain_chirps_mm as DailySeries };
}
const keptDry = () => ({ ...defaultZeroRainSettings(), keepDry: [{ start: '2005-05-15', end: '2005-08-31', reason: 'invented: the observer says it was dry' }] });

/** The flow record with a three-day gap, a thirty-day gap and its last year missing. */
const GAP_SHORT = '2004-07-10';
const GAP_LONG = '2007-06-05';
function gappyFlow(): { record: DailySeries; donor: DailySeries } {
	const { flow, neighbour } = inventedRecords();
	const values: (number | null)[] = Array.from(flow);
	for (let j = 0; j < 3; j++) values[recordDay(GAP_SHORT) + j] = null;
	for (let j = 0; j < 30; j++) values[recordDay(GAP_LONG) + j] = null;
	return { record: { startDate: RECORD_FROM, values }, donor: { startDate: RECORD_FROM, values: neighbour } };
}
const FILL_SPEC = { interpolateMaxDays: 5, donor: 'flow_logger_m3s', donorMaxDays: 60, donorMinOverlapDays: 365 } as FlowGapFillSpec;

/** A run as the backend hands it to the farm view (views/farmProjection.test.ts asRun): stored values, a missing day as null. */
function storedRun(input: ModelInput, out: ModelOutput): ProjectionRun {
	const byKey = new Map(out.series.map((s) => [`${s.nodeId ?? ''}|${s.key}`, s.values.map((v) => (Number.isFinite(v) ? v : null))]));
	return {
		startDate: out.startDate,
		endDate: out.endDate,
		nodes: input.model.nodes,
		transfers: input.model.transfers,
		crops: input.model.crops,
		cropAreas: input.model.cropAreas,
		...runApanRows(input.settings, input.model.nodes),
		...(input.model.irrigationSystems ? { irrigationSystems: input.model.irrigationSystems } : {}),
		...(input.model.demandObjects ? { demandObjects: input.model.demandObjects } : {}),
		series: (nodeId, key) => byKey.get(`${nodeId ?? ''}|${key}`)
	};
}

// A longer natural flow, m³ a day, winter peaks and wet and dry years: 28 complete water years (one of them with a
// day missing) and a part year at either end, so `auto` takes quintiles and every class holds years.
const LONG_FROM = '1985-07-10';
const LONG_TO = '2013-12-20';
const LONG_MISSING = '1996-08-09';
function longNaturalFlow(): number[] {
	const r = sequence(1985);
	const d0 = toEpochDay(LONG_FROM);
	const q: number[] = [];
	let store = 3;
	let year = NaN;
	let wetness = 1;
	for (let d = d0; d <= toEpochDay(LONG_TO); d++) {
		if (waterYearOf(d) !== year) {
			year = waterYearOf(d);
			wetness = 0.4 + 1.3 * r();
		}
		const w = winter(new Date(d * 86_400_000).getUTCMonth() + 1);
		const rain = r() < (w ? 0.4 : 0.1) ? r() * r() * (w ? 60 : 25) * wetness : 0;
		store = store * 0.97 + rain * 0.1 + 0.01;
		q.push(store * 25_920);
	}
	q[toEpochDay(LONG_MISSING) - d0] = NaN;
	return q;
}

/** Two versions of one rain record: the later one starts and ends later, has every fifth day revised, and lacks days the first holds (and the first some that it holds). */
const REVISED_FROM = '2002-02-15';
function twoVersions(): { x: DailySeries; y: DailySeries } {
	const { gauge, chirps } = inventedRecords();
	const first = recordDay(REVISED_FROM);
	const x = gauge.slice(0, RECORD_DAYS - 200);
	const y = gauge.slice(first).map((v, i) => (i % 5 === 0 ? chirps[first + i]! : v));
	// Blank only in x, only in y, and in both.
	for (let i = 900; i < 960; i++) x[i] = null;
	for (let i = 1_500; i < 1_570; i++) y[i - first] = null;
	for (let i = 2_300; i < 2_310; i++) x[i] = y[i - first] = null;
	return { x: { startDate: RECORD_FROM, values: x }, y: { startDate: REVISED_FROM, values: y } };
}
const HEAVY_MM = [10, 25] as const;

const OUTLOOK_SEASON: OutlookSeason = { decisionDate: '2008-10-01', seasonEnd: '2009-04-30' };
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

// Each case returns the fields to hash, one hash each, after asserting on them that the moved loop ran.
const builderCases: [name: string, build: () => Record<string, unknown>][] = [
	[
		'zeroRainRuns: a zero run through a winter (quality.ts zeroRunOver)',
		() => {
			const z = zeroRainRuns(faultyRain().catchment);
			const run = z.runs.find((x) => x.startDate <= ZERO_FROM && x.endDate >= ZERO_TO);
			expect(run, 'the winter zero run is flagged').toBeDefined();
			expect(run!.wetDays, 'its wet-season days were counted').toBeGreaterThan(60);
			return z as unknown as Record<string, unknown>;
		}
	],
	[
		'checkPeriods: negative and impossible rain (checkPeriods.ts minOver, maxOver)',
		() => {
			const { catchment, chirps } = faultyRain();
			const values = [...catchment.values];
			const n = recordDay('2010-07-04');
			values[n] = -2.5;
			values[n + 1] = -0.125;
			values[n + 2] = -7.75;
			const x = recordDay('2012-08-19');
			values[x] = 912.5;
			values[x + 1] = 1_340.25;
			const periods = checkPeriods('invented-gauge', 'rain_catchment_mm', { startDate: RECORD_FROM, values }, undefined, chirps);
			const negative = periods.find((p) => p.check === 'negative');
			const outlier = periods.find((p) => p.check === 'outlier');
			expect((negative?.params as { min?: number } | undefined)?.min, 'the lowest of the negative days').toBe(-7.75);
			expect((outlier?.params as { max?: number } | undefined)?.max, 'the highest of the outlier days').toBe(1_340.25);
			return { periods, kinds: periods.map((p) => p.days) };
		}
	],
	[
		'chirpsBiasFactors: a kept-dry winter that CHIRPS contradicts (rain.ts keptDryChirpsOver)',
		() => {
			const c = chirpsBiasFactors(faultyRain().series, 'monthly', keptDry());
			expect(c, 'a correction').not.toBeNull();
			expect(c!.doubtfulKeepDry?.length, 'the kept-dry run is doubted').toBeGreaterThan(0);
			expect(c!.doubtfulKeepDry![0]!.chirpsMm).toBeGreaterThan(c!.doubtfulKeepDry![0]!.limitMm);
			// The same guard on CHIRPS as it reads (no month factors): with the factors, this record's sum comes out the same bits in either direction.
			const raw = chirpsBiasFactors(faultyRain().series, 'none', keptDry())?.doubtfulKeepDry;
			expect(raw?.length, 'doubted without the factors too').toBeGreaterThan(0);
			expect(raw![0]!.chirpsMm).not.toBe(c!.doubtfulKeepDry![0]!.chirpsMm);
			return { ...c, 'doubtfulKeepDry.raw': raw };
		}
	],
	[
		'detectAccumulations: blanks ended by a large reading, and an outage (accumulation.ts chirpsSumOver)',
		() => {
			const { catchment, chirps } = faultyRain();
			const found = detectAccumulations(catchment, chirps, () => 1.1);
			for (const iso of BLANK_WINDOWS) expect(found.some((c) => c.from === toEpochDay(iso) && c.to === c.from + 5 && c.runChirpsMm > 0), `a window from ${iso}`).toBe(true);
			expect(found.some((c) => c.outageDays === OUTAGE_DAYS && c.runChirpsMm > 0), 'the reading that ends the outage').toBe(true);
			return { candidates: found };
		}
	],
	[
		'rainAccumulations: detected windows and a listed one (accumulation.ts listedReadingsOver, detectedReadingsOver)',
		() => {
			const { series } = faultyRain();
			const zr = { ...defaultZeroRainSettings(), addAccumulations: [{ start: '2012-06-03', end: '2012-06-09', reason: 'invented: read once after a week away' }] };
			const acc = rainAccumulations(series, zr, 'monthly');
			expect(acc, 'accumulations').not.toBeNull();
			expect(acc!.windows.length, 'the detected windows, the outage and the listed one').toBeGreaterThanOrEqual(BLANK_WINDOWS.length + 2);
			expect(acc!.windows.some((w) => w.source === 'listed' && w.totalMm > 0), 'the listed window holds recorded rain').toBe(true);
			expect(acc!.windows.filter((w) => w.source === 'detected' && w.totalMm > 0).length, 'detected windows with recorded rain').toBeGreaterThan(BLANK_WINDOWS.length);
			return { mode: acc!.mode, windows: acc!.windows, skipped: acc!.skipped.length, values: [...acc!.values.entries()] };
		}
	],
	[
		'fitDonor and fillFlowGaps: a short gap, a long gap filled from a neighbour (flowGapFill.ts donorSumsOver, clampOver)',
		() => {
			const { record, donor } = gappyFlow();
			const fit = fitDonor(record, donor, 'flow_logger_m3s');
			expect(fit.overlapDays, 'the days both records hold').toBe(RECORD_DAYS - 33);
			expect(fit.ratio).toBeGreaterThan(0);
			const fill = fillFlowGaps('flow_observed_m3s', record, FILL_SPEC, donor);
			expect(fill.summary.interpolatedDays).toBe(3);
			expect(fill.summary.donorDays, 'the long gap came from the neighbour').toBe(30);
			expect(fill.summary.donor?.ratio).toBe(fit.ratio);
			return { fit, values: fill.values, code: fill.code, summary: fill.summary };
		}
	],
	[
		'fitScores and fdcSignatures: twelve years of flow against a model (calibrate/objective.ts pairSumsOver, fdcLowOver)',
		() => {
			const { flow, model } = inventedRecords();
			const years = Int32Array.from(flow, (_, i) => waterYearOf(R0 + i));
			const scores = fitScores(flow, model, years);
			const fdc = fdcSignatures(flow, model);
			expect(Object.values(scores).filter(finite).length, 'finite scores').toBeGreaterThan(3);
			expect(finite(fdc.fdcLowPct), 'the low-flow bias').toBe(true);
			return { ...(scores as unknown as Record<string, unknown>), fdcAlone: fdc };
		}
	],
	[
		'recessionPoints and fitRecession by each method, and the hold-out (recession/analysis.ts, plausibility/signatures.ts holdoutErrorsOver)',
		() => {
			const { gauge, flow, model } = inventedRecords();
			const segments = recessionSegments({ flowM3s: flow, rainMm: gauge });
			expect(segments.length, 'recession segments').toBeGreaterThan(10);
			const res: Record<string, unknown> = { segments };
			for (const method of ['ETS', 'BN', 'backwards'] as const) {
				const points = recessionPoints(flow, segments, method);
				expect(points.length, `${method}: points`).toBeGreaterThan(20);
				const law = fitRecession(points);
				expect(law, `${method}: a fitted law`).not.toBeNull();
				res[`points.${method}`] = points;
				res[`law.${method}`] = law;
			}
			const held = recessionHoldout(flow, model, segments);
			expect(held.law, 'a law fitted on the kept segments').not.toBeNull();
			expect(held.days, 'held-out days scored').toBeGreaterThan(0);
			res.holdout = held;
			// The scattered flow on the same segments: its windows' lines fit badly, so the squared residuals are not lost in R² = 1 − a hair, as they are on the smooth one.
			const scattered = recessionPoints(model, segments, 'ETS');
			expect(scattered.filter((p) => p.weight < 0.9).length, 'windows a line fits badly').toBeGreaterThan(20);
			res['points.scattered'] = scattered;
			const swapped = recessionHoldout(model, flow, segments);
			expect(swapped.lawSkill, "the law's skill on the scattered flow").not.toBeNull();
			res['holdout.scattered'] = swapped;
			return res;
		}
	],
	[
		'memberMetrics: a run of the invented catchment as an ensemble member (uncertainty/ensemble.ts flowSumsOver)',
		() => {
			const input = testCatchment({ recordWide: true });
			// An ensemble needs an observed flow record: the invented one, from its own first day.
			input.series.flow_observed_m3s = { startDate: RECORD_FROM, values: Array.from(inventedRecords().flow) };
			const ctx = ensembleContext(input, resolveEnsembleOptions(input, { members: 40 }).options, false);
			const m = memberMetrics(ctx, runModel(input));
			expect(Object.values(m).filter(finite).some((v) => v > 0), 'a positive MAR').toBe(true);
			return m as unknown as Record<string, unknown>;
		}
	],
	[
		'outlookMember: three analogue seasons of the invented catchment (outlook/outlook.ts nodeSeasonOver)',
		() => {
			const input = testCatchment();
			const { baseRun, snapshot } = outlookBaseAndSnapshot(input, OUTLOOK_SEASON.decisionDate);
			expect(snapshot, 'a snapshot of the decision date').not.toBeNull();
			const res: Record<string, unknown> = {};
			for (const a of outlookAnalogues(baseRun, OUTLOOK_SEASON).analogues.slice(0, 3)) {
				const { member, problems } = runOutlookMember(snapshot!, input, baseRun, OUTLOOK_SEASON, a);
				expect(problems).toEqual([]);
				expect(member!.demandM3, 'a season of demand').toBeGreaterThan(0);
				expect(Object.values(member!.farms).some((f) => f.suppliedM3 > 0), 'a farm was supplied').toBe(true);
				res[`member.${a.waterYear}`] = member;
			}
			expect(Object.keys(res)).toHaveLength(3);
			return res;
		}
	],
	[
		'farmProjection: each farm of the invented catchment (views/farmProjection.ts monthSumsOver, valSumOver)',
		() => {
			const input = testCatchment({ recordWide: true });
			const run = storedRun(input, runModel(input));
			const analysis = analyseSeason(run);
			const res: Record<string, unknown> = {};
			for (const n of input.model.nodes.filter((x) => x.kind === 'farm')) {
				const p = farmProjection(run, n.id, analysis);
				expect(p.monthly, `${n.id}: twelve months`).toHaveLength(12);
				expect(JSON.stringify(p.monthly), `${n.id}: months with figures`).toMatch(/[1-9]\d*\.\d{3,}/);
				res[`farm.${n.id}`] = p;
			}
			expect(Object.keys(res).length, 'farms').toBeGreaterThan(1);
			return res;
		}
	],
	[
		'runForecastChecked: the forecast summary of the catchment with a forecast tail (forecast.ts farmForecastOver, forecastRainOver)',
		() => {
			const out = runForecastChecked(reaching());
			expect(out.forecastFrom).toBe(TAIL_FROM);
			expect(out.summary.forecast, 'a forecast summary').toBeDefined();
			expect(JSON.stringify(out.summary.forecast), 'with figures').toMatch(/[1-9]\d*\.\d{3,}/);
			// The tail's rain above is whole millimetres, whose sum is exact in any order: once more with fractions.
			const fractions = reaching();
			const tail = fractions.series.rain_forecast_mm!;
			fractions.series.rain_forecast_mm = { ...tail, values: tail.values.map((v, i) => (v ? v * 1.13 + (i % 7) * 0.3 : v)) };
			const again = runForecastChecked(fractions).summary.forecast;
			expect(again!.rainMm, 'rain with fractions').toBeGreaterThan(out.summary.forecast!.rainMm);
			expect(Number.isInteger(again!.rainMm)).toBe(false);
			return { ...out.summary.forecast, fractions: again };
		}
	],
	[
		'classifyWaterYears: 27 complete years and 11, by each method (views/yearClasses.ts yearOver)',
		() => {
			const long = { startDate: LONG_FROM, naturalM3Day: longNaturalFlow() };
			// The twelve-year record's flow with a day missing: eleven years, whose tercile bounds fall on a rank exactly.
			const flow = Array.from(inventedRecords().flow, (v) => v * 86_400);
			flow[recordDay('2005-02-11')] = NaN;
			const short = { startDate: RECORD_FROM, naturalM3Day: flow };
			const res = {
				'long.auto': classifyWaterYears(long),
				'long.terciles': classifyWaterYears(long, { method: 'terciles' }),
				'long.quintiles': classifyWaterYears(long, { method: 'quintiles' }),
				'short.auto': classifyWaterYears(short),
				'short.quintiles': classifyWaterYears(short, { method: 'quintiles' })
			};
			expect(res['long.auto'].years.length, 'enough complete years for auto to take quintiles').toBeGreaterThanOrEqual(YEAR_CLASS_QUINTILE_MIN_YEARS);
			expect(res['long.auto'].method).toBe('quintiles');
			expect(res['short.auto'].method, 'auto on the short record').toBe('terciles');
			expect(res['long.auto'].excluded.map((y) => y.reason), 'a part year at either end and a year with a missing day').toEqual(['partial', 'missingDays', 'partial']);
			expect(res['short.auto'].excluded.map((y) => y.reason)).toEqual(['missingDays']);
			for (const [k, c] of Object.entries(res)) {
				expect(c.classes.map((x) => x.id), k).toEqual(YEAR_CLASS_IDS[c.method]);
				expect(c.classes.every((x) => x.waterYears.length > 0), `${k}: years in every class`).toBe(true);
				expect(c.boundsM3, `${k}: bounds`).toHaveLength(c.classes.length - 1);
			}
			const totals = (c: (typeof res)['long.auto']) => new Set(c.years.map((y) => y.naturalM3));
			expect(res['long.terciles'].boundsM3.some((b) => totals(res['long.terciles']).has(b)), 'bounds between two years').toBe(false);
			expect(res['short.auto'].boundsM3.every((b) => totals(res['short.auto']).has(b)), "bounds on a year's own total").toBe(true);
			return res;
		}
	],
	[
		'sharedDaysChange: two versions of a rain record (compare.ts sharedDaysOver)',
		() => {
			const { x, y } = twoVersions();
			const c = sharedDaysChange(x, y);
			expect(c, 'shared days').not.toBeNull();
			expect(c!.shared, 'fewer days than either record').toBeLessThan(Math.min(x.values.length, y.values.length));
			expect(c!.first).toBe(REVISED_FROM);
			const pairs = Array.from({ length: c!.shared }, (_, i) => [x.values[i + recordDay(REVISED_FROM)], y.values[i]] as const);
			const missing = [pairs.filter(([a, b]) => a === null && b !== null).length, pairs.filter(([a, b]) => a !== null && b === null).length, pairs.filter(([a, b]) => a === null && b === null).length];
			expect(missing, 'days missing in the first only, the second only, both').toEqual([60, 70, 10]);
			const unequal = pairs.filter(([a, b]) => a !== null && b !== null && a !== b).length;
			expect(unequal, 'days with two unequal values').toBeGreaterThan(100);
			expect(c!.changed, 'a day missing in one only differs too; one missing in both does not').toBe(unequal + 130);
			expect(c!.totalA).not.toBe(c!.totalB);
			return c as unknown as Record<string, unknown>;
		}
	],
	[
		'heavyDayShare: twelve years of rain at two thresholds (quantileMap.ts heavyDaysOver)',
		() => {
			const rain = inventedRecords().gauge as number[];
			const wet = rain.filter((v) => v > 0).length;
			const res: Record<string, unknown> = {};
			for (const mm of HEAVY_MM) {
				const h = heavyDayShare(rain, mm);
				expect(h.heavyDays, `days of ${mm} mm or more`).toBeGreaterThan(50);
				expect(h.heavyDays, `wet days under ${mm} mm`).toBeLessThan(wet);
				expect(h.share, `a part share at ${mm} mm`).toBeGreaterThan(0);
				expect(h.share).toBeLessThan(1);
				res[`from${mm}mm`] = h;
			}
			return res;
		}
	],
	...(
		[
			['the capped invented catchment', capped, false],
			['the capped network of limit-bound-summing-noise', () => JSON.parse(readFileSync(new URL('../fixtures/limit-bound-summing-noise.input.json', import.meta.url), 'utf8')) as ModelInput, true]
		] as [string, () => ModelInput, boolean][]
	).map(([what, input, drifts]): [string, () => Record<string, unknown>] => [
		`replayLimitBound: ${what} (allocations/limitBoundReplay.ts)`,
		() => {
			const replay = replayLimitBound(input(), runModel(input()));
			expect(replay.length, 'a capped source').toBeGreaterThan(0);
			expect(replay.some((r) => r.now.some((y) => y.days > 0)), 'days the limit bound').toBe(true);
			expect(replay.every((r) => Number.isFinite(r.maxDriftM3)), 'a drift figure for each').toBe(true);
			expect(replay.some((r) => r.maxDriftM3 > 0), 'the use summed again leaves the run’s counter').toBe(drifts);
			return Object.fromEntries(replay.map((r) => [`${r.nodeId}.${r.waterSource}`, r]));
		}
	])
];

describe.skipIf(!(process.platform === 'linux' && process.arch === 'x64'))('the builders a run does not call, to the bit', () => {
	const pins = JSON.parse(readFileSync(BUILDER_PINS, 'utf8')) as Pins;
	const written: Pins = { engineVersion: ENGINE_VERSION, platform: `${process.platform}/${process.arch}`, cases: {} };

	for (const [name, build] of builderCases) {
		it(name, () => {
			const res = build();
			const got: Fingerprint = {};
			for (const k of Object.keys(res).sort()) if (res[k] !== undefined && typeof res[k] !== 'string') got[k] = bitsOf(res[k]);
			expect(Object.keys(got).length, 'fields to hash').toBeGreaterThan(0);
			written.cases[name] = got;
			if (WRITE_BUILDERS) return;
			const want = pins.cases[name];
			expect(want, `no pin for "${name}": see the head of this file`).toBeDefined();
			const moved = [...new Set([...Object.keys(want!), ...Object.keys(got)])].filter((k) => want![k] !== got[k]).sort();
			expect(moved, `these fields' numbers changed at least one bit since the pins were written (engine ${pins.engineVersion}, now ${ENGINE_VERSION}): the head of this file`).toEqual([]);
		});
	}

	it('pins every case, and no case that is gone', () => {
		if (WRITE_BUILDERS) return;
		expect(Object.keys(pins.cases).sort()).toEqual(builderCases.map(([name]) => name).sort());
	});

	afterAll(() => {
		if (WRITE_BUILDERS) writeFileSync(BUILDER_PINS, `${JSON.stringify(written, null, '\t')}\n`);
	});
});

// A pin only sees a changed order of additions where the case's values make the rounding depend on it. For the
// builders whose result is plain sums of the days handed to them, giving them the same days in the other direction is
// that change, so it can be committed: each sum must move in its bits and stay the same sum. (For the rest it was
// tried by reversing the loops in a scratch copy: docs/engine-audit.md § Day loops and kept objects.)
describe('the builder cases hold sums that show a changed order of additions', () => {
	const moves = (what: string, a: number, b: number) => {
		expect(a, `${what}: the same bits in the other direction, so its pin would not see a reversed sum`).not.toBe(b);
		expect(Math.abs(a - b), `${what}: still the same sum`).toBeLessThan(1e-9 * Math.abs(a));
	};

	it('classifyWaterYears: most years, and a bound', () => {
		const q = longNaturalFlow();
		const back = [...q];
		const ends = (y: number) => [toEpochDay(`${y}-10-01`), toEpochDay(`${y + 1}-09-30`)].map((d) => d - toEpochDay(LONG_FROM)) as [number, number];
		const forward = classifyWaterYears({ startDate: LONG_FROM, naturalM3Day: q });
		for (const { waterYear } of forward.years) {
			const [from, to] = ends(waterYear);
			back.splice(from, to - from + 1, ...q.slice(from, to + 1).reverse());
		}
		const reversed = classifyWaterYears({ startDate: LONG_FROM, naturalM3Day: back });
		const moved = forward.years.filter((y, i) => y.naturalM3 !== reversed.years[i]!.naturalM3);
		expect(moved.length).toBeGreaterThan(forward.years.length / 2);
		for (const y of moved) moves(`${y.waterYear}`, y.naturalM3, reversed.years.find((z) => z.waterYear === y.waterYear)!.naturalM3);
		expect(forward.boundsM3).not.toEqual(reversed.boundsM3);
	});

	it('sharedDaysChange: both totals', () => {
		const { x, y } = twoVersions();
		const c = sharedDaysChange(x, y)!;
		const n = recordDay(REVISED_FROM);
		const back = sharedDaysChange({ startDate: REVISED_FROM, values: x.values.slice(n, n + c.shared).reverse() }, { startDate: REVISED_FROM, values: y.values.slice(0, c.shared).reverse() })!;
		expect([back.shared, back.changed]).toEqual([c.shared, c.changed]);
		moves('totalA', c.totalA, back.totalA);
		moves('totalB', c.totalB, back.totalB);
	});

	it('heavyDayShare: the total and the heavy days, at each threshold', () => {
		const rain = inventedRecords().gauge as number[];
		for (const mm of HEAVY_MM) {
			const a = heavyDayShare(rain, mm);
			const b = heavyDayShare([...rain].reverse(), mm);
			expect(b.heavyDays).toBe(a.heavyDays);
			moves(`the total (${mm} mm)`, a.totalMm, b.totalMm);
			moves(`the heavy days (${mm} mm)`, a.heavyTotalMm, b.heavyTotalMm);
		}
	});

	it("windowSummary: a year of each farm's demand and supply", () => {
		const input = testCatchment({ recordWide: true });
		const run = storedRun(input, runModel(input));
		const [from, to] = ['2008-10-01', '2009-09-30'];
		const i = toEpochDay(from) - toEpochDay(run.startDate);
		const n = toEpochDay(to) - toEpochDay(from) + 1;
		for (const farm of input.model.nodes.filter((x) => x.kind === 'farm'))
			for (const key of ['demand', 'supplied']) {
				const days = Array.from(run.series(farm.id, key)!).slice(i, i + n);
				moves(`${farm.id} ${key}`, windowSummary(days, from, from, to)!.sum, windowSummary([...days].reverse(), from, from, to)!.sum);
			}
	});
});

describe('the bit hash', () => {
	it('tells a last-bit difference, −0 from 0 and a changed order of additions apart', () => {
		expect(bitsOf([0.1 + 0.2])).not.toBe(bitsOf([0.3]));
		expect(bitsOf({ a: -0 })).not.toBe(bitsOf({ a: 0 }));
		expect(bitsOf([0.1 + 0.2 + 0.3])).not.toBe(bitsOf([0.1 + (0.2 + 0.3)]));
		expect(bitsOf(new Float64Array([1, 2]))).toBe(bitsOf([1, 2]));
		expect(bitsOf({ a: 1, b: 2 })).toBe(bitsOf({ b: 2, a: 1 }));
		expect(bitsOf({ a: 1, text: 'x' })).toBe(bitsOf({ a: 1, text: 'y' }));
		expect(bitsOf([1, null])).not.toBe(bitsOf([1, 0]));
	});
});
