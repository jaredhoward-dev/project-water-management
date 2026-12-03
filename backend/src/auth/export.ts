// The data-subject export, "download my data" (GET /auth/me/export; plan.md
// Phase 7; docs/security.md § Personal information (POPIA); docs/api.md §
// Auth). One JSON document with what the app keeps about the signed-in
// person: their account, memberships, farm links with the figures and
// registered volumes of those farms, and the rows keyed to them that RLS hides
// (the audit log, invites to their address, notes, sign-offs, alert and report
// choices) through app_subject_export (054_subject_export.sql), which reads
// only the caller's own rows. Never a secret: no password hash, token hash,
// unsubscribe nonce or API key material.
import type { FarmProjection, NoticeText } from '@water-management/engine';
import { withoutAllocationIdentifiers } from '../allocations/viewerUnits.js';
import type { Db } from '../db/tx.js';
import { withUser } from '../db/tx.js';
import { currentFor, farmerProjection } from '../farms/view.js';
import { ApiError } from '../http/errors.js';
import { withoutFarmFigures } from '../publish/decision.js';

/** The document's shape version; bump it when a section changes shape. */
export const SUBJECT_EXPORT_VERSION = 1;
/** One export a minute per account (app_user.data_exported_at, across Lambda instances). */
export const EXPORT_COOLDOWN_SECONDS = 60;

/**
 * Every app_user column, exported or deliberately left out. The completeness
 * guard (export.db.test.ts) fails when a new column is in neither list.
 */
export const APP_USER_EXPORTED = [
	'id',
	'email',
	'display_name',
	'created_at',
	'email_verified_at',
	'sessions_revoked_at',
	'locale',
	'volume_unit',
	'data_exported_at',
	// SES reported a bounce or complaint for the address (057): alert emails paused.
	'mail_suppressed_at',
	'mail_suppressed_reason',
	'mail_resumed_at',
	// The terms and privacy notice this account accepted, and when (087).
	'terms_version',
	'terms_accepted_at',
	// The farm view notice this account acknowledged, and when (093).
	'farm_notice_version',
	'farm_notice_accepted_at'
] as const;
export const APP_USER_EXCLUDED: Record<string, string> = {
	password_hash: 'a secret (Argon2id hash of the password; bcrypt for an account not signed in since 2026-10)'
};

/**
 * Every foreign key to app_user, and where its rows are in the export or why
 * they are not. The completeness guard (export.db.test.ts) fails when a new
 * one isn't listed, so a new table that points at a person can't ship without
 * a decision, the same way catalogue.db.test.ts's APP_USER_ON_DELETE
 * classifies what deletion does. "Made by" columns on the project's own
 * records are left out: the row is the project's, the person is named only as
 * its maker, and the act itself is in auditEvents.
 *
 * A section is a top-level key of the export, or a dotted path into one
 * (`billing.renewalNotices`): an array of the rows, or, for a table with one
 * row per person (`billing.account`), that row as an object.
 */
