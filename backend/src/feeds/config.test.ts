import { describe, expect, it } from 'vitest';
import { CHIRPS_V3_RNL, CHIRPS_V3_SAT } from '@water-management/engine';
import {
	bboxCellCount,
	boundaryMarkCurrent,
	bboxCells,
	BBOX_MAX_CELLS,
	BBOX_MAX_ROWS,
	CHIRPS_FIRST_DAY,
	credentialProblem,
	FEED_SOURCES,
	FeedInput,
	FeedPatch,
	FORECAST_DAYS,
	feedProvenance,
	feedSourceText,
	feedStaleAfterDays,
	gridCells,
	isAreaReplace,
	isForecastSource,
	sameArea,
	SOURCES,
	StationApiConfig,
	type StationApiConfig as StationApiConfigT,
	stationUrlProblem
} from './config.js';

const cells = [{ lat: -20.12, lon: 25.17 }];
const UNIT = { nodeId: '00000000-0000-4000-8000-000000000001', featureId: '00000000-0000-4000-8000-000000000002', updatedAt: '2026-10-01T08:00:00.000Z', areaKm2: 12.5 };

describe('FeedInput', () => {
	it('defaults the target to the source’s first kind, the name to "", daily, enabled; cell weight 1', () => {
		expect(FeedInput.parse({ source: 'chirps', config: { cells } })).toEqual({
			source: 'chirps',
			config: { cells: [{ lat: -20.12, lon: 25.17, weight: 1 }] },
			targetKind: 'rain_chirps_mm',
			targetName: '',
			schedule: 'daily',
			enabled: true,
			replaceSeries: false
		});
		expect(FeedInput.parse({ source: 'chirps_gefs', config: { cells } }).targetKind).toBe('rain_forecast_mm');
		expect(FeedInput.parse({ source: 'dws', config: { station: ' x0h000 ' } })).toMatchObject({ targetKind: 'flow_observed_m3s', config: { station: 'X0H000' } });
	});

	it('an ECMWF ENS forecast feed (issue #604 R4-C): grid cells or a box, writing the forecast series, no CHIRPS product', () => {
		expect(FEED_SOURCES).toEqual(['chirps', 'chirps_gefs', 'dws', 'ecmwf_ens', 'agera5_et0', 'station_api']);
		expect(FeedInput.parse({ source: 'ecmwf_ens', config: { cells } })).toMatchObject({ source: 'ecmwf_ens', targetKind: 'rain_forecast_mm', config: { cells: [{ ...cells[0], weight: 1 }] } });
		expect(FeedInput.safeParse({ source: 'ecmwf_ens', config: { bbox: { south: -20.2, west: 25.1, north: -20.1, east: 25.2 }, skipNoData: true } }).success).toBe(true);
		expect(FeedInput.safeParse({ source: 'ecmwf_ens', config: { cells, product: 'sat' } }).error?.issues[0]?.message).toBe('only a CHIRPS feed has a daily product');
		expect(FeedInput.safeParse({ source: 'ecmwf_ens', config: { cells }, targetKind: 'rain_chirps_mm' }).error?.issues[0]?.message).toBe('a ecmwf_ens feed writes one of rain_forecast_mm');
		expect(FeedInput.safeParse({ source: 'ecmwf_ens', config: { station: 'A2H012' } }).success).toBe(false);
		// A forecast: 15 days an issue, stale once its newest day is under 11 days ahead; no product version.
		expect([isForecastSource('ecmwf_ens'), isForecastSource('chirps_gefs'), isForecastSource('chirps'), isForecastSource('dws')]).toEqual([true, true, false, false]);
		expect(FORECAST_DAYS).toEqual({ chirps_gefs: 16, ecmwf_ens: 15 });
		expect(feedStaleAfterDays('ecmwf_ens', { cells: [{ ...cells[0]!, weight: 1 }] })).toBe(-11);
		expect(feedProvenance('ecmwf_ens', { cells: [{ ...cells[0]!, weight: 1 }] })).toBeNull();
		expect(feedSourceText('ecmwf_ens', { cells: [{ ...cells[0]!, weight: 1 }] })).toBe('ECMWF ENS rainfall forecast data feed');
		expect(SOURCES.ecmwf_ens.label).toBe('ECMWF ENS rainfall forecast');
	});

	it('an AgERA5 reference ET feed (issue #604 R5-E): grid cells or a box, writing the daily ET₀ series only, not a forecast', () => {
		expect(FeedInput.parse({ source: 'agera5_et0', config: { cells } })).toMatchObject({ source: 'agera5_et0', targetKind: 'evap_et0_mm' });
		expect(FeedInput.safeParse({ source: 'agera5_et0', config: { bbox: { south: -20.2, west: 25.1, north: -20.1, east: 25.2 } } }).success).toBe(true);
		expect(FeedInput.safeParse({ source: 'agera5_et0', config: { cells, product: 'sat' } }).error?.issues[0]?.message).toBe('only a CHIRPS feed has a daily product');
		expect(FeedInput.safeParse({ source: 'agera5_et0', config: { cells }, targetKind: 'evap_apan_mm' }).error?.issues[0]?.message).toBe('a agera5_et0 feed writes one of evap_et0_mm');
		expect(isForecastSource('agera5_et0')).toBe(false);
		expect(feedStaleAfterDays('agera5_et0', { cells: [{ ...cells[0]!, weight: 1 }] })).toBe(15);
		expect(feedProvenance('agera5_et0', { cells: [{ ...cells[0]!, weight: 1 }] })).toBeNull();
		expect(feedSourceText('agera5_et0', { cells: [{ ...cells[0]!, weight: 1 }] })).toBe('AgERA5 daily reference evapotranspiration data feed');
	});

	it('takes listed cells with the land unit’s polygon they came from (issue #482)', () => {
		const cells = [{ lat: -33.775, lon: 21.225, weight: 0.5 }];
		expect(FeedInput.parse({ source: 'chirps', config: { cells, unit: UNIT, product: 'rnl' } }).config).toEqual({ cells, unit: UNIT, product: 'rnl' });
	});

	it('takes up to 100 listed cells in up to 25 grid rows, and the catchment boundary they came from (issue #326)', () => {
		const many = Array.from({ length: 100 }, (_, i) => ({ lat: -20.025 - 0.05 * (i % 25), lon: 25.025 + 0.05 * Math.floor(i / 25) }));
		expect(FeedInput.safeParse({ source: 'chirps', config: { cells: many } }).success).toBe(true);
		const boundary = { featureId: '00000000-0000-4000-8000-000000000000', name: 'Sample catchment', updatedAt: '2026-10-01T08:00:00.000Z', areaKm2: 210.2 };
		expect(FeedInput.parse({ source: 'chirps', config: { cells, boundary } }).config).toEqual({ cells: [{ ...cells[0], weight: 1 }], boundary });
	});

	it('lets a source write only its own kinds', () => {
		expect(FeedInput.parse({ source: 'dws', config: { station: 'X0H000' }, targetKind: 'flow_reference_m3s' }).targetKind).toBe('flow_reference_m3s');
		const bad = FeedInput.safeParse({ source: 'dws', config: { station: 'X0H000' }, targetKind: 'rain_chirps_mm' });
		expect(bad.success).toBe(false);
		expect(bad.error!.issues[0]).toMatchObject({ path: ['targetKind'] });
		expect(FeedInput.safeParse({ source: 'chirps', config: { cells }, targetKind: 'flow_observed_m3s' }).success).toBe(false);
	});

	it.each([
		['no cells', { source: 'chirps', config: { cells: [] } }],
		['101 cells', { source: 'chirps', config: { cells: Array.from({ length: 101 }, () => cells[0]) } }],
		['cells in 26 grid rows', { source: 'chirps', config: { cells: Array.from({ length: 26 }, (_, i) => ({ lat: -20.025 - 0.05 * i, lon: 25.025 })) } }],
		['a boundary mark on a bounding box', { source: 'chirps', config: { bbox: { south: -20.2, west: 25.1, north: -20.1, east: 25.2 }, boundary: { featureId: '00000000-0000-4000-8000-000000000000', name: 'B', updatedAt: '2026-10-01T00:00:00.000Z', areaKm2: 1 } } }],
		['a unit mark on a bounding box', { source: 'chirps', config: { bbox: { south: -20.2, west: 25.1, north: -20.1, east: 25.2 }, unit: UNIT } }],
		['a unit mark beside a boundary mark', { source: 'chirps', config: { cells, unit: UNIT, boundary: { featureId: '00000000-0000-4000-8000-000000000000', name: 'B', updatedAt: '2026-10-01T00:00:00.000Z', areaKm2: 1 } } }],
		['a unit mark with an unknown key', { source: 'chirps', config: { cells, unit: { ...UNIT, name: 'Unit A' } } }],
		['a unit mark that is not a uuid', { source: 'chirps', config: { cells, unit: { ...UNIT, nodeId: 'unit-a' } } }],
		['a boundary mark with an unknown key', { source: 'chirps', config: { cells, boundary: { featureId: '00000000-0000-4000-8000-000000000000', name: 'B', updatedAt: '2026-10-01T00:00:00.000Z', areaKm2: 1, geometry: {} } } }],
		['a latitude beyond the grid', { source: 'chirps', config: { cells: [{ lat: 61, lon: 25 }] } }],
		['a negative weight', { source: 'chirps', config: { cells: [{ ...cells[0], weight: -1 }] } }],
		['a station on a grid source', { source: 'chirps', config: { station: 'X0H000' } }],
		['cells on DWS', { source: 'dws', config: { cells } }],
		['a malformed station', { source: 'dws', config: { station: 'X0H0001; DROP' } }],
		['an unknown config key', { source: 'dws', config: { station: 'X0H000', url: 'http://evil' } }],
		['an unknown source', { source: 'saws', config: {} }],
		['an unknown field', { source: 'dws', config: { station: 'X0H000' }, actingUserId: 'x' }],
		['a start date that isn’t one', { source: 'dws', config: { station: 'X0H000', startDate: '2021-02-30' } }],
		// Every day before CHIRPS begins is a 404: the first window would find
		// nothing, and with no newest day the next fetch would read it again, forever.
		['a CHIRPS start date before the record begins', { source: 'chirps', config: { cells, startDate: '1980-12-31' } }]
	])('refuses %s', (_, body) => {
		expect(FeedInput.safeParse(body).success).toBe(false);
	});

	it('takes a CHIRPS start date from the first day of the record', () => {
		expect(FeedInput.parse({ source: 'chirps', config: { cells, startDate: CHIRPS_FIRST_DAY, product: 'rnl' } }).config).toMatchObject({ startDate: '1981-01-01' });
		const r = FeedInput.safeParse({ source: 'chirps', config: { cells, startDate: '1970-01-01', product: 'rnl' } });
		expect(r.error!.issues[0]).toMatchObject({ path: ['config', 'startDate'], message: 'CHIRPS begins on 1 Jan 1981' });
	});

	// Issue #40 part c: v3's sat product starts in 1998. An earlier start is
	// the rnl product end to end, never rnl spliced onto sat.
	it('takes a CHIRPS sat start date from 1998 only, and points an earlier one at the rnl product', () => {
		expect(FeedInput.parse({ source: 'chirps', config: { cells, startDate: '1998-01-01' } }).config).toMatchObject({ startDate: '1998-01-01' });
		const r = FeedInput.safeParse({ source: 'chirps', config: { cells, startDate: '1997-12-31' } });
		expect(r.error!.issues[0]).toMatchObject({ path: ['config', 'startDate'], message: expect.stringMatching(/sat daily product begins on 1 Jan 1998; for earlier days use the rnl product for the whole record/) });
		expect(FeedInput.parse({ source: 'chirps', config: { cells, startDate: '1985-01-01', product: 'rnl' } }).config).toMatchObject({ product: 'rnl' });
	});

	it('gives a daily product to CHIRPS only, and says what each feed writes', () => {
		const r = FeedInput.safeParse({ source: 'chirps_gefs', config: { cells, product: 'rnl' } });
		expect(r.error!.issues[0]).toMatchObject({ path: ['config', 'product'] });
		expect(FeedInput.safeParse({ source: 'chirps', config: { cells, product: 'imerg' } }).success).toBe(false);
		expect(feedProvenance('chirps', { cells: [] })).toEqual(CHIRPS_V3_SAT);
		expect(feedProvenance('chirps', { cells: [], product: 'rnl' })).toEqual(CHIRPS_V3_RNL);
		expect(feedProvenance('chirps_gefs', { cells: [] })).toBeNull();
		expect(feedProvenance('dws', { station: 'X0H000' })).toBeNull();
	});

	// Only river gauges (H codes) are requested correctly and write a river
	// flow: a reservoir's (R) daily table is its spillway discharge, and the
	// other letters (E, N, T…) are weather, rainfall or tidal stations.
	it.each(['X0R000', 'X0E000', 'X0N000', 'X0T000', 'X0L000'])('refuses the non-river-gauge station %s, saying why', (station) => {
		const r = FeedInput.safeParse({ source: 'dws', config: { station } });
		expect(r.success).toBe(false);
		expect(r.error!.issues[0]).toMatchObject({ path: ['config', 'station'], message: expect.stringMatching(/river gauge.*H code/) });
	});

	it('accepts a river gauge in any drainage region, upper-casing it', () => {
		expect(FeedInput.parse({ source: 'dws', config: { station: 'a2h012' } }).config).toMatchObject({ station: 'A2H012' });
	});

	it('points a config issue at config.<field>', () => {
		const r = FeedInput.safeParse({ source: 'dws', config: { station: 'nope' } });
		expect(r.error!.issues[0]!.path).toEqual(['config', 'station']);
	});

	it('every source has a unit and at least one kind', () => {
		for (const s of Object.values(SOURCES)) {
			expect(s.kinds.length).toBeGreaterThan(0);
			expect(s.unit).toMatch(/^(mm|m³\/s)$/);
		}
	});
});

