// Recession segment detection on a noisy record (docs/model.md §2.10d
// "Segments"). segments.test.ts checks each rule on a clean curve with one
// day changed, and analysis.noise.test.ts checks the fit's weights on
// hand-made segments; here the segments are detected on whole synthetic
// records read through a noisy gauge, which is the path a real record takes.
// Invented numbers, no real catchment; seeded noise.
//
// The rule (§2.10d, segments.ts): a step from day t − 1 to day t is part of a
// recession when both days' flows are recorded and above zero, the rain on
// both days is known and at most 1 mm, and Q(t) < Q(t − 1) + eps, eps 0 by
// default: strictly falling, so a rise of any size and a flat day both end a
// run. A run from its peak p to its last day e is kept when e − p ≥ 6, as the
// segment [p + 1, e]: at least 6 days.
//
// Noise model: each day's flow is multiplied by e^(σ·z), z a standard normal
// drawn once per day and seed, so the records at two noise levels differ only
// in σ. On an exponential recession of rate K a step then rises when
// σ·(z(t) − z(t − 1)) ≥ K, which has probability Φ(−K ÷ (σ·√2)), and the
// rising steps at one σ are among those at any larger σ.
import { describe, expect, it } from 'vitest';
import { Rng } from '../random';
import { fitRecession, recessionPoints, recessionRateAt } from './analysis';
import { RECESSION_MIN_SEGMENTS } from './check';
import { recessionSegments, type RecessionSegment } from './segments';
import { exponential, quadratic, syntheticRecord, type SyntheticRecord } from './testSeries';

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
/** Twelve storms, each followed by 30 rain-free days. */
const PEAKS = [2, 4, 7, 12, 20, 35, 60, 100, 3, 9, 28, 50];
const DRY_DAYS = 30;
/** The clean record's segments: [storm + 2, storm + 30], 29 days each. */
const CLEAN_DAYS = PEAKS.length * (DRY_DAYS - 1);
/** Log-normal noise levels: none, 1 %, 2 % and 4 % of the flow. */
const SIGMAS = [0, 0.01, 0.02, 0.04];
/** The exponential record's rate, per day: a fall of 5 % a day (the flow halves in 14 days). */
const K = 0.05;
/** A slow recession: 2 % a day (the flow halves in 35 days). */
const K_SLOW = 0.02;
/** The power-law record: −dQ/dt = A2·Q² (b = 2), so 10 % a day at 10 m³/s and 2 % a day at 2 m³/s. */
const A2 = 0.01;
/** Where the fitted rates are compared, m³/s. */
const Q_REF = 10;

type Curve = (peak: number, t: number) => number;
interface Variant {
	sigma: number;
	/** Peaks are multiplied by this (a small stream: 0.01). */
	scale?: number;
	/** The record's resolution, m³/s: flows are rounded to a multiple of it. */
	quantum?: number;
	/** Recession days whose flow is set missing. */
	missing?: number;
}
interface Noisy extends SyntheticRecord {
	missingDays: number[];
}

/** The 12-storm record on `curve`, read through the noisy gauge of `v`. */
function record(curve: Curve, seed: number, v: Variant): Noisy {
	const r = syntheticRecord(
		PEAKS.map((p) => ({ peakM3s: p * (v.scale ?? 1), dryDays: DRY_DAYS })),
		curve
	);
	const rng = new Rng(seed);
	// One deviate per day, drawn before anything else, so two noise levels share them.
	const z = r.flowM3s.map(() => rng.normal());
	const flowM3s: (number | null)[] = r.flowM3s.map((q, t) => {
		const noisy = q! * Math.exp(v.sigma * z[t]!);
		return v.quantum ? Math.round(noisy / v.quantum) * v.quantum : noisy;
	});
	const missingDays: number[] = [];
	for (let i = 0; i < (v.missing ?? 0); i++) {
		const day = rng.pick(r.stormDays) + rng.int(3, DRY_DAYS - 1);
		flowM3s[day] = null;
		missingDays.push(day);
	}
	return { ...r, flowM3s, missingDays };
}

const daysIn = (segs: readonly RecessionSegment[]) => segs.reduce((a, [s, e]) => a + (e - s + 1), 0);
const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * §2.10d's rule written the other way round from segments.ts: every day that
 * starts a fall without one leading into it is a peak; follow the falls to
 * the last day; keep [peak + 1, last] when last − peak ≥ 6.
 */
