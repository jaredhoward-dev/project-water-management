// The Data tab's CSV of the grouped series (issue #553 round 5): compact and
// full columns, the `#` lines on each area's station, and cells that stay
// harmless whatever a user typed. Synthetic names only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NetworkNode, SeriesMeta } from '@water-management/engine';
import { BOM, commentLine, datedCsv, groupedCsv, textCell, type ExportArea } from './groupedCsv';
import type { AreaRainLines, UnitChainLines } from './derivedRain';
import { groupSeries } from './groups';

// Rule 7: dates, so under a skewed TZ (UTC+14 would move a local-midnight date a day).
let tz: string | undefined;
beforeAll(() => {
	tz = process.env.TZ;
	process.env.TZ = 'Pacific/Kiritimati';
});
afterAll(() => {
	process.env.TZ = tz;
});

const ser = (id: string, kind: string, extra: Partial<SeriesMeta> = {}) => ({ id, kind, name: id, unit: kind.endsWith('_mm') ? 'mm' : 'm³/s', startDate: '2021-01-01', length: 3, siteNodeId: null, ...extra }) as SeriesMeta;
const NODES = [{ id: 'A', name: 'Unit A', kind: 'farm', areaKm2: 10, mapMm: 800 }] as unknown as NetworkNode[];
const LIST = [ser('Bergwater', 'rain_catchment_mm'), ser('chirps', 'rain_chirps_mm'), ser('chirpsA', 'rain_chirps_mm', { siteNodeId: 'A' }), ser('flow', 'flow_observed_m3s'), ser('evap', 'evap_apan_mm')];
const VALUES = Object.fromEntries(LIST.map((s, i) => [s.id, { startDate: '2021-01-01', values: [i, null, i + 0.5] }]));
const lines = (startDate: string): AreaRainLines =>
	({
		startDate,
		rainUsed: [1.5, 2, 0],
		source: ['station', 'chirps', 'none'],
		patchFrom: [null, null, null],
		stationRaw: [1, null, 0],
		stationScaled: [1.5, null, 0],
		chirpsRaw: [0.4, 1, 0],
		chirpsCorrected: [0.8, 2, 0],
		factors: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2],
		refused: null,
		notLevelled: null,
		levelled: null,
		correctAgainst: 'Bergwater',
		forcing: {} as never,
		warnings: []
	}) satisfies AreaRainLines;
const AREAS: ExportArea[] = [{ nodeId: 'A', name: 'Unit A', sentence: 'Bergwater × 1.5 (unit MAP 800.0 mm ÷ station MAP 533.3 mm); gaps from CHIRPS corrected against Bergwater.', lines: lines('2021-01-02') }];
const META = { engineVersion: '1.92.0', exportedOn: '2026-10-24' };
const rows = (csv: string) => csv.slice(BOM.length).trimEnd().split('\r\n');

