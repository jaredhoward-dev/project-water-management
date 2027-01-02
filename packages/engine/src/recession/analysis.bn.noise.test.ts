// What the unweighted BN method (docs/model.md §2.10d "−dQ/dt and the fit")
// makes of a noisy recession: it reads it slow. This file records that and
// checks why; it does not say the bias is acceptable. The fit is the
// documented one (TOSSH's util_dQdt 'BN' with util_FitPowerLaw 'linear'), ETS
// is the default and the only method a run uses, and whether BN should change
// is the hydrologist's decision. Invented numbers, no real catchment.
//
// Noise model: each day's flow is multiplied by e^(σ·z), z a seeded standard
// normal drawn once a day. On an exponential recession of rate K the BN rate
// of one step, −dQ/dt ÷ the pair's mean, is then exactly 2·tanh(y ÷ 2) with
// y = K + σ·(z(t − 1) − z(t)), so y is normal with mean K and sd σ·√2, and a
// step is dropped when y ≤ 0. Two things follow, in opposite directions:
//   - the fit averages logs, and the mean of a log is below the log of the
//     mean (Jensen): about −(σ ÷ K)² for small σ ÷ K, so the rate reads slow;
//   - dropping the rises keeps the steps that fell too far: it reads fast.
import { describe, expect, it } from 'vitest';
import { Rng } from '../random';
import { fitRecession, recessionPoints, recessionRateAt, type RecessionPoint } from './analysis';
import { recessionSegments, type RecessionDqdtMethod, type RecessionSegment } from './segments';
import { exponential, quadratic, syntheticRecord } from './testSeries';

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
/** Twelve storms, each followed by 30 rain-free days. */
const PEAKS = [2, 4, 7, 12, 20, 35, 60, 100, 3, 9, 28, 50];
const DRY_DAYS = 30;
/** Where the fitted rates are compared, m³/s. */
const Q_REF = 10;
type Curve = (peak: number, t: number) => number;

