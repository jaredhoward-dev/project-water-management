// A rainfall station's pairing with an area's CHIRPS (issue #553; per area since engine 1.105.0, issue #612,
// docs/model.md §2.4i): monthly Σ (station × r) ÷ Σ CHIRPS_area factors, refused under STATION_PAIRING_MIN_YEARS
// complete years in common.
// Synthetic values only (public repo).
import { describe, expect, it } from 'vitest';
import { fromEpochDay, monthOfEpochDay, toEpochDay } from '../calendar';
import { mergeSettings } from '../prepare';
import {
	STATION_PAIRING_MIN_YEARS,
	stationChirpsSeriesKey,
	stationPairingKey,
	stationSeriesKey,
	type DailySeries,
	type ModelInput,
	type ProjectSettings,
	type RainStationInputs,
	type RainStationSettings
} from '../project';
import { fitStationPairing, LEVEL_CHOSEN_WHY, pairingFactorOn } from './stationPairing';

const daysBetween = (a: string, b: string) => toEpochDay(b) - toEpochDay(a);
// A CHIRPS-like record: a wet day every 4th (2 mm) and every 13th (30 mm), wetter Oct–Mar.
function chirpsOver(start: string, days: number, phase = 0): number[] {
	const d0 = toEpochDay(start);
	return Array.from({ length: days }, (_, i) => {
		const m = monthOfEpochDay(d0 + i);
		const season = m >= 4 && m <= 9 ? 0.3 : 1.5;
		return season * ((i + phase) % 13 === 0 ? 30 : (i + phase) % 4 === 0 ? 2 : 0) + 0.1; // never 0, so no suspect zero run
	});
}
/** station = CHIRPS × k(month) */
const scaled = (start: string, chirps: readonly (number | null)[], k: (month: number) => number) => chirps.map((v, i) => (v === null ? null : v * k(monthOfEpochDay(toEpochDay(start) + i))));

const K = [1.2, 1.1, 1.3, 0.9, 0.8, 0.7, 1.0, 1.05, 1.15, 1.4, 1.25, 1.35];
const STATIONS: RainStationInputs = { S1: { name: 'Hill station', mapMm: 700, mapSource: 'invented', lat: null, lon: null } };
const settingsWith = (rainStations: RainStationSettings | null = null): ProjectSettings => ({ ...mergeSettings({}, []), rainStations });
const seriesOf = (m: Record<string, DailySeries>) => m as unknown as ModelInput['series'];

/** The pairing of S1 with the area U ("Unit U", or the catchment with areaId null) whose CHIRPS is `chirps`, at ratio `ratio` (default 1). */
function pairing(
	opts: {
		start?: string;
		end?: string;
		chirps?: (number | null)[];
		station?: (number | null)[];
		rainStations?: RainStationSettings | null;
		settings?: ProjectSettings;
		ratio?: number;
		areaId?: string | null;
		extra?: Record<string, DailySeries>;
		stationMapMm?: number | null;
		levelOnly?: boolean;
	} = {}
) {
	const start = opts.start ?? '2015-01-01';
	const days = daysBetween(start, opts.end ?? '2021-01-01');
	const chirps = opts.chirps ?? chirpsOver(start, days);
	const station = opts.station ?? scaled(start, chirps, (m) => K[m - 1]!);
	// The same CHIRPS at the station's cell, which its record checks (§2.4c/§2.4d) read; the pairing doesn't.
	const series = seriesOf({ [stationSeriesKey('S1')]: { startDate: start, values: station }, [stationChirpsSeriesKey('S1')]: { startDate: start, values: chirps }, ...(opts.extra ?? {}) });
	const warnings: string[] = [];
	const areaId = opts.areaId === undefined ? 'U' : opts.areaId;
	const fit = fitStationPairing(
		{ settings: opts.settings ?? settingsWith(opts.rainStations ?? null), series, stations: STATIONS, stationId: 'S1', area: { id: areaId, name: areaId === null ? 'the catchment' : 'Unit U', chirps: { startDate: start, values: chirps }, ratio: opts.ratio ?? 1, stationMapMm: opts.stationMapMm ?? null, levelOnly: opts.levelOnly } },
		warnings
	);
	return { fit, warnings, chirps, station, start };
}

