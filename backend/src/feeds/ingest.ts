// Apply a fetch's result to its feed, inside the job's transaction as the
// feed's acting user: merge the days into the target series through the same
// path as POST /projects/:id/series/merge (series/merge.ts mergeSeries), then
// record the feed's health. The merge replaces only days this feed wrote
// itself, and fills empty ones: an uploaded or imported value is kept, and
// counted in last_meta.kept (031_feed_days, #30). The change history
// (030_history.sql) gets a series.merged event for days that changed (no
// series revision: a feed's merges are append-mostly and would push a
// person's restore points out) and a feed.failed event when a working feed
// starts failing, not on every failed attempt after that. A failed fetch records the failure and writes no
// series data. The result is validated first: in production it arrived over a
// queue from the fetcher Lambda, so it is untrusted input. An answer holding a
// day after the newest the source can have (latestDay), or a day outside the
// window the fetch asked for, is refused whole (issue #31). The window comes
// from our side, never from the answer: the inline fetch passes its own, and
// the production feed_ingest job claims the one its feed_fetch job recorded
// (store.ts takeFeedFetch), which also drops any answer but the newest
// fetch's. A successful answer records the window's end as last_meta.through,
// how far the feed has read, so fetchWindow moves past empty days (#29).
//
// A CHIRPS answer may say how far its leading days are final
// (meta.finalThrough, fetchChirps). A final value is never revised, so the
// feed keeps that as last_meta.finalThrough and fetchWindow doesn't re-read
// those days (issue #69). The fetcher's claim is checked first
// (finalThroughAfter): it must be a day of this answer, from the window's
// first day, with a value on every day up to it. Only our own value is
// stored, never the fetcher's key.
//
// A forecast result (CHIRPS-GEFS, or the ECMWF ENS mean, config.ts
// FORECAST_DAYS) is one whole issue, keyed by its issue date: its days
// start on that date and number at most the source's FORECAST_DAYS. The newest issue merged
// wins: an older one (the ingest-results queue does not keep order, and a
// fetch before the day's is out reads yesterday's) is dropped without
// touching the series, so it never overwrites a newer forecast's days; the
// feed records only that it was checked (last_attempt_at).
//
// A CHIRPS feed writes one product and version (feeds/config.ts
// feedProvenance) and the series records it (032_series_provenance.sql). A
// target that holds values of another product or version, or an unrecorded
// one, is never merged into: the fetch is recorded as failed, saying so,
// unless an owner confirmed replacing the series (data_feed.replace_series_from
// names what it held then). While it still holds exactly that, the fetched
// days are **staged** (feed_stage), not written into the live series, which
// keeps its old values and label: a run meanwhile uses the whole old record,
// never a partial new one. When the backfill reaches the newest day the
// source can have, the stage is swapped in whole, in this transaction (the
// old values kept as a `feed_replace` series revision, the label changed,
// the confirmation used up, the stage deleted). The fit record then flags the
// forcing as changed (engine fitRecordStatus), and the run comparison notes
// the new version.
//
// A feed given new cells (another box, the catchment boundary's, a unit's
// redrawn parcel) never splices them onto days it wrote over its old ones:
// an owner confirms re-reading its whole record over them
// (replace_series_from 'area:…', 296_feed_area_replace; routes.ts areaCheck).
// Those days are staged the same way, in the version the series already
// holds (none, for a reference ET feed, with each day's product), and the
// swap replaces only the feed's own days, keeping a person's
// (series/replace.ts replaceFeedRecord).
//
// A CHIRPS answer to a request with `cells` (the cell cache, 208) carries
// each cell's own values, not the feed's mean (fromCells below). They are
// checked (the days inside the window, the cells the feed's own), merged into
// the shared cache through chirps_cache_merge, and the feed's days are then
// computed from the cache (cellCache.ts seriesFromCache) into the answer the
// rest of the ingest has always taken: from there on nothing differs.
//
// CHC rewrites published finals in place, with no version bump. A
// cell-cache answer may carry a re-check (210_chirps_final_recheck, claimed
// by the fetch job, feed-fetch.ts): the tags of final files HEADed, and days
// read again at the feed's cells. It is applied with the merge
// (chirps_recheck_apply), the one path that replaces a cached final; each day
// whose cached finals changed is logged in chirps_revision. Every CHIRPS
// ingest then recomputes, from the cache, the logged days its feed hasn't
// seen yet (refreshRevisedDays, last_meta.revisionXmin) and merges them into
// its series with a series.merged event naming the revision, so a run's
// inputs (the series hash) and the project's History show it. A feed whose
// cells still hold stale finals fetches again in a minute.
//
// Days that changed in the live series (a merge, or the swap) go through the
// new-data hook (series/newData.ts onSeriesDaysChanged), which queues the project's
// debounced automatic re-run when it has them on (WP-2.11). Staged days don't:
// a run can't see them yet.
import { provenanceKey, provenanceLabel, type SeriesProvenance, isIsoDate } from '@water-management/engine';
import { fromEpochDay, toEpochDay } from '@water-management/engine/calendar';
import type { Db } from '../db/tx.js';
import { ApiError } from '../http/errors.js';
import { lockSeries, recordAudit, seriesSubject } from '../history/record.js';
import {
	bodyOrigin,
	type DayRuns,
	feedDaysSql,
	feedProductDays,
	hasValues,
	MAX_SERIES_VALUES,
	mergeDaily,
	mergeSeries,
	type ProductDays,
	rowProvenance,
	runParams,
	SeriesBody,
	valueRuns
} from '../series/merge.js';
import { onSeriesDaysChanged } from '../series/newData.js';
import { replaceFeedRecord, replaceSeries } from '../series/replace.js';
import { unitFeedProblem } from './unitFeed.js';
import { REVISION_REFRESH_DAYS, seriesFromCache, uniqueCells } from './cellCache.js';
import { applyRecheck, type CacheOrigin, cacheOrigin, mergeCellCache, readCellCache, revisedDays, revisionMarkNow, staleLeft } from './cellCacheStore.js';
import {
	bboxCellCount,
	chirpsProduct,
	FORECAST_DAYS,
	type FeedSource,
	feedProvenance,
	feedSourceText,
	type GridConfig,
	gridCells,
	isAreaReplace,
	isForecastSource,
	SOURCES,
	type StationApiConfig
} from './config.js';
import { stationLastDay } from './sources/station.js';
import { CellsResult, chirpsPendingFrom, CopyCellsResult, fetchFailure, FetchResult, type FetchWindow, gridRead, utcToday } from './fetch.js';
import { enqueueJob } from '../jobs/queue.js';
import { type FeedRow, feedFetchDedupeKey, feedReplaceDone, lockFeedIssued, recordFeedChecked, recordFeedResult, seriesAccepts } from './store.js';

