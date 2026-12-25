// Run comparison: what changed between two runs, in results (compareRuns) and
// in the inputs that produced them (diffInputs). Pure — the backend calls it
// for GET /compare/runs and the frontend could call it for a live preview.
//
// Runs may come from two different projects (e.g. project D copied from C and
// then modified). Copies get fresh node/crop/transfer ids, so everything is
// matched by id first (same project, catches renames) and then by name
// (across copies). See docs/run-comparison.md.
import { cmpStr } from './order';
import { DEFAULT_ALLOCATION_TOLERANCE, type AllocationEntry } from './allocations/compare';
import { ALLOCATION_MODE_LABEL, type AllocationMode } from './allocations/mode';
import { regroup } from './format';
import { DEFAULT_ANNUAL_THRESHOLD } from './network/reliability';
import { dayText, fromEpochDay, toEpochDay } from './calendar';
import { ewrSourceConfidence, type EwrRuleTable, type EwrRuleSourceKind } from './reserve/rules';
import { EWR_DAILY_SOURCE_LABEL, ewrDailySourceChanges } from './reserve/dailySource';
import { isEwrSite } from './network/topology';
import { EWR_SPLIT_LABEL, EWR_SPLIT_RETIRED_IN } from './network/ewrSplit';
import { hasMonthlyRates, transferRatesM3s } from './network/transferRates';
import { diversionMonthsOf, hasMonthlyDiversion, isRiverOfftake } from './network/offtake';
import { isSplitTransfer, transferDestinations } from './network/transferSplits';
import { droughtRestrictionChanges } from './network/restriction';
import type { EwrAssuranceSite } from './reserve/assurance';
import { exclusionKey, exclusionLabel, type CalibrationExclusion, type FitRecord } from './calibrate/provenance';
import { originLabel, provenanceLabel, sameOrigin, sameProvenance, type SeriesOrigin, type SeriesProvenance } from './seriesProvenance';
import { defaultFlowGapFill, gapFillRecordLabel, GAP_FILL_KINDS, type FlowGapFillSpec } from './flowGapFill';
import { qualityFlagChanges, resolveQualityFlags, type QualityFlagSettings } from './calibrate/qualityFlagSettings';
import { calibrationRulesChanges, resolveCalibrationRules } from './calibrate/rulesSettings';
import { calibrationRestOf, normalizeCalibrationLocations, type CalibrationRest } from './calibrate/locations';
import { chirpsQuantileMapText, fitPeriodText, fitSegmentName, fitWindowLabels, type ChirpsCorrection } from './rain';
import { patchChainOfSetting } from './runoff/stationFingerprint';
import { rainSourceLines, rainSourceText } from './rainSourcePeriods';
import { declaredRuleText } from './uncertainty/options';
import {
	defaultProjectSettings,
	resolveGapRain,
	RETIRED_CALIBRATION_KEYS,
	resolveArealRain,
	resolveUnitRain,
	storedPerUnit,
	UNIT_SATELLITE_LABEL,
	DEFAULT_UNIT_MAP_PERIOD,
	parseUnitRainSeriesKey,
	resolvePe,
	SUPPLY_RULE_LABEL,
	userPriorityWord,
	type UserPriority,
	OBSERVED_SERIES_LABEL,
	parseGaugeSeriesKey,
	upgradeLegacyModel,
	DEFAULT_IRRIGATION_SYSTEMS,
	type CropArea,
	type Borehole,
	type CalibrationFitStatus,
	type CalibrationStats,
	type CropDef,
	type DemandObject,
	DEMAND_OBJECT_CATEGORY_LABEL,
	DEMAND_PARTS,
	type FarmSummary,
	type LandCoverPatch,
	type MonthDiversion,
	type NetworkNode,
	type ArealRain,
	type PeInput,
	type ProjectModel,
	type ProjectSettings,
	type SeriesChoice,
	type MapAreaEntry,
	type RainStationInputs,
	type RunSummary,
	type Transfer,
	replacedByMonth
} from './project';
import type { Wr2012Reference, Wr2012Settings } from './reference/wr2012Settings';
import { OBJECTIVE_LABELS, type ObjectiveId } from './calibrate/objectives';
import { comparePlausibility, type PlausibilityComparison } from './plausibility/compare';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * What a run stores about its inputs (model_run.inputs): the merged settings,
 * the whole model document, and the start/length of each driving series plus
 * a content hash of its values (the values themselves are not kept).
 */
export interface RunInputsSnapshot {
	settings: Partial<ProjectSettings> & Record<string, unknown>;
	model: ProjectModel;
	series: Partial<Record<string, RunSeriesSnapshot>>;
	/** The CHIRPS series the run read and the others (engine ≥ 1.90.0, ModelInput.seriesChoice); absent when there were no others. */
	seriesChoice?: SeriesChoice | null;
	/** A forecast run's forecast rain source (ModelInput.forecastRainSource, engine ≥ 1.85.0); absent on every other run. */
	forecastRainSource?: 'chirps_gefs' | 'ecmwf_ens' | 'other' | null;
	/** A forecast run: true when any forecast day held an ECMWF ENS feed's value (backend runs/execute.ts forecastRainEcmwf), so its credit is owed; absent otherwise. Not a model input. */
	forecastRainEcmwf?: boolean;
	/** The reference ET products whose values GR4J read on some run day (backend runs/execute.ts, engine et0ProductsRead; issue #604 R5-E), so their credits are owed; absent when none. Not a model input. */
	et0Products?: ('agera5_et0' | 'power_et0')[];
	/** The rainfall stations' names and details (ModelInput.stations, engine ≥ 1.91.0, issue #553); absent unless settings.rainStations assigns a station. */
	stations?: RainStationInputs | null;
	/** Units whose area is from an earlier outline of their polygon (ModelInput.mapAreas, issue #646 F6); absent when none. */
	mapAreas?: readonly MapAreaEntry[] | null;
}

export interface RunSeriesSnapshot {
	startDate: string;
	length: number;
	/** Hash of the values (backend: SHA-256 hex of their JSON). Absent on runs stored before it existed. */
	valuesSha256?: string;
	/**
	 * The product and version the series held (032_series_provenance.sql):
	 * null = not recorded, absent on runs stored before it was recorded.
	 */
	provenance?: SeriesProvenance | null;
	/**
	 * Where the values came from and the unit they were given in
	 * (107_series_source.sql): null = not recorded, absent on runs stored
	 * before it was recorded.
	 */
	origin?: SeriesOrigin | null;
	/** The stored series it was read from (DailySeries.seriesId, engine ≥ 1.102.0): names a record in settings.flowMissing and the like. Absent before it. */
	seriesId?: string | null;
}

/** The parts of a run compareRuns needs. */
export interface ComparableRun {
	label?: string | null;
	engineVersion: string;
	startDate: string;
	endDate: string;
	summary: RunSummary;
}

/** One metric in both runs. delta = b − a; null when either side is missing. */
export interface MetricDelta {
	a: number | null;
	b: number | null;
	delta: number | null;
}

export interface FarmDelta {
	/** Name in run B (the newer/changed side). */
	name: string;
	/** Name in run A when it differs (renamed farm matched by id). */
	nameA: string | null;
	nodeIdA: string;
	nodeIdB: string;
	demandM3Day: MetricDelta;
	suppliedM3Day: MetricDelta;
	deficitM3Day: MetricDelta;
	/** 0–1; delta is in fraction points (0.05 = +5 percentage points). */
	fractionSupplied: MetricDelta;
	ewrShortfallM3Day: MetricDelta;
	daysEwrNotMet: MetricDelta;
}

/** One calibration zone's gauge in a comparison (RunComparison.calibrationZones). */
export interface ZoneCalibrationDelta {
	nodeId: string;
	name: string;
	fitStatus: { a: CalibrationFitStatus | null; b: CalibrationFitStatus | null };
	days: MetricDelta;
	nse: MetricDelta;
	kge: MetricDelta;
	pbias: MetricDelta;
}

export interface RunComparison {
	/** Both runs cover the same dates; averages over different periods compare poorly. */
	samePeriod: boolean;
	engineVersionChanged: boolean;
	farms: FarmDelta[];
	/** Farms with results in only one of the runs. */
	onlyInA: FarmSummary[];
	onlyInB: FarmSummary[];
	/** Sums over the farms present in each run (fractionSupplied = supplied / demand). */
	totals: {
		demandM3Day: MetricDelta;
		suppliedM3Day: MetricDelta;
		deficitM3Day: MetricDelta;
		fractionSupplied: MetricDelta;
		farmsBelowTarget: MetricDelta;
	};
	catchment: {
		meanNaturalFlowM3Day: MetricDelta;
		meanSimulatedOutflowM3Day: MetricDelta;
		ewrDaysNotMet: MetricDelta;
		ewrFractionDaysNotMet: MetricDelta;
		/** Natural flow ÷ rain over the run (absent on runs saved before engine 0.4.0). */
		runoffCoefficient: MetricDelta;
	};
	/**
	 * The outlet EWR test on each run's observed record (engine ≥ 0.5.3):
	 * null when neither run has one. Each run's full tables stay in its
	 * summary (summary.catchment.ewrAgreement).
	 */
	ewrAgreement: {
		days: MetricDelta;
		hitRate: MetricDelta;
		falseAlarmRatio: MetricDelta;
		frequencyBias: MetricDelta;
		modelFractionBelow: MetricDelta;
		observedFractionBelow: MetricDelta;
	} | null;
	/** null when neither run has calibration statistics. */
	calibration: {
		/** Whether each run's scores are in-sample (CalibrationStats.fitStatus, engine ≥ 0.39.0); null = not recorded. */
		fitStatus: { a: CalibrationFitStatus | null; b: CalibrationFitStatus | null };
		/**
		 * Where each run scored them, its headline location (CalibrationStats.siteName, issue #659): a gauge's name,
		 * or null at the outlet (and for a run without statistics). Two different places don't compare like for like.
		 */
		site: { a: string | null; b: string | null };
		days: MetricDelta;
		nse: MetricDelta;
		/** Kling–Gupta efficiency (absent on runs saved before engine 0.3.0). */
		kge: MetricDelta;
		pbias: MetricDelta;
		rmseM3s: MetricDelta;
		meanObservedM3s: MetricDelta;
		meanSimulatedM3s: MetricDelta;
	} | null;
	/**
	 * Calibration statistics at each calibration zone's gauge (issue #555, RunSummary.calibrationZones), matched by
	 * gauge: every gauge either run scored, A's order first, then B's. Each side's `fitStatus` is its zone's own
	 * (null = that run didn't score the gauge). Absent when neither run has any.
	 */
	calibrationZones?: ZoneCalibrationDelta[];
	/**
	 * The CHIRPS fallback factors each run applied (model.md §2.4b); null when
	 * neither run fitted any (no CHIRPS, mode 'none', or saved before engine
	 * 0.7.0). `changed` when a month's applied factor or the water years left
	 * out of the fit differ, or only one run has factors: a keep-dry or
	 * missing-period edit, new rain data or an engine change (0.18.0 fits
	 * around flagged zero runs day by day) all move them, so rain on the days
	 * CHIRPS fills in differs even with the setting unchanged.
	 */
	chirpsFit: {
		pooledFactor: MetricDelta;
		excludedWaterYearsA: number[] | null;
		excludedWaterYearsB: number[] | null;
		/**
		 * Engine ≥ 0.29.0: each run's CHIRPS fit period in words ("whole
		 * record" or the listed ranges), its fit ranges by name, and the
		 * reference window of every fit (the water years that gave it shared
		 * days; empty for a run saved before 0.29.0, which fitted the whole
		 * record). A change of period, of ranges, of a range's factors or of a
		 * reference window counts in `changed`.
		 */
		fitPeriodA?: string | null;
		fitPeriodB?: string | null;
		segmentsA?: string[];
		segmentsB?: string[];
		fitWindowsA?: string[];
		fitWindowsB?: string[];
		/**
		 * Engine ≥ 1.53.0 (CR-23): each run's CHIRPS gap map in words
		 * (chirpsQuantileMapText; null = off, as every run before it); both
		 * absent when neither run had one. A different map counts in `changed`.
		 */
		quantileMapA?: string | null;
		quantileMapB?: string | null;
		changed: boolean;
	} | null;
	/**
	 * The rain-source periods each run applied (engine ≥ 0.30.0, model.md
	 * §2.4e): one line per period with its factors, where they came from (the
	 * provenance, or a fit's reference and reference windows) and its
	 * fallback. null when neither run has any; `changed` when the lines differ.
	 */
	rainSource?: { periodsA: string[]; periodsB: string[]; changed: boolean } | null;
	/**
	 * Reserve compliance by month (engine ≥ 0.21.0, model.md §2.9c): one row
	 * per EWR site with a rule table in either run, matched by site (the
	 * outlet with the outlet, a gauge by id then name), outlet first. null when
	 * neither run has one. Rates are 0–1, deltas in fraction points.
	 */
	ewrAssurance: EwrAssuranceDelta[] | null;
	/**
	 * The hydrologist plausibility checks side by side (./plausibility/compare.ts):
	 * per site (the outlet, then each gauge with a record of its own) the failing
	 * water years of check 1 and the Q90 ratio of check 4, with pass or fail,
	 * the catchment-wide checks 2 and 3, the recession diagnostics (rate ratio
	 * and b difference) and the hydrological signatures (BFI by both filters,
	 * the low-flow slope bias and %BiasFLV, the held-out recession skill).
	 * null when neither run has them (both before engine 0.25.0).
	 */
	plausibility: PlausibilityComparison | null;
	/** The WR2012 check (engine ≥ 0.6.0); null when neither run has one. Ratios are simulated natural ÷ scaled WR2012. */
	wr2012: {
		marRatioOverlap: MetricDelta;
		marRatioWhole: MetricDelta;
		lowFlowRatio: MetricDelta;
		patternCorrelation: MetricDelta;
	} | null;
}

/** One EWR site's Reserve compliance in both runs (compareRuns). */
export interface EwrAssuranceDelta {
	/** Name in run B, else A. */
	name: string;
	isOutlet: boolean;
	/** The site has a rule table in one run only. */
	onlyIn: 'a' | 'b' | null;
	/** The two runs' tables differ (source, points, values, unit, scale or natural source): the rates measure against different rules. */
	tableChanged: boolean;
	rate: MetricDelta;
	monthsNotMet: MetricDelta;
	months: MetricDelta;
	deficitM3: MetricDelta;
	longestNotMetRun: MetricDelta;
	fdcRate: MetricDelta;
	/** Months met ÷ complete years per calendar month, water-year order (Oct … Sep). */
	byMonth: MetricDelta[];
	/** Months the low flows were met (engine ≥ 0.33.0; null values without a low-flow grid). */
	lowFlowRate: MetricDelta;
	/** Water years the high-flow components were met ÷ years they were required, summed over the components (engine ≥ 0.33.0). */
	highFlowRate: MetricDelta;
	/** Days below the day's requirement ÷ days, and the required volume not delivered, from daily data (engine ≥ 1.19.0, CR-29; null values on older runs). */
	timeNotMet?: MetricDelta;
	volumeNotMet?: MetricDelta;
	/** The EWR as %nMAR at the site (engine ≥ 1.19.0, CR-29). */
	ewrPctNmar?: MetricDelta;
}

export type InputChangeArea = 'settings' | 'network' | 'crops' | 'transfers' | 'series';

export interface InputChange {
	area: InputChangeArea;
	kind: 'added' | 'removed' | 'changed';
	/** What the change is about: a node, crop, transfer, series or setting name. */
	subject: string;
	/** Complete human-readable sentence, e.g. "Rooikloof: dam capacity 600 000 → 750 000 m³". */
	text: string;
}

/** Share of demand a farm must get to not be flagged (matches the runs view). */
export const SUPPLY_TARGET = 0.95;

// ---------------------------------------------------------------------------
// compareRuns
// ---------------------------------------------------------------------------

