// Automatic calibration of the runoff model (issue #4 §3): GR4J, the only one
// since engine 1.0.0 removed the legacy b023 model (issue #16).
//
// What is scored is the *whole run*: runoff model → natural flow → the network (farms,
// dams, abstraction, transfers) → the series that matches the observed
// record, exactly as runModel scores it (simulated outflow: a gauge or logger
// measures the impacted river). So the
// fitted parameters describe the catchment's *natural* response and the
// network adds the human impacts on top.
//
// Validation is always reported:
// - split-sample (Klemeš 1986): fit on the first half of the observed days,
//   score the second half with those parameters;
// - differential split-sample, where the record allows it: fit on the driest
//   half of the water years, score the wettest half. A short, drought-heavy
//   record can't show how the model behaves in wet years, and the report says
//   so instead of hiding it. From engine 1.19.0 the years are ranked dry → wet
//   by the project's reference gauge (flow_reference_m3s, another river) when
//   it covers them, as a regional wet/dry index only: it is never scored;
// - independent record, when asked (`validationRecord`): the fitted
//   parameters scored against another observed record (a logger when the fit
//   used the gauge, or the reverse), over that record's own days. It tests
//   the fit against a second instrument, not just a second period.
import { hasRainInput } from '../rainSourcePeriods';
import { fromEpochDay, toEpochDay, waterYearIndex, waterYearLabel, waterYearOf } from '../calendar';
import { simulateNetwork } from '../network/simulate';
import { alignFlow } from '../prepare';
import { arealRainFactors, calibrationSeriesKey, CALIBRATION_FLOW_KINDS, type CalibrationFlowKind, type ModelInput } from '../project';
import { buildNetworkPlan, fillPlanOutletEwr, naturalAtOutlet, naturalReaches, pickObservedKind } from '../run';
import { calibrationSiteIndex } from './site';
import { zoneCompleteWaterYears, zoneCoverageNotes } from './zones';
import { headlineLocation, locationCalibrationSettings, locationName, locationParamsOf, resolveLocations, type LocationKey } from './locations';
import { MM_KM2_TO_M3, requireCatchmentAreaKm2 } from '../runoff/area';
import { gr4j } from '../runoff/gr4j';
import { GR4J_PARAMS, type Gr4jParams } from '../runoff/params';
import type { RunoffModelId } from '../runoff/types';
import { GR4J_NO_PET, hasPotentialEvaporation } from '../runoff/pet';
import { hasDailyApanValue } from '../evaporation/apanDaily';
import { hasDailyEt0Value } from '../evaporation/et0Daily';
import { resolveParams, resolveWarmupDays, runoffForcing, simulateRunoff, unitPetMm } from '../runoff/simulate';
import { simulateUnits, unitRainFingerprint, unitRainForcing, type UnitRainFingerprint } from '../runoff/unitRain';
import { rainStationSummary } from '../runoff/stationForcing';
import { catchmentStationFingerprint, type CatchmentStationFingerprint } from '../runoff/stationFingerprint';
import { runRain, wr2012Penalty, type Wr2012Penalty } from '../reference/wr2012';
import { wr2012FitStats, type Wr2012FitStats } from '../reference/wr2012Fit';
import { chirpsFactorSets, type ChirpsFactorSet } from '../rain';
import { dds, type DdsState } from './dds';
import { CALIBRATION_PARAMS, MAX_STARTS, type FitBounds, type ParamSet } from './params';
import { calibrationPriorError, currentPriorStart, priorBox, priorPenalty, priorStartParams, PRIOR_PARAMS, sameTarget, type CalibrationPrior, type ParamPriors, type PriorFitResult, type PriorParam } from './prior';
import { excludedDayMask, exclusionRanges } from './provenance';
import { bootstrapIntervals, scoreBenchmarks, type ScoreBenchmarks, type ScoreIntervals } from './bootstrap';
import { fitScores, objectiveLoss, type FitScores } from './objective';
import { OBJECTIVE_LABELS, type ObjectiveId } from './objectives';
import { forecastTail } from '../forecastTail';
import { prepareRun } from '../prepare';
import { recordRepresentativeness, type RecordRepresentativeness } from './representativeness';
import { censoredObserved, dayQuality, rainDayFlags, ratingOf, recordFlowFlags, scoringDays, siteQualityFlags, type DayQuality } from './dayFlags';

/** The run's rain × the areal factor of each day's water-year month (engine ≥ 1.13.0), as runModel's WR2012 check reads it. */
const arealRainOn = (rain: (number | null)[] | null, areal: readonly number[] | null, month: ArrayLike<number>) =>
	rain && areal ? rain.map((v, t) => (v === null ? null : v * areal[waterYearIndex(month[t]!)]!)) : rain;

const SEC_PER_DAY = 86_400;

export interface DateRange {
	/** Inclusive ISO dates. */
	start: string;
	end: string;
}

export interface CalibrateOptions {
	/** Runoff model to fit. Default: the project's settings.runoffModel. */
	model?: RunoffModelId;
	/** Default 'kgePrime'. */
	objective?: ObjectiveId;
	/**
	 * The box the search is free to explore, per parameter (issue #4 phase 6
	 * §"make the logger fit identifiable"): 'wide' (default) is each
	 * parameter's min/max (GR4J_PARAMS); 'typical' is Perrin et
	 * al.'s (2003) 80 % range (`typical`), tighter but not always enough to
	 * pin down a short, drought-dominated record either; 'prior' is the regional
	 * prior's p10–p90 box (issue #622, `prior` required; docs/model.md §2.10m).
	 * The starting point is clamped into whichever box is used.
	 */
	bounds?: FitBounds;
	/** Model runs per optimisation (the full fit, and each validation fit). Default 1 500. */
	budget?: number;
	/** Default 1. The same seed gives the same result. */
	seed?: number;
	/**
	 * Independent searches of the whole record, each from its own seed
	 * (`startSeed`); the best is kept and every start is reported, so nearly
	 * equal scores with scattered parameters show the record can't pin them
	 * down (calibration research CR-2). 1–MAX_STARTS; default 1. The app asks
	 * for DEFAULT_STARTS. Validation fits run once, from the best start.
	 */
	starts?: number;
	/**
	 * Parameters to fit; the rest keep their current value. Default: every
	 * parameter not fixed by default (GR4J X1, X3, X4, with X2 as set, normally
	 * 0).
	 */
	free?: string[];
	/**
	 * Periods left out of every score (a gauge outage, a known bad stretch),
	 * on top of the project's stored settings.calibrationExclusions, which
	 * always apply.
	 */
	exclusions?: DateRange[];
	/** Also run the split-sample and differential split-sample tests. Default true. */
	validate?: boolean;
	/**
	 * How the dry → wet test ranks water years (engine ≥ 1.19.0, issue #4
	 * phase 6, "make the logger fit identifiable" step 2): 'reference' by the
	 * reference gauge's (flow_reference_m3s) mean flow over each water year, a
	 * regional wet/dry index that never becomes a scoring target; 'observed' by
	 * the fitted record's own mean flow over its scored days. Default:
	 * 'reference' when the project has a reference gauge, else 'observed'. A
	 * reference that doesn't cover every candidate year (MIN_DAYS_PER_YEAR
	 * days each) falls back to 'observed', with a note.
	 */
	rankYearsBy?: DsstRanking;
	/**
	 * Another observed record to validate the fit against (e.g. the logger
	 * when the fit uses the gauge). Scored over that record's own observed
	 * days outside the exclusions, whatever the calibration window. Unset: no
	 * independent-record test. Set but missing from the project: none either,
	 * and a note says so.
	 */
	validationRecord?: CalibrationFlowKind;
	/** Progress after every model run; return true to cancel (the best so far is returned). */
	onProgress?: (p: CalibrationProgress) => boolean | void;
	/**
	 * The calibration location to fit (engine 1.106.0, issue #555; engine
	 * 1.110.0, issue #659; ./locations.ts, docs/model.md §2.10n): a ticked
	 * gauge's row of settings.calibrationZones by its node id, or null for the
	 * outlet's location (the top-level settings). Only that location's group
	 * (its own, borrowed and rest units) takes the candidate parameters; every
	 * other unit keeps its group's, and the fit reads the location's site,
	 * window, exclusions, record and quality flags
	 * (locationCalibrationSettings). Absent = the headline location
	 * (headlineLocation; with no gauge location, every unit takes the
	 * candidate: every engine before).
	 */
	zone?: string | null;
	/**
	 * The regional GR4J prior (engine 1.106.0, issue #622, ./prior.ts,
	 * docs/model.md §2.10m): with a weight over 0, every fit's loss adds
	 * weight × priorPenalty over the free parameters (the log-normal penalty);
	 * under `bounds: 'prior'` the search keeps to its p10–p90 box. It must be
	 * built for the fit's target: the catchment, or under calibration zones
	 * the zone being fitted (its gauge and land units). Absent: no prior, and
	 * the fit is every engine's before it, to the bit.
	 */
	prior?: CalibrationPrior;
	/**
	 * Also fit the whole record without the regional prior (engine 1.120.0,
	 * issue #622, docs/model.md §2.10m), so the report can say what the prior
	 * cost the fit: as many more optimisations as the fit has starts, from the
	 * same seeds, keeping the lowest loss (CR-2), with no prior penalty and,
	 * when the fit searched the prior's box, the wide box instead. The WR2012
	 * MAR penalty stays as the fit has it, so only the prior differs. When the
	 * starting parameters are the prior's ("Start from the prior": the start
	 * record, or the prior's p50s), the fit without it starts instead from
	 * GR4J's defaults for the free parameters (X1 350 mm, X3 90 mm, X4 1.7
	 * days, held inside the box it searches), so the prior has no say in it.
	 * Its result is `prior.unpriored`. Default false; ignored without a prior.
	 */
	fitWithoutPrior?: boolean;
}

/** 'unpenalised': the second full fit, without the WR2012 MAR penalty, run only when the penalty is on; 'unpriored': the full fit again without the regional prior, run only when asked (fitWithoutPrior). */
export type CalibrationStage = 'full' | 'split' | 'dsst' | 'unpenalised' | 'unpriored';

export interface CalibrationProgress {
	stage: CalibrationStage;
	/** For the full fit: which start this is (1-based), of how many. */
	start?: number;
	starts?: number;
	/** Model runs done in this stage, and the stage's budget. */
	evaluations: number;
	budget: number;
	/** Best objective score so far in this stage (higher is better). */
	best: number;
	/**
	 * Which of the fit's optimisations this is (1-based), of how many, in the order calibrate() runs them. The plan is
	 * the one the fit runs, so it leaves out a stage the engine skips (no dry → wet test with fewer than 4 qualifying
	 * water years, no unpenalised fit where no WR2012 penalty applies), and the progress bar needn't guess.
	 */
	optimisation?: number;
	optimisations?: number;
}

