// The Excel audit workbook's formulas (./audit.ts), evaluated as a
// spreadsheet would, reproduce runModel's stored numbers: on a hand-built
// farm that takes every formula branch, and on every supported farm of a
// set of random networks (./testing/fuzz.ts). Their Excel text keeps the
// tree's order of operations.
import { describe, expect, it } from 'vitest';
import { monthOfEpochDay, toEpochDay } from '../calendar';
import type { Borehole, DemandObject, ModelInput, ModelOutput, NetworkNode, Transfer } from '../project';
import { runModel } from '../run';
import { supplyOf } from '../network/supply';
import { randomInput } from '../testing/fuzz';
import { FARM_COLUMNS } from './columns';
import { AUDIT_MIXED_TOP_UP, AUDIT_OBJECTS_FULL_ALLOCATION, AUDIT_RIVER_POOL_EVAPORATION, AUDIT_REQUIRED_SERIES, AUDIT_UNSUPPORTED_SERIES, auditFormula, evaluateAudit, farmAuditPlan, isFormula, type AuditExpr, type AuditRun } from './audit';

function auditRun(input: ModelInput, out: ModelOutput, nodeId: string): AuditRun {
	const of = (id: string | null) => new Map(out.series.filter((s) => s.nodeId === id).map((s) => [s.key, s.values]));
	return {
		settings: input.settings,
		model: input.model,
		startDate: out.startDate,
		days: out.days,
		apanDailyDays: out.summary.apanDaily?.dailyDays ?? 0,
		farm: of(nodeId),
		catchment: of(null)
	};
}

const tol = (x: number) => 1e-6 + 1e-9 * Math.abs(x);

/** The largest |formula − model| over the run, and where; null when every day agrees to float noise. */
function disagreement(input: ModelInput, out: ModelOutput, nodeId: string): string | null {
	const r = farmAuditPlan(auditRun(input, out, nodeId), nodeId);
	if (!('plan' in r)) throw new Error(`unsupported: ${r.unsupported.join(', ')}`);
	const { values } = evaluateAudit(r.plan);
	const scale = Math.max(1, ...r.plan.params.map((p) => Math.abs(p.value)).filter(Number.isFinite));
	for (const c of r.plan.columns) {
		// A working column (the trigger rule's switch) has no series to compare with.
		if (!isFormula(c) || !c.model) continue;
		const v = values.get(c.key)!;
		for (let t = 0; t < out.days; t++) {
			const m = Number(c.model![t]);
			const s = Math.max(scale, Math.abs(m), Math.abs(v[t]!));
			if (Math.abs(v[t]! - m) > tol(s)) return `${nodeId} ${c.key} day ${t}: formula ${v[t]} ≠ model ${m}`;
		}
	}
	return null;
}

const node = (over: Partial<NetworkNode> & Pick<NetworkNode, 'id' | 'name' | 'kind' | 'downstreamNodeId'>): NetworkNode =>
	({
		sortOrder: 0,
		areaKm2: 10,
		pctUpstreamToDam: 0,
		pctRunoffToDam: 0,
		damCapacityM3: 0,
		damInitialPct: 0,
		damMinPct: 0,
		divertCapacityM3Day: 0,
		irrigationEfficiency: 1,
		returnFlowFraction: 0,
		damAreaFullM2: null,
		damAreaExponent: 0.7,
		damSeepagePerDay: 0,
		...over
	}) as NetworkNode;

const days = 3 * 365;
const rain = Array.from({ length: days }, (_, i) => (i % 17 === 0 ? 45 : i % 5 === 0 ? 6 : i % 97 === 3 ? null : 0));

/** Two farms in a chain, dams on both: b > 1 with part of the seepage lost upstream, a diversion and a demand factor below. */
function handBuilt(): ModelInput {
	return {
		settings: {
			runoffModel: 'gr4j',
			gr4j: { x1: 300, x2: 0, x3: 60, x4: 1.8, warmupDays: 365 },
			apanMm: [150, 180, 200, 210, 180, 150, 100, 60, 40, 40, 60, 100] as never,
			lakeEvapFactorMonthly: [0.8, 0.8, 0.85, 0.85, 0.85, 0.8, 0.75, 0.7, 0.7, 0.7, 0.75, 0.8] as never
		},
		model: {
			nodes: [
				node({ id: 'out', name: 'Outlet', kind: 'gauge', downstreamNodeId: null, areaKm2: 0 }),
				node({
					id: 'low',
					name: 'Lower farm',
					kind: 'farm',
					downstreamNodeId: 'out',
					pctUpstreamToDam: 0.4,
					pctRunoffToDam: 0.7,
					divertCapacityM3Day: 900,
					damCapacityM3: 60_000,
					damInitialPct: 0.3,
					damMinPct: 0.05,
					damAreaFullM2: 30_000,
					damAreaExponent: 0.8,
					damSeepagePerDay: 0.002,
					irrigationEfficiency: 0.8,
					returnFlowFraction: 0.1,
					demandFactor: [1, 1, 1.2, 1.2, 1.2, 1, 1, 0.8, 0.8, 0.8, 1, 1]
				}),
				node({
					id: 'up',
					name: 'Upper farm',
					kind: 'farm',
					downstreamNodeId: 'low',
					pctRunoffToDam: 1,
					damCapacityM3: 25_000,
					damInitialPct: 1,
					damAreaFullM2: 12_000,
					damAreaExponent: 1.6,
					damSeepagePerDay: 0.01,
					damSeepageReturnPct: 0.4,
					irrigationEfficiency: 0.75,
					returnFlowFraction: 0.075
				})
			],
			crops: [{ id: 'c', name: 'Citrus', cropFactor: [0.7, 0.7, 0.75, 0.75, 0.75, 0.7, 0.65, 0.6, 0.6, 0.6, 0.65, 0.7] as never }],
			cropAreas: [
				{ nodeId: 'low', cropId: 'c', areaM2: 400_000 },
				{ nodeId: 'up', cropId: 'c', areaM2: 600_000 }
			],
			transfers: []
		},
		series: { rain_catchment_mm: { startDate: '2019-10-01', values: rain } }
	};
}