function segmentsByDefinition(r: SyntheticRecord): RecessionSegment[] {
	const q = r.flowM3s;
	const n = q.length;
	const good = (t: number) => {
		const [f, rain] = [q[t], r.rainMm[t]];
		return f != null && f > 0 && rain != null && rain <= 1;
	};
	const fallsInto = (t: number) => t >= 1 && t < n && good(t - 1) && good(t) && q[t]! < q[t - 1]!;
	const out: RecessionSegment[] = [];
	for (let p = 0; p < n; p++) {
		if (fallsInto(p) || !fallsInto(p + 1)) continue;
		let e = p + 1;
		while (fallsInto(e + 1)) e++;
		if (e - p >= 6) out.push([p + 1, e]);
	}
	return out;
}

describe('recession segments without noise (by hand)', () => {
	it('each of the 12 recessions is found whole: [storm + 2, storm + 30], 29 days, exponential and power law alike', () => {
		for (const curve of [exponential(K), exponential(K_SLOW), quadratic(A2)]) {
			const r = record(curve, 1, { sigma: 0 });
			const segs = recessionSegments(r);
			expect(segs).toEqual(r.stormDays.map((w) => [w + 2, w + DRY_DAYS]));
			expect(daysIn(segs)).toBe(CLEAN_DAYS);
		}
	});

	it('a missing flow day ends a segment and the next starts two days after it; one on the day after the storm costs one day', () => {
		const r = record(exponential(K), 1, { sigma: 0 });
		const [a, b] = [r.stormDays[0]!, r.stormDays[3]!];
		r.flowM3s[a + 10] = null; // mid-recession
		r.flowM3s[b + 1] = null; // the day the run would peak on
		const segs = recessionSegments(r);
		// a: steps into a+10 and a+11 can't count, so the second run peaks on a+11. b: the run peaks on b+2 instead of b+1.
		expect(segs.slice(0, 2)).toEqual([
			[a + 2, a + 9],
			[a + 12, a + DRY_DAYS]
		]);
		expect(segs[4]).toEqual([b + 3, b + DRY_DAYS]);
		expect(segs).toHaveLength(PEAKS.length + 1);
		// Two days lost round the gap (a+10 missing, a+11 the new peak) and one after the second storm.
		expect(daysIn(segs)).toBe(CLEAN_DAYS - 2 - 1);
	});

	it('a record at 0.001 m³/s resolution: each repeated value ends the run, and what is left under 6 steps is dropped', () => {
		// A slow recession as a 0.001 m³/s record holds it (invented): steady falls, then repeats as the daily fall drops under one step.
		const dry = [
			0.038, 0.036, 0.034, 0.033, 0.031, 0.03, 0.028, 0.027, 0.025, 0.024, 0.023, 0.022, 0.021, 0.02, 0.019, // days 1–15: falling
			0.019, 0.018, 0.017, 0.016, 0.015, 0.014, 0.013, // day 16 repeats day 15; days 16–22 fall
			0.013, 0.012, 0.011, // day 23 repeats; 2 steps
			0.011, 0.01, // day 26 repeats; 1 step
			0.01, 0.009 // day 28 repeats; 1 step
		];
		const w = 3;
		const flowM3s = [1, 1, 1, 0.04, ...dry];
		const rainMm = [20, 20, 20, 20, ...dry.map(() => 0)];
		// Run 1 peaks on day 1 and ends on day 15 (14 steps); run 2 peaks on day 16 (the repeat) and ends on day 22: 6 steps, the minimum.
		// Days 23–29 hold three runs of 2, 1 and 1 steps: dropped. 20 of the 28 days a full-precision record would give.
		expect(recessionSegments({ flowM3s, rainMm })).toEqual([
			[w + 2, w + 15],
			[w + 17, w + 22]
		]);
		// One step shorter and the second run goes too.
		const shorter = [...flowM3s];
		shorter[w + 22] = 0.014;
		expect(recessionSegments({ flowM3s: shorter, rainMm })).toEqual([[w + 2, w + 15]]);
		// eps above zero lets a repeated value through (Q(t) < Q(t − 1) + eps): the whole recession, flat days included.
		expect(recessionSegments({ flowM3s, rainMm }, { epsM3s: 0.0005 })).toEqual([[w + 2, w + 29]]);
	});

	it('a small stream’s clean recessions at 0.001 m³/s resolution lose their slow ends; with eps of half a step they are whole again', () => {
		// Peaks 0.02 … 1 m³/s at 5 % a day: below 0.02 m³/s the daily fall is under one step, so values repeat.
		const r = record(exponential(K), 1, { sigma: 0, scale: 0.01, quantum: 0.001 });
		const strict = recessionSegments(r);
		expect(strict).toEqual(segmentsByDefinition(r));
		expect(daysIn(strict)).toBeLessThan(CLEAN_DAYS);
		for (const [s, e] of strict) for (let t = s; t <= e; t++) expect(r.flowM3s[t]!).toBeLessThan(r.flowM3s[t - 1]!);
		// Rounding a falling curve never makes it rise, so tolerating flat days gives back every recession.
		expect(recessionSegments(r, { epsM3s: 0.0005 })).toEqual(r.stormDays.map((w) => [w + 2, w + DRY_DAYS]));
	});
});

