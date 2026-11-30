// The analyst role (434/435, issue #960; docs/security.md § Authorization,
// docs/scenarios.md § Who may do what): reads what a viewer reads, makes and
// runs team scenarios, changes and deletes only the ones they made, and never
// writes the baseline: the model, its series and settings, or a base run.
//
// Through the API and directly through RLS (as water_app with the analyst's
// user id), each "cannot" beside its positive control (CLAUDE.md rule 5):
//  - an analyst makes a scenario and runs it (the run, its series and stored
//    inputs are theirs); a viewer can't;
//  - an analyst can't run the base model, nor insert a base run, a base run's
//    series, a node or a series row through RLS; an editor can;
//  - an analyst runs an editor's scenario but can't edit, rebase or delete
//    it, through the API or RLS; their own they can;
//  - an analyst never moves a scenario's status (submit, withdraw, decide);
//    an editor moves theirs, after which it is out of their reach;
//  - a team analyst is an analyst on every team project;
//  - their runs are trimmed to their own cap (app_trim_analyst_runs), never
//    another person's run;
//  - they get a viewer's alert defaults;
//  - kept from each farm's volume (#523 G1), they write no op that sets one.
import { beforeAll, describe, expect, it } from 'vitest';
import { asOwner, monthly, node, signUp } from '../__tests__/helpers.js';
import { withUser } from '../db/tx.js';
import { ANALYST_RUNS_KEPT } from './execute.js';

type User = Awaited<ReturnType<typeof signUp>>;

/** Gauge ← Farm A, Farm B: a runnable synthetic catchment with one base run. */
async function catchment(owner: User, opts: { teamId?: string } = {}) {
	const { body } = await owner.call('POST', '/projects', { name: `Analyst catchment ${crypto.randomUUID()}`, ...opts });
	const projectId = body.project.id as string;
	const outlet = node('Gauge', null);
	const a = node('Farm A', outlet.id, { damCapacityM3: 100_000 });
	const b = node('Farm B', outlet.id);
	const crop = { id: crypto.randomUUID(), name: 'Citrus', cropFactor: monthly(0.7) };
	const model = { nodes: [outlet, a, b], crops: [crop], cropAreas: [{ nodeId: a.id, cropId: crop.id, areaM2: 50_000 }], transfers: [] };
	expect((await owner.call('PUT', `/projects/${projectId}/model`, model)).status).toBe(200);
	expect((await owner.call('PATCH', `/projects/${projectId}`, { settings: { apanMm: monthly(150) } })).status).toBe(200);
	const rain = Array.from({ length: 90 }, (_, i) => (i % 7 === 0 ? 20 : 0));
	expect((await owner.call('PUT', `/projects/${projectId}/series`, { kind: 'rain_catchment_mm', unit: 'mm', startDate: '2020-01-01', values: rain })).status).toBe(200);
	const r = await owner.call('POST', `/projects/${projectId}/runs`, { label: 'Base' });
	expect(r.status, JSON.stringify(r.body)).toBe(201);
	return { projectId, runId: r.body.run.id as string, model, a, b };
}

const damRaise = (nodeId: string, value: number) => ({ op: 'node.set', nodeId, field: 'damCapacityM3', value });

/** Run `sql` as `u` through RLS in a savepoint, rolled back: rows changed, or the refusal's SQLSTATE. */
async function attempt(u: User, sql: string, params: unknown[] = []): Promise<number | string> {
	return withUser(u.id, async (db) => {
		await db.query('SAVEPOINT a');
		try {
			return (await db.query(sql, params)).rowCount ?? 0;
		} catch (e) {
			return (e as { code?: string }).code ?? 'error';
		} finally {
			await db.query('ROLLBACK TO SAVEPOINT a');
		}
	});
}

