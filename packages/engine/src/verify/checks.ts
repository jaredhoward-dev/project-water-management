// Physical invariants of a model run. runModel runs them on every run and
// reports the result in summary.verification (./verify.ts); the random-network
// fuzz tests (../run.invariants.test.ts), the example catchments (backend) and
// the client catchment (when data/ is present) assert them. Each check returns the first broken
// property as text, or null. They state what must hold for *any* sound water
// balance (mass conservation, bounds, limits honoured, totals that add up),
// not what the workbook happens to produce, so they stay valid when the
// algorithms change. See docs/model.md §6 "Verification".
import { fromEpochDay, isIsoDate, monthOfEpochDay, toEpochDay, waterYearIndex, waterYearOf } from '../calendar';
import { demandFactorStart, hasDatedDemandFactor } from '../demand';
import { compareAllocations, DEFAULT_ALLOCATION_TOLERANCE } from '../allocations/compare';
import { INTAKE_SERIES } from '../allocations/intake';
import { ALLOCATION_SERIES, dailyLimits, inForceOver, limitBoundKind, matchAllocations, outsideMonths, registeredOver, resolveAllocationMode, yearBudgets } from '../allocations/mode';
import { excludedDayMask, exclusionRanges, sanitizeExclusions } from '../calibrate/provenance';
import { boreholeOf, boreholesByNode, type PlanBorehole } from '../network/boreholes';
import { curveAreaAt, fixedReleaseRoom, passInflowTarget, resolveDamCurve, resolveRelease } from '../network/dam';
import { abstractionStartDay, capacityScaleOf, DAM_CAPACITY_SERIES } from '../network/development';
import { landCoverReduction, lowFlowThreshold, resolveLandCover } from '../network/landcover';
import { ewrSplitDays, naturalMarShares } from '../network/ewrSplit';
import { EWR_BINDING_SERIES } from '../network/bindingSeries';
import { canMove, externalRuleKeys, externalRules, farmRules, readRuleVolumes, transferRuleKey } from '../network/transferSeries';
import { transferActiveMonths, transferDailyLimit } from '../network/transferRates';
import { diversionWant, isRiverOfftake, offtakeOf, offtakeReturnAt } from '../network/offtake';
import { expandTransferSplits, splitPieceOf } from '../network/transferSplits';
import { reachLossDay, reachLossOf, REACH_LOSS_SERIES, SENIOR_REACH_LOSS_SERIES } from '../network/reachLoss';
import { BASEFLOW_GAIN_SERIES, BASEFLOW_LOSS_SERIES, baseflowLossDay, baseflowOf } from '../network/baseflow';
import { cmpStr } from '../order';
import { divertCapacityToday, handsOffToday, operatingOf, supplyOf, type PlanSupply } from '../network/supply';
import { BASIC_NEEDS_SERIES, basicNeedsM3Day, dayFloor, demandObjectsByNode, objectDemandKey, objectMonthlyM3Day, objectReturnShare, objectSuppliedKey, supplyLevels } from '../network/demandObjects';
import { scheduleFactors } from '../network/demandSchedule';
import { cropSharesOf, REMOTE_SERIES } from '../network/cropSupply';
import { hasPumpLimit, riverPoolKey, riverPumpLimitedKey, riverShortKey, riverSourcesOf, riverTakeKey, RIVER_TAKE_SERIES, type PlanTake } from '../network/riverSource';
import { resolveDroughtRestriction, restrictionCutKey, RESTRICTION_SERIES, userRestrictionShare } from '../network/restriction';
import { dailyDemandFactor, damWorkings, inputApanUnits, lakeEvaporationMmDay, runEfficiency } from './workings';
import { CHECK_GAUGE_FLOW_KEY, DEMAND_PARTS, defaultProjectSettings, runReturnFlow, type AllocationLimitBound, type CurtailmentFarm, type DemandObject, type DemandPart, type DroughtRestrictionRule, type EwrComplianceGrid, type ModelInput, type ModelOutput, type NetworkNode, type Transfer, UNIT_RAIN_SERIES } from '../project';
import { RAIN_SOURCE_CODE, RAIN_SOURCE_COLUMN } from '../rainSourcePeriods';
import { FLOW_DAY_FLAGS, FLOW_QUALITY_COLUMN } from '../calibrate/dayFlags';
import { lowFlowThresholds, resolveQualityFlags } from '../calibrate/qualityFlagSettings';
import { FLOW_FILL_COLUMNS } from '../flowGapFill';

const tol = (x: number) => 1e-6 + 1e-9 * Math.abs(x);

type SeriesMap = Map<string, number[]>;
const seriesMap = (out: ModelOutput): SeriesMap => new Map(out.series.map((s) => [`${s.nodeId}|${s.key}`, s.values]));

/**
 * Daily balance identities and bounds, every node, every day:
 * - every value finite (observed flow may be NaN on missing days, the Reserve
 *   rule requirement outside complete months);
 * - routed inflow = Σ upstream outflow less the bed losses of the reaches
 *   between (engine ≥ 1.75.0; gauges pass it through), each loss MIN(cap,
 *   f × outflow) as the node's setting gives it;
 * - farm balance H + I + J + rain on dam + Q[t−1] = U + G − T + evaporation
 *   + Q (T = return flow β·(1 − e)·G, audit N1; rain on the dam and
 *   evaporation from it, audit N2; seepage is part of U, less the share lost
 *   from the catchment, WP-3.5, which is a loss here), each loss ≥ 0;
 * - 0 ≤ storage ≤ capacity, spill only from a full dam, 0 ≤ supplied ≤ demand,
 *   deficit = demand − supplied, EWR shortfall = MIN(U − Z, 0) ≤ 0;
 * - transfers net to zero across farms each day;
 * - the catchment balance closes over the run: opening storage + runoff =
 *   outflow + consumptive use + closing storage.
 */
/** Each day's calendar month (1–12), monthOfEpochDay(day0 + t), for a day loop that reads it many times. */
function calendarMonths(day0: number, days: number): Uint8Array {
	const m = new Uint8Array(days);
	for (let t = 0; t < days; t++) m[t] = monthOfEpochDay(day0 + t);
	return m;
}
// ewr_rule (engine ≥ 0.21.0) is NaN outside complete calendar months: a part
// month at either end of the run is not assessed against the Reserve rules.
// ewr_binding_site (engine ≥ 1.5.0) is NaN on a day the farm isn't charged: no site set a charge.
// rain_areal (engine ≥ 1.13.0) is rain_final × the areal factor, so NaN where rain_final is.
// rain_source (every run with rain from engine 1.27.0) is NaN where no source has a value, as rain_final is.
// observed_flow_filled / observed_flow_other_filled (engine ≥ 1.23.0) are NaN on every day the gap fill didn't fill.
// rain_chirps_mapped (engine ≥ 1.53.0, the CHIRPS gap map) is NaN where rain_chirps_corrected is (checkChirpsGapMap).
/**
 * A cap's room and left columns are blank (NaN) on a day the source isn't capped, none of the unit's
 * allocations of it being in force (engine ≥ 1.70.0); checkAllocations holds them finite on every other day.
 */
const ALLOCATION_CAP_COLUMNS = [ALLOCATION_SERIES.surfaceRoom.key, ALLOCATION_SERIES.groundwaterRoom.key, ALLOCATION_SERIES.surfaceLeft.key, ALLOCATION_SERIES.groundwaterLeft.key];
/** A cap's room column on day t as a limit: Infinity without the column, or on a blank day (an uncapped water year). */
const capRoomOn = (c: ArrayLike<number> | undefined, t: number): number => {
	const v = c?.[t];
	return v === undefined || Number.isNaN(v) ? Infinity : v;
};
/**
 * What a unit's dam rules sent out of the catchment each day (engine ≥
 * 1.86.0), from their own `transfer_rule@` series: its surface use under an
 * allocation cap and in the comparison (engine ≥ 1.88.0,
 * docs/engine-audit.md X1). Null without such a rule (or its series).
 */
function externalSent(input: ModelInput, nodeId: string, get: SeriesMap, days: number): Float64Array | null {
	const list = externalRuleKeys(expandTransferSplits(input.model.transfers), nodeId).flatMap((k) => {
		const v = get.get(`${nodeId}|${k}`);
		return v ? [v] : [];
	});
	if (!list.length) return null;
	const out = new Float64Array(days);
	for (const v of list) for (let t = 0; t < days; t++) out[t] = out[t]! + (v[t] ?? 0);
	return out;
}
/** A surface room column less what was sent out of the catchment first, never below 0; a blank day stays blank. */
function roomAfterExternal(room: ArrayLike<number> | undefined, ext: Float64Array | null): ArrayLike<number> | undefined {
	if (!room || !ext) return room;
	return Float64Array.from({ length: room.length }, (_, t) => (Number.isNaN(room[t]!) ? NaN : ext[t]! > 0 ? Math.max(0, room[t]! - ext[t]!) : room[t]!));
}
const GAPPY_SERIES = new Set(['observed_flow', 'observed_flow_other', CHECK_GAUGE_FLOW_KEY, FLOW_FILL_COLUMNS.observed_flow.values.key, FLOW_FILL_COLUMNS.observed_flow_other.values.key, 'rain_final', 'rain_areal', 'rain_source', 'rain_chirps', 'rain_chirps_corrected', 'rain_chirps_mapped', 'chirps_factor', 'ewr_rule', 'ewr_binding_site', ...ALLOCATION_CAP_COLUMNS]);

/**
 * A unit's enabled demand objects (engine ≥ 1.7.0) as the run stored them:
 * each one's demand and supply series, return share and supply level; null
 * for a unit without any, an error when a series is missing.
 */
interface ObjectColumns {
	demand: number[][];
	supplied: number[][];
	returnShare: number[];
	/** Each object's supply level (engine ≥ 1.64.0, supplyLevels): 0 first, the crops at cropLevel, `levels` in all. */
	tier: number[];
	cropLevel: number;
	levels: number;
	monthly: Float64Array[];
	/** Each object's schedule factor per day (engine ≥ 1.17.0), recomputed from the model; null without one. */
	schedule: (Float64Array | null)[];
	/** Each object's basic-needs floor (engine ≥ 1.44.0), recomputed from the model; null without one. */
	floor: (number | null)[];
	/** Each object's category, for its part's demand factor (engine ≥ 1.45.0). */
	category: DemandObject['category'][];
}
function objectColumns(input: ModelInput, n: NetworkNode, get: SeriesMap, run: Pick<ModelOutput, 'startDate' | 'days'>): ObjectColumns | string | null {
	const list = demandObjectsByNode(input.model, []).get(n.id);
	if (!list) return null;
	const order = supplyLevels(list);
	const out: ObjectColumns = { demand: [], supplied: [], returnShare: [], tier: order.level, cropLevel: order.cropLevel, levels: order.count, monthly: [], schedule: [], floor: [], category: [] };
	for (const o of list) {
		const d = get.get(`${n.id}|${objectDemandKey(o.id)}`);
		const g = get.get(`${n.id}|${objectSuppliedKey(o.id)}`);
		if (!d || !g) return `${n.id}: demand object ${o.id} has no ${d ? 'supplied' : 'demand'} series`;
		out.demand.push(d);
		out.supplied.push(g);
		out.returnShare.push(objectReturnShare(o));
		out.monthly.push(objectMonthlyM3Day(o, []));
		out.schedule.push(scheduleFactors(o.schedule, toEpochDay(run.startDate), run.days, [], ''));
		out.floor.push(basicNeedsM3Day(o));
		out.category.push(o.category);
	}
	return out;
}

/** Return flow of a unit on day t: β(1 − e) × what its crops got + Σ each object's return share × what it got. */
function unitReturn(G: number, returnPerSupplied: number, objs: ObjectColumns | null, t: number): number {
	if (!objs) return G * returnPerSupplied;
	let got = 0;
	let back = 0;
	for (let k = 0; k < objs.supplied.length; k++) {
		got += objs.supplied[k]![t]!;
		back += objs.returnShare[k]! * objs.supplied[k]![t]!;
	}
	return (G - got) * returnPerSupplied + back;
}

/** A unit's river abstractions and their published columns (engine ≥ 1.65.0, docs/model.md §2.7j). */
interface RiverColumns {
	takes: PlanTake[];
	cropsOnRiver: boolean;
	/** The share of the crop demand the crops' take is asked for (engine ≥ 1.73.0: a crop supply table's river share; 1 otherwise). */
	cropShare: number;
	objOnRiver: Uint8Array;
	got: number[][];
	pool: (number[] | null)[];
	/** The pump-limited column (engine ≥ 1.66.0), exactly with a pump capacity; null without one. */
	pumpLimited: (number[] | null)[];
	/** The unmet-demand column (engine ≥ 1.111.0), on every abstraction. */
	short: number[][];
}

/**
 * The prefix of the pool evaporation column engines 1.65.0–1.85.x published.
 * A pool is storage only from engine 1.86.0 (issue #523 B2), so such a
 * column is always stray.
 */
const LEGACY_POOL_EVAPORATION_PREFIX = 'river_pool_evaporation@';

/**
 * A unit's river abstractions as the model states them and the run's columns
 * for each: null without any; an error when a take's column is missing, or a
 * river_take@ column has no abstraction behind it.
 */
function riverColumns(input: ModelInput, n: NetworkNode, get: SeriesMap, out: ModelOutput): RiverColumns | string | null {
	const river = riverSourcesOf(n, demandObjectsByNode(input.model, []).get(n.id), []).river;
	const prefixes = [RIVER_TAKE_SERIES.take.prefix, RIVER_TAKE_SERIES.pool.prefix, LEGACY_POOL_EVAPORATION_PREFIX, RIVER_TAKE_SERIES.pumpLimited.prefix, RIVER_TAKE_SERIES.short.prefix];
	const stray = out.series.find(
		(x) =>
			x.nodeId === n.id &&
			prefixes.some((p) => x.key.startsWith(p)) &&
			!river?.takes.some(
				(k) =>
					x.key === riverTakeKey(k.key) ||
					x.key === riverShortKey(k.key) ||
					(k.pool && x.key === riverPoolKey(k.key)) ||
					(hasPumpLimit(k) && x.key === riverPumpLimitedKey(k.key))
			)
	);
	if (stray) return `${n.id}: a ${stray.key} column without the river abstraction behind it`;
	if (!river) return null;
	const cols: RiverColumns = { takes: river.takes, cropsOnRiver: river.cropsOnRiver, cropShare: river.cropShare, objOnRiver: river.objOnRiver, got: [], pool: [], pumpLimited: [], short: [] };
	for (const k of river.takes) {
		const g = get.get(`${n.id}|${riverTakeKey(k.key)}`);
		const p = k.pool ? get.get(`${n.id}|${riverPoolKey(k.key)}`) : null;
		if (!g || (k.pool && !p)) return `${n.id}: river abstraction ${k.key} has no ${!g ? 'take' : 'pool'} column`;
		// Its pump's limit (engine ≥ 1.66.0): exactly with a pump capacity.
		const pl = hasPumpLimit(k) ? get.get(`${n.id}|${riverPumpLimitedKey(k.key)}`) : null;
		if (!pl && hasPumpLimit(k)) return `${n.id}: river abstraction ${k.key} has a pump capacity and no pump-limited column`;
		// Its unmet demand (engine ≥ 1.111.0): on every abstraction.
		const sh = get.get(`${n.id}|${riverShortKey(k.key)}`);
		if (!sh) return `${n.id}: river abstraction ${k.key} has no unmet-demand column`;
		cols.short.push(sh);
		cols.got.push(g);
		cols.pool.push(p ?? null);
		cols.pumpLimited.push(pl ?? null);
	}
	return cols;
}

/**
 * What a unit with river abstractions asks its dam side for each day (engine
 * ≥ 1.65.0, docs/model.md §2.7j): its dam-sourced demands, the crops' F ÷ e
 * when theirs and each dam-sourced object's demand, cut by the drought
 * restriction's level when the rule is on; null for a unit without river
 * abstractions (its sources are asked for all of its demand).
 */
function damSideAsk(input: ModelInput, n: NetworkNode, get: SeriesMap, out: ModelOutput): number[] | null {
	const riv = riverSourcesOf(n, demandObjectsByNode(input.model, []).get(n.id), []).river;
	// A crop supply table that splits the crops (engine ≥ 1.73.0) asks the dam side for its share of them.
	const shares = cropSharesOf(n, []).shares;
	if (!riv && !shares) return null;
	const cds = shares ? shares.dam : riv!.cropsOnRiver ? 0 : 1;
	const objs = objectColumns(input, n, get, out);
	const F = get.get(`${n.id}|crop_requirement`);
	if (typeof objs === 'string' || !F) return null;
	const e = runEfficiency(input, n);
	const DR = get.get(`${n.id}|${RESTRICTION_SERIES.restricted.key}`);
	const rule = DR ? resolveDroughtRestriction(input.settings.droughtRestriction, []) : null;
	const LV = get.get(`${n.id}|${RESTRICTION_SERIES.level.key}`) ?? get.get(`null|${RESTRICTION_SERIES.level.key}`);
	const ask = new Array<number>(out.days).fill(0);
	for (let t = 0; t < out.days; t++) {
		const lvl = LV ? LV[t]! : 0;
		let a = cds * (rule ? (F[t]! * (1 - checkedCut(rule, lvl, 'crops'))) / e : F[t]! / e);
		if (objs)
			for (let k = 0; k < objs.demand.length; k++) {
				if (riv?.objOnRiver[k]) continue;
				a += rule ? checkedObjectDemand(objs.demand[k]![t]!, checkedCut(rule, lvl, objs.category[k]!), objs.floor[k]!) : objs.demand[k]![t]!;
			}
		ask[t] = a;
	}
	return ask;
}

/**
 * The `rain_source` column (every run with rain from engine 1.27.0) against
 * `rain_final`: blank on exactly the days rain_final is, and without
 * rain-source periods only catchment, CHIRPS or forecast, the fall-through
 * order both are built with (rainSourceCodes, reference/wr2012.ts runRain).
 */
export function checkRainSource(out: ModelOutput): string | null {
	const final = out.series.find((s) => s.nodeId === null && s.key === 'rain_final')?.values;
	const source = out.series.find((s) => s.nodeId === null && s.key === RAIN_SOURCE_COLUMN.key)?.values;
	if (!final || !source) return null;
	if (source.length !== final.length) return `rain_source has ${source.length} days, rain_final ${final.length}`;
	const periods = (out.summary.rainSource?.periods.length ?? 0) > 0;
	// A gap-filling product (engine ≥ 1.101.0, settings.gapRain) adds its own codes: ERA5-Land only when chosen, IMERG Late
	// only with imergLate and from the first day it may fill (the day after the chosen products' last reading).
	const gap = out.summary.gapRain ?? null;
	const tailFrom = gap?.tailFrom ? toEpochDay(gap.tailFrom) - toEpochDay(out.startDate) : Infinity;
	const plain: number[] = [RAIN_SOURCE_CODE.catchment, RAIN_SOURCE_CODE.chirps, RAIN_SOURCE_CODE.forecast];
	if (gap && gap.product !== 'chirps') plain.push(RAIN_SOURCE_CODE.era5l);
	if (gap?.product === 'era5l') plain.splice(plain.indexOf(RAIN_SOURCE_CODE.chirps), 1);
	for (let t = 0; t < final.length; t++) {
		const v = source[t]!;
		if (Number.isNaN(v) !== Number.isNaN(final[t]!)) return `rain_source[${t}] is ${v} where rain_final is ${final[t]}`;
		if (v === RAIN_SOURCE_CODE.imergLate && gap?.imergLate && t >= tailFrom) continue;
		if (!periods && !Number.isNaN(v) && !plain.includes(v)) return `rain_source[${t}] is ${v} in a run without rain-source periods${gap ? ' that its gap-filling product allows' : ''}`;
	}
	return null;
}

/**
 * The CHIRPS gap map's column (engine ≥ 1.53.0, CR-23) against
 * `rain_chirps_corrected`: blank on exactly the same days, never below 0
 * where CHIRPS isn't, and over every calendar month the run holds whole,
 * the same total: the map moves rain between a month's days, never in or
 * out of the month (docs/model.md §2.4b *Quantile map*). And the rain the
 * run used on a day CHIRPS filled (`rain_source` 2, `rain_final`) is the
 * column's value: the fill and the column come from separate calls.
 */
export function checkChirpsGapMap(out: ModelOutput): string | null {
	const mapped = out.series.find((s) => s.nodeId === null && s.key === 'rain_chirps_mapped')?.values;
	const corrected = out.series.find((s) => s.nodeId === null && s.key === 'rain_chirps_corrected')?.values;
	if (!mapped) return null;
	if (!corrected || corrected.length !== mapped.length) return 'rain_chirps_mapped without a rain_chirps_corrected of the same length';
	const d0 = toEpochDay(out.startDate);
	let month = -1;
	let from = 0;
	let a = 0;
	let b = 0;
	const close = (t: number): string | null => {
		// A month is whole when it starts on the 1st inside the run and its last day (t − 1) is the month's last.
		const whole = (from > 0 || monthOfEpochDay(d0 - 1) !== month) && monthOfEpochDay(d0 + t) !== month;
		if (whole && Math.abs(a - b) > 1e-9 * Math.max(1, Math.abs(b))) return `rain_chirps_mapped totals ${a} over days ${from}–${t - 1}, the corrected CHIRPS ${b}`;
		return null;
	};
	const final = out.series.find((s) => s.nodeId === null && s.key === 'rain_final')?.values;
	const source = out.series.find((s) => s.nodeId === null && s.key === RAIN_SOURCE_COLUMN.key)?.values;
	if (final && source) {
		for (let t = 0; t < mapped.length; t++) {
			if (source[t] === RAIN_SOURCE_CODE.chirps && final[t] !== mapped[t]) return `rain_final[${t}] is ${final[t]} on a CHIRPS day, rain_chirps_mapped ${mapped[t]}`;
		}
	}
	for (let t = 0; t < mapped.length; t++) {
		const x = mapped[t]!;
		const y = corrected[t]!;
		if (Number.isNaN(x) !== Number.isNaN(y)) return `rain_chirps_mapped[${t}] is ${x} where rain_chirps_corrected is ${y}`;
		if (x < 0 && !(y < 0)) return `rain_chirps_mapped[${t}] is ${x}`;
		const m = monthOfEpochDay(d0 + t);
		if (m !== month) {
			if (month !== -1) {
				const bad = close(t);
				if (bad) return bad;
			}
			month = m;
			from = t;
			a = 0;
			b = 0;
		}
		if (!Number.isNaN(x)) {
			a += x;
			b += y;
		}
	}
	return month === -1 ? null : close(mapped.length);
}

/**
 * The `observed_flow_quality` column (engine ≥ 1.48.0, ../calibrate/dayFlags.ts
 * recordFlowFlags) against the record it flags: stored once, beside the
 * scored `observed_flow` (the calibration site's node, else the catchment's),
 * as many days long, each day a class code; missing exactly where the record
 * has no reading and no gap fill, infilled exactly on the filled days, and
 * the gauged-range classes agreeing with the record's rating (settings
 * .qualityFlags; a gauge inside the network has none, and no fill). Human
 * use is never set. A run with filled days stores the column (they are
 * flagged). A column with no flagged day is allowed: a run resumed from a
 * snapshot keeps its capture run's column whatever its own days hold.
 */
export function checkFlowQuality(input: ModelInput, out: ModelOutput): string | null {
	const cols = out.series.filter((s) => s.key === FLOW_QUALITY_COLUMN.key);
	const site = out.summary.calibration?.siteNodeId ?? null;
	const fillCode = out.series.find((s) => s.nodeId === site && s.key === FLOW_FILL_COLUMNS.observed_flow.code.key)?.values;
	if (!cols.length) {
		if (out.summary.calibration && fillCode?.some((v) => v !== 0)) return `the scored record has gap-filled days but no ${FLOW_QUALITY_COLUMN.key} column`;
		return null;
	}
	if (cols.length > 1) return `${cols.length} ${FLOW_QUALITY_COLUMN.key} columns; one is stored, beside the scored record`;
	const q = cols[0]!;
	if (q.nodeId !== site) return `${FLOW_QUALITY_COLUMN.key} is stored at ${q.nodeId ?? 'the catchment'}, but the run scores ${site ?? 'the outlet'}`;
	const obsCol = out.series.find((s) => s.nodeId === site && s.key === 'observed_flow');
	if (!obsCol) return `${FLOW_QUALITY_COLUMN.key} has no observed_flow beside it`;
	const obs = obsCol.values;
	if (q.values.length !== obs.length) return `${FLOW_QUALITY_COLUMN.key} has ${q.values.length} days, observed_flow ${obs.length}`;
	// The scored record's kind (summary.calibration is set whenever the column is).
	const kind = out.summary.calibration?.flowKind;
	const resolved = resolveQualityFlags(input.settings.qualityFlags);
	const rating = site === null && kind ? resolved.ratings[kind] : undefined;
	const hi = rating?.gaugedMaxM3s ?? null;
	const lo = rating?.gaugedMinM3s ?? null;
	// The low-flow periods (engine ≥ 1.90.0, issue #557): the outlet records' only, like the gauged range.
	const thr = site === null && kind ? lowFlowThresholds(resolved.lowFlowPeriods, kind, toEpochDay(out.startDate), obs.length) : null;
	const SEC = 86_400;
	for (let t = 0; t < obs.length; t++) {
		const c = q.values[t]!;
		const f = FLOW_DAY_FLAGS[c];
		if (!Number.isInteger(c) || !f) return `${FLOW_QUALITY_COLUMN.key}[day ${t}] is ${c}, not a class code`;
		if (f === 'humanUse') return `${FLOW_QUALITY_COLUMN.key}[day ${t}] is human use, which no run sets`;
		const filled = !!fillCode?.[t];
		const reading = Number.isFinite(obs[t]!);
		if ((f === 'infilled') !== filled) return `${FLOW_QUALITY_COLUMN.key}[day ${t}] is ${f} where the gap fill ${filled ? 'filled the day' : 'filled nothing'}`;
		if (!filled && (f === 'missing') === reading) return `${FLOW_QUALITY_COLUMN.key}[day ${t}] is ${f} where observed_flow is ${obs[t]}`;
		if (!reading) continue;
		const m3s = obs[t]! / SEC;
		const cap = thr ? thr[t]! : NaN;
		if (f === 'periodHigh' && !(m3s > cap * (1 - 1e-12))) return `day ${t} is flagged above a low-flow period's threshold, but reads ${m3s} m³/s (threshold ${Number.isNaN(cap) ? 'none' : cap})`;
		if ((f === 'inRange' || f === 'aboveRating' || f === 'belowRating' || f === 'suspect') && m3s > cap * (1 + 1e-12))
			return `day ${t} reads ${m3s} m³/s, above the low-flow period's threshold ${cap} m³/s, but is flagged ${f}`;
		if (f === 'periodHigh') continue;
		const above = hi !== null && m3s > hi * (1 + 1e-12);
		if (f === 'aboveRating' && (hi === null || m3s <= hi * (1 - 1e-12))) return `day ${t} is flagged above the highest gauging, but reads ${m3s} m³/s (highest gauging ${hi ?? 'none'})`;
		if (f === 'belowRating' && (lo === null || !(m3s > 0) || m3s >= lo * (1 + 1e-12))) return `day ${t} is flagged below the lowest gauging, but reads ${m3s} m³/s (lowest gauging ${lo ?? 'none'})`;
		if (f === 'inRange' && (above || (lo !== null && m3s > 0 && m3s < lo * (1 - 1e-12))))
			return `day ${t} reads ${m3s} m³/s, outside the gauged range ${lo ?? '0'} … ${hi ?? '∞'} m³/s, but is flagged in range`;
	}
	return null;
}

