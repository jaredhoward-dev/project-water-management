// Automatic calibration in the browser (issue #4 phase 5): what the worker is
// given, and how its report is shown and applied. Pure, so it is unit-tested;
// the worker (./autocal.worker.ts) and the panel (FitPanel.svelte) are thin.
import {
	CALIBRATION_PARAMS,
	ENGINE_VERSION,
	fitRecordFromReport,
	withoutForecastTail,
	OBJECTIVE_LABELS,
	plannedFits,
	qualifyingWaterYears,
	DSST_MIN_WATER_YEARS,
	waterYearLabel,
	type CalibrationBounds,
	type CalibrationPrior,
	type FitBounds,
	type FitRecord,
	type CalibrationFlowKind,
	type CalibrationProgress,
	type CalibrationReport,
	type CalibrationStage,
	type DifferentialTest,
	type FitScores,
	type ScoreInterval,
	type ScoreBenchmarks,
	type ScoreIntervals,
	type ScoredPeriod,
	type ModelInput,
	type ObjectiveId,
	type ProjectModel,
	type ProjectSettings,
	type RunoffModelId,
	type SeriesOrigin,
	type SeriesProvenance,
	type ApanDailyFingerprint,
	type Et0DailyFingerprint
} from '@water-management/engine';
import { FLOW_KIND_LABEL } from '#lib/components/calibration/metrics.js';
import { fmtDay, fmtNum } from '#lib/format/number.js';

export interface FitRequest {
	input: ModelInput;
	model: RunoffModelId;
	objective: ObjectiveId;
	/** The box the search explores. Default 'wide' (each parameter's min/max); 'prior' needs `prior`. */
	bounds?: FitBounds;
	budget: number;
	free: string[];
	validate: boolean;
	seed: number;
	/** Independent searches of the whole record (engine CalibrateOptions.starts). */
	starts: number;
	/** A second observed record to validate the fit against; undefined = none. */
	validationRecord?: CalibrationFlowKind;
	/** The calibration location this step fits (engine CalibrateOptions.zone): a gauge's node id, null = the outlet's location, undefined = the headline (engine 1.110.0, issue #659). */
	zone?: string | null;
	/** The regional prior built for this fit's target (engine CalibrateOptions.prior, issue #622); undefined = none. */
	prior?: CalibrationPrior;
	/** Also fit without the prior, to show what it cost (engine CalibrateOptions.fitWithoutPrior, 1.120.0); only with `prior`. */
	fitWithoutPrior?: boolean;
}

/** The "Bounds" select's label for each option (issue #4 phase 6). */
export const BOUNDS_LABEL: Record<FitBounds, string> = {
	wide: 'Wide (default)',
	typical: 'Typical (Perrin et al. 80 %)',
	prior: 'Regional prior (p10–p90)'
};

/**
 * A fit record's bounds in words, as its "Bounds" row says them (Where the parameters came from, and run
 * comparison's Fit and validation): one wording for both, and every value named, so a new box fails the
 * typecheck here instead of reading as "wide" (a fit held to the regional prior's box once did in comparison).
 * A value this build doesn't know (a record a later engine wrote) is shown as stored.
 */
export function fitBoundsText(b: FitBounds): string {
	switch (b) {
		case 'wide':
			return 'wide';
		case 'typical':
			return 'typical (Perrin et al. 80 %)';
		case 'prior':
			return 'the regional prior’s p10–p90';
		default: {
			const unknown: never = b;
			return String(unknown);
		}
	}
}

/** The hint shown under the "Bounds" select. */
export const boundsHint = (b: CalibrationBounds): string =>
	b === 'typical'
		? 'A tighter, published range — helps a short or drought-heavy record land on plausible values, at the cost of the fit if the catchment truly falls outside it.'
		: 'Each parameter’s full calibration range.';

/**
 * The search settings folded into one line (ui-playbook.md § 2, "Rarely changed settings fold into
 * their values"): "Wide bounds · 1 500 runs × 5 starts · seed 1". Bounds are left out where the
 * caller lists them elsewhere (the calibration rules try several); a missing number reads "–".
 */
