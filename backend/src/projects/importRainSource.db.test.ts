// A project whose stored settings.rainSource holds a period a save refuses (one
// stored before the rule existed), downloaded and imported back: the import
// treats the period as a run does, leaves it out and names it in the import
// report, and the imported project runs to the same results. A save stays
// strict, and a malformed document is still refused. Invented values only.
import { runModel } from '@water-management/engine';
import { beforeAll, describe, expect, it } from 'vitest';
import { importProjectData } from '../../scripts/import-project.js';
import { app, asOwner, monthly, node, signUp } from '../__tests__/helpers.js';
import { withUser } from '../db/tx.js';
import { loadModelInput } from '../runs/execute.js';
import type { ProjectDocument } from './document.js';

type User = Awaited<ReturnType<typeof signUp>>;

const VALID = {
	start: '2022-03-01',
	end: '2022-03-31',
	series: 'rain_catchment_alt_mm',
	factors: monthly(1.5),
	provenance: { source: 'invented', fittedFrom: '2021-01-01', fittedTo: '2021-12-31', method: 'invented overlap' },
	reason: 'invented: the gauge was away'
};
/** Fixed factors with no provenance: refused on save, dropped by a run. */
const { provenance: _p, ...NO_PROVENANCE } = { ...VALID, start: '2022-02-01', end: '2022-02-28', reason: 'invented: stored before the rule' };
const DROPPED = 'rain-source period 1 Feb 2022 to 28 Feb 2022 fixed factors need their provenance: { source, fittedFrom, fittedTo, method }';

function doc(name: string, rainSource: unknown) {
	const outlet = node('Outlet gauge', null);
	const farm = node('Farm A', outlet.id, { damCapacityM3: 150_000, areaKm2: 5 });
	const crop = { id: crypto.randomUUID(), name: 'Lucerne', cropFactor: monthly(0.8) };
	const rain = Array.from({ length: 120 }, (_, i) => (i % 5 === 0 ? 12 : 0));
	return {
		name,
		settings: { apanMm: monthly(150), rainSource },
		model: { nodes: [outlet, farm], crops: [crop], cropAreas: [{ nodeId: farm.id, cropId: crop.id, areaM2: 40_000 }], transfers: [] },
		series: [
			{ kind: 'rain_catchment_mm', name: '', unit: 'mm', startDate: '2022-01-01', values: rain },
			{ kind: 'rain_catchment_alt_mm', name: '', unit: 'mm', startDate: '2022-01-01', values: rain.map((v, i) => (i % 3 === 0 ? 9 : v / 2)) }
		]
	};
}

const post = (u: User, body: unknown) => u.call('POST', '/projects/import', body);
const reportOf = async (u: User, id: string) => (await u.call('GET', `/projects/${id}/import-report`)).body.report;
async function download(u: User, id: string): Promise<ProjectDocument> {
	const res = await app.request(`/projects/${id}/export.json`, { headers: { cookie: u.cookie, origin: 'http://localhost:7777' } });
	expect(res.status).toBe(200);
	return (await res.json()) as ProjectDocument;
}
/** A run of the project as stored, each id replaced by the order it first appears in, with its warnings apart. */
async function results(u: User, id: string) {
	const out = runModel(await withUser(u.id, (db) => loadModelInput(db, id)));
	const { warnings, ...summary } = out.summary;
	const seen = new Map<string, string>();
	const text = JSON.stringify({ ...out, summary }).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (s) => {
		if (!seen.has(s)) seen.set(s, `#${seen.size}`);
		return seen.get(s)!;
	});
	return { warnings, rest: JSON.parse(text) as unknown, rain: [...out.series.find((x) => x.nodeId === null && x.key === 'rain_final')!.values] };
}

let u: User;
let storedId: string;
let exported: ProjectDocument;

beforeAll(async () => {
	u = await signUp('RainSource');
	const made = await post(u, doc('Stored before the rule', [VALID]));
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	storedId = made.body.project.id;
	// As a project saved before the rule holds it: past the API, which refuses it now.
	await asOwner(`UPDATE project SET settings = jsonb_set(settings, '{rainSource}', $2::jsonb) WHERE id = $1`, [storedId, JSON.stringify([NO_PROVENANCE, VALID])]);
	exported = await download(u, storedId);
	expect(exported.settings.rainSource).toEqual([NO_PROVENANCE, VALID]);
});