export function checkBalance(input: ModelInput, out: ModelOutput): string | null {
	const bores = boreholesByNode(input.model, []);
	const get = seriesMap(out);
	for (const s of out.series) {
		// Inputs shown as they are: a missing day is NaN (a gap), never a made-up value.
		if (GAPPY_SERIES.has(s.key)) continue;
		for (let t = 0; t < s.values.length; t++) {
			if (!Number.isFinite(s.values[t]!)) return `${s.nodeId}/${s.key}[${t}] is ${s.values[t]}`;
		}
	}
	const rainSourceProblem = checkRainSource(out);
	if (rainSourceProblem) return rainSourceProblem;
	const gapMapProblem = checkChirpsGapMap(out);
	if (gapMapProblem) return gapMapProblem;
	const flowQualityProblem = checkFlowQuality(input, out);
	if (flowQualityProblem) return flowQualityProblem;
	const nodes = input.model.nodes;
	const outlet = nodes.find((n) => n.downstreamNodeId === null)!;
	let totIn = 0;
	let totOut = 0;
	for (const n of nodes) {
		const ups = nodes.filter((u) => u.downstreamNodeId === n.id);
		const U = get.get(`${n.id}|outflow`)!;
		// Series looked up once per node, not per day: this runs on every saved run.
		const upU = ups.map((u) => get.get(`${u.id}|outflow`)!);
		// Bed losses in the reaches from them (engine ≥ 1.75.0, docs/model.md §2.6b): null for a reach without.
		const upL = ups.map((u) => get.get(`${u.id}|${REACH_LOSS_SERIES.key}`) ?? null);
		const upAAs = ups.map((u) => get.get(`${u.id}|ewr_shortfall`)!);
		const routed = n.kind === 'gauge' ? U : get.get(`${n.id}|inflow_upstream`)!;
		for (let t = 0; t < out.days; t++) {
			let H = 0;
			for (let k = 0; k < upU.length; k++) H += upL[k] ? upU[k]![t]! - upL[k]![t]! : upU[k]![t]!;
			if (Math.abs(routed[t]! - H) > tol(H))
				return `${n.id} day ${t}: routed inflow ${H} ≠ upstream sum`;
		}
		// The bed losses of the reach below this node: the setting's MIN(cap, f × outflow), every day, and out of the catchment.
		const L = get.get(`${n.id}|${REACH_LOSS_SERIES.key}`);
		const reach = reachLossOf(n, []).reachLoss;
		if (!!L !== !!reach) return `${n.id}: ${L ? 'a bed-loss series without bed losses' : 'bed losses without a bed-loss series'}`;
		// The priority claims' share of them: only on a node with bed losses, never negative nor more than the requirement passing it.
		const SL = get.get(`${n.id}|${SENIOR_REACH_LOSS_SERIES.key}`);
		if (SL && !reach) return `${n.id}: a priority claims' bed-loss series without bed losses`;
		if (SL) {
			const zs = get.get(`${n.id}|senior_requirement`);
			if (!zs) return `${n.id}: a priority claims' bed-loss series without a priority requirement`;
			for (let t = 0; t < out.days; t++) if (SL[t]! < 0 || SL[t]! > zs[t]! + tol(zs[t]!)) return `${n.id} day ${t}: priority claims' bed losses ${SL[t]} outside [0, the requirement ${zs[t]}]`;
		}
		if (L && reach) {
			for (let t = 0; t < out.days; t++) {
				const want = reachLossDay(reach, U[t]!, monthOfEpochDay(toEpochDay(out.startDate) + t));
				if (L[t]! < 0 || Math.abs(L[t]! - want) > tol(want)) return `${n.id} day ${t}: bed losses ${L[t]} ≠ MIN(cap, f × outflow ${U[t]}) = ${want}`;
				totOut += L[t]!;
			}
		}
		if (n.kind === 'gauge') continue;
		if (n.kind === 'user') {
			const bad = checkUserDay(n, bores.get(n.id) ?? [], toEpochDay(out.startDate), get, ups, out.days);
			if (bad) return bad;
			const G = get.get(`${n.id}|supplied`)!;
			const T = get.get(`${n.id}|return_flow`)!;
			const GW = get.get(`${n.id}|groundwater_used`);
			const DEP = get.get(`${n.id}|baseflow_depletion`);
			for (let t = 0; t < out.days; t++) {
				totOut += G[t]! - T[t]! + (DEP?.[t] ?? 0);
				totIn += GW?.[t] ?? 0;
			}
			continue;
		}
		const g = (k: string) => get.get(`${n.id}|${k}`)!;
		const [F, G, W, H, I, J, Q, R, AA, Z, ABs] = ['demand', 'supplied', 'deficit', 'inflow_upstream', 'runoff', 'transfer', 'dam_storage', 'spill', 'ewr_shortfall', 'ewr_cumulative', 'ewr_shortfall_incremental'].map(g) as number[][];
		// The engine keeps full precision (docs/engine-audit.md R1): no rounding here either.
		const cap = n.damCapacityM3;
		// A dam whose capacity changes (engine ≥ 1.30.0) starts at its share of the first day's capacity.
		const ks = capacityScaleOf(n, toEpochDay(out.startDate), out.days, []);
		let qPrev = n.damInitialPct * cap * (ks?.[0] ?? 1);
		totIn += qPrev;
		// Return flow: the share r of the water supplied G, at most the losses (1 − e)·G (engine ≥ 1.71.0),
		// of the crops' part when the unit has demand objects, which return their own shares (engine ≥ 1.7.0).
		const returnPerSupplied = runReturnFlow(n.returnFlowFraction, runEfficiency(input, n));
		const objs = objectColumns(input, n, get, out);
		if (typeof objs === 'string') return objs;
		// Rain on the dam and evaporation from it (audit N2); runs before engine 0.16.0 have neither.
		const Pd = get.get(`${n.id}|rain_on_dam`);
		const Ev = get.get(`${n.id}|dam_evaporation`);
		const Sp = get.get(`${n.id}|dam_seepage`);
		// Seepage lost from the catchment (WP-3.5): present only when a share of it is.
		const SPL = get.get(`${n.id}|dam_seepage_lost`);
		// Boreholes (WP-1.34, WP-3.9): groundwater comes in with the supply and into the dam, stream depletion leaves with the river.
		const GW = get.get(`${n.id}|groundwater_used`);
		const GD = get.get(`${n.id}|groundwater_to_dam`);
		const DEP = get.get(`${n.id}|baseflow_depletion`);
		// The storage reset (engine ≥ 0.46.0): its step starts the day, an input to the balance.
		const SET = get.get(`${n.id}|dam_storage_set`);
		// River off-takes (engine ≥ 1.14.0): delivered in, taken out of the flow leaving the unit.
		const XIN = get.get(`${n.id}|offtake_in`);
		const XOUT = get.get(`${n.id}|offtake_out`);
		// Their conveyance losses seeping back to the river below this unit (engine ≥ 1.42.0), part of its outflow.
		const XRET = get.get(`${n.id}|offtake_loss_return`);
		// A crop supply table's remote share (engine ≥ 1.73.0): into this unit's crops, out of this unit's dam.
		const RIN = get.get(`${n.id}|${REMOTE_SERIES.in.key}`);
		const ROUT = get.get(`${n.id}|${REMOTE_SERIES.out.key}`);
		// River abstractions' pools (engine ≥ 1.65.0): their change leaves the unit's balance; each starts full. Storage only (engine ≥ 1.86.0): no evaporation.
		const riv = riverColumns(input, n, get, out);
		if (typeof riv === 'string') return riv;
		const poolPrev = riv ? riv.takes.map((k) => k.pool?.capM3 ?? 0) : [];
		// A unit's base-flow loss and gain (engine 1.86.0, docs/model.md §2.6b): a series exactly when the setting has one.
		const BFL = get.get(`${n.id}|${BASEFLOW_LOSS_SERIES.key}`);
		const BFG = get.get(`${n.id}|${BASEFLOW_GAIN_SERIES.key}`);
		const bf = baseflowOf(n, []).baseflow;
		if (!!BFL !== !!bf?.loses || !!BFG !== !!bf?.gains) return `${n.id}: base-flow series ${BFL ? 'loss' : ''}${BFG ? ' gain' : ''} don't match the setting`;
		for (let t = 0; t < out.days; t++) {
			let pools = 0;
			if (riv) {
				for (let a = 0; a < riv.takes.length; a++) {
					const p = riv.pool[a];
					if (!p) continue;
					const v = p[t]!;
					const capP = riv.takes[a]!.pool!.capM3;
					if (v < -1e-9 || v > capP + tol(capP)) return `${n.id} day ${t}: pool of river abstraction ${riv.takes[a]!.key} holds ${v}, outside [0, ${capP}]`;
					pools += v - poolPrev[a]!;
					poolPrev[a] = v;
				}
			}
			if (SET) {
				qPrev += SET[t]!;
				totIn += SET[t]!;
			}
			const xin = XIN?.[t] ?? 0;
			const xout = XOUT?.[t] ?? 0;
			const xret = XRET?.[t] ?? 0;
			if (xin < 0 || xout < 0 || xret < 0) return `${n.id} day ${t}: river off-take in ${xin} / out ${xout} / seepage returned ${xret} must be ≥ 0`;
			const rin = RIN?.[t] ?? 0;
			const rout = ROUT?.[t] ?? 0;
			if (rin < 0 || rout < 0) return `${n.id} day ${t}: remote dam supply in ${rin} / out ${rout} must be ≥ 0`;
			const T = unitReturn(G![t]!, returnPerSupplied, objs, t);
			const pd = Pd?.[t] ?? 0;
			const ev = Ev?.[t] ?? 0;
			const gw = (GW?.[t] ?? 0) + (GD?.[t] ?? 0);
			const dep = DEP?.[t] ?? 0;
			const spl = SPL?.[t] ?? 0;
			const where = `${n.id} day ${t}`;
			// The day's base-flow loss is MIN(L, I), its gain the setting's, every day.
			const bfl = BFL?.[t] ?? 0;
			const bfg = BFG?.[t] ?? 0;
			if (bf) {
				const m = monthOfEpochDay(toEpochDay(out.startDate) + t);
				const want = baseflowLossDay(bf, I![t]!, m);
				if (Math.abs(bfl - want) > tol(want)) return `${where}: base-flow loss ${bfl} ≠ MIN(${bf.lossM3Day[m]}, runoff ${I![t]}) = ${want}`;
				if (bfg !== bf.gainM3Day[m]) return `${where}: base-flow gain ${bfg} ≠ ${bf.gainM3Day[m]}`;
			}
			const lhs = H![t]! + I![t]! + J![t]! + qPrev + pd + gw + xin + xret + rin + bfg;
			const rhs = U[t]! + G![t]! - T + Q![t]! + ev + dep + spl + xout + pools + rout + bfl;
			if (Math.abs(lhs - rhs) > tol(lhs)) return `${where}: farm balance ${lhs} ≠ ${rhs}`;
			if (spl < 0 || spl > (Sp?.[t] ?? 0) + tol(spl)) return `${where}: seepage lost ${spl} outside [0, seepage ${Sp?.[t]}]`;
			if (pd < 0 || ev < 0 || (Sp?.[t] ?? 0) < 0) return `${where}: rain on dam ${pd}, evaporation ${ev} and seepage ${Sp?.[t]} must be ≥ 0`;
			const capT = ks ? cap * ks[t]! : cap;
			if (Q![t]! < -1e-9 || Q![t]! > capT + 1e-9) return `${where}: storage ${Q![t]} outside [0, ${capT}]`;
			if (R![t]! < 0 || (R![t]! > 0 && Math.abs(Q![t]! - capT) > 1e-9)) return `${where}: spill ${R![t]} with storage ${Q![t]}/${capT}`;
			if (G![t]! > F![t]! + 1e-9) return `${where}: supplied ${G![t]} > demand ${F![t]}`;
			if (G![t]! < -1e-9) return `${where}: supplied ${G![t]} < 0`;
			if (Math.abs(W![t]! - (F![t]! - G![t]!)) > 1e-9) return `${where}: deficit ≠ demand − supplied`;
			// The engine reports float noise below 1e-12 of the volumes as no shortfall (review F8).
			const noise = 1e-12 * Math.max(Math.abs(U[t]!), Math.abs(Z![t]!));
			if (AA![t]! > 0 || Math.abs(AA![t]! - Math.min(U[t]! - Z![t]!, 0)) > tol(U[t]!) + noise) return `${where}: EWR shortfall ${AA![t]}`;
			let upAA = 0;
			let upAbs = 0;
			for (const a of upAAs) {
				upAA += a[t]!;
				upAbs += Math.abs(a[t]!);
			}
			const AB = ABs![t]!;
			const abNoise = noise + 1e-12 * upAbs;
			if (AB > 0 || Math.abs(AB - Math.min(AA![t]! - upAA, 0)) > tol(upAA) + abNoise) return `${where}: incremental EWR shortfall ${AB} ≠ MIN(${AA![t]} − ${upAA}, 0)`;
			totIn += I![t]! + pd + gw + xin + xret + rin + bfg;
			totOut += G![t]! - T + ev + dep + spl + xout + pools + rout + bfl;
			qPrev = Q![t]!;
		}
		totOut += qPrev;
	}
	const sim = get.get('null|simulated_outflow')!;
	const outletU = get.get(`${outlet.id}|outflow`)!;
	const farmJ = nodes.filter((n) => n.kind === 'farm').map((n) => get.get(`${n.id}|transfer`)!);
	// Transfers out of the catchment (engine ≥ 1.86.0): each rule's own volume, which its source's J counts out.
	const extVol = externalRules(expandTransferSplits(input.model.transfers), nodes)
		.filter(canMove)
		.map((tr) => get.get(`${tr.fromNodeId}|${transferRuleKey(tr.id)}`));
	if (extVol.some((v) => !v)) return 'a transfer rule out of the catchment has no stored volume';
	const catEwr = get.get('null|ewr')!;
	const catShort = get.get('null|ewr_shortfall')!;
	for (let t = 0; t < out.days; t++) {
		if (sim[t] !== outletU[t]) return `day ${t}: simulated outflow ≠ the outlet's outflow`;
		totOut += sim[t]!;
		let ext = 0;
		for (const v of extVol) {
			if (!(v![t]! >= 0)) return `day ${t}: a transfer out of the catchment moved ${v![t]}, must be ≥ 0`;
			ext += v![t]!;
		}
		// What left the catchment is an out term; the rest of the transfers move water between units.
		totOut += ext;
		let Jsum = 0;
		for (const a of farmJ) Jsum += a[t]!;
		if (Math.abs(Jsum + ext) > 1e-6) return `day ${t}: transfers between units do not net to 0 (${Jsum + ext}${ext ? `, ${ext} sent out of the catchment` : ''})`;
		const e = catEwr[t]!;
		const sh = catShort[t]!;
		if (sh > 0 || Math.abs(sh - Math.min(sim[t]! - e, 0)) > 1e-12 * Math.max(Math.abs(sim[t]!), Math.abs(e))) return `day ${t}: catchment EWR shortfall ${sh}`;
	}
	if (Math.abs(totIn - totOut) > 1e-6 * Math.max(1, totIn)) return `catchment mass balance: in ${totIn} ≠ out ${totOut}`;
	return null;
}

/**
 * The checks' own replay of a node's borehole supply order (WP-1.34, WP-3.9,
 * docs/model.md §2.7d), from the day's published columns: primary units to
 * the crop first, then the units that pump into the dam (primary fill it,
 * supplemental add what it lacks for the demand left, emergency fill it while
 * triggered; primary and emergency only on a day with demand left for the dam;
 * never above capacity), then the dam and river, then supplemental
 * and triggered emergency units. Each unit pumps at most MIN(capacity, its
 * annual cap − what it pumped since 1 October). A farm's river pump (WP-3.8,
 * `river` what it may take today) is part of the surface: before the dam
 * under rules 1 and 2, after it under run of river (rule 3); a supplemental
 * dam-target unit fills only for the demand the river leaves. Under an
 * allocation cap (engine ≥ 1.18.0) the surface gives at most `sRoom` and the
 * units together pump at most `gRoom` (the day's allocation_room columns;
 * Infinity without a cap). On a day with no capacity (`cap` 0: a dam not in
 * service yet, or silted full) a dam-target unit pumps straight to the crop in
 * its mode's step, as on a node without a dam (§2.7d, §2.7g). Call it once per
 * day, in order. It assumes a fresh run: each unit starts at 0, not a resumed
 * run's saved volumes.
 */
function boreholeReplay(b: PlanBorehole | undefined, day0: number) {
	const used = b ? b.units.map(() => 0) : [];
	const units = b?.units ?? [];
	const ks = units.map((_, k) => k);
	const order = (noDam: boolean) => {
		const direct = (k: number) => !units[k]!.toDam || noDam;
		return {
			primary: ks.filter((k) => direct(k) && units[k]!.mode === 1),
			toDam: noDam ? [] : ks.filter((k) => units[k]!.toDam),
			later: [...ks.filter((k) => direct(k) && units[k]!.mode === 0), ...ks.filter((k) => direct(k) && units[k]!.mode === 2)]
		};
	};
	const withDam = order(false);
	const withoutDam = order(true);
	// The day's groundwater room left, and one pump step, made once rather than each day (a closure a day was most
	// of this replay's cost on a long run).
	let gLeft = Infinity;
	const pump = (k: number, want: number) => {
		const u = units[k]!;
		const v = Math.max(0, Math.min(u.capacityM3Day, u.annualCapM3 - used[k]!, want, gLeft));
		used[k]! += v;
		gLeft -= v;
		return v;
	};
	return (t: number, D: number, qPrev: number, avail: number, dead: number, cap: number, river = 0, rule: PlanSupply['rule'] = 1, sRoom = Infinity, gRoom = Infinity, dayD = D) => {
		// A new water year (1 October) restarts each unit's annual cap; with no units there is nothing to restart.
		if (units.length > 0 && monthOfEpochDay(day0 + t) === 10 && (t === 0 || monthOfEpochDay(day0 + t - 1) !== 10)) used.fill(0);
		const { primary, toDam, later } = cap > 0 ? withDam : withoutDam;
		gLeft = gRoom;
		let direct = 0;
		for (const k of primary) direct += pump(k, D - direct);
		let dam = 0;
		const left = rule !== 3 ? Math.min(D - direct, sRoom) - Math.min(river, D - direct, sRoom) : Math.min(D - direct, sRoom);
		for (const k of toDam) {
			const u = units[k]!;
			const room = cap - avail - dam;
			// Primary and emergency top the dam up only on a day it is drawn for demand (engine ≥ 1.8.0),
			// beyond float noise of the day's full demand, off-take water used included (engine ≥ 1.57.0).
			const drawn = left > dayD * 1e-12;
			const want = u.mode === 1 ? (drawn ? room : 0) : u.mode === 2 ? (drawn && qPrev < u.triggerM3 ? room : 0) : left - (avail + dam - dead);
			dam += pump(k, Math.min(want, room));
		}
		const fromDam = Math.max(avail + dam - dead, 0);
		let surface: number;
		let fromRiver: number;
		const want = Math.min(D - direct, sRoom);
		if (rule === 3) {
			surface = Math.min(fromDam, want);
			fromRiver = Math.max(0, Math.min(river, want - surface));
		} else {
			fromRiver = Math.max(0, Math.min(river, want));
			surface = Math.min(fromDam, want - fromRiver);
		}
		for (const k of later) if (units[k]!.mode === 0 || qPrev < units[k]!.triggerM3) direct += pump(k, D - surface - fromRiver - direct);
		return { direct, dam, surface, river: fromRiver };
	};
}

/**
 * A unit's runoff as it reaches the river or its dam: I − its base-flow loss + its base-flow gain (engine 1.86.0,
 * docs/model.md §2.6b); the runoff series itself on a unit without them.
 */
function runoffAfterBaseflow(get: SeriesMap, id: string): number[] | undefined {
	const I = get.get(`${id}|runoff`);
	const L = get.get(`${id}|${BASEFLOW_LOSS_SERIES.key}`);
	const G = get.get(`${id}|${BASEFLOW_GAIN_SERIES.key}`);
	if (!I || (!L && !G)) return I;
	return I.map((v, t) => v - (L?.[t] ?? 0) + (G?.[t] ?? 0));
}

/**
 * The priority users' requirement a node passes, less the claims' share of the bed losses in the reach below it
 * (`senior_reach_loss`, engine ≥ 1.75.0, docs/model.md §2.6b), what they need below the reach.
 */
const arrivingSenior = (zs: number, claimsLost: ArrayLike<number> | undefined, t: number): number => (claimsLost ? zs - Math.min(zs, claimsLost[t]!) : zs);

/**
 * One other water user's day (WP-1.33, docs/model.md §2.7c): it takes
 * 0 ≤ G ≤ D from what reaches it, G = MIN(D, H) when senior and
 * MIN(D, MAX(0, H − Zs)) when junior (Zs = the priority requirement passing it);
 * it returns T = r × G; U = H − G + T; deficit = D − G; its EWR shortfall is
 * MIN(U − Z, 0) with Z the upstream requirement (it has no share of its own);
 * a priority user takes its demand out of the priority requirement below it.
 * A Priority user with a fixed restriction % (engine 1.86.0, issue #523 B3)
 * asks for its restricted_demand instead of D (checkDroughtRestriction checks
 * the cut itself); its deficit stays D − G.
 */
function checkUserDay(n: ModelInput['model']['nodes'][number], own: NonNullable<ModelInput['model']['boreholes']>, day0: number, get: SeriesMap, ups: readonly NetworkNode[], days: number): string | null {
	const g = (k: string) => get.get(`${n.id}|${k}`);
	const [D, G, W, H, U, T, Z, AA] = ['demand', 'supplied', 'deficit', 'inflow_upstream', 'outflow', 'return_flow', 'ewr_cumulative', 'ewr_shortfall'].map(g);
	if (!D || !G || !W || !H || !U || !T || !Z || !AA) return `${n.id}: user series missing`;
	const r = Math.min(Math.max(Number.isFinite(n.userReturnPct) ? n.userReturnPct! : 0, 0), 1);
	const senior = (n.userPriority ?? 'senior') !== 'junior';
	const Zs = g('senior_requirement');
	const upZs = ups.map((u) => get.get(`${u.id}|senior_requirement`));
	const upLost = ups.map((u) => get.get(`${u.id}|${SENIOR_REACH_LOSS_SERIES.key}`));
	// Boreholes (WP-1.34): G = river take + groundwater; the river part follows the priority rule.
	const GW = g('groundwater_used');
	const DEP = g('baseflow_depletion');
	const bore = boreholeOf(n, own, []).borehole;
	const replay = boreholeReplay(bore, day0);
	// An allocation cap (engine ≥ 1.18.0): what the river and the boreholes may still give this water year.
	const RS = g(ALLOCATION_SERIES.surfaceRoom.key);
	const RG = g(ALLOCATION_SERIES.groundwaterRoom.key);
	// Its river pump (engine ≥ 1.58.0): the river gives it at most the capacity; the take and what the cap left unmet are published.
	const pump = typeof n.pumpCapacityM3Day === 'number' && Number.isFinite(n.pumpCapacityM3Day) && n.pumpCapacityM3Day >= 0 ? n.pumpCapacityM3Day : null;
	const PL = g('pump_limited');
	if ((pump !== null) !== !!PL) return `${n.id}: user pump_limited ${pump !== null ? 'missing for a pump capacity' : 'without a pump capacity'}`;
	if (g('river_abstraction')) return `${n.id}: a user has no river_abstraction series (its river take is supplied − groundwater_used)`;
	// Its demand after the drought restriction's fixed % (engine 1.86.0): what it asked the river and its boreholes for.
	const DR = g(RESTRICTION_SERIES.restricted.key);
	for (let t = 0; t < days; t++) {
		const where = `${n.id} day ${t}`;
		let zIn = 0;
		for (let k = 0; k < upZs.length; k++) zIn += arrivingSenior(upZs[k]?.[t] ?? 0, upLost[k], t);
		const h = H[t]!;
		const d0 = D[t]!;
		const d = DR ? DR[t]! : d0;
		if (DR && (d < 0 || d > d0 + tol(d0))) return `${where}: user restricted demand ${d} outside [0, demand ${d0}]`;
		const gw = GW?.[t] ?? 0;
		const dep = DEP?.[t] ?? 0;
		const avail = senior ? h : Math.max(0, h - zIn);
		const river = pump === null ? avail : Math.min(avail, pump);
		// Primary boreholes pump first; otherwise the river goes first and groundwater tops it up.
		const rp = replay(t, d, 0, river, 0, 0, 0, 1, capRoomOn(RS, t), capRoomOn(RG, t));
		const wantGw = rp.direct;
		const want = rp.surface + wantGw;
		if (G[t]! < 0 || G[t]! > d + tol(d) || Math.abs(G[t]! - want) > tol(Math.max(h, d, zIn))) return `${where}: user took ${G[t]} ≠ MIN(demand ${d}, ${senior ? 'inflow' : 'inflow − priority requirement'} ${senior ? h : h - zIn})${bore ? ` + groundwater ${wantGw}` : ''}`;
		if (Math.abs(gw - wantGw) > tol(d)) return `${where}: user pumped ${gw} ≠ ${wantGw} (borehole rule)`;
		if (Math.abs(W[t]! - (d0 - G[t]!)) > tol(d0)) return `${where}: user deficit ≠ demand − taken`;
		if (Math.abs(T[t]! - r * G[t]!) > tol(G[t]!)) return `${where}: user return ${T[t]} ≠ ${r} × taken ${G[t]}`;
		if (Math.abs(U[t]! - (h - (G[t]! - gw) + T[t]! - dep)) > tol(Math.max(h, gw))) return `${where}: user balance: outflow ${U[t]} ≠ inflow ${h} − taken from the river ${G[t]! - gw} + returned ${T[t]} − depletion ${dep}`;
		const noise = 1e-12 * Math.max(Math.abs(U[t]!), Math.abs(Z[t]!));
		if (AA[t]! > 0 || Math.abs(AA[t]! - Math.min(U[t]! - Z[t]!, 0)) > tol(U[t]!) + noise) return `${where}: EWR shortfall ${AA[t]}`;
		if (Zs && (Zs[t]! < 0 || Zs[t]! > zIn + tol(zIn))) return `${where}: priority requirement ${Zs[t]} below the user outside [0, ${zIn}]`;
		if (pump !== null) {
			const take = G[t]! - gw;
			if (take > pump + tol(pump)) return `${where}: user took ${take} from the river, above its pump capacity ${pump}`;
			const wantPl = Math.max(0, Math.min(avail, capRoomOn(RS, t), d - gw) - take);
			if (Math.abs(PL![t]! - wantPl) > tol(Math.max(h, d)) || PL![t]! > W[t]! + tol(d)) return `${where}: user pump_limited ${PL![t]} ≠ ${wantPl} (or above the deficit ${W[t]})`;
			// A priority user's claim was MIN(demand, capacity): what passes below it drops by at most that.
			if (Zs && senior && Zs[t]! < zIn - Math.min(d, pump) - tol(zIn)) return `${where}: priority requirement ${Zs[t]} below the user dropped by more than MIN(demand, pump capacity)`;
		}
	}
	return null;
}

/** Rule.to of a rule out of the catchment (engine ≥ 1.86.0): no node has this id. */
const OUTSIDE = '\u0000outside';
/** The destination a rule out of the catchment is checked against: a farm with endless room, never a node. */
const OUTSIDE_NODE = { id: OUTSIDE, kind: 'farm' } as const;

interface Rule {
	from: string;
	/** The receiving farm's id, or OUTSIDE: out of the catchment (engine ≥ 1.86.0). */
	to: string;
	/** Whether the rule runs, by calendar month (index 1–12). */
	on: Uint8Array;
	/** The most it may move in a day, by calendar month (the month's rate × 86 400, capped by the daily cap). */
	limit: Float64Array;
	/** The share of the source dam's capacity (the day's, engine ≥ 1.30.0) it keeps. */
	reserve: number;
	priority: number;
}

/**
 * Per-day transfer limits, whatever the priority between rules (docs/model.md
 * Q18), checked on each farm's net transfer J:
 * - months: a farm no active rule touches today has J = 0;
 * - rate and daily cap: J ≤ Σ limits of today's rules into the farm, and
 *   −J ≤ Σ limits of today's rules out of it (limit = MIN(the month's rate ×
 *   86 400, daily cap); the month's rate is the rule's own for that month
 *   when it has monthly rates, engine ≥ 1.14.0, so no rule moves more than
 *   its month's rate);
 * - minimum storage: −J ≤ yesterday's storage − the lowest reserve among
 *   today's outgoing rules (never below 0); a rule's reserve is the source
 *   dam's capacity × MAX(the rule's minimum, the dam's minimum operating level);
 *   and, per rule, no rule takes the dam below its own reserve
 *   (checkRuleReserves, engine ≥ 1.36.0);
 * - room at the destination (audit N4): a farm that sends nothing receives
 *   at most MAX(0, capacity − (yesterday's storage + rain on the dam −
 *   evaporation − seepage) + the most its dam is drawn today + a fixed
 *   release's floor, engine ≥ 1.29.0), the draw being today's demand D less
 *   its primary direct boreholes' room, within its allocation rooms
 *   (engine ≥ 1.31.0, issue #200; transferDrawBound);
 * - no water left on the table: for a source whose rules all go to farms fed
 *   only by it, the volume that left is at least MIN(Σ over its destinations
 *   of MIN(Σ limits into it, its room), yesterday's storage − the highest
 *   reserve).
 */
export function checkTransferLimits(input: ModelInput, out: ModelOutput): string | null {
	const get = seriesMap(out);
	const byId = new Map(input.model.nodes.map((n) => [n.id, n]));
	const rules: Rule[] = [];
	const ruleDefs: Transfer[] = [];
	for (const tr of expandTransferSplits(input.model.transfers)) {
		const a = byId.get(tr.fromNodeId);
		// Out of the catchment (engine ≥ 1.86.0): a destination with endless room, so only the source's limits apply.
		const b = tr.toNodeId === null ? OUTSIDE_NODE : byId.get(tr.toNodeId);
		// River off-takes (engine ≥ 1.14.0) have their own limits (checkOfftakes, below).
		if (!tr.enabled || !a || !b || a.kind !== 'farm' || b.kind !== 'farm' || a === b || isRiverOfftake(tr)) continue;
		// The month's own rate (engine ≥ 1.14.0), or the one max rate in the listed months.
		// The source keeps the rule's minimum or its dam's minimum operating level, whichever is higher (audit Q5).
		rules.push({ from: a.id, to: b.id, on: transferActiveMonths(tr), limit: transferDailyLimit(tr), reserve: Math.max(tr.minStoragePct, a.damMinPct), priority: Number.isFinite(tr.priority) ? tr.priority : 0 });
		ruleDefs.push(tr);
	}
	const farms = input.model.nodes.filter((n) => n.kind === 'farm');
	const d0 = toEpochDay(out.startDate);
	// A dam whose capacity changes over the run (engine ≥ 1.30.0): its dam_capacity column, else the entered capacity.
	const capOn = (id: string, t: number) => get.get(`${id}|${DAM_CAPACITY_SERIES.key}`)?.[t] ?? byId.get(id)!.damCapacityM3;
	const storage = (id: string, t: number) => {
		// The storage reset's step (engine ≥ 0.46.0) starts its day.
		const set = get.get(`${id}|dam_storage_set`)?.[t] ?? 0;
		if (t > 0) return get.get(`${id}|dam_storage`)![t - 1]! + set;
		const n = byId.get(id)!;
		return n.damInitialPct * capOn(id, 0) + set;
	};
	// Per calendar month, the active rules and each farm's incoming and outgoing
	// ones, worked out once rather than every day.
	const byMonth = Array.from({ length: 13 }, (_, month) => {
		const active = rules.filter((r) => r.on[month] === 1).map((r) => ({ ...r, maxDaily: r.limit[month]! }));
		return { active, ins: farms.map((f) => active.filter((r) => r.to === f.id)), outs: farms.map((f) => active.filter((r) => r.from === f.id)) };
	});
	const farmJ = farms.map((f) => get.get(`${f.id}|transfer`)!);
	// Each farm's rules out of the catchment and their stored volumes (engine ≥ 1.86.0); null when one is missing.
	const outsideSent = (id: string, t: number): number | null => {
		let v = 0;
		for (const tr of ruleDefs) {
			if (tr.toNodeId !== null || tr.fromNodeId !== id || !canMove(tr)) continue;
			const x = get.get(`${id}|${transferRuleKey(tr.id)}`)?.[t];
			if (x === undefined) return null;
			v += x;
		}
		return v;
	};
	const farmIndex = new Map(farms.map((f, i) => [f.id, i]));
	// What a destination's sources are asked for: its demand after the drought restriction when the rule is on (engine ≥ 1.54.0).
	// A unit with river abstractions (engine ≥ 1.65.0): its dam side's part of it only, as the dam serves no other.
	const farmD = farms.map((f) => damSideAsk(input, f, get, out) ?? get.get(`${f.id}|${RESTRICTION_SERIES.restricted.key}`) ?? get.get(`${f.id}|demand`)!);
	const farmLoss = farms.map((f) => ['rain_on_dam', 'dam_evaporation', 'dam_seepage'].map((k) => get.get(`${f.id}|${k}`)));
	const farmRelease = farms.map((f) => resolveRelease(f, []));
	// The most each destination's dam is drawn each day (engine ≥ 1.31.0, issue #200).
	const bores = boreholesByNode(input.model, []);
	const dests = new Set(rules.map((r) => r.to));
	const farmDraw = farms.map((f, fi) => (dests.has(f.id) ? transferDrawBound(f, bores.get(f.id) ?? [], get, d0, out.days, farmD[fi]!) : null));
	/**
	 * A destination's room that day (audit N4): capacity − (yesterday's storage
	 * + rain on the dam − evaporation − seepage) + the most its dam is drawn
	 * today (engine ≥ 1.31.0: D less its primary boreholes, within its
	 * allocation rooms; engine ≥ 0.19.0 counts the dam's gains and losses, N2) + a fixed release
	 * (engine ≥ 1.29.0; engine ≥ 1.70.0 MIN(amount, outlet) in full, fixedReleaseRoom). The reported evaporation
	 * and seepage are capped at what the dam held with the transfer in; on the
	 * days that cap bites the room read here is smaller than the engine's but
	 * still at least capacity + the volume that moved + D, so neither check
	 * below can trip on it (the dam is then empty, and the floor 0 in both).
	 */
	const roomOf = (fi: number, t: number) => {
		const [pd, e, sp] = farmLoss[fi]!.map((v) => v?.[t] ?? 0);
		const f = farms[fi]!;
		const cap = capOn(f.id, t);
		const held = storage(f.id, t) + pd! - e! - sp!;
		// A dam with no capacity today (not in service yet, or silted full) releases nothing (docs/model.md §2.7g).
		const rel = cap > 0 ? fixedReleaseRoom(farmRelease[fi], monthOfEpochDay(d0 + t)) : 0;
		return cap - held + (farmDraw[fi]?.[t] ?? farmD[fi]![t]!) + rel;
	};
	for (let t = 0; t < out.days; t++) {
		const month = monthOfEpochDay(d0 + t);
		const { active, ins: insOf, outs: outsOf } = byMonth[month]!;
		for (const [fi, f] of farms.entries()) {
			const J = farmJ[fi]![t]!;
			const ins = insOf[fi]!;
			const outs = outsOf[fi]!;
			const where = `${f.id} day ${t}`;
			if (ins.length === 0 && outs.length === 0) {
				if (J !== 0) return `${where}: transfer ${J} with no rule active in month ${month}`;
				continue;
			}
			const inMax = ins.reduce((s, r) => s + r.maxDaily, 0);
			const outMax = outs.reduce((s, r) => s + r.maxDaily, 0);
			if (J > inMax + tol(inMax)) return `${where}: received ${J} > the rules' limit ${inMax}`;
			const prev = storage(f.id, t);
			const avail = outs.length ? Math.max(prev - capOn(f.id, t) * Math.min(...outs.map((r) => r.reserve)), 0) : 0;
			const outCap = Math.min(outMax, avail);
			if (-J > outCap + tol(outCap)) return `${where}: sent ${-J} > MIN(limit ${outMax}, storage ${prev} − reserve) = ${outCap}`;
			if (outs.length === 0 && J > 0) {
				const room = roomOf(fi, t);
				if (J > Math.max(0, room) + tol(Math.max(Math.abs(room), J))) return `${where}: received ${J} > its room ${room} (capacity − storage after the dam's gains and losses + the demand its dam meets)`;
			}
		}
		// Identifiable sources: every destination is fed by this source alone and sends nothing.
		for (const [fi, f] of farms.entries()) {
			const outs = outsOf[fi]!;
			if (outs.length === 0 || insOf[fi]!.length) continue;
			const dests = new Set(outs.map((r) => r.to));
			// The outside (engine ≥ 1.86.0) is shared by every source without limiting any: its room is endless.
			if ([...dests].some((d) => d !== OUTSIDE && active.some((r) => (r.to === d && r.from !== f.id) || r.from === d))) continue;
			const sent = -get.get(`${f.id}|transfer`)![t]!;
			// What left the catchment is read from its rules' own volumes (none stored before engine 1.6.0: skip the source).
			const outside = dests.has(OUTSIDE) ? outsideSent(f.id, t) : 0;
			if (outside === null) continue;
			const got = [...dests].reduce((s, d) => s + (d === OUTSIDE ? outside : get.get(`${d}|transfer`)![t]!), 0);
			const where = `${f.id} day ${t}`;
			if (Math.abs(sent - got) > tol(sent)) return `${where}: sent ${sent} but its destinations got ${got}`;
			const prev = storage(f.id, t);
			// What the destinations could take: per destination MIN(Σ limits into it, its room). Out of the catchment
			// the room is the source's surface allocation room today (engine ≥ 1.88.0, docs/engine-audit.md X1),
			// less a remote share it asked for, which the run doesn't store: with one, no floor is read for it.
			const RSsrc = get.get(`${f.id}|${ALLOCATION_SERIES.surfaceRoom.key}`);
			const outsideRoom = !RSsrc ? Infinity : get.has(`${f.id}|remote_dam_in`) ? 0 : capRoomOn(RSsrc, t);
			let limit = 0;
			for (const d of dests) {
				const into = outs.filter((r) => r.to === d).reduce((s, r) => s + r.maxDaily, 0);
				limit += d === OUTSIDE ? Math.min(into, outsideRoom) : Math.min(into, Math.max(0, roomOf(farmIndex.get(d)!, t)));
			}
			const floor = Math.min(limit, Math.max(prev - capOn(f.id, t) * Math.max(...outs.map((r) => r.reserve)), 0));
			if (sent < floor - tol(Math.max(floor, prev))) return `${where}: sent only ${sent}; the rules and the destinations' room allowed ${floor} (storage ${prev})`;
		}
	}
	return checkRuleReserves(rules, ruleDefs, out, get, storage, capOn) ?? checkOfftakes(input, out, get);
}

/**
 * No rule takes its source dam below its own reserve (engine ≥ 1.36.0), read
 * from each rule's own volume (transfer_rule@, engine ≥ 1.6.0; skipped for an
 * older run). Rules of a lower priority draw first, so a rule of priority p
 * starts from A = yesterday's storage − what the lower priorities took. Of its
 * own priority, the rules keeping at least its reserve r draw only above their
 * own, so together they take at most MAX(0, A − r · capacity): the rule itself
 * too. A rule that moves nothing, or keeps less, doesn't count against it.
 */
function checkRuleReserves(rules: readonly Rule[], defs: readonly Transfer[], out: ModelOutput, get: SeriesMap, storage: (id: string, t: number) => number, capOn: (id: string, t: number) => number): string | null {
	const vol = readRuleVolumes(defs, out.days, (id, k) => get.get(`${id}|${k}`));
	if (!vol) return null;
	for (let t = 0; t < out.days; t++) {
		for (let k = 0; k < rules.length; k++) {
			const r = rules[k]!;
			let earlier = 0;
			let above = 0;
			for (let j = 0; j < rules.length; j++) {
				const o = rules[j]!;
				if (o.from !== r.from) continue;
				if (o.priority < r.priority) earlier += vol[j]![t]!;
				else if (o.priority === r.priority && o.reserve >= r.reserve) above += vol[j]![t]!;
			}
			if (!(above > 0)) continue;
			const prev = storage(r.from, t);
			const free = Math.max(0, prev - earlier - capOn(r.from, t) * r.reserve);
			if (above > free + tol(Math.max(prev, above))) return `${r.from} day ${t}: rule ${defs[k]!.id} and the rules of its priority keeping at least its reserve sent ${above} > storage ${prev} − ${earlier} sent first − its reserve = ${free}`;
		}
	}
	return null;
}

