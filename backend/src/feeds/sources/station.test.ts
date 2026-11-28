import { describe, expect, it } from 'vitest';
import { StationApiConfig } from '../config.js';
import { feedErrorMessage, FeedFormatError, FeedKeyError, FeedKeyRefusedError, FeedUnavailableError } from '../errors.js';
import type { StationHttp, StationRequest } from '../stationHttp.js';
import { fixtureStationHttp, STATION_FIXTURE_KEY, stationFixtureRain } from '../stationFixtures.js';
import { authorise, fetchStation, mergeReadings, scrubKey, STATION_KEY_PROBLEMS, stationChunks, stationLastDay, stationRequestUrl, type StationClient } from './station.js';
import { type StationFormat, stationDays } from '@water-management/engine/station-format';
import { stationDaysPerRequest, stationRequestProblem } from '../stationRequest.js';
import { fromEpochDay, toEpochDay } from '@water-management/engine/calendar';

// 2026-03-10 12:00 in Johannesburg (UTC+2).
const NOW = Date.parse('2026-03-10T10:00:00Z');
const SECRET = 'sk_live_0123456789abcdefXYZ';

const daily = (over: Record<string, unknown> = {}) =>
	StationApiConfig.parse({
		url: 'https://api.example.com/v1/rain?station={station}&from={start}&to={end}',
		station: 'ST 1:a',
		auth: { kind: 'none' },
		format: { format: 'json', records: 'data', time: 'date', value: 'mm', timeFormat: 'YYYY-MM-DD', resolution: 'daily' },
		...over
	});

/** A StationHttp that records each request and answers from `answer`. */
function recorder(answer: (req: StationRequest) => string | Error): { client: StationClient; seen: StationRequest[] } {
	const seen: StationRequest[] = [];
	const http: StationHttp = {
		async get(req) {
			seen.push(req);
			const a = answer(req);
			if (a instanceof Error) throw a;
			return { text: a, contentType: 'application/json' };
		}
	};
	return { client: { http, pacer: null }, seen };
}

/** A daily JSON answer for the URL's from..to (YYYY-MM-DD), `mm(day)` each day. */
const dailyAnswer = (mm: (day: string) => number | null) => (req: StationRequest) => {
	const u = new URL(req.url);
	const out: { date: string; mm: number | null }[] = [];
	for (let d = u.searchParams.get('from')!; d <= u.searchParams.get('to')!; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) out.push({ date: d, mm: mm(d) });
	return JSON.stringify({ data: out });
};

describe('stationChunks', () => {
	it('cuts a window into requests of at most maxDays days', () => {
		expect(stationChunks('2026-01-01', '2026-01-10', 4)).toEqual([
			{ from: '2026-01-01', to: '2026-01-04' },
			{ from: '2026-01-05', to: '2026-01-08' },
			{ from: '2026-01-09', to: '2026-01-10' }
		]);
		expect(stationChunks('2026-01-01', '2026-01-01', 31)).toEqual([{ from: '2026-01-01', to: '2026-01-01' }]);
	});
});

