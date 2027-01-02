// Registered water-use volumes against modelled use, per farm or water user
// and per water year (roadmap WP-3.10 first slice; docs/model.md §2.12,
// docs/allocations.md).
//
// Pure and I/O-free like the rest of the engine: the backend feeds it a
// stored run's daily `supplied`, `groundwater_used`, `groundwater_to_dam`,
// `river_abstraction`, river-take and intake series (./intake.ts) and the
// project's allocations, and the result is shown next to the run. It does not
// change a run; runModel calls it only for RunSummary.allocations (§2.12a).
//
// The comparison is arithmetic, not a finding. "Over" means the model's
// abstraction in that water year is more than the registered volume plus the
// tolerance; it says nothing about whether a use is lawful (the model's
// supply is modelled, not metered, and the registered volume may be
// incomplete). The wording on every screen follows that.

import { fromEpochDay, toEpochDay, waterYearOf } from '../calendar';
import type { IrrigatedAreaComparison } from './area';

export type AllocationWaterSource = 'surface' | 'groundwater';

/**
 * The s21 water use an allocation registers (NWA s21, engine ≥ 1.59.0, issue
 * #72): `21a` taking water (the volume is a take per year), `21b` storing
 * water (only the storage counts; the volume is not a take and is 0). A WARMS
 * extract lists one row per water use, so a dam's registered storage arrives
 * as its own 21b row. Absent = 21a.
 */
export const ALLOCATION_WATER_USES = ['21a', '21b'] as const;
export type AllocationWaterUse = (typeof ALLOCATION_WATER_USES)[number];

/** A storage-only (s21b) allocation: counted for registered storage, never as a volume taken. */
export const isStorageOnly = (a: { waterUse?: AllocationWaterUse | null }): boolean => a.waterUse === '21b';

/** One registered volume, as the comparison needs it. */
export interface AllocationEntry {
	id: string;
	/** The farm or water user; null = not matched to a node yet. */
	nodeId: string | null;
	waterSource: AllocationWaterSource;
	volumeM3PerYear: number;
	/** Registered storage (s21b), m³. */
	storageM3?: number | null;
	/** The s21 water use (engine ≥ 1.59.0): `21b` counts for storage only, never as a take; absent/null = `21a`. */
	waterUse?: AllocationWaterUse | null;
	/** First day it applies (ISO date, inclusive); null/absent = open. */
	validFrom?: string | null;
	/** Last day it applies (ISO date, inclusive); null/absent = open. */
	validTo?: string | null;
	/**
	 * Licence conditions (engine ≥ 1.18.0, issue #72): the calendar months
	 * (1–12) the use may happen in, and the most it may take at once (m³/s).
	 * allocationMode `cap` applies them from engine 1.37.0 (./mode.ts
	 * dailyLimits); the comparison doesn't. null/absent = none stated.
	 */
	months?: readonly number[] | null;
	maxRateM3s?: number | null;
}