/**
 * The checks' own reading of the most a transfer's destination draws from its
 * dam each day (engine ≥ 1.31.0, issue #200; the engine's damDrawBound): the
 * demand D less its primary direct boreholes' room (each unit's MIN(capacity,
 * annual cap − pumped since 1 October), together within the day's
 * allocation_room_groundwater), capped at allocation_room_surface. The
 * primary direct units pump first, for the demand the off-take water left
 * (D − offtake_used), so replaying them from those columns gives each unit's
 * volume so far this water year. On a day the dam has no capacity (its
 * dam_capacity column 0) a primary dam-target unit is direct too; on the other
 * days what the dam-target units pumped into the dam (groundwater_to_dam) is
 * charged to each of them, up to its room: exact with one dam-target unit, and
 * with several an over-count, which only loosens the bound. Like boreholeReplay it
 * assumes a fresh run: each unit starts at 0, not a resumed run's saved volumes.
 */
function transferDrawBound(n: NetworkNode, own: NonNullable<ModelInput['model']['boreholes']>, get: SeriesMap, day0: number, days: number, D: readonly number[]): Float64Array {
	const g = (k: string) => get.get(`${n.id}|${k}`);
	const RS = g(ALLOCATION_SERIES.surfaceRoom.key);
	const RG = g(ALLOCATION_SERIES.groundwaterRoom.key);
	const XUSED = g('offtake_used');
	const CAPS = g(DAM_CAPACITY_SERIES.key);
	const GD = g('groundwater_to_dam');
	const units = (boreholeOf(n, own, []).borehole?.units ?? []).filter((u) => u.toDam || u.mode === 1);
	const used = units.map(() => 0);
	const roomOf = (k: number) => Math.max(0, Math.min(units[k]!.capacityM3Day, units[k]!.annualCapM3 - used[k]!));
	const out = new Float64Array(days);
	for (let t = 0; t < days; t++) {
		if (monthOfEpochDay(day0 + t) === 10 && (t === 0 || monthOfEpochDay(day0 + t - 1) !== 10)) used.fill(0);
		const noDam = !((CAPS ? CAPS[t]! : n.damCapacityM3) > 0);
		const direct = (k: number) => units[k]!.mode === 1 && (!units[k]!.toDam || noDam);
		const d = D[t]!;
		const gRoom = capRoomOn(RG, t);
		let room = 0;
		for (let k = 0; k < units.length; k++) if (direct(k)) room += roomOf(k);
		const primary = Math.min(room, gRoom);
		out[t] = Math.min(Math.max(0, d - primary), capRoomOn(RS, t));
		// Today's pumping, as groundwaterDay's first step: in order, each for what the others left.
		let gLeft = gRoom;
		let got = 0;
		const want = d - (XUSED?.[t] ?? 0);
		for (let k = 0; k < units.length; k++) {
			if (!direct(k)) continue;
			const u = units[k]!;
			const v = Math.max(0, Math.min(u.capacityM3Day, u.annualCapM3 - used[k]!, want - got, gLeft));
			used[k]! += v;
			gLeft -= v;
			got += v;
		}
		// What the dam-target units pumped into the dam today. The run stores only their total, and which unit
		// pumped it depends on each one's mode and trigger, so each is charged all of it (up to its room): a unit's
		// volume so far is never under-counted, so its room, the primary pumping and the bound's credit for it are
		// never overstated. Exact with one dam-target unit; otherwise the bound is looser, never false.
		const gd = noDam ? 0 : (GD?.[t] ?? 0);
		if (gd > 0) for (let k = 0; k < units.length; k++) if (units[k]!.toDam) used[k]! += Math.min(roomOf(k), gd);
	}
	return out;
}

/**
 * River off-takes (engine ≥ 1.14.0, docs/model.md §2.6a), each day, from each
 * rule's stored volume v (what it took, before losses):
 * - 0 ≤ v ≤ its capacity that day (the month's rate × 86 400, capped by the
 *   daily cap; 0 in a month it is off), so never more than capacity;
 * - at the source, Σ v = offtake_out, and the flow there before the off-takes
 *   (outflow + Σ v) gave each rule at most what lay above what it must leave
 *   (the priority users' requirement passing, a pass-inflow release's target
 *   there on a day its dam has capacity (engine ≥ 1.70.0), its hands-off
 *   flow, the EWR here when asked), so never more than the river there; the outflow is what was
 *   left, reduced by exactly Σ v;
 * - no rule takes the river below its own keep (audit N6's rule for dam
 *   rules, applied to off-takes): of a rule's priority, the rules keeping at
 *   least its keep k take together at most MAX(0, U₀ − taken by lower
 *   priorities − k), U₀ the flow before the off-takes; a rule that takes
 *   nothing doesn't count;
 * - at the destination, Σ v × (1 − loss) = offtake_in; into a unit under an
 *   allocation cap whose rules are all sized to demand without a top-up, at
 *   most its surface room today (engine ≥ 1.70.0: they size to the capped
 *   demand);
 * - at the farm each rule's seepage rejoins (engine ≥ 1.42.0: the source or
 *   a farm below it), Σ v × loss × its return share = offtake_loss_return,
 *   which joins the outflow after the farm's own off-takes (so the flow the
 *   source's rules saw is outflow − offtake_loss_return + Σ v);
 * - a rule sized by a share of the river's flow (engine ≥ 1.113.0) takes at
 *   most that share of U₀ (its curve read at U₀; reading the natural flow,
 *   at most its largest share of U₀);
 * - no water left in the river it could have taken: when every rule from a
 *   source is sized to capacity or to a share of the modelled flow, Σ v ≥
 *   MIN(Σ what they ask, flow − the most any rule must leave).
 */
function checkOfftakes(input: ModelInput, out: ModelOutput, get: SeriesMap): string | null {
	const byId = new Map(input.model.nodes.map((n) => [n.id, n]));
	const warnings: string[] = [];
	const rules = expandTransferSplits(input.model.transfers)
		.filter((tr): tr is Transfer & { toNodeId: string } => tr.enabled && isRiverOfftake(tr) && tr.toNodeId !== null && byId.get(tr.fromNodeId)?.kind === 'farm' && byId.get(tr.toNodeId)?.kind === 'farm' && tr.fromNodeId !== tr.toNodeId)
		.map((tr) => ({ tr, o: offtakeOf(tr, 0, 0, '', '', warnings), volume: get.get(`${tr.fromNodeId}|${transferRuleKey(tr.id)}`) }));
	if (!rules.length) return null;
	// Where each rule's returned seepage rejoins (engine ≥ 1.42.0), as planOfftakes resolves it; −1 = none returns.
	const index = new Map(input.model.nodes.map((n, i) => [n.id, i]));
	const returnAt = rules.map((r) => (r.o.lossReturn > 0 ? (offtakeReturnAt(r.tr, index.get(r.tr.fromNodeId)!, input.model.nodes, index) ?? -1) : -1));
	const returnUnits = new Set(input.model.nodes.filter((n) => get.has(`${n.id}|offtake_loss_return`)).map((n) => n.id));
	for (const [k, at] of returnAt.entries()) if (at >= 0 && rules[k]!.volume && !returnUnits.has(input.model.nodes[at]!.id)) return `river off-take ${rules[k]!.tr.id}: no offtake_loss_return series on ${input.model.nodes[at]!.id}, where its seepage rejoins`;
	const d0 = toEpochDay(out.startDate);
	const sources = [...new Set(rules.filter((r) => r.volume).map((r) => r.tr.fromNodeId))];
	// Each source's release rule (a pass-inflow target is kept, engine ≥ 1.70.0), in force on a day its dam has capacity.
	const srcRelease = new Map(sources.map((id) => [id, resolveRelease(byId.get(id)!, [])]));
	const dests = [...new Set(rules.filter((r) => r.volume).map((r) => r.tr.toNodeId))];
	// The pieces of each split rule (engine ≥ 1.114.0), when every piece ran (none skipped, each with its series).
	const byRule = new Map<string, typeof rules>();
	for (const r of rules) if (r.o.split) byRule.set(r.o.split.of, [...(byRule.get(r.o.split.of) ?? []), r]);
	const splitCount = new Map<string, number>();
	for (const tr of expandTransferSplits(input.model.transfers)) {
		const p = splitPieceOf(tr.id);
		if (p && tr.enabled) splitCount.set(p.ruleId, (splitCount.get(p.ruleId) ?? 0) + 1);
	}
	const splits = [...byRule.entries()].filter(([id, g]) => g.length > 1 && g.length === splitCount.get(id) && g.every((r) => r.volume)).map(([, g]) => g);
	// A rule without a stored volume moved nothing: it can never take water, or the run skipped it (its
	// destination drains into its source); a planned rule's missing series shows in offtake_out / offtake_in.
	for (let t = 0; t < out.days; t++) {
		const month = monthOfEpochDay(d0 + t);
		for (const src of sources) {
			const mine = rules.filter((r) => r.volume && r.tr.fromNodeId === src);
			// The flow left after the off-takes: the outflow without the seepage rejoining below the source (engine ≥ 1.42.0).
			const U = get.get(`${src}|outflow`)![t]! - (get.get(`${src}|offtake_loss_return`)?.[t] ?? 0);
			const taken = get.get(`${src}|offtake_out`)?.[t];
			const Zs = get.get(`${src}|senior_requirement`)?.[t] ?? 0;
			const Z = get.get(`${src}|ewr_cumulative`)![t]!;
			const capNow = get.get(`${src}|${DAM_CAPACITY_SERIES.key}`)?.[t] ?? byId.get(src)!.damCapacityM3;
			const rt = passInflowTarget(capNow > 0 ? srcRelease.get(src) : null, month, Z);
			const where = `${src} day ${t}`;
			let sum = 0;
			let caps = 0;
			let keepMax = 0;
			// The flow before the off-takes, U₀: what a diversion-curve rule's share is of (engine ≥ 1.113.0).
			const U0all = U + sumAll(mine, t);
			for (const r of mine) {
				const v = r.volume![t]!;
				const cap = r.o.capM3Day[month]!;
				if (!(v >= -tol(0)) || v > cap + tol(cap)) return `${where}: river off-take ${r.tr.id} took ${v}, outside [0, its capacity today ${cap}]`;
				// A diversion-curve rule takes at most its share of U₀: read off its curve at U₀ when it reads the modelled
				// flow, else (it reads the natural flow, which no series carries) at most its largest share of U₀.
				// A curve by month (engine ≥ 1.114.0): a month without one takes up to capacity, as a rule sized to it.
				const fs = r.o.sizing === 2 && r.o.curves ? r.o.curves[month]! : null;
				if (r.o.sizing === 2 && (!r.o.curves || fs)) {
					const want = fs ? (fs.natural ? fs.maxShare * U0all : diversionWant(fs, U0all, U0all)) : 0;
					if (v > want + tol(Math.max(want, U0all))) return `${where}: river off-take ${r.tr.id} took ${v}, more than its share of the river's flow ${U0all} (${want})`;
				}
				sum += v;
				caps += r.o.sizing === 2 ? (!r.o.curves ? 0 : !fs ? cap : !fs.natural ? Math.min(cap, diversionWant(fs, U0all, U0all)) : 0) : cap;
				const keep = Math.max(Zs, rt, r.o.handsOffM3Day, r.o.handsOffEwr ? Z : 0);
				keepMax = Math.max(keepMax, cap > 0 ? keep : 0);
				if (v > 0 && v > Math.max(0, U + sumAll(mine, t) - keep) + tol(Math.max(U, keep))) return `${where}: river off-take ${r.tr.id} took ${v}, more than the flow above what it must leave (${keep})`;
			}
			if (taken === undefined || Math.abs(taken - sum) > tol(sum)) return `${where}: offtake_out ${taken} ≠ Σ its river off-takes ${sum}`;
			// Each rule's own keep holds against its priority's rules keeping as much or more.
			const U0 = U + sum;
			for (const r of mine) {
				if (!(r.volume![t]! > 0)) continue;
				const k = Math.max(Zs, rt, r.o.handsOffM3Day, r.o.handsOffEwr ? Z : 0);
				let earlier = 0;
				let above = 0;
				for (const x of mine) {
					const kx = Math.max(Zs, rt, x.o.handsOffM3Day, x.o.handsOffEwr ? Z : 0);
					if (x.o.priority < r.o.priority) earlier += x.volume![t]!;
					else if (x.o.priority === r.o.priority && kx >= k) above += x.volume![t]!;
				}
				const free = Math.max(0, U0 - earlier - k);
				if (above > free + tol(Math.max(U0, above, k)))
					return `${where}: river off-take ${r.tr.id} and the rules of its priority keeping at least its ${k} took ${above} > the flow ${U0} − ${earlier} taken first − ${k}`;
			}
			if (sum > 0 && U < -tol(sum)) return `${where}: the river off-takes left ${U} in the river`;
			// Rules sized to capacity, or to a share of the modelled flow (engine ≥ 1.113.0: what they ask is known here).
			if (mine.every((r) => r.o.sizing === 1 || (r.o.sizing === 2 && r.o.curves !== null && !r.o.curves[month]?.natural))) {
				const floor = Math.min(caps, Math.max(0, U + sum - keepMax));
				if (sum < floor - tol(Math.max(floor, U + sum))) return `${where}: the river off-takes took only ${sum}; their capacity and the flow allowed ${floor}`;
			}
		}
		// A rule split between destinations (engine ≥ 1.114.0) takes for each its share: its pieces' volumes are in
		// the proportion of their shares, every day (they ask in it and share every keep, ./network/transferSplits.ts).
		for (const g of splits) {
			const per = g.map((r) => r.volume![t]! / r.o.split!.pct);
			const hi = Math.max(...per);
			if (hi - Math.min(...per) > tol(hi)) return `day ${t}: river off-take ${g[0]!.o.split!.of} split between destinations took ${g.map((r) => r.volume![t]!).join(', ')}, not in the proportion of its shares ${g.map((r) => r.o.split!.pct).join(', ')}`;
		}
		for (const dst of dests) {
			let got = 0;
			for (const r of rules) if (r.volume && r.tr.toNodeId === dst) got += r.volume[t]! * (1 - r.o.loss);
			const xin = get.get(`${dst}|offtake_in`)?.[t];
			if (xin === undefined || Math.abs(xin - got) > tol(got)) return `${dst} day ${t}: offtake_in ${xin} ≠ what its river off-takes delivered, ${got}`;
			// Into a capped unit, rules sized to its demand deliver at most the demand its cap still allows (engine ≥
			// 1.70.0, #90 Q28), so at most its surface room today, when none of them also tops up its dam. A share of a
			// split (engine ≥ 1.114.0) is its rule's share of the destinations' needs together, which a destination with
			// less room than its share still gets (engine-audit.md SP1): such a destination isn't held to its room.
			const room = get.get(`${dst}|${ALLOCATION_SERIES.surfaceRoom.key}`)?.[t];
			if (room !== undefined && Number.isFinite(room) && rules.every((r) => r.tr.toNodeId !== dst || (r.o.sizing === 0 && !r.o.topUpDam && !r.o.split)) && got > room + tol(Math.max(room, got)))
				return `${dst} day ${t}: its demand-sized river off-takes delivered ${got}, more than its surface allocation room today ${room}`;
		}
		for (const unit of returnUnits) {
			let back = 0;
			for (const [k, r] of rules.entries()) if (r.volume && returnAt[k]! >= 0 && input.model.nodes[returnAt[k]!]!.id === unit) back += r.volume[t]! * r.o.loss * r.o.lossReturn;
			const xret = get.get(`${unit}|offtake_loss_return`)![t]!;
			if (Math.abs(xret - back) > tol(back)) return `${unit} day ${t}: offtake_loss_return ${xret} ≠ the river off-takes' losses seeping back there, ${back}`;
		}
	}
	return null;
}

/** Σ over rules of what each took on day t. */
function sumAll(rules: readonly { volume?: number[] }[], t: number): number {
	let s = 0;
	for (const r of rules) s += r.volume?.[t] ?? 0;
	return s;
}

/**
 * The EWR compliance grid and the curtailment report agree with the daily
 * series they summarise:
 * - grid days add up to the run, every cell has 0 ≤ not met ≤ days ≤ days in
 *   the month, volumes are ≥ 0, and each site's Σ volume and Σ days not met
 *   equal −Σ daily shortfall and the count of short days (outlet: the
 *   catchment summary; farm: its FarmSummary);
 * - curtailment: H, I, R are the window means of demand, supplied and
 *   the EWR charge (unrounded, R1; the incremental shortfall AB before engine
 *   0.17.0); I ≤ H and R ≤ 0; totals are
 *   the column sums; the equitable fraction is ΣI / ΣH; targets redistribute
 *   the supplied water (Σ M = Σ I) and never exceed demand; N = M − I,
 *   the l/s columns are m³/day ÷ 86.4; from engine 0.17.0 (audit Q13)
 *   R_irr + R_store = R, R ≤ R_irr ≤ 0, the supply cut −ΔG ≤ 0, S = N − ΔG,
 *   U = MAX(M − ΔG, 0), the cut beyond the share = MAX(ΔG − M, 0) and
 *   demand left U / H lies in 0–1; before 0.17.0 S = N + R and U = M + R.
 * Tolerances are float noise only: 1e-12 of the operands' magnitude for single
 * operations, 1e-10 of Σ|x| for sums over a run.
 */
export function checkReportTotals(input: ModelInput, out: ModelOutput): string | null {
	const get = seriesMap(out);
	const sum = (a: number[], from = 0, to = a.length - 1) => {
		let s = 0;
		for (let t = from; t <= to; t++) s += a[t]!;
		return s;
	};
	const sumAbs = (a: number[]) => a.reduce((s, v) => s + Math.abs(v), 0);
	/** |a − b| within `rel` of `scale` (default: the larger magnitude). */
	const close = (a: number, b: number, rel = 1e-12, scale = Math.max(Math.abs(a), Math.abs(b))) => Math.abs(a - b) <= rel * scale;
	const c = out.summary.ewrCompliance!;
	const cellDays = c.days.flat();
	if (sum(cellDays) !== out.days) return `EWR grid: cells hold ${sum(cellDays)} days, the run has ${out.days}`;
	const d0 = toEpochDay(out.startDate);
	const monthLen = (wy: number, m: number) => {
		const cal = ((m + 9) % 12) + 1; // water-year index 0 = Oct
		const year = cal >= 10 ? wy : wy + 1;
		return new Date(Date.UTC(year, cal, 0)).getUTCDate();
	};
	const grid = (g: EwrComplianceGrid, daily: number[], label: string, daysNotMet: number): string | null => {
		for (let r = 0; r < c.waterYears.length; r++) {
			for (let m = 0; m < 12; m++) {
				const n = c.days[r]![m]!;
				const nm = g.daysNotMet[r]![m]!;
				const v = g.shortfallM3[r]![m]!;
				if (n > monthLen(c.waterYears[r]!, m)) return `EWR grid ${label} ${c.waterYears[r]}/${m}: ${n} days in a month`;
				if (nm < 0 || nm > n || v < 0 || (n === 0 && v !== 0)) return `EWR grid ${label} ${c.waterYears[r]}/${m}: ${nm} of ${n} days, ${v} m³`;
			}
		}
		const vol = sum(g.shortfallM3.flat());
		if (!close(vol, -sum(daily), 1e-10, sumAbs(daily))) return `EWR grid ${label}: Σ volume ${vol} ≠ −Σ daily shortfall ${-sum(daily)}`;
		const short = daily.filter((v) => v < 0).length;
		if (sum(g.daysNotMet.flat()) !== short || short !== daysNotMet) return `EWR grid ${label}: ${sum(g.daysNotMet.flat())} days not met, daily series ${short}, summary ${daysNotMet}`;
		return null;
	};
	if (c.waterYears[0] !== waterYearOfDay(d0) || c.waterYears.at(-1) !== waterYearOfDay(d0 + out.days - 1)) return 'EWR grid: water years do not span the run';
	const bad = grid(c.outlet, get.get('null|ewr_shortfall')!, 'outlet', out.summary.catchment.ewrDaysNotMet);
	if (bad) return bad;
	// A farm's grid is its EWR charge (engine ≥ 0.17.0, audit Q17); older runs gridded AB.
	const farmEwr = (id: string) => get.get(`${id}|ewr_charge`) ?? get.get(`${id}|ewr_shortfall_incremental`)!;
	for (const g of c.farms) {
		const fs = out.summary.farms.find((f) => f.nodeId === g.nodeId)!;
		const b = grid(g, farmEwr(g.nodeId!), g.nodeId ?? '?', fs.daysEwrNotMet);
		if (b) return b;
	}
	// River abstractions' pumps (engine ≥ 1.66.0): the summary's pump-limited means and days present exactly
	// with the column, the mean its daily mean, the days within the run.
	for (const f of out.summary.farms) {
		for (const k of f.riverTakes ?? []) {
			const PL = get.get(`${f.nodeId}|${riverPumpLimitedKey(k.key)}`);
			if (!!PL !== (k.avgPumpLimitedM3Day !== undefined) || !!PL !== (k.daysPumpLimited !== undefined)) return `river abstraction ${f.nodeId}/${k.key}: pump-limited means ${PL ? 'missing' : 'without the column'}`;
			if (PL && (!close(k.avgPumpLimitedM3Day!, sum(PL) / out.days, 1e-10, sumAbs(PL) / out.days) || !(k.daysPumpLimited! >= 0 && k.daysPumpLimited! <= PL.filter((v) => v > 0).length)))
				return `river abstraction ${f.nodeId}/${k.key}: pump-limited mean ${k.avgPumpLimitedM3Day} or ${k.daysPumpLimited} days differ from the daily series`;
		}
	}

	// EWR agreement with the observed record: it counts every observed day once,
	// either scored or left out by a calibration exclusion; on the scored days
	// the model side is exactly the outlet test, and the breakdowns add back up.
	const ag = out.summary.catchment.ewrAgreement;
	const obsSeries = get.get('null|observed_flow');
	if (ag) {
		if (!obsSeries) return 'EWR agreement without an observed_flow series';
		const shortDaily = get.get('null|ewr_shortfall')!;
		const excluded = excludedDayMask(exclusionRanges(sanitizeExclusions(input.settings.calibrationExclusions, [])), out.startDate, out.days);
		// A reading above a low-flow period's threshold (engine ≥ 1.90.0, issue #557) is no observation here: the
		// outlet record's kind as the run picks it (run.ts pickObservedKind; not imported, run.ts imports this module).
		const series = input.series ?? {};
		const wanted = input.settings.calibrationFlowKind;
		const outletKind = wanted && series[wanted] ? wanted : series.flow_observed_m3s ? 'flow_observed_m3s' : 'flow_logger_m3s';
		const cap = lowFlowThresholds(resolveQualityFlags(input.settings.qualityFlags).lowFlowPeriods, outletKind, toEpochDay(out.startDate), out.days);
		// A gap-filled day is no reading, so the period never leaves it out (issue #567).
		const filledDay = get.get(`null|${FLOW_FILL_COLUMNS.observed_flow.code.key}`);
		let observed = 0;
		let modelBelow = 0;
		for (let t = 0; t < out.days; t++) {
			if (!Number.isFinite(obsSeries[t]!)) continue;
			if (cap && obsSeries[t]! / 86_400 > cap[t]! && !filledDay?.[t]) continue;
			observed++;
			if (!excluded[t] && shortDaily[t]! < 0) modelBelow++;
		}
		const o = ag.overall;
		if (ag.days + ag.excludedDays !== observed || o.days !== ag.days) return `EWR agreement: ${ag.days} days counted, ${observed} observed`;
		if (o.bothBelow + o.falseAlarm + o.miss + o.bothAbove !== o.days) return 'EWR agreement: the 2×2 cells do not add up to its days';
		if (o.bothBelow + o.falseAlarm !== modelBelow) return `EWR agreement: model below on ${o.bothBelow + o.falseAlarm} days, the outlet test on ${modelBelow}`;
		for (const k of ['days', 'bothBelow', 'falseAlarm', 'miss', 'bothAbove'] as const) {
			if (sum(ag.byMonth.map((m) => m[k])) !== o[k] || sum(ag.byWaterYear.map((y) => y[k])) !== o[k]) return `EWR agreement: ${k} by month / water year ≠ overall`;
		}
	} else if (obsSeries) {
		return 'EWR agreement missing although the run has a gauge or logger record';
	}

	// FarmSummary: whole-run means of the daily series.
	for (const f of out.summary.farms) {
		const dm = sum(get.get(`${f.nodeId}|demand`)!) / out.days;
		const sp = sum(get.get(`${f.nodeId}|supplied`)!) / out.days;
		if (!close(f.avgDemandM3Day, dm) || !close(f.avgSuppliedM3Day, sp)) return `farm summary ${f.nodeId}: means differ from the daily series`;
		if (f.fractionSupplied < 0 || f.fractionSupplied > 1 + 1e-12) return `farm summary ${f.nodeId}: fraction supplied ${f.fractionSupplied}`;
		// Boreholes (WP-1.34): means present exactly when the farm has them.
		const gwS = get.get(`${f.nodeId}|groundwater_used`);
		if (!!gwS !== (f.avgGroundwaterM3Day !== undefined)) return `farm summary ${f.nodeId}: groundwater mean ${gwS ? 'missing' : 'without boreholes'}`;
		if (gwS && (!close(f.avgGroundwaterM3Day!, sum(gwS) / out.days) || !close(f.avgBaseflowDepletionM3Day!, sum(get.get(`${f.nodeId}|baseflow_depletion`)!) / out.days)))
			return `farm summary ${f.nodeId}: groundwater means differ from the daily series`;
	}

	// Curtailment over its reporting window.
	const k = out.summary.curtailment!;
	const from = toEpochDay(k.reportStart) - d0;
	const to = toEpochDay(k.reportEnd) - d0;
	if (from < 0 || to >= out.days || to < from || k.days !== to - from + 1) return `curtailment window ${k.reportStart} … ${k.reportEnd} outside the run`;
	const n = to - from + 1;
	let sumH = 0;
	let sumI = 0;
	let sumM = 0;
	for (const row of k.farms) {
		const w = `curtailment ${row.nodeId}`;
		const mean = (key: string) => sum(get.get(`${row.nodeId}|${key}`)!, from, to) / n;
		const mH = mean('demand');
		const mI = mean('supplied');
		const mR = sum(farmEwr(row.nodeId), from, to) / n;
		if (!close(row.demandM3Day, mH) || !close(row.suppliedM3Day, mI) || !close(row.ewrShortfallM3Day, mR))
			return `${w}: H/I/R ${row.demandM3Day}/${row.suppliedM3Day}/${row.ewrShortfallM3Day} ≠ window means ${mH}/${mI}/${mR}`;
		// Daily supplied ≤ demand and shortfall ≤ 0, so their means are too (float sums are monotone).
		if (row.ewrShortfallM3Day > 0 || row.suppliedM3Day > row.demandM3Day) return `${w}: shortfall ${row.ewrShortfallM3Day} > 0 or supplied ${row.suppliedM3Day} > demand ${row.demandM3Day}`;
		if (row.targetM3Day > row.demandM3Day || row.targetM3Day < 0) return `${w}: target ${row.targetM3Day} outside [0, demand ${row.demandM3Day}]`;
		const M = row.targetM3Day;
		// Engine ≥ 0.17.0: −ΔG, the supply cut for the EWR (audit Q13).
		const cut = row.ewrSupplyCutM3Day;
		const id = (x: CurtailmentFarm, a: number, b: number, what: string, ...ops: number[]) =>
			close(a, b, 1e-12, Math.max(Math.abs(a), Math.abs(b), ...ops.map(Math.abs))) ? null : `${w}: ${what} (${a} vs ${b}) in ${JSON.stringify(x)}`;
		const e =
			id(row, row.reduceGainM3Day, M - row.suppliedM3Day, 'N ≠ M − I', M, row.suppliedM3Day) ??
			(cut === undefined
				? id(row, row.totalChangeM3Day, row.reduceGainM3Day + row.ewrShortfallM3Day, 'S ≠ N + R', row.reduceGainM3Day, row.ewrShortfallM3Day) ??
					id(row, row.volumeLeftM3Day, M + row.ewrShortfallM3Day, 'U ≠ M + R', M, row.ewrShortfallM3Day)
				: id(row, row.ewrChargeIrrigationM3Day! + row.ewrChargeStorageM3Day!, row.ewrShortfallM3Day, 'R_irr + R_store ≠ R', row.ewrChargeIrrigationM3Day!, row.ewrChargeStorageM3Day!) ??
					(row.basicNeedsM3Day === undefined
						? id(row, row.totalChangeM3Day, row.reduceGainM3Day + cut, 'S ≠ N − ΔG', row.reduceGainM3Day, cut) ??
							id(row, row.volumeLeftM3Day, Math.max(M + cut, 0), 'U ≠ MAX(M − ΔG, 0)', M, cut)
						: // The basic-needs floor (engine ≥ 1.44.0): the window mean of basic_needs, the volume left never below it.
							id(row, row.basicNeedsM3Day, sum(get.get(`${row.nodeId}|${BASIC_NEEDS_SERIES.key}`) ?? [NaN], from, to) / n, 'floor ≠ the window mean of basic_needs') ??
							id(row, row.totalChangeM3Day, Math.max(row.reduceGainM3Day + cut, row.basicNeedsM3Day - row.suppliedM3Day), 'S ≠ MAX(N − ΔG, floor − I)', row.reduceGainM3Day, cut, row.suppliedM3Day) ??
							id(row, row.volumeLeftM3Day, Math.max(M + cut, 0, row.basicNeedsM3Day), 'U ≠ MAX(M − ΔG, 0, floor)', M, cut) ??
							id(row, row.basicNeedsHeldM3Day ?? NaN, row.volumeLeftM3Day - Math.max(M + cut, 0), 'held ≠ U − MAX(M − ΔG, 0)', M, cut) ??
							(row.basicNeedsM3Day > row.demandM3Day * (1 + 1e-12) ? `${w}: basic-needs floor ${row.basicNeedsM3Day} above the demand ${row.demandM3Day}` : null)) ??
					id(row, row.ewrCutBeyondShareM3Day ?? NaN, Math.max(-cut - M, 0), 'cut beyond share ≠ MAX(ΔG − M, 0)', M, cut) ??
					(row.ewrChargeIrrigationM3Day! > 0 || row.ewrChargeIrrigationM3Day! < row.ewrShortfallM3Day - 1e-12 * Math.abs(row.ewrShortfallM3Day) || cut > 0
						? `${w}: EWR charge ${row.ewrShortfallM3Day}, irrigation part ${row.ewrChargeIrrigationM3Day}, supply cut ${cut}`
						: null) ??
					(row.fractionOfDemandLeft !== null && (row.fractionOfDemandLeft < 0 || row.fractionOfDemandLeft > 1 + 1e-12)
						? `${w}: demand left ${row.fractionOfDemandLeft} outside 0–1`
						: null)) ??
			id(row, row.reduceGainLs, row.reduceGainM3Day / 86.4, 'l/s ≠ m³/day ÷ 86.4') ??
			id(row, row.totalChangeLs, row.totalChangeM3Day / 86.4, 'total l/s ≠ m³/day ÷ 86.4');
		if (e) return e;
		const H = row.demandM3Day;
		const I = row.suppliedM3Day;
		if ((row.fractionSupplied === null) !== (H === 0)) return `${w}: fraction supplied null iff demand 0`;
		sumH += H;
		sumI += I;
		sumM += row.targetM3Day;
	}
	if (!close(k.totals.demandM3Day, sumH) || !close(k.totals.suppliedM3Day, sumI)) return `curtailment totals ${k.totals.demandM3Day}/${k.totals.suppliedM3Day} ≠ Σ farms ${sumH}/${sumI}`;
	if (sumH === 0 ? k.equitableFraction !== null : !close(k.equitableFraction!, sumI / sumH)) return `curtailment equitable fraction ${k.equitableFraction} ≠ ${sumI}/${sumH}`;
	if (sumH > 0 && !close(sumM, sumI, 1e-12 * Math.max(1, k.farms.length))) return `curtailment targets Σ ${sumM} do not redistribute the supplied ${sumI}`;
	return checkUserReports(input, out, get, from, to);
}

/**
 * Other water users' summaries and curtailment rows (WP-1.33): present exactly
 * when the network has users; whole-run and window means of the daily series;
 * 0 ≤ supplied ≤ demand; a priority user is never cut and keeps its whole
 * charge; a non-priority user's cut −ΔG = MAX(charge ÷ k, −supplied) ≤ 0 with
 * k = 1 − return share, and the charge left standing = MIN(0, charge − k·cut).
 * A priority user with a fixed restriction % c (engine 1.86.0) is cut by
 * −ΔG = MAX(charge ÷ k, −supplied, −MAX(0, c·H − mean(D − restricted_demand))).
 */