describe('stationRequestUrl', () => {
	it('fills each placeholder URL-encoded, {end} naming the last day for a date pattern', () => {
		const url = stationRequestUrl(daily(), { from: '2026-03-01', to: '2026-03-05' });
		expect(url).toBe('https://api.example.com/v1/rain?station=ST%201%3Aa&from=2026-03-01&to=2026-03-05');
	});

	it('writes epoch seconds for the instants covering sub-daily rain days (08:00 local to 08:00)', () => {
		const c = daily({
			urlTimeFormat: 'epoch_s',
			format: { format: 'csv', time: 'time', value: 'rain', timeFormat: 'iso', resolution: 'subdaily' }
		});
		const u = new URL(stationRequestUrl(c, { from: '2026-03-01', to: '2026-03-01' }));
		// An hour before the window's start and an hour past its end, so an API reading either as exclusive still sends
		// the reading stamped there.
		expect(Number(u.searchParams.get('from')) * 1000).toBe(Date.parse('2026-03-01T05:00:00Z'));
		expect(Number(u.searchParams.get('to')) * 1000).toBe(Date.parse('2026-03-02T07:00:00Z'));
	});

	it('widens {start} by an hour for every format that writes a time, never for a date alone', () => {
		const sub = { format: 'csv', time: 'time', value: 'rain', timeFormat: 'iso', resolution: 'subdaily' };
		const from = (over: Record<string, unknown>) => new URL(stationRequestUrl(daily(over), { from: '2026-03-01', to: '2026-03-02' })).searchParams.get('from');
		// Daily totals: local midnight less an hour, in the zone's wall clock.
		expect(from({ urlTimeFormat: 'iso' })).toBe('2026-02-28T23:00:00');
		expect(from({ urlTimeFormat: 'YYYY-MM-DD HH:mm' })).toBe('2026-02-28 23:00');
		expect(Number(from({ urlTimeFormat: 'epoch_ms' }))).toBe(Date.parse('2026-02-28T21:00:00Z'));
		expect(from({ urlTimeFormat: 'DD/MM/YYYY' })).toBe('01/03/2026');
		// A running total already starts an hour early for its first rise; the URL asks an hour before that.
		expect(from({ urlTimeFormat: 'iso', format: { ...sub, valueKind: 'cumulative' } })).toBe('2026-03-01T06:00:00');
		expect(from({ format: sub })).toBe('2026-03-01');
	});

	it('cannot be steered by a station ID: & and = stay inside the value', () => {
		const c = { ...daily(), station: 'a&key=x' };
		expect(new URL(stationRequestUrl(c, { from: '2026-03-01', to: '2026-03-01' })).searchParams.get('key')).toBeNull();
	});
});

describe('authorise', () => {
	const url = 'https://api.example.com/v1/rain?station=1';
	it('sends nothing for none, and refuses a needed key that is missing', () => {
		expect(authorise(daily(), url, null)).toEqual({ url, headers: {} });
		expect(() => authorise(daily({ auth: { kind: 'bearer' } }), url, null)).toThrow(FeedKeyError);
		expect(() => authorise(daily({ auth: { kind: 'bearer' } }), url, null)).toThrow(STATION_KEY_PROBLEMS.missing[0]);
	});
	it('bearer, a named header with its prefix, Basic, and extra headers', () => {
		expect(authorise(daily({ auth: { kind: 'bearer' } }), url, { secret: SECRET }).headers).toEqual({ authorization: `Bearer ${SECRET}` });
		expect(authorise(daily({ auth: { kind: 'header', name: 'X-Api-Key', prefix: 'Token ' }, headers: { Accept: 'application/json' } }), url, { secret: SECRET }).headers).toEqual({
			Accept: 'application/json',
			'X-Api-Key': `Token ${SECRET}`
		});
		const basic = authorise(daily({ auth: { kind: 'basic' } }), url, { secret: SECRET, user: 'me' });
		expect(basic.headers.authorization).toBe(`Basic ${Buffer.from(`me:${SECRET}`).toString('base64')}`);
		expect(() => authorise(daily({ auth: { kind: 'basic' } }), url, { secret: SECRET })).toThrow(STATION_KEY_PROBLEMS.noUser[0]);
	});
	it('appends a query key to the request URL, never to the config', () => {
		const c = daily({ auth: { kind: 'query', name: 'apikey' } });
		const r = authorise(c, url, { secret: 'a b&c' });
		expect(new URL(r.url).searchParams.get('apikey')).toBe('a b&c');
		expect(r.headers).toEqual({});
		expect(c.url).not.toContain('apikey');
	});
	it('sends the owner’s query byte for byte, the key appended after it', () => {
		const c = daily({ auth: { kind: 'query', name: 'apikey' } });
		const typed = 'https://api.example.com/v1/rain?q=a%20b&t=10:00&x=~y,z';
		expect(authorise(c, typed, { secret: 'k+y/=' }).url).toBe(`${typed}&apikey=k%2By%2F%3D`);
		expect(authorise(c, 'https://api.example.com/v1/rain', { secret: 'k' }).url).toBe('https://api.example.com/v1/rain?apikey=k');
		expect(authorise(c, 'https://api.example.com/v1/rain?', { secret: 'k' }).url).toBe('https://api.example.com/v1/rain?apikey=k');
	});
});

