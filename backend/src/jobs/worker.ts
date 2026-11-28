// The local job worker (JOB_TRANSPORT=inprocess, the default):
//
//   pnpm dev:run:worker    loop (loop.ts): a tick every JOB_POLL_SECONDS (15), and at
//                          once when LISTEN job_queued fires (the job
//                          table's insert trigger NOTIFYs at commit); a tick
//                          waits for a job coming due before the next poll
//                          (runner.ts waitDueMs), as the worker Lambda does
//   pnpm dev:jobs:tick     one tick, print what it did, exit (scripts, e2e)
//   pnpm dev:feeds:run     one tick that first queues EVERY enabled data feed,
//                          due or not, then runs it all and exits (--all-feeds)
//   --once --no-schedule   one tick that only runs jobs already queued: no
//                          feed or report schedule queues anything (e2e specs
//                          that queue their own work, so they never run
//                          another spec's feed)
//   --once --project <id>  (repeatable) one tick that claims only those
//                          projects' jobs, and schedules only their feeds:
//                          the e2e suite's tick
//                          (e2e/support/jobs.ts), so a test never runs, or
//                          sees running, a job another test queued in the
//                          shared e2e database
//
// It connects as water_app (DATABASE_URL), like the API, and runs each job as
// its acting user (runner.ts). Killing it mid-job is safe: the job's lease
// runs out (JOB_LEASE_SECONDS) and the next tick claims it again.
//
// A local Node entry, like server.ts: it loads the dev env files. The
// production worker is lambda-worker.ts, which must never import this file.
import { loadDevEnv } from '../config/devEnv.js';
loadDevEnv();

import pg from 'pg';
import { closePool } from '../db/pool.js';
import { projectArgs } from './args.js';
import { type JobListener, type ListenHandlers, startWorkerLoop } from './loop.js';
import { envInt, runTick, type TickResult } from './runner.js';

const summary = (r: TickResult) =>
	(r.feeds ? `feeds: ${r.feeds.queued} queued${r.feeds.refused ? `, ${r.feeds.refused} refused` : ''}; ` : '') +
	(r.reports?.queued || r.reports?.skipped ? `scheduled reports: ${r.reports.queued} queued${r.reports.skipped ? `, ${r.reports.skipped} skipped` : ''}; ` : '') +
	(r.alerts?.sent || r.alerts?.skipped || r.alerts?.failed ? `alerts: ${r.alerts.sent} sent, ${r.alerts.skipped} skipped, ${r.alerts.failed} failed; ` : '') +
	(r.packNotices?.sent || r.packNotices?.skipped || r.packNotices?.failed
		? `pack notices: ${r.packNotices.sent} sent, ${r.packNotices.skipped} skipped, ${r.packNotices.failed} failed; `
		: '') +
	(r.erratumNotices?.queued || r.erratumNotices?.sent || r.erratumNotices?.skipped || r.erratumNotices?.failed
		? `erratum notices: ${r.erratumNotices.queued} queued, ${r.erratumNotices.sent} sent, ${r.erratumNotices.skipped} skipped, ${r.erratumNotices.failed} failed; `
		: '') +
	`claimed ${r.claimed}: ${r.done} done, ${r.failed} failed, ${r.dead} dead, ${r.lost} lost; purged ${r.purged}; ` +
	(r.assessmentsFailed ? `assessments failed on stopped yields: ${r.assessmentsFailed}; ` : '') +
	(r.packReproductionsFailed ? `pack re-runs failed on stopped parts: ${r.packReproductionsFailed}; ` : '') +
	`${r.stats.due} due, ${r.stats.running} running`;

if (process.argv.includes('--once')) {
	try {
		const schedule = !process.argv.includes('--no-schedule');
		const projectIds = projectArgs(process.argv);
		console.log(
			summary(await runTick({ allFeeds: process.argv.includes('--all-feeds'), feeds: schedule, reports: schedule, alerts: schedule, projectIds }))
		);
	} finally {
		await closePool();
	}
} else {
	// The loop is the whole queue's worker; a scope belongs to a single tick.
	if (projectArgs(process.argv)) throw new Error('--project scopes a single tick: use it with --once');
	await loop();
}

async function loop(): Promise<void> {
	const pollMs = envInt(process.env.JOB_POLL_SECONDS, 15) * 1000;
	const worker = await startWorkerLoop({
		pollMs,
		// Waits for a job coming due before the next poll, as the worker Lambda does (a backfill's next window, 5 s on).
		tick: async () => {
			const r = await runTick({ waitDueMs: pollMs });
			if (r.claimed || r.alerts?.sent || r.alerts?.failed) console.log(summary(r));
		},
		listen: pgListener
	});
	console.log(`Job worker running (JOB_TRANSPORT=inprocess): polling every ${pollMs / 1000} s and on LISTEN job_queued`);

	let stopping = false;
	const stop = async () => {
		if (stopping) return;
		stopping = true;
		await worker.stop();
		await closePool();
		process.exit(0);
	};
	process.on('SIGINT', () => void stop());
	process.on('SIGTERM', () => void stop());
}

/** LISTEN job_queued on a connection of its own (loop.ts ListenerFactory). */
async function pgListener({ onNotify, onLost }: ListenHandlers): Promise<JobListener> {
	const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
	// Until LISTEN is in place a failure rejects connect() or query() below; after it, it is a lost listener.
	// pg can emit 'error' and then 'end' for one drop; the loop acts on the first.
	let open = false;
	client.on('notification', onNotify);
	client.on('error', (err) => open && onLost(err));
	client.on('end', () => open && onLost(new Error('the connection ended')));
	try {
		await client.connect();
		await client.query('LISTEN job_queued');
	} catch (err) {
		client.end().catch(() => {});
		throw err;
	}
	open = true;
	return {
		close: () => {
			open = false;
			return client.end();
		}
	};
}