export interface ScoredPeriod {
	/**
	 * First and last observed day scored. For a set of days that isn't one
	 * stretch (the dry → wet test's years) this is only the envelope, and two
	 * disjoint sets can have overlapping envelopes: show `waterYears` then.
	 */
	start: string;
	end: string;
	/** Water years (by the calendar year they start in) with at least one scored day, ascending. */
	waterYears: number[];
	scores: FitScores;
	/**
	 * 90 % block-bootstrap intervals over water years of KGE′, NSE and the
	 * low/high-flow KGE′ (engine ≥ 1.19.0, CR-5); null with fewer than
	 * BOOTSTRAP_MIN_YEARS water years. Absent on a report or stored record
	 * made before them.
	 */
	intervals?: ScoreIntervals | null;
	/** The same scores for the mean-flow and day-of-year climatology benchmarks on these days (engine ≥ 1.19.0, CR-5); absent before. */
	benchmarks?: ScoreBenchmarks | null;
	/**
	 * The WR2012 five-statistic table on these days (CR-28, engine ≥ 1.19.0;
	 * reference/wr2012Fit.ts): null when no water year has all 12 months
	 * scored, absent on reports from before.
	 */
	wr2012Fit?: Wr2012FitStats | null;
}

export interface ValidationTest {
	/** Parameters fitted on the calibration part. */
	params: ParamSet;
	calibration: ScoredPeriod;
	validation: ScoredPeriod;
}

/** What ranked the dry → wet test's water years: the fitted record's own flow, or the reference gauge. */
export type DsstRanking = 'observed' | 'reference';

export interface DifferentialTest extends ValidationTest {
	/** Water years (by the calendar year they start in) fitted, and validated. */
	dryYears: number[];
	wetYears: number[];
	/** Mean observed flow (of the fitted record) of the wet years ÷ that of the dry years, however they were ranked. */
	wetDryRatio: number;
	/** What ranked the years (engine ≥ 1.19.0); absent on a report or fit record from before: 'observed'. */
	rankedBy?: DsstRanking;
}

/** The fitted parameters scored against a second observed record (`validationRecord`). */
export interface IndependentRecordTest extends ValidationTest {
	/** The record validated against. */
	flowKind: CalibrationFlowKind;
	/** What it was compared with: always the simulated outflow. */
	simulatedKey: 'simulated_outflow';
	/** Validation days that were also fitted to: when > 0 that part tests the instrument, not unseen days. */
	overlapDays: number;
}

/** One start of the full fit (`CalibrateOptions.starts`). */
export interface StartResult {
	seed: number;
	/** Every parameter of the model as this start left it (the free ones fitted). */
	params: ParamSet;
	/** The objective over the whole window, without any WR2012 penalty (higher is better). */
	score: number | null;
	/** The start the fit kept: the lowest loss, penalty included, first on a tie. */
	best: boolean;
}

export interface CalibrationReport {
	model: RunoffModelId;
	objective: ObjectiveId;
	/** The box the search explored (issue #4 phase 6 §"make the logger fit identifiable"; 'prior': the regional prior's, issue #622). */
	bounds: FitBounds;
	budget: number;
	seed: number;
	/** Starts of the full fit, and each one's result (`CalibrateOptions.starts`). */
	starts: number;
	startResults: StartResult[];
	free: string[];
	/** Best parameters over the whole window: what "Apply" would put in the form (settings.gr4j). */
	params: ParamSet;
	/** The parameters the project had, for comparison. */
	startParams: ParamSet;
	/** The flow record fitted to, and what it was compared with. */
	flowKind: string;
	/**
	 * Where it was scored (engine ≥ 1.41.0, settings.calibrationSiteNodeId):
	 * null = the outlet, else the gauge node whose record `flowKind` is and
	 * whose simulated flow (`simulatedKey`, that node's outflow) it was
	 * compared with. Absent on a report from before: the outlet.
	 */
	siteNodeId?: string | null;
	/** The stored series fitted to (engine ≥ 1.102.0, CalibrationProblem.flowSeriesId); absent when the input didn't say. */
	flowSeriesId?: string;
	/** The calibration location fitted (engine 1.106.0, issue #555): its gauge, null = the outlet's location (before 1.110.0: the site's own zone); absent without a gauge location. */
	zoneNodeId?: string | null;
	/** The land units the fitted parameters are for (engine 1.106.0); absent without a gauge location (every unit). */
	zoneUnits?: string[];
	/** The units among `zoneUnits` borrowed from elsewhere (settings.unitParamsFrom, engine 1.110.0); absent when none. */
	zoneBorrowed?: string[];
	simulatedKey: 'simulated_outflow';
	fit: ScoredPeriod;
	/** The project's current parameters scored on the same days. */
	before: ScoredPeriod;
	splitSample: ValidationTest | null;
	differential: DifferentialTest | null;
	/** Validation against `validationRecord`; null when unset, missing, or too short. */
	independentRecord: IndependentRecordTest | null;
	/** Plain-language limits of the validation (e.g. no wet years to test on). */
	notes: string[];
	/**
	 * The soft WR2012 MAR penalty (settings.wr2012.calibrationPenalty), when it
	 * was on: its weight, and the fit with and without it. null (or absent) when off.
	 */
	marPenalty?: MarPenaltyResult | null;
	/** The regional prior, when the fit used one (engine 1.106.0, issue #622): its penalty weight, box, ranges and provenance. Absent without. */
	prior?: PriorFitResult;
	/** Every period left out of the scores: the stored exclusions, then `exclusions`. */
	exclusions: DateRange[];
	/**
	 * How representative the scored days are of the long-term rainfall
	 * (engine ≥ 1.19.0, calibration research CR-34): their length, each scored
	 * water year's rain percentile, and the mean against the long-term mean.
	 * Absent before 1.19.0; null when the run has no rain to rank against.
	 */
	representativeness?: RecordRepresentativeness | null;
	/** The CHIRPS factors the fit's rain used, per fit range (engine ≥ 0.29.0; absent before, null without CHIRPS or in mode 'none'). */
	chirpsFactors?: ChirpsFactorSet[] | null;
	/** The per-unit forcing the fit ran under (engine ≥ 1.78.0, docs/model.md §2.4h); absent under catchment rain. */
	unitRain?: UnitRainFingerprint | null;
	/** Under Fragmentation (engines 1.105.0 to 1.108.x, issue #616), the forcing its share runs ran on; null without a land unit. No engine since writes it. */
	shareRain?: UnitRainFingerprint | null;
	/** The catchment's rainfall station the fit's rain read (engine ≥ 1.91.0, docs/model.md §2.4i); absent without one. */
	catchmentStation?: CatchmentStationFingerprint | null;
	/**
	 * The per-day quality flags of the fitted record and its rain (engine ≥
	 * 1.22.0, calibration research CR-18/22, ./dayFlags.ts): days by class,
	 * days scored, left out and censored, and what the record can't support.
	 * Absent before 1.22.0.
	 */
	dayQuality?: DayQuality | null;
	/**
	 * The fitted parameters scored on every observed day in the window
	 * outside the exclusion periods, flagged days included and nothing
	 * censored (engine ≥ 1.22.0, CR-19): the fit on all days, beside `fit` on
	 * the clean days. null when the flags left nothing out and censored
	 * nothing (it would equal `fit`); absent before 1.22.0.
	 */
	fitAllDays?: ScoredPeriod | null;
	/** Model runs used, over every stage. */
	evaluations: number;
	cancelled: boolean;
}

export interface MarPenaltyResult {
	/** Loss = (1 − objective) + weight × |ln(simulated MAR ÷ target)|, on natural flow (target = the nearer band bound outside a band). */
	weight: number;
	/** The MAR pulled towards (Mm³/a): the scaled WR2012 MAR for a single target, or the band's geometric mean. */
	targetMarMm3: number;
	/** The band bounds (Mm³/a, already at the modelled catchment's scale), when the penalty uses one; null for a single target. */
	marLowMm3: number | null;
	marHighMm3: number | null;
	basis: 'overlap' | 'whole';
	/** Simulated natural MAR ÷ target for the fitted (penalised) parameters. */
	marRatio: number;
	/** The same fit without the penalty, for comparison; null when cancelled before it ran. */
	unpenalised: { params: ParamSet; fit: ScoredPeriod; marRatio: number } | null;
}

/**
 * The WR2012 MAR penalty read on the natural flow at the outlet net of the
 * natural bed losses (engine ≥ 1.76.0, run.ts naturalAtOutlet), as the run's
 * WR2012 check reads it; the penalty itself when no reach loses.
 */
function netOfReachLosses(p: Wr2012Penalty | null, plan: Parameters<typeof naturalAtOutlet>[0], outflow: number): Wr2012Penalty | null {
	if (!p || !naturalReaches(plan) || outflow < 0) return p;
	const net = (natural: ArrayLike<number>) => naturalAtOutlet(plan, outflow, natural) ?? natural;
	return { ...p, simulatedMar: (natural) => p.simulatedMar(net(natural)), penalty: (natural) => p.penalty(net(natural)) };
}