/** Every kind of record the properties are checked on. */
const VARIANTS: [string, Curve, Variant][] = [
	...SIGMAS.map((sigma): [string, Curve, Variant] => [`exponential 5 %/day, noise ${sigma * 100} %`, exponential(K), { sigma }]),
	...SIGMAS.map((sigma): [string, Curve, Variant] => [`exponential 2 %/day, noise ${sigma * 100} %`, exponential(K_SLOW), { sigma }]),
	...SIGMAS.map((sigma): [string, Curve, Variant] => [`power law b = 2, noise ${sigma * 100} %`, quadratic(A2), { sigma }]),
	['small stream at 0.001 m³/s resolution, noise 1 %', exponential(K), { sigma: 0.01, scale: 0.01, quantum: 0.001 }],
	['small stream at 0.001 m³/s resolution, noise 2 %, 3 missing days', exponential(K), { sigma: 0.02, scale: 0.01, quantum: 0.001, missing: 3 }],
	['noise 1 %, 3 missing days', exponential(K), { sigma: 0.01, missing: 3 }],
	['noise 2 %, 3 missing days', exponential(K), { sigma: 0.02, missing: 3 }]
];

describe.each(VARIANTS)('detected segments keep the rule on a noisy record: %s', (_name, curve, variant) => {
	it.each(SEEDS)('seed %i', (seed) => {
		const r = record(curve, seed, variant);
		const q = r.flowM3s;
		const segs = recessionSegments(r);
		expect(segs).toEqual(segmentsByDefinition(r));
		let lastEnd = -1;
		for (const [s, e] of segs) {
			// In day order, apart, and never shorter than the minimum of 6 days.
			expect(s).toBeGreaterThan(lastEnd + 1);
			lastEnd = e;
			expect(e - s + 1).toBeGreaterThanOrEqual(6);
			// Strictly falling from the dropped peak day to the last day, every flow recorded, every day and the peak rain-free.
			for (let t = s; t <= e; t++) {
				expect(q[t]!).toBeGreaterThan(0);
				expect(q[t]!).toBeLessThan(q[s - 1]!);
				expect(q[t]!).toBeLessThan(q[t - 1]!);
				expect(r.rainMm[t]).toBe(0);
			}
			expect(r.rainMm[s - 1]).toBe(0);
			// Never across a storm rise: inside one storm's dry days, from two days after the storm at the earliest.
			const storm = r.stormDays.filter((w) => w <= s).at(-1)!;
			expect(s).toBeGreaterThanOrEqual(storm + 2);
			expect(e).toBeLessThanOrEqual(storm + DRY_DAYS);
			// As long as it can be: the step before the peak and the step after the last day are not falls.
			if (e + 1 < q.length && r.rainMm[e + 1] === 0 && q[e + 1] != null) expect(q[e + 1]!).toBeGreaterThanOrEqual(q[e]!);
			if (s - 1 > storm + 1 && q[s - 2] != null) expect(q[s - 1]!).toBeGreaterThanOrEqual(q[s - 2]!);
			// A missing day is in no segment, and neither is the day after it (a peak at the earliest).
			for (const m of r.missingDays) expect(m < s - 1 || m > e).toBe(true);
		}
	});
});

/** The segments of the noisy record at each noise level, the same deviates at every level. */
const ladder = (curve: Curve, seed: number) => SIGMAS.map((sigma) => recessionSegments(record(curve, seed, { sigma })));
const inside = ([s, e]: RecessionSegment, outer: readonly RecessionSegment[]) => outer.some(([os, oe]) => os <= s && e <= oe);

