// The provenance file's checks (referenceOrigin.ts parseTileProvenance: what a
// production `tiles` load records, its problems fixed text that never echoes the
// file) and the dataset line the Map shows with a recorded version (withProvenance);
// a table load's originals manifest (parseTableOriginals), held to the file
// bin/upload-originals.sh writes.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import {
	MAX_ORIGINAL_FILES,
	parseTableOriginals,
	parseTileProvenance,
	recordReferenceOrigin,
	TABLE_ORIGINALS_FORMAT,
	tableOriginalsProblem,
	TILE_ARCHIVES,
	TILE_PROVENANCE_FORMAT,
	upstreamVersionProblem,
	withProvenance
} from './referenceOrigin.js';

const good = {
	format: TILE_PROVENANCE_FORMAT,
	archive: 'water',
	sha256: 'a'.repeat(64),
	bytes: 40_000_000,
	upstream: { url: 'https://example.com/occurrence.tif', version: '1.5', etag: '"x-2"', lastModified: '2026-10-20T08:00:00Z' },
	originals: [{ key: 'originals/water/1.5-occurrence_20E_30S_v1_5_2024.tif', sha256: 'b'.repeat(64), bytes: 17_000_000 }]
};

describe('parseTileProvenance', () => {
	it('takes the file tiles-upload.ts writes, unknowns as null', () => {
		const { format: _, ...p } = good;
		expect(parseTileProvenance(good)).toEqual(p);
		expect(parseTileProvenance({ ...good, upstream: { url: null }, originals: [] })).toMatchObject({ upstream: { url: null, version: null, etag: null, lastModified: null }, originals: [] });
	});

	const SECRET = 'AKIAEXAMPLESECRET';
	it.each([
		['another format', { ...good, format: 'x' }, /format/],
		['an unknown archive', { ...good, archive: SECRET }, /archive is not one of basemap, fonts, terrain, water/],
		['a short hash', { ...good, sha256: 'abc' }, /sha256/],
		['no size', { ...good, bytes: 0 }, /bytes/],
		['a plain-HTTP upstream', { ...good, upstream: { ...good.upstream, url: `http://${SECRET}` } }, /https/],
		['a version over two lines', { ...good, upstream: { ...good.upstream, version: `1\n${SECRET}` } }, /version/],
		['a local time', { ...good, upstream: { ...good.upstream, lastModified: '2026-10-20 08:00' } }, /lastModified/],
		['an original outside its archive', { ...good, originals: [{ ...good.originals[0], key: `originals/terrain/${SECRET}` }] }, /originals\/water\/<file>/],
		['an original climbing out', { ...good, originals: [{ ...good.originals[0], key: 'originals/water/..x' }] }, /originals\/water\/<file>/]
	])('refuses %s, without echoing it', (_, raw, why) => {
		const got = parseTileProvenance(raw);
		expect(typeof got).toBe('string');
		expect(got).toMatch(why);
		expect(got).not.toContain(SECRET);
	});
});

