// Shape of a project's model configuration, shared by the backend (storage +
// validation) and the frontend (forms). See docs/data-model.md for how each
// field maps onto the b023 workbook.
import type { ForecastSummary } from './forecast';
import type { RunDrought } from './drought/summary';
import type { CalibrationExclusion, ExclusionRange, FitRecord } from './calibrate/provenance';
import type { CalibrationZone } from './calibrate/zones';
import type { CalibrationRest, UnitParamSource } from './calibrate/locations';
import type { PriorStartRecord } from './calibrate/prior';
import type { FlowMissingSettings } from './recordPeriods';
import type { WarningKept } from './checkItems';
import type { QualityFlagSettings } from './calibrate/qualityFlagSettings';
import type { Monthly } from './calendar';
import type { AreaMismatch, ObservedAgreement, SeriesCheck } from './quality';
import type { DoubleMass } from './doublemass';
import type { PlausibilityChecks } from './plausibility';
import type { ChirpsCorrection, ZeroRainInfill } from './rain';
import type { GapRainInfo } from './gapRain';
import type { RainSourceInfo } from './rainSourcePeriods';
import type { CodedWarning } from './warningCodes';
import type { ApanDailyInfo } from './evaporation/apanDaily';
import type { ApanBasis, ApanUnitsRun, ApanUnitsSettings } from './evaporation/apanUnits';
import type { Et0DailyInfo } from './evaporation/et0Daily';
import type { FlowFillSummary, FlowGapFillSettings } from './flowGapFill';
import type { SeriesOrigin } from './seriesProvenance';
import type { RainAccumulationInfo } from './accumulation';
import type { Wr2012FitStats } from './reference/wr2012Fit';
import type { Gr4jParams } from './runoff/params';
import type { RunoffModelId } from './runoff/types';
import type { UnitRainFingerprint } from './runoff/unitRainFingerprint';
import type { SeriesProvenance } from './seriesProvenance';
import { QM_WET_DAY_MM_MAX, QM_WET_DAY_MM_MIN } from './quantileMap';
import type { Wr2012Report } from './reference/wr2012';
import type { EwrChargeSource, EwrRuleTable, LowFlowMeasure } from './reserve/rules';
import type { EwrSplitInfo, PinnedEwrSplit } from './network/ewrSplit';
import type { EwrDailySource, OutletEwrInfo } from './reserve/dailySource';
import type { EwrAssuranceSite } from './reserve/assurance';
import type { EwrDailyMonths } from './reserve/dailyMonths';
import type { NoFlowSummary, ServedWhileEwrFailsSite } from './reserve/riverMeasures';
import type { SupplyAssurance } from './network/reliability';
import type { UnitEwrMet } from './network/unitEwr';
import type { AllocationEntry, AllocationWaterSource } from './allocations/compare';
import type { AllocationMode } from './allocations/mode';
import { defaultWr2012Settings, type Wr2012Settings } from './reference/wr2012Settings';
import { defaultCalibrationRules, type CalibrationRules } from './calibrate/rulesSettings';
import type { DeclaredUncertaintyRule } from './uncertainty/options';

/**
 * How each farm's share of catchment natural flow was derived (b023 [Farm spec]), engines up to 1.104.x:
 * settings.flowShareMethod. Retired in 1.105.0 (issue #616): every unit's share is its natural MAR share
 * (./network/ewrSplit.ts, docs/model.md §2.5). Kept as a type for reading older runs' snapshots
 * (./legacy/flowShares.ts).
 */
export type FlowShareMethod = 'area' | 'hiLo' | 'manual';

/**
 * How CHIRPS rain is corrected where it stands in for blank catchment rain
 * (settings.chirpsBiasCorrection, ./rain.ts). 'monthly' scales it by a
 * per-calendar-month catchment / CHIRPS factor fitted on the days both have a
 * reading; 'none' uses raw CHIRPS (for a series that is already corrected).
 */
export const CHIRPS_BIAS_MODES = ['monthly', 'none'] as const;
export type ChirpsBiasMode = (typeof CHIRPS_BIAS_MODES)[number];

/**
 * Which part of the record the CHIRPS factors are fitted on
 * (settings.chirpsFitPeriod, engine ≥ 0.29.0, ./rain.ts, issue #40 (a),
 * docs/model.md §2.4b):
 * - 'all' (default): one set of monthly factors over the whole record;
 * - a list of water-year ranges, each with a reason: one set per range,
 *   fitted only on that range; a gap outside every range takes the nearest.
 * The double-mass breaks only ever *propose* ranges (proposeChirpsFitRanges,
 * ./doublemass.ts) for the hydrologist to confirm: an automatic break can
 * land a year or two off the real network change (issue #40 amendments).
 */
export const CHIRPS_FIT_PERIOD_MODES = ['all'] as const;
/** One listed fit range: water years `fromWaterYear` … `toWaterYear` (each the calendar year its 1 October falls in), inclusive. */
export interface ChirpsFitRange {
	fromWaterYear: number;
	toWaterYear: number;
	reason: string;
}
export type ChirpsFitPeriod = (typeof CHIRPS_FIT_PERIOD_MODES)[number] | ChirpsFitRange[];

/**
 * Per-period forcing source (settings.rainSource, engine ≥ 0.30.0,
 * ./rainSourcePeriods.ts, issue #40 (b), docs/model.md §2.4e). Over each period,
 * catchment rain comes from `series` × its month's factor instead of the
 * primary catchment series; a day the series lacks falls through to the
 * named `fallback` (default CHIRPS × the §2.4b factors), then forecast rain.
 */
export const RAIN_SOURCE_SERIES = ['rain_catchment_alt_mm'] as const;
export type RainSourceSeries = (typeof RAIN_SOURCE_SERIES)[number];
/** Series a 'fit' can be measured against, and a fallback can name. */
export const RAIN_SOURCE_REFERENCES = ['rain_reanalysis_mm', 'rain_chirps_mm'] as const;
export type RainSourceReference = (typeof RAIN_SOURCE_REFERENCES)[number];
/** Series a period's gaps can fall through to by name; absent = CHIRPS × the §2.4b factors. */
export const RAIN_SOURCE_FALLBACKS = ['rain_reanalysis_mm'] as const;
export type RainSourceFallback = (typeof RAIN_SOURCE_FALLBACKS)[number];

/** Where fixed factors came from (the amendment's provenance): who, over which dates, how. */
export interface RainSourceFactorProvenance {
	source: string;
	/** The dates the factors were fitted on (ISO, inclusive). */
	fittedFrom: string;
	fittedTo: string;
	method: string;
}

/** A reference series and the water years it is read over (the reference era). */
export interface RainSourceReferenceEra {
	series: RainSourceReference;
	fromWaterYear: number;
	toWaterYear: number;
}

/** A rain-source period's quantile mapping (settings.rainSource[].quantileMap, engine ≥ 1.21.0). */
export interface RainSourceQuantileMap {
	/** Water years of the primary catchment record the series' wet days are mapped onto (the reference era). */
	fromWaterYear: number;
	toWaterYear: number;
	/** Wet-day threshold, mm: a day below it is dry and keeps its scaled value. */
	wetDayMm: number;
}

/**
 * settings.chirpsQuantileMap (engine ≥ 1.53.0, CR-23): the CHIRPS gap fill's
 * quantile map. Fitted on the §2.4b fit period's shared days, so it has no era
 * of its own; only the wet-day threshold is set.
 */
export interface ChirpsQuantileMap {
	/** Wet-day threshold, mm (QM_WET_DAY_MM_MIN … QM_WET_DAY_MM_MAX): a day below it is dry and keeps its factor-corrected value. */
	wetDayMm: number;
}

/**
 * settings.gapRain (engine ≥ 1.101.0, issue #604 R4-B, docs/model.md §2.4b
 * *Gap-filling product*): which product fills the catchment rain's blank
 * days. `chirps` (the default, every run before it), `era5l` (ERA5-Land
 * instead), or `chirpsThenEra5l` (CHIRPS, and ERA5-Land only on a blank day
 * CHIRPS has no value for). `imergLate`: IMERG Late fills the recent days
 * past the last reading of those products, each day with its own version's
 * factors. Absent or null = `{ product: 'chirps', imergLate: false }`.
 */
export const GAP_RAIN_PRODUCTS = ['chirps', 'era5l', 'chirpsThenEra5l'] as const;
export type GapRainProduct = (typeof GAP_RAIN_PRODUCTS)[number];
export interface GapRainSettings {
	product: GapRainProduct;
	imergLate: boolean;
}

/**
 * The run input's key for ERA5-Land daily rain over the CHIRPS feed's cells
 * (engine ≥ 1.101.0): read from the shared cell cache by the backend
 * (runs/gapRainInput.ts), not a stored series, so only the run's input
 * snapshot keeps it, as the reference cell's.
 */
export const ERA5L_SERIES_KEY = 'rain_era5l_mm';
/** The run input's key prefix for IMERG Late, one series per IMERG version (`rain_imerg_late_mm~V07`): each version has its own fit. */
export const IMERG_SERIES_PREFIX = 'rain_imerg_late_mm~';
/** An IMERG version as the copy labels it (V07, V08, V07B …): letters, digits, `.`, `_` or `-`, at most 16. */
export const IMERG_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/;
export type ImergSeriesKey = `rain_imerg_late_mm~${string}`;
export const imergSeriesKey = (version: string): ImergSeriesKey => `${IMERG_SERIES_PREFIX}${version}`;
/** The IMERG version of an input key, or null for any other key (or a version IMERG_VERSION_RE refuses). */
export function imergVersionOf(key: string): string | null {
	if (!key.startsWith(IMERG_SERIES_PREFIX)) return null;
	const v = key.slice(IMERG_SERIES_PREFIX.length);
	return IMERG_VERSION_RE.test(v) ? v : null;
}

/** Why a stored settings.gapRain can't be used, or null (absent and null are fine: CHIRPS alone). The API applies the same rules. */
export function gapRainError(raw: unknown): string | null {
	if (raw === null || raw === undefined) return null;
	if (typeof raw !== 'object' || Array.isArray(raw)) return 'is not { product, imergLate }';
	const extra = Object.keys(raw).filter((k) => k !== 'product' && k !== 'imergLate');
	if (extra.length) return `has unknown field${extra.length === 1 ? '' : 's'} ${extra.join(', ')}`;
	const r = raw as { product?: unknown; imergLate?: unknown };
	if (!(GAP_RAIN_PRODUCTS as readonly unknown[]).includes(r.product)) return `product must be one of ${GAP_RAIN_PRODUCTS.join(', ')}`;
	if (typeof r.imergLate !== 'boolean') return 'imergLate must be true or false';
	return null;
}

/**
 * settings.gapRain as the engine runs it: null for CHIRPS alone (absent, null,
 * the default choice written out, or unusable with a warning), so a project
 * that never chose runs exactly as before.
 */
export function resolveGapRain(raw: unknown, warnings: string[]): GapRainSettings | null {
	const err = gapRainError(raw);
	if (err) {
		warnings.push(`gap-filling product ignored (${err}): CHIRPS alone fills the catchment rain's gaps`);
		return null;
	}
	if (!raw) return null;
	const r = raw as GapRainSettings;
	if (r.product === 'chirps' && !r.imergLate) return null;
	return { product: r.product, imergLate: r.imergLate };
}

export interface RainSourcePeriod {
	/** ISO dates, inclusive. */
	start: string;
	end: string;
	series: RainSourceSeries;
	/**
	 * 12 fixed factors in water-year order (Oct … Sep), as the other monthly
	 * settings, with `provenance`; or 'fit', measured against `fitReference`.
	 */
	factors: number[] | 'fit';
	provenance?: RainSourceFactorProvenance;
	/**
	 * 'fit' only: factor(m) = (catchment ÷ reference over the reference era) ÷
	 * (series ÷ reference over the period). The reference must not contain the
	 * series: CHIRPS is refused when `gaugeInChirps` is set.
	 */
	fitReference?: RainSourceReferenceEra;
	/**
	 * Where a day the series lacks takes its rain. Absent = CHIRPS × the §2.4b
	 * factors (the fit period's). A reanalysis fallback needs the era its
	 * factors (catchment ÷ reanalysis per month) are fitted on.
	 */
	fallback?: { series: RainSourceFallback; fromWaterYear: number; toWaterYear: number };
	/** The series' gauge reports to CHIRPS in this period: CHIRPS can be neither the fit reference nor the fallback. */
	gaugeInChirps?: boolean;
	/**
	 * Opt-in (engine ≥ 1.21.0, issue #66, docs/model.md §2.4e *Daily
	 * intensity*): after the monthly factor, quantile-map the series' wet-day
	 * distribution onto the primary catchment record's over a reference era,
	 * month by month, keeping every month's total. Absent = the monthly
	 * factor alone (the series keeps its own wet-day distribution).
	 */
	quantileMap?: RainSourceQuantileMap;
	reason: string;
}

/**
 * What a run does with the zero runs the catchment-rain check flags as
 * probable missing data (settings.zeroRainRuns, ./rain.ts, CR-20). 'missing'
 * treats them as blank, so corrected CHIRPS then forecast rain fill them;
 * 'asRecorded' runs them as the dry days they say they are.
 */
export const ZERO_RAIN_MODES = ['missing', 'asRecorded'] as const;
export type ZeroRainMode = (typeof ZERO_RAIN_MODES)[number];

/**
 * What a run does with untagged multi-day accumulations in the catchment rain
 * (settings.zeroRainRuns.accumulationMode, engine ≥ 0.20.0, ./accumulation.ts,
 * audit B4): 'spread' keeps the recorded total and spreads it over the days it
 * covers in proportion to bias-corrected CHIRPS; 'asRecorded' leaves the
 * reading on its day, as up to 0.19 and as the workbook does.
 */
export const ACCUMULATION_MODES = ['spread', 'asRecorded'] as const;
export type AccumulationMode = (typeof ACCUMULATION_MODES)[number];

/**
 * settings.zeroRainRuns (engine ≥ 0.15.0). Periods use the calibration
 * exclusions' shape: a water year or a date range, each with a reason.
 */
export interface ZeroRainSettings {
	/** For flagged zero runs. Default 'missing'. */
	mode: ZeroRainMode;
	/** Flagged zero runs confirmed as real dry spells: their days stay 0 even in 'missing' mode. */
	keepDry: CalibrationExclusion[];
	/** Extra periods whose catchment rain is treated as missing whatever it reads, in either mode. */
	missing: CalibrationExclusion[];
	/** For detected multi-day accumulations (engine ≥ 0.20.0). Default 'spread'. */
	accumulationMode: AccumulationMode;
	/** Detected accumulations confirmed as real one-day rain (e.g. a storm CHIRPS missed): a detection whose reading day falls in one stays as recorded. */
	keepReadings: CalibrationExclusion[];
	/** Accumulation windows listed by hand (the reading is the period's last day): spread like a detected one, in 'spread' mode. */
	addAccumulations: CalibrationExclusion[];
	/**
	 * In 'missing' mode, each day of a flagged zero run is decided on its own
	 * (engine ≥ 1.81.0, issue #507 item 3, audit B2): set aside and filled
	 * only where the stored CHIRPS reads more than this, mm; at or below it
	 * (CHIRPS saw at most drizzle) the gauge's zero is kept as a dry day. A
	 * day with no CHIRPS reading is set aside as before. Default
	 * ZERO_RAIN_FILL_ABOVE_CHIRPS_MM (2 mm). Absent on settings saved before
	 * 1.81.0, which run with the default; before 1.81.0 every day of a
	 * flagged run was set aside.
	 */
	fillAboveChirpsMm?: number;
}

/** settings.zeroRainRuns.fillAboveChirpsMm's default, mm (the hydrologist's 2 mm, issue #507 item 3, 2026-10-10). */
export const ZERO_RAIN_FILL_ABOVE_CHIRPS_MM = 2;
/** The largest threshold the settings accept, mm. */
export const ZERO_RAIN_FILL_ABOVE_CHIRPS_MAX_MM = 50;

export const defaultZeroRainSettings = (): ZeroRainSettings => ({
	mode: 'missing',
	keepDry: [],
	missing: [],
	accumulationMode: 'spread',
	keepReadings: [],
	addAccumulations: [],
	fillAboveChirpsMm: ZERO_RAIN_FILL_ABOVE_CHIRPS_MM
});

/**
 * Catchment settings from b023 [Flow Calibration Cfg] that outlived its
 * recession model (removed in engine 1.0.0, issue #16). The key keeps its
 * workbook name; the legacy model's other keys (a, b, the season factors and
 * thresholds, the recession tables) are dropped when settings are read
 * (migration 064). Workbook named range in brackets.
 */
export interface CalibrationParams {
	/**
	 * Rain at or below this (mm) counts as no rain for irrigation demand's
	 * effective rain [rCalibration_RainThreshold].
	 */
	rainThresholdMm: number;
	/**
	 * Catchment area (km²) that rain falls on [rFarmSpec_AreaTotal]. null (the
	 * default) = the sum of the farm nodes' areas, which is what the workbook's
	 * total is; set it only to override.
	 */
	catchmentAreaKm2: number | null;
}

/**
 * The warning a run carries when its settings still named the legacy runoff
 * model, which engine 1.0.0 removed (issue #16): it ran GR4J instead.
 */
export const LEGACY_UPGRADED_WARNING =
	'LEGACY_UPGRADED: this project was set to the legacy runoff model (the original workbook’s), removed in engine 1.0.0; it ran GR4J. Check the GR4J parameters (Calibration → Flow calibration) or refit them.';

/**
 * Top-level settings an engine retired: ignored when read (prepare.ts mergeSettings, the backend's too) and stripped
 * from stored projects by a migration. `ewrSplit` (engines 1.94.0 – 1.104.x, issue #553): from 1.105.0 the EWR is
 * always split by each unit's natural MAR (issue #615, ./network/ewrSplit.ts, 265_retire_ewr_split.sql).
 * `flowShareMethod` and `hiLoSplit` (b023's area, Hi/Lo MAP and specific fragmentation): from 1.105.0 the flow is
 * split by the same natural MAR shares (issue #616, docs/model.md §2.5, 266_retire_flow_share_method.sql); a run
 * whose input still names Hi/Lo MAP or specific says so once (FLOW_SHARE_METHOD_RETIRED_WARNING).
 */
export const RETIRED_SETTINGS_KEYS = ['ewrSplit', 'flowShareMethod', 'hiLoSplit'] as const;

/**
 * Node fields an engine retired: dropped when read (upgradeLegacyModel) and no longer stored. `areaHiKm2`,
 * `areaLoKm2` and `flowShareManual` (b023's Hi/Lo MAP and specific fragmentation) went with
 * settings.flowShareMethod in engine 1.105.0 (issue #616): a run snapshot or model revision still carries them.
 */
export const RETIRED_NODE_FIELDS = ['areaHiKm2', 'areaLoKm2', 'flowShareManual'] as const;

/**
 * The run note for an input whose settings still name a retired flow-share method (Hi/Lo MAP or specific; engine
 * 1.105.0, issue #616): the flow is split by each unit's natural MAR instead. Once per run.
 */
export function flowShareMethodRetiredWarning(method: 'hiLo' | 'manual'): string {
	return `this project's flow-share method (${method === 'hiLo' ? 'Hi/Lo MAP' : 'specific shares'}) was removed in engine 1.105.0: the flow is now split between the units by each unit's natural MAR, as the EWR is (Model settings → Flow generation)`;
}

/** The legacy runoff model's keys under settings.calibration, dropped since engine 1.0.0 (issue #16). */
export const RETIRED_CALIBRATION_KEYS = [
	'a',
	'b',
	'summerFactor',
	'winterFactor',
	'summerMonths',
	'baseFlowInitial',
	'baseResetRatio',
	'winterTodayRainMm',
	'winterNextDayRainMm',
	'shiftPeakIndexLo',
	'shiftPeakIndexHi',
	'amplitudeM3Day',
	'recessionDaysMax',
	'recessionFactors',
	'recessionCurveM3Day'
] as const;

/** GR4J parameters (./runoff/gr4j.ts) plus the warm-up before day 1. */
export interface Gr4jSettings extends Gr4jParams {
	/**
	 * Days run before the first simulated day to fill the stores, cycling the
	 * run's own forcing from its first day; never output or scored. Default 365.
	 */
	warmupDays: number;
}

export interface ProjectSettings {
	/** Days used for February when converting monthly volumes to per-day. */
	februaryDays: number;
	/** Fraction of rainfall on cropped land that offsets irrigation demand. */
	effectiveRainFraction: number;
	/**
	 * Effective-rain fractions per water-year month (Oct–Sep), each 0–1
	 * (engine ≥ 0.43.0, issue #54). null / absent = the one
	 * `effectiveRainFraction` in every month. When set it replaces that
	 * fraction month by month; the soil-water store still carries the
	 * effective rain over (./demand.ts farmDailyDemand). Never defaulted to 0:
	 * a row of zeros means rain never offsets demand, and the run warns.
	 */
	effectiveRainFractionMonthly?: Monthly | null;
	/**
	 * Size of each farm's soil-water store, mm over the cropped area (engine ≥
	 * 0.14.0, docs/engine-audit.md N3): effective rain the crop can't use on
	 * the day it falls is kept for the following days, up to this depth
	 * (./demand.ts farmDailyDemand). Default 25 mm, the readily available water
	 * of 0.5 m of roots in a soil holding 100 mm/m with p = 0.5 (FAO-56 Tables
	 * 19 and 22). 0 = no carry-over, the b023 workbook's rule.
	 */
	effectiveRainStoreMm: number;
	/**
	 * Open-water evaporation from a farm dam as a fraction of **A-pan**
	 * evaporation (engine ≥ 0.16.0, docs/engine-audit.md N2): the dam loses
	 * lakeEvapFactor × A-pan × its surface area each day. Default 0.75 (0.7–0.8
	 * × Class-A pan, Linsley et al. 1982). The WR90 / WR2012 lake factors are
	 * ratios to S-pan evaporation and must not be applied to A-pan directly.
	 * 0 = no dam evaporation.
	 */
	lakeEvapFactor: number;
	/**
	 * Annual assurance of supply (engine ≥ 0.32.0, WP-3.4): a water year counts
	 * as met when a farm's Σ supplied ÷ Σ demand reaches this fraction. A
	 * project choice, not a standard; default 0.9 (network/reliability.ts
	 * DEFAULT_ANNUAL_THRESHOLD). Optional so settings stored before it still type.
	 */
	assuranceAnnualThreshold?: number;
	/**
	 * Monthly lake-evaporation factors, × A-pan per water-year month (Oct–Sep)
	 * (engine ≥ 0.35.0, WP-3.5, docs/model.md §2.7a). null / absent = the one
	 * `lakeEvapFactor` in every month. Open water lags the pan through the
	 * seasons (a deep dam stores heat in autumn and evaporates relative to the
	 * pan more in winter), which one factor can't show.
	 */
	lakeEvapFactorMonthly?: Monthly | null;
	/**
	 * Where the dam evaporation factors came from (engine ≥ 1.49.0): free text,
	 * e.g. the lake-factor preset the Settings form filled them from
	 * (`LAKE_FACTOR_PRESETS`, ./evaporation/lakeFactorPresets.ts) with its
	 * citation and pan conversion. Provenance only: the model never reads it.
	 * Recorded with each run (the settings snapshot), so run comparison and the
	 * report show it. '' = none; optional so settings stored before it still
	 * type.
	 */
	lakeEvapFactorSource?: string;
	/**
	 * What the project's registered volumes (ProjectModel.allocations) do to a
	 * run (engine ≥ 1.18.0, issue #72, ./allocations/mode.ts, docs/model.md
	 * §2.12a): 'none' (the default) compares only; 'cap' keeps each unit's
	 * surface and groundwater use per water year within its registered
	 * volumes; 'fullAllocation' scales each unit's demand to them. Optional
	 * so settings stored before it still type; absent = 'none'.
	 */
	allocationMode?: AllocationMode;
	/**
	 * The band around a registered volume counted as "within" when modelled
	 * use is compared with it (RunSummary.allocations, the Allocations tab),
	 * a fraction in [0, 1) (engine ≥ 1.18.0, issue #72). Default 0.1 (±10 %),
	 * pending the hydrologist. Absent = the default.
	 */
	allocationTolerance?: number;
	/** WR90 A-pan evaporation, mm per water-year month (Oct–Sep). */
	apanMm: Monthly;
	/**
	 * What the model runs each unit's A-pan on (engine ≥ 1.117.0,
	 * ./evaporation/apanUnits.ts, docs/model.md §2.3b): 'catchment', the one
	 * A-pan row (`apanMm`, and a daily A-pan record), the default; or 'units',
	 * each land unit's own row from `apanUnits`. Absent or null = 'catchment'.
	 */
	apanBasis?: ApanBasis | null;
	/**
	 * A-pan per hydrological unit from a gridded A-pan (engine ≥ 1.117.0,
	 * ./evaporation/apanUnits.ts, docs/model.md §2.3b): each covered land
	 * unit's 12 monthly means, saved from Model settings → Demand's table.
	 * Read only under `apanBasis` 'units': then it is the run's A-pan source,
	 * each covered unit's crop demand, GR4J PE and dam evaporation read its
	 * own row, everything else the covered units' rows area-weighted, the
	 * daily A-pan series is not read, and `apanMm` (kept, so switching back
	 * restores it) is not read either. Absent or null = no rows stored.
	 */
	apanUnits?: ApanUnitsSettings | null;
	/**
	 * Rain → natural-flow model (./runoff): 'gr4j', the only one since engine
	 * 1.0.0 removed the legacy b023 recession model (issue #16). Not a choice
	 * any more but the run's record of its model: a stored run whose settings
	 * don't say 'gr4j' ran the legacy model (StoredRunoffModelId). Reading
	 * settings maps a stored 'legacy' to 'gr4j', with a warning.
	 */
	runoffModel: RunoffModelId;
	/** Parameters of the GR4J runoff model (used when runoffModel = 'gr4j'). */
	gr4j: Gr4jSettings;
	/**
	 * Pan coefficient per water-year month (Oct–Sep): potential evaporation =
	 * coefficient × A-pan. Drives the runoff model (GR4J), not irrigation
	 * demand. Default 0.7 every month. Stays editable
	 * per month; `PAN_COEFFICIENT_PRESETS` are starting points a form can fill
	 * the row with, not stored settings. A month outside
	 * `PAN_COEFFICIENT_TYPICAL_MIN`–`PAN_COEFFICIENT_TYPICAL_MAX` is a run
	 * warning, not a validation error (the API keeps the wider 0–2).
	 */
	panCoefficient: Monthly;
	/**
	 * Where the pan-coefficient row came from (engine ≥ 0.31.1, issue #39):
	 * free text, e.g. the FAO-56 Table 5 cells and the humidity and wind
	 * behind them, which the Settings helper fills in. Provenance only: the
	 * model never reads it, and editing it is not a forcing change. '' = none.
	 */
	panCoefficientSource: string;
	/**
	 * Where GR4J's potential evaporation comes from (engine ≥ 0.31.0, issue
	 * #39). `{ kind: 'pan' }` (the default, and what every earlier run did):
	 * PE = `panCoefficient` × `apanMm`. `{ kind: 'monthly' }`: PE is `mm` per
	 * water-year month directly (e.g. a station FAO-56 ET₀), with `source`
	 * saying where it came from; `panCoefficient` is then unused. Either way
	 * irrigation demand and dam evaporation read `apanMm` only, so a
	 * `monthly` PE changes the runoff model and nothing else.
	 */
	pe: PeInput;
	/**
	 * Areal rainfall correction (engine ≥ 1.13.0, docs/model.md §2.4g): the
	 * rain GR4J runs on (catchment rain, else corrected CHIRPS, else
	 * forecast) × a factor per water-year month, turning a point or gridded
	 * series into the catchment's areal rain (orographic rain a valley gauge
	 * or a 0.05° product misses). Runoff only: irrigation demand's effective
	 * rain and rain on the dams keep the uncorrected rain. A fixed input with
	 * its provenance, never a calibrated parameter. Optional so settings
	 * stored before it still type; absent or null = no correction (× 1).
	 */
	arealRain?: ArealRain | null;
	/**
	 * How each land unit's own rain is made (docs/model.md §2.4h, issue
	 * #482): GR4J runs once per land unit on its own rain
	 * (UnitRainSeriesKey). Since engine 1.109.0 (issue #658) that is the
	 * only flow generation method: absent, null and the retired `{ mode:
	 * 'catchment' }` (Fragmentation: one GR4J run on the catchment rain,
	 * split to the units) run Per unit too (resolveUnitRain).
	 */
	unitRain?: UnitRainSettings | null;
	/**
	 * Which rainfall station forces the catchment and each land unit, and
	 * which station corrects each unit's CHIRPS (issue #553, engine ≥ 1.91.0,
	 * docs/model.md §2.4i). Absent or null, and for every unit without an
	 * assignment: the rain as before (§2.4, §2.4h), bit for bit.
	 */
	rainStations?: RainStationSettings | null;
	/**
	 * Bias correction of CHIRPS rain where it fills in for blank catchment rain
	 * (engine ≥ 0.7.0, ./rain.ts, docs/engine-audit.md B1). Default 'monthly'.
	 */
	chirpsBiasCorrection: ChirpsBiasMode;
	/**
	 * Which part of the record the CHIRPS factors are fitted on, and so which
	 * factors fill a gap (engine ≥ 0.29.0, ./rain.ts, issue #40). Default 'all'.
	 */
	chirpsFitPeriod: ChirpsFitPeriod;
	/**
	 * Opt-in quantile mapping of the CHIRPS gap fill (engine ≥ 1.53.0, CR-23,
	 * ./rain.ts, docs/model.md §2.4b *Quantile map*): after the monthly
	 * factor, map CHIRPS' wet days onto the catchment rain's over the fit
	 * period, month by month, keeping every calendar month's corrected total.
	 * Only with `chirpsBiasCorrection: 'monthly'`. Absent or null = the
	 * monthly factor alone, as every run before 1.53.0.
	 */
	chirpsQuantileMap?: ChirpsQuantileMap | null;
	/**
	 * The product that fills the catchment rain's blank days (engine ≥
	 * 1.101.0, issue #604 R4-B, ./gapRain.ts, docs/model.md §2.4b
	 * *Gap-filling product*): CHIRPS, ERA5-Land or both, and IMERG Late for
	 * the recent days. Absent or null = CHIRPS alone, as every run before it.
	 */
	gapRain?: GapRainSettings | null;
	/**
	 * Periods whose catchment rain comes from another series × monthly factors
	 * (engine ≥ 0.30.0, ./rain.ts, issue #40 (b)). Default none.
	 */
	rainSource: RainSourcePeriod[];
	/**
	 * Flagged zero runs in the catchment rain, and other periods the
	 * hydrologist marks, treated as missing (engine ≥ 0.15.0, ./rain.ts, CR-20).
	 */
	zeroRainRuns: ZeroRainSettings;
	calibration: CalibrationParams;
	/** Pragmatic EWR at the outflow gauge, m³/day per water-year month. */
	ewrPragmaticM3PerDay: Monthly;
	/**
	 * Where the daily EWR at the outlet comes from (engine ≥ 1.77.0, issue
	 * #455, ./reserve/dailySource.ts, docs/model.md §2.9f): the pragmatic EWR
	 * above, the DRM TAB file's monthly total flows, or the DRM percentile
	 * tables read at the day's natural flow, each table scaled to the model by
	 * MAR or area. Everything downstream (fragmentation, shortfalls, charge,
	 * curtailment, the compliance grid) follows it. Optional so settings
	 * stored before it still type; absent or null = the pragmatic EWR.
	 */
	ewrDailySource?: EwrDailySource | null;
	/**
	 * The Reserve's assurance rules per EWR site (engine ≥ 0.21.0, hydrologist
	 * Q6; ./reserve/rules.ts): at most one table per site (the outlet, or a
	 * gauge). Each run then judges monthly compliance against them
	 * (summary.ewrAssurance, docs/model.md §2.9c). Empty (the default) = none;
	 * the daily pragmatic EWR above drives the shortfall charge and
	 * curtailment unless `ewrChargeSource` is 'ruleTable'.
	 */
	ewrRules: EwrRuleTable[];
	/**
	 * What the daily EWR charge, curtailment and the water account's EWR
	 * required vs met follow at an EWR site (engine ≥ 1.3.0, issue #64,
	 * ./reserve/rules.ts EWR_CHARGE_SOURCES): 'pragmatic' (the default) or
	 * 'ruleTable' (the site's Reserve rule table, where it has one). Pending
	 * the hydrologist. Optional so settings stored before it still type;
	 * absent = 'pragmatic'.
	 */
	ewrChargeSource?: EwrChargeSource;
	/**
	 * What a month's flow is judged by against a low-flow requirement (engine
	 * ≥ 1.3.0, issue #64, ./reserve/rules.ts LOW_FLOW_MEASURES): 'total' (the
	 * default, the month's volume) or 'baseflow' (its base flow, from the
	 * Lyne–Hollick filter). Pending the hydrologist. Absent = 'total'.
	 */
	lowFlowMeasure?: LowFlowMeasure;
	/** Optional simulation window (ISO dates); defaults to the full series. */
	simulationStart: string | null;
	simulationEnd: string | null;
	/**
	 * The first day (ISO) the nodes' demand factors (NetworkNode.demandFactor,
	 * the demand.scale scenario op) apply (engine ≥ 0.44.0, issue #53 R5):
	 * before it every factor is 1. null / absent = every day of the run. Set
	 * only by the seasonal outlook (./outlook), so a demand level changes the
	 * season after the decision date and not the history that sets the state
	 * the season starts from. Not a project setting: no form or save carries it.
	 */
	demandFactorFrom?: string | null;
	/**
	 * Set farm dam storage at the start of one day (engine ≥ 0.46.0, issue
	 * #53 R6, docs/model.md §2.15a): on `date` each listed farm dam starts
	 * the day holding `storageM3[nodeId]` (clamped to 0 … its capacity)
	 * instead of what the day before left, and the run publishes the step as
	 * `dam_storage_set` (m³, + added / − taken) so every balance still
	 * closes. Everything else carries on (soil water, GR4J's stores, stream
	 * depletion, the supply switch). null / absent = none. Set only by the
	 * review triggers' members (./outlook/triggers.ts); not a project
	 * setting: no form or save carries it.
	 */
	damStorageReset?: { date: string; storageM3: Record<string, number> } | null;
	/**
	 * The drought restriction rule (engine ≥ 1.54.0, WP-3.8, docs/model.md
	 * §2.7i): on each review date the level is chosen from the total farm dam
	 * storage at the start of the day (as a share of the total capacity, the
	 * review triggers' basis) and cuts each part of every unit's demand by its
	 * level's share until the next review or lift date. A domestic or
	 * municipal object is never cut below its basic-needs floor (§2.7f). A
	 * model rule, distinct from the published restriction notice (WP-2.3).
	 * null / absent = off, every run as before it.
	 */
	droughtRestriction?: DroughtRestrictionRule | null;
	/**
	 * Reporting window (ISO dates, inclusive) for the curtailment report, the
	 * b023 [Shortfalls] "Set reporting period" cells. null = the run's start /
	 * end. Clipped to the simulation period.
	 */
	reportStart: string | null;
	reportEnd: string | null;
	/**
	 * Optional calibration window (ISO dates, inclusive): calibration statistics
	 * only score days inside it. null = the whole overlap of simulated and
	 * observed flow. The workbook's [Flow Calibration Cfg] zCalibration_Date1/DateN.
	 */
	calibrationStart: string | null;
	calibrationEnd: string | null;
	/**
	 * Flow record to calibrate against ([Flow data] rUseFlow: Flow A/B/C).
	 * null = observed gauge flow if present, else the logger.
	 */
	calibrationFlowKind: CalibrationFlowKind | null;
	/**
	 * The headline calibration location (engine 1.110.0, issue #659,
	 * ./calibrate/locations.ts headlineLocation, docs/model.md §2.10k): a
	 * ticked gauge of `calibrationZones` whose statistics are
	 * summary.calibration and that the uncertainty ensemble and automated
	 * calibration act on; null = auto (the outlet when `calibrateAtOutlet`,
	 * else the ticked gauge with the largest area above it). Before 1.110.0 it
	 * was where calibration scored (engine ≥ 1.41.0: null = the outlet, else
	 * an inner gauge); such settings are read through
	 * normalizeCalibrationLocations, which keeps that gauge as the headline.
	 */
	calibrationSiteNodeId: string | null;
	/**
	 * Calibration locations at the gauges inside the network (engine 1.106.0,
	 * issue #555; equals of the outlet's since 1.110.0, issue #659,
	 * ./calibrate/zones.ts, ./calibrate/locations.ts, docs/model.md §2.10n):
	 * one row per gauge, each with Calibrate here and its own window,
	 * exclusions, record, quality flags, GR4J X1–X4 and fit record. A ticked
	 * row's group (its own zone, borrowed and rest units) runs on its
	 * parameters. Absent, [] or no ticked row = no gauge location.
	 */
	calibrationZones?: CalibrationZone[] | null;
	/**
	 * Calibrate here at the outlet (engine 1.110.0, issue #659): the outlet's
	 * location is the top-level calibration settings (window, flow kind,
	 * exclusions, quality flags, `gr4j`, `fitRecord`), ticked by this. Absent
	 * = settings from before 1.110.0, read through
	 * normalizeCalibrationLocations. Never defaulted (defaultProjectSettings
	 * leaves it out); the backend writes it on a new project.
	 */
	calibrateAtOutlet?: boolean;
	/**
	 * What land units with no ticked location downstream take (engine
	 * 1.110.0, ./calibrate/locations.ts): 'nearest' the nearest ticked
	 * location upstream on their river, 'headline' the headline's, 'default'
	 * settings.gr4j. Absent = 'headline' (every engine before); never
	 * defaulted, a new project is written 'nearest' by the backend.
	 */
	calibrationRest?: CalibrationRest;
	/**
	 * Parameters from (engine 1.110.0, issue #659 option 2): land unit node id
	 * → the location whose parameters it runs on, a gauge's node id or the
	 * outlet's, even when it isn't upstream of it. Absent = its own zone.
	 */
	unitParamsFrom?: Record<string, string> | null;
	/**
	 * Periods left out of every calibration score (automatic calibration and
	 * the run's calibration statistics): whole water years or date ranges,
	 * each with a reason (./calibrate/provenance.ts). Default none.
	 */
	calibrationExclusions: CalibrationExclusion[];
	/**
	 * Periods of one flow record treated as missing (engine ≥ 1.102.0, issue
	 * #611, ./recordPeriods.ts, docs/model.md §2.10h): series id → periods,
	 * each with a reason, as calibrationExclusions' entries. Where the run
	 * reads that record it has no reading on those days, so every score, the
	 * fit and the plausibility checks skip them and its gap fill may fill
	 * them; the other records keep theirs. Absent or {} = none.
	 */
	flowMissing?: FlowMissingSettings | null;
	/**
	 * The data-check items the user kept as recorded (engine ≥ 1.102.0, issue
	 * #611): item ids `<check>:<seriesId>:<start>:<end>`. No run effect, but a
	 * kept outlier or flat stretch of a flow record isn't `suspect` there
	 * (./calibrate/dayFlags.ts). Absent = none.
	 */
	checksKept?: string[] | null;
	/**
	 * The run warnings and problems from elsewhere the user kept (accepted) on the Warnings page, each with an
	 * optional note (issue #611, ./checkItems.ts WarningKept). No run effect. Absent = none.
	 */
	warningsKept?: WarningKept[] | null;
	/**
	 * Gap filling of the observed flow records (engine ≥ 1.23.0, issue #66,
	 * ./flowGapFill.ts, docs/model.md §2.10i): a spec per record, null = not
	 * filled (the default). Filled values never change the stored series;
	 * whether filled days are scored is qualityFlags.infilled.
	 */
	flowGapFill: FlowGapFillSettings;
	/**
	 * Per-day quality flags (engine ≥ 1.22.0, calibration research CR-18/19,
	 * ./calibrate/dayFlags.ts): each record's gauged range, and how automatic
	 * calibration's objective treats extrapolated, suspect and infilled days.
	 * The run's own calibration statistics score every observed day; the one
	 * exception (engine ≥ 1.23.0) is `infilled`, which also decides whether
	 * days settings.flowGapFill filled count in the run's statistics.
	 */
	qualityFlags: QualityFlagSettings;
	/**
	 * Automated calibration's pre-declared rules (engine ≥ 1.25.0, issue #153,
	 * ./calibrate/rulesSettings.ts): the exclusions, forcing, fits and the
	 * selection that pick a fit with no one choosing after the scores. Never
	 * changes model results; a fit record made under them keeps a copy.
	 */
	calibrationRules: CalibrationRules;
	/**
	 * The uncertainty rule an evidence report's cited ensemble must follow
	 * (issue #71, docs/design/evidence-report.md ER3, ./uncertainty/options.ts
	 * DeclaredUncertaintyRule). Never changes model results. Absent or null =
	 * not declared.
	 */
	evidenceUncertaintyRule?: DeclaredUncertaintyRule | null;
	/**
	 * The automatic fit whose parameters "Apply to form" wrote, with its
	 * validation (./calibrate/provenance.ts). null = none: the parameters were
	 * set by hand or imported. Never changes model results.
	 */
	fitRecord: FitRecord | null;
	/**
	 * Where GR4J's parameters were started from the regional prior (engine
	 * 1.106.0, issue #622, ./calibrate/prior.ts PriorStartRecord, docs/model.md
	 * §2.10m): one record per target (the catchment or the site's own zone,
	 * and each calibration zone), written by the server's "Start from the
	 * prior" (POST /projects/:id/gr4j-prior/start), never by a settings save.
	 * Never changes model results: it says where the parameters came from.
	 * Absent or [] = never started from the prior.
	 */
	gr4jPrior?: PriorStartRecord[] | null;
	/**
	 * Limits of the input data-quality checks (./quality.ts). The gauge-vs-logger,
	 * outlier and flat-line limits only change what is flagged; the zero-run and
	 * low-vs-CHIRPS limits (engine ≥ 1.20.0) change results too, because a run
	 * treats flagged zero runs as missing (§2.4c) and leaves flagged years out
	 * of the CHIRPS fit (§2.4b).
	 */
	dataQuality: DataQualitySettings;
	/**
	 * Optional WR2012 check (./reference/wr2012.ts): the quaternary's
	 * naturalised flow, entered by the user, compared with simulated natural
	 * flow in every run. reference null = no check.
	 */
	wr2012: Wr2012Settings;
}