describe('farmAuditPlan + evaluateAudit', () => {
	it('reproduce a hand-built farm pair, dam storage carried from row to row', () => {
		const input = handBuilt();
		const out = runModel(input);
		for (const id of ['up', 'low']) expect(disagreement(input, out, id)).toBeNull();
		// The branches it is there for: b > 1's evaporation limit, a lost seepage share, a demand factor, a diversion cap.
		const up = farmAuditPlan(auditRun(input, out, 'up'), 'up');
		const low = farmAuditPlan(auditRun(input, out, 'low'), 'low');
		if (!('plan' in up) || !('plan' in low)) throw new Error('unsupported');
		expect(up.plan.columns.map((c) => c.key)).toContain('dam_seepage_lost');
		expect(low.plan.columns.map((c) => c.key)).not.toContain('dam_seepage_lost');
		expect(new Set(low.plan.columns.find((c) => c.key === 'demand_factor')!.values)).toEqual(new Set([1, 1.2, 0.8]));
		const upStore = out.series.find((s) => s.nodeId === 'up' && s.key === 'dam_storage')!.values;
		expect(Math.min(...upStore)).toBeLessThan(25_000 * 0.9);
	});

	it('refuses a farm with a hands-off flow or River to dam by month (engine 1.32.0), naming each', () => {
		const input = handBuilt();
		Object.assign(input.model.nodes.find((n) => n.id === 'low')!, { handsOffEwr: true, divertMonthlyM3Day: new Array(12).fill(500) });
		const out = runModel(input);
		const r = farmAuditPlan(auditRun(input, out, 'low'), 'low');
		expect('unsupported' in r && r.unsupported).toEqual(['a hands-off flow', 'River to dam by month']);
		// A hands-off flow of 0 in every month is none: the farm stays supported.
		Object.assign(input.model.nodes.find((n) => n.id === 'low')!, { handsOffEwr: false, handsOffM3Day: new Array(12).fill(0), divertMonthlyM3Day: null });
		expect(disagreement(input, runModel(input), 'low')).toBeNull();
	});

	it("labels each column with FARM_COLUMNS' FarmTemplate letter", () => {
		const input = handBuilt();
		const out = runModel(input);
		const r = farmAuditPlan(auditRun(input, out, 'up'), 'up');
		if (!('plan' in r)) throw new Error('unsupported');
		const letters = new Map(FARM_COLUMNS.map((c) => [c.key, c.letter]));
		for (const c of r.plan.columns) expect(c.letter, c.key).toBe(letters.get(c.key) ?? null);
		expect(r.plan.columns.filter((c) => c.letter).length).toBe(20);
	});

	it('the largest difference per day is float noise on a supported farm', () => {
		const input = handBuilt();
		const out = runModel(input);
		const r = farmAuditPlan(auditRun(input, out, 'low'), 'low');
		if (!('plan' in r)) throw new Error('unsupported');
		const { largestDifference } = evaluateAudit(r.plan);
		expect(largestDifference).toHaveLength(out.days);
		expect(Math.max(...largestDifference)).toBeLessThan(1e-6);
	});

	/**
	 * A random network with the features this workbook carries put on the farms it already audits, for this
	 * test only: the generator stacks so many features on a farm that a supply rule on a farm with nothing the
	 * workbook refuses is rare (60 plain networks reach river first and run of river once each, the trigger rule
	 * and a pump beside a release rule never). By the farm's place among them: the trigger rule, river first
	 * beside a pass-inflow release, the trigger rule beside a fixed release, river first alone, and no supply
	 * rule; a farm without a dam runs of river (or keeps none). The pump has a capacity on every other farm.
	 * Across those, a third of the farms get four boreholes (one of each mode, one into the dam, an annual cap,
	 * stream depletion with a lag), a third the unit's combined boreholes, a third none. Every river off-take
	 * loses a fifth of its water on the way where it lost none, and half of what it loses seeps back to the
	 * river below its source (the generator returns seepage too rarely for these 60 networks to audit a farm with it).
	 * A third of the audited farms with demand objects get a river abstraction for their first object, and half of
	 * those one for the crops.
	 * In every other network without an allocation mode, the audited farms with demand objects get a registered
	 * volume and the run a full allocation.
	 */
	function withCarriedFeatures(input: ModelInput, farms: readonly string[], seed: number): ModelInput {
		const biased = structuredClone(input);
		for (const tr of biased.model.transfers) if (tr.source === 'river') Object.assign(tr, { lossPct: tr.lossPct || 0.2, lossReturnPct: 0.5, lossReturnNodeId: null });
		farms.forEach((id, k) => {
			const n = biased.model.nodes.find((x) => x.id === id)!;
			const pump = { pumpCapacityM3Day: (seed + k) % 2 ? null : 50 * (1 + ((seed + k) % 7)) };
			const size = [2, 40, 900][Math.floor((seed + k) / 3) % 3]!;
			const bores = (seed + k) % 3;
			if (bores === 1) {
				const bh = (id: string, over: Partial<Borehole>): Borehole => ({ id: `audit-${n.id}-${id}`, nodeId: n.id, name: `Borehole ${id}`, capacityM3Day: size, annualCapM3: null, mode: 'supplemental', emergencyBelowPct: 0.6, target: 'direct', depletionFactor: 0, ...over });
				(biased.model.boreholes ??= []).push(bh('a', { mode: 'primary', annualCapM3: size * 90, depletionFactor: 0.3 }), bh('b', { target: 'dam', capacityM3Day: size * 3 }), bh('c', { mode: 'emergency', depletionFactor: 0.5 }), bh('d', { annualCapM3: size * 200 }));
				n.streamDepletionLagDays = 12;
			} else if (bores === 2) Object.assign(n, { boreholeCapacityM3Day: size, boreholeRule: (['supplemental', 'primary', 'drought'] as const)[(seed + k) % 5 % 3], boreholeTriggerPct: 0.7, streamDepletionFrac: 0.25, streamDepletionLagDays: 0 });
			const variant = (seed + k) % 5;
			if (variant === 4) return;
			if (!(n.damCapacityM3 > 0)) return void Object.assign(n, { supplyRule: 'runOfRiver' }, pump);
			if (variant === 0) Object.assign(n, { supplyRule: 'trigger', supplyTriggerPct: 0.9, supplyStopPct: 1 }, pump);
			else if (variant === 1) Object.assign(n, { supplyRule: 'riverFirst', damReleaseRule: 'passInflow', damReleaseM3Day: null }, pump);
			else if (variant === 2) Object.assign(n, { supplyRule: 'trigger', supplyTriggerPct: 0.5, supplyStopPct: 0.8, damReleaseRule: 'fixed', damReleaseM3Day: Array(12).fill(20) }, pump);
			else Object.assign(n, { supplyRule: 'riverFirst' }, pump);
		});
		// River abstractions beside the dam (model.md §2.7j) on a third of the audited farms with demand objects: the
		// first object supplied first from the river through a pump below its demand, and on every other such farm the
		// crops from the river too, without a pump capacity (a second level of abstractions, short when the river is);
		// the farm's other demands stay on the dam side. The generator puts abstractions on few farms the workbook audits.
		farms.forEach((id, k) => {
			const objs = (biased.model.demandObjects ?? []).filter((o) => o.nodeId === id && o.enabled !== false).sort((a, b) => (a.id < b.id ? -1 : 1));
			if (!objs.length || (seed + k) % 3 !== 0) return;
			const n = biased.model.nodes.find((x) => x.id === id)!;
			const asks = objs[0]!.sizing === 'perUnit' ? ((objs[0]!.count ?? 0) * (objs[0]!.litresPerUnitDay ?? 0)) / 1000 : Math.max(...(objs[0]!.monthlyM3Day ?? [0]).map((v) => v ?? 0));
			Object.assign(objs[0]!, { waterSource: 'river', riverPumpM3Day: asks > 0 ? asks / 2 : 5, riverPoolM3: null, priority: 'first', rank: 1 });
			if ((seed + k) % 2 === 0) Object.assign(n, { cropWaterSource: 'river', cropRiverPumpM3Day: null, cropRiverPoolM3: null });
			else Object.assign(n, { cropWaterSource: 'dam' });
		});
		// A full allocation (model.md §2.12a) on the audited farms with demand objects, in every other network that runs
		// without an allocation mode: the generator draws the mode for a quarter of its seeds and stacks it on farms the
		// workbook refuses for something else, so these 60 networks audit no farm with objects under one otherwise. The
		// registered volume runs from well below the demand to well above it, so the factor is on both sides of 1.
		const mode = biased.settings.allocationMode;
		if (seed % 2 === 0 && (mode === undefined || mode === null || mode === 'none')) {
			const withObjects = farms.filter((id) => (biased.model.demandObjects ?? []).some((o) => o.nodeId === id && o.enabled !== false));
			if (withObjects.length) {
				biased.settings.allocationMode = 'fullAllocation';
				biased.model.allocations = [...(biased.model.allocations ?? []), ...withObjects.map((id, k) => ({ id: `audit-al-${id}`, nodeId: id, waterSource: 'surface', volumeM3PerYear: [20_000, 200_000, 2_000_000][(seed / 2 + k) % 3]! }))] as ModelInput['model']['allocations'];
			}
		}
		return biased;
	}

	/**
	 * A river abstraction with a pool on every audited farm with demand objects (model.md §2.7j), in a pass of its own
	 * so the farms with abstractions, and with pools, are in the tens rather than the few withCarriedFeatures reaches:
	 * the first object, supplied first, through a pump below its demand; a second object in the crops' level without a
	 * pump capacity; on every other farm the crops too. The pools hold from under a day's demand to weeks of it. Null
	 * when none of the farms has an object.
	 */
	function withPoolsPut(input: ModelInput, farms: readonly string[], seed: number): ModelInput | null {
		const biased = structuredClone(input);
		let put = false;
		farms.forEach((id, k) => {
			const objs = (biased.model.demandObjects ?? []).filter((o) => o.nodeId === id && o.enabled !== false).sort((a, b) => (a.id < b.id ? -1 : 1));
			if (!objs.length) return;
			put = true;
			const n = biased.model.nodes.find((x) => x.id === id)!;
			const asks = objs[0]!.sizing === 'perUnit' ? ((objs[0]!.count ?? 0) * (objs[0]!.litresPerUnitDay ?? 0)) / 1000 : Math.max(...(objs[0]!.monthlyM3Day ?? [0]).map((v) => v ?? 0));
			const size = Math.max(asks, 5) * [0.5, 5, 30][(seed + k) % 3]!;
			Object.assign(objs[0]!, { waterSource: 'river', riverPumpM3Day: asks > 0 ? asks * 0.8 : 5, riverPoolM3: size, priority: 'first', rank: 1 });
			if (objs[1]) Object.assign(objs[1], { waterSource: 'river', riverPumpM3Day: null, riverPoolM3: size * 2, priority: 'shared' });
			if ((seed + k) % 2 === 0) Object.assign(n, { cropWaterSource: 'river', cropRiverPumpM3Day: null, cropRiverPoolM3: size * 10 });
			else Object.assign(n, { cropWaterSource: 'dam' });
		});
		return put ? biased : null;
	}

	it('reproduce every supported farm of 60 random networks, plain, with the carried features and with pools put on them', () => {
		let audited = 0;
		let refused = 0;
		// Farms audited with a release rule that released something (model.md §2.7a item 3), by rule.
		const released = { passInflow: 0, fixed: 0 };
		// Farms audited with a river pump that pumped something (model.md §2.7a), by the rule the engine ran
		// (1 river first, 2 trigger, 3 run of river), and those of them with a release rule beside it.
		const pumped = { 1: 0, 2: 0, 3: 0 };
		let pumpedWithRelease = 0;
		// Farms audited whose boreholes pumped something (model.md §2.7d): with no river pump or release rule, beside a
		// pump that took water, beside a release that released; those that pumped into the dam, whose pumping the river
		// paid for (stream depletion), and with an annual cap on a borehole that pumped.
		const bored = { alone: 0, withPump: 0, withRelease: 0, intoDam: 0, depleted: 0, capped: 0 };
		// Farms audited with river off-take water (model.md §2.6a): that met the demand, topped up the dam, flowed on;
		// farms off-takes took from, and farms their seepage came back below; those with a pump or boreholes that gave water too.
		const offtaken = { used: 0, toDam: 0, passed: 0, out: 0, returned: 0, withPump: 0, withBoreholes: 0 };
		// Farms audited with demand objects (model.md §2.7f): any; with an object that got less than its demand on a day
		// it got something (a level shared pro rata), one that got nothing on a day it asked (a later level cut off), more
		// than one supply level besides the crops', a schedule, a basic-needs floor, and a return share that returned water.
		// And under a full allocation's demand factor (model.md §2.12a): any, and with a factor other than 1 on a day an object asked.
		const objected = { any: 0, shared: 0, cutOff: 0, levels: 0, scheduled: 0, floored: 0, returned: 0, allocated: 0, allocatedScaled: 0 };
		// Farms audited with river abstractions beside the dam (model.md §2.7j): any; one that took water; one that got less
		// than it wanted from a level short of flow; one held to its pump; the crops' own; two supply levels of them; and
		// a dam side that supplied its own demands beside them; one beside a pass-inflow release without amounts that kept the EWR
		// required here from them (the flow they may take below the flow past the dam on a day with an EWR).
		const rivered = { any: 0, took: 0, short: 0, pumpHeld: 0, crops: 0, levels: 0, damSide: 0, keptEwr: 0 };
		// Farms audited with a pool at a river abstraction: any; one drawn; one emptied; one refilled short of its room; one
		// back at its capacity after a draw; two pools on one farm; and one whose pump left demand unmet although the water was there.
		const pools = { any: 0, drawn: 0, emptied: 0, partRefill: 0, full: 0, two: 0, pumpLimited: 0 };
		/** Audits every supported farm of one run; returns their ids. */
		const audit = (input: ModelInput, where: string): string[] => {
			const out = runModel(input);
			const ids: string[] = [];
			for (const n of input.model.nodes) {
				if (n.kind !== 'farm') continue;
				const r = farmAuditPlan(auditRun(input, out, n.id), n.id);
				if (!('plan' in r)) {
					expect(r.unsupported.length).toBeGreaterThan(0);
					refused++;
					continue;
				}
				expect(disagreement(input, out, n.id), where).toBeNull();
				audited++;
				ids.push(n.id);
				const x = out.series.find((s) => s.nodeId === n.id && s.key === 'dam_release');
				expect(r.plan.columns.some((c) => c.key === 'dam_release'), `${where} ${n.id}`).toBe(!!x);
				if (x && x.values.some((v) => v > 0)) released[n.damReleaseRule as 'passInflow' | 'fixed']++;
				const gr = out.series.find((s) => s.nodeId === n.id && s.key === 'river_abstraction');
				const some = (key: string) => !!out.series.find((s) => s.nodeId === n.id && s.key === key)?.values.some((v) => v > 0);
				const sup = supplyOf(n, []).supply;
				expect(r.plan.columns.some((c) => c.key === 'river_abstraction'), `${where} ${n.id}`).toBe(!!gr);
				expect(r.plan.columns.some((c) => c.key === 'on_river'), `${where} ${n.id}`).toBe(sup?.rule === 2);
				if (gr && sup && gr.values.some((v) => v > 0)) {
					pumped[sup.rule]++;
					if (x) pumpedWithRelease++;
				}
				for (const key of ['offtake_in', 'offtake_out', 'offtake_loss_return', 'offtake_used', 'offtake_to_dam']) expect(r.plan.columns.some((c) => c.key === key), `${where} ${n.id} ${key}`).toBe(out.series.some((s) => s.nodeId === n.id && s.key === key));
				if (some('offtake_used')) offtaken.used++;
				if (some('offtake_to_dam')) offtaken.toDam++;
				if (r.plan.columns.some((c) => c.key === 'offtake_passed') && evaluateAudit(r.plan).values.get('offtake_passed')!.some((v) => v > 1e-6)) offtaken.passed++;
				if (some('offtake_out')) offtaken.out++;
				if (some('offtake_loss_return')) offtaken.returned++;
				if (some('offtake_in') && some('river_abstraction')) offtaken.withPump++;
				if (some('offtake_in') && (some('groundwater_used') || some('groundwater_to_dam'))) offtaken.withBoreholes++;
				const objs = (input.model.demandObjects ?? []).filter((o) => o.nodeId === n.id && o.enabled !== false);
				for (const o of objs) for (const key of [`object_demand@${o.id}`, `object_supplied@${o.id}`]) expect(r.plan.columns.some((c) => c.key === key && isFormula(c) && !!c.model), `${where} ${n.id} ${key}`).toBe(true);
				expect(r.plan.columns.some((c) => c.key === 'crops_supplied'), `${where} ${n.id}`).toBe(objs.length > 0);
				if (objs.length) {
					objected.any++;
					const pairs = objs.map((o) => [out.series.find((s) => s.nodeId === n.id && s.key === `object_demand@${o.id}`)!.values, out.series.find((s) => s.nodeId === n.id && s.key === `object_supplied@${o.id}`)!.values] as const);
					if (pairs.some(([d, g]) => d.some((v, t) => g[t]! > 1e-6 && g[t]! < v - 1e-6))) objected.shared++;
					if (pairs.some(([d, g]) => d.some((v, t) => v > 1e-6 && g[t] === 0))) objected.cutOff++;
					if (r.plan.columns.filter((c) => /^supply_level_\d+_asks$/.test(c.key)).length > 2) objected.levels++;
					if (r.plan.columns.some((c) => /^object_\d+_schedule$/.test(c.key))) objected.scheduled++;
					if (r.plan.columns.some((c) => c.key === 'basic_needs')) objected.floored++;
					if (objs.some((o, k) => o.destination !== 'external' && o.returnPct > 0 && pairs[k]![1].some((v) => v > 0))) objected.returned++;
					// A full allocation's factor on the run is an input column of its own exactly on a farm with objects.
					const k = out.series.find((s) => s.nodeId === n.id && s.key === 'allocation_demand_factor')?.values;
					expect(r.plan.columns.some((c) => c.key === 'allocation_demand_factor' && !!c.values), `${where} ${n.id}`).toBe(!!k);
					if (k) objected.allocated++;
					if (k && pairs.some(([d]) => d.some((v, t) => v > 1e-6 && k[t] !== 1))) objected.allocatedScaled++;
				}
				const takes = out.series.filter((s) => s.nodeId === n.id && s.key.startsWith('river_take@'));
				expect(r.plan.columns.some((c) => c.key === 'river_flow_past'), `${where} ${n.id}`).toBe(takes.length > 0);
				for (const s of takes) expect(r.plan.columns.some((c) => c.key === s.key && isFormula(c) && !!c.model), `${where} ${n.id} ${s.key}`).toBe(true);
				if (takes.length) {
					const v = evaluateAudit(r.plan).values;
					rivered.any++;
					if (takes.some((s) => s.values.some((x) => (x ?? 0) > 0))) rivered.took++;
					const levels = r.plan.columns.filter((c) => /^river_level_\d+_wants$/.test(c.key)).map((c) => c.key.replace(/_wants$/, ''));
					if (levels.some((l) => v.get(`${l}_takes`)!.some((x, t) => x > 1e-6 && x < v.get(`${l}_wants`)![t]! - 1e-6))) rivered.short++;
					const pumps = r.plan.params.filter((p) => /^river_take_\d+_pump$/.test(p.id) && p.value > 0);
					if (pumps.some((p) => takes.some((s) => s.values.some((x) => x === p.value)))) rivered.pumpHeld++;
					if (takes.some((s) => s.key === 'river_take@crops')) rivered.crops++;
					if (levels.length > 1) rivered.levels++;
					if (v.get('dam_side_supplied')!.some((x) => x > 0)) rivered.damSide++;
					const free = v.get('river_free')!;
					if (n.damReleaseRule === 'passInflow' && !n.damReleaseM3Day && !r.plan.columns.some((c) => c.key === 'release_amount') && v.get('river_flow_past')!.some((x, t) => v.get('ewr_cumulative')![t]! > 0 && free[t]! < x - 1e-6)) rivered.keptEwr++;
					const held = out.series.filter((s) => s.nodeId === n.id && s.key.startsWith('river_pool@'));
					for (const s of held) expect(r.plan.columns.some((c) => c.key === s.key && isFormula(c) && !!c.model), `${where} ${n.id} ${s.key}`).toBe(true);
					if (held.length) {
						const capOf = (key: string) => r.plan.params.find((p) => p.id === r.plan.initial[key])!.value;
						const refills = r.plan.columns.filter((c) => /^river_take_\d+_refill$/.test(c.key)).map((c) => v.get(c.key)!);
						pools.any++;
						if (held.length > 1) pools.two++;
						if (r.plan.columns.some((c) => /^river_take_\d+_drawn$/.test(c.key) && v.get(c.key)!.some((x) => x > 1e-6))) pools.drawn++;
						if (held.some((s) => s.values.some((x) => x === 0))) pools.emptied++;
						if (v.get('river_pool_room')!.some((room, t) => refills.reduce((a, x) => a + x[t]!, 0) > 1e-6 && refills.reduce((a, x) => a + x[t]!, 0) < room - 1e-6)) pools.partRefill++;
						if (held.some((s) => s.values.some((x, t) => t > 0 && x === capOf(s.key) && s.values[t - 1]! < x - 1e-6))) pools.full++;
						if (out.series.some((s) => s.nodeId === n.id && s.key.startsWith('river_pump_limited@') && s.values.some((x) => x > 1e-6))) pools.pumpLimited++;
					}
				}
				const gw = out.series.some((s) => s.nodeId === n.id && s.key === 'groundwater_used');
				expect(r.plan.columns.some((c) => c.key === 'groundwater_used'), `${where} ${n.id}`).toBe(gw);
				if (some('groundwater_used') || some('groundwater_to_dam')) {
					if (!gr && !x) bored.alone++;
					if (some('river_abstraction')) bored.withPump++;
					if (some('dam_release')) bored.withRelease++;
					if (some('groundwater_to_dam')) bored.intoDam++;
					if (some('baseflow_depletion')) bored.depleted++;
					const worked = evaluateAudit(r.plan).values;
					if (r.plan.columns.some((c) => /^borehole_\d+_year$/.test(c.key) && worked.get(c.key.replace('_year', '_pumped'))!.some((v) => v > 0))) bored.capped++;
				}
			}
			return ids;
		};
		let plain = 0;
		for (let seed = 1; seed <= 60; seed++) {
			const input = randomInput(seed, { maxDays: 800 });
			const farms = audit(input, `seed ${seed}`);
			plain += farms.length;
			if (farms.length) audit(withCarriedFeatures(input, farms, seed), `seed ${seed} with the carried features`);
			const pooled = withPoolsPut(input, farms, seed);
			if (pooled) audit(pooled, `seed ${seed} with pools`);
		}
		// Enough of both for the property to mean something.
		expect(plain).toBeGreaterThan(40);
		expect(audited).toBeGreaterThan(2 * 40);
		expect(refused).toBeGreaterThan(0);
		// A release rule no longer refuses a farm: both rules are among the audited.
		expect(released.passInflow).toBeGreaterThan(0);
		expect(released.fixed).toBeGreaterThan(0);
		// Nor does a river pump: under each supply rule, and beside a release rule, a pump that took water was audited.
		const reached = `river first ${pumped[1]}, trigger ${pumped[2]}, run of river ${pumped[3]}, beside a release rule ${pumpedWithRelease}`;
		expect(pumped[1], reached).toBeGreaterThan(0);
		expect(pumped[2], reached).toBeGreaterThan(0);
		expect(pumped[3], reached).toBeGreaterThan(0);
		expect(pumpedWithRelease, reached).toBeGreaterThan(0);
		// Nor do boreholes: alone, beside a pump and beside a release rule, each with water pumped.
		const bores = Object.entries(bored).map(([k, v]) => `${k} ${v}`).join(', ');
		for (const v of Object.values(bored)) expect(v, bores).toBeGreaterThan(0);
		console.info(`audit: farms whose boreholes pumped: ${bores}`);
		// Nor do river off-takes: into a farm (used, into the dam, flowing on, beside a pump and beside boreholes), from one, and seeping back below one.
		const offs = Object.entries(offtaken).map(([k, v]) => `${k} ${v}`).join(', ');
		console.info(`audit: farms with river off-take water: ${offs}`);
		for (const v of Object.values(offtaken)) expect(v, offs).toBeGreaterThan(0);
		// Nor do demand objects: shared pro rata, a later level cut off, several levels, a schedule, a floor, a return share, a full allocation's factor.
		const objd = Object.entries(objected).map(([k, v]) => `${k} ${v}`).join(', ');
		console.info(`audit: farms with demand objects: ${objd}`);
		for (const v of Object.values(objected)) expect(v, objd).toBeGreaterThan(0);
		// Nor do river abstractions beside the dam, nor pools at them.
		const rivd = Object.entries(rivered).map(([k, v]) => `${k} ${v}`).join(', ');
		console.info(`audit: farms with river abstractions: ${rivd}`);
		for (const v of Object.values(rivered)) expect(v, rivd).toBeGreaterThan(0);
		const poold = Object.entries(pools).map(([k, v]) => `${k} ${v}`).join(', ');
		console.info(`audit: farms with pools at river abstractions: ${poold}`);
		for (const v of Object.values(pools)) expect(v, poold).toBeGreaterThan(0);
		console.info(`audit: farms audited ${audited} (${plain} plain), refused ${refused}; river pumps that took water: ${reached}`);
	});

	// The river pump (docs/model.md §2.7a): Gr as a formula, and G, P and U with it.
	const pumpedSeries = (out: ModelOutput, id: string) => out.series.find((s) => s.nodeId === id && s.key === 'river_abstraction')!.values as ArrayLike<number>;
	const planOf = (input: ModelInput, out: ModelOutput, id: string) => {
		const r = farmAuditPlan(auditRun(input, out, id), id);
		if (!('plan' in r)) throw new Error(`unsupported: ${r.unsupported.join(', ')}`);
		return r.plan;
	};

	it('reproduces a river pump under river first, limited by its capacity, with and without a release rule', () => {
		const input = handBuilt();
		const low = input.model.nodes.find((n) => n.id === 'low')!;
		Object.assign(low, { supplyRule: 'riverFirst', pumpCapacityM3Day: 300 });
		let out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		const plan = planOf(input, out, 'low');
		expect(plan.params.find((p) => p.id === 'pump')?.value).toBe(300);
		expect(plan.columns.find((c) => c.key === 'river_abstraction')?.letter).toBe('Gr');
		expect(plan.columns.some((c) => c.key === 'on_river')).toBe(false);
		const gr = Array.from(pumpedSeries(out, 'low'));
		// The pump's capacity binds on some days, the flow or the demand on others.
		expect(Math.max(...gr)).toBe(300);
		expect(gr.some((v) => v > 0 && v < 300)).toBe(true);
		// A pump with no capacity entered has no parameter: the flow alone limits it.
		low.pumpCapacityM3Day = null;
		out = runModel(input);
		expect(planOf(input, out, 'low').params.some((p) => p.id === 'pump')).toBe(false);
		expect(disagreement(input, out, 'low')).toBeNull();
		// Beside a pass-inflow release the pump leaves the release's target in the river; beside a fixed one it doesn't.
		Object.assign(low, { pumpCapacityM3Day: 300, damReleaseRule: 'passInflow', damReleaseM3Day: Array(12).fill(120) });
		out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		const kept = Array.from(pumpedSeries(out, 'low'));
		expect(kept.reduce((a, b) => a + b, 0)).toBeLessThan(gr.reduce((a, b) => a + b, 0));
		expect(kept.some((v) => v > 0)).toBe(true);
		Object.assign(low, { damReleaseRule: 'fixed', damReleaseM3Day: Array(12).fill(40), damOutletCapacityM3Day: 25 });
		out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		expect(planOf(input, out, 'low').columns.map((c) => c.key)).toEqual(expect.arrayContaining(['dam_release', 'river_abstraction']));
	});

	it('reproduces the trigger rule, its switch a working column carried from row to row', () => {
		// Trigger and stop levels and the starting storage (shares of the 60 000 m³ capacity), on the farm as built
		// (most of the river goes into its dam) and on one whose dam gets little, so the river passes it and the dam runs down.
		const little = { pctUpstreamToDam: 0, pctRunoffToDam: 0.05, divertCapacityM3Day: 0 };
		const variants: [trigger: number, stop: number, initial: number, over: object][] = [
			[0.9, 1, 0.3, {}],
			[0.5, 0.8, 0.1, {}],
			[0.3, 0.6, 0.1, {}],
			[0.05, 0.1, 0.5, little],
			[0.3, 0.6, 0.5, little],
			[0.5, 0.8, 0.9, little]
		];
		let switchedAndPumped = 0;
		const seen: string[] = [];
		for (const [trigger, stop, initial, over] of variants) {
			const input = handBuilt();
			Object.assign(input.model.nodes.find((n) => n.id === 'low')!, { supplyRule: 'trigger', pumpCapacityM3Day: 250, supplyTriggerPct: trigger, supplyStopPct: stop, damInitialPct: initial }, over);
			const out = runModel(input);
			const where = `trigger ${trigger}, stop ${stop}, from ${initial}${over === little ? ', little into the dam' : ''}`;
			expect(disagreement(input, out, 'low'), where).toBeNull();
			const plan = planOf(input, out, 'low');
			expect(plan.initial.on_river).toBe('on_river_start');
			expect(plan.params.find((p) => p.id === 'supply_trigger')?.value).toBe(trigger * 60_000);
			expect(plan.params.find((p) => p.id === 'supply_stop')?.value).toBe(stop * 60_000);
			expect(plan.params.find((p) => p.id === 'on_river_start')?.value).toBe(0);
			// The run stores no series for the switch: nothing to compare it with.
			expect(plan.columns.find((c) => c.key === 'on_river')!.model).toBeUndefined();
			const on = evaluateAudit(plan).values.get('on_river')!;
			const gr = pumpedSeries(out, 'low');
			const q = out.series.find((s) => s.nodeId === 'low' && s.key === 'dam_storage')!.values;
			// Day one is on the river when it starts below the trigger; after that the row above decides between the two levels.
			expect(on[0], where).toBe(initial < trigger ? 1 : 0);
			for (let t = 1; t < out.days; t++) {
				const want = on[t - 1] === 1 ? q[t - 1]! < stop * 60_000 : q[t - 1]! < trigger * 60_000;
				if (on[t] !== (want ? 1 : 0)) throw new Error(`${where} day ${t}: on the river ${on[t]} with ${q[t - 1]} in the dam and ${on[t - 1]} the day before`);
				// It pumps only while on the river.
				if (on[t] === 0 && gr[t] !== 0) throw new Error(`${where} day ${t}: pumped ${gr[t]} while on the dam`);
			}
			const onDays = on.reduce((a, b) => a + b, 0);
			const pumpDays = Array.from(gr).filter((v) => v > 0).length;
			seen.push(`${where}: on the river ${onDays} of ${out.days} days, pumping on ${pumpDays}`);
			if (onDays > 0 && onDays < out.days && pumpDays > 0) switchedAndPumped++;
		}
		// At least one of them switches both ways over the run and pumps while on the river.
		expect(switchedAndPumped, seen.join('; ')).toBeGreaterThan(0);
	});

	it('reproduces run of river: nothing into a dam, the pump after what a transfer in gave', () => {
		const input = handBuilt();
		Object.assign(input.model.nodes.find((n) => n.id === 'low')!, { supplyRule: 'runOfRiver', pumpCapacityM3Day: 400, damCapacityM3: 0, damAreaFullM2: null });
		const out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		const plan = planOf(input, out, 'low');
		for (const k of ['upstream_to_dam', 'runoff_to_dam', 'diverted_to_dam']) expect(plan.columns.find((c) => c.key === k)!.expr, k).toBe(0);
		const gr = Array.from(pumpedSeries(out, 'low'));
		expect(Math.max(...gr)).toBe(400);
		expect(gr.some((v) => v > 0 && v < 400)).toBe(true);
	});

	// A farm series runModel writes is one the formulas read or compare against, one whose presence
	// refuses the farm, or one listed here with why it can't change the recomputed columns. A new
	// series fails this test until someone decides which, so a feature that changes supply or
	// storage can't slip into a workbook that disagrees with the model.
	const HANDLED: Record<string, string> = {
		dam_seepage_lost: 'a formula column when part of the seepage is lost',
		offtake_in: 'an input column on a farm river off-takes deliver into',
		offtake_out: 'an input column on a farm river off-takes take from',
		offtake_loss_return: 'an input column on a farm the off-takes’ seepage rejoins the river below',
		offtake_used: 'a formula column on a farm river off-takes deliver into',
		offtake_to_dam: 'a formula column on a farm river off-takes deliver into',
		dam_release: 'a formula column on a dam with a release rule',
		groundwater_used: 'a formula column on a farm with boreholes',
		groundwater_to_dam: 'a formula column on a farm with a borehole that pumps into the dam',
		baseflow_depletion: 'a formula column on a farm with boreholes',
		depletion_deficit: 'a formula column on a farm with boreholes',
		depletion_store: 'a formula column on a farm with boreholes',
		river_abstraction: 'a formula column on a farm with a supply rule that pumps from the river',
		allocation_demand_factor: 'read into the demand factor input, and an input column of its own on a farm with demand objects',
		'object_demand@': 'a formula column on a farm with demand objects',
		'object_supplied@': 'a formula column on a farm with demand objects',
		// The basic-needs floor (engine 1.44.0) is written only on a unit with a floored demand object.
		basic_needs: 'a formula column on a farm with a demand object that has a basic-needs floor',
		// River abstractions beside the dam (engine 1.65.0; the unmet demand since 1.111.0).
		'river_take@': 'a formula column on a farm with a river abstraction',
		'river_short@': 'a formula column on a farm with a river abstraction',
		// Engine ≥ 1.66.0, only with a pump capacity.
		'river_pump_limited@': 'a formula column on a farm with a river abstraction whose pump has a capacity',
		'river_pool@': 'a formula column on a farm with a pool at a river abstraction'
	};
	// Diagnostics beside the balance, or already inside an input column (runoff I, transfer J).
	const BESIDE: Record<string, string> = {
		soil_water: 'the store behind effective rain, an input',
		landcover_reduction: 'already taken off runoff I, an input',
		// Per unit (every run with a land unit since engine 1.109.0): the unit's own rain and the runoff GR4J made of it.
		rain_unit: 'the rain behind runoff I, an input',
		runoff_natural: 'runoff I before land cover, an input',
		ewr: 'the EWR rule at this site; Z is the input',
		ewr_binding_site: 'which EWR site binds',
		ewr_charge: 'attribution of a shortfall downstream',
		ewr_charge_irrigation: 'attribution of a shortfall downstream',
		ewr_shortfall_incremental: 'attribution of a shortfall downstream',
		'transfer_rule@': "one transfer rule's part of J, an input",
		reach_loss: 'lost in the reach below the farm, after its outflow U; the next unit’s H has it off already',
		// Engine ≥ 1.82.0: the allocation comparison's input only; nothing in the simulation reads them.
		intake_take: 'accounting only: the surface take at the river intake, from columns the formulas already have',
		received_at_intake: 'accounting only: water from a dam beside the river, counted at its intake'
	};
	// Written only beside a series or model feature that already refuses the farm.
	const WITH_REFUSED: Record<string, string> = {
		passed_for_senior: 'senior_requirement',
		senior_reach_loss: 'senior_requirement'
	};
	const base = (key: string) => (key.includes('@') ? key.slice(0, key.indexOf('@') + 1) : key);

	it('classifies every farm series runModel writes over 200 random networks', () => {
		const unsupported = new Map(AUDIT_UNSUPPORTED_SERIES);
		const unclassified = new Set<string>();
		const seen = new Set<string>();
		for (let seed = 1; seed <= 200; seed++) {
			const input = randomInput(seed, { maxDays: 120 });
			const out = runModel(input);
			for (const n of input.model.nodes) {
				if (n.kind !== 'farm') continue;
				const keys = out.series.filter((x) => x.nodeId === n.id).map((x) => x.key);
				const r = farmAuditPlan(auditRun(input, out, n.id), n.id);
				for (const key of keys) {
					const k = base(key);
					seen.add(k);
					if (AUDIT_REQUIRED_SERIES.includes(k) || k in HANDLED || k in BESIDE) continue;
					if (unsupported.has(k) || k in WITH_REFUSED) {
						const why = unsupported.get(k) ?? unsupported.get(WITH_REFUSED[k]!) ?? WITH_REFUSED[k]!;
						expect('unsupported' in r && r.unsupported, `seed ${seed} ${n.id} ${key}`).toContain(why);
						continue;
					}
					unclassified.add(key);
				}
			}
		}
		expect([...unclassified]).toEqual([]);
		// The random networks reach the refusing features, so the lists above are exercised.
		for (const k of ['groundwater_used', 'offtake_in', 'senior_requirement', 'object_demand@', 'dam_seepage_lost', 'dam_release', 'river_abstraction']) expect(seen, k).toContain(k);
	});

	it('plans the same days under a skewed TZ (a demand factor from the 1st of a month)', () => {
		const input = handBuilt();
		input.settings.demandFactorFrom = '2020-03-01';
		const out = runModel(input);
		const plan = () => farmAuditPlan(auditRun(input, out, 'low'), 'low');
		const utc = plan();
		if (!('plan' in utc)) throw new Error('unsupported');
		const factor = utc.plan.columns.find((c) => c.key === 'demand_factor')!.values!;
		// Nothing before 1 March 2020 (day 152), not even December to February's 1.2; the monthly factor after it (0.8 from 1 May, day 213).
		expect(new Set(factor.slice(0, 152))).toEqual(new Set([1]));
		expect([factor[212], factor[213], factor[152 + 365 - 60]]).toEqual([1, 0.8, 1.2]);
		const tz = process.env.TZ;
		try {
			for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
				process.env.TZ = zone;
				expect(plan()).toEqual(utc);
			}
		} finally {
			process.env.TZ = tz;
		}
		expect(disagreement(input, out, 'low')).toBeNull();
	});

	it('carries an abstraction date as a demand factor of 0 before it, and refuses a dam whose capacity changes', () => {
		const input = handBuilt();
		input.model.nodes[1]!.abstractionFrom = '2020-06-01';
		const out = runModel(input);
		const r = farmAuditPlan(auditRun(input, out, 'low'), 'low');
		if (!('plan' in r)) throw new Error('unsupported');
		const factor = r.plan.columns.find((c) => c.key === 'demand_factor')!.values!;
		// 1 June 2020 is day 244 of a run from 1 October 2019.
		expect(new Set(factor.slice(0, 244))).toEqual(new Set([0]));
		expect(factor[244]).toBe(0.8);
		expect(disagreement(input, out, 'low')).toBeNull();
		input.model.nodes[2]!.damSedimentPctPerYear = 0.02;
		input.model.nodes[2]!.damSurveyDate = '2020-10-01';
		const silted = runModel(input);
		expect(farmAuditPlan(auditRun(input, silted, 'up'), 'up')).toEqual({ unsupported: ['a dam capacity that changes over the run (sediment or an in-service date)'] });
	});

	it('names what it cannot recompute instead of building a workbook that disagrees', () => {
		const input = handBuilt();
		input.model.nodes[2]!.damCurve = [
			{ levelM: 1, volumeM3: 5_000, areaM2: 4_000 },
			{ levelM: 3, volumeM3: 25_000, areaM2: 12_000 }
		];
		// A release rule beside a feature still refused: refused, naming the other feature only.
		input.model.nodes[2]!.damReleaseRule = 'fixed';
		input.model.nodes[2]!.damReleaseM3Day = Array(12).fill(50);
		input.model.nodes[1]!.handsOffEwr = true;
		const out = runModel(input);
		expect(out.series.some((s) => s.nodeId === 'up' && s.key === 'dam_release')).toBe(true);
		expect(farmAuditPlan(auditRun(input, out, 'up'), 'up')).toEqual({ unsupported: ['a dam survey curve'] });
		expect(farmAuditPlan(auditRun(input, out, 'low'), 'low')).toEqual({ unsupported: ['a hands-off flow'] });
		expect(farmAuditPlan(auditRun(input, out, 'out'), 'out')).toEqual({ unsupported: ['it is a gauge, not a farm'] });
		const legacy = auditRun(input, out, 'low');
		legacy.farm = new Map([...legacy.farm].filter(([k]) => k !== 'dam_area'));
		expect(farmAuditPlan(legacy, 'low')).toEqual({ unsupported: ['a hands-off flow', 'no dam_area column (a run saved by an older engine)'] });
		const lost = auditRun(handBuilt(), runModel(handBuilt()), 'up');
		lost.farm = new Map([...lost.farm].filter(([k]) => k !== 'dam_seepage_lost'));
		expect(farmAuditPlan(lost, 'up')).toEqual({ unsupported: ['no dam_seepage_lost column (a run saved by an older engine)'] });
	});
});

