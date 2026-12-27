// What a run does with a rain-source setting that a save would refuse, or
// accepts although it gives no rain of its own (docs/model.md §2.4e; the
// save's side is backend/src/projects/settings.rainSourceRefusal.test.ts).
// An invalid period is dropped with a warning and its days run on the primary
// series, exactly as if it weren't listed; a valid period whose reference era
// lies off the record, or whose reference series the project lacks, stays:
// no month has a factor and its days fall through to the fallback. Every
// record here is invented: CHIRPS at 2–6 mm a day from October 2004 to
// September 2016, the catchment gauge at 2 × it, the alternative gauge at
// 1.6 × it from October 2012.
import { describe, expect, it } from 'vitest';
import { toEpochDay, type Monthly } from './calendar';
import { defaultProjectSettings, resolveUnitRain, type DailySeries, type ModelInput, type SeriesKind } from './project';
import { runModel } from './run';

const S = '2004-10-01';
const DAYS = toEpochDay('2016-10-01') - toEpochDay(S);
const ALT_FROM = toEpochDay('2012-10-01') - toEpochDay(S);
const PERIOD_DAYS = DAYS - ALT_FROM;

function series(): Partial<Record<SeriesKind, DailySeries>> {
	const h: number[] = [];
	const c: number[] = [];
	const a: (number | null)[] = [];
	for (let i = 0; i < DAYS; i++) {
		const v = 2 + (i % 5);
		h.push(v);
		c.push(2 * v);
		a.push(i >= ALT_FROM ? 1.6 * v : null);
	}
	return { rain_catchment_mm: { startDate: S, values: c }, rain_chirps_mm: { startDate: S, values: h }, rain_catchment_alt_mm: { startDate: S, values: a } };
}
const input = (rainSource: unknown): ModelInput => ({
	settings: {
		apanMm: new Array(12).fill(150) as unknown as Monthly,
		calibration: { ...defaultProjectSettings().calibration, catchmentAreaKm2: 10 },
		rainSource
	} as ModelInput['settings'],
	model: { nodes: [], crops: [], cropAreas: [], transfers: [] },
	series: series()
});
const run = (rainSource: unknown) => {
	const out = runModel(input(rainSource));
	return { summary: out.summary, rain: out.series.find((s) => s.nodeId === null && s.key === 'rain_final')!.values, sourceWarnings: out.summary.warnings.filter((w) => /rain.source/i.test(w)) };
};

const PROVENANCE = { source: 'invented', fittedFrom: '2005-10-01', fittedTo: '2010-09-30', method: 'invented' };
const FIXED = { start: '2012-10-01', end: '2016-09-30', series: 'rain_catchment_alt_mm', factors: new Array(12).fill(1.25), provenance: PROVENANCE, reason: 'invented: the gauge closed' };
const { provenance: _p, ...NO_PROVENANCE } = FIXED;
const CHIRPS_ERA = { series: 'rain_chirps_mm', fromWaterYear: 2005, toWaterYear: 2009 };
const REANALYSIS_ERA = { series: 'rain_reanalysis_mm', fromWaterYear: 2005, toWaterYear: 2009 };
const FIT = { ...NO_PROVENANCE, factors: 'fit', fitReference: CHIRPS_ERA };
const LABEL = '1 Oct 2012 to 30 Sep 2016';

