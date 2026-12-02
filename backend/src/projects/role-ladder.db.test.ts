// The role ladder inside one project (docs/security.md § Authorization),
// swept from the live route list rather than written route by route.
//
// Every /projects/:id route (and /me/alerts/:projectId) is called with a body
// and query that pass its validation, so a route that parses before it checks
// the role can't answer 400 and hide a missing check. requireRole is wrapped
// (behaviour unchanged) to record which role each request asked for and
// whether it passed; that gives each route's minimum role from the code
// itself, and the test pins it:
//
//   - a write needs editor or above, unless it is in LOWER_ROLE_WRITES with
//     the reason and the status a viewer gets;
//   - the owner-only routes are exactly OWNER_ONLY, and the reads above viewer
//     exactly EDITOR_READS, each with its reason;
//   - the routes below viewer (the farmer's and the contributor's) are
//     exactly BELOW_VIEWER, each with the lowest role it admits and its
//     reason;
//   - viewer, contributor and farmer get 403 from every route above them, and
//     none of the owner's data changes; a farmer gets 403 from every
//     contributor route; an editor gets 403 from every owner-only route;
//   - a farmer or contributor asking an allowed route for an id that isn't
//     there gets 404, never data;
//   - an analyst (434/435, issue #960) passes every check a viewer passes,
//     gets 403 from every route above viewer, gets what a viewer gets from
//     each lower-role write except ANALYST_WRITES, and changes nothing of the
//     baseline while making and running a scenario of their own.
//
// Positive controls (CLAUDE.md rule 5): the farmer passes the role check of
// every farmer route, the contributor of every farmer and contributor route,
// the editor of every route that needs editor or less, and the owner of every
// owner-only route. A new route is swept the day it lands; one whose body
// fails validation fails the "reaches its role check" test until it gets a
// SAMPLE (__tests__/routeSamples.ts, shared with
// http/mass-assignment.security.db.test.ts). What RLS lets a farmer read
// through the allowed routes is farms/farmer-privacy.security.db.test.ts, a
// contributor scenarios/applications.db.test.ts; isolation.db.test.ts covers
// non-members.
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type Check = { min: string; ok: boolean };
// Each probe's own list, carried with its request: a request still running
// when its test ends (a timeout) can't write into the next test's probe.
const checks = new AsyncLocalStorage<Check[]>();
vi.mock('./access.js', async (orig) => {
	const real = await orig<typeof import('./access.js')>();
	return {
		...real,
		requireRole: async (...args: Parameters<typeof real.requireRole>) => {
			try {
				const role = await real.requireRole(...args);
				checks.getStore()?.push({ min: args[2], ok: true });
				return role;
			} catch (err) {
				checks.getStore()?.push({ min: args[2], ok: false });
				throw err;
			}
		}
	};
});
import { app, asOwner, signUp } from '../__tests__/helpers.js';
import { buildLadder, clearLadderJobs, SAMPLE, type LadderCtx, type User } from '../__tests__/routeSamples.js';
import { rank, type Role } from './access.js';

const ORIGIN = 'http://localhost:7777';
const ZERO = '00000000-0000-4000-8000-000000000000';

/**
 * Writes a role below editor may call, why, and what the sweep's viewer gets
 * (the viewer acts on the owner's rows: the owner's note, team scenario and
 * yield job, and the owner as the member to remove).
 */
