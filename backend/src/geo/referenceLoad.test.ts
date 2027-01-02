// Production reference loads (geo/referenceLoad.ts, docs/deployment.md §
// Reference datasets), without a database:
//  - only the kinds docs/maps.md § Sources marks allowed load (quaternaries
//    since the operator's decision of 2026-11-02); every other
//    kind is refused, naming its decision, and the table here can't drift
//    from the Sources table (each kind's rows, read from the doc);
//  - a malformed request is refused with fixed text, never echoing the input
//    (the refusal reaches a public Actions log);
//  - the file must exist, stay under the caps (gzip bombs included) and hash
//    to the SHA-256 the operator gave;
//  - the migrate Lambda's failure summary carries a code and a fixed reason,
//    never the error's own text.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { loadFailureSummary } from '../lambda-migrate.js';
import type pg from 'pg';
import {
	limitsFor,
	LoadError,
	loadReferenceText,
	MAX_OBJECT_BYTES,
	parseLoadRequest,
	readReferenceText,
	readTableOriginals,
	REFERENCE_KINDS,
	type LoadRequest,
	type ReadObject,
	type ReferenceDataset,
	type ReferenceKind,
	type VerifiedOriginals
} from './referenceLoad.js';
import { MAX_ORIGINALS_MANIFEST_BYTES, TABLE_ORIGINALS_FORMAT } from './referenceOrigin.js';

const MAPS_MD = fileURLToPath(new URL('../../../docs/maps.md', import.meta.url));
const GATES = new URL('../../../scripts/release/map-data-gates.mjs', import.meta.url).href;
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const ok = { kind: 'land-cover', key: 'reference/land-cover/worldcover-2021.json.gz', sha256: 'a'.repeat(64), dataset: 'WorldCover-2021-v200' };
const rivers = { kind: 'rivers', key: 'reference/rivers/hydrorivers-za.geojson.gz', sha256: 'b'.repeat(64), dataset: 'HydroRIVERS-v10', source: 'HydroRIVERS v1.0 © WWF' };

/** The error a call throws, which must be a LoadError. */
const thrown = (f: () => unknown): LoadError => {
	try {
		f();
	} catch (e) {
		expect(e).toBeInstanceOf(LoadError);
		return e as LoadError;
	}
	throw new Error('did not throw');
};
const thrownAsync = async (p: Promise<unknown>): Promise<LoadError> => {
	const e = await p.then(
		() => null,
		(err: unknown) => err
	);
	expect(e).toBeInstanceOf(LoadError);
	return e as LoadError;
};
const object =
	(bytes: Uint8Array, contentLength = bytes.byteLength): ReadObject =>
	async () => ({ contentLength, bytes: async () => bytes });

