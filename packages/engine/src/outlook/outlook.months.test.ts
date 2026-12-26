// The outlook's per-month demand and supply (docs/model.md §2.15e): what
// outlookMember puts in each calendar month of the season, on hand-made member
// runs whose daily series are constant inside a month, so every figure below
// is days × rate. Invented nodes and volumes, no real farm.
//
// Date-sensitive: the engine's vitest projects run under a skewed TZ
// (vitest.config.ts, scripts/test-tz.mjs); the test dates are built from UTC
// epoch days only.
import { describe, expect, it } from 'vitest';
import { fromEpochDay, toEpochDay } from '../calendar';
import type { ModelInput, ModelOutput, NetworkNode } from '../project';
import { OUTLOOK_MIN_YEARS, outlookMember, summariseOutlook, type OutlookMember } from './outlook';
import { outlookAnalogue, resolveSeason, type OutlookSeason } from './season';

type Kind = NetworkNode['kind'];
const node = (id: string, kind: Kind) => ({ id, name: id, kind, damCapacityM3: 0 }) as unknown as NetworkNode;
const model = (nodes: NetworkNode[]): ModelInput['model'] => ({ nodes, crops: [], cropAreas: [], transfers: [] });

/** A member run from `start` to the season end whose series are `rate(date)` for each day (ISO date in, m³/day out). */
function memberRun(start: string, season: OutlookSeason, series: Record<string, Record<string, (date: string) => number>>) {
	const d0 = toEpochDay(start);
	const days = toEpochDay(season.seasonEnd) - d0 + 1;
	const daily = (f: (date: string) => number) => Array.from({ length: days }, (_, t) => f(fromEpochDay(d0 + t)));
	const out: ModelOutput['series'] = [{ nodeId: null, key: 'ewr_shortfall', label: '', unit: '', values: new Array<number>(days).fill(0) }];
	for (const [nodeId, keys] of Object.entries(series)) for (const [key, f] of Object.entries(keys)) out.push({ nodeId, key, label: '', unit: '', values: daily(f) });
	return { startDate: start, days, series: out, summary: {} as ModelOutput['summary'] };
}
const ym = (date: string) => date.slice(0, 7);

