// Daily network water balance — port of the b023 Element sheets (FarmTemplate
// / GaugeTemplate, formula row 17) plus [Transfers], [Fragmented flow] and
// [Fragmented EWR]. Column letters in comments are the FarmTemplate columns;
// see ./README.md for the full mapping and the workbook quirks we mirror.
// Unlike the workbook nothing is rounded: every split conserves water exactly
// (docs/engine-audit.md R1).
import { curveAreaAt, fixedReleaseRoom, passInflowTarget, releaseToday, type DamCurve, type PlanRelease } from './dam';
import { landCoverReduction, lowFlowThreshold } from './landcover';
import { groundwaterDay, startsWaterYear, unitRoom, type PlanBorehole } from './boreholes';
import { divertCapacityToday, handsOffToday, pumpsRiverToday, riverRoom, surfaceSplit, type PlanHandsOff, type PlanSupply } from './supply';
import { splitSupply, type PlanObjects } from './demandObjects';
import { hasPumpLimit, riverTakesDay, takeDayFor, type PlanRiver, type TakeDay } from './riverSource';
import { damHasFilled, PART_INDEX, restrictedObjectDemand, restrictionLevelFor, type PlanRestriction } from './restriction';
import { diversionWant, type PlanOfftake } from './offtake';
import type { PlanRemote } from './cropSupply';
import type { AllocationCap } from '../allocations/mode';
import { reachLossDay, type PlanReachLoss } from './reachLoss';
import { baseflowLossDay, type PlanBaseflow } from './baseflow';

/**
 * Relative size of float noise treated as zero in a shortfall. A difference
 * of large volumes (outflow − requirement, or a shortfall minus its upstream
 * shortfalls) that is exact in real arithmetic comes out as ±1e-16 of the
 * volumes involved; 1e-12 of them is far below anything measurable (0.01 m³
 * on a 10⁹ m³/day requirement) and far above the noise.
 */
export const SHORTFALL_NOISE = 1e-12;

/**
 * MIN(a − b, 0) with float noise reported as 0: the result is negative only
 * when it exceeds SHORTFALL_NOISE × `scale` (the largest magnitude that went
 * into a and b). Without this a residue of −4.8e-7 m³ counted as a day the
 * EWR was not met, and whether it appeared depended on the order upstream
 * values were summed in (engine review F8).
 */
export function shortfall(a: number, b: number, scale: number): number {
	const d = a - b;
	return d < -SHORTFALL_NOISE * scale ? d : 0;
}

export interface PlanNode {
	kind: 'farm' | 'gauge' | 'user';
	/**
	 * The farm's share of the catchment's natural flow and of the EWR, 0–1:
	 * from engine 1.105.0 its natural MAR share (./ewrSplit.ts, docs/model.md
	 * §2.5), which also sets its land-cover low-flow threshold (§2.5a) and its
	 * part of the senior users' claims (§2.7c). 0 for gauges and users.
	 */
	share: number;
	/**
	 * The unit's own natural runoff, m³/day (engine ≥ 1.78.0, runoff from each
	 * unit's own rain, docs/model.md §2.4h): its local inflow in place of
	 * naturalFlow × share. The land-cover threshold and the EWR still use
	 * `share`. Absent under catchment rain.
	 */
	localRunoff?: Float64Array;
	/**
	 * This dam's own open-water evaporation depth per day (mm), in place of
	 * the plan's (engine ≥ 1.117.0, A-pan per hydro unit, docs/model.md
	 * §2.3b): lake factor × its unit's A-pan for the month ÷ days in the month.
	 * Absent = the plan's lakeEvapMmDay.
	 */
	lakeEvapMmDay?: Float64Array;
	/** Share of the upstream inflow (H) that enters the dam (K); the rest passes below it (L). Engine ≥ 0.9.0 (model.md §3 Q1). */
	pctUpstreamToDam: number;
	pctRunoffToDam: number;
	divertCapacityM3Day: number;
	/**
	 * River to dam's capacity by calendar month (index 1–12, m³/day; engine ≥
	 * 1.32.0, issue #204): when present it replaces divertCapacityM3Day.
	 */
	divertM3DayByMonth?: Float64Array;
	/**
	 * The farm's hands-off flow (engine ≥ 1.32.0, ./supply.ts operatingOf,
	 * docs/model.md §2.7h): kept in the river before River to dam (O) and the
	 * river pump take anything. Absent = none.
	 */
	handsOff?: PlanHandsOff;
	/** Dam capacity (m³), as entered. */
	damCapacityM3: number;
	/**
	 * The day's capacity ÷ damCapacityM3 (engine ≥ 1.30.0, ./development.ts:
	 * sediment, an in-service date); absent = 1 every day. Dead storage, the
	 * survey curve's volumes and the dam-level triggers scale with it.
	 */
	capacityScale?: Float64Array;
	/** Storage on the day before the first simulated day. */
	initialStorageM3: number;
	/**
	 * The storage this dam starts plan.storageResetDay with, instead of the
	 * day before's (settings.damStorageReset, engine ≥ 0.46.0, issue #53 R6);
	 * absent = no reset. Used clamped to 0 … capacity.
	 */
	storageResetM3?: number;
	/**
	 * The rest of the node's state on the day before the first simulated day,
	 * for a run resumed from a model-state snapshot (engine ≥ 1.1.0,
	 * ../warmstart): the stream-depletion lag store, whether the river pump
	 * was on yesterday (the trigger rule) and each pumping unit's volume so far
	 * this water year. Absent = a fresh start (0, off, 0).
	 */
	initialDepletionStoreM3?: number;
	/** The stream-depletion deficit still owed to the river the day before (engine ≥ 1.10.0); absent = 0. */
	initialDepletionDeficitM3?: number;
	initialOnRiver?: boolean;
	initialBoreholeUsedM3?: readonly number[];
	/**
	 * allocationMode 'cap' (engine ≥ 1.18.0, ../allocations/mode.ts,
	 * docs/model.md §2.12a): per water source, the registered volume (m³) of
	 * the water year each day falls in; null = that source isn't capped.
	 * Surface use (supplied − groundwater to the crop: the dam, the river pump
	 * and off-take water used) and groundwater use (pumped to the crop and
	 * into the dam) per water year stay within it, and each day within the
	 * licence conditions' limit (engine ≥ 1.37.0: 0 outside the months of use,
	 * else the maximum rates × 86 400; `surfaceLimit`, `groundwaterLimit`).
	 * Absent = no cap.
	 */
	allocationCap?: AllocationCap;
	/** Surface and groundwater use so far this water year, the day before (a resumed run, engine ≥ 1.18.0); absent = 0. */
	initialAllocationUsedM3?: readonly [number, number];
	/**
	 * Dead storage: capacity × the dam's minimum operating level (engine ≥
	 * 0.16.0, audit Q5). Irrigation draws only the storage above it, and
	 * transfers keep at least this much in the source dam.
	 */
	deadStorageM3: number;
	/** Irrigation application efficiency e, 0 < e ≤ 1 (audit N1): abstraction demand D = F / e. */
	irrigationEfficiency: number;
	/** Share r of the water supplied G that returns to the river the same day, at most the losses' 1 − e (engine ≥ 1.71.0). */
	returnFlowFraction: number;
	/**
	 * Dam surface area when full (m²), as entered or estimated (7.2 × capacity^0.77,
	 * engine ≥ 1.63.0; capacity ÷ 3 m before); the area on a day is A = full × (Q[t−1] / capacity)^b
	 * (engine ≥ 0.16.0, audit N2). 0 for a node without a dam.
	 */
	damAreaFullM2: number;
	/** Exponent b of the area–storage relation (Liebe et al. 2005: 0.7). */
	damAreaExponent: number;
	/** Seepage per day as a fraction of the storage at the start of the day (audit N2). */
	damSeepagePerDay: number;
	/** Survey curve (WP-3.5): when present the area comes from it, not the power law. */
	damCurve?: DamCurve;
	/** Release rule (WP-3.5), before irrigation. Absent = none. */
	release?: PlanRelease;
	/** Share of the seepage returning below the dam (WP-3.5); absent = all of it. */
	seepageReturn?: number;
	/**
	 * Bed losses in the reach below this node (engine ≥ 1.75.0, ./reachLoss.ts,
	 * docs/model.md §2.6b): taken off its outflow as it is handed to the node
	 * downstream. Absent = none (and on the outlet).
	 */
	reachLoss?: PlanReachLoss;
	/**
	 * A unit's base-flow loss and gain (engine 1.86.0, ./baseflow.ts,
	 * docs/model.md §2.6b): its runoff I becomes I − MIN(loss, I) + gain
	 * before the dam/river split. Absent = neither.
	 */
	baseflow?: PlanBaseflow;
	/**
	 * The senior users' claims' share of those bed losses, m³/day (engine ≥
	 * 1.75.0, ../run.ts otherUsers): Σ over the claims crossing the reach of
	 * what their gross-up added for it. The node below receives the senior
	 * requirement less this. Absent = no claim crosses the reach.
	 */
	seniorReachLoss?: Float64Array;
	/**
	 * seniorReachLoss on the days the drought restriction cuts the Priority
	 * users with a fixed restriction % (engine 1.86.0, issue #523 B3): their
	 * claims at the restricted demand. Absent = the same every day.
	 */
	seniorReachLossCut?: Float64Array;
	/** Daily crop water requirement (F, net irrigation need); zeros for gauges; a user's own demand from the river (WP-1.33). */
	demand: Float64Array;
	/** A user's share of what it takes that returns below it the same day (WP-1.33); 0 for other kinds. */
	userReturn?: number;
	/**
	 * A senior user whose demand is fragmented to the farms upstream of it
	 * (WP-1.33): the requirement it takes out of the senior claims passing it.
	 * False for a junior user, and for a senior one with no farm share upstream.
	 */
	seniorClaimed?: boolean;
	/** A user's priority (WP-1.33): a senior user takes what reaches it; a junior one leaves the senior requirement passing it. */
	senior?: boolean;
	/**
	 * A user's river pump capacity, m³/day (engine ≥ 1.58.0, WP-3.8, docs/model.md
	 * §2.7c): the most it takes from the river in a day. Absent = no limit.
	 */
	userPumpM3Day?: number;
	/**
	 * Boreholes (WP-1.34, WP-3.9, docs/model.md §2.7d); absent = none. Its
	 * pumping units (the combined capacity and each borehole) run in the supply
	 * order of ./boreholes.ts groundwaterDay, each within its daily capacity
	 * and annual cap. Σ d × pumped enters a linear reservoir that releases
	 * `depletionAlpha` of its content each day (1 − e^(−1/k); 1 for k = 0) as
	 * depletion of the river at this node.
	 */
	borehole?: PlanBorehole;
	/**
	 * A farm's supply rule and river pump (WP-3.8, ./supply.ts, docs/model.md
	 * §2.7e); absent = the dam only (damFirst, every engine before 0.42.0).
	 * The pump takes from the flow below the dam S, above the senior users'
	 * requirement and a pass-inflow release's target, up to its capacity;
	 * run of river (rule 3) also sends all inflow and runoff below the (absent) dam.
	 */
	supply?: PlanSupply;
	/**
	 * A unit's demand objects (engine ≥ 1.7.0, ./demandObjects.ts,
	 * docs/model.md §2.7f); absent = none. Their demand adds to the crops'
	 * abstraction demand F / e; what the unit is supplied is split between
	 * crops and objects by priority class (splitSupply), and each object
	 * returns its share of its part below the unit.
	 */
	objects?: PlanObjects;
	/**
	 * The unit's river abstractions (engine ≥ 1.65.0, ./riverSource.ts,
	 * docs/model.md §2.7j): the demands (its crops, its plan objects) that
	 * draw on the river through a pump of their own, after the dam side;
	 * absent = every demand on the dam side, every engine before 1.65.0.
	 */
	river?: PlanRiver;
	/**
	 * A crop supply table that splits the crops between sources (engine ≥
	 * 1.73.0, ./cropSupply.ts, docs/model.md §2.7k): the share of the crop
	 * demand asked of the dam side. Absent = all of it, or none when the
	 * crops are on the river (`river.cropsOnRiver` without a table).
	 */
	cropDamShare?: number;
	/** The other unit's dam the crops draw a share on (engine ≥ 1.73.0, ./cropSupply.ts); absent = none. */
	remote?: PlanRemote;
	/** Each river abstraction's pool storage the day before (a resumed run, engine ≥ 1.65.0), in `river.takes` order; absent = full. */
	initialPoolM3?: readonly number[];
	/**
	 * Land cover on this farm (WP-1.35, ./landcover.ts): the shares of its
	 * runoff above and up to the low-flow threshold that it removes. Absent = none.
	 */
	landCover?: { mar: number; lowFlow: number };
	/**
	 * A farm's share of the senior users' demand below it, m³/day (WP-1.33):
	 * Σ over senior users u downstream of D_u × share / Σ upstream shares of u,
	 * the EWR's fragmentation rule (run.ts seniorClaims; the natural MAR shares
	 * from engine 1.105.0). Absent = none.
	 */
	seniorClaim?: Float64Array;
	/**
	 * seniorClaim on the days the drought restriction cuts the Priority users
	 * with a fixed restriction % (engine 1.86.0, issue #523 B3, run.ts
	 * otherUsers): their claims at the restricted demand D × (1 − cut).
	 * Absent = the same every day.
	 */
	seniorClaimCut?: Float64Array;
	/**
	 * Gross demand before effective rain, the effective rain used against it
	 * (m³/day) and the soil-water store at the end of the day (mm); only
	 * needed for workings (../demand.ts farmDailyDemand).
	 */
	grossDemand?: Float64Array;
	rainOffset?: Float64Array;
	soilWater?: Float64Array;
}

/**
 * PlanTransfer.to of a rule whose water leaves the catchment (engine ≥ 1.86.0,
 * issue #523 B5, docs/model.md §2.6): it draws on its source dam as any dam
 * rule does, but no unit receives it, so it has no room to fill.
 */
export const EXTERNAL_TO = -1;

export interface PlanTransfer {
	/** The run series key its volume is stored under (`transfer_rule@<rule id>`, engine ≥ 1.6.0, ./transferSeries.ts); absent for a rule that can never move water. */
	seriesKey?: string;
	from: number;
	/** The receiving node, or EXTERNAL_TO: out of the catchment (engine ≥ 1.86.0). */
	to: number;
	/** activeMonth[m] for calendar month m (1–12). */
	activeMonth: Uint8Array;
	/** Source storage kept back: dam capacity × MAX(min storage %, the dam's minimum operating level). */
	reserveM3: number;
	/** Most that can move in one day (m³), by calendar month (index 1–12): the month's rate × 86 400, capped by the daily cap (./transferRates.ts). */
	maxDailyM3: Float64Array;
	/**
	 * Lower moves first (engine ≥ 0.16.0, audit Q18). Rules of equal priority
	 * share the water pro rata, so the list order never matters.
	 */
	priority: number;
}

