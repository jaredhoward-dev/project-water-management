// One tick of the queue: purge old jobs, reports, alerts, lapsed invites, deleted
// notes' text, the erasure log's and the billing webhook's old entries, queue the data feeds
// (feeds/schedule.ts), report schedules (reports/schedule.ts) and scheduled
// alert checks (app_alert_schedule) that are due (after bringing the CHIRPS
// cell cache up to our copy's revisions, handlers/mirror-tick.ts, so the
// feeds queued read the days it marked), then claim and run due
// jobs one at a time until none are due (or, with waitDueMs, none comes due
// soon enough to wait for) or the time budget is spent, then
// send the alert mails those jobs queued (alerts/send.ts) and the evidence
// pack notices (evidence/notices.ts), and complete or remind the resets of a
// lost second factor (auth/mfaReset.ts), and send the annual renewal notices
// (billing/renewal.ts) and the owners' plan emails (billing/planNotices.ts). Every transport ends
// here: the local worker loop (worker.ts), `pnpm dev:jobs:tick`, the memory
// transport (tests), and the production worker Lambda (lambda-worker.ts).
import { sendAlerts, type SendResult } from '../alerts/send.js';
import { type Db, withoutUser, withUser } from '../db/tx.js';
import { type ErratumNoticeResult, purgeErratumNotices, sendErratumNotices, sweepErrata } from '../errata/notices.js';
import { type NoticeResult, purgePackNotices, sendPackNotices } from '../evidence/notices.js';
import { type ScheduleResult, scheduleDueFeeds } from '../feeds/schedule.js';
import { ApiError } from '../http/errors.js';
import { purgeInvites } from '../invites/invites.js';
import { type LicenceRecordResult, sendLicenceRecordNotices } from '../licence/record.js';
import { safeError, stackFrames } from '../logging/safeError.js';
import { rank, requireRole } from '../projects/access.js';
import { erasePendingReportPdfs, type ReportPdfErasureResult } from '../reports/erasure.js';
import { purgeReports, type ReportScheduleResult, scheduleDueReports } from '../reports/schedule.js';
import { describeFailure, JOB_ERROR_MAX, JobError, JobRelease, JOB_CANCELLED, LeaseLostError, SUPERSEDED_NOTE } from './errors.js';
import { handlers as builtInHandlers } from './handlers/index.js';
import { claimJobs, type DeadReason, type ReapedJob, reapExpiredJobs, finishJob, finishJobOutcome, type JobStatus, nextJobDueSeconds, purgeJobs, queueStats, type QueueStats } from './queue.js';
import type { ClaimedJob, HandlerRegistry, JobHandler } from './registry.js';
import { logEvent } from '../logging/logEvent.js';
import { type MfaResetTickResult, runMfaResets } from '../auth/mfaReset.js';
import { type PlanNoticeResult, runPlanNotices } from '../billing/planNotices.js';
import { type RenewalNoticeResult, runRenewalNotices } from '../billing/renewal.js';
import { type MirrorTickResult, runMirrorTick } from './handlers/mirror-tick.js';
import { type DwsTickResult, runDwsTick } from '../feeds/gaugeRecordLoad.js';
import { type DamsTickResult, runDamsTick } from '../dams/observed/tick.js';
import { type EtTickResult, runEtTick } from '../water-use/observed/tick.js';
import { DUNNING_GRACE_DAYS } from '@water-management/engine/plans';

/** Default lease: longer than any job may run (the worker Lambda's timeout is 300 s). */
export const DEFAULT_LEASE_SECONDS = 360;

export type JobOutcome = Extract<JobStatus, 'done' | 'failed' | 'dead'> | 'lost' | 'released';