describe('outlookMember: demand and supply month by month (hand-made member run)', () => {
	// The run starts a fortnight before the decision date: 1–14 October is history, not season.
	const season: OutlookSeason = { decisionDate: '2012-10-15', seasonEnd: '2013-01-20' };
	const nodes = [node('g', 'gauge'), node('a', 'farm'), node('b', 'farm'), node('u', 'user')];
	// Farm A, m³/day: October 100 asked and 80 given (the history's days too), November nothing,
	// December 40 and 40, January 10 and 5.
	const aDemand: Record<string, number> = { '2012-10': 100, '2012-11': 0, '2012-12': 40, '2013-01': 10 };
	const aSupplied: Record<string, number> = { '2012-10': 80, '2012-11': 0, '2012-12': 40, '2013-01': 5 };
	// Farm B starts irrigating on 16 December: 50 asked, 25 given, every day from then.
	const bOn = (date: string) => date >= '2012-12-16';
	// The other water user asks 7 every day and gets it, but only 3 a day in November.
	const run = memberRun('2012-10-01', season, {
		a: { demand: (d) => aDemand[ym(d)]!, supplied: (d) => aSupplied[ym(d)]! },
		b: { demand: (d) => (bOn(d) ? 50 : 0), supplied: (d) => (bOn(d) ? 25 : 0) },
		u: { demand: () => 7, supplied: (d) => (ym(d) === '2012-11' ? 3 : 7) },
		// A gauge has no demand of its own; a series there must not be counted.
		g: { demand: () => 1000, supplied: () => 1000 }
	});
	const m = outlookMember(run, model(nodes), season, outlookAnalogue(resolveSeason(season), 2005));
	const ms = m.months!;

	it('cuts the first and last month to the season: 15–31 October, November, December, 1–20 January', () => {
		expect(ms.map((x) => x.month)).toEqual(['2012-10', '2012-11', '2012-12', '2013-01']);
		// 17 + 30 + 31 + 20 = 98 season days.
		expect(ms.map((x) => x.days)).toEqual([17, 30, 31, 20]);
		expect(m.ewrDays.days).toBe(98);
	});

	it('the farms’ demand in each month is its season days × the day’s rate', () => {
		// October  A 17 × 100 = 1700 (1–14 October, 14 × 100 = 1400 of history, left out)
		// November 0 (no demand at all)
		// December A 31 × 40 = 1240, B 16 × 50 = 800 (16–31 December)       → 2040
		// January  A 20 × 10 = 200,  B 20 × 50 = 1000                        → 1200
		expect(ms.map((x) => x.demandM3)).toEqual([1700, 0, 2040, 1200]);
	});

	it('the farms’ supply in each month, the same way', () => {
		// October  A 17 × 80 = 1360
		// November 0
		// December A 31 × 40 = 1240, B 16 × 25 = 400                         → 1640
		// January  A 20 × 5 = 100,   B 20 × 25 = 500                         → 600
		expect(ms.map((x) => x.suppliedM3)).toEqual([1360, 0, 1640, 600]);
	});

	it('the other water users’ demand and supply are kept apart from the farms’', () => {
		// 7 a day: 17 × 7 = 119, 30 × 7 = 210, 31 × 7 = 217, 20 × 7 = 140; November's supply 30 × 3 = 90.
		expect(ms.map((x) => x.userDemandM3)).toEqual([119, 210, 217, 140]);
		expect(ms.map((x) => x.userSuppliedM3)).toEqual([119, 90, 217, 140]);
	});

	it('a month with no farm demand is still listed, with zeros (and the users’ figures)', () => {
		expect(ms[1]).toMatchObject({ month: '2012-11', days: 30, demandM3: 0, suppliedM3: 0, userDemandM3: 210, userSuppliedM3: 90 });
	});

	it('the months add up to the season’s totals, and the totals to the hand sums', () => {
		// Demand 1700 + 0 + 2040 + 1200 = 4940; supply 1360 + 0 + 1640 + 600 = 3600.
		expect(m.demandM3).toBe(4940);
		expect(m.suppliedM3).toBe(3600);
		expect(m.demandMet).toBeCloseTo(3600 / 4940, 12);
		// Users 119 + 210 + 217 + 140 = 686 asked; 119 + 90 + 217 + 140 = 566 given.
		expect(m.userDemandM3).toBe(686);
		expect(m.userSuppliedM3).toBe(566);
		const sum = (k: 'demandM3' | 'suppliedM3' | 'userDemandM3' | 'userSuppliedM3' | 'days') => ms.reduce((a, x) => a + x[k], 0);
		expect(sum('demandM3')).toBe(m.demandM3);
		expect(sum('suppliedM3')).toBe(m.suppliedM3);
		expect(sum('userDemandM3')).toBe(m.userDemandM3);
		expect(sum('userSuppliedM3')).toBe(m.userSuppliedM3);
		expect(sum('days')).toBe(98);
		// Per farm over the season: A 1700 + 1240 + 200 = 3140 asked, 1360 + 1240 + 100 = 2700 given; B 800 + 1000 and 400 + 500.
		expect(m.farms).toEqual({ a: { demandM3: 3140, suppliedM3: 2700 }, b: { demandM3: 1800, suppliedM3: 900 } });
	});

	it('without a dam a month has no storage, and with no EWR series none is asked', () => {
		for (const x of ms) expect(x).toMatchObject({ storageEndM3: null, ewrM3: 0, ewrMetM3: 0, damLossM3: 0 });
	});
});

describe('outlookMember: where a month ends', () => {
	const farm = [node('a', 'farm')];
	/** Demand = the day of the month, so a day put in the wrong month shows in both sums. */
	const dayOfMonth = (d: string) => Number(d.slice(8, 10));
	const monthsOf = (season: OutlookSeason, start = season.decisionDate) => {
		const run = memberRun(start, season, { a: { demand: dayOfMonth, supplied: () => 1 } });
		return outlookMember(run, model(farm), season, outlookAnalogue(resolveSeason(season), 2004)).months!;
	};
	const pick = (ms: readonly { month: string; days: number; demandM3: number; suppliedM3: number }[]) => ms.map((x) => [x.month, x.days, x.demandM3, x.suppliedM3]);

	it('the last day of a month and the first of the next fall on either side', () => {
		// 30 November → 1 December: 30 in November, 1 in December.
		expect(pick(monthsOf({ decisionDate: '2012-11-30', seasonEnd: '2012-12-01' }))).toEqual([
			['2012-11', 1, 30, 1],
			['2012-12', 1, 1, 1]
		]);
		// 31 December → 1 January crosses the year: the month is named in the new year.
		expect(pick(monthsOf({ decisionDate: '2012-12-31', seasonEnd: '2013-01-01' }))).toEqual([
			['2012-12', 1, 31, 1],
			['2013-01', 1, 1, 1]
		]);
	});

	it('February has 29 days in a leap year and 28 in a common one', () => {
		// 20–29 February 2012: 20 + 21 + … + 29 = 245 over 10 days; 1–5 March: 1 + … + 5 = 15.
		expect(pick(monthsOf({ decisionDate: '2012-02-20', seasonEnd: '2012-03-05' }))).toEqual([
			['2012-02', 10, 245, 10],
			['2012-03', 5, 15, 5]
		]);
		// 20–28 February 2013: 245 − 29 = 216 over 9 days.
		expect(pick(monthsOf({ decisionDate: '2013-02-20', seasonEnd: '2013-03-05' }))).toEqual([
			['2013-02', 9, 216, 9],
			['2013-03', 5, 15, 5]
		]);
	});

	it('a season inside one month is one partial month; history before it is left out', () => {
		// 10–19 November: 10 + 11 + … + 19 = 145. The run's 1–9 November (45) is history.
		expect(pick(monthsOf({ decisionDate: '2012-11-10', seasonEnd: '2012-11-19' }, '2012-11-01'))).toEqual([['2012-11', 10, 145, 10]]);
	});

	it('a whole first and last month are not cut: the default season, 1 October to 30 April', () => {
		const ms = monthsOf({ decisionDate: '2012-10-01', seasonEnd: '2013-04-30' });
		expect(ms.map((x) => x.days)).toEqual([31, 30, 31, 31, 28, 31, 30]);
		// Σ 1 … n = n(n + 1) ÷ 2: 496 for 31 days, 465 for 30, 406 for 28.
		expect(ms.map((x) => x.demandM3)).toEqual([496, 465, 496, 496, 406, 496, 465]);
	});

	it('a day that isn’t a finite number counts as nothing, in its month and in the total', () => {
		const season: OutlookSeason = { decisionDate: '2012-11-29', seasonEnd: '2012-12-02' };
		const run = memberRun(season.decisionDate, season, { a: { demand: (d) => (d === '2012-11-30' ? Number.NaN : 10), supplied: () => 4 } });
		const m = outlookMember(run, model(farm), season, outlookAnalogue(resolveSeason(season), 2004));
		// 29 November 10 (30 November not a number); 1 and 2 December 20.
		expect(m.months!.map((x) => x.demandM3)).toEqual([10, 20]);
		expect(m.months!.map((x) => x.suppliedM3)).toEqual([8, 8]);
		expect(m.demandM3).toBe(30);
	});
});

