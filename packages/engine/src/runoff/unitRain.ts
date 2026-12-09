// Per-unit rain (engine ≥ 1.78.0, issue #482, docs/model.md §2.4h): each
// land unit (a farm with an area) runs GR4J on its own daily rain, with the
// one parameter set and the catchment PE, and its runoff is its local inflow.
// Since engine 1.109.0 (issue #658) this is the only flow generation method
// (Fragmentation, one run on the catchment rain split by share, is retired). This module builds
// each unit's rain (the forcing rule) and runs GR4J per unit; ./simulate.ts
// (runs, firm yield) and ../calibrate/calibrate.ts (each evaluation) call it.
//
// The rule, per unit, picks one record and a chain of fallbacks for the days
// it has no value:
//   1. unitGauge:  rain_catchment_mm@u, then its CHIRPS (levelled), then 2's
//                  scaled gauge, then the catchment's rain × the MAP ratio;
//   2. gaugeMap:   the catchment gauge × clamp(unit MAP ÷ gauge MAP), then its
//                  CHIRPS (levelled), then the catchment's rain × the ratio;
//   3. unitChirps: rain_chirps_mm@u × clamp(unit MAP ÷ its mean annual) (or
//                  the catchment's §2.4b factors, or raw), then the catchment's rain;
//   4. catchment:  the catchment forcing exactly as without per-unit rain,
//                  × settings.arealRain (which applies to rule 4 only).
// Days after the record fall to the forecast through the catchment's rain:
// × the MAP ratio (rule 2's) or × 1, except that a CHIRPS-GEFS forecast
// (ModelInput.forecastRainSource 'chirps_gefs', engine ≥ 1.85.0) takes the
// unit's own CHIRPS level instead, so a unit levelled from CHIRPS has no step
// where the forecast starts.
//
// With settings.unitRain.reference (engine ≥ 1.80.0, issue #500) every
// unit's CHIRPS is levelled instead by 12 monthly factors fitted at one
// reference gauge against the CHIRPS cell nearest the reference unit's
// centre, then (engine ≥ 1.85.0) × k_unit = clamp(unit MAP ÷ the unit's mean
// annual CHIRPS × factor), so its long-term yearly total is its MAP.
//
// Every factor here is clamped to 0.25–4 and warns past it; one whose own
// value lies outside 0.5–2 warns too, unchanged (engine ≥ 1.85.0). A unit
// whose CHIRPS totals 0 mm in every complete year is unusable: not read, its
// days fall to the next link, with a warning (engine ≥ 1.85.0).
//
// A land unit with a rainfall station (settings.rainStations.units[id],
// engine ≥ 1.91.0, issue #553, docs/model.md §2.4i) takes rule 'station'
// instead: the station × clamp(unit MAP ÷ station MAP) on the station's days,
// then its patching priority (engine ≥ 1.105.0, issue #612: other stations ×
// their own unit MAP ÷ station MAP, and its own CHIRPS × the unit's pairing
// factors, as is; default [CHIRPS]) on the others, then its own forecast,
// then the catchment forcing (× 1). ./stationForcing.ts has
// the rule; a unit without a station keeps the chain above, bit for bit.
import { dayText, fromEpochDay, monthOfEpochDay, toEpochDay, waterYearIndex } from '../calendar';
import {
	resolveUnitRain,
	AREAL_RAIN_FACTOR_MAX,
	AREAL_RAIN_FACTOR_MIN,
	AREAL_RAIN_FACTOR_WARN_MAX,
	AREAL_RAIN_FACTOR_WARN_MIN,
	arealRainFactors,
	outsideArealRainBand,
	DEFAULT_UNIT_MAP_PERIOD,
	MAP_MM_MAX,
	referenceCellSeriesKey,
	MAP_MM_MIN,
	unitForecastSeriesKey,
	unitImergSeriesKey,
	unitRainSeriesKey,
	type DailySeries,
	type ModelInput,
	type NetworkNode,
	type ProjectSettings,
	type SeriesKind,
	type UnitChirpsCorrection,
	type UnitChirpsLevel,
	type UnitRainReferenceFit,
	type UnitRainReferenceMonth,
	type UnitRainRule,
	type UnitRainSettings,
	type UnitRainSummary,
	type UnitRainUnit,
	type UnitSatelliteSummary
} from '../project';
import { CHIRPS_FACTOR_MIN_DAYS, CHIRPS_FACTOR_MIN_MM, chirpsFactorOn, type ChirpsCorrection } from '../rain';
import { cmpStr } from '../order';
import { gr4j } from './gr4j';
import type { LocationAssignment } from '../calibrate/locations';
import type { Gr4jParams } from './params';
import { simulateRunoff, type RunoffForcing, type RunoffTrace } from './simulate';
import { isLandUnit, MM_KM2_TO_M3 } from './area';
import { chirpsMeanAnnual, UNIT_MAP_MIN_YEARS } from './chirpsMean';
import { recipeLevel } from './unitRainFingerprint';
import { satelliteWarnings, unitSatellite, unitSatelliteSeries } from './satelliteRain';
import { checkedReferenceGauge, checkedUnitGauge, unitGaugeCheckWarnings } from './unitGaugeChecks';
import {
	alignReadings,
	catchmentStationPlan,
	catchmentStationReferenceRecord,
	idlePatchWarnings,
	patchLinks,
	patchUses,
	recipePairing,
	recipePatch,
	setAsideInWindow,
	STATION_DAY_SOURCE,
	stationAreaDays,
	stationContext,
	unitStationRecipe,
	type StationContext,
	type UnitStationRecipe
} from './stationForcing';
import type { RainStationInputs, StationAreaForcing, UnitRainZoneSummary } from '../project';
import { warn } from '../warningCodes';

export { isLandUnit, perUnitAreaKm2 } from './area';
export { chirpsMeanAnnual, UNIT_MAP_MIN_YEARS } from './chirpsMean';
export * from './unitRainFingerprint';

/** The source codes of a unit's day (UnitForcing.source): which link of the chain gave its rain. */
export const UNIT_RAIN_SOURCE = { unitGauge: 0, gaugeMap: 1, unitChirps: 2, catchment: 3, forecast: 4, station: 5, stationChirps: 6, stationPatch: 7 } as const;

/**
 * A unit's rule and factors, fixed for a run: everything about its forcing
 * that reads the whole stored record (which records it has, the CHIRPS MAP
 * factor) rather than the run's days. A model-state snapshot pins them, as it
 * pins the CHIRPS bias factors, so a resumed run levels the rain as the
 * capture run did.
 */