/** A backfill's next window waits this long, so one fetch after another never floods the source (or a test's tick). */
export const BACKFILL_NEXT_SECONDS = 60;
/**
 * A station API feed's backfill (issue #784) asks a URL anyone with an account may type, up to
 * STATION_MAX_REQUESTS requests a window, so its windows chain slowly: ten minutes apart, at most 144 a day.
 */
export const STATION_BACKFILL_NEXT_SECONDS = 600;
/**
 * After this many windows in a row that wrote no day of rain, a station feed's backfill stops chaining and goes on
 * at its daily fetch (its read position, last_meta.through, still moves on), so a far start date over an empty
 * answer costs a day's fetch, not a chain of them. A window with rain resets the count (last_meta.emptyWindows).
 */
export const STATION_EMPTY_WINDOWS_MAX = 3;
/**
 * A CHIRPS window the cell cache held whole asked the source for nothing, so
 * the next one needn't wait to spare it: a backfill over cells another feed
 * already read goes at the worker's pace, not a window a minute (a 1981–2026
 * record in minutes rather than hours). Still a delay, so a test's tick (or
 * a worker's) never runs the whole chain in one go.
 */
export const CACHED_NEXT_SECONDS = 5;
/**
 * A CHIRPS window read from our own copy (feeds/fromMirror.ts) asked nothing
 * external, so the next one is due at once: the worker goes straight on to it
 * (jobs/runner.ts drains what comes due within its budget). Fair to other
 * jobs all the same: the claim takes the oldest run_after first, and a job's
 * run_after is the moment it was queued (queue.ts enqueueJob,
 * clock_timestamp()), so a job queued while a window ran goes before that
 * window's successor. A test's tick (maxJobs 25) may now run a short chain
 * through; a backfill from 1981 is a handful of windows (fetch.ts
 * COPY_CELL_YEARS).
 */
export const COPY_NEXT_SECONDS = 0;

/**
 * A fetch whose window stopped short of the newest day the source can have
 * (a backfill capped at one window's days: 120 for CHIRPS) queues the next
 * window at once instead of waiting a day. Without this a replaced series
 * (issue #40 part c), or a feed with an early start date, took one window a
 * day: months for a CHIRPS record back to 1981. Each answer moves the window
 * on (its end is recorded as `through`), so the chain ends when the feed is
 * caught up. As the acting user, in the ingest's transaction.
 */
/**
 * The window reached the newest day the source can have: a CHIRPS or reference
 * ET day is yesterday at best (fetch.ts fetchWindow ends there), a DWS day
 * today. Before 296 an `agera5_et0` feed was measured against today, which its
 * window never reaches, so it queued another fetch a minute after every one.
 */
const caughtUp = (feed: FeedRow, window: FetchWindow) => window.end >= newestPossibleDay(feed);

/**
 * The newest day a feed's window can end on now, as fetchWindow ends it: yesterday for CHIRPS and reference ET,
 * today for DWS, and for a station API feed the newest rain day its station can have finished (sources/station.ts
 * stationLastDay, the same function fetchWindow ends its window with), so a caught-up station feed never queues
 * another fetch at once (the chain 296 broke for agera5_et0).
 */
function newestPossibleDay(feed: FeedRow): string {
	const today = utcToday();
	if (feed.source === 'station_api') return stationLastDay((feed.config as StationApiConfig).format, Date.now(), today);
	return feed.source === 'chirps' || feed.source === 'agera5_et0' ? fromEpochDay(toEpochDay(today) - 1) : today;
}

