import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { TickResult } from './jobs/runner.js';

const tick: TickResult = { purged: 1, invitesPurged: 0, notesPurged: 0, erasuresPurged: 0, assistantPurged: 0, billingEventsPurged: 0, staffGrantsExpired: 0, reverseTrialsExpired: 0, reportsRefunded: 0, catchmentsPaused: 0, subscriptionsLapsed: 0, billingFailed: [], purgeFailed: [], stepsFailed: [], claimed: 3, done: 1, failed: 1, dead: 1, lost: 0, released: 0, expired: 2, waitedMs: 0, stats: { due: 2, running: 0, oldestDueSeconds: 420 },
	alerts: { scheduled: 0, purged: 0, sent: 7, skipped: 1, failed: 2, digests: 1 },
	packNotices: { purged: 0, sent: 0, skipped: 0, failed: 0 },
	erratumNotices: { purged: 0, queued: 0, sent: 0, skipped: 0, failed: 0 },
	licenceRecords: { due: 0, sent: 0, skipped: 0, failed: 0 },
	mfaResets: { completed: 0, reminded: 0, purged: 0, failed: 0 },
	renewalNotices: { queued: 0, sent: 0, skipped: 0, failed: 0 },
	planNotices: { queued: 0, sent: 0, skipped: 0, failed: 0 },
	assessmentsFailed: 0,
	packReproductionsFailed: 0
};
const runTick = vi.fn(async (_o?: unknown) => tick);
vi.mock('./jobs/runner.js', () => ({
	runTick: (o: unknown) => runTick(o),
	envInt: (v: string | undefined, fallback: number) => (v ? Number(v) : fallback)
}));
const acceptIngestResult = vi.fn(async (_m: unknown) => 'queued' as string);
vi.mock('./feeds/schedule.js', () => ({ acceptIngestResult: (m: unknown) => acceptIngestResult(m) }));
const acceptRenderResult = vi.fn(async (_m: unknown) => 'queued' as string);
const acceptPackRenderResult = vi.fn(async (_m: unknown) => 'queued' as string);
vi.mock('./reports/schedule.js', () => ({ acceptRenderResult: (m: unknown) => acceptRenderResult(m), acceptPackRenderResult: (m: unknown) => acceptPackRenderResult(m) }));
// The renderer's answer frees its render slot (353; the slot itself: reports/renderSlots.db.test.ts).
const freeRenderSlot = vi.fn(async (_t: string, _r?: string | null) => true);
vi.mock('./reports/renderSlots.js', async (orig) => ({
	...(await orig<typeof import('./reports/renderSlots.js')>()),
	freeRenderSlot: (t: string, r?: string | null) => freeRenderSlot(t, r)
}));
const acceptMailEvent = vi.fn(async (_b: string): Promise<unknown> => ({ reason: 'bounce', suppressed: 1 }));
vi.mock('./mail/suppression.js', () => ({ acceptMailEvent: (b: string) => acceptMailEvent(b) }));

const { handler, metricLine, METRIC_NAMESPACE, WORKER_MAX_JOBS, WORKER_WAIT_DUE_SECONDS } = await import('./lambda-worker.js');
/** What every invocation's tick runs with besides its budget: jobs bounded by time, and a wait for jobs coming due. */
const drain = { maxJobs: 1000, waitDueMs: 30_000 };

afterEach(() => {
	runTick.mockClear();
	vi.restoreAllMocks();
});