/** Everything a calibration needs, built once: forcing, network plan, observed record, scored days. */
export interface CalibrationProblem {
	model: RunoffModelId;
	startDate: string;
	days: number;
	area: number;
	startParams: ParamSet;
	flowKind: string;
	/** Where the record is and the simulated flow is taken (engine ≥ 1.41.0): null = the outlet, else the gauge's node id. */
	siteNodeId: string | null;
	/** The calibration location fitted (engine 1.106.0, CalibrateOptions.zone): its gauge, null = the outlet's location; absent without a gauge location. */
	zoneNodeId?: string | null;
	/** The land units whose parameters the candidates move (engine 1.106.0); absent without a gauge location (every unit). */
	zoneUnits?: string[];
	/** The units among `zoneUnits` borrowed from elsewhere (engine 1.110.0); absent when none. */
	zoneBorrowed?: string[];
	/** The location fitted is the headline (engine 1.110.0): the WR2012 MAR penalty applies at it only. */
	headline?: boolean;
	/** The stored series the fitted record is (DailySeries.seriesId, engine ≥ 1.102.0): whose kept checks change the scored days. Null when the input doesn't say. */
	flowSeriesId: string | null;
	/** The calibration records at the site, in CALIBRATION_FLOW_KINDS order: the fitted one and any for independent validation. */
	records: CalibrationFlowKind[];
	/** Observed flow (m³/day), NaN where missing. */
	observed: Float64Array;
	/**
	 * Day indices scored: observed, inside the calibration window, outside
	 * every exclusion, and not left out by the quality flags (engine ≥ 1.22.0,
	 * settings.qualityFlags).
	 */
	scoredDays: Int32Array;
	/**
	 * The censoring bound (m³/day) on each scored above-rating day when the
	 * settings censor them, NaN elsewhere; null when nothing is censored
	 * (engine ≥ 1.22.0, ./dayFlags.ts censoredObserved).
	 */
	censor?: Float64Array | null;
	/** Every observed day in the window outside the exclusions, flags or not: what `fitAllDays` scores. */
	allDays?: Int32Array;
	/**
	 * Every run day inside the calibration window and outside the exclusions,
	 * observed or not, and the fitted record's per-day class on every run day
	 * (./dayFlags.ts flowDayFlags): what automated calibration's exclusion
	 * rule reads (./rules.ts flaggedYearExclusions, issue #153).
	 */
	windowDays?: Int32Array;
	flowFlags?: Uint8Array;
	/** The quality flags' summary (engine ≥ 1.22.0). */
	dayQuality?: DayQuality | null;
	/**
	 * The reference gauge (flow_reference_m3s, m³/s, NaN where missing) over
	 * the whole run, or null without one: only ever used to rank water years
	 * dry → wet, never scored (engine ≥ 1.19.0).
	 */
	reference?: Float64Array | null;
	/** Natural flow (m³/day) of the last simulate() call, filled up to the last scored day. */
	natural: Float64Array;
	/** The WR2012 MAR penalty when settings.wr2012.calibrationPenalty is on (and there is a reference), else null. */
	marPenalty: Wr2012Penalty | null;
	/** The exclusions applied: settings.calibrationExclusions, then the caller's. */
	exclusions: DateRange[];
	/** The CHIRPS factors the rain used (engine ≥ 0.29.0), for fit provenance. */
	chirpsFactors?: ChirpsFactorSet[] | null;
	/** The per-unit forcing (engine ≥ 1.78.0, settings.unitRain `perUnit`), for fit provenance; absent under catchment rain. */
	unitRain?: UnitRainFingerprint | null;
	/** The catchment's rainfall station (engine ≥ 1.91.0, §2.4i), for fit provenance; absent without one. */
	catchmentStation?: CatchmentStationFingerprint | null;
	/**
	 * The run's daily rain over the whole run as calibration reads it (catchment,
	 * else bias-corrected CHIRPS, else forecast, × the areal factor; null =
	 * missing), the long-term reference for `recordRepresentativeness`. null
	 * without a rain series.
	 */
	rain?: (number | null)[] | null;
	/** The simulated series to score (m³/day) for a parameter set. */
	simulate(p: ParamSet): Float64Array;
	/**
	 * Another observed record, for independent validation: its observed days
	 * outside the exclusions (the calibration window doesn't apply), and the
	 * series it is compared with. null when the project has no such series.
	 */
	record(kind: CalibrationFlowKind): RecordProblem | null;
}

/** A second observed record to score a parameter set against. */
export interface RecordProblem {
	kind: CalibrationFlowKind;
	/** Observed flow (m³/day), NaN where missing. */
	observed: Float64Array;
	scoredDays: Int32Array;
	/** As CalibrationProblem.censor, for this record's own rating. */
	censor?: Float64Array | null;
	/** Observed days outside the exclusions before the quality flags left any out. */
	observedDays?: number;
	simulate(p: ParamSet): Float64Array;
}

/** Build the calibration problem for a project. Throws when there is nothing to calibrate against. */
export function prepareCalibration(input: ModelInput, exclusions: DateRange[] = [], model?: RunoffModelId, zone?: LocationKey): CalibrationProblem {
	const run = prepareRun(input);
	// The fit reads a record's own missing periods as gaps, as the run does (engine ≥ 1.102.0, ../recordPeriods.ts).
	if (run.series !== input.series) input = { ...input, series: run.series };
	const { settings, days, startDate, aligned, month, warnings, start } = run;
	// Calibration locations (engine 1.110.0, issue #659, ./locations.ts): the groups the run applies, and the settings
	// this fit reads its site, window, exclusions, record, quality flags and start from (the location's: a gauge's row,
	// or the top level for the outlet). No gauge location: `locs` is null and every unit takes the candidate, as before.
	const baseParams = resolveParams<Gr4jParams>(GR4J_PARAMS, settings.gr4j, 'GR4J', warnings);
	const locs = resolveLocations(input.model.nodes, settings, baseParams, warnings);
	const headline = headlineLocation(input.model.nodes, settings);
	const zoneNodeId: LocationKey = zone === undefined ? headline : zone;
	const loc = locs?.locations.find((l) => l.key === zoneNodeId);
	if (zoneNodeId !== null && !loc) throw new Error(`no ticked calibration location at gauge node ${zoneNodeId}`);
	if (zoneNodeId === null && locs && !loc) throw new Error('the outlet is not a ticked calibration location: tick Calibrate here at the outlet, or fit a gauge');
	const cs = locationCalibrationSettings(settings, zoneNodeId);
	const modelId = model ?? settings.runoffModel;
	// Refused as runModel refuses it (runoff/simulate.ts).
	if (!hasPotentialEvaporation(settings, hasDailyApanValue(aligned('evap_apan_mm')), hasDailyEt0Value(aligned('evap_et0_mm')))) throw new Error(GR4J_NO_PET);
	const area = requireCatchmentAreaKm2(settings.calibration, input);
	// A gauge location's start: its row's parameters (in bounds, sanitizeCalibrationZones) over the catchment's, already warned of.
	const startParams: ParamSet = zoneNodeId === null ? { ...baseParams } : { ...resolveParams<Gr4jParams>(GR4J_PARAMS, cs.gr4j, 'GR4J', []) };
	const natural = new Float64Array(days);
	// The days before a forecast tail, which runModel's record-wide statistics read (engine ≥ 1.28.0).
	const { historyDays } = forecastTail(run);
	// Runoff from each unit's own rain (engine ≥ 1.78.0, docs/model.md §2.4h): each evaluation runs GR4J once per land
	// unit, into buffers the plan reads as the units' local inflow, and natural flow is their sum, as runModel's.
	const perUnit = unitRainForcing(
		{ settings, series: input.series ?? {}, nodes: input.model.nodes, startDate, days, aligned, chirpsCorrection: run.chirpsCorrection, historyDays, forecastRainSource: input.forecastRainSource ?? null, stations: run.stations?.context ?? null, stationInputs: input.stations ?? null },
		warnings,
		settings.unitRain?.pinned ?? undefined
	);
	const unitBuffers = perUnit ? perUnit.units.map((u) => ({ nodeId: u.nodeId, runoffM3Day: new Float64Array(days) })) : null;
	const { plan, topo, outletEwr, ewrSplit } = buildNetworkPlan(
		input,
		settings,
		days,
		month,
		aligned,
		natural,
		warnings,
		start,
		unitBuffers ? { unitRunoff: unitBuffers } : {},
		historyDays
	);

	// The site (engine ≥ 1.41.0, ./site.ts): the outlet's records and outflow, or an inner gauge's.
	const siteNodeId = cs.calibrationSiteNodeId ?? null;
	const siteIndex = calibrationSiteIndex(input.model.nodes, topo.outflow, siteNodeId);
	const series = input.series ?? {};
	const at = (k: CalibrationFlowKind) => series[calibrationSeriesKey(k, siteNodeId)];
	const siteSeries: ModelInput['series'] = siteNodeId === null ? series : Object.fromEntries(CALIBRATION_FLOW_KINDS.flatMap((k) => (at(k) ? [[k, at(k)!]] : [])));
	const kind = pickObservedKind(cs.calibrationFlowKind, siteSeries, warnings);
	if (!kind) {
		throw new Error(
			siteNodeId === null
				? 'no observed flow series to calibrate against: upload a gauge or logger record'
				: `no observed flow record at the calibration site "${input.model.nodes[siteIndex]!.name}": attach one to it on the Data page, or calibrate at the outlet`
		);
	}
	// A gauge's record is scored as stored: the gap filling is the outlet records' (prepareRun's flowFill), so it isn't read there.
	const observedOf = (k: CalibrationFlowKind) =>
		Float64Array.from(siteNodeId === null ? aligned(k) : alignFlow(at(k), start, days), (v) => (v === null ? NaN : v * SEC_PER_DAY));
	const observed = observedOf(kind);

	const d0 = run.start;
	const lo = cs.calibrationStart ? toEpochDay(cs.calibrationStart) - d0 : 0;
	const hi = cs.calibrationEnd ? toEpochDay(cs.calibrationEnd) - d0 : days - 1;
	const allExclusions: DateRange[] = [...exclusionRanges(cs.calibrationExclusions).map(({ start, end }) => ({ start, end })), ...exclusions];
	const excluded = excludedDayMask(allExclusions, startDate, days);
	const windowIdx: number[] = [];
	for (let t = Math.max(0, lo); t <= Math.min(days - 1, hi); t++) if (!excluded[t]) windowIdx.push(t);
	const allIdx = windowIdx.filter((t) => Number.isFinite(observed[t]!));
	if (allIdx.length < 30) {
		throw new Error(`only ${allIdx.length} observed days inside the calibration window (outside exclusions); at least 30 are needed`);
	}
	// Per-day quality flags (CR-18/19, ./dayFlags.ts): which observed days the objective scores, and which it censors.
	// The gauged ranges (settings.qualityFlags.ratings) are the outlet records' ratings, so a gauge's record has none:
	// no day of it can be flagged as extrapolated. The data checks' suspect days still apply.
	// The same classes the run stores as `observed_flow_quality` (recordFlowFlags).
	const qf = siteQualityFlags(cs.qualityFlags, siteNodeId);
	const flagsOf = (k: CalibrationFlowKind) => recordFlowFlags({ kind: k, series: siteSeries[k], start: d0, days, settings: cs, siteNodeId, flowFill: run.flowFill });
	const flags = flagsOf(kind);
	const scoring = scoringDays(windowIdx, flags, qf, ratingOf(qf, kind), days);
	const idx = scoring.idx;
	if (idx.length < 30) {
		throw new Error(
			`only ${idx.length} of the ${allIdx.length} observed days inside the calibration window are left once the quality flags leave out extrapolated, suspect or infilled days; ` +
				'at least 30 are needed: check the gauged range and how flagged days are treated (Calibration → Calibration record)'
		);
	}

	// The network is causal: nothing after the last scored day changes a
	// score, so each evaluation stops there (a full run is tens of ms on a
	// multi-decade record; a record that ends early saves the rest).
	const toM3 = area * 1000;
	const hasRain = hasRainInput(input.series, settings.rainSource, settings.rainStations);
	const areal = arealRainFactors(settings.arealRain);
	const warmupDays = resolveWarmupDays(settings.gr4j?.warmupDays, warnings);
	const forcing = runoffForcing(settings, { startDate, days, aligned });
	// Each unit's PE as the run's (the A-pan per hydro unit, engine ≥ 1.117.0; the catchment PE for every unit without it).
	const unitPet = perUnit ? unitPetMm(settings, { startDate, days, aligned }, perUnit.units, forcing.petMm) : null;
	const usedRain = runRain(aligned, hasRain, days);
	const rainFlags = usedRain ? rainDayFlags(aligned('rain_catchment_mm'), usedRain, run.rainSource?.column ?? null) : null;
	// The warm-up cycles the full forcing's historical days, as runModel's does,
	// so a scored day sees exactly the state a normal run would give it.
	const runoff = (p: ParamSet, n: number) => {
		if (perUnit) {
			// The same products and the same node-id order as the run's (runoff/simulate.ts unitNaturalFlow), so a scored
			// day's flow is runModel's to the bit.
			// Under calibration locations only the fitted location's group takes the candidate; the rest keep their group's.
			const paramsOf = locationParamsOf(locs, baseParams, { key: zoneNodeId, free: p as unknown as Gr4jParams });
			const traces = simulateUnits(perUnit.units, p as unknown as Gr4jParams, unitPet!, { warmupDays, trace: false, days: n, cycleDays: historyDays, ...(paramsOf ? { paramsOf } : {}) });
			natural.fill(0, 0, n);
			perUnit.units.forEach((u, k) => {
				const q = traces[k]!.qMm;
				const buf = unitBuffers![k]!.runoffM3Day;
				for (let t = 0; t < n; t++) {
					buf[t] = q[t]! * u.areaKm2 * MM_KM2_TO_M3;
					natural[t] = natural[t]! + buf[t]!;
				}
			});
			return;
		}
		const tr = simulateRunoff(gr4j, p as unknown as Gr4jParams, forcing, { warmupDays, trace: false, days: n, cycleDays: historyDays });
		for (let t = 0; t < n; t++) natural[t] = tr.qMm[t]! * toM3;
	};
	/** The series a record is scored against, simulated for days 0 … n − 1. */
	// Land cover (WP-1.35) reads the whole run's natural flow (its low-flow
	// threshold is the flow exceeded 75 % of the historical days), so a run
	// with land cover can't stop at the last scored day.
	// A daily outlet EWR scaled by natural MAR (engine ≥ 1.77.0, §2.9f) reads every historical day's natural flow too.
	const wholeRun = plan.nodes.some((nd) => nd.landCover) || outletEwr?.source.scaling === 'mar';
	// Each unit's natural MAR share (engine ≥ 1.94.0 for the EWR; from 1.105.0 every run's one share, §2.5, §2.5b) reads
	// the units' runoff over its period, the complete water years: the runoff runs to the period's end, the network
	// still stops at the last scored day.
	const splitRefill = ewrSplit.refill;
	const refillShares = ewrSplit.refillShares;
	const areaKm2 = outletEwr?.info.modelAreaKm2 ?? 0;
	const simulator = (scoredTo: number) => {
		const n = wholeRun ? days : scoredTo;
		const shortPlan = { ...plan, days: n };
		const runoffTo = splitRefill ? Math.max(n, splitRefill.days.to) : n;
		return (p: ParamSet): Float64Array => {
			runoff(p, runoffTo);
			// The unit shares follow each candidate's units' runoff, as a run on it would: the EWR and the land-cover
			// threshold read them as the network runs, and the senior users' claims are made again from them (engine
			// 1.105.0, issue #616).
			refillShares?.();
			// The daily outlet EWR from the DRM tables follows each candidate's natural flow, as a run on it would: after
			// the shares, which the natural flow crosses the units by when a reach loses.
			if (outletEwr) fillPlanOutletEwr(plan, topo.outflow, natural, outletEwr.source, areaKm2, historyDays, n);
			if (siteIndex < 0) return new Float64Array(days);
			return simulateNetwork(shortPlan).nodes[siteIndex]!.outflow;
		};
	};
	const lastAll = allIdx[allIdx.length - 1]!;
	return {
		model: modelId,
		startDate,
		days,
		area,
		startParams,
		flowKind: kind,
		siteNodeId,
		...(loc ? { zoneNodeId, zoneUnits: [...loc.units], ...(loc.borrowed.length ? { zoneBorrowed: [...loc.borrowed] } : {}) } : {}),
		headline: zoneNodeId === headline,
		flowSeriesId: siteSeries[kind]?.seriesId ?? null,
		records: CALIBRATION_FLOW_KINDS.filter((k) => !!siteSeries[k]),
		observed,
		scoredDays: idx,
		censor: scoring.censor,
		allDays: Int32Array.from(allIdx),
		windowDays: Int32Array.from(windowIdx),
		flowFlags: flags,
		dayQuality: dayQuality({
			flowKind: kind,
			settings: qf,
			windowIdx,
			flags,
			scoring,
			observed,
			rainFlags,
			zeroRunMask: run.zeroRain?.mask ?? null
		}),
		reference: input.series?.flow_reference_m3s ? Float64Array.from(aligned('flow_reference_m3s'), (v) => (v === null ? NaN : v)) : null,
		natural,
		// On natural flow, never the outflow: WR2012 flows are naturalised. They are net of WRSM's Bedloss
		// too, so with bed losses on (engine ≥ 1.76.0) on the natural flow at the outlet net of them.
		// Only the headline's group stands for the catchment (engine 1.110.0, engine-audit.md CZ2): another location moves
		// only its own group's flow, so the catchment's WR2012 MAR is no target for it.
		marPenalty: zoneNodeId !== headline ? null : netOfReachLosses(
			wr2012Penalty(
				settings.wr2012,
				startDate,
				idx[idx.length - 1]! + 1,
				area,
				arealRainOn(
					runRain(aligned, hasRain, idx[idx.length - 1]! + 1),
					areal,
					month
				)
			),
			plan,
			topo.outflow
		),
		exclusions: allExclusions,
		chirpsFactors: chirpsFactorSets(run.chirpsCorrection),
		...(perUnit ? { unitRain: unitRainFingerprint(settings.unitRain, perUnit.recipes) } : {}),
		...(run.stations?.catchment ? { catchmentStation: catchmentStationFingerprint(rainStationSummary(run.stations.context, run.stations.catchment, [], run.stations.plan?.map ?? null)) } : {}),
		rain: arealRainOn(usedRain, areal, month),
		// Up to the last observed day, flagged or not: `fitAllDays` scores those too.
		simulate: simulator(Math.max(idx[idx.length - 1]!, lastAll) + 1),
		record(k) {
			if (!siteSeries[k]) return null;
			const obs = k === kind ? observed : observedOf(k);
			const on: number[] = [];
			for (let t = 0; t < days; t++) if (!excluded[t]) on.push(t);
			const sc = scoringDays(on, k === kind ? flags : flagsOf(k), qf, ratingOf(qf, k), days);
			const n = sc.idx.length ? sc.idx[sc.idx.length - 1]! + 1 : 0;
			let observedDays = 0;
			for (const t of on) if (Number.isFinite(obs[t]!)) observedDays++;
			return { kind: k, observed: obs, scoredDays: sc.idx, censor: sc.censor, observedDays, simulate: simulator(n) };
		}
	};
}

