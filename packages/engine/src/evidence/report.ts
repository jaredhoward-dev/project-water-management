// Builds the licensing evidence report (issue #71; docs/design/evidence-report.md,
// docs/evidence-report.md) from what the backend read. Pure and deterministic:
// the same input gives the same document, so an issued pack's manifest can be
// rebuilt and hashed. Every figure comes from the runs' own stored summaries
// and the stored ensembles, by the same definitions the compare page and the
// ensemble use (G14): nothing here re-runs the model.
import { evidenceRegionalPrior } from './regionalPrior';
import { chosenReserveGrid, EWR_RESERVE_TABLE_LABELS, resolveEwrDailySource, type OutletEwrInfo } from '../reserve/dailySource';
import {
	allocationStatus,
	DEFAULT_ALLOCATION_TOLERANCE,
	type AllocationComparison,
	type AllocationNodeComparison,
	type AllocationSourceComparison,
	type AllocationWaterSource,
	type AllocationYear
} from '../allocations/compare';
import { holdersWithin, shownWithin, waterYearWithin, type HeldVolume } from '../allocations/holders';
import { FARMER_K } from '../views/farmView';
import { ALLOCATION_MODE_LABEL } from '../allocations/mode';
import { errataFor, type Erratum } from '../liability/errata';
import type { EwrAssuranceSite } from '../reserve/assurance';
import { ewrSourceConfidence, isEwrCategory } from '../reserve/rules';
import type { Band } from '../uncertainty/bands';
import { calendarMonthOf, monthName } from '../uncertainty/ensemble';
import type { PairedSummary } from '../uncertainty/paired';
import { NO_FLOW_M3_DAY } from '../reserve/riverMeasures';
import type { ScenarioOp } from '../scenario/ops';
import type { NetworkNode, ProjectModel, RunSummary } from '../project';
import { canonicalJson } from '../manifest';
import type { CumulativeReport } from '../scenario/cumulative';
import { demandSourceShares, type DemandSourceShare } from '../network/demandSources';
import { declaredRuleError, declaredRuleMismatches, type DeclaredRuleScope, type DeclaredUncertaintyRule } from '../uncertainty/options';
import { ENGINE_VERSION, ENSEMBLE_MEASURES_SINCE } from '../version';
import { licenceImpactSection } from './impact';
import { authorisedUnavailable } from './authorised';
import { localitySection } from './locality';
import { damObservationsSection } from './damObservations';
import { calibrationZoneFitVersions, calibrationZoneFlags, calibrationZonesSection, headlineFitRecord } from './calibrationZones';
import { FUTURE_YIELD_CAVEAT, futureCaveatPending, futureFactorsComplete, type FutureYieldCaveat } from './future';
import { proposedRiverWorks, riverWorks, riverWorksName, unboundedRiverWorks, type RiverWorks } from './riverWorks';
import {
	ALTERNATIVES_MAX,
	EVIDENCE_REPORT_VERSION,
	type EvidenceAllocationCounts,
	type EvidenceAllocations,
	type EvidenceAllocationSource,
	type EvidenceCapYears,
	type EvidenceAllocationUnit,
	type EvidenceAllocationYear,
	type EvidenceChange,
	type EvidenceCheck,
	type EvidenceCombined,
	type EvidenceCombinedInput,
	type EvidenceCombinedDam,
	type EvidenceCombinedMeasure,
	type EvidenceCombinedVerdict,
	type EvidenceCumulative,
	type EvidenceCumulativeApplication,
	type EvidenceDemandObject,
	type EvidenceAlternative,
	type EvidenceAlternativeCell,
	type EvidenceAlternativeInput,
	type EvidenceDemandObjects,
	type EvidenceEnsembleInput,
	type EvidenceEnsembleRef,
	type EvidenceFlag,
	type EvidenceFutureYield,
	type EvidenceInput,
	type EvidenceMonthChange,
	type EvidenceOtherApplicationInput,
	type EvidenceCombinedOtherInput,
	type EvidenceReport,
	type EvidenceRow,
	type EvidenceRunInput,
	type EvidenceScenarioInput,
	type EvidenceServedWhileFailing,
	type EvidenceSite,
	type EvidenceSiteMonth,
	type EvidenceUser,
	type EvidenceWula
} from './types';
import type { OpClass } from '../scenario/overrides';
import { NO_WULA, wulaApplies, wulaTie } from '../scenario/wula';

const DAYS_PER_YEAR = 365.25;

/** The two EWRs a report measures against, said the same way everywhere (persona E: "label each measure's basis"). */
export const BASIS_PRAGMATIC = 'Pragmatic EWR: the daily requirement the app curtails to, at the outlet';
export const basisReserve = (source: string) => `Reserve rule table (${source}): assurance rules, complete months`;
/**
 * The daily outlet EWR a run was judged by, in words (ER-NEW-H8): the pragmatic EWR, or, with
 * settings.ewrDailySource (§2.9f, summary.catchment.outletEwr), the Desktop Reserve Model table it read.
 */
function dailyEwrWords(info: OutletEwrInfo | undefined): string | null {
	if (!info) return null;
	return info.method === 'tab'
		? 'Desktop Reserve Model TAB monthly flows'
		: `Desktop Reserve Model percentile tables (${EWR_RESERVE_TABLE_LABELS[info.reserveTable ?? 'total']})`;
}
/** The outlet rows' basis: BASIS_PRAGMATIC, or the DRM table the runs' daily EWR came from (the baseline's; the application's when only it has one). */
export function basisDaily(b: EvidenceRunInput, a: EvidenceRunInput | null): string {
	const words = dailyEwrWords(b.summary.catchment?.outletEwr ?? a?.summary.catchment?.outletEwr);
	return words ? `${words}: the daily requirement the app curtails to, at the outlet` : BASIS_PRAGMATIC;
}

/** What a band is, and isn't (D-U3): printed beside every rule. */
export const BAND_FOOTNOTE =
	'A band is the range across the parameter sets kept by rule R1, not a confidence interval. "Worse in k of n" counts the sets in which the application is worse. The bands cover the runoff model’s parameters (and the pan coefficient and rain source where the rule varies them) only, not the demand, the EWR tables or the network.';

/** Why a row has no band (D-U1, D-U6). */
export const NO_BAND = {
	notDeclared: 'no band: no uncertainty rule is declared for this project',
	noEnsemble: 'no band: no ensemble on the declared rule',
	noPaired: 'no band: the application has no paired ensemble on the cited one',
	gated: (k: number, n: number) => `no band: not enough accepted parameter sets (${k} of ${n})`,
	notCarried: 'no band: the ensemble doesn’t carry this measure yet',
	noPairs: 'no band: no parameter set has this measure in both runs',
	noOwnInBaseline: 'no band: the baseline has no unit of the applicant’s with demand to compare with',
	olderEnsemble: (version: string) => `no band: the ensemble was stored before engine ${version}, which added this measure; run a new one to band it`,
	baseline: 'no band'
} as const;

/** A no-flow day, in words (NO_FLOW_M3_DAY). */
export const BASIS_NO_FLOW = `Simulated outflow at the outlet below 1 L/s (${NO_FLOW_M3_DAY} m³/day, a gauge’s 0.000 m³/s), every day of the run`;

/** Why a run has no figure for a measure added in engine 1.33.0. */
const beforeMeasures = (what: string) => `Not assessed: ${what} made before engine ${ENSEMBLE_MEASURES_SINCE}, which added this measure; run the model again.`;

/** Which of a project's declared rule the stored settings hold, or null when none is (or it is malformed). */
export function declaredRuleOf(run: Pick<EvidenceRunInput, 'inputs'>): DeclaredUncertaintyRule | null {
	const v = (run.inputs?.settings as { evidenceUncertaintyRule?: unknown } | undefined)?.evidenceUncertaintyRule;
	return v !== undefined && v !== null && declaredRuleError(v) === null ? (v as DeclaredUncertaintyRule) : null;
}

// The headline location's fit record (engine 1.110.0, issue #659): a gauge's row, or the top level.
const fitVersion = (run: EvidenceRunInput): string | null => ((headlineFitRecord(run.inputs) as { engineVersion?: unknown } | null)?.engineVersion as string | undefined) ?? null;

/**
 * The ensemble the report cites (G4): the **first** complete, unpaired
 * ensemble on the baseline that followed the declared rule. Not the newest or
 * the kindest: with the seed drawn by the database, citing the first one
 * leaves nothing to re-roll. Every other start is listed in the ledger.
 * `scope` (EvidenceInput.declaredScope, ER-38): the rule's rain sources and
 * records on the baseline run, so an ensemble that narrowed them isn't cited.
 */
export function citedEnsemble(rows: readonly EvidenceEnsembleInput[], rule: DeclaredUncertaintyRule | null, scope?: DeclaredRuleScope | null): EvidenceEnsembleInput | null {
	if (!rule) return null;
	const ok = rows.filter((r) => r.baselineId === null && r.status === 'complete' && r.summary && declaredRuleMismatches(rule, r.options, scope).length === 0);
	return oldestFirst(ok)[0] ?? null;
}

/**
 * The ensemble a report on `input` cites: citedEnsemble with the rule's scope, and none when the scope couldn't be
 * worked out (declaredScopeUnavailable, ER-38): the rule can't then be checked, so nothing is cited as following it.
 */
const citedOf = (input: Pick<EvidenceInput, 'ensembles' | 'declaredScope' | 'declaredScopeUnavailable'>, rule: DeclaredUncertaintyRule | null) =>
	rule && input.declaredScopeUnavailable ? null : citedEnsemble(input.ensembles.baseline, rule, input.declaredScope);

/** The paired ensemble on the application that re-ran the cited one: the first complete one. */
export function citedPaired(rows: readonly EvidenceEnsembleInput[], cited: EvidenceEnsembleInput | null): EvidenceEnsembleInput | null {
	if (!cited) return null;
	return oldestFirst(rows.filter((r) => r.baselineId === cited.id && r.status === 'complete' && r.paired))[0] ?? null;
}

const oldestFirst = <T extends { createdAt: string; id: string }>(rows: readonly T[]): T[] =>
	[...rows].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** What to enter for each kind of unbounded river abstraction, in the check's fix. */