describe('fitStationPairing: the factors', () => {
	it('each month’s factor is Σ station ÷ Σ CHIRPS over the shared days, as computed by hand', () => {
		const { fit, warnings, chirps, station, start } = pairing();
		expect(fit.refused).toBeNull();
		expect(fit.pinned).toBe(false);
		expect(fit.chirpsAt).toEqual({ unitId: 'U', unitName: 'Unit U' });
		expect(fit).toMatchObject({ stationName: 'Hill station', areaId: 'U', areaName: 'Unit U', ratio: 1 });
		expect(fit.months).toHaveLength(12);
		const d0 = toEpochDay(start);
		for (let m = 1; m <= 12; m++) {
			let n = 0;
			let g = 0;
			let c = 0;
			for (let i = 0; i < chirps.length; i++)
				if (monthOfEpochDay(d0 + i) === m) {
					n++;
					g += station[i]!;
					c += chirps[i]!;
				}
			const x = fit.months[m - 1]!;
			expect(x).toMatchObject({ month: m, sharedDays: n, fitted: true, clamped: false, outsideBand: false });
			expect(x.gaugeMm).toBeCloseTo(g, 9);
			expect(x.chirpsMm).toBeCloseTo(c, 9);
			expect(x.ownFactor!).toBeCloseTo(g / c, 12);
			expect(x.factor).toBeCloseTo(K[m - 1]!, 12);
		}
		expect(fit).toMatchObject({ fitFrom: '2015-01-01', fitTo: '2020-12-31', commonYears: 6, days: chirps.length });
		expect(warnings).toEqual([]);
	});

	it('only days with a reading in both count: a gap in either is left out of the sums', () => {
		const start = '2015-01-01';
		const days = daysBetween(start, '2022-01-01'); // seven years, so two broken ones still leave five
		const chirps: (number | null)[] = chirpsOver(start, days);
		const station = scaled(start, chirps, () => 1.5);
		const jan2015 = toEpochDay('2015-01-10') - toEpochDay(start);
		const jan2016 = toEpochDay('2016-01-20') - toEpochDay(start);
		chirps[jan2015] = null;
		station[jan2016] = -1; // a no-data code
		station[jan2016 + 1] = 9999; // would pull January up if read against nothing: its CHIRPS is blank
		chirps[jan2016 + 1] = null;
		const { fit } = pairing({ start, end: '2022-01-01', chirps, station });
		expect(fit.months[0]!.sharedDays).toBe(7 * 31 - 3);
		expect(fit.months[0]!.ownFactor!).toBeCloseTo(1.5, 12);
		expect(fit.commonYears).toBe(5);
		expect(fit.days).toBe(days - 3);
	});

	it('a month under CHIRPS_FACTOR_MIN_MM of CHIRPS gets factor 1, with a warning (the day minimum can’t bind: five complete years hold ≥ 140 days of every month)', () => {
		const start = '2015-01-01';
		const chirps = chirpsOver(start, daysBetween(start, '2021-01-01')).map((v, i) => (monthOfEpochDay(toEpochDay(start) + i) === 7 ? 0 : v));
		const { fit, warnings } = pairing({ chirps, station: scaled(start, chirps, () => 2) });
		const jul = fit.months[6]!;
		expect(jul).toMatchObject({ fitted: false, ownFactor: null, factor: 1, clamped: false, outsideBand: false, chirpsMm: 0, sharedDays: 6 * 31 });
		expect(fit.months[5]!.factor).toBeCloseTo(2, 12);
		expect(warnings).toContain(
			'station pairing: "Hill station" for "Unit U": the station and the CHIRPS have too little in common in Jul (fewer than 90 shared days, or under 50 mm of CHIRPS on them), so that month’s factor is 1'
		);
	});

	it('a factor past 0.25–4 is clamped, one past the 0.5–2 band is used as it is, both warn', () => {
		const k = [5, 2.5, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0.1];
		const { fit, warnings } = pairing({ station: scaled('2015-01-01', chirpsOver('2015-01-01', daysBetween('2015-01-01', '2021-01-01')), (m) => k[m - 1]!) });
		expect(fit.months[0]).toMatchObject({ factor: 4, clamped: true, outsideBand: true });
		expect(fit.months[0]!.ownFactor!).toBeCloseTo(5, 12);
		expect(fit.months[1]).toMatchObject({ clamped: false, outsideBand: true });
		expect(fit.months[1]!.factor).toBeCloseTo(2.5, 12);
		expect(fit.months[11]).toMatchObject({ factor: 0.25, clamped: true, outsideBand: true });
		expect(fit.months[2]).toMatchObject({ clamped: false, outsideBand: false });
		expect(warnings.some((w) => /^station pairing: "Hill station" for "Unit U": the factor for Jan is 5 \(\d+ ÷ \d+ mm\), outside 0\.25–4; using 4 \(clamped\)$/.test(w))).toBe(true);
		expect(warnings.some((w) => /^station pairing: "Hill station" for "Unit U": the factor for Feb is 2\.5 \(.*\), outside 0\.5–2: used as it is/.test(w))).toBe(true);
		expect(warnings.some((w) => w.includes('factor for Dec is 0.1') && w.includes('using 0.25 (clamped)'))).toBe(true);
		expect(warnings).toHaveLength(3);
	});
});