function checkUserReports(input: ModelInput, out: ModelOutput, get: SeriesMap, from: number, to: number): string | null {
	const users = input.model.nodes.filter((n) => n.kind === 'user');
	const sum = (a: number[], a0 = 0, b = a.length - 1) => {
		let x = 0;
		for (let t = a0; t <= b; t++) x += a[t]!;
		return x;
	};
	const close = (a: number, b: number) => Math.abs(a - b) <= 1e-12 * Math.max(Math.abs(a), Math.abs(b)) + 1e-12;
	const us = out.summary.users;
	const rows = out.summary.curtailment?.otherUsers;
	if (!users.length) return us || rows ? 'user summaries without other water users' : null;
	if (!us || !rows || us.length !== users.length || rows.length !== users.length) return 'user summaries missing for the other water users';
	const n = to - from + 1;
	for (const u of users) {
		const s = us.find((x) => x.nodeId === u.id);
		const row = rows.find((x) => x.nodeId === u.id);
		if (!s || !row) return `user ${u.id}: no summary or curtailment row`;
		const col = (k: string) => get.get(`${u.id}|${k}`)!;
		const [D, G, T, C] = ['demand', 'supplied', 'return_flow', 'ewr_charge'].map(col) as number[][];
		if (!close(s.avgDemandM3Day, sum(D!) / out.days) || !close(s.avgSuppliedM3Day, sum(G!) / out.days) || !close(s.avgReturnedM3Day, sum(T!) / out.days) || !close(s.avgEwrChargeM3Day, -sum(C!) / out.days))
			return `user summary ${u.id}: means differ from the daily series`;
		if (s.fractionSupplied < 0 || s.fractionSupplied > 1 + 1e-12) return `user summary ${u.id}: fraction supplied ${s.fractionSupplied}`;
		// Its pump (engine ≥ 1.58.0): the means of pump_limited and of the river take (supplied − groundwater_used), present exactly with the series.
		const PL = get.get(`${u.id}|pump_limited`);
		if (!!PL !== (s.avgPumpLimitedM3Day !== undefined) || !!PL !== (s.avgRiverAbstractionM3Day !== undefined)) return `user summary ${u.id}: pump means ${PL ? 'missing' : 'without a pump'}`;
		if (PL) {
			const GW = get.get(`${u.id}|groundwater_used`);
			const river = sum(G!) - (GW ? sum(GW as number[]) : 0);
			if (!close(s.avgPumpLimitedM3Day!, sum(PL as number[]) / out.days) || Math.abs(s.avgRiverAbstractionM3Day! - river / out.days) > 1e-9 * Math.max(1, sum(G!) / out.days) || !(s.daysPumpLimited! >= 0 && s.daysPumpLimited! <= out.days))
				return `user summary ${u.id}: pump means differ from the daily series`;
		}
		const w = `curtailment user ${u.id}`;
		if (!close(row.demandM3Day, sum(D!, from, to) / n) || !close(row.suppliedM3Day, sum(G!, from, to) / n) || !close(row.ewrChargeM3Day, sum(C!, from, to) / n)) return `${w}: window means differ from the daily series`;
		if (row.suppliedM3Day > row.demandM3Day || row.ewrChargeM3Day > 0) return `${w}: supplied ${row.suppliedM3Day} > demand or charge ${row.ewrChargeM3Day} > 0`;
		const k = 1 - Math.min(Math.max(u.userReturnPct ?? 0, 0), 1);
		const senior = (u.userPriority ?? 'senior') !== 'junior';
		// A senior user's fixed restriction % (engine 1.86.0, issue #523 B3): curtailed, by at most that share of its demand.
		const rv = u.userRestrictionPct;
		const c = senior && typeof rv === 'number' && Number.isFinite(rv) && rv > 0 && rv <= 1 ? rv : 0;
		const curtailed = !senior || c > 0;
		// What the drought restriction rule already took of its demand counts against the % (engine 1.86.0): the two cut at most c × H together.
		const DR = c > 0 ? get.get(`${u.id}|${RESTRICTION_SERIES.restricted.key}`) : undefined;
		const taken = DR ? Math.max(0, row.demandM3Day - sum(DR as number[], from, to) / n) : 0;
		const room = Math.max(0, c * row.demandM3Day - taken);
		const cut = !curtailed || !(k > 0) ? 0 : senior ? Math.max(row.ewrChargeM3Day / k, -row.suppliedM3Day, -room) : Math.max(row.ewrChargeM3Day / k, -row.suppliedM3Day);
		if ((row.restrictionPct ?? 0) !== c) return `${w}: restriction % ${row.restrictionPct} ≠ the user's fixed ${c}`;
		if (row.curtailed !== curtailed || !close(row.supplyCutM3Day, cut) || row.supplyCutM3Day > 0) return `${w}: supply cut ${row.supplyCutM3Day} ≠ ${cut} (${senior ? (c > 0 ? `senior, fixed ${c}` : 'senior: not curtailed') : 'junior'})`;
		if (!close(row.uncurtailedChargeM3Day, Math.min(0, row.ewrChargeM3Day - cut * k))) return `${w}: charge left standing ${row.uncurtailedChargeM3Day}`;
		if (!close(row.supplyCutLs, row.supplyCutM3Day / 86.4)) return `${w}: l/s ≠ m³/day ÷ 86.4`;
	}
	return null;
}

function waterYearOfDay(day: number): number {
	const d = new Date(day * 86_400_000);
	return d.getUTCMonth() + 1 >= 10 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
}

/**
 * The runoff model's water balance, from the run's own series (nothing to
 * check when the caller supplied the natural flow):
 * - every day, rain − AET − Q + exchange = Δ(Σ stores), Q = natural flow in
 *   mm over the catchment, starting from the post-warm-up storage (whose
 *   stores, when recorded, sum to it and sit in their bounds);
 * - Q ≥ 0, 0 ≤ AET ≤ PET, stores ≥ 0 and the production store ≤ X1;
 * - the summary's totals are the sums of the series and close the balance.
 */
/** The area-weighted X1 of the units' zones (summary.unitRain.zones, engine 1.106.0), or null without zones. */
function zonedX1(u: ModelOutput['summary']['unitRain']): number | null {
	if (!u?.zones?.length) return null;
	const area = new Map(u.units.map((x) => [x.nodeId, x.areaKm2]));
	let a = 0;
	let ax = 0;
	for (const z of u.zones)
		for (const id of z.units) {
			const k = area.get(id) ?? 0;
			a += k;
			ax += k * z.params.x1;
		}
	return a > 0 ? ax / a : null;
}

export function checkRunoffBalance(input: ModelInput, out: ModelOutput): string | null {
	const b = out.summary.runoff;
	const get = seriesMap(out);
	// Natural flow a caller supplied (runModelWith: tests, the workbook replay) has no runoff model, so no stores and no balance.
	if (!b) return get.has('null|aet') ? `runoff model ${String(input.settings.runoffModel ?? defaultProjectSettings().runoffModel)} reported its stores but no water balance` : null;
	const s = (k: string) => get.get(`null|${k}`);
	const rain = s('rain_used')!;
	const pet = s('pet')!;
	const aet = s('aet')!;
	const nat = s('natural_flow')!;
	const stores = ['production_store', 'routing_store', 'uh_store'].map((k) => s(k)!);
	const ex = s('exchange');
	if (!rain || !pet || !aet || stores.some((x) => !x)) return 'runoff series missing';
	if (!ex && b.params.x2 !== 0) return 'exchange series missing with X2 ≠ 0';
	const toMm = 1 / (b.areaKm2 * 1000);
	const t9 = (x: number) => 1e-9 + 1e-12 * Math.abs(x);
	// The production store's cap: X1, or under calibration zones (engine 1.106.0, issue #555) each unit's zone's X1
	// weighted by its area, as the catchment's stores are the units' area-weighted means.
	const x1Cap = zonedX1(out.summary.unitRain) ?? b.params.x1!;
	// Each store's start (engine ≥ 1.20.0) sums to the total and sits in its bounds.
	if (b.storesStartMm) {
		const start = ['production_store', 'routing_store', 'uh_store'].map((k) => b.storesStartMm![k]);
		if (start.some((x) => typeof x !== 'number' || !Number.isFinite(x) || x < -t9(0)) || start[0]! > x1Cap + t9(x1Cap))
			return `runoff stores at the start ${JSON.stringify(b.storesStartMm)} are missing or outside their bounds`;
		const sum = start[0]! + start[1]! + start[2]!;
		if (Math.abs(sum - b.storageStartMm) > t9(b.storageStartMm)) return `runoff stores at the start sum to ${sum} mm, not the ${b.storageStartMm} mm storage`;
	}
	let before = b.storageStartMm;
	const tot = { rain: 0, pet: 0, aet: 0, flow: 0, ex: 0 };
	for (let t = 0; t < out.days; t++) {
		const q = nat[t]! * toMm;
		const e = ex ? ex[t]! : 0;
		const after = stores[0]![t]! + stores[1]![t]! + stores[2]![t]!;
		const d = rain[t]! - aet[t]! - q + e - (after - before);
		if (Math.abs(d) > t9(Math.max(before, after, rain[t]!))) return `runoff day ${t}: rain − AET − Q + exchange − Δstorage = ${d}`;
		if (q < 0 || aet[t]! < 0 || aet[t]! > pet[t]! + t9(pet[t]!)) return `runoff day ${t}: Q ${q}, AET ${aet[t]}, PET ${pet[t]}`;
		if (stores.some((x) => x[t]! < -t9(0)) || stores[0]![t]! > x1Cap + t9(x1Cap)) return `runoff day ${t}: a store is outside its bounds`;
		tot.rain += rain[t]!;
		tot.pet += pet[t]!;
		tot.aet += aet[t]!;
		tot.flow += q;
		tot.ex += e;
		before = after;
	}
	const scale = Math.max(1, tot.rain + tot.aet + tot.flow + Math.abs(tot.ex) + b.storageStartMm + before);
	const near = (a: number, c: number) => Math.abs(a - c) <= 1e-9 * scale;
	if (!near(b.rainMm, tot.rain) || !near(b.petMm, tot.pet) || !near(b.aetMm, tot.aet) || !near(b.flowMm, tot.flow) || !near(b.exchangeMm, tot.ex) || !near(b.storageEndMm, before))
		return `runoff summary ${JSON.stringify(b)} disagrees with the series`;
	if (!near(b.rainMm - b.aetMm - b.flowMm + b.exchangeMm, b.storageEndMm - b.storageStartMm)) return 'runoff summary does not close its balance';
	return checkUnitRunoff(out, get, b);
}

/**
 * Under per-unit rain (engine ≥ 1.78.0, docs/model.md §2.4h): each unit's
 * balance closes, its runoff series and rain series total its summary, the
 * area is the units' and natural flow is their runoff summed every day.
 */
function checkUnitRunoff(out: ModelOutput, get: Map<string, number[]>, b: NonNullable<ModelOutput['summary']['runoff']>): string | null {
	const u = out.summary.unitRain;
	if (!u) return null;
	const area = u.units.reduce((s, x) => s + x.areaKm2, 0);
	if (Math.abs(area - b.areaKm2) > 1e-9 * Math.max(1, area)) return `per-unit runoff: the units' areas sum to ${area} km², not the ${b.areaKm2} km² the runoff summary is over`;
	const nat = get.get('null|natural_flow')!;
	const sum = new Float64Array(out.days);
	for (const x of u.units) {
		const near = (a: number, c: number) => Math.abs(a - c) <= 1e-9 * Math.max(1, Math.abs(x.rainMm) + Math.abs(x.aetMm) + Math.abs(x.flowMm) + Math.abs(x.exchangeMm) + x.storageStartMm + x.storageEndMm);
		if (!near(x.rainMm - x.aetMm - x.flowMm + x.exchangeMm, x.storageEndMm - x.storageStartMm)) return `per-unit runoff: "${x.name}" doesn't close its balance`;
		const rain = get.get(`${x.nodeId}|${UNIT_RAIN_SERIES.rain.key}`);
		const runoff = get.get(`${x.nodeId}|${UNIT_RAIN_SERIES.runoff.key}`);
		if (!rain || !runoff) return `per-unit runoff: "${x.name}" has no rain or runoff series`;
		let r = 0;
		let q = 0;
		for (let t = 0; t < out.days; t++) {
			if (!(rain[t]! >= 0) || !(runoff[t]! >= 0)) return `per-unit runoff: "${x.name}" day ${t}: rain ${rain[t]} or runoff ${runoff[t]} below 0`;
			r += rain[t]!;
			q += runoff[t]!;
			sum[t] = sum[t]! + runoff[t]!;
		}
		if (!near(r, x.rainMm) || !near(q / (x.areaKm2 * 1000), x.flowMm)) return `per-unit runoff: "${x.name}"'s series disagree with its summary`;
	}
	for (let t = 0; t < out.days; t++) if (Math.abs(sum[t]! - nat[t]!) > 1e-9 * Math.max(1, nat[t]!)) return `per-unit runoff day ${t}: natural flow ${nat[t]} ≠ Σ the units' runoff ${sum[t]}`;
	return null;
}

/**
 * A farm's intermediate columns (verify/columns.ts) follow their formulas and
 * add up to the published ones, so the export can be trusted for redoing a
 * day by hand:
 * - crop requirement F = MAX(0, gross demand) − effective rain used, F ≥ 0
 *   (checkSoilWater checks where the effective rain used came from), and the
 *   abstraction demand D = F / e (audit N1);
 * - the splits conserve water: K + L = H, M + N = I, with 0 ≤ K ≤ H × % and
 *   0 ≤ M ≤ I × %; 0 ≤ O ≤ MIN(diversion capacity (the month's, when set by
 *   month, engine ≥ 1.32.0), L + N);
 * - the dam's surface A = A_full × (Q[t−1] / capacity)^b (A_full as entered,
 *   or capacity ÷ 3 m), or linear in the survey curve when there is one
 *   (WP-3.5); rain on it Pd = rain × A / 1000; evaporation
 *   E = MIN(lake factor (that month's, when monthly) × A-pan ÷ days in month
 *   × A / 1000, Q[t−1] + Pd + J), and for b > 1 also ≤ (1 − seepage) ×
 *   Q[t−1] / b (engine 0.21.1; a curve's local b = Q·A′/A);
 *   seepage Sp = MIN(seepage × Q[t−1], Q[t−1] + Pd + J − E) (audit N2), and
 *   S0 = Q[t−1] + Pd − E − Sp is what the day starts from;
 * - the release (WP-3.5) X ≤ the outlet: under pass inflow X = MIN(K + M + O,
 *   required below the dam − S, outlet, S0 + M + O + K + J), the requirement
 *   being the rule's monthly amount or the EWR required at the node (Z);
 *   under fixed X = MIN(the month's amount, outlet, S0 + M + O + K + J −
 *   dead storage), never < 0; no rule, no release column; X = 0 on a day
 *   the dam has no capacity (not in service yet, or silted full, §2.7g);
 * - G = MIN(MAX(S0 + M + O + K + J − X − dead storage, 0), D): irrigation
 *   takes what is above the minimum operating level, up to demand (Q5);
 * - a farm with a supply rule that pumps from the river (WP-3.8) has the
 *   column river_abstraction Gr, and only such a farm: while it pumps from
 *   the river (always under river first and run of river; under trigger from
 *   the day the start-of-day storage falls below the trigger until the day it
 *   is back at the stop level) Gr = MIN(pump capacity, MAX(0, S − MAX(Zs,
 *   a pass-inflow release's target, the hands-off flow)), demand) taken before the dam, or after
 *   it under run of river, and 0 otherwise; run of river sends everything
 *   below the dam (K = M = O = 0); the dam gives G − Gr;
 * - P = S0 + M + O + K + J − X − (G − Gr), Q = MIN(P, capacity), R = MAX(P − capacity, 0);
 * - S = L + N − O, T = β·(1 − e)·G, U = R + S − Gr + T + returned seepage + X,
 *   returned seepage = Sp × the seepage return share (WP-3.5), the rest lost;
 * - V is the recomputed balance residual and is float noise.
 */