/** How a zero-rain run is judged long enough to flag (engine ≥ 1.20.0, docs/model.md §2.10a). */
export const ZERO_RUN_RULES = ['wetDays', 'usualRain'] as const;
/**
 * 'wetDays' (the default): zeroRunMinWetDays of the run in the series' six
 * wettest calendar months. 'usualRain': the rain the series' monthly means
 * would put on the run's days is at least zeroRunUsualShare of its usual
 * annual rain, and the run lasts zeroRunMinDays or more.
 */
export type ZeroRunRule = (typeof ZERO_RUN_RULES)[number];
/** What each water year's catchment / CHIRPS ratio is compared with (engine ≥ 1.20.0). */
export const LOW_VS_CHIRPS_BASELINES = ['record', 'moving'] as const;
/** 'record' (the default): the median over the whole record. 'moving': the median of the judged years within ±5 water years. */
export type LowVsChirpsBaseline = (typeof LOW_VS_CHIRPS_BASELINES)[number];
/** The CHIRPS rain a water year needs before it is judged (engine ≥ 1.20.0). */
export const LOW_VS_CHIRPS_MINIMUMS = ['fixed', 'scaled'] as const;
/** 'fixed' (the default): 50 mm. 'scaled': the larger of 50 mm and 25 % of the median annual CHIRPS. */
export type LowVsChirpsMinimum = (typeof LOW_VS_CHIRPS_MINIMUMS)[number];

/**
 * Limits of the input data-quality checks (./quality.ts, docs/model.md
 * §2.10a). Gauge-vs-logger agreement (observedAgreement): a water year is
 * flagged when gauge / logger volume on shared days falls outside
 * agreementMinRatio … agreementMaxRatio, on at least agreementMinDays shared
 * days. The rest (engine ≥ 1.20.0, issue #66) were engine constants before;
 * their defaults are those constants, so a project that never sets them runs
 * as before. Sample-size floors (100 positive values for the outlier rule, 56
 * days a month for a climatology, 180 shared days for a low-vs-CHIRPS year)
 * stay constants.
 */
export interface DataQualitySettings {
	/** 0 < min ≤ 1. Default 2/3. */
	agreementMinRatio: number;
	/** ≥ 1. Default 1.5. */
	agreementMaxRatio: number;
	/** Whole days, 1–366. Default 90. */
	agreementMinDays: number;
	/** Outliers: rain and daily A-pan values above this × the 99th percentile of the positive values. Above 1, at most 1000. Default 5. */
	outlierFactorRain: number;
	/** The same for flow. Above 1, at most 1000. Default 10. */
	outlierFactorFlow: number;
	/** Flat-lines: days of one non-zero rain value. Whole days, 2–366. Default 5. */
	flatlineRainDays: number;
	/** Days of one non-zero daily A-pan value. Whole days, 2–366. Default 7. */
	flatlineEvapDays: number;
	/** Flow flat-lines: the floor of the resolution-aware limit. Whole days, 2–366. Default 14. */
	flatlineFlowMinDays: number;
	/** … and its cap (the limit for zero flow). Whole days, flatlineFlowMinDays–366. Default 90. */
	flatlineFlowMaxDays: number;
	/** How a zero-rain run is judged. Default 'wetDays'. */
	zeroRunRule: ZeroRunRule;
	/** 'wetDays': days of the run in the wet half of the year. Whole days, 1–366. Default 60. */
	zeroRunMinWetDays: number;
	/** 'usualRain': the share of the usual annual rain the run's days would bring. 0 < share ≤ 1. Default 0.25. */
	zeroRunUsualShare: number;
	/** 'usualRain': the run's shortest length. Whole days, 1–366. Default 60. */
	zeroRunMinDays: number;
	/**
	 * Check each zero run against CHIRPS: a run over which CHIRPS read under
	 * half its usual rain may be a real dry spell and is not flagged. Default
	 * false (every run the rule picks is flagged).
	 */
	zeroRunChirpsCheck: boolean;
	/** Low vs CHIRPS: a year below this × the usual catchment / CHIRPS ratio is flagged. 0 < ratio < 1. Default 0.5. */
	lowVsChirpsRatio: number;
	/** What the usual ratio is. Default 'record'. */
	lowVsChirpsBaseline: LowVsChirpsBaseline;
	/** The CHIRPS rain a year needs to be judged. Default 'fixed' (50 mm). */
	lowVsChirpsMinimum: LowVsChirpsMinimum;
}

/**
 * The data-quality limits that change which catchment-rain days a run
 * treats as suspect, and so change results: the zero-run and low-vs-CHIRPS
 * limits. A fit records them (FitRecord.forcing.rainChecks) because they
 * change the rain it ran on.
 */
export const RAIN_CHECK_KEYS = [
	'zeroRunRule',
	'zeroRunMinWetDays',
	'zeroRunUsualShare',
	'zeroRunMinDays',
	'zeroRunChirpsCheck',
	'lowVsChirpsRatio',
	'lowVsChirpsBaseline',
	'lowVsChirpsMinimum'
] as const satisfies readonly (keyof DataQualitySettings)[];
export type RainCheckLimits = Pick<DataQualitySettings, (typeof RAIN_CHECK_KEYS)[number]>;

/** The rain-check limits of a data-quality setting, in RAIN_CHECK_KEYS order. */
export function rainCheckLimits(dq: DataQualitySettings): RainCheckLimits {
	return Object.fromEntries(RAIN_CHECK_KEYS.map((k) => [k, dq[k]])) as unknown as RainCheckLimits;
}

/** The data-quality defaults (the engine constants they replaced). */
export function defaultDataQualitySettings(): DataQualitySettings {
	return {
		agreementMinRatio: 2 / 3,
		agreementMaxRatio: 1.5,
		agreementMinDays: 90,
		outlierFactorRain: 5,
		outlierFactorFlow: 10,
		flatlineRainDays: 5,
		flatlineEvapDays: 7,
		flatlineFlowMinDays: 14,
		flatlineFlowMaxDays: 90,
		zeroRunRule: 'wetDays',
		zeroRunMinWetDays: 60,
		zeroRunUsualShare: 0.25,
		zeroRunMinDays: 60,
		zeroRunChirpsCheck: false,
		lowVsChirpsRatio: 0.5,
		lowVsChirpsBaseline: 'record',
		lowVsChirpsMinimum: 'fixed'
	};
}

/** Series that calibration statistics can compare simulated outflow with. */
export const CALIBRATION_FLOW_KINDS = ['flow_observed_m3s', 'flow_logger_m3s'] as const;
export type CalibrationFlowKind = (typeof CALIBRATION_FLOW_KINDS)[number];

/**
 * The key of an observed record attached to a gauge node inside the network
 * (engine ≥ 1.4.0, docs/model.md §2.10d): `<kind>@<node id>` in
 * ModelInput.series, beside the outlet's records (plain kinds). The backend
 * builds it from time_series.site_node_id (084_gauge_records.sql). The
 * plausibility checks read it, and (engine ≥ 1.41.0) calibration when
 * settings.calibrationSiteNodeId names that gauge; the run's calibration
 * statistics, the EWR agreement and every other check stay on the outlet's
 * records.
 */
export type GaugeSeriesKey = `${CalibrationFlowKind}@${string}`;
/** The EWR agreement at one gauge EWR site with its own record (RunSummary.catchment.ewrAgreementSites). */
export interface EwrAgreementSite {
	nodeId: string;
	name: string;
	/** The gauge's record tested (gaugeCheckKind, engine ≥ 1.90.0, engine-audit.md G2): the kind the run's calibration statistics score (the calibration site's when it scores one; the kind asked for in Settings when nothing is scored) when the gauge has it, else its gauge record, else its logger. Before 1.90.0 the kind asked for in Settings when the gauge had it, else its first record. */
	flowKind: CalibrationFlowKind;
	agreement: EwrAgreement;
}

export const gaugeSeriesKey = (kind: CalibrationFlowKind, nodeId: string): GaugeSeriesKey => `${kind}@${nodeId}`;
/** The kind and node of a gauge record's key; null for any other key. */
export function parseGaugeSeriesKey(key: string): { kind: CalibrationFlowKind; nodeId: string } | null {
	const at = key.indexOf('@');
	if (at < 0) return null;
	const kind = key.slice(0, at);
	const nodeId = key.slice(at + 1);
	return (CALIBRATION_FLOW_KINDS as readonly string[]).includes(kind) && nodeId ? { kind: kind as CalibrationFlowKind, nodeId } : null;
}

/**
 * The ModelInput.series key of a calibration record at a site (engine ≥
 * 1.41.0): the plain kind at the outlet (null), else the gauge's key.
 */
export const calibrationSeriesKey = (kind: CalibrationFlowKind, siteNodeId: string | null | undefined): CalibrationFlowKind | GaugeSeriesKey =>
	siteNodeId ? gaugeSeriesKey(kind, siteNodeId) : kind;

/**
 * The rain kinds a land unit can hold its own record of (issue #482): its
 * own gauge and its own CHIRPS, keyed `<kind>@<nodeId>` in ModelInput.series
 * like a gauge's flow records. The backend builds them from
 * time_series.site_node_id.
 */
export const UNIT_RAIN_KINDS = ['rain_catchment_mm', 'rain_chirps_mm'] as const;
export type UnitRainKind = (typeof UNIT_RAIN_KINDS)[number];
export type UnitRainSeriesKey = `${UnitRainKind}@${string}`;

export const unitRainSeriesKey = (kind: UnitRainKind, nodeId: string): UnitRainSeriesKey => `${kind}@${nodeId}`;
/** The kind and node of a unit rain record's key; null for any other key. */
export function parseUnitRainSeriesKey(key: string): { kind: UnitRainKind; nodeId: string } | null {
	const at = key.indexOf('@');
	if (at < 0) return null;
	const kind = key.slice(0, at);
	const nodeId = key.slice(at + 1);
	return (UNIT_RAIN_KINDS as readonly string[]).includes(kind) && nodeId ? { kind: kind as UnitRainKind, nodeId } : null;
}

/**
 * A land unit's own forecast rain (engine ≥ 1.78.0, docs/model.md §2.4h):
 * the rain the unit's chain reads before it falls back to the catchment's
 * rain. Engine-only: the seasonal outlook writes it for each member's season
 * from the base run's `rain_unit` on the analogue days, so a unit runs its
 * season on its own forcing (its rule and factors as the base run had them).
 * The API never stores one.
 */
export type UnitForecastSeriesKey = `rain_forecast_mm@${string}`;
export const unitForecastSeriesKey = (nodeId: string): UnitForecastSeriesKey => `rain_forecast_mm@${nodeId}`;

/**
 * The calibration records a site has, in CALIBRATION_FLOW_KINDS order (null =
 * the outlet's). `series` is keyed as ModelInput.series; only whether a key
 * holds something is read, so a client can pass a map of the keys it knows.
 */
export function calibrationRecordsAt(series: Readonly<Record<string, unknown>> | undefined, siteNodeId: string | null | undefined): CalibrationFlowKind[] {
	return CALIBRATION_FLOW_KINDS.filter((k) => !!series?.[calibrationSeriesKey(k, siteNodeId)]);
}

/**
 * The label of a run's observed-flow series by the record it holds: the
 * calibration record (`observed_flow`) and, when the project has both, the
 * other one (`observed_flow_other`, engine ≥ 0.39.0). A caller can tell the
 * gauge from the logger by it (the stored series ref carries the label).
 */
export const OBSERVED_SERIES_LABEL: Record<CalibrationFlowKind, string> = {
	flow_observed_m3s: 'Observed flow',
	flow_logger_m3s: 'Observed flow (logger)'
};

/**
 * The run series key of a checks-only gauge's record (engine ≥ 1.90.0, issue
 * #554, docs/model.md §2.10k): every gauge inside the network with a flow
 * record of its own, other than the calibration site, has that record stored
 * under this key at its node, beside the node's `outflow`, so its hydrograph
 * can be drawn without making it the calibration site. The record is the one
 * the plausibility checks and the EWR test read there (gaugeCheckKind),
 * m³/day, NaN on a day without a reading. The calibration site's record stays its node's `observed_flow`.
 */
export const CHECK_GAUGE_FLOW_KEY = 'observed_flow_check';
/**
 * Which of a gauge's records (inside the network) its checks read
 * (engine-audit.md G2): `calibrationKind`, the kind the run's calibration
 * statistics score (the outlet's as resolved, or the calibration site's
 * when the run scores one; the kind asked for in Settings when nothing is
 * scored), when the gauge has it, else the first it has in
 * CALIBRATION_FLOW_KINDS order (the gauge record, then the logger). One rule
 * for the three readers at a gauge: the plausibility checks, the EWR test
 * against observed flow (ewrAgreementSites) and the checks-only series
 * (`CHECK_GAUGE_FLOW_KEY`) with its fit, so they judge the same record. null
 * when the gauge has none.
 */
export function gaugeCheckKind(calibrationKind: CalibrationFlowKind | null | undefined, kinds: readonly CalibrationFlowKind[]): CalibrationFlowKind | null {
	return calibrationKind && kinds.includes(calibrationKind) ? calibrationKind : (CALIBRATION_FLOW_KINDS.find((k) => kinds.includes(k)) ?? null);
}

/** The stored label of a checks-only gauge's record: "Observed flow (checks only)", "Observed flow (logger) (checks only)". */
export const checkGaugeFlowLabel = (kind: CalibrationFlowKind): string => `${OBSERVED_SERIES_LABEL[kind]} (checks only)`;

const zeros: Monthly = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/** The defaults of settings.februaryDays and settings.lakeEvapFactor, on their own so a reader of those two needn't load every default. */
export const DEFAULT_FEBRUARY_DAYS = 28.25;
export const DEFAULT_LAKE_EVAP_FACTOR = 0.75;

/** Neutral starting values for a new project; each is set per project. */
export function defaultProjectSettings(): ProjectSettings {
	return {
		februaryDays: DEFAULT_FEBRUARY_DAYS,
		effectiveRainFraction: 0.65,
		effectiveRainFractionMonthly: null,
		effectiveRainStoreMm: 25,
		lakeEvapFactor: DEFAULT_LAKE_EVAP_FACTOR,
		assuranceAnnualThreshold: 0.9,
		allocationMode: 'none',
		allocationTolerance: 0.1,
		lakeEvapFactorMonthly: null,
		lakeEvapFactorSource: '',
		apanMm: zeros,
		runoffModel: 'gr4j',
		gr4j: { x1: 350, x2: 0, x3: 90, x4: 1.7, warmupDays: 365 },
		panCoefficient: [0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7],
		panCoefficientSource: '',
		pe: { kind: 'pan' },
		arealRain: null,
		chirpsBiasCorrection: 'monthly',
		chirpsFitPeriod: 'all',
		chirpsQuantileMap: null,
		gapRain: null,
		rainSource: [],
		zeroRainRuns: defaultZeroRainSettings(),
		calibration: { rainThresholdMm: 2, catchmentAreaKm2: null },
		ewrPragmaticM3PerDay: zeros,
		ewrRules: [],
		ewrChargeSource: 'pragmatic',
		lowFlowMeasure: 'total',
		// The pragmatic EWR is the daily outlet EWR (engine ≥ 1.77.0, ./reserve/dailySource.ts).
		ewrDailySource: null,
		simulationStart: null,
		simulationEnd: null,
		reportStart: null,
		reportEnd: null,
		calibrationStart: null,
		calibrationEnd: null,
		calibrationFlowKind: null,
		calibrationSiteNodeId: null,
		calibrationExclusions: [],
		// Off: no record is filled (./flowGapFill.ts defaultFlowGapFill).
		flowGapFill: { flow_observed_m3s: null, flow_logger_m3s: null },
		qualityFlags: { ratings: {}, aboveRating: 'censor', belowRating: 'exclude', suspect: 'exclude', infilled: 'exclude', zeroFlowMonths: [] },
		calibrationRules: defaultCalibrationRules(),
		fitRecord: null,
		dataQuality: defaultDataQualitySettings(),
		wr2012: defaultWr2012Settings()
	};
}

/**
 * FAO-56's usual range for a Class A pan (Allen et al. 1998, Table 5). Not a
 * hard bound — the API keeps the wider 0–2 (stored projects must still load
 * and save) — only a plausibility check: `panCoefficientOutOfRange` names the
 * months a run and Settings warn about.
 */
export const PAN_COEFFICIENT_TYPICAL_MIN = 0.6;
export const PAN_COEFFICIENT_TYPICAL_MAX = 0.85;

/** Water-year month indices (0 = Oct … 11 = Sep) whose coefficient falls outside the FAO-56 typical range. */
export function panCoefficientOutOfRange(values: readonly number[]): number[] {
	const out: number[] = [];
	for (let i = 0; i < values.length; i++) {
		const v = values[i]!;
		if (v < PAN_COEFFICIENT_TYPICAL_MIN || v > PAN_COEFFICIENT_TYPICAL_MAX) out.push(i);
	}
	return out;
}

/** GR4J's potential-evaporation input (`ProjectSettings.pe`, issue #39). */
export type PeInput = { kind: 'pan' } | { kind: 'monthly'; mm: Monthly; source: string };

export const PE_KINDS = ['pan', 'monthly'] as const;
export type PeKind = (typeof PE_KINDS)[number];

/** Longest `source` note a `monthly` PE input keeps (the API's limit too). */
export const PE_SOURCE_MAX = 600;

/**
 * GR4J's potential evaporation per water-year month (mm): pan coefficient ×
 * A-pan under `kind: 'pan'` (or no `pe`, a project saved before it), else the
 * `monthly` row. Irrigation demand and dam evaporation never read this.
 */
export function gr4jPeMonthlyMm(s: {
	apanMm: readonly number[];
	panCoefficient: readonly number[];
	pe?: PeInput | null;
}): number[] {
	const pe = s.pe;
	if (pe?.kind === 'monthly') return Array.from({ length: 12 }, (_, m) => pe.mm[m] ?? 0);
	return Array.from({ length: 12 }, (_, m) => (s.panCoefficient[m] ?? 0) * (s.apanMm[m] ?? 0));
}

/**
 * A stored `pe` as the engine runs it: absent (a project saved before engine
 * 0.31.0) is `{ kind: 'pan' }`, what those runs did; anything unreadable
 * warns and falls back to it too. A `monthly` row's non-finite or negative
 * months count as 0, with a warning.
 */
export function resolvePe(raw: unknown, warnings: string[]): PeInput {
	if (raw == null) return { kind: 'pan' };
	const r = raw as { kind?: unknown; mm?: unknown; source?: unknown };
	if (r.kind === 'pan') return { kind: 'pan' };
	if (r.kind !== 'monthly' || !Array.isArray(r.mm)) {
		warnings.push(`unknown potential-evaporation input ${JSON.stringify(raw).slice(0, 80)}; using pan coefficient × A-pan`);
		return { kind: 'pan' };
	}
	if (r.mm.length !== 12) warnings.push(`monthly PE should have 12 values, has ${r.mm.length}; missing months are 0`);
	const bad: number[] = [];
	const mm = Array.from({ length: 12 }, (_, i) => {
		const x = Number(r.mm && (r.mm as unknown[])[i]);
		if (i < (r.mm as unknown[]).length && !(Number.isFinite(x) && x >= 0)) bad.push(i);
		return Number.isFinite(x) && x >= 0 ? x : 0;
	}) as unknown as Monthly;
	if (bad.length) warnings.push(`monthly PE is not a number ≥ 0 in month(s) ${bad.map((i) => i + 1).join(', ')} of the water year; using 0`);
	return { kind: 'monthly', mm, source: typeof r.source === 'string' ? r.source.slice(0, PE_SOURCE_MAX) : '' };
}

/**
 * How an areal rainfall factor was derived (engine ≥ 1.13.0, docs/model.md
 * §2.4g). 'map': an independent mean annual precipitation for the catchment
 * (a WR2012 quaternary MAP, an isohyetal or gridded MAP averaged over the
 * catchment) ÷ the forcing's own mean annual rain, the preferred basis.
 * 'stations': ratios against rain gauges in or near the catchment. 'fitted':
 * chosen by fitting to the flow record, which makes the rain level a
 * calibrated multiplier (it trades off against X1 and PE); allowed, but a run
 * says so.
 */
export const AREAL_RAIN_METHODS = ['map', 'stations', 'fitted'] as const;
export type ArealRainMethod = (typeof AREAL_RAIN_METHODS)[number];

/** `settings.arealRain` (engine ≥ 1.13.0): the rain GR4J runs on × `factors` (water-year months, Oct–Sep). */
export interface ArealRain {
	factors: Monthly;
	method: ArealRainMethod;
	/** Where the factors come from (the MAP and its reference, the period compared); required, at most PE_SOURCE_MAX characters. */
	source: string;
}

import type { UnitRainRecipe } from './runoff/unitRain';

/** The stored modes: `perUnit`, and `catchment`, Fragmentation's, retired in engine 1.109.0 (issue #658) and still read (it runs Per unit). */
export const UNIT_RAIN_MODES = ['catchment', 'perUnit'] as const;
export type UnitRainMode = (typeof UNIT_RAIN_MODES)[number];

/** `settings.unitRain` (docs/model.md §2.4h, issue #482). */
export interface UnitRainSettings {
	mode: UnitRainMode;
	/**
	 * The catchment rain gauge's own MAP, mm, and where it came from. With it,
	 * a unit with a MAP runs on the gauge's rain × unit MAP ÷ gauge MAP, and
	 * its own CHIRPS (scaled to its MAP) fills the days the gauge has none;
	 * without it, on its own CHIRPS throughout (docs/model.md §2.4h).
	 */
	gaugeMapMm?: number | null;
	gaugeMapSource?: string | null;
	/**
	 * The common period a unit's CHIRPS MAP factor compares its CHIRPS over
	 * (ISO dates, inclusive). Absent = DEFAULT_UNIT_MAP_PERIOD, CHPclim2's
	 * 1991–2020 climatology years.
	 */
	mapPeriod?: { start: string; end: string } | null;
	/**
	 * The reference rain gauge and unit (engine ≥ 1.80.0, issue #500, docs/model.md
	 * §2.4h *Reference gauge*): 12 monthly factors, gauge ÷ CHIRPS at the cell
	 * nearest the reference unit's centre, scale every unit's CHIRPS, then
	 * (engine ≥ 1.85.0) × the unit's k_unit, which rescales it to its own MAP.
	 * Absent or null = off.
	 */
	reference?: UnitRainReference | null;
	/**
	 * Each land unit whose driver rainfall is its own CHIRPS, chosen in
	 * Settings (engine ≥ 1.114.0, docs/model.md §2.4h *CHIRPS as a unit's
	 * driver*): land unit id → how the CHIRPS is corrected. `bias`: against
	 * the reference gauge (f × k_unit), falling back to raw levelled to the
	 * unit's MAP when there is no point record to correct it against; `raw`:
	 * never bias-corrected, only × k_unit. A unit with a rainfall station
	 * (settings.rainStations.units) runs on the station; a unit left out runs
	 * on rules 1–4 as before. Absent or null = none.
	 */
	chirpsUnits?: Record<string, UnitChirpsChoice> | null;
	/**
	 * Each land unit whose satellite rain isn't CHIRPS (engine ≥ 1.126.0, issue
	 * #1007, docs/model.md §2.4h *A unit's satellite rain*): land unit id →
	 * `imerg` (IMERG instead of CHIRPS), `chirpsThenImerg` (CHIRPS, its gaps
	 * from IMERG) or `imergThenChirps` (IMERG, its gaps from CHIRPS). The chosen
	 * rain takes the place of the unit's own CHIRPS (`rain_chirps_mm@<unit>`)
	 * for every reader: its level to the MAP, a CHIRPS driver, a station's
	 * pairing and patching. Absent or null = CHIRPS for every unit.
	 */
	satelliteUnits?: Record<string, UnitSatelliteRain> | null;
	/**
	 * Engine-only (never stored by the API): each unit's rule and factors to
	 * use instead of fitting them on the input's records. A seasonal outlook's
	 * re-run member sets it to the base input's, so a history cut at the
	 * decision date runs at the base run's levels (docs/model.md §2.4h).
	 */
	pinned?: UnitRainRecipe[] | null;
}

export const DEFAULT_UNIT_MAP_PERIOD = { start: '1991-01-01', end: '2020-12-31' } as const;

/** How a unit's CHIRPS driver is corrected (settings.unitRain.chirpsUnits, engine ≥ 1.114.0): against a point record, or raw. */
export const UNIT_CHIRPS_CORRECTIONS = ['bias', 'raw'] as const;
export type UnitChirpsCorrection = (typeof UNIT_CHIRPS_CORRECTIONS)[number];
/** One unit's CHIRPS driver (settings.unitRain.chirpsUnits[unit id]). */
export interface UnitChirpsChoice {
	correction: UnitChirpsCorrection;
}
/** Most units settings.unitRain.chirpsUnits may name (the rainfall stations' own limit). */
export const UNIT_CHIRPS_UNITS_MAX = 500;

/**
 * A land unit's satellite rain when it isn't CHIRPS (settings.unitRain.satelliteUnits, engine ≥ 1.126.0, issue #1007):
 * IMERG alone, CHIRPS with its gaps from IMERG, or IMERG with its gaps from CHIRPS. CHIRPS alone is stored as none.
 */
export const UNIT_SATELLITE_RAINS = ['imerg', 'chirpsThenImerg', 'imergThenChirps'] as const;
export type UnitSatelliteRain = (typeof UNIT_SATELLITE_RAINS)[number];
/** A unit's satellite rain in words, as Settings names it (CHIRPS: none chosen). */
export const UNIT_SATELLITE_LABEL: Record<UnitSatelliteRain | 'chirps', string> = {
	chirps: 'CHIRPS',
	imerg: 'IMERG',
	chirpsThenImerg: 'CHIRPS, gaps from IMERG',
	imergThenChirps: 'IMERG, gaps from CHIRPS'
};