export function searchSummary(s: { bounds?: FitBounds; budget: number | null; starts: number | null; seed: number | null }): string {
	const parts: string[] = [];
	if (s.bounds) parts.push(`${BOUNDS_LABEL[s.bounds].replace(' (default)', '')} bounds`);
	parts.push(`${fmtNum(s.budget)} runs × ${fmtNum(s.starts)} start${s.starts === 1 ? '' : 's'}`);
	parts.push(`seed ${s.seed === null ? '–' : fmtNum(s.seed)}`);
	return parts.join(' · ');
}

export type WorkerMessage =
	| { type: 'progress'; progress: CalibrationProgress }
	| { type: 'done'; report: CalibrationReport }
	| { type: 'error'; message: string };

/**
 * The engine input for a fit: what the server would run, with the unsaved
 * Settings form and (when given) the unsaved network in place of the saved
 * ones, so a fit reflects what the user sees. Without the forecast tail
 * (engine withoutForecastTail, issue #51): the live input carries the
 * forecast series, and the fit, like every ordinary run (backend
 * runs/execute.ts), must see the record only. The cut is made after the
 * form's settings are in, as a run makes it after the project's, so a form
 * ending the run before the forecast leaves nothing to cut.
 */
export function fitInput(server: ModelInput, settings: ProjectSettings, model?: ProjectModel): ModelInput {
	return withoutForecastTail({ settings: settings as unknown as ModelInput['settings'], model: model ?? server.model, series: server.series });
}

/** GR4J parameters the form offers to fit, with which are ticked by default (X2 only when the form opened it). */
export function fitParams(x2Open = false) {
	return CALIBRATION_PARAMS.gr4j
		.filter((p) => !(p.key === 'x2' && !x2Open))
		.map((p) => ({ key: p.key, label: p.label, unit: p.unit, min: p.min, max: p.max, checked: !p.fixedByDefault }));
}

/**
 * Records the fit can be validated against independently: offered only when
 * the project has both a gauge and a logger record, and never the record the
 * fit itself uses (the form's choice, else the default gauge pick).
 * `seriesKinds` null = not known yet: nothing is offered.
 */
export function validationRecordOptions(seriesKinds: readonly string[] | null, calibrationKind: CalibrationFlowKind | null): CalibrationFlowKind[] {
	const both: CalibrationFlowKind[] = ['flow_observed_m3s', 'flow_logger_m3s'];
	if (!seriesKinds || !both.every((k) => seriesKinds.includes(k))) return [];
	const fitted = calibrationKind && seriesKinds.includes(calibrationKind) ? calibrationKind : 'flow_observed_m3s';
	return both.filter((k) => k !== fitted);
}

/** "WY 2001/02, 2004/05": a set of water years, never a date envelope (the years need not be consecutive). */
export function waterYearsText(years: readonly number[]): string {
	return years.length ? `WY ${years.map(waterYearLabel).join(', ')}` : '–';
}

/**
 * What ranked the dry → wet test's water years (engine ≥ 1.19.0), in words;
 * a test from before it (no `rankedBy`) ranked by the fitted record.
 */
export function rankedByText(d: Pick<DifferentialTest, 'rankedBy'>): string {
	return d.rankedBy === 'reference'
		? 'years ranked dry → wet by the reference gauge (other catchment), a regional wet/dry index that is never scored'
		: 'years ranked dry → wet by the fitted record’s own mean flow';
}

/**
 * Runs the fit will make: one budget per optimisation of the engine's own plan (plannedFits, the rule calibrate()
 * builds its optimisations from, issue #865): one per start, the split-sample and dry → wet tests with validation,
 * one without the WR2012 penalty where it applies, and one per start without the regional prior when asked
 * (`unpriored`). `dsst`: the record has the DSST_MIN_WATER_YEARS qualifying water years a dry → wet test needs
 * (planRuns reads it per step from stepWaterYears, issue #894); counted unless told otherwise.
 */
export const totalRuns = (budget: number, validate: boolean, penalty = false, starts = 1, unpriored = false, dsst = true) =>
	budget * plannedFits({ starts, validate, dsst, penalty, unpriored }).length;

