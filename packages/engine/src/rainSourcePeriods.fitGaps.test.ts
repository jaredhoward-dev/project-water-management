// Five rules of a fitted rain-source period that docs/model.md §2.4e states
// since 2026-12-26 (the cross-check found them unwritten, verify/README.md):
// the pooled ratio's minimum sample, the run window in a month without a
// factor, a ratio of 0, the trusted days when accumulations run as recorded,
// and a `provenance` on a fitted period; then the pooled ratio's 50 mm on its
// own and a reading confirmed under `keepReadings`. The reference-era ratio of
// 0 is pinned as the engine does today: §2.4e marks it provisional, for the
// client's hydrologist to confirm. Every record here is invented:
// CHIRPS at 2–6 mm a day from October 2004 to September 2016, the catchment
// gauge at 2 × it, the alternative gauge at 1.6 × it from October 2012.
import { describe, expect, it } from 'vitest';
import { monthOfEpochDay, toEpochDay, type Monthly } from './calendar';
import { defaultProjectSettings, type DailySeries, type ModelInput, type RainSourcePeriod, type SeriesKind } from './project';
import { prepareRun } from './prepare';
import { runModel } from './run';

const S = '2004-10-01';
const d0 = toEpochDay(S);
const DAYS = toEpochDay('2016-10-01') - d0;
const idx = (iso: string) => toEpochDay(iso) - d0;
const ALT_FROM = idx('2012-10-01');

function build() {
	const h: (number | null)[] = [];
	const c: (number | null)[] = [];
	const a: (number | null)[] = [];
	for (let i = 0; i < DAYS; i++) {
		const v = 2 + (i % 5);
		h.push(v);
		c.push(2 * v);
		a.push(i >= ALT_FROM ? 1.6 * v : null);
	}
	return { h, c, a };
}
type Records = ReturnType<typeof build>;
const series = (r: Records): Partial<Record<SeriesKind, DailySeries>> => ({
	rain_catchment_mm: { startDate: S, values: r.c },
	rain_chirps_mm: { startDate: S, values: r.h },
	rain_catchment_alt_mm: { startDate: S, values: r.a }
});
const input = (r: Records, rainSource: unknown, settings: Record<string, unknown> = {}): ModelInput => ({
	settings: {
		apanMm: new Array(12).fill(150) as unknown as Monthly,
		calibration: { ...defaultProjectSettings().calibration, catchmentAreaKm2: 10 },
		rainSource,
		...settings
	} as ModelInput['settings'],
	model: { nodes: [], crops: [], cropAreas: [], transfers: [] },
	series: series(r)
});
const FIT: RainSourcePeriod = {
	start: '2012-10-01',
	end: '2016-09-30',
	series: 'rain_catchment_alt_mm',
	factors: 'fit',
	fitReference: { series: 'rain_chirps_mm', fromWaterYear: 2005, toWaterYear: 2009 },
	reason: 'invented: the gauge closed'
};
const PROVENANCE = { source: 'invented', fittedFrom: '2005-10-01', fittedTo: '2010-09-30', method: 'invented' };
const period = (r: Records, p: unknown, settings?: Record<string, unknown>) => prepareRun(input(r, [p], settings)).rainSource!.info.periods[0]!;