async function continueBackfill(db: Db, feed: FeedRow, window: FetchWindow, delaySeconds: number, more = false, emptyWindows = 0): Promise<void> {
	// `more`: a caught-up CHIRPS feed with re-check work left (stale finals to read, revised days to refresh).
	if (isForecastSource(feed.source) || (caughtUp(feed, window) && !more)) return;
	// A station feed: slower, and not at all after STATION_EMPTY_WINDOWS_MAX empty windows (its daily fetch goes on).
	if (feed.source === 'station_api') {
		if (emptyWindows >= STATION_EMPTY_WINDOWS_MAX) return;
		delaySeconds = Math.max(delaySeconds, STATION_BACKFILL_NEXT_SECONDS);
	}
	await enqueueJob(db, {
		projectId: feed.projectId,
		kind: 'feed_fetch',
		payload: { feedId: feed.id },
		dedupeKey: feedFetchDedupeKey(feed.id),
		delaySeconds
	});
}

/** The newest day a source can have on `today` (UTC): a forecast's last day (CHIRPS-GEFS's 16th, ECMWF's 15th), else today. */
export function latestDay(source: FeedSource, today: string): string {
	return isForecastSource(source) ? fromEpochDay(toEpochDay(today) + FORECAST_DAYS[source] - 1) : today;
}

export interface IngestOutcome {
	merged: number;
	lastDate: string | null;
}

const INVALID = 'the fetcher’s answer was not valid, so nothing was written';

/** A forecast result is one issue: days from its issue date (meta.issued), at most the source's FORECAST_DAYS of them. */
const isKeyedIssue = (r: { startDate: string | null; values: unknown[]; meta: Record<string, string | number> }, days: number) =>
	r.startDate === null || (r.meta.issued === r.startDate && r.values.length <= days);

/** Record a failed fetch; the first failure after a success (or ever) goes in the project's history too. */
async function failed(db: Db, feed: FeedRow, error: string): Promise<IngestOutcome> {
	const { rows } = await db.query<{ n: number }>('SELECT consecutive_failures AS n FROM data_feed WHERE id = $1', [feed.id]);
	await recordFeedResult(db, feed.id, { ok: false, error });
	if ((rows[0]?.n ?? 0) === 0) {
		await recordAudit(db, feed.projectId, 'feed.failed', { feedId: feed.id, source: feed.source, targetKind: feed.targetKind, targetName: feed.targetName, error });
	}
	return { merged: 0, lastDate: null };
}

type OkResult = Extract<FetchResult, { ok: true }>;

/**
 * The feed's final marker after this answer (CHIRPS only, else null): the last
 * day through which its series holds final values, every day from before the
 * window on. The answer's claim (meta.finalThrough) stands only when it is a
 * real day of the answer, which starts on the window's first day and has a
 * value on every day up to it; anything else is ignored, as if the answer
 * made no claim. The feed's previous marker carries on when it reaches the
 * day before the window (the window started after it, fetchWindow): the
 * later of the two. A marker that stops short of the window leaves days
 * between that this answer didn't read: while one of them may still be
 * preliminary in the series (fetch.ts chirpsPendingFrom, which fetchWindow
 * starts from, so this is a window that couldn't), the marker stays where it
 * is, never passing a day not known final (issue #604 R3-C). Otherwise (no
 * day of the feed's between, or one past CHIRPS_FINAL_REACH_DAYS, given up)
 * only the answer's claim counts.
 *
 * The ingest can't tell a final value from a preliminary one: the answer's
 * days are only numbers, and in production they come from the fetcher
 * Lambda, the one side that read the files. So a wrong claim is believed.
 * That is bounded: the claim can only cover days of this answer with a
 * value, the fetcher is our own code and the only role granted sending to
 * `ingest-results` (infra/feeds.tf), and a wrong one costs only that those
 * days aren't re-read until the feed's place, product or series changes
 * (which clears the marker); no value is written that the answer didn't
 * carry.
 */
export function finalThroughAfter(feed: FeedRow, result: OkResult, window: FetchWindow): string | null {
	if (feed.source !== 'chirps') return null;
	const claim = result.meta.finalThrough;
	let reported: string | null = null;
	if (isIsoDate(claim) && result.startDate === window.start) {
		const idx = toEpochDay(claim) - toEpochDay(window.start);
		if (idx >= 0 && idx < result.values.length && result.values.slice(0, idx + 1).every((v) => v !== null)) reported = claim;
	}
	const prev = feed.finalThrough;
	if (prev !== null && prev >= fromEpochDay(toEpochDay(window.start) - 1)) return reported !== null && reported > prev ? reported : prev;
	const pending = chirpsPendingFrom(prev, feed.lastDataDate ?? null, (feed.config as GridConfig | undefined)?.startDate);
	if (pending !== null && pending < window.start) return prev;
	return reported;
}

/** The fetcher's meta without the keys only we write (a fetcher's `finalThrough` is a claim, checked above, never stored as is). */
function fetcherMeta(result: OkResult): Record<string, string | number> {
	const { finalThrough: _claim, revisionXmin: _ours, emptyWindows: _count, ...rest } = result.meta;
	return rest;
}

/** Our `revisionXmin` (refreshRevisedDays) added to the meta, when there is one. */
const withRevision = (meta: Record<string, string | number>, xmin: string | null) => (xmin ? { ...meta, revisionXmin: xmin } : meta);

