// The showcase example (showcase.ts) as `pnpm seed:examples` imports it: a
// valid project document, every engine field present, every self-check
// passing, and each feature it exists to show actually in the model and
// doing something in a run.
import { allocationStatus, applyScenario, classifyScenario, compareAllocations, compareSeriesNames, proposedRiverWorks, runModelChecked, unboundedRiverWorks, upgradeLegacyModel, validateScenarioOps, withIrrigatedAreas, type AllocationEntry, type ModelOutput, type ScenarioOp } from '@water-management/engine';
import { beforeAll, describe, expect, it } from 'vitest';
import { modelProblems } from '../../src/model/validate.js';
import { ProjectFile } from '../../src/projects/document.js';
import { inputOf, type ExampleProject } from './catchments.js';
import { buildShowcase, OWN_SYSTEM_ID, SHOWCASE_NAME, showcaseNodeId, UNITS } from './showcase.js';
import { showcaseMap } from './showcaseMap.js';
import { SHOWCASE_DWS_FEED_TARGET, showcaseAllocations, showcaseApplication, showcaseScenarios } from './showcaseSeed.js';
import { COVERAGE_SLOWDOWN } from '../../src/__tests__/coverageSlowdown.js';

let ex: ExampleProject;
let out: ModelOutput;
beforeAll(() => {
	ex = buildShowcase({ fit: false });
	out = runModelChecked(inputOf(ex));
});

describe('the showcase example', () => {
	it('parses as a project document with no model problems, every engine field present', () => {
		const parsed = ProjectFile.safeParse(ex);
		expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues.slice(0, 3))).toBe(true);
		expect(modelProblems(ex.model)).toEqual([]);
		expect(upgradeLegacyModel(ex.model)).toEqual(ex.model);
		expect(ex.name).toBe(SHOWCASE_NAME);
	});

	it('runs with every self-check passing', () => {
		expect(out.summary.verification?.passed, JSON.stringify(out.summary.verification?.checks.filter((c) => !c.passed))).toBe(true);
	});

	it('has each model feature it exists to show', () => {
		const m = ex.model;
		const kinds = new Set(m.nodes.map((n) => n.kind));
		expect([...kinds].sort()).toEqual(['farm', 'gauge', 'user']);
		expect(m.nodes.filter((n) => n.kind === 'farm' && n.damCapacityM3 > 0)).toHaveLength(3);
		expect(m.nodes.filter((n) => n.kind === 'gauge' && n.ewrSite).map((n) => n.name).sort()).toEqual([UNITS.gauge, UNITS.outlet].sort());
		expect(m.boreholes?.map((b) => b.mode).sort()).toEqual(['emergency', 'supplemental']);
		expect(m.landCover).toHaveLength(2);
		// Transfers: one by months, one with a rate per month.
		expect(m.transfers.map((t) => t.monthlyRateM3s === null)).toEqual([true, false]);
		// Demands in m³/day, in l/s and per unit.
		const d = m.demandObjects!;
		expect(d.some((o) => o.sizing === 'monthly' && !o.monthlyUnit)).toBe(true);
		expect(d.some((o) => o.monthlyUnit === 'ls')).toBe(true);
		expect(d.filter((o) => o.sizing === 'perUnit')).toHaveLength(2);
		// A river abstraction for the crops, in a crop supply table with a share from the upper unit's dam (engine 1.73.0).
		expect(m.nodes.find((n) => n.name === UNITS.lower)).toMatchObject({ cropWaterSource: 'river', cropShareDam: 0.4, cropShareRiver: 0.4, cropShareRemote: 0.2, cropRemoteNodeId: showcaseNodeId(UNITS.upper) });
		// The project's own irrigation systems: an edited efficiency, a row of its own, crop defaults and one per-unit override.
		expect(m.irrigationSystems!.find((s) => s.id === 'micro')!.efficiency).toBe(0.78);
		expect(m.irrigationSystems!.find((s) => s.id === OWN_SYSTEM_ID)!.preset).toBeNull();
		expect(m.crops.every((c) => c.irrigationSystemId)).toBe(true);
		expect(m.cropAreas.filter((a) => a.irrigationSystemId)).toEqual([expect.objectContaining({ nodeId: showcaseNodeId(UNITS.middle), irrigationSystemId: OWN_SYSTEM_ID })]);
	});

	it('the features do something in a run', () => {
		const sum = (key: string, nodeId: string | null) => (out.series.find((s) => s.key === key && s.nodeId === nodeId)?.values ?? []).reduce((a: number, v) => a + (v ?? 0), 0);
		// Every transfer moves water, the boreholes pump and the town takes from the river.
		for (const t of ex.model.transfers) expect(sum(`transfer_rule@${t.id}`, showcaseNodeId(UNITS.upper)), t.id).toBeGreaterThan(0);
		expect(sum('groundwater_used', showcaseNodeId(UNITS.upper)) + sum('groundwater_used', showcaseNodeId(UNITS.lower))).toBeGreaterThan(0);
		expect(sum('supplied', showcaseNodeId(UNITS.town))).toBeGreaterThan(0);
		expect(sum('river_take@crops', showcaseNodeId(UNITS.lower))).toBeGreaterThan(0);
		// The upper dam gives the lower unit's crops their share (engine 1.73.0).
		expect(sum('remote_dam_in', showcaseNodeId(UNITS.lower))).toBeGreaterThan(0);
		expect(sum('remote_dam_out', showcaseNodeId(UNITS.upper))).toBeCloseTo(sum('remote_dam_in', showcaseNodeId(UNITS.lower)), 3);
		expect(sum('landcover_reduction', null)).toBeGreaterThan(0);
		// The losing reach below the gauge (engine 1.75.0) loses water into the bed.
		expect(sum('reach_loss', showcaseNodeId(UNITS.gauge))).toBeGreaterThan(0);
	});

	it('its map links a parcel and a dam to every unit, and every gauge to its node', () => {
		const f = showcaseMap(ex.model);
		expect(f.filter((x) => x.kind === 'catchment_boundary')).toHaveLength(1);
		for (const name of [UNITS.upper, UNITS.middle, UNITS.lower]) {
			expect(f.some((x) => x.kind === 'farm_parcel' && x.node === name), name).toBe(true);
			expect(f.some((x) => x.kind === 'dam' && x.node === name), name).toBe(true);
		}
		for (const name of [UNITS.outlet, UNITS.gauge]) expect(f.some((x) => x.kind === 'gauge' && x.node === name), name).toBe(true);
	});

	it('each scenario is valid, applies cleanly to the model and changes its run', () => {
		const scenarios = showcaseScenarios(ex.model);
		expect(new Set(scenarios.map((x) => x.name)).size).toBe(scenarios.length);
		const outflow = (o: ModelOutput) => o.series.find((x) => x.key === 'simulated_outflow' && x.nodeId === null)!.values.reduce((a: number, v) => a + (v ?? 0), 0);
		const base = outflow(out);
		for (const sc of scenarios) {
			expect(validateScenarioOps(sc.ops).errors, sc.name).toEqual([]);
			const applied = applyScenario(inputOf(ex), sc.ops);
			expect(applied.problems, sc.name).toEqual([]);
			expect(outflow(runModelChecked(applied.input)), sc.name).not.toBeCloseTo(base, 0);
		}
	});
});

