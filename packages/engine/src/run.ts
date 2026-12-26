// Model entry point: runModel(input) → daily series + summary for a project.
//
// Pipeline (b023 sheet in brackets):
//   1. natural flow from rain                     [Flow data]            → ./runoff (GR4J)
//   2. per-farm share of flow and EWR             [Fragmented flow/EWR]  → ./network/ewrSplit.ts (natural MAR)
//   3. daily net irrigation demand                [Irrigation Demand]    → ./demand.ts
//   4. transfers + farm dams, routed downstream   [Transfers], Elements  → ./network/simulate.ts
//   5. EWR shortfalls, calibration statistics     [EWR shortfalls]       → ./network/stats.ts
//   6. curtailment targets per farm               [Shortfalls]           → ./network/curtailment.ts
// See ./network/README.md for the column-by-column mapping.
import {
	agreementOptions,
	agreementWarning,
	observedAgreement,
	seriesChecks
} from './quality';
import { ACCUMULATION_COLUMN, type AccumulationRun } from './accumulation';
import { hasRainInput, RAIN_SOURCE_COLUMN, RAIN_SOURCE_COLUMN_GAP_LABEL, rainSourceCodes } from './rainSourcePeriods';
import { summaryGapRain } from './gapRain';
import { aboveRainThreshold } from './rainThreshold';
import { chirpsFactorOn, chirpsQuantileMapper, type ChirpsCorrection, withChirpsGapMapLead, ZERO_RAIN_COLUMN } from './rain';
import { FLOW_FILL_COLUMNS, GAP_FILL_KINDS, hasReadingBefore, type GapFillKind } from './flowGapFill';
import { doubleMassCheck } from './doublemass';
import { plausibilityChecks, type GaugePlausibilityInput } from './plausibility';
import { flaggedDayMask, FLOW_QUALITY_COLUMN, hasFlaggedDay, recordFlowFlags, withoutPeriodHighs } from './calibrate/dayFlags';
import { dayText, daysPerMonth, fromEpochDay, monthOfEpochDay, toEpochDay, waterYearIndex, waterYearOf, isIsoDate as isRealDate, type Monthly } from './calendar';
import { cropFactorAreaM2, datedDemandFactorOf, demandFactorOf, demandFactorStart, hasDatedDemandFactor, unitPartFactor, farmDailyDemand, grossFarmDemandM3PerDay, ownCropEfficiency, plantingEfficiencyResolver, unitIrrigationEfficiency, upgradeLegacyInput, type Crop, type PlantingEfficiency } from './demand';
import { apanDailyMm } from './evaporation/apanDaily';
import { apanRowOf } from './evaporation/apanUnits';
import { runDrought } from './drought/summary';
import { computeCurtailment, otherUserCurtailment, type ReportWindow } from './network/curtailment';
import { DEFAULT_ANNUAL_THRESHOLD, supplyAssurance } from './network/reliability';
import { unitEwrMet } from './network/unitEwr';
import { attributeEwrShortfall, bindingSite, siteUnits } from './network/attribution';
import { noFlowDays, servedWhileEwrFails } from './reserve/riverMeasures';
import { bindingSeries, EWR_BINDING_SERIES } from './network/bindingSeries';
import { canMove, TRANSFER_RULE_SERIES, transferRuleKey } from './network/transferSeries';
import { expandModelTransfers } from './network/transferSplits';
import { transferActiveMonths, transferDailyLimit, validMonthlyRates } from './network/transferRates';
import { isRiverOfftake, OFFTAKE_SERIES, offtakeOrder, offtakeReturns, planOfftakes } from './network/offtake';
import { boreholeOf, boreholesByNode, ga538Warnings, groundwaterAnnualUse } from './network/boreholes';
import { resolveDamCurve, resolveRelease, seepageReturnOf, type DamCurve, type PlanRelease } from './network/dam';
import { operatingOf, supplyOf, userPumpOf } from './network/supply';
import { cropSharesOf, planRemoteSupply, REMOTE_SERIES } from './network/cropSupply';
import { RIVER_TAKE_SERIES, riverPoolKey, riverPumpLimitedKey, riverShortKey, riverSourcesOf, riverTakeKey } from './network/riverSource';
import { planRestriction, resolveDroughtRestriction, RESTRICTION_SERIES, restrictionCutKey, userRestrictionShare } from './network/restriction';
import { BASIC_NEEDS_SERIES, basicNeedsPopulation, dayFloor, DEMAND_OBJECT_SERIES, demandObjectsByNode, objectDemandKey, objectRank, objectSuppliedKey, planObjects, unitBasicNeeds, waterYearMonths, type PlanObjects } from './network/demandObjects';
import { lowFlowThreshold, resolveLandCover } from './network/landcover';
import { baseflowOf, BASEFLOW_GAIN_SERIES, BASEFLOW_LOSS_SERIES, hasBaseflow } from './network/baseflow';
import { hasReachLosses, REACH_LOSS_SERIES, reachGross, reachLossOf, routeNatural, SENIOR_REACH_LOSS_SERIES, type NaturalReaches, type PlanReachLoss } from './network/reachLoss';
import { ewrSplitDays, ewrSplitNote, ewrSplitPeriod, areaShares, fillPlanShares, type EwrSplitInfo, type EwrSplitPlan, type PinnedEwrSplit } from './network/ewrSplit';
import { EXTERNAL_TO, shortfall, simulateNetwork, type FarmWorkings, type NetworkPlan, type NodeResult, type PlanNode, type PlanTransfer } from './network/simulate';
import { verifyRun } from './verify/verify';
import { compareAllocations, DEFAULT_ALLOCATION_TOLERANCE, type AllocationEntry } from './allocations/compare';
import { INTAKE_SERIES, intakeTakes } from './allocations/intake';
import { ALLOCATION_SERIES, inForceOver, limitBoundKind, matchAllocations, outsideMonths, planAllocations, registeredOver, resolveAllocationMode, scaleDemandToAllocation, type AllocationPlan } from './allocations/mode';
import { ewrCompliance, outletEwrDays } from './network/ewr';
import { ewrAgreement } from './network/ewrAgreement';
import { calibrationFitStatus, exclusionRanges } from './calibrate/provenance';
import { calibrationSiteError } from './calibrate/site';
import { calibrationLocationError, headlineCalibrationSettings, locationCalibrationSettings, outletNode } from './calibrate/locations';
import { calibrationStats } from './network/stats';
import { buildTopology, canonicalOrder, ewrSiteNodes } from './network/topology';
import { cmpStr } from './order';
import { runRain, wr2012Report } from './reference/wr2012';
import { ewrRuleTableNotes } from './reserve/rules';
import { assessDailyEwrMonths } from './reserve/dailyMonths';
import { ewrDailyScale, ewrDailySourceNotes, fillOutletEwr, outletEwrNote, resolveEwrDailySource, withReserveTable, type EwrDailySource, type OutletEwrInfo } from './reserve/dailySource';
import { assessSite, assuranceWarnings, baseflowHistoryAt, monthCarryAt, type EwrAssuranceSite, type MonthCarry } from './reserve/assurance';
import { naturalFlowFor, perUnitAreaKm2, resolveCatchmentAreaKm2, type NaturalFlowInput, type RunContext } from './runoff';
import {
	AREAL_RAIN_COLUMN,
	arealRainFactors,
	CALIBRATION_FLOW_KINDS,
	calibrationRecordsAt,
	CHECK_GAUGE_FLOW_KEY,
	checkGaugeFlowLabel,
	gaugeCheckKind,
	calibrationSeriesKey,
	type EwrAgreementSite,
	DAM_AREA_EXPONENT,
	DAM_AREA_EXPONENT_MAX,
	DEMAND_OBJECT_SOURCES,
	DEMAND_PARTS,
	ESTIMATED_DAM_AREA_LABEL,
	estimatedDamAreaM2,
	LAND_COVER_CLASSES,
	OBSERVED_SERIES_LABEL,
	parseGaugeSeriesKey,
	upgradeLegacyModel,
	type CalibrationFlowKind,
	type DailySeries,
	type DemandObjectSummary,
	type DroughtRestrictionRule,
	type DroughtRestrictionSummary,
	type FarmSummary,
	type ForecastRainDays,
	type LandCoverClass,
	type LandCoverSummary,
	type ModelInput,
	type ModelOutput,
	type NetworkNode,
	type ProjectSettings,
	type CalibrationStats,
	type UnitRainZoneSummary,
	type RunSeries,
	type SeriesKind,
	type RunAllocationNode,
	type RunAllocations,
	type RunAllocationSource,
	type RiverTakeSummary,
	type UserSummary,
	runReturnFlow
} from './project';
import type { AllocationLimitBound, DemandPart } from './project';
import { ENGINE_VERSION } from './version';
import { warn, withWarningScope, type WarningScope } from './warningCodes';
import { damFigures } from './network/damLevel';
import { alignFlow, alignSeries, monthly, prepareRun, type PreparedRun } from './prepare';
import { pairingFactors, rainStationSummary } from './runoff/stationForcing';
import { abstractionStartDay, capacityScaleOf, DAM_CAPACITY_SERIES, damCapacityOn, entersServiceAfter } from './network/development';
import { forecastTail } from './forecastTail';
import { chirpsChoiceWarnings } from './seriesChoice';
import { mapAreaWarnings } from './mapAreas';
import { DAM_CURVE_CAPACITY_TOLERANCE, damCurveProblem } from './network/damCurve';
import { makeSnapshot, ModelStateMismatchError, openSnapshot, type ModelState, type ModelStateSnapshot } from './warmstart/snapshot';

/**
 * Capture / resume inside one run (engine ≥ 1.1.0, ./warmstart): capture
 * the state at the start of epoch day `captureDay` into `sink.state`, or start
 * from `resume`. `continued`: the resumed run starts part-way through the
 * capture run's record (its day isn't the capture run's first).
 */
interface WarmRun {
	/** The epoch day to capture the state at the start of: the run's first … the day after its last. */
	captureDay?: number;
	resume?: ModelState;
	continued?: boolean;
	/** A resumed run: the capture run's first epoch day (the snapshot's runStart). */
	runStart?: number;
	sink?: { state?: ModelState };
}

const SEC_PER_DAY = 86_400;

/**
 * A plain number[] copy of a daily series. A run writes ~150 series of a
 * whole record (≈ 830 000 values on an example catchment); Array.from on a
 * typed array walks its iterator and cost ~14 ms of a ~70 ms run, where an
 * indexed copy costs ~1 ms (docs/followups.md, the example-catchment budget).
 */
function toPlainArray(values: ArrayLike<number>): number[] {
	const n = values.length;
	const a = new Array<number>(n);
	for (let i = 0; i < n; i++) a[i] = values[i]!;
	return a;
}

export type { NaturalFlowInput, RunContext } from './runoff';
export { resolveCatchmentAreaKm2 } from './runoff';

/** Run the full model: natural flow from the selected runoff model (./runoff), then the network. */
export function runModel(input: ModelInput): ModelOutput {
	return runModelWith(input, (ctx) => naturalFlowFor(ctx.settings.runoffModel)(input, ctx));
}

/**
 * runModel without the hydrologist plausibility checks and the assurance of
 * supply: `summary.plausibility` and `summary.supplyAssurance` are absent and
 * the checks' warnings aren't added; every other series and summary figure is
 * identical. For the uncertainty ensemble, whose hundreds of member
 * runs read none of it (ensemble.ts memberMetrics / memberScores). Nothing
 * here references ./plausibility or ./network/reliability, so a bundle that
 * only runs ensembles (the browser's calibration worker) leaves that code out.
 */
export function runModelWithoutChecks(input: ModelInput): ModelOutput {
	return runNetwork(input, (ctx) => naturalFlowFor(ctx.settings.runoffModel)(input, ctx), null, null);
}

/**
 * runModelWithoutChecks, and the model's complete state at the start of
 * `at` (ISO; the run's first day … the day after its last) as a snapshot
 * (engine ≥ 1.1.0, ./warmstart, docs/model.md §2.16). The output is
 * runModelWithoutChecks(input)'s to the bit: capturing changes nothing.
 * A run whose natural flow isn't the engine's own runoff model can't be
 * captured (runModelWith).
 */
export function runModelCapturing(input: ModelInput, at: string): { output: ModelOutput; snapshot: ModelStateSnapshot } {
	if (!isRealDate(at)) throw new RangeError(`capture date "${String(at)}" is not an ISO date (YYYY-MM-DD)`);
	const sink: WarmRun['sink'] = {};
	const output = runNetwork(input, (ctx) => naturalFlowFor(ctx.settings.runoffModel)(input, ctx), null, null, { captureDay: toEpochDay(at), sink });
	const state = sink.state!;
	// Columns a run carries only when a day of it needs them: a resumed run keeps them, as zeros when none of its days do.
	output.series.forEach((x, i) => {
		if (!HISTORY_COLUMNS.has(x.key) && !KEPT_COLUMNS.has(x.key)) return;
		const prev = output.series[i - 1];
		state.columns.push({ nodeId: x.nodeId, key: x.key, label: x.label, unit: x.unit, after: prev ? { nodeId: prev.nodeId, key: prev.key } : null });
	});
	return { output, snapshot: makeSnapshot(input, at, output.startDate, state) };
}

/** The model's state at the start of `at` as a snapshot: runModelCapturing without the output. */
export function captureModelState(input: ModelInput, at: string): ModelStateSnapshot {
	return runModelCapturing(input, at).snapshot;
}

/**
 * Run the model from a snapshot (engine ≥ 1.1.0, ./warmstart, docs/model.md
 * §2.16): from the snapshot's day to the input's simulationEnd (else its
 * last day of rain), starting from the snapshot's state and with its pinned
 * record-wide statistics, as runModelWithoutChecks does (no plausibility
 * checks, no assurance of supply). Every daily series equals, to the bit,
 * the same days of an uninterrupted run of the capture input; the summary
 * covers the resumed days only. `input` carries the new days' driving
 * series, with or without the history before the snapshot's day (when it
 * has any, it must be the capture input's), the same model and the same
 * settings but the window: settings.simulationStart is the snapshot's day
 * whatever the input says; a demand factor from the snapshot's day on
 * (settings.demandFactorFrom) and a storage reset on or after it are free
 * to differ. Throws ModelStateMismatchError on a snapshot from another
 * engine version, format or input.
 */
export function runModelFrom(snapshot: ModelStateSnapshot, input: ModelInput): ModelOutput {
	const state = openSnapshot(snapshot, input);
	const day = toEpochDay(snapshot.date);
	const reset = input.settings.damStorageReset;
	const settings: ModelInput['settings'] = {
		...input.settings,
		simulationStart: snapshot.date,
		// A reset before the snapshot's day is in its history already (the fingerprint checked it is the capture's).
		...(reset && typeof reset === 'object' && typeof reset.date === 'string' && reset.date < snapshot.date ? { damStorageReset: null } : {})
	};
	const end = settings.simulationEnd;
	if (typeof end === 'string' && end < snapshot.date) throw new ModelStateMismatchError('window', `the run ends (${end}) before the snapshot's day ${snapshot.date}`);
	const resumed: ModelInput = { ...input, settings };
	const output = runNetwork(resumed, (ctx) => naturalFlowFor(ctx.settings.runoffModel)(resumed, ctx), null, null, { resume: state, continued: day > toEpochDay(snapshot.runStart), runStart: toEpochDay(snapshot.runStart) });
	if (output.startDate !== snapshot.date) throw new Error(`the resumed run starts on ${output.startDate}, not the snapshot's day ${snapshot.date}`);
	for (const c of state.columns) {
		const has = (nodeId: string | null, key: string) => output.series.findIndex((x) => x.nodeId === nodeId && x.key === key);
		if (has(c.nodeId, c.key) >= 0) continue;
		// A kept column (the quality flags) the resumed run didn't compute has no record behind it (an input
		// without the flow record, such as an outlook member's): zeros would claim every day in the gauged range.
		if (KEPT_COLUMNS.has(c.key)) continue;
		const at = c.after ? has(c.after.nodeId, c.after.key) : -1;
		output.series.splice(at + 1, 0, { nodeId: c.nodeId, key: c.key, label: c.label, unit: c.unit, values: new Array<number>(output.days).fill(0) });
	}
	return output;
}

/** Columns a run adds only when one of its days needs them, which a resumed run keeps from its capture run (all 0 on its days then). */
const HISTORY_COLUMNS = new Set([ZERO_RAIN_COLUMN.key, ACCUMULATION_COLUMN.key, 'dam_storage_set', 'senior_requirement', 'passed_for_senior']);
/** Columns a resumed run keeps from its capture run by computing them for its own days (never zeros: a code 0 is a class). */
const KEPT_COLUMNS = new Set<string>([FLOW_QUALITY_COLUMN.key]);

/**
 * runModel, then the engine's checks on its own output (./verify): what a
 * saved run uses. The checks are a separate step so runModel stays within its
 * time budget and the tests that re-run the model don't pay for them.
 */
export function runModelChecked(input: ModelInput): ModelOutput {
	const out = withVerification(input, runModel(input));
	// The drought badge's headline (issue #620, ./drought/summary.ts): a view of the output, for the project list.
	return { ...out, summary: { ...out.summary, drought: runDrought(out) } };
}

/**
 * Attach summary.verification and summary.waterBalance (engine ≥ 0.12.0) to a
 * run's output. A failed check is reported, never thrown: the run is kept so
 * the failure can be looked into, and each failed check becomes a warning.
 */
export function withVerification(input: ModelInput, output: ModelOutput): ModelOutput {
	const cal = { catchmentAreaKm2: input.settings.calibration?.catchmentAreaKm2 ?? null };
	const { verification, waterBalance } = verifyRun(input, output, resolveCatchmentAreaKm2(cal, input));
	const warnings = [...output.summary.warnings];
	for (const c of verification.checks) if (!c.passed) warnings.push(`self-check failed (${c.label}): ${c.detail}`);
	return { ...output, summary: { ...output.summary, verification, waterBalance, warnings } };
}

/**
 * Run the network with natural flow supplied by `naturalFlow` instead of the
 * rain model. runModel uses this with the selected runoff model; the workbook regression test
 * uses it to feed the workbook's own natural flow and so test the network on
 * its own.
 */
export function runModelWith(
	input: ModelInput,
	naturalFlow: (ctx: RunContext) => NaturalFlowInput
): ModelOutput {
	return runNetwork(input, naturalFlow, runPlausibility, supplyAssurance);
}

/**
 * The model run itself. `plausibility` is the checks step (runPlausibility)
 * and `assuranceOf` the assurance of supply (WP-3.4, supplyAssurance), passed
 * in rather than called directly so that runModelWithoutChecks, which passes
 * null for both, doesn't reference them and a bundler can drop them.
 */
function runNetwork(
	input: ModelInput,
	naturalFlow: (ctx: RunContext) => NaturalFlowInput,
	plausibility: typeof runPlausibility | null,
	assuranceOf: typeof supplyAssurance | null,
	warm: WarmRun = {}
): ModelOutput {
	// The warnings' codes this run records, read back for its summary (./warningCodes.ts): its own, never another run's.
	return withWarningScope((scope) => runNetworkIn(scope, input, naturalFlow, plausibility, assuranceOf, warm));
}

