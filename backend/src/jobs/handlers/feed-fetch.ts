// `feed_fetch`: fetch one data feed's new days, as the owner who set it up
// (who must still be an editor). Queued by the tick's feed scheduler
// (feeds/schedule.ts) and by "Run now" (POST /projects/:id/feeds/:feedId/run-now).
//
//   FEED_FETCHER=inline (default): fetch here, from FEED_SOURCE (fixtures
//     unless set to live), and ingest in this same transaction.
//   FEED_FETCHER=sqs (production): the worker has no internet, so hand the
//     request to the fetcher Lambda through the `fetch-requests` queue. Its
//     answer comes back on `ingest-results` and becomes a `feed_ingest` job.
//     First the job records itself and its window on the feed
//     (app_begin_feed_fetch, 029), committed on its own connection before the
//     request is sent, so the answer is checked against what was asked for, a
//     late answer to an older fetch is dropped (feed-ingest.ts, issue #31), and
//     an answer that comes back before this job commits still finds it.
//
// A CHIRPS fetch goes through the shared cell cache (208_chirps_cell_cache,
// feeds/cellCache.ts): the request names only the cells and days the cache
// lacks or holds as preliminary. When it lacks none, nothing is fetched at
// all: the feed's days are computed from the cache here, at once.
//
// A CHIRPS fetch also carries its share of the re-check of cached finals CHC
// rewrites in place (210_chirps_final_recheck, cellCache.ts RECHECK_*): the
// days its cells hold stale or untagged to read again, and, once the feed is
// caught up, a few final files to HEAD, claimed for this job. With such work
// the request goes out even when the window needs nothing (its plan all
// skips).
//
// With CHIRPS_SOURCE=mirror (mirror/source.ts; the default in dev, CI and e2e)
// a CHIRPS fetch reads our own copy of CHIRPS instead, in this job, whatever
// FEED_FETCHER says: no FetchRequest, no SQS round trip (feeds/fromMirror.ts,
// issue #604 D3). So does a CHIRPS-GEFS fetch: it reads the newest issue the
// daily GEFS pass copied (feeds/fromMirrorGefs.ts, R3-A).
//
// A CHIRPS fetch from the copy then fills the gap-filling products its
// project's runs read over the feed's cells, ERA5-Land and IMERG Late, when
// settings.gapRain asks for them (feeds/gapRainFill.ts, issue #604 R4-B).
//
// With DWS_SOURCE=store (feeds/fromGaugeRecord.ts dwsSource; the default in
// dev, CI and e2e) a DWS fetch reads its station's days from our gauge record
// store (247_gauge_record) the same way, in this job (issue #604 R3-B).
//
// A station API feed (issue #784) has no copy: it fetches inline in dev and
// through the fetcher in production (FEED_FETCHER=sqs), the request carrying
// its key sealed (feeds/credential.ts), opened only where the fetch runs.
//
// After the cutover (both of those, issue #604 R3-C) no fetch reaches the
// SQS or inline paths below, so production sets no FEED_FETCHER and has no
// fetch-requests queue (infra/feeds.tf local.per_feed_fetching). The inline
// path stays for local dev; on Lambda its live client refuses (feeds/http.ts),
// and the job dies saying why.
import { fromEpochDay, toEpochDay } from '@water-management/engine/calendar';
import { z } from 'zod';
import { planFetch, RECHECK_HEAD_DAYS, RECHECK_INTERVAL_DAYS, RECHECK_READ_DAYS, uniqueCells } from '../../feeds/cellCache.js';
import { cacheOrigin, claimRecheck, readCellCache } from '../../feeds/cellCacheStore.js';
import { chirpsProduct, type FeedConfig, type FeedSource, type GridConfig, gridCells, type StationApiConfig } from '../../feeds/config.js';
import { type CellsResult, copyWindowYears, type FetchRequest, type FetchWindow, fetchWindow, runFetch, utcToday } from '../../feeds/fetch.js';
import { DAY_SKIP } from '../../feeds/sources/chirps.js';
import { type Db, withUser } from '../../db/tx.js';
import { feedHttp, LiveFeedRequestRefusedError } from '../../feeds/http.js';
import { JobError, JobRelease } from '../errors.js';
import { fetchFromMirror } from '../../feeds/fromMirror.js';
import { fillGapProducts, fillUnitImerg } from '../../feeds/gapRainFill.js';
import { fetchGefsFromMirror } from '../../feeds/fromMirrorGefs.js';
import { fetchEcmwfFromMirror } from '../../feeds/fromMirrorEcmwf.js';
import { fetchEt0FromMirror } from '../../feeds/fromMirrorEt0.js';
import { ingestResult } from '../../feeds/ingest.js';
import { chirpsSource } from '../../mirror/source.js';
import { dwsSource, fetchFromGaugeRecord } from '../../feeds/fromGaugeRecord.js';
import { beginFeedFetch, beginStationFetch, feedForJob, takeFeedFetch } from '../../feeds/store.js';
import { logEvent } from '../../logging/logEvent.js';
import { defineHandler } from '../registry.js';
import { feedFetcher, type FetchRequestMessage, sendToQueue } from '../transport.js';