/**
 * Recompute, from the cell cache, the days whose cached finals were revised
 * since this CHIRPS feed last looked (chirps_revision, from
 * feed.revisionXmin; cellCacheStore.ts revisedDays), and merge them into its
 * series: only days the series already holds, on or after the config's start
 * date, and only the feed's own days (feedId), so an upload is kept and no
 * empty day is filled. A change goes in the History as series.merged with
 * `chirpsRevision` (how many days, first and last), and through the new-data
 * hook. Returns where to look from next (last_meta.revisionXmin) and whether
 * days were left for the next fetch (at most REVISION_REFRESH_DAYS a time);
 * or the reason to fail the fetch.
 */
async function refreshRevisedDays(db: Db, feed: FeedRow, origin: CacheOrigin, writes: SeriesProvenance | null): Promise<{ next: string; more: boolean } | { error: string }> {
	const config = feed.config as GridConfig;
	const product = chirpsProduct(config);
	const { days, next, more } = await revisedDays(db, origin, product, feed.revisionXmin ?? null, REVISION_REFRESH_DAYS);
	if (!days.length) return { next, more };
	const cur = await lockSeries(db, feed.projectId, feed.targetKind, feed.targetName);
	if (!cur) return { next, more };
	const s0 = toEpochDay(cur.startDate);
	const held = days.filter((d) => (!config.startDate || d >= config.startDate) && (cur.values[toEpochDay(d) - s0] ?? null) !== null);
	if (!held.length) return { next, more };
	const first = held[0]!;
	const last = held.at(-1)!;
	const cells = gridCells(config);
	const view = await readCellCache(db, origin, product, uniqueCells(cells), { start: first, end: last });
	const f0 = toEpochDay(first);
	const values: (number | null)[] = new Array(toEpochDay(last) - f0 + 1).fill(null);
	const { noData } = gridRead(config);
	try {
		for (const d of held) values[toEpochDay(d) - f0] = seriesFromCache(cells, view, { start: d, end: d }, noData).values[0] ?? null;
	} catch (err) {
		return fetchFailure(err, config) as { error: string };
	}
	const unit = SOURCES[feed.source].unit;
	const body = SeriesBody.parse({ kind: feed.targetKind, name: feed.targetName, unit, startDate: first, values });
	try {
		const r = await mergeSeries(db, feed.projectId, body, {
			keepOnNull: true,
			feedId: feed.id,
			origin: bodyOrigin({ ...body, source: feedSourceText(feed.source, feed.config) }),
			...(writes ? { provenance: writes } : {})
		});
		const subject = seriesSubject(r.meta, r.before, r.after, { feedId: feed.id, source: feed.source, chirpsRevision: { days: held.length, first, last } });
		if (subject.daysChanged) {
			await recordAudit(db, feed.projectId, 'series.merged', subject);
			await onSeriesDaysChanged(db, feed.projectId, { seriesId: r.meta.id, kind: r.meta.kind, name: r.meta.name, daysChanged: subject.daysChanged as number, via: 'feed' });
		}
	} catch (err) {
		if (!(err instanceof ApiError)) throw err;
		return { error: `the series could not take the revised days: ${err.message}` };
	}
	return { next, more };
}

/** Our keys added to the meta: `finalThrough` only when there is one. */
const withFinal = (meta: Record<string, string | number>, finalThrough: string | null) => (finalThrough ? { ...meta, finalThrough } : meta);

/**
 * A skipNoData box's `cellsUsed` (how many of its cells had data), checked
 * against the box and against the feed's previous fetch. The sea mask is
 * static, and a fetch checks only its own days (sources/chirps.ts
 * NoDataPolicy), so a land cell that lost its data between two fetches shows
 * only here: the count changed. Returns the count to record (the previous one
 * carried forward when this answer read no day), or the reason to refuse the
 * answer. Every other feed records none.
 */
function checkCellsUsed(feed: FeedRow, result: OkResult): { cellsUsed: number | null } | { error: string } {
	const grid = feed.source === 'dws' || feed.source === 'station_api' ? null : (feed.config as GridConfig);
	const prev = feed.cellsUsed ?? null;
	if (!grid?.bbox || !grid.skipNoData) return { cellsUsed: null };
	const got = result.meta.cellsUsed;
	if (got === undefined && result.startDate === null) return { cellsUsed: prev };
	if (typeof got !== 'number' || !Number.isInteger(got) || got < 1 || got > bboxCellCount(grid.bbox).cells) return { error: INVALID };
	if (prev !== null && got !== prev) {
		return {
			error: `the grid had data in ${got} of the box’s cells, not ${prev} as before, so nothing was written: the sea doesn’t move, so the product’s grid has changed or a file is corrupt. Check the grid, or save the box again (or a new one) to start counting afresh`
		};
	}
	return { cellsUsed: got };
}

const STAGE_RUNS = (col: string) =>
	`(SELECT coalesce(json_agg(json_build_array(lower(r) - DATE '1970-01-01', upper(r) - DATE '1970-01-01') ORDER BY r), '[]') FROM unnest(${col}) r)`;

/**
 * A confirmed replacement's fetch (see the header): merge the days into the
 * feed's stage, and swap the stage in once the backfill is caught up. The
 * live series is untouched until then.
 *
 * `area` (296_feed_area_replace): the feed re-reads its own record over new
 * cells, in the product and version it already writes (`writes`, null for a
 * source whose series carry none). The swap then replaces only the feed's own
 * days (series/replace.ts replaceFeedRecord) and keeps a person's, where a
 * version replacement (#40c) replaces the series whole. Either way the stage
 * records which reference ET product read each day (an `agera5_et0` feed's
 * dayProducts, 292), so the swap rebuilds the series' product days with the
 * record.
 */
