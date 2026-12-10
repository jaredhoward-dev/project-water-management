// Every route must require a session unless it is deliberately public. A new
// route that forgets `requireUser` fails here instead of shipping open.
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';

/**
 * Public by design. The email flows are public because the emailed token is
 * the credential (the link may be opened signed out, on another device).
 * Each is exercised without credentials below and, end to end, in
 * auth/*.db.test.ts and invites/invites.db.test.ts.
 */
const PUBLIC = new Set([
	'GET /health',
	'POST /auth/register',
	'POST /auth/login',
	'POST /auth/logout',
	'POST /auth/forgot-password',
	'POST /auth/reset-password',
	'POST /auth/verify-email',
	// The emailed link to a new address is the credential (347).
	'POST /auth/confirm-email-change',
	// "Send the link again" on the sign-in page (issue #57): the same 202 for any address.
	'POST /auth/resend-confirmation',
	'POST /auth/invite-info',
	// Two-step sign-in's second step (issue #282): the challenge cookie that
	// only a right password gets is the credential, under the code throttle
	// (auth/mfa.db.test.ts).
	'POST /auth/mfa/verify',
	// Recovering a lost second factor (205_mfa_recovery, auth/mfa-reset-routes.ts):
	// asking needs the same challenge cookie as the code step (a right password,
	// just now), under a daily cap; the confirm and cancel links' single-use or
	// reset-bound tokens are the credential, as for a password reset, and a cancel
	// link can only stop a removal (auth/mfa-reset.db.test.ts).
	'POST /auth/mfa/reset',
	'POST /auth/mfa/reset/confirm',
	'POST /auth/mfa/reset/cancel',
	// Its "Email me a code" (206): the same challenge cookie is the credential, and
	// it only sends a code to the account's own address, under the send limits
	// (auth/mfa-email.db.test.ts).
	'POST /auth/mfa/challenge/email',
	// The headless report renderer's sign-in (WP-2.15 Phase B): the single-use
	// render token is the credential, and the session it buys reads one
	// project and run only (reports/reports.db.test.ts).
	'POST /auth/render-session',
	// Read-only share links (WP-2.3 phase 2): the link's token is the
	// credential, and it reads only the current publication's catchment view
	// and allowlisted catchment series, through SECURITY DEFINER functions
	// (share/share.db.test.ts).
	'POST /share/view',
	'POST /share/series',
	// A link to one submitted or decided scenario (WP-3.15): the same token
	// model, read only through app_share_scenario's redacted projection; a
	// link opens only its own target (share/scenario-share.db.test.ts).
	'POST /share/scenario',
	// A link to one evidence pack (128_pack_share_notes): the same token model,
	// read only through app_share_pack, which answers what GET /verify/:code
	// already does plus, while the pack is issued, a redacted projection of its
	// own frozen report (share/pack-share.db.test.ts).
	'POST /share/pack',
	// The billing provider's webhook (issue #641 Phase 3): the signature over the
	// raw body (Stripe's t=…,v1=… scheme) is the credential; 404 unless the path
	// names the configured provider (billing/webhook.test.ts, webhook.db.test.ts).
	'POST /billing/webhook/:provider',
	// The mock provider's checkout and portal pages (issue #641 Phase 3): 404
	// unless BILLING_PROVIDER=mock (which production refuses); a token signed
	// with the dev key, for one account and an hour, is the credential
	// (billing/mockCheckout.test.ts, checkout.db.test.ts).
	'GET /billing/mock/checkout',
	'POST /billing/mock/checkout',
	'GET /billing/mock/portal',
	'POST /billing/mock/portal',
	// One-click unsubscribe from alert emails (WP-2.13): the token is the
	// credential, and it can only turn off the one subscription it names,
	// through app_alert_unsubscribe (alerts/alerts.db.test.ts). The only
	// route exempt from the CSRF check (app.ts): a mail client form-posts it.
	'POST /alerts/unsubscribe',
	// "Was this useful?" on an alert email (151_alert_feedback): the token is
	// the credential, and it can only answer its own mail, through
	// app_alert_answer (alerts/feedback.db.test.ts). Same-origin from the
	// feedback page, so the CSRF check applies.
	'POST /alerts/feedback',
	// Verify an evidence pack (WP-3.14): the code is printed on the pack, not
	// a secret; app_verify_pack returns only a pack's printed fields, and
	// nothing for a draft (evidence/packs.db.test.ts).
	'GET /verify/:code',
	// The plans and their prices (issue #641 Phase 1): public prices, no one's data, read
	// through app_billing_plans (billing/routes.db.test.ts).
	'GET /billing/plans'
]);