describe('stationLastDay', () => {
	const f = daily().format;
	it('is yesterday in the zone for daily totals', () => {
		expect(stationLastDay(f, NOW, '2026-03-10')).toBe('2026-03-09');
		// 23:30 UTC on the 9th is already the 10th in Johannesburg.
		expect(stationLastDay(f, Date.parse('2026-03-09T23:30:00Z'), '2026-03-09')).toBe('2026-03-09');
	});
	it('is the last rain day whose end (08:00 the next morning) has passed for sub-daily readings', () => {
		const sub = { ...f, resolution: 'subdaily' as const };
		expect(stationLastDay(sub, Date.parse('2026-03-10T05:59:00Z'), '2026-03-10')).toBe('2026-03-08');
		// A reading stamped at a rain day's end (08:00) measured the moment before it: the day has ended just after.
		expect(stationLastDay(sub, Date.parse('2026-03-10T06:00:00Z'), '2026-03-10')).toBe('2026-03-08');
		expect(stationLastDay(sub, Date.parse('2026-03-10T06:00:00.001Z'), '2026-03-10')).toBe('2026-03-09');
	});
	it('agrees with the days stationDays writes, across a daylight-saving change and at a rain day’s exact end', () => {
		// Europe/London: clocks go forward at 01:00 UTC on 29 March 2026 and back at 01:00 UTC on 25 October 2026. The
		// window's end was the local date of (now − 8 h), an hour off the wall clock's 08:00 on those mornings: it lagged a
		// day behind in spring and, in autumn, named a rain day that hadn't ended (08:00 GMT is 08:00 UTC on the 25th).
		const london = { ...f, resolution: 'subdaily' as const, timeZone: 'Europe/London' };
		const sa = { ...f, resolution: 'subdaily' as const };
		const cases: [StationFormat, string][] = [
			[london, '2026-03-29T07:30:00Z'],
			[london, '2026-10-25T07:30:00Z'],
			[london, '2026-10-25T08:30:00Z'],
			[sa, '2026-03-10T06:00:00Z'],
			[sa, '2026-03-10T06:00:00.001Z'],
			[{ ...london, creditDayTo: 'end' as const, stampMarks: 'start' as const }, '2026-10-25T07:30:00Z']
		];
		for (const [fmt, at] of cases) {
			const now = Date.parse(at);
			const days = stationDays({ readings: [], records: 0 }, fmt, '2026-01-01', '2026-12-31', now);
			const written = fromEpochDay(toEpochDay(days.startDate) + days.values.length - 1);
			expect(stationLastDay(fmt, now, '2026-12-31'), at).toBe(written);
		}
		expect(stationLastDay(london, Date.parse('2026-03-29T07:30:00Z'), '2026-12-31')).toBe('2026-03-28');
		expect(stationLastDay(london, Date.parse('2026-10-25T07:30:00Z'), '2026-12-31')).toBe('2026-10-23');
	});
	it('never passes the UTC day the ingest accepts', () => {
		const ahead = { ...f, resolution: 'subdaily' as const, creditDayTo: 'end' as const, timeZone: 'Pacific/Kiritimati' };
		expect(stationLastDay(ahead, Date.parse('2026-03-10T23:00:00Z'), '2026-03-10') <= '2026-03-10').toBe(true);
	});
});

describe('mergeReadings', () => {
	const f = daily().format;
	it('counts a reading two answers carry once, and fails when they disagree', () => {
		const a = { readings: [{ at: 1, value: 2 }, { at: 2, value: 3 }], records: 2 };
		expect(mergeReadings([a, { readings: [{ at: 2, value: 3 }, { at: 3, value: null }], records: 2 }], f)).toEqual({
			readings: [{ at: 1, value: 2 }, { at: 2, value: 3 }, { at: 3, value: null }],
			records: 4
		});
		expect(() => mergeReadings([a, { readings: [{ at: 2, value: 4 }], records: 1 }], f)).toThrow(/disagree/);
	});
});