export interface UnitRainRecipe {
	nodeId: string;
	rule: UnitRainRule;
	hasGauge: boolean;
	gaugeMapFactor: number | null;
	gaugeMapOwnFactor: number | null;
	gaugeMapClamped: boolean;
	/** gaugeMapOwnFactor lies outside the soft band 0.5–2 (engine ≥ 1.85.0). */
	gaugeMapOutsideBand: boolean;
	chirps: UnitChirpsLevel | null;
	/** Rule 'station' (engine ≥ 1.91.0, §2.4i): the unit's station, its ratio and the pairing's factors; absent on the other rules. */
	station?: UnitStationRecipe;
	/**
	 * The unit's CHIRPS driver (settings.unitRain.chirpsUnits, engine ≥ 1.114.0): rule 'unitChirps' whatever other
	 * records it has, its CHIRPS corrected against the reference gauge (`bias`) or never (`raw`). Absent when it has
	 * none, or when the choice couldn't apply (a station, or no usable CHIRPS).
	 */
	chirpsChoice?: UnitChirpsCorrection;
}

/** One land unit's daily forcing over the run. */
export interface UnitForcing {
	/** Index of the node in input.model.nodes. */
	node: number;
	nodeId: string;
	name: string;
	areaKm2: number;
	mapMm: number | null;
	mapSource: string | null;
	recipe: UnitRainRecipe;
	/** Rain GR4J runs on, mm/day, never negative (0 on a day with none). */
	rainMm: Float64Array;
	/** Rule 4 with an areal correction: the rain before it; absent otherwise. */
	rainBeforeArealMm?: Float64Array;
	/** Rule 'station' (engine ≥ 1.105.0, issue #612): the index in the unit's patching priority of the source that gave a stationPatch or stationChirps day; −1 on the others. Absent on the other rules. */
	patchIndex?: Int8Array;
	/** UNIT_RAIN_SOURCE of each day's rain; NaN where it had none. */
	source: Float64Array;
	/** Its satellite rain when it isn't CHIRPS (engine ≥ 1.126.0, issue #1007); absent = CHIRPS. */
	satellite?: UnitSatelliteSummary;
	/** Its IMERG as read on each run day (null where none), when its satellite rain read IMERG; absent otherwise. */
	imergRaw?: (number | null)[];
}

/** What the per-unit forcing reads from a prepared run. */
export interface UnitRainContext {
	/** The run's merged settings: the unit gauge and reference gauge checks read the catchment's rain-check settings (issue #500 decisions 1c, 6). */
	settings: ProjectSettings;
	series: ModelInput['series'];
	nodes: readonly NetworkNode[];
	startDate: string;
	days: number;
	aligned: (kind: SeriesKind) => (number | null)[];
	/** The catchment's §2.4b CHIRPS correction (prepareRun's), for a unit's CHIRPS without a MAP. */
	chirpsCorrection: ChirpsCorrection | null;
	/** The run's historical days (before a forecast tail); counts and warnings read only these. */
	historyDays?: number;
	/** ModelInput.forecastRainSource: 'chirps_gefs' levels each unit's forecast days as its CHIRPS. */
	forecastRainSource?: ModelInput['forecastRainSource'];
	/** The run's station records and pairings (prepareRun's, engine ≥ 1.91.0); built from `stationInputs` when absent. */
	stations?: StationContext | null;
	/** ModelInput.stations, for a context built here. */
	stationInputs?: RainStationInputs | null;
}

/** The run's station context, or one built from the context's inputs; null without settings.rainStations. */
function stationsOf(ctx: Omit<UnitRainContext, 'aligned' | 'days' | 'startDate'>, warnings: string[]): StationContext | null {
	if (ctx.stations) return ctx.stations;
	if (!ctx.settings.rainStations) return null;
	return (ctx.stations = stationContext({ settings: ctx.settings, series: ctx.series, stations: ctx.stationInputs, nodes: ctx.nodes }, warnings));
}

const clampFactor = (k: number) => Math.min(AREAL_RAIN_FACTOR_MAX, Math.max(AREAL_RAIN_FACTOR_MIN, k));
const usableMap = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= MAP_MM_MIN && v <= MAP_MM_MAX ? v : null);
/** A rain reading: finite and not negative (a negative value is a no-data code). */
const reading = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const hasReading = (s: DailySeries | undefined): boolean => !!s && s.values.some(reading);
const fmt = (k: number) => (Math.round(k * 1000) / 1000).toString();
const BAND = `${AREAL_RAIN_FACTOR_WARN_MIN}–${AREAL_RAIN_FACTOR_WARN_MAX}`;
const CLAMP = `${AREAL_RAIN_FACTOR_MIN}–${AREAL_RAIN_FACTOR_MAX}`;
/** The warning for a factor past the clamp (clamped) or, inside it, past the soft band (unchanged); null within the band. */
const factorWarning = (what: string, own: number, used: number, how: string): string | null =>
	used !== own
		? `${what} is ${fmt(own)} (${how}), outside ${CLAMP}; using ${fmt(used)} (clamped)`
		: outsideArealRainBand(own)
			? `${what} is ${fmt(own)} (${how}), outside ${BAND}: used as it is, but check the records it comes from`
			: null;

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The reference gauge's 12 monthly factors (engine ≥ 1.80.0, issue #500,
 * docs/model.md §2.4h *Reference gauge*), with the warnings a run gives about
 * them; null when the setting has no reference, or its unit is not a land
 * unit of the model (that warns, and the units' CHIRPS is levelled as without
 * it). Each calendar month's factor is Σ gauge ÷ Σ CHIRPS over the days both
 * the gauge (settings.unitRain.reference.gauge) and the cell
 * (`rain_chirps_cell_mm@<unit>`) have a reading, over their whole stored
 * records; it needs §2.4b's 90 shared days and 50 mm of CHIRPS, else it is 1
 * (with a warning), and is clamped to 0.25–4. Pinned factors replace the fit's.
 * `checkedGauge` is the gauge's checked record (./unitGaugeChecks.ts
 * checkedReferenceGauge, issue #500 decision 1c): days the checks set aside
 * and accumulation windows (as §2.4b leaves them out) are left out. Without it (undefined)
 * the gauge is read as stored, and the fit says so (gaugeChecked false).
 */
