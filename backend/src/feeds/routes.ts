// A project's data feeds (docs/api.md § Data feeds): list with health
// (viewer), attach / change / remove (owner), and "Run now" (editor), which
// queues a fetch at once instead of waiting for the schedule.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthEnv } from '../auth/middleware.js';
import { withUser } from '../db/tx.js';
import { ApiError } from '../http/errors.js';
import { countGateRefusals, requireFreeVerifiedEmail } from '../billing/emailGate.js';
import { readJson } from '../http/body.js';
import { feedFetchDedupeKey } from '../jobs/handlers/feed-fetch.js';
import { enqueueJob } from '../jobs/queue.js';
import { wakeWorker } from '../jobs/wake.js';
import { recordAudit } from '../history/record.js';
import { rank, requireRole, UUID } from '../projects/access.js';
import { compareSeriesNames, dayText, provenanceKey, provenanceLabel, sameProvenance } from '@water-management/engine';
import type { Db } from '../db/tx.js';
import {
	AREA_REPLACE_PREFIX,
	AREA_SOURCES,
	CHIRPS_DAILY_PRODUCTS,
	CHIRPS_PRODUCT_FIRST_DAY,
	chirpsProduct,
	credentialProblem,
	FEED_SCHEDULES,
	FEED_SOURCES,
	FeedInput,
	type FeedConfig,
	FeedPatch,
	feedProvenance,
	type GridConfig,
	isAreaReplace,
	sameArea,
	SOURCES,
	type StationApiConfig
} from './config.js';
import { credentialBinding, type CredentialTarget, type FeedCredential } from './credential.js';
import { feedSourceMode } from './http.js';
import { rainCopy } from './rainCopy.js';
import { gapRainProducts, viewWindowQuery } from './gapRainView.js';
import { unitImergView } from '../runs/unitImergInput.js';
import {
	clearFeedCredential,
	createFeed,
	deleteFeed,
	type FeedMeta,
	feedFirstOwnDay,
	getFeed,
	listFeeds,
	replaceConfigFrom,
	replaceKey,
	type RunSeriesPick,
	runSeries,
	saveFeedCredential,
	seriesAccepts,
	targetSeries,
	updateFeed
} from './store.js';

/**
 * At most this many feeds per project: a server-side bound on one project's
 * daily fetch load (a job, a fetcher call and its upstream reads per feed),
 * the application fan-out the cost audit asks for. 20 until the shared
 * CHIRPS cell cache (208): a CHIRPS feed per hydrological unit (issue #482)
 * reads each shared cell from CHC once, its backfill costs no download
 * where another feed read the cells, and a caught-up feed reads a handful of
 * files a day, so 60 unit feeds cost less than 20 feeds over separate
 * places did. The tick's 50 claims (FEEDS_PER_TICK) are not this bound: a
 * project over them is scheduled across ticks, longest-waiting first.
 */
export const MAX_FEEDS = 60;

/**
 * "Run now" per feed (111_feed_daily_only, app_feed_take_run_now): a bucket of
 * `capacity` presses, one back every `refillSeconds`. Only a press that queues
 * a fetch or pulls a waiting one forward takes one, so a few quick retries of
 * a failing feed or a backfill's windows pass, and a stuck button can't queue
 * a fetch (and its upstream requests) every few seconds.
 */
export const RUN_NOW_RATE = { capacity: 6, refillSeconds: 600 } as const;

/** A wait in words for the 429: whole minutes, rounded up (at most the refill period). */
export const runNowWait = (seconds: number) => {
	const min = Math.max(1, Math.ceil(seconds / 60));
	return `${min} minute${min === 1 ? '' : 's'}`;
};

const feedId = (id: string) => {
	if (!UUID.test(id)) throw new ApiError(404, 'not found');
	return id;
};

/** A second feed for one series (the unique constraint), as a clear 409. */
export const conflict = (err: unknown): never => {
	if ((err as { code?: string }).code === '23505') throw new ApiError(409, 'another feed already writes that series');
	throw err;
};

