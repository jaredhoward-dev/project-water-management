import { copernicusEra5lNotice, runRainCredits, assessSite, EQUITABLE_SHARE_FOOTNOTE, FARM_COLUMNS, OBSERVED_FLOW_COLUMNS, plausibilityChecks, type RainStationSummary, type RunSummary, type RunVerification, type StationAreaForcing, type UnitRainSummary, type UnitRainUnit, type WaterBalance, type WaterBalanceRow, wr2012FitStatsFromMonthly } from '@water-management/engine';
import { describe, expect, it } from 'vitest';
import { splitCsv } from '../allocations/parse.js';
import {
	allocationCapLines,
	chirpsFactorLines,
	curtailmentLines,
	demandObjectLines,
	riverTakeLines,
	droughtRestrictionLines,
	ewrAssuranceLines,
	otherUserLines,
	landCoverLines,
	groundwaterAnnualLines,
	ewrSiteLines,
	zeroRainLines,
	flowGapFillLines,
	forecastLines,
	et0CreditLines,
	gapRainLines,
	rainSourceCsvLines,
	accumulationLines,
	doubleMassLines,
	plausibilityLines,
	columnGuideLines,
	evidenceLines,
	nodeColumnHeader,
	seriesKeyOrder,
	engineAtLeast,
	summaryCsvLines,
	verificationLines,
	waterBalanceLines,
	wr2012Lines
} from './run-tables.js';

const meta = {
	projectName: 'Demo',
	runLabel: 'Baseline',
	engineVersion: '0.2.0',
	startDate: '2000-01-01',
	endDate: '2000-12-31',
	createdAt: '2026-01-01T00:00:00.000Z'
};

const summary: RunSummary = {
	farms: [
		{
			nodeId: 'n1',
			name: 'Farm, upper',
			avgCropRequirementM3Day: 90,
			avgDemandM3Day: 100,
			avgSuppliedM3Day: 80,
			avgDeficitM3Day: 20,
			fractionSupplied: 0.8,
			avgEwrShortfallM3Day: -5,
			daysEwrNotMet: 3
		}
	],
	catchment: { meanNaturalFlowM3Day: 1000, meanSimulatedOutflowM3Day: 900, ewrDaysNotMet: 4, ewrFractionDaysNotMet: 0.01 },
	calibration: { days: 300, nse: 0.5, pbias: -3, rmseM3s: 0.2, meanObservedM3s: 1, meanSimulatedM3s: 0.97 },
	warnings: ['flow shares sum to 0.99']
};

describe('series column order', () => {
	it('follows the engine order and puts unknown keys last, alphabetically', () => {
		const keys = ['zeta', 'ewr', 'outflow', 'demand', 'alpha', 'dam_storage', 'supplied'];
		expect(keys.sort(seriesKeyOrder('node'))).toEqual(['demand', 'supplied', 'dam_storage', 'outflow', 'ewr', 'alpha', 'zeta']);
		// Farm columns follow the FarmTemplate letters, intermediate columns in between.
		const farm = ['deficit', 'balance_residual', 'return_flow', 'outflow', 'interim_storage', 'upstream_to_dam', 'demand', 'crop_requirement', 'gross_demand'];
		expect(farm.sort(seriesKeyOrder('node'))).toEqual(['gross_demand', 'crop_requirement', 'demand', 'upstream_to_dam', 'interim_storage', 'return_flow', 'outflow', 'balance_residual', 'deficit']);
		const cat = ['rain_chirps_corrected', 'is_summer', 'rain_used', 'ewr', 'rain_chirps', 'rain_final', 'natural_flow'];
		// Final rainfall, then CHIRPS as uploaded and corrected, right after rain used.
		expect(cat.sort(seriesKeyOrder('catchment'))).toEqual(['natural_flow', 'ewr', 'rain_used', 'rain_final', 'rain_chirps', 'rain_chirps_corrected', 'is_summer']);
		// The quality flags (engine ≥ 1.48.0) after the observed records and their gap fill, before the EWR.
		const obs = ['ewr', 'observed_flow_quality', 'observed_flow_fill', 'observed_flow', 'simulated_outflow'];
		expect(obs.sort(seriesKeyOrder('catchment'))).toEqual(['simulated_outflow', 'observed_flow', 'observed_flow_fill', 'observed_flow_quality', 'ewr']);
		// At a calibration site (a gauge node), beside the gauge's records.
		expect(['observed_flow_quality', 'outflow', 'observed_flow'].sort(seriesKeyOrder('node'))).toEqual(['outflow', 'observed_flow', 'observed_flow_quality']);
	});
});