describe('FeedPatch', () => {
	it('takes any subset, and nothing unknown', () => {
		expect(FeedPatch.parse({ enabled: false })).toEqual({ enabled: false });
		expect(FeedPatch.safeParse({ lastSuccessAt: '2026-01-01' }).success).toBe(false);
	});

	it('takes a key to save, null to clear it, and nothing else in it', () => {
		expect(FeedPatch.parse({ credential: { secret: 'k-12345678' } })).toEqual({ credential: { secret: 'k-12345678' } });
		expect(FeedPatch.parse({ credential: null })).toEqual({ credential: null });
		expect(FeedPatch.safeParse({ credential: { secret: '' } }).success).toBe(false);
		expect(FeedPatch.safeParse({ credential: { secret: 'k', sealed: 'x' } }).success).toBe(false);
	});
});

describe('a station API feed (issue #784)', () => {
	const format = { format: 'json', records: 'data', time: 't', value: 'rain', timeFormat: 'iso', resolution: 'daily' } as const;
	const base = { url: 'https://api.example.com/v1/stations/{station}/rain?from={start}&to={end}', station: 'ST-1', auth: { kind: 'bearer' }, format };
	const issue = (config: unknown) => StationApiConfig.safeParse(config).error?.issues[0]?.message;

	it('parses a URL template, auth and format, and writes the catchment rain series', () => {
		const input = FeedInput.parse({ source: 'station_api', config: base, credential: { secret: 'a-long-enough-secret-abcd' } });
		expect(input).toMatchObject({ source: 'station_api', targetKind: 'rain_catchment_mm', credential: { secret: 'a-long-enough-secret-abcd' } });
		expect(SOURCES.station_api.kinds).toEqual(['rain_catchment_mm']);
		expect(feedProvenance('station_api', input.config)).toBeNull();
		expect(feedSourceText('station_api', input.config)).toBe('Weather station API data feed, api.example.com, station ST-1');
		expect(feedStaleAfterDays('station_api', input.config)).toBe(3);
		// The key stays out of the config.
		expect(JSON.stringify(input.config)).not.toContain('a-long-enough-secret');
	});

	it('refuses, on save, a limit of 1 day that a request with an hour either side can’t keep to; a stored one still parses', () => {
		const one = { ...base, urlTimeFormat: 'epoch_s', maxDaysPerRequest: 1 };
		const r = FeedInput.safeParse({ source: 'station_api', config: one });
		expect(r.success).toBe(false);
		expect(r.error?.issues[0]).toMatchObject({ path: ['config', 'maxDaysPerRequest'], message: expect.stringMatching(/more than 1 day/) });
		expect(StationApiConfig.safeParse(one).success).toBe(true);
		expect(FeedInput.safeParse({ source: 'station_api', config: { ...base, maxDaysPerRequest: 1 } }).success).toBe(true);
		expect(FeedInput.safeParse({ source: 'station_api', config: { ...one, maxDaysPerRequest: 2 } }).success).toBe(true);
	});

	it('refuses a key in the URL, pointing at the key field', () => {
		for (const k of ['api_key', 'apikey', 'token', 'access_token', 'Key', 'signature']) {
			expect(issue({ ...base, url: `https://api.example.com/rain?${k}=abc&from={start}` }), k).toMatch(new RegExp(`the URL carries a key \\(${k}=…\\).*key field`));
		}
		// It names the choice as the form shows it (StationApiFeedForm's How the key is sent).
		expect(issue({ ...base, url: 'https://api.example.com/rain?token=abc' })).toContain('choose “As a parameter in the URL” named token as how the key is sent');
		expect(stationUrlProblem('https://api.example.com/rain?station_name=x')).toBeNull();
		// Names that only contain a key word are refused too (security review): appid, x-api-key, api_token.
		for (const k of ['appid', 'x-api-key', 'api_token', 'client_secret', 'sessionid', 'pwd']) {
			expect(issue({ ...base, url: `https://api.example.com/rain?${k}=abc` }), k).toMatch(/the URL carries a key/);
		}
		for (const k of ['code', 'jwt', 'bearer', 'passcode', 'app_id', 'hmac', 'otp', 'pin', 'license', 'access']) {
			expect(issue({ ...base, url: `https://api.example.com/rain?${k}=abc` }), k).toMatch(/the URL carries a key/);
		}
		for (const k of ['units', 'format', 'stationId', 'start_date', 'cycle_type', 'mac', 'imei', 'limit', 'interval', 'station_code', 'tz', 'type']) {
			expect(stationUrlProblem(`https://api.example.com/rain?${k}=x`), k).toBeNull();
		}
	});
	it('finds an unknown placeholder as /\{[^}]*\}/g did, in one pass on a long run of { (CodeQL js/polynomial-redos)', () => {
		// Each { runs to the next }: the first one here holds the second's {.
		expect(stationUrlProblem('https://api.example.com/{a{station}/rain')).toBe('{a{station} is not a placeholder: use {station}, {start} and {end}');
		expect(stationUrlProblem('https://api.example.com/{station}/{x}?from={start}')).toMatch(/^\{x\} is not a placeholder/);
		expect(stationUrlProblem('https://api.example.com/{station}}/{end')).toBeNull();
		// The regex scanned each { to the end: 100 000 of them took ~10 s, past vitest's 5 s timeout.
		const run = '{'.repeat(100_000);
		expect(stationUrlProblem(`https://api.example.com/${run}`)).toBeNull();
		expect(stationUrlProblem(`https://api.example.com/${run}}`)).toMatch(/^\{+\} is not a placeholder/);
	});

	it('refuses a placeholder in the site, so an edit of the station can’t move the key to another host', () => {
		for (const url of ['https://rain.{station}/v1?from={start}', 'https://{station}.example.com/rain', 'https://api.example.com{station}/x', 'https://x-{start}.example.com/']) {
			expect(issue({ ...base, url }), url).toMatch(/site \(its host\) must be written out/);
		}
		expect(issue({ ...base, url: 'https://api.example.com/{station}/rain?from={start}&to={end}' })).toBeUndefined();
	});
	it('refuses a placeholder in the site however the URL spells its authority (backslashes, missing or extra slashes, tabs)', () => {
		// The URL parser reads each of these with {station} as the host, so the station ID (dots allowed) chose the site:
		// https:\\{station}/rain with station "attacker.example" asked https://attacker.example/rain under the same binding.
		for (const url of ['https:\\\\{station}/rain', 'https:{station}/rain', 'https:/{station}/rain', 'https:///{station}/rain', 'https:/\t/{station}/rain', 'HTTPS:\\{station}.example.com/rain', 'https:\\\\{station}%2ecom/rain', 'https:api.example.com:{start}/rain']) {
			expect(issue({ ...base, url }), JSON.stringify(url)).toMatch(/site \(its host\) must be written out/);
		}
		// Those spellings with a written-out host are still the host the owner typed, and stay allowed.
		expect(issue({ ...base, url: 'https:\\\\api.example.com/{station}/rain' })).toBeUndefined();
	});

	it('refuses a host the app’s own feeds and ingest read', () => {
		for (const host of ['data.chc.ucsb.edu', 'chc.ucsb.edu', 'www.dws.gov.za', 'power.larc.nasa.gov', 'urs.earthdata.nasa.gov', 'storage.googleapis.com', 'foo.storage.googleapis.com', 's3.af-south-1.amazonaws.com', 'nex-gddp-cmip6.s3.us-west-2.amazonaws.com', 'DATA.CHC.UCSB.EDU.']) {
			expect(issue({ ...base, url: `https://${host}/rain` }), host).toMatch(/a data source the app itself reads/);
		}
	});

	it('starts no earlier than 2000-01-01', () => {
		expect(issue({ ...base, startDate: '1999-12-31' })).toMatch(/at the earliest/);
		expect(StationApiConfig.safeParse({ ...base, startDate: '2000-01-01' }).success).toBe(true);
	});

	it('takes only the known placeholders, and needs the station for {station}', () => {
		expect(issue({ ...base, url: 'https://api.example.com/{site}/rain' })).toBe('{site} is not a placeholder: use {station}, {start} and {end}');
		expect(StationApiConfig.safeParse({ ...base, station: undefined }).error?.issues[0]).toMatchObject({ path: ['station'] });
		expect(StationApiConfig.safeParse({ ...base, url: 'https://api.example.com/rain?from={start}&to={end}', station: undefined }).success).toBe(true);
		expect(issue({ ...base, url: 'https://api.example.com/rain#x' })).toMatch(/fragment/);
	});

	it('refuses plain http, another port, a user in the URL and private or local hosts', () => {
		expect(issue({ ...base, url: 'http://api.example.com/rain' })).toBe('the URL must start with https://');
		expect(issue({ ...base, url: 'https://api.example.com:8443/rain' })).toMatch(/standard HTTPS port/);
		expect(issue({ ...base, url: 'https://u:p@api.example.com/rain' })).toMatch(/user name and password in the key/);
		for (const host of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.1', '[::1]', '[fd00:ec2::254]', 'localhost', 'metadata.internal', 'printer.local', 'intranet']) {
			expect(issue({ ...base, url: `https://${host}/rain` }), host).toMatch(/private or reserved address|public internet name/);
		}
		expect(issue({ ...base, url: 'https://8.8.8.8/rain' })).toBeUndefined();
	});

	it('header rules: no key-carrying or reserved extra header, no clash with the auth header', () => {
		expect(StationApiConfig.safeParse({ ...base, headers: { Accept: 'application/json' } }).success).toBe(true);
		expect(issue({ ...base, headers: { Authorization: 'Bearer x' } })).toMatch(/carries a key/);
		expect(issue({ ...base, headers: { 'X-Api-Key': 'x' } })).toMatch(/carries a key: choose “In a header” as how the key is sent/);
		for (const h of ['X-Auth-Token', 'Ocp-Apim-Subscription-Key', 'X-RapidAPI-Key', 'X-Session']) expect(issue({ ...base, headers: { [h]: 'x' } }), h).toMatch(/carries a key/);
		expect(issue({ ...base, headers: { Host: 'evil.example' } })).toMatch(/set by the app/);
		expect(issue({ ...base, headers: { Cookie: 'a=b' } })).toMatch(/set by the app/);
		expect(issue({ ...base, headers: { 'X-Ok': 'a\r\nX-Evil: 1' } })).toMatch(/can’t carry/);
		expect(issue({ ...base, auth: { kind: 'header', name: 'X-Station' }, headers: { 'x-station': 'v' } })).toBe('that header is also an extra header');
		expect(issue({ ...base, auth: { kind: 'query', name: 'from' } })).toMatch(/already has a from parameter/);
	});

	it('takes a key only for a station API feed whose auth sends one', () => {
		expect(credentialProblem('chirps', { cells: [{ ...cells[0]!, weight: 1 }] })).toBe('only a weather station API feed keeps a key');
		const none = StationApiConfig.parse({ ...base, auth: { kind: 'none' } }) as StationApiConfigT;
		expect(credentialProblem('station_api', none)).toMatch(/sends no key/);
		expect(credentialProblem('station_api', StationApiConfig.parse(base))).toBeNull();
		const refused = (body: unknown) => FeedInput.safeParse(body).error?.issues[0];
		expect(refused({ source: 'chirps', config: { cells }, credential: { secret: 'k-12345678' } })).toMatchObject({ path: ['credential'], message: 'only a weather station API feed keeps a key' });
		expect(refused({ source: 'station_api', config: { ...base, auth: { kind: 'none' } }, credential: { secret: 'k-12345678' } })).toMatchObject({ path: ['credential'] });
		// No key yet with an auth that sends one: allowed (the card says no key is saved).
		expect(FeedInput.safeParse({ source: 'station_api', config: base }).success).toBe(true);
	});
});