function num(v: unknown): number | null {
	return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function metricDelta(a: unknown, b: unknown): MetricDelta {
	const x = num(a);
	const y = num(b);
	return { a: x, b: y, delta: x !== null && y !== null ? y - x : null };
}

const nameKey = (s: string) => s.trim().toLowerCase();

/**
 * Pair items from two lists: first by identical id, then by name (trimmed,
 * case-insensitive), in order of appearance. Returns the pairs and the
 * leftovers on each side.
 */
export function matchByIdThenName<T>(
	a: readonly T[],
	b: readonly T[],
	id: (x: T) => string,
	name: (x: T) => string
): { pairs: [T, T][]; onlyA: T[]; onlyB: T[] } {
	const usedA = new Set<number>();
	const usedB = new Set<number>();
	const pairs: [number, number][] = [];
	const bById = new Map<string, number>();
	b.forEach((x, j) => bById.set(id(x), j));
	a.forEach((x, i) => {
		const j = bById.get(id(x));
		if (j !== undefined && !usedB.has(j)) {
			pairs.push([i, j]);
			usedA.add(i);
			usedB.add(j);
		}
	});
	const bByName = new Map<string, number[]>();
	b.forEach((x, j) => {
		if (usedB.has(j)) return;
		const k = nameKey(name(x));
		bByName.set(k, [...(bByName.get(k) ?? []), j]);
	});
	a.forEach((x, i) => {
		if (usedA.has(i)) return;
		const queue = bByName.get(nameKey(name(x)));
		const j = queue?.shift();
		if (j !== undefined) {
			pairs.push([i, j]);
			usedA.add(i);
			usedB.add(j);
		}
	});
	// Keep B's order for the pairs — that's the order the user sees the model in now.
	pairs.sort((p, q) => p[1] - q[1]);
	return {
		pairs: pairs.map(([i, j]) => [a[i]!, b[j]!]),
		onlyA: a.filter((_, i) => !usedA.has(i)),
		onlyB: b.filter((_, j) => !usedB.has(j))
	};
}

function farmTotals(farms: FarmSummary[]) {
	const demand = farms.reduce((s, f) => s + f.avgDemandM3Day, 0);
	const supplied = farms.reduce((s, f) => s + f.avgSuppliedM3Day, 0);
	return {
		demand,
		supplied,
		deficit: farms.reduce((s, f) => s + f.avgDeficitM3Day, 0),
		fraction: demand > 0 ? supplied / demand : null,
		below: farms.filter((f) => f.fractionSupplied < SUPPLY_TARGET).length
	};
}

/**
 * Compare the results of run A (the baseline) with run B (the changed one).
 * Every delta is B − A.
 */
export function compareRuns(a: ComparableRun, b: ComparableRun): RunComparison {
	const fa = a.summary.farms ?? [];
	const fb = b.summary.farms ?? [];
	const m = matchByIdThenName(fa, fb, (f) => f.nodeId, (f) => f.name);
	const farms: FarmDelta[] = m.pairs.map(([x, y]) => ({
		name: y.name,
		nameA: x.name !== y.name ? x.name : null,
		nodeIdA: x.nodeId,
		nodeIdB: y.nodeId,
		demandM3Day: metricDelta(x.avgDemandM3Day, y.avgDemandM3Day),
		suppliedM3Day: metricDelta(x.avgSuppliedM3Day, y.avgSuppliedM3Day),
		deficitM3Day: metricDelta(x.avgDeficitM3Day, y.avgDeficitM3Day),
		fractionSupplied: metricDelta(x.fractionSupplied, y.fractionSupplied),
		ewrShortfallM3Day: metricDelta(x.avgEwrShortfallM3Day, y.avgEwrShortfallM3Day),
		daysEwrNotMet: metricDelta(x.daysEwrNotMet, y.daysEwrNotMet)
	}));

	const ta = farmTotals(fa);
	const tb = farmTotals(fb);
	const ca = a.summary.catchment;
	const cb = b.summary.catchment;
	const cal = (s: CalibrationStats | null | undefined) => (s && s.days > 0 ? s : null);
	const ea = ca?.ewrAgreement && ca.ewrAgreement.days > 0 ? ca.ewrAgreement.overall : null;
	const eb = cb?.ewrAgreement && cb.ewrAgreement.days > 0 ? cb.ewrAgreement.overall : null;
	const ka = cal(a.summary.calibration);
	const kb = cal(b.summary.calibration);
	const wa = a.summary.wr2012;
	const wb = b.summary.wr2012;
	const fitOf = (s: RunSummary) => {
		const c = s.chirpsCorrection;
		return c && c.mode === 'monthly' && c.months.some((m) => m.factor !== null) ? c : null;
	};
	const xa = fitOf(a.summary);
	const xb = fitOf(b.summary);
	const monthsDiffer = (p: ChirpsCorrection['months'], q: ChirpsCorrection['months'] | undefined) =>
		p.some((m, i) => {
			const f = q?.[i]?.factor ?? null;
			return m.factor === null || f === null ? m.factor !== f : Math.abs(m.factor - f) > 1e-9;
		});
	const segsOf = (x: ChirpsCorrection | null) => x?.fitPeriod?.segments ?? [];
	const rsa = rainSourceLines(a.summary.rainSource);
	const rsb = rainSourceLines(b.summary.rainSource);
	const rainSource = rsa.length || rsb.length ? { periodsA: rsa, periodsB: rsb, changed: !same(rsa, rsb) } : null;
	const qma = chirpsQuantileMapText(xa?.quantileMap);
	const qmb = chirpsQuantileMapText(xb?.quantileMap);
	const chirpsFit =
		xa || xb
			? {
					pooledFactor: metricDelta(xa?.pooled.factor, xb?.pooled.factor),
					excludedWaterYearsA: xa?.excludedWaterYears ?? null,
					excludedWaterYearsB: xb?.excludedWaterYears ?? null,
					fitPeriodA: xa ? fitPeriodText(xa.fitPeriod) : null,
					fitPeriodB: xb ? fitPeriodText(xb.fitPeriod) : null,
					segmentsA: segsOf(xa).map(fitSegmentName),
					segmentsB: segsOf(xb).map(fitSegmentName),
					fitWindowsA: fitWindowLabels(xa),
					fitWindowsB: fitWindowLabels(xb),
					...(qma || qmb ? { quantileMapA: qma, quantileMapB: qmb } : {}),
					changed:
						qma !== qmb ||
						!xa ||
						!xb ||
						!same(xa.excludedWaterYears, xb.excludedWaterYears) ||
						monthsDiffer(xa.months, xb.months) ||
						fitPeriodText(xa.fitPeriod) !== fitPeriodText(xb.fitPeriod) ||
						!same(segsOf(xa).map(fitSegmentName), segsOf(xb).map(fitSegmentName)) ||
						segsOf(xa).some((s, i) => monthsDiffer(s.months, segsOf(xb)[i]?.months)) ||
						// Only when both recorded their windows: a run before 0.29.0 has none to compare.
						(xa.fitWindow !== undefined && xb.fitWindow !== undefined && !same(fitWindowLabels(xa), fitWindowLabels(xb)))
				}
			: null;

	return {
		ewrAssurance: compareAssurance(a.summary.ewrAssurance, b.summary.ewrAssurance),
		samePeriod: a.startDate === b.startDate && a.endDate === b.endDate,
		engineVersionChanged: a.engineVersion !== b.engineVersion,
		farms,
		onlyInA: m.onlyA,
		onlyInB: m.onlyB,
		totals: {
			demandM3Day: metricDelta(ta.demand, tb.demand),
			suppliedM3Day: metricDelta(ta.supplied, tb.supplied),
			deficitM3Day: metricDelta(ta.deficit, tb.deficit),
			fractionSupplied: metricDelta(ta.fraction, tb.fraction),
			farmsBelowTarget: metricDelta(ta.below, tb.below)
		},
		catchment: {
			meanNaturalFlowM3Day: metricDelta(ca?.meanNaturalFlowM3Day, cb?.meanNaturalFlowM3Day),
			meanSimulatedOutflowM3Day: metricDelta(ca?.meanSimulatedOutflowM3Day, cb?.meanSimulatedOutflowM3Day),
			ewrDaysNotMet: metricDelta(ca?.ewrDaysNotMet, cb?.ewrDaysNotMet),
			ewrFractionDaysNotMet: metricDelta(ca?.ewrFractionDaysNotMet, cb?.ewrFractionDaysNotMet),
			runoffCoefficient: metricDelta(ca?.runoffCoefficient, cb?.runoffCoefficient)
		},
		ewrAgreement:
			ea || eb
				? {
						days: metricDelta(ea?.days, eb?.days),
						hitRate: metricDelta(ea?.hitRate, eb?.hitRate),
						falseAlarmRatio: metricDelta(ea?.falseAlarmRatio, eb?.falseAlarmRatio),
						frequencyBias: metricDelta(ea?.frequencyBias, eb?.frequencyBias),
						modelFractionBelow: metricDelta(ea?.modelFractionBelow, eb?.modelFractionBelow),
						observedFractionBelow: metricDelta(ea?.observedFractionBelow, eb?.observedFractionBelow)
					}
				: null,
		calibration:
			ka || kb
				? {
						fitStatus: { a: ka?.fitStatus ?? null, b: kb?.fitStatus ?? null },
						site: { a: ka?.siteName ?? null, b: kb?.siteName ?? null },
						days: metricDelta(ka?.days, kb?.days),
						nse: metricDelta(ka?.nse, kb?.nse),
						kge: metricDelta(ka?.kge, kb?.kge),
						pbias: metricDelta(ka?.pbias, kb?.pbias),
						rmseM3s: metricDelta(ka?.rmseM3s, kb?.rmseM3s),
						meanObservedM3s: metricDelta(ka?.meanObservedM3s, kb?.meanObservedM3s),
						meanSimulatedM3s: metricDelta(ka?.meanSimulatedM3s, kb?.meanSimulatedM3s)
					}
				: null,
		...zoneCalibrationDeltas(a.summary.calibrationZones, b.summary.calibrationZones),
		chirpsFit,
		rainSource,
		plausibility: comparePlausibility(a.summary.plausibility, b.summary.plausibility),
		wr2012:
			wa || wb
				? {
						marRatioOverlap: metricDelta(wa?.overlap?.ratio, wb?.overlap?.ratio),
						marRatioWhole: metricDelta(wa?.whole.ratio, wb?.whole.ratio),
						lowFlowRatio: metricDelta(wa?.lowFlowRatio, wb?.lowFlowRatio),
						patternCorrelation: metricDelta(wa?.patternCorrelation, wb?.patternCorrelation)
					}
				: null
	};
}

/** Years a site's high-flow components were met ÷ years they were required, over every component; null without one. */
function highFlowRate(s: EwrAssuranceSite | null): number | null {
	const h = s?.highFlows ?? [];
	const req = h.reduce((n, c) => n + c.overall.required, 0);
	return req ? h.reduce((n, c) => n + c.overall.met, 0) / req : null;
}

/** Pair each EWR site's Reserve compliance across the runs: the outlet with the outlet, gauges by id then name. */
function compareAssurance(ra: EwrAssuranceSite[] | undefined, rb: EwrAssuranceSite[] | undefined): EwrAssuranceDelta[] | null {
	const a = ra ?? [];
	const b = rb ?? [];
	if (!a.length && !b.length) return null;
	const key = (s: EwrAssuranceSite) => (s.isOutlet ? '(outlet)' : (s.nodeId ?? ''));
	const m = matchByIdThenName(a, b, key, (s) => (s.isOutlet ? '(outlet)' : s.name));
	const tableOf = (s: EwrAssuranceSite) => ({
		source: s.source,
		component: s.component,
		unit: s.unit,
		naturalSource: s.naturalSource,
		scale: s.scale,
		points: s.points,
		ewr: s.byMonth.map((x) => x.fdc.map((f) => f.required)),
		// Engine ≥ 0.33.0: whether low flows are split out, and the high-flow components (not their yearly results).
		lowFlow: !!s.lowFlow,
		highFlows: (s.highFlows ?? []).map((h) => [h.label, h.months, h.peakM3s, h.durationDays, h.perYear])
	});
	const row = (x: EwrAssuranceSite | null, y: EwrAssuranceSite | null): EwrAssuranceDelta => ({
		name: (y ?? x)!.name,
		isOutlet: (y ?? x)!.isOutlet,
		onlyIn: x && y ? null : x ? 'a' : 'b',
		tableChanged: !!x && !!y && !same(tableOf(x), tableOf(y)),
		rate: metricDelta(x?.overall.rate, y?.overall.rate),
		monthsNotMet: metricDelta(x ? x.overall.months - x.overall.met : null, y ? y.overall.months - y.overall.met : null),
		months: metricDelta(x?.overall.months, y?.overall.months),
		deficitM3: metricDelta(x?.overall.deficitM3, y?.overall.deficitM3),
		longestNotMetRun: metricDelta(x?.overall.longestNotMetRun, y?.overall.longestNotMetRun),
		fdcRate: metricDelta(x?.fdc.rate, y?.fdc.rate),
		byMonth: Array.from({ length: 12 }, (_, i) => metricDelta(x?.byMonth[i]?.rate, y?.byMonth[i]?.rate)),
		lowFlowRate: metricDelta(x?.lowFlow?.rate, y?.lowFlow?.rate),
		highFlowRate: metricDelta(highFlowRate(x), highFlowRate(y)),
		timeNotMet: metricDelta(x?.daily?.timeNotMet, y?.daily?.timeNotMet),
		volumeNotMet: metricDelta(x?.daily?.volumeNotMet, y?.daily?.volumeNotMet),
		ewrPctNmar: metricDelta(x?.ewrPctNmar?.pct, y?.ewrPctNmar?.pct)
	});
	const rows = [...m.pairs.map(([x, y]) => row(x, y)), ...m.onlyA.map((x) => row(x, null)), ...m.onlyB.map((y) => row(null, y))];
	return rows.sort((p, q) => Number(q.isOutlet) - Number(p.isOutlet));
}

// ---------------------------------------------------------------------------
// diffInputs
// ---------------------------------------------------------------------------

const WY_MONTHS = ['Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep'];
const CAL_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const nf = new Map<number, Intl.NumberFormat>();
/** Grouped with the app's thousands separator, up to `digits` decimals (trailing zeros dropped). */
export function fmtValue(v: unknown, digits = 3): string {
	if (v === null || v === undefined) return 'none';
	if (typeof v !== 'number') return String(v);
	if (!Number.isFinite(v)) return '–';
	let f = nf.get(digits);
	if (!f) {
		f = new Intl.NumberFormat('en-US', { maximumFractionDigits: digits, useGrouping: true });
		nf.set(digits, f);
	}
	const s = regroup(f.format(v));
	return s === '-0' ? '0' : s;
}

/** A value formatter; `extra` decimals beyond its own are asked for by fmtChange() when two different numbers would read the same. */
export type ValueFmt = (v: unknown, extra?: number) => string;
const plain: ValueFmt = (v, extra = 0) => fmtValue(v, 3 + extra);
const pct: ValueFmt = (v, extra = 0) => (typeof v === 'number' ? `${fmtValue(v * 100, 2 + extra)}%` : fmtValue(v));

/** Calendar months 1–12 → "Oct–Mar" style (water-year order). */
export function describeCalendarMonths(months: readonly number[]): string {
	const order = [10, 11, 12, 1, 2, 3, 4, 5, 6, 7, 8, 9];
	const set = new Set(months);
	if (set.size === 0) return 'no months';
	if (order.every((m) => set.has(m))) return 'all year';
	const runs: number[][] = [];
	for (const m of order) {
		if (!set.has(m)) continue;
		const last = runs[runs.length - 1];
		if (last && order.indexOf(last[last.length - 1]!) === order.indexOf(m) - 1) last.push(m);
		else runs.push([m]);
	}
	const name = (m: number) => CAL_MONTHS[m - 1] ?? String(m);
	return runs.map((r) => (r.length > 2 ? `${name(r[0]!)}–${name(r[r.length - 1]!)}` : r.map(name).join(', '))).join(', ');
}

const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
/** A month list as a sorted set: order and repeats don't change which months apply. */
const monthSet = (v: unknown) => [...new Set(Array.isArray(v) ? v : [])].sort((p, q) => Number(p) - Number(q));

/**
 * "a → b" through a formatter, with more decimals until two different numbers
 * never read the same on both sides (issue #830: 400 000.4 → 400 000 m³ read
 * "400 000 → 400 000"). `fmt` takes the extra decimals as its second argument.
 */
export function fmtChange(fmt: ValueFmt, a: unknown, b: unknown): string {
	let sa = fmt(a);
	let sb = fmt(b);
	if (sa === sb && typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b) && a !== b) {
		for (let extra = 1; extra <= 15 && sa === sb; extra++) {
			sa = fmt(a, extra);
			sb = fmt(b, extra);
		}
	}
	return `${sa} → ${sb}`;
}

/** A signed change: "+12", "−1 200" (a true minus), "0". */
function signed(d: number, fmt: ValueFmt = plain): string {
	const s = fmt(Math.abs(d));
	return d > 0 ? `+${s}` : d < 0 ? `−${s}` : s;
}

/**
 * Describe a changed 12-value water-year table: the months that changed with
 * their values when there are a few; otherwise how many, with the size of the
 * change (issue #830: zeroing a table and halving it must not read alike):
 * the table's total before and after with its signed change, and the month
 * that moved most.
 */