describe('summary sheet', () => {
	it('writes run details, farms, catchment, calibration and warnings as blocks', () => {
		const lines = [...summaryCsvLines(meta, summary)];
		expect(lines.slice(0, 2)).toEqual(['Project,Demo', 'Run,Baseline']);
		const farmHeader = lines.findIndex((l) => l.startsWith('Farm,'));
		expect(lines[farmHeader]).toContain('Average crop water requirement (m³/day),Average abstraction demand (m³/day)');
		expect(lines[farmHeader]).toContain('Demand supplied (%)');
		// The fixture is a run before engine 0.27.0: no flow share or EWR share, so those cells are empty.
		expect(lines[farmHeader]).toMatch(/^Farm,Flow share \(%\),EWR share \(%\),Average crop water requirement/);
		expect(lines[farmHeader + 1]).toBe('"Farm, upper",,,90,100,80,20,80,-5,3');
		expect(lines).toContain('Mean natural flow (m³/day),1000');
		expect(lines).toContain('NSE,0.5');
		expect(lines).toContain('Days EWR not met at the outflow gauge (%),1');
		expect(lines.at(-1)).toBe('flow shares sum to 0.99');
		// blocks are separated by empty records (run, self-checks, farms, catchment, curtailment,
		// EWR sites, Reserve compliance, water balance, assurance of supply, stress classes, water account,
		// CHIRPS factors, rain treated as missing, rain-source periods, multi-day accumulations,
		// double-mass check, plausibility checks, calibration, WR2012 check, column guide, warnings)
		expect(lines.filter((l) => l === '').length).toBe(20);
		expect(lines[farmHeader]).toContain('Average EWR charge (m³/day charged),Days charged for the EWR');
	});

	it('writes each farm’s EWR share beside its flow share (engine ≥ 1.94.0), an older run’s as its flow share, and the split when it isn’t the flow share', () => {
		const farm = summary.farms[0]!;
		const rowOf = (s: RunSummary) => {
			const lines = [...summaryCsvLines(meta, s)];
			return { lines, row: lines[lines.findIndex((l) => l.startsWith('Farm,')) + 1] };
		};
		// A run before 1.94.0: the flow share split the EWR.
		expect(rowOf({ ...summary, farms: [{ ...farm, flowShare: 0.25 }] }).row).toBe('"Farm, upper",25,25,90,100,80,20,80,-5,3');
		const mar = rowOf({
			...summary,
			farms: [{ ...farm, flowShare: 0.25, ewrShare: 0.4 }],
			ewrSplit: { method: 'naturalMar', applied: 'naturalMar', period: { start: '2000-10-01', end: '2005-09-30', waterYears: 5 } }
		});
		expect(mar.row).toBe('"Farm, upper",25,40,90,100,80,20,80,-5,3');
		expect(mar.lines).toContain('EWR split between units by,each unit’s natural MAR,2000-10-01 – 2005-09-30 (5 complete water years)');
		const frag = rowOf({ ...summary, farms: [{ ...farm, flowShare: 0.25, ewrShare: 0.25 }], ewrSplit: { method: 'naturalMar', applied: 'flowShare', why: 'catchmentRain' } });
		expect(frag.lines).toContain('EWR split between units by,the flow share,the flow share: GR4J ran once on the catchment rain');
		const none = rowOf({ ...summary, ewrSplit: { method: 'naturalMar', applied: 'flowShare', why: 'noRunoff' } });
		expect(none.lines).toContain('EWR split between units by,the flow share,the flow share: no unit made natural runoff');
		// A resumed run whose capture run split by the flow share keeps it: not "no unit made natural runoff".
		const resumed = rowOf({ ...summary, ewrSplit: { method: 'naturalMar', applied: 'flowShare', why: 'resumed' } });
		expect(resumed.lines).toContain('EWR split between units by,the flow share,the flow share: resumed from a snapshot of a run that split the EWR by the flow share');
		// A resumed run's natural MAR shares are the capture run's; one complete water year is singular.
		const pinned = rowOf({ ...summary, ewrSplit: { method: 'naturalMar', applied: 'naturalMar', period: { start: '2000-10-01', end: '2001-09-30', waterYears: 1 }, pinned: true } });
		expect(pinned.lines).toContain('EWR split between units by,each unit’s natural MAR,2000-10-01 – 2001-09-30 (1 complete water year; the capture run’s shares)');
		// The default of 1.94.0 – 1.104.x writes no line.
		expect(rowOf({ ...summary, ewrSplit: { method: 'flowShare', applied: 'flowShare' } }).lines.some((l) => l.startsWith('EWR split'))).toBe(false);
		// Engine ≥ 1.105.0 (issue #615): always the natural MAR, said under both methods; Fragmentation's share runs and the units on the catchment rain.
		const frag105 = rowOf({
			...summary,
			ewrSplit: { applied: 'naturalMar', period: { start: '2000-10-01', end: '2005-09-30', waterYears: 5 }, runoffFrom: 'shareRuns', catchmentRain: [{ nodeId: 'n', name: 'Farm, lower' }] }
		});
		expect(frag105.lines).toContain(
			'EWR split between units by,each unit’s natural MAR,"2000-10-01 – 2005-09-30 (5 complete water years); Fragmentation: GR4J also ran on each unit’s own rain, for the shares only; on the catchment rain (share by area): Farm, lower"'
		);
		const area = rowOf({ ...summary, ewrSplit: { applied: 'area', why: 'noRunoff', period: { start: '2000-10-01', end: '2001-09-30', waterYears: 1 }, runoffFrom: 'unitRain' } });
		expect(area.lines).toContain('EWR split between units by,each unit’s area,2000-10-01 – 2001-09-30 (1 complete water year); no unit made natural runoff');
		// Engine ≥ 1.105.0's other fallbacks (issue #616) record the period and say why.
		const p = { start: '2000-10-01', end: '2001-09-30', waterYears: 1 };
		expect(rowOf({ ...summary, ewrSplit: { applied: 'area', why: 'noLandUnit', period: p } }).lines).toContain(
			'EWR split between units by,each unit’s area,2000-10-01 – 2001-09-30 (1 complete water year); no unit has an area: every share is 0'
		);
		expect(rowOf({ ...summary, ewrSplit: { applied: 'area', why: 'noUnitRunoff', period: p } }).lines).toContain(
			'EWR split between units by,each unit’s area,2000-10-01 – 2001-09-30 (1 complete water year); the natural flow came without the units’ runoff: by area'
		);
		expect(rowOf({ ...summary, ewrSplit: { applied: 'area', why: 'resumed', period: p } }).lines).toContain(
			'EWR split between units by,each unit’s area,2000-10-01 – 2001-09-30 (1 complete water year); resumed from a snapshot that pinned no shares: by area'
		);
		const bare = rowOf({ ...summary, ewrSplit: { applied: 'flowShare', why: 'noLandUnit' } });
		expect(bare.lines).toContain('EWR split between units by,the flow share,the flow share: no unit has an area');
	});

	it('writes one Natural MAR share (%) column for a run from engine 1.105.0 (issue #616); an older run keeps its recorded two', () => {
		const farm = { ...summary.farms[0]!, flowShare: 0.25, ewrShare: 0.25 };
		const farmRows = (engineVersion: string) => {
			const lines = [...summaryCsvLines({ ...meta, engineVersion }, { ...summary, farms: [farm] })];
			const at = lines.findIndex((l) => l.startsWith('Farm,'));
			return [lines[at]!, lines[at + 1]!];
		};
		for (const v of ['1.105.0', '1.105.3', '1.106.0', '2.0.0']) {
			const [header, row] = farmRows(v);
			expect(header, v).toMatch(/^Farm,Natural MAR share \(%\),Average crop water requirement/);
			expect(header, v).not.toMatch(/Flow share|EWR share/);
			expect(row, v).toBe('"Farm, upper",25,90,100,80,20,80,-5,3');
		}
		// The positive control: 1.104.x and an unreadable version keep "Flow share (%)" / "EWR share (%)" as recorded.
		for (const v of ['1.104.9', '0.99.200', 'dev']) {
			const [header, row] = farmRows(v);
			expect(header, v).toMatch(/^Farm,Flow share \(%\),EWR share \(%\),Average crop water requirement/);
			expect(row, v).toBe('"Farm, upper",25,25,90,100,80,20,80,-5,3');
		}
	});

	it('engineAtLeast compares x.y.z versions number by number', () => {
		expect(engineAtLeast('1.105.0', [1, 105, 0])).toBe(true);
		expect(engineAtLeast('1.105.1', [1, 105, 0])).toBe(true);
		expect(engineAtLeast('1.104.99', [1, 105, 0])).toBe(false);
		expect(engineAtLeast('1.99.0', [1, 105, 0])).toBe(false);
		expect(engineAtLeast('2.0.0', [1, 105, 0])).toBe(true);
		expect(engineAtLeast('0.200.0', [1, 105, 0])).toBe(false);
		expect(engineAtLeast('', [1, 105, 0])).toBe(false);
	});

	it('writes the rainfall stations block (engine ≥ 1.91.0, issue #553) only when the run had it: each area, then each pairing', () => {
		expect([...summaryCsvLines(meta, summary)].some((l) => l.startsWith('Rain from rainfall stations'))).toBe(false);
		const area = (over: Partial<StationAreaForcing> = {}): StationAreaForcing => ({
			nodeId: 'u1',
			name: 'Upper unit',
			stationId: 's1',
			stationName: 'Hill station',
			areaMapMm: 860,
			areaMapSource: 'invented isohyet',
			stationMapMm: 745,
			stationMapSource: 'station record',
			ownRatio: 1.154,
			ratio: 1.154,
			clamped: false,
			scaleToMap: true,
			correctedBy: 's1',
			days: { station: 3000, chirps: 150, fallback: 0, none: 2 },
			setAside: { checks: 14, unreliable: 30 },
			...over
		});
		const stations: RainStationSummary = {
			pairings: [
				{ stationId: 's1', stationName: 'Hill station', chirpsAt: { cell: true }, refused: null, fitFrom: '1995-01-01', fitTo: '2020-12-31', commonYears: 26, days: 9400, pinned: false, months: Array.from({ length: 12 }, (_, i) => ({ month: i + 1, sharedDays: 300, gaugeMm: 1, chirpsMm: 1, ownFactor: 1 + i / 100, factor: 1 + i / 100, clamped: false, fitted: true, outsideBand: false })) },
				{ stationId: 's2', stationName: 'Short station', chirpsAt: { unitId: 'u2', unitName: 'Lower unit' }, refused: 'only 3 complete years in common (5 needed)', fitFrom: null, fitTo: null, commonYears: 3, days: 1000, pinned: false, months: [] }
			],
			catchment: area({ nodeId: null, name: 'Synthetic catchment', areaMapMm: 800, areaMapSource: null, ownRatio: 1.074, ratio: 1.074 }),
			units: [area(), area({ nodeId: 'u2', name: 'Lower unit', stationId: 's2', stationName: 'Short station', ownRatio: 5, ratio: 4, clamped: true, correctedBy: null, days: { station: 2000, chirps: 0, fallback: 80, none: 0 }, setAside: { checks: 0, unreliable: 0 } })],
			catchmentMapMm: 800,
			catchmentMapFromUnits: true
		};
		const s = structuredClone(summary);
		s.stations = stations;
		const lines = [...summaryCsvLines(meta, s)];
		const at = lines.indexOf('Rain from rainfall stations (docs/model.md §2.4i)');
		expect(at).toBeGreaterThan(0);
		expect(lines.slice(at + 1, at + 6)).toEqual([
			"Catchment MAP (mm),800,the units' area-weighted mean",
			'Area,Station,Area MAP (mm),Area MAP source,Station MAP (mm),Station MAP source,Scaled to MAP,Own ratio,Ratio applied,Clamped,CHIRPS corrected against,Days: station,Days: corrected CHIRPS,Days: fallback,Days: none,Set aside: checks,Set aside: unreliable,Days: patch stations,Gaps patched from',
			'Synthetic catchment (catchment),Hill station,800,,745,station record,yes,1.074,1.074,no,Hill station,3000,150,0,2,14,30,,',
			'Upper unit,Hill station,860,invented isohyet,745,station record,yes,1.154,1.154,no,Hill station,3000,150,0,2,14,30,,',
			'Lower unit,Short station,860,invented isohyet,745,station record,yes,5,4,yes,none (the next fallback),2000,0,80,0,0,0,,'
		]);
		expect(lines[at + 6]).toMatch(/^Station CHIRPS pairings/);
		expect(lines[at + 7]).toBe(
			'Station,CHIRPS at,Refused,Fit from,Fit to,Complete years (accumulations counted),Shared days,Pinned,Jan,Feb,Mar,Apr,May,Jun,Jul,Aug,Sep,Oct,Nov,Dec,Levelled to MAP instead (engine ≥ 1.124.0 when too short to fit; ≥ 1.125.0 when chosen; one factor every month)'
		);
		expect(lines[at + 8]).toBe("Hill station,the station's own CHIRPS cell,,1995-01-01,2020-12-31,26,9400,no,1,1.01,1.02,1.03,1.04,1.05,1.06,1.07,1.08,1.09,1.1,1.11,");
		expect(lines[at + 9]).toBe('Short station,the CHIRPS of Lower unit,only 3 complete years in common (5 needed),,,3,1000,no,,,,,,,,,,,,,');
		expect(lines[at + 10]).toBe('');
		// A pairing too short to fit, levelled to the MAP (engine ≥ 1.124.0): its one factor in every month, and why; one that can't be levelled says why not.
		const lv = structuredClone(s);
		lv.stations!.pairings[1] = {
			...lv.stations!.pairings[1]!,
			fitFrom: '2019-01-03',
			fitTo: '2021-12-30',
			refused: null,
			months: Array.from({ length: 12 }, (_, i) => ({ month: i + 1, sharedDays: 0, gaugeMm: 0, chirpsMm: 0, ownFactor: null, factor: 1.25, clamped: false, fitted: false, outsideBand: false })),
			levelled: { why: 'only 3 complete years in common', levelMm: 800, chirpsMeanMm: 640, years: [1991, 1992], inPeriod: true, ownFactor: 1.25, factor: 1.25, clamped: false }
		};
		const lvLines = [...summaryCsvLines(meta, lv)];
		expect(lvLines[at + 9]).toBe('Short station,the CHIRPS of Lower unit,,,,3,1000,no,1.25,1.25,1.25,1.25,1.25,1.25,1.25,1.25,1.25,1.25,1.25,1.25,yes: only 3 complete years in common; 800 ÷ 640 mm');
		const nl = structuredClone(s);
		nl.stations!.pairings[1] = { ...nl.stations!.pairings[1]!, notLevelled: 'the station has no MAP to level its CHIRPS to' };
		expect([...summaryCsvLines(meta, nl)][at + 9]).toBe('Short station,the CHIRPS of Lower unit,only 3 complete years in common (5 needed),,,3,1000,no,,,,,,,,,,,,,no: the station has no MAP to level its CHIRPS to');
		// A run with a patching priority (engine ≥ 1.105.0, issue #612): its patch days and its chain; a per-area pairing names its area's CHIRPS.
		const p = structuredClone(s);
		p.stations!.units[0] = {
			...p.stations!.units[0]!,
			days: { ...p.stations!.units[0]!.days, patch: 40 },
			patches: [
				{ source: 'station', stationId: 's2', stationName: 'Short station', stationMapMm: 700, ownRatio: 1.2, ratio: 1.2, clamped: false, skipped: null, gapDays: 150, fills: 40, days: 40 },
				{ source: 'chirps', days: 110 }
			]
		};
		p.stations!.pairings[0] = { ...p.stations!.pairings[0]!, chirpsAt: { catchment: true }, areaId: null };
		const q = [...summaryCsvLines(meta, p)];
		expect(q[at + 4]).toBe('Upper unit,Hill station,860,invented isohyet,745,station record,yes,1.154,1.154,no,Hill station,3000,150,0,2,14,30,40,Short station x 1.2 (40 days); then CHIRPS (110 days)');
		expect(q[at + 8]).toMatch(/^Hill station,the catchment's CHIRPS,/);
	});

	it('writes the per-unit rain block (engine ≥ 1.78.0) only when the run had it', () => {
		expect([...summaryCsvLines(meta, summary)].some((l) => l.startsWith('Runoff from each unit'))).toBe(false);
		const s = structuredClone(summary);
		const unit = {
			areaKm2: 10,
			mapSource: 'invented isohyet',
			rainKey: 'rain_chirps_mm@u1',
			gaugeMapFactor: null,
			gaugeMapOwnFactor: null,
			gaugeMapClamped: false,
			gaugeMapOutsideBand: false,
			days: { unitGauge: 0, gaugeMap: 0, unitChirps: 360, catchment: 6, forecast: 0, none: 0 },
			rainMm: 700,
			petMm: 1500,
			aetMm: 600,
			flowMm: 70,
			exchangeMm: 0,
			storageStartMm: 200,
			storageEndMm: 230,
			runoffM3: 700_000,
			runoffCoefficient: 0.1
		};
		s.unitRain = {
			mode: 'perUnit',
			gaugeMapMm: null,
			gaugeMapSource: null,
			mapPeriod: { start: '1991-01-01', end: '2020-12-31' },
			units: [
				{ ...unit, nodeId: 'u1', name: 'Upper unit', mapMm: 800, rule: 'unitChirps', factor: 1.6, factorSource: 'chirpsMap', chirps: { source: 'map', factor: 1.6, ownFactor: 1.6, clamped: false, outsideBand: false, meanAnnualMm: 500, years: [1991, 2020], inPeriod: true } },
				{ ...unit, nodeId: 'u2', name: 'Lower unit', mapMm: null, mapSource: null, rule: 'catchment', rainKey: null, factor: null, factorSource: 'catchment', chirps: null }
			]
		};
		const lines = [...summaryCsvLines(meta, s)];
		const at = lines.indexOf("Runoff from each unit's own rain (docs/model.md §2.4h)");
		expect(at).toBeGreaterThan(0);
		expect(lines[at + 1]).toBe('Gauge MAP (mm),,');
		expect(lines[at + 3]).toMatch(/^Unit,Area \(km²\),MAP \(mm\),MAP source,Rain from,Record,Factor,/);
		expect(lines[at + 4]).toBe("Upper unit,10,800,invented isohyet,the unit's own CHIRPS,rain_chirps_mm@u1,1.6,unit MAP ÷ its CHIRPS mean annual rain,no,no,500,1991–2020 (2),0,0,360,6,0,0,700,600,70,700000,0.1");
		expect(lines[at + 5]).toMatch(/^Lower unit,10,,,the catchment rain \(no rain of its own\),,,as the catchment forcing,no,no,/);
		// A unit on its rainfall station (engine ≥ 1.91.0, issue #553): its factor is the MAP ratio, held like rule 2's.
		s.unitRain.units.push({ ...unit, nodeId: 'u3', name: 'Station unit', mapMm: 860, rule: 'station', rainKey: 'rain_station_mm#s1', factor: 1.154, factorSource: 'gaugeMap', gaugeMapFactor: 1.154, gaugeMapOwnFactor: 1.154, gaugeMapClamped: true, chirps: null });
		expect([...summaryCsvLines(meta, s)].find((l) => l.startsWith('Station unit,'))).toMatch(/^Station unit,10,860,invented isohyet,its rainfall station × unit MAP ÷ station MAP,rain_station_mm#s1,1\.154,unit MAP ÷ station MAP,yes,no,/);
		expect(lines.filter((l) => l === '').length).toBe(21);
		// No "Parameters from" column on a run that applied no gauge location (as every run before engine 1.110.0).
		expect(lines[at + 3]).not.toContain('Parameters from');

		// Engine 1.110.0 (issue #659): each unit's parameter source, by its location's name.
		s.unitRain.units.pop();
		const p = (nodeId: string | null, kind: 'gauge' | 'outlet' | 'default', name: string, extra = {}) => ({ nodeId, name, kind, units: [], params: { x1: 1, x2: 0, x3: 1, x4: 1 }, fitted: true, ...extra });
		s.unitRain.units.push({ ...unit, nodeId: 'u3', name: 'Rest unit', mapMm: null, mapSource: null, rule: 'catchment', rainKey: null, factor: null, factorSource: 'catchment', chirps: null });
		s.unitRain.units.push({ ...unit, nodeId: 'u4', name: 'Default unit', mapMm: null, mapSource: null, rule: 'catchment', rainKey: null, factor: null, factorSource: 'catchment', chirps: null });
		s.unitRain.zones = [p('g1', 'gauge', 'Upper weir'), p(null, 'outlet', 'Outflow gauge', { headline: true }), p(null, 'default', 'Catchment parameters')];
		s.unitRain.paramSource = { u1: { from: 'g1', how: 'zone' }, u2: { from: 'g1', how: 'assigned' }, u3: { from: null, how: 'rest' }, u4: { from: null, how: 'default' } };
		const located = [...summaryCsvLines(meta, s)];
		expect(located[at + 3]).toMatch(/,Runoff coefficient,Parameters from$/);
		expect(located[at + 4]).toMatch(/,0\.1,Upper weir \(its own zone\)$/);
		expect(located[at + 5]).toMatch(/,Upper weir \(assigned\)$/);
		expect(located[at + 6]).toMatch(/,Outflow gauge \(no location downstream\)$/);
		expect(located[at + 7]).toMatch(/,Catchment parameters$/);
	});

	it('writes the reference gauge’s monthly factors after the units, where the fit read and why, and each unit’s k_unit on them (issue #500)', () => {
		const s = structuredClone(summary);
		const kUnit = { factor: 1.5, ownFactor: 1.5, clamped: false, outsideBand: false, meanAnnualMm: 600, years: [1991, 2020], inPeriod: true };
		const unit = {
			nodeId: 'u1',
			name: 'Upper unit',
			areaKm2: 10,
			mapMm: 900,
			mapSource: 'invented isohyet',
			rule: 'unitChirps' as const,
			rainKey: 'rain_chirps_mm@u1',
			factor: null,
			factorSource: 'chirpsReference' as const,
			gaugeMapFactor: null,
			gaugeMapOwnFactor: null,
			gaugeMapClamped: false,
			gaugeMapOutsideBand: false,
			chirps: { source: 'reference' as const, factors: Array(12).fill(2), kUnit } as NonNullable<UnitRainUnit['chirps']>,
			days: { unitGauge: 0, gaugeMap: 0, unitChirps: 366, catchment: 0, forecast: 0, none: 0 },
			rainMm: 700,
			petMm: 1500,
			aetMm: 600,
			flowMm: 70,
			exchangeMm: 0,
			storageStartMm: 200,
			storageEndMm: 230,
			runoffM3: 700_000,
			runoffCoefficient: 0.1
		};
		const month = (m: number) => ({ month: m, sharedDays: 120, gaugeMm: 400, chirpsMm: 200, ownFactor: 2, factor: 2, clamped: false, fitted: true, outsideBand: false });
		s.unitRain = {
			mode: 'perUnit',
			gaugeMapMm: null,
			gaugeMapSource: null,
			mapPeriod: { start: '1991-01-01', end: '2020-12-31' },
			units: [
				unit,
				// k_unit outside the warning band; then one without a complete year (factors only); then unusable CHIRPS on rule 2.
				{ ...unit, nodeId: 'u2', name: 'Wide unit', chirps: { source: 'reference', factors: Array(12).fill(2), kUnit: { ...kUnit, factor: 2.5, ownFactor: 2.5, outsideBand: true } } },
				{ ...unit, nodeId: 'u3', name: 'New unit', chirps: { source: 'reference', factors: Array(12).fill(2), kUnit: null } },
				{ ...unit, nodeId: 'u4', name: 'Dry unit', rule: 'gaugeMap', rainKey: 'rain_catchment_mm', factor: 1.2, factorSource: 'gaugeMap', chirps: { source: 'unusable', meanAnnualMm: 0, years: [2001, 2002, 2003] } }
			],
			reference: {
				gauge: 'rain_catchment_mm',
				unitId: 'u0',
				unitName: 'Gauge unit',
				mapMm: 600,
				cellKey: 'rain_chirps_cell_mm@u0',
				cellReason: 'referenceUnitCentre',
				gaugeChecked: true,
				pinned: false,
				months: [{ ...month(1), sharedDays: 60, ownFactor: null, factor: 1, fitted: false }, { ...month(2), ownFactor: 2.4, factor: 2.4, outsideBand: true }, ...Array.from({ length: 10 }, (_, i) => month(i + 3))]
			}
		};
		const lines = [...summaryCsvLines(meta, s)];
		const k = "the reference gauge's monthly factors × k_unit (unit MAP ÷ its mean annual CHIRPS × factors)";
		expect(lines.find((l) => l.startsWith('Upper unit,'))).toBe(`Upper unit,10,900,invented isohyet,the unit's own CHIRPS,rain_chirps_mm@u1,1.5,${k},no,no,600,1991–2020 (2),0,0,366,0,0,0,700,600,70,700000,0.1`);
		expect(lines.find((l) => l.startsWith('Wide unit,'))).toMatch(/,2\.5,the reference gauge's monthly factors × k_unit [^,]*,no,yes,600,/);
		expect(lines.find((l) => l.startsWith('New unit,'))).toBe(`New unit,10,900,invented isohyet,the unit's own CHIRPS,rain_chirps_mm@u1,,${k},no,no,,,0,0,366,0,0,0,700,600,70,700000,0.1`);
		expect(lines.find((l) => l.startsWith('Dry unit,'))).toMatch(/,1\.2,unit MAP ÷ gauge MAP,no,no,0,"2001–2003 \(3, unusable: skipped\)",/);
		const at = lines.indexOf('Reference gauge,rain_catchment_mm');
		expect(at).toBeGreaterThan(0);
		expect(lines.slice(at + 1, at + 8)).toEqual([
			'Reference unit,Gauge unit,MAP 600 mm',
			"Reference CHIRPS cell,rain_chirps_cell_mm@u0,,the cell under the reference unit's centre; rain gauges have no map location yet",
			'Fitted against,the checked gauge rain (§2.4c–§2.4e)',
			'Month,Shared days,Gauge (mm),CHIRPS (mm),Own factor,Factor applied,Clamped,Outside 0.5–2,Fitted',
			'Jan,60,400,200,,1,no,no,no (factor 1)',
			'Feb,120,400,200,2.4,2.4,no,yes,yes',
			'Mar,120,400,200,2,2,no,no,yes'
		]);
		delete s.unitRain.reference;
		expect([...summaryCsvLines(meta, s)].some((l) => l.startsWith('Reference gauge'))).toBe(false);
	});

	it('writes a run from engine 1.80–1.83 as it ran: the reference unit’s MAP ratio, no cell reason', () => {
		const s = structuredClone(summary);
		const legacy = { source: 'reference', factors: Array(12).fill(2), mapRatio: 1.5, mapOwnRatio: 5, mapClamped: true } as unknown as NonNullable<UnitRainUnit['chirps']>;
		s.unitRain = {
			mode: 'perUnit',
			gaugeMapMm: null,
			gaugeMapSource: null,
			mapPeriod: { start: '1991-01-01', end: '2020-12-31' },
			units: [
				{
					nodeId: 'u1',
					name: 'Old unit',
					areaKm2: 10,
					mapMm: 900,
					mapSource: null,
					rule: 'unitChirps',
					rainKey: 'rain_chirps_mm@u1',
					factor: null,
					factorSource: 'chirpsReference',
					gaugeMapFactor: null,
					gaugeMapOwnFactor: null,
					gaugeMapClamped: false,
					chirps: legacy,
					days: { unitGauge: 0, gaugeMap: 0, unitChirps: 366, catchment: 0, forecast: 0, none: 0 },
					rainMm: 700,
					petMm: 1500,
					aetMm: 600,
					flowMm: 70,
					exchangeMm: 0,
					storageStartMm: 200,
					storageEndMm: 230,
					runoffM3: 700_000,
					runoffCoefficient: 0.1
				} as UnitRainUnit
			],
			reference: { gauge: 'rain_catchment_mm', unitId: 'u0', unitName: 'Gauge unit', mapMm: 600, cellKey: 'c', pinned: true, months: [] } as unknown as NonNullable<UnitRainSummary['reference']>
		};
		const lines = [...summaryCsvLines(meta, s)];
		expect(lines.find((l) => l.startsWith('Old unit,'))).toMatch(/,rain_chirps_mm@u1,1\.5,the reference gauge's monthly factors × k_unit [^,]*,yes,no,,,/);
		expect(lines).toContain('Reference CHIRPS cell,c,"factors pinned, not fitted",');
		expect(lines.some((l) => l.startsWith('Fitted against'))).toBe(false);
	});

	it('writes fractions as percentages without binary noise', () => {
		const s = structuredClone(summary);
		s.farms[0]!.fractionSupplied = 0.07;
		s.catchment.ewrFractionDaysNotMet = 1 / 3;
		const lines = [...summaryCsvLines(meta, s)];
		expect(lines.find((l) => l.startsWith('"Farm, upper"'))).toBe('"Farm, upper",,,90,100,80,20,7,-5,3');
		expect(lines).toContain('Days EWR not met at the outflow gauge (%),33.3333333333');
	});

	it('writes the flow share (engine ≥ 0.27.0) as a percentage next to the farm name', () => {
		const s = structuredClone(summary);
		s.farms[0]!.flowShare = 0.07;
		const lines = [...summaryCsvLines(meta, s)];
		expect(lines.find((l) => l.startsWith('"Farm, upper"'))).toBe('"Farm, upper",7,7,90,100,80,20,80,-5,3');
		s.farms[0]!.flowShare = 0;
		expect([...summaryCsvLines(meta, s)].find((l) => l.startsWith('"Farm, upper"'))).toBe('"Farm, upper",0,0,90,100,80,20,80,-5,3');
	});

	it('keeps fields the engine adds later and says when calibration is missing', () => {
		const s = structuredClone(summary) as unknown as Record<string, any>;
		s.farms[0].targetM3Day = 70;
		s.farms[0].nested = { skip: true };
		s.calibration = null;
		s.catchment.kge = 0.4;
		s.warnings = [];
		const lines = [...summaryCsvLines(meta, s as unknown as RunSummary)];
		const header = lines.find((l) => l.startsWith('Farm,'))!;
		expect(header.endsWith(',targetM3Day')).toBe(true);
		expect(header).not.toContain('nested');
		expect(lines.find((l) => l.startsWith('"Farm, upper"'))!.endsWith(',3,70')).toBe(true);
		expect(lines).toContain('kge,0.4');
		expect(lines.some((l) => l.includes('calibration not computed'))).toBe(true);
		expect(lines).not.toContain('Warnings');
	});

	it('names the runoff model and gives each dam its capacity beside its storage figures (hydrologist review, #17)', () => {
		const s = structuredClone(summary);
		Object.assign(s.farms[0]!, { damEndM3: 400, damAgoM3: 500, damLowM3: 100, damLowDate: '2000-08-01', damDaysAtMin: 4 });
		const lines = [...summaryCsvLines({ ...meta, runoffModel: 'gr4j', damCapacityM3: { n1: 1000 } }, s)];
		expect(lines.slice(3, 5)).toEqual(['Engine version,0.2.0', 'Runoff model,gr4j']);
		const header = lines.find((l) => l.startsWith('Farm,'))!;
		expect(
			header.endsWith(
				',Days charged for the EWR,Dam capacity (m³),Dam storage on the last day (m³),Dam storage 30 days before the last day (m³),' +
					'Lowest dam storage in the last 365 days (m³),Date of the lowest dam storage,Days at or below the minimum operating level in the last 365 days'
			)
		).toBe(true);
		expect(lines.find((l) => l.startsWith('"Farm, upper"'))!.endsWith(',3,1000,400,500,100,2000-08-01,4')).toBe(true);
		// Without capacities (an older caller), no column rather than an empty one.
		expect([...summaryCsvLines(meta, summary)].find((l) => l.startsWith('Farm,'))).not.toContain('Dam capacity');
	});

	it("adds the capacity on the last day beside a dam whose capacity changes over the run (issue #67), and nothing when none does", () => {
		const s = structuredClone(summary);
		// Surveyed after the run with a sediment rate: the dam held more than its entered 1000 m³ on the last day.
		Object.assign(s.farms[0]!, { damEndM3: 1050, damAgoM3: 900, damLowM3: 100, damLowDate: '2000-08-01', damDaysAtMin: 0 });
		const lines = [...summaryCsvLines({ ...meta, damCapacityM3: { n1: 1000 }, damCapacityEndM3: { n1: 1100 } }, s)];
		const header = lines.find((l) => l.startsWith('Farm,'))!;
		expect(header).toContain(',Dam capacity (m³),Dam capacity on the last day (m³),Dam storage on the last day (m³),');
		expect(lines.find((l) => l.startsWith('"Farm, upper"'))!).toContain(',1000,1100,1050,900,');
		// Positive control: an empty map (no dam changes) writes the sheet as before.
		const plain = [...summaryCsvLines({ ...meta, damCapacityM3: { n1: 1000 }, damCapacityEndM3: {} }, s)];
		expect(plain).toEqual([...summaryCsvLines({ ...meta, damCapacityM3: { n1: 1000 } }, s)]);
		expect(plain.find((l) => l.startsWith('Farm,'))).not.toContain('Dam capacity on the last day');
	});

	it('labels every calibration score with its unit and lists the exclusions and annual volumes (hydrologist review, #17)', () => {
		const s = structuredClone(summary);
		s.catchment.runoffCoefficient = 0.12;
		Object.assign(s.calibration!, {
			kge: 0.8,
			kgeR: 0.9,
			kgeAlpha: 1.05,
			kgeBeta: 0.95,
			r2: 0.81,
			logNse: 0.7,
			logEpsilonM3s: 0.01,
			volumeErrorPct: 3,
			windowStart: '2000-01-01',
			windowEnd: '2000-12-31',
			firstObservedDate: '2000-01-02',
			lastObservedDate: '2000-12-30',
			excludedDays: 10,
			exclusions: [{ start: '2000-03-01', end: '2000-03-10', reason: 'weir drowned' }],
			annualVolumes: [{ waterYear: 1999, days: 270, daysInWindow: 274, observedMm3: 2.5, simulatedMm3: 2.75, diffPct: 10 }]
		});
		const lines = [...summaryCsvLines(meta, s)];
		expect(lines).toContain('"Runoff coefficient (natural flow ÷ rain, as depths over the catchment)",0.12');
		for (const l of [
			'KGE (Kling–Gupta efficiency),0.8',
			'KGE r (correlation),0.9',
			'r²,0.81',
			'log-NSE ε (m³/s),0.01',
			'"Volume error (%, + = model too wet)",3',
			'Calibration window start,2000-01-01',
			'Observed days left out by the calibration exclusions,10'
		])
			expect(lines).toContain(l);
		// No score is left under its raw engine key.
		const cal = lines.indexOf('Calibration (outflow gauge vs observed)');
		const next = lines.indexOf('', cal);
		expect(lines.slice(cal, next).filter((l) => /^[a-z][A-Za-z0-9]*,/.test(l))).toEqual([]);
		const ex = lines.indexOf('Calibration exclusions (days not scored)');
		expect(lines.slice(ex + 1, ex + 3)).toEqual(['From,To,Reason', '2000-03-01,2000-03-10,weir drowned']);
		const av = lines.findIndex((l) => l.startsWith('"Annual volumes on the observed days'));
		expect(lines.slice(av + 1, av + 3)).toEqual([
			'Water year,Days observed,Days in the window,Observed (Mm³),Simulated (Mm³),Simulated − observed (%)',
			'1999/00,270,274,2.5,2.75,10'
		]);
	});

	it('writes the WR2012 five-statistic table (CR-28), and says why when there is none; never under a raw key', () => {
		const s = structuredClone(summary);
		const stats = wr2012FitStatsFromMonthly([
			{ waterYear: 2001, observed: Array(12).fill(1), simulated: Array(12).fill(1.1) },
			{ waterYear: 2002, observed: Array(12).fill(2), simulated: Array(12).fill(2.2) }
		]);
		s.calibration!.wr2012Fit = stats;
		const lines = [...summaryCsvLines(meta, s)];
		const at = lines.findIndex((l) => l.startsWith('"WR2012 statistics on monthly flows'));
		expect(at).toBeGreaterThan(lines.indexOf('Calibration (outflow gauge vs observed)'));
		expect(lines[at + 1]).toBe('Water years,2001/02 2002/03,Years in the log statistics,2');
		expect(lines[at + 2]).toMatch(/^Bands,"?indicative, to be confirmed/);
		const mar = lines[at + 4]!.split(',');
		expect(mar[0]).toBe('MAR (Mm³/a)');
		expect(Number(mar[1])).toBeCloseTo(18, 9);
		expect(Number(mar[2])).toBeCloseTo(19.8, 9);
		expect(Number(mar[3])).toBeCloseTo(10, 9);
		expect(mar.slice(4)).toEqual(['4', 'no']);
		expect(lines.some((l) => l.startsWith('wr2012Fit,'))).toBe(false);
		s.calibration!.wr2012Fit = null;
		const none = [...summaryCsvLines(meta, s)];
		const n = none.findIndex((l) => l.startsWith('"WR2012 statistics on monthly flows'));
		expect(none[n + 1]).toMatch(/^"?Not computed: no water year has all 12 months observed/);
		expect(none.some((l) => l.startsWith('wr2012Fit,'))).toBe(false);
	});

	it('writes the outlet EWR test, observed vs simulated, with the catchment (issue #4)', () => {
		const scores = { days: 100, bothBelow: 40, falseAlarm: 5, miss: 10, bothAbove: 45, hitRate: 0.8, falseAlarmRatio: 1 / 9, frequencyBias: 0.9, modelFractionBelow: 0.45, observedFractionBelow: 0.5 };
		const s = structuredClone(summary);
		s.catchment.ewrAgreement = { days: 100, excludedDays: 3, firstObservedDate: '2000-01-01', lastObservedDate: '2000-12-31', overall: scores, byMonth: [], byWaterYear: [{ ...scores, waterYear: 1999 }] };
		const lines = [...summaryCsvLines(meta, s)];
		const at = lines.findIndex((l) => l.startsWith('"Outlet EWR test'));
		expect(at).toBeGreaterThan(lines.indexOf('Catchment'));
		expect(lines[at + 2]).toMatch(/^Water year,Days counted,Both below the EWR,/);
		expect(lines[at + 3]).toBe('Whole record,100,40,5,10,45,80,11.1111111111,0.9,45,50');
		expect(lines[at + 4]!.startsWith('1999/00,100,')).toBe(true);
		// Engine ≥ 1.41.0: the same test at each gauge EWR site with a record of its own, after the outlet's.
		s.catchment.ewrAgreementSites = [{ nodeId: 'g1', name: 'Middle weir', flowKind: 'flow_logger_m3s', agreement: s.catchment.ewrAgreement! }];
		const withSite = [...summaryCsvLines(meta, s)];
		const site = withSite.findIndex((l) => l.startsWith('"EWR test at Middle weir'));
		expect(site).toBeGreaterThan(withSite.findIndex((l) => l.startsWith('"Outlet EWR test')));
		expect(withSite[site]).toContain('logger');
		expect(withSite[site + 3]).toBe('Whole record,100,40,5,10,45,80,11.1111111111,0.9,45,50');
	});

	it('names the headline location when the statistics were scored at a gauge (engine ≥ 1.41.0)', () => {
		const s = structuredClone(summary);
		s.calibration!.siteNodeId = 'g1';
		s.calibration!.siteName = 'Middle weir';
		const lines = [...summaryCsvLines(meta, s)];
		expect(lines).toContain('Scored at the gauge,Middle weir');
		expect(lines.some((l) => l.startsWith('siteName,'))).toBe(false);
	});

	it('writes every other ticked calibration location’s statistics after the headline’s (engine 1.110.0, issue #659)', () => {
		const s = structuredClone(summary);
		expect([...summaryCsvLines(meta, s)].some((l) => l.startsWith('Calibration at another location'))).toBe(false);
		s.calibrationZones = [
			{ ...s.calibration!, siteNodeId: 'g1', siteName: 'Middle weir', nse: 0.55 },
			{ ...s.calibration!, siteNodeId: 'o1', siteName: 'Outflow gauge', nse: 0.66 }
		];
		const lines = [...summaryCsvLines(meta, s)];
		const head = lines.indexOf('Calibration (outflow gauge vs observed)');
		const g = lines.indexOf('Calibration at another location: Middle weir');
		const o = lines.indexOf('Calibration at another location: Outflow gauge');
		expect(head).toBeGreaterThan(0);
		expect(g).toBeGreaterThan(head);
		expect(o).toBeGreaterThan(g);
		expect(lines.slice(g, o)).toContain('NSE,0.55');
		expect(lines.slice(g, o)).toContain('Scored at the gauge,Middle weir');
		expect(lines.slice(o)).toContain('NSE,0.66');
	});
});

describe('curtailment and EWR site blocks (Q17, engine 0.17.0)', () => {
	const farm = {
		nodeId: 'n1',
		name: 'Farm, upper',
		demandM3Day: 100,
		suppliedM3Day: 80,
		deficitM3Day: -20,
		fractionSupplied: 0.8,
		targetM3Day: 80,
		reduceGainM3Day: 0,
		reduceGainLs: 0,
		targetFraction: 0.8,
		ewrShortfallM3Day: -30,
		totalChangeM3Day: -30,
		totalChangeLs: -30 / 86.4,
		volumeLeftM3Day: 50,
		fractionOfDemandLeft: 0.5,
		ewrChargeIrrigationM3Day: -12,
		ewrChargeStorageM3Day: -18,
		ewrSupplyCutM3Day: -16,
		ewrSupplyCutLs: -16 / 86.4,
		ewrBindingSiteId: 'g1'
	};
	const c: NonNullable<RunSummary['curtailment']> = {
		reportStart: '2000-01-01',
		reportEnd: '2000-12-31',
		days: 366,
		equitableFraction: 0.8,
		farms: [farm],
		ewrAttribution: 'netImpactProRata',
		ewrSites: [
			{ nodeId: 'o', name: 'Outlet', isOutlet: true, farmCount: 1, daysNotMet: 10, shortfallM3Day: -40, chargedM3Day: -30, naturalM3Day: -10 },
			{ nodeId: 'g1', name: 'Weir', isOutlet: false, farmCount: 1, daysNotMet: 4, shortfallM3Day: -30, chargedM3Day: -30, naturalM3Day: 0 }
		],
		totals: { demandM3Day: 100, suppliedM3Day: 80, deficitM3Day: -20, targetM3Day: 80, reduceGainM3Day: 0, reduceGainLs: 0, ewrShortfallM3Day: -30, ewrChargeIrrigationM3Day: -12, ewrChargeStorageM3Day: -18, ewrSupplyCutM3Day: -16, totalChangeM3Day: -30, volumeLeftM3Day: 50 }
	};

	it('names the attribution rule and writes the charge split, supply cut and binding site unrounded', () => {
		const lines = [...curtailmentLines(c)];
		expect(lines[0]).toBe('Curtailment targets');
		expect(lines).toContain('EWR attribution,"net impact pro rata (Q17), sites: outlet + gauges (2)"');
		const header = lines.find((l) => l.startsWith('Farm,'))!.split(',');
		const row = lines.find((l) => l.startsWith('"Farm, upper"'))!.replace('"Farm, upper"', 'F').split(',');
		const at = (h: string) => row[header.indexOf(h)];
		// Issue #45: the charge and its parts are volumes charged, positive like the farm summary's; the cut stays a (negative) change.
		expect(at('EWR charge [R] (m³/day charged; workbook R × −1)')).toBe('30');
		expect(at('EWR charge met by irrigating less (m³/day charged)')).toBe('12');
		expect(at('EWR charge met by storing less / passing inflow (m³/day charged)')).toBe('18');
		expect(at('Supply cut for the EWR (m³/day)')).toBe('-16');
		expect(Number(at('Supply cut for the EWR (l/s)'))).toBeCloseTo(-16 / 86.4, 12);
		expect(at('EWR site setting the charge')).toBe('Weir');
		expect(lines.find((l) => l.startsWith('Total,'))!.split(',')).toHaveLength(header.length);
	});

	it('Q13: keeps demand left unrounded and adds demand_pct_note and the cut beyond the equitable share', () => {
		const rows = [
			{ ...farm, name: 'None', demandM3Day: 0, fractionOfDemandLeft: null, ewrCutBeyondShareM3Day: 0 },
			{ ...farm, name: 'Tiny', demandM3Day: 0.4, fractionOfDemandLeft: 0.123456789, ewrCutBeyondShareM3Day: 0 },
			{ ...farm, name: 'Big', demandM3Day: 100, fractionOfDemandLeft: 0.004, ewrCutBeyondShareM3Day: 12.5 }
		];
		const lines = [...curtailmentLines({ ...c, farms: rows })];
		const header = lines.find((l) => l.startsWith('Farm,'))!.split(',');
		const cell = (name: string, h: string) => lines.find((l) => l.startsWith(`${name},`))!.split(',')[header.indexOf(h)];
		expect(['None', 'Tiny', 'Big'].map((n) => cell(n, 'demand_pct_note'))).toEqual(['no_demand', 'below_floor', '']);
		expect(['None', 'Tiny', 'Big'].map((n) => cell(n, 'Demand left [V] (%)'))).toEqual(['', '12.3456789', '0.4']);
		expect(cell('Big', 'EWR cut beyond equitable share (m³/day)')).toBe('12.5');
	});

	it('WP-1.35: lists the land-cover reduction per class with mm/yr over the condensed area', () => {
		const lines = [...landCoverLines({ lowFlowThresholdM3Day: 120, reductionM3Day: 50, fractionOfNatural: 0.029, byClass: [{ coverClass: 'invasive', condensedKm2: 1.5, reductionM3Day: 50, mmPerYear: 12.175 }] })];
		expect(lines[0]).toBe('Land-cover streamflow reductions (invasive plants and forestry)');
		expect(lines).toContain('Share of natural flow (%),2.9');
		expect(lines.at(-1)).toBe('invasive,1.5,50,12.175');
	});

	it('lists an allocation cap’s water years: the volume reached and the days the licence limit bound, by limit (engine 1.40.0)', () => {
		const base = { wholeYears: 2, yearsOver: 0, meanModelledM3PerYear: 100, meanRegisteredM3PerYear: 120 };
		const a: NonNullable<RunSummary['allocations']> = {
			mode: 'cap',
			tolerance: 0.1,
			used: 2,
			notMatched: 0,
			nodes: [
				{
					nodeId: 'a',
					name: 'Farm A',
					sources: [
						{
							...base,
							waterSource: 'surface',
							capReached: [{ waterYear: 2003, budgetM3: 120, usedM3: 120 }],
							limitBound: [
								{ waterYear: 2003, days: 40, volumeDays: 30, rateDays: 4, monthsDays: 6 },
								{ waterYear: 2004, days: 12, volumeDays: 0, rateDays: 0, monthsDays: 12 }
							]
						},
						// A run before 1.40.0: no day counts.
						{ ...base, waterSource: 'groundwater', capReached: [{ waterYear: 2004, budgetM3: 50, usedM3: 50 }] }
					]
				}
			]
		};
		const lines = [...allocationCapLines(a)];
		expect(lines[1]).toBe('Farm or user,Water source,Water year,Registered volume (m³),Used (m³),Volume reached,Days the limit bound,Of which: volume used up,Of which: maximum rate,Of which: outside the months of use');
		expect(lines.slice(2)).toEqual([
			'Farm A,Surface water,2003/04,120,120,yes,40,30,4,6',
			// Held back only outside its months: capReached alone read "never reached".
			'Farm A,Surface water,2004/05,,,no,12,0,0,12',
			'Farm A,Groundwater,2004/05,50,50,yes,,,,'
		]);
		const never = structuredClone(a);
		never.nodes[0]!.sources = [{ ...base, waterSource: 'surface', capReached: [], limitBound: [] }];
		expect([...allocationCapLines(never)].at(-1)).toBe('"The cap never bound: no water year reached its registered volume, and the licence held no day back."');
		// In the summary sheet of a cap run only.
		expect([...summaryCsvLines(meta, { ...summary, allocations: a })]).toContain('Farm A,Surface water,2003/04,120,120,yes,40,30,4,6');
		expect([...summaryCsvLines(meta, { ...summary, allocations: { ...a, mode: 'none' } })].some((l) => l.startsWith('Allocation cap by water year'))).toBe(false);
	});

	it('WP-3.8: the drought restriction rule in words, the days per level per water year and over the run, and each unit’s cut', () => {
		const r: NonNullable<RunSummary['droughtRestriction']> = {
			rule: { reviewDates: ['01-01'], liftDates: ['05-01'], levels: [{ label: 'Level 1', belowPct: 0.6, cuts: { crops: 0.3 } }, { belowPct: 0.3, cuts: { crops: 0.6, domestic: 0.2 } }], source: 'WUA, 2026' },
			years: [
				{ waterYear: 2003, days: 365, daysByLevel: [300, 65, 0] },
				{ waterYear: 2004, days: 100, daysByLevel: [60, 20, 20] }
			],
			daysByLevel: [360, 85, 20],
			reviews: 2,
			units: [{ nodeId: 'a', name: 'Farm A', avgDemandM3Day: 100, avgRestrictedDemandM3Day: 80, avgSuppliedM3Day: 75, avgCutOnRestrictedDaysM3Day: 43.2, daysByLevel: [360, 85, 20] }],
			ewrReviews: 1
		};
		const lines = [...droughtRestrictionLines(r)];
		expect(lines).toEqual([
			'Drought restrictions (the model rule; not the published restriction notice)',
			'Rule,"reviewed 1 Jan, lifted 1 May; Level 1 (below 60 %): crops 30 %; Level 2 (below 30 %): crops 60 %, domestic demand objects 20 %"',
			'Source,"WUA, 2026"',
			'Reviews in the run,2',
			'Reviews after a day the EWR trigger’s site wasn’t met,1',
			'Water year,Days,Days: No restriction,Days: Level 1 (below 60 %): crops 30 %,"Days: Level 2 (below 30 %): crops 60 %, domestic demand objects 20 %"',
			'2003/04,365,300,65,0',
			'2004/05,100,60,20,20',
			'Whole run,465,360,85,20',
			'Unit,Mean demand (m³/day),Mean demand after the restriction (m³/day),Mean cut (m³/day),Mean cut on restricted days (m³/day),Mean supplied (m³/day),Days restricted',
			'Farm A,100,80,20,43.2,75,105'
		]);
		// The Priority users with a fixed restriction % (engine 1.86.0, issue #523 B3), when there are any.
		const withUsers = [...droughtRestrictionLines({ ...r, users: [{ nodeId: 't', name: 'Town', restrictionPct: 0.3, avgDemandM3Day: 200, avgRestrictedDemandM3Day: 170, avgSuppliedM3Day: 160, avgCutOnRestrictedDaysM3Day: 60, daysByLevel: [360, 85, 20] }] })];
		expect(withUsers.slice(-2)).toEqual([
			'"Priority user (fixed restriction, no basic-needs floor)",Fixed restriction (%),Mean demand (m³/day),Mean demand after the restriction (m³/day),Mean cut (m³/day),Mean cut on restricted days (m³/day),Mean taken (m³/day),Days restricted',
			'Town,30,200,170,30,60,160,105'
		]);
		// In the summary sheet of a run with the rule only.
		expect([...summaryCsvLines(meta, { ...summary, droughtRestriction: r })]).toContain('Whole run,465,360,85,20');
		expect([...summaryCsvLines(meta, summary)].some((l) => l.startsWith('Drought restrictions'))).toBe(false);
	});

	it('WP-3.8: the rule’s dams, units and EWR site by name in the summary sheet, and a cut never below 0', () => {
		const r: NonNullable<RunSummary['droughtRestriction']> = {
			rule: { reviewDates: ['10-01'], levels: [{ belowPct: 0.5, cuts: { crops: 0.5 } }], basis: 'dams', damNodeIds: ['d1'], nodeIds: ['u1'], ewrTrigger: { siteNodeId: 'g1', level: 1 } },
			years: [{ waterYear: 2003, days: 10, daysByLevel: [10, 0] }],
			daysByLevel: [10, 0],
			reviews: 1,
			// The mean after the cut a rounding hair above the mean before it: no negative cut.
			units: [{ nodeId: 'u1', name: 'Unit One', avgDemandM3Day: 100, avgRestrictedDemandM3Day: 100.0000000001, avgSuppliedM3Day: 90, avgCutOnRestrictedDaysM3Day: null, daysByLevel: [10, 0] }],
			ewrReviews: 0
		};
		const sheet = [...summaryCsvLines({ ...meta, nodeNames: { d1: 'Scheme dam', g1: 'Weir G' } }, { ...summary, farms: [...summary.farms, { ...summary.farms[0]!, nodeId: 'u1', name: 'Unit One' }], droughtRestriction: r })];
		const rule = sheet.find((l) => l.startsWith('Rule,'))!;
		expect(rule).toContain('Scheme dam');
		expect(rule).toContain('Unit One');
		expect(rule).toContain('Weir G');
		expect(rule).not.toMatch(/\b(d1|u1|g1)\b/);
		expect(sheet).toContain('Unit One,100,100.0000000001,0,,90,0');
		// Without names the ids stand as they are.
		expect([...droughtRestrictionLines(r)][1]).toMatch(/d1/);
	});

	it('WP-3.9: lists groundwater use per farm and water year against the caps and the GN 538 volume, then per borehole', () => {
		const lines = [
			...groundwaterAnnualLines([
				{
					nodeId: 'a',
					name: 'Farm A',
					kind: 'farm',
					waterYear: 2003,
					label: '2003/04',
					days: 366,
					abstractionM3: 42_000,
					toDamM3: 2000,
					streamDepletionM3: 8000,
					annualCapM3: null,
					gaLimitM3: 40_000,
					boreholes: [
						{ id: null, name: 'Combined boreholes', abstractionM3: 30_000, annualCapM3: null, capReached: false },
						{ id: 'b1', name: 'BH1', abstractionM3: 12_000, annualCapM3: 12_000, capReached: true }
					]
				},
				// Engine ≥ 1.12.0: the property's own volume and the most pumped in any 12 months.
				{
					nodeId: 'a',
					name: 'Farm A',
					kind: 'farm',
					waterYear: 2004,
					label: '2004/05',
					days: 365,
					abstractionM3: 2000,
					toDamM3: 0,
					streamDepletionM3: 0,
					annualCapM3: null,
					gaLimitM3: 2700,
					gaBasis: 'property',
					rolling12MaxM3: 30_500,
					boreholes: []
				}
			])
		];
		expect(lines[0]).toMatch(/^"Groundwater abstraction by water year/);
		expect(lines[1]).toBe(
			'Farm or user,Water year,Days,Pumped (m³),Into the dam (m³),Stream depletion (m³),Annual caps (m³),GN 538 volume (m³/a),GN 538 volume from,Most pumped in any 12 months (m³)'
		);
		// An older run: the ceiling, no 12-month figure.
		expect(lines).toContain('Farm A,2003/04,366,42000,2000,8000,,40000,ceiling only,');
		expect(lines).toContain('Farm A,2004/05,365,2000,0,0,,2700,property area × rate,30500');
		expect(lines).toContain('Farm A,2003/04,Combined boreholes,30000,,');
		expect(lines.at(-1)).toBe('Farm A,2003/04,BH1,12000,12000,yes');
	});

	it('WP-1.33: lists other water users and whether each is curtailed', () => {
		const users = [{ nodeId: 'u', name: 'Town', priority: 'senior' as const, avgDemandM3Day: 100, avgSuppliedM3Day: 90, avgDeficitM3Day: 10, fractionSupplied: 0.9, avgReturnedM3Day: 45, avgEwrChargeM3Day: 5, daysEwrNotMet: 3 }];
		const otherUsers = [
			{ nodeId: 'u', name: 'Town', priority: 'senior' as const, demandM3Day: 100, suppliedM3Day: 90, deficitM3Day: -10, fractionSupplied: 0.9, returnedM3Day: 45, ewrChargeM3Day: -5, curtailed: false, supplyCutM3Day: 0, supplyCutLs: 0, uncurtailedChargeM3Day: -5 }
		];
		const lines = [...otherUserLines({ users, curtailment: { ...c, otherUsers } } as unknown as RunSummary)];
		expect(lines[0]).toBe('Other water users (whole run)');
		expect(lines).toContain('Town,Priority,100,90,10,90,45,5,3');
		expect(lines).toContain('Town,Priority,100,90,45,5,no (priority),0,0,5');
		expect(lines.at(-1)).toMatch(/priority user is not curtailed/);
		// A Priority user with a fixed restriction % (engine 1.86.0, issue #523 B3): curtailed, by at most that share.
		const fixed = [{ ...otherUsers[0]!, curtailed: true, restrictionPct: 0.3, supplyCutM3Day: -5, supplyCutLs: -5 / 86.4, uncurtailedChargeM3Day: 0 }];
		const fixedLines = [...otherUserLines({ users, curtailment: { ...c, otherUsers: fixed } } as unknown as RunSummary)];
		expect(fixedLines.some((l) => l.startsWith('Town,Priority,100,90,45,5,"yes (30 % fixed %, no basic-needs floor)",-5,'))).toBe(true);
		// No user has a pump capacity: no pump columns.
		expect(lines[1]).not.toMatch(/pump/);
	});

	it('engine 1.58.0: adds a user’s river pump columns only when some user has a pump capacity, blank for one without', () => {
		const town = { nodeId: 'u', name: 'Town', priority: 'senior' as const, avgDemandM3Day: 100, avgSuppliedM3Day: 60, avgDeficitM3Day: 40, fractionSupplied: 0.6, avgReturnedM3Day: 30, avgEwrChargeM3Day: 5, daysEwrNotMet: 3, avgRiverAbstractionM3Day: 60, avgPumpLimitedM3Day: 25, daysPumpLimited: 12 };
		const mine = { nodeId: 'm', name: 'Mine', priority: 'junior' as const, avgDemandM3Day: 10, avgSuppliedM3Day: 10, avgDeficitM3Day: 0, fractionSupplied: 1, avgReturnedM3Day: 0, avgEwrChargeM3Day: 0, daysEwrNotMet: 0 };
		const lines = [...otherUserLines({ users: [town, mine] } as unknown as RunSummary)];
		const header = lines[1]!.split(',');
		expect(header.slice(-3)).toEqual(['Average pumped from the river (m³/day)', 'Average demand the pump capacity left unmet (m³/day)', 'Days the pump capacity left demand unmet']);
		expect(lines[2]).toBe('Town,Priority,100,60,40,60,30,5,3,60,25,12');
		expect(lines[3]).toBe('Mine,Non-priority,10,10,0,100,0,0,0,,,');
		expect(lines[3]!.split(',')).toHaveLength(header.length);
	});

	it('engine 1.44.0: adds the basic-needs floor and what it held back, only when a farm has a floor', () => {
		const plain = [...curtailmentLines(c)];
		expect(plain.join('\n')).not.toMatch(/Basic-needs floor/);
		const floored = [...curtailmentLines({ ...c, farms: [{ ...farm, basicNeedsM3Day: 25, basicNeedsHeldM3Day: 7.5 }], totals: { ...c.totals, basicNeedsM3Day: 25, basicNeedsHeldM3Day: 7.5 } })];
		const header = floored.find((l) => l.startsWith('Farm,'))!.split(',');
		const row = floored.find((l) => l.startsWith('"Farm, upper"'))!.replace('"Farm, upper"', 'F').split(',');
		const total = floored.find((l) => l.startsWith('Total,'))!.split(',');
		expect(header.slice(-2)).toEqual(['Basic-needs floor (m³/day)', 'Held back of the cut for basic needs (m³/day)']);
		expect(row.slice(-2)).toEqual(['25', '7.5']);
		expect(total).toHaveLength(header.length);
		expect(total.slice(-2)).toEqual(['25', '7.5']);
	});

	it('engine 1.44.0: lists the demand objects with their basic-needs floor apart from the shortfall', () => {
		const object = { id: 'v', name: 'Village', category: 'domestic' as const, priority: 'first' as const, destination: 'internal' as const, avgDemandM3Day: 25, avgSuppliedM3Day: 20, avgDeficitM3Day: 5, fractionSupplied: 0.8, avgReturnedM3Day: 0, daysShort: 1 };
		const town = { ...object, id: 't', name: 'Town', category: 'industrial' as const };
		const withFloor = { ...object, basicNeedsPopulation: 1000, basicNeedsM3Day: 25, daysBelowBasicNeeds: 1, avgBelowBasicNeedsM3Day: 5, avgSuppliedLitresPerPersonDay: 20 };
		const lines = [...demandObjectLines({ ...summary, farms: [{ ...summary.farms[0]!, demandObjects: [withFloor, town] }] })];
		expect(lines[0]).toBe('Demand objects (whole run)');
		expect(lines[1]).toBe(
			'Hydrological unit,Demand object,Category,Priority,Destination,Average demand (m³/day),Average supplied (m³/day),Average deficit (m³/day),Demand supplied (%),Average returned (m³/day),Days short,People served,"Basic-needs floor (m³/day, 25 l/person/day)",Days below the floor,Average below the floor (m³/day),Supplied per person (l/person/day)'
		);
		expect(lines[2]).toBe('"Farm, upper",Village,domestic,first,internal,25,20,5,80,0,1,1000,25,1,5,20');
		expect(lines[3]).toBe('"Farm, upper",Town,industrial,first,internal,25,20,5,80,0,1,,,,,');
		// No floor anywhere: no floor columns; no objects: no block.
		expect([...demandObjectLines({ ...summary, farms: [{ ...summary.farms[0]!, demandObjects: [town] }] })][1]).not.toMatch(/floor/);
		expect([...demandObjectLines(summary)]).toEqual([]);
		expect([...summaryCsvLines(meta, { ...summary, farms: [{ ...summary.farms[0]!, demandObjects: [withFloor] }] })]).toContain('Demand objects (whole run)');
		expect([...summaryCsvLines(meta, summary)]).not.toContain('Demand objects (whole run)');
	});

	it('engine 1.66.0: lists the river abstractions with what each pump left unmet', () => {
		const town = { key: 'town', name: 'Town', avgTakeM3Day: 400, pumpM3Day: 500, avgPumpLimitedM3Day: 33.5, daysPumpLimited: 4 };
		const crops = { key: 'crops', name: 'Farm: crops', avgTakeM3Day: 900, pumpM3Day: null, poolM3: 1000, avgPoolStorageM3: 750 };
		const lines = [...riverTakeLines({ ...summary, farms: [{ ...summary.farms[0]!, riverTakes: [crops, town] }] })];
		expect(lines[0]).toBe('River abstractions (whole run)');
		expect(lines[1]).toBe(
			'Hydrological unit,River abstraction,Pump capacity (m³/day),Average pumped (m³/day),Average demand the pump capacity left unmet (m³/day),Days the pump capacity left demand unmet,Pool capacity (m³),Average pool storage (m³)'
		);
		expect(lines[2]).toBe('"Farm, upper",Crops,no limit,900,,,1000,750');
		expect(lines[3]).toBe('"Farm, upper",Town,500,400,33.5,4,,');
		// No pump capacity anywhere (or a run before 1.66.0): no pump-limited columns; no abstractions: no block.
		expect([...riverTakeLines({ ...summary, farms: [{ ...summary.farms[0]!, riverTakes: [crops] }] })][1]).not.toMatch(/unmet/);
		expect([...riverTakeLines(summary)]).toEqual([]);
		expect([...summaryCsvLines(meta, { ...summary, farms: [{ ...summary.farms[0]!, riverTakes: [town] }] })]).toContain('River abstractions (whole run)');
		expect([...summaryCsvLines(meta, summary)]).not.toContain('River abstractions (whole run)');
	});

	it('engine 1.56.0: a Source column when an object records one, "not recorded" for the rest', () => {
		const object = { id: 'v', name: 'Village', category: 'domestic' as const, priority: 'first' as const, destination: 'internal' as const, avgDemandM3Day: 25, avgSuppliedM3Day: 20, avgDeficitM3Day: 5, fractionSupplied: 0.8, avgReturnedM3Day: 0, daysShort: 1 };
		const lines = [...demandObjectLines({ ...summary, farms: [{ ...summary.farms[0]!, demandObjects: [{ ...object, source: 'meter' as const }, { ...object, id: 't', name: 'Town' }] }] })];
		expect(lines[1]).toBe(
			'Hydrological unit,Demand object,Category,Source,Priority,Destination,Average demand (m³/day),Average supplied (m³/day),Average deficit (m³/day),Demand supplied (%),Average returned (m³/day),Days short'
		);
		expect(lines[2]).toBe('"Farm, upper",Village,domestic,meter,first,internal,25,20,5,80,0,1');
		expect(lines[3]).toBe('"Farm, upper",Town,domestic,not recorded,first,internal,25,20,5,80,0,1');
		// No object records one (every run before engine 1.56.0): no column.
		expect([...demandObjectLines({ ...summary, farms: [{ ...summary.farms[0]!, demandObjects: [object] }] })][1]).not.toMatch(/Source/);
	});

	it('engine 1.64.0: a Rank column when an object has a rank within its priority, blank for the rest', () => {
		const object = { id: 'v', name: 'Village', category: 'domestic' as const, priority: 'first' as const, destination: 'internal' as const, avgDemandM3Day: 25, avgSuppliedM3Day: 20, avgDeficitM3Day: 5, fractionSupplied: 0.8, avgReturnedM3Day: 0, daysShort: 1 };
		const lines = [...demandObjectLines({ ...summary, farms: [{ ...summary.farms[0]!, demandObjects: [{ ...object, rank: 2 }, { ...object, id: 't', name: 'Town' }] }] })];
		expect(lines[1]).toBe(
			'Hydrological unit,Demand object,Category,Priority,Rank within priority,Destination,Average demand (m³/day),Average supplied (m³/day),Average deficit (m³/day),Demand supplied (%),Average returned (m³/day),Days short'
		);
		expect(lines[2]).toBe('"Farm, upper",Village,domestic,first,2,internal,25,20,5,80,0,1');
		expect(lines[3]).toBe('"Farm, upper",Town,domestic,first,,internal,25,20,5,80,0,1');
		// No object has one (every run before engine 1.64.0): no column.
		expect([...demandObjectLines({ ...summary, farms: [{ ...summary.farms[0]!, demandObjects: [object] }] })][1]).not.toMatch(/Rank/);
	});

	it('Q11: labels the equitable share as a fairness benchmark, never a gain, and carries the fixed footnote', () => {
		const lines = [...curtailmentLines(c)];
		expect(lines.some((l) => l.startsWith('Equitable share of supply (fairness benchmark) [K total] (%),'))).toBe(true);
		const header = lines.find((l) => l.startsWith('Farm,'))!;
		expect(header).toContain('Equitable share volume [M] (m³/day)');
		expect(header).toContain('Above (−) / below (+) equitable share [N] (m³/day)');
		expect(lines.join('\n')).not.toMatch(/gain/i);
		expect(lines.at(-1)).toBe(`"${EQUITABLE_SHARE_FOOTNOTE}"`);
		expect(EQUITABLE_SHARE_FOOTNOTE.endsWith('Not an allocation or licence condition.')).toBe(true);
	});

	it('lists every EWR site; charged + natural = shortfall', () => {
		const lines = [...ewrSiteLines(c)];
		expect(lines.slice(2)).toEqual(['Outlet,yes,1,10,40,30,10', 'Weir,no,1,4,30,30,0']);
	});

	it('says what an older run did', () => {
		const { ewrSites: _s, ewrAttribution: _a, ...old } = c;
		expect([...ewrSiteLines(old)][1]).toMatch(/before engine 0\.17\.0/);
		expect([...curtailmentLines(old)]).toContain('EWR attribution,run made before engine 0.17.0: incremental shortfall (workbook AB)');
		expect([...curtailmentLines(undefined)][1]).toMatch(/before engine 0\.3\.0/);
	});
});

describe('catchment rain treated as missing block (CR-20)', () => {
	const period = { start: '2003-05-01', end: '2003-08-28', source: 'flagged' as const, reason: null, days: 120, recordedMm: 0, filledMm: 310.5, unfilledDays: 0 };
	const z = {
		mode: 'missing' as const,
		periods: [period, { ...period, start: '2004-01-01', end: '2004-01-31', source: 'listed' as const, reason: 'logger fault', days: 31, recordedMm: 90, filledMm: 12 }],
		keptDry: [{ start: '2005-06-01', end: '2005-07-31', reason: 'real drought', days: 61 }],
		asRecordedDays: 0,
		days: 151,
		recordedMm: 90,
		filledMm: 322.5,
		unfilledDays: 0
	};

	it('lists each period set aside, the total, and the runs kept dry', () => {
		expect([...zeroRainLines(z)]).toEqual([
			'Catchment rain treated as missing',
			'Flagged zero runs,treated as missing',
			'Start,End,Source,Reason,Days set aside,Catchment rain recorded (mm),Rain used instead (mm),Days with nothing to fill them',
			'2003-05-01,2003-08-28,flagged zero run,,120,0,310.5,0',
			'2004-01-01,2004-01-31,listed in settings,logger fault,31,90,12,0',
			'Total,,,,151,90,322.5,0',
			'Kept as recorded (dry),2005-06-01,2005-07-31,real drought,61'
		]);
	});

	it('says why nothing was set aside', () => {
		expect([...zeroRainLines({ ...z, mode: 'asRecorded', periods: [], keptDry: [], asRecordedDays: 120, days: 0 })]).toEqual([
			'Catchment rain treated as missing',
			'Flagged zero runs,run as recorded (dry)',
			'Days of flagged runs run as recorded,120',
			'No days set aside'
		]);
		expect([...zeroRainLines(null)][1]).toBe('No catchment rain series');
		expect([...zeroRainLines(undefined)][1]).toMatch(/before engine 0\.15\.0/);
	});
});

describe('flowGapFillLines (engine ≥ 1.23.0, issue #66)', () => {
	it('lists each filled record, and nothing at all when none is', () => {
		const spec = { interpolateMaxDays: 5, donor: 'flow_logger_m3s' as const, donorMaxDays: 60, donorMinOverlapDays: 365 };
		const rows = [
			...flowGapFillLines([
				{
					kind: 'flow_observed_m3s',
					spec,
					interpolatedDays: 7,
					interpolatedGaps: 3,
					donorDays: 20,
					donorGaps: 1,
					clampedDays: 1,
					clampM3s: 40,
					donor: { kind: 'flow_logger_m3s', ratio: 0.9, overlapDays: 800, correlation: 0.95 },
					donorRefused: null,
					openGaps: 1,
					openDays: 90
				}
			])
		];
		expect(rows).toEqual([
			'Gaps filled in the observed flow records (in the run only; the stored records are unchanged)',
			'Record,Interpolated up to (days),Days interpolated,Donor record,Donor ratio,Shared days,Correlation r,Days from the donor,Days clamped to the record maximum,Donor refused because,Gaps left open,Days left open',
			'observed gauge flow,5,7,logger flow,0.9,800,0.95,20,1,,1,90'
		]);
		expect([...flowGapFillLines(undefined)]).toEqual([]);
		expect([...flowGapFillLines([])]).toEqual([]);
	});
});

describe('rain-source block (engine ≥ 0.30.0)', () => {
	const period = {
		start: '2012-10-01',
		end: '2019-09-30',
		series: 'rain_catchment_alt_mm' as const,
		reason: 'automatic station, gauges closed',
		factorMode: 'fixed' as const,
		factors: [1.1, 1.1, 1.2, 1.2, 1.2, 1.3, 1.3, 1.3, 1.2, 1.2, 1.1, 1.1],
		provenance: { source: 'hydrologist', fittedFrom: '2012-10-01', fittedTo: '2015-09-30', method: 'overlap ratio' },
		fit: null,
		fallback: 'chirps' as const,
		gaugeInChirps: false,
		seriesPresent: true,
		seriesProvenance: { product: 'SASSCAL AWS', version: '1' },
		runDays: 2556,
		seriesDays: 2500,
		seriesRawMm: 5000,
		seriesMm: 6000,
		chirpsDays: 50,
		reanalysisDays: 0,
		forecastDays: 0,
		noneDays: 6
	};

	it('lists each period with its reason, where its days came from, its factors and its fallback', () => {
		expect([...rainSourceCsvLines({ periods: [period] })]).toEqual([
			'Rain-source periods',
			'Start,End,Series,Reason,Run days,From the series,From CHIRPS,From reanalysis,From forecast,No value,Series rain (mm),Rain used from it (mm),Factors,Gaps from',
			'2012-10-01,2019-09-30,alternative catchment gauge (SASSCAL AWS v1),"automatic station, gauges closed",2556,2500,50,0,0,6,5000,6000,"fixed, from hydrologist, fitted on 1 Oct 2012 to 30 Sep 2015 by overlap ratio",CHIRPS × the CHIRPS fit-period factors',
			'Factor per month,Oct,Nov,Dec,Jan,Feb,Mar,Apr,May,Jun,Jul,Aug,Sep',
			'1 Oct 2012 to 30 Sep 2019,1.2,1.1,1.1,1.1,1.1,1.2,1.2,1.2,1.3,1.3,1.3,1.2'
		]);
		expect([...summaryCsvLines(meta, { ...summary, rainSource: { periods: [period] } })]).toContain('Factor per month,Oct,Nov,Dec,Jan,Feb,Mar,Apr,May,Jun,Jul,Aug,Sep');
	});

	it('adds the daily-intensity check and the quantile map from engine 1.21.0', () => {
		const share = (x: number) => ({ share: x, totalMm: 1000, heavyDays: 10, days: 2000, wetDays: 700 });
		const withIntensity = {
			...period,
			intensity: {
				heavyDayMm: 20,
				band: 0.05,
				wetDayMm: 1,
				reference: { ...share(0.25), era: null, window: { fromWaterYear: 1990, toWaterYear: 2011 } },
				scaled: share(0.4),
				mapped: null,
				differs: true
			},
			quantileMap: null
		};
		const mapped = {
			...withIntensity,
			intensity: { ...withIntensity.intensity, reference: { ...withIntensity.intensity.reference, era: { fromWaterYear: 1995, toWaterYear: 2011 }, window: { fromWaterYear: 1995, toWaterYear: 2011 } }, mapped: share(0.3) },
			quantileMap: {
				era: { fromWaterYear: 1995, toWaterYear: 2011 },
				window: { fromWaterYear: 1995, toWaterYear: 2011 },
				wetDayMm: 1,
				minWetDays: 30,
				months: Array.from({ length: 12 }, (_, i) => ({ month: i + 1, basis: i === 6 ? ('season' as const) : ('month' as const), referenceWetDays: 200, periodWetDays: 60 })),
				mappedDays: 900
			}
		};
		const lines = [...rainSourceCsvLines({ periods: [withIntensity, { ...mapped, start: '2020-10-01', end: '2021-09-30' }] })];
		expect(lines.slice(7)).toEqual([
			'Daily intensity,Heavy day (mm),Reference,Reference heavy-day share (%),Series × factor heavy-day share (%),After the quantile map (%),Band (points),Differs by more than the band,Quantile map',
			'1 Oct 2012 to 30 Sep 2019,20,the whole trusted primary catchment series (1990/91–2011/12),25,40,,5,yes,none: the monthly factor alone',
			"1 Oct 2020 to 30 Sep 2021,20,the primary catchment series over 1995/96–2011/12 (readings in 1995/96–2011/12),25,40,30,5,yes,\"wet days (≥ 1 mm) quantile-mapped onto the primary catchment series over 1995/96–2011/12 (readings in 1995/96–2011/12), each month's total kept; by month: Oct, Nov, Dec, Jan, Feb, Mar, Apr, May, Jun, Aug, Sep; by season: Jul\""
		]);
		// A run before 1.21.0 has no intensity block.
		expect([...rainSourceCsvLines({ periods: [period] })]).toHaveLength(5);
	});

	it('says when there are none, or the run predates them', () => {
		expect([...rainSourceCsvLines(null)][1]).toBe('None: the catchment series throughout');
		expect([...rainSourceCsvLines(undefined)][1]).toMatch(/before engine 0\.30\.0/);
	});
});

describe('double-mass block (engine ≥ 0.18.0)', () => {
	// Every water year as the rest of the export and the app write it, 2001 → "2001/02": a bare 2001 reads as the year it ends in.
	const year = (wy: number, ratio: number, cum: number) => ({
		waterYear: wy, days: 365, catchmentMm: 100 * ratio, chirpsMm: 100, ratio, cumChirpsMm: cum * 100, cumCatchmentMm: cum * 150, residualPct: -2.5
	});
	const dm = {
		years: [year(2001, 1.5, 1), year(2002, 1.5, 2)],
		skippedYears: [2000],
		wholeSlope: 1.5,
		segments: [
			{ fromWaterYear: 2001, toWaterYear: 2010, years: 10, days: 3650, slope: 1.5 },
			{ fromWaterYear: 2011, toWaterYear: 2016, years: 6, days: 2190, slope: 2.1 }
		],
		breaks: [{ afterWaterYear: 2010, slopeBefore: 1.5, slopeAfter: 2.1, change: 0.4, pettittP: 0.01, bicGain: 9 }]
	};

	it('lists the slope, segments, breaks and each judged year with units', () => {
		expect([...doubleMassLines(dm)]).toEqual([
			'Double-mass check: catchment rain vs CHIRPS',
			'Whole-record slope: catchment / CHIRPS (×),1.5',
			'Segment from water year,to water year,Years,Shared days,Slope (×)',
			'2001/02,2010/11,10,3650,1.5',
			'2011/12,2016/17,6,2190,2.1',
			'Break after water year,Slope before (×),Slope after (×),Change (%),Pettitt p,BIC gain',
			'2010/11,1.5,2.1,40,0.01,9',
			'Water year,Shared days,Catchment rain (mm),CHIRPS (mm),Ratio (×),Cumulative catchment (mm),Cumulative CHIRPS (mm),Residual (%)',
			'2001/02,365,150,100,1.5,150,100,-2.5',
			'2002/03,365,150,100,1.5,300,200,-2.5',
			'Water years too short to judge,2000/01'
		]);
	});

	it('says why there is no check, and is part of the summary sheet', () => {
		expect([...doubleMassLines({ ...dm, breaks: [] })]).toContain('No break found');
		expect([...doubleMassLines(null)][1]).toMatch(/^Not checked: needs catchment rain and CHIRPS with at least 10 water years of 300\+ shared days/);
		expect([...doubleMassLines(undefined)][1]).toMatch(/before engine 0\.18\.0/);
		const lines = [...summaryCsvLines(meta, { ...summary, dataQuality: { observedAgreement: null, doubleMass: dm } })];
		expect(lines).toContain('Double-mass check: catchment rain vs CHIRPS');
		expect(lines).toContain('2010/11,1.5,2.1,40,0.01,9');
		expect([...summaryCsvLines(meta, summary)]).toContain('Run made before engine 0.18.0: no double-mass check');
	});
});

describe('CHIRPS bias factors block', () => {
	const month = (m: number, factor: number | null, source: 'month' | 'pooled' | null) => ({
		month: m, days: 100, catchmentMm: 200, chirpsMm: 100, ownFactor: factor, factor, source, clamped: false, fallbackDays: m === 7 ? 31 : 0
	});
	const corr = {
		mode: 'monthly' as const, minDays: 90, minMm: 50, clampMin: 0.25, clampMax: 4,
		pooled: { days: 1200, catchmentMm: 2400, chirpsMm: 1200, ownFactor: 2, factor: 2, clamped: false },
		excludedWaterYears: [1999],
		months: Array.from({ length: 12 }, (_, i) => (i === 0 ? month(1, 2, 'pooled') : month(i + 1, 1 + (i + 1) / 10, 'month'))),
		fallbackDays: 31, correctedDays: 31, fallbackRawMm: 10, fallbackCorrectedMm: 17
	};

	it('lists the 12 factors in water-year order with their source, then the pooled factor', () => {
		const lines = [...chirpsFactorLines(corr)];
		expect(lines[0]).toBe('CHIRPS bias correction');
		expect(lines[1]!.startsWith('Month,Factor applied,Source')).toBe(true);
		expect(lines.slice(2, 14).map((l) => l.split(',')[0])).toEqual(['Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep']);
		expect(lines[2]).toBe('Oct,2,own month,2,no,100,200,100,0');
		expect(lines[5]).toBe('Jan,2,pooled (all months),2,no,100,200,100,0');
		expect(lines[11]!.split(',')[8]).toBe('31'); // Jul: days CHIRPS filled in
		expect(lines[14]!.startsWith('Pooled,2,all months together')).toBe(true);
		expect(lines[15]).toBe('Water years left out of the fit,1999/00');
		expect(lines).toHaveLength(16); // a run before engine 0.18.0 says no more
	});

	it('says why years and days were left out of the fit (engine ≥ 0.18.0)', () => {
		const lines = [
			...chirpsFactorLines({
				...corr,
				excludedWaterYears: [1994, 1997],
				lowVsChirpsYears: [1994],
				doubtfulKeepDry: [{ start: '1997-12-20', end: '1998-02-02', days: 45, chirpsMm: 120, limitMm: 150, waterYears: [1997] }],
				flaggedDaysLeftOut: 63,
				missingDaysLeftOut: 5,
				keptDryDaysInFit: 20
			})
		];
		expect(lines.slice(15)).toEqual([
			'Water years left out of the fit,1994/95 1997/98',
			'of which far below CHIRPS,1994/95',
			'of which a kept-dry run CHIRPS contradicts,1997/98,1997-12-20 to 1998-02-02,45,CHIRPS on the kept-dry days (mm),120,limit (mm),150',
			'Days of flagged zero runs left out (treated as missing),63',
			'Days listed as missing left out,5',
			'Kept-dry days kept in the fit,20'
		]);
	});

	it('lists the CHIRPS gap map, month by month, when it was on (engine ≥ 1.53.0)', () => {
		const months = Array.from({ length: 12 }, (_, i) => ({
			month: i + 1,
			basis: [6, 7, 8].includes(i + 1) ? null : i + 1 === 9 ? ('season' as const) : ('month' as const),
			catchmentWetDays: 40,
			chirpsWetDays: 41,
			chirpsWetMm: 2.5
		}));
		const quantileMap = { wetDayMm: 1, minWetDays: 30, months, mappedDays: 25, unmappedDays: 6, partialMonthDays: 2, factorOnlyMm: 17, mappedMm: 16.5 };
		const lines = [...chirpsFactorLines({ ...corr, quantileMap })];
		const at = lines.findIndex((l) => l.startsWith('CHIRPS quantile map,'));
		expect(lines[at]).toMatch(/^CHIRPS quantile map,"wet days \(≥ 1 mm\) quantile-mapped onto the catchment rain's wet days over the fit period, CHIRPS' wet-day threshold raised/);
		expect(lines[at + 1]).toBe('Month,Mapped on,Catchment wet days,CHIRPS wet days,CHIRPS wet-day threshold (mm)');
		expect(lines[at + 2]).toBe('Oct,own month,40,41,2.5');
		expect(lines[at + 10]).toBe('Jun,not mapped (monthly factor alone),40,41,2.5');
		expect(lines[at + 13]).toBe('Sep,3-month season,40,41,2.5');
		expect(lines[at + 14]).toBe('Gap days the map changed,25,gap days left to the monthly factor alone,6,in a month CHIRPS does not yet cover whole,2');
		expect(lines[at + 15]).toBe('Gap rain by the monthly factor alone (mm),17,after the map (mm),16.5');
		// Positive control: off, no block.
		expect([...chirpsFactorLines(corr)].some((l) => l.startsWith('CHIRPS quantile map'))).toBe(false);
	});

	it('adds the fit period, its reference window and each listed range’s factors (engine ≥ 0.29.0)', () => {
		const seg = (from: number, fillFrom: number | null, fillTo: number | null, reason: string) => ({
			fromWaterYear: from, toWaterYear: from + 9, reason, fillFrom, fillTo, fitWindow: { fromWaterYear: from, toWaterYear: from + 8 },
			pooled: corr.pooled, months: corr.months, fallbackDays: 31, correctedDays: 31, fallbackRawMm: 10, fallbackCorrectedMm: 17
		});
		const all = [...chirpsFactorLines({ ...corr, fitPeriod: { period: 'all', ranges: [], segments: [] }, fitWindow: { fromWaterYear: 1990, toWaterYear: 2014 } })];
		expect(all.slice(16)).toEqual(['Fit period,whole record', 'Fitted on water years,1990/91,2014/15']);
		const ranges = [{ fromWaterYear: 1990, toWaterYear: 1999, reason: 'old network' }, { fromWaterYear: 2005, toWaterYear: 2014, reason: 'new network' }];
		const lines = [
			...chirpsFactorLines({
				...corr,
				outsideRangeDaysLeftOut: 1826,
				fitWindow: { fromWaterYear: 1990, toWaterYear: 2013 },
				fitPeriod: { period: 'ranges', ranges, segments: [seg(1990, null, 2001, 'old network'), seg(2005, 2002, null, 'new network')] }
			})
		];
		expect(lines[16]).toBe('Fit period,listed water years: 1990/91–1999/00 (old network); 2005/06–2014/15 (new network)');
		expect(lines[17]).toBe('All ranges together: fitted on water years,1990/91,2013/14');
		expect(lines[18]).toMatch(/^A range month too thin/);
		expect(lines[19]).toBe('Shared days outside the listed fit ranges left out of every fit,1826');
		expect(lines[20]).toBe('Fit range,1990/91,1999/00,reason,old network,fitted on water years,1990/91,1998/99,fills water years,record start,2001/02');
		expect(lines[21]!.startsWith('Month,Factor applied,Source')).toBe(true);
		expect(lines[22]).toBe('Oct,2,own month,2,no,100,200,100,0');
		expect(lines[34]!.startsWith('Pooled,2,all months together')).toBe(true);
		expect(lines[35]).toBe('Fit range,2005/06,2014/15,reason,new network,fitted on water years,2005/06,2013/14,fills water years,2002/03,record end');
		expect(lines).toHaveLength(50);
	});

	it('says why there are no factors', () => {
		expect([...chirpsFactorLines({ ...corr, mode: 'none' })][1]).toMatch(/used as uploaded/);
		expect([...chirpsFactorLines(null)][1]).toMatch(/No CHIRPS series/);
		expect([...chirpsFactorLines(undefined)][1]).toMatch(/before engine 0\.7\.0/);
	});

	it('is part of the summary sheet', () => {
		expect([...summaryCsvLines(meta, { ...summary, chirpsCorrection: corr })]).toContain('CHIRPS bias correction');
	});
});

describe('node daily column headers', () => {
	it('put the FarmTemplate letter between the label and the unit', () => {
		expect(nodeColumnHeader('supplied', 'Irrigation supplied', 'm³/day', 'farm')).toBe('Irrigation supplied [G] (m³/day)');
		expect(nodeColumnHeader('ewr_shortfall_incremental', 'EWR shortfall caused here', 'm³/day', 'farm')).toBe('EWR shortfall caused here [AB] (m³/day)');
		// Gauges have their own letters; columns without one keep the plain header.
		expect(nodeColumnHeader('inflow_upstream', 'Inflow from upstream', 'm³/day', 'gauge')).toBe('Inflow from upstream [G] (m³/day)');
		expect(nodeColumnHeader('gross_demand', 'Gross demand', 'm³/day', 'farm')).toBe('Gross demand (m³/day)');
		expect(nodeColumnHeader('something_new', 'Something', null, 'farm')).toBe('Something');
	});
});

describe('self-checks block', () => {
	const v: RunVerification = {
		passed: false,
		checks: [
			{ id: 'balance', label: 'Every farm balances', passed: true, detail: null },
			{ id: 'transfers', label: 'Transfers within limits', passed: false, detail: '"Farm, upper" on 2001-01-02: sent 5 > limit 4' }
		],
		maxResidual: { valueM3Day: 1.5e-10, nodeId: 'n1', name: 'Farm, upper', date: '2001-03-04' }
	};

	it('lists every check with its result and the first problem', () => {
		const lines = [...verificationLines(v)];
		expect(lines[0]).toBe('Self-checks');
		expect(lines).toContain('All passed,NO');
		expect(lines).toContain('Every farm balances,passed,');
		expect(lines).toContain('Transfers within limits,FAILED,"""Farm, upper"" on 2001-01-02: sent 5 > limit 4"');
		expect(lines.at(-1)).toBe('Largest daily balance check [V] (m³/day),1.5e-10,"Farm, upper on 2001-03-04"');
	});

	it('says an old run has none', () => {
		expect([...verificationLines(undefined)][1]).toMatch(/before engine 0\.12\.0/);
	});
});

describe('water balance block', () => {
	const row = (waterYear: number | null, over: Partial<WaterBalanceRow> = {}): WaterBalanceRow => ({
		waterYear,
		days: 365,
		rainMm: 500,
		naturalFlowMm: 50,
		runoffCoefficient: 0.1,
		runoff: null,
		naturalFlowM3: 1e6,
		farmRunoffM3: 1e6,
		openingStorageM3: 10,
		demandM3: 300,
		suppliedM3: 200,
		returnFlowM3: 20,
		consumptiveUseM3: 180,
		transfersM3: 0,
		spillM3: 5,
		outflowM3: 999_830,
		closingStorageM3: 0,
		residualM3: 0,
		...over
	});
	const wb: WaterBalance = { areaKm2: 20, years: [row(1999), row(2000)], total: row(null, { days: 730 }) };

	it('writes one row per water year and one for the run, labelled 1999/00', () => {
		const lines = [...waterBalanceLines(wb)];
		const header = lines.findIndex((l) => l.startsWith('Water year,'));
		expect(lines[header]).toContain('Residual (m³)');
		expect(lines.slice(header + 1).map((l) => l.split(',')[0])).toEqual(['1999/00', '2000/01', 'Whole run']);
		// A run without runoff-model stores (a stored legacy run, engine < 1.0.0): those cells are empty.
		expect(lines[header + 1]!.split(',').slice(1, 9)).toEqual(['365', '500', '50', '0.1', '', '', '', '']);
	});

	it('adds the dam seepage lost and release columns only when a run has them (WP-3.5)', () => {
		const header = (w: WaterBalance) => [...waterBalanceLines(w)].find((l) => l.startsWith('Water year,'))!;
		expect(header(wb)).not.toContain('seepage lost');
		const withDams: WaterBalance = { ...wb, total: row(null, { damSeepageLostM3: 12, damReleaseM3: 3000 }) };
		expect(header(withDams)).toContain('Dam seepage lost from the catchment (m³),Released below dams (part of outflow) (m³)');
		expect([...waterBalanceLines(withDams)].at(-1)).toContain(',12,3000,');
	});

	it('names in its equation only the terms the run has, each of them a column (storage set included)', () => {
		expect([...waterBalanceLines(wb)][1]).toBe(
			'Start storage + farm runoff + transfers + rain on dams = consumptive use + dam evaporation + outflow + end storage + residual; the residual should be 0'
		);
		const full: WaterBalance = { ...wb, total: row(null, { groundwaterM3: 7, storageSetM3: -2, otherUseM3: 3, streamDepletionM3: 1, damSeepageLostM3: 12 }) };
		const lines = [...waterBalanceLines(full)];
		expect(lines[1]).toBe(
			'Start storage + farm runoff + transfers + rain on dams + groundwater pumped + storage set = consumptive use + dam evaporation + other users’ use + stream depletion + seepage lost + outflow + end storage + residual; the residual should be 0'
		);
		expect(lines.find((l) => l.startsWith('Water year,'))).toContain('Storage set into (+) / out of (−) the dams by a storage reset (m³)');
	});

	it('adds what transfer rules sent out of the catchment as an out term only when a run has it (engine 1.86.0)', () => {
		const header = (w: WaterBalance) => [...waterBalanceLines(w)].find((l) => l.startsWith('Water year,'))!;
		expect(header(wb)).not.toContain('out of the catchment');
		const out: WaterBalance = { ...wb, total: row(null, { externalTransferM3: 500 }) };
		const lines = [...waterBalanceLines(out)];
		expect(lines[1]).toBe(
			'Start storage + farm runoff + transfers + rain on dams = consumptive use + dam evaporation + transferred out of the catchment + outflow + end storage + residual; the residual should be 0'
		);
		expect(header(out)).toContain('Transferred out of the catchment (m³)');
		expect(lines.at(-1)).toContain(',500,');
	});

	it('names every loss the engine’s residual counts: pool evaporation, off-take and bed losses', () => {
		const lossy: WaterBalance = { ...wb, total: row(null, { poolEvaporationM3: 4, conveyanceLossM3: 6, reachLossM3: 70 }) };
		const lines = [...waterBalanceLines(lossy)];
		expect(lines[1]).toBe(
			'Start storage + farm runoff + transfers + rain on dams = consumptive use + dam evaporation + pool evaporation + off-take losses + bed losses + outflow + end storage + residual; the residual should be 0'
		);
		expect(lines.find((l) => l.startsWith('Water year,'))).toContain('River off-takes: lost on the way (m³),Bed losses in the reaches (m³)');
	});

	it('adds base flow as an in and an out term only when a run has it, and its columns close to the residual (engine 1.86.0)', () => {
		const header = (w: WaterBalance) => [...waterBalanceLines(w)].find((l) => l.startsWith('Water year,'))!;
		expect(header(wb)).not.toContain('Base-flow');
		// 10 + 1e6 + 0 + 50 + 300 − 180 − 30 − 6 − 70 − 500 − 120 − 999 449 − 0 = 5, the stored residual.
		const terms = { rainOnDamsM3: 50, damEvaporationM3: 30, baseflowGainM3: 300, conveyanceLossM3: 6, reachLossM3: 70, externalTransferM3: 500, baseflowLossM3: 120, outflowM3: 999_449, residualM3: 5 };
		const full: WaterBalance = { ...wb, years: [row(1999, terms)], total: row(null, terms) };
		const lines = [...waterBalanceLines(full)];
		expect(lines[1]).toBe(
			'Start storage + farm runoff + transfers + rain on dams + base-flow gain = consumptive use + dam evaporation + off-take losses + bed losses + transferred out of the catchment + base-flow loss + outflow + end storage + residual; the residual should be 0'
		);
		// Some headers hold a comma ("Transfers, net"), so parse the rows as CSV.
		const cells = (l: string) => splitCsv(l, ',')[0]!.cells;
		const cols = cells(header(full));
		expect(cols).toContain('Base-flow gain from outside the catchment (m³)');
		expect(cols).toContain('Base-flow loss from the units’ runoff (m³)');
		for (const l of lines.slice(lines.indexOf(header(full)) + 1)) {
			const v = cells(l);
			const c = (h: string) => {
				expect(cols).toContain(h);
				return Number(v[cols.indexOf(h)]);
			};
			const ins = ['Dam storage at start (m³)', 'Farm runoff (m³)', 'Transfers, net (m³)', 'Rain on dams (m³)', 'Base-flow gain from outside the catchment (m³)'];
			const outs = [
				'Consumptive use (m³)',
				'Dam evaporation (m³)',
				'River off-takes: lost on the way (m³)',
				'Bed losses in the reaches (m³)',
				'Transferred out of the catchment (m³)',
				'Base-flow loss from the units’ runoff (m³)',
				'Outflow (m³)',
				'Dam storage at end (m³)'
			];
			const sum = (hs: string[]) => hs.reduce((a, h) => a + c(h), 0);
			expect(sum(ins) - sum(outs)).toBe(c('Residual (m³)'));
		}
	});

	it('says an old run has none', () => {
		expect([...waterBalanceLines(undefined)][1]).toMatch(/before engine 0\.12\.0/);
	});
});

describe('farm column guide', () => {
	it('gives every farm daily column its letter and formula', () => {
		const lines = [...columnGuideLines()];
		expect(lines[1]).toBe('Column,Series,Formula');
		expect(lines).toHaveLength(2 + FARM_COLUMNS.length + 2 + OBSERVED_FLOW_COLUMNS.length);
		// The observed flow record's columns follow, the quality flags' codes spelled out (engine ≥ 1.48.0).
		expect(lines[2 + FARM_COLUMNS.length]).toBe('Observed flow columns (the catchment daily CSV or a calibration site’s)');
		expect(lines.find((l) => l.startsWith(',observed_flow_quality,'))).toContain('3 above the highest gauging');
		expect(lines).toContain('V,balance_residual,"(H + I + J + rain on dam + GW + GWd) − (G − T) − evaporation − (Q[t] − Q[t−1]) − U − Dep − seepage lost; 0 up to float noise (GW, GWd and Dep only with boreholes)"');
	});
});

describe('run notes and the WR2012 block', () => {
	const report = (level: 'ok' | 'query' | 'unusable', overlap = true): NonNullable<RunSummary['wr2012']> => ({
		quaternary: 'X11A',
		source: 'WR2012, synthetic',
		referencePeriod: { start: 1920, end: 2009 },
		compared: 'natural_flow',
		scaling: {
			rule: 'area',
			requested: 'areaRain',
			factor: 0.25,
			areaFactor: 0.25,
			rainFactor: null,
			modelAreaKm2: 10,
			referenceAreaKm2: 40,
			modelMapMm: null,
			referenceMapMm: 700
		},
		referenceMarMm3: 8,
		scaledMarMm3: 2,
		overlap: overlap ? { years: [2001, 2002, 2003], simulatedMarMm3: 2.6, ratio: 1.3 } : null,
		whole: { days: 1461, simulatedMarMm3: 2.5, ratio: 1.25 },
		monthlyBasis: overlap ? 'overlap' : 'whole',
		months: [10, 11, 12, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((month) => ({
			month,
			simulatedMm3: 0.2,
			referenceMm3: month === 7 ? 0 : 0.16,
			ratio: month === 7 ? null : 1.25,
			lowFlow: [6, 7, 8].includes(month)
		})),
		lowFlowMonths: [6, 7, 8],
		lowFlowSource: 'simulated',
		lowFlowRatio: 0.9,
		patternCorrelation: 0.95,
		flag: {
			level,
			basis: overlap ? 'overlap' : 'whole',
			deviationPct: 30,
			thresholds: { notePct: 10, queryPct: 25, queryWetterPct: 15, unusablePct: 50 },
			text: level === 'ok' ? null : 'The simulated MAR is 30 % above the scaled WR2012 MAR: query.'
		}
	});

	it('puts the run notes (and who last changed them) in the run details, empty when there are none', () => {
		const noted = { ...meta, notes: 'Irrigated tributary, not in the model', notesUpdatedAt: '2026-09-24T10:00:00.000Z', notesUpdatedBy: 'Ann' };
		const withNotes = [...summaryCsvLines(noted, summary)];
		expect(withNotes).toContain('Run notes,"Irrigated tributary, not in the model"');
		expect(withNotes).toContain('Notes last changed,2026-09-24T10:00:00.000Z,Ann');
		const without = [...summaryCsvLines(meta, summary)];
		expect(without).toContain('Run notes,');
		expect(without.some((l) => l.startsWith('Notes last changed'))).toBe(false);
		// A note is user text: a leading formula character is neutralised.
		expect([...summaryCsvLines({ ...meta, notes: '=1+1' }, summary)]).toContain("Run notes,'=1+1");
	});

	it('says when the run has no WR2012 check', () => {
		expect([...wr2012Lines(undefined, '')]).toEqual([
			'WR2012 check: simulated natural flow vs WR2012 naturalised flow',
			'Not checked: no WR2012 reference in the settings the run used'
		]);
	});

	it('writes the reference, scaling, MAR ratios, monthly table and flag', () => {
		const lines = [...wr2012Lines(report('query'), 'explained')];
		expect(lines).toContain('Quaternary,X11A');
		expect(lines).toContain('Reference period (water years),1920/21,2009/10');
		expect(lines).toContain('Scaling,area ratio (area and rainfall ratio asked for; its data is missing)');
		expect(lines).toContain('Scaling factor,0.25');
		expect(lines).toContain('Rainfall factor,,Modelled MAP (mm),,Quaternary MAP (mm),700');
		expect(lines).toContain('WR2012 MAR scaled to the modelled catchment (Mm³/a),2');
		expect(lines).toContain('Overlapping years,2001/02 to 2003/04 (3),2.6,2,1.3');
		expect(lines).toContain('Whole run,1461 days,2.5,2,1.25');
		// 12 months in water-year order; a zero reference month has no ratio.
		const header = lines.indexOf('Month,Simulated natural (Mm³),Scaled WR2012 (Mm³),Ratio,Dry season');
		expect(lines.slice(header + 1, header + 13).map((l) => l.split(',')[0])).toEqual(['Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep']);
		expect(lines).toContain('Jul,0.2,0,,yes');
		expect(lines).toContain('Oct,0.2,0.16,1.25,no');
		expect(lines).toContain('Dry-season ratio,0.9,Jun Jul Aug,the months the run’s natural flow is lowest');
		expect(lines).toContain('Monthly pattern correlation (Pearson r),0.95');
		expect(lines).toContain('Flag,query,judged on,the overlapping years,Deviation (%),30');
		expect(lines).toContain('Thresholds (%),note,10,query,25,query if wetter by,15,not usable,50');
		expect(lines).toContain('Flag detail,The simulated MAR is 30 % above the scaled WR2012 MAR: query.');
		expect(lines).toContain('Written explanation,see Run notes at the top of this file');
	});

	it('says when a query or not-usable flag has no written explanation; an ok flag needs none', () => {
		const noOverlap = [...wr2012Lines(report('unusable', false), '')];
		expect(noOverlap).toContain('Written explanation,none recorded for this run');
		expect(noOverlap).toContain('Overlapping years,no complete water year inside the reference period');
		expect(noOverlap.some((l) => l.startsWith('Monthly means over the whole run'))).toBe(true);
		const ok = [...wr2012Lines(report('ok'), '')];
		expect(ok.some((l) => l.startsWith('Written explanation'))).toBe(false);
		expect(ok.some((l) => l.startsWith('Flag detail'))).toBe(false);
	});

	it('is part of the summary sheet, after calibration', () => {
		const lines = [...summaryCsvLines(meta, { ...summary, wr2012: report('query') })];
		const cal = lines.indexOf('Calibration (outflow gauge vs observed)');
		const wr = lines.indexOf('WR2012 check: simulated natural flow vs WR2012 naturalised flow');
		expect(cal).toBeGreaterThan(0);
		expect(wr).toBeGreaterThan(cal);
		expect(lines).toContain('Quaternary,X11A');
	});

	it('says whether the calibration scores are in-sample (issue #45)', () => {
		const withStatus = { ...summary, calibration: { ...summary.calibration!, fitStatus: 'notFitted' as const } };
		expect([...summaryCsvLines(meta, withStatus)]).toContain('Parameters fitted on these days (fitted = in-sample scores),notFitted');
		expect([...summaryCsvLines(meta, summary)].some((l) => l.startsWith('Parameters fitted on these days'))).toBe(false);
	});
});

describe('the evidence nomination rows', () => {
	const nominated = { nominatedAt: '2026-09-20T08:00:00.000Z', nominatedBy: 'Ann', reason: 'Calibrated GR4J' };

	it('says "not nominated" for a run never nominated, in the run details', () => {
		expect([...evidenceLines(null)]).toEqual(['Evidence nomination,not nominated']);
		const lines = [...summaryCsvLines(meta, summary)];
		const at = lines.indexOf('Evidence nomination,not nominated');
		expect(at).toBeGreaterThan(lines.indexOf('Run notes,'));
		expect(at).toBeLessThan(lines.indexOf(''));
	});

	it('gives the current nomination’s when, who and why', () => {
		expect([...evidenceLines({ status: 'current', ...nominated, replacedBy: null })]).toEqual([
			'Evidence nomination,the nominated evidence run',
			'Nominated,2026-09-20T08:00:00.000Z,Ann,Calibrated GR4J'
		]);
	});

	it('names what replaced a past nomination, and neutralises formula characters in user text', () => {
		const lines = [
			...evidenceLines({
				status: 'past',
				...nominated,
				reason: '=HYPERLINK("x")',
				replacedBy: { withdrawn: false, runId: 'b', runLabel: '', nominatedAt: '2026-09-21T08:00:00.000Z', nominatedBy: null, reason: 'Refit, see §3' }
			})
		];
		expect(lines).toEqual([
			'Evidence nomination,"nominated before, since replaced"',
			`Nominated,2026-09-20T08:00:00.000Z,Ann,"'=HYPERLINK(""x"")"`,
			'Replaced by,Untitled run,2026-09-21T08:00:00.000Z,,"Refit, see §3"'
		]);
	});
});

describe('a withdrawn nomination (098)', () => {
	it('says "since withdrawn" and gives the withdrawal’s date, author and reason, not a run', () => {
		const lines = [
			...evidenceLines({
				status: 'past',
				nominatedAt: '2026-09-20T08:00:00.000Z',
				nominatedBy: 'Ann',
				reason: 'Calibrated GR4J',
				replacedBy: { withdrawn: true, runId: null, runLabel: null, nominatedAt: '2026-09-22T08:00:00.000Z', nominatedBy: 'Ben', reason: 'Application withdrawn' }
			})
		];
		expect(lines).toEqual([
			'Evidence nomination,"nominated before, since withdrawn"',
			'Nominated,2026-09-20T08:00:00.000Z,Ann,Calibrated GR4J',
			'Withdrawn,2026-09-22T08:00:00.000Z,Ben,Application withdrawn'
		]);
	});
});

describe('multi-day accumulations block (B4)', () => {
	const a: NonNullable<RunSummary['rainAccumulation']> = {
		mode: 'spread',
		criteria: { minMm: 20, minRunDays: 3, maxRunDays: 92, maxBlankDays: 7, readingDayShare: 0.25, runShare: 0.5, blankOnly: true },
		windows: [
			{
				start: '2003-06-01',
				end: '2003-06-21',
				source: 'detected',
				reason: null,
				status: 'spread',
				keptReason: null,
				totalMm: 120,
				readingMm: 120,
				runDays: 20,
				nearChirpsMm: 1.5,
				runChirpsMm: 90,
				chirpsMm: 91.5,
				outageDays: null,
				daysInRun: 21,
				usedMm: 120
			},
			{
				start: '2004-07-01',
				end: '2004-07-09',
				source: 'detected',
				reason: null,
				status: 'kept',
				keptReason: 'thunderstorm',
				totalMm: 40,
				readingMm: 40,
				runDays: 8,
				nearChirpsMm: 0,
				runChirpsMm: 30,
				chirpsMm: null,
				outageDays: null,
				daysInRun: 9,
				usedMm: 0
			},
			{
				start: '2005-02-10',
				end: '2005-02-10',
				source: 'detected',
				reason: null,
				status: 'setAside',
				keptReason: null,
				totalMm: 60,
				readingMm: 60,
				runDays: 30,
				nearChirpsMm: 0.3,
				runChirpsMm: 116,
				chirpsMm: null,
				outageDays: 30,
				daysInRun: 1,
				usedMm: 2.5
			}
		],
		skipped: ['Listed accumulation 1 Jan 2005 to 5 Jan 2005 overlaps another listed accumulation, so it is not spread.'],
		spreadWindows: 1,
		spreadDays: 21,
		spreadMm: 120
	};

	it('lists each window, what the run did with it, the totals and anything skipped', () => {
		expect([...accumulationLines(a)]).toEqual([
			'Multi-day rain accumulations',
			'Accumulations,spread over the days they cover',
			"Detected when,reading ≥ 20 mm after 3 to 7 blank days (a recorded 0 ends the run); CHIRPS ±1 day < 25 % of it; CHIRPS over the run ≥ 50 % of it; window = the run + the reading day; more than 7 blank days is an outage: a reading straight after it is set aside (CHIRPS over the outage's last 92 days)",
			'Start,End (reading day),Source,Reason,What the run did,Days in the run,Recorded total (mm),Reading (mm),Blank days before,CHIRPS around the reading (mm),CHIRPS over the run (mm),CHIRPS over the window (mm),Rain used from it (mm)',
			'2003-06-01,2003-06-21,detected,,spread by CHIRPS,21,120,120,20,1.5,90,91.5,120',
			'2004-07-01,2004-07-09,detected,thunderstorm,kept as recorded (settings),9,40,40,8,0,30,,0',
			'2005-02-10,2005-02-10,detected,,set aside as missing (read after an outage; CHIRPS fills its day),1,60,60,30,0.3,116,,2.5',
			'Windows spread,1',
			'Run days from a window,21',
			'Rain on them (mm),120',
			'"Listed accumulation 1 Jan 2005 to 5 Jan 2005 overlaps another listed accumulation, so it is not spread."'
		]);
	});

	it('says when there is nothing, no catchment rain, or the run predates the check', () => {
		expect([...accumulationLines({ ...a, windows: [], skipped: [], spreadWindows: 0, spreadDays: 0, spreadMm: 0 })].at(-1)).toBe('None detected or listed');
		expect([...accumulationLines(null)][1]).toBe('No catchment rain series');
		expect([...accumulationLines(undefined)][1]).toMatch(/before engine 0\.20\.0/);
	});

	it('a run saved before engine 1.84.0 counted zeros in the run too, and the line and the column say so', () => {
		const { blankOnly: _, ...old } = a.criteria;
		const lines = [...accumulationLines({ ...a, criteria: old as typeof a.criteria })];
		expect(lines[2]).toBe(
			'Detected when,reading ≥ 20 mm after ≥ 3 days of 0 or blank; CHIRPS ±1 day < 25 % of it; CHIRPS over the run ≥ 50 % of it; window ≤ 92 days + the reading day; blank stretches count up to 7 days; a longer one is an outage that ends the run and a reading straight after it is set aside'
		);
		expect(lines[3]).toContain(',Zero or blank days before,');
	});

	it('a run saved before engine 1.70.0 has no blank-day limit in its criteria, so the line leaves it out', () => {
		const { maxBlankDays: _, blankOnly: __, ...old } = a.criteria;
		const lines = [...accumulationLines({ ...a, criteria: old as typeof a.criteria })];
		expect(lines[2]).toBe('Detected when,reading ≥ 20 mm after ≥ 3 days of 0 or blank; CHIRPS ±1 day < 25 % of it; CHIRPS over the run ≥ 50 % of it; window ≤ 92 days + the reading day');
	});
});

describe('Reserve compliance block (engine ≥ 0.21.0)', () => {
	// Synthetic: two Octobers of 1.5 Mm³ natural flow, 70 % on the table's natural curve, 0.75 Mm³ required.
	const start = '2000-10-01';
	const days = 366 + 365;
	const natural = new Float64Array(days).fill(1.5e6 / 31);
	const impacted = natural.map((v, t) => (t < 31 ? v * 0.4 : v));
	const table = {
		siteNodeId: null,
		source: 'Synthetic, table 1',
		component: 'lowFlow' as const,
		unit: 'mcm' as const,
		points: [10, 50, 90],
		ewr: Array.from({ length: 12 }, () => [1.5, 1, 0.5]),
		naturalSource: 'table' as const,
		natural: Array.from({ length: 12 }, () => [3, 2, 1]),
		scale: 1
	};
	const report = assessSite(start, days, { table, nodeId: null, name: 'Outlet gauge', isOutlet: true, natural, impacted }).report;

	it('gives the provenance, the headline, the months of the year and each month', () => {
		const lines = [...ewrAssuranceLines([report])];
		expect(lines[0]).toBe('Reserve compliance by month (EWR rule tables)');
		expect(lines).toContain('Site,Outlet gauge,outlet');
		expect(lines).toContain('Source,"Synthetic, table 1"');
		expect(lines).toContain('Covers,low flows only');
		expect(lines).toContain("Natural-flow percentile from,the table's natural flows");
		expect(lines).toContain('% points,10,50,90');
		// 24 complete months; the first October (0.6 Mm³ < 0.75) is the only one short.
		expect(lines).toContain(`Months met,23,of,24,Met (%),${Number(((23 / 24) * 100).toPrecision(12))}`);
		expect(lines).toContain('Longest run of months not met,1');
		const header = lines.indexOf('Month,Complete years,Months met,Met (%),Deficit (m³),Mean required (Mm³),Mean simulated (Mm³),FDC points met');
		expect(header).toBeGreaterThan(0);
		expect(lines.slice(header + 1, header + 13).map((l) => l.split(',')[0])).toEqual(['Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep']);
		expect(lines[header + 1]!.split(',').slice(0, 4)).toEqual(['Oct', '2', '1', '50']);
		const detail = lines.findIndex((l) => l.startsWith('Year,Month,Water year'));
		const oct = lines[detail + 1]!.split(',');
		expect(oct.slice(0, 3)).toEqual(['2000', 'Oct', '2000/01']);
		expect(oct[8]).toBe('no');
		expect(Number(oct[9])).toBeCloseTo(150_000, 3);
		expect(lines.length).toBe(detail + 1 + 24);
	});

	it('adds the low flows and the high-flow components when the table has them (engine ≥ 0.33.0)', () => {
		const withBoth = {
			...table,
			component: 'total' as const,
			lowFlow: Array.from({ length: 12 }, () => [1, 0.6, 0.2]),
			highFlows: [{ label: 'Synthetic freshet', months: [10], peakM3s: 0.5, durationDays: 3, perYear: 1 }]
		};
		const r = assessSite(start, days, { table: withBoth, nodeId: null, name: 'Outlet gauge', isOutlet: true, natural, impacted }).report;
		const lines = [...ewrAssuranceLines([r])];
		// The first October (0.6 Mm³) is below the 0.75 total but above the 0.4 low flow.
		expect(lines).toContain('Low flows: months met,24,of,24,Met (%),100');
		expect(lines).toContain('Month,Complete years,Months met,Met (%),Deficit (m³),Mean required (Mm³),Mean simulated (Mm³),FDC points met,Low flows met (%)');
		const detail = lines.findIndex((l) => l.startsWith('Year,Month,Water year'));
		expect(lines[detail]!.endsWith('Low flow required (Mm³),Low flows met,High-flow part (Mm³)')).toBe(true);
		const oct = lines[detail + 1]!.split(',');
		expect(Number(oct[10])).toBeCloseTo(0.4, 9);
		expect(oct[11]).toBe('yes');
		expect(Number(oct[12])).toBeCloseTo(0.35, 9);
		// Natural ~0.56 m³/s all year stays above the 0.5 m³/s peak: one event a year from 1 October; the first
		// October's flow (40 %) is below it, so water year 2000 is not met.
		expect(lines).toContain('High flow,Synthetic freshet,peaks in,Oct,peak (m³/s),0.5,event days,3,per water year,1');
		expect(lines).toContain('Water years met,1,of,2,that had it naturally,Met (%),50,Water years assessed,2');
		expect(lines.slice(-2)).toEqual(['2000/01,1,0,1,no', '2001/02,1,1,1,yes']);
	});

	it('adds daily compliance, the EWR as %nMAR and the duration curves for the FDC overlay (engine ≥ 1.19.0, CR-29)', () => {
		const lines = [...ewrAssuranceLines([report])];
		// Every day of the first October is short (0.6 of 0.75 Mm³ spread evenly): 31 of the 730 days of complete months.
		const daily = lines.find((l) => l.startsWith("From daily data: days below the day's requirement"))!.split(',');
		expect(daily.slice(1, 5)).toEqual(['31', 'of', '730', 'Time not met (%)']);
		expect(Number(daily[5])).toBeCloseTo((100 * 31) / 730, 6);
		expect(Number(daily[7])).toBeCloseTo((100 * 0.15e6) / report.daily!.requiredM3, 6);
		const nmar = lines.find((l) => l.startsWith('EWR as % of natural MAR'))!.split(',');
		expect(Number(nmar[1])).toBeCloseTo((100 * report.ewrPctNmar!.ewrMcm) / report.ewrPctNmar!.naturalMarMcm, 9);
		const byDay = lines.indexOf('Month,Days assessed,Days not met,Time not met (%),Required (m³),Shortfall (m³),Volume not met (%)');
		expect(lines[byDay + 1]!.split(',').slice(0, 4)).toEqual(['Oct', '62', '31', '50']);
		const fdc = lines.indexOf('Month,% point,EWR (Mm³),Natural flow duration (Mm³),Simulated flow duration (Mm³),Met');
		expect(lines.slice(fdc + 1, fdc + 37).map((l) => l.split(',')[0])).toEqual(['Oct', 'Oct', 'Oct', 'Nov', 'Nov', 'Nov', 'Dec', 'Dec', 'Dec', 'Jan', 'Jan', 'Jan', 'Feb', 'Feb', 'Feb', 'Mar', 'Mar', 'Mar', 'Apr', 'Apr', 'Apr', 'May', 'May', 'May', 'Jun', 'Jun', 'Jun', 'Jul', 'Jul', 'Jul', 'Aug', 'Aug', 'Aug', 'Sep', 'Sep', 'Sep']);
		const oct10 = lines[fdc + 1]!.split(',');
		expect(oct10.slice(0, 3)).toEqual(['Oct', '10', '1.5']);
		expect(Number(oct10[3])).toBeCloseTo(1.5, 9);
		// A run before engine 1.19.0 has none of them.
		const old = structuredClone(report);
		delete old.daily;
		delete old.ewrPctNmar;
		for (const m of old.byMonth) {
			delete m.daily;
			for (const f of m.fdc) delete f.natural;
		}
		const oldLines = [...ewrAssuranceLines([old])];
		expect(oldLines.some((l) => /^(From daily data|EWR as %|Month,Days assessed|Month,% point)/.test(l))).toBe(false);
	});

	it("compares the run's natural MAR with the determination's only when the table records one (engine ≥ 1.11.0)", () => {
		expect([...ewrAssuranceLines([report])].some((l) => l.startsWith('Natural MAR'))).toBe(false);
		const r = assessSite(start, days, { table: { ...table, naturalMarMcm: 10 }, nodeId: null, name: 'Outlet gauge', isOutlet: true, natural, impacted }).report;
		const row = [...ewrAssuranceLines([r])].find((l) => l.startsWith('Natural MAR'))!.split(',');
		// Two complete water years of 365 days (the 731st day is a part month, left out) at 1.5 Mm³ / 31 days.
		const run = (365 * 1.5) / 31;
		expect(row.slice(0, 2)).toEqual(['Natural MAR (Mm³/a): run', expect.any(String)]);
		expect(Number(row[1])).toBeCloseTo(run, 9);
		expect(row.slice(2, 4)).toEqual(['determination', '10']);
		expect(Number(row[5])).toBeCloseTo((100 * (run - 10)) / 10, 9);
	});

	it('says when nothing was assessed, and is part of the summary sheet', () => {
		expect([...ewrAssuranceLines(undefined)]).toEqual([
			'Reserve compliance by month (EWR rule tables)',
			'Not assessed: no EWR rule table in the settings the run used (or a run made before engine 0.21.0)'
		]);
		const lines = [...summaryCsvLines(meta, { ...summary, ewrAssurance: [report] })];
		expect(lines).toContain('Reserve compliance by month (EWR rule tables)');
		expect(lines).toContain('Site,Outlet gauge,outlet');
	});
});

describe('plausibility checks block (engine ≥ 0.25.0)', () => {
	// Synthetic: two water years, 1 mm of station rain a day in the first and fallback (CHIRPS) rain in the
	// second; natural 10 000 m³/day, simulated outflow 6 000, a gauge reading 0.08 m³/s (6 912 m³/day).
	const start = Date.parse('2001-10-01T00:00:00Z') / 86_400_000;
	const days = 730;
	const station = Uint8Array.from({ length: days }, (_, t) => (t < 365 ? 1 : 0));
	const { checks } = plausibilityChecks({
		start,
		days,
		runoffModel: 'gr4j',
		naturalM3Day: new Array(days).fill(10_000),
		simulatedM3Day: new Array(days).fill(6_000),
		observed: { flow_observed_m3s: new Array(days).fill(0.08) },
		calibrationKind: 'flow_observed_m3s',
		scoredKind: 'flow_observed_m3s',
		excluded: new Uint8Array(days),
		damsM3Day: new Array(days).fill(1_000),
		landCoverM3Day: [],
		rainMm: new Array(days).fill(1),
		station,
		hasStation: true,
		ewrShortfall: Array.from({ length: days }, (_, t) => (t >= 365 && t < 465 ? -1 : 0)),
		reserve: [],
		areaKm2: 10
	});

	it('labels the flow double-mass check’s water years as the rest of the export does, 2001 → 2001/02', () => {
		const flowDoubleMass = {
			flowKind: 'flow_observed_m3s',
			wholeSlope: 0.1,
			segments: [{ fromWaterYear: 2001, toWaterYear: 2010, years: 10, days: 3650, slope: 0.1 }],
			breaks: [{ afterWaterYear: 2010, slopeBefore: 0.1, slopeAfter: 0.2, change: 1, pettittP: 0.01, bicGain: 9, simulatedSlopeBefore: 0.1, simulatedSlopeAfter: 0.1, unexplained: 1, unexplainedDry: 1, unexplainedWet: 1, hint: 'gauge' }],
			years: [{ waterYear: 2001, days: 365, rainMm: 500, observedMm: 50, simulatedMm: 55, ratio: 0.1, cumRainMm: 500, cumObservedMm: 50, cumSimulatedMm: 55 }],
			skippedYears: [2000]
		} as unknown as NonNullable<NonNullable<RunSummary['plausibility']>['flowDoubleMass']>;
		const lines = [...plausibilityLines({ ...checks!, flowDoubleMass })];
		const at = lines.indexOf('Double-mass check: observed flow vs rain');
		expect(lines[at + 4]).toBe('2001/02,2010/11,10,3650,0.1');
		expect(lines[at + 6]!.startsWith('2010/11,0.1,0.2,')).toBe(true);
		expect(lines[at + 8]!.startsWith('2001/02,365,500,')).toBe(true);
		expect(lines[at + 9]).toBe('Water years too short to judge,2000/01');
	});

	it('writes the dry season, each water year of the naturalised check, the rain-source split and the curves', () => {
		const lines = [...plausibilityLines(checks)];
		expect(lines[0]).toBe('Plausibility checks');
		// A constant record: every window ties, so the season starts in October.
		expect(lines[1]).toBe('Dry season (months),Oct Nov Dec Jan Feb Mar,lowest mean flow in the observed gauge');
		expect(lines).toContain('Record,observed gauge');
		expect(lines).toContain('Water years judged,2,failed,2');
		const y = lines.find((l) => l.startsWith('2001/02,365,'))!.split(',');
		expect(Number(y[2])).toBeCloseTo(3.65, 12); // N
		expect(Number(y[4])).toBeCloseTo(1.46, 12); // A = N − S
		expect(Number(y[5])).toBeCloseTo(0.365, 12); // dams
		expect(Number(y[7])).toBeCloseTo(1.095, 12); // use
		expect(Number(y[10])).toBeCloseTo(9.12, 9); // gap, % of N
		expect(y[12]).toBe('no');
		expect(lines).toContain('Good-rain years,1,365,0,0');
		expect(lines).toContain(`Fallback-rain years,1,365,100,${Number(((100 / 365) * 100).toPrecision(12))}`);
		expect(lines).toContain('2002/03,365,0,365,365,100,100,yes,100');
		// Two years are too few for the flow double-mass check.
		expect(lines).toContain('"Not checked: needs an observed flow record, rain and a catchment area, with at least 10 water years of 300+ days with both"');
		expect(lines).toContain('Runoff model,gr4j');
		expect(lines.some((l) => l.startsWith("Q90 on the calibration record's dry-season days,observed gauge,days,"))).toBe(true);
		expect(lines).toContain('Curve,On the days of,Days,Q1,Q2,Q5,Q10,Q20,Q30,Q40,Q50,Q60,Q70,Q75,Q80,Q85,Q90,Q95,Q98,Q99');
		expect(lines.filter((l) => l.startsWith('simulated outflow,'))).toHaveLength(3);
		// A constant record has no recession: the block says so.
		expect(lines).toContain('Recession diagnostics (−dQ/dt = a·Q^b on rain-free recession segments)');
		expect(lines).toContain('Record,observed gauge,segments,0,min. length (days),5,days dropped after the peak,1,allowed rise (m³/s),0,rain threshold (mm/day),1,−dQ/dt method,ETS');
		expect(lines).toContain('observed gauge,too few points to fit');
		expect(lines).toContain('simulated outflow,too few points to fit');
		expect(lines).toContain('Simulated recession agrees (indicative),"not judged (fewer than 8 segments, or no observed fit)"');
	});

	it('writes both recession fits and the comparison (engine ≥ 1.19.0)', () => {
		const lines = [
			...plausibilityLines({
				...checks,
				recession: {
					...checks.recession!,
					segments: [[3, 12]],
					observed: { a: 0.05, b: 1, points: 40, segments: 9, minQM3s: 0.1, maxQM3s: 9 },
					simulated: { a: 0.1, b: 1.2, points: 38, segments: 9, minQM3s: 0.1, maxQM3s: 8 },
					referenceFlowM3s: 1,
					observedRate: 0.05,
					simulatedRate: 0.1,
					rateRatio: 2,
					bDiff: 0.2,
					agrees: true
				}
			})
		];
		expect(lines).toContain('observed gauge,0.05,1,0.05,40,9');
		expect(lines).toContain('simulated outflow,0.1,1.2,0.1,38,9');
		expect(lines).toContain('Reference flow (m³/s),1,rate ratio (simulated ÷ observed),2,b difference (simulated − observed),0.2');
		expect(lines).toContain('Simulated recession agrees (indicative),yes');
	});

	it('writes the hydrological signatures of the scored record (engine ≥ 1.55.0)', () => {
		expect([...plausibilityLines(checks)]).toContain('Not computed: the run has no observed flow record');
		const obs = Array.from({ length: days }, (_, t) => 0.05 + 0.04 * Math.sin(t / 20) ** 2);
		const { checks: scored } = plausibilityChecks({
			start,
			days,
			runoffModel: 'gr4j',
			naturalM3Day: new Array(days).fill(10_000),
			simulatedM3Day: new Array(days).fill(6_000),
			observed: { flow_observed_m3s: obs },
			calibrationKind: 'flow_observed_m3s',
			scoredKind: 'flow_observed_m3s',
			excluded: new Uint8Array(days),
			damsM3Day: new Array(days).fill(1_000),
			landCoverM3Day: [],
			rainMm: null,
			station,
			hasStation: false,
			ewrShortfall: new Array(days).fill(0),
			reserve: [],
			areaKm2: 10,
			scored: { flowKind: 'flow_observed_m3s', site: { nodeId: 'H', name: 'Upper weir' }, observedM3s: obs, simulatedM3Day: obs.map((q) => q * 86_400), segmentMask: new Uint8Array(days) }
		});
		const lines = [...plausibilityLines(scored)];
		expect(lines).toContain('Hydrological signatures (the scored record against the simulated outflow on the same days)');
		expect(lines).toContain('Record,observed gauge,at,gauge Upper weir');
		expect(lines).toContain('Base-flow index,Parameters,Days,Stretches,Observed,Simulated,Difference (simulated − observed),Within ±0.15');
		const h = scored.signatures!.baseflow!.hughes!;
		expect(lines).toContain(`Hughes et al. (2003),α 0.995; β 0.5; 1 pass,730,1,${h.observed},${h.simulated},0,yes`);
		expect(lines.some((l) => l.startsWith('Eckhardt (2005),a 0.98; BFImax 0.25,730,1,'))).toBe(true);
		expect(lines.some((l) => l.startsWith('Low-flow FDC,Days,Observed Q70 (m³/s),Observed Q95 (m³/s)'))).toBe(true);
		expect(lines.some((l) => l.startsWith(',730,') && l.endsWith(',0,0,yes'))).toBe(true);
		expect(lines).toContain('Held-out recessions: not computed (no catchment rain)');
	});

	it('writes the held-out recessions, and says why a signature is not computed', () => {
		const heldOut: [number, number][] = [
			[20, 27],
			[50, 58]
		];
		const signatures = {
			flowKind: 'flow_logger_m3s' as const,
			baseflow: null,
			lowFlowFdc: null,
			recessionHoldout: {
				every: 3,
				segments: 7,
				heldOut,
				law: { a: 0.08, b: 1.1, points: 30, segments: 5, minQM3s: 0.01, maxQM3s: 2 },
				days: 15,
				modelSegments: 2,
				modelDays: 15,
				modelSkill: -0.25,
				lawSkill: 0.9,
				modelLogRmse: 0.4,
				lawLogRmse: 0.1,
				agrees: null
			}
		} as NonNullable<NonNullable<RunSummary['plausibility']>['signatures']>;
		const lines = [...plausibilityLines({ ...checks, signatures })];
		expect(lines).toContain('Record,logger,at,the outlet');
		expect(lines).toContain('Base-flow index: not computed (fewer than 365 scored days in stretches of 30+)');
		expect(lines).toContain('Low-flow FDC: not computed (fewer than 365 scored days)');
		expect(lines).toContain(
			'Held-out recessions,Segments,Held out (every nth),Held out,Days scored,Law a (other segments),Law b,"Skill, simulated","Skill, law","Log RMSE, simulated","Log RMSE, law",Simulated skill ≥ 0'
		);
		// Seven segments: under the eight the recession checks judge from, so not judged, whatever the skill.
		expect(lines).toContain(',7,3,2,15,0.08,1.1,-0.25,0.9,0.4,0.1,not judged (fewer than 8 segments)');
		const judged = [...plausibilityLines({ ...checks, signatures: { ...signatures, recessionHoldout: { ...signatures.recessionHoldout!, segments: 9, agrees: false, law: null } } })];
		expect(judged).toContain(',9,3,2,15,,,-0.25,0.9,0.4,0.1,no');
		// A run from engines 1.50.0–1.54.0 has no signatures key at all: the gate is its absence, not a version compare.
		expect([...plausibilityLines({ ...checks, signatures: undefined })]).toContain('Run made before engine 1.55.0: no hydrological signatures');
	});

	it('adds checks 1 and 4 for each gauge with a record of its own (engine ≥ 1.4.0), and nothing without one', () => {
		const without = [...plausibilityLines(checks)];
		expect(without.some((l) => l.startsWith('At gauge'))).toBe(false);
		const gauge = { nodeId: 'g1', name: 'Upper weir', flowKind: 'flow_logger_m3s' as const, naturalShare: 0.25, naturalised: checks.naturalised, lowFlow: null };
		const lines = [...plausibilityLines({ ...checks, gauges: [gauge] })];
		// The outlet's blocks are unchanged and come first.
		expect(lines.slice(0, without.length)).toEqual(without);
		const tail = lines.slice(without.length);
		expect(tail[1]).toBe('At gauge Upper weir,Share of the catchment natural flow above it (%),25');
		expect(tail).toContain('Natural flow vs observed flow + net abstraction');
		expect(tail).toContain('Water years judged,2,failed,2');
		expect(tail).toContain('Not computed: no dry season');
		// No fit on a run made before engine 1.90.0.
		expect(tail).toContain('Fit check (out of sample),Run made before engine 1.90.0: not computed');
	});

	it('writes each gauge record’s fit check (engine ≥ 1.90.0), never as the calibration score', () => {
		const gauge = { nodeId: 'g1', name: 'Upper weir', flowKind: 'flow_logger_m3s' as const, naturalShare: 0.25, naturalised: checks.naturalised, lowFlow: null };
		const lines = [...plausibilityLines({ ...checks, gauges: [{ ...gauge, fit: { days: 120, nse: 0.62, kge: null, pbias: -4.5 } }] })];
		expect(lines).toContain('Fit check (out of sample),Record,logger,Days,120,NSE,0.62,KGE,,PBIAS (%),-4.5');
		expect([...plausibilityLines({ ...checks, gauges: [{ ...gauge, fit: null }] })]).toContain('Fit check (out of sample),Not computed: no day of the record outside the excluded periods');
		// At a calibration location the run is fitted to the record: in sample, and said so; every location's, not only the headline's.
		const atSite = [...plausibilityLines({ ...checks, gauges: [{ ...gauge, fit: { days: 120, nse: 0.9, kge: 0.8, pbias: 1 } }] }, 'g1')];
		expect(atSite).toContain('Fit check (in sample at a calibration location),Record,logger,Days,120,NSE,0.9,KGE,0.8,PBIAS (%),1');
		expect(atSite.some((l) => l.startsWith('Fit check (out of sample)'))).toBe(false);
		const atOther = [...plausibilityLines({ ...checks, gauges: [{ ...gauge, fit: { days: 120, nse: 0.9, kge: 0.8, pbias: 1 } }] }, ['h0', 'g1'])];
		expect(atOther.some((l) => l.startsWith('Fit check (in sample at a calibration location)'))).toBe(true);
	});

	it('says what is missing, and is part of the summary sheet', () => {
		expect([...plausibilityLines(undefined)]).toEqual(['Plausibility checks', 'Run made before engine 0.25.0: no plausibility checks']);
		const none = [...plausibilityLines({ drySeason: null, naturalised: null, rainSource: null, flowDoubleMass: null, lowFlow: null })];
		expect(none).toContain('Dry season (months),none: no record covers every calendar month,');
		expect(none).toContain('Not checked: the run has no observed flow record');
		expect(none).toContain('Not checked: the run has no rainfall series');
		expect(none).toContain('Not computed: no dry season');
		expect(none).toContain('Run made before engine 1.19.0: no recession diagnostics');
		expect(none).toContain('Run made before engine 1.55.0: no hydrological signatures');
		expect([...plausibilityLines({ drySeason: null, naturalised: null, rainSource: null, flowDoubleMass: null, lowFlow: null, recession: null })]).toContain(
			'Not checked: needs an observed flow record and catchment rain'
		);
		const lines = [...summaryCsvLines(meta, { ...summary, plausibility: checks })];
		expect(lines).toContain('Plausibility checks');
		expect(lines).toContain('Water years judged,2,failed,2');
		expect([...summaryCsvLines(meta, summary)]).toContain('Run made before engine 0.25.0: no plausibility checks');
	});
});

describe('gapRainLines (engine ≥ 1.101.0, issue #604 R4-E)', () => {
	const gapRain = {
		product: 'chirpsThenEra5l',
		imergLate: true,
		chirpsDays: 40,
		tailFrom: '2026-10-20',
		products: [
			{ key: 'rain_era5l_mm', product: 'era5l', version: null, label: 'ERA5-Land', present: true, correction: { pooled: { factor: 1.12 } }, doubleMass: { breaks: [{ afterWaterYear: 2010, slopeBefore: 1.1, slopeAfter: 0.9 }] }, days: 12, rawMm: 30, mm: 33.6 },
			{ key: 'rain_imerg_late_mm~V07', product: 'imerg_late', version: 'V07', label: 'IMERG Late V07', present: true, correction: null, doubleMass: null, days: 3, rawMm: 5, mm: 5 }
		],
		segments: [
			{ from: '2026-01-05', to: '2026-01-16', product: 'era5l', version: null },
			{ from: '2026-10-20', to: '2026-10-22', product: 'imerg_late', version: 'V07' }
		]
	} as unknown as NonNullable<RunSummary['gapRain']>;

	it("dates the summary CSV's credits by the run's day in the project's zone, not UTC's (issue #860)", () => {
		// 23:30 UTC on 26 October: the 27th in Johannesburg (the default), still the 26th in St John's.
		const at = (timeZone?: string) =>
			[...summaryCsvLines({ ...meta, createdAt: '2026-10-26T23:30:00.000Z', ...(timeZone ? { timeZone } : {}) }, { ...summary, gapRain })].find((l) => l.includes('IMERG Late Precipitation'))!;
		expect(at()).toContain('accessed 2026-10-27,');
		expect(at('Africa/Johannesburg')).toContain('accessed 2026-10-27,');
		expect(at('America/St_Johns')).toContain('accessed 2026-10-26,');
	});

	it('lists the choice, each product, the days each filled with IMERG’s version, and the credits word for word', () => {
		const credits = runRainCredits({ summary: { gapRain } }, '2026-10-27');
		const rows = [...gapRainLines(gapRain, credits)].map((l) => splitCsv(l, ',')[0]!.cells);
		expect(rows[0]).toEqual(['Gap-filling products']);
		expect(rows[1]).toEqual(['Fills the catchment rain’s blank days', 'CHIRPS, then ERA5-Land where CHIRPS has none']);
		expect(rows[2]).toEqual(['IMERG Late for the recent days', 'yes, from 2026-10-20']);
		expect(rows.find((r) => r[0] === 'ERA5-Land')).toEqual(['ERA5-Land', 'yes', '12', '30', '33.6', '1.12', 'after 2010/11 (1.10 → 0.90)']);
		expect(rows.find((r) => r[0] === 'IMERG Late V07')!.slice(5)).toEqual(['', 'not checked']);
		expect(rows).toContainEqual(['2026-10-20', '2026-10-22', 'IMERG Late', 'V07']);
		expect(rows).toContainEqual(['Credit: ERA5-Land', copernicusEra5lNotice(2026)]);
		expect(rows.filter((r) => r[0] === 'Credit: IMERG Late')).toHaveLength(1);
	});

	it('the summary sheet has the block only on a run with a product, and the forecast block credits ECMWF only on its own source', () => {
		const forecast = { from: '2026-10-28', to: '2026-11-11', days: 15, lastObserved: '2026-10-27', rainMm: 20, outletEwrDaysAtRisk: 0, perFarm: [] } as unknown as NonNullable<RunSummary['forecast']>;
		expect([...forecastLines(forecast, 'ecmwf_ens')].map((l) => splitCsv(l, ',')[0]!.cells)[1]).toEqual(['Forecast rain from', 'the ECMWF ENS forecast (ECMWF open data, CC BY 4.0)']);
		expect([...forecastLines(forecast, 'chirps_gefs')].join('\n')).not.toContain('ECMWF');
		expect([...forecastLines(forecast)].join('\n')).not.toContain('Forecast rain from');
		// Some of its days an ECMWF feed's, the rest written over: the source is 'other', the credit still owed.
		expect([...forecastLines(forecast, 'other', true)].map((l) => splitCsv(l, ',')[0]!.cells)[1]).toEqual([
			'Forecast rain from',
			'the ECMWF ENS forecast on some days, the rest written over (ECMWF open data, CC BY 4.0)'
		]);
		expect([...forecastLines(forecast, 'other', false)].join('\n')).not.toContain('ECMWF');
	});
});

describe('et0CreditLines (issue #604 R5-E)', () => {
	const info = { used: true, dailyDays: 40, fallbackDays: 325, invalidDays: 0, first: '2026-08-01', last: '2026-09-09' };

	it('says how much of the run read the daily reference ET and credits each product it read, word for word', () => {
		const rows = et0CreditLines(info, runRainCredits({ et0Products: ['power_et0', 'agera5_et0'] }, '2026-10-30')).map((l) => splitCsv(l, ',')[0]!.cells);
		expect(rows[0]).toEqual(['Daily reference evapotranspiration']);
		expect(rows[1]).toEqual(['Days from the daily series', '40']);
		expect(rows[2]).toEqual(['First and last such day', '2026-08-01 … 2026-09-09']);
		expect(rows).toContainEqual(['Credit: AgERA5 reference evapotranspiration', copernicusEra5lNotice(2026)]);
		expect(rows.filter((r) => r[0] === 'Credit: AgERA5 reference evapotranspiration')).toHaveLength(2);
		expect(rows.at(-1)![0]).toBe('Credit: NASA POWER reference evapotranspiration');
		expect(rows.at(-1)!.join(',')).toBe(
			'Credit: NASA POWER reference evapotranspiration,NASA Prediction of Worldwide Energy Resources (POWER) Project, CC BY 4.0; FAO-56 Penman-Monteith reference evapotranspiration computed by us from its daily meteorology'
		);
	});

	it('is empty when the run owes no reference ET credit (none recorded, or only rain products)', () => {
		expect(et0CreditLines(info, [])).toEqual([]);
		expect(et0CreditLines(undefined, runRainCredits({ et0Products: [] }, '2026-10-30'))).toEqual([]);
	});
});
