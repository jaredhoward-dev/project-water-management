// A land unit's IMERG from the copy to a run (issue #1007, engine ≥ 1.126.0,
// settings.unitRain.satelliteUnits; feeds/gapRainFill.ts fillUnitImerg fills
// the cache on the unit's CHIRPS feed's fetch, runs/unitImergInput.ts reads
// it into the run's input and GET …/feeds/unit-imerg). Checks: nothing is
// filled or read while no unit chooses IMERG (the input as before); a choice
// is refused for a node that isn't a land unit; the unit feed's fetch fills
// IMERG Final and Late over its cells and records each outcome (437); the
// input takes Final on a day the cache holds it, else Late, else none (the
// day Final never published stays a gap, never 0 mm); another feed's fetch
// fills nothing; and the Data tab's view gives a viewer what the run reads.
//
// Reads a private copy of the committed fixture copy (invented 0.1° values:
// imerg_final 2025-11-01 to 2026-01-28 but 2025-12-25, imerg_late 2026-01-25
// to 2026-02-08; scripts/gen-mirror-fixture.ts). DB test files run one at a
// time; this one removes every feed, feed job, cached cell and mirror row
// after each test.
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { unitImergSeriesKey, type ModelInput } from '@water-management/engine';
import { fromEpochDay, toEpochDay } from '@water-management/engine/calendar';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildExamples } from '../../scripts/examples/catchments.js';
import { MIRROR_FIXTURE, MIRROR_FIXTURE_DIR } from '../../scripts/gen-mirror-fixture.js';
import { importProjectData } from '../../scripts/import-project.js';
import { asOwner, signUp } from '../__tests__/helpers.js';
import { withUser } from '../db/tx.js';
import { readProductSeries } from '../feeds/fromMirror.js';
import { fillUnitImerg, GAP_FILL_WINDOWS } from '../feeds/gapRainFill.js';
import { openStore } from '../mirror/store.js';
import { unitImergInputs } from './unitImergInput.js';

type User = Awaited<ReturnType<typeof signUp>>;

const CELLS = [
	{ lat: -20.025, lon: 25.025, weight: 1 },
	{ lat: -20.075, lon: 25.075, weight: 3 },
	{ lat: -20.125, lon: 25.025, weight: 1 }
];
const origin = 'fixtures' as const;
const TODAY = '2026-02-10';

const tmp: string[] = [];
let owner: User;
let viewer: User;
let stranger: User;
let pid: string;
let unit: string;
let outlet: string;

beforeAll(async () => {
	[owner, viewer, stranger] = await Promise.all([signUp('ImergOwner'), signUp('ImergViewer'), signUp('ImergStranger')]);
	pid = await importProjectData(buildExamples({ fit: false })[1]!, owner.email);
	expect((await owner.call('POST', `/projects/${pid}/members`, { email: viewer.email, role: 'viewer' })).status).toBe(201);
	const nodes = (await owner.call('GET', `/projects/${pid}/model`)).body.nodes as { id: string; kind: string; areaKm2: number; downstreamNodeId: string | null }[];
	unit = nodes.find((n) => n.kind === 'farm' && n.areaKm2 > 0)!.id;
	outlet = nodes.find((n) => n.downstreamNodeId === null)!.id;
});
afterAll(() => tmp.forEach((d) => rmSync(d, { recursive: true, force: true })));
afterEach(async () => {
	await asOwner('DELETE FROM time_series WHERE project_id = $1 AND site_node_id IS NOT NULL AND feed_id IS NOT NULL', [pid]);
	await asOwner('DELETE FROM data_feed');
	await asOwner(`DELETE FROM job WHERE kind IN ('feed_fetch', 'feed_ingest')`);
	for (const t of ['chirps_cell_year', 'chirps_file', 'chirps_cell_stale', 'chirps_revision', 'mirror_change', 'mirror_manifest', 'mirror_copy']) await asOwner(`DELETE FROM ${t}`);
	expect((await owner.call('PATCH', `/projects/${pid}`, { settings: { unitRain: { mode: 'perUnit' } } })).status).toBe(200);
});

function copy() {
	const dir = mkdtempSync(join(tmpdir(), 'wm-unit-imerg-'));
	tmp.push(dir);
	cpSync(MIRROR_FIXTURE_DIR, dir, { recursive: true });
	return openStore(pathToFileURL(`${dir}/`).href);
}
const lastMeta = async (feed: string) => (await asOwner('SELECT last_meta FROM data_feed WHERE id = $1', [feed]))[0].last_meta as Record<string, unknown> | null;
const chooseImerg = (choice: unknown, node = unit) => owner.call('PATCH', `/projects/${pid}`, { settings: { unitRain: { mode: 'perUnit', satelliteUnits: { [node]: choice } } } });