function monthlyChange(a: unknown, b: unknown, unit: string): string | null {
	const xa = Array.isArray(a) ? a : [];
	const xb = Array.isArray(b) ? b : [];
	const u = unit ? ` ${unit}` : '';
	const changed: string[] = [];
	let biggest: { i: number; d: number } | null = null; // i: its line in `changed`
	let ta = 0;
	let tb = 0;
	let numeric = true;
	for (let i = 0; i < Math.max(12, xa.length, xb.length); i++) {
		const va = xa[i] ?? null;
		const vb = xb[i] ?? null;
		const na = typeof va === 'number' && Number.isFinite(va);
		const nb = typeof vb === 'number' && Number.isFinite(vb);
		if (na) ta += va;
		else if (va !== null) numeric = false;
		if (nb) tb += vb;
		else if (vb !== null) numeric = false;
		if (same(xa[i], xb[i])) continue;
		changed.push(`${WY_MONTHS[i] ?? `#${i + 1}`} ${fmtChange(plain, xa[i], xb[i])}`);
		const d = (nb ? vb : 0) - (na ? va : 0);
		if (!biggest || Math.abs(d) > Math.abs(biggest.d)) biggest = { i: changed.length - 1, d };
	}
	if (changed.length === 0) return null;
	if (changed.length <= 3) return changed.join(', ') + u;
	const size: string[] = [];
	// Rounded to 12 significant digits, so float noise in a sum neither reads as a change nor shows as one.
	const tidy = (v: number) => Number(v.toPrecision(12));
	if (numeric) size.push(`total ${fmtChange(plain, tidy(ta), tidy(tb))}${u} (${signed(tidy(tb - ta))})`);
	if (biggest) size.push(`most in ${changed[biggest.i]}${u}`);
	return `changed in ${changed.length} months${size.length ? `: ${size.join(', ')}` : ''}`;
}

/** A monthly row that may be absent (null = off): set or cleared reads as the whole row, Oct–Sep; otherwise as monthlyChange. */
function optionalMonthlyChange(a: unknown, b: unknown, unit: string, none: string): string | null {
	const has = (x: unknown) => Array.isArray(x) && x.length > 0;
	const row = (x: unknown) => `${(x as unknown[]).map((v) => fmtValue(v)).join(', ')}${unit ? ` ${unit}` : ''} (Oct–Sep)`;
	if (!has(a) && !has(b)) return null;
	if (!has(a)) return `${none} → ${row(b)}`;
	if (!has(b)) return `${row(a)} → ${none}`;
	return monthlyChange(a, b, unit);
}

/**
 * A node's dated demand factors (engine ≥ 1.82.0, NetworkNode.demandFactorWindows) in words: each window's
 * dates, its factor (one value when every month is the same) and its part; "none" when there are none.
 */
function demandWindowsText(v: unknown): string {
	if (!Array.isArray(v) || v.length === 0) return 'none';
	return v
		.map((w) => {
			if (!w || typeof w !== 'object') return '?';
			const x = w as { from?: unknown; to?: unknown; factor?: unknown; part?: unknown };
			const f = Array.isArray(x.factor) ? x.factor : [];
			const moved = f.filter((k) => k !== 1);
			const factor = moved.length && moved.every((k) => k === moved[0]) ? `× ${fmtValue(moved[0])}${moved.length < f.length ? ` in ${moved.length} month${moved.length === 1 ? '' : 's'}` : ''}` : `× ${f.map((k) => fmtValue(k)).join(', ')} (Oct–Sep)`;
			return `${typeof x.from === 'string' ? x.from : 'the start'} – ${typeof x.to === 'string' ? x.to : 'the end'} ${factor}${typeof x.part === 'string' ? ` (${x.part})` : ''}`;
		})
		.join('; ');
}

function arrayChange(a: unknown, b: unknown): string {
	const xa = Array.isArray(a) ? a : [];
	const xb = Array.isArray(b) ? b : [];
	let n = 0;
	for (let i = 0; i < Math.max(xa.length, xb.length); i++) if (!same(xa[i], xb[i])) n++;
	const len = xa.length !== xb.length ? ` (${xa.length} → ${xb.length} values)` : '';
	return `${n} value${n === 1 ? '' : 's'} changed${len}`;
}

/**
 * GR4J's potential-evaporation input in words (engine ≥ 0.31.0, issue #39):
 * "pan coefficient × A-pan", or "monthly PE, 1,234 mm/yr (source: …)".
 */
export function peText(pe: PeInput): string {
	if (pe.kind !== 'monthly') return 'pan coefficient × A-pan';
	const total = pe.mm.reduce((a, v) => a + v, 0);
	const source = pe.source.trim();
	return `monthly PE, ${fmtValue(total, 0)} mm/yr (${source ? `source: ${source}` : 'no source given'})`;
}

/**
 * The change of settings.pe between two runs, or null. A run saved without
 * one (engine < 0.31.0) ran pan coefficient × A-pan. Two monthly rows name the
 * months that changed (or how many) and the annual totals; a reworded source
 * note is listed too, since it is part of the run's record.
 */
function peChange(ra: unknown, rb: unknown): string | null {
	const a = resolvePe(ra, []);
	const b = resolvePe(rb, []);
	if (same(a, b)) return null;
	if (a.kind !== 'monthly' || b.kind !== 'monthly') return `${peText(a)} → ${peText(b)}`;
	const parts: string[] = [];
	const rows = monthlyChange(a.mm, b.mm, 'mm');
	if (rows) {
		const total = (x: readonly number[]) => fmtValue(x.reduce((s, v) => s + v, 0), 0);
		parts.push(`monthly PE ${rows} (${total(a.mm)} → ${total(b.mm)} mm/yr)`);
	}
	if (a.source.trim() !== b.source.trim()) parts.push(`source "${a.source.trim()}" → "${b.source.trim()}"`);
	return parts.length ? parts.join('; ') : null;
}

/** An areal rainfall correction in words (engine ≥ 1.13.0): "none", or "× 1.9 (map: …)" / "× 1.5–2.1 by month (…)". */
export function arealRainText(a: ArealRain | null): string {
	if (!a) return 'none';
	const lo = Math.min(...a.factors);
	const hi = Math.max(...a.factors);
	const f = lo === hi ? `× ${fmtValue(lo, 3)}` : `× ${fmtValue(lo, 3)}–${fmtValue(hi, 3)} by month`;
	return `${f} (${a.method}: ${a.source})`;
}

/**
 * The change of settings.arealRain between two runs, or null. A run saved
 * without one (engine < 1.13.0) ran with none. Two corrections name the months
 * whose factor changed; a changed method or source note is listed too, since
 * it is part of the run's record.
 */
function arealRainChange(ra: unknown, rb: unknown): string | null {
	const a = resolveArealRain(ra, []);
	const b = resolveArealRain(rb, []);
	if (same(a, b)) return null;
	if (!a || !b) return `${arealRainText(a)} → ${arealRainText(b)}`;
	const parts: string[] = [];
	const rows = monthlyChange(a.factors, b.factors, '');
	if (rows) parts.push(`factors ${rows}`);
	if (a.method !== b.method) parts.push(`method ${a.method} → ${b.method}`);
	if (a.source !== b.source) parts.push(`source "${a.source}" → "${b.source}"`);
	return parts.length ? parts.join('; ') : null;
}
const AREAL_RAIN_LABEL = 'Areal rainfall correction (GR4J)';
const UNIT_RAIN_LABEL = 'Runoff from each unit’s own rain';

/**
 * settings.unitRain in words (engine ≥ 1.78.0): "off", or "on (gauge MAP 600 mm (source); MAP period …)". "off" is
 * a run's stored setting that chose Fragmentation (absent, null or `catchment`), as engines before 1.109.0 ran it;
 * a run's stored settings from 1.109.0 (issue #658) always hold Per unit (the backend writes it, migration 286).
 */
export function unitRainText(raw: unknown): string {
	if (!storedPerUnit(raw)) return 'off';
	const u = resolveUnitRain(raw, []);
	const gauge = u.gaugeMapMm != null ? `gauge MAP ${fmtValue(u.gaugeMapMm, 0)} mm${u.gaugeMapSource ? ` (${u.gaugeMapSource})` : ''}` : 'no gauge MAP';
	const p = u.mapPeriod ?? DEFAULT_UNIT_MAP_PERIOD;
	// The reference gauge and unit (engine ≥ 1.80.0), only when set, so a setting without one reads as before.
	const ref = u.reference ? `; reference gauge ${u.reference.gauge} at the unit ${u.reference.unitId}` : '';
	// The units' CHIRPS drivers (engine ≥ 1.114.0), only when set, so a setting without them reads as before.
	const drivers = Object.entries(u.chirpsUnits ?? {});
	const chirps = drivers.length ? `; CHIRPS as the driver of ${drivers.map(([id, c]) => `the unit ${id} (${c.correction === 'raw' ? 'raw' : 'bias-corrected'})`).join(', ')}` : '';
	// The units' satellite rain (engine ≥ 1.126.0, issue #1007), only when set, so a setting without it reads as before.
	const sat = Object.entries(u.satelliteUnits ?? {});
	const satellite = sat.length ? `; satellite rain ${sat.map(([id, c]) => `${UNIT_SATELLITE_LABEL[c]} at the unit ${id}`).join(', ')}` : '';
	return `on (${gauge}; MAP period ${dayText(p.start)} to ${dayText(p.end)}${ref}${chirps}${satellite})`;
}

/** The change of settings.unitRain between two runs, or null. A run saved without it (engine < 1.78.0) ran on the catchment rain. */
function unitRainChange(ra: unknown, rb: unknown): string | null {
	const a = unitRainText(ra);
	const b = unitRainText(rb);
	return a === b ? null : `${a} → ${b}`;
}
const DROUGHT_RESTRICTION_LABEL = 'Drought restriction rule';
const RAIN_STATIONS_LABEL = 'Rainfall stations';

type StationName = (id: string) => string;

/** One area's station in words: "Hill station", "Hill station, not scaled to MAP, gaps corrected against Low station", or "none". */
function stationAssignmentText(raw: unknown, stationName: StationName): string {
	const a = raw as { stationId?: unknown; scaleToMap?: unknown; correctAgainst?: unknown } | null | undefined;
	if (!a || typeof a.stationId !== 'string') return 'none';
	const parts = [stationName(a.stationId)];
	if (a.scaleToMap === false) parts.push('not scaled to MAP');
	if (typeof a.correctAgainst === 'string' && a.correctAgainst !== a.stationId) parts.push(`gaps corrected against ${stationName(a.correctAgainst)}`);
	// The patching priority (engine ≥ 1.105.0, issue #612), when it isn't the default [CHIRPS].
	const chain = patchChainOfSetting((a as { patch?: unknown }).patch, a.stationId);
	if (chain.join() !== 'chirps') parts.push(`gaps patched from ${chain.length ? chain.map((k) => (k === 'chirps' ? 'CHIRPS' : stationName(k.slice('station:'.length)))).join(' then ') : 'nothing'}`);
	return parts.join(', ');
}

const rangesText = (v: unknown) => (Array.isArray(v) && v.length ? v.map((r) => (Array.isArray(r) ? `${r[0]} to ${r[1]}` : String(r))).join(', ') : 'none');

/**
 * What changed in settings.rainStations between two runs (engine ≥ 1.91.0,
 * issue #553), one line each: the catchment's station, each unit's, the
 * catchment MAP, where a station's CHIRPS is read, each station's unreliable
 * periods, and a station's MAP as the run read it (the snapshot's stations).
 * A run without it ran the rain as before (§2.4, §2.4h). The engine-only
 * pinned factors are not a setting, so not compared.
 */
function rainStationChanges(
	ra: unknown,
	rb: unknown,
	siteName: (id: string) => string,
	stationsA?: RunInputsSnapshot['stations'],
	stationsB?: RunInputsSnapshot['stations'],
	recordName: (id: string) => string = (id) => id
): string[] {
	const a = (ra ?? {}) as Record<string, unknown>;
	const b = (rb ?? {}) as Record<string, unknown>;
	// A station by its name; another rain record's unreliable periods (engine ≥ 1.102.0) by its series' label.
	const stationName: StationName = (id) => stationsB?.[id]?.name ?? stationsA?.[id]?.name ?? recordName(id);
	const out: string[] = [];
	const ca = stationAssignmentText(a.catchment, stationName);
	const cb = stationAssignmentText(b.catchment, stationName);
	if (ca !== cb) out.push(`the catchment's station: ${ca} → ${cb}`);
	const ua = (a.units ?? {}) as Record<string, unknown>;
	const ub = (b.units ?? {}) as Record<string, unknown>;
	for (const id of [...new Set([...Object.keys(ua), ...Object.keys(ub)])].sort((x, y) => siteName(x).localeCompare(siteName(y)))) {
		const x = stationAssignmentText(ua[id], stationName);
		const y = stationAssignmentText(ub[id], stationName);
		if (x !== y) out.push(`${siteName(id)}'s station: ${x} → ${y}`);
	}
	const mapText = (mm: unknown, src: unknown) => (typeof mm === 'number' ? `${fmtValue(mm, 0)} mm${typeof src === 'string' && src ? ` (${src})` : ''}` : "the units' area-weighted mean");
	const ma = mapText(a.catchmentMapMm, a.catchmentMapSource);
	const mb = mapText(b.catchmentMapMm, b.catchmentMapSource);
	if (ma !== mb) out.push(`catchment MAP: ${ma} → ${mb}`);
	const sa = (a.sites ?? {}) as Record<string, { unitId?: string } | undefined>;
	const sb = (b.sites ?? {}) as Record<string, { unitId?: string } | undefined>;
	const siteText = (v: { unitId?: string } | undefined) => (v?.unitId ? `the CHIRPS of ${siteName(v.unitId)}` : 'its own cell, if any');
	for (const id of new Set([...Object.keys(sa), ...Object.keys(sb)])) {
		if (!same(sa[id]?.unitId ?? null, sb[id]?.unitId ?? null)) out.push(`${stationName(id)}'s CHIRPS: ${siteText(sa[id])} → ${siteText(sb[id])}`);
	}
	const pa = (a.unreliable ?? {}) as Record<string, unknown>;
	const pb = (b.unreliable ?? {}) as Record<string, unknown>;
	for (const id of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
		const x = rangesText(pa[id]);
		const y = rangesText(pb[id]);
		if (x !== y) out.push(`${stationName(id)}'s unreliable periods: ${x} → ${y}`);
	}
	// A station's MAP as each run read it (both runs must have recorded the station, else nothing to compare).
	if (stationsA && stationsB) {
		for (const id of Object.keys(stationsB)) {
			const x = stationsA[id];
			const y = stationsB[id];
			if (!x || !y) continue;
			const t = (m: { mapMm: number | null; mapSource: string | null }) => (m.mapMm === null ? 'none' : `${fmtValue(m.mapMm, 0)} mm${m.mapSource ? ` (${m.mapSource})` : ''}`);
			if (t(x) !== t(y)) out.push(`${y.name}'s MAP: ${t(x)} → ${t(y)}`);
		}
	}
	return out;
}

const withUnit =
	(unit: string, digits = 3): ValueFmt =>
	(v, extra = 0) =>
		v === null || v === undefined ? 'none' : `${fmtValue(v, digits + extra)} ${unit}`;

interface ScalarField {
	label: string;
	fmt: ValueFmt;
}

const EWR_SPLIT_FIELD = 'EWR split between units by';
const FLOW_SHARE_FIELD = 'Flow-share method';
const HI_LO_FIELD = 'Hi/lo MAP split';
/** The engine version that retired settings.flowShareMethod, settings.hiLoSplit and the nodes' high-, low-MAP and specific shares (issue #616). */
export const FLOW_SHARE_RETIRED_IN = EWR_SPLIT_RETIRED_IN;
const flowShareText: ValueFmt = (v) => (v === 'hiLo' ? 'Hi/Lo MAP' : v === 'manual' ? 'specific shares' : v === 'area' || v === undefined ? 'area' : String(v));
const flowShareGone = `removed in engine ${FLOW_SHARE_RETIRED_IN} (the flow is split by ${EWR_SPLIT_LABEL.naturalMar})`;
const ewrSplitText: ValueFmt = (v) => (v === 'naturalMar' ? EWR_SPLIT_LABEL.naturalMar : v === 'flowShare' || v === undefined ? EWR_SPLIT_LABEL.flowShare : String(v));

/** The settings calibrationLocationChanges words (issue #659), not the generic loop. */
const LOCATION_KEYS = new Set(['calibrationSiteNodeId', 'calibrationZones', 'calibrateAtOutlet', 'calibrationRest', 'unitParamsFrom']);
const HEADLINE_LABEL = 'Headline calibration location';
const REST_LABEL = 'Units outside every calibration location take';
const PARAMS_FROM_LABEL = 'Parameters from';
const REST_TEXT: Record<CalibrationRest, string> = {
	nearest: 'the nearest location upstream',
	headline: 'the headline location’s parameters',
	default: 'the catchment parameters'
};

const SETTINGS_FIELDS: Record<string, ScalarField> = {
	februaryDays: { label: 'Days in February', fmt: plain },
	effectiveRainFraction: { label: 'Effective rain fraction', fmt: plain },
	effectiveRainStoreMm: { label: 'Soil-water store (effective rain carry-over)', fmt: withUnit('mm') },
	lakeEvapFactor: { label: 'Dam evaporation factor (× A-pan)', fmt: plain },
	// Engine ≥ 0.32.0; absent = the default 0.9. Changes only the reported annual reliability.
	assuranceAnnualThreshold: { label: 'Annual assurance threshold', fmt: pct },
	// Engine ≥ 1.18.0 (issue #72); a snapshot without them compared only, at ±10 %.
	allocationMode: { label: 'Allocation mode', fmt: (v) => ALLOCATION_MODE_LABEL[(v ?? 'none') as AllocationMode] ?? String(v) },
	allocationTolerance: { label: 'Allocation comparison band', fmt: (v) => `±${pct(v)}` },
	// Issue #71 (ER3): the rule an evidence report's cited ensemble must follow; never changes a result. Absent = not declared.
	evidenceUncertaintyRule: { label: 'Declared uncertainty rule (evidence)', fmt: declaredRuleText },
	// Engines up to 1.104.x, retired in 1.105.0 (issue #616): compared by flowShareChanges, not the loop.
	flowShareMethod: { label: FLOW_SHARE_FIELD, fmt: flowShareText },
	// Engines 1.94.0 – 1.104.x (issue #553), retired in 1.105.0 (issue #615): compared by ewrSplitChange, not the loop.
	ewrSplit: { label: EWR_SPLIT_FIELD, fmt: ewrSplitText },
	// Engine ≥ 1.3.0 (issue #64); a snapshot without them ran the defaults, which is what older runs did.
	ewrChargeSource: {
		label: 'EWR charge follows',
		fmt: (v) => (v === 'ruleTable' ? 'the Reserve rule tables' : v === 'pragmatic' || v === undefined ? 'the pragmatic EWR' : String(v))
	},
	lowFlowMeasure: {
		label: 'Low flows judged on',
		fmt: (v) => (v === 'baseflow' ? 'base flow (Lyne–Hollick filter)' : v === 'total' || v === undefined ? 'the month’s total flow' : String(v))
	},
	// Engine ≥ 0.31.1; provenance only. A snapshot without it had none.
	panCoefficientSource: { label: 'Pan coefficient source', fmt: (v) => (typeof v === 'string' && v ? `"${v}"` : 'none') },
	// Engine ≥ 1.49.0; provenance only (a lake-factor preset's note). A snapshot without it had none.
	lakeEvapFactorSource: { label: 'Dam evaporation factor source', fmt: (v) => (typeof v === 'string' && v ? `"${v}"` : 'none') },
	runoffModel: { label: 'Runoff model', fmt: (v) => (v === 'legacy' ? 'legacy (the original workbook’s recession)' : v === 'gr4j' ? 'GR4J' : String(v)) },
	// Engine ≥ 1.117.0 (model.md §2.3b); a snapshot without it ran on the one row.
	apanBasis: {
		label: 'A-pan the units run on',
		fmt: (v) => (v === 'units' ? 'each unit’s own (CCWR A-pan (Hydrological Unit))' : 'the one A-pan row')
	},
	chirpsBiasCorrection: {
		label: 'CHIRPS bias correction',
		fmt: (v) => (v === 'monthly' ? 'monthly factors' : v === 'none' ? 'raw CHIRPS' : String(v))
	},
	// Engine ≥ 0.29.0; a snapshot without it takes the default, 'all', which is what older runs did.
	chirpsFitPeriod: { label: 'CHIRPS fit period', fmt: (v) => (v === 'all' || Array.isArray(v) ? fitPeriodText(v as never) : String(v)) },
	// Engine ≥ 1.53.0 (CR-23); a snapshot without it ran without (null, the default).
	chirpsQuantileMap: {
		label: 'CHIRPS quantile map',
		fmt: (v) => {
			const w = v && typeof v === 'object' ? (v as { wetDayMm?: unknown }).wetDayMm : undefined;
			return w === undefined ? 'off (the monthly factor alone)' : `on (wet days ≥ ${fmtValue(w)} mm)`;
		}
	},
	// Engine ≥ 1.101.0 (issue #604 R4-B); a snapshot without it ran on CHIRPS alone (null, the default).
	gapRain: { label: 'Gap-filling product', fmt: gapRainText },
	// Engine ≥ 0.30.0; a snapshot without it had none.
	rainSource: { label: 'Rain-source periods', fmt: rainSourceText },
	simulationStart: { label: 'Simulation start', fmt: (v) => (v ? String(v) : 'first day with rain') },
	simulationEnd: { label: 'Simulation end', fmt: (v) => (v ? String(v) : 'last day with rain') },
	// Engine ≥ 0.44.0; set only by the seasonal outlook's members, never a project setting.
	demandFactorFrom: { label: 'Demand factors apply from', fmt: (v) => (v ? String(v) : 'the run start') },
	// Engine ≥ 0.46.0; set only by the review triggers' members, never a project setting.
	damStorageReset: {
		label: 'Dam storage set',
		fmt: (v) => {
			const r = v as { date?: unknown; storageM3?: Record<string, unknown> } | null | undefined;
			if (!r || typeof r !== 'object') return 'none';
			const dams = r.storageM3 && typeof r.storageM3 === 'object' ? Object.entries(r.storageM3).map(([id, m3]) => `${id} ${String(m3)} m³`) : [];
			return `on ${String(r.date)}: ${dams.join(', ') || 'no dam'}`;
		}
	},
	reportStart: { label: 'Curtailment report start', fmt: (v) => (v ? String(v) : 'start of run') },
	reportEnd: { label: 'Curtailment report end', fmt: (v) => (v ? String(v) : 'end of run') },
	calibrationStart: { label: 'Calibration window start', fmt: (v) => (v ? String(v) : 'start of record') },
	calibrationEnd: { label: 'Calibration window end', fmt: (v) => (v ? String(v) : 'end of record') },
	calibrationFlowKind: { label: 'Calibration flow series', fmt: (v) => (v ? (SERIES_LABELS[String(v)] ?? String(v)) : 'default (observed, else logger)') },
	// Engine ≥ 1.41.0 the calibration site; engine 1.110.0 (issue #659) the headline location's pointer, null = automatic.
	// Worded by diffSettings with the gauge's name (calibrationLocationChanges), not by this formatter.
	calibrationSiteNodeId: { label: HEADLINE_LABEL, fmt: (v) => (v ? `gauge node ${String(v)}` : 'automatic') },
	// Engine 1.106.0 (issue #555); a snapshot without it (or with [] or every row unticked) ran one parameter set.
	calibrationZones: { label: 'Calibration locations', fmt: calibrationZonesText },
	// Engine 1.110.0 (issue #659): worded by calibrationLocationChanges. A snapshot from before is read through
	// normalizeCalibrationLocations (diffInputs), so it compares as what it ran.
	calibrateAtOutlet: { label: 'Calibrate at the outlet', fmt: (v) => (v === false ? 'no' : 'yes') },
	calibrationRest: { label: REST_LABEL, fmt: (v) => REST_TEXT[calibrationRestOf({ calibrationRest: v as CalibrationRest })] },
	unitParamsFrom: { label: PARAMS_FROM_LABEL, fmt: (v) => `${Object.keys(v && typeof v === 'object' ? v : {}).length} unit(s) assigned` }
};

/** The ticked calibration zones and their parameters, in one line (the label's formatter; the input diff words each zone, calibrationZoneChanges). */
function calibrationZonesText(v: unknown): string {
	const ticked = (Array.isArray(v) ? v : []).filter((z): z is { nodeId: string; gr4j?: Record<string, unknown> | null } => !!z && typeof z === 'object' && (z as { enabled?: unknown }).enabled === true);
	if (!ticked.length) return 'none (one parameter set)';
	return ticked.map((z) => `gauge node ${z.nodeId} (${zoneParamsText(z.gr4j)})`).join('; ');
}
/** Engine ≥ 0.31.0; a snapshot without settings.pe ran pan coefficient × A-pan. */
const PE_LABEL = 'Potential evaporation (GR4J)';
const DATA_QUALITY_FIELDS: Record<string, ScalarField> = {
	agreementMinRatio: { label: 'gauge/logger lowest ratio', fmt: pct },
	agreementMaxRatio: { label: 'gauge/logger highest ratio', fmt: pct },
	agreementMinDays: { label: 'gauge/logger minimum shared days', fmt: withUnit('days') },
	// Engine ≥ 1.20.0 (issue #66); a snapshot without them ran the defaults (effectiveSettings merges them in).
	outlierFactorRain: { label: 'rain outlier factor', fmt: (v) => `${fmtValue(v)}× the 99th percentile` },
	outlierFactorFlow: { label: 'flow outlier factor', fmt: (v) => `${fmtValue(v)}× the 99th percentile` },
	flatlineRainDays: { label: 'rain flat-line', fmt: withUnit('days') },
	flatlineEvapDays: { label: 'A-pan flat-line', fmt: withUnit('days') },
	flatlineFlowMinDays: { label: 'flow flat-line floor', fmt: withUnit('days') },
	flatlineFlowMaxDays: { label: 'flow flat-line cap', fmt: withUnit('days') },
	zeroRunRule: {
		label: 'zero-rain run rule',
		fmt: (v) => (v === 'wetDays' ? 'days in the wet season' : v === 'usualRain' ? 'share of the usual annual rain' : String(v))
	},
	zeroRunMinWetDays: { label: 'zero-rain run wet-season days', fmt: withUnit('days') },
	zeroRunUsualShare: { label: 'zero-rain run share of usual annual rain', fmt: pct },
	zeroRunMinDays: { label: 'zero-rain run minimum length', fmt: withUnit('days') },
	zeroRunChirpsCheck: { label: 'zero-rain run CHIRPS check', fmt: (v) => (v === true ? 'on' : v === false ? 'off' : String(v)) },
	lowVsChirpsRatio: { label: 'low vs CHIRPS ratio', fmt: pct },
	lowVsChirpsBaseline: {
		label: 'low vs CHIRPS usual ratio',
		fmt: (v) => (v === 'record' ? 'whole-record median' : v === 'moving' ? 'moving median (±5 years)' : String(v))
	},
	lowVsChirpsMinimum: {
		label: 'low vs CHIRPS minimum CHIRPS rain',
		fmt: (v) => (v === 'fixed' ? '50 mm' : v === 'scaled' ? 'max(50 mm, 25 % of median annual CHIRPS)' : String(v))
	}
};
const SETTINGS_MONTHLY: Record<string, { label: string; unit: string }> = {
	apanMm: { label: 'A-pan evaporation', unit: 'mm' },
	ewrPragmaticM3PerDay: { label: 'Pragmatic EWR', unit: 'm³/day' },
	panCoefficient: { label: 'Pan coefficient', unit: '' }
};
const GR4J_FIELDS: Record<string, ScalarField> = {
	x1: { label: 'production store X1', fmt: withUnit('mm') },
	x2: { label: 'groundwater exchange X2', fmt: withUnit('mm/day') },
	x3: { label: 'routing store X3', fmt: withUnit('mm') },
	x4: { label: 'unit hydrograph time base X4', fmt: withUnit('days') },
	warmupDays: { label: 'warm-up', fmt: withUnit('days') }
};
/** Calibration settings; all but the rain threshold and catchment area belonged to the legacy runoff model (engine < 1.0.0). */
const CALIBRATION_FIELDS: Record<string, ScalarField> = {
	a: { label: 'peak flow coefficient a', fmt: plain },
	b: { label: 'peak flow exponent b', fmt: plain },
	rainThresholdMm: { label: 'rain threshold', fmt: withUnit('mm') },
	summerFactor: { label: 'summer factor', fmt: plain },
	winterFactor: { label: 'winter factor', fmt: plain },
	baseFlowInitial: { label: 'initial base flow', fmt: withUnit('m³/day') },
	catchmentAreaKm2: { label: 'catchment area', fmt: (v) => (v === null || v === undefined ? 'sum of unit areas' : `${fmtValue(v)} km²`) },
	baseResetRatio: { label: 'base-flow reset ratio', fmt: plain },
	winterTodayRainMm: { label: 'winter switch (rain today)', fmt: withUnit('mm') },
	winterNextDayRainMm: { label: 'winter switch (rain yesterday)', fmt: withUnit('mm') },
	shiftPeakIndexLo: { label: 'recession start index (large events)', fmt: plain },
	shiftPeakIndexHi: { label: 'recession start index (small events)', fmt: plain },
	amplitudeM3Day: { label: 'amplitude', fmt: withUnit('m³/day') },
	recessionDaysMax: { label: 'max recession days', fmt: withUnit('days') }
};
const CALIBRATION_ARRAYS: Record<string, string> = {
	recessionFactors: 'recession factors',
	recessionCurveM3Day: 'recession curve'
};

/**
 * Settings as the engine sees them: stored values merged over the defaults.
 * A run saved without a runoff model predates the setting (engine 0.5.0), so
 * it ran legacy, whatever today's default is; one without a soil-water store
 * predates it (engine 0.14.0), so it ran with none (0 mm); one without
 * zeroRainRuns predates it (engine 0.15.0), so it ran flagged zero runs as
 * recorded; one whose zeroRainRuns has no accumulationMode predates that
 * (engine 0.20.0), so it ran multi-day accumulations as recorded.
 */
function effectiveSettings(raw: RunInputsSnapshot['settings'] | undefined): Record<string, unknown> {
	const d = defaultProjectSettings() as unknown as Record<string, unknown>;
	const r = (raw ?? {}) as Record<string, unknown>;
	return {
		...d,
		...r,
		runoffModel: r.runoffModel ?? 'legacy',
		// Engine ≥ 1.117.0: absent, null and 'catchment' all run on the one A-pan row.
		apanBasis: r.apanBasis === 'units' ? 'units' : 'catchment',
		// Runs store settings merged over the defaults, so a snapshot without a
		// store size predates it (engine < 0.14.0) and carried no rain over.
		effectiveRainStoreMm: r.effectiveRainStoreMm ?? 0,
		zeroRainRuns: {
			mode: 'asRecorded',
			keepDry: [],
			missing: [],
			// Multi-day accumulations were left as recorded before engine 0.20.0.
			accumulationMode: 'asRecorded',
			keepReadings: [],
			addAccumulations: [],
			...((r.zeroRainRuns as object | undefined) ?? {})
		},
		// Likewise dams evaporated only from engine 0.16.0 (audit N2).
		lakeEvapFactor: r.lakeEvapFactor ?? 0,
		// Engine ≥ 1.101.0: the gap-filling product as a run takes it (absent, null and CHIRPS alone written out are the same).
		gapRain: resolveGapRain(r.gapRain, []),
		// Engine ≥ 0.32.0: absent means the default; it only changes a reported figure.
		assuranceAnnualThreshold: r.assuranceAnnualThreshold ?? DEFAULT_ANNUAL_THRESHOLD,
		allocationMode: r.allocationMode ?? 'none',
		allocationTolerance: r.allocationTolerance ?? DEFAULT_ALLOCATION_TOLERANCE,
		evidenceUncertaintyRule: r.evidenceUncertaintyRule ?? null,
		calibration: { ...(d.calibration as object), ...((r.calibration as object | undefined) ?? {}) },
		dataQuality: { ...(d.dataQuality as object), ...((r.dataQuality as object | undefined) ?? {}) },
		// Engine ≥ 1.22.0: absent means the defaults (a run before them had no gauged range, and its fit's flags don't reach it).
		qualityFlags: resolveQualityFlags(r.qualityFlags, []),
		gr4j: { ...(d.gr4j as object), ...((r.gr4j as object | undefined) ?? {}) },
		wr2012: { ...(d.wr2012 as object), ...((r.wr2012 as object | undefined) ?? {}) },
		// Engine ≥ 1.23.0: absent means no record was filled.
		flowGapFill: { ...defaultFlowGapFill(), ...((r.flowGapFill as object | undefined) ?? {}) }
	};
}

/** A record's gap-fill spec in words, for the settings diff (engine ≥ 1.23.0). */
function gapFillText(v: unknown): string {
	if (!v || typeof v !== 'object') return 'not filled';
	const s = v as Partial<FlowGapFillSpec>;
	const parts: string[] = [];
	if (s.interpolateMaxDays) parts.push(`interpolate gaps up to ${s.interpolateMaxDays} days`);
	if (s.donor) parts.push(`fill gaps up to ${s.donorMaxDays ?? '?'} days from the ${gapFillRecordLabel(s.donor)} (${s.donorMinOverlapDays ?? '?'} shared days at least)`);
	return parts.length ? parts.join(', ') : 'not filled';
}

/** What changed in settings.flowGapFill between two runs (engine ≥ 1.23.0). */
function diffFlowGapFill(ra: unknown, rb: unknown): InputChange[] {
	const a = (ra ?? {}) as Record<string, unknown>;
	const b = (rb ?? {}) as Record<string, unknown>;
	const out: InputChange[] = [];
	for (const k of GAP_FILL_KINDS) {
		if (same(a[k] ?? null, b[k] ?? null)) continue;
		const subject = `Gap filling of the ${gapFillRecordLabel(k)}`;
		out.push({ area: 'settings', kind: 'changed', subject, text: `${subject}: ${gapFillText(a[k])} → ${gapFillText(b[k])}` });
	}
	return out;
}

/** settings.gapRain in words: absent and null (and the default written out) are CHIRPS alone. */
function gapRainText(v: unknown): string {
	const g = v && typeof v === 'object' ? (v as { product?: unknown; imergLate?: unknown }) : {};
	const product = g.product === 'era5l' ? 'ERA5-Land' : g.product === 'chirpsThenEra5l' ? 'CHIRPS, then ERA5-Land where CHIRPS has none' : g.product === undefined || g.product === 'chirps' ? 'CHIRPS' : String(g.product);
	return g.imergLate === true ? `${product}, and IMERG Late for the recent days` : product;
}

/**
 * The retired settings.ewrSplit between two snapshots (engines 1.94.0 – 1.104.x; issue #615 retired it in
 * EWR_SPLIT_RETIRED_IN, from which the EWR is always split by each unit's natural MAR). Both recorded it: a change
 * of value, as before. Only A did: B is the later one, which no longer has it (265_retire_ewr_split.sql strips it).
 * Only B did: A is from before 1.94.0, the flow share. Neither: nothing (the engine version line says which engines).
 */
function ewrSplitChange(ra: RunInputsSnapshot['settings'] | undefined, rb: RunInputsSnapshot['settings'] | undefined): string | null {
	const has = (s: unknown) => !!s && typeof s === 'object' && Object.hasOwn(s, 'ewrSplit');
	const va = has(ra) ? (ra as Record<string, unknown>).ewrSplit : undefined;
	const vb = has(rb) ? (rb as Record<string, unknown>).ewrSplit : undefined;
	const gone = `removed in engine ${EWR_SPLIT_RETIRED_IN} (the EWR is split by ${EWR_SPLIT_LABEL.naturalMar})`;
	if (has(ra) && has(rb)) return same(va, vb) ? null : `${EWR_SPLIT_FIELD}: ${ewrSplitText(va)} → ${ewrSplitText(vb)}`;
	if (has(ra)) return `${EWR_SPLIT_FIELD}: ${ewrSplitText(va)} → ${gone}`;
	// Only B recorded it: A is from before 1.94.0, which split by the flow share (the setting's default).
	if (has(rb)) return vb === 'flowShare' ? null : `${EWR_SPLIT_FIELD}: ${ewrSplitText(undefined)} → ${ewrSplitText(vb)}`;
	return null;
}

/**
 * The retired settings.flowShareMethod and settings.hiLoSplit between two snapshots (engines up to 1.104.x; issue
 * #616 retired them in FLOW_SHARE_RETIRED_IN, from which the flow is split by each unit's natural MAR). Both recorded
 * them: a change of value, as before. Only A did: B is the later one, which no longer has them
 * (266_retire_flow_share_method.sql strips them); the split is named only when A ran Hi/Lo MAP. Only B did: A
 * predates the setting, which ran the area shares.
 */
function flowShareChanges(ra: RunInputsSnapshot['settings'] | undefined, rb: RunInputsSnapshot['settings'] | undefined): [string, string][] {
	const out: [string, string][] = [];
	const get = (s: unknown, k: string) => (!!s && typeof s === 'object' && Object.hasOwn(s, k) ? { v: (s as Record<string, unknown>)[k] } : null);
	const ma = get(ra, 'flowShareMethod');
	const mb = get(rb, 'flowShareMethod');
	if (ma && mb) {
		if (!same(ma.v, mb.v)) out.push([FLOW_SHARE_FIELD, `${FLOW_SHARE_FIELD}: ${flowShareText(ma.v)} → ${flowShareText(mb.v)}`]);
	} else if (ma) out.push([FLOW_SHARE_FIELD, `${FLOW_SHARE_FIELD}: ${flowShareText(ma.v)} → ${flowShareGone}`]);
	else if (mb && mb.v !== 'area') out.push([FLOW_SHARE_FIELD, `${FLOW_SHARE_FIELD}: ${flowShareText(undefined)} → ${flowShareText(mb.v)}`]);
	const split = (h: { v: unknown } | null) => ({ hi: 0.5, lo: 0.5, ...((h?.v as object | undefined) ?? {}) }) as Record<string, unknown>;
	const ha = get(ra, 'hiLoSplit');
	const hb = get(rb, 'hiLoSplit');
	if (ma && mb) {
		const a = split(ha);
		const b = split(hb);
		if (!same(a, b)) out.push([HI_LO_FIELD, `${HI_LO_FIELD}: ${fmtValue(a.hi)}/${fmtValue(a.lo)} → ${fmtValue(b.hi)}/${fmtValue(b.lo)}`]);
	} else if (ma?.v === 'hiLo') {
		const a = split(ha);
		out.push([HI_LO_FIELD, `${HI_LO_FIELD}: ${fmtValue(a.hi)}/${fmtValue(a.lo)} → ${flowShareGone}`]);
	}
	return out;
}

/** Each calibration zone's gauge, A's statistics against B's (issue #555); {} when neither run scored one. */
function zoneCalibrationDeltas(za: readonly CalibrationStats[] | undefined, zb: readonly CalibrationStats[] | undefined): { calibrationZones?: ZoneCalibrationDelta[] } {
	const ids: string[] = [];
	for (const s of [...(za ?? []), ...(zb ?? [])]) if (s.siteNodeId && !ids.includes(s.siteNodeId)) ids.push(s.siteNodeId);
	if (!ids.length) return {};
	const at = (list: readonly CalibrationStats[] | undefined, id: string) => list?.find((s) => s.siteNodeId === id) ?? null;
	return {
		calibrationZones: ids.map((id) => {
			const x = at(za, id);
			const y = at(zb, id);
			return {
				nodeId: id,
				name: y?.siteName ?? x?.siteName ?? id,
				fitStatus: { a: x?.fitStatus ?? null, b: y?.fitStatus ?? null },
				days: metricDelta(x?.days, y?.days),
				nse: metricDelta(x?.days ? x.nse : null, y?.days ? y.nse : null),
				kge: metricDelta(x?.days ? x.kge : null, y?.days ? y.kge : null),
				pbias: metricDelta(x?.days ? x.pbias : null, y?.days ? y.pbias : null)
			};
		})
	};
}

/** A calibration zone's row (the fields the run comparison words). */
type ZoneRowLike = {
	nodeId: string;
	enabled?: unknown;
	calibrationStart?: unknown;
	calibrationEnd?: unknown;
	calibrationFlowKind?: unknown;
	calibrationExclusions?: unknown;
	qualityFlags?: unknown;
	gr4j?: Record<string, unknown> | null;
	fitRecord?: unknown;
};

/** A zone's quality flags in words: the catchment's (null), else its suspect-day use and zero-flow months. */
function zoneFlagsText(v: unknown): string {
	if (!v || typeof v !== 'object') return 'the catchment’s';
	const f = v as { suspect?: unknown; zeroFlowMonths?: unknown };
	const months = Array.isArray(f.zeroFlowMonths) && f.zeroFlowMonths.length ? `, zero flow in months ${f.zeroFlowMonths.map(String).join(', ')}` : '';
	return `suspect days ${String(f.suspect)}${months}`;
}

const ZONE_PARAMS = ['x1', 'x2', 'x3', 'x4'] as const;
const zoneParamsText = (p: Record<string, unknown> | null | undefined) => (p ? ZONE_PARAMS.map((k) => `${k.toUpperCase()} ${fmtValue(p[k])}`).join(', ') : 'the catchment’s parameters');
const zoneWindowText = (z: ZoneRowLike) => `${z.calibrationStart ? String(z.calibrationStart) : 'start of record'} to ${z.calibrationEnd ? String(z.calibrationEnd) : 'end of record'}`;

/**
 * The calibration zones between two snapshots, one line per zone (issue #555, docs/run-comparison.md): a gauge
 * ticked or unticked, and for a gauge ticked in both, its X1–X4, window, flow record, exclusions, quality flags and fit
 * record.
 * An unticked row on both sides is no change (no run reads it); [] and absent are the same.
 */
function calibrationZoneChanges(ra: unknown, rb: unknown, name: (id: string) => string): { kind: InputChange['kind']; text: string }[] {
	const ticked = (v: unknown) =>
		new Map((Array.isArray(v) ? v : []).filter((z): z is ZoneRowLike => !!z && typeof z === 'object' && typeof (z as ZoneRowLike).nodeId === 'string' && (z as ZoneRowLike).enabled === true).map((z) => [z.nodeId, z]));
	const a = ticked(ra);
	const b = ticked(rb);
	const out: { kind: InputChange['kind']; text: string }[] = [];
	for (const id of [...new Set([...a.keys(), ...b.keys()])].sort()) {
		const x = a.get(id);
		const y = b.get(id);
		const at = `Calibration location at ${name(id)}`;
		if (!x) {
			out.push({ kind: 'added', text: `${at}: added (${zoneParamsText(y!.gr4j)})` });
			continue;
		}
		if (!y) {
			out.push({ kind: 'removed', text: `${at}: removed (was ${zoneParamsText(x.gr4j)}); its units take their next location` });
			continue;
		}
		const parts: string[] = [];
		if (!x.gr4j || !y.gr4j) {
			if (!!x.gr4j !== !!y.gr4j) parts.push(`${zoneParamsText(x.gr4j)} → ${zoneParamsText(y.gr4j)}`);
		} else {
			for (const k of ZONE_PARAMS) if (!same(x.gr4j[k], y.gr4j[k])) parts.push(`${k.toUpperCase()} ${fmtChange(plain, x.gr4j[k], y.gr4j[k])}`);
		}
		if ((x.calibrationStart ?? null) !== (y.calibrationStart ?? null) || (x.calibrationEnd ?? null) !== (y.calibrationEnd ?? null)) parts.push(`window ${zoneWindowText(x)} → ${zoneWindowText(y)}`);
		if ((x.calibrationFlowKind ?? null) !== (y.calibrationFlowKind ?? null)) {
			const kind = (v: unknown) => (v ? (SERIES_LABELS[String(v)] ?? String(v)) : 'its gauge record');
			parts.push(`flow series ${kind(x.calibrationFlowKind)} → ${kind(y.calibrationFlowKind)}`);
		}
		// Exclusions matched by period, reasons worded, as the site's are (diffExclusions).
		for (const c of diffExclusions(x.calibrationExclusions, y.calibrationExclusions, 'exclusion')) parts.push(c.text);
		// Its quality flags (how suspect days are scored, the months its river stops): they move its fit status too.
		if (!same(x.qualityFlags ?? null, y.qualityFlags ?? null)) parts.push(`quality flags ${zoneFlagsText(x.qualityFlags)} → ${zoneFlagsText(y.qualityFlags)}`);
		for (const c of diffFitRecord(x.fitRecord, y.fitRecord)) parts.push(c.text.charAt(0).toLowerCase() + c.text.slice(1));
		if (parts.length) out.push({ kind: 'changed', text: `${at}: ${parts.join('; ')}` });
	}
	return out;
}

/**
 * The calibration locations between two snapshots (issue #659, docs/run-comparison.md), each in the locations'
 * shape (diffInputs normalises a snapshot from before engine 1.110.0): the outlet's Calibrate here, each gauge's row
 * (calibrationZoneChanges), the headline pointer by name, the rest rule, and one line per land unit whose
 * Parameters from changed. Absent and null Parameters from are the same (every unit its own zone).
 */
function calibrationLocationChanges(a: Record<string, unknown>, b: Record<string, unknown>, name: (id: string | null) => string): Omit<InputChange, 'area'>[] {
	const out: Omit<InputChange, 'area'>[] = [];
	const line = (subject: string, kind: InputChange['kind'], text: string) => out.push({ kind, subject, text });
	if ((a.calibrateAtOutlet === false) !== (b.calibrateAtOutlet === false))
		line('Calibrate at the outlet', 'changed', `Calibrate at the outlet: ${SETTINGS_FIELDS.calibrateAtOutlet!.fmt(a.calibrateAtOutlet)} → ${SETTINGS_FIELDS.calibrateAtOutlet!.fmt(b.calibrateAtOutlet)}`);
	for (const c of calibrationZoneChanges(a.calibrationZones, b.calibrationZones, (id) => name(id))) line(SETTINGS_FIELDS.calibrationZones!.label, c.kind, c.text);
	const ha = (a.calibrationSiteNodeId as string | null | undefined) ?? null;
	const hb = (b.calibrationSiteNodeId as string | null | undefined) ?? null;
	const headline = (v: string | null) => (v === null ? 'automatic' : name(v));
	if (ha !== hb) line(HEADLINE_LABEL, 'changed', `${HEADLINE_LABEL}: ${headline(ha)} → ${headline(hb)}`);
	const ra = calibrationRestOf(a as { calibrationRest?: CalibrationRest });
	const rb = calibrationRestOf(b as { calibrationRest?: CalibrationRest });
	if (ra !== rb) line(REST_LABEL, 'changed', `${REST_LABEL}: ${REST_TEXT[ra]} → ${REST_TEXT[rb]}`);
	const from = (v: unknown): Record<string, string> =>
		v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
	const fa = from(a.unitParamsFrom);
	const fb = from(b.unitParamsFrom);
	const target = (v: string | undefined) => (v === undefined ? 'its own zone' : name(v));
	const units = [...new Set([...Object.keys(fa), ...Object.keys(fb)])].sort((x, y) => cmpStr(name(x), name(y)) || cmpStr(x, y));
	for (const u of units) {
		if (fa[u] === fb[u]) continue;
		const kind: InputChange['kind'] = fa[u] === undefined ? 'added' : fb[u] === undefined ? 'removed' : 'changed';
		line(PARAMS_FROM_LABEL, kind, `${PARAMS_FROM_LABEL}, ${name(u)}: ${target(fa[u])} → ${target(fb[u])}`);
	}
	return out;
}

const APAN_UNITS_LABEL = 'Each unit’s own A-pan';

/**
 * Each unit's own A-pan rows (engine ≥ 1.117.0, settings.apanUnits) in words: the units given one, the units that lost
 * theirs, and the units whose row changed (with the change in their year). Read only under the 'units' basis, which
 * the basis line says.
 */
function apanUnitsChanges(a: unknown, b: unknown, name: (id: string) => string): string[] {
	const rows = (v: unknown): Record<string, number[]> => (v && typeof v === 'object' && (v as { units?: unknown }).units && typeof (v as { units: unknown }).units === 'object' ? ((v as { units: Record<string, number[]> }).units) : {});
	const ra = rows(a);
	const rb = rows(b);
	const year = (r: readonly number[]) => Math.round(r.reduce((x, y) => x + y, 0));
	const out: string[] = [];
	const ids = [...new Set([...Object.keys(ra), ...Object.keys(rb)])].sort();
	const added = ids.filter((id) => !ra[id] && rb[id]);
	const removed = ids.filter((id) => ra[id] && !rb[id]);
	const changed = ids.filter((id) => ra[id] && rb[id] && !same(ra[id], rb[id]));
	if (added.length) out.push(`given to ${added.map((id) => `${name(id)} (${year(rb[id]!)} mm a year)`).join(', ')}`);
	if (removed.length) out.push(`removed from ${removed.map(name).join(', ')}`);
	if (changed.length) out.push(`changed for ${changed.map((id) => `${name(id)} (${year(ra[id]!)} → ${year(rb[id]!)} mm a year)`).join(', ')}`);
	return out;
}

function diffSettings(
	ra: RunInputsSnapshot['settings'] | undefined,
	rb: RunInputsSnapshot['settings'] | undefined,
	siteName: (id: string | null) => string = (id) => (id === null ? 'the outlet' : id),
	stations: { a?: RunInputsSnapshot['stations']; b?: RunInputsSnapshot['stations'] } = {},
	recordName: (id: string) => string = (id) => id
): InputChange[] {
	const a = effectiveSettings(ra);
	const b = effectiveSettings(rb);
	const out: InputChange[] = [];
	const push = (subject: string, text: string) => out.push({ area: 'settings', kind: 'changed', subject, text });

	for (const [k, f] of Object.entries(SETTINGS_FIELDS)) {
		if (k === 'ewrSplit' || k === 'flowShareMethod') continue;
		// The locations, the headline, the rest rule and each unit's Parameters from (calibrationLocationChanges, below).
		if (LOCATION_KEYS.has(k)) continue;
		if (!same(a[k], b[k])) push(f.label, `${f.label}: ${fmtChange(f.fmt, a[k], b[k])}`);
	}
	for (const c of calibrationLocationChanges(a, b, siteName)) out.push({ area: 'settings', ...c });
	const split = ewrSplitChange(ra, rb);
	if (split) push(EWR_SPLIT_FIELD, split);
	for (const [k, f] of Object.entries(SETTINGS_MONTHLY)) {
		const c = monthlyChange(a[k], b[k], f.unit);
		if (c) push(f.label, `${f.label}: ${c}`);
	}
	// Monthly lake factors (WP-3.5); null = the one factor in every month.
	const lk = optionalMonthlyChange(a.lakeEvapFactorMonthly, b.lakeEvapFactorMonthly, '', 'the one factor');
	if (lk) push('Monthly dam evaporation factors', `Monthly dam evaporation factors: ${lk}`);
	// Monthly effective-rain fractions (engine ≥ 0.43.0); null = the one fraction in every month.
	const er = optionalMonthlyChange(a.effectiveRainFractionMonthly, b.effectiveRainFractionMonthly, '', 'the one fraction');
	if (er) push('Monthly effective rain fractions', `Monthly effective rain fractions: ${er}`);
	const pe = peChange(a.pe, b.pe);
	if (pe) push(PE_LABEL, `${PE_LABEL}: ${pe}`);
	const areal = arealRainChange(a.arealRain, b.arealRain);
	if (areal) push(AREAL_RAIN_LABEL, `${AREAL_RAIN_LABEL}: ${areal}`);
	for (const t of apanUnitsChanges(a.apanUnits, b.apanUnits, siteName)) push(APAN_UNITS_LABEL, `${APAN_UNITS_LABEL}: ${t}`);
	const unitRain = unitRainChange(a.unitRain, b.unitRain);
	if (unitRain) push(UNIT_RAIN_LABEL, `${UNIT_RAIN_LABEL}: ${unitRain}`);
	for (const t of rainStationChanges(a.rainStations, b.rainStations, (id) => siteName(id), stations.a, stations.b, recordName)) push(RAIN_STATIONS_LABEL, `${RAIN_STATIONS_LABEL}: ${t}`);
	for (const [subject, text] of flowShareChanges(ra, rb)) push(subject, text);

	const qa = a.dataQuality as Record<string, unknown>;
	const qb = b.dataQuality as Record<string, unknown>;
	for (const [k, f] of Object.entries(DATA_QUALITY_FIELDS)) {
		if (!same(qa[k], qb[k])) push(`Data quality ${f.label}`, `Data quality ${f.label}: ${fmtChange(f.fmt, qa[k], qb[k])}`);
	}

	const ga = a.gr4j as Record<string, unknown>;
	const gb = b.gr4j as Record<string, unknown>;
	for (const [k, f] of Object.entries(GR4J_FIELDS)) {
		if (!same(ga[k], gb[k])) push(`GR4J ${f.label}`, `GR4J ${f.label}: ${fmtChange(f.fmt, ga[k], gb[k])}`);
	}

	const ka = a.calibration as Record<string, unknown>;
	const kb = b.calibration as Record<string, unknown>;
	// The legacy runoff model's own settings (removed in engine 1.0.0) changed a
	// run only if it ran that model: compare them only between two legacy runs.
	// Otherwise the model line above says what changed.
	const bothLegacy = a.runoffModel === 'legacy' && b.runoffModel === 'legacy';
	const retired = new Set<string>(RETIRED_CALIBRATION_KEYS);
	const counts = (k: string) => bothLegacy || !retired.has(k);
	for (const [k, f] of Object.entries(CALIBRATION_FIELDS)) {
		if (counts(k) && !same(ka[k], kb[k])) push(`Calibration ${f.label}`, `Calibration ${f.label}: ${fmtChange(f.fmt, ka[k], kb[k])}`);
	}
	if (bothLegacy && !same(monthSet(ka.summerMonths), monthSet(kb.summerMonths))) {
		push(
			'Calibration summer months',
			`Calibration summer months: ${describeCalendarMonths((ka.summerMonths as number[]) ?? [])} → ${describeCalendarMonths((kb.summerMonths as number[]) ?? [])}`
		);
	}
	for (const [k, label] of Object.entries(CALIBRATION_ARRAYS)) {
		if (bothLegacy && !same(ka[k], kb[k])) push(`Calibration ${label}`, `Calibration ${label}: ${arrayChange(ka[k], kb[k])}`);
	}
	out.push(...diffWr2012(a.wr2012 as Partial<Wr2012Settings>, b.wr2012 as Partial<Wr2012Settings>));
	out.push(...diffEwrRules(a.ewrRules, b.ewrRules, siteName));
	// The daily outlet EWR's source (engine ≥ 1.77.0): a snapshot without it ran the pragmatic EWR.
	for (const t of ewrDailySourceChanges(a.ewrDailySource, b.ewrDailySource)) push(EWR_DAILY_SOURCE_LABEL, `${EWR_DAILY_SOURCE_LABEL}: ${t}`);
	out.push(...diffExclusions(a.calibrationExclusions, b.calibrationExclusions));
	// One flow record's missing periods (engine ≥ 1.102.0, issue #611): absent = none.
	const fma = (a.flowMissing ?? {}) as Record<string, unknown>;
	const fmb = (b.flowMissing ?? {}) as Record<string, unknown>;
	for (const id of [...new Set([...Object.keys(fma), ...Object.keys(fmb)])].sort((x, y) => cmpStr(recordName(x), recordName(y)) || cmpStr(x, y))) {
		out.push(...diffExclusions(fma[id], fmb[id], `Missing period of ${recordName(id)}`));
	}
	// The kept data checks (engine ≥ 1.102.0): a count, since an item id says little; only a kept outlier or flat stretch of a flow record changes a score.
	const keptA = new Set(Array.isArray(a.checksKept) ? (a.checksKept as unknown[]).filter((x): x is string => typeof x === 'string') : []);
	const keptB = new Set(Array.isArray(b.checksKept) ? (b.checksKept as unknown[]).filter((x): x is string => typeof x === 'string') : []);
	const keptAdded = [...keptB].filter((x) => !keptA.has(x)).length;
	const keptRemoved = [...keptA].filter((x) => !keptB.has(x)).length;
	if (keptAdded || keptRemoved) {
		const n = (k: number, verb: string) => `${k} ${k === 1 ? 'check' : 'checks'} ${verb}`;
		push('Kept data checks', `Kept data checks: ${[keptAdded ? n(keptAdded, 'kept') : '', keptRemoved ? n(keptRemoved, 'no longer kept') : ''].filter(Boolean).join(', ')}`);
	}
	// The kept run warnings and problems (issue #611): no run effect, a count, as the kept checks.
	const wkIds = (v: unknown) => new Set(Array.isArray(v) ? (v as { id?: unknown }[]).flatMap((x) => (x && typeof x.id === 'string' ? [x.id] : [])) : []);
	const wkA = wkIds(a.warningsKept);
	const wkB = wkIds(b.warningsKept);
	const wkAdded = [...wkB].filter((x) => !wkA.has(x)).length;
	const wkRemoved = [...wkA].filter((x) => !wkB.has(x)).length;
	if (wkAdded || wkRemoved) {
		const n = (k: number, verb: string) => `${k} ${k === 1 ? 'warning' : 'warnings'} ${verb}`;
		push('Kept warnings', `Kept warnings: ${[wkAdded ? n(wkAdded, 'kept') : '', wkRemoved ? n(wkRemoved, 'no longer kept') : ''].filter(Boolean).join(', ')}`);
	}
	const za = a.zeroRainRuns as Record<string, unknown>;
	const zb = b.zeroRainRuns as Record<string, unknown>;
	const zeroMode = (v: unknown) => (v === 'missing' ? 'treated as missing (CHIRPS fills them)' : v === 'asRecorded' ? 'run as recorded (dry)' : String(v));
	if (!same(za.mode, zb.mode)) push('Flagged zero-rain runs', `Flagged zero-rain runs: ${zeroMode(za.mode)} → ${zeroMode(zb.mode)}`);
	out.push(...diffExclusions(za.keepDry, zb.keepDry, 'Keep-dry period'));
	out.push(...diffExclusions(za.missing, zb.missing, 'Missing-rain period'));
	const accMode = (v: unknown) => (v === 'spread' ? 'spread over the days they cover (CHIRPS pattern)' : v === 'asRecorded' ? 'run as recorded (one day)' : String(v));
	if (!same(za.accumulationMode, zb.accumulationMode)) {
		push('Multi-day rain accumulations', `Multi-day rain accumulations: ${accMode(za.accumulationMode)} → ${accMode(zb.accumulationMode)}`);
	}
	out.push(...diffExclusions(za.keepReadings, zb.keepReadings, 'Keep-reading period'));
	out.push(...diffExclusions(za.addAccumulations, zb.addAccumulations, 'Listed accumulation'));
	out.push(...diffFlowGapFill(a.flowGapFill, b.flowGapFill));
	for (const c of qualityFlagChanges(a.qualityFlags as QualityFlagSettings, b.qualityFlags as QualityFlagSettings)) push(c.subject, c.text);
	// Automated calibration's rules (engine ≥ 1.25.0, issue #153): a snapshot without them ran the defaults.
	for (const c of calibrationRulesChanges(resolveCalibrationRules(a.calibrationRules, []), resolveCalibrationRules(b.calibrationRules, []))) push(c.subject, c.text);
	out.push(...diffFitRecord(a.fitRecord, b.fitRecord));
	// The drought restriction rule (engine ≥ 1.54.0, WP-3.8): a snapshot without one ran without it.
	for (const t of droughtRestrictionChanges(a.droughtRestriction, b.droughtRestriction, (id) => siteName(id))) push(DROUGHT_RESTRICTION_LABEL, `${DROUGHT_RESTRICTION_LABEL}: ${t}`);
	// Anything we don't have a label for (older or newer engine keys) still shows up.
	const known = new Set([
		...Object.keys(SETTINGS_FIELDS),
		...Object.keys(SETTINGS_MONTHLY),
		'hiLoSplit',
		'calibration',
		'dataQuality',
		'gr4j',
		'wr2012',
		'ewrRules',
		'calibrationExclusions',
		'zeroRainRuns',
		'flowGapFill',
		'qualityFlags',
		'calibrationRules',
		'fitRecord',
		'pe',
		'lakeEvapFactorMonthly',
		'effectiveRainFractionMonthly',
		'droughtRestriction',
		'ewrDailySource',
		// Said in words above (unitRainText, rainStationChanges, apanUnitsChanges), so not again as a bare "Setting changed".
		'unitRain',
		'apanUnits',
		'rainStations',
		// Engine ≥ 1.102.0 (issue #611): said above.
		'flowMissing',
		'checksKept',
		'warningsKept'
	]);
	for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
		if (!known.has(k) && !same(a[k], b[k])) push(k, `Setting "${k}" changed`);
	}
	const knownCal = new Set([...Object.keys(CALIBRATION_FIELDS), ...Object.keys(CALIBRATION_ARRAYS), 'summerMonths']);
	for (const k of new Set([...Object.keys(ka), ...Object.keys(kb)])) {
		if (!knownCal.has(k) && !same(ka[k], kb[k])) push(`calibration.${k}`, `Calibration setting "${k}" changed`);
	}
	return out;
}