/** One step of a fit as the estimate reads it: the headline's or not, and its record's qualifying water years (null: not known). */
export interface PlanRunsStep {
	headline?: boolean;
	/** Water years with enough scored days for the dry → wet test (engine qualifyingWaterYears); null or absent = not known, so the test is counted. */
	waterYears?: number | null;
}

/** Whether a step's record has the water years the dry → wet test needs (engine DSST_MIN_WATER_YEARS); not known counts it. */
export const stepHasDsst = (st: PlanRunsStep) => st.waterYears == null || st.waterYears >= DSST_MIN_WATER_YEARS;

/**
 * Runs a fit over its calibration locations will make (issue #865): each step's totalRuns, with the unpenalised fit
 * at the headline's step only, since the WR2012 MAR penalty applies at the headline location alone (engine 1.110.0),
 * and the dry → wet test only at a step whose record has DSST_MIN_WATER_YEARS qualifying water years (issue #894;
 * a step whose count isn't known yet counts it). No steps (no network yet) is one step at the headline.
 */
export function planRuns(steps: readonly PlanRunsStep[] | null | undefined, budget: number, validate: boolean, penalty: boolean, starts: number, unpriored: boolean): number {
	const list: readonly PlanRunsStep[] = steps?.length ? steps : [{ headline: true }];
	return list.reduce((n, st) => n + totalRuns(budget, validate, penalty && !!st.headline, starts, unpriored, stepHasDsst(st)), 0);
}

/**
 * Each step's qualifying water years from the fit's input (issue #894), by the engine's own rule (qualifyingWaterYears,
 * what the dry → wet test ranks), so the estimate before Fit leaves out a test a short record skips. A step the
 * engine can't set up yet (no record there, a refused input) is null: not known, and Fit says why.
 */
export function stepWaterYears<S extends { zoneNodeId: string | null }>(input: ModelInput, steps: readonly S[]): (S & { waterYears: number | null })[] {
	return steps.map((st) => {
		let waterYears: number | null = null;
		try {
			waterYears = qualifyingWaterYears(input, { model: 'gr4j', zone: st.zoneNodeId }).length;
		} catch {
			waterYears = null;
		}
		return { ...st, waterYears };
	});
}

export const STAGE_LABEL: Record<CalibrationStage, string> = {
	full: 'Fitting the whole record',
	split: 'Split-sample test',
	dsst: 'Dry → wet test',
	unpenalised: 'Fitting again without the WR2012 penalty',
	unpriored: 'Fitting again without the regional prior'
};

/**
 * Overall progress 0–1 across the fit's optimisations, each one budget of runs, from the plan the engine sends with
 * every progress event (`optimisation` of `optimisations`). The engine counts only what it will run, so a dry → wet
 * test skipped for too few water years, or an unpenalised fit where no WR2012 penalty applies (a non-headline step of
 * a stepwise fit), never takes a share of the bar. An event without the plan is read as one optimisation.
 */
export function progressFraction(p: CalibrationProgress): number {
	const k = p.optimisation ?? 1;
	const n = p.optimisations ?? 1;
	return Math.min(1, (k - 1 + p.evaluations / p.budget) / n);
}

/**
 * What the regional prior cost the fit (issue #622), from a report or fit record whose prior has the fit without it
 * (engine 1.120.0, `prior.unpriored`): "Without the prior: KGE′ 0.850 (0.800 with it); the prior cost 0.050 of KGE′."
 * When the fit with the prior scored higher it says so, and that the comparison can't tell it from search luck; equal
 * to three places is a tie. Null when the fit wasn't asked to fit without it; a cancelled fit says it didn't run.
 */
