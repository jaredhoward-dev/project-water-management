// The farmer projection of a published run (roadmap WP-2.3, design
// docs/design/farmer-view.md §2–§4, asks E1, E4, E5, E7): everything a
// farmer's page shows about their farm, computed once from a saved run's daily
// series when the run is published and stored as publication_farm.view.
// Pure: the caller hands in the run's series; nothing here reads a database.
//
// Every figure is over the *season*, 1 October (the water year's start) to
// the run's last day (`dataUntil`), or over the 30 days to it. That includes
// the curtailment row: computeCurtailment runs over the season itself (E5),
// never over the modeller's settings.reportStart … reportEnd, which can be
// any period, even last year (design §11 F2).
//
// Which EWR site bound a farm's charge each day (attribution.ts `binding`),
// which the season's "binding site" needs, is a run series from engine 1.5.0
// (network/bindingSeries.ts, `ewr_binding_site`) for every farm upstream of
// two or more EWR sites; for any other farm it follows from the charge. A run
// saved before 1.5.0 has no such series, and there it is recomputed with the
// engine's own attributeEwrShortfall on the run's stored flows (reattribute
// below): exact, except that a transfer network with a loop is cut to a tree
// first (documented there) unless the run stores each rule's volume
// (`transfer_rule@<rule id>`, engine ≥ 1.6.0, network/transferSeries.ts). The
// charges themselves always come from the stored series, never from the
// recompute.
//
// The same recompute over any window, other water users included, is
// curtailmentOverWindow (below): the Runs tab's reporting-window picker
// (issue #44) and the season here share it.
import { cropDamShareOf, cropRiverShareOf, plannedRemoteLegs, REMOTE_SERIES } from '../network/cropSupply';
import { damCapacityOn } from '../network/development';
import { fromEpochDay, monthOfEpochDay, toEpochDay } from '../calendar';
import { attributeEwrShortfall, bindingSite, type AttributionResult } from '../network/attribution';
import { bindingFromCharge, EWR_BINDING_SERIES } from '../network/bindingSeries';
import { canMove, farmRules, readRuleVolumes, transferRuleKey } from '../network/transferSeries';
import { expandTransferSplits } from '../network/transferSplits';
import {
	computeCurtailment,
	DEMAND_PCT_FLOOR_M3_DAY,
	otherUserCurtailment,
	type CurtailmentInput,
	type CurtailmentSiteInput,
	type CurtailmentUserInput,
	type ReportWindow
} from '../network/curtailment';
import { buildTopology, canonicalOrder, ewrSiteNodes, type Topology } from '../network/topology';
import { runReturnFlow, type CropArea, type CurtailmentFarm, type CurtailmentSummary, type DemandObject, type IrrigationSystemDef, type NetworkNode, type Transfer } from '../project';
import { BASIC_NEEDS_SERIES, basicNeedsPopulation } from '../network/demandObjects';
import { RESTRICTION_SERIES, userRestrictionShare } from '../network/restriction';
import { CROPS_TAKE_KEY, onRiver, RIVER_TAKE_SERIES, riverShortKey, riverTakeKey } from '../network/riverSource';
import { modelFarmEfficiency, type CropEfficiencyInput, type CropSystemInput } from '../demand';
import { modelBand, type DamState, type FarmProjection, type MonthTotals, type RiverSite, type SeasonTotals, type WindowTotals } from './farmView';

/** A stored daily series: run_series.values, where a missing (non-finite) day is null. */
export type StoredValues = ArrayLike<number | null>;

/**
 * Days older than this count as stale on the farm page (the same 7 days as
 * the workspace's series/freshness.ts STALE_DAYS). FarmView.stale.
 */
export const FARM_VIEW_STALE_DAYS = 7;

/**
 * The daily series a farmer may read of their own farm in the published run
 * (design §10.3): no flow series (inflow_upstream is the upstream
 * neighbour's outflow when there is one farm above), no catchment series.
 * The run_series farmer policy (022_publication.sql) holds the same list.
 */
export const FARMER_SERIES_KEYS = ['demand', 'supplied', 'deficit', 'dam_storage', 'spill', 'transfer'] as const;

/** A deficit or spill below this (m³/day, under a millilitre) is float noise, not a short or a spilling day. */
const NOISE_M3 = 1e-6;

/** The run's series a projection reads, by node kind (null node = catchment). */
export const PROJECTION_SERIES = {
	// return_flow: read only for a unit with demand objects (engine ≥ 1.7.0), whose consumptive share follows it.
	// basic_needs: only on a unit with a basic-needs floor (engine ≥ 1.44.0); read when present.
	// groundwater_used and the river takes (NOT_FROM_DAM_SERIES, riverTakeKey): the parts of supplied the dam never
	// has to give, read when present, so the dam's days left follow what it would carry with nothing flowing in.
	// remote_dam_in and remote_dam_out (engine ≥ 1.73.0): another unit's dam's share of the crops (not this dam's), and
	// what this dam gives other units' crops (a draw on it), read when present.
	// restricted_demand (engine ≥ 1.54.0): only on a unit a drought restriction cut; the dam side's shortfall is
	// measured against it (deficit is the unrestricted demand's), read when present.
	farm: ['demand', 'supplied', 'deficit', 'dam_storage', 'spill', 'transfer', 'inflow_upstream', 'runoff', 'outflow', 'ewr_charge', 'ewr_charge_irrigation', EWR_BINDING_SERIES.key, 'return_flow', 'basic_needs', 'groundwater_used', 'remote_dam_in', 'remote_dam_out', RESTRICTION_SERIES.restricted.key],
	user: ['supplied', 'inflow_upstream', 'outflow'],
	// ewr_charge_shortfall only where the charge followed a Reserve rule table (engine ≥ 1.3.0); read when present.
	gauge: ['inflow_upstream', 'outflow', 'ewr_shortfall', 'ewr_charged', 'ewr_natural', 'ewr_charge_shortfall'],
	catchment: ['ewr_shortfall', 'ewr_charged', 'ewr_natural', 'ewr_charge_shortfall']
} as const;

/**
 * The series on a farm that are part of `supplied` but that its dam never
 * has to give, even when nothing flows in: the boreholes to the crop
 * (WP-1.34), which don't depend on the river, and what another unit's dam
 * gives the crops (engine ≥ 1.73.0, §2.7k). The river abstractions beside
 * the dam (§2.7j, `river_take@<key>`) are the other part, read per
 * abstraction: the dam never serves those demands. The supply rule's river
 * pump (§2.7e) and off-take water (§2.6a) stay in: they serve the dam's own
 * demand from river flow, and once nothing flows in the dam carries it.
 */
export const NOT_FROM_DAM_SERIES = ['groundwater_used', 'remote_dam_in'] as const;

/**
 * The prefixes of the per-abstraction series a projection reads too (the
 * loader reads `key LIKE prefix%`): each river abstraction's take, and its
 * unmet demand (engine ≥ 1.111.0), which splits the short days by side.
 */
export const PROJECTION_SERIES_PREFIXES = [RIVER_TAKE_SERIES.take.prefix, RIVER_TAKE_SERIES.short.prefix] as const;