function runNetworkIn(
	scope: WarningScope,
	input: ModelInput,
	naturalFlow: (ctx: RunContext) => NaturalFlowInput,
	plausibility: typeof runPlausibility | null,
	assuranceOf: typeof supplyAssurance | null,
	warm: WarmRun
): ModelOutput {
	const capturing = warm.captureDay !== undefined;
	const resume = warm.resume;
	const prepared = prepareRun(input, {
		...(resume ? { pinned: resume.pinned.fits, resumedFill: { kinds: resume.flowFillHistory ?? [] } } : {}),
		...(capturing ? { captureFits: true } : {})
	});
	const { warnings, settings, series, start, end, days, startDate, aligned, month, chirpsCorrection, zeroRain, accumulation, doubleMass, rainSource, apanDaily, apanUnits, et0Daily, flowFill, gapRain } = prepared;
	// Every later reader of the input sees a record's own missing periods as gaps (engine ≥ 1.102.0, ./recordPeriods.ts).
	if (series !== input.series) input = { ...input, series };
	const captureAt = capturing ? warm.captureDay! - start : undefined;
	// The days before a forecast tail (engine ≥ 1.28.0, engine-audit.md K1): the record-wide
	// statistics (GR4J's cycled warm-up, the land-cover Q75, the Reserve's assessed months and
	// their natural duration curves) read only these, so a tail never moves a historical value.
	const historyDays = forecastTail(prepared).historyDays;
	if (captureAt !== undefined && (captureAt < 0 || captureAt > days))
		throw new RangeError(`capture date ${fromEpochDay(warm.captureDay!)} is outside the run (${startDate} … ${fromEpochDay(end)}, or the day after it)`);

	// --- natural flow ---------------------------------------------------------
	const runoffWarm =
		capturing || resume
			? {
					...(capturing ? { captureAt: captureAt! } : {}),
					...(resume ? { resume: resume.runoff.state } : {}),
					// Per-unit rain (engine ≥ 1.78.0, §2.4h): each unit's state and the capture run's rules and factors.
					...(resume?.runoff.units ? { resumeUnits: resume.runoff.units } : {}),
					...(resume?.runoff.unitRecipes ? { unitRecipes: resume.runoff.unitRecipes } : {})
				}
			: undefined;
	if (resume && resume.runoff.model !== settings.runoffModel) throw new ModelStateMismatchError('input', `the snapshot holds a ${resume.runoff.model} runoff model's state; the run uses ${settings.runoffModel}`);
	// Runoff from each unit's own rain (engine ≥ 1.78.0, §2.4h) holds one state per land unit, catchment rain one.
	if (resume && !!resume.runoff.units !== (perUnitAreaKm2(input) !== null))
		throw new ModelStateMismatchError('input', resume.runoff.units ? 'the snapshot holds each unit’s runoff state (runoff from each unit’s own rain); this run forces the catchment rain' : 'the snapshot holds the catchment’s one runoff state; this run forces each unit with its own rain');
	const nf = naturalFlow({ settings, startDate, days, aligned, historyDays, chirpsCorrection, stations: prepared.stations?.context ?? null, ...(runoffWarm ? { warm: runoffWarm } : {}) });
	if (nf.naturalFlowM3Day.length !== days) {
		throw new Error(`natural flow has ${nf.naturalFlowM3Day.length} days, expected ${days}`);
	}
	if (capturing && !nf.state && !nf.unitStates) throw new Error('this natural flow has no state to capture (only the engine\u2019s own runoff models can be captured)');
	const natural = Float64Array.from(nf.naturalFlowM3Day, (v) => (Number.isFinite(v) ? v : 0));
	warnings.push(...(nf.warnings ?? []));
	// Rainfall stations (engine ≥ 1.91.0, §2.4i): the catchment's forcing, the units' and every pairing used.
	const stationSummary = prepared.stations ? rainStationSummary(prepared.stations.context, prepared.stations.catchment, nf.stationUnits ?? [], prepared.stations.plan?.map ?? null) : null;
	const areal = arealRainFactors(settings.arealRain);
	const runoffCoefficient = catchmentRunoffCoefficient(input, settings, natural, aligned, warnings, nf.balance, areal, month, !!nf.unitRain);
	// The day's rainfall after gap-filling: catchment, else corrected CHIRPS, else forecast.
	const finalRain = runRain(aligned, hasRainInput(series, settings.rainSource, settings.rainStations), days);
	// The rain on the catchment as GR4J ran on it (engine ≥ 1.13.0, §2.4g): rain_final × the areal
	// factor. What the catchment's own water balance reads (the WR2012 rain scaling, the water
	// account, the plausibility checks); the same array as finalRain without a correction.
	const catchmentRain = areal && finalRain ? finalRain.map((v, t) => (v === null ? null : v * areal[waterYearIndex(month[t]!)]!)) : finalRain;
	// WR2012 flows are naturalised: compare them with natural flow, never the outflow. They are also net of
	// WRSM's Bedloss, so with bed losses on (engine ≥ 1.76.0) the comparison waits for the plan and reads the
	// natural flow at the outlet net of them (naturalAtOutlet below).
	const wr2012Of = (flow: Float64Array) =>
		wr2012Report({ settings: settings.wr2012, startDate, natural: flow, areaKm2: resolveCatchmentAreaKm2(settings.calibration, input), rainMm: catchmentRain }, warnings);
	// A unit's base-flow loss or gain (engine 1.86.0, ./network/baseflow.ts) is the land's too: the natural flow is net of it.
	const lossy = hasReachLosses(input.model.nodes) || hasBaseflow(input.model.nodes);
	let wr2012 = lossy ? null : wr2012Of(natural);

	// --- network ----------------------------------------------------------------
	const built = buildNetworkPlan(input, settings, days, month, aligned, natural, warnings, start, {
		...(capturing ? { captureAt: captureAt! } : {}),
		// Each land unit's own runoff as its local inflow (engine ≥ 1.78.0, §2.4h).
		...(nf.unitRunoff ? { unitRunoff: nf.unitRunoff } : {}),
		...(resume ? { soilStoreM3: resume.nodes.map((n) => n.soilStoreM3), allocationFactor: resume.nodes.map((n) => n.allocationFactor) } : {}),
		...(resume && warm.runStart !== undefined ? { runStart: warm.runStart } : {}),
		// The daily outlet EWR's scale factor (engine ≥ 1.77.0): the capture run's, as its other record-wide figures.
		...(resume?.pinned.outletEwr ? { outletEwr: resume.pinned.outletEwr } : {}),
		// The EWR split's shares (engine ≥ 1.94.0; every run from 1.105.0), likewise; null = resumed from a run that pinned none.
		// A seasonal outlook's re-run member brings its base run's (ModelInput.ewrSplitPinned).
		...(resume ? { ewrSplit: resume.pinned.ewrSplit ?? null } : input.ewrSplitPinned ? { ewrSplit: input.ewrSplitPinned } : {})
	}, historyDays);
	const { plan, topo } = built;
	// How the EWR was split between the units (engine ≥ 1.105.0, §2.5b): every run with a land unit says so, in one note.
	const splitNote = ewrSplitNote(built.ewrSplit.info);
	if (splitNote) warnings.push(splitNote);
	const outletEwr = built.outletEwr?.info;
	if (outletEwr) {
		// What the run's EWR was judged by (engine ≥ 1.77.0, §2.9f): every run that doesn't use the pragmatic EWR says so.
		warnings.push(outletEwrNote(outletEwr));
		if (!(outletEwr.scale > 0)) warnings.push('the daily EWR at the outlet is 0 on every day: its scale factor is 0 (the model has no natural flow at the outlet, or no unit has an area)');
		else if (outletEwr.scale > 1) warnings.push(`the daily EWR's scale factor is above 1 (${outletEwr.scale.toPrecision(4)}): the tables are for a smaller catchment than the model's; check the table ${outletEwr.scaling === 'mar' ? 'MAR' : 'area'}`);
	}
	const nodes = input.model.nodes;
	const ewr = plan.ewr;
	if (lossy) wr2012 = wr2012Of(naturalAtOutlet(plan, topo.outflow, natural) ?? natural);
	// A resumed run starts from the snapshot's state and its pinned statistics (engine ≥ 1.1.0).
	if (resume) {
		plan.nodes.forEach((p, i) => {
			const r = resume.nodes[i]!;
			p.initialStorageM3 = r.storageM3;
			p.initialDepletionStoreM3 = r.depletionStoreM3;
			if (r.depletionDeficitM3) p.initialDepletionDeficitM3 = r.depletionDeficitM3;
			p.initialOnRiver = r.onRiver;
			if (r.poolStorageM3 && p.river) p.initialPoolM3 = r.poolStorageM3;
			if (r.boreholeUsedM3) p.initialBoreholeUsedM3 = r.boreholeUsedM3;
			if (r.allocationUsedM3 && p.allocationCap) p.initialAllocationUsedM3 = r.allocationUsedM3;
		});
		if (resume.pinned.lowFlowThresholdM3Day !== null) plan.lowFlowThresholdM3Day = resume.pinned.lowFlowThresholdM3Day;
		if (warm.continued) plan.continued = { monthBefore: monthOfEpochDay(start - 1) };
		// The drought restriction level held the day before (engine ≥ 1.54.0): only part-way through the capture run;
		// a snapshot of its first day holds none, so the resumed run decides that day as the capture run did.
		if (plan.restriction && warm.continued) {
			plan.restriction.initialLevels = Uint8Array.from(nodes, (_, i) => resume.restrictionLevels?.[i] ?? 0);
			plan.restriction.initialEwrFailed = resume.restrictionEwrFailed === true;
			// The dams still filling the day before (engine ≥ 1.70.0): the capture run's state, not rebuilt.
			const f = Uint8Array.from(nodes, (_, i) => (resume.restrictionFilling?.[i] ? 1 : 0));
			if (f.some((x) => x)) plan.restriction.filling = f;
			else delete plan.restriction.filling;
		}
	}
	// Land cover's low-flow threshold over the historical days only.
	if (plan.lowFlowThresholdM3Day === undefined && plan.nodes.some((n) => n.landCover)) plan.lowFlowThresholdM3Day = lowFlowThreshold(natural.subarray(0, historyDays));
	const sim = simulateNetwork(plan, { workings: true, ...(capturing ? { captureAt: captureAt! } : {}) });
	// A new dam that never filled (engine ≥ 1.70.0, §2.7i): every review took the milder of the readings without and with it.
	if (sim.restrictionJoined) {
		const pct = `${Math.round(plan.restriction!.fillShare * 1000) / 10} %`;
		const never = nodes.flatMap((n, i) => (sim.restrictionJoined![i] === -1 ? [n] : [])).sort((a, b) => cmpStr(a.id, b.id));
		for (const n of never) warnings.push(`drought restriction: the dam of "${n.name}" (in service from ${dayText(String(n.damInServiceFrom))}) never reached ${pct} of its capacity in the run, so every review read the milder of the levels with and without it`);
	}

	// --- outputs -----------------------------------------------------------------
	const out: RunSeries[] = [];
	const push = (nodeId: string | null, key: string, label: string, unit: string, values: ArrayLike<number>) =>
		out.push({ nodeId, key, label, unit, values: toPlainArray(values) });

	const simOutflow = topo.outflow >= 0 ? sim.nodes[topo.outflow]!.outflow : new Float64Array(days);
	const observedKind = pickObservedKind(settings.calibrationFlowKind, series, warnings);
	const observedM3s = observedKind ? aligned(observedKind) : [];
	const ewrShort = new Float64Array(days);
	// A day whose EWR or outflow isn't finite is unassessed, never met (ER-46, ./network/ewr.ts outletEwrDays).
	const outletDays = outletEwrDays(simOutflow, ewr, days, ewrShort);
	const ewrDaysNotMet = outletDays.daysNotMet;

	push(null, 'natural_flow', 'Natural flow', 'm³/day', natural);
	// Land cover (WP-1.35): the catchment's total reduction, its own series so it is never hidden in calibration.
	const hasCover = plan.nodes.some((n) => n.landCover);
	const coverTotal = new Float64Array(hasCover ? days : 0);
	if (hasCover) {
		for (const i of nodes.map((_, i) => i).sort((a, b) => cmpStr(nodes[a]!.id, nodes[b]!.id))) {
			const r = sim.nodes[i]!;
			for (let t = 0; t < days; t++) coverTotal[t]! += r.landCoverReduction[t]!;
		}
		push(null, 'landcover_reduction', 'Natural flow removed by land cover (invasive plants, forestry)', 'm³/day', coverTotal);
	}
	push(null, 'simulated_outflow', 'Simulated outflow', 'm³/day', simOutflow);
	if (observedKind) {
		push(
			null,
			'observed_flow',
			OBSERVED_SERIES_LABEL[observedKind],
			'm³/day',
			// m³/s × 86400 (the workbook rounds [Flow data] P); missing days are NaN so charts show gaps.
			observedM3s.map((v) => (v === null ? NaN : v * SEC_PER_DAY))
		);
		// The other record too, when the project has both (engine ≥ 0.39.0,
		// issue #45): shown beside the calibration record, never scored.
		const otherKind = CALIBRATION_FLOW_KINDS.find((k) => k !== observedKind && series[k]);
		if (otherKind) {
			push(
				null,
				'observed_flow_other',
				OBSERVED_SERIES_LABEL[otherKind],
				'm³/day',
				aligned(otherKind).map((v) => (v === null ? NaN : v * SEC_PER_DAY))
			);
		}
		// Gap filling (engine ≥ 1.23.0, ./flowGapFill.ts): each filled record's filled days and method, beside it.
		for (const [col, kind] of [['observed_flow', observedKind], ['observed_flow_other', otherKind]] as const) {
			const f = kind ? flowFill?.[kind] : undefined;
			if (!f?.any) continue;
			const c = FLOW_FILL_COLUMNS[col];
			push(null, c.values.key, c.values.label, 'm³/day', f.values.map((v, t) => (f.code[t] && v !== null ? v * SEC_PER_DAY : NaN)));
			push(null, c.code.key, c.code.label, '', f.code);
		}
	}
	// The headline calibration location (engine 1.110.0, issue #659, ./calibrate/locations.ts; before it the calibration
	// site, engine ≥ 1.41.0): every reader of "the site" reads its settings (headlineCalibrationSettings). At a gauge
	// inside the network the run's calibration statistics score that node's `observed_flow` series (and the other
	// record, when it has both), beside the node's own `outflow`. A headline gauge the run can't use warns and the run
	// scores the outlet, on the outlet's (top-level) settings.
	const headlineSettings = headlineCalibrationSettings(settings, nodes);
	const calSite = runCalibrationSite(input, headlineSettings.calibrationSiteNodeId ?? null, topo.outflow, warnings);
	/** The settings the scored record is read by: the headline gauge's, else the outlet's (the top level). */
	const scoredSettings = calSite ? headlineSettings : settings;
	let calKind = observedKind;
	let calObserved = observedM3s;
	let calSim = simOutflow;
	if (calSite) {
		const kinds = calibrationRecordsAt(series, calSite.nodeId);
		const wanted = scoredSettings.calibrationFlowKind;
		calKind = wanted && kinds.includes(wanted) ? wanted : kinds[0]!;
		const at = (k: CalibrationFlowKind) => alignFlow(series[calibrationSeriesKey(k, calSite.nodeId)], start, days);
		calObserved = at(calKind);
		calSim = sim.nodes[calSite.node]!.outflow;
		const toDay = (v: (number | null)[]) => v.map((x) => (x === null ? NaN : x * SEC_PER_DAY));
		push(calSite.nodeId, 'observed_flow', OBSERVED_SERIES_LABEL[calKind], 'm³/day', toDay(calObserved));
		const other = kinds.find((k) => k !== calKind);
		if (other) push(calSite.nodeId, 'observed_flow_other', OBSERVED_SERIES_LABEL[other], 'm³/day', toDay(at(other)));
	}
	// The kind the gauges' checks read (gaugeCheckKind, engine-audit.md G2): the scored kind, else the kind asked for.
	const gaugeKind = calKind ?? scoredSettings.calibrationFlowKind ?? null;
	// Every other gauge inside the network with a record of its own (engine ≥ 1.90.0, issue #554, docs/model.md
	// §2.10k): the record its plausibility checks read (plausibility/index.ts gaugeChecks), beside the gauge's `outflow`, for its checks-only hydrograph.
	for (const [i, node] of nodes.map((n, i) => [i, n] as const).sort(([, a], [, b]) => cmpStr(a.id, b.id))) {
		if (node.kind !== 'gauge' || i === topo.outflow || node.id === calSite?.nodeId) continue;
		// The record plausibility's gaugeChecks reads there (one rule, gaugeCheckKind, engine-audit.md G2).
		const kind = gaugeCheckKind(gaugeKind, calibrationRecordsAt(series, node.id));
		if (!kind) continue;
		const obs = alignFlow(series[calibrationSeriesKey(kind, node.id)], start, days);
		push(node.id, CHECK_GAUGE_FLOW_KEY, checkGaugeFlowLabel(kind), 'm³/day', obs.map((x) => (x === null ? NaN : x * SEC_PER_DAY)));
	}
	// The scored record's per-day quality flags (engine ≥ 1.48.0, CR-18, ./calibrate/dayFlags.ts): the classes the fit
	// reads, beside the scored `observed_flow` (the outlet's or the calibration site's), only when a day is flagged.
	// A run resumed from a snapshot whose capture run stored them stores them too, so the two have the same columns.
	// A resumed run whose input leaves out the record's history (the capture's record had readings before the
	// snapshot's day, this input has none before its start) can't judge the suspect class, which reads the whole
	// record: it leaves the class out and says so, rather than flag other days than the uninterrupted run.
	let outletFlowFlags: Uint8Array | null = null;
	// The scored record's classes, wherever it is: the hydrological signatures' recession segments leave its flagged days out.
	let scoredFlowFlags: Uint8Array | null = null;
	let flowRecordHistory = false;
	if (calKind) {
		const siteId = calSite?.nodeId ?? null;
		const record = series[calibrationSeriesKey(calKind, siteId)];
		if (captureAt !== undefined) flowRecordHistory = hasReadingBefore(record, start + captureAt);
		const noHistory = !!resume?.flowRecordHistory && !hasReadingBefore(record, start);
		if (noHistory) {
			warnings.push(
				`Resumed from ${dayText(startDate)} without the ${OBSERVED_SERIES_LABEL[calKind].toLowerCase()} record's history: its quality flags leave out the suspect class (outliers and flat stretches are judged over the whole record). Include the history in the input, or run from the start, for the full flags.`
			);
		}
		const flags = recordFlowFlags({
			kind: calKind,
			series: record,
			start,
			days,
			settings: scoredSettings,
			siteNodeId: siteId,
			flowFill,
			...(noHistory ? { suspect: false } : {})
		});
		const kept = resume?.columns.some((c) => c.key === FLOW_QUALITY_COLUMN.key && c.nodeId === siteId) ?? false;
		if (kept || hasFlaggedDay(flags)) push(siteId, FLOW_QUALITY_COLUMN.key, FLOW_QUALITY_COLUMN.label, FLOW_QUALITY_COLUMN.unit, flags);
		// At the outlet these are the outlet record's flags, which the plausibility checks read too.
		if (siteId === null) outletFlowFlags = flags;
		scoredFlowFlags = flags;
	}
	push(null, 'ewr', outletEwrSeriesLabel(outletEwr), 'm³/day', ewr);
	// The drought restriction (engine ≥ 1.54.0, docs/model.md §2.7i): the level in force each day and, per part a
	// level cuts, that day's cut, on the catchment; each unit's demand after it is a unit column below.
	const restrictionRule = plan.restriction ? resolveDroughtRestriction(settings.droughtRestriction, []) : null;
	if (plan.restriction && sim.restrictionLevel) {
		push(null, RESTRICTION_SERIES.level.key, plan.restriction.shared ? RESTRICTION_SERIES.level.label : RESTRICTION_SERIES.deepestLabel, RESTRICTION_SERIES.level.unit, sim.restrictionLevel);
		// The day's cut per part: one level for every unit (a shared basis) only; under 'own' each unit's level says it.
		if (plan.restriction.shared) DEMAND_PARTS.forEach((part, p) => {
			if (!plan.restriction!.cut.some((c) => c[p]! > 0)) return;
			push(null, restrictionCutKey(part), RESTRICTION_SERIES.cutLabel(part), RESTRICTION_SERIES.cutUnit, Float64Array.from(sim.restrictionLevel!, (l) => plan.restriction!.cut[l]![p]!));
		});
	}
	push(null, 'ewr_shortfall', 'EWR not met (negative = shortfall)', 'm³/day', ewrShort);

	// Who is charged for a shortfall (engine ≥ 0.17.0, audit Q17): the EWR is
	// assessed at the outlet and every gauge that is an EWR site (engine ≥
	// 1.5.0: a gauge whose ewrSite flag is false only measures), and each
	// site's shortfall is charged to the farms upstream of it pro rata to their
	// net impact (./network/attribution.ts). Sites: the outlet first, then
	// gauges by node id (./network/topology.ts ewrSiteNodes).
	const siteNodes = ewrSiteNodes(nodes, topo.outflow);
	// A canonical order (network/topology.ts canonicalOrder), not the
	// calculation order, which follows sortOrder: the attribution sums impacts
	// in it, so the charges don't depend on the display order in their last bit.
	const ranked = canonicalOrder(nodes, topo);
	const kinds = plan.nodes.map((n) => n.kind);
	// The Reserve's assurance rules (engine ≥ 0.21.0, hydrologist Q6): monthly
	// compliance at each EWR site with a rule table (./reserve/assurance.ts).
	// Assessed before the attribution, which may follow it (settings.ewrChargeSource).
	const ewrAssurance = assessEwrRules(
		settings,
		nodes,
		topo.outflow,
		siteNodes.map((node) => ({ node, farms: siteUnits(kinds, plan.upstream, ranked, node) })),
		sim,
		simOutflow,
		naturalReaches(plan),
		startDate,
		days,
		historyDays,
		warnings,
		{
			...(resume ? { pinned: resume.pinned.reserveNatural, ...(warm.continued ? { carried: resume.reserveMonths } : {}) } : {}),
			...(capturing ? { captureAt: captureAt! } : {})
		}
	);
	// What each EWR site's charge follows (engine ≥ 1.3.0, issue #64): the daily EWR (whichever source, 1.77.0), or
	// with settings.ewrChargeSource 'ruleTable' the site's rule-table requirement where it has one.
	const chargeSites = ewrChargeSites(settings, siteNodes, topo.outflow, ewrAssurance, sim, simOutflow, ewr, ewrShort, days, nodes, warnings);
	// Units served in full while an EWR site below them fails (engine ≥ 1.33.0, issue #71, ./reserve/riverMeasures.ts):
	// per site, against the daily requirement its charge follows.
	const servedWhileFails = servedWhileEwrFails({
		days,
		sites: chargeSites.map((c) => ({
			nodeId: c.node === topo.outflow ? null : nodes[c.node]!.id,
			name: nodes[c.node]!.name,
			ruleTable: c.ruleTable,
			shortfall: c.shortfall,
			units: siteUnits(kinds, plan.upstream, ranked, c.node)
		})),
		nodes,
		demand: sim.nodes.map((r) => r.demand),
		supplied: sim.nodes.map((r) => r.supplied)
	});
	const attribution = attributeEwrShortfall({
		days,
		kind: plan.nodes.map((n) => n.kind),
		upstream: plan.upstream,
		order: ranked,
		inflow: sim.nodes.map((r) => r.inflowUpstream),
		// A unit's base-flow loss and gain (engine 1.86.0) are the land's, not its use: its impact e = H + I + J − U
		// reads the runoff after them, so neither is charged to it.
		runoff: sim.nodes.map((r) => (r.baseflowLoss || r.baseflowGain ? Float64Array.from(r.runoff, (v, t) => v - (r.baseflowLoss?.[t] ?? 0) + (r.baseflowGain?.[t] ?? 0)) : r.runoff)),
		outflow: sim.nodes.map((r) => r.outflow),
		supplied: sim.nodes.map((r) => r.supplied),
		storage: sim.nodes.map((r) => r.storage),
		consumptivePerSupplied: plan.nodes.map(consumptivePerSupplied),
		// A unit with demand objects (engine ≥ 1.7.0): its objects return their own shares, so c = G − T day by day.
		...(plan.nodes.some((n) => n.objects) ? { consumptive: plan.nodes.map((n, i) => (n.objects ? consumptiveDaily(sim.nodes[i]!.supplied, sim.workings![i]!.returnFlow) : undefined)) } : {}),
		...(resume && warm.continued ? { storageBefore: resume.nodes.map((r) => r.setFromM3 ?? r.storageM3) } : {}),
		// A river off-take (engine ≥ 1.14.0) counts like a transfer, with what it took at both ends: its conveyance
		// losses are charged to its destination, for which the water was taken.
		// A crop supply table's remote share (engine ≥ 1.73.0) moves water from the supplying dam to the receiving unit, as a transfer does.
		transfers: [
			// A rule out of the catchment (engine ≥ 1.86.0) is never inside a site's catchment: an export charged to its source.
			...plan.transfers.flatMap((tr, k) => (tr.to === EXTERNAL_TO ? [] : [{ from: tr.from, to: tr.to, volume: sim.transfers[k]! }])),
			...(plan.offtakes ?? []).map((o, k) => ({ from: o.from, to: o.to, volume: sim.offtakes![k]! })),
			...plan.nodes.flatMap((n, i) => (n.remote ? [{ from: n.remote.from, to: i, volume: sim.nodes[i]!.remoteIn! }] : []))
		],
		// The share of its losses that seeps back (engine ≥ 1.42.0) is credited where the losses were charged.
		...(plan.offtakes?.some((o) => o.lossReturn > 0) ? { returns: offtakeReturns(plan.offtakes, sim.offtakes!) } : {}),
		sites: chargeSites.map((c) => ({ node: c.node, shortfall: c.shortfall }))
	});
	const posInOrder = new Int32Array(nodes.length);
	ranked.forEach((node, k) => (posInOrder[node] = k));
	for (const [si, site] of attribution.sites.entries()) {
		const id = si === 0 && topo.outflow >= 0 ? null : nodes[site.node]!.id;
		push(id, 'ewr_charged', 'EWR shortfall charged to the farms upstream (negative)', 'm³/day', site.charged);
		push(id, 'ewr_natural', 'EWR shortfall not caused by use: natural (negative)', 'm³/day', site.natural);
		if (chargeSites[si]!.ruleTable) push(id, 'ewr_charge_shortfall', EWR_CHARGE_SHORTFALL_LABEL, 'm³/day', chargeSites[si]!.shortfall);
	}
	// Each transfer rule's daily volume (engine ≥ 1.6.0), on its source farm, for
	// every rule that can move water (./network/transferSeries.ts canMove): the
	// attribution counts a rule only at the sites with both its ends upstream,
	// which the farms' net `transfer` series can't tell apart.
	plan.transfers.forEach((tr, k) => {
		if (tr.seriesKey) push(nodes[tr.from]!.id, tr.seriesKey, tr.to === EXTERNAL_TO ? TRANSFER_RULE_SERIES.externalLabel : TRANSFER_RULE_SERIES.label(nodes[tr.to]!.name), TRANSFER_RULE_SERIES.unit, sim.transfers[k]!);
	});
	// A river off-take's (engine ≥ 1.14.0): what it took from the river, before losses, under the same key.
	(plan.offtakes ?? []).forEach((o, k) => {
		if (o.seriesKey) push(nodes[o.from]!.id, o.seriesKey, OFFTAKE_SERIES.rule(nodes[o.to]!.name), TRANSFER_RULE_SERIES.unit, sim.offtakes![k]!);
	});
	for (const a of ewrAssurance) push(a.report.nodeId, 'ewr_rule', 'EWR from the Reserve rule table (the month’s requirement, per day)', 'm³/day', a.requiredM3Day);
	for (const s of nf.series ?? []) push(null, s.key, s.label, s.unit, s.values);
	// Each land unit's rain and runoff under per-unit rain (engine ≥ 1.78.0, §2.4h).
	for (const s of nf.nodeSeries ?? []) push(s.nodeId, s.key, s.label, s.unit, s.values);
	// No value from any source = NaN.
	if (finalRain) push(null, 'rain_final', 'Final catchment rainfall (gaps filled by corrected CHIRPS then forecast)', 'mm', finalRain.map((v) => v ?? NaN));
	// Not under per-unit rain (engine ≥ 1.78.0): GR4J runs on each unit's own rain there (`rain_used`, `rain_unit`).
	if (areal && catchmentRain && !nf.unitRain) push(null, AREAL_RAIN_COLUMN.key, AREAL_RAIN_COLUMN.label, AREAL_RAIN_COLUMN.unit, catchmentRain.map((v) => v ?? NaN));
	for (const s of chirpsColumns(series.rain_chirps_mm, chirpsCorrection, start, days, month)) push(null, s.key, s.label, s.unit, s.values);
	if (zeroRain && zeroRain.infill.days > 0) push(null, ZERO_RAIN_COLUMN.key, ZERO_RAIN_COLUMN.label, ZERO_RAIN_COLUMN.unit, zeroRain.mask);
	// Where each day's rain came from: with rain-source periods their column, else (engine ≥ 1.27.0) the same pick as rain_final.
	// With a gap-filling product (engine ≥ 1.101.0, settings.gapRain) 5 marks ERA5-Land's days and 6 IMERG Late's.
	const sourceLabel = gapRain ? RAIN_SOURCE_COLUMN_GAP_LABEL : RAIN_SOURCE_COLUMN.label;
	if (rainSource) push(null, RAIN_SOURCE_COLUMN.key, sourceLabel, RAIN_SOURCE_COLUMN.unit, rainSource.column);
	else if (finalRain) {
		const codes = rainSourceCodes(aligned('rain_catchment_mm'), aligned('rain_chirps_mm'), aligned('rain_forecast_mm'), undefined, gapRain?.code);
		push(null, RAIN_SOURCE_COLUMN.key, sourceLabel, RAIN_SOURCE_COLUMN.unit, codes);
	}
	// The gap-filling products as read (engine ≥ 1.101.0), beside rain_chirps: IMERG Late is the newest version with the day.
	if (gapRain?.rawEra5l) push(null, 'rain_era5l', 'ERA5-Land rain as read (before bias correction)', 'mm', gapRain.rawEra5l.map((v) => v ?? NaN));
	if (gapRain?.rawImerg) push(null, 'rain_imerg_late', 'IMERG Late rain as read (newest version with the day, before bias correction)', 'mm', gapRain.rawImerg.map((v) => v ?? NaN));
	if (accumulation && accumulation.info.spreadDays > 0) push(null, ACCUMULATION_COLUMN.key, ACCUMULATION_COLUMN.label, ACCUMULATION_COLUMN.unit, accumulation.mask);

	const farmSeries: [Exclude<keyof NodeResult, 'boreholePumped' | 'riverAbstraction' | 'pumpLimited' | 'restrictedDemand' | 'storageSet' | 'objectSupplied' | 'riverTakes' | 'remoteIn' | 'remoteOut' | 'offtakeIn' | 'offtakeOut' | 'offtakeReturn' | 'allocationRoom' | 'allocationLeft' | 'allocationYearUsed' | 'reachLoss' | 'baseflowLoss' | 'baseflowGain'>, string, string][] = [
		['cropRequirement', 'crop_requirement', 'Crop water requirement (net irrigation need)'],
		['demand', 'demand', 'Irrigation demand (abstraction: crop requirement ÷ efficiency)'],
		['supplied', 'supplied', 'Irrigation supplied'],
		['deficit', 'deficit', 'Irrigation deficit'],
		['inflowUpstream', 'inflow_upstream', 'Inflow from upstream'],
		['runoff', 'runoff', 'Farm runoff'],
		['transfer', 'transfer', 'Dam transfers (in + / out −; river off-takes are listed separately)'],
		['storage', 'dam_storage', 'Dam storage'],
		['spill', 'spill', 'Dam spill'],
		['outflow', 'outflow', 'Outflow'],
		['ewr', 'ewr', 'EWR share'],
		['ewrCumulative', 'ewr_cumulative', 'EWR required (this + upstream)'],
		['ewrShortfall', 'ewr_shortfall', 'EWR shortfall (negative = not met)'],
		['ewrShortfallIncremental', 'ewr_shortfall_incremental', 'Reach shortfall (workbook AB; diagnostic, does not set the EWR charge)']
	];
	const WORKING_SERIES: [Exclude<keyof FarmWorkings, 'offtakeUsed' | 'offtakeToDam'>, string, string, string][] = [
		['grossDemand', 'gross_demand', 'Gross irrigation demand (before effective rain)', 'm³/day'],
		['rainOffset', 'effective_rain', 'Effective rain used against demand (from the day\'s rain or the soil store)', 'm³/day'],
		['soilWater', 'soil_water', 'Soil-water store at the end of the day', 'mm'],
		['upstreamToDam', 'upstream_to_dam', 'Upstream inflow into the dam', 'm³/day'],
		['upstreamBelowDam', 'upstream_below_dam', 'Upstream inflow below the dam', 'm³/day'],
		['runoffToDam', 'runoff_to_dam', 'Farm runoff into the dam', 'm³/day'],
		['runoffBelowDam', 'runoff_below_dam', 'Farm runoff below the dam', 'm³/day'],
		['divertedToDam', 'diverted_to_dam', 'Diverted back to the dam', 'm³/day'],
		['interimStorage', 'interim_storage', 'Interim storage (before spill)', 'm³'],
		['belowDamNotDiverted', 'below_dam_not_diverted', 'Below-dam flow not diverted', 'm³/day'],
		['damArea', 'dam_area', 'Dam surface area (start of day)', 'm²'],
		['rainOnDam', 'rain_on_dam', 'Rain on the dam surface', 'm³/day'],
		['damEvaporation', 'dam_evaporation', 'Evaporation from the dam', 'm³/day'],
		['damSeepage', 'dam_seepage', 'Seepage from the dam (joins the outflow)', 'm³/day'],
		['returnFlow', 'return_flow', 'Irrigation return flow', 'm³/day'],
		['balanceResidual', 'balance_residual', 'Balance check (should be 0)', 'm³/day']
	];
	const gaugeSeries = new Set<keyof NodeResult>(['inflowUpstream', 'outflow', 'ewrCumulative', 'ewrShortfall']);
	// An other water user (WP-1.33): what it wanted, took, returned and left in the river.
	const userSeries = new Set<keyof NodeResult>(['demand', 'supplied', 'deficit', 'inflowUpstream', 'outflow', 'ewrCumulative', 'ewrShortfall']);
	// The priority users' requirement passing each node, only when a priority user's demand is passed down to it.
	const hasSenior = plan.nodes.some((n) => n.seniorClaimed);
	// Each unit's enabled demand objects' names, in the plan's order (engine ≥ 1.7.0).
	const objectNames = new Map<string, string[]>();
	// Each unit's basic-needs floor per day (engine ≥ 1.44.0, docs/model.md §2.7f); null without one.
	const basicNeeds = plan.nodes.map((n) => (n.objects ? unitBasicNeeds(n.objects) : null));
	for (const [nodeId, list] of demandObjectsByNode(upgradeLegacyModel(input.model), [])) objectNames.set(nodeId, list.map((o) => o.name));
	// The surface take at the river intake of each dam beside the river (engine ≥ 1.82.0, ./allocations/intake.ts).
	const intake = intakeTakes(plan, sim);
	nodes.forEach((node, i) => {
		const r = sim.nodes[i]!;
		const withObjects = !!plan.nodes[i]!.objects;
		for (const [field, key, label] of farmSeries) {
			if (node.kind === 'gauge' && !gaugeSeries.has(field)) continue;
			if (node.kind === 'user' && !userSeries.has(field)) continue;
			push(node.id, key, node.kind === 'user' ? (USER_LABELS[key] ?? label) : withObjects ? (OBJECT_LABELS[key] ?? label) : label, key === 'dam_storage' ? 'm³' : 'm³/day', r[field]);
		}
		// A dam whose capacity changes over the run (engine ≥ 1.30.0, ./network/development.ts): the day's capacity.
		const ks = plan.nodes[i]!.capacityScale;
		if (ks) push(node.id, DAM_CAPACITY_SERIES.key, DAM_CAPACITY_SERIES.label, DAM_CAPACITY_SERIES.unit, Float64Array.from(ks, (k) => k * node.damCapacityM3));
		if (hasSenior) push(node.id, 'senior_requirement', 'Priority users’ demand still to pass below this hydrological unit', 'm³/day', r.seniorRequirement);
		if (plan.nodes[i]!.landCover) push(node.id, 'landcover_reduction', 'Runoff removed by land cover (invasive plants, forestry)', 'm³/day', r.landCoverReduction);
		// Bed losses in the reach below (engine ≥ 1.75.0, docs/model.md §2.6b): on any node that has them.
		if (r.reachLoss) push(node.id, REACH_LOSS_SERIES.key, REACH_LOSS_SERIES.label, REACH_LOSS_SERIES.unit, r.reachLoss);
		// A unit's base-flow loss and gain (engine 1.86.0, docs/model.md §2.6b): on a unit that has them.
		if (r.baseflowLoss) push(node.id, BASEFLOW_LOSS_SERIES.key, BASEFLOW_LOSS_SERIES.label, BASEFLOW_LOSS_SERIES.unit, r.baseflowLoss);
		if (r.baseflowGain) push(node.id, BASEFLOW_GAIN_SERIES.key, BASEFLOW_GAIN_SERIES.label, BASEFLOW_GAIN_SERIES.unit, r.baseflowGain);
		// The priority users' claims' share of them, which the node below takes off the priority requirement.
		// On the days the drought restriction cuts the Priority users with a fixed % (engine 1.86.0), their claims' share:
		// a level that cuts some part of a unit's demand (engine-audit.md P2).
		const srl0 = plan.nodes[i]!.seniorReachLoss;
		const srlCut = plan.nodes[i]!.seniorReachLossCut;
		const ulv = sim.restrictionUserLevel;
		const cutsAt = plan.restriction?.cutsDemand;
		const srl = srl0 && srlCut && ulv && cutsAt ? Float64Array.from(srl0, (v, t) => (cutsAt[ulv[t]!]! > 0 ? srlCut[t]! : v)) : srl0;
		if (srl) push(node.id, SENIOR_REACH_LOSS_SERIES.key, SENIOR_REACH_LOSS_SERIES.label, SENIOR_REACH_LOSS_SERIES.unit, srl);
		if (plan.nodes[i]!.borehole) {
			// Boreholes (WP-1.34): what they gave and what the river loses for it.
			push(node.id, 'groundwater_used', 'Groundwater pumped (part of supplied)', 'm³/day', r.groundwater);
			// Dam-target boreholes (WP-3.9): pumped into the farm dam, not straight to the crop.
			if (plan.nodes[i]!.borehole!.units.some((u) => u.toDam)) push(node.id, 'groundwater_to_dam', 'Groundwater pumped into the dam', 'm³/day', r.groundwaterToDam);
			push(node.id, 'baseflow_depletion', 'Stream depletion taken from the river below (from pumping)', 'm³/day', r.depletion);
			// Engine ≥ 1.10.0: depletion the river can't give is owed, not dropped (depletion_unmet before).
			push(node.id, 'depletion_deficit', 'Stream depletion owed to the river (it had no flow left), taken off the first flow back', 'm³', r.depletionDeficit);
			push(node.id, 'depletion_store', 'Stream depletion still to come (lag store)', 'm³', r.depletionStore);
		}
		// Registered volumes (engine ≥ 1.18.0): the cap's room at the start of each day, per capped source,
		// and the full-allocation demand factor, so the self-checks redo each day from the stored columns.
		if (r.allocationRoom?.surface) push(node.id, ALLOCATION_SERIES.surfaceRoom.key, ALLOCATION_SERIES.surfaceRoom.label, 'm³', r.allocationRoom.surface);
		if (r.allocationRoom?.groundwater) push(node.id, ALLOCATION_SERIES.groundwaterRoom.key, ALLOCATION_SERIES.groundwaterRoom.label, 'm³', r.allocationRoom.groundwater);
		// What is left of the year's volume, for a source whose licence states conditions (engine ≥ 1.40.0).
		if (r.allocationLeft?.surface) push(node.id, ALLOCATION_SERIES.surfaceLeft.key, ALLOCATION_SERIES.surfaceLeft.label, 'm³', r.allocationLeft.surface);
		if (r.allocationLeft?.groundwater) push(node.id, ALLOCATION_SERIES.groundwaterLeft.key, ALLOCATION_SERIES.groundwaterLeft.label, 'm³', r.allocationLeft.groundwater);
		const scaledBy = built.allocation.scaled.get(i);
		if (scaledBy) push(node.id, ALLOCATION_SERIES.demandFactor.key, ALLOCATION_SERIES.demandFactor.label, 'factor', scaledBy.factor);
		// The unit's demand after the drought restriction (engine ≥ 1.54.0): on every unit the rule cuts.
		// A Priority user's with a fixed restriction % too (engine 1.86.0).
		if (r.restrictedDemand) push(node.id, RESTRICTION_SERIES.restricted.key, node.kind === 'user' ? RESTRICTION_SERIES.restrictedUserLabel : RESTRICTION_SERIES.restricted.label, RESTRICTION_SERIES.restricted.unit, r.restrictedDemand);
		// Under the 'own' basis (engine ≥ 1.54.0) each unit's own level, beside its restricted demand.
		const ul = sim.restrictionUnitLevel?.[i];
		if (ul) push(node.id, RESTRICTION_SERIES.level.key, RESTRICTION_SERIES.unitLabel, RESTRICTION_SERIES.level.unit, ul);
		// An other water user's pump (engine ≥ 1.58.0): the demand it left unmet. Its river take is supplied − groundwater_used,
		// so it has no river_abstraction series: that key means a farm's river pump, 0 where there is none (run comparison fills it).
		if (r.pumpLimited) push(node.id, 'pump_limited', 'Demand the pump capacity left unmet (the river had it)', 'm³/day', r.pumpLimited);
		// The river pump (WP-3.8): only on a farm whose supply rule can pump from the river.
		else if (r.riverAbstraction) push(node.id, 'river_abstraction', 'Pumped from the river below the dam (part of supplied)', 'm³/day', r.riverAbstraction);
		// River off-takes (engine ≥ 1.14.0): taken from the flow leaving a source unit, delivered to a destination.
		if (r.offtakeOut) push(node.id, OFFTAKE_SERIES.out.key, OFFTAKE_SERIES.out.label, 'm³/day', r.offtakeOut);
		if (r.offtakeIn) push(node.id, OFFTAKE_SERIES.in.key, OFFTAKE_SERIES.in.label, 'm³/day', r.offtakeIn);
		// A crop supply table's remote share (engine ≥ 1.73.0): what the crops got from another unit's dam, and what a dam gave.
		if (r.remoteIn) push(node.id, REMOTE_SERIES.in.key, REMOTE_SERIES.in.label, REMOTE_SERIES.in.unit, r.remoteIn);
		if (r.remoteOut) push(node.id, REMOTE_SERIES.out.key, REMOTE_SERIES.out.label, REMOTE_SERIES.out.unit, r.remoteOut);
		// The surface take at the river intake (engine ≥ 1.82.0, docs/model.md §2.12): on a dam beside the river; and on
		// another unit, water it got from such a dam, already counted at that dam's intake. The comparison's input only.
		const take = intake.take.get(i);
		if (take) push(node.id, INTAKE_SERIES.take.key, INTAKE_SERIES.take.label, INTAKE_SERIES.take.unit, take);
		const got = intake.received.get(i);
		if (got) push(node.id, INTAKE_SERIES.received.key, INTAKE_SERIES.received.label, INTAKE_SERIES.received.unit, got);
		// Canal seepage back to the river (engine ≥ 1.42.0): only on a farm an off-take returns seepage below.
		if (r.offtakeReturn) push(node.id, OFFTAKE_SERIES.returned.key, OFFTAKE_SERIES.returned.label, 'm³/day', r.offtakeReturn);
		// Demand objects (engine ≥ 1.7.0): each one's demand and supply, on its unit.
		const po = plan.nodes[i]!.objects;
		if (po) {
			const names = objectNames.get(node.id)!;
			po.ids.forEach((id, k) => {
				push(node.id, objectDemandKey(id), DEMAND_OBJECT_SERIES.demandLabel(names[k]!), DEMAND_OBJECT_SERIES.unit, po.demand[k]!);
				push(node.id, objectSuppliedKey(id), DEMAND_OBJECT_SERIES.suppliedLabel(names[k]!), DEMAND_OBJECT_SERIES.unit, r.objectSupplied![k]!);
			});
			// The basic-needs floor (engine ≥ 1.44.0): only on a unit with a domestic or municipal object with people.
			const floor = basicNeeds[i];
			if (floor) push(node.id, BASIC_NEEDS_SERIES.key, BASIC_NEEDS_SERIES.label, BASIC_NEEDS_SERIES.unit, floor);
		}
		// River abstractions (engine ≥ 1.65.0, docs/model.md §2.7j): each one's take and, with a pool, its storage (storage only from engine 1.86.0: no evaporation series).
		const riv = plan.nodes[i]!.river;
		if (riv && r.riverTakes) {
			riv.takes.forEach((x, a) => {
				push(node.id, riverTakeKey(x.key), RIVER_TAKE_SERIES.take.label(x.name), RIVER_TAKE_SERIES.take.unit, r.riverTakes!.got[a]!);
				if (x.pool) push(node.id, riverPoolKey(x.key), RIVER_TAKE_SERIES.pool.label(x.name), RIVER_TAKE_SERIES.pool.unit, r.riverTakes!.pool[a]!);
				// Its pump's limit (engine ≥ 1.66.0): only with a pump capacity.
				const pl = r.riverTakes!.pumpLimited[a];
				if (pl) push(node.id, riverPumpLimitedKey(x.key), RIVER_TAKE_SERIES.pumpLimited.label(x.name), RIVER_TAKE_SERIES.pumpLimited.unit, pl);
				// Its unmet demand after any drought restriction (engine ≥ 1.111.0): on every abstraction.
				push(node.id, riverShortKey(x.key), RIVER_TAKE_SERIES.short.label(x.name), RIVER_TAKE_SERIES.short.unit, r.riverTakes!.short[a]!);
			});
		}
		// The storage reset (engine ≥ 0.46.0): only on a dam it sets.
		if (r.storageSet) push(node.id, 'dam_storage_set', 'Dam storage set at the start of the day (+ added / − taken; the review triggers)', 'm³', r.storageSet);
		if (node.kind === 'user') {
			push(node.id, 'return_flow', 'Returned below the user (treated wastewater)', 'm³/day', r.userReturn);
			push(node.id, 'ewr_charge', 'EWR charge: share of the shortfall at the EWR sites below (negative)', 'm³/day', attribution.charge[i]!);
			return;
		}
		const w = sim.workings?.[i];
		if (!w) return;
		// The intermediate columns (engine ≥ 0.12.0), so any day can be redone by hand (verify/columns.ts).
		for (const [field, key, label, unit] of WORKING_SERIES) push(node.id, key, withObjects ? (OBJECT_LABELS[key] ?? label) : label, unit, w[field]);
		// Dam releases and seepage lost from the catchment (WP-3.5): only on a dam that has them.
		if (plan.nodes[i]!.release) push(node.id, 'dam_release', 'Released below the dam (before irrigation; joins the outflow)', 'm³/day', w.damRelease);
		if (plan.nodes[i]!.seepageReturn !== undefined) push(node.id, 'dam_seepage_lost', 'Dam seepage lost from the catchment (the rest joins the outflow)', 'm³/day', w.damSeepageLost);
		if (hasSenior) push(node.id, 'passed_for_senior', 'Kept out of the dam so the priority users’ demand passes', 'm³/day', w.passedForSenior);
		if (w.offtakeUsed) {
			push(node.id, OFFTAKE_SERIES.used.key, OFFTAKE_SERIES.used.label, 'm³/day', w.offtakeUsed);
			push(node.id, OFFTAKE_SERIES.toDam.key, OFFTAKE_SERIES.toDam.label, 'm³/day', w.offtakeToDam!);
		}
		push(node.id, 'ewr_charge', 'EWR charge: share of the shortfall at the EWR sites below (negative)', 'm³/day', attribution.charge[i]!);
		push(node.id, 'ewr_charge_irrigation', 'EWR charge met by irrigating less (negative)', 'm³/day', attribution.chargeIrrigation[i]!);
		// Which site set the charge each day (engine ≥ 1.5.0), so a stored run's
		// projection reads it instead of recomputing the attribution
		// (views/farmProjection.ts). Only where it can't be told from the charge
		// alone: a farm upstream of two or more sites (./network/bindingSeries.ts).
		const binding = bindingSeries(attribution, i, days);
		if (binding) push(node.id, EWR_BINDING_SERIES.key, EWR_BINDING_SERIES.label, EWR_BINDING_SERIES.unit, binding);
	});

	// --- summary -----------------------------------------------------------------
	const mean = (a: ArrayLike<number>) => {
		let s = 0;
		for (let t = 0; t < a.length; t++) s += a[t]!;
		return a.length ? s / a.length : 0;
	};
	/** A node with boreholes: its mean pumping and stream depletion (WP-1.34). */
	const groundwaterMeans = (p: NetworkPlan['nodes'][number], r: NodeResult) =>
		p.borehole
			? {
					avgGroundwaterM3Day: mean(r.groundwater),
					avgBaseflowDepletionM3Day: mean(r.depletion),
					...(p.borehole.units.some((u) => u.toDam) ? { avgGroundwaterToDamM3Day: mean(r.groundwaterToDam) } : {})
				}
			: {};
	const farms: FarmSummary[] = [];
	nodes.forEach((node, i) => {
		if (node.kind !== 'farm') return;
		const r = sim.nodes[i]!;
		const avgDemand = mean(r.demand);
		const avgSupplied = mean(r.supplied);
		const avgCrop = mean(r.cropRequirement);
		const charge = attribution.charge[i]!;
		let notMet = 0;
		for (let t = 0; t < days; t++) if (charge[t]! < 0) notMet++;
		farms.push({
			nodeId: node.id,
			name: node.name,
			avgDemandM3Day: avgDemand,
			avgSuppliedM3Day: avgSupplied,
			avgDeficitM3Day: avgDemand - avgSupplied,
			fractionSupplied: avgDemand > 0 ? avgSupplied / avgDemand : 1,
			avgCropRequirementM3Day: avgCrop,
			// Its one share as applied (engine ≥ 1.105.0, §2.5, ./network/ewrSplit.ts): its natural MAR share, which splits the
			// EWR, the land-cover threshold and the senior users' claims (and, engines 1.105.0 – 1.108.x, the flow under
			// Fragmentation); both fields say it.
			flowShare: plan.nodes[i]!.share,
			ewrShare: plan.nodes[i]!.share,
			// Positive volume: the farm's average EWR charge (audit Q17; [Shortfalls] col R, sign flipped).
			avgEwrShortfallM3Day: 0 - mean(charge),
			daysEwrNotMet: notMet,
			...groundwaterMeans(plan.nodes[i]!, r),
			...(r.riverAbstraction ? { avgRiverAbstractionM3Day: mean(r.riverAbstraction) } : {}),
			...(plan.nodes[i]!.objects ? { demandObjects: objectSummaries(plan.nodes[i]!.objects!, r.objectSupplied!, input.model.demandObjects ?? [], mean) } : {}),
			// Its river abstractions (engine ≥ 1.65.0, docs/model.md §2.7j).
			...(plan.nodes[i]!.river && r.riverTakes
				? {
						riverTakes: plan.nodes[i]!.river!.takes.map((x, a) => ({
							key: x.key,
							name: x.name,
							avgTakeM3Day: mean(r.riverTakes!.got[a]!),
							pumpM3Day: Number.isFinite(x.pumpM3Day) ? x.pumpM3Day : null,
							...(r.riverTakes!.pumpLimited[a] ? takePumpMeans(r.riverTakes!.got[a]!, r.riverTakes!.pumpLimited[a]!, mean) : {}),
							...(x.pool ? { poolM3: x.pool.capM3, avgPoolStorageM3: mean(r.riverTakes!.pool[a]!) } : {})
						}))
					}
				: {}),
			// Its dam's storage figures (engine ≥ 1.2.0, issue #55): for the Summary's Dams today without the daily series.
			...(damFigures(r.storage, node.damCapacityM3, node.damMinPct, startDate, plan.nodes[i]!.capacityScale ? (t) => node.damCapacityM3 * plan.nodes[i]!.capacityScale![t]! : undefined) ?? {})
		});
	});

	boreholeWarnings(nodes, plan, sim, observedKindPresent(series), warnings);
	// Groundwater per node and water year (WP-3.9), for the caps, the GA context and the licensing comparisons.
	const gwAnnual = groundwaterAnnualUse(nodes, plan, sim, start);
	// Registered volumes against the run's use (engine ≥ 1.18.0).
	const allocations = runAllocations(input.model.allocations, built.allocation, settings, nodes, plan, sim, intake, startDate);

	// Other water users (WP-1.33): whole-run means, like FarmSummary.
	const users: UserSummary[] = [];
	nodes.forEach((node, i) => {
		if (node.kind !== 'user') return;
		const r = sim.nodes[i]!;
		const avgDemand = mean(r.demand);
		const avgSupplied = mean(r.supplied);
		const charge = attribution.charge[i]!;
		let notMet = 0;
		for (let t = 0; t < days; t++) if (charge[t]! < 0) notMet++;
		users.push({
			nodeId: node.id,
			name: node.name,
			priority: plan.nodes[i]!.senior ? 'senior' : 'junior',
			avgDemandM3Day: avgDemand,
			avgSuppliedM3Day: avgSupplied,
			avgDeficitM3Day: avgDemand - avgSupplied,
			fractionSupplied: avgDemand > 0 ? avgSupplied / avgDemand : 1,
			avgReturnedM3Day: mean(r.userReturn),
			avgEwrChargeM3Day: 0 - mean(charge),
			daysEwrNotMet: notMet,
			...groundwaterMeans(plan.nodes[i]!, r),
			...(r.pumpLimited ? pumpMeans(r.riverAbstraction!, r.pumpLimited, mean) : {})
		});
	});

	const window = resolveReportWindow(settings, start, days, warnings);
	const forecastRain = forecastRainDays(input, aligned, start, days, window, warnings);
	missingRainWarning(input, settings.rainSource, aligned, start, days, window, warnings);
	// Another CHIRPS series spans more of the run than the one it read, at the outlet or a unit (engine ≥ 1.90.0, issue #561).
	warnings.push(...chirpsChoiceWarnings(input, start, days));
	// A unit's area is from an earlier outline of its polygon on the map (issue #646 F6, ModelInput.mapAreas).
	warnings.push(...mapAreaWarnings(input));
	const posOf = (node: number) => posInOrder[node]!;
	const curtailment = computeCurtailment(
		nodes.flatMap((node, i) => {
			if (node.kind !== 'farm') return [];
			const r = sim.nodes[i]!;
			const bind = bindingSite(attribution, i, window.from, window.to, posOf);
			return [
				{
					nodeId: node.id,
					name: node.name,
					demand: r.demand,
					supplied: r.supplied,
					ewrCharge: attribution.charge[i]!,
					ewrChargeIrrigation: attribution.chargeIrrigation[i]!,
					consumptivePerSupplied: 1 - plan.nodes[i]!.returnFlowFraction,
					// A unit with demand objects (engine ≥ 1.7.0): k over the window from what it returned.
					...(plan.nodes[i]!.objects ? { returned: sim.workings![i]!.returnFlow } : {}),
					// Its basic-needs floor (engine ≥ 1.44.0): the volume left never goes below it.
					...(basicNeeds[i] ? { basicNeeds: basicNeeds[i]! } : {}),
					ewrBindingSiteId: bind < 0 ? null : nodes[attribution.sites[bind]!.node]!.id
				}
			];
		}),
		window,
		attribution.sites.map((site, si) => ({
			nodeId: nodes[site.node]!.id,
			name: nodes[site.node]!.name,
			isOutlet: si === 0 && topo.outflow >= 0,
			farmCount: site.farms.length,
			shortfall: chargeSites[si]!.shortfall,
			charged: site.charged,
			natural: site.natural,
			...(chargeSites[si]!.ruleTable ? { ewrSource: 'ruleTable' as const } : {})
		}))
	);

	if (users.length) {
		curtailment.otherUsers = otherUserCurtailment(
			nodes.flatMap((node, i) =>
				node.kind === 'user'
					? [{ nodeId: node.id, name: node.name, senior: !!plan.nodes[i]!.senior, demand: sim.nodes[i]!.demand, supplied: sim.nodes[i]!.supplied, returned: sim.nodes[i]!.userReturn, ewrCharge: attribution.charge[i]!, consumptivePerSupplied: consumptivePerSupplied(plan.nodes[i]!), ...(userRestrictionShare(node) > 0 ? { restrictionPct: userRestrictionShare(node), ...(sim.nodes[i]!.restrictedDemand ? { restrictedDemand: sim.nodes[i]!.restrictedDemand } : {}) } : {}) }]
					: []
			),
			window
		);
	}

	// Gauge and logger records measure the impacted river (farms, dams,
	// abstraction), so they are compared with the simulated outflow: the
	// outlet's, or the calibration site's (engine ≥ 1.41.0).
	// Inside a low-flow period (engine ≥ 1.90.0, issue #557, settings.qualityFlags.lowFlowPeriods) a reading above
	// its threshold is wrong, so the statistics, the EWR test on the observed record and the plausibility checks
	// leave it out. The periods are the outlet records', as the gauged ranges are.
	const lowFlowPeriods = settings.qualityFlags.lowFlowPeriods;
	// A gap-filled day is no reading: the infilled treatment decides it, never the period (issue #567).
	const calScored = calKind && !calSite ? withoutPeriodHighs(calObserved, lowFlowPeriods, calKind, start, flowFill?.[calKind]?.code) : calObserved;
	const calibration = calKind
		? {
				...calibrationStats(calSim, calScored, {
					startDate,
					windowStart: scoredSettings.calibrationStart,
					windowEnd: scoredSettings.calibrationEnd,
					exclusions: exclusionRanges(scoredSettings.calibrationExclusions)
				}),
				flowKind: calKind,
				simulatedKey: 'simulated_outflow' as const,
				...(calSite ? { siteNodeId: calSite.nodeId, siteName: nodes[calSite.node]!.name } : {}),
				// A headline gauge the run can't score falls back to the outlet's record, but its units ran on the headline's
				// fitted parameters: the fit status is judged on the headline's fit record and parameters (as before 1.110.0).
				fitStatus: calibrationFitStatus(
					!calSite && headlineSettings.calibrationSiteNodeId != null ? { ...settings, fitRecord: headlineSettings.fitRecord, gr4j: headlineSettings.gr4j } : scoredSettings,
					calKind,
					calSite?.nodeId ?? null
				)
			}
		: null;
	// Calibration statistics at every other ticked location (issue #555; issue #659, docs/model.md §2.10n): its record
	// against its simulated outflow on its own window and exclusions, each in or out of sample by its own fit record.
	// The outlet's, when ticked and not the headline, reads the outlet record as summary.calibration would.
	const outletScored = observedKind ? withoutPeriodHighs(observedM3s, lowFlowPeriods, observedKind, start, flowFill?.[observedKind]?.code) : null;
	const calibrationZones = zoneCalibrationStats(nf.unitRain?.zones, settings, series, start, days, sim.nodes, nodes, startDate, {
		scoredAtOutlet: !calSite,
		kind: observedKind,
		observed: outletScored,
		simulated: simOutflow
	});
	// No location ticked (engine 1.110.0, issue #659) though records could calibrate: allowed, every unit on settings.gr4j.
	if (settings.calibrateAtOutlet === false && !(settings.calibrationZones ?? []).some((z) => z.enabled && !calibrationLocationError(nodes, z.nodeId))) {
		const records = (observedKind ? 1 : 0) + nodes.filter((n, i) => n.kind === 'gauge' && i !== topo.outflow && calibrationRecordsAt(series, n.id).length > 0).length;
		if (records)
			warnings.push(
				warn(
					'calibration.zone.noneTicked',
					{ records },
					`No calibration location is ticked, though ${records} flow record${records === 1 ? '' : 's'} could calibrate the model: every land unit runs on the catchment's GR4J parameters (Calibration → Calibration record)`
				)
			);
	}
	if (!calKind) warnings.push(warn('calibration.noObserved', {}, 'no observed flow series: calibration statistics not computed'));
	else if (calibration && calibration.days === 0) {
		warnings.push(
			calibration.excludedDays
				? warn('calibration.allExcluded', { days: calibration.excludedDays }, 'every observed day inside the calibration window falls in a calibration exclusion')
				: scoredSettings.calibrationStart || scoredSettings.calibrationEnd
					? warn('calibration.noValuesInWindow', { kind: calKind }, 'observed flow has no values inside the calibration window')
					: warn('calibration.noValuesInPeriod', { kind: calKind }, 'observed flow has no values inside the simulation period')
		);
	}

	// The outlet EWR test on the observed record (issue #4): a gauge or logger
	// measures the same impacted outflow, so on each observed day compare the
	// model's "below the EWR" with the river's. Every observed day in the run
	// counts, not just the calibration window: the parameters were fitted to
	// flows, and days outside the window are the out-of-sample evidence.
	// The calibration exclusions apply: a period whose record isn't trusted
	// isn't evidence here either.
	const ewrObserved =
		observedKind
			? ewrAgreement(simOutflow, withoutPeriodHighs(observedM3s, lowFlowPeriods, observedKind, start, flowFill?.[observedKind]?.code), ewr, { startDate, exclusions: exclusionRanges(settings.calibrationExclusions) })
			: null;
	// The same test at each gauge EWR site with a record of its own (engine ≥ 1.41.0, docs/model.md §2.10k):
	// its record against its simulated outflow and its own pragmatic requirement. The record is the one the
	// plausibility checks and the checks-only series read there (engine ≥ 1.90.0, gaugeCheckKind, engine-audit.md G2).
	const ewrAgreementSites: EwrAgreementSite[] = [];
	for (const node of [...siteNodes].sort((a, b) => cmpStr(nodes[a]!.id, nodes[b]!.id))) {
		if (node === topo.outflow) continue;
		const id = nodes[node]!.id;
		const kind = gaugeCheckKind(gaugeKind, calibrationRecordsAt(series, id));
		if (!kind) continue;
		const obs = alignFlow(series[calibrationSeriesKey(kind, id)], start, days);
		const r = sim.nodes[node]!;
		ewrAgreementSites.push({
			nodeId: id,
			name: nodes[node]!.name,
			flowKind: kind,
			agreement: ewrAgreement(r.outflow, obs, r.ewrCumulative, { startDate, exclusions: exclusionRanges(settings.calibrationExclusions) })
		});
	}

	// Input data quality: do the two observed flow records agree? Are there
	// impossible or suspicious values? Do the farm areas add up?
	const agreement = observedAgreement(series, agreementOptions(settings.dataQuality));
	const agreementNote = agreementWarning(agreement);
	if (agreementNote) warnings.push(warn('data.flowAgreement', { years: agreement!.flaggedYears.length }, agreementNote));
	const checks = seriesChecks(series, settings.dataQuality);
	// The double-mass check (engine ≥ 0.18.0) follows the catchment rain's own checks.
	const dmCheck = doubleMassCheck(doubleMass, chirpsCorrection?.fitPeriod?.period);
	if (dmCheck) {
		let at = 0;
		checks.forEach((c, i) => {
			if (c.seriesKind === 'rain_catchment_mm') at = i + 1;
		});
		checks.splice(at, 0, dmCheck);
	}
	for (const c of checks) warnings.push(warn(`data.${c.check}`, { series: c.seriesKind, days: c.days }, c.text));

	const outflowNode = topo.outflow >= 0 ? nodes[topo.outflow]! : null;
	const compliance = ewrCompliance(
		startDate,
		days,
		{ nodeId: null, name: outflowNode?.name ?? 'Outlet', shortfallM3Day: ewrShort },
		nodes.flatMap((node, i) =>
			node.kind === 'farm'
				? [{ nodeId: node.id, name: node.name, shortfallM3Day: attribution.charge[i]! }]
				: []
		)
	);

	// Hydrologist plausibility checks (engine ≥ 0.25.0, ./plausibility): report and warn only.
	const checked = plausibility?.({
		input,
		settings,
		start,
		days,
		natural,
		simOutflow,
		observedKind,
		scoredKind: gaugeKind,
		historyDays,
		aligned,
		accumulation,
		finalRain: catchmentRain,
		plan,
		sim,
		coverTotal,
		ewrShort,
		reserve: ewrAssurance.map((a) => a.report),
		outflow: topo.outflow,
		upstream: topo.upstream,
		flowFill,
		outletFlowFlags,
		// The scored record (engine ≥ 1.55.0): the hydrological signatures follow the calibration site.
		scored:
			calKind && scoredFlowFlags
				? {
						kind: calKind,
						observedM3s: calScored,
						simulatedM3Day: calSim,
						flags: scoredFlowFlags,
						site: calSite ? { nodeId: calSite.nodeId, name: nodes[calSite.node]!.name } : null,
						exclusions: exclusionRanges(scoredSettings.calibrationExclusions)
					}
				: null
	});
	if (checked) warnings.push(...checked.warnings);

	// Assurance of supply, stress classes and the water account (engine ≥ 0.32.0, WP-3.4): new outputs only.
	const byId = nodes.map((_, i) => i).sort((a, b) => cmpStr(nodes[a]!.id, nodes[b]!.id));
	// What each unit's dam sent out of the catchment by transfer rules (engine ≥ 1.86.0), rules in plan (id) order.
	const externalOut: (Float64Array | undefined)[] = nodes.map(() => undefined);
	plan.transfers.forEach((tr, k) => {
		if (tr.to !== EXTERNAL_TO) return;
		const a = (externalOut[tr.from] ??= new Float64Array(days));
		const v = sim.transfers[k]!;
		for (let t = 0; t < days; t++) a[t] = a[t]! + v[t]!;
	});
	const assurance = assuranceOf?.({
		startDate,
		days,
		window,
		annualThreshold: settings.assuranceAnnualThreshold ?? DEFAULT_ANNUAL_THRESHOLD,
		demandNodes: [...nodes.flatMap((n, i) => (n.kind === 'farm' ? [i] : [])), ...nodes.flatMap((n, i) => (n.kind === 'user' ? [i] : []))].map((i) => ({
			nodeId: nodes[i]!.id,
			name: nodes[i]!.name,
			kind: nodes[i]!.kind as 'farm' | 'user',
			demand: sim.nodes[i]!.demand,
			supplied: sim.nodes[i]!.supplied
		})),
		accountNodes: byId.map((i) => {
			const r = sim.nodes[i]!;
			const w = sim.workings?.[i];
			const kind = plan.nodes[i]!.kind;
			return {
				kind,
				runoff: r.runoff,
				landCover: r.landCoverReduction,
				transfer: r.transfer,
				supplied: r.supplied,
				returned: kind === 'user' ? r.userReturn : (w?.returnFlow ?? new Float64Array(days)),
				rainOnDam: w?.rainOnDam,
				evaporation: w?.damEvaporation,
				seepage: w?.damSeepage,
				seepageLost: w?.damSeepageLost,
				release: w?.damRelease,
				groundwater: r.groundwater,
				groundwaterToDam: r.groundwaterToDam,
				depletion: r.depletion,
				storage: r.storage,
				...poolAccount(plan.nodes[i]!, r, days),
				...(r.storageSet ? { storageSet: r.storageSet } : {}),
				...(r.offtakeOut ? { offtakeOut: r.offtakeOut } : {}),
				...(r.offtakeIn ? { offtakeIn: r.offtakeIn } : {}),
				...(r.offtakeReturn ? { offtakeReturn: r.offtakeReturn } : {}),
				...(r.reachLoss ? { reachLoss: r.reachLoss } : {}),
				...(externalOut[i] ? { externalOut: externalOut[i] } : {}),
				...(r.baseflowLoss ? { baseflowLoss: r.baseflowLoss } : {}),
				...(r.baseflowGain ? { baseflowGain: r.baseflowGain } : {}),
				initialStorageM3: kind === 'farm' ? plan.nodes[i]!.initialStorageM3 : 0
			};
		}),
		natural,
		outflow: simOutflow,
		// Under per-unit rain (engine ≥ 1.78.0, §2.4h) the rain the natural flow was made from: the units' own, area-weighted.
		rainMm: nf.unitRain ? (nf.series?.find((x) => x.key === 'rain_used')?.values ?? catchmentRain) : catchmentRain,
		areaKm2: resolveCatchmentAreaKm2(settings.calibration, input),
		sites: attribution.sites.map((site, si) => {
			const outlet = si === 0 && topo.outflow >= 0;
			const c = chargeSites[si]!;
			return {
				nodeId: outlet ? null : nodes[site.node]!.id,
				name: nodes[site.node]!.name,
				required: c.required,
				shortfall: c.shortfall,
				...(c.ruleTable ? { ewrSource: 'ruleTable' as const } : {})
			};
		})
	});

	// The filled records whose fill read readings (the record's or its donor's) before the snapshot's day: a resumed
	// input without that history leaves their fill out (prepare.ts flowFillsFor), never fills them differently.
	const fillHistory: GapFillKind[] =
		capturing && flowFill
			? GAP_FILL_KINDS.filter((k) => {
					if (!flowFill[k]) return false;
					const donor = settings.flowGapFill[k]?.donor;
					const day = start + captureAt!;
					return hasReadingBefore(series[k], day) || (!!donor && hasReadingBefore(series[donor], day));
				})
			: [];
	if (capturing && warm.sink) {
		const net = sim.captured!;
		warm.sink.state = {
			runoff: {
				model: settings.runoffModel,
				state: nf.state ?? [],
				...(nf.unitStates ? { units: nf.unitStates, unitRecipes: structuredClone(nf.unitRecipes!) } : {})
			},
			nodes: nodes.map((n, i) => ({
				id: n.id,
				storageM3: net.storageM3[i]!,
				soilStoreM3: built.soilStoreAtM3?.[i] ?? 0,
				depletionStoreM3: net.depletionStoreM3[i]!,
				...(net.depletionDeficitM3[i]! > 0 ? { depletionDeficitM3: net.depletionDeficitM3[i]! } : {}),
				onRiver: net.onRiver[i] === 1,
				...(plan.nodes[i]!.river?.takes.some((x) => x.pool) ? { poolStorageM3: net.poolStorageM3[i]! } : {}),
				boreholeUsedM3: net.boreholeUsedM3[i] ?? null,
				...(net.allocationUsedM3[i] ? { allocationUsedM3: net.allocationUsedM3[i]! } : {}),
				...(allocationFactorAt(built.allocation, i, captureAt!, days, start) ?? {}),
				...(built.allocation.scaled.get(i)?.before !== undefined ? { allocationFactorBefore: built.allocation.scaled.get(i)!.before! } : {})
			})),
			pinned: {
				lowFlowThresholdM3Day: hasCover ? plan.lowFlowThresholdM3Day! : null,
				// The daily outlet EWR's scale factor and its inputs (engine ≥ 1.77.0), without the resumed run's mark.
				...(outletEwr ? { outletEwr: (({ pinned: _, ...rest }) => rest)(outletEwr) } : {}),
				// A natural MAR EWR split's period and shares by node id (engine ≥ 1.94.0), none when it had no runoff to split by.
				...(built.ewrSplit.pin ? { ewrSplit: built.ewrSplit.pin } : {}),
				reserveNatural: ewrAssurance.filter((a) => a.report.naturalSource === 'run').map((a) => ({ site: a.site, curves: a.report.byMonth.map((m) => (m.naturalCurve ? [...m.naturalCurve] : null)) })),
				// A snapshot mid-month carries that month's CHIRPS before the day for the gap map (engine ≥ 1.53.0).
				fits: {
					...prepared.fits!,
					chirpsCorrection: withChirpsGapMapLead(prepared.fits!.chirpsCorrection, series.rain_chirps_mm, warm.captureDay!),
					// ERA5-Land's gap map likewise (engine ≥ 1.101.0): its month before the day, from its own series.
					...(prepared.fits!.gapRain
						? { gapRain: prepared.fits!.gapRain.map((f) => ({ key: f.key, correction: withChirpsGapMapLead(f.correction, (series as Record<string, DailySeries | undefined>)[f.key], warm.captureDay!) })) }
						: {}),
					// Every pairing the run used, the units' included (engine ≥ 1.91.0, §2.4i).
					...(prepared.stations ? { stationFactors: pairingFactors(prepared.stations.context) } : {})
				}
			},
			reserveMonths: ewrAssurance.map((a) => ({ site: a.site, carry: a.carry ?? null, ...(a.history ? { history: a.history } : {}) })),
			columns: [],
			...(plan.restriction
				? { restrictionLevels: net.restrictionLevels, ...(net.restrictionEwrFailed ? { restrictionEwrFailed: true } : {}), ...(net.restrictionFilling.some((x) => x) ? { restrictionFilling: net.restrictionFilling } : {}) }
				: {}),
			...(flowRecordHistory ? { flowRecordHistory: true as const } : {}),
			...(fillHistory.length ? { flowFillHistory: fillHistory } : {})
		};
	}

	return {
		engineVersion: ENGINE_VERSION,
		startDate,
		endDate: fromEpochDay(end),
		days,
		series: out,
		summary: {
			...(historyDays < days ? { historyDays } : {}),
			farms,
			...(users.length ? { users } : {}),
			...(hasCover ? { landCover: landCoverSummary(input, natural, coverTotal, plan, sim, days, historyDays) } : {}),
			...(gwAnnual.length ? { groundwaterAnnualUse: gwAnnual } : {}),
			...(restrictionRule && sim.restrictionLevel ? { droughtRestriction: restrictionSummary(restrictionRule, plan, sim, nodes, start, days, !!resume) } : {}),
			...(allocations ? { allocations } : {}),
			catchment: {
				meanNaturalFlowM3Day: mean(natural),
				meanSimulatedOutflowM3Day: mean(simOutflow),
				runoffCoefficient,
				ewrDaysNotMet,
				ewrFractionDaysNotMet: outletDays.fraction,
				...(outletDays.unassessed ? { ewrDaysUnassessed: outletDays.unassessed } : {}),
				...(outletEwr ? { outletEwr } : {}),
				ewrAgreement: ewrObserved,
				...(ewrAgreementSites.length ? { ewrAgreementSites } : {}),
				...(topo.outflow >= 0 ? { noFlow: noFlowDays(simOutflow, days) } : {})
			},
			...(nf.balance ? { runoff: nf.balance } : {}),
			...(nf.unitRain ? { unitRain: nf.unitRain } : {}),
			...(stationSummary ? { stations: stationSummary } : {}),
			calibration,
			...(calibrationZones.length ? { calibrationZones } : {}),
			curtailment,
			ewrCompliance: compliance,
			ewrSplit: built.ewrSplit.info,
			...(ewrAssurance.length ? { ewrAssurance: ewrAssurance.map((a) => a.report) } : {}),
			// The daily EWR in use judged by whole months (engine ≥ 1.116.0, §2.9h), whatever its source.
			...(topo.outflow >= 0 ? { ewrDailyMonths: assessDailyEwrMonths(startDate, days, ewr, simOutflow, historyDays) } : {}),
			...(servedWhileFails.length ? { servedWhileEwrFails: servedWhileFails } : {}),
			...(wr2012 ? { wr2012 } : {}),
			dataQuality: { observedAgreement: agreement, seriesChecks: checks, doubleMass },
			...(checked ? { plausibility: checked.checks } : {}),
			chirpsCorrection: summaryCorrection(chirpsCorrection),
			// The gap-filling product (engine ≥ 1.101.0): absent with CHIRPS alone, as every run before it.
			...(gapRain ? { gapRain: summaryGapRain(gapRain.info) } : {}),
			...(forecastRain !== undefined ? { forecastRain } : {}),
			zeroRainInfill: zeroRain?.infill ?? null,
			...(flowFill ? { flowGapFill: Object.values(flowFill).map((f) => f.summary) } : {}),
			rainSource: rainSource?.info ?? null,
			rainAccumulation: accumulation?.info ?? null,
			...(apanDaily ? { apanDaily } : {}),
			...(apanUnits ? { apanUnits } : {}),
			...(et0Daily ? { et0Daily } : {}),
			...(assurance ? { supplyAssurance: assurance } : {}),
			// Each unit's EWR required at it and met by the flow passing it (engine ≥ 1.116.0, ./network/unitEwr.ts, §2.11c).
			unitEwr: unitEwrMet(
				[...nodes.flatMap((n, i) => (n.kind === 'farm' ? [i] : [])), ...nodes.flatMap((n, i) => (n.kind === 'user' ? [i] : []))].map((i) => ({
					nodeId: nodes[i]!.id,
					name: nodes[i]!.name,
					kind: nodes[i]!.kind as 'farm' | 'user',
					outflow: sim.nodes[i]!.outflow,
					required: sim.nodes[i]!.ewrCumulative,
					shortfall: sim.nodes[i]!.ewrShortfall
				})),
				days
			),
			warnings,
			// Stable codes for the warnings that have one (engine ≥ 1.102.0, ./warningCodes.ts, issue #611).
			warningCodes: scope.codesOf(warnings)
		}
	};
}