export function priorCostLine(r: { objective: ObjectiveId; fit: Pick<ScoredPeriod, 'scores'>; prior?: { unpriored?: { fit: Pick<ScoredPeriod, 'scores'> } | null } }): string | null {
	const u = r.prior?.unpriored;
	if (u === undefined) return null;
	if (u === null) return 'The fit without the prior didn’t run: the calibration was cancelled first.';
	const name = objectiveName(r.objective).replace(/ \(.*\)$/, '');
	const a = r.fit.scores[r.objective];
	const b = u.fit.scores[r.objective];
	if (a == null || b == null) return `Without the prior: ${name} can’t be scored on one of the two fits, so what the prior cost is unknown.`;
	const cost = b - a;
	const head = `Without the prior: ${name} ${fmtNum(b, 3)} (${fmtNum(a, 3)} with it)`;
	// Shown to three places, so a difference under 0.0005 either way is a tie, not "0.000".
	if (Math.abs(cost) < 0.0005) return `${head}; the two fits score the same.`;
	if (cost > 0) return `${head}; the prior cost ${fmtNum(cost, 3)} of ${name}.`;
	return `${head}; the fit with the prior scored ${fmtNum(-cost, 3)} higher, and the comparison can’t separate that from search luck.`;
}

/** The stage being run, with which start for a multi-start full fit. */
export const stageText = (p: CalibrationProgress) => `${STAGE_LABEL[p.stage]}${p.starts ? ` (start ${p.start} of ${p.starts})` : ''}`;

export interface ScoreRow {
	key: keyof FitScores;
	label: string;
	/** Units shown after the value: '' for an efficiency, '%' for a bias. */
	unit: '' | '%';
	/** What "good" is, for the reader. */
	ideal: string;
	/** The HelpTip key that explains the score (a glossary id in $lib/help/tips). */
	help: string;
}

export const SCORE_ROWS: ScoreRow[] = [
	{ key: 'kgePrime', label: 'KGE′', unit: '', ideal: '1', help: 'kge' },
	{ key: 'kgeYearly', label: 'Year-balanced KGE′', unit: '', ideal: '1', help: 'calibration-objective' },
	{ key: 'kgeNp', label: 'Non-parametric KGE', unit: '', ideal: '1', help: 'calibration-objective' },
	{ key: 'nse', label: 'NSE', unit: '', ideal: '1', help: 'nse' },
	{ key: 'nseSqrt', label: 'NSE on √Q', unit: '', ideal: '1', help: 'calibration-objective' },
	{ key: 'nseLog', label: 'NSE on log Q', unit: '', ideal: '1', help: 'log-nse' },
	{ key: 'kgeLowHigh', label: 'Low/high-flow KGE′ (Q and 1/Q)', unit: '', ideal: '1', help: 'calibration-objective' },
	{ key: 'volumeErrorPct', label: 'Volume error', unit: '%', ideal: '0', help: 'volume-error' },
	{ key: 'fdcHighPct', label: 'High flows (top 2 %)', unit: '%', ideal: '0', help: 'fdc-signatures' },
	{ key: 'fdcMidSlopePct', label: 'FDC mid-slope', unit: '%', ideal: '0', help: 'fdc-signatures' },
	{ key: 'fdcLowPct', label: 'Low flows (bottom 30 %)', unit: '%', ideal: '0', help: 'fdc-signatures' }
];

export interface ScoreColumn {
	id: string;
	label: string;
	/** "2002-04-15 – 2004-10-02", or "WY 2001/02, 2004/05" for a set of water years. */
	period: string;
	scores: FitScores;
	/** Validation columns are scored on days the parameters were not fitted to. */
	validation: boolean;
	/** 90 % bootstrap intervals (engine ≥ 1.19.0, CR-5); null when too few water years or on an older report. */
	intervals: ScoreIntervals | null;
	/** Mean-flow and climatology benchmark scores on the same days (engine ≥ 1.19.0, CR-5); null on an older report. */
	benchmarks: ScoreBenchmarks | null;
}

/** What a score table is built from: a fresh report, or a stored fit record (same shape). */
export type ScoredFit = Pick<CalibrationReport, 'before' | 'fit' | 'splitSample' | 'differential' | 'independentRecord' | 'fitAllDays'>;