/** Run one claimed job as its acting user and record the outcome. */
export async function runJob(job: ClaimedJob, registry: HandlerRegistry = builtInHandlers, deadline: number | null = null): Promise<JobOutcome> {
	const handler = registry[job.kind];
	try {
		if (!handler) throw new JobError(`no handler for "${job.kind}" jobs`, { retry: false });
		return await withUser(job.actingUserId, async (db) => {
			const refused = () => new JobError(`the user who queued this job no longer has the ${handler.role} role on the project`, { retry: false });
			const least = handler.alsoRole && rank[handler.alsoRole] < rank[handler.role] ? handler.alsoRole : handler.role;
			const role = await requireRole(db, job.projectId, least).catch((err) => {
				// Fail closed: whoever queued it can no longer do this. No retry.
				if (err instanceof ApiError) throw refused();
				throw err;
			});
			// Between alsoRole and role (an editor demoted to viewer, for a contributor's kind): refused too.
			if (rank[role] < rank[handler.role] && role !== handler.alsoRole) throw refused();
			const payload = handler.payload.parse(await readPayload(db, job.id));
			await handler.run({ db, job, payload, progress: (pct) => reportProgress(job, pct), deadline });
			// Same transaction as the work: both commit, or neither.
			if ((await finishJob(db, job, { ok: true })) !== 'done') throw new LeaseLostError();
			return 'done' as const;
		});
	} catch (err) {
		if (err instanceof LeaseLostError) {
			logEvent('warn', { event: 'job_lease_lost', jobId: job.id, kind: job.kind });
			return 'lost';
		}
		if (err instanceof JobRelease) {
			// Back to the queue, its attempt given back: too little time in this tick, nothing wrong with the job.
			let status: string | null;
			try {
				const { rows } = await withoutUser((db) =>
					db.query<{ status: string | null }>('SELECT app_release_job($1, $2, $3) AS status', [job.id, job.leaseToken, err.delaySeconds])
				);
				status = rows[0]?.status ?? null;
			} catch (e) {
				// A newer job with its key was queued while it ran: back to queued would be two pending jobs with one key
				// (job_dedupe_idx), and the throw took the rest of the tick with it, every time the job was claimed again.
				// The newer job does the same work, so this one is superseded, as a failure is (recordFailure).
				if (!isDedupeCollision(e)) throw e;
				const superseded = await supersede(job, err.message);
				if (superseded.status !== 'dead') return 'lost';
				await afterDead(job, handler, superseded.deadReason);
				return 'dead';
			}
			if (status === 'dead') {
				// Someone cancelled it while it ran: not handed back to run again only to stop at its next progress
				// report, but dead as cancelled (394 app_release_job).
				await afterDead(job, handler, 'cancelled');
				return 'dead';
			}
			logEvent('info', { event: 'job_released', jobId: job.id, kind: job.kind, delaySeconds: err.delaySeconds });
			return status === 'queued' ? 'released' : 'lost';
		}
		const failure = describeFailure(err);
		// Name, code and stack frames only: an error's text can carry personal
		// data (a pg error's detail holds row values, SES's names the recipient).
		if (!failure.expected) logEvent('error', { event: 'job_failed', jobId: job.id, kind: job.kind, ...safeError(err), at: stackFrames(err) });
		const { status, deadReason } = await recordFailure(job, failure);
		if (status === 'dead') await afterDead(job, handler, deadReason);
		return status === 'failed' || status === 'dead' ? status : 'lost';
	}
}

/**
 * Log a job's death by its reason (394 job.dead_reason, as the database recorded it) and run what follows it. Only a
 * failure is a dead letter: `job_dead` (the alarm hook, infra/jobs.tf metric filter) and the owners' job_dead alert
 * check when the project has it on (never for a dead alert check). A cancel is what someone asked for, and a
 * superseded job's newer one does the work: logged as such, no alarm, no alert.
 */
async function afterDead(job: ClaimedJob, handler: JobHandler<unknown> | undefined, reason: DeadReason | null): Promise<void> {
	const fields = { jobId: job.id, projectId: job.projectId, kind: job.kind, attempts: job.attempts };
	if (reason === 'superseded') {
		logEvent('info', { event: 'job_superseded', ...fields });
		return;
	}
	if (reason === 'cancelled') {
		logEvent('info', { event: 'job_cancelled', ...fields });
	} else {
		logEvent('error', { event: 'job_dead', ...fields });
		if (job.kind !== 'alert_eval') await scheduleAlertCheck(job.projectId);
	}
	// What waited on it records its death (an assessment_yield job's assessment fails, 297).
	if (handler?.onDead) await afterDeath(job, handler);
}

/**
 * A job the reap killed after its lease ran out (421): logged by its reason as afterDead does, a failure being a dead
 * letter (job_dead, the owners' job_dead check). Its handler's onDead isn't run (no worker holds it, and its payload's
 * waiters are recorded by the tick's sweeps, 301 and 302).
 */
async function afterExpired(r: ReapedJob): Promise<void> {
	await afterDead({ id: r.id, projectId: r.projectId, kind: r.kind, attempts: r.attempts } as ClaimedJob, undefined, r.deadReason);
}

/** A dead job's handler's onDead, as the acting user, after the death is recorded; a failure is logged, never thrown. */
async function afterDeath(job: ClaimedJob, handler: JobHandler<unknown>): Promise<void> {
	try {
		await withUser(job.actingUserId, async (db) => {
			const parsed = handler.payload.safeParse(await readPayload(db, job.id).catch(() => null));
			if (parsed.success) await handler.onDead!({ db, job, payload: parsed.data });
		});
	} catch (err) {
		logEvent('error', { event: 'job_on_dead_failed', jobId: job.id, kind: job.kind, ...safeError(err) });
	}
}

/** The unique index that allows one pending (queued, or failed and waiting to retry) job per dedupe key (016_jobs.sql). */
const DEDUPE_INDEX = 'job_dedupe_idx';