function capacityFix(ws: readonly RiverWorks[]): string {
	const kinds = new Set(ws.map((w) => w.kind));
	const parts: string[] = [];
	if (kinds.has('pump')) parts.push('enter the river pump’s capacity (Network › the unit › Supply, pumps × m³/h)');
	if (kinds.has('noDam')) parts.push('give a unit without a dam the run of river supply rule, with a pump capacity');
	if (kinds.has('user')) parts.push('enter the other water user’s pump capacity (Network › the user)');
	if (kinds.has('offtake')) parts.push('give the off-take a rate that is a number (Transfers)');
	if (kinds.has('abstraction')) parts.push('enter the river abstraction’s pump capacity (Network › the unit › Water for the crops or the demand object)');
	const text = parts.join('; ');
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Every check the report makes on its inputs, in the order the board lists them. */
export function evidenceChecks(input: EvidenceInput): EvidenceCheck[] {
	const b = input.baseline;
	const a = input.application;
	const out: EvidenceCheck[] = [];
	const add = (c: Omit<EvidenceCheck, 'fix'> & { fix?: string }) => out.push({ ...c, fix: c.passed ? null : (c.fix ?? null) });

	const last = input.nominations.at(-1);
	const current = !!last && !last.withdrawn && last.runId === b.id;
	add({
		id: 'nominated',
		label: 'The baseline is the project’s current nominated evidence run',
		passed: current,
		detail: current
			? `Nominated ${day(last!.nominatedAt)}${last!.nominatedBy ? ` by ${last!.nominatedBy}` : ''}.`
			: !last
				? 'No run of this project has been nominated as evidence.'
				: last.withdrawn
					? `The nomination was withdrawn on ${day(last.nominatedAt)}: no run is the evidence now.`
					: `The current nomination is another run${last.runLabel ? ` (“${last.runLabel}”)` : ''}, nominated ${day(last.nominatedAt)}.`,
		refuses: true,
		blocksIssue: true,
		fix: a ? 'Run the application again on the current nominated run (rebase the scenario).' : 'Nominate this run as evidence, with a reason, or open the report of the nominated run.'
	});
	const legacy = b.runoffModel === 'legacy';
	add({
		id: 'notLegacy',
		label: 'The baseline runs a current runoff model',
		passed: !legacy,
		detail: legacy ? 'The legacy runoff model (the original workbook’s) does not conserve water at the event scale (audit H1): workbook comparison only.' : `Runoff model ${modelName(b.runoffModel)}.`,
		refuses: true,
		blocksIssue: true,
		fix: 'Run the model again: every run since engine 1.0.0 uses GR4J.'
	});
	const forecast = b.trigger === 'forecast' || a?.trigger === 'forecast';
	add({
		id: 'notForecast',
		label: 'Neither run is a forecast run',
		passed: !forecast,
		detail: forecast ? 'A forecast run’s last days are modelled on forecast rain; evidence is judged on the record.' : 'Both runs are runs of the record.',
		refuses: true,
		blocksIssue: true,
		fix: 'Use an ordinary run of the model.'
	});
	if (a) {
		const sameBase = a.scenario.baseRunId === b.id;
		add({
			id: 'base',
			label: 'The application was run on this baseline',
			passed: sameBase,
			detail: sameBase ? 'Its scenario’s base run is the baseline.' : 'The application’s scenario was run on another base run.',
			refuses: true,
			blocksIssue: true,
			fix: 'Rebase the scenario onto the nominated run and run it again.'
		});
		const sameEngine = a.engineVersion === b.engineVersion;
		add({
			id: 'engine',
			label: 'Both runs use the same engine version',
			passed: sameEngine,
			detail: sameEngine ? `Engine ${b.engineVersion}.` : `Baseline engine ${b.engineVersion}, application engine ${a.engineVersion} (WP-3.15 gaming item 5).`,
			refuses: true,
			blocksIssue: true,
			fix: 'Run the baseline again, nominate the new run, and run the application on it.'
		});
		const samePeriod = a.startDate === b.startDate && a.endDate === b.endDate;
		add({
			id: 'period',
			label: 'Both runs cover the same days',
			passed: samePeriod,
			detail: samePeriod ? `${b.startDate} to ${b.endDate}.` : `Baseline ${b.startDate} to ${b.endDate}, application ${a.startDate} to ${a.endDate}.`,
			refuses: true,
			blocksIssue: true,
			fix: 'Remove the application’s change to the simulation window.'
		});
		const sameModel = a.runoffModel === b.runoffModel;
		add({
			id: 'runoffModel',
			label: 'Both runs use the same runoff model',
			passed: sameModel,
			detail: sameModel ? `${modelName(b.runoffModel)}.` : `Baseline ${modelName(b.runoffModel)}, application ${modelName(a.runoffModel)}: bands are never pooled across models.`,
			refuses: true,
			blocksIssue: true,
			fix: 'Remove the application’s change to the runoff model.'
		});
		const assumptions = a.scenario.classified.filter((c) => c === 'baseline').length;
		add({
			id: 'assumptions',
			label: 'No baseline assumption is changed',
			passed: assumptions === 0,
			detail:
				assumptions === 0
					? `All ${a.scenario.ops.length} change${a.scenario.ops.length === 1 ? ' is a proposal' : 's are proposals'}.`
					: `${assumptions} of ${a.scenario.ops.length} change${a.scenario.ops.length === 1 ? '' : 's'} move${assumptions === 1 ? 's' : ''} a baseline assumption. The report can be previewed, with the red banner on every page, but not issued.`,
		refuses: false,
		blocksIssue: true,
		fix: 'Take the baseline-assumption changes out of the application, or make them in the baseline (a new nominated run) first.'
	});
	}
	// Licensing evidence rests on bounded, Reserve-protecting abstraction (issue #54, #90 Q15 and Q16): a model
	// may run without either while exploring (each run warns), but a pack isn't issued on it. From each run's
	// stored model, so the check reads what the pack cites, never the live project.
	const winB = { startDate: b.startDate, endDate: b.endDate };
	const winA = a ? { startDate: a.startDate, endDate: a.endDate } : winB;
	const unbounded = { b: unboundedRiverWorks(b.inputs.model, winB), a: a ? unboundedRiverWorks(a.inputs.model, winA) : [] };
	const listWorks = (ws: readonly RiverWorks[]) => ws.map(riverWorksName).join(', ');
	// Named once: in both runs, the baseline's only, the application's only (by kind and id, so a renamed unit is one).
	const key = (w: RiverWorks) => `${w.kind}:${w.id}`;
	const inA = new Set(unbounded.a.map(key));
	const inB = new Set(unbounded.b.map(key));
	const all: { who: string; ws: RiverWorks[] }[] = a
		? [
				{ who: 'Both runs', ws: unbounded.b.filter((w) => inA.has(key(w))) },
				{ who: 'the baseline', ws: unbounded.b.filter((w) => !inA.has(key(w))) },
				{ who: 'the application', ws: unbounded.a.filter((w) => !inB.has(key(w))) }
			]
		: [{ who: 'The run', ws: unbounded.b }];
	const groups = all.filter((g) => g.ws.length > 0);
	const nUnbounded = groups.reduce((n, g) => n + g.ws.length, 0);
	const capitalise = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
	add({
		id: 'pumpCapacity',
		label: 'Every river pump has a capacity',
		passed: nUnbounded === 0,
		detail:
			nUnbounded === 0
				? // A dam on the river is bounded by the dam, not a pump: it is judged by protectsEwr only.
					[...riverWorks(b.inputs.model, winB), ...(a ? riverWorks(a.inputs.model, winA) : [])].every((w) => w.kind === 'dam')
					? `No unit, other water user or off-take takes from the river${a ? ' in either run' : ''}.`
					: `Every river pump, other water user and off-take${a ? ' in both runs' : ''} has a capacity, so what it takes is bounded.`
				: capitalise(groups.map((g) => `${g.who}: ${listWorks(g.ws)}`).join('; ')) +
					`. With no capacity, only the river’s flow limits what ${nUnbounded === 1 ? 'it takes' : 'they take'}.`,
		refuses: false,
		blocksIssue: true,
		fix: `${capacityFix([...unbounded.b, ...unbounded.a])}, then ${
			unbounded.b.length ? `run the model again and nominate the new run${a ? ', and run the application on it' : ''}` : 'run the application again (in the scenario, for the application’s own units)'
		}.`
	});
	if (a) {
		const works = proposedRiverWorks(a.scenario.ops, a.scenario.classified, b.inputs.model, a.inputs.model, winA);
		const open = works.filter((w) => !w.protectsEwr);
		const users = open.some((w) => w.kind === 'user');
		const dams = open.some((w) => w.kind === 'dam');
		add({
			id: 'protectsEwr',
			label: 'The application’s own river abstraction leaves the EWR in the river',
			passed: open.length === 0,
			detail:
				works.length === 0
					? 'The application adds or changes no river abstraction on the applicant’s units.'
					: open.length === 0
						? `${listWorks(works)} ${works.length === 1 ? 'leaves' : 'each leave'} the EWR, or a hands-off flow, in the river before taking anything, in every month ${works.length === 1 ? 'it takes' : 'they take'}.`
						: `${listWorks(open)} ${open.length === 1 ? 'keeps' : 'keep'} neither the EWR nor a hands-off flow in every month ${open.length === 1 ? 'it takes' : 'they take'}, so on a dry day ${open.length === 1 ? 'it' : 'they'} can take the river below its Reserve. The baseline’s existing users are current use and are not judged here.`,
			refuses: false,
			blocksIssue: true,
			fix: `In the scenario, give each one a hands-off flow in every month it takes, or keep the EWR in the river (Network › the unit › Supply; an off-take’s rule on Transfers), and run it again.${
				users ? ' An other water user can’t keep one in the model: model the new take as a unit that pumps from the river, with a pump capacity and a hands-off flow.' : ''
			}${
				dams
					? ' A dam on the river catches the river’s flow whatever the unit’s hands-off flow: give it the Pass inflow release rule (Network › the unit › Dam survey and releases), up to the EWR required here or an amount above 0 in every month, or move it off the river (its share of the upstream flow to 0 %).'
					: ''
			}`
		});
	}
	const rule = declaredRuleOf(b);
	add({
		id: 'declaredRule',
		label: 'The project declares its uncertainty rule',
		passed: !!rule,
		detail: rule ? 'Model settings → Evidence declares the sample and thresholds a cited ensemble must use.' : 'No uncertainty rule is declared in the baseline’s settings.',
		refuses: false,
		blocksIssue: true,
		fix: 'An editor declares the rule under Model settings → Evidence, runs the model again and nominates that run.'
	});
	const cited = citedOf(input, rule);
	add({
		id: 'citedEnsemble',
		label: 'An ensemble on the declared rule is cited',
		passed: !!cited,
		detail: cited
			? `Ensemble ${short(cited.id)}, started ${day(cited.createdAt)}: ${cited.accepted ?? 0} of ${cited.members + 1} sets kept.`
			: !rule
				? 'Nothing can be cited without a declared rule.'
				: input.declaredScopeUnavailable
					? `The declared rule can’t be checked on the baseline (${input.declaredScopeUnavailable}), so no ensemble is cited.`
					: `None of the ${input.ensembles.baseline.filter((e) => e.baselineId === null).length} ensembles on the baseline is complete and on the declared rule.`,
		refuses: false,
		blocksIssue: true,
		fix:
			rule && input.declaredScopeUnavailable
				? 'The baseline run’s inputs no longer load as it ran: run the model again, nominate that run, and start an ensemble on the declared rule on it.'
				: 'Start an ensemble on the declared rule on the baseline (Runs › Uncertainty) and let it complete.'
	});
	if (a) {
		const paired = citedPaired(input.ensembles.paired, cited);
		add({
			id: 'pairedBand',
			label: 'The application has a paired band on the cited ensemble',
			passed: !!paired,
			detail: paired ? `Paired ensemble ${short(paired.id)}: ${paired.paired?.members ?? 0} pairs.` : 'The application run has no complete paired ensemble on the cited one.',
			refuses: false,
			blocksIssue: true,
			fix: 'Start a paired band on the application run against the cited ensemble.'
		});
	}
	const cov = cited?.summary?.coverage ?? [];
	const low = cov.filter((c) => c.warning);
	if (cited) {
		add({
			id: 'coverage',
			label: 'The bands hold enough of the held-out observations',
			passed: low.length === 0,
			detail: cov.length
				? cov.map((c) => `${c.inside ?? '–'} of ${c.heldOutDays} held-out days (${c.fraction === null ? '–' : pct0(c.fraction)}) inside the band`).join('; ') + '.'
				: 'No held-out observations.',
			// Printed, not blocking (§5 D-U5, ER-D4): blocking would push the rule looser until it passes.
			refuses: false,
			blocksIssue: false,
			fix: 'Read every band as a lower bound on the uncertainty; the assessor weighs it.'
		});
	}
	// § 8 (evidence-23): held back from issue while NASA's caveat isn't quoted, or a factor rests on part of a window.
	const fy = a ? futureYieldSection(input.futureYield) : null;
	if (fy?.status === 'ok') {
		const pending = futureCaveatPending(fy.caveat);
		const problems = [
			...(pending ? ['NASA’s own caveat on engineering use of the projections isn’t quoted yet (the technical note it is to be quoted from could not be found)'] : []),
			...(fy.complete ? [] : ['the change factors rest on part of their 30-year windows (the copy holds only some of the years), which isn’t the method']),
			// Issue #889: read over a boundary the project no longer has. `unrecorded` (stored before the hash was kept) is printed, not held.
			...(fy.boundary === 'changed' ? ['the catchment boundary has been drawn again since the change factors were read over it'] : []),
			...(fy.boundary === 'none' ? ['the catchment boundary the change factors were read over has since been removed from the map'] : [])
		];
		const stale = fy.boundary === 'changed' || fy.boundary === 'none';
		add({
			id: 'futureYield',
			label: '§ 8 Future yield rests on the whole method and quotes its caveat',
			passed: problems.length === 0,
			detail: problems.length ? `${problems.join('; ')}.` : `${fy.models.length} climate model${fy.models.length === 1 ? '' : 's'}, whole windows, NASA’s caveat quoted from ${fy.caveat.nasa.source} (read ${fy.caveat.nasa.readOn}).`,
			refuses: false,
			blocksIssue: true,
			fix: [
				...(pending ? ['Quote NASA’s caveat verbatim from the current NEX-GDDP-CMIP6 technical note (evidence/future.ts FUTURE_YIELD_CAVEAT, with its address and the date read) and deploy'] : []),
				...(fy.complete ? [] : ['Load every year of the windows into the copy (deployment.md § NEX-GDDP-CMIP6), then run the future yield again']),
				...(stale ? [fy.boundary === 'none' ? 'Draw or upload the catchment boundary on the Map tab, then run the future yield again' : 'Run the future yield again, so its factors are read over the boundary as it is now'] : [])
			].join('; then ') + '.'
		});
	}
	return out;
}

/** § 8 as the report freezes it (evidence-23), from what the backend found; null when it is off or for baseline evidence. */
export function futureYieldSection(found: EvidenceInput['futureYield']): EvidenceFutureYield | null {
	if (!found) return null;
	const caveat = structuredClone(FUTURE_YIELD_CAVEAT) as FutureYieldCaveat;
	if ('notRun' in found)
		return { status: 'notRun', note: 'Not assessed: the future yield hasn’t been run on these two runs. An editor runs it from the evidence report (Future yield › Run), then the report is built again.', caveat };
	const r = structuredClone(found.result);
	const boundary = found.boundary && found.boundary !== 'same' ? { boundary: found.boundary } : {};
	return { status: 'ok', createdAt: found.createdAt, createdBy: found.createdBy, complete: futureFactorsComplete(r.factors), caveat, ...boundary, ...r };
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export function evidenceReport(input: EvidenceInput): EvidenceReport {
	const b = input.baseline;
	const a = input.application;
	const checks = evidenceChecks(input);
	const rule = declaredRuleOf(b);
	const cited = citedOf(input, rule);
	const pairedRow = a ? citedPaired(input.ensembles.paired, cited) : null;
	const paired = pairedRow?.paired ?? null;
	const baseSum = cited?.summary ?? null;
	const last = input.nominations.at(-1);
	const isCurrent = !!last && !last.withdrawn && last.runId === b.id;
	const pub = input.publication.current;
	const classes = a?.scenario.classified ?? [];
	const assumptionsChanged = classes.includes('baseline');

	const ledger: EvidenceEnsembleRef[] = oldestFirst(input.ensembles.baseline.filter((e) => e.baselineId === null))
		.reverse()
		.map((e) => ({
			id: e.id,
			status: e.status,
			createdAt: e.createdAt,
			createdBy: e.createdBy,
			completedAt: e.completedAt,
			seed: e.seed,
			members: e.members,
			accepted: e.accepted,
			departsFromDeclared: rule ? declaredRuleMismatches(rule, e.options, input.declaredScope) : [],
			cited: e.id === cited?.id
		}));

	const allocations = allocationSection(b, a);
	const change = changeCell(input, cited, paired);
	const rows = changeRows(input, paired, allocations, change);
	const byMonth = a && paired ? monthChanges(b, a, paired.ewrDaysNotMetByMonth) : null;
	const ranked = (byMonth ?? []).filter((m): m is EvidenceMonthChange & { band: Band } => !!m.band && m.band.p50 !== null);
	const worstMonths = ranked
		.filter((m) => m.band.p50! > 0)
		.sort((x, y) => y.band.p50! - x.band.p50! || x.month - y.month)
		.slice(0, 3)
		.map((m) => ({ month: m.month, median: m.band.p50!, band: m.band }));
	const improvingMonths = ranked
		.filter((m) => m.band.p50! < 0)
		.sort((x, y) => x.band.p50! - y.band.p50! || x.month - y.month)
		.map((m) => ({ month: m.month, median: m.band.p50!, band: m.band }));

	const river = sites(b, a, fdcBandsOf(input, cited, baseSum, paired, change));
	const users = userRows(b, a, paired, change);
	const served = servedSection(b, a);
	const cumulative: EvidenceCumulative = {
		...cumulativeOf(b, a, input.otherApplications, input.otherApplicationsTruncated, input.otherApplicationsNotRun ?? [], input.otherApplicationsNotRunCount ?? null),
		combined: combinedOf(a, input.combined)
	};
	const licenceImpact = licenceImpactSection(b, a, input.impact);
	if (a) rows.push(combinedRow(cumulative.combined!));
	// The mitigation alternatives the application cites (evidence-26): a column each on every page-1 row.
	const alternatives = a ? alternativesOf(input, rows, cited) : [];
	// The baseline's calibration zones (evidence-22, issue #555): every zone's parameters, fit record and statistics.
	const calibrationZones = calibrationZonesSection(b);
	const errata = dedupe([
		...errataFor(b.engineVersion, input.liability.errata, fitVersion(b)),
		...(a ? errataFor(a.engineVersion, input.liability.errata, fitVersion(a)) : []),
		// The alternatives' runs (evidence-26): page 1 prints their figures, so their engines' errata reach it.
		...citedAlternatives(input).flatMap((x) => errataFor(x.run.engineVersion, input.liability.errata, fitVersion(x.run))),
		// Each zone's own fit (evidence-22): an erratum keyed on the fit's engine reaches the units it fitted.
		...calibrationZoneFitVersions(calibrationZones).flatMap((v) => errataFor(b.engineVersion, input.liability.errata, v)),
		// § 8's pairs (evidence-23) ran on the engine of the day the job ran.
		...(a && input.futureYield && 'result' in input.futureYield ? errataFor(input.futureYield.result.engineVersion, input.liability.errata, null) : [])
	]);
	const coverage = baseSum?.coverage[0]?.fraction ?? null;
	const coverageWarning = !!baseSum?.coverageWarning;
	const demandObjects = demandObjectSection(b, a);
	const flags = evidenceFlags(input, { river, baseSum, coverageWarning, assumptionsChanged, rule, cited, allocations, served, demandObjects });
	const refused = checks.some((c) => c.refuses && !c.passed);

	return {
		version: EVIDENCE_REPORT_VERSION,
		mode: a ? 'application' : 'baseline',
		builtBy: ENGINE_VERSION,
		identity: {
			title: a ? a.scenario.name : input.project.name,
			project: { ...input.project },
			baseline: {
				runId: b.id,
				label: b.label,
				engineVersion: b.engineVersion,
				runoffModel: b.runoffModel,
				startDate: b.startDate,
				endDate: b.endDate,
				createdAt: b.createdAt,
				createdBy: b.createdBy,
				nomination: isCurrent ? { nominatedAt: last!.nominatedAt, nominatedBy: last!.nominatedBy, reason: last!.reason } : null,
				published: !pub ? 'none' : pub.runId === b.id ? 'this' : 'other',
				publishedAt: pub?.publishedAt ?? null,
				endorsement: input.baselineEndorsement ? { ...input.baselineEndorsement } : null
			},
			authority: input.authority ? { ...input.authority } : null,
			application: a
				? {
						runId: a.id,
						label: a.label,
						engineVersion: a.engineVersion,
						createdAt: a.createdAt,
						createdBy: a.createdBy,
						scenarioId: a.scenario.id,
						scenarioName: a.scenario.name,
						scenarioStatus: a.scenario.status,
						ownerName: a.scenario.ownerName,
						opsSha256: a.scenario.opsSha256,
						proposals: classes.filter((c) => c === 'proposal').length,
						assumptions: classes.filter((c) => c === 'baseline').length,
						origin: a.scenario.origin ?? 'team',
						wula: evidenceWula(a.scenario, classes)
					}
				: null
		},
		checks,
		refused,
		assumptionsChanged,
		issuable: !refused && checks.every((c) => c.passed || !c.blocksIssue),
		ops: a ? a.scenario.ops.map((op, index) => ({ index, class: classes[index] ?? 'baseline', op })) : [],
		flags,
		questions: [...questions(checks, rows, river, input, demandObjects), ...alternativeQuestions(alternatives, a?.engineVersion ?? null)],
		rows,
		alternatives,
		byMonth,
		worstMonths,
		improvingMonths,
		rules: { r1: baseSum?.decisionRule ?? null, r2: paired?.decisionRule ?? null, footnote: BAND_FOOTNOTE },
		river,
		uncertainty: {
			declared: rule,
			cited: ledger.find((e) => e.cited) ?? null,
			ledger,
			baseline: baseSum,
			paired,
			coverageWarning,
			coverage
		},
		credibility: { nominations: input.nominations.map((n) => ({ ...n })), regionalPrior: evidenceRegionalPrior(input.baseline.inputs) },
		users,
		servedWhileFailing: served,
		cumulative,
		allocations,
		licenceImpact,
		// The full-authorised-use board (evidence-14): as the backend found it, or not built.
		licenceImpactAuthorised: a ? (input.authorisedImpact ? structuredClone(input.authorisedImpact) : authorisedUnavailable('notBuilt')) : null,
		demandObjects,
		localityMap: localitySection(input.mapFeatures, {
			applicant: !!a,
			ownedNodeIds: a?.scenario.ownedNodeIds ?? [],
			ewrSiteNodeIds: river.flatMap((s) => (s.isOutlet ? [] : [s.key])),
			models: [a?.inputs.model, b.inputs.model]
		}),
		calibrationZones,
		// The applicant's own dams' observed wet days over the baseline's period (evidence-21; Sentinel-2 beside WOfS from evidence-24); null unless an applicant's application.
		damObservations: damObservationsSection(input.damObservations, {
			applicant: !!a && a.scenario.origin === 'applicant',
			ownNodeIds: a?.scenario.ownedNodeIds ?? [],
			startDate: b.startDate,
			endDate: b.endDate,
			models: [a?.inputs.model, b.inputs.model]
		}),
		// § 8 (evidence-23): the stored future yield of these two runs, frozen whole; null for baseline evidence or while it is off.
		futureYield: a ? futureYieldSection(input.futureYield) : null,
		appendix: {
			baselineInputs: b.inputs,
			changes: a ? input.changes : [],
			// A.2's works as applied for (evidence-26): the applicant's words, so never on page 1 (G13).
			wulaWorks: a ? (a.scenario.wula?.works ?? []).map((w) => ({ ...w })) : [],
			series: [...seriesRows('baseline', b), ...(a ? seriesRows('application', a) : [])],
			history: input.history,
			warnings: { baseline: [...b.summary.warnings], application: a ? [...a.summary.warnings] : null },
			applicationRuns: input.applicationRuns.map((r) => ({ ...r }))
		},
		verification: {
			methodology: { version: input.liability.methodology.version, sha256: input.liability.methodology.sha256 },
			limitations: input.liability.limitations,
			errata,
			disclaimerVersion: input.liability.disclaimerVersion
		},
		applicantStatement: a
			? {
					scenarioName: a.scenario.name,
					prompts: { purposeAndNeed: a.scenario.prompts.purposeAndNeed, mitigation: a.scenario.prompts.mitigation, monitoring: a.scenario.prompts.monitoring },
					description: a.scenario.description,
					ownerName: a.scenario.ownerName,
					notes: a.notes,
					notesUpdatedAt: a.notesUpdatedAt,
					notesUpdatedBy: a.notesUpdatedBy
				}
			: null,
		summaries: { baseline: b.summary, application: a?.summary ?? null }
	};
}

// ---------------------------------------------------------------------------
// Page 1: the change table
// ---------------------------------------------------------------------------

/** Σ over the outlet's EWR compliance grid (m³); null without one. */
function outletShortfallMm3(run: EvidenceRunInput): number | null {
	const grid = run.summary.ewrCompliance?.outlet.shortfallM3;
	if (!grid) return null;
	let s = 0;
	for (const row of grid) for (const v of row) s += v;
	return s / 1e6;
}

const marMm3 = (m3Day: number | null | undefined) => (typeof m3Day === 'number' && Number.isFinite(m3Day) ? (m3Day * DAYS_PER_YEAR) / 1e6 : null);
const diff = (x: number | null, y: number | null) => (x === null || y === null ? null : y - x);
const worseOf = (share: number | null | undefined, n: number) => (share === null || share === undefined ? null : { k: Math.round(share * n), n });

/**
 * The change cell for a measure the paired summary bands (D-U1…D-U6): `band`
 * null or undefined = the summary doesn't carry the measure; `since` = the
 * engine that added the measure to the members, whose band has no pairs when
 * the baseline's members were stored before it.
 */
type ChangeCell = (run: number | null, band: Band | null | undefined, worse: { k: number; n: number } | null, scale?: number, since?: string) => EvidenceRow['change'];

function changeCell(input: EvidenceInput, cited: EvidenceEnsembleInput | null, paired: PairedSummary | null): ChangeCell {
	const a = input.application;
	const rule = declaredRuleOf(input.baseline);
	const n = paired?.members ?? 0;
	return (run, band, worse, scale = 1, since) => {
		if (!a) return null;
		if (band === undefined || band === null) {
			const note = !rule ? NO_BAND.notDeclared : !cited ? NO_BAND.noEnsemble : !paired ? NO_BAND.noPaired : NO_BAND.notCarried;
			return { run, band: null, bandNote: note, worse: null };
		}
		if (since && paired && !paired.gated && paired.carriesMeasures === false) return { run, band: null, bandNote: NO_BAND.olderEnsemble(since), worse: null };
		if (band.n === 0 && paired && !paired.gated) return { run, band: null, bandNote: NO_BAND.noPairs, worse: null };
		const scaled = scale === 1 ? band : scaleBand(band, scale);
		if (paired?.gated || scaled.p50 === null) return { run, band: scaled, bandNote: NO_BAND.gated(n, cited?.members ? cited.members + 1 : n), worse: null };
		return { run, band: scaled, bandNote: null, worse };
	};
}

function changeRows(input: EvidenceInput, paired: PairedSummary | null, allocations: EvidenceAllocations, change: ChangeCell): EvidenceRow[] {
	const b = input.baseline;
	const a = input.application;
	const rows: EvidenceRow[] = [];
	const n = paired?.members ?? 0;

	// C10: Reserve compliance per site with a rule table, outlet first.
	const sitesA = b.summary.ewrAssurance ?? [];
	if (!sitesA.length) {
		rows.push({
			id: 'reserve',
			label: 'Reserve months met',
			basis: 'Reserve rule table',
			subject: null,
			unit: '% of months',
			higherIsWorse: false,
			baseline: null,
			application: null,
			change: null,
			notAssessed: 'Not assessed: no EWR site has a Reserve rule table, so the Reserve can’t be assessed (G16).',
			note: null
		});
	}
	for (const site of sitesA) {
		const key = site.nodeId ?? 'outlet';
		const other = a ? matchSite(a.summary.ewrAssurance ?? [], site) : null;
		const ra = site.overall.rate;
		const rb = other?.overall.rate ?? null;
		const pr = paired?.reserve.find((r) => r.key === key);
		rows.push({
			id: 'reserve',
			label: 'Reserve months met',
			basis: basisReserve(site.source),
			subject: site.name,
			unit: '% of months',
			higherIsWorse: false,
			baseline: ra === null ? null : ra * 100,
			application: a ? (rb === null ? null : rb * 100) : null,
			change: change(ra === null || rb === null ? null : (rb - ra) * 100, pr ? pr.band : undefined, worseOf(pr?.worse, n), 100),
			notAssessed: site.overall.months ? null : 'Not assessed: the run has no complete month at this site.',
			note: `${site.overall.met} of ${site.overall.months} months${other ? `; application ${other.overall.met} of ${other.overall.months}` : ''}`
		});
	}

	// C11: days below the daily EWR at the outlet (the pragmatic EWR, or its DRM table, ER-NEW-H8).
	const da = b.summary.catchment.ewrDaysNotMet;
	const db = a?.summary.catchment.ewrDaysNotMet ?? null;
	rows.push({
		id: 'ewrDays',
		label: 'Days below the EWR',
		basis: basisDaily(b, a),
		subject: null,
		unit: 'days',
		higherIsWorse: true,
		baseline: da,
		application: a ? db : null,
		change: change(diff(da, db), paired?.ewrDaysNotMet, worseOf(paired?.ewrDaysNotMetWorse, n)),
		notAssessed: null,
		note: null
	});

	// C11: shortfall volume at the outlet.
	const sa = outletShortfallMm3(b);
	const sb = a ? outletShortfallMm3(a) : null;
	rows.push({
		id: 'shortfall',
		label: 'Volume short of the EWR, whole run',
		basis: basisDaily(b, a),
		subject: null,
		unit: 'Mm³',
		higherIsWorse: true,
		baseline: sa,
		application: a ? sb : null,
		change: change(diff(sa, sb), paired?.shortfallMm3, worseOf(paired?.shortfallWorse, n)),
		notAssessed: sa === null ? 'Not assessed: the run has no EWR compliance grid (made before engine 0.3.0).' : null,
		note: null
	});

	// No-flow days at the outlet (the benchmark's zero-flow impact, persona E): a fixed row (G6).
	const fa = b.summary.catchment.noFlow ?? null;
	const fb = a ? (a.summary.catchment.noFlow ?? null) : null;
	const noFlowMissing = !fa ? beforeMeasures('the baseline was') : a && !fb ? beforeMeasures('the application was') : null;
	rows.push({
		id: 'noFlowDays',
		label: 'No-flow days at the outlet',
		basis: BASIS_NO_FLOW,
		subject: null,
		unit: 'days',
		higherIsWorse: true,
		baseline: fa?.days ?? null,
		application: a ? (fb?.days ?? null) : null,
		change: change(fa && fb ? fb.days - fa.days : null, paired?.noFlowDays, worseOf(paired?.noFlowDaysWorse, n), 1, ENSEMBLE_MEASURES_SINCE),
		notAssessed: noFlowMissing,
		note: noFlowMissing ? null : `Longest spell ${fa!.longestRun} day${fa!.longestRun === 1 ? '' : 's'}${fb ? ` → ${fb.longestRun}` : ''}`
	});

	// EWR at the first site below each of the application's storage or abstraction works (persona E).
	if (a) rows.push(...worksRows(a, b, paired, change));

	// C12: outflow MAR, and as a share of the natural MAR.
	const oa = marMm3(b.summary.catchment.meanSimulatedOutflowM3Day);
	const ob = a ? marMm3(a.summary.catchment.meanSimulatedOutflowM3Day) : null;
	const na = marMm3(b.summary.catchment.meanNaturalFlowM3Day);
	const pctN = (o: number | null) => (o === null || !na ? null : (100 * o) / na);
	rows.push({
		id: 'outflowMar',
		label: 'Mean annual outflow at the outlet',
		basis: 'Simulated outflow, whole run, 365.25-day years',
		subject: null,
		unit: 'Mm³/a',
		higherIsWorse: false,
		baseline: oa,
		application: a ? ob : null,
		change: change(diff(oa, ob), paired?.marOutflowMm3, null),
		notAssessed: null,
		note:
			pctN(oa) === null
				? null
				: `${fixed(pctN(oa)!, 1)} % of the natural MAR${a && pctN(ob) !== null ? ` → ${fixed(pctN(ob)!, 1)} %` : ''}${a && oa && ob !== null ? `; ${signed(fixed((100 * (ob - oa)) / oa, 1))} %` : ''}`
	});

	// Registered water use (WP-3.10): one fixed row, after the applicant's own supply; last for baseline evidence.
	const registered = registeredUseRow(allocations, !!a);
	if (!a) {
		rows.push(registered);
		return rows;
	}
	// C15: the applicant's own supply, over the nodes the application owns.
	const owned = new Set(a.scenario.ownedNodeIds);
	const share = (run: EvidenceRunInput) => {
		let d = 0;
		let s = 0;
		for (const f of run.summary.farms) if (owned.has(f.nodeId)) ((d += f.avgDemandM3Day), (s += f.avgSuppliedM3Day));
		for (const u of run.summary.users ?? []) if (owned.has(u.nodeId)) ((d += u.avgDemandM3Day), (s += u.avgSuppliedM3Day));
		return d > 0 ? (100 * s) / d : null;
	};
	const ua = share(b);
	const ub = share(a);
	rows.push({
		id: 'applicantSupply',
		label: 'The applicant’s own supply',
		basis: 'Share of demand supplied, whole run, over the applicant’s own units',
		subject: null,
		unit: '% of demand',
		higherIsWorse: false,
		baseline: ua,
		application: ub,
		// The applicant's units all new: nothing in the baseline to pair with, said as such rather than "no pairs".
		change:
			a && ua === null && paired && !paired.gated
				? { run: null, band: null, bandNote: NO_BAND.noOwnInBaseline, worse: null }
				: change(diff(ua, ub), paired?.ownSupply?.band, worseOf(paired?.ownSupply?.worse, n), 100, ENSEMBLE_MEASURES_SINCE),
		notAssessed: ub === null ? 'Not assessed: the application has no unit of its own with demand.' : null,
		note: null
	});

	rows.push(registered);

	// C14: every other user whose supply changed, largest loss first.
	const users = userRows(b, a, paired, change).filter((u) => !u.own && u.onlyIn === null && u.suppliedA !== null && u.suppliedB !== null);
	const moved = users
		.map((u) => ({ u, d: (u.suppliedB! - u.suppliedA!) * 100 }))
		.filter((x) => Math.abs(x.d) >= 0.1)
		.sort((x, y) => x.d - y.d || (x.u.name < y.u.name ? -1 : 1));
	if (!moved.length) {
		rows.push({
			id: 'userSupply',
			label: 'Other users’ supply',
			basis: 'Share of demand supplied, whole run',
			subject: null,
			unit: '% of demand',
			higherIsWorse: false,
			baseline: null,
			application: null,
			change: null,
			notAssessed: null,
			note: `No other unit’s supply changed by 0.1 percentage points or more (${users.length} checked).`
		});
	}
	for (const { u, d } of moved) {
		rows.push({
			id: 'userSupply',
			label: 'Other users’ supply',
			basis: 'Share of demand supplied, whole run',
			subject: u.name,
			unit: '% of demand',
			higherIsWorse: false,
			baseline: u.suppliedA! * 100,
			application: u.suppliedB! * 100,
			change: u.change ?? change(d, null, null),
			notAssessed: null,
			note: null
		});
	}
	return rows;
}

function scaleBand(bd: Band, k: number): Band {
	const m = (v: number | null) => (v === null ? null : v * k);
	return { n: bd.n, p5: m(bd.p5), p50: m(bd.p50), p95: m(bd.p95), min: m(bd.min), max: m(bd.max) };
}

/** A site in another run's list: the outlet with the outlet, a gauge by id (as compareRuns matches, name as the fallback). */
function matchSite(list: readonly EwrAssuranceSite[], site: EwrAssuranceSite): EwrAssuranceSite | null {
	if (site.isOutlet) return list.find((s) => s.isOutlet) ?? null;
	return list.find((s) => s.nodeId === site.nodeId) ?? list.find((s) => !s.isOutlet && s.name === site.name) ?? null;
}

/** Days below the outlet EWR by calendar month: each run's own difference and the paired band (water-year order). */
function monthChanges(b: EvidenceRunInput, a: EvidenceRunInput, bands: readonly Band[]): EvidenceMonthChange[] {
	const col = (run: EvidenceRunInput) => {
		const g = run.summary.ewrCompliance?.outlet.daysNotMet;
		if (!g) return null;
		const out = new Array<number>(12).fill(0);
		for (const row of g) row.forEach((v, m) => (out[m]! += v));
		return out;
	};
	const ca = col(b);
	const cb = col(a);
	return Array.from({ length: 12 }, (_, i) => ({
		month: calendarMonthOf(i),
		run: ca && cb ? cb[i]! - ca[i]! : null,
		band: bands[i] ?? null
	}));
}

// ---------------------------------------------------------------------------
// § 1 The river
// ---------------------------------------------------------------------------

/**
 * A Reserve site's REC (ER9): its rule table's `category` in the run's
 * settings, matched by site as the run matches it (the outlet is a table
 * with no site or the outflow node's id). A label the site's report doesn't
 * carry; null when not given.
 */
function siteCategory(run: EvidenceRunInput, site: EwrAssuranceSite): string | null {
	const tables = run.inputs?.settings?.ewrRules;
	if (!Array.isArray(tables)) return null;
	const outflow = run.inputs?.model?.nodes?.find((n) => n.downstreamNodeId === null)?.id;
	const key = (id: unknown) => (id === null || id === undefined || id === outflow ? null : id);
	const t = tables.find((x) => !!x && typeof x === 'object' && key(x.siteNodeId) === site.nodeId);
	return t && isEwrCategory(t.category) ? t.category : null;
}

/** Months whose natural flow is drier than the rule table's driest point (G16): the requirement is scaled with the flow there (model.md §2.9c). */
const belowTable = (site: EwrAssuranceSite | null) => (site ? site.months.filter((m) => m.beyond === 'drier').length : null);

function sites(
	b: EvidenceRunInput,
	a: EvidenceRunInput | null,
	bands: (key: string, siteA: EwrAssuranceSite, siteB: EwrAssuranceSite | null) => Pick<EvidenceSite, 'fdcBands' | 'fdcBandNote' | 'fdcChange'>
): EvidenceSite[] {
	return (b.summary.ewrAssurance ?? []).map((site) => {
		const other = a ? matchSite(a.summary.ewrAssurance ?? [], site) : null;
		const otherMonths = new Map((other?.months ?? []).map((m) => [`${m.year}-${m.month}`, m]));
		const delivered = (actual: number, required: number) => (required > 0 ? actual / required : null);
		const months: EvidenceSiteMonth[] = site.months.map((m) => {
			const o = otherMonths.get(`${m.year}-${m.month}`);
			return {
				year: m.year,
				month: m.month,
				waterYear: m.waterYear,
				deliveredA: delivered(m.actual, m.required),
				deliveredB: o ? delivered(o.actual, o.required) : null,
				metA: m.met,
				metB: a ? (o ? o.met : null) : null
			};
		});
		const lost = months.filter((m) => m.metA && m.metB === false).length;
		const gained = months.filter((m) => !m.metA && m.metB === true).length;
		let worst: EvidenceSite['worst'] = null;
		for (const m of months) {
			const d = a ? m.deliveredB : m.deliveredA;
			if (d !== null && (worst === null || d < worst.delivered)) worst = { year: m.year, month: m.month, delivered: d };
		}
		const otherBy = new Map((other?.byMonth ?? []).map((x) => [x.month, x]));
		const byMonth = site.byMonth.map((x) => ({ month: x.month, years: x.years, metA: x.met, metB: a ? (otherBy.get(x.month)?.met ?? null) : null }));
		// The FDC plotted: the month with the largest drop in months met; without a drop, the one met least often.
		let fdcMonth: number | null = null;
		let drop = 0;
		for (const x of byMonth) {
			const d = x.metB === null ? 0 : x.metA - x.metB;
			if (d > drop) ((drop = d), (fdcMonth = x.month));
		}
		if (fdcMonth === null) {
			let rate = Infinity;
			for (const x of site.byMonth) if (x.rate !== null && x.rate < rate) ((rate = x.rate), (fdcMonth = x.month));
		}
		const fdcDriestMonth = driestMonth(site);
		return {
			key: site.nodeId ?? 'outlet',
			name: site.name,
			isOutlet: site.isOutlet,
			source: site.source,
			sourceKind: ewrSourceConfidence(site.sourceKind) ?? 'kind of source not stated',
			component: site.component === 'lowFlow' ? 'low flows' : 'total flow',
			unit: site.unit,
			category: siteCategory(b, site),
			ewrPctNmar: site.ewrPctNmar?.pct ?? null,
			naturalMar: site.naturalMar ? { ...site.naturalMar } : null,
			months,
			lost,
			gained,
			worst,
			longestA: site.overall.longestNotMetRun,
			longestB: other ? other.overall.longestNotMetRun : null,
			rateA: site.overall.rate,
			rateB: other ? other.overall.rate : null,
			monthsA: site.overall.months,
			belowTableA: belowTable(site)!,
			belowTableB: a ? belowTable(other) : null,
			belowTableExpectedPct: site.naturalSource === 'run' && site.points.length ? 100 - site.points[site.points.length - 1]! : null,
			byMonth,
			fdcMonth,
			...bands(site.nodeId ?? 'outlet', site, other),
			fdcDriestMonth
		};
	});
}

/**
 * The banded FDC check per site (ER5): the cited ensemble's band on the
 * baseline's curve, and the paired ensemble's band on the application's own
 * curve (the same parameter sets on its inputs), per calendar month and table
 * point; and (evidence-7) the paired change in the curve at each point, with
 * the sets in which the application's flow is lower. No band, with the
 * reason, when there is none to show.
 */
function fdcBandsOf(
	input: EvidenceInput,
	cited: EvidenceEnsembleInput | null,
	baseSum: EvidenceReport['uncertainty']['baseline'],
	paired: PairedSummary | null,
	change: ChangeCell
): (key: string, siteA: EwrAssuranceSite, siteB: EwrAssuranceSite | null) => Pick<EvidenceSite, 'fdcBands' | 'fdcBandNote' | 'fdcChange'> {
	const rule = declaredRuleOf(input.baseline);
	const app = !!input.application;
	return (key, siteA, siteB) => {
		const none = (note: string) => ({ fdcBands: null, fdcBandNote: note, fdcChange: null });
		if (!rule) return none(NO_BAND.notDeclared);
		if (!cited || !baseSum) return none(NO_BAND.noEnsemble);
		if (baseSum.gated) return none(NO_BAND.gated(baseSum.accepted, baseSum.total));
		const site = baseSum.bands.reserveFdc?.find((x) => x.key === key);
		if (!site) return none(NO_BAND.olderEnsemble(ENSEMBLE_MEASURES_SINCE));
		const other = app && paired && !paired.gated ? (paired.reserveFdc?.find((x) => x.key === key) ?? null) : null;
		const usable = (bd: Band | undefined) => (bd && bd.p5 !== null ? bd : null);
		const fdcBands = site.months.map((points, i) => ({
			month: calendarMonthOf(i),
			a: points.map(usable),
			b: other ? (other.months[i] ?? []).map(usable) : null
		}));
		const bOld = app && paired && !paired.gated && paired.carriesMeasures === false;
		// The change is read point by point, so both runs must read the site at the same table points, in the same unit and component.
		const samePoints =
			!!siteB &&
			siteA.unit === siteB.unit &&
			siteA.component === siteB.component &&
			siteA.points.length === siteB.points.length &&
			siteA.points.every((p, j) => p === siteB.points[j]);
		const moved = other && !bOld ? (paired!.reserveFdcChange?.find((x) => x.key === key) ?? null) : null;
		const fdcChange =
			moved && siteB && samePoints
				? moved.months.map((points, i) => {
						const month = calendarMonthOf(i);
						const fa = siteA.byMonth.find((m) => m.month === month)?.fdc ?? [];
						const fb = siteB.byMonth.find((m) => m.month === month)?.fdc ?? [];
						return {
							month,
							// `moved` implies an application, for which the change cell is never null.
							points: points.map((p, j) => change(diff(fa[j]?.impacted ?? null, fb[j]?.impacted ?? null), p.band, worseOf(p.worse, p.band.n))!)
						};
					})
				: null;
		return {
			fdcBands,
			fdcBandNote: !app
				? null
				: !paired
					? `The application’s curve: ${NO_BAND.noPaired}.`
					: paired.gated
						? `The application’s curve: ${NO_BAND.gated(paired.members, cited.members + 1)}.`
						: bOld
							? `The application’s curve: ${NO_BAND.olderEnsemble(ENSEMBLE_MEASURES_SINCE)}.`
							: moved && !samePoints
								? 'The paired change isn’t tabled: the two runs read this site against different table points or units.'
								: null,
			fdcChange
		};
	};
}

// ---------------------------------------------------------------------------
// EWR below the works (persona E)
// ---------------------------------------------------------------------------

/**
 * The nodes an application's op changes storage or abstraction at: a farm's
 * or user's dam, irrigation, supply, borehole or demand field (a smaller dam
 * too: the row reports what the change does, whichever way), a new unit, a
 * crop area, a borehole, a transfer's or off-take's source, demand raised on
 * named nodes or, without names, on every node of its category. Empty for any
 * other op (a renamed node, a gauge's fields, land cover, a removal, a setting,
 * demand lowered).
 */
export function worksNodeIds(op: ScenarioOp, model: Pick<ProjectModel, 'transfers' | 'nodes'>): string[] {
	const kindOf = (id: string) => (model.nodes ?? []).find((n) => n.id === id)?.kind;
	switch (op.op) {
		case 'node.set':
			return op.field === 'name' || kindOf(op.nodeId) === 'gauge' ? [] : [op.nodeId];
		case 'node.add':
			return op.node.kind === 'gauge' ? [] : [op.node.id];
		case 'cropArea.set':
			return [op.nodeId];
		case 'borehole.add':
			return [op.borehole.nodeId];
		case 'transfer.add':
			return [op.transfer.fromNodeId];
		case 'transfer.set': {
			if (op.field === 'fromNodeId') return [op.value as string];
			const tr = (model.transfers ?? []).find((t) => t.id === op.transferId);
			return tr ? [tr.fromNodeId] : [];
		}
		case 'demand.scale': {
			if (!(op.factor > 1)) return [];
			const kind = op.category === 'user' ? 'user' : 'farm';
			return op.nodeIds ? [...op.nodeIds] : (model.nodes ?? []).filter((n) => n.kind === kind).map((n) => n.id);
		}
		default:
			return [];
	}
}

/**
 * The first EWR site downstream of `nodeId` that is not the outlet: a gauge
 * marked as an EWR site (ewrSite not false). null when the river reaches the
 * outlet without passing one.
 */
export function firstSiteBelow(nodes: readonly Pick<NetworkNode, 'id' | 'kind' | 'downstreamNodeId' | 'ewrSite'>[], nodeId: string): string | null {
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const seen = new Set<string>();
	let cur = byId.get(nodeId)?.downstreamNodeId ?? null;
	while (cur !== null && !seen.has(cur)) {
		seen.add(cur);
		const n = byId.get(cur);
		if (!n || n.downstreamNodeId === null) return null;
		if (n.kind === 'gauge' && n.ewrSite !== false) return n.id;
		cur = n.downstreamNodeId;
	}
	return null;
}

const siteBasis = (basis: 'pragmatic' | 'ruleTable' | undefined, daily: string | null = null) =>
	basis === 'ruleTable'
		? 'The site’s Reserve rule-table requirement, day by day (the EWR charge follows it), every day of the run'
		: `The site’s ${daily ? `share of the daily EWR from the ${daily}` : 'pragmatic EWR (its catchment’s share)'}, every day of the run`;

/**
 * One row per EWR site that is the first below one of the application's
 * storage or abstraction works (proposals only): the days the site's EWR is
 * not met. One "Not assessed" row names the works with no site between them
 * and the outlet, whose effect only the outlet's rows show.
 */
function worksRows(a: NonNullable<EvidenceInput['application']>, b: EvidenceRunInput, paired: PairedSummary | null, change: ChangeCell): EvidenceRow[] {
	const model = a.inputs?.model;
	const nodes = model?.nodes ?? [];
	const names = new Map(nodes.map((x) => [x.id, x.name]));
	const bySite = new Map<string, string[]>();
	const noSite: string[] = [];
	a.scenario.ops.forEach((op, i) => {
		if (a.scenario.classified[i] !== 'proposal') return;
		for (const id of worksNodeIds(op, model ?? { transfers: [], nodes: [] })) {
			if (!names.has(id)) continue;
			const site = firstSiteBelow(nodes, id);
			let list = noSite;
			if (site !== null) {
				if (!bySite.has(site)) bySite.set(site, []);
				list = bySite.get(site)!;
			}
			if (!list.includes(id)) list.push(id);
		}
	});
	const works = (ids: string[]) => ids.map((id) => names.get(id)!).join(', ');
	const rows: EvidenceRow[] = [];
	const n = paired?.members ?? 0;
	const missing = !b.summary.servedWhileEwrFails ? beforeMeasures('the baseline was') : !a.summary.servedWhileEwrFails ? beforeMeasures('the application was') : null;
	for (const [key, ids] of [...bySite.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) {
		const sa = b.summary.servedWhileEwrFails?.find((x) => x.nodeId === key) ?? null;
		const sb = a.summary.servedWhileEwrFails?.find((x) => x.nodeId === key) ?? null;
		const ra = (b.summary.ewrAssurance ?? []).find((x) => x.nodeId === key) ?? null;
		const rb = (a.summary.ewrAssurance ?? []).find((x) => x.nodeId === key) ?? null;
		const pr = paired?.ewrSites?.find((x) => x.key === key);
		rows.push({
			id: 'ewrBelowWorks',
			label: 'Days below the EWR, first site below the works',
			basis: siteBasis(sb?.basis ?? sa?.basis, dailyEwrWords(b.summary.catchment?.outletEwr ?? a.summary.catchment?.outletEwr)),
			subject: `${names.get(key) ?? key}, below ${works(ids)}`,
			unit: 'days',
			higherIsWorse: true,
			baseline: sa?.daysNotMet ?? null,
			application: sb?.daysNotMet ?? null,
			change: change(sa && sb ? sb.daysNotMet - sa.daysNotMet : null, pr?.band, worseOf(pr?.worse, n), 1, ENSEMBLE_MEASURES_SINCE),
			notAssessed: missing,
			note: ra
				? `Reserve months met ${ra.overall.met} of ${ra.overall.months}${rb ? ` → ${rb.overall.met} of ${rb.overall.months}` : ''}`
				: 'No Reserve rule table at this site: the Reserve itself is not assessed here'
		});
	}
	if (noSite.length) {
		rows.push({
			id: 'ewrBelowWorks',
			label: 'Days below the EWR, first site below the works',
			basis: 'An EWR site (a gauge marked as one) between the works and the outlet',
			subject: `below ${works(noSite)}`,
			unit: 'days',
			higherIsWorse: true,
			baseline: null,
			application: null,
			change: null,
			notAssessed: NOT_ASSESSED_NO_SITE_BELOW,
			note: null
		});
	}
	return rows;
}

/** The works row with no EWR site between the works and the outlet. */
export const NOT_ASSESSED_NO_SITE_BELOW =
	'Not assessed: no EWR site between the works and the outlet, so only the outlet’s rows assess the river below them. Expect the assessor to ask whether a site closer to the works should be assessed.';

/**
 * The calendar month with the lowest mean natural flow over its complete
 * months in the baseline (table unit), ties to the first in water-year
 * order. Natural flow, not the simulated flow or its ratio to the
 * requirement: the driest month is a property of the river, so neither the
 * requirement's shape nor the application can move which month it is.
 */
export function driestMonth(site: Pick<EwrAssuranceSite, 'months' | 'byMonth'>): number | null {
	const sum = new Map<number, { total: number; n: number }>();
	for (const m of site.months) {
		if (!Number.isFinite(m.natural)) continue;
		const x = sum.get(m.month) ?? { total: 0, n: 0 };
		x.total += m.natural;
		x.n += 1;
		sum.set(m.month, x);
	}
	let best: number | null = null;
	let low = Infinity;
	// byMonth is in water-year order (Oct … Sep): the first of equal means wins.
	for (const { month } of site.byMonth) {
		const x = sum.get(month);
		if (!x || !x.n) continue;
		const mean = x.total / x.n;
		if (mean < low) ((low = mean), (best = month));
	}
	return best;
}

// ---------------------------------------------------------------------------
// § 4 Other users
// ---------------------------------------------------------------------------

/** § 4's table of each other application's own run: what it says when there is none. */
export const CUMULATIVE_NONE = 'None: no other submitted or approved application has a run of its ops on this baseline visible to the account that built this report.';

/** What page 1's combined row is (evidence-11, finding C26): one run of every application together, never a sum. */
export const COMBINED_BASIS =
	'Days below the daily EWR at the outlet (the pragmatic EWR, or the Desktop Reserve Model table the days row above names): this application and every other submitted or approved one on this baseline, run together (a cumulative assessment, WP-3.11)';
export const COMBINED_LABEL = 'This and the other applications on this baseline, together';
export const COMBINED_NO_BAND = 'no band: one combined run, not an ensemble';
export const COMBINED_NONE = 'None: no other submitted or approved application on this baseline is visible to the account that built this report.';
export const COMBINED_CONFLICT = (conflicts: readonly string[]) =>
	`Not assessed: these applications conflict, so they are not run together (a conflict is never merged): ${conflicts.join('; ')}.`;
export const COMBINED_PROBLEMS = (problems: readonly string[]) => `Not assessed: an op doesn’t apply with these applications together: ${problems.join('; ')}.`;
export const COMBINED_PENDING = 'Not assessed yet: an assessment of these applications together is under way on this baseline; build the report again once it has completed.';
export const COMBINED_NOT_RUN = (n: number) =>
	`Not assessed: these ${n} applications have not been assessed together on this baseline with their current ops. An editor runs Applications › Assess together with them, and the report reads that assessment.`;
export const COMBINED_ONE = 'Not combined: one application on this baseline; its own run is in the table above.';
export const COMBINED_NO_OUTLET = 'Not assessed: the assessment has no daily EWR at the outlet.';
/** Page 1 names at most this many; § 4 lists every one, so the row stays one row high (G6). */
const COMBINED_NAMED = 3;

/**
 * § 4's fixed line for the other applications that count on the baseline but have no run there of the ops they
 * count with (evidence-20), so they are in neither the table nor its sum: never left out silently. Names the first
 * few; null when there are none.
 */
export function CUMULATIVE_NOT_RUN(notRun: readonly EvidenceCombinedOtherInput[], count: number = notRun.length): string | null {
	if (count <= 0) return null;
	const licences = notRun.filter((o) => o.status === 'decided');
	const submitted = notRun.filter((o) => o.status !== 'decided');
	const names = (xs: readonly EvidenceCombinedOtherInput[]) => {
		const q = xs.map((x) => `“${x.scenarioName}”`);
		return q.length > COMBINED_NAMED ? `${q.slice(0, COMBINED_NAMED).join(', ')} and ${q.length - COMBINED_NAMED} more` : q.join(', ');
	};
	const parts: string[] = [];
	if (licences.length)
		parts.push(`${licences.length} ${licences.length === 1 ? 'licence in force has' : 'licences in force have'} no run of ${licences.length === 1 ? 'its' : 'their'} licensed terms on this baseline (${names(licences)})`);
	if (submitted.length)
		parts.push(`${submitted.length} submitted ${submitted.length === 1 ? 'application has' : 'applications have'} no run of ${submitted.length === 1 ? 'its' : 'their'} ops on it (${names(submitted)})`);
	const more = count - notRun.length;
	return `Not in the table or its sum: ${parts.join(', and ')}${more > 0 ? `, and ${more} more not listed` : ''}, so the table leaves ${count === 1 ? 'its' : 'their'} change out: run ${count === 1 ? 'it' : 'them'} from the application (a licence: Run the licensed terms) and build the report again.`;
}

/** Other applications on the baseline, each one's own change, and their sum (§ 4, and page 1's row). */
function cumulativeOf(
	b: EvidenceRunInput,
	a: EvidenceRunInput | null,
	others: readonly EvidenceOtherApplicationInput[],
	truncated: boolean,
	notRunIn: readonly EvidenceCombinedOtherInput[],
	notRunCountIn: number | null
): EvidenceCumulative {
	const notRun = notRunIn.map((o) => ({ scenarioId: o.scenarioId, scenarioName: o.scenarioName, status: o.status, outcome: o.outcome }));
	const notRunCount = Math.max(notRunCountIn ?? notRun.length, notRun.length);
	const missing = { notRun, notRunCount, notRunNote: CUMULATIVE_NOT_RUN(notRun, notRunCount) };
	const outlet = (b.summary.ewrAssurance ?? []).find((s) => s.isOutlet) ?? null;
	const baseRate = outlet?.overall.rate ?? null;
	const baseDays = b.summary.catchment.ewrDaysNotMet;
	const pp = (rate: number | null | undefined) => (rate === null || rate === undefined || baseRate === null ? null : (rate - baseRate) * 100);
	const applications: EvidenceCumulativeApplication[] = [...others]
		.sort((x, y) => (x.runCreatedAt < y.runCreatedAt ? -1 : x.runCreatedAt > y.runCreatedAt ? 1 : x.scenarioId < y.scenarioId ? -1 : 1))
		.map((o) => {
			const reason =
				o.engineVersion !== b.engineVersion
					? `not counted: run by engine ${o.engineVersion}, the baseline by ${b.engineVersion}`
					: o.startDate !== b.startDate || o.endDate !== b.endDate
						? 'not counted: another period than the baseline’s'
						: o.runoffModel !== b.runoffModel
							? 'not counted: another runoff model than the baseline’s'
							: null;
			return {
				scenarioId: o.scenarioId,
				scenarioName: o.scenarioName,
				status: o.status,
				outcome: o.outcome,
				runId: o.runId,
				runCreatedAt: o.runCreatedAt,
				comparable: reason === null,
				reason,
				// A decided application counts only while its licence is in force, and then on its licensed terms (227/228).
				terms: o.status === 'decided' ? ('licensed' as const) : ('applied' as const),
				ewrDays: diff(baseDays, o.ewrDaysNotMet),
				reservePp: pp(o.reserveOutlet?.rate)
			};
		});
	const counted = applications.filter((x) => x.comparable);
	const sumOf = (vals: (number | null)[]) => (vals.some((v) => v !== null) ? vals.reduce<number>((t, v) => t + (v ?? 0), 0) : null);
	const total = { ewrDays: sumOf(counted.map((x) => x.ewrDays)), reservePp: sumOf(counted.map((x) => x.reservePp)) };
	let withThis: EvidenceCumulative['withThis'] = null;
	if (a) {
		const own = { ewrDays: diff(baseDays, a.summary.catchment.ewrDaysNotMet), reservePp: pp(outlet ? matchSite(a.summary.ewrAssurance ?? [], outlet)?.overall.rate : null) };
		withThis = { ewrDays: sumOf([total.ewrDays, own.ewrDays]), reservePp: sumOf([total.reservePp, own.reservePp]) };
	}
	if (truncated) return { applications, counted: counted.length, truncated, total: { ewrDays: null, reservePp: null }, withThis: a ? { ewrDays: null, reservePp: null } : null, ...missing };
	return { applications, counted: counted.length, truncated, total, withThis, ...missing };
}

/**
 * Every application on the baseline together (evidence-11, finding C26): read
 * from a completed cumulative assessment of exactly this application and the
 * others with their current ops, which ran the baseline, each alone and all
 * together on one engine. A conflict, or an op that doesn't apply together,
 * makes it not assessed with the reason named: never a silent merge.
 */
function combinedOf(a: EvidenceInput['application'], c: EvidenceCombinedInput): EvidenceCombined {
	const report = c.assessment?.report ?? null;
	const outletRow = (metric: 'ewr_days_not_met' | 'reserve_months_met') => report?.rows.find((r) => r.metric === metric && r.isOutlet) ?? null;
	const ewrRow = outletRow('ewr_days_not_met');
	const reserveRow = outletRow('reserve_months_met');
	const position = new Map((report?.scenarios ?? []).map((x, i) => [x.id, i]));
	const single = (row: typeof ewrRow, id: string) => {
		const i = position.get(id);
		return row && i !== undefined ? (row.singleChanges[i] ?? null) : null;
	};
	const others = [...c.others].sort((x, y) => (x.scenarioName < y.scenarioName ? -1 : x.scenarioName > y.scenarioName ? 1 : x.scenarioId < y.scenarioId ? -1 : 1));
	const applications: EvidenceCombined['applications'] = [
		...(a
			? [{ scenarioId: a.scenario.id, scenarioName: a.scenario.name, status: a.scenario.status, outcome: null, isThis: true }]
			: []),
		...others.map((o) => ({ scenarioId: o.scenarioId, scenarioName: o.scenarioName, status: o.status, outcome: o.outcome, isThis: false }))
	].map((x) => ({ ...x, ewrDays: single(ewrRow, x.scenarioId), reserveMonths: single(reserveRow, x.scenarioId) }));
	const measure = (row: typeof ewrRow): EvidenceCombinedMeasure | null =>
		row ? { baseline: row.baseline, combined: row.combined, change: row.combinedChange, sumOfSingles: row.sumOfSingles, interaction: row.interaction } : null;
	// evidence-26: the assessment's background at full allocation, its own row set beside the baseline's.
	const bg = c.assessment?.background ?? null;
	const bgRow = (metric: 'ewr_days_not_met' | 'reserve_months_met') => bg?.report.rows.find((r) => r.metric === metric && r.isOutlet) ?? null;
	const notAssessed = !others.length
		? COMBINED_NONE
		: applications.length < 2
			? COMBINED_ONE
			: c.unavailable
			? `Not assessed: ${c.unavailable}`
			: c.conflicts.length
				? COMBINED_CONFLICT(c.conflicts)
				: c.problems.length
					? COMBINED_PROBLEMS(c.problems)
					: c.assessment
						? ewrRow
							? null
							: COMBINED_NO_OUTLET
						: c.pending
							? COMBINED_PENDING
							: COMBINED_NOT_RUN(applications.length);
	const assessed = notAssessed === null;
	return {
		dams: assessed && report ? combinedDams(report) : [],
		applications: assessed ? applications : applications.map((x) => ({ ...x, ewrDays: null, reserveMonths: null })),
		assessment: c.assessment && assessed ? { id: c.assessment.id, name: c.assessment.name, createdAt: c.assessment.createdAt, createdBy: c.assessment.createdBy, engineVersion: c.assessment.engineVersion } : null,
		conflicts: [...c.conflicts],
		problems: [...c.problems],
		ewrDays: assessed ? measure(ewrRow) : null,
		reserveMonths: assessed ? measure(reserveRow) : null,
		warnings: assessed ? [...(report?.warnings ?? []), ...(bg?.report.warnings ?? []).map((w) => `${bg!.label}: ${w}`)] : [],
		notAssessed,
		background: assessed && bg ? { label: bg.label, runLabel: bg.runLabel, ewrDays: measure(bgRow('ewr_days_not_met')), reserveMonths: measure(bgRow('reserve_months_met')) } : null
	};
}

/**
 * The assessment's dam rows (evidence-26): each dam it worked a firm yield
 * out for, in its order. A firm yield within the search's own tolerance of
 * the baseline's (network/yield.ts YIELD_DEFAULT_TOLERANCE, 0.1 % of the larger;
 * not imported, so the report page doesn't load the model) is unchanged.
 */
const DAM_YIELD_TOLERANCE = 0.001;
function combinedDams(report: CumulativeReport): EvidenceCombinedDam[] {
	const ids = report.dams?.nodeIds ?? [];
	const onVolumes = report.dams?.onVolumes ?? false;
	const verdict = (m: EvidenceCombinedMeasure | null, tol: number): EvidenceCombinedVerdict | null => {
		if (!m || m.change === null || m.baseline === null || m.combined === null) return null;
		if (Math.abs(m.change) <= tol * Math.max(Math.abs(m.baseline), Math.abs(m.combined))) return 'unchanged';
		return m.change > 0 ? 'higher' : 'lower';
	};
	return ids.flatMap((id) => {
		const row = (metric: 'dam_firm_yield' | 'dam_reliability') => report.rows.find((r) => r.metric === metric && r.siteNodeId === id) ?? null;
		const y = row('dam_firm_yield');
		const r = row('dam_reliability');
		if (!y && !r) return [];
		const m = (x: typeof y): EvidenceCombinedMeasure | null =>
			x ? { baseline: x.baseline, combined: x.combined, change: x.combinedChange, sumOfSingles: x.sumOfSingles, interaction: x.interaction } : null;
		const firmYield = m(y);
		const reliability = m(r);
		return [{ nodeId: id, name: (y ?? r)!.site ?? id, firmYield, reliability, verdict: { firmYield: verdict(firmYield, DAM_YIELD_TOLERANCE), reliability: verdict(reliability, 1e-9) }, onVolumes }];
	});
}

/** Page 1's row over every application together (application reports only). */
function combinedRow(c: EvidenceCombined): EvidenceRow {
	const m = c.ewrDays;
	const all = c.applications.map((x) => (x.isThis ? `“${x.scenarioName}” (this one)` : `“${x.scenarioName}”`));
	const names = all.length > COMBINED_NAMED ? [...all.slice(0, COMBINED_NAMED), `${all.length - COMBINED_NAMED} more in § 4`] : all;
	const at = c.assessment;
	return {
		id: 'otherApplications',
		label: COMBINED_LABEL,
		basis: COMBINED_BASIS,
		subject: null,
		unit: 'days',
		higherIsWorse: true,
		baseline: m?.baseline ?? null,
		application: m?.combined ?? null,
		change: m ? { run: m.change, band: null, bandNote: COMBINED_NO_BAND, worse: null } : null,
		notAssessed: c.notAssessed,
		note:
			m && at
				? `${all.length} applications together: ${names.join(', ')}.${m.interaction === null ? '' : ` Interaction ${signed(fixed(m.interaction, 0))} ${Math.abs(Math.round(m.interaction)) === 1 ? 'day' : 'days'}: what they do together beyond the sum of each alone.`} Assessment “${at.name}” (${day(at.createdAt)}${at.engineVersion ? `, engine ${at.engineVersion}` : ''}).`
				: null
	};
}

// ---------------------------------------------------------------------------
// Page 1: the mitigation alternatives (evidence-26, 298_scenario_alternatives)
// ---------------------------------------------------------------------------

/** An alternative on another baseline than the report's: its whole column. */
export const ALTERNATIVE_OTHER_BASELINE = 'Not assessed: this alternative ran on another baseline than the application, so its figures aren’t comparable; cite a run of it on the application’s baseline.';
/** An alternative whose run's server stamp doesn't match its results (077): its whole column. */
export const ALTERNATIVE_UNVERIFIED =
	'Not assessed: this alternative’s run was not stored by the model run itself (its server stamp is missing or no longer matches its results); run it again and cite the new run.';
/** Page 1's combined row, under an alternative. */
export const ALTERNATIVE_NOT_COMBINED = 'Not assessed for an alternative: the other applications are assessed together with the application, not its alternatives.';
/** A row the alternative's run has nothing for (works or a unit it doesn't have). */
export const ALTERNATIVE_NO_ROW = 'Not assessed: the alternative’s run has nothing to set beside this row.';

/** The alternatives the report reads: the first ALTERNATIVES_MAX, none for baseline evidence. */
const citedAlternatives = (input: EvidenceInput): EvidenceAlternativeInput[] => (input.application ? (input.alternatives ?? []).slice(0, ALTERNATIVES_MAX) : []);

const rowKey = (r: Pick<EvidenceRow, 'id' | 'subject'>) => `${r.id}\u0000${r.subject ?? ''}`;

/**
 * Each alternative's column on page 1 (evidence-26): the rows are the
 * application's (G6: page 1's rows are fixed by the application), and each
 * gains one cell per alternative with the alternative's value and its change
 * against the baseline, built by the same rules as the application's own
 * column (changeRows), banded by the alternative's own paired ensemble on the
 * cited one when it has one. The works rows stay at the application's works,
 * so the alternative is read at the same sites. Another unit whose supply only
 * an alternative moves gets a row of its own, with the application's value
 * beside it, so a mitigation that shifts the loss to a neighbour shows. Mutates
 * `rows`; returns the alternatives as the document lists them.
 */
function alternativesOf(input: EvidenceInput, rows: EvidenceRow[], cited: EvidenceEnsembleInput | null): EvidenceAlternative[] {
	const a = input.application!;
	const b = input.baseline;
	const list = citedAlternatives(input);
	if (!list.length) return [];
	const cells: Map<string, EvidenceAlternativeCell>[] = [];
	const altUsers: EvidenceUser[][] = [];
	const out = list.map((alt): EvidenceAlternative => {
		const sc = alt.run.scenario;
		const why = sc.baseRunId !== b.id ? ALTERNATIVE_OTHER_BASELINE : !alt.verified ? ALTERNATIVE_UNVERIFIED : null;
		const onBase = why === null;
		const pairedRow = onBase ? citedPaired(alt.paired, cited) : null;
		const paired = pairedRow?.paired ?? null;
		// Read at the application's works (worksRows takes the ops and classes), with the alternative's own units and figures.
		const asApp = { ...alt.run, scenario: { ...sc, ops: a.scenario.ops, classified: a.scenario.classified } };
		const altInput: EvidenceInput = { ...input, application: asApp };
		const change = changeCell(altInput, cited, paired);
		const own = new Map<string, EvidenceAlternativeCell>();
		if (onBase) {
			for (const r of changeRows(altInput, paired, allocationSection(b, asApp), change))
				if (r.id !== 'userSupply' || r.subject === null) own.set(rowKey(r), { value: r.application, change: r.change, notAssessed: r.notAssessed, note: r.note });
			altUsers.push(userRows(b, asApp, paired, change));
		} else altUsers.push([]);
		cells.push(own);
		const classes = sc.classified;
		return {
			label: alt.label,
			runId: alt.run.id,
			runLabel: alt.run.label,
			engineVersion: alt.run.engineVersion,
			createdAt: alt.run.createdAt,
			createdBy: alt.run.createdBy,
			scenarioId: sc.id,
			scenarioName: sc.name,
			opsSha256: sc.opsSha256,
			ops: sc.ops.map((op, index) => ({ index, class: classes[index] ?? 'baseline', op })),
			proposals: classes.filter((c) => c === 'proposal').length,
			assumptions: classes.filter((c) => c === 'baseline').length,
			allocationMode: alt.run.summary.allocations?.mode ?? null,
			pairedId: pairedRow?.id ?? null,
			notAssessed: why
		};
	});

	// Another unit whose supply only an alternative moves: a row of its own, the application's value beside it.
	const appUsers = userRows(b, a, citedPaired(input.ensembles.paired, cited)?.paired ?? null, () => null);
	const inBoth = (u: EvidenceUser) => !u.own && u.onlyIn === null && u.suppliedA !== null && u.suppliedB !== null;
	const moved = (u: EvidenceUser) => inBoth(u) && Math.abs((u.suppliedB! - u.suppliedA!) * 100) >= 0.1;
	const listed = new Set(rows.filter((r) => r.id === 'userSupply' && r.subject !== null).map((r) => r.subject!));
	const extra = new Map<string, EvidenceUser>();
	for (const us of altUsers) for (const u of us) if (moved(u) && !listed.has(u.name) && !extra.has(u.name)) extra.set(u.name, u);
	if (extra.size) {
		const last = rows.reduce((at, r, i) => (r.id === 'userSupply' ? i : at), -1);
		const added = [...extra.values()]
			.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
			.map((x): EvidenceRow => {
				const u = appUsers.find((y) => y.nodeId === x.nodeId) ?? null;
				const fa = u?.suppliedA ?? x.suppliedA;
				const fb = u && inBoth(u) ? u.suppliedB : null;
				return {
					id: 'userSupply',
					label: 'Other users’ supply',
					basis: 'Share of demand supplied, whole run',
					subject: x.name,
					unit: '% of demand',
					higherIsWorse: false,
					baseline: fa === null ? null : fa * 100,
					application: fb === null ? null : fb * 100,
					// Unbanded here: the application's band on this unit is § 4's (its own rows above carry theirs).
					change: fa !== null && fb !== null ? { run: (fb - fa) * 100, band: null, bandNote: 'no band: listed because an alternative moves it; § 4 bands the application’s change', worse: null } : null,
					notAssessed: null,
					note: 'Listed because an alternative moves it by 0.1 percentage points or more.'
				};
			});
		rows.splice(last + 1, 0, ...added);
	}

	for (const r of rows) {
		r.alternatives = out.map((alt, i) => {
			if (alt.notAssessed) return { value: null, change: null, notAssessed: alt.notAssessed, note: null };
			if (r.id === 'otherApplications') return { value: null, change: null, notAssessed: ALTERNATIVE_NOT_COMBINED, note: null };
			if (r.id === 'userSupply' && r.subject !== null) {
				const u = altUsers[i]!.find((x) => x.name === r.subject && inBoth(x));
				return u ? { value: u.suppliedB! * 100, change: u.change, notAssessed: null, note: null } : { value: null, change: null, notAssessed: ALTERNATIVE_NO_ROW, note: null };
			}
			const found = cells[i]!.get(rowKey(r));
			if (found) return found;
			// The application moved no other unit, this alternative does: they are the rows below.
			if (r.id === 'userSupply') {
				const n = altUsers[i]!.filter(moved).length;
				return { value: null, change: null, notAssessed: null, note: `${n} other ${n === 1 ? 'unit’s' : 'units’'} supply changed by 0.1 percentage points or more under this alternative (listed below).` };
			}
			return { value: null, change: null, notAssessed: ALTERNATIVE_NO_ROW, note: null };
		});
	}
	return out;
}

/** The page-1 rows an alternative's cell reads from its run's summary alone (the river at the outlet and the Reserve sites). */
export const ALTERNATIVE_SUMMARY_ROWS: ReadonlySet<EvidenceRow['id']> = new Set<EvidenceRow['id']>(['reserve', 'ewrDays', 'shortfall', 'noFlowDays', 'outflowMar']);

/**
 * An alternative's cell on a page-1 row that reads only its run's summary and
 * the baseline's (ALTERNATIVE_SUMMARY_ROWS), as changeRows builds it: the
 * value and the run's own change against the baseline (the band aside, which
 * reads ensembles). Null for any other row. The reproduction bundle checks a
 * cited alternative's column with it (bundle.ts, `alternative:<n>`).
 */
export function alternativeSummaryCell(row: Pick<EvidenceRow, 'id' | 'subject'>, baseline: RunSummary, alt: RunSummary): { value: number | null; run: number | null } | null {
	const b = { summary: baseline } as EvidenceRunInput;
	const a = { summary: alt } as EvidenceRunInput;
	switch (row.id) {
		case 'reserve': {
			const site = (baseline.ewrAssurance ?? []).find((s) => s.name === row.subject);
			if (!site) return { value: null, run: null };
			const ra = site.overall.rate;
			const rb = matchSite(alt.ewrAssurance ?? [], site)?.overall.rate ?? null;
			return { value: rb === null ? null : rb * 100, run: ra === null || rb === null ? null : (rb - ra) * 100 };
		}
		case 'ewrDays':
			return { value: alt.catchment.ewrDaysNotMet, run: diff(baseline.catchment.ewrDaysNotMet, alt.catchment.ewrDaysNotMet) };
		case 'shortfall': {
			const sa = outletShortfallMm3(b);
			const sb = outletShortfallMm3(a);
			return { value: sb, run: diff(sa, sb) };
		}
		case 'noFlowDays': {
			const fa = baseline.catchment.noFlow ?? null;
			const fb = alt.catchment.noFlow ?? null;
			return { value: fb?.days ?? null, run: fa && fb ? fb.days - fa.days : null };
		}
		case 'outflowMar': {
			const oa = marMm3(baseline.catchment.meanSimulatedOutflowM3Day);
			const ob = marMm3(alt.catchment.meanSimulatedOutflowM3Day);
			return { value: ob, run: diff(oa, ob) };
		}
		default:
			return null;
	}
}

/** What an assessor will ask about the alternatives (evidence-26). */
function alternativeQuestions(alts: readonly EvidenceAlternative[], applicationEngine: string | null): string[] {
	const out: string[] = [];
	for (const x of alts) {
		const name = `Alternative “${x.label}”`;
		if (x.notAssessed) out.push(`${name}: ${x.notAssessed}`);
		if (x.assumptions)
			out.push(
				`${name} changes ${x.assumptions === 1 ? 'a baseline assumption' : `${x.assumptions} baseline assumptions`} (A.2): expect the assessor to ask whether its column compares like with like; keep an alternative to the applicant’s own works.`
			);
		if (applicationEngine && x.engineVersion !== applicationEngine)
			out.push(`${name} ran on engine ${x.engineVersion}, the application on ${applicationEngine}: expect the assessor to ask whether the difference is the engine’s; run both again on one engine.`);
	}
	return out;
}

function userRows(b: EvidenceRunInput, a: EvidenceInput['application'], paired: PairedSummary | null, change: ChangeCell): EvidenceUser[] {
	const n = paired?.members ?? 0;
	const owned = new Set(a?.scenario.ownedNodeIds ?? []);
	type Node = { nodeId: string; name: string; kind: 'farm' | 'user'; fractionSupplied: number };
	const nodes = (run: EvidenceRunInput): Node[] => [
		...run.summary.farms.map((f) => ({ nodeId: f.nodeId, name: f.name, kind: 'farm' as const, fractionSupplied: f.fractionSupplied })),
		...(run.summary.users ?? []).map((u) => ({ nodeId: u.nodeId, name: u.name, kind: 'user' as const, fractionSupplied: u.fractionSupplied }))
	];
	const rel = (run: EvidenceRunInput | null, id: string) => run?.summary.supplyAssurance?.reliability.find((r) => r.nodeId === id) ?? null;
	/** A unit in both runs: its change in pp, with the paired band on its share supplied. */
	const supplyChange = (nodeId: string, fa: number | null, fb: number | null): EvidenceChange | null => {
		if (!a || fa === null || fb === null) return null;
		const p = paired?.supply?.find((x) => x.nodeId === nodeId);
		return change((fb - fa) * 100, p?.band, worseOf(p?.worse, n), 100, ENSEMBLE_MEASURES_SINCE);
	};
	const na = nodes(b);
	const nb = a ? nodes(a) : [];
	const inB = new Map(nb.map((x) => [x.nodeId, x]));
	const inA = new Set(na.map((x) => x.nodeId));
	const rows: EvidenceUser[] = na.map((x) => {
		const y = inB.get(x.nodeId);
		const ra = rel(b, x.nodeId);
		const rb = rel(a, x.nodeId);
		return {
			nodeId: x.nodeId,
			name: y?.name ?? x.name,
			kind: x.kind,
			own: owned.has(x.nodeId),
			suppliedA: finite(x.fractionSupplied),
			suppliedB: y ? finite(y.fractionSupplied) : null,
			timeReliabilityA: ra?.timeReliability ?? null,
			timeReliabilityB: rb?.timeReliability ?? null,
			annualReliabilityA: ra?.annualReliability ?? null,
			annualReliabilityB: rb?.annualReliability ?? null,
			onlyIn: a && !y ? 'baseline' : null,
			change: supplyChange(x.nodeId, finite(x.fractionSupplied), y ? finite(y.fractionSupplied) : null)
		};
	});
	for (const y of nb) {
		if (inA.has(y.nodeId)) continue;
		const rb = rel(a, y.nodeId);
		rows.push({
			nodeId: y.nodeId,
			name: y.name,
			kind: y.kind,
			own: owned.has(y.nodeId),
			suppliedA: null,
			suppliedB: finite(y.fractionSupplied),
			timeReliabilityA: null,
			timeReliabilityB: rb?.timeReliability ?? null,
			annualReliabilityA: null,
			annualReliabilityB: rb?.annualReliability ?? null,
			onlyIn: 'application',
			change: null
		});
	}
	return rows;
}

/**
 * § 4: per EWR site (outlet first), the days each farm or water user upstream
 * got its whole demand while the site's EWR was not met, both runs (the
 * environmentalist's "the river fails while users are served in full").
 * Sites and units matched by id; units never served in full on a failing day
 * are listed with 0, so the table shows who was checked.
 */
function servedSection(b: EvidenceRunInput, a: EvidenceInput['application']): EvidenceServedWhileFailing {
	const daily = dailyEwrWords(b.summary.catchment?.outletEwr ?? a?.summary.catchment?.outletEwr);
	const la = b.summary.servedWhileEwrFails;
	const lb = a ? a.summary.servedWhileEwrFails : null;
	if (!la) return { notAssessed: beforeMeasures(a ? 'the baseline was' : 'the run was'), sites: [] };
	if (a && !lb) return { notAssessed: beforeMeasures('the application was'), sites: [] };
	const owned = new Set(a?.scenario.ownedNodeIds ?? []);
	return {
		notAssessed: null,
		sites: la.map((sa) => {
			const sb = lb?.find((x) => x.nodeId === sa.nodeId) ?? null;
			const inA = new Map(sa.units.map((u) => [u.nodeId, u]));
			const inB = new Map((sb?.units ?? []).map((u) => [u.nodeId, u]));
			const ids = [...sa.units.map((u) => u.nodeId), ...(sb?.units ?? []).map((u) => u.nodeId).filter((id) => !inA.has(id))];
			const units = ids.map((id) => {
				const ua = inA.get(id);
				const ub = inB.get(id);
				return { nodeId: id, name: (ub ?? ua)!.name, own: owned.has(id), daysA: ua ? ua.days : null, daysB: a ? (ub ? ub.days : null) : null };
			});
			const reported = (u: (typeof units)[number]) => (a ? (u.daysB ?? -1) : (u.daysA ?? -1));
			units.sort((x, y) => reported(y) - reported(x) || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
			return {
				key: sa.nodeId ?? 'outlet',
				name: sa.name,
				isOutlet: sa.nodeId === null,
				basis: sa.basis === 'ruleTable' ? 'the Reserve rule table’s daily requirement' : daily ? `the daily EWR from the ${daily}` : 'the pragmatic EWR',
				daysNotMetA: sa.daysNotMet,
				daysNotMetB: a ? (sb?.daysNotMet ?? null) : null,
				units
			};
		})
	};
}

/** The "read these first" count: units served in full on days a site below them failed, in the reported run; null when none was. */
function servedFlag(sv: EvidenceServedWhileFailing, app: boolean): string | null {
	const items = sv.sites.flatMap((site) =>
		site.units.flatMap((u) => {
			const days = app ? u.daysB : u.daysA;
			if (!days) return [];
			return [{ days, text: `${u.name}${u.own ? ' (the applicant’s)' : ''} ${days} day${days === 1 ? '' : 's'} at ${site.isOutlet ? 'the outlet' : site.name}${app && u.daysA !== null ? ` (baseline ${u.daysA})` : ''}` }];
		})
	);
	if (!items.length) return null;
	const SHOWN = 5;
	const units = new Set(sv.sites.flatMap((s) => s.units.filter((u) => (app ? u.daysB : u.daysA)).map((u) => u.nodeId))).size;
	items.sort((x, y) => y.days - x.days);
	const more = items.length > SHOWN ? `; and ${items.length - SHOWN} more` : '';
	return `${units} unit${units === 1 ? ' got its' : 's got their'} whole demand on days an EWR site below ${units === 1 ? 'it' : 'them'} was not met${app ? ' in the application' : ''}: ${items
		.slice(0, SHOWN)
		.map((x) => x.text)
		.join('; ')}${more} (§ 4).`;
}

// ---------------------------------------------------------------------------
// § 5 Registered water use (WP-3.10)
// ---------------------------------------------------------------------------

/** Why § 5 and its page-1 row have nothing to compare. */
export const ALLOCATIONS_NOT_ASSESSED = {
	none: 'Not assessed: the runs carry no registered volumes (WARMS registrations, licences), so modelled use can’t be compared with a registered volume. An editor adds them on the Allocations tab; the model then has to run again.',
	notMatched: (n: number) =>
		`Not assessed: none of the runs’ ${n} registered volume${n === 1 ? ' is' : 's are'} matched to a farm or water user in them. Match them on the Allocations tab and run the model again.`,
	noWholeYear: 'Not assessed: the runs cover no whole water year, so no year’s use is judged.',
	/** Served to a viewer kept from each registered volume when no unit of the applicant's own is judged (#523 G1c). */
	othersWithheld:
		'Not shown: this project shows registered volumes to its editors and owners only, so this row counts an applicant’s own units alone, and none here has a whole water year judged.'
} as const;

const SOURCES: readonly AllocationWaterSource[] = ['surface', 'groundwater'];
const hasVolume = (n: AllocationNodeComparison) => n.surface.allocationIds.length > 0 || n.groundwater.allocationIds.length > 0;
const allocationCount = (c: NonNullable<EvidenceRunInput['allocations']>) =>
	c.nodes.reduce((k, n) => k + n.surface.allocationIds.length + n.groundwater.allocationIds.length, 0) + c.unmatchedAllocationIds.length + c.notInRunAllocationIds.length;

function countsOf(side: AllocationSourceComparison): EvidenceAllocationCounts {
	const whole = side.years.filter((y) => !y.partial);
	const n = (f: (y: AllocationYear) => boolean) => whole.filter(f).length;
	return {
		wholeYears: whole.length,
		over: n((y) => y.status === 'over'),
		within: n((y) => y.status === 'within'),
		under: n((y) => y.status === 'under'),
		noVolume: n((y) => y.status === 'unregistered' || y.status === 'none')
	};
}

/**
 * § 5: per farm or water user with a registered volume in either run, per
 * water source with one, every water year of both runs: the registered
 * volume and the modelled use, and whole years counted over, within and
 * under the band. Units are matched by node id (as § 4 matches them) and
 * named by the unit, never the holder (D3). Only the applicant's own units
 * are listed one by one (evidence-15): every other unit is in one total per
 * water source (otherUnitTotals), at FARMER_K or more registered users, and
 * per water year at FARMER_K or more holding a volume in force (evidence-18).
 */
function allocationSection(b: EvidenceRunInput, a: EvidenceInput['application']): EvidenceAllocations {
	const ca = b.allocations ?? null;
	const cb = a ? (a.allocations ?? null) : null;
	// evidence-17: only an applicant's application has units of its own here; a team scenario's are an editor's choice (D3).
	const owned = new Set(a?.scenario.origin === 'applicant' ? a.scenario.ownedNodeIds : []);
	const unitsA = (ca?.nodes ?? []).filter(hasVolume);
	const unitsB = (cb?.nodes ?? []).filter(hasVolume);
	const total = Math.max(ca ? allocationCount(ca) : 0, cb ? allocationCount(cb) : 0);
	const inA = new Map((ca?.nodes ?? []).map((n) => [n.nodeId, n]));
	const inB = new Map((cb?.nodes ?? []).map((n) => [n.nodeId, n]));
	const ids = [...unitsA.map((n) => n.nodeId), ...unitsB.map((n) => n.nodeId).filter((id) => !unitsA.some((n) => n.nodeId === id))];

	const units: EvidenceAllocationUnit[] = ids.map((nodeId) => {
		const na = inA.get(nodeId) ?? null;
		const nb = inB.get(nodeId) ?? null;
		const sources: EvidenceAllocationSource[] = [];
		for (const src of SOURCES) {
			const sa = na ? na[src] : null;
			const sb = nb ? nb[src] : null;
			if (!sa?.allocationIds.length && !sb?.allocationIds.length) continue;
			const byYearA = new Map((sa?.years ?? []).map((y) => [y.waterYear, y]));
			const byYearB = new Map((sb?.years ?? []).map((y) => [y.waterYear, y]));
			const years = [...new Set([...byYearA.keys(), ...byYearB.keys()])].sort((x, y) => x - y);
			sources.push({
				waterSource: src,
				// evidence-16: how the surface use was measured, and what is reported beside it, never in it.
				measuredAtA: sa?.measuredAt ?? null,
				measuredAtB: sb?.measuredAt ?? null,
				years: years.map((wy): EvidenceAllocationYear => {
					const ya = byYearA.get(wy) ?? null;
					const yb = byYearB.get(wy) ?? null;
					const any = (ya ?? yb)!;
					return {
						waterYear: wy,
						days: any.days,
						yearDays: any.yearDays,
						partialA: ya ? ya.partial : null,
						partialB: yb ? yb.partial : null,
						registeredA: ya ? ya.registeredM3 : null,
						modelledA: ya ? ya.modelledM3 : null,
						statusA: ya ? ya.status : null,
						registeredB: yb ? yb.registeredM3 : null,
						modelledB: yb ? yb.modelledM3 : null,
						statusB: yb ? yb.status : null,
						damDrawA: ya?.damDrawM3 ?? null,
						damDrawB: yb?.damDrawM3 ?? null,
						damLossesA: ya?.damLossesM3 ?? null,
						damLossesB: yb?.damLossesM3 ?? null
					};
				}),
				countsA: sa?.allocationIds.length ? countsOf(sa) : null,
				countsB: sb?.allocationIds.length ? countsOf(sb) : null,
				meanModelledA: sa ? sa.meanModelledM3PerYear : null,
				meanRegisteredA: sa ? sa.meanRegisteredM3PerYear : null,
				meanModelledB: sb ? sb.meanModelledM3PerYear : null,
				meanRegisteredB: sb ? sb.meanRegisteredM3PerYear : null,
				capA: capOf(b, nodeId, src),
				capB: a ? capOf(a, nodeId, src) : null
			});
		}
		const n = (nb ?? na)!;
		return { nodeId, name: n.name, kind: n.kind, own: owned.has(nodeId), onlyIn: a && !nb ? 'baseline' : a && !na ? 'application' : null, sources };
	});

	const toleranceA = ca?.tolerance ?? null;
	const toleranceB = cb?.tolerance ?? null;
	const A = allocationTotals({ units }, 'A');
	const B = a ? allocationTotals({ units }, 'B') : null;
	const others = otherUnitTotals(units.filter((u) => !u.own), toleranceA, toleranceB, heldBy(b, ca), a ? heldBy(a, cb) : null);
	return {
		notAssessed: total === 0 ? ALLOCATIONS_NOT_ASSESSED.none : units.length === 0 ? ALLOCATIONS_NOT_ASSESSED.notMatched(total) : null,
		modeA: b.summary.allocations?.mode ?? null,
		modeB: a ? (a.summary.allocations?.mode ?? null) : null,
		toleranceA,
		toleranceB,
		units: [...units.filter((u) => u.own), ...others.units],
		notMatchedA: ca ? ca.unmatchedAllocationIds.length + ca.notInRunAllocationIds.length : 0,
		notMatchedB: a ? (cb ? cb.unmatchedAllocationIds.length + cb.notInRunAllocationIds.length : 0) : null,
		othersLeftOut: others.leftOut,
		unitYears: { overA: A.over, judgedA: A.judged, overB: B ? B.over : null, judgedB: B ? B.judged : null }
	};
}

/** The label of a total of other units (evidence-15). */
export const otherUnitsName = (n: number) => `Other registered users (${n} units)`;

const sumOrNull = (xs: (number | null)[]) => (xs.some((x) => x !== null) ? xs.reduce<number>((s, x) => s + (x ?? 0), 0) : null);

/**
 * One run's registered volumes on given units and a water source, each with
 * its holder (evidence-18, #523 G): the rows its comparison counted
 * (`allocationIds`), with their dates from the run's own input and their
 * holder from `allocationHolders` (a row without one shares the key 'gone';
 * no map at all, each row is its unit's). Null
 * when the run has no comparison.
 */
type HeldBy = { rows: (nodeIds: ReadonlySet<string>, src: AllocationWaterSource) => HeldVolume[]; start: string; end: string };
function heldBy(run: EvidenceRunInput, c: AllocationComparison | null): HeldBy | null {
	if (!c) return null;
	const keys = run.allocationHolders ?? null;
	// With keys, a row without one shares one key ('gone': at most one holder, #523 N); without any (an older caller), each is its unit's.
	const entries = new Map((run.inputs.model.allocations ?? []).map((e) => [e.id, e]));
	return {
		start: c.startDate,
		end: c.endDate,
		rows: (nodeIds, src) =>
			c.nodes
				.filter((n) => nodeIds.has(n.nodeId))
				.flatMap((n) =>
					n[src].allocationIds.map((id): HeldVolume => {
						const e = entries.get(id);
						// A counted row always comes from the run's input; were one missing, it counts as open-dated, its unit's.
						return { holder: keys ? (keys[id] ?? 'gone') : `n:${n.nodeId}`, volumeM3PerYear: e ? e.volumeM3PerYear : 1, waterUse: e?.waterUse ?? null, validFrom: e?.validFrom ?? null, validTo: e?.validTo ?? null };
					})
				)
	};
}

/**
 * Every unit that isn't the applicant's, summed per water source and water
 * year (evidence-15, D3): the registered volume and modelled use of each run,
 * the status of the sums, and the whole years counted from them. Gated on
 * registered users, not units (evidence-18, #523 G and the G1 review's finding
 * 6): a source fewer than FARMER_K hold over both runs is left out (its units
 * counted in `leftOut`), and a year whose takes in force on those units are
 * held by fewer than FARMER_K in a run, or dominated by one or two of them
 * (allocations/holders.ts totalShown), gives that run's modelled use only
 * (`withheldA` / `B`), as one holder's volume would otherwise be the total.
 */
function otherUnitTotals(
	others: EvidenceAllocationUnit[],
	tolA: number | null,
	tolB: number | null,
	heldA: HeldBy | null,
	heldB: HeldBy | null
): { units: EvidenceAllocationUnit[]; leftOut: number } {
	const units: EvidenceAllocationUnit[] = [];
	const left = new Set<string>();
	const ALL = ['0000-01-01', '9999-12-31'] as const;
	for (const src of SOURCES) {
		const holding = others.filter((u) => u.sources.some((s) => s.waterSource === src));
		if (!holding.length) continue;
		const ids = new Set(holding.map((u) => u.nodeId));
		const rowsA = heldA?.rows(ids, src) ?? [];
		const rowsB = heldB?.rows(ids, src) ?? [];
		if (holdersWithin([...rowsA, ...rowsB], ...ALL) < FARMER_K) {
			for (const u of holding) left.add(u.nodeId);
			continue;
		}
		/** Whether a run's registered volume in water year `wy` is fewer than FARMER_K holders', or one or two of them dominate it (never when that run has no comparison). */
		const withheld = (held: HeldBy | null, rows: HeldVolume[], wy: number) => {
			const span = held ? waterYearWithin(wy, held.start, held.end) : null;
			return !!span && !shownWithin(rows, span.from, span.to);
		};
		const parts = holding.map((u) => u.sources.find((s) => s.waterSource === src)!);
		const wys = [...new Set(parts.flatMap((p) => p.years.map((y) => y.waterYear)))].sort((x, y) => x - y);
		const years: EvidenceAllocationYear[] = wys.map((wy) => {
			const ys = parts.map((p) => p.years.find((y) => y.waterYear === wy)).filter((y): y is EvidenceAllocationYear => !!y);
			const side = (
				reg: (y: EvidenceAllocationYear) => number | null,
				mod: (y: EvidenceAllocationYear) => number | null,
				part: (y: EvidenceAllocationYear) => boolean | null,
				tol: number | null,
				hidden: boolean
			) => {
				const summed = sumOrNull(ys.map(reg));
				const registered = hidden && summed !== null ? null : summed;
				const modelled = sumOrNull(ys.map(mod));
				const partial = ys.some((y) => part(y) !== null) ? ys.some((y) => part(y) === true) : null;
				const status = registered === null || modelled === null ? null : allocationStatus(modelled, registered, tol ?? DEFAULT_ALLOCATION_TOLERANCE);
				return { registered, modelled, partial, status, withheld: hidden && summed !== null };
			};
			const sa = side((y) => y.registeredA, (y) => y.modelledA, (y) => y.partialA, tolA, withheld(heldA, rowsA, wy));
			const sb = side((y) => y.registeredB, (y) => y.modelledB, (y) => y.partialB, tolB, withheld(heldB, rowsB, wy));
			return {
				waterYear: wy,
				days: ys[0]!.days,
				yearDays: ys[0]!.yearDays,
				partialA: sa.partial,
				partialB: sb.partial,
				registeredA: sa.registered,
				modelledA: sa.modelled,
				statusA: sa.status,
				registeredB: sb.registered,
				modelledB: sb.modelled,
				statusB: sb.status,
				...(sa.withheld ? { withheldA: true as const } : {}),
				...(sb.withheld ? { withheldB: true as const } : {})
			};
		});
		const run = (r: 'A' | 'B') => {
			const has = parts.some((p) => (r === 'A' ? p.countsA : p.countsB) !== null);
			if (!has) return { counts: null, meanModelled: null, meanRegistered: null };
			const whole = years.filter((y) => (r === 'A' ? y.partialA : y.partialB) === false);
			const hid = (y: EvidenceAllocationYear) => (r === 'A' ? y.withheldA : y.withheldB) === true;
			const shown = whole.filter((y) => !hid(y));
			const st = (y: EvidenceAllocationYear) => (r === 'A' ? y.statusA : y.statusB);
			const n = (f: (s: ReturnType<typeof st>) => boolean) => shown.filter((y) => f(st(y))).length;
			const mean = (list: EvidenceAllocationYear[], f: (y: EvidenceAllocationYear) => number | null) => (list.length ? list.reduce((s, y) => s + (f(y) ?? 0), 0) / list.length : null);
			const withheldYears = whole.length - shown.length;
			return {
				counts: {
					wholeYears: whole.length,
					over: n((s) => s === 'over'),
					within: n((s) => s === 'within'),
					under: n((s) => s === 'under'),
					noVolume: n((s) => s === 'unregistered' || s === 'none'),
					...(withheldYears ? { withheld: withheldYears } : {})
				},
				meanModelled: mean(whole, (y) => (r === 'A' ? y.modelledA : y.modelledB)),
				// Over the years whose registered volume is given: a withheld year's isn't in it.
				meanRegistered: mean(shown, (y) => (r === 'A' ? y.registeredA : y.registeredB))
			};
		};
		const ra = run('A');
		const rb = run('B');
		units.push({
			nodeId: `others:${src}`,
			name: otherUnitsName(holding.length),
			kind: 'farm',
			own: false,
			onlyIn: null,
			aggregate: holding.length,
			sources: [
				{
					waterSource: src,
					years,
					countsA: ra.counts,
					countsB: rb.counts,
					meanModelledA: ra.meanModelled,
					meanRegisteredA: ra.meanRegistered,
					meanModelledB: rb.meanModelled,
					meanRegisteredB: rb.meanRegistered,
					capA: null,
					capB: null
				}
			]
		});
	}
	return { units, leftOut: left.size };
}

/**
 * A cap run's cap on one unit and source (evidence-6): the years its use
 * reached the registered volume and the days the licence limit held use back
 * (RunSummary.allocations; `limitBound` null before engine 1.40.0). null when
 * the run isn't a cap run or doesn't cap that source.
 */
function capOf(run: Pick<EvidenceRunInput, 'summary'>, nodeId: string, source: AllocationWaterSource): EvidenceCapYears | null {
	const s = run.summary.allocations;
	if (s?.mode !== 'cap') return null;
	const src = s.nodes.find((n) => n.nodeId === nodeId)?.sources.find((x) => x.waterSource === source);
	if (!src?.capReached) return null;
	return { capReached: src.capReached, limitBound: src.limitBound ?? null };
}

/** Σ over units and sources of a run's whole years over, and of those judged. */
function allocationTotals(al: Pick<EvidenceAllocations, 'units'>, run: 'A' | 'B') {
	let over = 0;
	let judged = 0;
	for (const u of al.units)
		for (const s of u.sources) {
			const c = run === 'A' ? s.countsA : s.countsB;
			if (c) ((over += c.over), (judged += c.wholeYears));
		}
	return { over, judged };
}

const bandWords = (tol: number | null) => (tol === null ? 'the band' : `±${fixed(tol * 100, 0)} %`);
/** The band, both runs' when they differ: "±10 %", or "±10 % (baseline), ±15 % (application)". */
const bandsWords = (al: EvidenceAllocations, app: boolean) =>
	app && al.toleranceA !== null && al.toleranceB !== null && al.toleranceA !== al.toleranceB
		? `${bandWords(al.toleranceA)} (baseline), ${bandWords(al.toleranceB)} (application)`
		: bandWords(al.toleranceA ?? al.toleranceB);
const modeWords = (m: EvidenceAllocations['modeA']) => (m === null ? 'not recorded' : ALLOCATION_MODE_LABEL[m]);

/**
 * The page-1 row's unit-years (`unitYears`) over the units § 5 lists one by
 * one only (the applicant's own; never a total of other units): what a
 * viewer kept from each registered volume is counted (#523 G1c). Every
 * unit's count, pooled over several runs at a fixed band, bounds one unit's
 * volume.
 */
export function ownUnitYears(al: Pick<EvidenceAllocations, 'units'>, app: boolean): NonNullable<EvidenceAllocations['unitYears']> {
	const listed = { units: al.units.filter((u) => u.aggregate === undefined) };
	const A = allocationTotals(listed, 'A');
	const B = app ? allocationTotals(listed, 'B') : null;
	return { overA: A.over, judgedA: A.judged, overB: B ? B.over : null, judgedB: B ? B.judged : null };
}

/**
 * Page 1's fixed "Registered vs modelled use" row (G6): unit-years above the
 * registered volume, both runs. `ownOnly`: counted over the units § 5 lists
 * one by one (`unitYears` as ownUnitYears gives it), for a viewer kept from
 * each registered volume (#523 G1c); with none judged, said as withheld.
 */
export function registeredUseRow(al: EvidenceAllocations, app: boolean, opts: { ownOnly?: boolean } = {}): EvidenceRow {
	// Per unit, before § 5's totals of other units (evidence-15).
	const uy = al.unitYears;
	const A = uy ? { over: uy.overA, judged: uy.judgedA } : allocationTotals(al, 'A');
	const B = app ? (uy && uy.overB !== null && uy.judgedB !== null ? { over: uy.overB, judged: uy.judgedB } : allocationTotals(al, 'B')) : null;
	const judged = A.judged + (B?.judged ?? 0);
	const notAssessed = al.notAssessed ?? (judged === 0 ? (opts.ownOnly ? ALLOCATIONS_NOT_ASSESSED.othersWithheld : ALLOCATIONS_NOT_ASSESSED.noWholeYear) : null);
	const mode =
		!app || al.modeA === al.modeB ? `allocation mode: ${modeWords(al.modeA)}` : `allocation mode: baseline ${modeWords(al.modeA)}, application ${modeWords(al.modeB)}`;
	const capped = al.modeA === 'cap' || al.modeB === 'cap' ? '; a capped run’s use can’t go far above its volume' : '';
	return {
		id: 'registeredUse',
		label: 'Registered vs modelled use',
		basis: `Whole water years in which a unit’s modelled use is more than ${bandsWords(al, app)} above its registered volume, summed over ${opts.ownOnly ? 'the applicant’s own units' : 'units'} and water sources (modelled, not metered)`,
		subject: null,
		unit: 'unit-years',
		higherIsWorse: true,
		baseline: notAssessed ? null : A.over,
		application: notAssessed || !B ? null : B.over,
		change: app ? { run: notAssessed || !B ? null : B.over - A.over, band: null, bandNote: NO_BAND.notCarried, worse: null } : null,
		notAssessed,
		note: notAssessed ? null : `${A.over} of ${A.judged} unit-years judged${B ? `; application ${B.over} of ${B.judged}` : ''}; ${mode}${capped} (§ 5)`
	};
}

/** The "read these first" line when the reported run's use is above a registered volume; null when it never is. */
export function allocationsOverFlag(al: EvidenceAllocations, app: boolean): string | null {
	const items = al.units.flatMap((u) =>
		u.sources.flatMap((s) => {
			const c = app ? s.countsB : s.countsA;
			if (!c || c.over === 0) return [];
			const was = app ? (s.countsA ? ` (baseline ${s.countsA.over} of ${s.countsA.wholeYears})` : ' (no volume in the baseline)') : '';
			return [`${u.name}${u.own ? ' (the applicant’s)' : ''}, ${s.waterSource} water, ${c.over} of ${c.wholeYears} whole water years${was}`];
		})
	);
	if (!items.length) return null;
	const SHOWN = 5;
	const more = items.length > SHOWN ? `; and ${items.length - SHOWN} more` : '';
	const differ = app && al.toleranceA !== null && al.toleranceB !== null && al.toleranceA !== al.toleranceB;
	const tol = `${bandWords(app ? (al.toleranceB ?? al.toleranceA) : al.toleranceA)}${differ ? ` (the application’s band; the baseline’s is ${bandWords(al.toleranceA)})` : ''}`;
	return `The ${app ? 'application' : 'baseline'}’s modelled use is more than ${tol} above the registered volume: ${items.slice(0, SHOWN).join('; ')}${more} (§ 5).`;
}

// ---------------------------------------------------------------------------
// § 6 The applicant's demand objects (evidence-9, issue #259)
// ---------------------------------------------------------------------------

/** Why § 6 lists nothing. */
export const DEMAND_OBJECTS_NONE =
	'Not assessed: no demand object is on the applicant’s units, and the application adds, changes or removes none there. A town’s, a household’s or livestock’s demand that isn’t a crop is a demand object.';

/**
 * § 6: every demand object on one of the applicant's units (its own, or a
 * unit the application adds) in either run: what the application does to
 * it (compared by id across the two runs' stored models, field by field),
 * its sizing, source and note as the application ran it (as the baseline
 * did, for one it removes), each run's mean demand, and the share of their
 * demand in the application by source (demandSourceShares, the run table's
 * shares). Read from the runs' stored inputs and summaries: nothing re-runs.
 */
function demandObjectSection(b: EvidenceRunInput, a: EvidenceInput['application']): EvidenceDemandObjects | null {
	if (!a) return null;
	const mA = b.inputs?.model;
	const mB = a.inputs?.model;
	const baseNodes = new Set((mA?.nodes ?? []).map((n) => n.id));
	// A unit the application adds is the applicant's, as classifyScenario counts it.
	const owned = new Set([...a.scenario.ownedNodeIds, ...(mB?.nodes ?? []).filter((n) => !baseNodes.has(n.id)).map((n) => n.id)]);
	const inA = new Map((mA?.demandObjects ?? []).map((o) => [o.id, o]));
	const inB = new Map((mB?.demandObjects ?? []).map((o) => [o.id, o]));
	const unitName = (m: ProjectModel | undefined, id: string) => m?.nodes.find((n) => n.id === id)?.name ?? id;
	const results = (run: EvidenceRunInput) => new Map(run.summary.farms.flatMap((f) => (f.demandObjects ?? []).map((o) => [o.id, o] as const)));
	const rA = results(b);
	const rB = results(a);
	const mine = (id: string) => owned.has(inB.get(id)?.nodeId ?? '') || owned.has(inA.get(id)?.nodeId ?? '');
	const ids = [...inB.keys(), ...[...inA.keys()].filter((id) => !inB.has(id))].filter(mine);

	const objects = ids.map((id): EvidenceDemandObject => {
		const oa = inA.get(id) ?? null;
		const ob = inB.get(id) ?? null;
		const o = (ob ?? oa)!;
		const demandA = oa && rA.has(id) ? finite(rA.get(id)!.avgDemandM3Day) : null;
		const demandB = ob && rB.has(id) ? finite(rB.get(id)!.avgDemandM3Day) : null;
		return {
			id,
			name: o.name,
			nodeId: o.nodeId,
			unit: unitName(ob ? mB : mA, o.nodeId),
			category: o.category,
			change: !oa ? 'added' : !ob ? 'removed' : canonicalJson(oa) === canonicalJson(ob) ? 'unchanged' : 'changed',
			enabled: o.enabled,
			sizing: o.sizing,
			monthlyM3Day: o.sizing === 'monthly' && Array.isArray(o.monthlyM3Day) ? [...o.monthlyM3Day] : null,
			// Its entry unit (engine ≥ 1.72.0), only when not m³/day, so a pack without one reads as it did.
			...(o.sizing === 'monthly' && o.monthlyUnit ? { monthlyUnit: o.monthlyUnit } : {}),
			count: o.sizing === 'perUnit' ? o.count : null,
			litresPerUnitDay: o.sizing === 'perUnit' ? o.litresPerUnitDay : null,
			lossPct: o.sizing === 'perUnit' ? o.lossPct : 0,
			priority: o.priority,
			destination: o.destination,
			source: o.source ?? null,
			note: typeof o.note === 'string' ? o.note : '',
			demandA,
			demandB,
			suppliedB: ob && rB.has(id) ? finite(rB.get(id)!.fractionSupplied) : null
		};
	});
	const modelled = objects.filter((o) => o.demandB !== null).map((o) => ({ source: o.source, avgDemandM3Day: o.demandB! }));
	return {
		notAssessed: objects.length ? null : DEMAND_OBJECTS_NONE,
		objects,
		bySource: demandSourceShares(modelled),
		demandM3Day: modelled.reduce((s, o) => s + o.avgDemandM3Day, 0)
	};
}

/** The "read these first" caution: most of the applicant's objects' demand isn't from meter records; null when it is, or they have none. */
function demandSourceFlag(d: EvidenceDemandObjects | null): string | null {
	if (!d || !(d.demandM3Day > 0)) return null;
	const share = (src: DemandSourceShare['source']) => d.bySource.find((s) => s.source === src)?.share ?? 0;
	const metered = share('meter');
	if (metered >= 0.5) return null;
	const unrecorded = share(null);
	return `Most of the applicant’s demand objects’ demand isn’t from meter records: ${pct0(metered)} is${unrecorded > 0 ? `, and ${pct0(unrecorded)} has no source recorded` : ''} (§ 6).`;
}


// ---------------------------------------------------------------------------
// Flags and questions
// ---------------------------------------------------------------------------

/** Page 1's flag when the responsible authority hasn't endorsed the baseline (evidence-13). */
export const NOT_ENDORSED = 'Baseline not endorsed by the responsible authority.';

function evidenceFlags(
	input: EvidenceInput,
	ctx: {
		river: EvidenceSite[];
		baseSum: EvidenceReport['uncertainty']['baseline'];
		coverageWarning: boolean;
		assumptionsChanged: boolean;
		rule: DeclaredUncertaintyRule | null;
		cited: EvidenceEnsembleInput | null;
		allocations: EvidenceAllocations;
		served: EvidenceServedWhileFailing;
		demandObjects: EvidenceDemandObjects | null;
	}
): EvidenceFlag[] {
	const b = input.baseline;
	const a = input.application;
	const out: EvidenceFlag[] = [];
	const add = (id: string, level: EvidenceFlag['level'], text: string, effect: string | null = null) => out.push({ id, level, text, effect });

	if (ctx.assumptionsChanged) add('assumptions', 'red', 'Baseline assumptions changed: this report is a preview and can’t be issued.', 'The change column mixes the application with a changed baseline.');
	if (ctx.baseSum && !ctx.baseSum.referenceAccepted) add('reference', 'red', 'The nominated run fails its own uncertainty rule: it is outside the set of parameter sets the rule keeps.', 'The run’s own figures are not among the plausible ones.');
	// G16: the EWR can't be off.
	const settings = b.inputs?.settings as { ewrRules?: { ewr?: number[][] }[]; ewrPragmaticM3PerDay?: number[]; ewrDailySource?: unknown } | undefined;
	const zeroTable = (settings?.ewrRules ?? []).some((t) => Array.isArray(t?.ewr) && t.ewr.every((row) => Array.isArray(row) && row.every((v) => v === 0)));
	// The daily outlet EWR (engine ≥ 1.77.0): the pragmatic EWR, or the DRM table the run read it from.
	const daily = resolveEwrDailySource(settings?.ewrDailySource, []);
	const pragmatic = settings?.ewrPragmaticM3PerDay;
	const zeroDaily = daily
		? (daily.method === 'tab' ? daily.tabM3s! : chosenReserveGrid(daily)!.flat()).every((v) => v === 0)
		: Array.isArray(pragmatic) && pragmatic.length > 0 && pragmatic.every((v) => v === 0);
	// A run whose daily EWR scale factor came out 0 (no natural flow, or no area) asked for 0 every day too (§2.9f).
	const zeroScale = b.summary.catchment?.outletEwr?.scale === 0;
	if (zeroTable || zeroDaily || zeroScale)
		add('ewrZero', 'red', 'An EWR is set to 0: a site with a zero requirement always passes.', 'Compliance at that site is overstated.');
	if (!ctx.river.length) add('noReserve', 'caution', 'No Reserve rule table at any EWR site: Reserve compliance is not assessed; only the pragmatic EWR is.', 'The Reserve’s monthly assurance rules are not applied.');
	if (ctx.coverageWarning) {
		const c = ctx.baseSum?.coverage.find((x) => x.warning);
		add(
			'coverage',
			'caution',
			`The bands are too narrow to trust: ${c?.fraction === null || c?.fraction === undefined ? '–' : pct0(c.fraction)} of ${c?.heldOutDays ?? '–'} held-out days fall inside them.`,
			'Read every band as a lower bound on the uncertainty.'
		);
	}
	if (ctx.baseSum?.gated) add('gated', 'caution', `Only ${ctx.baseSum.accepted} parameter sets passed the rule, fewer than the ${ctx.cited?.options.minMembers ?? 30} a band needs: no bands.`, 'Changes are the run’s own difference only.');
	if (!ctx.rule) add('noRule', 'caution', 'No uncertainty rule is declared: no ensemble is cited and no change carries a band.', 'The change column shows the run’s own difference only.');
	for (const run of a ? [b, a] : [b]) {
		const who = run === b ? 'baseline' : 'application';
		const f = run.summary.forecastRain;
		if (f && f.days > 0) add(`forecast-${who}`, 'caution', `The ${who} uses forecast rain on ${f.days} day${f.days === 1 ? '' : 's'} (${f.from} to ${f.to}), ${f.inReport} inside the reporting window.`, 'Those days are modelled, not recorded.');
	}
	const wr = b.summary.wr2012;
	if (wr && wr.flag.level !== 'ok') {
		const dev = wr.flag.deviationPct;
		add(
			'wr2012',
			'caution',
			`WR2012 check: ${wr.flag.level}${dev === null ? '' : `, natural MAR ${signed(fixed(dev, 0))} % against the scaled WR2012 reference`}.`,
			dev === null ? null : dev < 0 ? 'Natural flow reads low: requirements read off the run’s natural flow are low too.' : 'Natural flow reads high: requirements read off it are high too.'
		);
	}
	for (const s of ctx.river) {
		// G16: below the table's driest point the requirement is scaled with the flow (model.md §2.9c), a provisional rule (2026-10-01) not yet confirmed by the hydrologist.
		const below = Math.max(s.belowTableA, s.belowTableB ?? 0);
		if (below) {
			const counts = s.belowTableB === null || s.belowTableB === s.belowTableA ? `${s.belowTableA} of ${s.monthsA} months` : `${s.belowTableA} of ${s.monthsA} months in the baseline and ${s.belowTableB} in the application`;
			add(
				`belowTable-${s.key}`,
				'caution',
				`At ${s.name} the natural flow is drier than the rule table’s driest point in ${counts}: the requirement there is scaled with the flow, a provisional rule not yet confirmed by the catchment’s hydrologist.${
					s.belowTableExpectedPct === null ? '' : ` With the percentile from the run, about ${fixed(s.belowTableExpectedPct, 0)} % of months fall there by construction.`
				}`,
				'The requirement shrinks with the flow in those months, below the table’s driest requirement, so they are easier to meet than if it were held at that level.'
			);
		}
		if (s.naturalMar && Math.abs(s.naturalMar.differencePct) > 10)
			add(`nmar-${s.key}`, 'caution', `At ${s.name} the run’s natural MAR differs from the determination’s by ${signed(fixed(s.naturalMar.differencePct, 0))} %.`, 'The requirement read off the run’s natural flow shifts with it.');
	}
	const failed = b.summary.plausibility?.naturalised?.failedYears ?? [];
	const judged = b.summary.plausibility?.naturalised?.judgedYears ?? 0;
	if (failed.length) add('plausibility', 'caution', `Plausibility check 1 fails in ${failed.length} of ${judged} water years (natural flow below observed plus abstraction).`, 'Natural flow is too low in those years.');
	if (!b.summary.calibration || !b.summary.calibration.days) add('noCalibration', 'caution', 'Not assessed: the baseline has no observed flow in its calibration window, so its fit is untested.');
	const fit = headlineFitRecord(b.inputs);
	if (!fit) add('noFit', 'caution', 'Validation not assessed: the runoff parameters don’t come from a stored automatic fit.', 'The scores are in-sample only.');
	// A calibration zone above the site with no stored fit (evidence-22, issue #555).
	for (const z of calibrationZoneFlags(calibrationZonesSection(b))) add(z.key, 'caution', z.text, z.why);
	const infill = b.summary.chirpsCorrection?.pooled.days;
	if (b.summary.chirpsCorrection && infill) add('chirps', 'count', `CHIRPS satellite rain fills gaps in the catchment rain (bias-corrected; factors fitted on ${infill} shared days).`);
	const dq = b.summary.dataQuality?.seriesChecks?.length ?? 0;
	if (dq) add('dataQuality', 'count', `${dq} data-quality check${dq === 1 ? '' : 's'} fired on the baseline’s inputs (§ 3).`);
	const over = allocationsOverFlag(ctx.allocations, !!a);
	if (over) add('allocationsOver', 'caution', over, 'Modelled, not metered: arithmetic against the registered volume, not a finding on whether a use is lawful.');
	const served = servedFlag(ctx.served, !!a);
	if (served) add('servedWhileFailing', 'count', served, 'On those days the river’s shortfall was not shared with those users.');
	const unmetered = demandSourceFlag(ctx.demandObjects);
	if (unmetered) add('demandSource', 'caution', unmetered, 'That demand is sized from an estimate, not measured use: the supply and the change it makes rest on the sizing.');
	const wa = b.summary.warnings.length;
	const wb = a?.summary.warnings.length ?? 0;
	add('warnings', 'count', a ? `${wa} warning${wa === 1 ? '' : 's'} on the baseline and ${wb} on the application, verbatim in Appendix A.5.` : `${wa} run warning${wa === 1 ? '' : 's'}, verbatim in Appendix A.5.`);
	// evidence-13: the authority decides what evidence it accepts (NWA s41(2)); say when it hasn't endorsed the baseline.
	if (!input.baselineEndorsement) add('notEndorsed', 'caution', NOT_ENDORSED, 'The responsible authority has not said it accepts this baseline as the basis for assessing applications.');
	const order = { red: 0, caution: 1, count: 2 } as const;
	return out.map((f, i) => ({ f, i })).sort((x, y) => order[x.f.level] - order[y.f.level] || x.i - y.i).map((x) => x.f);
}

function questions(checks: readonly EvidenceCheck[], rows: readonly EvidenceRow[], river: readonly EvidenceSite[], input: EvidenceInput, demand: EvidenceDemandObjects | null): string[] {
	const out: string[] = [];
	for (const c of checks) if (!c.passed && c.fix) out.push(`${c.label}: ${c.fix}`);
	for (const r of rows) if (r.notAssessed) out.push(`${r.label}${r.subject ? ` at ${r.subject}` : ''}: ${r.notAssessed}`);
	const noRec = river.filter((s) => s.category === null).map((s) => s.name);
	if (noRec.length)
		out.push(`The recommended ecological category (REC) is not given at ${noRec.join(', ')}: expect the assessor to ask which Reserve determination applies (ER-D2); enter it on the rule table (Model settings → Reserve rule tables).`);
	if (!headlineFitRecord(input.baseline.inputs))
		out.push('Validation is not assessed: an automatic calibration, applied, gives split-sample and dry → wet scores.');
	if (input.baseline.summary.wr2012 && input.baseline.summary.wr2012.flag.level !== 'ok') out.push('The WR2012 check is flagged: write the explanation the assessor will ask for.');
	const wula = input.application ? evidenceWula(input.application.scenario, input.application.scenario.classified) : null;
	if (wula) {
		if (wula.number === null) out.push('The WULA application number is not given (page 1): expect the assessor to ask which application this models; add it to the scenario’s WULA reference.');
		const untied = wula.untiedProposals.length;
		if (untied)
			out.push(
				`${untied} ${untied === 1 ? 'proposal models' : 'proposals model'} none of the works the WULA applies for (A.2): expect the assessor to ask what ${untied === 1 ? 'it models' : 'each models'}; name its works on the scenario, then run the application again.`
			);
		if (wula.unmodelled.length)
			out.push(
				`No change models ${wula.unmodelled.length === 1 ? 'works' : 'the works'} ${wula.unmodelled.map((r) => `“${r}”`).join(', ')} (A.2): expect the assessor to ask why the model leaves out works the WULA applies for.`
			);
	}
	const unsourced = (demand?.objects ?? []).filter((o) => o.change !== 'removed' && o.source === null).length;
	if (unsourced)
		out.push(
			`${unsourced} of the applicant’s demand objects ${unsourced === 1 ? 'has' : 'have'} no source recorded (§ 6): expect the assessor to ask where ${unsourced === 1 ? 'its number comes' : 'their numbers come'} from; set each one’s source and its note on its unit, then run the application again.`
		);
	return out;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** The WULA reference as page 1 and A.2 print it (evidence-26): null for a team scenario that records none. */
function evidenceWula(s: EvidenceScenarioInput, classes: readonly OpClass[]): EvidenceWula | null {
	const w = s.wula ?? NO_WULA;
	if (!wulaApplies((s.origin ?? 'team') === 'applicant', w)) return null;
	return { number: w.number, refs: w.works.map((x) => x.ref), ...wulaTie(s.ops, classes, w.works) };
}

function seriesRows(run: 'baseline' | 'application', r: EvidenceRunInput): EvidenceReport['appendix']['series'] {
	return Object.entries(r.inputs?.series ?? {})
		.filter(([, v]) => !!v)
		.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
		.map(([kind, v]) => ({ run, kind, startDate: v!.startDate, days: v!.length, sha256: v!.valuesSha256 ?? null }));
}

const dedupe = (list: Erratum[]): Erratum[] => [...new Map(list.map((e) => [e.id, e])).values()].sort((x, y) => Number(x.id.slice(3)) - Number(y.id.slice(3)));
const finite = (v: number | null | undefined) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const day = (iso: string) => iso.slice(0, 10);
const short = (id: string) => id.slice(0, 8);
const modelName = (m: string) => (m === 'gr4j' ? 'GR4J' : m === 'legacy' ? 'legacy (the original workbook’s recession)' : m);
const fixed = (v: number, d: number) => v.toFixed(d);
const signed = (s: string) => (s.startsWith('-') ? `−${s.slice(1)}` : `+${s}`);
const pct0 = (f: number) => `${Math.round(f * 100)} %`;

/** A calendar month's name (for the page-1 "where the river loses most" line). */
export const evidenceMonthName = monthName;