/** A node's modelled use from a run. */
export interface AllocationUseNode {
	nodeId: string;
	name: string;
	kind: 'farm' | 'user';
	/** Daily water supplied (m³/day), groundwater included: the run's `supplied` series. */
	supplied: ArrayLike<number | null>;
	/** Daily groundwater pumped (m³/day, part of supplied): the run's `groundwater_used` series; absent without boreholes. */
	groundwater?: ArrayLike<number | null> | null;
	/**
	 * Daily groundwater pumped into the farm dam (m³/day; WP-3.9, engine ≥
	 * 0.36.0): the run's `groundwater_to_dam` series; absent without dam-target
	 * boreholes. Not part of supplied. It counts as groundwater use when pumped,
	 * so the groundwater side per water year equals RunSummary.groundwaterAnnualUse's
	 * abstraction (to the crop + into the dam). Drawing it back out of the dam is
	 * not a second (surface) take: the surface side nets it out, at most the
	 * water year's dam draw (docs/model.md §2.12).
	 */
	groundwaterToDam?: ArrayLike<number | null> | null;
	/**
	 * Daily water pumped from the river below the dam (m³/day, part of supplied;
	 * WP-3.8): the run's `river_abstraction` series; absent without a river
	 * pump. Only used to tell the dam draw (supplied − groundwater − river) apart.
	 */
	riverAbstraction?: ArrayLike<number | null> | null;
	/**
	 * The unit's other river water in supplied (m³/day, engine ≥ 1.69.0): the
	 * run's `offtake_used` (a river off-take met the demand directly, §2.6a) and
	 * each `river_take@<key>` (its own river abstractions, §2.7j). None of it
	 * came out of the dam, so like the river pump it is never netted against
	 * groundwater pumped into the dam (§2.12).
	 */
	riverTakes?: readonly (ArrayLike<number | null> | null | undefined)[] | null;
	/**
	 * The surface take at the river intake (m³/day, engine ≥ 1.82.0, issue
	 * #513): the run's `intake_take` series, on a unit whose dam is beside the
	 * river (./intake.ts). When given, it is the unit's surface use, and its
	 * draws from the dam are reported (`damDrawM3`), not counted. Absent on any
	 * other unit, and on every unit of a run from an older engine, which then
	 * reads by the draws.
	 */
	intakeTake?: ArrayLike<number | null> | null;
	/**
	 * Water the unit got from a dam beside the river (m³/day, engine ≥ 1.82.0):
	 * the run's `received_at_intake` series. Already counted at that dam's
	 * intake, so like groundwater pumped into the dam it is netted against the
	 * year's dam draw. Absent on a unit no such dam can give water to.
	 */
	receivedAtIntake?: ArrayLike<number | null> | null;
	/**
	 * What the unit's dam rules sent out of the catchment (m³/day each, engine
	 * ≥ 1.88.0, docs/engine-audit.md X1): the run's `transfer_rule@<id>` series
	 * of each of its rules with no destination unit
	 * (../network/transferSeries.ts externalRuleKeys). Water pumped out of the
	 * catchment is the unit's surface use under its licence, as a dam draw: on
	 * a unit read by the draws it is added to the use (and netted against
	 * groundwater pumped into the dam like any draw); on a unit measured at the
	 * intake it was counted when diverted, so it is reported in the dam draw
	 * only, never counted twice. Absent on a unit with no such rule.
	 */
	externalTransfers?: readonly (ArrayLike<number | null> | null | undefined)[] | null;
	/** The dam capacity the run modelled (m³), for the storage comparison. */
	damCapacityM3?: number | null;
	/**
	 * The unit's dam losses (m³/day, engine ≥ 1.83.0, issue #507 item 7): the
	 * run's `dam_evaporation` and `dam_seepage_lost` (the seepage that doesn't
	 * return; absent when it all returns). Given only for a unit with a dam;
	 * on a dam on the river (not measured at the intake) their sum is reported
	 * per water year as `damLossesM3`, beside the use, never counted in it.
	 */
	damEvaporation?: ArrayLike<number | null> | null;
	damSeepageLost?: ArrayLike<number | null> | null;
}

export interface AllocationComparisonInput {
	/** The run's first day (ISO). Every series starts on it. */
	startDate: string;
	nodes: readonly AllocationUseNode[];
	allocations: readonly AllocationEntry[];
	/** Relative band around the registered volume counted as "within" (default 0.1 = ±10 %). */
	tolerance?: number;
}

/**
 * - over: modelled use > registered × (1 + tolerance);
 * - under: modelled use < registered × (1 − tolerance);
 * - within: between the two;
 * - unregistered: modelled use with no registered volume in force;
 * - none: neither.
 */
export type AllocationStatus = 'over' | 'within' | 'under' | 'unregistered' | 'none';

export interface AllocationYear {
	/** Water year (Oct–Sep), labelled by the year it starts in. */
	waterYear: number;
	/** Days of this water year inside the run. */
	days: number;
	/** Days in the whole water year (365 or 366). */
	yearDays: number;
	/** The run covers only part of the water year; the registered volume is prorated to the days covered. */
	partial: boolean;
	/** Modelled abstraction over the days covered, m³. */
	modelledM3: number;
	/**
	 * Surface water drawn from dams over the days covered (m³, supplied less
	 * groundwater and the river water in it, plus what its dam rules sent out
	 * of the catchment, engine ≥ 1.88.0), when the surface use is measured
	 * at the intake (`measuredAt: 'intake'`): reported beside the take, never
	 * added to it. Absent otherwise.
	 */
	damDrawM3?: number;
	/**
	 * The dam's evaporation plus the seepage that doesn't return over the days
	 * covered (m³, engine ≥ 1.83.0, issue #507 item 7), on the surface side of
	 * a unit whose dam is on the river (not measured at the intake): storing
	 * water is its own water use (NWA s21b), so the losses are shown beside the
	 * use, never added to it, judged or capped. Absent otherwise.
	 */
	damLossesM3?: number;
	/** Registered volume in force over the days covered, m³ (prorated by day for partial years and validity dates). */
	registeredM3: number;
	/** modelled / registered; null when nothing is registered. */
	ratio: number | null;
	status: AllocationStatus;
}

