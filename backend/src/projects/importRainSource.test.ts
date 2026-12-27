// What an import does with rain-source periods a save refuses
// (importRainSource.ts): the run's own verdict, period by period, for
// settings.rainSource; a fit record's list kept word for word; and which
// lists stay malformed. Invented values only; the round trip through the
// database is importRainSource.db.test.ts.
import { resolveRainSource } from '@water-management/engine';
import { describe, expect, it } from 'vitest';
import { FIT_PERIOD_KEPT, PERIOD_LEFT_OUT, readRainSource } from './importRainSource.js';
import { parseProjectFile } from './import.js';

const months = (v: number) => new Array(12).fill(v);
const fixed = {
	start: '2012-10-01',
	end: '2019-09-30',
	series: 'rain_catchment_alt_mm',
	factors: months(1.1),
	provenance: { source: 'invented', fittedFrom: '2012-10-01', fittedTo: '2015-09-30', method: 'invented overlap' },
	reason: 'invented: the gauge closed'
};
const later = { ...fixed, start: '2020-10-01', end: '2021-09-30' };
const { provenance: _p, ...noProvenance } = fixed;

const outlet = {
	id: crypto.randomUUID(),
	name: 'Outlet',
	kind: 'gauge',
	downstreamNodeId: null,
	sortOrder: 0,
	areaKm2: 10,
	pctUpstreamToDam: 0,
	pctRunoffToDam: 0,
	damCapacityM3: 0,
	damInitialPct: 0.5,
	damMinPct: 0.1,
	divertCapacityM3Day: 0,
	irrigationEfficiency: 0.8,
	returnFlowFraction: 0.1,
	damAreaFullM2: null,
	damAreaExponent: 0.7,
	damSeepagePerDay: 0
};
const file = (settings: Record<string, unknown>) => ({
	name: 'Invented catchment',
	settings,
	model: { nodes: [outlet], crops: [], cropAreas: [], transfers: [] }
});
const rainOf = (settings: Record<string, unknown>) => parseProjectFile(file(settings)).settings.rainSource;

const period = { start: '2015-01-01', end: '2015-12-31', waterYears: [2015], scores: { days: 365, kgePrime: 0.7 } };
const fit = (rainSource: unknown) => ({
	fittedAt: '2026-09-24T10:00:00.000Z',
	engineVersion: '1.120.0',
	model: 'gr4j',
	objective: 'kgePrime',
	bounds: 'wide',
	seed: 7,
	budget: 300,
	evaluations: 900,
	cancelled: false,
	free: ['x1', 'x3'],
	params: { x1: 500, x2: 0, x3: 60, x4: 1.7 },
	startParams: { x1: 350, x2: 0, x3: 90, x4: 1.7 },
	flowKind: 'flow_observed_m3s',
	siteNodeId: null,
	simulatedKey: 'simulated_outflow',
	calibrationStart: null,
	calibrationEnd: null,
	exclusions: [],
	validate: false,
	validationRecord: null,
	fit: period,
	before: period,
	splitSample: null,
	differential: null,
	independentRecord: null,
	notes: [],
	editedParams: [],
	forcing: { panCoefficient: months(0.7), apanMm: months(150), rainSource }
});

describe('settings.rainSource', () => {
	it('leaves a valid list, an absent one and the document itself alone', () => {
		for (const settings of [{}, { rainSource: [] }, { rainSource: [fixed, later] }]) {
			const raw = file(settings);
			const r = readRainSource(raw);
			expect(r.raw).toBe(raw);
			expect(r.notes).toEqual([]);
		}
	});

	it('keeps exactly the periods a run keeps, with a note for each it leaves out, and never changes the document given', () => {
		const overlapping = { ...fixed, start: '2019-01-01', end: '2020-01-01' };
		const reversed = { ...later, start: '2022-09-30', end: '2022-01-01' };
		// The invalid first period covers the second's days: a run drops it before it can overlap anything.
		for (const list of [[noProvenance, later], [noProvenance, fixed, overlapping, later], [fixed, overlapping], [reversed, { ...fixed, extra: 1 }]]) {
			const raw = file({ rainSource: list });
			const before = structuredClone(raw);
			const warnings: string[] = [];
			const run = resolveRainSource(list, warnings);
			const data = parseProjectFile(raw);
			expect(data.settings.rainSource).toEqual(run);
			expect(data.serverNotes.map((n) => n.code)).toEqual(warnings.map(() => PERIOD_LEFT_OUT));
			for (const [i, w] of warnings.entries()) expect(data.serverNotes[i]!.message).toContain(w.replace(/; ignored$/, ''));
			expect(raw).toEqual(before);
		}
	});

	it('the note holds the whole period; one too long for a note is refused, not cut', () => {
		expect(parseProjectFile(file({ rainSource: [noProvenance] })).serverNotes[0]!.message).toContain(JSON.stringify(noProvenance));
		expect(() => rainOf({ rainSource: [{ ...noProvenance, reason: 'x'.repeat(2000) }] })).toThrow(/Rain-source period 1/);
	});

	it('refuses what isn’t a list of dated periods, and a list past 100', () => {
		const many = Array.from({ length: 101 }, (_, i) => ({ ...fixed, start: `${1900 + i}-01-01`, end: `${1900 + i}-06-30` }));
		for (const bad of [null, 'none', noProvenance, [null], [7, noProvenance], [{ ...noProvenance, end: '2019-02-30' }], many]) {
			expect(() => rainOf({ rainSource: bad }), JSON.stringify(bad)?.slice(0, 60)).toThrow();
		}
	});
});

