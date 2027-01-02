// Create a project from a portable project document (a `ProjectFile`): what
// `GET /projects/:id/export.json` writes and scripts/wbt-import produces. One
// code path for `POST /projects/import` (projects/routes.ts) and the
// `pnpm import:project` / `pnpm seed:examples` scripts, so both validate the
// same way and both go through RLS as the importing user (docs/api.md
// § Projects, "Import a project file").
//
// Reached from lambda.ts through the routes: never import dotenv (or a module
// that does) here, so esbuild keeps it out of the deployment bundle.
import { isFlowSiteKind, isUnitRainKind, siteProblem } from '../series/site.js';
import { stationProblem } from '../series/station.js';
import { CALIBRATION_FLOW_KINDS, resolveFitRecord, type ProjectModel } from '@water-management/engine';
import type { Db } from '../db/tx.js';
import { withUser } from '../db/tx.js';
import { REASON_MAX, recordModelRevision } from '../history/record.js';
import { ApiError } from '../http/errors.js';
import { projectName } from '../http/visibleName.js';
import { saveModel } from '../model/store.js';
import { modelProblems } from '../model/validate.js';
import { runLiveModel } from '../runs/execute.js';
import { requireTeamRole } from '../teams/access.js';
import { ProjectFile } from './document.js';
import { readRainSource } from './importRainSource.js';
import { insertImportReport, withServerNotes, type ImportReport, type ImportReportNote } from './importReport.js';
import { normaliseBaselineEwrRules } from './ewrRules.js';
import { remapSettingSeriesIds } from './flowMissingSettings.js';
import { locatedSettings } from './calibrationSite.js';
import { importedAutoFitError, mergeSettings, normaliseBaselineAllocationMode, remapSettingNodeIds, resolveZoneFitRecord, SETTINGS_TOO_LARGE, settingsFit } from './settings.js';

/**
 * Body cap for POST /projects/import: 5 MB, the same as the JSON export cap
 * (MAX_JSON_EXPORT_BYTES), so every file GET /projects/:id/export.json writes
 * imports back. Its own constant because it can't follow a cap up (the
 * streamed CSVs' is 50 MB):
 * a Lambda request payload stops at 6 MB (the event JSON, where the body is
 * one escaped string, plus headers), and a request can't be streamed. A
 * catchment with a multi-decade daily record is well under 1 MB (docs/api.md
 * § Projects), so there is ample headroom. If projects ever outgrow it, the fix is a gzip request body
 * with a decompressed cap (the compressed body arrives base64-encoded, +33 %).
 * import.test.ts fails if the export cap is raised past this one.
 */
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;

/** Label of the run an import starts with (`run=1` / `--run`). */
export const IMPORT_RUN_LABEL = 'Initial run (import)';

/**
 * Validate a project document: the zod shape (a ZodError → 400 with its
 * issues), then the structural rules zod can't express. Unknown top-level keys
 * (an export's `format`, `version`, `exportedAt`, `engineVersion`) are ignored.
 * A rain-source period stored before a rule a save now holds it to is left
 * out, as a run leaves it out, and named in `serverNotes`, which
 * insertProjectFile keeps in the import report (importRainSource.ts).
 */
export function parseProjectFile(raw: unknown): ParsedProjectFile {
	const rain = readRainSource(raw);
	const data = ProjectFile.parse(rain.raw);
	rain.restore(data.settings as Record<string, unknown>);
	const problems = projectFileProblems(data);
	// The schema measured the settings without the fit records' lists.
	if (!settingsFit(data.settings)) problems.push(SETTINGS_TOO_LARGE);
	// An automated fit must match the file's own calibration rules, as a save must match the saved ones (issue #153).
	const autoError = importedAutoFitError(data.settings as Record<string, unknown>);
	if (autoError) problems.push(`settings.fitRecord: ${autoError}`);
	if (problems.length) throw new ApiError(400, 'invalid project file', problems.map((message) => ({ message })));
	return { ...data, serverNotes: rain.notes };
}

