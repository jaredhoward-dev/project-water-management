// The GEFS pass: the newest complete CHIRPS-GEFS v3 issue into the rain data
// copy (issue #604 R3-A; docs/deployment.md § The data mirror). The fetcher
// Lambda runs it on its own EventBridge rule (lambda-fetcher.ts,
// `{"mode":"daily-ingest","pass":"gefs"}`, infra/feeds.tf), not after the
// preliminary pass at 03:00: CHC issues each forecast later in the morning
// (around 08:30 UTC until October 2026, 09:20 since), so a 03:00 run would
// always copy yesterday's, and the two would share one invocation's time. The rule runs a few minutes before
// the CHIRPS-GEFS feeds fall due (08:45 UTC, 111_feed_daily_only), hourly
// after to 11:38, then at 14:38, 17:38 and 20:38 for a late issue (CHC wrote
// 2026-12-15's at 17:50 UTC); a run that finds the day's issue held asks CHC
// nothing.
//
// What a run does:
//   1. Reads the index (`gefs/index.json`: the issues held, newest first).
//   2. Tries today's issue, then yesterday's, the rule the per-feed fetch
//      keeps (feeds/sources/chirps.ts fetchGefs): an issue is copied whole
//      or not at all, since CHC writes its 16 files one after another and a
//      run can catch the leading days only. An issue already held ends the
//      run (`up_to_date`). For one not held, the 16th day's file is read
//      first: when it is missing the issue isn't complete (or not out), and
//      the run moves to yesterday's. Then the other 15. Each file is opened
//      (header and strip table) and the region's rows read across the whole
//      width (sources/tiff.ts readRows), about 6 requests (two for the header
//      and strip table, four for the ~15 MB band), every request paced at
//      least REQUEST_INTERVAL_MS after the one before (daily.ts pacedHttp):
//      about 96 requests an issue.
//   3. Each day is checked (0–2000 mm, daily.ts readRegionDay), hashed
//      (manifestHash, D8), and written into the Zarr array `gefs/<issue>` in
//      the daily layout (D2: (day, lat, lon), chunk (1, 110, 124), attribute
//      `firstDay` = the issue date, the first forecast day).
//   4. Only once all 16 are written: the issue's manifest
//      (`gefs/<issue>/manifest.json`, its 16 files in day order), then the
//      index. A reader goes by the index and the manifest, so a run cut short
//      (a deadline, a missing file, a 403, a throttling) publishes nothing.
//      It does keep what it copied: each file done is recorded in
//      `gefs/<issue>/progress.json` after its chunks are written, and the
//      next run of that issue reads only the files not in it. Otherwise
//      every run of a throttled day starts again and none finishes
//      (2026-12-16: four runs read ~18 files between them, of the 16 an
//      issue has, and copied none). The resuming run first asks the 16th
//      day's header again: a different tag (or none) means CHC wrote the
//      issue again, so the progress is dropped and every file read afresh,
//      never two writings of an issue mixed. The record goes once the issue
//      is listed, or with the array when it is swept (5.).
//   5. Keeps the newest GEFS_KEEP_ISSUES (7) issues: the index first, then
//      the dropped issues' arrays deleted (chunks, zarr.json, manifest), and
//      any array of an unlisted issue in the fortnight before the newest
//      (a run cut short) swept the same way.
//
// Throttling (HTTP 429/503) is waited out and retried as in the preliminary
// pass (daily.ts pacedHttp's `retry`: Retry-After, else 60 s doubling, at most
// 3 retries, only while the deadline leaves room; each logged as
// `mirror_ingest_throttled`, product gefs). A throttling that outlasts them
// ends the run, and the hourly rule tries again. A refusal (HTTP 403) ends it
// at once, never retried; the run reports the error rather than throwing, so
// the caller still publishes the lag metric (days since the newest issue
// held) and logs the outcome. A refusal also leaves a marker in the copy
// (`gefs/refused.json`, the time CHC refused): the rule runs until 20:38
// UTC, each run a fresh invocation, so without it the next run would ask CHC
// again within the hour. A run that finds the marker dated today asks CHC
// nothing (`refused_today`, logged) and the next UTC day's first run tries
// again. The preliminary pass needs none: its rule runs once a day. An issue is published once by CHC, so its
// manifest's revision is always 1.
import { fromEpochDay, toEpochDay } from '@water-management/engine/calendar';
import { isIsoDate } from '@water-management/engine/calendar';
import type { AbsolutePath } from '@zarrita/storage';
import { z } from 'zod';
import { FeedRefusedError } from '../feeds/errors.js';
import type { FeedHttp } from '../feeds/http.js';
import { GEFS_DAYS, gefsUrl } from '../feeds/sources/chirps.js';
import { DAILY_CHUNK, type DailyProduct, ensureDaily, writeDailyDays } from '../mirror/arrays.js';
import { gridOf, MIRROR_REGION, type Region, regionSize } from '../mirror/grid.js';
import { type Manifest, ManifestFile, manifestHash, MirrorManifestError, writeManifest } from '../mirror/manifest.js';
import type { MirrorStore } from '../mirror/store.js';
import { logThrottled, MIRROR_LAG_METRIC, MIRROR_METRIC_NAMESPACE, pacedHttp, readRegionDay, REQUEST_INTERVAL_MS, type ThrottledAttempt } from './daily.js';