describe('a table load’s originals folder and upstream version (reference_load’s provenance, 248)', () => {
	const SECRET = 'AKIAEXAMPLESECRET';
	it('both are optional, pass through as given, and empty or absent is null', () => {
		expect(parseLoadRequest({ ...ok, originals: 'originals/land-cover/2021-v200/', upstreamVersion: 'v200 (2021)' })).toMatchObject({ originals: 'originals/land-cover/2021-v200/', upstreamVersion: 'v200 (2021)' });
		expect(parseLoadRequest({ ...ok, originals: 'originals/land-cover/' })).toMatchObject({ originals: 'originals/land-cover/', upstreamVersion: null });
		expect(parseLoadRequest({ ...ok, originals: '', upstreamVersion: null })).toMatchObject({ originals: null, upstreamVersion: null, originalsManifest: null, originalsManifestSha256: null });
		expect(parseLoadRequest({ ...ok, upstreamVersion: 'x'.repeat(100) }).upstreamVersion).toHaveLength(100);
	});

	// The same cases through the workflow's check job (map-data-gates.mjs loadProblems), so the two can't drift.
	const env = (load: Record<string, unknown>) => ({
		LOAD_KIND: 'land-cover',
		LOAD_KEY: ok.key,
		LOAD_SHA256: ok.sha256,
		LOAD_DATASET: ok.dataset,
		LOAD_SOURCE: '',
		LOAD_MIN_ORDER: '1',
		LOAD_ORIGINALS: typeof load.originals === 'string' ? load.originals : '',
		LOAD_UPSTREAM_VERSION: typeof load.upstreamVersion === 'string' ? load.upstreamVersion : '',
		LOAD_ORIGINALS_MANIFEST: typeof load.originalsManifest === 'string' ? load.originalsManifest : '',
		LOAD_ORIGINALS_MANIFEST_SHA256: typeof load.originalsManifestSha256 === 'string' ? load.originalsManifestSha256 : ''
	});
	const gates = async () => ((await import(GATES)) as { loadProblems: (env: Record<string, string>, hasText: () => boolean) => string[] }).loadProblems;

	it.each([
		['another kind’s folder', { originals: 'originals/rivers/' }],
		['no closing slash', { originals: `originals/land-cover/${SECRET}` }],
		['a file', { originals: `originals/land-cover/${SECRET}.zip` }],
		['the reference folder', { originals: `reference/land-cover/${SECRET}/` }],
		['a scheme and bucket', { originals: `s3://${SECRET}/originals/land-cover/` }],
		['a URL', { originals: `https://${SECRET}/originals/land-cover/` }],
		['a leading slash', { originals: `/originals/land-cover/${SECRET}/` }],
		['a climb out', { originals: `originals/land-cover/../${SECRET}/` }],
		['two dots inside a name', { originals: `originals/land-cover/a..${SECRET}/` }],
		['a hidden folder', { originals: `originals/land-cover/.${SECRET}/` }],
		['a space', { originals: `originals/land-cover/${SECRET} x/` }],
		['a line break', { originals: `originals/land-cover/${SECRET}/\n` }],
		['five folders down', { originals: `originals/land-cover/a/b/c/d/${SECRET}/` }],
		['over 200 characters', { originals: `originals/land-cover/${`${'a'.repeat(99)}/`.repeat(2)}` }],
		['a version over two lines', { upstreamVersion: `1\n${SECRET}` }],
		['a version with a control character', { upstreamVersion: `${SECRET}\u0000` }],
		['a version with a space in front', { upstreamVersion: ` ${SECRET}` }],
		['a version with a space behind', { upstreamVersion: `${SECRET} ` }],
		['a version outside ASCII', { upstreamVersion: `${SECRET}\u00e9` }],
		['a version of 101 characters', { upstreamVersion: 'x'.repeat(101) }]
	])('refuses %s with fixed text, here and in the workflow’s check', async (_, patch) => {
		const e = thrown(() => parseLoadRequest({ ...ok, ...patch }));
		expect(e.code).toBe('refused');
		expect(e.publicReason).toMatch('originals' in patch ? /^originals must be originals\/land-cover\/ or a folder under it/ : /^upstreamVersion must be 1 to 100 printable ASCII characters/);
		expect(e.publicReason).not.toContain(SECRET);
		const problems = (await gates())(env(patch), () => false);
		expect(problems).toHaveLength(1);
		expect(problems[0]).not.toContain(SECRET);
	});

	it.each([
		['not a string', { originals: 7 }],
		['a list', { originals: ['originals/land-cover/'] }],
		['a version that is not a string', { upstreamVersion: { v: 1 } }]
	])('refuses %s', (_, patch) => {
		expect(thrown(() => parseLoadRequest({ ...ok, ...patch })).code).toBe('refused');
	});

	it('what the Lambda takes, the workflow’s check takes too (positive control)', async () => {
		for (const patch of [{ originals: 'originals/land-cover/' }, { originals: 'originals/land-cover/a/b/c/d/' }, { upstreamVersion: 'v200 (2021), DOI 10.5281/zenodo.0000000' }]) {
			expect(() => parseLoadRequest({ ...ok, ...patch })).not.toThrow();
			expect((await gates())(env(patch), () => false)).toEqual([]);
		}
	});

	it('tiles takes neither: the provenance file carries the archive’s own', () => {
		const tiles = { kind: 'tiles', key: 'reference/tiles/terrain.provenance.json', sha256: 'a'.repeat(64), dataset: 'terrain' };
		expect(parseLoadRequest(tiles)).toMatchObject({ originals: null, upstreamVersion: null, originalsManifest: null, originalsManifestSha256: null });
		for (const patch of [{ originals: 'originals/tiles/' }, { upstreamVersion: '0.0.13' }]) {
			expect(thrown(() => parseLoadRequest({ ...tiles, ...patch })).publicReason).toBe('tiles takes no originals or upstreamVersion: the provenance file carries the archive’s own');
		}
	});
});