describe('fetchStation', () => {
	it('asks one request per maxDaysPerRequest days and merges them into one run of days', async () => {
		const { client, seen } = recorder(dailyAnswer((d) => (d === '2026-03-03' ? null : Number(d.slice(-2)))));
		const r = await fetchStation(daily({ maxDaysPerRequest: 3 }), { start: '2026-03-01', end: '2026-03-08' }, null, client, NOW);
		expect(seen.map((s) => new URL(s.url).searchParams.get('from'))).toEqual(['2026-03-01', '2026-03-04', '2026-03-07']);
		expect(r.startDate).toBe('2026-03-01');
		expect(r.values).toEqual([1, 2, null, 4, 5, 6, 7, 8]);
		expect(r.meta).toMatchObject({ days: 8, daysWithData: 7, gaps: 1, requests: 3 });
		expect(JSON.stringify(r.meta)).not.toContain('example.com');
	});

	it('writes only days that have ended', async () => {
		const { client } = recorder(dailyAnswer(() => 1));
		const r = await fetchStation(daily(), { start: '2026-03-08', end: '2026-03-12' }, null, client, NOW);
		expect(r.values).toEqual([1, 1]);
	});

	it('answers no days when nothing has ended', async () => {
		const { client } = recorder(dailyAnswer(() => 1));
		expect(await fetchStation(daily(), { start: '2026-03-10', end: '2026-03-10' }, null, client, NOW)).toMatchObject({ startDate: null, values: [] });
	});

	it('refuses a window of more requests than one fetch makes', async () => {
		const { client } = recorder(dailyAnswer(() => 1));
		await expect(fetchStation(daily({ maxDaysPerRequest: 1 }), { start: '2026-01-01', end: '2026-03-01' }, null, client, NOW)).rejects.toThrow(/more than one fetch/);
	});

	it('words a format failure as the answer’s, and scrubs a key the answer echoed', async () => {
		const { client } = recorder(() => JSON.stringify({ data: [{ date: '2026-03-01', mm: `bad ${SECRET}` }] }));
		const err = await fetchStation(daily({ auth: { kind: 'bearer' } }), { start: '2026-03-01', end: '2026-03-01' }, { secret: SECRET }, client, NOW).catch((e) => e);
		expect(err).toBeInstanceOf(FeedFormatError);
		expect(err.message).toMatch(/^the station API’s answer: record 1: the value/);
		expect(feedErrorMessage(err)).not.toContain(SECRET);
		expect(feedErrorMessage(err)).not.toContain(SECRET.slice(0, 20));
	});

	it('blanks a cut-off piece of a 47-character key the answer echoed into a value or a CSV header', async () => {
		const key = 'pk_live_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t';
		expect(key).toHaveLength(47);
		const leaks = (msg: string) => [...Array(key.length - 7).keys()].some((i) => msg.includes(key.slice(i, i + 8)));
		// The parser quotes 40 characters of the value: the key's first 39, cut, which an exact match misses.
		const value = recorder(() => JSON.stringify({ data: [{ date: '2026-03-01', mm: key }] }));
		const e1 = await fetchStation(daily({ auth: { kind: 'bearer' } }), { start: '2026-03-01', end: '2026-03-01' }, { secret: key }, value.client, NOW).catch((e) => e);
		expect(e1).toBeInstanceOf(FeedFormatError);
		expect(e1.message).toMatch(/the value “…/);
		expect(leaks(feedErrorMessage(e1))).toBe(false);
		// The CSV header names quoted (120 characters) end in the middle of the key.
		const csv = daily({ auth: { kind: 'header', name: 'X-Key', prefix: '' }, format: { format: 'csv', time: 'time', value: 'rain', timeFormat: 'iso', resolution: 'daily' } });
		const header = recorder(() => `time,${'padding_column_'.repeat(6)},${key}\n2026-03-01,1,2\n`);
		const e2 = await fetchStation(csv, { start: '2026-03-01', end: '2026-03-01' }, { secret: key }, header.client, NOW).catch((e) => e);
		expect(e2.message).toMatch(/no “rain” column/);
		expect(leaks(feedErrorMessage(e2))).toBe(false);
		// A key shorter than 8 (one saved before keys had to be 8 characters): a cut piece as long as the key itself is blanked.
		expect(scrubKey('the value “ab12cd3” is not a number', { secret: 'ab12cd3' })).not.toContain('ab12cd3');
		expect(scrubKey('the value “xyz” is not a number', { secret: 'xyz' })).not.toContain('xyz');
		// A message with nothing of the key is left as it was.
		expect(scrubKey('the answer is not valid JSON', { secret: key })).toBe('the answer is not valid JSON');
	});

	it('passes the client’s refusals through, with no key or query in the stored message', async () => {
		for (const thrown of [new FeedKeyRefusedError(401), new FeedUnavailableError('the station API didn’t answer in time')]) {
			const { client } = recorder(() => thrown);
			const err = await fetchStation(daily({ auth: { kind: 'query', name: 'token' } }), { start: '2026-03-01', end: '2026-03-01' }, { secret: SECRET }, client, NOW).catch((e) => e);
			expect(err).toBe(thrown);
			expect(feedErrorMessage(err)).not.toContain(SECRET);
			expect(feedErrorMessage(err)).not.toContain('token=');
		}
	});

	it('paces requests to one host through the pacer', async () => {
		const hosts: string[] = [];
		const { client } = recorder(dailyAnswer(() => 0));
		client.pacer = { acquire: async (h) => (hosts.push(h), () => {}) };
		await fetchStation(daily({ maxDaysPerRequest: 2 }), { start: '2026-03-01', end: '2026-03-04' }, null, client, NOW);
		expect(hosts).toEqual(['api.example.com', 'api.example.com']);
	});
});