export function checkWorkings(input: ModelInput, out: ModelOutput): string | null {
	const bores = boreholesByNode(input.model, []);
	const get = seriesMap(out);
	// Open-water evaporation depth per day and the day's rain on a dam (audit N2), from the run's own settings and rain.
	const day0 = toEpochDay(out.startDate);
	// Each day's calendar month, once for every farm (the day loop reads it several times a day).
	const months = calendarMonths(day0, out.days);
	const evapShared = lakeEvaporationMmDay(input, out.startDate, out.days);
	// Under the A-pan per hydro unit (engine ≥ 1.117.0) a covered unit's dam loses its own row.
	const perUnit = inputApanUnits(input);
	const rainFinal = get.get('null|rain_final');
	const damRain = (t: number) => {
		const v = rainFinal?.[t];
		return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
	};
	for (const n of input.model.nodes) {
		if (n.kind !== 'farm') continue;
		const g = (k: string) => get.get(`${n.id}|${k}`);
		const keys = ['gross_demand', 'effective_rain', 'crop_requirement', 'demand', 'supplied', 'inflow_upstream', 'runoff', 'transfer', 'upstream_to_dam', 'upstream_below_dam', 'runoff_to_dam', 'runoff_below_dam', 'diverted_to_dam', 'dam_area', 'rain_on_dam', 'dam_evaporation', 'dam_seepage', 'interim_storage', 'dam_storage', 'spill', 'below_dam_not_diverted', 'return_flow', 'outflow', 'balance_residual'];
		const cols = keys.map(g);
		const missing = keys.find((_, i) => !cols[i]);
		if (missing) return `${n.id}: working column ${missing} missing`;
		const [gross, eff, F, D, G, H, I, J, K, L, M, N, O, AREA, PD, EV, SP, P, Q, R, S, T, U, V] = cols as number[][];
		const evapMmDay = perUnit?.setting.units[n.id] ? lakeEvaporationMmDay(input, out.startDate, out.days, n.id) : evapShared;
		// The priority users' requirement (WP-1.33): present only when a priority user's demand is passed down.
		const ZS = g('senior_requirement');
		const PASSED = g('passed_for_senior');
		if (ZS && !PASSED) return `${n.id}: working column passed_for_senior missing`;
		const upNodes = input.model.nodes.filter((u) => u.downstreamNodeId === n.id);
		const upZS = upNodes.map((u) => get.get(`${u.id}|senior_requirement`));
		const upLost = upNodes.map((u) => get.get(`${u.id}|${SENIOR_REACH_LOSS_SERIES.key}`));
		// Boreholes (WP-1.34, WP-3.9).
		const bore = boreholeOf(n, bores.get(n.id) ?? [], []).borehole;
		const replay = boreholeReplay(bore, day0);
		const GW = g('groundwater_used');
		const GD = g('groundwater_to_dam');
		const DEP = g('baseflow_depletion');
		if (bore && (!GW || !DEP)) return `${n.id}: groundwater columns missing for a farm with boreholes`;
		if (!!GD !== !!bore?.units.some((u) => u.toDam)) return `${n.id}: groundwater_to_dam ${GD ? 'without' : 'missing for'} a borehole that pumps into the dam`;
		if (ZS && upZS.some((a) => !a)) return `${n.id}: an upstream hydrological unit has no senior_requirement series`;
		// The dam's area–storage relation, as runModel resolves it (audit N2).
		const { areaFull, b, seep, seepReturn: seepRet } = damWorkings(n);
		// Survey curve, release and seepage destination (WP-3.5).
		const curve = n.damCapacityM3 > 0 ? resolveDamCurve(n) : null;
		const rel = resolveRelease(n, []);
		const REL = g('dam_release');
		const SPL = g('dam_seepage_lost');
		if (!!rel !== !!REL) return `${n.id}: dam_release column ${REL ? 'without' : 'missing for'} a release rule`;
		// Supply rule and river pump (WP-3.8).
		const sup = supplyOf(n, []).supply;
		// Hands-off flow and River to dam by month (engine ≥ 1.32.0).
		const ops = operatingOf(n, []);
		const divertOf = { divertCapacityM3Day: ops.divertCapacityM3Day ?? n.divertCapacityM3Day, ...(ops.divertM3DayByMonth ? { divertM3DayByMonth: ops.divertM3DayByMonth } : {}) };
		const RA = g('river_abstraction');
		if (!!sup !== !!RA) return `${n.id}: river_abstraction column ${RA ? 'without' : 'missing for'} a supply rule that pumps from the river`;
		let onRiver = false;
		if ((seepRet < 1) !== !!SPL) return `${n.id}: dam_seepage_lost column ${SPL ? 'with all seepage returning' : 'missing'}`;
		const Zc = g('ewr_cumulative')!;
		const e = runEfficiency(input, n);
		const returnPerSupplied = runReturnFlow(n.returnFlowFraction, e);
		// Registered volumes (engine ≥ 1.18.0): a full allocation's factor on the demand, a cap's room per source.
		const KF = g(ALLOCATION_SERIES.demandFactor.key);
		// The surface room left to the unit's own sources: the day's room less what its dam rules sent out of the
		// catchment first (engine ≥ 1.88.0, docs/engine-audit.md X1); blank stays blank.
		const RS = roomAfterExternal(g(ALLOCATION_SERIES.surfaceRoom.key), externalSent(input, n.id, get, out.days));
		const RG = g(ALLOCATION_SERIES.groundwaterRoom.key);
		// The demand factor on F each day (the demand.scale scenario op from settings.demandFactorFrom, × a full allocation's).
		// On F, the crops' own factor too (engine ≥ 1.45.0, demand.scale with part 'crops').
		const { perDay: DF, scaled } = dailyDemandFactor(input.settings, n, day0, out.days, KF, 'crops');
		// Demand objects (engine ≥ 1.7.0): their demand adds to F / e, and G splits between crops and objects.
		const objs = objectColumns(input, n, get, out);
		if (typeof objs === 'string') return objs;
		// River abstractions (engine ≥ 1.65.0, docs/model.md §2.7j): each pool starts the run full.
		const riv = riverColumns(input, n, get, out);
		if (typeof riv === 'string') return riv;
		const rivPrev = riv ? riv.takes.map((k) => k.pool?.capM3 ?? 0) : [];
		// A crop supply table (engine ≥ 1.73.0, docs/model.md §2.7k): the dam side's share of the crops, and what another
		// unit's dam gave them (part of G) and this unit's dam gave other units' crops (out of its storage).
		const shares = cropSharesOf(n, []).shares;
		const cds = shares ? shares.dam : riv?.cropsOnRiver ? 0 : 1;
		const RIN = g(REMOTE_SERIES.in.key);
		const ROUT = g(REMOTE_SERIES.out.key);
		// The basic-needs floor (engine ≥ 1.44.0): the scenario's restriction alone (a floor holds against it), and
		// the unit's basic_needs column, Σ MIN(floor, demand) over its floored objects, exactly when it has one.
		const SC = objs && objs.floor.some((f) => f !== null) ? dailyDemandFactor(input.settings, n, day0, out.days, undefined).perDay : null;
		// Each object's own factor (engine ≥ 1.45.0): the unit's × its category's, with and without a full allocation's.
		const objFactors = objs
			? objs.category.map((c) => ({ df: dailyDemandFactor(input.settings, n, day0, out.days, KF, c).perDay, sc: dailyDemandFactor(input.settings, n, day0, out.days, undefined, c).perDay }))
			: null;
		const abstractFrom = SC ? abstractionStartDay(n, day0, out.days, []) : 0;
		const BN = g(BASIC_NEEDS_SERIES.key);
		if (!!BN !== !!SC) return `${n.id}: ${BN ? 'a basic_needs column without a domestic or municipal object with people' : 'no basic_needs column for its basic-needs floor'}`;
		if (BN && objs) {
			for (let t = 0; t < out.days; t++) {
				let b = 0;
				objs.floor.forEach((f, k) => {
					if (f !== null) b += dayFloor(f, objs.demand[k]![t]!);
				});
				if (Math.abs(BN[t]! - b) > tol(b)) return `${n.id} day ${t}: basic_needs ${BN[t]} ≠ Σ MIN(floor, demand) ${b}`;
			}
		}
		// A dam whose capacity changes over the run (engine ≥ 1.30.0, ../network/development.ts): the
		// day's factor k, as runModel resolves it, and the dam_capacity column it reports. The checks judge a
		// fresh run, whose record starts on day0 (a resumed run also carries the column when the dam came into
		// service after its capture run's first day, §2.16; capacityScaleOf's spanStart).
		const ks = capacityScaleOf(n, day0, out.days, []);
		const CAPS = g(DAM_CAPACITY_SERIES.key);
		if (!!ks !== !!CAPS) return `${n.id}: ${CAPS ? 'a dam_capacity column for a dam whose capacity doesn\'t change' : 'no dam_capacity column for a dam whose capacity changes'}`;
		const cap0 = n.damCapacityM3;
		const dead0 = n.damMinPct * cap0;
		let qPrev = n.damInitialPct * cap0 * (ks && out.days ? ks[0]! : 1);
		const near = (a: number, b: number, scale: number) => Math.abs(a - b) <= tol(Math.max(Math.abs(a), Math.abs(b), scale));
		// The storage reset (engine ≥ 0.46.0): its step starts the day.
		const SET = g('dam_storage_set');
		// River off-takes (engine ≥ 1.14.0): what arrived here (used first, then into the dam for the rules
		// that top it up, the rest flowing on) and what was taken from the flow leaving here.
		const XIN = g('offtake_in');
		const XUSED = g('offtake_used');
		const XDAM = g('offtake_to_dam');
		const XOUT = g('offtake_out');
		// Conveyance losses seeping back below this unit (engine ≥ 1.42.0): they join the outflow.
		const XRET = g('offtake_loss_return');
		if (!!XIN !== !!XUSED || !!XIN !== !!XDAM) return `${n.id}: river off-take working columns (offtake_used, offtake_to_dam) ${XIN ? 'missing' : 'without an off-take in'}`;
		const topUps = XIN ? offtakeInto(input, n.id, get) : null;
		if (typeof topUps === 'string') return topUps;
		// The drought restriction (engine ≥ 1.54.0): the unit's sources supply its demand after the day's cut, and
		// its objects and crops share by their cut demands (checkDroughtRestriction checks the cut itself).
		const DR = g(RESTRICTION_SERIES.restricted.key);
		const rule = DR ? resolveDroughtRestriction(input.settings.droughtRestriction, []) : null;
		// The unit's own level under the 'own' basis (engine ≥ 1.54.0), else the catchment's.
		const LV = g(RESTRICTION_SERIES.level.key) ?? get.get(`null|${RESTRICTION_SERIES.level.key}`);
		if (DR && (!rule || !LV)) return `${n.id}: a restricted_demand column without a drought restriction rule and its level column`;
		// A unit's base-flow loss and gain (engine 1.86.0, docs/model.md §2.6b): the runoff the split reads is I − loss + gain.
		const BFL = g(BASEFLOW_LOSS_SERIES.key);
		const BFG = g(BASEFLOW_GAIN_SERIES.key);
		// Per take, reused day to day (set for every take before it is read): what it asked, what it pumped from the
		// flow (its take less what its pool gave) and its pool once its level had drawn it (before any refill). A pool
		// is drawn or refilled on a day, never both: it is drawn only once its level has used the flow, which leaves
		// nothing to refill it.
		const asks: number[] = [];
		const fromFlow: number[] = [];
		const heldAfter: number[] = [];
		for (let t = 0; t < out.days; t++) {
			if (SET) qPrev += SET[t]!;
			const gr = gross![t]!, ef = eff![t]!, f = F![t]!, d = D![t]!, gg = G![t]!, h = H![t]!, i = BFL || BFG ? I![t]! - (BFL?.[t] ?? 0) + (BFG?.[t] ?? 0) : I![t]!, j = J![t]!, k = K![t]!, l = L![t]!, m = M![t]!;
			const nn = N![t]!, o = O![t]!, p = P![t]!, q = Q![t]!, r = R![t]!, ss = S![t]!, tt = T![t]!, u = U![t]!, v = V![t]!;
			const kd = ks ? ks[t]! : 1;
			const cap = cap0 * kd;
			const dead = kd === 1 ? dead0 : dead0 * kd;
			// The dam-level triggers read the storage at the entered capacity's scale.
			const qLevel = kd === 1 ? qPrev : kd > 0 ? qPrev / kd : 0;
			if (CAPS && !near(CAPS[t]!, cap, cap0)) return `${n.id} day ${t}: dam_capacity ${CAPS[t]} ≠ the capacity ${cap0} × ${kd}`;
			const df = DF[t]!;
			if (!near(f, df * (Math.max(0, gr) - ef), df * Math.max(Math.abs(gr), Math.abs(ef))) || f < 0)
				return `${n.id} day ${t}: crop requirement ${f} ≠ ${scaled ? `demand factor ${df} × (` : ''}MAX(0, gross ${gr}) − effective rain used ${ef}${scaled ? ')' : ''}`;
			const lvl = LV ? LV[t]! : 0;
			let dr = DR ? DR[t]! : d;
			// River abstractions (engine ≥ 1.65.0): each takes at most MIN(what it asks, its pump), an object's take is
			// what it was supplied, and a pool loses its evaporation from its start-of-day surface. The dam side is asked
			// for the dam-sourced demand only (dr), and gave the rest of G (gd0).
			let dDay = d;
			let gRivT = 0;
			let poolChg = 0;
			const cropAsk = rule ? (f * (1 - checkedCut(rule, lvl, 'crops'))) / e : f / e;
			if (riv || shares) {
				const objAsk = (k: number) => (rule ? checkedObjectDemand(objs!.demand[k]![t]!, checkedCut(rule, lvl, objs!.category[k]!), objs!.floor[k]!) : objs!.demand[k]![t]!);
				dr = cds * cropAsk;
				dDay = (cds * f) / e;
				if (objs)
					for (let k = 0; k < objs.demand.length; k++) {
						if (riv?.objOnRiver[k]) continue;
						dr += objAsk(k);
						dDay += objs.demand[k]![t]!;
					}
			}
			if (riv) {
				asks.length = 0;
				const objAsk = (k: number) => (rule ? checkedObjectDemand(objs!.demand[k]![t]!, checkedCut(rule, lvl, objs!.category[k]!), objs!.floor[k]!) : objs!.demand[k]![t]!);
				for (let a = 0; a < riv.takes.length; a++) {
					const x = riv.takes[a]!;
					const ask = x.obj < 0 ? cropAsk * riv.cropShare : objAsk(x.obj);
					asks.push(ask);
					const v = riv.got[a]![t]!;
					if (v < -tol(0) || v > Math.min(ask, x.pumpM3Day) + tol(ask)) return `${n.id} day ${t}: river abstraction ${x.key} pumped ${v}, outside [0, MIN(its demand ${ask}, pump ${x.pumpM3Day})]`;
					// Its unmet demand (engine ≥ 1.111.0): take + short = its demand after the restriction, short ≥ 0.
					const sh = riv.short[a]![t]!;
					if (sh < -tol(0) || !near(v + sh, ask, ask)) return `${n.id} day ${t}: river abstraction ${x.key} pumped ${v} and was short ${sh}, which don't add up to its demand ${ask} after the restriction`;
					if (x.obj >= 0 && !near(objs!.supplied[x.obj]![t]!, v, v)) return `${n.id} day ${t}: demand object ${x.key} was supplied ${objs!.supplied[x.obj]![t]}, not the ${v} its river abstraction pumped`;
					gRivT += v;
					fromFlow[a] = v;
					heldAfter[a] = 0;
					if (x.pool) {
						const vp = rivPrev[a]!;
						// Storage only (engine ≥ 1.86.0): the pool loses only what its abstraction draws.
						const vq = riv.pool[a]![t]!;
						const drawn = Math.max(0, vp - vq);
						fromFlow[a] = v - drawn;
						heldAfter[a] = Math.min(vq, vp);
						poolChg += vq - vp;
						rivPrev[a] = vq;
					}
				}
			}
			// Another unit's dam's share of the crops (engine ≥ 1.73.0), within what the unit asked of it.
			const gin = RIN?.[t] ?? 0;
			const rout = ROUT?.[t] ?? 0;
			if (gin < -tol(0) || gin > (shares ? shares.remote * cropAsk : 0) + tol(cropAsk)) return `${n.id} day ${t}: supplied ${gin} from another unit's dam, outside [0, its share of the crop demand ${shares ? shares.remote * cropAsk : 0}]`;
			const gd0 = riv ? gg - gRivT - gin : gg - gin;
			if (objs) {
				const cuts = rule ? { cut: (c: DemandObject['category']) => checkedCut(rule, lvl, c), crop: (cds * f * (1 - checkedCut(rule, lvl, 'crops'))) / e } : null;
				const bad = checkObjectsDay(objs, t, (months[t]! + 2) % 12, df, (cds * f) / e, gd0, `${n.id} day ${t}`, SC ? SC[t]! : df, KF ? KF[t]! : 1, t >= abstractFrom, objFactors, cuts, riv?.objOnRiver ?? null);
				if (bad) return bad;
				let od = 0;
				for (const x of objs.demand) od += x[t]!;
				if (!near(d, f / e + od, Math.max(f, od))) return `${n.id} day ${t}: demand ${d} ≠ crop requirement ${f} ÷ efficiency ${e} + the demand objects' ${od}`;
			} else if (!near(d, f / e, f)) return `${n.id} day ${t}: demand ${d} ≠ crop requirement ${f} ÷ efficiency ${e}`;
			if (!near(k + l, h, 0) || k < 0 || k > h * n.pctUpstreamToDam + tol(h)) return `${n.id} day ${t}: upstream split K ${k} + L ${l} ≠ H ${h}`;
			if (!near(m + nn, i, 0) || m < 0 || m > i * n.pctRunoffToDam + tol(i)) return `${n.id} day ${t}: runoff split M ${m} + N ${nn} ≠ I ${i}`;
			const divCap = divertCapacityToday(divertOf, months[t]!);
			if (o < 0 || o > Math.min(divCap, l + nn) + tol(l + nn)) return `${n.id} day ${t}: diverted ${o} outside [0, MIN(capacity ${divCap}, L + N)]`;
			{
				// River to dam's replay (docs/model.md §2.7c, §2.7h): O₀ = MIN(capacity, L + N), then the senior
				// users' pass and the hands-off flow cut it, so S = MAX(L + N − O₀, MIN(Zs, H + I), MIN(L + N, keep)).
				// They cut K and M only once O is 0 (the pass, and the hands-off flow on a farm with no dam today).
				const ror = sup !== undefined && sup.rule === 3;
				const K0 = ror ? 0 : Math.min(h * n.pctUpstreamToDam, h);
				const M0 = ror ? 0 : Math.min(i * n.pctRunoffToDam, i);
				const hk = ops.handsOff ? handsOffToday(ops.handsOff, months[t]!, Zc[t]!) : 0;
				const zs = ZS?.[t] ?? 0;
				if (k === K0 && m === M0) {
					const o0 = ror ? 0 : Math.min(divCap, l + nn);
					const wantO = Math.max(0, Math.min(o0, l + nn - Math.max(Math.min(zs, h + i), Math.min(l + nn, hk))));
					if (!near(o, wantO, Math.max(l, nn, zs, hk)))
						return `${n.id} day ${t}: diverted ${o} ≠ ${wantO} (MIN(capacity ${divCap}, L + N) less what passes for ${zs > 0 ? `the priority requirement ${zs}${hk > 0 ? ' and ' : ''}` : ''}${hk > 0 ? `the hands-off flow ${hk}` : ''})`;
				} else if (o !== 0) return `${n.id} day ${t}: took less of K or M into the dam (${k} of ${K0}, ${m} of ${M0}) while still diverting ${o}`;
			}
			const area = AREA![t]!, pd = PD![t]!, ev = EV![t]!, sp = SP![t]!;
			const c = curve && cap > 0 && qPrev > 0 ? curveAreaAt(curve, kd === 1 ? qPrev : qPrev / kd) : null;
			const onCurve = c && kd !== 1 ? { area: c.area, slope: c.slope / kd } : c;
			const a = !(cap > 0 && qPrev > 0) ? 0 : onCurve ? onCurve.area : areaFull * Math.pow(Math.min(qPrev / cap, 1), b);
			if (!near(area, a, a)) return `${n.id} day ${t}: dam area ${area} ≠ ${onCurve ? 'the survey curve at' : `A_full ${areaFull} × (`}Q[t−1] ${qPrev}${onCurve ? '' : ` / capacity ${cap})^${b}`}`;
			const pdWant = (damRain(t) * a) / 1000;
			const there = Math.max(qPrev + pdWant + j, 0);
			const evRaw = (evapMmDay[t]! * a) / 1000;
			const limited = onCurve
				? a > 0 && qPrev * onCurve.slope > a
					? Math.min(evRaw, ((1 - seep) * a) / onCurve.slope)
					: evRaw
				: b > 1
					? Math.min(evRaw, ((1 - seep) * qPrev) / b)
					: evRaw;
			const evWant = Math.min(limited, there);
			// A dam with no capacity today (engine ≥ 1.30.0: filled with sediment, or not in service yet) holds
			// nothing to seep: yesterday's water spills.
			const spWant = cap > 0 ? Math.min(seep * qPrev, there - evWant) : 0;
			if (!near(pd, pdWant, qPrev) || !near(ev, evWant, qPrev) || !near(sp, spWant, qPrev))
				return `${n.id} day ${t}: rain on dam ${pd} / evaporation ${ev} / seepage ${sp} ≠ ${pdWant} / ${evWant} / ${spWant}`;
			const s0 = qPrev + pd - ev - sp;
			if (s0 + j < -tol(qPrev)) return `${n.id} day ${t}: the dam losses and transfers take it below empty (${s0 + j})`;
			const xin = XIN?.[t] ?? 0;
			const xused = XUSED?.[t] ?? 0;
			const xdam = XDAM?.[t] ?? 0;
			const xout = XOUT?.[t] ?? 0;
			const xret = XRET?.[t] ?? 0;
			if (XIN) {
				let delivered = 0;
				let toppers = 0;
				for (const r of topUps!) {
					const v = r.volume[t]! * (1 - r.loss);
					delivered += v;
					if (r.topUp) toppers += v;
				}
				if (!near(xin, delivered, delivered)) return `${n.id} day ${t}: off-take water in ${xin} ≠ what its rules took less their losses, ${delivered}`;
				if (!near(xused, Math.min(xin, dr, capRoomOn(RS, t)), Math.max(xin, d))) return `${n.id} day ${t}: off-take water used ${xused} ≠ MIN(what arrived ${xin}, demand ${dr}${RS ? `, the allocation room ${RS[t]}` : ''})`;
				const rest = xin - xused;
				const wantDam = rest > 0 && toppers > 0 ? Math.min(rest, (rest * toppers) / xin) : 0;
				if (!near(xdam, wantDam, xin)) return `${n.id} day ${t}: off-take water into the dam ${xdam} ≠ ${wantDam} (the top-up rules' share of the ${rest} left)`;
			}
			const xpass = xin - xused - xdam;
			// The unit's own sources supply what the off-take water didn't.
			const dl = xused > 0 ? dr - xused : dr;
			const avail0 = s0 + m + o + k + j + xdam;
			const availScale = Math.max(Math.abs(qPrev), pd, ev, sp, m, o, k, Math.abs(j), dead, d, xin);
			// Release (WP-3.5), before irrigation.
			const x = REL?.[t] ?? 0;
			// No dam today (capacity 0: not in service yet, or silted full) is no release (docs/model.md §2.7g).
			const relNow = cap > 0 ? rel : null;
			if (rel && !relNow && x !== 0) return `${n.id} day ${t}: released ${x} on a day the dam has no capacity`;
			if (relNow) {
				const month = months[t]!;
				const passing = l + nn - o;
				const want =
					relNow.rule === 1
						? Math.max(0, Math.min(m + o + k, (relNow.m3DayByMonth ? relNow.m3DayByMonth[month]! : Zc[t]!) - passing, relNow.outletM3Day, Math.max(avail0, 0)))
						: Math.max(0, Math.min(relNow.m3DayByMonth![month]!, relNow.outletM3Day, Math.max(avail0, 0) - dead));
				if (x < 0 || x > relNow.outletM3Day + tol(x)) return `${n.id} day ${t}: release ${x} outside [0, outlet ${relNow.outletM3Day}]`;
				if (!near(x, want, availScale)) return `${n.id} day ${t}: release ${x} ≠ ${want} (${relNow.rule === 1 ? 'pass inflow' : 'fixed'} rule)`;
			}
			const avail = avail0 - x;
			const surface = Math.max(avail - dead, 0);
			const gw = GW?.[t] ?? 0;
			const gd = GD?.[t] ?? 0;
			const dep = DEP?.[t] ?? 0;
			// The river pump (WP-3.8): what it may take today, from the flow below the dam above what must pass it.
			const gRiv = RA?.[t] ?? 0;
			let room = 0;
			let keep = 0;
			if (sup) {
				if (sup.rule === 3 && (k !== 0 || m !== 0 || o !== 0)) return `${n.id} day ${t}: run of river has no dam, but K ${k}, M ${m}, O ${o} went into it`;
				onRiver = sup.rule !== 2 || (onRiver ? qLevel < sup.stopM3 : qLevel < sup.triggerM3);
				const month = months[t]!;
				keep = Math.max(ZS?.[t] ?? 0, passInflowTarget(relNow, month, Zc[t]!), ops.handsOff ? handsOffToday(ops.handsOff, month, Zc[t]!) : 0);
				if (onRiver) room = Math.max(0, Math.min(sup.pumpM3Day, ss - keep));
				if (gRiv < 0 || gRiv > sup.pumpM3Day + tol(gRiv)) return `${n.id} day ${t}: pumped ${gRiv} from the river, outside [0, pump capacity ${sup.pumpM3Day}]`;
				if (gRiv > Math.max(0, ss - keep) + tol(Math.max(ss, keep))) return `${n.id} day ${t}: pumped ${gRiv} from the river, more than the ${ss} below the dam less the ${keep} that must pass`;
			}
			// Boreholes: primary pump first, dam-target ones into the dam, supplemental (and emergency, while the dam is below its trigger) top up what the dam leaves.
			// The surface's room under an allocation cap, after the off-take water used (Infinity without one).
			const sLeft = capRoomOn(RS, t) - xused - gin;
			const rp = replay(t, dl, qLevel, avail, dead, cap, room, sup?.rule ?? 1, sLeft, capRoomOn(RG, t), dDay);
			let wantGs: number;
			let wantGr = 0;
			const dsl = Math.min(dl, sLeft);
			if (bore) {
				wantGs = rp.surface;
				wantGr = rp.river;
			} else if (sup && sup.rule === 3) {
				wantGs = Math.min(surface, dsl);
				wantGr = Math.max(0, Math.min(room, dsl - wantGs));
			} else {
				wantGr = Math.max(0, Math.min(room, dsl));
				wantGs = Math.min(surface, dsl - wantGr);
			}
			if (!near(gRiv, wantGr, Math.max(ss, d, keep))) return `${n.id} day ${t}: pumped ${gRiv} from the river ≠ ${wantGr} (supply rule ${sup?.rule}, ${onRiver ? 'on the river' : 'on the dam'})`;
			if (!near(gw, rp.direct, Math.max(availScale, d))) return `${n.id} day ${t}: groundwater ${gw} ≠ ${rp.direct} (borehole supply order and caps)`;
			if (!near(gd, rp.dam, Math.max(availScale, d, cap))) return `${n.id} day ${t}: groundwater into the dam ${gd} ≠ ${rp.dam}`;
			if (gd > 0 && avail + gd > cap + tol(Math.max(cap, availScale))) return `${n.id} day ${t}: pumped ${gd} into a dam with no room for it`;
			if (!near(gd0 - xused - gw - gRiv, wantGs, Math.max(availScale, gd, gRiv)))
				return `${n.id} day ${t}: supplied ${gd0}${riv ? ' on the dam side' : ''} ≠ MIN(MAX(Q[t−1] + rain on dam − evaporation − seepage + M + O + K + J${gd ? ' + groundwater into the dam' : ''} − dead storage ${dead}, 0), D ${dr}${DR ? ' after the drought restriction' : ''})${bore ? ` + groundwater ${gw}` : ''}${sup ? ` + from the river ${gRiv}` : ''}`;
			if (!near(p, avail + gd - (gd0 - xused - gw - gRiv) - rout, Math.max(availScale, gg, gd, rout)))
				return `${n.id} day ${t}: interim storage ${p} ≠ Q[t−1] + rain on dam − evaporation − seepage + M + O + K + J + groundwater into the dam − what the dam gave${ROUT ? ' − what it gave other units’ crops' : ''}`;
			// What this dam gave other units' crops (engine ≥ 1.73.0) came from its storage above dead storage after its own unit.
			if (rout < -tol(0) || (rout > 0 && p < dead - tol(Math.max(cap, rout)))) return `${n.id} day ${t}: gave ${rout} to other units' crops, taking the dam below its dead storage ${dead} (interim ${p})`;
			if (!near(q, Math.min(p, cap), cap) || !near(r, Math.max(p - cap, 0), cap)) return `${n.id} day ${t}: storage ${q} / spill ${r} don't split interim storage ${p} at capacity ${cap}`;
			if (!near(ss, l + nn - o, Math.max(l, nn, o))) return `${n.id} day ${t}: below-dam flow S ${ss} ≠ L + N − O`;
			if (ZS) {
				// Priority users below (WP-1.33): the farm passes MIN(Zs, H + I) below the dam, and keeps nothing back without them.
				let zIn = 0;
				for (let k = 0; k < upZS.length; k++) zIn += arrivingSenior(upZS[k]![t]!, upLost[k], t);
				const zs = ZS[t]!;
				const pass = PASSED![t]!;
				if (zs < zIn - tol(zIn)) return `${n.id} day ${t}: priority requirement ${zs} below the ${zIn} arriving from upstream`;
				if (ss < Math.min(zs, h + i) - tol(Math.max(h + i, zs))) return `${n.id} day ${t}: below-dam flow S ${ss} does not pass the priority requirement MIN(${zs}, H + I)`;
				if (pass < -tol(0) || (zs === 0 && pass !== 0)) return `${n.id} day ${t}: kept back ${pass} for a priority requirement of ${zs}`;
			}
			if (!near(tt, unitReturn(gg, returnPerSupplied, objs, t), gg))
				return objs ? `${n.id} day ${t}: return flow ${tt} ≠ β·(1 − e) × the crops' part of G + Σ each demand object's return share × its part` : `${n.id} day ${t}: return flow ${tt} ≠ β·(1 − e)·G = G × ${returnPerSupplied}`;
			const spl = SPL?.[t] ?? 0;
			if (!near(spl, sp * (1 - seepRet), sp)) return `${n.id} day ${t}: seepage lost ${spl} ≠ seepage ${sp} × (1 − return ${seepRet})`;
			// What the river abstractions took out of the flow passing the dam (engine ≥ 1.65.0): their takes, less what
			// their pools gave, plus what refilled them, = Σ take + Σ (ΔV + pool evaporation). At most that flow above what
			// the unit must leave in the river; while flow is left over (no cap) every take got MIN(its ask, its pump) and
			// every pool is full.
			let flowTaken = 0;
			if (riv) {
				flowTaken = gRivT + poolChg;
				const month = months[t]!;
				const keepR = Math.max(ZS?.[t] ?? 0, passInflowTarget(relNow, month, Zc[t]!), ops.handsOff ? handsOffToday(ops.handsOff, month, Zc[t]!) : 0);
				const past = r + (ss - gRiv) + (sp - spl) + x + xpass;
				const free = Math.max(0, past - keepR);
				const sc = Math.max(past, keepR, gRivT);
				if (flowTaken > free + tol(sc)) return `${n.id} day ${t}: the river abstractions took ${flowTaken} from the flow passing the dam, more than the ${free} above the ${keepR} it must leave`;
				// Each pump's limit (engine ≥ 1.66.0): within the take's shortfall, only once its pump is spent, and, with
				// no cap, at least the flow left over (the flow its level left can't be less than what was left at the end).
				for (let a = 0; a < riv.takes.length; a++) {
					const PLa = riv.pumpLimited[a];
					if (!PLa) continue;
					const k = riv.takes[a]!;
					const pl = PLa[t]!;
					const got = riv.got[a]![t]!;
					const short = Math.max(0, asks[a]! - got);
					if (pl < -tol(0) || pl > short + tol(asks[a]!)) return `${n.id} day ${t}: river abstraction ${k.key} pump-limited ${pl}, outside [0, its shortfall ${short}]`;
					const spent = got >= k.pumpM3Day - tol(Math.max(k.pumpM3Day, asks[a]!));
					if (pl > tol(asks[a]!) && !spent) return `${n.id} day ${t}: river abstraction ${k.key} pump-limited ${pl} with its pump not spent (${got} of ${k.pumpM3Day})`;
					if (!RS && spent && pl < Math.min(short, free - flowTaken) - tol(sc)) return `${n.id} day ${t}: river abstraction ${k.key} pump-limited ${pl}, less than its shortfall ${short} while ${free - flowTaken} of the flow was left`;
					// No more than was there for it after its level: the flow it may take less what it took from it (the
					// abstractions at its level and above took at least that), plus its own pool after its draw.
					const there = Math.max(0, free - fromFlow[a]!) + heldAfter[a]!;
					if (pl > there + tol(sc)) return `${n.id} day ${t}: river abstraction ${k.key} pump-limited ${pl}, more than the ${there} left for it after its level (flow and its pool)`;
				}
				if (!RS && free - flowTaken > tol(sc)) {
					for (let a = 0; a < riv.takes.length; a++) {
						const k = riv.takes[a]!;
						if (riv.got[a]![t]! < Math.min(asks[a]!, k.pumpM3Day) - tol(sc)) return `${n.id} day ${t}: river abstraction ${k.key} pumped ${riv.got[a]![t]} of ${Math.min(asks[a]!, k.pumpM3Day)} while ${free - flowTaken} of the flow it may take was left`;
						if (k.pool && riv.pool[a]![t]! < k.pool.capM3 - tol(k.pool.capM3)) return `${n.id} day ${t}: pool of river abstraction ${k.key} ends at ${riv.pool[a]![t]} of ${k.pool.capM3} while ${free - flowTaken} of the flow was left to refill it`;
					}
				}
			}
			if (!near(u, r + (ss - gRiv) + tt + (sp - spl) + x + xpass - dep - xout + xret - flowTaken, Math.max(r, ss, tt, sp, x, xin, xout, xret)))
				return `${n.id} day ${t}: outflow ${u} ≠ R + S${sup ? ' − from the river' : ''} + T + returned seepage${rel ? ' + release' : ''}${XIN ? ' + off-take water passed on' : ''}${bore ? ' − stream depletion' : ''}${XOUT ? ' − taken by river off-takes' : ''}${XRET ? ' + off-take losses seeping back' : ''}`;
			const vv = h + i + j + pd + gw + gd + xin + xret + gin - xout - rout - (gg - tt) - ev - (q - qPrev) - u - dep - spl - poolChg;
			const scale = Math.max(Math.abs(h), Math.abs(i), Math.abs(j), Math.abs(gg), Math.abs(q), Math.abs(qPrev), Math.abs(u), pd, ev, gw, gd, xin, xout, xret, gin, rout);
			if (Math.abs(v - vv) > tol(scale) || Math.abs(v) > tol(scale)) return `${n.id} day ${t}: balance check V ${v} (recomputed ${vv}) is not float noise`;
			qPrev = q;
		}
	}
	return null;
}

/**
 * The river off-takes into unit `nodeId` (engine ≥ 1.14.0) that the run
 * moves water with: each one's stored daily volume (what it took, before
 * losses), its loss share and whether it tops up the dam. An error when a
 * rule that can move water has no stored volume.
 */
function offtakeInto(input: ModelInput, nodeId: string, get: SeriesMap): { volume: number[]; loss: number; topUp: boolean }[] | string {
	const out: { volume: number[]; loss: number; topUp: boolean }[] = [];
	const warnings: string[] = [];
	for (const tr of expandTransferSplits(input.model.transfers)) {
		if (!tr.enabled || !isRiverOfftake(tr) || tr.toNodeId !== nodeId || !canMove(tr)) continue;
		const v = get.get(`${tr.fromNodeId}|${transferRuleKey(tr.id)}`);
		if (!v) continue;
		const o = offtakeOf(tr, 0, 0, '', '', warnings);
		out.push({ volume: v, loss: o.loss, topUp: o.topUpDam });
	}
	return out;
}

/**
 * A unit's demand objects on day t (engine ≥ 1.7.0, docs/model.md §2.7f):
 * each one's demand is its month's value × the day's demand factor `df`
 * (the scenario's restriction `sc` × a full allocation's factor `alloc`, 0
 * before the unit abstracts), where a restriction (sc < 1) never takes an
 * object with a basic-needs floor below MIN(floor, its unrestricted demand),
 * nor does a full allocation's factor on a restricted day (engine ≥ 1.44.0);
 * each gets between 0 and its demand, together no more than G; supply
 * levels (the priority classes, then ranks within a class, engine ≥ 1.64.0)
 * are served in order (a later level, or the crops after an earlier one,
 * gets water only once every earlier one is met), and within a level every
 * member (the crops, demand `crop`, at the 'shared' level) gets the same
 * share of its demand.
 */
function checkObjectsDay(
	objs: ObjectColumns,
	t: number,
	wy: number,
	unitDf: number,
	crop: number,
	G: number,
	where: string,
	unitSc = unitDf,
	alloc = 1,
	abstracts = true,
	factors: { df: Float64Array; sc: Float64Array }[] | null = null,
	/** The drought restriction's cut today (engine ≥ 1.54.0): each object shares by its cut demand, the crops by theirs. */
	restriction: { cut: (c: DemandObject['category']) => number; crop: number } | null = null,
	/** Objects on a river abstraction (engine ≥ 1.65.0): their demand is checked, but they take no part in the dam side's split of G. */
	skip: Uint8Array | null = null
): string | null {
	const n = objs.demand.length;
	let got = 0;
	if (restriction) crop = restriction.crop;
	let scale = Math.max(G, crop);
	for (let k = 0; k < n; k++) scale = Math.max(scale, objs.demand[k]![t]!);
	const eps = tol(scale);
	const L = objs.levels;
	const cl = objs.cropLevel;
	const share = new Array<number>(L).fill(NaN);
	const want = new Array<number>(L).fill(0);
	const gotBy = new Array<number>(L).fill(0);
	want[cl] = crop;
	for (let k = 0; k < n; k++) {
		// What it asks its unit for: its demand, cut by the drought restriction when the rule is on (engine ≥ 1.54.0).
		const d = restriction ? checkedObjectDemand(objs.demand[k]![t]!, restriction.cut(objs.category[k]!), objs.floor[k]!) : objs.demand[k]![t]!;
		const g = objs.supplied[k]![t]!;
		const sf = objs.schedule[k] ? objs.schedule[k]![t]! : 1;
		const fl = objs.floor[k];
		// Its own factor (engine ≥ 1.45.0): the unit's × its category's.
		const df = factors ? factors[k]!.df[t]! : unitDf;
		const sc = factors ? factors[k]!.sc[t]! : unitSc;
		const floored = fl !== null && abstracts && sc < 1;
		// Restricted: MAX(demand × sc, MIN(floor, demand)), where a full allocation's factor scales the demand first
		// (engine ≥ 1.70.0): the factor cuts the registered use and the floor is MIN(floor, KF × demand).
		const raw = objs.monthly[k]![wy]! * sf * alloc;
		const expect = floored ? Math.max(raw * sc, dayFloor(fl!, raw)) : objs.monthly[k]![wy]! * df * sf;
		if (Math.abs(objs.demand[k]![t]! - expect) > tol(expect))
			return `${where}: demand object ${k}'s demand ${objs.demand[k]![t]} ≠ its month's ${objs.monthly[k]![wy]} × demand factor ${df}${objs.schedule[k] ? ` × schedule factor ${sf}` : ''}${floored ? `, held at its basic-needs floor ${fl}` : ''}`;
		if (g < -eps || g > d + eps) return `${where}: demand object ${k} got ${g}, outside [0, its demand ${d}${restriction ? ' after the drought restriction' : ''}]`;
		if (skip?.[k]) continue;
		got += g;
		want[objs.tier[k]!]! += d;
		gotBy[objs.tier[k]!]! += g;
		if (d > eps) {
			const s = g / d;
			const c = share[objs.tier[k]!]!;
			if (c === c && Math.abs(c - s) > 1e-9) return `${where}: demand objects of one priority and rank got different shares of their demand (${c} vs ${s})`;
			share[objs.tier[k]!] = s;
		}
	}
	if (got > G + eps) return `${where}: the demand objects got ${got}, more than the ${G} the unit was supplied`;
	// The crops' part is what the objects didn't get; at their level it takes the level's share.
	const cropGot = G - got;
	gotBy[cl]! += cropGot;
	if (crop > eps && share[cl] === share[cl] && Math.abs(cropGot / crop - share[cl]!) > 1e-9 * Math.max(1, scale / crop)) return `${where}: the crops got ${cropGot} of ${crop}, not the share ${share[cl]} the demand objects they share with got`;
	for (let c = 1; c < L; c++) {
		if (!(gotBy[c]! > eps)) continue;
		for (let e = 0; e < c; e++) if (gotBy[e]! < want[e]! - eps) return `${where}: a later supply level got water while level ${e} was short (${gotBy[e]} of ${want[e]})`;
	}
	return null;
}

/**
 * Boreholes and stream depletion (WP-1.34, WP-3.9, docs/model.md §2.7d), on
 * every farm and other user with boreholes:
 * - 0 ≤ groundwater to the crop ≤ supplied, 0 ≤ into the dam, and together
 *   ≤ Σ the pumping units' capacities;
 * - the lag store S[t] = S[t−1] + infeed − due, due = α × (S[t−1] + infeed),
 *   S ≥ 0, starting empty, with the day's infeed between the smallest and the
 *   largest depletion factor × what was pumped;
 * - the deficit carries over (engine ≥ 1.10.0): taken + deficit[t] =
 *   deficit[t−1] + due, both ≥ 0, starting at 0, and a deficit only when
 *   nothing flows out, so the river never goes negative and is repaid first;
 * - volume is conserved: Σ taken + the deficit at the end = Σ due (depletion
 *   generated), Σ infeed = Σ due + S at the end, and Σ infeed = Σ over the
 *   boreholes of d × their volume
 *   (RunSummary.groundwaterAnnualUse);
 * - groundwaterAnnualUse has one row per water year of the run, its volumes
 *   add up to the daily columns and over its boreholes, and no borehole
 *   pumps more than its annual cap in a water year.
 * A node without boreholes has none of these columns or rows.
 */
export function checkGroundwater(input: ModelInput, out: ModelOutput): string | null {
	const get = seriesMap(out);
	const bores = boreholesByNode(input.model, []);
	const annual = out.summary.groundwaterAnnualUse ?? [];
	const day0 = toEpochDay(out.startDate);
	for (const n of input.model.nodes) {
		const b = boreholeOf(n, bores.get(n.id) ?? [], []).borehole;
		const g = (k: string) => get.get(`${n.id}|${k}`);
		const rows = annual.filter((r) => r.nodeId === n.id);
		if (!b) {
			if (g('groundwater_used') || g('groundwater_to_dam')) return `${n.id}: groundwater series without boreholes`;
			if (rows.length) return `${n.id}: groundwater annual use without boreholes`;
			continue;
		}
		const [GW, DEP, UN, ST, G, U] = ['groundwater_used', 'baseflow_depletion', 'depletion_deficit', 'depletion_store', 'supplied', 'outflow'].map(g);
		if (!GW || !DEP || !UN || !ST || !G || !U) return `${n.id}: groundwater series missing`;
		const GD = g('groundwater_to_dam');
		const capSum = b.units.reduce((s, u) => s + u.capacityM3Day, 0);
		const dMin = Math.min(...b.units.map((u) => u.depletionFrac));
		const dMax = Math.max(...b.units.map((u) => u.depletionFrac));
		let prev = 0;
		let owedBefore = 0;
		let infeed = 0;
		let generated = 0;
		let taken = 0;
		let row = -1;
		let wy = NaN;
		const sums = rows.map(() => ({ days: 0, all: 0, dam: 0, dep: 0 }));
		for (let t = 0; t < out.days; t++) {
			const where = `${n.id} day ${t}`;
			const gw = GW[t]!;
			const gd = GD?.[t] ?? 0;
			if (gw < 0 || gw > G[t]! + tol(G[t]!) || gd < 0 || gw + gd > capSum + tol(capSum)) return `${where}: groundwater ${gw} outside [0, MIN(Σ capacity ${capSum}, supplied ${G[t]})]${gd ? ` (with ${gd} into the dam)` : ''}`;
			const scale = Math.max(prev, U[t]! + DEP[t]!, gw + gd);
			// One depletion factor: the infeed is d × pumped. Several: it lies between the smallest and largest share of it.
			// Worked back from the store and the deficit, the infeed carries their float noise too: a deficit of
			// 6.2e9 m³ (ulp 9.5e-7) left 1.2e-6 m³ on a day nothing was pumped (fuzz seed 10306).
			const inf = dMin === dMax ? dMin * (gw + gd) : ST[t]! + DEP[t]! + UN[t]! - owedBefore - prev;
			const infScale = dMin === dMax ? scale : Math.max(scale, ST[t]!, UN[t]!, owedBefore);
			if (inf < dMin * (gw + gd) - tol(infScale) || inf > dMax * (gw + gd) + tol(infScale)) return `${where}: depletion infeed ${inf} outside [${dMin}, ${dMax}] × pumped ${gw + gd}`;
			const inStore = prev + inf;
			const due = b.depletionAlpha * inStore;
			const owed = owedBefore + due;
			if (DEP[t]! < 0 || UN[t]! < -tol(0) || Math.abs(DEP[t]! + UN[t]! - owed) > tol(Math.max(scale, inStore, owed)))
				return `${where}: depletion ${DEP[t]} + deficit ${UN[t]} ≠ yesterday's deficit ${owedBefore} + due ${due}`;
			if (Math.abs(ST[t]! - (inStore - due)) > tol(Math.max(scale, inStore)) || ST[t]! < -tol(scale)) return `${where}: depletion store ${ST[t]} ≠ ${inStore - due}`;
			if (U[t]! < -tol(scale)) return `${where}: stream depletion took the river below 0 (outflow ${U[t]})`;
			if (UN[t]! > tol(Math.max(scale, owed)) && U[t]! > tol(Math.max(scale, owed))) return `${where}: depletion deficit ${UN[t]} left owed while ${U[t]} still flowed`;
			infeed += inf;
			generated += due;
			taken += DEP[t]!;
			prev = ST[t]!;
			owedBefore = UN[t]!;
			const y = waterYearOfDay(day0 + t);
			if (y !== wy) {
				wy = y;
				row++;
				if (rows[row]?.waterYear !== y) return `${n.id}: groundwater annual use has no row for water year ${y}`;
			}
			const s = sums[row]!;
			s.days++;
			s.all += gw + gd;
			s.dam += gd;
			s.dep += DEP[t]!;
		}
		if (rows.length !== row + 1) return `${n.id}: groundwater annual use has ${rows.length} rows for ${row + 1} water years`;
		if (Math.abs(infeed - generated - prev) > 1e-9 * Math.max(1, infeed)) return `${n.id}: the depletion lag does not conserve volume: Σ infeed ${infeed} ≠ Σ due ${generated} + still to come ${prev}`;
		if (Math.abs(generated - taken - owedBefore) > 1e-9 * Math.max(1, generated)) return `${n.id}: the depletion deficit does not conserve volume: Σ due ${generated} ≠ Σ taken ${taken} + owed at the end ${owedBefore}`;
		let byBorehole = 0;
		for (const [k, r] of rows.entries()) {
			const s = sums[k]!;
			const where = `${n.id} water year ${r.label}`;
			if (r.days !== s.days || Math.abs(r.abstractionM3 - s.all) > tol(s.all) || Math.abs(r.toDamM3 - s.dam) > tol(s.all) || Math.abs(r.streamDepletionM3 - s.dep) > tol(s.dep))
				return `${where}: annual use ${r.abstractionM3} / into the dam ${r.toDamM3} / depletion ${r.streamDepletionM3} over ${r.days} days ≠ the daily columns ${s.all} / ${s.dam} / ${s.dep} over ${s.days}`;
			if (r.boreholes.length !== b.units.length) return `${where}: ${r.boreholes.length} boreholes ≠ ${b.units.length}`;
			let sum = 0;
			for (const [j, u] of r.boreholes.entries()) {
				const unit = b.units[j]!;
				if (u.abstractionM3 < 0 || u.abstractionM3 > unit.capacityM3Day * r.days + tol(unit.capacityM3Day * r.days)) return `${where}: borehole ${u.name} pumped ${u.abstractionM3}, more than its capacity allows`;
				if (u.annualCapM3 !== null && u.abstractionM3 > u.annualCapM3 + tol(u.annualCapM3)) return `${where}: borehole ${u.name} pumped ${u.abstractionM3} over its annual cap ${u.annualCapM3}`;
				sum += u.abstractionM3;
				byBorehole += unit.depletionFrac * u.abstractionM3;
			}
			if (Math.abs(sum - r.abstractionM3) > tol(r.abstractionM3)) return `${where}: the boreholes' ${sum} ≠ the unit's ${r.abstractionM3}`;
		}
		if (Math.abs(byBorehole - infeed) > 1e-9 * Math.max(1, infeed)) return `${n.id}: Σ d × each borehole's volume ${byBorehole} ≠ the depletion infeed ${infeed}`;
	}
	for (const r of annual) if (!input.model.nodes.some((n) => n.id === r.nodeId)) return `groundwater annual use for unknown hydrological unit ${r.nodeId}`;
	return null;
}

/**
 * Land-cover streamflow reductions (WP-1.35, docs/model.md §2.5a), from the
 * run's own natural flow and the model's patches:
 * - a farm with land cover: runoff I + reduction = natural flow × its share,
 *   0 ≤ reduction ≤ that natural runoff, and the reduction is
 *   lowFlow × MIN(I0, q) + mar × MAX(I0 − q, 0) with q = share × the natural
 *   flow exceeded 75 % of the days; the share is the one the run applied
 *   (FarmSummary.flowShare: its natural MAR share from engine 1.105.0, which
 *   checkEwrSplit redoes);
 * - the catchment `landcover_reduction` is the sum over the farms, and the
 *   summary's mean and class split add up to it;
 * - without land cover there is no reduction series or summary.
 */
export function checkLandCover(input: ModelInput, out: ModelOutput): string | null {
	const get = seriesMap(out);
	const cover = resolveLandCover(input.model, []);
	const total = get.get('null|landcover_reduction');
	const any = cover.some(Boolean);
	if (!any) return total || out.summary.landCover ? 'land-cover reduction reported without land cover' : null;
	if (!total || !out.summary.landCover) return 'land-cover reduction series or summary missing';
	const natural = get.get('null|natural_flow')!;
	const applied = new Map(out.summary.farms.map((f) => [f.nodeId, f.flowShare ?? 0]));
	const share = input.model.nodes.map((n) => (n.kind === 'farm' ? (applied.get(n.id) ?? 0) : 0));
	const q0 = lowFlowThreshold(natural.slice(0, out.summary.historyDays ?? natural.length));
	if (Math.abs(out.summary.landCover.lowFlowThresholdM3Day - q0) > tol(q0)) return `land-cover low-flow threshold ${out.summary.landCover.lowFlowThresholdM3Day} ≠ ${q0}`;
	const sum = new Float64Array(out.days);
	for (const [i, n] of input.model.nodes.entries()) {
		const u = cover[i];
		const red = get.get(`${n.id}|landcover_reduction`);
		if (!u) {
			if (red) return `${n.id}: land-cover reduction without land cover`;
			continue;
		}
		if (!red) return `${n.id}: land-cover reduction series missing`;
		const I = get.get(`${n.id}|runoff`)!;
		// Under per-unit rain (engine ≥ 1.78.0, §2.4h) the unit's natural runoff is its own GR4J run's (0 for a farm with no area).
		const own = out.summary.unitRain ? (get.get(`${n.id}|${UNIT_RAIN_SERIES.runoff.key}`) ?? new Array<number>(out.days).fill(0)) : null;
		for (let t = 0; t < out.days; t++) {
			const where = `${n.id} day ${t}`;
			const i0 = own ? own[t]! : natural[t]! * share[i]!;
			if (Math.abs(I[t]! + red[t]! - i0) > tol(i0)) return `${where}: runoff ${I[t]} + land-cover reduction ${red[t]} ≠ ${own ? 'the unit’s own runoff' : 'natural × share'} ${i0}`;
			const want = landCoverReduction(i0, q0 * share[i]!, u);
			if (red[t]! < 0 || red[t]! > i0 + tol(i0) || Math.abs(red[t]! - want) > tol(i0)) return `${where}: land-cover reduction ${red[t]} ≠ ${want}`;
			sum[t]! += red[t]!;
		}
	}
	let tot = 0;
	for (let t = 0; t < out.days; t++) {
		if (Math.abs(total[t]! - sum[t]!) > tol(sum[t]!)) return `day ${t}: catchment land-cover reduction ${total[t]} ≠ Σ farms ${sum[t]}`;
		tot += total[t]!;
	}
	const lc = out.summary.landCover;
	const mean = out.days ? tot / out.days : 0;
	const byClass = lc.byClass.reduce((a, c) => a + c.reductionM3Day, 0);
	if (Math.abs(lc.reductionM3Day - mean) > 1e-9 * Math.max(1, mean) || Math.abs(byClass - mean) > 1e-9 * Math.max(1, mean)) return `land-cover summary ${lc.reductionM3Day} (classes ${byClass}) ≠ the series mean ${mean}`;
	return null;
}

/**
 * Each unit's one share (engine ≥ 1.94.0 for the EWR; from 1.105.0 the natural
 * MAR share under both methods, ../network/ewrSplit.ts, docs/model.md §2.5b,
 * and from issue #616 the flow's under Fragmentation too, §2.5), from the
 * run's own series and inputs:
 * - every farm's flow share and EWR share are the same (FarmSummary.flowShare
 *   = ewrShare);
 * - every farm's EWR share series Y is the outlet EWR × that share, every
 *   day, so Σ Y over the farms is the outlet EWR × Σ shares;
 * - under Fragmentation (no runoff from each unit's own rain) every farm's
 *   runoff + its land-cover reduction is the natural flow × its share, every
 *   day, so with the shares adding up to 1 the units make the natural flow;
 * - with no land unit every share is 0; otherwise the shares add up to 1 and
 *   a farm with no area has 0; the area split (no runoff, no units' runoff
 *   supplied, or a resumed run that pinned none) is each land unit's area ÷ Σ;
 * - the natural MAR from Per unit's own runoff (unless pinned) is each unit's
 *   runoff_natural over the complete water years of the historical days
 *   (else all of them) ÷ the units' total, recomputed here;
 * - Fragmentation's share runs aren't in the output, but the units they put
 *   on the catchment rain (rule 4) all ran on the same rain in mm, so their
 *   shares stand in the ratio of their areas.
 * A run before 1.94.0 records no split, and one from 1.94.0 – 1.104.x a
 * retired choice (`method`): both are skipped.
 */
export function checkEwrSplit(input: ModelInput, out: ModelOutput): string | null {
	const split = out.summary.ewrSplit;
	if (!split || split.method !== undefined) return null;
	if (split.applied === 'flowShare') return 'a run from engine 1.105.0 split by the flow share, which it no longer has';
	const get = seriesMap(out);
	const ewr = get.get('null|ewr');
	if (!ewr) return 'the outlet EWR series is missing';
	const natural = get.get('null|natural_flow');
	for (const f of out.summary.farms) {
		const k = f.ewrShare;
		if (k === undefined || !(k >= 0 && k <= 1 + 1e-12)) return `${f.nodeId}: EWR share ${String(k)} is not a share from 0 to 1`;
		if (f.flowShare !== k) return `${f.nodeId}: flow share ${String(f.flowShare)} ≠ its EWR share ${k}: a unit has one share`;
		const y = get.get(`${f.nodeId}|ewr`);
		if (!y) return `${f.nodeId}: its EWR share series is missing`;
		for (let t = 0; t < out.days; t++) if (y[t] !== ewr[t]! * k) return `${f.nodeId} day ${t}: EWR share ${y[t]} ≠ the EWR ${ewr[t]} × ${k}`;
		if (!out.summary.unitRain && natural) {
			const I = get.get(`${f.nodeId}|runoff`);
			const red = get.get(`${f.nodeId}|landcover_reduction`);
			if (I)
				for (let t = 0; t < out.days; t++) {
					const i0 = natural[t]! * k;
					const v = I[t]! + (red ? red[t]! : 0);
					if (Math.abs(v - i0) > tol(i0)) return `${f.nodeId} day ${t}: runoff ${v} (before land cover) ≠ the natural flow × its share ${i0}`;
				}
		}
	}
	const area = new Map(input.model.nodes.filter((n) => n.kind === 'farm').map((n) => [n.id, n.areaKm2 > 0 && Number.isFinite(n.areaKm2) ? n.areaKm2 : 0]));
	const land = [...area.values()].filter((a) => a > 0).length;
	if (split.why === 'noLandUnit') {
		if (land > 0) return 'the run found no land unit, but the model has one';
		for (const f of out.summary.farms) if (f.ewrShare !== 0) return `${f.nodeId}: a share of ${f.ewrShare} with no land unit`;
		return null;
	}
	// Only natural flow supplied from outside (runModelWith) has no runoff model's balance: a GR4J run never takes it.
	if (split.why === 'noUnitRunoff' && (out.summary.unitRain || out.summary.runoff)) return 'the shares fell back to the area without the units’ runoff, but the run had it';
	if (split.why !== undefined && split.why !== 'noRunoff' && split.why !== 'noUnitRunoff' && split.why !== 'resumed') return `the shares fell back (${String(split.why)}) where they shouldn't`;
	if (!split.period) return 'an EWR split by natural MAR or area without its period';
	let sum = 0;
	for (const f of out.summary.farms) {
		sum += f.ewrShare!;
		if (!(area.get(f.nodeId)! > 0) && f.ewrShare !== 0) return `${f.nodeId}: has no area but an EWR share of ${f.ewrShare}`;
	}
	if (Math.abs(sum - 1) > 1e-12) return `the EWR shares add up to ${sum}, not 1`;
	if (split.applied === 'area') {
		let total = 0;
		for (const a of area.values()) total += a;
		for (const f of out.summary.farms) if (Math.abs(f.ewrShare! - area.get(f.nodeId)! / total) > 1e-12) return `${f.nodeId}: area EWR share ${f.ewrShare} ≠ its area's share`;
		return null;
	}
	if (split.pinned) return null;
	// Fragmentation's share runs (engines 1.105.0 – 1.108.x) are retired: every run splits by its units' own runoff (issue #658).
	if (split.runoffFrom === 'shareRuns') return 'an EWR split from Fragmentation’s share runs, which this engine no longer makes (Per unit is the only method)';
	if (!out.summary.unitRain) return 'an EWR split by natural MAR from each unit’s own runoff without runoff from each unit’s own rain';
	const d0 = toEpochDay(out.startDate);
	const days = ewrSplitDays(d0, out.summary.historyDays ?? out.days);
	if (fromEpochDay(d0 + days.from) !== split.period.start || fromEpochDay(d0 + days.to - 1) !== split.period.end || days.waterYears !== split.period.waterYears)
		return `the natural MAR period ${split.period.start} – ${split.period.end} isn't the run's complete water years (or the whole run)`;
	const shares = naturalMarShares(
		out.summary.farms.map((f) => ({ nodeId: f.nodeId, runoffM3Day: get.get(`${f.nodeId}|${UNIT_RAIN_SERIES.runoff.key}`) ?? [] })),
		days.from,
		days.to
	);
	if (!shares) return 'an EWR split by natural MAR with no unit runoff over its period';
	for (const f of out.summary.farms) {
		const s = shares.get(f.nodeId) ?? 0;
		if (Math.abs(s - f.ewrShare!) > 1e-12) return `${f.nodeId}: natural MAR EWR share ${f.ewrShare} ≠ its runoff's share ${s}`;
	}
	return null;
}

/**
 * Each farm's soil-water store (N3, engine ≥ 0.14.0, ../demand.ts
 * farmDailyDemand), redone from the run's own rain (rain_final, zeroed at or
 * below the threshold) and settings, every day:
 * - 0 ≤ store ≤ its size (effectiveRainStoreMm);
 * - effective rain used = MIN(store[t−1] + Pe, MAX(0, gross)) ≥ 0, so it
 *   never takes more than the store held plus the day's effective rain Pe;
 * - store = MIN(size, store[t−1] + Pe − used): nothing appears from nowhere;
 * - over the run, Σ used ≤ Σ Pe: the store hands out no more rain than fell.
 * A run from before engine 0.14.0 has no soil_water column: nothing to check.
 */
export function checkSoilWater(input: ModelInput, out: ModelOutput): string | null {
	const get = seriesMap(out);
	const d = defaultProjectSettings();
	const s = input.settings ?? {};
	const one = typeof s.effectiveRainFraction === 'number' ? s.effectiveRainFraction : d.effectiveRainFraction;
	// Monthly fractions (engine ≥ 0.43.0, issue #54): used only when all twelve are in [0, 1], as runModel does.
	const fm = s.effectiveRainFractionMonthly;
	const monthlyFraction = Array.isArray(fm) && fm.length === 12 && fm.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1) ? fm : null;
	const day0 = toEpochDay(out.startDate);
	const fraction = (t: number) => (monthlyFraction ? monthlyFraction[(monthOfEpochDay(day0 + t) + 2) % 12]! : one);
	const size = s.effectiveRainStoreMm;
	// runModel falls back to the default for a size that isn't one (and warns).
	const sizeMm = typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : d.effectiveRainStoreMm;
	const thr = (s.calibration as { rainThresholdMm?: number } | undefined)?.rainThresholdMm ?? d.calibration.rainThresholdMm;
	const rainFinal = get.get('null|rain_final');
	const rain = Array.from({ length: out.days }, (_, t) => {
		const v = rainFinal?.[t];
		return typeof v === 'number' && Number.isFinite(v) && v > thr ? v : 0;
	});
	const cropIds = new Set(input.model.crops.map((c) => c.id));
	for (const n of input.model.nodes) {
		if (n.kind !== 'farm') continue;
		const W = get.get(`${n.id}|soil_water`);
		if (!W) continue;
		const used = get.get(`${n.id}|effective_rain`);
		const gross = get.get(`${n.id}|gross_demand`);
		if (!used || !gross) return `${n.id}: effective rain or gross demand column missing`;
		let area = 0;
		for (const ca of input.model.cropAreas) if (ca.nodeId === n.id && cropIds.has(ca.cropId)) area += ca.areaM2;
		const toM3 = area / 1000;
		const sizeM3 = sizeMm * toM3;
		let prev = 0;
		let sumUsed = 0;
		let sumPe = 0;
		for (let t = 0; t < out.days; t++) {
			const where = `${n.id} day ${t}`;
			const w = W[t]!;
			const u = used[t]!;
			const pe = area * (fraction(t) / 1000) * rain[t]!;
			const available = prev + pe;
			const scale = Math.max(available, Math.abs(gross[t]!), sizeM3);
			if (w < -tol(sizeMm) || w > sizeMm + tol(sizeMm)) return `${where}: soil-water store ${w} mm outside 0 … ${sizeMm} mm`;
			if (u < 0 || Math.abs(u - Math.min(available, Math.max(0, gross[t]!))) > tol(scale))
				return `${where}: effective rain used ${u} ≠ MIN(store ${prev} + effective rain ${pe}, gross ${gross[t]}) m³`;
			const wM3 = w * toM3;
			if (Math.abs(wM3 - Math.min(sizeM3, available - u)) > tol(scale))
				return `${where}: soil-water store ${wM3} m³ ≠ MIN(size ${sizeM3}, ${prev} + ${pe} − ${u})`;
			sumUsed += u;
			sumPe += pe;
			prev = wM3;
		}
		if (sumUsed > sumPe + tol(sumPe)) return `${n.id}: effective rain used ${sumUsed} m³ over the run > effective rain ${sumPe} m³`;
	}
	return null;
}