/** A saved run, as the projection sees it. */
export interface ProjectionRun {
	/** The run's first and last day (ISO). */
	startDate: string;
	endDate: string;
	/**
	 * The last day with observed input data (ISO), when the run goes on past it
	 * on forecast rain (rain_forecast_mm): every window ends here, so forecast
	 * days never count as water received (WP-2.12 adds them as their own block).
	 * Clamped to the run; absent = endDate.
	 */
	dataUntil?: string;
	/** The run's own model snapshot (model_run.inputs.model), not the project's current model. */
	nodes: readonly NetworkNode[];
	transfers: readonly Transfer[];
	/**
	 * The snapshot's crops, crop areas and irrigation systems and the run's
	 * monthly A-pan (settings.apanMm): a farm whose plantings carry their own
	 * irrigation system (engine ≥ 1.72.0; a crop's own efficiency from 0.43.0)
	 * runs on a combined efficiency (../demand.ts unitIrrigationEfficiency),
	 * which its consumptive share follows. Absent = each farm's own
	 * irrigationEfficiency, right for any run whose crops carry none.
	 */
	crops?: readonly (CropEfficiencyInput & CropSystemInput)[];
	cropAreas?: readonly CropArea[];
	irrigationSystems?: readonly IrrigationSystemDef[] | null;
	apanMm?: ArrayLike<unknown>;
	/**
	 * Each land unit's own A-pan row the run read (engine ≥ 1.117.0, CCWR A-pan (Hydrological Unit);
	 * ../evaporation/apanUnits.ts runApanRows, which also gives `apanMm` as the catchment row it ran on). A farm with
	 * one weighs its plantings' efficiencies on it. Absent or null = every farm on `apanMm`.
	 */
	apanUnits?: { units: Readonly<Record<string, readonly number[]>> } | null;
	/**
	 * The snapshot's demand objects (engine ≥ 1.7.0, docs/model.md §2.7f): a
	 * unit with an enabled one returns its objects' own shares, so its
	 * consumptive share over a window follows its stored return_flow, not
	 * 1 − β(1 − e). Absent = none, right for any run without them.
	 */
	demandObjects?: readonly ProjectionDemandObject[];
	/** A stored series of the run (null node = catchment); undefined when the run has none. */
	series(nodeId: string | null, key: string): StoredValues | undefined;
}

/**
 * What the projection reads of a demand object: its unit and whether it runs,
 * and (engine ≥ 1.44.0) what its basic-needs floor needs, so a unit with a
 * floor is read with its basic_needs series. A caller without the category
 * gets no floor, as a run before 1.44.0 has none.
 */
export type ProjectionDemandObject = { nodeId: string; enabled: boolean } & Partial<Pick<DemandObject, 'id' | 'category' | 'sizing' | 'count' | 'population' | 'waterSource'>>;

/** A unit has a basic-needs floor (engine ≥ 1.44.0) when one of its enabled objects is domestic or municipal with people. */
const hasFloor = (objects: readonly ProjectionDemandObject[] | undefined, nodeId: string): boolean =>
	!!objects?.some((o) => o.enabled !== false && o.nodeId === nodeId && o.category !== undefined && basicNeedsPopulation({ category: o.category, sizing: o.sizing ?? 'monthly', count: o.count ?? null, population: o.population ?? null }) !== null);

/**
 * The river abstractions' keys on a unit (engine ≥ 1.65.0, docs/model.md
 * §2.7j): 'crops' when its crops draw on the river, then each enabled demand
 * object's id whose source is the river. Empty for every unit before 1.65.0.
 */
function riverTakeKeys(run: ProjectionRun, node: NetworkNode): string[] {
	const keys: string[] = [];
	if (cropRiverShareOf(node) > 0) keys.push(CROPS_TAKE_KEY);
	for (const o of run.demandObjects ?? []) if (o.nodeId === node.id && o.enabled !== false && o.id && onRiver(o.waterSource)) keys.push(o.id);
	return keys;
}

/**
 * Whether every demand of a unit draws on the river (engine ≥ 1.65.0): its
 * crops (when it has any crop area, or the run doesn't say) and each enabled
 * demand object, with at least one of them there. Its dam then serves none.
 */
function servesOnlyRiver(run: ProjectionRun, node: NetworkNode): boolean {
	const objects = (run.demandObjects ?? []).filter((o) => o.nodeId === node.id && o.enabled !== false);
	const hasCrops = run.cropAreas ? run.cropAreas.some((a) => a.nodeId === node.id && a.areaM2 > 0) : true;
	// Under a crop supply table (engine ≥ 1.73.0) the dam serves the crops only for its share.
	const damServesCrops = cropDamShareOf(node) > 0;
	if (hasCrops && damServesCrops) return false;
	if (objects.some((o) => !onRiver(o.waterSource))) return false;
	return (hasCrops && !damServesCrops) || objects.length > 0;
}

/**
 * Σ of a unit's river abstractions' unmet demand each day (engine ≥ 1.111.0,
 * `river_short@<key>`, after any drought restriction), or null when the unit
 * has none or the run doesn't publish one of them (a run before 1.111.0), so
 * the short days can't be split by side.
 */
function riverShortOf(run: ProjectionRun, node: NetworkNode, days: number): Float64Array | null {
	const keys = riverTakeKeys(run, node);
	if (!keys.length) return null;
	const out = new Float64Array(days);
	for (const k of keys) {
		const v = run.series(node.id, riverShortKey(k));
		if (!v) return null;
		if (v.length !== days) throw new ProjectionInputError(`the run's ${riverShortKey(k)} series has ${v.length} days, expected ${days}`);
		for (let t = 0; t < days; t++) out[t] = out[t]! + Math.max(0, val(v[t]));
	}
	return out;
}

/**
 * What a farm's dam would have to give each day with nothing flowing in:
 * `supplied` less the boreholes and the river abstractions beside it
 * (NOT_FROM_DAM_SERIES, river_take@), each read when the run has it, never
 * below 0, plus what it gives other units' crops (`remote_dam_out`, engine ≥
 * 1.73.0). The dam's days left divide by this: a crop pumping from the river
 * through its own abstraction doesn't empty the dam. The supply rule's pump
 * and off-take water stay in, since without inflow the dam meets that demand.
 */
export function damDraw(run: ProjectionRun, node: NetworkNode, supplied: Float64Array): Float64Array {
	const out = Float64Array.from(supplied);
	const parts = [...NOT_FROM_DAM_SERIES, ...riverTakeKeys(run, node).map(riverTakeKey)];
	for (const key of parts) {
		const v = run.series(node.id, key);
		if (!v) continue;
		if (v.length !== out.length) throw new ProjectionInputError(`the run's ${key} series has ${v.length} days, expected ${out.length}`);
		for (let t = 0; t < out.length; t++) out[t] = out[t]! - val(v[t]);
	}
	for (let t = 0; t < out.length; t++) if (!(out[t]! > NOISE_M3)) out[t] = 0;
	const given = run.series(node.id, 'remote_dam_out');
	if (given) {
		if (given.length !== out.length) throw new ProjectionInputError(`the run's remote_dam_out series has ${given.length} days, expected ${out.length}`);
		for (let t = 0; t < out.length; t++) out[t] = out[t]! + Math.max(0, val(given[t]));
	}
	return out;
}

/** The run lacks a series the projection needs (a run from before engine 0.17.0, say). */
export class ProjectionInputError extends Error {}

/** Sum, mean and last value of a daily series over a window. */
export interface WindowSummary {
	/** The window actually summarised, clamped to the series (ISO, inclusive). */
	from: string;
	to: string;
	days: number;
	sum: number;
	mean: number;
	/** The value on `to`; null for a missing day. */
	last: number | null;
}