export const USER_FK_COVERAGE: Record<string, { section: string } | { excluded: string }> = {
	'account_mail_quota.user_id': { excluded: 'a count of reset / verification emails for the daily cap, a day at most' },
	'alert_delivery.user_id': { section: 'alertDeliveries' },
	// Their "Was this useful?" answers and comments, and the unanswered links (151_alert_feedback).
	'alert_feedback.user_id': { section: 'alertFeedback' },
	'alert_rule.created_by': { excluded: 'the project’s alert rule; its maker only' },
	'alert_subscription.user_id': { section: 'alertSubscriptions' },
	'allocation_source.imported_by': { excluded: 'the project’s import record; the import is audited' },
	// The Map tab (152_catchment_map): the project's features and imports; who made them is only a pointer, and map.* audit events are exported.
	'geo_source.imported_by': { excluded: 'the project’s map import record; map.imported is in auditEvents' },
	'map_feature.created_by': { excluded: 'the project’s map feature; its maker only, and map.feature_created is in auditEvents' },
	// A catchment the DEM proposed (175_delineation): the project's record; map.delineation_* audit events are exported.
	// The per-account cap on elevation-model work (184_dem_attempt): a count, gone after a day.
	'dem_attempt.user_id': { excluded: 'a count of elevation-model requests for the hourly cap, a day at most' },
	'delineation_proposal.created_by': { excluded: 'the project’s delineation proposal; its maker only, and map.delineation_proposed is in auditEvents' },
	'delineation_proposal.decided_by': { excluded: 'the project’s delineation proposal; who decided it only, and map.delineation_accepted / _rejected are in auditEvents' },
	// A click delineated on the worker (191_delineation_request): the project's record; the proposal it made is audited as theirs.
	'delineation_request.created_by': { excluded: 'the project’s delineation request; who queued it only, and map.delineation_proposed is in auditEvents' },
	// A model proposed from the map (178_start_proposal): the project's record; map.start_* audit events are exported.
	'start_proposal.created_by': { excluded: 'the project’s start-from-the-map proposal; its maker only, and map.start_proposed is in auditEvents' },
	'start_proposal.decided_by': { excluded: 'the project’s start-from-the-map proposal; who decided it only, and map.start_applied / _discarded are in auditEvents' },
	// The assistant (262_assistant_usage): the person's tokens and messages per project and month; the hourly count is a cap's only.
	'assistant_usage.user_id': { section: 'assistantUsage' },
	// 336: the person's assistant messages and dollars per billing account and UTC day (the Free day's cap).
	'assistant_day_usage.user_id': { section: 'assistantDays' },
	'assistant_rate.user_id': { excluded: 'a count of assistant messages for the hourly cap, an hour at most' },
	// 264: settled into assistantUsage when the turn ends, or charged there in full when it expires.
	'assistant_reservation.user_id': { excluded: 'a running turn’s reserved budget, minutes at most; settled into assistantUsage' },
	'api_key.created_by': { excluded: 'the project’s key; api_key.created is in auditEvents; never key material' },
	'api_key.revoked_by': { excluded: 'the project’s key; api_key.revoked is in auditEvents' },
	'audit_event.actor_user_id': { section: 'auditEvents' },
	// Who acts for a project's responsible authority (229_authority_delegates): the person's own proposals and confirmations.
	'authority_delegate.user_id': { section: 'authorityDelegations' },
	'authority_delegate.proposed_by': { excluded: 'someone else the person proposed to act for the authority; authority.proposed is in auditEvents' },
	'authority_delegate.confirmed_by': { excluded: 'someone else the person confirmed as acting for the authority; authority.confirmed is in auditEvents' },
	'data_feed.acting_user_id': { excluded: 'the project’s feed configuration; feed.configured is in auditEvents' },
	'data_feed.created_by': { excluded: 'the project’s feed configuration; feed.configured is in auditEvents' },
	// A station API feed's key (321): who last saved it only; feed.configured (credential: saved / replaced / cleared) is in auditEvents.
	'data_feed_credential.updated_by': { excluded: 'the project’s feed key, sealed to the fetcher; who saved it only, and feed.configured is in auditEvents; never key material' },
	// An evidence pack (112_evidence_pack): who drafted and issued it is in the audit events (pack.drafted, pack.issued), exported with them.
	'evidence_pack.created_by': { excluded: 'the project’s evidence pack; its maker only, and the drafting is an exported audit event' },
	'evidence_pack.issued_by': { excluded: 'the project’s evidence pack; its issuer only, and the issue is an exported audit event' },
	// A pending change of address (347): the new address they typed and when the link lapses, never the link's hash.
	'email_change.user_id': { section: 'pendingEmailChange' },
	'email_token.user_id': { excluded: 'secrets (verify / reset token hashes), a week at most' },
	// The "known engine bug" emails sent to the person as an owner (153_erratum_notices), 30 days.
	'erratum_notice.user_id': { section: 'erratumNotices' },
	'farm_link.added_by': { excluded: 'links the person made for others; farmer.linked is in auditEvents' },
	'invite.invited_by': { excluded: 'invites the person sent (another person’s address); invite.sent is in auditEvents' },
	'job.acting_user_id': { excluded: 'operational queue rows, 30 days; what they change is audited' },
	'model_revision.created_by': { excluded: 'the project’s model history; its maker only' },
	'model_run.created_by': { excluded: 'the project’s run (evidence); run.created is in auditEvents' },
	'model_run.notes_updated_by': { excluded: 'the project’s run note; its last editor only' },
	'note.author_id': { section: 'notes' },
	'note.deleted_by': { excluded: 'notes the person hid; note.deleted is in auditEvents' },
	// Their own earlier texts of a scenario note, under that note (115_scenario_share_notes).
	'note_revision.edited_by': { section: 'notes' },
	// The "pack issued" / "pack withdrawn" emails sent to the person (133_pack_notices), 30 days.
	'pack_notice.user_id': { section: 'packNotices' },
	'project.created_by': { excluded: 'the project itself; the membership is in projectMemberships' },
	'outlook_publication.ended_by': { excluded: 'the project’s outlook publication to farmers; outlook.unpublished is in auditEvents' },
	'outlook_publication.published_by': { excluded: 'the project’s outlook publication to farmers; outlook.published is in auditEvents' },
	'project_import.imported_by': { excluded: 'the project’s import report; its maker only' },
	'project_member.user_id': { section: 'projectMemberships' },
	'render_token.user_id': { excluded: 'secrets (single-use render tokens), 5 minutes' },
	'report.requested_by': { excluded: 'operational report rows, 8 days' },
	'report_schedule.acting_user_id': { excluded: 'the project’s schedule; report_schedule.configured is in auditEvents' },
	'report_schedule.created_by': { excluded: 'the project’s schedule; report_schedule.configured is in auditEvents' },
	'report_schedule_recipient.user_id': { section: 'reportSubscriptions' },
	'revoked_session.user_id': { excluded: 'ids of sessions the person signed out, no other data; kept until the token would have expired, 7 days at most' },
	'run_nomination.nominated_by': { excluded: 'the project’s evidence nomination; its maker only' },
	'run_publication.endorsed_by': { excluded: 'the responsible authority’s endorsement of a published baseline; publication.endorsed is in auditEvents' },
	'run_publication.published_by': { excluded: 'the project’s publication; publication.published is in auditEvents' },
	'run_publication.updated_by': { excluded: 'the project’s publication; its last editor only' },
	'run_uncertainty.created_by': { excluded: 'the project’s ensemble; its maker only' },
	'scenario.decided_by': { excluded: 'the project’s application decision; its assessor only' },
	// What followed a decision (228_decision_events): the project's record; scenario.appeal_recorded is in auditEvents.
	'decision_event.recorded_by': { excluded: 'the project’s record of an appeal on a decision; who recorded it only, and scenario.appeal_recorded is in auditEvents' },
	// The scenarios the person owns (396): their licence applications and modelling scenarios, as metadata (never the ops).
	'scenario.owner_user_id': { section: 'scenarios' },
	'scenario_member.added_by': { excluded: 'people the person added to a scenario; its maker only' },
	'assessment.created_by': { excluded: 'the project’s cumulative assessment; who asked only' },
	'scenario_sweep.created_by': { excluded: 'the project’s scenario sweep; its maker only' },
	'auto_calibration.created_by': { excluded: 'the project’s run of its calibration rules; who asked only' },
	'auto_calibration.applied_by': { excluded: 'the project’s run of its calibration rules; who applied its fit only' },
	'seasonal_outlook.created_by': { excluded: 'the project’s seasonal outlook; its maker only' },
	'series_revision.created_by': { excluded: 'the project’s series history; its maker only' },
	'share_link.created_by': { excluded: 'the project’s share link; share_link.created is in auditEvents; never the token' },
	'share_link.revoked_by': { excluded: 'the project’s share link; share_link.revoked is in auditEvents' },
	'signoff.user_id': { section: 'signoffs' },
	// The host's checks of the person's professional registration, recorded by a project owner (167_signers): own rows under RLS.
	'registration_check.user_id': { section: 'registrationChecks' },
	'registration_check.recorded_by': { excluded: 'a check this owner recorded of another member’s registration; it is that member’s, and registration.checked is in auditEvents' },
	// The person's own billing account (323_billing, issue #641): with its subscriptions and monthly counters. A team's is the team's.
	'billing_account.user_id': { section: 'billing.account' },
	// The annual renewal notices sent to them (329, CPA s14): in billing, beside the subscription each is about.
	'renewal_notice.user_id': { section: 'billing.renewalNotices' },
	// When their first manual run was saved (407, the activation metric's record; owner only, read by a definer reader).
	'first_manual_run.user_id': { section: 'firstManualRun' },
	// The plan emails sent to them (346): grace started, pause landed, trial ending; a team's admins get theirs too.
	'billing_notice.user_id': { section: 'billing.planNotices' },
	'team.created_by': { excluded: 'the team itself; the membership is in teamMemberships' },
	'team_member.user_id': { section: 'teamMemberships' },
	// The person's own display preferences (083): the workspace sections they hid.
	'user_preferences.user_id': { section: 'preferences' },
	// Two-step sign-in (150, issue #282): whether it is on and since when, never the secret.
	'user_totp.user_id': { section: 'twoStepSignIn' },
	'user_recovery_code.user_id': { excluded: 'secrets (recovery code hashes); how many are left is in twoStepSignIn' },
	'mfa_throttle.user_id': { excluded: 'a count of wrong two-step sign-in codes for the lockout, a day at most' },
	// Codes by email (206): whether they are on and since when; never the code (a keyed hash, 10 minutes) or the send log.
	'user_email_otp.user_id': { section: 'twoStepEmail' },
	'mfa_email_code.user_id': { excluded: 'secrets (the live emailed code, as a keyed hash, 10 minutes, then cleared)' },
	'mfa_email_send.user_id': { excluded: 'when codes were emailed, for the send limits, a day at most' },
	'account_security_event.user_id': { section: 'securityEvents' },
	// Recovering a lost second factor (205): when each reset was asked for, confirmed, ended and why; never a token hash.
	'mfa_reset.user_id': { section: 'twoStepSignInResets' },
	'mfa_reset_quota.user_id': { excluded: 'when the person asked for a reset, counted for the daily cap only; gone after a day (the request itself is in twoStepSignInResets)' },
	'yield_result.created_by': { excluded: 'the project’s yield result; its maker only' },
	// § 8 of an evidence report (280): the project's result, as yield_result.
	'future_yield.created_by': { excluded: 'the project’s future yield result; its maker only' },
	'climate_factors.created_by': { excluded: 'the project’s climate change factors; their maker only' }
};