// The dam release rule (docs/model.md §2.7a item 3): the release X as a formula before irrigation, and G, P, U with it.
describe('farmAuditPlan: a dam release rule', () => {
	const seriesOf = (out: ModelOutput, id: string, key: string) => out.series.find((s) => s.nodeId === id && s.key === key)!.values;
	const planOf = (input: ModelInput, out: ModelOutput, id: string) => {
		const r = farmAuditPlan(auditRun(input, out, id), id);
		if (!('plan' in r)) throw new Error(`unsupported: ${r.unsupported.join(', ')}`);
		return r.plan;
	};
	/** The hand-built pair with a release rule on the lower farm's dam. */
	const withRule = (over: Partial<NetworkNode>): ModelInput => {
		const input = handBuilt();
		Object.assign(input.model.nodes.find((n) => n.id === 'low')!, over);
		return input;
	};
	// Water-year months (Oct–Sep): nothing in December to February, nor in September; in March and April a third of
	// the dam a day, which empties it to its dead storage within days.
	const amounts = [300, 300, 0, 0, 0, 20_000, 20_000, 400, 400, 400, 200, 0];

	it('reproduces a fixed release: cut to the storage above dead storage, 0 in the months without an amount', () => {
		const input = withRule({ damReleaseRule: 'fixed', damReleaseM3Day: amounts });
		const out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		const plan = planOf(input, out, 'low');
		const keys = plan.columns.map((c) => c.key);
		// An input for the month's amount, the release before irrigation, and no outlet parameter without an outlet.
		expect(keys.indexOf('release_amount')).toBeLessThan(keys.indexOf('crop_requirement'));
		expect(keys.indexOf('dam_release')).toBe(keys.indexOf('supplied') - 1);
		expect(plan.columns.find((c) => c.key === 'dam_release')!.letter).toBe('X');
		expect(plan.params.map((p) => p.id)).not.toContain('outlet');
		const x = seriesOf(out, 'low', 'dam_release');
		const q = seriesOf(out, 'low', 'dam_storage');
		const amount = plan.columns.find((c) => c.key === 'release_amount')!.values!;
		const day0 = toEpochDay(out.startDate);
		let full = 0;
		let cut = 0;
		let idle = 0;
		for (let t = 0; t < out.days; t++) {
			const month = monthOfEpochDay(day0 + t);
			expect(amount[t]).toBe(amounts[(month + 2) % 12]);
			if (amount[t] === 0) {
				expect(x[t]).toBe(0);
				idle++;
			} else if (x[t] === amount[t]) full++;
			else {
				// Less than the amount: the dam had no more above dead storage, so it ends the day there at most.
				expect(x[t]).toBeLessThan(amount[t]!);
				expect(q[t]).toBeLessThanOrEqual(0.05 * 60_000 + 1e-3);
				cut++;
			}
		}
		// The run takes every branch: the month's amount in full, a release cut by the storage, and idle months.
		expect(full, 'days with the amount in full').toBeGreaterThan(0);
		expect(cut, 'days the storage cut the release').toBeGreaterThan(0);
		expect(idle, 'days in a month without an amount').toBeGreaterThan(0);
	});

	it('reproduces a fixed release larger than the dam holds, down to an empty dam', () => {
		const input = withRule({ damReleaseRule: 'fixed', damReleaseM3Day: Array(12).fill(1e9), damMinPct: 0, damInitialPct: 1 });
		const out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		const x = seriesOf(out, 'low', 'dam_release');
		const q = seriesOf(out, 'low', 'dam_storage');
		// Day one releases the whole dam (it starts full, 60 000 m³); it ends every day empty, so irrigation gets
		// nothing, and each later day releases at most what came in that day.
		expect(x[0]).toBeGreaterThan(50_000);
		expect(Math.max(...q)).toBeLessThan(1e-6);
		expect(Math.max(...seriesOf(out, 'low', 'supplied'))).toBe(0);
		expect(Math.min(...x)).toBeGreaterThanOrEqual(0);
		const { largestDifference } = evaluateAudit(planOf(input, out, 'low'));
		expect(Math.max(...largestDifference)).toBeLessThan(1e-6);
	});

	it('reproduces an outlet limit on either rule, as a parameter', () => {
		for (const rule of ['fixed', 'passInflow'] as const) {
			const input = withRule({ damReleaseRule: rule, damReleaseM3Day: amounts, damOutletCapacityM3Day: 250 });
			const out = runModel(input);
			expect(disagreement(input, out, 'low'), rule).toBeNull();
			const plan = planOf(input, out, 'low');
			expect(plan.params.find((p) => p.id === 'outlet')!.value).toBe(250);
			const x = seriesOf(out, 'low', 'dam_release');
			expect(Math.max(...x), rule).toBe(250);
		}
	});

	it('reproduces pass inflow: the inflow to the dam, up to what the river below still lacks, with and without amounts', () => {
		const input = withRule({ damReleaseRule: 'passInflow', damReleaseM3Day: amounts });
		const out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		const x = seriesOf(out, 'low', 'dam_release');
		const into = ['upstream_to_dam', 'runoff_to_dam', 'diverted_to_dam'].map((k) => seriesOf(out, 'low', k));
		// It releases on some days and never more than the day's inflow to the dam.
		expect(x.some((v) => v > 0)).toBe(true);
		for (let t = 0; t < out.days; t++) expect(x[t]).toBeLessThanOrEqual(into[0]![t]! + into[1]![t]! + into[2]![t]! + 1e-9);
		// Without amounts the target is the EWR required here, Z: the formula reads the Z input, and there is no amount column.
		const noAmounts = withRule({ damReleaseRule: 'passInflow', damReleaseM3Day: null });
		const outZ = runModel(noAmounts);
		expect(disagreement(noAmounts, outZ, 'low')).toBeNull();
		expect(planOf(noAmounts, outZ, 'low').columns.map((c) => c.key)).not.toContain('release_amount');
	});

	it('writes the release in Excel as the documented MIN, and refuses a run whose release column is missing', () => {
		const input = withRule({ damReleaseRule: 'fixed', damReleaseM3Day: amounts, damOutletCapacityM3Day: 250 });
		const out = runModel(input);
		const plan = planOf(input, out, 'low');
		const text = (key: string) =>
			auditFormula(
				plan.columns.find((c) => c.key === key)!.expr!,
				(col, prev) => `${col}${prev ? '[t-1]' : ''}`,
				(id) => `$${id}`
			);
		const avail = 'dam_storage[t-1]+rain_on_dam-dam_evaporation-dam_seepage+runoff_to_dam+diverted_to_dam+upstream_to_dam+transfer';
		expect(text('dam_release')).toBe(`MAX(0,MIN(release_amount,$outlet,MAX(${avail},0)-$dead))`);
		expect(text('supplied')).toBe(`MIN(MAX(${avail}-dam_release-$dead,0),demand)`);
		expect(text('interim_storage')).toBe(`${avail}-dam_release-supplied`);
		expect(text('outflow')).toBe('spill+below_dam_not_diverted+return_flow+dam_seepage+dam_release');
		const legacy = auditRun(input, out, 'low');
		legacy.farm = new Map([...legacy.farm].filter(([k]) => k !== 'dam_release'));
		expect(farmAuditPlan(legacy, 'low')).toEqual({ unsupported: ['no dam_release column (a run saved by an older engine)'] });
		// The other way round (a release column, no rule in the model) is refused too.
		const plain = handBuilt();
		const mixed = auditRun(plain, runModel(plain), 'low');
		mixed.farm = new Map([...mixed.farm, ['dam_release', new Float64Array(out.days)]]);
		expect(farmAuditPlan(mixed, 'low')).toEqual({ unsupported: ['a dam_release column without a release rule in the run’s model'] });
	});
});