const val = (v: number | null | undefined) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Σ val over days lo … hi: windowSummary's day loop, in its own function (the day-loop rule, engine-audit.md § Day loops and kept objects). */
function valSumOver(values: StoredValues, lo: number, hi: number): number {
	let sum = 0;
	for (let t = lo; t <= hi; t++) sum += val(values[t]);
	return sum;
}

/**
 * A daily series (index 0 = startDate) over from … to (ISO, inclusive),
 * clamped to the days the series covers; null when the window misses it
 * entirely. Missing days count as 0 in the sum and the mean (a run stores
 * none for the volumes summarised here).
 */
export function windowSummary(values: StoredValues, startDate: string, from: string, to: string): WindowSummary | null {
	const d0 = toEpochDay(startDate);
	const lo = Math.max(0, toEpochDay(from) - d0);
	const hi = Math.min(values.length - 1, toEpochDay(to) - d0);
	if (hi < lo) return null;
	const sum = valSumOver(values, lo, hi);
	const last = values[hi];
	return {
		from: fromEpochDay(d0 + lo),
		to: fromEpochDay(d0 + hi),
		days: hi - lo + 1,
		sum,
		mean: sum / (hi - lo + 1),
		last: typeof last === 'number' && Number.isFinite(last) ? last : null
	};
}

/** 1 October of the water year `iso` falls in. */
export function seasonStart(iso: string): string {
	const year = Number(iso.slice(0, 4));
	return `${Number(iso.slice(5, 7)) >= 10 ? year : year - 1}-10-01`;
}

/** The same calendar day a year earlier; 29 February becomes 28 February. */
export function yearBefore(iso: string): string {
	const y = Number(iso.slice(0, 4)) - 1;
	const md = iso.slice(5);
	return md === '02-29' ? `${y}-02-28` : `${y}-${md}`;
}

// ---------------------------------------------------------------------------
// The season's curtailment (E5)
// ---------------------------------------------------------------------------

/** One EWR site over the run, in the engine's order (the outlet first, then gauges by id). */
export interface SeasonSite {
	nodeId: string;
	name: string;
	isOutlet: boolean;
	/** Farms (and other users) whose outflow reaches the site. */
	upstream: ReadonlySet<string>;
	shortfall: Float64Array;
	charged: Float64Array;
	natural: Float64Array;
	/** 'ruleTable' when `shortfall` is the run's ewr_charge_shortfall (the charge followed the site's Reserve rule table, engine ≥ 1.3.0). */
	ewrSource?: 'ruleTable';
}

/** A run cut to the season, with the season's curtailment table. Shared by every farm's projection. */
export interface SeasonAnalysis {
	startDate: string;
	dataUntil: string;
	/** Day indices into the run (inclusive) and their dates. */
	season: { from: number; to: number; fromDate: string; toDate: string };
	last30: { from: number; to: number; fromDate: string; toDate: string };
	curtailment: CurtailmentSummary;
	sites: SeasonSite[];
	/** True when a loop in the transfer rules made the binding-site recompute approximate (reattribute). */
	bindingApproximate: boolean;
}

/** A Priority user's demand after the drought restriction (engine 1.86.0), when the run restricted it. */
function restrictedOf(run: ProjectionRun, nodeId: string, days: number): { restrictedDemand?: Float64Array } {
	return run.series(nodeId, 'restricted_demand') ? { restrictedDemand: need(run, nodeId, 'restricted_demand', days) } : {};
}

function need(run: ProjectionRun, nodeId: string | null, key: string, days: number): Float64Array {
	const v = run.series(nodeId, key);
	if (!v) throw new ProjectionInputError(`the run has no ${key} series${nodeId ? ` for hydrological unit ${nodeId}` : ''}: run the model again to publish it`);
	if (v.length !== days) throw new ProjectionInputError(`the run's ${key} series has ${v.length} days, expected ${days}`);
	return Float64Array.from({ length: days }, (_, t) => val(v[t]));
}

/**
 * The shortfall an EWR site's charge followed: `ewr_charge_shortfall` where
 * the run charged on the site's Reserve rule table (engine ≥ 1.3.0,
 * settings.ewrChargeSource), else the pragmatic `ewr_shortfall`.
 */
function chargeShortfall(run: ProjectionRun, nodeId: string | null, days: number): { values: Float64Array; ruleTable: boolean } {
	const ruleTable = run.series(nodeId, 'ewr_charge_shortfall') !== undefined;
	return { values: need(run, nodeId, ruleTable ? 'ewr_charge_shortfall' : 'ewr_shortfall', days), ruleTable };
}

/**
 * Per-rule transfer volumes: the run's own per-rule series where it stores
 * them (engine ≥ 1.6.0, network/transferSeries.ts), always exact. Else, for
 * an older run, from the stored per-farm net transfer series (in + / out −).
 * Rules between the same two farms are merged (attribution only ever sums
 * them). When the rules form a forest the volumes are exact: peel a leaf
 * farm, its one rule carries exactly the leaf's net. A loop (A → B → C → A)
 * can't be solved from the nets, so its closing rule is dropped and its
 * volume carried round the rest of the loop; that is exact for every EWR site
 * except one whose catchment cuts the loop. Such networks are rare;
 * `approximate` says when it happened.
 */
function transferVolumes(
	run: ProjectionRun,
	index: Map<string, number>,
	days: number
): { rules: { from: number; to: number; volume: Float64Array }[]; approximate: boolean } {
	const perRule = storedRules(run, days);
	if (perRule) return { rules: perRule.rules.map((r, k) => ({ from: index.get(r.fromNodeId)!, to: index.get(r.toNodeId!)!, volume: perRule.volumes[k]! })), approximate: false };
	const pairs = new Map<string, [number, number]>();
	// A rule split between destinations (engine ≥ 1.114.0) has a leg to each (./network/transferSplits.ts).
	for (const tr of expandTransferSplits(run.transfers)) {
		if (!tr.enabled) continue;
		const a = index.get(tr.fromNodeId);
		// A rule out of the catchment (engine ≥ 1.86.0) is never a leg: the engine charges it to its source as an export.
		const b = tr.toNodeId === null ? undefined : index.get(tr.toNodeId);
		if (a === undefined || b === undefined || a === b) continue;
		if (run.nodes[a]!.kind !== 'farm' || run.nodes[b]!.kind !== 'farm') continue;
		const [lo, hi] = a < b ? [a, b] : [b, a];
		pairs.set(`${lo}:${hi}`, [lo, hi]);
	}
	if (!pairs.size) return { rules: [], approximate: false };
	// Union-find: keep a spanning forest.
	const parent = new Map<number, number>();
	const find = (x: number): number => {
		while (parent.has(x) && parent.get(x) !== x) x = parent.get(x)!;
		return x;
	};
	const edges: [number, number][] = [];
	let approximate = false;
	for (const [a, b] of [...pairs.values()].sort((p, q) => p[0] - q[0] || p[1] - q[1])) {
		const ra = find(a);
		const rb = find(b);
		if (ra === rb) {
			approximate = true;
			continue;
		}
		parent.set(ra, rb);
		edges.push([a, b]);
	}
	const net = new Map<number, Float64Array>();
	const adj = new Map<number, Set<number>>();
	for (const [a, b] of edges) {
		for (const x of [a, b]) {
			if (!net.has(x)) net.set(x, need(run, run.nodes[x]!.id, 'transfer', days));
			if (!adj.has(x)) adj.set(x, new Set());
		}
		adj.get(a)!.add(b);
		adj.get(b)!.add(a);
	}
	const rules: { from: number; to: number; volume: Float64Array }[] = [];
	const leaves = [...adj.entries()].filter(([, s]) => s.size === 1).map(([x]) => x);
	while (leaves.length) {
		const v = leaves.pop()!;
		const nbrs = adj.get(v)!;
		if (nbrs.size !== 1) continue;
		const u = [...nbrs][0]!;
		// The rule u → v carries the leaf's net inflow; u gives it up.
		const volume = Float64Array.from(net.get(v)!);
		const nu = net.get(u)!;
		for (let t = 0; t < days; t++) nu[t]! += volume[t]!;
		rules.push({ from: u, to: v, volume });
		nbrs.delete(u);
		const un = adj.get(u)!;
		un.delete(v);
		if (un.size === 1) leaves.push(u);
	}
	return { rules, approximate };
}

