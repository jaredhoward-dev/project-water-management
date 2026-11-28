// The licensing evidence report (issue #71, docs/design/evidence-report.md §11):
// fixed sections and rows with absence printed, the refusal and issue checks
// each with a positive control, the cited ensemble (G4), determinism, and
// parity with the compare page's numbers (G14). Real engine runs of a
// synthetic catchment: two farms and a gauge, an invented Reserve table.
import { describe, expect, it } from 'vitest';
import { compareAllocations, type AllocationEntry } from '../allocations/compare';
import { toEpochDay } from '../calendar';
import { compareRuns } from '../compare';
import { ENGINE_ERRATA } from '../liability/errata.generated';
import type { Erratum } from '../liability/errata';
import { KNOWN_LIMITATIONS } from '../liability/limitations.generated';
import { METHODOLOGY } from '../liability/methodology.generated';
import { canonicalJson } from '../manifest';
import { demandSourceShares } from '../network/demandSources';
import type { DemandObject, ModelInput, ModelOutput, NetworkNode } from '../project';
import { Rng } from '../random';
import { ENGINE_VERSION } from '../version';
import { blankEwrRuleTable } from '../reserve/rules';
import { runModel } from '../run';
import { declaredRuleScope, resolveEnsembleOptions, runEnsemble, summariseEnsemble } from '../uncertainty/ensemble';
import { declaredRuleRequest, type DeclaredUncertaintyRule } from '../uncertainty/options';
import { runPairedEnsemble, summarisePaired } from '../uncertainty/paired';
import { band as bandOf } from '../uncertainty/bands';
import { licenceImpactByYearClass } from '../views/licenceImpact';
import { APPLICANT_PROMPTS } from './prompts';
import type { OpClass } from '../scenario/overrides';
import type { EvidenceScenarioInput } from './types';
import { FUTURE_YIELD_CAVEAT, futureCaveatPending, runFutureYield } from './future';
import { FUTURE_FIXTURE_DAM, fixtureFactorTable, packFixtureInput } from '../testing/packBundle';
import { ALTERNATIVES_MAX } from './types';
import {
	ALLOCATIONS_NOT_ASSESSED,
	ALTERNATIVE_NOT_COMBINED,
	ALTERNATIVE_OTHER_BASELINE,
	ALTERNATIVE_UNVERIFIED,
	BASIS_NO_FLOW,
	BASIS_PRAGMATIC,
	citedEnsemble,
	COMBINED_BASIS,
	COMBINED_CONFLICT,
	COMBINED_LABEL,
	COMBINED_NO_BAND,
	COMBINED_NONE,
	COMBINED_NOT_RUN,
	COMBINED_ONE,
	COMBINED_PENDING,
	COMBINED_PROBLEMS,
	DEMAND_OBJECTS_NONE,
	driestMonth,
	evidenceChecks,
	evidenceReport,
	otherUnitsName,
	ownUnitYears,
	registeredUseRow,
	firstSiteBelow,
	NO_BAND,
	NOT_ENDORSED,
	NOT_ASSESSED_NO_SITE_BELOW,
	worksNodeIds
} from './report';
import type { EnsembleHeader, MemberMetrics, MemberResult } from '../uncertainty/ensemble';
import { ENSEMBLE_MEASURES_SINCE } from '../version';
import type { ScenarioOp } from '../scenario/ops';
import { cumulativeImpact } from '../scenario/cumulative';
import type { EvidenceAssessmentInput, EvidenceCombinedInput, EvidenceEnsembleInput, EvidenceInput, EvidenceMapFeatureInput, EvidenceOtherApplicationInput, EvidenceRunInput } from './types';
import type { EvidenceDamObservations } from './damObservations';

const apan = [150, 180, 200, 210, 180, 150, 100, 60, 40, 40, 60, 100];
const node = (over: Partial<NetworkNode>): NetworkNode => ({
	id: 'x',
	name: 'x',
	kind: 'farm',
	downstreamNodeId: null,
	sortOrder: 0,
	areaKm2: 0,
	pctUpstreamToDam: 0,
	pctRunoffToDam: 0,
	damCapacityM3: 0,
	damInitialPct: 0,
	damMinPct: 0,
	divertCapacityM3Day: 0,
	irrigationEfficiency: 1,
	returnFlowFraction: 0,
	damAreaFullM2: 0,
	damAreaExponent: 0.7,
	damSeepagePerDay: 0,
	...over
});

function rain(days: number, start: string, seed: number): number[] {
	const rng = new Rng(seed);
	const d0 = toEpochDay(start);
	return Array.from({ length: days }, (_, t) => {
		const m = new Date((d0 + t) * 86_400_000).getUTCMonth() + 1;
		const wet = [5, 6, 7, 8, 9].includes(m) ? 0.35 : 0.08;
		return rng.bool(wet) ? Math.round(rng.logFloat(0.5, rng.bool(0.05) ? 150 : 40) * 10) / 10 : 0;
	});
}

const TRUTH = { x1: 420, x2: 0, x3: 85, x4: 2.1 };
const START = '1990-10-01';
const RULE: DeclaredUncertaintyRule = { members: 40, bounds: 'typical', panOffset: 0.1, thresholds: { objective: 'kgePrime', minSkill: 0.3, wr2012MaxLevel: 'query', maxLowFlowBiasPct: 200 } };

/** The invented Reserve table at the outlet: a requirement the catchment meets in some months and not others. */
function reserveTable() {
	const t = blankEwrRuleTable(null);
	return { ...t, source: 'Invented test table', ewr: Array.from({ length: 12 }, (_, m) => t.points.map((_, i) => (0.25 + 0.1 * (m % 3)) * (1 - i / t.points.length))) };
}

/** The baseline: two farms (Farm two is the applicant's) with crops, draining to a gauge; the gauge record is the model's own flow with noise. */
function baseInput(opts: { rule?: DeclaredUncertaintyRule | null; reserve?: boolean; midGauge?: boolean } = {}): ModelInput {
	const days = Math.round(5 * 365.25);
	const r = rain(days, START, 7);
	const noise = new Rng(11);
	const input: ModelInput = {
		settings: {
			runoffModel: 'gr4j',
			apanMm: apan as never,
			gr4j: { ...TRUTH, warmupDays: 365 },
			ewrPragmaticM3PerDay: [9000, 9000, 6000, 4000, 4000, 5000, 8000, 12000, 15000, 15000, 12000, 10000] as never,
			...(opts.reserve === false ? {} : { ewrRules: [reserveTable()] }),
			...(opts.rule === null ? {} : { evidenceUncertaintyRule: opts.rule ?? RULE })
		},
		model: {
			nodes: [
				node({ id: 'G', name: 'Gauge', kind: 'gauge' }),
				node({ id: 'F1', name: 'Farm one', downstreamNodeId: 'G', areaKm2: 25 }),
				// With midGauge, an EWR site between Farm two and Farm one.
				...(opts.midGauge ? [node({ id: 'S', name: 'Weir', kind: 'gauge', downstreamNodeId: 'F1', ewrSite: true })] : []),
				node({ id: 'F2', name: 'Farm two', downstreamNodeId: opts.midGauge ? 'S' : 'F1', areaKm2: 15 })
			],
			crops: [{ id: 'c', name: 'Maize', cropFactor: new Array(12).fill(0.8) }],
			cropAreas: [
				{ nodeId: 'F1', cropId: 'c', areaM2: 400_000 },
				{ nodeId: 'F2', cropId: 'c', areaM2: 300_000 }
			],
			transfers: []
		},
		series: {
			rain_catchment_mm: { startDate: START, values: r },
			rain_chirps_mm: { startDate: START, values: r.map((v) => Math.round(v * 0.9 * noise.float(0.7, 1.3) * 10) / 10) }
		}
	};
	const flow = runModel(input).series.find((s) => s.key === 'simulated_outflow')!.values;
	input.series.flow_observed_m3s = { startDate: START, values: flow.map((q) => (q / 86_400) * noise.float(0.85, 1.15)) };
	return input;
}

/** The application: Farm two builds a dam on the river, passing inflow up to the EWR (issue #831), and doubles its maize. */
function applicationInput(base: ModelInput): ModelInput {
	return {
		...base,
		model: {
			...base.model,
			nodes: base.model.nodes.map((n) =>
				n.id === 'F2' ? { ...n, pctRunoffToDam: 1, pctUpstreamToDam: 1, damCapacityM3: 1.5e6, damAreaFullM2: 3e5, damReleaseRule: 'passInflow' as const, damReleaseM3Day: null } : n
			),
			cropAreas: base.model.cropAreas.map((a) => (a.nodeId === 'F2' ? { ...a, areaM2: 600_000 } : a))
		}
	};
}

function stored(id: string, input: ModelInput, out: ModelOutput, over: Partial<EvidenceRunInput> = {}): EvidenceRunInput {
	return {
		id,
		label: id,
		engineVersion: '1.30.0',
		runoffModel: 'gr4j',
		startDate: START,
		endDate: out.summary.curtailment!.reportEnd,
		createdAt: '2026-09-01T00:00:00.000Z',
		createdBy: 'Hydrologist',
		trigger: 'manual',
		summary: out.summary,
		inputs: {
			settings: input.settings as never,
			model: input.model,
			series: Object.fromEntries(Object.entries(input.series).map(([k, s]) => [k, { startDate: s!.startDate, length: s!.values.length, valuesSha256: `${k}-sha` }]))
		},
		notes: '',
		notesUpdatedAt: null,
		notesUpdatedBy: null,
		...over
	};
}

// One fixture for the file: the runs, a 40-member ensemble on the declared rule and its paired band.
const base = baseInput();
const app = applicationInput(base);
const baseOut = runModel(base);
const appOut = runModel(app);
const { options } = resolveEnsembleOptions(base, { members: RULE.members, bounds: RULE.bounds, panOffset: RULE.panOffset, thresholds: RULE.thresholds });
const ensemble = runEnsemble(base, { ...options, seed: 4242 });
const pairedRun = runPairedEnsemble(app, ensemble);

const ens = (over: Partial<EvidenceEnsembleInput>): EvidenceEnsembleInput => ({
	id: 'e1',
	runId: 'base',
	baselineId: null,
	status: 'complete',
	seed: 4242,
	members: RULE.members,
	options: { ...options, seed: 4242 },
	createdAt: '2026-09-02T00:00:00.000Z',
	createdBy: 'Hydrologist',
	completedAt: '2026-09-02T00:10:00.000Z',
	accepted: ensemble.members.filter((m) => m.accepted).length,
	summary: summariseEnsemble(ensemble),
	paired: null,
	...over
});
// As the backend recomputes it: with the application's own units (the applicant's supply band).
const PAIRED = ens({ id: 'p1', runId: 'app', baselineId: 'e1', summary: null, paired: summarisePaired(ensemble, pairedRun, { own: ['F2'] }) });

function input(over: Partial<EvidenceInput> = {}): EvidenceInput {
	const b = stored('base', base, baseOut);
	return {
		project: { id: 'proj', name: 'Sandspruit' },
		baseline: b,
		application: {
			...stored('app', app, appOut),
			scenario: {
				id: 'scn',
				name: 'Farm two dam',
				description: 'A 1.5 million m³ dam on Farm two.',
				prompts: { purposeAndNeed: 'Winter storage for 60 ha of citrus.', mitigation: '', monitoring: 'A V-notch weir below the dam, read weekly.' },
				status: 'submitted',
				ownerName: 'Applicant',
				baseRunId: 'base',
				ops: [
					{ op: 'node.set', nodeId: 'F2', field: 'damCapacityM3', value: 1.5e6 },
					{ op: 'cropArea.set', nodeId: 'F2', cropId: 'c', areaM2: 600_000 }
				] as never,
				opsSha256: 'ops-sha',
				ownedNodeIds: ['F2'],
				classified: ['proposal', 'proposal'],
				origin: 'applicant'
			}
		},
		nominations: [{ withdrawn: false, runId: 'base', runLabel: 'base', runoffModel: 'gr4j', engineVersion: '1.30.0', reason: 'Calibrated baseline', nominatedAt: '2026-09-01T12:00:00.000Z', nominatedBy: 'Hydrologist' }],
		publication: { current: { runId: 'base', publishedAt: '2026-09-01T13:00:00.000Z', publishedBy: 'Hydrologist' }, previous: null },
		ensembles: { baseline: [ens({})], paired: [PAIRED] },
		changes: [{ area: 'network', kind: 'changed', subject: 'Farm two', text: 'Farm two: dam capacity 0 → 1 500 000 m³' }],
		history: null,
		applicationRuns: [{ runId: 'app', label: 'app', scenarioName: 'Farm two dam', createdAt: '2026-09-03T00:00:00.000Z', createdBy: 'Applicant' }],
		otherApplications: [],
		otherApplicationsTruncated: false,
		combined: { others: [], unavailable: null, conflicts: [], problems: [], assessment: null, pending: false },
		liability: { methodology: METHODOLOGY, limitations: KNOWN_LIMITATIONS, errata: ENGINE_ERRATA, disclaimerVersion: 'd-1' },
		...over
	};
}

const ids = (r: ReturnType<typeof evidenceReport>) => r.rows.map((x) => x.id);