/** A validated document, with what the import itself has to say about it (for the import report; empty = nothing). */
export type ParsedProjectFile = ProjectFile & { serverNotes: ImportReportNote[] };

/** Human-readable problems with a parsed document; empty = valid. */
export function projectFileProblems(data: ProjectFile): string[] {
	const problems = modelProblems(data.model as ProjectModel);
	// The database keeps one series per kind and name (UNIQUE (project_id, kind, name)).
	const seen = new Set<string>();
	const ids = new Set<string>();
	for (const s of data.series) {
		const key = `${s.kind}/${s.name}`;
		if (seen.has(key)) problems.push(`duplicate series ${s.kind}${s.name ? ` "${s.name}"` : ''}`);
		seen.add(key);
		// A series' site (series/site.ts): a flow record's gauge above the outlet (084_gauge_records), or a land
		// unit's own rain (209), a node of the file's own model.
		if (s.siteNodeId !== undefined) {
			const site = data.model.nodes.find((n) => n.id === s.siteNodeId);
			const what = `series ${s.kind}${s.name ? ` "${s.name}"` : ''}`;
			if (!isFlowSiteKind(s.kind) && !isUnitRainKind(s.kind)) problems.push(`${what}: only a flow record or a land unit’s rain has a site`);
			else if (!site) problems.push(`${what}: its site is not a hydrological unit of the model`);
			else if (isFlowSiteKind(s.kind)) {
				if (site.kind !== 'gauge' || site.downstreamNodeId === null) problems.push(`${what}: its site "${site.name}" is not a gauge above the outlet`);
			} else {
				// Any area, as a restore puts a unit's rain back (the run leaves out a unit with none, and says so): the
				// download of a unit whose area was later typed to 0 still holds its rain, and imports back.
				const problem = siteProblem(s.kind, site, { anyArea: true });
				if (problem) problems.push(`${what}: its site "${site.name}": ${problem}`);
			}
		}
		// A rainfall station's details (239_rain_stations.sql, issue #553): only a catchment rain series with no site.
		if (s.station) {
			const problem = stationProblem(s.kind, s.siteNodeId ?? null);
			if (problem) problems.push(`series ${s.kind}${s.name ? ` "${s.name}"` : ''}: station: ${problem}`);
		}
		// Its id in the file, which the settings name it by (a station's, issue #553; any series', issue #611): each once.
		if (s.id !== undefined) {
			if (ids.has(s.id)) problems.push(`series ${s.kind}${s.name ? ` "${s.name}"` : ''}: its id is another series’ too`);
			ids.add(s.id);
		}
	}
	return problems;
}

export interface InsertOptions {
	/** Use this name instead of the document's. */
	name?: string;
	/** Put the project in this team (member or admin of it); null/omitted = personal. */
	teamId?: string | null;
	/** The import report sent beside the document, kept with the project; the document's `serverNotes` are added to it. */
	report?: ImportReport;
}

/**
 * Insert a validated document as a new project inside the caller's `withUser`
 * transaction, so any failure rolls the whole import back. Returns its id.
 * Every id is fresh (the document's ids are only references between its own
 * rows), so one file can be imported any number of times.
 */
