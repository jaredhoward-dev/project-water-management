import { Hono } from 'hono';
import { z } from 'zod';
import { NEW_PROJECT_CALIBRATION_REST, UNIT_RAIN_KINDS } from '@water-management/engine';
import type { AuthEnv } from '../auth/middleware.js';
import { withUser } from '../db/tx.js';
import { ApiError, mustChange } from '../http/errors.js';
import {
	beginSettingsChange,
	farmLinks,
	maskEmail,
	Reason,
	recordAudit,
	recordLinkChanges,
	recordModelRevision
} from '../history/record.js';
import { accountByEmail, countInvites, inviteByEmail } from '../invites/invites.js';
import { trySendMail } from '../mail/transport.js';
import { loadModel, saveModel } from '../model/store.js';
import { hasTeamRole, requireTeamRole } from '../teams/access.js';
import { requireRole, UUID, type Role } from './access.js';
import { requireOwnSecondFactor, requireProjectStepUp } from '../auth/stepUp.js';
import { normaliseBaselineEwrRules } from './ewrRules.js';
import { checkedSettingsPatch, mergeSettings, normaliseBaselineAllocationMode, remapSettingNodeIds, SettingsPatch } from './settings.js';
import { remapSettingSeriesIds, settingSeriesIds } from './flowMissingSettings.js';
import { localDate, TimeZone } from './timeZone.js';
import { resolveAutoRun } from '../runs/autoRun.js';
import { resolveOutcomes } from './outcomeSettings.js';
import { resolveEwrHeadline } from './ewrHeadlineSettings.js';
import { resolveReferenceGauge } from './referenceGaugeSettings.js';
import { resolveOutlook } from './outlookSettings.js';
import { resolveResponsibleAuthority } from './authoritySettings.js';
import { readJson } from '../http/body.js';
import { projectName } from '../http/visibleName.js';
import { bodyLimit } from 'hono/body-limit';
import { AUTO_RUNS_OFF, autoRunsStartedOff } from '../billing/liveStart.js';
import { copyAllocations } from './copyAllocations.js';
import { copyCatchmentMap, remapWr2012Lookup } from './copyMap.js';
import { freshIds, IMPORT_MAX_BYTES, insertProjectFile, parseProjectFile, runImported } from './import.js';
import { latestImportReport, parseImportReport } from './importReport.js';
import { loadMyOutcomes } from '../portfolio/portfolio.js';
import { rainCopy } from '../feeds/rainCopy.js';
import { recordedRainUntilSql } from '../series/lastDay.js';

type ProjectRow = {
	id: string;
	name: string;
	description: string;
	/** IANA zone (058_project_time_zone): dates the project's downloads. */
	time_zone: string;
	/** The WUA that publishes the figures (095_wua_name), or null. */
	wua_name: string | null;
	team_id: string | null;
	team_name: string | null;
	settings: unknown;
	role: Role;
	created_at: Date;
	updated_at: Date;
	/** Last day covered by any of the project's time series ('YYYY-MM-DD'), or null. */
	data_until: string | null;
	last_run_at: Date | null;
	/** When the current publication was published (022_publication), or null. */
	published_at: Date | null;
	/** When the project's pending re-run is due, or null (042_auto_rerun). */
	rerun_queued_for: Date | null;
	/** The caller acts for the responsible authority (163, app_acts_for_authority): a confirmed delegate holding editor or above (229). */
	acts_for_authority: boolean;
	/** The project's own two-step sign-in setting (204_mfa_opt_in). */
	require_mfa: boolean;
	/** Whether its owner actions need two-step sign-in: its setting or its team's (app_project_requires_mfa); getProject only. */
	mfa_required?: boolean;
	/** When its operations were paused past Free's live catchments (341 app_project_plan_paused), or null; getProject only. */
	plan_paused_at?: Date | null;
	/** When the reverse trial of the account it's billed to ends, for that account's owner only (349 app_project_trial_end), or null; getProject only. */
	plan_trial_end?: Date | null;
	/** The caller's role in the project's team (app_team_role, 026), or null for a direct member outside it; getProject only. */
	team_role?: 'viewer' | 'analyst' | 'member' | 'admin' | null;
};