export const FeedFetchPayload = z.object({ feedId: z.string().uuid() }).strict();

// One pending fetch per feed: the key lives in feeds/store.ts, so the ingest (which queues a backfill's next window) shares it.
export { feedFetchDedupeKey } from '../../feeds/store.js';

/**
 * The fetch-requests FIFO queue's message group for a source: its host. SQS
 * delivers one message of a group at a time, so the fetcher runs at most one
 * fetch per host at once, across all its instances: CHC (CHIRPS and
 * CHIRPS-GEFS) asked for one file at a time and about one request a second in
 * total (2026-10-27, issue #604), which the live client's own pacing
 * (feeds/http.ts PACE_*) holds within an instance. DWS is its own group, so a
 * CHIRPS backfill doesn't hold up a gauge's fetch. Across Lambdas (the Python
 * mirror-ingest asks CHC too), the fetcher takes CHC's shared request slot
 * (feeds/hostSlot.ts) on top of this. A station API feed (issue #784) is
 * grouped by its URL's host, `station:<host>`: one fetch at a time to each
 * station provider, never queued behind CHC's or DWS's (and taking no CHC
 * slot). At most 128 characters, SQS's limit for a group id.
 */
export function fetchGroup(source: FeedSource, config?: FeedConfig): string {
	if (source === 'dws') return 'dws';
	if (source === 'station_api') {
		const host = URL.parse((config as StationApiConfig | undefined)?.url.replace(/\{(station|start|end)\}/g, 'x') ?? '')?.hostname;
		return `station:${host || 'unknown'}`.slice(0, 128);
	}
	return 'chc';
}

/**
 * The queue a fetch request goes to (issue #784): station API feeds have their own
 * (STATION_FETCH_REQUESTS_QUEUE_URL) with its own fetcher trigger (infra/feeds.tf, "Station fetches apart"), so a
 * project's slow station hosts can't hold the trigger that CHIRPS and DWS fetches use; every other source goes to
 * fetch-requests. A station fetch never falls back to the shared queue: with its queue unset it fails (feedFetchHandler).
 */
export function fetchQueue(source: FeedSource, env: Record<string, string | undefined> = process.env): { url: string | undefined; name: string } {
	return source === 'station_api'
		? { url: env.STATION_FETCH_REQUESTS_QUEUE_URL, name: 'STATION_FETCH_REQUESTS_QUEUE_URL' }
		: { url: env.FETCH_REQUESTS_QUEUE_URL, name: 'FETCH_REQUESTS_QUEUE_URL' };
}

/**
 * Per-project fairness on the station queue (issue #784 follow-up, 363_station_feed_fairness): a project has at most
 * this many station fetches out at once (sent to the station queue, answer not yet applied). Every project's station
 * feeds share the station queue's 2 fetcher executions (infra/feeds.tf), so without it a project with many feeds on
 * slow hosts queued all of them ahead of another project's one feed; now another project's feed waits behind at most
 * this many of each project's. Equal to those 2 executions, so a project alone still uses them both.
 */
export const STATION_FETCHES_PER_PROJECT = 2;

/** How long a station fetch with no place in its project's share waits before it asks again (JobRelease). */
export const STATION_TURN_WAIT_SECONDS = 30;