/**
 * Record a failed attempt (app_finish_job_outcome, 394): dead as `cancelled` when the handler stopped for a cancel, or
 * when someone cancelled the job and the failure would retry (never back to the queue). A job with a dedupe key that
 * fails while a newer job with its key was queued (allowed while this one
 * ran: running isn't pending) can't go back to pending for a retry, as that
 * would be two pending jobs with one key, which the dedupe index refuses. The
 * newer job does the same work, so this one is finished as dead instead,
 * saying why, and `superseded`. Without this the finish threw, the job stayed
 * running until its lease ran out, and every claim of it threw again, taking
 * the rest of each tick with it.
 */
async function recordFailure(
	job: ClaimedJob,
	failure: { message: string; retry: boolean }
): Promise<{ status: JobStatus | null; deadReason: DeadReason | null }> {
	// A handler that stops because progress said it was cancelled throws JOB_CANCELLED (no retry).
	const deadReason: DeadReason = failure.message === JOB_CANCELLED ? 'cancelled' : 'failed';
	try {
		return await withoutUser((db) => finishJobOutcome(db, job, { ok: false, error: failure.message, retry: failure.retry, deadReason }));
	} catch (err) {
		if (!failure.retry || !isDedupeCollision(err)) throw err;
	}
	return supersede(job, failure.message);
}

/** The error a write that would make two pending jobs with one dedupe key throws (job_dedupe_idx). */
function isDedupeCollision(err: unknown): boolean {
	const e = err as { code?: unknown; constraint?: unknown };
	return e.code === '23505' && e.constraint === DEDUPE_INDEX;
}

/** Finish a job a newer one with its key replaces: dead as superseded, its message saying so, no retry. */
async function supersede(job: ClaimedJob, message: string): Promise<{ status: JobStatus | null; deadReason: DeadReason | null }> {
	const error = `${message.slice(0, JOB_ERROR_MAX - SUPERSEDED_NOTE.length)}${SUPERSEDED_NOTE}`;
	return withoutUser((db) => finishJobOutcome(db, job, { ok: false, error, retry: false, deadReason: 'superseded' }));
}

/**
 * app_job_progress on its own connection, outside the job's transaction:
 * false when the job was cancelled or its lease lost. Best effort: a failure
 * to write is logged and the job carries on (true).
 */
async function reportProgress(job: ClaimedJob, pct: number): Promise<boolean> {
	const v = Math.max(0, Math.min(100, Math.round(pct)));
	try {
		const { rows } = await withoutUser((db) => db.query<{ go: boolean }>('SELECT app_job_progress($1, $2, $3) AS go', [job.id, job.leaseToken, v]));
		return rows[0]?.go !== false;
	} catch (err) {
		logEvent('warn', { event: 'job_progress_failed', jobId: job.id, ...safeError(err) });
		return true;
	}
}

/** Scheduled alert checks are spaced this far apart per project (data going stale, feeds failing, dead jobs, a forecast's days passing: 287). */
export const ALERT_CHECK_GAP = '1 hour';
/** Alert deliveries (and events cleared this long ago) are kept this long, then the tick deletes them. */
export const ALERT_RETENTION_DAYS = 180;
/**
 * A deleted note (its text and earlier texts) is erased this long after it was deleted, unless it belongs to a
 * licence record (158_note_purge; Privacy §7). Long enough for a complaint about what was written to surface.
 */
export const DELETED_NOTE_RETENTION_DAYS = 90;
/**
 * An erasure log entry (159_erasure_log) is kept this long: above the longest automated backup
 * (`db_backup_retention_days`, at most 35), so a restore can always re-apply the erasures after its restore point.
 */
export const ERASURE_LOG_RETENTION_DAYS = 40;
/**
 * The assistant's usage rows (262_assistant_usage) are kept for the month they count and the 12 before it:
 * a year of each project's spend to set against the bill. Its rate rows go once their hour is over, and a turn's
 * reservation left unsettled past its expiry is charged to its usage row in full (264_assistant_reservation).
 */
export const ASSISTANT_USAGE_RETENTION_MONTHS = 13;
/**
 * A billing webhook event's row (326 billing_event) is kept this long, then deleted (327 app_purge_billing_events):
 * far past Stripe's 3-day redelivery window, so a redelivery is always a duplicate, and long enough for the operator
 * to read what an event did. The function refuses under 4 days.
 */
export const BILLING_EVENT_RETENTION_DAYS = 90;

/** Queue a job_dead check for one project at once (app_alert_schedule); a failure is logged, never thrown. */
async function scheduleAlertCheck(projectId: string): Promise<void> {
	try {
		await withoutUser((db) => db.query("SELECT app_alert_schedule($1, interval '0', 1)", [projectId]));
	} catch (err) {
		logEvent('error', { event: 'alert_schedule_failed', projectId, ...safeError(err) });
	}
}