const summary = (r: ProjectRow) => ({
	id: r.id,
	name: r.name,
	description: r.description,
	role: r.role,
	team: r.team_id ? { id: r.team_id, name: r.team_name } : null,
	createdAt: r.created_at.toISOString(),
	updatedAt: r.updated_at.toISOString(),
	dataUntil: r.data_until,
	// The project's calendar date (its time zone, 058): the list counts dataUntil's age to it, as the portfolio does.
	today: localDate(new Date(), r.time_zone),
	lastRunAt: r.last_run_at ? r.last_run_at.toISOString() : null,
	publishedAt: r.published_at ? r.published_at.toISOString() : null,
	// Its IANA zone (058): a run picker over several projects (Compare) dates each project's runs on its own clock (issue #899).
	timeZone: r.time_zone
});
// settings.autoRun, settings.outcomes, settings.outlook, settings.responsibleAuthority, settings.ewrHeadline and settings.referenceGauge aren't in the engine's defaults (they're no model inputs), so they are resolved here: clients see every field.
// rerunQueuedFor: when the pending re-run is due (the header's "Re-run queued for 14:05"), or null.
const full = (r: ProjectRow) => ({
	...summary(r),
	// The caller's role in the team (null outside it): only a team admin reads the team's plan
	// (app_billing_account_readable, 323), so Compare plans opens it only for them (docs/billing.md § Who the plan belongs to).
	team: r.team_id ? { id: r.team_id, name: r.team_name, role: r.team_role ?? null } : null,
	wuaName: r.wua_name,
	settings: {
		...mergeSettings(r.settings),
		autoRun: resolveAutoRun(r.settings),
		outcomes: resolveOutcomes(r.settings),
		outlook: resolveOutlook(r.settings),
		responsibleAuthority: resolveResponsibleAuthority(r.settings),
		ewrHeadline: resolveEwrHeadline(r.settings),
		referenceGauge: resolveReferenceGauge(r.settings)
	},
	rerunQueuedFor: r.rerun_queued_for ? r.rerun_queued_for.toISOString() : null,
	// Whether the caller may record the authority's decision and endorse a baseline (163).
	actsForAuthority: r.acts_for_authority,
	// Two-step sign-in (204_mfa_opt_in, auth/stepUp.ts): the project's own setting, and whether
	// its owner actions need it (that setting or its team's).
	requireMfa: r.require_mfa,
	mfaRequired: r.mfa_required ?? r.require_mfa,
	// The workspace's paused banner (341, docs/billing.md § Pausing after a downgrade): when its feeds, alerts and
	// automatic runs were paused because the billing account's plan ended, or null.
	planPausedAt: r.plan_paused_at ? r.plan_paused_at.toISOString() : null,
	// The workspace's trial-ending banner (349, docs/billing.md § The reverse trial): when the reverse trial of the
	// account the catchment is billed to ends, only to that account's person (or a team admin), else null.
	planTrialEnd: r.plan_trial_end ? r.plan_trial_end.toISOString() : null
});

// RLS already limits rows to projects the user can see (directly or via a
// team); app_project_role gives the effective role. The team name is only
// visible to team members (team RLS), so it may be null for direct members.
const SELECT_PROJECT = `
	SELECT p.id, p.name, p.description, p.time_zone, p.wua_name, p.settings, p.created_at, p.updated_at, p.team_id,
		t.name AS team_name, app_project_role(p.id) AS role, app_acts_for_authority(p.id) AS acts_for_authority, p.require_mfa,
		-- Data freshness and last run for the project list, in the same query
		-- (both subqueries use the (project_id…) indexes; no N+1 from the client).
		-- Freshness is recorded rain (catchment or CHIRPS): what a run is driven
		-- by. A forecast runs into the future and observed flow only scores a
		-- run, so either one would read "up to date" while the rain lags.
		-- To the last day with a value, not the last day stored: blank days a
		-- logger sends for a dead sensor are no data (series/lastDay.ts).
		${recordedRainUntilSql('p.id')} AS data_until,
		(SELECT max(r.created_at) FROM model_run r WHERE r.project_id = p.id) AS last_run_at,
		-- The current publication's date (022_publication; its partial unique
		-- index answers it). Every member reads run_publication, farmers too.
		(SELECT pub.published_at FROM run_publication pub
			WHERE pub.project_id = p.id AND pub.superseded_at IS NULL) AS published_at,
		-- When the pending re-run (manual or automatic, 042_auto_rerun) is due;
		-- job_dedupe_idx answers it. Viewers read job rows (016_jobs).
		(SELECT j.run_after FROM job j
			WHERE j.project_id = p.id AND j.dedupe_key = 'rerun' AND j.status IN ('queued', 'failed')) AS rerun_queued_for
	FROM project p LEFT JOIN team t ON t.id = p.team_id`;

/** Cleaned and refused as a display name is (http/visibleName.ts): create, rename and copy. */
const name = projectName;
const CreateBody = z.object({ name, description: z.string().max(5000).optional(), teamId: z.string().uuid().nullable().optional() });

/**
 * A new project's settings: everything else is the engine's defaults. Its
 * calibration locations (engine 1.110.0, issue #659) are stated, never left
 * to the read-time conversion of older settings: the outlet ticked (Calibrate
 * here, the location a first fit is made at once an outlet record is added)
 * and the units with no ticked location downstream taking the nearest one
 * upstream on their river (NEW_PROJECT_CALIBRATION_REST, provisional,
 * engine-audit.md CZ2).
 */
export const newProjectSettings = (): Record<string, unknown> => ({ calibrateAtOutlet: true, calibrationRest: NEW_PROJECT_CALIBRATION_REST });
const PatchBody = z.object({
	name: name.optional(),
	/** Move the project into a team you belong to (null = personal). Owner only. */
	teamId: z.string().uuid().nullable().optional(),
	description: z.string().max(5000).optional(),
	/** An IANA zone the runtime knows; dates the project's downloads (issue #45). */
	timeZone: TimeZone.optional(),
	/** The WUA the farm pages name in their contact lines; empty or null clears it. */
	wuaName: z
		.string()
		.trim()
		.max(200)
		.refine((s) => !s.includes('\u0000'), 'text cannot contain NUL characters')
		.nullable()
		.optional()
		.transform((s) => (s === '' ? null : s)),
	settings: SettingsPatch.optional(),
	/** Owner actions need two-step sign-in (204_mfa_opt_in). Owner only; turning it on needs a session signed in with a second factor. */
	requireMfa: z.boolean().optional(),
	/** Why the settings changed, kept with the revision (ignored without settings). */
	reason: Reason
});
/**
 * PATCH /projects/:id's body. Settings the schema refuses answer 400
 * `invalid_settings` (http/errors.ts MACHINE_ERROR_CODES) with the issues in
 * `details`; any other refusal is the generic one.
 */
