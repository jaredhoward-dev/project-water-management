// The provenance file's checks (referenceOrigin.ts parseTileProvenance: what a
// production `tiles` load records, its problems fixed text that never echoes the
// file) and the dataset line the Map shows with a recorded version (withProvenance).
import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { parseTileProvenance, recordReferenceOrigin, tableOriginalsProblem, TILE_ARCHIVES, TILE_PROVENANCE_FORMAT, upstreamVersionProblem, withProvenance } from './referenceOrigin.js';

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
