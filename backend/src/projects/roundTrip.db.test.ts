// Round trips over the invented example catchments (scripts/examples): import a
// project file, download it (GET /projects/:id/export.json), import that
// download, and download again; or copy the project (POST /projects/:id/copy).
// Every field of the two downloads must agree, ids aside (docs/api.md
// § Projects, "Import a project file").
import { describe, expect, it } from 'vitest';
import { app, signUp } from '../__tests__/helpers.js';
import { buildExamples, buildRiverExample, type ExampleProject } from '../../scripts/examples/catchments.js';
import { buildShowcase } from '../../scripts/examples/showcase.js';
import { blankEwrRuleTable } from '@water-management/engine';
import type { ProjectDocument } from './document.js';

type User = Awaited<ReturnType<typeof signUp>>;

const UUID_IN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * The document with each id replaced by the order it first appears in (object
 * keys walked sorted), so two documents that differ only in their ids compare
 * equal. The download's time and its notes (never imported) are left out.
 */
function canonical(d: ProjectDocument): unknown {
	const seen = new Map<string, string>();
	const tag = (s: string) => {
		if (!seen.has(s)) seen.set(s, `#${seen.size}`);
		return seen.get(s)!;
	};
	const walk = (v: unknown): unknown => {
		if (typeof v === 'string') {
			// An id anywhere in a string: a bare one, a key that names a node after an '@' (a gauge's record, a unit's rain),
			// a kept check's or kept problem's item id (`outlier:<series>:…`, `problem:data:<series>`).
			return v.replace(UUID_IN, tag);
		}
		if (Array.isArray(v)) return v.map(walk);
		if (v && typeof v === 'object') {
			const out: Record<string, unknown> = {};
			for (const k of Object.keys(v).sort()) out[typeof walk(k) === 'string' ? (walk(k) as string) : k] = walk((v as Record<string, unknown>)[k]);
			return out;
		}
		return v;
	};
	const { exportedAt: _at, notes: _notes, ...rest } = d;
	return walk(rest);
}

async function download(u: User, projectId: string): Promise<ProjectDocument> {
	const res = await app.request(`/projects/${projectId}/export.json`, { headers: { cookie: u.cookie, origin: 'http://localhost:7777' } });
	expect(res.status).toBe(200);
	return (await res.json()) as ProjectDocument;
}

async function importFile(u: User, file: unknown): Promise<string> {
	const { status, body } = await u.call('POST', '/projects/import', file);
	expect(status, JSON.stringify(body)).toBe(201);
	return body.project.id as string;
}

const examples: ExampleProject[] = [...buildExamples({ fit: false }), buildRiverExample({ fit: false }), buildShowcase({ fit: false })];

describe('project file round trips over the example catchments', () => {
	for (const ex of examples) {
		it(`${ex.name}: download → import → download changes nothing but ids`, async () => {
			const u = await signUp('RoundTrip');
			const first = await download(u, await importFile(u, ex));
			const second = await download(u, await importFile(u, first));
			expect(canonical(second)).toEqual(canonical(first));
		});

		it(`${ex.name}: a copy downloads as the original does`, async () => {
			const u = await signUp('Copy');
			const id = await importFile(u, ex);
			const first = await download(u, id);
			const { status, body } = await u.call('POST', `/projects/${id}/copy`, { name: first.name });
			expect(status, JSON.stringify(body)).toBe(201);
			const copy = await download(u, body.project.id);
			expect(canonical(copy)).toEqual(canonical(first));
		});
	}
});