async function readPayload(db: Db, jobId: string): Promise<unknown> {
	const { rows } = await db.query<{ payload: unknown }>('SELECT payload FROM job WHERE id = $1', [jobId]);
	if (!rows[0]) throw new JobError('the job is not visible to the user who queued it', { retry: false });
	return rows[0].payload;
}

export interface TickOptions {
	/** Most jobs to run in this tick. */
	maxJobs?: number;
	leaseSeconds?: number;
	/** Stop claiming once this much time has passed (a job already started still finishes). */
	budgetMs?: number;
	/**
	 * When no job is due, wait for one that comes due within this many ms (and
	 * inside the budget) and go on claiming, instead of ending the tick. A job
	 * queued a few seconds on (a data feed backfill's next window,
	 * feeds/ingest.ts CACHED_NEXT_SECONDS) then runs in this tick, rather than
	 * on the next one: the production worker is woken only by the API's wake
	 * messages and the 5-minute schedule, never by a job a job queued. Off
	 * (0) by default, so a test's tick or `pnpm dev:jobs:tick` never waits
	 * for a chain's later links (one queued due at once, a CHIRPS window read
	 * from our copy, ingest.ts COPY_NEXT_SECONDS, it runs up to maxJobs); the
	 * worker Lambda and the local worker loop turn it on.
	 */
	waitDueMs?: number;
	/** When a job must be done by (epoch ms), passed to each handler (JobContext.deadline): the worker Lambda's timeout, less a margin. */
	deadline?: number;
	handlers?: HandlerRegistry;
	/** Queue due data feeds first (default true; tests of the queue alone turn it off). */
	feeds?: boolean;
	/** Queue every enabled feed, due or not (`pnpm dev:feeds:run`). */
	allFeeds?: boolean;
	/** Queue due report schedules and purge old reports first (default true; queue-only tests turn it off). */
	reports?: boolean;
	/** Queue scheduled alert checks and purge old alerts first (default true; `--no-schedule` turns it off). Alert mails are sent either way. */
	alerts?: boolean;
	/**
	 * Claim only these projects' jobs (the e2e suite's tick, `worker.ts --once
	 * --project <id>`, so one test's tick never runs another's job). Unset in
	 * production: the worker Lambda and the local loop claim every project's.
	 * The feed schedule queues only these projects' feeds too (a test's tick
	 * left another test's new feed with a fetch nothing would run, issue #784);
	 * the purges, the report and alert schedules and the alert sends stay global.
	 */
	projectIds?: readonly string[];
}