/**
 * The version check when a feed is attached, re-targeted or given another
 * product (issue #40 part c): a target that holds values of another product
 * or version than the feed writes, or an unrecorded one, is refused (409)
 * unless the owner confirms replacing it (`replaceSeries: true`). The
 * confirmation is returned as the key of what the series holds now; the
 * ingest replaces the series whole only while it still holds exactly that.
 *
 * A replacement is a **full backfill**, never a shorter record: the feed
 * reads from the series' first day. Without a start date the feed gets that
 * one; a later start date is refused, and so is the `sat` product for a
 * series reaching before 1998, which only `rnl` covers (one product end to
 * end). `input` comes back with the start date filled in.
 *
 * `replaceFrom` undefined: nothing to confirm (or, for a save that doesn't
 * change what the feed writes where, nothing asked).
 */
export async function versionCheck(db: Db, projectId: string, input: FeedInput, changed: boolean): Promise<{ input: FeedInput; replaceFrom?: string }> {
	const writes = feedProvenance(input.source, input.config);
	if (!writes) return { input };
	const series = await targetSeries(db, projectId, input.targetKind, input.targetName);
	if (seriesAccepts(writes, series)) return { input };
	if (input.replaceSeries) {
		const config = input.config as GridConfig;
		const product = chirpsProduct(config);
		const first = CHIRPS_PRODUCT_FIRST_DAY[product];
		const from = series!.firstDay!;
		if (from < first && product === 'sat') {
			throw new ApiError(
				409,
				`the series starts on ${dayText(from)}, before CHIRPS v3’s sat product begins (${dayText(first)}): a replacement backfills the whole record from one product, so use the rnl product (from ${dayText(CHIRPS_PRODUCT_FIRST_DAY.rnl)})`,
				{ code: 'series_backfill', firstDay: from }
			);
		}
		const need = from < first ? first : from;
		if (config.startDate !== undefined && config.startDate > need) {
			throw new ApiError(
				409,
				`a replacement backfills the whole record: the series starts on ${dayText(from)}, so the feed’s start date must be ${dayText(need)} or earlier (or left empty)`,
				{ code: 'series_backfill', firstDay: from }
			);
		}
		const startDate = config.startDate ?? need;
		return { input: { ...input, config: { ...config, startDate } }, replaceFrom: replaceKey(series!) };
	}
	if (!changed) return { input };
	throw new ApiError(
		409,
		`the series holds ${provenanceLabel(series!.provenance)} rainfall and this feed writes ${provenanceLabel(writes)}: merging them would splice two versions into one record. Confirm replacing the series (its values are kept in the history), or point the feed at another series`,
		{ code: 'series_version', holds: series!.provenance, writes }
	);
}

/**
 * The area check when a saved feed's cells change (296_feed_area_replace).
 * A gridded feed's days (CHIRPS, reference ET: AREA_SOURCES) are the mean of
 * its cells, so new cells never merge onto days the feed wrote over its old
 * ones: while the feed holds days of its series (feed_days, 031), a new area
 * is refused (409 `series_area`) unless the owner confirms (`confirm`, the
 * request's replaceSeries) re-reading the feed's **whole** record over the new
 * cells. The confirmation is `area:<what the feed writes>`; the feed starts
 * at its first own day (the product's first day at the earliest; a later start
 * date is a 409 `series_backfill`), backfills into its stage and is swapped
 * in once caught up (feeds/ingest.ts), and the config its record was read
 * over is kept (`replaceConfigFrom`) for a withdrawal to put back.
 *
 * `confirm === false` withdraws a pending area replacement: the old cells come
 * back (unless the save names a config, which must then be the old area). A
 * save that puts the old cells back withdraws it too, and one that leaves the
 * pending cells as they are keeps it.
 *
 * `replaceFrom`: undefined keeps the feed's confirmation, a string is a new
 * one, null withdraws it. Only for a feed staying on its source and series:
 * a re-target or a new source is not an area change.
 */