export function parsePatchBody(raw: unknown): z.infer<typeof PatchBody> {
	const parsed = PatchBody.safeParse(raw);
	if (parsed.success) return parsed.data;
	const { issues } = parsed.error;
	if (issues.some((i) => i.path[0] === 'settings')) throw ApiError.coded(400, 'invalid_settings', 'invalid request', undefined, issues);
	throw parsed.error;
}
// 'contributor': a licence applicant (044/045, WP-3.3). Farmers are added through /farmers.
/**
 * A member row's authority columns (229_authority_delegates), for `m` a project_member: actsForAuthority, only for a
 * confirmed delegate holding editor or above (app_authority_members), and authority, 'proposed' | 'confirmed' | null.
 */
const MEMBER_AUTHORITY_SQL = `m.user_id IN (SELECT a.user_id FROM app_authority_members(m.project_id) a) AS "actsForAuthority",
	(SELECT CASE WHEN d.confirmed_at IS NULL THEN 'proposed' ELSE 'confirmed' END FROM authority_delegate d
	 WHERE d.project_id = m.project_id AND d.user_id = m.user_id) AS authority`;
const RoleEnum = z.enum(['contributor', 'viewer', 'analyst', 'editor', 'owner']);
const ImportQuery = z.object({
	teamId: z.string().uuid().optional(),
	/** `run=1`: run the model once after the import commits. */
	run: z.enum(['1', 'true', '0', 'false']).optional()
});
const IMPORT_MB = (IMPORT_MAX_BYTES / 1024 / 1024).toFixed(0);

/** restrict_violation: the project_evidence_guard trigger (035) refusing a DELETE. */
const PG_RESTRICT = '23001';

/**
 * DELETE /projects/:id's 409 for a project that has nominated evidence
 * (issue #43). `details.evidenceRun` names the current nomination so the UI
 * can link to it; null when the trigger caught a nomination made mid-request.
 */
function evidenceKept(run: { runId: string | null; runLabel: string | null; nominations: number } | null) {
	// The newest row is a withdrawal (098): no current evidence run, but the history is still kept.
	const named = !run
		? 'it has a nominated evidence run'
		: run.runId
			? `"${run.runLabel || 'Untitled run'}" is its nominated evidence run`
			: 'it has an evidence nomination history (its last nomination was withdrawn)';
	return new ApiError(
		409,
		`this project can't be deleted: ${named}, and a project keeps its evidence run and nomination history for good, ` +
			'even once a nomination is withdrawn; copy the project to start again without it.',
		{ evidenceRun: run?.runId ? { id: run.runId, label: run.runLabel ?? '' } : null, nominations: run?.nominations ?? null }
	);
}

/** Why a project with an issued evidence pack can't be deleted (112_evidence_pack, project_pack_guard). */
function packKept(n: number) {
	return new ApiError(
		409,
		`this project can't be deleted: it has ${n === 1 ? 'an evidence pack' : `${n} evidence packs`} past draft (issued, superseded or withdrawn), ` +
			'and a project keeps its issued packs for good so their verify links keep answering; copy the project to start again without them.',
		{ packs: n }
	);
}

/** Why a public-records team's project can't be deleted yet (161_licence_record, project_public_records_guard). */
function publicRecordKept() {
	return new ApiError(
		409,
		"this project can't be deleted yet: its team keeps public records (a government body's records under the National Archives Act), " +
			'so it is deleted only after the organisation confirms to the operator, in writing, that it holds its records or has a disposal authority.',
		{ publicRecords: true }
	);
}

async function getProject(db: import('../db/tx.js').Db, id: string) {
	// The team's two-step setting through a definer: someone shared a team project directly can't read the team row.
	const { rows } = await db.query<ProjectRow>(`SELECT q.*, app_project_requires_mfa(q.id) AS mfa_required, app_project_plan_paused(q.id) AS plan_paused_at, app_project_trial_end(q.id) AS plan_trial_end, app_team_role(q.team_id) AS team_role FROM (${SELECT_PROJECT} WHERE p.id = $1) q`, [id]);
	if (!rows[0]) throw new ApiError(404, 'not found');
	return rows[0];
}

/** JSON with object keys sorted, so two equal settings objects compare equal whatever order their keys were written in. */
const stableJson = (v: unknown): string =>
	JSON.stringify(v, (_k, x: unknown) =>
		x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x
	);
const withoutRunPolicy = (settings: unknown) => {
	const { autoRun: _autoRun, outcomes: _outcomes, outlook: _outlook, responsibleAuthority: _authority, ewrHeadline: _headline, referenceGauge: _reference, ...rest } = settings as Record<string, unknown>;
	return rest;
};

/**
 * A patch that changes nothing but settings.autoRun (when the project re-runs
 * itself, not how), settings.outcomes (how the outcome matrix reads a
 * sweep), settings.outlook (how a seasonal outlook is set up) or
 * settings.responsibleAuthority (who decides its applications, 163) or
 * settings.ewrHeadline (which EWR test results are judged by, issue #444) or
 * settings.referenceGauge (the areas Calibration scales a neighbouring gauge by) leaves
 * updated_at alone: updated_at is "the inputs changed since the latest run"
 * to the Runs tab, and none of them changes an input. The Settings
 * form sends every setting, so this compares the settings as they'd be
 * saved, not the keys sent.
 */
const onlyRunPolicy = (body: z.infer<typeof PatchBody>, stored: unknown, next: unknown) =>
	(next === undefined && onlyMfaSetting(body)) ||
	(body.name === undefined &&
	body.description === undefined &&
	body.timeZone === undefined &&
	body.wuaName === undefined &&
	body.teamId === undefined &&
	next !== undefined &&
	stableJson(withoutRunPolicy(next)) === stableJson(withoutRunPolicy(mergeSettings(stored))));