describe('the showcase application (Raise the Vleiplaas dam)', () => {
	const sum = (o: ModelOutput, key: string, nodeId: string | null) => (o.series.find((s) => s.key === key && s.nodeId === nodeId)?.values ?? []).reduce((a: number, v) => a + (v ?? 0), 0);
	const run = (ops: ScenarioOp[]) => {
		const applied = applyScenario(inputOf(ex), ops);
		expect(applied.problems).toEqual([]);
		return runModelChecked(applied.input);
	};
	const middle = () => showcaseNodeId(UNITS.middle);
	const raiseOnly = () => showcaseApplication(ex.model).ops.filter((o) => o.op === 'node.set' && o.field === 'damCapacityM3');

	it('raises the dam by half and releases the EWR (a pass-inflow release with no monthly amounts, no outlet limit)', () => {
		const app = showcaseApplication(ex.model);
		expect(validateScenarioOps(app.ops).errors).toEqual([]);
		const after = applyScenario(inputOf(ex), app.ops).input.model.nodes.find((n) => n.id === middle())!;
		expect(after).toMatchObject({ damCapacityM3: 450_000, damReleaseRule: 'passInflow', damReleaseM3Day: null, damOutletCapacityM3Day: null });
	});

	it('passes water through the dam, so the EWR sites are short less than with the raise alone', () => {
		const withApp = run(showcaseApplication(ex.model).ops);
		const raised = run(raiseOnly());
		expect(sum(withApp, 'dam_release', middle())).toBeGreaterThan(0);
		expect(sum(raised, 'dam_release', middle())).toBe(0);
		// Shortfalls are negative: the release leaves the gauge below Vleiplaas and the outlet less short.
		for (const site of [showcaseNodeId(UNITS.gauge), null]) {
			expect(sum(withApp, 'ewr_shortfall', site), String(site)).toBeGreaterThan(sum(raised, 'ewr_shortfall', site));
			expect(sum(withApp, 'ewr_shortfall', site), String(site)).toBeGreaterThan(sum(out, 'ewr_shortfall', site));
		}
	});

	it('a hands-off flow would change nothing there: Vleiplaas has no river pump and no River to dam (negative control)', () => {
		const handsOff = run([...raiseOnly(), { op: 'node.set', nodeId: middle(), field: 'handsOffEwr', value: true }]);
		const raised = run(raiseOnly());
		const at = (o: ModelOutput) => o.series.filter((s) => s.nodeId === middle()).map((s) => [s.key, s.values]);
		expect(at(handsOff)).toEqual(at(raised));
	});

	it('passes the evidence report’s river checks: all proposals, its raised dam on the river the one take to judge and protected by its release (#831), none uncapped', () => {
		const ops = showcaseApplication(ex.model).ops;
		const base = inputOf(ex);
		const after = applyScenario(base, ops).input.model;
		const window = { startDate: '2010-01-01', endDate: '2024-12-31' };
		const classified = classifyScenario(base, ops, [middle()]);
		expect(classified).toEqual(ops.map(() => 'proposal'));
		// The raised dam catches the river (issue #831): judged as a take, and its pass-inflow release keeps the EWR.
		expect(proposedRiverWorks(ops, classified, base.model, after, window)).toEqual([expect.objectContaining({ kind: 'dam', name: 'Vleiplaas', bounded: true, protectsEwr: true })]);
		expect([...unboundedRiverWorks(base.model, window), ...unboundedRiverWorks(after, window)]).toEqual([]);
	});
});