describe('bounding box → grid cells (bboxCells, gridCells)', () => {
	const cos = (lat: number) => Math.cos((lat * Math.PI) / 180);

	it('a box drawn on grid lines covers whole cells only: no sliver from float error at its edges', () => {
		// −20.1 / 0.05 is −402.00000000000006 in floating point; the edge must still be on the line.
		const cells = bboxCells({ south: -20.2, west: 25.1, north: -20.1, east: 25.2 });
		expect(cells.map((c) => [c.lat, c.lon])).toEqual([
			[-20.175, 25.125],
			[-20.175, 25.175],
			[-20.125, 25.125],
			[-20.125, 25.175]
		]);
		for (const c of cells) expect(c.weight).toBeCloseTo(cos(c.lat), 9);
		expect(bboxCellCount({ south: -20.3, west: 25, north: -20, east: 25.4 })).toEqual({ rows: 6, cells: 48 });
	});

	it('a box inside one cell is that cell (its centre, so the reader picks it)', () => {
		expect(bboxCells({ south: -20.14, west: 25.16, north: -20.11, east: 25.19 })).toEqual([{ lat: -20.125, lon: 25.175, weight: expect.any(Number) }]);
	});

	it('weights a partial cell by the share of it inside the box', () => {
		// Rows: −20.05…−20.10 whole, −20.10…−20.13 is 0.6 of its cell; columns: 25.12…25.15 is 0.6, 25.15…25.20 whole.
		const cells = bboxCells({ south: -20.13, west: 25.12, north: -20.05, east: 25.2 });
		const w = Object.fromEntries(cells.map((c) => [`${c.lat},${c.lon}`, c.weight]));
		expect(Object.keys(w)).toHaveLength(4);
		expect(w['-20.075,25.175']).toBeCloseTo(cos(-20.075), 8);
		expect(w['-20.075,25.125']).toBeCloseTo(0.6 * cos(-20.075), 8);
		expect(w['-20.125,25.175']).toBeCloseTo(0.6 * cos(-20.125), 8);
		expect(w['-20.125,25.125']).toBeCloseTo(0.36 * cos(-20.125), 8);
	});

	it('weights by area: a cell further from the equator counts for less (cos latitude)', () => {
		const [low, high] = [bboxCells({ south: 0, west: 10, north: 0.05, east: 10.05 })[0]!, bboxCells({ south: 59.95, west: 10, north: 60, east: 10.05 })[0]!];
		expect(low.weight).toBeCloseTo(cos(0.025), 9);
		expect(high.weight).toBeCloseTo(cos(59.975), 9);
		expect(high.weight / low.weight).toBeCloseTo(0.5, 3);
	});

	it('is the same for a box in the western and northern hemispheres (floor, not truncation)', () => {
		expect(bboxCells({ south: 10.01, west: -30.04, north: 10.04, east: -30.01 }).map((c) => [c.lat, c.lon])).toEqual([[10.025, -30.025]]);
	});

	it('gridCells passes a cells feed through unchanged', () => {
		const g = FeedInput.parse({ source: 'chirps', config: { cells } }).config as Parameters<typeof gridCells>[0];
		expect(gridCells(g)).toEqual([{ lat: -20.12, lon: 25.17, weight: 1 }]);
	});
});