const LOWER_ROLE_WRITES = new Map<string, { why: string; viewer: number }>([
	['POST /projects/:id/copy', { why: 'copies what a viewer can read into a new project of their own; the original is untouched', viewer: 201 }],
	['DELETE /projects/:id/members/:userId', { why: 'anyone may leave (a farmer included); only an owner removes someone else (inline check)', viewer: 403 }],
	['POST /projects/:id/reports', { why: 'a viewer renders a PDF of a run they can read, emailed to themselves only; other recipients need an editor', viewer: 202 }],
	['POST /projects/:id/yield', { why: 'a contributor queues a yield on their own application only (yieldInputFor, 096); a viewer queues none', viewer: 403 }],
	['POST /projects/:id/yield/:jobId/cancel', { why: 'cancels only a yield job the caller queued, or any as an editor (app_cancel_job); a viewer queues none', viewer: 404 }],
	['PUT /me/alerts/:projectId', { why: "the caller's own alert preferences, limited to the kinds their role gets", viewer: 200 }],
	['POST /projects/:id/notes', { why: 'notes (WP-2.7): min farmer, RLS and the route scope what each role writes', viewer: 201 }],
	['PATCH /projects/:id/notes/:noteId', { why: "only the author edits a note's body (note_guard)", viewer: 403 }],
	['DELETE /projects/:id/notes/:noteId', { why: 'the author, or an editor, deletes a note', viewer: 403 }],
	// Scenarios (WP-3.3): min contributor so an applicant can work on their
	// application; a team scenario needs an editor, checked in the route
	// (assertCanChange, the viewer checks in POST and …/runs).
	['POST /projects/:id/scenarios', { why: 'a contributor makes an application; a viewer makes nothing', viewer: 403 }],
	['PATCH /projects/:id/scenarios/:sid', { why: 'an application by its applicant, a team scenario by an editor', viewer: 403 }],
	// The applicant's printable copy (165): a party of the application asks for it; anyone else gets the same 404.
	['POST /projects/:id/scenarios/:sid/packs/:packId/pdf', { why: "a party of the application asks for their copy of its issued pack (app_applicant_pack_meta); anyone else 404s", viewer: 404 }],
	// "Ask the assessors why" (164): a party of the application asks; a team scenario has nothing hidden to ask about.
	['POST /projects/:id/scenarios/:sid/questions', { why: "an application's parties ask about a rule hidden from them; a team scenario hides none", viewer: 409 }],
	['DELETE /projects/:id/scenarios/:sid', { why: 'an application by its applicant, a team scenario by an editor', viewer: 403 }],
	['POST /projects/:id/scenarios/:sid/runs', { why: "an application by its readers (not a viewer), a team scenario by an editor", viewer: 403 }],
	['POST /projects/:id/scenarios/:sid/rebase', { why: 'an application by its applicant, a team scenario by an editor', viewer: 403 }],
	['POST /projects/:id/scenarios/:sid/submit', { why: 'an application by its applicant, a team scenario by an editor', viewer: 403 }],
	['POST /projects/:id/scenarios/:sid/withdraw', { why: 'an application by its applicant, a team scenario by an editor', viewer: 403 }],
	['POST /projects/:id/scenarios/:sid/reopen', { why: 'an application by its applicant, a team scenario by an editor', viewer: 403 }],
	['PUT /projects/:id/scenarios/:sid/alternatives', { why: "an application's alternatives by its applicant, a team scenario's by an editor (298)", viewer: 403 }],
	['POST /projects/:id/scenarios/:sid/members', { why: 'an applicant shares their own application; a team scenario has nothing to share', viewer: 409 }],
	['DELETE /projects/:id/scenarios/:sid/members/:userId', { why: 'an applicant unshares their own application; only they remove someone else', viewer: 403 }],
	['DELETE /projects/:id/share-links/:linkId', { why: 'RLS: a baseline link is the owner’s to revoke; an assessor revokes a scenario link, an applicant their own (WP-3.15)', viewer: 403 }],
	// The applicant's appointed specialist signs their party's application's draft pack (167_signers); a viewer still can't.
	['POST /projects/:id/packs/:packId/signoffs', { why: 'an editor, or the application’s appointed specialist (app_pack_specialist, 167); a viewer signs nothing', viewer: 403 }],
	// The assistant (262, issue #610): a viewer chats read-only (its tools run read-only as them); the sweep runs with ASSISTANT_PROVIDER off, so 404 assistant_off.
	['POST /projects/:id/assistant/messages', { why: 'a viewer asks the assistant; it only reads, as them, and writes only their usage counters', viewer: 404 }]
]);

/**
 * The lower-role writes where an analyst gets something other than a viewer
 * (435, issue #960), why, and what the sweep's analyst gets. They act on the
 * owner's rows, as the viewer does: the owner's team scenario isn't theirs to
 * change, so of the scenario writes only making one and running one pass.
 */
const ANALYST_WRITES = new Map<string, { why: string; analyst: number }>([
	['POST /projects/:id/scenarios', { why: 'an analyst makes a team scenario, theirs to change (scenario_insert_analyst)', analyst: 201 }],
	['POST /projects/:id/scenarios/:sid/runs', { why: 'an analyst runs any team scenario; the run is theirs, under their own cap (model_run_insert_analyst)', analyst: 201 }]
]);

/** Routes only an owner may call, and why. */
const OWNER_ONLY = new Map<string, string>([
	['DELETE /projects/:id', 'deleting the project (and everyone’s access to it) is the owner’s call'],
	['POST /projects/:id/members', 'who joins, and with what role'],
	['PATCH /projects/:id/members/:userId', 'changing a role could otherwise promote oneself'],
	['GET /projects/:id/invites', 'pending invites name addresses that have no account yet'],
	['DELETE /projects/:id/invites/:inviteId', 'revoking an invite is part of who joins'],
	['POST /projects/:id/farmers', 'a farmer’s link decides which farm figures they see'],
	['POST /projects/:id/farmers/bulk', 'a farmer’s link decides which farm figures they see'],
	['PUT /projects/:id/farmers/:userId', 'a farmer’s link decides which farm figures they see'],
	['POST /projects/:id/feeds', 'a feed writes into the project’s series on a schedule, unattended'],
	['PATCH /projects/:id/feeds/:feedId', 'a feed writes into the project’s series on a schedule, unattended'],
	['DELETE /projects/:id/feeds/:feedId', 'a feed writes into the project’s series on a schedule, unattended'],
	['POST /projects/:id/feeds/chirps/from-boundary', 'it attaches or changes a feed, which writes into the project’s series on a schedule, unattended (#326 B-rain)'],
	['POST /projects/:id/feeds/agera5_et0/from-boundary', 'it attaches or changes the reference ET feed, which writes into the project’s series on a schedule, unattended'],
	['POST /projects/:id/feeds/chirps/from-units', 'it attaches or changes a feed per unit, each writing into the project’s series on a schedule, unattended (#482)'],
	['GET /projects/:id/share-links', 'a share link gives anyone holding it the catchment page'],
	['POST /projects/:id/share-links', 'a share link gives anyone holding it the catchment page'],
	['GET /projects/:id/api-keys', 'an API key writes series without a person signed in'],
	['POST /projects/:id/api-keys', 'an API key writes series without a person signed in'],
	['DELETE /projects/:id/api-keys/:keyId', 'an API key writes series without a person signed in'],
	['PUT /projects/:id/registration-check-required', 'whether issuing a pack waits for the signers’ registration checks (167)'],
	['PUT /projects/:id/licence-record', 'the licence outcome sets how long the evidence and the names it keeps are kept (161)'],
	['POST /projects/:id/licence-record/confirm', 'confirming the licence record is still needed keeps it, with its names, five more years (161)'],
	['PUT /projects/:id/allocations/viewer-units', 'whether viewers, who may be outside the organisation, read each farm’s registered volumes (162, D3)']
]);

