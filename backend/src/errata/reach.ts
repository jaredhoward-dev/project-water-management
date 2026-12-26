// What each known engine bug reaches, and how much of a project it reaches
// (issue #974; docs/engine-errata.md § What each erratum reaches,
// docs/legal/known-defect-procedure.md).
//
// An erratum's range says which engines had the bug; its conditions say when
// the bug changes a result. Most of the later errata change only a scenario,
// an application, a cumulative impact, an uncertainty band, an outlook or an
// evidence report, never a plain run. So the known-defect email counts, for
// each erratum, only the things of that kind made on an affected engine,
// where the stored data can tell, not every run on that engine (which a
// release adding fifteen errata printed fifteen times).
//
// What the data can tell is the kind of thing and the engine that made it:
// a scenario run (model_run.from_scenario), one classed against an
// applicant's units (inputs.scenario.ownedNodeIds), a cumulative impact
// (assessment.engine_version), an ensemble or a paired band
// (run_uncertainty.engine_version, and its baseline's), a seasonal outlook
// and its publications (seasonal_outlook / outlook_publication
// .engine_version), an evidence pack (evidence_pack.engine_version, or its
// runs'). It can't tell the finer conditions (a transfer rule's seepage
// point, a declared uncertainty rule's options), so the email still says
// "on an affected engine; it changes one only if …".
//
// The map lives here, not in the errata table's own columns: the engine's
// Erratum objects are printed into validation and sign-off statements, which
// are hashed, so a new field there would change every stored statement's
// hash. reach.test.ts holds ERRATUM_REACH, ENGINE_ERRATA and the docs' table
// together.
import { compareEngineVersions, type Erratum } from '@water-management/engine';
import type { Db } from '../db/tx.js';

/**
 * What an erratum can change, so what the email counts:
 * - `run`: any run, a plain run included (a `fit` erratum: runs whose parameters came from an affected fit);
 * - `ensemble`: a run's uncertainty ensemble (its band, not the run's own figures);
 * - `paired`: a paired uncertainty band whose baseline ensemble was stored on another engine than the pairs;
 * - `scenario`: a scenario run, or a cumulative impact (which runs scenarios together);
 * - `application`: a scenario classed against an applicant's units (an application), and its evidence packs;
 * - `cumulative`: a cumulative impact assessment;
 * - `outlook`: a seasonal outlook (with its review triggers), and what was published from one;
 * - `evidence`: an evidence report, so the evidence packs built from one.
 */
export type Reach = 'run' | 'ensemble' | 'paired' | 'scenario' | 'application' | 'cumulative' | 'outlook' | 'evidence';

export const REACHES: readonly Reach[] = ['run', 'ensemble', 'paired', 'scenario', 'application', 'cumulative', 'outlook', 'evidence'];

/** Reaches that change what a plain run (no scenario, no application) shows: its figures, or its uncertainty band. */
export const PLAIN_RUN_REACHES: ReadonlySet<Reach> = new Set(['run', 'ensemble']);

/** Each erratum's reach, as docs/engine-errata.md § What each erratum reaches lists it. A new erratum needs a row (reach.test.ts). */
export const ERRATUM_REACH: Readonly<Record<string, Reach>> = {
	'ER-1': 'run',
	'ER-2': 'run',
	'ER-3': 'run',
	'ER-4': 'run',
	'ER-5': 'run',
	'ER-6': 'run',
	'ER-7': 'run',
	'ER-8': 'run',
	'ER-9': 'run',
	'ER-10': 'run',
	'ER-11': 'run',
	'ER-12': 'run',
	'ER-13': 'run',
	'ER-14': 'run',
	'ER-15': 'run',
	'ER-16': 'run',
	'ER-17': 'run',
	'ER-18': 'run',
	'ER-19': 'run',
	'ER-20': 'run',
	'ER-21': 'run',
	'ER-22': 'run',
	'ER-23': 'outlook',
	'ER-24': 'run',
	'ER-25': 'run',
	'ER-26': 'run',
	'ER-27': 'run',
	'ER-28': 'run',
	'ER-29': 'run',
	'ER-30': 'ensemble',
	'ER-31': 'run',
	'ER-32': 'application',
	'ER-33': 'application',
	'ER-34': 'paired',
	'ER-35': 'evidence',
	'ER-36': 'cumulative',
	'ER-37': 'scenario',
	'ER-38': 'evidence',
	'ER-39': 'application',
	'ER-40': 'scenario',
	'ER-41': 'outlook',
	'ER-42': 'outlook',
	'ER-43': 'outlook',
	'ER-44': 'ensemble',
	'ER-45': 'run',
	'ER-46': 'evidence',
	'ER-47': 'run',
	'ER-48': 'run'
};