/** The newest issues the copy keeps; older ones are deleted. */
export const GEFS_KEEP_ISSUES = 7;
/** How far before the oldest kept issue a run looks for arrays a cut-short run left (days). */
export const GEFS_SWEEP_DAYS = 14;
/** Concurrent deletes in our own bucket (no upstream is asked). */
const DELETE_CONCURRENCY = 8;

/** The product (Zarr array path) of one issue. */
export const gefsProduct = (issue: string): DailyProduct => `gefs/${issue}`;

const INDEX_KEY = '/gefs/index.json' as AbsolutePath;
/** When CHC last refused the pass (HTTP 403): later runs that UTC day ask nothing. */
export const GEFS_REFUSED_KEY = '/gefs/refused.json' as AbsolutePath;
const IsoDay = z.string().refine(isIsoDate, 'an ISO date (YYYY-MM-DD)');

/** `gefs/index.json`: the complete issues the copy holds, newest first. */
export const GefsIndex = z
	.object({ issues: z.array(IsoDay).max(GEFS_KEEP_ISSUES * 4) })
	.strict()
	.refine((x) => x.issues.every((d, i) => i === 0 || d < x.issues[i - 1]!), 'issues newest first, each once');
export type GefsIndex = z.output<typeof GefsIndex>;

/** The issues the copy holds, newest first, or null when it holds none yet (no index). */
export async function readGefsIndex(store: MirrorStore): Promise<string[] | null> {
	const bytes = await store.get(INDEX_KEY);
	if (bytes === undefined) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		throw new MirrorManifestError('the rain data copy’s gefs/index.json is not valid JSON');
	}
	const r = GefsIndex.safeParse(raw);
	if (!r.success) throw new MirrorManifestError(`the rain data copy’s gefs/index.json is invalid: ${r.error.issues[0]!.message}`);
	return r.data.issues;
}

export async function writeGefsIndex(store: MirrorStore, issues: readonly string[]): Promise<void> {
	const ok = GefsIndex.parse({ issues: [...issues] });
	await store.set(INDEX_KEY, new TextEncoder().encode(`${JSON.stringify(ok, null, 2)}\n`));
}

export interface GefsIngestOptions {
	store: MirrorStore;
	http: FeedHttp;
	/** Today (UTC), ISO. */
	today: string;
	/** Epoch ms after which no new file is started (the Lambda's time left, less the time to save). */
	deadline?: number;
	/** Minimum gap between two requests' starts; 0 in fixtures mode. */
	intervalMs?: number;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	region?: Region;
	keep?: number;
	/** Each 429/503 met (tests capture it); by default logged as `mirror_ingest_throttled`. */
	onThrottled?: (t: ThrottledAttempt) => void;
}