/**
 * The routes a farmer or contributor may call (both rank below viewer, so
 * every other route refuses them: fail closed), the lowest role each admits,
 * and why. RLS and the route's own rules decide what they reach there: the
 * farm view publish/publication.db.test.ts, notes notes/notes.db.test.ts,
 * alert events alerts/alerts.db.test.ts, applications
 * scenarios/applications.db.test.ts and contributor-tables.db.test.ts.
 */
const BELOW_VIEWER = new Map<string, { min: 'farmer' | 'contributor'; why: string }>([
	// Farmer and above (WP-2.1, WP-2.3, WP-2.6).
	['GET /projects/:id/publication', { min: 'farmer', why: 'the published baseline; a farmer gets the counts-only catchment view, never the note' }],
	['GET /projects/:id/farm', { min: 'farmer', why: 'the farm index: a farmer lists only their linked farms (RLS on node)' }],
	['GET /projects/:id/farm/:nodeId', { min: 'farmer', why: 'the farm view of a linked farm; any other node 404s alike' }],
	['GET /projects/:id/farm/:nodeId/export.csv', { min: 'farmer', why: "the farm view's CSV, the same figures and the same 404s" }],
	['GET /projects/:id/farm/:nodeId/access', { min: 'farmer', why: 'who can see this farm, so a farmer knows who reads their figures' }],
	['GET /projects/:id/privacy-contact', { min: 'farmer', why: 'who decides about the project’s information and whom to ask (POPIA s18(1)(b), 168): the team’s name and contact only' }],
	['GET /projects/:id/farm/:nodeId/map', { min: 'farmer', why: "the farm's own parcels and dams plus the boundary, rivers and gauges, never a neighbour's (#326 A3; farm-map.db.test.ts), the same 404s" }],
	['GET /projects/:id/farm/:nodeId/dam-observed', { min: 'farmer', why: "the farm's own dam polygons seen from space, the newest clear view and its full area, never a neighbour's (#604 R5-B; dams/observed/observed.db.test.ts), the same 404s" }],
	// Notes (WP-2.7): RLS limits a farmer or contributor to farm notes on their own farms.
	['GET /projects/:id/notes', { min: 'farmer', why: 'notes RLS lets the caller read (a farmer: farm notes on their farms)' }],
	['GET /projects/:id/notes/counts', { min: 'farmer', why: 'per-target counts of the same RLS-limited notes' }],
	['POST /projects/:id/notes', { min: 'farmer', why: 'a farmer writes a farm note on their own farm only (note_insert, the route)' }],
	['PATCH /projects/:id/notes/:noteId', { min: 'farmer', why: "only the author edits a note's body (note_guard)" }],
	['DELETE /projects/:id/notes/:noteId', { min: 'farmer', why: 'the author, or an editor, deletes a note' }],
	['GET /projects/:id/notes/:noteId/revisions', { min: 'farmer', why: "a note's earlier texts, read as the note is (note_revision_select)" }],
	[
		'DELETE /projects/:id/share-links/:linkId',
		{ min: 'contributor', why: 'RLS: the owner revokes any link, an assessor a link to a scenario they read, an applicant a link they made; else 403' }
	],
	// Alerts (WP-2.13): RLS limits a farmer to their farms' events and the notices; a contributor gets none.
	['GET /projects/:id/alert-events', { min: 'farmer', why: "alert events RLS lets the caller read: their farms' and the notices" }],
	['PUT /me/alerts/:projectId', { min: 'farmer', why: "the caller's own alert preferences, limited to the kinds their role gets" }],
	['DELETE /projects/:id/members/:userId', { min: 'farmer', why: 'anyone may leave; only an owner removes someone else (inline check)' }],
	// Contributor and above (WP-3.3): an applicant works on their application.
	['GET /projects/:id/scenarios', { min: 'contributor', why: 'a contributor lists their own applications and those shared with them (RLS)' }],
	['POST /projects/:id/scenarios', { min: 'contributor', why: 'a contributor makes an application on the published run' }],
	['GET /projects/:id/scenarios/:sid', { min: 'contributor', why: 'an application its applicant or a sharer reads; any other 404s' }],
	['POST /projects/:id/scenarios/:sid/questions', { min: 'contributor', why: 'a party of the application asks the assessors about a rule hidden from them (164)' }],
	[
		'GET /projects/:id/scenarios/:sid/questions',
		{ min: 'contributor', why: "an application's questions: its parties through app_application_questions (never the real words), editors the rows; any other 404s" }
	],
	['GET /projects/:id/scenarios/:sid/base', { min: 'contributor', why: "the published base run's inputs, through app_published_run_input" }],
	['GET /projects/:id/scenarios/:sid/results', { min: 'contributor', why: "an application run's results as its applicant sees them, through app_application_run_results (118)" }],
	['PATCH /projects/:id/scenarios/:sid', { min: 'contributor', why: 'an application by its applicant, a team scenario by an editor' }],
	['DELETE /projects/:id/scenarios/:sid', { min: 'contributor', why: 'an application by its applicant, a team scenario by an editor' }],
	['POST /projects/:id/scenarios/:sid/runs', { min: 'contributor', why: 'an application by its readers, a team scenario by an editor' }],
	['POST /projects/:id/scenarios/:sid/rebase', { min: 'contributor', why: 'an application by its applicant, a team scenario by an editor' }],
	['POST /projects/:id/scenarios/:sid/submit', { min: 'contributor', why: 'an application by its applicant, a team scenario by an editor' }],
	['POST /projects/:id/scenarios/:sid/withdraw', { min: 'contributor', why: 'an application by its applicant, a team scenario by an editor' }],
	['POST /projects/:id/scenarios/:sid/reopen', { min: 'contributor', why: 'an application by its applicant, a team scenario by an editor' }],
	['GET /projects/:id/scenarios/:sid/alternatives', { min: 'contributor', why: 'the alternatives an application cites, for whoever reads it; candidates only for whoever may change it (298)' }],
	['PUT /projects/:id/scenarios/:sid/alternatives', { min: 'contributor', why: "an application's alternatives by its applicant, a team scenario's by an editor (298)" }],
	['GET /projects/:id/scenarios/:sid/share-candidates', { min: 'contributor', why: 'who an applicant may share their own application with' }],
	['POST /projects/:id/scenarios/:sid/members', { min: 'contributor', why: 'an applicant shares their own application' }],
	['DELETE /projects/:id/scenarios/:sid/members/:userId', { min: 'contributor', why: 'an applicant unshares their own application' }],
	// An applicant's packs (131_applicant_packs): the definer functions answer only the application's parties, for packs that were issued.
	['GET /projects/:id/scenarios/:sid/packs', { min: 'contributor', why: "an application's issued packs, for its parties only (app_applicant_packs)" }],
	['POST /projects/:id/scenarios/:sid/packs/:packId/pdf', { min: 'contributor', why: "a party asks for their printable copy of an issued pack of the application (165); any other 404s" }],
	['GET /projects/:id/scenarios/:sid/packs/:packId/pdf', { min: 'contributor', why: "a party downloads their printable copy (165), other water users' figures withheld; any other 404s" }],
	[
		'GET /projects/:id/scenarios/:sid/packs/:packId',
		{ min: 'contributor', why: "one issued pack of an application, D2-anonymised, for its parties only (app_applicant_pack); any other 404s" }
	],
	// Yield (WP-3.6, 096_contributor_yield): an applicant on a dam of their own application; RLS shows them only their own jobs and results.
	['POST /projects/:id/yield', { min: 'contributor', why: "an applicant queues a yield of a dam of their own application (yieldInputFor); a viewer queues none" }],
	['GET /projects/:id/yield', { min: 'contributor', why: 'stored results RLS lets the caller read (a contributor: their own)' }],
	// § 8 Future yield (280): an applicant reads their own application's result under RLS (app_future_yield_own_run).
	['GET /projects/:id/runs/:runId/future-yield', { min: 'contributor', why: 'the newest § 8 result RLS lets the caller read (a contributor: their own application’s)' }],
	['GET /projects/:id/jobs', { min: 'contributor', why: 'the job status list RLS lets the caller read (a contributor: their own yield jobs, 096), so the Yield panel follows one' }],
	['GET /projects/:id/yield/jobs', { min: 'contributor', why: 'pending yield jobs RLS lets the caller read (a contributor: their own)' }],
	['GET /projects/:id/yield/options', { min: 'contributor', why: 'a dam’s capacity and the units that can shape its draft, in the model the caller may run a yield on (a contributor: their own application’s units)' }],
	['POST /projects/:id/yield/:jobId/cancel', { min: 'contributor', why: 'cancels only a yield job the caller queued, or any as an editor (app_cancel_job)' }],
	// The applicant's appointed specialist (167_signers): a draft pack of their party's application, through app_specialist_pack.
	['GET /projects/:id/packs/:packId/signoffs', { min: 'contributor', why: 'the sign-off statement of a draft pack the caller may sign as the application’s appointed specialist; any other contributor 403' }],
	['POST /projects/:id/packs/:packId/signoffs', { min: 'contributor', why: 'the application’s appointed specialist signs their party’s draft pack, as the specialist only (signoff_insert_specialist)' }],
	// The reg 19 record (166_public_participation): the application's owner, through app_participation_export; anyone else 404.
	['GET /projects/:id/scenarios/:sid/participation-export', { min: 'contributor', why: 'an application’s public comments for its owner’s reg 19 report, and its editors; any other contributor 404 (app_participation_export)' }]
]);