/**
 * An API that answers the readings strictly between {start} and {end} (epoch seconds): both ends exclusive, the way
 * some APIs read a range. `series` holds every reading it has.
 */
function exclusiveApi(series: { at: number; value: number }[]): { client: StationClient; seen: StationRequest[] } {
	return recorder((req) => {
		const u = new URL(req.url);
		const from = Number(u.searchParams.get('from')) * 1000;
		const to = Number(u.searchParams.get('to')) * 1000;
		const rows = series.filter((r) => r.at > from && r.at < to).map((r) => `${new Date(r.at).toISOString()},${r.value}`);
		return ['time,rain', ...rows].join('\n');
	});
}

/** Hourly readings from `fromIso` (inclusive) for `hours` hours, each `value(i)` (i from 0). */
const hourly = (fromIso: string, hours: number, value: (i: number) => number) =>
	Array.from({ length: hours }, (_, i) => ({ at: Date.parse(fromIso) + i * 3_600_000, value: value(i) }));

describe('fetchStation against an API that reads {start} as exclusive', () => {
	const sub = (format: Record<string, unknown>) =>
		daily({ urlTimeFormat: 'epoch_s', format: { format: 'csv', time: 'time', value: 'rain', timeFormat: 'iso', resolution: 'subdaily', ...format } });
	// Rain days 1–3 March (08:00 SAST = 06:00Z to 06:00Z), with a day either side.
	const window = { start: '2026-03-01', end: '2026-03-03' };

	it('still gets the first interval of the first day for amounts stamped at their start (08:00)', async () => {
		const { client } = exclusiveApi(hourly('2026-02-28T06:00:00Z', 5 * 24, () => 1));
		const r = await fetchStation(sub({ stampMarks: 'start' }), window, null, client, NOW);
		// Every rain day holds 24 hourly readings: the one stamped 08:00 on the 1st is not dropped, and the extra hour
		// asked for before the window (07:00, the 28th's rain day) is not written as a day.
		expect(r.startDate).toBe('2026-03-01');
		expect(r.values).toEqual([24, 24, 24]);
	});

	it('still gets the last interval of the last day for amounts stamped at their end (08:00 the next morning)', async () => {
		const { client } = exclusiveApi(hourly('2026-02-28T06:00:00Z', 5 * 24, () => 1));
		const r = await fetchStation(sub({}), window, null, client, NOW);
		expect(r.values).toEqual([24, 24, 24]);
	});

	it('a running total still has the reading an hour before the window to rise from', async () => {
		// A running total rising 1 mm an hour, stamped at the end of its hour.
		const { client } = exclusiveApi(hourly('2026-02-28T06:00:00Z', 5 * 24, (i) => i));
		const r = await fetchStation(sub({ valueKind: 'cumulative' }), window, null, client, NOW);
		expect(r.values).toEqual([24, 24, 24]);
	});

	it('daily totals stamped at local midnight keep the first day under noReadingsMeans zero', async () => {
		// Daily totals keyed by local midnight (22:00Z the day before), 5 mm each, 27 Feb – 4 Mar.
		const series = Array.from({ length: 6 }, (_, i) => ({ at: Date.parse('2026-02-26T22:00:00Z') + i * 86_400_000, value: 5 }));
		const { client } = exclusiveApi(series);
		const c = daily({ urlTimeFormat: 'epoch_s', format: { format: 'csv', time: 'time', value: 'rain', timeFormat: 'iso', resolution: 'daily', noReadingsMeans: 'zero' } });
		const r = await fetchStation(c, window, null, client, NOW);
		expect(r.values).toEqual([5, 5, 5]);
	});
});