describe('which kinds load', () => {
	it('the allowed kinds parse (positive control for the refusals)', () => {
		expect(parseLoadRequest(ok)).toEqual({ ...ok, source: null, minOrder: 1, station: null, originals: null, upstreamVersion: null, originalsManifest: null, originalsManifestSha256: null });
		expect(parseLoadRequest({ ...rivers, minOrder: 3 })).toEqual({ ...rivers, minOrder: 3, station: null, originals: null, upstreamVersion: null, originalsManifest: null, originalsManifestSha256: null });
		const evaporation = { kind: 'evaporation', key: 'reference/evaporation/dpet-1991-2020.json.gz', sha256: 'c'.repeat(64), dataset: 'dPET-1991-2020' };
		expect(parseLoadRequest(evaporation)).toEqual({ ...evaporation, source: null, minOrder: 1, station: null, originals: null, upstreamVersion: null, originalsManifest: null, originalsManifestSha256: null });
		const gazetteer = { kind: 'gazetteer', key: 'reference/gazetteer/za-2026-10.txt.gz', sha256: 'd'.repeat(64), dataset: 'GeoNames-ZA-2026-10' };
		expect(parseLoadRequest(gazetteer)).toEqual({ ...gazetteer, source: null, minOrder: 1, station: null, originals: null, upstreamVersion: null, originalsManifest: null, originalsManifestSha256: null });
		const mapGrid = { kind: 'map-grid', key: 'reference/map-grid/waas-swcape.json.gz', sha256: 'e'.repeat(64), dataset: 'WAAS-SWCape-2007' };
		expect(parseLoadRequest(mapGrid)).toEqual({ ...mapGrid, source: null, minOrder: 1, station: null, originals: null, upstreamVersion: null, originalsManifest: null, originalsManifestSha256: null });
	});

	describe('MAP grids load dataset by dataset', () => {
		const mapGrid = { kind: 'map-grid', key: 'reference/map-grid/grid.json.gz', sha256: 'e'.repeat(64), dataset: 'WAAS-SWCape-2007' };

		it('the Southwestern Cape surface is allowed, stored with its recorded credit line', () => {
			expect(parseLoadRequest(mapGrid).dataset).toBe('WAAS-SWCape-2007');
			const spec = REFERENCE_KINDS['map-grid'];
			expect(spec.datasets['WAAS-SWCape-2007']).toMatchObject({
				status: 'allowed',
				attribution: 'Mean annual rainfall surface for the Southwestern Cape. Prepared for the WAAS project by Beuster Clarke & Associates. March 2007, Version 1.1.'
			});
		});

		it('the Lynch (2004) grid is allowed by the operator’s decision of 2026-11-08, stored with the Atlas’s citation', () => {
			expect(parseLoadRequest({ ...mapGrid, dataset: 'Lynch-2004' }).dataset).toBe('Lynch-2004');
			expect(REFERENCE_KINDS['map-grid'].datasets['Lynch-2004']).toMatchObject({
				status: 'allowed',
				version: 'Atlas of Agrohydrology 2008 (Lynch 2004 surface)',
				attribution:
					'Schulze, R.E. and Lynch, S.D. 2007. Annual Precipitation. In: Schulze, R.E. (Ed). South African Atlas of Climatology and Agrohydrology. WRC Report 1489/1/06, Section 6.2'
			});
		});

		it('an unknown dataset is refused with the allowed list, not the input', () => {
			for (const dataset of ['Other-surface', 'toString', 'constructor', 'hasOwnProperty']) {
				const e = thrown(() => parseLoadRequest({ ...mapGrid, dataset }));
				expect(e.code, dataset).toBe('refused');
				expect(e.publicReason, dataset).toBe('map-grid loads only the datasets whose licence is recorded: WAAS-SWCape-2007, Lynch-2004 (docs/maps.md § Sources)');
			}
		});

		it('takes no source: the credit is the recorded one', () => {
			expect(thrown(() => parseLoadRequest({ ...mapGrid, source: 'My own credit' })).publicReason).toMatch(/takes no source/);
		});

		it('takes only the JSON form `--out` writes, never the ASCII grid itself', () => {
			for (const key of ['reference/map-grid/grid.asc', 'reference/map-grid/grid.asc.gz', 'reference/map-grid/grid.tif']) {
				expect(thrown(() => parseLoadRequest({ ...mapGrid, key })).publicReason, key).toMatch(/--out <file>/);
			}
		});

		it('the release gate lists the same allowed datasets (map-data-gates.mjs DATASETS)', async () => {
			const { DATASETS } = (await import(GATES)) as { DATASETS: Record<string, string[]> };
			const fromTable = Object.fromEntries(
				Object.entries(REFERENCE_KINDS).flatMap(([kind, spec]: [string, ReferenceKind]) =>
					spec.status === 'allowed' && spec.datasets
						? [
								[
									kind,
									Object.entries(spec.datasets)
										.filter(([, d]) => d.status === 'allowed')
										.map(([label]) => label)
								]
							]
						: []
				)
			);
			expect(DATASETS).toEqual(fromTable);
		});
	});

	describe('an A-pan evaporation grid loads only under a label whose licence is recorded', () => {
		const atlas = { kind: 'evaporation', key: 'reference/evaporation/atlas-apan-2007.json.gz', sha256: 'c'.repeat(64), dataset: 'Atlas-Apan-2007' };

		it('the WRC Atlas’s A-pan equivalent is allowed, its lines recorded and saying modelled', () => {
			expect(parseLoadRequest(atlas)).toEqual({ ...atlas, source: null, minOrder: 1, station: null, originals: null, upstreamVersion: null, originalsManifest: null, originalsManifestSha256: null });
			const spec: ReferenceKind = REFERENCE_KINDS.evaporation;
			const named = spec.status === 'allowed' ? spec.kindDatasets?.apan?.['Atlas-Apan-2007'] : undefined;
			expect(named).toMatchObject({ status: 'allowed', source: expect.stringMatching(/^Modelled A-pan equivalent \(WRC Atlas, Schulze and Maharaj\)/) });
			expect(named?.status === 'allowed' && named.attribution).toMatch(/^Schulze, R\.E\. and Maharaj, M\. 2007\. A-Pan Equivalent Reference Potential Evaporation\. .*WRC Report 1489\/1\/06$/);
			// Only the one label: no PenPan label is listed.
			expect(spec.status === 'allowed' && Object.keys(spec.kindDatasets?.apan ?? {})).toEqual(['Atlas-Apan-2007']);
		});

		it('takes no source under that label; any other label still takes one (a dPET override)', () => {
			expect(thrown(() => parseLoadRequest({ ...atlas, source: 'My own credit' })).publicReason).toMatch(/takes no source/);
			expect(parseLoadRequest({ ...atlas, dataset: 'dPET-1991-2020', source: 'dPET, my note' }).source).toBe('dPET, my note');
			// Object prototype names are labels like any other, never a listed A-pan grid.
			expect(parseLoadRequest({ ...atlas, dataset: 'toString', source: 'x' }).source).toBe('x');
		});

		it('the release gate lists the same A-pan labels (map-data-gates.mjs APAN_DATASETS)', async () => {
			const { APAN_DATASETS } = (await import(GATES)) as { APAN_DATASETS: string[] };
			const spec: ReferenceKind = REFERENCE_KINDS.evaporation;
			const fromTable = (k: 'apan') =>
				spec.status === 'allowed'
					? Object.entries(spec.kindDatasets?.[k] ?? {})
							.filter(([, d]) => d.status === 'allowed')
							.map(([label]) => label)
					: [];
			expect(APAN_DATASETS).toEqual(fromTable('apan'));
		});

		it('lists no S-pan grid kind (removed 2026-11-09: the WRC Atlas has no S-pan grids, issue #738)', () => {
			const spec: ReferenceKind = REFERENCE_KINDS.evaporation;
			expect(spec.status === 'allowed' && Object.keys(spec.kindDatasets ?? {})).toEqual(['apan']);
		});
	});

	describe('DWS verified daily flow (issue #618 step 6b)', () => {
		const dws = { kind: 'dws', key: 'reference/dws/reply-01.txt.gz', sha256: 'f'.repeat(64), dataset: 'dws-reply-01', source: 'SYNTHETIC-REPLY-0001' };

		it('takes a saved HyData.aspx page or DWS’s text reply, gzipped or not, with the record’s reference as its source', () => {
			expect(parseLoadRequest(dws)).toEqual({ ...dws, minOrder: 1, station: null, originals: null, upstreamVersion: null, originalsManifest: null, originalsManifestSha256: null });
			for (const key of ['reference/dws/page.html', 'reference/dws/page.htm.gz', 'reference/dws/HyData.aspx', 'reference/dws/reply.txt']) {
				expect(parseLoadRequest({ ...dws, key }).key).toBe(key);
			}
			expect(parseLoadRequest({ ...dws, station: 'X0H001' }).station).toBe('X0H001');
			expect(parseLoadRequest({ ...dws, station: '' }).station).toBeNull();
		});

		it('refuses another file type, a missing or long reference, and a station that is not a river gauge code', () => {
			for (const key of ['reference/dws/reply.json', 'reference/dws/reply.csv', 'reference/dws/reply.zip']) {
				expect(thrown(() => parseLoadRequest({ ...dws, key })).publicReason).toMatch(/DWS daily flow table/);
			}
			for (const source of [undefined, null, '', ' ', 'x'.repeat(201)]) {
				expect(thrown(() => parseLoadRequest({ ...dws, source })).publicReason).toMatch(/^dws needs a source of 1 to 200 characters/);
			}
			expect(parseLoadRequest({ ...dws, source: 'x'.repeat(200) }).source).toHaveLength(200);
			for (const station of ['X0R001', 'x0h001', 'X0H0011', 7, ['X0H001']]) {
				const e = thrown(() => parseLoadRequest({ ...dws, station }));
				expect(e.publicReason).toMatch(/river gauge code/);
				expect(e.publicReason).not.toContain(String(station));
			}
		});

		it('a station is refused on any other kind', () => {
			expect(thrown(() => parseLoadRequest({ ...ok, station: 'X0H001' })).publicReason).toBe('station is for the dws kind only');
		});

		it('is read under its own caps, far under the Lambda’s', () => {
			expect(limitsFor('dws').object).toBeLessThan(MAX_OBJECT_BYTES);
			expect(limitsFor('dws').object).toBeGreaterThanOrEqual(4 * 1024 * 1024);
		});
	});

	it('the gazetteer takes a GeoNames dump (.txt) only, under its own caps', () => {
		for (const key of ['reference/gazetteer/ZA.zip', 'reference/gazetteer/places.json']) {
			const e = thrown(() => parseLoadRequest({ kind: 'gazetteer', key, sha256: 'd'.repeat(64), dataset: 'GeoNames' }));
			expect(e.publicReason).toMatch(/GeoNames country dump/);
		}
		expect(limitsFor('gazetteer').object).toBeLessThan(MAX_OBJECT_BYTES);
	});

	it('evaporation takes the JSON grid of monthly means only, never the NetCDF years', () => {
		for (const key of ['reference/evaporation/2015_daily_pet.nc', 'reference/evaporation/grid.tif']) {
			const e = thrown(() => parseLoadRequest({ kind: 'evaporation', key, sha256: 'c'.repeat(64), dataset: 'dPET' }));
			expect(e.publicReason).toMatch(/grid of monthly means/);
		}
	});

	it('the release gate offers exactly the allowed kinds (map-data-gates.mjs LOADABLE)', async () => {
		const { LOADABLE } = (await import(GATES)) as { LOADABLE: string[] };
		const allowed = Object.entries(REFERENCE_KINDS)
			.filter(([, spec]) => spec.status === 'allowed')
			.map(([kind]) => kind);
		expect([...LOADABLE].sort()).toEqual(allowed.sort());
	});

	it('quaternaries load from the GeoJSON `import:quaternaries --out` writes (the operator’s decision, 2026-11-02), never the shapefile or the values CSV', () => {
		const req = parseLoadRequest({ kind: 'quaternaries', key: 'reference/quaternaries/wr2012.geojson.gz', sha256: 'd'.repeat(64), dataset: 'WR2012' });
		expect(req).toMatchObject({ kind: 'quaternaries', dataset: 'WR2012', source: null });
		expect(parseLoadRequest({ kind: 'quaternaries', key: 'reference/quaternaries/wr2012.json', sha256: 'd'.repeat(64), dataset: 'WR2012', source: 'WR2012 (WRC 2015), Vol. 1' }).source).toBe('WR2012 (WRC 2015), Vol. 1');
		for (const key of ['reference/quaternaries/quaternaries.shp', 'reference/quaternaries/wr2012.csv']) {
			const e = thrown(() => parseLoadRequest({ kind: 'quaternaries', key, sha256: 'd'.repeat(64), dataset: 'WR2012' }));
			expect(e.publicReason).toMatch(/import:quaternaries/);
		}
	});

	it.each(['dam-register', 'gauge-stations', 'evaporation-stations', 'crop-types'])('%s is refused in production, naming the decision that would unblock it', (kind) => {
		const e = thrown(() => parseLoadRequest({ ...ok, kind, key: `reference/${kind}/x.json` }));
		expect(e.code).toBe('refused');
		expect(e.publicReason).toMatch(/blocked in production/);
		expect(e.publicReason).toMatch(/Decision:/);
		expect(e.publicReason).toMatch(/maps\.md § Sources/);
	});

	it('an unknown kind is refused with the list, not the input', () => {
		const e = thrown(() => parseLoadRequest({ ...ok, kind: 'sanlc<script>' }));
		expect(e.publicReason).toMatch(/^kind must be one of land-cover, evaporation, rivers, gazetteer, quaternaries/);
		expect(e.publicReason).not.toContain('sanlc');
		expect(thrown(() => parseLoadRequest({ ...ok, kind: '__proto__' })).code).toBe('refused');
		expect(thrown(() => parseLoadRequest({ ...ok, kind: 'toString' })).code).toBe('refused');
	});

	it('agrees with the docs/maps.md § Sources table: allowed kinds have only allowed rows, blocked kinds only blocked ones', () => {
		const doc = readFileSync(MAPS_MD, 'utf8');
		// The Sources table alone: the section's subsections (### Checksums) have tables of their own.
		const from = doc.indexOf('\n## Sources');
		const next = doc.indexOf('\n#', from + 1);
		const table = doc.slice(from, next === -1 ? undefined : next);
		const rows = table.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Dataset') && !l.startsWith('| ---'));
		expect(rows.length).toBeGreaterThan(5);
		const status = (row: string) => row.split(' | ').at(-1)!.replace(/[|*]/g, '').trim().toLowerCase();
		const rowOf = (what: string, name: string) => {
			const matched = rows.filter((r) => r.slice(2).startsWith(name));
			expect(matched, `${what}: no Sources row starts with "${name}"`).toHaveLength(1);
			return matched[0]!;
		};
		for (const [kind, spec] of Object.entries(REFERENCE_KINDS) as [string, ReferenceKind][]) {
			for (const name of spec.sourcesRows) {
				expect(status(rowOf(kind, name)), `${kind}: ${name}`).toMatch(spec.status === 'allowed' ? /^allowed/ : /^blocked/);
			}
			// A kind allowed dataset by dataset: each listed dataset's own row says the same as it does.
			if (spec.status === 'allowed' && (spec.datasets || spec.kindDatasets)) {
				const all: Record<string, ReferenceDataset> = { ...spec.datasets, ...spec.kindDatasets?.apan };
				for (const [label, d] of Object.entries(all)) {
					expect(status(rowOf(`${kind} ${label}`, d.sourcesRow)), `${kind} ${label}`).toMatch(d.status === 'allowed' ? /^allowed/ : /^blocked/);
				}
			}
		}
	});
});