export function referenceFit(
	u: UnitRainSettings | null | undefined,
	series: ModelInput['series'],
	nodes: readonly NetworkNode[],
	warnings: string[],
	checkedGauge?: DailySeries | null
): UnitRainReferenceFit | null {
	const ref = u?.reference;
	if (!ref) return null;
	const node = nodes.find((n) => n.id === ref.unitId);
	if (!node || !isLandUnit(node)) {
		warnings.push(
			`unit rain: the reference unit (${node ? `"${node.name}"` : ref.unitId}) is not a unit with land, so it has no CHIRPS cell to fit the reference factors on: each unit's CHIRPS is levelled as without a reference`
		);
		return null;
	}
	const all = series as Record<string, DailySeries | undefined>;
	const cellKey = referenceCellSeriesKey(ref.unitId);
	const gauge = checkedGauge !== undefined ? (checkedGauge ?? undefined) : all[ref.gauge];
	const cell = all[cellKey];
	const n = new Array<number>(12).fill(0);
	const g = new Array<number>(12).fill(0);
	const c = new Array<number>(12).fill(0);
	if (gauge && cell) {
		const g0 = toEpochDay(gauge.startDate);
		const c0 = toEpochDay(cell.startDate);
		// Day by day over the cell's record, in date order.
		for (let i = 0; i < cell.values.length; i++) {
			const cv = cell.values[i];
			if (!reading(cv)) continue;
			const day = c0 + i;
			const gv = gauge.values[day - g0];
			if (day - g0 < 0 || !reading(gv)) continue;
			const m = monthOfEpochDay(day) - 1;
			n[m]!++;
			g[m]! += gv;
			c[m]! += cv;
		}
	}
	const pinned = Array.isArray(ref.pinnedFactors) && ref.pinnedFactors.length === 12 ? ref.pinnedFactors : null;
	const months: UnitRainReferenceMonth[] = n.map((days, m) => {
		const fitted = days >= CHIRPS_FACTOR_MIN_DAYS && c[m]! >= CHIRPS_FACTOR_MIN_MM;
		const own = fitted ? g[m]! / c[m]! : null;
		const factor = pinned ? pinned[m]! : own === null ? 1 : clampFactor(own);
		const outsideBand = !pinned && own !== null && outsideArealRainBand(own);
		return { month: m + 1, sharedDays: days, gaugeMm: g[m]!, chirpsMm: c[m]!, ownFactor: own, factor, clamped: !pinned && own !== null && factor !== own, fitted, outsideBand };
	});
	const unitName = node.name;
	if (!pinned) {
		const short = months.filter((x) => !x.fitted);
		if (short.length) {
			const none = !gauge ? `there is no ${ref.gauge} series` : !cell ? `there is no CHIRPS at the reference unit's cell (${cellKey})` : null;
			warnings.push(
				`unit rain: the reference gauge (${ref.gauge}) and the CHIRPS cell of "${unitName}" have too little in common in ${short.length === 12 ? 'every month' : short.map((x) => MONTH_NAMES[x.month - 1]).join(', ')} (fewer than ${CHIRPS_FACTOR_MIN_DAYS} shared days, or under ${CHIRPS_FACTOR_MIN_MM} mm of CHIRPS on them)${none ? `: ${none}` : ''}, so ${short.length === 1 ? 'that month’s factor is' : 'those months’ factors are'} 1`
			);
		}
		for (const x of months) {
			const w = x.ownFactor === null ? null : factorWarning(`unit rain: the reference factor for ${MONTH_NAMES[x.month - 1]}`, x.ownFactor, x.factor, `${Math.round(x.gaugeMm)} ÷ ${Math.round(x.chirpsMm)} mm`);
			if (w) warnings.push(w);
		}
	}
	return { gauge: ref.gauge, unitId: ref.unitId, unitName, mapMm: usableMap(node.mapMm), cellKey, cellReason: 'referenceUnitCentre', gaugeChecked: checkedGauge !== undefined, pinned: !!pinned, months };
}

/**
 * The reference gauge's checked record (checkedReferenceGauge), except that
 * under a catchment station (engine ≥ 1.91.0, §2.4i) `rain_catchment_mm` is
 * the catchment rain the run reads, station × the catchment ratio
 * (catchmentStationReferenceRecord), not the stored gauge, which the run
 * doesn't read.
 */
export function referenceGaugeRecord(settings: ProjectSettings, series: ModelInput['series'], gauge: string, stations: StationContext | null | undefined): DailySeries | null {
	if (gauge === 'rain_catchment_mm' && stations) {
		const rec = catchmentStationReferenceRecord(stations);
		if (rec) return rec;
	}
	return checkedReferenceGauge(settings, series, gauge);
}

/** The catchment's station plan of a run's station context, without its warnings (the run gave them once); null without one. */
const catchmentStationPlanOf = (sc: StationContext | null) => (sc ? catchmentStationPlan(sc, []) : null);

/** The catchment's §2.4b monthly factors exist: mode 'monthly' and some month has one. */
const biasExists = (c: ChirpsCorrection | null): boolean => !!c && c.mode === 'monthly' && c.months.some((m) => m.factor !== null);

/**
 * Each land unit's rule and factors (node-id order), with the warnings a run
 * gives about them; null when the model has no land unit (that warns). `pinned` (a resumed run) replaces a unit's recipe
 * computed from the input.
 */