describe.each([
	['exponential 5 %/day', exponential(K)],
	['exponential 2 %/day', exponential(K_SLOW)],
	['power law b = 2', quadratic(A2)]
] as [string, Curve][])('segments fragment as the noise grows: %s', (_name, curve) => {
	it.each(SEEDS)('seed %i: every segment lies inside one at the level below, so the days kept and the longest segment only fall', (seed) => {
		const levels = ladder(curve, seed);
		expect(daysIn(levels[0]!)).toBe(CLEAN_DAYS);
		for (let i = 1; i < levels.length; i++) {
			const [lower, higher] = [levels[i - 1]!, levels[i]!];
			for (const seg of higher) expect(inside(seg, lower)).toBe(true);
			expect(daysIn(higher)).toBeLessThanOrEqual(daysIn(lower));
			const longest = (segs: readonly RecessionSegment[]) => Math.max(0, ...segs.map(([s, e]) => e - s + 1));
			expect(longest(higher)).toBeLessThanOrEqual(longest(lower));
		}
	});
});

/** The share of the rain-free steps (the 29 into each storm's days 2 … 30) on which the noisy flow did not fall. */
function riseShare(curve: Curve, sigma: number): number {
	let rises = 0;
	let steps = 0;
	for (const seed of SEEDS) {
		const r = record(curve, seed, { sigma });
		for (const w of r.stormDays)
			for (let t = w + 2; t <= w + DRY_DAYS; t++) {
				steps++;
				if (r.flowM3s[t]! >= r.flowM3s[t - 1]!) rises++;
			}
	}
	return rises / steps;
}

describe('what the strict rule keeps of an exponential recession, by noise level (seeds 1–8 together)', () => {
	const kept = (curve: Curve) => SIGMAS.map((sigma) => SEEDS.map((seed) => recessionSegments(record(curve, seed, { sigma }))));

	it('the steps that rise are Φ(−K ÷ (σ·√2)) of them: 5 %/day at 2 % and 4 % noise, 2 %/day at 1 % and 2 %', () => {
		// 2,784 steps a level. Φ(−1.768) = 0.0385, Φ(−0.884) = 0.188; Φ(−1.414) = 0.0787, Φ(−0.707) = 0.240.
		expect(riseShare(exponential(K), 0)).toBe(0);
		expect(Math.abs(riseShare(exponential(K), 0.02) - 0.0385)).toBeLessThan(0.012);
		expect(Math.abs(riseShare(exponential(K), 0.04) - 0.188)).toBeLessThan(0.025);
		expect(Math.abs(riseShare(exponential(K_SLOW), 0.01) - 0.0787)).toBeLessThan(0.017);
		expect(Math.abs(riseShare(exponential(K_SLOW), 0.02) - 0.24)).toBeLessThan(0.027);
	});

	it('5 %/day: all of the recession days at 1 % noise, most at 2 %, under half at 4 %; segments shorten at every level', () => {
		// Measured, mean of seeds 1–8: share of the 348 clean days kept 1.000, 1.000, 0.916, 0.410; segments 12, 12.1, 18.1, 16.4.
		// The number of segments is not monotone: noise first splits the 12 into more, then the pieces fall under 6 days and go.
		const levels = kept(exponential(K));
		const share = levels.map((seeds) => mean(seeds.map(daysIn)) / CLEAN_DAYS);
		const meanLength = levels.map((seeds) => daysIn(seeds.flat()) / seeds.flat().length);
		expect(share[1]!).toBeGreaterThan(0.99);
		expect(share[2]!).toBeGreaterThan(0.85);
		expect(share[2]!).toBeLessThan(0.97);
		expect(share[3]!).toBeGreaterThan(0.3);
		expect(share[3]!).toBeLessThan(0.5);
		expect(meanLength[0]).toBe(DRY_DAYS - 1);
		for (let i = 1; i < SIGMAS.length; i++) expect(meanLength[i]!).toBeLessThan(meanLength[i - 1]!);
		// Still enough segments for the check to judge the run, in every seed.
		for (const seeds of levels) for (const segs of seeds) expect(segs.length).toBeGreaterThanOrEqual(RECESSION_MIN_SEGMENTS);
	});

	it('2 %/day, the strict rule as documented (not a judgement that it is right): about a fifth of the days kept at 2 % noise, and at 4 % too few segments to judge', () => {
		// Measured, mean of seeds 1–8: share kept 1.000, 0.808, 0.220, 0.040; segments 12, 20.0, 9.9, 2.1 from 12 storms (0–5 a seed at 4 %).
		// The fit from what is left, rate ÷ true: 0.956–0.991 at 1 %; 0.844–1.102 at 2 %; at 4 % no fit in 3 seeds of 8 and 0.81–1.69 in the rest
		// (not asserted: with so few points it is noise).
		const levels = kept(exponential(K_SLOW));
		const share = levels.map((seeds) => mean(seeds.map(daysIn)) / CLEAN_DAYS);
		expect(share[1]!).toBeGreaterThan(0.7);
		expect(share[1]!).toBeLessThan(0.9);
		expect(share[2]!).toBeGreaterThan(0.12);
		expect(share[2]!).toBeLessThan(0.32);
		expect(share[3]!).toBeLessThan(0.1);
		for (const segs of levels[3]!) expect(segs.length).toBeLessThan(RECESSION_MIN_SEGMENTS);
	});
});

