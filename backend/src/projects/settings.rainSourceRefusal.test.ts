// What docs/model.md §2.4e says a save refuses, held against the save: each
// invalid rain-source period (and §2.4h's gauge MAP without its source) with
// the status and words the API answers, beside what the engine does with the
// same value when it is already stored (drops that period with a warning,
// keeps the others). Then what a save accepts although the period may give no
// rain of its own, because only the records decide; and that a project whose
// stored settings already hold an invalid period still loads, still takes a
// patch of something else, and still runs. All values invented.
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { resolveRainSource, resolveUnitRain } from '@water-management/engine';
import { handleError } from '../http/errors.js';
import { parsePatchBody } from './routes.js';
import { FitRecord, mergeSettings, patchSettings, SettingsPatch } from './settings.js';

const fixed = {
	start: '2012-10-01',
	end: '2019-09-30',
	series: 'rain_catchment_alt_mm',
	factors: new Array(12).fill(1.1),
	provenance: { source: 'invented', fittedFrom: '2012-10-01', fittedTo: '2015-09-30', method: 'invented overlap' },
	reason: 'invented: the gauge closed'
};
const { provenance, ...noProvenance } = fixed;
const era = { series: 'rain_reanalysis_mm', fromWaterYear: 1995, toWaterYear: 2011 };
const fit = { ...noProvenance, factors: 'fit', fitReference: era };
const other = { ...fixed, start: '2020-10-01', end: '2021-09-30' };
const LABEL = '1 Oct 2012 to 30 Sep 2019';

/** The save's answer to a settings patch: PATCH /projects/:id's own body check, through the app's error handler. */
async function save(settings: unknown): Promise<{ status: number; body: { error?: string; code?: string; details?: { path: unknown[]; message: string }[] } }> {
	const app = new Hono();
	app.onError(handleError);
	app.patch('/', async (c) => {
		parsePatchBody({ settings: await c.req.json() });
		return c.json({ ok: true });
	});
	// A real JSON body: an `undefined` field is gone and a `null` one stays, as a client sends them.
	const res = await app.request('/', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings) });
	return { status: res.status, body: (await res.json()) as never };
}

/** Each invalid period §2.4e names: the engine's reason, word for word. */
const INVALID: [string, unknown, string][] = [
	['a fitted period with a provenance', { ...fit, provenance }, 'provenance is for fixed factors; a fit records its own'],
	['a fitted period with a null provenance', { ...fit, provenance: null }, 'provenance is for fixed factors; a fit records its own'],
	['fixed factors without their provenance', noProvenance, 'fixed factors need their provenance: { source, fittedFrom, fittedTo, method }'],
	['fixed factors with a null provenance', { ...fixed, provenance: null }, 'fixed factors need their provenance: { source, fittedFrom, fittedTo, method }'],
	['fixed factors with a fit reference', { ...fixed, fitReference: era }, "fitReference is only for factors: 'fit'"],
	["'fit' without its reference", { ...noProvenance, factors: 'fit' }, "'fit' needs a fitReference: a reference series and its reference era"],
	[
		"'fit' against CHIRPS when the gauge reports to CHIRPS",
		{ ...fit, gaugeInChirps: true, fallback: era, fitReference: { ...era, series: 'rain_chirps_mm' } },
		"can't fit against CHIRPS: the period says CHIRPS ingests its gauge, so the fit would be circular; use a gauge-free reference (reanalysis)"
	],
	['a gauge that reports to CHIRPS with no named fallback', { ...fit, gaugeInChirps: true }, 'the period says CHIRPS ingests its gauge, so its gaps need a fallback that isn’t CHIRPS (reanalysis)'],
	['a reference era that ends before it starts', { ...fit, fitReference: { ...era, fromWaterYear: 2011, toWaterYear: 1995 } }, 'fitReference needs a water-year range (first ≤ last)'],
	['a reference era outside 1800–2200', { ...fit, fitReference: { ...era, fromWaterYear: 1700, toWaterYear: 1750 } }, 'fitReference needs a water-year range (first ≤ last)'],
	['a reference series that is the gauge’s own kind', { ...fit, fitReference: { ...era, series: 'rain_catchment_alt_mm' } }, 'fitReference series must be one of rain_reanalysis_mm, rain_chirps_mm'],
	['CHIRPS named as the fallback', { ...fixed, fallback: { ...era, series: 'rain_chirps_mm' } }, 'fallback series must be one of rain_reanalysis_mm'],
	['a series that isn’t the alternative gauge', { ...fixed, series: 'rain_catchment_mm' }, 'series must be one of rain_catchment_alt_mm'],
	['a factor outside 0.25–4', { ...fixed, factors: [...new Array(11).fill(1), 4.5] }, 'each factor must be a number from 0.25 to 4'],
	['a period that ends before it starts', { ...fixed, start: '2019-09-30', end: '2012-10-01' }, 'ends before it starts']
];