/**
 * The plausibility checks' inputs from a finished run (./plausibility): the
 * observed records at the outlet, the calibration exclusions as a day mask,
 * the dams' daily storage gain + evaporation − rain on them and the station
 * rain days. Sums over nodes run in node-id order, so the result doesn't
 * depend on how the network is listed.
 */
function runPlausibility(r: {
	input: ModelInput;
	settings: ProjectSettings;
	start: number;
	days: number;
	natural: Float64Array;
	simOutflow: Float64Array;
	observedKind: CalibrationFlowKind | null;
	/** The kind the run's calibration statistics score (calKind), else the kind asked for in Settings: the gauges' checks read it (gaugeCheckKind). */
	scoredKind: CalibrationFlowKind | null;
	/** The days before a forecast tail: the gauges' fit checks read only these. */
	historyDays: number;
	aligned: (kind: SeriesKind) => (number | null)[];
	accumulation: AccumulationRun | null;
	finalRain: (number | null)[] | null;
	plan: NetworkPlan;
	sim: ReturnType<typeof simulateNetwork>;
	coverTotal: Float64Array;
	ewrShort: Float64Array;
	reserve: EwrAssuranceSite[];
	/** The outlet node (topology), −1 without one. */
	outflow: number;
	/** The nodes draining directly into each node (topology). */
	upstream: readonly ArrayLike<number>[];
	/** The gap-filled observed records (PreparedRun.flowFill, engine ≥ 1.23.0): their days are flagged infilled. */
	flowFill?: PreparedRun['flowFill'];
	/** The outlet record's flags when the run already computed them (the quality column at the outlet), else null. */
	outletFlowFlags?: Uint8Array | null;
	/**
	 * The record the run's calibration statistics score (engine ≥ 1.55.0): the calibration site's or the
	 * outlet's, the simulated outflow there (m³/day) and its per-day classes (recordFlowFlags, the
	 * `observed_flow_quality` column's); null without an observed record.
	 */
	scored?: {
		kind: CalibrationFlowKind;
		observedM3s: (number | null)[];
		simulatedM3Day: ArrayLike<number>;
		flags: Uint8Array;
		site: { nodeId: string; name: string } | null;
		/** The scored location's exclusions (the headline's, engine 1.110.0); absent = the top level's. */
		exclusions?: readonly { start: string; end: string }[];
	} | null;
}) {
	const { input, settings, start, days, plan, sim } = r;
	const series = input.series ?? {};
	const observed: Partial<Record<CalibrationFlowKind, (number | null)[]>> = {};
	// A reading above a low-flow period's threshold (engine ≥ 1.90.0, issue #557) misleads the checks as it would the scores.
	for (const kind of CALIBRATION_FLOW_KINDS) if (series[kind]) observed[kind] = withoutPeriodHighs(r.aligned(kind), settings.qualityFlags.lowFlowPeriods, kind, start, r.flowFill?.[kind]?.code);
	const maskOf = (ranges: readonly { start: string; end: string }[]) => {
		const m = new Uint8Array(days);
		for (const x of ranges) for (let t = Math.max(0, toEpochDay(x.start) - start); t <= Math.min(days - 1, toEpochDay(x.end) - start); t++) m[t] = 1;
		return m;
	};
	// The outlet records' checks read the top level's exclusions; the scored record's segments its own location's.
	const excluded = maskOf(exclusionRanges(settings.calibrationExclusions));
	const nodes = input.model.nodes;
	const byId = nodes.map((_, i) => i).sort((a, b) => cmpStr(nodes[a]!.id, nodes[b]!.id));
	/** Σ over the farms in `among` (every node when null) of their dams' storage gain + evaporation − rain on them, per day. */
	const damsOf = (among: Uint8Array | null) => {
		const dams = new Float64Array(days);
		for (const i of byId) {
			const w = sim.workings?.[i];
			if (!w || plan.nodes[i]!.kind !== 'farm' || (among && !among[i])) continue;
			const q = sim.nodes[i]!.storage;
			const set = sim.nodes[i]!.storageSet;
			let prev = plan.nodes[i]!.initialStorageM3;
			for (let t = 0; t < days; t++) {
				// The storage reset's step (engine ≥ 0.46.0) is no water the dams took from the river.
				if (set) prev += set[t]!;
				dams[t] = dams[t]! + (q[t]! - prev) + w.damEvaporation[t]! - w.rainOnDam[t]! + w.damSeepageLost[t]!;
				prev = q[t]!;
			}
		}
		return dams;
	};
	const dams = damsOf(null);
	const gauges = gaugeSites(r, byId, damsOf);
	// The calibration record's quality flags (CR-18): the recession segments leave flagged days out.
	const kind = r.observedKind;
	const flowFlagged = kind
		? flaggedDayMask(r.outletFlowFlags ?? recordFlowFlags({ kind, series: series[kind], start, days, settings, siteNodeId: null, flowFill: r.flowFill }))
		: null;
	// The scored record's flagged days (engine ≥ 1.55.0), for the hydrological signatures' recession segments: the
	// classes the run stores as `observed_flow_quality` (at a calibration site without a gauged range or gap fill).
	const sc = r.scored;
	const scoredFlagged = sc ? flaggedDayMask(sc.flags) : null;
	const scoredExcluded = sc?.exclusions ? maskOf(sc.exclusions) : excluded;
	const catchment = r.aligned('rain_catchment_mm');
	const station = new Uint8Array(days);
	for (let t = 0; t < days; t++) station[t] = catchment[t] != null && !r.accumulation?.mask[t] ? 1 : 0;
	return plausibilityChecks({
		start,
		days,
		runoffModel: settings.runoffModel,
		naturalM3Day: r.natural,
		simulatedM3Day: r.simOutflow,
		observed,
		calibrationKind: r.observedKind,
		scoredKind: r.scoredKind,
		...(r.historyDays < days ? { historyDays: r.historyDays } : {}),
		excluded,
		...(flowFlagged ? { flowFlagged } : {}),
		damsM3Day: dams,
		landCoverM3Day: r.coverTotal,
		rainMm: r.finalRain,
		station,
		hasStation: !!series.rain_catchment_mm,
		ewrShortfall: r.ewrShort,
		reserve: r.reserve,
		areaKm2: resolveCatchmentAreaKm2(settings.calibration, input),
		...(gauges.sites.length ? { gauges: gauges.sites } : {}),
		...(gauges.warnings.length ? { gaugeRecordWarnings: gauges.warnings } : {}),
		scored: sc
			? {
					flowKind: sc.kind,
					site: sc.site,
					observedM3s: sc.observedM3s,
					simulatedM3Day: sc.simulatedM3Day,
					segmentMask: scoredFlagged ? Uint8Array.from(scoredExcluded, (v, t) => (v || scoredFlagged[t] ? 1 : 0)) : scoredExcluded
				}
			: null
	});
}