/**
 * A station API that refuses any call longer than `limit` days, as such a provider counts them: a time-written span's
 * length (epoch seconds or milliseconds; a local iso or HH pattern by its wall clock), a date-written one's dates
 * with both ends included. It reads {start} and {end} as exclusive and answers `series`' readings between them.
 */
function strictApi(limit: number, urlTimeFormat: string, series: { at: number; value: number }[] = []): { client: StationClient; seen: StationRequest[]; spans: number[] } {
	const spans: number[] = [];
	const wall = (t: string) => {
		const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(t) ?? /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(t);
		if (!m) throw new Error(`unreadable time ${t}`);
		const [y, mo, d] = m[0].includes('/') ? [m[3], m[2], m[1]] : [m[1], m[2], m[3]];
		return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
	};
	const instant = (t: string) => (urlTimeFormat === 'epoch_s' ? Number(t) * 1000 : urlTimeFormat === 'epoch_ms' ? Number(t) : wall(t));
	const { client, seen } = recorder((req) => {
		const u = new URL(req.url);
		const from = instant(u.searchParams.get('from')!);
		const to = instant(u.searchParams.get('to')!);
		const days = /HH|iso|epoch/.test(urlTimeFormat) ? (to - from) / 86_400_000 : (to - from) / 86_400_000 + 1;
		spans.push(days);
		if (days > limit) return new FeedUnavailableError(`the station API refused a span of ${days} days`);
		const rows = series.filter((r) => r.at > from && r.at < to).map((r) => `${new Date(r.at).toISOString()},${r.value}`);
		return ['time,rain', ...rows].join('\n');
	});
	return { client, seen, spans };
}