/**
 * What a fit at an inner gauge (engine ≥ 1.41.0) leaves out: the gauged
 * ranges and gap filling are the outlet records' settings, and the run's own
 * EWR test stays the outlet's.
 */
export const siteNote = (name: string): string =>
	`Scored at the gauge "${name}": its record against the simulated flow there. The gauged ranges and gap filling in Calibration → Calibration record are the outlet records', so none applies to this record. A run scores its calibration statistics here too; the outlet's EWR test stays the outlet's.`;

const unitsText = (units: number, borrowed = 0) => `${units} land unit${units === 1 ? '' : 's'}${borrowed ? ` (${borrowed} of them borrowed from elsewhere, Parameters from)` : ''}`;

/** A fit of a gauge location that isn't the headline (engine 1.106.0, issue #555; 1.110.0, issue #659): what it moves and what it leaves. */
export const zoneNote = (name: string, units: number, borrowed = 0): string =>
	`Fitted the calibration location at the gauge "${name}": the parameters of its group's ${unitsText(units, borrowed)} only, on that gauge's record against the simulated flow there, with every location fitted before it at its own parameters. The gauged ranges, gap filling and WR2012 MAR penalty are the outlet's, so none applies to this record; the run's headline statistics stay at the headline location.`;

/** A fit of the outlet's location when it isn't the headline (engine 1.110.0, issue #659). */
export const outletLocationNote = (units: number, borrowed = 0): string =>
	`Fitted the outlet's location: the parameters of its group's ${unitsText(units, borrowed)}, with every location fitted before it at its own parameters. The WR2012 MAR penalty applies at the headline location only, so not here.`;

/** A fit of the headline's group when other locations apply (engine 1.106.0; 1.110.0: any location can be the headline). */
export const siteZoneNote = (units: number, borrowed = 0): string =>
	`Fitted the headline location's group: the parameters of its ${unitsText(units, borrowed)}, with the units of every other calibration location at their own parameters.`;

/** Observed and simulated values on the given days. */
function pair(obs: Float64Array, sim: Float64Array, idx: Int32Array): [Float64Array, Float64Array] {
	const o = new Float64Array(idx.length);
	const s = new Float64Array(idx.length);
	for (let i = 0; i < idx.length; i++) {
		o[i] = obs[idx[i]!]!;
		s[i] = sim[idx[i]!]!;
	}
	return [o, s];
}

/** Water year of each of the given run days. */
function yearsOf(pb: CalibrationProblem, idx: Int32Array): Int32Array {
	const d0 = toEpochDay(pb.startDate);
	return Int32Array.from(idx, (t) => waterYearOf(d0 + t));
}

/**
 * Score a parameter set on the given days of a record (the calibration
 * record by default), with the scores' bootstrap intervals and benchmarks
 * unless `bare` (a start's score, where only the objective is read). Given
 * `benchFrom` (a validation period's calibration days on the same record),
 * the benchmarks are built from those days' flows (engine ≥ 1.62.0, CR-5).
 */
function scored(
	pb: CalibrationProblem,
	p: ParamSet,
	idx: Int32Array,
	rec: Pick<RecordProblem, 'observed' | 'simulate' | 'censor'> = pb,
	bare = false,
	benchFrom?: Int32Array
): ScoredPeriod {
	const sim = rec.simulate(p);
	// Censored above-rating days count as met once the simulation reaches the highest gauging (CR-19).
	const observed = censoredObserved(rec.observed, sim, idx, rec.censor ?? null);
	const [o, s] = pair(observed, sim, idx);
	const d0 = toEpochDay(pb.startDate);
	const years = yearsOf(pb, idx);
	const out: ScoredPeriod = {
		start: fromEpochDay(d0 + idx[0]!),
		end: fromEpochDay(d0 + idx[idx.length - 1]!),
		waterYears: [...new Set(years)].sort((a, b) => a - b),
		scores: fitScores(o, s, years),
		wr2012Fit: wr2012FitStats(d0, observed, sim, idx)
	};
	if (bare) return out;
	out.intervals = bootstrapIntervals(o, s, years);
	out.benchmarks = scoreBenchmarks(
		o,
		Int32Array.from(idx, (t) => d0 + t),
		years,
		undefined,
		benchFrom?.length
			? { o: Float64Array.from(benchFrom, (t) => rec.observed[t]!), days: Int32Array.from(benchFrom, (t) => d0 + t) }
			: undefined
	);
	return out;
}

