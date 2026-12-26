// The licence and shape gates on the map's production data
// (scripts/release/map-data-gates.mjs): the frontend's tile variables, and a
// reference load's inputs, each with its positive control.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { APAN_DATASETS, BLOCKED_EVAPORATION, DATASETS, SPAN_EVAPORATION, frontendProblems, frontendSources, LOADABLE, legalTextHas, loadProblems, REQUIRED_TEXT } from './map-data-gates.mjs';

const has = () => true;
const lacks = () => false;

describe('frontend: the tile variables', () => {
	it('empty everywhere is fine (the map draws the plain background)', () => {
		assert.deepEqual(frontendProblems({}, lacks), []);
		assert.deepEqual(frontendProblems({ PUBLIC_TILES_URL: '', PUBLIC_TILES_GLYPHS_URL: ' ', PUBLIC_TERRAIN_URL: '' }, lacks), []);
	});

	it('the documented same-origin paths pass, the relief with its liability sentence', () => {
		const env = { PUBLIC_TILES_URL: '/tiles/south-africa.pmtiles', PUBLIC_TILES_GLYPHS_URL: '/tiles/fonts/{fontstack}/{range}.pbf', PUBLIC_TERRAIN_URL: '/tiles/terrain.pmtiles', PUBLIC_CHANNELS_URL: '/tiles/channels.pmtiles' };
		assert.deepEqual(frontendProblems(env, has), []);
	});

	it('refuses another origin, another path, or a glyph template that is not the served one', () => {
		for (const [k, v] of [
			['PUBLIC_TILES_URL', 'https://tiles.example.org/sa.pmtiles'],
			['PUBLIC_TILES_URL', '/api/tiles.pmtiles'],
			['PUBLIC_TILES_URL', '/tiles/../x.pmtiles'],
			['PUBLIC_TERRAIN_URL', '//evil.example/terrain.pmtiles'],
			['PUBLIC_CHANNELS_URL', 'http://localhost:9002/tiles/channels.pmtiles'],
			['PUBLIC_TILES_GLYPHS_URL', '/tiles/fonts/{fontstack}/{range}.json']
		]) {
			assert.equal(frontendProblems({ [k]: v }, has).length, 1, `${k}=${v}`);
		}
	});

	it('the relief waits for the Copernicus Art. 6(c) sentence in the legal text', () => {
		const [p] = frontendProblems({ PUBLIC_TERRAIN_URL: '/tiles/terrain.pmtiles' }, lacks);
		assert.match(p, /Art\. 6\(c\)/);
		assert.deepEqual(frontendProblems({ PUBLIC_TILES_URL: '/tiles/south-africa.pmtiles' }, lacks), [], 'the basemap needs no such sentence');
		const [c] = frontendProblems({ PUBLIC_CHANNELS_URL: '/tiles/channels.pmtiles' }, lacks);
		assert.match(c, /DEM rivers.*Art\. 6\(c\)/);
	});
});

