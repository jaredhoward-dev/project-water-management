// What one station API request asks for (issue #784): the instants its {start} and {end} name, how many days that
// is as the provider counts its limit per call, and so how many rain days a request may cover.
//
// A request reaches past its rain days: a time-written {start} and {end} an hour beyond each end
// (STATION_TIME_SLACK_MS), a running total's range an hour before that, and a date-written {end} the date of a
// sub-daily rain day's last morning. A provider that refuses any call longer than maxDaysPerRequest days would refuse
// a request of maxDaysPerRequest rain days and that slack, so stationDaysPerRequest gives each request one rain day
// fewer whenever the slack would take it over the limit. Kept apart from sources/station.ts so the save check
// (config.ts FeedInput) can read it without importing the fetch.
import { formatStationTime, STATION_DEFAULT_TIME_ZONE, stationRange } from '@water-management/engine/station-format';
import { toEpochDay } from '@water-management/engine/calendar';
import type { StationApiConfig } from './config.js';

export const STATION_DEFAULT_MAX_DAYS = 31;
export const STATION_DEFAULT_URL_TIME_FORMAT = 'YYYY-MM-DD';

/**
 * How far past the window's ends a {start} and {end} written as a time reach (stationRequestRange): {start} this much
 * before the window's first instant, {end} this much after its last.
 */
export const STATION_TIME_SLACK_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Whether a URL time format writes a time of day (iso, epoch_s, epoch_ms, or a pattern with HH), not a date alone. */
export const urlTimeFormatHasTime = (fmt: string) => /HH|iso|epoch/.test(fmt);

type RequestConfig = Pick<StationApiConfig, 'format' | 'urlTimeFormat'>;

/** One request's rain days, inclusive. */
export interface StationChunk {
	from: string;
	to: string;
}

/**
 * The instants one request's {start} and {end} name (each written in urlTimeFormat in the format's zone).
 *
 * A date pattern names the first and the last day themselves ({end}: the range's end is the next day's start,
 * exclusive). A time reaches STATION_TIME_SLACK_MS past both ends: an API that reads its start or end as exclusive
 * would drop the reading stamped exactly there (the first interval of a sub-daily feed stamped at its start, at
 * 08:00; a daily total stamped at local midnight; the last interval of one stamped at its end), and that day would
 * be written short with no gap, over a complete stored day on a re-read (or 0 mm under noReadingsMeans 'zero').
 * stationDays ignores readings outside the window's rain days, so the extra hours write no extra day; a running
 * total still rises from the reading before the window (stationRange already starts it an hour early).
 */
export function stationRequestRange(config: RequestConfig, chunk: StationChunk): { startMs: number; endMs: number; withTime: boolean } {
	const range = stationRange(config.format, chunk.from, chunk.to);
	const withTime = urlTimeFormatHasTime(config.urlTimeFormat ?? STATION_DEFAULT_URL_TIME_FORMAT);
	return withTime
		? { startMs: range.startMs - STATION_TIME_SLACK_MS, endMs: range.endMs + STATION_TIME_SLACK_MS, withTime }
		: { startMs: range.startMs, endMs: range.endMs - 1, withTime };
}

/**
 * How many days a request asks for, as a provider counts its limit per call: a time-written span's length in days
 * (26 hours is more than one), a date-written one's dates, both ends included (2026-03-01 to 2026-03-02 is two).
 */
export function stationRequestDays(config: RequestConfig, chunk: StationChunk): number {
	const r = stationRequestRange(config, chunk);
	if (r.withTime) return (r.endMs - r.startMs) / DAY_MS;
	const tz = config.format.timeZone ?? STATION_DEFAULT_TIME_ZONE;
	const date = (ms: number) => toEpochDay(formatStationTime(ms, 'YYYY-MM-DD', tz));
	return date(r.endMs) - date(r.startMs) + 1;
}

/** A plain day the request's slack is measured on (any day: a date-written span doesn't depend on it, and a time-written one always widens). */
const PROBE: StationChunk = { from: '2026-01-15', to: '2026-01-15' };

/** Whether a request asks for more than its rain days (a time-written URL, or a date-written sub-daily day that ends on the next date). */
export const stationRequestWidens = (config: RequestConfig) => stationRequestDays(config, PROBE) > 1;

/**
 * The rain days one request covers: maxDaysPerRequest, less one when the request reaches past its days (the slack is
 * at most a few hours, or one date, so one day fewer always fits, across a daylight-saving change too). Never less than
 * one: a limit of 1 day with a request that widens is refused when the feed is saved (stationRequestProblem).
 */
export function stationDaysPerRequest(config: RequestConfig & Pick<StationApiConfig, 'maxDaysPerRequest'>): number {
	const max = config.maxDaysPerRequest ?? STATION_DEFAULT_MAX_DAYS;
	return stationRequestWidens(config) ? Math.max(1, max - 1) : max;
}

/** Why a feed's requests can't keep to its own limit per call (checked when it is saved), or null. */
export function stationRequestProblem(config: RequestConfig & Pick<StationApiConfig, 'maxDaysPerRequest'>): string | null {
	if ((config.maxDaysPerRequest ?? STATION_DEFAULT_MAX_DAYS) > 1 || !stationRequestWidens(config)) return null;
	return urlTimeFormatHasTime(config.urlTimeFormat ?? STATION_DEFAULT_URL_TIME_FORMAT)
		? 'one request asks for a rain day and an hour either side, more than 1 day: allow 2 days per request, or write {start} and {end} as dates'
		: 'one request names a rain day’s first and last dates, 2 days: allow 2 days per request';
}