const app = createApp();
const routes = [
	...new Set(
		app.routes
			.filter((r) => r.method !== 'ALL' && r.method !== 'OPTIONS')
			.map((r) => `${r.method} ${r.path}`)
	)
];

describe('route auth inventory', () => {
	it('finds the API routes', () => {
		expect(routes.length).toBeGreaterThan(20);
	});

	// The .xlsx workbook's per-node fetch (WP-1.28): auth-gated like every project read.
	it('inventories the bulk run-series route as auth-gated', () => {
		expect(routes).toContain('GET /projects/:id/runs/:runId/series/bulk');
		expect(PUBLIC.has('GET /projects/:id/runs/:runId/series/bulk')).toBe(false);
	});

	// The import report kept with a project (017_project_import): auth-gated like every project read.
	it('inventories the import-report route as auth-gated', () => {
		expect(routes).toContain('GET /projects/:id/import-report');
		expect(PUBLIC.has('GET /projects/:id/import-report')).toBe(false);
	});

	// Demo registered users (315): loaded and removed by editors, auth-gated (allocations/demo.db.test.ts).
	it('inventories the demo registered users routes as auth-gated', () => {
		for (const r of ['POST /projects/:id/allocations/demo', 'DELETE /projects/:id/allocations/demo']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// The restriction log (the WUA persona's log of restriction decisions): auth-gated, viewer and above (publish/restrictionLog.db.test.ts).
	it('inventories the restriction log and its CSV export as auth-gated', () => {
		for (const r of ['GET /projects/:id/restriction-log', 'GET /projects/:id/restriction-log/export.csv']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Evidence packs (WP-3.14), their PDF (119_pack_render) included: auth-gated like every project route; only verify is public.
	it('inventories the evidence pack routes as auth-gated, and verify as public', () => {
		for (const r of [
			'POST /projects/:id/packs',
			'GET /projects/:id/packs',
			'GET /projects/:id/packs/:packId',
			'DELETE /projects/:id/packs/:packId',
			'GET /projects/:id/packs/:packId/signoffs',
			'POST /projects/:id/packs/:packId/signoffs',
			'POST /projects/:id/packs/:packId/issue',
			'GET /projects/:id/packs/:packId/bundle',
			'POST /projects/:id/packs/:packId/withdraw',
			'GET /projects/:id/packs/:packId/pdf',
			'POST /projects/:id/packs/:packId/pdf',
			// Re-running an issued pack on the server again (154_pack_reproduce's job).
			'POST /projects/:id/packs/:packId/reproduce',
			// Sending the issued pack to the members acting for the responsible authority (licensing build item 13).
			'POST /projects/:id/packs/:packId/send',
			// Page 1's board against full authorised use (licensing build item 8): an editor runs the full-allocation pair.
			'POST /projects/:id/runs/:runId/authorised-impact',
			// An applicant's own application's packs (131_applicant_packs).
			'GET /projects/:id/scenarios/:sid/packs',
			'GET /projects/:id/scenarios/:sid/packs/:packId',
			// Their printable copy of one (165_applicant_copy).
			'POST /projects/:id/scenarios/:sid/packs/:packId/pdf',
			'GET /projects/:id/scenarios/:sid/packs/:packId/pdf'
		]) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
		expect(routes).toContain('GET /verify/:code');
		expect(PUBLIC.has('GET /verify/:code')).toBe(true);
	});

	// Dams seen from space (issue #604 R5-B): the Dams tab's comparison and the farm dam page's latest view, auth-gated.
	it('inventories the dam observation routes as auth-gated', () => {
		for (const r of ['GET /projects/:id/dams/observations', 'GET /projects/:id/farm/:nodeId/dam-observed']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Observed actual ET against a unit's modelled irrigation use (issue #623): the unit drawer's comparison, auth-gated.
	it('inventories the observed ET route as auth-gated', () => {
		expect(routes).toContain('GET /projects/:id/nodes/:nodeId/et-observed');
		expect(PUBLIC.has('GET /projects/:id/nodes/:nodeId/et-observed')).toBe(false);
	});

	// Reproduction (WP-3.1): auth-gated like every project route.
	it('inventories the reproduce route as auth-gated', () => {
		for (const r of ['GET /projects/:id/runs/:runId/reproduce']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// The account page (WP-1.9): renaming and changing the password need a session (auth/auth.db.test.ts),
	// and so does "download my data" (POPIA; auth/export.db.test.ts), accepting new terms (auth/auth.db.test.ts),
	// "delete my account" (issue #112; auth/delete-me.db.test.ts), and asking to change the email address
	// (347; auth/email-change.db.test.ts; the link that confirms it is public, above).
	it('inventories the account routes as auth-gated', () => {
		for (const r of ['PATCH /auth/me', 'DELETE /auth/me', 'POST /auth/change-password', 'POST /auth/change-email', 'GET /auth/me/export', 'POST /auth/me/farm-notice', 'POST /auth/me/accept-terms']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Two-step sign-in (issue #282): everything but the sign-in step needs a session (auth/mfa.db.test.ts).
	it('inventories the two-step sign-in routes: the sign-in step public, the rest auth-gated', () => {
		for (const r of [
			'GET /auth/mfa',
			'POST /auth/mfa/totp/enrol',
			'POST /auth/mfa/totp/confirm',
			'DELETE /auth/mfa/totp',
			'POST /auth/mfa/recovery-codes',
			'POST /auth/mfa/step-up',
			'POST /auth/mfa/email/enrol',
			'POST /auth/mfa/email/confirm',
			'DELETE /auth/mfa/email',
			'POST /auth/mfa/email/send'
		]) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
		for (const r of ['POST /auth/mfa/verify', 'POST /auth/mfa/challenge/email']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(true);
		}
	});

	// Recovering a lost second factor (205): the person's own steps are public (the challenge or an emailed token),
	// a team admin's reset of a member is auth-gated (auth/mfa-reset.db.test.ts).
	it('inventories the second-factor recovery routes', () => {
		for (const r of ['POST /auth/mfa/reset', 'POST /auth/mfa/reset/confirm', 'POST /auth/mfa/reset/cancel']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(true);
		}
		expect(routes).toContain('POST /teams/:id/members/:userId/mfa-reset');
		expect(PUBLIC.has('POST /teams/:id/members/:userId/mfa-reset')).toBe(false);
	});

	// The data feeds (WP-2.10): auth-gated like every project route.
	it('inventories the feed routes as auth-gated', () => {
		const feeds = ['GET /projects/:id/feeds', 'GET /projects/:id/feeds/gap-rain', 'GET /projects/:id/feeds/unit-imerg', 'POST /projects/:id/feeds', 'PATCH /projects/:id/feeds/:feedId', 'DELETE /projects/:id/feeds/:feedId', 'POST /projects/:id/feeds/:feedId/run-now', 'GET /projects/:id/feeds/chirps/from-boundary', 'POST /projects/:id/feeds/chirps/from-boundary', 'GET /projects/:id/feeds/agera5_et0/from-boundary', 'POST /projects/:id/feeds/agera5_et0/from-boundary', 'GET /projects/:id/feeds/chirps/from-units', 'POST /projects/:id/feeds/chirps/from-units'];
		for (const r of feeds) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// The assistant (issue #610): auth-gated like every project route; its tools run as the caller.
	it('inventories the assistant routes as auth-gated', () => {
		for (const r of ['GET /projects/:id/assistant', 'POST /projects/:id/assistant/messages']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Each unit's MAP from the MAP grid (issue #482): auth-gated like every project route.
	it('inventories the unit MAP routes as auth-gated', () => {
		for (const r of ['GET /projects/:id/map/unit-map', 'POST /projects/:id/map/unit-map']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Each unit's monthly A-pan from the CCWR A-pan grid (comparison only): auth-gated like every project route.
	it('inventories the unit A-pan routes as auth-gated', () => {
		for (const r of ['GET /projects/:id/map/unit-apan', 'POST /projects/:id/map/unit-apan']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// The Map's search (issue #523 C5): our own reference tables only, behind a session like every project route.
	it('inventories the map search route as auth-gated', () => {
		expect(routes).toContain('GET /projects/:id/map/search');
		expect(PUBLIC.has('GET /projects/:id/map/search')).toBe(false);
	});

	// Sign-offs (WP-3.13, 036_signoff): auth-gated like every project route.
	it('inventories the sign-off routes as auth-gated', () => {
		for (const r of ['GET /projects/:id/runs/:runId/signoffs', 'POST /projects/:id/runs/:runId/signoffs']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Scenarios (WP-3.2, 024_scenarios): auth-gated like every project route (and farmer-403, projects/role-ladder.db.test.ts).
	it('inventories the scenario routes as auth-gated', () => {
		const scenarios = [
			'GET /projects/:id/scenarios',
			'POST /projects/:id/scenarios',
			'GET /projects/:id/scenarios/:sid',
			'PATCH /projects/:id/scenarios/:sid',
			'DELETE /projects/:id/scenarios/:sid',
			'POST /projects/:id/scenarios/:sid/runs',
			'POST /projects/:id/scenarios/:sid/rebase'
		];
		for (const r of scenarios) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Firm yield (WP-3.6, 040_yield): auth-gated like every project route.
	it('inventories the yield routes as auth-gated', () => {
		for (const r of ['POST /projects/:id/yield', 'GET /projects/:id/yield', 'GET /projects/:id/yield/jobs', 'GET /projects/:id/yield/options', 'POST /projects/:id/yield/:jobId/cancel']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// § 8 Future yield (issue #621, 280_future_yield): auth-gated like every project route.
	// The Scenarios tab's future climate (issue #621 slice 5, 282_climate_factors) too, and cancelling either's job (284).
	it('inventories the future yield routes as auth-gated', () => {
		for (const r of ['POST /projects/:id/runs/:runId/future-yield', 'GET /projects/:id/runs/:runId/future-yield', 'POST /projects/:id/runs/:runId/future-yield/:jobId/cancel', 'POST /projects/:id/climate-factors', 'GET /projects/:id/climate-factors', 'POST /projects/:id/climate-factors/:jobId/cancel']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Scenario sweeps (issue #53 R2, 062_scenario_sweeps): auth-gated like every project route.
	it('inventories the sweep routes as auth-gated', () => {
		for (const r of ['POST /projects/:id/sweeps', 'GET /projects/:id/sweeps', 'GET /projects/:id/sweeps/:sweepId']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Cumulative impact assessments (WP-3.11, 145_assessment): auth-gated like every project route (editors only, assessments.db.test.ts).
	it('inventories the assessment routes as auth-gated', () => {
		// The background candidates at full allocation (295) likewise.
		for (const r of ['POST /projects/:id/assessments', 'GET /projects/:id/assessments', 'GET /projects/:id/assessments/backgrounds', 'GET /projects/:id/assessments/:aid']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Automated calibration run by the server (issue #153, 108_auto_calibration): auth-gated like every project route.
	it('inventories the automated calibration routes as auth-gated', () => {
		for (const r of [
			'POST /projects/:id/auto-calibrations',
			'GET /projects/:id/auto-calibrations',
			'GET /projects/:id/auto-calibrations/:cid',
			'POST /projects/:id/auto-calibrations/:cid/apply'
		]) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Seasonal outlooks (issue #53 R5, 063_seasonal_outlook): auth-gated like every project route.
	it('inventories the outlook routes as auth-gated', () => {
		for (const r of [
			'POST /projects/:id/outlooks',
			'GET /projects/:id/outlooks',
			'GET /projects/:id/outlooks/:outlookId',
			// Publishing one level to farmers (106, issue #53 R5).
			'POST /projects/:id/outlooks/:outlookId/publish',
			'GET /projects/:id/outlook-publication',
			'DELETE /projects/:id/outlook-publication'
		]) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Applications (WP-3.3, 045_contributor_scope): auth-gated like every project
	// route; which a contributor may call is projects/role-ladder.db.test.ts (BELOW_VIEWER).
	it('inventories the application routes as auth-gated', () => {
		const applications = [
			'GET /projects/:id/applications',
			'GET /projects/:id/scenarios/:sid/base',
			'GET /projects/:id/scenarios/:sid/results',
			'POST /projects/:id/scenarios/:sid/submit',
			'POST /projects/:id/scenarios/:sid/withdraw',
			'POST /projects/:id/scenarios/:sid/reopen',
			'POST /projects/:id/scenarios/:sid/decide',
			// What followed a decision: an appeal lodged and its outcome (228_decision_events).
			'POST /projects/:id/scenarios/:sid/appeals',
			'POST /projects/:id/scenarios/:sid/members',
			'DELETE /projects/:id/scenarios/:sid/members/:userId',
			// "Ask the assessors why" (164_applicant_visibility).
			'POST /projects/:id/scenarios/:sid/questions',
			'GET /projects/:id/scenarios/:sid/questions',
			'GET /projects/:id/application-questions',
			'POST /projects/:id/application-questions/:qid/answer'
		];
		for (const r of applications) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Server-side PDF reports and their schedules (WP-2.15 Phase B): auth-gated like every project route.
	it('inventories the report routes as auth-gated, and the render-session exchange as public', () => {
		const reports = [
			'POST /projects/:id/reports',
			'GET /projects/:id/reports/:jobId',
			'GET /projects/:id/reports/:jobId/pdf',
			'GET /projects/:id/report-schedules',
			'POST /projects/:id/report-schedules',
			'PATCH /projects/:id/report-schedules/:scheduleId',
			'DELETE /projects/:id/report-schedules/:scheduleId'
		];
		for (const r of reports) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
		expect(routes).toContain('POST /auth/render-session');
	});

	// Publication (WP-2.3) and the farmer's farm view (WP-2.6): auth-gated like every project route.
	it('inventories the publication and farm-view routes as auth-gated', () => {
		const added = [
			'GET /projects/:id/publication',
			'POST /projects/:id/publication',
			'PATCH /projects/:id/publication/:pubId',
			// The responsible authority's endorsement of a published baseline (163).
			'POST /projects/:id/publication/:pubId/endorse',
			'GET /projects/:id/runs/:runId/publication',
			'GET /projects/:id/farm',
			'GET /projects/:id/farm/:nodeId',
			'GET /projects/:id/farm/:nodeId/export.csv',
			'GET /projects/:id/farm/:nodeId/access',
			// The farm's map (issue #326 A3).
			'GET /projects/:id/farm/:nodeId/map',
			// Who decides about the project's information: its team's privacy contact (168, POPIA s18(1)(b)).
			'GET /projects/:id/privacy-contact'
		];
		for (const r of added) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Farmers and farmer invites (WP-2.1, WP-2.2): auth-gated like every project route (and farmer-403, projects/role-ladder.db.test.ts).
	it('inventories the farmer routes as auth-gated', () => {
		for (const r of ['GET /projects/:id/farmers', 'POST /projects/:id/farmers', 'POST /projects/:id/farmers/bulk', 'PUT /projects/:id/farmers/:userId']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Billing, Phase 1 (issue #641): the plan list is public; your own plan and a team's are auth-gated (billing/routes.db.test.ts: a team's is 404 to all but its admins).
	it('inventories the billing routes: the plan list public, the account and team plans auth-gated', () => {
		expect(routes).toContain('GET /billing/plans');
		expect(PUBLIC.has('GET /billing/plans')).toBe(true);
		expect(routes).toContain('POST /billing/webhook/:provider');
		expect(PUBLIC.has('POST /billing/webhook/:provider')).toBe(true);
		for (const r of ['GET /account/plan', 'GET /teams/:id/plan']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Billing, Phase 3 (issue #641): checkout and the portal are auth-gated (billing/checkout.db.test.ts: a team's is 404
	// to all but its admins); the mock's own pages are public, their signed token the credential.
	it('inventories checkout and the portal as auth-gated and the mock pages as public', () => {
		for (const r of ['POST /account/plan/checkout', 'POST /account/plan/portal', 'POST /teams/:id/plan/checkout', 'POST /teams/:id/plan/portal', 'POST /teams/:id/plan/seats', 'POST /teams/:id/plan/assistant-share', 'POST /account/plan/keep', 'POST /teams/:id/plan/keep', 'GET /account/plan/live-catchments', 'GET /teams/:id/plan/live-catchments']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
		for (const r of ['GET /billing/mock/checkout', 'POST /billing/mock/checkout', 'GET /billing/mock/portal', 'POST /billing/mock/portal']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(true);
		}
	});

	// The team portfolio (WP-2.14): team members only (portfolio/portfolio.db.test.ts, a farmer gets 404).
	it('inventories the portfolio route as auth-gated', () => {
		expect(routes).toContain('GET /teams/:id/portfolio');
		expect(PUBLIC.has('GET /teams/:id/portfolio')).toBe(false);
		// The same figures for the project list (issue #17), for the signed-in user only.
		expect(routes).toContain('GET /projects/outcomes');
		expect(PUBLIC.has('GET /projects/outcomes')).toBe(false);
	});

	// The change history (WP-2.4): auth-gated like every project route.
	it('inventories the history routes as auth-gated', () => {
		const history = [
			'GET /projects/:id/history',
			'GET /projects/:id/history/fields',
			'GET /projects/:id/history/revisions/:revId',
			'POST /projects/:id/history/revisions/:revId/restore',
			'GET /projects/:id/runs/:runId/changes-since',
			'POST /projects/:id/runs/:runId/restore-inputs',
			'GET /projects/:id/series/:seriesId/revisions',
			'POST /projects/:id/series/:seriesId/revisions/:revId/restore'
		];
		for (const r of history) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Notes and comments (WP-2.7, 037_notes): auth-gated; the min role is farmer and RLS scopes (notes/notes.db.test.ts).
	it('inventories the note routes as auth-gated', () => {
		const notes = [
			'GET /projects/:id/notes',
			'GET /projects/:id/notes/counts',
			'POST /projects/:id/notes',
			'PATCH /projects/:id/notes/:noteId',
			'DELETE /projects/:id/notes/:noteId',
			'GET /projects/:id/notes/:noteId/revisions'
		];
		for (const r of notes) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
	});

	// Share links (WP-2.3 phase 2): the owner's routes are auth-gated, the two reads are public.
	// Alerts (WP-2.13): preferences and rules need a session; only the unsubscribe is public.
	it('inventories the alert routes as auth-gated, and the unsubscribe and feedback answer as public', () => {
		for (const r of [
			'GET /me/alerts',
			'PUT /me/alerts/:projectId',
			'POST /me/alerts/resume',
			'GET /projects/:id/alert-rules',
			'PUT /projects/:id/alert-rules',
			'GET /projects/:id/alert-events',
			'GET /projects/:id/alert-feedback'
		]) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
		expect(routes).toContain('POST /alerts/unsubscribe');
		expect(routes).toContain('POST /alerts/feedback');
	});

	it('exempts only POST /alerts/unsubscribe and the mock billing pages from the CSRF check: a form post with no Origin reaches them, and is refused elsewhere', async () => {
		const form = { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' };
		// No token: the route itself answers (400), not the CSRF check (403).
		expect((await app.request('/alerts/unsubscribe', form)).status).toBe(400);
		// A malformed token is refused without a database (404: not a live link).
		expect((await app.request('/alerts/unsubscribe?token=not-a-token', form)).status).toBe(404);
		// Any other route: the CSRF check refuses the same form post.
		expect((await app.request('/auth/login', form)).status).toBe(403);
		expect((await app.request('/share/view', form)).status).toBe(403);
		// The feedback answer too: only the feedback page (same origin) posts it.
		expect((await app.request('/alerts/feedback', form)).status).toBe(403);
		// The mock billing pages (billing/mockCheckout.ts): the route answers (404, no valid token), not the CSRF check.
		expect((await app.request('/billing/mock/checkout?outcome=pays', form)).status).toBe(404);
		expect((await app.request('/billing/mock/portal?action=cancel', form)).status).toBe(404);
		// Checkout itself is not exempt: the SPA calls it with JSON, so a cross-site form post is refused.
		expect((await app.request('/account/plan/checkout', form)).status).toBe(403);
	});

	it('inventories the share-link routes as auth-gated, and the share reads as public', () => {
		for (const r of ['GET /projects/:id/share-links', 'POST /projects/:id/share-links', 'DELETE /projects/:id/share-links/:linkId']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
		expect(routes).toContain('POST /share/view');
		expect(routes).toContain('POST /share/series');
		expect(routes).toContain('POST /share/scenario');
		expect(PUBLIC.has('POST /share/scenario')).toBe(true);
		expect(routes).toContain('POST /share/pack');
		expect(PUBLIC.has('POST /share/pack')).toBe(true);
	});

	// API keys (WP-2.9): the owner's routes need a session; the ingest routes
	// need an API key instead (ingest/auth.ts), so they are neither public nor
	// session-gated. Each answers 401 without a key (the loop below), and a
	// malformed key is refused before any database work (this test runs without one).
	it('inventories the API-key routes as auth-gated, and the ingest routes as key-gated', async () => {
		for (const r of ['GET /projects/:id/api-keys', 'POST /projects/:id/api-keys', 'DELETE /projects/:id/api-keys/:keyId']) {
			expect(routes).toContain(r);
			expect(PUBLIC.has(r)).toBe(false);
		}
		const ingest = routes.filter((r) => r.split(' ')[1]!.startsWith('/ingest/'));
		expect(ingest.sort()).toEqual(['GET /ingest/v1/whoami', 'POST /ingest/v1/series/merge']);
		for (const r of ingest) {
			expect(PUBLIC.has(r)).toBe(false);
			const [method, path] = r.split(' ') as [string, string];
			for (const authorization of ['Bearer not-a-key', 'Bearer wm_0000000_short', `Basic wm_00000000_${'a'.repeat(43)}`]) {
				const res = await app.request(path, {
					method,
					headers: { authorization, 'content-type': 'application/json' },
					body: method === 'GET' ? undefined : '{}'
				});
				expect(res.status, `${r} with ${authorization}`).toBe(401);
				expect(await res.json()).toEqual({ error: 'invalid or missing API key' });
			}
		}
	});

	it.each(routes.filter((r) => !PUBLIC.has(r)))('%s rejects anonymous requests with 401', async (route) => {
		const [method, path] = route.split(' ') as [string, string];
		const url = path.replace(/:[A-Za-z]+/g, '00000000-0000-4000-8000-000000000000');
		const res = await app.request(url, {
			method,
			headers: { origin: 'http://localhost:7777', 'content-type': 'application/json' },
			body: method === 'GET' || method === 'HEAD' ? undefined : '{}'
		});
		expect(res.status).toBe(401);
	});

	// Without a database: an invalid body is rejected by validation (400), which
	// proves the route answers anonymous callers instead of demanding a session.
	it.each([
		'POST /auth/register',
		'POST /auth/login',
		'POST /auth/forgot-password',
		'POST /auth/reset-password',
		'POST /auth/verify-email',
		'POST /auth/confirm-email-change',
		'POST /auth/resend-confirmation',
		'POST /auth/invite-info',
		'POST /auth/render-session',
		'POST /auth/mfa/verify',
		'POST /share/view',
		'POST /share/series',
		'POST /share/pack',
		'POST /alerts/unsubscribe'
	])('%s answers anonymous requests (400 on an empty body, not 401)', async (route) => {
		const path = route.split(' ')[1]!;
		const res = await app.request(path, {
			method: 'POST',
			headers: { origin: 'http://localhost:7777', 'content-type': 'application/json' },
			body: '{}'
		});
		expect(res.status).toBe(400);
	});

	it.each(['POST /auth/register', 'POST /auth/login', 'POST /auth/forgot-password'])(
		'%s answers a body that is not JSON with 400, not 500',
		async (route) => {
			const res = await app.request(route.split(' ')[1]!, {
				method: 'POST',
				headers: { origin: 'http://localhost:7777', 'content-type': 'application/json' },
				body: '{"email":'
			});
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({ error: 'invalid JSON' });
		}
	);

	it('includes POST /projects/import, which carries its own body cap behind the session check', async () => {
		expect(routes).toContain('POST /projects/import');
		// Signed out, even an oversized body is a 401: the session is checked before the body is read.
		const res = await app.request('/projects/import', {
			method: 'POST',
			headers: { origin: 'http://localhost:7777', 'content-type': 'application/json' },
			body: 'x'.repeat(6 * 1024 * 1024)
		});
		expect(res.status).toBe(401);
	});

	it('keeps the general 4 MB body cap on every other route', async () => {
		const res = await app.request('/auth/login', {
			method: 'POST',
			headers: { origin: 'http://localhost:7777', 'content-type': 'application/json' },
			body: JSON.stringify({ email: 'a@example.com', password: 'x'.repeat(4 * 1024 * 1024) })
		});
		expect(res.status).toBe(413);
		expect(await res.json()).toEqual({ error: 'request too large' });
	});

	// A page crash's report (frontend hooks.client.ts): signed-in users only, and signed out it's a 401 (logging/clientErrors.db.test.ts).
	it('inventories the client error report as auth-gated', () => {
		expect(routes).toContain('POST /client-errors');
		expect(PUBLIC.has('POST /client-errors')).toBe(false);
	});

	it('logout and health answer anonymous requests', async () => {
		expect((await app.request('/health')).status).toBe(200);
		const res = await app.request('/auth/logout', { method: 'POST', headers: { origin: 'http://localhost:7777' } });
		expect(res.status).toBe(204);
	});

	it('every allowlisted public route exists', () => {
		for (const r of PUBLIC) expect(routes).toContain(r);
	});
});