const WR2012_REFERENCE_FIELDS: Record<string, ScalarField> = {
	quaternary: { label: 'quaternary', fmt: (v) => (v ? `"${String(v)}"` : 'none') },
	areaKm2: { label: 'quaternary area', fmt: withUnit('km²') },
	marMm3: { label: 'naturalised MAR', fmt: withUnit('Mm³/a') },
	mapMm: { label: 'quaternary MAP', fmt: (v) => (v === null || v === undefined ? 'not entered' : `${fmtValue(v)} mm`) },
	periodStart: { label: 'reference period start', fmt: (v) => fmtWaterYear(v) },
	periodEnd: { label: 'reference period end', fmt: (v) => fmtWaterYear(v) },
	source: { label: 'source', fmt: (v) => (v ? `"${String(v)}"` : 'none') }
};
const WR2012_FLAG_FIELDS: Record<string, string> = {
	notePct: 'note threshold',
	queryPct: 'query threshold',
	queryWetterPct: 'query-if-wetter threshold',
	unusablePct: 'not-usable threshold'
};
const SCALING_LABEL: Record<string, string> = { area: 'area ratio', areaRain: 'area and rainfall ratio' };

/** A water year labelled by the calendar year it starts in: 1990 → "1990/91". */
function fmtWaterYear(v: unknown): string {
	return typeof v === 'number' && Number.isInteger(v) ? `${v}/${String((v + 1) % 100).padStart(2, '0')}` : fmtValue(v);
}