export interface GefsIngestResult {
	/** The issue copied this run, or null. */
	copied: string | null;
	/** Files of the issue worked on that an earlier, cut-short run had copied and this one didn't read again. */
	resumed: number;
	/** An issue found partly published (its 16th day missing, or a day before it), or null. */
	partial: string | null;
	/** The issues held after the run, newest first. */
	held: string[];
	/** Issues whose arrays were deleted this run (dropped past GEFS_KEEP_ISSUES, or left by a cut-short run). */
	deleted: string[];
	/** Today minus the newest issue held, or null when none is. */
	lagDays: number | null;
	/** `copied`; `up_to_date` (the newest issue there is was held already); `not_published` (neither today's nor yesterday's is complete); `deadline`; `refused_today` (CHC refused an earlier run today: nothing asked); `error`. */
	stopped: 'copied' | 'up_to_date' | 'not_published' | 'deadline' | 'refused_today' | 'error';
	/** With `refused_today`, or after a refusal this run: when CHC refused (ISO), else null. */
	refusedAt: string | null;
	requests: number;
	/** The failure that stopped the run (a 403 included), or null. */
	error: unknown;
	/** Writing the refusal marker failed (after a 403), or null. */
	markerError: unknown;
}

type Deletable = { delete?: (key: AbsolutePath) => Promise<unknown> };

const missing = (err: unknown) => {
	const e = err as { code?: string; name?: string };
	return e.code === 'ENOENT' || e.name === 'NoSuchKey' || e.name === 'NotFound';
};

/** Delete one issue's array and manifest, where the store can delete (a missing key is fine). */
export async function deleteGefsIssue(store: MirrorStore, issue: string, region: Region = MIRROR_REGION): Promise<boolean> {
	const del = (store as Deletable).delete?.bind(store);
	if (!del) return false;
	const { rows, cols } = regionSize(region);
	const keys: string[] = [];
	for (let d = 0; d < GEFS_DAYS; d++) {
		for (let cy = 0; cy < Math.ceil(rows / DAILY_CHUNK[1]); cy++) for (let cx = 0; cx < Math.ceil(cols / DAILY_CHUNK[2]); cx++) keys.push(`/gefs/${issue}/c/${d}/${cy}/${cx}`);
	}
	const one = async (k: string) => {
		try {
			await del(k as AbsolutePath);
		} catch (err) {
			if (!missing(err)) throw err;
		}
	};
	for (let i = 0; i < keys.length; i += DELETE_CONCURRENCY) await Promise.all(keys.slice(i, i + DELETE_CONCURRENCY).map(one));
	// The metadata last: an array whose zarr.json is gone is gone, whatever chunks a failure left.
	await one(`/gefs/${issue}/zarr.json`);
	await one(`/gefs/${issue}/manifest.json`);
	await one(progressKey(issue));
	return true;
}

const addDays = (iso: string, n: number) => fromEpochDay(toEpochDay(iso) + n);

type IssueFile = Manifest['files'][number];

/** The files of an issue a cut-short run copied (see the header, 4.). */
const progressKey = (issue: string) => `/gefs/${issue}/progress.json` as AbsolutePath;
const Progress = z.object({ v: z.literal(1), files: z.array(ManifestFile.nullable()).length(GEFS_DAYS) }).strict();

/**
 * What earlier runs copied of `issue`, by forecast day, or null: no record,
 * one that isn't valid, or one whose files aren't this issue's. A broken
 * record costs reading the files again, never a wrong issue.
 */
export async function readGefsProgress(store: MirrorStore, issue: string): Promise<(IssueFile | null)[] | null> {
	const bytes = await store.get(progressKey(issue));
	if (bytes === undefined) return null;
	try {
		const r = Progress.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
		if (!r.success || r.data.files.some((f, d) => f !== null && f.url !== gefsUrl(issue, addDays(issue, d)))) return null;
		return r.data.files;
	} catch {
		return null;
	}
}