/**
 * The run input's key for a land unit's IMERG (engine ≥ 1.126.0, issue #1007): IMERG Final on a day the copy holds
 * it, else IMERG Late, over the cells of the CHIRPS feed that writes the unit's CHIRPS, each cell its weight
 * (backend runs/unitImergInput.ts). Read from the shared cell cache, not a stored series, so only the run's input
 * snapshot keeps it. Only for a unit whose satellite rain reads IMERG.
 */
export type UnitImergSeriesKey = `rain_imerg_mm@${string}`;
export const unitImergSeriesKey = (nodeId: string): UnitImergSeriesKey => `rain_imerg_mm@${nodeId}`;

/**
 * `settings.rainStations` (issue #553, engine ≥ 1.91.0, docs/model.md §2.4i).
 * A station is a catchment rain series (`rain_catchment_mm`, no site) named
 * by its series id; its record is ModelInput.series[stationSeriesKey(id)]
 * and its MAP ModelInput.stations[id]. One rule for the catchment and for a
 * unit: on the station's days (a reading the station checks keep, outside
 * its unreliable periods) the area's rain is the station's × clamp(area MAP
 * ÷ station MAP); on the others it is the area's CHIRPS × the station
 * pairing's monthly factors, as is (no MAP ratio on top); after that the
 * next fallback of the area (a unit: the catchment forcing; the catchment:
 * the forecast).
 */
export interface RainStationSettings {
	/**
	 * Fragmentation's average catchment rainfall: the station × (catchment
	 * MAP ÷ station MAP), with the catchment CHIRPS (`rain_chirps_mm`)
	 * corrected against `correctAgainst` (default the same station) on its
	 * gaps. Null / absent = the catchment rain as before (§2.4).
	 */
	catchment?: RainStationAssignment | null;
	/**
	 * Under settings.unitRain `perUnit`: land unit node id → its station. A
	 * unit without one keeps the §2.4h chain. The unit's CHIRPS is
	 * `rain_chirps_mm@<unit>`.
	 */
	units?: Record<string, RainStationAssignment> | null;
	/**
	 * The catchment's MAP, mm, and its source, for `catchment`'s ratio. Absent
	 * or null = the area-weighted mean of the land units' MAPs (every land
	 * unit needs one, else the ratio is 1 and the run warns).
	 */
	catchmentMapMm?: number | null;
	catchmentMapSource?: string | null;
	/**
	 * Station id → where its CHIRPS is read for its pairing factors when it
	 * has no CHIRPS cell series of its own (stationChirpsSeriesKey): the land
	 * unit it stands in. Without either, a pairing on it is refused.
	 */
	sites?: Record<string, { unitId: string }> | null;
	/**
	 * Rain record id → inclusive [from, to] ISO date ranges the user marks
	 * unreliable: those days count as gaps (§2.4e's rain-source periods,
	 * generalised to every station). Since engine 1.102.0 (issue #611) any
	 * rain record's id, not only a station's: a unit's own gauge (after its
	 * checks, ./runoff/unitGaugeChecks.ts) and the alternative catchment
	 * gauge (./recordPeriods.ts) honour it too, wherever they are read. A
	 * station's are read only while it is assigned.
	 */
	unreliable?: Record<string, [string, string][]> | null;
	/**
	 * Engine-only (never stored by the API): pairing factors to use instead
	 * of fitting them, as UnitRainSettings.pinned (a seasonal outlook member,
	 * a resumed run). stationPairingKey(station id, area) → 12 monthly
	 * factors (engine ≥ 1.105.0, issue #612: a pairing is per area; a key of
	 * a station id alone, from before, matches no pairing and is refitted).
	 */
	pinnedFactors?: Record<string, number[]> | null;
}

/**
 * One source of an assignment's patching priority (RainStationAssignment
 * .patch, engine ≥ 1.105.0, issue #612): another station, read × its own
 * area MAP ÷ station MAP, or the area's CHIRPS corrected against
 * `correctAgainst`'s adjusted rain.
 */
export type RainPatchSource = { source: 'station'; stationId: string } | { source: 'chirps' };

/** The most sources a patching priority may list (the API refuses more; the engine reads the first ones). */
export const RAIN_PATCH_MAX = 8;

/** The patching priority an assignment without `patch` runs: the area's corrected CHIRPS alone (the rule before issue #612). */
export const DEFAULT_RAIN_PATCH: readonly RainPatchSource[] = [{ source: 'chirps' }];

/**
 * pinnedFactors' key of a pairing (engine ≥ 1.105.0): the correcting
 * station and the area whose CHIRPS it corrects (a land unit's node id, or
 * null for the catchment).
 */
export const stationPairingKey = (stationId: string, areaId: string | null): string => `${stationId}|${areaId ?? ''}`;

/** One area's station (RainStationSettings.catchment / .units[id]). */
export interface RainStationAssignment {
	/** The station's series id. */
	stationId: string;
	/** Scale the station's rain by area MAP ÷ station MAP (clamped 0.25–4). Default true. */
	scaleToMap?: boolean;
	/**
	 * The station whose adjusted rain (its record × area MAP ÷ its MAP) this
	 * area's CHIRPS is corrected against, for the CHIRPS source of `patch`.
	 * Default stationId.
	 */
	correctAgainst?: string | null;
	/**
	 * The patching priority (engine ≥ 1.105.0, issue #612): on a day the main
	 * station has no checked reading, the first of these with one gives the
	 * area's rain. A station is read × area MAP ÷ its MAP under `scaleToMap`
	 * (skipped, with a warning, when it has no MAP); CHIRPS is the area's own,
	 * corrected against `correctAgainst`. Absent / null = [CHIRPS], the rule
	 * before; [] = no patching (gaps go to the next fallback). At most
	 * RAIN_PATCH_MAX; CHIRPS at most once, a station at most once and never
	 * the main station.
	 */
	patch?: RainPatchSource[] | null;
	/**
	 * "Level CHIRPS to the MAP only" (engine ≥ 1.125.0, issue #1006): the
	 * area's CHIRPS is levelled to the station days' level (one factor every
	 * month, StationPairingLevel) even when it has STATION_PAIRING_MIN_YEARS
	 * in common with `correctAgainst`, instead of the monthly bias factors.
	 * Absent / false = the monthly fit when there are enough years. A level
	 * that can't be computed falls back to the monthly fit, with a warning.
	 */
	levelOnly?: boolean;
}

/** Complete calendar years a station and the CHIRPS it corrects need in common for a pairing (issue #553; the area's CHIRPS since 1.105.0, issue #612): fewer refuses it. */
export const STATION_PAIRING_MIN_YEARS = 5;

/** ModelInput.series key of a station's record (issue #553): `rain_station_mm#<series id>`. Not a stored kind. */
export const stationSeriesKey = (stationId: string): StationSeriesKey => `rain_station_mm#${stationId}`;
export type StationSeriesKey = `rain_station_mm#${string}` | `rain_chirps_station_mm#${string}`;
/** ModelInput.series key of the CHIRPS at a station's own cell (issue #553), when the backend has it: `rain_chirps_station_mm#<series id>`. */
export const stationChirpsSeriesKey = (stationId: string): StationSeriesKey => `rain_chirps_station_mm#${stationId}`;

/** ModelInput.stations[id] (issue #553): a station's name and details as the run read them. */
export interface RainStationInput extends RainStationMeta {
	name: string;
	/**
	 * This station is the record the catchment rain (`rain_catchment_mm`) is
	 * read from today (the backend sets it: the first unsited catchment rain
	 * series by name). Its checks then take the catchment's full rain-check
	 * settings, dated lists and rain-source periods included, since those were
	 * made for this record.
	 */
	isCatchmentGauge?: boolean;
}

/** `settings.unitRain.reference` (engine ≥ 1.80.0, issue #500, docs/model.md §2.4h *Reference gauge*). */
export interface UnitRainReference {
	/**
	 * The reference gauge's series: `rain_catchment_mm` (the catchment rain
	 * gauge) or `rain_catchment_mm@<unit id>` (a unit's own gauge), read
	 * after the rain checks (§2.4c, §2.4d, and §2.4e for the catchment gauge;
	 * issue #500 decision 1c).
	 */
	gauge: string;
	/** The reference unit: a land unit whose centre picks the CHIRPS cell (REFERENCE_CELL_KIND@unitId). Its MAP plays no part in the other units' levels (engine ≥ 1.85.0: each unit's k_unit uses its own MAP). */
	unitId: string;
	/**
	 * Engine-only (never stored by the API): the 12 factors (calendar months,
	 * Jan–Dec) to apply instead of fitting them, as the uncertainty ensemble's
	 * CHIRPS-only member pins the base input's (it has no gauge to fit on).
	 */
	pinnedFactors?: number[] | null;
}

/**
 * The series kind of the CHIRPS at the single 0.05° cell nearest a unit's
 * centre (engine ≥ 1.80.0, docs/model.md §2.4h *Reference gauge*), keyed
 * `rain_chirps_cell_mm@<unit id>` in ModelInput.series. Not a stored kind:
 * the backend reads it from the CHIRPS cell cache for the reference unit.
 */
export const REFERENCE_CELL_KIND = 'rain_chirps_cell_mm';
export const referenceCellSeriesKey = (unitId: string): string => `${REFERENCE_CELL_KIND}@${unitId}`;
/** The reference gauge keys a setting may name: the catchment gauge, or a unit's own. */
export const unitRainReferenceGaugeOk = (v: unknown): v is string =>
	typeof v === 'string' && (v === 'rain_catchment_mm' || (v.startsWith('rain_catchment_mm@') && v.length > 'rain_catchment_mm@'.length && v.length <= 250));

/**
 * Bounds on one areal rainfall factor: the CHIRPS bias-correction clamp
 * (docs/model.md §2.4b). A factor beyond 4 either way is more likely two
 * series that don't describe the same area, or a unit error, than a real
 * areal difference.
 */
export const AREAL_RAIN_FACTOR_MIN = 0.25;
export const AREAL_RAIN_FACTOR_MAX = 4;
/**
 * The soft band on a per-unit rain factor (issue #500 decision 2, docs/model.md
 * §2.4h): a reference monthly factor, a unit's k_unit, its CHIRPS MAP factor
 * or its gauge MAP ratio whose own value lies outside 0.5–2 warns, without
 * changing the value. Past AREAL_RAIN_FACTOR_MIN–MAX it is clamped (and warns).
 */
export const AREAL_RAIN_FACTOR_WARN_MIN = 0.5;
export const AREAL_RAIN_FACTOR_WARN_MAX = 2;
/** A factor's own value lies outside the soft band AREAL_RAIN_FACTOR_WARN_MIN–MAX. */
export const outsideArealRainBand = (k: number): boolean => k < AREAL_RAIN_FACTOR_WARN_MIN || k > AREAL_RAIN_FACTOR_WARN_MAX;

/** Why a stored `arealRain` can't be used, or null. The API applies the same rules. */
export function arealRainError(raw: unknown): string | null {
	if (raw === null || raw === undefined) return null;
	if (typeof raw !== 'object' || Array.isArray(raw)) return 'not an areal rainfall correction';
	const r = raw as { factors?: unknown; method?: unknown; source?: unknown };
	if (!Array.isArray(r.factors) || r.factors.length !== 12) return 'needs 12 monthly factors (water-year order, Oct–Sep)';
	const bad = r.factors.findIndex((x) => !(typeof x === 'number' && Number.isFinite(x) && x >= AREAL_RAIN_FACTOR_MIN && x <= AREAL_RAIN_FACTOR_MAX));
	if (bad >= 0) return `factor ${bad + 1} is not a number from ${AREAL_RAIN_FACTOR_MIN} to ${AREAL_RAIN_FACTOR_MAX}`;
	if (!(AREAL_RAIN_METHODS as readonly unknown[]).includes(r.method)) return `method must be one of ${AREAL_RAIN_METHODS.join(', ')}`;
	if (typeof r.source !== 'string' || !r.source.trim()) return 'needs its source';
	if (r.source.length > PE_SOURCE_MAX) return `source longer than ${PE_SOURCE_MAX} characters`;
	return null;
}

/** The bounds on a MAP, mm/year (a unit's or the gauge's, issue #482): above any South African or CHIRPS-domain record, never 0. */
export const MAP_MM_MIN = 1;
export const MAP_MM_MAX = 12_000;

/** Why a MAP (with its source) can't be used, or null; null/absent MAP is fine (none). */
export function mapMmError(mapMm: unknown, source: unknown): string | null {
	if (mapMm === null || mapMm === undefined) return null;
	if (!(typeof mapMm === 'number' && Number.isFinite(mapMm) && mapMm >= MAP_MM_MIN && mapMm <= MAP_MM_MAX)) return `MAP must be a number from ${MAP_MM_MIN} to ${MAP_MM_MAX} mm`;
	if (typeof source !== 'string' || !source.trim()) return 'a MAP needs its source';
	if (source.length > PE_SOURCE_MAX) return `MAP source longer than ${PE_SOURCE_MAX} characters`;
	return null;
}

/**
 * A unit's MAP taken from a MAP grid (docs/maps.md § MAP for each unit): the
 * backend writes its source line, and both sides read back which grid it came
 * from, here, so the one-grid rule (`grid_mixed`) and the unit form's grid
 * choice recognise a grid's MAP the same way.
 */
export const UNIT_MAP_METHOD = 'area-weighted mean over the unit’s parcel';

/** A grid's citation as a unit's MAP source begins: its label and version. */
export const unitMapGridCitation = (g: { dataset: string; version: string }) => `${g.dataset} ${g.version}`;

/** A unit's MAP source line: "<label> <version>, area-weighted mean over the unit’s parcel, <n> cells". */
export const unitMapSource = (g: { dataset: string; version: string }, cells: number) =>
	`${unitMapGridCitation(g)}, ${UNIT_MAP_METHOD}, ${cells} cell${cells === 1 ? '' : 's'}`;

const UNIT_MAP_SOURCE_RE = new RegExp(`^(.*), ${UNIT_MAP_METHOD}, \\d+ cells?$`);

/** The grid citation a MAP source line names, when the MAP came from a grid (unitMapSource wrote it); null for a MAP typed in. */
export const unitMapGridOfSource = (source: string | null | undefined): string | null => (source ? (UNIT_MAP_SOURCE_RE.exec(source)?.[1] ?? null) : null);

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Why a stored settings.unitRain can't be used, or null (absent and null are fine: Per unit's defaults). The API applies the same rules. `catchment` still passes, so an older stored setting reads; it runs Per unit. */
export function unitRainError(raw: unknown): string | null {
	if (raw === null || raw === undefined) return null;
	if (typeof raw !== 'object' || Array.isArray(raw)) return 'not a unit rain setting';
	const r = raw as { mode?: unknown; gaugeMapMm?: unknown; gaugeMapSource?: unknown; mapPeriod?: unknown };
	if (!(UNIT_RAIN_MODES as readonly unknown[]).includes(r.mode)) return `mode must be one of ${UNIT_RAIN_MODES.join(', ')}`;
	const gauge = mapMmError(r.gaugeMapMm, r.gaugeMapSource);
	if (gauge) return `gauge ${gauge}`;
	if (r.mapPeriod !== null && r.mapPeriod !== undefined) {
		const p = r.mapPeriod as { start?: unknown; end?: unknown };
		if (typeof p !== 'object' || typeof p.start !== 'string' || typeof p.end !== 'string' || !ISO_DAY.test(p.start) || !ISO_DAY.test(p.end) || Number.isNaN(Date.parse(p.start)) || Number.isNaN(Date.parse(p.end)))
			return 'the MAP period needs a start and an end date (YYYY-MM-DD)';
		if (Date.parse(p.end) - Date.parse(p.start) < 364 * 86_400_000) return 'the MAP period must cover at least a year';
	}
	const ref = (raw as { reference?: unknown }).reference;
	if (ref !== null && ref !== undefined) {
		if (typeof ref !== 'object' || Array.isArray(ref)) return 'the reference needs a gauge and a unit';
		const x = ref as { gauge?: unknown; unitId?: unknown; pinnedFactors?: unknown };
		if (!unitRainReferenceGaugeOk(x.gauge)) return 'the reference gauge must be the catchment rain gauge or a unit’s own gauge';
		if (typeof x.unitId !== 'string' || !x.unitId || x.unitId.length > 200) return 'the reference needs its unit';
		if (x.pinnedFactors !== null && x.pinnedFactors !== undefined) {
			const f = x.pinnedFactors;
			if (!Array.isArray(f) || f.length !== 12 || !f.every((k) => typeof k === 'number' && Number.isFinite(k) && k >= AREAL_RAIN_FACTOR_MIN && k <= AREAL_RAIN_FACTOR_MAX))
				return `pinned reference factors must be 12 numbers from ${AREAL_RAIN_FACTOR_MIN} to ${AREAL_RAIN_FACTOR_MAX}`;
		}
	}
	const satellite = (raw as { satelliteUnits?: unknown }).satelliteUnits;
	if (satellite !== null && satellite !== undefined) {
		if (typeof satellite !== 'object' || Array.isArray(satellite)) return 'the satellite rain choices must be a map of unit → choice';
		const entries = Object.entries(satellite as Record<string, unknown>);
		if (entries.length > UNIT_CHIRPS_UNITS_MAX) return `at most ${UNIT_CHIRPS_UNITS_MAX} units can have a satellite rain other than CHIRPS`;
		for (const [id, c] of entries) {
			if (!id || id.length > 200) return 'a satellite rain choice needs its unit';
			if (!(UNIT_SATELLITE_RAINS as readonly unknown[]).includes(c)) return `a unit's satellite rain must be one of ${UNIT_SATELLITE_RAINS.join(', ')} (CHIRPS alone is none)`;
		}
	}
	const chirps = (raw as { chirpsUnits?: unknown }).chirpsUnits;
	if (chirps !== null && chirps !== undefined) {
		if (typeof chirps !== 'object' || Array.isArray(chirps)) return 'the CHIRPS drivers must be a map of unit → correction';
		const entries = Object.entries(chirps as Record<string, unknown>);
		if (entries.length > UNIT_CHIRPS_UNITS_MAX) return `at most ${UNIT_CHIRPS_UNITS_MAX} units can have CHIRPS as their driver`;
		for (const [id, c] of entries) {
			if (!id || id.length > 200) return 'a CHIRPS driver needs its unit';
			const x = c as { correction?: unknown } | null;
			if (!x || typeof x !== 'object' || Array.isArray(x) || !(UNIT_CHIRPS_CORRECTIONS as readonly unknown[]).includes(x.correction))
				return `a unit's CHIRPS driver must be corrected one of ${UNIT_CHIRPS_CORRECTIONS.join(', ')}`;
		}
	}
	return null;
}

/** settings.unitRain with nothing set: Per unit, no gauge MAP, the default MAP period, no reference gauge. */
export const DEFAULT_UNIT_RAIN: Readonly<UnitRainSettings> = Object.freeze({ mode: 'perUnit', gaugeMapMm: null, gaugeMapSource: null, mapPeriod: null });

/**
 * A stored `unitRain` as the engine runs it (docs/model.md §2.4h). Since
 * engine 1.109.0 (issue #658) Per unit is the only flow generation method:
 * absent, null and the retired `{ mode: 'catchment' }` (Fragmentation) all
 * run Per unit, keeping the rest of a stored setting (its gauge MAP, MAP
 * period and reference gauge); an unusable one runs Per unit's defaults, with
 * a warning. Never null.
 */
export function resolveUnitRain(raw: unknown, warnings: string[]): UnitRainSettings {
	if (raw === null || raw === undefined) return { ...DEFAULT_UNIT_RAIN };
	const e = unitRainError(raw);
	if (e) {
		warnings.push(`the per-unit rain setting is ignored (${e}): each unit runs on its own rain with no gauge MAP, the default MAP period and no reference gauge`);
		return { ...DEFAULT_UNIT_RAIN };
	}
	const r = raw as UnitRainSettings;
	return {
		mode: 'perUnit',
		gaugeMapMm: r.gaugeMapMm ?? null,
		gaugeMapSource: r.gaugeMapSource ?? null,
		mapPeriod: r.mapPeriod ? { start: r.mapPeriod.start, end: r.mapPeriod.end } : null,
		// Only when set, so a setting without it resolves as before 1.80.0.
		...(r.reference
			? { reference: { gauge: r.reference.gauge, unitId: r.reference.unitId, ...(Array.isArray(r.reference.pinnedFactors) ? { pinnedFactors: [...r.reference.pinnedFactors] } : {}) } }
			: {}),
		// Only when set (engine ≥ 1.114.0), so a setting without it resolves as before.
		...(r.chirpsUnits && Object.keys(r.chirpsUnits).length
			? { chirpsUnits: Object.fromEntries(Object.keys(r.chirpsUnits).sort().map((id) => [id, { correction: r.chirpsUnits![id]!.correction }])) }
			: {}),
		// Only when set (engine ≥ 1.126.0, issue #1007), so a setting without it resolves as before.
		...(r.satelliteUnits && Object.keys(r.satelliteUnits).length
			? { satelliteUnits: Object.fromEntries(Object.keys(r.satelliteUnits).sort().map((id) => [id, r.satelliteUnits![id]!])) }
			: {}),
		...(Array.isArray(r.pinned) ? { pinned: structuredClone(r.pinned) } : {})
	};
}

/**
 * Whether a stored `unitRain` chose Per unit (`perUnit`, usable) as a run before engine 1.109.0 read it: absent,
 * null, `catchment` or unusable was Fragmentation. For reading older runs and fits (the run comparison's diff line);
 * a run now is always Per unit (resolveUnitRain).
 */
export const storedPerUnit = (raw: unknown): boolean => raw !== null && typeof raw === 'object' && (raw as { mode?: unknown }).mode === 'perUnit' && unitRainError(raw) === null;

/**
 * A stored `arealRain` as the engine runs it: absent, null or unusable (with a
 * warning) = none. A correction whose factors are all 1 is kept (it records
 * the decision), and changes nothing.
 */
export function resolveArealRain(raw: unknown, warnings: string[]): ArealRain | null {
	if (raw === null || raw === undefined) return null;
	const err = arealRainError(raw);
	if (err) {
		warnings.push(`areal rainfall correction ignored (${err}): GR4J runs on the rain as recorded`);
		return null;
	}
	const r = raw as ArealRain;
	return { factors: [...r.factors] as unknown as Monthly, method: r.method, source: r.source.trim() };
}

/** Why a stored settings.chirpsQuantileMap can't be used, or null (absent and null are fine: off). The API applies the same rules. */
export function chirpsQuantileMapError(raw: unknown): string | null {
	if (raw === null || raw === undefined) return null;
	if (typeof raw !== 'object' || Array.isArray(raw)) return 'is not { wetDayMm }';
	const extra = Object.keys(raw).filter((k) => k !== 'wetDayMm');
	if (extra.length) return `has unknown field${extra.length === 1 ? '' : 's'} ${extra.join(', ')}`;
	const w = (raw as { wetDayMm?: unknown }).wetDayMm;
	if (typeof w !== 'number' || !Number.isFinite(w) || w < QM_WET_DAY_MM_MIN || w > QM_WET_DAY_MM_MAX) return `wet-day threshold must be ${QM_WET_DAY_MM_MIN}–${QM_WET_DAY_MM_MAX} mm`;
	return null;
}

/** settings.chirpsQuantileMap as the engine runs it: absent, null or unusable (with a warning) = off. */
export function resolveChirpsQuantileMap(raw: unknown, warnings: string[]): ChirpsQuantileMap | null {
	const err = chirpsQuantileMapError(raw);
	if (err) {
		warnings.push(`CHIRPS quantile map ignored (${err}): CHIRPS gap days take the monthly factor alone`);
		return null;
	}
	return raw ? { wetDayMm: (raw as ChirpsQuantileMap).wetDayMm } : null;
}

/** The run's areal rain column (engine ≥ 1.13.0): rain_final × the month's areal factor, output only with a correction. */
export const AREAL_RAIN_COLUMN = { key: 'rain_areal', label: 'Areal catchment rainfall (final rainfall × areal factor, the rain GR4J runs on)', unit: 'mm' } as const;

/** The run warning for an areal factor fitted to the flow record (method 'fitted'). */
export const AREAL_RAIN_FITTED_WARNING =
	'the areal rainfall correction was fitted to the flow record, so the rain level is a calibrated multiplier: it trades off against GR4J’s production store and the evaporation, and the fit cannot tell a rain error from a parameter error. Prefer a factor from an independent MAP or rain gauges';

/** The areal factor per water-year month (Oct–Sep), or null for none. */
export const arealRainFactors = (a: ArealRain | null | undefined): readonly number[] | null => (a ? a.factors : null);

/**
 * The areal factor from an independent MAP (method 'map'): `mapMm` ÷ the
 * forcing's mean annual rain over its complete water years (Oct–Sep, every
 * day with a value). `rainMm` is the forcing before any areal correction,
 * day by day from `startDate` (null or NaN = no value). Null when the series
 * holds no complete water year or no rain. One flat factor: an annual MAP
 * says nothing about the seasons, so the same value goes in every month.
 */
export function arealFactorFromMap(
	mapMm: number,
	rainMm: ArrayLike<number | null>,
	startDate: string
): { factor: number; meanAnnualMm: number; waterYears: number[] } | null {
	if (!(Number.isFinite(mapMm) && mapMm > 0)) return null;
	const [y0, m0, d0] = startDate.split('-').map(Number) as [number, number, number];
	const t0 = Date.UTC(y0, m0 - 1, d0);
	const sums = new Map<number, { mm: number; days: number; expected: number }>();
	for (let t = 0; t < rainMm.length; t++) {
		const d = new Date(t0 + t * 86_400_000);
		const wy = d.getUTCMonth() >= 9 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
		let s = sums.get(wy);
		if (!s) {
			const expected = Math.round((Date.UTC(wy + 1, 9, 1) - Date.UTC(wy, 9, 1)) / 86_400_000);
			sums.set(wy, (s = { mm: 0, days: 0, expected }));
		}
		const v = rainMm[t];
		if (v !== null && v !== undefined && Number.isFinite(v)) {
			s.mm += Math.max(0, v);
			s.days++;
		}
	}
	const full = [...sums.entries()].filter(([, s]) => s.days === s.expected).sort((a, b) => a[0] - b[0]);
	if (!full.length) return null;
	const meanAnnualMm = full.reduce((a, [, s]) => a + s.mm, 0) / full.length;
	if (!(meanAnnualMm > 0)) return null;
	return { factor: mapMm / meanAnnualMm, meanAnnualMm, waterYears: full.map(([y]) => y) };
}

/** A named set of monthly pan-coefficient values (water-year order, Oct–Sep). */
export interface PanCoefficientPreset {
	id: string;
	label: string;
	values: Monthly;
}

/**
 * Shown next to the preset picker (Settings): these are a starting point, not
 * a substitute for local judgement.
 */
export const PAN_COEFFICIENT_PRESET_SOURCE =
	'indicative, from FAO-56 Table 5 climate classes (Allen et al. 1998); confirm against local humidity and wind';

/**
 * Indicative monthly pan-coefficient presets (water-year order, Oct–Sep;
 * question 4 for the hydrologist). Picking one only fills the editable
 * `panCoefficient` row — nothing stores which preset (or whether one) was
 * used, so an edit afterwards leaves no trace of its starting point.
 */
export const PAN_COEFFICIENT_PRESETS: PanCoefficientPreset[] = [
	{ id: 'generic', label: 'Generic (flat 0.70)', values: [0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7] },
	{
		id: 'winter-rainfall',
		label: 'Winter rainfall (e.g. Western Cape)',
		values: [0.7, 0.65, 0.65, 0.65, 0.65, 0.7, 0.75, 0.8, 0.8, 0.8, 0.8, 0.75]
	},
	{
		id: 'summer-rainfall',
		label: 'Summer rainfall',
		values: [0.65, 0.7, 0.75, 0.75, 0.75, 0.75, 0.7, 0.7, 0.7, 0.65, 0.6, 0.6]
	}
];

/**
 * A b023 network element. A "farm" can also model a stand-alone dam or natural
 * area. A "user" (engine ≥ 0.22.0, WP-1.33) is any other abstraction from the
 * river: a town or municipal scheme, industry, an unlisted irrigator. It has a
 * monthly demand, a share returned downstream and a priority, and no land,
 * dam, crops or rain of its own (docs/model.md §2.7c).
 */
export type NodeKind = 'farm' | 'gauge' | 'user';

/**
 * An other water user's priority against the farms (WP-1.33, docs/model.md
 * §2.7c). 'senior' (the default: a municipal allocation is usually senior):
 * its demand is a requirement every farm and junior user upstream of it must
 * pass before filling its dam or taking water, fragmented to the farms by flow
 * share like the EWR; it is not curtailed for the EWR. 'junior': it takes only
 * what reaches it after the senior requirements below it, and its EWR charge
 * is curtailed like a farm's.
 */
export const USER_PRIORITIES = ['senior', 'junior'] as const;
export type UserPriority = (typeof USER_PRIORITIES)[number];
/**
 * The words the app shows for a priority (#507 item 4): stored as
 * 'senior'/'junior', shown as Priority / Non-priority. "Non-priority" is our
 * pick pending the client's hydrologist's confirmation (docs/model.md §2.7c).
 */
export const USER_PRIORITY_LABEL: Record<UserPriority, string> = { senior: 'Priority', junior: 'Non-priority' };
/** A priority's word in running text: 'priority' / 'non-priority'. */
export const userPriorityWord = (p: UserPriority | null | undefined): string => USER_PRIORITY_LABEL[p === 'junior' ? 'junior' : 'senior'].toLowerCase();

/**
 * Time-series kinds a project can hold. Values are daily, starting at `startDate`.
 *
 * `flow_reference_m3s` is a gauge on a *different* river (a neighbouring
 * sub-catchment), kept as a regional wet/dry index only. A run never reads
 * it: it is not a driver, not a calibration or validation record, not in the
 * gauge-vs-logger agreement check and not in the EWR comparison, and it is
 * deliberately not in CALIBRATION_FLOW_KINDS (docs/model.md §2.10). The one
 * thing that reads it is automatic calibration's dry → wet test, which ranks
 * water years by it (engine ≥ 1.19.0, CalibrateOptions.rankYearsBy); it is
 * never scored there either. And, only when settings.flowGapFill names it
 * as a donor (engine ≥ 1.23.0, ./flowGapFill.ts), it is scaled into the
 * gauge or logger record's gaps.
 *
 * `rain_catchment_alt_mm` (engine ≥ 0.30.0, issue #40 (b)) is a second
 * catchment-rain record, e.g. an in-catchment automatic station. The engine
 * reads it only inside a settings.rainSource period (docs/model.md §2.4e).
 * `rain_reanalysis_mm` is a gauge-free reanalysis (ERA5): a reference a
 * rain-source 'fit' can be measured against, and a named fallback for the
 * alternative series' gaps. Neither is ever read outside a period.
 *
 * `evap_apan_mm` (engine ≥ 0.38.0, issue #45) is a daily Class-A pan
 * evaporation record (mm/day), e.g. from a nearby weather station. On the
 * days it has a value it replaces `settings.apanMm[month] ÷ days in the
 * month` wherever A-pan is read: GR4J's PE under `pe.kind: 'pan'`, crop
 * demand and dam evaporation; every other day falls back to the monthly
 * mean (./evaporation/apanDaily.ts, docs/model.md §2.3a).
 *
 * `evap_et0_mm` (engine ≥ 1.104.0, issue #604 R5-E) is a daily FAO-56
 * reference evapotranspiration record (mm/day): an AgERA5 data feed (with
 * NASA POWER's computed ET₀ on the days AgERA5 doesn't have yet) or a
 * station's own. Only GR4J reads it, only under `pe.kind: 'monthly'`, as it
 * stands: on the days it has a value it replaces the monthly PE row's share;
 * every other day falls back to the row (./evaporation/et0Daily.ts,
 * docs/model.md §2.4a). Crop demand and dam evaporation never read it.
 */
export const SERIES_KINDS = [
	'rain_catchment_mm',
	'rain_catchment_alt_mm',
	'rain_chirps_mm',
	'rain_reanalysis_mm',
	'rain_forecast_mm',
	'flow_observed_m3s',
	'flow_logger_m3s',
	'flow_reference_m3s',
	'evap_apan_mm',
	'evap_et0_mm'
] as const;
export type SeriesKind = (typeof SERIES_KINDS)[number];

/**
 * Each series kind as the Data page names it (English: the workspace's words,
 * and the staff alert mails'). One table, so the frontend and the backend
 * never name a series two ways (issue #120).
 */
export const SERIES_KIND_LABELS: Readonly<Record<SeriesKind, string>> = Object.freeze({
	rain_catchment_mm: 'Rainfall — catchment',
	rain_catchment_alt_mm: 'Rainfall — alternative catchment gauge',
	rain_chirps_mm: 'Rainfall — CHIRPS',
	rain_reanalysis_mm: 'Rainfall — reanalysis (e.g. ERA5)',
	rain_forecast_mm: 'Rainfall — forecast',
	flow_observed_m3s: 'Flow — observed gauge',
	flow_logger_m3s: 'Flow — logger',
	flow_reference_m3s: 'Flow — reference gauge (other catchment)',
	evap_apan_mm: 'Evaporation — A-pan, daily',
	evap_et0_mm: 'Evaporation — reference ET (FAO-56), daily'
});

/** A series as the Data page names it: its own name, else its kind's label (an unknown kind as written). */
export const seriesDisplayName = (kind: string, name: string): string => name || ((SERIES_KIND_LABELS as Record<string, string>)[kind] ?? kind);

// ---------------------------------------------------------------------------
// Model data — the editable per-project configuration. Field names mirror the
// DB columns (camelCased); ids are UUIDs generated by whoever creates the row
// (the browser uses crypto.randomUUID()) so references survive a bulk save.
// ---------------------------------------------------------------------------

