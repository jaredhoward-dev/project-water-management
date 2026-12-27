// The Excel audit workbook for one farm (issue #68, docs/followups.md §
// Verification): the farm's day-by-day working columns as live Excel formulas
// over its inputs, so a spreadsheet recomputes the water balance on its own
// and a hydrologist or licensing assessor can compare its numbers with the
// model's. This module decides the columns and their formulas, as a small
// expression tree that both renders to Excel text (auditFormula) and
// evaluates here (evaluateAudit), so a test can prove the formulas the file
// carries reproduce runModel's stored numbers (audit.test.ts, over random
// networks). The browser writes the .xlsx (frontend
// lib/spreadsheet/audit/). Pure.
//
// What the workbook recomputes is the b023 FarmTemplate chain from the crop
// water requirement F to the EWR shortfall AA (the formulas of ./columns.ts
// FARM_COLUMNS). Its inputs, as values, are what that chain takes from
// outside the farm or from the demand model: the catchment's rain, the
// open-water evaporation depth, gross demand, the effective rain used, the
// demand factor, upstream inflow H, runoff I, the net transfer J and the
// cumulative EWR Z. A dam's release rule (docs/model.md §2.7a item 3) is
// carried: the release X as a formula before irrigation, from the month's
// amount (an input column), the outlet and what the dam holds, and G, P and
// U with it. So is a river pump under each supply rule (river first,
// trigger, run of river; docs/model.md §2.7a): what it takes Gr as a formula,
// from the flow below the dam above a pass-inflow release's target, up to the
// pump's capacity, before the dam (after it under run of river, where K = M =
// O = 0), with G, P and U reading it; under trigger a working column carries
// from row to row whether the unit is on the river (from the day the
// start-of-day storage is below the trigger until it is back at the stop
// level). So are boreholes (docs/model.md §2.7d): a working column
// per borehole for what it pumps, in the supply order, each within its
// capacity and its annual cap from 1 October, and the stream depletion store
// and what the river owes. So are river off-takes (docs/model.md §2.6a): what
// they deliver into the unit, take from the flow leaving it and seep back below
// it are input columns (they are settled between units, as the transfer J is),
// and the formulas carry what the unit does with them: the water that meets
// its demand first, what tops up its dam, what flows on, the demand left for
// its own sources, and U less what the off-takes took plus the seepage back. So are
// demand objects (docs/model.md §2.7f): each object's demand from its month's
// amount, its demand factor and its schedule (input columns) and its
// basic-needs floor (under a full allocation's demand factor, an input column too, the amount × the schedule × that
// factor first, then the demand factor, the floor on the scaled demand; docs/model.md §2.12a), D as the crops' abstraction plus theirs, G shared between
// the crops and the objects by supply level (a working column per level for
// what it asks and what is left for it), and T as each part's own return share.
// So are river abstractions beside the dam (docs/model.md §2.7j): the dam side is asked for the
// dam-sourced demands only (two working columns stand where D and G do), each abstraction takes from the flow past
// the dam by supply level within its pump (three working columns per level), and G, T and U read the takes. One with
// a pool draws what the flow left unmet from it, and the pools refill last from the flow left, each pool's storage
// carried from row to row.
// A farm with a feature whose rules the formulas don't
// carry yet (river off-takes into it of which only some top up its dam, demand
// objects under a full allocation's demand factor in a run saved before engine 1.70.0, a pool at a river abstraction in a run saved before engine 1.86.0, priority users downstream, an allocation cap, a storage reset, a
// survey curve, a hands-off flow, River to dam by month, a daily A-pan
// series on a dam, a dam capacity that changes over the run, a drought restriction rule) gets `unsupported` instead, naming each, rather than a
// workbook whose numbers would disagree.
import { cropSharesOf, REMOTE_SERIES } from '../network/cropSupply';
import { upgradeLegacyInput } from '../demand';
import { monthOfEpochDay, toEpochDay } from '../calendar';
import { ALLOCATION_SERIES } from '../allocations/mode';
import { boreholeOf, boreholesByNode } from '../network/boreholes';
import { resolveDamCurve, resolveRelease } from '../network/dam';
import { BASIC_NEEDS_SERIES, basicNeedsM3Day, DEMAND_OBJECT_SERIES, demandObjectsByNode, objectDemandKey, objectMonthlyM3Day, objectReturnShare, objectSuppliedKey, parseDemandObjectKey, supplyLevels } from '../network/demandObjects';
import { scheduleFactors } from '../network/demandSchedule';
import { abstractionStartDay } from '../network/development';
import { RIVER_TAKE_SERIES, riverPoolKey, riverPumpLimitedKey, riverShortKey, riverSourcesOf, riverTakeKey } from '../network/riverSource';
import { isRiverOfftake } from '../network/offtake';
import { canMove, farmRules } from '../network/transferSeries';
import { BASEFLOW_GAIN_SERIES, BASEFLOW_LOSS_SERIES } from '../network/baseflow';
import { onRiverDam, operatingOf, supplyOf } from '../network/supply';
import { runReturnFlow, type ModelInput, type NetworkNode } from '../project';
import { dailyDemandFactor, damWorkings, lakeEvaporationMmDay, objectsScaledFirstForRun, onRiverDamForRun, poolsStorageOnlyForRun, runEfficiency } from './workings';

// ── Expressions ──────────────────────────────────────────────────────────────

/**
 * A formula: a number, a parameter (a fixed cell), a column on the same row
 * (`prev`: the row above, or the column's starting parameter on the first
 * row), a binary operation, MIN / MAX, or a choice on a < b (Excel's IF).
 */
export type AuditExpr =
	| number
	| { param: string }
	| { col: string; prev?: true }
	| { op: '+' | '-' | '*' | '/' | '^'; a: AuditExpr; b: AuditExpr }
	| { fn: 'MIN' | 'MAX'; args: AuditExpr[] }
	| { less: [AuditExpr, AuditExpr]; then: AuditExpr; else: AuditExpr };

const P = (param: string): AuditExpr => ({ param });
const C = (col: string): AuditExpr => ({ col });
const prev = (col: string): AuditExpr => ({ col, prev: true });
/** Left to right, as the engine adds: ((a + b) − c) + d … */
const chain = (first: AuditExpr, ...rest: ['+' | '-', AuditExpr][]): AuditExpr => rest.reduce<AuditExpr>((a, [op, b]) => ({ op, a, b }), first);
const add = (a: AuditExpr, b: AuditExpr): AuditExpr => ({ op: '+', a, b });
const sub = (a: AuditExpr, b: AuditExpr): AuditExpr => ({ op: '-', a, b });
const mul = (a: AuditExpr, b: AuditExpr): AuditExpr => ({ op: '*', a, b });
const div = (a: AuditExpr, b: AuditExpr): AuditExpr => ({ op: '/', a, b });
const pow = (a: AuditExpr, b: AuditExpr): AuditExpr => ({ op: '^', a, b });
const min = (...args: AuditExpr[]): AuditExpr => ({ fn: 'MIN', args });
const max = (...args: AuditExpr[]): AuditExpr => ({ fn: 'MAX', args });
/** IF(a < b, then, otherwise). */
const ifLess = (a: AuditExpr, b: AuditExpr, then: AuditExpr, otherwise: AuditExpr): AuditExpr => ({ less: [a, b], then, else: otherwise });

const PREC = { '+': 1, '-': 1, '*': 2, '/': 2, '^': 3 } as const;

/**
 * Excel formula text (without the leading `=`) for `e`. `ref` gives a
 * column's cell on this row (or the row above, or its starting parameter on
 * the first row), `param` a parameter's cell. Parentheses keep the tree's
 * order exactly: a child of lower precedence, and a right child of equal
 * precedence, is parenthesised, so Excel evaluates the operations in the
 * order evaluateAudit does and rounds the same way.
 */
export function auditFormula(e: AuditExpr, ref: (col: string, prev: boolean) => string, param: (id: string) => string): string {
	const go = (x: AuditExpr): string => {
		if (typeof x === 'number') return numberText(x);
		if ('param' in x) return param(x.param);
		if ('col' in x) return ref(x.col, !!x.prev);
		if ('fn' in x) return `${x.fn}(${x.args.map(go).join(',')})`;
		if ('less' in x) return `IF(${wrap(x.less[0], false, '+')}<${wrap(x.less[1], false, '+')},${go(x.then)},${go(x.else)})`;
		return `${wrap(x.a, false, x.op)}${x.op}${wrap(x.b, true, x.op)}`;
	};
	// A child under `op` (a comparison's side counts as under +: nothing binds looser than <).
	const wrap = (c: AuditExpr, right: boolean, op: keyof typeof PREC): string => {
		const s = go(c);
		if (typeof c === 'number' || !('op' in c)) return s;
		return PREC[c.op] < PREC[op] || (right && PREC[c.op] === PREC[op]) || (!right && op === '^') ? `(${s})` : s;
	};
	return go(e);
}

/** A number as Excel reads it back exactly (shortest round-trip text; no exponent Excel can't parse). */
function numberText(x: number): string {
	if (!Number.isFinite(x)) throw new Error(`audit: ${x} has no Excel form`);
	const s = String(x);
	return x < 0 ? `(${s})` : s;
}

