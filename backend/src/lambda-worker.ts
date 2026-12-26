// Worker Lambda — the production job worker (JOB_TRANSPORT=sqs;
// docs/deployment.md § Background jobs, infra/jobs.tf).
//
// Invoked three ways, and each runs the same tick (jobs/runner.ts) against the
// job table, which is the source of truth:
//   * the EventBridge schedule, every 5 minutes: runs whatever is due, and
//     catches any job whose wake message was lost (the worker sends none
//     itself, so a job a job queues for later runs in the invocation that
//     queued it when it comes due within WORKER_WAIT_DUE_SECONDS and the
//     budget, else on this schedule);
//   * a batch from the SQS `jobs` queue: wake messages the API sends after
//     enqueueing (jobs/transport.ts), so a job needn't wait for the schedule;
//   * a batch from the SQS `ingest-results` queue: a data feed's fetch result
//     from the fetcher Lambda (lambda-fetcher.ts), each queued as a
//     `feed_ingest` job for its feed's acting user (feeds/schedule.ts);
//   * a batch from the SQS `mail-events` queue: SES bounce and complaint
//     events (infra/ses.tf), which flag the address and pause its alert
//     emails (mail/suppression.ts). A record is read as an SES event only
//     when it came from that queue (MAIL_EVENTS_QUEUE_ARN), and one from that
//     queue is never read as a job message: each queue is trusted for its own
//     kind of message only. The same holds for the job messages
//     (MESSAGE_QUEUES): a fetch result only from `ingest-results`
//     (INGEST_RESULTS_QUEUE_ARN), a render's answer only from `render-results`
//     (RENDER_RESULTS_QUEUE_ARN), a wake only from `jobs` (JOBS_QUEUE_ARN), so
//     the fetcher (open internet egress, parsing upstream data) can't answer
//     for a render, nor the renderer (headless Chromium) for a fetch.
// Each SQS record is handled on its own. One that throws (a database error
// while queueing it) is reported back as a batch item failure
// (ReportBatchItemFailures on every worker trigger, infra/), so SQS retries
// that record alone and, after 5 receives, puts it in the DLQ, which alarms;
// the rest of the batch is done with. A record that can never succeed (an
// unknown message, a result for an unknown fetch or report) is logged and
// dropped, never retried. When every record in the batch threw, the database
// is almost certainly down: the handler throws the first error without running
// the tick, and the whole batch is retried. A tick that throws fails the whole
// batch the same way.
//
// After each tick it logs the oldest due job's age as a CloudWatch embedded
// metric; infra/jobs.tf alarms when the queue backs up.
//
// Like lambda.ts, this must never import a module that loads dotenv.
import type { Context, ScheduledEvent, SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import { assertLambdaEnv } from './config/production.js';
import { logNodeVersion } from './config/nodeVersion.js';
import { loadRuntimeSecrets } from './config/runtimeSecrets.js';
import { envInt, runTick, type TickResult } from './jobs/runner.js';
import { acceptIngestResult } from './feeds/schedule.js';
import { acceptMailEvent } from './mail/suppression.js';
import { acceptPackRenderResult, acceptRenderResult } from './reports/schedule.js';
import { answeredSlot, freeRenderSlot } from './reports/renderSlots.js';
import { parseWorkerMessage } from './jobs/transport.js';
import { emitMetricLine, logEvent } from './logging/logEvent.js';
import { safeError } from './logging/safeError.js';

/**
 * Most jobs one invocation runs (JOB_MAX_PER_TICK overrides). High on purpose:
 * the time budget bounds an invocation, not a count. At runTick's default of
 * 25, 13 CHIRPS feeds backfilling from our copy (a window a job, a second or
 * two each) ran 25 windows and stopped, and the rest waited for the next
 * 5-minute tick (2026-11-02).
 */
export const WORKER_MAX_JOBS = 1000;
/**
 * With nothing due, an invocation waits up to this long for a job coming due
 * and runs it (runner.ts TickOptions.waitDueMs; JOB_WAIT_DUE_SECONDS
 * overrides). The worker never wakes itself (infra/jobs.tf: no send on the
 * jobs queue), so without it a job queued a few seconds on by another job (a
 * backfill's next window, feeds/ingest.ts CACHED_NEXT_SECONDS) waited for the
 * 5-minute tick. Short, so an invocation never idles long for a retry's backoff.
 */
export const WORKER_WAIT_DUE_SECONDS = 30;

/** CloudWatch namespace of the worker's embedded metrics (infra/jobs.tf alarm). */
export const METRIC_NAMESPACE = 'water-management/Jobs';

/** An Embedded Metric Format log line: CloudWatch turns it into metrics, no PutMetricData needed. */
export function metricLine(r: TickResult, now = Date.now()): string {
	return JSON.stringify({
		_aws: {
			Timestamp: now,
			CloudWatchMetrics: [
				{
					Namespace: METRIC_NAMESPACE,
					Dimensions: [[]],
					Metrics: [
						{ Name: 'OldestDueJobAgeSeconds', Unit: 'Seconds' },
						{ Name: 'JobsDead', Unit: 'Count' },
						{ Name: 'JobsFailed', Unit: 'Count' },
						// Alert mails (alerts/send.ts): infra/jobs.tf alarms on a burst (docs/deployment.md § Runbooks, alert storm).
						{ Name: 'AlertMailsSent', Unit: 'Count' },
						{ Name: 'AlertMailsFailed', Unit: 'Count' },
						// Billing sweeps that threw this tick (runner.ts billingStep): infra/alarms.tf billing_tick_failed.
						{ Name: 'BillingStepsFailed', Unit: 'Count' },
						// Purges that threw this tick (runner.ts purgeStep): infra/alarms.tf purge_tick_failed.
						{ Name: 'PurgeStepsFailed', Unit: 'Count' },
						// The tick's other global steps that threw (runner.ts tickStep): infra/alarms.tf tick_step_failed.
						{ Name: 'TickStepsFailed', Unit: 'Count' }
					]
				}
			]
		},
		OldestDueJobAgeSeconds: r.stats.oldestDueSeconds,
		// Deaths in this tick: jobs that died running and those reaped after their lease ran out (421).
		JobsDead: r.dead + r.expired,
		JobsFailed: r.failed,
		AlertMailsSent: r.alerts.sent,
		AlertMailsFailed: r.alerts.failed,
		BillingStepsFailed: r.billingFailed.length,
		PurgeStepsFailed: r.purgeFailed.length,
		TickStepsFailed: r.stepsFailed.length
	});
}

// The secrets first, once per cold start (config/runtimeSecrets.ts, as in
// lambda.ts), then refuse to start with a local default (config/production.ts).
await loadRuntimeSecrets('worker');
assertLambdaEnv('worker');
// The Node patch AWS's managed runtime gave this cold start (config/nodeVersion.ts, issue #973).
logNodeVersion('worker');

const isSqs = (event: unknown): event is SQSEvent => Array.isArray((event as SQSEvent | undefined)?.Records);

/** Whether a record came from the mail-events queue (and so carries an SES event, and nothing else). */
export const fromMailEventsQueue = (record: Pick<SQSRecord, 'eventSourceARN'>, arn = process.env.MAIL_EVENTS_QUEUE_ARN) => !!arn && record.eventSourceARN === arn;

/**
 * The queue each kind of job message may arrive on, by the variable that
 * holds its ARN (infra/jobs.tf). Each sender can send to its own queue only
 * (IAM), so binding a kind to its queue keeps one compromised sender from
 * forging another's messages. A variable that isn't set binds nothing (local
 * dev and tests run no SQS triggers; a stack older than the variable keeps
 * working until its next apply).
 */
type Env = Record<string, string | undefined>;
// Each read names its setting, so config/production.security.test.ts can inventory and classify it.
export const MESSAGE_QUEUES = {
	wake: (env: Env) => env.JOBS_QUEUE_ARN,
	ingest: (env: Env) => env.INGEST_RESULTS_QUEUE_ARN,
	rendered: (env: Env) => env.RENDER_RESULTS_QUEUE_ARN,
	rendered_pack: (env: Env) => env.RENDER_RESULTS_QUEUE_ARN
} as const satisfies Record<NonNullable<ReturnType<typeof parseWorkerMessage>>['type'], (env: Env) => string | undefined>;

/**
 * Whether a message of `type` may be read from the queue the record came
 * from: when its own queue is configured, only from that queue; and never
 * from a configured queue that belongs to another kind.
 */
export function fromItsQueue(type: keyof typeof MESSAGE_QUEUES, record: Pick<SQSRecord, 'eventSourceARN'>, env: Env = process.env): boolean {
	const own = MESSAGE_QUEUES[type](env);
	if (own) return record.eventSourceARN === own;
	const source = record.eventSourceARN;
	return !source || !Object.values(MESSAGE_QUEUES).some((arnOf) => arnOf(env) === source);
}

/** Handle one SQS record. Throws only when it should be retried (a database error). */
async function acceptRecord(record: SQSRecord): Promise<void> {
	// An SES bounce or complaint (mail-events queue). Ids and counts in the
	// log, never an address.
	if (fromMailEventsQueue(record)) {
		const outcome = await acceptMailEvent(record.body);
		if (typeof outcome === 'string') logEvent('warn', { event: 'mail_event_dropped', messageId: record.messageId, reason: outcome });
		else logEvent('info', { event: 'mail_suppressed', messageId: record.messageId, reason: outcome.reason, people: outcome.suppressed });
		return;
	}
	const message = parseWorkerMessage(record.body);
	// An unknown message is dropped (logged), never retried into the DLQ:
	// it can't become valid on a retry.
	if (!message) logEvent('warn', { event: 'job_message_ignored', messageId: record.messageId });
	// A message on a queue that isn't its kind's (MESSAGE_QUEUES): dropped, never retried. Its type and the queue, no body.
	else if (!fromItsQueue(message.type, record)) logEvent('warn', { event: 'job_message_wrong_queue', messageId: record.messageId, type: message.type });
	// A fetch result (ingest-results queue): becomes a feed_ingest job, which
	// the tick runs.
	else if (message.type === 'ingest') {
		const outcome = await acceptIngestResult(message);
		if (outcome !== 'queued') logEvent('warn', { event: 'feed_result_dropped', messageId: record.messageId, reason: outcome });
	}
	// A render's outcome (render-results queue): its render slot is free (whatever the answer, 353) when the
	// answer is the request in flight's (its echoed requestId; a stale or redelivered answer frees nothing),
	// and it becomes a report_render job. The tick below then claims the waiter the free slot woke.
	else if (message.type === 'rendered') {
		await freeRenderSlot(answeredSlot(message), message.requestId);
		const outcome = await acceptRenderResult(message);
		// The report was deleted while it rendered: its PDF is queued for removal (398), which is no fault.
		if (outcome === 'orphan_queued') logEvent('info', { event: 'report_pdf_orphaned', messageId: record.messageId, reportId: message.reportId });
		else if (outcome !== 'queued') logEvent('warn', { event: 'render_result_dropped', messageId: record.messageId, reason: outcome });
	}
	// An evidence pack's render outcome (render-results queue): becomes a pack_render job.
	else if (message.type === 'rendered_pack') {
		await freeRenderSlot(answeredSlot(message), message.requestId);
		const outcome = await acceptPackRenderResult(message);
		if (outcome !== 'queued') logEvent('warn', { event: 'pack_render_result_dropped', messageId: record.messageId, reason: outcome });
	}
	// A wake message needs nothing of its own: the tick below runs the job.
}

type TickSummary = { claimed: number; done: number; failed: number; dead: number };

export async function handler(event: SQSEvent, context?: Pick<Context, 'getRemainingTimeInMillis'>): Promise<SQSBatchResponse>;
export async function handler(event: ScheduledEvent, context?: Pick<Context, 'getRemainingTimeInMillis'>): Promise<TickSummary>;
export async function handler(event: SQSEvent | ScheduledEvent, context?: Pick<Context, 'getRemainingTimeInMillis'>): Promise<SQSBatchResponse | TickSummary> {
	const failures: SQSBatchResponse['batchItemFailures'] = [];
	if (isSqs(event)) {
		let firstError: unknown;
		for (const record of event.Records) {
			try {
				await acceptRecord(record);
			} catch (err) {
				firstError ??= err;
				failures.push({ itemIdentifier: record.messageId });
				// Name and code only (safeError): a pg error's text can quote a value, and a mail event's record names an address.
				logEvent('error', { event: 'worker_record_failed', messageId: record.messageId, ...safeError(err) });
			}
		}
		// Every record failed: the database is down, and so would the tick be.
		// Fail the whole batch, as before partial failures were reported.
		if (failures.length > 0 && failures.length === event.Records.length) throw firstError;
	}
	// Leave a minute for the job already running when the budget runs out; a
	// job that bounds its own work (delineate) fits it before the timeout, less 10 s.
	const remaining = context?.getRemainingTimeInMillis() ?? 300_000;
	const budgetMs = Math.max(10_000, remaining - 60_000);
	const result = await runTick({
		budgetMs,
		deadline: Date.now() + remaining - 10_000,
		maxJobs: envInt(process.env.JOB_MAX_PER_TICK, WORKER_MAX_JOBS),
		waitDueMs: envInt(process.env.JOB_WAIT_DUE_SECONDS, WORKER_WAIT_DUE_SECONDS) * 1000
	});
	emitMetricLine(metricLine(result));
	// An SQS invocation answers with the records to retry (an empty list: none).
	if (isSqs(event)) return { batchItemFailures: failures };
	return { claimed: result.claimed, done: result.done, failed: result.failed, dead: result.dead };
}