export const feedFetchHandler = defineHandler({
	role: 'editor',
	payload: FeedFetchPayload,
	async run({ db, job, payload, deadline }) {
		const feed = await feedForJob(db, job.projectId, payload.feedId);
		// Removed or switched off since it was queued: nothing to do.
		if (!feed || !feed.enabled) return;
		// Paused since it was queued (or retried after the pause landed): 341's pause holds every fetch, not only the
		// scheduler's and Fetch now's (issue #943). Ends done, fetching nothing; the scheduler picks it up after a resume.
		if (await planPaused(db, job.projectId)) {
			logEvent('info', { event: 'feed_fetch_paused', feedId: feed.id, fetchJobId: job.id });
			return;
		}
		const today = utcToday();
		// A CHIRPS feed reading our copy reads whole years a window (fetch.ts COPY_CELL_YEARS), not CHC's 120 days.
		const fromCopy = feed.source === 'chirps' && chirpsSource() === 'mirror';
		const copyYears = fromCopy ? copyWindowYears(copyCellCount(feed.config)) : undefined;
		const window = fetchWindow(feed.source, feed.config, feed.lastDataDate, today, feed.readThrough, feed.finalThrough, { copyYears });
		const request: FetchRequest = { source: feed.source, config: feed.config, ...window, today };
		// A station API feed's key travels sealed (feeds/credential.ts): only the fetcher (or this worker, inline in dev) opens it.
		if (feed.source === 'station_api') Object.assign(request, { feedId: feed.id, credential: feed.credential ?? null });
		if (fromCopy) {
			const started = Date.now();
			const outcome = await fetchFromMirror(db, feed, window, { jobId: job.id, today });
			logCopyRead(feed.id, job.id, feed.source, window, outcome, started);
			// The gap-filling products its project's runs read over this feed's cells (issue #604 R4-B, feeds/gapRainFill.ts):
			// each product's outcome is recorded on the feed (last_meta, 254), and the fill stops in time for this job's deadline.
			await fillGapProducts(db, feed, { jobId: job.id, today, deadline: deadline ?? null });
			// A land unit's IMERG (issue #1007, feeds/gapRainFill.ts fillUnitImerg): when this feed writes the CHIRPS of a
			// unit whose satellite rain reads IMERG, IMERG Final and Late over its cells, with the same budget and outcome record.
			await fillUnitImerg(db, feed, { jobId: job.id, today, deadline: deadline ?? null });
			return;
		}
		// CHIRPS-GEFS from the copy too (issue #604 R3-A): the newest issue the daily GEFS pass copied, read in this job.
		if (feed.source === 'chirps_gefs' && chirpsSource() === 'mirror') {
			const started = Date.now();
			const outcome = await fetchGefsFromMirror(db, feed, window, { jobId: job.id, today });
			logCopyRead(feed.id, job.id, feed.source, window, outcome, started);
			return;
		}
		// ECMWF ENS (issue #604 R4-C): only ever from the copy, whatever CHIRPS_SOURCE says (there is no per-feed path).
		if (feed.source === 'ecmwf_ens') {
			await fetchEcmwfFromMirror(db, feed, window, { jobId: job.id, today });
			return;
		}
		// Daily reference ET (issue #604 R5-E): only ever from the copy (AgERA5, NASA POWER on its newest days).
		if (feed.source === 'agera5_et0') {
			await fetchEt0FromMirror(db, feed, window, { jobId: job.id, today });
			return;
		}
		// DWS from our gauge record store (issue #604 R3-B).
		if (feed.source === 'dws' && dwsSource() === 'store') {
			await fetchFromGaugeRecord(db, feed, window, { jobId: job.id, today });
			return;
		}
		if (feed.source === 'chirps') {
			const product = chirpsProduct(feed.config);
			const cells = uniqueCells(gridCells(feed.config as GridConfig));
			const origin = cacheOrigin();
			const plan = planFetch(cells, await readCellCache(db, origin, product, cells, window), window);
			// HEADs only once the feed is caught up (a CHIRPS day is yesterday at best), so a backfill's windows don't carry them.
			const caughtUp = window.end >= fromEpochDay(toEpochDay(today) - 1);
			const recheck = await claimRecheck(db, feed.id, origin, product, cells, {
				heads: caughtUp ? RECHECK_HEAD_DAYS : 0,
				reads: RECHECK_READ_DAYS,
				intervalDays: RECHECK_INTERVAL_DAYS
			});
			if (!plan && !recheck) {
				// The cache holds every day the window can use, final: no fetch. In
				// production this still counts as the feed's newest fetch, so a late
				// answer to an older one is dropped (feed-ingest.ts).
				if (feedFetcher() === 'sqs') {
					await beginFeedFetch(db, feed.id, job.id, window);
					await takeFeedFetch(db, feed.id, job.id);
				}
				const fromCache: CellsResult = { ok: true, cells: { product, startDate: window.start, read: '', cells: [], values: [] }, meta: { product } };
				await ingestResult(db, feed, fromCache, window, { cacheOnly: true });
				return;
			}
			const grid = (cs: typeof cells) => cs.map((c): [number, number] => [c.row, c.col]);
			// Only re-check work: every cell, every day skipped, so the window reads nothing.
			const days = toEpochDay(window.end) - toEpochDay(window.start) + 1;
			request.cells = plan ? { cells: grid(plan.cells), plan: plan.plan } : { cells: grid(cells), plan: DAY_SKIP.repeat(days) };
			if (recheck) request.recheck = { cells: grid(cells), head: recheck.head, read: recheck.read };
		}
		if (feedFetcher() === 'sqs') {
			const queue = fetchQueue(feed.source);
			// No retry fixes a missing station queue (station API feeds switched off on this server, or Terraform not
			// applied): fail at once, before recording a fetch that can't go out, and never use the shared queue.
			if (feed.source === 'station_api' && !queue.url) {
				throw new JobError('station API feeds have no fetch queue on this server (STATION_FETCH_REQUESTS_QUEUE_URL is not set): they are off here', { retry: false });
			}
			// Committed now, on its own connection, before the request leaves (as
			// report-render.ts commits its token): the answer is applied only if
			// app_take_feed_fetch finds this record, and it can't see one this
			// job's transaction hasn't committed. A failure can come back in a
			// third of a second, and an answer that beat the commit, or met a
			// job that rolled back after sending (a lost lease, a timeout), was
			// dropped without a trace: the feed never showed the failure.
			// A station fetch also needs a place in its project's share of the station queue (363): without one it
			// records nothing and goes back to the job table, its attempt given back, to ask again.
			if (feed.source === 'station_api') {
				const placed = await withUser(job.actingUserId, (tx) => beginStationFetch(tx, feed.id, job.id, window, STATION_FETCHES_PER_PROJECT));
				if (!placed) throw new JobRelease('waiting for its project’s other station fetches', STATION_TURN_WAIT_SECONDS);
			} else {
				await withUser(job.actingUserId, (tx) => beginFeedFetch(tx, feed.id, job.id, window));
			}
			const message: FetchRequestMessage = { v: 1, type: 'fetch', fetchJobId: job.id, feedId: feed.id, feedVersion: feed.version, request };
			try {
				// One message group per source host (fetchGroup): the FIFO queue hands the fetcher one fetch per group at a time (infra/feeds.tf).
				await sendToQueue(queue.url, queue.name, message, { group: fetchGroup(feed.source, feed.config), dedupe: job.id });
			} catch (err) {
				// Nothing went out: withdraw the record, so the feed isn't held as
				// "a fetch is still out" (fromBoundary.ts, fromUnits.ts) by an
				// answer that can't come. The job's retry records it again.
				await withUser(job.actingUserId, (tx) => takeFeedFetch(tx, feed.id, job.id)).catch(() => {});
				throw err;
			}
			return;
		}
		// Inline: the fetch holds this transaction open for its duration, which
		// is fine locally (fixtures answer at once); production never does this.
		// On Lambda a live client refuses (feeds/http.ts): a worker configured to
		// fetch a source itself is a bug no retry fixes, so the job is dead at once,
		// saying why (issue #604 R3-C).
		let http;
		try {
			http = await feedHttp();
		} catch (err) {
			if (err instanceof LiveFeedRequestRefusedError) {
				throw new JobError(
					feed.source === 'station_api'
						? 'this worker may not ask a station’s API itself: production hands station API feeds to the fetcher (FEED_FETCHER=sqs)'
						: `this worker may not fetch ${feed.source} from the source itself: production reads it from our copy or store (CHIRPS_SOURCE=mirror, DWS_SOURCE=store) or hands it to the fetcher (FEED_FETCHER=sqs)`,
					{ retry: false }
				);
			}
			throw err;
		}
		await ingestResult(db, feed, await runFetch(request, http), window, { fetchJobId: job.id });
	}
});