async function stageReplacement(
	db: Db,
	feed: FeedRow,
	result: OkResult,
	window: FetchWindow,
	writes: SeriesProvenance | null,
	held: SeriesProvenance | null,
	nextSeconds: number,
	area = false
): Promise<IngestOutcome> {
	const { rows } = await db.query<{ startDate: string; values: (number | null)[]; agera5: DayRuns; power: DayRuns }>(
		`SELECT to_char(start_date, 'YYYY-MM-DD') AS "startDate", "values", ${STAGE_RUNS('agera5_days')} AS agera5, ${STAGE_RUNS('power_days')} AS power
		 FROM feed_stage WHERE feed_id = $1 FOR UPDATE`,
		[feed.id]
	);
	let stage: { startDate: string; values: (number | null)[] } | null = rows[0] ? { startDate: rows[0].startDate, values: rows[0].values } : null;
	let products: ProductDays = { agera5: rows[0]?.agera5 ?? [], power: rows[0]?.power ?? [] };
	let lastDate: string | null = null;
	let lastValue: number | null = null;
	let merged = 0;
	const unit = SOURCES[feed.source].unit;
	if (result.startDate !== null && result.values.some((v) => v !== null)) {
		// Canonical unit, as a series is stored (series/merge.ts).
		const body = SeriesBody.parse({ kind: feed.targetKind, name: feed.targetName, unit, startDate: result.startDate, values: result.values });
		const incoming = { startDate: body.startDate, values: body.values };
		const next = mergeDaily(stage, incoming, { keepOnNull: true });
		if (next.values.length > MAX_SERIES_VALUES) return failed(db, feed, `the series could not take the new days: series would exceed ${MAX_SERIES_VALUES} days`);
		// The product of each day written now (none named: unknown); every staged day stays in the stage's span.
		const span: DayRuns = [[toEpochDay(next.startDate), toEpochDay(next.startDate) + next.values.length]];
		const dayProducts = feed.source === 'agera5_et0' ? result.dayProducts : undefined;
		products = feedProductDays(products, span, { wrote: valueRuns(incoming), start: incoming.startDate, ...(dayProducts ? { dayProducts } : {}) });
		await db.query(
			`INSERT INTO feed_stage (feed_id, project_id, start_date, "values", product, product_version, replace_from, agera5_days, power_days)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, ${feedDaysSql(8, 9)}, ${feedDaysSql(10, 11)})
			 ON CONFLICT (feed_id) DO UPDATE SET start_date = EXCLUDED.start_date, "values" = EXCLUDED."values",
				agera5_days = EXCLUDED.agera5_days, power_days = EXCLUDED.power_days, updated_at = now()`,
			[
				feed.id,
				feed.projectId,
				next.startDate,
				next.values,
				writes?.product ?? null,
				writes?.version ?? null,
				feed.replaceFrom ?? '',
				...runParams(products.agera5),
				...runParams(products.power)
			]
		);
		stage = next;
		let lastIdx = result.values.length - 1;
		while (result.values[lastIdx] === null) lastIdx--;
		merged = result.values.filter((v) => v !== null).length;
		lastDate = fromEpochDay(toEpochDay(result.startDate) + lastIdx);
		lastValue = result.values[lastIdx]!;
	}
	const done = caughtUp(feed, window) && stage !== null;
	let meta: Record<string, string | number>;
	if (done) {
		// Caught up: the new record goes in whole, in this transaction.
		let replaced;
		// The feed is the replaced record's source (107); its values come in the stored unit.
		const origin = { source: feedSourceText(feed.source, feed.config), unit, factor: 1 };
		try {
			replaced = area
				? // Its own days re-read over the new cells; a person's days stay (296).
					await replaceFeedRecord(
						db,
						feed.projectId,
						{ kind: feed.targetKind, name: feed.targetName, unit, provenance: writes, origin },
						stage!,
						products,
						{ feedId: feed.id, audit: { feedId: feed.id, source: feed.source, area: true } }
					)
				: await replaceSeries(
						db,
						feed.projectId,
						{ kind: feed.targetKind, name: feed.targetName, unit, startDate: stage!.startDate, values: stage!.values, provenance: writes, origin },
						{ revisionReason: 'feed_replace', audit: { feedId: feed.id, source: feed.source }, feedId: feed.id }
					);
		} catch (err) {
			if (!(err instanceof ApiError)) throw err;
			return failed(db, feed, `the series could not take the new days: ${err.message}`);
		}
		await db.query('DELETE FROM feed_stage WHERE feed_id = $1', [feed.id]);
		await feedReplaceDone(db, feed.id);
		// The whole new record went in: the new-data hook (series/newData.ts).
		const m = replaced.meta;
		await onSeriesDaysChanged(db, feed.projectId, { seriesId: m.id, kind: m.kind, name: m.name, daysChanged: replaced.daysChanged, via: 'feed' });
		meta = { ...fetcherMeta(result), merged, replaced: area ? 'area' : provenanceLabel(held).slice(0, 100), through: window.end };
	} else {
		meta = { ...fetcherMeta(result), merged, staged: stage?.values.length ?? 0, through: window.end };
	}
	// The revised days wait for the swap: the marker carries on, set now if there was none, so a revision between two
	// staged windows still reaches the series after it.
	meta = withRevision(withFinal(meta, finalThroughAfter(feed, result, window)), feed.revisionXmin ?? (await revisionMarkNow(db)));
	await recordFeedResult(db, feed.id, { ok: true, lastDate, lastValue, meta });
	await continueBackfill(db, feed, window, nextSeconds);
	return { merged, lastDate };
}