export async function areaCheck(
	db: Db,
	projectId: string,
	cur: Pick<FeedMeta, 'id' | 'source' | 'config' | 'targetKind' | 'targetName' | 'replaceFrom'>,
	input: FeedInput,
	confirm: boolean | undefined,
	configGiven: boolean
): Promise<{ input: FeedInput; replaceFrom?: string | null; replaceConfigFrom?: FeedConfig | null }> {
	if (!AREA_SOURCES.includes(input.source) || input.source !== cur.source || input.targetKind !== cur.targetKind || input.targetName !== cur.targetName) {
		return { input };
	}
	const pending = isAreaReplace(cur.replaceFrom);
	// The cells the series' record was read over: the pending replacement's starting config, else the feed's own.
	const record = ((pending ? await replaceConfigFrom(db, projectId, cur.id) : null) ?? cur.config) as GridConfig;
	const refuse = () => {
		throw new ApiError(
			409,
			'the feed’s series holds days averaged over its old cells, and a feed never splices two areas into one record: confirm re-reading its whole record over the new cells (replaceSeries; runs use the series as it is until the new record is complete), or attach a new feed into a separate series',
			{ code: 'series_area' }
		);
	};
	if (confirm === false && pending) {
		const back = configGiven ? input : { ...input, config: record };
		if (!sameArea(back.config as GridConfig, record) && (await feedFirstOwnDay(db, projectId, cur.id, cur.targetKind, cur.targetName)) !== null) refuse();
		return { input: back, replaceFrom: null };
	}
	const config = input.config as GridConfig;
	if (sameArea(config, record)) return pending ? { input, replaceFrom: null } : { input };
	// The pending replacement's own cells, saved again: it carries on.
	if (pending && confirm === undefined && sameArea(config, cur.config as GridConfig)) return { input };
	const own = await feedFirstOwnDay(db, projectId, cur.id, cur.targetKind, cur.targetName);
	// Nothing of the feed's own to splice onto (a person's days are kept, as every merge keeps them).
	if (own === null) return pending ? { input, replaceFrom: null } : { input };
	if (!confirm) refuse();
	const first = input.source === 'chirps' ? CHIRPS_PRODUCT_FIRST_DAY[chirpsProduct(config)] : null;
	const need = first !== null && own < first ? first : own;
	if (config.startDate !== undefined && config.startDate > need) {
		throw new ApiError(
			409,
			`re-reading the record over new cells backfills all of the feed’s days: its first is ${dayText(own)}, so the feed’s start date must be ${dayText(need)} or earlier (or left empty)`,
			{ code: 'series_backfill', firstDay: own }
		);
	}
	return {
		input: { ...input, config: { ...config, startDate: config.startDate ?? need } },
		replaceFrom: AREA_REPLACE_PREFIX + provenanceKey(feedProvenance(input.source, input.config)),
		replaceConfigFrom: record
	};
}

/** A series name in a message: quoted, or "the series without a name" for the default one (''). */
export const seriesWords = (name: string) => (name ? `“${name}”` : 'the series without a name');

/**
 * Whether a feed writing `name` (of the kind `pick` is) would take over from
 * the series runs read now (issue #561): `name` is new, `pick` holds a
 * record, and `name` sorts before it, so a run would read the new series, a
 * few days long at first, once it holds anything.
 */
export const takesOver = (pick: RunSeriesPick | null, name: string, exists: boolean): pick is RunSeriesPick =>
	!exists && !!pick && pick.firstDay !== null && name !== pick.name && compareSeriesNames(name, pick.name) < 0;

/**
 * Refuse (409 `series_takes_over`) a feed that would write a new series ahead
 * of the record runs read now (takesOver): a new series never takes over
 * unseen. The way out is a name that sorts after it, or replacing that series
 * (the feed pointed at it, a staged full backfill). A unit's feed writes a
 * series sited at its unit, which the outlet's pick never reads: not asked.
 */
export async function refuseTakeOver(db: Db, projectId: string, input: Pick<FeedInput, 'targetKind' | 'targetName' | 'config'>): Promise<void> {
	if ((input.config as GridConfig).unit) return;
	const exists = (await targetSeries(db, projectId, input.targetKind, input.targetName)) !== null;
	const pick = await runSeries(db, projectId, input.targetKind);
	if (!takesOver(pick, input.targetName, exists)) return;
	throw new ApiError(
		409,
		`runs read the first series of a kind by name, so ${seriesWords(input.targetName)} would take over from ${seriesWords(pick.name)} (${dayText(pick.firstDay ?? '')} to ${dayText(pick.lastDay ?? '')}) as soon as the feed writes a day: name the new series so it sorts after ${seriesWords(pick.name)}, or point the feed at ${seriesWords(pick.name)} to replace it`,
		{ code: 'series_takes_over', runSeries: pick.name, targetName: input.targetName }
	);
}

/**
 * A feed's configuration as the history records it. Never a credential: a station API feed's key change is recorded
 * as `credential: 'saved' | 'replaced' | 'cleared'` only (issue #784), never its value, hint or sealed bytes.
 */