describe('fetchStation against an API that refuses calls longer than maxDaysPerRequest', () => {
	const csv = (format: Record<string, unknown> = {}) => ({ format: 'csv', time: 'time', value: 'rain', timeFormat: 'iso', resolution: 'subdaily', ...format });
	const formats: Record<string, Record<string, unknown>> = {
		'sub-daily at 08:00': csv(),
		'sub-daily at midnight': csv({ dayStartHour: 0 }),
		'sub-daily credited to the end': csv({ creditDayTo: 'end' }),
		'a running total': csv({ valueKind: 'cumulative' }),
		'a running total at midnight': csv({ valueKind: 'cumulative', dayStartHour: 0 }),
		'daily totals': csv({ resolution: 'daily' }),
		'sub-daily in London (a daylight-saving change on 29 March)': csv({ timeZone: 'Europe/London' })
	};
	const urlFormats = ['epoch_s', 'epoch_ms', 'iso', 'YYYY-MM-DD HH:mm', 'YYYY-MM-DD', 'DD/MM/YYYY'];
	// 20 March – 8 April, across London's change, and ended by the clock.
	const later = Date.parse('2026-05-01T12:00:00Z');
	const window = { start: '2026-03-20', end: '2026-04-08' };

	for (const [name, format] of Object.entries(formats)) {
		for (const urlTimeFormat of urlFormats) {
			for (const limit of [2, 3, 7, 31]) {
				it(`${name}, {start} written ${urlTimeFormat}, ${limit} days a call: every request fits`, async () => {
					const { client, spans } = strictApi(limit, urlTimeFormat);
					const r = await fetchStation(daily({ urlTimeFormat, maxDaysPerRequest: limit, format }), window, null, client, later);
					expect(Math.max(...spans)).toBeLessThanOrEqual(limit);
					expect(r.meta.days).toBe(20);
				});
			}
		}
	}

	it('leaves no day between two requests: every rain day keeps its 24 hourly readings', async () => {
		const { client, seen, spans } = strictApi(3, 'epoch_s', hourly('2026-02-27T06:00:00Z', 14 * 24, () => 1));
		const c = daily({ urlTimeFormat: 'epoch_s', maxDaysPerRequest: 3, format: csv() });
		const r = await fetchStation(c, { start: '2026-03-01', end: '2026-03-10' }, null, client, Date.parse('2026-03-20T12:00:00Z'));
		// Two rain days a request (three and the hour either side would be 3 days and 2 hours), each starting where the last ended.
		expect(spans.every((d) => d === 2 + 2 / 24)).toBe(true);
		expect(seen.length).toBe(5);
		expect(r.values).toEqual(new Array(10).fill(24));
	});

	it('keeps the whole limit when the request names exactly its days (daily totals asked by date)', async () => {
		const { client, spans } = strictApi(3, 'YYYY-MM-DD');
		await fetchStation(daily({ maxDaysPerRequest: 3, format: csv({ resolution: 'daily' }) }), { start: '2026-03-01', end: '2026-03-09' }, null, client, NOW);
		expect(spans).toEqual([3, 3, 3]);
	});
});

describe('stationDaysPerRequest and stationRequestProblem', () => {
	const sub = { format: 'csv', time: 'time', value: 'rain', timeFormat: 'iso', resolution: 'subdaily' };
	it('gives a request one rain day fewer only when its slack would pass the limit', () => {
		expect(stationDaysPerRequest(daily({ maxDaysPerRequest: 10 }))).toBe(10);
		expect(stationDaysPerRequest(daily({ maxDaysPerRequest: 10, urlTimeFormat: 'iso' }))).toBe(9);
		expect(stationDaysPerRequest(daily({ maxDaysPerRequest: 10, format: sub }))).toBe(9);
		expect(stationDaysPerRequest(daily({ maxDaysPerRequest: 10, format: { ...sub, dayStartHour: 0 } }))).toBe(10);
		expect(stationDaysPerRequest(daily({ format: { ...sub, dayStartHour: 0, valueKind: 'cumulative' } }))).toBe(30);
		expect(stationDaysPerRequest(daily({ maxDaysPerRequest: 1, urlTimeFormat: 'epoch_s' }))).toBe(1);
	});

	it('refuses a limit of 1 day that no request can keep to', () => {
		expect(stationRequestProblem(daily({ maxDaysPerRequest: 1 }))).toBeNull();
		expect(stationRequestProblem(daily({ maxDaysPerRequest: 2, urlTimeFormat: 'epoch_s' }))).toBeNull();
		expect(stationRequestProblem(daily({ maxDaysPerRequest: 1, urlTimeFormat: 'epoch_s' }))).toMatch(/allow 2 days per request, or write \{start\} and \{end\} as dates/);
		expect(stationRequestProblem(daily({ maxDaysPerRequest: 1, format: sub }))).toMatch(/2 days: allow 2 days per request/);
	});
});