export interface TickResult {
	purged: number;
	/** Lapsed invites deleted (invites/invites.ts purgeInvites). */
	invitesPurged: number;
	/** Notes deleted more than DELETED_NOTE_RETENTION_DAYS ago, erased with their earlier texts (158_note_purge). */
	notesPurged: number;
	/** Erasure log entries past ERASURE_LOG_RETENTION_DAYS deleted (159_erasure_log). */
	erasuresPurged: number;
	/** The assistant's rate rows past their hour and usage rows past ASSISTANT_USAGE_RETENTION_MONTHS deleted (262_assistant_usage), and expired reservations charged in full (264). */
	assistantPurged: number;
	/** Billing webhook events received more than BILLING_EVENT_RETENTION_DAYS ago, deleted (327). */
	billingEventsPurged: number;
	/** Staff grants past their end moved to expired, the account back to Free (330_staff_grant). */
	staffGrantsExpired: number;
	/** Reverse trials past their end moved to expired, the account back to Free (342_reverse_trial). */
	reverseTrialsExpired: number;
	/** Reports with the renderer past the hour's answer window whose count was given back (408). */
	reportsRefunded: number;
	/** Live catchments newly paused past Free's limit after the grace (341 app_plan_pause_tick; 0 unless billing is enforced). */
	catchmentsPaused: number;
	/** Subscriptions past_due past DUNNING_GRACE_DAYS, newly lapsed (405 app_billing_dunning_lapse). */
	subscriptionsLapsed: number;
	/** The billing sweeps that failed this tick (logged billing_tick_step_failed; tried again next tick), by step name. Empty when all ran. */
	billingFailed: BillingStep[];
	/** The purges that failed this tick (logged tick_purge_step_failed; tried again next tick), by step name. Empty when all ran. */
	purgeFailed: PurgeStep[];
	/** The tick's other global steps that failed (logged tick_step_failed; tried again next tick), by step name. Empty when all ran. */
	stepsFailed: TickStep[];
	claimed: number;
	done: number;
	failed: number;
	dead: number;
	lost: number;
	/** Handed back to the queue for a later tick, their attempt given back (JobRelease). */
	released: number;
	/**
	 * Running jobs whose lease ran out (their worker died or timed out) with no attempts left, or with a cancel
	 * pending, now dead (421 app_reap_expired_jobs), each logged by its reason as a death in runJob is (afterDead).
	 */
	expired: number;
	/** How long the tick waited for jobs to come due (TickOptions.waitDueMs). */
	waitedMs: number;
	/**
	 * Pending assessments failed on a firm-yield job that stopped without its yield where nothing else could record
	 * it (301 app_fail_stopped_assessments): a lease run out with no attempts left, or its user no longer an editor.
	 */
	assessmentsFailed: number;
	/** Pack re-runs failed on a part job that stopped without its result where no hook could record it (302 app_fail_stopped_pack_reproductions). */
	packReproductionsFailed: number;
	/** The queue after the tick. */
	stats: QueueStats;
	/** Data feeds queued by this tick (absent when feeds were off). */
	feeds?: ScheduleResult;
	/** Our CHIRPS copy's revisions brought to the cache (handlers/mirror-tick.ts): null with CHIRPS_SOURCE=chc, absent when feeds were off. */
	mirror?: MirrorTickResult | null;
	/** The weekly DWS pass's handover (feeds/gaugeRecordLoad.ts): null unless DWS_WEEKLY=on in a live process, absent when feeds were off. */
	dws?: DwsTickResult | null;
	/** Dam observations' matches, wanted list and loads (dams/observed/tick.ts): null unless DAM_OBSERVATIONS=on, absent when feeds were off. */
	dams?: DamsTickResult | null;
	/** Observed actual ET's wanted list and loads (water-use/observed/tick.ts): null unless ET_OBSERVATIONS=on, absent when feeds were off. */
	et?: EtTickResult | null;
	/** Scheduled reports queued by this tick, rows purged and deleted reports' PDFs removed from storage (395; absent when reports were off). */
	reports?: ReportScheduleResult & { purged: number; pdfsErased: ReportPdfErasureResult };
	/** Alert checks queued, alert rows purged (0 when alerts scheduling was off), and alert mails sent by this tick. */
	alerts: SendResult & { scheduled: number; purged: number };
	/** Evidence pack notices sent by this tick, and settled ones purged (133_pack_notices). */
	packNotices: NoticeResult & { purged: number };
	/** The known-defect emails (153_erratum_notices, issue #103): queued by the sweep of a new erratum, sent each tick. */
	erratumNotices: ErratumNoticeResult & { purged: number; queued: number };
	/** The licence record's review and closing notices (161_licence_record): owners and the operator, at most once each. */
	licenceRecords: LicenceRecordResult;
	/** Resets of a lost second factor (205_mfa_recovery, auth/mfaReset.ts): completed, reminded, purged. */
	mfaResets: MfaResetTickResult;
	/** Annual renewal notices queued and sent (329_renewal_notice, billing/renewal.ts; CPA s14). */
	renewalNotices: RenewalNoticeResult;
	/** The owners' plan emails queued and sent: grace started, pause landed, trial ending (346_billing_notices, billing/planNotices.ts). */
	planNotices: PlanNoticeResult;
}