describe('a kept Warnings-page problem about a series round-trips with the series', () => {
	it('download → import → download, and a copy, keep `problem:data:<id>` naming the same series', async () => {
		const u = await signUp('RoundTripKept');
		const base = buildExamples({ fit: false })[0]!;
		const sid = crypto.randomUUID();
		const series = base.series!.map((s, i) => (i === 0 ? { ...s, id: sid } : s));
		const file = { ...base, series, settings: { ...base.settings, warningsKept: [{ id: `problem:data:${sid}`, note: 'record ended' }] } };
		const keptSeries = (d: ProjectDocument) => {
			const id = ((d.settings.warningsKept as { id: string }[])[0]!.id).slice('problem:data:'.length);
			return d.series.find((s) => s.id === id);
		};
		const id = await importFile(u, file);
		const first = await download(u, id);
		expect(keptSeries(first)).toMatchObject({ kind: series[0]!.kind, name: series[0]!.name });
		const second = await download(u, await importFile(u, first));
		expect(keptSeries(second)).toMatchObject({ kind: series[0]!.kind, name: series[0]!.name });
		expect(canonical(second)).toEqual(canonical(first));
		const { body } = await u.call('POST', `/projects/${id}/copy`, { name: first.name });
		const copy = await download(u, body.project.id);
		expect(keptSeries(copy)).toMatchObject({ kind: series[0]!.kind, name: series[0]!.name });
		expect(canonical(copy)).toEqual(canonical(first));
	});
});