export interface NetworkPlan {
	days: number;
	nodes: PlanNode[];
	order: Int32Array;
	/**
	 * upstream[i] = nodes draining directly into node i, in a fixed order
	 * (runModel uses node-id order) so sums over them don't depend on how the
	 * nodes are listed.
	 */
	upstream: Int32Array[];
	transfers: PlanTransfer[];
	/**
	 * River off-takes (engine ≥ 1.14.0, ./offtake.ts, docs/model.md §2.6a):
	 * taken from the flow leaving the source unit today, delivered to the
	 * destination, which `order` puts after its source. Absent = none.
	 */
	offtakes?: PlanOfftake[];
	/** Calendar month (1–12) of each day. */
	month: Uint8Array;
	/** Catchment natural flow, m³/day. */
	naturalFlow: Float64Array;
	/** Unfragmented pragmatic EWR at the outflow, m³/day. */
	ewr: Float64Array;
	/**
	 * Open-water evaporation depth per day (mm): lake factor × A-pan for the
	 * month ÷ days in the month (engine ≥ 0.16.0, audit N2). Absent = none.
	 */
	lakeEvapMmDay?: Float64Array;
	/** Rain falling on a dam's surface per day (mm): the day's rain before any threshold (audit N2). Absent = none. */
	damRainMm?: Float64Array;
	/** The run day the dams with a storageResetM3 start from it (engine ≥ 0.46.0); absent = none. */
	storageResetDay?: number;
	/**
	 * The drought restriction rule (engine ≥ 1.54.0, WP-3.8, ./restriction.ts,
	 * docs/model.md §2.7i); absent = off. Decided at the start of a review day
	 * from the farm dams' storage then (after any storage reset, before the
	 * transfers), so a day's level never reads a later day.
	 */
	restriction?: PlanRestriction;
	/**
	 * The land-cover low-flow threshold to use (m³/day), pinned from the run a
	 * snapshot was captured from (engine ≥ 1.1.0, ../warmstart); absent = the
	 * natural flow's own Q75 over this run's historical days.
	 */
	lowFlowThresholdM3Day?: number;
	/**
	 * The run's historical days, before a forecast tail (engine ≥ 1.28.0,
	 * ../forecastTail.ts); absent = every day. The Q75 above reads only these.
	 */
	historyDays?: number;
	/**
	 * A run resumed part-way through a record (engine ≥ 1.1.0): the calendar
	 * month of the day before its first day, so day 0 starts a water year (and
	 * clears the boreholes' annual volumes) only when it is 1 October.
	 */
	continued?: { monthBefore: number };
}

/** Per-node daily results. Gauges fill inflowUpstream/outflow/ewrCumulative/ewrShortfall only. */
export interface NodeResult {
	/** Abstraction demand D = F / e (engine ≥ 0.16.0, audit N1). */
	demand: Float64Array;
	/** Crop water requirement F (net irrigation need). */
	cropRequirement: Float64Array;
	supplied: Float64Array; // G
	inflowUpstream: Float64Array; // H
	runoff: Float64Array; // I
	transfer: Float64Array; // J
	storage: Float64Array; // Q
	spill: Float64Array; // R
	outflow: Float64Array; // U
	deficit: Float64Array; // W
	ewr: Float64Array; // Y
	ewrCumulative: Float64Array; // Z
	ewrShortfall: Float64Array; // AA
	ewrShortfallIncremental: Float64Array; // AB
	/**
	 * The senior users' requirement still to pass below this node (WP-1.33):
	 * Zs = own senior claim + Σ upstream Zs, less a senior user's own demand.
	 * All zeros without senior users.
	 */
	seniorRequirement: Float64Array;
	/** A user's return below it, r × supplied (WP-1.33); zeros for farms (theirs is a working column) and gauges. */
	userReturn: Float64Array;
	/** Groundwater pumped to the crop or user (WP-1.34), part of `supplied`. Zeros without boreholes. */
	groundwater: Float64Array;
	/** Groundwater pumped into the farm dam (WP-3.9), not part of `supplied`. Zeros without dam-target boreholes. */
	groundwaterToDam: Float64Array;
	/** What each of the node's pumping units pumped per day (WP-3.9), in `borehole.units` order; absent without boreholes. */
	boreholePumped?: Float64Array[];
	/**
	 * allocationMode 'cap' (engine ≥ 1.18.0): what each capped source may
	 * still take this water year, at the start of each day (m³): the year's
	 * registered volume less its use so far. null for a source without a cap;
	 * absent on a node without one.
	 */
	allocationRoom?: { surface: Float64Array | null; groundwater: Float64Array | null };
	/**
	 * allocationMode 'cap' with licence conditions (engine ≥ 1.40.0): what is
	 * left of each capped source's water-year volume at the start of each day
	 * (m³), before the day's limit; the room is MIN(this, the limit). null for
	 * a source without a limit (its room is what is left); absent on a node
	 * with no limit on either source.
	 */
	allocationLeft?: { surface: Float64Array | null; groundwater: Float64Array | null };
	/**
	 * allocationMode 'cap' (engine ≥ 1.126.3): each capped source's use counted
	 * against its water-year volume, the run's own counter as it stood when the
	 * year closed (on a 1 October, before it was cleared, or at the end of the
	 * run), one value per water year the run touches, in order (m³). A resumed
	 * run's first year includes the use before the snapshot, as the cap counted
	 * it. What the summary's `capReached` reads (../run.ts capYears): summed
	 * again from the daily columns the use can leave this counter by the
	 * rounding of a day's two or three additions. null for a source without a
	 * cap; absent on a node without one.
	 */
	allocationYearUsed?: { surface: Float64Array | null; groundwater: Float64Array | null };
	/**
	 * Pumped from the river below the dam (WP-3.8), part of `supplied`; absent without a supply rule that can pump from the river.
	 * On an other water user with a pump capacity (engine ≥ 1.58.0): what it took from the river (supplied − groundwater),
	 * for its summary only (run.ts publishes no river_abstraction series for a user).
	 */
	riverAbstraction?: Float64Array;
	/**
	 * An other water user with a pump capacity (engine ≥ 1.58.0, docs/model.md
	 * §2.7c): the demand the pump left unmet although the river (within its
	 * priority and allocation room) had it, m³/day; ≤ deficit. Absent otherwise.
	 */
	pumpLimited?: Float64Array;
	/**
	 * The unit's abstraction demand after the drought restriction (engine ≥
	 * 1.54.0, docs/model.md §2.7i): what its sources are asked for, ≤ demand.
	 * `demand` and `deficit` stay the unrestricted demand's, so a cut shows as
	 * a shortfall. Absent without the rule, on gauges and other users, and on
	 * a unit the rule doesn't cut (settings.droughtRestriction.nodeIds).
	 */
	restrictedDemand?: Float64Array;
	/** What each demand object was supplied (engine ≥ 1.7.0), in `objects` order, part of `supplied`; absent without demand objects. */
	objectSupplied?: Float64Array[];
	/**
	 * The unit's river abstractions (engine ≥ 1.65.0, docs/model.md §2.7j), in
	 * `river.takes` order: what each pumped (part of `supplied`) and, with a
	 * pool, the pool's storage at the end of the day (null without one; a pool
	 * is storage only from engine 1.86.0, so it has no evaporation), and with a pump capacity the demand the pump left unmet
	 * although the water was there (engine ≥ 1.66.0; null without a capacity),
	 * and what each was asked for after the drought restriction less what it
	 * pumped (`short`, engine ≥ 1.111.0; got + short = that demand).
	 * Absent on a unit without a river-sourced demand.
	 */
	riverTakes?: { got: Float64Array[]; pool: (Float64Array | null)[]; pumpLimited: (Float64Array | null)[]; short: Float64Array[] };
	/** Supplied to the crops from another unit's dam (engine ≥ 1.73.0, docs/model.md §2.7k), part of `supplied`; absent on a unit without a remote share. */
	remoteIn?: Float64Array;
	/** Given from this unit's dam to other units' crops (engine ≥ 1.73.0), out of its storage; absent on a unit no remote share draws on. */
	remoteOut?: Float64Array;
	/** Delivered by river off-takes into this unit (engine ≥ 1.14.0), after conveyance losses; absent on a unit no off-take reaches. */
	offtakeIn?: Float64Array;
	/** Taken by river off-takes from the flow leaving this unit (engine ≥ 1.14.0), before losses; absent on a unit no off-take draws on. */
	offtakeOut?: Float64Array;
	/**
	 * River off-takes' conveyance losses seeping back to the river below this
	 * farm (engine ≥ 1.42.0), part of its outflow; absent on a unit no
	 * off-take returns seepage to.
	 */
	offtakeReturn?: Float64Array;
	/**
	 * The storage reset's step (engine ≥ 0.46.0): on the reset day, the
	 * storage set − the storage the day before left (m³, + added / − taken);
	 * 0 on every other day. Absent on a dam without a reset.
	 */
	storageSet?: Float64Array;
	/** Stream depletion taken from the node's outflow (WP-1.34), after the clamp. */
	depletion: Float64Array;
	/**
	 * The stream-depletion deficit at the end of the day (engine ≥ 1.10.0, m³):
	 * depletion that fell due while the river had no flow left at the node,
	 * carried over and taken off the first flow there. Never dropped.
	 */
	depletionDeficit: Float64Array;
	/** Depletion still to come at the end of the day: the lag reservoir's content (m³). */
	depletionStore: Float64Array;
	/** Natural runoff land cover removed before the farm got it (WP-1.35); I = natural × share − this. */
	landCoverReduction: Float64Array;
	/**
	 * Lost into the river bed in the reach below this node (engine ≥ 1.75.0,
	 * docs/model.md §2.6b): the node downstream receives outflow − this.
	 * Absent on a node without bed losses.
	 */
	reachLoss?: Float64Array;
	/** A unit's base-flow loss, MIN(loss, I) (engine 1.86.0, ./baseflow.ts); absent without one. */
	baseflowLoss?: Float64Array;
	/** A unit's base-flow gain (engine 1.86.0); absent without one. */
	baseflowGain?: Float64Array;
}

/**
 * Today's stream depletion at a node (WP-1.34): Σ d × pumping (`depleting`) enters the lag
 * reservoir and α of its content falls due. What is owed is yesterday's
 * deficit plus today's due; the river gives at most what flows out of the node
 * (`flow`), and the rest stays owed as the deficit, taken off the first flow
 * that returns (engine ≥ 1.10.0; before it, the rest was dropped). Writes the
 * node's depletion columns and returns the depletion taken.
 */
function deplete(node: PlanNode, r: NodeResult, t: number, depleting: number, flow: number): number {
	const b = node.borehole;
	if (!b) return 0;
	const store = (t === 0 ? (node.initialDepletionStoreM3 ?? 0) : r.depletionStore[t - 1]!) + depleting;
	const due = b.depletionAlpha * store;
	const owed = (t === 0 ? (node.initialDepletionDeficitM3 ?? 0) : r.depletionDeficit[t - 1]!) + due;
	const taken = Math.min(owed, Math.max(flow, 0));
	r.depletionStore[t] = store - due;
	r.depletion[t] = taken;
	r.depletionDeficit[t] = owed - taken;
	return taken;
}

/**
 * A farm's intermediate columns (model.md §2.7), recorded only when asked
 * (simulateNetwork(plan, { workings: true })) so calibration's thousands of
 * runs don't pay for them. They let a user redo any day by hand.
 */
export interface FarmWorkings {
	grossDemand: Float64Array; // before effective rain
	rainOffset: Float64Array; // effective rain used: MIN(soil store + today's effective rain, gross)
	soilWater: Float64Array; // soil-water store at the end of the day (mm)
	upstreamToDam: Float64Array; // K
	upstreamBelowDam: Float64Array; // L
	runoffToDam: Float64Array; // M
	runoffBelowDam: Float64Array; // N
	divertedToDam: Float64Array; // O
	interimStorage: Float64Array; // P
	belowDamNotDiverted: Float64Array; // S
	returnFlow: Float64Array; // T = β·(1 − e)·G
	/** Dam surface area at the start of the day (m²), audit N2. */
	damArea: Float64Array;
	/** Open-water evaporation from the dam, after the clamp (m³/day). */
	damEvaporation: Float64Array;
	/** Rain falling on the dam's surface (m³/day). */
	rainOnDam: Float64Array;
	/** Seepage out of the dam, after the clamp (m³/day); it joins the outflow U. */
	damSeepage: Float64Array;
	/** The part of the seepage lost from the catchment (WP-3.5); the rest joins U. */
	damSeepageLost: Float64Array;
	/** Released below the dam before irrigation (WP-3.5); it joins U. */
	damRelease: Float64Array;
	/** V, signed: (H + I + J + rain on dam) − (G − T) − evaporation − (Q[t] − Q[t−1]) − U. Float noise only. */
	balanceResidual: Float64Array;
	/**
	 * Flow kept out of the dam so the senior users' requirement passes below
	 * it (WP-1.33): the cut in O, then in K and M, that makes S ≥ MIN(Zs, H + I).
	 */
	passedForSenior: Float64Array;
	/**
	 * River off-take water delivered here (engine ≥ 1.14.0): the part that
	 * met the demand directly and the part that went into the dam (the rest
	 * flowed on in U). Only on a unit an off-take reaches.
	 */
	offtakeUsed?: Float64Array;
	offtakeToDam?: Float64Array;
}

/** The network's day-to-day state at the start of a day, per node (simulateNetwork's `captureAt`, engine ≥ 1.1.0). */
export interface NetworkState {
	/** Dam storage the day before (before any storage reset that day). */
	storageM3: Float64Array;
	depletionStoreM3: Float64Array;
	/** The stream-depletion deficit the day before (engine ≥ 1.10.0). */
	depletionDeficitM3: Float64Array;
	/** 1 = the river pump was on the day before. */
	onRiver: Uint8Array;
	/** Each river abstraction's pool storage the day before (engine ≥ 1.65.0), in `river.takes` order (0 without a pool); null on a unit without river abstractions. */
	poolStorageM3: (number[] | null)[];
	/** Each pumping unit's volume so far this water year (before a 1 October clears it); null without boreholes. */
	boreholeUsedM3: (number[] | null)[];
	/** Surface and groundwater use so far this water year under an allocation cap (before a 1 October clears it); null without a cap. */
	allocationUsedM3: ([number, number] | null)[];
	/** The drought restriction level each node held the day before (engine ≥ 1.54.0); all 0 without the rule. */
	restrictionLevels: number[];
	/** Whether the rule's EWR trigger site failed the day before (engine ≥ 1.54.0); false without one. */
	restrictionEwrFailed: boolean;
	/** The dams still filling, left out of the reviews (engine ≥ 1.70.0, PlanRestriction.filling): 1 per node; all 0 without the rule. */
	restrictionFilling: number[];
}