interface FitResult {
	params: ParamSet;
	/** The best loss found (minimised; penalty included when on). */
	loss: number;
	evaluations: number;
	cancelled: boolean;
}

/**
 * One optimisation of a calibration as it ended, JSON-safe, so a server job
 * can store it and a later one finish the report from it
 * (prepareCalibrationFits): `loss` null is a loss of +∞ (no finite
 * evaluation). The in-process calibrate() goes through the same form, so the
 * two can't differ.
 */
export interface FitOutcome {
	params: ParamSet;
	loss: number | null;
	evaluations: number;
	cancelled: boolean;
}

const toOutcome = (r: FitResult): FitOutcome => ({ params: r.params, loss: Number.isFinite(r.loss) ? r.loss : null, evaluations: r.evaluations, cancelled: r.cancelled });
const fromOutcome = (o: FitOutcome): FitResult => ({ params: o.params, loss: o.loss ?? Infinity, evaluations: o.evaluations, cancelled: o.cancelled });

/** Seed of start `i` (0-based) of a fit seeded `seed`: start 0 is the seed itself, so one start reproduces a single-start fit. */
export const startSeed = (seed: number, i: number): number => (seed + i * 1_000_003) % 2 ** 31;

/** Starts within this of the best score count as reaching it. */
export const NEAR_BEST = 0.01;
/** A parameter whose near-best starts span more than this share of its search range is called unidentifiable. */
export const SCATTER_SHARE = 0.1;

/**
 * What the starts say about the fit: parameters the near-best starts
 * disagree on (equifinality), or starts that stopped short of the best.
 * Nothing when there is one start or they agree.
 */
export function startsNotes(
	objective: ObjectiveId,
	results: readonly StartResult[],
	specs: readonly { key: string; label: string; unit: string; lo: number; hi: number }[],
	/** The regional prior's penalty was on (issue #622): the start kept is the one with the lowest penalised loss, not the best score. */
	priorPenalised = false
): string[] {
	const scored = results.filter((r): r is StartResult & { score: number } => r.score !== null);
	if (scored.length < 2) return [];
	const label = OBJECTIVE_LABELS[objective].replace(/ \(.*\)$/, '');
	const top = Math.max(...scored.map((r) => r.score));
	const near = scored.filter((r) => r.score >= top - NEAR_BEST);
	const out: string[] = [];
	const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
	const scattered = specs
		.map((s) => {
			const v = near.map((r) => r.params[s.key]!);
			const lo = Math.min(...v);
			const hi = Math.max(...v);
			return { s, lo, hi, share: s.hi > s.lo ? (hi - lo) / (s.hi - s.lo) : 0 };
		})
		.filter((x) => x.share > SCATTER_SHARE);
	if (near.length >= 2 && scattered.length) {
		const low = Math.min(...near.map((r) => r.score));
		out.push(
			`${near.length} of ${results.length} starts reach nearly the same ${label} (${fmt(low)}–${fmt(top)}) with ` +
				scattered.map((x) => `${x.s.label} from ${fmt(x.lo)} to ${fmt(x.hi)}${x.s.unit ? ` ${x.s.unit}` : ''}`).join(', ') +
				': the record can’t pin these down, so the fitted values are one choice among near-equals.'
		);
	}
	const short = scored.filter((r) => r.score < top - NEAR_BEST);
	if (short.length) {
		out.push(
			`${short.length} of ${results.length} starts stopped short of the best ${label} (lowest ${fmt(Math.min(...short.map((r) => r.score)))} against ${fmt(top)}); ` +
				(priorPenalised
					? 'the start with the lowest loss, the regional prior’s penalty included, is kept, so it need not be the one with the best score.'
					: 'the best is kept. If many do, a larger budget may find better parameters.')
		);
	}
	return out;
}

function fit(
	pb: CalibrationProblem,
	idx: Int32Array,
	free: string[],
	objective: ObjectiveId,
	budget: number,
	seed: number,
	stage: CalibrationStage,
	onProgress: CalibrateOptions['onProgress'],
	penalty: Wr2012Penalty | null = null,
	bounds: FitBounds = 'wide',
	start?: { start: number; starts: number },
	prior: FitPrior | null = null,
	step: FitStepOptions = {},
	from: ParamSet = pb.startParams
): FitResult | { paused: DdsState } {
	const specs = free.map((k) => CALIBRATION_PARAMS[pb.model].find((s) => s.key === k)!);
	const p: ParamSet = { ...pb.startParams };
	const obs = new Float64Array(idx.length);
	for (let i = 0; i < idx.length; i++) obs[i] = pb.observed[idx[i]!]!;
	const sim = new Float64Array(idx.length);
	const years = yearsOf(pb, idx);
	// Censored days (CR-19): positions and bounds, so each evaluation sets the observation the objective reads.
	const cen: number[] = [];
	if (pb.censor) for (let i = 0; i < idx.length; i++) if (!Number.isNaN(pb.censor[idx[i]!]!)) cen.push(i);
	const loss = (x: Float64Array) => {
		for (let j = 0; j < specs.length; j++) p[specs[j]!.key] = x[j]!;
		const full = pb.simulate(p);
		for (let i = 0; i < idx.length; i++) sim[i] = full[idx[i]!]!;
		for (const i of cen) {
			const c = pb.censor![idx[i]!]!;
			obs[i] = sim[i]! >= c ? sim[i]! : c;
		}
		const l = objectiveLoss(objective, obs, sim, years);
		const m = penalty ? l + penalty.penalty(pb.natural) : l;
		// The regional prior's log-normal penalty over the free parameters (issue #622), when its weight is over 0.
		return prior && prior.weight > 0 ? m + prior.weight * priorPenalty(prior.ranges, p) : m;
	};
	const res = dds(
		loss,
		specs.map((s) => boxOf(s, bounds, prior)),
		{
			budget,
			seed,
			x0: specs.map((s) => from[s.key]!),
			onEvaluation: (n, f) => onProgress?.({ stage, ...start, evaluations: n, budget, best: 1 - f }) === true,
			...(step.resume ? { resume: step.resume } : {}),
			...(step.pause ? { pause: step.pause } : {})
		}
	);
	if (res.paused) return { paused: res.state };
	const params: ParamSet = { ...pb.startParams };
	specs.forEach((s, j) => (params[s.key] = res.x[j]!));
	return { params, loss: res.f, evaluations: res.evaluations, cancelled: res.stopped };
}

/** The prior as a fit reads it: its weight, and its ranges for the free parameters only (a fixed one is no choice of the fit's). */
interface FitPrior {
	weight: number;
	ranges: Partial<ParamPriors>;
	box: ReturnType<typeof priorBox>;
}

/** A parameter's search box: GR4J's min/max, Perrin's typical range, or the prior's p10–p90 (inside the min/max). */
function boxOf(s: (typeof CALIBRATION_PARAMS)['gr4j'][number], bounds: FitBounds, prior: FitPrior | null): { min: number; max: number } {
	if (bounds === 'prior') return prior!.box[s.key as PriorParam];
	return bounds === 'typical' ? { min: s.typical[0], max: s.typical[1] } : { min: s.min, max: s.max };
}

/** Days grouped by water year, for water years with at least `minDays` scored days. */
function waterYears(pb: CalibrationProblem, minDays: number): { year: number; idx: number[]; mean: number }[] {
	const d0 = toEpochDay(pb.startDate);
	const by = new Map<number, number[]>();
	for (const t of pb.scoredDays) {
		const wy = waterYearOf(d0 + t);
		let list = by.get(wy);
		if (!list) by.set(wy, (list = []));
		list.push(t);
	}
	return [...by.entries()]
		.filter(([, idx]) => idx.length >= minDays)
		.map(([year, idx]) => ({ year, idx, mean: idx.reduce((a, t) => a + pb.observed[t]!, 0) / idx.length }));
}

/**
 * Mean reference flow of each water year of the run with at least `minDays`
 * reference days (over the whole water year, whatever the calibration
 * window: a regional index of how wet the year was).
 */
export function referenceYearMeans(reference: ArrayLike<number>, startDate: string, minDays: number): Map<number, number> {
	const d0 = toEpochDay(startDate);
	const by = new Map<number, { sum: number; n: number }>();
	for (let t = 0; t < reference.length; t++) {
		const v = reference[t]!;
		if (!Number.isFinite(v)) continue;
		const wy = waterYearOf(d0 + t);
		const y = by.get(wy);
		if (y) {
			y.sum += v;
			y.n++;
		} else by.set(wy, { sum: v, n: 1 });
	}
	const out = new Map<number, number>();
	for (const [wy, y] of by) if (y.n >= minDays) out.set(wy, y.sum / y.n);
	return out;
}

/** How a record is named in the notes. */
const RECORD_NAME: Record<CalibrationFlowKind, string> = {
	flow_observed_m3s: 'gauge record',
	flow_logger_m3s: 'logger record'
};

/** Fewest observed days an independent record is scored on (as for the calibration record). */
const MIN_RECORD_DAYS = 30;

/** A validation score this much below its calibration score is called out. */
export const VALIDATION_DROP = 0.2;

/**
 * Plain-language limits of the validation: a score that falls sharply on the
 * part of the record the model wasn't fitted to, or a dry → wet test resting
 * on very few years.
 */