// Boreholes (docs/model.md §2.7d): a working column per borehole in the supply order, the annual cap from 1 October,
// the stream depletion store, and G, P and U with them.
describe('farmAuditPlan: boreholes', () => {
	const seriesOf = (out: ModelOutput, id: string, key: string) => Array.from(out.series.find((s) => s.nodeId === id && s.key === key)!.values as ArrayLike<number>);
	const total = (xs: ArrayLike<number>) => Array.from(xs).reduce((a, b) => a + b, 0);
	const planOf = (input: ModelInput, out: ModelOutput, id: string) => {
		const r = farmAuditPlan(auditRun(input, out, id), id);
		if (!('plan' in r)) throw new Error(`unsupported: ${r.unsupported.join(', ')}`);
		return r.plan;
	};
	const bh = (id: string, over: Partial<Borehole>): Borehole => ({ id, nodeId: 'low', name: `Borehole ${id.toUpperCase()}`, capacityM3Day: 100, annualCapM3: null, mode: 'supplemental', emergencyBelowPct: 0.5, target: 'direct', depletionFactor: 0, ...over });
	/**
	 * The hand-built pair with four boreholes on the lower farm: one of each mode, one into the dam. Its dam gets
	 * little of the river, so it runs down and every borehole has days to pump on.
	 */
	const withBoreholes = (over: Partial<NetworkNode> = {}): ModelInput => {
		const input = handBuilt();
		Object.assign(input.model.nodes.find((n) => n.id === 'low')!, { streamDepletionLagDays: 10, pctUpstreamToDam: 0, pctRunoffToDam: 0.05, divertCapacityM3Day: 0 }, over);
		input.model.boreholes = [bh('a', { mode: 'primary', annualCapM3: 8_000, depletionFactor: 0.3 }), bh('b', { target: 'dam', capacityM3Day: 300 }), bh('c', { mode: 'emergency', capacityM3Day: 200, depletionFactor: 0.4 }), bh('d', { capacityM3Day: 150, depletionFactor: 0.2 })];
		return input;
	};

	it('reproduces four boreholes in the supply order, an annual cap from 1 October and the stream depletion store', () => {
		const input = withBoreholes();
		const out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		const plan = planOf(input, out, 'low');
		const keys = plan.columns.map((c) => c.key);
		// The supply order: the primary unit, the unit into the dam, the dam, then supplemental and emergency units.
		const order = ['borehole_1_pumped', 'borehole_1_year', 'dam_demand', 'borehole_2_pumped', 'groundwater_to_dam', 'dam_supplied', 'borehole_4_pumped', 'borehole_3_pumped', 'groundwater_used', 'supplied', 'interim_storage'];
		expect(keys.filter((k) => order.includes(k))).toEqual(order);
		expect(keys).toContain('water_year_start');
		for (const k of ['borehole_1_pumped', 'borehole_1_year', 'dam_demand', 'dam_supplied', 'outflow_before_depletion', 'depletion_due']) expect(plan.columns.find((c) => c.key === k)!.model, k).toBeUndefined();
		expect(Object.fromEntries(['GW', 'GWd', 'Sd', 'Dep', 'Dd'].map((l) => [l, plan.columns.find((c) => c.letter === l)?.key]))).toEqual({ GW: 'groundwater_used', GWd: 'groundwater_to_dam', Sd: 'depletion_store', Dep: 'baseflow_depletion', Dd: 'depletion_deficit' });
		expect(plan.params.find((p) => p.id === 'borehole_1_annual')?.value).toBe(8_000);
		expect(plan.params.find((p) => p.id === 'borehole_3_trigger')?.value).toBe(0.5 * 60_000);
		expect(plan.params.find((p) => p.id === 'depletion_release')?.value).toBeCloseTo(1 - Math.exp(-1 / 10), 12);
		const { values } = evaluateAudit(plan);
		// Every unit pumps on some days; the primary one reaches its annual cap and starts again on 1 October.
		for (const k of [1, 2, 3, 4]) expect(total(values.get(`borehole_${k}_pumped`)!), `borehole ${k}`).toBeGreaterThan(0);
		const year = values.get('borehole_1_year')!;
		const starts = plan.columns.find((c) => c.key === 'water_year_start')!.values!;
		expect(starts.reduce((a, b) => a! + b!, 0)).toBe(3);
		expect(Math.max(...year)).toBeCloseTo(8_000, 6);
		for (let t = 1; t < out.days; t++) if (starts[t] === 1) expect(year[t]).toBeLessThan(year[t - 1]!);
		expect(year.filter((v, t) => v >= 8_000 - 1e-6 && values.get('borehole_1_pumped')![t] === 0).length).toBeGreaterThan(0);
		// The emergency unit pumps only while the dam started the day below its level.
		const q = seriesOf(out, 'low', 'dam_storage');
		const c = values.get('borehole_3_pumped')!;
		for (let t = 1; t < out.days; t++) if (c[t]! > 0) expect(q[t - 1]).toBeLessThan(0.5 * 60_000);
		// The run's own columns: pumped to the crop and into the dam, and the river paying for it over the lag.
		expect(total(seriesOf(out, 'low', 'groundwater_used'))).toBeGreaterThan(0);
		expect(total(seriesOf(out, 'low', 'groundwater_to_dam'))).toBeGreaterThan(0);
		expect(total(seriesOf(out, 'low', 'baseflow_depletion'))).toBeGreaterThan(0);
		expect(Math.max(...seriesOf(out, 'low', 'depletion_store'))).toBeGreaterThan(0);
		const { largestDifference } = evaluateAudit(plan);
		expect(Math.max(...largestDifference)).toBeLessThan(1e-6);
	});

	it('reproduces boreholes beside a river pump under each supply rule, and beside a release rule', () => {
		const cases: [string, Partial<NetworkNode>][] = [
			['river first', { supplyRule: 'riverFirst', pumpCapacityM3Day: 120 }],
			['trigger', { supplyRule: 'trigger', pumpCapacityM3Day: 120, supplyTriggerPct: 0.5, supplyStopPct: 0.8, damInitialPct: 0.1, pctUpstreamToDam: 0, pctRunoffToDam: 0.05, divertCapacityM3Day: 0 }],
			['run of river', { supplyRule: 'runOfRiver', pumpCapacityM3Day: 120, damCapacityM3: 0, damAreaFullM2: null }],
			['a fixed release', { damReleaseRule: 'fixed', damReleaseM3Day: Array(12).fill(60), pctRunoffToDam: 0.5 }],
			['river first beside a fixed release', { supplyRule: 'riverFirst', pumpCapacityM3Day: 120, damReleaseRule: 'fixed', damReleaseM3Day: Array(12).fill(60), pctRunoffToDam: 0.5 }],
			['river first beside pass inflow', { supplyRule: 'riverFirst', pumpCapacityM3Day: 120, damReleaseRule: 'passInflow', damReleaseM3Day: Array(12).fill(80) }]
		];
		for (const [name, over] of cases) {
			const input = withBoreholes(over);
			const out = runModel(input);
			expect(disagreement(input, out, 'low'), name).toBeNull();
			expect(total(seriesOf(out, 'low', 'groundwater_used')), name).toBeGreaterThan(0);
			if (over.supplyRule) expect(total(seriesOf(out, 'low', 'river_abstraction')), name).toBeGreaterThan(0);
			if (over.damReleaseRule === 'fixed') expect(total(seriesOf(out, 'low', 'dam_release')), name).toBeGreaterThan(0);
			// Without a dam nothing pumps into one, and an emergency unit runs as supplemental.
			expect(planOf(input, out, 'low').columns.some((c) => c.key === 'groundwater_to_dam'), name).toBe(over.damCapacityM3 !== 0);
		}
	});

	it('reproduces the unit’s combined boreholes under each rule, the river paying at once without a lag', () => {
		for (const rule of ['supplemental', 'primary', 'drought'] as const) {
			const input = handBuilt();
			Object.assign(input.model.nodes.find((n) => n.id === 'up')!, { boreholeCapacityM3Day: 250, boreholeRule: rule, boreholeTriggerPct: 0.6, streamDepletionFrac: 1, streamDepletionLagDays: 0, pctRunoffToDam: 0.02, damInitialPct: 0.2 });
			const out = runModel(input);
			expect(disagreement(input, out, 'up'), rule).toBeNull();
			expect(disagreement(input, out, 'low'), rule).toBeNull();
			const plan = planOf(input, out, 'up');
			expect(plan.params.find((p) => p.id === 'depletion_release')?.value).toBe(1);
			expect(plan.columns.map((c) => c.key)).not.toContain('water_year_start');
			expect(total(seriesOf(out, 'up', 'groundwater_used')), rule).toBeGreaterThan(0);
			expect(total(seriesOf(out, 'up', 'baseflow_depletion')), rule).toBeGreaterThan(0);
		}
	});

	it('writes a borehole in Excel as the documented MIN, and refuses a run whose groundwater columns are missing', () => {
		const input = withBoreholes();
		const out = runModel(input);
		const plan = planOf(input, out, 'low');
		const text = (key: string) =>
			auditFormula(
				plan.columns.find((c) => c.key === key)!.expr!,
				(col, prev) => `${col}${prev ? '[t-1]' : ''}`,
				(id) => `$${id}`
			);
		const avail = 'dam_storage[t-1]+rain_on_dam-dam_evaporation-dam_seepage+runoff_to_dam+diverted_to_dam+upstream_to_dam+transfer';
		expect(text('borehole_1_pumped')).toBe('MAX(0,MIN(MAX(0,MIN($borehole_1_capacity,$borehole_1_annual-IF(0<water_year_start,0,borehole_1_year[t-1]))),demand))');
		expect(text('borehole_1_year')).toBe('IF(0<water_year_start,0,borehole_1_year[t-1])+borehole_1_pumped');
		expect(text('dam_demand')).toBe('demand-borehole_1_pumped');
		expect(text('borehole_2_pumped')).toBe(`MAX(0,MIN($borehole_2_capacity,dam_demand-(${avail}-$dead),$capacity-(${avail})))`);
		expect(text('dam_supplied')).toBe(`MIN(MAX(${avail}+groundwater_to_dam-$dead,0),demand-borehole_1_pumped)`);
		expect(text('borehole_4_pumped')).toBe('MAX(0,MIN($borehole_4_capacity,demand-dam_supplied-borehole_1_pumped))');
		expect(text('borehole_3_pumped')).toBe('IF(dam_storage[t-1]<$borehole_3_trigger,MAX(0,MIN($borehole_3_capacity,demand-dam_supplied-(borehole_1_pumped+borehole_4_pumped))),0)');
		expect(text('groundwater_used')).toBe('borehole_1_pumped+borehole_4_pumped+borehole_3_pumped');
		expect(text('supplied')).toBe('MIN(dam_supplied+groundwater_used,demand)');
		expect(text('depletion_due')).toBe('$depletion_release*(depletion_store[t-1]+($borehole_1_depletion*borehole_1_pumped+$borehole_4_depletion*borehole_4_pumped+$borehole_3_depletion*borehole_3_pumped))');
		expect(text('baseflow_depletion')).toBe('MIN(depletion_deficit[t-1]+depletion_due,MAX(outflow_before_depletion,0))');
		expect(text('outflow')).toBe('outflow_before_depletion-baseflow_depletion');
		expect(plan.initial).toEqual({ dam_storage: 'initial', depletion_store: 'depletion_store_start', depletion_deficit: 'depletion_deficit_start', borehole_1_year: 'borehole_1_year_start' });
		for (const k of ['groundwater_used', 'groundwater_to_dam', 'depletion_store']) {
			const legacy = auditRun(input, out, 'low');
			legacy.farm = new Map([...legacy.farm].filter(([key]) => key !== k));
			expect(farmAuditPlan(legacy, 'low'), k).toEqual({ unsupported: [`no ${k} column (a run saved by an older engine)`] });
		}
		// The other way round (a groundwater column, no borehole in the model) is refused too.
		const plain = handBuilt();
		const mixed = auditRun(plain, runModel(plain), 'low');
		mixed.farm = new Map([...mixed.farm, ['groundwater_used', new Float64Array(out.days)]]);
		expect(farmAuditPlan(mixed, 'low')).toEqual({ unsupported: ['a groundwater_used column without a borehole that pumps in the run’s model'] });
		// A feature still refused beside boreholes names that feature only.
		const hands = withBoreholes({ handsOffEwr: true });
		expect(farmAuditPlan(auditRun(hands, runModel(hands), 'low'), 'low')).toEqual({ unsupported: ['a hands-off flow'] });
	});
});