/**
 * EWR shortfall attribution (engine ≥ 0.17.0, audit Q17; docs/model.md
 * §2.7b), from the run's own series. Sites are the outlet (the catchment
 * series) and every other gauge that is an EWR site (engine ≥ 1.5.0).
 * - per site per day: charged + natural = shortfall, both ≤ 0, and a day the
 *   EWR is met has neither;
 * - per farm per day: charge ≤ irrigation part ≤ 0, and the irrigation part is
 *   at most the farm's consumptive irrigation G − T;
 * - the stored per-rule transfer volumes (engine ≥ 1.6.0,
 *   network/transferSeries.ts): one for every rule that can move water or
 *   none (an older run), each ≥ 0, and at every farm they add up to its net
 *   transfer J;
 * - per site per day, with e = H + I + J_int − U for each farm upstream
 *   (J_int: only the rules with both ends upstream of the site), the charged
 *   part is MIN(shortfall, Σ MAX(e, 0)), each farm's share is
 *   charged × MAX(e, 0) / Σ MAX(e, 0), and a farm's charge is at least that
 *   share (it carries the largest over its sites) and, when every site it is
 *   upstream of can be recomputed, exactly the largest. With the per-rule
 *   volumes every site can be; a run saved before 1.6.0 stores none, and
 *   there a site is recomputed only where no rule crosses its catchment
 *   boundary (always at the outlet), since J is then J_int;
 * - Σ farm charges upstream of a site ≥ the site's charged part;
 * - the stored binding site (engine ≥ 1.5.0, farms upstream of two or more
 *   sites): given exactly on the days the farm is charged, one of the sites
 *   below it, and, where that site can be recomputed, the charge is exactly
 *   the farm's share there. That checks a charge set at an exact site even
 *   when another site above the farm is crossed by a transfer.
 * Runs saved before 0.17.0 have no attribution series: nothing to check.
 */
export function checkEwrAttribution(input: ModelInput, out: ModelOutput): string | null {
	const get = seriesMap(out);
	const nodes = input.model.nodes;
	// Farms and other water users (WP-1.33) are charged; gauges only measure.
	const farms = nodes.filter((n) => n.kind !== 'gauge');
	if (farms.length && !get.has(`${farms[0]!.id}|ewr_charge`)) return null;
	const outlet = nodes.find((n) => n.downstreamNodeId === null);
	if (!outlet) return null;
	// The EWR sites (engine ≥ 1.5.0: a gauge whose ewrSite flag is false isn't one).
	// In the engine's order (outlet, then gauges by id): the stored binding site is an index into it.
	const sites = [outlet, ...nodes.filter((n) => n.kind === 'gauge' && n !== outlet && n.ewrSite !== false).sort((a, b) => cmpStr(a.id, b.id))];
	const ancestors = (site: string) => {
		const set = new Set([site]);
		for (let grew = true; grew; ) {
			grew = false;
			for (const n of nodes) {
				if (n.downstreamNodeId !== null && set.has(n.downstreamNodeId) && !set.has(n.id)) {
					set.add(n.id);
					grew = true;
				}
			}
		}
		return set;
	};
	const rules = farmRules(expandTransferSplits(input.model.transfers), nodes);
	// Rules out of the catchment (engine ≥ 1.86.0), after the farm-to-farm ones so a rule's index k is the same in both.
	const outside = externalRules(expandTransferSplits(input.model.transfers), nodes);
	const allRules = [...rules, ...outside];
	const col = (id: string, k: string) => get.get(`${id}|${k}`)!;
	// Each rule's daily volume (engine ≥ 1.6.0: a series for every rule that can move water; null for an older run, which stores none).
	const movable = allRules.filter(canMove);
	const storedRules = movable.filter((r) => get.has(`${r.fromNodeId}|${transferRuleKey(r.id)}`)).length;
	if (storedRules > 0 && storedRules < movable.length) return `transfer rules: ${storedRules} of the ${movable.length} that can move water have a stored volume`;
	const ruleVol = readRuleVolumes(allRules, out.days, (id, k) => get.get(`${id}|${k}`));
	if (ruleVol) {
		const err = checkRuleVolumes(allRules, ruleVol, farms, get, out.days);
		if (err) return err;
	}
	const byRule = input.settings.ewrChargeSource === 'ruleTable';
	// River off-takes' seepage returning to the river (engine ≥ 1.42.0): each rule's daily return and the farm it joins.
	const nodeIndex = new Map(nodes.map((n, i) => [n.id, i]));
	const returnLegs = ruleVol
		? rules.flatMap((r, k) => {
				if (!isRiverOfftake(r)) return [];
				const o = offtakeOf(r, 0, 0, '', '', []);
				const at = o.lossReturn > 0 ? offtakeReturnAt(r, nodeIndex.get(r.fromNodeId)!, nodes, nodeIndex) : undefined;
				return at === undefined ? [] : [{ source: r.fromNodeId, destination: r.toNodeId, at: nodes[at]!.id, volume: Float64Array.from(ruleVol[k]!, (v) => v * o.loss * o.lossReturn) }];
			})
		: [];
	// A crop supply table's remote share (engine ≥ 1.73.0): from the supplying unit's dam to the receiving unit's crops,
	// counted as a transfer between them (what arrived, remote_dam_in, on the receiver).
	const remoteLegs = nodes.flatMap((n) => {
		const v = get.get(`${n.id}|${REMOTE_SERIES.in.key}`);
		return v && n.cropRemoteNodeId ? [{ from: n.cropRemoteNodeId, to: n.id, volume: v as ArrayLike<number> }] : [];
	});
	const siteInfo = sites.map((s, si) => {
		const up = ancestors(s.id);
		const key = si === 0 ? 'null' : s.id;
		// A rule with one end inside counts at neither end here: without the per-rule volumes it can't be told apart from the farm's other transfers.
		// A river off-take (engine ≥ 1.14.0) isn't in the farms' J: with one, the per-rule volumes always count.
		// A rule out of the catchment (engine ≥ 1.86.0) from upstream is an export, charged to its source as one to a farm outside is.
		const crossed = rules.some((r) => up.has(r.fromNodeId) !== up.has(r.toNodeId)) || outside.some((r) => up.has(r.fromNodeId)) || rules.some(isRiverOfftake) || remoteLegs.length > 0;
		return {
			name: s.id,
			key,
			farms: farms.filter((f) => up.has(f.id)),
			exact: !crossed || !!ruleVol,
			// The rules with both ends upstream, when the per-rule volumes say what each moved (J_int); null = the farms' own J.
			// A return rejoining upstream of the site moves into its farm from the destination (from the source when the destination is outside).
			internal: crossed && ruleVol
				? [
						...rules.flatMap((r, k) => (up.has(r.fromNodeId) && up.has(r.toNodeId) ? [{ from: r.fromNodeId, to: r.toNodeId, volume: ruleVol[k]! as ArrayLike<number> }] : [])),
						...returnLegs.flatMap((x) => (up.has(x.at) ? [{ from: up.has(x.destination) ? x.destination : x.source, to: x.at, volume: x.volume }] : [])),
						...remoteLegs.filter((x) => up.has(x.from) && up.has(x.to))
					]
				: null,
			// The shortfall the charge follows (engine ≥ 1.3.0): the rule table's where it drives the charge.
			D: get.get(`${key}|ewr_charge_shortfall`) ?? get.get(`${key}|ewr_shortfall`)!,
			charged: get.get(`${key}|ewr_charged`),
			natural: get.get(`${key}|ewr_natural`)
		};
	});
	for (const s of siteInfo) if (!s.charged || !s.natural) return `EWR site ${s.name}: no ewr_charged / ewr_natural series`;
	// settings.ewrChargeSource 'ruleTable' (engine ≥ 1.3.0): a site with a rule table (an ewr_rule series)
	// charges MIN(flow − the month's requirement, 0) inside complete months and the pragmatic shortfall
	// outside them; every other site, and every site under 'pragmatic', has no ewr_charge_shortfall.
	for (const [si, s] of siteInfo.entries()) {
		const own = get.get(`${s.key}|ewr_charge_shortfall`);
		const rule = get.get(`${s.key}|ewr_rule`);
		if (!!own !== (byRule && !!rule)) return `EWR site ${s.name}: ewr_charge_shortfall ${own ? 'present' : 'missing'} with the charge following the ${byRule ? 'rule table' : 'pragmatic EWR'}${rule ? '' : ' and no rule table'}`;
		if (!own || !rule) continue;
		const flow = si === 0 ? get.get('null|simulated_outflow')! : get.get(`${s.key}|outflow`)!;
		const prag = get.get(`${s.key}|ewr_shortfall`)!;
		for (let t = 0; t < out.days; t++) {
			const r = rule[t]!;
			// The engine's shortfall(): below the requirement by more than float noise (SHORTFALL_NOISE, 1e-12).
			const d = Number.isFinite(r) ? (flow[t]! - r < -1e-12 * Math.max(flow[t]!, r) ? flow[t]! - r : 0) : prag[t]!;
			if (!Object.is(own[t]! + 0, d + 0)) return `EWR site ${s.name} day ${t}: ewr_charge_shortfall ${own[t]} ≠ ${Number.isFinite(r) ? `MIN(flow − rule-table requirement, 0) = ${d}` : `the pragmatic shortfall ${d}`}`;
		}
	}
	const zeros = new Array<number>(out.days).fill(0);
	const F = new Map(
		farms.map((f) => {
			const user = f.kind === 'user';
			const G = col(f.id, 'supplied');
			const k = user ? 1 - Math.min(Math.max(f.userReturnPct ?? 0, 0), 1) : 1 - runReturnFlow(f.returnFlowFraction, runEfficiency(input, f));
			// A unit with demand objects (engine ≥ 1.7.0): consumptive use is G − T day by day, its objects returning their own shares.
			const T = !user && demandObjectsByNode(input.model, []).has(f.id) ? col(f.id, 'return_flow') : null;
			// A user has no runoff or transfers, and no irrigation-part series (checked as 0).
			return [f.id, { H: col(f.id, 'inflow_upstream'), I: user ? zeros : (runoffAfterBaseflow(get, f.id) ?? col(f.id, 'runoff')), J: user ? zeros : col(f.id, 'transfer'), U: col(f.id, 'outflow'), G, R: col(f.id, 'ewr_charge'), Ri: user ? zeros : col(f.id, 'ewr_charge_irrigation'), k, T }];
		})
	);
	const allExact = new Map(farms.map((f) => [f.id, siteInfo.every((s) => s.exact || !s.farms.includes(f))]));
	// The stored binding site, for every farm upstream of two or more sites (engine ≥ 1.5.0; older runs have none).
	const binding = new Map<string, ArrayLike<number>>();
	for (const f of farms) {
		const v = get.get(`${f.id}|${EWR_BINDING_SERIES.key}`);
		if (v) binding.set(f.id, v);
	}
	const best = new Map<string, number>();
	/** Each farm's share at each exact site today (the binding check reads the binding site's). */
	const shareAt = siteInfo.map(() => new Map<string, number>());
	for (let t = 0; t < out.days; t++) {
		best.clear();
		for (const m of shareAt) m.clear();
		for (const [si, s] of siteInfo.entries()) {
			const D = Math.max(-s.D[t]!, 0);
			const ch = -s.charged![t]!;
			const nat = -s.natural![t]!;
			const where = `EWR site ${s.name} day ${t}`;
			if (ch < 0 || nat < 0) return `${where}: charged ${-ch} and natural ${-nat} must be ≤ 0`;
			if (Math.abs(ch + nat - D) > tol(D)) return `${where}: charged ${-ch} + natural ${-nat} ≠ shortfall ${-D}`;
			if (D === 0 && (ch !== 0 || nat !== 0)) return `${where}: the EWR is met but ${-ch} is charged`;
			let sumR = 0;
			for (const f of s.farms) sumR -= F.get(f.id)!.R[t]!;
			if (sumR < ch - tol(ch)) return `${where}: the farms upstream carry ${sumR} in all, less than the ${ch} charged`;
			if (!s.exact || D === 0) continue;
			let jInt: Map<string, number> | null = null;
			if (s.internal) {
				jInt = new Map();
				for (const r of s.internal) {
					jInt.set(r.to, (jInt.get(r.to) ?? 0) + r.volume[t]!);
					jInt.set(r.from, (jInt.get(r.from) ?? 0) - r.volume[t]!);
				}
			}
			let E = 0;
			let scale = D;
			const e = s.farms.map((f) => {
				const x = F.get(f.id)!;
				const J = jInt ? (jInt.get(f.id) ?? 0) : x.J[t]!;
				const v = x.H[t]! + x.I[t]! + J - x.U[t]!;
				scale = Math.max(scale, Math.abs(x.H[t]!) + Math.abs(x.I[t]!) + Math.abs(J), Math.abs(x.U[t]!));
				E += Math.max(v, 0);
				return Math.max(v, 0);
			});
			if (Math.abs(ch - Math.min(D, E)) > tol(scale)) return `${where}: charged ${-ch} ≠ MIN(shortfall ${D}, Σ net impact ${E})`;
			s.farms.forEach((f, k) => {
				const A = E > 0 ? (ch * e[k]!) / E : 0;
				best.set(f.id, Math.max(best.get(f.id) ?? 0, A));
				shareAt[si]!.set(f.id, A);
			});
			for (const [k, f] of s.farms.entries()) {
				const A = E > 0 ? (ch * e[k]!) / E : 0;
				if (-F.get(f.id)!.R[t]! < A - tol(scale)) return `${f.id} day ${t}: EWR charge ${-F.get(f.id)!.R[t]!} below its share ${A} at site ${s.name}`;
			}
		}
		for (const f of farms) {
			const x = F.get(f.id)!;
			const R = -x.R[t]!;
			const Ri = -x.Ri[t]!;
			const where = `${f.id} day ${t}`;
			if (R < 0 || Ri < 0 || Ri > R + tol(R)) return `${where}: EWR charge ${-R} and its irrigation part ${-Ri} must satisfy charge ≤ irrigation part ≤ 0`;
			const used = x.T ? x.G[t]! - x.T[t]! : x.G[t]! * x.k;
			if (Ri > used + tol(x.G[t]!)) return `${where}: irrigation part ${Ri} of the EWR charge > consumptive irrigation ${used}`;
			if (allExact.get(f.id) && Math.abs(R - (best.get(f.id) ?? 0)) > tol(Math.max(R, x.U[t]!, x.H[t]! + x.I[t]!))) return `${where}: EWR charge ${-R} ≠ its largest share ${best.get(f.id) ?? 0} over the sites below it`;
			const b = binding.get(f.id)?.[t];
			if (b === undefined) continue;
			if (!Number.isFinite(b)) {
				if (R > 0) return `${where}: charged ${-R} but no binding site stored`;
				continue;
			}
			if (!(R > 0)) return `${where}: binding site ${b} stored on a day without a charge`;
			const site = siteInfo[b];
			if (!Number.isInteger(b) || !site || !site.farms.includes(f)) return `${where}: binding site ${b} is not an EWR site below it`;
			const A = shareAt[b]!.get(f.id);
			if (A !== undefined && Math.abs(R - A) > tol(Math.max(R, x.U[t]!, x.H[t]! + x.I[t]!))) return `${where}: EWR charge ${-R} ≠ its share ${A} at its binding site ${site.name}`;
		}
	}
	return null;
}

/**
 * The stored per-rule transfer volumes (engine ≥ 1.6.0): each ≥ 0 and the
 * run's length, and at every farm Σ in − Σ out = its net transfer J.
 */
function checkRuleVolumes(
	rules: readonly Transfer[],
	vol: readonly Float64Array[],
	farms: readonly NetworkNode[],
	get: SeriesMap,
	days: number
): string | null {
	for (const [k, r] of rules.entries()) {
		const stored = get.get(`${r.fromNodeId}|${transferRuleKey(r.id)}`);
		if (stored && stored.length !== days) return `transfer rule ${r.id}: ${stored.length} days stored, expected ${days}`;
		for (let t = 0; t < days; t++) if (!(vol[k]![t]! >= 0)) return `transfer rule ${r.id} day ${t}: moved ${vol[k]![t]}, must be ≥ 0`;
	}
	for (const f of farms) {
		if (f.kind !== 'farm') continue;
		const J = get.get(`${f.id}|transfer`);
		if (!J) continue;
		// A river off-take (engine ≥ 1.14.0) isn't in the farms' transfer J; checkOfftakes holds it to its own columns.
		const ins = rules.flatMap((r, k) => (r.toNodeId === f.id && !isRiverOfftake(r) ? [vol[k]!] : []));
		const outs = rules.flatMap((r, k) => (r.fromNodeId === f.id && !isRiverOfftake(r) ? [vol[k]!] : []));
		for (let t = 0; t < days; t++) {
			let net = 0;
			let scale = 0;
			for (const v of ins) {
				net += v[t]!;
				scale += v[t]!;
			}
			for (const v of outs) {
				net -= v[t]!;
				scale += v[t]!;
			}
			if (Math.abs(net - J[t]!) > tol(scale)) return `${f.id} day ${t}: its transfer rules move ${net} net, but its transfer is ${J[t]}`;
		}
		// Its river off-takes (engine ≥ 1.14.0): Σ taken = offtake_out, Σ taken × (1 − loss) into it = offtake_in.
		const warnings: string[] = [];
		const out = rules.flatMap((r, k) => (r.fromNodeId === f.id && isRiverOfftake(r) ? [vol[k]!] : []));
		const into = rules.flatMap((r, k) => (r.toNodeId === f.id && isRiverOfftake(r) ? [{ v: vol[k]!, keep: 1 - offtakeOf(r, 0, 0, '', '', warnings).loss }] : []));
		const XOUT = get.get(`${f.id}|offtake_out`);
		const XIN = get.get(`${f.id}|offtake_in`);
		for (let t = 0; t < days; t++) {
			let o = 0;
			for (const v of out) o += v[t]!;
			let i = 0;
			for (const x of into) i += x.v[t]! * x.keep;
			if (Math.abs(o - (XOUT?.[t] ?? 0)) > tol(o)) return `${f.id} day ${t}: its river off-takes take ${o}, but its offtake_out is ${XOUT?.[t] ?? 0}`;
			if (Math.abs(i - (XIN?.[t] ?? 0)) > tol(i)) return `${f.id} day ${t}: its river off-takes deliver ${i}, but its offtake_in is ${XIN?.[t] ?? 0}`;
		}
	}
	return null;
}

/**
 * A farm's operating rules (engine ≥ 1.32.0, WP-3.8, issue #204, docs/model.md
 * §2.7h), every farm, every day, from the published columns and the node's
 * rules as runModel resolves them:
 * - the river pump never takes more than its capacity: 0 ≤ Gr ≤ pump capacity;
 * - the flow left after the pump is at least MIN(the flow before it, the
 *   hands-off keep): S − Gr ≥ MIN(S, keep);
 * - on a farm with a dam today, the flow left after River to dam is at least
 *   MIN(the flow before it, the hands-off keep): S = L + N − O ≥ MIN(L + N, keep);
 * - on a farm without one (capacity 0 today), where K, M and O are irrigated
 *   straight from the river, the flow left after all three is at least
 *   MIN(the farm's inflow, the keep): S = H + I − (K + M + O) ≥ MIN(H + I, keep);
 * - no diversion above the month's capacity: 0 ≤ O ≤ River to dam's
 *   capacity that month (by month when set, else the one value);
 * with keep = MAX(the month's hands-off amount, the EWR required here Z when
 * kept); 0 without a hands-off flow, where the two keep checks hold trivially.
 */
export function checkOperatingRules(input: ModelInput, out: ModelOutput): string | null {
	const get = seriesMap(out);
	const day0 = toEpochDay(out.startDate);
	for (const n of input.model.nodes) {
		if (n.kind !== 'farm') continue;
		const g = (k: string) => get.get(`${n.id}|${k}`);
		const sup = supplyOf(n, []).supply;
		const ops = operatingOf(n, []);
		const L = g('upstream_below_dam');
		const N = g('runoff_below_dam');
		const O = g('diverted_to_dam');
		const S = g('below_dam_not_diverted');
		const Z = g('ewr_cumulative');
		const GR = g('river_abstraction');
		if (!L || !N || !O || !S || !Z) return `${n.id}: the columns L, N, O, S and Z are needed to check its operating rules`;
		if (sup && !GR) return `${n.id}: river_abstraction column missing for a supply rule that pumps from the river`;
		const H = g('inflow_upstream');
		// After a base-flow loss or gain (engine 1.86.0): what the unit's runoff brings to the river.
		const I = runoffAfterBaseflow(get, n.id);
		if (!H || !I) return `${n.id}: the columns H and I are needed to check its operating rules`;
		const divertOf = { divertCapacityM3Day: ops.divertCapacityM3Day ?? n.divertCapacityM3Day, ...(ops.divertM3DayByMonth ? { divertM3DayByMonth: ops.divertM3DayByMonth } : {}) };
		// The day's dam capacity factor (engine ≥ 1.30.0), as runModel resolves it: a dam with capacity 0 today is none.
		const ks = capacityScaleOf(n, day0, out.days, []);
		for (let t = 0; t < out.days; t++) {
			const where = `${n.id} day ${t}`;
			const month = monthOfEpochDay(day0 + t);
			const l = L[t]!, nn = N[t]!, o = O[t]!, ss = S[t]!;
			const keep = ops.handsOff ? handsOffToday(ops.handsOff, month, Z[t]!) : 0;
			const cap = divertCapacityToday(divertOf, month);
			if (o < -tol(0) || o > cap + tol(cap)) return `${where}: River to dam diverted ${o}, outside [0, its capacity that month ${cap}]`;
			if (n.damCapacityM3 * (ks ? ks[t]! : 1) > 0) {
				if (ss < Math.min(l + nn, keep) - tol(Math.max(l + nn, keep))) return `${where}: River to dam left ${ss} below it, less than MIN(the ${l + nn} before it, the hands-off flow ${keep})`;
			} else {
				const hi = H[t]! + I[t]!;
				if (ss < Math.min(hi, keep) - tol(Math.max(hi, keep)))
					return `${where}: with no dam, what it took into the dam and River to dam left ${ss} in the river, less than MIN(the ${hi} reaching it, the hands-off flow ${keep})`;
			}
			if (sup) {
				const gr = GR![t]!;
				if (gr < -tol(0) || gr > sup.pumpM3Day + tol(gr)) return `${where}: the river pump took ${gr}, outside [0, its capacity ${sup.pumpM3Day}]`;
				if (ss - gr < Math.min(ss, keep) - tol(Math.max(ss, keep))) return `${where}: the river pump left ${ss - gr} in the river, less than MIN(the ${ss} before it, the hands-off flow ${keep})`;
			}
		}
	}
	return null;
}