/**
 * Every column that points at a person through a composite key to
 * project_member or team_member ((project_id, user_id)), which the
 * USER_FK_COVERAGE query can't see. The same guard (export.db.test.ts) fails
 * when a new one isn't listed.
 */
export const MEMBER_FK_COVERAGE: Record<string, { section: string } | { excluded: string }> = {
	'farm_link.user_id': { section: 'farms' },
	// The scenarios (licence applications) the person was added to as a co-worker (115).
	'scenario_member.user_id': { section: 'scenarioMemberships' }
};

/**
 * Every column that can hold a person with no foreign key to app_user,
 * project_member or team_member, so neither list above sees it: an address
 * typed as text, an id in an array or a jsonb subject, a name copied as
 * written. The same guard (export.db.test.ts) finds them by name and type
 * (an email, actor, subject, recipient, author, owner, holder, signer,
 * contact, phone, ip, address, postal or member word; a `_by` or `_to`
 * ending; a user id or display; a full, register or display name; an inet or
 * citext type) and fails when a new one isn't listed. A jsonb column under
 * another name (a snapshot of settings, a manifest) is beyond any name test:
 * personal-data.security.db.test.ts's deletion scan is what finds those.
 */
export const PERSON_COLUMN_COVERAGE: Record<string, { section: string } | { excluded: string }> = {
	'allocation_holder.user_display': {
		excluded: 'the registered user’s name as the project’s allocation register gives it, linked to no account; a linked farm’s volumes carry it (farms[].allocations, holderName)'
	},
	'audit_event.actor_api_key_id': { excluded: 'the project API key that acted, not a person; who made the key is api_key.created_by' },
	'audit_event.actor_label': { section: 'auditEvents' },
	// The events about the person (subject.userId, a note's authorId), beside the ones they made.
	'audit_event.subject': { section: 'auditEvents' },
	// Billing's operational logs stay out of the export (the operator's decision, issue #953; security.md § Personal information).
	'billing_conflict.resolved_by': {
		excluded: 'the operator’s staff member who resolved a price conflict by hand, or `event` (406): the operator’s own audit trail, owner-only, never the customer’s'
	},
	'billing_grant_log.granted_by': { section: 'billing.grants' },
	'email_change.new_email': { section: 'pendingEmailChange' },
	'erasure_log.subject_id': { excluded: 'written only once the account is deleted, so there is no one left to export it to' },
	'invite.email': { section: 'invites' },
	'login_device_throttle.email': { excluded: 'sign-in attempts keyed by the typed address, linked to no account and maybe a stranger’s; a count, a day at most' },
	'login_throttle.email': { excluded: 'sign-in attempts keyed by the typed address, linked to no account and maybe a stranger’s; a count, a day at most' },
	'registration_check.register_name': { section: 'registrationChecks' },
	'report.email_to': {
		excluded: 'who a report was emailed to, chosen by its requester: operational rows, 8 days; the requester’s act is a report.* audit event, and a schedule’s recipients are in reportSubscriptions'
	},
	'reverse_trial_claim.email_hash': { section: 'reverseTrialClaim' },
	'run_allocation_holder.holder': { excluded: 'a salted pseudonym of a registered user’s name frozen with a run to count holders (219), linked to no account' },
	// The application's notice details (166): where written objections go, as the applicant typed it (415).
	'scenario.objection_address': { section: 'scenarios' },
	'seasonal_outlook_member.member': { excluded: 'not a person: the engine’s outlook member, one analogue season of the outlook (063)' },
	'signoff.full_name': { section: 'signoffs' },
	'team.privacy_contact_email': { excluded: 'the team’s privacy contact (168), the organisation’s, linked to no account; shown to its members' },
	'team.privacy_contact_name': { excluded: 'the team’s privacy contact (168), the organisation’s, linked to no account; shown to its members' },
	'team.privacy_contact_postal': { excluded: 'the team’s privacy contact (168), the organisation’s, linked to no account; shown to its members' }
};