/**
 * A cell-cache answer as the answer the ingest has always taken (the feed's
 * mean per day, fetchChirps' meta), after merging its cells into the cache;
 * or the reason to refuse it. As the job's acting user: the merge function
 * takes it only from a running data-feed job. An answer the merge refuses
 * (a value it won't store) is rolled back to before the merge and refused
 * whole, as an invalid answer is, so the job never dies retrying it.
 */
async function fromCells(
	db: Db,
	feed: FeedRow,
	raw: unknown,
	window: FetchWindow,
	origin: CacheOrigin,
	fetchJobId: string | null,
	schema: typeof CellsResult = CellsResult
): Promise<FetchResult> {
	const parsed = schema.safeParse(raw);
	const config = feed.config as GridConfig;
	const product = chirpsProduct(config);
	if (!parsed.success || parsed.data.cells.product !== product) return { ok: false, error: INVALID };
	const answer = parsed.data.cells;
	if (answer.read.length) {
		const last = fromEpochDay(toEpochDay(answer.startDate) + answer.read.length - 1);
		const latest = latestDay(feed.source, utcToday());
		if (last > latest) return { ok: false, error: `the fetcher’s answer had days after ${latest}, so nothing was written` };
		if (answer.startDate < window.start || last > window.end) {
			return { ok: false, error: `the fetcher’s answer had days outside ${window.start} to ${window.end}, the days it was asked for, so nothing was written` };
		}
	}
	// Only the feed's own cells: an answer can't fill the cache for a place this feed doesn't read.
	const own = uniqueCells(gridCells(config));
	const mine = new Set(own.map((c) => `${c.row},${c.col}`));
	if (answer.cells.some(([r, c]) => !mine.has(`${r},${c}`))) return { ok: false, error: INVALID };
	// Lock order: the feed row (takeFeedFetch, in production), then the cache
	// rows (cell, then year), then the series (lockSeries, below). Nothing
	// takes them the other way round, so two ingests over shared cells wait
	// for each other rather than deadlock; the cache rows stay locked to commit.
	// The re-check's days read again are for all the feed's cells, in this order (feed-fetch.ts sends them so).
	const recheck = parsed.data.recheck;
	if (recheck && recheck.read.some((r) => r.values !== null && r.values.length !== own.length)) return { ok: false, error: INVALID };
	await db.query('SAVEPOINT chirps_cache_merge');
	try {
		await mergeCellCache(db, feed.id, origin, answer);
		// The re-check after the merge: the same lock order (cell rows, then file rows), and its reads are the newer.
		if (recheck && fetchJobId) await applyRecheck(db, feed.id, fetchJobId, origin, product, own, recheck);
		await db.query('RELEASE SAVEPOINT chirps_cache_merge');
	} catch (err) {
		await db.query('ROLLBACK TO SAVEPOINT chirps_cache_merge');
		// The function's own refusals (a value or a day it won't store); anything else is a real fault.
		if ((err as { code?: string }).code !== '23514') throw err;
		return { ok: false, error: INVALID };
	}
	const { noData, used } = gridRead(config);
	let days;
	try {
		days = seriesFromCache(gridCells(config), await readCellCache(db, origin, product, own, window), window, noData);
	} catch (err) {
		return fetchFailure(err, config);
	}
	const read = [...answer.read].filter((d) => d !== '-').length;
	// What the source read this time (the rest came from the cache), and what the re-check looked at, for the status panel.
	const reads = {
		daysRead: read,
		cellDaysRead: read * answer.cells.length,
		...(recheck ? { filesChecked: recheck.head.length, recheckDaysRead: recheck.read.filter((r) => r.values !== null).length } : {}),
		// The fetcher's count of re-check requests that failed (left out of its answer): shown, never fatal.
		...(typeof parsed.data.meta.recheckFailed === 'number' ? { recheckFailed: parsed.data.meta.recheckFailed } : {})
	};
	if (!days.values.length) return { ok: true, startDate: null, values: [], meta: days.prelimDays ? { days: 0, prelimDays: days.prelimDays, product, ...reads } : { days: 0, product, ...reads } };
	const meta: Record<string, string | number> = { days: days.values.length, prelimDays: days.prelimDays, product, ...used(), ...reads };
	if (days.finalThrough) meta.finalThrough = days.finalThrough;
	return { ok: true, startDate: days.startDate, values: days.values, meta };
}

/**
 * The window a cell-cache answer covers: the one asked for, or, when the
 * fetcher's time budget cut the fetch short (sources/chirps.ts
 * fetchChirpsCells: at about a request a second a long backfill window
 * doesn't fit in one invocation), the days from its start through the last
 * day it finished. Every day of that shorter window was read as planned, so
 * it is recorded as `through` and the backfill goes on from after it
 * (continueBackfill: the window no longer reaches yesterday), instead of the
 * fetch failing at the deadline and asking for the same window forever. An
 * answer that isn't a cell-cache answer of at least one day is left to
 * fromCells to refuse.
 */
