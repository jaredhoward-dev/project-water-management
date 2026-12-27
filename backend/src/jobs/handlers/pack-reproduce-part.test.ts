// One part of the server's re-run of an issued pack and the Node floor (issue
// #973; docs/evidence-pack.md § Reproduction): below it the part reads no
// bundle, runs nothing and stores nothing, dead without a retry (its onDead
// then fails the gathering, pack-reproduce-parts.db.test.ts); at the floor it
// runs and stores its result as before. The database and storage are stubbed,
// the bundle is the engine's synthetic pack's, and the Node is handed in.
import { buildPackBundle, ENGINE_VERSION, planPackBundleReruns, type BundleCheck, type BundleRerunPart } from '@water-management/engine';
import { packBundleFixture } from '@water-management/engine/testing';
import { createHash } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const getPackBundle = vi.fn(async (_key: string, _max: number): Promise<Uint8Array<ArrayBuffer> | null> => null);
vi.mock('../../reports/storage.js', async (orig) => ({
	...(await orig<typeof import('../../reports/storage.js')>()),
	getPackBundle: (k: string, m: number) => getPackBundle(k, m)
}));
const logEvent = vi.fn((_level: string, _fields: Record<string, unknown>) => {});
vi.mock('../../logging/logEvent.js', () => ({ logEvent: (l: string, f: Record<string, unknown>) => logEvent(l, f) }));

const { computeReproducePart } = await import('../../evidence/packReproduceParts.js');
const { packReproducePartHandler } = await import('./pack-reproduce-part.js');
const { JobError } = await import('../errors.js');
const { NODE_FLOOR } = await import('../../config/nodeVersion.js');

const hash = (d: string | Uint8Array) => createHash('sha256').update(d).digest('hex');
const P = '00000000-0000-4000-8000-000000000002';
const K = '00000000-0000-4000-8000-000000000006';
const G = '00000000-0000-4000-8000-000000000007';
const PART = '00000000-0000-4000-8000-000000000008';
const job = { id: 'j-part', projectId: P };
const payload = { packId: K, gatheringId: G, partId: PART };

let bundle: { bytes: Uint8Array<ArrayBuffer>; sha256: string; manifestSha256: string };
let part: BundleRerunPart;
beforeAll(async () => {
	const built = await buildPackBundle(packBundleFixture(hash, { application: true }), hash);
	bundle = { bytes: built.bytes, sha256: built.sha256, manifestSha256: built.index.pack.manifestSha256 };
	part = (await planPackBundleReruns(built.bytes, { hash, expectManifestSha256: bundle.manifestSha256 })).parts[0]!;
});
afterEach(() => {
	getPackBundle.mockReset();
	logEvent.mockClear();
});

/** A stand-in transaction: the pending part of a gathering planned on this engine, and what the part stores. */
function fakeDb() {
	const stored: { partId: string; checks: BundleCheck[] }[] = [];
	const seen: string[] = [];
	const db = {
		async query(sql: string, params: unknown[] = []) {
			seen.push(sql);
			if (sql.includes('FROM pack_reproduce_part p JOIN pack_reproduce_gathering'))
				return {
					rows: [{ id: PART, status: 'pending', part, gatheringStatus: 'gathering', engineVersion: ENGINE_VERSION, bundleSha256: bundle.sha256, bundleKey: `packs/${P}/${K}/${bundle.sha256}.zip` }],
					rowCount: 1
				};
			if (sql.includes('manifest_sha256 AS sha')) return { rows: [{ sha: bundle.manifestSha256 }], rowCount: 1 };
			if (sql.includes('app_pack_reproduce_part_done')) {
				stored.push({ partId: params[0] as string, checks: (JSON.parse(params[1] as string) as { checks: BundleCheck[] }).checks });
				return { rows: [{}], rowCount: 1 };
			}
			if (sql.includes('pg_advisory_xact_lock')) return { rows: [{}], rowCount: 1 };
			// The gather after the part: no gathering to fold here (that is pack-reproduce-parts.db.test.ts's).
			if (sql.includes('FROM pack_reproduce_gathering g JOIN evidence_pack')) return { rows: [], rowCount: 0 };
			throw new Error(`unexpected query: ${sql}`);
		}
	};
	return { db, stored, seen };
}

describe('pack_reproduce_part and the Node floor', () => {
	it('at the floor runs its part and stores what it found (the positive control)', async () => {
		getPackBundle.mockResolvedValueOnce(bundle.bytes);
		const { db, stored } = fakeDb();
		await computeReproducePart(db as never, job, payload, NODE_FLOOR);
		expect(part.kind).toBe('run:baseline');
		expect(stored).toHaveLength(1);
		expect(stored[0]!.partId).toBe(PART);
		expect(stored[0]!.checks.map((c) => [c.id, c.ok])).toEqual([['reproduce:baseline', true]]);
		expect(logEvent.mock.calls.filter(([, f]) => f.event === 'pack_reproduce_node_below_floor')).toEqual([]);
	});

	it('below the floor reads no bundle, runs nothing and stores nothing: dead without a retry, the Node named, a warning logged', async () => {
		for (const node of ['24.22.0', '25.9.0', 'not-a-version']) {
			logEvent.mockClear();
			const shown = node === 'not-a-version' ? 'unknown' : node;
			const { db, stored, seen } = fakeDb();
			const err = await computeReproducePart(db as never, job, payload, node).catch((e: unknown) => e);
			expect(err, node).toBeInstanceOf(JobError);
			expect((err as InstanceType<typeof JobError>).retry, node).toBe(false);
			expect((err as Error).message).toContain(`this server runs Node ${shown}, below ${NODE_FLOOR}`);
			expect(getPackBundle, node).not.toHaveBeenCalled();
			expect(stored, node).toEqual([]);
			// Only its own row was read: no result stored, no gather.
			expect(seen, node).toHaveLength(1);
			expect(logEvent.mock.calls, node).toEqual([
				['warn', { event: 'pack_reproduce_node_below_floor', packId: K, projectId: P, jobId: 'j-part', node: shown, floor: NODE_FLOOR, engine: ENGINE_VERSION }]
			]);
		}
	});

	it('the handler passes that refusal on as it is, so the stored error names the Node and the part’s onDead fails the gathering', async () => {
		// The handler rethrows a JobError unchanged (not wrapped as "the re-run failed: …").
		const refusal = new JobError('the pack was not re-run: this server runs Node 24.22.0', { retry: false });
		const db = {
			async query() {
				throw refusal;
			}
		};
		const err = await packReproducePartHandler
			.run({ db: db as never, job: { ...job, kind: 'pack_reproduce_part', actingUserId: 'u1', leaseToken: 'l', attempts: 1, maxAttempts: 2 }, payload, progress: async () => true })
			.catch((e: unknown) => e);
		expect(err).toBe(refusal);
	});
});