export function unitRainRecipes(
	ctx: Omit<UnitRainContext, 'aligned' | 'days' | 'startDate'>,
	warnings: string[],
	pinned?: readonly UnitRainRecipe[],
	fit?: { reference: UnitRainReferenceFit | null }
): UnitRainRecipe[] | null {
	// Per unit is the only method (engine ≥ 1.109.0): a setting not resolved yet (absent, null, the retired `catchment`) runs it too.
	const u = ctx.settings.unitRain?.mode === 'perUnit' ? ctx.settings.unitRain : resolveUnitRain(ctx.settings.unitRain, []);
	const units = ctx.nodes.filter(isLandUnit).sort((a, b) => cmpStr(a.id, b.id));
	if (!units.length) {
		warnings.push('No unit has an area, so there is no unit to make runoff on its own rain: GR4J runs once on the catchment rain');
		return null;
	}
	const series = ctx.series;
	// Rule 2's catchment gauge rain: under a catchment station (engine ≥ 1.91.0, §2.4i) the station is the catchment rain.
	const stationPlan = ctx.settings.rainStations?.catchment ? catchmentStationPlanOf(stationsOf(ctx, warnings)) : null;
	const gaugeRain = stationPlan ? hasReading(stationPlan.record) : hasReading(series.rain_catchment_mm);
	// Rule 2's denominator is the MAP level the catchment rain is at. Under a catchment station (engine ≥ 1.91.0, §2.4i)
	// that rain is station × r, so its level is the station's MAP × r (the catchment MAP when scaled and unclamped),
	// not settings.unitRain.gaugeMapMm, which still switches rule 2 on; without the station's MAP the level is unknown,
	// and rule 2 doesn't apply.
	const setGaugeMap = usableMap(u.gaugeMapMm);
	const gaugeMap = stationPlan ? (setGaugeMap !== null && stationPlan.stationMap.mapMm !== null ? stationPlan.stationMap.mapMm * stationPlan.ratio.ratio : null) : setGaugeMap;
	const period = u.mapPeriod ?? DEFAULT_UNIT_MAP_PERIOD;
	const bias = biasExists(ctx.chirpsCorrection);
	const reference = referenceFit(u, series, ctx.nodes, warnings, u.reference ? referenceGaugeRecord(ctx.settings, series, u.reference.gauge, ctx.settings.rainStations?.catchment ? stationsOf(ctx, warnings) : null) : undefined);
	if (fit) fit.reference = reference;
	const refFactors = reference ? reference.months.map((x) => x.factor) : null;
	const assigned = ctx.settings.rainStations?.units ?? null;
	const choices = u.chirpsUnits ?? null;
	return units.map((n) => {
		const pin = pinned?.find((p) => p.nodeId === n.id);
		if (pin) return structuredClone(pin);
		const unit = `unit rain: "${n.name}"`;
		// Rule 'station' (engine ≥ 1.91.0, §2.4i): a unit with a station whose record the input holds.
		const a = assigned?.[n.id];
		// Its CHIRPS driver (engine ≥ 1.114.0): a station assigned to the unit takes precedence (the API refuses both).
		const c = choices?.[n.id]?.correction;
		const asked: UnitChirpsCorrection | null = c === 'bias' || c === 'raw' ? c : null;
		if (asked && a) warnings.push(`${unit}: it has both a rainfall station and CHIRPS as its driver, so the CHIRPS choice is ignored`);
		const choice = a ? null : asked;
		const sc = a ? stationsOf(ctx, warnings) : null;
		const station = a && sc ? unitStationRecipe(sc, n, a, warnings) : null;
		if (station) return { nodeId: n.id, rule: 'station' as const, hasGauge: false, gaugeMapFactor: null, gaugeMapOwnFactor: null, gaugeMapClamped: false, gaugeMapOutsideBand: false, chirps: null, station };
		const map = usableMap(n.mapMm);
		const hasGauge = hasReading(series[unitRainSeriesKey('rain_catchment_mm', n.id)]);
		// Its satellite rain (engine ≥ 1.126.0, issue #1007): CHIRPS, or IMERG or a combination where it chose one.
		const chirpsSeries = unitSatelliteSeries(ctx.settings, series, n.id);
		// Rule 2's ratio, whenever its conditions hold: it also scales the catchment rain and forecast filling the unit's gaps.
		let gaugeMapFactor: number | null = null;
		let gaugeMapOwnFactor: number | null = null;
		let gaugeMapClamped = false;
		let gaugeMapOutsideBand = false;
		if (gaugeMap !== null && map !== null && gaugeRain) {
			gaugeMapOwnFactor = map / gaugeMap;
			gaugeMapFactor = clampFactor(gaugeMapOwnFactor);
			gaugeMapClamped = gaugeMapFactor !== gaugeMapOwnFactor;
			gaugeMapOutsideBand = outsideArealRainBand(gaugeMapOwnFactor);
			const w = factorWarning(`${unit}: its MAP ÷ the gauge's MAP`, gaugeMapOwnFactor, gaugeMapFactor, `${map} ÷ ${gaugeMap} mm`);
			if (w) warnings.push(w);
		}
		let chirps: UnitChirpsLevel | null = null;
		const tooFew = (mean: { years: number[]; inPeriod: boolean }, what: string) => {
			if (mean.inPeriod) return;
			const span = `${mean.years[0]}–${mean.years[mean.years.length - 1]}`;
			warnings.push(
				`${unit}: its CHIRPS has fewer than ${UNIT_MAP_MIN_YEARS} complete calendar years in the MAP period ${dayText(period.start)} to ${dayText(period.end)}, so ${what} averages every complete year of the record (${mean.years.length}, ${span}${mean.years.length < UNIT_MAP_MIN_YEARS ? `, still fewer than ${UNIT_MAP_MIN_YEARS}` : ''})`
			);
		};
		if (hasReading(chirpsSeries)) {
			// Its raw mean annual rain, for the 0 mm test (decision 7a): complete years that all total 0 mm mean a broken record, not a desert.
			const raw = chirpsMeanAnnual(chirpsSeries!, period);
			if (raw && raw.meanAnnualMm === 0) {
				chirps = { source: 'unusable', meanAnnualMm: 0, years: raw.years };
				warnings.push(
					`${unit}: its CHIRPS totals 0 mm in every complete calendar year (${raw.years.length}, ${raw.years[0]}–${raw.years[raw.years.length - 1]}), which looks broken: it is not used, and the unit's days fall to the next source of its rule`
				);
			} else if (choice !== 'raw' && reference && refFactors) {
				// The reference factors set the season's shape, then k_unit its level: the unit's MAP ÷ its mean annual CHIRPS × factor
				// (§2.4h, decision 1a), after the factors so a clamped or defaulted month is made up in the yearly total. Without a
				// MAP, or without a complete year to average, the factors alone (kUnit null): there is no level to rescale to.
				let kUnit: Extract<UnitChirpsLevel, { source: 'reference' }>['kUnit'] = null;
				const mean = map !== null ? chirpsMeanAnnual(chirpsSeries!, period, (day) => refFactors[monthOfEpochDay(day) - 1]!) : null;
				if (map !== null && mean && mean.meanAnnualMm > 0) {
					const own = map / mean.meanAnnualMm;
					const factor = clampFactor(own);
					kUnit = { factor, ownFactor: own, clamped: factor !== own, outsideBand: outsideArealRainBand(own), meanAnnualMm: mean.meanAnnualMm, years: mean.years, inPeriod: mean.inPeriod };
					tooFew(mean, 'its k_unit');
					const w = factorWarning(`${unit}: its k_unit (its MAP ÷ its mean annual CHIRPS × the reference factors)`, own, factor, `${map} ÷ ${Math.round(mean.meanAnnualMm)} mm`);
					if (w) warnings.push(w);
				} else if (map === null) warnings.push(`${unit}: it has no MAP, so its CHIRPS takes the reference factors without k_unit to level it`);
				else warnings.push(`${unit}: its CHIRPS has no complete calendar year to compare its MAP with, so it takes the reference factors without k_unit to level it`);
				chirps = { source: 'reference', factors: [...refFactors], kUnit };
			} else if (choice === 'bias' && bias && map !== null) {
				// CHIRPS, bias-corrected, as the unit's driver (engine ≥ 1.114.0) with no reference gauge: the catchment's §2.4b
				// factors set the season's shape and bias, then k_unit its level, as the reference's do (clamp(unit MAP ÷ the
				// mean annual of CHIRPS × the §2.4b factor of each day)). Without a complete year, the factors alone.
				const mean = chirpsMeanAnnual(chirpsSeries!, period, (day) => chirpsFactorOn(ctx.chirpsCorrection, day) ?? 1);
				if (mean && mean.meanAnnualMm > 0) {
					const own = map / mean.meanAnnualMm;
					const factor = clampFactor(own);
					chirps = { source: 'bias', kUnit: { factor, ownFactor: own, clamped: factor !== own, outsideBand: outsideArealRainBand(own), meanAnnualMm: mean.meanAnnualMm, years: mean.years, inPeriod: mean.inPeriod } };
					tooFew(mean, 'its k_unit');
					const w = factorWarning(`${unit}: its k_unit (its MAP ÷ its mean annual CHIRPS × the catchment's bias factors)`, own, factor, `${map} ÷ ${Math.round(mean.meanAnnualMm)} mm`);
					if (w) warnings.push(w);
				} else {
					chirps = { source: 'bias' };
					warnings.push(`${unit}: its CHIRPS has no complete calendar year to compare its MAP with, so it takes the catchment's bias factors without k_unit to level it`);
				}
			} else {
				const mean = map !== null ? raw : null;
				if (map !== null && mean && mean.meanAnnualMm > 0) {
					const own = map / mean.meanAnnualMm;
					const factor = clampFactor(own);
					chirps = { source: 'map', factor, ownFactor: own, clamped: factor !== own, outsideBand: outsideArealRainBand(own), meanAnnualMm: mean.meanAnnualMm, years: mean.years, inPeriod: mean.inPeriod };
					tooFew(mean, 'its MAP factor');
					const w = factorWarning(`${unit}: its MAP ÷ its CHIRPS mean annual rain`, own, factor, `${map} ÷ ${Math.round(mean.meanAnnualMm)} mm`);
					if (w) warnings.push(w);
				} else {
					if (map !== null) warnings.push(`${unit}: its CHIRPS has no complete calendar year with rain to compare its MAP with, so the MAP doesn't level it`);
					// Raw CHIRPS as its driver (engine ≥ 1.114.0) is never bias-corrected, not even by the catchment's §2.4b factors.
					const useBias = bias && choice !== 'raw';
					chirps = useBias ? { source: 'bias' } : { source: 'raw' };
					if (!useBias)
						warnings.push(
							`${unit}: its CHIRPS runs raw: ${map !== null ? 'its MAP can’t level it' : 'it has no MAP to level it'}${choice === 'raw' ? ', and its driver is raw CHIRPS, which is never bias-corrected' : ' and the catchment has no CHIRPS bias factors (§2.4b) to correct it with'}`
						);
				}
			}
		}
		const hasChirps = chirps !== null && chirps.source !== 'unusable';
		// CHIRPS as the unit's driver (engine ≥ 1.114.0, §2.4h): rule 3 whatever other records the unit has, its own gauge
		// not read. Bias-corrected with no point record to correct it against runs raw levelled to its MAP (the operator,
		// 2026-11-03). Without usable CHIRPS the choice can't apply, and the unit runs on the rule it would without it.
		if (choice && hasChirps) {
			if (choice === 'bias' && chirps!.source === 'map')
				warnings.push(
					`${unit}: its driver is CHIRPS, bias-corrected, but there is no point rainfall record to correct it against (no reference gauge, and the catchment has no CHIRPS bias factors), so it runs on its raw CHIRPS levelled to its MAP (× ${fmt(chirps!.factor)})`
				);
			return { nodeId: n.id, rule: 'unitChirps' as const, hasGauge: false, gaugeMapFactor, gaugeMapOwnFactor, gaugeMapClamped, gaugeMapOutsideBand, chirps, chirpsChoice: choice };
		}
		if (choice)
			warnings.push(
				`${unit}: its driver is CHIRPS (${choice === 'bias' ? 'bias-corrected' : 'raw'}), but it has no ${chirps?.source === 'unusable' ? 'usable CHIRPS' : 'CHIRPS series of its own'}, so it runs on the rain it would without the choice`
			);
		// An unusable CHIRPS (decision 7a) is skipped: a unit with nothing else falls to rule 4, the catchment rain.
		const rule: UnitRainRule = hasGauge ? 'unitGauge' : gaugeMapFactor !== null ? 'gaugeMap' : hasChirps ? 'unitChirps' : 'catchment';
		if (rule === 'catchment')
			warnings.push(
				chirps?.source === 'unusable'
					? `${unit} has no usable rain of its own (its CHIRPS totals 0 mm, no rain gauge of its own, and no MAP to scale the catchment gauge by): it runs on the catchment rain${ctx.settings.arealRain ? ' × the areal correction' : ''}`
					: `${unit} has no rain of its own (no rain gauge or CHIRPS series of its own, and no MAP to scale the catchment gauge by): it runs on the catchment rain${ctx.settings.arealRain ? ' × the areal correction' : ''}`
			);
		return { nodeId: n.id, rule, hasGauge, gaugeMapFactor, gaugeMapOwnFactor, gaugeMapClamped, gaugeMapOutsideBand, chirps };
	});
}