describe('a save refuses each invalid rain-source period §2.4e names (400), where a run would drop it with a warning', () => {
	it('positive control: valid periods are saved, and a run uses every one', async () => {
		for (const list of [[], [fixed], [fit], [fixed, other], [{ ...fit, gaugeInChirps: true, fallback: era }], [{ ...fit, fitReference: { ...era, series: 'rain_chirps_mm' } }]]) {
			expect((await save({ rainSource: list })).status, JSON.stringify(list)).toBe(200);
			const warnings: string[] = [];
			expect(resolveRainSource(list, warnings)).toHaveLength(list.length);
			expect(warnings).toEqual([]);
		}
	});

	for (const [name, period, reason] of INVALID) {
		it(`${name}: 400 with the engine’s reason; stored, the engine drops it alone`, async () => {
			const { status, body } = await save({ rainSource: [period, other] });
			expect(status).toBe(400);
			expect(body.error).toBe('invalid request');
			expect(body.code).toBe('invalid_settings');
			expect(body.details).toEqual([expect.objectContaining({ path: ['settings', 'rainSource'], message: `Rain-source period 1 ${reason}` })]);
			const warnings: string[] = [];
			const used = resolveRainSource(JSON.parse(JSON.stringify([period, other])), warnings);
			const label = (period as { start: string }).start === '2019-09-30' ? '30 Sep 2019 to 1 Oct 2012' : LABEL;
			expect(warnings).toEqual([`rain-source period ${label} ${reason}; ignored`]);
			expect(used.map((p) => p.start)).toEqual([other.start]);
		});
	}

	it('overlapping periods: 400 naming both; stored, the engine keeps the first listed and drops the second', async () => {
		const second = { ...fit, start: '2019-01-01', end: '2021-01-01' };
		const { status, body } = await save({ rainSource: [fixed, second] });
		expect(status).toBe(400);
		expect(body.details).toEqual([expect.objectContaining({ path: ['settings', 'rainSource'], message: 'Rain-source period 2 overlaps period 1' })]);
		const warnings: string[] = [];
		expect(resolveRainSource([fixed, second], warnings).map((p) => p.start)).toEqual([fixed.start]);
		expect(warnings).toEqual([`rain-source period 1 Jan 2019 to 1 Jan 2021 overlaps ${LABEL}; ignored`]);
	});

	it('not a list, and more than 100 periods: 400; stored, the engine uses none, or the first 100', async () => {
		expect((await save({ rainSource: fixed })).status).toBe(400);
		const none: string[] = [];
		expect(resolveRainSource(fixed, none)).toEqual([]);
		expect(none).toEqual(['rain-source periods are not a list; ignored']);
		const many = Array.from({ length: 101 }, (_, i) => ({ ...fixed, start: `${1900 + i}-01-01`, end: `${1900 + i}-06-30` }));
		expect((await save({ rainSource: many })).status).toBe(400);
		expect((await save({ rainSource: many.slice(0, 100) })).status).toBe(200);
		const cut: string[] = [];
		expect(resolveRainSource(many, cut)).toHaveLength(100);
		expect(cut).toEqual(['rain source lists 101 periods; only the first 100 are used']);
	});

	it('a fit record’s forcing is held to the same check', () => {
		const forcing = FitRecord.shape.forcing.unwrap().shape.rainSource;
		expect(forcing.safeParse([fit]).success).toBe(true);
		expect(forcing.safeParse([{ ...fit, provenance }]).success).toBe(false);
	});
});