/** Every WR2012 input: the reference (each field and month), scaling, dry-season months, thresholds and the calibration penalty. */
function diffWr2012(a: Partial<Wr2012Settings> | undefined, b: Partial<Wr2012Settings> | undefined): InputChange[] {
	const out: InputChange[] = [];
	const push = (kind: InputChange['kind'], subject: string, text: string) => out.push({ area: 'settings', kind, subject, text });
	const ra = a?.reference ?? null;
	const rb = b?.reference ?? null;
	const describe = (r: Wr2012Reference) => `${r.quaternary}, MAR ${fmtValue(r.marMm3)} Mm³/a over ${fmtValue(r.areaKm2)} km², ${fmtWaterYear(r.periodStart)} – ${fmtWaterYear(r.periodEnd)}`;
	if (!ra && rb) push('added', 'WR2012 reference', `WR2012 reference added (${describe(rb)})`);
	else if (ra && !rb) push('removed', 'WR2012 reference', `WR2012 reference removed (was ${describe(ra)})`);
	else if (ra && rb) {
		const x = ra as unknown as Record<string, unknown>;
		const y = rb as unknown as Record<string, unknown>;
		for (const [k, f] of Object.entries(WR2012_REFERENCE_FIELDS)) {
			if (!same(x[k] ?? null, y[k] ?? null)) push('changed', `WR2012 ${f.label}`, `WR2012 ${f.label}: ${fmtChange(f.fmt, x[k], y[k])}`);
		}
		const c = monthlyChange(ra.monthlyMm3, rb.monthlyMm3, 'Mm³');
		if (c) push('changed', 'WR2012 monthly means', `WR2012 monthly means: ${c}`);
	}
	if (!same(a?.scaling, b?.scaling)) {
		const f = (v: unknown) => SCALING_LABEL[String(v)] ?? String(v);
		push('changed', 'WR2012 scaling', `WR2012 scaling: ${f(a?.scaling)} → ${f(b?.scaling)}`);
	}
	if (!same(a?.lowFlowMonths ? monthSet(a.lowFlowMonths) : null, b?.lowFlowMonths ? monthSet(b.lowFlowMonths) : null)) {
		const f = (v: number[] | null | undefined) => (v?.length ? describeCalendarMonths(v) : 'from the run');
		push('changed', 'WR2012 dry-season months', `WR2012 dry-season months: ${f(a?.lowFlowMonths)} → ${f(b?.lowFlowMonths)}`);
	}
	const fa = (a?.flags ?? {}) as Record<string, unknown>;
	const fb = (b?.flags ?? {}) as Record<string, unknown>;
	for (const [k, label] of Object.entries(WR2012_FLAG_FIELDS)) {
		if (!same(fa[k], fb[k])) push('changed', `WR2012 ${label}`, `WR2012 ${label}: ${fmtChange(withUnit('%'), fa[k], fb[k])}`);
	}
	const pa = a?.calibrationPenalty;
	const pb = b?.calibrationPenalty;
	if (!same(pa?.enabled, pb?.enabled)) {
		push('changed', 'WR2012 calibration penalty', `WR2012 calibration penalty: ${pa?.enabled ? 'on' : 'off'} → ${pb?.enabled ? 'on' : 'off'}`);
	}
	if (!same(pa?.weight, pb?.weight)) {
		push('changed', 'WR2012 calibration penalty weight', `WR2012 calibration penalty weight: ${fmtChange(plain, pa?.weight, pb?.weight)}`);
	}
	const band = (p: typeof pa) => (p?.marLowMm3 != null && p?.marHighMm3 != null ? `${fmtValue(p.marLowMm3)} – ${fmtValue(p.marHighMm3)} Mm³/a` : 'none (single target)');
	if (!same(pa?.marLowMm3 ?? null, pb?.marLowMm3 ?? null) || !same(pa?.marHighMm3 ?? null, pb?.marHighMm3 ?? null)) {
		push('changed', 'WR2012 calibration penalty MAR band', `WR2012 calibration penalty MAR band: ${band(pa)} → ${band(pb)}`);
	}
	return out;
}

const RULE_FIELDS: Record<string, ScalarField> = {
	source: { label: 'source', fmt: (v) => (v ? `"${String(v)}"` : 'none') },
	// Engine ≥ 1.5.0: gazetted, desktop estimate or other; absent = not stated.
	sourceKind: { label: 'kind of source', fmt: (v) => ewrSourceConfidence(v as EwrRuleSourceKind | null | undefined) ?? 'not stated' },
	// ER9: the recommended ecological category, a label (no result depends on it); absent = not given.
	category: { label: 'recommended ecological category (REC)', fmt: (v) => (v ? String(v) : 'not given') },
	component: { label: 'covers', fmt: (v) => (v === 'lowFlow' ? 'low flows' : v === 'total' ? 'total flow' : String(v)) },
	unit: { label: 'unit', fmt: (v) => (v === 'mcm' ? 'Mm³ per month' : v === 'm3s' ? 'm³/s' : String(v)) },
	naturalSource: { label: 'natural percentile from', fmt: (v) => (v === 'run' ? 'the run' : v === 'table' ? 'the table' : String(v)) },
	scale: { label: 'scale', fmt: (v) => fmtValue(v) },
	// Engine ≥ 1.11.0: the determination's natural MAR at the site; absent = not recorded.
	naturalMarMcm: { label: 'natural MAR (determination)', fmt: (v) => (v === null || v === undefined ? 'not recorded' : `${fmtValue(v)} Mm³/a`) },
	points: { label: '% points', fmt: (v) => (Array.isArray(v) ? v.join(', ') : String(v)) }
};

/** Reserve rule tables (engine ≥ 0.21.0) added, removed or changed, per EWR site. */
function diffEwrRules(ra: unknown, rb: unknown, siteName: (id: string | null) => string): InputChange[] {
	const list = (v: unknown) => (Array.isArray(v) ? (v as EwrRuleTable[]).filter((x) => x && typeof x === 'object') : []);
	const a = new Map(list(ra).map((t) => [t.siteNodeId ?? null, t]));
	const b = new Map(list(rb).map((t) => [t.siteNodeId ?? null, t]));
	const out: InputChange[] = [];
	const subject = (id: string | null) => `EWR rule table at ${siteName(id)}`;
	for (const [id, x] of a) if (!b.has(id)) out.push({ area: 'settings', kind: 'removed', subject: subject(id), text: `${subject(id)} removed (was ${RULE_FIELDS.source!.fmt(x.source)})` });
	for (const [id, y] of b) {
		const x = a.get(id);
		if (!x) {
			out.push({ area: 'settings', kind: 'added', subject: subject(id), text: `${subject(id)} added (${RULE_FIELDS.source!.fmt(y.source)}, ${y.points?.length ?? 0} % points, natural percentile from ${RULE_FIELDS.naturalSource!.fmt(y.naturalSource)})` });
			continue;
		}
		const xr = x as unknown as Record<string, unknown>;
		const yr = y as unknown as Record<string, unknown>;
		for (const [k, f] of Object.entries(RULE_FIELDS)) {
			if (!same(xr[k] ?? null, yr[k] ?? null)) out.push({ area: 'settings', kind: 'changed', subject: `${subject(id)} ${f.label}`, text: `${subject(id)}: ${f.label} ${fmtChange(f.fmt, xr[k], yr[k])}` });
		}
		const months = (g: unknown, h: unknown) => WY_MONTHS.filter((_, m) => !same((g as unknown[] | null)?.[m] ?? null, (h as unknown[] | null)?.[m] ?? null));
		const ew = months(x.ewr, y.ewr);
		if (ew.length) out.push({ area: 'settings', kind: 'changed', subject: `${subject(id)} EWR values`, text: `${subject(id)}: EWR values changed in ${ew.join(', ')}` });
		const nat = months(x.natural, y.natural);
		if (nat.length && (x.naturalSource === 'table' || y.naturalSource === 'table')) {
			out.push({ area: 'settings', kind: 'changed', subject: `${subject(id)} natural flows`, text: `${subject(id)}: natural flows changed in ${nat.join(', ')}` });
		}
		// Engine ≥ 0.33.0: the low-flow grid and the high-flow components; absent, null and [] are all "none".
		const xl = x.lowFlow ?? null;
		const yl = y.lowFlow ?? null;
		if (!xl !== !yl) out.push({ area: 'settings', kind: 'changed', subject: `${subject(id)} low flows`, text: `${subject(id)}: low-flow values ${yl ? 'added' : 'removed'}` });
		else if (xl && yl) {
			const low = months(xl, yl);
			if (low.length) out.push({ area: 'settings', kind: 'changed', subject: `${subject(id)} low flows`, text: `${subject(id)}: low-flow values changed in ${low.join(', ')}` });
		}
		const hf = (t: EwrRuleTable) => (Array.isArray(t.highFlows) ? t.highFlows : []);
		const hx = hf(x);
		const hy = hf(y);
		if (!same(hx, hy)) {
			const names = (l: readonly { label?: unknown }[]) => l.map((e) => String(e?.label ?? '')).join(', ') || 'none';
			out.push({ area: 'settings', kind: 'changed', subject: `${subject(id)} high flows`, text: `${subject(id)}: high-flow components ${names(hx)} → ${names(hy)}${names(hx) === names(hy) ? ' (values changed)' : ''}` });
		}
	}
	return out;
}

/** Calibration exclusions added, removed, or given another reason (matched by their period). */
function diffExclusions(ra: unknown, rb: unknown, noun = 'Calibration exclusion'): InputChange[] {
	const list = (v: unknown) => (Array.isArray(v) ? (v as CalibrationExclusion[]).filter((x) => x && typeof x === 'object') : []);
	const a = new Map(list(ra).map((x) => [exclusionKey(x), x]));
	const b = new Map(list(rb).map((x) => [exclusionKey(x), x]));
	const out: InputChange[] = [];
	for (const [k, x] of a) {
		if (!b.has(k)) out.push({ area: 'settings', kind: 'removed', subject: `${noun} ${exclusionLabel(x)}`, text: `${noun} ${exclusionLabel(x)} removed (was: “${x.reason}”)` });
	}
	for (const [k, y] of b) {
		const x = a.get(k);
		const subject = `${noun} ${exclusionLabel(y)}`;
		if (!x) out.push({ area: 'settings', kind: 'added', subject, text: `${subject} added: “${y.reason}”` });
		else if (x.reason !== y.reason) out.push({ area: 'settings', kind: 'changed', subject, text: `${subject}: reason “${x.reason}” → “${y.reason}”` });
	}
	return out;
}

const MODEL_NAME: Record<string, string> = { gr4j: 'GR4J', legacy: 'legacy' };

/** A fit record's ISO timestamp as describeFitRecord writes it by default: "2026-09-24 14:05 UTC". */
const fitTimeIso = (iso: string): string => iso.replace('T', ' ').replace(/:\d{2}(\.\d+)?Z$/, ' UTC');

/**
 * "GR4J fit of 2026-09-24 14:05 UTC (KGE′, seed 1)". `when` writes the fit's
 * time from its stored ISO timestamp (`fittedAt`, the data): a screen passes
 * its own day-first formatter, so no date format is decided here. The
 * default is the one diffInputs' "Fit record" lines use, which history
 * revisions store and evidence pack manifests hash, so it never changes.
 */
export function describeFitRecord(r: Pick<FitRecord, 'model' | 'fittedAt' | 'objective' | 'seed' | 'auto'>, when: (iso: string) => string = fitTimeIso): string {
	const time = typeof r.fittedAt === 'string' ? when(r.fittedAt) : 'unknown time';
	const objective = (OBJECTIVE_LABELS[r.objective as ObjectiveId] ?? String(r.objective)).replace(/ \([^()]*\)$/, '');
	return `${r.auto ? 'automated ' : ''}${MODEL_NAME[r.model] ?? String(r.model)} fit of ${time} (${objective}, seed ${r.seed}${r.auto ? `, calibration rules revision ${r.auto.rules.revision}` : ''})`;
}

/** The fit record the parameters came from: set, cleared, replaced, or edited since. */
function diffFitRecord(ra: unknown, rb: unknown): InputChange[] {
	const rec = (v: unknown) => (v && typeof v === 'object' ? (v as FitRecord) : null);
	const a = rec(ra);
	const b = rec(rb);
	const subject = 'Fit record';
	if (!a && !b) return [];
	if (!a) return [{ area: 'settings', kind: 'added', subject, text: `Parameters now from a ${describeFitRecord(b!)}` }];
	if (!b) return [{ area: 'settings', kind: 'removed', subject, text: `Fit record removed (was a ${describeFitRecord(a)})` }];
	if (a.fittedAt !== b.fittedAt || a.model !== b.model || a.seed !== b.seed) {
		return [{ area: 'settings', kind: 'changed', subject, text: `Fit record: ${describeFitRecord(a)} → ${describeFitRecord(b)}` }];
	}
	const ea = Array.isArray(a.editedParams) ? a.editedParams : [];
	const eb = Array.isArray(b.editedParams) ? b.editedParams : [];
	if (!same(ea, eb)) {
		return [
			{
				area: 'settings',
				kind: 'changed',
				subject,
				text: eb.length
					? `Fit record: parameters edited since the fit (${eb.join(', ')})${ea.length ? `, was ${ea.join(', ')}` : ''}`
					: `Fit record: parameters back to the fitted values (were edited: ${ea.join(', ')})`
			}
		];
	}
	return same(a, b) ? [] : [{ area: 'settings', kind: 'changed', subject, text: 'Fit record changed' }];
}

/**
 * The node fields engines up to 1.104.x read (issue #616 retired them in FLOW_SHARE_RETIRED_IN): compared on the
 * snapshots' raw nodes, since upgradeLegacyModel drops them. Both have one: a change of value, as before. Only A has a
 * value that did something (an area above 0, a specific share): the later B has none, so it is named as removed.
 */
const RETIRED_NODE_FIELDS_COMPARED: [string, string, ValueFmt, (v: unknown) => boolean][] = [
	['areaHiKm2', 'high-MAP area', withUnit('km²'), (v) => typeof v === 'number' && v > 0],
	['areaLoKm2', 'low-MAP area', withUnit('km²'), (v) => typeof v === 'number' && v > 0],
	['flowShareManual', 'manual flow share', (v) => (v === null || v === undefined ? 'none' : pct(v)), (v) => typeof v === 'number']
];

function retiredNodeChanges(x: unknown, y: unknown): string[] {
	const out: string[] = [];
	const rx = (x ?? {}) as Record<string, unknown>;
	const ry = (y ?? {}) as Record<string, unknown>;
	for (const [k, label, fmt, set] of RETIRED_NODE_FIELDS_COMPARED) {
		const hx = Object.hasOwn(rx, k);
		const hy = Object.hasOwn(ry, k);
		if (hx && hy) {
			if (!same(rx[k], ry[k])) out.push(`${label} ${fmtChange(fmt, rx[k], ry[k])}`);
		} else if (hx && set(rx[k])) out.push(`${label} ${fmt(rx[k])} → ${flowShareGone}`);
	}
	return out;
}