describe('fitStationPairing: the area’s CHIRPS against the station’s adjusted rain (issue #612)', () => {
	it('the numerator is the station × r: f_a(m) = Σ (station × r) ÷ Σ CHIRPS_a, r times the unscaled factor', () => {
		const { fit, chirps, station, start } = pairing({ ratio: 1.6 });
		expect(fit.ratio).toBe(1.6);
		const d0 = toEpochDay(start);
		for (let m = 1; m <= 12; m++) {
			let g = 0;
			let c = 0;
			for (let i = 0; i < chirps.length; i++)
				if (monthOfEpochDay(d0 + i) === m) {
					g += station[i]! * 1.6;
					c += chirps[i]!;
				}
			expect(fit.months[m - 1]!.gaugeMm).toBeCloseTo(g, 9);
			expect(fit.months[m - 1]!.ownFactor!).toBeCloseTo(g / c, 12);
			expect(fit.months[m - 1]!.factor).toBeCloseTo(K[m - 1]! * 1.6, 12);
		}
	});

	it('mass check: on the shared days, Σ CHIRPS_a × f_a(m) per month = Σ station × r per month (unclamped)', () => {
		const r = 0.7;
		const { fit, chirps, station, start } = pairing({ ratio: r });
		const d0 = toEpochDay(start);
		const corrected = new Array<number>(12).fill(0);
		const adjusted = new Array<number>(12).fill(0);
		for (let i = 0; i < chirps.length; i++) {
			const m = monthOfEpochDay(d0 + i) - 1;
			corrected[m]! += chirps[i]! * pairingFactorOn(fit, d0 + i)!;
			adjusted[m]! += station[i]! * r;
		}
		for (let m = 0; m < 12; m++) {
			expect(fit.months[m]!.clamped).toBe(false);
			expect(corrected[m]!).toBeCloseTo(adjusted[m]!, 8);
		}
	});

	it('reads the area’s CHIRPS, never the CHIRPS at the station’s cell or the unit it stands in', () => {
		const start = '2015-01-01';
		const cell = chirpsOver(start, daysBetween(start, '2021-01-01'), 3).map((v) => v * 3);
		const { fit } = pairing({
			rainStations: { sites: { S1: { unitId: 'V' } } },
			extra: {
				[stationChirpsSeriesKey('S1')]: { startDate: start, values: cell },
				'rain_chirps_mm@V': { startDate: start, values: cell }
			}
		});
		expect(fit.chirpsAt).toEqual({ unitId: 'U', unitName: 'Unit U' });
		expect(fit.months[0]!.factor).toBeCloseTo(K[0]!, 12);
	});

	it('the catchment’s pairing names the catchment', () => {
		const { fit, warnings } = pairing({
			areaId: null,
			start: '2016-01-01',
			end: '2018-01-01'
		});
		expect(fit).toMatchObject({ areaId: null, chirpsAt: { catchment: true } });
		expect(warnings[0]).toMatch(/^station pairing: "Hill station" for the catchment is refused: the station and the catchment’s CHIRPS have 2 complete/);
	});

	it('refused without CHIRPS for the area', () => {
		const warnings: string[] = [];
		const fit = fitStationPairing(
			{
				settings: settingsWith(),
				series: seriesOf({
					[stationSeriesKey('S1')]: {
						startDate: '2015-01-01',
						values: chirpsOver('2015-01-01', 3000)
					}
				}),
				stations: STATIONS,
				stationId: 'S1',
				area: { id: 'U', name: 'Unit U', chirps: null, ratio: 1 }
			},
			warnings
		);
		expect(fit).toMatchObject({
			refused: '"Unit U" has no CHIRPS of its own',
			months: [],
			pinned: false
		});
		expect(warnings).toEqual(['station pairing: "Hill station" for "Unit U" is refused: "Unit U" has no CHIRPS of its own. Its CHIRPS isn’t corrected against it']);
	});

	it('refused without a record for the station', () => {
		const warnings: string[] = [];
		const fit = fitStationPairing(
			{
				settings: settingsWith(),
				series: seriesOf({}),
				stations: STATIONS,
				stationId: 'S1',
				area: {
					id: 'U',
					name: 'Unit U',
					chirps: {
						startDate: '2015-01-01',
						values: chirpsOver('2015-01-01', 3000)
					},
					ratio: 1
				}
			},
			warnings
		);
		expect(fit).toMatchObject({
			refused: 'the station has no record',
			months: [],
			days: 0,
			commonYears: 0,
			fitFrom: null,
			fitTo: null
		});
		expect(warnings).toHaveLength(1);
	});
});
/** S1's record over `station` and the area's CHIRPS over `chirps` ([start, end) each), the CHIRPS at the station over the station's own days. */
function apart(station: [string, string], chirps: [string, string], opts: { gap?: [string, string]; areaId?: string | null } = {}) {
	const st = chirpsOver(station[0], daysBetween(station[0], station[1]), 3);
	const rec: (number | null)[] = scaled(station[0], st, (m) => K[m - 1]!);
	if (opts.gap) for (let d = toEpochDay(opts.gap[0]); d <= toEpochDay(opts.gap[1]); d++) rec[d - toEpochDay(station[0])] = null;
	const series = seriesOf({ [stationSeriesKey('S1')]: { startDate: station[0], values: rec }, [stationChirpsSeriesKey('S1')]: { startDate: station[0], values: st } });
	const areaId = opts.areaId === undefined ? 'U' : opts.areaId;
	const warnings: string[] = [];
	const fit = fitStationPairing(
		{
			settings: settingsWith(),
			series,
			stations: STATIONS,
			stationId: 'S1',
			area: { id: areaId, name: areaId === null ? 'the catchment' : 'Unit U', chirps: { startDate: chirps[0], values: chirpsOver(chirps[0], daysBetween(chirps[0], chirps[1])) }, ratio: 1 }
		},
		warnings
	);
	return { fit, warnings };
}