/** Reads that need editor, and why. */
const EDITOR_READS = new Map<string, string>([
	['GET /projects/:id/licence-record', 'the licence outcome and the record’s review and closing dates, for those who manage the evidence (161)'],
	['GET /projects/:id/applications', 'the assessors’ queue of submitted applications (WP-3.3)'],
	['GET /projects/:id/application-questions', 'applicants’ questions with each rule’s real words, which name farms only editors read in an application’s check (164)'],
	['GET /projects/:id/assessments', 'cumulative assessments name submitted applications, which viewers read only once decided (WP-3.11, 145)'],
	['GET /projects/:id/assessments/:aid', 'one cumulative assessment with its report; editors only like the list (WP-3.11, 145)'],
	['GET /projects/:id/assessments/backgrounds', 'the runs that can be a cumulative assessment’s background, for the editors who build one (WP-3.11)'],
	['GET /projects/:id/alert-rules', 'the alert thresholds editors set; viewers get the alerts, not the rules'],
	['GET /projects/:id/alert-feedback', 'the "Was this useful?" answers on the alert emails editors set up, counted, with unnamed comments (151)'],
	['GET /projects/:id/feeds/chirps/from-boundary', 'a proposal to change a feed, for the people who set the model up; viewers read the feeds themselves (#326 B-rain)'],
	['GET /projects/:id/feeds/agera5_et0/from-boundary', 'a proposal to change the reference ET feed, for the people who set the model up; viewers read the feeds themselves'],
	['GET /projects/:id/feeds/chirps/from-units', 'a proposal to attach a feed per unit, for the people who set the model up; viewers read the feeds themselves (#482)'],
	['GET /projects/:id/map/unit-map', 'a proposal to set each unit’s MAP from a MAP grid, for the people who set the model up; viewers read the model’s MAPs themselves (#482)'],
	['GET /projects/:id/registration-checks', 'the host’s checks of members’ professional registrations, for the people who issue packs (167)'],
	['GET /projects/:id/map/channels', 'the elevation model’s channels, drawn only for the editors’ Delineate and Sub-catchments, and each tile computed counts against the caller’s elevation-model cap (#374)']
]);