/**
 * The run's calibration site (engine ≥ 1.41.0, settings.calibrationSiteNodeId,
 * docs/model.md §2.10k): null for the outlet, else the gauge's node index and
 * id. A site the run can't use (gone from the model, not a gauge, the outlet
 * node, or no record attached) warns, naming why, and the run's statistics
 * are the outlet's; calibration refuses the same site outright.
 */
function runCalibrationSite(input: ModelInput, siteNodeId: string | null, outflow: number, warnings: string[]): { node: number; nodeId: string } | null {
	if (siteNodeId === null) return null;
	const nodes = input.model.nodes;
	const err = calibrationSiteError(nodes, outflow, siteNodeId);
	const fallback = 'the run’s calibration statistics use the outlet’s record, and Fit automatically refuses the site';
	if (err) {
		warnings.push(warn('calibration.site.unusable', { site: siteNodeId, reason: err }, `Calibration site: ${err}. Until it is changed, ${fallback}.`));
		return null;
	}
	const node = nodes.findIndex((n) => n.id === siteNodeId);
	if (!calibrationRecordsAt(input.series, siteNodeId).length) {
		warnings.push(
			warn(
				'calibration.site.noRecord',
				{ site: siteNodeId, name: nodes[node]!.name },
				`Calibration site: the gauge "${nodes[node]!.name}" has no observed flow record attached: attach one on the Data page, or pick another site in Calibration → Calibration record. Until then, ${fallback}.`
			)
		);
		return null;
	}
	return { node, nodeId: siteNodeId };
}

/**
 * Calibration statistics at every ticked location but the headline (issue #555; engine 1.110.0, issue #659,
 * docs/model.md §2.10n), in summary.unitRain.zones' order (the headline's is `calibration`, so it is left out here):
 * a gauge's record (the row's, else its first) against its simulated outflow, on the location's own window and
 * exclusions, with `fitStatus` by its own fit record and parameters (locationCalibrationSettings), so each is in or
 * out of sample on its own. The outlet's location, when ticked and not the headline, scores the outlet record
 * (`outlet`, its low-flow periods applied as summary.calibration's) on the top-level settings, with the outlet node's
 * id as `siteNodeId`; it is left out when the run's statistics already fell back to the outlet. A location without a
 * record is left out. [] when the run applied no gauge location.
 */
function zoneCalibrationStats(
	zones: readonly UnitRainZoneSummary[] | undefined,
	settings: ProjectSettings,
	series: NonNullable<ModelInput['series']>,
	start: number,
	days: number,
	results: readonly NodeResult[],
	nodes: readonly NetworkNode[],
	startDate: string,
	outlet: { scoredAtOutlet: boolean; kind: CalibrationFlowKind | null; observed: (number | null)[] | null; simulated: ArrayLike<number> }
): CalibrationStats[] {
	const out: CalibrationStats[] = [];
	for (const z of zones ?? []) {
		if (z.headline || z.kind === 'default') continue;
		if (z.nodeId === null) {
			// Before engine 1.110.0 (no `kind`) the null entry was the calibration site's own zone, never listed here.
			const o = outletNode(nodes);
			if (z.kind !== 'outlet' || outlet.scoredAtOutlet || !outlet.kind || !outlet.observed || !o) continue;
			out.push({
				...calibrationStats(outlet.simulated, outlet.observed, {
					startDate,
					windowStart: settings.calibrationStart,
					windowEnd: settings.calibrationEnd,
					exclusions: exclusionRanges(settings.calibrationExclusions)
				}),
				flowKind: outlet.kind,
				simulatedKey: 'simulated_outflow',
				siteNodeId: o.id,
				siteName: o.name,
				fitStatus: calibrationFitStatus(locationCalibrationSettings(settings, null), outlet.kind, null)
			});
			continue;
		}
		const node = nodes.findIndex((n) => n.id === z.nodeId);
		const kinds = calibrationRecordsAt(series, z.nodeId);
		if (node < 0 || !kinds.length) continue;
		const zs = locationCalibrationSettings(settings, z.nodeId);
		const kind = zs.calibrationFlowKind && kinds.includes(zs.calibrationFlowKind) ? zs.calibrationFlowKind : kinds[0]!;
		out.push({
			...calibrationStats(results[node]!.outflow, alignFlow(series[calibrationSeriesKey(kind, z.nodeId)], start, days), {
				startDate,
				windowStart: zs.calibrationStart,
				windowEnd: zs.calibrationEnd,
				exclusions: exclusionRanges(zs.calibrationExclusions)
			}),
			flowKind: kind,
			simulatedKey: 'simulated_outflow',
			siteNodeId: z.nodeId,
			siteName: z.name,
			fitStatus: calibrationFitStatus(zs, kind, z.nodeId)
		});
	}
	return out;
}

/**
 * The gauge nodes inside the network with an observed record of their own
 * (a GaugeSeriesKey series, engine ≥ 1.4.0), with the flows the checks need
 * at each: natural flow (the catchment's × the flow shares of the gauge and
 * every node above it), the simulated flow there (the gauge's outflow), and
 * the dams and land cover above it. In node-id order. A record whose node is
 * gone, isn't a gauge or is the outlet is left out with a warning.
 */
function gaugeSites(
	r: Parameters<typeof runPlausibility>[0],
	byId: readonly number[],
	damsOf: (among: Uint8Array | null) => Float64Array
): { sites: GaugePlausibilityInput[]; warnings: string[] } {
	const { input, start, days, plan, sim } = r;
	const nodes = input.model.nodes;
	const series = input.series ?? {};
	const records = new Map<string, Partial<Record<CalibrationFlowKind, DailySeries>>>();
	for (const [key, s] of Object.entries(series)) {
		const g = s ? parseGaugeSeriesKey(key) : null;
		if (!g) continue;
		(records.get(g.nodeId) ?? records.set(g.nodeId, {}).get(g.nodeId)!)[g.kind] = s!;
	}
	const warnings: string[] = [];
	const indexOf = new Map(nodes.map((n, i) => [n.id, i]));
	for (const [id, recs] of [...records].sort(([a], [b]) => cmpStr(a, b))) {
		const i = indexOf.get(id);
		const what = Object.keys(recs).map((k) => OBSERVED_SERIES_LABEL[k as CalibrationFlowKind].toLowerCase()).join(' and ');
		if (i === undefined) warnings.push(`An ${what} record is attached to a hydrological unit that is no longer in the model: the plausibility checks leave it out. Attach it to a gauge, or to the outlet, on the Data page.`);
		else if (nodes[i]!.kind !== 'gauge') warnings.push(`An ${what} record is attached to "${nodes[i]!.name}", which is not a gauge: the plausibility checks leave it out. Attach it to a gauge, or to the outlet, on the Data page.`);
		else if (i === r.outflow) warnings.push(`An ${what} record is attached to the outlet, "${nodes[i]!.name}": the plausibility checks leave it out. The outlet's records are the ones with no site; move it there on the Data page.`);
	}
	const sites: GaugePlausibilityInput[] = [];
	const hasCover = r.coverTotal.length > 0;
	for (const g of byId) {
		const recs = records.get(nodes[g]!.id);
		if (!recs || nodes[g]!.kind !== 'gauge' || g === r.outflow) continue;
		// The gauge and every node above it.
		const above = new Uint8Array(nodes.length);
		const stack = [g];
		while (stack.length) {
			const j = stack.pop()!;
			if (above[j]) continue;
			above[j] = 1;
			const ups = r.upstream[j]!;
			for (let k = 0; k < ups.length; k++) stack.push(ups[k]!);
		}
		let naturalShare = 0;
		for (const j of byId) if (above[j]) naturalShare += plan.nodes[j]!.share;
		const cover = new Float64Array(hasCover ? days : 0);
		if (hasCover) for (const j of byId) if (above[j]) for (let t = 0; t < days; t++) cover[t]! += sim.nodes[j]!.landCoverReduction[t]!;
		const observed: Partial<Record<CalibrationFlowKind, (number | null)[]>> = {};
		for (const kind of CALIBRATION_FLOW_KINDS) if (recs[kind]) observed[kind] = alignFlow(recs[kind], start, days);
		sites.push({
			nodeId: nodes[g]!.id,
			name: nodes[g]!.name,
			naturalShare,
			observed,
			naturalM3Day: unitNaturalAbove(plan, byId, above, r.natural, naturalShare),
			simulatedM3Day: sim.nodes[g]!.outflow,
			damsM3Day: damsOf(above),
			landCoverM3Day: cover
		});
	}
	return { sites, warnings };
}

/**
 * The natural flow at a gauge: the catchment's × the shares above it, or
 * under per-unit rain (engine ≥ 1.78.0, §2.4h) the runoff of the units above
 * it, summed in node-id order.
 */
function unitNaturalAbove(plan: NetworkPlan, byId: readonly number[], above: Uint8Array, natural: Float64Array, naturalShare: number): Float64Array {
	if (!plan.nodes.some((n) => n.localRunoff)) return Float64Array.from(natural, (v) => v * naturalShare);
	const out = new Float64Array(natural.length);
	for (const j of byId) {
		const l = above[j] ? plan.nodes[j]!.localRunoff : undefined;
		if (l) for (let t = 0; t < out.length; t++) out[t] = out[t]! + l[t]!;
	}
	return out;
}

/**
 * Everything the network simulation needs besides natural flow: topology,
 * flow shares, EWR, irrigation demand and transfers, as a NetworkPlan with
 * `natural` as its natural flow. Calibration builds it once and swaps the
 * natural flow for each candidate (./calibrate).
 */