describe('fitStationPairing: a refusal for too few years says both records’ dates (engine 1.112.0)', () => {
	it('records that don’t overlap at all: both spans, and that they don’t overlap', () => {
		// As the client's case: the station from 1 Oct 2009, the unit's CHIRPS up to 31 Jan 1998.
		const { fit, warnings } = apart(['2009-10-01', '2024-06-03'], ['1981-01-01', '1998-02-01']);
		expect(fit.commonYears).toBe(0);
		expect(fit.refused).toBe(
			'the station and "Unit U"’s CHIRPS have 0 complete calendar years in common (every day a reading in both), fewer than 5: the station runs 1 Oct 2009 to 2 Jun 2024 and "Unit U"’s CHIRPS 1 Jan 1981 to 31 Jan 1998, so they don’t overlap'
		);
		expect(fit).toMatchObject({ stationFrom: '2009-10-01', stationTo: '2024-06-02', chirpsFrom: '1981-01-01', chirpsTo: '1998-01-31', fitFrom: null, fitTo: null, days: 0, months: [] });
		// apart() gives no station MAP, so there is no level to bring the CHIRPS to (engine ≥ 1.124.0): still refused, and says why.
		expect(fit.notLevelled).toBe('the station has no MAP to level its CHIRPS to');
		expect(warnings).toEqual([`station pairing: "Hill station" for "Unit U" is refused: ${fit.refused}, and its CHIRPS can’t be levelled instead: ${fit.notLevelled}. Its CHIRPS isn’t corrected against it`]);
	});

	it('the catchment’s CHIRPS is named as the catchment’s', () => {
		const { fit } = apart(['2009-10-01', '2024-06-03'], ['1981-01-01', '1998-02-01'], { areaId: null });
		expect(fit.refused).toMatch(/: the station runs 1 Oct 2009 to 2 Jun 2024 and the catchment’s CHIRPS 1 Jan 1981 to 31 Jan 1998, so they don’t overlap$/);
	});

	it('records that overlap for too few whole years: the overlap and how many whole years it holds', () => {
		const { fit } = apart(['2009-10-01', '2024-06-03'], ['1981-01-01', '2012-07-01']);
		expect(fit.commonYears).toBe(2);
		expect(fit.refused).toMatch(/fewer than 5: the station runs 1 Oct 2009 to 2 Jun 2024 and "Unit U"’s CHIRPS 1 Jan 1981 to 30 Jun 2012, so they overlap only from 1 Oct 2009 to 30 Jun 2012, 2 whole calendar years$/);
	});

	it('records that overlap long enough but have gaps: how many years overlap and that gaps leave fewer complete', () => {
		// 2010–2020 overlap whole (11 years); a station gap from mid-2012 to mid-2019 breaks 2012–2019.
		const { fit } = apart(['2009-10-01', '2024-06-03'], ['1981-01-01', '2021-01-01'], { gap: ['2012-06-01', '2019-06-01'] });
		expect(fit.commonYears).toBe(3);
		expect(fit.refused).toMatch(
			/have 3 complete calendar years in common \(every day a reading in both\), fewer than 5: the station runs 1 Oct 2009 to 2 Jun 2024 and "Unit U"’s CHIRPS 1 Jan 1981 to 31 Dec 2020, so they overlap for 11 whole calendar years, but gaps leave only 3 of them complete$/
		);
		expect(fit).toMatchObject({ stationFrom: '2009-10-01', stationTo: '2024-06-02', chirpsFrom: '1981-01-01', chirpsTo: '2020-12-31' });
	});

	it('enough complete years in common: no refusal, and the spans are still on the fit', () => {
		const { fit, warnings } = apart(['2009-10-01', '2024-06-03'], ['1981-01-01', '2021-01-01']);
		expect(fit.commonYears).toBe(11);
		expect(fit.refused).toBeNull();
		expect(fit.months).toHaveLength(12);
		expect(warnings.some((w) => w.includes('refused'))).toBe(false);
		expect(fit).toMatchObject({ stationFrom: '2009-10-01', stationTo: '2024-06-02', chirpsFrom: '1981-01-01', chirpsTo: '2020-12-31' });
	});

	it('a station with no record has no span', () => {
		const { fit } = apart(['2009-10-01', '2024-06-03'], ['1981-01-01', '2021-01-01']);
		expect(fit.stationFrom).not.toBeNull(); // positive control
		const none = fitStationPairing({ settings: settingsWith(), series: seriesOf({}), stations: STATIONS, stationId: 'S1', area: { id: 'U', name: 'Unit U', chirps: { startDate: '2015-01-01', values: chirpsOver('2015-01-01', 400) }, ratio: 1 } }, []);
		expect(none).toMatchObject({ refused: 'the station has no record', stationFrom: null, stationTo: null, chirpsFrom: '2015-01-01' });
	});
});