export interface NetworkNode {
	id: string;
	name: string;
	kind: NodeKind;
	/** Node this one drains into; null only for the outflow gauge. */
	downstreamNodeId: string | null;
	sortOrder: number;
	areaKm2: number;
	/**
	 * The land unit's mean annual precipitation, mm (issue #482): under
	 * settings.unitRain `perUnit` it sets the level of the unit's own CHIRPS
	 * (docs/model.md §2.4h). Optional so models stored before it still type;
	 * absent or null = none.
	 */
	mapMm?: number | null;
	/** Where mapMm came from (a dataset or study, and its period); shown beside the run's MAP factor. */
	mapSource?: string | null;
	/** Fraction of upstream inflow entering above the dam. 0–1. */
	pctUpstreamToDam: number;
	/** Fraction of the farm's own runoff entering above the dam. 0–1. */
	pctRunoffToDam: number;
	damCapacityM3: number;
	damInitialPct: number;
	/** Minimum operating level (dead storage), fraction of capacity: irrigation draws only above it (engine ≥ 0.16.0, audit Q5). */
	damMinPct: number;
	divertCapacityM3Day: number;
	/**
	 * Irrigation application efficiency e, 0 < e ≤ 1 (engine ≥ 0.16.0, audit
	 * N1): the share of the water abstracted that reaches the crop. Abstraction
	 * demand = crop requirement ÷ e.
	 */
	irrigationEfficiency: number;
	/**
	 * Irrigation return flow r, 0 ≤ r ≤ 1 − e (engine ≥ 1.71.0): the share of
	 * the irrigation water supplied that infiltrates the soil and returns to
	 * the river below the farm the same day. It comes out of the application
	 * losses (1 − e) × supplied, so it can't exceed them; the rest of the
	 * losses leaves the catchment (evaporation, deep percolation). Engine
	 * 0.16.0–1.70.0 stored β, a share of the losses (`lossReturnFraction`):
	 * r = β × (1 − e) (migration 197, upgradeLegacyModel).
	 */
	returnFlowFraction: number;
	/**
	 * Dam surface area when full, m² (engine ≥ 0.16.0, audit N2). null = not
	 * known: the run estimates it from the capacity (estimatedDamAreaM2, engine
	 * ≥ 1.63.0; capacity ÷ 3 m before) and warns.
	 */
	damAreaFullM2: number | null;
	/**
	 * Exponent b of the dam's area–storage relation A = A_full × (S / capacity)^b.
	 * Default 0.7 (Liebe et al. 2005, small reservoirs). A save takes 0 < b ≤ 1
	 * (DAM_AREA_EXPONENT_MAX, engine ≥ 1.63.0: no basin has b ≥ 1); a run still
	 * takes an older document's b up to 3, with a warning.
	 */
	damAreaExponent: number;
	/** Seepage per day, as a fraction of the dam's storage (0–1); it joins the outflow. Default 0. */
	damSeepagePerDay: number;
	/**
	 * Dam survey curve (engine ≥ 0.35.0, WP-3.5, docs/model.md §2.7a): level,
	 * area and volume rows, as on the DWS dam technical data form (DW789).
	 * With two or more rows the dam's surface area on a day is interpolated
	 * linearly in volume and replaces the power law (damAreaFullM2,
	 * damAreaExponent). null / absent = the power law.
	 */
	damCurve?: DamCurvePoint[] | null;
	/** Release rule from the dam, before irrigation (WP-3.5). Default 'none'. */
	damReleaseRule?: DamReleaseRule;
	/**
	 * m³/day per water-year month (Oct–Sep) for the release rule: the release
	 * under 'fixed', the flow to keep below the dam under 'passInflow'. null =
	 * under 'passInflow', the EWR required at this node (its own and upstream
	 * shares); under 'fixed', no release.
	 */
	damReleaseM3Day?: number[] | null;
	/** Most the dam's outlet can release per day (m³/day); null / absent = no limit (WP-3.5). */
	damOutletCapacityM3Day?: number | null;
	/**
	 * Share (0–1) of the dam's seepage that returns to the river below the
	 * dam the same day (WP-3.5); the rest is lost from the catchment (to deep
	 * groundwater). Default 1, every engine before 0.35.0.
	 */
	damSeepageReturnPct?: number;
	/**
	 * The day the dam's capacity (and its survey curve) was surveyed (ISO;
	 * engine ≥ 1.30.0, issue #67, docs/model.md §2.7g). null / absent = no
	 * date; a sediment rate needs one.
	 */
	damSurveyDate?: string | null;
	/**
	 * Capacity lost to sediment per year, as a share (0–0.2) of the surveyed
	 * capacity (engine ≥ 1.30.0): the capacity on a day is the entered one
	 * × (1 − rate × years since damSurveyDate), more before the survey and
	 * less after it, never below 0. null / absent / 0 = none.
	 */
	damSedimentPctPerYear?: number | null;
	/**
	 * The first day the dam holds water (ISO; engine ≥ 1.30.0): before it the
	 * farm has no dam, and what is routed to it passes. null / absent = the
	 * whole run.
	 */
	damInServiceFrom?: string | null;
	/**
	 * The first day the unit abstracts (ISO; farms and water users, engine ≥
	 * 1.30.0): before it its crops', demand objects' and own demand are 0.
	 * null / absent = the whole run.
	 */
	abstractionFrom?: string | null;
	/**
	 * kind 'user' only (engine ≥ 0.22.0, WP-1.33): demand from the river, m³/day
	 * per water-year month (Oct–Sep). null / absent = no demand.
	 */
	userDemandM3Day?: number[] | null;
	/** kind 'user' only: share (0–1) of what it takes that returns below it the same day (treated wastewater). Default 0. */
	userReturnPct?: number;
	/** kind 'user' only: priority against the farms. Default 'senior'. */
	userPriority?: UserPriority;
	/**
	 * kind 'user', Priority only (engine 1.86.0, issue #523 B3, docs/model.md
	 * §2.7c): a fixed restriction, the share (0–1) of its demand it gives up
	 * when restricted, with no basic-needs floor (a user has no population).
	 * It caps the user's supply cut for its EWR charge in the curtailment
	 * table, and the drought restriction rule (§2.7i) cuts the user's demand
	 * by it on every day its level cuts some part of a unit's demand (a watch
	 * level, every cut 0 %, restricts nobody; engine-audit.md P2). null / absent /
	 * 0 = uncurtailed (the default, every run before 1.86.0). Ignored, with a
	 * warning, on a Non-priority user (curtailed for its whole charge).
	 */
	userRestrictionPct?: number | null;
	/**
	 * Demand factor (engine ≥ 0.41.0, issue #53 R1): a multiplier on the
	 * node's demand per water-year month (Oct–Sep), for a farm its crop water
	 * requirement F (so the abstraction D = F ÷ e scales with it, and the
	 * efficiency and loss return are unchanged), for an other water user its
	 * monthly demand. null / absent = 1 in every month; a gauge ignores it.
	 * Only the `demand.scale` scenario op sets it (docs/scenarios.md): the
	 * model editor and a model save don't carry it.
	 */
	demandFactor?: number[] | null;
	/**
	 * Demand factors by part of a unit's demand (engine ≥ 1.45.0, issue #123):
	 * a multiplier per water-year month (Oct–Sep) on its crop water
	 * requirement (`crops`) or on its demand objects of one category, on top
	 * of `demandFactor`. Absent part = 1. Only the `demand.scale` scenario op
	 * with a `part` sets it (docs/scenarios.md § Demand scaling); a farm's only.
	 */
	partDemandFactor?: Partial<Record<DemandPart, number[]>> | null;
	/**
	 * Dated demand factors (engine ≥ 1.82.0, issue #514): each a multiplier
	 * per water-year month (Oct–Sep) on the days `from`–`to` (inclusive ISO
	 * dates; each open when absent), on top of `demandFactor` and
	 * `partDemandFactor`; with `part`, on that part of a unit's demand only.
	 * Only the `demand.scale` scenario op with `from`/`to` sets it
	 * (docs/scenarios.md § Demand scaling); null / absent = none.
	 */
	demandFactorWindows?: DemandFactorWindow[] | null;
	/**
	 * Boreholes (engine ≥ 0.23.0, WP-1.34, docs/model.md §2.7d), farms and other
	 * users: the most that can be pumped per day, m³/day. null / absent / 0 = no
	 * boreholes, and the other borehole fields are inert.
	 */
	boreholeCapacityM3Day?: number | null;
	/** When the boreholes run. Default 'supplemental'. */
	boreholeRule?: BoreholeRule;
	/** 'drought' only: they run while the dam holds less than this fraction of its capacity (start of the day). Default 0.3. */
	boreholeTriggerPct?: number;
	/** Share d (0–1) of the pumped volume that is eventually taken from the river's flow at this node (stream depletion). Default 0. */
	streamDepletionFrac?: number;
	/** Time constant k (days, ≥ 0) of the linear-reservoir lag between pumping and depletion; 0 = the same day. Default 0. */
	streamDepletionLagDays?: number;
	/**
	 * Farms only (engine ≥ 0.42.0, WP-3.8, issue #54 item 2c, docs/model.md
	 * §2.7e): where irrigation water comes from. Default 'damFirst', every
	 * engine before 0.42.0: the dam only, never a pump on the river.
	 */
	supplyRule?: SupplyRule;
	/**
	 * Farms and other water users: the river pump's capacity, m³/day (pumps ×
	 * m³/h × 24). On a farm it limits what the farm pumps from the river under
	 * 'riverFirst', 'trigger' and 'runOfRiver'; inert under 'damFirst'. null /
	 * absent = no limit (the run warns); 0 = no river pump. On an other water
	 * user (engine ≥ 1.58.0, docs/model.md §2.7c) it limits what the user
	 * takes from the river each day, and a senior user's claim on the farms
	 * upstream to MIN(demand, capacity); null / absent = no limit (the
	 * default, no warning), 0 = it takes nothing from the river. A gauge has none.
	 */
	pumpCapacityM3Day?: number | null;
	/**
	 * Farms only (engine ≥ 1.65.0, issue #344, docs/model.md §2.7j): where the
	 * unit's crops take their water. 'dam' (default, absent): from the dam
	 * side under the unit's supply rule, every engine before 1.65.0. 'river':
	 * a river abstraction of their own beside the dam, its pump
	 * `cropRiverPumpM3Day` and an optional pool `cropRiverPoolM3`.
	 */
	cropWaterSource?: WaterSource;
	/** The crops' river pump capacity, m³/day, under `cropWaterSource` 'river'; null / absent = no limit (the run warns); 0 = no pump. */
	cropRiverPumpM3Day?: number | null;
	/** A pool at the crops' river pump, m³ (starts full; storage only from engine 1.86.0: no rain, no evaporation); null / absent / 0 = none. Read only under 'river'. */
	cropRiverPoolM3?: number | null;
	/**
	 * Farms only (engine ≥ 1.73.0, issue #408, docs/model.md §2.7k): the crop
	 * supply table, the share of the crop demand asked of each source, 0–1,
	 * together 1. `cropShareDam`: the unit's dam side; `cropShareRiver`: the
	 * crops' river abstraction (its pump `cropRiverPumpM3Day` and pool
	 * `cropRiverPoolM3`); `cropShareRemote`: the dam of the unit
	 * `cropRemoteNodeId`, through a pipe of `cropRemoteCapM3Day`. All three
	 * null / absent = no table: the crops take `cropWaterSource`, as every
	 * engine before 1.73.0. A table replaces `cropWaterSource`.
	 */
	cropShareDam?: number | null;
	cropShareRiver?: number | null;
	cropShareRemote?: number | null;
	/** The unit whose dam supplies `cropShareRemote` (a farm with a dam, not one this unit drains into). */
	cropRemoteNodeId?: string | null;
	/** The pipe or canal's capacity from that dam, m³/day; null / absent = no limit (the run warns); 0 = nothing. */
	cropRemoteCapM3Day?: number | null;
	/** 'trigger' only: switch to the river when the dam holds less than this fraction of its capacity (start of the day). Default 0.4. */
	supplyTriggerPct?: number;
	/** 'trigger' only: switch back to the dam once it holds at least this fraction (≥ the trigger). Default 0.6. */
	supplyStopPct?: number;
	/**
	 * Farms only (engine ≥ 1.32.0, WP-3.8, issue #204, docs/model.md §2.7h):
	 * a hands-off flow, m³/day per water-year month (Oct–Sep, 12 values ≥ 0),
	 * left in the river at this farm before the river pump takes anything and
	 * before River to dam (the diversion O) takes anything. null / absent =
	 * none, every engine before 1.32.0.
	 */
	handsOffM3Day?: number[] | null;
	/**
	 * Farms only (engine ≥ 1.32.0): also leave the EWR required at this farm
	 * (its cumulative requirement Z, its own and upstream shares) in the river,
	 * as a river off-take's `handsOffEwr` does. Absent / false = not kept.
	 */
	handsOffEwr?: boolean;
	/**
	 * Farms only (engine ≥ 1.32.0): River to dam's capacity per water-year
	 * month (Oct–Sep, 12 values ≥ 0, m³/day). When set it replaces
	 * `divertCapacityM3Day`, which is then inert; 0 in a month = no diversion
	 * that month (a dam filled only in winter). null / absent = the one
	 * `divertCapacityM3Day` all year, every engine before 1.32.0.
	 */
	divertMonthlyM3Day?: number[] | null;
	/**
	 * Gauges only (engine ≥ 1.5.0, audit Q17 follow-on, WP-3.7, docs/model.md
	 * §2.7b): whether the EWR is assessed at this gauge. An EWR site's
	 * shortfall is charged to the farms and other users upstream of it, and a
	 * Reserve rule table can sit there. false = the gauge only measures (a
	 * flow-record station that is no Reserve site): it keeps its flow and
	 * EWR-shortfall series but charges nobody. Absent / true = an EWR site,
	 * every engine before 1.5.0. The outlet is always one, and only a gauge
	 * can be taken off the list (model rules).
	 */
	ewrSite?: boolean;
	/**
	 * Farms and other users with boreholes (engine ≥ 1.12.0, WP-3.9, issue #46
	 * item 7, docs/model.md §2.7d): the size of the property the groundwater
	 * is taken on, ha (land registered separately in a Deeds Office). With
	 * `gaRateM3HaYear` it gives the GN 538 general authorisation's volume for
	 * the property, context only. null / absent = unknown: the run shows the
	 * 40 000 m³/a ceiling and warns.
	 */
	gaPropertyAreaHa?: number | null;
	/**
	 * The GN 538 Table 2 (Appendix B) abstraction rate for the property's
	 * quaternary catchment, m³/ha/a: one of GA538_GROUNDWATER_RATES. null /
	 * absent = not looked up yet (see `gaPropertyAreaHa`).
	 */
	gaRateM3HaYear?: number | null;
	/**
	 * Any node but the outlet (engine ≥ 1.75.0, issue #444, docs/model.md
	 * §2.6b): the share f (0–1) of the flow this node passes downstream that
	 * is lost in the reach between it and the next node, into the river bed
	 * and banks: loss = MIN(`reachLossMaxM3Day`, f × outflow). The lost water
	 * leaves the catchment (it doesn't come back as baseflow). 0 / absent =
	 * none, every engine before 1.75.0.
	 */
	reachLossFrac?: number;
	/** The reach's bed losses at most, m³/day; null / absent = no cap. Read only with `reachLossFrac` > 0. */
	reachLossMaxM3Day?: number | null;
	/**
	 * The bed losses' share by water-year month (engine 1.116.0, Oct–Sep, 12
	 * values in [0, 1], docs/model.md §2.6b): when set it replaces
	 * `reachLossFrac`, which is then inert; 0 in a month = no loss that month.
	 * null / absent = the one share all year.
	 */
	reachLossFracMonthly?: number[] | null;
	/**
	 * The bed losses' cap by water-year month (engine 1.116.0, Oct–Sep, 12
	 * values ≥ 0, m³/day): when set it replaces `reachLossMaxM3Day`. null /
	 * absent = that one cap (or none) all year.
	 */
	reachLossMaxMonthlyM3Day?: number[] | null;
	/**
	 * A unit's base-flow loss (engine 1.86.0, issue #523 B1, #90 R4 (a),
	 * docs/model.md §2.6b): m³/day of its own runoff lost to groundwater
	 * before it reaches the river or its dam, at most the day's runoff
	 * (MIN(this, I)). The lost water leaves the catchment. 0 / absent = none,
	 * every engine before 1.86.0. Units only.
	 */
	baseflowLossM3Day?: number;
	/**
	 * A unit's base-flow gain (engine 1.86.0, issue #523 B1): m³/day that
	 * joins its runoff from groundwater every day (a spring, an aquifer
	 * draining into the river), from outside the modelled catchment. 0 /
	 * absent = none. Units only.
	 */
	baseflowGainM3Day?: number;
	/**
	 * The base-flow loss by water-year month (engine 1.116.0, Oct–Sep, 12
	 * values ≥ 0, m³/day, docs/model.md §2.6b): when set it replaces
	 * `baseflowLossM3Day`, which is then inert. null / absent = the one value
	 * all year. Units only.
	 */
	baseflowLossMonthlyM3Day?: number[] | null;
	/** The base-flow gain by water-year month (engine 1.116.0), as `baseflowLossMonthlyM3Day`; replaces `baseflowGainM3Day`. Units only. */
	baseflowGainMonthlyM3Day?: number[] | null;
}

/**
 * Where a farm's irrigation water comes from (engine ≥ 0.42.0, WP-3.8,
 * docs/model.md §2.7e), an experimental node-based workbook's pump scenarios:
 * 'damFirst' — the dam only, as every engine before 0.42.0 (the default);
 * 'riverFirst' — pump from the river below the dam up to the pump capacity, the dam covers the rest;
 * 'trigger' — the dam only, until it falls below the trigger %; then river first until it is back at the stop %;
 * 'runOfRiver' — no dam: pump from the river up to the pump capacity; the rest is a deficit.
 * The river pump takes only the flow below the dam (S) above what the farm
 * must pass: the senior users' requirement and a pass-inflow release's target.
 */
export const SUPPLY_RULES = ['damFirst', 'riverFirst', 'trigger', 'runOfRiver'] as const;
export type SupplyRule = (typeof SUPPLY_RULES)[number];

/** Each supply rule in plain words, as run comparison, the scenario form and the node form show it. */
export const SUPPLY_RULE_LABEL: Record<SupplyRule, string> = {
	damFirst: 'dam only',
	riverFirst: 'river first',
	trigger: 'dam, river when low',
	runOfRiver: 'run of river'
};

/** What a node without the supply fields runs as: the dam only, no river pump (WP-3.8). */
export const SUPPLY_DEFAULTS = {
	supplyRule: 'damFirst',
	pumpCapacityM3Day: null,
	supplyTriggerPct: 0.4,
	supplyStopPct: 0.6
} as const;

/**
 * Where a demand takes its water (engine ≥ 1.65.0, issue #344, docs/model.md
 * §2.7j): 'dam' — the unit's dam side under its supply rule, as every engine
 * before 1.65.0 (the default); 'river' — a river abstraction of its own
 * beside the dam, with its own pump and an optional pool.
 */
export const WATER_SOURCES = ['dam', 'river'] as const;
export type WaterSource = (typeof WATER_SOURCES)[number];

/** Each water source in plain words, as the node form, the scenario form and run comparison show it. */
export const WATER_SOURCE_LABEL: Record<WaterSource, string> = {
	dam: 'the unit’s supply (dam side)',
	river: 'its own river abstraction'
};

/** What a node without the crop water source fields (engine ≥ 1.65.0) runs as: the crops on the dam. */
export const WATER_SOURCE_DEFAULTS = {
	cropWaterSource: 'dam',
	cropRiverPumpM3Day: null,
	cropRiverPoolM3: null
} as const;

/** What a node without the crop supply table (engine ≥ 1.73.0, issue #408) runs as: no table, the crops on `cropWaterSource`. */
export const CROP_SUPPLY_DEFAULTS = {
	cropShareDam: null,
	cropShareRiver: null,
	cropShareRemote: null,
	cropRemoteNodeId: null,
	cropRemoteCapM3Day: null
} as const;

/**
 * What a node without the operating-rule fields (engine ≥ 1.32.0, issue #204,
 * docs/model.md §2.7h) runs as: no hands-off flow, the EWR not kept, and the
 * one `divertCapacityM3Day` all year.
 */
export const OPERATING_DEFAULTS = {
	handsOffM3Day: null,
	handsOffEwr: false,
	divertMonthlyM3Day: null
} as const;

/**
 * When a node's boreholes run (WP-1.34, docs/model.md §2.7d):
 * 'supplemental' — only for the demand dam and river leave unmet;
 * 'primary' — first, the dam and river cover the rest;
 * 'drought' — supplemental, but only while the dam is below its trigger (farms with a dam only).
 */
export const BOREHOLE_RULES = ['supplemental', 'primary', 'drought'] as const;
export type BoreholeRule = (typeof BOREHOLE_RULES)[number];

/** What a node without the borehole fields runs as: no boreholes (WP-1.34). */
export const BOREHOLE_DEFAULTS = {
	boreholeCapacityM3Day: null,
	boreholeRule: 'supplemental',
	boreholeTriggerPct: 0.3,
	streamDepletionFrac: 0,
	streamDepletionLagDays: 0
} as const;

/** What a user node without the fields runs as (WP-1.33). */
export const USER_DEFAULTS = { userDemandM3Day: null, userReturnPct: 0, userPriority: 'senior', userRestrictionPct: null } as const;

/** One row of a dam's survey curve (WP-3.5): water level (m), surface area (m²) and volume stored (m³) at that level. */
export interface DamCurvePoint {
	levelM: number;
	areaM2: number;
	volumeM3: number;
}

/**
 * How a dam releases water below its wall before irrigation (WP-3.5,
 * docs/model.md §2.7a):
 * 'none' — no release;
 * 'passInflow' — pass today's inflow to the dam, up to what the river below
 *   the dam still needs (a compensation or EWR flow), capped by the outlet;
 * 'fixed' — release a fixed m³/day by month from storage above dead storage, capped by the outlet.
 */
export const DAM_RELEASE_RULES = ['none', 'passInflow', 'fixed'] as const;
export type DamReleaseRule = (typeof DAM_RELEASE_RULES)[number];

/** What a node without the WP-3.5 dam fields runs as: the power law, no release, all seepage returning. */
export const DAM_STORAGE_DEFAULTS = {
	damCurve: null,
	damReleaseRule: 'none',
	damReleaseM3Day: null,
	damOutletCapacityM3Day: null,
	damSeepageReturnPct: 1
} as const;

/** What a node without the bed-loss fields (engine ≥ 1.75.0, docs/model.md §2.6b) runs as: no losses in the reach below it. */
export const REACH_LOSS_DEFAULTS = {
	reachLossFrac: 0,
	reachLossMaxM3Day: null,
	reachLossFracMonthly: null,
	reachLossMaxMonthlyM3Day: null
} as const;

/**
 * Each one value of the bed losses and the base flow, and the monthly row
 * that replaces it when set (engine 1.116.0, docs/model.md §2.6b): with the
 * row set, the one value is kept but the run never reads it.
 */
export const MONTHLY_ROW_OF = {
	reachLossFrac: 'reachLossFracMonthly',
	reachLossMaxM3Day: 'reachLossMaxMonthlyM3Day',
	baseflowLossM3Day: 'baseflowLossMonthlyM3Day',
	baseflowGainM3Day: 'baseflowGainMonthlyM3Day'
} as const satisfies Partial<Record<keyof NetworkNode, keyof NetworkNode>>;

/** Is `field` a one value that its monthly row replaces on node `n` (MONTHLY_ROW_OF)? */
export function replacedByMonth(n: Partial<NetworkNode>, field: string): boolean {
	const row = Object.hasOwn(MONTHLY_ROW_OF, field) ? MONTHLY_ROW_OF[field as keyof typeof MONTHLY_ROW_OF] : undefined;
	return row !== undefined && Array.isArray(n[row]);
}

/** What a unit without the base-flow fields (engine 1.86.0, docs/model.md §2.6b) runs as: no base-flow loss or gain. */
export const BASEFLOW_DEFAULTS = {
	baseflowLossM3Day: 0,
	baseflowGainM3Day: 0,
	baseflowLossMonthlyM3Day: null,
	baseflowGainMonthlyM3Day: null
} as const;

/** What a node without the development fields (engine ≥ 1.30.0, docs/model.md §2.7g) runs as: its entered dam and demand throughout. */
export const DEVELOPMENT_DEFAULTS = {
	damSurveyDate: null,
	damSedimentPctPerYear: null,
	damInServiceFrom: null,
	abstractionFrom: null
} as const;

/** Most rows a dam survey curve may have. */
export const DAM_CURVE_MAX_ROWS = 200;

/** Default exponent of the dam area–storage relation (Liebe et al. 2005). */
export const DAM_AREA_EXPONENT = 0.7;

/**
 * The largest dam area exponent a save takes (engine ≥ 1.63.0, issue #90;
 * provisional decision 2026-10-01, to be confirmed by the client's
 * hydrologist). Any area–stage power law V ∝ h^m gives b = (m − 1)/m < 1, so
 * b > 1 is no real basin shape; 1 (a vertical-sided pond) is the bound. The
 * engine still runs an older document's b up to 3 (the b > 1 limiter, model.md
 * §2.7a) and warns.
 */
export const DAM_AREA_EXPONENT_MAX = 1;

/**
 * A dam's full-supply area when none is entered (engine ≥ 1.63.0, issue #90,
 * N2; provisional decision 2026-10-01, to be confirmed by the client's
 * hydrologist): A = 7.2 · C^0.77 m² for a capacity C in m³, the generalised
 * relation for South African farm dams of all shapes of Maaren & Moolman
 * (1985, ACRU Report 22, pp. 428–441), as quoted by Sawunyama (2013, IAHS Publ. 362,
 * p. 59), who warns it is a poor guide to any one dam (enter the area where known). It replaces
 * capacity ÷ 3 m (a 3 m mean depth whose source could not be verified): a
 * small dam is shallower than a large one (mean depth C ÷ A: about 1.2 m at
 * 10 000 m³, 2.0 m at 100 000 m³, 3.3 m at 1 000 000 m³). A run that uses it
 * says so (warning W6).
 */
export const ESTIMATED_DAM_AREA = { coefficient: 7.2, exponent: 0.77 } as const;

/** The estimated full-supply area of a dam of `capacityM3` (m²); 0 for no dam. See ESTIMATED_DAM_AREA. */
export function estimatedDamAreaM2(capacityM3: number): number {
	return capacityM3 > 0 ? ESTIMATED_DAM_AREA.coefficient * capacityM3 ** ESTIMATED_DAM_AREA.exponent : 0;
}

/** The engine that moved the estimate from capacity ÷ 3 m to ESTIMATED_DAM_AREA. */
export const ESTIMATED_DAM_AREA_SINCE = '1.63.0';

/**
 * The estimated area an unknown dam ran on in a run saved by `engineVersion`:
 * capacity ÷ 3 m before ESTIMATED_DAM_AREA_SINCE, estimatedDamAreaM2 from it
 * (and when the version is absent or not x.y.z), so a stored run's audit
 * workbook recomputes the area its own engine used.
 */
export function estimatedDamAreaForEngine(capacityM3: number, engineVersion?: string): number {
	const parse = (v: string | undefined) => (v && /^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null);
	const run = parse(engineVersion);
	const since = parse(ESTIMATED_DAM_AREA_SINCE)!;
	if (run && capacityM3 > 0) {
		const d = run[0]! - since[0]! || run[1]! - since[1]! || run[2]! - since[2]!;
		if (d < 0) return capacityM3 / 3;
	}
	return estimatedDamAreaM2(capacityM3);
}

/** How the estimate is written in labels and warnings. */
export const ESTIMATED_DAM_AREA_LABEL = '7.2 × capacity^0.77 (Maaren & Moolman 1985)';

/** An irrigation system with its SABI 2021 efficiency range and the value the app offers for it. */
export interface IrrigationSystem {
	id: string;
	label: string;
	/** SABI Table 4's minimum and maximum "proposed default system efficiency" (net to gross), as fractions. */
	min: number;
	max: number;
	/**
	 * The value offered for the system (issue #54 Q10's recommendation): inside
	 * [min, max] but not always the midpoint (drip is its minimum).
	 */
	efficiency: number;
}

/**
 * Application efficiency by irrigation system (audit N1, issue #54 Q10): SABI
 * Agricultural Design Norms 2021, Table 4 "System efficiency" (pp. 9–10,
 * adapted from Reinders et al. 2010). Surface spans its three rows (piped
 * 80–95, lined canal 70–90, earth canal 60–83). The one table the node form's
 * system helper and the crop library's Load crop factors dialog both offer; a
 * scheme's own measurement is better.
 */
export const IRRIGATION_SYSTEMS = [
	{ id: 'drip', label: 'Drip', min: 0.9, max: 0.95, efficiency: 0.9 },
	{ id: 'micro', label: 'Micro-sprinkler', min: 0.8, max: 0.85, efficiency: 0.82 },
	{ id: 'pivot', label: 'Centre pivot / linear move', min: 0.8, max: 0.9, efficiency: 0.85 },
	{ id: 'sprinkler', label: 'Sprinkler (permanent)', min: 0.75, max: 0.9, efficiency: 0.8 },
	{ id: 'movable', label: 'Sprinkler (movable)', min: 0.7, max: 0.83, efficiency: 0.75 },
	{ id: 'surface', label: 'Flood / furrow', min: 0.6, max: 0.95, efficiency: 0.7 }
] as const satisfies readonly IrrigationSystem[];

/**
 * One row of a project's irrigation-systems table (engine ≥ 1.72.0, docs/model.md
 * §2.3): a name and the application efficiency a crop on it runs at. A project
 * starts with the SABI 2021 systems (IRRIGATION_SYSTEMS, `preset` naming the
 * one it came from, so the table can show SABI's range beside it); the
 * hydrologist can change any row's efficiency and add rows of their own
 * (migration 198 and the workbook import add one per efficiency no system
 * matched, so saved models run as before).
 */
export interface IrrigationSystemDef {
	id: string;
	name: string;
	/** Application efficiency, 0 < e ≤ 1: a crop on this system abstracts its requirement ÷ e. */
	efficiency: number;
	/** The SABI system it started as (an IRRIGATION_SYSTEMS id), or null for a row of the project's own. */
	preset?: IrrigationSystemId | null;
	/** Display order (0-based); the model doesn't depend on it. */
	sortOrder?: number;
}

/**
 * The table a model without one runs on: the SABI 2021 systems, their ids the
 * preset ids. A project's own table (ProjectModel.irrigationSystems) replaces
 * it whole.
 */
export const DEFAULT_IRRIGATION_SYSTEMS: readonly IrrigationSystemDef[] = IRRIGATION_SYSTEMS.map((s, i) => ({
	id: s.id,
	name: s.label,
	efficiency: s.efficiency,
	preset: s.id,
	sortOrder: i
}));

/** An IRRIGATION_SYSTEMS id. */
export type IrrigationSystemId = (typeof IRRIGATION_SYSTEMS)[number]['id'];

/** The system a new farm starts on: drip, confirmed by the client (issue #90, #54 Q10). */
export const NEW_FARM_IRRIGATION_SYSTEM: IrrigationSystemId = 'drip';

/**
 * Irrigation settings of a new farm (audit N1): drip's efficiency (0.90,
 * NEW_FARM_IRRIGATION_SYSTEM; migration 099 sets the column default to match),
 * and 10 % of the water supplied returning to the river (all of drip's
 * losses; the client's hydrologist, 2026-10-03). Only a newly created farm takes it: a saved
 * farm keeps its stored efficiency, and the run never reads this, so it is
 * not a model change.
 */
export const NEW_FARM_IRRIGATION = { irrigationEfficiency: 0.9, returnFlowFraction: 0.1 } as const;

/**
 * A new network node with every default a newly created node takes: a gauge
 * when it drains nowhere (the outflow), else a hydrological unit. Shared by
 * the Network's Add (frontend model/editor.svelte.ts newNode) and the server's
 * "start from the map" (backend delineation/start.ts), so both make the same
 * node. Only creation reads it; a run never does, so it is not a model change.
 */
export function newNetworkNode(id: string, sortOrder: number, downstreamNodeId: string | null): NetworkNode {
	return {
		id,
		name: '',
		kind: downstreamNodeId === null ? 'gauge' : 'farm',
		downstreamNodeId,
		sortOrder,
		areaKm2: 0,
		pctUpstreamToDam: 1,
		pctRunoffToDam: 0,
		damCapacityM3: 0,
		damInitialPct: 0,
		damMinPct: 0,
		divertCapacityM3Day: 0,
		// Drip (0.90, the client's default, issue #90) with half its losses returning (audit N1).
		...NEW_FARM_IRRIGATION,
		// Dam area unknown (the run estimates it), the default exponent, no seepage (audit N2).
		damAreaFullM2: null,
		damAreaExponent: DAM_AREA_EXPONENT,
		damSeepagePerDay: 0,
		// Not an other water user until its kind says so (WP-1.33), no boreholes (WP-1.34).
		...USER_DEFAULTS,
		...BOREHOLE_DEFAULTS,
		// No survey curve, no release, all seepage returning (WP-3.5).
		...DAM_STORAGE_DEFAULTS,
		// No sediment, in-service date or abstraction start: as entered for the whole run (engine 1.30.0).
		...DEVELOPMENT_DEFAULTS,
		// The dam only, no river pump (WP-3.8).
		...SUPPLY_DEFAULTS,
		// No hands-off flow, River to dam all year at the one capacity (engine 1.32.0).
		...OPERATING_DEFAULTS,
		// The crops on the dam (engine 1.65.0).
		...WATER_SOURCE_DEFAULTS,
		// No crop supply table (engine 1.73.0).
		...CROP_SUPPLY_DEFAULTS,
		// No bed losses in the reach below (engine 1.75.0).
		...REACH_LOSS_DEFAULTS,
		// No base-flow loss or gain (engine 1.86.0).
		...BASEFLOW_DEFAULTS,
		// A gauge is an EWR site until unticked (engine 1.5.0); the flag means nothing on a unit.
		ewrSite: true
	};
}

/**
 * The efficiency and return flow that replace an engine < 0.16.0 node's
 * `returnFlowPct` r (migration 006): r = 0 → e = 1, no return (bit-identical
 * results); r > 0 → e = 1 − r (at least 0.01) and all the losses return
 * (1 − e of the water supplied), so the balance (consumptive use = supplied −
 * return flow) is as before per unit supplied, and the crop is now fully
 * supplied, at 1 / (1 − r) times the abstraction.
 */
export function irrigationFromReturnFlow(r: number): { irrigationEfficiency: number; returnFlowFraction: number } {
	if (!(r > 0)) return { irrigationEfficiency: 1, returnFlowFraction: 0 };
	const e = Math.max(1 - Math.min(r, 1), 0.01);
	// r itself, all the losses (exactly, not 1 − (1 − r), which is a bit or two less); 0.99 when e was floored at 0.01.
	return { irrigationEfficiency: e, returnFlowFraction: r > 1 - e + RETURN_FLOW_SLACK ? 1 - e : r };
}