/** Positive integer from the environment, or the fallback. */
export function envInt(value: string | undefined, fallback: number): number {
	const n = Number(value);
	return value !== undefined && value.trim() !== '' && Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Past a job's run_after before claiming it: the database's clock decides, and a timer can fire a little early. */
const DUE_MARGIN_MS = 50;

/**
 * How long to wait for the next job to come due (app_next_job_due), or null:
 * waiting is off, nothing is pending, it comes due later than `horizonMs`, or
 * not before `budgetEnd` (epoch ms).
 */
async function dueWait(horizonMs: number, budgetEnd: number, projectIds: readonly string[] | undefined): Promise<number | null> {
	if (!(horizonMs > 0)) return null;
	const seconds = await withoutUser((db) => nextJobDueSeconds(db, projectIds));
	if (seconds === null) return null;
	const wait = Math.max(0, Math.ceil(seconds * 1000)) + DUE_MARGIN_MS;
	return wait <= horizonMs && Date.now() + wait < budgetEnd ? wait : null;
}

/** The billing sweeps the tick runs before its feeds, alerts and jobs, by the name their failure is logged under. */
export type BillingStep = 'staff_grant_expire' | 'reverse_trial_expire' | 'dunning_lapse' | 'report_refund' | 'plan_pause';

/**
 * One billing sweep in its own transaction, returning its count. Never throws: a failure is logged as
 * `billing_tick_step_failed` with the step and safeError's name and SQLSTATE only (no row values, so no personal
 * data), recorded in `result.billingFailed`, and answered null; the sweep is idempotent and runs again next tick.
 */
async function billingStep(result: TickResult, step: BillingStep, sql: string, params: unknown[] = []): Promise<number | null> {
	try {
		return await withoutUser(async (db) => (await db.query<{ n: number }>(sql, params)).rows[0]?.n ?? 0);
	} catch (err) {
		logEvent('error', { event: 'billing_tick_step_failed', step, ...safeError(err) });
		result.billingFailed.push(step);
		return null;
	}
}

/** The tick's retention purges, by the name their failure is logged under. */
export type PurgeStep =
	| 'jobs'
	| 'invites'
	| 'deleted_notes'
	| 'erasure_log'
	| 'assistant'
	| 'billing_events'
	| 'pack_notices'
	| 'erratum_notices'
	| 'reports'
	| 'report_pdfs'
	| 'alerts'
	| 'alert_answers';

/**
 * One purge, isolated as billingStep isolates a billing sweep: each runs in its own transaction (its `run` opens it),
 * and a failure (a broken function, a lock timeout) is logged as `tick_purge_step_failed` with the step and
 * safeError's name and SQLSTATE only, recorded in `result.purgeFailed`, and answered with `fallback`, so the jobs,
 * feeds and alerts after it still run. Every purge is idempotent and tries again next tick.
 */
async function purgeStep<T>(result: TickResult, step: PurgeStep, run: () => Promise<T>, fallback: T): Promise<T> {
	try {
		return await run();
	} catch (err) {
		logEvent('error', { event: 'tick_purge_step_failed', step, ...safeError(err) });
		result.purgeFailed.push(step);
		return fallback;
	}
}

/**
 * The tick's global steps besides the purges and billing sweeps, by the name their failure is logged under: the
 * schedules before the jobs, the sweeps after them, and the sends. Not the claim loop (a tick that can't claim has
 * failed, and worker-errors pages) nor the queue stats at the end (a backlog metric of 0 in place of a failure would
 * hide the backlog alarm); the mirror, DWS, dams and ET ticks never throw.
 */
export type TickStep =
	| 'feeds_schedule'
	| 'report_schedule'
	| 'alert_schedule'
	| 'fail_stopped_assessments'
	| 'fail_stopped_pack_reproductions'
	| 'alert_send'
	| 'pack_notice_send'
	| 'erratum_sweep'
	| 'erratum_notice_send'
	| 'licence_record_notices'
	| 'mfa_resets'
	| 'renewal_notices'
	| 'plan_notices';

/**
 * One of those steps, isolated as purgeStep isolates a purge: a failure is logged as `tick_step_failed` with the step
 * and safeError's name and SQLSTATE only, recorded in `result.stepsFailed`, and answered with `fallback`, so the steps
 * after it still run. Its own metric and alarm (TickStepsFailed, tick-step-failed), on a 15-minute window: before, a
 * throw here failed the invocation and worker-errors paged at once, and a send or schedule that stops is urgent.
 */
async function tickStep<T>(result: TickResult, step: TickStep, run: () => Promise<T>, fallback: T): Promise<T> {
	try {
		return await run();
	} catch (err) {
		logEvent('error', { event: 'tick_step_failed', step, ...safeError(err) });
		result.stepsFailed.push(step);
		return fallback;
	}
}

/** A function answering one count (`SELECT app_…(…) AS n`), in its own transaction. */
function countSql(sql: string, params: unknown[] = []): () => Promise<number> {
	return () => withoutUser(async (db) => (await db.query<{ n: number }>(sql, params)).rows[0]?.n ?? 0);
}

export async function runTick(o: TickOptions = {}): Promise<TickResult> {
	const started = Date.now();
	const maxJobs = o.maxJobs ?? envInt(process.env.JOB_MAX_PER_TICK, 25);
	const leaseSeconds = o.leaseSeconds ?? envInt(process.env.JOB_LEASE_SECONDS, DEFAULT_LEASE_SECONDS);
	const budgetMs = o.budgetMs ?? 4 * 60_000;
	const result: TickResult = {
		purged: 0,
		invitesPurged: 0,
		notesPurged: 0,
		erasuresPurged: 0,
		assistantPurged: 0,
		billingEventsPurged: 0,
		staffGrantsExpired: 0,
		reverseTrialsExpired: 0,
		reportsRefunded: 0,
		catchmentsPaused: 0,
		subscriptionsLapsed: 0,
		billingFailed: [],
		purgeFailed: [],
		stepsFailed: [],
		claimed: 0,
		done: 0,
		failed: 0,
		dead: 0,
		lost: 0,
		released: 0,
		expired: 0,
		waitedMs: 0,
		assessmentsFailed: 0,
		packReproductionsFailed: 0,
		stats: { due: 0, running: 0, oldestDueSeconds: 0 },
		alerts: { scheduled: 0, purged: 0, sent: 0, skipped: 0, failed: 0, digests: 0 },
		packNotices: { purged: 0, sent: 0, skipped: 0, failed: 0 },
		erratumNotices: { purged: 0, queued: 0, sent: 0, skipped: 0, failed: 0 },
		licenceRecords: { due: 0, sent: 0, skipped: 0, failed: 0 },
		mfaResets: { completed: 0, reminded: 0, purged: 0, failed: 0 },
		renewalNotices: { queued: 0, sent: 0, skipped: 0, failed: 0 },
		planNotices: { queued: 0, sent: 0, skipped: 0, failed: 0 }
	};
	// The purges: each in its own transaction, and never throws (purgeStep), so one that fails every tick is logged
	// (tick_purge_step_failed) and tried next tick while the billing sweeps, feeds, alerts and jobs below still run.
	result.purged = await purgeStep(result, 'jobs', () => withoutUser((db) => purgeJobs(db)), 0);
	result.invitesPurged = await purgeStep(result, 'invites', () => withoutUser((db) => purgeInvites(db)), 0);
	result.notesPurged = await purgeStep(
		result,
		'deleted_notes',
		countSql('SELECT app_purge_deleted_notes(make_interval(days => $1)) AS n', [DELETED_NOTE_RETENTION_DAYS]),
		0
	);
	result.erasuresPurged = await purgeStep(
		result,
		'erasure_log',
		countSql('SELECT app_purge_erasure_log(make_interval(days => $1)) AS n', [ERASURE_LOG_RETENTION_DAYS]),
		0
	);
	result.assistantPurged = await purgeStep(result, 'assistant', countSql('SELECT app_purge_assistant($1) AS n', [ASSISTANT_USAGE_RETENTION_MONTHS]), 0);
	result.billingEventsPurged = await purgeStep(
		result,
		'billing_events',
		countSql('SELECT app_purge_billing_events(make_interval(days => $1)) AS n', [BILLING_EVENT_RETENTION_DAYS]),
		0
	);
	// The billing sweeps (330, 342, 405, 408, 341): each in its own transaction, and never throws, so one that fails is
	// logged (billing_tick_step_failed) and tried next tick while the feeds, alerts and jobs below still run.
	// A staff grant past its end: expired (never deleted), the account back to Free.
	result.staffGrantsExpired = (await billingStep(result, 'staff_grant_expire', 'SELECT app_staff_grant_expire() AS n')) ?? 0;
	// A reverse trial past its end (342): expired (never deleted), the account back to Free.
	result.reverseTrialsExpired = (await billingStep(result, 'reverse_trial_expire', 'SELECT app_reverse_trial_expire() AS n')) ?? 0;
	// A subscription overdue past the dunning limit (405, issue #927): lapsed, so the account drops to Free as on a lapse.
	result.subscriptionsLapsed = (await billingStep(result, 'dunning_lapse', 'SELECT app_billing_dunning_lapse($1) AS n', [DUNNING_GRACE_DAYS])) ?? 0;
	// A report the renderer never answered (shown failed after the hour): its count given back (408; the other two ways a
	// report ends failed refund it by trigger).
	result.reportsRefunded = (await billingStep(result, 'report_refund', 'SELECT app_report_usage_refund_silent() AS n')) ?? 0;
	// After the expiry: an account that lost its paid plan starts its 14-day grace (only while billing is enforced, 409),
	// and past it its live catchments beyond Free's are paused, or resumed once it is back on a plan or within Free (341).
	result.catchmentsPaused = (await billingStep(result, 'plan_pause', 'SELECT app_plan_pause_tick() AS n')) ?? 0;
	const noticesPurged = await purgeStep(result, 'pack_notices', () => purgePackNotices(), 0);
	const erratumPurged = await purgeStep(result, 'erratum_notices', () => purgeErratumNotices(), 0);
	if (o.feeds !== false) {
		// Never throws: a revision that can't be applied now is logged and tried next tick.
		result.mirror = await runMirrorTick();
		// The weekly DWS pass's stations out and its fetches in (issue #604 R3-B); never throws either.
		result.dws = await runDwsTick();
		// Dam observations: match traced dams, publish the wanted list, load what the passes fetched (issue #604 R5); never throws.
		result.dams = await runDamsTick();
		// Observed actual ET: publish each unit's parcels, load what the WaPOR pass fetched (issue #623); never throws.
		result.et = await runEtTick();
		result.feeds = await tickStep(result, 'feeds_schedule', () => scheduleDueFeeds({ all: o.allFeeds, projectIds: o.projectIds }), { queued: 0, refused: 0 });
	}
	if (o.reports !== false) {
		const purged = await purgeStep(result, 'reports', () => purgeReports(), 0);
		const pdfsErased = await purgeStep(result, 'report_pdfs', () => erasePendingReportPdfs(), { removed: 0, failed: 0 });
		result.reports = { purged, pdfsErased, ...(await tickStep(result, 'report_schedule', () => scheduleDueReports(), { queued: 0, skipped: 0, failed: 0 })) };
	}
	let alertsScheduled = 0;
	let alertsPurged = 0;
	if (o.alerts !== false) {
		alertsPurged = await purgeStep(result, 'alerts', countSql('SELECT app_purge_alerts(make_interval(days => $1)) AS n', [ALERT_RETENTION_DAYS]), 0);
		// "Was this useful?" rows: unanswered 30 days, answers 365 (151_alert_feedback).
		alertsPurged += await purgeStep(result, 'alert_answers', countSql('SELECT app_purge_alert_answers() AS n'), 0);
		alertsScheduled = await tickStep(result, 'alert_schedule', countSql(`SELECT app_alert_schedule(NULL, interval '${ALERT_CHECK_GAP}', 100) AS n`), 0);
	}
	// One at a time, so a job's lease starts when it does, not when a batch was claimed.
	while (result.claimed < maxJobs && Date.now() - started < budgetMs) {
		// The reap first, in the claim's transaction (one now()), so no job dies of an expired lease unheard.
		const { reaped, job } = await withoutUser(async (db) => {
			const reaped = await reapExpiredJobs(db, o.projectIds);
			const [job] = await claimJobs(db, 1, leaseSeconds, o.projectIds);
			return { reaped, job };
		});
		for (const r of reaped) await afterExpired(r);
		result.expired += reaped.length;
		if (!job) {
			// The deaths just reaped may have queued their project's job_dead check: claim once more to run it now.
			if (reaped.length > 0) continue;
			// Nothing due: wait for a job coming due soon, if there's time for it, else the tick is done.
			const wait = await dueWait(o.waitDueMs ?? 0, started + budgetMs, o.projectIds);
			if (wait === null) break;
			await new Promise((resolve) => setTimeout(resolve, wait));
			result.waitedMs += wait;
			continue;
		}
		result.claimed++;
		result[await runJob(job, o.handlers, o.deadline ?? null)]++;
	}
	// After the jobs (a claim may have killed one whose lease ran out): an assessment whose yield job stopped where
	// neither its onDead nor a sibling could record it is stored as failed (301). Global, like the purges.
	result.assessmentsFailed = await tickStep(result, 'fail_stopped_assessments', countSql('SELECT app_fail_stopped_assessments() AS n'), 0);
	// Likewise a pack's server re-run whose part job stopped without its result (302).
	result.packReproductionsFailed = await tickStep(result, 'fail_stopped_pack_reproductions', countSql('SELECT app_fail_stopped_pack_reproductions() AS n'), 0);
	// After the jobs, so every delivery an alert_eval queued is sent once it committed.
	result.alerts = { ...result.alerts, scheduled: alertsScheduled, purged: alertsPurged, ...(await tickStep(result, 'alert_send', () => sendAlerts(), null)) };
	// Queued by the issue or withdraw route itself (no job), so sent every tick; global like the alert sends.
	result.packNotices = { ...result.packNotices, purged: noticesPurged, ...(await tickStep(result, 'pack_notice_send', () => sendPackNotices(), null)) };
	// A new erratum (a deploy that adds a row to docs/engine-errata.md) is swept once, after the jobs so a sweep that
	// fails can't hold them up; an unchanged list costs a lookup per erratum. Its notices go out in the same tick.
	const erratumQueued = await tickStep(result, 'erratum_sweep', () => sweepErrata(), 0);
	result.erratumNotices = {
		...result.erratumNotices,
		purged: erratumPurged,
		queued: erratumQueued,
		...(await tickStep(result, 'erratum_notice_send', () => sendErratumNotices(), null))
	};
	// A licence record's review is due, or its closing date passed (161): asked, never deleted.
	result.licenceRecords = await tickStep(result, 'licence_record_notices', () => sendLicenceRecordNotices(), result.licenceRecords);
	// A reset of a lost second factor whose 3-day wait is over is completed here, and a waiting one's daily reminder sent.
	result.mfaResets = await tickStep(result, 'mfa_resets', () => runMfaResets(), result.mfaResets);
	// A person's yearly plan 60 business days from its end (CPA s14): queued once per period, sent as its recipient.
	result.renewalNotices = await tickStep(result, 'renewal_notices', () => runRenewalNotices(), result.renewalNotices);
	// The owners told when a lapse's grace starts and when its pause lands (enforced only), and 3 days before a reverse
	// trial ends (346): once each per recipient, built as them. After the pause sweep above, so a pause is told this tick.
	result.planNotices = await tickStep(result, 'plan_notices', () => runPlanNotices(), result.planNotices);
	result.stats = await withoutUser(queueStats);
	return result;
}