describe('an analyst on a project', () => {
	let owner: User;
	let editor: User;
	let analyst: User;
	let viewer: User;
	let c: Awaited<ReturnType<typeof catchment>>;
	let at: string;
	let editorSid: string;
	let ownSid: string;

	beforeAll(async () => {
		[owner, editor, analyst, viewer] = (await Promise.all(['AnOwner', 'AnEditor', 'AnAnalyst', 'AnViewer'].map((n) => signUp(n)))) as [User, User, User, User];
		c = await catchment(owner);
		at = `/projects/${c.projectId}`;
		for (const [u, role] of [
			[editor, 'editor'],
			[analyst, 'analyst'],
			[viewer, 'viewer']
		] as const)
			expect((await owner.call('POST', `${at}/members`, { email: u.email, role })).status).toBe(201);
		const e = await editor.call('POST', `${at}/scenarios`, { name: 'Editor scenario', baseRunId: c.runId, ops: [damRaise(c.a.id, 150_000)] });
		expect(e.status, JSON.stringify(e.body)).toBe(201);
		editorSid = e.body.scenario.id;
	}, 120_000);

	it('holds the analyst role, between viewer and editor', async () => {
		expect((await analyst.call('GET', at)).body.project.role).toBe('analyst');
		const has = await withUser(analyst.id, async (db) =>
			(await db.query(`SELECT app_has_role($1, 'viewer') AS v, app_has_role($1, 'analyst') AS a, app_has_role($1, 'editor') AS e`, [c.projectId])).rows[0]
		);
		expect(has).toEqual({ v: true, a: true, e: false });
	});

	it('positive control: makes a team scenario and runs it; the run, its series and stored inputs are theirs', async () => {
		const made = await analyst.call('POST', `${at}/scenarios`, { name: 'Analyst scenario', baseRunId: c.runId, ops: [damRaise(c.a.id, 200_000)] });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.scenario).toMatchObject({ origin: 'team', ownerUserId: analyst.id, status: 'draft' });
		ownSid = made.body.scenario.id;
		const ran = await analyst.call('POST', `${at}/scenarios/${ownSid}/runs`, {});
		expect(ran.status, JSON.stringify(ran.body)).toBe(201);
		const runId = ran.body.run.id as string;
		const [row] = await asOwner(
			`SELECT r.created_by, r.scenario_id, r.from_scenario, (SELECT count(*)::int FROM run_series s WHERE s.run_id = r.id) AS series,
				(SELECT count(*)::int FROM run_input_series s WHERE s.run_id = r.id) AS inputs, r.stamp IS NOT NULL AS stamped
			 FROM model_run r WHERE r.id = $1`,
			[runId]
		);
		expect(row).toMatchObject({ created_by: analyst.id, scenario_id: ownSid, from_scenario: true, stamped: true });
		expect(row!.series).toBeGreaterThan(0);
		expect(row!.inputs).toBeGreaterThan(0);
		// They read it back, as a viewer reads any scenario run.
		expect((await analyst.call('GET', `${at}/runs/${runId}`)).status).toBe(200);
	});

	it('a viewer still makes and runs none (negative control for the role, not the route)', async () => {
		expect((await viewer.call('POST', `${at}/scenarios`, { name: 'Viewer scenario', baseRunId: c.runId, ops: [] })).status).toBe(403);
		expect((await viewer.call('POST', `${at}/scenarios/${editorSid}/runs`, {})).status).toBe(403);
	});

	it('runs an editor’s team scenario: the run is theirs', async () => {
		const ran = await analyst.call('POST', `${at}/scenarios/${editorSid}/runs`, {});
		expect(ran.status, JSON.stringify(ran.body)).toBe(201);
		const [row] = await asOwner('SELECT created_by, scenario_id FROM model_run WHERE id = $1', [ran.body.run.id]);
		expect(row).toEqual({ created_by: analyst.id, scenario_id: editorSid });
	});

	it('cannot run the base model, through the API or RLS; an editor can', async () => {
		expect((await analyst.call('POST', `${at}/runs`, { label: 'Analyst base run' })).status).toBe(403);
		const baseRun = `INSERT INTO model_run (id, project_id, created_by, label, engine_version, start_date, end_date, inputs, summary, scenario_id, trigger)
			VALUES (gen_random_uuid(), $1, app_current_user_id(), 'x', '0', '2020-01-01', '2020-01-02', '{}', '{}', NULL, 'manual')`;
		expect(await attempt(analyst, baseRun, [c.projectId])).toBe('42501');
		// Nor a team scenario's run passed off as someone else's, nor one that isn't 'manual'.
		const scenarioRun = (by: string, trigger: string) =>
			baseRun.replace('app_current_user_id()', by).replace(`NULL, 'manual'`, `$2, '${trigger}'`);
		expect(await attempt(analyst, scenarioRun(`'${editor.id}'::uuid`, 'manual'), [c.projectId, editorSid])).toBe('42501');
		expect(await attempt(analyst, scenarioRun('app_current_user_id()', 'auto'), [c.projectId, editorSid])).toBe('42501');
		// Nor a pinned one: a kept run would escape their cap (app_trim_analyst_runs).
		expect(await attempt(analyst, scenarioRun('app_current_user_id()', 'manual').replace('(id, ', '(pinned, id, ').replace('VALUES (', 'VALUES (true, '), [c.projectId, editorSid])).toBe('42501');
		// Positive control: their own manual run of it passes the policy.
		expect(await attempt(analyst, scenarioRun('app_current_user_id()', 'manual'), [c.projectId, editorSid])).toBe(1);
		// Positive control: the editor's insert passes the policy.
		expect(await attempt(editor, baseRun, [c.projectId])).toBe(1);
	});

	it('cannot write the baseline through RLS: a base run’s series, a node, a series, the settings, a publication; an editor can', async () => {
		const writes: [string, string, unknown[]][] = [
			['run_series', `INSERT INTO run_series (run_id, project_id, node_id, key, meta, "values") VALUES ($2, $1, NULL, 'analyst_probe', '{}', '{1}')`, [c.projectId, c.runId]],
			['node', `UPDATE node SET name = name || ' x' WHERE project_id = $1`, [c.projectId]],
			['time_series', `UPDATE time_series SET unit = unit WHERE project_id = $1`, [c.projectId]],
			['project', `UPDATE project SET name = name || ' x' WHERE id = $1`, [c.projectId]],
			['model_run', `UPDATE model_run SET pinned = pinned WHERE project_id = $1`, [c.projectId]],
			['model_run delete', `DELETE FROM model_run WHERE project_id = $1`, [c.projectId]],
			['run_publication', `INSERT INTO run_publication (project_id, run_id, published_by) VALUES ($1, $2, app_current_user_id())`, [c.projectId, c.runId]]
		];
		const got: Record<string, number | string> = {};
		const editorGot: Record<string, number | string> = {};
		for (const [what, sql, params] of writes) {
			got[what] = await attempt(analyst, sql, params);
			editorGot[what] = await attempt(editor, sql, params);
		}
		for (const [what] of writes) {
			expect([0, '42501'], `${what}: ${got[what]}`).toContain(got[what]);
			// Positive control: each statement reaches a row as the editor (a check or a trigger past RLS counts too).
			expect(editorGot[what], `${what} as editor`).not.toBe(0);
			expect(editorGot[what], `${what} as editor`).not.toBe('42501');
		}
	});

	it('cannot change the model, series or settings through the API (an editor can, below)', async () => {
		expect((await analyst.call('PUT', `${at}/model`, c.model)).status).toBe(403);
		expect((await analyst.call('PATCH', at, { settings: { apanMm: monthly(160) } })).status).toBe(403);
		expect((await analyst.call('PUT', `${at}/series`, { kind: 'rain_catchment_mm', unit: 'mm', startDate: '2020-01-01', values: [1, 2, 3] })).status).toBe(403);
		expect((await analyst.call('POST', `${at}/publication`, { runId: c.runId })).status).toBe(403);
	});

	it('cannot edit, rebase or delete an editor’s scenario, through the API or RLS', async () => {
		expect((await analyst.call('PATCH', `${at}/scenarios/${editorSid}`, { description: 'mine now' })).status).toBe(403);
		expect((await analyst.call('POST', `${at}/scenarios/${editorSid}/rebase`, { baseRunId: c.runId })).status).toBe(403);
		expect((await analyst.call('DELETE', `${at}/scenarios/${editorSid}`)).status).toBe(403);
		expect(await attempt(analyst, `UPDATE scenario SET description = 'mine now' WHERE id = $1`, [editorSid])).toBe(0);
		expect(await attempt(analyst, `DELETE FROM scenario WHERE id = $1`, [editorSid])).toBe(0);
		const [s] = await asOwner('SELECT description FROM scenario WHERE id = $1', [editorSid]);
		expect(s!.description).toBe('');
		// Positive control: the same statements on their own scenario reach it.
		expect(await attempt(analyst, `UPDATE scenario SET description = 'mine' WHERE id = $1`, [ownSid])).toBe(1);
		expect(await attempt(analyst, `DELETE FROM scenario WHERE id = $1`, [ownSid])).toBe(1);
	});

	it('edits and rebases their own draft through the API', async () => {
		const p = await analyst.call('PATCH', `${at}/scenarios/${ownSid}`, { description: 'Bigger dam', ops: [damRaise(c.a.id, 250_000)] });
		expect(p.status, JSON.stringify(p.body)).toBe(200);
		expect(p.body.scenario.description).toBe('Bigger dam');
		const r = await analyst.call('POST', `${at}/scenarios/${ownSid}/rebase`, { baseRunId: c.runId });
		expect(r.status, JSON.stringify(r.body)).toBe(200);
	});

	it('never moves a status: submit and PATCH status are refused, and RLS refuses the update', async () => {
		expect((await analyst.call('POST', `${at}/scenarios/${ownSid}/submit`)).status).toBe(403);
		expect((await analyst.call('PATCH', `${at}/scenarios/${ownSid}`, { status: 'submitted' })).status).toBe(403);
		expect(await attempt(analyst, `UPDATE scenario SET status = 'submitted' WHERE id = $1`, [ownSid])).toBe('42501');
		expect((await asOwner('SELECT status FROM scenario WHERE id = $1', [ownSid]))[0]!.status).toBe('draft');
	});

	it('an editor keeps their rights over the analyst’s scenario; once submitted it is out of the analyst’s reach', async () => {
		expect((await editor.call('PATCH', `${at}/scenarios/${ownSid}`, { name: 'Analyst scenario (checked)' })).status).toBe(200);
		const sub = await editor.call('POST', `${at}/scenarios/${ownSid}/submit`);
		expect(sub.status, JSON.stringify(sub.body)).toBe(200);
		expect(await attempt(analyst, `UPDATE scenario SET description = 'late' WHERE id = $1`, [ownSid])).toBe(0);
		// The API says so, rather than answer 200 over an update RLS skipped, and logs nothing.
		const audits = async () => (await asOwner(`SELECT count(*)::int AS n FROM audit_event WHERE project_id = $1 AND kind = 'scenario.changed' AND actor_user_id = $2`, [c.projectId, analyst.id]))[0]!.n;
		const logged = await audits();
		expect((await analyst.call('PATCH', `${at}/scenarios/${ownSid}`, { description: 'late' })).status).toBe(409);
		expect(await audits()).toBe(logged);
		expect((await analyst.call('POST', `${at}/scenarios/${ownSid}/withdraw`)).status).toBe(403);
		expect((await analyst.call('DELETE', `${at}/scenarios/${ownSid}`)).status).toBe(409);
		// They still run it (it is a team scenario they read).
		expect((await analyst.call('POST', `${at}/scenarios/${ownSid}/runs`, {})).status).toBe(201);
	});

	it('deletes a draft of their own through the API', async () => {
		const made = await analyst.call('POST', `${at}/scenarios`, { name: 'Throwaway', baseRunId: c.runId, ops: [] });
		expect(made.status).toBe(201);
		expect((await analyst.call('DELETE', `${at}/scenarios/${made.body.scenario.id}`)).status).toBe(204);
	});

	it('can’t delete their draft once an editor has noted on it (the delete would cascade to the note), through the API or RLS', async () => {
		const made = await analyst.call('POST', `${at}/scenarios`, { name: 'Noted', baseRunId: c.runId, ops: [] });
		expect(made.status).toBe(201);
		const sid = made.body.scenario.id as string;
		// Positive control: before the note, RLS reaches it.
		expect(await attempt(analyst, `DELETE FROM scenario WHERE id = $1`, [sid])).toBe(1);
		// To the assessors (the default on a scenario): hidden from the analyst under RLS, still counted.
		const note = await editor.call('POST', `${at}/notes`, { body: 'Editor’s check of this scenario', scenarioId: sid });
		expect(note.status, JSON.stringify(note.body)).toBe(201);
		expect((await analyst.call('DELETE', `${at}/scenarios/${sid}`)).status).toBe(409);
		expect(await attempt(analyst, `DELETE FROM scenario WHERE id = $1`, [sid])).toBe(0);
		expect(await asOwner('SELECT count(*)::int AS n FROM note WHERE scenario_id = $1', [sid])).toEqual([{ n: 1 }]);
		// An editor still deletes it.
		expect((await editor.call('DELETE', `${at}/scenarios/${sid}`)).status).toBe(204);
	});

	it('trims only their own scenario runs past their cap, never a base run or another person’s run', async () => {
		const others = await asOwner(`SELECT id FROM model_run WHERE project_id = $1 AND created_by <> $2 ORDER BY id`, [c.projectId, analyst.id]);
		const mine = await asOwner(`SELECT id FROM model_run WHERE project_id = $1 AND created_by = $2 ORDER BY created_at DESC, id DESC`, [c.projectId, analyst.id]);
		expect(mine.length).toBeGreaterThanOrEqual(3);
		expect(ANALYST_RUNS_KEPT).toBeGreaterThan(0);
		const trim = (u: User, keep: number) =>
			withUser(u.id, async (db) => (await db.query<{ id: string }>('SELECT t AS id FROM app_trim_analyst_runs($1, $2) AS t', [c.projectId, keep])).rows.map((r) => r.id));
		// An editor gets nothing from it (their trim is trimRuns).
		expect(await trim(editor, 0)).toEqual([]);
		const removed = await trim(analyst, 1);
		expect(removed.sort()).toEqual(mine.slice(1).map((r) => r.id as string).sort());
		expect(await asOwner(`SELECT id FROM model_run WHERE project_id = $1 AND created_by <> $2 ORDER BY id`, [c.projectId, analyst.id])).toEqual(others);
		expect(await asOwner(`SELECT id FROM model_run WHERE project_id = $1 AND created_by = $2`, [c.projectId, analyst.id])).toEqual([{ id: mine[0]!.id }]);
	});

	it('gets a viewer’s alert defaults (alert_audience): the EWR and farms-short alerts off, no operational ones', async () => {
		const mode = async (kind: string) =>
			(await asOwner(`SELECT role::text AS role, mode FROM alert_audience($1, $2, NULL) WHERE user_id = $3`, [c.projectId, kind, analyst.id]))[0] ?? null;
		expect(await mode('farms_short')).toEqual({ role: 'analyst', mode: 'off' });
		expect(await mode('ewr_forecast_fail')).toEqual({ role: 'analyst', mode: 'off' });
		expect(await mode('data_stale')).toBeNull();
		expect(await mode('job_dead')).toBeNull();
		// Positive control: the editor gets the staff's defaults.
		expect((await asOwner(`SELECT mode FROM alert_audience($1, 'farms_short', NULL) WHERE user_id = $2`, [c.projectId, editor.id]))[0]).toEqual({ mode: 'immediate' });
	});

	it('kept from each farm’s volume, writes no op that sets one; an editor does', async () => {
		const op = { op: 'allocation.set', allocation: { id: crypto.randomUUID(), nodeId: c.a.id, waterSource: 'surface', volumeM3PerYear: 4321 } };
		const refused = await analyst.call('POST', `${at}/scenarios`, { name: 'Analyst volume', baseRunId: c.runId, ops: [op] });
		expect(refused.status, JSON.stringify(refused.body)).toBe(403);
		expect((await editor.call('POST', `${at}/scenarios`, { name: 'Editor volume', baseRunId: c.runId, ops: [op] })).status).toBe(201);
	});
});

