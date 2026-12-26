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
// random networks. Not covered: the builders outside a run (forecast, farm
// projection, outlook, rain quality, gap filling, recession analysis).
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
// the commit. Never regenerate to get a refactor through.
import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import type { AllocationEntry } from './allocations/compare';
import { INTAKE_SERIES } from './allocations/intake';
import { ALLOCATION_SERIES } from './allocations/mode';
import { toEpochDay } from './calendar';
import { testCatchment } from './outlook/testCatchment';
import type { DemandObject, ModelInput, ModelOutput } from './project';
import { captureModelState, runModel, runModelFrom } from './run';
import { randomInput } from './testing/fuzz';
import { ENGINE_VERSION } from './version';
import { Hasher } from './warmstart/plain';
import { openSnapshot, withAllocationKnownBefore, type ModelStateSnapshot } from './warmstart/snapshot';

const PINS = new URL('../fixtures/output-bits.pins.json', import.meta.url);
const WRITE = process.env.OUTPUT_BITS === 'write';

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