/** The report's periods as table columns: before, fitted, then each test's calibration and validation part. */
export function scoreColumns(r: ScoredFit): ScoreColumn[] {
	// Day first, as every date a person reads (#586 D9): "1 Oct 2001 – 30 Sep 2010".
	const p = (x: { start: string; end: string }) => `${fmtDay(x.start)} – ${fmtDay(x.end)}`;
	const col = (id: string, label: string, period: string, x: ScoredPeriod, validation: boolean): ScoreColumn => ({
		id,
		label,
		period,
		scores: x.scores,
		validation,
		intervals: x.intervals ?? null,
		benchmarks: x.benchmarks ?? null
	});
	const cols: ScoreColumn[] = [col('before', 'Current parameters', p(r.before), r.before, false), col('fit', 'Fitted', p(r.fit), r.fit, false)];
	// The fit on every observed day, flagged ones included and nothing censored (CR-19, engine ≥ 1.22.0): only when the flags changed the days.
	if (r.fitAllDays) cols.push(col('fit-all', 'Fitted, all days (flags ignored)', p(r.fitAllDays), r.fitAllDays, false));
	if (r.splitSample) {
		cols.push(
			col('split-cal', 'Split: fitted half', p(r.splitSample.calibration), r.splitSample.calibration, false),
			col('split-val', 'Split: other half', p(r.splitSample.validation), r.splitSample.validation, true)
		);
	}
	if (r.differential) {
		// The dry and wet years interleave, so their first–last dates overlap: list the years scored.
		const d = r.differential;
		cols.push(
			col('dsst-cal', 'Dry years (fitted)', waterYearsText(d.calibration.waterYears), d.calibration, false),
			col('dsst-val', 'Wet years', waterYearsText(d.validation.waterYears), d.validation, true)
		);
	}
	if (r.independentRecord) {
		const v = r.independentRecord.validation;
		cols.push(col('record-val', `Independent record: ${FLOW_KIND_LABEL[r.independentRecord.flowKind]}`, p(v), v, true));
	}
	return cols;
}

/** A score for the table: "0.62", "+4.1%", or "–" when missing (a score absent from an older report included). */
export const fmtScore = (v: number | null | undefined, unit: '' | '%' = ''): string =>
	v === null || v === undefined || !Number.isFinite(v) ? '–' : unit === '%' ? `${v > 0 ? '+' : ''}${fmtNum(v, 1)}%` : fmtNum(v, 2);

/** "(0.48–0.71)", or "(-0.30 to 0.05)" when a bound is negative, so the dash never reads as a minus. */
export const intervalText = (iv: { lo: number; hi: number }): string =>
	iv.lo < 0 || iv.hi < 0 ? `(${fmtScore(iv.lo)} to ${fmtScore(iv.hi)})` : `(${fmtScore(iv.lo)}–${fmtScore(iv.hi)})`;

/**
 * A score cell: the score, with its 90 % bootstrap interval when the column
 * has one for that score ("0.62 (0.48–0.71)"). The interval is looked up by
 * the score's own name (only KGE′, NSE and the low/high-flow KGE′ have one),
 * without importing the engine's list, so the panel's chunk stays free of
 * the scoring code (issue #9).
 */
export function scoreCellText(c: Pick<ScoreColumn, 'scores' | 'intervals'>, key: keyof FitScores, unit: '' | '%' = ''): string {
	const v = (c.scores[key] as number | null | undefined) ?? null;
	const found = c.intervals ? (c.intervals as unknown as Record<string, unknown>)[key] : null;
	const iv = found && typeof found === 'object' ? (found as ScoreInterval) : null;
	return v !== null && iv ? `${fmtScore(v, unit)} ${intervalText(iv)}` : fmtScore(v, unit);
}

export interface BenchmarkRow {
	label: string;
	/** One cell per column that has benchmarks, in column order. */
	cells: string[];
}

/** Columns that carry benchmarks (a report from engine ≥ 1.19.0). */
export const benchmarkColumns = (cols: readonly ScoreColumn[]) => cols.filter((c) => c.benchmarks);

/**
 * The model against the two benchmarks on the fit's objective, one row
 * each, over the columns that carry them; [] when none do (an older report).
 */