/** A crop supply table's remote shares (engine ≥ 1.73.0): from the supplying unit to the receiving one, what arrived (remote_dam_in), as runModel planned them. */
function remoteLegs(run: ProjectionRun, days: number): { from: number; to: number; volume: Float64Array }[] {
	return plannedRemoteLegs(run.nodes, run.transfers).map((x) => ({ ...x, volume: need(run, run.nodes[x.to]!.id, REMOTE_SERIES.in.key, days) }));
}

/** The run's farm-to-farm rules and their stored daily volumes (engine ≥ 1.6.0); null for an older run, read from the nets. */
function storedRules(run: CurtailmentRun, days: number): { rules: CurtailmentRun['transfers'][number][]; volumes: Float64Array[] } | null {
	const rules = farmRules(run.transfers, run.nodes);
	if (!rules.length) return null;
	for (const r of rules.filter(canMove)) {
		const v = run.series(r.fromNodeId, transferRuleKey(r.id));
		if (v && v.length !== days) throw new ProjectionInputError(`the run's ${transferRuleKey(r.id)} series has ${v.length} days, expected ${days}`);
	}
	const volumes = readRuleVolumes(rules, days, (id, key) => run.series(id, key));
	return volumes ? { rules, volumes } : null;
}

/**
 * The engine's attribution, recomputed on the run's stored flows, for what a
 * run saved before engine 1.5.0 doesn't store: which site bound each farm's
 * charge each day. Inputs mirror runModel's (run.ts): the canonical node
 * order, each node's consumptive share k, the sites outlet first then gauges
 * by id.
 */
function reattribute(run: ProjectionRun, days: number): { res: AttributionResult; pos: Int32Array; siteNodes: number[]; approximate: boolean } {
	const nodes = run.nodes;
	const topo = buildTopology(nodes);
	const index = new Map(nodes.map((n, i) => [n.id, i]));
	const zeros = () => new Float64Array(days);
	const inflow = nodes.map((n) => need(run, n.id, 'inflow_upstream', days));
	const outflow = nodes.map((n) => need(run, n.id, 'outflow', days));
	const runoff = nodes.map((n) => (n.kind === 'farm' ? need(run, n.id, 'runoff', days) : zeros()));
	const supplied = nodes.map((n) => (n.kind === 'gauge' ? zeros() : need(run, n.id, 'supplied', days)));
	const storage = nodes.map((n) => (n.kind === 'farm' ? need(run, n.id, 'dam_storage', days) : zeros()));
	const { rules: moved, approximate } = transferVolumes(run, index, days);
	// A crop supply table's remote share (engine ≥ 1.73.0) moves water from the supplying dam to the unit, as runModel counts it.
	const rules = [...moved, ...remoteLegs(run, days)];
	// The run's EWR sites, as runModel picked them (engine ≥ 1.5.0 honours each gauge's ewrSite flag; absent = a site).
	const siteNodes = ewrSiteNodes(nodes, topo.outflow);
	const order = canonicalOrder(nodes, topo);
	const res = attributeEwrShortfall({
		days,
		kind: nodes.map((n) => n.kind),
		upstream: topo.upstream,
		order,
		inflow,
		runoff,
		outflow,
		supplied,
		storage,
		consumptivePerSupplied: nodes.map((n) => consumptiveShare(n, run)),
		transfers: rules,
		sites: siteNodes.map((node, si) => ({
			node,
			shortfall: chargeShortfall(run, si === 0 && topo.outflow >= 0 ? null : nodes[node]!.id, days).values
		}))
	});
	const pos = new Int32Array(nodes.length);
	order.forEach((node, k) => (pos[node] = k));
	return { res, pos, siteNodes, approximate };
}

/** The farm's irrigation efficiency as runModel ran it: its own (1 outside (0, 1]), combined with its crops' own (engine ≥ 0.43.0). */
function runEfficiency(n: NetworkNode, run: Pick<ProjectionRun, 'crops' | 'cropAreas' | 'apanMm' | 'apanUnits' | 'irrigationSystems'>): number {
	const e = n.irrigationEfficiency > 0 && n.irrigationEfficiency <= 1 ? n.irrigationEfficiency : 1;
	const apan = run.apanUnits?.units[n.id] ?? run.apanMm ?? [];
	return run.crops && run.cropAreas ? modelFarmEfficiency(e, n.id, run.crops, run.cropAreas, apan, run.irrigationSystems) : e;
}

/** k = 1 − r for a farm (r at most 1 − e), 1 − r for another water user, 1 for a gauge; clamped as runModel clamps them (run.ts irrigation, otherUsers). */
function consumptiveShare(n: NetworkNode, run: Pick<ProjectionRun, 'crops' | 'cropAreas' | 'apanMm' | 'apanUnits'>): number {
	if (n.kind === 'user') {
		const r = n.userReturnPct ?? 0;
		return 1 - (Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 0);
	}
	if (n.kind !== 'farm') return 1;
	const e = runEfficiency(n, run);
	return 1 - runReturnFlow(n.returnFlowFraction, e);
}

/**
 * The season (1 Oct to the run's last day, from the run's first day when it
 * starts later) and its curtailment table over every farm, as runModel would
 * compute it with the season as its report window (curtailmentOverWindow,
 * without the other water users' rows, so a publication reads no user series
 * beyond PROJECTION_SERIES.user).
 */
export function analyseSeason(run: ProjectionRun): SeasonAnalysis {
	const d0 = toEpochDay(run.startDate);
	const days = toEpochDay(run.endDate) - d0 + 1;
	if (!(days > 0)) throw new ProjectionInputError('the run has no days');
	const to = Math.min(days - 1, Math.max(0, run.dataUntil ? toEpochDay(run.dataUntil) - d0 : days - 1));
	const dataUntil = fromEpochDay(d0 + to);
	const from = Math.max(0, toEpochDay(seasonStart(dataUntil)) - d0);
	const from30 = Math.max(0, to - 29);
	const window = { from, to, reportStart: fromEpochDay(d0 + from), reportEnd: fromEpochDay(d0 + to) };
	const { curtailment, sites, bindingApproximate } = curtailmentOverWindow(run, window, { otherUsers: false });
	return {
		startDate: run.startDate,
		dataUntil,
		season: { from, to, fromDate: window.reportStart, toDate: window.reportEnd },
		last30: { from: from30, to, fromDate: fromEpochDay(d0 + from30), toDate: window.reportEnd },
		curtailment,
		sites,
		bindingApproximate
	};
}