type Ctx = LadderCtx;
const ctx = {} as Ctx;

const routes = [
	...new Set(
		app.routes
			.filter((r) => r.method !== 'ALL' && r.method !== 'OPTIONS' && (r.path === '/projects/:id' || r.path.startsWith('/projects/:id/') || r.path === '/me/alerts/:projectId'))
			.map((r) => `${r.method} ${r.path}`)
	)
];
const isWrite = (route: string) => !route.startsWith('GET ');

/** One request as `u`, with the route's sample, and the role checks it made. */
async function probe(u: User, route: string, override: Record<string, string> = {}) {
	const [method, pattern] = route.split(' ') as [string, string];
	const s = SAMPLE[route]?.(ctx) ?? {};
	const ids = { ...ctx.ids, ...s.params, ...override };
	let path = pattern.replace(/:([A-Za-z]+)/g, (_, name: string) => ids[name] ?? ZERO);
	if (s.query) path += `?${new URLSearchParams(s.query)}`;
	const body = method === 'GET' || method === 'DELETE' ? undefined : (s.body ?? {});
	const made: Check[] = [];
	const r = await checks.run(made, () =>
		app.request(path, {
			method,
			headers: { cookie: u.cookie, origin: ORIGIN, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
			body: body !== undefined ? JSON.stringify(body) : undefined
		})
	);
	return { status: r.status, text: await r.text(), checks: made };
}

/** The highest role a request asked for (the one it stopped at, for someone below it). */
const asked = (cs: Check[]): Role => cs.map((c) => c.min as Role).reduce((a, b) => (rank[b] > rank[a] ? b : a));

/** What the owner sees of everything an editor's or owner's write would change. */
async function snapshot() {
	const get = async (path: string) => {
		const r = await ctx.owner.call('GET', `/projects/${ctx.projectId}${path}`);
		expect(r.status, path).toBe(200);
		return r.body;
	};
	return {
		project: (await get('')).project,
		model: await get('/model'),
		members: await get('/members'),
		series: await get('/series'),
		runs: (await get('/runs')).runs.map((r: { id: string; label: string; pinned: boolean }) => [r.id, r.label, r.pinned]),
		evidence: await get('/evidence'),
		packs: await get('/packs'),
		scenarios: await get('/scenarios'),
		publication: await get('/publication'),
		farmers: await get('/farmers'),
		invites: await get('/invites'),
		feeds: await get('/feeds'),
		schedules: await get('/report-schedules'),
		allocations: await get('/allocations'),
		map: await get('/map/features'),
		shareLinks: await get('/share-links'),
		keys: await get('/api-keys'),
		alertRules: await get('/alert-rules'),
		sweeps: await get('/sweeps'),
		outlooks: await get('/outlooks')
	};
}

const minRole = new Map<string, Role>();
const viewerStatus = new Map<string, number>();
let before: Awaited<ReturnType<typeof snapshot>>;
let analyst: User;

afterAll(() => clearLadderJobs(ctx));

beforeAll(async () => {
	Object.assign(ctx, await buildLadder('L'));
	analyst = await signUp('Lanalyst');
	expect((await ctx.owner.call('POST', `/projects/${ctx.projectId}/members`, { email: analyst.email, role: 'analyst' })).status).toBe(201);
	before = await snapshot();

	// The inventory: every route as the viewer, recording the role it asks for.
	for (const route of routes) {
		const r = await probe(ctx.viewer, route);
		viewerStatus.set(route, r.status);
		if (r.checks.length) minRole.set(route, asked(r.checks));
	}
}, 120_000);

describe('the role ladder inventory', () => {
	it('sweeps every project route (not vacuous)', () => {
		expect(routes.length).toBeGreaterThan(100);
		expect(routes.filter(isWrite).length).toBeGreaterThan(60);
	});

	it('reaches the role check of every route (a route whose validation refuses an empty request needs a SAMPLE)', () => {
		expect(routes.filter((r) => !minRole.has(r)).map((r) => `${r} → ${viewerStatus.get(r)}`)).toEqual([]);
	});

	it('lists no route that no longer exists', () => {
		for (const r of [...LOWER_ROLE_WRITES.keys(), ...ANALYST_WRITES.keys(), ...OWNER_ONLY.keys(), ...EDITOR_READS.keys(), ...BELOW_VIEWER.keys(), ...Object.keys(SAMPLE)]) expect(routes, r).toContain(r);
	});

	it('needs editor for every write but the listed lower-role ones', () => {
		const lower = routes.filter((r) => isWrite(r) && minRole.has(r) && rank[minRole.get(r)!] < rank.editor);
		expect(lower.sort()).toEqual([...LOWER_ROLE_WRITES.keys()].sort());
	});

	it('needs owner for exactly the listed owner-only routes', () => {
		expect(routes.filter((r) => minRole.get(r) === 'owner').sort()).toEqual([...OWNER_ONLY.keys()].sort());
	});

	it('needs editor for exactly the listed editor reads', () => {
		expect(routes.filter((r) => !isWrite(r) && minRole.get(r) === 'editor').sort()).toEqual([...EDITOR_READS.keys()].sort());
	});

	it('admits a farmer or contributor on exactly the listed routes, at the listed role', () => {
		const below = routes.filter((r) => minRole.has(r) && rank[minRole.get(r)!] < rank.viewer).map((r) => [r, minRole.get(r)]);
		expect(below.sort()).toEqual([...BELOW_VIEWER].map(([r, e]) => [r, e.min]).sort());
	});

	it('gives every allowlist entry a reason', () => {
		for (const [r, e] of [...LOWER_ROLE_WRITES, ...ANALYST_WRITES, ...BELOW_VIEWER]) expect(e.why.length, r).toBeGreaterThan(20);
		for (const [r, why] of [...OWNER_ONLY, ...EDITOR_READS]) expect(why.length, r).toBeGreaterThan(20);
	});
});

describe('lower roles are refused what is above them', () => {
	it('answers the viewer 403 on every route that needs editor or owner', () => {
		const above = routes.filter((r) => rank[minRole.get(r)!] > rank.viewer);
		expect(above.length).toBeGreaterThan(50);
		expect(above.filter((r) => viewerStatus.get(r) !== 403).map((r) => `${r} → ${viewerStatus.get(r)}`)).toEqual([]);
	});

	it('answers the viewer what each lower-role write says (the route’s own rules refuse the rest)', () => {
		const got = [...LOWER_ROLE_WRITES].map(([r]) => [r, viewerStatus.get(r)]);
		expect(got).toEqual([...LOWER_ROLE_WRITES].map(([r, e]) => [r, e.viewer]));
	});

	it.each(['contributor', 'farmer'] as const)('answers a %s 403 on every route that needs viewer or above', async (who) => {
		const refused: string[] = [];
		for (const route of routes.filter((r) => rank[minRole.get(r)!] >= rank.viewer)) {
			const r = await probe(ctx[who], route);
			if (r.status !== 403 || !r.checks.some((c) => !c.ok)) refused.push(`${route} → ${r.status}`);
		}
		expect(refused).toEqual([]);
	});

	it('left everything an editor or owner write changes as it was', async () => {
		expect(await snapshot()).toEqual(before);
	});

	it('refuses a viewer emailing a report to another member (to themselves is allowed, above)', async () => {
		const r = await ctx.viewer.call('POST', `/projects/${ctx.projectId}/reports`, { email: [ctx.owner.id] });
		expect(r.status).toBe(403);
	});

	it('left the owner’s yield job alone when the viewer tried to cancel it', async () => {
		const [job] = await asOwner('SELECT status, cancel_requested_at FROM job WHERE id = $1', [ctx.ids.jobId]);
		expect(job!.cancel_requested_at).toBeNull();
		expect(job!.status).not.toBe('dead');
	});

	it('lets a viewer leave the project (the self case of DELETE …/members/:userId)', async () => {
		const leaver = await signUp('Lleaver');
		expect((await ctx.owner.call('POST', `/projects/${ctx.projectId}/members`, { email: leaver.email, role: 'viewer' })).status).toBe(201);
		expect((await leaver.call('DELETE', `/projects/${ctx.projectId}/members/${leaver.id}`)).status).toBe(204);
		expect((await leaver.call('GET', `/projects/${ctx.projectId}`)).status).toBe(404);
	});
});

// After the viewer's snapshot tests and before the editor's sweep (which
// deletes the owner's scenario and note for real): the analyst's sweep writes
// what an analyst may (a scenario, a run of one), on the rows the viewer's did.
describe('an analyst reads as a viewer and writes only team scenarios', () => {
	const status = new Map<string, number>();
	const failed = new Map<string, string | undefined>();
	let start: Awaited<ReturnType<typeof snapshot>>;
	beforeAll(async () => {
		start = await snapshot();
		for (const route of routes) {
			const r = await probe(analyst, route);
			status.set(route, r.status);
			failed.set(route, r.checks.find((c) => !c.ok)?.min);
		}
	}, 120_000);

	it('lists only lower-role writes (the analyst writes nothing an editor route guards)', () => {
		for (const r of ANALYST_WRITES.keys()) expect(LOWER_ROLE_WRITES.has(r), r).toBe(true);
	});

	it('answers the analyst 403 on every route that needs editor or owner, at that check', () => {
		const above = routes.filter((r) => rank[minRole.get(r)!] > rank.viewer);
		expect(above.length).toBeGreaterThan(50);
		expect(above.filter((r) => status.get(r) !== 403 || failed.get(r) !== minRole.get(r)).map((r) => `${r} → ${status.get(r)} (${failed.get(r)})`)).toEqual([]);
	});

	it('positive control: passes the role check of every route a viewer passes', () => {
		const reads = routes.filter((r) => minRole.has(r) && rank[minRole.get(r)!] <= rank.viewer);
		expect(reads.length).toBeGreaterThan(50);
		expect(reads.filter((r) => failed.get(r) !== undefined).map((r) => `${r} → ${status.get(r)}`)).toEqual([]);
	});

	it('gets what a viewer gets from each lower-role write, but the listed analyst writes', () => {
		const got = [...LOWER_ROLE_WRITES].map(([r]) => [r, status.get(r)]);
		expect(got).toEqual([...LOWER_ROLE_WRITES].map(([r, e]) => [r, ANALYST_WRITES.get(r)?.analyst ?? e.viewer]));
	});

	it('left the baseline as it was: one more scenario and one more scenario run, both theirs', async () => {
		const now = await snapshot();
		const { scenarios: s0, runs: r0, project: p0, ...rest0 } = start;
		const { scenarios: s1, runs: r1, project: p1, ...rest1 } = now;
		expect(rest1).toEqual(rest0);
		// The project's last run is any run's, a scenario's included.
		expect({ ...p1, lastRunAt: null }).toEqual({ ...p0, lastRunAt: null });
		// Their scenario and run (positive control: the sweep did write); every other row as it was.
		const made = s1.scenarios.filter((x: { id: string }) => !s0.scenarios.some((y: { id: string }) => y.id === x.id));
		expect(made.map((x: { ownerUserId: string; origin: string }) => [x.ownerUserId, x.origin])).toEqual([[analyst.id, 'team']]);
		// The owner's scenario they ran gained a run (runCount, lastRun); nothing else of it moved.
		const bare = (l: { id: string; runCount?: number; lastRun?: unknown }[]) => l.map(({ runCount: _n, lastRun: _l, ...x }) => x);
		expect(bare(s1.scenarios.filter((x: { id: string }) => s0.scenarios.some((y: { id: string }) => y.id === x.id)))).toEqual(bare(s0.scenarios));
		const newRuns = r1.filter(([id]: [string]) => !r0.some(([x]: [string]) => x === id)).map(([id]: [string]) => id);
		expect(newRuns).toHaveLength(1);
		expect(await asOwner('SELECT created_by, scenario_id FROM model_run WHERE id = $1', [newRuns[0]])).toEqual([{ created_by: analyst.id, scenario_id: ctx.ids.sid }]);
		expect(r1.filter(([id]: [string]) => r0.some(([x]: [string]) => x === id))).toEqual(r0);
	});
});

describe('an editor is refused the owner-only routes', () => {
	it('answers the editor 403 on every owner-only route, at the owner check', async () => {
		const wrong: string[] = [];
		for (const route of OWNER_ONLY.keys()) {
			const r = await probe(ctx.editor, route);
			const failed = r.checks.find((c) => !c.ok);
			if (r.status !== 403 || failed?.min !== 'owner') wrong.push(`${route} → ${r.status}`);
		}
		expect(wrong).toEqual([]);
	});

	it('refuses an editor removing another member, and leaves them a member', async () => {
		const r = await ctx.editor.call('DELETE', `/projects/${ctx.projectId}/members/${ctx.viewer.id}`);
		expect(r).toEqual({ status: 403, body: { error: 'requires owner role' } });
		expect((await ctx.viewer.call('GET', `/projects/${ctx.projectId}`)).status).toBe(200);
	});

	it('left the owner-only state as it was', async () => {
		const now = await snapshot();
		for (const k of ['members', 'invites', 'farmers', 'feeds', 'shareLinks', 'keys'] as const) expect(now[k], k).toEqual(before[k]);
		// The analyst's scenario run (above) moved the project's last run; nothing else of it.
		expect({ ...now.project, lastRunAt: null }).toEqual({ ...before.project, lastRunAt: null });
	});

	it('positive control: the editor passes the role check of every route that needs editor or less', async () => {
		const refused: string[] = [];
		for (const route of routes.filter((r) => minRole.has(r) && rank[minRole.get(r)!] <= rank.editor)) {
			const r = await probe(ctx.editor, route);
			if (!r.checks.length || r.checks.some((c) => !c.ok)) refused.push(`${route} → ${r.status}`);
		}
		expect(refused).toEqual([]);
	});
});

// After the snapshot tests: the positive controls below run the farmer's and
// the contributor's writes for real (a note, an application, their alert
// preferences), which the viewer's sweep must not see.
describe('the farmer and the contributor, on the routes below viewer', () => {
	const at = (min: Role) => [...BELOW_VIEWER].filter(([, e]) => rank[e.min] <= rank[min]).map(([r]) => r);

	it.each([
		['farmer', 'farmer'],
		['contributor', 'contributor']
	] as const)('positive control: the %s passes the role check of every route admitting %s', async (who, min) => {
		expect(at(min).length).toBeGreaterThan(min === 'farmer' ? 10 : 25);
		const refused: string[] = [];
		for (const route of at(min)) {
			const r = await probe(ctx[who], route);
			if (!r.checks.length || r.checks.some((c) => !c.ok)) refused.push(`${route} → ${r.status}`);
		}
		expect(refused).toEqual([]);
	});

	it('answers a farmer 403 on every contributor route, at the contributor check', async () => {
		const wrong: string[] = [];
		const contributorOnly = [...BELOW_VIEWER].filter(([, e]) => e.min === 'contributor').map(([r]) => r);
		expect(contributorOnly.length).toBeGreaterThan(10);
		for (const route of contributorOnly) {
			const r = await probe(ctx.farmer, route);
			if (r.status !== 403 || r.checks.find((c) => !c.ok)?.min !== 'contributor') wrong.push(`${route} → ${r.status}`);
		}
		expect(wrong).toEqual([]);
	});

	// A row that isn't there (or isn't theirs) answers 404, which says nothing
	// about whether it exists; the positive control above shows the same
	// request with a real id gets past the role check.
	it.each(['farmer', 'contributor'] as const)('answers a %s 404 for an id that isn’t there on every allowed route that takes one', async (who) => {
		const wrong: string[] = [];
		const withId = at(who).filter((r) => /:(sid|nodeId|noteId)/.test(r));
		expect(withId.length).toBeGreaterThanOrEqual(who === 'farmer' ? 5 : 15);
		for (const route of withId) {
			const r = await probe(ctx[who], route, { sid: ZERO, nodeId: ZERO, noteId: ZERO });
			if (r.status !== 404) wrong.push(`${route} → ${r.status} ${r.text.slice(0, 80)}`);
		}
		expect(wrong).toEqual([]);
	});
});

describe('positive control: the owner', () => {
	// Last, since it runs the owner-only writes for real (DELETE /projects/:id last of all).
	it('passes the role check of every owner-only route', async () => {
		const refused: string[] = [];
		const order = [...OWNER_ONLY.keys()].sort((x, y) => Number(x === 'DELETE /projects/:id') - Number(y === 'DELETE /projects/:id'));
		for (const route of order) {
			const r = await probe(ctx.owner, route);
			if (!r.checks.length || r.checks.some((c) => !c.ok) || r.status === 403) refused.push(`${route} → ${r.status}`);
		}
		expect(refused).toEqual([]);
	});
});