// River off-takes (docs/model.md §2.6a): what arrives, what is taken and what seeps back are inputs; the formulas
// carry what the unit does with them, and G, P, U and V with it.
describe('farmAuditPlan: river off-takes', () => {
	const offtake = (over: Partial<Transfer> = {}): Transfer =>
		({ id: 'o1', fromNodeId: 'up', toNodeId: 'low', months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], maxRateM3s: 0.02, dailyCapM3: null, minStoragePct: 0, enabled: true, priority: 0, source: 'river', handsOffM3Day: null, handsOffEwr: false, lossPct: 0.2, lossReturnPct: 0.5, sizing: 'capacity', topUpDam: true, ...over }) as Transfer;
	/** The hand-built pair with river off-takes from the upper farm's outflow into the lower farm. */
	const withOfftakes = (rules: Transfer[], over: (low: NetworkNode, input: ModelInput) => void = () => {}) => {
		const input = handBuilt();
		input.model.transfers = rules;
		over(input.model.nodes[1]!, input);
		return input;
	};
	const planOf = (input: ModelInput, out: ModelOutput, id: string) => {
		const r = farmAuditPlan(auditRun(input, out, id), id);
		if (!('plan' in r)) throw new Error(`unsupported: ${r.unsupported.join(', ')}`);
		return r.plan;
	};
	const of = (out: ModelOutput, id: string, key: string) => out.series.find((s) => s.nodeId === id && s.key === key)!.values as ArrayLike<number>;
	const some = (xs: ArrayLike<number>, f: (v: number, t: number) => boolean) => Array.from(xs).some(f);

	it('reproduces off-takes that top up the dam: used first, the rest into the dam, the source’s outflow less what they took plus the seepage back', () => {
		const input = withOfftakes([offtake()]);
		const out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		expect(disagreement(input, out, 'up')).toBeNull();
		const xin = of(out, 'low', 'offtake_in');
		const used = of(out, 'low', 'offtake_used');
		const toDam = of(out, 'low', 'offtake_to_dam');
		// Both branches: days the demand took all of it, days it left some for the dam, days with no demand.
		expect(some(used, (v, t) => v > 0 && v === xin[t])).toBe(true);
		expect(some(used, (v, t) => v > 0 && toDam[t]! > 0)).toBe(true);
		expect(some(toDam, (v, t) => v > 0 && used[t] === 0)).toBe(true);
		expect(some(of(out, 'up', 'offtake_out'), (v) => v > 0)).toBe(true);
		expect(some(of(out, 'up', 'offtake_loss_return'), (v) => v > 0)).toBe(true);
		const low = planOf(input, out, 'low');
		const up = planOf(input, out, 'up');
		// The volumes settled between the units are inputs; what the unit does with them is formulas.
		expect(low.columns.filter((c) => c.values).map((c) => c.key)).toContain('offtake_in');
		expect(up.columns.filter((c) => c.values).map((c) => c.key)).toEqual(expect.arrayContaining(['offtake_out', 'offtake_loss_return']));
		expect(low.columns.filter(isFormula).map((c) => c.key)).toEqual(expect.arrayContaining(['offtake_used', 'offtake_to_dam', 'offtake_passed', 'demand_left']));
		// Nothing flows on when every rule tops up the dam.
		expect(Math.max(...evaluateAudit(low).values.get('offtake_passed')!)).toBeLessThan(1e-6);
	});

	it('reproduces off-takes that don’t top up the dam: what the demand leaves flows on', () => {
		const input = withOfftakes([offtake({ topUpDam: false }), offtake({ id: 'o2', topUpDam: false, maxRateM3s: 0.005, lossPct: 0, lossReturnPct: 0 })]);
		const out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		expect(disagreement(input, out, 'up')).toBeNull();
		expect(some(of(out, 'low', 'offtake_to_dam'), (v) => v !== 0)).toBe(false);
		const worked = evaluateAudit(planOf(input, out, 'low')).values;
		expect(worked.get('offtake_passed')!.some((v) => v > 1)).toBe(true);
		expect(worked.get('demand_left')!.some((v, t) => v > 0 && of(out, 'low', 'offtake_used')[t]! > 0)).toBe(true);
	});

	it('reproduces off-take water beside a river pump under each supply rule, a release rule and boreholes', () => {
		const pump = { pumpCapacityM3Day: 300 };
		const cases: [string, Partial<NetworkNode>][] = [
			['river first', { supplyRule: 'riverFirst', ...pump }],
			['trigger', { supplyRule: 'trigger', supplyTriggerPct: 0.6, supplyStopPct: 0.9, ...pump }],
			['fixed release', { damReleaseRule: 'fixed', damReleaseM3Day: Array(12).fill(40) }],
			['pass inflow', { damReleaseRule: 'passInflow', damReleaseM3Day: null, supplyRule: 'riverFirst', ...pump }],
			['boreholes', { boreholeCapacityM3Day: 60, boreholeRule: 'supplemental', streamDepletionFrac: 0.25, streamDepletionLagDays: 5 }],
			['run of river', { supplyRule: 'runOfRiver', damCapacityM3: 0, pctUpstreamToDam: 0, pctRunoffToDam: 0, divertCapacityM3Day: 0, ...pump }]
		];
		for (const [what, over] of cases) {
			for (const topUpDam of [true, false]) {
				const input = withOfftakes([offtake({ topUpDam, maxRateM3s: 0.004 })], (low, inp) => {
					Object.assign(low, over);
					if (what === 'boreholes') (inp.model.boreholes ??= []).push({ id: 'b1', nodeId: 'low', name: 'Borehole 1', capacityM3Day: 80, annualCapM3: 9_000, mode: 'primary', emergencyBelowPct: 0.6, target: 'dam', depletionFactor: 0.2 } as Borehole);
				});
				const out = runModel(input);
				expect(disagreement(input, out, 'low'), `${what}, top up ${topUpDam}`).toBeNull();
				expect(disagreement(input, out, 'up'), `${what}, top up ${topUpDam}`).toBeNull();
				expect(some(of(out, 'low', 'offtake_used'), (v) => v > 0), what).toBe(true);
			}
		}
	});

	it('writes the off-take columns in Excel as documented, and refuses mixed top-up rules and a run whose working columns are missing', () => {
		const input = withOfftakes([offtake()]);
		const out = runModel(input);
		const text = (plan: ReturnType<typeof planOf>, key: string) => auditFormula(plan.columns.find((c) => c.key === key)!.expr!, (col, before) => `${col}${before ? '[t-1]' : ''}`, (id) => `$${id}`);
		const low = planOf(input, out, 'low');
		expect(text(low, 'offtake_used')).toBe('MIN(offtake_in,demand)');
		expect(text(low, 'offtake_to_dam')).toBe('offtake_in-offtake_used');
		expect(text(low, 'demand_left')).toBe('demand-offtake_used');
		expect(text(low, 'supplied')).toBe('offtake_used+MIN(MAX(dam_storage[t-1]+rain_on_dam-dam_evaporation-dam_seepage+runoff_to_dam+diverted_to_dam+upstream_to_dam+transfer+offtake_to_dam-$dead,0),demand_left)');
		expect(text(planOf(input, out, 'up'), 'outflow')).toBe('MAX(0,spill+below_dam_not_diverted+return_flow+dam_seepage*$seepage_return-offtake_out)+offtake_loss_return');
		// One rule that tops up the dam and one that doesn't: the share into the dam needs each rule's volume.
		const mixed = withOfftakes([offtake(), offtake({ id: 'o2', topUpDam: false })]);
		expect(farmAuditPlan(auditRun(mixed, runModel(mixed), 'low'), 'low')).toEqual({ unsupported: [AUDIT_MIXED_TOP_UP] });
		// Nor does a rule the run skips (planOfftakes): one from a gauge, and one whose destination drains into its
		// source. Their top-up flag says nothing of the water that arrived, all of it from a rule that doesn't top up.
		const skipped = withOfftakes([offtake({ topUpDam: false }), offtake({ id: 'o2', fromNodeId: 'out' }), offtake({ id: 'o3', fromNodeId: 'bottom' })], (low, inp) => {
			inp.model.nodes.push(node({ id: 'bottom', name: 'Bottom farm', kind: 'farm', downstreamNodeId: 'out' }));
			low.downstreamNodeId = 'bottom';
		});
		const skippedOut = runModel(skipped);
		expect(skippedOut.summary.warnings.filter((w) => /river off-take .*skipped/.test(w))).toHaveLength(2);
		expect(disagreement(skipped, skippedOut, 'low')).toBeNull();
		expect(some(of(skippedOut, 'low', 'offtake_in'), (v) => v > 0)).toBe(true);
		expect(some(of(skippedOut, 'low', 'offtake_to_dam'), (v) => v !== 0)).toBe(false);
		// The other way round: the skipped rules don't top up, the one that ran does, so what the demand leaves goes into the dam.
		const skippedPass = withOfftakes([offtake(), offtake({ id: 'o2', fromNodeId: 'out', topUpDam: false }), offtake({ id: 'o3', fromNodeId: 'bottom', topUpDam: false })], (low, inp) => {
			inp.model.nodes.push(node({ id: 'bottom', name: 'Bottom farm', kind: 'farm', downstreamNodeId: 'out' }));
			low.downstreamNodeId = 'bottom';
		});
		const skippedPassOut = runModel(skippedPass);
		expect(disagreement(skippedPass, skippedPassOut, 'low')).toBeNull();
		expect(some(of(skippedPassOut, 'low', 'offtake_to_dam'), (v) => v > 0)).toBe(true);
		// A disabled rule doesn't count.
		const off = withOfftakes([offtake(), offtake({ id: 'o2', topUpDam: false, enabled: false })]);
		const offOut = runModel(off);
		expect(disagreement(off, offOut, 'low')).toBeNull();
		const legacy = auditRun(input, out, 'low');
		legacy.farm = new Map([...legacy.farm].filter(([k]) => k !== 'offtake_used'));
		expect(farmAuditPlan(legacy, 'low')).toEqual({ unsupported: ['no offtake_used column (a run saved by an older engine)'] });
	});
});