describe('fitStationPairing: complete years in common', () => {
	it(`refused with ${STATION_PAIRING_MIN_YEARS - 1} complete years, accepted with ${STATION_PAIRING_MIN_YEARS}`, () => {
		const four = pairing({ start: '2016-01-01', end: '2020-01-01' });
		expect(four.fit.commonYears).toBe(4);
		expect(four.fit.refused).toBe(
			'the station and "Unit U"’s CHIRPS have 4 complete calendar years in common (every day a reading in both), fewer than 5: the station runs 1 Jan 2016 to 31 Dec 2019 and "Unit U"’s CHIRPS 1 Jan 2016 to 31 Dec 2019, so they overlap only from 1 Jan 2016 to 31 Dec 2019, 4 whole calendar years'
		);
		expect(four.fit.months).toEqual([]);
		expect(four.fit).toMatchObject({ fitFrom: '2016-01-01', fitTo: '2019-12-31', days: daysBetween('2016-01-01', '2020-01-01') });
		expect(four.warnings[0]).toMatch(/^station pairing: "Hill station" for "Unit U" is refused: .*4 complete calendar years/);
		const five = pairing({ start: '2016-01-01', end: '2021-01-01' });
		expect(five.fit.commonYears).toBe(5);
		expect(five.fit.refused).toBeNull();
		expect(five.fit.months).toHaveLength(12);
	});

	it('a year is complete only from 1 January to 31 December: partial years at the ends don’t count', () => {
		// 2015-07-01 … 2021-06-30: six years of days, but only 2016–2020 are whole.
		const { fit } = pairing({ start: '2015-07-01', end: '2021-07-01' });
		expect(fit.commonYears).toBe(5);
		expect(fit.refused).toBeNull();
		const short = pairing({ start: '2015-07-01', end: '2020-07-01' }); // five years of days, four whole
		expect(short.fit.commonYears).toBe(4);
		expect(short.fit.refused).not.toBeNull();
	});

	it('a leap year needs its 29 February: without it the year is incomplete', () => {
		const start = '2016-01-01';
		const chirps: (number | null)[] = chirpsOver(start, daysBetween(start, '2021-01-01'));
		const feb29 = toEpochDay('2016-02-29') - toEpochDay(start);
		expect(fromEpochDay(toEpochDay(start) + feb29)).toBe('2016-02-29');
		expect(pairing({ start, chirps }).fit.commonYears).toBe(5); // positive control: 2016 with its 366 days
		chirps[feb29] = null;
		const { fit } = pairing({ start, chirps, station: scaled(start, chirpsOver(start, chirps.length), (m) => K[m - 1]!) });
		expect(fit.commonYears).toBe(4);
		expect(fit.refused).toMatch(/4 complete calendar years/);
	});

	it('a day the user marks unreliable breaks its year (the checked record is what is in common)', () => {
		const ok = pairing({ start: '2016-01-01', end: '2021-01-01' });
		expect(ok.fit.refused).toBeNull();
		const { fit } = pairing({ start: '2016-01-01', end: '2021-01-01', rainStations: { unreliable: { S1: [['2018-06-01', '2018-06-01']] } } });
		expect(fit.commonYears).toBe(4);
		expect(fit.refused).not.toBeNull();
	});

	it('complete years needn’t be consecutive', () => {
		const start = '2014-01-01';
		const chirps: (number | null)[] = chirpsOver(start, daysBetween(start, '2021-01-01'));
		for (const y of [2015, 2018]) chirps[toEpochDay(`${y}-03-03`) - toEpochDay(start)] = null;
		const { fit } = pairing({ start, chirps, station: scaled(start, chirpsOver(start, chirps.length), (m) => K[m - 1]!) });
		expect(fit.commonYears).toBe(5);
		expect(fit.refused).toBeNull();
	});
});

describe('fitStationPairing: multi-day accumulations and complete years (provisional, model.md §2.4i)', () => {
	// Each year: 0 mm on 9 May, blank 10–14 May, 60 mm on the 15th; the CHIRPS rains 15 mm on the 10th–13th and
	// nothing on the 9th and the 14th–16th, so §2.4d reads the 60 mm as six days' rain (a spread window).
	const start = '2016-01-01';
	const end = '2021-01-01';
	const at = (iso: string) => toEpochDay(iso) - toEpochDay(start);
	function withYearlyAccumulations(opts: { outage?: boolean; settings?: ProjectSettings } = {}) {
		const chirps: (number | null)[] = chirpsOver(start, daysBetween(start, end));
		const station: (number | null)[] = scaled(start, chirps, (m) => K[m - 1]!);
		for (let y = 2016; y <= 2020; y++) {
			// An outage: 9 blank days (past the 7 a window may hold), so the reading after it is set aside.
			const first = at(opts.outage ? `${y}-05-06` : `${y}-05-10`);
			const read = at(`${y}-05-15`);
			station[first - 1] = 0;
			chirps[first - 1] = 0;
			for (let i = first; i < read; i++) station[i] = null;
			for (let i = first; i <= read + 1; i++) chirps[i] = i < read - 1 ? 15 : 0;
			station[read] = 60;
		}
		return pairing({ start, end, chirps, station, settings: opts.settings });
	}

	it('an accumulation in every year leaves the years complete: its total is known and spread (§2.4d), so the pairing is fitted', () => {
		const { fit, warnings } = withYearlyAccumulations();
		expect(fit.commonYears).toBe(5);
		expect(fit.refused).toBeNull();
		expect(fit.months).toHaveLength(12);
		expect(warnings.some((w) => w.includes('is refused'))).toBe(false);
	});

	it('the factors still leave the accumulation windows out, day by day', () => {
		const { fit, chirps, station } = withYearlyAccumulations();
		const d0 = toEpochDay(start);
		const windowDay = (i: number) => {
			const iso = fromEpochDay(d0 + i);
			return iso.slice(5) >= '05-10' && iso.slice(5) <= '05-15';
		};
		let n = 0;
		let g = 0;
		let c = 0;
		for (let i = 0; i < chirps.length; i++)
			if (monthOfEpochDay(d0 + i) === 5 && !windowDay(i)) {
				n++;
				g += station[i]!;
				c += chirps[i]!;
			}
		const may = fit.months[4]!;
		expect(may.sharedDays).toBe(n);
		expect(may.sharedDays).toBe(5 * 31 - 5 * 6);
		expect(may.gaugeMm).toBeCloseTo(g, 9);
		expect(may.chirpsMm).toBeCloseTo(c, 9);
	});

	it('a blank outage, and the reading after it set aside as missing (§2.4d), still breaks its year', () => {
		const { fit } = withYearlyAccumulations({ outage: true });
		expect(fit.commonYears).toBe(0);
		expect(fit.refused).toMatch(/0 complete calendar years/);
	});

	it('the set-aside reading alone breaks its year: an outage over New Year leaves the next year incomplete', () => {
		// Blank 23–31 Dec 2017 (9 days, an outage), 60 mm on 1 Jan 2018: 2017 is broken by its blanks, 2018 only by the reading.
		const chirps: (number | null)[] = chirpsOver(start, daysBetween(start, end));
		const station: (number | null)[] = scaled(start, chirps, (m) => K[m - 1]!);
		const first = at('2017-12-23');
		const read = at('2018-01-01');
		station[first - 1] = 0;
		chirps[first - 1] = 0;
		for (let i = first; i < read; i++) station[i] = null;
		for (let i = first; i <= read + 1; i++) chirps[i] = i < read - 1 ? 15 : 0;
		station[read] = 60;
		const { fit, warnings } = pairing({ start, end, chirps, station });
		expect(warnings.some((w) => w.includes('is refused'))).toBe(true);
		expect(fit.commonYears).toBe(3); // 2016, 2019, 2020; counting the reading as rain would make 2018 complete too
		// Positive control: the same reading after 5 blank days is a spread window over New Year, and every year is complete.
		for (let i = first; i < read - 5; i++) station[i] = chirps[i]! * K[11]!;
		station[read - 6] = 0;
		chirps[read - 6] = 0;
		const spread = pairing({ start, end, chirps, station });
		expect(spread.fit.commonYears).toBe(5);
		expect(spread.fit.refused).toBeNull();
	});

	it('under "Run as recorded (one day)" an accumulation’s blank days stay blank, so they break the year', () => {
		const base = mergeSettings({}, []);
		const settings: ProjectSettings = { ...base, zeroRainRuns: { ...base.zeroRainRuns, accumulationMode: 'asRecorded' }, rainStations: null };
		const { fit } = withYearlyAccumulations({ settings });
		expect(fit.commonYears).toBe(0);
		expect(fit.refused).toMatch(/0 complete calendar years/);
	});
});