/** The RLS-hidden sections, as app_subject_export returns them (054_subject_export.sql). */
interface DefinerSections {
	auditEvents: unknown[];
	auditEventsTruncated: boolean;
	invites: unknown[];
	notes: unknown[];
	signoffs: unknown[];
	alertSubscriptions: unknown[];
	reportSubscriptions: unknown[];
}

interface FarmLinkRow {
	projectId: string;
	projectName: string | null;
	nodeId: string;
	farmName: string | null;
	linkedAt: Date;
	linkedBy: string | null;
}

/** A linked farm: the link, its registered volumes, and its current published figures as the farm page shows them. */
async function farmSection(db: Db, link: FarmLinkRow) {
	const { rows: allocations } = await db.query(
		`SELECT a.id, h.user_display AS "holderName", a.registration_no AS "registrationNo", a.property_ref AS "propertyRef",
			a.authorisation, a.purpose, a.water_source AS "waterSource", a.volume_m3_year AS "volumeM3Year",
			a.storage_m3 AS "storageM3", a.irrigated_area_ha AS "irrigatedAreaHa", a.valid_from::text AS "validFrom", a.valid_to::text AS "validTo", a.reference,
			a.months::int[] AS months, a.max_rate_m3s AS "maxRateM3s", a.conditions, a.water_use AS "waterUse",
			a.created_at AS "createdAt", a.updated_at AS "updatedAt"
		 FROM allocation a LEFT JOIN allocation_holder h ON h.allocation_id = a.id
		 WHERE a.project_id = $1 AND a.node_id = $2
		 ORDER BY a.registration_no, a.id`,
		[link.projectId, link.nodeId]
	);
	const cur = await currentFor(db, link.projectId, link.nodeId);
	let publication: {
		publishedAt: string;
		restriction: { level: string; pct: number | null; notice: NoticeText };
		nextExpectedOn: string | null;
		figures: FarmProjection;
	} | null = null;
	if (cur?.view) {
		publication = {
			publishedAt: cur.published_at.toISOString(),
			restriction: {
				level: cur.restriction_level,
				pct: cur.restriction_pct === null ? null : Number(cur.restriction_pct),
				notice: cur.notice
			},
			nextExpectedOn: cur.next_expected_on,
			figures: await farmerProjection(db, link.projectId, link.nodeId, cur.view, cur.catchment_view)
		};
	}
	return { ...link, allocations, publication };
}