export async function insertProjectFile(db: Db, data: ParsedProjectFile, opts: InsertOptions = {}): Promise<string> {
	// Same rule and messages as POST /projects: 404 unless you're in the team,
	// 403 for a team viewer. RLS (project_insert) enforces it as well.
	if (opts.teamId) await requireTeamRole(db, opts.teamId, 'member', 'team not found');
	const { model: fresh, ids } = freshIds(data.model as ProjectModel);
	const id = crypto.randomUUID();
	// A series' fresh id (a station's, issue #553; any series the settings name, issue #611): the settings follow it from the file's.
	const seriesIds = new Map(data.series.flatMap((s) => (s.id !== undefined ? [[s.id, crypto.randomUUID()] as const] : [])));
	// A file from before calibration locations (engine 1.110.0, issue #659) is stored in their shape, its outlet ticked when it has an outlet record.
	const outletRecord = data.series.some((s) => (CALIBRATION_FLOW_KINDS as readonly string[]).includes(s.kind) && !s.siteNodeId);
	const settings = importedSettings(data.settings, ids, seriesIds, fresh.nodes, outletRecord);
	// Licence data never drives the baseline (issue #507): a file that caps or fully allocates it imports comparing only, and the import's revision says so.
	const allocNote = normaliseBaselineAllocationMode(settings);
	// Nor is the EWR applied in it (issue #523 B4): a file's rules that keep the EWR import switched off, and the revision says which.
	const { model, note: ewrNote } = normaliseBaselineEwrRules(fresh, settings);
	const note = [allocNote, ewrNote].filter((x): x is string => !!x).join(' ').slice(0, REASON_MAX) || null;
	// Id generated here, not via RETURNING: RLS checks RETURNING rows against
	// the SELECT policy before the AFTER trigger has made the importer owner.
	await db.query(
		`INSERT INTO project (id, name, description, settings, created_by, team_id, time_zone)
		 VALUES ($1, $2, $3, $4, app_current_user_id(), $5, $6)`,
		[id, opts.name !== undefined ? projectName.parse(opts.name) : data.name, data.description, JSON.stringify(settings), opts.teamId ?? null, data.timeZone]
	);
	await saveModel(db, id, model);
	for (const s of data.series) {
		await db.query(
			`INSERT INTO time_series (id, project_id, kind, name, unit, start_date, "values", product, product_version, day_boundary, site_node_id,
				source, source_unit, source_unit_factor, hand_days, station_map_mm, station_map_source, station_lat, station_lon)
			 VALUES (COALESCE($20::uuid, gen_random_uuid()), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
				(SELECT range_agg(daterange(d0::date, d1::date, '[]')) FROM unnest($14::text[], $15::text[]) AS t(d0, d1)), $16, $17, $18, $19)`,
			[
				id,
				s.kind,
				s.name,
				s.unit,
				s.startDate,
				s.values,
				s.product ?? null,
				s.productVersion ?? null,
				s.dayBoundary ?? null,
				// The site follows its gauge or unit to the fresh id (projectFileProblems checked it is one of the file's).
				s.siteNodeId ? (ids.get(s.siteNodeId) ?? null) : null,
				// Where the values came from and the unit they were first given in (107): only what the file records.
				// A file without them stores none, so a project round-trips exactly (export writes back only what is
				// recorded). The file's own `unit` is not the upload's: a document holds values already converted.
				s.source ?? null,
				s.sourceUnit ?? null,
				s.sourceUnitFactor ?? null,
				// The days edited by hand (212): marked in the import as in the file, so an edited record stays marked.
				(s.handDays ?? []).map((r) => r[0]),
				(s.handDays ?? []).map((r) => r[1]),
				// A rainfall station's details (239): as the file records them.
				s.station?.mapMm ?? null,
				s.station?.mapSource ?? null,
				s.station?.lat ?? null,
				s.station?.lon ?? null,
				s.id !== undefined ? seriesIds.get(s.id)! : null
			]
		);
	}
	// The project's history starts with the imported state (030_history.sql).
	await recordModelRevision(db, id, { source: 'import', before: null, ...(note ? { reason: note } : {}) });
	// What the import left out is said even when no report was sent.
	const report = withServerNotes(opts.report, data.serverNotes);
	if (report) await insertImportReport(db, id, report);
	return id;
}

/**
 * The stored settings for an import: the document's own (a workbook import's
 * partial settings stay partial, so later engine defaults still apply), with
 * node references following the fresh ids, in the calibration locations'
 * shape (calibrationSite.ts locatedSettings, as 289 moved the stored rows),
 * and each fit record's hand-edit list recomputed, as PATCH does, so a file
 * can't hide or invent an edit.
 */