describe('fitStationPairing: pinned factors and determinism', () => {
	const PIN = [1, 2, 3, 4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.1, 1.2, 1.3];
	it('pinned factors replace the fit, warn about nothing, and are never refused', () => {
		const { fit, warnings } = pairing({ rainStations: { pinnedFactors: { 'S1|U': PIN } } });
		expect(fit.pinned).toBe(true);
		expect(fit.months.map((m) => m.factor)).toEqual(PIN);
		expect(fit.months.every((m) => !m.clamped && !m.outsideBand)).toBe(true);
		expect(warnings).toEqual([]);
		const short = pairing({ start: '2018-01-01', end: '2019-01-01', rainStations: { pinnedFactors: { 'S1|U': PIN } } });
		expect(short.fit.refused).toBeNull();
		expect(short.fit.months.map((m) => m.factor)).toEqual(PIN);
	});

	it('pinned factors that aren’t 12 positive numbers are fitted instead, with a warning', () => {
		const { fit, warnings } = pairing({ rainStations: { pinnedFactors: { 'S1|U': [1, 2] } } });
		expect(fit.pinned).toBe(false);
		expect(fit.months[0]!.factor).toBeCloseTo(K[0]!, 12);
		expect(warnings).toEqual(['station pairing: "Hill station" for "Unit U": its pinned factors aren’t 12 positive numbers, so they are fitted instead']);
	});

	it('pins only its own area’s key: another area’s, or a station id alone (from before engine 1.105.0), leaves it fitted', () => {
		for (const pinnedFactors of [{ 'S1|V': PIN }, { 'S1|': PIN }, { S1: PIN }] as Record<string, number[]>[]) {
			const { fit, warnings } = pairing({ rainStations: { pinnedFactors } });
			expect(fit.pinned).toBe(false);
			expect(fit.months[0]!.factor).toBeCloseTo(K[0]!, 12);
			expect(warnings).toEqual([]);
		}
		expect(pairing({ areaId: null, rainStations: { pinnedFactors: { 'S1|': PIN } } }).fit.pinned).toBe(true);
	});

	it('is deterministic: the same input gives the same fit and warnings', () => {
		const a = pairing({ rainStations: { unreliable: { S1: [['2017-01-01', '2017-01-31']] } } });
		const b = pairing({ rainStations: { unreliable: { S1: [['2017-01-01', '2017-01-31']] } } });
		expect(a.fit).toEqual(b.fit);
		expect(a.warnings).toEqual(b.warnings);
	});
});

describe('pairingFactorOn', () => {
	it('the factor of the day’s calendar month', () => {
		const { fit } = pairing();
		expect(pairingFactorOn(fit, toEpochDay('2030-01-31'))).toBeCloseTo(K[0]!, 12);
		expect(pairingFactorOn(fit, toEpochDay('2030-02-01'))).toBeCloseTo(K[1]!, 12);
		expect(pairingFactorOn(fit, toEpochDay('2024-02-29'))).toBeCloseTo(K[1]!, 12);
		expect(pairingFactorOn(fit, toEpochDay('1999-12-31'))).toBeCloseTo(K[11]!, 12);
	});

	it('null when the pairing is refused', () => {
		const { fit } = pairing({ start: '2016-01-01', end: '2018-01-01' });
		expect(fit.refused).not.toBeNull();
		expect(pairingFactorOn(fit, toEpochDay('2017-03-01'))).toBeNull();
	});
});