/** `e` on one row: `col(key, prev)` gives a column's value (the row above's for `prev`), `param(id)` a parameter's. */
export function evaluateExpr(e: AuditExpr, col: (key: string, prev: boolean) => number, param: (id: string) => number): number {
	if (typeof e === 'number') return e;
	if ('param' in e) return param(e.param);
	if ('col' in e) return col(e.col, !!e.prev);
	if ('fn' in e) {
		const v = e.args.map((a) => evaluateExpr(a, col, param));
		return e.fn === 'MIN' ? Math.min(...v) : Math.max(...v);
	}
	if ('less' in e) return evaluateExpr(evaluateExpr(e.less[0], col, param) < evaluateExpr(e.less[1], col, param) ? e.then : e.else, col, param);
	const a = evaluateExpr(e.a, col, param);
	const b = evaluateExpr(e.b, col, param);
	switch (e.op) {
		case '+':
			return a + b;
		case '-':
			return a - b;
		case '*':
			return a * b;
		case '/':
			return a / b;
		case '^':
			return Math.pow(a, b);
	}
}

// ── The plan ─────────────────────────────────────────────────────────────────

/** A fixed input: one cell on the workbook's Parameters sheet. */
export interface AuditParam {
	id: string;
	label: string;
	unit: string | null;
	value: number;
}

/** One column of the audit sheet: an input (values by day) or a formula. */
export interface AuditColumn {
	/** The run_series key (a formula column's model values are that series), or the input's own key. */
	key: string;
	/** FarmTemplate column letter, when it has one (./columns.ts). */
	letter: string | null;
	label: string;
	unit: string;
	/** An input's values by day; null = no value that day (a gap, read as 0). */
	values?: (number | null)[];
	/** A formula column's formula. */
	expr?: AuditExpr;
	/**
	 * A formula column's model values by day (the run's stored series), for the comparison. A working
	 * column (a formula the run stores no series for: the trigger supply rule's switch) has none, and
	 * is compared with nothing.
	 */
	model?: ArrayLike<number>;
}

/** A formula column (its formula may be a bare number: a farm without a dam has area 0). */
export const isFormula = (c: AuditColumn): c is AuditColumn & { expr: AuditExpr } => c.expr !== undefined;
/** A formula column the run stores a series for, so the workbook compares the two. */
export const isCompared = (c: AuditColumn): c is AuditColumn & { expr: AuditExpr; model: ArrayLike<number> } => c.expr !== undefined && c.model !== undefined;

export interface FarmAuditPlan {
	nodeId: string;
	name: string;
	startDate: string;
	days: number;
	params: AuditParam[];
	/** Inputs first, then the formula columns in the order they compute. */
	columns: AuditColumn[];
	/** Starting values of the columns referred to on the row above: column key → parameter id. */
	initial: Record<string, string>;
}

/** What the plan reads of a run: its settings and model snapshot and its stored daily series. */
export interface AuditRun {
	settings: ModelInput['settings'];
	model: ModelInput['model'];
	startDate: string;
	days: number;
	/** Run days whose A-pan came from a daily series (RunSummary.apanDaily.dailyDays); 0 or absent without one. */
	apanDailyDays?: number;
	/** The engine that saved the run (an unknown dam's estimated area changed in 1.63.0); absent = this engine. */
	engineVersion?: string;
	/** The farm's stored series by key. */
	farm: ReadonlyMap<string, ArrayLike<number | null>>;
	/** The catchment's stored series by key (rain_final). */
	catchment: ReadonlyMap<string, ArrayLike<number | null>>;
}

/** Series whose presence on the farm means a feature the formulas don't carry yet, and what to call it. */
export const AUDIT_UNSUPPORTED_SERIES: [key: string, feature: string][] = [
	['dam_storage_set', 'a dam storage reset'],
	// Engine ≥ 1.73.0: a crop supply table's share from another unit's dam, at both ends.
	[REMOTE_SERIES.in.key, 'crops supplied from another unit’s dam'],
	[REMOTE_SERIES.out.key, 'its dam supplying other units’ crops'],
	[ALLOCATION_SERIES.surfaceRoom.key, 'an allocation cap'],
	[ALLOCATION_SERIES.groundwaterRoom.key, 'an allocation cap'],
	[ALLOCATION_SERIES.surfaceLeft.key, 'an allocation cap'],
	[ALLOCATION_SERIES.groundwaterLeft.key, 'an allocation cap'],
	['senior_requirement', 'priority water users downstream'],
	['dam_capacity', 'a dam capacity that changes over the run (sediment or an in-service date)'],
	// Engine ≥ 1.54.0: the day's level cuts what the sources are asked for.
	['restricted_demand', 'a drought restriction rule'],
	// Engine ≥ 1.54.0: a unit's own level under the 'own' basis (always beside its restricted demand).
	['restriction_level', 'a drought restriction rule'],
	// Engine 1.86.0: a unit's base-flow loss and gain change the runoff the split reads (docs/model.md §2.6b).
	[BASEFLOW_LOSS_SERIES.key, 'a base-flow loss'],
	[BASEFLOW_GAIN_SERIES.key, 'a base-flow gain']
];

/** The farm series the formulas compare against (and the inputs they read). */
export const AUDIT_REQUIRED_SERIES = ['gross_demand', 'effective_rain', 'crop_requirement', 'demand', 'supplied', 'inflow_upstream', 'runoff', 'transfer', 'upstream_to_dam', 'upstream_below_dam', 'runoff_to_dam', 'runoff_below_dam', 'diverted_to_dam', 'dam_area', 'rain_on_dam', 'dam_evaporation', 'dam_seepage', 'interim_storage', 'dam_storage', 'spill', 'below_dam_not_diverted', 'return_flow', 'outflow', 'balance_residual', 'deficit', 'ewr_cumulative', 'ewr_shortfall'];

/** The farm series a farm river off-takes deliver into also needs (beside offtake_in, whose presence says so). */
export const AUDIT_OFFTAKE_IN_SERIES = ['offtake_used', 'offtake_to_dam'];

/** What the plan says of a farm whose off-takes in don't all top up its dam (or all not). */
export const AUDIT_MIXED_TOP_UP = 'river off-takes into it of which only some top up its dam';

/**
 * What the plan says of a farm with demand objects on a run with a full allocation's demand factor that an engine
 * before 1.70.0 saved: it scaled each object's demand after its demand factor and its basic-needs floor, where the
 * object demand formula scales it before both, as the engine has since (docs/model.md §2.12a).
 */
export const AUDIT_OBJECTS_FULL_ALLOCATION = 'demand objects under a full allocation’s demand factor, in a run saved before engine 1.70.0';

/**
 * What the plan says of a farm with a pool at a river abstraction (docs/model.md §2.7j) on a run an engine before
 * 1.86.0 saved: it took open-water evaporation off the pool each day, from a surface estimated from its capacity,
 * where the pool formulas carry storage only, as the engine has since.
 */
export const AUDIT_RIVER_POOL_EVAPORATION = 'a pool at a river abstraction, in a run saved before engine 1.86.0';

/** The farm series a farm with boreholes also needs (groundwater_to_dam too when one pumps into the dam). */
export const AUDIT_BOREHOLE_SERIES = ['groundwater_used', 'baseflow_depletion', 'depletion_deficit', 'depletion_store'];

/**
 * FarmTemplate letters of the columns that have one, as ./columns.ts
 * FARM_COLUMNS gives them (audit.test.ts holds the two together); here so
 * the export worker doesn't load that catalogue's formula texts.
 */
const LETTER: Record<string, string> = {
	crop_requirement: 'F',
	supplied: 'G',
	river_abstraction: 'Gr',
	inflow_upstream: 'H',
	runoff: 'I',
	transfer: 'J',
	upstream_to_dam: 'K',
	upstream_below_dam: 'L',
	runoff_to_dam: 'M',
	runoff_below_dam: 'N',
	diverted_to_dam: 'O',
	interim_storage: 'P',
	dam_storage: 'Q',
	dam_release: 'X',
	groundwater_used: 'GW',
	groundwater_to_dam: 'GWd',
	depletion_store: 'Sd',
	baseflow_depletion: 'Dep',
	depletion_deficit: 'Dd',
	spill: 'R',
	below_dam_not_diverted: 'S',
	return_flow: 'T',
	outflow: 'U',
	balance_residual: 'V',
	deficit: 'W',
	ewr_cumulative: 'Z',
	ewr_shortfall: 'AA'
};

/**
 * The audit plan for farm `nodeId` of a run, or the reasons the workbook
 * can't recompute it (unsupported features, a run saved without a column
 * it needs, a node that isn't a farm).
 */