export function buildNetworkPlan(
	input: ModelInput,
	settings: ProjectSettings,
	days: number,
	month: Uint8Array,
	aligned: (k: SeriesKind) => (number | null)[],
	natural: Float64Array,
	warnings: string[],
	/** The run's first epoch day; needed only when settings.demandFactorFrom is set. */
	start?: number,
	/**
	 * Capture / resume (engine ≥ 1.1.0, ./warmstart): report each node's
	 * soil-water store (m³) at the start of run day `captureAt` as
	 * soilStoreAtM3, or start each farm's store from `soilStoreM3` (node order).
	 * `runStart`: a resumed run's capture run's first epoch day, which decides
	 * whether a dam that came into service carries dam_capacity (§2.16).
	 */
	warm: {
		captureAt?: number;
		soilStoreM3?: readonly number[];
		allocationFactor?: readonly (number | undefined)[];
		runStart?: number;
		outletEwr?: OutletEwrInfo;
		/**
		 * Runoff from each unit's own rain (engine ≥ 1.78.0, docs/model.md §2.4h,
		 * NaturalFlowInput.unitRunoff): each land unit's runoff (m³/day) becomes
		 * its local inflow in place of natural × share, and every other farm's
		 * is 0. The arrays are the plan's own, so a calibration can refill them.
		 */
		unitRunoff?: readonly { nodeId: string; runoffM3Day: Float64Array }[];
		/**
		 * The EWR split's period and shares (engine ≥ 1.94.0; every run from 1.105.0): the capture run's, as its other
		 * record-wide figures. null: a resumed run whose capture run pinned none, which keeps the flow share.
		 */
		ewrSplit?: PinnedEwrSplit | null;
	} = {},
	/** The run's historical days, before a forecast tail (./forecastTail.ts); a full allocation's factors read only these. */
	historyDays: number = days
): { plan: NetworkPlan; topo: ReturnType<typeof buildTopology>; allocation: AllocationPlan; soilStoreAtM3?: Float64Array; outletEwr?: OutletEwrPlan; ewrSplit: PlannedEwrSplit } {
	if (settings.demandFactorFrom != null && start === undefined) throw new Error('buildNetworkPlan: settings.demandFactorFrom needs the run start');
	if (settings.damStorageReset != null && start === undefined) throw new Error('buildNetworkPlan: settings.damStorageReset needs the run start');
	// Demand factors apply from this run day on (engine ≥ 0.44.0, the seasonal outlook); 0 = every day.
	const factorFrom = start === undefined ? 0 : demandFactorStart(settings.demandFactorFrom, start, days);
	// Dated demand factors (engine ≥ 1.82.0, demand.scale with from/to) on one part of a node's demand, day by day; null = none.
	if (start === undefined && input.model.nodes.some(hasDatedDemandFactor)) throw new Error('buildNetworkPlan: a dated demand factor needs the run start');
	const datedOf: DatedFactorOf = (n, part, w) => (start === undefined || !hasDatedDemandFactor(n) ? null : datedDemandFactorOf(n, part, start, days, w));
	// A model saved by an older engine (returnFlowPct, …) runs as migration 006 would store it, and a rule split
	// between destinations (engine ≥ 1.114.0) as one rule per destination (./network/transferSplits.ts).
	const model = expandModelTransfers(upgradeLegacyInput(input.model, input.settings?.apanMm), warnings);
	const nodes = model.nodes;
	// Shares of 0–1, as the API and the database hold them: 80 meant as a percent would start a dam at 80 × its
	// capacity and spill water that never existed, with every self-check passing (engine ≥ 1.69.0: refused).
	for (const n of nodes) {
		for (const f of ['pctUpstreamToDam', 'pctRunoffToDam', 'damInitialPct', 'damMinPct', 'returnFlowFraction'] as const) {
			const v = n[f];
			if (v != null && !(v >= 0 && v <= 1)) throw new Error(`unit "${n.name}": ${f} is ${String(v)}, not a share from 0 to 1 (enter 80 % as 0.8)`);
		}
	}
	const topo = buildTopology(nodes);
	warnings.push(...topo.warnings);

	const ewrWy = settings.ewrPragmaticM3PerDay;
	const ewr = new Float64Array(days);
	// The daily outlet EWR from the DRM tables instead (engine ≥ 1.77.0, ./reserve/dailySource.ts, §2.9f): filled once the
	// plan is built, since the percentile tables and the MAR scaling read the natural flow at the outlet.
	const ewrSource = resolveEwrDailySource(settings.ewrDailySource, []);
	if (!ewrSource) for (let t = 0; t < days; t++) ewr[t] = ewrWy[waterYearIndex(month[t]!)]!;

	const demand = buildDemand({ ...input, model }, settings, days, month, aligned, warnings, factorFrom, warm, datedOf);
	// Development over the run (engine ≥ 1.30.0, ./network/development.ts): a unit takes nothing before
	// its abstraction date, and a dam's capacity follows its sediment rate and in-service date.
	const dated = nodes.some((n) => n.abstractionFrom != null || n.damInServiceFrom != null || (n.damSedimentPctPerYear ?? 0) > 0);
	if (dated && start === undefined) throw new Error('buildNetworkPlan: a dated dam or abstraction needs the run start');
	const abstractFrom = nodes.map((n) => (start === undefined ? 0 : abstractionStartDay(n, start, days, warnings)));
	demand.forEach((d, i) => {
		d.net.fill(0, 0, abstractFrom[i]!);
		d.netBase?.fill(0, 0, abstractFrom[i]!);
	});

	const indexById = new Map(nodes.map((n, i) => [n.id, i]));
	const transfers: PlanTransfer[] = [];
	// In id order: rules of one priority add into the same destination and draw on the same source.
	for (const tr of [...model.transfers].sort((a, b) => cmpStr(a.id, b.id))) {
		// River off-takes (engine ≥ 1.14.0) are planned below.
		if (!tr.enabled || isRiverOfftake(tr)) continue;
		const from = indexById.get(tr.fromNodeId);
		// Outside the catchment (engine ≥ 1.86.0, issue #523 B5): toNodeId null, planned with `to` = EXTERNAL_TO.
		const to = tr.toNodeId === null ? EXTERNAL_TO : indexById.get(tr.toNodeId);
		if (from === undefined || to === undefined) {
			warnings.push(`transfer ${tr.id} references a hydrological unit that does not exist; skipped`);
			continue;
		}
		if (to === EXTERNAL_TO) {
			if (nodes[from]!.kind !== 'farm') {
				warnings.push(`transfer ${nodes[from]!.name} → outside the catchment: transfers run from a unit's dam; skipped`);
				continue;
			}
		} else if (nodes[from]!.kind !== 'farm' || nodes[to]!.kind !== 'farm') {
			warnings.push(`transfer ${nodes[from]!.name} → ${nodes[to]!.name}: transfers must be between units; skipped`);
			continue;
		}
		// The API refuses one on save (modelRules.ts); a direct input's moved nothing yet drew a share of the dam from
		// the source's other rules (engine ≥ 1.69.0: skipped, as a river off-take to itself is).
		if (from === to) {
			warnings.push(`transfer ${nodes[from]!.name} → ${nodes[to]!.name}: a transfer can't run from a unit to itself; skipped`);
			continue;
		}
		if (tr.monthlyRateM3s != null && !validMonthlyRates(tr.monthlyRateM3s))
			warnings.push(`transfer ${nodes[from]!.name} → ${to === EXTERNAL_TO ? 'outside the catchment' : nodes[to]!.name}: its monthly rates aren't twelve numbers ≥ 0 (m³/s, Oct–Sep); its max rate in its months is used`);
		// b023 "Transfer capacity max" = max rate m³/s × 86400 (the workbook rounds it), or the month's own
		// rate (engine ≥ 1.14.0, ./network/transferRates.ts); an explicit daily cap can only lower it.
		transfers.push({
			...(canMove(tr) ? { seriesKey: transferRuleKey(tr.id) } : {}),
			from,
			to,
			activeMonth: transferActiveMonths(tr),
			// The source keeps the rule's minimum or its dam's minimum operating level, whichever is higher (audit Q5).
			reserveM3: nodes[from]!.damCapacityM3 * Math.max(tr.minStoragePct, nodes[from]!.damMinPct),
			maxDailyM3: transferDailyLimit(tr),
			// Lower moves first; a rule without one (an older model) runs in list order, as before (Q18).
			priority: Number.isFinite(tr.priority) ? tr.priority : 0
		});
	}

	// Dam evaporation and rain on the dams (audit N2): open-water evaporation
	// depth = lake factor × A-pan for the month ÷ days in the month; rain on the
	// surface is the day's rain before any threshold (missing = 0).
	const monthDays = daysPerMonth(settings.februaryDays);
	const lakeEvapMmDay = new Float64Array(days);
	// Monthly lake factors (WP-3.5), when set, replace the one factor month by month.
	const lakeK = settings.lakeEvapFactorMonthly;
	// A day the daily A-pan series covers (engine ≥ 0.38.0, issue #45) takes that day's A-pan instead of the month's mean.
	const apanDay = apanDailyMm(aligned('evap_apan_mm'));
	// Whether any day of the run has an A-pan above 0 (the daily series' day, else the month's mean).
	let anyApan = false;
	for (let t = 0; t < days; t++) {
		const m = waterYearIndex(month[t]!);
		const a = apanDay ? apanDay[t]! : NaN;
		lakeEvapMmDay[t] = a === a ? (lakeK ? lakeK[m]! : settings.lakeEvapFactor) * a : ((lakeK ? lakeK[m]! : settings.lakeEvapFactor) * settings.apanMm[m]!) / monthDays[m]!;
		if ((a === a ? a : settings.apanMm[m]!) > 0) anyApan = true;
	}
	// A-pan per hydro unit (engine ≥ 1.117.0, §2.3b): a dam on a unit the grid covers loses its unit's row; every other
	// dam the catchment row above (settings.apanMm, the covered units' rows area-weighted). No daily series under it.
	const lakeEvapOf = (n: NetworkNode): Float64Array | undefined => {
		const own = settings.apanUnits?.units[n.id];
		if (!own || !(n.kind === 'farm' && n.damCapacityM3 > 0)) return undefined;
		const out = new Float64Array(days);
		for (let t = 0; t < days; t++) {
			const m = waterYearIndex(month[t]!);
			out[t] = ((lakeK ? lakeK[m]! : settings.lakeEvapFactor) * own[m]!) / monthDays[m]!;
		}
		return out;
	};
	// No A-pan on any day (a new project's default row; an ET0 grid fills GR4J's PE only, docs/maps.md): open water
	// loses nothing, which the crop warning below doesn't cover (engine ≥ 1.67.0, persona-hydrologist round 4). Only
	// the dams: a river abstraction's pool is storage only from engine 1.86.0 (issue #523 B2), with no evaporation.
	if (!anyApan && days > 0) {
		if (nodes.some((n) => n.kind === 'farm' && n.damCapacityM3 > 0))
			warnings.push('A-pan evaporation is 0 on every day, so the dams lose nothing to evaporation. Set the monthly A-pan (Model settings → Demand) or load a daily A-pan series; an ET₀ row from the map feeds the runoff model only');
	}
	const rain = runRain(aligned, hasRainInput(input.series, settings.rainSource, settings.rainStations), days);
	const damRainMm = rain ? Float64Array.from(rain, (v) => (v !== null && v > 0 ? v : 0)) : undefined;
	// A dam with a survey curve (WP-3.5) takes its area from it; one the run can't use says why and runs on the power law.
	for (const n of nodes) {
		if (n.kind !== 'farm' || !(n.damCapacityM3 > 0)) continue;
		const bad = damCurveProblem(n.damCurve);
		if (bad) warnings.push(`unit "${n.name}": dam survey curve not used (${bad}); using the power-law area`);
		const top = resolveDamCurve(n)?.volume.at(-1);
		if (top !== undefined && Math.abs(top - n.damCapacityM3) > DAM_CURVE_CAPACITY_TOLERANCE * n.damCapacityM3)
			warnings.push(
				`unit "${n.name}": the dam survey curve tops out at ${Math.round(top)} m³ but the capacity is ${Math.round(n.damCapacityM3)} m³ (more than 1 % apart); ` +
					`above the top row the area stays at its last value. Check the capacity against the survey`
			);
	}
	const estimated = nodes.filter((n) => n.kind === 'farm' && n.damCapacityM3 > 0 && (n.damAreaFullM2 === null || n.damAreaFullM2 === undefined) && !resolveDamCurve(n));
	if (estimated.length) {
		warnings.push(
			`${estimated.length} dam${estimated.length === 1 ? ' has' : 's have'} no full-supply area, so dam evaporation uses an estimate: ` +
				`${ESTIMATED_DAM_AREA_LABEL} m², a regional relation that can be far out for any one dam. Enter the area for (${estimated.map((n) => n.name).join('; ')})`
		);
	}

	// Registered volumes (engine ≥ 1.18.0, ./allocations/mode.ts): matched here, a water user's demand
	// scaled to its volume before its claim is passed down, and the rest of the mode put into the plan below.
	const allocationMode = resolveAllocationMode(settings.allocationMode, []);
	const allocation = matchAllocations(model.allocations, allocationMode, nodes, warnings);
	if (historyDays < days) allocation.historyDays = historyDays;
	// A full allocation is scaled to the volume over the days the unit abstracts on.
	if (abstractFrom.some((s) => s > 0)) allocation.abstractFrom = new Map(abstractFrom.flatMap((s, i) => (s > 0 ? [[i, s] as [number, number]] : [])));
	// A resumed full allocation keeps the capture run's factor for the water year in progress (engine ≥ 1.18.0).
	if (warm.allocationFactor?.some((f) => f !== undefined)) allocation.pinned = new Map(warm.allocationFactor.flatMap((f, i) => (f === undefined ? [] : [[i, f] as [number, number]])));
	// A capture run also fits the year in progress on its days before the snapshot's (engine ≥ 1.69.0): an outlook's members keep that.
	if (warm.captureAt !== undefined) allocation.asOf = warm.captureAt;
	if (allocationMode !== 'none' && allocation.byNode.size && start === undefined) throw new Error('buildNetworkPlan: settings.allocationMode needs the run start');
	// Bed losses in the reach below each node (engine ≥ 1.75.0, ./network/reachLoss.ts): before the users, whose
	// claims are grossed up for the reaches they cross.
	const reaches = nodes.map((n) => reachLossOf(n, warnings).reachLoss);
	if (reaches.some((p) => p))
		warnings.push(
			ewrSource
				? `bed losses are on: a Reserve rule table${ewrSource.method === 'percentile' ? ' and the daily EWR’s percentile tables read' : ' reads'} the natural flow net of them, but the daily EWR at the outlet is split between the units and passed down whole, so it asks the units for the losses above the outlet too`
				: 'bed losses are on: a Reserve rule table reads its site’s natural flow net of them, but the pragmatic EWR is a fixed flow at the outlet, split between the units and passed down whole, so set it knowing the losses above the outlet'
		);
	// The Priority users' fixed restriction % (engine 1.86.0, issue #523 B3, ./network/restriction.ts): the curtailment
	// table reads it always, the drought restriction rule when there is one.
	const userCuts = nodes.map((n) => userRestrictionShare(n, warnings));
	const users = otherUsers(
		nodes,
		days,
		month,
		warnings,
		factorFrom,
		(i, d) => {
			d.fill(0, 0, abstractFrom[i]!);
			scaleDemandToAllocation(allocation, i, d, start!, days, nodes[i]!.name, warnings);
		},
		datedOf
	);
	const cutOf = settings.droughtRestriction != null ? (i: number) => userCuts[i]! : undefined;
	const reset = start === undefined ? null : storageResetOf(settings.damStorageReset, nodes, start, days, warnings);
	// The drought restriction rule (engine ≥ 1.54.0, ./network/restriction.ts): its review and lift days need the run start.
	const restrictionRule = resolveDroughtRestriction(settings.droughtRestriction, warnings);
	if (restrictionRule && start === undefined) throw new Error('buildNetworkPlan: settings.droughtRestriction needs the run start');
	const restriction = restrictionRule
		? planRestriction(
				restrictionRule,
				nodes.map((n, i) => ({ id: n.id, name: n.name, kind: n.kind, damCapacityM3: n.kind === 'farm' ? n.damCapacityM3 : 0, ewrSite: n.ewrSite, ...(userCuts[i]! > 0 ? { userCut: userCuts[i]! } : {}) })),
				start!,
				days,
				warnings,
				topo.outflow
			)
		: null;
	// First filling (engine ≥ 1.70.0, §2.7i): a dam that comes into service after the first day of the record (a
	// resumed run's capture run's) starts filling; a resumed run takes the snapshot's state instead.
	if (restriction) {
		const filling = Uint8Array.from(nodes, (n) => (entersServiceAfter(n, warm.runStart ?? start!) ? 1 : 0));
		if (filling.some((x) => x)) restriction.filling = filling;
	}
	const cover = resolveLandCover(model, warnings);
	const bores = boreholesByNode(model, warnings);
	// Demand objects (engine ≥ 1.7.0, docs/model.md §2.7f), on units only.
	const objectsBy = demandObjectsByNode(model, warnings);
	const wyOfDay = objectsBy.size ? waterYearMonths(month, days) : null;
	/**
	 * `factors` false: the objects before any demand factor (a full allocation's fit, engine ≥ 1.70.0); `scale`: a
	 * full allocation's factor per day, applied before the demand factor and the floor (planObjects).
	 */
	const objectsOf = (n: NetworkNode, opts: { factors?: boolean; scale?: Float64Array } = {}): PlanObjects | undefined => {
		const list = objectsBy.get(n.id);
		// The node's demand factor scales them as it scales the crop requirement (buildDemand warns about a bad one),
		// × their category's own (engine ≥ 1.45.0, demand.scale with a part), through planObjects' basic-needs floor.
		// Warned about once, on the plan's own call.
		const w = opts.factors === false || opts.scale ? [] : warnings;
		const po = list && wyOfDay ? planObjects(list, days, wyOfDay, opts.factors === false ? null : (o) => unitPartFactor(n, o.category, []), factorFrom, w, start, opts.scale, opts.factors === false ? undefined : (o) => datedOf(n, o.category, [])) : undefined;
		// None before the unit's abstraction date.
		const s = abstractFrom[indexById.get(n.id)!]!;
		if (po && s > 0) {
			for (const d of po.demand) d.fill(0, 0, s);
			po.total.fill(0, 0, s);
		}
		return po;
	};

	// River off-takes (engine ≥ 1.14.0, ./network/offtake.ts): each destination after its source.
	const offtakes = planOfftakes(model.transfers, nodes, warnings, (tr) => (canMove(tr) ? transferRuleKey(tr.id) : undefined));
	// The crop supply tables (engine ≥ 1.73.0, ./network/cropSupply.ts): each unit's shares, and the other unit's dam each
	// draws a share on, which is simulated before it, as an off-take's source is.
	const tables = nodes.map((n) => cropSharesOf(n, warnings));
	const remotes = planRemoteSupply(
		nodes,
		tables.map((x) => x.shares),
		offtakes,
		warnings
	);
	const remoteLinks = remotes.flatMap((x, i) => (x ? [{ from: x.from, to: i }] : []));
	const unitRunoffOf = new Map((warm.unitRunoff ?? []).map((u) => [u.nodeId, u.runoffM3Day]));
	const lakeOwn = nodes.map(lakeEvapOf);

	const plan: NetworkPlan = {
		days,
		...(historyDays < days ? { historyDays } : {}),
		order: offtakeOrder(topo.order, topo.upstream, remoteLinks.length ? [...offtakes, ...remoteLinks] : offtakes),
		...(offtakes.length ? { offtakes } : {}),
		lakeEvapMmDay,
		...(damRainMm ? { damRainMm } : {}),
		// Sum each node's upstream in node-id order, not display order, so the
		// float result can't depend on how the nodes are listed (review F8).
		upstream: topo.upstream.map((ups) => Int32Array.from(ups).sort((a, b) => cmpStr(nodes[a]!.id, nodes[b]!.id))),
		transfers,
		month,
		naturalFlow: natural,
		ewr,
		...(reset ? { storageResetDay: reset.day } : {}),
		...(restriction ? { restriction } : {}),
		nodes: nodes.map((n, i) => {
			// The workbook rounds capacity and initial storage to whole m³ (a 0.4 m³ dam became 0); the engine doesn't.
			const cap = n.kind === 'user' ? 0 : n.damCapacityM3;
			const u = users.get(i);
			const scale = start === undefined ? undefined : capacityScaleOf(n, start, days, warnings, warm.runStart ?? start);
			const local = unitRunoffOf.get(n.id) ?? (unitRunoffOf.size && n.kind === 'farm' ? new Float64Array(days) : undefined);
			return {
				kind: n.kind,
				// Its natural MAR share (engine ≥ 1.105.0, §2.5), set below by planUnitShares once the plan is built.
				share: 0,
				...(local ? { localRunoff: local } : {}),
				...(lakeOwn[i] ? { lakeEvapMmDay: lakeOwn[i] } : {}),
				pctUpstreamToDam: n.pctUpstreamToDam,
				pctRunoffToDam: n.pctRunoffToDam,
				divertCapacityM3Day: n.divertCapacityM3Day,
				damCapacityM3: cap,
				initialStorageM3: n.damInitialPct * cap * (scale && days ? scale[0]! : 1),
				...(scale ? { capacityScale: scale } : {}),
				deadStorageM3: n.kind === 'farm' ? n.damMinPct * cap : 0,
				...irrigation(n, warnings, demand[i]!.efficiency),
				...damLosses(n, warnings),
				...damStorage(n, warnings),
				demand: u?.demand ?? demand[i]!.net,
				grossDemand: demand[i]!.gross,
				rainOffset: demand[i]!.rainOffset,
				soilWater: demand[i]!.soilWater,
				// Whether a Priority user claims is seniorClaims', set below with the claims.
				...(u ? { userReturn: u.returnPct, senior: u.senior, seniorClaimed: false, ...(u.pump !== undefined ? { userPumpM3Day: u.pump } : {}) } : {}),
				...boreholeOf(n, bores.get(n.id) ?? [], warnings),
				...supplyOf(n, warnings, start === undefined ? undefined : { start, end: start + days - 1 }),
				...operatingOf(n, warnings),
				...(objectsBy.has(n.id) ? { objects: objectsOf(n)! } : {}),
				...riverSourcesOf(n, objectsBy.get(n.id), warnings, tables[i]),
				...(tables[i]!.shares ? { cropDamShare: tables[i]!.shares!.dam } : {}),
				...(remotes[i] ? { remote: remotes[i] } : {}),
				...(cover[i] ? { landCover: { mar: cover[i]!.mar, lowFlow: cover[i]!.lowFlow } } : {}),
				...(reaches[i] ? { reachLoss: reaches[i] } : {}),
				...baseflowOf(n, warnings),
				...(reset?.byNode.has(i) ? { storageResetM3: reset.byNode.get(i)! } : {})
			};
		})
	};
	// A full allocation fits its factor on the demand before the demand factors (engine ≥ 1.70.0, §2.12a): only a unit
	// with a factor needs the hooks, so one without runs as before, to the bit.
	const factored = (n: NetworkNode) => factorFrom < days && (n.demandFactor != null || n.partDemandFactor != null || hasDatedDemandFactor(n));
	planAllocations(allocation, nodes, plan.nodes, start ?? 0, days, warnings, {
		baseDemand: (i) => {
			const n = nodes[i]!;
			if (!factored(n)) return undefined;
			const p = plan.nodes[i]!;
			const F = demand[i]!.netBase ?? demand[i]!.net;
			const po = objectsBy.has(n.id) ? objectsOf(n, { factors: false }) : undefined;
			return Float64Array.from(F, (v, t) => v / p.irrigationEfficiency + (po ? po.total[t]! : 0));
		},
		scaledObjects: (i, k) => (factored(nodes[i]!) && objectsBy.has(nodes[i]!.id) ? objectsOf(nodes[i]!, { scale: k }) : undefined)
	});
	// Each unit's one share (engine ≥ 1.105.0, ./network/ewrSplit.ts, §2.5 and §2.5b): its natural MAR share, from its
	// own runoff (Per unit, the only method since 1.109.0), set on the plan's farms. It splits the EWR and the land-cover
	// threshold (both read at simulation time) and the senior users' claims, made from it here.
	const ewrSplit = planUnitShares(plan, nodes, unitRunoffOf, start, historyDays, warm.ewrSplit);
	// The daily outlet EWR reads the natural flow at the outlet, which crosses the units by their shares when a reach
	// loses (naturalAtOutlet): filled once the shares are set.
	let outletEwr: OutletEwrPlan | undefined;
	if (ewrSource) {
		for (const note of ewrDailySourceNotes(ewrSource)) warnings.push(`daily EWR at the outlet: ${note}`);
		// The area the natural flow was made on (the land units' areas; the calibration override only with no land unit,
		// engine ≥ 1.109.0), so the tables and the flow they're read against are on one area.
		const areaKm2 = resolveCatchmentAreaKm2(settings.calibration, { ...input, model });
		outletEwr = { source: ewrSource, info: fillPlanOutletEwr(plan, topo.outflow, natural, ewrSource, areaKm2, historyDays, days, warm.outletEwr) };
	}
	const claimsOn = (w: string[] | null) => {
		const share = plan.nodes.map((n) => n.share);
		applySeniorClaims(plan.nodes, seniorClaims(nodes, topo, share, reaches, days, month, users, w, cutOf), !!restriction?.userCut);
	};
	claimsOn(warnings);
	// A calibration candidate's shares move with its parameters: the shares, then the claims made from them.
	const refill = ewrSplit.refill;
	if (refill)
		ewrSplit.refillShares = () => {
			fillPlanShares(plan.nodes, refill);
			if (users.size) claimsOn(null);
		};
	const ewrPart = outletEwr ? { outletEwr, ewrSplit } : { ewrSplit };
	if (warm.captureAt === undefined) return { plan, topo, allocation, ...ewrPart };
	return { plan, topo, allocation, soilStoreAtM3: Float64Array.from(demand, (d) => d.storeAtM3 ?? 0), ...ewrPart };
}

/**
 * A plan's unit shares (engine ≥ 1.105.0, ./network/ewrSplit.ts): what the run reports, and the farms and period a
 * calibration refills each candidate's shares from (`refill`, absent when the shares are pinned or fixed: the area
 * shares or no land unit), with `refillShares`, which refills them and the senior claims made from them.
 */
export interface PlannedEwrSplit {
	info: EwrSplitInfo;
	refill?: EwrSplitPlan;
	/** Refill the plan's shares from `refill`'s runoff buffers, and the senior users' claims from them (buildNetworkPlan). */
	refillShares?: () => void;
	/** The shares applied, by node id (absent with no land unit). */
	shares?: Map<string, number>;
	/** What a snapshot of this run pins: its period, shares and record. */
	pin?: PinnedEwrSplit;
}

/**
 * Set the plan's farms' shares (§2.5, §2.5b): a resumed run's pinned shares; else each land unit's natural MAR over
 * the complete water years of the historical days, from its own runoff (Per unit's local runoff); the area shares with no runoff over the period, with natural flow supplied without the units' runoff
 * (runModelWith), or on a resumed run whose snapshot pinned none; every share 0 without a land unit.
 */
function planUnitShares(
	plan: NetworkPlan,
	nodes: readonly NetworkNode[],
	runoffOf: ReadonlyMap<string, Float64Array>,
	start: number | undefined,
	historyDays: number,
	pinned: PinnedEwrSplit | null | undefined
): PlannedEwrSplit {
	const days = ewrSplitDays(start, historyDays);
	const period = ewrSplitPeriod(start, days);
	const farms = nodes.flatMap((n, i) => (n.kind === 'farm' ? [{ index: i, nodeId: n.id, areaKm2: n.areaKm2 }] : []));
	const byArea = areaShares(farms);
	const setAll = (shares: ReadonlyMap<string, number>) => {
		for (const f of farms) plan.nodes[f.index]!.share = shares.get(f.nodeId) ?? 0;
	};
	// No land unit (no farm, or none with an area): nothing to split by, every share 0 (the run's note says so).
	const none = (): PlannedEwrSplit => {
		const info: EwrSplitInfo = { applied: 'area', why: 'noLandUnit', period };
		return { info, pin: { period, shares: [], info } };
	};
	const fixed = (why: 'noUnitRunoff' | 'resumed'): PlannedEwrSplit => {
		if (!byArea) return none();
		setAll(byArea);
		const info: EwrSplitInfo = { applied: 'area', why, period };
		return { info, shares: byArea, pin: { period, shares: [...byArea].map(([nodeId, share]) => ({ nodeId, share })), info } };
	};
	// Resumed from a snapshot that pinned none (not one of this engine's: its snapshots always pin the shares).
	if (pinned === null) return fixed('resumed');
	if (pinned) {
		const byId = new Map(pinned.shares.map((x) => [x.nodeId, x.share]));
		// The snapshot's fingerprint refuses another model, so every farm is in the pinned shares; one that isn't gets 0.
		// No land unit in the capture run either: every share 0, as it had.
		setAll(byId);
		const info: EwrSplitInfo = pinned.info ? { ...structuredClone(pinned.info), pinned: true } : { applied: pinned.shares.length ? 'naturalMar' : 'area', period: pinned.period, pinned: true };
		return { info, ...(pinned.shares.length ? { shares: byId } : {}), pin: pinned };
	}
	// Natural flow supplied without the units' runoff (runModelWith: the workbook regression and the hand networks
	// that feed their own natural flow) has no natural MAR to split by: the area shares, b023's own default method.
	if (!runoffOf.size) return fixed('noUnitRunoff');
	const refill: EwrSplitPlan = { days, farms: farms.map((f) => ({ ...f, runoff: runoffOf.get(f.nodeId) ?? plan.nodes[f.index]!.localRunoff })) };
	const filled = fillPlanShares(plan.nodes, refill);
	if (!filled) return none();
	const info: EwrSplitInfo = {
		applied: filled.applied,
		...(filled.applied === 'area' ? { why: 'noRunoff' as const } : {}),
		period,
		runoffFrom: 'unitRain'
	};
	const pin: PinnedEwrSplit = { period, shares: [...filled.shares].map(([nodeId, share]) => ({ nodeId, share })), info };
	return { info, refill, pin, shares: filled.shares };
}

