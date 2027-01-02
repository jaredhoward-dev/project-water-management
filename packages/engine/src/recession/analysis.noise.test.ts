// The recession fit's weights on noisy data (docs/model.md §2.10d "−dQ/dt and
// the fit"): an ETS point is weighted by the R² of its window's line, a point
// whose −dQ/dt is not positive is dropped, and the power law is fitted with
// each row multiplied by its weight. analysis.test.ts checks these on clean
// curves, where every R² is ≈ 1 and the weights can't change a fit; here the
// series carry seeded noise (invented numbers, no real catchment).
import { describe, expect, it } from 'vitest';
import { Rng } from '../random';
import { fitRecession, recessionPoints, recessionRateAt, type RecessionPoint } from './analysis';
import type { RecessionSegment } from './segments';

/** The true recession: Q(t) = Q0·e^(−K·t), so −dQ/dt = K·Q (a = K, b = 1). */
const K = 0.05;
const PEAKS = [2, 4, 7, 12, 20, 35, 60, 100];
const DAYS = 30;
/** Log-normal noise on the noisy segments: 4 % of the flow, against a 5 % fall a day. */
const SIGMA = 0.04;
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
/** Where the fits are compared, m³/s (inside every record's flows). */
const Q_REF = 10;

/**
 * Eight 30-day recessions on the true curve, one after the other. The odd
 * ones (index 1, 3, 5, 7) are read through a noisy gauge: each day's flow is
 * multiplied by e^(SIGMA·z), z a seeded standard normal. The even ones are
 * exact.
 */
function record(seed: number) {
	const rng = new Rng(seed);
	const q: number[] = [];
	const segments: RecessionSegment[] = [];
	PEAKS.forEach((peak, s) => {
		const first = q.length;
		for (let t = 0; t < DAYS; t++) {
			const clean = peak * Math.exp(-K * t);
			q.push(s % 2 === 1 ? clean * Math.exp(SIGMA * rng.normal()) : clean);
		}
		segments.push([first, q.length - 1]);
	});
	return { q, segments };
}
const noisy = (p: RecessionPoint) => p.segment % 2 === 1;
const unweighted = (pts: readonly RecessionPoint[]) => pts.map((p) => ({ ...p, weight: 1 }));

/** R² of the least-squares line through (0, y0), (1, y1), …: the squared correlation of y with the day number. */
function r2OfLine(y: readonly number[]): number {
	const n = y.length;
	const mx = (n - 1) / 2;
	const my = y.reduce((a, b) => a + b, 0) / n;
	let sxy = 0;
	let sxx = 0;
	let syy = 0;
	y.forEach((v, x) => {
		sxy += (x - mx) * (v - my);
		sxx += (x - mx) ** 2;
		syy += (v - my) ** 2;
	});
	return (sxy * sxy) / (sxx * syy);
}

describe('ETS weights on a noisy segment (by hand)', () => {
	// Six days, so L = 6 and m = 1 + ⌈0.6·e^(−1/(γk))⌉ = 2 on every day (γ > 0): 3-day windows starting on days 0 … 3.
	it('a window’s weight is its line’s R², lower where the days don’t fall on a line', () => {
		const q = [10, 9, 8.9, 7.3, 7.2, 5.9];
		const pts = recessionPoints(q, [[0, 5]], 'ETS');
		expect(pts).toHaveLength(4);
		for (const [k, p] of pts.entries()) {
			const w = q.slice(k, k + 3);
			expect(p.weight).toBeCloseTo(r2OfLine(w), 12);
			// The slope of a line through three equally spaced days is (last − first) ÷ 2, at their mean.
			expect(p.rate).toBeCloseTo((w[0]! - w[2]!) / 2, 12);
			expect(p.qM3s).toBeCloseTo((w[0]! + w[1]! + w[2]!) / 3, 12);
		}
		// By hand, window 0 (10, 9, 8.9): mean 9.3, Sxy = 1.1, Sxx = 2, Syy = 0.74, R² = 1.21 ÷ 1.48.
		expect(pts[0]!.weight).toBeCloseTo(1.21 / 1.48, 12);
		// Window 1 (9, 8.9, 7.3) bends the other way: Sxy = 1.7, Syy = 1.82, R² = 2.89 ÷ 3.64.
		expect(pts[1]!.weight).toBeCloseTo(2.89 / 3.64, 12);
	});

	it('a window that noise turned into a rise gives no point; a flat one neither', () => {
		// Windows: (10, 9, 9.5) falls, (9, 9.5, 10) rises, (9.5, 10, 8) falls, (10, 8, 7) falls.
		const rise = recessionPoints([10, 9, 9.5, 10, 8, 7], [[0, 5]], 'ETS');
		expect(rise.map((p) => p.rate)).toEqual([0.25, 0.75, 1.5]);
		expect(rise.map((p) => p.qM3s)).toEqual([9.5, 27.5 / 3, 25 / 3].map((v) => expect.closeTo(v, 12)));
		// (9, 8, 9): first = last, slope 0, R² 0 → dropped, not kept at the weight floor.
		const flat = recessionPoints([10, 9, 8, 9, 7, 6], [[0, 5]], 'ETS');
		expect(flat.map((p) => p.rate)).toEqual([1, 0.5, 1.5]);
	});
});