/**
 * Each land unit's daily rain under settings.unitRain `perUnit` (node-id
 * order), with the warnings about it; null when it is off (or there is no
 * land unit). Recipes come from unitRainRecipes unless `pinned`.
 */
export function unitRainForcing(
	ctx: UnitRainContext,
	warnings: string[],
	pinned?: readonly UnitRainRecipe[]
): { units: UnitForcing[]; recipes: UnitRainRecipe[]; reference: UnitRainReferenceFit | null; stations: StationAreaForcing[]; stationContext: StationContext | null } | null {
	const fit: { reference: UnitRainReferenceFit | null } = { reference: null };
	const recipes = unitRainRecipes(ctx, warnings, pinned, fit);
	if (!recipes) return null;
	const { days } = ctx;
	const d0 = toEpochDay(ctx.startDate);
	const hist = Math.min(days, ctx.historyDays ?? days);
	const c = ctx.aligned('rain_catchment_mm');
	const ch = ctx.aligned('rain_chirps_mm');
	const f = ctx.aligned('rain_forecast_mm');
	const areal = arealRainFactors(ctx.settings.arealRain);
	const wy = new Uint8Array(days);
	for (let t = 0; t < days; t++) wy[t] = waterYearIndex(monthOfEpochDay(d0 + t));
	const byId = new Map(ctx.nodes.map((n, i) => [n.id, i]));
	const align = (s: DailySeries | undefined) => {
		const out = new Array<number | null>(days).fill(null);
		if (!s) return out;
		const off = toEpochDay(s.startDate) - d0;
		for (let i = Math.max(0, -off); i < Math.min(s.values.length, days - off); i++) out[i + off] = reading(s.values[i]) ? (s.values[i] as number) : null;
		return out;
	};
	const stationForcings: StationAreaForcing[] = [];
	const units = recipes.map((r) => {
		const i = byId.get(r.nodeId)!;
		const n = ctx.nodes[i]!;
		const rainMm = new Float64Array(days);
		const source = new Float64Array(days).fill(NaN);
		// Its satellite rain when it isn't CHIRPS (engine ≥ 1.126.0, issue #1007): what it read in its CHIRPS's place, said in the run's notes.
		const sat = unitSatellite(ctx.settings, ctx.series, n.id);
		if (sat) warnings.push(...satelliteWarnings(n.name, sat.summary, { reference: !!ctx.settings.unitRain?.reference && r.chirps?.source === 'reference' }));
		const imergRaw = sat && sat.summary.ran !== 'chirps' ? align(ctx.series[unitImergSeriesKey(n.id)]) : null;
		const base = {
			node: i,
			nodeId: n.id,
			name: n.name,
			areaKm2: n.areaKm2,
			mapMm: usableMap(n.mapMm),
			mapSource: typeof n.mapSource === 'string' ? n.mapSource : null,
			recipe: r,
			...(sat ? { satellite: sat.summary } : {}),
			...(imergRaw ? { imergRaw } : {})
		};
		if (r.rule === 'station' && r.station) {
			const sc = stationsOf(ctx, warnings) ?? stationContext({ settings: ctx.settings, series: ctx.series, stations: ctx.stationInputs, nodes: ctx.nodes }, warnings);
			const st = r.station;
			const station = alignReadings(sc.record(st.stationId)?.record, d0, days);
			const ownSeries = unitSatelliteSeries(ctx.settings, ctx.series, n.id);
			const own = ownSeries ? alignReadings(ownSeries, d0, days) : null;
			const pairing = recipePairing(sc, st, n.id);
			const patch = recipePatch(st);
			const links = patchLinks(sc, patch, d0, days, own, pairing);
			const d = stationAreaDays({ start: d0, days, station, ratio: st.ratio, chain: links });
			const ownForecast = ctx.series[unitForecastSeriesKey(n.id)] ? align(ctx.series[unitForecastSeriesKey(n.id)]) : null;
			const counts = { station: 0, patch: 0, chirps: 0, fallback: 0, none: 0 };
			let fell = 0;
			for (let t = 0; t < days; t++) {
				let v: number | null = null;
				let code: number = NaN;
				if (d.source[t] === STATION_DAY_SOURCE.station) {
					v = d.values[t]!;
					code = UNIT_RAIN_SOURCE.station;
					counts.station++;
				} else if (d.source[t] === STATION_DAY_SOURCE.patch) {
					v = d.values[t]!;
					code = UNIT_RAIN_SOURCE.stationPatch;
					counts.patch++;
				} else if (d.source[t] === STATION_DAY_SOURCE.chirps) {
					v = d.values[t]!;
					code = UNIT_RAIN_SOURCE.stationChirps;
					counts.chirps++;
				} else if (ownForecast && ownForecast[t] != null) {
					v = ownForecast[t]!;
					code = UNIT_RAIN_SOURCE.forecast;
					counts.fallback++;
				} else {
					// The catchment forcing (catchment ?? corrected CHIRPS ?? forecast) as is: the station sets the unit's level, so no areal factor.
					const x = c[t] ?? ch[t] ?? f[t] ?? null;
					if (x !== null) {
						v = x;
						code = c[t] == null && ch[t] == null ? UNIT_RAIN_SOURCE.forecast : UNIT_RAIN_SOURCE.catchment;
						counts.fallback++;
						if (code === UNIT_RAIN_SOURCE.catchment && t < hist) fell++;
					} else counts.none++;
				}
				if (v === null) continue;
				rainMm[t] = Math.max(0, v);
				source[t] = code;
			}
			if (fell > 0)
				warnings.push(
					warn(
						'rain.unit.catchmentFallback',
						{ unit: n.id, days: fell, runDays: hist },
						`unit rain: "${n.name}" ran ${fell} of its ${hist} day${hist === 1 ? '' : 's'} on the catchment's rain, where its station and its patching sources had no value`
					)
				);
			const sm = sc.map(st.stationId);
			const patches = patchUses(sc, patch, links, station, d, st.scaleToMap, hist);
			warnings.push(...idlePatchWarnings(`"${n.name}"`, patches));
			stationForcings.push({
				nodeId: n.id,
				name: n.name,
				stationId: st.stationId,
				stationName: sc.name(st.stationId),
				areaMapMm: usableMap(n.mapMm),
				areaMapSource: typeof n.mapSource === 'string' ? n.mapSource : null,
				stationMapMm: st.stationMapMm,
				stationMapSource: sm.mapSource,
				ownRatio: st.ownRatio,
				ratio: st.ratio,
				clamped: st.clamped,
				scaleToMap: st.scaleToMap,
				correctedBy: own && pairing && pairing.refused === null ? pairing.stationId : null,
				days: counts,
				setAside: setAsideInWindow(sc, st.stationId, d0, days),
				patches
			});
			return { ...base, rainMm, source, patchIndex: d.patchIndex };
		}
		if (r.rule === 'catchment') {
			// The catchment forcing as without per-unit rain (runoffForcing): catchment ?? CHIRPS ?? forecast, × the areal factor.
			const before = areal ? new Float64Array(days) : null;
			for (let t = 0; t < days; t++) {
				const v = c[t] ?? ch[t] ?? f[t] ?? null;
				if (v === null) continue;
				source[t] = c[t] != null || ch[t] != null ? UNIT_RAIN_SOURCE.catchment : UNIT_RAIN_SOURCE.forecast;
				rainMm[t] = Math.max(0, v) * (areal ? areal[wy[t]!]! : 1);
				if (before) before[t] = Math.max(0, v);
			}
			return { ...base, rainMm, source, ...(before ? { rainBeforeArealMm: before } : {}) };
		}
		// Rule 1's gauge after the catchment's §2.4c and §2.4d checks (issue #500 decision 6): a day they set aside is blank, so it falls to the next link.
		const checked = r.hasGauge ? checkedUnitGauge(ctx.settings, ctx.series, n.id, d0, days) : null;
		if (checked) warnings.push(...unitGaugeCheckWarnings(n.name, checked));
		const gauge = checked ? checked.values : null;
		// The unit's own forecast (a seasonal outlook member's season, unitForecastSeriesKey): read before the catchment's rain.
		const ownForecast = ctx.series[unitForecastSeriesKey(n.id)] ? align(ctx.series[unitForecastSeriesKey(n.id)]) : null;
		// An unusable CHIRPS (all-zero years) is never read: its days fall to the next link.
		const level = r.chirps && r.chirps.source !== 'unusable' ? r.chirps : null;
		const chirps = level ? align(unitSatelliteSeries(ctx.settings, ctx.series, n.id)) : null;
		const k2 = r.gaugeMapFactor;
		const kFill = k2 ?? 1;
		// The level on a unit's CHIRPS day t: its MAP factor, the §2.4b factor of the day, or the reference factor of its month × k_unit.
		const levelOn = (t: number): number => {
			if (level!.source === 'map') return level!.factor;
			if (level!.source === 'bias') return (chirpsFactorOn(ctx.chirpsCorrection, d0 + t) ?? 1) * (level!.kUnit?.factor ?? 1);
			if (level!.source === 'reference') return level!.factors[monthOfEpochDay(d0 + t) - 1]! * (level!.kUnit?.factor ?? 1);
			return 1;
		};
		// A level that reaches the unit's MAP (its MAP factor, or f × k_unit) stands alone. One that only shapes it (the §2.4b
		// factors, which bring CHIRPS to the catchment gauge; f without k_unit, the season) keeps the gauge MAP ratio on top
		// (engine ≥ 1.85.0), so a unit whose gauge days read at gauge × ratio has no step where a gap, or the forecast, starts.
		const shapeOnly = level !== null && ((level.source === 'bias' && !level.kUnit) || (level.source === 'reference' && !level.kUnit));
		const levelled = (t: number): number => levelOn(t) * (shapeOnly ? kFill : 1);
		const chirpsAt = (t: number): number | null => {
			const v = chirps![t];
			return v == null ? null : v * levelled(t);
		};
		// A CHIRPS-GEFS forecast is raw CHIRPS (§2.4f), so it takes the unit's CHIRPS level as its CHIRPS days do (decision 5);
		// an uploaded one, which may already be at gauge level, the MAP ratio. A raw, unusable or absent CHIRPS: the ratio alone.
		const gefs = ctx.forecastRainSource === 'chirps_gefs' && level !== null && level.source !== 'raw';
		const forecastLevel = (t: number): number => (gefs ? levelled(t) : kFill);
		for (let t = 0; t < days; t++) {
			let v: number | null = null;
			let code: number = NaN;
			const own = gauge ? gauge[t]! : null;
			if (own !== null) {
				v = own;
				code = UNIT_RAIN_SOURCE.unitGauge;
			}
			// Rule 1 fills from its CHIRPS before rule 2's scaled gauge; rule 2 from its scaled gauge first.
			if (v === null && r.rule === 'gaugeMap' && c[t] != null) {
				v = c[t]! * k2!;
				code = UNIT_RAIN_SOURCE.gaugeMap;
			}
			if (v === null && chirps) {
				const x = chirpsAt(t);
				if (x !== null) {
					v = x;
					code = UNIT_RAIN_SOURCE.unitChirps;
				}
			}
			if (v === null && r.rule === 'unitGauge' && k2 !== null && c[t] != null) {
				v = c[t]! * k2;
				code = UNIT_RAIN_SOURCE.gaugeMap;
			}
			if (v === null && ownForecast && ownForecast[t] != null) {
				v = ownForecast[t]!;
				code = UNIT_RAIN_SOURCE.forecast;
			}
			if (v === null) {
				const x = c[t] ?? ch[t] ?? f[t] ?? null;
				if (x !== null) {
					const forecast = c[t] == null && ch[t] == null;
					v = x * (forecast ? forecastLevel(t) : kFill);
					code = forecast ? UNIT_RAIN_SOURCE.forecast : UNIT_RAIN_SOURCE.catchment;
				}
			}
			if (v === null) continue;
			rainMm[t] = Math.max(0, v);
			source[t] = code;
		}
		// The historical days the unit's own path left to the catchment's rain: say how many, so a short record isn't silent.
		let fell = 0;
		for (let t = 0; t < hist; t++) if (source[t] === UNIT_RAIN_SOURCE.catchment) fell++;
		if (fell > 0)
			warnings.push(
				`unit rain: "${n.name}" ran ${fell} of its ${hist} day${hist === 1 ? '' : 's'} on the catchment's rain${k2 !== null ? ` × its MAP ratio ${fmt(k2)}` : ''}, where its own records had no value`
			);
		return { ...base, rainMm, source };
	});
	return { units, recipes, reference: fit.reference, stations: stationForcings, stationContext: ctx.stations ?? null };
}