/**
 * The EWR split a run of `input` makes (its snapshot pin: period, shares and record), without running the network
 * (engine ≥ 1.105.0): the natural flow and the plan only. A seasonal outlook's re-run member takes it
 * (ModelInput.ewrSplitPinned), so it splits its EWR as the base run did and as a member from the snapshot does.
 */
export function ewrSplitPinOf(input: ModelInput): PinnedEwrSplit | null {
	const run = prepareRun(input);
	const { settings, days, startDate, aligned, month, start } = run;
	const { historyDays } = forecastTail(run);
	const read = run.series !== input.series ? { ...input, series: run.series } : input;
	const nf = naturalFlowFor(settings.runoffModel)(read, { settings, startDate, days, aligned, historyDays, chirpsCorrection: run.chirpsCorrection, stations: run.stations?.context ?? null });
	const natural = Float64Array.from(nf.naturalFlowM3Day, (v) => (Number.isFinite(v) ? v : 0));
	const warm = nf.unitRunoff ? { unitRunoff: nf.unitRunoff } : {};
	return buildNetworkPlan(read, settings, days, month, aligned, natural, [], start, warm, historyDays).ewrSplit.pin ?? null;
}

/** The daily outlet EWR's source when it isn't the pragmatic EWR (engine ≥ 1.77.0), and what the plan's `ewr` was filled from. */
export interface OutletEwrPlan {
	source: EwrDailySource;
	info: OutletEwrInfo;
}

/**
 * Fill plan.ewr[0 … n − 1] from a DRM table source (engine ≥ 1.77.0,
 * ./reserve/dailySource.ts, docs/model.md §2.9f) on the natural flow at the
 * outlet: the catchment's natural flow, or with bed losses on the units'
 * shares of it routed to the outlet net of the natural losses (as a Reserve
 * rule table at the outlet and WR2012 read it). The scale factor is worked
 * out from this run's historical days, or taken whole from `pinned` (a
 * resumed run's snapshot). Calibration calls it again for each candidate's
 * natural flow.
 */
export function fillPlanOutletEwr(
	plan: Pick<NetworkPlan, 'nodes' | 'order' | 'upstream' | 'month' | 'ewr'>,
	outflow: number,
	natural: Float64Array,
	source: EwrDailySource,
	areaKm2: number,
	historyDays: number,
	n: number,
	pinned?: OutletEwrInfo
): OutletEwrInfo {
	const at = naturalAtOutlet(plan, outflow, natural) ?? natural;
	// A pinned factor keeps its scale; the Reserve table read is this run's own (issue #552).
	const info: OutletEwrInfo = pinned ? withReserveTable({ ...pinned, pinned: true }, source) : ewrDailyScale(source, at, historyDays, areaKm2);
	fillOutletEwr(source, info.scale, plan.month, at, plan.ewr, 0, n);
	return info;
}

/**
 * The demand cut over the days a restriction level was in force, the count of
 * those days, and the days at each level, for one unit or user. Its own
 * function, the series as parameters: restrictionSummary's per-unit callbacks
 * build their rows from what it returns. With the day loop and the row's
 * object literal together in a per-unit callback, V8's Maglev OSR code has
 * given a row another row's float figures (issue #973, engine-audit.md V2);
 * this is unitEwr.ts's unitEwrOver again. Don't fold it back into the
 * callbacks. The sums add in the same order as before, so the figures are
 * the same to the bit.
 */
function restrictedCutOver(level: ArrayLike<number>, demand: ArrayLike<number>, restricted: ArrayLike<number>, days: number, levels: number) {
	let cut = 0;
	let k = 0;
	const byLevel = new Array<number>(levels).fill(0);
	for (let t = 0; t < days; t++) {
		byLevel[level[t]!]!++;
		if (level[t] === 0) continue;
		cut += demand[t]! - restricted[t]!;
		k++;
	}
	return { cut, k, byLevel };
}

/**
 * RunSummary.droughtRestriction (engine ≥ 1.54.0, docs/model.md §2.7i): the
 * days at each level per water year and over the run, the days the level was
 * decided, and per unit (node-id order) its mean demand before and after the
 * cut and its mean supply.
 */
function restrictionSummary(
	rule: DroughtRestrictionRule,
	plan: NetworkPlan,
	sim: ReturnType<typeof simulateNetwork>,
	nodes: readonly NetworkNode[],
	start: number,
	days: number,
	resumed: boolean
): DroughtRestrictionSummary {
	const lv = sim.restrictionLevel!;
	const n = rule.levels.length + 1;
	const byYear = new Map<number, { waterYear: number; days: number; daysByLevel: number[] }>();
	const total = new Array<number>(n).fill(0);
	for (let t = 0; t < days; t++) {
		const wy = waterYearOf(start + t);
		let y = byYear.get(wy);
		if (!y) byYear.set(wy, (y = { waterYear: wy, days: 0, daysByLevel: new Array<number>(n).fill(0) }));
		y.days++;
		y.daysByLevel[lv[t]!]!++;
		total[lv[t]!]!++;
	}
	const rp = plan.restriction!;
	let reviews = 0;
	for (let t = 0; t < days; t++) if (rp.event[t] === 1 || (t === 0 && rp.event[0] === 0 && rp.initialLevels === undefined && rp.startDecides)) reviews++;
	const ewrReviews = sim.restrictionEwrFailed ? sim.restrictionEwrFailed.reduce((a, v) => a + v, 0) : undefined;
	const mean = (a: ArrayLike<number>) => {
		let s = 0;
		for (let t = 0; t < a.length; t++) s += a[t]!;
		return a.length ? s / a.length : 0;
	};
	const units = nodes
		.map((node, i) => ({ node, r: sim.nodes[i]!, ul: sim.restrictionUnitLevel?.[i] ?? lv }))
		.filter((x) => x.r.restrictedDemand && x.node.kind === 'farm')
		.sort((a, b) => cmpStr(a.node.id, b.node.id))
		.map(({ node, r, ul }) => {
			// The cut on the days a level was in force only: the run means dilute it with every unrestricted day.
			const { cut, k, byLevel } = restrictedCutOver(ul, r.demand, r.restrictedDemand!, days, n);
			return {
				nodeId: node.id,
				name: node.name,
				avgDemandM3Day: mean(r.demand),
				avgRestrictedDemandM3Day: mean(r.restrictedDemand!),
				avgSuppliedM3Day: mean(r.supplied),
				avgCutOnRestrictedDaysM3Day: k ? cut / k : null,
				daysByLevel: byLevel
			};
		});
	// The Priority users with a fixed restriction % (engine 1.86.0, issue #523 B3): at the users' level each day.
	const ulv = sim.restrictionUserLevel;
	const users = ulv
		? nodes
				.map((node, i) => ({ node, r: sim.nodes[i]!, c: rp.userCut?.[i] ?? 0 }))
				.filter((x) => x.c > 0 && x.r.restrictedDemand)
				.sort((a, b) => cmpStr(a.node.id, b.node.id))
				.map(({ node, r, c }) => {
					const { cut, k, byLevel } = restrictedCutOver(ulv, r.demand, r.restrictedDemand!, days, n);
					return {
						nodeId: node.id,
						name: node.name,
						restrictionPct: c,
						avgDemandM3Day: mean(r.demand),
						avgRestrictedDemandM3Day: mean(r.restrictedDemand!),
						avgSuppliedM3Day: mean(r.supplied),
						avgCutOnRestrictedDaysM3Day: k ? cut / k : null,
						daysByLevel: byLevel
					};
				})
		: [];
	// First filling (engine ≥ 1.70.0, §2.7i): each dam filling at the start, and the day it joined.
	const joined = sim.restrictionJoined;
	const filling = joined
		? nodes
				.flatMap((node, i) => (joined[i]! >= -1 ? [{ node, at: joined[i]! }] : []))
				.sort((a, b) => cmpStr(a.node.id, b.node.id))
				.map(({ node, at }) => ({ nodeId: node.id, inServiceFrom: node.damInServiceFrom!, joinedOn: at >= 0 ? fromEpochDay(start + at) : null }))
		: [];
	// A resumed run (engine ≥ 1.54.0): the state its first day starts from, for the self-check.
	const startState = resumed
		? {
				start: {
					// A Priority user with a fixed restriction % holds a level too (engine 1.86.0).
					levelsBefore: rp.initialLevels ? Object.fromEntries(nodes.flatMap((node, i) => (rp.inScope[i] || (rp.userCut?.[i] ?? 0) > 0 ? [[node.id, rp.initialLevels![i]!]] : []))) : null,
					ewrFailedBefore: rp.initialEwrFailed === true,
					...(rp.filling ? { fillingBefore: nodes.flatMap((node, i) => (rp.filling![i] ? [node.id] : [])).sort(cmpStr) } : {}),
					damStorageBeforeM3: Object.fromEntries(nodes.flatMap((node, i) => (node.kind === 'farm' && plan.nodes[i]!.damCapacityM3 > 0 ? [[node.id, plan.nodes[i]!.initialStorageM3]] : [])))
				}
			}
		: {};
	return {
		rule,
		years: [...byYear.values()].sort((a, b) => a.waterYear - b.waterYear),
		daysByLevel: total,
		reviews,
		...(ewrReviews !== undefined ? { ewrReviews } : {}),
		units,
		...(users.length ? { users } : {}),
		...startState,
		...(filling.length ? { filling } : {})
	};
}

/**
 * settings.damStorageReset (engine ≥ 0.46.0, issue #53 R6, docs/model.md
 * §2.15a) resolved against the run: its day and, per farm dam listed, the
 * storage it starts that day with (clamped to 0 … capacity). A date outside
 * the run, a node that isn't a farm with a dam and a value that isn't a
 * number are left out with a warning; null when nothing is left.
 */
function storageResetOf(
	reset: ProjectSettings['damStorageReset'],
	nodes: ModelInput['model']['nodes'],
	start: number,
	days: number,
	warnings: string[]
): { day: number; byNode: Map<number, number> } | null {
	if (!reset) return null;
	const day = toEpochDay(reset.date) - start;
	if (day < 0 || day >= days) {
		warnings.push(`damStorageReset: ${dayText(reset.date)} is outside the run; ignored`);
		return null;
	}
	const byNode = new Map<number, number>();
	for (const [id, v] of Object.entries(reset.storageM3)) {
		const i = nodes.findIndex((n) => n.id === id);
		const n = nodes[i];
		if (!n || n.kind !== 'farm' || !(n.damCapacityM3 > 0)) {
			warnings.push(`damStorageReset: "${id}" is not a unit with a dam; ignored`);
			continue;
		}
		if (typeof v !== 'number' || !Number.isFinite(v)) {
			warnings.push(`damStorageReset: unit "${n.name}" storage ${String(v)} is not a number; ignored`);
			continue;
		}
		// Against the capacity on the reset day (engine ≥ 1.30.0: it can change over the run).
		const cap = damCapacityOn(n, start + day);
		if (v < 0 || v > cap) warnings.push(`damStorageReset: unit "${n.name}" storage ${v} m³ is outside 0 … its capacity ${cap} m³ that day; clamped`);
		byNode.set(i, Math.min(Math.max(v, 0), cap));
	}
	return byNode.size ? { day, byNode } : null;
}

// ---------------------------------------------------------------------------

/** One cover class's reduction volume on one farm over the run: landCoverSummary's day loop, in its own function (the day-loop rule, engine-audit.md § Day loops and kept objects). */
function coverVolumeOver(runoff: ArrayLike<number>, reduction: ArrayLike<number>, q: number, lowFlow: number, mar: number, days: number): number {
	let vol = 0;
	for (let t = 0; t < days; t++) {
		const i0 = runoff[t]! + reduction[t]!;
		const low = Math.min(i0, Math.max(q, 0));
		vol += lowFlow * low + mar * (i0 - low);
	}
	return vol;
}

/** The natural flow and the land cover's reduction summed over the run, for landCoverSummary (the same rule). */
function naturalAndReductionOver(natural: ArrayLike<number>, total: ArrayLike<number>, days: number) {
	let sumNat = 0;
	let sumRed = 0;
	for (let t = 0; t < days; t++) {
		sumNat += natural[t]!;
		sumRed += total[t]!;
	}
	return { sumNat, sumRed };
}

/**
 * The land-cover summary (WP-1.35): the low-flow threshold, the mean and
 * relative reduction, and per class its condensed area, mean reduction and
 * mm per year over that area. The reduction is linear in the class weights,
 * so each class's part is its own lowFlow × MIN(I0, q) + mar × (I0 − that),
 * with I0 = the farm's runoff + its reduction (the natural runoff).
 */
function landCoverSummary(input: ModelInput, natural: Float64Array, total: Float64Array, plan: NetworkPlan, sim: ReturnType<typeof simulateNetwork>, days: number, historyDays: number): LandCoverSummary {
	const cover = resolveLandCover(upgradeLegacyModel(input.model), []);
	// The threshold the network used: pinned from a snapshot on a resumed run, else over the historical days.
	const qLow = plan.lowFlowThresholdM3Day ?? lowFlowThreshold(natural.subarray(0, historyDays));
	const byClass = new Map<LandCoverClass, { condensedKm2: number; volume: number }>();
	cover.forEach((u, i) => {
		if (!u) return;
		const r = sim.nodes[i]!;
		const q = qLow * plan.nodes[i]!.share;
		for (const [cls, w] of Object.entries(u.byClass) as [LandCoverClass, { mar: number; lowFlow: number }][]) {
			const vol = coverVolumeOver(r.runoff, r.landCoverReduction, q, w.lowFlow, w.mar, days);
			const c = byClass.get(cls) ?? { condensedKm2: 0, volume: 0 };
			c.condensedKm2 += u.condensedKm2[cls] ?? 0;
			c.volume += vol;
			byClass.set(cls, c);
		}
	});
	const { sumNat, sumRed } = naturalAndReductionOver(natural, total, days);
	return {
		lowFlowThresholdM3Day: qLow,
		reductionM3Day: days ? sumRed / days : 0,
		fractionOfNatural: sumNat > 0 ? sumRed / sumNat : null,
		// In LAND_COVER_CLASSES order, whatever order the patches and nodes are listed in.
		byClass: LAND_COVER_CLASSES.flatMap((k) => (byClass.has(k.id) ? [[k.id, byClass.get(k.id)!] as const] : [])).map(([coverClass, c]) => ({
			coverClass,
			condensedKm2: c.condensedKm2,
			reductionM3Day: days ? c.volume / days : 0,
			// m³ over km² → mm: ÷ (km² × 1000); per year: × 365.25 ÷ days.
			mmPerYear: c.condensedKm2 > 0 && days ? ((c.volume / (c.condensedKm2 * 1000)) * 365.25) / days : null
		}))
	};
}

const observedKindPresent = (series: ModelInput['series']) => !!(series.flow_observed_m3s || series.flow_logger_m3s);

/**
 * Run warnings for boreholes (WP-1.34): stream depletion still owed to the
 * river at the end of the run (it had no flow left at the node to give it,
 * engine ≥ 1.10.0), and, when the project has an
 * observed record, the double-counting caution: flows measured while these
 * boreholes pumped already carry their depletion, so a calibration that
 * leaves them out would fit natural flow too low and then take it off again.
 */
function boreholeWarnings(nodes: readonly NetworkNode[], plan: NetworkPlan, sim: ReturnType<typeof simulateNetwork>, observed: boolean, warnings: string[]) {
	let owed = 0;
	let depleting = 0;
	const names: string[] = [];
	plan.nodes.forEach((p, i) => {
		if (!p.borehole) return;
		const u = plan.days > 0 ? sim.nodes[i]!.depletionDeficit[plan.days - 1]! : 0;
		if (u > 1e-9) {
			owed += u;
			names.push(`${nodes[i]!.name} ${u.toFixed(0)} m³`);
		}
		if (p.borehole.units.some((u) => u.depletionFrac > 0)) depleting++;
	});
	if (owed > 1e-9) {
		warnings.push(
			`stream depletion of ${owed.toFixed(0)} m³ is still owed to the river at the end of the run: it fell due while the river had no flow left there, and is taken off the first flow that returns (${names.join('; ')})`
		);
	}
	// An annual cap that stopped a borehole (WP-3.9): the demand it would have met is left to the dam and river.
	const capped = [...new Set(plan.nodes.flatMap((p, i) => (p.borehole?.units.some((u) => Number.isFinite(u.annualCapM3)) ? capHits(p.borehole, sim.nodes[i]!.boreholePumped!, plan) : []).map((u) => `${nodes[i]!.name}: ${u}`)))];
	if (capped.length) warnings.push(`borehole annual cap reached in a water year, after which the borehole pumps nothing until 1 October (${capped.join('; ')})`);
	warnings.push(...ga538Warnings(nodes, plan));
	if (depleting && observed) {
		warnings.push(
			`${depleting} node${depleting === 1 ? ' has' : 's have'} boreholes that deplete the river: if the gauge or logger record was measured while they pumped, keep them in the model when calibrating, so the fitted natural flow isn't reduced twice`
		);
	}
}

/** The units of a node whose annual cap was reached in some water year, by name. */
function capHits(b: NonNullable<NetworkPlan['nodes'][number]['borehole']>, pumped: Float64Array[], plan: NetworkPlan): string[] {
	const hit: string[] = [];
	b.units.forEach((u, k) => {
		if (!Number.isFinite(u.annualCapM3)) return;
		let used = 0;
		for (let t = 0; t < plan.days; t++) {
			if (t > 0 && plan.month[t] === 10 && plan.month[t - 1] !== 10) used = 0;
			used += pumped[k]![t]!;
			if (u.annualCapM3 > 0 && used >= u.annualCapM3 * (1 - 1e-9)) {
				hit.push(u.name);
				return;
			}
		}
	});
	return hit;
}

/** k: the share of what a node is supplied that it consumes, 1 − β(1 − e) for a farm (audit N1), 1 − r for an other user (WP-1.33). */
/** A unit's consumptive use per day, c = G − T (engine ≥ 1.7.0, for a unit with demand objects). */
function consumptiveDaily(G: Float64Array, T: Float64Array): Float64Array {
	const c = new Float64Array(G.length);
	for (let t = 0; t < G.length; t++) c[t] = G[t]! - T[t]!;
	return c;
}

/**
 * Each of a unit's demand objects over the run (engine ≥ 1.7.0): whole-run
 * means of its demand, supply and return, and the days it got less than its
 * demand beyond float noise (1e-12 of it).
 */
function objectSummaries(po: PlanObjects, got: Float64Array[], all: readonly import('./project').DemandObject[], mean: (a: ArrayLike<number>) => number): DemandObjectSummary[] {
	const byId = new Map(all.map((o) => [o.id, o]));
	return po.ids.map((id, k) => {
		const o = byId.get(id)!;
		const d = po.demand[k]!;
		const g = got[k]!;
		let short = 0;
		for (let t = 0; t < d.length; t++) if (g[t]! < d[t]! * (1 - 1e-12)) short++;
		const s = po.schedule[k];
		let off = 0;
		if (s) for (let t = 0; t < s.length; t++) if (s[t] === 0) off++;
		const avgDemand = mean(d);
		const avgSupplied = mean(g);
		// The basic-needs floor (engine ≥ 1.44.0, docs/model.md §2.7f): days and volume below it, apart from the shortfall.
		const floor = po.floor[k];
		let basic = {};
		if (floor !== null && floor !== undefined) {
			const pop = basicNeedsPopulation(o)!;
			const lack = new Float64Array(d.length);
			let below = 0;
			for (let t = 0; t < d.length; t++) {
				const b = dayFloor(floor, d[t]!);
				if (g[t]! < b * (1 - 1e-12)) {
					below++;
					lack[t] = b - g[t]!;
				}
			}
			const loss = o.sizing === 'perUnit' && Number.isFinite(o.lossPct) && o.lossPct >= 0 && o.lossPct < 1 ? o.lossPct : 0;
			basic = {
				basicNeedsPopulation: pop,
				basicNeedsM3Day: floor,
				daysBelowBasicNeeds: below,
				avgBelowBasicNeedsM3Day: mean(lack),
				avgSuppliedLitresPerPersonDay: (avgSupplied * (1 - loss) * 1000) / pop
			};
		}
		return {
			id,
			name: o.name,
			category: o.category,
			...(o.source && (DEMAND_OBJECT_SOURCES as readonly string[]).includes(o.source) ? { source: o.source } : {}),
			priority: o.priority,
			// Its rank within its class as the run used it (engine ≥ 1.64.0), only when one is set on a 'first' or 'last' object.
			...(objectRank(o) > 0 && o.rank !== null && o.rank !== undefined ? { rank: objectRank(o) } : {}),
			destination: o.destination,
			avgDemandM3Day: avgDemand,
			avgSuppliedM3Day: avgSupplied,
			avgDeficitM3Day: avgDemand - avgSupplied,
			fractionSupplied: avgDemand > 0 ? avgSupplied / avgDemand : 1,
			avgReturnedM3Day: avgSupplied * po.returnShare[k]!,
			daysShort: short,
			...(s ? { daysOff: off } : {}),
			...basic
		};
	});
}

function consumptivePerSupplied(n: NetworkPlan['nodes'][number]): number {
	return n.kind === 'user' ? 1 - (n.userReturn ?? 0) : 1 - n.returnFlowFraction;
}

/**
 * Other water users (WP-1.33, docs/model.md §2.7c): each user node's daily
 * demand (its monthly m³/day, water-year months), return share and priority.
 * The priority users' claims on the farms above them are seniorClaims', made
 * once the farms' shares are known (they are the natural MAR shares from
 * engine 1.105.0, set after the plan is built, and a calibration refills them
 * for each candidate). Map keyed by node index.
 */
interface OtherUser {
	demand: Float64Array;
	returnPct: number;
	senior: boolean;
	/** Its river pump capacity, m³/day (engine ≥ 1.58.0); absent = no limit. */
	pump?: number;
}

/** A node's dated demand factors on one part of its demand, day by day (engine ≥ 1.82.0, ./demand.ts datedDemandFactorOf); null = none. */
type DatedFactorOf = (n: NetworkNode, part: DemandPart | undefined, warnings: string[]) => Float64Array | null;

function otherUsers(
	nodes: readonly NetworkNode[],
	days: number,
	month: Uint8Array,
	warnings: string[],
	factorFrom: number,
	/** allocationMode 'fullAllocation' (engine ≥ 1.18.0): scales user i's demand in place before its claim is passed down, and (engine ≥ 1.70.0) before its demand factor. */
	scale?: (i: number, demand: Float64Array) => void,
	datedOf?: DatedFactorOf
): Map<number, OtherUser> {
	const byNode = new Map<number, OtherUser>();
	// Users in node-id order: a farm below two priority users adds their claims in that order (seniorClaims).
	const byId = nodes.map((_, i) => i).sort((a, b) => cmpStr(nodes[a]!.id, nodes[b]!.id));
	for (const i of byId) {
		const n = nodes[i]!;
		if (n.kind !== 'user') continue;
		const monthlyDemand = n.userDemandM3Day ?? null;
		const demand = new Float64Array(days);
		if (monthlyDemand) {
			if (monthlyDemand.length !== 12) warnings.push(`user "${n.name}": demand should have 12 monthly values, has ${monthlyDemand.length}; missing months are 0`);
			for (let t = 0; t < days; t++) {
				const v = Number(monthlyDemand[waterYearIndex(month[t]!)]);
				demand[t] = Number.isFinite(v) && v > 0 ? v : 0;
			}
		}
		// A demand factor (engine ≥ 0.41.0, the demand.scale scenario op) scales it month by month, from settings.demandFactorFrom (0.44.0).
		// A full allocation scales it first (engine ≥ 1.70.0), so the demand factor is a share of the registered use.
		scale?.(i, demand);
		const factor = demandFactorOf(n, warnings);
		if (factor) for (let t = factorFrom; t < days; t++) demand[t]! *= factor[waterYearIndex(month[t]!)]!;
		// Its dated factors after (engine ≥ 1.82.0, demand.scale with from/to), on their days.
		const dated = datedOf?.(n, undefined, warnings);
		if (dated) for (let t = factorFrom; t < days; t++) demand[t]! *= dated[t]!;
		const r = n.userReturnPct ?? 0;
		const returnPct = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 0;
		if (returnPct !== r) warnings.push(`user "${n.name}": return share ${String(r)} is not in [0, 1]; using ${returnPct}`);
		const senior = (n.userPriority ?? 'senior') !== 'junior';
		const { userPumpM3Day: pump } = userPumpOf(n, warnings);
		byNode.set(i, { demand, returnPct, senior, ...(pump !== undefined ? { pump } : {}) });
	}
	return byNode;
}

/**
 * The priority users' demand fragmented to the farms upstream of each by
 * their share (WP-1.33, docs/model.md §2.7c): claims[farm][t] = Σ_u D_u[t] ×
 * share_farm / Σ upstream shares of u, the rule the EWR is fragmented by. From
 * engine 1.105.0 (issue #616) the shares are the farms' natural MAR shares,
 * the EWR's own. A priority user with no farm share upstream can't be
 * protected that way: it takes what reaches it (`claimed` false), with a
 * warning when `warnings` is given (the plan's own call; a calibration
 * candidate's refill passes none). A farm's claim is grossed up for the bed
 * losses of every reach between it and the user (engine ≥ 1.75.0,
 * docs/model.md §2.6b), so that what it passes still arrives; `reachClaims[k]`
 * adds up what the gross-ups put on for the reach below node k, which the
 * simulation takes off the requirement as it crosses that reach, so it nets
 * exactly to what the claims need below it.
 */
function seniorClaims(
	nodes: readonly NetworkNode[],
	topo: ReturnType<typeof buildTopology>,
	share: ArrayLike<number>,
	reaches: readonly (PlanReachLoss | undefined)[],
	days: number,
	/** Calendar month (1–12) of each day: a reach's losses may be set by month (engine 1.116.0). */
	month: ArrayLike<number>,
	users: ReadonlyMap<number, OtherUser>,
	warnings: string[] | null,
	/**
	 * Each user's fixed restriction share (engine 1.86.0, issue #523 B3,
	 * userRestrictionShare; 0 = none): when a Priority user with claims has
	 * one, `claimsCut` and `reachClaimsCut` are every claim again with that
	 * user's demand × (1 − share), what the farms pass on the days the
	 * drought restriction cuts it.
	 */
	cutOf?: (i: number) => number
): {
	claimed: Set<number>;
	claims: (Float64Array | undefined)[];
	reachClaims: (Float64Array | undefined)[];
	claimsCut: (Float64Array | undefined)[] | null;
	reachClaimsCut: (Float64Array | undefined)[] | null;
} {
	const claimed = new Set<number>();
	const claims: (Float64Array | undefined)[] = nodes.map(() => undefined);
	const reachClaims: (Float64Array | undefined)[] = nodes.map(() => undefined);
	// The claims on the days the restriction cuts the users with a fixed %, made only when one of them claims (engine 1.86.0).
	const cutClaims = nodes.some((n, i) => n.kind === 'user' && (cutOf?.(i) ?? 0) > 0 && (n.userPriority ?? 'senior') !== 'junior');
	const claimsCut: (Float64Array | undefined)[] | null = cutClaims ? nodes.map(() => undefined) : null;
	const reachClaimsCut: (Float64Array | undefined)[] | null = cutClaims ? nodes.map(() => undefined) : null;
	// Each node's downstream node, only when some reach has bed losses to gross the claims up for (engine ≥ 1.75.0).
	let down: Int32Array | null = null;
	if (reaches.some((p) => p)) {
		down = new Int32Array(nodes.length).fill(-1);
		topo.upstream.forEach((ups, d) => {
			for (const u of ups) down![u] = d;
		});
	}
	// Users in node-id order (otherUsers' map is): a farm below two priority users adds their claims in that order.
	for (const [i, u] of users) {
		const n = nodes[i]!;
		const demand = u.demand;
		const pump = u.pump;
		if (!u.senior || !demand.some((v) => v > 0)) continue;
		// Farms upstream of the user, and their shares.
		const up: number[] = [];
		const stack = [...topo.upstream[i]!];
		while (stack.length) {
			const j = stack.pop()!;
			if (nodes[j]!.kind === 'farm' && share[j]! > 0) up.push(j);
			stack.push(...topo.upstream[j]!);
		}
		// In node-id order, so the total (and every claim) is the same to the last bit however the nodes are listed.
		up.sort((a, b) => cmpStr(nodes[a]!.id, nodes[b]!.id));
		const total = up.reduce((s, j) => s + share[j]!, 0);
		if (!(total > 0)) {
			warnings?.push(`priority user "${n.name}" has no unit with a share upstream: its demand can't be passed down to it, so it takes only what reaches it`);
			continue;
		}
		claimed.add(i);
		// Its claims as they are, then (with a fixed restriction %, engine 1.86.0) at the restricted demand on
		// the cut set, the others' claims added to it unchanged.
		const uc = cutOf?.(i) ?? 0;
		const restricted = uc > 0 ? demand.map((d) => d * (1 - uc)) : demand;
		const sets: [(Float64Array | undefined)[], (Float64Array | undefined)[], Float64Array][] = [[claims, reachClaims, demand]];
		if (claimsCut) sets.push([claimsCut, reachClaimsCut!, restricted]);
		for (const [claimSet, reachSet, dem] of sets)
			for (const j of up) {
				const c = (claimSet[j] ??= new Float64Array(days));
				const f = share[j]! / total;
				// The reaches with bed losses between the farm and the user, nearest the user first (engine ≥ 1.75.0).
				const path: number[] = [];
				if (down) for (let k = j; k !== i && k >= 0; k = down[k]!) if (reaches[k]) path.unshift(k);
				if (path.length) {
					const add = path.map((k) => (reachSet[k] ??= new Float64Array(days)));
					for (let t = 0; t < days; t++) {
						let v = (pump === undefined ? dem[t]! : Math.min(dem[t]!, pump)) * f;
						for (let a = 0; a < path.length; a++) {
							const g = reachGross(reaches[path[a]!]!, v, month[t]!);
							add[a]![t]! += g - v;
							v = g;
						}
						c[t]! += v;
					}
				}
				// The farms pass what its pump can take (engine ≥ 1.58.0): MIN(D, capacity), not water it can't lift.
				else if (pump === undefined) for (let t = 0; t < days; t++) c[t]! += dem[t]! * f;
				else for (let t = 0; t < days; t++) c[t]! += Math.min(dem[t]!, pump) * f;
			}
	}
	return { claimed, claims, reachClaims, claimsCut, reachClaimsCut };
}