describe('a team analyst', () => {
	it('is an analyst on every team project: makes and runs a scenario, and can’t run the base model', async () => {
		const [admin, analyst] = await Promise.all([signUp('TAnAdmin'), signUp('TAnAnalyst')]);
		const teamId = (await admin.call('POST', '/teams', { name: `Analysts ${crypto.randomUUID()}` })).body.team.id as string;
		const c = await catchment(admin, { teamId });
		const added = await admin.call('POST', `/teams/${teamId}/members`, { email: analyst.email, role: 'analyst' });
		expect(added.status, JSON.stringify(added.body)).toBe(201);
		const at = `/projects/${c.projectId}`;
		expect((await analyst.call('GET', at)).body.project.role).toBe('analyst');
		const made = await analyst.call('POST', `${at}/scenarios`, { name: 'Team analyst scenario', baseRunId: c.runId, ops: [damRaise(c.a.id, 120_000)] });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect((await analyst.call('POST', `${at}/scenarios/${made.body.scenario.id}/runs`, {})).status).toBe(201);
		expect((await analyst.call('POST', `${at}/runs`, { label: 'no' })).status).toBe(403);
		// A copy goes to their own projects, as a viewer's does (not into the team).
		const copy = await analyst.call('POST', `${at}/copy`, { name: 'Analyst copy' });
		expect(copy.status, JSON.stringify(copy.body)).toBe(201);
		expect((await asOwner('SELECT team_id FROM project WHERE id = $1', [copy.body.project.id]))[0]!.team_id).toBeNull();
	});
});