export interface AllocationSourceComparison {
	waterSource: AllocationWaterSource;
	/**
	 * Surface water of a unit whose dam is beside the river (engine ≥ 1.82.0,
	 * issue #513): `'intake'`, its use measured at the river intake. Absent
	 * everywhere else (the draws rule, and every groundwater side).
	 */
	measuredAt?: 'intake';
	/** The allocations counted, in input order. */
	allocationIds: string[];
	years: AllocationYear[];
	/** Whole water years over (partial years are listed but not counted here). */
	yearsOver: number;
	/** Whole water years judged (not partial). */
	wholeYears: number;
	/** Mean modelled use per whole water year, m³; null without a whole year. */
	meanModelledM3PerYear: number | null;
	/** Mean registered volume per whole water year, m³; null without a whole year. */
	meanRegisteredM3PerYear: number | null;
	/** Mean dam losses per whole water year (m³; null without a whole year), when the years report `damLossesM3` (engine ≥ 1.83.0); absent otherwise. */
	meanDamLossesM3PerYear?: number | null;
}

export interface AllocationNodeComparison {
	nodeId: string;
	name: string;
	kind: 'farm' | 'user';
	surface: AllocationSourceComparison;
	groundwater: AllocationSourceComparison;
	/**
	 * Registered storage (the most Σ storageM3 of this node's allocations in
	 * force on any one of the run's days, s21b rows included, so a dam
	 * registered again during the run counts once; null when none states one)
	 * against the modelled dam capacity (`none` when the run models no dam
	 * capacity for the node):
	 * `differenceM3` = capacity − registered (null unless both are known), and
	 * `status` is allocationStatus(capacity, registered) with the same band, so
	 * `over` = a dam larger than the storage registered for it, `unregistered`
	 * = a dam with no storage registered.
	 */
	storage: { registeredM3: number | null; modelledCapacityM3: number | null; differenceM3: number | null; status: AllocationStatus };
	/**
	 * The registered irrigated area against the run's planted crop areas
	 * (./area.ts). Never set by compareAllocations (so never in a run's
	 * summary): the backend's Allocations route adds it (withIrrigatedAreas).
	 */
	irrigatedArea?: IrrigatedAreaComparison;
}

export interface AllocationComparison {
	tolerance: number;
	startDate: string;
	endDate: string;
	/** Every farm and water user of the run, in input order. */
	nodes: AllocationNodeComparison[];
	/** Allocations with no node yet. */
	unmatchedAllocationIds: string[];
	/** Allocations matched to a node this run doesn't have (deleted since, or added after the run). */
	notInRunAllocationIds: string[];
}

export const DEFAULT_ALLOCATION_TOLERANCE = 0.1;

/** Below this many m³ a year's use or volume counts as nothing (float dust). */
const NOTHING_M3 = 1e-6;