describe('metricLine', () => {
	it('is an Embedded Metric Format line with the oldest due job age (the backlog alarm reads it)', () => {
		const line = JSON.parse(metricLine(tick, 1_700_000_000_000));
		expect(line._aws.Timestamp).toBe(1_700_000_000_000);
		expect(line._aws.CloudWatchMetrics[0].Namespace).toBe(METRIC_NAMESPACE);
		expect(METRIC_NAMESPACE).toBe('water-management/Jobs');
		expect(line._aws.CloudWatchMetrics[0].Metrics.map((m: { Name: string }) => m.Name)).toEqual(['OldestDueJobAgeSeconds', 'JobsDead', 'JobsFailed', 'AlertMailsSent', 'AlertMailsFailed', 'BillingStepsFailed', 'PurgeStepsFailed', 'TickStepsFailed']);
		// JobsDead: 1 died running, 2 reaped after their lease ran out (421).
		expect(line).toMatchObject({ OldestDueJobAgeSeconds: 420, JobsDead: 3, JobsFailed: 1, AlertMailsSent: 7, AlertMailsFailed: 2, BillingStepsFailed: 0, PurgeStepsFailed: 0, TickStepsFailed: 0 });
	});

	it('counts the billing sweeps that failed (infra/alarms.tf billing_tick_failed reads it)', () => {
		const line = JSON.parse(metricLine({ ...tick, billingFailed: ['staff_grant_expire', 'plan_pause'] }));
		expect(line.BillingStepsFailed).toBe(2);
	});

	it('counts the purges that failed (infra/alarms.tf purge_tick_failed reads it)', () => {
		const line = JSON.parse(metricLine({ ...tick, purgeFailed: ['jobs', 'alert_answers', 'report_pdfs'] }));
		expect(line.PurgeStepsFailed).toBe(3);
		expect(line.BillingStepsFailed).toBe(0);
	});

	it('counts the other tick steps that failed (infra/alarms.tf tick_step_failed reads it)', () => {
		const line = JSON.parse(metricLine({ ...tick, stepsFailed: ['alert_send', 'fail_stopped_assessments'] }));
		expect(line.TickStepsFailed).toBe(2);
		expect(line.PurgeStepsFailed).toBe(0);
	});
});