export function cutWindow(raw: unknown, window: FetchWindow, schema: typeof CellsResult = CellsResult): FetchWindow {
	const parsed = schema.safeParse(raw);
	if (!parsed.success) return window;
	const { startDate, read } = parsed.data.cells;
	if (startDate !== window.start || read.length === 0) return window;
	const last = fromEpochDay(toEpochDay(startDate) + read.length - 1);
	return last < window.end ? { start: window.start, end: last } : window;
}

/**
 * `window` is what the fetch asked for. A forecast is checked by its issue
 * instead (it reads the newest issue, whatever the window), and records no
 * `through`. `origin` is where a cell-cache answer's values came from: the
 * production fetcher's answers (feed-ingest.ts) are always the real files;
 * an inline fetch's are what FEED_SOURCE reads (cellCacheStore.ts
 * cacheOrigin). `cacheOnly`: the fetch job found nothing to read and asked
 * the source for nothing (feed-fetch.ts), so a backfill goes on sooner.
 * `fromCopy`: the answer is a read of our own copy, in this job
 * (feeds/fromMirror.ts): its window may be years (CopyCellsResult, fetch.ts
 * COPY_CELL_YEARS), and the next window is due at once (COPY_NEXT_SECONDS).
 * Never set for an answer from the fetcher, which stays within CHIRPS_MAX_DAYS.
 */