function importedSettings(
	settings: ProjectFile['settings'],
	ids: ReadonlyMap<string, string>,
	seriesIds: ReadonlyMap<string, string>,
	nodes: ProjectModel['nodes'],
	outletRecord: boolean
) {
	const out = locatedSettings(remapSettingNodeIds(settings, ids), nodes, outletRecord);
	// The series the settings name follow them to the fresh ids (the rainfall stations, issue #553; the records with unreliable or
	// missing periods and the kept data checks, issue #611); one the file doesn't carry stays, and the run matches nothing (a station warns).
	Object.assign(out, remapSettingSeriesIds(out, seriesIds));
	if (out.fitRecord !== undefined) out.fitRecord = resolveFitRecord(mergeSettings(out) as unknown as Parameters<typeof resolveFitRecord>[0]);
	// Each calibration location's fit record against its own parameters (issue #555).
	if (Array.isArray(out.calibrationZones)) {
		const gr4j = mergeSettings(out).gr4j;
		out.calibrationZones = out.calibrationZones.map((z: unknown) => resolveZoneFitRecord(gr4j, z));
	}
	return out;
}

export interface RunOutcome {
	runId?: string;
	/** Why the requested run failed; the import itself stands. */
	runError?: string;
}

/**
 * The run an import may ask for, in its own transaction after the import has
 * committed: a model that can't run yet (no A-pan evaporation, no rainfall) is
 * still worth importing, so a failure is reported, never thrown.
 */
export async function runImported(userId: string, projectId: string): Promise<RunOutcome> {
	try {
		// As POST …/runs: no connection is held while the engine runs.
		const id = await runLiveModel(userId, projectId, IMPORT_RUN_LABEL, 'manual', async (_db, run) => run.id);
		return { runId: id };
	} catch (err) {
		if (err instanceof ApiError) return { runError: `model run failed: ${err.message}` };
		// A database error carries a SQLSTATE; its text names schema details.
		if ((err as { code?: unknown }).code) {
			console.error('import run failed', err);
			return { runError: 'model run failed: the results could not be saved' };
		}
		return { runError: `model run failed: ${(err as Error).message}` };
	}
}

export interface ImportOptions extends InsertOptions {
	/** Also run the model once after importing. */
	run?: boolean;
}

/**
 * Import an already validated document (parseProjectFile) as `userId` in one
 * transaction, then run it if asked. The scripts' entry point; the route does
 * the same in steps so it can answer with the project as its transaction sees it.
 */
export async function importProjectFile(userId: string, data: ParsedProjectFile, opts: ImportOptions = {}): Promise<{ projectId: string } & RunOutcome> {
	const projectId = await withUser(userId, (db) => insertProjectFile(db, data, opts));
	return { projectId, ...(opts.run ? await runImported(userId, projectId) : {}) };
}

/** Plain code-unit order, as the engine compares ids (packages/engine/src/order.ts cmpStr). */
const idOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Fresh ids for every model row, keeping internal references intact; `ids`
 * maps old → new.
 *
 * The new ids are random but keep the old ids' order. The engine sums and
 * breaks ties in id order (docs/model.md §6, "The ordering rule"), so ids
 * that sorted differently would change the floating-point order of those
 * sums, and on a real catchment that noise grows into different results at
 * dam triggers and empties. With the order kept, importing the same document
 * twice, or copying a project, runs exactly as the original.
 */