describe('load: a reference load’s inputs', () => {
	const landCover = { LOAD_KIND: 'land-cover', LOAD_KEY: 'reference/land-cover/worldcover-2021.json.gz', LOAD_SHA256: 'a'.repeat(64), LOAD_DATASET: 'WorldCover-2021-v200', LOAD_SOURCE: '', LOAD_MIN_ORDER: '1' };
	const evaporation = { ...landCover, LOAD_KIND: 'evaporation', LOAD_KEY: 'reference/evaporation/dpet-1991-2020.json.gz', LOAD_DATASET: 'dPET-1991-2020' };
	const rivers = { ...landCover, LOAD_KIND: 'rivers', LOAD_KEY: 'reference/rivers/hydrorivers-za.geojson.gz', LOAD_DATASET: 'HydroRIVERS-v10', LOAD_SOURCE: 'HydroRIVERS v1.0 © WWF' };

	it('well-formed loads of the allowed kinds pass (rivers once Exhibit B is in the legal text)', () => {
		assert.deepEqual(loadProblems(landCover, lacks), []);
		assert.deepEqual(loadProblems(rivers, has), []);
		// dPET is CC BY 4.0: its attribution travels with the data (the dataset row), no legal-text sentence first.
		assert.deepEqual(loadProblems(evaporation, lacks), []);
		// GeoNames is CC BY 4.0 too: the credit is stored on every place and shown with each search that lists one (docs/maps.md § Search).
		const gazetteer = { ...landCover, LOAD_KIND: 'gazetteer', LOAD_KEY: 'reference/gazetteer/za-2026-10.txt.gz', LOAD_DATASET: 'GeoNames-ZA-2026-10' };
		assert.deepEqual(loadProblems(gazetteer, lacks), []);
		// The Southwestern Cape MAP surface: its credit is stored with the dataset and shown with the layer (docs/maps.md § MAP grid).
		const mapGrid = { ...landCover, LOAD_KIND: 'map-grid', LOAD_KEY: 'reference/map-grid/waas-swcape.json.gz', LOAD_DATASET: 'WAAS-SWCape-2007' };
		assert.deepEqual(loadProblems(mapGrid, lacks), []);
		// SoilGrids 2.0, iSDAsoil, GRDC-Caravan and HydroATLAS are CC BY 4.0: the attribution is stored with the dataset (issue #622).
		const soils = { ...landCover, LOAD_KIND: 'soils', LOAD_KEY: 'reference/soils/soils-d1.json.gz', LOAD_DATASET: 'SoilGrids2-iSDA-D1' };
		assert.deepEqual(loadProblems(soils, lacks), []);
		const donors = { ...landCover, LOAD_KIND: 'gr4j-donors', LOAD_KEY: 'reference/gr4j-donors/caravan-d1.json.gz', LOAD_DATASET: 'Caravan-D1-2026' };
		assert.deepEqual(loadProblems(donors, lacks), []);
		assert.match(loadProblems({ ...donors, LOAD_KEY: 'reference/soils/caravan-d1.json.gz' }, lacks).join('\n'), /reference\/gr4j-donors\//);
		// The DWS quaternary outlines with their WR2012 values: allowed by the operator's decision of 2026-11-02 (docs/maps.md § Sources).
		const quaternaries = { ...landCover, LOAD_KIND: 'quaternaries', LOAD_KEY: 'reference/quaternaries/wr2012.geojson.gz', LOAD_DATASET: 'WR2012' };
		assert.deepEqual(loadProblems(quaternaries, lacks), []);
		// WR2012's monthly evaporation per quaternary (WRSM2000 configurations): the operator's decision of 2026-11-03.
		const quaternaryEvaporation = { ...landCover, LOAD_KIND: 'quaternary-evaporation', LOAD_KEY: 'reference/quaternary-evaporation/wrsm2000-wma16-19.csv', LOAD_DATASET: 'WR2012-WRSM2000' };
		assert.deepEqual(loadProblems(quaternaryEvaporation, lacks), []);
		assert.deepEqual(LOADABLE, ['land-cover', 'evaporation', 'rivers', 'gazetteer', 'map-grid', 'tiles', 'waterbodies', 'dws', 'soils', 'gr4j-donors', 'quaternaries', 'quaternary-evaporation']);
	});

	it('a DWS flow table needs its reference, takes a station only as a river gauge code, and no other kind takes one', () => {
		const dws = { ...landCover, LOAD_KIND: 'dws', LOAD_KEY: 'reference/dws/reply-01.txt.gz', LOAD_DATASET: 'dws-reply-01', LOAD_SOURCE: 'SYNTHETIC-REPLY-0001' };
		// DWS's permission is the operator's record (docs/data-sources.md § dws-flow): no legal-text sentence gates it.
		assert.deepEqual(loadProblems(dws, lacks), []);
		assert.deepEqual(loadProblems({ ...dws, LOAD_STATION: 'X0H001', LOAD_KEY: 'reference/dws/page.html' }, lacks), []);
		assert.match(loadProblems({ ...dws, LOAD_SOURCE: ' ' }, has).join('\n'), /dws needs a source/);
		assert.match(loadProblems({ ...dws, LOAD_SOURCE: 'x'.repeat(201) }, has).join('\n'), /dws needs a source of 1 to 200/);
		// X0E001: an evaporation station. DWS's permission covers river flow only, so its pan record can't ride in as a dws load (issue #646 item 6).
		for (const station of ['X0R001', 'X0E001', 'x0h001', 'X0H0011', 'X0H001;']) {
			const problems = loadProblems({ ...dws, LOAD_STATION: station }, has);
			assert.equal(problems.length, 1, station);
			assert.match(problems[0], /river gauge code/);
			assert.doesNotMatch(problems[0], new RegExp(station.replace(/[;]/g, '')));
		}
		assert.match(loadProblems({ ...landCover, LOAD_STATION: 'X0H001' }, has).join('\n'), /station is for the dws kind only/);
		// No station code in the public log's key or label.
		for (const patch of [{ LOAD_KEY: 'reference/dws/X0H001-reply.txt' }, { LOAD_DATASET: 'x0h001-1990-2009' }]) {
			assert.match(loadProblems({ ...dws, ...patch }, has).join('\n'), /without a station code/, JSON.stringify(patch));
		}
		assert.match(loadProblems({ ...dws, LOAD_KEY: 'reference/land-cover/reply.txt' }, has).join('\n'), /reference\/dws\/<file>/);
	});

	it('a table load may name its originals folder and upstream version; both are checked, never echoed, and tiles takes neither', () => {
		const SECRET = 'AKIAEXAMPLESECRET';
		for (const LOAD_ORIGINALS of ['originals/land-cover/', 'originals/land-cover/2021-v200/', 'originals/land-cover/a/b/c/d/']) {
			assert.deepEqual(loadProblems({ ...landCover, LOAD_ORIGINALS, LOAD_UPSTREAM_VERSION: 'v200 (2021)' }, lacks), [], LOAD_ORIGINALS);
		}
		// Empty is "not given": the load is as it was before the inputs existed.
		assert.deepEqual(loadProblems({ ...landCover, LOAD_ORIGINALS: '', LOAD_UPSTREAM_VERSION: '' }, lacks), []);
		for (const LOAD_ORIGINALS of [
			'originals/rivers/', // another kind's folder
			'originals/land-cover', // no closing slash
			`originals/land-cover/${SECRET}.zip`, // a file, not a folder
			'originals/', // no kind
			'reference/land-cover/',
			`s3://${SECRET}/originals/land-cover/`,
			`https://${SECRET}/originals/land-cover/`,
			`/originals/land-cover/${SECRET}/`,
			`originals/land-cover/../${SECRET}/`,
			`originals/land-cover/a..${SECRET}/`,
			`originals/land-cover/.${SECRET}/`,
			`originals/land-cover/${SECRET} x/`,
			`originals/land-cover/${SECRET}/\n`,
			`originals/land-cover/a/b/c/d/${SECRET}/`, // too deep
			`originals/land-cover/${`${'a'.repeat(99)}/`.repeat(2)}` // over 200 characters
		]) {
			const problems = loadProblems({ ...landCover, LOAD_ORIGINALS }, lacks);
			assert.equal(problems.length, 1, LOAD_ORIGINALS);
			assert.match(problems[0], /^originals must be originals\/land-cover\/ or a folder under it/);
			assert.doesNotMatch(problems[0], new RegExp(SECRET));
		}
		for (const LOAD_UPSTREAM_VERSION of [`1\n${SECRET}`, `${SECRET}\u0000`, ` ${SECRET}`, `${SECRET} `, `${SECRET}\u00e9`, `${SECRET}\u007f`, 'x'.repeat(101)]) {
			const problems = loadProblems({ ...landCover, LOAD_UPSTREAM_VERSION }, lacks);
			assert.equal(problems.length, 1, JSON.stringify(LOAD_UPSTREAM_VERSION));
			assert.match(problems[0], /^upstream_version must be 1 to 100 printable ASCII characters/);
			assert.doesNotMatch(problems[0], new RegExp(SECRET));
		}
		assert.deepEqual(loadProblems({ ...landCover, LOAD_UPSTREAM_VERSION: 'x'.repeat(100) }, lacks), []);
		// A tile archive's provenance file lists its own originals and version.
		const tiles = { ...landCover, LOAD_KIND: 'tiles', LOAD_KEY: 'reference/tiles/terrain.provenance.json', LOAD_DATASET: 'terrain' };
		assert.deepEqual(loadProblems(tiles, lacks), []);
		for (const patch of [{ LOAD_ORIGINALS: 'originals/tiles/' }, { LOAD_UPSTREAM_VERSION: '0.0.13' }]) {
			assert.deepEqual(loadProblems({ ...tiles, ...patch }, lacks), ['tiles takes no originals or upstream_version: the provenance file carries the archive’s own'], JSON.stringify(patch));
		}
		// The public log again: a dws load's originals folder and version name no station.
		const dws = { ...landCover, LOAD_KIND: 'dws', LOAD_KEY: 'reference/dws/reply-01.txt.gz', LOAD_DATASET: 'dws-reply-01', LOAD_SOURCE: 'SYNTHETIC-REPLY-0001' };
		assert.deepEqual(loadProblems({ ...dws, LOAD_ORIGINALS: 'originals/dws/reply-01/', LOAD_UPSTREAM_VERSION: 'reply of 2026-10-28' }, lacks), []);
		for (const patch of [{ LOAD_ORIGINALS: 'originals/dws/X0H001/' }, { LOAD_UPSTREAM_VERSION: 'x0h001 1990-2009' }]) {
			assert.match(loadProblems({ ...dws, ...patch }, lacks).join('\n'), /without a station code/, JSON.stringify(patch));
		}
	});

	it('a table load may name its originals manifest with its SHA-256: together or not at all, never for tiles, never echoed', () => {
		const SECRET = 'AKIAEXAMPLESECRET';
		const manifest = { LOAD_ORIGINALS_MANIFEST: 'reference/land-cover/2021-v200.originals.json', LOAD_ORIGINALS_MANIFEST_SHA256: 'c'.repeat(64) };
		// The positive control: both given, with and without the folder.
		assert.deepEqual(loadProblems({ ...landCover, ...manifest }, lacks), []);
		assert.deepEqual(loadProblems({ ...landCover, ...manifest, LOAD_ORIGINALS: 'originals/land-cover/2021-v200/' }, lacks), []);
		assert.deepEqual(loadProblems({ ...landCover, LOAD_ORIGINALS_MANIFEST: '', LOAD_ORIGINALS_MANIFEST_SHA256: '' }, lacks), []);
		for (const patch of [{ LOAD_ORIGINALS_MANIFEST_SHA256: '' }, { LOAD_ORIGINALS_MANIFEST: '' }]) {
			assert.deepEqual(loadProblems({ ...landCover, ...manifest, ...patch }, lacks), ['originals_manifest and originals_manifest_sha256 are given together or not at all'], JSON.stringify(patch));
		}
		for (const LOAD_ORIGINALS_MANIFEST of [
			'reference/rivers/v1.originals.json', // another kind's folder
			`originals/land-cover/${SECRET}.json`, // the originals folder, which the load can't read
			`reference/land-cover/${SECRET}/m.json`, // a folder down
			`s3://${SECRET}/reference/land-cover/m.json`,
			`/reference/land-cover/${SECRET}.json`,
			`reference/land-cover/../${SECRET}.json`,
			`reference/land-cover/a..${SECRET}.json`,
			`reference/land-cover/${SECRET} x.json`,
			`reference/land-cover/${SECRET}.json\n`
		]) {
			const problems = loadProblems({ ...landCover, ...manifest, LOAD_ORIGINALS_MANIFEST }, lacks);
			assert.equal(problems.length, 1, LOAD_ORIGINALS_MANIFEST);
			assert.match(problems[0], /^originals_manifest must be reference\/land-cover\/<file>/);
			assert.doesNotMatch(problems[0], new RegExp(SECRET));
		}
		assert.deepEqual(loadProblems({ ...landCover, ...manifest, LOAD_ORIGINALS_MANIFEST: landCover.LOAD_KEY }, lacks), ['originals_manifest must be another file than the one being loaded']);
		for (const LOAD_ORIGINALS_MANIFEST_SHA256 of ['C'.repeat(64), 'c'.repeat(63), `${'c'.repeat(64)}0`, SECRET]) {
			const problems = loadProblems({ ...landCover, ...manifest, LOAD_ORIGINALS_MANIFEST_SHA256 }, lacks);
			assert.equal(problems.length, 1, LOAD_ORIGINALS_MANIFEST_SHA256);
			assert.match(problems[0], /^originals_manifest_sha256 must be the manifest’s SHA-256/);
			assert.doesNotMatch(problems[0], new RegExp(SECRET));
		}
		// A tile archive's provenance file lists its own originals.
		const tiles = { ...landCover, LOAD_KIND: 'tiles', LOAD_KEY: 'reference/tiles/terrain.provenance.json', LOAD_DATASET: 'terrain' };
		for (const patch of [manifest, { LOAD_ORIGINALS_MANIFEST: 'reference/tiles/terrain.originals.json' }, { LOAD_ORIGINALS_MANIFEST_SHA256: 'c'.repeat(64) }]) {
			assert.deepEqual(loadProblems({ ...tiles, ...patch }, lacks), ['tiles takes no originals_manifest: the provenance file lists the archive’s own originals'], JSON.stringify(patch));
		}
		// The public log again: a dws load's manifest key names no station.
		const dws = { ...landCover, LOAD_KIND: 'dws', LOAD_KEY: 'reference/dws/reply-01.txt.gz', LOAD_DATASET: 'dws-reply-01', LOAD_SOURCE: 'SYNTHETIC-REPLY-0001' };
		const sha256 = { LOAD_ORIGINALS_MANIFEST_SHA256: 'c'.repeat(64) };
		assert.deepEqual(loadProblems({ ...dws, ...sha256, LOAD_ORIGINALS_MANIFEST: 'reference/dws/reply-01.originals.json' }, lacks), []);
		assert.match(loadProblems({ ...dws, ...sha256, LOAD_ORIGINALS_MANIFEST: 'reference/dws/X0H001.originals.json' }, lacks).join('\n'), /without a station code/);
	});

	it('a MAP grid loads only a dataset whose licence is recorded, with no source of its own', () => {
		const mapGrid = { ...landCover, LOAD_KIND: 'map-grid', LOAD_KEY: 'reference/map-grid/grid.json.gz', LOAD_DATASET: 'WAAS-SWCape-2007' };
		assert.deepEqual(DATASETS['map-grid'], ['WAAS-SWCape-2007', 'Lynch-2004']);
		// The Lynch (2004) national grid: allowed by the operator's decision of 2026-11-08 (docs/legal/map-data-licences.md § 3.3e).
		assert.deepEqual(loadProblems({ ...mapGrid, LOAD_DATASET: 'Lynch-2004', LOAD_KEY: 'reference/map-grid/lynch-2004.json.gz' }, lacks), []);
		for (const dataset of ['Lynch-2005', 'Some-other-surface']) {
			const problems = loadProblems({ ...mapGrid, LOAD_DATASET: dataset }, has);
			assert.equal(problems.length, 1, dataset);
			assert.match(problems[0], /only the datasets whose licence is recorded: WAAS-SWCape-2007, Lynch-2004/);
			assert.doesNotMatch(problems[0], new RegExp(dataset));
		}
		assert.match(loadProblems({ ...mapGrid, LOAD_SOURCE: 'Lynch 2004' }, has).join('\n'), /takes no source/);
		// Positive control: a kind not listed by dataset takes any well-formed label.
		assert.deepEqual(loadProblems({ ...landCover, LOAD_DATASET: 'Some-other-surface' }, has), []);
	});

	it('records a tile archive’s provenance only for the four archives, with no source and no legal-text gate', () => {
		const tiles = { ...landCover, LOAD_KIND: 'tiles', LOAD_KEY: 'reference/tiles/terrain-2026-10-27.json', LOAD_DATASET: 'terrain' };
		// Recording where an archive came from publishes nothing: the relief's Art. 6(c) gate is the upload's and the frontend's, not this.
		assert.deepEqual(loadProblems(tiles, lacks), []);
		assert.deepEqual(DATASETS.tiles, ['basemap', 'fonts', 'terrain', 'water']);
		assert.match(loadProblems({ ...tiles, LOAD_DATASET: 'rivers' }, has).join('\n'), /only the datasets whose licence is recorded: basemap, fonts, terrain, water/);
		assert.match(loadProblems({ ...tiles, LOAD_SOURCE: 'x' }, has).join('\n'), /takes no source/);
		assert.match(loadProblems({ ...tiles, LOAD_KEY: 'originals/terrain/terrain.pmtiles' }, has).join('\n'), /reference\/tiles\/<file>/);
	});

	it('refuses a modelled Class-A pan (PenPan) or any A-pan evaporation grid by its key or label; dPET still passes', () => {
		assert.deepEqual(loadProblems(evaporation, lacks), []);
		for (const extra of [
			{ LOAD_KEY: 'reference/evaporation/penpan-1991-2020.json.gz' },
			{ LOAD_DATASET: 'PenPan-1991-2020' },
			{ LOAD_DATASET: 'apan-power' },
			{ LOAD_KEY: 'reference/evaporation/class-a-grid.json' }
		]) {
			const problems = loadProblems({ ...evaporation, ...extra }, lacks);
			assert.equal(problems.length, 1, JSON.stringify(extra));
			assert.match(problems[0], /blocked in production until its validation .*docs\/data-sources\.md § penpan-apan/);
		}
		// Another A-pan label than the recorded one, even one that names the Atlas, stays refused.
		assert.match(loadProblems({ ...evaporation, LOAD_DATASET: 'Atlas-Apan-2008' }, lacks).join('\n'), /penpan-apan/);
		// Only evaporation: a land-cover file that happens to say "apan" is not this gate's business.
		assert.ok(!BLOCKED_EVAPORATION.test('reference/evaporation/dpet-1991-2020.json.gz dPET-1991-2020'));
		// A whole word only: a label that merely contains the letters (Japan, capans) is not an A-pan grid.
		assert.ok(!BLOCKED_EVAPORATION.test('reference/evaporation/dpet-japan.json.gz dPET-capans'));
	});

	it('lets the WRC Atlas’s A-pan grid through under its recorded label only, with no source, and never a PenPan key under it', () => {
		assert.deepEqual(APAN_DATASETS, ['Atlas-Apan-2007']);
		const atlas = { ...evaporation, LOAD_KEY: 'reference/evaporation/atlas-apan-2007.json.gz', LOAD_DATASET: 'Atlas-Apan-2007' };
		assert.deepEqual(loadProblems(atlas, lacks), []);
		assert.match(loadProblems({ ...atlas, LOAD_SOURCE: 'My own credit' }, lacks).join('\n'), /takes no source/);
		const penpan = loadProblems({ ...atlas, LOAD_KEY: 'reference/evaporation/penpan-1991-2020.json.gz' }, lacks);
		assert.equal(penpan.length, 1);
		assert.match(penpan[0], /penpan-apan/);
		// The label belongs to evaporation: as a land-cover label it is any label (that kind isn't gated by A-pan names).
		assert.deepEqual(loadProblems({ ...landCover, LOAD_DATASET: 'Atlas-Apan-2007' }, lacks), []);
	});

	it('refuses every S-pan key or label: no S-pan grid loads (the kind was removed, issue #738)', () => {
		for (const extra of [
			{ LOAD_DATASET: 'Span-2026' },
			{ LOAD_DATASET: 'Symons-grid' },
			{ LOAD_DATASET: 'S-pan-2007', LOAD_KEY: 'reference/evaporation/grid.json.gz' },
			{ LOAD_DATASET: 'dPET-1991-2020', LOAD_KEY: 'reference/evaporation/s-pan.json.gz' }
		]) {
			const problems = loadProblems({ ...evaporation, ...extra }, lacks);
			assert.equal(problems.length, 1, JSON.stringify(extra));
			assert.match(problems[0], /S-pan \(Symons pan\) evaporation grid does not load in production/);
		}
		// A whole word only: "spans", "Symonsville" are not S-pan grids; dPET still passes.
		assert.ok(!SPAN_EVAPORATION.test('reference/evaporation/dpet-spans.json.gz Symonsville'));
		assert.deepEqual(loadProblems(evaporation, lacks), []);
	});

	it('refuses the licence-blocked kinds, naming the Sources table, not the input', () => {
		for (const kind of ['dam-register', 'gauge-stations', 'evaporation-stations', 'crop-types', 'sanlc']) {
			const problems = loadProblems({ ...landCover, LOAD_KIND: kind }, has);
			assert.equal(problems.length, 1);
			assert.match(problems[0], /blocked by their licences/);
			assert.doesNotMatch(problems[0], new RegExp(kind));
		}
	});

	it('rivers wait for HydroSHEDS’ Exhibit B statement and the Terms’ end-user clause, and need a source', () => {
		assert.match(loadProblems(rivers, lacks).join('\n'), /Exhibit B/);
		const exhibitOnly = (s) => s === REQUIRED_TEXT.rivers;
		assert.deepEqual(
			loadProblems(rivers, exhibitOnly).map((p) => /reverse engineering/.test(p)),
			[true],
			'Exhibit B alone is not enough: the end-user clause is refused on its own'
		);
		const termsOnly = (s) => s === REQUIRED_TEXT.riversTerms;
		assert.match(loadProblems(rivers, termsOnly).join('\n'), /Exhibit B/);
		assert.match(loadProblems({ ...rivers, LOAD_SOURCE: ' ' }, has).join('\n'), /need a source/);
	});

	it('refuses malformed inputs before the approval', () => {
		for (const patch of [
			{ LOAD_KEY: 'reference/rivers/x.json' },
			{ LOAD_KEY: 'reference/land-cover/../x.json' },
			{ LOAD_KEY: 'reference/land-cover/a/b.json' },
			{ LOAD_SHA256: 'A'.repeat(64) },
			{ LOAD_DATASET: 'synthetic' },
			{ LOAD_DATASET: 'a"; rm -rf /' },
			{ LOAD_SOURCE: 'two\nlines' },
			{ LOAD_MIN_ORDER: '16' },
			{ LOAD_MIN_ORDER: '0' }
		]) {
			assert.equal(loadProblems({ ...landCover, ...patch }, has).length, 1, JSON.stringify(patch));
		}
	});
});

describe('the legal text search', () => {
	it('reads frontend/src without its tests, and finds a sentence across line breaks', () => {
		const files = frontendSources();
		assert.ok(files.some((f) => f.endsWith('routes/terms/+page.svelte')), 'positive control: the terms page is read');
		assert.ok(!files.some((f) => /\.test\./.test(f)));
		const fake = { 'a.svelte': '<p>The organisations … do not incur any\n\t\tliability for any use of the Copernicus WorldDEM-30.</p>' };
		assert.equal(legalTextHas(REQUIRED_TEXT.terrain, Object.keys(fake), (f) => fake[f]), true);
		assert.equal(legalTextHas(REQUIRED_TEXT.rivers, Object.keys(fake), (f) => fake[f]), false);
	});

	it('the Terms carry the end-user clause the rivers load waits for', () => {
		const terms = frontendSources().filter((f) => f.endsWith('routes/terms/+page.svelte'));
		assert.equal(terms.length, 1);
		assert.equal(legalTextHas(REQUIRED_TEXT.riversTerms, terms), true);
	});

	it('the sentences are the licences’ own words (as docs/maps.md § Sources quotes them)', () => {
		const maps = readFileSync(fileURLToPath(new URL('../../docs/maps.md', import.meta.url)), 'utf8');
		assert.ok(maps.includes(REQUIRED_TEXT.rivers));
		const deployment = readFileSync(fileURLToPath(new URL('../../docs/deployment.md', import.meta.url)), 'utf8');
		assert.ok(deployment.replace(/\s+/g, ' ').includes(REQUIRED_TEXT.terrain));
	});
});