const NODE_FIELDS: [keyof NetworkNode, string, ValueFmt][] = [
	['kind', 'kind', plain],
	['areaKm2', 'area', withUnit('km²')],
	['pctUpstreamToDam', 'upstream inflow to dam', pct],
	['pctRunoffToDam', 'own runoff to dam', pct],
	['damCapacityM3', 'dam capacity', withUnit('m³', 0)],
	['damInitialPct', 'dam initial level', pct],
	['damMinPct', 'dam minimum operating level', pct],
	['damAreaFullM2', 'dam area when full', (v) => (v === null || v === undefined ? 'estimated (7.2 × capacity^0.77)' : `${fmtValue(v, 0)} m²`)],
	['damAreaExponent', 'dam area exponent', plain],
	['damSeepagePerDay', 'dam seepage per day', pct],
	['divertCapacityM3Day', 'diversion capacity', withUnit('m³/day', 0)],
	['irrigationEfficiency', 'irrigation efficiency', pct],
	['returnFlowFraction', 'return flow (share of water supplied)', pct],
	// Other water users (WP-1.33); the monthly demand is diffed month by month below.
	['userReturnPct', 'share returned', pct],
	['userPriority', 'user class', (v) => userPriorityWord(v as UserPriority)],
	// A Priority user's fixed restriction % (engine 1.86.0, issue #523 B3); null (and absent, upgraded) = none.
	['userRestrictionPct', 'fixed restriction', (v) => (typeof v === 'number' ? pct(v) : 'none')],
	// Boreholes (WP-1.34).
	['boreholeCapacityM3Day', 'borehole capacity', withUnit('m³/day', 0)],
	['boreholeRule', 'borehole rule', plain],
	['boreholeTriggerPct', 'borehole drought trigger', pct],
	['streamDepletionFrac', 'stream depletion share', pct],
	['streamDepletionLagDays', 'stream depletion lag', withUnit('days')],
	// Dam storage (WP-3.5); the curve and the monthly release are diffed below.
	['damReleaseRule', 'dam release rule', (v) => (v === 'passInflow' ? 'pass inflow' : v === 'fixed' ? 'fixed' : 'none')],
	['damOutletCapacityM3Day', 'dam outlet capacity', (v) => (v === null || v === undefined ? 'no limit' : `${fmtValue(v, 0)} m³/day`)],
	['damSeepageReturnPct', 'share of dam seepage returning', pct],
	// Development over the run (engine ≥ 1.30.0).
	['damSurveyDate', 'dam survey date', (v) => (v ? String(v) : 'none')],
	['damSedimentPctPerYear', 'dam capacity lost to sediment a year', (v) => (typeof v === 'number' && v > 0 ? pct(v) : 'none')],
	['damInServiceFrom', 'dam in service from', (v) => (v ? String(v) : 'the whole run')],
	['abstractionFrom', 'abstracts from', (v) => (v ? String(v) : 'the whole run')],
	// Supply rule and river pump (WP-3.8).
	['supplyRule', 'supply rule', (v) => (SUPPLY_RULE_LABEL as Record<string, string>)[String(v)] ?? String(v)],
	['pumpCapacityM3Day', 'river pump capacity', (v) => (v === null || v === undefined ? 'no limit' : `${fmtValue(v, 0)} m³/day`)],
	['supplyTriggerPct', 'supply switch-to-river level', pct],
	['supplyStopPct', 'supply switch-back level', pct],
	// The crops' water source (engine ≥ 1.65.0, docs/model.md §2.7j): the dam or a river abstraction, its pump and pool.
	['cropWaterSource', 'crops’ water source', (v) => (v === 'river' ? 'its own river abstraction' : 'the unit’s supply')],
	['cropRiverPumpM3Day', 'crops’ river pump capacity', (v) => (v === null || v === undefined ? 'no limit' : `${fmtValue(v)} m³/day`)],
	['cropRiverPoolM3', 'crops’ pool at the river pump', (v) => (v === null || v === undefined ? 'none' : `${fmtValue(v)} m³`)],
	// The crop supply table (engine ≥ 1.73.0, docs/model.md §2.7k): each source's share of the crops, the other unit, the pipe.
	['cropShareDam', 'crops’ share from the dam', (v) => (v === null || v === undefined ? 'no table' : pct(v))],
	['cropShareRiver', 'crops’ share from the river', (v) => (v === null || v === undefined ? 'no table' : pct(v))],
	['cropShareRemote', 'crops’ share from another unit’s dam', (v) => (v === null || v === undefined ? 'no table' : pct(v))],
	['cropRemoteCapM3Day', 'pipe capacity from the other unit’s dam', (v) => (v === null || v === undefined ? 'no limit' : `${fmtValue(v)} m³/day`)],
	// Bed losses in the reach below (engine ≥ 1.75.0, docs/model.md §2.6b): the share of the flow and its daily cap.
	['reachLossFrac', 'bed losses in the reach below', (v) => (typeof v === 'number' && v > 0 ? `${pct(v)} of the flow` : 'none')],
	['reachLossMaxM3Day', 'bed losses cap', (v) => (v === null || v === undefined ? 'no cap' : `${fmtValue(v)} m³/day`)],
	// A unit's base-flow loss and gain (engine 1.86.0, docs/model.md §2.6b).
	['baseflowLossM3Day', 'base-flow loss', (v) => (typeof v === 'number' && v > 0 ? `${fmtValue(v)} m³/day` : 'none')],
	['baseflowGainM3Day', 'base-flow gain', (v) => (typeof v === 'number' && v > 0 ? `${fmtValue(v)} m³/day` : 'none')],
	// Hands-off flow (engine ≥ 1.32.0); its monthly amounts and River to dam by month are diffed below.
	['handsOffEwr', 'hands-off keeps the EWR', (v) => (v === true ? 'yes' : 'no')],
	// EWR site flag (engine ≥ 1.5.0), gauges; the site list as a whole is diffed below.
	['ewrSite', 'EWR site', (v) => (v === false ? 'no' : 'yes')],
	// GN 538 property area and Table 2 rate (engine ≥ 1.12.0), context for the groundwater tables.
	['gaPropertyAreaHa', 'GN 538 property area', (v) => (v === null || v === undefined ? 'not set' : `${fmtValue(v)} ha`)],
	['gaRateM3HaYear', 'GN 538 rate', (v) => (v === null || v === undefined ? 'not set' : `${fmtValue(v, 0)} m³/ha/a`)]
];

/**
 * The EWR site list (engine ≥ 1.5.0), when it differs: one line naming the
 * sites in each run, with what was added and removed and why. Nodes are
 * paired as the node diff pairs them (by id, then by name).
 */
function diffEwrSites(a: readonly NetworkNode[], b: readonly NetworkNode[], nodes: { pairs: [NetworkNode, NetworkNode][]; onlyA: NetworkNode[]; onlyB: NetworkNode[] }): InputChange[] {
	const kindName = (k: NetworkNode['kind']) => (k === 'user' ? 'water user' : k);
	const name = (n: NetworkNode) => (n.downstreamNodeId === null ? `${n.name} (outlet)` : n.name);
	const added: string[] = nodes.onlyB.filter(isEwrSite).map((n) => `${name(n)} (new node)`);
	const removed: string[] = nodes.onlyA.filter(isEwrSite).map((n) => `${name(n)} (node removed)`);
	for (const [x, y] of nodes.pairs) {
		const sx = isEwrSite(x);
		const sy = isEwrSite(y);
		if (sx === sy) continue;
		const why =
			x.kind !== y.kind
				? sy
					? `was a ${kindName(x.kind)}`
					: `now a ${kindName(y.kind)}`
				: x.downstreamNodeId === null || y.downstreamNodeId === null
					? sy
						? 'now the outlet'
						: 'no longer the outlet'
					: sy
						? 'marked as an EWR site'
						: 'taken off the EWR sites';
		(sy ? added : removed).push(`${name(sy ? y : x)} (${why})`);
	}
	if (!added.length && !removed.length) return [];
	const list = (l: readonly NetworkNode[]) => {
		const sites = l.filter(isEwrSite).sort((x, y) => (x.downstreamNodeId === null ? -1 : y.downstreamNodeId === null ? 1 : x.name.localeCompare(y.name)));
		return sites.length ? sites.map(name).join(', ') : 'none';
	};
	const parts = [...(added.length ? [`added ${added.join(', ')}`] : []), ...(removed.length ? [`removed ${removed.join(', ')}`] : [])];
	return [{ area: 'network', kind: 'changed', subject: 'EWR sites', text: `EWR sites: ${list(a)} → ${list(b)} (${parts.join('; ')})` }];
}

const ha = (m2: number) => `${fmtValue(m2 / 10_000, 2)} ha`;