// Every setting that names a node or a series, set at once on the invented showcase (scripts/examples/showcase.ts),
// so the download → import → download round trip and the copy are checked for each, not only the ones the
// example catchments happen to use. Invented names and values only.
//
// Covered (settings.ts SettingsPatch, engine project.ts ProjectSettings): ewrRules[].siteNodeId; outcomes.siteNodeId;
// ewrHeadline.siteNodeId; droughtRestriction.damNodeIds, .nodeIds, .ewrTrigger.siteNodeId; unitRain.reference (gauge
// key `<kind>@<unit>` and unitId) and unitRain.chirpsUnits; apanUnits.units; rainStations (catchment and units'
// stationId, correctAgainst and patch, a unit's levelOnly, units' keys, sites, unreliable); calibrationSiteNodeId; calibrationZones[]
// (nodeId and its fit record); unitParamsFrom (both sides); flowMissing; checksKept; warningsKept (`problem:data:`);
// fitRecord (siteNodeId, flowSeriesId, flowMissing, checksKept, zone.nodeId/units/borrowed, and the forcing
// fingerprints that name nodes and series: forcing.unitRain's units and reference, forcing.apanUnits.units,
// forcing.catchmentStation); and in the model, a transfer's from/to, lossReturnNodeId and destinations.
// Not here: settings.wr2012.reference.lookup names a map feature, which a project file doesn't carry (copyMap.db.test.ts
// covers the copy); settings.gr4jPrior isn't in a project file's settings (SettingsPatch drops it), and
// damStorageReset is the outlook triggers' own, never stored.
describe('a project with every node- and series-referencing setting round-trips and copies with each reference following its row', () => {
	const months = (v: number) => Array.from({ length: 12 }, () => v);
	const period = { start: '2015-01-01', end: '2015-12-31', waterYears: [2015], scores: { days: 365, kgePrime: 0.7 } };

	function maximal(): ExampleProject {
		const base = buildShowcase({ fit: false });
		const byName = (n: string) => base.model.nodes.find((x) => x.name === n)!.id;
		const [outlet, gauge] = [byName('Showcase Outlet'), byName('Kraaivlei Gauge')];
		const [u1, u2, u3] = [byName('Rivieroewer'), byName('Vleiplaas'), byName('Kransdal')];
		const ids = { rain: crypto.randomUUID(), flow: crypto.randomUUID(), gaugeFlow: crypto.randomUUID(), unitRain: crypto.randomUUID(), stA: crypto.randomUUID(), stB: crypto.randomUUID() };
		const rain = base.series!.find((s) => s.kind === 'rain_catchment_mm')!;
		const flow = base.series!.find((s) => s.kind === 'flow_observed_m3s')!;
		const series = [
			...base.series!.map((s) => (s === rain ? { ...s, id: ids.rain } : s === flow ? { ...s, id: ids.flow } : s)),
			{ ...flow, id: ids.gaugeFlow, name: 'Invented weir at the inner gauge', siteNodeId: gauge },
			{ ...rain, id: ids.unitRain, name: 'Invented farm gauge', siteNodeId: u2 },
			{ ...rain, id: ids.stA, name: 'Invented station A', station: { mapMm: 700, mapSource: 'Invented', lat: -33.1, lon: 19.1 } },
			{ ...rain, id: ids.stB, name: 'Invented station B', station: { mapMm: 760, mapSource: 'Invented', lat: -33.2, lon: 19.2 } }
		];
		const table = (site: string | null) => ({ ...blankEwrRuleTable(site), source: 'Invented desktop estimate', sourceKind: 'desktop', ewr: Array.from({ length: 12 }, () => [9, 8, 7, 6, 5, 4, 3, 2, 1, 0.5]) });
		const fit = (site: string | null, flowSeriesId: string, extra: Record<string, unknown>) => ({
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
			siteNodeId: site,
			flowSeriesId,
			simulatedKey: 'simulated_outflow',
			calibrationStart: null,
			calibrationEnd: null,
			exclusions: [],
			flowMissing: { [flowSeriesId]: [{ start: '2016-02-01', end: '2016-02-10', reason: 'Invented: weir silted' }] },
			checksKept: [`outlier:${flowSeriesId}:2017-01-03:2017-01-04`],
			validate: false,
			validationRecord: null,
			fit: period,
			before: period,
			splitSample: null,
			differential: null,
			independentRecord: null,
			notes: [],
			editedParams: [],
			...extra
		});
		const forcing = {
			panCoefficient: months(0.7),
			apanMm: months(150),
			unitRain: {
				mode: 'perUnit',
				gaugeMapMm: 738,
				mapPeriod: { start: '1991-01-01', end: '2020-12-31' },
				reference: { gauge: `rain_catchment_mm@${u2}`, unitId: u2 },
				units: [
					{ nodeId: u2, rule: 'unitGauge', rainKey: `rain_catchment_mm@${u2}`, factor: 1, factorSource: 'gauge', gaugeMapFactor: null, gaugeChecked: true },
					{ nodeId: u1, rule: 'station', rainKey: `rain_station_mm#${ids.stB}`, factor: 1, factorSource: 'gauge', gaugeMapFactor: null, stationCorrectAgainst: ids.stB, stationFactors: null, stationFit: 'adjusted', stationPatch: [`station:${ids.stA}`, 'chirps'] }
				]
			},
			apanUnits: { dataset: 'Invented A-pan grid', units: { [u1]: months(160) } },
			catchmentStation: { stationId: ids.stA, scaleToMap: true, correctAgainst: ids.stB, catchmentMapMm: 738, ratio: 1.05, factors: null, stationFit: 'adjusted', patch: [`station:${ids.stB}`, 'chirps'] }
		};
		const settings = {
			...base.settings,
			ewrRules: [table(null), table(gauge)],
			outcomes: { siteNodeId: gauge },
			ewrHeadline: { source: 'ruleTable', siteNodeId: gauge },
			droughtRestriction: { reviewDates: ['10-01'], levels: [{ belowPct: 0.4, cuts: { crops: 0.2 } }], basis: 'dams', damNodeIds: [u1], nodeIds: [u2, u3], ewrTrigger: { siteNodeId: gauge, level: 1 } },
			unitRain: { ...(base.settings!.unitRain as object), reference: { gauge: `rain_catchment_mm@${u2}`, unitId: u2 }, chirpsUnits: { [u3]: { correction: 'bias' } } },
			apanBasis: 'units',
			apanUnits: { dataset: 'Invented A-pan grid', source: 'Invented', units: { [u1]: months(160), [u3]: months(170) } },
			rainStations: {
				catchment: { stationId: ids.stA, correctAgainst: ids.stB, patch: [{ source: 'station', stationId: ids.stB }, { source: 'chirps' }] },
				units: { [u1]: { stationId: ids.stB, correctAgainst: ids.stA, levelOnly: true, patch: [{ source: 'station', stationId: ids.stA }] } },
				sites: { [ids.stA]: { unitId: u2 } },
				unreliable: { [ids.stB]: [['2015-01-01', '2015-02-01']], [ids.rain]: [['2014-03-01', '2014-03-05']] }
			},
			calibrationSiteNodeId: gauge,
			calibrateAtOutlet: true,
			calibrationZones: [
				{
					nodeId: gauge,
					enabled: true,
					calibrationStart: null,
					calibrationEnd: null,
					calibrationFlowKind: 'flow_observed_m3s',
					calibrationExclusions: [],
					qualityFlags: null,
					gr4j: { x1: 500, x2: 0, x3: 60, x4: 1.7 },
					fitRecord: fit(gauge, ids.gaugeFlow, { zone: { nodeId: gauge, units: [u2, u3], borrowed: [u1] } })
				}
			],
			unitParamsFrom: { [u1]: gauge },
			flowMissing: { [ids.flow]: [{ start: '2016-02-01', end: '2016-02-10', reason: 'Invented: weir silted' }], [ids.gaugeFlow]: [{ waterYear: 2018, reason: 'Invented: rebuilt' }] },
			checksKept: [`outlier:${ids.flow}:2017-01-03:2017-01-04`, `flatline:${ids.gaugeFlow}:2018-05-01:2018-05-09`],
			warningsKept: [{ id: `problem:data:${ids.unitRain}`, note: 'Invented: record ended' }],
			gr4j: { x1: 500, x2: 0, x3: 60, x4: 1.7 },
			fitRecord: fit(null, ids.flow, { forcing })
		};
		const transfer = {
			id: crypto.randomUUID(),
			fromNodeId: u3,
			toNodeId: u1,
			months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
			maxRateM3s: 0.1,
			dailyCapM3: null,
			minStoragePct: 0,
			enabled: true,
			priority: 0,
			source: 'dam',
			lossPct: 0.1,
			lossReturnPct: 0.5,
			lossReturnNodeId: gauge,
			destinations: [
				{ nodeId: u1, pct: 0.5 },
				{ nodeId: u2, pct: 0.5 }
			]
		};
		void outlet;
		return { ...base, name: 'Maximal settings (invented)', settings, series, model: { ...base.model, transfers: [...base.model.transfers, transfer] } } as unknown as ExampleProject;
	}

	/** Every id the download's settings and transfers name (keys and values) that isn't a node, transfer or series of that download. */
	function danglingIds(d: ProjectDocument): string[] {
		const known = new Set<string>([...d.model.nodes.map((n) => n.id), ...d.model.transfers.map((t) => t.id), ...d.series.flatMap((s) => (s.id ? [s.id] : []))]);
		const out: string[] = [];
		const walk = (v: unknown): void => {
			if (typeof v === 'string') for (const m of v.match(UUID_IN) ?? []) !known.has(m) && out.push(m);
			else if (Array.isArray(v)) v.forEach(walk);
			else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(k), walk(x);
		};
		walk(d.settings);
		walk(d.model.transfers);
		return out;
	}

	it('download → import → download changes nothing but ids, and every id names a row of its own download', async () => {
		const u = await signUp('RoundTripMax');
		const first = await download(u, await importFile(u, maximal()));
		expect(danglingIds(first)).toEqual([]);
		const second = await download(u, await importFile(u, first));
		expect(danglingIds(second)).toEqual([]);
		expect(canonical(second)).toEqual(canonical(first));
	});

	it('a copy downloads as the original does, every id naming the copy’s own rows', async () => {
		const u = await signUp('CopyMax');
		const id = await importFile(u, maximal());
		const first = await download(u, id);
		const { status, body } = await u.call('POST', `/projects/${id}/copy`, { name: first.name });
		expect(status, JSON.stringify(body)).toBe(201);
		const copy = await download(u, body.project.id);
		expect(danglingIds(copy)).toEqual([]);
		expect(canonical(copy)).toEqual(canonical(first));
	});
});