const writeGefsProgress = (store: MirrorStore, issue: string, files: readonly (IssueFile | null)[]) =>
	store.set(progressKey(issue), new TextEncoder().encode(`${JSON.stringify({ v: 1, files })}\n`));

/** A file tag (feeds/http.ts fileTag) as the manifest records it. */
const tagFields = (tag: string | null) => {
	const lastModified = tag?.startsWith('lm:') ? tag.slice(3) : null;
	return { etag: tag !== null && lastModified === null ? tag : null, lastModified };
};

const RefusedMarker = z.object({ v: z.literal(1), at: z.string().datetime({ offset: true }) }).strict();

/** When CHC last refused the pass, or null (none, or a marker that isn't one: it never blocks a run by being broken). */
export async function readGefsRefused(store: MirrorStore): Promise<string | null> {
	const bytes = await store.get(GEFS_REFUSED_KEY);
	if (bytes === undefined) return null;
	try {
		const r = RefusedMarker.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
		return r.success ? r.data.at : null;
	} catch {
		return null;
	}
}

const writeGefsRefused = (store: MirrorStore, at: string) => store.set(GEFS_REFUSED_KEY, new TextEncoder().encode(`${JSON.stringify({ v: 1, at })}\n`));

/** Copy the newest complete issue into the copy (see the header). Never throws for a source failure: it reports it. */
export async function runGefsIngest(opts: GefsIngestOptions): Promise<GefsIngestResult> {
	const region = opts.region ?? MIRROR_REGION;
	const now = opts.now ?? Date.now;
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const keep = opts.keep ?? GEFS_KEEP_ISSUES;
	const { http, counter } = pacedHttp(opts.http, opts.intervalMs ?? REQUEST_INTERVAL_MS, now, sleep, {
		deadline: opts.deadline,
		onThrottled: opts.onThrottled ?? logThrottled('gefs')
	});
	const { store, today } = opts;
	const { rows, cols } = regionSize(region);
	const block = { y0: 0, x0: 0, h: rows, w: cols };

	let held = (await readGefsIndex(store)) ?? [];
	const lagDays = () => (held.length ? toEpochDay(today) - toEpochDay(held[0]!) : null);
	// CHC refused a run earlier this UTC day: ask it nothing until tomorrow (see the header).
	let refusedAt = await readGefsRefused(store);
	if (refusedAt !== null && new Date(refusedAt).toISOString().slice(0, 10) === today) {
		return { copied: null, resumed: 0, partial: null, held, deleted: [], lagDays: lagDays(), stopped: 'refused_today', refusedAt, requests: 0, error: null, markerError: null };
	}
	refusedAt = null;
	const deleted: string[] = [];
	let copied: string | null = null;
	let resumed = 0;
	let partial: string | null = null;
	let stopped: GefsIngestResult['stopped'] = 'not_published';
	let error: unknown = null;
	let markerError: unknown = null;

	/** One issue whole: 'copied', or why not. */
	const copyIssue = async (issue: string): Promise<'copied' | 'not_published' | 'deadline'> => {
		const product = gefsProduct(issue);
		const files: (IssueFile | null)[] = new Array(GEFS_DAYS).fill(null);
		const before = await readGefsProgress(store, issue);
		const last = before?.[GEFS_DAYS - 1];
		resumed = 0;
		if (before && last) {
			if (opts.deadline !== undefined && now() >= opts.deadline) return 'deadline';
			// One small request: is the 16th day's file (CHC writes it last) still the one the earlier run read?
			const probe = http.rangeTagged ? await http.rangeTagged(last.url, 0, 15) : null;
			const tag = tagFields(probe?.tag ?? null);
			if ((tag.etag !== null || tag.lastModified !== null) && tag.etag === last.etag && tag.lastModified === last.lastModified) {
				before.forEach((f, d) => (files[d] = f));
				resumed = files.filter((f) => f !== null).length;
			}
		}
		// The 16th day first: CHC writes the days in order, so without it the issue isn't complete.
		const order = [GEFS_DAYS - 1, ...Array.from({ length: GEFS_DAYS - 1 }, (_, i) => i)];
		for (const d of order) {
			if (files[d] !== null) continue;
			if (opts.deadline !== undefined && now() >= opts.deadline) return 'deadline';
			const url = gefsUrl(issue, addDays(issue, d));
			const got = await readRegionDay(http, url, region);
			if (!got) {
				if (d !== GEFS_DAYS - 1 || files.some((f) => f !== null)) partial = issue;
				return 'not_published';
			}
			const arr = await ensureDaily(store, product, issue, GEFS_DAYS, { region });
			await writeDailyDays(arr, d, block, got.values);
			files[d] = {
				url,
				...tagFields(got.tag),
				size: null,
				valuesSha256: manifestHash([got.values]),
				revision: 1,
				fetchedAt: new Date(now()).toISOString()
			};
			// After the chunks, so a recorded file is always a whole one.
			await writeGefsProgress(store, issue, files);
		}
		await writeManifest(store, {
			product,
			revision: 1,
			region: { ...region },
			grid: gridOf(region),
			years: { first: Number(issue.slice(0, 4)), last: Number(addDays(issue, GEFS_DAYS - 1).slice(0, 4)) },
			finalThrough: null,
			prelimThrough: null,
			files: files as Manifest['files'],
			changes: []
		});
		return 'copied';
	};

	try {
		for (const back of [0, 1]) {
			const issue = addDays(today, -back);
			if (held.includes(issue)) {
				stopped = 'up_to_date';
				break;
			}
			const r = await copyIssue(issue);
			if (r === 'copied') {
				copied = issue;
				stopped = 'copied';
				break;
			}
			stopped = r;
			if (r === 'deadline') break;
		}
		if (copied !== null) {
			const all = [...new Set([copied, ...held])].sort().reverse();
			const kept = all.slice(0, keep);
			const dropped = all.slice(keep);
			// The index first, so a reader never finds a listed issue whose chunks are being deleted.
			await writeGefsIndex(store, kept);
			held = kept;
			await (store as Deletable).delete?.(progressKey(copied));
			for (const issue of dropped) if (await deleteGefsIssue(store, issue, region)) deleted.push(issue);
			// Arrays a cut-short run left: an unlisted issue in the fortnight before the newest.
			const oldest = kept.at(-1)!;
			for (let d = addDays(oldest, -GEFS_SWEEP_DAYS); d < kept[0]!; d = addDays(d, 1)) {
				if (kept.includes(d) || dropped.includes(d)) continue;
				if ((await store.get(`/gefs/${d}/zarr.json` as AbsolutePath)) === undefined) continue;
				if (await deleteGefsIssue(store, d, region)) deleted.push(d);
			}
		}
	} catch (err) {
		stopped = 'error';
		error = err;
		if (err instanceof FeedRefusedError) {
			refusedAt = new Date(now()).toISOString();
			// The refusal stays the failure reported (and the lag still goes out); a marker that couldn't be written is
			// reported beside it (the caller logs it), and costs the next run one request.
			try {
				await writeGefsRefused(store, refusedAt);
			} catch (markerErr) {
				markerError = markerErr;
			}
		}
	}

	return {
		copied,
		resumed,
		partial,
		held,
		deleted,
		lagDays: lagDays(),
		stopped,
		refusedAt,
		requests: counter.requests,
		error,
		markerError
	};
}

/**
 * The run's freshness as a CloudWatch Embedded Metric Format line: metric
 * MirrorLagDays, dimension Product=gefs, days since the newest issue held,
 * in the namespace the alarms read (infra/ingest.tf mirror_lag_gefs).
 */
export function gefsLagMetricLine(lagDays: number, now = Date.now()): string {
	return JSON.stringify({
		_aws: {
			Timestamp: now,
			CloudWatchMetrics: [{ Namespace: MIRROR_METRIC_NAMESPACE, Dimensions: [['Product']], Metrics: [{ Name: MIRROR_LAG_METRIC, Unit: 'None' }] }]
		},
		Product: 'gefs',
		[MIRROR_LAG_METRIC]: lagDays
	});
}