describe('GridConfig with a bounding box', () => {
	const bbox = { south: -20.2, west: 25.1, north: -20.1, east: 25.2 };

	it('takes skipNoData with a box', () => {
		expect(FeedInput.parse({ source: 'chirps', config: { bbox, skipNoData: true } }).config).toEqual({ bbox, skipNoData: true });
		expect(FeedInput.safeParse({ source: 'chirps', config: { cells, skipNoData: true } }).error!.issues[0]).toMatchObject({ path: ['config', 'skipNoData'] });
	});

	it('takes a box for CHIRPS and CHIRPS-GEFS', () => {
		expect(FeedInput.parse({ source: 'chirps', config: { bbox } }).config).toEqual({ bbox });
		expect(FeedInput.parse({ source: 'chirps_gefs', config: { bbox } }).config).toEqual({ bbox });
	});

	it('takes the largest box: 100 cells, and 25 rows', () => {
		expect(FeedInput.safeParse({ source: 'chirps', config: { bbox: { south: -20.5, west: 25, north: -20, east: 25.5 } } }).success).toBe(true);
		expect(FeedInput.safeParse({ source: 'chirps', config: { bbox: { south: -21.25, west: 25, north: -20, east: 25.2 } } }).success).toBe(true);
		expect([BBOX_MAX_CELLS, BBOX_MAX_ROWS]).toEqual([100, 25]);
	});

	it.each([
		['both cells and a box', { cells, bbox }],
		['neither cells nor a box', {}],
		['a box of 110 cells (10 rows × 11)', { bbox: { south: -20.5, west: 25, north: -20.01, east: 25.51 } }],
		['a box of 26 rows', { bbox: { south: -21.3, west: 25, north: -20, east: 25.05 } }],
		['south above north', { bbox: { ...bbox, south: -20, north: -20.2 } }],
		['a zero-height box', { bbox: { ...bbox, north: -20.2 } }],
		['a box across 180°', { bbox: { south: -20.2, west: 179.9, north: -20.1, east: -179.9 } }],
		['a box beyond the grid', { bbox: { south: -60.1, west: 25, north: -59.9, east: 25.1 } }],
		['a box with an unknown key', { bbox: { ...bbox, crs: 'EPSG:4326' } }],
		['a box missing an edge', { bbox: { south: -20.2, west: 25.1, north: -20.1 } }],
		['skipNoData with listed cells (they stay strict)', { cells, skipNoData: true }],
		['skipNoData that isn’t a boolean', { bbox, skipNoData: 'yes' }],
		['skipNoData inside the box', { bbox: { ...bbox, skipNoData: true } }]
	])('refuses %s', (_, config) => {
		expect(FeedInput.safeParse({ source: 'chirps', config }).success).toBe(false);
	});

	it('says the limit, in degrees, for a box too big', () => {
		const r = FeedInput.safeParse({ source: 'chirps', config: { bbox: { south: -21, west: 25, north: -20, east: 26 } } });
		expect(r.error!.issues[0]).toMatchObject({
			path: ['config', 'bbox'],
			message: expect.stringMatching(/at most 100 of the 0\.05° grid cells in at most 25 rows \(about 0\.5° × 0\.5°.*this one covers 400 cells in 20 rows/)
		});
	});
});

describe('sameArea and the area confirmation (296_feed_area_replace)', () => {
	const box = { south: -20.2, west: 25.1, north: -20.1, east: 25.2 };
	it('compares the cells and weights, or the box and its sea rule; never the marks, product or dates', () => {
		const a = { cells: [{ lat: -20.12, lon: 25.17, weight: 1 }] };
		expect(sameArea(a, { ...a, product: 'rnl', startDate: '2001-01-01', staleAfterDays: 3 })).toBe(true);
		// The mean is the same over one cell whatever its weight, and over a cell listed twice.
		expect(sameArea(a, { cells: [{ lat: -20.12, lon: 25.17, weight: 2 }] })).toBe(true);
		expect(sameArea(a, { cells: [a.cells[0]!, a.cells[0]!] })).toBe(true);
		// Two cells: their shares of the weight matter.
		const two = { cells: [a.cells[0]!, { lat: -20.12, lon: 25.22, weight: 1 }] };
		expect(sameArea(two, { cells: [a.cells[0]!, { lat: -20.12, lon: 25.22, weight: 3 }] })).toBe(false);
		expect(sameArea(two, { cells: [{ ...a.cells[0]!, weight: 2 }, { lat: -20.12, lon: 25.22, weight: 2 }] })).toBe(true);
		expect(sameArea(a, { cells: [{ lat: -20.12, lon: 25.22, weight: 1 }] })).toBe(false);
		expect(sameArea({ bbox: box }, { bbox: box, skipNoData: false })).toBe(true);
		expect(sameArea({ bbox: box }, { bbox: box, skipNoData: true })).toBe(false);
		expect(sameArea({ bbox: box }, a)).toBe(false);
	});
	it('tells an area confirmation from a version one', () => {
		expect(isAreaReplace('area:CHIRPS sat/3.0')).toBe(true);
		expect(isAreaReplace('area:')).toBe(true);
		expect(isAreaReplace('CHIRPS/2.0')).toBe(false);
		expect(isAreaReplace('')).toBe(false);
		expect(isAreaReplace(null)).toBe(false);
	});
});

describe('boundaryMarkCurrent: does a feed still read the catchment boundary as it is (followups F7)', () => {
	const H1 = 'a'.repeat(32);
	const H2 = 'b'.repeat(32);
	const mark = { featureId: 'f1', updatedAt: '2026-10-01T08:00:00.000Z', geomHash: H1 };
	const now = { id: 'f1', updatedAt: '2026-10-01T08:00:00.000Z', geomHash: H1 };

	it('with the hash on both sides, the outline decides: a rename or a relink is not a change, a same-area reshape is', () => {
		expect(boundaryMarkCurrent(mark, now)).toBe(true);
		// Renamed or relinked since: updatedAt moved, the outline didn't.
		expect(boundaryMarkCurrent(mark, { ...now, updatedAt: '2026-10-05T09:00:00.000Z' })).toBe(true);
		// Reshaped (to the same area or not): another hash, whatever updatedAt says.
		expect(boundaryMarkCurrent(mark, { ...now, updatedAt: '2026-10-05T09:00:00.000Z', geomHash: H2 })).toBe(false);
		expect(boundaryMarkCurrent(mark, { ...now, geomHash: H2 })).toBe(false);
		// Another feature is never this boundary.
		expect(boundaryMarkCurrent(mark, { ...now, id: 'f2' })).toBe(false);
	});

	it('a mark from before the hash falls back to the version, as it always did', () => {
		const old = { featureId: 'f1', updatedAt: '2026-10-01T08:00:00.000Z' };
		expect(boundaryMarkCurrent(old, now)).toBe(true);
		// The same instant written another way is the same version.
		expect(boundaryMarkCurrent(old, { ...now, updatedAt: '2026-10-01T10:00:00+02:00' })).toBe(true);
		expect(boundaryMarkCurrent(old, { ...now, updatedAt: '2026-10-05T09:00:00.000Z' })).toBe(false);
		// A boundary with no hash (not a polygon) also falls back.
		expect(boundaryMarkCurrent(mark, { ...now, geomHash: null })).toBe(true);
		expect(boundaryMarkCurrent(mark, { ...now, updatedAt: '2026-10-05T09:00:00.000Z', geomHash: null })).toBe(false);
	});

	it('the mark takes the hash, and refuses one that isn’t 32 hex digits', () => {
		const cells = [{ lat: -33.675, lon: 21.225 }];
		const boundary = { featureId: '00000000-0000-4000-8000-000000000001', name: 'B', updatedAt: '2026-10-01T08:00:00.000Z', areaKm2: 1 };
		expect(FeedInput.safeParse({ source: 'chirps', config: { cells, boundary: { ...boundary, geomHash: H1 } }, targetKind: 'rain_chirps_mm' }).success).toBe(true);
		expect(FeedInput.safeParse({ source: 'chirps', config: { cells, boundary }, targetKind: 'rain_chirps_mm' }).success).toBe(true);
		expect(FeedInput.safeParse({ source: 'chirps', config: { cells, boundary: { ...boundary, geomHash: 'xyz' } }, targetKind: 'rain_chirps_mm' }).success).toBe(false);
	});
});
