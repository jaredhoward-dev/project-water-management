// A CHIRPS series' mean annual rain over complete calendar years (§2.4h):
// what a unit's CHIRPS MAP factor and k_unit divide its MAP by (./unitRain.ts),
// and what a station pairing too short to fit levels the area's CHIRPS by
// (./stationPairing.ts, §2.4i). Its own module so both can read it without an
// import cycle. Pure: no I/O.
import { fromEpochDay, toEpochDay } from '../calendar';
import type { DailySeries } from '../project';

/** A rain reading: finite and not negative (a negative value is a no-data code). */
const reading = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * Complete calendar years a unit's CHIRPS MAP factor (or k_unit) needs inside
 * the MAP period (§2.4h, issue #500 decision 4, engine ≥ 1.85.0; 5 before):
 * with fewer it averages every complete year of the record, and warns.
 */
export const UNIT_MAP_MIN_YEARS = 10;

/**
 * The CHIRPS MAP factor's mean annual rain: the mean total of the complete
 * calendar years (every day a reading) of `s` inside `period`, or, with fewer
 * than UNIT_MAP_MIN_YEARS there, of every complete year of the record.
 * `scale` multiplies each day's reading first (k_unit's mean of CHIRPS × the
 * reference factor of its month). Null without a complete year.
 */
export function chirpsMeanAnnual(
	s: DailySeries,
	period: { start: string; end: string },
	scale?: (epochDay: number) => number
): { meanAnnualMm: number; years: number[]; inPeriod: boolean } | null {
	const d0 = toEpochDay(s.startDate);
	const totals = new Map<number, { days: number; mm: number }>();
	for (let i = 0; i < s.values.length; i++) {
		const v = s.values[i];
		if (!reading(v)) continue;
		const y = Number(fromEpochDay(d0 + i).slice(0, 4));
		const t = totals.get(y) ?? totals.set(y, { days: 0, mm: 0 }).get(y)!;
		t.days++;
		t.mm += scale ? v * scale(d0 + i) : v;
	}
	const daysIn = (y: number) => toEpochDay(`${y + 1}-01-01`) - toEpochDay(`${y}-01-01`);
	const complete = [...totals].filter(([y, t]) => t.days === daysIn(y)).sort(([a], [b]) => a - b);
	if (!complete.length) return null;
	const from = toEpochDay(period.start);
	const to = toEpochDay(period.end);
	const inside = complete.filter(([y]) => toEpochDay(`${y}-01-01`) >= from && toEpochDay(`${y}-12-31`) <= to);
	const use = inside.length >= UNIT_MAP_MIN_YEARS ? inside : complete;
	return { meanAnnualMm: use.reduce((a, [, t]) => a + t.mm, 0) / use.length, years: use.map(([y]) => y), inPeriod: use === inside };
}