export function farmAuditPlan(run: AuditRun, nodeId: string): { plan: FarmAuditPlan } | { unsupported: string[] } {
	const model = upgradeLegacyInput(run.model, run.settings?.apanMm);
	const n = model.nodes.find((x) => x.id === nodeId) as NetworkNode | undefined;
	if (!n) return { unsupported: ['the run has no such unit'] };
	if (n.kind !== 'farm') return { unsupported: [`it is a ${n.kind === 'gauge' ? 'gauge' : 'water user'}, not a farm`] };
	const why = new Set<string>();
	for (const [key, feature] of AUDIT_UNSUPPORTED_SERIES) if (run.farm.has(key)) why.add(feature);
	// Demand objects (docs/model.md §2.7f) are carried; the run stores each one's demand and supply exactly when the
	// model has it enabled on the unit. A full allocation's demand factor scales an object's demand before its own
	// factor and floor (engine ≥ 1.70.0), and the object demand formula takes it as an input column; an older run
	// scaled it after both, which the formula doesn't write.
	const objects = demandObjectsByNode(model, []).get(n.id) ?? [];
	for (const o of objects) for (const k of [objectDemandKey(o.id), objectSuppliedKey(o.id)]) if (!run.farm.has(k)) why.add(`no ${k} column (a run saved by an older engine)`);
	for (const k of run.farm.keys()) {
		const parsed = parseDemandObjectKey(k);
		if (parsed && !objects.some((o) => o.id === parsed.id)) why.add(`an ${k} column without that demand object in the run’s model`);
	}
	const allocated = objects.length > 0 && run.farm.has(ALLOCATION_SERIES.demandFactor.key);
	if (allocated && !objectsScaledFirstForRun(run.engineVersion)) why.add(AUDIT_OBJECTS_FULL_ALLOCATION);
	const objectFloors = objects.map((o) => basicNeedsM3Day(o));
	if (run.farm.has(BASIC_NEEDS_SERIES.key) !== objectFloors.some((f) => f !== null)) why.add(run.farm.has(BASIC_NEEDS_SERIES.key) ? `a ${BASIC_NEEDS_SERIES.key} column without a demand object with a basic-needs floor in the run’s model` : `no ${BASIC_NEEDS_SERIES.key} column (a run saved by an older engine)`);
	// River abstractions beside the dam (engine ≥ 1.65.0, docs/model.md §2.7j) are carried: the dam side is asked for the
	// dam-sourced demands only, and each abstraction takes from the flow past the dam, by supply level, within its pump.
	// One with a pool draws it after the flow and refills it last; an engine before 1.86.0 also took evaporation off it.
	const riv = riverSourcesOf(n, objects.length ? objects : undefined, []).river;
	const takes = riv?.takes ?? [];
	if (takes.some((x) => x.pool) && !poolsStorageOnlyForRun(run.engineVersion)) why.add(AUDIT_RIVER_POOL_EVAPORATION);
	for (const x of takes) if (!run.farm.has(riverTakeKey(x.key))) why.add(`no ${riverTakeKey(x.key)} column (a run saved by an older engine)`);
	for (const x of takes) if (x.pool && !run.farm.has(riverPoolKey(x.key))) why.add(`no ${riverPoolKey(x.key)} column (a run saved by an older engine)`);
	for (const k of run.farm.keys()) {
		if (k.startsWith(RIVER_TAKE_SERIES.take.prefix) && !takes.some((x) => riverTakeKey(x.key) === k)) why.add(`a ${k} column without that river abstraction in the run’s model`);
		if (k.startsWith(RIVER_TAKE_SERIES.pool.prefix) && !takes.some((x) => x.pool && riverPoolKey(x.key) === k)) why.add(`a ${k} column without that pool in the run’s model`);
	}
	// A crop supply table that splits the crops (engine ≥ 1.73.0): the dam side is asked for its share only.
	if (cropSharesOf(n, []).shares) why.add('a crop supply table that splits the crops between sources');
	// Operating rules (engine ≥ 1.32.0): they change O by month and by the day's flow.
	const ops = operatingOf(n, []);
	// A dam on the river takes no River to dam (engine ≥ 1.68.0); an older run's took it as entered.
	const onRiver = onRiverDamForRun(n, run.engineVersion);
	if (ops.handsOff) why.add('a hands-off flow');
	if (ops.divertM3DayByMonth || (!onRiver && onRiverDam(n) && Array.isArray(n.divertMonthlyM3Day))) why.add('River to dam by month');
	const cap = n.damCapacityM3 > 0 ? n.damCapacityM3 : 0;
	if (cap > 0 && resolveDamCurve(n)) why.add('a dam survey curve');
	if (cap > 0 && (run.apanDailyDays ?? 0) > 0) why.add("a daily A-pan series (the dam's evaporation)");
	for (const k of AUDIT_REQUIRED_SERIES) if (!run.farm.has(k)) why.add(`no ${k} column (a run saved by an older engine)`);
	if (damWorkings(n).seepReturn < 1 && !run.farm.has('dam_seepage_lost')) why.add('no dam_seepage_lost column (a run saved by an older engine)');
	// A release rule (docs/model.md §2.7a item 3) is carried; the run stores its release exactly when the model has one.
	const rel = resolveRelease(n, []);
	if (rel && !run.farm.has('dam_release')) why.add('no dam_release column (a run saved by an older engine)');
	if (!rel && run.farm.has('dam_release')) why.add('a dam_release column without a release rule in the run’s model');
	// A river pump (docs/model.md §2.7a) is carried; the run stores what it took exactly when the model has a
	// supply rule that pumps from the river.
	const sup = supplyOf(n, []).supply;
	if (sup && !run.farm.has('river_abstraction')) why.add('no river_abstraction column (a run saved by an older engine)');
	if (!sup && run.farm.has('river_abstraction')) why.add('a river_abstraction column without a supply rule that pumps from the river in the run’s model');
	// Boreholes (docs/model.md §2.7d) are carried; the run stores their columns exactly when the model has a unit that can pump.
	const bore = boreholeOf(n, boreholesByNode(model, []).get(n.id) ?? [], []).borehole;
	const units = bore?.units ?? [];
	if (bore) for (const k of [...AUDIT_BOREHOLE_SERIES, ...(units.some((u) => u.toDam) ? ['groundwater_to_dam'] : [])]) if (!run.farm.has(k)) why.add(`no ${k} column (a run saved by an older engine)`);
	if (!bore && run.farm.has('groundwater_used')) why.add('a groundwater_used column without a borehole that pumps in the run’s model');
	// River off-takes (docs/model.md §2.6a) are carried: what arrives, what is taken from the flow leaving the unit
	// and what seeps back below it are inputs; the run stores what the unit did with the water that arrived exactly
	// when some can arrive. The share of it that tops up the dam is the top-up rules' share of what arrived, which
	// the farm's own columns give only when every rule into it tops up, or none does.
	const xIn = run.farm.has('offtake_in');
	const xOut = run.farm.has('offtake_out');
	const xRet = run.farm.has('offtake_loss_return');
	for (const k of AUDIT_OFFTAKE_IN_SERIES) {
		if (xIn && !run.farm.has(k)) why.add(`no ${k} column (a run saved by an older engine)`);
		if (!xIn && run.farm.has(k)) why.add(`a ${k} column without an offtake_in column`);
	}
	// Only the rules the run ran (farmRules, which asks planOfftakes: not one from a gauge or whose destination drains
	// into its source) and that can move water: a skipped rule's top-up flag says nothing of the water that arrived.
	const into = xIn ? farmRules(model.transfers, model.nodes).filter((tr) => isRiverOfftake(tr) && tr.toNodeId === n.id && canMove(tr)) : [];
	const topUp = into.some((tr) => tr.topUpDam === true);
	if (topUp && into.some((tr) => tr.topUpDam !== true)) why.add(AUDIT_MIXED_TOP_UP);
	if (!run.catchment.has('rain_final')) why.add('no catchment rain column (a run saved by an older engine)');
	if (why.size) return { unsupported: [...why] };

	const days = run.days;
	const series = (k: string) => run.farm.get(k)!;
	const day0 = toEpochDay(run.startDate);
	const { areaFull, b, seep, seepReturn } = damWorkings(n, run.engineVersion);
	const e = runEfficiency({ settings: run.settings, model }, n);
	const lostShare = seepReturn < 1;

	// The demand factor on each day, as runModel applies it to F: the demand.scale factor from
	// settings.demandFactorFrom on, × a full allocation's factor (engine ≥ 1.18.0); 0 before the
	// unit's abstraction date (engine ≥ 1.30.0).
	// × the crops' own factor (engine ≥ 1.45.0, demand.scale with part 'crops').
	const df = Array.from(dailyDemandFactor(run.settings, n, day0, days, run.farm.get(ALLOCATION_SERIES.demandFactor.key), 'crops').perDay);
	const evap = lakeEvaporationMmDay({ settings: run.settings, model }, run.startDate, days, n.id);
	const cell = (v: number | null | undefined) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
	const values = (xs: ArrayLike<number | null>) => Array.from({ length: days }, (_, t) => cell(xs[t]));

	const bp = (k: number, what: string) => `borehole_${k + 1}_${what}`;
	const MODE = ['supplemental', 'primary', 'emergency'] as const;
	const op = (k: number, what: string) => `object_${k + 1}_${what}`;
	const ta = (a: number, what: string) => `river_take_${a + 1}_${what}`;
	const tp = (a: number) => ta(a, 'pump');
	const pooled = takes.map((_, a) => a).filter((a) => takes[a]!.pool);
	// With river abstractions the dam side (the dam, the unit's river pump, the boreholes, off-take water) is asked for
	// the dam-sourced demands only and supplies only them: two working columns stand where D and G do without one.
	const DK = riv ? 'dam_side_demand' : 'demand';
	const GK = riv ? 'dam_side_supplied' : 'supplied';
	const onRiverObj = (k: number) => !!riv && riv.objOnRiver[k] === 1;
	const cropsOnDam = !riv?.cropsOnRiver;
	const params: AuditParam[] = [
		{ id: 'capacity', label: 'Dam capacity', unit: 'm³', value: cap },
		{ id: 'initial', label: 'Dam storage at the start (initial % × capacity)', unit: 'm³', value: n.damInitialPct * cap },
		{ id: 'dead', label: 'Dead storage (minimum operating level × capacity)', unit: 'm³', value: n.damMinPct * cap },
		{ id: 'area_full', label: 'Full-supply area A_full', unit: 'm²', value: areaFull },
		{ id: 'b', label: 'Area exponent b (A = A_full × (Q ÷ capacity)^b)', unit: null, value: b },
		{ id: 'seepage', label: 'Seepage per day (share of Q[t−1])', unit: null, value: seep },
		...(lostShare ? [{ id: 'seepage_return', label: 'Share of the seepage returning below the dam', unit: null, value: seepReturn }] : []),
		...(rel && Number.isFinite(rel.outletM3Day) ? [{ id: 'outlet', label: 'Outlet capacity (the most the dam can release in a day)', unit: 'm³/day', value: rel.outletM3Day }] : []),
		{ id: 'pct_upstream', label: '% of upstream inflow to the dam', unit: null, value: n.pctUpstreamToDam },
		{ id: 'pct_runoff', label: '% of runoff to the dam', unit: null, value: n.pctRunoffToDam },
		...(sup && Number.isFinite(sup.pumpM3Day) ? [{ id: 'pump', label: 'River pump capacity (the most it takes from the river in a day)', unit: 'm³/day', value: sup.pumpM3Day }] : []),
		...(sup?.rule === 2
			? [
					{ id: 'supply_trigger', label: 'Supply rule: pump from the river once the start-of-day storage is below this (trigger × capacity)', unit: 'm³', value: sup.triggerM3 },
					{ id: 'supply_stop', label: 'Supply rule: back to the dam once the start-of-day storage is at least this (stop level × capacity)', unit: 'm³', value: sup.stopM3 },
					{ id: 'on_river_start', label: 'Supply rule: on the river before the first day (0 = on the dam)', unit: null, value: 0 }
				]
			: []),
		...(onRiver ? [{ id: 'divert', label: 'Diversion capacity (0: the dam is on the river)', unit: 'm³/day', value: 0 }] : Number.isFinite(n.divertCapacityM3Day) ? [{ id: 'divert', label: 'Diversion capacity', unit: 'm³/day', value: n.divertCapacityM3Day }] : []),
		...units.flatMap((u, k): AuditParam[] => [
			{ id: bp(k, 'capacity'), label: `${u.name}: the most it pumps in a day (${MODE[u.mode]}, ${u.toDam ? 'into the dam' : 'straight to the crop'})`, unit: 'm³/day', value: u.capacityM3Day },
			...(Number.isFinite(u.annualCapM3)
				? [
						{ id: bp(k, 'annual'), label: `${u.name}: the most it pumps in a water year (from 1 October)`, unit: 'm³', value: u.annualCapM3 },
						{ id: bp(k, 'year_start'), label: `${u.name}: pumped this water year before the first day`, unit: 'm³', value: 0 }
					]
				: []),
			...(u.mode === 2 ? [{ id: bp(k, 'trigger'), label: `${u.name}: pumps while the start-of-day storage is below this (its level × capacity)`, unit: 'm³', value: u.triggerM3 }] : []),
			...(u.depletionFrac > 0 ? [{ id: bp(k, 'depletion'), label: `${u.name}: share d of what it pumps that the river loses`, unit: null, value: u.depletionFrac }] : [])
		]),
		...(bore
			? [
					{ id: 'depletion_release', label: 'Stream depletion: share of the lag store falling due each day (1 − e^(−1/lag days); 1 = no lag)', unit: null, value: bore.depletionAlpha },
					{ id: 'depletion_store_start', label: 'Stream depletion still to come before the first day (lag store)', unit: 'm³', value: 0 },
					{ id: 'depletion_deficit_start', label: 'Stream depletion owed to the river before the first day', unit: 'm³', value: 0 }
				]
			: []),
		{ id: 'efficiency', label: 'Irrigation efficiency e', unit: null, value: e },
		{ id: 'return', label: objects.length ? 'Return flow r (share of the water supplied to the crops reaching the river, at most 1 − e)' : 'Return flow r (share of the water supplied G reaching the river, at most 1 − e)', unit: null, value: runReturnFlow(n.returnFlowFraction, e) },
		...takes.flatMap((x, a): AuditParam[] => (Number.isFinite(x.pumpM3Day) ? [{ id: tp(a), label: `River abstraction "${x.name}": pump capacity (the most it takes from the river in a day)`, unit: 'm³/day', value: x.pumpM3Day }] : [])),
		...pooled.flatMap((a): AuditParam[] => [
			{ id: ta(a, 'pool'), label: `River abstraction "${takes[a]!.name}": pool capacity`, unit: 'm³', value: takes[a]!.pool!.capM3 },
			{ id: ta(a, 'pool_start'), label: `River abstraction "${takes[a]!.name}": in its pool before the first day (full)`, unit: 'm³', value: takes[a]!.pool!.capM3 }
		]),
		...objects.flatMap((o, k): AuditParam[] => [
			{ id: op(k, 'return'), label: `${o.name}: share of what it is supplied that returns to the river below the unit (0 when piped out of the catchment)`, unit: null, value: objectReturnShare(o) },
			...(objectFloors[k] !== null ? [{ id: op(k, 'floor'), label: `${o.name}: basic-needs floor (a demand factor below 1 never takes it below MIN(this, its demand without the factor${allocated ? ', after the full allocation’s' : ''}))`, unit: 'm³/day', value: objectFloors[k]! }] : [])
		])
	];

	const input = (key: string, label: string, unit: string, vs: (number | null)[]): AuditColumn => ({ key, letter: LETTER[key] ?? null, label, unit, values: vs });
	/** A working column: a formula the run stores no series for, compared with nothing. */
	const working = (key: string, label: string, unit: string, expr: AuditExpr): AuditColumn => ({ key, letter: null, label, unit, expr });
	const formula = (key: string, label: string, unit: string, expr: AuditExpr): AuditColumn => ({ key, letter: LETTER[key] ?? null, label, unit, expr, model: series(key) as ArrayLike<number> });

	// What is in the dam once today's transfer has landed: evaporation, then seepage, take at most this.
	const there = max(chain(prev('dam_storage'), ['+', C('rain_on_dam')], ['+', C('transfer')]), 0);
	const evRaw = div(mul(C('lake_evaporation'), C('dam_area')), 1000);
	const evLimited = b > 1 ? min(evRaw, div(mul(sub(1, P('seepage')), max(prev('dam_storage'), 0)), P('b'))) : evRaw;
	// Q[t−1] + rain on dam − evaporation − seepage + M + O + K + J: what the dam could give today.
	const avail0 = chain(prev('dam_storage'), ['+', C('rain_on_dam')], ['-', C('dam_evaporation')], ['-', C('dam_seepage')], ['+', C('runoff_to_dam')], ['+', C('diverted_to_dam')], ['+', C('upstream_to_dam')], ['+', C('transfer')], ...(topUp ? [['+', C('offtake_to_dam')] as ['+', AuditExpr]] : []));
	// River off-take water (docs/model.md §2.6a): it meets the unit's demand first, MIN(what arrived, D); what is
	// left tops up the dam when the rules say so (it is in `avail0` above, before the release) and flows on
	// otherwise; the unit's own sources (dam, river pump, boreholes) are asked for the demand left.
	const Dfull = C(DK);
	const D = xIn ? C('demand_left') : Dfull;
	const offtakeColumns = (): AuditColumn[] => [
		formula('offtake_used', 'River off-take water that met the demand directly (part of G)', 'm³/day', min(C('offtake_in'), Dfull)),
		formula('offtake_to_dam', topUp ? 'River off-take water that went into the dam (what the demand left; its rules top up the dam)' : 'River off-take water that went into the dam (none: its rules don’t top up the dam)', 'm³/day', topUp ? sub(C('offtake_in'), C('offtake_used')) : 0),
		working('offtake_passed', 'River off-take water that flowed on (not used, not into the dam; joins the outflow)', 'm³/day', sub(sub(C('offtake_in'), C('offtake_used')), C('offtake_to_dam'))),
		working('demand_left', 'Demand left for the unit’s own sources (after the off-take water)', 'm³/day', sub(Dfull, C('offtake_used')))
	];
	// The release (docs/model.md §2.7a item 3), before irrigation, from what the dam holds once its losses and
	// inflows are in (never less than nothing), at most the outlet. Pass inflow: today's inflow K + M + O, up to
	// what the river below the wall still lacks of its target (the month's amount, or Z without amounts), dead
	// storage included. Fixed: the month's amount, from the storage above dead storage.
	const outlet = rel && Number.isFinite(rel.outletM3Day) ? [P('outlet')] : [];
	const passing = sub(add(C('upstream_below_dam'), C('runoff_below_dam')), C('diverted_to_dam'));
	const release = !rel
		? null
		: rel.rule === 1
			? max(0, min(add(add(C('upstream_to_dam'), C('runoff_to_dam')), C('diverted_to_dam')), sub(rel.m3DayByMonth ? C('release_amount') : C('ewr_cumulative'), passing), ...outlet, max(avail0, 0)))
			: max(0, min(C('release_amount'), ...outlet, sub(max(avail0, 0), P('dead'))));
	const releaseAmount = rel?.m3DayByMonth ? Array.from({ length: days }, (_, t) => rel.m3DayByMonth![monthOfEpochDay(day0 + t)]!) : null;
	// What the dam could give irrigation today: the same, less the release.
	const avail = release ? sub(avail0, C('dam_release')) : avail0;
	// The river pump (docs/model.md §2.7a): from the flow below the dam, S = L + N − O, above what a pass-inflow
	// release keeps there (its month's amount, or Z; a unit with no dam has no release to keep it for), at most the pump's capacity and the demand. River first: before
	// the dam, which gives what the river leaves. Trigger: the same on the days the unit is on the river (the working
	// column on_river, 1 or 0), nothing on the others. Run of river (no dam; K = M = O = 0): after what a transfer in gave.
	const ror = sup?.rule === 3;
	const fromDam = max(sub(avail, P('dead')), 0);
	const pumpAny = max(0, min(...(sup && Number.isFinite(sup.pumpM3Day) ? [P('pump')] : []), rel && rel.rule === 1 && cap > 0 ? sub(passing, rel.m3DayByMonth ? C('release_amount') : C('ewr_cumulative')) : passing));
	const pumpRoom = !sup ? null : sup.rule === 2 ? ifLess(0, C('on_river'), pumpAny, 0) : pumpAny;
	// On the river from the day Q[t−1] < trigger until the day Q[t−1] ≥ stop.
	const onRiverToday = ifLess(0, prev('on_river'), ifLess(prev('dam_storage'), P('supply_stop'), 1, 0), ifLess(prev('dam_storage'), P('supply_trigger'), 1, 0));
	const fromRiver = !pumpRoom ? null : ror ? max(0, min(pumpRoom, sub(D, min(fromDam, D)))) : max(0, min(pumpRoom, D));
	const ownSupplied = !fromRiver ? min(fromDam, D) : ror ? add(min(fromDam, D), C('river_abstraction')) : add(min(fromDam, sub(D, C('river_abstraction'))), C('river_abstraction'));
	const supplied = xIn ? add(C('offtake_used'), ownSupplied) : ownSupplied;
	// What the dam itself gave: G less the river pump's part and the off-take water used.
	const damGave = [fromRiver ? C('river_abstraction') : null, xIn ? C('offtake_used') : null].reduce<AuditExpr>((a, x) => (x ? sub(a, x) : a), C(GK));
	/** G of the dam side: the unit's `supplied` without river abstractions, a working column beside them. */
	const damSideSupplied = (expr: AuditExpr): AuditColumn => (riv ? working(GK, 'Supplied by the dam side (the dam, the unit’s river pump, boreholes and off-take water; to the demands that draw on the dam)', 'm³/day', expr) : formula('supplied', 'Irrigation supplied', 'm³/day', expr));
	// U once the off-takes from this unit have taken theirs (never below 0) and the canal seepage has come back below it.
	const leaving = (u: AuditExpr): AuditExpr => {
		const left = xOut ? max(0, sub(u, C('offtake_out'))) : u;
		return xRet ? add(left, C('offtake_loss_return')) : left;
	};
	const seepReturned = lostShare ? mul(C('dam_seepage'), P('seepage_return')) : C('dam_seepage');
	// Beside river abstractions: the flow past the dam less what they took (never below 0), then every return flow.
	const outflowChain = riv ? add(max(0, sub(C('river_flow_past'), C('river_taken'))), C('return_flow')) : chain(C('spill'), ['+', fromRiver ? sub(C('below_dam_not_diverted'), C('river_abstraction')) : C('below_dam_not_diverted')], ['+', C('return_flow')], ['+', seepReturned], ...(release ? [['+', C('dam_release')] as ['+', AuditExpr]] : []), ...(xIn ? [['+', C('offtake_passed')] as ['+', AuditExpr]] : []));

	// Boreholes (docs/model.md §2.7d, ../network/boreholes.ts groundwaterDay; ./checks.ts boreholeReplay is the reference):
	// a working column per unit for what it pumps today, and one for what it has pumped this water year when it has an
	// annual cap (from 1 October, the calendar input water_year_start). In the supply order: primary units straight to
	// the crop; a river-first or trigger pump; the units that pump into the dam (primary fill it, supplemental add what
	// it lacks for the demand left, emergency fill it while it started the day below their level; primary and emergency
	// only on a day with demand left for the dam; never above capacity); the dam (and a run-of-river pump); then
	// supplemental units and emergency units while triggered. Each pumps at most MIN(capacity, annual cap − pumped
	// since 1 October). Σ d × pumped enters the lag store, of which a share falls due each day, taken from the flow
	// leaving the farm; what the river can't give stays owed. Where the engine lets the dam supply the demand left
	// itself after a supplemental unit topped it up (an ulp of the dam's volume), the formulas keep the plain MAX.
	const ks = units.map((_, k) => k);
	const pumpedKey = (k: number) => bp(k, 'pumped');
	const yearKey = (k: number) => bp(k, 'year');
	const capped = (k: number) => Number.isFinite(units[k]!.annualCapM3);
	const usedBefore = (k: number) => ifLess(0, C('water_year_start'), 0, prev(yearKey(k)));
	const roomOf = (k: number) => (capped(k) ? max(0, min(P(bp(k, 'capacity')), sub(P(bp(k, 'annual')), usedBefore(k)))) : P(bp(k, 'capacity')));
	const sumOf = (list: number[]): AuditExpr | null => (list.length ? chain(C(pumpedKey(list[0]!)), ...list.slice(1).map((k) => ['+', C(pumpedKey(k))] as ['+', AuditExpr])) : null);
	const less = (a: AuditExpr, b: AuditExpr | null) => (b === null ? a : sub(a, b));
	const primary = ks.filter((k) => !units[k]!.toDam && units[k]!.mode === 1);
	const intoDam = ks.filter((k) => units[k]!.toDam);
	const later = [...ks.filter((k) => !units[k]!.toDam && units[k]!.mode === 0), ...ks.filter((k) => !units[k]!.toDam && units[k]!.mode === 2)];
	const riverBefore = !!pumpRoom && !ror;
	// The demand the primary units leave, and of it what a river-first or trigger pump leaves for the dam.
	const want = less(D, sumOf(primary));
	const availG = intoDam.length ? add(avail, C('groundwater_to_dam')) : avail;
	const unitColumns = (k: number, label: string, expr: AuditExpr): AuditColumn[] => [
		working(pumpedKey(k), `${units[k]!.name}: ${label}`, 'm³/day', expr),
		...(capped(k) ? [working(yearKey(k), `${units[k]!.name}: pumped this water year so far (against its annual cap)`, 'm³', add(usedBefore(k), C(pumpedKey(k))))] : [])
	];
	const whileBelow = (k: number, then: AuditExpr) => ifLess(prev('dam_storage'), P(bp(k, 'trigger')), then, 0);
	const boreholeColumns = (): AuditColumn[] => {
		const cols: AuditColumn[] = [];
		primary.forEach((k, i) => cols.push(...unitColumns(k, 'pumped to the crop first (primary)', max(0, min(roomOf(k), less(D, sumOf(primary.slice(0, i))))))));
		if (riverBefore) cols.push(formula('river_abstraction', 'Pumped from the river (before the dam; part of G)', 'm³/day', max(0, min(pumpRoom!, want))));
		if (intoDam.length) {
			cols.push(working('dam_demand', 'Demand left for the dam (after the primary boreholes and a river pump before the dam)', 'm³/day', riverBefore ? sub(want, C('river_abstraction')) : want));
			const drawn = (then: AuditExpr) => ifLess(mul(Dfull, 1e-12), C('dam_demand'), then, 0);
			intoDam.forEach((k, i) => {
				const u = units[k]!;
				const before = sumOf(intoDam.slice(0, i));
				const held = before ? add(avail, before) : avail;
				const head = sub(P('capacity'), held);
				const wanted = u.mode === 1 ? drawn(head) : u.mode === 2 ? drawn(whileBelow(k, head)) : sub(C('dam_demand'), sub(held, P('dead')));
				cols.push(...unitColumns(k, `pumped into the dam (${MODE[u.mode]})`, max(0, min(roomOf(k), wanted, head))));
			});
			cols.push(formula('groundwater_to_dam', 'Groundwater pumped into the dam', 'm³/day', sumOf(intoDam)!));
		}
		const damCan = max(sub(availG, P('dead')), 0);
		cols.push(working('dam_supplied', 'Supplied from the dam (part of G)', 'm³/day', min(damCan, riverBefore ? sub(want, C('river_abstraction')) : want)));
		if (pumpRoom && ror) cols.push(formula('river_abstraction', 'Pumped from the river (after what the unit already holds; part of G)', 'm³/day', max(0, min(pumpRoom, sub(want, C('dam_supplied'))))));
		later.forEach((k, i) => {
			const u = units[k]!;
			const rest0 = less(sub(D, C('dam_supplied')), sumOf([...primary, ...later.slice(0, i)]));
			const rest = pumpRoom ? sub(rest0, C('river_abstraction')) : rest0;
			const v = max(0, min(roomOf(k), rest));
			cols.push(...unitColumns(k, `pumped to the crop for what is left (${MODE[u.mode]})`, u.mode === 2 ? whileBelow(k, v) : v));
		});
		cols.push(formula('groundwater_used', 'Groundwater pumped to the crop (part of G)', 'm³/day', sumOf([...primary, ...later]) ?? 0));
		cols.push(damSideSupplied((() => {
			const own = min(chain(C('dam_supplied'), ['+', C('groundwater_used')], ...(pumpRoom ? [['+', C('river_abstraction')] as ['+', AuditExpr]] : [])), D);
			return xIn ? add(C('offtake_used'), own) : own;
		})()));
		cols.push(formula('interim_storage', 'Interim storage', 'm³', sub(availG, C('dam_supplied'))));
		return cols;
	};
	// Demand objects (docs/model.md §2.7f, ../network/demandObjects.ts planObjects and splitSupply). Each object's
	// demand: its month's amount (an input column, 0 before the unit's abstraction date) × its demand factor (an input
	// column: the unit's × its category's, 1 = none) × its schedule's factor (an input column, when it has one); a
	// factor below 1 never takes an object with a basic-needs floor below MIN(floor, amount × schedule). G is shared by
	// supply level, level 1 first: a level gets MIN(what is left, what it asks), each member the same share of its
	// demand (exactly its demand when the level is met, or when G covers the whole demand D); the crops are a member
	// of one level, asking F ÷ e. T is r × the crops' part plus each object's return share × its part.
	// Under a full allocation's demand factor (engine ≥ 1.70.0, docs/model.md §2.12a, planObjects' `scale`): the amount
	// × the schedule × the allocation factor (an input column, the run's own series) is the scaled demand; the demand
	// factor cuts that, and the floor is MIN(floor, the scaled demand).
	const objectDay0 = abstractionStartDay(n, day0, days, []);
	const objectInputs: AuditColumn[] = [];
	const objectDemands: AuditColumn[] = [];
	objects.forEach((o, k) => {
		const monthly = objectMonthlyM3Day(o, []);
		const sched = scheduleFactors(o.schedule, day0, days, [], '');
		objectInputs.push(
			input(op(k, 'amount'), `${o.name}: its month’s demand (0 before the unit’s abstraction date)`, 'm³/day', Array.from({ length: days }, (_, t) => (t < objectDay0 ? 0 : monthly[(monthOfEpochDay(day0 + t) + 2) % 12]!))),
			input(op(k, 'factor'), `${o.name}: its demand factor (the unit’s × its category’s; 1 = none${allocated ? '; without the full allocation’s' : ''})`, '', Array.from(dailyDemandFactor(run.settings, n, day0, days, undefined, o.category).perDay)),
			...(sched ? [input(op(k, 'schedule'), `${o.name}: its schedule’s factor (0 = off that day)`, '', Array.from(sched))] : [])
		);
		const scheduled = sched ? mul(C(op(k, 'amount')), C(op(k, 'schedule'))) : C(op(k, 'amount'));
		const scaled = mul(C(op(k, 'amount')), C(op(k, 'factor')));
		const d = allocated ? mul(mul(scheduled, C(ALLOCATION_SERIES.demandFactor.key)), C(op(k, 'factor'))) : sched ? mul(scaled, C(op(k, 'schedule'))) : scaled;
		const unscaled = allocated ? mul(scheduled, C(ALLOCATION_SERIES.demandFactor.key)) : scheduled;
		objectDemands.push(formula(objectDemandKey(o.id), DEMAND_OBJECT_SERIES.demandLabel(o.name), DEMAND_OBJECT_SERIES.unit, objectFloors[k] !== null ? ifLess(C(op(k, 'factor')), 1, max(d, min(P(op(k, 'floor')), unscaled)), d) : d));
	});
	const sumChain = (xs: AuditExpr[]): AuditExpr => chain(xs[0]!, ...xs.slice(1).map((x) => ['+', x] as ['+', AuditExpr]));
	// The dam side's demand beside river abstractions: the crops' (when they draw on the dam) plus the dam-sourced objects'.
	const damSideObjects = objects.flatMap((o, k) => (onRiverObj(k) ? [] : [C(objectDemandKey(o.id))]));
	const damSideCrops = cropsOnDam ? (objects.length ? C('crop_demand') : C('demand')) : null;
	const damSideDemand: AuditExpr = damSideObjects.length ? (damSideCrops ? add(damSideCrops, sumChain(damSideObjects)) : sumChain(damSideObjects)) : (damSideCrops ?? 0);
	const floored = objects.map((_, k) => k).filter((k) => objectFloors[k] !== null);
	if (floored.length) objectDemands.push(formula(BASIC_NEEDS_SERIES.key, BASIC_NEEDS_SERIES.label, BASIC_NEEDS_SERIES.unit, sumChain(floored.map((k) => min(P(op(k, 'floor')), C(objectDemandKey(objects[k]!.id)))))));
	const order = supplyLevels(objects);
	const lv = (l: number, what: string) => `supply_level_${l + 1}_${what}`;
	const splitColumns = (): AuditColumn[] => {
		const cols: AuditColumn[] = [];
		// Its part of G: its demand when G covers D or its level is met, else its demand × what is left ÷ what the level asks.
		const part = (l: number, d: AuditExpr) => ifLess(C(GK), Dfull, ifLess(C(lv(l, 'left')), C(lv(l, 'asks')), mul(d, div(C(lv(l, 'left')), C(lv(l, 'asks')))), d), d);
		let before: number | null = null;
		for (let l = 0; l < order.count; l++) {
			// Beside river abstractions: the dam side's supply among the demands that draw on the dam only.
			const members = objects.map((_, k) => k).filter((k) => order.level[k] === l && !onRiverObj(k));
			const crops = l === order.cropLevel && cropsOnDam;
			if (!members.length && !crops) continue;
			const who = [...(crops ? ['the crops'] : []), ...members.map((k) => objects[k]!.name)].join(', ');
			cols.push(working(lv(l, 'asks'), `Supply level ${l + 1} asks (${who})`, 'm³/day', sumChain([...(crops ? [C('crop_demand')] : []), ...members.map((k) => C(objectDemandKey(objects[k]!.id)))])));
			const b: number | null = before;
			cols.push(working(lv(l, 'left'), `Supply left for level ${l + 1} (G after the levels before it)`, 'm³/day', b === null ? max(C(GK), 0) : ifLess(C(lv(b, 'left')), C(lv(b, 'asks')), 0, sub(C(lv(b, 'left')), C(lv(b, 'asks'))))));
			if (crops) cols.push(working('crops_supplied', 'Supplied to the crops (their part of G)', 'm³/day', part(l, C('crop_demand'))));
			for (const k of members) cols.push(formula(objectSuppliedKey(objects[k]!.id), DEMAND_OBJECT_SERIES.suppliedLabel(objects[k]!.name), DEMAND_OBJECT_SERIES.unit, part(l, C(objectDemandKey(objects[k]!.id)))));
			before = l;
		}
		return cols;
	};
	// River abstractions (docs/model.md §2.7j, ../network/riverSource.ts riverTakesDay): after the dam
	// side, from the flow past the dam (its spill, the flow below it the unit's pump left, the returned seepage, a
	// release, off-take water flowing on; not the return flows) above what a pass-inflow release keeps there. By supply
	// level, level 1 first: each abstraction wants MIN(its demand, its pump); the level takes MIN(what it wants, the
	// flow left), each member the same share of what it wants. What a river-sourced demand is supplied is its take; G is
	// the dam side's plus the takes; T gains each take's own return share; U is the flow past less what they took, plus T.
	// A pool: after its level's share of the flow, its abstraction draws MIN(what it still wants, the pool at the end of
	// the row above); after the last level every pool refills from the flow left, pro rata to its room (capacity − what
	// it still holds), landing on the capacity when there is enough; what they refill leaves the river with the takes.
	const takeDemand = (a: number): AuditExpr => (takes[a]!.obj < 0 ? (objects.length ? C('crop_demand') : C('demand')) : C(objectDemandKey(objects[takes[a]!.obj]!.id)));
	const takeWants = (a: number): AuditExpr => max(0, Number.isFinite(takes[a]!.pumpM3Day) ? min(takeDemand(a), P(tp(a))) : takeDemand(a));
	const takeLevel = takes.map((x) => (x.obj < 0 ? (objects.length ? order.cropLevel : 0) : order.level[x.obj]!));
	const riverLevels = [...new Set(takeLevel)].sort((a, b) => a - b);
	const rl = (l: number, what: string) => `river_level_${l + 1}_${what}`;
	const riverKeep = rel && rel.rule === 1 && cap > 0 ? (rel.m3DayByMonth ? C('release_amount') : C('ewr_cumulative')) : null;
	const riverTaken = riverLevels.length ? sumChain([...riverLevels.map((l) => C(rl(l, 'takes'))), ...pooled.map((a) => C(ta(a, 'refill')))]) : 0;
	const riverColumns = (): AuditColumn[] => {
		const cols: AuditColumn[] = [
			working('river_flow_past', 'Flow past the dam (spill, the flow below the dam, returned seepage, a release, off-take water flowing on; before the return flows)', 'm³/day', chain(C('spill'), ['+', fromRiver ? sub(C('below_dam_not_diverted'), C('river_abstraction')) : C('below_dam_not_diverted')], ['+', seepReturned], ...(release ? [['+', C('dam_release')] as ['+', AuditExpr]] : []), ...(xIn ? [['+', C('offtake_passed')] as ['+', AuditExpr]] : []))),
			working('river_free', riverKeep ? 'Flow the river abstractions may take (the flow past the dam above what the pass-inflow release keeps there)' : 'Flow the river abstractions may take (the flow past the dam)', 'm³/day', max(riverKeep ? sub(C('river_flow_past'), max(0, riverKeep)) : C('river_flow_past'), 0))
		];
		riverLevels.forEach((l, i) => {
			const members = takes.map((_, a) => a).filter((a) => takeLevel[a] === l);
			const before = i === 0 ? C('river_free') : C(rl(riverLevels[i - 1]!, 'left'));
			cols.push(
				working(rl(l, 'wants'), `River abstractions of supply level ${l + 1} want (${members.map((a) => takes[a]!.name).join(', ')}; each its demand, within its pump)`, 'm³/day', sumChain(members.map(takeWants))),
				working(rl(l, 'takes'), `River abstractions of supply level ${l + 1} take from the flow`, 'm³/day', min(C(rl(l, 'wants')), before)),
				working(rl(l, 'left'), `Flow left for the river abstractions after supply level ${l + 1}`, 'm³/day', ifLess(C(rl(l, 'takes')), before, sub(before, C(rl(l, 'takes'))), 0))
			);
			for (const a of members) {
				const x = takes[a]!;
				const fromFlow = ifLess(C(rl(l, 'takes')), C(rl(l, 'wants')), mul(takeWants(a), div(C(rl(l, 'takes')), C(rl(l, 'wants')))), takeWants(a));
				if (x.pool)
					cols.push(
						working(ta(a, 'flow'), `${x.name}: taken from the flow`, 'm³/day', fromFlow),
						working(ta(a, 'drawn'), `${x.name}: drawn from its pool (what it still wants, up to what the pool held)`, 'm³/day', min(sub(takeWants(a), C(ta(a, 'flow'))), prev(riverPoolKey(x.key)))),
						working(ta(a, 'held'), `${x.name}: left in its pool before it refills`, 'm³', max(0, sub(prev(riverPoolKey(x.key)), C(ta(a, 'drawn')))))
					);
				cols.push(formula(riverTakeKey(x.key), RIVER_TAKE_SERIES.take.label(x.name), RIVER_TAKE_SERIES.take.unit, x.pool ? add(C(ta(a, 'flow')), C(ta(a, 'drawn'))) : fromFlow));
				// What its pump left unmet although the water was there (engine ≥ 1.66.0, notePumpLimited): only once the pump
				// is spent (to the engine's 10⁻¹² of its capacity), up to the flow left after its level and its own pool.
				if (run.farm.has(riverPumpLimitedKey(x.key)) && Number.isFinite(x.pumpM3Day)) {
					const pumpLeft = x.pool ? sub(sub(P(tp(a)), C(ta(a, 'flow'))), C(ta(a, 'drawn'))) : sub(P(tp(a)), C(riverTakeKey(x.key)));
					const there = x.pool ? add(C(rl(l, 'left')), C(ta(a, 'held'))) : C(rl(l, 'left'));
					cols.push(formula(riverPumpLimitedKey(x.key), RIVER_TAKE_SERIES.pumpLimited.label(x.name), RIVER_TAKE_SERIES.pumpLimited.unit, ifLess(mul(1e-12, max(1, P(tp(a)))), pumpLeft, 0, max(0, min(sub(takeDemand(a), C(riverTakeKey(x.key))), there)))));
				}
			}
		});
		if (pooled.length) {
			const roomIn = (a: number) => max(0, sub(P(ta(a, 'pool')), C(ta(a, 'held'))));
			const flowLeft = C(rl(riverLevels[riverLevels.length - 1]!, 'left'));
			cols.push(working('river_pool_room', 'Room in the pools after the day’s draws', 'm³', sumChain(pooled.map(roomIn))));
			for (const a of pooled) {
				const x = takes[a]!;
				cols.push(
					working(ta(a, 'refill'), `${x.name}: its pool refills from the flow left (each pool the same share of its room)`, 'm³/day', ifLess(flowLeft, C('river_pool_room'), mul(roomIn(a), div(flowLeft, C('river_pool_room'))), roomIn(a))),
					formula(riverPoolKey(x.key), RIVER_TAKE_SERIES.pool.label(x.name), RIVER_TAKE_SERIES.pool.unit, add(C(ta(a, 'held')), C(ta(a, 'refill'))))
				);
			}
		}
		takes.forEach((x, a) => {
			const got = C(riverTakeKey(x.key));
			if (run.farm.has(riverShortKey(x.key))) cols.push(formula(riverShortKey(x.key), RIVER_TAKE_SERIES.short.label(x.name), RIVER_TAKE_SERIES.short.unit, ifLess(got, takeDemand(a), sub(takeDemand(a), got), 0)));
			if (x.obj >= 0) cols.push(formula(objectSuppliedKey(objects[x.obj]!.id), DEMAND_OBJECT_SERIES.suppliedLabel(objects[x.obj]!.name), DEMAND_OBJECT_SERIES.unit, got));
			else if (objects.length) cols.push(working('crops_supplied', 'Supplied to the crops (their river abstraction’s take)', 'm³/day', got));
		});
		cols.push(formula('supplied', 'Supplied (the dam side’s plus the river abstractions’)', 'm³/day', add(C(GK), sumChain(takes.map((x) => C(riverTakeKey(x.key)))))));
		return cols;
	};
	const damReturn = objects.length ? [...(cropsOnDam ? [mul(P('return'), C('crops_supplied'))] : []), ...objects.flatMap((o, k) => (onRiverObj(k) ? [] : [mul(P(op(k, 'return')), C(objectSuppliedKey(o.id)))]))] : [mul(P('return'), C(GK))];
	const riverReturn = takes.map((x) => mul(x.obj < 0 ? P('return') : P(op(x.obj, 'return')), C(riverTakeKey(x.key))));
	const returnFlow = riv ? (damReturn.length ? add(sumChain(damReturn), sumChain(riverReturn)) : sumChain(riverReturn)) : sumChain(damReturn);

	// Σ d × pumped, in the order the units pump.
	const depleting = [...primary, ...intoDam, ...later].filter((k) => units[k]!.depletionFrac > 0).map((k) => mul(P(bp(k, 'depletion')), C(pumpedKey(k))));
	const storeIn = depleting.length ? chain(prev('depletion_store'), ['+', depleting.length > 1 ? chain(depleting[0]!, ...depleting.slice(1).map((x) => ['+', x] as ['+', AuditExpr])) : depleting[0]!]) : prev('depletion_store');
	const depletionColumns = (): AuditColumn[] => [
		working('outflow_before_depletion', 'Flow leaving the farm before the stream depletion', 'm³/day', outflowChain),
		working('depletion_due', 'Stream depletion falling due today (the share of the lag store, with today’s Σ d × pumped in it)', 'm³/day', mul(P('depletion_release'), storeIn)),
		formula('depletion_store', 'Stream depletion still to come (lag store)', 'm³', sub(storeIn, C('depletion_due'))),
		formula('baseflow_depletion', 'Stream depletion taken from the river below (from pumping)', 'm³/day', min(add(prev('depletion_deficit'), C('depletion_due')), max(C('outflow_before_depletion'), 0))),
		formula('depletion_deficit', 'Stream depletion owed to the river (it had no flow left)', 'm³', sub(add(prev('depletion_deficit'), C('depletion_due')), C('baseflow_depletion'))),
		formula('outflow', 'Outflow', 'm³/day', leaving(sub(C('outflow_before_depletion'), C('baseflow_depletion'))))
	];
	const anyAnnual = ks.some(capped);
	const yearStart = anyAnnual ? Array.from({ length: days }, (_, t) => (t === 0 || (monthOfEpochDay(day0 + t) === 10 && monthOfEpochDay(day0 + t - 1) !== 10) ? 1 : 0)) : null;

	const columns: AuditColumn[] = [
		input('rain', 'Rain on the catchment (rain on the dam; blank = no value, 0)', 'mm', values(run.catchment.get('rain_final')!)),
		input('lake_evaporation', 'Open-water evaporation depth, as the run used it', 'mm', Array.from(evap)),
		input('gross_demand', 'Gross irrigation demand', 'm³/day', values(series('gross_demand'))),
		input('effective_rain', 'Effective rain used', 'm³/day', values(series('effective_rain'))),
		input('demand_factor', 'Demand factor (1 = none)', '', df),
		input('inflow_upstream', 'Inflow from upstream', 'm³/day', values(series('inflow_upstream'))),
		input('runoff', 'Runoff', 'm³/day', values(series('runoff'))),
		input('transfer', 'Net transfer', 'm³/day', values(series('transfer'))),
		input('ewr_cumulative', 'EWR required here', 'm³/day', values(series('ewr_cumulative'))),
		...(xIn ? [input('offtake_in', 'Delivered by river off-takes into this unit (after conveyance losses)', 'm³/day', values(series('offtake_in')))] : []),
		...(xOut ? [input('offtake_out', 'Taken by river off-takes from the flow leaving this unit', 'm³/day', values(series('offtake_out')))] : []),
		...(xRet ? [input('offtake_loss_return', 'River off-takes’ conveyance losses seeping back to the river below this unit', 'm³/day', values(series('offtake_loss_return')))] : []),
		...(yearStart ? [input('water_year_start', 'A water year starts today (1 on 1 October and on the first day): the boreholes’ annual caps start again', '', yearStart)] : []),
		...(allocated ? [input(ALLOCATION_SERIES.demandFactor.key, 'Full allocation: the factor on the demand objects’ demand, before their own demand factor (the water year’s registered volume ÷ its demand)', '', values(series(ALLOCATION_SERIES.demandFactor.key)))] : []),
		...objectInputs,
		...(releaseAmount ? [input('release_amount', rel!.rule === 1 ? 'Flow the release rule keeps below the dam this month' : 'Release amount this month (the release rule’s)', 'm³/day', releaseAmount)] : []),
		formula('crop_requirement', 'Crop water requirement', 'm³/day', mul(C('demand_factor'), sub(max(0, C('gross_demand')), C('effective_rain')))),
		...(objects.length
			? [
					working('crop_demand', 'The crops’ abstraction demand (F ÷ e)', 'm³/day', div(C('crop_requirement'), P('efficiency'))),
					...objectDemands,
					formula('demand', 'Demand (abstraction): the crops’ plus the demand objects’', 'm³/day', add(C('crop_demand'), sumChain(objects.map((o) => C(objectDemandKey(o.id))))))
				]
			: [formula('demand', 'Irrigation demand (abstraction)', 'm³/day', div(C('crop_requirement'), P('efficiency')))]),
		...(riv ? [working(DK, 'Demand on the dam side (the demands that draw on the dam; the others have a river abstraction each)', 'm³/day', damSideDemand)] : []),
		...(xIn ? offtakeColumns() : []),
		formula('upstream_to_dam', 'Upstream inflow to the dam', 'm³/day', ror ? 0 : min(mul(C('inflow_upstream'), P('pct_upstream')), C('inflow_upstream'))),
		formula('upstream_below_dam', 'Upstream inflow below the dam', 'm³/day', sub(C('inflow_upstream'), C('upstream_to_dam'))),
		formula('runoff_to_dam', 'Runoff to the dam', 'm³/day', ror ? 0 : min(mul(C('runoff'), P('pct_runoff')), C('runoff'))),
		formula('runoff_below_dam', 'Runoff below the dam', 'm³/day', sub(C('runoff'), C('runoff_to_dam'))),
		formula(
			'diverted_to_dam',
			'Diverted to the dam',
			'm³/day',
			ror ? 0 : onRiver || Number.isFinite(n.divertCapacityM3Day) ? min(P('divert'), add(C('upstream_below_dam'), C('runoff_below_dam'))) : add(C('upstream_below_dam'), C('runoff_below_dam'))
		),
		formula('dam_area', 'Dam surface area', 'm²', cap > 0 ? mul(P('area_full'), pow(min(div(max(prev('dam_storage'), 0), P('capacity')), 1), P('b'))) : 0),
		formula('rain_on_dam', 'Rain on the dam', 'm³/day', div(mul(max(C('rain'), 0), C('dam_area')), 1000)),
		formula('dam_evaporation', 'Evaporation from the dam', 'm³/day', min(evLimited, there)),
		formula('dam_seepage', 'Seepage from the dam', 'm³/day', min(mul(P('seepage'), max(prev('dam_storage'), 0)), sub(there, C('dam_evaporation')))),
		...(lostShare ? [formula('dam_seepage_lost', 'Seepage lost from the catchment', 'm³/day', sub(C('dam_seepage'), seepReturned))] : []),
		...(release ? [formula('dam_release', 'Released below the dam (before irrigation; joins the outflow)', 'm³/day', release)] : []),
		...(sup?.rule === 2 ? [{ key: 'on_river', letter: null, label: 'On the river today (1) or on the dam (0): the trigger supply rule’s switch', unit: '', expr: onRiverToday } satisfies AuditColumn] : []),
		...(bore ? boreholeColumns() : []),
		...(!bore && fromRiver ? [formula('river_abstraction', ror ? 'Pumped from the river (after what the unit already holds; part of G)' : 'Pumped from the river (before the dam; part of G)', 'm³/day', fromRiver)] : []),
		...(bore ? [] : [damSideSupplied(supplied), formula('interim_storage', 'Interim storage', 'm³', sub(avail, damGave))]),
		formula('dam_storage', 'Dam storage', 'm³', min(C('interim_storage'), P('capacity'))),
		formula('spill', 'Spill', 'm³/day', max(sub(C('interim_storage'), P('capacity')), 0)),
		formula('below_dam_not_diverted', 'Flow below the dam, not diverted', 'm³/day', sub(add(C('upstream_below_dam'), C('runoff_below_dam')), C('diverted_to_dam'))),
		...(objects.length ? splitColumns() : []),
		...(riv ? [...riverColumns(), working('river_taken', pooled.length ? 'Taken from the flow past the dam by the river abstractions and their pools’ refill' : 'Taken from the flow past the dam by the river abstractions', 'm³/day', riverTaken)] : []),
		formula('return_flow', 'Return flow', 'm³/day', returnFlow),
		...(bore ? depletionColumns() : [formula('outflow', 'Outflow', 'm³/day', leaving(outflowChain))]),
		formula(
			'balance_residual',
			'Water balance residual (0 up to float noise)',
			'm³/day',
			chain(
				C('inflow_upstream'),
				['+', C('runoff')],
				['+', C('transfer')],
				['+', C('rain_on_dam')],
				...(bore ? [['+', C('groundwater_used')] as ['+', AuditExpr]] : []),
				...(intoDam.length ? [['+', C('groundwater_to_dam')] as ['+', AuditExpr]] : []),
				...(xIn ? [['+', C('offtake_in')] as ['+', AuditExpr]] : []),
				...(xRet ? [['+', C('offtake_loss_return')] as ['+', AuditExpr]] : []),
				...(xOut ? [['-', C('offtake_out')] as ['-', AuditExpr]] : []),
				['-', sub(C('supplied'), C('return_flow'))],
				['-', C('dam_evaporation')],
				['-', sub(C('dam_storage'), prev('dam_storage'))],
				...pooled.map((a) => ['-', sub(C(riverPoolKey(takes[a]!.key)), prev(riverPoolKey(takes[a]!.key)))] as ['-', AuditExpr]),
				['-', C('outflow')],
				...(bore ? [['-', C('baseflow_depletion')] as ['-', AuditExpr]] : []),
				...(lostShare ? [['-', C('dam_seepage_lost')] as ['-', AuditExpr]] : [])
			)
		),
		formula('deficit', 'Irrigation deficit', 'm³/day', sub(C('demand'), C('supplied'))),
		formula('ewr_shortfall', 'EWR not met (negative = shortfall)', 'm³/day', min(sub(C('outflow'), C('ewr_cumulative')), 0))
	];
	return { plan: { nodeId: n.id, name: n.name, startDate: run.startDate, days, params, columns, initial: { dam_storage: 'initial', ...(sup?.rule === 2 ? { on_river: 'on_river_start' } : {}), ...(bore ? { depletion_store: 'depletion_store_start', depletion_deficit: 'depletion_deficit_start' } : {}), ...Object.fromEntries(pooled.map((a) => [riverPoolKey(takes[a]!.key), ta(a, 'pool_start')])), ...Object.fromEntries(ks.filter(capped).map((k) => [yearKey(k), bp(k, 'year_start')])) } } };
}