// ---------------------------------------------------------------------------
// The curtailment table over any window (issue #44)
// ---------------------------------------------------------------------------

/** A saved run, as the curtailment recompute sees it (no dataUntil: the window is the caller's). */
export type CurtailmentRun = Omit<ProjectionRun, 'dataUntil'>;

/** The curtailment table over one window, recomputed from a run's stored series. */
export interface WindowCurtailment {
	/** Farms, other water users and EWR sites, as runModel reports them with this window as the report window. */
	curtailment: CurtailmentSummary;
	/** The EWR sites in the engine's order, with their daily series over the whole run. */
	sites: SeasonSite[];
	/** True when a loop in the transfer rules made the binding sites approximate (transferVolumes). */
	bindingApproximate: boolean;
}

/** A run read once, whose curtailment table can then be worked out over any window. */
export interface PreparedCurtailment {
	/** The run's days (index 0 = startDate). */
	days: number;
	/** The table over `window` (day indices into the run, inclusive). Throws on an empty window or one outside the run. */
	over(window: ReportWindow): WindowCurtailment;
}

export interface CurtailmentOptions {
	/** Include the other water users' rows (reads their demand, return_flow and ewr_charge). Default true. */
	otherUsers?: boolean;
	/**
	 * For curtailmentSeriesKeys: the EWR sites whose charge followed their
	 * Reserve rule table (the stored EwrSiteSummary with ewrSource
	 * 'ruleTable'; the outlet as null), whose ewr_charge_shortfall is read in place of ewr_shortfall.
	 */
	ruleTableSites?: readonly (string | null)[];
	/**
	 * For curtailmentSeriesKeys: the run's demand objects (engine ≥ 1.7.0,
	 * ProjectionRun.demandObjects): a unit with an enabled one is read with
	 * its return_flow as well.
	 */
	demandObjects?: readonly ProjectionDemandObject[];
}

/**
 * The run's EWR sites (outlet first, then the gauges that are sites, by id)
 * and, per site, the farms and other users whose outflow reaches it, in the
 * canonical order, as attributeEwrShortfall lists them. Topology only: no
 * series.
 */
function siteCatchments(nodes: readonly NetworkNode[], topo: Topology): { siteNodes: number[]; farms: Int32Array[]; order: Int32Array } {
	const siteNodes = ewrSiteNodes(nodes, topo.outflow);
	const order = canonicalOrder(nodes, topo);
	const farms = siteNodes.map((site) => {
		const inF = new Uint8Array(nodes.length);
		const stack = [site];
		while (stack.length) {
			const i = stack.pop()!;
			if (inF[i]) continue;
			inF[i] = 1;
			for (const u of topo.upstream[i]!) stack.push(u);
		}
		return Int32Array.from(Array.from(order).filter((i) => inF[i] && nodes[i]!.kind !== 'gauge'));
	});
	return { siteNodes, farms, order };
}

/** The farms (node indices) upstream of two or more EWR sites: the ones whose binding site a run stores (engine ≥ 1.5.0). */
function ambiguousFarms(nodes: readonly NetworkNode[], farms: readonly Int32Array[]): number[] {
	const count = new Int32Array(nodes.length);
	for (const list of farms) for (const f of list) count[f]!++;
	return nodes.flatMap((n, i) => (n.kind === 'farm' && count[i]! >= 2 ? [i] : []));
}

/**
 * Every stored series prepareCurtailment reads for this model (null node =
 * catchment), so a caller that fetches series one at a time (the Runs tab's
 * reporting-window picker) knows what to fetch.
 *
 * `has` says which series the run stored. When it is given and the run
 * stores the binding site of every farm upstream of two or more EWR sites
 * (engine ≥ 1.5.0), those series are listed and the flows the binding-site
 * recompute needs are not. Without it, or for a run saved before 1.5.0, the
 * flows are listed: the recompute is the fallback. Given `has`, a run that
 * stores per-rule transfer volumes (engine ≥ 1.6.0) and needs the recompute
 * has those listed in place of the farms' net transfers.
 */
export function curtailmentSeriesKeys(
	nodes: readonly NetworkNode[],
	transfers: readonly Transfer[],
	options: CurtailmentOptions = {},
	has?: (nodeId: string | null, key: string) => boolean
): { nodeId: string | null; key: string }[] {
	const out: { nodeId: string | null; key: string }[] = [];
	const add = (nodeId: string | null, ...keys: string[]) => keys.forEach((key) => out.push({ nodeId, key }));
	const topo = buildTopology(nodes);
	const { siteNodes, farms } = siteCatchments(nodes, topo);
	const ambiguous = ambiguousFarms(nodes, farms);
	const stored = !!has && ambiguous.every((f) => has(nodes[f]!.id, EWR_BINDING_SERIES.key));
	const byId = new Map(nodes.map((n) => [n.id, n]));
	// A site whose charge followed its rule table is read by its own shortfall, instead of the pragmatic one.
	// (Or, given `has`, where the run stored one: what chargeShortfall reads.)
	const siteShortfallKey = (id: string | null) => (options.ruleTableSites?.includes(id) || has?.(id, 'ewr_charge_shortfall') ? 'ewr_charge_shortfall' : 'ewr_shortfall');
	// The farms whose net transfer series transferVolumes reads, or (given `has`, for a run
	// that stores them, engine ≥ 1.6.0) the per-rule volumes it reads in their place.
	const inRule = new Set<string>();
	for (const tr of expandTransferSplits(transfers)) {
		const a = byId.get(tr.fromNodeId);
		const b = tr.toNodeId === null ? undefined : byId.get(tr.toNodeId);
		if (tr.enabled && a && b && a !== b && a.kind === 'farm' && b.kind === 'farm') inRule.add(a.id).add(b.id);
	}
	const rules = farmRules(transfers, nodes);
	const ruleKeys = rules.filter(canMove).map((r) => ({ nodeId: r.fromNodeId, key: transferRuleKey(r.id) }));
	// (A network whose rules can never move water needs neither: every rule is 0.)
	const perRule = !stored && rules.length > 0 && (ruleKeys.length === 0 || (!!has && ruleKeys.every((k) => has(k.nodeId, k.key))));
	const sites = new Set(siteNodes);
	const remoteTo = new Set(plannedRemoteLegs(nodes, transfers).map((x) => x.to));
	nodes.forEach((n, i) => {
		if (!stored) add(n.id, 'inflow_upstream', 'outflow');
		if (n.kind === 'farm') {
			add(n.id, 'supplied', 'demand', 'ewr_charge', 'ewr_charge_irrigation');
			if (options.demandObjects?.some((o) => o.enabled !== false && o.nodeId === n.id)) add(n.id, 'return_flow');
			// Its basic-needs floor (engine ≥ 1.44.0): read when the run stored one (prepareCurtailment).
			if (hasFloor(options.demandObjects, n.id) && (!has || has(n.id, BASIC_NEEDS_SERIES.key))) add(n.id, BASIC_NEEDS_SERIES.key);
			if (!stored) add(n.id, 'runoff', 'dam_storage');
			if (!stored && !perRule && inRule.has(n.id)) add(n.id, 'transfer');
			// A remote share's volume (engine ≥ 1.73.0), which the recompute counts as a transfer.
			if (!stored && remoteTo.has(i)) add(n.id, REMOTE_SERIES.in.key);
		} else if (n.kind === 'user') {
			if (!stored || options.otherUsers !== false) add(n.id, 'supplied');
			if (options.otherUsers !== false) add(n.id, 'demand', 'return_flow', 'ewr_charge');
			// A Priority user's demand after the drought restriction (engine 1.86.0): read when the run stored one.
			if (options.otherUsers !== false && userRestrictionShare(n) > 0 && (!has || has(n.id, 'restricted_demand'))) add(n.id, 'restricted_demand');
		} else if (n.kind === 'gauge' && i !== topo.outflow && sites.has(i)) {
			add(n.id, siteShortfallKey(n.id), 'ewr_charged', 'ewr_natural');
		}
	});
	if (stored) for (const f of ambiguous) add(nodes[f]!.id, EWR_BINDING_SERIES.key);
	if (perRule) out.push(...ruleKeys);
	if (topo.outflow >= 0) add(null, siteShortfallKey(null), 'ewr_charged', 'ewr_natural');
	return out;
}