/** A CHIRPS feed writing the unit's own CHIRPS (as "Rain for each unit" makes one), and a running feed_fetch job maker. */
async function unitFeed(name = 'CHIRPS unit') {
	const f = await owner.call('POST', `/projects/${pid}/feeds`, { source: 'chirps', config: { cells: CELLS, startDate: '2025-11-01' }, targetName: name, enabled: false });
	expect(f.status, JSON.stringify(f.body)).toBe(201);
	const feed = f.body.feed.id as string;
	await asOwner(`INSERT INTO time_series (project_id, kind, name, unit, start_date, "values", feed_id, site_node_id) VALUES ($1, 'rain_chirps_mm', $3, 'mm', '2025-11-01', '{1,2,3}', $2, $4)`, [pid, feed, name, unit]);
	const job = async () => {
		await asOwner(`UPDATE job SET status = 'done', finished_at = now(), locked_until = NULL, lease_token = NULL WHERE payload->>'feedId' = $1 AND status IN ('queued', 'running')`, [feed]);
		const id = (
			await asOwner(
				`WITH me AS (SELECT set_config('app.current_user_id', $3::text, false))
				 INSERT INTO job (project_id, kind, acting_user_id, payload) SELECT $1::uuid, 'feed_fetch', $3::uuid, jsonb_build_object('feedId', $2::text) FROM me RETURNING id`,
				[pid, feed, owner.id]
			)
		)[0].id as string;
		await asOwner(`UPDATE job SET status = 'running', locked_until = now() + interval '5 minutes', lease_token = gen_random_uuid(), started_at = now() WHERE id = $1`, [id]);
		return id;
	};
	return { feed, job };
}