/**
 * The return flow a run uses (engine ≥ 1.71.0): the unit's r clamped to
 * [0, 1 − e], e being the efficiency the run uses (its crops' blend), since
 * only the losses can return; not a number runs as 0. run.ts irrigation warns
 * when it clamps; the readers of a saved run (verify, the farm projection)
 * take the same value.
 */
export function runReturnFlow(returnFlowFraction: number, efficiency: number): number {
	if (!Number.isFinite(returnFlowFraction)) return 0;
	const r = Math.max(returnFlowFraction, 0);
	// Float noise is not over the cap: 1 − (1 − 0.1) is 0.09999999999999998, and 10 % at 90 % is all the losses.
	return r > 1 - efficiency + RETURN_FLOW_SLACK ? 1 - efficiency : r;
}

/** How far a return flow may sit above 1 − e and still be taken as all the losses (float noise, not a value). */
export const RETURN_FLOW_SLACK = 1e-9;

/**
 * An engine 0.16.0–1.70.0 node's return flow: β, the share of the losses
 * returning, as a share of the water supplied, r = β × (1 − e) (migration
 * 197). A β or e out of range is taken as the run took it (β clamped to
 * [0, 1], e outside (0, 1] as 1).
 */
export function returnFlowFromLossReturn(lossReturnFraction: number, irrigationEfficiency: number): number {
	const b = Number.isFinite(lossReturnFraction) ? Math.min(Math.max(lossReturnFraction, 0), 1) : 0;
	const e = irrigationEfficiency > 0 && irrigationEfficiency <= 1 ? irrigationEfficiency : 1;
	return b * (1 - e);
}

/**
 * A model saved by an older engine (a project document, a run's input
 * snapshot, a workbook extract), brought to the current fields the way
 * migration 006 brings the database: a node without `irrigationEfficiency`
 * gets it from its `returnFlowPct` (irrigationFromReturnFlow), which is
 * dropped; a node without the dam evaporation fields gets their defaults
 * (area unknown, exponent 0.7, no seepage); a transfer without a priority
 * gets its position in the list (the order it ran in), no monthly rates
 * (`monthlyRateM3s` null: its one max rate in its months) and the dam source
 * (OFFTAKE_DEFAULTS: not a river off-take). Fields already
 * present are kept.
 * Pure; returns a copy.
 */
export function upgradeLegacyModel<M extends { nodes?: unknown; transfers?: unknown }>(model: M): M {
	const nodes = Array.isArray(model.nodes)
		? model.nodes.map((raw) => {
				if (!raw || typeof raw !== 'object') return raw;
				const { returnFlowPct, lossReturnFraction, ...n } = raw as Record<string, unknown>;
				// The flow-share fields engines up to 1.104.x read (b023's Hi/Lo MAP and specific shares; issue #616): dropped.
				for (const k of RETIRED_NODE_FIELDS) delete n[k];
				if (n.irrigationEfficiency === undefined || n.returnFlowFraction === undefined) {
					// Engine 0.16.0–1.70.0: β, a share of the losses (migration 197); before that, returnFlowPct (migration 006).
					if (n.irrigationEfficiency !== undefined && typeof lossReturnFraction === 'number') {
						n.returnFlowFraction ??= returnFlowFromLossReturn(lossReturnFraction, n.irrigationEfficiency as number);
					} else {
						const up = irrigationFromReturnFlow(typeof returnFlowPct === 'number' ? returnFlowPct : 0);
						n.irrigationEfficiency ??= up.irrigationEfficiency;
						n.returnFlowFraction ??= up.returnFlowFraction;
					}
				}
				// Dam evaporation and seepage (N2): unknown area, the default exponent, no seepage.
				if (n.damAreaFullM2 === undefined) n.damAreaFullM2 = null;
				n.damAreaExponent ??= DAM_AREA_EXPONENT;
				n.damSeepagePerDay ??= 0;
				// Other water users (WP-1.33): off unless set.
				if (n.userDemandM3Day === undefined) n.userDemandM3Day = USER_DEFAULTS.userDemandM3Day;
				n.userReturnPct ??= USER_DEFAULTS.userReturnPct;
				n.userPriority ??= USER_DEFAULTS.userPriority;
				// A Priority user's fixed restriction % (engine 1.86.0): none unless set.
				if (n.userRestrictionPct === undefined) n.userRestrictionPct = USER_DEFAULTS.userRestrictionPct;
				// Boreholes (WP-1.34): none unless set.
				if (n.boreholeCapacityM3Day === undefined) n.boreholeCapacityM3Day = BOREHOLE_DEFAULTS.boreholeCapacityM3Day;
				n.boreholeRule ??= BOREHOLE_DEFAULTS.boreholeRule;
				n.boreholeTriggerPct ??= BOREHOLE_DEFAULTS.boreholeTriggerPct;
				n.streamDepletionFrac ??= BOREHOLE_DEFAULTS.streamDepletionFrac;
				n.streamDepletionLagDays ??= BOREHOLE_DEFAULTS.streamDepletionLagDays;
				// Dam curve, releases and seepage destination (WP-3.5): off unless set.
				if (n.damCurve === undefined) n.damCurve = DAM_STORAGE_DEFAULTS.damCurve;
				n.damReleaseRule ??= DAM_STORAGE_DEFAULTS.damReleaseRule;
				if (n.damReleaseM3Day === undefined) n.damReleaseM3Day = DAM_STORAGE_DEFAULTS.damReleaseM3Day;
				if (n.damOutletCapacityM3Day === undefined) n.damOutletCapacityM3Day = DAM_STORAGE_DEFAULTS.damOutletCapacityM3Day;
				n.damSeepageReturnPct ??= DAM_STORAGE_DEFAULTS.damSeepageReturnPct;
				// Development over the run (engine ≥ 1.30.0): off unless set.
				for (const k of Object.keys(DEVELOPMENT_DEFAULTS) as (keyof typeof DEVELOPMENT_DEFAULTS)[]) if (n[k] === undefined) n[k] = DEVELOPMENT_DEFAULTS[k];
				// Supply rule and river pump (WP-3.8): the dam only unless set.
				n.supplyRule ??= SUPPLY_DEFAULTS.supplyRule;
				if (n.pumpCapacityM3Day === undefined) n.pumpCapacityM3Day = SUPPLY_DEFAULTS.pumpCapacityM3Day;
				n.supplyTriggerPct ??= SUPPLY_DEFAULTS.supplyTriggerPct;
				n.supplyStopPct ??= SUPPLY_DEFAULTS.supplyStopPct;
				// The crops' water source (engine ≥ 1.65.0): the dam unless set.
				n.cropWaterSource ??= WATER_SOURCE_DEFAULTS.cropWaterSource;
				if (n.cropRiverPumpM3Day === undefined) n.cropRiverPumpM3Day = WATER_SOURCE_DEFAULTS.cropRiverPumpM3Day;
				if (n.cropRiverPoolM3 === undefined) n.cropRiverPoolM3 = WATER_SOURCE_DEFAULTS.cropRiverPoolM3;
				// The crop supply table (engine ≥ 1.73.0): none unless set.
				for (const k of Object.keys(CROP_SUPPLY_DEFAULTS) as (keyof typeof CROP_SUPPLY_DEFAULTS)[]) if (n[k] === undefined) n[k] = CROP_SUPPLY_DEFAULTS[k];
				// Bed losses in the reach below (engine ≥ 1.75.0): none unless set.
				n.reachLossFrac ??= REACH_LOSS_DEFAULTS.reachLossFrac;
				if (n.reachLossMaxM3Day === undefined) n.reachLossMaxM3Day = REACH_LOSS_DEFAULTS.reachLossMaxM3Day;
				// By month (engine 1.116.0): the one value all year unless set.
				if (n.reachLossFracMonthly === undefined) n.reachLossFracMonthly = REACH_LOSS_DEFAULTS.reachLossFracMonthly;
				if (n.reachLossMaxMonthlyM3Day === undefined) n.reachLossMaxMonthlyM3Day = REACH_LOSS_DEFAULTS.reachLossMaxMonthlyM3Day;
				// A unit's base-flow loss and gain (engine 1.86.0): none unless set.
				n.baseflowLossM3Day ??= BASEFLOW_DEFAULTS.baseflowLossM3Day;
				n.baseflowGainM3Day ??= BASEFLOW_DEFAULTS.baseflowGainM3Day;
				if (n.baseflowLossMonthlyM3Day === undefined) n.baseflowLossMonthlyM3Day = BASEFLOW_DEFAULTS.baseflowLossMonthlyM3Day;
				if (n.baseflowGainMonthlyM3Day === undefined) n.baseflowGainMonthlyM3Day = BASEFLOW_DEFAULTS.baseflowGainMonthlyM3Day;
				// Hands-off flow and River to dam by month (engine ≥ 1.32.0): off unless set.
				if (n.handsOffM3Day === undefined) n.handsOffM3Day = OPERATING_DEFAULTS.handsOffM3Day;
				n.handsOffEwr ??= OPERATING_DEFAULTS.handsOffEwr;
				if (n.divertMonthlyM3Day === undefined) n.divertMonthlyM3Day = OPERATING_DEFAULTS.divertMonthlyM3Day;
				// EWR site flag (engine ≥ 1.5.0): every gauge was one.
				n.ewrSite ??= true;
				// GN 538 property area and rate (engine ≥ 1.12.0): unknown unless set.
				if (n.gaPropertyAreaHa === undefined) n.gaPropertyAreaHa = null;
				if (n.gaRateM3HaYear === undefined) n.gaRateM3HaYear = null;
				return n;
			})
		: model.nodes;
	// Transfer priority (Q18): the order the rules ran in before, as migration 006 sets it.
	// Monthly rates and the river off-take fields (engine ≥ 1.14.0): none unless set, a dam
	// transfer, as migrations 090 and 091 store them.
	const transfers = Array.isArray(model.transfers)
		? model.transfers.map((raw, i) => {
				if (!raw || typeof raw !== 'object') return raw;
				const t = raw as Record<string, unknown>;
				const missing = t.priority === undefined || t.monthlyRateM3s === undefined || Object.keys(OFFTAKE_DEFAULTS).some((k) => t[k] === undefined);
				if (!missing) return raw;
				const out: Record<string, unknown> = { ...t };
				if (out.priority === undefined) out.priority = i;
				if (out.monthlyRateM3s === undefined) out.monthlyRateM3s = null;
				for (const [k, v] of Object.entries(OFFTAKE_DEFAULTS)) if (out[k] === undefined) out[k] = v;
				return out;
			})
		: model.transfers;
	return { ...model, nodes, transfers, ...upgradeCropEfficiencies(model as { crops?: unknown; irrigationSystems?: unknown }) };
}

/**
 * Engine 0.43.0–1.71.0's crops carried their own efficiency; engine 1.72.0's
 * name a row of the project's irrigation-systems table, as migration 198 stores
 * them: each such crop gets the row with that efficiency as its default (a SABI
 * one first; a row "Imported, NN %" is added when there is none), on the
 * model's table or, without one, the defaults. A model without such a crop is
 * left as it is. An efficiency outside (0, 1] stays, for the run to warn of.
 */
function upgradeCropEfficiencies(model: { crops?: unknown; irrigationSystems?: unknown }): { crops?: unknown; irrigationSystems?: IrrigationSystemDef[] } {
	const legacy = (c: unknown): c is { irrigationEfficiency: number; irrigationSystemId?: string | null } => {
		if (!c || typeof c !== 'object') return false;
		const x = c as { irrigationEfficiency?: unknown; irrigationSystemId?: unknown };
		return typeof x.irrigationEfficiency === 'number' && x.irrigationEfficiency > 0 && x.irrigationEfficiency <= 1 && x.irrigationSystemId == null;
	};
	if (!Array.isArray(model.crops) || !model.crops.some(legacy)) return {};
	const table: IrrigationSystemDef[] = (Array.isArray(model.irrigationSystems) ? (model.irrigationSystems as IrrigationSystemDef[]) : DEFAULT_IRRIGATION_SYSTEMS).map((s) => ({ ...s }));
	const rowFor = (e: number) => {
		const hit = table.find((s) => s.efficiency === e);
		if (hit) return hit.id;
		const row: IrrigationSystemDef = { id: `imported-${e}`, name: `Imported, ${Math.round(e * 1000) / 10} %`, efficiency: e, preset: null, sortOrder: table.length };
		table.push(row);
		return row.id;
	};
	const crops = model.crops.map((c) => {
		if (!legacy(c)) return c;
		const { irrigationEfficiency, ...rest } = c;
		return { ...rest, irrigationSystemId: rowFor(irrigationEfficiency) };
	});
	return { crops, irrigationSystems: table };
}

export interface CropDef {
	id: string;
	name: string;
	/** Display order (0-based); the model doesn't depend on it. */
	sortOrder?: number;
	/** Crop factor per water-year month (Oct–Sep), 12 values. */
	cropFactor: number[];
	/**
	 * The irrigation system this crop is under by default (engine ≥ 1.72.0): a
	 * row of the project's irrigation-systems table (ProjectModel.irrigationSystems).
	 * A planting (CropArea) may name another for its unit. null / absent = the
	 * legacy `irrigationEfficiency`, else the unit's own.
	 */
	irrigationSystemId?: string | null;
	/**
	 * Engine 0.43.0–1.71.0: this crop's own efficiency, 0 < e ≤ 1. Still run
	 * (a saved run's snapshot, an older document) when no system is named;
	 * migration 198 turned each into a system. A unit's efficiency is its
	 * plantings' combined, weighted by each one's annual water requirement
	 * (./demand.ts unitIrrigationEfficiency, docs/model.md §2.3).
	 */
	irrigationEfficiency?: number | null;
}

export interface CropArea {
	nodeId: string;
	cropId: string;
	areaM2: number;
	/**
	 * The irrigation system this crop is under on this unit (engine ≥ 1.72.0):
	 * a row of ProjectModel.irrigationSystems. null / absent = the crop's
	 * default (CropDef.irrigationSystemId).
	 */
	irrigationSystemId?: string | null;
}

export interface Transfer {
	id: string;
	fromNodeId: string;
	/**
	 * The unit the water goes to, or null: outside the catchment (engine ≥
	 * 1.86.0, issue #523 B5, docs/model.md §2.6). An external rule runs as any
	 * dam rule (its months, rates, priority and the source dam's reserve) but
	 * the water leaves the model, like a demand object piped out
	 * (destination 'external'): it is counted as water leaving the catchment
	 * in the water balance (`externalTransferM3`). Only a dam rule (source
	 * 'dam') can send water out; a river off-take needs a unit to deliver to.
	 */
	toNodeId: string | null;
	/** Calendar months 1–12 in which the transfer runs. */
	months: number[];
	maxRateM3s: number;
	dailyCapM3: number | null;
	minStoragePct: number;
	enabled: boolean;
	/**
	 * Integer, lower moves first (engine ≥ 0.16.0, audit Q18). Rules of equal
	 * priority from one source dam share its water pro rata to their limits,
	 * so the list order never matters.
	 */
	priority: number;
	/**
	 * The maximum rate per water-year month (Oct–Sep), m³/s (engine ≥ 1.14.0,
	 * ./network/transferRates.ts); a month with 0 is a month the rule is off.
	 * null / absent = `maxRateM3s` in the listed `months`, as b023 has it. When
	 * set it is what runs, and `months` (the months with a rate above 0) and
	 * `maxRateM3s` (the largest rate) must agree with it (modelRuleIssues).
	 */
	monthlyRateM3s?: number[] | null;
	/**
	 * Where the rule takes its water (engine ≥ 1.14.0, docs/model.md §2.6a).
	 * 'dam' (the default; absent on every older document): from the source
	 * farm's dam, out of yesterday's storage (§2.6). 'river': a river
	 * off-take, from the flow leaving the source unit today, carried to the
	 * destination; its capacity is the month's rate × 86 400, capped by the
	 * daily cap, as a dam rule's limit. The fields below apply to 'river'
	 * only; `minStoragePct` is inert on a river rule.
	 */
	source?: TransferSource;
	/** river: a hands-off flow (m³/day) left in the river below the source before the off-take takes anything; null / absent = none. */
	handsOffM3Day?: number | null;
	/** river: also leave the EWR at the source (its cumulative requirement) in the river. Absent = false. */
	handsOffEwr?: boolean;
	/** river: conveyance losses, the share 0 ≤ l < 1 of what is taken that never arrives (lost from the catchment). Absent = 0. */
	lossPct?: number;
	/**
	 * river: the share 0 ≤ r ≤ 1 of the conveyance losses that seeps back to
	 * the river the same day (engine ≥ 1.42.0, docs/model.md §2.6a), like a
	 * dam's seepage return (`damSeepageReturnPct`). Absent = 0: every loss
	 * leaves the catchment, the conservative side for the EWR.
	 */
	lossReturnPct?: number;
	/**
	 * river: the unit whose outflow the returned seepage joins (engine ≥
	 * 1.42.0): the source itself (null / absent, the river just below the
	 * off-take) or a farm downstream of it along the river.
	 */
	lossReturnNodeId?: string | null;
	/**
	 * river: how much it takes. 'demand' (default): what the destination needs
	 * today (its demand, plus its dam's room with `topUpDam`). 'capacity': up
	 * to its capacity whatever the destination needs, like a canal that runs
	 * full; what the destination doesn't use flows on down its river.
	 * 'diversionCurve' (engine ≥ 1.113.0, docs/model.md §2.6a): a share of the
	 * river's flow at the off-take, `a · x^b` percent of it (the fields
	 * `diversion*` below), at most `diversionMaxPct` of it and at most its
	 * capacity; what the destination doesn't use flows on, as 'capacity'.
	 */
	sizing?: TransferSizing;
	/**
	 * river, sizing 'diversionCurve' (engine ≥ 1.113.0): the coefficient a of the
	 * share diverted, `a · x^b` percent of the river's flow at the off-take,
	 * x in `diversionFlowUnit`. A number > 0; null / absent on any other sizing.
	 */
	diversionCoefficient?: number | null;
	/** river, sizing 'diversionCurve': the exponent b of `a · x^b` (any finite number; below 0 the share falls as the river rises). */
	diversionExponent?: number | null;
	/**
	 * river, sizing 'diversionCurve': the most of the river's flow it diverts, a
	 * share 0 < m ≤ 1 (0.97 = 97 %), whatever the curve gives at low flows.
	 * null / absent = 1 (all of it).
	 */
	diversionMaxPct?: number | null;
	/** river, sizing 'diversionCurve': the unit x is in when the curve is read (DIVERSION_FLOW_UNITS). Required with that sizing. */
	diversionFlowUnit?: DiversionFlowUnit | null;
	/**
	 * river, sizing 'diversionCurve': which flow x is. 'modelled' (null / absent):
	 * the river leaving the source that day after the upstream use, the flow
	 * the off-take sees. 'natural': the natural runoff of the source and every
	 * unit upstream of it that day, before any use. Either way the share is
	 * taken of the modelled flow at the off-take.
	 */
	diversionFlowBasis?: DiversionFlowBasis | null;
	/**
	 * river, sizing 'diversionCurve': a curve per water-year month (Oct–Sep,
	 * engine ≥ 1.114.0, docs/model.md §2.6a *A maximum or a formula by month*).
	 * Each entry is that month's curve (its own a, b and largest share; the
	 * unit and basis are the rule's `diversionFlowUnit` and
	 * `diversionFlowBasis`), or null: a month that takes up to its rate, as a
	 * capacity-sized rule. The month's rate stays the canal's capacity in a
	 * formula month. null / absent = the one curve above (`diversionCoefficient`
	 * …) in every month, as engine 1.113.0 ran it; when set, those three are
	 * null (modelRuleIssues).
	 */
	monthlyDiversion?: (MonthDiversion | null)[] | null;
	/** river: what is left once the destination's demand is met tops up its dam (true) or flows on below it (false, the default). */
	topUpDam?: boolean;
	/**
	 * Where the water goes, split between one to five destinations (engine ≥
	 * 1.114.0, docs/model.md §2.6 *Split between destinations*): each a unit
	 * (or null, outside the catchment: a dam rule only) and its share 0 < pct ≤
	 * 1, the shares adding up to 1, no destination twice and none the source.
	 * null / absent = all of it to `toNodeId`, as every rule before. When set,
	 * `toNodeId` is the first destination's (kept in step, as `months` with
	 * monthly rates, so an older reader sees where most rules go). The rule
	 * runs as one rule per destination, each with that share of its capacity
	 * (and of a curve's share of the river); ./network/transferSplits.ts.
	 */
	destinations?: TransferDestination[] | null;
}

/** One destination of a split transfer (engine ≥ 1.114.0): a unit, or null (outside the catchment), and its share 0 < pct ≤ 1. */
export interface TransferDestination {
	nodeId: string | null;
	pct: number;
}

/** A month's diversion curve (engine ≥ 1.114.0): `coefficient · x^exponent` percent of the river, at most `maxPct` (0 < m ≤ 1; null = 1). */
export interface MonthDiversion {
	coefficient: number;
	exponent: number;
	maxPct: number | null;
}

export const TRANSFER_SOURCES = ['dam', 'river'] as const;
export type TransferSource = (typeof TRANSFER_SOURCES)[number];
export const TRANSFER_SIZINGS = ['demand', 'capacity', 'diversionCurve'] as const;
export type TransferSizing = (typeof TRANSFER_SIZINGS)[number];
/**
 * The units a diversion-curve off-take's curve reads the river's flow in (engine ≥
 * 1.113.0), and how many m³/day one of each is.
 */
export const DIVERSION_FLOW_UNITS = ['L/s', 'm3/s', 'm3/day', 'Ml/day'] as const;
export type DiversionFlowUnit = (typeof DIVERSION_FLOW_UNITS)[number];
export const DIVERSION_FLOW_UNIT_M3_DAY: Readonly<Record<DiversionFlowUnit, number>> = { 'L/s': 86.4, 'm3/s': 86_400, 'm3/day': 1, 'Ml/day': 1_000 };
/** Which flow a diversion-curve off-take's curve reads (engine ≥ 1.113.0): the modelled river at the off-take, or the natural flow there. */
export const DIVERSION_FLOW_BASES = ['modelled', 'natural'] as const;
export type DiversionFlowBasis = (typeof DIVERSION_FLOW_BASES)[number];

/** What a transfer without the river off-take fields (engine < 1.14.0) runs as: a dam transfer. */
export const OFFTAKE_DEFAULTS = {
	source: 'dam',
	handsOffM3Day: null,
	handsOffEwr: false,
	lossPct: 0,
	sizing: 'demand',
	topUpDam: false,
	// Canal seepage back to the river (engine ≥ 1.42.0): none returns unless set.
	lossReturnPct: 0,
	lossReturnNodeId: null,
	// A diversion-curve off-take's curve (engine ≥ 1.113.0): none unless sized by a share of the flow.
	diversionCoefficient: null,
	diversionExponent: null,
	diversionMaxPct: null,
	diversionFlowUnit: null,
	diversionFlowBasis: null
} as const;

export interface ProjectModel {
	nodes: NetworkNode[];
	crops: CropDef[];
	cropAreas: CropArea[];
	transfers: Transfer[];
	/**
	 * The project's irrigation systems (engine ≥ 1.72.0): the table crops and
	 * plantings name their system from. Absent = DEFAULT_IRRIGATION_SYSTEMS.
	 */
	irrigationSystems?: IrrigationSystemDef[];
	/** Land-cover patches that reduce runoff (engine ≥ 0.24.0, WP-1.35). Absent on older documents = none. */
	landCover?: LandCoverPatch[];
	/**
	 * Individual boreholes on farms and other users (engine ≥ 0.36.0, WP-3.9,
	 * docs/model.md §2.7d): each with its own capacity, annual cap, supply
	 * mode, target and depletion factor. Absent on older documents = none.
	 * They add to a node's combined borehole capacity (WP-1.34), if it has one.
	 */
	boreholes?: Borehole[];
	/**
	 * Demand objects on units (engine ≥ 1.7.0, issue #54 item 2b,
	 * docs/model.md §2.7f): a town's, a household's, livestock's or any other
	 * demand that isn't a crop, added to the unit's crop demand and supplied
	 * from the same dam, river pump and boreholes. Absent on older documents = none.
	 */
	demandObjects?: DemandObject[];
	/**
	 * Registered and licensed water-use volumes (engine ≥ 1.18.0, issue #72,
	 * docs/allocations.md): what settings.allocationMode caps or scales a run
	 * to, and what RunSummary.allocations compares its use with. Not part of
	 * the model document: the backend adds the project's allocations to a
	 * run's input (no names, only what the engine reads). Absent = none.
	 */
	allocations?: AllocationEntry[];
}

/**
 * What a demand object is for (issue #54 item 2b), the client's register
 * categories. It sets the defaults a new one gets and how it reads; the
 * engine treats every category alike.
 */
export const DEMAND_OBJECT_CATEGORIES = ['domestic', 'municipal', 'industrial', 'livestock', 'irrigation', 'external', 'other'] as const;
export type DemandObjectCategory = (typeof DEMAND_OBJECT_CATEGORIES)[number];

/**
 * The parts of a unit's demand a restriction can cut on its own (engine ≥
 * 1.45.0, issue #123, DWS's % restrictions per category): its crop water
 * requirement, or its demand objects of one category.
 */
export const DEMAND_PARTS = ['crops', ...DEMAND_OBJECT_CATEGORIES] as const;
export type DemandPart = (typeof DEMAND_PARTS)[number];

/**
 * One dated demand factor on a node (engine ≥ 1.82.0, issue #514,
 * NetworkNode.demandFactorWindows): `factor` per water-year month (Oct–Sep,
 * 12 values) on the days `from`–`to` (inclusive ISO dates; each open when
 * absent); `part` limits it to that part of a unit's demand.
 */
export interface DemandFactorWindow {
	from?: string;
	to?: string;
	factor: number[];
	part?: DemandPart;
}

/**
 * One level of the drought restriction rule (engine ≥ 1.54.0, WP-3.8,
 * docs/model.md §2.7i): chosen on a review date when the total farm dam
 * storage is below `belowPct` of the total capacity (and above the next,
 * deeper level's), it cuts each part of a unit's demand by `cuts[part]`
 * (0–1; 0.3 = 30 % less). An absent part is not cut.
 */
export interface DroughtRestrictionLevel {
	/** Its name in the results ("Level 1", "Severe"); optional. */
	label?: string;
	/** Storage share (0 < x ≤ 1) below which the level applies. Deeper levels have lower shares. */
	belowPct: number;
	/** Cut per part of demand, a fraction 0–1; a deeper level cuts each part at least as much. */
	cuts: Partial<Record<DemandPart, number>>;
}

/**
 * The drought restriction rule (engine ≥ 1.54.0, WP-3.8, docs/model.md
 * §2.7i; settings.droughtRestriction): its review and lift dates as a
 * month and day ("MM-DD", never 29 February) and its levels, mildest
 * first. On a review date the level is decided from the storage at the
 * start of the day and holds until the next review or lift date; on a
 * lift date any restriction ends.
 */
export interface DroughtRestrictionRule {
	reviewDates: string[];
	/** Dates a restriction ends (e.g. the day after the season end); absent = only the reviews change the level. */
	liftDates?: string[];
	levels: DroughtRestrictionLevel[];
	/** Where the levels come from (a WUA decision, the review triggers of an outlook); optional. */
	source?: string;
	/**
	 * Which storage the level reads (engine ≥ 1.54.0): 'total' (the default,
	 * absent) every farm dam's, Σ storage ÷ Σ capacity, one level for every
	 * unit; 'dams' the farm dams in `damNodeIds` only, one level for every
	 * unit; 'own' each unit its own dam's, a level per unit (a unit without a
	 * dam isn't restricted by storage).
	 */
	basis?: DroughtRestrictionBasis;
	/** The farm dams 'dams' reads (node ids); only with that basis. */
	damNodeIds?: string[];
	/** The units the rule cuts (farm node ids); absent = every unit. */
	nodeIds?: string[];
	/**
	 * A second trigger (engine ≥ 1.54.0): on a review day, when the EWR at
	 * `siteNodeId` (null = the outlet; else a gauge) wasn't met the day before
	 * (known at the start of the review day), the level is at least `level`
	 * (1 = the first level).
	 */
	ewrTrigger?: { siteNodeId: string | null; level: number };
}

/** The storage a drought restriction rule reads (engine ≥ 1.54.0; DroughtRestrictionRule.basis). */
export const DROUGHT_RESTRICTION_BASES = ['total', 'dams', 'own'] as const;
export type DroughtRestrictionBasis = (typeof DROUGHT_RESTRICTION_BASES)[number];

/** Each category in plain words (the node form, run results). */
export const DEMAND_OBJECT_CATEGORY_LABEL: Record<DemandObjectCategory, string> = {
	domestic: 'Domestic',
	municipal: 'Municipal (town)',
	industrial: 'Industrial',
	livestock: 'Livestock',
	irrigation: 'Irrigation (not from crops)',
	external: 'External (piped out)',
	other: 'Other'
};

/**
 * How a demand object's volume is given (docs/model.md §2.7f):
 * 'monthly' — m³/day per water-year month (a meter record, a reconciliation
 *   strategy's AADD, a workbook's typed-over demand);
 * 'perUnit' — a count (people, head of livestock, stands) × litres per unit
 *   per day, grossed up for distribution losses, × a monthly profile.
 */
export const DEMAND_OBJECT_SIZINGS = ['monthly', 'perUnit'] as const;
export type DemandObjectSizing = (typeof DEMAND_OBJECT_SIZINGS)[number];

/**
 * The unit a 'monthly' demand object's demand is entered and shown in (engine
 * ≥ 1.72.0), besides m³/day: litres or cubic metres a second. Display only:
 * the model keeps `monthlyM3Day` in m³/day, and a run never reads this.
 */
export const DEMAND_MONTHLY_UNITS = ['ls', 'm3s'] as const;
export type DemandMonthlyUnit = (typeof DEMAND_MONTHLY_UNITS)[number];
/** Shown = stored m³/day × this (1 l/s = 86.4 m³/day). */
export const DEMAND_MONTHLY_UNIT_SCALE: Record<DemandMonthlyUnit, number> = { ls: 1000 / 86_400, m3s: 1 / 86_400 };
export const DEMAND_MONTHLY_UNIT_LABEL: Record<DemandMonthlyUnit, string> = { ls: 'l/s', m3s: 'm³/s' };

/**
 * Where a demand object's number comes from (engine ≥ 1.56.0, issue #54 Q11,
 * confirmed in issue #90; docs/model.md §2.7f), best first: the client's
 * rule is meter records where they exist, else the reconciliation
 * strategy's AADD, else population × litres per person per day.
 * 'meter' — metered abstraction (sized 'monthly');
 * 'aadd' — a reconciliation strategy's annual average daily demand (sized 'monthly');
 * 'perCapita' — a count × a norm in litres per person (or head) per day (sized 'perUnit');
 * 'other' — anything else (a licence, an estimate, a workbook's typed-over demand), either sizing.
 */
export const DEMAND_OBJECT_SOURCES = ['meter', 'aadd', 'perCapita', 'other'] as const;
export type DemandObjectSource = (typeof DEMAND_OBJECT_SOURCES)[number];

/** Each source in plain words (the node form, run results, the summary CSV). */
export const DEMAND_OBJECT_SOURCE_LABEL: Record<DemandObjectSource, string> = {
	meter: 'Meter records',
	aadd: 'Strategy AADD',
	perCapita: 'Per-capita norm',
	other: 'Other'
};

/**
 * The sizing a source fixes (the volume is derived that way): a meter
 * record and an AADD are an abstraction in m³/day ('monthly'), a per-capita
 * norm is count × litres ('perUnit'); 'other' fixes none.
 */
export const DEMAND_OBJECT_SOURCE_SIZING: Record<DemandObjectSource, DemandObjectSizing | null> = {
	meter: 'monthly',
	aadd: 'monthly',
	perCapita: 'perUnit',
	other: null
};

/**
 * When a demand object is supplied against the unit's crops on a short day
 * (docs/model.md §2.7f): 'first' before them, 'shared' pro rata with them,
 * 'last' after them. Within one class, objects go by their rank (engine ≥
 * 1.64.0, DemandObject.rank), and objects of one rank share pro rata.
 */
export const DEMAND_OBJECT_PRIORITIES = ['first', 'shared', 'last'] as const;
export type DemandObjectPriority = (typeof DEMAND_OBJECT_PRIORITIES)[number];
/** The highest rank a demand object takes within its priority class (engine ≥ 1.64.0, DemandObject.rank). */
export const DEMAND_OBJECT_MAX_RANK = 99;

/**
 * Where a demand object's water ends up: 'internal' — used in the catchment,
 * its return share goes back to the river below the unit the same day;
 * 'external' — piped out of the catchment, so none of it comes back.
 */
export const DEMAND_OBJECT_DESTINATIONS = ['internal', 'external'] as const;
export type DemandObjectDestination = (typeof DEMAND_OBJECT_DESTINATIONS)[number];

/**
 * Which days a demand object's schedule window covers (engine ≥ 1.17.0,
 * docs/model.md §2.7f): 'always' every day (with weekdays, a weekly
 * pattern); 'yearly' a calendar span each year, `from`–`to` as MM-DD,
 * wrapping the year end when `from` is later; 'range' once, `from`–`to` as
 * YYYY-MM-DD; 'easter' `easterFrom`–`easterTo` days from Easter Sunday
 * (−2 Good Friday, +1 Family Day). Every bound is inclusive.
 */
export const DEMAND_SCHEDULE_SPANS = ['always', 'yearly', 'range', 'easter'] as const;
export type DemandScheduleSpan = (typeof DEMAND_SCHEDULE_SPANS)[number];

/**
 * One window of a demand object's schedule: on the days it covers, the
 * object's demand is its month's demand × `factor` (0 = off). Set by date,
 * never by river flow (issue #90 Q12). The later of two overlapping windows
 * wins; a day no window covers runs at 1.
 */