// Demand objects (docs/model.md §2.7f): each object's demand, D with them, G shared by supply level, T by each part's return share.
describe('farmAuditPlan: demand objects', () => {
	const object = (over: Partial<DemandObject> & Pick<DemandObject, 'id' | 'name'>): DemandObject =>
		({ nodeId: 'low', category: 'industrial', sizing: 'monthly', monthlyM3Day: Array(12).fill(300), count: null, litresPerUnitDay: null, lossPct: 0, monthlyFactor: null, returnPct: 0, priority: 'shared', destination: 'internal', enabled: true, ...over }) as DemandObject;
	/**
	 * The hand-built pair with five objects on the lower farm, four supply levels: a town first (per person, its
	 * basic-needs floor above its demand in the months the unit's demand factor is 0.8, 60 % returning), a works
	 * after it (rank 2, off at weekends), a feedlot and a second kraal sharing with the crops, and a plant piped out
	 * of the catchment last (its return share ignored). The dam is small and takes little of the river, so it runs short.
	 */
	const withObjects = (over: (low: NetworkNode, input: ModelInput) => void = () => {}) => {
		const input = handBuilt();
		Object.assign(input.model.nodes[1]!, { damCapacityM3: 20_000, pctUpstreamToDam: 0.05, pctRunoffToDam: 0.1, divertCapacityM3Day: 150 });
		input.model.demandObjects = [
			object({ id: 'a-town', name: 'Town', category: 'municipal', sizing: 'perUnit', monthlyM3Day: null, count: 4000, litresPerUnitDay: 30, lossPct: 0.1, monthlyFactor: [1, 1, 1.3, 1.3, 1, 1, 1, 1, 1, 1, 1, 1], returnPct: 0.6, priority: 'first', rank: 1 }),
			object({ id: 'b-works', name: 'Works', priority: 'first', rank: 2, monthlyM3Day: Array(12).fill(250), returnPct: 0.2, schedule: [{ label: 'Weekends', span: 'always', from: null, to: null, easterFrom: null, easterTo: null, weekdays: [6, 7], factor: 0 }] }),
			object({ id: 'c-feedlot', name: 'Feedlot', category: 'livestock', monthlyM3Day: [200, 200, 260, 260, 260, 200, 150, 150, 150, 150, 200, 200], returnPct: 0.1 }),
			object({ id: 'd-kraal', name: 'Kraal', category: 'livestock', monthlyM3Day: Array(12).fill(90) }),
			object({ id: 'e-plant', name: 'Plant', priority: 'last', destination: 'external', returnPct: 0.5, monthlyM3Day: Array(12).fill(400) }),
			object({ id: 'f-off', name: 'Not modelled', enabled: false })
		];
		over(input.model.nodes[1]!, input);
		return input;
	};
	const planOf = (input: ModelInput, out: ModelOutput, id: string) => {
		const r = farmAuditPlan(auditRun(input, out, id), id);
		if (!('plan' in r)) throw new Error(`unsupported: ${r.unsupported.join(', ')}`);
		return r.plan;
	};
	const of = (out: ModelOutput, id: string, key: string) => out.series.find((s) => s.nodeId === id && s.key === key)!.values as ArrayLike<number>;
	const some = (xs: ArrayLike<number>, f: (v: number, t: number) => boolean) => Array.from(xs).some(f);

	it('reproduces each object’s demand, the supply shared by level and each part’s own return share', () => {
		const input = withObjects();
		const out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		expect(disagreement(input, out, 'up')).toBeNull();
		const plan = planOf(input, out, 'low');
		// Compared with the model: each enabled object's demand and supply, and the unit's basic-needs floor.
		for (const id of ['a-town', 'b-works', 'c-feedlot', 'd-kraal', 'e-plant']) for (const what of ['demand', 'supplied']) expect(plan.columns.some((c) => c.key === `object_${what}@${id}` && isFormula(c) && !!c.model), `${what} ${id}`).toBe(true);
		expect(plan.columns.some((c) => c.key.endsWith('@f-off'))).toBe(false);
		expect(plan.columns.some((c) => c.key === 'basic_needs' && !!c.model)).toBe(true);
		// The cases the formulas must take: the floor holding the town's demand above its factor's cut, the schedule
		// switching the works off, a level shared pro rata (both kraals short by the same share on a day), a later
		// level cut off while an earlier one is supplied, and a day everything is met.
		const d = (id: string) => of(out, 'low', `object_demand@${id}`);
		const g = (id: string) => of(out, 'low', `object_supplied@${id}`);
		const floor = plan.params.find((p) => p.id === 'object_1_floor')!.value;
		expect(floor).toBeCloseTo((4000 * 25) / 1000 / 0.9, 9);
		expect(some(d('a-town'), (v) => v === floor)).toBe(true);
		expect(some(d('a-town'), (v) => v > floor)).toBe(true);
		expect(some(d('b-works'), (v) => v === 0)).toBe(true);
		expect(some(d('b-works'), (v) => v === 250)).toBe(true);
		expect(some(g('c-feedlot'), (v, t) => v > 1e-6 && v < d('c-feedlot')[t]! - 1e-6 && Math.abs(v / d('c-feedlot')[t]! - g('d-kraal')[t]! / d('d-kraal')[t]!) < 1e-12)).toBe(true);
		expect(some(g('e-plant'), (v, t) => v === 0 && g('a-town')[t]! > 0)).toBe(true);
		expect(some(g('e-plant'), (v, t) => v === d('e-plant')[t] && v > 0)).toBe(true);
		// The crops' part is a working column: G less what the objects got.
		const crops = evaluateAudit(plan).values.get('crops_supplied')!;
		const G = of(out, 'low', 'supplied');
		for (let t = 0; t < out.days; t++) {
			const objects = ['a-town', 'b-works', 'c-feedlot', 'd-kraal', 'e-plant'].reduce((a, id) => a + g(id)[t]!, 0);
			expect(Math.abs(crops[t]! + objects - G[t]!)).toBeLessThan(tol(G[t]!));
		}
		// The external plant returns nothing, whatever its return share says.
		expect(plan.params.find((p) => p.id === 'object_5_return')!.value).toBe(0);
		expect(plan.params.find((p) => p.id === 'object_1_return')!.value).toBe(0.6);
	});

	it('reproduces objects beside a river pump, a release rule, boreholes and off-take water, under a category’s own factor and before an abstraction date', () => {
		const offtake = { id: 'o1', fromNodeId: 'up', toNodeId: 'low', months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], maxRateM3s: 0.002, dailyCapM3: null, minStoragePct: 0, enabled: true, priority: 0, source: 'river', handsOffM3Day: null, handsOffEwr: false, lossPct: 0.2, lossReturnPct: 0.5, sizing: 'capacity', topUpDam: true } as Transfer;
		const cases: [string, (low: NetworkNode, input: ModelInput) => void][] = [
			['river first', (low) => Object.assign(low, { supplyRule: 'riverFirst', pumpCapacityM3Day: 300 })],
			['trigger beside a fixed release', (low) => Object.assign(low, { supplyRule: 'trigger', supplyTriggerPct: 0.5, supplyStopPct: 0.8, damReleaseRule: 'fixed', damReleaseM3Day: Array(12).fill(20) })],
			['run of river', (low) => Object.assign(low, { supplyRule: 'runOfRiver', damCapacityM3: 0, pumpCapacityM3Day: 800 })],
			['boreholes', (low) => Object.assign(low, { boreholeCapacityM3Day: 200, boreholeRule: 'supplemental', streamDepletionFrac: 0.25, streamDepletionLagDays: 10 })],
			['off-take water', (_low, input) => void (input.model.transfers = [offtake])],
			['a category’s own factor', (low) => Object.assign(low, { partDemandFactor: { municipal: [0.5, 0.5, 0.5, 1, 1, 1, 1, 1, 1, 0.9, 0.9, 0.9], livestock: Array(12).fill(1.5) } })],
			['an abstraction date', (low) => Object.assign(low, { abstractionFrom: '2020-06-15' })],
			['a demand factor from a date', (_low, input) => void (input.settings.demandFactorFrom = '2020-03-01')]
		];
		for (const [name, over] of cases) {
			const input = withObjects(over);
			const out = runModel(input);
			expect(disagreement(input, out, 'low'), name).toBeNull();
			expect(some(of(out, 'low', 'object_supplied@c-feedlot'), (v) => v > 0), name).toBe(true);
		}
		// Before the abstraction date an object asks nothing; after it, its month's amount.
		const dated = withObjects((low) => Object.assign(low, { abstractionFrom: '2020-06-15' }));
		const datedOut = runModel(dated);
		const amount = planOf(dated, datedOut, 'low').columns.find((c) => c.key === 'object_4_amount')!.values!;
		expect(amount[0]).toBe(0);
		expect(amount[datedOut.days - 1]).toBe(90);
	});

	it('writes the object columns in Excel as documented', () => {
		const input = withObjects();
		const out = runModel(input);
		const plan = planOf(input, out, 'low');
		const text = (key: string) => auditFormula(plan.columns.find((c) => c.key === key)!.expr!, (col, before) => `${col}${before ? '[t-1]' : ''}`, (id) => `$${id}`);
		// A floored object: never below MIN(floor, its demand without the factor) while the factor is below 1.
		expect(text('object_demand@a-town')).toBe('IF(object_1_factor<1,MAX(object_1_amount*object_1_factor,MIN($object_1_floor,object_1_amount)),object_1_amount*object_1_factor)');
		expect(text('object_demand@b-works')).toBe('object_2_amount*object_2_factor*object_2_schedule');
		expect(text('object_demand@d-kraal')).toBe('object_4_amount*object_4_factor');
		expect(text('basic_needs')).toBe('MIN($object_1_floor,object_demand@a-town)');
		expect(text('crop_demand')).toBe('crop_requirement/$efficiency');
		expect(text('demand')).toBe('crop_demand+(object_demand@a-town+object_demand@b-works+object_demand@c-feedlot+object_demand@d-kraal+object_demand@e-plant)');
		// Four levels: the town, the works, the crops with the feedlot and the kraal, the plant.
		expect(plan.columns.filter((c) => /^supply_level_\d+_asks$/.test(c.key)).map((c) => c.key)).toEqual(['supply_level_1_asks', 'supply_level_2_asks', 'supply_level_3_asks', 'supply_level_4_asks']);
		expect(text('supply_level_1_asks')).toBe('object_demand@a-town');
		expect(text('supply_level_3_asks')).toBe('crop_demand+object_demand@c-feedlot+object_demand@d-kraal');
		expect(text('supply_level_1_left')).toBe('MAX(supplied,0)');
		expect(text('supply_level_3_left')).toBe('IF(supply_level_2_left<supply_level_2_asks,0,supply_level_2_left-supply_level_2_asks)');
		expect(text('object_supplied@c-feedlot')).toBe('IF(supplied<demand,IF(supply_level_3_left<supply_level_3_asks,object_demand@c-feedlot*(supply_level_3_left/supply_level_3_asks),object_demand@c-feedlot),object_demand@c-feedlot)');
		expect(text('crops_supplied')).toBe('IF(supplied<demand,IF(supply_level_3_left<supply_level_3_asks,crop_demand*(supply_level_3_left/supply_level_3_asks),crop_demand),crop_demand)');
		expect(text('return_flow')).toBe('$return*crops_supplied+$object_1_return*object_supplied@a-town+$object_2_return*object_supplied@b-works+$object_3_return*object_supplied@c-feedlot+$object_4_return*object_supplied@d-kraal+$object_5_return*object_supplied@e-plant');
		// A farm without objects keeps the plain columns.
		const up = planOf(input, out, 'up');
		expect(up.columns.some((c) => c.key === 'crop_demand' || c.key === 'crops_supplied')).toBe(false);
		expect(auditFormula(up.columns.find((c) => c.key === 'return_flow')!.expr!, (col) => col, (id) => `$${id}`)).toBe('$return*supplied');
	});

	// A full-allocation run (docs/model.md §2.12a, engine ≥ 1.70.0): the lower farm registered at `volume` m³ a year.
	const atFullAllocation = (volume: number, over: (low: NetworkNode, input: ModelInput) => void = () => {}) =>
		withObjects((low, input) => {
			input.model.allocations = [{ id: 'al', nodeId: 'low', waterSource: 'surface', volumeM3PerYear: volume }] as ModelInput['model']['allocations'];
			input.settings = { ...input.settings, allocationMode: 'fullAllocation' };
			over(low, input);
		});

	it('reproduces the objects of a full-allocation run: the allocation’s factor first, then the demand factor, the floor on the scaled demand', () => {
		// Seen across three registered volumes (the factor about 0.28, 0.93 and 4.5): the town held at its floor, held at its
		// scaled demand where that is below the floor, and cut by its demand factor where the cut stays above the floor.
		const seen = { atFloor: 0, atScaled: 0, cut: 0 };
		for (const volume of [150_000, 500_000, 2_400_000]) {
			const input = atFullAllocation(volume);
			const out = runModel(input);
			expect(input.model.nodes[1]!.demandFactor, 'the lower farm has a demand factor').toBeTruthy();
			expect(disagreement(input, out, 'low'), `${volume}`).toBeNull();
			const plan = planOf(input, out, 'low');
			const col = (key: string) => plan.columns.find((c) => c.key === key)!;
			// The factor is the run's own series, an input column, and the crops' demand factor input still carries it.
			const k = of(out, 'low', 'allocation_demand_factor');
			expect(col('allocation_demand_factor').values).toEqual(Array.from(k));
			expect(some(k, (v) => v !== 1 && v > 0), `${volume}`).toBe(true);
			const amount = col('object_1_amount').values!;
			const factor = col('object_1_factor').values!;
			const floor = plan.params.find((p) => p.id === 'object_1_floor')!.value;
			const d = of(out, 'low', 'object_demand@a-town');
			for (let t = 0; t < out.days; t++) {
				const raw = amount[t]! * k[t]!;
				if (!(factor[t]! < 1)) continue;
				if (raw * factor[t]! < floor && floor < raw && d[t] === floor) seen.atFloor++;
				if (raw < floor && floor < amount[t]! && d[t] === raw) seen.atScaled++;
				if (raw * factor[t]! > floor && d[t] === raw * factor[t]!) seen.cut++;
			}
		}
		for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(0);
	});

	it('reproduces them on a unit without a demand factor, beside a category’s own factor, an abstraction date and a river pump', () => {
		const cases: [string, (low: NetworkNode, input: ModelInput) => void][] = [
			['no demand factor', (low) => Object.assign(low, { demandFactor: null })],
			['a category’s own factor', (low) => Object.assign(low, { demandFactor: null, partDemandFactor: { municipal: [0.5, 0.5, 0.5, 1, 1, 1, 1, 1, 1, 0.9, 0.9, 0.9], livestock: Array(12).fill(1.5) } })],
			['an abstraction date', (low) => Object.assign(low, { abstractionFrom: '2020-06-15' })],
			['a demand factor from a date', (_low, input) => void (input.settings.demandFactorFrom = '2020-03-01')],
			['river first', (low) => Object.assign(low, { supplyRule: 'riverFirst', pumpCapacityM3Day: 300 })]
		];
		for (const [name, over] of cases) {
			const input = atFullAllocation(300_000, over);
			const out = runModel(input);
			expect(some(of(out, 'low', 'allocation_demand_factor'), (v) => v !== 1), name).toBe(true);
			expect(disagreement(input, out, 'low'), name).toBeNull();
			expect(some(of(out, 'low', 'object_supplied@c-feedlot'), (v) => v > 0), name).toBe(true);
		}
	});

	it('writes the full allocation’s factor into the object demand in Excel as documented, and only on a full-allocation run', () => {
		const input = atFullAllocation(300_000);
		const out = runModel(input);
		const plan = planOf(input, out, 'low');
		const text = (key: string) => auditFormula(plan.columns.find((c) => c.key === key)!.expr!, (col, before) => `${col}${before ? '[t-1]' : ''}`, (id) => `$${id}`);
		expect(text('object_demand@a-town')).toBe(
			'IF(object_1_factor<1,MAX(object_1_amount*allocation_demand_factor*object_1_factor,MIN($object_1_floor,object_1_amount*allocation_demand_factor)),object_1_amount*allocation_demand_factor*object_1_factor)'
		);
		expect(text('object_demand@b-works')).toBe('object_2_amount*object_2_schedule*allocation_demand_factor*object_2_factor');
		expect(text('object_demand@d-kraal')).toBe('object_4_amount*allocation_demand_factor*object_4_factor');
		// The object's own factor column is without the allocation's; the crops' demand factor input is with it.
		const k = of(out, 'low', 'allocation_demand_factor');
		const day = Array.from(k).findIndex((v) => v !== 1 && v > 0);
		expect(day).toBeGreaterThanOrEqual(0);
		const own = planOf(withObjects(), runModel(withObjects()), 'low').columns.find((c) => c.key === 'object_4_factor')!.values!;
		expect(plan.columns.find((c) => c.key === 'object_4_factor')!.values).toEqual(own);
		// The upper farm has no objects: no allocation column, whatever the run's mode; nor has a run without the mode.
		expect(planOf(input, out, 'up').columns.some((c) => c.key === 'allocation_demand_factor')).toBe(false);
		const plain = withObjects();
		expect(planOf(plain, runModel(plain), 'low').columns.some((c) => c.key === 'allocation_demand_factor')).toBe(false);
	});

	it('refuses by name what the object formulas cannot express: a full allocation’s factor in a run saved before engine 1.70.0, a river abstraction beside the dam, a run without an object’s columns', () => {
		const input = withObjects();
		const out = runModel(input);
		// Before engine 1.70.0 a full allocation scaled an object's demand after its factor and floor, which the formula
		// doesn't write: the same real full-allocation run, had an older engine saved it, is refused; as this engine's, it is carried.
		const full = atFullAllocation(300_000);
		const fullOut = runModel(full);
		const older = auditRun(full, fullOut, 'low');
		expect('plan' in farmAuditPlan(older, 'low')).toBe(true);
		expect(farmAuditPlan({ ...older, engineVersion: '1.70.0' }, 'low')).toHaveProperty('plan');
		expect(farmAuditPlan({ ...older, engineVersion: '1.69.9' }, 'low')).toEqual({ unsupported: [AUDIT_OBJECTS_FULL_ALLOCATION] });
		// A farm of that older run without objects is not refused for it.
		expect(farmAuditPlan({ ...auditRun(full, fullOut, 'up'), engineVersion: '1.69.9' }, 'up')).toHaveProperty('plan');
		// An object on a river abstraction of its own with a pool at its pump: carried, but not in a run of an engine that took evaporation off it.
		const river = withObjects((_low, inp) => Object.assign(inp.model.demandObjects![2]!, { waterSource: 'river', riverPumpM3Day: 100, riverPoolM3: 500 }));
		const riverRun = auditRun(river, runModel(river), 'low');
		expect(farmAuditPlan(riverRun, 'low')).toHaveProperty('plan');
		expect(farmAuditPlan({ ...riverRun, engineVersion: '1.85.9' }, 'low')).toEqual({ unsupported: [AUDIT_RIVER_POOL_EVAPORATION] });
		const legacy = auditRun(input, out, 'low');
		legacy.farm = new Map([...legacy.farm].filter(([k]) => k !== 'object_supplied@d-kraal' && k !== 'basic_needs'));
		expect(farmAuditPlan(legacy, 'low')).toEqual({ unsupported: ['no object_supplied@d-kraal column (a run saved by an older engine)', 'no basic_needs column (a run saved by an older engine)'] });
		// A stored object column the run's model has no enabled object for.
		const gone = structuredClone(input);
		gone.model.demandObjects = gone.model.demandObjects!.filter((o) => o.id !== 'e-plant');
		const r = farmAuditPlan(auditRun(gone, out, 'low'), 'low');
		expect('unsupported' in r && r.unsupported).toEqual(['an object_demand@e-plant column without that demand object in the run’s model', 'an object_supplied@e-plant column without that demand object in the run’s model']);
	});
});