export function benchmarkRows(cols: readonly ScoreColumn[], objective: ObjectiveId): BenchmarkRow[] {
	const withB = benchmarkColumns(cols);
	if (!withB.length) return [];
	const w = withB[0]!.benchmarks!.halfWindowDays;
	return [
		{ label: 'Model', cells: withB.map((c) => scoreCellText(c, objective)) },
		{ label: 'Mean flow every day', cells: withB.map((c) => fmtScore(c.benchmarks!.meanFlow[objective])) },
		{ label: `Day-of-year climatology (±${w} days)`, cells: withB.map((c) => fmtScore(c.benchmarks!.climatology[objective])) }
	];
}

/**
 * Where a validation column's benchmarks came from: from engine 1.62.0 the
 * test's calibration period (a forecast made without the validation flows,
 * CR-5); an older report built them from the validation days themselves.
 * null when no validation column carries benchmarks.
 */
export function benchmarkSourceNote(cols: readonly ScoreColumn[]): string | null {
	const val = benchmarkColumns(cols).filter((c) => c.validation);
	if (!val.length) return null;
	const own = val.filter((c) => c.benchmarks!.builtFrom !== 'calibration');
	if (!own.length) return 'On a validation column both benchmarks are built from that test’s calibration period and applied to the validation days, as a forecast made without the validation flows would be.';
	if (own.length === val.length)
		return 'On the validation columns the benchmarks are built from the validation days’ own flows (a report from before engine 1.62.0), so they already know those flows: a harder benchmark than a forecast could be.';
	return `On ${own.map((c) => `“${c.label}”`).join(', ')} the benchmarks are built from the column’s own flows, so they already know them; on the other validation columns from the test’s calibration period, as a forecast made without the validation flows would be.`;
}

/**
 * One plain sentence when the fitted model doesn't beat the day-of-year
 * climatology on the fit's objective, on the fitted period or a validation
 * period; null when it beats it everywhere (or nothing can be compared).
 */
export function climatologyWarning(cols: readonly ScoreColumn[], objective: ObjectiveId): string | null {
	const losing = benchmarkColumns(cols).filter((c) => {
		if (c.id !== 'fit' && !c.validation) return false;
		const m = c.scores[objective] as number | null | undefined;
		const b = c.benchmarks!.climatology[objective] as number | null | undefined;
		return m != null && b != null && m <= b;
	});
	if (!losing.length) return null;
	const where = losing.map((c) => (c.id === 'fit' ? 'the fitted period' : c.id === 'record-val' ? 'the independent record' : `“${c.label}”`));
	const list = where.length === 1 ? where[0]! : `${where.slice(0, -1).join(', ')} and ${where[where.length - 1]}`;
	return `On ${list}, the model scores no better than repeating each calendar day’s average observed flow: it adds little beyond the seasonal cycle there.`;
}

/** The WR2012 MAR penalty will apply: it is switched on and there is a reference to pull towards. */
export const marPenaltyOn = (s: Pick<ProjectSettings, 'wr2012'>) => !!(s.wr2012?.calibrationPenalty?.enabled && s.wr2012.reference);

/** The objective's label, without the citation. */
export const objectiveName = (id: ObjectiveId) => OBJECTIVE_LABELS[id];

/** The form's settings with the fitted GR4J parameters written in. Nothing is saved. */
export function applyReport<S extends Pick<ProjectSettings, 'gr4j'>>(settings: S, r: CalibrationReport): S {
	const fitted = Object.fromEntries(r.free.map((k) => [k, r.params[k]!]));
	return { ...settings, gr4j: { ...settings.gr4j, ...fitted } };
}

/** Largest seed: the engine's generator takes a 32-bit integer. */
export const SEED_MAX = 2 ** 31 - 1;

/**
 * Why a seed can't be used, or null. The seed field is a NumberInput that never empties (cleared, it keeps its last
 * number and says so itself), so there is no "Enter a seed." case; a null that reaches here is simply not a whole number.
 */
export function seedError(seed: number | null): string | null {
	return seed !== null && Number.isInteger(seed) && seed >= 0 && seed <= SEED_MAX ? null : `The seed must be a whole number from 0 to ${fmtNum(SEED_MAX)}.`;
}

/** Model runs per fit: the field's bounds (the search needs at least 50 to sample the box). */
export const BUDGET_MIN = 50;
export const BUDGET_MAX = 10_000;