/**
 * GR4J over each unit's forcing (one parameter set, or each unit's zone's, and the catchment PE, or each unit's own
 * under the A-pan per hydro unit, engine ≥ 1.117.0: one array per unit in `units` order); the per-unit simulateRunoff
 * traces, in `units` order.
 */
export function simulateUnits(
	units: readonly Pick<UnitForcing, 'nodeId' | 'rainMm'>[],
	p: Gr4jParams,
	petMm: Float64Array | readonly Float64Array[],
	opts: {
		warmupDays: number;
		trace?: boolean;
		days?: number;
		cycleDays?: number;
		initial?: readonly { id: string; state: readonly number[] }[];
		captureAt?: number;
		/** Each unit's parameters under calibration zones (engine 1.106.0, ../calibrate/locations.ts locationParamsOf); absent = `p` for every unit. */
		paramsOf?: (unitId: string) => Gr4jParams;
	}
): RunoffTrace[] {
	return units.map((u, k) => {
		const init = opts.initial?.find((x) => x.id === u.nodeId);
		if (opts.initial && !init) throw new Error(`the snapshot holds no runoff state for the unit ${u.nodeId}`);
		const forcing: RunoffForcing = { rainMm: u.rainMm, petMm: petMm instanceof Float64Array ? petMm : petMm[k]! };
		return simulateRunoff(gr4j, opts.paramsOf ? opts.paramsOf(u.nodeId) : p, forcing, {
			warmupDays: opts.warmupDays,
			...(opts.trace !== undefined ? { trace: opts.trace } : {}),
			...(opts.days !== undefined ? { days: opts.days } : {}),
			...(opts.cycleDays !== undefined ? { cycleDays: opts.cycleDays } : {}),
			...(init ? { initial: init.state } : {}),
			...(opts.captureAt !== undefined ? { captureAt: opts.captureAt } : {})
		});
	});
}