/** An erratum's reach; `run` (the widest) for one the map doesn't name, and always for a `fit` erratum. */
export function reachOf(e: Pick<Erratum, 'id' | 'keyedOn'>, map: Readonly<Record<string, Reach>> = ERRATUM_REACH): Reach {
	return e.keyedOn === 'fit' ? 'run' : (map[e.id] ?? 'run');
}

/** What a project holds, grouped by the engine that made each thing (read as the recipient, under RLS). */
export interface ReachInventory {
	runs: { v: string; scenario: boolean; application: boolean; submitted: boolean; fits: string[]; n: number }[];
	ensembles: { v: string; paired: boolean; mixed: boolean; n: number }[];
	assessments: { v: string; n: number }[];
	outlooks: { v: string; n: number }[];
	publications: { v: string; n: number }[];
	packs: { v: string; runV: string | null; application: boolean; issued: boolean; n: number }[];
}

/**
 * How much of one project an erratum reaches: `count` things of its reach made
 * on an affected engine (`runs` for `run`; ensembles; paired bands; scenario
 * runs plus cumulative impacts; application runs; cumulative impacts;
 * outlooks; evidence packs), and among them the issued work: evidence packs
 * still issued, applications submitted or decided, outlooks published to
 * farmers. `engineRuns` is every run on an affected engine, as the sweep
 * counted them and the app flags them.
 */
export interface ErratumReach {
	reach: Reach;
	count: number;
	/** For `scenario`: how many of `count` are cumulative impacts. For `application`: the application's evidence packs. */
	also: number;
	engineRuns: number;
	issuedPacks: number;
	submittedApplications: number;
	publishedOutlooks: number;
}

const SEMVER = /^\d+\.\d+\.\d+$/;

/** In the erratum's range: first affected ≤ v < fixed in. Anything not x.y.z is out. */
export function inRange(e: Pick<Erratum, 'firstAffected' | 'fixedIn'>, v: string | null | undefined): boolean {
	return !!v && SEMVER.test(v) && compareEngineVersions(e.firstAffected, v) <= 0 && (e.fixedIn === null || compareEngineVersions(v, e.fixedIn) < 0);
}

const sum = <T extends { n: number }>(rows: readonly T[], keep: (r: T) => boolean) => rows.reduce((t, r) => t + (keep(r) ? r.n : 0), 0);

/** Count what one erratum reaches in a project's inventory (pure). */
export function countReach(e: Erratum, inv: ReachInventory, reach: Reach = reachOf(e)): ErratumReach {
	const affected = (r: { v: string; fits: string[] }) => (e.keyedOn === 'fit' ? r.fits.some((v) => inRange(e, v)) : inRange(e, r.v));
	const runs = inv.runs.filter(affected);
	const engineRuns = sum(runs, () => true);
	const ensembles = inv.ensembles.filter((r) => inRange(e, r.v));
	const outlooks = sum(inv.outlooks, (r) => inRange(e, r.v));
	const assessments = sum(inv.assessments, (r) => inRange(e, r.v));
	const out: ErratumReach = { reach, count: 0, also: 0, engineRuns, issuedPacks: 0, submittedApplications: 0, publishedOutlooks: 0 };
	switch (reach) {
		case 'run':
			out.count = engineRuns;
			break;
		case 'ensemble':
			out.count = sum(ensembles, (r) => !r.paired);
			break;
		case 'paired':
			out.count = sum(ensembles, (r) => r.paired && r.mixed);
			break;
		case 'scenario':
			out.also = assessments;
			out.count = sum(runs, (r) => r.scenario) + assessments;
			out.submittedApplications = sum(runs, (r) => r.application && r.submitted);
			break;
		case 'application': {
			out.count = sum(runs, (r) => r.application);
			out.submittedApplications = sum(runs, (r) => r.application && r.submitted);
			const packs = inv.packs.filter((p) => p.application && (inRange(e, p.v) || inRange(e, p.runV)));
			out.also = sum(packs, () => true);
			out.issuedPacks = sum(packs, (p) => p.issued);
			break;
		}
		case 'cumulative':
			out.count = assessments;
			break;
		case 'outlook':
			out.count = outlooks;
			out.publishedOutlooks = sum(inv.publications, (r) => inRange(e, r.v));
			break;
		case 'evidence': {
			const packs = inv.packs.filter((p) => inRange(e, p.v));
			out.count = sum(packs, () => true);
			out.issuedPacks = sum(packs, (p) => p.issued);
			break;
		}
	}
	return out;
}