/**
 * Put seniorClaims' result on the plan's nodes (and take an earlier candidate's off): a farm's claims, a reach's
 * gross-ups, and whether each user claims. `cut` keeps the restricted sets only when the drought restriction has a
 * user cut, as the plan always did.
 */
function applySeniorClaims(planNodes: NetworkPlan['nodes'], c: ReturnType<typeof seniorClaims>, cut: boolean): void {
	planNodes.forEach((p, i) => {
		const set = <K extends 'seniorClaim' | 'seniorClaimCut' | 'seniorReachLoss' | 'seniorReachLossCut'>(k: K, v: Float64Array | undefined) => {
			if (v) p[k] = v;
			else delete p[k];
		};
		set('seniorClaim', c.claims[i]);
		set('seniorClaimCut', cut ? c.claimsCut?.[i] : undefined);
		set('seniorReachLoss', c.reachClaims[i]);
		set('seniorReachLossCut', cut ? c.reachClaimsCut?.[i] : undefined);
		if (p.kind === 'user' && p.senior !== undefined) p.seniorClaimed = c.claimed.has(i);
	});
}

/**
 * A full allocation's factor for the water year in progress on run day `at`
 * (a snapshot's, engine ≥ 1.18.0): the day's, or on the day after the run the
 * last day's when that is the same water year; null without one.
 */
function allocationFactorAt(ap: AllocationPlan, i: number, at: number, days: number, start: number): { allocationFactor: number } | null {
	const f = ap.scaled.get(i)?.factor;
	if (!f || days === 0) return null;
	if (at < days) return { allocationFactor: f[at]! };
	return waterYearOf(start + days - 1) === waterYearOf(start + days) ? { allocationFactor: f[days - 1]! } : null;
}

/**
 * RunSummary.allocations (engine ≥ 1.18.0, issue #72): the mode, and per farm
 * or water user with an allocation the whole water years compared per water
 * source (compareAllocations on the run's own series, with
 * settings.allocationTolerance), the years a cap bound, and a full
 * allocation's scaling. null when the input carries no allocations.
 */
function runAllocations(
	raw: ModelInput['model']['allocations'],
	ap: AllocationPlan,
	settings: ProjectSettings,
	nodes: readonly NetworkNode[],
	plan: NetworkPlan,
	sim: ReturnType<typeof simulateNetwork>,
	intake: ReturnType<typeof intakeTakes>,
	startDate: string
): RunAllocations | null {
	if (!raw?.length) return null;
	const units = nodes.flatMap((n, i) => (n.kind === 'farm' || n.kind === 'user' ? [i] : []));
	const tolerance = settings.allocationTolerance ?? DEFAULT_ALLOCATION_TOLERANCE;
	// Each unit's dam rules out of the catchment (engine-audit.md X1), the ones stored as series, in plan order.
	const externalOf = (i: number) => plan.transfers.flatMap((tr, k) => (tr.to === EXTERNAL_TO && tr.from === i && tr.seriesKey ? [sim.transfers[k]!] : []));
	const cmp = compareAllocations({
		startDate,
		tolerance,
		allocations: ap.list,
		nodes: units.map((i) => {
			const r = sim.nodes[i]!;
			const b = plan.nodes[i]!.borehole;
			return {
				nodeId: nodes[i]!.id,
				name: nodes[i]!.name,
				kind: nodes[i]!.kind as 'farm' | 'user',
				supplied: r.supplied,
				groundwater: b ? (r.groundwater) : null,
				groundwaterToDam: b?.units.some((u) => u.toDam) ? (r.groundwaterToDam) : null,
				riverAbstraction: (r.riverAbstraction ?? null),
				riverTakes: [sim.workings?.[i]?.offtakeUsed ?? null, ...(r.riverTakes?.got ?? [])],
				intakeTake: intake.take.get(i) ?? null,
				receivedAtIntake: intake.received.get(i) ?? null,
				// What its dam rules sent out of the catchment: surface use (X1).
				...(externalOf(i).length ? { externalTransfers: externalOf(i) } : {}),
				// A unit's dam losses, shown beside a dam on the river's use (engine ≥ 1.83.0, §2.12); only when it has a dam.
				...(nodes[i]!.kind === 'farm' && nodes[i]!.damCapacityM3 > 0 ? { damEvaporation: sim.workings?.[i]?.damEvaporation ?? null, damSeepageLost: plan.nodes[i]!.seepageReturn !== undefined ? (sim.workings?.[i]?.damSeepageLost ?? null) : null } : {})
			};
		})
	});
	const byId = new Map(cmp.nodes.map((c) => [c.nodeId, c]));
	const index = new Map(nodes.map((n, i) => [n.id, i]));
	const out: RunAllocationNode[] = [];
	for (const i of [...ap.byNode.keys()].sort((a, b) => cmpStr(nodes[a]!.id, nodes[b]!.id))) {
		const c = byId.get(nodes[i]!.id)!;
		const sources: RunAllocationSource[] = [];
		for (const side of [c.surface, c.groundwater]) {
			if (!side.allocationIds.length) continue;
			const src: RunAllocationSource = {
				waterSource: side.waterSource,
				...(side.measuredAt ? { measuredAt: side.measuredAt } : {}),
				wholeYears: side.wholeYears,
				yearsOver: side.yearsOver,
				meanModelledM3PerYear: side.meanModelledM3PerYear,
				meanRegisteredM3PerYear: side.meanRegisteredM3PerYear,
				...(side.meanDamLossesM3PerYear !== undefined ? { meanDamLossesM3PerYear: side.meanDamLossesM3PerYear } : {})
			};
			const budget = plan.nodes[i]!.allocationCap?.[side.waterSource];
			if (ap.mode === 'cap' && budget) {
				const cap = plan.nodes[i]!.allocationCap!;
				const limit = side.waterSource === 'surface' ? cap.surfaceLimit : cap.groundwaterLimit;
				const outside = outsideMonths(ap.byNode.get(i) ?? [], side.waterSource, toEpochDay(startDate), budget.length);
				Object.assign(src, capYears(budget, limit ?? null, outside, side.waterSource, sim.nodes[i]!, startDate, plan.nodes[i]!.initialAllocationUsedM3, (ap.byNode.get(i) ?? []).filter((a) => a.waterSource === side.waterSource), externalOf(i)));
			}
			sources.push(src);
		}
		const sc = ap.scaled.get(i);
		out.push({ nodeId: nodes[i]!.id, name: nodes[i]!.name, sources, ...(sc ? { scaled: sc.years } : {}) });
	}
	const used = ap.list.filter((a) => a.nodeId != null && ap.byNode.has(index.get(a.nodeId) ?? -1)).length;
	return { mode: ap.mode, tolerance, used, notMatched: ap.list.length - used, nodes: out };
}

/**
 * A capped source's water years (RunAllocationSource): `capReached`, the
 * years its use reached its budget (within float noise), the use being the
 * run's own counter at the close of the year (simulate.ts allocationYearUsed,
 * engine ≥ 1.126.3; summed again here before, it could differ from the
 * counter by a few 1e-9 m³: `usedM3` then came that far off the budget of a
 * year the run had used up exactly, and no year's listing changed in any
 * fixture or random network), and `limitBound`
 * (engine ≥ 1.40.0), the days per year the licence limit bound, split by
 * which limit set the room (limitBoundKind), read from what the run applied:
 * what was left of the year's volume is the run's own allocation_left column,
 * or its room column for a source without conditions (the room is then what
 * is left), as ./verify/checks.ts checkAllocations redoes it. Summed again
 * here from the use columns it could come a few 1e-9 m³ short of a budget
 * the run's own counter had used up exactly, and the short days after it read
 * as room not taken (engine < 1.126.2, verify/ dense seed 3021: 32 days of
 * 179). A run resumed inside a water
 * year (`before`, the snapshot's use so far that year) counts the year's use
 * before the snapshot too, as the cap did (the counter starts from it). Only capped days count (engine ≥
 * 1.70.0: a day no allocation of the source is in force on has an Infinity
 * budget, and its use doesn't count); a year with none isn't listed.
 */
function capYears(
	budget: Float64Array,
	limit: Float64Array | null,
	outside: Uint8Array | null,
	source: 'surface' | 'groundwater',
	r: NodeResult,
	startDate: string,
	before?: readonly [number, number],
	/** The unit's allocations of `source`: a resumed run's first year counts as capped when one was in force before the snapshot. */
	own: readonly AllocationEntry[] = [],
	/** What its dam rules sent out of the catchment each day: surface use, as the cap counted it (engine-audit.md X1). */
	external: readonly Float64Array[] = []
): { capReached: { waterYear: number; budgetM3: number; usedM3: number }[]; limitBound: AllocationLimitBound[] } {
	const capReached: { waterYear: number; budgetM3: number; usedM3: number }[] = [];
	const limitBound: AllocationLimitBound[] = [];
	const start = toEpochDay(startDate);
	// What the run held the day's supply to (simulate.ts allocationRoom): `left` only for a source with licence conditions.
	const room = r.allocationLeft?.[source] ?? r.allocationRoom![source]!;
	// The year's use as the run counted it (simulate.ts allocationYearUsed), year `k` of the run.
	const yearUsed = r.allocationYearUsed![source]!;
	// One pass a water year: the year's days are read by capYearOver, and its rows are built here, where no loop runs
	// over days (the day-loop rule, docs/engine-audit.md § Day loops and kept objects).
	for (let t = 0, k = 0; t < budget.length; k++) {
		const y = waterYearOf(start + t);
		const ys = toEpochDay(`${y}-10-01`);
		const ye = toEpochDay(`${y + 1}-10-01`) - 1;
		const last = Math.min(budget.length - 1, ye - start);
		// A run that starts on 1 October starts the year afresh (simulateNetwork clears the use then too).
		const resumed = t === 0 && before && startDate.slice(5) !== '10-01';
		// The year's budget before its first capped day: NaN (a year with no capped day can't reach a cap), unless a
		// resumed run's first year had capped days before the snapshot, an allocation being in force on one of them.
		const b0 = resumed && inForceOver(own, ys, start - 1) ? registeredOver(own, y, ys, ye) : NaN;
		const { b, days, volumeDays, rateDays, monthsDays } = capYearOver(budget, limit, outside, source, r.supplied, r.groundwater, r.groundwaterToDam, r.demand, r.deficit, room, external, t, last, b0);
		if (b >= 0 && yearUsed[k]! >= b * (1 - 1e-9)) capReached.push({ waterYear: y, budgetM3: b, usedM3: yearUsed[k]! });
		if (days) limitBound.push({ waterYear: y, days, volumeDays, rateDays, monthsDays });
		t = last + 1;
	}
	return { capReached, limitBound };
}

/**
 * One water year of a capped source, run days `from` … `to`: the year's
 * budget `b` (its last capped day's; `b0` when it has none) and the days the
 * licence limit bound, by which limit set the room (limitBoundKind). The use
 * is surface (supplied − groundwater, + what its dam rules sent out of the
 * catchment, `external`) or groundwater (to the crop + to the dam). capYears'
 * loop over the year's days, in its own function, taking the series as
 * parameters (the day-loop rule, docs/engine-audit.md § Day loops and kept
 * objects); capYears takes the result apart at once.
 */
function capYearOver(
	budget: Float64Array,
	limit: Float64Array | null,
	outside: Uint8Array | null,
	source: 'surface' | 'groundwater',
	supplied: ArrayLike<number>,
	groundwater: ArrayLike<number>,
	groundwaterToDam: ArrayLike<number>,
	demand: ArrayLike<number>,
	deficit: ArrayLike<number>,
	room: ArrayLike<number>,
	external: readonly Float64Array[],
	from: number,
	to: number,
	b0: number
): { b: number; days: number; volumeDays: number; rateDays: number; monthsDays: number } {
	let b = b0;
	let days = 0;
	let volumeDays = 0;
	let rateDays = 0;
	let monthsDays = 0;
	for (let t = from; t <= to; t++) {
		if (!(budget[t]! < Infinity)) continue;
		b = budget[t]!;
		let use = source === 'surface' ? supplied[t]! - groundwater[t]! : groundwater[t]! + groundwaterToDam[t]!;
		if (source === 'surface') for (const x of external) use += x[t]!;
		const kind = limitBoundKind(room[t]!, limit ? limit[t]! : Infinity, outside?.[t] === 1, use, demand[t]!, deficit[t]!, b);
		if (!kind) continue;
		days++;
		if (kind === 'volumeDays') volumeDays++;
		else if (kind === 'rateDays') rateDays++;
		else monthsDays++;
	}
	return { b, days, volumeDays, rateDays, monthsDays };
}

/**
 * A dam's evaporation and seepage parameters (audit N2): the full-supply area
 * as entered, or estimatedDamAreaM2 when it isn't known (warning W6, in
 * buildNetworkPlan); the area exponent (0 < b ≤ 3, else 0.7 with a warning;
 * above DAM_AREA_EXPONENT_MAX it runs, with a warning, engine ≥ 1.63.0);
 * seepage per day clamped to 0–1. A node without a dam gets none.
 */
function damLosses(n: NetworkNode, warnings: string[]): { damAreaFullM2: number; damAreaExponent: number; damSeepagePerDay: number } {
	const cap = n.damCapacityM3;
	if (n.kind !== 'farm' || !(cap > 0)) return { damAreaFullM2: 0, damAreaExponent: DAM_AREA_EXPONENT, damSeepagePerDay: 0 };
	let area = n.damAreaFullM2 ?? estimatedDamAreaM2(cap);
	if (!(Number.isFinite(area) && area >= 0)) {
		warnings.push(`unit "${n.name}": dam area ${String(n.damAreaFullM2)} m² is not a size ≥ 0; using ${ESTIMATED_DAM_AREA_LABEL}`);
		area = estimatedDamAreaM2(cap);
	}
	let b = n.damAreaExponent;
	if (!(b > 0 && b <= 3)) {
		warnings.push(`unit "${n.name}": dam area exponent ${String(b)} is not in (0, 3]; using ${DAM_AREA_EXPONENT}`);
		b = DAM_AREA_EXPONENT;
	} else if (b > DAM_AREA_EXPONENT_MAX && !resolveDamCurve(n)) {
		// Engine ≥ 1.63.0 (issue #90): a save no longer takes b > 1, which no basin has; an older document's runs as entered.
		warnings.push(
			`unit "${n.name}": dam area exponent ${String(b)} is above ${DAM_AREA_EXPONENT_MAX}, which no real basin has (the surface would grow faster than the volume); ` +
				`it runs as entered, with the b > 1 limiter, but a save now needs 0 < b ≤ ${DAM_AREA_EXPONENT_MAX}. Use ${DAM_AREA_EXPONENT}, or enter the dam's survey curve`
		);
	}
	const s = n.damSeepagePerDay;
	const seep = Number.isFinite(s) ? Math.min(Math.max(s, 0), 1) : 0;
	if (seep !== s) warnings.push(`unit "${n.name}": dam seepage ${String(s)} per day is not in [0, 1]; using ${seep}`);
	return { damAreaFullM2: area, damAreaExponent: b, damSeepagePerDay: seep };
}

/**
 * A dam's survey curve, release rule and seepage destination (WP-3.5,
 * ./network/dam.ts). Only the fields that are on: a node with the defaults
 * gets none, and runs exactly as before.
 */
function damStorage(n: NetworkNode, warnings: string[]): { damCurve?: DamCurve; release?: PlanRelease; seepageReturn?: number } {
	if (n.kind !== 'farm' || !(n.damCapacityM3 > 0)) return {};
	const curve = resolveDamCurve(n);
	const release = resolveRelease(n, warnings);
	const ret = seepageReturnOf(n);
	if (n.damSeepageReturnPct !== undefined && ret !== n.damSeepageReturnPct) warnings.push(`unit "${n.name}": seepage return ${String(n.damSeepageReturnPct)} is not in [0, 1]; using ${ret}`);
	return { ...(curve ? { damCurve: curve } : {}), ...(release ? { release } : {}), ...(ret < 1 ? { seepageReturn: ret } : {}) };
}

/** A share as a percentage to one decimal, for a warning ("12.5 %"). */
const pctText = (v: number) => `${Math.round(v * 1000) / 10} %`;

/**
 * A farm's irrigation efficiency and return flow (audit N1; engine ≥ 1.71.0
 * the return flow r is a share of the water supplied). Validation keeps
 * 0 < e ≤ 1 and 0 ≤ r ≤ 1 − e; a value outside that (a hand-edited document)
 * runs as e = 1 and r clamped to [0, 1 − e], with a warning, rather than
 * dividing by 0 or returning more than was lost. `fromCrops` combines the
 * farm's efficiency with its crops' own (engine ≥ 0.43.0, ./demand.ts
 * farmIrrigationEfficiency), and the cap holds against that blend: a crop on a
 * more efficient system leaves less to return.
 */

function irrigation(n: NetworkNode, warnings: string[], fromCrops: (farmEfficiency: number) => number): { irrigationEfficiency: number; returnFlowFraction: number } {
	if (n.kind !== 'farm') return { irrigationEfficiency: 1, returnFlowFraction: 0 };
	let e = n.irrigationEfficiency;
	if (!(e > 0 && e <= 1)) {
		warnings.push(`unit "${n.name}": irrigation efficiency ${String(e)} is not in (0, 1]; using 1`);
		e = 1;
	}
	e = fromCrops(e);
	// The return flow comes out of the losses (engine ≥ 1.71.0): at most 1 − e of the water supplied,
	// e being the efficiency the run uses (the unit's blended with its crops' own systems).
	const r = n.returnFlowFraction;
	const rr = runReturnFlow(r, e);
	if (rr !== r) {
		warnings.push(
			r > 1 - e && r <= 1
				? `unit "${n.name}": return flow ${pctText(r)} of the water supplied is more than its losses at ${pctText(e)} irrigation efficiency; using ${pctText(rr)}`
				: `unit "${n.name}": return flow ${String(r)} is not in [0, 1]; using ${rr}`
		);
	}
	return { irrigationEfficiency: e, returnFlowFraction: rr };
}

/**
 * Natural-flow volume / rain volume over the run (null without rain). A value
 * above 1 means the catchment gives back more water than fell on it, which no
 * catchment can do over a whole record: warn (audit H1, W1). The days without
 * any rainfall value are missingRainWarning's (W2).
 */
function catchmentRunoffCoefficient(
	input: ModelInput,
	settings: ProjectSettings,
	natural: Float64Array,
	aligned: (k: SeriesKind) => (number | null)[],
	warnings: string[],
	balance: NaturalFlowInput['balance'],
	/** The areal rainfall factors (engine ≥ 1.13.0, §2.4g), water-year months; null = none. */
	areal: readonly number[] | null,
	month: ArrayLike<number>,
	/** Runoff from each unit's own rain (engine ≥ 1.78.0, §2.4h): the rain is the units' (the balance's), not the catchment series'. */
	perUnit = false
): number | null {
	const kinds: SeriesKind[] = ['rain_catchment_mm', 'rain_chirps_mm', 'rain_forecast_mm'];
	let rainMm = 0;
	if (perUnit && balance) rainMm = balance.rainMm;
	else {
		if (!hasRainInput(input.series, settings.rainSource, settings.rainStations)) return null;
		const [c, ch, f] = kinds.map(aligned) as [(number | null)[], (number | null)[], (number | null)[]];
		for (let t = 0; t < natural.length; t++) {
			const v = c[t] ?? ch[t] ?? f[t] ?? null;
			if (v !== null && v > 0) rainMm += areal ? v * areal[waterYearIndex(month[t]!)]! : v;
		}
	}
	const area = resolveCatchmentAreaKm2(settings.calibration, input);
	if (!(rainMm > 0) || !(area > 0)) return null;
	let flow = 0;
	for (let t = 0; t < natural.length; t++) flow += natural[t]!;
	const coefficient = flow / (rainMm * area * 1000); // 1 mm on 1 km² = 1000 m³
	if (coefficient > 1 && balance) {
		// A conceptual model conserves water, so only its stores draining (or
		// imported groundwater) can make flow exceed rain; say which.
		warnings.push(
			`natural flow is ${coefficient.toFixed(2)}× the rain volume over the run: the ${balance.model.toUpperCase()} stores held ` +
				`${balance.storageStartMm.toFixed(0)} mm after the warm-up and ${balance.storageEndMm.toFixed(0)} mm at the end` +
				(balance.exchangeMm > 0 ? `, and ${balance.exchangeMm.toFixed(0)} mm came in through groundwater exchange` : '') +
				'. A run this short is dominated by the starting state'
		);
	} else if (coefficient > 1) {
		// No runoff model ran: the caller supplied the natural flow (runModelWith).
		warnings.push(
			`the rain model makes more runoff than rainfall: natural flow is ${coefficient.toFixed(2)}× the rain volume over the run. ` +
				'Check the natural flow supplied and the catchment area'
		);
	}
	return coefficient;
}

/**
 * The plan as the natural flow crosses it (./network/reachLoss.ts routeNatural), or null when no reach loses
 * (engine ≥ 1.76.0) and no unit loses or gains base flow (engine 1.86.0, ./network/baseflow.ts).
 */
export function naturalReaches(plan: Pick<NetworkPlan, 'nodes' | 'order' | 'upstream' | 'month'>): NaturalReaches | null {
	const reach = plan.nodes.map((n) => n.reachLoss);
	const baseflow = plan.nodes.map((n) => n.baseflow);
	const hasBase = baseflow.some((p) => p);
	return reach.some((p) => p) || hasBase ? { order: plan.order, upstream: plan.upstream, reach, month: plan.month, ...(hasBase ? { baseflow } : {}) } : null;
}

/**
 * The catchment's natural flow at the outlet net of the natural bed losses
 * (engine ≥ 1.76.0, docs/model.md §2.6b): each unit's flow share of `natural`
 * routed down the reaches, plus the part of the catchment no unit's share
 * holds, which crosses no modelled reach. What WR2012's naturalised flows
 * (net of WRSM's Bedloss) are compared with: the run's WR2012 check and the
 * calibration's MAR penalty. null when no reach loses or there is no outlet.
 */
export function naturalAtOutlet(plan: Pick<NetworkPlan, 'nodes' | 'order' | 'upstream' | 'month'>, outflow: number, natural: ArrayLike<number>): Float64Array | null {
	const r = naturalReaches(plan);
	if (!r || outflow < 0) return null;
	// Runoff from each unit's own rain (engine ≥ 1.78.0, §2.4h): each unit's own runoff, and natural flow is their sum (no rest).
	if (plan.nodes.some((n) => n.localRunoff)) return routeNatural(r, (i, t) => plan.nodes[i]!.localRunoff?.[t] ?? 0, natural.length, [outflow])[0]!;
	const share = plan.nodes.map((n) => (n.kind === 'farm' ? n.share : 0));
	// Summed in value order, so the float sum (and `rest`) doesn't depend on how the network is listed.
	const rest = Math.max(0, 1 - [...share].sort((a, b) => a - b).reduce((a, b) => a + b, 0));
	const at = routeNatural(r, (i, t) => natural[t]! * share[i]!, natural.length, [outflow])[0]!;
	if (rest > 0) for (let t = 0; t < at.length; t++) at[t] = at[t]! + natural[t]! * rest;
	return at;
}

/**
 * Assess each rule table at its EWR site (./reserve/assurance.ts): the outlet
 * (simulated outflow) or a gauge (its flow). The site's natural flow is the
 * runoff (I) of the farms upstream of it: rain-driven flow before any dam or
 * abstraction. A table whose site is missing or isn't a gauge is skipped with
 * a warning. Outlet first, then gauges by node id (the EWR sites' order).
 */