export interface DemandScheduleWindow {
	/** What it is, e.g. "Weekends" or "Christmas shutdown"; may be empty. */
	label: string;
	span: DemandScheduleSpan;
	/** 'yearly': MM-DD; 'range': YYYY-MM-DD; null otherwise. */
	from: string | null;
	to: string | null;
	/** 'easter': whole days from Easter Sunday; null otherwise. */
	easterFrom: number | null;
	easterTo: number | null;
	/** ISO weekdays it covers (1 = Monday … 7 = Sunday); null = every day. */
	weekdays: number[] | null;
	/** × the demand on those days, 0–10; 0 = off. */
	factor: number;
}

export interface DemandObject {
	id: string;
	/** The unit (a farm node) whose water supplies it. */
	nodeId: string;
	name: string;
	category: DemandObjectCategory;
	sizing: DemandObjectSizing;
	/** 'monthly': abstraction demand, m³/day per water-year month (Oct–Sep); null under 'perUnit'. */
	monthlyM3Day: number[] | null;
	/** 'monthly': the unit it is entered and shown in, l/s or m³/s (display only); null or absent = m³/day. */
	monthlyUnit?: DemandMonthlyUnit | null;
	/** 'perUnit': how many (people, head, stands); null under 'monthly'. */
	count: number | null;
	/** 'perUnit': litres per unit per day at the tap or trough; null under 'monthly'. */
	litresPerUnitDay: number | null;
	/** 'perUnit': distribution losses as a share (0 ≤ l < 1) of what is abstracted: abstraction = use ÷ (1 − l). */
	lossPct: number;
	/** 'perUnit': a factor per water-year month (Oct–Sep) on the daily use, e.g. holiday peaks; null = 1 every month. */
	monthlyFactor: number[] | null;
	/** Share (0–1) of what it is supplied that returns to the river below the unit the same day (treated wastewater). 0 when external. */
	returnPct: number;
	priority: DemandObjectPriority;
	/**
	 * Its place within its priority class (engine ≥ 1.64.0, issue #343,
	 * docs/model.md §2.7f): of a unit's 'first' objects, rank 1 is supplied
	 * before rank 2, and so on; likewise its 'last' objects, after the crops.
	 * Equal ranks share pro rata. A whole number ≥ 1; null or absent = 1,
	 * so every object saved before it runs as it did. Ignored on a 'shared'
	 * object, which always shares with the crops. Together the classes and
	 * ranks give the unit's numbered supply order (supplyOrder).
	 */
	rank?: number | null;
	destination: DemandObjectDestination;
	/** false = kept on record but not modelled (no demand, no results). */
	enabled: boolean;
	/**
	 * Date windows with a factor on its daily demand (engine ≥ 1.17.0): 0 =
	 * off that day, so no supply and no return. Null or absent = every day
	 * at its month's demand.
	 */
	schedule?: DemandScheduleWindow[] | null;
	/**
	 * The people it serves, for the basic-needs floor (engine ≥ 1.44.0, issue
	 * #123, docs/model.md §2.7f): a domestic or municipal object is never cut
	 * below population × 25 litres per person per day by a restriction.
	 * Null or absent = a `perUnit` object's count; a `monthly` one without it
	 * has no floor. Read only for the BASIC_NEEDS_CATEGORIES.
	 */
	population?: number | null;
	/**
	 * Where its number comes from, by rule (engine ≥ 1.56.0, issue #54 Q11,
	 * docs/model.md §2.7f): 'meter', 'aadd', 'perCapita' or 'other', each
	 * with the sizing DEMAND_OBJECT_SOURCE_SIZING gives it. Null or absent =
	 * not recorded (every object saved before it); the run is the same.
	 */
	source?: DemandObjectSource | null;
	/**
	 * Where its water comes from (engine ≥ 1.65.0, issue #344, docs/model.md
	 * §2.7j): 'dam' (null or absent, every object saved before it) — the
	 * unit's dam side under its supply rule; 'river' — a river abstraction of
	 * its own beside the dam, with the pump `riverPumpM3Day` and the pool
	 * `riverPoolM3`.
	 */
	waterSource?: WaterSource | null;
	/** Its river pump capacity, m³/day, under 'river'; null / absent = no limit (the run warns); 0 = no pump. */
	riverPumpM3Day?: number | null;
	/** A pool at its river pump, m³ (starts full; storage only from engine 1.86.0: no rain, no evaporation); null / absent / 0 = none. Read only under 'river'. */
	riverPoolM3?: number | null;
	/** The detail of where the number comes from (which meter, which strategy and year, which norm), for the report. */
	note: string;
}

/**
 * The categories a basic-needs floor protects (engine ≥ 1.44.0, issue #123):
 * people's water, the NWA's basic human needs. The floor is
 * DEMAND_NORMS.basicLitresPerPersonDay (25 l per person per day, the Free
 * Basic Water level) × the object's population.
 */
export const BASIC_NEEDS_CATEGORIES: readonly DemandObjectCategory[] = ['domestic', 'municipal'];

/**
 * Sizing norms for a new per-unit demand object (issue #54, 2b research,
 * docs/model.md §2.7f): the Red Book §J (CSIR 2005) house connection of
 * 230 l per person per day, and KZN DARD livestock needs (cattle 40–50 l per
 * head per day). Starting points for the modeller, never applied silently.
 */
export const DEMAND_NORMS = {
	litresPerPersonDay: 230,
	basicLitresPerPersonDay: 25,
	litresPerCattleDay: 45
} as const;

/** A new demand object's fields by category (the node form's Add demand), from the 2b research table. */
export function newDemandObjectDefaults(category: DemandObjectCategory): Pick<DemandObject, 'sizing' | 'litresPerUnitDay' | 'lossPct' | 'returnPct' | 'priority' | 'destination'> {
	switch (category) {
		case 'domestic':
			return { sizing: 'perUnit', litresPerUnitDay: DEMAND_NORMS.litresPerPersonDay, lossPct: 0, returnPct: 0, priority: 'first', destination: 'internal' };
		case 'municipal':
			return { sizing: 'monthly', litresPerUnitDay: null, lossPct: 0, returnPct: 0.5, priority: 'first', destination: 'internal' };
		case 'livestock':
			return { sizing: 'perUnit', litresPerUnitDay: DEMAND_NORMS.litresPerCattleDay, lossPct: 0, returnPct: 0, priority: 'shared', destination: 'internal' };
		case 'external':
			return { sizing: 'monthly', litresPerUnitDay: null, lossPct: 0, returnPct: 0, priority: 'shared', destination: 'external' };
		default:
			return { sizing: 'monthly', litresPerUnitDay: null, lossPct: 0, returnPct: 0, priority: 'shared', destination: 'internal' };
	}
}

/**
 * When an individual borehole runs (WP-3.9, docs/model.md §2.7d):
 * 'none' — never (kept on record, e.g. a borehole not equipped);
 * 'supplemental' — only for the demand the dam and river leave unmet;
 * 'primary' — first, before the dam and river;
 * 'emergency' — supplemental, but only while the farm dam holds less than
 *   `emergencyBelowPct` of its capacity at the start of the day (farms with a dam only).
 */
export const BOREHOLE_MODES = ['none', 'supplemental', 'primary', 'emergency'] as const;
export type BoreholeMode = (typeof BOREHOLE_MODES)[number];

/**
 * Where an individual borehole's water goes (WP-3.9): 'direct' to the crop or
 * user (part of supplied), or 'dam' into the farm dam (farms with a dam only),
 * from which irrigation then draws.
 */
export const BOREHOLE_TARGETS = ['direct', 'dam'] as const;
export type BoreholeTarget = (typeof BOREHOLE_TARGETS)[number];

/**
 * The GN 538 (2016) general authorisation's upper limit on groundwater taken
 * per property, m³ per year (roadmap WP-3.9, [GA538]). What a property may
 * take under the GA depends on its size and where it is; this is the ceiling,
 * shown beside modelled use for context. The app never decides legality.
 */
export const GA538_GROUNDWATER_LIMIT_M3_YEAR = 40_000;

/**
 * The abstraction rates of GN 538 (2016) Table 2 (Appendix B), m³ per ha of
 * property per year. Each quaternary catchment is listed under one of them;
 * the property's GA volume is its size × that rate, capped at
 * GA538_GROUNDWATER_LIMIT_M3_YEAR (engine ≥ 1.12.0, docs/model.md §2.7d). The
 * app doesn't carry the quaternary → rate schedule: the gazette's table is a
 * scanned list of ranges, and a mis-read row would give a wrong legal
 * number, so the modeller looks the rate up and enters it.
 */
export const GA538_GROUNDWATER_RATES = [0, 45, 75, 150, 275, 400] as const;
export type Ga538Rate = (typeof GA538_GROUNDWATER_RATES)[number];

/**
 * A borehole whose stream depletion share is at least this (0–1) most likely
 * draws on an alluvial aquifer connected to the stream, which GN 538 counts
 * as a surface water resource, not groundwater: the run warns that the
 * groundwater GA may not cover it (engine ≥ 1.12.0). A judgement, pending the
 * hydrologist (issue #46 item 7).
 */
export const GA538_ALLUVIAL_DEPLETION_FRAC = 0.8;

/** Whether `v` is one of the GN 538 Table 2 rates. */
export const isGa538Rate = (v: unknown): v is Ga538Rate => typeof v === 'number' && (GA538_GROUNDWATER_RATES as readonly number[]).includes(v);

/**
 * A node's GN 538 groundwater volume, m³/a (engine ≥ 1.12.0): min(property
 * area ha × Table 2 rate, 40 000). `basis` 'property' when both are known
 * (a valid area ≥ 0 and one of the six rates); otherwise the 40 000 ceiling
 * with `basis` 'ceiling'. Context only, never a decision on legality.
 */
export function ga538VolumeM3(n: Pick<NetworkNode, 'gaPropertyAreaHa' | 'gaRateM3HaYear'>): { limitM3: number; basis: 'property' | 'ceiling' } {
	const a = n.gaPropertyAreaHa;
	const r = n.gaRateM3HaYear;
	if (typeof a === 'number' && Number.isFinite(a) && a >= 0 && isGa538Rate(r)) return { limitM3: Math.min(a * r, GA538_GROUNDWATER_LIMIT_M3_YEAR), basis: 'property' };
	return { limitM3: GA538_GROUNDWATER_LIMIT_M3_YEAR, basis: 'ceiling' };
}

export interface Borehole {
	id: string;
	/** The farm or other user it supplies. */
	nodeId: string;
	/** A label, e.g. the borehole number on the geohydrology report. */
	name: string;
	/** Most it can pump per day, m³/day (the specialist's sustainable yield). */
	capacityM3Day: number;
	/** Most it may pump in a water year (Oct–Sep), m³; null = no annual cap. */
	annualCapM3: number | null;
	mode: BoreholeMode;
	/** 'emergency' only: it runs while the dam holds less than this fraction (0–1) of its capacity at the start of the day. */
	emergencyBelowPct: number;
	target: BoreholeTarget;
	/** Share d (0–1) of what it pumps that is eventually taken from the river at its node (the node's lag applies). */
	depletionFactor: number;
}

/**
 * Land cover that uses more water than the natural vegetation it replaced
 * (engine ≥ 0.24.0, WP-1.35, docs/model.md §2.5a): invasive alien trees and
 * commercial forestry (a streamflow reduction activity under the National
 * Water Act). Each class's reductions are the share of the patch's runoff it
 * removes at full (100 %) condensed cover: `lowFlow` on the part of each day's
 * flow up to the unit's low-flow threshold (its natural flow exceeded 75 % of
 * the days), `mar` on the part above it. The defaults are indicative, from the
 * shape of the South African afforestation reduction curves at maturity
 * (Scott & Smith 1997: eucalypts reduce total flow more than pines, and low
 * flows proportionally more than total flow) and Le Maitre et al. (2016) for
 * invasive plants (riparian invasions × 1.5 of the dryland reduction); the
 * hydrologist confirms or overrides them per patch.
 */
export const LAND_COVER_CLASSES = [
	{ id: 'eucalyptus', label: 'Eucalyptus plantation (mature)', mar: 0.75, lowFlow: 0.9 },
	{ id: 'pine', label: 'Pine plantation (mature)', mar: 0.4, lowFlow: 0.55 },
	{ id: 'invasive', label: 'Invasive alien trees, dryland (wattle, pine, eucalypt)', mar: 0.5, lowFlow: 0.6 },
	{ id: 'invasiveRiparian', label: 'Invasive alien trees, riparian', mar: 0.75, lowFlow: 0.9 },
	{ id: 'other', label: 'Other (enter its reductions)', mar: 0, lowFlow: 0 }
] as const;
export type LandCoverClass = (typeof LAND_COVER_CLASSES)[number]['id'];

/** Where the indicative class reductions come from, shown next to them. */
export const LAND_COVER_DEFAULTS_SOURCE =
	'indicative, after Scott & Smith (1997) reduction curves at maturity and Le Maitre et al. (2016); confirm per catchment';

export interface LandCoverPatch {
	id: string;
	/** The farm (hydrological unit) the patch lies in. */
	nodeId: string;
	coverClass: LandCoverClass;
	/** Area of the patch, km². */
	areaKm2: number;
	/** Condensed (canopy) cover of the patch, 0–1: 1 = a closed stand. Its effective area is areaKm2 × density. */
	densityPct: number;
	/** Reductions overriding the class's (each 0–1 at full cover); null = the class defaults. */
	factors: { mar: number; lowFlow: number } | null;
}

/**
 * How an upload of sub-daily readings was added up into days
 * (time_series.day_boundary, 033_series_day_boundary.sql, issue #40 (b)):
 * '08:00' = 08:00 to 08:00, booked to the day it starts (the manual-gauge
 * convention); '00:00' = midnight to midnight.
 */
export const DAY_BOUNDARIES = ['00:00', '08:00'] as const;
export type DayBoundary = (typeof DAY_BOUNDARIES)[number];

/** A daily series: values[i] is the value on startDate + i days; null = missing. */
export interface DailySeries {
	startDate: string;
	values: (number | null)[];
	/**
	 * The product and version the values come from (time_series.product /
	 * product_version, 032_series_provenance.sql); null = not recorded, absent
	 * = not known here. The model never reads it: a run records it in its input
	 * snapshot, for the run comparison and the fit record's forcing (and a unit's
	 * IMERG's, in its satellite summary, for the run's data credits).
	 */
	provenance?: SeriesProvenance | null;
	/**
	 * Where the values came from and the unit they were given in
	 * (time_series.source / source_unit / source_unit_factor,
	 * 107_series_source.sql); null = none recorded, absent = not known here.
	 * The model never reads it: a run records it in its input snapshot, for
	 * the run comparison and the fit record.
	 */
	origin?: SeriesOrigin | null;
	/**
	 * The stored series' id (time_series.id), set by the backend on every
	 * series it reads and kept by a run's input snapshot (engine ≥ 1.102.0,
	 * issue #611). The model reads it only to match the settings that name a
	 * record by its id: settings.flowMissing and settings.rainStations
	 * .unreliable on a record that isn't a station (./recordPeriods.ts), and
	 * settings.checksKept. Absent = matches none of them.
	 */
	seriesId?: string | null;
}

export interface SeriesMeta {
	id: string;
	kind: string;
	name: string;
	unit: string;
	startDate: string;
	length: number;
	/** ISO timestamp of the last upload/merge that changed the values. */
	updatedAt?: string;
	/**
	 * The last day with a value (null: every day is blank): how far the data
	 * reaches, where startDate + length − 1 counts the blank days a logger's
	 * "no reading" stores. Absent from older clients' fixtures.
	 */
	lastValueDate?: string | null;
	/** Sub-daily readings added up into days in this window (033_series_day_boundary.sql); null = daily values as uploaded. */
	dayBoundary?: DayBoundary | null;
	/** What the values are (032_series_provenance.sql): e.g. CHIRPS / 2.0; null = not recorded. */
	product?: string | null;
	productVersion?: string | null;
	/** Where the values came from: a station, agency, file or feed (107_series_source.sql); null = not recorded. */
	source?: string | null;
	/** The unit the values were given in and the factor that converted them to `unit` (107); both null = not recorded. */
	sourceUnit?: string | null;
	sourceUnitFactor?: number | null;
	/** A data feed is backfilling a confirmed replacement of this series; its values stay as they are until it swaps in (feed_stage, 032). */
	rebuilding?: boolean;
	/**
	 * The data feed that wrote days of this series (time_series.feed_id,
	 * 031_feed_days.sql): its source ('chirps', 'chirps_gefs', 'dws', 'ecmwf_ens', 'agera5_et0') and how
	 * many of the series' days are still the feed's own; null = none (or the
	 * reader can't see the project's feeds), absent = not known here.
	 */
	feed?: { source: string; days: number } | null;
	/**
	 * The days a person typed in by hand (time_series.hand_days,
	 * 212_series_hand_days.sql), as inclusive [from, to] date pairs in date
	 * order; null = none, absent = not known here. A data feed or API key never
	 * writes over them; an upload or paste that writes a day releases it.
	 */
	handDays?: [string, string][] | null;
	/**
	 * A flow record's site (084_gauge_records, engine ≥ 1.4.0): the gauge node
	 * it was measured at; null / absent = the outlet. Only the plausibility
	 * checks read a gauge's record.
	 */
	siteNodeId?: string | null;
	/**
	 * A rainfall station's details (issue #553, 238_rain_stations.sql): only on
	 * a catchment rain series (`rain_catchment_mm`, no site). A station is a
	 * project-level rain record any unit may be assigned to; null / absent =
	 * none recorded.
	 */
	station?: RainStationMeta | null;
}

/** SeriesMeta.station: a rainfall station's MAP and where it came from, and optionally where it stands (WGS84 degrees, both or neither). */
export interface RainStationMeta {
	mapMm: number | null;
	mapSource: string | null;
	lat: number | null;
	lon: number | null;
}

const isCoord = (v: unknown, limit: number): boolean => typeof v === 'number' && Number.isFinite(v) && v >= -limit && v <= limit;

/**
 * Why a rainfall station's details can't be used, or null (issue #553): its
 * MAP as mapMmError (none is fine; one needs a number in range and its
 * source), and its coordinates both or neither, latitude −90 to 90 and
 * longitude −180 to 180 degrees. The API's schema and the form apply it.
 */
export function rainStationError(station: RainStationMeta): string | null {
	if (station === null || typeof station !== 'object' || Array.isArray(station)) return 'not a rainfall station';
	const map = mapMmError(station.mapMm, station.mapSource);
	if (map) return map;
	const hasLat = station.lat !== null && station.lat !== undefined;
	const hasLon = station.lon !== null && station.lon !== undefined;
	if (hasLat !== hasLon) return 'a station’s coordinates need both a latitude and a longitude, or neither';
	if (hasLat && !isCoord(station.lat, 90)) return 'latitude must be a number from −90 to 90 degrees';
	if (hasLon && !isCoord(station.lon, 180)) return 'longitude must be a number from −180 to 180 degrees';
	return null;
}

// ---------------------------------------------------------------------------
// Engine I/O contract — runModel(input: ModelInput): ModelOutput.
// ---------------------------------------------------------------------------

export interface ModelInput {
	/** Raw project settings; the engine merges them over defaultProjectSettings(). */
	settings: Partial<ProjectSettings> & Record<string, unknown>;
	model: ProjectModel;
	/**
	 * Keyed by SeriesKind; only the first series of each kind is used. A gauge
	 * node's own observed records (engine ≥ 1.4.0) are keyed GaugeSeriesKey,
	 * and a land unit's own rain (issue #482) UnitRainSeriesKey.
	 */
	series: Partial<Record<SeriesKind, DailySeries>> & { [key: GaugeSeriesKey]: DailySeries } & { [key: UnitRainSeriesKey]: DailySeries } & { [key: UnitForecastSeriesKey]: DailySeries } & { [key: StationSeriesKey]: DailySeries } & { [key: ImergSeriesKey]: DailySeries } & { [key: UnitImergSeriesKey]: DailySeries } & { rain_era5l_mm?: DailySeries };
	/**
	 * Where the forecast rain (`rain_forecast_mm`) came from (engine ≥ 1.85.0,
	 * docs/model.md §2.4h): 'chirps_gefs' when a CHIRPS-GEFS feed wrote every
	 * forecast day, so under per-unit rain each unit's forecast days take its
	 * own CHIRPS level (the reference factor × k_unit, its MAP factor or the
	 * §2.4b factors), as its CHIRPS history does. Absent, null or 'other' (an
	 * upload, maybe already at gauge level): the forecast × the unit's gauge
	 * MAP ratio, as before. 'ecmwf_ens' (issue #604 R4-E: an ECMWF ENS feed
	 * wrote every forecast day) runs as 'other' does; it only names the
	 * source, so the report credits ECMWF.
	 */
	forecastRainSource?: 'chirps_gefs' | 'ecmwf_ens' | 'other' | null;
	/**
	 * The series of a kind the run read, by name, and the others of that kind
	 * it didn't (engine ≥ 1.90.0, issue #561, docs/model.md § Which CHIRPS
	 * series the run reads): set by the backend for the outlet's CHIRPS and
	 * each land unit's own, where there is more than one. A run reads the
	 * first series of each kind by name, so a new series can take over unseen;
	 * the run warns when another spans more of the run than the one it read.
	 * Only a warning reads it.
	 */
	seriesChoice?: SeriesChoice | null;
	/** Every rainfall station by series id (issue #553, engine ≥ 1.91.0); read only under settings.rainStations. Its records are series[stationSeriesKey(id)]. */
	stations?: RainStationInputs | null;
	/**
	 * The EWR split's period and shares to apply instead of working them out (engine ≥ 1.105.0, issue #615,
	 * ./network/ewrSplit.ts): a seasonal outlook's re-run member takes its base run's (ewrSplitPinOf), as a member
	 * resumed from a snapshot takes the capture run's. Never stored with a project.
	 */
	ewrSplitPinned?: PinnedEwrSplit | null;
	/**
	 * Land units whose area was taken from a polygon on the map that has been redrawn since (issue #646 F6, set by the
	 * backend, runs/execute.ts): the area the model held (`modelKm2`) and the area the polygon's outline gives now
	 * (`outlineKm2`, on the basis the unit took). Only a warning reads it (./mapAreas.ts); absent or null: none.
	 */
	mapAreas?: readonly MapAreaEntry[] | null;
}

/** ModelInput.mapAreas: a land unit whose area is from an earlier outline of its polygon. */
export interface MapAreaEntry {
	nodeId: string;
	modelKm2: number;
	outlineKm2: number;
}

/**
 * ModelInput.stations (issue #553, engine ≥ 1.91.0): every rainfall station
 * of the project by series id. Only settings.rainStations reads it.
 */
export type RainStationInputs = Record<string, RainStationInput>;

/** A series a run could have read: its name and the first and last day it holds a value (null: none). */
export interface SeriesSpan {
	name: string;
	firstDay: string | null;
	lastDay: string | null;
}

/** One series a run read, by name, and the others it could have read in its place. */
export interface SeriesPick {
	name: string;
	others: SeriesSpan[];
}

/** ModelInput.seriesChoice: the CHIRPS series the run read and the others of that kind, at the outlet and at each land unit. */
export interface SeriesChoice {
	/** The outlet's CHIRPS. */
	rain_chirps_mm?: SeriesPick;
	/** Each land unit's own CHIRPS (sited at the unit), by node id: only units with two or more. */
	unitChirps?: Record<string, SeriesPick>;
}

/** One daily output series. nodeId null = catchment level. */
export interface RunSeries {
	nodeId: string | null;
	/** Stable machine key, e.g. "natural_flow", "dam_storage", "ewr_shortfall". */
	key: string;
	label: string;
	unit: string;
	values: number[];
}

export interface FarmSummary {
	nodeId: string;
	name: string;
	/** Mean abstraction demand D = crop requirement ÷ irrigation efficiency (engine ≥ 0.16.0; before, the crop requirement). */
	avgDemandM3Day: number;
	avgSuppliedM3Day: number;
	avgDeficitM3Day: number;
	/** avg supplied / avg demand, 0–1: also the share of the crop requirement met (crop use = e × supplied). */
	fractionSupplied: number;
	/** Mean crop water requirement F (net irrigation need, engine ≥ 0.16.0); absent on older runs. */
	avgCropRequirementM3Day?: number;
	/**
	 * The farm's share of the catchment flow and of the EWR, 0–1 (docs/model.md
	 * §2.5, the workbook's [Fragmented flow] / [Fragmented EWR] factor), as the
	 * run applied it (engine ≥ 0.27.0); absent on older runs. From 1.105.0
	 * (issue #616) its natural MAR share, the same as `ewrShare`: one share per
	 * unit for the flow, the EWR, the land-cover threshold and the senior
	 * users' claims. Before, the area, Hi/Lo MAP or specific share.
	 */
	flowShare?: number;
	/**
	 * The farm's share of the EWR, 0–1, as the run applied it (engine ≥
	 * 1.94.0, docs/model.md §2.5b): from 1.105.0 its natural MAR ÷ Σ the
	 * units' under both flow generation methods (its area share with no
	 * runoff over the period or no units' runoff supplied, 0 with no land
	 * unit), and `flowShare` is the same; 1.94.0 – 1.104.x its flow
	 * share unless settings.ewrSplit asked for the natural MAR under Per unit.
	 * Absent on older runs, whose EWR the flow share split.
	 */
	ewrShare?: number;
	/**
	 * Mean EWR charge (positive): this farm's share of the shortfall at the EWR
	 * sites below it (engine ≥ 0.17.0, audit Q17). Engines before 0.17.0 stored
	 * the mean incremental shortfall (Element sheet AB).
	 */
	avgEwrShortfallM3Day: number;
	/** Days the farm was charged (engine ≥ 0.17.0); before, days its AB was below 0. */
	daysEwrNotMet: number;
	/** Mean groundwater pumped, part of supplied (engine ≥ 0.23.0, WP-1.34); only for a node with boreholes. */
	avgGroundwaterM3Day?: number;
	/** Mean stream depletion taken from the river below it (WP-1.34); only for a node with boreholes. */
	avgBaseflowDepletionM3Day?: number;
	/** Mean groundwater pumped into the farm dam (engine ≥ 0.36.0, WP-3.9); only with dam-target boreholes. Not part of supplied. */
	avgGroundwaterToDamM3Day?: number;
	/** Mean pumped from the river, part of supplied (engine ≥ 0.42.0, WP-3.8); only for a farm whose supply rule can pump from the river. */
	avgRiverAbstractionM3Day?: number;
	/**
	 * The farm dam's storage figures (engine ≥ 1.2.0, issue #55,
	 * network/damLevel.ts): storage on the run's last day, m³, and
	 * DAM_AGO_DAYS (30) before it (null when the run is shorter); the lowest
	 * storage in the run's last 365 days and its first day; and the days in
	 * that window at or below the minimum operating level. Absent for a farm
	 * with no dam, and on older runs.
	 */
	damEndM3?: number;
	damAgoM3?: number | null;
	damLowM3?: number;
	damLowDate?: string;
	damDaysAtMin?: number;
	/**
	 * The unit's enabled demand objects (engine ≥ 1.7.0, issue #54 item 2b,
	 * docs/model.md §2.7f), in id order: each one's share of the unit's
	 * demand, supply, deficit and return. Their demand is part of
	 * avgDemandM3Day; the irrigation part is avgDemandM3Day − Σ theirs.
	 * Absent for a unit without any, and on older runs.
	 */
	demandObjects?: DemandObjectSummary[];
	/**
	 * The unit's river abstractions (engine ≥ 1.65.0, issue #344,
	 * docs/model.md §2.7j), crops first then objects in id order: each one's
	 * mean take (part of avgSuppliedM3Day) and, with a pool, its capacity and
	 * mean storage. Absent for a unit without a river-sourced demand.
	 */
	riverTakes?: RiverTakeSummary[];
}

/** One river abstraction over the whole run (engine ≥ 1.65.0): `key` is 'crops' or the demand object's id. */
export interface RiverTakeSummary {
	key: string;
	name: string;
	avgTakeM3Day: number;
	/** Its pump's capacity, m³/day; null = no limit. */
	pumpM3Day: number | null;
	/** With a pool: its capacity (m³) and mean storage at the end of the day. */
	poolM3?: number;
	avgPoolStorageM3?: number;
	/**
	 * Mean demand its pump capacity left unmet although the river (or its
	 * pool) had the water, within its supply level and the allocation room
	 * (engine ≥ 1.66.0, docs/model.md §2.7j), part of the unit's deficit; only
	 * with a pump capacity, absent on older runs.
	 */
	avgPumpLimitedM3Day?: number;
	/** Days the pump capacity left demand unmet (engine ≥ 1.66.0); only with a pump capacity. */
	daysPumpLimited?: number;
}

/** One demand object over the whole run (engine ≥ 1.7.0), m³/day means like FarmSummary. */
export interface DemandObjectSummary {
	id: string;
	name: string;
	category: DemandObjectCategory;
	/** Where its number comes from (engine ≥ 1.56.0); absent = not recorded, and on older runs. */
	source?: DemandObjectSource;
	priority: DemandObjectPriority;
	/** Its rank within its priority class (engine ≥ 1.64.0); absent when it has none (it runs as 1), and on older runs. */
	rank?: number;
	destination: DemandObjectDestination;
	avgDemandM3Day: number;
	avgSuppliedM3Day: number;
	avgDeficitM3Day: number;
	/** avg supplied / avg demand, 0–1 (1 without demand). */
	fractionSupplied: number;
	/** Returned to the river below the unit (0 for an external object). */
	avgReturnedM3Day: number;
	/** Days it got less than its demand (beyond float noise). */
	daysShort: number;
	/** Days its schedule switched it off (factor 0; engine ≥ 1.17.0, only on an object with a schedule). Never counted as short. */
	daysOff?: number;
	/**
	 * The basic-needs floor (engine ≥ 1.44.0, issue #123, docs/model.md
	 * §2.7f), only on a domestic or municipal object with a population:
	 * the people it serves and its floor, population × 25 l ÷ 1000 (÷ (1 −
	 * losses) when sized per unit), m³/day abstracted. On a day the floor is
	 * that, or the day's whole demand when it is less (a day off has none).
	 */
	basicNeedsPopulation?: number;
	basicNeedsM3Day?: number;
	/** Days it got less than the day's floor (beyond float noise): below basic needs, not only short. */
	daysBelowBasicNeeds?: number;
	/** Mean of what the floor lacked, MAX(floor − supplied, 0), m³/day: the part of the deficit that is below basic needs. */
	avgBelowBasicNeedsM3Day?: number;
	/** What it was supplied per person served, at the tap (after losses), l per person per day: the municipal restriction level, for display. */
	avgSuppliedLitresPerPersonDay?: number;
}

/**
 * An other water user over the whole run (engine ≥ 0.22.0, WP-1.33), m³/day
 * means like FarmSummary.
 */
export interface UserSummary {
	nodeId: string;
	name: string;
	priority: UserPriority;
	avgDemandM3Day: number;
	/** Taken from the river. */
	avgSuppliedM3Day: number;
	avgDeficitM3Day: number;
	/** avg supplied / avg demand, 0–1 (1 without demand). */
	fractionSupplied: number;
	/** Returned below it (treated wastewater). */
	avgReturnedM3Day: number;
	/** Mean EWR charge (positive): its share of the shortfall at the EWR sites below it, net-impact pro rata like a farm's. */
	avgEwrChargeM3Day: number;
	daysEwrNotMet: number;
	/** Mean groundwater pumped, part of supplied (WP-1.34); only with boreholes. */
	avgGroundwaterM3Day?: number;
	/** Mean stream depletion taken from the river below it (WP-1.34); only with boreholes. */
	avgBaseflowDepletionM3Day?: number;
	/** Mean taken from the river by its pump, part of supplied (engine ≥ 1.58.0, WP-3.8); only with a pump capacity. */
	avgRiverAbstractionM3Day?: number;
	/**
	 * Mean demand its pump capacity left unmet although the river had it
	 * (within its priority and allocation room; engine ≥ 1.58.0), part of the
	 * deficit; only with a pump capacity.
	 */
	avgPumpLimitedM3Day?: number;
	/** Days the pump capacity left demand unmet (engine ≥ 1.58.0); only with a pump capacity. */
	daysPumpLimited?: number;
}

/**
 * An other water user's row of the curtailment report (engine ≥ 0.22.0,
 * WP-1.33, docs/model.md §2.11). Other users are outside the irrigation
 * equitable-share benchmark (their demand is not irrigation). A junior user
 * is curtailed for its EWR charge like a farm (supply cut = charge ÷ its
 * consumptive share, never more than it took); a senior one is not: its
 * charge is reported and left standing. Window means, m³/day; ≤ 0 = reduce.
 */
export interface CurtailmentUser {
	nodeId: string;
	name: string;
	priority: UserPriority;
	demandM3Day: number;
	suppliedM3Day: number;
	/** supplied − demand, ≤ 0. */
	deficitM3Day: number;
	fractionSupplied: number | null;
	returnedM3Day: number;
	/** Mean EWR charge, ≤ 0. */
	ewrChargeM3Day: number;
	/** Junior users, and (engine 1.86.0) a senior user with a fixed restriction %. */
	curtailed: boolean;
	/** −ΔG ≤ 0: the cut in what it takes that removes the charge (0 for a senior user without a fixed restriction %). */
	supplyCutM3Day: number;
	supplyCutLs: number;
	/** The charge the cut does not remove, ≤ 0: all of it for a senior user without a fixed %, the part beyond what it took (or beyond its fixed % of its demand) otherwise. */
	uncurtailedChargeM3Day: number;
	/**
	 * A senior user's fixed restriction % (engine 1.86.0, issue #523 B3,
	 * NetworkNode.userRestrictionPct), a share 0–1: its cut is at most this
	 * share of its demand, with no basic-needs floor (USER_RESTRICTION_NOTE).
	 * Absent for a junior user and for a senior one without it.
	 */
	restrictionPct?: number;
}

/**
 * How the curtailment table and the share-the-pain board mark a Priority
 * user curtailed by its fixed restriction % (engine 1.86.0, issue #523 B3):
 * the cut has no basic-needs floor, since a user has no population yet.
 */
export const USER_RESTRICTION_NOTE = 'fixed %, no basic-needs floor';

/**
 * What land cover took from the river over the run (engine ≥ 0.24.0, WP-1.35).
 * mm per year over the condensed area is the figure Le Maitre et al. (2016)
 * report (97 mm/yr nationally for invasive plants) to compare with.
 */