describe.each(SEEDS)('recession weights on seeded noisy recessions (seed %i)', (seed) => {
	const { q, segments } = record(seed);
	const pts = recessionPoints(q, segments, 'ETS');

	it('exact segments keep every window at a weight near 1; every low weight is on a noisy segment', () => {
		// The four exact segments are the same curve from different peaks, so each gives the same number of windows.
		const exact = pts.filter((p) => !noisy(p));
		const perSegment = [0, 2, 4, 6].map((s) => exact.filter((p) => p.segment === s).length);
		expect(new Set(perSegment).size).toBe(1);
		for (const p of exact) expect(p.weight).toBeGreaterThan(0.99);
		const low = pts.filter((p) => p.weight < 0.5);
		expect(low.length).toBeGreaterThanOrEqual(5);
		expect(low.every(noisy)).toBe(true);
		// A noisy segment never gives more points than an exact one, and every point kept is a fall.
		for (const s of [1, 3, 5, 7]) expect(pts.filter((p) => p.segment === s).length).toBeLessThanOrEqual(perSegment[0]!);
		for (const p of pts) {
			expect(p.rate).toBeGreaterThan(0);
			expect(p.weight).toBeGreaterThan(0);
			expect(p.weight).toBeLessThanOrEqual(1);
		}
	});

	it('the low-weight windows are the flattened ones: their −dQ/dt ÷ Q is below the true rate on average', () => {
		// Noise that lifts a window's last day against its first flattens the line (a small slope, a poor R²).
		const low = pts.filter((p) => p.weight < 0.5);
		const meanRate = low.reduce((a, p) => a + p.rate / p.qM3s, 0) / low.length;
		expect(meanRate).toBeLessThan(K);
	});

	it('the fit multiplies each row by its weight: it is the least squares of w·log(−dQ/dt) on w and w·log Q', () => {
		// Independent of the engine's sums: rows (w, w·x) against w·y, solved by the 2 × 2 normal equations.
		let a11 = 0;
		let a12 = 0;
		let a22 = 0;
		let b1 = 0;
		let b2 = 0;
		for (const p of pts) {
			const [r1, r2, y] = [p.weight, p.weight * Math.log(p.qM3s), p.weight * Math.log(p.rate)];
			a11 += r1 * r1;
			a12 += r1 * r2;
			a22 += r2 * r2;
			b1 += r1 * y;
			b2 += r2 * y;
		}
		const det = a11 * a22 - a12 * a12;
		const logA = (a22 * b1 - a12 * b2) / det;
		const b = (a11 * b2 - a12 * b1) / det;
		const f = fitRecession(pts)!;
		expect(f.b).toBeCloseTo(b, 9);
		expect(Math.log(f.a)).toBeCloseTo(logA, 9);
		expect(f.points).toBe(pts.length);
		expect(f.segments).toBe(PEAKS.length);
	});

	it('the weighted fit stays within 6 % of the true rate and 0.03 of b = 1', () => {
		const f = fitRecession(pts)!;
		expect(Math.abs(recessionRateAt(f, Q_REF) / K - 1)).toBeLessThan(0.06);
		expect(Math.abs(f.b - 1)).toBeLessThan(0.03);
	});

	it('the same points unweighted read the recession slower: at least 2 % under the true rate, and under the weighted fit', () => {
		// Flattened windows have small rates, which sit far down in log space; at weight 1 they pull the line down.
		const w = recessionRateAt(fitRecession(pts)!, Q_REF);
		const u = recessionRateAt(fitRecession(unweighted(pts))!, Q_REF);
		expect(u).toBeLessThan(0.98 * K);
		expect(u).toBeLessThan(w);
	});
});

describe('recession weights across the seeds', () => {
	it('the weighted fit’s error in the rate is under 60 % of the unweighted fit’s, on average', () => {
		const err = (weigh: boolean) =>
			SEEDS.map((seed) => {
				const { q, segments } = record(seed);
				const pts = recessionPoints(q, segments, 'ETS');
				return Math.abs(recessionRateAt(fitRecession(weigh ? pts : unweighted(pts))!, Q_REF) - K);
			}).reduce((a, b) => a + b, 0) / SEEDS.length;
		expect(err(true)).toBeLessThan(0.6 * err(false));
	});

	it('without noise the weights change nothing: weighted and unweighted fits agree', () => {
		const q: number[] = [];
		const segments: RecessionSegment[] = [];
		for (const peak of PEAKS) {
			segments.push([q.length, q.length + DAYS - 1]);
			for (let t = 0; t < DAYS; t++) q.push(peak * Math.exp(-K * t));
		}
		const pts = recessionPoints(q, segments, 'ETS');
		const [w, u] = [fitRecession(pts)!, fitRecession(unweighted(pts))!];
		expect(w.b).toBeCloseTo(u.b, 6);
		expect(recessionRateAt(w, Q_REF)).toBeCloseTo(recessionRateAt(u, Q_REF), 6);
	});
});