export const feedSubject = (
	feedId: string,
	action: 'created' | 'changed' | 'removed',
	f: { source: string; targetKind: string; targetName: string; schedule: string; enabled: boolean },
	credential?: CredentialChange
) => ({
	feedId,
	action,
	source: f.source,
	targetKind: f.targetKind,
	targetName: f.targetName,
	schedule: f.schedule,
	enabled: f.enabled,
	...(credential ? { credential } : {})
});
export type CredentialChange = 'saved' | 'replaced' | 'cleared';

/**
 * Whether this server lets an owner attach a station API feed (issue #784): STATION_API_FEEDS=on, read on each
 * request; absent or anything else is off. Off refuses only attaching one (or moving a feed onto the source): a feed
 * already attached keeps fetching, and its owner can still change or remove it.
 */
export const stationApiFeedsOn = (env: Record<string, string | undefined> = process.env): boolean => env.STATION_API_FEEDS === 'on';
export const STATION_API_OFF_MESSAGE = 'station API feeds are off on this server';

/** A station API feed whose auth sends a key, with none saved: saved anyway, and the answer says so. */
export const CREDENTIAL_MISSING_WARNING = 'the feed sends a key but none is saved: its fetches will be refused until you enter the key (Add a key)';
/**
 * Save a key, or say plainly that this server can't: sealing needs the fetcher's public key
 * (FEED_CREDENTIAL_PUBLIC_KEY), which a server with station API feeds switched off may not have, while a feed
 * attached before keeps running and its owner may still try Replace key.
 */
async function saveKey(db: Db, projectId: string, feedId: string, credential: FeedCredential, target: CredentialTarget) {
	try {
		return await saveFeedCredential(db, projectId, feedId, credential, target);
	} catch (err) {
		if (err instanceof Error && /FEED_CREDENTIAL_PUBLIC_KEY/.test(err.message)) throw new ApiError(400, STATION_API_OFF_MESSAGE);
		throw err;
	}
}

const credentialWarning = (feed: FeedMeta | null): string | undefined =>
	feed?.source === 'station_api' && (feed.config as StationApiConfig).auth.kind !== 'none' && feed.credential?.saved === false ? CREDENTIAL_MISSING_WARNING : undefined;

/**
 * Count and insert one attach at a time per project, so concurrent attaches
 * can't pass the cap together: takes the project's lock, then refuses past MAX_FEEDS.
 */