describe("a fitted rain-source period ('fit'): the rules §2.4e states", () => {
	it('fits the pooled ratio on exactly 90 shared days, and nothing on 89: the period’s days then fall through', () => {
		// 3 July to 30 September 2016 is 90 days: no month has 90, the pool has.
		const at90 = period(build(), { ...FIT, start: '2016-07-03' });
		for (const m of at90.fit!.months) {
			expect(m.seriesRatio).toBeCloseTo(1.6, 9);
			expect(m.factor).toBeCloseTo(2 / 1.6, 9);
		}
		expect(at90.seriesDays).toBe(90);
		const at89 = period(build(), { ...FIT, start: '2016-07-04' });
		expect(at89.fit!.months.map((m) => m.seriesRatio)).toEqual(new Array(12).fill(null));
		expect(at89.factors).toEqual(new Array(12).fill(null));
		// The period stays: its days go to CHIRPS × the §2.4b factors, not back to the gauge.
		expect(at89.seriesDays).toBe(0);
		expect(at89.chirpsDays).toBe(89);
	});

	it('fits the pooled ratio on 50 mm of reference rain over 100 shared days, and nothing just under', () => {
		// 23 June to 30 September 2016 is 100 days: no month has 90, the pool has, so only the millimetres decide.
		const from = idx('2016-06-23');
		const at = (mmADay: number) => {
			const r = build();
			for (let i = from; i < DAYS; i++) {
				r.h[i] = mmADay;
				r.a[i] = 1.6 * mmADay;
			}
			return period(r, { ...FIT, start: '2016-06-23' });
		};
		// 49.9 mm of reference rain: no pooled ratio, so no month has a factor and the days fall through to CHIRPS.
		const under = at(0.499);
		expect(under.fit!.periodDays).toBe(100);
		expect(under.fit!.months.map((m) => m.seriesRatio)).toEqual(new Array(12).fill(null));
		expect(under.factors).toEqual(new Array(12).fill(null));
		expect(under.seriesDays).toBe(0);
		expect(under.chirpsDays).toBe(100);
		// Exactly 50 mm is enough, as exactly 90 days is; so is 50.1 mm.
		for (const mmADay of [0.5, 0.501]) {
			const p = at(mmADay);
			expect(p.fit!.periodDays).toBe(100);
			for (const m of p.fit!.months) {
				expect(m.seriesRatio).toBeCloseTo(1.6, 9);
				expect(m.factor).toBeCloseTo(2 / 1.6, 9);
			}
			expect(p.seriesDays).toBe(100);
		}
	});

	it('does not hold the run window on the series’ days in a month without a factor', () => {
		const r = build();
		// CHIRPS ends on 15 August 2016; the gauge and the alternative gauge read to 30 September.
		r.h = r.h.slice(0, idx('2016-08-15') + 1);
		const short = { ...FIT, start: '2016-07-04' };
		// 43 shared days: no factor, so the alternative gauge's days are no rain the run can use, and the
		// gauge's own days inside the period never are.
		expect(prepareRun(input(r, [short])).end).toBe(toEpochDay('2016-08-15'));
		// Positive control: with fixed factors the same days drive the run to the period's end.
		const { fitReference: _f, ...rest } = short;
		expect(prepareRun(input(r, [{ ...rest, factors: new Array(12).fill(1.25), provenance: PROVENANCE }])).end).toBe(toEpochDay('2016-09-30'));
	});

	it('gives a month no factor when the period’s ratio is 0, and the smallest factor when the reference era’s is (as the engine does today; the reference-era case is provisional, §2.4e)', () => {
		const r = build();
		for (let i = 0; i < DAYS; i++) {
			const m = monthOfEpochDay(d0 + i);
			// The alternative gauge reads 0 on every December day of the period; the catchment gauge on every March day of the era.
			if (m === 12 && i >= ALT_FROM) r.a[i] = 0;
			if (m === 3 && i < ALT_FROM) r.c[i] = 0;
		}
		const p = period(r, FIT);
		const dec = p.fit!.months[11]!;
		// A sample big enough with a ratio of 0: the pooled ratio doesn't stand in, and there is nothing to divide by.
		expect(dec.seriesRatio).toBe(0);
		expect(dec.factor).toBeNull();
		expect(p.factors[11]).toBeNull();
		// As the engine does today (provisional, for the client's hydrologist to confirm): the gauge read 0 on every
		// trusted March day of the era while the reference rained, and March still gets a factor, 0 clamped to 0.25,
		// where every other month's is 1.25.
		const mar = p.fit!.months[2]!;
		expect(mar.catchmentRatio).toBe(0);
		expect(mar.factor).toBe(0.25);
		expect(mar.clamped).toBe(true);
		// Every other month is fitted as usual.
		expect(p.factors[0]).toBeCloseTo(2 / 1.6, 9);
		// December's days fall through to CHIRPS: 4 Decembers.
		expect(p.chirpsDays).toBe(124);
	});

	it('leaves an unconfirmed accumulation window out of the catchment side when accumulations run as recorded', () => {
		const asRecorded = { zeroRainRuns: { ...defaultProjectSettings().zeroRainRuns, accumulationMode: 'asRecorded' } };
		const at = idx('2006-10-20');
		const octoberFactor = (reading: number, blank: boolean) => {
			const r = build();
			// CHIRPS rains 6 mm a day over the six days before the eve of the reading and nothing round it.
			for (let j = at - 7; j < at - 1; j++) r.h[j] = 6;
			for (const j of [at - 1, at, at + 1]) r.h[j] = 0;
			if (blank) for (let j = at - 7; j < at; j++) r.c[j] = null;
			r.c[at] = reading;
			return period(r, FIT, asRecorded).factors[9]!;
		};
		// Seven blank days then the reading: a detected window, left out whatever it reads.
		expect(octoberFactor(80, true)).toBe(octoberFactor(40, true));
		// Positive control: without the blank days it is one day's reading, and the fit reads it.
		expect(octoberFactor(80, false)).toBeGreaterThan(octoberFactor(40, false) * 1.01);
	});

	it('reads a reading confirmed under keepReadings as one day’s rain on the catchment side, in either accumulation mode', () => {
		const at = idx('2006-10-20');
		const day = '2006-10-20';
		const octoberFactor = (reading: number, mode: 'spread' | 'asRecorded', keep: boolean) => {
			const r = build();
			// The same detected window as above: seven blank days, then the reading, CHIRPS wet before and dry round it.
			for (let j = at - 7; j < at - 1; j++) r.h[j] = 6;
			for (const j of [at - 1, at, at + 1]) r.h[j] = 0;
			for (let j = at - 7; j < at; j++) r.c[j] = null;
			r.c[at] = reading;
			const zeroRainRuns = {
				...defaultProjectSettings().zeroRainRuns,
				accumulationMode: mode,
				keepReadings: keep ? [{ start: day, end: day, reason: 'invented: a storm the observer saw' }] : []
			};
			return period(r, FIT, { zeroRainRuns }).factors[9]!;
		};
		for (const mode of ['spread', 'asRecorded'] as const) {
			// Confirmed as one day's rain: the fit reads it, so October's factor moves with the reading.
			expect(octoberFactor(80, mode, true)).toBeGreaterThan(octoberFactor(40, mode, true) * 1.01);
			// Control: not confirmed, the window is left out whatever it reads.
			expect(octoberFactor(80, mode, false)).toBe(octoberFactor(40, mode, false));
		}
	});

	it('drops a fitted period that carries a provenance, with a warning, and keeps the others', () => {
		const out = runModel(input(build(), [{ ...FIT, provenance: PROVENANCE }]));
		expect(out.summary.warnings).toContainEqual(expect.stringMatching(/^rain-source period 1 Oct 2012 to 30 Sep 2016 provenance is for fixed factors; a fit records its own; ignored$/));
		expect(out.summary.rainSource).toBeNull();
		// A null provenance is one too: the key is there.
		const w = runModel(input(build(), [{ ...FIT, provenance: null }])).summary;
		expect(w.rainSource).toBeNull();
		const both = runModel(input(build(), [{ ...FIT, provenance: PROVENANCE }, { ...FIT, start: '2014-10-01' }])).summary;
		expect(both.rainSource!.periods.map((p) => p.start)).toEqual(['2014-10-01']);
	});
});