describe('the showcase seed', () => {
	it('names the DWS feed so it sorts after the observed record, as the server requires of a new feed series', () => {
		const observed = ex.series.filter((s) => s.kind === 'flow_observed_m3s').map((s) => s.name);
		expect(observed.length).toBeGreaterThan(0);
		for (const name of observed) expect(compareSeriesNames(SHOWCASE_DWS_FEED_TARGET, name), name).toBeGreaterThan(0);
	});

	// A second whole run of the 15-year showcase (the calibrated one), on top of the file's own: about 15 s alone, more beside the suite.
	it('registers ten demo farmers, each “(invented)”, whose totals read within the band on Kransdal, above on Vleiplaas and below on Rivieroewer', () => {
		// The calibrated baseline, as the seed runs it (the stored fit), compared as the Allocations route compares it.
		const fitted = buildShowcase();
		const run = runModelChecked(inputOf(fitted));
		const get = (nodeId: string, key: string) => run.series.find((x) => x.nodeId === nodeId && x.key === key)?.values ?? null;
		const allocations = showcaseAllocations(fitted.model);
		expect(new Set(allocations.map((a) => a.holder)).size).toBe(10);
		expect(allocations.every((a) => a.holder.endsWith('(invented)'))).toBe(true);
		expect(new Set(allocations.map((a) => a.authorisation))).toEqual(new Set(['licence', 'registration', 'existing_lawful_use', 'existing_lawful_use_claimed', 'general_authorisation', 'schedule_1']));
		const entries: AllocationEntry[] = allocations.map((a, i) => ({ ...a, id: String(i), storageM3: (a.storageM3 as number | undefined) ?? null, waterUse: (a.waterUse as '21b' | undefined) ?? null }));
		const users = fitted.model.nodes.filter((n) => (n.kind === 'farm' || n.kind === 'user') && get(n.id, 'supplied'));
		const c = withIrrigatedAreas(
			compareAllocations({
				startDate: fitted.series.find((x) => x.kind === 'rain_catchment_mm')!.startDate,
				nodes: users.map((n) => ({
					nodeId: n.id,
					name: n.name,
					kind: n.kind as 'farm' | 'user',
					supplied: get(n.id, 'supplied')!,
					groundwater: get(n.id, 'groundwater_used'),
					groundwaterToDam: get(n.id, 'groundwater_to_dam'),
					riverAbstraction: get(n.id, 'river_abstraction'),
					riverTakes: run.series.filter((x) => x.nodeId === n.id && (x.key === 'offtake_used' || x.key.startsWith('river_take@'))).map((x) => x.values),
					intakeTake: get(n.id, 'intake_take'),
					receivedAtIntake: get(n.id, 'received_at_intake'),
					damCapacityM3: n.damCapacityM3
				})),
				allocations: entries
			}),
			fitted.model.cropAreas,
			entries
		);
		const statuses = (name: string) => {
			const n = c.nodes.find((x) => x.name === name)!;
			const use = allocationStatus(
				(n.surface.meanModelledM3PerYear ?? 0) + (n.groundwater.meanModelledM3PerYear ?? 0),
				(n.surface.meanRegisteredM3PerYear ?? 0) + (n.groundwater.meanRegisteredM3PerYear ?? 0),
				c.tolerance
			);
			return { area: n.irrigatedArea!.status, use, storage: n.storage.status };
		};
		expect(statuses(UNITS.upper)).toEqual({ area: 'within', use: 'within', storage: 'within' });
		expect(statuses(UNITS.middle)).toEqual({ area: 'over', use: 'over', storage: 'over' });
		expect(statuses(UNITS.lower)).toEqual({ area: 'under', use: 'under', storage: 'under' });
		expect(statuses(UNITS.town)).toEqual({ area: 'none', use: 'unregistered', storage: 'none' });
	}, 180_000 * COVERAGE_SLOWDOWN);
});