describe('fetchStation on the fixtures (station.example)', () => {
	const now = () => NOW;
	const fx: StationClient = { http: fixtureStationHttp(now), pacer: null };
	const base = { start: '2026-02-20', end: '2026-03-09' };

	it('reads the daily JSON endpoint', async () => {
		const c = daily({ url: 'https://station.example/v1/daily.json?station={station}&start={start}&end={end}', format: { format: 'json', records: 'data', time: 'date', value: 'rain_mm', timeFormat: 'YYYY-MM-DD', resolution: 'daily' } });
		const r = await fetchStation(c, base, null, fx, NOW);
		expect(r.startDate).toBe('2026-02-20');
		expect(r.values).toHaveLength(18);
		expect(r.values[0]).toBe(stationFixtureRain('2026-02-20'));
		expect(r.values.at(-1)).toBe(stationFixtureRain('2026-03-09'));
	});

	it('sums the 5-minute CSV endpoint into rain days that match the daily totals', async () => {
		const c = daily({
			url: 'https://station.example/v1/5min.csv?station={station}&from={start}&to={end}',
			urlTimeFormat: 'epoch_s',
			maxDaysPerRequest: 7,
			format: { format: 'csv', time: 'time', value: 'rain', timeFormat: 'iso', resolution: 'subdaily', dayStartHour: 0, timeZone: 'UTC' }
		});
		const r = await fetchStation(c, base, null, fx, NOW);
		expect(r.meta.requests).toBe(3);
		r.values.forEach((v, i) => {
			const day = new Date(Date.parse(`${base.start}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
			const want = stationFixtureRain(day);
			if (want === null) expect(v).toBeNull();
			else expect(v).toBeCloseTo(want, 1);
		});
	});

	it('takes the keyed endpoint only with the key, and maps a refusal to the key', async () => {
		const c = daily({ url: 'https://station.example/v1/keyed/daily.json?station={station}&start={start}&end={end}', auth: { kind: 'bearer' }, format: { format: 'json', records: 'data', time: 'date', value: 'rain_mm', timeFormat: 'YYYY-MM-DD', resolution: 'daily' } });
		expect((await fetchStation(c, base, { secret: STATION_FIXTURE_KEY }, fx, NOW)).values).toHaveLength(18);
		const err = await fetchStation(c, base, { secret: 'wrong-key-wrong-key' }, fx, NOW).catch((e) => e);
		expect(err).toBeInstanceOf(FeedKeyRefusedError);
		expect(feedErrorMessage(err)).not.toContain('wrong-key');
	});

	it('refuses a redirect to another site, naming the site but never the key', async () => {
		const c = daily({ url: 'https://station.example/v1/moved?station={station}', auth: { kind: 'query', name: 'api_key' } });
		const err = await fetchStation(c, base, { secret: STATION_FIXTURE_KEY }, fx, NOW).catch((e) => e);
		expect(err).toBeInstanceOf(FeedFormatError);
		expect(err.message).toContain('https://elsewhere.example');
		expect(feedErrorMessage(err)).not.toContain(STATION_FIXTURE_KEY);
	});

	it('says a web page is not the data', async () => {
		const err = await fetchStation(daily({ url: 'https://station.example/v1/page?s={station}' }), base, null, fx, NOW).catch((e) => e);
		expect(err.message).toMatch(/web page \(HTML\)/);
	});

	it('refuses any other host offline, saying FEED_SOURCE=live is needed', async () => {
		const err = await fetchStation(daily(), base, null, fx, NOW).catch((e) => e);
		expect(err).toBeInstanceOf(FeedUnavailableError);
		expect(err.message).toMatch(/FEED_SOURCE=live/);
	});
});