/** Seconds until this account may export again, or 0 after stamping this export. Row-locked, so parallel requests queue. */
async function takeExport(db: Db, userId: string): Promise<number> {
	const { rows } = await db.query<{ wait: number }>(
		`SELECT coalesce(greatest(0, ceil(extract(epoch FROM data_exported_at + make_interval(secs => $2) - now()))), 0)::int AS wait
		 FROM app_user WHERE id = $1 FOR UPDATE`,
		[userId, EXPORT_COOLDOWN_SECONDS]
	);
	const wait = rows[0]?.wait ?? 0;
	if (wait === 0) await db.query('UPDATE app_user SET data_exported_at = now() WHERE id = $1', [userId]);
	return wait;
}

export class ExportThrottled extends Error {
	constructor(readonly retryAfter: number) {
		super('throttled');
	}
}

/** The whole document for `userId`, read as that user (RLS) plus app_subject_export for the rows RLS hides. */
export async function buildSubjectExport(userId: string, now = new Date()) {
	return withUser(userId, async (db) => {
		const wait = await takeExport(db, userId);
		if (wait > 0) throw new ExportThrottled(wait);
		const { rows: acct } = await db.query(
			`SELECT id, email, display_name AS "displayName", created_at AS "createdAt", email_verified_at AS "emailVerifiedAt",
				sessions_revoked_at AS "sessionsRevokedAt", locale, volume_unit AS "volumeUnit", data_exported_at AS "dataExportedAt",
				mail_suppressed_at AS "mailSuppressedAt", mail_suppressed_reason AS "mailSuppressedReason", mail_resumed_at AS "mailResumedAt",
				terms_version AS "termsVersion", terms_accepted_at AS "termsAcceptedAt",
				farm_notice_version AS "farmNoticeVersion", farm_notice_accepted_at AS "farmNoticeAcceptedAt"
			 FROM app_user WHERE id = $1`,
			[userId]
		);
		if (!acct[0]) throw ApiError.coded(401, 'not_signed_in', 'not signed in');
		const { rows: projectMemberships } = await db.query(
			`SELECT m.project_id AS "projectId", p.name AS "projectName", m.role, app_acts_for_authority(m.project_id) AS "actsForAuthority", m.added_at AS "addedAt", m.party, m.specialist
			 FROM project_member m LEFT JOIN project p ON p.id = m.project_id
			 WHERE m.user_id = $1 ORDER BY m.added_at, m.project_id`,
			[userId]
		);
		// 229: where the person is proposed or confirmed to act for the authority (a team editor's too, with no membership row).
		const { rows: authorityDelegations } = await db.query(
			`SELECT d.project_id AS "projectId", p.name AS "projectName", CASE WHEN d.confirmed_at IS NULL THEN 'proposed' ELSE 'confirmed' END AS status,
				d.proposed_at AS "proposedAt", d.confirmed_at AS "confirmedAt", d.confirmed_via AS "confirmedVia",
				-- The letter or reference the confirmation rests on (229), as members read it on the delegates list.
				d.confirmation_note AS reference
			 FROM authority_delegate d LEFT JOIN project p ON p.id = d.project_id
			 WHERE d.user_id = $1 ORDER BY d.proposed_at, d.project_id`,
			[userId]
		);
		const { rows: teamMemberships } = await db.query(
			`SELECT tm.team_id AS "teamId", t.name AS "teamName", tm.role, tm.added_at AS "addedAt"
			 FROM team_member tm LEFT JOIN team t ON t.id = tm.team_id
			 WHERE tm.user_id = $1 ORDER BY tm.added_at, tm.team_id`,
			[userId]
		);
		const { rows: links } = await db.query<FarmLinkRow>(
			`SELECT fl.project_id AS "projectId", p.name AS "projectName", fl.node_id AS "nodeId", n.name AS "farmName",
				fl.added_at AS "linkedAt", a.display_name AS "linkedBy"
			 FROM farm_link fl
			 LEFT JOIN project p ON p.id = fl.project_id
			 LEFT JOIN node n ON n.id = fl.node_id
			 LEFT JOIN app_user a ON a.id = fl.added_by
			 WHERE fl.user_id = $1 ORDER BY p.name, n.name, fl.node_id`,
			[userId]
		);
		const farms = [];
		for (const link of links) farms.push(await farmSection(db, link));
		// The scenarios they were added to (scenario_member) and the ones they own (their applications, and modelling
		// scenarios as metadata): definer readers of the caller's own rows (396), since RLS hides an applicant's own draft once
		// their role drops below contributor or they leave the project, while the row stands.
		const { rows: memberships } = await db.query<{ m: unknown[] }>('SELECT app_subject_scenario_memberships() AS m');
		const scenarioMemberships = memberships[0]?.m ?? [];
		const { rows: owned } = await db.query<{ s: unknown[] }>('SELECT app_subject_scenarios() AS s');
		const scenarios = owned[0]?.s ?? [];
		// That their current address had the reverse trial (342): the claim's hash and when, or null. Owner-only table, so a
		// definer reader that hashes the caller's own canonical address (396); a claim under an earlier address isn't theirs to find.
		const { rows: trial } = await db.query<{ c: unknown }>('SELECT app_subject_reverse_trial() AS c');
		const reverseTrialClaim = trial[0]?.c ?? null;
		// When their first manual run was saved (407): owner-only table, so a definer reader of the caller's own row; or null.
		const { rows: firstRun } = await db.query<{ f: unknown }>('SELECT app_subject_first_manual_run() AS f');
		const firstManualRun = firstRun[0]?.f ?? null;
		// A pending change of address (347): own row only under RLS; never the link's hash.
		const { rows: emailChange } = await db.query(
			`SELECT new_email AS "newEmail", created_at AS "createdAt", expires_at AS "expiresAt" FROM email_change WHERE user_id = $1`,
			[userId]
		);
		const { rows: alertDeliveries } = await db.query(
			// mode: their choice when it was queued; via: how it went out (the choice at send time wins, 370, issue #890).
			`SELECT d.project_id AS "projectId", e.kind, d.mode, d.status, d.via, d.created_at AS "createdAt", d.sent_at AS "sentAt"
			 FROM alert_delivery d LEFT JOIN alert_event e ON e.id = d.event_id
			 WHERE d.user_id = $1 ORDER BY d.created_at DESC`,
			[userId]
		);
		// Their own "Was this useful?" rows (151): never the token's hash or nonce.
		const { rows: alertFeedback } = await db.query(
			`SELECT project_id AS "projectId", kind, sent_at AS "sentAt", useful, comment, answered_at AS "answeredAt"
			 FROM alert_feedback WHERE user_id = $1 ORDER BY sent_at DESC, id`,
			[userId]
		);
		// Own rows only under RLS (133): the evidence pack emails sent to them.
		const { rows: packNotices } = await db.query(
			`SELECT project_id AS "projectId", pack_id AS "packId", event, status, created_at AS "createdAt", sent_at AS "sentAt"
			 FROM pack_notice WHERE user_id = $1 ORDER BY created_at DESC, pack_id, event`,
			[userId]
		);
		// Own rows only under RLS (153): the known-engine-bug emails sent to them.
		const { rows: erratumNotices } = await db.query(
			`SELECT project_id AS "projectId", erratum_id AS "erratumId", status, created_at AS "createdAt", sent_at AS "sentAt"
			 FROM erratum_notice WHERE user_id = $1 ORDER BY created_at DESC, erratum_id, project_id`,
			[userId]
		);
		// Own row only under RLS (083): one row, or none when they never saved any.
		const { rows: prefs } = await db.query(
			`SELECT preferences, updated_at AS "updatedAt" FROM user_preferences WHERE user_id = $1`,
			[userId]
		);
		// The assistant's usage counters (262): own rows only under RLS. Counts only; no chat text is ever kept.
		const { rows: assistantUsage } = await db.query(
			`SELECT project_id AS "projectId", to_char(month, 'YYYY-MM') AS month, input_tokens::float8 AS "inputTokens",
				output_tokens::float8 AS "outputTokens", cache_read_tokens::float8 AS "cacheReadTokens",
				cache_write_tokens::float8 AS "cacheWriteTokens", cost_usd_micros::float8 AS "costUsdMicros",
				unpriced_turns AS "unpricedTurns", messages, updated_at AS "updatedAt"
			 FROM assistant_usage WHERE user_id = $1 ORDER BY month DESC, project_id`,
			[userId]
		);
		// Their assistant days (336_assistant_dollar_caps): messages and dollars per billing account and UTC day; own rows under RLS.
		const { rows: assistantDays } = await db.query(
			`SELECT billing_account_id AS "billingAccountId", day::text AS day, messages, cost_usd_micros::float8 AS "costUsdMicros", updated_at AS "updatedAt"
			 FROM assistant_day_usage WHERE user_id = $1 ORDER BY day DESC, billing_account_id`,
			[userId]
		);
		// Their own billing account (323_billing; kind 'user', never a team's), its subscriptions and its monthly counters: own rows under RLS.
		// null when they never needed one.
		const { rows: billingAccount } = await db.query<{ id: string }>(
			`SELECT id, kind, projects_created AS "projectsCreated", external_customer_ref AS "externalCustomerRef", created_at AS "createdAt" FROM billing_account WHERE user_id = $1`,
			[userId]
		);
		const billingId = billingAccount[0]?.id ?? null;
		const { rows: subscriptions } = await db.query(
			`SELECT plan_code AS "planCode", status, seats, period_start AS "periodStart", period_end AS "periodEnd", trial_end AS "trialEnd",
				cancel_at_period_end AS "cancelAtPeriodEnd", billing_interval AS "interval", provider, external_ref AS "externalRef", created_at AS "createdAt"
			 FROM subscription WHERE billing_account_id = $1 ORDER BY created_at DESC, id`,
			[billingId]
		);
		const { rows: usageCounters } = await db.query(
			`SELECT kind, to_char(month, 'YYYY-MM') AS month, qty::float8 AS qty FROM usage_counter WHERE billing_account_id = $1 ORDER BY month DESC, kind`,
			[billingId]
		);
		const { rows: renewalNotices } = await db.query(
			`SELECT period_end AS "periodEnd", status, sent_at AS "sentAt", created_at AS "createdAt"
			 FROM renewal_notice WHERE user_id = $1 ORDER BY period_end DESC`,
			[userId]
		);
		// The plan emails sent to them (346), whichever account each was about (theirs, or a team's they administer).
		const { rows: planNotices } = await db.query(
			`SELECT kind, about, status, sent_at AS "sentAt", created_at AS "createdAt"
			 FROM billing_notice WHERE user_id = $1 ORDER BY created_at DESC, kind`,
			[userId]
		);
		// The staff grants of their plan (330): what was granted, until when, why and by whom, as the account reads it.
		const { rows: grants } = await db.query(
			`SELECT action, plan_code AS "planCode", until, reason, granted_by AS "grantedBy", created_at AS "createdAt"
			 FROM billing_grant_log WHERE billing_account_id = $1 ORDER BY created_at DESC, id`,
			[billingId]
		);
		// A notice is keyed to the person, not the account, so it is exported even if the account were gone.
		const billing =
			billingAccount[0] || renewalNotices.length || planNotices.length
				? { account: billingAccount[0] ?? null, subscriptions, usageCounters, renewalNotices, planNotices, grants }
				: null;
		// Two-step sign-in (150): own rows only under RLS. The authenticator's state, never its sealed secret or the code hashes.
		const { rows: twoStepSignIn } = await db.query(
			`SELECT t.created_at AS "createdAt", t.confirmed_at AS "confirmedAt",
				(SELECT count(*)::int FROM user_recovery_code r WHERE r.user_id = t.user_id) AS "recoveryCodesLeft"
			 FROM user_totp t WHERE t.user_id = $1`,
			[userId]
		);
		// Codes by email (206): own row only under RLS. Whether they are on, never the code.
		const { rows: twoStepEmail } = await db.query(
			`SELECT e.created_at AS "createdAt", e.confirmed_at AS "confirmedAt",
				(SELECT count(*)::int FROM user_recovery_code r WHERE r.user_id = e.user_id) AS "recoveryCodesLeft"
			 FROM user_email_otp e WHERE e.user_id = $1`,
			[userId]
		);
		const { rows: securityEvents } = await db.query(
			`SELECT kind, created_at AS "createdAt" FROM account_security_event WHERE user_id = $1 ORDER BY created_at DESC, id DESC`,
			[userId]
		);
		// Resets of a lost second factor (205): own rows under RLS, without the confirmation link's hash.
		const { rows: twoStepSignInResets } = await db.query(
			`SELECT requested_at AS "requestedAt", confirmed_at AS "confirmedAt", effective_at AS "effectiveAt", ended_at AS "endedAt", end_reason AS "endReason"
			 FROM mfa_reset WHERE user_id = $1 ORDER BY requested_at DESC, id`,
			[userId]
		);
		// The registration checks the host recorded (167_signers): own rows under RLS.
		const { rows: registrationChecks } = await db.query(
			`SELECT project_id AS "projectId", registration_body AS "registrationBody", registration_category AS "registrationCategory", registration_no AS "registrationNo",
				register_name AS "registerName", outcome, checked_by_org AS "checkedByOrg", checked_at AS "checkedAt", note, recorded_at AS "recordedAt"
			 FROM registration_check WHERE user_id = $1 ORDER BY checked_at DESC, id DESC`,
			[userId]
		);
		// How each of their public comments was posted (a share link or as a member) and whether they agreed to the
		// applicant's register (166): app_subject_participation, since a link participant reads no note under RLS.
		const { rows: participation } = await db.query<{ p: unknown[] }>('SELECT app_subject_participation() AS p');
		const { rows: hidden } = await db.query<{ doc: DefinerSections | null }>('SELECT app_subject_export() AS doc');
		const rest = hidden[0]?.doc;
		if (!rest) throw ApiError.coded(401, 'not_signed_in', 'not signed in');
		return {
			format: 'water-management.subject-export',
			version: SUBJECT_EXPORT_VERSION,
			exportedAt: now.toISOString(),
			account: acct[0],
			pendingEmailChange: emailChange[0] ?? null,
			projectMemberships,
			authorityDelegations,
			teamMemberships,
			scenarioMemberships,
			scenarios,
			farms,
			notes: rest.notes,
			publicComments: participation[0]?.p ?? [],
			signoffs: rest.signoffs,
			registrationChecks,
			invites: rest.invites,
			alertSubscriptions: rest.alertSubscriptions,
			alertDeliveries,
			alertFeedback,
			packNotices,
			erratumNotices,
			preferences: prefs,
			assistantUsage,
			assistantDays,
			billing,
			reverseTrialClaim,
			firstManualRun,
			twoStepSignIn,
			twoStepSignInResets,
			twoStepEmail,
			securityEvents,
			reportSubscriptions: rest.reportSubscriptions,
			// Without a publication's per-farm figures (the decision log, issue #119): the project's figures about others' farms.
			// And without an allocation's registration number and volume (190): the registered user's, not this person's.
			auditEvents: rest.auditEvents.map((e) => withoutAllocationIdentifiers(withoutFarmFigures(e))),
			auditEventsTruncated: rest.auditEventsTruncated
		};
	});
}