describe('a land unit’s IMERG: the copy to the run', () => {
	it('with no unit on IMERG, fills and reads nothing: the input as before', async () => {
		const store = copy();
		const f = await unitFeed();
		expect(await withUser(owner.id, async (db) => fillUnitImerg(db, { id: f.feed, projectId: pid }, { jobId: await f.job(), today: TODAY, store, origin }))).toEqual([]);
		expect(await withUser(owner.id, (db) => unitImergInputs(db, pid, { unitRain: { mode: 'perUnit' } }, TODAY))).toBeNull();
		expect(await asOwner(`SELECT count(*)::int AS n FROM chirps_cell_year`)).toEqual([{ n: 0 }]);
		const input = (await owner.call('GET', `/projects/${pid}/model-input`)).body.input as ModelInput;
		expect(Object.keys(input.series).filter((k) => k.startsWith('rain_imerg_mm@'))).toEqual([]);
	});

	it('refuses a choice for a node that isn’t a land unit, or a value it doesn’t know; a viewer can’t save one', async () => {
		for (const id of [outlet, crypto.randomUUID()]) {
			const r = await chooseImerg('imerg', id);
			expect(r.status).toBe(400);
			expect(JSON.stringify(r.body)).toMatch(/a unit given a satellite rain is not a land unit of this project/);
		}
		expect((await chooseImerg('chirps')).status).toBe(400);
		expect((await viewer.call('PATCH', `/projects/${pid}`, { settings: { unitRain: { mode: 'perUnit', satelliteUnits: { [unit]: 'imerg' } } } })).status).toBe(403);
		// The positive control: the owner saves it, and the input carries it.
		expect((await chooseImerg('imergThenChirps')).status).toBe(200);
		const input = (await owner.call('GET', `/projects/${pid}/model-input`)).body.input as ModelInput;
		expect(input.settings.unitRain?.satelliteUnits).toEqual({ [unit]: 'imergThenChirps' });
	});

	it('fills IMERG Final and Late on the unit feed’s fetch; the input takes Final, else Late, else none', async () => {
		const store = copy();
		const f = await unitFeed();
		expect((await chooseImerg('imerg')).status).toBe(200);
		const outcome = await withUser(owner.id, async (db) => fillUnitImerg(db, { id: f.feed, projectId: pid }, { jobId: await f.job(), today: TODAY, store, origin }));
		// Final: newest year first, GAP_FILL_WINDOWS of them read from the copy this fetch, the rest the next.
		expect(outcome).toEqual([
			{ product: 'imerg_final', windows: GAP_FILL_WINDOWS, status: 'ok', more: true },
			{ product: 'imerg_late', windows: 1, status: 'ok' }
		]);
		expect(await lastMeta(f.feed)).toMatchObject({ gapImergFinal: 'ok', gapImergLate: 'ok' });

		const inputs = (await withUser(owner.id, (db) => unitImergInputs(db, pid, { unitRain: { mode: 'perUnit', satelliteUnits: { [unit]: 'imerg' } } }, TODAY)))!;
		const s = inputs[unitImergSeriesKey(unit)]!;
		const fi = MIRROR_FIXTURE.imergFinal;
		expect(s.startDate).toBe(fi.first);
		expect(fromEpochDay(toEpochDay(s.startDate) + s.values.length - 1)).toBe(MIRROR_FIXTURE.imerg.through);
		expect(s.provenance).toEqual({ product: 'IMERG (Final, else Late)', version: 'Final V07, Late V07, Late V08' });
		const final = await withUser(owner.id, (db) => readProductSeries(db, 'imerg_final', CELLS, { start: fi.first, end: TODAY }, { origin }));
		const late = await withUser(owner.id, (db) => readProductSeries(db, 'imerg_late', CELLS, { start: fi.first, end: TODAY }, { origin }));
		const at = (day: string) => toEpochDay(day) - toEpochDay(fi.first);
		// Final's days are Final's; the day it never published is a gap, not 0 mm (Late doesn't hold it either).
		expect(s.values[at('2025-11-02')]).toBe(final.values[at('2025-11-02')]);
		expect(s.values[at(fi.gapDay)]).toBeNull();
		// The days both hold take Final; the days after finalThrough take Late.
		for (const day of ['2026-01-25', '2026-01-28']) {
			expect(late.values[at(day)]).not.toBeNull();
			expect(s.values[at(day)]).toBe(final.values[at(day)]);
			expect(s.values[at(day)]).not.toBe(late.values[at(day)]);
		}
		// Final's read ends at its last held day (seriesFromCache drops trailing blanks): no Final value after finalThrough.
		expect(final.values[at('2026-01-29')] ?? null).toBeNull();
		expect(s.values[at('2026-01-29')]).toBe(late.values[at('2026-01-29')]);
		expect(s.values[at(MIRROR_FIXTURE.imerg.through)]).toBe(late.values[at(MIRROR_FIXTURE.imerg.through)]);

		// The run's input carries it, under the unit's key.
		const input = (await owner.call('GET', `/projects/${pid}/model-input`)).body.input as ModelInput;
		expect(input.series[unitImergSeriesKey(unit)]?.values).toEqual(s.values);

		// The Data tab's view: what the run reads, to a viewer; not to a stranger.
		const view = await viewer.call('GET', `/projects/${pid}/feeds/unit-imerg`);
		expect(view.status).toBe(200);
		expect(view.body.units).toHaveLength(1);
		expect(view.body.units[0]).toMatchObject({ nodeId: unit, feedId: f.feed, series: { startDate: s.startDate, values: s.values }, fill: { final: { status: 'ok', error: null }, late: { status: 'ok', error: null } } });
		expect((await stranger.call('GET', `/projects/${pid}/feeds/unit-imerg`)).status).toBe(404);
	});

	it('fills nothing on another feed’s fetch (the unit’s own feed is the positive control)', async () => {
		const store = copy();
		const f = await unitFeed();
		expect((await chooseImerg('chirpsThenImerg')).status).toBe(200);
		const other = await owner.call('POST', `/projects/${pid}/feeds`, { source: 'chirps', config: { cells: CELLS.slice(0, 1), startDate: '2025-11-01' }, targetName: 'Outlet CHIRPS', enabled: false });
		expect(other.status).toBe(201);
		const otherJob = (
			await asOwner(
				`WITH me AS (SELECT set_config('app.current_user_id', $3::text, false))
				 INSERT INTO job (project_id, kind, acting_user_id, payload, status, locked_until, lease_token, started_at) SELECT $1::uuid, 'feed_fetch', $3::uuid, jsonb_build_object('feedId', $2::text), 'running', now() + interval '5 minutes', gen_random_uuid(), now() FROM me RETURNING id`,
				[pid, other.body.feed.id, owner.id]
			)
		)[0].id as string;
		expect(await withUser(owner.id, (db) => fillUnitImerg(db, { id: other.body.feed.id, projectId: pid }, { jobId: otherJob, today: TODAY, store, origin }))).toEqual([]);
		expect(await asOwner(`SELECT count(*)::int AS n FROM chirps_cell_year`)).toEqual([{ n: 0 }]);
		const own = await withUser(owner.id, async (db) => fillUnitImerg(db, { id: f.feed, projectId: pid }, { jobId: await f.job(), today: TODAY, store, origin }));
		expect(own.map((o) => o.status)).toEqual(['ok', 'ok']);
	});

	it('a copy without IMERG Final writes nothing for it and says so; Late alone still reaches the input', async () => {
		const f = await unitFeed();
		expect((await chooseImerg('imerg')).status).toBe(200);
		// The copy before IMERG Final's backfill: no imerg_final at all.
		const bare = mkdtempSync(join(tmpdir(), 'wm-unit-imerg-bare-'));
		tmp.push(bare);
		cpSync(MIRROR_FIXTURE_DIR, bare, { recursive: true, filter: (src) => !src.includes('imerg_final') });
		const outcome = await withUser(owner.id, async (db) => fillUnitImerg(db, { id: f.feed, projectId: pid }, { jobId: await f.job(), today: TODAY, store: openStore(pathToFileURL(`${bare}/`).href), origin }));
		expect(outcome.map((o) => [o.product, o.status])).toEqual([
			['imerg_final', 'not_ready'],
			['imerg_late', 'ok']
		]);
		expect(await lastMeta(f.feed)).toMatchObject({ gapImergFinal: 'not_ready', gapImergLate: 'ok' });
		const s = (await withUser(owner.id, (db) => unitImergInputs(db, pid, { unitRain: { mode: 'perUnit', satelliteUnits: { [unit]: 'imerg' } } }, TODAY)))![unitImergSeriesKey(unit)]!;
		expect(s.startDate).toBe(MIRROR_FIXTURE.imerg.first);
		expect(s.provenance).toEqual({ product: 'IMERG (Final, else Late)', version: 'Late V07, Late V08' });
	});
});