describe('fitStationPairing: a pairing too short to fit is levelled to the MAP (engine 1.124.0, engine-audit.md RS8)', () => {
	/** The mean annual total of `v` (from `start`) over the calendar years `years`. */
	const meanOver = (start: string, v: readonly (number | null)[], years: number[]) =>
		years.reduce((sum, y) => sum + v.slice(daysBetween(start, `${y}-01-01`), daysBetween(start, `${y + 1}-01-01`)).reduce((a: number, x) => a + (x ?? 0), 0), 0) / years.length;
	/** The station's record blank before `from` (its first reading), so only the years after it are in common. */
	const from = (start: string, chirps: (number | null)[], first: string) => scaled(start, chirps, (m) => K[m - 1]!).map((v, i) => (i < daysBetween(start, first) ? null : v));

	it('four complete years: one factor in every month, the station’s MAP × r ÷ the CHIRPS mean over every complete year (under ten in the MAP period)', () => {
		const { fit, warnings, chirps, start } = pairing({ end: '2019-01-01', stationMapMm: 700, ratio: 1.5 });
		expect(fit.refused).toBeNull();
		expect(fit.pinned).toBe(false);
		const mean = meanOver(start, chirps, [2015, 2016, 2017, 2018]);
		// The level is the station's MAP × r (here 1.5, as with scaling on to an area of MAP 1050), not the station's own MAP.
		expect(fit.levelled).toMatchObject({ levelMm: 1050, years: [2015, 2016, 2017, 2018], inPeriod: false, clamped: false });
		expect(fit.levelled!.chirpsMeanMm).toBeCloseTo(mean, 9);
		expect(fit.levelled!.factor).toBeCloseTo(1050 / mean, 12);
		expect(fit.levelled!.why).toMatch(/^the station and "Unit U"’s CHIRPS have 4 complete calendar years in common/);
		expect(fit.months.map((m) => m.factor)).toEqual(new Array(12).fill(fit.levelled!.factor));
		expect(fit.months.every((m) => !m.fitted && m.ownFactor === null)).toBe(true);
		expect(warnings.some((w) => w.includes('can’t be fitted') && w.includes('levelled instead of bias-corrected'))).toBe(true);
		expect(warnings.some((w) => w.includes('averages only 4 complete calendar years, fewer than 10'))).toBe(true);
		// With the ratio 1 (scaling off, or the area's MAP missing) the level is the station's own MAP.
		expect(pairing({ end: '2019-01-01', stationMapMm: 700 }).fit.levelled!.levelMm).toBe(700);
	});

	it('the mean reads the MAP period’s complete years when it holds ten (inPeriod), whatever the station’s record', () => {
		const start = '2000-01-01';
		const chirps = chirpsOver(start, daysBetween(start, '2023-01-01'));
		const { fit } = pairing({ start, end: '2023-01-01', chirps, station: from(start, chirps, '2020-01-01'), stationMapMm: 700 });
		const years = Array.from({ length: 21 }, (_, i) => 2000 + i); // 2000–2020, inside 1991–2020; 2021–2022 outside
		expect(fit.levelled).toMatchObject({ inPeriod: true, years });
		expect(fit.levelled!.chirpsMeanMm).toBeCloseTo(meanOver(start, chirps, years), 9);
		// Another MAP period moves the mean (settings.unitRain.mapPeriod).
		const settings = { ...settingsWith(), unitRain: { mode: 'perUnit' as const, mapPeriod: { start: '2005-01-01', end: '2022-12-31' } } };
		expect(pairing({ start, end: '2023-01-01', chirps, station: from(start, chirps, '2020-01-01'), stationMapMm: 700, settings }).fit.levelled!.years).toEqual(Array.from({ length: 18 }, (_, i) => 2005 + i));
	});

	it('a factor past 0.25–4 is clamped, with a warning', () => {
		const { fit, warnings } = pairing({ end: '2019-01-01', stationMapMm: 11_000 });
		expect(fit.levelled!.ownFactor).toBeGreaterThan(4);
		expect(fit.levelled).toMatchObject({ factor: 4, clamped: true });
		expect(fit.months.every((m) => m.factor === 4 && m.clamped)).toBe(true);
		expect(warnings.some((w) => w.includes('the CHIRPS level factor') && w.includes('(clamped)'))).toBe(true);
	});

	it('a station with no record at all levels the area’s CHIRPS too (a correcting station without a series)', () => {
		const start = '2015-01-01';
		const chirps = chirpsOver(start, daysBetween(start, '2021-01-01'));
		const warnings: string[] = [];
		const fit = fitStationPairing(
			{ settings: settingsWith(), series: seriesOf({}), stations: STATIONS, stationId: 'S1', area: { id: 'U', name: 'Unit U', chirps: { startDate: start, values: chirps }, ratio: 1, stationMapMm: 700 } },
			warnings
		);
		expect(fit.refused).toBeNull();
		expect(fit.levelled).toMatchObject({ why: 'the station has no record', levelMm: 700 });
		expect(fit.levelled!.factor).toBeCloseTo(700 / meanOver(start, chirps, [2015, 2016, 2017, 2018, 2019, 2020]), 12);
	});

	it('still refused, saying why, without a station MAP, without a complete CHIRPS year, or with CHIRPS averaging 0 mm', () => {
		expect(pairing({ end: '2019-01-01' }).fit).toMatchObject({ months: [], notLevelled: 'the station has no MAP to level its CHIRPS to' });
		expect(pairing({ end: '2019-01-01' }).fit.refused).toMatch(/4 complete calendar years/);
		// A blank day in every year: no complete calendar year to average.
		const start = '2015-01-01';
		const gappy = chirpsOver(start, daysBetween(start, '2019-01-01')).map((v, i) => (i % 365 === 100 ? null : v));
		const g = pairing({ end: '2019-01-01', chirps: gappy, stationMapMm: 700 });
		expect(g.fit.refused).not.toBeNull();
		expect(g.fit.notLevelled).toBe('its CHIRPS has no complete calendar year to level it by');
		expect(g.warnings.some((w) => w.includes('can’t be levelled instead: its CHIRPS has no complete calendar year'))).toBe(true);
		const dry = pairing({ end: '2019-01-01', chirps: new Array(daysBetween(start, '2019-01-01')).fill(0), stationMapMm: 700 });
		expect(dry.fit.notLevelled).toBe('its CHIRPS averages 0 mm a year, so nothing can level it');
		// No CHIRPS for the area: refused as before, with nothing to level.
		const rec = chirpsOver(start, daysBetween(start, '2019-01-01'));
		const none = fitStationPairing(
			{ settings: settingsWith(), series: seriesOf({ [stationSeriesKey('S1')]: { startDate: start, values: rec } }), stations: STATIONS, stationId: 'S1', area: { id: 'U', name: 'Unit U', chirps: null, ratio: 1, stationMapMm: 700 } },
			[]
		);
		expect(none.refused).toBe('"Unit U" has no CHIRPS of its own');
		expect(none.notLevelled).toBeUndefined();
	});

	it('pinned (a resumed, outlook or ensemble run): the level’s factors still report as levelled, never as a monthly fit of the short record', () => {
		const k = pairing({ end: '2019-01-01', stationMapMm: 700 }).fit.levelled!.factor;
		const pin = (f: number[]) => pairing({ end: '2019-01-01', stationMapMm: 700, rainStations: { pinnedFactors: { [stationPairingKey('S1', 'U')]: f } } });
		const p = pin(new Array(12).fill(k)).fit;
		expect(p).toMatchObject({ refused: null, pinned: true });
		expect(p.levelled!.factor).toBe(k);
		expect(p.months.every((m) => m.factor === k && !m.fitted && m.ownFactor === null)).toBe(true);
		// Pins that aren't the level (another record's): not levelled, and still no month claims a fit.
		const q = pin(new Array(12).fill(1.1)).fit;
		expect(q.levelled ?? null).toBeNull();
		expect(q.months.every((m) => m.factor === 1.1 && !m.fitted)).toBe(true);
	});
});