describe('the recession fitted from detected segments on the noisy record', () => {
	const fitOf = (curve: Curve, seed: number, sigma: number) => {
		const r = record(curve, seed, { sigma });
		return fitRecession(recessionPoints(r.flowM3s, recessionSegments(r), 'ETS'));
	};

	it.each(SEEDS)('exponential 5 %/day, seed %i: the rate stays within 1.5 %, 5 % and 8 % of the true one at 1 %, 2 % and 4 % noise', (seed) => {
		// Measured rate ÷ true, seeds 1–8: 0.989–0.993 at 1 %; 0.964–0.985 at 2 %; 0.947–1.031 at 4 % (mean 0.98, on 41 % of the days);
		// b 0.997–1.001, 0.984–1.003 and 0.961–1.058. The fit reads a little slow at every level, as analysis.noise.test.ts finds on given segments.
		const [clean, one, two, four] = SIGMAS.map((sigma) => fitOf(exponential(K), seed, sigma)!);
		// Without noise ETS's straight-line windows read the curve 0.05 % slow.
		expect(Math.abs(recessionRateAt(clean!, Q_REF) / K - 1)).toBeLessThan(0.001);
		expect(Math.abs(clean!.b - 1)).toBeLessThan(0.001);
		expect(Math.abs(recessionRateAt(one!, Q_REF) / K - 1)).toBeLessThan(0.015);
		expect(Math.abs(recessionRateAt(two!, Q_REF) / K - 1)).toBeLessThan(0.05);
		expect(Math.abs(recessionRateAt(four!, Q_REF) / K - 1)).toBeLessThan(0.08);
		for (const f of [one!, two!, four!]) expect(Math.abs(f.b - 1)).toBeLessThan(0.1);
	});

	it.each(SEEDS)('power law b = 2, seed %i: b and the rate at 10 m³/s hold through 4 % noise', (seed) => {
		const [clean, one, two, four] = SIGMAS.map((sigma) => fitOf(quadratic(A2), seed, sigma)!);
		// Measured, seeds 1–8: b 1.997 clean, 1.997–2.027 at 1 %, 1.954–2.037 at 2 %, 1.823–2.001 at 4 %; rate ÷ true 0.996, 0.990–1.004, 0.970–0.997, 0.958–1.035.
		// Days kept: 0.88–0.96, 0.58–0.74 and 0.30–0.39 of the clean ones (the slow low-flow ends go first).
		expect(Math.abs(clean!.b - 2)).toBeLessThan(0.01);
		expect(Math.abs(recessionRateAt(clean!, Q_REF) / (A2 * Q_REF) - 1)).toBeLessThan(0.01);
		for (const f of [one!, two!]) {
			expect(Math.abs(f.b - 2)).toBeLessThan(0.1);
			expect(Math.abs(recessionRateAt(f, Q_REF) / (A2 * Q_REF) - 1)).toBeLessThan(0.05);
		}
		expect(Math.abs(four!.b - 2)).toBeLessThan(0.3);
		expect(Math.abs(recessionRateAt(four!, Q_REF) / (A2 * Q_REF) - 1)).toBeLessThan(0.08);
	});
});