describe('a level’s months across the years: each figure’s own percentiles', () => {
	// Eleven years (≥ OUTLOOK_MIN_YEARS); year j (0 … 10) asks (j + 1) × the first year's volumes in the
	// first month and the reverse in the second, and is given half of what it asks.
	const season: OutlookSeason = { decisionDate: '2012-11-21', seasonEnd: '2012-12-10' };
	const n = 11;
	const nodes = [node('a', 'farm')];
	const analogues = Array.from({ length: n }, (_, j) => outlookAnalogue(resolveSeason(season), 2000 + j));
	const members: OutlookMember[] = analogues.map((a, j) => {
		// November (10 days, 21–30): (j + 1) × 10 a day; December (10 days, 1–10): (11 − j) × 10 a day.
		const rate = (d: string) => (ym(d) === '2012-11' ? j + 1 : n - j) * 10;
		return outlookMember(memberRun(season.decisionDate, season, { a: { demand: rate, supplied: (d) => rate(d) / 2 } }), model(nodes), season, a);
	});
	const summarise = (ms: OutlookMember[]) => summariseOutlook({ season, model: model(nodes), analogues: analogues.slice(0, ms.length), excluded: [], levels: [{ id: 'x', label: '100 %', problems: [], members: ms }], startStorageM3: null });

	it('the median, 10th and 90th percentile of each month’s demand and supply (type 7, linear)', () => {
		expect(n).toBeGreaterThanOrEqual(OUTLOOK_MIN_YEARS);
		const months = summarise(members).levels[0]!.months!;
		expect(months.map((x) => [x.month, x.days])).toEqual([
			['2012-11', 10],
			['2012-12', 10]
		]);
		// Either month's demand over the years is 100, 200, …, 1100 (10 days × 10, 20, …, 110), in opposite
		// orders. Type 7 on 11 values: p10 is the 2nd (200), p50 the 6th (600), p90 the 10th (1000).
		for (const x of months) {
			expect(x.demandM3).toEqual({ p10: 200, p50: 600, p90: 1000 });
			expect(x.suppliedM3).toEqual({ p10: 100, p50: 300, p90: 500 });
			expect(x.userDemandM3).toEqual({ p10: 0, p50: 0, p90: 0 });
		}
		// Every year asks 1200 over the season (100 + 1100, 200 + 1000, …), yet the months' medians add to
		// 600 + 600 = 1200 only by this symmetry; the 10th percentiles (200 + 200) do not add to a year's total.
		expect(new Set(members.map((y) => y.demandM3))).toEqual(new Set([1200]));
	});

	it('below the minimum of years a level has no months, though each year keeps its own', () => {
		const few = summarise(members.slice(0, OUTLOOK_MIN_YEARS - 1));
		expect(few.levels[0]!.months).toBeNull();
		expect(few.levels[0]!.years[0]!.months!.map((x) => x.demandM3)).toEqual([100, 1100]);
	});
});