describe('fitStationPairing: "Level CHIRPS to the MAP only" (levelOnly, engine 1.125.0, issue #1006)', () => {
	it('six complete years in common: unticked fits monthly factors; ticked levels to the MAP instead, said as chosen', () => {
		const fitted = pairing({ stationMapMm: 700 }).fit;
		expect(fitted.levelled ?? null).toBeNull();
		expect(fitted.months.some((m) => m.fitted)).toBe(true);
		const { fit, warnings } = pairing({ stationMapMm: 700, levelOnly: true });
		expect(fit.refused).toBeNull();
		expect(fit.levelled).toMatchObject({ why: LEVEL_CHOSEN_WHY, chosen: true, levelMm: 700, years: [2015, 2016, 2017, 2018, 2019, 2020] });
		expect(fit.months.every((m) => m.factor === fit.levelled!.factor && !m.fitted && m.ownFactor === null)).toBe(true);
		expect(warnings.some((w) => w.includes('levelled to the MAP as its rain settings choose'))).toBe(true);
		expect(warnings.some((w) => w.includes('can’t be fitted'))).toBe(false);
	});

	it('too few years and ticked: levelled for the short record, not marked chosen', () => {
		const { fit } = pairing({ end: '2019-01-01', stationMapMm: 700, levelOnly: true });
		expect(fit.levelled!.chosen).toBeUndefined();
		expect(fit.levelled!.why).toMatch(/4 complete calendar years in common/);
	});

	it('ticked but nothing to level to (no station MAP): the monthly fit as usual, with a warning and notLevelled', () => {
		const { fit, warnings } = pairing({ levelOnly: true });
		expect(fit.refused).toBeNull();
		expect(fit.levelled ?? null).toBeNull();
		expect(fit.months.some((m) => m.fitted)).toBe(true);
		expect(fit.notLevelled).toBe('the station has no MAP to level its CHIRPS to');
		expect(warnings.some((w) => w.includes('choose to level its CHIRPS to the MAP only, but it can’t be levelled') && w.includes('bias-corrected month by month as usual'))).toBe(true);
	});

	it('pinned to the chosen level (a resumed run): reported levelled and chosen, months not fitted', () => {
		const k = pairing({ stationMapMm: 700, levelOnly: true }).fit.levelled!.factor;
		const p = pairing({ stationMapMm: 700, levelOnly: true, rainStations: { pinnedFactors: { [stationPairingKey('S1', 'U')]: new Array(12).fill(k) } } }).fit;
		expect(p).toMatchObject({ refused: null, pinned: true });
		expect(p.levelled).toMatchObject({ factor: k, chosen: true });
		expect(p.months.every((m) => !m.fitted)).toBe(true);
	});
});