export function freshIds(m: ProjectModel): { model: ProjectModel; ids: ReadonlyMap<string, string> } {
	const old = new Set<string>();
	for (const n of m.nodes) old.add(n.id), n.downstreamNodeId && old.add(n.downstreamNodeId), n.cropRemoteNodeId && old.add(n.cropRemoteNodeId);
	for (const c of m.crops) old.add(c.id);
	for (const a of m.cropAreas) old.add(a.nodeId), old.add(a.cropId);
	for (const t of m.transfers) {
		old.add(t.id), old.add(t.fromNodeId), t.toNodeId && old.add(t.toNodeId), t.lossReturnNodeId && old.add(t.lossReturnNodeId);
		// A split's destinations (engine ≥ 1.114.0).
		for (const d of t.destinations ?? []) if (d.nodeId) old.add(d.nodeId);
	}
	for (const p of m.landCover ?? []) old.add(p.id), old.add(p.nodeId);
	for (const b of m.boreholes ?? []) old.add(b.id), old.add(b.nodeId);
	for (const o of m.demandObjects ?? []) old.add(o.id), old.add(o.nodeId);
	// The irrigation systems (engine ≥ 1.72.0) get fresh ids too: a copy's rows can't share the original's.
	for (const x of m.irrigationSystems ?? []) old.add(x.id);
	const sortedOld = [...old].sort(idOrder);
	const fresh = new Set<string>();
	while (fresh.size < sortedOld.length) fresh.add(crypto.randomUUID());
	const sortedFresh = [...fresh].sort(idOrder);
	const map = new Map(sortedOld.map((o, i) => [o, sortedFresh[i]!] as const));
	const id = (o: string) => map.get(o)!;
	// A system reference: a row's (now fresh) id, else a SABI preset's key, which stays (the store resolves it).
	const sys = (ref: string | null | undefined) => (ref == null ? ref : (map.get(ref) ?? ref));
	return {
		model: {
			// The unit whose dam a crop supply table pipes from (engine ≥ 1.73.0) moves with the nodes too; absent stays absent.
			nodes: m.nodes.map((n) => ({ ...n, id: id(n.id), downstreamNodeId: n.downstreamNodeId && id(n.downstreamNodeId), ...(n.cropRemoteNodeId ? { cropRemoteNodeId: id(n.cropRemoteNodeId) } : {}) })),
			crops: m.crops.map((c) => ({ ...c, id: id(c.id), ...(c.irrigationSystemId != null ? { irrigationSystemId: sys(c.irrigationSystemId) } : {}) })),
			cropAreas: m.cropAreas.map((a) => ({ ...a, nodeId: id(a.nodeId), cropId: id(a.cropId), ...(a.irrigationSystemId != null ? { irrigationSystemId: sys(a.irrigationSystemId) } : {}) })),
			// The unit an off-take's seepage rejoins below (engine ≥ 1.42.0) moves with the nodes; absent stays absent.
			// A split's destinations (engine ≥ 1.114.0) move with the nodes too.
			transfers: m.transfers.map((t) => ({
				...t,
				id: id(t.id),
				fromNodeId: id(t.fromNodeId),
				toNodeId: t.toNodeId === null ? null : id(t.toNodeId),
				...(t.lossReturnNodeId ? { lossReturnNodeId: id(t.lossReturnNodeId) } : {}),
				...(Array.isArray(t.destinations) ? { destinations: t.destinations.map((d) => ({ ...d, nodeId: d.nodeId === null ? null : id(d.nodeId) })) } : {})
			})),
			landCover: (m.landCover ?? []).map((p) => ({ ...p, id: id(p.id), nodeId: id(p.nodeId) })),
			...(m.boreholes?.length ? { boreholes: m.boreholes.map((b) => ({ ...b, id: id(b.id), nodeId: id(b.nodeId) })) } : {}),
			...(m.demandObjects?.length ? { demandObjects: m.demandObjects.map((o) => ({ ...o, id: id(o.id), nodeId: id(o.nodeId) })) } : {}),
			...(m.irrigationSystems ? { irrigationSystems: m.irrigationSystems.map((x) => ({ ...x, id: id(x.id) })) } : {})
		},
		ids: map
	};
}