function record(curve: Curve, seed: number, sigma: number) {
	const r = syntheticRecord(
		PEAKS.map((peakM3s) => ({ peakM3s, dryDays: DRY_DAYS })),
		curve
	);
	const rng = new Rng(seed);
	const clean = r.flowM3s.map((q) => q!);
	const flowM3s = clean.map((q) => q * Math.exp(sigma * rng.normal()));
	/** Every recession whole, whatever the noise did: no detection. */
	const whole: RecessionSegment[] = r.stormDays.map((w) => [w + 2, w + DRY_DAYS]);
	return { clean, flowM3s, whole, detected: recessionSegments({ flowM3s, rainMm: r.rainMm }) };
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const rates = (pts: readonly RecessionPoint[]) => pts.map((p) => p.rate / p.qM3s);
/** The rate as the log–log fit averages it (b = 1), and as a plain mean. */
const logMean = (xs: readonly number[]) => Math.exp(mean(xs.map(Math.log)));

describe('BN on detected segments of a noisy record: present behaviour, a known slow bias (not an endorsement)', () => {
	/** Fitted rate at Q_REF ÷ the true one, and b, for each seed on the same detected segments. */
	const fits = (curve: Curve, trueRate: number, sigma: number, method: RecessionDqdtMethod) =>
		SEEDS.map((seed) => {
			const r = record(curve, seed, sigma);
			const f = fitRecession(recessionPoints(r.flowM3s, r.detected, method))!;
			return { ratio: recessionRateAt(f, Q_REF) / trueRate, b: f.b };
		});

	// bnMean: mean of seeds 1–8. bnRange: the lowest and highest of seeds 1–40, rounded outwards, so a seed in 1–8 has
	// room on both sides. The means' tolerance, 0.03, is smaller than the bias in every row, so none can pass unbiased.
	// 2 %/day at 4 % noise is left out: 12 seeds of 40 give no BN fit, and the rest range 0.17–1.38.
	it.each([
		{ name: '5 %/day, 1 % noise', curve: exponential(0.05), rate: 0.05, sigma: 0.01, bnMean: 0.953, bnRange: [0.93, 0.98], etsMean: 0.991 },
		{ name: '5 %/day, 2 % noise', curve: exponential(0.05), rate: 0.05, sigma: 0.02, bnMean: 0.857, bnRange: [0.81, 0.9], etsMean: 0.977 },
		{ name: '5 %/day, 4 % noise', curve: exponential(0.05), rate: 0.05, sigma: 0.04, bnMean: 0.766, bnRange: [0.66, 0.92], etsMean: 0.978 },
		{ name: '2 %/day, 1 % noise', curve: exponential(0.02), rate: 0.02, sigma: 0.01, bnMean: 0.804, bnRange: [0.75, 0.9], etsMean: 0.97 },
		{ name: '2 %/day, 2 % noise', curve: exponential(0.02), rate: 0.02, sigma: 0.02, bnMean: 0.78, bnRange: [0.57, 1.06], etsMean: 0.994 }
	])('$name: BN’s rate ÷ true is about $bnMean, ETS’s about $etsMean', ({ curve, rate, sigma, bnMean, bnRange, etsMean }) => {
		const bn = fits(curve, rate, sigma, 'BN').map((f) => f.ratio);
		const ets = fits(curve, rate, sigma, 'ETS').map((f) => f.ratio);
		expect(Math.abs(mean(bn) - bnMean)).toBeLessThan(0.03);
		expect(Math.min(...bn)).toBeGreaterThan(bnRange[0]!);
		expect(Math.max(...bn)).toBeLessThan(bnRange[1]!);
		expect(Math.abs(mean(ets) - etsMean)).toBeLessThan(0.03);
		// Slower than ETS on the same segments, in every seed.
		for (const [i, v] of bn.entries()) expect(v).toBeLessThan(ets[i]!);
	});

	it('`backwards`, the same one-day falls at Q(t), reads slow too', () => {
		// Rate ÷ true at 1, 2 and 4 % noise on 5 %/day: means of seeds 1–8 (seeds 1–200 in a one-off run: 0.98, 0.87, 0.82).
		for (const [sigma, ratio] of [[0.01, 0.976], [0.02, 0.878], [0.04, 0.786]] as const) {
			const got = mean(fits(exponential(0.05), 0.05, sigma, 'backwards').map((f) => f.ratio));
			expect(Math.abs(got - ratio)).toBeLessThan(0.02);
		}
	});

	it('power law b = 2: the slow low flows are pulled down most, so b reads high at 1 and 2 % noise', () => {
		// True rate 10 %/day at 10 m³/s but 2 %/day at 2 m³/s. Means of seeds 1–8 (seeds 1–40): rate ÷ true 0.994, 0.929, 0.884
		// (0.989, 0.928, 0.866); b 2.113, 2.129, 2.037 (2.093, 2.104, 2.031): at 4 % the low flows are mostly not detected.
		const [one, two, four] = [0.01, 0.02, 0.04].map((s) => fits(quadratic(0.01), 0.1, s, 'BN'));
		for (const [f, ratio, b] of [[one!, 0.994, 2.113], [two!, 0.929, 2.129], [four!, 0.884, 2.037]] as const) {
			expect(Math.abs(mean(f.map((x) => x.ratio)) - ratio)).toBeLessThan(0.03);
			expect(Math.abs(mean(f.map((x) => x.b)) - b)).toBeLessThan(0.05);
		}
	});

	it('without noise BN reads the exponential recession right (within 0.1 %): the bias is the noise’s', () => {
		for (const k of [0.05, 0.02]) for (const { ratio } of fits(exponential(k), k, 0, 'BN')) expect(Math.abs(ratio - 1)).toBeLessThan(0.001);
	});
});

/**
 * What the noise model predicts for a difference over `days` days with no
 * detection, ÷ K: the mean over the falls (y > 0) of the rate, and of its log.
 */
function predicted(k: number, sigma: number, days = 1) {
	const n = 20_000;
	let [w, lin, log] = [0, 0, 0];
	for (let i = 0; i < n; i++) {
		const u = -8 + (16 * (i + 0.5)) / n;
		const y = days * k + sigma * Math.SQRT2 * u;
		if (y <= 0) continue;
		const p = Math.exp((-u * u) / 2);
		const rate = (2 * Math.tanh(y / 2)) / days;
		w += p;
		lin += p * rate;
		log += p * Math.log(rate);
	}
	return { lin: lin / w / k, log: Math.exp(log / w) / k };
}

describe('why BN reads slow: one factor changed at a time, on whole recessions (no detection)', () => {
	/** All the seeds' BN points; `days` = 2 reads every second day (both phases). */
	const pooled = (k: number, sigma: number, days = 1) =>
		SEEDS.flatMap((seed) => {
			const r = record(exponential(k), seed, sigma);
			if (days === 1) return rates(recessionPoints(r.flowM3s, r.whole, 'BN'));
			return r.whole.flatMap(([s, e]) =>
				[0, 1].flatMap((phase) => {
					const q: number[] = [];
					for (let t = s + phase; t <= e; t += days) q.push(r.flowM3s[t]!);
					return rates(recessionPoints(q, [[0, q.length - 1]], 'BN')).map((v) => v / days);
				})
			);
		});

	it.each([
		[0.05, 0.01],
		[0.05, 0.02],
		[0.05, 0.04],
		[0.02, 0.01]
	])('K = %d, σ = %d: the log mean and the plain mean of the same points are the predicted ones', (k, sigma) => {
		const xs = pooled(k, sigma);
		const p = predicted(k, sigma);
		// 2,164–2,687 points a row; the largest gaps are 0.024 (log, σ ÷ K = 0.8) and 0.010 (plain mean).
		expect(Math.abs(logMean(xs) / k - p.log)).toBeLessThan(0.04);
		expect(Math.abs(mean(xs) / k - p.lin)).toBeLessThan(0.04);
	});

	it('averaging the rates instead of their logs removes the slow bias (and shows the fast one from the dropped rises)', () => {
		// Predicted ÷ K at 1, 2 and 4 % noise: logs 0.954, 0.875, 1.014; rates 1.000, 1.049, 1.375.
		for (const sigma of [0.01, 0.02, 0.04]) expect(mean(pooled(0.05, sigma)) / 0.05).toBeGreaterThan(0.99);
		expect(logMean(pooled(0.05, 0.02)) / 0.05).toBeLessThan(0.91);
		// On whole recessions at 4 % the two cancel; the strict-fall detection takes most of the fast one away and leaves the slow one.
		const detected = SEEDS.flatMap((seed) => {
			const r = record(exponential(0.05), seed, 0.04);
			return rates(recessionPoints(r.flowM3s, r.detected, 'BN'));
		});
		expect(logMean(detected)).toBeLessThan(0.85 * 0.05);
		expect(mean(detected)).toBeGreaterThan(0.05);
	});

	it('only σ ÷ K matters: 2 %/day at 0.8 % noise is biased as 5 %/day at 2 %', () => {
		expect(Math.abs(logMean(pooled(0.02, 0.008)) / 0.02 - logMean(pooled(0.05, 0.02)) / 0.05)).toBeLessThan(0.005);
	});

	it('a two-day step halves σ ÷ K, so the bias falls to about a quarter', () => {
		// Predicted at 1 % noise: 0.954 → 0.989; at 2 %: 0.875 → 0.954.
		for (const sigma of [0.01, 0.02]) {
			const twoDay = logMean(pooled(0.05, sigma, 2)) / 0.05;
			expect(Math.abs(twoDay - predicted(0.05, sigma, 2).log)).toBeLessThan(0.015);
			expect(1 - twoDay).toBeLessThan(0.5 * (1 - logMean(pooled(0.05, sigma)) / 0.05));
		}
	});

	it('it is not regression dilution: the true Q on the x axis gives the same rate, and b stays near 1', () => {
		for (const seed of SEEDS) {
			const r = record(exponential(0.05), seed, 0.02);
			const noisyQ = recessionPoints(r.flowM3s, r.whole, 'BN');
			// The same rates against the clean pair means, matched by going over the days again.
			const trueQ: RecessionPoint[] = [];
			r.whole.forEach(([s, e], segment) => {
				for (let t = s + 1; t <= e; t++) {
					const rate = r.flowM3s[t - 1]! - r.flowM3s[t]!;
					if (rate > 0) trueQ.push({ segment, qM3s: (r.clean[t - 1]! + r.clean[t]!) / 2, rate, weight: 1 });
				}
			});
			expect(trueQ).toHaveLength(noisyQ.length);
			const [a, b] = [fitRecession(noisyQ)!, fitRecession(trueQ)!];
			expect(Math.abs(recessionRateAt(a, Q_REF) - recessionRateAt(b, Q_REF)) / 0.05).toBeLessThan(0.005);
			expect(Math.abs(a.b - 1)).toBeLessThan(0.04);
			expect(recessionRateAt(b, Q_REF)).toBeLessThan(0.95 * 0.05);
		}
	});
});

it('most of ETS’s gain over BN on detected segments is its longer window, not its weights', () => {
	// 5 %/day at 2 % noise, mean of seeds 1–8: BN 0.857, ETS at weight 1 0.973, ETS 0.977. BN’s own R² would be 1: two points make a line.
	const ratio = (method: RecessionDqdtMethod, weigh: boolean) =>
		mean(
			SEEDS.map((seed) => {
				const r = record(exponential(0.05), seed, 0.02);
				const pts = recessionPoints(r.flowM3s, r.detected, method);
				return recessionRateAt(fitRecession(weigh ? pts : pts.map((p) => ({ ...p, weight: 1 })))!, Q_REF) / 0.05;
			})
		);
	const [bn, unweighted, ets] = [ratio('BN', true), ratio('ETS', false), ratio('ETS', true)];
	expect(unweighted - bn).toBeGreaterThan(0.08);
	expect(Math.abs(ets - unweighted)).toBeLessThan(0.02);
});