export interface LandCoverSummary {
	/** The low-flow threshold: catchment natural flow exceeded 75 % of the days (m³/day). */
	lowFlowThresholdM3Day: number;
	/** Mean reduction, m³/day. */
	reductionM3Day: number;
	/** Σ reduction / Σ natural flow over the run (0–1); null without natural flow. */
	fractionOfNatural: number | null;
	byClass: {
		coverClass: LandCoverClass;
		/** Σ area × density of the patches, km². */
		condensedKm2: number;
		reductionM3Day: number;
		/** Mean annual reduction over the condensed area, mm/yr (365.25 days). */
		mmPerYear: number | null;
	}[];
}

/** Observed vs simulated volume in one water year (paired days only). */
export interface AnnualVolume {
	/** Water year, labelled by the calendar year it starts in (2001 = Oct 2001 – Sep 2002). */
	waterYear: number;
	/** Days with an observation (the days the volumes cover). */
	days: number;
	/** Days of this water year inside the calibration window; < 365 marks a part year. */
	daysInWindow: number;
	observedMm3: number;
	simulatedMm3: number;
	/** 100 × (simulated − observed) / observed; null when nothing was observed. */
	diffPct: number | null;
}

/**
 * Fit of simulated outflow to observed flow (network/stats.ts). Fields after
 * `meanSimulatedM3s` were added in engine 0.3.0 and are absent on runs saved
 * by older engines.
 */
export interface CalibrationStats {
	/** Days inside the window where both observed and simulated outflow exist. */
	days: number;
	nse: number | null;
	pbias: number | null;
	rmseM3s: number | null;
	meanObservedM3s: number | null;
	meanSimulatedM3s: number | null;
	/** The window that was scored, clamped to the run (ISO, inclusive). */
	windowStart?: string | null;
	windowEnd?: string | null;
	/** First and last day inside the window with an observation. */
	firstObservedDate?: string | null;
	lastObservedDate?: string | null;
	/** Kling–Gupta efficiency (Gupta et al. 2009) and its components. */
	kge?: number | null;
	/** Pearson correlation of observed and simulated flow. */
	kgeR?: number | null;
	/** Variability ratio σ_sim / σ_obs. */
	kgeAlpha?: number | null;
	/** Bias ratio mean_sim / mean_obs. */
	kgeBeta?: number | null;
	/** Coefficient of determination, r². */
	r2?: number | null;
	/** NSE on ln(Q + ε): sensitive to low flows. */
	logNse?: number | null;
	/** ε used by logNse (m³/s): 1% of the mean observed flow. */
	logEpsilonM3s?: number | null;
	/** 100 × (Σsim − Σobs) / Σobs; positive = model too wet (= −PBIAS). */
	volumeErrorPct?: number | null;
	/** Annual water balance: observed vs simulated volume per water year. */
	annualVolumes?: AnnualVolume[];
	/** The series simulated outflow was compared with (set by runModel). */
	flowKind?: CalibrationFlowKind;
	/**
	 * The simulated series that was scored: always `simulated_outflow`, since
	 * gauge and logger records measure impacted flow. Engines 0.4.0–0.9.0 scored
	 * `natural_flow` against a Pitman record, which engine 0.10.0 removed (audit P1).
	 */
	simulatedKey?: 'natural_flow' | 'simulated_outflow';
	/**
	 * Where the statistics were scored (engine ≥ 1.41.0,
	 * settings.calibrationSiteNodeId, docs/model.md §2.10k): the gauge's node
	 * id and name when the run scored a gauge inside the network (its record
	 * against its simulated outflow, the node's `outflow` series; the run
	 * also has the record as that node's `observed_flow` series). Absent at
	 * the outlet, and on older runs.
	 */
	siteNodeId?: string;
	siteName?: string;
	/**
	 * The stored calibration exclusions the run applied (engine ≥ 0.8.0), as
	 * dates with their reasons; absent when none. Excluded days are not scored.
	 */
	exclusions?: ExclusionRange[];
	/** Observed days inside the window that the exclusions left out (engine ≥ 0.8.0). */
	excludedDays?: number;
	/**
	 * Whether these are in-sample scores: were the run's parameters fitted on
	 * the days scored? (engine ≥ 0.39.0, calibrationFitStatus in
	 * ./calibrate/provenance.ts). Absent on older runs.
	 */
	fitStatus?: CalibrationFitStatus;
	/**
	 * The WR2012 five-statistic table on the scored days (CR-28, engine ≥
	 * 1.19.0; reference/wr2012Fit.ts): null when no water year has all 12
	 * months scored or the run has no start date; absent on older runs.
	 */
	wr2012Fit?: Wr2012FitStats | null;
}

/**
 * How a run's parameters relate to its calibration period:
 * - `fitted`: fitted automatically on these days (the run's fit record, for
 *   its runoff model, its window, exclusions and record, parameters as
 *   fitted): the scores are in-sample.
 * - `notFitted`: no fit record for the run's runoff model; the parameters
 *   were set by hand, imported or left at their defaults.
 * - `edited`: a fit exists but parameters were changed by hand since.
 * - `otherPeriod`: fitted, but on another window, other exclusions or the
 *   other flow record, so the days scored are not the days fitted.
 */
export type CalibrationFitStatus = 'fitted' | 'notFitted' | 'edited' | 'otherPeriod';

/** EWR compliance of one site as a water-year × month grid (see EwrCompliance). */
export interface EwrComplianceGrid {
	/** null = the catchment outlet (simulated outflow vs the full pragmatic EWR). */
	nodeId: string | null;
	name: string;
	/** Days the EWR was not met, [water-year row][month 0 = Oct … 11 = Sep]. */
	daysNotMet: number[][];
	/** Volume short of the EWR (m³, positive), same shape. */
	shortfallM3: number[][];
}

/**
 * EWR compliance per water year × month (network/ewr.ts), the app's version of
 * the workbook's [EWR shortfalls Pivot Data] / [EWR analysis] pivot. A day
 * counts as "not met" when that day's shortfall is below zero (the workbook's
 * pivot counts differently; see docs/model.md §2.8).
 */
export interface EwrCompliance {
	/** Row labels: water years, by the calendar year they start in (Oct). */
	waterYears: number[];
	/** Days simulated in each cell (0 outside the run), same shape as the grids. */
	days: number[][];
	outlet: EwrComplianceGrid;
	/**
	 * Per farm, from its EWR charge (`ewr_charge`, engine ≥ 0.17.0, audit Q17):
	 * the days it was charged and the volume charged to it. Engines before
	 * 0.17.0 gridded the incremental shortfall (`ewr_shortfall_incremental`).
	 */
	farms: EwrComplianceGrid[];
}

/**
 * One 2×2 table of "simulated outflow below the EWR" against "observed flow
 * below the EWR" (network/ewrAgreement.ts), with its scores. Ratios are null
 * when their denominator is 0.
 */
export interface EwrAgreementScores {
	/** Observed days counted. */
	days: number;
	/** Both below the EWR (a hit). */
	bothBelow: number;
	/** The model is below, the river was not (a false alarm). */
	falseAlarm: number;
	/** The river was below, the model is not (a miss). */
	miss: number;
	/** Both at or above the EWR. */
	bothAbove: number;
	/** Probability of detection: bothBelow ÷ (bothBelow + miss). */
	hitRate: number | null;
	/** falseAlarm ÷ (bothBelow + falseAlarm). */
	falseAlarmRatio: number | null;
	/** Model share of days below ÷ observed share: (bothBelow + falseAlarm) ÷ (bothBelow + miss). 1 = unbiased. */
	frequencyBias: number | null;
	/** Share of the counted days the model is below the EWR. */
	modelFractionBelow: number | null;
	/** Share of the counted days the observed flow is below the EWR. */
	observedFractionBelow: number | null;
}

/**
 * Does the model fail the EWR on the days the river did (engine ≥ 0.5.3,
 * issue #4)? The outlet EWR test applied to the observed gauge/logger record
 * and to the simulated outflow on every day with an observation.
 */
export interface EwrAgreement {
	/** Days counted (observed, inside any window, outside every exclusion). */
	days: number;
	/** Observed days left out by an exclusion. */
	excludedDays: number;
	firstObservedDate: string | null;
	lastObservedDate: string | null;
	overall: EwrAgreementScores;
	/** Per calendar month, water-year order: index 0 = Oct … 11 = Sep. */
	byMonth: EwrAgreementScores[];
	/** Per water year (labelled by the calendar year it starts in), years with counted days only. */
	byWaterYear: (EwrAgreementScores & { waterYear: number })[];
}

/**
 * One farm's row of the curtailment report (b023 [Shortfalls], workbook column
 * in brackets). Averages are over the reporting window. Nothing is rounded
 * (the sheet rounds and truncates; docs/engine-audit.md R1) — round for display.
 * Signs follow the workbook: negative = reduce / shortfall, positive = gain.
 * See docs/model.md §2.11.
 */
export interface CurtailmentFarm {
	nodeId: string;
	name: string;
	/** [H] Average abstraction demand D = F / e (engine ≥ 0.16.0; the workbook: net irrigation demand F). */
	demandM3Day: number;
	/** [I] Average irrigation supplied. */
	suppliedM3Day: number;
	/** [J] supplied − demand (≤ 0: the average deficit). */
	deficitM3Day: number;
	/** [K] supplied / demand; null when demand is 0 (the workbook shows "-"). */
	fractionSupplied: number | null;
	/** [M] demand × catchment equitableFraction: this farm's equitable share of the water actually supplied. */
	targetM3Day: number;
	/** [N] target − supplied. Negative = reduce, positive = may gain. */
	reduceGainM3Day: number;
	/** [O] reduceGainM3Day / 86.4, l/s. */
	reduceGainLs: number;
	/** [P] target / demand; null when demand is 0. */
	targetFraction: number | null;
	/**
	 * [R] Average EWR charge, ≤ 0: the farm's share of the shortfall at the EWR
	 * sites below it, net-impact pro rata (engine ≥ 0.17.0, audit Q17). Engines
	 * before 0.17.0: the average incremental shortfall (Element sheet AB).
	 */
	ewrShortfallM3Day: number;
	/**
	 * [S] Negative = total cut in supply needed to balance irrigation and meet
	 * the EWR. Engine ≥ 0.17.0 (audit Q13): reduceGain + ewrSupplyCut, so only
	 * the part of the charge irrigation can meet; before: reduceGain + ewrShortfall.
	 */
	totalChangeM3Day: number;
	/** [T] totalChangeM3Day / 86.4, l/s. */
	totalChangeLs: number;
	/**
	 * [U] Irrigation volume left once balanced and the EWR is met. Engine ≥
	 * 0.17.0 (audit Q13): MAX(target + ewrSupplyCut, 0), never below 0; before:
	 * target + ewrShortfall, which could be negative.
	 */
	volumeLeftM3Day: number;
	/**
	 * [V] volumeLeft / demand: share of demand that is left (the workbook labels
	 * it "reduction of demand required"), in 0–1 from engine 0.17.0. null when
	 * demand is 0. Below DEMAND_PCT_FLOOR_M3_DAY of demand the UI shows "—".
	 */
	fractionOfDemandLeft: number | null;
	/**
	 * The part of R met by irrigating less (R_irr, ≤ 0; engine ≥ 0.17.0, audit
	 * Q17): the mean of A · c / (c + MAX(o, 0)) with c = G − T the farm's
	 * consumptive irrigation and o = e − c its storage gain and net export.
	 */
	ewrChargeIrrigationM3Day?: number;
	/** R − R_irr (≤ 0): the part met by storing less or passing inflow (audit Q13). */
	ewrChargeStorageM3Day?: number;
	/** −ΔG (≤ 0): the cut in supply that removes R_irr of consumptive use, R_irr ÷ (1 − β(1 − e)). */
	ewrSupplyCutM3Day?: number;
	/** ewrSupplyCutM3Day / 86.4, l/s. */
	ewrSupplyCutLs?: number;
	/** The EWR site (node id) that set most of the charge over the window; null when not charged. */
	ewrBindingSiteId?: string | null;
	/** MAX(ΔG − target, 0) ≥ 0: how far the EWR supply cut exceeds the farm's equitable share (audit Q13); flagged when > 0. */
	ewrCutBeyondShareM3Day?: number;
	/**
	 * The unit's basic-needs floor over the window (engine ≥ 1.44.0, issue
	 * #123, docs/model.md §2.11): the mean of its domestic and municipal
	 * objects' daily floor. The volume left is never below it: U =
	 * MAX(MAX(M − ΔG, 0), floor) and S = MAX(N − ΔG, floor − I). Absent on a
	 * unit without such an object.
	 */
	basicNeedsM3Day?: number;
	/** What the floor held back of the cut, U − MAX(M − ΔG, 0) ≥ 0: water the equitable share and the EWR would take but basic needs keep. */
	basicNeedsHeldM3Day?: number;
}

/**
 * One EWR site over the reporting window (engine ≥ 0.17.0, audit Q17): the
 * outlet and every gauge. Volumes are window means in m³/day, ≤ 0;
 * charged + natural = shortfall.
 */
export interface EwrSiteSummary {
	/** The site's node (the outlet node for the outlet). */
	nodeId: string;
	name: string;
	/** The catchment outlet: its shortfall is the simulated outflow against the full pragmatic EWR. */
	isOutlet: boolean;
	/** Farms whose outflow reaches the site. */
	farmCount: number;
	daysNotMet: number;
	shortfallM3Day: number;
	/** The part charged to the farms upstream (D* = MIN(D, Σ net impact)). */
	chargedM3Day: number;
	/** The natural part: natural flow was already below the EWR. */
	naturalM3Day: number;
	/**
	 * 'ruleTable' when the site's shortfall, and so its charge, follows the
	 * site's Reserve rule table (engine ≥ 1.3.0, settings.ewrChargeSource,
	 * docs/model.md §2.9c); absent = the pragmatic EWR.
	 */
	ewrSource?: 'ruleTable';
}

/** b023 [Shortfalls] over a reporting window: per-farm targets and cuts, plus the totals row. */
export interface CurtailmentSummary {
	/** Inclusive reporting window actually used (ISO dates). */
	reportStart: string;
	reportEnd: string;
	days: number;
	/** [K total] Σ supplied / Σ demand over all farms; null when total demand is 0 (the workbook shows #DIV/0!). */
	equitableFraction: number | null;
	farms: CurtailmentFarm[];
	/** The rule that set R (engine ≥ 0.17.0): net-impact pro rata at the EWR sites (audit Q17). Absent on older runs. */
	ewrAttribution?: 'netImpactProRata';
	/** The EWR sites (outlet first, then gauges by node id) over the window; absent on older runs. */
	ewrSites?: EwrSiteSummary[];
	/** Other water users (engine ≥ 0.22.0, WP-1.33); absent when the network has none. Not in the totals row. */
	otherUsers?: CurtailmentUser[];
	/** The workbook's totals row: plain sums of the farm columns. */
	totals: {
		demandM3Day: number;
		suppliedM3Day: number;
		deficitM3Day: number;
		targetM3Day: number;
		reduceGainM3Day: number;
		reduceGainLs: number;
		ewrShortfallM3Day: number;
		ewrChargeIrrigationM3Day?: number;
		ewrChargeStorageM3Day?: number;
		ewrSupplyCutM3Day?: number;
		ewrCutBeyondShareM3Day?: number;
		totalChangeM3Day: number;
		volumeLeftM3Day: number;
		/** Σ the farms' basic-needs floor and what it held back (engine ≥ 1.44.0); only when a farm has one. */
		basicNeedsM3Day?: number;
		basicNeedsHeldM3Day?: number;
	};
}

/**
 * The runoff model's water balance over the run (engine ≥ 0.5.0; absent on a
 * stored legacy run, engine < 1.0.0), in mm over the catchment:
 *   rain − aet − flow + exchange = storageEnd − storageStart.
 * The stores start the run at the level the warm-up left them.
 */
export interface RunoffBalance {
	model: RunoffModelId;
	/** The parameters the run used (after validation). */
	params: Record<string, number>;
	warmupDays: number;
	/** Area the mm are spread over (km²). */
	areaKm2: number;
	/** Rain the model ran on: after the areal rainfall correction when there is one. */
	rainMm: number;
	/**
	 * The areal rainfall correction the run applied (engine ≥ 1.13.0,
	 * settings.arealRain, docs/model.md §2.4g) and the rain before it; absent
	 * without one.
	 */
	arealRain?: ArealRain & { rainBeforeMm: number };
	petMm: number;
	aetMm: number;
	flowMm: number;
	/** Net groundwater exchange (+ = gained); 0 when X2 = 0. */
	exchangeMm: number;
	storageStartMm: number;
	/**
	 * Each store at the start of the run's first day, after the warm-up (or
	 * the saved state a warm start resumes from), by its series key
	 * (production_store, routing_store, uh_store); they sum to storageStartMm.
	 * Engine ≥ 1.20.0; absent before, when only the total was kept.
	 */
	storesStartMm?: Record<string, number>;
	storageEndMm: number;
}

/**
 * Which rule of the per-unit forcing (docs/model.md §2.4h) gave a land unit
 * its rain: its own gauge (1), the catchment gauge × unit MAP ÷ gauge MAP
 * (2), its own CHIRPS (3), the catchment forcing as without per-unit rain
 * (4), or its rainfall station (engine ≥ 1.91.0, issue #553, §2.4i:
 * settings.rainStations.units).
 */
export const UNIT_RAIN_RULES = ['unitGauge', 'gaugeMap', 'unitChirps', 'catchment', 'station'] as const;
export type UnitRainRule = (typeof UNIT_RAIN_RULES)[number];

/**
 * How a unit's CHIRPS is levelled (§2.4h rule 3): × unit MAP ÷ the CHIRPS
 * mean annual rain over the MAP period (`map`), × the catchment's §2.4b
 * monthly factors (`bias`), raw, × the reference gauge's monthly factors and
 * the unit's k_unit (`reference`), or not at all because its complete years
 * total 0 mm (`unusable`, engine ≥ 1.85.0: the unit's days fall to the next
 * link of its chain, and the run warns).
 */
export type UnitChirpsLevel =
	| {
			source: 'map';
			/** The factor applied (clamped to AREAL_RAIN_FACTOR_MIN–MAX). */
			factor: number;
			/** mapMm ÷ meanAnnualMm before the clamp. */
			ownFactor: number;
			clamped: boolean;
			/** ownFactor lies outside the soft band AREAL_RAIN_FACTOR_WARN_MIN–MAX (it warns; engine ≥ 1.85.0). */
			outsideBand: boolean;
			/** The CHIRPS mean annual rain, mm, over `years`. */
			meanAnnualMm: number;
			/** The complete calendar years it was averaged over. */
			years: number[];
			/** Whether `years` all lie inside the MAP period (false: too few did, so every complete year of the record was used). */
			inPeriod: boolean;
	  }
	| {
			source: 'bias';
			/**
			 * k_unit on the §2.4b factors (engine ≥ 1.114.0): clamp(unit MAP ÷ the unit's mean annual CHIRPS × the §2.4b
			 * factor of each day), only on a unit whose driver is CHIRPS, bias-corrected (settings.unitRain.chirpsUnits),
			 * with a MAP and no reference gauge. Absent (the factors only) otherwise, as before.
			 */
			kUnit?: UnitChirpsKUnit;
	  }
	| { source: 'raw' }
	| {
			/** The unit's CHIRPS totals 0 mm in every complete year it was averaged over (engine ≥ 1.85.0): unusable, so not read. */
			source: 'unusable';
			meanAnnualMm: 0;
			/** The complete calendar years that total 0 mm. */
			years: number[];
	  }
	| {
			/** The reference gauge's monthly factors (engine ≥ 1.80.0, §2.4h *Reference gauge*), then k_unit (engine ≥ 1.85.0). */
			source: 'reference';
			/** The 12 factors applied, calendar months Jan–Dec (1 where the fit had too little). */
			factors: number[];
			/**
			 * k_unit = clamp(unit MAP ÷ the unit's mean annual CHIRPS × factor(month)
			 * over the MAP period), so the unit's long-term yearly total is its MAP;
			 * null (factors only) when the unit has no MAP or its CHIRPS no complete
			 * calendar year.
			 */
			kUnit: UnitChirpsKUnit | null;
	  };

/** A unit's k_unit (§2.4h): its MAP ÷ the mean annual of its CHIRPS × the correction's factors, clamped. */
export interface UnitChirpsKUnit {
	/** The factor applied (clamped to AREAL_RAIN_FACTOR_MIN–MAX). */
	factor: number;
	/** unit MAP ÷ meanAnnualMm before the clamp. */
	ownFactor: number;
	clamped: boolean;
	/** ownFactor lies outside the soft band AREAL_RAIN_FACTOR_WARN_MIN–MAX. */
	outsideBand: boolean;
	/** The mean annual of the unit's CHIRPS × the factors (the reference's monthly, or §2.4b's of the day), mm, over `years`. */
	meanAnnualMm: number;
	/** The complete calendar years it was averaged over. */
	years: number[];
	/** Whether `years` all lie inside the MAP period (false: too few did, so every complete year of the record was used). */
	inPeriod: boolean;
}

/** One calendar month of the reference gauge's fit (engine ≥ 1.80.0, §2.4h *Reference gauge*). */
export interface UnitRainReferenceMonth {
	/** Calendar month, 1–12. */
	month: number;
	/** Days both the gauge and the cell have a reading. */
	sharedDays: number;
	gaugeMm: number;
	chirpsMm: number;
	/** gaugeMm ÷ chirpsMm when the month has the minimum sample; null otherwise. */
	ownFactor: number | null;
	/** The factor applied: ownFactor clamped, or 1 without the minimum sample. */
	factor: number;
	clamped: boolean;
	/** Whether the month had the minimum sample (else factor 1). */
	fitted: boolean;
	/** A fitted month whose ownFactor lies outside the soft band AREAL_RAIN_FACTOR_WARN_MIN–MAX (it warns; engine ≥ 1.85.0). */
	outsideBand: boolean;
}

/** settings.unitRain.reference as a run fitted it (summary.unitRain.reference). */
export interface UnitRainReferenceFit {
	gauge: string;
	unitId: string;
	/** The reference unit's name and MAP (null: no such land unit, or no MAP). */
	unitName: string | null;
	mapMm: number | null;
	/** The cell series the fit read. */
	cellKey: string;
	/** Why that cell: the one nearest the reference unit's centre ('gaugeCell', the gauge's own cell, is reserved for later). */
	cellReason: 'referenceUnitCentre';
	/** Whether the factors were pinned (the uncertainty ensemble's CHIRPS-only member), not fitted. */
	pinned: boolean;
	/** Whether the fit read the gauge's checked rain (after §2.4c zero runs, §2.4d accumulations and, for the catchment gauge, §2.4e rain-source periods; issue #500 decision 1c), not the series as stored. */
	gaugeChecked: boolean;
	months: UnitRainReferenceMonth[];
}

/**
 * One land unit's forcing as the run applied it (summary.unitRain.units).
 * The rule and its factors are fixed for the run; a day's rain comes from
 * the first source of the rule's chain that has a value (`days`).
 */
export interface UnitRainUnit {
	nodeId: string;
	name: string;
	areaKm2: number;
	/** The unit's MAP and its source, as the run read them (null = none). */
	mapMm: number | null;
	mapSource: string | null;
	rule: UnitRainRule;
	/** The record the rule names: `rain_catchment_mm@<id>`, `rain_catchment_mm` (rule 2), `rain_chirps_mm@<id>`, `rain_station_mm#<station id>` (rule 'station', engine ≥ 1.91.0; factorSource 'gaugeMap', factor its MAP ratio), or null (rule 4, the catchment forcing). */
	rainKey: string | null;
	/**
	 * The level factor on the rule's record: 1 for the unit's gauge, the MAP
	 * ratio for rule 2, the CHIRPS MAP factor for rule 3 with a MAP, null when
	 * it varies by day (the §2.4b factors, rule 3 without a MAP, or the areal
	 * correction, rule 4) or there is none.
	 */
	factor: number | null;
	/** Where `factor` comes from. */
	factorSource: 'gauge' | 'gaugeMap' | 'chirpsMap' | 'chirpsBias' | 'chirpsRaw' | 'chirpsReference' | 'catchment';
	/**
	 * unit MAP ÷ gauge MAP (clamped) when rule 2's conditions hold (a gauge
	 * MAP, a unit MAP and catchment gauge rain), whatever the rule: it also
	 * scales the catchment rain and forecast that fill the unit's gaps. Null
	 * otherwise.
	 */
	gaugeMapFactor: number | null;
	/** unit MAP ÷ gauge MAP before the clamp; null with gaugeMapFactor. */
	gaugeMapOwnFactor: number | null;
	gaugeMapClamped: boolean;
	/** gaugeMapOwnFactor lies outside the soft band AREAL_RAIN_FACTOR_WARN_MIN–MAX (it warns; engine ≥ 1.85.0). */
	gaugeMapOutsideBand: boolean;
	/** How the unit's own CHIRPS is levelled; null without one. */
	chirps: UnitChirpsLevel | null;
	/**
	 * The unit's CHIRPS driver as it ran (settings.unitRain.chirpsUnits, engine
	 * ≥ 1.114.0): `bias` or `raw`. Absent when the unit has none, or when the
	 * choice couldn't apply (a station, or no usable CHIRPS: the run warns).
	 */
	chirpsChoice?: UnitChirpsCorrection;
	/**
	 * The unit's satellite rain when it isn't CHIRPS (settings.unitRain.satelliteUnits, engine ≥ 1.126.0, issue
	 * #1007): what the run read in the place of its own CHIRPS. Absent = CHIRPS. Everything this summary says of the
	 * unit's CHIRPS (its level, `days.unitChirps`, its station pairing) is of this rain.
	 */
	satellite?: UnitSatelliteSummary;
	/**
	 * Run days by where the day's rain came from: the unit's gauge, the
	 * catchment gauge × the MAP ratio, the unit's CHIRPS, the catchment's rain
	 * (gauge, else corrected CHIRPS; × the MAP ratio when there is one, × the
	 * areal correction on rule 4), the forecast, or none (dry).
	 */
	days: { unitGauge: number; gaugeMap: number; unitChirps: number; catchment: number; forecast: number; none: number };
	/** GR4J's water balance over the unit, mm over its area, as summary.runoff's. */
	rainMm: number;
	petMm: number;
	aetMm: number;
	flowMm: number;
	exchangeMm: number;
	storageStartMm: number;
	storageEndMm: number;
	/** The unit's runoff over the run, m³ (flowMm × area × 1000). */
	runoffM3: number;
	/** flowMm ÷ rainMm; null without rain. */
	runoffCoefficient: number | null;
}

/** A land unit's satellite rain as a run read it (UnitRainUnit.satellite, engine ≥ 1.126.0, docs/model.md §2.4h *A unit's satellite rain*). */
export interface UnitSatelliteSummary {
	/** The choice in the settings. */
	choice: UnitSatelliteRain;
	/** What the run read: the choice, or `chirps` when the input held no IMERG for the unit (it warns). */
	ran: UnitSatelliteRain | 'chirps';
	/** Days of the record (the merged series, its whole span, not only the run window) that came from each product. */
	chirpsDays: number;
	imergDays: number;
	/** The first and last day the unit's IMERG has a reading (ISO), null without one. */
	imergFrom: string | null;
	imergTo: string | null;
	/**
	 * The gap combinations only: the filling product's 12 factors (January first) that bring it to the main
	 * product's level before it fills, Σ main ÷ Σ filler over the days both have, by calendar month (the
	 * month's own with 90 shared days and 50 mm of the filler, else the whole overlap's, else 1), clamped 0.25–4.
	 * Null otherwise.
	 */
	fillFactors: number[] | null;
	/** fillFactors' months that took the whole overlap's factor, or 1 with no overlap to fit (1-based). */
	fillPooledMonths?: number[];
	/**
	 * The IMERG runs and versions the unit's IMERG was read from, as its input series' provenance names them
	 * (`Final V07, Late V07`; backend runs/unitImergInput.ts), for the run's data credits; absent when not recorded.
	 */
	imergVersions?: string;
}

/** The per-unit output series under settings.unitRain `perUnit` (engine ≥ 1.78.0, docs/model.md §2.4h), one of each per land unit. */
export const UNIT_RAIN_SERIES = {
	rain: { key: 'rain_unit', label: 'Rain on the unit (its own rain, as GR4J ran on it)' },
	/** Only on a unit whose satellite rain reads IMERG (engine ≥ 1.126.0, issue #1007). */
	imerg: { key: 'rain_imerg', label: 'IMERG over the unit as read (Final, else Late), before any correction' },
	runoff: { key: 'runoff_natural', label: 'Natural runoff from the unit’s own rain (GR4J, before land cover)' }
} as const;

/** settings.unitRain `perUnit` as a run applied it (engine ≥ 1.78.0, docs/model.md §2.4h). */
export interface UnitRainSummary {
	mode: 'perUnit';
	gaugeMapMm: number | null;
	gaugeMapSource: string | null;
	/** The MAP period the CHIRPS MAP factors compare over (the default when unset). */
	mapPeriod: { start: string; end: string };
	/** Every land unit (a farm with an area), in node-id order. */
	units: UnitRainUnit[];
	/** The reference gauge's fit (engine ≥ 1.80.0); absent when the setting has no reference. */
	reference?: UnitRainReferenceFit;
	/**
	 * The groups the run applied (engine 1.106.0, issue #555; 1.110.0, issue
	 * #659, docs/model.md §2.10n): each ticked location's, upstream first and
	 * the headline last, then the units on settings.gr4j (`kind` 'default')
	 * when any. `nodeId` null is the top-level parameters' (the outlet's
	 * location, or settings.gr4j; before 1.110.0 the calibration site's own
	 * zone). Absent when no gauge location applied: every unit ran on
	 * settings.gr4j.
	 */
	zones?: UnitRainZoneSummary[];
	/** Where each land unit's GR4J parameters came from (engine 1.110.0); absent when no gauge location applied. */
	paramSource?: Record<string, UnitParamSource>;
}

/** One group as a run applied it (summary.unitRain.zones). */
export interface UnitRainZoneSummary {
	/** The location's gauge; null = the top-level parameters (the outlet's location, or with `kind` 'default' settings.gr4j; before 1.110.0 the calibration site's zone). */
	nodeId: string | null;
	name: string;
	/** Its land units (own, borrowed and rest), node-id order. */
	units: string[];
	/** The GR4J parameters its units ran on. */
	params: Gr4jParams;
	/** False when the location had none of its own yet and took the catchment's. */
	fitted: boolean;
	/** A gauge's location, the outlet's, or the units on settings.gr4j (engine 1.110.0; absent before). */
	kind?: 'gauge' | 'outlet' | 'default';
	/** It is the headline location (engine 1.110.0; absent before and on the default group). */
	headline?: boolean;
	/** Units assigned to it from elsewhere (settings.unitParamsFrom), and the ones the rest rule sent it (engine 1.110.0; absent before). */
	borrowed?: string[];
	rest?: string[];
}

/** A station pairing's fit (summary.stations.pairings, issue #553): station vs the CHIRPS at it, 12 monthly factors. */
export interface StationPairingFit {
	stationId: string;
	stationName: string;
	/**
	 * The area whose CHIRPS the pairing corrects (engine ≥ 1.105.0, issue #612:
	 * one pairing per area and correcting station): a land unit's node id, or
	 * null for the catchment. Absent on a summary from before, when a pairing
	 * was the station's alone.
	 */
	areaId?: string | null;
	/** That area's name (absent before 1.105.0). */
	areaName?: string;
	/** The ratio the station's record was taken to the area's level by before the fit (area MAP ÷ station MAP, clamped; 1 without). Absent before 1.105.0. */
	ratio?: number;
	/**
	 * The CHIRPS the fit compared the station with: since 1.105.0 the area's
	 * own (a unit's, or `catchment`); before, the station's own cell or the
	 * CHIRPS of the unit it stands in.
	 */
	chirpsAt: { cell: true } | { unitId: string; unitName: string } | { catchment: true };
	/** Null = refused (too short, or no CHIRPS at the station); `refused` says why. */
	refused: string | null;
	/** The first and last shared day of the fit's record (accumulation windows left out). */
	fitFrom: string | null;
	fitTo: string | null;
	/** Complete calendar years in common, on the record as the forcing reads it (accumulation days count as read, engine ≥ 1.96.0, model.md §2.4i). */
	commonYears: number;
	/** Shared days with a reading in both, on the fit's record. */
	days: number;
	/**
	 * The first and last day with a reading of the station's checked record as the forcing reads it, and of the
	 * area's CHIRPS (ISO; null without a record or a reading). Absent before engine 1.112.0.
	 */
	stationFrom?: string | null;
	stationTo?: string | null;
	chirpsFrom?: string | null;
	chirpsTo?: string | null;
	pinned: boolean;
	/**
	 * Same shape as the reference gauge's months (§2.4h). Empty when refused.
	 * Levelled (`levelled` set): 12 months of the one factor, none fitted.
	 */
	months: UnitRainReferenceMonth[];
	/**
	 * The pairing couldn't be fitted, so the area's CHIRPS is levelled instead
	 * (engine ≥ 1.124.0, model.md §2.4i *A pairing too short to fit*): every
	 * month's factor is k = clamp(level ÷ the CHIRPS mean annual rain), level
	 * the station's MAP × the ratio (the area's MAP when scaled and
	 * unclamped), so the gaps sit at the station days' level, with no monthly
	 * bias correction. Absent or null on a fitted, pinned or refused pairing.
	 */
	levelled?: StationPairingLevel | null;
	/** Refused with CHIRPS for the area (engine ≥ 1.124.0): why its CHIRPS couldn't be levelled instead (no station MAP, no complete CHIRPS year, or CHIRPS averaging 0 mm). */
	notLevelled?: string;
}

