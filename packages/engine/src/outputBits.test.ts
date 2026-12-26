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
import { testCatchment } from './outlook/testCatchment';
import type { ModelInput, ModelOutput } from './project';
import { captureModelState, runModel, runModelFrom } from './run';
import { randomInput } from './testing/fuzz';
import { ENGINE_VERSION } from './version';
import { Hasher } from './warmstart/plain';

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

const cases: [string, () => ModelOutput][] = [
	['invented catchment', () => runModel(testCatchment())],
	['invented catchment, record-wide statistics, allocations compared', () => runModel(withAllocations([SURFACE, GROUNDWATER], 'none', borehole))],
	['invented catchment, capped, with a borehole', () => runModel(capped())],
	['invented catchment, capped, resumed on 2006-10-01', () => runModelFrom(captureModelState(capped(), '2006-10-01'), capped())],
	['invented catchment, capped, resumed on 2009-05-17', () => runModelFrom(captureModelState(capped(), '2009-05-17'), capped())],
	['invented catchment, full allocation', () => runModel(withAllocations([SURFACE, GROUNDWATER], 'fullAllocation', borehole))],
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

	for (const [name, run] of cases) {
		it(name, () => {
			const got = fingerprint(run());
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