export function validationNotes(
	objective: ObjectiveId,
	split: ValidationTest | null,
	dsst: DifferentialTest | null,
	independent: IndependentRecordTest | null = null
): string[] {
	const out: string[] = [];
	const label = OBJECTIVE_LABELS[objective].replace(/ \(.*\)$/, '');
	const drop = (t: ValidationTest) => {
		const a = t.calibration.scores[objective];
		const b = t.validation.scores[objective];
		return a !== null && b !== null && a - b > VALIDATION_DROP ? [a, b] : null;
	};
	const s = split && drop(split);
	if (s) {
		out.push(
			`On the split-sample test ${label} falls from ${s[0]!.toFixed(2)} (the half the model was fitted to) to ${s[1]!.toFixed(2)} (the other half): ` +
				'the fit does not carry over well, so treat results outside the calibration period with caution.'
		);
	}
	const d = dsst && drop(dsst);
	if (d) {
		out.push(
			`Fitted to the dry years, ${label} falls from ${d[0]!.toFixed(2)} to ${d[1]!.toFixed(2)} on the wet years: wet-year behaviour is uncertain.`
		);
	}
	if (dsst && dsst.wetYears.length < 3) {
		out.push(
			`The dry → wet test rests on ${dsst.dryYears.length} dry and ${dsst.wetYears.length} wet water year${dsst.wetYears.length === 1 ? '' : 's'}, too few for a firm conclusion.`
		);
	}
	const r = independent && drop(independent);
	if (r) {
		out.push(
			`Scored against the ${RECORD_NAME[independent!.flowKind]} instead, ${label} falls from ${r[0]!.toFixed(2)} to ${r[1]!.toFixed(2)}: ` +
				'the fit does not hold on the other instrument. Check which record measures this river before trusting either.'
		);
	}
	if (independent && independent.overlapDays > 0) {
		out.push(
			`${independent.overlapDays} of the ${independent.validation.scores.days} days scored against the ${RECORD_NAME[independent.flowKind]} were also fitted to: ` +
				'that part tests the instrument, not the model on days it never saw.'
		);
	}
	return out;
}

const MIN_DAYS_PER_YEAR = 180;

/** Qualifying water years (MIN_DAYS_PER_YEAR scored days each) the dry → wet test needs: half dry, half wet. */
export const DSST_MIN_WATER_YEARS = 4;

/**
 * The water years of the record a fit scores with at least MIN_DAYS_PER_YEAR scored days, ascending: the years the
 * dry → wet test ranks (dsstSetup), read by the same rule from the same problem (prepareCalibration with these
 * options), so an estimate made before a fit (issue #894) knows whether the test will run: it runs with
 * DSST_MIN_WATER_YEARS or more. Throws as calibrate() would on a problem it can't fit.
 */
export function qualifyingWaterYears(input: ModelInput, opts: Pick<CalibrateOptions, 'exclusions' | 'model' | 'zone'> = {}): number[] {
	return waterYears(prepareCalibration(input, opts.exclusions, opts.model, opts.zone), MIN_DAYS_PER_YEAR)
		.map((y) => y.year)
		.sort((a, b) => a - b);
}
const WET_DRY_CONTRAST = 1.5;

/**
 * The prior as the fits read it, after checking it (issue #622): null with no
 * prior. Throws on a prior that can't be one, `bounds: 'prior'` without one, a
 * prior that would do nothing (no weight, no box), or one built for another
 * target than the fit's (the catchment, or the calibration zone fitted).
 */
function fitPriorOf(p: CalibrationPrior | undefined, bounds: FitBounds, free: readonly string[], pb: CalibrationProblem): FitPrior | null {
	if (!p) {
		if (bounds === 'prior') throw new Error('the prior bounds need a regional prior');
		return null;
	}
	const err = calibrationPriorError(p);
	if (err) throw new Error(err);
	if (!(p.weight > 0) && bounds !== 'prior') throw new Error('a regional prior with no penalty weight is used only as the search box (bounds “prior”)');
	const t = p.provenance.target;
	const units = pb.zoneUnits ? [...pb.zoneUnits] : null;
	if (!sameTarget(t, { zoneNodeId: units === null ? null : (pb.zoneNodeId ?? null), units })) {
		throw new Error(
			units === null
				? 'the regional prior was built for a calibration zone, but this fit is of the whole catchment: build the prior for the catchment'
				: 'the regional prior was built for another target than the calibration zone fitted: build it for this zone’s land units'
		);
	}
	const ranges: Partial<ParamPriors> = {};
	for (const k of free) if (k in p.ranges) ranges[k as PriorParam] = p.ranges[k as PriorParam];
	return { weight: p.weight, ranges, box: priorBox(p.ranges) };
}

/**
 * What a fit with the regional prior says about it (issue #622): what it did,
 * a free parameter its box pins (clipped to GR4J's bounds or with no spread),
 * and when the prior has no skill or no score.
 */
export function priorNotes(p: CalibrationPrior, bounded: boolean, free: readonly string[] = []): string[] {
	const n = p.provenance.donors.length;
	const how = [p.weight > 0 ? `a penalty of weight ${p.weight} pulled the parameters toward its medians` : null, bounded ? 'the search kept to its p10–p90 box' : null]
		.filter(Boolean)
		.join(', and ');
	const out = [`The fit used the regional GR4J prior from ${n} donor basin${n === 1 ? '' : 's'} of ${p.provenance.donorCount} (${p.provenance.dataset}${p.provenance.synthetic ? ', invented donors' : ''}): ${how}.`];
	if (bounded) {
		const box = priorBox(p.ranges);
		const pinned = free.filter((k): k is PriorParam => k in box && !(box[k as PriorParam].max - box[k as PriorParam].min > 1e-9));
		if (pinned.length) out.push(`The prior’s box holds ${pinned.join(', ')} at one value (no spread among the donors, or clipped to GR4J’s bounds), so the fit doesn’t move ${pinned.length === 1 ? 'it' : 'them'}.`);
	}
	const skill = p.provenance.leaveOneOutSkill;
	if (skill === null || skill <= 0) {
		out.push(
			skill === null
				? 'The prior has no leave-one-out score (too few donors), so how well it predicts a catchment’s parameters is unknown.'
				: `The prior has no skill: left out in turn, the donors’ parameters are predicted no better than by the plain median of the others (skill ${skill.toFixed(2)}).`
		);
	}
	return out;
}

/**
 * What the regional prior cost the fit (issue #622, CalibrateOptions.fitWithoutPrior):
 * the objective with and without it over the whole record. Every objective is
 * higher-better, so the cost is the score without it less the score with it. A
 * fit with the prior that scores higher is said so, with the difference, and not
 * read as a gain: it may be the search's luck as much as the prior's.
 */
export function priorCostNote(objective: ObjectiveId, withPrior: Pick<ScoredPeriod, 'scores'>, without: Pick<ScoredPeriod, 'scores'>): string {
	const label = OBJECTIVE_LABELS[objective].replace(/ \(.*\)$/, '');
	const a = withPrior.scores[objective];
	const b = without.scores[objective];
	if (a === null || a === undefined || b === null || b === undefined) return `Fitted again without the regional prior, but ${label} can’t be scored on one of the two fits, so what the prior cost is unknown.`;
	const cost = b - a;
	const head = `Without the regional prior the fit scores ${label} ${b.toFixed(3)}, against ${a.toFixed(3)} with it`;
	// Shown to three places, so a difference under 0.0005 either way is a tie, not "0.000".
	if (cost.toFixed(3) === '0.000' || cost.toFixed(3) === '-0.000') return `${head}: the two fits score the same.`;
	if (cost > 0) return `${head}: the prior cost ${cost.toFixed(3)} of ${label}.`;
	return `${head}: the fit with the prior scored ${(-cost).toFixed(3)} higher; the comparison can’t separate that from search luck.`;
}

/** How one optimisation of a fit may be paused and resumed (prepareCalibrationFits). */
export interface FitStepOptions {
	/** Go on from a paused optimisation's state. */
	resume?: DdsState;
	/** Asked after every model run: true pauses the optimisation there, to go on later from its state. */
	pause?: (evaluations: number) => boolean;
}

/** One optimisation of a fit: what it fits to (`idx`), from which seed, and with or without the WR2012 penalty. */
interface FitTask {
	stage: CalibrationStage;
	seed: number;
	idx: Int32Array;
	penalty: boolean;
	/** False for the fit without the regional prior (fitWithoutPrior): no prior penalty, and the wide box for the prior's. */
	prior?: boolean;
	/** Where the search starts, when not the problem's starting parameters (the fit without the prior, after "Start from the prior"). */
	x0?: ParamSet;
	start?: { start: number; starts: number };
}

/** The dry → wet test's water years, ranked once before any fit (calibrate's differential split-sample). */
interface DsstSetup {
	notes: string[];
	/** Null when the record has too few water years to test. */
	split: { dry: { year: number; idx: number[]; mean: number }[]; wet: { year: number; idx: number[]; mean: number }[]; di: Int32Array; wi: Int32Array; rankedBy: DsstRanking } | null;
	years: number;
}

/** What decides which optimisations a fit makes, all known before its first model run (plannedFits). */
export interface FitPlanShape {
	/** Searches over the whole record (CR-2); clamped to 1…MAX_STARTS as the fit clamps them. */
	starts: number;
	/** The split-sample test, and the dry → wet test when `dsst`, run (CalibrateOptions.validate). */
	validate: boolean;
	/** The record has at least 4 water years of MIN_DAYS_PER_YEAR scored days, so the dry → wet test can run. */
	dsst: boolean;
	/** The WR2012 MAR penalty applies at the location fitted (on in the settings, a reference, the headline location), so a fit without it runs too. */
	penalty: boolean;
	/** A regional prior with fitWithoutPrior: the fit runs again without it, once per start. */
	unpriored: boolean;
}

/** One optimisation a fit plans to make, in the order it runs them; `start` on the starts of a fit with several. */
export interface PlannedFit {
	stage: CalibrationStage;
	start?: { start: number; starts: number };
}

/** The starts a fit makes for CalibrateOptions.starts: 1…MAX_STARTS, whole. */
export const fitStarts = (starts: number | undefined): number => Math.min(MAX_STARTS, Math.max(1, Math.floor(starts ?? 1)));

/**
 * The optimisations a fit makes, in order (issue #865): the starts over the whole record, then the split-sample and
 * dry → wet tests as they apply, then the fit without the WR2012 penalty where it applies, then one per start without
 * the regional prior. The one rule the fit itself builds its optimisations from (setupCalibration), so an estimate
 * read from it (each optimisation one budget of model runs) is the plan the fit runs. Pure.
 */
export function plannedFits(s: FitPlanShape): PlannedFit[] {
	const starts = fitStarts(s.starts);
	const at = (i: number) => (starts > 1 ? { start: { start: i + 1, starts } } : {});
	const out: PlannedFit[] = [];
	for (let i = 0; i < starts; i++) out.push({ stage: 'full', ...at(i) });
	if (s.validate) {
		out.push({ stage: 'split' });
		if (s.dsst) out.push({ stage: 'dsst' });
	}
	if (s.penalty) out.push({ stage: 'unpenalised' });
	// Last, so a fit without it keeps every index (issue #622).
	if (s.unpriored) for (let i = 0; i < starts; i++) out.push({ stage: 'unpriored', ...at(i) });
	return out;
}

/** Everything a fit fixes before its first model run: the problem, the search and the optimisations in order. */
interface CalibrationSetup {
	objective: ObjectiveId;
	bounds: FitBounds;
	budget: number;
	seed: number;
	starts: number;
	pb: CalibrationProblem;
	specs: (typeof CALIBRATION_PARAMS)['gr4j'];
	free: string[];
	prior: FitPrior | null;
	penalty: Wr2012Penalty | null;
	all: Int32Array;
	split: { a: Int32Array; b: Int32Array } | null;
	dsst: DsstSetup | null;
	/** The optimisations in the order calibrate() runs them: the starts, then split, dry → wet and unpenalised as they apply. */
	tasks: FitTask[];
	/** Index in `tasks` of each validation optimisation, or -1; `unpriored` is the first of `starts` optimisations without the prior. */
	at: { split: number; dsst: number; unpenalised: number; unpriored: number };
}