/** StationPairingFit.levelled: why the pairing wasn't fitted, and the one factor the area's CHIRPS takes instead. */
export interface StationPairingLevel {
	/** Why the monthly factors couldn't be fitted (what refused the pairing before engine 1.124.0), or LEVEL_CHOSEN_WHY. */
	why: string;
	/** Levelled because the area's rain settings chose it (RainStationAssignment.levelOnly, engine ≥ 1.125.0), not for too few years. */
	chosen?: boolean;
	/** The level the gaps are brought to: the station's MAP × the ratio (mm/year). */
	levelMm: number;
	/** The area's CHIRPS mean annual rain over `years` (mm/year). */
	chirpsMeanMm: number;
	/** The complete calendar years averaged: inside the MAP period when it holds UNIT_MAP_MIN_YEARS of them, else every one of the record. */
	years: number[];
	inPeriod: boolean;
	/** level ÷ the CHIRPS mean before the clamp, and the factor used (clamped to 0.25–4). */
	ownFactor: number;
	factor: number;
	clamped: boolean;
}

/** One area's station forcing as the run applied it (summary.stations.catchment / .units). */
export interface StationAreaForcing {
	/** Null = the catchment. */
	nodeId: string | null;
	name: string;
	stationId: string;
	stationName: string;
	areaMapMm: number | null;
	areaMapSource: string | null;
	stationMapMm: number | null;
	stationMapSource: string | null;
	/** area MAP ÷ station MAP before and after the clamp; null when either MAP is missing or scaling is off (× 1). */
	ownRatio: number | null;
	ratio: number;
	clamped: boolean;
	scaleToMap: boolean;
	/** The pairing correcting this area's CHIRPS (its station id); null when refused or absent (its gaps fall to the next fallback). */
	correctedBy: string | null;
	/** Run days by source: the station (× ratio), a patch station (× its ratio, engine ≥ 1.105.0; absent before), the corrected CHIRPS, the next fallback, none (dry). */
	days: { station: number; patch?: number; chirps: number; fallback: number; none: number };
	/** Station days set aside: by the station checks (zero runs, accumulations) and by the user's unreliable periods. */
	setAside: { checks: number; unreliable: number };
	/** The patching priority as the run read it, in order (engine ≥ 1.105.0, issue #612); absent before. */
	patches?: StationPatchUse[];
}

/** One source of an area's patching priority as a run read it (StationAreaForcing.patches). */
export type StationPatchUse =
	| {
			source: 'station';
			stationId: string;
			stationName: string;
			stationMapMm: number | null;
			/** area MAP ÷ this station's MAP before and after the clamp; null at × 1. */
			ownRatio: number | null;
			ratio: number;
			clamped: boolean;
			/** Why the run skipped it (no record, no MAP under scaling, the main station), or null. */
			skipped: string | null;
			/**
			 * The main station's gap days in the run's history (the run window less its forecast tail, which is never
			 * patched), and how many of them this station has a checked reading on.
			 */
			gapDays: number;
			fills: number;
			/** The forecast tail days left out of gapDays; absent without a tail. */
			forecastDays?: number;
			/** The days it gave the area's rain (after the sources before it). */
			days: number;
	  }
	| { source: 'chirps'; days: number };

/** RunSummary.stations (issue #553, engine ≥ 1.91.0): present when settings.rainStations assigns any area. */
export interface RainStationSummary {
	pairings: StationPairingFit[];
	catchment: StationAreaForcing | null;
	/** Land units with a station, node-id order. */
	units: StationAreaForcing[];
	/** The catchment MAP the ratio used and whether it is the units' area-weighted mean. */
	catchmentMapMm: number | null;
	catchmentMapFromUnits: boolean;
}

export interface ForecastRainDays {
	/** Days whose rain used is the forecast. */
	days: number;
	/** The first and last such day. */
	from: string;
	to: string;
	/** How many fall inside the reporting window (curtailment, EWR sites). */
	inReport: number;
	/** The last day with recorded rain (catchment or CHIRPS); null when none. */
	lastRecorded: string | null;
}

/** RunSummary.allocations (engine ≥ 1.18.0, issue #72). */
export interface RunAllocations {
	mode: AllocationMode;
	/** The band compareAllocations used (settings.allocationTolerance). */
	tolerance: number;
	/** Allocations the run used (a volume, a source, dates that read), matched to one of its farms or water users. */
	used: number;
	/** Allocations not matched to a node, or matched to one this run doesn't have. */
	notMatched: number;
	/** Per farm or water user with an allocation (node-id order), per water source it has one for. */
	nodes: RunAllocationNode[];
	/**
	 * Never written by the engine: the API sets it on a cap or full-allocation
	 * run read by a viewer kept from each registered volume, which reads that
	 * run's EWR verdicts and counts only (issue #523 finding I, backend
	 * allocations/verdictsOnly.ts); the summary's `withheld` names the rest.
	 */
	verdictsOnly?: true;
}

export interface RunAllocationNode {
	nodeId: string;
	name: string;
	/** Per water source the unit has an allocation for (surface first). */
	sources: RunAllocationSource[];
	/**
	 * 'fullAllocation' only: per water year of the run, the unit's abstraction
	 * demand before scaling (m³) and the registered volume (both sources, over
	 * the run's days of the year) it was scaled to.
	 */
	scaled?: { waterYear: number; demandM3: number; registeredM3: number }[];
}

export interface RunAllocationSource {
	waterSource: AllocationWaterSource;
	/** Surface water of a dam beside the river, measured at the river intake (engine ≥ 1.82.0, docs/model.md §2.12); absent otherwise. */
	measuredAt?: 'intake';
	/** Whole water years compared, and how many of them modelled use was above the registered volume plus the tolerance. */
	wholeYears: number;
	yearsOver: number;
	/** Mean modelled use and registered volume per whole water year (m³); null without a whole year. */
	meanModelledM3PerYear: number | null;
	meanRegisteredM3PerYear: number | null;
	/**
	 * Surface water of a dam on the river (engine ≥ 1.83.0, issue #507 item 7,
	 * docs/model.md §2.12): the dam's evaporation plus the seepage that doesn't
	 * return, mean m³ per whole water year (null without one). Shown beside the
	 * use, never counted in it; absent on any other source.
	 */
	meanDamLossesM3PerYear?: number | null;
	/**
	 * 'cap' only: the water years (part years included) whose use reached the
	 * cap, each with its budget (the whole year's registered volume) and the
	 * use (m³). Empty when the cap never bound.
	 */
	capReached?: { waterYear: number; budgetM3: number; usedM3: number }[];
	/**
	 * 'cap' only (engine ≥ 1.40.0): per water year (part years included), the
	 * days the licence limit bound: the source took all the room it had that
	 * day and the unit still went short (its deficit > 0), split by which
	 * limit set the room: `volumeDays` what was left of the year's volume,
	 * `rateDays` the maximum rate, `monthsDays` a month outside the months of
	 * use (the day's limit 0 with volume left). A year the volume is used up
	 * counts as volume, whatever the month. The run's own days: a run resumed
	 * inside a water year counts that year from the snapshot on. Only years
	 * with a bound day; empty when the limit never bound. Absent on older runs.
	 */
	limitBound?: AllocationLimitBound[];
}

/** One water year of RunAllocationSource.limitBound (engine ≥ 1.40.0). */
export interface AllocationLimitBound {
	waterYear: number;
	/** Days the limit bound; volumeDays + rateDays + monthsDays. */
	days: number;
	volumeDays: number;
	rateDays: number;
	monthsDays: number;
}

/** One node's groundwater abstraction in one water year (WP-3.9, RunSummary.groundwaterAnnualUse). */
export interface GroundwaterAnnualUse {
	nodeId: string;
	name: string;
	kind: 'farm' | 'user';
	/** The water year's starting calendar year: 2003 = 1 Oct 2003 – 30 Sep 2004. */
	waterYear: number;
	/** e.g. "2003/04". */
	label: string;
	/** Run days in this water year (a run's first and last years may be partial). */
	days: number;
	/** Everything pumped, m³: to the crop or user plus into the dam. */
	abstractionM3: number;
	/** The part pumped into the farm dam, m³ (0 without dam-target boreholes). */
	toDamM3: number;
	/** Stream depletion taken from the river at the node this water year, m³ (lagged, so it can include earlier years' pumping). */
	streamDepletionM3: number;
	/** Σ of the boreholes' annual caps, m³; null when any borehole that can pump has no cap. */
	annualCapM3: number | null;
	/**
	 * The GN 538 general authorisation's groundwater volume for the property,
	 * m³/a, for context, not a decision on legality: min(area × Table 2 rate,
	 * 40 000) from the node's `gaPropertyAreaHa` and `gaRateM3HaYear` (engine
	 * ≥ 1.12.0, ga538VolumeM3), else the 40 000 ceiling. Every engine before
	 * 1.12.0: the ceiling.
	 */
	gaLimitM3: number;
	/** How gaLimitM3 was found (engine ≥ 1.12.0): 'property' = area × rate; 'ceiling' = area or rate unknown, the 40 000 ceiling only. Absent on older runs (the ceiling). */
	gaBasis?: 'property' | 'ceiling';
	/**
	 * The most pumped (to the crop and into the dam) in any 12 consecutive
	 * calendar months ending in this water year, m³ (engine ≥ 1.12.0). GN 538's
	 * "year" is any 12 consecutive months, so a use split across 1 October can
	 * pass both water years and still exceed the GA. null when the run has no
	 * full 12 months ending in this year (its first months). Absent on older runs.
	 */
	rolling12MaxM3?: number | null;
	/** Per borehole, in id order; `id` null = the node's combined borehole capacity (WP-1.34). */
	boreholes: { id: string | null; name: string; abstractionM3: number; annualCapM3: number | null; capReached: boolean }[];
}

/** RunSummary.droughtRestriction (engine ≥ 1.54.0, WP-3.8, docs/model.md §2.7i). */
export interface DroughtRestrictionSummary {
	/** The rule as the run applied it. */
	rule: DroughtRestrictionRule;
	/**
	 * Per water year the run touches (ascending): its days in the run and the
	 * days at each level, index 0 = no restriction, then level 1 … n (the
	 * rule's levels in order). The days add up to `days`. Under the 'own'
	 * basis a day counts at the deepest level any unit was at.
	 */
	years: { waterYear: number; days: number; daysByLevel: number[] }[];
	/** The days at each level over the whole run (index 0 = none). */
	daysByLevel: number[];
	/** Days the level was decided (review dates in the run, and its first day when it starts inside a review period). */
	reviews: number;
	/** With an EWR trigger (engine ≥ 1.54.0): the reviews on which the site's EWR wasn't met the day before. */
	ewrReviews?: number;
	/**
	 * A run resumed from a model-state snapshot (engine ≥ 1.54.0): the state
	 * its first day starts from, so the self-check can redo it: the level each
	 * unit held the day before (null when resumed at the capture run's first
	 * day, which is decided as a fresh run's is), whether the EWR trigger's
	 * site failed the day before, and each farm dam's storage the day before.
	 */
	start?: { levelsBefore: Record<string, number> | null; ewrFailedBefore: boolean; damStorageBeforeM3: Record<string, number>; fillingBefore?: string[] };
	/**
	 * First filling (engine ≥ 1.70.0, docs/model.md §2.7i): each dam
	 * filling at the run's start (the reviews took the milder of the levels
	 * without and with it) because it came into service after the first day
	 * of the record and hadn't yet filled (in node-id order), its
	 * in-service date, and the first day it counted (it started the day at the
	 * mildest level's share of its capacity, or full without a level); null
	 * when it never did. Absent when no dam was filling.
	 */
	filling?: { nodeId: string; inServiceFrom: string; joinedOn: string | null }[];
	/**
	 * Per unit (farm, in id order): its mean abstraction demand, the mean after
	 * the restriction (what the unit asked its sources for) and the mean
	 * supplied, m³/day over the run. The cut is the first less the second.
	 */
	units: {
		nodeId: string;
		name: string;
		avgDemandM3Day: number;
		avgRestrictedDemandM3Day: number;
		avgSuppliedM3Day: number;
		/** The mean cut (demand − restricted demand) over the days a level was in force only, m³/day; null when none was. */
		avgCutOnRestrictedDaysM3Day: number | null;
		/** The unit's days at each level over the run (index 0 = none; engine ≥ 1.54.0): the catchment's under a shared basis, its own under 'own'. */
		daysByLevel: number[];
	}[];
	/**
	 * Per Priority user with a fixed restriction % (engine 1.86.0, issue #523
	 * B3, in id order; absent when none has one): the % (a share 0–1), its
	 * mean demand, the mean after the cut (what it asked the river and its
	 * boreholes for) and the mean taken, m³/day over the run, its mean cut on
	 * the days it was restricted, and its days at each level: the
	 * catchment's under a shared basis, the EWR trigger's alone under 'own'
	 * (a user has no dam of its own).
	 */
	users?: {
		nodeId: string;
		name: string;
		restrictionPct: number;
		avgDemandM3Day: number;
		avgRestrictedDemandM3Day: number;
		avgSuppliedM3Day: number;
		avgCutOnRestrictedDaysM3Day: number | null;
		daysByLevel: number[];
	}[];
}

export interface RunSummary {
	/**
	 * The run's historical days, those before its forecast tail, when it has
	 * one (engine ≥ 1.28.0, docs/model.md §2.4f): the record-wide figures
	 * (the land-cover threshold, the Reserve's curves, a full allocation's
	 * factors) read only these. Absent = every day. A saved run never has a
	 * tail of its own (forecast mode's summaries are the run without it).
	 */
	historyDays?: number;
	farms: FarmSummary[];
	/** Other water users (engine ≥ 0.22.0, WP-1.33); absent when the network has none. */
	users?: UserSummary[];
	/** Land-cover streamflow reductions (engine ≥ 0.24.0, WP-1.35); absent without land cover. */
	landCover?: LandCoverSummary;
	/**
	 * Groundwater abstraction per farm or other user and water year (engine ≥
	 * 0.36.0, WP-3.9, docs/model.md §2.7d): what its boreholes pumped (to the
	 * crop and into the dam), against their annual caps and the GN 538
	 * general-authorisation ceiling. One entry per node with boreholes per
	 * water year the run touches, nodes in id order, years ascending. The
	 * licensing comparisons (WARMS, WP-3.10) read their volumes here. Absent
	 * without boreholes, and on older runs.
	 */
	groundwaterAnnualUse?: GroundwaterAnnualUse[];
	/**
	 * The drought restriction rule's effect (engine ≥ 1.54.0, WP-3.8,
	 * docs/model.md §2.7i): its levels, the days each level was in force per
	 * water year and over the run, and per unit its mean demand before and
	 * after the restriction. Absent when the rule is off.
	 */
	droughtRestriction?: DroughtRestrictionSummary;
	/**
	 * Registered volumes against the run's use (engine ≥ 1.18.0, issue #72,
	 * ./allocations, docs/model.md §2.12a): the allocation mode the run ran
	 * with and, per farm or water user with an allocation, the whole water
	 * years compared (compareAllocations with settings.allocationTolerance).
	 * Absent when the input carries no allocations.
	 */
	allocations?: RunAllocations;
	/** Water balance of the runoff model (engine ≥ 0.5.0, GR4J runs only). */
	runoff?: RunoffBalance;
	/**
	 * Each land unit's own rain and runoff (engine ≥ 1.78.0, settings.unitRain
	 * `perUnit`, docs/model.md §2.4h, issue #482). Absent when the run forces
	 * GR4J with the catchment rain (the default).
	 */
	unitRain?: UnitRainSummary;
	/** How settings.rainStations forced the catchment and the units (issue #553, engine ≥ 1.91.0). */
	stations?: RainStationSummary;
	/**
	 * How the EWR was split between the units (engine ≥ 1.94.0,
	 * ./network/ewrSplit.ts): the split applied, the days its natural MAR was
	 * taken over and (≥ 1.105.0) where the units' runoff came from and which
	 * units ran on the catchment rain; 1.94.0 – 1.104.x also the retired
	 * setting asked for (`method`). Each unit's share is FarmSummary.ewrShare.
	 * From 1.105.0 (issue #616) the same shares split the flow under
	 * Fragmentation, the land-cover threshold and the senior users' claims, so
	 * this is the record of the unit shares. Absent on older runs (the flow
	 * share).
	 */
	ewrSplit?: EwrSplitInfo;
	/**
	 * Under Fragmentation, the forcing the share runs ran on (engine ≥ 1.105.0,
	 * issue #616): the Per unit setup's fingerprint (each unit's rule, record
	 * and factors), as a Fragmentation fit records it (FitRecord.forcing
	 * .shareRain), so the fit reads "Forcing changed since fit" when it moved.
	 * null when the run had no land unit; absent under Per unit (`unitRain`
	 * is it), on a resumed run, before 1.105.0, and from 1.109.0 (issue #658:
	 * Fragmentation is retired, so no run writes it). Kept so older runs read.
	 */
	shareRain?: UnitRainFingerprint | null;
	catchment: {
		meanNaturalFlowM3Day: number;
		meanSimulatedOutflowM3Day: number;
		/**
		 * Natural-flow volume / rain volume on the catchment over the run (engine
		 * ≥ 0.4.0); null without rain. Above 1 is physically impossible and warns.
		 */
		runoffCoefficient?: number | null;
		ewrDaysNotMet: number;
		/** ewrDaysNotMet ÷ the assessed days (all days, unless some were unassessed). */
		ewrFractionDaysNotMet: number;
		/**
		 * Days the outlet test couldn't judge: the EWR or the simulated outflow
		 * wasn't a finite number (ER-46). Never counted met; absent when none.
		 */
		ewrDaysUnassessed?: number;
		/**
		 * Where the daily EWR at the outlet came from when it isn't the
		 * pragmatic EWR (engine ≥ 1.77.0, settings.ewrDailySource): the method,
		 * the scaling, its inputs and the scale factor. Absent = the pragmatic
		 * EWR, and on older runs.
		 */
		outletEwr?: OutletEwrInfo;
		/**
		 * The outlet EWR test on the observed record vs the simulated outflow
		 * (engine ≥ 0.5.3). null when the run has no gauge or logger record
		 * (Pitman flow is naturalised, so it can't take the outlet test); absent
		 * on older runs.
		 */
		ewrAgreement?: EwrAgreement | null;
		/**
		 * The same EWR test at each gauge EWR site with a record of its own
		 * (engine ≥ 1.41.0, docs/model.md §2.10k): that gauge's record against
		 * its simulated outflow and its pragmatic EWR requirement, in node-id
		 * order. Absent when no such site has a record, and on older runs.
		 */
		ewrAgreementSites?: EwrAgreementSite[];
		/**
		 * Days the simulated outflow at the outlet is below 1 L/s (engine ≥
		 * 1.33.0, issue #71, ./reserve/riverMeasures.ts, docs/model.md §2.9e),
		 * over every day of the run. Absent without an outlet, and on older runs.
		 */
		noFlow?: NoFlowSummary;
	};
	calibration: CalibrationStats | null;
	/**
	 * Calibration statistics at every ticked location but the headline (issue #555; 1.110.0, issue #659,
	 * docs/model.md §2.10n), in summary.unitRain.zones' order: its record against its simulated outflow on its own
	 * window and exclusions, each with `siteNodeId`, `siteName` and `fitStatus` by its own fit record, so each is in
	 * or out of sample on its own. The outlet's, when it is ticked and not the headline, has the outlet node's id as
	 * `siteNodeId`. The headline's is `calibration`. Absent when the run applied no gauge location, and on older runs.
	 */
	calibrationZones?: CalibrationStats[];
	/**
	 * Curtailment targets per farm over settings.reportStart…reportEnd. Absent
	 * on runs stored before engine 0.3.0.
	 */
	curtailment?: CurtailmentSummary;
	/** EWR compliance grid; absent on runs saved by engines before 0.3.0. */
	ewrCompliance?: EwrCompliance;
	/**
	 * Monthly compliance with the Reserve's assurance rules at each EWR site
	 * that has a rule table (engine ≥ 0.21.0, ./reserve/assurance.ts), outlet
	 * first then gauges in node-id order. Absent when the project has no table,
	 * and on older runs.
	 */
	ewrAssurance?: EwrAssuranceSite[];
	/**
	 * The run's daily EWR at the outlet (`ewr`: the pragmatic EWR, the DRM TAB
	 * file or the DRM percentile tables, settings.ewrDailySource and
	 * catchment.outletEwr) judged month by month against the simulated outflow
	 * (engine ≥ 1.116.0, ./reserve/dailyMonths.ts, docs/model.md §2.9h): per
	 * complete calendar month, met when Σ outflow ≥ Σ EWR. Absent without an
	 * outlet, and on older runs.
	 */
	ewrDailyMonths?: EwrDailyMonths;
	/**
	 * Per EWR site (outlet first, then gauges by node id), the days each farm
	 * or water user upstream got its whole demand while the site's EWR (the
	 * daily requirement its charge follows) was not met (engine ≥ 1.33.0,
	 * issue #71, ./reserve/riverMeasures.ts, docs/model.md §2.9e). Absent
	 * without an EWR site, and on older runs.
	 */
	servedWhileEwrFails?: ServedWhileEwrFailsSite[];
	/**
	 * Simulated natural flow against the entered WR2012 reference (engine ≥
	 * 0.6.0); absent when the project has no reference, and on older runs.
	 */
	wr2012?: Wr2012Report;
	/**
	 * Input data-quality checks (engine ≥ 0.3.1). observedAgreement is null when
	 * the project doesn't have both observed flow records. seriesChecks and
	 * areaMismatches were added later and are absent on older runs.
	 */
	dataQuality?: {
		observedAgreement: ObservedAgreement | null;
		/**
		 * Negative values, outliers and flat-lines in the input series; from
		 * engine 0.5.2 also catchment-rain zero runs and water years far below
		 * CHIRPS (issue #2); from 0.18.0 also double-mass breaks against CHIRPS
		 * ('doublemass').
		 */
		seriesChecks?: SeriesCheck[];
		/**
		 * Farms whose area differs from high-MAP + low-MAP area by more than 1 %
		 * (audit W3). Engines up to 1.104.x only: 1.105.0 retired the high- and
		 * low-MAP areas with the Hi/Lo MAP method (issue #616), so a newer run
		 * carries none.
		 */
		areaMismatches?: AreaMismatch[];
		/**
		 * The double-mass curve of catchment rain against CHIRPS (engine ≥
		 * 0.18.0, ./doublemass.ts); null without both series or with too few
		 * judged water years, absent on older runs.
		 */
		doubleMass?: DoubleMass | null;
	};
	/**
	 * Hydrologist plausibility checks (engine ≥ 0.25.0, ./plausibility,
	 * model.md §2.10d): natural ≥ observed + abstraction per water year, EWR
	 * results by rain source, the double-mass curve of observed flow against
	 * rain, and dry-season low-flow duration curves. Report and warn only.
	 * Absent on older runs.
	 */
	plausibility?: PlausibilityChecks;
	/**
	 * The CHIRPS fallback bias correction (engine ≥ 0.7.0, ./rain.ts): the
	 * factors fitted per calendar month and how many run days used them. null
	 * when the project has no CHIRPS series; absent on older runs.
	 */
	chirpsCorrection?: ChirpsCorrection | null;
	/**
	 * The gap-filling product (engine ≥ 1.101.0, ./gapRain.ts,
	 * settings.gapRain): each product's fit and double-mass check, and which
	 * product filled each day. Absent with CHIRPS alone and on older runs.
	 */
	gapRain?: GapRainInfo | null;
	/**
	 * The days whose rain came from the forecast because neither catchment
	 * rain nor CHIRPS had a value (engine ≥ 0.28.0): a forecast can extend the
	 * run, and with it the reporting window, past the last recorded rain.
	 * null when the project has a forecast series but no day used it; absent
	 * without a forecast series and on older runs.
	 */
	forecastRain?: ForecastRainDays | null;
	/**
	 * Catchment rain treated as missing (engine ≥ 0.15.0, ./rain.ts, CR-20):
	 * the flagged zero runs and listed periods, and what filled them. null when
	 * the project has no catchment rain; absent on older runs.
	 */
	zeroRainInfill?: ZeroRainInfill | null;
	/**
	 * What settings.flowGapFill did to each record it fills (engine ≥ 1.23.0,
	 * ./flowGapFill.ts): its days counted over the run, the gaps and the
	 * donor's fit over the whole record. Absent when no record is filled.
	 */
	flowGapFill?: FlowFillSummary[];
	/** What settings.rainSource did (engine ≥ 0.30.0, ./rainSourcePeriods.ts); null without periods, absent before 0.30.0. */
	rainSource?: RainSourceInfo | null;
	/**
	 * How the daily A-pan series was used (engine ≥ 0.38.0, issue #45,
	 * ./evaporation/apanDaily.ts): the run days it covered and the days that
	 * fell back to the monthly means. Absent when the project has no daily
	 * A-pan series, and on older runs.
	 */
	apanDaily?: ApanDailyInfo;
	/**
	 * The A-pan per hydrological unit the run applied (engine ≥ 1.117.0,
	 * settings.apanUnits, docs/model.md §2.3b): the row each land unit ran on
	 * and whether it was its own, and the catchment row. Absent when the run
	 * read the one catchment row, and on older runs.
	 */
	apanUnits?: ApanUnitsRun;
	/**
	 * How the daily reference ET series was used (engine ≥ 1.104.0, issue
	 * #604 R5-E, ./evaporation/et0Daily.ts): whether GR4J read it (only under
	 * a monthly PE row), the run days it covered and the days that fell back
	 * to the row. Absent when the project has no such series, and on older runs.
	 */
	et0Daily?: Et0DailyInfo;
	/**
	 * Untagged multi-day accumulations in the catchment rain (engine ≥ 0.20.0,
	 * ./accumulation.ts, audit B4): the windows detected or listed, what the
	 * run did with each, and the days spread. null when the project has no
	 * catchment rain; absent on older runs.
	 */
	rainAccumulation?: RainAccumulationInfo | null;
	/**
	 * The engine's self-checks on this run's own output (engine ≥ 0.12.0,
	 * ./verify): the invariants the test suite asserts on random networks,
	 * run on the real catchment. Absent on older runs.
	 */
	verification?: RunVerification;
	/** Where the water went, per water year and over the run (engine ≥ 0.12.0). Absent on older runs. */
	waterBalance?: WaterBalance;
	/**
	 * The forecast days of a forecast-mode run (engine ≥ 0.37.0, WP-2.12,
	 * ./forecast.ts runForecastChecked): every other figure in this summary covers the days
	 * before `forecast.from` only. Absent on ordinary runs and older runs.
	 */
	forecast?: ForecastSummary;
	/**
	 * The drought badge's headline (engine 1.105.0, issue #620, ./drought/summary.ts, model.md §2.15b):
	 * the driest of SPI and SPEI over 3, 6 and 12 months for the last whole month of the run's history,
	 * from its own rain_final and pet, for the project list and the team portfolio. Never reads a
	 * forecast day. Absent on older runs.
	 */
	drought?: RunDrought;
	/**
	 * Assurance of supply per farm and user, stress classes and the water
	 * account (engine ≥ 0.32.0, WP-3.4, ./network/reliability.ts, model.md
	 * §2.11a–b). Absent on older runs.
	 */
	supplyAssurance?: SupplyAssurance;
	/**
	 * Each hydrological unit's EWR over the run (engine ≥ 1.116.0,
	 * ./network/unitEwr.ts, model.md §2.11c): the EWR required at the unit
	 * (its share plus the shares above it), the part of it the flow passing the
	 * unit covered, and its outflow. Farms, then other water users, in network
	 * order. Absent on older runs; the EWR page's map asks for a new run then.
	 */
	unitEwr?: UnitEwrMet[];
	/** Non-fatal problems (flow shares not summing to 1, missing series, …). */
	warnings: string[];
	/**
	 * The warnings above that have a stable code (engine ≥ 1.102.0, ./warningCodes.ts, issue #611): each with its
	 * code, the figures and names it reports, and its text exactly as in `warnings`, in the same order. Data checks,
	 * the rain chain and calibration so far; any other warning is in `warnings` only. Absent on older runs.
	 */
	warningCodes?: CodedWarning[];
	/**
	 * Never written by the engine: the summary fields the API left out for a
	 * viewer kept from each registered volume, on a cap or full-allocation run
	 * (`allocations.riverOutcomesOnly`, issue #523 finding I).
	 */
	withheld?: string[];
}

export type VerificationCheckId = 'balance' | 'workings' | 'soilWater' | 'runoff' | 'transfers' | 'reports' | 'ewrAttribution' | 'groundwater' | 'landCover' | 'allocations' | 'operatingRules' | 'droughtRestriction' | 'assurance';

export interface VerificationCheck {
	id: VerificationCheckId;
	/** What the check asserts, in words. */
	label: string;
	passed: boolean;
	/** The first broken property (node names and dates, not ids), null when passed. */
	detail: string | null;
}

export interface RunVerification {
	/** Every check passed. */
	passed: boolean;
	checks: VerificationCheck[];
	/**
	 * The largest |balance check| (column V) of any farm on any day, m³/day:
	 * float noise only, many orders of magnitude below the flows. null without farms.
	 */
	maxResidual: { valueM3Day: number; nodeId: string; name: string; date: string } | null;
}

/**
 * One water year's (or the whole run's) water balance. Volumes in m³ over the
 * period, depths in mm over the catchment. The network closes:
 * opening storage + farm runoff + transfers = consumptive use + outflow +
 * closing storage + residual, with consumptive use = supplied − return flow
 * and the residual float noise.
 */
export interface WaterBalanceRow {
	/** Start year of the water year (Oct–Sep); null for the whole-run row. */
	waterYear: number | null;
	days: number;
	/** Catchment rain after gap-filling (rain_final, mm; rain_areal with an areal rainfall correction, engine ≥ 1.13.0; under per-unit rain, engine ≥ 1.78.0, the units' area-weighted rain_used); null when the run has no rain series. */
	rainMm: number | null;
	/** Natural flow as depth over the catchment (mm); null without an area. */
	naturalFlowMm: number | null;
	/** naturalFlowMm / rainMm; null without rain or an area. */
	runoffCoefficient: number | null;
	/** Runoff model store balance (null on a stored legacy run, engine < 1.0.0). */
	runoff: {
		aetMm: number;
		exchangeMm: number;
		storageChangeMm: number;
		/** Rain the model used (rain_used, missing days 0) − AET − flow + exchange − Δstorage. */
		residualMm: number;
	} | null;
	naturalFlowM3: number;
	/** Σ farm runoff (I). Equals the natural flow when the farm shares sum to 1. */
	farmRunoffM3: number;
	openingStorageM3: number;
	demandM3: number;
	suppliedM3: number;
	returnFlowM3: number;
	/** Supplied − return flow: the water that leaves the river. */
	consumptiveUseM3: number;
	/** Net transfers between the units; 0 up to float noise (what transfer rules send out of the catchment, engine ≥ 1.86.0, is `externalTransferM3`). */
	transfersM3: number;
	/** Rain falling on the dams' surface (engine ≥ 0.16.0, audit N2); absent on older runs. */
	rainOnDamsM3?: number;
	/** Open-water evaporation from the dams (engine ≥ 0.16.0); absent on older runs. Seepage is in the outflow. */
	damEvaporationM3?: number;
	/** Evaporation from the river abstractions' pools (engines 1.65.0–1.85.x, docs/model.md §2.7j); their storage is in the opening and closing storage. Absent without a pool, and on every run from engine 1.86.0, where a pool is storage only (issue #523 B2); kept so a stored run reads. */
	poolEvaporationM3?: number;
	/** Other water users' consumptive use: taken − returned (engine ≥ 0.22.0, WP-1.33); absent without users. */
	otherUseM3?: number;
	/** Groundwater pumped into supply and (engine ≥ 0.36.0, WP-3.9) into the dams, a gain to the surface balance (engine ≥ 0.23.0, WP-1.34); absent without boreholes. */
	groundwaterM3?: number;
	/** Stream depletion taken from the river (WP-1.34); absent without boreholes. */
	streamDepletionM3?: number;
	/** Storage set into (+) or out of (−) the dams by settings.damStorageReset (engine ≥ 0.46.0, the review triggers), a gain; absent without it. */
	storageSetM3?: number;
	/** Runoff removed by land cover before it reached the farms (engine ≥ 0.24.0, WP-1.35); absent without land cover. */
	landCoverReductionM3?: number;
	/** Dam seepage lost from the catchment rather than returned below the dam (engine ≥ 0.35.0, WP-3.5); absent when all seepage returns. */
	damSeepageLostM3?: number;
	/** Released below the dams before irrigation (WP-3.5); part of the outflow, shown for information. Absent without a release rule. */
	damReleaseM3?: number;
	/** Lost on the way by river off-takes (engine ≥ 1.14.0): taken − delivered − what seeped back to the river (engine ≥ 1.42.0), a loss from the catchment; absent without off-takes. */
	conveyanceLossM3?: number;
	/** Lost into the river bed in the reaches between nodes (engine ≥ 1.75.0, docs/model.md §2.6b), a loss from the catchment; absent without bed losses. */
	reachLossM3?: number;
	/** Sent out of the catchment by transfer rules (engine ≥ 1.86.0, issue #523 B5, docs/model.md §2.6), out of the source dams; absent without such a rule. `transfersM3` is then the transfers between units only. */
	externalTransferM3?: number;
	/** The units' base-flow gains, from outside the catchment (engine 1.86.0, docs/model.md §2.6b), an in term; absent without one. */
	baseflowGainM3?: number;
	/** The units' base-flow losses, out of the catchment (engine 1.86.0); absent without one. */
	baseflowLossM3?: number;
	spillM3: number;
	outflowM3: number;
	closingStorageM3: number;
	/** opening + runoff + transfers + rain on dams + groundwater (+ storage set) − consumptive use − dam evaporation − pool evaporation (engines 1.65.0–1.85.x) − other use − stream depletion − seepage lost − conveyance losses − bed losses − transfers out of the catchment (engine ≥ 1.86.0) − outflow − closing (+ base-flow gains − base-flow losses, engine 1.86.0). */
	residualM3: number;
}

export interface WaterBalance {
	areaKm2: number | null;
	years: WaterBalanceRow[];
	total: WaterBalanceRow;
}

export interface ModelOutput {
	engineVersion: string;
	startDate: string;
	endDate: string;
	days: number;
	series: RunSeries[];
	summary: RunSummary;
	/**
	 * Forecast mode only (engine ≥ 0.37.0, WP-2.12, ./forecast.ts): the first day whose rain
	 * came from the forecast after the last observed rain day, null when the
	 * run has no forecast tail. Absent on ordinary runs.
	 */
	forecastFrom?: string | null;
}