/**
 * The plan's formulas computed day by day, as a spreadsheet would: each
 * formula column's values, and on each day the largest |formula − model|
 * over the formula columns (the workbook's comparison column).
 */
export function evaluateAudit(plan: FarmAuditPlan): { values: Map<string, Float64Array>; largestDifference: Float64Array } {
	const param = new Map(plan.params.map((p) => [p.id, p.value]));
	const out = new Map<string, Float64Array>(plan.columns.map((c) => [c.key, new Float64Array(plan.days)]));
	for (const c of plan.columns) if (c.values) out.get(c.key)!.set(c.values.map((v) => v ?? 0));
	const largest = new Float64Array(plan.days);
	const p = (id: string) => {
		const v = param.get(id);
		if (v === undefined) throw new Error(`audit: no parameter ${id}`);
		return v;
	};
	for (let t = 0; t < plan.days; t++) {
		const col = (key: string, before: boolean) => {
			if (before && t === 0) return p(plan.initial[key] ?? '');
			const v = out.get(key);
			if (!v) throw new Error(`audit: no column ${key}`);
			return v[before ? t - 1 : t]!;
		};
		let worst = 0;
		for (const c of plan.columns) {
			if (!isFormula(c)) continue;
			const v = evaluateExpr(c.expr, col, p);
			out.get(c.key)![t] = v;
			if (c.model) worst = Math.max(worst, Math.abs(v - Number(c.model[t])));
		}
		largest[t] = worst;
	}
	return { values: out, largestDifference: largest };
}