function diffModel(ma: ProjectModel | undefined, mb: ProjectModel | undefined): InputChange[] {
	// A run saved by an older engine is compared as migration 006 stored its model (return flow % → efficiency).
	const a: ProjectModel = upgradeLegacyModel({ nodes: [], crops: [], cropAreas: [], transfers: [], ...(ma ?? {}) });
	const b: ProjectModel = upgradeLegacyModel({ nodes: [], crops: [], cropAreas: [], transfers: [], ...(mb ?? {}) });
	// The snapshots' nodes as stored, for the fields upgradeLegacyModel drops (RETIRED_NODE_FIELDS_COMPARED).
	const rawNodes = (m: typeof ma) => new Map(((m?.nodes ?? []) as unknown as Record<string, unknown>[]).flatMap((n) => (n && typeof n === 'object' && typeof n.id === 'string' ? [[n.id, n] as [string, unknown]] : [])));
	const rawA = rawNodes(ma);
	const rawB = rawNodes(mb);
	const out: InputChange[] = [];
	const nameOf = (m: ProjectModel) => {
		const nodes = new Map(m.nodes.map((n) => [n.id, n.name] as [string, string]));
		const crops = new Map(m.crops.map((c) => [c.id, c.name] as [string, string]));
		return { node: (id: string | null) => (id ? (nodes.get(id) ?? 'unknown node') : null), crop: (id: string) => crops.get(id) ?? 'unknown crop' };
	};
	const na = nameOf(a);
	const nb = nameOf(b);

	// --- network nodes ---
	const nodes = matchByIdThenName(a.nodes, b.nodes, (n) => n.id, (n) => n.name);
	for (const n of nodes.onlyA) out.push({ area: 'network', kind: 'removed', subject: n.name, text: `${cap(n.kind)} "${n.name}" removed` });
	for (const n of nodes.onlyB) {
		const dam = n.kind === 'farm' && n.damCapacityM3 > 0 ? `, dam ${fmtValue(n.damCapacityM3, 0)} m³` : '';
		const into = nb.node(n.downstreamNodeId);
		out.push({
			area: 'network',
			kind: 'added',
			subject: n.name,
			text:
				n.kind === 'user'
					? `Other water user "${n.name}" added (${userPriorityWord(n.userPriority)} user, demand ${fmtValue(meanOf(n.userDemandM3Day), 0)} m³/day on average over the months${typeof n.pumpCapacityM3Day === 'number' ? `, pump ${fmtValue(n.pumpCapacityM3Day, 0)} m³/day` : ''}${into ? `, drains into ${into}` : ''})`
					: `${cap(n.kind)} "${n.name}" added (${fmtValue(n.areaKm2)} km²${dam}${into ? `, drains into ${into}` : ''})`
		});
	}
	for (const [x, y] of nodes.pairs) {
		const parts: string[] = [];
		if (x.name !== y.name) parts.push(`renamed from "${x.name}"`);
		for (const [k, label, fmt] of NODE_FIELDS) {
			// A one value its monthly row replaces on both sides (engine 1.116.0) is read by neither run: said so.
			if (!same(x[k], y[k])) parts.push(`${label} ${fmtChange(fmt, x[k], y[k])}${replacedByMonth(x, k) && replacedByMonth(y, k) ? ' (no effect: set by month)' : ''}`);
		}
		parts.push(...retiredNodeChanges(rawA.get(x.id), rawB.get(y.id)));
		// The unit's MAP and its source (engine ≥ 1.78.0, docs/model.md §2.4h); absent = none.
		if ((x.mapMm ?? null) !== (y.mapMm ?? null)) parts.push(`MAP ${fmtChange(withUnit('mm', 0), x.mapMm ?? null, y.mapMm ?? null)}`);
		if ((x.mapSource ?? null) !== (y.mapSource ?? null)) parts.push(`MAP source ${x.mapSource ? `"${x.mapSource}"` : 'none'} → ${y.mapSource ? `"${y.mapSource}"` : 'none'}`);
		// The unit whose dam supplies the crops' remote share (engine ≥ 1.73.0), by name: matched by name when the ids differ.
		const ra = na.node(x.cropRemoteNodeId ?? null);
		const rb = nb.node(y.cropRemoteNodeId ?? null);
		if (ra !== rb) parts.push(`unit whose dam supplies the crops’ share ${ra ? `"${ra}"` : 'none'} → ${rb ? `"${rb}"` : 'none'}`);
		if (x.kind === 'user' || y.kind === 'user') {
			const d = monthlyChange(x.userDemandM3Day ?? [], y.userDemandM3Day ?? [], 'm³/day');
			if (d) parts.push(`demand ${d}`);
		}
		// Demand factor (engine ≥ 0.41.0, the demand.scale scenario op).
		const df = optionalMonthlyChange(x.demandFactor, y.demandFactor, '×', 'none');
		if (df) parts.push(`demand factor ${df}`);
		// Demand factors by part (engine ≥ 1.45.0, demand.scale with a part): the crops' or one object category's.
		for (const part of DEMAND_PARTS) {
			const at = (n: NetworkNode) => (n.partDemandFactor && typeof n.partDemandFactor === 'object' && Object.hasOwn(n.partDemandFactor, part) ? n.partDemandFactor[part] : null);
			const pf = optionalMonthlyChange(at(x), at(y), '×', 'none');
			if (pf) parts.push(`${part} demand factor ${pf}`);
		}
		// Dated demand factors (engine ≥ 1.82.0, demand.scale with from/to).
		if (!same(x.demandFactorWindows ?? null, y.demandFactorWindows ?? null) && (demandWindowsText(x.demandFactorWindows) !== 'none' || demandWindowsText(y.demandFactorWindows) !== 'none'))
			parts.push(`dated demand factors ${demandWindowsText(x.demandFactorWindows)} → ${demandWindowsText(y.demandFactorWindows)}`);
		// Dam storage (WP-3.5).
		const rel = optionalMonthlyChange(x.damReleaseM3Day, y.damReleaseM3Day, 'm³/day', 'none');
		if (rel) parts.push(`dam release ${rel}`);
		// Operating rules (engine ≥ 1.32.0).
		const ho = optionalMonthlyChange(x.handsOffM3Day, y.handsOffM3Day, 'm³/day', 'none');
		if (ho) parts.push(`hands-off flow ${ho}`);
		const dv = optionalMonthlyChange(x.divertMonthlyM3Day, y.divertMonthlyM3Day, 'm³/day', 'the one diversion capacity');
		if (dv) parts.push(`River to dam by month ${dv}`);
		// Bed losses and base flow by month (engine 1.116.0): each row replaces its one value.
		const rf = optionalMonthlyChange(x.reachLossFracMonthly, y.reachLossFracMonthly, '', 'the one share');
		if (rf) parts.push(`bed losses by month ${rf}`);
		const rc = optionalMonthlyChange(x.reachLossMaxMonthlyM3Day, y.reachLossMaxMonthlyM3Day, 'm³/day', 'the one cap');
		if (rc) parts.push(`bed losses cap by month ${rc}`);
		const bl = optionalMonthlyChange(x.baseflowLossMonthlyM3Day, y.baseflowLossMonthlyM3Day, 'm³/day', 'the one value');
		if (bl) parts.push(`base-flow loss by month ${bl}`);
		const bg = optionalMonthlyChange(x.baseflowGainMonthlyM3Day, y.baseflowGainMonthlyM3Day, 'm³/day', 'the one value');
		if (bg) parts.push(`base-flow gain by month ${bg}`);
		if (!same(x.damCurve ?? null, y.damCurve ?? null)) {
			const rows = (c: typeof x.damCurve) => (c && c.length ? `${c.length} rows` : 'none (power law)');
			parts.push(`dam survey curve ${rows(x.damCurve)} → ${rows(y.damCurve)}${x.damCurve?.length && y.damCurve?.length ? ' (values changed)' : ''}`);
		}
		const da = na.node(x.downstreamNodeId);
		const db = nb.node(y.downstreamNodeId);
		if (!same(da && nameKey(da), db && nameKey(db))) parts.push(`drains into ${db ?? 'nothing (outflow)'} (was ${da ?? 'nothing (outflow)'})`);
		for (const p of parts) out.push({ area: 'network', kind: 'changed', subject: y.name, text: `${y.name}: ${p}` });
	}

	// --- EWR sites (engine ≥ 1.5.0) ---
	// The outlet and every gauge not taken off the list: a gauge added, removed,
	// turned into a farm or its flag changed moves where the EWR is assessed
	// and who is charged for a shortfall.
	out.push(...diffEwrSites(a.nodes, b.nodes, nodes));

	// --- crops ---
	const crops = matchByIdThenName(a.crops, b.crops, (c) => c.id, (c) => c.name);
	for (const c of crops.onlyA) out.push({ area: 'crops', kind: 'removed', subject: c.name, text: `Crop "${c.name}" removed` });
	for (const c of crops.onlyB) out.push({ area: 'crops', kind: 'added', subject: c.name, text: `Crop "${c.name}" added` });
	for (const [x, y] of crops.pairs) {
		if (x.name !== y.name) out.push({ area: 'crops', kind: 'changed', subject: y.name, text: `Crop "${y.name}" renamed from "${x.name}"` });
		const c = monthlyChange((x as CropDef).cropFactor, (y as CropDef).cropFactor, '');
		if (c) out.push({ area: 'crops', kind: 'changed', subject: y.name, text: `Crop "${y.name}" crop factor: ${c}` });
		// A crop's default irrigation system (engine ≥ 1.72.0), or its own efficiency (0.43.0–1.71.0); none = the unit's.
		const sa = cropSystemText(a, x as CropDef);
		const sb = cropSystemText(b, y as CropDef);
		if (sa !== sb) out.push({ area: 'crops', kind: 'changed', subject: y.name, text: `Crop "${y.name}" irrigation system: ${sa} → ${sb}` });
	}

	// --- the irrigation-systems table (engine ≥ 1.72.0): a row's efficiency moves every crop on it ---
	{
		const systems = matchByIdThenName([...(a.irrigationSystems ?? DEFAULT_IRRIGATION_SYSTEMS)], [...(b.irrigationSystems ?? DEFAULT_IRRIGATION_SYSTEMS)], (s) => s.id, (s) => s.name);
		for (const s of systems.onlyA) out.push({ area: 'crops', kind: 'removed', subject: s.name, text: `Irrigation system "${s.name}" removed (was ${pct(s.efficiency)})` });
		for (const s of systems.onlyB) out.push({ area: 'crops', kind: 'added', subject: s.name, text: `Irrigation system "${s.name}" added (${pct(s.efficiency)})` });
		for (const [x, y] of systems.pairs) {
			if (x.name !== y.name) out.push({ area: 'crops', kind: 'changed', subject: y.name, text: `Irrigation system "${y.name}" renamed from "${x.name}"` });
			if (!same(x.efficiency, y.efficiency)) out.push({ area: 'crops', kind: 'changed', subject: y.name, text: `Irrigation system "${y.name}" efficiency: ${fmtChange(pct, x.efficiency, y.efficiency)}` });
		}
	}

	// --- land cover (WP-1.35), keyed by (farm name, class) so copies line up ---
	{
		const nodeRenameLc = new Map(nodes.pairs.map(([x, y]) => [x.id, y.name] as [string, string]));
		const key = (farm: string, cls: string) => `${nameKey(farm)}\u0000${cls}`;
		// Each group's patches sorted before summing (engine ≥ 1.35.0): the same patches in another order sum to the same
		// floats, and their reductions compare as a set, as the run reads them (resolveLandCover sorts by node and patch id).
		const group = (m: ProjectModel, farmOf: (id: string) => string) => {
			const raw = new Map<string, { farm: string; cls: string; ps: LandCoverPatch[] }>();
			for (const p of m.landCover ?? []) {
				const farm = farmOf(p.nodeId);
				const k = key(farm, p.coverClass);
				const cur = raw.get(k) ?? { farm, cls: p.coverClass, ps: [] };
				cur.ps.push(p);
				raw.set(k, cur);
			}
			const g = new Map<string, { farm: string; cls: string; km2: number; condensed: number; factors: string; patches: string }>();
			for (const [k, { farm, cls, ps }] of raw) {
				const token = (p: LandCoverPatch) => `${p.areaKm2}@${p.densityPct}@${p.factors ? `${p.factors.mar}/${p.factors.lowFlow}` : 'default'}`;
				const sorted = [...ps].sort((x, y) => (token(x) < token(y) ? -1 : token(x) > token(y) ? 1 : 0));
				g.set(k, {
					farm,
					cls,
					km2: sorted.reduce((t, p) => t + p.areaKm2, 0),
					condensed: sorted.reduce((t, p) => t + p.areaKm2 * p.densityPct, 0),
					factors: sorted.map((p) => (p.factors ? `${p.factors.mar}/${p.factors.lowFlow}` : 'default')).join(';'),
					patches: sorted.map((p) => `${p.areaKm2}@${p.densityPct}`).join(';')
				});
			}
			return g;
		};
		const ga = group(a, (id) => nodeRenameLc.get(id) ?? na.node(id) ?? '');
		const gb = group(b, (id) => nb.node(id) ?? '');
		const km2 = (v: number) => `${fmtValue(v, 3)} km²`;
		for (const [k, x] of ga) if (!gb.has(k)) out.push({ area: 'network', kind: 'removed', subject: x.farm, text: `Land cover "${x.cls}" removed from ${x.farm} (was ${km2(x.condensed)} condensed)` });
		for (const [k, y] of gb) {
			const x = ga.get(k);
			if (!x) out.push({ area: 'network', kind: 'added', subject: y.farm, text: `Land cover "${y.cls}" added to ${y.farm} (${km2(y.condensed)} condensed)` });
			// The area on its own too (engine ≥ 1.35.0, landCover.set): a patch at no cover can grow without its condensed area moving.
			// Also a patch's cover on its own (a patch of no area, or two patches that cancel out): the patches changed.
			if (!x) continue;
			const [px, py] = [x.patches, y.patches];
			if (!same(x.condensed, y.condensed) || !same(x.km2, y.km2) || x.factors !== y.factors || px !== py) {
				const area = !same(x.km2, y.km2) ? ` (area ${km2(x.km2)} → ${km2(y.km2)})` : '';
				const cover = !area && same(x.condensed, y.condensed) && px !== py ? ', its patches’ cover changed' : '';
				out.push({
					area: 'network',
					kind: 'changed',
					subject: y.farm,
					text: `${y.farm}: land cover "${y.cls}" ${km2(x.condensed)} → ${km2(y.condensed)} condensed${area}${cover}${x.factors !== y.factors ? ', reductions changed' : ''}`
				});
			}
		}
	}

	// --- individual boreholes (WP-3.9), by id, then by (node name, borehole name) so copies line up ---
	{
		const nodeRenameBh = new Map(nodes.pairs.map(([x, y]) => [x.id, y.name] as [string, string]));
		const ownerA = (bh: Borehole) => nodeRenameBh.get(bh.nodeId) ?? na.node(bh.nodeId) ?? '';
		const ownerB = (bh: Borehole) => nb.node(bh.nodeId) ?? '';
		const bores = matchByIdThenName(a.boreholes ?? [], b.boreholes ?? [], (x) => x.id, (x) => `${(b.boreholes ?? []).includes(x) ? ownerB(x) : ownerA(x)}\u0000${x.name}`);
		const describe = (x: Borehole) =>
			`${fmtValue(x.capacityM3Day, 0)} m³/day, ${x.mode}${x.target === 'dam' ? ' into the dam' : ''}, annual cap ${x.annualCapM3 === null ? 'none' : `${fmtValue(x.annualCapM3, 0)} m³`}, depletion ${fmtValue(x.depletionFactor)}`;
		for (const x of bores.onlyA) out.push({ area: 'network', kind: 'removed', subject: ownerA(x), text: `Borehole "${x.name}" removed from ${ownerA(x)} (was ${describe(x)})` });
		for (const y of bores.onlyB) out.push({ area: 'network', kind: 'added', subject: ownerB(y), text: `Borehole "${y.name}" added to ${ownerB(y)} (${describe(y)})` });
		for (const [x, y] of bores.pairs) {
			const moved = nameKey(ownerA(x)) !== nameKey(ownerB(y));
			const fields = ['name', 'capacityM3Day', 'annualCapM3', 'mode', 'emergencyBelowPct', 'target', 'depletionFactor'] as const;
			if (moved || fields.some((f) => !same(x[f], y[f])))
				out.push({ area: 'network', kind: 'changed', subject: ownerB(y), text: `${ownerB(y)}: borehole "${y.name}" ${describe(x)} → ${describe(y)}${moved ? ` (moved from ${ownerA(x)})` : ''}${x.name !== y.name ? ` (was "${x.name}")` : ''}${x.emergencyBelowPct !== y.emergencyBelowPct ? `, emergency level ${fmtValue(x.emergencyBelowPct)} → ${fmtValue(y.emergencyBelowPct)}` : ''}` });
		}
	}

	// --- demand objects (engine ≥ 1.7.0, issue #54 2b), by id, then by (unit name, object name) so copies line up ---
	{
		const nodeRenameDo = new Map(nodes.pairs.map(([x, y]) => [x.id, y.name] as [string, string]));
		const ownerA = (o: DemandObject) => nodeRenameDo.get(o.nodeId) ?? na.node(o.nodeId) ?? '';
		const ownerB = (o: DemandObject) => nb.node(o.nodeId) ?? '';
		const objs = matchByIdThenName(a.demandObjects ?? [], b.demandObjects ?? [], (x) => x.id, (x) => `${(b.demandObjects ?? []).includes(x) ? ownerB(x) : ownerA(x)}\u0000${x.name}`);
		const size = (x: DemandObject) =>
			x.sizing === 'perUnit'
				? `${fmtValue(x.count ?? 0, 0)} × ${fmtValue(x.litresPerUnitDay ?? 0, 0)} l/day${x.lossPct > 0 ? `, losses ${fmtValue(x.lossPct)}` : ''}`
				: `${fmtValue((x.monthlyM3Day ?? []).reduce((s, v) => s + v, 0) / 12, 0)} m³/day on average`;
		// Where its water comes from (engine ≥ 1.65.0): absent and null are the dam; a pump and pool on a dam-sourced
		// object are kept but unused. Every stored field is compared, so a change to any of them is listed.
		const riverOf = (x: DemandObject) => [x.waterSource ?? null, x.riverPumpM3Day ?? null, x.riverPoolM3 ?? null];
		const riverWords = (x: DemandObject) => {
			const [src, pump, pool] = riverOf(x);
			const kit = `${pump === null ? 'pump no limit' : `pump ${fmtValue(pump)} m³/day`}${pool === null ? '' : `, pool ${fmtValue(pool)} m³`}`;
			if (src === 'river') return `, from a river abstraction (${kit})`;
			return src === 'dam' || pump !== null || pool !== null ? `, from the unit’s supply${pump !== null || pool !== null ? ` (a river ${kit} kept, unused)` : ''}` : '';
		};
		const sourceWords = (v: string) => ({ meter: 'meter records', aadd: 'a strategy’s AADD', perCapita: 'count × litres a day', other: 'another source' } as Record<string, string>)[v] ?? v;
		const describe = (x: DemandObject) =>
			`${DEMAND_OBJECT_CATEGORY_LABEL[x.category] ?? x.category}, ${size(x)}, ${x.destination === 'external' ? 'piped out' : `return ${fmtValue(x.returnPct)}`}, priority ${x.priority}${x.rank != null ? ` rank ${fmtValue(x.rank, 0)}` : ''}${x.schedule?.length ? `, ${x.schedule.length} schedule window${x.schedule.length === 1 ? '' : 's'}` : ''}${x.population != null ? `, serves ${fmtValue(x.population, 0)} people` : ''}${x.source ? `, from ${sourceWords(x.source)}` : ''}${riverWords(x)}${x.enabled ? '' : ', off'}`;
		// No schedule, null and an empty one all run the same (engine ≥ 1.17.0). Each window in a fixed
		// key order, since a model read back from jsonb has its keys in Postgres's order, not the editor's.
		const scheduleOf = (x: DemandObject) =>
			x.schedule?.length
				? x.schedule.map((w) => [w.label, w.span, w.from, w.to, w.easterFrom, w.easterTo, w.weekdays, w.factor])
				: null;
		for (const x of objs.onlyA) out.push({ area: 'network', kind: 'removed', subject: ownerA(x), text: `Demand object "${x.name}" removed from ${ownerA(x)} (was ${describe(x)})` });
		for (const y of objs.onlyB) out.push({ area: 'network', kind: 'added', subject: ownerB(y), text: `Demand object "${y.name}" added to ${ownerB(y)} (${describe(y)})` });
		for (const [x, y] of objs.pairs) {
			const moved = nameKey(ownerA(x)) !== nameKey(ownerB(y));
			const fields = ['name', 'category', 'sizing', 'monthlyM3Day', 'count', 'litresPerUnitDay', 'lossPct', 'monthlyFactor', 'returnPct', 'priority', 'destination', 'enabled'] as const;
			// The people it serves (engine ≥ 1.44.0): absent and null alike are none.
			const populationChanged = (x.population ?? null) !== (y.population ?? null);
			// Where the number comes from (engine ≥ 1.56.0): absent and null alike are not recorded.
			const sourceChanged = (x.source ?? null) !== (y.source ?? null) || !same(riverOf(x), riverOf(y));
			// Its rank within its class (engine ≥ 1.64.0): absent and null alike are none (rank 1).
			const rankChanged = (x.rank ?? null) !== (y.rank ?? null);
			const scheduleChanged = !same(scheduleOf(x), scheduleOf(y));
			// Where the number comes from is part of the run's record (a scenario's demandObject.set may change it, engine ≥ 1.45.0).
			const noteChanged = (x.note ?? '').trim() !== (y.note ?? '').trim();
			if (moved || scheduleChanged || populationChanged || sourceChanged || rankChanged || noteChanged || fields.some((f) => !same(x[f], y[f])))
				out.push({ area: 'network', kind: 'changed', subject: ownerB(y), text: `${ownerB(y)}: demand object "${y.name}" ${describe(x)} → ${describe(y)}${moved ? ` (moved from ${ownerA(x)})` : ''}${x.name !== y.name ? ` (was "${x.name}")` : ''}${!same(x.monthlyM3Day, y.monthlyM3Day) || !same(x.monthlyFactor, y.monthlyFactor) ? ', monthly values changed' : ''}${scheduleChanged ? ', schedule changed' : ''}${noteChanged ? `, note "${(x.note ?? '').trim()}" → "${(y.note ?? '').trim()}"` : ''}` });
		}
	}

	// --- registered volumes (engine ≥ 1.18.0, issue #72), by id, then by (unit name, water source) so copies line up ---
	{
		const nodeRenameAl = new Map(nodes.pairs.map(([x, y]) => [x.id, y.name] as [string, string]));
		const ownerA = (x: AllocationEntry) => (x.nodeId ? (nodeRenameAl.get(x.nodeId) ?? na.node(x.nodeId) ?? 'a unit not in the run') : 'no unit');
		const ownerB = (x: AllocationEntry) => (x.nodeId ? (nb.node(x.nodeId) ?? 'a unit not in the run') : 'no unit');
		const allocs = matchByIdThenName(a.allocations ?? [], b.allocations ?? [], (x) => x.id, (x) => `${(b.allocations ?? []).includes(x) ? ownerB(x) : ownerA(x)}\u0000${x.waterSource}`);
		// Registered storage and the licence conditions (months, the maximum rate) are part of it: a run stores them, so a change is listed.
		const describe = (x: AllocationEntry) =>
			`${x.waterUse === '21b' ? `${x.waterSource} storage only (s21b)` : `${x.waterSource} ${fmtValue(x.volumeM3PerYear, 0)} m³/a`}${x.validFrom || x.validTo ? `, valid ${x.validFrom ?? '…'} to ${x.validTo ?? '…'}` : ''}${x.storageM3 != null ? `, storage ${fmtValue(x.storageM3, 0)} m³` : ''}${x.months?.length ? `, months ${[...x.months].sort((p, q) => p - q).join(' ')}` : ''}${x.maxRateM3s != null ? `, at most ${fmtValue(x.maxRateM3s, 4)} m³/s` : ''}`;
		for (const x of allocs.onlyA) out.push({ area: 'network', kind: 'removed', subject: ownerA(x), text: `Registered volume removed from ${ownerA(x)} (was ${describe(x)})` });
		for (const y of allocs.onlyB) out.push({ area: 'network', kind: 'added', subject: ownerB(y), text: `Registered volume added to ${ownerB(y)} (${describe(y)})` });
		for (const [x, y] of allocs.pairs) {
			const moved = ownerA(x) !== ownerB(y);
			const fields = ['waterSource', 'volumeM3PerYear', 'waterUse', 'validFrom', 'validTo', 'storageM3', 'maxRateM3s'] as const;
			const months = (v: AllocationEntry) => (v.months?.length ? [...v.months].sort((p, q) => p - q) : null);
			if (moved || fields.some((f) => !same(x[f] ?? null, y[f] ?? null)) || !same(months(x), months(y)))
				out.push({ area: 'network', kind: 'changed', subject: ownerB(y), text: `${ownerB(y)}: registered volume ${describe(x)} → ${describe(y)}${moved ? ` (moved from ${ownerA(x)})` : ''}` });
		}
	}

	// --- crop areas, keyed by (farm name, crop name) so copies line up ---
	const areaKey = (farm: string | null, crop: string) => `${nameKey(farm ?? '')}\u0000${nameKey(crop)}`;
	// Crop areas follow their node/crop through a rename: key B's rows by B's names,
	// and A's rows by the name their node/crop has in B when it was matched.
	const nodeRename = new Map(nodes.pairs.map(([x, y]) => [x.id, y.name] as [string, string]));
	const cropRename = new Map(crops.pairs.map(([x, y]) => [x.id, y.name] as [string, string]));
	// Each planting's own irrigation system on its unit (engine ≥ 1.72.0), by name; none = the crop's default.
	const plantingSystem = (m: ProjectModel, r: CropArea) => (r.irrigationSystemId != null ? systemName(m, r.irrigationSystemId) : "the crop's default");
	const areasA = new Map<string, { farm: string; crop: string; m2: number; sys: string }>();
	for (const r of a.cropAreas) {
		const farm = nodeRename.get(r.nodeId) ?? na.node(r.nodeId) ?? '';
		const crop = cropRename.get(r.cropId) ?? na.crop(r.cropId);
		const k = areaKey(farm, crop);
		const prev = areasA.get(k);
		areasA.set(k, { farm, crop, m2: (prev?.m2 ?? 0) + r.areaM2, sys: [...new Set([...(prev ? prev.sys.split(' + ') : []), plantingSystem(a, r)])].sort().join(' + ') });
	}
	const areasB = new Map<string, { farm: string; crop: string; m2: number; sys: string }>();
	for (const r of b.cropAreas) {
		const farm = nb.node(r.nodeId) ?? '';
		const crop = nb.crop(r.cropId);
		const k = areaKey(farm, crop);
		const prev = areasB.get(k);
		areasB.set(k, { farm, crop, m2: (prev?.m2 ?? 0) + r.areaM2, sys: [...new Set([...(prev ? prev.sys.split(' + ') : []), plantingSystem(b, r)])].sort().join(' + ') });
	}
	for (const [k, r] of areasA) {
		if (areasB.has(k)) continue;
		out.push({ area: 'crops', kind: 'removed', subject: r.farm, text: `Crop "${r.crop}" removed from ${r.farm} (was ${ha(r.m2)})` });
	}
	for (const [k, r] of areasB) {
		const old = areasA.get(k);
		if (!old) out.push({ area: 'crops', kind: 'added', subject: r.farm, text: `Crop "${r.crop}" added to ${r.farm} (${ha(r.m2)})` });
		else if (old.m2 !== r.m2) {
			out.push({ area: 'crops', kind: 'changed', subject: r.farm, text: `${r.farm}: "${r.crop}" area ${ha(old.m2)} → ${ha(r.m2)}` });
		}
		if (old && old.sys !== r.sys) out.push({ area: 'crops', kind: 'changed', subject: r.farm, text: `${r.farm}: "${r.crop}" irrigation system ${old.sys} → ${r.sys}` });
	}

	// --- transfers: by id, then by "from → to" route (A's route in B's names) ---
	// A rule out of the catchment (engine ≥ 1.86.0) has no destination unit.
	const OUTSIDE = 'outside the catchment';
	// Split between destinations (engine ≥ 1.114.0): each with its share, "A → B 40 %, C 60 %".
	const ends = (t: Transfer, name: (id: string) => string) =>
		isSplitTransfer(t) ? transferDestinations(t).map((d) => `${d.nodeId === null ? OUTSIDE : name(d.nodeId)} ${pct(d.pct)}`).join(', ') : t.toNodeId === null ? OUTSIDE : name(t.toNodeId);
	const route = (m: typeof na, t: Transfer) => `${m.node(t.fromNodeId)} → ${ends(t, (id) => m.node(id) ?? id)}`;
	const routeInB = (t: Transfer) => `${nodeRename.get(t.fromNodeId) ?? na.node(t.fromNodeId)} → ${ends(t, (id) => nodeRename.get(id) ?? na.node(id) ?? id)}`;
	const tm = matchByIdThenName(
		a.transfers.map((t) => ({ t, key: routeInB(t) })),
		b.transfers.map((t) => ({ t, key: route(nb, t) })),
		(w) => w.t.id,
		(w) => w.key
	);
	const transfers = {
		pairs: tm.pairs.map(([x, y]) => [x.t, y.t] as [Transfer, Transfer]),
		onlyA: tm.onlyA.map((w) => w.t),
		onlyB: tm.onlyB.map((w) => w.t)
	};
	// A rule with monthly rates (engine ≥ 1.14.0) is described and compared by its rate in each month.
	const describeTransfer = (t: Transfer) =>
		`${isRiverOfftake(t) ? 'a river off-take, ' : ''}${hasMonthlyRates(t) ? `monthly rates up to ${fmtValue(t.maxRateM3s)} m³/s` : `${fmtValue(t.maxRateM3s)} m³/s`}, ${describeCalendarMonths(t.months)}${t.enabled ? '' : ', disabled'}`;
	// A river off-take's own fields (engine ≥ 1.14.0), compared with a dam transfer's defaults when absent.
	const offtakeParts = (x: Transfer, y: Transfer): string[] => {
		const parts: string[] = [];
		const src = (t: Transfer) => (isRiverOfftake(t) ? 'the river (an off-take)' : 'the source dam');
		if (isRiverOfftake(x) !== isRiverOfftake(y)) parts.push(`takes from ${src(x)} → ${src(y)}`);
		const handsOff = (t: Transfer) => withUnit('m³/day', 0)(t.handsOffM3Day ?? null);
		if ((x.handsOffM3Day ?? null) !== (y.handsOffM3Day ?? null)) parts.push(`hands-off flow ${handsOff(x)} → ${handsOff(y)}`);
		if (!!x.handsOffEwr !== !!y.handsOffEwr) parts.push(y.handsOffEwr ? 'now leaves the EWR in the river' : 'no longer leaves the EWR in the river');
		if ((x.lossPct ?? 0) !== (y.lossPct ?? 0)) parts.push(`conveyance losses ${fmtChange(pct, x.lossPct ?? 0, y.lossPct ?? 0)}`);
		const sizing = (t: Transfer) => (t.sizing === 'capacity' ? 'up to capacity' : t.sizing === 'diversionCurve' ? "by a diversion curve (a share of the river's flow)" : "to the destination's need");
		if ((x.sizing ?? 'demand') !== (y.sizing ?? 'demand')) parts.push(`sized ${sizing(x)} → ${sizing(y)}`);
		// A share of the river's flow (engine ≥ 1.113.0): its curve, each field as it differs.
		if (x.sizing === 'diversionCurve' || y.sizing === 'diversionCurve') {
			const num = (v: number | null | undefined) => (v === null || v === undefined ? 'none' : fmtValue(v));
			if (hasMonthlyDiversion(x) || hasMonthlyDiversion(y)) {
				// A formula by month (engine ≥ 1.114.0): each month whose rule differs, a curve or a maximum.
				const curve = (c: MonthDiversion | null) => (c ? `${num(c.coefficient)} × x^${num(c.exponent)} %, at most ${pct(c.maxPct ?? 1)}` : 'a maximum');
				const cx = diversionMonthsOf(x);
				const cy = diversionMonthsOf(y);
				const changed = WY_MONTHS.flatMap((m, k) => (curve(cx[k]!) !== curve(cy[k]!) ? [`${m} ${curve(cx[k]!)} → ${curve(cy[k]!)}`] : []));
				if (changed.length) parts.push(`takes by month ${changed.join('; ')}`);
			} else {
				if ((x.diversionCoefficient ?? null) !== (y.diversionCoefficient ?? null)) parts.push(`diversion curve coefficient a ${num(x.diversionCoefficient)} → ${num(y.diversionCoefficient)}`);
				if ((x.diversionExponent ?? null) !== (y.diversionExponent ?? null)) parts.push(`diversion curve exponent b ${num(x.diversionExponent)} → ${num(y.diversionExponent)}`);
				if ((x.diversionMaxPct ?? 1) !== (y.diversionMaxPct ?? 1)) parts.push(`largest share of the flow ${fmtChange(pct, x.diversionMaxPct ?? 1, y.diversionMaxPct ?? 1)}`);
			}
			if ((x.diversionFlowUnit ?? null) !== (y.diversionFlowUnit ?? null)) parts.push(`flow unit of the curve ${x.diversionFlowUnit ?? 'none'} → ${y.diversionFlowUnit ?? 'none'}`);
			const basis = (t: Transfer) => (t.diversionFlowBasis === 'natural' ? 'the natural flow' : 'the modelled flow');
			if ((x.diversionFlowBasis ?? 'modelled') !== (y.diversionFlowBasis ?? 'modelled')) parts.push(`the curve reads ${basis(x)} → ${basis(y)}`);
		}
		if (!!x.topUpDam !== !!y.topUpDam) parts.push(y.topUpDam ? "now tops up the destination's dam" : "no longer tops up the destination's dam");
		// Canal seepage back to the river (engine ≥ 1.42.0): the share, and where it rejoins (by name, A's in B's names).
		if ((x.lossReturnPct ?? 0) !== (y.lossReturnPct ?? 0)) parts.push(`share of the losses seeping back to the river ${fmtChange(pct, x.lossReturnPct ?? 0, y.lossReturnPct ?? 0)}`);
		const backA = x.lossReturnNodeId ? (nodeRename.get(x.lossReturnNodeId) ?? na.node(x.lossReturnNodeId)) : null;
		const backB = y.lossReturnNodeId ? nb.node(y.lossReturnNodeId) : null;
		if (backA !== backB) parts.push(`seepage rejoins below ${backA ?? 'the source'} → ${backB ?? 'the source'}`);
		return parts;
	};
	for (const t of transfers.onlyA) {
		const r = route(na, t);
		out.push({ area: 'transfers', kind: 'removed', subject: r, text: `Transfer ${r} removed` });
	}
	for (const t of transfers.onlyB) {
		const r = route(nb, t);
		out.push({ area: 'transfers', kind: 'added', subject: r, text: `Transfer ${r} added (${describeTransfer(t)})` });
	}
	for (const [x, y] of transfers.pairs) {
		const r = route(nb, y);
		const parts: string[] = [];
		if (routeInB(x) !== r) parts.push(`route was ${route(na, x)}`);
		if (x.enabled !== y.enabled) parts.push(y.enabled ? 'enabled' : 'disabled');
		if (hasMonthlyRates(x) || hasMonthlyRates(y)) {
			const rx = transferRatesM3s(x);
			const ry = transferRatesM3s(y);
			const changed = WY_MONTHS.flatMap((m, k) => (rx[k] !== ry[k] ? [`${m} ${fmtChange(plain, rx[k], ry[k])}`] : []));
			if (changed.length) parts.push(`max rate by month ${changed.join(', ')} m³/s (0 = off)`);
		} else {
			if (!same(monthSet(x.months), monthSet(y.months))) parts.push(`months ${describeCalendarMonths(x.months)} → ${describeCalendarMonths(y.months)}`);
			if (x.maxRateM3s !== y.maxRateM3s) parts.push(`max rate ${fmtChange(plain, x.maxRateM3s, y.maxRateM3s)} m³/s`);
		}
		if (x.dailyCapM3 !== y.dailyCapM3) parts.push(`daily cap ${fmtChange(withUnit('m³', 0), x.dailyCapM3, y.dailyCapM3)}`);
		if (x.minStoragePct !== y.minStoragePct) parts.push(`minimum source storage ${fmtChange(pct, x.minStoragePct, y.minStoragePct)}`);
		if (x.priority !== y.priority) parts.push(`priority ${fmtChange(plain, x.priority, y.priority)}`);
		parts.push(...offtakeParts(x, y));
		for (const p of parts) out.push({ area: 'transfers', kind: 'changed', subject: r, text: `Transfer ${r}: ${p}` });
	}
	return out;
}