/** A patch of the two-step sign-in setting alone: no input changes, so updated_at stays. */
const onlyMfaSetting = (body: z.infer<typeof PatchBody>) =>
	body.requireMfa !== undefined &&
	body.name === undefined &&
	body.description === undefined &&
	body.timeZone === undefined &&
	body.wuaName === undefined &&
	body.teamId === undefined &&
	body.settings === undefined;

export const projectRoutes = new Hono<AuthEnv>()
	.get('/', async (c) =>
		withUser(c.get('userId'), async (db) => {
			const { rows } = await db.query<ProjectRow>(`${SELECT_PROJECT} ORDER BY p.updated_at DESC`);
			return c.json({ projects: rows.map(summary) });
		})
	)
	// The project list's outcome columns (issue #17): the portfolio's figures
	// for every project you can see, one query under RLS (portfolio.ts). Feeds
	// waiting on our late CHIRPS copy count as copy-behind, as the feed panel says.
	.get('/outcomes', async (c) =>
		withUser(c.get('userId'), async (db) => c.json({ projects: await loadMyOutcomes(db, new Date(), await rainCopy(db)) }))
	)
	.post('/', async (c) => {
		const body = CreateBody.parse(await readJson(c));
		return withUser(c.get('userId'), async (db) => {
			// Id generated here, not via RETURNING: RLS checks RETURNING rows against
			// the SELECT policy before the AFTER trigger has made us a member.
			const id = crypto.randomUUID();
			if (body.teamId) await requireTeamContributor(db, body.teamId);
			await db.query(
				`INSERT INTO project (id, name, description, settings, created_by, team_id) VALUES ($1, $2, $3, $4, app_current_user_id(), $5)`,
				[id, body.name, body.description ?? '', JSON.stringify(newProjectSettings()), body.teamId ?? null]
			);
			return c.json({ project: full(await getProject(db, id)) }, 201);
		});
	})
	// A project document (what GET /:id/export.json writes, or the workbook
	// importer's project.json) as a new project: one transaction, fresh ids,
	// with the import report (importReport.ts) when the client sends one.
	// Its own body cap, the export cap, so anything the app exports imports
	// back (app.ts leaves this path out of the general 4 MB cap).
	.post(
		'/import',
		bodyLimit({
			maxSize: IMPORT_MAX_BYTES,
			onError: (c) =>
				c.json(
					{
						error: `project file larger than ${IMPORT_MB} MB — remove series the model doesn't need from the file, import it, then upload those series as CSV`
					},
					413
				)
		}),
		async (c) => {
			const query = ImportQuery.parse(c.req.query());
			const raw = await readJson(c);
			const data = parseProjectFile(raw);
			// The optional `importReport` beside the document (the review's notes
			// and unmapped report): validated before anything is written, and
			// stored in the same transaction (with what the import itself left
			// out), so a failure keeps neither.
			const report = parseImportReport(raw);
			const userId = c.get('userId');
			const { project, autoRunsOff } = await withUser(userId, async (db) => {
				const id = await insertProjectFile(db, data, { teamId: query.teamId ?? null, report });
				// A file with automatic runs on, on an account at its live catchments, imports with them off (340).
				return { project: full(await getProject(db, id)), autoRunsOff: await autoRunsStartedOff(db, id, data.settings) };
			});
			// After the commit: a run that fails leaves the import standing (runError).
			const run = query.run === '1' || query.run === 'true' ? await runImported(userId, project.id) : {};
			return c.json({ project, ...(autoRunsOff ? { autoRunsOff: AUTO_RUNS_OFF } : {}), ...run }, 201);
		}
	)
	// What the importer flagged when the project was imported (017_project_import).
	// `{ report: null }` for a project that wasn't: the Project page asks on every
	// visit, so "none" is an answer, not an error (issue #162). No access is still 404.
	.get('/:id/import-report', async (c) =>
		withUser(c.get('userId'), async (db) => {
			await requireRole(db, c.req.param('id'), 'viewer');
			return c.json({ report: await latestImportReport(db, c.req.param('id')) });
		})
	)
	.get('/:id', async (c) =>
		withUser(c.get('userId'), async (db) => {
			await requireRole(db, c.req.param('id'), 'viewer');
			return c.json({ project: full(await getProject(db, c.req.param('id'))) });
		})
	)
	.patch('/:id', async (c) => {
		const body = parsePatchBody(await readJson(c));
		const id = c.req.param('id');
		return withUser(c.get('userId'), async (db) => {
			// Moving the project and its two-step setting are an owner's; both are stepped up where the project
			// requires it now, so turning the requirement off needs it (auth/stepUp.ts).
			await requireRole(db, id, body.teamId !== undefined || body.requireMfa !== undefined ? 'owner' : 'editor');
			if (body.teamId) await requireTeamContributor(db, body.teamId);
			if (body.teamId !== undefined) await requireTeamAdminToLeave(db, id, body.teamId);
			if (body.teamId !== undefined) {
				// Someone who owns the project only through the current team would
				// lose access by moving it out; keep them as a direct owner.
				await db.query(
					`INSERT INTO project_member (project_id, user_id, role) VALUES ($1, app_current_user_id(), 'owner')
					 ON CONFLICT (project_id, user_id) DO UPDATE SET role = 'owner'`,
					[id]
				);
			}
			// A settings change is a revision of the project's inputs (history/record.ts).
			const before = body.settings ? await beginSettingsChange(db, id) : null;
			const current = await getProject(db, id);
			// Turning it on: only someone signed in with a second factor, so it can't lock everyone out at once.
			const mfaChange = body.requireMfa !== undefined && body.requireMfa !== current.require_mfa;
			if (mfaChange && body.requireMfa) await requireOwnSecondFactor(db);
			// The settings are checked as one patch (settings.ts checkedSettingsPatch, which the assistant's dry run shares).
			const checked = body.settings ? await checkedSettingsPatch(db, id, current.settings, body.settings, body.timeZone ?? current.time_zone) : null;
			const settings = checked?.settings;
			const signOff = checked?.signOff ?? null;
			// A public-records team's project stays in the team (161, project_public_records_guard).
			if (body.teamId !== undefined && body.teamId !== current.team_id) {
				const { rows: pr } = await db.query<{ kept: boolean }>('SELECT app_project_public_records($1) AS kept', [id]);
				if (pr[0]?.kept) throw new ApiError(409, 'this project stays in its team: the team keeps public records (a government body’s records under the National Archives Act)', { publicRecords: true });
			}
			const changed = await db.query(
				`UPDATE project SET
					name = COALESCE($2, name),
					description = COALESCE($3, description),
					time_zone = COALESCE($8, time_zone),
					wua_name = CASE WHEN $9 THEN $10 ELSE wua_name END,
					settings = COALESCE($4::jsonb, settings),
					team_id = CASE WHEN $5 THEN $6::uuid ELSE team_id END,
					updated_at = CASE WHEN $7 THEN updated_at ELSE now() END,
					require_mfa = COALESCE($11, require_mfa)
				 WHERE id = $1`,
				[id, body.name ?? null, body.description ?? null, settings ? JSON.stringify(settings) : null,
					body.teamId !== undefined, body.teamId ?? null, onlyRunPolicy(body, current.settings, settings), body.timeZone ?? null,
					body.wuaName !== undefined, body.wuaName ?? null, body.requireMfa ?? null]
			);
			mustChange(changed);
			if (before) await recordModelRevision(db, id, { source: 'settings_patch', before, reason: body.reason });
			if (mfaChange) await recordAudit(db, id, 'project.mfa_requirement', { on: body.requireMfa });
			if (signOff === 'signed') {
				await recordAudit(db, id, 'calibration_rules.signed_off', { revision: settings!.calibrationRules.revision, fullName: settings!.calibrationRules.signedOff!.by });
			} else if (signOff === 'withdrawn') {
				await recordAudit(db, id, 'calibration_rules.sign_off_withdrawn', { revision: settings!.calibrationRules.revision });
			}
			const fields = [
				body.name !== undefined && body.name !== current.name && 'name',
				body.description !== undefined && body.description !== current.description && 'description',
				body.timeZone !== undefined && body.timeZone !== current.time_zone && 'time_zone',
				body.wuaName !== undefined && body.wuaName !== current.wua_name && 'wua_name',
				body.teamId !== undefined && body.teamId !== current.team_id && 'team'
			].filter((f): f is string => !!f);
			const updated = await getProject(db, id);
			if (fields.length) {
				await recordAudit(db, id, 'project.changed', {
					fields,
					...(fields.includes('name') ? { from: current.name, to: updated.name } : {}),
					...(fields.includes('time_zone') ? { timeZone: { from: current.time_zone, to: updated.time_zone } } : {}),
					...(fields.includes('wua_name') ? { wuaName: { from: current.wua_name, to: updated.wua_name } } : {}),
					...(fields.includes('team') ? { team: updated.team_name } : {})
				});
			}
			return c.json({ project: full(updated) });
		});
	})
	.delete('/:id', async (c) =>
		withUser(c.get('userId'), async (db) => {
			const id = c.req.param('id');
			await requireRole(db, id, 'owner');
			// A project with an evidence pack past draft (issued, superseded or
			// withdrawn) is kept: its verify link must keep answering (operator
			// decision, 2026-09-29). The project_pack_guard trigger (112) refuses
			// the DELETE too, whoever runs it.
			const { rows: packs } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM evidence_pack WHERE project_id = $1 AND status <> 'draft'`, [id]);
			if (packs[0]!.n > 0) throw packKept(packs[0]!.n);
			// A project that has nominated an evidence run keeps it and its
			// nomination history for good (issue #43); the project_evidence_guard
			// trigger (035) refuses the DELETE too, whoever runs it.
			const { rows: evidence } = await db.query<{ runId: string | null; runLabel: string | null; nominations: number }>(
				`SELECT n.run_id AS "runId", r.label AS "runLabel", count(*) OVER ()::int AS nominations
				 FROM run_nomination n LEFT JOIN model_run r ON r.id = n.run_id
				 WHERE n.project_id = $1 ORDER BY n.nominated_at DESC LIMIT 1`,
				[id]
			);
			if (evidence[0]) throw evidenceKept(evidence[0]);
			// A project of a team that keeps public records (161, NARSSA s13(2)(a)) is
			// deleted only once the client has confirmed its disposal to the operator;
			// project_public_records_guard refuses the DELETE too.
			const { rows: publicRecords } = await db.query<{ kept: boolean }>('SELECT app_project_public_records($1) AS kept', [id]);
			if (publicRecords[0]?.kept) throw publicRecordKept();
			try {
				mustChange(await db.query('DELETE FROM project WHERE id = $1', [id]));
			} catch (err) {
				// A nomination, or an issued pack, that landed after the checks above (or the team marked as keeping public records since).
				if ((err as { code?: string }).code === PG_RESTRICT) throw (err as Error).message.includes('public record') ? publicRecordKept() : evidenceKept(null);
				throw err;
			}
			return c.body(null, 204);
		})
	)
	.post('/:id/copy', async (c) => {
		const body = z.object({ name }).parse(await readJson(c));
		const srcId = c.req.param('id');
		return withUser(c.get('userId'), async (db) => {
			await requireRole(db, srcId, 'viewer');
			const src = await getProject(db, srcId);
			const newId = crypto.randomUUID();
			// The copy stays in the team only if the copier may add projects to it
			// (team member or admin); a team viewer or analyst, or a non-member, gets a personal copy.
			let teamId: string | null = null;
			if (src.team_id) {
				const { rows } = await db.query<{ role: string | null }>('SELECT app_team_role($1) AS role', [src.team_id]);
				if (hasTeamRole(rows[0]?.role, 'member')) teamId = src.team_id;
			}
			// Fresh node ids for the copy; settings that name a node (the EWR rule tables' sites) follow them.
			const { model: fresh, ids } = freshIds(await loadModel(db, srcId));
			const copiedSettings = remapSettingNodeIds(src.settings ?? {}, ids) as Record<string, unknown>;
			// A source stored before 213 may still cap or fully allocate its baseline: the copy compares only (issue #507).
			const allocNote = normaliseBaselineAllocationMode(copiedSettings);
			// And before 220 keep water for the EWR: the copy assesses it only (issue #523 B4).
			const { model: copied, note: ewrNote } = normaliseBaselineEwrRules(fresh, copiedSettings);
			await db.query(
				`INSERT INTO project (id, name, description, settings, created_by, team_id, time_zone)
				 VALUES ($1, $2, $3, $4, app_current_user_id(), $5, $6)`,
				[newId, body.name, src.description, JSON.stringify(copiedSettings), teamId, src.time_zone]
			);
			// A copy of a catchment with automatic runs on, on an account at its live catchments, starts with them off
			// (340, never refused); the settings written back below keep them off, and the answer says so.
			const autoRunsOff = await autoRunsStartedOff(db, newId, copiedSettings);
			if (autoRunsOff) copiedSettings.autoRun = { ...(copiedSettings.autoRun as Record<string, unknown>), enabled: false };
			await saveModel(db, newId, copied);
			// A gauge record's site (084_gauge_records) follows its gauge to the copy's id; one whose
			// node has left the model has nothing to follow, so it keeps no site in the copy. A land unit's
			// own rain (209) follows its unit the same way, and one whose unit has gone, or is no land unit any more (a
			// farm made a gauge: the record keeps its site, and 209's trigger refuses rain at a node that is no farm), is
			// left out: with no site it would become the copy's catchment rain. A rainfall station's details (239, issue #553) copy with it
			// (only a catchment rain series with no site has them, so its site stays null).
			const [from, to] = [[...ids.keys()], [...ids.values()]];
			await db.query(
				`INSERT INTO time_series (project_id, kind, name, unit, start_date, "values", product, product_version, day_boundary, site_node_id,
					source, source_unit, source_unit_factor, hand_days, station_map_mm, station_map_source, station_lat, station_lon)
				 SELECT $2, t.kind, t.name, t.unit, t.start_date, t."values", t.product, t.product_version, t.day_boundary, m.new_id,
					t.source, t.source_unit, t.source_unit_factor, t.hand_days, t.station_map_mm, t.station_map_source, t.station_lat, t.station_lon
				 FROM time_series t LEFT JOIN unnest($3::uuid[], $4::uuid[]) AS m(old_id, new_id) ON m.old_id = t.site_node_id
				 WHERE t.project_id = $1 AND NOT (t.site_node_id IS NOT NULL AND t.kind = ANY($5::text[]) AND (m.new_id IS NULL OR NOT m.new_id = ANY($6::uuid[])))`,
				[srcId, newId, from, to, [...UNIT_RAIN_KINDS], copied.nodes.filter((n) => n.kind === 'farm').map((n) => n.id)]
			);
			// The series the settings name by id (the rainfall stations, issue #553; each flow record's missing periods and the
			// kept data checks, issue #611) follow them to the copy's ids, by kind and name (one series per kind and name in a
			// project, whatever its site). Stored after the series, since only now do they have ids.
			const named = settingSeriesIds(copiedSettings);
			if (named.size) {
				const { rows: pairs } = await db.query<{ old: string; new: string }>(
					`SELECT o.id AS old, n.id AS new FROM time_series o
					 JOIN time_series n ON n.project_id = $2 AND n.kind = o.kind AND n.name = o.name
					 WHERE o.project_id = $1 AND o.id = ANY($3::uuid[])`,
					[srcId, newId, [...named]]
				);
				Object.assign(copiedSettings, remapSettingSeriesIds(copiedSettings, new Map(pairs.map((r) => [r.old, r.new]))));
				await db.query('UPDATE project SET settings = $2 WHERE id = $1', [newId, JSON.stringify(copiedSettings)]);
			}
			// The catchment map follows (sources, features, each node's area-from-map link and the records of what an accepted
			// value was read over); proposals, dam observations, waterbody matches and feeds stay with the original (copyMap.ts).
			const featureIds = await copyCatchmentMap(db, srcId, newId, ids);
			// The WR2012 reference's lookup names the feature it was looked up at: it follows that feature to the copy's.
			const withLookup = remapWr2012Lookup(copiedSettings, featureIds);
			if (withLookup) await db.query('UPDATE project SET settings = $2 WHERE id = $1', [newId, JSON.stringify(withLookup)]);
			// The registered volumes, their files and the names the copier may read, with the viewer-units choice
			// (copyAllocations.ts); what points at a run stays behind with the runs, which don't copy.
			await copyAllocations(db, srcId, newId, ids);
			// Notes don't copy (docs/data-model.md § Notes): a copy diverges, and a
			// note is its author's words about the original; RLS inserts a note only
			// as yourself, so keeping the author would mean bypassing it, and
			// re-authoring as the copier would misattribute. The original keeps them.
			// The copy's history starts with its first state; the original's stays with the original.
			await recordModelRevision(db, newId, { source: 'copy', before: null, reason: [`Copied from "${src.name}"`, allocNote, ewrNote].filter((x): x is string => !!x).map((x) => x.replace(/\.$/, '')).join('. ').slice(0, 500) });
			return c.json({ project: full(await getProject(db, newId)), ...(autoRunsOff ? { autoRunsOff: AUTO_RUNS_OFF } : {}) }, 201);
		});
	})
	// --- members -------------------------------------------------------------
	.get('/:id/members', async (c) =>
		withUser(c.get('userId'), async (db) => {
			await requireRole(db, c.req.param('id'), 'viewer');
			const { rows } = await db.query(
				`SELECT m.user_id AS "userId", u.email, u.display_name AS "displayName", m.role, m.party, m.specialist, ${MEMBER_AUTHORITY_SQL}
				 FROM project_member m JOIN app_user u ON u.id = m.user_id
				 WHERE m.project_id = $1 ORDER BY m.role DESC, u.display_name`,
				[c.req.param('id')]
			);
			return c.json({ members: rows });
		})
	)
	// Every add by email is an invite (issue #136): the same `{ invited: true,
	// invite }` whether or not the address has an account, so this never
	// tells the owner which addresses are registered, and an existing account
	// joins only when its holder accepts (POST /me/invites/:id/accept).
	.post('/:id/members', async (c) => {
		const body = z.object({ email: z.string().trim().toLowerCase().email().max(254), role: RoleEnum }).parse(await readJson(c));
		const id = c.req.param('id');
		const invited = await withUser(c.get('userId'), async (db) => {
			await requireRole(db, id, 'owner');
			// The daily cap on adding by email (101_invite_throttle), counted before the address is looked up.
			await countInvites(c, db, 'project', id, 1);
			const account = await accountByEmail(db, body.email);
			// Already on the members list the owner can read: saying so tells them nothing new.
			if (account?.verified) {
				const { rows } = await db.query('SELECT 1 FROM project_member WHERE project_id = $1 AND user_id = $2', [id, account.id]);
				if (rows[0]) throw new ApiError(409, 'already a member');
			}
			const result = await inviteByEmail(db, 'project', id, body.email, body.role, account);
			// No `mailed` flag: whether an email went out depends on the address's
			// account (an unverified one inside its verification cooldown gets none),
			// so the owner's History would tell them the address is registered.
			await recordAudit(db, id, 'invite.sent', { inviteId: result.invite.id, email: maskEmail(body.email), role: body.role });
			return result;
		});
		// Mail goes out after the transaction commits, and never fails the request.
		if (invited.mail) await trySendMail(invited.mail);
		return c.json({ invited: true, invite: invited.invite }, 201);
	})
	// A member's role, and their applying party (049: an applicant shares
	// applications only within their own party; '' or null takes them out of
	// every party, and a change ends the shares it no longer allows). Nobody
	// who edits the project may be in a party (163's conflict guard: 409
	// role_conflict). Who acts for the responsible authority is no longer
	// set here: the authority confirms its own delegates
	// (229_authority_delegates, projects/authorityDelegates.ts).
	.patch('/:id/members/:userId', async (c) => {
		const body = z
			.object({
				role: RoleEnum.optional(),
				party: z
					.string()
					.trim()
					.max(80)
					.nullable()
					.optional()
					.transform((p) => (p === '' ? null : p)),
				// The party's appointed specialist, who signs its applications' evidence packs (167_signers); needs a party.
				specialist: z.boolean().optional()
			})
			.strict()
			.refine((b) => b.role !== undefined || b.party !== undefined || b.specialist !== undefined, 'give a role, a party, specialist or a mix')
			.parse(await readJson(c));
		const { id, userId } = c.req.param();
		return withUser(c.get('userId'), async (db) => {
			await requireRole(db, id, 'owner');
			if (!UUID.test(userId)) throw new ApiError(404, 'not found');
			if (body.role !== undefined && body.role !== 'owner') await assertNotLastOwner(db, id, userId);
			const { rows: was } = await db.query<{ role: string; party: string | null; specialist: boolean }>(
				'SELECT role, party, specialist FROM project_member WHERE project_id = $1 AND user_id = $2',
				[id, userId]
			);
			const party = body.party !== undefined ? body.party : (was[0]?.party ?? null);
			if (body.specialist && party === null) throw new ApiError(409, 'only a member of an applying party can be its specialist: give them a party first');
			const { rows } = await db.query(
				`UPDATE project_member m SET role = COALESCE($3::project_role, m.role), party = CASE WHEN $4 THEN $5 ELSE m.party END,
					specialist = COALESCE($6::boolean, m.specialist) FROM app_user u
				 WHERE m.project_id = $1 AND m.user_id = $2 AND u.id = m.user_id
				 RETURNING m.user_id AS "userId", u.email, u.display_name AS "displayName", m.role, m.party, m.specialist`,
				[id, userId, body.role ?? null, body.party !== undefined, body.party ?? null, body.specialist ?? null]
			);
			if (!rows[0]) throw new ApiError(404, 'not found');
			if ((was[0]?.specialist ?? false) !== rows[0].specialist) {
				await recordAudit(db, id, 'member.specialist', { userId, displayName: rows[0].displayName, specialist: rows[0].specialist, party: rows[0].party });
			}
			if (body.role !== undefined && was[0]?.role !== body.role) {
				await recordAudit(db, id, 'member.role', { userId, displayName: rows[0].displayName, from: was[0]?.role ?? null, to: body.role });
			}
			if (body.party !== undefined && (was[0]?.party ?? null) !== rows[0].party) {
				await recordAudit(db, id, 'member.party', { userId, displayName: rows[0].displayName, from: was[0]?.party ?? null, to: rows[0].party });
			}
			// A demotion below editor ends any delegation (229's lapse trigger): read the authority after the update.
			const { rows: authority } = await db.query<{ actsForAuthority: boolean; authority: 'proposed' | 'confirmed' | null }>(
				`SELECT ${MEMBER_AUTHORITY_SQL} FROM project_member m WHERE m.project_id = $1 AND m.user_id = $2`,
				[id, userId]
			);
			return c.json({ member: { ...rows[0], ...authority[0] } });
		});
	})
	.delete('/:id/members/:userId', async (c) => {
		const id = c.req.param('id');
		// A uuid's case doesn't change whom it names: your own id in capitals is still you (leaving, not removing).
		const userId = c.req.param('userId').toLowerCase();
		return withUser(c.get('userId'), async (db) => {
			// Anyone may leave, a farmer included; only an owner removes others.
			const role = await requireRole(db, id, 'farmer');
			const self = userId === c.get('userId').toLowerCase();
			if (!self && role !== 'owner') throw new ApiError(403, 'requires owner role');
			// Removing someone else is an owner's action: two-step sign-in where the project requires it (auth/stepUp.ts). Leaving isn't.
			if (!self) await requireProjectStepUp(db, id);
			if (!UUID.test(userId)) throw new ApiError(404, 'not found');
			await assertNotLastOwner(db, id, userId);
			// Recorded before the delete: afterwards someone who left can no
			// longer write to the project's log (audit_event_insert needs a member).
			const { rows: gone } = await db.query<{ role: string; display_name: string }>(
				`SELECT m.role, u.display_name FROM project_member m JOIN app_user u ON u.id = m.user_id WHERE m.project_id = $1 AND m.user_id = $2`,
				[id, userId]
			);
			if (!gone[0]) throw new ApiError(404, 'not found');
			// A farmer's links go with the membership (farm_link cascades): say whom
			// to re-link if they come back. Only viewers and above read every link;
			// a farmer leaving reads their own, which are the ones that go.
			const links = (await farmLinks(db, id)).filter((l) => l.userId === userId);
			await recordLinkChanges(db, id, links, [], 'member_removed');
			await recordAudit(db, id, 'member.removed', { userId, displayName: gone[0].display_name, role: gone[0].role, self });
			const { rowCount } = await db.query('DELETE FROM project_member WHERE project_id = $1 AND user_id = $2', [
				id,
				userId
			]);
			if (!rowCount) throw new ApiError(404, 'not found');
			return c.body(null, 204);
		});
	});

/**
 * Friendly 409 before the deferred DB trigger would abort the commit. Checked
 * *before* the change: afterwards a member who just left can no longer see
 * the member list through RLS.
 *
 * The project's owner rows are locked first (149_last_owner_lock). Without
 * that, two owners leaving (or demoting each other) at the same moment each
 * count the other as still an owner, since neither change is committed, and
 * both pass. With it the second waits here until the first commits, and the
 * count that follows (a new statement, so a new snapshot) sees the change.
 * Locked in user order, so two of these never deadlock. Only an owner may
 * lock them (member_update): anyone else is never the last owner, and their
 * lock just finds no rows.
 */
async function assertNotLastOwner(db: import('../db/tx.js').Db, projectId: string, userId: string) {
	await db.query(`SELECT 1 FROM project_member WHERE project_id = $1 AND role = 'owner' ORDER BY user_id FOR UPDATE`, [projectId]);
	const { rows } = await db.query<{ owners: number; target_is_owner: boolean }>(
		`SELECT count(*) FILTER (WHERE role = 'owner')::int AS owners,
			bool_or(user_id = $2 AND role = 'owner') AS target_is_owner
		 FROM project_member WHERE project_id = $1`,
		[projectId, userId]
	);
	if (rows[0]?.target_is_owner && rows[0].owners <= 1) {
		throw new ApiError(409, 'a project must keep at least one owner');
	}
}

/**
 * Placing a project in a team (create, move) needs a team role that may add
 * to it: member or admin. A team viewer only reads (403); a non-member gets 404.
 * RLS (project_insert / project_update, 008_team_viewer) enforces the same.
 */
async function requireTeamContributor(db: import('../db/tx.js').Db, teamId: string) {
	await requireTeamRole(db, teamId, 'member', 'team not found');
}

/**
 * Taking a project out of its team, or into a different one, needs admin on the team it leaves (issue #900): a plain
 * member, or an outside person the team shared it with, may own it directly, and moving it would take it from the
 * team's admins. 392_team_project_move_admin's trigger enforces the same. Not stepped up here: the move is an owner's
 * action, already stepped up where the project requires it.
 */
async function requireTeamAdminToLeave(db: import('../db/tx.js').Db, projectId: string, to: string | null) {
	const { rows } = await db.query<{ team_id: string | null; role: string | null }>(
		'SELECT team_id, app_team_role(team_id) AS role FROM project WHERE id = $1',
		[projectId]
	);
	const from = rows[0]?.team_id ?? null;
	if (from && from !== to && rows[0]?.role !== 'admin') {
		throw ApiError.coded(403, 'team_move_admin', 'only an admin of the team this project is in can take it out of the team or move it to another');
	}
}