function setupCalibration(input: ModelInput, opts: CalibrateOptions): CalibrationSetup {
	const objective = opts.objective ?? 'kgePrime';
	const bounds = opts.bounds ?? 'wide';
	// A number of runs, before any model run (round 4 H3): NaN starts planned no full fit and the report crashed reading
	// the best of none, and an infinite budget never ended. Small positive budgets still rise to 10, starts cap at
	// MAX_STARTS.
	if (opts.starts !== undefined && !(Number.isFinite(opts.starts) && opts.starts >= 1)) throw new Error(`starts must be a whole number from 1 to ${MAX_STARTS}, not ${opts.starts}`);
	if (opts.budget !== undefined && !(Number.isFinite(opts.budget) && opts.budget > 0)) throw new Error(`the budget must be a positive number of model runs, not ${opts.budget}`);
	if (opts.seed !== undefined && !Number.isFinite(opts.seed)) throw new Error(`the seed must be a finite number, not ${opts.seed}`);
	const budget = Math.max(10, Math.floor(opts.budget ?? 1500));
	const seed = opts.seed ?? 1;
	const starts = fitStarts(opts.starts);
	const pb = prepareCalibration(input, opts.exclusions, opts.model, opts.zone);
	const specs = CALIBRATION_PARAMS[pb.model];
	const free = opts.free ?? specs.filter((s) => !s.fixedByDefault).map((s) => s.key);
	if (free.length === 0) throw new Error('no parameters to calibrate');
	const unknown = free.filter((k) => !specs.some((s) => s.key === k));
	if (unknown.length) throw new Error(`not a calibratable ${pb.model} parameter: ${unknown.join(', ')}`);
	const prior = fitPriorOf(opts.prior, bounds, free, pb);
	const penalty = pb.marPenalty;
	const all = pb.scoredDays;
	const validate = opts.validate !== false;

	let split: CalibrationSetup['split'] = null;
	let dsst: DsstSetup | null = null;
	if (validate) {
		// Split-sample: first half of the observed days vs the second.
		const half = Math.floor(all.length / 2);
		split = { a: all.slice(0, half), b: all.slice(half) };
		dsst = dsstSetup(pb, opts);
	}
	const unpriored = !!(prior && opts.fitWithoutPrior);
	// The fit without the prior starts where the fit with it would have without "Start from the prior".
	const x0 = unpriored && startedFromPrior(input, opts.prior!, pb.startParams) ? defaultStart(pb.startParams, free, unpriorBounds(bounds)) : undefined;
	const at = { split: -1, dsst: -1, unpenalised: -1, unpriored: -1 };
	// The optimisations in order, from the one rule calibrationPlan reports before a fit (plannedFits).
	const tasks: FitTask[] = plannedFits({ starts, validate, dsst: !!dsst?.split, penalty: !!penalty, unpriored }).map((p, k): FitTask => {
		const start = p.start ? { start: p.start } : {};
		const i = (p.start?.start ?? 1) - 1;
		// Each validation fit's index; the first of the fits without the prior.
		if (p.stage !== 'full' && at[p.stage] < 0) at[p.stage] = k;
		switch (p.stage) {
			case 'full':
				return { stage: 'full', seed: startSeed(seed, i), idx: all, penalty: true, ...start };
			case 'split':
				return { stage: 'split', seed: seed + 1, idx: split!.a, penalty: true };
			case 'dsst':
				return { stage: 'dsst', seed: seed + 2, idx: dsst!.split!.di, penalty: true };
			case 'unpenalised':
				return { stage: 'unpenalised', seed, idx: all, penalty: false };
			case 'unpriored':
				return { stage: 'unpriored', seed: startSeed(seed, i), idx: all, penalty: true, prior: false, ...(x0 ? { x0 } : {}), ...start };
		}
	});
	return { objective, bounds, budget, seed, starts, pb, specs, free, prior, penalty, all, split, dsst, tasks, at };
}

/**
 * Differential split-sample: driest half of the water years vs the wettest,
 * ranked by the reference gauge when it covers them (a regional index, never
 * scored), else by the fitted record's own flow.
 */
function dsstSetup(pb: CalibrationProblem, opts: CalibrateOptions): DsstSetup {
	const notes: string[] = [];
	const years = waterYears(pb, MIN_DAYS_PER_YEAR);
	const want: DsstRanking = opts.rankYearsBy ?? (pb.reference ? 'reference' : 'observed');
	let rankedBy: DsstRanking = 'observed';
	let rankOf = new Map(years.map((y) => [y.year, y.mean]));
	if (want === 'reference' && years.length >= DSST_MIN_WATER_YEARS) {
		if (!pb.reference) {
			notes.push('The project has no reference gauge, so the dry → wet test ranks water years by their own observed flow.');
		} else {
			const ref = referenceYearMeans(pb.reference, pb.startDate, MIN_DAYS_PER_YEAR);
			const missing = years.filter((y) => !ref.has(y.year)).map((y) => y.year);
			if (missing.length) {
				notes.push(
					`The reference gauge has fewer than ${MIN_DAYS_PER_YEAR} days in ${missing.length} of the ${years.length} water years the dry → wet test uses ` +
						`(${missing.map((y) => `WY ${waterYearLabel(y)}`).join(', ')}), so it ranks them by their own observed flow instead.`
				);
			} else {
				rankOf = ref;
				rankedBy = 'reference';
			}
		}
	}
	years.sort((x, y) => rankOf.get(x.year)! - rankOf.get(y.year)!);
	if (years.length < DSST_MIN_WATER_YEARS) return { notes, split: null, years: years.length };
	const k = Math.floor(years.length / 2);
	const dry = years.slice(0, k);
	const wet = years.slice(years.length - k);
	const idxOf = (ys: typeof years) => Int32Array.from(ys.flatMap((y) => y.idx).sort((p, q) => p - q));
	return { notes, split: { dry, wet, di: idxOf(dry), wi: idxOf(wet), rankedBy }, years: years.length };
}

/** Run optimisation `k` of a set-up fit, or pause it (`step.pause`) and say where it stands. */
function runFitTask(c: CalibrationSetup, k: number, onProgress: CalibrateOptions['onProgress'], step: FitStepOptions = {}): FitResult | { paused: DdsState } {
	const t = c.tasks[k];
	if (!t) throw new Error(`the fit has no optimisation ${k + 1}`);
	const noPrior = t.prior === false;
	const plan = { optimisation: k + 1, optimisations: c.tasks.length };
	const progress: CalibrateOptions['onProgress'] = onProgress && ((p) => onProgress({ ...p, ...plan }));
	return fit(c.pb, t.idx, c.free, c.objective, c.budget, t.seed, t.stage, progress, t.penalty ? c.penalty : null, noPrior ? unpriorBounds(c.bounds) : c.bounds, t.start, noPrior ? null : c.prior, step, t.x0);
}

/**
 * Whether the fit's starting parameters are the prior's ("Start from the prior"):
 * the start record for the prior's target still holds them, or they are the
 * prior's p50s (priorStartParams).
 */
function startedFromPrior(input: ModelInput, prior: CalibrationPrior, start: ParamSet): boolean {
	if (currentPriorStart(input.settings.gr4jPrior, prior.provenance.target, start as Partial<Gr4jParams>)) return true;
	const p50 = priorStartParams(prior.ranges);
	return PRIOR_PARAMS.every((k) => Math.abs(start[k]! - p50[k]) <= 1e-9 * Math.max(1, Math.abs(p50[k])));
}

/** GR4J's default start for the free parameters, held inside the box searched; the fixed ones as the fit has them. */
function defaultStart(start: ParamSet, free: readonly string[], bounds: FitBounds): ParamSet {
	const out: ParamSet = { ...start };
	for (const s of CALIBRATION_PARAMS.gr4j) {
		if (!free.includes(s.key)) continue;
		const { min, max } = boxOf(s, bounds, null);
		out[s.key] = Math.min(max, Math.max(min, s.default));
	}
	return out;
}

/** The box the fit without the prior searches: the fit's own, or the wide box where the fit searched the prior's. */
function unpriorBounds(b: FitBounds): FitBounds {
	return b === 'prior' ? 'wide' : b;
}

/**
 * The optimisations calibrate() will make for this input and these options, before any model run (issue #865): the
 * plan its progress events count (`optimisation` of `optimisations`), with a dry → wet test the record is too short
 * for, or an unpenalised fit where no WR2012 penalty applies, left out. Throws as calibrate() would on a problem it
 * can't fit.
 */
export function calibrationPlan(input: ModelInput, opts: Omit<CalibrateOptions, 'onProgress'> = {}): PlannedFit[] {
	return setupCalibration(input, opts).tasks.map(({ stage, start }) => (start ? { stage, start } : { stage }));
}

/** Calibrate a runoff model's parameters against the project's observed flow. */
export function calibrate(input: ModelInput, opts: CalibrateOptions = {}): CalibrationReport {
	const c = setupCalibration(input, opts);
	// Through the stored form, as a server job's optimisations are (prepareCalibrationFits), so the two can't differ.
	return calibrationReport(input, opts, c, (k) => toOutcome(runFitTask(c, k, opts.onProgress) as FitResult));
}

/**
 * A calibration whose optimisations are run one at a time, each pausable, so
 * a server can spread one fit over several background jobs (docs/model.md
 * §2.10j, backend calibration/store.ts): `fit(k)` runs optimisation k (or
 * pauses it, handing back its state to resume from), and `report` builds the
 * report from every optimisation's outcome. The report is calibrate()'s with
 * the same input and options, to the bit, however the optimisations were
 * paused and resumed and in however many jobs (calibrate.test.ts pins it).
 * No progress and no cancel: a job that stops simply doesn't store its work.
 */
export interface CalibrationFits {
	/** Optimisations the fit makes, in order (the starts, then the validation fits, then the one without the WR2012 penalty, then one per start without the prior). */
	readonly count: number;
	/** Model runs each optimisation makes. */
	readonly budget: number;
	fit(k: number, step?: FitStepOptions): { done: FitOutcome } | { paused: DdsState };
	report(outcomes: readonly FitOutcome[]): CalibrationReport;
}