/**
 * The drought restriction rule's three formulas (docs/model.md §2.7i), written
 * out here rather than imported from network/restriction.ts, so a slip in the
 * engine's own (a `<` become `<=`, the floor dropped) can't pass its check:
 * the level is the number of thresholds the share is below (they fall level
 * by level); a level's cut on a part (0 at level 0 or for a part it doesn't
 * list); an object's demand after the cut, never below MIN(floor, demand).
 */
function checkedLevel(share: number, thresholds: readonly number[]): number {
	let k = 0;
	for (const th of thresholds) if (share < th) k++;
	return k;
}
function checkedCut(rule: DroughtRestrictionRule, level: number, part: DemandPart): number {
	return level > 0 ? (rule.levels[level - 1]!.cuts[part] ?? 0) : 0;
}
/** Whether level `level` cuts some part of a unit's demand: the levels a Priority user's fixed % applies at (engine-audit.md P2). */
function levelCutsDemand(rule: DroughtRestrictionRule, level: number): boolean {
	return DEMAND_PARTS.some((p) => checkedCut(rule, level, p) > 0);
}
function checkedObjectDemand(d: number, cut: number, floor: number | null): number {
	const r = d * (1 - cut);
	return floor === null ? r : Math.max(r, Math.min(floor, d));
}

/**
 * The drought restriction rule (engine ≥ 1.54.0, WP-3.8, ../network/restriction.ts,
 * docs/model.md §2.7i), from the run's own columns and the input's rule:
 * - without the rule (or with one it can't use) no restriction column and no
 *   summary block;
 * - with it, each unit's level each day is the one its review decided: on a
 *   review date (and a fresh run's first day, when the latest date before it
 *   is a review) the deepest level whose threshold the storage it reads at
 *   the start of the day (the day before's storage plus any storage reset;
 *   every farm dam, the listed dams, or its own) is below, as a share of
 *   capacity that day, raised to the EWR trigger's level when the trigger's
 *   site wasn't met the day before; 0 from a lift date; else the day
 *   before's. So it reads nothing later than the start of its day. The dates
 *   are worked out here, not by the engine's planner;
 * - a unit outside the rule's units has no restricted demand;
 * - each part's cut column is its level's cut, only for a part some level
 *   cuts, under a shared basis; under 'own' each unit has its level column
 *   and the catchment's is the deepest;
 * - each unit's restricted demand is its crop requirement × (1 − the crops'
 *   cut) ÷ e plus each demand object's demand × (1 − its category's cut),
 *   never below MIN(its basic-needs floor, its demand); it never exceeds the
 *   demand, and the unit is never supplied more than it (a restriction never
 *   raises supply);
 * - the summary's days per level add up to the level column, per water year
 *   and over the run, and its units' means and days to their columns.
 * A run resumed from a snapshot (runModelFrom) starts from the state its
 * summary records (`start`: the levels held the day before, whether the
 * trigger's site failed, each dam's storage); a fresh run from level 0 and
 * damInitialPct.
 */
export function checkDroughtRestriction(input: ModelInput, out: ModelOutput): string | null {
	const get = seriesMap(out);
	const resolved = resolveDroughtRestriction(input.settings.droughtRestriction, []);
	// A rule none of whose units is in the model isn't applied, as one it can't use (planRestriction).
	const rule = resolved && input.model.nodes.some((n) => n.kind === 'farm' && (!resolved.nodeIds || resolved.nodeIds.includes(n.id))) ? resolved : null;
	const LV = get.get(`null|${RESTRICTION_SERIES.level.key}`);
	const sum = out.summary.droughtRestriction;
	if (!rule) {
		const stray = out.series.find((x) => x.key === RESTRICTION_SERIES.level.key || x.key === RESTRICTION_SERIES.restricted.key || x.key.startsWith(RESTRICTION_SERIES.cutPrefix));
		if (stray) return `a ${stray.key} column without a drought restriction rule`;
		return sum ? 'a drought restriction summary without the rule' : null;
	}
	if (!LV) return 'no restriction_level column for the drought restriction rule';
	if (!sum) return 'no drought restriction summary for the rule';
	const day0 = toEpochDay(out.startDate);
	const nodes = input.model.nodes;
	const resumed = sum.start;
	// The dates and the first day worked out here, not by the engine's planner, so a slip in the run's date
	// mapping can't pass its own check: a review or lift on a day's month and day; a fresh run's first day
	// decided when the latest such date before it (within a year) is a review.
	const reviews = new Set(rule.reviewDates);
	const lifts = new Set(rule.liftDates ?? []);
	const eventOf = (day: number): 0 | 1 | 2 => {
		const md = fromEpochDay(day).slice(5);
		return reviews.has(md) ? 1 : lifts.has(md) ? 2 : 0;
	};
	let startDecides = false;
	if (!resumed?.levelsBefore)
		for (let back = 1; back <= 366; back++) {
			const e = eventOf(day0 - back);
			if (e) {
				startDecides = e === 1;
				break;
			}
		}
	const thresholds = rule.levels.map((l) => l.belowPct);
	const isDam = (n: NetworkNode) => n.kind === 'farm' && n.damCapacityM3 > 0;
	const basis = rule.basis ?? 'total';
	const listed = basis === 'dams' ? new Set(rule.damNodeIds ?? []) : null;
	const scope = rule.nodeIds ? new Set(rule.nodeIds) : null;
	const units = nodes.filter((n) => n.kind === 'farm' && (!scope || scope.has(n.id)));
	// Each dam's storage at the start of each day and its capacity that day, as the run resolves them.
	const damOf = (n: NetworkNode) => {
		const Q = get.get(`${n.id}|dam_storage`);
		const SET = get.get(`${n.id}|dam_storage_set`);
		const ks = capacityScaleOf(n, day0, out.days, []);
		const before0 = resumed ? resumed.damStorageBeforeM3[n.id] : n.damInitialPct * n.damCapacityM3 * (ks ? ks[0]! : 1);
		return { n, Q, SET, ks, before0 };
	};
	const shared = basis === 'own' ? [] : nodes.filter((n) => isDam(n) && (!listed || listed.has(n.id))).sort((a, b) => cmpStr(a.id, b.id)).map(damOf);
	const missing = shared.find((x) => !x.Q || x.before0 === undefined);
	if (missing) return `${missing.n.id}: dam_storage column or starting storage missing`;
	const qStart = ({ Q, SET, before0 }: ReturnType<typeof damOf>, t: number) => (t === 0 ? before0! : Q![t - 1]!) + (SET ? SET[t]! : 0);
	const capOn = ({ n, ks }: ReturnType<typeof damOf>, t: number) => n.damCapacityM3 * (ks ? ks[t]! : 1);
	// First filling (engine ≥ 1.70.0, docs/model.md §2.7i): a dam that comes into service after the record's first
	// day is filling (each review the milder of the levels without and with the filling dams) until it starts a
	// day at the mildest level's share of its capacity (full without a level). A fresh run works out which from the input; a resumed one starts from its summary's state.
	const fillShare = thresholds.length ? thresholds[0]! : 1;
	const filling = new Set(
		resumed
			? (resumed.fillingBefore ?? [])
			: nodes.filter((n) => isDam(n) && !!n.damInServiceFrom && isIsoDate(n.damInServiceFrom) && toEpochDay(n.damInServiceFrom) > day0 && capacityScaleOf(n, day0, out.days, []) !== undefined).map((n) => n.id)
	);
	const joinedOn = new Map<string, string | null>([...filling].map((id) => [id, null]));
	const fillDams = nodes.filter((n) => filling.has(n.id)).map(damOf);
	const unread = fillDams.find((x) => !x.Q || x.before0 === undefined);
	if (unread) return `${unread.n.id}: dam_storage column or starting storage missing`;
	/** The level of `dams` on day t with the dams still filling left out, or with every dam counted. */
	const levelWith = (dams: ReturnType<typeof damOf>[], t: number, leaveOut: boolean): number => {
		let q = 0;
		let c = 0;
		for (const d of dams) {
			const cap = capOn(d, t);
			if (!(cap > 0) || (leaveOut && filling.has(d.n.id))) continue;
			q += qStart(d, t);
			c += cap;
		}
		return c > 0 ? checkedLevel(q / c, thresholds) : 0;
	};
	// With a dam filling, the milder of the two readings (engine ≥ 1.70.0): its empty capacity never deepens a review.
	const levelOf = (dams: ReturnType<typeof damOf>[], t: number): number =>
		dams.some((d) => filling.has(d.n.id) && capOn(d, t) > 0) ? Math.min(levelWith(dams, t, true), levelWith(dams, t, false)) : levelWith(dams, t, true);
	// The EWR trigger's site: null = the outlet (the node nothing drains into), else a gauge that is an EWR site.
	// At the outlet the trigger reads the catchment's EWR column (the outflow against the whole EWR), not the
	// outflow node's own share-weighted one.
	const trig = rule.ewrTrigger;
	const outletId = nodes.find((n) => n.downstreamNodeId === null)?.id ?? null;
	const siteId = trig ? (trig.siteNodeId === null ? outletId : nodes.some((n) => n.id === trig.siteNodeId && n.kind === 'gauge' && n.ewrSite !== false) ? trig.siteNodeId : null) : null;
	const siteShort = siteId ? get.get(siteId === outletId ? 'null|ewr_shortfall' : `${siteId}|ewr_shortfall`) : undefined;
	if (siteId && !siteShort) return `${siteId}: ewr_shortfall column missing for the drought restriction rule's EWR trigger`;
	const failedBefore = (t: number) => (!siteShort ? false : t === 0 ? resumed?.ewrFailedBefore === true : siteShort[t - 1]! < 0);
	// Each unit's levels, day by day.
	const own = new Map(units.map((u) => [u.id, isDam(u) ? damOf(u) : null]));
	if (basis === 'own') for (const d of own.values()) if (d && (!d.Q || d.before0 === undefined)) return `${d.n.id}: dam_storage column or starting storage missing`;
	const held = new Map(units.map((u) => [u.id, resumed?.levelsBefore?.[u.id] ?? 0]));
	const unitLevels = new Map(units.map((u) => [u.id, new Array<number>(out.days).fill(0)]));
	// The Priority users with a fixed restriction % (engine 1.86.0, issue #523 B3): at the shared level, or under 'own'
	// (no dam of their own) at the EWR trigger's alone; held and lifted with the units.
	const cutUsers = nodes.filter((n) => userRestrictionShare(n) > 0);
	for (const u of cutUsers) {
		held.set(u.id, resumed?.levelsBefore?.[u.id] ?? 0);
		unitLevels.set(u.id, new Array<number>(out.days).fill(0));
	}
	let ewrReviews = 0;
	let reviewCount = 0;
	for (let t = 0; t < out.days; t++) {
		for (const d of fillDams) {
			if (!filling.has(d.n.id)) continue;
			const cap = capOn(d, t);
			if (cap > 0 && !(qStart(d, t) / cap < fillShare)) {
				filling.delete(d.n.id);
				joinedOn.set(d.n.id, fromEpochDay(day0 + t));
			}
		}
		const e = eventOf(day0 + t);
		if (e === 1 || (t === 0 && e === 0 && startDecides)) {
			reviewCount++;
			const failed = failedBefore(t);
			if (failed) ewrReviews++;
			const ewr = failed && trig ? trig.level : 0;
			const sharedLevel = basis === 'own' ? 0 : levelOf(shared, t);
			for (const u of units) {
				const d = own.get(u.id);
				held.set(u.id, basis === 'own' ? Math.max(d ? levelOf([d], t) : 0, ewr) : Math.max(sharedLevel, ewr));
			}
			for (const u of cutUsers) held.set(u.id, basis === 'own' ? ewr : Math.max(sharedLevel, ewr));
		} else if (e === 2) for (const u of [...units, ...cutUsers]) held.set(u.id, 0);
		for (const u of [...units, ...cutUsers]) unitLevels.get(u.id)![t] = held.get(u.id)!;
	}
	// The summary's dams that were filling, and the day each joined the reviews.
	const wantFill = [...joinedOn].sort((a, b) => cmpStr(a[0], b[0])).map(([nodeId, on]) => ({ nodeId, inServiceFrom: nodes.find((n) => n.id === nodeId)!.damInServiceFrom!, joinedOn: on }));
	if (JSON.stringify(sum.filling ?? []) !== JSON.stringify(wantFill)) return `drought restriction: the dams filling ${JSON.stringify(sum.filling ?? [])} ≠ ${JSON.stringify(wantFill)} from the storage and capacity columns`;
	// The level columns.
	for (let t = 0; t < out.days; t++) {
		let want = 0;
		for (const u of units) want = Math.max(want, unitLevels.get(u.id)![t]!);
		if (LV[t] !== want) return `day ${t}: drought restriction level ${LV[t]} ≠ ${want} (${eventOf(day0 + t) === 1 ? 'a review: the level for the storage at the start of the day' : eventOf(day0 + t) === 2 ? 'a lift date' : 'held from the last review or lift'})`;
	}
	for (const u of units) {
		const col = get.get(`${u.id}|${RESTRICTION_SERIES.level.key}`);
		if (basis !== 'own') {
			if (col) return `${u.id}: a unit restriction_level column under a shared basis`;
			continue;
		}
		if (!col) return `${u.id}: no restriction_level column under the 'own' basis`;
		const lv = unitLevels.get(u.id)!;
		for (let t = 0; t < out.days; t++) if (col[t] !== lv[t]) return `${u.id} day ${t}: drought restriction level ${col[t]} ≠ ${lv[t]} (its own dam)`;
	}
	// Each part's cut column: a shared basis only.
	for (const part of DEMAND_PARTS) {
		const col = get.get(`null|${restrictionCutKey(part)}`);
		const cuts = basis !== 'own' && rule.levels.some((_, i) => checkedCut(rule, i + 1, part) > 0);
		if (!!col !== cuts) return `${restrictionCutKey(part)}: ${col ? 'a column for a part no level cuts, or under the own basis' : 'no column for a part a level cuts'}`;
		if (col) for (let t = 0; t < out.days; t++) if (col[t] !== checkedCut(rule, LV[t]!, part)) return `day ${t}: ${restrictionCutKey(part)} ${col[t]} ≠ level ${LV[t]}'s cut ${checkedCut(rule, LV[t]!, part)}`;
	}
	// Each unit's demand after the cut.
	const inScope = new Set(units.map((u) => u.id));
	const userIds = new Set(cutUsers.map((u) => u.id));
	for (const n of nodes) {
		const DR = get.get(`${n.id}|${RESTRICTION_SERIES.restricted.key}`);
		if (userIds.has(n.id)) {
			// A Priority user with a fixed restriction %: D × (1 − c) on the days its level cuts some part of a unit's
			// demand (a watch level, every cut 0 %, restricts nobody; engine-audit.md P2), no floor.
			if (!DR) return `${n.id}: no restricted_demand column for a Priority user with a fixed restriction %`;
			const c = userRestrictionShare(n);
			const D = get.get(`${n.id}|demand`);
			const G = get.get(`${n.id}|supplied`);
			if (!D || !G) return `${n.id}: demand and supplied are needed to check the drought restriction`;
			const lvs = unitLevels.get(n.id)!;
			for (let t = 0; t < out.days; t++) {
				const want = levelCutsDemand(rule, lvs[t]!) ? D[t]! * (1 - c) : D[t]!;
				if (Math.abs(DR[t]! - want) > tol(D[t]!)) return `${n.id} day ${t}: user restricted demand ${DR[t]} ≠ ${want} (level ${lvs[t]}, fixed ${c})`;
				if (G[t]! > DR[t]! + tol(Math.max(DR[t]!, G[t]!))) return `${n.id} day ${t}: user supplied ${G[t]}, more than its restricted demand ${DR[t]}`;
			}
			continue;
		}
		if (!inScope.has(n.id)) {
			if (DR) return `${n.id}: restricted_demand on a ${n.kind === 'farm' ? 'unit the rule doesn’t cut' : n.kind}`;
			continue;
		}
		if (!DR) return `${n.id}: no restricted_demand column while the drought restriction rule cuts it`;
		const F = get.get(`${n.id}|crop_requirement`);
		const D = get.get(`${n.id}|demand`);
		const G = get.get(`${n.id}|supplied`);
		if (!F || !D || !G) return `${n.id}: crop_requirement, demand and supplied are needed to check the drought restriction`;
		const e = runEfficiency(input, n);
		const objs = objectColumns(input, n, get, out);
		if (typeof objs === 'string') return objs;
		const lvs = unitLevels.get(n.id)!;
		for (let t = 0; t < out.days; t++) {
			const where = `${n.id} day ${t}`;
			const lv = lvs[t]!;
			let want = (F[t]! * (1 - checkedCut(rule, lv, 'crops'))) / e;
			let scale = Math.max(F[t]! / e, D[t]!);
			if (objs)
				for (let k = 0; k < objs.demand.length; k++) {
					const d = objs.demand[k]![t]!;
					const fl = objs.floor[k]!;
					const r = checkedObjectDemand(d, checkedCut(rule, lv, objs.category[k]!), fl);
					if (fl !== null && r < dayFloor(fl, d) - tol(d)) return `${where}: demand object ${k}'s restricted demand ${r} is below MIN(its basic-needs floor ${fl}, its demand ${d})`;
					want += r;
					scale = Math.max(scale, d);
				}
			const dr = DR[t]!;
			if (Math.abs(dr - want) > tol(scale)) return `${where}: restricted demand ${dr} ≠ ${want}, the level ${lv} cuts on its crops and demand objects (the basic-needs floor held)`;
			if (dr > D[t]! + tol(D[t]!)) return `${where}: restricted demand ${dr} exceeds the demand ${D[t]}`;
			if (G[t]! > dr + tol(Math.max(dr, G[t]!))) return `${where}: supplied ${G[t]}, more than its restricted demand ${dr}: a restriction never raises supply`;
		}
	}
	// The summary adds up to the columns.
	const nl = rule.levels.length + 1;
	const total = new Array<number>(nl).fill(0);
	const years = new Map<number, number[]>();
	for (let t = 0; t < out.days; t++) {
		const lv = LV[t]!;
		total[lv]!++;
		const wy = waterYearOf(day0 + t);
		const y = years.get(wy) ?? new Array<number>(nl + 1).fill(0);
		y[0]!++;
		y[lv + 1]!++;
		years.set(wy, y);
	}
	if (sum.daysByLevel.length !== nl || sum.daysByLevel.some((v, i) => v !== total[i])) return `the drought restriction summary's days by level ${sum.daysByLevel.join('/')} ≠ the level column's ${total.join('/')}`;
	if (sum.years.length !== years.size) return `the drought restriction summary has ${sum.years.length} water years, the run ${years.size}`;
	for (const y of sum.years) {
		const c = years.get(y.waterYear);
		if (!c || c[0] !== y.days || y.daysByLevel.some((v, i) => v !== c[i + 1])) return `water year ${y.waterYear}: the drought restriction summary's days don't match the level column`;
	}
	if (sum.reviews !== reviewCount) return `the drought restriction summary's reviews ${sum.reviews} ≠ ${reviewCount}`;
	if (trig && siteId && sum.ewrReviews !== ewrReviews) return `the drought restriction summary's EWR-triggered reviews ${sum.ewrReviews} ≠ ${ewrReviews}`;
	if (sum.units.length !== units.length) return `the drought restriction summary lists ${sum.units.length} units, the rule cuts ${units.length}`;
	for (const u of sum.units) {
		const mean = (k: string) => {
			const v = get.get(`${u.nodeId}|${k}`) ?? [];
			let s = 0;
			for (const x of v) s += x;
			return v.length ? s / v.length : 0;
		};
		const dr = mean(RESTRICTION_SERIES.restricted.key);
		const g = mean('supplied');
		if (Math.abs(u.avgRestrictedDemandM3Day - dr) > tol(dr) || Math.abs(u.avgDemandM3Day - mean('demand')) > tol(u.avgDemandM3Day) || Math.abs(u.avgSuppliedM3Day - g) > tol(g))
			return `${u.nodeId}: the drought restriction summary's mean demands or supply don't match its columns`;
		const D = get.get(`${u.nodeId}|demand`) ?? [];
		const R = get.get(`${u.nodeId}|${RESTRICTION_SERIES.restricted.key}`) ?? [];
		const lvs = unitLevels.get(u.nodeId);
		if (!lvs) return `${u.nodeId}: in the drought restriction summary but not cut by the rule`;
		let cut = 0;
		let days = 0;
		const byLevel = new Array<number>(nl).fill(0);
		for (let t = 0; t < out.days; t++) {
			byLevel[lvs[t]!]!++;
			if (lvs[t] === 0) continue;
			cut += D[t]! - R[t]!;
			days++;
		}
		const want = days ? cut / days : null;
		if (want === null ? u.avgCutOnRestrictedDaysM3Day !== null : u.avgCutOnRestrictedDaysM3Day === null || Math.abs(u.avgCutOnRestrictedDaysM3Day - want) > tol(want))
			return `${u.nodeId}: the drought restriction summary's cut on restricted days ${u.avgCutOnRestrictedDaysM3Day} ≠ ${want}`;
		if (u.daysByLevel.length !== nl || u.daysByLevel.some((v, i) => v !== byLevel[i])) return `${u.nodeId}: the drought restriction summary's days by level don't match its levels`;
	}
	// The Priority users with a fixed restriction % (engine 1.86.0): their summary rows.
	const su = sum.users ?? [];
	if (su.length !== cutUsers.length) return `the drought restriction summary lists ${su.length} users with a fixed restriction %, the model has ${cutUsers.length}`;
	for (const u of su) {
		const lvs = unitLevels.get(u.nodeId);
		const node = cutUsers.find((n) => n.id === u.nodeId);
		if (!lvs || !node) return `${u.nodeId}: in the drought restriction summary's users but not a Priority user with a fixed restriction %`;
		if (u.restrictionPct !== userRestrictionShare(node)) return `${u.nodeId}: the summary's restriction % ${u.restrictionPct} ≠ the user's`;
		const D = get.get(`${u.nodeId}|demand`) ?? [];
		const R = get.get(`${u.nodeId}|${RESTRICTION_SERIES.restricted.key}`) ?? [];
		const G = get.get(`${u.nodeId}|supplied`) ?? [];
		const m = (a: ArrayLike<number>) => {
			let x = 0;
			for (let t = 0; t < a.length; t++) x += a[t]!;
			return a.length ? x / a.length : 0;
		};
		if (Math.abs(u.avgDemandM3Day - m(D)) > tol(m(D)) || Math.abs(u.avgRestrictedDemandM3Day - m(R)) > tol(m(R)) || Math.abs(u.avgSuppliedM3Day - m(G)) > tol(m(G)))
			return `${u.nodeId}: the drought restriction summary's user means don't match its columns`;
		let cut = 0;
		let days = 0;
		const byLevel = new Array<number>(nl).fill(0);
		for (let t = 0; t < out.days; t++) {
			byLevel[lvs[t]!]!++;
			if (lvs[t] === 0) continue;
			cut += D[t]! - R[t]!;
			days++;
		}
		const want = days ? cut / days : null;
		if (want === null ? u.avgCutOnRestrictedDaysM3Day !== null : u.avgCutOnRestrictedDaysM3Day === null || Math.abs(u.avgCutOnRestrictedDaysM3Day - want) > tol(want))
			return `${u.nodeId}: the drought restriction summary's user cut on restricted days ${u.avgCutOnRestrictedDaysM3Day} ≠ ${want}`;
		if (u.daysByLevel.length !== nl || u.daysByLevel.some((v, i) => v !== byLevel[i])) return `${u.nodeId}: the drought restriction summary's user days by level don't match its levels`;
	}
	return null;
}

/** One unit's Σ Z, Σ MIN(U, Z), Σ U and days short over the run, with Σ|x| for the tolerance. Its own function, the series as parameters (engine-audit.md V1, V2). */
function unitEwrTally(Z: number[], AA: number[], U: number[], days: number) {
	let req = 0;
	let met = 0;
	let out = 0;
	let notMet = 0;
	let abs = 0;
	for (let t = 0; t < days; t++) {
		const z = Z[t]!;
		const aa = AA[t]!;
		req += z;
		met += Math.max(0, z + Math.min(aa, 0));
		out += U[t]!;
		if (aa < 0) notMet++;
		abs += Math.abs(z) + Math.abs(U[t]!);
	}
	return { req, met: Math.min(met, req), out, notMet, abs };
}

/**
 * Each unit's EWR met (summary.unitEwr, engine ≥ 1.116.0, ../network/unitEwr.ts,
 * docs/model.md §2.11c), redone from the run's own daily columns (engine ≥
 * 1.126.1, issue #973, engine-audit.md V2): one row per farm and water user,
 * each under its own id and kind, whose required, met and outflow volumes and
 * days not met are Σ Z, Σ MIN(U, Z), Σ U and the days AA < 0 of that unit's
 * `ewr_cumulative`, `ewr_shortfall` and `outflow`. Under V8 a unit's row has
 * held another unit's volumes under its own id (Maglev OSR code, V2); this is
 * what catches that in a saved run. Sums add in the same order as the code under test, so they
 * agree to the bit on a sound run; the tolerance is float noise, 1e-9 of
 * Σ|x|. A run saved before 1.116.0 has no unitEwr: nothing to check.
 */
export function checkUnitEwr(input: ModelInput, out: ModelOutput): string | null {
	const rows = out.summary.unitEwr;
	if (!rows) return null;
	const get = seriesMap(out);
	const units = input.model.nodes.filter((n) => n.kind === 'farm' || n.kind === 'user');
	if (rows.length !== units.length) return `unit EWR lists ${rows.length} farms and water users, the model has ${units.length}`;
	const seen = new Set<string>();
	for (const r of rows) {
		const w = `unit EWR ${r.nodeId}`;
		const node = units.find((n) => n.id === r.nodeId);
		if (!node || seen.has(r.nodeId)) return `${w}: not a farm or water user of the model, or listed twice`;
		seen.add(r.nodeId);
		if (r.kind !== node.kind) return `${w}: listed as kind ${r.kind}, the model has it as kind ${node.kind}`;
		const Z = get.get(`${r.nodeId}|ewr_cumulative`);
		const AA = get.get(`${r.nodeId}|ewr_shortfall`);
		const U = get.get(`${r.nodeId}|outflow`);
		if (!Z || !AA || !U) return `${w}: the run has no series to check it against`;
		const k = unitEwrTally(Z, AA, U, out.days);
		const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * k.abs + 1e-9;
		if (!close(r.requiredM3, k.req) || !close(r.metM3, k.met) || !close(r.outflowM3, k.out) || r.daysNotMet !== k.notMet)
			return `${w}: required / met / outflow / days not met ${r.requiredM3} / ${r.metM3} / ${r.outflowM3} / ${r.daysNotMet}, its own daily series give ${k.req} / ${k.met} / ${k.out} / ${k.notMet}`;
	}
	return null;
}

/** Every per-run invariant. */
export function checkInvariants(input: ModelInput, out: ModelOutput): string | null {
	return (
		checkBalance(input, out) ??
		checkWorkings(input, out) ??
		checkSoilWater(input, out) ??
		checkRunoffBalance(input, out) ??
		checkTransferLimits(input, out) ??
		checkReportTotals(input, out) ??
		checkUnitEwr(input, out) ??
		checkEwrAttribution(input, out) ??
		checkGroundwater(input, out) ??
		checkLandCover(input, out) ??
		checkEwrSplit(input, out) ??
		checkAllocations(input, out) ??
		checkOperatingRules(input, out) ??
		checkDroughtRestriction(input, out) ??
		checkSupplyAssurance(input, out)
	);
}

/**
 * Registered volumes (engine ≥ 1.18.0, issue #72, ../allocations/mode.ts,
 * docs/model.md §2.12a), on every farm and water user:
 * - an allocation cap ('cap'): a room column only for a source the unit has
 *   a volume of; within a water year the room falls by exactly the day's use
 *   (surface: supplied − groundwater to the crop; groundwater: pumped to the
 *   crop + into the dam), the day's use never exceeds it, it never goes below
 *   0, and on 1 October it starts again at the year's registered volume
 *   (recomputed here from the input's allocations), which it never exceeds;
 *   a source whose licence states conditions has an allocation_left column
 *   (engine ≥ 1.40.0), and only it: the year's volume on 1 October, falling
 *   by the day's use, never below 0, and the room is MIN(it, the day's
 *   limit); the summary's limitBound days per water year and limit follow
 *   from those columns, the use and the unit's deficit (limitBoundKind);
 * - a full allocation ('fullAllocation'): the demand factor is one number per
 *   water year, and a scaled unit's demand over the run's days of a year adds
 *   up to the volume registered for it over them (none when it had no demand);
 *   with a demand factor (engine ≥ 1.70.0) its demand before the factor × the
 *   year's factor does, the factor then cutting the registered use;
 *   the year a forecast tail starts in (summary.historyDays, engine ≥
 *   1.28.0) over its historical days, its tail days keeping that factor;
 * - no mode column in a run of another mode;
 * - RunSummary.allocations is there exactly when the input has allocations,
 *   with the mode the run used, and its per-source whole-year figures are
 *   compareAllocations of the run's own series.
 */
/**
 * A full allocation's fit (engine ≥ 1.70.0, allocations/mode.ts
 * planAllocations): unit `n`'s abstraction demand before its demand factors,
 * per run day, recomputed from the run's columns and the input: for a farm
 * (MAX(0, gross demand) − effective rain used) ÷ e + Σ its objects' month ×
 * schedule, for a water user its monthly demand; 0 before its abstraction
 * date. Null when no demand factor applies to it (the demand column is then
 * that demand × the factor), or a farm's working columns are missing.
 */
function demandBeforeFactors(input: ModelInput, n: NetworkNode, get: SeriesMap, out: ModelOutput): Float64Array | null {
	const day0 = toEpochDay(out.startDate);
	const dff = input.settings?.demandFactorFrom;
	const from = typeof dff === 'string' && isIsoDate(dff) ? demandFactorStart(dff, day0, out.days) : 0;
	if (from >= out.days || (n.demandFactor == null && n.partDemandFactor == null && !hasDatedDemandFactor(n))) return null;
	const abstractFrom = abstractionStartDay(n, day0, out.days, []);
	const wyOf = (t: number) => (monthOfEpochDay(day0 + t) + 2) % 12;
	const base = new Float64Array(out.days);
	if (n.kind === 'user') {
		const m = n.userDemandM3Day;
		for (let t = abstractFrom; t < out.days; t++) {
			const v = Number(m?.[wyOf(t)]);
			base[t] = Number.isFinite(v) && v > 0 ? v : 0;
		}
		return base;
	}
	const gross = get.get(`${n.id}|gross_demand`);
	const used = get.get(`${n.id}|effective_rain`);
	if (!gross || !used) return null;
	const e = runEfficiency(input, n);
	const objs = objectColumns(input, n, get, out);
	if (typeof objs === 'string') return null;
	for (let t = abstractFrom; t < out.days; t++) {
		let v = (Math.max(0, gross[t]!) - used[t]!) / e;
		if (objs) for (let k = 0; k < objs.monthly.length; k++) v += objs.monthly[k]![wyOf(t)]! * (objs.schedule[k] ? objs.schedule[k]![t]! : 1);
		base[t] = v;
	}
	return base;
}

/**
 * The surface take at the river intake (engine ≥ 1.82.0, docs/model.md §2.12),
 * redone from the run's own columns: `intake_take` only on a farm whose dam is
 * beside the river (a dam, 0 % of the upstream inflow to it, River to dam or a
 * top-up off-take), equal to O + offtake_to_dam − MIN(R, O + offtake_to_dam) +
 * the river water used directly + water from dams on the river (a dam rule's
 * transfer, remote_dam_in); `received_at_intake` on another unit, the water it
 * got from such dams. A run from before 1.82.0 has neither: nothing to check.
 */
function checkIntakeTake(input: ModelInput, out: ModelOutput, get: SeriesMap): string | null {
	const nodes = input.model.nodes;
	// Units measured at the intake are those with the take; whether the rule picked the right ones is checked below.
	const atIntake = new Set(nodes.filter((n) => get.has(`${n.id}|${INTAKE_SERIES.take.key}`)).map((n) => n.id));
	if (!atIntake.size) return nodes.some((n) => get.has(`${n.id}|${INTAKE_SERIES.received.key}`)) ? `${INTAKE_SERIES.received.key} in a run with no ${INTAKE_SERIES.take.key}` : null;
	const rules = farmRules(expandTransferSplits(input.model.transfers), nodes).filter((r) => !isRiverOfftake(r));
	const vol = readRuleVolumes(rules, out.days, (id, k) => get.get(`${id}|${k}`));
	if (!vol) return `${INTAKE_SERIES.take.key} in a run without its transfer rules' volumes`;
	const fromDams = (id: string, intake: boolean) => {
		const legs: ArrayLike<number>[] = rules.flatMap((r, k) => (r.toNodeId === id && canMove(r) && atIntake.has(r.fromNodeId) === intake ? [vol[k]!] : []));
		const n = nodes.find((x) => x.id === id)!;
		const rm = get.get(`${id}|${REMOTE_SERIES.in.key}`);
		if (rm && n.cropRemoteNodeId && atIntake.has(n.cropRemoteNodeId) === intake) legs.push(rm);
		return legs;
	};
	const zero = new Float64Array(out.days);
	for (const n of nodes) {
		const take = get.get(`${n.id}|${INTAKE_SERIES.take.key}`);
		const rcv = get.get(`${n.id}|${INTAKE_SERIES.received.key}`);
		if (take) {
			if (n.kind !== 'farm' || !(n.damCapacityM3 > 0) || n.pctUpstreamToDam !== 0) return `${n.id}: ${INTAKE_SERIES.take.key} on a unit whose dam isn't beside the river`;
			if (rcv) return `${n.id}: both ${INTAKE_SERIES.take.key} and ${INTAKE_SERIES.received.key}`;
			const g = (k: string) => get.get(`${n.id}|${k}`) ?? zero;
			const O = g('diverted_to_dam');
			const XD = g('offtake_to_dam');
			const R = g('spill');
			const direct = [g('river_abstraction'), g('offtake_used'), ...[...get.entries()].filter(([k]) => k.startsWith(`${n.id}|river_take@`)).map(([, v]) => v)];
			const legs = fromDams(n.id, false);
			for (let t = 0; t < out.days; t++) {
				const d = O[t]! + XD[t]!;
				let want = d - Math.min(R[t]!, d);
				for (const x of direct) want += x[t]!;
				for (const x of legs) want += x[t]!;
				if (Math.abs(take[t]! - want) > tol(Math.max(Math.abs(want), d))) return `${n.id} day ${t}: ${INTAKE_SERIES.take.key} ${take[t]} ≠ O + top-up − MIN(spill, O + top-up) + river water used + water from dams on the river = ${want}`;
			}
			continue;
		}
		const legs = fromDams(n.id, true);
		const any = legs.length > 0;
		if (!!rcv !== any) return `${n.id}: ${rcv ? 'a' : 'no'} ${INTAKE_SERIES.received.key} series for a unit ${any ? 'a dam beside the river gives water to' : 'no dam beside the river gives water to'}`;
		if (!rcv) continue;
		for (let t = 0; t < out.days; t++) {
			let want = 0;
			for (const x of legs) want += x[t]!;
			if (Math.abs(rcv[t]! - want) > tol(Math.abs(want))) return `${n.id} day ${t}: ${INTAKE_SERIES.received.key} ${rcv[t]} ≠ the water from dams beside the river ${want}`;
		}
	}
	return null;
}