describe('a run drops an invalid rain-source period and runs its days on the primary series', () => {
	const none = run([]);

	it('positive control: a valid fixed and a valid fitted period replace the primary series’ rain over their days', () => {
		expect(none.summary.rainSource).toBeNull();
		expect(none.sourceWarnings).toEqual([]);
		for (const p of [FIXED, FIT]) {
			const r = run([p]);
			expect(r.summary.rainSource!.periods).toHaveLength(1);
			expect(r.summary.rainSource!.periods[0]).toMatchObject({ seriesDays: PERIOD_DAYS, chirpsDays: 0 });
			expect(r.sourceWarnings).toHaveLength(1);
			expect(r.sourceWarnings[0]).toMatch(new RegExp(`^Catchment rain from .* over ${LABEL} `));
			expect(r.summary.warnings.some((w) => /; ignored$/.test(w))).toBe(false);
		}
		// And a different factor gives different rain, so "the same as no period" below means something.
		expect(run([{ ...FIXED, factors: new Array(12).fill(2) }]).rain).not.toEqual(none.rain);
	});

	const invalid: [string, unknown, string][] = [
		['fixed factors without their provenance', NO_PROVENANCE, 'fixed factors need their provenance: { source, fittedFrom, fittedTo, method }'],
		['a fitted period with a provenance', { ...FIT, provenance: PROVENANCE }, 'provenance is for fixed factors; a fit records its own'],
		['a fitted period without its reference', { ...NO_PROVENANCE, factors: 'fit' }, "'fit' needs a fitReference: a reference series and its reference era"],
		[
			'a fit against CHIRPS when the gauge reports to CHIRPS',
			{ ...FIT, gaugeInChirps: true, fallback: REANALYSIS_ERA },
			"can't fit against CHIRPS: the period says CHIRPS ingests its gauge, so the fit would be circular; use a gauge-free reference (reanalysis)"
		],
		['a gauge that reports to CHIRPS with no named fallback', { ...FIT, fitReference: REANALYSIS_ERA, gaugeInChirps: true }, 'the period says CHIRPS ingests its gauge, so its gaps need a fallback that isn’t CHIRPS (reanalysis)'],
		['a reference era that ends before it starts', { ...FIT, fitReference: { ...CHIRPS_ERA, fromWaterYear: 2009, toWaterYear: 2005 } }, 'fitReference needs a water-year range (first ≤ last)'],
		['a factor outside 0.25–4', { ...FIXED, factors: new Array(12).fill(4.5) }, 'each factor must be a number from 0.25 to 4']
	];
	for (const [name, period, reason] of invalid) {
		it(`${name}: one warning, and the run is the run without the period`, () => {
			const r = run([period]);
			expect(r.summary.warnings).toContain(`rain-source period ${LABEL} ${reason}; ignored`);
			expect(r.summary.rainSource).toBeNull();
			expect(r.rain).toEqual(none.rain);
		});
	}

	it('the second of two overlapping periods is dropped, and the first runs', () => {
		const r = run([FIXED, { ...FIT, start: '2014-10-01' }]);
		expect(r.summary.warnings).toContain(`rain-source period 1 Oct 2014 to 30 Sep 2016 overlaps ${LABEL}; ignored`);
		expect(r.summary.rainSource!.periods.map((p) => [p.start, p.factorMode])).toEqual([['2012-10-01', 'fixed']]);
		expect(r.rain).toEqual(run([FIXED]).rain);
	});

	it('a setting that isn’t a list runs as none, with a warning', () => {
		const r = run(FIXED);
		expect(r.summary.warnings).toContain('rain-source periods are not a list; ignored');
		expect(r.summary.rainSource).toBeNull();
		expect(r.rain).toEqual(none.rain);
	});
});

describe('a valid fitted period the records can’t fit stays: no factor, every day falls through', () => {
	it('a reference era off the record (no shared days there)', () => {
		const r = run([{ ...FIT, fitReference: { ...CHIRPS_ERA, fromWaterYear: 1900, toWaterYear: 1910 } }]);
		const p = r.summary.rainSource!.periods[0]!;
		expect(p.fit).toMatchObject({ referenceDays: 0, referenceWindow: null });
		expect(p.fit!.periodDays).toBe(PERIOD_DAYS);
		expect(p.factors).toEqual(new Array(12).fill(null));
		expect(p).toMatchObject({ seriesPresent: true, seriesDays: 0, chirpsDays: PERIOD_DAYS, noneDays: 0 });
		// Not dropped: no "ignored" warning, and the period's own warning names every month as without a factor.
		expect(r.summary.warnings.some((w) => /^rain-source period .*; ignored$/.test(w))).toBe(false);
		expect(r.sourceWarnings.join('\n')).toMatch(/Oct, Nov, Dec, Jan, Feb, Mar, Apr, May, Jun, Jul, Aug, Sep have no factor, so their days fall through to CHIRPS × the CHIRPS fit-period factors/);
	});

	it('a reference series the project has no record of', () => {
		const r = run([{ ...FIT, fitReference: REANALYSIS_ERA }]);
		const p = r.summary.rainSource!.periods[0]!;
		expect(p.fit).toMatchObject({ referenceDays: 0, periodDays: 0 });
		expect(p.factors).toEqual(new Array(12).fill(null));
		expect(p).toMatchObject({ seriesDays: 0, chirpsDays: PERIOD_DAYS });
		expect(r.sourceWarnings.join('\n')).toMatch(/have no factor, so their days fall through/);
	});
});

describe('a stored unitRain whose gauge MAP has no source (§2.4h)', () => {
	it('runs Per unit’s defaults with a warning; with its source it is kept', () => {
		const warnings: string[] = [];
		const used = resolveUnitRain({ mode: 'perUnit', gaugeMapMm: 700, mapPeriod: { start: '1995-01-01', end: '2015-12-31' } }, warnings);
		expect(warnings).toEqual(['the per-unit rain setting is ignored (gauge a MAP needs its source): each unit runs on its own rain with no gauge MAP, the default MAP period and no reference gauge']);
		expect(used).toEqual(resolveUnitRain(null, []));
		const none: string[] = [];
		expect(resolveUnitRain({ mode: 'perUnit', gaugeMapMm: 700, gaugeMapSource: 'invented gauge record' }, none)).toMatchObject({ gaugeMapMm: 700, gaugeMapSource: 'invented gauge record' });
		expect(none).toEqual([]);
	});
});