/**
 * The run's summary.unitRain from each unit's forcing and GR4J trace (both
 * in node-id order). `hist` is the run's historical days: the day counts are
 * of the whole run.
 */
export function unitRainSummary(
	u: UnitRainSettings,
	units: readonly UnitForcing[],
	traces: readonly RunoffTrace[],
	petMm: Float64Array | readonly Float64Array[],
	reference?: UnitRainReferenceFit | null,
	zones?: { assignment: LocationAssignment; base: Gr4jParams } | null
): UnitRainSummary {
	const sum = (a: ArrayLike<number>) => {
		let s = 0;
		for (let t = 0; t < a.length; t++) s += a[t]!;
		return s;
	};
	// Each unit's PE total: the catchment PE's, or its own under the A-pan per hydro unit (engine ≥ 1.117.0).
	const totals = new Map<Float64Array, number>();
	const petTotal = (k: number) => {
		const x = petMm instanceof Float64Array ? petMm : petMm[k]!;
		let v = totals.get(x);
		if (v === undefined) totals.set(x, (v = sum(x)));
		return v;
	};
	return {
		mode: 'perUnit',
		gaugeMapMm: usableMap(u.gaugeMapMm),
		gaugeMapSource: typeof u.gaugeMapSource === 'string' && u.gaugeMapSource ? u.gaugeMapSource : null,
		mapPeriod: { ...(u.mapPeriod ?? DEFAULT_UNIT_MAP_PERIOD) },
		units: units.map((x, k): UnitRainUnit => {
			const tr = traces[k]!;
			const r = x.recipe;
			const days = { unitGauge: 0, gaugeMap: 0, unitChirps: 0, catchment: 0, forecast: 0, none: 0 };
			for (let t = 0; t < x.source.length; t++) {
				const s = x.source[t]!;
				if (s === UNIT_RAIN_SOURCE.unitGauge) days.unitGauge++;
				// A station's day is a gauge × MAP ratio, as rule 2's; its corrected CHIRPS the unit's own CHIRPS (§2.4i).
				// A patch station's day is a gauge × MAP ratio too (issue #612).
				else if (s === UNIT_RAIN_SOURCE.gaugeMap || s === UNIT_RAIN_SOURCE.station || s === UNIT_RAIN_SOURCE.stationPatch) days.gaugeMap++;
				else if (s === UNIT_RAIN_SOURCE.unitChirps || s === UNIT_RAIN_SOURCE.stationChirps) days.unitChirps++;
				else if (s === UNIT_RAIN_SOURCE.catchment) days.catchment++;
				else if (s === UNIT_RAIN_SOURCE.forecast) days.forecast++;
				else days.none++;
			}
			const rainMm = sum(x.rainMm);
			const flowMm = sum(tr.qMm);
			const level = recipeLevel(r);
			return {
				nodeId: x.nodeId,
				name: x.name,
				areaKm2: x.areaKm2,
				mapMm: x.mapMm,
				mapSource: x.mapSource,
				rule: r.rule,
				...level,
				gaugeMapFactor: r.gaugeMapFactor,
				gaugeMapOwnFactor: r.gaugeMapOwnFactor,
				gaugeMapClamped: r.gaugeMapClamped,
				gaugeMapOutsideBand: r.gaugeMapOutsideBand ?? false,
				chirps: r.chirps ? structuredClone(r.chirps) : null,
				// Only on a unit that ran on its CHIRPS driver (engine ≥ 1.114.0), so a summary without one is as before.
				...(r.chirpsChoice ? { chirpsChoice: r.chirpsChoice } : {}),
				// Only on a unit whose satellite rain isn't CHIRPS (engine ≥ 1.126.0), so a summary without one is as before.
				...(x.satellite ? { satellite: structuredClone(x.satellite) } : {}),
				days,
				rainMm,
				petMm: petTotal(k),
				aetMm: sum(tr.aetMm),
				flowMm,
				exchangeMm: sum(tr.exchangeMm),
				storageStartMm: tr.storageStartMm,
				storageEndMm: tr.storageEndMm,
				runoffM3: flowMm * x.areaKm2 * MM_KM2_TO_M3,
				runoffCoefficient: rainMm > 0 ? flowMm / rainMm : null
			};
		}),
		// Only with a reference, so a summary without one is as before 1.80.0.
		...(reference ? { reference: structuredClone(reference) } : {}),
		// Only when the run applied a gauge location (engine 1.106.0, issue #555; 1.110.0, issue #659), so a summary
		// without is as before: each location's group in the locations' order (the headline last), then settings.gr4j's.
		...(zones
			? {
					zones: [
						...zones.assignment.locations.map(
							(l): UnitRainZoneSummary => ({
								nodeId: l.key,
								name: l.name,
								units: [...l.units],
								params: { ...l.params },
								fitted: l.fitted,
								kind: l.kind,
								...(l.key === zones.assignment.headline ? { headline: true } : {}),
								borrowed: [...l.borrowed],
								rest: [...l.rest]
							})
						),
						...(zones.assignment.defaultUnits.length
							? [{ nodeId: null, name: 'Catchment parameters', units: [...zones.assignment.defaultUnits], params: { ...zones.base }, fitted: true, kind: 'default' as const, borrowed: [], rest: [] }]
							: [])
					],
					paramSource: structuredClone(zones.assignment.paramSource)
				}
			: {})
	};
}