/** Why the model runs per fit can't be used, or null. */
export function budgetError(budget: number | null): string | null {
	return budget !== null && Number.isInteger(budget) && budget >= BUDGET_MIN && budget <= BUDGET_MAX
		? null
		: `Model runs per fit must be a whole number from ${fmtNum(BUDGET_MIN)} to ${fmtNum(BUDGET_MAX)}.`;
}

/** And-joined, for a sentence: "a", "a and b", "a, b and c". */
const andList = (xs: readonly string[]) => (xs.length < 2 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/**
 * Why Fit automatically can't start, for the line beside its disabled button, or null when it can. `fix` names the
 * fields to fix: a value the fit can't use, or text a number field can't take (it keeps the stored value, so the fit
 * would otherwise run on a number the field no longer shows). A field inside the closed Search fold is named with
 * the fold, so the reader knows where to look. The plan's own error, and a missing record, are said on their own
 * lines already, so they aren't repeated here.
 */
export function fitBlocker(s: { hasObserved: boolean; planError: boolean; free: number; busy: boolean; fix: readonly { name: string; inSearch: boolean }[] }): string | null {
	if (!s.hasObserved || s.planError || s.busy) return null;
	if (s.free === 0) return 'Tick at least one parameter to fit.';
	const names = (inSearch: boolean) => [...new Set(s.fix.filter((f) => f.inSearch === inSearch).map((f) => f.name))];
	const other = names(false);
	const search = names(true);
	const parts = [other.length ? `the ${andList(other)}` : null, search.length ? `the ${andList(search)} under Search` : null].filter((x) => x !== null);
	return parts.length ? `Fix ${parts.join(', and ')} first.` : null;
}

/**
 * The fit record Apply stores with the parameters: the report plus the form
 * it ran on (window, exclusions), whether validation was asked for, the
 * engine version and the time.
 */
export function fitRecordFor(
	r: CalibrationReport,
	settings: Pick<ProjectSettings, 'calibrationStart' | 'calibrationEnd' | 'calibrationExclusions' | 'panCoefficient' | 'apanMm' | 'chirpsBiasCorrection' | 'zeroRainRuns' | 'chirpsFitPeriod'> &
		Partial<Pick<ProjectSettings, 'rainSource' | 'pe' | 'panCoefficientSource' | 'arealRain' | 'chirpsQuantileMap' | 'flowGapFill' | 'dataQuality' | 'qualityFlags'>>,
	opts: {
		validate: boolean;
		validationRecord: CalibrationFlowKind | null;
		now?: Date;
		chirpsSource?: SeriesProvenance | null;
		apanDaily?: ApanDailyFingerprint | null;
		et0Daily?: Et0DailyFingerprint | null;
		observedOrigin?: SeriesOrigin | null;
	}
): FitRecord {
	return fitRecordFromReport(r, {
		settings,
		validate: opts.validate,
		validationRecord: opts.validationRecord,
		engineVersion: ENGINE_VERSION,
		fittedAt: (opts.now ?? new Date()).toISOString(),
		// The CHIRPS series' product and version the fit ran on (issue #40c), when known.
		...(opts.chirpsSource !== undefined ? { chirpsSource: opts.chirpsSource } : {}),
		// The daily A-pan series it ran on (issue #45), when known.
		...(opts.apanDaily !== undefined ? { apanDaily: opts.apanDaily } : {}),
		// And the daily reference ET series (issue #604 R5-E), when known.
		...(opts.et0Daily !== undefined ? { et0Daily: opts.et0Daily } : {}),
		// The fitted record's source and given unit (107_series_source.sql), when known.
		...(opts.observedOrigin !== undefined ? { observedOrigin: opts.observedOrigin } : {})
	});
}

/**
 * "24 Sep 2026 10:05 UTC" for a fit record's ISO timestamp: day first, as
 * every date a person reads, and in UTC, so the printed report says the same
 * wherever it is read. Anything else is returned unchanged.
 */
export function fittedAtText(iso: string): string {
	const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?Z$/.exec(iso);
	return m ? `${fmtDay(m[1]!)} ${m[2]} UTC` : iso;
}