export interface NetworkResult {
	nodes: NodeResult[];
	/** The state at the start of day `captureAt`, when asked. */
	captured?: NetworkState;
	/** Per node when simulated with { workings: true } (gauges get none). */
	workings?: (FarmWorkings | null)[];
	/** Volume moved by each transfer per day (m³). */
	transfers: Float64Array[];
	/** Volume each river off-take took per day (m³, before conveyance losses), in plan.offtakes order; absent without off-takes. */
	offtakes?: Float64Array[];
	/**
	 * The drought restriction level in force each day (engine ≥ 1.54.0; 0 =
	 * none): the one level under a shared basis, the deepest any unit was at
	 * under 'own'; absent without the rule.
	 */
	restrictionLevel?: Uint8Array;
	/** Under the 'own' basis, each unit's level each day (node order; null for a unit the rule doesn't cut). */
	restrictionUnitLevel?: (Uint8Array | null)[];
	/**
	 * The level the Priority users with a fixed restriction % were at each day
	 * (engine 1.86.0, issue #523 B3; one for all of them: the shared level, or
	 * the EWR trigger's under 'own'); absent when no user has one.
	 */
	restrictionUserLevel?: Uint8Array;
	/** Days a review found the EWR trigger's site failed the day before (engine ≥ 1.54.0); 1 = yes. */
	restrictionEwrFailed?: Uint8Array;
	/**
	 * First filling (engine ≥ 1.70.0): per node, the run day a dam filling at
	 * the start of the run first counted in the reviews, -1 when it never did,
	 * -2 for a node that wasn't filling. Absent when no dam was filling.
	 */
	restrictionJoined?: Int32Array;
}

function allocNode(days: number): NodeResult {
	const f = () => new Float64Array(days);
	return {
		demand: f(),
		cropRequirement: f(),
		supplied: f(),
		inflowUpstream: f(),
		runoff: f(),
		transfer: f(),
		storage: f(),
		spill: f(),
		outflow: f(),
		deficit: f(),
		ewr: f(),
		ewrCumulative: f(),
		ewrShortfall: f(),
		ewrShortfallIncremental: f(),
		seniorRequirement: f(),
		userReturn: f(),
		groundwater: f(),
		groundwaterToDam: f(),
		depletion: f(),
		depletionDeficit: f(),
		depletionStore: f(),
		landCoverReduction: f()
	};
}

function allocWorkings(node: PlanNode, days: number): FarmWorkings {
	const f = () => new Float64Array(days);
	return {
		grossDemand: node.grossDemand ?? node.demand,
		rainOffset: node.rainOffset ?? f(),
		soilWater: node.soilWater ?? f(),
		upstreamToDam: f(),
		upstreamBelowDam: f(),
		runoffToDam: f(),
		runoffBelowDam: f(),
		divertedToDam: f(),
		interimStorage: f(),
		belowDamNotDiverted: f(),
		returnFlow: f(),
		damArea: f(),
		damEvaporation: f(),
		rainOnDam: f(),
		damSeepage: f(),
		damSeepageLost: f(),
		damRelease: f(),
		balanceResidual: f(),
		passedForSenior: f()
	};
}

/** A dam's capacity factor on day t (./development.ts); 1 for a dam whose capacity doesn't change. */
const capacityK = (n: PlanNode, t: number): number => (n.capacityScale ? n.capacityScale[t]! : 1);

/**
 * A dam's surface area, rain on it, open-water evaporation and seepage today
 * (audit N2), all from yesterday's storage and before any cap: the routing
 * caps evaporation and seepage at what is in the dam once today's transfer
 * has landed, and the transfer room (N4) counts them as they are. Zero for a
 * node without a dam or an empty one.
 *
 * With b > 1 evaporation is also at most (1 − seepage) × Q[t−1] / b (engine
 * 0.21.1). The daily step applies the start-of-day surface to the whole day,
 * and when the surface grows faster than the volume (A ∝ Q^b, b > 1) a day's
 * evaporation of more than 1/b of the dam makes Q[t−1] − E − Sp fall as
 * Q[t−1] rises: a fuller dam ended the day with less water (149 m³ all
 * evaporated while 144 m³ kept 3 m³, fuzz seed 15979), which the real
 * process, a dam evaporating as its surface shrinks, never does. The cap is
 * the largest loss for which the step keeps that order; it is a limiter, not
 * physics, and never binds for b ≤ 1, where the clamped step already keeps
 * it (docs/model.md §2.7a).
 */
function damDay(node: PlanNode, qPrev: number, t: number, planLakeEvapMmDay: Float64Array | undefined, damRainMm: Float64Array | undefined): { A: number; Pd: number; E: number; Sp: number } {
	const lakeEvapMmDay = node.lakeEvapMmDay ?? planLakeEvapMmDay;
	const k = capacityK(node, t);
	const cap = node.damCapacityM3 * k;
	if (!(cap > 0 && qPrev > 0)) return { A: 0, Pd: 0, E: 0, Sp: 0 };
	if (node.damCurve) {
		// Survey curve (WP-3.5): area linear in volume between rows. The limiter
		// above generalises to the curve's local exponent b = Q·A′/A: while it
		// exceeds 1, evaporation is at most (1 − seepage) × A / A′. A dam whose
		// capacity changes (engine ≥ 1.30.0) reads the curve with its volumes × k.
		const c = curveAreaAt(node.damCurve, k === 1 ? qPrev : qPrev / k);
		const A = c.area;
		const slope = k === 1 ? c.slope : c.slope / k;
		const s = node.damSeepagePerDay;
		const E = lakeEvapMmDay ? (lakeEvapMmDay[t]! * A) / 1000 : 0;
		return {
			A,
			Pd: damRainMm ? (damRainMm[t]! * A) / 1000 : 0,
			E: A > 0 && qPrev * slope > A ? Math.min(E, ((1 - s) * A) / slope) : E,
			Sp: s * qPrev
		};
	}
	const b = node.damAreaExponent;
	const A = node.damAreaFullM2 * Math.pow(Math.min(qPrev / cap, 1), b);
	const s = node.damSeepagePerDay;
	const E = lakeEvapMmDay ? (lakeEvapMmDay[t]! * A) / 1000 : 0;
	return {
		A,
		Pd: damRainMm ? (damRainMm[t]! * A) / 1000 : 0,
		E: b > 1 ? Math.min(E, ((1 - s) * qPrev) / b) : E,
		Sp: s * qPrev
	};
}

/**
 * A source's room today under an allocation cap: the water year's registered
 * volume less the use so far, never below 0, and at most the licence
 * conditions' limit today (engine ≥ 1.37.0). Infinity without a cap.
 */
function capRoom(budget: Float64Array | null, limit: Float64Array | null | undefined, used: number, t: number): number {
	if (!budget) return Infinity;
	const left = Math.max(0, budget[t]! - used);
	return limit ? Math.min(left, limit[t]!) : left;
}

/**
 * Add a day's surface and groundwater use to a capped node's use so far this
 * water year, each only on a day its source is capped (engine ≥ 1.70.0, #90
 * Q24): use on a day no allocation of the source is in force doesn't count
 * against the year's volume.
 */
function countUse(c: AllocationCap, used: Float64Array, t: number, surface: number, groundwater: number): void {
	if (c.surface && c.surface[t]! < Infinity) used[0]! += surface;
	if (c.groundwater && c.groundwater[t]! < Infinity) used[1]! += groundwater;
}

/**
 * Keep every capped node's use so far this water year as year `k` of the run
 * (NodeResult.allocationYearUsed): called as a water year closes, before the
 * counters are cleared, and once after the last day.
 */
function keepYearUse(res: readonly NodeResult[], used: readonly (Float64Array | null)[], k: number): void {
	for (let i = 0; i < used.length; i++) {
		const u = used[i];
		const y = res[i]!.allocationYearUsed;
		if (!u || !y) continue;
		if (y.surface) y.surface[k] = u[0]!;
		if (y.groundwater) y.groundwater[k] = u[1]!;
	}
}

/**
 * What a node may still take today under an allocation cap (engine ≥ 1.18.0):
 * [surface, groundwater], each capRoom; Infinity for a source (or a node)
 * without a cap. Records the room in the node's allocation_room columns, and
 * what is left of the year's volume in its allocation_left ones (a source with
 * a limit, engine ≥ 1.40.0). A day the source isn't capped, none of
 * its allocations being in force (budget Infinity, engine ≥ 1.70.0), leaves
 * both columns blank (NaN): there is no number to show.
 */
function allocationRoom(node: PlanNode, r: NodeResult, used: Float64Array | null, t: number): [number, number] {
	const c = node.allocationCap;
	if (!c || !used) return [Infinity, Infinity];
	const room = r.allocationRoom!;
	const left = r.allocationLeft;
	let s = Infinity;
	let g = Infinity;
	if (c.surface) {
		s = capRoom(c.surface, c.surfaceLimit, used[0]!, t);
		const on = c.surface[t]! < Infinity;
		room.surface![t] = on ? s : NaN;
		if (left?.surface) left.surface[t] = on ? Math.max(0, c.surface[t]! - used[0]!) : NaN;
	}
	if (c.groundwater) {
		g = capRoom(c.groundwater, c.groundwaterLimit, used[1]!, t);
		const on = c.groundwater[t]! < Infinity;
		room.groundwater![t] = on ? g : NaN;
		if (left?.groundwater) left.groundwater[t] = on ? Math.max(0, c.groundwater[t]! - used[1]!) : NaN;
	}
	return [s, g];
}

/**
 * The most a transfer's destination draws from its dam today for its demand
 * `D` (the transfer room, audit N4; engine ≥ 1.31.0, issue #200): `D` less
 * what its primary direct boreholes pump first (each unit's room today, a
 * dam-target one too on a day its dam has no capacity,
 * together within the groundwater allocation room), capped at the surface
 * allocation room. Both are known before the transfers are settled, and the
 * bound holds whatever else supplies part of `D` later in the day: off-take
 * water and a river-first pump depend on today's river flow, which isn't known
 * yet, so they are not taken off (docs/model.md §2.6). `used` and `alloc` are
 * the node's volumes so far this water year (null without boreholes or a cap).
 */
export function damDrawBound(node: PlanNode, D: number, used: Float64Array | null, alloc: Float64Array | null, t: number): number {
	let primary = 0;
	const b = node.borehole;
	if (b && used) {
		// On a day the dam has no capacity a dam-target unit pumps direct (./boreholes.ts groundwaterDay).
		const noDam = !(node.damCapacityM3 * capacityK(node, t) > 0);
		for (let k = 0; k < b.units.length; k++) {
			const u = b.units[k]!;
			if ((!u.toDam || noDam) && u.mode === 1) primary += unitRoom(u, used[k]!);
		}
	}
	const c = node.allocationCap;
	let s = Infinity;
	if (c && alloc) {
		if (c.groundwater) primary = Math.min(primary, capRoom(c.groundwater, c.groundwaterLimit, alloc[1]!, t));
		if (c.surface) s = capRoom(c.surface, c.surfaceLimit, alloc[0]!, t);
	}
	return Math.min(Math.max(0, D - primary), s);
}

/** A unit's dam-side share of its crop demand: the table's dam share, else all of it, or none for crops on the river (engine ≥ 1.73.0). */
const damShareOf = (n: PlanNode): number => (n.cropDamShare !== undefined ? n.cropDamShare : n.river?.cropsOnRiver ? 0 : 1);

/** The share `s` of a unit's crop abstraction demand F / e: exactly F / e at 1 and 0 at 0, so a unit without a table runs to the bit as before. */
const cropAskOf = (n: PlanNode, s: number, F: number): number => (s === 1 ? F / n.irrigationEfficiency : s === 0 ? 0 : (s * F) / n.irrigationEfficiency);