// River abstractions beside the dam (docs/model.md §2.7j), without pools: the dam side's view, takes by supply level within pump limits, the flow past the dam.
describe('farmAuditPlan: river abstractions beside the dam', () => {
	const object = (over: Partial<DemandObject> & Pick<DemandObject, 'id' | 'name'>): DemandObject =>
		({ nodeId: 'low', category: 'industrial', sizing: 'monthly', monthlyM3Day: Array(12).fill(300), count: null, litresPerUnitDay: null, lossPct: 0, monthlyFactor: null, returnPct: 0, priority: 'shared', destination: 'internal', enabled: true, ...over }) as DemandObject;
	/**
	 * The hand-built pair, the lower farm with a small dam and five objects: a town first on the dam, a works first on
	 * its own river pump (rank 2, off at weekends, a small pump), a feedlot and a kraal sharing the crops' level on a
	 * river pump each (the kraal's without a capacity), and a plant last on the dam.
	 */
	const beside = (over: (low: NetworkNode, input: ModelInput) => void = () => {}) => {
		const input = handBuilt();
		Object.assign(input.model.nodes[1]!, { damCapacityM3: 20_000, pctUpstreamToDam: 0.05, pctRunoffToDam: 0.1, divertCapacityM3Day: 150 });
		input.model.demandObjects = [
			object({ id: 'a-town', name: 'Town', category: 'municipal', sizing: 'perUnit', monthlyM3Day: null, count: 4000, litresPerUnitDay: 30, lossPct: 0.1, returnPct: 0.6, priority: 'first', rank: 1 }),
			object({ id: 'b-works', name: 'Works', priority: 'first', rank: 2, monthlyM3Day: Array(12).fill(250), returnPct: 0.2, waterSource: 'river', riverPumpM3Day: 180, schedule: [{ label: 'Weekends', span: 'always', from: null, to: null, easterFrom: null, easterTo: null, weekdays: [6, 7], factor: 0 }] }),
			object({ id: 'c-feedlot', name: 'Feedlot', category: 'livestock', monthlyM3Day: Array(12).fill(2600), returnPct: 0.1, waterSource: 'river', riverPumpM3Day: 5000 }),
			object({ id: 'd-kraal', name: 'Kraal', category: 'livestock', monthlyM3Day: Array(12).fill(900), waterSource: 'river', riverPumpM3Day: null }),
			object({ id: 'e-plant', name: 'Plant', priority: 'last', destination: 'external', returnPct: 0.5, monthlyM3Day: Array(12).fill(400) })
		];
		over(input.model.nodes[1]!, input);
		return input;
	};
	const planOf = (input: ModelInput, out: ModelOutput, id: string) => {
		const r = farmAuditPlan(auditRun(input, out, id), id);
		if (!('plan' in r)) throw new Error(`unsupported: ${r.unsupported.join(', ')}`);
		return r.plan;
	};
	const of = (out: ModelOutput, id: string, key: string) => out.series.find((s) => s.nodeId === id && s.key === key)!.values as ArrayLike<number>;
	const some = (xs: ArrayLike<number>, f: (v: number, t: number) => boolean) => Array.from(xs).some(f);

	it('reproduces the dam side’s view, each take by supply level within its pump, and the flow past the dam', () => {
		const input = beside();
		const out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		const plan = planOf(input, out, 'low');
		// Compared with the model: each abstraction's take and unmet demand, and each river-sourced object's supply.
		for (const id of ['b-works', 'c-feedlot', 'd-kraal']) for (const key of [`river_take@${id}`, `river_short@${id}`, `object_supplied@${id}`]) expect(plan.columns.some((c) => c.key === key && isFormula(c) && !!c.model), key).toBe(true);
		const take = (id: string) => of(out, 'low', `river_take@${id}`);
		const d = (id: string) => of(out, 'low', `object_demand@${id}`);
		// The cases the formulas must take: the works held to its pump, a level short of flow shared pro rata (the feedlot
		// and the kraal by the same share) while the level before it took all its pump allows, a day all are met, and
		// the dam side supplying its own demands beside them.
		expect(some(take('b-works'), (v) => v === 180)).toBe(true);
		expect(some(take('c-feedlot'), (v, t) => v > 1e-6 && v < d('c-feedlot')[t]! - 1e-6 && Math.abs(v / d('c-feedlot')[t]! - take('d-kraal')[t]! / d('d-kraal')[t]!) < 1e-12)).toBe(true);
		expect(some(take('c-feedlot'), (v, t) => v === d('c-feedlot')[t] && take('d-kraal')[t] === d('d-kraal')[t])).toBe(true);
		expect(some(take('c-feedlot'), (v, t) => v < d('c-feedlot')[t]! - 1e-6 && take('b-works')[t] === 180)).toBe(true);
		const values = evaluateAudit(plan).values;
		const damSide = values.get('dam_side_supplied')!;
		expect(some(damSide, (v) => v > 0)).toBe(true);
		// G is the dam side's plus the takes, and the dam side is never asked for a river-sourced demand.
		const G = of(out, 'low', 'supplied');
		const asked = values.get('dam_side_demand')!;
		for (let t = 0; t < out.days; t++) {
			expect(Math.abs(damSide[t]! + take('b-works')[t]! + take('c-feedlot')[t]! + take('d-kraal')[t]! - G[t]!)).toBeLessThan(tol(G[t]!));
			expect(damSide[t]!).toBeLessThanOrEqual(asked[t]! + tol(asked[t]!));
		}
		// The upper farm has none: it keeps the plain columns.
		expect(planOf(input, out, 'up').columns.some((c) => /^river_|^dam_side_/.test(c.key))).toBe(false);
	});

	it('reproduces them with the crops on the river, alone and beside objects, a unit pump, a release that keeps flow, boreholes and off-take water', () => {
		const offtake = { id: 'o1', fromNodeId: 'up', toNodeId: 'low', months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], maxRateM3s: 0.002, dailyCapM3: null, minStoragePct: 0, enabled: true, priority: 0, source: 'river', handsOffM3Day: null, handsOffEwr: false, lossPct: 0.2, lossReturnPct: 0.5, sizing: 'capacity', topUpDam: true } as Transfer;
		const cases: [string, (low: NetworkNode, input: ModelInput) => void][] = [
			['the crops on the river, no objects', (low, input) => void (Object.assign(low, { cropWaterSource: 'river', cropRiverPumpM3Day: 400 }), (input.model.demandObjects = []))],
			['the crops on the river without a pump capacity, beside objects', (low) => Object.assign(low, { cropWaterSource: 'river', cropRiverPumpM3Day: null })],
			['every demand on the river', (low, input) => void (Object.assign(low, { cropWaterSource: 'river', cropRiverPumpM3Day: 300 }), input.model.demandObjects!.forEach((o) => Object.assign(o, { waterSource: 'river', riverPumpM3Day: 500 })))],
			['a pump of 0', (_low, input) => void Object.assign(input.model.demandObjects![2]!, { riverPumpM3Day: 0 })],
			['river first', (low) => Object.assign(low, { supplyRule: 'riverFirst', pumpCapacityM3Day: 300 })],
			['a pass-inflow release', (low) => Object.assign(low, { damReleaseRule: 'passInflow', damReleaseM3Day: Array(12).fill(120) })],
			['a fixed release', (low) => Object.assign(low, { damReleaseRule: 'fixed', damReleaseM3Day: Array(12).fill(20) })],
			['boreholes', (low) => Object.assign(low, { boreholeCapacityM3Day: 200, boreholeRule: 'supplemental', streamDepletionFrac: 0.25, streamDepletionLagDays: 10 })],
			['off-take water', (_low, input) => void (input.model.transfers = [offtake])],
			['a full allocation', (_low, input) => void ((input.model.allocations = [{ id: 'al', nodeId: 'low', waterSource: 'surface', volumeM3PerYear: 900_000 }] as ModelInput['model']['allocations']), (input.settings = { ...input.settings, allocationMode: 'fullAllocation' }))]
		];
		for (const [name, over] of cases) {
			const input = beside(over);
			const out = runModel(input);
			expect(disagreement(input, out, 'low'), name).toBeNull();
			expect(out.series.some((s) => s.nodeId === 'low' && s.key.startsWith('river_take@') && s.values.some((v) => (v ?? 0) > 0)), name).toBe(true);
		}
	});

	it('leaves the EWR required here in the river beside a pass-inflow release without amounts', () => {
		// The release's "keep" has two sources: its monthly amounts, or, without them, the EWR required here (Z). An
		// invented EWR at the outlet, high in the first half of the water year, so the river past the small dam is above
		// it on some days and below it on others.
		const input = beside((low, inp) => {
			Object.assign(low, { damReleaseRule: 'passInflow', damReleaseM3Day: null });
			inp.settings = { ...inp.settings, ewrPragmaticM3PerDay: [4500, 7000, 9000, 9000, 7000, 4500, 2500, 1500, 1000, 1000, 1500, 2500] as never };
		});
		const out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		const plan = planOf(input, out, 'low');
		const text = (key: string) => auditFormula(plan.columns.find((c) => c.key === key)!.expr!, (col, before) => `${col}${before ? '[t-1]' : ''}`, (id) => `$${id}`);
		expect(plan.columns.map((c) => c.key)).not.toContain('release_amount');
		expect(text('river_free')).toBe('MAX(river_flow_past-MAX(0,ewr_cumulative),0)');
		const values = evaluateAudit(plan).values;
		// Each abstraction's take and unmet demand against the model's, every day.
		for (const id of ['b-works', 'c-feedlot', 'd-kraal'])
			for (const key of [`river_take@${id}`, `river_short@${id}`]) {
				const [formula, model] = [values.get(key)!, of(out, 'low', key)];
				for (let t = 0; t < out.days; t++) if (Math.abs(formula[t]! - model[t]!) > tol(model[t]!)) throw new Error(`${key} day ${t}: formula ${formula[t]} ≠ model ${model[t]}`);
			}
		// The keep is the run's EWR required here, and what the abstractions may take is the flow past the dam above it.
		const Z = of(out, 'low', 'ewr_cumulative');
		const keep = values.get('ewr_cumulative')!;
		const past = values.get('river_flow_past')!;
		const free = values.get('river_free')!;
		const levels = plan.columns.filter((c) => /^river_level_\d+_wants$/.test(c.key)).map((c) => c.key.replace(/_wants$/, ''));
		const summed = (k: 'wants' | 'takes') => Array.from({ length: out.days }, (_, t) => levels.reduce((a, l) => a + values.get(`${l}_${k}`)![t]!, 0));
		const wants = summed('wants');
		const takes = summed('takes');
		const modelTaken = Array.from({ length: out.days }, (_, t) => ['b-works', 'c-feedlot', 'd-kraal'].reduce((a, id) => a + of(out, 'low', `river_take@${id}`)[t]!, 0));
		let above = 0;
		let below = 0;
		for (let t = 0; t < out.days; t++) {
			expect(keep[t]).toBe(Z[t]);
			expect(Math.abs(free[t]! - Math.max(past[t]! - Z[t]!, 0))).toBeLessThan(tol(past[t]!));
			expect(Math.abs(takes[t]! - modelTaken[t]!)).toBeLessThan(tol(modelTaken[t]!));
			if (!(Z[t]! > 0)) continue;
			// More passes the dam than the EWR, yet the abstractions get less than they want (and less than passes): the EWR is what holds them.
			if (past[t]! > Z[t]! + 1e-6 && modelTaken[t]! > 1e-6 && modelTaken[t]! < wants[t]! - 1e-6 && wants[t]! < past[t]! - 1e-6) above++;
			// Less passes the dam than the EWR: nothing is free and nothing is taken, though water passes and is wanted.
			if (past[t]! > 1e-6 && past[t]! < Z[t]! - 1e-6 && wants[t]! > 1e-6) {
				expect(free[t]).toBe(0);
				expect(modelTaken[t]).toBe(0);
				below++;
			}
		}
		console.info(`audit: EWR kept beside river abstractions: ${above} days short above it, ${below} days below it, of ${out.days}`);
		expect(above).toBeGreaterThan(0);
		expect(below).toBeGreaterThan(0);
	});

	it('writes the river columns in Excel as documented', () => {
		const input = beside((low) => Object.assign(low, { damReleaseRule: 'passInflow', damReleaseM3Day: Array(12).fill(120) }));
		const out = runModel(input);
		const plan = planOf(input, out, 'low');
		const text = (key: string) => auditFormula(plan.columns.find((c) => c.key === key)!.expr!, (col, before) => `${col}${before ? '[t-1]' : ''}`, (id) => `$${id}`);
		expect(text('dam_side_demand')).toBe('crop_demand+(object_demand@a-town+object_demand@e-plant)');
		expect(text('river_flow_past')).toBe('spill+below_dam_not_diverted+dam_seepage+dam_release');
		expect(text('river_free')).toBe('MAX(river_flow_past-MAX(0,release_amount),0)');
		// Two levels with river abstractions: the works (level 2), then the feedlot and the kraal (level 3, the crops').
		expect(text('river_level_2_wants')).toBe('MAX(0,MIN(object_demand@b-works,$river_take_1_pump))');
		expect(text('river_level_2_takes')).toBe('MIN(river_level_2_wants,river_free)');
		expect(text('river_level_2_left')).toBe('IF(river_level_2_takes<river_free,river_free-river_level_2_takes,0)');
		expect(text('river_level_3_wants')).toBe('MAX(0,MIN(object_demand@c-feedlot,$river_take_2_pump))+MAX(0,object_demand@d-kraal)');
		expect(text('river_level_3_takes')).toBe('MIN(river_level_3_wants,river_level_2_left)');
		expect(text('river_take@d-kraal')).toBe('IF(river_level_3_takes<river_level_3_wants,MAX(0,object_demand@d-kraal)*(river_level_3_takes/river_level_3_wants),MAX(0,object_demand@d-kraal))');
		expect(text('river_short@d-kraal')).toBe('IF(river_take@d-kraal<object_demand@d-kraal,object_demand@d-kraal-river_take@d-kraal,0)');
		expect(text('object_supplied@d-kraal')).toBe('river_take@d-kraal');
		expect(text('river_taken')).toBe('river_level_2_takes+river_level_3_takes');
		expect(text('supplied')).toBe('dam_side_supplied+(river_take@b-works+river_take@c-feedlot+river_take@d-kraal)');
		// The dam side shares its supply among the demands on the dam only: the town, the crops, the plant.
		expect(text('supply_level_1_asks')).toBe('object_demand@a-town');
		expect(plan.columns.some((c) => c.key === 'supply_level_2_asks')).toBe(false);
		expect(text('supply_level_3_asks')).toBe('crop_demand');
		expect(text('supply_level_3_left')).toBe('IF(supply_level_1_left<supply_level_1_asks,0,supply_level_1_left-supply_level_1_asks)');
		expect(text('supply_level_1_left')).toBe('MAX(dam_side_supplied,0)');
		expect(text('return_flow')).toBe('$return*crops_supplied+$object_1_return*object_supplied@a-town+$object_5_return*object_supplied@e-plant+($object_2_return*river_take@b-works+$object_3_return*river_take@c-feedlot+$object_4_return*river_take@d-kraal)');
		expect(text('outflow')).toBe('MAX(0,river_flow_past-river_taken)+return_flow');
		// The pumps with a capacity are parameters; the kraal's has none.
		expect(plan.params.filter((p) => /^river_take_\d+_pump$/.test(p.id)).map((p) => [p.id, p.value])).toEqual([['river_take_1_pump', 180], ['river_take_2_pump', 5000]]);
	});

	/**
	 * Three pools: the works' (its pump small), and the feedlot's and the kraal's, sharing one supply level and each
	 * refill, both asking twice what `beside` has so the river runs short for long enough to empty them.
	 */
	const withPools = (over: (low: NetworkNode, input: ModelInput) => void = () => {}) =>
		beside((low, input) => {
			const [, works, feedlot, kraal] = input.model.demandObjects!;
			Object.assign(works!, { riverPoolM3: 900 });
			Object.assign(feedlot!, { riverPoolM3: 20_000, monthlyM3Day: Array(12).fill(5200), riverPumpM3Day: 10_000 });
			Object.assign(kraal!, { riverPoolM3: 5000, monthlyM3Day: Array(12).fill(1800) });
			over(low, input);
		});

	it('reproduces pools: full at the start, drawn after the flow, emptied, and refilled from the flow left pro rata to their room', () => {
		const input = withPools();
		const out = runModel(input);
		expect(disagreement(input, out, 'low')).toBeNull();
		const plan = planOf(input, out, 'low');
		const values = evaluateAudit(plan).values;
		const caps = { 'b-works': 900, 'c-feedlot': 20_000, 'd-kraal': 5000 };
		for (const id of Object.keys(caps)) expect(plan.columns.some((c) => c.key === `river_pool@${id}` && isFormula(c) && !!c.model), id).toBe(true);
		const pool = (id: string) => of(out, 'low', `river_pool@${id}`);
		const drawn = (k: number) => values.get(`river_take_${k}_drawn`)!;
		const refill = (k: number) => values.get(`river_take_${k}_refill`)!;
		// The cases the formulas must take: a pool drawn to empty and one back at exactly its capacity, a refill that falls
		// short and is shared between the two pools by the same share of their room, and a draw beside a take from the flow.
		expect(some(pool('d-kraal'), (v) => v === 0)).toBe(true);
		expect(some(pool('d-kraal'), (v, t) => t > 0 && v === 5000 && pool('d-kraal')[t - 1]! < 4999)).toBe(true);
		const room = (k: number, cap: number, t: number) => cap - values.get(`river_take_${k}_held`)![t]!;
		expect(some(refill(2), (v, t) => v > 1e-6 && v < room(2, 20_000, t) - 1e-6 && refill(3)[t]! > 1e-6 && Math.abs(v / room(2, 20_000, t) - refill(3)[t]! / room(3, 5000, t)) < 1e-9)).toBe(true);
		expect(some(drawn(2), (v, t) => v > 1e-6 && values.get('river_take_2_flow')![t]! > 1e-6)).toBe(true);
		// Water is kept: over the run what the pools gave and took back is their change.
		(['b-works', 'c-feedlot', 'd-kraal'] as const).forEach((id, k) => {
			let v = caps[id];
			for (let t = 0; t < out.days; t++) {
				v += refill(k + 1)[t]! - drawn(k + 1)[t]!;
				if (Math.abs(v - pool(id)[t]!) > 1e-6) throw new Error(`${id} day ${t}: ${v} ≠ ${pool(id)[t]}`);
			}
		});
	});

	it('reproduces pools beside a release that keeps flow, a unit pump, boreholes and off-take water, with the crops on a pool of their own', () => {
		const cases: [string, (low: NetworkNode, input: ModelInput) => void][] = [
			['the crops’ pool, no objects', (low, input) => void (Object.assign(low, { cropWaterSource: 'river', cropRiverPumpM3Day: 9000, cropRiverPoolM3: 2000 }), (input.model.cropAreas[0]!.areaM2 *= 4), (input.model.demandObjects = []))],
			['the crops’ pool beside the objects’', (low) => Object.assign(low, { cropWaterSource: 'river', cropRiverPumpM3Day: null, cropRiverPoolM3: 30_000 })],
			['a pass-inflow release', (low) => Object.assign(low, { damReleaseRule: 'passInflow', damReleaseM3Day: Array(12).fill(120) })],
			['river first and boreholes', (low) => Object.assign(low, { supplyRule: 'riverFirst', pumpCapacityM3Day: 300, boreholeCapacityM3Day: 200, boreholeRule: 'supplemental', streamDepletionFrac: 0.25, streamDepletionLagDays: 10 })],
			['a pump of 0 at a full pool, beside one that is drawn', (_low, input) => void (Object.assign(input.model.demandObjects![2]!, { riverPumpM3Day: 0 }), Object.assign(input.model.demandObjects![3]!, { monthlyM3Day: Array(12).fill(7000) }))]
		];
		for (const [name, over] of cases) {
			const input = withPools(over);
			const out = runModel(input);
			expect(disagreement(input, out, 'low'), name).toBeNull();
			expect(out.series.some((s) => s.nodeId === 'low' && s.key.startsWith('river_pool@') && s.values.some((v, t) => t > 0 && v !== s.values[t - 1])), name).toBe(true);
		}
	});

	it('reproduces what each pump left unmet, with and without a pool', () => {
		for (const input of [beside(), withPools()]) {
			const out = runModel(input);
			const plan = planOf(input, out, 'low');
			expect(disagreement(input, out, 'low')).toBeNull();
			// The works' pump is below its demand: spent, and short while the river had more. The kraal's has no capacity: no such series.
			expect(plan.columns.some((c) => c.key === 'river_pump_limited@b-works' && isFormula(c) && !!c.model)).toBe(true);
			expect(some(of(out, 'low', 'river_pump_limited@b-works'), (v) => v > 0)).toBe(true);
			expect(some(of(out, 'low', 'river_pump_limited@b-works'), (v) => v === 0)).toBe(true);
			expect(plan.columns.some((c) => c.key === 'river_pump_limited@d-kraal')).toBe(false);
		}
	});

	it('writes the pool columns in Excel as documented', () => {
		const input = withPools();
		const plan = planOf(input, runModel(input), 'low');
		const text = (key: string) => auditFormula(plan.columns.find((c) => c.key === key)!.expr!, (col, before) => `${col}${before ? '[t-1]' : ''}`, (id) => `$${id}`);
		expect(text('river_take_1_drawn')).toBe('MIN(MAX(0,MIN(object_demand@b-works,$river_take_1_pump))-river_take_1_flow,river_pool@b-works[t-1])');
		expect(text('river_take_1_held')).toBe('MAX(0,river_pool@b-works[t-1]-river_take_1_drawn)');
		expect(text('river_take@b-works')).toBe('river_take_1_flow+river_take_1_drawn');
		expect(text('river_pump_limited@b-works')).toBe('IF(1e-12*MAX(1,$river_take_1_pump)<$river_take_1_pump-river_take_1_flow-river_take_1_drawn,0,MAX(0,MIN(object_demand@b-works-river_take@b-works,river_level_2_left+river_take_1_held)))');
		expect(text('river_pool_room')).toBe('MAX(0,$river_take_1_pool-river_take_1_held)+MAX(0,$river_take_2_pool-river_take_2_held)+MAX(0,$river_take_3_pool-river_take_3_held)');
		expect(text('river_take_3_refill')).toBe('IF(river_level_3_left<river_pool_room,MAX(0,$river_take_3_pool-river_take_3_held)*(river_level_3_left/river_pool_room),MAX(0,$river_take_3_pool-river_take_3_held))');
		expect(text('river_pool@d-kraal')).toBe('river_take_3_held+river_take_3_refill');
		expect(text('river_taken')).toBe('river_level_2_takes+river_level_3_takes+river_take_1_refill+river_take_2_refill+river_take_3_refill');
		expect(plan.initial['river_pool@d-kraal']).toBe('river_take_3_pool_start');
		expect(plan.params.find((p) => p.id === 'river_take_3_pool_start')?.value).toBe(5000);
	});

	it('refuses by name a pool in a run saved before engine 1.86.0 or without its storage column, and a run without an abstraction’s column', () => {
		const pooled = withPools();
		const saved = auditRun(pooled, runModel(pooled), 'low');
		expect(farmAuditPlan({ ...saved, engineVersion: '1.86.0' }, 'low')).toHaveProperty('plan');
		expect(farmAuditPlan({ ...saved, engineVersion: '1.85.9' }, 'low')).toEqual({ unsupported: [AUDIT_RIVER_POOL_EVAPORATION] });
		expect(farmAuditPlan({ ...saved, farm: new Map([...saved.farm].filter(([k]) => k !== 'river_pool@d-kraal')) }, 'low')).toEqual({ unsupported: ['no river_pool@d-kraal column (a run saved by an older engine)'] });
		// Without a pool an older run's abstractions are carried.
		const plainRiver = beside();
		expect(farmAuditPlan({ ...auditRun(plainRiver, runModel(plainRiver), 'low'), engineVersion: '1.85.9' }, 'low')).toHaveProperty('plan');
		const input = beside();
		const out = runModel(input);
		const legacy = auditRun(input, out, 'low');
		legacy.farm = new Map([...legacy.farm].filter(([k]) => k !== 'river_take@d-kraal'));
		expect(farmAuditPlan(legacy, 'low')).toEqual({ unsupported: ['no river_take@d-kraal column (a run saved by an older engine)'] });
		// A stored take the run's model has no abstraction for.
		const gone = structuredClone(input);
		Object.assign(gone.model.demandObjects![3]!, { waterSource: 'dam' });
		const r = farmAuditPlan(auditRun(gone, out, 'low'), 'low');
		expect('unsupported' in r && r.unsupported).toEqual(['a river_take@d-kraal column without that river abstraction in the run’s model']);
		// A run before the unmet-demand series (engine 1.111.0) is carried without that column.
		const older = auditRun(input, out, 'low');
		older.farm = new Map([...older.farm].filter(([k]) => !k.startsWith('river_short@')));
		const plan = farmAuditPlan(older, 'low');
		expect('plan' in plan && plan.plan.columns.some((c) => c.key.startsWith('river_short@'))).toBe(false);
		expect('plan' in plan && Math.max(...evaluateAudit(plan.plan).largestDifference)).toBeLessThan(1e-6);
	});
});

