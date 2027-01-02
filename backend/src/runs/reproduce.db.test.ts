// GET /projects/:id/runs/:runId/reproduce and RunMeta.reproducible (roadmap
// WP-3.1): a stored run re-run from its stored inputs with today's engine.
// Checked: identical on an unchanged run, also after the live series is
// re-uploaded; a changed stored output is reported as a difference; a run from
// before stored inputs says it is not reproducible; a tampered input is
// inconsistent, never "identical"; a stranger can't reproduce (a viewer can);
// on a Node below the floor (issue #973) there is no verdict at all.
import { ENGINE_VERSION } from '@water-management/engine';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildExamples } from '../../scripts/examples/catchments.js';
import { importProjectData } from '../../scripts/import-project.js';
import { asOwner, signUp } from '../__tests__/helpers.js';
import { withUser } from '../db/tx.js';
import { seriesHash } from './execute.js';

// The server's Node, as the floor's check sees it: this runtime's own unless a test sets another.
const server = vi.hoisted(() => ({ node: null as string | null }));
vi.mock('../config/nodeVersion.js', async (orig) => {
	const real = await orig<typeof import('../config/nodeVersion.js')>();
	return { ...real, nodeCanRerun: (v: string) => real.nodeCanRerun(server.node ?? v), printableNode: (v: string) => real.printableNode(server.node ?? v) };
});
afterEach(() => {
	server.node = null;
	vi.restoreAllMocks();
});

type User = Awaited<ReturnType<typeof signUp>>;

const small = buildExamples({ fit: false })[1]!;

let owner: User;
let viewer: User;
let stranger: User;
let pid: string;
let runId: string;

const reproduce = (u: User, run = runId, p = pid) => u.call('GET', `/projects/${p}/runs/${run}/reproduce`);
const newRun = async (u: User, p: string, label: string) => {
	const res = await u.call('POST', `/projects/${p}/runs`, { label });
	expect(res.status).toBe(201);
	return res.body.run.id as string;
};

beforeAll(async () => {
	[owner, viewer, stranger] = await Promise.all([signUp('ReproOwner'), signUp('ReproViewer'), signUp('ReproStranger')]);
	pid = await importProjectData(small, owner.email);
	expect((await owner.call('POST', `/projects/${pid}/members`, { email: viewer.email, role: 'viewer' })).status).toBe(201);
	runId = await newRun(owner, pid, 'reproduce me');
});