/** A stored binding-site series (NaN / null = not charged) as site indices, −1 = none. */
function storedBinding(v: StoredValues, days: number, sites: number): Int32Array {
	if (v.length !== days) throw new ProjectionInputError(`the run's ${EWR_BINDING_SERIES.key} series has ${v.length} days, expected ${days}`);
	const out = new Int32Array(days).fill(-1);
	for (let t = 0; t < days; t++) {
		const x = v[t];
		if (typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < sites) out[t] = x;
	}
	return out;
}

/**
 * Reads a saved run once for curtailmentOverWindow: its farm, other-user and
 * EWR-site series, and each day's binding site: stored by the run (engine ≥
 * 1.5.0), told from the charge for a farm upstream of one site, or else, for
 * a run saved before 1.5.0, recomputed with the engine's attribution on the
 * stored flows (reattribute). `over` is cheap, so a caller showing several
 * windows of one run prepares once.
 */
export function prepareCurtailment(run: CurtailmentRun, options: CurtailmentOptions = {}): PreparedCurtailment {
	const d0 = toEpochDay(run.startDate);
	const days = toEpochDay(run.endDate) - d0 + 1;
	if (!(days > 0)) throw new ProjectionInputError('the run has no days');
	const nodes = run.nodes;
	const topo = buildTopology(nodes);
	const { siteNodes, farms: siteFarms, order } = siteCatchments(nodes, topo);
	const pos = new Int32Array(nodes.length);
	order.forEach((node, k) => (pos[node] = k));
	const farms = nodes.flatMap((n, i) => {
		if (n.kind !== 'farm') return [];
		const input = {
			nodeId: n.id,
			name: n.name,
			demand: need(run, n.id, 'demand', days),
			supplied: need(run, n.id, 'supplied', days),
			ewrCharge: need(run, n.id, 'ewr_charge', days),
			ewrChargeIrrigation: need(run, n.id, 'ewr_charge_irrigation', days),
			consumptivePerSupplied: consumptiveShare(n, run),
			// A unit with demand objects (engine ≥ 1.7.0): k over the window from what it returned, as runModel has it.
			...(run.demandObjects?.some((o) => o.enabled !== false && o.nodeId === n.id) ? { returned: need(run, n.id, 'return_flow', days) } : {}),
			// Its basic-needs floor (engine ≥ 1.44.0), when the run stored one: a run before 1.44.0 has none, as its table.
			...(hasFloor(run.demandObjects, n.id) && run.series(n.id, BASIC_NEEDS_SERIES.key) ? { basicNeeds: need(run, n.id, BASIC_NEEDS_SERIES.key, days) } : {})
		} satisfies CurtailmentInput;
		return [{ i, input }];
	});
	const users: CurtailmentUserInput[] = [];
	if (options.otherUsers !== false) {
		for (const n of nodes) {
			if (n.kind !== 'user') continue;
			users.push({
				nodeId: n.id,
				name: n.name,
				// As runModel reads it (run.ts otherUsers): senior unless marked junior.
				senior: (n.userPriority ?? 'senior') !== 'junior',
				demand: need(run, n.id, 'demand', days),
				supplied: need(run, n.id, 'supplied', days),
				returned: need(run, n.id, 'return_flow', days),
				ewrCharge: need(run, n.id, 'ewr_charge', days),
				consumptivePerSupplied: consumptiveShare(n, run),
				// A Priority user's fixed restriction % (engine 1.86.0), as runModel reads it.
				...(userRestrictionShare(n) > 0 ? { restrictionPct: userRestrictionShare(n), ...restrictedOf(run, n.id, days) } : {})
			});
		}
	}
	const sites: SeasonSite[] = siteNodes.map((node, si) => {
		const isOutlet = si === 0 && nodes[node]!.downstreamNodeId === null;
		const id = isOutlet ? null : nodes[node]!.id;
		const short = chargeShortfall(run, id, days);
		return {
			nodeId: nodes[node]!.id,
			name: nodes[node]!.name,
			isOutlet,
			upstream: new Set(Array.from(siteFarms[si]!, (f) => nodes[f]!.id)),
			shortfall: short.values,
			charged: need(run, id, 'ewr_charged', days),
			natural: need(run, id, 'ewr_natural', days),
			...(short.ruleTable ? { ewrSource: 'ruleTable' as const } : {})
		};
	});
	const siteInputs: CurtailmentSiteInput[] = sites.map((s) => ({
		nodeId: s.nodeId,
		name: s.name,
		isOutlet: s.isOutlet,
		farmCount: s.upstream.size,
		shortfall: s.shortfall,
		charged: s.charged,
		natural: s.natural,
		...(s.ewrSource ? { ewrSource: s.ewrSource } : {})
	}));

	// Each farm's binding site per day: told from the charge (upstream of one
	// site), stored by the run (engine ≥ 1.5.0), or else, for a run saved
	// before 1.5.0, the recompute's, which is approximate only after a
	// transfer loop.
	const binding: Int32Array[] = nodes.map(() => new Int32Array(days).fill(-1));
	const charge: Float64Array[] = nodes.map(() => new Float64Array(days));
	let recomputed: ReturnType<typeof reattribute> | null = null;
	for (const { i, input } of farms) {
		charge[i] = input.ewrCharge;
		const above = siteFarms.flatMap((list, si) => (list.includes(i) ? [si] : []));
		const derived = bindingFromCharge(input.ewrCharge, above);
		const stored = derived ? undefined : run.series(nodes[i]!.id, EWR_BINDING_SERIES.key);
		if (derived) binding[i] = derived;
		else if (stored) binding[i] = storedBinding(stored, days, siteNodes.length);
		else {
			recomputed ??= reattribute(run, days);
			binding[i] = recomputed.res.binding[i]!;
		}
	}
	// What bindingSite reads: each site's node, each farm's binding and (stored) charge.
	const res: AttributionResult = {
		sites: sites.map((s, si) => ({ node: siteNodes[si]!, farms: siteFarms[si]!, charged: s.charged, natural: s.natural })),
		charge,
		chargeIrrigation: [],
		binding
	};
	const approximate = recomputed?.approximate ?? false;
	return {
		days,
		over(window) {
			if (!(window.from >= 0 && window.to < days)) throw new ProjectionInputError(`the window ${window.reportStart} … ${window.reportEnd} is outside the run`);
			const farmInputs = farms.map(({ i, input }) => {
				const bind = bindingSite(res, i, window.from, window.to, (node) => pos[node]!);
				return { ...input, ewrBindingSiteId: bind < 0 ? null : nodes[siteNodes[bind]!]!.id };
			});
			const curtailment = computeCurtailment(farmInputs, window, siteInputs);
			// runModel adds the rows only when the network has other water users.
			if (users.length) curtailment.otherUsers = otherUserCurtailment(users, window);
			return { curtailment, sites, bindingApproximate: approximate };
		}
	};
}