describe('evidenceReport: an application on the nominated run', () => {
	const r = evidenceReport(input());

	it('passes every refusing and issue-blocking check, and cites the ensemble on the declared rule', () => {
		expect(r.mode).toBe('application');
		expect(r.refused).toBe(false);
		expect(r.checks.filter((c) => !c.passed && c.blocksIssue)).toEqual([]);
		expect(r.issuable).toBe(true);
		expect(r.uncertainty.cited?.id).toBe('e1');
		expect(r.uncertainty.paired?.members).toBeGreaterThan(0);
		expect(r.rules.r1).toBe(summariseEnsemble(ensemble).decisionRule);
		expect(r.rules.r2).toMatch(/percentiles of the difference/);
		expect(r.identity.baseline.nomination?.reason).toBe('Calibrated baseline');
		expect(r.identity.baseline.published).toBe('this');
		expect(r.identity.application?.proposals).toBe(2);
	});

	it('has the fixed page-1 rows, in order, each measure labelled with its basis', () => {
		expect(ids(r).slice(0, 8)).toEqual(['reserve', 'ewrDays', 'shortfall', 'noFlowDays', 'ewrBelowWorks', 'outflowMar', 'applicantSupply', 'registeredUse']);
		expect(r.rows.find((x) => x.id === 'ewrDays')!.basis).toBe(BASIS_PRAGMATIC);
		expect(r.rows[0]!.basis).toMatch(/^Reserve rule table \(Invented test table\)/);
		for (const row of r.rows) expect(row.notAssessed === null || row.notAssessed.length > 10, row.id).toBe(true);
	});

	it('pairs every banded change and counts "worse in k of n" (D-U1, D-U3), never an unpaired difference', () => {
		const days = r.rows.find((x) => x.id === 'ewrDays')!;
		const p = r.uncertainty.paired!;
		expect(days.change!.band).toEqual(p.ewrDaysNotMet);
		expect(days.change!.worse).toEqual({ k: Math.round(p.ewrDaysNotMetWorse! * p.members), n: p.members });
		const reserve = r.rows.find((x) => x.id === 'reserve')!;
		expect(reserve.change!.worse?.n).toBe(p.members);
		expect(reserve.change!.band!.p50).toBeCloseTo(p.reserve[0]!.band.p50! * 100, 9);
		// The applicant's own supply (ER4): the paired band on Σ supplied ÷ Σ demand over its units, in percentage points.
		const own = r.rows.find((x) => x.id === 'applicantSupply')!;
		expect(own.change!.band!.p50).toBeCloseTo(p.ownSupply!.band.p50! * 100, 9);
		expect(own.change!.worse).toEqual({ k: Math.round(p.ownSupply!.worse! * p.members), n: p.members });
	});

	it('gives page 1 the compare page’s numbers for the same pair (G14 parity)', () => {
		const cmp = compareRuns({ engineVersion: '1.30.0', startDate: 'a', endDate: 'b', summary: baseOut.summary }, { engineVersion: '1.30.0', startDate: 'a', endDate: 'b', summary: appOut.summary });
		const days = r.rows.find((x) => x.id === 'ewrDays')!;
		expect(days.baseline).toBe(cmp.catchment.ewrDaysNotMet.a);
		expect(days.application).toBe(cmp.catchment.ewrDaysNotMet.b);
		expect(days.change!.run).toBe(cmp.catchment.ewrDaysNotMet.delta);
		const out = r.rows.find((x) => x.id === 'outflowMar')!;
		expect(out.change!.run! * 1e6).toBeCloseTo(cmp.catchment.meanSimulatedOutflowM3Day.delta! * 365.25, 3);
		const reserve = r.rows.find((x) => x.id === 'reserve')!;
		expect(reserve.change!.run! / 100).toBeCloseTo(cmp.ewrAssurance![0]!.rate.delta!, 12);
		for (const u of r.rows.filter((x) => x.id === 'userSupply' && x.subject)) {
			const f = cmp.farms.find((x) => x.name === u.subject)!;
			expect(u.change!.run! / 100).toBeCloseTo(f.fractionSupplied.delta!, 12);
		}
	});

	it('has the ensemble’s own numbers for the run: the shortfall and outflow match member 0 (the run itself)', () => {
		const ref = summariseEnsemble(ensemble).reference;
		if (!ref) return; // the run failed its own rule on this seed; the flag test covers that case
		expect(r.rows.find((x) => x.id === 'shortfall')!.baseline!).toBeCloseTo(ref.shortfallMm3, 4);
		expect(r.rows.find((x) => x.id === 'outflowMar')!.baseline!).toBeCloseTo(ref.marOutflowMm3, 4);
	});

	it('draws the river per site: months of both runs, lost and gained, the worst month-year', () => {
		expect(r.river).toHaveLength(1);
		const s = r.river[0]!;
		expect(s.key).toBe('outlet');
		expect(s.months.length).toBe(baseOut.summary.ewrAssurance![0]!.months.length);
		expect(s.lost).toBe(s.months.filter((m) => m.metA && m.metB === false).length);
		expect(s.worst).not.toBeNull();
		expect(s.category).toBeNull();
		expect(s.byMonth.map((m) => m.month)).toEqual([10, 11, 12, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
	});

	it('ranks the months where the river loses most by the paired median', () => {
		const med = r.worstMonths.map((m) => m.median);
		expect([...med].sort((x, y) => y - x)).toEqual(med);
		expect(r.worstMonths.length).toBeLessThanOrEqual(3);
		for (const m of r.worstMonths) expect(m.median).toBeGreaterThan(0);
		for (const m of r.improvingMonths) expect(m.median).toBeLessThan(0);
	});

	it('keeps the applicant’s words in Appendix C only (G13)', () => {
		expect(r.applicantStatement?.description).toBe('A 1.5 million m³ dam on Farm two.');
		const page1 = JSON.stringify({ identity: r.identity, flags: r.flags, rows: r.rows, questions: r.questions });
		expect(page1).not.toContain('A 1.5 million m³ dam on Farm two.');
		expect(page1).not.toContain('Winter storage');
		expect(page1).not.toContain('V-notch');
	});

	it('carries every fixed prompt of Appendix C, an unanswered one as empty (evidence-8)', () => {
		expect(r.version).toBe('evidence-26');
		expect(r.applicantStatement?.prompts).toEqual({
			purposeAndNeed: 'Winter storage for 60 ha of citrus.',
			mitigation: '',
			monitoring: 'A V-notch weir below the dam, read weekly.'
		});
		// One answer per prompt, in the prompts' order, and nothing else.
		expect(Object.keys(r.applicantStatement!.prompts!)).toEqual(APPLICANT_PROMPTS.map((p) => p.id));
	});

	describe('the WULA reference on page 1 and A.2 (evidence-26, 294_wula_reference)', () => {
		const withWula = (ops: unknown[], wula: EvidenceScenarioInput['wula'], classified = ['proposal', 'proposal'] as OpClass[], origin: 'applicant' | 'team' = 'applicant') => {
			const i = input();
			return evidenceReport({ ...i, application: { ...i.application!, scenario: { ...i.application!.scenario, ops: ops as never, classified, origin, ...(wula ? { wula } : {}) } } });
		};
		const [dam, crop] = input().application!.scenario.ops;
		const WULA = { number: 'WU/2026/0042', works: [{ ref: 'W1', text: 'A 1.5 million m³ dam on Farm two' }, { ref: 'W2', text: 'A weir on the river' }] };

		it('prints the number and the works, and ties each change to the works it names', () => {
			const r = withWula([{ ...dam, works: 'W1' }, crop], WULA);
			expect(r.version).toBe('evidence-26');
			expect(r.identity.application!.wula).toEqual({ number: 'WU/2026/0042', refs: ['W1', 'W2'], untiedProposals: [1], unknownRefs: [], unmodelled: ['W2'] });
			// The works in words are A.2's alone: page 1 holds none of the applicant's words (G13).
			expect(r.appendix.wulaWorks).toEqual(WULA.works);
			expect(JSON.stringify({ identity: r.identity, flags: r.flags, rows: r.rows, questions: r.questions })).not.toContain('A weir on the river');
			// A.2 reads each op's tag from the op itself.
			expect(r.ops.map((o) => o.op.works)).toEqual(['W1', undefined]);
			expect(r.questions.some((q) => q.startsWith('1 proposal models none of the works the WULA applies for (A.2)'))).toBe(true);
			expect(r.questions.some((q) => q.startsWith('No change models works “W2” (A.2)'))).toBe(true);
		});

		it('asks for nothing when every proposal is tied and every works modelled (positive control)', () => {
			const r = withWula([{ ...dam, works: 'W1' }, { ...crop, works: 'W2' }], WULA);
			expect(r.identity.application!.wula).toMatchObject({ untiedProposals: [], unknownRefs: [], unmodelled: [] });
			expect(r.questions.filter((q) => /WULA|\(A\.2\)/.test(q))).toEqual([]);
		});

		it('holds an application with no reference to it: no number, every proposal untied', () => {
			const r = withWula([dam, crop], undefined);
			expect(r.identity.application!.wula).toEqual({ number: null, refs: [], untiedProposals: [0, 1], unknownRefs: [], unmodelled: [] });
			expect(r.appendix.wulaWorks).toEqual([]);
			expect(r.questions.some((q) => q.startsWith('The WULA application number is not given (page 1)'))).toBe(true);
		});

		it('leaves it out of a team scenario that records none, and prints one that does', () => {
			expect(withWula([dam, crop], undefined, undefined, 'team').identity.application!.wula).toBeNull();
			expect(withWula([dam, crop], WULA, undefined, 'team').identity.application!.wula?.number).toBe('WU/2026/0042');
		});

		it('doesn’t count a baseline assumption as untied', () => {
			const r = withWula([{ ...dam, works: 'W1' }, crop], { number: 'WU/1', works: [WULA.works[0]!] }, ['proposal', 'baseline']);
			expect(r.identity.application!.wula).toMatchObject({ untiedProposals: [], unmodelled: [] });
		});
	});

	describe('the mitigation alternatives on page 1 (evidence-26, 298_scenario_alternatives)', () => {
		// "Smaller dam": the same works at a third of the capacity, run on the same baseline.
		const smaller: ModelInput = {
			...app,
			model: { ...app.model, nodes: app.model.nodes.map((n) => (n.id === 'F2' ? { ...n, damCapacityM3: 0.5e6 } : n)) }
		};
		const smallerOut = runModel(smaller);
		const altScenario = (over: Partial<EvidenceScenarioInput> = {}): EvidenceScenarioInput => ({
			...input().application!.scenario,
			id: 'scn-small',
			name: 'Farm two, smaller dam',
			status: 'draft',
			ops: [{ op: 'node.set', nodeId: 'F2', field: 'damCapacityM3', value: 0.5e6 }] as never,
			opsSha256: 'small-sha',
			classified: ['proposal'],
			...over
		});
		const alt = (label: string, over: Partial<EvidenceScenarioInput> = {}, run: Partial<EvidenceRunInput> = {}, paired: EvidenceEnsembleInput[] = []) => ({
			label,
			run: { ...stored('small', smaller, smallerOut, { createdAt: '2026-09-04T00:00:00.000Z', ...run }), scenario: altScenario(over) },
			paired,
			verified: true
		});
		const cell = (r: ReturnType<typeof evidenceReport>, id: string, i = 0) => r.rows.find((x) => x.id === id)!.alternatives![i]!;

		it('cites none by default: no column, and no cells on the rows (an older document’s shape)', () => {
			expect(r.alternatives).toEqual([]);
			for (const row of r.rows) expect(row).not.toHaveProperty('alternatives');
		});

		it('sets a labelled alternative beside the application on every row, with its own change against the baseline', () => {
			const rr = evidenceReport(input({ alternatives: [alt('Smaller dam')] }));
			expect(rr.alternatives).toHaveLength(1);
			expect(rr.alternatives![0]).toMatchObject({
				label: 'Smaller dam',
				runId: 'small',
				scenarioId: 'scn-small',
				scenarioName: 'Farm two, smaller dam',
				opsSha256: 'small-sha',
				proposals: 1,
				assumptions: 0,
				pairedId: null,
				notAssessed: null
			});
			expect(rr.alternatives![0]!.ops).toEqual([{ index: 0, class: 'proposal', op: { op: 'node.set', nodeId: 'F2', field: 'damCapacityM3', value: 0.5e6 } }]);
			for (const row of rr.rows) expect(row.alternatives, row.id).toHaveLength(1);
			const days = cell(rr, 'ewrDays');
			expect(days.value).toBe(smallerOut.summary.catchment.ewrDaysNotMet);
			expect(days.change!.run).toBe(smallerOut.summary.catchment.ewrDaysNotMet - baseOut.summary.catchment.ewrDaysNotMet);
			// No paired ensemble on the alternative's run: the cell says so, never borrows the application's band.
			expect(days.change!.band).toBeNull();
			expect(days.change!.bandNote).toBe(NO_BAND.noPaired);
			// The application's own column is unchanged by citing one.
			expect(rr.rows.map(({ alternatives: _x, ...row }) => row)).toEqual(r.rows);
			const reserve = cell(rr, 'reserve');
			expect(reserve.value! / 100).toBeCloseTo(smallerOut.summary.ewrAssurance![0]!.overall.rate!, 12);
			// The works rows are read at the application's works, so the two are set side by side.
			expect(rr.rows.filter((x) => x.id === 'ewrBelowWorks').every((x) => x.alternatives!.length === 1)).toBe(true);
			// The combined row is the application's with the others, never an alternative's.
			expect(cell(rr, 'otherApplications')).toEqual({ value: null, change: null, notAssessed: ALTERNATIVE_NOT_COMBINED, note: null });
		});

		it('bands an alternative’s change by its own paired ensemble on the cited one', () => {
			const altPaired = ens({ id: 'p-small', runId: 'small', baselineId: 'e1', summary: null, paired: summarisePaired(ensemble, runPairedEnsemble(smaller, ensemble), { own: ['F2'] }) });
			const rr = evidenceReport(input({ alternatives: [alt('Smaller dam', {}, {}, [altPaired])] }));
			expect(rr.alternatives![0]!.pairedId).toBe('p-small');
			const days = cell(rr, 'ewrDays');
			expect(days.change!.band).toEqual(altPaired.paired!.ewrDaysNotMet);
			// A paired ensemble on another baseline ensemble isn't cited (positive control: the one above is).
			const other = evidenceReport(input({ alternatives: [alt('Smaller dam', {}, {}, [{ ...altPaired, baselineId: 'e-other' }])] }));
			expect(other.alternatives![0]!.pairedId).toBeNull();
		});

		it('reads at most ALTERNATIVES_MAX, in the application’s order', () => {
			const rr = evidenceReport(input({ alternatives: ['A', 'B', 'C', 'D'].map((l) => alt(l)) }));
			expect(ALTERNATIVES_MAX).toBe(3);
			expect(rr.alternatives!.map((x) => x.label)).toEqual(['A', 'B', 'C']);
			for (const row of rr.rows) expect(row.alternatives).toHaveLength(3);
		});

		it('doesn’t assess one on another baseline, and says so', () => {
			const rr = evidenceReport(input({ alternatives: [alt('Elsewhere', { baseRunId: 'other-base' })] }));
			expect(rr.alternatives![0]!.notAssessed).toBe(ALTERNATIVE_OTHER_BASELINE);
			for (const row of rr.rows) expect(row.alternatives![0]).toEqual({ value: null, change: null, notAssessed: ALTERNATIVE_OTHER_BASELINE, note: null });
			expect(rr.questions.some((q) => q.startsWith('Alternative “Elsewhere”: Not assessed'))).toBe(true);
		});

		it('prints no figure from an alternative whose run doesn’t verify (077)', () => {
			const rr = evidenceReport(input({ alternatives: [{ ...alt('Forged'), verified: false }] }));
			expect(rr.alternatives![0]!.notAssessed).toBe(ALTERNATIVE_UNVERIFIED);
			for (const row of rr.rows) expect(row.alternatives![0]).toEqual({ value: null, change: null, notAssessed: ALTERNATIVE_UNVERIFIED, note: null });
		});

		it('asks about an alternative that changes a baseline assumption or ran on another engine, and not about a clean one', () => {
			const clean = evidenceReport(input({ alternatives: [alt('Smaller dam')] }));
			expect(clean.questions.filter((q) => q.startsWith('Alternative'))).toEqual([]);
			const rr = evidenceReport(input({ alternatives: [alt('Wetter', { classified: ['baseline'] }, { engineVersion: '1.29.0' })] }));
			expect(rr.alternatives![0]!.assumptions).toBe(1);
			expect(rr.questions.some((q) => q.startsWith('Alternative “Wetter” changes a baseline assumption (A.2)'))).toBe(true);
			expect(rr.questions.some((q) => q.startsWith('Alternative “Wetter” ran on engine 1.29.0, the application on 1.30.0'))).toBe(true);
		});

		it('lists another unit whose supply only an alternative moves, with the application’s value beside it', () => {
			// An "application" that changes nothing, cited with an alternative whose run takes 5 points of Farm one's supply.
			const i = input();
			const still = { ...i, application: { ...stored('still', base, baseOut), scenario: i.application!.scenario }, ensembles: { baseline: i.ensembles.baseline, paired: [] } };
			const plain = evidenceReport(still);
			expect(plain.rows.filter((x) => x.id === 'userSupply').map((x) => x.subject)).toEqual([null]);
			const takes = { ...baseOut, summary: { ...baseOut.summary, farms: baseOut.summary.farms.map((f) => (f.nodeId === 'F1' ? { ...f, fractionSupplied: f.fractionSupplied - 0.05 } : f)) } };
			const rr = evidenceReport({ ...still, alternatives: [{ label: 'Takes', run: { ...stored('takes', base, takes), scenario: altScenario() }, paired: [], verified: true }] });
			const row = rr.rows.find((x) => x.id === 'userSupply' && x.subject === 'Farm one')!;
			expect(row.application).toBeCloseTo(row.baseline!, 12);
			expect(row.change!.run).toBeCloseTo(0, 12);
			expect(row.note).toMatch(/an alternative moves it/);
			expect(row.alternatives![0]!.change!.run).toBeCloseTo(-5, 9);
			// The application's "no other unit moved" row stays, and the alternative's cell on it is its own.
			expect(rr.rows.filter((x) => x.id === 'userSupply').map((x) => x.subject)).toEqual([null, 'Farm one']);
			expect(rr.rows.find((x) => x.id === 'userSupply' && x.subject === null)!.alternatives![0]!.note).toMatch(/^1 other unit’s supply changed/);
		});

		it('cites none for baseline evidence', () => {
			const rr = evidenceReport(input({ application: null, alternatives: [alt('Smaller dam')] }));
			expect(rr.alternatives).toEqual([]);
			for (const row of rr.rows) expect(row).not.toHaveProperty('alternatives');
		});

		it('reaches the errata of an alternative’s engine', () => {
			const e: Erratum = { id: 'ER-999', keyedOn: 'run', firstAffected: '0.1.0', fixedIn: '0.2.0', severity: 'high', appliesWhen: 'always', summary: 'Invented', source: 'test' };
			const errata = [...ENGINE_ERRATA, e];
			const plain = evidenceReport(input({ liability: { ...input().liability, errata } }));
			expect(plain.verification.errata.map((x) => x.id)).not.toContain('ER-999');
			const rr = evidenceReport(input({ liability: { ...input().liability, errata }, alternatives: [alt('Old', {}, { engineVersion: '0.1.5' })] }));
			expect(rr.verification.errata.map((x) => x.id)).toContain('ER-999');
		});
	});

	it('lists every input series with its hash, and every warning verbatim', () => {
		expect(r.appendix.series.filter((s) => s.run === 'baseline').map((s) => s.kind)).toEqual(Object.keys(base.series).sort());
		expect(r.appendix.warnings.baseline).toEqual(baseOut.summary.warnings);
		expect(r.appendix.warnings.application).toEqual(appOut.summary.warnings);
		expect(r.verification.methodology.sha256).toBe(METHODOLOGY.sha256);
	});

	it('is deterministic: the same input twice, or with its keys in another order, gives the same document', () => {
		const again = evidenceReport(input());
		expect(canonicalJson(again)).toBe(canonicalJson(r));
		const shuffled = JSON.parse(JSON.stringify(input(), (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v)));
		expect(canonicalJson(evidenceReport(shuffled))).toBe(canonicalJson(r));
		// Positive control: a changed input changes it.
		expect(canonicalJson(evidenceReport(input({ changes: [] })))).not.toBe(canonicalJson(r));
	});
});

describe('evidenceChecks: every refusal, each with its positive control', () => {
	const failing = (i: EvidenceInput) => evidenceChecks(i).filter((c) => !c.passed).map((c) => c.id);
	const withApp = (over: Partial<NonNullable<EvidenceInput['application']>>) => {
		const i = input();
		return { ...i, application: { ...i.application!, ...over } };
	};

	it('passes on the good input (the control for every case below)', () => {
		expect(failing(input()).filter((id) => id !== 'coverage')).toEqual([]);
	});

	it('refuses a baseline that isn’t the current nomination, or after a withdrawal', () => {
		const other = input({ nominations: [{ ...input().nominations[0]!, runId: 'other', runLabel: 'Another run' }] });
		expect(failing(other)).toContain('nominated');
		expect(evidenceReport(other).refused).toBe(true);
		const withdrawn = input({ nominations: [...input().nominations, { ...input().nominations[0]!, withdrawn: true, runId: null, nominatedAt: '2026-09-05T00:00:00.000Z' }] });
		expect(evidenceChecks(withdrawn).find((c) => c.id === 'nominated')!.detail).toMatch(/withdrawn/);
		expect(failing(input({ nominations: [] }))).toContain('nominated');
	});

	it('refuses another base, engine, period or runoff model, and a forecast or legacy run', () => {
		const i = input();
		expect(failing(withApp({ scenario: { ...i.application!.scenario, baseRunId: 'older' } }))).toEqual(expect.arrayContaining(['base']));
		expect(failing(withApp({ engineVersion: '1.29.0' }))).toContain('engine');
		expect(failing(withApp({ endDate: '1994-09-30' }))).toContain('period');
		expect(failing(withApp({ runoffModel: 'legacy' }))).toContain('runoffModel');
		expect(failing(withApp({ trigger: 'forecast' }))).toContain('notForecast');
		expect(failing(input({ baseline: { ...i.baseline, runoffModel: 'legacy' } }))).toContain('notLegacy');
		for (const bad of [withApp({ engineVersion: '1.29.0' }), withApp({ trigger: 'forecast' })]) expect(evidenceReport(bad).refused).toBe(true);
	});

	it('previews a baseline-assumption change with the red banner, but never issues it (G3)', () => {
		const i = input();
		const r = evidenceReport(withApp({ scenario: { ...i.application!.scenario, classified: ['proposal', 'baseline'] } }));
		expect(r.refused).toBe(false);
		expect(r.assumptionsChanged).toBe(true);
		expect(r.issuable).toBe(false);
		expect(r.flags[0]).toMatchObject({ id: 'assumptions', level: 'red' });
		expect(r.ops.map((o) => o.class)).toEqual(['proposal', 'baseline']);
	});
});

describe('licensing checks on the river abstraction (issue #54, #90 Q15 and Q16, evidence-10)', () => {
	type Model = EvidenceRunInput['inputs']['model'];
	type Scn = NonNullable<EvidenceInput['application']>['scenario'];
	const check = (i: EvidenceInput, id: string) => evidenceChecks(i).find((c) => c.id === id);
	/** The fixture with its two stored models edited, and the application's ops (all proposals unless classified). */
	const withModels = (edit: { base?: (m: Model) => Model; app?: (m: Model) => Model; ops?: ScenarioOp[]; classified?: Scn['classified'] }) => {
		const i = input();
		const a = i.application!;
		const ops = edit.ops ?? a.scenario.ops;
		return {
			...i,
			baseline: { ...i.baseline, inputs: { ...i.baseline.inputs, model: (edit.base ?? ((m) => m))(i.baseline.inputs.model) } },
			application: {
				...a,
				inputs: { ...a.inputs, model: (edit.app ?? ((m) => m))(a.inputs.model) },
				scenario: { ...a.scenario, ops, classified: edit.classified ?? ops.map(() => 'proposal' as const) }
			}
		};
	};
	const setNode = (id: string, over: Partial<NetworkNode>) => (m: Model): Model => ({ ...m, nodes: m.nodes.map((n) => (n.id === id ? { ...n, ...over } : n)) });
	const addNode = (n: NetworkNode) => (m: Model): Model => ({ ...m, nodes: [...m.nodes, n] });
	const both = (f: (m: Model) => Model) => ({ base: f, app: f });
	const town = node({ id: 'T', name: 'Town', kind: 'user', downstreamNodeId: 'G', userDemandM3Day: new Array(12).fill(800) });
	const offtake = (over: Partial<import('../project').Transfer> = {}): import('../project').Transfer => ({
		id: 'OT',
		fromNodeId: 'F2',
		toNodeId: 'F1',
		months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
		maxRateM3s: 0.05,
		dailyCapM3: null,
		minStoragePct: 0,
		enabled: true,
		priority: 1,
		source: 'river',
		...over
	});
	const withOfftake = (t: import('../project').Transfer) => (m: Model): Model => ({ ...m, transfers: [...m.transfers, t] });

	it('passes both on the fixture (positive control): no unit pumps from the river, and the application’s dam on the river passes inflow', () => {
		expect(check(input(), 'pumpCapacity')).toMatchObject({ passed: true, blocksIssue: true, refuses: false, fix: null });
		// The dam on the river is bounded by the dam, not a pump: still no river pump in either run.
		expect(check(input(), 'pumpCapacity')!.detail).toMatch(/^No unit, other water user or off-take takes from the river in either run/);
		expect(check(input(), 'protectsEwr')).toMatchObject({
			passed: true,
			blocksIssue: true,
			refuses: false,
			detail: 'Farm two’s dam on the river (what it catches) leaves the EWR, or a hands-off flow, in the river before taking anything, in every month it takes.'
		});
	});

	it('stops an application whose new dam on the river releases nothing (issue #831): what it catches is a take; pass inflow passes', () => {
		const ops: ScenarioOp[] = [{ op: 'node.set', nodeId: 'F2', field: 'damCapacityM3', value: 1.5e6 }];
		for (const release of [{ damReleaseRule: 'none' as const }, { damReleaseRule: 'fixed' as const, damReleaseM3Day: new Array(12).fill(500) }, { damReleaseRule: 'none' as const, handsOffEwr: true }]) {
			const open = withModels({ app: setNode('F2', release), ops });
			const c = check(open, 'protectsEwr')!;
			expect(c.passed).toBe(false);
			expect(c.detail).toMatch(/^Farm two’s dam on the river \(what it catches\) keeps neither the EWR nor a hands-off flow/);
			expect(c.fix).toMatch(/give it the Pass inflow release rule \(Network › the unit › Dam survey and releases\)/);
			expect(check(open, 'pumpCapacity')!.passed).toBe(true);
			expect(evidenceReport(open).issuable).toBe(false);
		}
		// Positive controls: a pass-inflow release with amounts in every month, or the dam off the river.
		expect(check(withModels({ app: setNode('F2', { damReleaseM3Day: new Array(12).fill(500) }), ops }), 'protectsEwr')!.passed).toBe(true);
		expect(check(withModels({ app: setNode('F2', { damReleaseRule: 'none', pctUpstreamToDam: 0 }), ops }), 'protectsEwr')!.passed).toBe(true);
		// The baseline's own dam on the river, untouched by a proposal, is current use: not judged.
		const theirs = withModels({ ...both(setNode('F1', { pctUpstreamToDam: 1, damCapacityM3: 1e5 })), ops: [] });
		expect(check(theirs, 'protectsEwr')!.passed).toBe(true);
	});

	it('stops issue on a river pump with no capacity in the baseline, naming it; a capacity passes', () => {
		const open = withModels(both(setNode('F1', { supplyRule: 'riverFirst', pumpCapacityM3Day: null })));
		const c = check(open, 'pumpCapacity')!;
		expect(c.passed).toBe(false);
		expect(c.detail).toBe('Both runs: Farm one’s river pump. With no capacity, only the river’s flow limits what it takes.');
		// Only the baseline's (the application gives it a capacity): named as the baseline's.
		const baseOnly = withModels({ base: setNode('F1', { supplyRule: 'riverFirst' }), app: setNode('F1', { supplyRule: 'riverFirst', pumpCapacityM3Day: 900 }) });
		expect(check(baseOnly, 'pumpCapacity')!.detail).toBe('The baseline: Farm one’s river pump. With no capacity, only the river’s flow limits what it takes.');
		expect(c.fix).toBe('Enter the river pump’s capacity (Network › the unit › Supply, pumps × m³/h), then run the model again and nominate the new run, and run the application on it.');
		const r = evidenceReport(open);
		expect(r.refused).toBe(false);
		expect(r.issuable).toBe(false);
		expect(r.questions.some((q) => q.startsWith('Every river pump has a capacity:'))).toBe(true);
		for (const rule of ['trigger', 'runOfRiver'] as const) expect(check(withModels(both(setNode('F1', { supplyRule: rule }))), 'pumpCapacity')!.passed).toBe(false);
		// The control: a capacity (and 0, no river pump) bounds it; dam only never pumps.
		const capped = withModels(both(setNode('F1', { supplyRule: 'riverFirst', pumpCapacityM3Day: 2400 })));
		expect(check(capped, 'pumpCapacity')!.passed).toBe(true);
		expect(check(capped, 'pumpCapacity')!.detail).toMatch(/^Every river pump, other water user and off-take in both runs has a capacity/);
		expect(evidenceReport(capped).issuable).toBe(true);
		expect(check(withModels(both(setNode('F1', { supplyRule: 'riverFirst', pumpCapacityM3Day: 0 }))), 'pumpCapacity')!.passed).toBe(true);
		expect(check(withModels(both(setNode('F1', { supplyRule: 'damFirst', pumpCapacityM3Day: null }))), 'pumpCapacity')!.passed).toBe(true);
		// A capacity the run reads as no limit (not a size ≥ 0) is none.
		expect(check(withModels(both(setNode('F1', { supplyRule: 'riverFirst', pumpCapacityM3Day: -1 }))), 'pumpCapacity')!.passed).toBe(false);
	});

	it('stops issue on an other water user with demand and no pump, in either run; a pump, or no demand, passes', () => {
		const base = withModels(both(addNode(town)));
		expect(check(base, 'pumpCapacity')!.detail).toBe('Both runs: Town (other water user). With no capacity, only the river’s flow limits what it takes.');
		const two = withModels({ ...both(addNode(town)), app: (m) => addNode(town)(setNode('F1', { supplyRule: 'riverFirst' })(m)) });
		expect(check(two, 'pumpCapacity')!.detail).toBe('Both runs: Town (other water user); the application: Farm one’s river pump. With no capacity, only the river’s flow limits what they take.');
		// Only the application's (a user it adds): the fix is the scenario's.
		const app = withModels({ app: addNode(town) });
		expect(check(app, 'pumpCapacity')).toMatchObject({ passed: false, detail: 'The application: Town (other water user). With no capacity, only the river’s flow limits what it takes.' });
		expect(check(app, 'pumpCapacity')!.fix).toBe('Enter the other water user’s pump capacity (Network › the user), then run the application again (in the scenario, for the application’s own units).');
		expect(check(withModels(both(addNode({ ...town, pumpCapacityM3Day: 1000 }))), 'pumpCapacity')!.passed).toBe(true);
		expect(check(withModels(both(addNode({ ...town, userDemandM3Day: null }))), 'pumpCapacity')!.passed).toBe(true);
	});

	it('stops issue on a unit with no dam irrigated straight from the upstream river, but not one without demand', () => {
		const damless = withModels(both(setNode('F1', { pctUpstreamToDam: 1 })));
		expect(check(damless, 'pumpCapacity')!.detail).toMatch(/^Both runs: Farm one \(no dam: irrigated straight from the river\)\. /);
		const noCrops = (m: Model): Model => ({ ...setNode('F1', { pctUpstreamToDam: 1 })(m), cropAreas: m.cropAreas.filter((a) => a.nodeId !== 'F1') });
		expect(check(withModels(both(noCrops)), 'pumpCapacity')!.passed).toBe(true);
		// With a dam, the upstream share is the on-channel dam catching its inflow, not a take.
		expect(check(withModels(both(setNode('F1', { pctUpstreamToDam: 1, damCapacityM3: 1e5 }))), 'pumpCapacity')!.passed).toBe(true);
	});

	it('counts a river off-take as bounded by its rate, and a disabled one as nothing', () => {
		const ot = withModels(both(withOfftake(offtake())));
		expect(check(ot, 'pumpCapacity')!.passed).toBe(true);
		expect(check(ot, 'pumpCapacity')!.detail).toMatch(/^Every river pump/);
		expect(check(withModels(both(withOfftake(offtake({ enabled: false })))), 'pumpCapacity')!.detail).toMatch(/^No unit/);
	});

	it('names an off-take whose rate isn’t a number as unbounded, unless its daily cap holds it, and joins the fixes for each kind', () => {
		const open = withModels(both(withOfftake(offtake({ maxRateM3s: Number.POSITIVE_INFINITY }))));
		const c = check(open, 'pumpCapacity')!;
		expect(c.detail).toBe('Both runs: the off-take Farm two → Farm one. With no capacity, only the river’s flow limits what it takes.');
		expect(check(withModels(both(withOfftake(offtake({ maxRateM3s: Number.POSITIVE_INFINITY, dailyCapM3: 4000 })))), 'pumpCapacity')!.passed).toBe(true);
		const mixed = withModels(both((m) => withOfftake(offtake({ maxRateM3s: Number.POSITIVE_INFINITY }))(addNode(town)(setNode('F1', { pctUpstreamToDam: 1 })(m)))));
		expect(check(mixed, 'pumpCapacity')!.fix).toBe(
			'Give a unit without a dam the run of river supply rule, with a pump capacity; enter the other water user’s pump capacity (Network › the user); give the off-take a rate that is a number (Transfers), then run the model again and nominate the new run, and run the application on it.'
		);
	});

	it('names a river-first unit with no dam twice: its capped pump passes, the river routed to its absent dam doesn’t', () => {
		const i = withModels(both(setNode('F1', { supplyRule: 'riverFirst', pumpCapacityM3Day: 900, pctUpstreamToDam: 1 })));
		expect(check(i, 'pumpCapacity')!.detail).toBe('Both runs: Farm one (no dam: irrigated straight from the river). With no capacity, only the river’s flow limits what it takes.');
	});

	it('applies the capacity check to baseline evidence too', () => {
		const i = withModels(both(setNode('F1', { supplyRule: 'runOfRiver' })));
		const r = evidenceReport({ ...i, application: null });
		expect(r.checks.find((c) => c.id === 'pumpCapacity')).toMatchObject({ passed: false, detail: 'The run: Farm one’s river pump. With no capacity, only the river’s flow limits what it takes.' });
		expect(r.checks.find((c) => c.id === 'pumpCapacity')!.fix).not.toMatch(/application/);
		expect(r.checks.some((c) => c.id === 'protectsEwr')).toBe(false);
		expect(r.issuable).toBe(false);
	});

	it('stops an application whose own new river pump keeps neither a hands-off flow nor the EWR; either passes', () => {
		const pump: ScenarioOp[] = [
			{ op: 'node.set', nodeId: 'F2', field: 'supplyRule', value: 'runOfRiver' },
			{ op: 'node.set', nodeId: 'F2', field: 'pumpCapacityM3Day', value: 1200 }
		];
		const open = withModels({ app: setNode('F2', { supplyRule: 'runOfRiver', pumpCapacityM3Day: 1200, damCapacityM3: 0 }), ops: pump });
		const c = check(open, 'protectsEwr')!;
		expect(c.passed).toBe(false);
		expect(c.detail).toMatch(/^Farm two’s river pump keeps neither the EWR nor a hands-off flow in every month it takes, so on a dry day it can take the river below its Reserve\./);
		expect(c.fix).toMatch(/^In the scenario, give each one a hands-off flow in every month it takes, or keep the EWR/);
		expect(c.fix).not.toMatch(/other water user/);
		expect(check(open, 'pumpCapacity')!.passed).toBe(true);
		expect(evidenceReport(open).issuable).toBe(false);
		for (const keep of [{ handsOffEwr: true }, { handsOffM3Day: new Array(12).fill(500) }]) {
			const ok = withModels({ app: setNode('F2', { supplyRule: 'runOfRiver', pumpCapacityM3Day: 1200, damCapacityM3: 0, ...keep }), ops: pump });
			expect(check(ok, 'protectsEwr')).toMatchObject({ passed: true, detail: 'Farm two’s river pump leaves the EWR, or a hands-off flow, in the river before taking anything, in every month it takes.' });
		}
		// A hands-off flow of 0 in every month is none (model.md §2.7h), and one month's leaves the other eleven open.
		for (const handsOffM3Day of [new Array(12).fill(0), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 500]]) {
			const part = withModels({ app: setNode('F2', { supplyRule: 'runOfRiver', pumpCapacityM3Day: 1200, damCapacityM3: 0, handsOffM3Day }), ops: pump });
			expect(check(part, 'protectsEwr')!.passed).toBe(false);
		}
	});

	it('judges a new unit the application adds by its pump’s protection, and words two open takes in the plural', () => {
		const farm = node({ id: 'N', name: 'New farm', downstreamNodeId: 'G', supplyRule: 'runOfRiver', pumpCapacityM3Day: 600 });
		const crop = (m: Model): Model => ({ ...m, cropAreas: [...m.cropAreas, { nodeId: 'N', cropId: 'c', areaM2: 100_000 }] });
		const ops: ScenarioOp[] = [{ op: 'node.add', node: farm }, { op: 'cropArea.set', nodeId: 'N', cropId: 'c', areaM2: 100_000 }];
		expect(check(withModels({ app: (m) => crop(addNode(farm)(m)), ops }), 'protectsEwr')!.passed).toBe(false);
		expect(check(withModels({ app: (m) => crop(addNode({ ...farm, handsOffEwr: true })(m)), ops }), 'protectsEwr')!.passed).toBe(true);
		// Two open takes on the applicant's units, one ops each: both named, the plural wording.
		const both2: ScenarioOp[] = [...ops, { op: 'transfer.add', transfer: offtake() }];
		const c = check(withModels({ app: (m) => withOfftake(offtake())(crop(addNode(farm)(m))), ops: both2 }), 'protectsEwr')!;
		expect(c.detail).toMatch(/^New farm’s river pump, the off-take Farm two → Farm one keep neither the EWR nor a hands-off flow in every month they take, so on a dry day they can take the river below its Reserve\./);
		// One open of two: only the open one is named.
		const one = check(withModels({ app: (m) => withOfftake(offtake({ handsOffEwr: true }))(crop(addNode(farm)(m))), ops: both2 }), 'protectsEwr')!;
		expect(one.detail).toMatch(/^New farm’s river pump keeps neither/);
		const fine = check(withModels({ app: (m) => withOfftake(offtake({ handsOffEwr: true }))(crop(addNode({ ...farm, handsOffEwr: true })(m))), ops: both2 }), 'protectsEwr')!;
		expect(fine.detail).toBe('New farm’s river pump, the off-take Farm two → Farm one each leave the EWR, or a hands-off flow, in the river before taking anything, in every month they take.');
	});

	it('judges more of the applicant’s existing river take (a crop area on a unit that pumps), and River to dam', () => {
		// No release on its dam (the fixture's application passes inflow, which would protect the pump).
		const pumps = both(setNode('F2', { supplyRule: 'riverFirst', pumpCapacityM3Day: 1200, damReleaseRule: 'none' }));
		const more = withModels({ ...pumps, ops: [{ op: 'cropArea.set', nodeId: 'F2', cropId: 'c', areaM2: 600_000 }] });
		expect(check(more, 'protectsEwr')!.passed).toBe(false);
		const divert = withModels({ app: setNode('F2', { damCapacityM3: 1e5, pctUpstreamToDam: 0, divertCapacityM3Day: 3000 }), ops: [{ op: 'node.set', nodeId: 'F2', field: 'divertCapacityM3Day', value: 3000 }] });
		expect(check(divert, 'protectsEwr')!.detail).toMatch(/^Farm two’s River to dam keeps neither/);
		// A renamed unit changes no take.
		expect(check(withModels({ ...pumps, ops: [{ op: 'node.set', nodeId: 'F2', field: 'name', value: 'Farm 2' }] }), 'protectsEwr')!.passed).toBe(true);
	});

	it('leaves the baseline’s existing users alone: another unit’s unprotected pump, untouched by a proposal, passes', () => {
		const i = withModels(both(setNode('F1', { supplyRule: 'riverFirst', pumpCapacityM3Day: 2400 })));
		expect(check(i, 'protectsEwr')).toMatchObject({ passed: true });
		// And an op on another's unit is a baseline assumption (its own check stops it), never judged here.
		const theirs = withModels({ ...both(setNode('F1', { supplyRule: 'riverFirst', pumpCapacityM3Day: 2400 })), ops: [{ op: 'cropArea.set', nodeId: 'F1', cropId: 'c', areaM2: 500_000 }], classified: ['baseline'] });
		expect(check(theirs, 'protectsEwr')!.passed).toBe(true);
		expect(check(theirs, 'assumptions')!.passed).toBe(false);
	});

	it('judges an off-take the application adds by its own hands-off flow, not its source unit’s', () => {
		const ops: ScenarioOp[] = [{ op: 'transfer.add', transfer: offtake() }];
		const open = withModels({ app: withOfftake(offtake()), ops });
		expect(check(open, 'protectsEwr')!.detail).toMatch(/^the off-take Farm two → Farm one keeps neither/);
		// The source unit's hands-off flow binds its own pump, not the off-take (model.md §2.7h).
		expect(check(withModels({ app: (m) => withOfftake(offtake())(setNode('F2', { handsOffEwr: true })(m)), ops }), 'protectsEwr')!.passed).toBe(false);
		expect(check(withModels({ app: withOfftake(offtake({ handsOffM3Day: 400 })), ops }), 'protectsEwr')!.passed).toBe(true);
		expect(check(withModels({ app: withOfftake(offtake({ handsOffEwr: true })), ops }), 'protectsEwr')!.passed).toBe(true);
		// A dam transfer isn't the river.
		expect(check(withModels({ app: withOfftake(offtake({ source: 'dam' })), ops }), 'protectsEwr')!.passed).toBe(true);
	});

	it('stops an application that adds an other water user, which can’t keep a hands-off flow, and says how to model it', () => {
		const added = { ...town, pumpCapacityM3Day: 1000 };
		const c = check(withModels({ app: addNode(added), ops: [{ op: 'node.add', node: added }] }), 'protectsEwr')!;
		expect(c.passed).toBe(false);
		expect(c.detail).toMatch(/^Town \(other water user\) keeps neither/);
		expect(c.fix).toMatch(/An other water user can’t keep one in the model: model the new take as a unit that pumps from the river, with a pump capacity and a hands-off flow\.$/);
	});
});

describe('the cited ensemble (G4) and the declared rule (ER3)', () => {
	it('cites the first complete ensemble on the declared rule, and lists every start', () => {
		const later = ens({ id: 'e2', seed: 99, createdAt: '2026-09-04T00:00:00.000Z' });
		const offRule = ens({ id: 'e3', options: { ...options, seed: 7, thresholds: { ...options.thresholds, minSkill: 0.1 } }, createdAt: '2026-09-01T06:00:00.000Z' });
		const started = ens({ id: 'e0', status: 'started', summary: null, accepted: null, completedAt: null, createdAt: '2026-08-30T00:00:00.000Z' });
		const rows = [later, offRule, ens({}), started];
		expect(citedEnsemble(rows, RULE)?.id).toBe('e1');
		const r = evidenceReport(input({ ensembles: { baseline: rows, paired: [PAIRED] } }));
		// Newest first; the off-rule one says how it departs.
		expect(r.uncertainty.ledger.map((e) => e.id)).toEqual(['e2', 'e1', 'e3', 'e0']);
		expect(r.uncertainty.ledger.find((e) => e.id === 'e3')!.departsFromDeclared).toEqual([{ label: 'Lowest skill kept', a: '0.3', b: '0.1' }]);
		expect(r.uncertainty.ledger.filter((e) => e.cited).map((e) => e.id)).toEqual(['e1']);
		// Control: without e1, the next one on the rule is cited, never the off-rule one.
		expect(citedEnsemble([later, offRule, started], RULE)?.id).toBe('e2');
		expect(citedEnsemble([offRule, started], RULE)).toBeNull();
	});

	it('doesn’t cite an ensemble started through the API with fewer rain sources or records than the rule’s (ER-38)', () => {
		const scope = declaredRuleScope(base, RULE)!;
		expect(scope).toEqual({ rainSources: options.rainSources, records: options.records });
		// The fixture offers more than one of something to narrow, or the test proves nothing.
		expect(scope.rainSources.length + scope.records.length).toBeGreaterThan(2);
		const narrow = resolveEnsembleOptions(base, { ...declaredRuleRequest(RULE), rainSources: [scope.rainSources[0]!], records: [scope.records[0]!] }).options;
		const narrower = ens({ id: 'e0', options: { ...narrow, seed: 11 }, createdAt: '2026-09-01T00:00:00.000Z' });
		const rows = [ens({}), narrower];
		// Before ER-38 the narrower one, being older, was cited; without the scope it still is (a caller that can't load the run).
		expect(citedEnsemble(rows, RULE)?.id).toBe('e0');
		expect(citedEnsemble(rows, RULE, scope)?.id).toBe('e1');
		const r = evidenceReport(input({ ensembles: { baseline: rows, paired: [PAIRED] }, declaredScope: scope }));
		expect(r.uncertainty.ledger.filter((e) => e.cited).map((e) => e.id)).toEqual(['e1']);
		expect(r.uncertainty.ledger.find((e) => e.id === 'e0')!.departsFromDeclared.map((d) => d.label)).toEqual(
			[scope.rainSources.length > 1 ? 'Rain sources' : null, scope.records.length > 1 ? 'Observed records' : null].filter(Boolean)
		);
		// Control: the rule's own ensemble departs in nothing.
		expect(r.uncertainty.ledger.find((e) => e.id === 'e1')!.departsFromDeclared).toEqual([]);
		// Alone, the narrower one is never cited.
		expect(citedEnsemble([narrower], RULE, scope)).toBeNull();
	});

	it('cites no ensemble when the declared rule can’t be checked on the baseline (its inputs no longer load), and says why (ER-38)', () => {
		const rows = [ens({})];
		// Positive control: with the scope worked out, the rule's own ensemble is cited.
		expect(evidenceReport(input({ ensembles: { baseline: rows, paired: [PAIRED] }, declaredScope: declaredRuleScope(base, RULE) })).uncertainty.cited?.id).toBe('e1');
		const why = 'its inputs no longer load: the series changed since the run';
		const blocked = input({ ensembles: { baseline: rows, paired: [PAIRED] }, declaredScope: null, declaredScopeUnavailable: why });
		const r = evidenceReport(blocked);
		expect(r.uncertainty.cited).toBeNull();
		expect(r.uncertainty.ledger.every((e) => !e.cited)).toBe(true);
		const c = r.checks.find((x) => x.id === 'citedEnsemble')!;
		expect(c.passed).toBe(false);
		expect(c.detail).toBe(`The declared rule can’t be checked on the baseline (${why}), so no ensemble is cited.`);
		expect(c.fix).toMatch(/^The baseline run’s inputs no longer load as it ran: run the model again/);
		expect(evidenceChecks(blocked).find((x) => x.id === 'citedEnsemble')!.passed).toBe(false);
	});

	it('without a declared rule: nothing is cited, no change carries a band, and the report can’t be issued', () => {
		const i = input();
		const r = evidenceReport(input({ baseline: { ...i.baseline, inputs: { ...i.baseline.inputs, settings: { ...i.baseline.inputs.settings, evidenceUncertaintyRule: null } } } }));
		expect(r.uncertainty.cited).toBeNull();
		expect(r.rows.find((x) => x.id === 'ewrDays')!.change!.bandNote).toBe(NO_BAND.notDeclared);
		expect(r.flags.map((f) => f.id)).toContain('noRule');
		expect(r.issuable).toBe(false);
		expect(r.refused).toBe(false);
	});

	it('without a paired band: the change is the run’s own difference, labelled "no band"', () => {
		const r = evidenceReport(input({ ensembles: { baseline: [ens({})], paired: [] } }));
		const days = r.rows.find((x) => x.id === 'ewrDays')!;
		expect(days.change!.band).toBeNull();
		expect(days.change!.bandNote).toBe(NO_BAND.noPaired);
		expect(days.change!.run).toBe(appOut.summary.catchment.ewrDaysNotMet - baseOut.summary.catchment.ewrDaysNotMet);
		expect(r.checks.find((c) => c.id === 'pairedBand')!.passed).toBe(false);
		expect(r.byMonth).toBeNull();
	});
});

describe('absence is printed, never omitted (rule 3, G6, G16)', () => {
	it('a project with no Reserve rule table keeps the Reserve row as "Not assessed", and flags it', () => {
		const b0 = baseInput({ reserve: false });
		const r = evidenceReport(input({ baseline: stored('base', b0, runModel(b0)), ensembles: { baseline: [], paired: [] } }));
		const reserve = r.rows.find((x) => x.id === 'reserve')!;
		expect(reserve.notAssessed).toMatch(/^Not assessed: no EWR site has a Reserve rule table/);
		expect(r.flags.map((f) => f.id)).toContain('noReserve');
		expect(r.river).toEqual([]);
	});

	it('an EWR set to 0 is a red flag', () => {
		const i = input();
		const settings = { ...i.baseline.inputs.settings, ewrPragmaticM3PerDay: new Array(12).fill(0) as never };
		const r = evidenceReport(input({ baseline: { ...i.baseline, inputs: { ...i.baseline.inputs, settings } } }));
		expect(r.flags.find((f) => f.id === 'ewrZero')?.level).toBe('red');
		// Control: the good input has no such flag.
		expect(evidenceReport(i).flags.map((f) => f.id)).not.toContain('ewrZero');
	});

	it('with the daily EWR from the DRM TAB file (engine ≥ 1.77.0), the TAB flows decide it, not the pragmatic EWR', () => {
		const i = input();
		const flag = (tab: number[], pragmatic: number) => {
			const ewrDailySource = { method: 'tab', scaling: 'area', tableMarMm3: null, tableAreaKm2: 10, tabM3s: tab, naturalPctM3s: null, reservePctM3s: null };
			const settings = { ...i.baseline.inputs.settings, ewrPragmaticM3PerDay: new Array(12).fill(pragmatic) as never, ewrDailySource: ewrDailySource as never };
			return evidenceReport(input({ baseline: { ...i.baseline, inputs: { ...i.baseline.inputs, settings } } })).flags.map((f) => f.id);
		};
		expect(flag(new Array(12).fill(0), 1000)).toContain('ewrZero');
		expect(flag(new Array(12).fill(0.1), 0)).not.toContain('ewrZero');
	});

	it('a run whose daily EWR scale factor came out 0 is flagged too: it asked for 0 every day', () => {
		const i = input();
		const summary = { ...i.baseline.summary, catchment: { ...i.baseline.summary.catchment, outletEwr: { method: 'tab' as const, scaling: 'mar' as const, scale: 0, modelMarMm3: 0, tableMarMm3: 10 } } };
		expect(evidenceReport(input({ baseline: { ...i.baseline, summary } })).flags.map((f) => f.id)).toContain('ewrZero');
	});

	it('orders the flags red, then caution, then counts', () => {
		const order = { red: 0, caution: 1, count: 2 };
		const levels = evidenceReport(input()).flags.map((f) => order[f.level]);
		expect([...levels].sort((x, y) => x - y)).toEqual(levels);
	});
});

describe('the outlet EWR rows name the daily EWR the runs were judged by (ER-46)', () => {
	// A run whose daily outlet EWR came from the Desktop Reserve Model (settings.ewrDailySource, §2.9f) was
	// judged by that requirement, not the pragmatic EWR, so the basis must not say "Pragmatic EWR".
	const withDaily = (run: EvidenceRunInput, info: NonNullable<EvidenceRunInput['summary']['catchment']['outletEwr']>): EvidenceRunInput => ({
		...run,
		summary: { ...run.summary, catchment: { ...run.summary.catchment, outletEwr: info } }
	});
	const pct = { method: 'percentile' as const, scaling: 'mar' as const, scale: 0.5, modelMarMm3: 5, tableMarMm3: 10 };

	it('says the DRM percentile tables, on the days and shortfall rows and the site rows below works', () => {
		const i = input();
		const r = evidenceReport({ ...i, baseline: withDaily(i.baseline, pct), application: { ...i.application!, ...withDaily(i.application!, pct) } });
		for (const id of ['ewrDays', 'shortfall']) {
			const basis = r.rows.find((x) => x.id === id)!.basis;
			expect(basis, id).not.toMatch(/pragmatic/i);
			expect(basis, id).toMatch(/Desktop Reserve Model percentile tables \(total Reserve flows\)/);
		}
		for (const row of r.rows.filter((x) => x.id === 'ewrBelowWorks' && x.basis)) expect(row.basis).not.toMatch(/pragmatic/i);
		expect(r.servedWhileFailing.sites.length).toBeGreaterThan(0);
		// § 4's served-while-failing sites name it too, and the combined row's basis no longer says pragmatic.
		for (const site of r.servedWhileFailing.sites.filter((x) => x.isOutlet || x.basis !== 'the Reserve rule table’s daily requirement'))
			expect(site.basis).toBe('the daily EWR from the Desktop Reserve Model percentile tables (total Reserve flows)');
		expect(COMBINED_BASIS).not.toMatch(/pragmatic EWR at the outlet/);
	});

	it('says the TAB flows, and the flows without high flows', () => {
		const i = input();
		const tab = evidenceReport({ ...i, baseline: withDaily(i.baseline, { method: 'tab', scaling: 'area', scale: 0.2, modelAreaKm2: 2, tableAreaKm2: 10 }) });
		expect(tab.rows.find((x) => x.id === 'ewrDays')!.basis).toMatch(/Desktop Reserve Model TAB monthly flows/);
		const low = evidenceReport({ ...i, baseline: withDaily(i.baseline, { ...pct, reserveTable: 'withoutHighFlows' }) });
		expect(low.rows.find((x) => x.id === 'ewrDays')!.basis).toMatch(/Reserve flows without high flows/);
	});

	it('keeps the pragmatic basis for a run without a daily source (the positive control)', () => {
		expect(evidenceReport(input()).rows.find((x) => x.id === 'ewrDays')!.basis).toBe(BASIS_PRAGMATIC);
	});
});

describe('both impact bases (evidence-14, licensing build item 8)', () => {
	it('says the full-authorised-use board is not built until the backend gives one, and has none for baseline evidence', () => {
		expect(evidenceReport(input()).licenceImpactAuthorised).toEqual({ status: 'notBuilt', detail: null, board: null, mix: null, builtAt: null, engineVersion: null });
		expect(evidenceReport(input({ application: null })).licenceImpactAuthorised).toBeNull();
	});

	it('carries the board the backend built over the full-allocation pair, a copy of it', () => {
		const board = evidenceReport(input()).licenceImpact!;
		const authorisedImpact = {
			status: 'ok' as const,
			detail: null,
			board,
			mix: { rows: [{ authorisation: 'licence' as const, volumeM3PerYear: 50, entitlement: true }], entitlementM3PerYear: 50, totalM3PerYear: 50 },
			builtAt: '2026-10-01T08:00:00.000Z',
			engineVersion: '1.60.0'
		};
		const i = input({ authorisedImpact });
		const r = evidenceReport(i);
		expect(r.licenceImpactAuthorised).toEqual(authorisedImpact);
		authorisedImpact.mix.rows[0]!.volumeM3PerYear = 1;
		expect(r.licenceImpactAuthorised!.mix).toMatchObject({ rows: [{ volumeM3PerYear: 50 }] });
		// The modelled-use board is still there, second.
		expect(r.licenceImpact).toEqual(board);
	});
});

describe('the responsible authority (evidence-13, 163_licensing_authority)', () => {
	const authority = { name: 'Breede-Olifants CMA', kind: 'cma' as const, office: 'Worcester' };
	const endorsement = { endorsedAt: '2026-09-02T09:00:00.000Z', endorsedBy: 'CMA assessor', note: 'Accepted as the 2026 baseline.' };

	it('names the authority in the identity block and prints its endorsement of the baseline', () => {
		const r = evidenceReport(input({ authority, baselineEndorsement: endorsement }));
		expect(r.identity.authority).toEqual(authority);
		expect(r.identity.baseline.endorsement).toEqual(endorsement);
		expect(r.flags.map((f) => f.id)).not.toContain('notEndorsed');
	});

	it('flags a baseline the authority hasn’t endorsed, and says no authority when the project names none', () => {
		const r = evidenceReport(input());
		expect(r.identity.authority).toBeNull();
		expect(r.identity.baseline.endorsement).toBeNull();
		const flag = r.flags.find((f) => f.id === 'notEndorsed');
		expect(flag).toMatchObject({ level: 'caution', text: NOT_ENDORSED });
		expect(NOT_ENDORSED).toBe('Baseline not endorsed by the responsible authority.');
		// The baseline-only report carries it too.
		expect(evidenceReport(input({ application: null })).flags.map((f) => f.id)).toContain('notEndorsed');
	});

	it('copies the inputs, so the document never shares an object with them', () => {
		const i = input({ authority: { ...authority }, baselineEndorsement: { ...endorsement } });
		const r = evidenceReport(i);
		i.authority!.name = 'changed';
		i.baselineEndorsement!.note = 'changed';
		expect(r.identity.authority!.name).toBe(authority.name);
		expect(r.identity.baseline.endorsement!.note).toBe(endorsement.note);
	});
});

describe('the Reserve site strip: the REC (ER9) and months below the table (G16)', () => {
	const withTable = (i: EvidenceInput, over: Record<string, unknown>): EvidenceInput => {
		const settings = { ...i.baseline.inputs.settings, ewrRules: [{ ...reserveTable(), ...over }] as never };
		return { ...i, baseline: { ...i.baseline, inputs: { ...i.baseline.inputs, settings } } };
	};
	const recQuestion = (r: ReturnType<typeof evidenceReport>) => r.questions.filter((q) => q.includes('(REC)'));

	it('prints the REC from the baseline’s rule table, and asks for it only when absent', () => {
		const r = evidenceReport(withTable(input(), { category: 'B/C' }));
		expect(r.river[0]!.category).toBe('B/C');
		expect(recQuestion(r)).toEqual([]);
		// Control: no REC on the table is "not given", and the assessor's question names the site.
		const none = evidenceReport(input());
		expect(none.river[0]!.category).toBeNull();
		expect(recQuestion(none)).toEqual([expect.stringMatching(/^The recommended ecological category \(REC\) is not given at Gauge: /)]);
	});

	it('matches the outlet’s table whether it names no site or the outflow node', () => {
		expect(evidenceReport(withTable(input(), { siteNodeId: 'G', category: 'C' })).river[0]!.category).toBe('C');
		// A table at another site is not the outlet's, and a malformed REC is not printed.
		expect(evidenceReport(withTable(input(), { siteNodeId: 'F1', category: 'C' })).river[0]!.category).toBeNull();
		expect(evidenceReport(withTable(input(), { category: 'Z' })).river[0]!.category).toBeNull();
	});

	it('does not change a result: the rest of the report is the same with or without a REC', () => {
		const strip = (r: ReturnType<typeof evidenceReport>) => ({ ...r, river: r.river.map((x) => ({ ...x, category: null })), questions: [], identity: null, verification: null, appendix: null });
		expect(canonicalJson(strip(evidenceReport(withTable(input(), { category: 'A' }))))).toBe(canonicalJson(strip(evidenceReport(withTable(input(), {})))));
	});

	/** The input with the first `n` baseline months (and `m` application months) drier than the table's driest point. */
	const drier = (n: number, m: number | null = null): EvidenceInput => {
		const i = input();
		const mark = (run: EvidenceRunInput, k: number): EvidenceRunInput => {
			const summary = structuredClone(run.summary);
			summary.ewrAssurance![0]!.months.forEach((x, j) => (x.beyond = j < k ? 'drier' : x.beyond === 'drier' ? null : x.beyond));
			return { ...run, summary };
		};
		return { ...i, baseline: mark(i.baseline, n), application: { ...i.application!, ...mark(i.application!, m ?? n) } };
	};

	it('counts the months below the table per site, and flags them as a caution with their effect', () => {
		const r = evidenceReport(drier(3));
		const s = r.river[0]!;
		expect([s.belowTableA, s.belowTableB]).toEqual([3, 3]);
		const f = r.flags.find((x) => x.id === 'belowTable-outlet')!;
		expect(f.level).toBe('caution');
		expect(s.belowTableExpectedPct).toBe(1);
		expect(f.text).toBe(
			`At Gauge the natural flow is drier than the rule table’s driest point in 3 of ${s.monthsA} months: the requirement there is scaled with the flow, a provisional rule not yet confirmed by the catchment’s hydrologist. With the percentile from the run, about 1 % of months fall there by construction.`
		);
		expect(f.effect).toMatch(/^The requirement shrinks with the flow in those months, below the table’s driest requirement/);
	});

	it('names both runs’ counts when they differ', () => {
		const r = evidenceReport(drier(2, 5));
		expect([r.river[0]!.belowTableA, r.river[0]!.belowTableB]).toEqual([2, 5]);
		expect(r.flags.find((x) => x.id === 'belowTable-outlet')!.text).toMatch(/in 2 of \d+ months in the baseline and 5 in the application:/);
	});

	it('has no such flag when no month is below the table (control)', () => {
		const r = evidenceReport(drier(0));
		expect([r.river[0]!.belowTableA, r.river[0]!.belowTableB]).toEqual([0, 0]);
		expect(r.flags.map((x) => x.id)).not.toContain('belowTable-outlet');
	});
});

describe('baseline evidence (the nominated run alone)', () => {
	const r = evidenceReport(input({ application: null, changes: [] }));

	it('has the river, credibility and appendices without change columns', () => {
		expect(r.mode).toBe('baseline');
		expect(ids(r)).toEqual(['reserve', 'ewrDays', 'shortfall', 'noFlowDays', 'outflowMar', 'registeredUse']);
		for (const row of r.rows) {
			expect(row.application).toBeNull();
			expect(row.change).toBeNull();
		}
		expect(r.checks.map((c) => c.id)).toEqual(['nominated', 'notLegacy', 'notForecast', 'pumpCapacity', 'declaredRule', 'citedEnsemble', 'coverage']);
		expect(r.applicantStatement).toBeNull();
		expect(r.users.every((u) => u.suppliedB === null)).toBe(true);
	});
});

describe('errata', () => {
	it('lists the errata of either run’s engine, once each', () => {
		const i = input();
		const r = evidenceReport(input({ baseline: { ...i.baseline, engineVersion: '0.16.0' }, application: { ...i.application!, engineVersion: '0.17.0' } }));
		const ids16 = r.verification.errata.map((e) => e.id);
		expect(ids16).toContain('ER-3');
		expect(new Set(ids16).size).toBe(ids16.length);
		// The fixture's runs are engine 1.30.0: inside ER-10 (engine-audit.md V1, 1.34.0), ER-11 (N6, 0.16.0 until
		// 1.36.0), ER-12 (a noise demand switching on a dam-target borehole, 1.8.0 until 1.57.0) and ER-13 … ER-29
		// (the engine end-to-end tests' findings, each from 1.30.0 or earlier until 1.69.0), ER-33 (node.remove's classing,
		// from the first engine until 1.121.0; not ER-32, from 1.42.0), ER-34 (paired bands across engines, from the first
		// engine until 1.123.0), ER-35 (the declared rule's parameters varied, 1.30.0 until 1.123.0; not ER-36, from
		// 1.59.0), ER-38 (its rain sources and records, 1.30.0 until 1.123.2), ER-39 (a priority user's classing, from the
		// first engine until 1.123.3; not ER-40, from 1.54.0), ER-41 … ER-43 (the outlook's percentiles and analogues, from
		// 0.44.0, and its trigger bands, from 0.46.0) and ER-44 (the ensemble's late record, from 0.26.0), all until 1.123.4
		// (not ER-45, from 1.106.0, nor ER-46, from 1.77.0), and no other run erratum.
		expect(evidenceReport(i).verification.errata.filter((e) => e.keyedOn === 'run').map((e) => e.id)).toEqual([
			...Array.from({ length: 20 }, (_, k) => `ER-${k + 10}`),
			'ER-33',
			'ER-34',
			'ER-35',
			'ER-38',
			'ER-39',
			'ER-41',
			'ER-42',
			'ER-43',
			'ER-44'
		]);
		// Runs by the current engine carry none.
		const now = evidenceReport(input({ baseline: { ...i.baseline, engineVersion: ENGINE_VERSION }, application: { ...i.application!, engineVersion: ENGINE_VERSION } }));
		expect(now.verification.errata.filter((e) => e.keyedOn === 'run')).toEqual([]);
	});
});

describe('§ 5 registered water use (WP-3.10)', () => {
	/** What the backend hands the report: compareAllocations over a run's own series, allocations and tolerance. */
	const comparisonOf = (inp: ModelInput, out: ModelOutput, allocations: AllocationEntry[], tolerance = 0.1) => {
		const get = (id: string, key: string) => out.series.find((s) => s.nodeId === id && s.key === key)?.values ?? null;
		return compareAllocations({
			startDate: START,
			tolerance,
			allocations,
			nodes: inp.model.nodes
				.filter((n) => n.kind === 'farm' || n.kind === 'user')
				.map((n) => ({
					nodeId: n.id,
					name: n.name,
					kind: n.kind as 'farm' | 'user',
					supplied: get(n.id, 'supplied')!,
					groundwater: get(n.id, 'groundwater_used'),
					riverAbstraction: get(n.id, 'river_abstraction'),
					// As runUseNodes reads them: a unit with a dam carries its losses (engine ≥ 1.83.0).
					...(n.kind === 'farm' && n.damCapacityM3 > 0 ? { damEvaporation: get(n.id, 'dam_evaporation'), damSeepageLost: get(n.id, 'dam_seepage_lost') } : {})
				}))
		});
	};
	const meanUse = (out: ModelOutput, id: string) => {
		const c = comparisonOf(base, out, [{ id: 'probe', nodeId: id, waterSource: 'surface', volumeM3PerYear: 1 }]);
		return c.nodes.find((n) => n.nodeId === id)!.surface.meanModelledM3PerYear!;
	};
	// The baseline's farms have no dam and take nothing; the application's dam on Farm two (the applicant's) supplies it.
	// Farm one is registered for a volume it never uses; Farm two for half what the application takes.
	const allocations: AllocationEntry[] = [
		{ id: 'a1', nodeId: 'F1', waterSource: 'surface', volumeM3PerYear: 100_000 },
		{ id: 'a2', nodeId: 'F2', waterSource: 'surface', volumeM3PerYear: meanUse(appOut, 'F2') / 2 }
	];
	const withAllocations = (list = allocations, over: { a?: Partial<EvidenceRunInput>; b?: Partial<EvidenceRunInput> } = {}) => {
		const i = input();
		return input({
			baseline: { ...i.baseline, allocations: comparisonOf(base, baseOut, list), ...over.a },
			application: { ...i.application!, allocations: comparisonOf(app, appOut, list), ...over.b }
		});
	};
	const r = evidenceReport(withAllocations());

	it('without registered volumes: § 5 and its page-1 row say "Not assessed", and an assessor’s question names it', () => {
		const none = evidenceReport(input());
		expect(none.allocations.notAssessed).toBe(ALLOCATIONS_NOT_ASSESSED.none);
		expect(none.allocations.units).toEqual([]);
		const row = none.rows.find((x) => x.id === 'registeredUse')!;
		expect(row.notAssessed).toBe(ALLOCATIONS_NOT_ASSESSED.none);
		expect(row.baseline).toBeNull();
		expect(none.questions.some((q) => q.startsWith('Registered vs modelled use: Not assessed'))).toBe(true);
		expect(none.flags.map((f) => f.id)).not.toContain('allocationsOver');
		// Positive control: with volumes the section is assessed.
		expect(r.allocations.notAssessed).toBeNull();
	});

	it('lists the applicant’s unit with a volume, per water year, with the numbers compareAllocations gives the Allocations tab (G14); one other unit is too few for a total (evidence-15, D3)', () => {
		expect(r.allocations.units.map((u) => [u.name, u.own, u.onlyIn])).toEqual([['Farm two', true, null]]);
		expect(r.allocations.othersLeftOut).toBe(1);
		const cb = comparisonOf(app, appOut, allocations);
		const ca = comparisonOf(base, baseOut, allocations);
		for (const u of r.allocations.units) {
			expect(u.sources.map((s) => s.waterSource)).toEqual(['surface']);
			const s = u.sources[0]!;
			const ya = ca.nodes.find((n) => n.nodeId === u.nodeId)!.surface.years;
			const yb = cb.nodes.find((n) => n.nodeId === u.nodeId)!.surface.years;
			expect(s.years.map((y) => y.waterYear)).toEqual(ya.map((y) => y.waterYear));
			expect(s.years.map((y) => [y.registeredA, y.modelledA, y.statusA])).toEqual(ya.map((y) => [y.registeredM3, y.modelledM3, y.status]));
			expect(s.years.map((y) => [y.registeredB, y.modelledB, y.statusB])).toEqual(yb.map((y) => [y.registeredM3, y.modelledM3, y.status]));
			for (const c of [s.countsA!, s.countsB!]) expect(c.over + c.within + c.under + c.noVolume).toBe(c.wholeYears);
			expect(s.countsA!.wholeYears).toBe(5);
		}
		expect(meanUse(appOut, 'F2')).toBeGreaterThan(0);
		// Farm two: below its volume in the baseline, above it in the application.
		const [f2] = r.allocations.units.map((u) => u.sources[0]!);
		expect([f2!.countsA!.under, f2!.countsA!.over, f2!.countsB!.over]).toEqual([5, 0, 5]);
		expect(r.allocations.toleranceA).toBe(0.1);
		expect(r.allocations.notMatchedA).toBe(0);
	});

	it('a team scenario’s own units are an editor’s choice, not an applicant’s farms: § 5 names none of them, and the identity says whose it is (evidence-17, #523 G1)', () => {
		const team = withAllocations();
		const t = evidenceReport({ ...team, application: { ...team.application!, scenario: { ...team.application!.scenario, origin: 'team' } } });
		expect(t.identity.application?.origin).toBe('team');
		expect(t.allocations.units).toEqual([]);
		// Two units hold surface water: too few for a total, so both are left out.
		expect(t.allocations.othersLeftOut).toBe(2);
		expect(JSON.stringify(t.allocations)).not.toContain('Farm two');
		// Absent reads as the team's.
		const { origin: _o, ...noOrigin } = team.application!.scenario;
		expect(evidenceReport({ ...team, application: { ...team.application!, scenario: noOrigin } }).allocations.units).toEqual([]);
		// Positive control: the applicant's application lists their own unit.
		expect(r.identity.application?.origin).toBe('applicant');
		expect(r.allocations.units.map((u) => u.nodeId)).toEqual(['F2']);
	});

	it('says how the surface use was measured, per run: a dam on the river\'s losses beside the use, a dam beside the river\'s take at the intake with its draws (evidence-16, #516)', () => {
		const s = r.allocations.units.find((u) => u.nodeId === 'F2')!.sources[0]!;
		const yb = comparisonOf(app, appOut, allocations).nodes.find((n) => n.nodeId === 'F2')!.surface.years;
		// The application's dam on the river: its losses per year; the baseline has no dam, so none.
		expect(yb.every((y) => y.damLossesM3! > 0)).toBe(true);
		expect(s.years.map((y) => y.damLossesB)).toEqual(yb.map((y) => y.damLossesM3));
		expect(s.years.every((y) => y.damLossesA === null && y.damDrawA === null && y.damDrawB === null)).toBe(true);
		expect([s.measuredAtA, s.measuredAtB]).toEqual([null, null]);
		// A dam beside the river in the application (its take at the intake given): measured there, the draws reported.
		const cb = comparisonOf(app, appOut, allocations);
		const days = appOut.series.find((x) => x.nodeId === 'F2' && x.key === 'supplied')!.values.length;
		const atIntake = compareAllocations({
			startDate: START,
			tolerance: 0.1,
			allocations,
			nodes: cb.nodes.map((n) => ({
				nodeId: n.nodeId,
				name: n.name,
				kind: n.kind,
				supplied: appOut.series.find((x) => x.nodeId === n.nodeId && x.key === 'supplied')!.values,
				...(n.nodeId === 'F2' ? { intakeTake: new Array(days).fill(100) } : {})
			}))
		});
		const t = evidenceReport(withAllocations(allocations, { b: { allocations: atIntake } })).allocations.units.find((u) => u.nodeId === 'F2')!.sources[0]!;
		expect([t.measuredAtA, t.measuredAtB]).toEqual([null, 'intake']);
		const ti = atIntake.nodes.find((n) => n.nodeId === 'F2')!.surface.years;
		expect(t.years.map((y) => y.damDrawB)).toEqual(ti.map((y) => y.damDrawM3));
		expect(t.years.every((y) => y.damLossesB === null && y.damDrawB! > 0)).toBe(true);
	});

	it('the page-1 row sums every unit’s years above the volume, both runs, with no band, the units § 5 leaves out included (evidence-15)', () => {
		const row = r.rows.find((x) => x.id === 'registeredUse')!;
		// Farm one (left out of § 5) is under its volume every year, so the sums are Farm two's; its 5 whole years count as judged.
		const sum = (k: 'countsA' | 'countsB') => r.allocations.units.reduce((t, u) => t + u.sources.reduce((v, s) => v + (s[k]?.over ?? 0), 0), 0);
		expect(r.allocations.unitYears).toEqual({ overA: sum('countsA'), judgedA: 10, overB: sum('countsB'), judgedB: 10 });
		expect(row.notAssessed).toBeNull();
		expect(row.baseline).toBe(sum('countsA'));
		expect(row.application).toBe(sum('countsB'));
		expect(row.change).toEqual({ run: sum('countsB') - sum('countsA'), band: null, bandNote: NO_BAND.notCarried, worse: null });
		expect(row.basis).toMatch(/more than ±10 % above its registered volume/);
		expect(row.note).toMatch(/allocation mode: not recorded/);
	});

	it('ownUnitYears and registeredUseRow’s ownOnly: the row over the units § 5 lists one by one, for a viewer kept from each volume (#523 G1c)', () => {
		const sum = (k: 'countsA' | 'countsB') => r.allocations.units.reduce((t, u) => t + u.sources.reduce((v, s) => v + (s[k]?.over ?? 0), 0), 0);
		// § 5 here lists the applicant's Farm two alone (Farm one is left out): its 5 whole years a run, not 10.
		expect(r.allocations.units.every((u) => u.aggregate === undefined)).toBe(true);
		const own = ownUnitYears(r.allocations, true);
		expect(own).toEqual({ overA: sum('countsA'), judgedA: 5, overB: sum('countsB'), judgedB: 5 });
		const row = registeredUseRow({ ...r.allocations, unitYears: own }, true, { ownOnly: true });
		expect([row.baseline, row.application, row.notAssessed]).toEqual([sum('countsA'), sum('countsB'), null]);
		expect(row.basis).toMatch(/summed over the applicant’s own units and water sources/);
		expect(row.note).toMatch(/of 5 unit-years judged; application \d+ of 5/);
		// Nothing listed: withheld, not "no whole water year".
		const none = { ...r.allocations, units: [], unitYears: ownUnitYears({ units: [] }, true) };
		expect(registeredUseRow(none, true, { ownOnly: true })).toMatchObject({ baseline: null, application: null, change: { run: null }, notAssessed: ALLOCATIONS_NOT_ASSESSED.othersWithheld });
		// Control: the builder's own row is unchanged (every unit, no ownOnly).
		expect(registeredUseRow(r.allocations, true)).toEqual(r.rows.find((x) => x.id === 'registeredUse'));
	});

	it('flags the application’s use above a registered volume, naming the unit, never a holder; none when every year is within', () => {
		const flag = r.flags.find((f) => f.id === 'allocationsOver')!;
		expect(flag.level).toBe('caution');
		expect(flag.text).toBe(
			'The application’s modelled use is more than ±10 % above the registered volume: Farm two (the applicant’s), surface water, 5 of 5 whole water years (baseline 0 of 5) (§ 5).'
		);
		// Control: volumes far above any use raise no flag.
		const roomy = allocations.map((x) => ({ ...x, volumeM3PerYear: x.volumeM3PerYear * 1000 }));
		expect(evidenceReport(withAllocations(roomy)).flags.map((f) => f.id)).not.toContain('allocationsOver');
	});

	it('reads the allocation mode each run ran with from its summary', () => {
		const withMode = (inp: ModelInput): ModelInput => ({ ...inp, settings: { ...inp.settings, allocationMode: 'none' }, model: { ...inp.model, allocations } });
		const outA = runModel(withMode(base));
		const outB = runModel(withMode(app));
		const got = evidenceReport(withAllocations(allocations, { a: { summary: outA.summary }, b: { summary: outB.summary } }));
		expect([got.allocations.modeA, got.allocations.modeB]).toEqual(['none', 'none']);
		expect(got.rows.find((x) => x.id === 'registeredUse')!.note).toMatch(/allocation mode: Compare only/);
	});

	it('cites a capped run’s cap on each unit and source: the years it used its volume up and the days the limit held use back (evidence-6)', () => {
		const withCap = (inp: ModelInput): ModelInput => ({ ...inp, settings: { ...inp.settings, allocationMode: 'cap' }, model: { ...inp.model, allocations } });
		const outB = runModel(withCap(app));
		// The baseline compares only; the application caps Farm two at half its use.
		const got = evidenceReport(withAllocations(allocations, { b: { summary: outB.summary } }));
		const f2 = got.allocations.units.find((u) => u.nodeId === 'F2')!.sources[0]!;
		const want = outB.summary.allocations!.nodes.find((n) => n.nodeId === 'F2')!.sources[0]!;
		expect(f2.capA).toBeNull();
		expect(f2.capB).toEqual({ capReached: want.capReached, limitBound: want.limitBound });
		// Positive control: the cap bound, on volume only (the licence states no conditions).
		expect(f2.capB!.capReached.length).toBeGreaterThan(0);
		expect(f2.capB!.limitBound!.reduce((t, y) => t + y.volumeDays, 0)).toBeGreaterThan(0);
		expect(f2.capB!.limitBound!.every((y) => y.rateDays === 0 && y.monthsDays === 0)).toBe(true);
		// A run before engine 1.40.0: the years, no day counts.
		const old = structuredClone(outB.summary);
		for (const n of old.allocations!.nodes) for (const x of n.sources) delete x.limitBound;
		const older = evidenceReport(withAllocations(allocations, { b: { summary: old } }));
		expect(older.allocations.units.find((u) => u.nodeId === 'F2')!.sources[0]!.capB).toEqual({ capReached: want.capReached, limitBound: null });
		// Not a cap run: nothing cited.
		expect(r.allocations.units.every((u) => u.sources.every((x) => x.capA === null && x.capB === null))).toBe(true);
		expect(got.version).toBe('evidence-26');
	});

	it('keeps a unit only one run has, marked; registered volumes on no unit are "Not assessed"', () => {
		const i = withAllocations();
		const cb = i.application!.allocations!;
		const onlyBase = evidenceReport({ ...i, application: { ...i.application!, allocations: { ...cb, nodes: cb.nodes.filter((n) => n.nodeId !== 'F2') } } });
		const f2 = onlyBase.allocations.units.find((u) => u.nodeId === 'F2')!;
		expect(f2.onlyIn).toBe('baseline');
		expect(f2.sources[0]!.countsB).toBeNull();
		expect(f2.sources[0]!.years.every((y) => y.modelledB === null && y.modelledA !== null)).toBe(true);
		// Control: in both runs, it isn't marked.
		expect(r.allocations.units.find((u) => u.nodeId === 'F2')!.onlyIn).toBeNull();

		const loose = evidenceReport(withAllocations([{ id: 'a9', nodeId: null, waterSource: 'surface', volumeM3PerYear: 1e5 }]));
		expect(loose.allocations.notAssessed).toBe(ALLOCATIONS_NOT_ASSESSED.notMatched(1));
		expect(loose.allocations.notMatchedA).toBe(1);
		expect(loose.rows.find((x) => x.id === 'registeredUse')!.notAssessed).toBe(ALLOCATIONS_NOT_ASSESSED.notMatched(1));
	});

	it('baseline evidence: no applicant, so no unit is listed; two units are too few for a total, but the page-1 row still counts them (evidence-15)', () => {
		const i = withAllocations();
		const b = evidenceReport({ ...i, application: null, changes: [] });
		expect(b.allocations.units).toEqual([]);
		expect(b.allocations.othersLeftOut).toBe(2);
		expect(b.allocations.notAssessed).toBeNull();
		expect(b.allocations.modeB).toBeNull();
		expect(b.rows.at(-1)!.id).toBe('registeredUse');
		expect(b.rows.at(-1)!.application).toBeNull();
		expect(b.rows.at(-1)!.notAssessed).toBeNull();
		expect(b.rows.at(-1)!.note).toMatch(/^0 of 10 unit-years judged/);
		// The baseline never takes more than a volume: no flag. The application's run read as a baseline is over on Farm two, which isn't named.
		expect(b.flags.map((f) => f.id)).not.toContain('allocationsOver');
		const appAsBase = evidenceReport({ ...i, baseline: { ...i.application!, id: 'base' }, application: null, changes: [] });
		expect(appAsBase.flags.map((f) => f.id)).not.toContain('allocationsOver');
		expect(appAsBase.rows.at(-1)!.baseline).toBe(5);
	});

	it('names both bands when the runs used different ones', () => {
		const i = withAllocations();
		const got = evidenceReport({ ...i, application: { ...i.application!, allocations: comparisonOf(app, appOut, allocations, 0.15) } });
		expect([got.allocations.toleranceA, got.allocations.toleranceB]).toEqual([0.1, 0.15]);
		expect(got.rows.find((x) => x.id === 'registeredUse')!.basis).toMatch(/more than ±10 % \(baseline\), ±15 % \(application\) above/);
		expect(got.flags.find((f) => f.id === 'allocationsOver')!.text).toMatch(/^The application’s modelled use is more than ±15 % \(the application’s band; the baseline’s is ±10 %\) above/);
		// Control: one band, said once.
		expect(r.rows.find((x) => x.id === 'registeredUse')!.basis).toMatch(/more than ±10 % above/);
	});

	it('marks a part year per run when the runs differ in length, and counts it only where it is whole', () => {
		const i = withAllocations();
		const short = comparisonOf(app, { ...appOut, series: appOut.series.map((x) => ({ ...x, values: x.values.slice(0, 1600) })) }, allocations);
		const got = evidenceReport({ ...i, application: { ...i.application!, allocations: short } });
		const last = got.allocations.units[0]!.sources[0]!.years.at(-1)!;
		expect([last.partialA, last.partialB]).toEqual([false, true]);
		const s = got.allocations.units[0]!.sources[0]!;
		expect([s.countsA!.wholeYears, s.countsB!.wholeYears]).toEqual([5, 4]);
		// Control: the full-length runs have it whole in both.
		const full = r.allocations.units[0]!.sources[0]!.years.at(-1)!;
		expect([full.partialA, full.partialB]).toEqual([false, false]);
	});

	it('sums 5 or more other units into one total per water source, naming none of them, with the flag on the total (evidence-15, D3)', () => {
		// Five other units, each with Farm one's use (none) and a small volume, and Farm two (the applicant's).
		const others = ['O1', 'O2', 'O3', 'O4', 'O5'];
		const many = (out: ModelOutput, inp: ModelInput, use: number) => {
			const get = (id: string, key: string) => out.series.find((s) => s.nodeId === id && s.key === key)?.values ?? null;
			const days = get('F2', 'supplied')!.length;
			return compareAllocations({
				startDate: START,
				tolerance: 0.1,
				allocations: [...others.map((id) => ({ id: `a-${id}`, nodeId: id, waterSource: 'surface' as const, volumeM3PerYear: 1000 })), allocations[1]!],
				nodes: [
					...others.map((id) => ({ nodeId: id, name: `Neighbour ${id}`, kind: 'farm' as const, supplied: new Array<number>(days).fill(use), groundwater: null, riverAbstraction: null })),
					...inp.model.nodes.filter((n) => n.id === 'F2').map((n) => ({ nodeId: n.id, name: n.name, kind: 'farm' as const, supplied: get(n.id, 'supplied')!, groundwater: get(n.id, 'groundwater_used'), riverAbstraction: get(n.id, 'river_abstraction') }))
				]
			});
		};
		const i = input();
		// Each neighbour takes 10 m³ a day, 3 650 m³ a year: far above its 1 000.
		const got = evidenceReport(input({ baseline: { ...i.baseline, allocations: many(baseOut, base, 10) }, application: { ...i.application!, allocations: many(appOut, app, 10) } }));
		expect(got.allocations.units.map((u) => [u.nodeId, u.name, u.own, u.aggregate ?? null])).toEqual([
			['F2', 'Farm two', true, null],
			['others:surface', otherUnitsName(5), false, 5]
		]);
		expect(got.allocations.othersLeftOut).toBe(0);
		const total = got.allocations.units[1]!.sources[0]!;
		const y = total.years.find((x) => x.partialA === false)!;
		expect(y.registeredA).toBeCloseTo(5 * 1000, 6);
		expect(y.modelledA).toBeCloseTo(5 * 10 * y.days, 6);
		expect(y.statusA).toBe('over');
		expect(total.countsA!.over).toBe(total.countsA!.wholeYears);
		expect(total.capA).toBeNull();
		// No neighbour's name anywhere in the document.
		expect(canonicalJson(got)).not.toMatch(/Neighbour/);
		// The flag names the total, never a neighbour.
		expect(got.flags.find((f) => f.id === 'allocationsOver')!.text).toContain(`${otherUnitsName(5)}, surface water, 5 of 5 whole water years`);
		// The page-1 row counts each neighbour's years: 5 units × 5 whole years over, plus Farm two's.
		const row = got.rows.find((x) => x.id === 'registeredUse')!;
		expect(row.baseline).toBe(25 + got.allocations.units[0]!.sources[0]!.countsA!.over);
		// Control: four neighbours are too few, and are left out.
		const four = (out: ModelOutput, inp: ModelInput) => {
			const c = many(out, inp, 10);
			return { ...c, nodes: c.nodes.filter((n) => n.nodeId !== 'O5') };
		};
		const few = evidenceReport(input({ baseline: { ...i.baseline, allocations: four(baseOut, base) }, application: { ...i.application!, allocations: four(appOut, app) } }));
		expect(few.allocations.units.map((u) => u.nodeId)).toEqual(['F2']);
		expect(few.allocations.othersLeftOut).toBe(4);
	});

	describe('the other units’ total is gated on registered users, per water year (evidence-18, #523 G, G1 finding 6)', () => {
		const others = ['O1', 'O2', 'O3', 'O4', 'O5'];
		const VOL = 123_457;
		/** Baseline evidence of five neighbour units, each with its own row; `from` their first days, `holder` who holds each. */
		const evidenceOf = (from: (string | null)[], holder: (i: number) => string, other = 50_000) => {
			const entries: AllocationEntry[] = others.map((id, i) => ({ id: `a-${id}`, nodeId: id, waterSource: 'surface', volumeM3PerYear: i === 0 ? VOL : other, validFrom: from[i] ?? null }));
			const days = baseOut.series.find((x) => x.nodeId === 'F2' && x.key === 'supplied')!.values.length;
			const c = compareAllocations({
				startDate: START,
				tolerance: 0.1,
				allocations: entries,
				nodes: others.map((id) => ({ nodeId: id, name: `Neighbour ${id}`, kind: 'farm' as const, supplied: new Array<number>(days).fill(5), groundwater: null, riverAbstraction: null }))
			});
			const i = input({ application: null });
			const b = { ...i.baseline, inputs: { ...i.baseline.inputs, model: { ...i.baseline.inputs.model, allocations: entries } }, allocations: c, allocationHolders: Object.fromEntries(entries.map((e, k) => [e.id, holder(k)])) };
			return evidenceReport({ ...i, baseline: b }).allocations;
		};

		it('withholds the registered volume of a year whose rows in force are fewer than 5 holders’, keeping its modelled use; an all-in-force year is the control', () => {
			// The review's repro: one holder since before the run, four from 1993-10-01.
			const al = evidenceOf([null, '1993-10-01', '1993-10-01', '1993-10-01', '1993-10-01'], (k) => `h${k}`);
			const total = al.units.find((u) => u.nodeId === 'others:surface')!.sources[0]!;
			const early = total.years.filter((y) => y.waterYear < 1993);
			expect(early.length).toBeGreaterThan(0);
			for (const y of early) {
				expect([y.registeredA, y.statusA, y.withheldA]).toEqual([null, null, true]);
				expect(y.modelledA).toBeGreaterThan(0);
			}
			// From 1993 all five hold one: the total is shown (positive control).
			const shown = total.years.find((y) => y.waterYear === 1993)!;
			expect(shown.withheldA).toBeUndefined();
			expect(shown.registeredA).toBeCloseTo(VOL + 4 * 50_000, 6);
			// No year's figure, nor the mean, is the lone holder's volume (or its pro-rated part of a year).
			const text = canonicalJson(al);
			expect(text).not.toMatch(new RegExp(`(^|\\D)${VOL}(\\D|$)`));
			const whole = total.years.filter((y) => y.partialA === false);
			const shownWhole = whole.filter((y) => !y.withheldA);
			expect(total.countsA!.withheld).toBe(whole.length - shownWhole.length);
			expect(total.countsA!.over + total.countsA!.within + total.countsA!.under + total.countsA!.noVolume).toBe(shownWhole.length);
			expect(total.meanRegisteredA).toBeCloseTo(shownWhole.reduce((s, y) => s + y.registeredA!, 0) / shownWhole.length, 6);
			// Control: every row in force from the start, nothing withheld.
			const open = evidenceOf([null, null, null, null, null], (k) => `h${k}`).units.find((u) => u.nodeId === 'others:surface')!.sources[0]!;
			expect(open.years.some((y) => y.withheldA)).toBe(false);
			expect(open.countsA!.withheld).toBeUndefined();
		});

		it('#523 O: withholds a year one holder dominates, though five hold a volume in force (provisional 80 % rule)', () => {
			const al = evidenceOf([null, null, null, null, null], (k) => `h${k}`, 1000);
			const total = al.units.find((u) => u.nodeId === 'others:surface')!.sources[0]!;
			expect(total.years.every((y) => y.withheldA === true && y.registeredA === null)).toBe(true);
			expect(canonicalJson(al)).not.toMatch(new RegExp(`(^|\\D)${VOL + 4000}(\\D|$)`));
		});

		it('#523 N: rows whose holder key is gone share one key, so they add at most one holder', () => {
			const al = evidenceOf([null, null, null, null, null], () => 'gone');
			expect(al.units.map((u) => u.nodeId)).not.toContain('others:surface');
		});

		it('counts registered users, not units: one holder of five units is left out (finding 6)', () => {
			const one = evidenceOf([null, null, null, null, null], () => 'same');
			expect(one.units.map((u) => u.nodeId)).not.toContain('others:surface');
			expect(one.othersLeftOut).toBe(5);
			expect(canonicalJson(one)).not.toMatch(new RegExp(`(^|\\D)${VOL}(\\D|$)`));
		});
	});

	it('is deterministic, and a changed volume changes the document', () => {
		expect(canonicalJson(evidenceReport(withAllocations()))).toBe(canonicalJson(r));
		const other = allocations.map((x, k) => (k === 1 ? { ...x, volumeM3PerYear: x.volumeM3PerYear * 3 } : x));
		expect(canonicalJson(evidenceReport(withAllocations(other)))).not.toBe(canonicalJson(r));
	});
});

describe('the evidence measures (engine 1.33.0): no-flow days, EWR below the works, supply bands, served while failing, banded FDC', () => {
	const r = evidenceReport(input());
	const p = r.uncertainty.paired!;

	it('prints no-flow days at the outlet, both runs, with the paired band and "worse in"', () => {
		const row = r.rows.find((x) => x.id === 'noFlowDays')!;
		const q = (out: ModelOutput) => out.series.find((x) => x.key === 'simulated_outflow')!.values.filter((v) => v < 86.4).length;
		expect(row.basis).toBe(BASIS_NO_FLOW);
		expect([row.baseline, row.application]).toEqual([q(baseOut), q(appOut)]);
		expect(row.change!.run).toBe(q(appOut) - q(baseOut));
		expect(row.change!.band).toEqual(p.noFlowDays);
		expect(row.change!.worse).toEqual({ k: Math.round(p.noFlowDaysWorse! * p.members), n: p.members });
		expect(row.note).toMatch(/^Longest spell \d+ days? → \d+$/);
	});

	it('bands supply on real numbers (positive control): each unit’s share and the applicant’s group, member by member', () => {
		// Farm two doubles its maize in the application, so its supply moves in every pair.
		const kept = ensemble.members.filter((m) => m.accepted);
		const frac = (x: MemberMetrics, id: string) => (x.unitDemandM3Day![id]! > 0 ? x.unitSuppliedM3Day![id]! / x.unitDemandM3Day![id]! : 1);
		const diffs = pairedRun.members.map((q, i) => frac(q.metrics, 'F2') - frac(kept[i]!.metrics!, 'F2'));
		expect(diffs.some((d) => d !== 0)).toBe(true);
		const f2 = p.supply!.find((x) => x.nodeId === 'F2')!;
		expect(f2.band).toEqual(bandOf(diffs));
		expect(f2.worse).toBe(diffs.filter((d) => d < 0).length / diffs.length);
		// The group is F2 alone here: the same band.
		expect(p.ownSupply!.band).toEqual(f2.band);
		expect(p.ownSupply!.band.n).toBe(pairedRun.members.length);
	});

	it('says why the applicant’s supply has no band when all its units are new', () => {
		const i = input();
		const got = evidenceReport(input({ application: { ...i.application!, scenario: { ...i.application!.scenario, ownedNodeIds: ['NEW'] } } }));
		expect(got.rows.find((x) => x.id === 'applicantSupply')!.notAssessed).not.toBeNull();
		const onlyNew = { ...i.application!.summary, farms: [...i.application!.summary.farms, { ...i.application!.summary.farms[1]!, nodeId: 'NEW', name: 'New farm' }] };
		const got2 = evidenceReport(input({ application: { ...i.application!, summary: onlyNew, scenario: { ...i.application!.scenario, ownedNodeIds: ['NEW'] } } }));
		expect(got2.rows.find((x) => x.id === 'applicantSupply')!.change).toMatchObject({ band: null, bandNote: NO_BAND.noOwnInBaseline });
	});

	it('bands each other user’s supply and § 4’s change column with the paired band on its share supplied (ER4)', () => {
		const f1 = r.users.find((u) => u.nodeId === 'F1')!;
		const band = p.supply!.find((x) => x.nodeId === 'F1')!;
		expect(f1.change!.run).toBeCloseTo((f1.suppliedB! - f1.suppliedA!) * 100, 12);
		expect(f1.change!.band!.p50).toBeCloseTo(band.band.p50! * 100, 9);
		expect(f1.change!.worse).toEqual(band.worse === null ? null : { k: Math.round(band.worse * p.members), n: p.members });
		for (const row of r.rows.filter((x) => x.id === 'userSupply' && x.subject)) expect(row.change!.bandNote).toBeNull();
		// Baseline evidence has no change column.
		expect(evidenceReport(input({ application: null, changes: [] })).users.every((u) => u.change === null)).toBe(true);
	});

	it('says "Not assessed" with a question when no EWR site lies between the works and the outlet', () => {
		const rows = r.rows.filter((x) => x.id === 'ewrBelowWorks');
		expect(rows).toHaveLength(1);
		expect(rows[0]!).toMatchObject({ subject: 'below Farm two', notAssessed: NOT_ASSESSED_NO_SITE_BELOW, baseline: null, change: null });
		expect(r.questions).toContain(`Days below the EWR, first site below the works at below Farm two: ${NOT_ASSESSED_NO_SITE_BELOW}`);
	});

	it('reports the first EWR site below the works: its days below the EWR, both runs, and the Reserve when it has a table', () => {
		const b1 = baseInput({ midGauge: true });
		const a1 = applicationInput(b1);
		const o1 = runModel(b1);
		const o2 = runModel(a1);
		const i = input();
		const got = evidenceReport(
			input({ baseline: stored('base', b1, o1), application: { ...stored('app', a1, o2), scenario: i.application!.scenario }, ensembles: { baseline: [], paired: [] } })
		);
		const rows = got.rows.filter((x) => x.id === 'ewrBelowWorks');
		const site = (o: ModelOutput) => o.summary.servedWhileEwrFails!.find((x) => x.nodeId === 'S')!.daysNotMet;
		expect(rows).toHaveLength(1);
		expect(rows[0]!).toMatchObject({ subject: 'Weir, below Farm two', notAssessed: null, baseline: site(o1), application: site(o2) });
		expect(rows[0]!.change).toMatchObject({ run: site(o2) - site(o1), band: null });
		expect(rows[0]!.note).toBe('No Reserve rule table at this site: the Reserve itself is not assessed here');
		// A baseline-assumption op is not the applicant's works: no row. Control: the proposal above has one.
		const asBaseline = evidenceReport(input({ application: { ...i.application!, scenario: { ...i.application!.scenario, classified: ['baseline', 'baseline'] } } }));
		expect(asBaseline.rows.filter((x) => x.id === 'ewrBelowWorks')).toEqual([]);
	});

	it('finds the works of each op and the first site below them', () => {
		const model = {
			transfers: [{ id: 't', fromNodeId: 'F1', toNodeId: 'F2' }],
			nodes: [
				{ id: 'G', kind: 'gauge' },
				{ id: 'F1', kind: 'farm' },
				{ id: 'F2', kind: 'farm' },
				{ id: 'U', kind: 'user' }
			]
		} as never;
		const ops = [
			{ op: 'node.set', nodeId: 'F2', field: 'damCapacityM3', value: 1 },
			{ op: 'node.set', nodeId: 'F2', field: 'name', value: 'x' },
			{ op: 'node.set', nodeId: 'G', field: 'ewrSite', value: false },
			{ op: 'transfer.set', transferId: 't', field: 'maxRateM3s', value: 1 },
			{ op: 'demand.scale', factor: 1.2, nodeIds: ['F1'] },
			{ op: 'demand.scale', factor: 1.5 },
			{ op: 'demand.scale', factor: 1.5, category: 'user' },
			{ op: 'demand.scale', factor: 0.8, nodeIds: ['F1'] },
			{ op: 'settings.set', path: 'ewrPragmaticM3PerDay', value: [] }
		] as unknown as ScenarioOp[];
		// Demand raised without names is every node of its category; a gauge's field and lowered demand are no works.
		expect(ops.map((o) => worksNodeIds(o, model))).toEqual([['F2'], [], [], ['F1'], ['F1'], ['F1', 'F2'], ['U'], [], []]);
		const nodes = [
			{ id: 'O', kind: 'gauge', downstreamNodeId: null },
			{ id: 'M', kind: 'gauge', downstreamNodeId: 'O', ewrSite: false },
			{ id: 'S', kind: 'gauge', downstreamNodeId: 'M' },
			{ id: 'F', kind: 'farm', downstreamNodeId: 'S' },
			{ id: 'L', kind: 'farm', downstreamNodeId: 'M' }
		] as never;
		expect(firstSiteBelow(nodes, 'F')).toBe('S');
		// A gauge that only measures isn't a site, and the outlet isn't "between".
		expect(firstSiteBelow(nodes, 'L')).toBeNull();
	});

	it('lists per EWR site the users served in full while it failed, and flags them as a count', () => {
		const sv = r.servedWhileFailing;
		expect(sv.notAssessed).toBeNull();
		expect(sv.sites.map((x) => x.key)).toEqual(['outlet']);
		const outlet = sv.sites[0]!;
		const want = (o: ModelOutput) => Object.fromEntries(o.summary.servedWhileEwrFails![0]!.units.map((u) => [u.nodeId, u.days]));
		for (const u of outlet.units) expect([u.daysA, u.daysB]).toEqual([want(baseOut)[u.nodeId] ?? null, want(appOut)[u.nodeId] ?? null]);
		expect(outlet.daysNotMetA).toBe(baseOut.summary.catchment.ewrDaysNotMet);
		const any = outlet.units.some((u) => (u.daysB ?? 0) > 0);
		expect(r.flags.some((f) => f.id === 'servedWhileFailing')).toBe(any);
		// Positive control: a unit served in full on failing days is flagged, named with its days.
		const i = input();
		const summary = { ...appOut.summary, servedWhileEwrFails: [{ ...appOut.summary.servedWhileEwrFails![0]!, units: [{ nodeId: 'F1', name: 'Farm one', kind: 'farm' as const, days: 12 }] }] };
		const flagged = evidenceReport(input({ application: { ...i.application!, summary } }));
		expect(flagged.flags.find((f) => f.id === 'servedWhileFailing')).toMatchObject({ level: 'count' });
		expect(flagged.flags.find((f) => f.id === 'servedWhileFailing')!.text).toMatch(/^1 unit got its whole demand on days an EWR site below it was not met in the application: Farm one 12 days at the outlet \(baseline \d+\) \(§ 4\)\.$/);
	});

	it('bands the FDC check per month and table point: the baseline’s (R1) and the application’s own curve (R2)', () => {
		const site = r.river[0]!;
		const b = r.uncertainty.baseline!.bands.reserveFdc!.find((x) => x.key === 'outlet')!;
		expect(site.fdcBandNote).toBeNull();
		expect(site.fdcBands!.map((m) => m.month)).toEqual([10, 11, 12, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
		expect(site.fdcBands![0]!.a.length).toBe(baseOut.summary.ewrAssurance![0]!.points.length);
		expect(site.fdcBands![0]!.a[0]).toEqual(b.months[0]![0]);
		expect(site.fdcBands![0]!.b![0]).toEqual(p.reserveFdc![0]!.months[0]![0]);
		// The run's own curve sits inside the baseline's band at most points (member 0 is kept).
		if (r.uncertainty.baseline!.referenceAccepted) {
			const run = baseOut.summary.ewrAssurance![0]!.byMonth[0]!.fdc[0]!.impacted!;
			expect(site.fdcBands![0]!.a[0]!.min!).toBeLessThanOrEqual(run + 1e-9);
			expect(site.fdcBands![0]!.a[0]!.max!).toBeGreaterThanOrEqual(run - 1e-9);
		}
	});

	it('tables the paired change in the FDC check curve per month and point, with the runs’ own difference and "worse in" (evidence-7)', () => {
		const site = r.river[0]!;
		const pr = r.uncertainty.paired!.reserveFdcChange!.find((x) => x.key === 'outlet')!;
		const own = baseOut.summary.ewrAssurance![0]!;
		const theirs = appOut.summary.ewrAssurance![0]!;
		expect(site.fdcChange!.map((m) => m.month)).toEqual([10, 11, 12, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
		// A member's curve is in water-year order, each index the calendar month the table labels it with: the reference member (the run's own parameters) is the run's curve, to six figures.
		const ref = ensemble.members.find((m) => m.reference)!.metrics!.reserveFdc!.outlet!;
		expect(ref).toHaveLength(12);
		const six = (v: number | null) => (v === null || v === 0 ? v : Number(v.toPrecision(6)));
		for (const [i, m] of site.fdcChange!.entries()) expect(ref[i]).toEqual(own.byMonth.find((x) => x.month === m.month)!.fdc.map((pt) => six(pt.impacted)));
		for (const [i, m] of site.fdcChange!.entries()) {
			expect(m.points).toHaveLength(own.points.length);
			const fa = own.byMonth.find((x) => x.month === m.month)!.fdc;
			const fb = theirs.byMonth.find((x) => x.month === m.month)!.fdc;
			for (const [j, c] of m.points.entries()) {
				const want = pr.months[i]![j]!;
				expect(c.band).toEqual(want.band);
				expect(c.bandNote).toBeNull();
				expect(c.worse).toEqual({ k: Math.round(want.worse! * want.band.n), n: want.band.n });
				expect(c.run).toBeCloseTo(fb[j]!.impacted! - fa[j]!.impacted!, 12);
			}
		}
		// Baseline evidence has no change to table.
		expect(evidenceReport(input({ application: null, changes: [] })).river[0]!.fdcChange).toBeNull();
	});

	it('the application run on the baseline’s own inputs: every point of the change table is zero, no set worse', () => {
		const same = summarisePaired(ensemble, runPairedEnsemble(base, ensemble), { own: ['F2'] });
		const i = input();
		const got = evidenceReport(input({ application: { ...i.application!, ...stored('app', base, baseOut) }, ensembles: { baseline: [ens({})], paired: [{ ...PAIRED, paired: same }] } }));
		const points = got.river[0]!.fdcChange!.flatMap((m) => m.points);
		expect(points.length).toBeGreaterThan(0);
		for (const c of points) {
			expect(c.run).toBe(0);
			expect(c.band).toMatchObject({ p5: 0, p50: 0, p95: 0 });
			expect(c.worse).toEqual({ k: 0, n: c.band!.n });
		}
	});

	it('no change table when the two runs read the site against different table points', () => {
		const i = input();
		const moved = { ...appOut.summary, ewrAssurance: appOut.summary.ewrAssurance!.map((x) => ({ ...x, points: x.points.map((pt, j) => (j === 0 ? pt + 1 : pt)) })) };
		const got = evidenceReport(input({ application: { ...i.application!, summary: moved } }));
		expect(got.river[0]!.fdcChange).toBeNull();
		expect(got.river[0]!.fdcBandNote).toMatch(/different table points or units/);
		expect(got.river[0]!.fdcBands).not.toBeNull();
		// Same points, another unit (m³/s against Mm³): a difference across units would read as a change, so none is tabled either.
		const otherUnit = { ...appOut.summary, ewrAssurance: appOut.summary.ewrAssurance!.map((x) => ({ ...x, unit: x.unit === 'm3s' ? 'mcm' : 'm3s' })) } as typeof appOut.summary;
		expect(evidenceReport(input({ application: { ...i.application!, summary: otherUnit } })).river[0]!.fdcChange).toBeNull();
		// Positive control: the application's own summary tables it.
		expect(evidenceReport(input()).river[0]!.fdcChange).not.toBeNull();
	});

	it('an ensemble stored before engine 1.33.0: every new measure says "no band" with the reason, never a zero', () => {
		const strip = (m: MemberMetrics): MemberMetrics => {
			const { noFlowDays: _a, ewrSiteDaysNotMet: _b, unitDemandM3Day: _c, unitSuppliedM3Day: _d, reserveFdc: _e, ...old } = m;
			return old;
		};
		const { units: _u, ewrSites: _w, ...oldHeader } = ensemble.header;
		const oldMembers = ensemble.members.map((m) => (m.metrics ? { ...m, metrics: strip(m.metrics) } : m)) as MemberResult[];
		const oldEnsemble = { ...ensemble, header: oldHeader as EnsembleHeader, members: oldMembers };
		const { noFlowDays: _n, ewrSites: _s, supply: _p, reserveFdc: _f, ...oldBands } = summariseEnsemble(oldEnsemble).bands;
		// The baseline's summary as stored then; the paired one recomputed by the backend from its members (a paired run on today's engine).
		const got = evidenceReport(
			input({
				ensembles: {
					baseline: [ens({ summary: { ...summariseEnsemble(oldEnsemble), bands: oldBands } })],
					paired: [{ ...PAIRED, paired: summarisePaired(oldEnsemble, pairedRun, { own: ['F2'] }) }]
				}
			})
		);
		const note = NO_BAND.olderEnsemble(ENSEMBLE_MEASURES_SINCE);
		for (const id of ['noFlowDays', 'applicantSupply'] as const) expect(got.rows.find((x) => x.id === id)!.change, id).toMatchObject({ band: null, bandNote: note, worse: null });
		expect(got.users.find((u) => u.nodeId === 'F1')!.change).toMatchObject({ band: null, bandNote: note });
		expect(got.river[0]!).toMatchObject({ fdcBands: null, fdcBandNote: note, fdcChange: null });
		// The measures the old ensemble has keep their bands.
		expect(got.rows.find((x) => x.id === 'ewrDays')!.change!.band).not.toBeNull();
	});

	it('runs made before engine 1.33.0: the no-flow row and § 4’s table say "Not assessed" and why', () => {
		const old = (o: ModelOutput) => {
			const { noFlow: _n, ...catchment } = o.summary.catchment;
			const { servedWhileEwrFails: _s, ...rest } = o.summary;
			return { ...rest, catchment };
		};
		const i = input();
		const got = evidenceReport(input({ baseline: { ...i.baseline, summary: old(baseOut) }, application: { ...i.application!, summary: old(appOut) } }));
		expect(got.rows.find((x) => x.id === 'noFlowDays')!.notAssessed).toBe(`Not assessed: the baseline was made before engine ${ENSEMBLE_MEASURES_SINCE}, which added this measure; run the model again.`);
		expect(got.servedWhileFailing).toEqual({ notAssessed: `Not assessed: the baseline was made before engine ${ENSEMBLE_MEASURES_SINCE}, which added this measure; run the model again.`, sites: [] });
		expect(got.flags.map((f) => f.id)).not.toContain('servedWhileFailing');
	});
});

describe('§ 1 the driest month’s FDC beside the largest-change month (evidence-3)', () => {
	const r = evidenceReport(input());
	const month = (m: number, natural: number) => ({ month: m, natural }) as never;
	const byMonth = [10, 11, 12, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((m) => ({ month: m }) as never);

	it('is the calendar month with the lowest mean natural flow over its complete months', () => {
		// August's mean is 1.5, September's 2: August, though September has the single lowest month.
		const months = [month(8, 1), month(8, 2), month(9, 0.5), month(9, 3.5), month(1, 9)];
		expect(driestMonth({ months, byMonth })).toBe(8);
	});

	it('breaks a tie by water-year order (October first), and is null without a complete month', () => {
		expect(driestMonth({ months: [month(3, 1), month(11, 1)], byMonth })).toBe(11);
		expect(driestMonth({ months: [], byMonth })).toBeNull();
	});

	it('reads the baseline’s natural flow at each site, whatever the application did', () => {
		const site = baseOut.summary.ewrAssurance![0]!;
		const means = new Map<number, number[]>();
		for (const m of site.months) means.set(m.month, [...(means.get(m.month) ?? []), m.natural]);
		const lowest = [...means].map(([m, v]) => ({ m, mean: v.reduce((a, x) => a + x, 0) / v.length })).sort((x, y) => x.mean - y.mean)[0]!.m;
		expect(r.river[0]!.fdcDriestMonth).toBe(lowest);
		// The application can't move it: baseline evidence gives the same month.
		expect(evidenceReport(input({ application: null, changes: [] })).river[0]!.fdcDriestMonth).toBe(lowest);
	});
});

describe('§ 4 other applications on the baseline, each one’s own run (evidence-3)', () => {
	/** A second application: Farm one builds a dam, run on the same baseline. */
	const otherInput: ModelInput = {
		...base,
		model: { ...base.model, nodes: base.model.nodes.map((n) => (n.id === 'F1' ? { ...n, pctRunoffToDam: 1, pctUpstreamToDam: 0, damCapacityM3: 8e5, damAreaFullM2: 2e5 } : n)) }
	};
	const otherOut = runModel(otherInput);
	const outletOf = (o: ModelOutput) => o.summary.ewrAssurance!.find((s) => s.isOutlet)!.overall;
	const other = (over: Partial<EvidenceOtherApplicationInput> = {}): EvidenceOtherApplicationInput => ({
		scenarioId: 'scn-2',
		scenarioName: 'Farm one dam',
		status: 'submitted',
		outcome: null,
		runId: 'run-2',
		runCreatedAt: '2026-09-04T00:00:00.000Z',
		engineVersion: '1.30.0',
		runoffModel: 'gr4j',
		startDate: START,
		endDate: baseOut.summary.curtailment!.reportEnd,
		ewrDaysNotMet: otherOut.summary.catchment.ewrDaysNotMet,
		reserveOutlet: outletOf(otherOut),
		...over
	});
	const days = (o: ModelOutput) => o.summary.catchment.ewrDaysNotMet;

	it('lists each other application’s own change against the baseline, and sums them (not a combined run)', () => {
		const second = other({ scenarioId: 'scn-3', scenarioName: 'Approved weir', status: 'decided', outcome: 'licence_issued', runId: 'run-3', runCreatedAt: '2026-09-05T00:00:00.000Z' });
		const r = evidenceReport(input({ otherApplications: [second, other()] }));
		const c = r.cumulative;
		// Oldest run first.
		expect(c.applications.map((x) => x.scenarioName)).toEqual(['Farm one dam', 'Approved weir']);
		expect(c.applications[0]!.ewrDays).toBe(days(otherOut) - days(baseOut));
		expect(c.applications[0]!.reservePp).toBeCloseTo((outletOf(otherOut).rate! - outletOf(baseOut).rate!) * 100, 9);
		expect(c.counted).toBe(2);
		expect(c.total.ewrDays).toBe(2 * (days(otherOut) - days(baseOut)));
		expect(c.withThis!.ewrDays).toBe(c.total.ewrDays! + (days(appOut) - days(baseOut)));
		// Page 1's row no longer reads this sum (evidence-11): without an assessment it is not assessed.
		expect(r.rows.at(-1)).toMatchObject({ id: 'otherApplications', basis: COMBINED_BASIS, change: null });
	});

	it('leaves out of the sum an application run on another engine, period or runoff model, saying why', () => {
		const r = evidenceReport(input({ otherApplications: [other(), other({ scenarioId: 'scn-4', runId: 'run-4', engineVersion: '1.29.0' }), other({ scenarioId: 'scn-5', runId: 'run-5', endDate: '1994-09-30' })] }));
		const c = r.cumulative;
		expect(c.applications.map((x) => x.comparable)).toEqual([true, false, false]);
		expect(c.applications[1]!.reason).toMatch(/engine 1\.29\.0/);
		expect(c.applications[2]!.reason).toMatch(/another period/);
		// Positive control: the comparable one alone is summed.
		expect(c.counted).toBe(1);
		expect(c.total.ewrDays).toBe(days(otherOut) - days(baseOut));
	});

	it('says "None" when there is no other application, and baseline evidence has no row', () => {
		const none = evidenceReport(input());
		expect(none.rows.at(-1)).toMatchObject({ id: 'otherApplications', notAssessed: COMBINED_NONE, change: null });
		const baseline = evidenceReport(input({ application: null, changes: [], otherApplications: [other()] }));
		expect(baseline.rows.some((x) => x.id === 'otherApplications')).toBe(false);
		expect(baseline.cumulative.withThis).toBeNull();
		expect(baseline.cumulative.counted).toBe(1);
	});

	it('does not sum a list the backend cut at its cap: the row says so, § 4 still lists each', () => {
		const r = evidenceReport(input({ otherApplications: [other()], otherApplicationsTruncated: true }));
		expect(r.cumulative.truncated).toBe(true);
		expect(r.cumulative.applications).toHaveLength(1);
		expect(r.cumulative.total).toEqual({ ewrDays: null, reservePp: null });
		// Control: the same list, not cut, is summed.
		expect(evidenceReport(input({ otherApplications: [other()] })).cumulative.total.ewrDays).not.toBeNull();
	});

	it('names every application that counts but has no run of the ops it counts with, never dropping it silently (evidence-20)', () => {
		const licence = (n: number) => ({ scenarioId: `lic-${n}`, scenarioName: `Licence ${n}`, status: 'decided' as const, outcome: 'licence_issued' });
		const r = evidenceReport(
			input({
				otherApplications: [other()],
				otherApplicationsNotRun: [licence(1), { scenarioId: 'sub-1', scenarioName: 'Unrun dam', status: 'submitted', outcome: null }]
			})
		);
		expect(r.cumulative.notRun!.map((x) => x.scenarioName)).toEqual(['Licence 1', 'Unrun dam']);
		expect(r.cumulative.notRunCount).toBe(2);
		expect(r.cumulative.notRunNote).toBe(
			'Not in the table or its sum: 1 licence in force has no run of its licensed terms on this baseline (“Licence 1”), and 1 submitted application has no run of its ops on it (“Unrun dam”), so the table leaves their change out: run them from the application (a licence: Run the licensed terms) and build the report again.'
		);
		// The listed one is still in the table and its sum; the missing ones are in neither.
		expect(r.cumulative.applications.map((x) => x.scenarioId)).toEqual(['scn-2']);
		expect(r.cumulative.counted).toBe(1);
		// More than the backend listed: the rest are counted, the first three named.
		const many = evidenceReport(input({ otherApplicationsNotRun: [1, 2, 3, 4].map(licence), otherApplicationsNotRunCount: 6 }));
		expect(many.cumulative.notRunNote).toBe(
			'Not in the table or its sum: 4 licences in force have no run of their licensed terms on this baseline (“Licence 1”, “Licence 2”, “Licence 3” and 1 more), and 2 more not listed, so the table leaves their change out: run them from the application (a licence: Run the licensed terms) and build the report again.'
		);
		// Control: none missing, no line.
		const none = evidenceReport(input({ otherApplications: [other()] }));
		expect([none.cumulative.notRun, none.cumulative.notRunCount, none.cumulative.notRunNote]).toEqual([[], 0, null]);
	});

	it('says which terms each listed run applied: an issued licence’s are its licensed terms (evidence-20)', () => {
		const issued = other({ scenarioId: 'scn-3', scenarioName: 'Issued weir', status: 'decided', outcome: 'licence_issued', runId: 'run-3' });
		const r = evidenceReport(input({ otherApplications: [other(), issued] }));
		expect(Object.fromEntries(r.cumulative.applications.map((x) => [x.scenarioName, x.terms]))).toEqual({ 'Farm one dam': 'applied', 'Issued weir': 'licensed' });
	});

	it('has no Reserve change without a rule table at the outlet', () => {
		const b = stored('base', base, { ...baseOut, summary: { ...baseOut.summary, ewrAssurance: [] } });
		const c = evidenceReport(input({ baseline: b, otherApplications: [other()] })).cumulative;
		expect(c.applications[0]!.reservePp).toBeNull();
		expect(c.total.reservePp).toBeNull();
		expect(c.total.ewrDays).not.toBeNull();
	});
});

describe('page 1’s combined row: every application together (evidence-11, finding C26)', () => {
	/** A second application, Farm one's dam, and both applications together: their ops touch different farms, so they combine. */
	const withF1Dam = (m: ModelInput): ModelInput => ({
		...m,
		model: { ...m.model, nodes: m.model.nodes.map((n) => (n.id === 'F1' ? { ...n, pctRunoffToDam: 1, pctUpstreamToDam: 0, damCapacityM3: 8e5, damAreaFullM2: 2e5 } : n)) }
	});
	const otherOut = runModel(withF1Dam(base));
	const togetherOut = runModel(withF1Dam(app));
	const window = { startDate: START, endDate: '1995-09-30' };
	const cumulative = cumulativeImpact(
		{ summary: baseOut.summary, ...window },
		[
			{ id: 'scn', name: 'Farm two dam', summary: appOut.summary, ...window },
			{ id: 'scn-2', name: 'Farm one dam', summary: otherOut.summary, ...window }
		],
		{ summary: togetherOut.summary, ...window }
	);
	const assessment: EvidenceAssessmentInput = {
		id: 'asm-1',
		name: 'Both dams',
		createdAt: '2026-09-10T08:00:00.000Z',
		createdBy: 'Assessor',
		engineVersion: ENGINE_VERSION,
		report: cumulative
	};
	const others = [{ scenarioId: 'scn-2', scenarioName: 'Farm one dam', status: 'submitted' as const, outcome: null }];
	const combined = (over: Partial<EvidenceCombinedInput> = {}): EvidenceCombinedInput => ({ others, unavailable: null, conflicts: [], problems: [], assessment, pending: false, ...over });
	const days = (o: ModelOutput) => o.summary.catchment.ewrDaysNotMet;

	it('shows the combined change and the interaction, from one run of both, never a sum', () => {
		const r = evidenceReport(input({ combined: combined() }));
		const c = r.cumulative.combined!;
		expect(c.notAssessed).toBeNull();
		const outlet = cumulative.rows.find((x) => x.metric === 'ewr_days_not_met' && x.isOutlet)!;
		expect(c.ewrDays).toEqual({ baseline: outlet.baseline, combined: outlet.combined, change: outlet.combinedChange, sumOfSingles: outlet.sumOfSingles, interaction: outlet.interaction });
		// The run of both, against the baseline: the outlet is the catchment's EWR site.
		expect(c.ewrDays!.change).toBe(days(togetherOut) - days(baseOut));
		expect(c.ewrDays!.interaction).toBe(days(togetherOut) - days(baseOut) - (days(appOut) - days(baseOut)) - (days(otherOut) - days(baseOut)));
		// This one first, each with its own change alone in the assessment.
		expect(c.applications.map((x) => [x.scenarioName, x.isThis, x.ewrDays])).toEqual([
			['Farm two dam', true, days(appOut) - days(baseOut)],
			['Farm one dam', false, days(otherOut) - days(baseOut)]
		]);
		expect(c.reserveMonths).not.toBeNull();
		expect(c.assessment).toEqual({ id: 'asm-1', name: 'Both dams', createdAt: assessment.createdAt, createdBy: 'Assessor', engineVersion: ENGINE_VERSION });
		const row = r.rows.at(-1)!;
		expect(row).toMatchObject({ id: 'otherApplications', label: COMBINED_LABEL, basis: COMBINED_BASIS, notAssessed: null, baseline: outlet.baseline, application: outlet.combined });
		expect(row.change).toEqual({ run: outlet.combinedChange, band: null, bandNote: COMBINED_NO_BAND, worse: null });
		expect(row.note).toMatch(/^2 applications together: “Farm two dam” \(this one\), “Farm one dam”\. Interaction [+−]\d+ days?: .*Assessment “Both dams” \(2026-09-10, engine /);
	});

	it('is not assessed when the applications conflict, naming each conflict, and reads no figure (positive control above)', () => {
		const conflict = '"Farm two dam" op 1 (node.set) and "Farm one dam" op 1 (node.set) both change node "Farm two": damCapacityM3';
		const r = evidenceReport(input({ combined: combined({ conflicts: [conflict], assessment: null }) }));
		const c = r.cumulative.combined!;
		expect(c.notAssessed).toBe(COMBINED_CONFLICT([conflict]));
		expect(c.notAssessed).toContain(conflict);
		expect(c.conflicts).toEqual([conflict]);
		expect(c.ewrDays).toBeNull();
		expect(c.applications.every((x) => x.ewrDays === null)).toBe(true);
		expect(r.rows.at(-1)).toMatchObject({ id: 'otherApplications', notAssessed: COMBINED_CONFLICT([conflict]), change: null, baseline: null, application: null, note: null });
		// Page 1's questions carry it, so the applicant sees what the assessor will ask.
		expect(r.questions.some((q) => q.includes(conflict))).toBe(true);
		// A conflict wins over a stale assessment: never a figure beside a conflict.
		expect(evidenceReport(input({ combined: combined({ conflicts: [conflict] }) })).cumulative.combined!.ewrDays).toBeNull();
	});

	it('names an op that applies alone but not together', () => {
		const problem = '"Farm one dam" op 1 (node.add): a node named "New dam" already exists';
		const r = evidenceReport(input({ combined: combined({ problems: [problem], assessment: null }) }));
		expect(r.rows.at(-1)!.notAssessed).toBe(COMBINED_PROBLEMS([problem]));
	});

	it('says why there is no figure: not assessed yet, under way, too many, or nothing to combine', () => {
		expect(evidenceReport(input({ combined: combined({ assessment: null }) })).rows.at(-1)!.notAssessed).toBe(COMBINED_NOT_RUN(2));
		expect(evidenceReport(input({ combined: combined({ assessment: null, pending: true }) })).rows.at(-1)!.notAssessed).toBe(COMBINED_PENDING);
		expect(evidenceReport(input({ combined: combined({ unavailable: 'more than 8 applications; an assessment takes at most 8.', assessment: null }) })).rows.at(-1)!.notAssessed).toBe(
			'Not assessed: more than 8 applications; an assessment takes at most 8.'
		);
		expect(evidenceReport(input({ combined: combined({ others: [] }) })).rows.at(-1)!.notAssessed).toBe(COMBINED_NONE);
		// Baseline evidence: no page-1 row, and one other application is nothing to combine.
		const baseline = evidenceReport(input({ application: null, changes: [], combined: combined({ assessment: null }) }));
		expect(baseline.rows.some((x) => x.id === 'otherApplications')).toBe(false);
		expect(baseline.cumulative.combined!.notAssessed).toBe(COMBINED_ONE);
	});

	it('is deterministic: the same input gives the same document', () => {
		expect(canonicalJson(evidenceReport(input({ combined: combined() })))).toBe(canonicalJson(evidenceReport(input({ combined: combined() }))));
	});

	it('lists each dam the assessment worked a yield out for, with its direction together (evidence-26); none from an assessment before them', () => {
		const dam = (metric: 'dam_firm_yield' | 'dam_reliability', baseline: number, combinedV: number) => ({
			metric,
			siteNodeId: 'F1',
			site: 'Farm one',
			isOutlet: false,
			unit: metric === 'dam_firm_yield' ? 'm³/year' : 'fraction',
			higherIsWorse: false,
			baseline,
			singles: [baseline, combinedV],
			combined: combinedV,
			singleChanges: [0, combinedV - baseline],
			sumOfSingles: combinedV - baseline,
			combinedChange: combinedV - baseline,
			interaction: 0
		});
		const withDams = (y: number, r: number, onVolumes = false): EvidenceAssessmentInput => ({
			...assessment,
			report: { ...cumulative, rows: [...cumulative.rows, dam('dam_firm_yield', 100_000, y), dam('dam_reliability', 0.9, r)], dams: { nodeIds: ['F1'], onVolumes } }
		});
		const read = (a: EvidenceAssessmentInput) => evidenceReport(input({ combined: combined({ assessment: a }) })).cumulative.combined!.dams;
		const [d] = read(withDams(80_000, 0.8, true))!;
		expect(d).toEqual({
			nodeId: 'F1',
			name: 'Farm one',
			firmYield: { baseline: 100_000, combined: 80_000, change: -20_000, sumOfSingles: -20_000, interaction: 0 },
			reliability: { baseline: 0.9, combined: 0.8, change: 0.8 - 0.9, sumOfSingles: 0.8 - 0.9, interaction: 0 },
			verdict: { firmYield: 'lower', reliability: 'lower' },
			onVolumes: true
		});
		// Within the yield search's own tolerance (0.1 %): unchanged.
		expect(read(withDams(100_050, 0.95))![0]!.verdict).toEqual({ firmYield: 'unchanged', reliability: 'higher' });
		expect(read(withDams(120_000, 0.9))![0]!.verdict).toEqual({ firmYield: 'higher', reliability: 'unchanged' });
		// An assessment made before the dam rows, and a row not assessed, carry none.
		expect(read(assessment)).toEqual([]);
		expect(evidenceReport(input({ combined: combined({ assessment: withDams(80_000, 0.8), conflicts: ['x'] }) })).cumulative.combined!.dams).toEqual([]);
	});

	it('evidence-26: adds the assessment’s background at full allocation as its own labelled row set, the baseline’s figures and page 1’s row unchanged', () => {
		// Any other table stands in for the background's run: what is checked is where each figure goes.
		const bgReport = cumulativeImpact(
			{ summary: otherOut.summary, ...window },
			[
				{ id: 'scn', name: 'Farm two dam', summary: togetherOut.summary, ...window },
				{ id: 'scn-2', name: 'Farm one dam', summary: otherOut.summary, ...window }
			],
			{ summary: togetherOut.summary, ...window }
		);
		const background = { label: 'Existing authorised use (full allocation)', runLabel: 'At full allocation', report: bgReport };
		const plain = evidenceReport(input({ combined: combined() }));
		const r = evidenceReport(input({ combined: combined({ assessment: { ...assessment, background } }) }));
		const c = r.cumulative.combined!;
		const outlet = bgReport.rows.find((x) => x.metric === 'ewr_days_not_met' && x.isOutlet)!;
		expect(c.background).toEqual({
			label: background.label,
			runLabel: 'At full allocation',
			ewrDays: { baseline: outlet.baseline, combined: outlet.combined, change: outlet.combinedChange, sumOfSingles: outlet.sumOfSingles, interaction: outlet.interaction },
			reserveMonths: expect.objectContaining({ baseline: expect.any(Number) })
		});
		// Never in the baseline's place: its measures, the applications' changes and page 1's row are the baseline's.
		expect(c.ewrDays).toEqual(plain.cumulative.combined!.ewrDays);
		expect(c.applications).toEqual(plain.cumulative.combined!.applications);
		expect(r.rows.at(-1)).toEqual(plain.rows.at(-1));
		// Without one, or when not assessed, there is none.
		expect(plain.cumulative.combined!.background).toBeNull();
		expect(evidenceReport(input({ combined: combined({ assessment: { ...assessment, background }, conflicts: ['x'] }) })).cumulative.combined!.background).toBeNull();
	});
});

describe('page 1’s licence impact by year class (evidence-5, issue #53 R7)', () => {
	const catchment = (out: ModelOutput, key: string) => out.series.find((s) => s.nodeId === null && s.key === key)!.values.map((v) => (Number.isNaN(v) ? null : v));
	const impact = {
		yearClassMethod: 'auto' as const,
		siteNodeId: null,
		series: { backgroundNatural: catchment(baseOut, 'natural_flow'), backgroundEwrShortfall: catchment(baseOut, 'ewr_shortfall'), applicationEwrShortfall: catchment(appOut, 'ewr_shortfall') }
	};

	it('carries the engine’s board for the two runs, built from their stored series', () => {
		const r = evidenceReport(input({ impact }));
		expect(r.version).toBe('evidence-26');
		expect(r.licenceImpact?.result.status).toBe('ok');
		expect(r.licenceImpact?.result).toEqual({ status: 'ok', impact: licenceImpactByYearClass({ background: baseOut, application: appOut, yearClassMethod: 'auto' }) });
	});

	it('says the board wasn’t built without its inputs, and has none for baseline evidence', () => {
		expect(evidenceReport(input()).licenceImpact?.result).toEqual({ status: 'unavailable', reason: 'notBuilt', detail: null });
		expect(evidenceReport(input({ application: null, changes: [], impact })).licenceImpact).toBeNull();
	});
});

describe('§ 6 the applicant’s demand objects and their sources (evidence-9)', () => {
	const obj = (id: string, nodeId: string, over: Partial<DemandObject> = {}): DemandObject => ({
		id,
		nodeId,
		name: id,
		category: 'other',
		sizing: 'monthly',
		monthlyM3Day: new Array(12).fill(20),
		count: null,
		litresPerUnitDay: null,
		lossPct: 0,
		monthlyFactor: null,
		returnPct: 0,
		priority: 'first',
		destination: 'internal',
		enabled: true,
		note: '',
		...over
	});
	// The baseline: on Farm two (the applicant's) a village sized per capita, a packshed with no source and an old dip; on Farm one a metered town.
	const village = obj('d1', 'F2', { name: 'Farm village', category: 'domestic', sizing: 'perUnit', monthlyM3Day: null, count: 200, litresPerUnitDay: 230, source: 'perCapita', note: 'Census 2022' });
	const packshed = obj('d2', 'F2', { name: 'Packshed', category: 'industrial' });
	const dip = obj('d3', 'F2', { name: 'Old dip', category: 'livestock', source: 'other', note: 'Estimate' });
	const town = obj('d4', 'F1', { name: 'Town', category: 'municipal', source: 'meter', note: 'Bulk meter' });
	const wash = obj('d5', 'F2', { name: 'Citrus washing', monthlyM3Day: new Array(12).fill(50), source: 'meter', note: 'Meter 7, 2024–25' });
	const withObjects = (i: ModelInput, objects: DemandObject[]): ModelInput => ({ ...i, model: { ...i.model, demandObjects: objects } });
	const b6 = withObjects(base, [village, packshed, dip, town]);
	// The application doubles the village, keeps the packshed, removes the dip and adds the washing line.
	const a6 = withObjects(app, [{ ...village, count: 400 }, packshed, town, wash]);
	const bOut = runModel(b6);
	const aOut = runModel(a6);
	const ops = [
		{ op: 'demandObject.set', demandObjectId: 'd1', field: 'count', value: 400 },
		{ op: 'demandObject.remove', demandObjectId: 'd3' },
		{ op: 'demandObject.add', demandObject: wash }
	];
	const input6 = (aModel: ModelInput = a6, aSummary = aOut) => {
		const i = input({ baseline: stored('base', b6, bOut) });
		return { ...i, application: { ...i.application!, ...stored('app', aModel, aSummary), scenario: { ...i.application!.scenario, ops: ops as never, classified: ['proposal', 'proposal', 'proposal'] as never } } };
	};
	const r = evidenceReport(input6());
	const d = r.demandObjects!;
	const result = (out: ModelOutput, id: string) => out.summary.farms.flatMap((f) => f.demandObjects ?? []).find((o) => o.id === id)!;

	it('lists every object on the applicant’s units, in the application’s order then the removed, and none on another’s unit', () => {
		expect(r.version).toBe('evidence-26');
		expect(d.notAssessed).toBeNull();
		expect(d.objects.map((o) => [o.id, o.change])).toEqual([
			['d1', 'changed'],
			['d2', 'unchanged'],
			['d5', 'added'],
			['d3', 'removed']
		]);
		expect(d.objects.every((o) => o.unit === 'Farm two' && o.nodeId === 'F2')).toBe(true);
	});

	it('carries each one’s sizing, source and note verbatim, as the application ran it (the baseline, for one it removes)', () => {
		const [v, p, w, x] = d.objects;
		expect(v).toMatchObject({ name: 'Farm village', category: 'domestic', sizing: 'perUnit', count: 400, litresPerUnitDay: 230, lossPct: 0, monthlyM3Day: null, source: 'perCapita', note: 'Census 2022' });
		expect(p).toMatchObject({ sizing: 'monthly', monthlyM3Day: new Array(12).fill(20), count: null, litresPerUnitDay: null, source: null, note: '' });
		expect(w).toMatchObject({ source: 'meter', note: 'Meter 7, 2024–25', monthlyM3Day: new Array(12).fill(50) });
		expect(x).toMatchObject({ name: 'Old dip', source: 'other', note: 'Estimate' });
	});

	it('gives each run’s mean demand from its own summary, and null where the run hasn’t the object', () => {
		for (const o of d.objects) {
			expect(o.demandA, o.id).toBe(o.change === 'added' ? null : result(bOut, o.id).avgDemandM3Day);
			expect(o.demandB, o.id).toBe(o.change === 'removed' ? null : result(aOut, o.id).avgDemandM3Day);
			expect(o.suppliedB, o.id).toBe(o.change === 'removed' ? null : result(aOut, o.id).fractionSupplied);
		}
		// A village of 400 at 230 l a day is 92 m³/day.
		expect(d.objects[0]!.demandB).toBeCloseTo(92, 6);
		expect(d.objects[0]!.demandA).toBeCloseTo(46, 6);
	});

	it('shares their demand in the application by source, as the run’s table does, not recorded last', () => {
		const live = d.objects.filter((o) => o.demandB !== null);
		expect(d.bySource).toEqual(demandSourceShares(live.map((o) => ({ source: o.source, avgDemandM3Day: o.demandB! }))));
		expect(d.bySource.map((s) => s.source)).toEqual(['meter', 'perCapita', null]);
		expect(d.bySource.reduce((s, x) => s + x.share, 0)).toBeCloseTo(1, 12);
		expect(d.demandM3Day).toBeCloseTo(50 + 92 + 20, 6);
	});

	it('flags most of the demand not metered, with the share not recorded, and asks for the missing source', () => {
		const f = r.flags.find((x) => x.id === 'demandSource');
		expect(f?.level).toBe('caution');
		expect(f?.text).toBe('Most of the applicant’s demand objects’ demand isn’t from meter records: 31 % is, and 12 % has no source recorded (§ 6).');
		expect(r.questions.some((q) => q.startsWith('1 of the applicant’s demand objects has no source recorded (§ 6)'))).toBe(true);
	});

	it('keeps the sources’ notes off page 1: they print in § 6 only', () => {
		const page1 = JSON.stringify({ identity: r.identity, flags: r.flags, rows: r.rows, questions: r.questions });
		for (const note of ['Census 2022', 'Meter 7', 'Estimate']) expect(page1).not.toContain(note);
	});

	it('positive control: all of it metered, no flag and no question', () => {
		const metered = withObjects(a6, a6.model.demandObjects!.map((o) => ({ ...o, source: 'meter' as const })));
		const m = evidenceReport(input6(metered));
		expect(m.demandObjects!.bySource.map((s) => [s.source, s.share])).toEqual([['meter', 1]]);
		expect(m.flags.some((x) => x.id === 'demandSource')).toBe(false);
		expect(m.questions.some((q) => q.includes('(§ 6)'))).toBe(false);
	});

	it('leaves a disabled object out of the shares, with no demand', () => {
		const off = withObjects(a6, a6.model.demandObjects!.map((o) => (o.id === 'd2' ? { ...o, enabled: false } : o)));
		const m = evidenceReport(input6(off, runModel(off))).demandObjects!;
		expect(m.objects.find((o) => o.id === 'd2')).toMatchObject({ enabled: false, change: 'changed', demandB: null, suppliedB: null });
		expect(m.bySource.map((s) => s.source)).toEqual(['meter', 'perCapita']);
	});

	it('counts an object on a unit the application adds as the applicant’s', () => {
		const added = { ...a6, model: { ...a6.model, nodes: [...a6.model.nodes, node({ id: 'N', name: 'New farm', downstreamNodeId: 'G' })], demandObjects: [...a6.model.demandObjects!, obj('d6', 'N', { name: 'Lodge', source: 'aadd' })] } };
		const m = evidenceReport(input6(added, runModel(added))).demandObjects!;
		expect(m.objects.find((o) => o.id === 'd6')).toMatchObject({ unit: 'New farm', change: 'added', source: 'aadd' });
		expect(m.objects.some((o) => o.id === 'd4')).toBe(false);
	});

	it('says so when the applicant has none, never flags it, and has no section for baseline evidence', () => {
		const none = evidenceReport(input());
		expect(none.demandObjects).toEqual({ notAssessed: DEMAND_OBJECTS_NONE, objects: [], bySource: [], demandM3Day: 0 });
		expect(none.flags.some((x) => x.id === 'demandSource')).toBe(false);
		expect(evidenceReport(input({ application: null, changes: [] })).demandObjects).toBeNull();
	});
});

describe('§ 1’s locality map (evidence-12)', () => {
	const sq = (lon: number, lat: number, d: number): [number, number][] => [
		[lon, lat],
		[lon + d, lat],
		[lon + d, lat + d],
		[lon, lat + d],
		[lon, lat]
	];
	const feature = (kind: EvidenceMapFeatureInput['kind'], nodeId: string | null, geometry: EvidenceMapFeatureInput['geometry'], name = ''): EvidenceMapFeatureInput => ({
		kind,
		name,
		nodeId,
		geometry,
		updatedAt: '2026-09-30T08:00:00.000Z',
		source: null
	});
	const features = [
		feature('catchment_boundary', null, { type: 'Polygon', coordinates: [sq(21.3, -33.7, 0.1)] }),
		feature('farm_parcel', 'F1', { type: 'Polygon', coordinates: [sq(21.36, -33.66, 0.02)] }, 'Farm one parcel'),
		feature('farm_parcel', 'F2', { type: 'Polygon', coordinates: [sq(21.31, -33.69, 0.03)] }),
		feature('gauge', 'G', { type: 'Point', coordinates: [21.35, -33.65] })
	];

	it('is null when the project has no map features (the report says so), and the report still builds', () => {
		expect(evidenceReport(input()).localityMap).toBeNull();
		expect(evidenceReport(input({ mapFeatures: [] })).localityMap).toBeNull();
	});

	it('names the applicant’s unit from the run’s model, draws the other unit neutrally, and the gauge by its node’s name', () => {
		const loc = evidenceReport(input({ mapFeatures: features })).localityMap!;
		expect(loc.applicant).toBe(true);
		expect(loc.features.map((f) => [f.layer, f.label])).toEqual([
			['boundary', null],
			['parcel', null],
			['applicantParcel', 'Farm two'],
			['gauge', 'Gauge']
		]);
		// The other unit's parcel carries nothing that says whose it is.
		expect(JSON.stringify(loc)).not.toContain('Farm one');
		expect(JSON.stringify(loc)).not.toContain('F1');
	});

	it('baseline evidence has no applicant: every parcel is drawn alike, none named', () => {
		const loc = evidenceReport(input({ application: null, mapFeatures: features })).localityMap!;
		expect(loc.applicant).toBe(false);
		expect(loc.features.filter((f) => f.layer === 'parcel')).toHaveLength(2);
		expect(loc.features.some((f) => f.layer === 'applicantParcel')).toBe(false);
	});

	it('is the same document for the same features, so a pack’s hash covers it', () => {
		const a = canonicalJson(evidenceReport(input({ mapFeatures: features })).localityMap);
		const b = canonicalJson(evidenceReport(input({ mapFeatures: structuredClone(features) })).localityMap);
		expect(b).toBe(a);
	});
});

describe('observed wet days (evidence-21; Sentinel-2 beside WOfS from evidence-24)', () => {
	// Invented WOfS and Sentinel-2 rows on Farm two's dam (the applicant's) and Farm one's (a neighbour's), inside the baseline's period.
	const day = (n: number) => new Date(Date.parse(`${input().baseline.startDate}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
	const dams = [
		{
			featureId: 'd2',
			name: '',
			nodeId: 'F2',
			rows: [
				{ source: 'wofs' as const, date: day(3), wetAreaM2: 1800, pctObserved: 100 },
				{ source: 'wofs' as const, date: day(11), wetAreaM2: 0, pctObserved: 99.5 },
				{ source: 'wofs' as const, date: day(19), wetAreaM2: 0, pctObserved: 97 },
				{ source: 's2' as const, date: day(19), wetAreaM2: 1200, pctObserved: 60 },
				{ source: 's2' as const, date: day(24), wetAreaM2: 0, pctObserved: 100 }
			]
		},
		{ featureId: 'd1', name: 'Neighbour dam', nodeId: 'F1', rows: [{ source: 's2' as const, date: day(3), wetAreaM2: 1, pctObserved: 100 }] }
	];

	it('counts the applicant’s own dams over the baseline’s period, each source and together, named from the run’s model, and never a neighbour’s', () => {
		const r = evidenceReport(input({ damObservations: dams }));
		const s = r.damObservations as EvidenceDamObservations;
		expect(s).toMatchObject({ version: 'dam-obs-2', startDate: r.identity.baseline.startDate, endDate: r.identity.baseline.endDate });
		expect(s.sources.map((x) => [x.source, x.citation])).toEqual([
			['s2', `Contains modified Copernicus Sentinel data ${day(19).slice(0, 4)}${day(19).slice(0, 4) === day(24).slice(0, 4) ? '' : `–${day(24).slice(0, 4)}`}, processed by Digital Earth Africa`],
			['wofs', 'Digital Earth Africa WOfS, CC BY 4.0']
		]);
		expect(s.dams).toEqual([
			{
				featureId: 'd2',
				name: 'Farm two',
				nodeId: 'F2',
				// day 3 wet, day 11 dry, day 19 wet (Sentinel-2's 12 pixels over WOfS's clouded view), day 24 dry.
				observedDates: 4,
				wetDates: 2,
				dryDates: 2,
				inconclusiveDates: 0,
				sources: {
					s2: {
						observedDates: 2,
						wetDates: 1,
						dryDates: 1,
						inconclusiveDates: 0,
						dates: [
							[day(19), 1200, 60],
							[day(24), 0, 100]
						]
					},
					wofs: {
						observedDates: 3,
						wetDates: 1,
						dryDates: 1,
						inconclusiveDates: 1,
						dates: [
							[day(3), 1800, 100],
							[day(11), 0, 99.5],
							[day(19), 0, 97]
						]
					}
				}
			}
		]);
	});

	it('is null for baseline evidence and a team scenario, which name no one’s farm', () => {
		expect(evidenceReport(input({ application: null, damObservations: dams })).damObservations).toBeNull();
		const i = input({ damObservations: dams });
		expect(evidenceReport({ ...i, application: { ...i.application!, scenario: { ...i.application!.scenario, origin: 'team' } } }).damObservations).toBeNull();
	});

	it('is an empty list for an applicant with no observations yet', () => {
		expect(evidenceReport(input()).damObservations).toMatchObject({ dams: [] });
	});
});

describe('calibration zones (evidence-22, issue #555; periods and parameter sources from evidence-25, issue #659)', () => {
	// The baseline with the weir S as a calibration zone's gauge (Farm two above it), Per unit flow generation.
	const zin = baseInput({ midGauge: true });
	zin.settings.unitRain = { mode: 'perUnit' } as never;
	const zone = { nodeId: 'S', enabled: true, calibrationStart: null, calibrationEnd: null, calibrationFlowKind: null, calibrationExclusions: [], qualityFlags: null, gr4j: { x1: 400, x2: 0, x3: 80, x4: 1.9 }, fitRecord: null };
	zin.settings.calibrationZones = [zone] as never;
	const sOut = runModel(zin).series.find((s) => s.nodeId === 'S' && s.key === 'outflow')!.values;
	zin.series['flow_observed_m3s@S'] = { startDate: START, values: sOut.map((q) => q / 86_400) };
	const zout = runModel(zin);

	it('lists every zone upstream first, the site’s own zone last, with its parameters, fit and statistics', () => {
		const r = evidenceReport(input({ application: null, baseline: stored('zb', zin, zout) }));
		expect(r.version).toBe('evidence-26');
		expect(r.calibrationZones).toEqual([
			{
				nodeId: 'S',
				name: 'Weir',
				units: 1,
				areaKm2: 15,
				params: { x1: 400, x2: 0, x3: 80, x4: 1.9 },
				fitted: true,
				fit: null,
				stats: expect.objectContaining({ fitStatus: 'notFitted' }),
				kind: 'gauge',
				// evidence-25 (issue #659): the location's period and each unit's parameter source.
				window: { start: null, end: null },
				members: [{ nodeId: expect.any(String), name: 'Farm two', how: 'zone' }]
			},
			expect.objectContaining({ nodeId: null, name: 'Gauge', units: 1, areaKm2: 25, fitted: true, fit: null, window: { start: null, end: null }, members: [expect.objectContaining({ how: 'zone' })] })
		]);
		// The zone's gauge scored its own record (its outflow, unchanged): a perfect fit.
		expect(r.calibrationZones![0]!.stats!.nse).toBeCloseTo(1, 9);
		// A zone above the site with no stored fit has no validation: flagged.
		expect(r.flags.find((f) => f.id === 'zoneNoFit')?.text).toBe('Validation not assessed for the calibration zone at Weir: its parameters don’t come from a stored automatic fit.');
	});

	it('is null, with no zone flag, when the baseline ran one parameter set', () => {
		const r = evidenceReport(input());
		expect(r.calibrationZones).toBeNull();
		expect(r.flags.some((f) => f.id === 'zoneNoFit')).toBe(false);
	});
});

describe('§ 8 future yield (evidence-23, issue #621)', () => {
	// A stored result of the pack fixture's two runs (testing/packBundle.ts), as the backend found it.
	const fyBase = packFixtureInput();
	fyBase.model.nodes = fyBase.model.nodes.map((n) => (n.id === 'F1' ? { ...n, ...FUTURE_FIXTURE_DAM } : n));
	const fyApp: ModelInput = { ...fyBase, model: { ...fyBase.model, cropAreas: fyBase.model.cropAreas.map((a) => ({ ...a, areaM2: 600_000 })) } };
	const result = runFutureYield({ baseline: fyBase, application: fyApp, nodeId: 'F1', ownedNodeIds: ['F1'], factors: fixtureFactorTable() });
	const found = { result, createdAt: '2026-10-29T08:00:00.000Z', createdBy: 'Analyst' };

	it('freezes the stored result whole, with NASA’s quoted caveat, and passes the check on whole windows', () => {
		const r = evidenceReport(input({ futureYield: found }));
		expect(r.version).toBe('evidence-26');
		const s = r.futureYield!;
		expect(s).toMatchObject({ status: 'ok', createdAt: found.createdAt, createdBy: 'Analyst', complete: true, fewModels: true, models: ['SYN-A', 'SYN-B', 'SYN-C'] });
		if (s.status !== 'ok') throw new Error('unreachable');
		expect(s.cases).toEqual(result.cases);
		expect(s.factors).toEqual(result.factors);
		expect(s.caveat).toEqual(FUTURE_YIELD_CAVEAT);
		const check = r.checks.find((c) => c.id === 'futureYield')!;
		expect(futureCaveatPending()).toBe(false);
		expect(check).toMatchObject({ passed: true, refuses: false, blocksIssue: true });
		expect(check.detail).toBe(`3 climate models, whole windows, NASA’s caveat quoted from ${FUTURE_YIELD_CAVEAT.nasa.source} (read 2026-11-01).`);
		// Positive control: the same report without § 8 has no such check.
		expect(evidenceReport(input()).checks.some((c) => c.id === 'futureYield')).toBe(false);
	});

	it('holds it from issue on factors from part of a window, saying so', () => {
		const partial = runFutureYield({ baseline: fyBase, application: fyApp, nodeId: 'F1', ownedNodeIds: ['F1'], factors: fixtureFactorTable(3, { partial: true }) });
		const r = evidenceReport(input({ futureYield: { ...found, result: partial } }));
		expect(r.futureYield).toMatchObject({ status: 'ok', complete: false });
		const check = r.checks.find((c) => c.id === 'futureYield')!;
		expect(check.passed).toBe(false);
		expect(check.detail).toContain('the change factors rest on part of their 30-year windows');
		expect(check.fix).toContain('Load every year of the windows into the copy');
	});

	it('holds it from issue when the boundary changed or went since, and prints an unrecorded one without holding it (issue #889)', () => {
		// The same boundary: no key, as before (a pack drafted from it keeps the manifest it had).
		expect('boundary' in evidenceReport(input({ futureYield: { ...found, boundary: 'same' } })).futureYield!).toBe(false);
		const changed = evidenceReport(input({ futureYield: { ...found, boundary: 'changed' } }));
		expect(changed.futureYield).toMatchObject({ status: 'ok', boundary: 'changed' });
		const c = changed.checks.find((x) => x.id === 'futureYield')!;
		expect(c).toMatchObject({ passed: false, blocksIssue: true });
		expect(c.detail).toBe('the catchment boundary has been drawn again since the change factors were read over it.');
		expect(c.fix).toBe('Run the future yield again, so its factors are read over the boundary as it is now.');
		const gone = evidenceReport(input({ futureYield: { ...found, boundary: 'none' } })).checks.find((x) => x.id === 'futureYield')!;
		expect(gone.passed).toBe(false);
		expect(gone.fix).toContain('Draw or upload the catchment boundary on the Map tab');
		const unrecorded = evidenceReport(input({ futureYield: { ...found, boundary: 'unrecorded' } }));
		expect(unrecorded.futureYield).toMatchObject({ boundary: 'unrecorded' });
		expect(unrecorded.checks.find((x) => x.id === 'futureYield')!.passed).toBe(true);
	});

	it('says Not assessed when none was run, and is null for baseline evidence or while it is off', () => {
		const r = evidenceReport(input({ futureYield: { notRun: true } }));
		expect(r.futureYield).toMatchObject({ status: 'notRun', note: expect.stringMatching(/^Not assessed: the future yield hasn’t been run/) });
		expect(r.checks.some((c) => c.id === 'futureYield')).toBe(false);
		expect(evidenceReport(input({ application: null, futureYield: found })).futureYield).toBeNull();
		expect(evidenceReport(input()).futureYield).toBeNull();
	});
});