/** Whether the project's operations are paused past Free's live catchments (341 app_project_plan_paused). */
async function planPaused(db: Db, projectId: string): Promise<boolean> {
	const { rows } = await db.query<{ paused: boolean }>('SELECT app_project_plan_paused($1) IS NOT NULL AS paused', [projectId]);
	return rows[0]?.paused ?? false;
}

/** A CHIRPS feed's grid cells, for its window's size; a config that names none (refused by the read, fetchFromMirror) counts as one. */
function copyCellCount(config: unknown): number {
	try {
		return uniqueCells(gridCells(config as GridConfig)).length;
	} catch {
		return 1;
	}
}

/**
 * One line per CHIRPS or CHIRPS-GEFS fetch read from our copy (CHIRPS_SOURCE=mirror). The fetcher Lambda logs
 * feed_fetched for the fetches it makes; a fetch from the copy runs in the worker and, without this, left no trace
 * in any log, so after the cutover nothing showed whether the feeds were reading the copy (#618 5a, 2026-11-02).
 * `outcome` is the reader's: `ingested` (merged, or a failure recorded on the feed) or `not_ready` (no manifest yet).
 */
function logCopyRead(feedId: string, fetchJobId: string, source: FeedSource, window: FetchWindow, outcome: string, started: number): void {
	logEvent('info', { event: 'feed_copy_read', feedId, fetchJobId, source, start: window.start, end: window.end, outcome, ms: Date.now() - started });
}