describe('groupedCsv', () => {
	const groups = groupSeries(LIST, NODES, { unitRain: { mode: 'perUnit' } } as never);

	it('compact: the stations, each unit’s rain used and the flow records, over every column’s days', () => {
		const r = rows(groupedCsv('compact', groups, VALUES, AREAS, META));
		expect(r[0]).toBe('# Data tab export (compact); engine 1.92.0; exported 2026-10-24; derived columns are computed from the stored inputs and are not stored');
		expect(r[1]).toBe('# Unit A: Bergwater × 1.5 (unit MAP 800.0 mm ÷ station MAP 533.3 mm); gaps from CHIRPS corrected against Bergwater.');
		expect(r[2]).toBe('date,Bergwater (mm),Unit A: rain used (mm),flow (m³/s)');
		expect(r.slice(3)).toEqual(['2021-01-01,0,,3', '2021-01-02,,1.5,', '2021-01-03,0.5,2,3.5', '2021-01-04,,0,']);
	});

	it('full: every stored series group by group, a unit’s own under it, and its derived columns and the day’s source', () => {
		const r = rows(groupedCsv('full', groups, VALUES, AREAS, META));
		expect(r[2]).toBe('# Unit A: CHIRPS factors Jan to Dec 2 2 2 2 2 2 2 2 2 2 2 2 (fitted for this area: its CHIRPS against its correcting station adjusted to its MAP)');
		expect(r[3]).toBe(
			'date,Bergwater (mm),chirps (mm),chirpsA (mm),Unit A: station × ratio (mm),Unit A: CHIRPS corrected (mm),Unit A: rain used (mm),Unit A: rain used from,flow (m³/s),evap (mm)'
		);
		expect(r[5]).toBe('2021-01-02,,,,1.5,0.8,1.5,station,,');
		expect(r[6]).toBe('2021-01-03,0.5,1.5,2.5,,2,2,chirps,3.5,4.5');
		// A patch day names its station (issue #612).
		const patched: ExportArea = { ...AREAS[0]!, lines: { ...lines('2021-01-02'), source: ['station', 'patch', 'none'], patchFrom: [null, 'patch 1: Ridge', null] } };
		expect(rows(groupedCsv('full', groups, VALUES, [patched], META))[6]).toBe('2021-01-03,0.5,1.5,2.5,,2,2,patch 1: Ridge,3.5,4.5');
	});

	it('full: each patch station × its ratio follows the station’s, in the patching priority, and the `#` lines name the chain (issue #613 slice 3)', () => {
		const patched: ExportArea = {
			...AREAS[0]!,
			lines: {
				...lines('2021-01-02'),
				source: ['station', 'patch', 'patch'],
				patchFrom: [null, 'patch 1: Ridge', 'patch 3: Vlei'],
				patches: [
					{ place: 1, stationId: 'ridge', stationName: 'Ridge', ratio: 1.25, raw: [2, 4, null], scaled: [2.5, 5, null] },
					{ place: 3, stationId: 'vlei', stationName: 'Vlei', ratio: 0.8, raw: [1, null, 5], scaled: [0.8, null, 4] }
				]
			}
		};
		const r = rows(groupedCsv('full', groups, VALUES, [patched], META));
		expect(r[2]).toBe('# Unit A: station gaps patched from patch 1: Ridge × 1.25%2C then patch 3: Vlei × 0.8');
		const header = r.find((l) => l.startsWith('date,'))!;
		expect(header).toContain('Unit A: station × ratio (mm),Unit A: patch 1: Ridge × ratio (mm),Unit A: patch 3: Vlei × ratio (mm),Unit A: CHIRPS corrected (mm)');
		expect(r.find((l) => l.startsWith('2021-01-03,'))).toBe('2021-01-03,0.5,1.5,2.5,,5,,2,2,patch 1: Ridge,3.5,4.5');
		expect(r.find((l) => l.startsWith('2021-01-04,'))).toBe('2021-01-04,,,,0,,4,0,0,patch 3: Vlei,,');
		// Compact keeps the rain used alone; the patch stations are stored stations there already.
		expect(rows(groupedCsv('compact', groups, VALUES, [patched], META)).find((l) => l.startsWith('date,'))).toBe('date,Bergwater (mm),Unit A: rain used (mm),flow (m³/s)');
	});

	it('the average catchment rainfall leads the catchment group; an area without lines adds no columns', () => {
		const settings = { unitRain: { mode: 'perUnit' }, rainStations: { catchment: { stationId: 'Bergwater' } } } as never;
		const g = groupSeries(LIST, NODES, settings);
		const catchment: ExportArea = { nodeId: null, name: 'the catchment', sentence: 'Bergwater × 1.00 (…).', lines: { ...lines('2021-01-01'), chirpsCorrected: null } };
		const compact = rows(groupedCsv('compact', g, VALUES, [catchment, { ...AREAS[0]!, lines: null }], META));
		expect(compact.find((l) => l.startsWith('date,'))).toBe('date,Bergwater (mm),Average catchment rainfall: rain used (mm),flow (m³/s)');
		const full = rows(groupedCsv('full', g, VALUES, [catchment], META));
		expect(full.find((l) => l.startsWith('date,'))).toBe(
			'date,Bergwater (mm),Average catchment rainfall: station × ratio (mm),Average catchment rainfall: rain used (mm),Average catchment rainfall: rain used from,chirps (mm),chirpsA (mm),flow (m³/s),evap (mm)'
		);
	});

	it('a series whose values aren’t there is left out; an unnamed one goes by its kind', () => {
		const unnamed = { ...LIST[3]!, name: '' };
		const g = groupSeries([LIST[0]!, unnamed], NODES, null);
		const r = rows(groupedCsv('compact', g, { Bergwater: VALUES.Bergwater!, flow: VALUES.flow! }, [], META));
		expect(r.find((l) => l.startsWith('date,'))).toBe('date,Bergwater (mm),Flow — observed gauge (m³/s)');
		expect(rows(groupedCsv('compact', g, { flow: VALUES.flow! }, [], META)).find((l) => l.startsWith('date,'))).toBe('date,Flow — observed gauge (m³/s)');
	});

	it('says when an area’s lines couldn’t be computed, or its pairing is refused', () => {
		const refused = { ...lines('2021-01-01'), refused: 'fewer than 5 complete years', factors: null, chirpsCorrected: null };
		const r = rows(groupedCsv('compact', groups, VALUES, [{ ...AREAS[0]!, lines: refused }, { nodeId: null, name: 'the catchment', sentence: null, lines: null, error: 'no model input' }], META));
		expect(r[2]).toBe('# Unit A: CHIRPS gaps not corrected; the pairing is refused (fewer than 5 complete years)');
		expect(r[3]).toBe('# Average catchment rainfall: not computed (no model input)');
		const notLevelled = { ...refused, notLevelled: 'the station has no MAP to level its CHIRPS to' };
		expect(rows(groupedCsv('compact', groups, VALUES, [{ ...AREAS[0]!, lines: notLevelled }], META))[2]).toBe(
			"# Unit A: CHIRPS gaps not corrected; the pairing is refused (fewer than 5 complete years; can't be levelled to the MAP instead: the station has no MAP to level its CHIRPS to)"
		);
	});

	it('a pairing too short to fit says its CHIRPS is levelled to the MAP (engine ≥ 1.124.0), and Full lists no fitted factors for it', () => {
		const levelled = {
			...lines('2021-01-01'),
			factors: new Array(12).fill(1.25),
			levelled: { why: 'fewer than 5 complete years', levelMm: 800, chirpsMeanMm: 640, years: [2010, 2011, 2012], inPeriod: false, ownFactor: 1.25, factor: 1.25, clamped: false }
		};
		const r = rows(groupedCsv('full', groups, VALUES, [{ ...AREAS[0]!, lines: levelled }], META));
		expect(r[2]).toBe('# Unit A: CHIRPS gaps levelled to the MAP and not bias-corrected (fewer than 5 complete years): × 1.25 every month (800 ÷ 640 mm over 3 complete years)');
		expect(r.some((l) => l.includes('CHIRPS factors Jan to Dec'))).toBe(false);
	});
});