export async function attachSlot(db: Db, projectId: string, source?: string): Promise<void> {
	await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('data_feed_cap:' || $1::text, 0))`, [projectId]);
	const { rows } = await db.query<{ n: number; stations: number }>(
		`SELECT count(*)::int AS n, count(*) FILTER (WHERE source = 'station_api')::int AS stations FROM data_feed WHERE project_id = $1`,
		[projectId]
	);
	if (rows[0]!.n >= MAX_FEEDS) throw new ApiError(409, `a project can have at most ${MAX_FEEDS} feeds`);
	if (source === 'station_api' && rows[0]!.stations >= MAX_STATION_FEEDS) {
		throw new ApiError(409, `a project can have at most ${MAX_STATION_FEEDS} weather station API feeds`);
	}
}

/**
 * The most station API feeds a project may have (issue #784 security review): each asks a host its owner chose, and
 * sign-up is open, so the fetcher time one project can claim is bounded here as well as per feed. A catchment has a
 * handful of rain gauges; more is a request to the operator.
 */
export const MAX_STATION_FEEDS = 10;

/**
 * The boundary mark (config.ts BoundaryMark) is written by the from-boundary
 * route only (feeds/fromBoundary.ts), which computed the cells it vouches
 * for; a plain attach or change can't claim it. Nor the unit mark (UnitMark,
 * feeds/fromUnits.ts), which also makes the feed's series a unit's own rain.
 */
function refuseBoundaryMark(config: unknown) {
	if (config !== null && typeof config === 'object' && 'boundary' in config) {
		throw new ApiError(400, 'a feed’s cells are marked as the catchment boundary’s only by “The catchment boundary, from the map” (POST …/feeds/chirps/from-boundary, or …/feeds/agera5_et0/from-boundary for reference ET)');
	}
	if (config !== null && typeof config === 'object' && 'unit' in config) {
		throw new ApiError(400, 'a feed’s cells are marked as a unit’s only by “Rain for each unit” (POST …/feeds/chirps/from-units)');
	}
}

// GET …/feeds/gap-rain's query; viewWindowQuery and the feed-id check give the 400s their words.
const GapRainQuery = z.object({ feed: z.string().optional(), from: z.string().optional(), to: z.string().optional() });

export const feedRoutes = new Hono<AuthEnv>()
	// The gap-filling products over one CHIRPS feed's cells (issue #604 R4-E, docs/api.md § Data feeds): what the
	// Data tab draws beside CHIRPS. Read from the shared cell cache only (a feed's fetch fills it), never the copy.
	.get('/:id/feeds/gap-rain', async (c) => {
		const id = c.req.param('id');
		// The whole query parsed at once, as the other routes do: a named single read is what the credential sweep looks for.
		const q = GapRainQuery.parse(c.req.query());
		const feed = q.feed ?? null;
		if (feed !== null && !UUID.test(feed)) throw new ApiError(400, 'feed must be a feed id');
		// At most ten years of days a request (GAP_VIEW_MAX_DAYS), by default the record's last ten; the double mass covers the whole record.
		const ask = viewWindowQuery(q.from ?? null, q.to ?? null);
		return withUser(c.get('userId'), async (db) => {
			await requireRole(db, id, 'viewer');
			return c.json(await gapRainProducts(db, id, feed, undefined, ask));
		});
	})
	// Each land unit's IMERG (issue #1007, docs/api.md § Data feeds): what a run reads for a unit whose satellite rain
	// reads IMERG, for the Data tab's preview. Read from the shared cell cache only (the unit feed's fetch fills it).
	.get('/:id/feeds/unit-imerg', async (c) => {
		const id = c.req.param('id');
		return withUser(c.get('userId'), async (db) => {
			await requireRole(db, id, 'viewer');
			return c.json(await unitImergView(db, id));
		});
	})
	.get('/:id/feeds', async (c) => {
		return withUser(c.get('userId'), async (db) => {
			const role = await requireRole(db, c.req.param('id'), 'viewer');
			// Our CHIRPS copy's state, as the worker's tick last recorded it (mirror_copy). Null while CHC is read directly.
			const copy = await rainCopy(db);
			return c.json({
				feeds: await listFeeds(db, c.req.param('id'), new Date(), copy),
				// What the form offers, and whether this server fetches for real.
				sources: FEED_SOURCES.map((s) => ({ source: s, label: SOURCES[s].label, kinds: SOURCES[s].kinds, unit: SOURCES[s].unit })),
				// CHIRPS v3's daily products; the default (sat) first.
				chirpsProducts: CHIRPS_DAILY_PRODUCTS,
				schedules: FEED_SCHEDULES,
				mode: feedSourceMode(),
				// Whether a station API feed may be attached here (STATION_API_FEEDS); one already attached shows either way.
				stationApiFeeds: stationApiFeedsOn(),
				rainCopy: copy,
				canEdit: role === 'owner',
				canRun: rank[role] >= rank.editor
			});
		});
	})
	.post('/:id/feeds', async (c) => {
		const body = await readJson(c);
		refuseBoundaryMark((body as { config?: unknown } | null)?.config);
		const input = FeedInput.parse(body);
		const id = c.req.param('id');
		const feed = await countGateRefusals(() =>
			withUser(c.get('userId'), async (db) => {
				await requireRole(db, id, 'owner');
				if (input.source === 'station_api' && !stationApiFeedsOn()) throw new ApiError(400, STATION_API_OFF_MESSAGE);
				await attachSlot(db, id, input.source);
				await refuseTakeOver(db, id, input);
				const { input: checked, replaceFrom } = await versionCheck(db, id, input, true);
				// Free's verified-email gate on a feed attached switched on: createFeed (billing/emailGate.ts).
				const fid = await createFeed(db, id, checked, replaceFrom ?? null).catch(conflict);
				// Sealed to the fetcher with the new feed's id, in the same transaction (FeedInput refused it on any other source).
				const credential = input.credential ? await saveKey(db, id, fid, input.credential, input.config as StationApiConfig) : undefined;
				const feed = await getFeed(db, id, fid, new Date(), await rainCopy(db));
				await recordAudit(db, id, 'feed.configured', {
					...feedSubject(fid, 'created', input, credential),
					...(replaceFrom !== undefined ? { replaceSeries: replaceFrom } : {})
				});
				return feed;
			})
		);
		const warning = credentialWarning(feed);
		return c.json({ feed, ...(warning ? { warning } : {}) }, 201);
	})
	// Change some of a feed's settings; the rest keep their values. Saving
	// makes the saver the feed's acting user.
	.patch('/:id/feeds/:feedId', async (c) => {
		const patch = FeedPatch.parse(await readJson(c));
		// A new config replaces the old one whole, the boundary mark with it; it can't bring its own.
		refuseBoundaryMark(patch.config);
		const id = c.req.param('id');
		const fid = feedId(c.req.param('feedId'));
		const feed = await countGateRefusals(() =>
			withUser(c.get('userId'), async (db) => {
				await requireRole(db, id, 'owner');
				const cur = await getFeed(db, id, fid);
				if (!cur) throw new ApiError(404, 'not found');
				const sourceChanged = patch.source !== undefined && patch.source !== cur.source;
				const input = FeedInput.parse({
					source: patch.source ?? cur.source,
					// A new source needs its own config and target.
					config: patch.config ?? (sourceChanged ? undefined : cur.config),
					targetKind: patch.targetKind ?? (sourceChanged ? undefined : cur.targetKind),
					targetName: patch.targetName ?? cur.targetName,
					schedule: patch.schedule ?? cur.schedule,
					enabled: patch.enabled ?? cur.enabled,
					replaceSeries: patch.replaceSeries ?? false,
					// A new key is checked against the feed as saved (FeedInput: station API feeds that send one only).
					...(patch.credential ? { credential: patch.credential } : {})
				});
				// Free's verified-email gate (BILLING_ENFORCED only): switching a feed on, not saving one already on or off.
				if (input.enabled && !cur.enabled) await requireFreeVerifiedEmail(db, id, 'feeds');
				// Moving a feed onto the source is attaching one: refused while the server has them off.
				if (input.source === 'station_api' && cur.source !== 'station_api') {
					if (!stationApiFeedsOn()) throw new ApiError(400, STATION_API_OFF_MESSAGE);
					await attachSlot(db, id, 'station_api');
				}
				// Clearing a key is a station API feed's alone, as saving one is.
				if (patch.credential === null && input.source !== 'station_api') throw new ApiError(400, credentialProblem(input.source, input.config)!);
				// Asked when the save changes where the feed writes or what it writes (source, product, target).
				const changed =
					input.source !== cur.source ||
					input.targetKind !== cur.targetKind ||
					input.targetName !== cur.targetName ||
					!sameProvenance(feedProvenance(input.source, input.config), cur.writes);
				// A re-target to a new series that would sort ahead of the record runs read (issue #561).
				if (input.targetKind !== cur.targetKind || input.targetName !== cur.targetName) await refuseTakeOver(db, id, input);
				const version = await versionCheck(db, id, input, changed);
				let checked = version.input;
				let replaceFrom = version.replaceFrom;
				// replaceSeries: false withdraws a pending replacement (the trigger discards its stage); absent keeps it.
				let replace: string | null | undefined = patch.replaceSeries === false ? null : replaceFrom;
				let configFrom: FeedConfig | null = null;
				// New cells under a record the feed wrote over its old ones (296): refused, or its whole record re-read.
				if (replaceFrom === undefined) {
					const area = await areaCheck(db, id, cur, checked, patch.replaceSeries, patch.config !== undefined);
					checked = area.input;
					if (area.replaceFrom !== undefined) {
						replace = area.replaceFrom;
						replaceFrom = area.replaceFrom ?? undefined;
						configFrom = area.replaceConfigFrom ?? null;
					}
				}
				if (!(await updateFeed(db, id, fid, checked, replace, configFrom).catch(conflict))) throw new ApiError(404, 'not found');
				// The key (issue #784), in its own table so that changing it keeps the feed's progress. A feed moved off the
				// source, or onto sending no key, drops the one it had: nothing would send it.
				// A feed re-pointed at another site, or told to send the key another way, drops it too unless the same save
				// enters one: the key goes only where the owner who typed it said (it no longer opens there either,
				// credentialBinding). Without this a second owner could point the feed at their own server and read the key.
				let credential: CredentialChange | undefined;
				const repointed =
					cur.source === 'station_api' &&
					checked.source === 'station_api' &&
					credentialBinding(fid, cur.config as StationApiConfig) !== credentialBinding(fid, checked.config as StationApiConfig);
				if (checked.credential) credential = await saveKey(db, id, fid, checked.credential, checked.config as StationApiConfig);
				else if (patch.credential === null || repointed || (cur.source === 'station_api' && credentialProblem(checked.source, checked.config) !== null)) {
					if (await clearFeedCredential(db, id, fid)) credential = 'cleared';
				}
				// Logged even when the settings come back unchanged: every save makes the saver the
				// feed's acting user (the identity its scheduled fetches run as), which is itself a change.
				await recordAudit(db, id, 'feed.configured', {
					...feedSubject(fid, 'changed', checked, credential),
					...(replaceFrom !== undefined ? { replaceSeries: replaceFrom } : {})
				});
				return getFeed(db, id, fid, new Date(), await rainCopy(db));
			})
		);
		const warning = credentialWarning(feed);
		return c.json({ feed, ...(warning ? { warning } : {}) });
	})
	.delete('/:id/feeds/:feedId', async (c) => {
		const id = c.req.param('id');
		const fid = feedId(c.req.param('feedId'));
		await withUser(c.get('userId'), async (db) => {
			await requireRole(db, id, 'owner');
			const cur = await getFeed(db, id, fid);
			if (!cur || !(await deleteFeed(db, id, fid))) throw new ApiError(404, 'not found');
			await recordAudit(db, id, 'feed.configured', feedSubject(fid, 'removed', cur));
		});
		return c.body(null, 204);
	})
	// Fetch now. One pending fetch per feed: a second press while one waits
	// returns that one (200) instead of queueing another. Rate-limited per
	// feed (RUN_NOW_RATE): 429 with Retry-After once the bucket is empty.
	.post('/:id/feeds/:feedId/run-now', async (c) => {
		const id = c.req.param('id');
		const fid = feedId(c.req.param('feedId'));
		const result = await withUser(c.get('userId'), async (db) => {
			await requireRole(db, id, 'editor');
			const feed = await getFeed(db, id, fid);
			if (!feed) throw new ApiError(404, 'not found');
			if (!feed.enabled) throw new ApiError(409, 'the feed is switched off');
			// A catchment paused past Free's live catchments (341, BILLING_ENFORCED only) fetches nothing, by schedule
			// (app_due_feeds) or by hand: Fetch now would otherwise run the operation the pause holds.
			const { rows: pause } = await db.query<{ paused: boolean }>('SELECT app_project_plan_paused($1) IS NOT NULL AS paused', [id]);
			if (pause[0]?.paused) {
				throw new ApiError(
					409,
					'this catchment’s feeds are paused because the plan it is billed to ended: nothing is lost, and they run again once it is back on a plan or within Free’s live catchments',
					{ code: 'plan_paused' }
				);
			}
			const r = await enqueueJob(db, { projectId: id, kind: 'feed_fetch', payload: { feedId: fid }, dedupeKey: feedFetchDedupeKey(fid) });
			// A fetch already pending may be waiting (a backfill's next window, a retry): now means now.
			const pulled = !r.created && (await db.query<{ moved: boolean }>('SELECT app_feed_fetch_now($1) AS moved', [fid])).rows[0]!.moved;
			// A press that queued or pulled a fetch takes one from the feed's bucket;
			// one that found a fetch already due takes nothing. Refused: the throw
			// rolls this transaction back, enqueue and pull with it.
			if (r.created || pulled) {
				const { rows } = await db.query<{ wait: number }>('SELECT app_feed_take_run_now($1, $2, $3) AS wait', [
					fid,
					RUN_NOW_RATE.capacity,
					RUN_NOW_RATE.refillSeconds
				]);
				const wait = rows[0]!.wait;
				if (wait > 0) {
					c.header('Retry-After', String(wait));
					throw new ApiError(
						429,
						`“Run now” was used too often for this feed (${RUN_NOW_RATE.capacity} fetches, then one every ${RUN_NOW_RATE.refillSeconds / 60} minutes): try again in ${runNowWait(wait)}, or let it run on its daily schedule`,
						{ retryAfter: wait }
					);
				}
			}
			return { ...r, pulled };
		});
		const { pulled, ...body } = result;
		if (body.created || pulled) await wakeWorker(body.job.id);
		return c.json(body, body.created ? 202 : 200);
	});