/**
 * Whether an erratum is worth an email for this project: something it
 * reaches is there. An `evidence` erratum always is while a run is on an
 * affected engine, since an evidence report printed without a pack isn't
 * recorded.
 */
export const reachesSomething = (r: ErratumReach): boolean => r.count > 0 || (r.reach === 'evidence' && r.engineRuns > 0);

/** A project's inventory, as `db`'s user may read it (RLS), grouped by engine: a handful of rows. */
export async function loadReachInventory(db: Db, projectId: string): Promise<ReachInventory> {
	const q = async <T>(sql: string): Promise<T[]> => (await db.query<T & Record<string, unknown>>(sql, [projectId])).rows;
	const runs = await q<ReachInventory['runs'][number]>(
		`SELECT r.engine_version AS v, r.from_scenario AS scenario,
			(r.from_scenario AND jsonb_typeof(r.inputs -> 'scenario' -> 'ownedNodeIds') = 'array'
				AND jsonb_array_length(r.inputs -> 'scenario' -> 'ownedNodeIds') > 0) AS application,
			coalesce(s.status IN ('submitted', 'decided'), false) AS submitted,
			run_fit_engine_versions(r.inputs, r.summary) AS fits,
			count(*)::integer AS n
		 FROM model_run r LEFT JOIN scenario s ON s.id = r.scenario_id
		 WHERE r.project_id = $1
		 GROUP BY 1, 2, 3, 4, 5`
	);
	const ensembles = await q<ReachInventory['ensembles'][number]>(
		`SELECT u.engine_version AS v, u.baseline_id IS NOT NULL AS paired,
			(u.baseline_id IS NOT NULL AND b.engine_version IS DISTINCT FROM u.engine_version) AS mixed, count(*)::integer AS n
		 FROM run_uncertainty u LEFT JOIN run_uncertainty b ON b.id = u.baseline_id
		 WHERE u.project_id = $1 AND u.status = 'complete'
		 GROUP BY 1, 2, 3`
	);
	const assessments = await q<ReachInventory['assessments'][number]>(
		`SELECT engine_version AS v, count(*)::integer AS n FROM assessment WHERE project_id = $1 AND status = 'complete' GROUP BY 1`
	);
	const outlooks = await q<ReachInventory['outlooks'][number]>(
		`SELECT engine_version AS v, count(*)::integer AS n FROM seasonal_outlook WHERE project_id = $1 AND status = 'complete' GROUP BY 1`
	);
	const publications = await q<ReachInventory['publications'][number]>(
		`SELECT engine_version AS v, count(*)::integer AS n FROM outlook_publication WHERE project_id = $1 GROUP BY 1`
	);
	const packs = await q<ReachInventory['packs'][number]>(
		`SELECT p.engine_version AS v, sr.engine_version AS "runV", p.scenario_id IS NOT NULL AS application, p.status = 'issued' AS issued, count(*)::integer AS n
		 FROM evidence_pack p LEFT JOIN model_run sr ON sr.id = p.scenario_run_id
		 WHERE p.project_id = $1
		 GROUP BY 1, 2, 3, 4`
	);
	return { runs, ensembles, assessments, outlooks, publications, packs };
}