describe('auditFormula', () => {
	const ref = (col: string, prev: boolean) => `${col}${prev ? '_1' : '_0'}`;
	const param = (id: string) => `Parameters!$B$${id}`;
	const text = (e: AuditExpr) => auditFormula(e, ref, param);

	it('keeps the tree order: equal precedence on the right and lower precedence below are parenthesised', () => {
		expect(text({ op: '-', a: { op: '-', a: { col: 'a' }, b: { col: 'b' } }, b: { col: 'c' } })).toBe('a_0-b_0-c_0');
		expect(text({ op: '-', a: { col: 'a' }, b: { op: '-', a: { col: 'b' }, b: { col: 'c' } } })).toBe('a_0-(b_0-c_0)');
		expect(text({ op: '+', a: { col: 'a' }, b: { op: '+', a: { col: 'b' }, b: { col: 'c' } } })).toBe('a_0+(b_0+c_0)');
		expect(text({ op: '*', a: { op: '+', a: { col: 'a' }, b: 1 }, b: { param: '3' } })).toBe('(a_0+1)*Parameters!$B$3');
		expect(text({ op: '/', a: { op: '*', a: { col: 'a' }, b: { col: 'b', prev: true } }, b: 1000 })).toBe('a_0*b_1/1000');
		expect(text({ op: '^', a: { op: '^', a: 2, b: 3 }, b: 2 })).toBe('(2^3)^2');
		expect(text({ fn: 'MIN', args: [{ fn: 'MAX', args: [{ col: 'a' }, 0] }, -2.5] })).toBe('MIN(MAX(a_0,0),(-2.5))');
	});

	it('writes a choice on a < b as IF, its sides and branches in the tree order', () => {
		expect(text({ less: [0, { col: 'on', prev: true }], then: { less: [{ col: 'q', prev: true }, { param: '4' }], then: 1, else: 0 }, else: 0 })).toBe('IF(0<on_1,IF(q_1<Parameters!$B$4,1,0),0)');
		expect(text({ op: '*', a: { less: [{ op: '-', a: { col: 'a' }, b: 1 }, { col: 'b' }], then: { op: '+', a: { col: 'a' }, b: 1 }, else: 0 }, b: 2 })).toBe('IF(a_0-1<b_0,a_0+1,0)*2');
	});

	it('writes numbers Excel reads back exactly and refuses non-finite ones', () => {
		expect(text(0.1 + 0.2)).toBe('0.30000000000000004');
		expect(text(1e-7)).toBe('1e-7');
		expect(() => text(Infinity)).toThrow();
	});

	it('renders every column of a real plan without a non-finite number', () => {
		const input = handBuilt();
		const out = runModel(input);
		const r = farmAuditPlan(auditRun(input, out, 'up'), 'up');
		if (!('plan' in r)) throw new Error('unsupported');
		for (const c of r.plan.columns) if (isFormula(c)) expect(text(c.expr)).not.toMatch(/NaN|Infinity/);
	});
});