describe('a malformed request is refused with fixed text', () => {
	const SECRET = 'AKIAEXAMPLESECRET';
	it.each([
		['not an object', null, /not an object/],
		['an array', [ok], /not an object/],
		['a key outside its kind', { ...ok, key: `reference/rivers/${SECRET}.json` }, /reference\/land-cover\/<file>/],
		['a key outside reference/', { ...ok, key: `tiles/${SECRET}.json` }, /reference\/land-cover\/<file>/],
		['a traversal', { ...ok, key: `reference/land-cover/..${SECRET}.json` }, /reference\/land-cover\/<file>/],
		['a sub-directory', { ...ok, key: `reference/land-cover/a/${SECRET}.json` }, /reference\/land-cover\/<file>/],
		['a land-cover file that is not JSON', { ...ok, key: `reference/land-cover/${SECRET}.tif` }, /pre-summarised grid/],
		['an upper-case or short SHA-256', { ...ok, sha256: 'A'.repeat(64) }, /SHA-256/],
		['a dataset label with odd characters', { ...ok, dataset: `x;${SECRET}'` }, /dataset must be/],
		['a long dataset label', { ...ok, dataset: 'x'.repeat(51) }, /dataset must be/],
		['the fixtures’ label', { ...ok, dataset: 'synthetic' }, /fixtures/],
		['a source over two lines', { ...ok, source: `a\n${SECRET}` }, /one line/],
		['rivers without a source', { ...rivers, source: '' }, /need a source/],
		['a Strahler order of 0', { ...rivers, minOrder: 0 }, /minOrder/],
		['a fractional order', { ...rivers, minOrder: 1.5 }, /minOrder/]
	])('%s', (_, req, why) => {
		const e = thrown(() => parseLoadRequest(req));
		expect(e.code).toBe('refused');
		expect(e.publicReason).toMatch(why);
		expect(e.publicReason).not.toContain(SECRET);
	});
});