describe('handler', () => {
	// The tick's EMF line goes straight to stdout (logging/logEvent.ts emitMetricLine).
	beforeEach(() => {
		vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
	});

	it('runs a tick on the EventBridge schedule, within the time left', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		const res = await handler({ source: 'aws.events', 'detail-type': 'Scheduled Event' } as never, { getRemainingTimeInMillis: () => 300_000 });
		expect(runTick).toHaveBeenCalledWith({ budgetMs: 240_000, deadline: expect.any(Number), ...drain });
		// The deadline a job must fit: the Lambda's timeout, less 10 s.
		const { deadline } = runTick.mock.calls[0]![0] as { deadline: number };
		expect(Math.abs(deadline - (Date.now() + 290_000))).toBeLessThan(5_000);
		expect(res).toEqual({ claimed: 3, done: 1, failed: 1, dead: 1 });
	});

	it('drains the queue: its budget bounds a tick rather than a job count, and it waits for jobs coming due (env overrides)', async () => {
		expect({ maxJobs: WORKER_MAX_JOBS, waitDueMs: WORKER_WAIT_DUE_SECONDS * 1000 }).toEqual(drain);
		vi.stubEnv('JOB_MAX_PER_TICK', '40');
		vi.stubEnv('JOB_WAIT_DUE_SECONDS', '10');
		try {
			await handler({ source: 'aws.events', 'detail-type': 'Scheduled Event' } as never, { getRemainingTimeInMillis: () => 300_000 });
			expect(runTick).toHaveBeenCalledWith(expect.objectContaining({ maxJobs: 40, waitDueMs: 10_000 }));
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('writes the tick metric to stdout as a bare EMF line, never through console, even under the JSON log format', async () => {
		// Under Lambda's JSON log format a console call nests its argument
		// under `message`, where CloudWatch no longer finds the `_aws` key and
		// the backlog alarm would go blind.
		vi.stubEnv('AWS_LAMBDA_LOG_FORMAT', 'JSON');
		try {
			const info = vi.spyOn(console, 'info').mockImplementation(() => {});
			const log = vi.spyOn(console, 'log').mockImplementation(() => {});
			const write = vi.mocked(process.stdout.write);
			await handler({ source: 'aws.events', 'detail-type': 'Scheduled Event' } as never, { getRemainingTimeInMillis: () => 300_000 });
			const lines = write.mock.calls.map(([chunk]) => String(chunk));
			expect(lines).toHaveLength(1);
			expect(lines[0]!.endsWith('\n')).toBe(true);
			expect(JSON.parse(lines[0]!)._aws.CloudWatchMetrics[0].Namespace).toBe(METRIC_NAMESPACE);
			expect(info).not.toHaveBeenCalled();
			expect(log).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('runs one tick for an SQS batch, and drops (logs) messages it does not understand', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const records = [
			{ messageId: 'm1', body: JSON.stringify({ v: 1, type: 'wake', jobId: '00000000-0000-4000-8000-000000000000' }) },
			{ messageId: 'm2', body: 'garbage' }
		];
		await handler({ Records: records } as never, { getRemainingTimeInMillis: () => 30_000 });
		expect(runTick).toHaveBeenCalledTimes(1);
		// Never less than 10 s of budget.
		expect(runTick).toHaveBeenCalledWith({ budgetMs: 10_000, deadline: expect.any(Number), ...drain });
		expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'job_message_ignored', messageId: 'm2' }));
	});

	it('queues each ingest-results message as a feed_ingest job before the tick, and logs one it drops', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const msg = {
			v: 1,
			type: 'ingest',
			fetchJobId: '00000000-0000-4000-8000-000000000002',
			feedId: '00000000-0000-4000-8000-000000000003',
			feedVersion: 'v1',
			result: { ok: true, startDate: '2026-01-01', values: [1], meta: {} }
		};
		acceptIngestResult.mockResolvedValueOnce('queued').mockResolvedValueOnce('unknown_fetch');
		await handler({ Records: [{ messageId: 'm1', body: JSON.stringify(msg) }, { messageId: 'm2', body: JSON.stringify(msg) }] } as never);
		expect(acceptIngestResult).toHaveBeenCalledTimes(2);
		expect(acceptIngestResult).toHaveBeenCalledWith(msg);
		expect(runTick).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'feed_result_dropped', messageId: 'm2', reason: 'unknown_fetch' }));
		acceptIngestResult.mockClear();
	});

	it('queues each render-results message as a report_render job before the tick, and logs one it drops', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const msg = { v: 1, type: 'rendered', reportId: '00000000-0000-4000-8000-000000000004', requestId: 'a1'.repeat(16), result: { ok: true, pages: 9, bytes: 1000, ms: 4000 } };
		acceptRenderResult.mockResolvedValueOnce('queued').mockResolvedValueOnce('unknown_report');
		await handler({ Records: [{ messageId: 'm1', body: JSON.stringify(msg) }, { messageId: 'm2', body: JSON.stringify(msg) }] } as never);
		expect(acceptRenderResult).toHaveBeenCalledTimes(2);
		expect(acceptRenderResult).toHaveBeenCalledWith(msg);
		expect(runTick).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'render_result_dropped', messageId: 'm2', reason: 'unknown_report' }));
		// Each answer frees the report's render slot, whatever became of it, if it is the request in flight's (its echoed id).
		expect(freeRenderSlot.mock.calls).toEqual([
			[`report:${msg.reportId}`, msg.requestId],
			[`report:${msg.reportId}`, msg.requestId]
		]);
		freeRenderSlot.mockClear();
		// An answer from a renderer older than 353 carries no id: still accepted, and the slot is asked with none.
		const { requestId: _, ...legacy } = msg;
		await handler({ Records: [{ messageId: 'm3', body: JSON.stringify(legacy) }] } as never);
		expect(acceptRenderResult).toHaveBeenLastCalledWith(legacy);
		expect(freeRenderSlot.mock.calls).toEqual([[`report:${msg.reportId}`, undefined]]);
		freeRenderSlot.mockClear();
		// A report deleted while it rendered: its PDF is queued for removal (398), logged as info, not as a dropped answer.
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		warn.mockClear();
		acceptRenderResult.mockResolvedValueOnce('orphan_queued');
		await handler({ Records: [{ messageId: 'm4', body: JSON.stringify(msg) }] } as never);
		expect(info).toHaveBeenCalledWith(JSON.stringify({ event: 'report_pdf_orphaned', messageId: 'm4', reportId: msg.reportId }));
		expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('render_result_dropped'));
		freeRenderSlot.mockClear();
		acceptRenderResult.mockClear();
	});

	it('queues each evidence pack’s render-results message as a pack_render job before the tick, and logs one it drops (119_pack_render)', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => {});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const msg = {
			v: 1,
			type: 'rendered_pack',
			packId: '00000000-0000-4000-8000-000000000006',
			requestId: 'b2'.repeat(16),
			result: { ok: true, pages: 12, bytes: 5000, ms: 3000, sha256: 'ab'.repeat(32) }
		};
		acceptPackRenderResult.mockResolvedValueOnce('queued').mockResolvedValueOnce('unknown_pack');
		await handler({ Records: [{ messageId: 'm1', body: JSON.stringify(msg) }, { messageId: 'm2', body: JSON.stringify(msg) }] } as never);
		expect(acceptPackRenderResult).toHaveBeenCalledTimes(2);
		expect(acceptPackRenderResult).toHaveBeenCalledWith(msg);
		// A pack's answer is never taken for a report's.
		expect(acceptRenderResult).not.toHaveBeenCalled();
		expect(runTick).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'pack_render_result_dropped', messageId: 'm2', reason: 'unknown_pack' }));
		// The pack's slot, and an applicant's copy's own.
		expect(freeRenderSlot.mock.calls).toEqual([
			[`pack:${msg.packId}`, msg.requestId],
			[`pack:${msg.packId}`, msg.requestId]
		]);
		freeRenderSlot.mockClear();
		await handler({ Records: [{ messageId: 'm3', body: JSON.stringify({ ...msg, copy: 'applicant' }) }] } as never);
		expect(freeRenderSlot.mock.calls).toEqual([[`applicant_pack:${msg.packId}`, msg.requestId]]);
		freeRenderSlot.mockClear();
		acceptPackRenderResult.mockClear();
	});

	it('fails the batch when an ingest result can’t be queued (database down), so SQS retries it', async () => {
		acceptIngestResult.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
		const body = JSON.stringify({ v: 1, type: 'ingest', fetchJobId: '00000000-0000-4000-8000-000000000002', feedId: '00000000-0000-4000-8000-000000000003', feedVersion: 'v1', result: {} });
		await expect(handler({ Records: [{ messageId: 'm1', body }] } as never)).rejects.toThrow('ECONNREFUSED');
		expect(runTick).not.toHaveBeenCalled();
		acceptIngestResult.mockClear();
	});

	describe('the mail-events queue (SES bounces and complaints)', () => {
		const MAIL_ARN = 'arn:aws:sqs:af-south-1:000000000000:water-management-mail-events';
		const JOBS_ARN = 'arn:aws:sqs:af-south-1:000000000000:water-management-jobs';
		const ses = JSON.stringify({ eventType: 'Bounce', bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'a@example.com' }] } });
		afterEach(() => {
			vi.unstubAllEnvs();
			acceptMailEvent.mockClear();
			acceptIngestResult.mockClear();
		});

		it('applies a record from the mail-events queue as an SES event, and logs counts, never the address', async () => {
			vi.stubEnv('MAIL_EVENTS_QUEUE_ARN', MAIL_ARN);
			const log = vi.spyOn(console, 'info').mockImplementation(() => {});
			await handler({ Records: [{ messageId: 'm1', eventSourceARN: MAIL_ARN, body: ses }] } as never);
			expect(acceptMailEvent).toHaveBeenCalledWith(ses);
			expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'mail_suppressed', messageId: 'm1', reason: 'bounce', people: 1 }));
			expect(log.mock.calls.flat().join('\n')).not.toContain('a@example.com');
			expect(runTick).toHaveBeenCalledTimes(1);
		});

		it('trusts only its queue: an SES-shaped message on another queue is never applied (positive control above)', async () => {
			vi.stubEnv('MAIL_EVENTS_QUEUE_ARN', MAIL_ARN);
			vi.spyOn(console, 'info').mockImplementation(() => {});
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			await handler({ Records: [{ messageId: 'm1', eventSourceARN: JOBS_ARN, body: ses }] } as never);
			expect(acceptMailEvent).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'job_message_ignored', messageId: 'm1' }));
		});

		it('with no mail-events queue configured, nothing is read as an SES event (local and tests)', async () => {
			vi.stubEnv('MAIL_EVENTS_QUEUE_ARN', '');
			vi.spyOn(console, 'info').mockImplementation(() => {});
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			await handler({ Records: [{ messageId: 'm1', eventSourceARN: '', body: ses }] } as never);
			expect(acceptMailEvent).not.toHaveBeenCalled();
		});

		it('never reads a job message that arrives on the mail-events queue as one (it is logged and dropped)', async () => {
			vi.stubEnv('MAIL_EVENTS_QUEUE_ARN', MAIL_ARN);
			vi.spyOn(console, 'info').mockImplementation(() => {});
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			acceptMailEvent.mockResolvedValueOnce('invalid');
			const ingest = JSON.stringify({ v: 1, type: 'ingest', fetchJobId: '00000000-0000-4000-8000-000000000002', feedId: '00000000-0000-4000-8000-000000000003', feedVersion: 'v1', result: {} });
			await handler({ Records: [{ messageId: 'm1', eventSourceARN: MAIL_ARN, body: ingest }] } as never);
			expect(acceptIngestResult).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'mail_event_dropped', messageId: 'm1', reason: 'invalid' }));
		});

		it('fails the batch when the database is down, so SQS retries the event', async () => {
			vi.stubEnv('MAIL_EVENTS_QUEUE_ARN', MAIL_ARN);
			acceptMailEvent.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
			await expect(handler({ Records: [{ messageId: 'm1', eventSourceARN: MAIL_ARN, body: ses }] } as never)).rejects.toThrow('ECONNREFUSED');
			expect(runTick).not.toHaveBeenCalled();
		});
	});

	describe('each job message only from its own queue (MESSAGE_QUEUES)', () => {
		const ARN = (q: string) => `arn:aws:sqs:af-south-1:000000000000:water-management-${q}`;
		const ingest = JSON.stringify({ v: 1, type: 'ingest', fetchJobId: '00000000-0000-4000-8000-000000000002', feedId: '00000000-0000-4000-8000-000000000003', feedVersion: 'v1', result: {} });
		const rendered = JSON.stringify({ v: 1, type: 'rendered', reportId: '00000000-0000-4000-8000-000000000004', requestId: 'a1'.repeat(16), result: { ok: true, pages: 9, bytes: 1000, ms: 4000 } });
		const renderedPack = JSON.stringify({ v: 1, type: 'rendered_pack', packId: '00000000-0000-4000-8000-000000000005', requestId: 'b2'.repeat(16), result: { ok: true, pages: 3, bytes: 900, ms: 3000, sha256: 'c'.repeat(64) } });
		const stubQueues = () => {
			vi.stubEnv('JOBS_QUEUE_ARN', ARN('jobs'));
			vi.stubEnv('INGEST_RESULTS_QUEUE_ARN', ARN('ingest-results'));
			vi.stubEnv('RENDER_RESULTS_QUEUE_ARN', ARN('render-results'));
		};
		beforeEach(() => {
			vi.spyOn(console, 'info').mockImplementation(() => {});
		});
		afterEach(() => {
			vi.unstubAllEnvs();
			acceptIngestResult.mockClear();
			acceptRenderResult.mockClear();
			acceptPackRenderResult.mockClear();
			freeRenderSlot.mockClear();
		});

		it('applies each kind from its own queue (positive control)', async () => {
			stubQueues();
			const res = await handler({
				Records: [
					{ messageId: 'i', eventSourceARN: ARN('ingest-results'), body: ingest },
					{ messageId: 'r', eventSourceARN: ARN('render-results'), body: rendered },
					{ messageId: 'p', eventSourceARN: ARN('render-results'), body: renderedPack }
				]
			} as never);
			expect(res).toEqual({ batchItemFailures: [] });
			expect(acceptIngestResult).toHaveBeenCalledTimes(1);
			expect(acceptRenderResult).toHaveBeenCalledTimes(1);
			expect(acceptPackRenderResult).toHaveBeenCalledTimes(1);
			expect(freeRenderSlot).toHaveBeenCalledTimes(2);
		});

		it('drops a render answer sent on ingest-results (the fetcher forging one) and a fetch result sent on render-results (the renderer forging one), retrying neither', async () => {
			stubQueues();
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const res = await handler({
				Records: [
					{ messageId: 'r', eventSourceARN: ARN('ingest-results'), body: rendered },
					{ messageId: 'p', eventSourceARN: ARN('ingest-results'), body: renderedPack },
					{ messageId: 'i', eventSourceARN: ARN('render-results'), body: ingest },
					{ messageId: 'j', eventSourceARN: ARN('jobs'), body: ingest }
				]
			} as never);
			expect(res).toEqual({ batchItemFailures: [] });
			expect(acceptIngestResult).not.toHaveBeenCalled();
			expect(acceptRenderResult).not.toHaveBeenCalled();
			expect(acceptPackRenderResult).not.toHaveBeenCalled();
			// A forged answer frees no render slot either.
			expect(freeRenderSlot).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'job_message_wrong_queue', messageId: 'r', type: 'rendered' }));
			expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'job_message_wrong_queue', messageId: 'i', type: 'ingest' }));
		});

		it('with only some queues configured, a configured queue still reads only its own kind', async () => {
			vi.stubEnv('INGEST_RESULTS_QUEUE_ARN', ARN('ingest-results'));
			vi.stubEnv('RENDER_RESULTS_QUEUE_ARN', '');
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			await handler({ Records: [{ messageId: 'r', eventSourceARN: ARN('ingest-results'), body: rendered }] } as never);
			expect(acceptRenderResult).not.toHaveBeenCalled();
			// Unbound (no variable, as locally): read from any queue that isn't another kind's.
			await handler({ Records: [{ messageId: 'r2', eventSourceARN: ARN('render-results'), body: rendered }] } as never);
			expect(acceptRenderResult).toHaveBeenCalledTimes(1);
		});
	});

	describe('partial batch failures (ReportBatchItemFailures)', () => {
		const ingest = (n: number) =>
			JSON.stringify({ v: 1, type: 'ingest', fetchJobId: `00000000-0000-4000-8000-00000000000${n}`, feedId: '00000000-0000-4000-8000-000000000003', feedVersion: 'v1', result: {} });
		const wake = JSON.stringify({ v: 1, type: 'wake', jobId: '00000000-0000-4000-8000-000000000000' });
		afterEach(() => acceptIngestResult.mockReset().mockResolvedValue('queued'));

		it('answers an all-good batch with no failures', async () => {
			vi.spyOn(console, 'info').mockImplementation(() => {});
			const res = await handler({ Records: [{ messageId: 'm1', body: wake }, { messageId: 'm2', body: ingest(1) }] } as never);
			expect(res).toEqual({ batchItemFailures: [] });
		});

		it('reports only the record that threw, still handles the rest, and runs the tick', async () => {
			vi.spyOn(console, 'info').mockImplementation(() => {});
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			// A pg error's text can quote a value (22P02 quotes the input): only its name and SQLSTATE may reach the log.
			const pgError = Object.assign(new Error('invalid input syntax for type uuid: "ann@example.com"'), { code: '22P02' });
			acceptIngestResult.mockResolvedValueOnce('queued').mockRejectedValueOnce(pgError).mockResolvedValueOnce('queued');
			const res = await handler({
				Records: [
					{ messageId: 'm1', body: ingest(1) },
					{ messageId: 'm2', body: ingest(2) },
					{ messageId: 'm3', body: ingest(4) },
					{ messageId: 'm4', body: wake }
				]
			} as never);
			expect(res).toEqual({ batchItemFailures: [{ itemIdentifier: 'm2' }] });
			expect(acceptIngestResult).toHaveBeenCalledTimes(3);
			expect(runTick).toHaveBeenCalledTimes(1);
			expect(error).toHaveBeenCalledWith(JSON.stringify({ event: 'worker_record_failed', messageId: 'm2', error: 'Error', code: '22P02' }));
			for (const call of error.mock.calls) expect(call.join(' ')).not.toContain('ann@example.com');
		});

		it('never reports a dropped record (unknown message, or a result for an unknown fetch): a retry cannot fix it', async () => {
			vi.spyOn(console, 'info').mockImplementation(() => {});
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			vi.spyOn(console, 'error').mockImplementation(() => {});
			acceptIngestResult.mockResolvedValueOnce('unknown_fetch').mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
			const res = await handler({
				Records: [
					{ messageId: 'm1', body: 'garbage' },
					{ messageId: 'm2', body: ingest(1) },
					{ messageId: 'm3', body: ingest(2) }
				]
			} as never);
			expect(res).toEqual({ batchItemFailures: [{ itemIdentifier: 'm3' }] });
		});

		it('fails the whole batch, without a tick, when every record threw (the database is down)', async () => {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			acceptIngestResult.mockRejectedValueOnce(new Error('connect ECONNREFUSED')).mockRejectedValueOnce(new Error('connect ETIMEDOUT'));
			await expect(handler({ Records: [{ messageId: 'm1', body: ingest(1) }, { messageId: 'm2', body: ingest(2) }] } as never)).rejects.toThrow('ECONNREFUSED');
			expect(runTick).not.toHaveBeenCalled();
		});

		it('still fails the whole batch when the tick throws after a partial failure', async () => {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			acceptIngestResult.mockRejectedValueOnce(new Error('deadlock detected'));
			runTick.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
			await expect(handler({ Records: [{ messageId: 'm1', body: ingest(1) }, { messageId: 'm2', body: wake }] } as never)).rejects.toThrow('ECONNREFUSED');
		});
	});

	it('lets a failed tick throw, so SQS retries the batch (and dead-letters it after 5)', async () => {
		runTick.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
		await expect(handler({ Records: [] } as never)).rejects.toThrow('ECONNREFUSED');
	});
});

describe('the worker bundle', () => {
	// The worker never wakes itself: it has no permission to send to the `jobs`
	// queue and no JOBS_QUEUE_URL (infra/jobs.tf), so wakeWorker there would
	// only log a failure. Checked on the import graph, not on what calls it:
	// the feed ingest once reached jobs/wake.ts through series/routes.ts, and
	// only the routes' own handlers called it (hence series/replace.ts).
	it('never reaches jobs/wake.ts or a routes module', async () => {
		const { build } = await import('esbuild');
		const out = await build({
			entryPoints: [fileURLToPath(new URL('./lambda-worker.ts', import.meta.url))],
			bundle: true,
			platform: 'node',
			format: 'esm',
			// As infra/scripts/package-lambdas.sh builds it: only the renderer ships playwright-core.
			external: ['playwright-core'],
			write: false,
			metafile: true,
			logLevel: 'silent'
		});
		const inputs = Object.keys(out.metafile.inputs);
		expect(inputs.some((f) => f.endsWith('src/lambda-worker.ts'))).toBe(true);
		expect(inputs.filter((f) => /src\/(jobs\/wake|[a-z]+\/routes)\.ts$/.test(f))).toEqual([]);
	});
});