describe('a table load’s record (recordReferenceOrigin)', () => {
	/** A client that keeps what it was asked. */
	const fake = () => {
		const calls: { sql: string; params: unknown[] }[] = [];
		const client = { query: async (sql: string, params: unknown[]) => (calls.push({ sql, params }), { rows: [] }) } as unknown as pg.ClientBase;
		return { client, calls };
	};
	const origin = { key: 'reference/rivers/r.geojson.gz', sha256: 'a'.repeat(64) };

	it('writes the originals folder and upstream version into 248’s columns, in the same insert as the file', async () => {
		const { client, calls } = fake();
		await recordReferenceOrigin(client, 'rivers', 'HydroRIVERS-v10', { ...origin, upstreamVersion: 'v1.0', originalsPrefix: 'originals/rivers/v1.0/' });
		expect(calls).toHaveLength(2);
		expect(calls[0]!.sql).toMatch(/^DELETE FROM reference_load/);
		expect(calls[1]!.sql).toMatch(/INSERT INTO reference_load \(kind, dataset, source_key, source_sha256, upstream_version, originals\)/);
		expect(calls[1]!.params).toEqual(['rivers', 'HydroRIVERS-v10', origin.key, origin.sha256, 'v1.0', JSON.stringify([{ prefix: 'originals/rivers/v1.0/' }])]);
	});

	it('writes a manifest’s files as {key, sha256, bytes} in place of the folder, and nothing else of an entry', async () => {
		const files = [
			{ key: 'originals/rivers/v1.0/a.zip', sha256: 'c'.repeat(64), bytes: 10 },
			{ key: 'originals/rivers/v1.0/b.zip', sha256: 'd'.repeat(64), bytes: 0 }
		];
		const { client, calls } = fake();
		await recordReferenceOrigin(client, 'rivers', 'HydroRIVERS-v10', { ...origin, originalsPrefix: 'originals/rivers/v1.0/', originalFiles: files.map((f) => ({ ...f, extra: 'x' })) });
		expect(calls[1]!.params).toEqual(['rivers', 'HydroRIVERS-v10', origin.key, origin.sha256, null, JSON.stringify(files)]);
		// No file listed: the folder alone, as before the manifest existed.
		const folder = fake();
		await recordReferenceOrigin(folder.client, 'rivers', 'HydroRIVERS-v10', { ...origin, originalsPrefix: 'originals/rivers/v1.0/', originalFiles: [] });
		expect(folder.calls[1]!.params[5]).toBe(JSON.stringify([{ prefix: 'originals/rivers/v1.0/' }]));
	});

	it('a load that gave neither writes both as null (unknown, never empty), and no origin writes no row', async () => {
		for (const o of [origin, { ...origin, upstreamVersion: null, originalsPrefix: null }, { ...origin, upstreamVersion: '', originalsPrefix: '' }]) {
			const { client, calls } = fake();
			await recordReferenceOrigin(client, 'rivers', 'HydroRIVERS-v10', o);
			expect(calls[1]!.params).toEqual(['rivers', 'HydroRIVERS-v10', origin.key, origin.sha256, null, null]);
		}
		const { client, calls } = fake();
		await recordReferenceOrigin(client, 'rivers', 'HydroRIVERS-v10', null);
		expect(calls.map((c) => c.sql.split(' ')[0])).toEqual(['DELETE']);
	});

	it('the shapes: a folder under the load’s own kind, a one-line ASCII version; the problems are fixed text', () => {
		expect(tableOriginalsProblem('rivers', 'originals/rivers/')).toBeNull();
		expect(tableOriginalsProblem('rivers', 'originals/rivers/v1.0/')).toBeNull();
		expect(tableOriginalsProblem('rivers', 'originals/land-cover/')).toBe('originals must be originals/rivers/ or a folder under it, ending in a slash, at most 200 characters');
		expect(tableOriginalsProblem('rivers', undefined)).not.toBeNull();
		expect(upstreamVersionProblem('v1.0')).toBeNull();
		expect(upstreamVersionProblem('2021 v200')).toBeNull();
		expect(upstreamVersionProblem('')).not.toBeNull();
		expect(upstreamVersionProblem('a\tb')).toBe('upstreamVersion must be 1 to 100 printable ASCII characters on one line, with no space at either end');
	});
});

describe('withProvenance', () => {
	const line = { kind: 'tiles' as const, dataset: 'terrain', version: '0.0.13', upstreamDate: '2026-09-30', licence: TILE_ARCHIVES.terrain.licence, recordedOn: '2026-10-27' };
	it('adds the version and dates it knows to the label, and leaves the label alone with none recorded', () => {
		expect(withProvenance('Copernicus GLO-30', line)).toBe('Copernicus GLO-30 (version 0.0.13, upstream file of 2026-09-30, recorded 2026-10-27)');
		expect(withProvenance('Copernicus GLO-30', { ...line, version: null, upstreamDate: null })).toBe('Copernicus GLO-30 (recorded 2026-10-27)');
		expect(withProvenance('Copernicus GLO-30', null)).toBe('Copernicus GLO-30');
	});
});