const finite = (v: number | null | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The status of one year's modelled use against its registered volume. */
export function allocationStatus(modelledM3: number, registeredM3: number, tolerance = DEFAULT_ALLOCATION_TOLERANCE): AllocationStatus {
	if (registeredM3 <= NOTHING_M3) return modelledM3 > NOTHING_M3 ? 'unregistered' : 'none';
	if (modelledM3 > registeredM3 * (1 + tolerance)) return 'over';
	if (modelledM3 < registeredM3 * (1 - tolerance)) return 'under';
	return 'within';
}

/**
 * The most of `rows` in force on any one day of [start, end] (epoch days),
 * summed over the rows in force that day; null when none is in force on any
 * of them. A storage or an irrigated area registered again during the run (a
 * renewal, a raised wall) counts once, not once per row the run overlaps;
 * rows in force on the same day add up. The sum changes only on a row's first
 * day, so the most is on one of those.
 */
export function mostInForce(rows: readonly { value: number; validFrom?: string | null; validTo?: string | null }[], start: number, end: number): number | null {
	const spans = rows
		.map((a) => ({ from: Math.max(start, a.validFrom ? toEpochDay(a.validFrom) : -Infinity), to: Math.min(end, a.validTo ? toEpochDay(a.validTo) : Infinity), v: a.value }))
		.filter((a) => a.from <= a.to);
	if (!spans.length) return null;
	let most = -Infinity;
	for (const d of spans) most = Math.max(most, spans.reduce((s, a) => (a.from <= d.from && a.to >= d.from ? s + a.v : s), 0));
	return most;
}

/** First epoch day of a water year (1 October). */
const waterYearStart = (wy: number) => toEpochDay(`${wy}-10-01`);

type Daily = ArrayLike<number | null>;

/** Σ of `xs` on run day `t`, a missing value as 0. */
function sumAt(xs: readonly Daily[], t: number): number {
	let v = 0;
	for (const x of xs) v += finite(x[t]);
	return v;
}

/** What a unit took from the river on run day `t`: its abstraction (`ra`) and its off-takes (`rivers`). */
function riverAt(ra: Daily | null, rivers: readonly Daily[], t: number): number {
	let v = ra ? finite(ra[t]) : 0;
	for (const x of rivers) v += finite(x[t]);
	return v;
}

/** A unit's daily series, as compareAllocations reads them (AllocationComparisonInput's node, the missing ones null). */
interface UseSeries {
	supplied: Daily;
	gw: Daily | null;
	gd: Daily | null;
	ra: Daily | null;
	rivers: readonly Daily[];
	exts: readonly Daily[];
	take: Daily | null;
	rcv: Daily | null;
	evap: Daily | null;
	seepLost: Daily | null;
}

/**
 * One source's sums over the days `from` … `to` (epoch days) of a water year:
 * the use before the dam draw is netted (`modelled`), what went into the dam
 * and was counted elsewhere (`toDam`), the dam draw and the dam's losses.
 * compareAllocations' loop over a year's days, in its own function (the
 * day-loop rule, docs/engine-audit.md § Day loops and kept objects): the
 * year's row is built by the caller, which has no day loop. The additions are
 * in the order they were in before the loop moved.
 */
function yearUseOver(source: AllocationWaterSource, x: UseSeries, start: number, from: number, to: number): { modelled: number; toDam: number; damDraw: number; losses: number } {
	const { supplied, gw, gd, ra, rivers, exts, take, rcv, evap, seepLost } = x;
	let modelled = 0;
	let toDam = 0;
	let damDraw = 0;
	let losses = 0;
	const atIntake = source === 'surface' && !!take;
	// A dam on the river (#507 item 7): its losses are shown beside the use, never counted in it.
	const onRiverDam = source === 'surface' && !take && !!evap;
	for (let d = from; d <= to; d++) {
		const t = d - start;
		const g = gw ? finite(gw[t]) : 0;
		const pumped = gd ? finite(gd[t]) : 0;
		if (onRiverDam) losses += finite(evap![t]) + (seepLost ? finite(seepLost[t]) : 0);
		if (source === 'groundwater') modelled += g + pumped;
		else if (atIntake) {
			// Measured at the intake (engine ≥ 1.82.0): the take is the use; the dam draw is reported only.
			modelled += finite(take![t]);
			// Water sent out of the catchment left the dam too: a draw, already counted at the intake (X1).
			damDraw += Math.max(finite(supplied[t]) - g - riverAt(ra, rivers, t), 0);
			if (exts.length) damDraw += sumAt(exts, t);
		} else {
			const surface = finite(supplied[t]) - g;
			// Water its dam rules sent out of the catchment is surface use, as a dam draw (X1).
			const out = exts.length ? sumAt(exts, t) : 0;
			modelled += exts.length ? surface + out : surface;
			if (gd || rcv) {
				toDam += pumped + (rcv ? finite(rcv[t]) : 0);
				damDraw += exts.length ? Math.max(surface - riverAt(ra, rivers, t), 0) + out : Math.max(surface - riverAt(ra, rivers, t), 0);
			}
		}
	}
	return { modelled, toDam, damDraw, losses };
}

/**
 * Compare each farm's and water user's modelled abstraction per water year
 * with the volumes registered for it, for surface water and groundwater
 * separately. Per water year y (docs/model.md §2.12):
 *
 *   groundwater(y) = Σ groundwater_used + Σ groundwater_to_dam
 *   surface(y)     = Σ intake_take                                       (a dam beside the river, engine ≥ 1.82.0)
 *                  = Σ (supplied − groundwater_used) − MIN(Σ groundwater_to_dam + Σ received_at_intake, Σ dam draw)
 *   dam draw       = MAX(supplied − groundwater_used − river side, 0) + sent out of the catchment, per day
 *
 * On a unit read by the draws, the water its dam rules sent out of the
 * catchment (engine ≥ 1.88.0, docs/engine-audit.md X1) is added to the
 * surface sum as a dam draw; measured at the intake it was counted when
 * diverted, so it is in the reported dam draw only.
 * Groundwater pumped into the dam is counted once, as groundwater, when it is
 * pumped; the dam draw attributes to it first, up to what was pumped in that
 * water year, so re-drawing it is not a second, surface take. Water from a
 * dam beside the river was counted at that dam's intake, so it is netted the
 * same way. A unit measured at the intake reports its dam draw beside the take;
 * a unit with a dam on the river reports the dam's losses (evaporation plus
 * the seepage that doesn't return, engine ≥ 1.83.0) beside its use, not in it.
 */
export function compareAllocations(input: AllocationComparisonInput): AllocationComparison {
	const tolerance = input.tolerance ?? DEFAULT_ALLOCATION_TOLERANCE;
	if (!(tolerance >= 0 && tolerance < 1)) throw new RangeError(`allocation tolerance must be in [0, 1), got ${tolerance}`);
	const start = toEpochDay(input.startDate);
	const days = input.nodes.reduce((n, x) => Math.max(n, x.supplied.length), 0);
	const end = start + Math.max(days, 1) - 1;

	// The run's water years and the part of each it covers.
	const spans: { waterYear: number; from: number; to: number; yearDays: number }[] = [];
	for (let d = start; d <= start + days - 1; ) {
		const wy = waterYearOf(d);
		const yearEnd = waterYearStart(wy + 1) - 1;
		const to = Math.min(yearEnd, start + days - 1);
		spans.push({ waterYear: wy, from: d, to, yearDays: yearEnd - waterYearStart(wy) + 1 });
		d = to + 1;
	}

	const inRun = new Set(input.nodes.map((n) => n.nodeId));
	const byNode = new Map<string, AllocationEntry[]>();
	const unmatchedAllocationIds: string[] = [];
	const notInRunAllocationIds: string[] = [];
	for (const a of input.allocations) {
		if (!(a.volumeM3PerYear >= 0) || !Number.isFinite(a.volumeM3PerYear)) throw new RangeError(`allocation ${a.id}: volume must be a finite number ≥ 0`);
		if (a.nodeId === null) unmatchedAllocationIds.push(a.id);
		else if (!inRun.has(a.nodeId)) notInRunAllocationIds.push(a.id);
		else {
			const list = byNode.get(a.nodeId) ?? [];
			list.push(a);
			byNode.set(a.nodeId, list);
		}
	}

	/** Registered m³ of `allocs` over [from, to]: each volume × its valid days there ÷ the year's days. */
	const registered = (allocs: readonly AllocationEntry[], from: number, to: number, yearDays: number) => {
		let sum = 0;
		for (const a of allocs) {
			const lo = Math.max(from, a.validFrom ? toEpochDay(a.validFrom) : -Infinity);
			const hi = Math.min(to, a.validTo ? toEpochDay(a.validTo) : Infinity);
			if (hi >= lo) sum += (a.volumeM3PerYear * (hi - lo + 1)) / yearDays;
		}
		return sum;
	};

	const nodes = input.nodes.map((n): AllocationNodeComparison => {
		const allocs = byNode.get(n.nodeId) ?? [];
		const gw = n.groundwater ?? null;
		const gd = n.groundwaterToDam ?? null;
		const ra = n.riverAbstraction ?? null;
		const rivers = (n.riverTakes ?? []).filter((x): x is ArrayLike<number | null> => !!x);
		const exts = (n.externalTransfers ?? []).filter((x): x is ArrayLike<number | null> => !!x);
		const take = n.intakeTake ?? null;
		const rcv = n.receivedAtIntake ?? null;
		const evap = n.damEvaporation ?? null;
		const seepLost = n.damSeepageLost ?? null;
		const series: UseSeries = { supplied: n.supplied, gw, gd, ra, rivers, exts, take, rcv, evap, seepLost };
		const side = (source: AllocationWaterSource): AllocationSourceComparison => {
			// A storage-only (s21b) row is not a take: it counts for storage below, never here.
			const own = allocs.filter((a) => a.waterSource === source && !isStorageOnly(a));
			const years = spans.map((s): AllocationYear => {
				const atIntake = source === 'surface' && !!take;
				// A dam on the river (#507 item 7): its losses are shown beside the use, never counted in it.
				const onRiverDam = source === 'surface' && !take && !!evap;
				// The year's sums come from a function of their own, so this row is built in a frame with no day loop.
				const { modelled: use, toDam, damDraw, losses } = yearUseOver(source, series, start, s.from, s.to);
				let modelled = use;
				// Groundwater pumped into the dam, and water counted at another dam's intake, drawn that water year (§2.12).
				if (source === 'surface' && !atIntake) modelled -= Math.min(toDam, damDraw);
				const reg = registered(own, s.from, s.to, s.yearDays);
				const covered = s.to - s.from + 1;
				return {
					waterYear: s.waterYear,
					days: covered,
					yearDays: s.yearDays,
					partial: covered < s.yearDays,
					modelledM3: modelled,
					...(atIntake ? { damDrawM3: damDraw } : {}),
					...(onRiverDam ? { damLossesM3: losses } : {}),
					registeredM3: reg,
					ratio: reg > NOTHING_M3 ? modelled / reg : null,
					status: allocationStatus(modelled, reg, tolerance)
				};
			});
			const whole = years.filter((y) => !y.partial);
			const mean = (f: (y: AllocationYear) => number) => (whole.length ? whole.reduce((s, y) => s + f(y), 0) / whole.length : null);
			return {
				waterSource: source,
				...(source === 'surface' && take ? { measuredAt: 'intake' as const } : {}),
				allocationIds: own.map((a) => a.id),
				years,
				yearsOver: whole.filter((y) => y.status === 'over').length,
				wholeYears: whole.length,
				meanModelledM3PerYear: mean((y) => y.modelledM3),
				meanRegisteredM3PerYear: mean((y) => y.registeredM3),
				...(years.some((y) => y.damLossesM3 !== undefined) ? { meanDamLossesM3PerYear: mean((y) => y.damLossesM3 ?? 0) } : {})
			};
		};
		// Storage registered for the run's days (an allocation that lapsed before the run, or starts after it, isn't the dam's
		// now): the most in force on any one day, so a dam registered again during the run (a renewal, a raised wall) counts
		// once, not once per row the run overlaps. Rows in force on the same day (a 21b row and the storage on a take) add up.
		const registeredStorage = mostInForce(
			allocs.filter((a) => a.storageM3 !== null && a.storageM3 !== undefined).map((a) => ({ value: a.storageM3!, validFrom: a.validFrom, validTo: a.validTo })),
			start,
			end
		);
		// A farm whose modelled dam holds 0 m³ has no dam to compare (engine ≥ 1.69.0): 'none', as a water user's.
		const capacity = n.kind === 'farm' && typeof n.damCapacityM3 === 'number' && n.damCapacityM3 > 0 ? n.damCapacityM3 : null;
		return {
			nodeId: n.nodeId,
			name: n.name,
			kind: n.kind,
			surface: side('surface'),
			groundwater: side('groundwater'),
			storage: {
				registeredM3: registeredStorage,
				modelledCapacityM3: capacity,
				differenceM3: registeredStorage !== null && capacity !== null ? capacity - registeredStorage : null,
				// No modelled dam (a water user, or a farm without one) is no comparison, not a dam of 0 m³.
				status: capacity === null ? 'none' : allocationStatus(capacity, registeredStorage ?? 0, tolerance)
			}
		};
	});

	return {
		tolerance,
		startDate: input.startDate,
		endDate: fromEpochDay(end),
		nodes,
		unmatchedAllocationIds,
		notInRunAllocationIds
	};
}