describe('what a save accepts because only the records can say (the period stays; its days may fall through)', () => {
	it('a reference era no record can cover, and a period before the project has the alternative series', async () => {
		// Water years 1800–1801 are a valid range: whether the reference and the primary gauge share days there is the records' to
		// say, and they can be uploaded after the save. The engine keeps such a period and names the months without a factor
		// (packages/engine/src/rainSourcePeriods.refusals.test.ts).
		const offRecord = { ...fit, fitReference: { ...era, fromWaterYear: 1800, toWaterYear: 1801 } };
		expect((await save({ rainSource: [offRecord] })).status).toBe(200);
		const warnings: string[] = [];
		expect(resolveRainSource([offRecord], warnings)).toHaveLength(1);
		expect(warnings).toEqual([]);
		// The schema never reads the project's series: a period is saved whether or not rain_catchment_alt_mm or the reference is uploaded.
		expect((await save({ rainSource: [fixed] })).status).toBe(200);
	});
});

describe('settings stored with an invalid period (a rule added after they were saved) keep loading, patching and running', () => {
	const stored = { calibration: { rainThresholdMm: 2 }, rainSource: [{ ...fit, provenance }, other] };

	it('load as stored, and the run drops the one period with its warning', () => {
		const loaded = mergeSettings(stored);
		expect(loaded.rainSource).toEqual(stored.rainSource);
		const warnings: string[] = [];
		expect(resolveRainSource(loaded.rainSource, warnings).map((p) => p.start)).toEqual([other.start]);
		expect(warnings).toEqual([`rain-source period ${LABEL} provenance is for fixed factors; a fit records its own; ignored`]);
	});

	it('take a patch that doesn’t send rainSource, which leaves the stored list alone', async () => {
		const patch = { calibration: { rainThresholdMm: 3 } };
		expect((await save(patch)).status).toBe(200);
		const next = patchSettings(stored, SettingsPatch.parse(patch) as never);
		expect(next.rainSource).toEqual(stored.rainSource);
		expect(next.calibration.rainThresholdMm).toBe(3);
	});

	it('but a patch that sends the stored list back is refused until the period is put right', async () => {
		expect((await save({ rainSource: stored.rainSource })).status).toBe(400);
		expect((await save({ rainSource: [fit, other] })).status).toBe(200);
	});
});

describe('unitRain.gaugeMapMm without its source (§2.4h)', () => {
	it('is refused on save (400), and stored it runs Per unit’s defaults with a warning; with its source it is kept', async () => {
		const bad = { mode: 'perUnit', gaugeMapMm: 700 };
		const { status, body } = await save({ unitRain: bad });
		expect(status).toBe(400);
		expect(body).toMatchObject({ error: 'invalid request', code: 'invalid_settings' });
		expect(body.details).toEqual([expect.objectContaining({ path: ['settings', 'unitRain'], message: 'unit rain: gauge a MAP needs its source' })]);
		const warnings: string[] = [];
		expect(resolveUnitRain(bad, warnings).gaugeMapMm ?? null).toBeNull();
		expect(warnings).toEqual(['the per-unit rain setting is ignored (gauge a MAP needs its source): each unit runs on its own rain with no gauge MAP, the default MAP period and no reference gauge']);
		const good = { ...bad, gaugeMapSource: 'invented gauge record' };
		expect((await save({ unitRain: good })).status).toBe(200);
		const none: string[] = [];
		expect(resolveUnitRain(good, none)).toMatchObject({ gaugeMapMm: 700, gaugeMapSource: 'invented gauge record' });
		expect(none).toEqual([]);
	});
});