describe('a table load’s originals manifest (parseTableOriginals)', () => {
	const SECRET = 'AKIAEXAMPLESECRET';
	const file = { key: 'originals/rivers/v1.0/hydrorivers.zip', sha256: 'c'.repeat(64), bytes: 123 };
	const good = { format: TABLE_ORIGINALS_FORMAT, kind: 'rivers', originals: [file, { key: 'originals/rivers/readme.txt', sha256: 'd'.repeat(64), bytes: 0 }] };

	it('reads a well-formed manifest for its own kind, keeping key, sha256 and bytes only', () => {
		expect(parseTableOriginals('rivers', good)).toEqual(good.originals);
		expect(parseTableOriginals('rivers', { ...good, note: 'x', originals: [{ ...file, etag: 'x' }] })).toEqual([file]);
		const most = Array.from({ length: MAX_ORIGINAL_FILES }, (_, i) => ({ ...file, key: `originals/rivers/v1.0/f${i}.zip` }));
		expect(parseTableOriginals('rivers', { ...good, originals: most })).toHaveLength(50);
		expect(parseTableOriginals('rivers', { ...good, originals: [{ ...file, key: 'originals/rivers/a/b/c/d/f.zip' }] })).toHaveLength(1);
	});

	it.each<[string, unknown, RegExp]>([
		['not an object', [good], /not an object/],
		['null', null, /not an object/],
		['a tile provenance file', { ...good, format: TILE_PROVENANCE_FORMAT }, /format is not wm-table-originals\/1/],
		['another kind’s manifest', { ...good, kind: 'land-cover' }, /kind is not the kind being loaded/],
		['no kind', { ...good, kind: undefined }, /kind is not the kind being loaded/],
		['no list', { ...good, originals: { 0: file } }, /1 to 50 files/],
		['an empty list', { ...good, originals: [] }, /1 to 50 files/],
		['51 files', { ...good, originals: Array.from({ length: 51 }, (_, i) => ({ ...file, key: `originals/rivers/f${i}` })) }, /1 to 50 files/],
		['an entry that is no object', { ...good, originals: [SECRET] }, /each original's key/],
		['another kind’s folder', { ...good, originals: [{ ...file, key: `originals/land-cover/${SECRET}` }] }, /originals\/rivers\/<file>/],
		['the reference folder', { ...good, originals: [{ ...file, key: `reference/rivers/${SECRET}` }] }, /originals\/rivers\/<file>/],
		['a climb out', { ...good, originals: [{ ...file, key: `originals/rivers/../${SECRET}` }] }, /originals\/rivers\/<file>/],
		['two dots inside a name', { ...good, originals: [{ ...file, key: `originals/rivers/a..${SECRET}` }] }, /originals\/rivers\/<file>/],
		['a folder, not a file', { ...good, originals: [{ ...file, key: `originals/rivers/${SECRET}/` }] }, /originals\/rivers\/<file>/],
		['five folders down', { ...good, originals: [{ ...file, key: `originals/rivers/a/b/c/d/e/${SECRET}` }] }, /originals\/rivers\/<file>/],
		['a scheme and bucket', { ...good, originals: [{ ...file, key: `s3://${SECRET}/originals/rivers/f` }] }, /originals\/rivers\/<file>/],
		['a line break', { ...good, originals: [{ ...file, key: `originals/rivers/${SECRET}\n` }] }, /originals\/rivers\/<file>/],
		['a file listed twice', { ...good, originals: [file, file] }, /listed twice/],
		['an uppercase hash', { ...good, originals: [{ ...file, sha256: 'C'.repeat(64) }] }, /sha256 is 64 lowercase hex digits/],
		['a hash that is text', { ...good, originals: [{ ...file, sha256: SECRET }] }, /sha256 is 64 lowercase hex digits/],
		['a negative size', { ...good, originals: [{ ...file, bytes: -1 }] }, /bytes is a whole number/],
		['a size as text', { ...good, originals: [{ ...file, bytes: '123' }] }, /bytes is a whole number/]
	])('refuses %s with fixed text, never the file’s', (_name, raw, why) => {
		const got = parseTableOriginals('rivers', raw);
		expect(typeof got).toBe('string');
		expect(got).toMatch(why);
		expect(got).not.toContain(SECRET);
	});

	it('reads the manifest bin/upload-originals.sh writes (a dry run: no bucket, no login), whose printed SHA-256 is the file’s', () => {
		const dir = mkdtempSync(join(tmpdir(), 'upload-originals-'));
		try {
			writeFileSync(join(dir, 'net work.zip'), 'abc');
			writeFileSync(join(dir, 'a.txt'), '');
			const script = fileURLToPath(new URL('../../../bin/upload-originals.sh', import.meta.url));
			const out = execFileSync('bash', [script, '--dry-run', 'rivers', 'v1.0', join(dir, 'net work.zip'), join(dir, 'a.txt')], {
				env: { PATH: process.env.PATH, REFERENCE_BUCKET: 'water-management-reference-test' },
				encoding: 'utf8'
			});
			const line = out.split('\n').find((l) => l.startsWith('{'))!;
			const sha256 = (b: string) => createHash('sha256').update(b).digest('hex');
			expect(parseTableOriginals('rivers', JSON.parse(line))).toEqual([
				{ key: 'originals/rivers/v1.0/a.txt', sha256: sha256(''), bytes: 0 },
				{ key: 'originals/rivers/v1.0/net-work.zip', sha256: sha256('abc'), bytes: 3 }
			]);
			expect(out).toContain(`-f originals=originals/rivers/v1.0/\n`);
			expect(out).toContain(`-f originals_manifest=reference/rivers/v1.0.originals.json\n`);
			expect(out).toContain(`-f originals_manifest_sha256=${sha256(`${line}\n`)}\n`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('refuses any manifest for tiles, whose provenance file lists its own originals', () => {
		expect(parseTableOriginals('tiles', { ...good, kind: 'tiles', originals: [{ ...file, key: 'originals/tiles/f' }] })).toBe('tiles takes no originals manifest');
	});
});