/**
 * The curtailment table (farms, other water users, EWR sites) over any
 * window of a saved run, from its stored daily series: what runModel reports
 * with that window as the project's report window, the EWR site that bound
 * each farm's charge included (exact, except after a transfer loop:
 * `bindingApproximate`). Over the run's own window it is the stored table.
 * Pure. For several windows of one run, prepareCurtailment once.
 */
export function curtailmentOverWindow(run: CurtailmentRun, window: ReportWindow, options: CurtailmentOptions = {}): WindowCurtailment {
	return prepareCurtailment(run, options).over(window);
}

// ---------------------------------------------------------------------------
// One farm (E1, E4, E7)
// ---------------------------------------------------------------------------

function totals(demand: StoredValues, supplied: StoredValues, startDate: string, from: string, to: string): WindowTotals {
	const d = windowSummary(demand, startDate, from, to);
	const s = windowSummary(supplied, startDate, from, to);
	const demandM3 = d?.sum ?? 0;
	const suppliedM3 = s?.sum ?? 0;
	const days = d?.days ?? 0;
	return {
		from: d?.from ?? from,
		to: d?.to ?? to,
		demandM3,
		suppliedM3,
		fraction: days > 0 && demandM3 >= DEMAND_PCT_FLOOR_M3_DAY * days ? suppliedM3 / demandM3 : null
	};
}

const clamp01 = (x: number) => Math.min(Math.max(x, 0), 1);

/** A month's demand and supply (days lo … hi): farmProjection's loop over a month's days, in its own function (the day-loop rule, engine-audit.md § Day loops and kept objects). */
function monthSumsOver(demand: ArrayLike<number>, supplied: ArrayLike<number>, lo: number, hi: number) {
	let dm = 0;
	let sm = 0;
	for (let t = lo; t <= hi; t++) {
		dm += demand[t]!;
		sm += supplied[t]!;
	}
	return { dm, sm };
}

/**
 * The FarmProjection of one farm (farmView.ts): the season, the last 30 days,
 * the dam, the same dates last season, the 12 months to dataUntil and the
 * river's share. Pass the SeasonAnalysis when projecting several farms of one
 * run, so the season's curtailment is computed once. equitableFraction and
 * aboveBelowShareM3Day are stored as computed: the API hides them from a
 * viewer below the aggregate rule (FARMER_K).
 */