describe('reading the file', () => {
	const text = '{"cellDeg":0.005,"cells":[[21.3025,-33.6575,0.5]]}';

	it('reads a plain and a gzipped file whose SHA-256 matches', async () => {
		const plain = Buffer.from(text);
		expect(await readReferenceText(parseLoadRequest({ ...ok, key: 'reference/land-cover/g.json', sha256: sha(plain) }), object(plain))).toBe(text);
		const gz = gzipSync(text);
		expect(await readReferenceText(parseLoadRequest({ ...ok, sha256: sha(gz) }), object(gz))).toBe(text);
	});

	it('refuses other bytes than the operator hashed', async () => {
		const e = await thrownAsync(readReferenceText(parseLoadRequest(ok), object(gzipSync(text))));
		expect(e.code).toBe('checksum_mismatch');
	});

	it('refuses a missing object', async () => {
		expect((await thrownAsync(readReferenceText(parseLoadRequest(ok), async () => null))).code).toBe('not_found');
	});

	it('refuses an object over the cap before downloading it', async () => {
		let downloaded = false;
		const read: ReadObject = async () => ({
			contentLength: 2048,
			bytes: async () => {
				downloaded = true;
				return new Uint8Array(2048);
			}
		});
		const e = await thrownAsync(readReferenceText(parseLoadRequest(ok), read, { object: 1024, text: 1024 }));
		expect(e.code).toBe('too_large');
		expect(downloaded).toBe(false);
	});

	it('refuses a gzip that unpacks past the text cap (a gzip bomb) without unpacking it whole', async () => {
		const bomb = gzipSync(Buffer.alloc(1024 * 1024));
		const e = await thrownAsync(readReferenceText(parseLoadRequest({ ...ok, sha256: sha(bomb) }), object(bomb), { object: 1024 * 1024, text: 64 * 1024 }));
		expect(e.code).toBe('too_large');
		expect(e.publicReason).toMatch(/unzipped/);
	});

	it('evaporation is read under its own, smaller caps', async () => {
		const lim = limitsFor('evaporation');
		expect(lim.object).toBeLessThan(MAX_OBJECT_BYTES);
		expect(limitsFor('land-cover').object).toBe(MAX_OBJECT_BYTES);
		const req = parseLoadRequest({ kind: 'evaporation', key: 'reference/evaporation/g.json.gz', sha256: 'c'.repeat(64), dataset: 'dPET' });
		const e = await thrownAsync(readReferenceText(req, async () => ({ contentLength: lim.object + 1, bytes: async () => new Uint8Array(0) })));
		expect(e.code).toBe('too_large');
		expect(e.publicReason).toBe('the file is over 32 MiB');
		// The WRC Atlas's grids load for the whole country: every 1′ cell of the South Africa box is 74 MB of JSON
		// (measured 2026-11-08), so the unzipped cap holds it with room, and the gzipped file (24 MB) fits the object cap.
		expect(lim.text).toBe(128 * 1024 * 1024);
		expect(lim.text).toBeGreaterThan(74_053_030);
		expect(lim.object).toBeGreaterThan(23_994_713);
		// Its unzipped cap too (a gzip bomb), here lowered so the test stays small.
		const bomb = gzipSync(Buffer.alloc(1024 * 1024));
		const bombReq = { ...req, sha256: sha(bomb) };
		const b = await thrownAsync(readReferenceText(bombReq, object(bomb), { object: lim.object, text: 64 * 1024 }));
		expect(b.code).toBe('too_large');
		expect(b.publicReason).toMatch(/unzipped/);
	});

	it('refuses a .gz that is not gzip', async () => {
		const plain = Buffer.from(text);
		const e = await thrownAsync(readReferenceText(parseLoadRequest({ ...ok, sha256: sha(plain) }), object(plain)));
		expect(e.code).toBe('unreadable');
	});
});