describe('groupedCsv: a unit without a station (issue #613 slice 2)', () => {
	const groups = groupSeries(LIST, NODES, { unitRain: { mode: 'perUnit' } } as never);
	const chain = {
		startDate: '2021-01-01',
		nodeId: 'A',
		rule: 'gaugeMap',
		recipe: { gaugeMapFactor: 1.6 } as never,
		mapMm: 800,
		gaugeMapMm: 500,
		rainUsed: [1.6, 0.8, 0],
		source: ['gaugeMap', 'unitChirps', 'none'],
		ownGauge: null,
		gaugeScaled: [1.6, null, null],
		chirpsRaw: [0.4, 1, null],
		chirpsLevelled: [0.32, 0.8, null],
		warnings: []
	} satisfies UnitChainLines;
	const areas: ExportArea[] = [{ nodeId: 'A', name: 'Unit A', sentence: null, lines: null, chain }];

	it('compact: its rain used; full: the links its rule reads, the rain used and the link of each day', () => {
		const c = rows(groupedCsv('compact', groups, VALUES, areas, META));
		expect(c[1]).toBe('# Unit A: no rainfall station; its rain follows rule gaugeMap of the per-unit chain (§2.4h)%2C MAP ratio 1.6');
		expect(c[2]).toBe('date,Bergwater (mm),Unit A: rain used (mm),flow (m³/s)');
		const f = rows(groupedCsv('full', groups, VALUES, areas, META));
		expect(f[2]).toBe(
			'date,Bergwater (mm),chirps (mm),chirpsA (mm),Unit A: catchment gauge × MAP ratio (mm),Unit A: CHIRPS levelled (mm),Unit A: rain used (mm),Unit A: rain used from,flow (m³/s),evap (mm)'
		);
		expect(f[4]).toBe('2021-01-02,,,,,0.8,0.8,unitChirps,,');
	});
});