export async function ingestResult(
	db: Db,
	feed: FeedRow,
	raw: unknown,
	window: FetchWindow,
	opts: { origin?: CacheOrigin; cacheOnly?: boolean; fromCopy?: boolean; fetchJobId?: string } = {}
): Promise<IngestOutcome> {
	const nextSeconds = opts.fromCopy ? COPY_NEXT_SECONDS : opts.cacheOnly ? CACHED_NEXT_SECONDS : BACKFILL_NEXT_SECONDS;
	const schema = opts.fromCopy ? CopyCellsResult : CellsResult;
	const origin = opts.origin ?? cacheOrigin();
	if (feed.source === 'chirps' && typeof raw === 'object' && raw !== null && 'cells' in raw) {
		// A fetch the fetcher's time budget cut short answered fewer days than the window: they are the window now.
		window = cutWindow(raw, window, schema);
		raw = await fromCells(db, feed, raw, window, origin, opts.fetchJobId ?? null, schema);
	}
	const parsed = FetchResult.safeParse(raw);
	if (!parsed.success || (isForecastSource(feed.source) && parsed.data.ok && !isKeyedIssue(parsed.data, FORECAST_DAYS[feed.source]))) {
		return failed(db, feed, INVALID);
	}
	const result = parsed.data;
	if (!result.ok) return failed(db, feed, result.error);
	// A day the source can't have published yet (a wrong clock or a bad
	// message) would become the feed's newest date, which only moves forward:
	// every later window would start after it and the feed would never read
	// real days again. Refuse the whole answer.
	const latest = latestDay(feed.source, utcToday());
	if (result.startDate !== null && toEpochDay(result.startDate) + result.values.length - 1 > toEpochDay(latest)) {
		return failed(db, feed, `the fetcher’s answer had days after ${latest}, so nothing was written`);
	}
	// A day the fetch didn't ask for: a bug, or an answer for another request.
	// Merging it could overwrite days the feed doesn't own (before startDate).
	if (
		!isForecastSource(feed.source) &&
		result.startDate !== null &&
		(result.startDate < window.start || fromEpochDay(toEpochDay(result.startDate) + result.values.length - 1) > window.end)
	) {
		return failed(db, feed, `the fetcher’s answer had days outside ${window.start} to ${window.end}, the days it was asked for, so nothing was written`);
	}
	if (isForecastSource(feed.source) && result.startDate !== null) {
		// ISO calendar dates compare as strings (startDate is checked; meta.issued equals it).
		const newest = await lockFeedIssued(db, feed.id);
		if (newest !== null && result.startDate < newest) {
			await recordFeedChecked(db, feed.id);
			return { merged: 0, lastDate: null };
		}
	}

	// A unit's feed (issue #482): its unit must still be a land unit of the model, or its rain has nowhere to go.
	const unitProblem = await unitFeedProblem(db, feed);
	if (unitProblem) return failed(db, feed, unitProblem);

	// Ours, not the fetcher's: checked, then carried forward in the meta both paths below record.
	const used = checkCellsUsed(feed, result);
	if ('error' in used) return failed(db, feed, used.error);
	const { cellsUsed: _claimed, ...claimedMeta } = result.meta;
	const checked: OkResult = { ...result, meta: used.cellsUsed === null ? claimedMeta : { ...claimedMeta, cellsUsed: used.cellsUsed } };

	const writes = feedProvenance(feed.source, feed.config);
	// An owner confirmed re-reading the feed's whole record over its new cells (296): staged, as a version replacement is.
	const area = isAreaReplace(feed.replaceFrom);
	if (writes || area) {
		// The version guard, on the locked row: nothing can relabel or refill it between the check and the write.
		const cur = await lockSeries(db, feed.projectId, feed.targetKind, feed.targetName);
		const held = cur ? rowProvenance({ product: cur.product ?? null, productVersion: cur.productVersion ?? null }) : null;
		if (writes && !seriesAccepts(writes, cur ? { filled: hasValues(cur.values), provenance: held } : null)) {
			if (feed.replaceFrom !== provenanceKey(held)) {
				return failed(
					db,
					feed,
					`the series holds ${provenanceLabel(held)} rainfall and this feed writes ${provenanceLabel(writes)}, so nothing was written: an owner must confirm replacing the series, or point the feed at another one`
				);
			}
			// The revised days wait for the swap (the marker carries on): the stage was computed from the cache as it is.
			return stageReplacement(db, feed, checked, window, writes, held, nextSeconds);
		}
		// The series holds what the feed writes (or nothing): its own days are re-read over the new cells, then swapped in.
		if (area) return stageReplacement(db, feed, checked, window, writes, held, nextSeconds, true);
	}

	let lastDate: string | null = null;
	let lastValue: number | null = null;
	let merged = 0;
	let kept = 0;
	if (checked.startDate !== null) {
		let lastIdx = checked.values.length - 1;
		while (lastIdx >= 0 && checked.values[lastIdx] === null) lastIdx--;
		if (lastIdx >= 0) {
			const body = SeriesBody.parse({
				kind: feed.targetKind,
				name: feed.targetName,
				unit: SOURCES[feed.source].unit,
				startDate: checked.startDate,
				values: checked.values
			});
			try {
				// keepOnNull: a day the source has no value for leaves whatever is there.
				// feedId: only this feed's own days (and empty ones) are replaced; any
				// other value, an upload or an import, is kept (031_feed_days, #30).
				// provenance: labels a new or empty series with what the feed writes.
				// origin (107_series_source.sql): a new or empty series records the feed as its source.
				// dayProducts: a reference ET feed's product for each day it writes (292_feed_et0_product_days), for a run's credits.
				const r = await mergeSeries(db, feed.projectId, body, {
					keepOnNull: true,
					feedId: feed.id,
					...(feed.source === 'agera5_et0' && checked.dayProducts ? { dayProducts: checked.dayProducts } : {}),
					origin: bodyOrigin({ ...body, source: feedSourceText(feed.source, feed.config) }),
					...(writes ? { provenance: writes } : {})
				});
				({ written: merged, kept } = r);
				const subject = seriesSubject(r.meta, r.before, r.after, { feedId: feed.id, source: feed.source });
				if (subject.daysChanged) {
					await recordAudit(db, feed.projectId, r.before ? 'series.merged' : 'series.created', subject);
					// The new-data hook (series/newData.ts): the project's automatic re-run, if it has them on.
					await onSeriesDaysChanged(db, feed.projectId, { seriesId: r.meta.id, kind: r.meta.kind, name: r.meta.name, daysChanged: subject.daysChanged as number, via: 'feed' });
				}
			} catch (err) {
				// The merge refuses before writing (e.g. the series would pass 60 000 days).
				if (!(err instanceof ApiError)) throw err;
				return failed(db, feed, `the series could not take the new days: ${err.message}`);
			}
			lastDate = fromEpochDay(toEpochDay(checked.startDate) + lastIdx);
			lastValue = checked.values[lastIdx]!;
		}
	}
	// CHIRPS: the days CHC rewrote since this feed last looked, recomputed from the cache (refreshRevisedDays).
	let revision: string | null = null;
	let more = false;
	if (feed.source === 'chirps') {
		const r = await refreshRevisedDays(db, feed, origin, writes);
		if ('error' in r) return failed(db, feed, r.error);
		revision = r.next;
		// Stale days left come back in a minute, but only after a re-check that did something (a file HEADed or a day
		// read): one whose every read failed waits for the feed's next scheduled fetch, so a broken file never spins.
		const worked = Number(checked.meta.filesChecked ?? 0) > 0 || Number(checked.meta.recheckDaysRead ?? 0) > 0;
		more = r.more || (worked && (await staleLeft(db, origin, chirpsProduct(feed.config as GridConfig), uniqueCells(gridCells(feed.config as GridConfig)))));
	}
	// A station feed counts the windows in a row that wrote no day (STATION_EMPTY_WINDOWS_MAX).
	let emptyWindows = 0;
	if (feed.source === 'station_api' && lastDate === null) {
		const { rows } = await db.query<{ n: string | null }>(`SELECT last_meta->>'emptyWindows' AS n FROM data_feed WHERE id = $1`, [feed.id]);
		const prev = Number(rows[0]?.n ?? 0);
		emptyWindows = (Number.isInteger(prev) && prev >= 0 ? prev : 0) + 1;
	}
	// Ours last, so a key of the same name in the fetcher's meta never stands.
	// emptyWindows: a station feed's windows in a row with no day written (only when there are some).
	// kept: days holding a value the feed didn't write (the panel's "kept your own values").
	// finalThrough: how far the series is final (CHIRPS; finalThroughAfter).
	// revisionXmin: where the next refresh of revised days looks from (CHIRPS; refreshRevisedDays).
	const meta =
		isForecastSource(feed.source)
			? { ...fetcherMeta(checked), merged, kept }
			: withRevision(withFinal({ ...fetcherMeta(checked), merged, kept, through: window.end, ...(emptyWindows ? { emptyWindows } : {}) }, finalThroughAfter(feed, checked, window)), revision);
	await recordFeedResult(db, feed.id, { ok: true, lastDate, lastValue, meta });
	await continueBackfill(db, feed, window, nextSeconds, more, emptyWindows);
	return { merged, lastDate };
}