export function simulateNetwork(plan: NetworkPlan, opts: { workings?: boolean; captureAt?: number } = {}): NetworkResult {
	const { days, nodes, order, upstream, transfers, month, naturalFlow, ewr, lakeEvapMmDay, damRainMm } = plan;
	const res = nodes.map((n, i) => {
		const r = allocNode(days);
		if (n.borehole) r.boreholePumped = n.borehole.units.map(() => new Float64Array(days));
		if (n.supply) r.riverAbstraction = new Float64Array(days);
		if (n.userPumpM3Day !== undefined) {
			r.riverAbstraction = new Float64Array(days);
			r.pumpLimited = new Float64Array(days);
		}
		if (plan.restriction?.inScope[i] || (plan.restriction?.userCut?.[i] ?? 0) > 0) r.restrictedDemand = new Float64Array(days);
		if (n.reachLoss) r.reachLoss = new Float64Array(days);
		if (n.baseflow?.loses) r.baseflowLoss = new Float64Array(days);
		if (n.baseflow?.gains) r.baseflowGain = new Float64Array(days);
		if (n.objects) r.objectSupplied = n.objects.ids.map(() => new Float64Array(days));
		if (n.river) {
			const tk = n.river.takes;
			r.riverTakes = {
				got: tk.map(() => new Float64Array(days)),
				pool: tk.map((x) => (x.pool ? new Float64Array(days) : null)),
				pumpLimited: tk.map((x) => (hasPumpLimit(x) ? new Float64Array(days) : null)),
				short: tk.map(() => new Float64Array(days))
			};
		}
		if (n.remote) r.remoteIn = new Float64Array(days);
		if (nodes.some((m) => m.remote?.from === i)) r.remoteOut = new Float64Array(days);
		if (plan.offtakes?.some((o) => o.to === i)) r.offtakeIn = new Float64Array(days);
		if (plan.offtakes?.some((o) => o.from === i)) r.offtakeOut = new Float64Array(days);
		if (plan.offtakes?.some((o) => o.lossReturn > 0 && o.returnAt === i)) r.offtakeReturn = new Float64Array(days);
		if (n.storageResetM3 !== undefined && plan.storageResetDay !== undefined) r.storageSet = new Float64Array(days);
		if (n.allocationCap) r.allocationRoom = { surface: n.allocationCap.surface ? new Float64Array(days) : null, groundwater: n.allocationCap.groundwater ? new Float64Array(days) : null };
		// What is left of the year's volume, beside the room, for a source whose licence states conditions (engine ≥ 1.40.0).
		if (n.allocationCap && ((n.allocationCap.surface && n.allocationCap.surfaceLimit) || (n.allocationCap.groundwater && n.allocationCap.groundwaterLimit))) {
			const c = n.allocationCap;
			r.allocationLeft = { surface: c.surface && c.surfaceLimit ? new Float64Array(days) : null, groundwater: c.groundwater && c.groundwaterLimit ? new Float64Array(days) : null };
		}
		return r;
	});
	// The storage reset (engine ≥ 0.46.0, settings.damStorageReset): the day, −1 = none.
	const resetDay = plan.storageResetDay ?? -1;
	/** Node i's storage at the start of day t: the day before's, or on the reset day the storage set. */
	const startStorage = (i: number, t: number): number => {
		const n = nodes[i]!;
		if (t === resetDay && n.storageResetM3 !== undefined) return Math.min(Math.max(n.storageResetM3, 0), n.damCapacityM3 * capacityK(n, t));
		return t === 0 ? n.initialStorageM3 : res[i]!.storage[t - 1]!;
	};
	// Whether each farm under the trigger rule (WP-3.8) pumped from the river yesterday.
	const onRiver = Uint8Array.from(nodes, (n) => (n.initialOnRiver ? 1 : 0));
	// Each pumping unit's volume so far this water year (WP-3.9 annual caps).
	const bhUsed = nodes.map((n) => {
		if (!n.borehole) return null;
		const u = new Float64Array(n.borehole.units.length);
		const init = n.initialBoreholeUsedM3;
		if (init) {
			if (init.length !== u.length) throw new Error(`a hydrological unit's saved borehole volumes have ${init.length} units, its plan ${u.length}`);
			u.set(init);
		}
		return u;
	});
	// Each capped node's surface and groundwater use so far this water year (allocationMode 'cap', engine ≥ 1.18.0).
	const allocUsed = nodes.map((n) => (n.allocationCap ? Float64Array.from(n.initialAllocationUsedM3 ?? [0, 0]) : null));
	// River abstractions (engine ≥ 1.65.0, ./riverSource.ts, docs/model.md §2.7j): each pool's storage (full at the
	// start of a fresh run), and the dam side's view of the unit's objects, the river-sourced ones' demand zeroed, so
	// splitSupply shares the dam side's supply among the dam-sourced demands only. The view's total is the dam side's.
	const poolQ = nodes.map((n) => {
		if (!n.river) return null;
		const tk = n.river.takes;
		const init = n.initialPoolM3;
		if (init && init.length !== tk.length) throw new Error(`a hydrological unit's saved pool storage has ${init.length} abstractions, its plan ${tk.length}`);
		return Float64Array.from(tk, (x, a) => (x.pool ? Math.min(Math.max(init ? init[a]! : x.pool.capM3, 0), x.pool.capM3) : 0));
	});
	const zeros = nodes.some((n) => n.river) ? new Float64Array(days) : null;
	const damView = (n: PlanNode, po: PlanObjects): PlanObjects => ({ ...po, demand: po.demand.map((d, k) => (n.river!.objOnRiver[k] ? zeros! : d)), total: new Float64Array(days) });
	const damObjs = nodes.map((n) => {
		if (!n.river || !n.objects) return null;
		const v = damView(n, n.objects);
		for (let k = 0; k < v.demand.length; k++) if (!n.river.objOnRiver[k]) for (let t = 0; t < days; t++) v.total[t]! += v.demand[k]![t]!;
		return v;
	});
	// Each unit's dam-side demand today (what its sources are asked for, after the drought restriction's cut), set at the start of the day.
	// A unit whose dam side is asked for part of its demand: river abstractions (engine ≥ 1.65.0), or a crop supply
	// table that sends part of the crops elsewhere (engine ≥ 1.73.0).
	const split = Uint8Array.from(nodes, (n) => (n.river || n.cropDamShare !== undefined ? 1 : 0));
	const damD = split.includes(1) ? new Float64Array(nodes.length) : null;
	// The crop supply table's remote share (engine ≥ 1.73.0, ./cropSupply.ts): what each unit asks of its other unit's
	// dam today (set at the start of the day) and what it got (set in the supplying unit's step, before this unit's),
	// and each supplying unit's receivers, in the order planRemoteSupply accepted them (their ids' order, §6).
	const rmAsk = new Float64Array(nodes.length);
	const rmGot = new Float64Array(nodes.length);
	const rmInto: (Int32Array | null)[] = nodes.map((_, i) => {
		const ks = nodes.flatMap((n, k) => (n.remote?.from === i ? [k] : [])).sort((a, b) => nodes[a]!.remote!.rank - nodes[b]!.remote!.rank);
		return ks.length ? Int32Array.from(ks) : null;
	});
	const takeDay: (TakeDay | null)[] = nodes.map((n) => (n.river ? takeDayFor(n.river.takes.length) : null));
	const takeWant = nodes.map((n) => (n.river ? new Float64Array(n.river.takes.length) : null));
	// Each abstraction's supply level: the unit's supply order (§2.7f, engine ≥ 1.64.0: class, then rank within
	// 'first' and 'last'), the crops with 'shared'; a unit without objects has the crops' level alone.
	const takeLevel = nodes.map((n) => (n.river ? Uint8Array.from(n.river.takes, (x) => (x.obj < 0 ? (n.objects ? n.objects.cropLevel : 0) : n.objects!.tier[x.obj]!)) : null));
	const takeLevels = nodes.map((n) => (n.objects ? n.objects.levels : 1));
	// The drought restriction (engine ≥ 1.54.0, ./restriction.ts, docs/model.md §2.7i): the level held, each
	// day's level, and each unit's demand after today's cut: its abstraction demand, the crop requirement and
	// a view of its demand objects' demand (what splitSupply reads), filled at the start of each day.
	const rp = plan.restriction;
	// The level each unit holds (0 for a unit the rule doesn't cut) and, under a shared basis, the one decided.
	const lv = rp ? Uint8Array.from(nodes, (_, i) => (rp.initialLevels ? rp.initialLevels[i]! : 0)) : null;
	// First filling (engine ≥ 1.70.0, docs/model.md §2.7i): the dams still filling (reviews read with and without them, the milder applies), and the day each joined.
	const filling = rp?.filling?.some((x) => x) ? Uint8Array.from(rp.filling) : null;
	const joined = filling ? Int32Array.from(filling, (f) => (f ? -1 : -2)) : null;
	const firstIn = rp ? rp.inScope.indexOf(1) : -1;
	const levelOut = rp ? new Uint8Array(days) : null;
	const unitOut = rp && !rp.shared ? nodes.map((_, i) => (rp.inScope[i] ? new Uint8Array(days) : null)) : null;
	const ewrOut = rp && rp.ewrSite >= 0 ? new Uint8Array(days) : null;
	// The Priority users with a fixed restriction % (engine 1.86.0, issue #523 B3): one level for all of them each day.
	const userCut = rp?.userCut;
	const firstUser = userCut ? userCut.findIndex((c) => c > 0) : -1;
	const userOut = firstUser >= 0 ? new Uint8Array(days) : null;
	// The levels held, under a name the node loop's own `lv` (the off-take levels) doesn't shadow.
	const heldLevels = lv;
	const rD = rp ? new Float64Array(nodes.length) : null;
	const rF = rp ? new Float64Array(nodes.length) : null;
	const rObjs = rp ? nodes.map((n) => (n.kind === 'farm' && n.objects ? { ...n.objects, demand: n.objects.demand.map(() => new Float64Array(days)), total: new Float64Array(days) } : null)) : null;
	const rPart = rp ? nodes.map((n) => (n.objects ? Uint8Array.from(n.objects.category, (c) => PART_INDEX[c]) : null)) : null;
	// The restricted objects' dam-side view (engine ≥ 1.65.0): its total is filled each day with the cut demands.
	const rDamObjs = rp ? nodes.map((n, i) => (n.river && rObjs![i] ? damView(n, rObjs![i]!) : null)) : null;
	/** The level of the dams `dams` on day t: their storage at the start of the day as a share of their capacity that day. */
	const storageLevel = (dams: ArrayLike<number>, t: number): number => {
		// With dams still filling (engine ≥ 1.70.0, docs/model.md §2.7i) the level is read twice, the filling dams all
		// left out and all counted, and the milder applies: a filling dam's empty capacity never deepens a review,
		// and the water it already holds is never thrown away.
		let q = 0;
		let c = 0;
		let qAll = 0;
		let cAll = 0;
		let any = false;
		for (let k = 0; k < dams.length; k++) {
			const i = dams[k]!;
			const cap = nodes[i]!.damCapacityM3 * capacityK(nodes[i]!, t);
			if (!(cap > 0)) continue;
			const s = startStorage(i, t);
			qAll += s;
			cAll += cap;
			if (filling?.[i]) {
				any = true;
				continue;
			}
			q += s;
			c += cap;
		}
		const out = c > 0 ? restrictionLevelFor(q / c, rp!.thresholds) : 0;
		if (!any) return out;
		return Math.min(out, restrictionLevelFor(qAll / cAll, rp!.thresholds));
	};
	/** Whether the EWR trigger's site failed on the day before t (known at the start of day t). */
	const ewrFailedBefore = (t: number): boolean => {
		if (!rp || rp.ewrSite < 0) return false;
		if (t === 0) return rp.initialEwrFailed === true;
		if (!rp.ewrAtOutlet) return res[rp.ewrSite]!.ewrShortfall[t - 1]! < 0;
		// The catchment's EWR at the outlet, as run.ts's ewr_shortfall column: the outflow against the whole EWR.
		const q = res[rp.ewrSite]!.outflow[t - 1]!;
		const e = ewr[t - 1]!;
		return shortfall(q, e, Math.max(q, e)) < 0;
	};
	/** Decide every unit's level on day t (a review, or a fresh run's first day). */
	const decide = (t: number) => {
		const failed = ewrFailedBefore(t);
		if (ewrOut && failed) ewrOut[t] = 1;
		const ewr = failed ? rp!.ewrLevel : 0;
		const shared = rp!.shared ? Math.max(storageLevel(rp!.dams, t), ewr) : 0;
		for (let i = 0; i < nodes.length; i++) {
			if (!rp!.inScope[i]) continue;
			const own = rp!.ownDam[i]!;
			lv![i] = rp!.shared ? shared : Math.max(own >= 0 ? storageLevel([own], t) : 0, ewr);
		}
		// A Priority user with a fixed restriction % (engine 1.86.0) is at the shared level, or under 'own' (it has no
		// dam to read) at the EWR trigger's alone, as a unit without a dam is.
		if (userCut) for (let i = 0; i < nodes.length; i++) if (userCut[i]! > 0) lv![i] = rp!.shared ? shared : ewr;
	};
	/** Unit i's demand today after the level's cuts: writes rF, rObjs and returns D = F′ / e + Σ objects′. */
	const restrictDay = (i: number, t: number): number => {
		const n = nodes[i]!;
		const cuts = rp!.cut[lv![i]!]!;
		const cc = cuts[PART_INDEX.crops]!;
		const F = cc > 0 ? n.demand[t]! * (1 - cc) : n.demand[t]!;
		rF![i] = F;
		const o = n.objects;
		const v = rObjs![i];
		if (!o || !v) return F / n.irrigationEfficiency;
		const part = rPart![i]!;
		let tot = 0;
		for (let k = 0; k < o.ids.length; k++) {
			const d = restrictedObjectDemand(o.demand[k]![t]!, cuts[part[k]!]!, o.floor[k]!);
			v.demand[k]![t] = d;
			tot += d;
		}
		v.total[t] = tot;
		return F / n.irrigationEfficiency + tot;
	};
	// A resumed run's day 0 starts a water year only on 1 October (engine ≥ 1.1.0).
	const startsYear = (t: number) => (t === 0 && plan.continued ? month[0] === 10 && plan.continued.monthBefore !== 10 : startsWaterYear(month, t));
	// The water years the run touches (a year closes on each 1 October after day 0), for each capped source's
	// use at the close of each (NodeResult.allocationYearUsed), and the one being run.
	let allocYears = 1;
	for (let t = 1; t < days; t++) if (startsWaterYear(month, t)) allocYears++;
	for (let i = 0; i < nodes.length; i++) {
		const c = nodes[i]!.allocationCap;
		if (c) res[i]!.allocationYearUsed = { surface: c.surface ? new Float64Array(allocYears) : null, groundwater: c.groundwater ? new Float64Array(allocYears) : null };
	}
	let allocYear = 0;
	let captured: NetworkState | undefined;
	const capture = (t: number): NetworkState => ({
		storageM3: Float64Array.from(nodes, (n, i) => (t === 0 ? n.initialStorageM3 : res[i]!.storage[t - 1]!)),
		depletionStoreM3: Float64Array.from(nodes, (n, i) => (t === 0 ? (n.initialDepletionStoreM3 ?? 0) : res[i]!.depletionStore[t - 1]!)),
		depletionDeficitM3: Float64Array.from(nodes, (n, i) => (t === 0 ? (n.initialDepletionDeficitM3 ?? 0) : res[i]!.depletionDeficit[t - 1]!)),
		onRiver: onRiver.slice(),
		poolStorageM3: poolQ.map((q) => (q ? Array.from(q) : null)),
		boreholeUsedM3: bhUsed.map((u) => (u ? Array.from(u) : null)),
		allocationUsedM3: allocUsed.map((u) => (u ? [u[0]!, u[1]!] : null)),
		// Captured before the day's decision: the levels the day before held, and whether the trigger's site failed that day.
		restrictionLevels: lv ? Array.from(lv) : [],
		restrictionEwrFailed: ewrFailedBefore(t),
		restrictionFilling: filling ? Array.from(filling) : rp ? nodes.map(() => 0) : []
	});
	const work = opts.workings
		? nodes.map((n, i) => {
				if (n.kind !== 'farm') return null;
				const w = allocWorkings(n, days);
				if (res[i]!.offtakeIn) {
					w.offtakeUsed = new Float64Array(days);
					w.offtakeToDam = new Float64Array(days);
				}
				return w;
			})
		: null;
	// River off-takes (engine ≥ 1.14.0, ./offtake.ts): each source's rules by priority, lowest first.
	const offtakes = plan.offtakes ?? [];
	const otVol = offtakes.map(() => new Float64Array(days));
	const otLevels: (number[][] | null)[] = nodes.map((_, i) => {
		const mine = offtakes.flatMap((o, k) => (o.from === i ? [k] : []));
		if (!mine.length) return null;
		return [...new Set(mine.map((k) => offtakes[k]!.priority))].sort((a, b) => a - b).map((p) => mine.filter((k) => offtakes[k]!.priority === p));
	});
	// What each rule delivered today (after losses) and the share of its losses seeping back to the river (engine
	// ≥ 1.42.0), kept per rule and summed at the destination (and the return unit) in the rules' id order, the
	// order of `offtakes`, so a unit fed by several sources gets the same sums however the nodes are listed
	// (docs/model.md §6, the ordering rule). Each demand-sized rule's share of its destination's need.
	const otGot = new Float64Array(offtakes.length);
	const otRetV = new Float64Array(offtakes.length);
	const otInto: (Int32Array | null)[] = nodes.map((_, i) => {
		const ks = offtakes.flatMap((o, k) => (o.to === i ? [k] : []));
		return ks.length ? Int32Array.from(ks) : null;
	});
	const otRetAt: (Int32Array | null)[] = nodes.map((_, i) => {
		const ks = offtakes.flatMap((o, k) => (o.lossReturn > 0 && o.returnAt === i ? [k] : []));
		return ks.length ? Int32Array.from(ks) : null;
	});
	const otShare = new Float64Array(offtakes.length);
	const otWant = new Float64Array(offtakes.length);
	// Step-3-style bands for one priority's rules at a source (audit N6 applied to off-takes): each rule's keep today, the active rules.
	const otKeep = new Float64Array(offtakes.length);
	const otLeft = new Float64Array(offtakes.length);
	const otAct = new Int32Array(offtakes.length);
	const otCapInto = new Float64Array(nodes.length);
	// The natural flow at each node today (engine ≥ 1.113.0): its own natural runoff and every node's above it, before
	// any use. Only a diversion-curve off-take reading the natural flow (docs/model.md §2.6a) needs it.
	const natAt = offtakes.some((o) => o.curves?.some((c) => c?.natural)) ? new Float64Array(nodes.length) : null;
	// The pieces of each split rule sized to its destinations' need (engine ≥ 1.114.0, ./transferSplits.ts): they
	// ask their share of the sum of what their destinations need, so the split holds whatever each needs.
	const otGroupOf = new Map<string, number[]>();
	offtakes.forEach((o, k) => {
		if (!o.split || o.sizing !== 0) return;
		const g = otGroupOf.get(o.split.of);
		if (g) g.push(k);
		else otGroupOf.set(o.split.of, [k]);
	});
	const otGroups = [...otGroupOf.values()];
	const trOut = transfers.map(() => new Float64Array(days));
	// A rule out of the catchment (EXTERNAL_TO, engine ≥ 1.86.0) settles into an extra receiver slot after the
	// nodes, one per source unit (XS + its index). Water pumped out of the catchment is its source unit's surface
	// use (engine-audit.md X1, decided 2026-10-12): the slot's room is the source's surface allocation room today
	// (endless without a cap, so then only its source dam and its own limit hold it back), so the rules out of one
	// source share that room pro rata, as the rules into one dam share its room.
	const XS = nodes.length;
	const toSlot = Int32Array.from(transfers, (tr) => (tr.to === EXTERNAL_TO ? XS + tr.from : tr.to));
	const anyExternal = transfers.some((tr) => tr.to === EXTERNAL_TO);
	const jToday = new Float64Array(2 * nodes.length);
	// Volume already committed today by earlier transfers from each source dam,
	// and already scheduled into each destination.
	const drawnToday = new Float64Array(nodes.length);
	const intoToday = new Float64Array(2 * nodes.length);
	// What each unit's rules out of the catchment have sent today (engine-audit.md X1): its surface use, counted
	// against its allocation cap with the rest of its use today.
	const extToday = new Float64Array(nodes.length);
	// Transfer rules by priority, lowest first (audit Q18).
	const levels = [...new Set(transfers.map((tr) => tr.priority))].sort((a, b) => a - b).map((p) => transfers.flatMap((tr, k) => (tr.priority === p ? [k] : [])));
	const want = new Float64Array(transfers.length);
	const sumBy = new Float64Array(2 * nodes.length);
	// Each level's rules grouped by source, highest reserve first (ties in rule order), for step 3 below.
	// A dam's rules share one capacity factor, so the reserves keep this order every day.
	const levelSources = levels.map((level) =>
		[...new Set(level.map((k) => transfers[k]!.from))].map((from) => {
			const rules = level.filter((k) => transfers[k]!.from === from).sort((a, b) => transfers[b]!.reserveM3 - transfers[a]!.reserveM3 || a - b);
			return { from, rules: Int32Array.from(rules) };
		})
	);
	const left = new Float64Array(transfers.length);
	const given = new Float64Array(transfers.length);
	const act = new Int32Array(transfers.length);
	// The rounds of proportional rationing (engine ≥ 1.70.0): what each rule still asks, each receiver's room
	// left and whether it is full, and what each source has given this priority so far.
	const rem = new Float64Array(transfers.length);
	const roomLeft = new Float64Array(2 * nodes.length);
	const roomFull = new Uint8Array(2 * nodes.length);
	// A receiver's room left after an earlier priority today (engine ≥ 1.114.0): carried to the next priority
	// rather than worked out again from its storage less what came in, which is the same number but for the float
	// noise of the subtraction, and a receiver an earlier priority filled exactly could then show 1e-14 of room
	// and draw band shares from its rules' sources it can never take (verify/ dense-55).
	const roomCarry = new Float64Array(nodes.length);
	const roomCarried = new Uint8Array(nodes.length);
	const srcTaken = new Float64Array(nodes.length);
	// The receiving nodes of each priority (the outside slots apart).
	const levelDests = levels.map((level) => Int32Array.from(new Set(level.flatMap((k) => (toSlot[k]! >= XS ? [] : [toSlot[k]!])))));
	// The units each priority sends out of the catchment from: each one's outside slot gets its room per priority.
	const levelExt = levels.map((level) => Int32Array.from(new Set(level.flatMap((k) => (toSlot[k]! >= XS ? [transfers[k]!.from] : [])))));

	// Land cover (WP-1.35): the catchment's low-flow threshold, natural flow exceeded 75 % of the days.
	const qLow = !nodes.some((n) => n.landCover) ? 0 : plan.lowFlowThresholdM3Day !== undefined ? plan.lowFlowThresholdM3Day : lowFlowThreshold(naturalFlow.subarray(0, Math.min(days, plan.historyDays ?? days)));

	for (let t = 0; t < days; t++) {
		if (t === opts.captureAt) captured = capture(t);
		if (t === resetDay) {
			for (let i = 0; i < nodes.length; i++) {
				const r = res[i]!;
				if (r.storageSet) r.storageSet[t] = startStorage(i, t) - (t === 0 ? nodes[i]!.initialStorageM3 : r.storage[t - 1]!);
			}
		}
		// The drought restriction (engine ≥ 1.54.0): a review decides the level from the storage at the start of the
		// day (a fresh run's first day too, when the latest date before it is a review), a lift ends it; then each
		// unit's demand after its cuts, before the transfers, whose room reads it.
		if (rp) {
			// A filling dam joins the reviews from the first day it starts at its fill share (every day, not only
			// review days, so a review reads it from the day it has filled whenever that was).
			if (filling)
				for (let i = 0; i < nodes.length; i++)
					if (filling[i] && damHasFilled(startStorage(i, t), nodes[i]!.damCapacityM3 * capacityK(nodes[i]!, t), rp.fillShare)) {
						filling[i] = 0;
						joined![i] = t;
					}
			const e = rp.event[t]!;
			if (e === 1 || (t === 0 && e === 0 && rp.initialLevels === undefined && rp.startDecides)) decide(t);
			else if (e === 2) lv!.fill(0);
			if (rp.shared) levelOut![t] = lv![firstIn]!;
			else {
				let deepest = 0;
				for (let i = 0; i < nodes.length; i++) {
					const u = unitOut![i];
					if (!u) continue;
					u[t] = lv![i]!;
					if (lv![i]! > deepest) deepest = lv![i]!;
				}
				levelOut![t] = deepest;
			}
			for (let i = 0; i < nodes.length; i++) if (nodes[i]!.kind === 'farm') rD![i] = restrictDay(i, t);
			if (userOut) userOut[t] = lv![firstUser]!;
		}
		// Whether the Priority users with a fixed restriction % are cut today (engine 1.86.0): their level cuts some part
		// of a unit's demand (a watch level, every cut 0 %, restricts nobody; engine-audit.md P2). The farms upstream then
		// pass their claims at the restricted demand.
		const usersCut = userOut !== null && rp!.cutsDemand[userOut[t]!]! > 0;
		// The dam-side demand of each unit with river abstractions (engine ≥ 1.65.0): its dam-sourced demands only,
		// after the restriction's cut when the rule is on.
		// A crop supply table's dam share (engine ≥ 1.73.0) asks the dam side for that share of the crops only.
		if (damD) {
			for (let i = 0; i < nodes.length; i++) {
				if (!split[i]) continue;
				const n = nodes[i]!;
				const crop = cropAskOf(n, damShareOf(n), rF ? rF[i]! : n.demand[t]!);
				let obj = 0;
				const v = rDamObjs?.[i];
				if (!n.river) {
					if (n.objects) obj = rObjs?.[i] ? rObjs[i]!.total[t]! : n.objects.total[t]!;
				} else if (v) {
					for (let k = 0; k < v.demand.length; k++) if (!n.river.objOnRiver[k]) obj += v.demand[k]![t]!;
					v.total[t] = obj;
				} else if (damObjs[i]) obj = damObjs[i]!.total[t]!;
				damD[i] = crop + obj;
			}
		}
		// Annual borehole caps (WP-3.9) and allocation caps run per water year, October to September.
		// Cleared before the transfers, whose room reads them (issue #200).
		if (startsYear(t)) {
			if (t > 0) keepYearUse(res, allocUsed, allocYear++);
			for (const u of bhUsed) u?.fill(0);
			for (const u of allocUsed) u?.fill(0);
		}
		// What each unit asks of another unit's dam today (engine ≥ 1.73.0, docs/model.md §2.7k): the remote share of
		// its crop demand after the restriction's cut, up to the pipe's capacity and, under an allocation cap, the
		// unit's surface room at the start of the day (the remote water is the unit's first surface use, as off-take
		// water is), all known before any unit runs.
		for (let i = 0; i < nodes.length; i++) {
			const n = nodes[i]!;
			const x = n.remote;
			if (!x) continue;
			let ask = Math.min(cropAskOf(n, x.share, rF ? rF[i]! : n.demand[t]!), x.capM3Day);
			const c = n.allocationCap;
			if (c?.surface) ask = Math.min(ask, capRoom(c.surface, c.surfaceLimit, allocUsed[i]![0]!, t));
			rmAsk[i] = ask > 0 ? ask : 0;
			rmGot[i] = 0;
		}
		// [Transfers] "Draw from dam": uses the storage at the end of the
		// previous day (Q, row N-1), so all transfers are settled before any farm
		// irrigates, the source's own irrigation included (quirk Q3: the source
		// doesn't irrigate first). Each rule moves
		//   v = MAX(0, MIN(source free, destination room, max daily))
		// with source free = Q_src[t−1] − drawn today − reserve and destination
		// room = cap_dst − (Q_dst[t−1] + rain on it − evaporation − seepage)
		// + the most its dam can be drawn today (damDrawBound: D_dst[t] less
		// what its primary boreholes supply first, within an allocation cap;
		// engine ≥ 1.31.0, issue #200) + a fixed release's floor (engine ≥
		// 1.29.0) − scheduled into it today, so a transfer never pumps into a
		// full dam only to spill, and one to a farm with no dam still serves its
		// demand (audit N4). (Engine ≥ 1.70.0: the fixed release in full, and the rules of a priority rationed
		// in proportion in rounds, below.) The dam's own gains and losses today (N2) count:
		// they follow yesterday's storage alone, so they are known before the
		// transfer, and a room that ignored them left a leaking dam short of
		// its demand by a fixed volume while the source had water to spare,
		// which a larger demand would have hidden (engine 0.19.0; fuzz seed
		// 921, "doubling crop areas raised the supply fraction"). Rules run by priority,
		// lowest first (Q18); within a priority, rules into one destination share
		// its room and rules from one source share its free water, each pro rata
		// to its own limit and each only above its own reserve (engine 1.36.0,
		// audit N6, step 3 below), so the result never depends on the list order.
		jToday.fill(0);
		roomCarried.fill(0);
		drawnToday.fill(0);
		intoToday.fill(0);
		if (anyExternal) extToday.fill(0);
		const prevQ = (n: number) => startStorage(n, t);
		for (let li = 0; li < levels.length; li++) {
			const level = levels[li]!;
			// Each receiver's room today, once per destination of this priority.
			const dests = levelDests[li]!;
			for (let a = 0; a < dests.length; a++) {
				const d = dests[a]!;
				const dst = nodes[d]!;
				const q = prevQ(d);
				const loss = damDay(dst, q, t, lakeEvapMmDay, damRainMm);
				// Today's demand D: the crops' abstraction plus any demand objects' (engine ≥ 1.7.0).
				// After the drought restriction's cut (engine ≥ 1.54.0), when the rule is on.
				// A unit with river abstractions (engine ≥ 1.65.0): its dam side's demand only, as the dam serves no other.
				const dstD = split[d] ? damD![d]! : rD ? rD[d]! : dst.objects ? dst.demand[t]! / dst.irrigationEfficiency + dst.objects.total[t]! : dst.demand[t]! / dst.irrigationEfficiency;
				const qStart = q + loss.Pd - loss.E - loss.Sp;
				const draw = damDrawBound(dst, dstD, bhUsed[d]!, allocUsed[d]!, t);
				// A fixed release (WP-3.5) leaves the dam today whatever flows in (engine ≥ 1.29.0): the room
				// counts MIN(amount, outlet) in full (engine ≥ 1.70.0, issue #90 Q26; ./dam.ts fixedReleaseRoom).
				// The water moved in arrives before the release, so either the release is all of it and its
				// room leaves again, or it is cut to the water above dead storage and the dam ends there:
				// either way the dam isn't overfilled. The day's capacity (engine ≥ 1.30.0: sediment, an
				// in-service date); a dam with no capacity today is no dam: it releases nothing.
				const kd = capacityK(dst, t);
				const rel = dst.damCapacityM3 * kd > 0 ? fixedReleaseRoom(dst.release, month[t]!) : 0;
				roomLeft[d] = roomCarried[d] ? roomCarry[d]! : Math.max(0, dst.damCapacityM3 * kd - qStart + draw + rel - intoToday[d]!);
				roomFull[d] = roomLeft[d]! > 0 ? 0 : 1;
			}
			// The outside slot of each unit sending out of the catchment at this priority (engine-audit.md X1): the
			// unit's surface allocation room today, less a remote share it asked for (its first surface use, already
			// bounded by that room) and what its lower priorities sent out today; endless without a surface cap.
			const ext = levelExt[li]!;
			for (let a = 0; a < ext.length; a++) {
				const s = ext[a]!;
				const c = nodes[s]!.allocationCap;
				let room = Infinity;
				if (c?.surface) {
					room = capRoom(c.surface, c.surfaceLimit, allocUsed[s]![0]!, t);
					if (nodes[s]!.remote) room -= rmAsk[s]!;
					room = Math.max(0, room - extToday[s]!);
				}
				roomLeft[XS + s] = room;
				roomFull[XS + s] = room > 0 ? 0 : 1;
			}
			for (const sx of levelSources[li]!) srcTaken[sx.from] = 0;
			// What each active rule still asks: its daily limit (engine ≥ 1.70.0, issue #90 Q25: never first cut to
			// its source's free water or its receiver's room, so a rule split into several asks the same total).
			// A rule with no rate this month is not active (engine 1.36.0).
			for (const k of level) {
				const tr = transfers[k]!;
				rem[k] = tr.activeMonth[month[t]!] && tr.maxDailyM3[month[t]!]! > 0 ? tr.maxDailyM3[month[t]!]! : 0;
				want[k] = 0;
			}
			// Proportional rationing in rounds (engine ≥ 1.70.0, docs/model.md §2.6): (1) each source shares its
			// water among its rules still asking, in bands at their reserves, pro rata to what each asks; (2) each
			// receiver's room is shared among the rules into it pro rata to what their sources gave them, and a
			// receiver whose rules were given more than its room is full; (3) room a rule couldn't fill (its source
			// was short) is offered again: the rules into a receiver that isn't full ask again for what they still
			// want, from what their sources have left. A round frees source water only by filling a receiver, and
			// a full receiver's rules ask nothing more, so this ends within one round more than the receivers. Every
			// step shares in proportion, so a rule split into several gets the same total, and the order of the
			// list never matters.
			for (;;) {
				// 1. At each source, its water above each rule's own reserve (engine 1.36.0, audit N6): the water
				// between two successive reserves (highest first; the top band starts at the storage left to this
				// priority) is shared, pro rata to what each still asks, by the rules whose reserve is at or below it,
				// so no rule draws below its own reserve and a rule that asks nothing never lowers another's.
				for (const { from, rules } of levelSources[li]!) {
					let n = 0;
					for (let j = 0; j < rules.length; j++) {
						const k = rules[j]!;
						given[k] = 0;
						if (rem[k]! > 0 && !roomFull[toSlot[k]!]) {
							act[n++] = k;
							left[k] = rem[k]!;
						}
					}
					if (n === 0) continue;
					const K = capacityK(nodes[from]!, t);
					let top = prevQ(from) - drawnToday[from]! - srcTaken[from]!;
					for (let j = 0; j < n; ) {
						const r = transfers[act[j]!]!.reserveM3;
						const floor = r * K;
						const band = Math.max(0, top - floor);
						// The rules allowed into this band: this reserve and every lower one (j onward).
						let total = 0;
						for (let a = j; a < n; a++) total += left[act[a]!]!;
						if (total > band) {
							for (let a = j; a < n; a++) {
								const k = act[a]!;
								const got = (left[k]! * band) / total;
								given[k] = given[k]! + got;
								left[k] = left[k]! - got;
							}
						} else {
							// Every rule allowed here gets all it still asks: no lower band is needed.
							for (let a = j; a < n; a++) {
								const k = act[a]!;
								given[k] = given[k]! + left[k]!;
							}
							break;
						}
						if (top > floor) top = floor;
						while (j < n && transfers[act[j]!]!.reserveM3 === r) j++;
					}
				}
				// 2. Each receiver's room, pro rata to what the sources gave.
				sumBy.fill(0);
				for (const k of level) if (rem[k]! > 0 && !roomFull[toSlot[k]!]) sumBy[toSlot[k]!]! += given[k]!;
				let filled = false;
				for (const k of level) {
					const tr = transfers[k]!;
					const to = toSlot[k]!;
					if (!(rem[k]! > 0) || roomFull[to]) continue;
					const total = sumBy[to]!;
					const room = roomLeft[to]!;
					let x = total > room ? (given[k]! * room) / total : given[k]!;
					// The shares of a band can add up one ulp past the water they split, and the rounds add them up:
					// a source never gives more than it still holds (rules in the level's order, ids).
					const still = prevQ(tr.from) - drawnToday[tr.from]! - srcTaken[tr.from]!;
					if (x > still) x = Math.max(0, still);
					want[k] = want[k]! + x;
					rem[k] = rem[k]! - x;
					srcTaken[tr.from] = srcTaken[tr.from]! + x;
				}
				for (let a = 0; a < dests.length; a++) {
					const d = dests[a]!;
					if (roomFull[d]) continue;
					if (sumBy[d]! > roomLeft[d]!) {
						roomLeft[d] = 0;
						roomFull[d] = 1;
						filled = true;
					} else roomLeft[d] = roomLeft[d]! - sumBy[d]!;
				}
				// An outside slot fills like a receiver when its source's surface room is shared out (endless: never).
				for (let a = 0; a < ext.length; a++) {
					const d = XS + ext[a]!;
					if (roomFull[d]) continue;
					if (sumBy[d]! > roomLeft[d]!) {
						roomLeft[d] = 0;
						roomFull[d] = 1;
						filled = true;
					} else roomLeft[d] = roomLeft[d]! - sumBy[d]!;
				}
				// 3. Only a receiver filling this round can have left water at a source unused: offer it again.
				if (!filled) break;
			}
			// 4. Move the water.
			for (const k of level) {
				const tr = transfers[k]!;
				const v = want[k]!;
				trOut[k]![t] = v;
				drawnToday[tr.from]! += v;
				// Out of the catchment (engine ≥ 1.86.0): it leaves the source's dam like any rule, into the outside slot,
				// and is the source unit's surface use today (engine-audit.md X1).
				intoToday[toSlot[k]!]! += v;
				jToday[toSlot[k]!]! += v;
				jToday[tr.from]! -= v;
				if (toSlot[k]! >= XS) extToday[tr.from]! += v;
			}
			// What room each receiver has left for the next priority (none once full).
			for (let a = 0; a < dests.length; a++) {
				const d = dests[a]!;
				roomCarry[d] = roomFull[d] ? 0 : roomLeft[d]!;
				roomCarried[d] = 1;
			}
		}

		// River off-takes sized to their destination's need (sizing 'demand'): its demand today, plus its
		// dam's room for a rule that tops it up, split between the rules into it pro rata to their capacity
		// today, so the split never depends on which source is simulated first.
		if (offtakes.length) {
			otGot.fill(0);
			otRetV.fill(0);
			otCapInto.fill(0);
			for (const o of offtakes) if (o.sizing === 0) otCapInto[o.to]! += o.capM3Day[month[t]!]!;
			for (let k = 0; k < offtakes.length; k++) {
				const o = offtakes[k]!;
				const cap = o.capM3Day[month[t]!]!;
				if (o.sizing !== 0 || !(cap > 0)) {
					otShare[k] = 0;
					continue;
				}
				const dst = nodes[o.to]!;
				// Off-take water meets the dam side's demand (engine ≥ 1.65.0): a river abstraction has its own pump.
				let need = split[o.to] ? damD![o.to]! : rD ? rD[o.to]! : dst.objects ? dst.demand[t]! / dst.irrigationEfficiency + dst.objects.total[t]! : dst.demand[t]! / dst.irrigationEfficiency;
				// Under an allocation cap, the demand the cap still allows (engine ≥ 1.70.0, issue #393, #90 Q28): off-take
				// water used is surface use, at most the destination's surface room today (what is left of its water
				// year's volume, within the licence's months and rate), which is known now, before any unit runs. Before
				// 1.70.0 the rule sized to the full demand, the extra flowed on below the unit, and its losses left the
				// catchment. The top-up room below isn't capped: water into a dam is not use (§2.12a).
				const dc = dst.allocationCap;
				if (dc?.surface) need = Math.min(need, extToday[o.to]! > 0 ? Math.max(0, capRoom(dc.surface, dc.surfaceLimit, allocUsed[o.to]![0]!, t) - extToday[o.to]!) : capRoom(dc.surface, dc.surfaceLimit, allocUsed[o.to]![0]!, t));
				const dstCap = dst.damCapacityM3 * capacityK(dst, t);
				if (o.topUpDam && dstCap > 0) {
					// The dam's room after today's step (§2.7a): its losses clamped as the step clamps them (it can't
					// lose more than it holds with today's rain and transfers), and what dam rules already moved in
					// today counted, so neither shows as room the water would only spill from (engine ≥ 1.69.0).
					// What it sends out makes no room, as for a dam rule's destination (§2.6).
					const q = prevQ(o.to);
					const g = damDay(dst, q, t, lakeEvapMmDay, damRainMm);
					const held = q + g.Pd + jToday[o.to]!;
					const E = Math.min(g.E, Math.max(held, 0));
					const Sp = Math.min(g.Sp, Math.max(held - E, 0));
					// A fixed release (engine ≥ 1.70.0, issue #90 Q26), as a dam rule's room counts it (§2.6): MIN(amount,
					// outlet) in full, since the off-take water arrives before the release, so the dam is never overfilled
					// (./dam.ts fixedReleaseRoom). The dam's own inflow (K, M, O) is left out: it follows the day's river
					// flow, which isn't known until the network runs, after the off-takes are sized.
					const rel = fixedReleaseRoom(dst.release, month[t]!);
					need += Math.max(0, dstCap - (q + g.Pd + intoToday[o.to]! - E - Sp) + rel);
				}
				otShare[k] = (need * cap) / otCapInto[o.to]!;
			}
			for (const g of otGroups) {
				let sum = 0;
				for (const k of g) sum += otShare[k]!;
				for (const k of g) otShare[k] = offtakes[k]!.split!.pct * sum;
			}
		}

		const nat = naturalFlow[t]!;
		const ewrT = ewr[t]!;
		for (let oi = 0; oi < order.length; oi++) {
			const i = order[oi]!;
			const node = nodes[i]!;
			const r = res[i]!;
			const ups = upstream[i]!;
			let sumU = 0;
			let sumZ = 0;
			let sumZs = 0;
			let sumAA = 0;
			// Magnitude of the upstream shortfalls, the scale of their float noise.
			let absAA = 0;
			for (let u = 0; u < ups.length; u++) {
				const ur = res[ups[u]!]!;
				const rl = ur.reachLoss;
				if (rl) {
					// Bed losses in the reach between them (engine ≥ 1.75.0, docs/model.md §2.6b): this node receives the
					// upstream outflow less the loss, and the senior users' requirement less what the claims crossing the
					// reach were grossed up by for it (run.ts otherUsers), what they need below it. The EWR requirement Z
					// is a site's own share and crosses the reach as it is.
					const un = nodes[ups[u]!]!;
					const q = ur.outflow[t]!;
					const l = reachLossDay(un.reachLoss!, q, month[t]!);
					rl[t] = l;
					sumU += q - l;
					const zs = ur.seniorRequirement[t]!;
					const sl = usersCut && un.seniorReachLossCut ? un.seniorReachLossCut : un.seniorReachLoss;
					sumZs += sl ? zs - Math.min(zs, sl[t]!) : zs;
				} else {
					sumU += ur.outflow[t]!;
					sumZs += ur.seniorRequirement[t]!;
				}
				sumZ += ur.ewrCumulative[t]!;
				sumAA += ur.ewrShortfall[t]!;
				absAA += Math.abs(ur.ewrShortfall[t]!);
			}
			if (natAt) {
				// A unit's natural runoff as the runoff model gives it (before land cover, base-flow and bed losses);
				// a gauge or a user adds none of its own.
				let natUp = 0;
				for (let u = 0; u < ups.length; u++) natUp += natAt[ups[u]!]!;
				natAt[i] = natUp + (node.kind === 'farm' ? (node.localRunoff ? node.localRunoff[t]! : nat * node.share) : 0);
			}

			if (node.kind === 'gauge') {
				// GaugeTemplate: G = Σ upstream U, H = Σ upstream Z. The shortfall is
				// the gauge's own flow against its own requirement, like a farm's AA.
				// The workbook sums the branches' AA (I = Σ upstream AA), which
				// reports a shortfall at a confluence whose flow meets the EWR when
				// one branch is short and another has water to spare (audit G1).
				r.inflowUpstream[t] = sumU;
				r.outflow[t] = sumU;
				r.ewrCumulative[t] = sumZ;
				r.ewrShortfall[t] = shortfall(sumU, sumZ, Math.max(sumU, sumZ));
				r.seniorRequirement[t] = sumZs;
				continue;
			}

			if (node.kind === 'user') {
				// An other water user (WP-1.33, docs/model.md §2.7c) draws from the
				// river at its position only. A senior user takes what reaches it; a
				// junior one leaves the senior requirement passing it for the senior
				// users below. What it returns (treated wastewater) joins its outflow
				// the same day. Like a gauge it has no EWR share of its own.
				const D0 = node.demand[t]!;
				// A Priority user with a fixed restriction % (engine 1.86.0, issue #523 B3): on a day the drought
				// restriction cuts it (its level cuts some part of a unit's demand, engine-audit.md P2), it asks the
				// river and its boreholes for D × (1 − cut), with no basic-needs floor. Its demand and deficit stay the
				// unrestricted demand's, as a unit's do.
				const uc = userCut ? userCut[i]! : 0;
				const D = uc > 0 && rp!.cutsDemand[heldLevels![i]!]! > 0 ? D0 * (1 - uc) : D0;
				if (r.restrictedDemand) r.restrictedDemand[t] = D;
				const avail = node.senior ? sumU : Math.max(0, sumU - sumZs);
				// Its river pump (engine ≥ 1.58.0): it takes at most its capacity from the river; no pump = no limit.
				const pump = node.userPumpM3Day;
				const reach = pump === undefined ? avail : Math.min(avail, pump);
				const [sRoom, gRoom] = allocationRoom(node, r, allocUsed[i]!, t);
				// Boreholes (WP-1.34, WP-3.9): what the river can't give (or first, primary).
				let Gs = Math.min(reach, D, sRoom);
				let Ggw = 0;
				let dGw = 0;
				if (node.borehole) [Gs, Ggw, , dGw] = groundwaterDay(node.borehole, bhUsed[i]!, r.boreholePumped!, t, D, 0, reach, 0, 0, 0, 1, sRoom, gRoom);
				const G = Math.min(Gs + Ggw, D);
				if (r.pumpLimited) {
					r.riverAbstraction![t] = Gs;
					// What the river had for it (its priority, its allocation room, the demand groundwater left) that the pump couldn't take.
					r.pumpLimited[t] = Math.max(0, Math.min(avail, sRoom, D - Ggw) - Gs);
				}
				const au = allocUsed[i];
				if (au) {
					countUse(node.allocationCap!, au, t, G - Ggw, Ggw);
				}
				const T = (node.userReturn ?? 0) * G;
				const Uriver = sumU - Gs + T;
				const U = Uriver - deplete(node, r, t, dGw, Uriver);
				r.groundwater[t] = Ggw;
				r.demand[t] = D0;
				r.supplied[t] = G;
				r.deficit[t] = D0 - G;
				r.inflowUpstream[t] = sumU;
				r.outflow[t] = U;
				r.userReturn[t] = T;
				r.ewrCumulative[t] = sumZ;
				r.ewrShortfall[t] = shortfall(U, sumZ, Math.max(U, sumZ));
				// A senior user takes its own demand out of the requirement; float noise can't make it negative.
				// Its claim is what its pump can take (engine ≥ 1.58.0), MIN(D, capacity), as the farms upstream were asked to pass.
				r.seniorRequirement[t] = node.seniorClaimed ? Math.max(0, sumZs - (pump === undefined ? D : Math.min(D, pump))) : sumZs;
				continue;
			}

			const F = node.demand[t]!;
			// Abstraction demand: the crop requirement plus the application losses (audit N1),
			// plus the unit's demand objects (engine ≥ 1.7.0, docs/model.md §2.7f).
			const Dc = F / node.irrigationEfficiency;
			const objs = node.objects;
			const D = objs ? Dc + objs.total[t]! : Dc;
			// What the unit's sources are asked for (engine ≥ 1.54.0): D after the drought restriction's cut, when
			// the rule is on. D itself, and the deficit D − G, stay the unrestricted demand's.
			// A unit with river abstractions (engine ≥ 1.65.0): its dam side is asked for its dam-sourced demand only.
			const riv = node.river;
			const Dr = split[i] ? damD![i]! : rD ? rD[i]! : D;
			const H = sumU;
			// Land cover removes part of the farm's natural runoff before it reaches the river or dam (WP-1.35).
			const I0 = node.localRunoff ? node.localRunoff[t]! : nat * node.share;
			const lc = node.landCover ? landCoverReduction(I0, qLow * node.share, node.landCover) : 0;
			const I = I0 - lc;
			r.landCoverReduction[t] = lc;
			// A unit's base-flow loss and gain (engine 1.86.0, docs/model.md §2.6b): taken off and added to its runoff
			// before it reaches the river or the dam, so Ib is what the unit's runoff brings in. Ib = I without them.
			const bf = node.baseflow;
			let Ib = I;
			let bfLoss = 0;
			let bfGain = 0;
			if (bf) {
				bfLoss = baseflowLossDay(bf, I, month[t]!);
				bfGain = bf.gainM3Day[month[t]!]!;
				Ib = I - bfLoss + bfGain;
				if (r.baseflowLoss) r.baseflowLoss[t] = bfLoss;
				if (r.baseflowGain) r.baseflowGain[t] = bfGain;
			}
			const J = jToday[i]!;
			// The percentage is the share of upstream inflow that enters the dam
			// (K); the rest passes below it (L), where the diversion capacity (O)
			// can still take some back. The b023 formula had it the other way
			// round (L = H × %), against its own label and [Models] sheet; the
			// client confirmed the label's meaning (engine 0.9.0, model.md §3 Q1).
			// A split never exceeds the volume it splits.
			// Run of river (WP-3.8): no dam, so everything passes below it, where the pump takes from.
			const sup = node.supply;
			const ror = sup !== undefined && sup.rule === 3;
			let K = ror ? 0 : Math.min(H * node.pctUpstreamToDam, H);
			let L = H - K;
			let M = ror ? 0 : Math.min(Ib * node.pctRunoffToDam, Ib);
			let N = Ib - M;
			let O = ror ? 0 : Math.min(node.divertM3DayByMonth ? divertCapacityToday(node, month[t]!) : node.divertCapacityM3Day, L + N);
			// Senior users below (WP-1.33): the farm passes their requirement Zs
			// below the dam (S) before it fills the dam, as far as its inflow
			// allows: it diverts less first, then takes less of the upstream
			// inflow and its own runoff into the dam, pro rata. Zs = 0 changes nothing.
			const claim = usersCut && node.seniorClaimCut ? node.seniorClaimCut : node.seniorClaim;
			const Zs = sumZs + (claim ? claim[t]! : 0);
			let passed = 0;
			if (Zs > 0) {
				let short = Math.min(Zs, H + Ib) - (L + N - O);
				if (short > 0) {
					const dO = Math.min(short, O);
					O -= dO;
					short -= dO;
					passed += dO;
					const into = K + M;
					if (short > 0 && into > 0) {
						const cut = Math.min(short, into);
						if (cut >= into) {
							// Everything passes: exactly nothing enters the dam (a pro-rata cut
							// would leave a float residue there, which an emptying dam's
							// area–storage power then magnifies; fuzz seed 360).
							K = 0;
							M = 0;
						} else {
							const dK = (cut * K) / into;
							K = Math.max(0, K - dK);
							M = Math.max(0, M - (cut - dK));
						}
						L = H - K;
						N = Ib - M;
						passed += cut;
					}
				}
			}
			// The day's capacity and dead storage (engine ≥ 1.30.0: sediment, an in-service date), and the
			// storage the dam-level triggers read, at the entered capacity's scale.
			const k = capacityK(node, t);
			const cap = node.damCapacityM3 * k;
			// The hands-off flow (engine ≥ 1.32.0, docs/model.md §2.7h): River to dam leaves MIN(L + N, keep)
			// below the dam, keep = MAX(the month's hands-off amount, the EWR Z here when kept). With a dam it
			// cuts only the diversion O, not what the dam's split sends into it (K, M): the on-channel dam is
			// not a pump. Without one today (capacity 0), K, M and O are irrigated straight from the river
			// (b023's stand-in for a river pump, ./supply.ts), so all three are abstraction: the farm leaves
			// MIN(H + I, keep), cutting O first, then K and M pro rata, as the senior users' pass does.
			// The unit's EWR share (engine ≥ 1.94.0, settings.ewrSplit): its natural MAR's, else its flow share.
			const Y = ewrT * node.share;
			const Z = Y + sumZ;
			const ho = node.handsOff;
			const hk = ho ? handsOffToday(ho, month[t]!, Z) : 0;
			if (hk > 0) {
				if (cap > 0) {
					if (O > 0) O = Math.min(O, Math.max(0, L + N - hk));
				} else {
					let short = Math.min(hk, H + Ib) - (L + N - O);
					if (short > 0) {
						const dO = Math.min(short, O);
						O -= dO;
						short -= dO;
						const into = K + M;
						if (short > 0 && into > 0) {
							if (short >= into) {
								// Everything passes: exactly nothing is taken (see the senior users' pass above).
								K = 0;
								M = 0;
							} else {
								const dK = (short * K) / into;
								K = Math.max(0, K - dK);
								M = Math.max(0, M - (short - dK));
							}
							L = H - K;
							N = Ib - M;
						}
					}
				}
			}
			const qPrev = startStorage(i, t);
			// Dam losses and gains before irrigation (audit N2). The surface area
			// follows yesterday's storage, A = A_full × (Q[t−1] / cap)^b; rain on
			// that surface is a gain, open-water evaporation and seepage losses.
			// Evaporation takes at most what is there (yesterday's storage, the
			// rain and today's net transfer, which was settled first), seepage at
			// most what evaporation leaves, so storage stays ≥ 0.
			const dead = k === 1 ? node.deadStorageM3 : node.deadStorageM3 * k;
			const qLevel = k === 1 ? qPrev : k > 0 ? qPrev / k : 0;
			const day = damDay(node, qPrev, t, lakeEvapMmDay, damRainMm);
			const A = day.A;
			const Pd = day.Pd;
			// A transfer out never takes more than yesterday's storage, so this is ≥ 0 up to float noise.
			const there = Math.max(qPrev + Pd + J, 0);
			const E = Math.min(day.E, there);
			const Sp = Math.min(day.Sp, there - E);
			const qStart = qPrev + Pd - E - Sp;
			// River off-take water delivered here (engine ≥ 1.14.0): it meets the demand first, then tops up the
			// dam (the rules that say so, their share of what is left), and the rest flows on below the unit.
			// The use left under an allocation cap (engine ≥ 1.18.0); Infinity when uncapped.
			const [sRoom0, gRoom] = allocationRoom(node, r, allocUsed[i]!, t);
			// Another unit's dam has already given this unit's crops their remote share (engine ≥ 1.73.0): its first
			// surface use, so the unit's own sources share what is left of the room.
			const Gin = node.remote ? rmGot[i]! : 0;
			// What its rules sent out of the catchment today is surface use too (engine-audit.md X1), settled first.
			const Gext = extToday[i]!;
			const sRoom1 = Gext > 0 ? Math.max(0, sRoom0 - Gext) : sRoom0;
			const sRoom = Gin > 0 ? Math.max(0, sRoom1 - Gin) : sRoom1;
			// In the rules' id order (§6), each source being simulated before this unit.
			let Xin = 0;
			let XinDam = 0;
			const into = otInto.length ? otInto[i] : null;
			if (into) {
				for (let a = 0; a < into.length; a++) {
					const k = into[a]!;
					Xin += otGot[k]!;
					if (offtakes[k]!.topUpDam) XinDam += otGot[k]!;
				}
			}
			let Xused = 0;
			let XtoDam = 0;
			let Xpass = 0;
			if (Xin > 0) {
				// Off-take water used here is surface use, within the cap.
				Xused = Math.min(Xin, Dr, sRoom);
				const rest = Xin - Xused;
				XtoDam = rest > 0 && XinDam > 0 ? Math.min(rest, (rest * XinDam) / Xin) : 0;
				Xpass = rest - XtoDam;
			}
			let avail0 = qStart + M + O + K + J;
			if (XtoDam > 0) avail0 += XtoDam;
			const S = L + N - O;
			// Release below the dam before irrigation (WP-3.5): pass today's inflow
			// up to what the river below still needs, or a fixed amount from the
			// storage above dead storage, capped by the outlet. It comes before
			// the boreholes (WP-3.9), so a dam-target borehole tops up what the
			// release left and an emergency one sees the dam after it.
			// A unit with no dam today (capacity 0: not in service yet, or silted full) has no release, as one
			// without a dam (docs/model.md §2.7g); nor does a pass-inflow release's target hold back its pumps.
			let Rel = 0;
			const relNow = cap > 0 ? node.release : undefined;
			// The flow a pass-inflow release keeps below the dam today: the pump, the river abstractions and
			// (engine ≥ 1.70.0) the unit's river off-takes all leave it in the river (0 without one).
			const relTarget = passInflowTarget(relNow, month[t]!, Z);
			if (relNow) {
				Rel = releaseToday(relNow, month[t]!, K + M + O, Z, S, Math.max(avail0, 0), dead);
				avail0 -= Rel;
			}
			// Irrigation draws only what is above the dam's minimum operating
			// level (dead storage, audit Q5); a dam below it supplies nothing.
			// Boreholes (WP-1.34, WP-3.9) add groundwater: supplemental after the
			// dam and river, primary before them, emergency (drought) only while
			// the dam is low; dam-target ones pump into the dam first (Gd).
			// The river pump (WP-3.8, docs/model.md §2.7e): what it can take today
			// from the flow below the dam, S, above what must pass it (the senior
			// users' requirement; a pass-inflow release's target, so the pump
			// never takes what the release is there to keep flowing), up to its
			// capacity. Under the trigger rule only while switched to the river. The hands-off flow
			// (engine ≥ 1.32.0) is kept too: keep = MAX(Zs, the release's target, hands-off).
			let room = 0;
			if (sup) {
				const river = pumpsRiverToday(sup, onRiver[i] === 1, qLevel);
				onRiver[i] = river ? 1 : 0;
				if (river) {
					room = riverRoom(sup, S, ho ? Math.max(Zs, relTarget, hk) : Math.max(Zs, relTarget));
				}
			}
			let Gs: number;
			let Gr = 0;
			let Ggw = 0;
			let Gd = 0;
			let dGw = 0;
			// What the unit's own sources still have to supply once the off-take water is used.
			const Dl = Xused > 0 ? Dr - Xused : Dr;
			const sLeft = Xused > 0 ? sRoom - Xused : sRoom;
			// The day's demand on the dam side, before the restriction: all of D, or its dam-sourced part (engine ≥ 1.65.0).
			const Dday = riv ? cropAskOf(node, damShareOf(node), F) + (damObjs[i] ? damObjs[i]!.total[t]! : 0) : split[i] ? cropAskOf(node, damShareOf(node), F) + (objs ? objs.total[t]! : 0) : D;
			if (node.borehole) [Gs, Ggw, Gd, dGw, Gr] = groundwaterDay(node.borehole, bhUsed[i]!, r.boreholePumped!, t, Dl, qLevel, avail0, dead, cap, room, sup?.rule ?? 1, sLeft, gRoom, Dday);
			else if (room > 0) [Gs, Gr] = surfaceSplit(sup!.rule, Math.min(Dl, sLeft), Math.max(avail0 - dead, 0), room);
			else Gs = Math.min(Math.max(avail0 - dead, 0), Dl, sLeft);
			const avail = Gd > 0 ? avail0 + Gd : avail0;
			// Gs + (D − Gs) can round one ulp above D, and so can Xused + (D − Xused) (fuzz seed 15467).
			const G = Xused > 0 ? Math.min(Xused + Math.min(Gs + Ggw + Gr, Dl), Dr) : Math.min(Gs + Ggw + Gr, Dr);
			const au = allocUsed[i];
			if (au) countUse(node.allocationCap!, au, t, Gext > 0 ? (Gin > 0 ? G - Ggw + Gin : G - Ggw) + Gext : Gin > 0 ? G - Ggw + Gin : G - Ggw, Ggw + Gd);
			// Other units' crops take their remote share from this dam (engine ≥ 1.73.0, docs/model.md §2.7k): after its
			// own dam side and release, from the storage above dead storage, before the spill (so what they take comes
			// out of what would have spilled first), pro rata to their asks when it is short.
			let Xr = 0;
			const rIn = rmInto[i];
			if (rIn) {
				let ask = 0;
				for (let a = 0; a < rIn.length; a++) ask += rmAsk[rIn[a]!]!;
				if (ask > 0 && cap > 0) {
					Xr = Math.min(ask, Math.max(avail - Gs - dead, 0));
					const f = Xr >= ask ? 1 : Xr / ask;
					for (let a = 0; a < rIn.length; a++) rmGot[rIn[a]!] = f === 1 ? rmAsk[rIn[a]!]! : rmAsk[rIn[a]!]! * f;
				}
				r.remoteOut![t] = Xr;
			}
			const P = Xr > 0 ? avail - Gs - Xr : avail - Gs;
			const Q = Math.min(P, cap);
			const Rr = Math.max(P - cap, 0);
			// The crop gets e·G; r·G of the water supplied returns below the farm, out of the losses (1 − e)·G (engine ≥ 1.71.0).
			// With demand objects (engine ≥ 1.7.0) G is split between the crops and the objects
			// first, and each object returns its share of its own part.
			let T: number;
			if (objs && split[i]) {
				// The dam side's supply among its dam-sourced demands only (engine ≥ 1.65.0); a river-sourced object gets 0
				// here, and the crops ask only their dam share (engine ≥ 1.73.0).
				const got = r.objectSupplied!;
				const cropAsk = cropAskOf(node, damShareOf(node), rp ? rF![i]! : F);
				const Gc = splitSupply(G, cropAsk, riv ? (rp ? rDamObjs![i]! : damObjs[i]!) : rp ? rObjs![i]! : objs, t, got);
				T = node.returnFlowFraction * Gc;
				for (let k = 0; k < got.length; k++) T += objs.returnShare[k]! * got[k]![t]!;
			} else if (objs) {
				const got = r.objectSupplied!;
				// Split against the restricted demands when the rule is on (engine ≥ 1.54.0).
				const Gc = rp ? splitSupply(G, rF![i]! / node.irrigationEfficiency, rObjs![i]!, t, got) : splitSupply(G, Dc, objs, t, got);
				T = node.returnFlowFraction * Gc;
				for (let k = 0; k < got.length; k++) T += objs.returnShare[k]! * got[k]![t]!;
			} else T = node.returnFlowFraction * G;
			// The crops' remote share returns below this unit as their own supply does (engine ≥ 1.73.0).
			if (Gin > 0) T += node.returnFlowFraction * Gin;
			// Seepage leaves the dam below the wall and joins the outflow the same
			// day (N2), all of it unless a share is set to be lost (WP-3.5).
			const SpRet = node.seepageReturn === undefined ? Sp : Sp * node.seepageReturn;
			const SpLost = Sp - SpRet;
			// Stream depletion from pumping (WP-1.34) is taken from the flow leaving the farm.
			// What the river pump took (WP-3.8) leaves the flow below the dam.
			let Uriver = Rr + (S - Gr) + T + SpRet;
			if (Rel > 0) Uriver += Rel;
			// Off-take water this unit doesn't use or store flows on (engine ≥ 1.14.0).
			if (Xpass > 0) Uriver += Xpass;
			// River abstractions beside the dam (engine ≥ 1.65.0, ./riverSource.ts, docs/model.md §2.7j): after the dam
			// side, from the flow passing the dam (its spill, release and returned seepage too, not the return flows),
			// above what the unit pump must leave, by supply level; each pool refills last. A pool is storage only
			// (engine ≥ 1.86.0, issue #523 B2): no rain, no evaporation.
			let Griver = 0;
			let poolChange = 0;
			if (riv) {
				const tk = riv.takes;
				const td = takeDay[i]!;
				const want = takeWant[i]!;
				const q = poolQ[i]!;
				const rt = r.riverTakes!;
				for (let a = 0; a < tk.length; a++) {
					const x = tk[a]!;
					want[a] = x.obj < 0 ? cropAskOf(node, riv.cropShare, rp ? rF![i]! : F) : rp ? rObjs![i]!.demand[x.obj]![t]! : objs!.demand[x.obj]![t]!;
					if (x.pool) poolChange -= q[a]!;
				}
				const keep = ho ? Math.max(Zs, relTarget, hk) : Math.max(Zs, relTarget);
				let flowPast = Rr + (S - Gr) + SpRet;
				if (Rel > 0) flowPast += Rel;
				if (Xpass > 0) flowPast += Xpass;
				const taken = riverTakesDay(tk, takeLevel[i]!, takeLevels[i]!, want, flowPast - keep, sRoom - (G - Ggw), q, td);
				let back = 0;
				for (let a = 0; a < tk.length; a++) {
					const x = tk[a]!;
					const v = td.got[a]!;
					rt.got[a]![t] = v;
					// Its unmet demand after the restriction (engine ≥ 1.111.0): got + short = want; never below 0.
					rt.short[a]![t] = v < want[a]! ? want[a]! - v : 0;
					const pl = rt.pumpLimited[a];
					if (pl) pl[t] = td.pumpLimited[a]!;
					Griver += v;
					if (x.obj < 0) back += node.returnFlowFraction * v;
					else {
						r.objectSupplied![x.obj]![t] = v;
						back += objs!.returnShare[x.obj]! * v;
					}
					if (x.pool) {
						rt.pool[a]![t] = q[a]!;
						poolChange += q[a]!;
					}
				}
				T += back;
				// The flow left past the dam, never below 0 (Σ shares of all of it can round an ulp past it), then every return.
				Uriver = Math.max(0, flowPast - taken) + T;
				// River water is surface use, within the cap with the dam side's.
				if (au) countUse(node.allocationCap!, au, t, Griver, 0);
			}
			const Dep = deplete(node, r, t, dGw, Uriver);
			let U = Uriver - Dep;
			// River off-takes from this unit (engine ≥ 1.14.0, docs/model.md §2.6a): from the flow leaving it,
			// by priority, above what must stay in the river (the senior users' requirement passing it, a
			// pass-inflow release's target here (engine ≥ 1.70.0, as the unit's own pump keeps it), the
			// rule's hands-off flow and, when asked, the EWR here), up to each rule's capacity today (and its
			// share of the destination's need when sized to demand). Rules of one priority share the flow in
			// bands at their keeps, as dam rules share a dam's storage (step 3 of the transfers, audit N6): the
			// flow between two successive keeps (highest first; the top band starts at the flow left to this
			// priority) is shared, pro rata to what each still wants, by the rules whose keep is at or below it,
			// so no rule takes the river below its own keep and the list order never matters. Where every rule
			// keeps the same flow this is one band, the free flow shared pro rata to the rules' limits.
			let Xout = 0;
			const lv = otLevels[i];
			if (lv) {
				const U0 = U;
				for (const level of lv) {
					let n = 0;
					for (const k of level) {
						const o = offtakes[k]!;
						otWant[k] = 0;
						const cap = o.capM3Day[month[t]!]!;
						if (!(cap > 0)) continue;
						const keep = Math.max(Zs, relTarget, o.handsOffM3Day, o.handsOffEwr ? Z : 0);
						// What it asks: MIN(capacity, its share of the need), never capped at the flow above its keep
						// (engine ≥ 1.70.0, issue #90 Q25): the bands below keep it above its keep, and sharing in
						// proportion to the asks alone gives a licence split into several rules the same total.
						// A diversion-curve rule (engine ≥ 1.113.0) asks its share of the river here, U₀, read off its curve at
						// U₀ or at the natural flow here; never more than U₀, and the bands hold it above its keep.
						// A curve by month (engine ≥ 1.114.0): a month without one takes up to capacity.
						const curve = o.sizing === 2 && o.curves ? o.curves[month[t]!]! : null;
						const w =
							o.sizing === 0
								? Math.min(cap, otShare[k]! / (1 - o.loss))
								: o.sizing === 2
									? !o.curves
										? 0
										: curve
											? Math.min(cap, diversionWant(curve, U0, curve.natural ? natAt![i]! : U0))
											: cap
									: cap;
						if (!(w > 0)) continue;
						// Insert into the active rules, highest keep first, ties in id order (a level lists its rules in id order).
						otKeep[k] = keep;
						otLeft[k] = w;
						let j = n++;
						while (j > 0 && otKeep[otAct[j - 1]!]! < keep) {
							otAct[j] = otAct[j - 1]!;
							j--;
						}
						otAct[j] = k;
					}
					let top = U0 - Xout;
					for (let j = 0; j < n; ) {
						const floor = otKeep[otAct[j]!]!;
						const band = Math.max(0, top - floor);
						// The rules allowed into this band: this keep and every lower one (j onward).
						let total = 0;
						for (let a = j; a < n; a++) total += otLeft[otAct[a]!]!;
						if (total > band) {
							const scaleBy = band / total;
							for (let a = j; a < n; a++) {
								const k = otAct[a]!;
								const got = otLeft[k]! * scaleBy;
								otWant[k] = otWant[k]! + got;
								otLeft[k] = otLeft[k]! - got;
							}
						} else {
							// Every rule allowed here gets all it still wants: no lower band is needed.
							for (let a = j; a < n; a++) {
								const k = otAct[a]!;
								otWant[k] = otWant[k]! + otLeft[k]!;
							}
							break;
						}
						if (top > floor) top = floor;
						while (j < n && otKeep[otAct[j]!]! === floor) j++;
					}
					for (const k of level) {
						const o = offtakes[k]!;
						const v = otWant[k]!;
						otVol[k]![t] = v;
						Xout += v;
						otGot[k] = v * (1 - o.loss);
						// A share of the losses seeps back to the river, below the source or a farm below it (engine ≥ 1.42.0).
						if (o.lossReturn > 0) otRetV[k] = v * o.loss * o.lossReturn;
					}
				}
				// The shares of a level can add up one ulp past the flow they split; the river never goes below 0.
				U = Math.max(0, U0 - Xout);
				r.offtakeOut![t] = Xout;
			}
			// Canal seepage returning below this farm (engine ≥ 1.42.0, docs/model.md §2.6a): it joins the flow
			// leaving it after its own off-takes, so no off-take takes back its own losses.
			let Xret = 0;
			if (r.offtakeReturn) {
				// In the rules' id order (§6); a rule returning at its own source was settled just above.
				const back = otRetAt[i];
				if (back) for (let a = 0; a < back.length; a++) Xret += otRetV[back[a]!]!;
				U += Xret;
				r.offtakeReturn[t] = Xret;
			}
			if (r.offtakeIn) r.offtakeIn[t] = Xin;
			r.groundwater[t] = Ggw;
			r.groundwaterToDam[t] = Gd;
			if (r.riverAbstraction) r.riverAbstraction[t] = Gr;
			// The whole unit's demand after the cut, dam side, river abstractions and a remote share alike (engine ≥ 1.65.0, 1.73.0).
			if (r.restrictedDemand) r.restrictedDemand[t] = split[i] ? rD![i]! : Dr;
			// AA = MIN(U − Z, 0) and AB = MIN(AA − Σ upstream AA, 0), with float
			// noise of the volumes involved reported as 0 (review F8).
			const scale = Math.max(U, Z, absAA);
			const AA = shortfall(U, Z, scale);
			const AB = shortfall(AA, sumAA, scale);

			r.demand[t] = D;
			r.cropRequirement[t] = F;
			// A table's shares of D, each supplied up to its own share, can add up to one ulp above D (as off-take water and
			// the rest can, fuzz seed 15467): held to D (engine ≥ 1.73.0, fuzz seed 28), only on a unit with a table.
			const Gsum = riv ? G + Griver + Gin : Gin > 0 ? G + Gin : G;
			const Gall = node.cropDamShare !== undefined && Gsum > D ? D : Gsum;
			r.supplied[t] = Gall;
			if (r.remoteIn) r.remoteIn[t] = Gin;
			r.inflowUpstream[t] = H;
			r.runoff[t] = I;
			r.transfer[t] = J;
			r.storage[t] = Q;
			r.spill[t] = Rr;
			r.outflow[t] = U;
			r.deficit[t] = D - Gall;
			r.ewr[t] = Y;
			r.ewrCumulative[t] = Z;
			r.ewrShortfall[t] = AA;
			r.ewrShortfallIncremental[t] = AB;
			r.seniorRequirement[t] = Zs;
			const w = work?.[i];
			if (w) {
				w.upstreamToDam[t] = K;
				w.upstreamBelowDam[t] = L;
				w.runoffToDam[t] = M;
				w.runoffBelowDam[t] = N;
				w.divertedToDam[t] = O;
				w.interimStorage[t] = P;
				w.belowDamNotDiverted[t] = S;
				w.returnFlow[t] = T;
				w.damArea[t] = A;
				w.damEvaporation[t] = E;
				w.rainOnDam[t] = Pd;
				w.damSeepage[t] = Sp;
				w.damSeepageLost[t] = SpLost;
				w.damRelease[t] = Rel;
				// Another unit's dam: what came in to the crops, and what this dam gave out (engine ≥ 1.73.0).
				const V0 =
					Xin > 0 || Xout > 0 || Xret > 0 ? H + Ib + J + Pd + Ggw + Gd + Xin + Xret - Xout - (Gall - T) - E - (Q - qPrev) - U - Dep - SpLost : H + Ib + J + Pd + Ggw + Gd - (Gall - T) - E - (Q - qPrev) - U - Dep - SpLost;
				const V = Gin > 0 || Xr > 0 ? V0 + Gin - Xr : V0;
				// The river abstractions' pools: their change and evaporation (engine ≥ 1.65.0).
				w.balanceResidual[t] = riv ? V - poolChange : V;
				w.passedForSenior[t] = passed;
				if (w.offtakeUsed) {
					w.offtakeUsed[t] = Xused;
					w.offtakeToDam![t] = XtoDam;
				}
			}
		}
	}
	if (opts.captureAt === days) captured = capture(days);
	keepYearUse(res, allocUsed, allocYear);
	return {
		nodes: res,
		transfers: trOut,
		...(offtakes.length ? { offtakes: otVol } : {}),
		...(work ? { workings: work } : {}),
		...(captured ? { captured } : {}),
		...(levelOut ? { restrictionLevel: levelOut } : {}),
		...(unitOut ? { restrictionUnitLevel: unitOut } : {}),
		...(userOut ? { restrictionUserLevel: userOut } : {}),
		...(ewrOut ? { restrictionEwrFailed: ewrOut } : {}),
		...(joined ? { restrictionJoined: joined } : {})
	};
}