export function farmProjection(run: ProjectionRun, nodeId: string, analysis: SeasonAnalysis = analyseSeason(run)): FarmProjection {
	const node = run.nodes.find((n) => n.id === nodeId);
	if (!node || node.kind !== 'farm') throw new ProjectionInputError(`hydrological unit ${nodeId} is not a unit with land in the run`);
	const cf: CurtailmentFarm | undefined = analysis.curtailment.farms.find((f) => f.nodeId === nodeId);
	if (!cf) throw new ProjectionInputError(`no curtailment row for farm ${nodeId}`);
	const d0 = toEpochDay(run.startDate);
	const days = toEpochDay(run.endDate) - d0 + 1;
	const demand = need(run, nodeId, 'demand', days);
	const supplied = need(run, nodeId, 'supplied', days);
	const deficit = need(run, nodeId, 'deficit', days);
	const storage = need(run, nodeId, 'dam_storage', days);
	const spill = need(run, nodeId, 'spill', days);
	const charge = need(run, nodeId, 'ewr_charge', days);
	const { season: sw, last30: lw } = analysis;
	// A dam's capacity and stop level on a run day (engine ≥ 1.30.0: sediment, an in-service date;
	// ../network/development.ts), so a level is a share of what the dam could hold that day.
	const capOn = (t: number) => damCapacityOn(node, d0 + t);
	const hasDam = node.damCapacityM3 > 0;
	const stopOn = (t: number) => capOn(t) * node.damMinPct;
	const pctAt = (t: number) => {
		const c = capOn(t);
		return c > 0 ? storage[t]! / c : 0;
	};

	// The season's short days, and how many had the dam at its stop level (the
	// engine only lets irrigation draw above it, so a dam farm is short only there).
	// A unit whose demands all draw on the river (§2.7j): its dam serves none of them, so a short day is never the dam's.
	const onlyRiver = hasDam && servesOnlyRiver(run, node);
	// A dam unit with river abstractions beside it (§2.7j, engine ≥ 1.111.0): each side's short days apart. The
	// river side was short when an abstraction was (river_short@); the dam side when the rest of the shortfall
	// against what the unit asked for (after any drought restriction) is more than noise and the dam sat at its
	// stop level. Null on a run before 1.111.0: every short day at the stop
	// level is put down to the dam, as before.
	const riverShort = hasDam && !onlyRiver ? riverShortOf(run, node, days) : null;
	// The dam side's own shortfall is the unit's shortfall against what its sources were asked for, less the river
	// side's: under a drought restriction that is restricted_demand − supplied (deficit holds the cut as well, the
	// river side's cut included, which isn't the dam's); without one, deficit.
	const restricted = riverShort ? run.series(nodeId, RESTRICTION_SERIES.restricted.key) : undefined;
	if (restricted && restricted.length !== days) throw new ProjectionInputError(`the run's ${RESTRICTION_SERIES.restricted.key} series has ${restricted.length} days, expected ${days}`);
	const askedShort = (t: number) => (restricted ? val(restricted[t]) - supplied[t]! : deficit[t]!);
	const shortMonths = new Set<string>();
	let shortDays = 0;
	let atStop = 0;
	let onRiverDays = 0;
	let both = 0;
	for (let t = sw.from; t <= sw.to; t++) {
		if (!(deficit[t]! > NOISE_M3)) continue;
		shortDays++;
		shortMonths.add(fromEpochDay(d0 + t).slice(0, 7));
		const r = riverShort ? riverShort[t]! : 0;
		const riverSide = r > NOISE_M3;
		const damSide = hasDam && !onlyRiver && capOn(t) > 0 && storage[t]! <= stopOn(t) + 1e-3 && (!riverShort || askedShort(t) - r > NOISE_M3);
		if (damSide) atStop++;
		if (riverSide) onRiverDays++;
		if (damSide && riverSide) both++;
	}
	const seasonTotals = totals(demand, supplied, run.startDate, sw.fromDate, sw.toDate);
	const season: SeasonTotals = {
		...seasonTotals,
		shortDays,
		shortMonths: [...shortMonths].sort(),
		shortDaysAtStopLevel: atStop,
		...(onlyRiver ? { onlyRiver } : {}),
		...(riverShort ? { shortDaysRiver: onRiverDays, shortDaysBoth: both } : {})
	};
	const last30 = totals(demand, supplied, run.startDate, lw.fromDate, lw.toDate);

	let dam: DamState | null = null;
	if (hasDam) {
		const e = sw.to;
		const usableM3 = node.damMinPct > 0 ? Math.max(storage[e]! - stopOn(e), 0) : null;
		const use14 = windowSummary(damDraw(run, node, supplied), run.startDate, fromEpochDay(d0 + Math.max(0, e - 13)), analysis.dataUntil)!.mean;
		let lastSpill: string | null = null;
		for (let t = e; t >= 0; t--) {
			if (spill[t]! > NOISE_M3) {
				lastSpill = fromEpochDay(d0 + t);
				break;
			}
		}
		dam = {
			pct: pctAt(e),
			storageM3: storage[e]!,
			usableM3,
			pct30dAgo: pctAt(Math.max(0, e - 30)),
			storage30dAgoM3: storage[Math.max(0, e - 30)]!,
			lastSpill,
			use14M3Day: use14,
			usableDays: usableM3 !== null && use14 > 0 ? usableM3 / use14 : null
		};
	}

	// The same dates a year earlier, from this run (E4): comparing publications would mix model changes with weather.
	const lsFrom = yearBefore(sw.fromDate);
	const lsTo = yearBefore(sw.toDate);
	const lastSeason =
		toEpochDay(lsFrom) < d0
			? null
			: {
					from: lsFrom,
					to: lsTo,
					fraction: totals(demand, supplied, run.startDate, lsFrom, lsTo).fraction,
					damPct: hasDam ? pctAt(toEpochDay(lsTo) - d0) : null
				};

	// The 12 calendar months to dataUntil, oldest first; the last may be partial.
	const monthly: MonthTotals[] = [];
	const endY = Number(analysis.dataUntil.slice(0, 4));
	const endM = monthOfEpochDay(d0 + sw.to);
	for (let k = 11; k >= 0; k--) {
		const mi = endY * 12 + (endM - 1) - k;
		const y = Math.floor(mi / 12);
		const m = (mi % 12) + 1;
		const month = `${y}-${String(m).padStart(2, '0')}`;
		const first = toEpochDay(`${month}-01`);
		const nextFirst = toEpochDay(m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`);
		const lo = Math.max(0, first - d0);
		const hi = Math.min(sw.to, nextFirst - 1 - d0);
		const { dm, sm } = monthSumsOver(demand, supplied, lo, hi);
		monthly.push({ month, demandM3: dm, suppliedM3: sm, damPctEnd: hasDam && hi >= lo ? pctAt(hi) : null });
	}

	// The river's share over the season (design §3 Q2, §5, §6.2). Magnitudes positive.
	let chargedDays = 0;
	for (let t = sw.from; t <= sw.to; t++) if (charge[t]! < 0) chargedDays++;
	const windowDays = sw.to - sw.from + 1;
	const supplyCutM3Day = Math.max(0, -(cf.ewrSupplyCutM3Day ?? 0));
	const storageM3Day = Math.max(0, -(cf.ewrChargeStorageM3Day ?? 0));
	const headline = cf.demandM3Day >= DEMAND_PCT_FLOOR_M3_DAY ? clamp01((cf.suppliedM3Day - supplyCutM3Day) / cf.demandM3Day) : null;
	const sites: RiverSite[] = analysis.sites
		.filter((s) => s.upstream.has(nodeId))
		.map((s) => {
			let notMet = 0;
			let onlyNatural = 0;
			for (let t = sw.from; t <= sw.to; t++) {
				if (!(s.shortfall[t]! < 0)) continue;
				notMet++;
				if (!(s.charged[t]! < 0)) onlyNatural++;
			}
			return { name: s.name, daysNotMet: notMet, daysOnlyNatural: onlyNatural };
		});
	const binding = cf.ewrBindingSiteId ? (analysis.sites.find((s) => s.nodeId === cf.ewrBindingSiteId)?.name ?? null) : null;

	return {
		nodeId,
		name: node.name,
		// The capacity on the projection's last day (sw.to): what "x of y m³" reads against.
		damCapacityM3: hasDam ? capOn(sw.to) : 0,
		damMinPct: node.damMinPct,
		irrigationEfficiency: runEfficiency(node, run),
		dataFrom: run.startDate,
		dataUntil: analysis.dataUntil,
		season,
		last30,
		dam,
		lastSeason,
		monthly,
		river: {
			demandM3Day: cf.demandM3Day,
			suppliedM3Day: cf.suppliedM3Day,
			supplyCutM3Day,
			storageM3Day,
			chargedDays,
			windowDays,
			perChargedDaySupplyCutM3: chargedDays > 0 ? (supplyCutM3Day * windowDays) / chargedDays : null,
			perChargedDayStorageM3: chargedDays > 0 ? (storageM3Day * windowDays) / chargedDays : null,
			headline,
			band: modelBand(headline, storageM3Day, DEMAND_PCT_FLOOR_M3_DAY),
			equitableFraction: analysis.curtailment.equitableFraction,
			aboveBelowShareM3Day: analysis.curtailment.equitableFraction === null ? null : cf.reduceGainM3Day,
			cutBeyondShare: (cf.ewrCutBeyondShareM3Day ?? 0) > 0,
			sites,
			bindingSite: binding
		}
	};
}

// ---------------------------------------------------------------------------
// The catchment (run_publication.catchment_view)
// ---------------------------------------------------------------------------

/** Days not met at one EWR site, to dataUntil: counts, never volumes (design §10.3). */
export interface CatchmentSite {
	name: string;
	isOutlet: boolean;
	daysNotMet: { run: number; season: number; last30: number };
}

/**
 * What every member of the project, farmers included, may read about the
 * catchment in a publication (run_publication.catchment_view). Counts and
 * dates only: no flow volume (natural flow minus outflow minus your own use
 * is your neighbours' use in a small catchment) and no total of farm
 * quantities (a total below the aggregate rule's k holders reveals a
 * neighbour; the rule depends on the viewer, and this is stored once).
 */
export interface CatchmentView {
	runStart: string;
	dataUntil: string;
	season: { from: string; to: string; days: number };
	last30: { from: string; to: string; days: number };
	/** Days from the run's start to dataUntil (the span `daysNotMet.run` counts over). */
	runDays: number;
	farmCount: number;
	sites: CatchmentSite[];
}

export function catchmentView(run: ProjectionRun, analysis: SeasonAnalysis = analyseSeason(run)): CatchmentView {
	const count = (a: Float64Array, from: number, to: number) => {
		let n = 0;
		for (let t = from; t <= to; t++) if (a[t]! < 0) n++;
		return n;
	};
	const { season: sw, last30: lw } = analysis;
	const runDays = sw.to + 1;
	return {
		runStart: run.startDate,
		dataUntil: analysis.dataUntil,
		season: { from: sw.fromDate, to: sw.toDate, days: sw.to - sw.from + 1 },
		last30: { from: lw.fromDate, to: lw.toDate, days: lw.to - lw.from + 1 },
		runDays,
		farmCount: run.nodes.filter((n) => n.kind === 'farm').length,
		sites: analysis.sites.map((s) => ({
			name: s.name,
			isOutlet: s.isOutlet,
			daysNotMet: { run: count(s.shortfall, 0, sw.to), season: count(s.shortfall, sw.from, sw.to), last30: count(s.shortfall, lw.from, lw.to) }
		}))
	};
}