describe('the failure summary (printed to the public Actions log)', () => {
	const context = { logGroupName: '/aws/lambda/wm-migrate', logStreamName: 's', awsRequestId: 'r' };

	it('a LoadError: its code and fixed reason only, never its message', () => {
		const summary = loadFailureSummary(new LoadError('reach "Farmer Jones dam inflow" has no geometry', 'empty', 'the file has no reach the load can take'), context);
		expect(summary).toEqual({ code: 'empty', reason: 'the file has no reach the load can take', logGroup: '/aws/lambda/wm-migrate', logStream: 's', requestId: 'r' });
		expect(JSON.stringify(summary)).not.toContain('Jones');
	});

	it('anything else: load_failed with no reason', () => {
		const summary = loadFailureSummary(new Error('password authentication failed for user "water"'));
		expect(summary).toEqual({ code: 'load_failed', reason: null, logGroup: null, logStream: null, requestId: null });
	});
});

describe('a table load’s originals manifest (reference_load.originals as files; issue #1047’s option (b))', () => {
	const SECRET = 'AKIAEXAMPLESECRET';
	const KEY = 'reference/rivers/v1.0.originals.json';
	const files = [
		{ key: 'originals/rivers/v1.0/network.zip', sha256: 'c'.repeat(64), bytes: 1234 },
		{ key: 'originals/rivers/v1.0/readme.txt', sha256: 'd'.repeat(64), bytes: 0 }
	];
	const manifestBytes = (doc: unknown = { format: TABLE_ORIGINALS_FORMAT, kind: 'rivers', originals: files }) => Buffer.from(JSON.stringify(doc));
	const good = manifestBytes();
	const named = (bytes: Uint8Array, extra: Record<string, unknown> = {}) => parseLoadRequest({ ...rivers, originalsManifest: KEY, originalsManifestSha256: sha(bytes), ...extra });
	/** A bucket of the keys given; every read is counted. */
	const bucket = (objects: Record<string, Uint8Array>) => {
		const reads: string[] = [];
		const read: ReadObject = async (key) => {
			reads.push(key);
			const bytes = objects[key];
			return bytes ? { contentLength: bytes.byteLength, bytes: async () => bytes } : null;
		};
		return { read, reads };
	};
	const gates = async () => ((await import(GATES)) as { loadProblems: (env: Record<string, string>, hasText: () => boolean) => string[] }).loadProblems;
	const env = (load: Record<string, unknown>) => ({
		LOAD_KIND: 'rivers',
		LOAD_KEY: rivers.key,
		LOAD_SHA256: rivers.sha256,
		LOAD_DATASET: rivers.dataset,
		LOAD_SOURCE: rivers.source,
		LOAD_MIN_ORDER: '1',
		LOAD_ORIGINALS_MANIFEST: typeof load.originalsManifest === 'string' ? load.originalsManifest : '',
		LOAD_ORIGINALS_MANIFEST_SHA256: typeof load.originalsManifestSha256 === 'string' ? load.originalsManifestSha256 : ''
	});

	it('the request takes the manifest’s key and SHA-256 together; the check job takes the same', async () => {
		const loadProblems = await gates();
		const both = { originalsManifest: KEY, originalsManifestSha256: 'e'.repeat(64) };
		expect(parseLoadRequest({ ...rivers, ...both })).toMatchObject(both);
		expect(loadProblems(env(both), () => true)).toEqual([]);
		expect(parseLoadRequest({ ...rivers, originalsManifest: '', originalsManifestSha256: null })).toMatchObject({ originalsManifest: null, originalsManifestSha256: null });
	});

	it.each<[string, Record<string, unknown>, RegExp]>([
		['the key alone', { originalsManifest: KEY }, /given together or not at all/],
		['the hash alone', { originalsManifestSha256: 'e'.repeat(64) }, /given together or not at all/],
		['another kind’s folder', { originalsManifest: `reference/land-cover/${SECRET}.json` }, /must be reference\/rivers\/<file>/],
		['the originals folder', { originalsManifest: `originals/rivers/${SECRET}.json` }, /must be reference\/rivers\/<file>/],
		['a folder down', { originalsManifest: `reference/rivers/${SECRET}/m.json` }, /must be reference\/rivers\/<file>/],
		['a climb out', { originalsManifest: `reference/rivers/../${SECRET}.json` }, /must be reference\/rivers\/<file>/],
		['two dots inside a name', { originalsManifest: `reference/rivers/a..${SECRET}.json` }, /must be reference\/rivers\/<file>/],
		['a scheme and bucket', { originalsManifest: `s3://${SECRET}/reference/rivers/m.json` }, /must be reference\/rivers\/<file>/],
		['a list', { originalsManifest: [KEY] }, /must be reference\/rivers\/<file>/],
		['the file being loaded', { originalsManifest: rivers.key }, /another file than the one being loaded/],
		['an uppercase hash', { originalsManifestSha256: 'E'.repeat(64) }, /must be the manifest’s SHA-256/],
		['a short hash', { originalsManifestSha256: SECRET }, /must be the manifest’s SHA-256/]
	])('refuses %s with fixed text, in the request and in the check job', async (name, patch, why) => {
		const load: Record<string, unknown> = /alone$/.test(name) ? patch : { originalsManifest: KEY, originalsManifestSha256: 'e'.repeat(64), ...patch };
		const e = thrown(() => parseLoadRequest({ ...rivers, ...load }));
		expect(e.code).toBe('refused');
		expect(e.publicReason).toMatch(why);
		expect(e.message).not.toContain(SECRET);
		const problems = (await gates())(env(load), () => true);
		expect(problems).toHaveLength(1);
		expect(problems[0]).not.toContain(SECRET);
	});

	it('tiles takes no manifest', () => {
		const tiles = { kind: 'tiles', key: 'reference/tiles/terrain.provenance.json', sha256: 'a'.repeat(64), dataset: 'terrain' };
		for (const patch of [{ originalsManifest: 'reference/tiles/terrain.originals.json', originalsManifestSha256: 'e'.repeat(64) }, { originalsManifest: 'reference/tiles/x.json' }, { originalsManifestSha256: 'e'.repeat(64) }]) {
			expect(thrown(() => parseLoadRequest({ ...tiles, ...patch })).publicReason).toBe('tiles takes no originals manifest: the provenance file lists the archive’s own originals');
		}
	});

	it('reads the approved manifest from reference/<kind>/ and nothing else; no manifest named reads nothing', async () => {
		const { read, reads } = bucket({ [KEY]: good });
		expect((await readTableOriginals(named(good), read))?.files).toEqual(files);
		expect((await readTableOriginals(named(good, { originals: 'originals/rivers/v1.0/' }), read))?.files).toEqual(files);
		expect(reads).toEqual([KEY, KEY]);
		const none = bucket({});
		expect(await readTableOriginals(parseLoadRequest({ ...rivers, originals: 'originals/rivers/v1.0/' }), none.read)).toBeNull();
		expect(none.reads).toEqual([]);
	});

	it('refuses other bytes than the approver’s hash names, before parsing them', async () => {
		const other = manifestBytes({ format: TABLE_ORIGINALS_FORMAT, kind: 'rivers', originals: [{ ...files[0]!, sha256: 'f'.repeat(64) }] });
		const e = await thrownAsync(readTableOriginals(named(good), bucket({ [KEY]: other }).read));
		expect(e.code).toBe('checksum_mismatch');
		expect(e.publicReason).toBe('the originals manifest’s SHA-256 is not the one given');
	});

	it('refuses a missing manifest, and one over 64 KiB before downloading it', async () => {
		const missing = await thrownAsync(readTableOriginals(named(good), bucket({}).read));
		expect(missing.code).toBe('not_found');
		expect(missing.publicReason).toBe('no originals manifest at that key in the reference bucket');
		let downloaded = false;
		const big: ReadObject = async () => ({
			contentLength: MAX_ORIGINALS_MANIFEST_BYTES + 1,
			bytes: async () => {
				downloaded = true;
				return new Uint8Array(0);
			}
		});
		const e = await thrownAsync(readTableOriginals(named(good), big));
		expect(e.code).toBe('too_large');
		expect(e.publicReason).toBe('the originals manifest is over 64 KiB');
		expect(downloaded).toBe(false);
		// A length the bucket understated: the bytes are counted too.
		const padded = Buffer.concat([good, Buffer.alloc(MAX_ORIGINALS_MANIFEST_BYTES, 0x20)]);
		const lied: ReadObject = async () => ({ contentLength: 10, bytes: async () => padded });
		expect((await thrownAsync(readTableOriginals(named(padded), lied))).code).toBe('too_large');
		// Exactly at the cap is read (the positive control for the cap).
		const atCap = Buffer.concat([good, Buffer.alloc(MAX_ORIGINALS_MANIFEST_BYTES - good.byteLength, 0x20)]);
		expect((await readTableOriginals(named(atCap), bucket({ [KEY]: atCap }).read))?.files).toEqual(files);
	});

	it.each<[string, Buffer, RegExp]>([
		['text that is not JSON', Buffer.from(`{${SECRET}`), /^the originals manifest is not JSON$/],
		['another kind’s manifest', manifestBytes({ format: TABLE_ORIGINALS_FORMAT, kind: 'land-cover', originals: [{ ...files[0]!, key: `originals/land-cover/${SECRET}` }] }), /kind is not the kind being loaded/],
		['a file in another kind’s folder', manifestBytes({ format: TABLE_ORIGINALS_FORMAT, kind: 'rivers', originals: [{ ...files[0]!, key: `originals/land-cover/${SECRET}` }] }), /originals\/rivers\/<file>/],
		['a climb out', manifestBytes({ format: TABLE_ORIGINALS_FORMAT, kind: 'rivers', originals: [{ ...files[0]!, key: `originals/rivers/../${SECRET}` }] }), /originals\/rivers\/<file>/],
		['51 files', manifestBytes({ format: TABLE_ORIGINALS_FORMAT, kind: 'rivers', originals: Array.from({ length: 51 }, (_, i) => ({ ...files[0]!, key: `originals/rivers/${SECRET}${i}` })) }), /1 to 50 files/]
	])('refuses %s, with a reason that never quotes the file', async (_name, bytes, why) => {
		const e = await thrownAsync(readTableOriginals(named(bytes), bucket({ [KEY]: bytes }).read));
		expect(e.code).toBe('unreadable');
		expect(e.publicReason).toMatch(why);
		expect(e.publicReason).not.toContain(SECRET);
		// What the workflow prints of a failure passes its own filter for a reason.
		expect(loadFailureSummary(e).reason).toMatch(/^[A-Za-z0-9 ,.:;()/<>§’–'"_-]+$/);
	});

	it('with an originals folder too, every file must sit under it', async () => {
		const e = await thrownAsync(readTableOriginals(named(good, { originals: 'originals/rivers/v2.0/' }), bucket({ [KEY]: good }).read));
		expect(e.code).toBe('refused');
		expect(e.publicReason).toBe('the originals manifest lists a file outside the originals folder given');
		// A folder name that is only a prefix of the files' folder is another folder.
		const sibling = manifestBytes({ format: TABLE_ORIGINALS_FORMAT, kind: 'rivers', originals: [{ ...files[0]!, key: 'originals/rivers/v1.0-old/network.zip' }] });
		expect((await thrownAsync(readTableOriginals(named(sibling, { originals: 'originals/rivers/v1.0/' }), bucket({ [KEY]: sibling }).read))).code).toBe('refused');
	});

	it('the dataset’s own read no longer reads the manifest: the caller reads it first (lambda-migrate.test.ts holds the order)', async () => {
		const data = gzipSync('{}');
		const { read, reads } = bucket({ [rivers.key]: data });
		expect(await readReferenceText(named(good, { sha256: sha(data) }), read)).toBe('{}');
		expect(reads).toEqual([rivers.key]);
	});

	/** A client that keeps what it was asked and answers every statement with no rows. */
	const fake = () => {
		const calls: { sql: string; params?: unknown[] }[] = [];
		const client = { query: async (sql: string, params?: unknown[]) => (calls.push({ sql, params }), { rows: [], rowCount: 0 }) } as unknown as pg.ClientBase;
		return { client, calls };
	};

	it('a request that names a manifest nobody read and checked loads nothing, with no query made', async () => {
		const { read } = bucket({ [KEY]: good });
		const checked = await readTableOriginals(named(good), read);
		const other = manifestBytes({ format: TABLE_ORIGINALS_FORMAT, kind: 'rivers', originals: [{ ...files[0]!, sha256: 'f'.repeat(64) }] });
		const OTHER_KEY = 'reference/rivers/v2.0.originals.json';
		const otherKey = parseLoadRequest({ ...rivers, originalsManifest: OTHER_KEY, originalsManifestSha256: sha(good) });
		const attempts: [string, LoadRequest, unknown][] = [
			['nothing handed over', named(good), undefined],
			['null handed over', named(good), null],
			// The same fields, not made by readTableOriginals.
			['a look-alike object', named(good), { manifestKey: KEY, manifestSha256: sha(good), files }],
			['the bare file list', named(good), files],
			['another manifest’s check (other bytes, same key)', named(other), checked],
			['another manifest’s check (same bytes, other key)', otherKey, checked],
			['files for a load that names no manifest', parseLoadRequest(rivers), checked]
		];
		for (const [name, req, originals] of attempts) {
			const { client, calls } = fake();
			const e = await thrownAsync(loadReferenceText(client, req, '{}', undefined, originals as VerifiedOriginals | null));
			expect(e.code, name).toBe('load_failed');
			expect(e.publicReason, name).toBe('the originals manifest was not checked; nothing was loaded');
			expect(calls, name).toEqual([]);
		}
	});

	it('the manifest readTableOriginals checked for this request is taken (the positive control): the load goes on to the database', async () => {
		const { client, calls } = fake();
		const checked = await readTableOriginals(named(good), bucket({ [KEY]: good }).read);
		expect(checked).toMatchObject({ manifestKey: KEY, manifestSha256: sha(good), files });
		// An empty file is refused further on, by the rivers parser: past the manifest check, with the database asked.
		const e = await thrownAsync(loadReferenceText(client, named(good), '{}', undefined, checked));
		expect(e.publicReason).not.toBe('the originals manifest was not checked; nothing was loaded');
		expect(calls.length).toBeGreaterThan(0);
	});
});