describe('a fit record that names such a period', () => {
	it('keeps its forcing word for word, says so, and imports; a malformed one is refused', () => {
		const data = parseProjectFile(file({ rainSource: [noProvenance, later], fitRecord: fit([noProvenance, later]) }));
		expect(data.settings.rainSource).toEqual([later]);
		expect(data.settings.fitRecord!.forcing!.rainSource).toEqual([noProvenance, later]);
		expect(data.serverNotes.map((n) => n.code)).toEqual([PERIOD_LEFT_OUT, FIT_PERIOD_KEPT]);
		expect(data.serverNotes[1]!.message).toContain('1 Oct 2012 to 30 Sep 2019 fixed factors need their provenance');
		expect(() => parseProjectFile(file({ fitRecord: fit([7]) }))).toThrow();
		// Positive control: a valid record carries its list as before, with nothing to say.
		const ok = parseProjectFile(file({ fitRecord: fit([fixed]) }));
		expect(ok.settings.fitRecord!.forcing!.rainSource).toEqual([fixed]);
		expect(ok.serverNotes).toEqual([]);
	});

	it.each([
		['a value of the wrong type', { ...noProvenance, series: 5 }],
		['factors that are not numbers', { ...noProvenance, factors: 'nonsense' }],
		['a field a period never had', { ...noProvenance, extra: { nested: 1 } }],
		['a reason that is not text', { ...noProvenance, reason: { toString: 1 } }],
		['a NUL', { ...noProvenance, reason: 'a\0b' }],
		['a text past any limit', { ...noProvenance, reason: 'x'.repeat(100_000) }]
	])('is refused, not kept, with %s', (_what, bad) => {
		expect(() => parseProjectFile(file({ fitRecord: fit([bad]) }))).toThrow();
	});

	it('is held to the settings’ size with its list back in', () => {
		// 99 well-formed periods whose reasons a save refuses for their length, about 70,000 characters together.
		const many = Array.from({ length: 99 }, (_, i) => ({ ...noProvenance, start: `${1900 + i}-10-01`, end: `${1901 + i}-09-30`, reason: 'x'.repeat(500) }));
		const refusal = (list: unknown[]) => {
			try {
				parseProjectFile(file({ fitRecord: fit(list) }));
				return null;
			} catch (e) {
				return JSON.stringify((e as { details?: unknown }).details);
			}
		};
		expect(refusal(many)).toContain('settings too large');
		expect(refusal(many.slice(0, 20))).toBeNull(); // the control: the same periods, fewer
	});

	it('the same for a calibration location’s own record', () => {
		const nodeId = crypto.randomUUID();
		const zone = { nodeId, enabled: true, calibrationStart: null, calibrationEnd: null, calibrationFlowKind: null, calibrationExclusions: [], qualityFlags: null, gr4j: null, fitRecord: fit([noProvenance]) };
		const data = parseProjectFile(file({ calibrationZones: [{ ...zone, nodeId: crypto.randomUUID(), fitRecord: null }, zone] }));
		expect(data.settings.calibrationZones![1]!.fitRecord!.forcing!.rainSource).toEqual([noProvenance]);
		expect(data.serverNotes[0]!.message).toMatch(/^The fit of calibration location 2 /);
	});
});
