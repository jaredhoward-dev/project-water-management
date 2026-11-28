// The handler registry: what the worker runs for each job kind (016_jobs.sql,
// docs/architecture.md § Background work).
//
// A handler is a plain object. The worker, not the handler, does everything
// around it:
//   1. opens withUser(job.acting_user_id): a transaction as that user, under
//      normal RLS;
//   2. checks the acting user still holds `role` on the job's project, and
//      fails the job closed (dead, no retry) if not;
//   3. reads the payload as that user and validates it with `payload`
//      (a stored payload is untrusted input: a request or a fetcher wrote it);
//   4. calls `run`, then records success in the same transaction, so the
//      handler's writes and "done" commit together or not at all.
// A throw rolls the handler's writes back and is recorded as a failure
// (jobs/errors.ts decides whether it is retried and what the stored error says).
//
// To add a kind: write `handlers/<kind>.ts` exporting a `defineHandler(…)`,
// and list it in `handlers/index.ts`. The kind must be one of JOB_KINDS (the
// table's CHECK).
import type { z } from 'zod';
import type { Db } from '../db/tx.js';
import type { Role } from '../projects/access.js';

/** Every kind the job table accepts (016_jobs.sql CHECK; 040_yield added `yield`, 062_scenario_sweeps `sweep`, 063_seasonal_outlook `outlook`, 108_auto_calibration `auto_calibration` and `uncertainty`, 119_pack_render `pack_render`, 145_assessment `assessment`, 154_pack_reproduce `pack_reproduce`, 165_applicant_copy `applicant_pack_render`, 191_delineation_request `delineate`, 280_future_yield `future_yield`, 282_climate_factors `climate_factors`, 293_scenario_run_job `scenario_run`, 297_assessment_yield_jobs `assessment_yield`, 302_pack_reproduce_parts `pack_reproduce_part`). */
export const JOB_KINDS = [
	'feed_fetch',
	'feed_ingest',
	'rerun',
	'alert_eval',
	'report_render',
	'yield',
	'sweep',
	'outlook',
	'auto_calibration',
	'uncertainty',
	'pack_render',
	'assessment',
	'pack_reproduce',
	'applicant_pack_render',
	'delineate',
	'future_yield',
	'climate_factors',
	'scenario_run',
	'assessment_yield',
	'pack_reproduce_part'
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** A claimed job, as the worker routes it. */
export interface ClaimedJob {
	id: string;
	projectId: string;
	kind: JobKind;
	actingUserId: string;
	leaseToken: string;
	/** This attempt's number, from 1. */
	attempts: number;
	maxAttempts: number;
}

export interface JobContext<P> {
	/** The transaction, as the acting user (withUser). */
	db: Db;
	job: Readonly<ClaimedJob>;
	payload: P;
	/**
	 * Report how far the job is, 0–100 (040_yield app_job_progress). Written
	 * outside the job's transaction, so the status list sees it at once.
	 * Answers false when the job should stop: someone cancelled it
	 * (app_cancel_job) or the lease was lost. Optional to call.
	 */
	progress(pct: number): Promise<boolean>;
	/**
	 * When the worker must be done with this job (epoch ms): the worker
	 * Lambda's own timeout less a margin (lambda-worker.ts), so a handler that
	 * bounds its own work (delineate's time budget) can fit inside it. null
	 * where there is no such limit (the local worker, tests).
	 */
	deadline?: number | null;
}

export interface JobHandler<P = unknown> {
	/** The least project role the acting user must still hold when the job runs. */
	role: Role;
	/**
	 * One role below `role` that may also run it (exactly that role, not the
	 * ones between), when the handler itself checks what that role may do:
	 * `yield`'s contributor, on their own application only (yieldInputFor,
	 * 096_contributor_yield). Allowlisted in trust.security.db.test.ts.
	 */
	alsoRole?: Role;
	/** Validates the stored payload. A payload that fails is dead at once. */
	payload: z.ZodType<P>;
	/**
	 * Do the work inside the acting user's transaction. Must be safe to run
	 * again after a failure (the transaction rolled back), which it is if all
	 * its effects are database writes through `db`. Keep network I/O out:
	 * it would hold the transaction open.
	 */
	run(ctx: JobContext<P>): Promise<void>;
	/**
	 * Called once the job is dead (its attempts spent, or a failure no retry can fix), in a new transaction as the
	 * acting user, with the stored payload as `payload` parsed (skipped when it doesn't parse): for a kind whose
	 * death leaves something else waiting on it, to record that (`assessment_yield` fails its assessment, 297; `pack_reproduce_part` its pack's re-run, 302).
	 * Best effort: a throw is logged, never recorded on the job. Not called for a job the claim killed after its
	 * lease ran out with no attempts left (421 app_reap_expired_jobs, in SQL; the tick logs it, jobs/runner.ts afterExpired), nor for one superseded by a newer job.
	 */
	onDead?(ctx: { db: Db; job: Readonly<ClaimedJob>; payload: P }): Promise<void>;
}

export type HandlerRegistry = Partial<Record<JobKind, JobHandler<any>>>;

/** Identity, for inference: `export const fooHandler = defineHandler({ … })`. */
export const defineHandler = <P>(handler: JobHandler<P>): JobHandler<P> => handler;