const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
/** Mean of a monthly table (0 without one). */
const meanOf = (v: readonly number[] | null | undefined) => (v && v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0);

const SERIES_LABELS: Record<string, string> = {
	rain_catchment_mm: 'Rainfall (catchment)',
	rain_chirps_mm: 'Rainfall (CHIRPS)',
	rain_forecast_mm: 'Rainfall (forecast)',
	flow_observed_m3s: 'Observed flow',
	flow_logger_m3s: 'Logger flow',
	flow_reference_m3s: 'Reference gauge (other catchment)',
	evap_apan_mm: 'A-pan evaporation (daily)',
	evap_et0_mm: 'Reference evapotranspiration (daily)'
};

/** A run's stored input values by series kind (backend: run_input_series + series_blob), when it has them. */
export type StoredSeriesValues = Partial<Record<string, readonly (number | null)[]>>;

/** The shared days from … to (epoch days) of two series: the days that differ and each series' total on the days both have a value. Its own function, so sharedDaysChange builds its result in a frame with no day loop (the day-loop rule, engine-audit.md § Day loops and kept objects). */
function sharedDaysOver(a: readonly (number | null)[], b: readonly (number | null)[], a0: number, b0: number, from: number, to: number) {
	let changed = 0;
	let totalA = 0;
	let totalB = 0;
	for (let d = from; d <= to; d++) {
		const va = a[d - a0] ?? null;
		const vb = b[d - b0] ?? null;
		if (va !== vb) changed++;
		if (va !== null && vb !== null) {
			totalA += va;
			totalB += vb;
		}
	}
	return { changed, totalA, totalB };
}

/**
 * The days two versions of a series share, compared value by value: how many
 * differ, and the change in their total over the days both have a number.
 */
export function sharedDaysChange(
	x: { startDate: string; values: readonly (number | null)[] },
	y: { startDate: string; values: readonly (number | null)[] }
): { shared: number; changed: number; first: string; last: string; totalA: number; totalB: number } | null {
	const x0 = toEpochDay(x.startDate);
	const y0 = toEpochDay(y.startDate);
	const from = Math.max(x0, y0);
	const to = Math.min(x0 + x.values.length, y0 + y.values.length) - 1;
	if (to < from) return null;
	const { changed, totalA, totalB } = sharedDaysOver(x.values, y.values, x0, y0, from, to);
	return { shared: to - from + 1, changed, first: fromEpochDay(from), last: fromEpochDay(to), totalA, totalB };
}

function sharedDaysText(label: string, c: NonNullable<ReturnType<typeof sharedDaysChange>>): string {
	const total =
		c.totalA === c.totalB
			? ''
			: c.totalA !== 0
				? `; their total ${c.totalB > c.totalA ? 'rose' : 'fell'} ${fmtValue((Math.abs(c.totalB - c.totalA) / Math.abs(c.totalA)) * 100, 1)}% (${fmtValue(c.totalA)} → ${fmtValue(c.totalB)})`
				: `; their total went from 0 to ${fmtValue(c.totalB)}`;
	return `${label} values changed on ${fmtValue(c.changed, 0)} of the ${fmtValue(c.shared, 0)} days both runs cover (${dayText(c.first)} to ${dayText(c.last)})${total}`;
}

/** A series key's label: its kind's, or a gauge node's own record (`<kind>@<node id>`, engine ≥ 1.4.0) named by its gauge. */
function seriesLabel(key: string, nodeName: (id: string) => string, stationName: (id: string) => string = (id) => id): string {
	// A rainfall station's record and the CHIRPS at its cell (issue #553): rain_station_mm#<id>, rain_chirps_station_mm#<id>.
	const hash = key.indexOf('#');
	if (hash > 0) {
		const kind = key.slice(0, hash);
		const id = key.slice(hash + 1);
		if (kind === 'rain_station_mm') return `Rainfall station ${stationName(id)}`;
		if (kind === 'rain_chirps_station_mm') return `CHIRPS at the rainfall station ${stationName(id)}`;
	}
	const g = parseGaugeSeriesKey(key);
	if (g) return `${OBSERVED_SERIES_LABEL[g.kind]} at gauge ${nodeName(g.nodeId)}`;
	// A land unit's own rain (engine ≥ 1.78.0, docs/model.md §2.4h).
	const u = parseUnitRainSeriesKey(key);
	return u ? `${SERIES_LABELS[u.kind]} of the unit ${nodeName(u.nodeId)}` : (SERIES_LABELS[key] ?? key);
}

function diffSeries(
	sa: RunInputsSnapshot['series'] | undefined,
	sb: RunInputsSnapshot['series'] | undefined,
	values: { a?: StoredSeriesValues; b?: StoredSeriesValues } = {},
	nodeName: (id: string) => string = (id) => id,
	stationName: (id: string) => string = (id) => id
): InputChange[] {
	const a = sa ?? {};
	const b = sb ?? {};
	const out: InputChange[] = [];
	const range = (s: RunSeriesSnapshot) => {
		const start = toEpochDay(s.startDate);
		return { start: s.startDate, end: fromEpochDay(start + Math.max(0, s.length - 1)), empty: !(s.length > 0) };
	};
	const kinds = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
	for (const k of kinds) {
		const label = seriesLabel(k, nodeName, stationName);
		const x = a[k];
		const y = b[k];
		if (x && !y) out.push({ area: 'series', kind: 'removed', subject: label, text: `${label} series removed` });
		else if (!x && y) {
			const r = range(y);
			out.push({ area: 'series', kind: 'added', subject: label, text: `${label} series added (${r.empty ? 'no values' : `${dayText(r.start)} to ${dayText(r.end)}`})` });
		} else if (x && y) {
			const ra = range(x);
			const rb = range(y);
			// A different product or version (CHIRPS v2.0 → v3.0): its own line,
			// whatever the dates do, since the values change by an era-dependent
			// factor and any fit made on the old one no longer holds. Only when
			// both runs recorded it: an older run has nothing to compare.
			if (x.provenance !== undefined && y.provenance !== undefined && !sameProvenance(x.provenance, y.provenance)) {
				out.push({
					area: 'series',
					kind: 'changed',
					subject: label,
					text: `${label} is now ${provenanceLabel(y.provenance)} (was ${provenanceLabel(x.provenance)})${k === 'rain_chirps_mm' ? ': the monthly CHIRPS factors are fitted on the new values, and a calibration made on the old ones no longer holds' : ''}`
				});
			}
			// Where the values came from, or the unit they were given in (107_series_source.sql): its own line too. Only when both runs recorded it.
			if (x.origin !== undefined && y.origin !== undefined && !sameOrigin(x.origin, y.origin)) {
				out.push({ area: 'series', kind: 'changed', subject: label, text: `${label} now comes from ${originLabel(y.origin)} (was ${originLabel(x.origin)})` });
			}
			// An empty series has no dates to compare: say it emptied or filled.
			if (ra.empty || rb.empty) {
				if (ra.empty !== rb.empty) {
					out.push({
						area: 'series',
						kind: 'changed',
						subject: label,
						text: rb.empty ? `${label} series now has no values (was ${dayText(ra.start)} to ${dayText(ra.end)})` : `${label} series now has values (${dayText(rb.start)} to ${dayText(rb.end)})`
					});
				}
				continue;
			}
			if (rb.end > ra.end) out.push({ area: 'series', kind: 'changed', subject: label, text: `${label} series extended to ${dayText(rb.end)} (was ${dayText(ra.end)})` });
			else if (rb.end < ra.end) out.push({ area: 'series', kind: 'changed', subject: label, text: `${label} series now ends ${dayText(rb.end)} (was ${dayText(ra.end)})` });
			if (rb.start < ra.start) out.push({ area: 'series', kind: 'changed', subject: label, text: `${label} series extended back to ${dayText(rb.start)} (was ${dayText(ra.start)})` });
			else if (rb.start > ra.start) out.push({ area: 'series', kind: 'changed', subject: label, text: `${label} series now starts ${dayText(rb.start)} (was ${dayText(ra.start)})` });
			// The days both cover: compared value by value when both runs stored
			// their values (021_series_blob), so an edit can't hide behind a date
			// change; else the hash can only speak for identical dates.
			const sameRange = ra.start === rb.start && ra.end === rb.end;
			if (sameRange && x.valuesSha256 && y.valuesSha256 && x.valuesSha256 === y.valuesSha256) continue;
			const va = values.a?.[k];
			const vb = values.b?.[k];
			const shared = va && vb ? sharedDaysChange({ startDate: x.startDate, values: va }, { startDate: y.startDate, values: vb }) : null;
			if (shared) {
				if (shared.changed) out.push({ area: 'series', kind: 'changed', subject: label, text: sharedDaysText(label, shared) });
			} else if (sameRange && x.valuesSha256 && y.valuesSha256) {
				out.push({ area: 'series', kind: 'changed', subject: label, text: `${label} values changed (same dates, ${dayText(ra.start)} to ${dayText(ra.end)})` });
			} else if (!sameRange && !(va && vb) && ra.end >= rb.start && rb.end >= ra.start) {
				out.push({
					area: 'series',
					kind: 'changed',
					subject: label,
					text: `${label}: the days both runs cover were not checked for edits (a run from before runs stored their input series)`
				});
			}
		}
	}
	return out;
}

/**
 * Human-readable list of what differs between the inputs of run A and run B:
 * settings, network nodes, crops and crop areas, transfers, and the date range
 * of each driving series. Values edited within the same dates show up through
 * each run's stored values (`values`) on the days both cover, or, without
 * them, through the series' content hash when the dates are the same.
 */
/** A system's name in a model's table (its own, else the defaults); an id the table lacks shows as itself. */
function systemName(m: ProjectModel, id: string): string {
	return (m.irrigationSystems ?? DEFAULT_IRRIGATION_SYSTEMS).find((s) => s.id === id)?.name ?? id;
}

/** A crop's irrigation as the input diff words it: its default system's name, else its own efficiency (0.43.0–1.71.0), else the unit's. */
function cropSystemText(m: ProjectModel, c: CropDef): string {
	if (c.irrigationSystemId != null) return systemName(m, c.irrigationSystemId);
	return c.irrigationEfficiency != null ? `${Math.round(c.irrigationEfficiency * 1000) / 10} %` : "the unit's";
}

/**
 * A snapshot's settings in the calibration locations' shape (engine 1.110.0, issue #659,
 * normalizeCalibrationLocations, by its own network), so a run from before compares as what it ran: its
 * calibration site's window and parameters are that gauge's row, not a change. As stored without a network.
 */
function locatedSettings(r: RunInputsSnapshot | null | undefined): RunInputsSnapshot['settings'] | undefined {
	const nodes = r?.model?.nodes;
	if (!r?.settings || !Array.isArray(nodes) || !nodes.length) return r?.settings;
	// Whether the outlet had a record, as the migration judges it (a run with no series list: as the engine reads it, yes).
	const keys = r.series ? Object.keys(r.series) : null;
	const outletRecord = keys === null || keys.includes('flow_observed_m3s') || keys.includes('flow_logger_m3s');
	return normalizeCalibrationLocations(r.settings as never, nodes as never, outletRecord) as RunInputsSnapshot['settings'];
}

/** A legacy snapshot (no boolean calibrateAtOutlet) whose calibration site was a gauge inside the network: normalising made it a row. */
const legacyInnerSite = (raw: RunInputsSnapshot['settings'] | undefined, located: RunInputsSnapshot['settings'] | undefined) =>
	!!raw && typeof (raw as { calibrateAtOutlet?: unknown }).calibrateAtOutlet !== 'boolean' && typeof (located as { calibrationSiteNodeId?: unknown } | undefined)?.calibrationSiteNodeId === 'string';

/**
 * Two snapshots from before engine 1.110.0, each with its calibration site at a gauge: normalising copied the site's
 * window, record, exclusions, suspect-day rule and X1–X4 into that gauge's row and left them at the top level too,
 * where both runs read them only as the site's. The row's line says each change; B's top level takes A's for those
 * keys, so it isn't said a second time as if the outlet's had changed.
 */
function withoutSiteEcho(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
	const qa = (a.qualityFlags ?? {}) as Record<string, unknown>;
	const qb = (b.qualityFlags ?? {}) as Record<string, unknown>;
	const ga = (a.gr4j ?? {}) as Record<string, unknown>;
	const gb = (b.gr4j ?? {}) as Record<string, unknown>;
	return {
		...b,
		calibrationStart: a.calibrationStart,
		calibrationEnd: a.calibrationEnd,
		calibrationFlowKind: a.calibrationFlowKind,
		calibrationExclusions: a.calibrationExclusions,
		qualityFlags: { ...qb, suspect: qa.suspect, zeroFlowMonths: qa.zeroFlowMonths },
		gr4j: { ...gb, x1: ga.x1, x2: ga.x2, x3: ga.x3, x4: ga.x4 }
	};
}

/** diffSettings over the snapshots in the calibration locations' shape (locatedSettings, withoutSiteEcho). */
function diffLocatedSettings(a: RunInputsSnapshot | null | undefined, b: RunInputsSnapshot | null | undefined, siteName: (id: string | null) => string, recordName: (id: string) => string): InputChange[] {
	const la = locatedSettings(a);
	let lb = locatedSettings(b);
	if (la && lb && legacyInnerSite(a?.settings, la) && legacyInnerSite(b?.settings, lb)) lb = withoutSiteEcho(la, lb) as RunInputsSnapshot['settings'];
	return diffSettings(la, lb, siteName, { a: a?.stations, b: b?.stations }, recordName);
}

export function diffInputs(
	a: RunInputsSnapshot | null | undefined,
	b: RunInputsSnapshot | null | undefined,
	values: { a?: StoredSeriesValues; b?: StoredSeriesValues } = {}
): InputChange[] {
	// Rule tables name their site by node id: show the node's name (run B's, else A's).
	const names = new Map<string, string>();
	for (const m of [a?.model, b?.model]) for (const n of m?.nodes ?? []) names.set(n.id, n.name);
	const siteName = (id: string | null) => (id === null ? 'the outlet' : (names.get(id) ?? id));
	// A rainfall station's series is keyed by its series id (issue #553): show its name (run B's, else A's).
	const stationNames = new Map<string, string>();
	for (const st of [a?.stations, b?.stations]) for (const [id, x] of Object.entries(st ?? {})) stationNames.set(id, x.name);
	// A record a setting names by its series id (settings.flowMissing, engine ≥ 1.102.0): its label, from the series the runs read.
	const recordNames = new Map<string, string>();
	for (const sn of [a?.series, b?.series])
		for (const [key, x] of Object.entries(sn ?? {})) if (x?.seriesId) recordNames.set(x.seriesId, seriesLabel(key, (id) => names.get(id) ?? id, (id) => stationNames.get(id) ?? id));
	const recordName = (id: string) => recordNames.get(id) ?? stationNames.get(id) ?? id;
	return [
		...diffModel(a?.model, b?.model),
		...diffLocatedSettings(a, b, siteName, recordName),
		...diffStations(a?.stations, b?.stations),
		...diffSeries(a?.series, b?.series, values, (id) => names.get(id) ?? id, (id) => stationNames.get(id) ?? id)
	];
}

/** A station's place in words: "at -33.9, 18.8", or "no place". */
const stationPlace = (x: RainStationInputs[string]): string => (x.lat != null && x.lon != null ? `at ${x.lat}, ${x.lon}` : 'no place');

/**
 * The rainfall stations between two runs (ModelInput.stations, engine ≥ 1.91.0, issue #553): a station added or
 * removed, and its place changing (which picks the CHIRPS cell its pairing reads). Its MAP is diffSettings's
 * (rainStationChanges), its record a series (diffSeries). Only when both runs recorded stations: a run without
 * them read none.
 */
function diffStations(sa: RainStationInputs | null | undefined, sb: RainStationInputs | null | undefined): InputChange[] {
	if (!sa || !sb) return [];
	const out: InputChange[] = [];
	for (const id of [...new Set([...Object.keys(sa), ...Object.keys(sb)])].sort()) {
		const x = sa[id];
		const y = sb[id];
		const subject = `Rainfall station ${(y ?? x)!.name}`;
		if (x && !y) out.push({ area: 'series', kind: 'removed', subject, text: `${subject} removed` });
		else if (!x && y) out.push({ area: 'series', kind: 'added', subject, text: `${subject} added (${stationPlace(y)})` });
		else if (x && y && stationPlace(x) !== stationPlace(y)) out.push({ area: 'series', kind: 'changed', subject, text: `${subject}: ${stationPlace(x)} → ${stationPlace(y)}` });
	}
	return out;
}

// ---------------------------------------------------------------------------
// Field history (WP-2.4 UI, docs/api.md § Field history): which input a change
// line is about. The change list stores sentences, not paths; these tables say
// which setting a settings line's subject names and which node field a node
// line's label names, so the backend can count changes per field. Labels only:
// nothing a run computes depends on them.
// ---------------------------------------------------------------------------

/** A settings change's subject → the setting's path (`gr4j.x1`, `calibration.rainThresholdMm`). */
export function settingsChangePaths(): [subject: string, path: string][] {
	const out: [string, string][] = [];
	for (const [k, f] of Object.entries(SETTINGS_FIELDS)) out.push([f.label, k]);
	for (const [k, f] of Object.entries(SETTINGS_MONTHLY)) out.push([f.label, k]);
	out.push(
		['Monthly dam evaporation factors', 'lakeEvapFactorMonthly'],
		['Monthly effective rain fractions', 'effectiveRainFractionMonthly'],
		[PE_LABEL, 'pe'],
		[HI_LO_FIELD, 'hiLoSplit'],
		[EWR_DAILY_SOURCE_LABEL, 'ewrDailySource'],
		[RAIN_STATIONS_LABEL, 'rainStations'],
		['Kept data checks', 'checksKept'],
		['Kept warnings', 'warningsKept'],
		// The labels before issue #659 (engine 1.110.0), which stored revisions keep.
		['Calibration site', 'calibrationSiteNodeId'],
		['Calibration zones', 'calibrationZones']
	);
	for (const [k, f] of Object.entries(DATA_QUALITY_FIELDS)) out.push([`Data quality ${f.label}`, `dataQuality.${k}`]);
	for (const [k, f] of Object.entries(GR4J_FIELDS)) out.push([`GR4J ${f.label}`, `gr4j.${k}`]);
	for (const [k, f] of Object.entries(CALIBRATION_FIELDS)) out.push([`Calibration ${f.label}`, `calibration.${k}`]);
	out.push(['Flagged zero-rain runs', 'zeroRainRuns.mode'], ['Multi-day rain accumulations', 'zeroRainRuns.accumulationMode']);
	for (const k of GAP_FILL_KINDS) out.push([`Gap filling of the ${gapFillRecordLabel(k)}`, `flowGapFill.${k}`]);
	return out;
}

/**
 * The settings the input diff words part by part (each part has its own label in settingsChangePaths), named as a
 * whole: what get_settings calls the setting when it sends the whole of it.
 */
const SETTINGS_GROUP_LABELS: Record<string, string> = {
	gr4j: 'GR4J parameters',
	calibration: 'Calibration settings (rain threshold, catchment area)',
	dataQuality: 'Data quality checks',
	wr2012: 'WR2012 reference',
	ewrRules: 'EWR rule tables',
	calibrationExclusions: 'Calibration exclusions',
	flowMissing: 'Missing periods of the flow records',
	zeroRainRuns: 'Flagged rain (zero-rain runs and accumulations)',
	flowGapFill: 'Gap filling of the flow records',
	qualityFlags: 'Quality flags',
	calibrationRules: 'Calibration rules',
	fitRecord: 'Fit record',
	arealRain: AREAL_RAIN_LABEL,
	unitRain: UNIT_RAIN_LABEL,
	droughtRestriction: DROUGHT_RESTRICTION_LABEL
};

/**
 * Each setting's name in the app's words, by its path (`rainSource` → "Rain-source periods", `gr4j.x1` → "GR4J
 * production store X1"): the labels the input diff and the field history use (settingsChangePaths), and a name for
 * each setting the diff words part by part. The assistant's get_settings sends them beside the values (issue #610),
 * so an answer names a setting as the app does, never by its key.
 */
export function settingLabels(): Record<string, string> {
	const out: Record<string, string> = { ...SETTINGS_GROUP_LABELS };
	for (const [label, path] of settingsChangePaths()) out[path] ??= label;
	return out;
}

/** A node change's label (the words after "Name: ") → the node's field. */
export function nodeChangeFields(): [label: string, key: string][] {
	return [
		...NODE_FIELDS.map(([k, label]): [string, string] => [label, String(k)]),
		...RETIRED_NODE_FIELDS_COMPARED.map(([k, label]): [string, string] => [label, k]),
		['demand', 'userDemandM3Day'],
		['demand factor', 'demandFactor'],
		...DEMAND_PARTS.map((p): [string, string] => [`${p} demand factor`, 'partDemandFactor']),
		['dated demand factors', 'demandFactorWindows'],
		['dam release', 'damReleaseM3Day'],
		// Operating rules (engine ≥ 1.32.0): the monthly rows diffModel words itself.
		['hands-off flow', 'handsOffM3Day'],
		['River to dam by month', 'divertMonthlyM3Day'],
		// Bed losses and base flow by month (engine 1.116.0).
		['bed losses by month', 'reachLossFracMonthly'],
		['bed losses cap by month', 'reachLossMaxMonthlyM3Day'],
		['base-flow loss by month', 'baseflowLossMonthlyM3Day'],
		['base-flow gain by month', 'baseflowGainMonthlyM3Day'],
		['dam survey curve', 'damCurve'],
		// The crop supply table's other unit (engine ≥ 1.73.0), worded by name in diffModel.
		['unit whose dam supplies the crops’ share', 'cropRemoteNodeId'],
		['drains into', 'downstreamNodeId']
	];
}