describe('cells stay harmless', () => {
	it('a header that reads as a formula gets an apostrophe; commas and quotes are quoted', () => {
		expect(textCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
		expect(textCell('Kloof, upper')).toBe('"Kloof, upper"');
		expect(textCell('-1 gauge')).toBe("'-1 gauge");
		for (const lead of ['+', '@', '\t', '\r']) expect(textCell(`${lead}x`).replace(/^"/, '').startsWith("'")).toBe(true);
		// Whitespace then a formula sign, a line feed, a full-width sign (issue #902).
		for (const lead of [' =', '  +', '\t-', '\n', '＝']) expect(textCell(`${lead}x`).replace(/^"/, '').startsWith("'")).toBe(true);
		expect(textCell(' Kloof')).toBe(' Kloof');
	});
	it('a comment line stays one cell: its commas, quotes and line breaks are percent-encoded', () => {
		expect(commentLine('a,b "c"\nd')).toBe('# a%2Cb %22c%22%0Ad');
		// `%` too, so the line reads back whole; and the Unicode line breaks and C1 controls.
		const hostile = 'Dam 100% =cmd|x,"y"\u2028z\x7f\x9f';
		const line = commentLine(hostile);
		expect(line).not.toMatch(/[,"\u2028\x7f\x9f]/);
		expect(decodeURIComponent(line.slice(2))).toBe(hostile);
	});
	it("a formula after a ';' stays text in a cell and a comment line, for Excel's comma-decimal locales (issue #949)", () => {
		expect(textCell('a;=b')).toBe("a;'=b");
		expect(textCell(';@SUM(A1:A9)')).toBe(";'@SUM(A1:A9)");
		expect(textCell('Kloof; upper')).toBe('Kloof; upper');
		expect(commentLine('a;=b')).toBe('# a%3B=b');
		expect(commentLine('a; =b; plain')).toBe('# a%3B =b; plain');
		expect(commentLine('no station; its rain')).toBe('# no station; its rain');
		const hostile = 'Rain;@SUM(A1:A9)';
		const line = commentLine(hostile);
		expect(line).not.toContain(';');
		expect(decodeURIComponent(line.slice(2))).toBe(hostile);
		// In the CSV itself: a header and a text value.
		const csv = datedCsv([], [{ header: 'q;=9+9', startDate: '2020-01-01', values: [';@SUM(A1:A9)'] }]);
		expect(rows(csv)).toEqual(["date,q;'=9+9", "2020-01-01,;'@SUM(A1:A9)"]);
	});
	it('no columns gives the header row alone', () => {
		expect(rows(datedCsv([], []))).toEqual(['date']);
	});
});

describe('groupedCsv: a unit’s satellite rain (issue #1007)', () => {
	const groups = groupSeries(LIST, NODES, { unitRain: { mode: 'perUnit' } } as never);
	const satellite = { choice: 'chirpsThenImerg', ran: 'chirpsThenImerg', chirpsDays: 9000, imergDays: 120, imergFrom: '1998-01-01', imergTo: '2021-01-04', fillFactors: Array(12).fill(1.1) } as const;
	const sat: ExportArea = { ...AREAS[0]!, lines: { ...lines('2021-01-02'), satellite: { ...satellite, fillFactors: [...satellite.fillFactors] }, chirpsStored: [0.4, 1, 0], imerg: [0.5, null, 0.2] } };

	it('full: its IMERG as read after the station × ratio, the corrected column named after the chosen rain, and a `#` line saying what it reads', () => {
		const r = rows(groupedCsv('full', groups, VALUES, [sat], META));
		expect(r.find((l) => l.startsWith('date,'))).toBe(
			'date,Bergwater (mm),chirps (mm),chirpsA (mm),Unit A: station × ratio (mm),Unit A: IMERG as read (mm),"Unit A: CHIRPS, gaps from IMERG, corrected (mm)",Unit A: rain used (mm),Unit A: rain used from,flow (m³/s),evap (mm)'
		);
		expect(r.some((l) => /^# Unit A reads CHIRPS%2C gaps from IMERG in the place of its CHIRPS: 120 days of IMERG \(1998-01-01 to 2021-01-04\)%2C 9\s000 of CHIRPS; its IMERG days × 1\.1%2C/.test(l))).toBe(true);
		// Compact keeps the rain used alone.
		expect(rows(groupedCsv('compact', groups, VALUES, [sat], META)).find((l) => l.startsWith('date,'))).toBe('date,Bergwater (mm),Unit A: rain used (mm),flow (m³/s)');
	});

	it('a choice with no IMERG to read says the run reads its CHIRPS, and the columns stay CHIRPS’s', () => {
		const fell: ExportArea = { ...AREAS[0]!, lines: { ...lines('2021-01-02'), satellite: { ...satellite, ran: 'chirps', imergDays: 0, fillFactors: null } } };
		const r = rows(groupedCsv('full', groups, VALUES, [fell], META));
		expect(r.some((l) => /^# Unit A’s satellite rain is CHIRPS%2C gaps from IMERG%2C but the stored inputs hold no IMERG for it yet/.test(l))).toBe(true);
		expect(r.find((l) => l.startsWith('date,'))).toContain('Unit A: CHIRPS corrected (mm)');
	});
});