describe('importing a download that holds a rain-source period stored before a rule', () => {
	it('round trip: imports, keeps the valid period, and runs to the same results as the original', async () => {
		const res = await post(u, exported);
		expect(res.status, JSON.stringify(res.body)).toBe(201);
		const id = res.body.project.id as string;
		const again = await download(u, id);
		expect(again.settings).toEqual({ ...exported.settings, rainSource: [VALID] });

		const [was, now] = [await results(u, storedId), await results(u, id)];
		expect(now.rest).toEqual(was.rest);
		expect(now.rain).toEqual(was.rain);
		// The one difference: the run of the original says it ignored the period, which the import's report says instead.
		expect(was.warnings).toContain(`${DROPPED}; ignored`);
		expect(now.warnings).toEqual(was.warnings.filter((w) => w !== `${DROPPED}; ignored`));
		// Positive control: the valid period does change the rain, so equal results mean it was kept.
		const none = await post(u, { ...exported, settings: { ...exported.settings, rainSource: [] } });
		expect((await results(u, none.body.project.id)).rain).not.toEqual(was.rain);
	});

	it('names the period in the import report, with the reason and the period as the file had it, sent with a report or not', async () => {
		const plain = await post(u, exported);
		const made = await reportOf(u, plain.body.project.id);
		expect(made).toMatchObject({ source: 'project-file', unmapped: [], notesOmitted: 0 });
		expect(made.notes).toHaveLength(1);
		expect(made.notes[0]).toMatchObject({ code: 'rain-source-period-left-out', severity: 'warning' });
		expect(made.notes[0].message).toContain(DROPPED);
		expect(made.notes[0].message).toContain(JSON.stringify((exported.settings.rainSource as unknown[])[0]));

		const own = { code: 'project-file-note', severity: 'info', message: 'The file holds 1 note.' };
		const sent = await post(u, { ...exported, importReport: { source: 'project-file', fileName: 'catchment.json', importerVersion: 'project file', notes: [own] } });
		const kept = await reportOf(u, sent.body.project.id);
		expect(kept).toMatchObject({ fileName: 'catchment.json', importerVersion: 'project file' });
		expect(kept.notes).toEqual([made.notes[0], own]);
	});

	it('pnpm import:project stores the same report', async () => {
		const id = await importProjectData(exported, u.email);
		expect((await reportOf(u, id)).notes[0].message).toContain(DROPPED);
	});

	it('a file with nothing left out still stores no report of its own', async () => {
		const res = await post(u, doc('Nothing left out', [VALID]));
		expect(res.status).toBe(201);
		expect(await reportOf(u, res.body.project.id)).toBeNull();
	});
});

describe('what stays refused', () => {
	it('a save of the same list: 400 invalid_settings with the engine’s reason, and nothing is stored', async () => {
		const before = await download(u, storedId);
		const res = await u.call('PATCH', `/projects/${storedId}`, { settings: { rainSource: [NO_PROVENANCE, VALID] } });
		expect(res.status).toBe(400);
		expect(res.body).toEqual({
			error: 'invalid request',
			code: 'invalid_settings',
			details: [expect.objectContaining({ path: ['settings', 'rainSource'], message: expect.stringMatching(/^Rain-source period 1 fixed factors need their provenance/) })]
		});
		expect((await download(u, storedId)).settings).toEqual(before.settings);
		// Positive control: the valid list saves.
		const ok = await post(u, doc('Saves', []));
		expect((await u.call('PATCH', `/projects/${ok.body.project.id}`, { settings: { rainSource: [VALID] } })).status).toBe(200);
	});

	it('a refusal of another field carries no settings code', async () => {
		const res = await u.call('PATCH', `/projects/${storedId}`, { description: 7 });
		expect(res.status).toBe(400);
		expect(res.body.code).toBeUndefined();
	});

	it('a malformed document: 400, and nothing is created', async () => {
		const fresh = await signUp('Malformed');
		for (const rainSource of [NO_PROVENANCE, 'none', [7], [{ ...NO_PROVENANCE, start: 'February' }]]) {
			expect((await post(fresh, doc('Malformed', rainSource))).status, JSON.stringify(rainSource)).toBe(400);
		}
		expect((await post(fresh, { ...exported, model: undefined })).status).toBe(400);
		expect((await post(fresh, { ...exported, settings: { ...exported.settings, apanMm: 'lots' } })).status).toBe(400);
		expect((await fresh.call('GET', '/projects')).body.projects).toEqual([]);
	});
});