export function checkAllocations(input: ModelInput, out: ModelOutput): string | null {
	const get = seriesMap(out);
	const nodes = input.model.nodes;
	const mode = resolveAllocationMode(input.settings?.allocationMode, []);
	const plan = matchAllocations(input.model.allocations, mode, nodes, []);
	const day0 = toEpochDay(out.startDate);
	const tolerance = typeof input.settings?.allocationTolerance === 'number' && input.settings.allocationTolerance >= 0 && input.settings.allocationTolerance < 1 ? input.settings.allocationTolerance : DEFAULT_ALLOCATION_TOLERANCE;
	for (let i = 0; i < nodes.length; i++) {
		const n = nodes[i]!;
		const g = (k: string) => get.get(`${n.id}|${k}`);
		const RS = g(ALLOCATION_SERIES.surfaceRoom.key);
		const RG = g(ALLOCATION_SERIES.groundwaterRoom.key);
		const KF = g(ALLOCATION_SERIES.demandFactor.key);
		const allocs = plan.byNode.get(i) ?? [];
		if (mode !== 'cap' && (RS || RG || g(ALLOCATION_SERIES.surfaceLeft.key) || g(ALLOCATION_SERIES.groundwaterLeft.key))) return `${n.id}: allocation room columns in a run whose allocation mode is ${mode}`;
		if (mode !== 'fullAllocation' && KF) return `${n.id}: an allocation demand factor in a run whose allocation mode is ${mode}`;
		if (mode === 'cap') {
			for (const [source, room] of [['surface', RS], ['groundwater', RG]] as const) {
				const budget = yearBudgets(allocs, source, day0, out.days);
				if (!!budget !== !!room) return `${n.id}: ${room ? 'an' : 'no'} allocation_room_${source} column for a unit with ${budget ? 'a' : 'no'} ${source} volume`;
				if (!budget || !room) continue;
				const G = g('supplied');
				const GW = g('groundwater_used');
				const GD = g('groundwater_to_dam');
				if (!G) return `${n.id}: supplied series missing`;
				// Surface use counts what its dam rules sent out of the catchment (engine ≥ 1.88.0, docs/engine-audit.md X1).
				const EXT = source === 'surface' ? externalSent(input, n.id, get, out.days) : null;
				const useOn = (t: number) => (source === 'surface' ? G[t]! - (GW?.[t] ?? 0) + (EXT ? EXT[t]! : 0) : (GW?.[t] ?? 0) + (GD?.[t] ?? 0));
				// The licence conditions (engine ≥ 1.37.0): the room is at most the day's limit, which the
				// input gives (0 outside the months of use, else the maximum rates × 86 400).
				const limit = dailyLimits(allocs, source, day0, out.days);
				// What is left of the year's volume (engine ≥ 1.40.0), stored only beside a limit.
				const LEFT = g(source === 'surface' ? ALLOCATION_SERIES.surfaceLeft.key : ALLOCATION_SERIES.groundwaterLeft.key);
				if (LEFT && !limit) return `${n.id}: an allocation_left_${source} column for a ${source} volume with no licence conditions`;
				const src = out.summary.allocations?.nodes.find((x) => x.nodeId === n.id)?.sources.find((x) => x.waterSource === source);
				// A run from before 1.40.0 has neither the column nor the summary's limitBound.
				if (limit && !LEFT && src?.limitBound) return `${n.id}: no allocation_left_${source} column for a ${source} volume with licence conditions`;
				if (LEFT && src && !src.limitBound) return `RunSummary.allocations for ${n.id} (${source}): no limitBound in a run with an allocation_left_${source} column`;
				const D = g('demand');
				const W = g('deficit');
				const bound = new Map<number, AllocationLimitBound>();
				const outside = outsideMonths(allocs, source, day0, out.days);
				// What is left of the year's volume. A day whose room is the licence limit hides it, so it is
				// known from the first day of a water year, or a day the limit doesn't bind (a resumed run
				// starts with the year's use before the snapshot, which the output doesn't carry).
				let left: number | null = null;
				// This water year's use on the run's capped days: what is left is at most the budget less it, whatever
				// came before the run (a resumed run's use before the snapshot is ≥ 0), so it bounds every day.
				let usedInRun = 0;
				// A water year began inside the run and its first capped day hasn't come yet: what is left is then the budget.
				let fresh = false;
				// The allocation_left value today should have: the last capped day's less its use (null until known).
				let leftWant: number | null = null;
				for (let t = 0; t < out.days; t++) {
					const where = `${n.id} day ${t}`;
					const use = useOn(t);
					const b = budget[t]!;
					const lim = limit ? limit[t]! : Infinity;
					if (t > 0 && monthOfEpochDay(day0 + t) === 10 && monthOfEpochDay(day0 + t - 1) !== 10) {
						left = null;
						leftWant = null;
						usedInRun = 0;
						fresh = true;
					}
					// A day none of the source's allocations is in force on isn't capped (engine ≥ 1.70.0): its room and
					// left columns are blank, its use is anything and doesn't count. Every other day's are numbers.
					if (b === Infinity) {
						if (!Number.isNaN(room[t]!) || (LEFT && !Number.isNaN(LEFT[t]!))) return `${where}: ${source} allocation room ${room[t]}${LEFT ? ` / left ${LEFT[t]}` : ''} on a day none of its ${source} allocations is in force, which isn't capped (blank)`;
						continue;
					}
					if (!Number.isFinite(room[t]!) || (LEFT && !Number.isFinite(LEFT[t]!))) return `${where}: ${source} allocation room ${room[t]}${LEFT ? ` / left ${LEFT[t]}` : ''} is not a number on a capped day`;
					const first = fresh;
					if (fresh) {
						left = b;
						leftWant = b;
						fresh = false;
					}
					const eps = tol(Math.max(b, Math.abs(use)));
					if (room[t]! < 0 || room[t]! > Math.min(b, lim) + eps) return `${where}: ${source} allocation room ${room[t]} outside [0, the year's registered ${b}${lim < b ? ` and the licence's ${lim} today` : ''}]`;
					if (use > room[t]! + eps) return `${where}: took ${use} of ${source} water with only ${room[t]} allowed today by its registered volume${limit ? ' and licence conditions' : ''}`;
					if (room[t]! > Math.max(0, b - usedInRun) + tol(Math.max(b, usedInRun)))
						return `${where}: ${source} allocation room ${room[t]} is more than the year's registered ${b} less the ${usedInRun} it has taken this water year`;
					if (left !== null) {
						const want = Math.min(left, lim);
						if (Math.abs(room[t]! - want) > tol(Math.max(b, left)))
							return first
								? `${where}: the ${source} allocation room starts the water year's capped days at ${room[t]}, not ${lim < b ? `the licence's ${lim} today` : `its registered ${b}`}`
								: `${where}: ${source} allocation room ${room[t]} ≠ MIN(what is left of the year's volume ${left}, the licence's ${lim} today)`;
					} else if (room[t]! < lim - tol(Math.max(b, room[t]!))) left = room[t]!;
					if (LEFT) {
						const l = LEFT[t]!;
						if (l < 0 || l > b + eps) return `${where}: what is left of the ${source} volume, ${l}, is outside [0, the year's registered ${b}]`;
						if (Math.abs(room[t]! - Math.min(l, lim)) > tol(Math.max(b, l))) return `${where}: ${source} allocation room ${room[t]} ≠ MIN(what is left ${l}, the licence's ${lim} today)`;
						if (leftWant !== null && Math.abs(l - leftWant) > tol(Math.max(b, leftWant))) return `${where}: what is left of the ${source} volume is ${l}, not ${leftWant}`;
					}
					// Whether the limit bound today, and which (engine ≥ 1.40.0): without a limit the room is what is left.
					if (src?.limitBound) {
						if (!D || !W) return `${n.id}: no demand or deficit series to check the days the licence limit bound against`;
						const kind = limitBoundKind(LEFT ? LEFT[t]! : room[t]!, lim, outside?.[t] === 1, use, D[t]!, W[t]!, b);
						if (kind) {
							const wy = waterYearOf(day0 + t);
							const y = bound.get(wy) ?? { waterYear: wy, days: 0, volumeDays: 0, rateDays: 0, monthsDays: 0 };
							y.days++;
							y[kind]++;
							bound.set(wy, y);
						}
					}
					// Today's use counts against the year (a capped day).
					usedInRun += use;
					if (left !== null) left = Math.max(0, left - use);
					leftWant = LEFT ? Math.max(0, LEFT[t]! - use) : null;
				}
				if (src?.limitBound) {
					const want = [...bound.values()];
					const got = src.limitBound;
					const same = got.length === want.length && got.every((y, k) => { const w = want[k]!; return y.waterYear === w.waterYear && y.days === w.days && y.volumeDays === w.volumeDays && y.rateDays === w.rateDays && y.monthsDays === w.monthsDays; });
					if (!same) return `RunSummary.allocations for ${n.id} (${source}): the days the licence limit bound ${JSON.stringify(got)} don't follow from the run's own columns ${JSON.stringify(want)}`;
				}
			}
		}
		if (mode === 'fullAllocation' && KF) {
			const D = g('demand');
			const abstractFrom = abstractionStartDay(n, day0, out.days, []);
			if (!D) return `${n.id}: demand series missing`;
			// Before a forecast tail (engine ≥ 1.28.0): the year it starts in is fitted on its historical days.
			const history = out.summary.historyDays ?? out.days;
			// With a demand factor (engine ≥ 1.70.0) the factor is fitted on the demand before it, and the factor then
			// cuts (or raises) the registered use: the demand before it × KF adds up to the volume, the demand column
			// doesn't. Without one, the demand column is that demand.
			const base = demandBeforeFactors(input, n, get, out);
			/** Days a..b have one factor; with it their demand adds up to the volume registered over `reg` (none without demand). */
			const span = (a: number, b: number, wy: number, reg: number): string | null => {
				let d = 0;
				for (let k = a; k <= b; k++) {
					if (KF[k] !== KF[a]) return `${n.id} day ${k}: the full-allocation demand factor changes inside water year ${wy}`;
					d += base ? base[k]! * KF[k]! : D[k]!;
				}
				const want = KF[a]! > 0 ? reg : 0;
				return Math.abs(d - want) > tol(Math.max(d, reg)) ? `${n.id}: demand${base ? ' before its demand factors × the full-allocation factor' : ''} over water year ${wy} is ${d}, not the ${want} registered for its days in the run` : null;
			};
			for (let t = 0; t < out.days; ) {
				const wy = waterYearOf(day0 + t);
				const end = toEpochDay(`${wy + 1}-10-01`) - 1;
				const last = Math.min(out.days - 1, end - day0);
				// The volume registered over days x … y the unit abstracts on (engine ≥ 1.30.0: from its abstraction date).
				const regOver = (x: number, y: number) => {
					const s = Math.max(x, abstractFrom);
					return s > y ? 0 : registeredOver(allocs, wy, day0 + s, day0 + y);
				};
				// No allocation in force on the days the year is fitted on (engine ≥ 1.70.0): the modelled demand, factor 1.
				const fitTo = t < history && last >= history ? history - 1 : last;
				const fitFrom = Math.max(t, abstractFrom);
				if (fitFrom <= fitTo && !inForceOver(allocs, day0 + fitFrom, day0 + fitTo)) {
					for (let k = t; k <= last; k++) if (KF[k] !== 1) return `${n.id} day ${k}: full-allocation demand factor ${KF[k]} in water year ${wy}, which has no allocation in force (its modelled demand, 1)`;
					t = last + 1;
					continue;
				}
				// Cut by the tail: the historical days add up on their own, and the tail days keep their factor.
				let bad = t < history && last >= history ? span(t, history - 1, wy, regOver(t, history - 1)) : span(t, last, wy, regOver(t, last));
				if (!bad && t < history && last >= history)
					for (let k = history; k <= last && !bad; k++) if (KF[k] !== KF[t]) bad = `${n.id} day ${k}: the full-allocation demand factor changes inside water year ${wy}`;
				if (bad) return bad;
				t = last + 1;
			}
		} else if (mode === 'fullAllocation' && allocs.length && (n.kind === 'farm' || n.kind === 'user')) {
			return `${n.id}: a unit with a registered volume has no full-allocation demand factor`;
		}
	}
	const intakeErr = checkIntakeTake(input, out, get);
	if (intakeErr) return intakeErr;
	const s = out.summary.allocations;
	if (!input.model.allocations?.length) return s ? 'RunSummary.allocations without allocations in the input' : null;
	if (!s) return 'RunSummary.allocations missing for an input with allocations';
	if (s.mode !== mode) return `RunSummary.allocations says mode ${s.mode}, the run used ${mode}`;
	const units = nodes.filter((n) => n.kind === 'farm' || n.kind === 'user');
	const cmp = compareAllocations({
		startDate: out.startDate,
		tolerance,
		allocations: plan.list,
		nodes: units.flatMap((n) => {
			const supplied = get.get(`${n.id}|supplied`);
			if (!supplied) return [];
			return [
				{
					nodeId: n.id,
					name: n.name,
					kind: n.kind as 'farm' | 'user',
					supplied,
					groundwater: get.get(`${n.id}|groundwater_used`) ?? null,
					groundwaterToDam: get.get(`${n.id}|groundwater_to_dam`) ?? null,
					riverAbstraction: get.get(`${n.id}|river_abstraction`) ?? null,
					riverTakes: [...get.entries()].filter(([k]) => k === `${n.id}|offtake_used` || k.startsWith(`${n.id}|river_take@`)).map(([, v]) => v),
					intakeTake: get.get(`${n.id}|${INTAKE_SERIES.take.key}`) ?? null,
					receivedAtIntake: get.get(`${n.id}|${INTAKE_SERIES.received.key}`) ?? null,
					// What its dam rules sent out of the catchment (engine ≥ 1.88.0, X1), from their own series.
					externalTransfers: externalRuleKeys(expandTransferSplits(input.model.transfers), n.id).map((k) => get.get(`${n.id}|${k}`) ?? null),
					// A unit's dam losses (engine ≥ 1.83.0): its own dam_evaporation and dam_seepage_lost columns, when it has a dam.
					...(n.kind === 'farm' && n.damCapacityM3 > 0 ? { damEvaporation: get.get(`${n.id}|dam_evaporation`) ?? null, damSeepageLost: get.get(`${n.id}|dam_seepage_lost`) ?? null } : {})
				}
			];
		})
	});
	for (const row of s.nodes) {
		const c = cmp.nodes.find((x) => x.nodeId === row.nodeId);
		if (!c) return `RunSummary.allocations lists ${row.nodeId}, which the run has no series for`;
		for (const src of row.sources) {
			const side = src.waterSource === 'surface' ? c.surface : c.groundwater;
			const close = (a: number | null, b: number | null) => (a === null || b === null ? a === b : Math.abs(a - b) <= tol(Math.max(Math.abs(a), Math.abs(b))));
			if (src.wholeYears !== side.wholeYears || src.yearsOver !== side.yearsOver || !close(src.meanModelledM3PerYear, side.meanModelledM3PerYear) || !close(src.meanRegisteredM3PerYear, side.meanRegisteredM3PerYear))
				return `RunSummary.allocations for ${row.nodeId} (${src.waterSource}) doesn't match the comparison of the run's own series`;
			if ((src.meanDamLossesM3PerYear === undefined) !== (side.meanDamLossesM3PerYear === undefined) || !close(src.meanDamLossesM3PerYear ?? null, side.meanDamLossesM3PerYear ?? null))
				return `RunSummary.allocations for ${row.nodeId} (${src.waterSource}): the dam losses don't match the run's own dam_evaporation and dam_seepage_lost`;
		}
	}
	return null;
}

/**
 * The assurance of supply (RunSummary.supplyAssurance, engine ≥ 0.32.0,
 * ../network/reliability.ts) against each demand node's own daily columns,
 * read here from the output's series, not from the path that built it
 * (engine ≥ 1.34.0, issue #192, docs/engine-audit.md V1):
 * - its reliability lists every farm and water user once, with its kind;
 * - each node's Σ demand, Σ supplied and demand days over the reporting
 *   window, overall and per water-year month, and the met days and ratios
 *   they give, are its own `demand` and `supplied` over that window;
 * - each node's stress grid and the system's (every node together) are
 *   Σ supplied ÷ Σ demand of those columns per water year × month cell.
 * - the water account's EWR rows follow from each site's own requirement
 *   and shortfall series (checkAccountEwr).
 * A V8 miscompile once gave a node another node's sums while its id stayed
 * right; this check is what catches that class of fault in a saved run.
 * Sums add in the same order as the code under test, so they agree to the
 * bit on a sound run; the tolerance is float noise, 1e-9 of Σ|x|.
 */
export function checkSupplyAssurance(input: ModelInput, out: ModelOutput): string | null {
	const sa = out.summary.supplyAssurance;
	if (!sa) return null;
	const get = seriesMap(out);
	const d0 = toEpochDay(out.startDate);
	const from = toEpochDay(sa.reportStart) - d0;
	const to = toEpochDay(sa.reportEnd) - d0;
	if (from < 0 || to >= out.days || sa.days !== to - from + 1) return `assurance window ${sa.reportStart} … ${sa.reportEnd} (${sa.days} days) is not inside the run`;
	const close = (a: number, b: number, scale: number) => Math.abs(a - b) <= 1e-9 * scale + 1e-12;
	const closeRatio = (a: number | null, b: number | null) => (a === null || b === null ? a === b : Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b)) + 1e-15);
	const col = new Uint8Array(out.days);
	const row = new Int32Array(out.days);
	const wy0 = waterYearOf(d0);
	for (let t = 0; t < out.days; t++) {
		col[t] = waterYearIndex(monthOfEpochDay(d0 + t));
		row[t] = waterYearOf(d0 + t) - wy0;
	}
	const rows = out.days > 0 ? waterYearOf(d0 + out.days - 1) - wy0 + 1 : 0;
	const demandIds = input.model.nodes.filter((n) => n.kind === 'farm' || n.kind === 'user');
	if (sa.reliability.length !== demandIds.length) return `assurance lists ${sa.reliability.length} farms and water users, the model has ${demandIds.length}`;
	const series = new Map<string, { D: number[]; G: number[] }>();
	for (const n of demandIds) {
		const D = get.get(`${n.id}|demand`);
		const G = get.get(`${n.id}|supplied`);
		if (!D || !G) return `${n.id} has no demand or supplied series for the assurance to be checked against`;
		series.set(n.id, { D, G });
	}
	const seen = new Set<string>();
	for (const r of sa.reliability) {
		const w = `assurance ${r.nodeId}`;
		const node = demandIds.find((n) => n.id === r.nodeId);
		if (!node || seen.has(r.nodeId)) return `${w}: not a farm or water user of the model, or listed twice`;
		seen.add(r.nodeId);
		if (r.kind !== node.kind) return `${w}: kind ${r.kind}, the hydrological unit is a ${node.kind}`;
		const { D, G } = series.get(r.nodeId)!;
		const k = assuranceTally(D, G, col, row, from, to, Math.max(rows, 0));
		const { dm, gm, abs, days, met, mD, mG, mAbs, mDays, mMet } = k;
		if (!close(r.demandM3, dm, abs) || !close(r.suppliedM3, gm, abs))
			return `${w}: Σ demand / supplied ${r.demandM3} / ${r.suppliedM3} over ${sa.reportStart} … ${sa.reportEnd}, but its own daily series add up to ${dm} / ${gm}`;
		if (r.demandDays !== days || r.metDays !== met) return `${w}: ${r.metDays} of ${r.demandDays} demand days met, its own daily series give ${met} of ${days}`;
		if (!closeRatio(r.volumetricReliability, dm > 0 ? gm / dm : null) || !closeRatio(r.timeReliability, days > 0 ? met / days : null)) return `${w}: reliability ratios don't follow from its sums`;
		// Failure runs: consecutive demand days not fully met, ended by a met day or a day without demand.
		const defScale = k.totalRunDef + 1;
		if (
			r.failureRuns !== k.runs ||
			r.longestFailureDays !== k.longest ||
			!closeRatio(r.meanFailureDays, k.runs > 0 ? k.totalRunDays / k.runs : null) ||
			!closeRatio(r.meanFailureDeficitM3, k.runs > 0 ? k.totalRunDef / k.runs : null) ||
			!close(r.maxFailureDeficitM3, k.maxDef, defScale)
		)
			return `${w}: failure runs ${r.failureRuns} (longest ${r.longestFailureDays} days, largest deficit ${r.maxFailureDeficitM3}), its own daily series give ${k.runs} (longest ${k.longest}, largest ${k.maxDef})`;
		// The annual measure: complete water years with demand, and those whose Σ supplied ÷ Σ demand reached the threshold.
		let wyCount = 0;
		let wyMet = 0;
		let wyPart = 0;
		for (let y = 0; y < rows; y++) {
			if (!(k.yDays[y]! > 0) || !(k.yD[y]! > 0)) continue;
			const wy = wy0 + y;
			if (k.yDays[y]! < (Date.UTC(wy + 1, 9, 1) - Date.UTC(wy, 9, 1)) / 86_400_000) {
				wyPart++;
				continue;
			}
			wyCount++;
			if (k.yG[y]! / k.yD[y]! >= sa.annualThreshold) wyMet++;
		}
		if (r.waterYears !== wyCount || (r.partWaterYears ?? 0) !== wyPart || r.waterYearsMet !== wyMet || !closeRatio(r.annualReliability, wyCount > 0 ? wyMet / wyCount : null))
			return `${w}: ${r.waterYearsMet} of ${r.waterYears} water years met (${r.partWaterYears ?? 0} part years), its own daily series give ${wyMet} of ${wyCount} (${wyPart})`;
		if (r.months.length !== 12) return `${w}: ${r.months.length} months`;
		for (let c = 0; c < 12; c++) {
			const m = r.months[c]!;
			if (!close(m.demandM3, mD[c]!, mAbs[c]!) || !close(m.suppliedM3, mG[c]!, mAbs[c]!) || m.demandDays !== mDays[c] || m.metDays !== mMet[c])
				return `${w}: water-year month ${c} doesn't add up to its own daily series (Σ demand ${m.demandM3} vs ${mD[c]}, ${m.demandDays} vs ${mDays[c]} demand days)`;
			if (!closeRatio(m.timeReliability, mDays[c]! > 0 ? mMet[c]! / mDays[c]! : null) || !closeRatio(m.volumetricReliability, mD[c]! > 0 ? mG[c]! / mD[c]! : null))
				return `${w}: water-year month ${c}'s reliability ratios don't follow from its own daily series`;
		}
	}

	// Stress grids over the whole run: per node, and the system as every node together.
	const st = sa.stress;
	if (st.waterYears.length !== rows || (rows > 0 && st.waterYears[0] !== wy0)) return `assurance stress grid: water years ${st.waterYears[0]} … ${st.waterYears.at(-1)} do not span the run`;
	const cells = () => Array.from({ length: rows }, () => new Array<number>(12).fill(0));
	const sysD = cells();
	const sysG = cells();
	const sysAbs = cells();
	const gridBad = (label: string, ratio: (number | null)[][], D: number[][], G: number[][], A: number[][]): string | null => {
		if (ratio.length !== rows) return `assurance stress grid ${label}: ${ratio.length} rows, the run has ${rows} water years`;
		for (let i = 0; i < rows; i++) {
			for (let c = 0; c < 12; c++) {
				const got = ratio[i]![c] ?? null;
				const want = D[i]![c]! > 0 ? G[i]![c]! / D[i]![c]! : null;
				// Σ supplied ÷ Σ demand: judged on the sums' own float noise.
				const ok = got === null || want === null ? got === want : Math.abs(got * D[i]![c]! - G[i]![c]!) <= 1e-9 * A[i]![c]! + 1e-12;
				if (!ok) return `assurance stress grid ${label} ${st.waterYears[i]}/${c}: ratio ${got}, its own daily series give ${want}`;
			}
		}
		return null;
	};
	// Every node's cell sums, then the system's as the sum of those per-node totals in node-id order.
	// reliability.ts (addToCells) instead keeps one running sum per cell across the nodes, day by day,
	// so the system's sums can differ from these in the last bits; the ratio is judged against Σ|x| of
	// the cell at 1e-9, far above that rounding and far below a node's worth of water.
	const perNode = new Map<string, { D: number[][]; G: number[][]; A: number[][] }>();
	for (const n of demandIds) {
		const { D, G } = series.get(n.id)!;
		const cd = cells();
		const cg = cells();
		const ca = cells();
		assuranceCells(cd, cg, ca, D, G, row, col, out.days);
		perNode.set(n.id, { D: cd, G: cg, A: ca });
	}
	for (const id of [...perNode.keys()].sort(cmpStr)) {
		const p = perNode.get(id)!;
		for (let i = 0; i < rows; i++) {
			for (let c = 0; c < 12; c++) {
				sysD[i]![c] = sysD[i]![c]! + p.D[i]![c]!;
				sysG[i]![c] = sysG[i]![c]! + p.G[i]![c]!;
				sysAbs[i]![c] = sysAbs[i]![c]! + p.A[i]![c]!;
			}
		}
	}
	if (st.nodes.length !== demandIds.length) return `assurance stress grid: ${st.nodes.length} unit grids, the model has ${demandIds.length} farms and water users`;
	for (const g of st.nodes) {
		const p = g.nodeId === null ? undefined : perNode.get(g.nodeId);
		if (!p) return `assurance stress grid for ${g.nodeId}, which is not a farm or water user of the model`;
		const bad = gridBad(g.nodeId!, g.ratio, p.D, p.G, p.A);
		if (bad) return bad;
	}
	const grid = gridBad('system', st.system.ratio, sysD, sysG, sysAbs);
	if (grid) return grid;
	return checkAccountEwr(sa.waterAccount, get, out.days);
}

/**
 * The water account's EWR rows (per water year and the run, per site) against
 * the site's own series: the requirement is the pragmatic EWR (`ewr` at the
 * outlet, `ewr_cumulative` at a gauge) or, for a rule-table site
 * (ewrSource 'ruleTable'), its `ewr_rule` on the days it has one and the
 * pragmatic EWR on the others; the shortfall is `ewr_shortfall`, or
 * `ewr_charge_shortfall` for a rule-table site. Required = Σ requirement,
 * met = Σ (requirement + MIN(shortfall, 0)), days not met = days with a
 * shortfall below 0 (engine ≥ 1.34.0, issue #192).
 */
function checkAccountEwr(wa: NonNullable<ModelOutput['summary']['supplyAssurance']>['waterAccount'], get: SeriesMap, days: number): string | null {
	const sites = wa.total.ewr;
	const rows = [...wa.years, wa.total];
	let start = 0;
	const spans = wa.years.map((y) => {
		const span = { from: start, to: start + y.days - 1 };
		start += y.days;
		return span;
	});
	if (start !== days || wa.total.days !== days) return `assurance water account: its years cover ${start} days and its total ${wa.total.days}, the run has ${days}`;
	spans.push({ from: 0, to: days - 1 });
	for (let k = 0; k < sites.length; k++) {
		const site = sites[k]!;
		const key = site.nodeId ?? 'null';
		const w = `assurance water account EWR at ${site.nodeId ?? 'the outlet'}`;
		const pragmatic = site.nodeId === null ? get.get('null|ewr') : get.get(`${key}|ewr_cumulative`);
		const rule = site.ewrSource === 'ruleTable' ? get.get(`${key}|ewr_rule`) : undefined;
		const short = get.get(site.ewrSource === 'ruleTable' ? `${key}|ewr_charge_shortfall` : `${key}|ewr_shortfall`);
		if (!pragmatic || !short || (site.ewrSource === 'ruleTable' && !rule)) return `${w}: the run has no series to check it against`;
		for (let i = 0; i < rows.length; i++) {
			const e = rows[i]!.ewr[k];
			if (!e || e.nodeId !== site.nodeId) return `${w}: ${rows[i]!.waterYear ?? 'the run'} lists its sites in another order`;
			const { from, to } = spans[i]!;
			const { req, met, abs, notMet } = accountEwrTally(rule, pragmatic, short, from, to);
			const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * abs + 1e-9;
			if (!close(e.requiredM3, req) || !close(e.metM3, met) || e.daysNotMet !== notMet)
				return `${w} in ${rows[i]!.waterYear ?? 'the run'}: required / met / days not met ${e.requiredM3} / ${e.metM3} / ${e.daysNotMet}, its own daily series give ${req} / ${met} / ${notMet}`;
		}
	}
	return null;
}

/**
 * The check's day loops, each its own function taking the series as
 * parameters: the form network/reliability.ts uses to keep clear of the V8
 * miscompile it guards against (issue #192, docs/engine-audit.md V1), so the
 * check can't fall to the same fault as the code it checks.
 */
function assuranceTally(D: number[], G: number[], col: Uint8Array, row: Int32Array, from: number, to: number, rows: number) {
	let dm = 0;
	let gm = 0;
	let abs = 0;
	let days = 0;
	let met = 0;
	const mD = new Array<number>(12).fill(0);
	const mG = new Array<number>(12).fill(0);
	const mAbs = new Array<number>(12).fill(0);
	const mDays = new Array<number>(12).fill(0);
	const mMet = new Array<number>(12).fill(0);
	const yD = new Array<number>(rows).fill(0);
	const yG = new Array<number>(rows).fill(0);
	const yDays = new Array<number>(rows).fill(0);
	let runs = 0;
	let runLen = 0;
	let runDef = 0;
	let totalRunDays = 0;
	let totalRunDef = 0;
	let longest = 0;
	let maxDef = 0;
	for (let t = from; t <= to; t++) {
		const d = D[t]!;
		const g = G[t]!;
		const c = col[t]!;
		const y = row[t]!;
		dm += d;
		gm += g;
		abs += Math.abs(d) + Math.abs(g);
		mD[c] = mD[c]! + d;
		mG[c] = mG[c]! + g;
		mAbs[c] = mAbs[c]! + Math.abs(d) + Math.abs(g);
		yD[y] = yD[y]! + d;
		yG[y] = yG[y]! + g;
		yDays[y] = yDays[y]! + 1;
		// Fully met: the deficit within 1e-9 of the demand, as reliability.ts counts it (MET_NOISE).
		const failed = d > 0 && !(d - g <= 1e-9 * d);
		if (d > 0) {
			days++;
			mDays[c] = mDays[c]! + 1;
			if (!failed) {
				met++;
				mMet[c] = mMet[c]! + 1;
			}
		}
		if (failed) {
			runLen++;
			runDef += d - g;
		} else if (runLen > 0) {
			runs++;
			totalRunDays += runLen;
			totalRunDef += runDef;
			longest = Math.max(longest, runLen);
			maxDef = Math.max(maxDef, runDef);
			runLen = 0;
			runDef = 0;
		}
	}
	if (runLen > 0) {
		runs++;
		totalRunDays += runLen;
		totalRunDef += runDef;
		longest = Math.max(longest, runLen);
		maxDef = Math.max(maxDef, runDef);
	}
	return { dm, gm, abs, days, met, mD, mG, mAbs, mDays, mMet, yD, yG, yDays, runs, totalRunDays, totalRunDef, longest, maxDef };
}

function assuranceCells(cd: number[][], cg: number[][], ca: number[][], D: number[], G: number[], row: Int32Array, col: Uint8Array, days: number): void {
	for (let t = 0; t < days; t++) {
		const i = row[t]!;
		const c = col[t]!;
		cd[i]![c] = cd[i]![c]! + D[t]!;
		cg[i]![c] = cg[i]![c]! + G[t]!;
		ca[i]![c] = ca[i]![c]! + Math.abs(D[t]!) + Math.abs(G[t]!);
	}
}

function accountEwrTally(rule: number[] | undefined, pragmatic: number[], short: number[], from: number, to: number) {
	let req = 0;
	let met = 0;
	let abs = 0;
	let notMet = 0;
	for (let t = from; t <= to; t++) {
		const rr = rule?.[t];
		const r = rr !== undefined && Number.isFinite(rr) ? rr : pragmatic[t]!;
		const sh = short[t]!;
		req += r;
		met += r + Math.min(sh, 0);
		abs += Math.abs(r) + Math.abs(sh);
		if (sh < 0) notMet++;
	}
	return { req, met, abs, notMet };
}