/** Set up a fit to run in steps (CalibrationFits). Throws where calibrate() would, before any model run. */
export function prepareCalibrationFits(input: ModelInput, opts: Omit<CalibrateOptions, 'onProgress'> = {}): CalibrationFits {
	const c = setupCalibration(input, opts);
	return {
		count: c.tasks.length,
		budget: c.budget,
		fit(k, step = {}) {
			const r = runFitTask(c, k, undefined, step);
			return 'paused' in r ? r : { done: toOutcome(r) };
		},
		report(outcomes) {
			if (outcomes.length !== c.tasks.length) throw new Error(`the fit has ${c.tasks.length} optimisations, not ${outcomes.length}`);
			return calibrationReport(input, opts, c, (k) => outcomes[k]!);
		}
	};
}

/** The report from a set-up fit, taking each optimisation's outcome from `fitAt` in calibrate()'s order (it stops at a cancel). */
function calibrationReport(input: ModelInput, opts: CalibrateOptions, c: CalibrationSetup, fitAt: (k: number) => FitOutcome): CalibrationReport {
	const { objective, bounds, budget, seed, starts, pb, specs, free, prior, penalty, all } = c;
	let evaluations = 0;
	let cancelled = false;
	const take = (k: number) => {
		const r = fromOutcome(fitAt(k));
		evaluations += r.evaluations;
		cancelled ||= r.cancelled;
		return r;
	};

	// The whole record from each start; the lowest loss is kept (CR-2).
	const fulls: { seed: number; r: FitResult }[] = [];
	for (let i = 0; i < starts && !cancelled; i++) fulls.push({ seed: c.tasks[i]!.seed, r: take(i) });
	const kept = fulls.reduce((b, x) => (x.r.loss < b.r.loss ? x : b), fulls[0]!);
	const params = kept.r.params;
	const startResults: StartResult[] = fulls.map((x) => ({
		seed: x.seed,
		params: x.r.params,
		score: scored(pb, x.r.params, all, pb, true).scores[objective],
		best: x === kept
	}));
	// How typical the scored years' rain is of the long-term record (CR-34).
	const representativeness = pb.rain ? recordRepresentativeness(pb.rain, pb.startDate, all) : null;
	const notes: string[] = [...(representativeness?.notes ?? [])];
	let splitSample: ValidationTest | null = null;
	let differential: DifferentialTest | null = null;

	if (c.split && !cancelled) {
		// Split-sample: first half of the observed days vs the second.
		const { a, b } = c.split;
		const p1 = take(c.at.split).params;
		splitSample = { params: p1, calibration: scored(pb, p1, a), validation: scored(pb, p1, b, pb, false, a) };
	}
	if (c.dsst && !cancelled) {
		// Differential split-sample: driest half of the water years vs the wettest (dsstSetup).
		notes.push(...c.dsst.notes);
		if (!c.dsst.split) {
			notes.push(
				`The record has ${c.dsst.years} water year${c.dsst.years === 1 ? '' : 's'} with at least ${MIN_DAYS_PER_YEAR} observed days, too few to fit on dry years and test on wet ones. ` +
					'How the model behaves in wet years is weakly constrained.'
			);
		} else {
			const { dry, wet, di, wi, rankedBy } = c.dsst.split;
			const pd = take(c.at.dsst).params;
			const meanOf = (ys: typeof dry) => ys.reduce((s, y) => s + y.mean * y.idx.length, 0) / ys.reduce((s, y) => s + y.idx.length, 0);
			const ratio = meanOf(wet) / meanOf(dry);
			differential = {
				params: pd,
				calibration: scored(pb, pd, di),
				validation: scored(pb, pd, wi, pb, false, di),
				dryYears: dry.map((y) => y.year).sort((p, q) => p - q),
				wetYears: wet.map((y) => y.year).sort((p, q) => p - q),
				wetDryRatio: ratio,
				rankedBy
			};
			if (ratio < WET_DRY_CONTRAST) {
				notes.push(
					(rankedBy === 'reference'
						? `The years the reference gauge ranks wettest carry only ${ratio.toFixed(1)}× the observed flow of those it ranks driest, so there are no clearly wet years to test on. `
						: `The wettest years in the record carry only ${ratio.toFixed(1)}× the flow of the driest, so there are no clearly wet years to test on. `) +
						'How the model behaves in wet years is weakly constrained.'
				);
			}
		}
	}
	let independentRecord: IndependentRecordTest | null = null;
	if (opts.validationRecord) {
		const want = opts.validationRecord;
		const rec = pb.record(want);
		if (!rec) {
			notes.push(
				pb.siteNodeId === null
					? `The project has no ${RECORD_NAME[want]}, so the fit was not validated against one.`
					: `The calibration site has no ${RECORD_NAME[want]}, so the fit was not validated against one.`
			);
		} else if (rec.scoredDays.length < MIN_RECORD_DAYS) {
			const flagged = (rec.observedDays ?? rec.scoredDays.length) - rec.scoredDays.length;
			notes.push(
				`The ${RECORD_NAME[want]} has only ${rec.scoredDays.length} observed days outside the exclusions` +
					(flagged > 0 ? ` once the quality flags leave out ${flagged} extrapolated, suspect or infilled days` : '') +
					`, too few to validate against (at least ${MIN_RECORD_DAYS}).`
			);
		} else {
			const fitted = new Set(all);
			let overlapDays = 0;
			for (const t of rec.scoredDays) if (fitted.has(t)) overlapDays++;
			independentRecord = {
				flowKind: want,
				simulatedKey: 'simulated_outflow',
				params,
				calibration: scored(pb, params, all),
				validation: scored(pb, params, rec.scoredDays, rec),
				overlapDays
			};
		}
	}
	let marPenalty: MarPenaltyResult | null = null;
	if (penalty) {
		const ratio = (p: ParamSet) => {
			pb.simulate(p);
			return penalty.simulatedMar(pb.natural) / penalty.targetMarMm3;
		};
		let unpenalised: MarPenaltyResult['unpenalised'] = null;
		if (!cancelled) {
			// The same fit without the penalty, so its effect is visible.
			const p0 = take(c.at.unpenalised).params;
			unpenalised = { params: p0, fit: scored(pb, p0, all), marRatio: ratio(p0) };
		}
		marPenalty = {
			weight: penalty.weight,
			targetMarMm3: penalty.targetMarMm3,
			marLowMm3: penalty.marLowMm3,
			marHighMm3: penalty.marHighMm3,
			basis: penalty.basis,
			marRatio: ratio(params),
			unpenalised
		};
	}
	// The same fit without the regional prior, when asked (issue #622): what the prior cost the fit.
	let unpriored: PriorFitResult['unpriored'] = undefined;
	if (prior && c.at.unpriored >= 0) {
		unpriored = null;
		// One optimisation per start, as the fit with the prior has; the lowest loss is kept (CR-2).
		const runs: FitResult[] = [];
		for (let i = 0; i < starts && !cancelled; i++) runs.push(take(c.at.unpriored + i));
		if (runs.length) {
			const p0 = runs.reduce((b, x) => (x.loss < b.loss ? x : b), runs[0]!).params;
			unpriored = { params: p0, bounds: unpriorBounds(bounds), fit: scored(pb, p0, all), penaltyAtFit: priorPenalty(prior.ranges, p0) };
		}
	}
	notes.push(...validationNotes(objective, splitSample, differential, independentRecord));
	notes.push(
		...startsNotes(
			objective,
			startResults,
			free.map((k) => {
				const s = specs.find((x) => x.key === k)!;
				const { min: lo, max: hi } = boxOf(s, bounds, prior);
				return { key: k, label: s.label, unit: s.unit, lo, hi };
			}),
			!!prior && prior.weight > 0
		)
	);
	const borrowed = pb.zoneBorrowed?.length ?? 0;
	if (pb.zoneUnits && pb.headline === false) {
		if (pb.zoneNodeId != null) notes.push(zoneNote(locationName(input.model.nodes, pb.zoneNodeId), pb.zoneUnits.length, borrowed));
		else notes.push(outletLocationNote(pb.zoneUnits.length, borrowed));
	} else {
		if (pb.siteNodeId !== null) notes.push(siteNote(locationName(input.model.nodes, pb.siteNodeId)));
		if (pb.zoneUnits) notes.push(siteZoneNote(pb.zoneUnits.length, borrowed));
	}
	// Under calibration locations each step warns of a short record or no dry year at its gauge (issue #555).
	if (pb.zoneUnits) {
		const at = locationName(input.model.nodes, pb.siteNodeId);
		notes.push(...zoneCoverageNotes(at, zoneCompleteWaterYears(pb.startDate, pb.allDays ?? all).length, differential !== null));
	}
	if (opts.prior) notes.push(...priorNotes(opts.prior, bounds === 'prior', free));
	const fitClean = scored(pb, params, all);
	if (unpriored) notes.push(priorCostNote(objective, fitClean, unpriored.fit));
	if (cancelled) notes.push('Calibration was cancelled: the parameters are the best found before it stopped.');

	// The fit on every observed day, flagged ones included and nothing censored (CR-19), when the flags changed anything.
	const allDays = pb.allDays ?? all;
	const fitAllDays =
		allDays.length !== all.length || (pb.dayQuality?.censoredDays ?? 0) > 0 ? scored(pb, params, allDays, { observed: pb.observed, simulate: pb.simulate, censor: null }) : null;
	return {
		model: pb.model,
		objective,
		bounds,
		budget,
		seed,
		starts,
		startResults,
		free,
		params,
		startParams: pb.startParams,
		flowKind: pb.flowKind,
		siteNodeId: pb.siteNodeId,
		...(pb.zoneUnits ? { zoneNodeId: pb.zoneNodeId ?? null, zoneUnits: [...pb.zoneUnits], ...(pb.zoneBorrowed?.length ? { zoneBorrowed: [...pb.zoneBorrowed] } : {}) } : {}),
		...(pb.flowSeriesId ? { flowSeriesId: pb.flowSeriesId } : {}),
		simulatedKey: 'simulated_outflow',
		fit: fitClean,
		before: scored(pb, pb.startParams, all),
		splitSample,
		differential,
		independentRecord,
		marPenalty,
		...(opts.prior && prior
			? {
					prior: {
						weight: opts.prior.weight,
						bounded: bounds === 'prior',
						ranges: structuredClone(opts.prior.ranges),
						provenance: structuredClone(opts.prior.provenance),
						penaltyAtFit: priorPenalty(prior.ranges, params),
						penaltyAtStart: priorPenalty(prior.ranges, pb.startParams),
						...(unpriored !== undefined ? { unpriored } : {})
					}
				}
			: {}),
		notes,
		exclusions: pb.exclusions,
		representativeness,
		chirpsFactors: pb.chirpsFactors ?? null,
		...(pb.unitRain ? { unitRain: pb.unitRain } : {}),
		...(pb.catchmentStation ? { catchmentStation: pb.catchmentStation } : {}),
		dayQuality: pb.dayQuality ?? null,
		fitAllDays,
		evaluations,
		cancelled
	};
}