function assessEwrRules(
	settings: ProjectSettings,
	nodes: NetworkNode[],
	outflow: number,
	sites: readonly { node: number; farms: Int32Array }[],
	sim: { nodes: readonly NodeResult[] },
	simOutflow: Float64Array,
	/**
	 * The plan as the natural flow crosses it when a reach loses (engine ≥ 1.76.0), else null: a site's
	 * natural flow is then its units' runoff routed down to it net of the natural bed losses.
	 */
	reaches: NaturalReaches | null,
	startDate: string,
	days: number,
	/** Only complete months within the first this many days are assessed (the days before a forecast tail). */
	historyDays: number,
	warnings: string[],
	/**
	 * Capture / resume (engine ≥ 1.1.0, ./warmstart), by table site ('' = the
	 * outlet): the natural curves pinned from the capture run and the month
	 * carried into a resumed run; or the day to report each site's carry at.
	 */
	warm: { pinned?: ModelState['pinned']['reserveNatural']; carried?: ModelState['reserveMonths']; captureAt?: number } = {}
): { report: EwrAssuranceSite; requiredM3Day: Float64Array; site: string; node: number; carry?: MonthCarry | null; history?: number[] }[] {
	const out: { report: EwrAssuranceSite; requiredM3Day: Float64Array; site: string; node: number; carry?: MonthCarry | null; history?: number[] }[] = [];
	const siteOf = new Map(sites.map((s) => [s.node, s]));
	const key = (id: string | null) => id ?? '';
	// A table keyed by the outlet node's own id is the outlet's table (null): the same site, listed
	// first, and a second table beside one for "the outlet" is a duplicate, so neither is used (§2.9c).
	const outletId = outflow >= 0 ? nodes[outflow]!.id : null;
	const named = settings.ewrRules.map((t) => (outletId !== null && t.siteNodeId === outletId ? { ...t, siteNodeId: null } : t));
	const perSite = new Map<string, number>();
	for (const t of named) perSite.set(key(t.siteNodeId), (perSite.get(key(t.siteNodeId)) ?? 0) + 1);
	for (const [site, n] of perSite) {
		if (n > 1) warnings.push(`${n} EWR rule tables for ${site === '' ? 'the outlet' : `site ${site}`}: none is used, because each site has one`);
	}
	const tables = named.filter((t) => perSite.get(key(t.siteNodeId)) === 1).sort((a, b) => (key(a.siteNodeId) < key(b.siteNodeId) ? -1 : key(a.siteNodeId) > key(b.siteNodeId) ? 1 : 0));
	for (const table of tables) {
		const node = table.siteNodeId === null ? outflow : nodes.findIndex((n) => n.id === table.siteNodeId);
		if (node < 0) {
			warnings.push(
				table.siteNodeId === null
					? 'EWR rule table for the outlet skipped: the network has no outlet'
					: `EWR rule table skipped: its site (${table.siteNodeId}) is not in the network`
			);
			continue;
		}
		const isOutlet = node === outflow;
		if (!isOutlet && nodes[node]!.kind !== 'gauge') {
			warnings.push(`EWR rule table for "${nodes[node]!.name}" skipped: an EWR site is the outlet or a gauge`);
			continue;
		}
		// Engine ≥ 1.5.0: a gauge taken off the EWR sites only measures.
		if (!isOutlet && !siteOf.has(node)) {
			warnings.push(`EWR rule table for "${nodes[node]!.name}" skipped: the gauge is not marked as an EWR site`);
			continue;
		}
		let natural = new Float64Array(days);
		if (reaches) {
			// With bed losses (engine ≥ 1.76.0, docs/model.md §2.6b): the units' runoff routed to the site net of
			// the natural losses of the reaches on its way, as WRSM's naturalised flows are net of its Bedloss, so
			// a site below a losing reach doesn't fall short with nothing built. Summed in node-id order
			// (plan.upstream) and in the plan's order, so it doesn't depend on the listing either.
			const units = new Set(siteOf.get(node)?.farms ?? []);
			natural = routeNatural(reaches, (i, t) => (units.has(i) ? sim.nodes[i]!.runoff[t]! : 0), days, [node])[0]!;
		} else {
			// Summed in node-id order, not display order, so a month's natural volume (and the
			// percentile and requirement it selects) is bit-identical however the network is listed:
			// on a flat stretch of the table's natural curve a one-ulp difference moved the
			// percentile from one % point to the next (fuzz seed 18472, engine 0.24.1).
			const upstreamFarms = [...(siteOf.get(node)?.farms ?? [])].sort((a, b) => cmpStr(nodes[a]!.id, nodes[b]!.id));
			for (const f of upstreamFarms) {
				const r = sim.nodes[f]!.runoff;
				for (let t = 0; t < days; t++) natural[t] = natural[t]! + r[t]!;
			}
		}
		const impacted = isOutlet ? simOutflow : sim.nodes[node]!.outflow;
		const name = nodes[node]!.name;
		for (const note of ewrRuleTableNotes(table)) warnings.push(`EWR rule table at ${isOutlet ? `the outlet (${name})` : name}: ${note}`);
		const site = key(table.siteNodeId);
		const carried = warm.carried?.find((p) => p.site === site);
		const a = assessSite(
			startDate,
			days,
			{ table, nodeId: isOutlet ? null : nodes[node]!.id, name, isOutlet, natural, impacted },
			warm.pinned?.find((p) => p.site === site)?.curves,
			carried?.carry ?? null,
			settings.lowFlowMeasure ?? 'total',
			carried?.history,
			historyDays
		);
		warnings.push(...assuranceWarnings(a.report));
		out.push({
			report: a.report,
			requiredM3Day: a.requiredM3Day,
			site,
			node,
			...(warm.captureAt !== undefined ? { carry: monthCarryAt(startDate, warm.captureAt, natural, impacted) } : {}),
			// Low flows on base flow (engine ≥ 1.6.0): the days a resumed run's base-flow windows reach back into.
			...(warm.captureAt !== undefined && a.report.lowFlowMeasure === 'baseflow' ? { history: baseflowHistoryAt(startDate, warm.captureAt, impacted, carried?.history) } : {})
		});
	}
	return out;
}

/** The outlet `ewr` series' label when the daily EWR comes from the DRM tables (engine ≥ 1.77.0); 'Pragmatic EWR' otherwise. */
export const OUTLET_EWR_LABELS: Record<OutletEwrInfo['method'], string> = {
	tab: 'EWR from the DRM TAB file (scaled)',
	percentile: 'EWR from the DRM percentile tables (scaled)'
};

/** The `ewr` series label when the percentile tables read the Reserve flows without high flows (engine ≥ 1.90.0, issue #552). */
export const OUTLET_EWR_WITHOUT_HIGH_FLOWS_LABEL = 'EWR from the DRM percentile tables, without high flows (scaled)';

/** The outlet `ewr` series' label: "Pragmatic EWR", or the DRM table the run read it from. */
export function outletEwrSeriesLabel(info: { method: string; reserveTable?: string } | null | undefined): string {
	if (!info || info.method === 'pragmatic') return 'Pragmatic EWR';
	if (info.method === 'percentile' && info.reserveTable === 'withoutHighFlows') return OUTLET_EWR_WITHOUT_HIGH_FLOWS_LABEL;
	return OUTLET_EWR_LABELS[info.method as OutletEwrInfo['method']];
}

/** The label of an EWR site's `ewr_charge_shortfall` series (engine ≥ 1.3.0, settings.ewrChargeSource 'ruleTable'). */
export const EWR_CHARGE_SHORTFALL_LABEL = 'EWR shortfall the charge follows: the Reserve rule table’s requirement (negative)';

/**
 * What the EWR charge follows at each site (engine ≥ 1.3.0, issue #64,
 * docs/model.md §2.9c): the required flow and the shortfall, ≤ 0, per day.
 * With settings.ewrChargeSource 'ruleTable', a site with a rule-table
 * assessment takes the month's requirement from the table (`ewr_rule`) on
 * every day of a complete month, and MIN(flow − requirement, 0) as its
 * shortfall; days outside a complete month (a part month at either end of
 * the run), and sites without a table, keep the pragmatic EWR. Otherwise
 * every site keeps the pragmatic EWR, the same arrays as before.
 */
function ewrChargeSites(
	settings: ProjectSettings,
	siteNodes: readonly number[],
	outflow: number,
	assessed: readonly { node: number; requiredM3Day: Float64Array }[],
	sim: { nodes: readonly NodeResult[] },
	simOutflow: Float64Array,
	ewr: ArrayLike<number>,
	ewrShort: Float64Array,
	days: number,
	nodes: readonly NetworkNode[],
	warnings: string[]
): { node: number; required: ArrayLike<number>; shortfall: ArrayLike<number>; ruleTable: boolean }[] {
	const byRule = settings.ewrChargeSource === 'ruleTable';
	const rules = new Map(byRule ? assessed.map((a) => [a.node, a.requiredM3Day]) : []);
	if (byRule && rules.size === 0) warnings.push('the EWR charge is set to follow the Reserve rule tables, but no EWR site has one: it follows the daily EWR');
	return siteNodes.map((node) => {
		const isOutlet = node === outflow;
		const required = isOutlet ? ewr : sim.nodes[node]!.ewrCumulative;
		const short = isOutlet ? ewrShort : sim.nodes[node]!.ewrShortfall;
		const rule = rules.get(node);
		if (!rule) return { node, required, shortfall: short, ruleTable: false };
		const flow = isOutlet ? simOutflow : sim.nodes[node]!.outflow;
		const req = new Float64Array(days);
		const sh = new Float64Array(days);
		let pragmaticDays = 0;
		for (let t = 0; t < days; t++) {
			const r = rule[t]!;
			if (Number.isFinite(r)) {
				req[t] = r;
				const d = shortfall(flow[t]!, r, Math.max(flow[t]!, r));
				sh[t] = d < 0 ? d : 0;
			} else {
				req[t] = required[t]!;
				sh[t] = short[t]!;
				pragmaticDays++;
			}
		}
		if (pragmaticDays) {
			const name = nodes[node]!.name;
			warnings.push(
				`EWR charge at ${isOutlet ? `the outlet (${name})` : name}: ${pragmaticDays} day${pragmaticDays === 1 ? '' : 's'} outside a complete calendar month follow${pragmaticDays === 1 ? 's' : ''} the daily EWR, since the rule table's requirement is monthly`
			);
		}
		return { node, required: req, shortfall: sh, ruleTable: true };
	});
}

/**
 * The days that ran on forecast rain (rain used = forecast because catchment
 * rain and CHIRPS are blank), and a warning naming them: a forecast series
 * extends the run, and the reporting window with it, past the last recorded
 * rain, which the results otherwise don't show. undefined without a forecast
 * series.
 */
function forecastRainDays(
	input: ModelInput,
	aligned: (k: SeriesKind) => (number | null)[],
	start: number,
	days: number,
	window: { from: number; to: number; reportStart: string; reportEnd: string },
	warnings: string[]
): ForecastRainDays | null | undefined {
	if (!input.series?.rain_forecast_mm) return undefined;
	const c = aligned('rain_catchment_mm');
	const ch = aligned('rain_chirps_mm');
	const f = aligned('rain_forecast_mm');
	let count = 0;
	let first = -1;
	let last = -1;
	let inReport = 0;
	let lastRecorded = -1;
	for (let t = 0; t < days; t++) {
		const recorded = (c[t] ?? null) !== null || (ch[t] ?? null) !== null;
		if (recorded) lastRecorded = t;
		else if ((f[t] ?? null) !== null) {
			count++;
			if (first < 0) first = t;
			last = t;
			if (t >= window.from && t <= window.to) inReport++;
		}
	}
	if (!count) return null;
	const from = fromEpochDay(start + first);
	const to = fromEpochDay(start + last);
	const span = count === 1 ? `1 day (${dayText(from)})` : `${count} days (${dayText(from)} to ${dayText(to)}${count < last - first + 1 ? ', not all consecutive' : ''})`;
	warnings.push(
		`${span} of this run use forecast rain, not recorded rain (catchment or CHIRPS)` +
			(inReport ? `; ${inReport === count ? 'all' : inReport} of them fall in the reporting window (${dayText(window.reportStart)} to ${dayText(window.reportEnd)}), so curtailment and the EWR sites cover forecast days` : '')
	);
	return { days: count, from, to, inReport, lastRecorded: lastRecorded >= 0 ? fromEpochDay(start + lastRecorded) : null };
}

/** How many blank-rain date ranges the W2 warning names before "and N more". */
export const MISSING_RAIN_RANGES_LISTED = 3;

/**
 * W2: the days without any rainfall value (catchment, CHIRPS or forecast),
 * which the model treats as dry (0 mm). The warning names their date ranges
 * (the first MISSING_RAIN_RANGES_LISTED, then how many more) and how many
 * fall in the reporting window, so a reader sees that "this week" ran on
 * blank days, not only that some day somewhere did (engine ≥ 1.16.0).
 * Nothing without a rain series.
 */
function missingRainWarning(
	input: ModelInput,
	periods: ProjectSettings['rainSource'],
	aligned: (k: SeriesKind) => (number | null)[],
	start: number,
	days: number,
	window: { from: number; to: number; reportStart: string; reportEnd: string },
	warnings: string[]
): void {
	const kinds: SeriesKind[] = ['rain_catchment_mm', 'rain_chirps_mm', 'rain_forecast_mm'];
	if (!hasRainInput(input.series, periods, input.settings?.rainStations)) return;
	const [c, ch, f] = kinds.map(aligned) as [(number | null)[], (number | null)[], (number | null)[]];
	const ranges: [number, number][] = [];
	let missing = 0;
	let inReport = 0;
	for (let t = 0; t < days; t++) {
		if ((c[t] ?? ch[t] ?? f[t] ?? null) !== null) continue;
		missing++;
		if (t >= window.from && t <= window.to) inReport++;
		const last = ranges.at(-1);
		if (last && last[1] === t - 1) last[1] = t;
		else ranges.push([t, t]);
	}
	if (!missing) return;
	const day = (t: number) => dayText(fromEpochDay(start + t));
	const named = ranges.slice(0, MISSING_RAIN_RANGES_LISTED).map(([a, b]) => (a === b ? day(a) : `${day(a)} to ${day(b)}`));
	const more = ranges.length - named.length;
	const whole = window.from === 0 && window.to === days - 1;
	warnings.push(
		warn(
			'rain.missingDays',
			{ days: missing, runDays: days, periods: ranges.length, ...(whole ? {} : { inReport }) },
			`${missing} of ${days} days have no rainfall value (catchment, CHIRPS or forecast); the model treats them as dry (0 mm): ` +
				named.join(', ') +
				(more ? ` and ${more} more period${more === 1 ? '' : 's'}` : '') +
				(whole ? '' : `; ${inReport} of them fall in the reporting window (${dayText(window.reportStart)} to ${dayText(window.reportEnd)})`)
		)
	);
}

/**
 * settings.reportStart/reportEnd as day indices into the run, clipped to it.
 * null means the run's own start/end. A window that doesn't overlap the run
 * (or ends before it starts) falls back to the whole run, with a warning.
 */
export function resolveReportWindow(
	settings: Pick<ProjectSettings, 'reportStart' | 'reportEnd'>,
	runStart: number,
	days: number,
	warnings: string[]
): ReportWindow {
	const runEnd = runStart + days - 1;
	const parse = (v: string | null | undefined, name: string): number | null => {
		if (v == null || v === '') return null;
		let d = NaN;
		try {
			if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) d = toEpochDay(v);
		} catch {
			// An impossible date (2001-02-30, month 13): not a date, as the warning below says.
		}
		if (!Number.isFinite(d)) {
			warnings.push(`${name} "${String(v)}" is not a date (YYYY-MM-DD); using the run's ${name === 'reportStart' ? 'start' : 'end'}`);
			return null;
		}
		return d;
	};
	let a = parse(settings.reportStart, 'reportStart') ?? runStart;
	let b = parse(settings.reportEnd, 'reportEnd') ?? runEnd;
	if (b < a || b < runStart || a > runEnd) {
		warnings.push(
			`reporting window ${dayText(fromEpochDay(a))} … ${dayText(fromEpochDay(b))} does not overlap the run (${dayText(fromEpochDay(runStart))} … ${dayText(fromEpochDay(runEnd))}); the curtailment report covers the whole run`
		);
		a = runStart;
		b = runEnd;
	} else if (a < runStart || b > runEnd) {
		warnings.push(
			`reporting window ${dayText(fromEpochDay(a))} … ${dayText(fromEpochDay(b))} is clipped to the run (${dayText(fromEpochDay(runStart))} … ${dayText(fromEpochDay(runEnd))})`
		);
		a = Math.max(a, runStart);
		b = Math.min(b, runEnd);
	}
	return { from: a - runStart, to: b - runStart, reportStart: fromEpochDay(a), reportEnd: fromEpochDay(b) };
}

/**
 * A unit's river abstractions' pools for the water account (engine ≥ 1.65.0):
 * their storage summed per day, in `river.takes` order, and their start
 * (full, or a resumed run's). {} without a pool. A pool is storage only
 * (engine ≥ 1.86.0, issue #523 B2), so it has no evaporation to account.
 */
function poolAccount(p: PlanNode, r: NodeResult, days: number): { pool?: { storage: Float64Array; initialM3: number } } {
	const tk = p.river?.takes;
	if (!tk || !r.riverTakes || !tk.some((x) => x.pool)) return {};
	const storage = new Float64Array(days);
	let initialM3 = 0;
	tk.forEach((x, a) => {
		if (!x.pool) return;
		initialM3 += p.initialPoolM3 ? p.initialPoolM3[a]! : x.pool.capM3;
		const q = r.riverTakes!.pool[a]!;
		for (let t = 0; t < days; t++) storage[t]! += q[t]!;
	});
	return { pool: { storage, initialM3 } };
}

/**
 * An other water user's pump over the run (engine ≥ 1.58.0): the mean river
 * take and the mean demand the pump left unmet, and the days it did (more
 * than float noise of the day's take).
 */
function pumpMeans(river: Float64Array, limited: Float64Array, mean: (a: ArrayLike<number>) => number): Pick<UserSummary, 'avgRiverAbstractionM3Day' | 'avgPumpLimitedM3Day' | 'daysPumpLimited'> {
	let days = 0;
	for (let t = 0; t < limited.length; t++) if (limited[t]! > 1e-9 * Math.max(1, river[t]!)) days++;
	return { avgRiverAbstractionM3Day: mean(river), avgPumpLimitedM3Day: mean(limited), daysPumpLimited: days };
}

/**
 * A river abstraction's pump over the run (engine ≥ 1.66.0, docs/model.md
 * §2.7j): the mean demand its pump left unmet although the water was there,
 * and the days it did (more than float noise of the day's take), as an other
 * water user's pumpMeans counts them.
 */
function takePumpMeans(got: Float64Array, limited: Float64Array, mean: (a: ArrayLike<number>) => number): Pick<RiverTakeSummary, 'avgPumpLimitedM3Day' | 'daysPumpLimited'> {
	const { avgPumpLimitedM3Day, daysPumpLimited } = pumpMeans(got, limited, mean);
	return { avgPumpLimitedM3Day: avgPumpLimitedM3Day!, daysPumpLimited: daysPumpLimited! };
}

/** Series labels that read differently on an other water user (WP-1.33). */
/** A unit with demand objects (engine ≥ 1.7.0): its demand, supply and return are its crops' and its objects' together. */
const OBJECT_LABELS: Record<string, string> = {
	demand: 'Demand (irrigation abstraction + demand objects)',
	supplied: 'Supplied (irrigation + demand objects)',
	deficit: 'Deficit (irrigation + demand objects)',
	return_flow: 'Return flow (irrigation losses + demand objects)'
};

const USER_LABELS: Record<string, string> = {
	demand: 'Demand from the river',
	supplied: 'Taken from the river',
	deficit: 'Demand not met'
};

/** Run warning when no calibration record is chosen and both a gauge and a logger record exist (issue #1). */
export const DEFAULT_GAUGE_PICK_WARNING =
	'calibrated against the observed gauge flow by default: the project also has a logger flow record and no calibration record is chosen. ' +
	'The two may not measure the same river; choose the record in Calibration → Calibration record → Compare with.';

/**
 * The flow record calibration compares against ([Flow data] rUseFlow): the
 * configured kind when that series exists, else observed gauge flow, else the
 * logger. With no kind configured and both a gauge and a logger record, the
 * default pick of the gauge is never silent: it adds a run warning, because a
 * workbook "gauge" column can be a neighbouring river's gauge.
 */
export function pickObservedKind(
	wanted: CalibrationFlowKind | null,
	series: ModelInput['series'],
	warnings: string[]
): CalibrationFlowKind | null {
	if (wanted) {
		if (series[wanted]) return wanted;
		warnings.push(warn('calibration.flowKindMissing', { kind: wanted }, `calibration flow series "${wanted}" is missing; using the default observed series`));
	} else if (series.flow_observed_m3s && series.flow_logger_m3s) {
		warnings.push(warn('calibration.defaultGaugePick', {}, DEFAULT_GAUGE_PICK_WARNING));
	}
	return series.flow_observed_m3s ? 'flow_observed_m3s' : series.flow_logger_m3s ? 'flow_logger_m3s' : null;
}

/**
 * CHIRPS as uploaded and, beside it, CHIRPS × its calendar month's bias factor
 * (§2.4b) on every day it has a value, not only the fallback days, so the two
 * columns can be read side by side. Rain used still only takes the corrected
 * value where the catchment rain is blank. The corrected column, and the
 * factor column beside it (the day's calendar-month factor, NaN for a month
 * without one), are left out when the setting is 'none' or no month has a
 * factor; a month without a factor keeps its raw value. Missing CHIRPS days
 * are NaN, so charts show gaps.
 */
export function chirpsColumns(
	chirps: DailySeries | undefined,
	corr: ChirpsCorrection | null,
	start: number,
	days: number,
	month: Uint8Array
): { key: string; label: string; unit: string; values: number[] }[] {
	if (!chirps) return [];
	const raw = alignSeries(chirps, start, days).map((v) => (v === null ? NaN : v));
	const out = [{ key: 'rain_chirps', label: 'CHIRPS rain as uploaded', unit: 'mm', values: raw }];
	if (corr?.mode === 'monthly' && corr.months.some((m) => m.factor !== null)) {
		// The day's own fit range's factor with a CHIRPS fit period (engine ≥ 0.29.0), else its calendar month's.
		const factor = corr.fitPeriod?.segments.length
			? Array.from({ length: days }, (_, t) => chirpsFactorOn(corr, start + t) ?? NaN)
			: Array.from(month, (m) => corr.months[m - 1]!.factor ?? NaN);
		const corrected = raw.map((v, t) => (Number.isNaN(factor[t]!) ? v : v * factor[t]!));
		out.push({ key: 'rain_chirps_corrected', label: 'CHIRPS rain bias-corrected (× monthly factor)', unit: 'mm', values: corrected });
		out.push({ key: 'chirps_factor', label: 'CHIRPS bias factor for the month', unit: '×', values: factor });
		// The gap map (engine ≥ 1.53.0, CR-23): what a gap day reads, on every day, as rain_chirps_corrected is.
		const mapper = chirpsQuantileMapper(corr, chirps);
		if (mapper) {
			const mapped = corrected.map((v, t) => mapper(start + t) ?? v);
			out.push({ key: 'rain_chirps_mapped', label: 'CHIRPS rain bias-corrected and quantile-mapped (wet days, month totals kept)', unit: 'mm', values: mapped });
		}
	}
	return out;
}

/** The correction as a run summary keeps it: without the gap map's tables and a snapshot's lead (they stay with the pinned fit, as a rain-source period's tables do). */
function summaryCorrection(c: ChirpsCorrection | null): ChirpsCorrection | null {
	if (!c?.quantileMap?.tables && !c?.quantileMap?.lead) return c;
	const { tables: _tables, lead: _lead, ...qm } = c.quantileMap;
	return { ...c, quantileMap: qm };
}

/** Daily net irrigation demand per node (zeros for gauges and crop-less farms). */
function buildDemand(
	input: ModelInput,
	settings: ProjectSettings,
	days: number,
	month: Uint8Array,
	aligned: (k: SeriesKind) => (number | null)[],
	warnings: string[],
	factorFrom: number,
	warm: { captureAt?: number; soilStoreM3?: readonly number[] } = {},
	datedOf?: DatedFactorOf
): { net: Float64Array; netBase?: Float64Array; gross: Float64Array; rainOffset: Float64Array; soilWater: Float64Array; efficiency: (farmEfficiency: number) => number; storeAtM3?: number }[] {
	const { nodes, crops: cropDefs, cropAreas } = input.model;
	const crops: Crop[] = cropDefs.map((c) => {
		// A crop's legacy own efficiency (engine 0.43.0–1.71.0, a snapshot or older document); one outside (0, 1] falls back to the farm's.
		if (c.irrigationSystemId == null && c.irrigationEfficiency != null && ownCropEfficiency(c.irrigationEfficiency) === undefined)
			warnings.push(`crop "${c.name}": irrigation efficiency ${String(c.irrigationEfficiency)} is not in (0, 1]; using the unit's`);
		return { id: c.id, name: c.name, cropFactor: monthly(c.cropFactor, `crop factors for "${c.name}"`, warnings) };
	});
	// Each planting's efficiency (engine ≥ 1.72.0): its system on the unit, else its crop's, from the project's table.
	const plantingEfficiency = plantingEfficiencyResolver(cropDefs, input.model.irrigationSystems, warnings);
	const cropIds = new Set(crops.map((c) => c.id));
	// Crops and crop areas are summed in id order (crop id, then area), not
	// list order, so a farm's demand is the same to the last bit however the
	// lists are ordered: a last-bit difference can tip a dam at its drought
	// trigger or at empty (docs/model.md §6, order invariance).
	crops.sort((a, b) => cmpStr(a.id, b.id));
	const sortedAreas = [...cropAreas].sort((a, b) => cmpStr(a.nodeId, b.nodeId) || cmpStr(a.cropId, b.cropId) || a.areaM2 - b.areaM2);

	// [Flow data] R "Use rain": first present of catchment / CHIRPS / forecast,
	// zeroed at or below the rain threshold.
	const catchment = aligned('rain_catchment_mm');
	const chirps = aligned('rain_chirps_mm');
	const forecast = aligned('rain_forecast_mm');
	const thr = settings.calibration.rainThresholdMm;
	const rain = new Float64Array(days);
	for (let t = 0; t < days; t++) {
		rain[t] = aboveRainThreshold(catchment[t] ?? chirps[t] ?? forecast[t] ?? 0, thr);
	}

	const wy = new Uint8Array(days);
	for (let t = 0; t < days; t++) wy[t] = waterYearIndex(month[t]!);

	// Daily A-pan (engine ≥ 0.38.0, issue #45): on the days it covers, gross demand is that day's A-pan × the crop factors.
	const apanDay = apanDailyMm(aligned('evap_apan_mm'));

	// Effective-rain fraction: one for the year, or the month's (engine ≥ 0.43.0, issue #54).
	const erMonthly = settings.effectiveRainFractionMonthly;
	let erFraction: number | Float64Array = settings.effectiveRainFraction;
	if (erMonthly) {
		erFraction = new Float64Array(days);
		for (let t = 0; t < days; t++) erFraction[t] = erMonthly[wy[t]!]!;
	}

	const farmOnly = (e: number) => e;
	let anyArea = false;
	const out = nodes.map((node, ni) => {
		const d = { net: new Float64Array(days), gross: new Float64Array(days), rainOffset: new Float64Array(days), soilWater: new Float64Array(days), efficiency: farmOnly };
		if (node.kind !== 'farm') return d;
		const areas = new Map<string, number>();
		const plantings: PlantingEfficiency[] = [];
		let cropped = 0;
		for (const ca of sortedAreas) {
			if (ca.nodeId !== node.id) continue;
			if (!cropIds.has(ca.cropId)) {
				warnings.push(`unit "${node.name}" has an area for an unknown crop; ignored`);
				continue;
			}
			areas.set(ca.cropId, (areas.get(ca.cropId) ?? 0) + ca.areaM2);
			const e = plantingEfficiency(ca);
			plantings.push({ cropId: ca.cropId, areaM2: ca.areaM2, ...(e !== undefined ? { efficiency: e } : {}) });
			cropped += ca.areaM2;
		}
		if (cropped === 0) return d;
		anyArea = true;
		// A-pan per hydro unit (engine ≥ 1.117.0, §2.3b): the unit's own row, else the catchment's (no daily series under it).
		const apan = apanRowOf(settings, node.id) as Monthly;
		const gross = grossFarmDemandM3PerDay(apan, crops, areas, settings.februaryDays);
		if (apanDay) {
			const k = cropFactorAreaM2(crops, areas);
			for (let t = 0; t < days; t++) {
				const a = apanDay[t]!;
				d.gross[t] = a === a ? (k[wy[t]!]! * a) / 1000 : gross[wy[t]!]!;
			}
		} else for (let t = 0; t < days; t++) d.gross[t] = gross[wy[t]!]!;
		// Effective rain carries over through the soil-water store (N3, engine ≥ 0.14.0).
		const f = farmDailyDemand(d.gross, cropped, rain, erFraction, settings.effectiveRainStoreMm, {
			...(warm.soilStoreM3 ? { initialM3: warm.soilStoreM3[ni] ?? 0 } : {}),
			...(warm.captureAt !== undefined ? { captureAt: warm.captureAt } : {})
		});
		// A demand factor (engine ≥ 0.41.0, the demand.scale scenario op) scales the crop water
		// requirement F after the store, so the rain used, the store and the gross demand stay as they were;
		// from settings.demandFactorFrom on (engine ≥ 0.44.0, the seasonal outlook), else every day.
		// × the crops' own factor (engine ≥ 1.45.0, demand.scale with part 'crops').
		const factor = unitPartFactor(node, 'crops', warnings);
		// × its dated factors on their days (engine ≥ 1.82.0, demand.scale with from/to), the unit's and the crops'.
		const dated = datedOf?.(node, 'crops', warnings) ?? null;
		// The requirement before the factor (engine ≥ 1.70.0): a full allocation fits its factor on it (§2.12a).
		const netBase = (factor || dated) && factorFrom < days ? Float64Array.from(f.net) : undefined;
		if (factor) for (let t = factorFrom; t < days; t++) f.net[t]! *= factor[wy[t]!]!;
		if (dated) for (let t = factorFrom; t < days; t++) f.net[t]! *= dated[t]!;
		// Plantings under their own irrigation system (engine ≥ 0.43.0 per crop, 1.72.0 per unit): weighted by their annual requirement at the monthly A-pan.
		const efficiency = (e: number) => unitIrrigationEfficiency(e, crops, plantings, apan);
		return { net: f.net, ...(netBase ? { netBase } : {}), gross: d.gross, rainOffset: f.used, soilWater: f.storeMm, efficiency, ...(f.storeAtM3 !== undefined ? { storeAtM3: f.storeAtM3 } : {}) };
	});
	// With a daily A-pan series the run's A-pan warning (prepare.ts) says which days fall back to these zeros.
	if (anyArea && !apanDay && settings.apanMm.every((v) => v === 0)) {
		warnings.push('A-pan evaporation is 0 for every month, so irrigation demand is 0');
	}
	return out;
}