describe('GET …/runs/:runId/reproduce', () => {
	it('answers identical for a viewer (positive control), and 404 for a stranger or an unknown run', async () => {
		const res = await reproduce(viewer);
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ status: 'identical', identical: true, engineVersionThen: ENGINE_VERSION, engineVersionNow: ENGINE_VERSION, differences: [], truncated: 0 });
		expect((await reproduce(stranger)).status).toBe(404);
		expect((await reproduce(viewer, crypto.randomUUID())).status).toBe(404);
		expect((await reproduce(viewer, 'nope')).status).toBe(404);
		const runs = (await viewer.call('GET', `/projects/${pid}/runs`)).body.runs as { id: string; reproducible: boolean }[];
		expect(runs.find((r) => r.id === runId)?.reproducible).toBe(true);
	});

	it('gives no verdict on a Node below the floor: a coded 503 and a warning, and still 404 for a stranger (issue #973)', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		server.node = '24.22.0';
		const res = await reproduce(viewer);
		expect(res.status).toBe(503);
		expect(res.body).toEqual({ error: expect.stringContaining('it runs Node 24.22.0'), code: 'reproduce_node_below_floor' });
		const lines = () => warn.mock.calls.map(([l]) => String(l)).filter((l) => l.includes('run_reproduce_node_below_floor'));
		expect(lines().map((l) => JSON.parse(l) as unknown)).toEqual([expect.objectContaining({ projectId: pid, runId, node: '24.22.0', engine: ENGINE_VERSION })]);
		expect((await reproduce(stranger)).status).toBe(404);
		expect(lines()).toHaveLength(1);
		// Positive control: the same run, the server past the floor again.
		server.node = '24.23.0';
		expect((await reproduce(viewer)).body.status).toBe('identical');
	});

	it('stays identical after the live series is re-uploaded with other values', async () => {
		const rain = small.series.find((s) => s.kind === 'rain_catchment_mm')!;
		const changed = rain.values.map((v, i) => (i === 10 ? (v ?? 0) + 5 : v));
		expect((await owner.call('PUT', `/projects/${pid}/series`, { kind: rain.kind, name: rain.name, unit: rain.unit, startDate: rain.startDate, values: changed })).status).toBe(200);
		expect((await reproduce(viewer)).body.status).toBe('identical');
	});

	it('lists a stored output that no longer matches, by series, days and first date', async () => {
		const r = await newRun(owner, pid, 'altered');
		// Arranged as the schema owner: water_app can't change a run's outputs.
		const [s] = await asOwner(
			`UPDATE run_series SET "values"[3] = coalesce("values"[3], 0) + 1 WHERE run_id = $1 AND node_id IS NULL AND key = (SELECT min(key) FROM run_series WHERE run_id = $1 AND node_id IS NULL) RETURNING key`,
			[r]
		);
		const res = await reproduce(viewer, r);
		expect(res.body).toMatchObject({ status: 'differs', identical: false, truncated: 0 });
		expect(res.body.differences).toEqual([expect.objectContaining({ kind: 'series', key: (s as { key: string }).key, nodeId: null, days: 1, maxAbsDiff: 1 })]);
		expect(res.body.differences[0].firstDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});

	it('says a run from before stored inputs is not reproducible, in the list and the check', async () => {
		const legacy = await withUser(owner.id, async (db) => {
			const { rows } = await db.query<{ id: string }>(
				`INSERT INTO model_run (project_id, created_by, label, engine_version, start_date, end_date, inputs, summary)
				 SELECT project_id, created_by, 'before 021', engine_version, start_date, end_date, inputs, summary FROM model_run WHERE id = $1
				 RETURNING id`,
				[runId]
			);
			return rows[0]!.id;
		});
		// Nothing is computed for it, so it is said on a Node below the floor too (issue #973).
		server.node = '24.22.0';
		expect((await reproduce(viewer, legacy)).body.status).toBe('not_reproducible');
		server.node = null;
		const res = await reproduce(viewer, legacy);
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ status: 'not_reproducible', identical: false, differences: [] });
		expect(res.body.message).toMatch(/^this run is not reproducible from stored inputs/);
		const runs = (await viewer.call('GET', `/projects/${pid}/runs`)).body.runs as { id: string; reproducible: boolean }[];
		expect(runs.find((r) => r.id === legacy)?.reproducible).toBe(false);
	});

	it('refuses a tampered stored input as inconsistent, never identical', async () => {
		const u = await signUp('ReproTamper');
		const p = await importProjectData(small, u.email);
		const r = await newRun(u, p, 'tampered');
		await asOwner(`UPDATE series_blob SET "values"[1] = coalesce("values"[1], 0) + 1 WHERE project_id = $1 AND sha256 = $2`, [p, seriesHash(small.series[0]!.values)]);
		const res = await reproduce(u, r, p);
		expect(res.body).toMatchObject({ status: 'inconsistent', identical: false });
		expect(res.body.message).toMatch(/fails its SHA-256 check/);
	});

	it('warns when the CHIRPS series it read spans less of the run than another, naming both, and reproduces that warning (issue #561)', async () => {
		const u = await signUp('ReproChirps');
		const p = await importProjectData(small, u.email);
		const rain = small.series.find((x) => x.kind === 'rain_catchment_mm')!;
		const put = async (name: string, startDate: string, values: number[]) =>
			expect((await u.call('PUT', `/projects/${p}/series`, { kind: 'rain_chirps_mm', name, unit: 'mm', startDate, values })).status).toBe(200);
		// "CHIRPS boundary" sorts first and holds 60 days at the end; the record spans the whole rain record.
		const end = Date.parse(`${rain.startDate}T00:00:00Z`) + (rain.values.length - 60) * 86_400_000;
		await put('CHIRPS boundary', new Date(end).toISOString().slice(0, 10), Array(60).fill(1));
		await put('Rainfall CHIRPS', rain.startDate, rain.values.map(() => 1));
		const r = await newRun(u, p, 'two CHIRPS');
		const [row] = await asOwner(`SELECT summary->'warnings' AS warnings, inputs->'seriesChoice' AS choice FROM model_run WHERE id = $1`, [r]);
		expect(row.choice).toEqual({ rain_chirps_mm: { name: 'CHIRPS boundary', others: [{ name: 'Rainfall CHIRPS', firstDay: rain.startDate, lastDay: expect.any(String) }] } });
		const warned = (row.warnings as string[]).filter((w) => w.startsWith('the run read the CHIRPS series'));
		expect(warned).toHaveLength(1);
		expect(warned[0]).toMatch(/^the run read the CHIRPS series “CHIRPS boundary” \(\d{1,2} [A-Z][a-z]{2} \d{4} to \d{1,2} [A-Z][a-z]{2} \d{4}\), which spans 60 of its \d+ days, but “Rainfall CHIRPS” \(/);
		// Reproduced from its stored inputs, the warning included.
		expect((await reproduce(u, r, p)).body.status).toBe('identical');
		// Positive control: one CHIRPS series, no choice recorded and no warning.
		await asOwner(`DELETE FROM time_series WHERE project_id = $1 AND name = 'CHIRPS boundary'`, [p]);
		const one = await newRun(u, p, 'one CHIRPS');
		const [plain] = await asOwner(`SELECT summary->'warnings' AS warnings, inputs ? 'seriesChoice' AS has FROM model_run WHERE id = $1`, [one]);
		expect(plain.has).toBe(false);
		expect((plain.warnings as string[]).some((w) => w.startsWith('the run read the CHIRPS series'))).toBe(false);
	});

	it('warns when a land unit’s own CHIRPS is shadowed by a longer series of that unit, naming the unit, and reproduces it', async () => {
		const u = await signUp('ReproUnitChirps');
		const p = await importProjectData(small, u.email);
		const rain = small.series.find((x) => x.kind === 'rain_catchment_mm')!;
		const nodes = (await u.call('GET', `/projects/${p}/model`)).body.nodes as { id: string; name: string; kind: string; areaKm2: number }[];
		const unit = nodes.find((n) => n.kind === 'farm' && n.areaKm2 > 0)!;
		const put = async (name: string, startDate: string, values: number[]) => {
			const id = (await u.call('PUT', `/projects/${p}/series`, { kind: 'rain_chirps_mm', name, unit: 'mm', startDate, values })).body.id as string;
			expect((await u.call('PATCH', `/projects/${p}/series/${id}`, { siteNodeId: unit.id })).status).toBe(200);
		};
		const end = Date.parse(`${rain.startDate}T00:00:00Z`) + (rain.values.length - 30) * 86_400_000;
		await put('A short own', new Date(end).toISOString().slice(0, 10), Array(30).fill(1));
		await put('B long own', rain.startDate, rain.values.map(() => 1));
		const stored = async (run: string) =>
			(await asOwner(`SELECT summary->'warnings' AS warnings, inputs->'seriesChoice' AS choice FROM model_run WHERE id = $1`, [run]))[0] as { warnings: string[]; choice: unknown };
		// No unitRain stored: Per unit all the same (Fragmentation is retired, issue #658), so the unit's own CHIRPS is read.
		const r = await newRun(u, p, 'unit CHIRPS');
		const row = await stored(r);
		expect(row.choice).toEqual({ unitChirps: { [unit.id]: { name: 'A short own', others: [{ name: 'B long own', firstDay: rain.startDate, lastDay: expect.any(String) }] } } });
		const warned = row.warnings.filter((w) => w.startsWith('for the unit'));
		expect(warned).toEqual([expect.stringMatching(new RegExp(`^for the unit “${unit.name}”, the run read the CHIRPS series “A short own” \\(.+\\), which spans 30 of its \\d+ days, but “B long own”`))]);
		expect((await reproduce(u, r, p)).body.status).toBe('identical');
	});

	it('warns, coded, for a unit whose area is from an earlier outline of its polygon, and reproduces it (issue #646 F6)', async () => {
		const u = await signUp('ReproMapArea');
		const p = await importProjectData(small, u.email);
		const nodes = (await u.call('GET', `/projects/${p}/model`)).body.nodes as { id: string; name: string; kind: string; areaKm2: number }[];
		const unit = nodes.find((n) => n.kind === 'farm' && n.areaKm2 > 0)!;
		const square = (d: number) => ({ type: 'Polygon', coordinates: [[[21.3, -33.7], [21.3 + d, -33.7], [21.3 + d, -33.7 + d], [21.3, -33.7 + d], [21.3, -33.7]]] });
		const made = await u.call('POST', `/projects/${p}/map/features`, { kind: 'farm_parcel', name: 'Its parcel', nodeId: unit.id, geometry: square(0.02) });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const fid = (made.body.feature?.id ?? made.body.id) as string;
		expect((await u.call('POST', `/projects/${p}/nodes/${unit.id}/area-from-map`, { featureId: fid })).status).toBe(200);
		const stored = async (run: string) =>
			(await asOwner(`SELECT summary->'warnings' AS warnings, summary->'warningCodes' AS codes, inputs->'mapAreas' AS areas FROM model_run WHERE id = $1`, [run]))[0] as {
				warnings: string[];
				codes: { code: string; params: Record<string, unknown> }[];
				areas: unknown;
			};
		// Positive control: the area is the outline's, so nothing is recorded or said.
		const before = await stored(await newRun(u, p, 'outline as used'));
		expect(before.areas).toBeNull();
		expect(before.warnings.some((w) => w.includes('earlier outline'))).toBe(false);
		// Redrawn larger: the model still holds the old area, and the run says so.
		expect((await u.call('PATCH', `/projects/${p}/map/features/${fid}`, { geometry: square(0.03) })).status).toBe(200);
		const r = await newRun(u, p, 'outline redrawn');
		const row = await stored(r);
		const [{ km2: usedKm2 }] = await asOwner('SELECT area_km2 AS km2 FROM node WHERE id = $1', [unit.id]);
		const [{ m2: nowM2 }] = await asOwner('SELECT area_m2 AS m2 FROM map_feature WHERE id = $1', [fid]);
		expect(row.areas).toEqual([{ nodeId: unit.id, modelKm2: usedKm2, outlineKm2: nowM2 / 1e6 }]);
		expect(row.warnings.filter((w) => w.includes('earlier outline'))).toEqual([expect.stringMatching(new RegExp(`^"${unit.name}": its area is from an earlier outline of its polygon on the map: the run used \\d+\\.\\d\\d km², the outline is \\d+\\.\\d\\d km² now\\.`))]);
		expect(row.codes.filter((c) => c.code === 'map.areaFromEarlierOutline')).toEqual([expect.objectContaining({ params: { unit: unit.name, modelKm2: expect.any(Number), mapKm2: expect.any(Number) } })]);
		expect((await reproduce(u, r, p)).body.status).toBe('identical');
	});
});
