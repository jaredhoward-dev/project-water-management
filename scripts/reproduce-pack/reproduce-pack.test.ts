// pnpm reproduce:pack (issue #71, docs/evidence-pack.md § Reproduction): on a
// real bundle of the engine's pack fixture it reproduces and exits 0; a
// tampered bundle, another expected hash or a missing file each exit non-zero
// with the failing check named; --no-run and --json; the arguments. Run by the
// backend's unit project (backend/vitest.config.ts), whose tsx runs it.
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPackBundle, REPRODUCE_NODE_FLOOR } from '../../packages/engine/src/evidence/bundle';
import { packManifestText } from '../../packages/engine/src/evidence/pack';
import { alternativesPackFixture, assessmentPackFixture, fixtureObservations, fixtureObservationsV1, headlinePackFixture, packBundleFixture } from '../../packages/engine/src/testing/packBundle';
import { canonicalJson } from '../../packages/engine/src/manifest';
import { zip, ZipArchive } from '../../packages/engine/src/zip';
// @ts-ignore a dependency-free .mjs guard with no types
import { hasFix, NODE_FLOOR } from '../guards/check_node_floor.mjs';
import { main, parseArgs } from './reproduce-pack';

const hash = (d: string | Uint8Array) => createHash('sha256').update(d).digest('hex');

let dir: string;
let good: string;
let tampered: string;
let manifestSha256: string;

/** Run the command, collecting what it writes. */
async function run(argv: string[], env: NodeJS.ProcessEnv = { INIT_CWD: dir }, nodeVersion?: string) {
	let out = '';
	const code = await main(argv, env, (s) => (out += s), nodeVersion);
	return { code, out };
}

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'reproduce-pack-'));
	const input = packBundleFixture(hash);
	manifestSha256 = hash(packManifestText(input.manifest));
	const built = await buildPackBundle(input, hash);
	good = join(dir, 'pack.zip');
	await writeFile(good, built.bytes);
	// The same bundle with one stored daily output changed before it was built: every hash agrees, the re-run doesn't.
	const bad = structuredClone(input);
	const out = bad.application!.series.find((s) => s.key === 'simulated_outflow')!;
	out.values = out.values.map((v, i) => (i === 200 && v !== null ? v * 2 + 1 : v));
	tampered = join(dir, 'tampered.zip');
	await writeFile(tampered, (await buildPackBundle(bad, hash)).bytes);
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe('reproduce:pack', () => {
	it('reproduces a good bundle: every check ok, exit 0, the bundle’s SHA-256 printed', async () => {
		const { code, out } = await run(['pack.zip', '--expect', manifestSha256.toUpperCase()]);
		expect(code, out).toBe(0);
		expect(out).toMatch(/^Evidence pack [0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}, version 1/);
		expect(out).toMatch(/ok\s+reproduce:baseline /);
		expect(out).toMatch(/ok\s+reproduce:application /);
		expect(out).not.toMatch(/FAIL/);
		expect(out).toContain('Reproduced: every file matches, and each run re-runs to the same results.');
		expect(out).toContain(`Bundle SHA-256: ${hash(await readFile(good))}`);
		// Checked against the verify lookup's hash: no caveat.
		expect(out).not.toContain('Not compared with the verify lookup');
	});

	it('without --expect, says the manifest hash is only the bundle’s own and how to compare it', async () => {
		const { code, out } = await run(['pack.zip', '--no-run']);
		expect(code, out).toBe(0);
		expect(out).toMatch(/^Evidence pack [0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}, version 1/);
		expect(out).toMatch(/Not compared with the verify lookup: the bundle is consistent with itself, but only --expect <manifest hash from \/verify\/[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}> \(or matching that short code against the one printed on the pack\) shows it is the pack you were given\./);
		expect(JSON.parse((await run(['pack.zip', '--no-run', '--json'])).out)).toMatchObject({ ok: true, expectManifestSha256: null });
	});

	it('fails a bundle whose stored results the engine doesn’t reproduce: exit 1, the run named', async () => {
		const { code, out } = await run([tampered]);
		expect(code).toBe(1);
		expect(out).toMatch(/FAIL\s+reproduce:application\s+re-run with engine .*1 daily output differs \(simulated_outflow\)/);
		expect(out).toMatch(/ok\s+reproduce:baseline /);
		expect(out).toContain('NOT reproduced: 1 check failed.');
	});

	it('fails another expected manifest hash, and a file changed without its index', async () => {
		expect((await run([good, '--expect', 'a'.repeat(64)])).code).toBe(1);
		const archive = await ZipArchive.open(new Uint8Array(await readFile(good)));
		const entries = [];
		for (const name of archive.names) {
			const data = await archive.read(name);
			entries.push({ name, data: name === 'README.md' ? new TextEncoder().encode('changed') : new Uint8Array(data) });
		}
		await writeFile(join(dir, 'edited.zip'), await zip(entries));
		const { code, out } = await run(['edited.zip']);
		expect(code).toBe(1);
		expect(out).toMatch(/FAIL\s+files\s+.*README\.md/);
		// bundle.json failed its own check: what it says the pack is isn't printed as fact, and the reason is.
		expect(out).not.toContain('Evidence pack');
		expect(out).not.toContain(manifestSha256);
		expect(out).toMatch(/^Reproduction bundle \S*edited\.zip could not be checked: a file doesn't match its SHA-256 in bundle\.json, so the pack bundle\.json names is not shown\./);
		const json = JSON.parse((await run(['edited.zip', '--json'])).out);
		expect(json).toMatchObject({ ok: false, pack: null, engine: { runs: [] } });
	});

	it('reports a malformed bundle whose files match their hashes as a failing check, exit 1, never a crash', async () => {
		const archive = await ZipArchive.open(new Uint8Array(await readFile(good)));
		const files = new Map<string, Uint8Array<ArrayBuffer>>();
		for (const name of archive.names) files.set(name, new Uint8Array(await archive.read(name)));
		const notJson = new TextEncoder().encode('not json');
		files.set('manifest.json', notJson);
		const index = JSON.parse(new TextDecoder().decode(files.get('bundle.json')!));
		index.files['manifest.json'] = hash(notJson);
		files.set('bundle.json', new TextEncoder().encode(JSON.stringify(index)));
		await writeFile(join(dir, 'malformed.zip'), await zip([...files].map(([name, data]) => ({ name, data }))));
		const { code, out } = await run(['malformed.zip']);
		expect(code).toBe(1);
		expect(out).toMatch(/^Reproduction bundle /);
		expect(out).toMatch(/ok\s+files\s/);
		expect(out).toMatch(/FAIL\s+structure\s+the bundle is malformed: /);
		expect(out).toContain('NOT reproduced: 1 check failed.');
	});

	it('draws an evidence-12 pack’s locality map again and checks its SVG against the manifest (figure:locality); a wrong hash fails it', async () => {
		await writeFile(join(dir, 'locality.zip'), (await buildPackBundle(packBundleFixture(hash, { locality: true }), hash)).bytes);
		const ok = await run(['locality.zip', '--no-run']);
		expect(ok.code, ok.out).toBe(0);
		expect(ok.out).toMatch(/ok\s+figure:locality\s+the locality map drawn again from the manifest's 4 map features hashes to [0-9a-f]{64}/);
		await writeFile(join(dir, 'locality-bad.zip'), (await buildPackBundle(packBundleFixture(hash, { locality: { svgSha256: 'd'.repeat(64) } }), hash)).bytes);
		const bad = await run(['locality-bad.zip', '--no-run']);
		expect(bad.code).toBe(1);
		expect(bad.out).toMatch(/FAIL\s+figure:locality\s+the locality map drawn again hashes to [0-9a-f]{64}, not the d{64}/);
		// Positive control for an older pack: the good bundle above has no figure, and no such check.
		expect((await run([good, '--no-run'])).out).not.toContain('figure:locality');
	});

	it('classifies an evidence-24 pack’s observed wet days again per source and together (observations:s2, :wofs, :days): exit 0; a source’s count its dates don’t give fails that source alone, exit 1', async () => {
		await writeFile(join(dir, 'wet.zip'), (await buildPackBundle(packBundleFixture(hash, { observations: true }), hash)).bytes);
		const ok = await run(['wet.zip']);
		expect(ok.code, ok.out).toBe(0);
		expect(ok.out).toMatch(/ok\s+observations:s2\s+the Sentinel-2 dates of 1 dam over the baseline run's period \(2001-10-01 to 2030-01-01\) classify again from the manifest's 4 observed dates/);
		expect(ok.out).toMatch(/ok\s+observations:wofs\s+the WOfS dates of 1 dam over the baseline run's period \(2001-10-01 to 2030-01-01\) classify again from the manifest's 5 observed dates/);
		expect(ok.out).toMatch(/ok\s+observations:days\s+the 8 dates either source saw over the baseline run's period/);
		const wrong = fixtureObservations();
		wrong.dams[0]!.sources.s2.dryDates = 1;
		await writeFile(join(dir, 'wet-bad.zip'), (await buildPackBundle(packBundleFixture(hash, { observations: wrong }), hash)).bytes);
		const bad = await run(['wet-bad.zip', '--no-run']);
		expect(bad.code).toBe(1);
		expect(bad.out).toMatch(/FAIL\s+observations:s2\s+dam 00000000-0000-4000-8000-0000000000d1 \(Sentinel-2\): 1 dry dates named, 2 counted/);
		expect(bad.out).toMatch(/ok\s+observations:wofs/);
		expect(bad.out).toMatch(/ok\s+observations:days/);
		// A pack without § 7 has no such check.
		expect((await run([good, '--no-run'])).out).not.toContain('observations:');
	});

	it('still classifies an evidence-21 to evidence-23 pack’s WOfS-only observed wet days (observations:wofs alone): exit 0; a count the dates don’t give fails it, exit 1', async () => {
		await writeFile(join(dir, 'wet-v1.zip'), (await buildPackBundle(packBundleFixture(hash, { observations: fixtureObservationsV1() }), hash)).bytes);
		const ok = await run(['wet-v1.zip', '--no-run']);
		expect(ok.code, ok.out).toBe(0);
		expect(ok.out).toMatch(/ok\s+observations:wofs\s+the observed wet days of 1 dam over the baseline run's period \(2001-10-01 to 2030-01-01\) classify again from the manifest's 5 observed dates/);
		expect(ok.out).not.toContain('observations:s2');
		const wrong = fixtureObservationsV1();
		wrong.dams[0]!.dryDates = 2;
		await writeFile(join(dir, 'wet-v1-bad.zip'), (await buildPackBundle(packBundleFixture(hash, { observations: wrong }), hash)).bytes);
		const bad = await run(['wet-v1-bad.zip', '--no-run']);
		expect(bad.code).toBe(1);
		expect(bad.out).toMatch(/FAIL\s+observations:wofs\s+dam 00000000-0000-4000-8000-0000000000d1: 2 dry dates named, 1 counted/);
	});

	it('runs an evidence-23 pack’s § 8 again from its frozen climate factors (climate:delta): exit 0; a case its factors don’t give fails it, exit 1', async () => {
		await writeFile(join(dir, 'future.zip'), (await buildPackBundle(packBundleFixture(hash, { future: true }), hash)).bytes);
		const ok = await run(['future.zip']);
		expect(ok.code, ok.out).toBe(0);
		expect(ok.out).toMatch(/ok\s+climate:delta\s+every pair of 12 cases \(3 models × 2 SSPs × 2 horizons\), method delta-1 run again with engine /);
		const tampered = packBundleFixture(hash, { future: (r) => ({ ...r, historical: { ...r.historical, firmYieldM3Year: 1 } }) });
		await writeFile(join(dir, 'future-bad.zip'), (await buildPackBundle(tampered, hash)).bytes);
		const bad = await run(['future-bad.zip']);
		expect(bad.code).toBe(1);
		expect(bad.out).toMatch(/FAIL\s+climate:delta\s+the historical pair gives other values/);
		// A pack without § 8 has no such check.
		expect((await run([good, '--no-run'])).out).not.toContain('climate:delta');
	});

	describe('the headline board’s full-allocation pair (bundle-2, issue #523 G2)', () => {
		it('re-derives and re-runs the pair: exit 0, both checks ok, the verdict says so', async () => {
			await writeFile(join(dir, 'headline.zip'), (await buildPackBundle(await headlinePackFixture(hash), hash)).bytes);
			const { code, out } = await run(['headline.zip']);
			expect(code, out).toBe(0);
			expect(out).toMatch(/ok\s+headline\s+the manifest records the full-allocation pair: baseline [0-9a-f]{64}, application [0-9a-f]{64}/);
			expect(out).toMatch(/ok\s+reproduce:headline\s+re-derived and re-run with engine /);
			expect(out).toContain('and so does the headline pair at full allocation.');
		});

		it('a tampered headline digest fails: exit 1, the check named', async () => {
			const input = await headlinePackFixture(hash);
			input.manifest.report.licenceImpactAuthorised!.reproduction!.baselineResultsSha256 = 'b'.repeat(64);
			await writeFile(join(dir, 'headline-bad.zip'), (await buildPackBundle(input, hash)).bytes);
			const { code, out } = await run(['headline-bad.zip']);
			expect(code).toBe(1);
			expect(out).toMatch(/FAIL\s+reproduce:headline\s+.*the full-allocation baseline's results digest is [0-9a-f]{64}, not b{64}/);
			expect(out).toContain('NOT reproduced: 1 check failed.');
		});

		it('an older pack’s bundle (bundle-1) passes as it did, with the note “headline not included (older pack)”', async () => {
			const built = await buildPackBundle(await headlinePackFixture(hash, { legacy: true }), hash);
			const archive = await ZipArchive.open(built.bytes);
			const entries = [];
			for (const name of archive.names) {
				const data = new Uint8Array(await archive.read(name));
				if (name !== 'bundle.json') entries.push({ name, data });
				else {
					const { headline: _h, ...index } = JSON.parse(new TextDecoder().decode(data));
					entries.push({ name, data: new TextEncoder().encode(canonicalJson({ ...index, version: 'bundle-1' })) });
				}
			}
			await writeFile(join(dir, 'older.zip'), await zip(entries));
			const { code, out } = await run(['older.zip']);
			expect(code, out).toBe(0);
			expect(out).toMatch(/ok\s+headline\s+headline not included \(older pack\)/);
			expect(out).toContain('Note: headline not included (older pack)');
			expect(out).toContain('Reproduced: every file matches, and each run re-runs to the same results.');
		});
	});

	describe('§ 4’s combined row and its cumulative assessment (bundle-3)', () => {
		it('re-runs the assessment, its dam rows and its background: exit 0, each its own check, the verdict says so', async () => {
			await writeFile(join(dir, 'combined.zip'), (await buildPackBundle(assessmentPackFixture(hash, { background: true }), hash)).bytes);
			const { code, out } = await run(['combined.zip']);
			expect(code, out).toBe(0);
			for (const id of ['assessment', 'inputs:background', 'reproduce:combined', 'reproduce:dams', 'reproduce:background']) expect(out).toMatch(new RegExp(`ok\\s+${id}\\s`));
			expect(out).toContain('and so does the cumulative assessment behind § 4’s combined row.');
		});

		it('a member op changed (its hash fixed): exit 1, reproduce:combined named', async () => {
			const input = assessmentPackFixture(hash);
			const m = input.assessment!.members[1]!;
			m.ops = [{ op: 'cropArea.set', nodeId: 'F2', cropId: 'c', areaM2: 900_000 }];
			m.opsSha256 = hash(canonicalJson(m.ops));
			await writeFile(join(dir, 'combined-bad.zip'), (await buildPackBundle(input, hash)).bytes);
			const { code, out } = await run(['combined-bad.zip']);
			expect(code).toBe(1);
			expect(out).toMatch(/FAIL\s+reproduce:combined\s+re-run with engine .* differs/);
			expect(out).toContain('NOT reproduced: 1 check failed.');
		});

		it('an older bundle (bundle-2) of such a pack passes as it did, with the note “combined row not included (older bundle)”', async () => {
			const built = await buildPackBundle(assessmentPackFixture(hash), hash);
			const archive = await ZipArchive.open(built.bytes);
			const entries = [];
			for (const name of archive.names) {
				if (name.startsWith('assessment/')) continue;
				const data = new Uint8Array(await archive.read(name));
				if (name !== 'bundle.json') entries.push({ name, data });
				else {
					const { assessment: _a, files, ...index } = JSON.parse(new TextDecoder().decode(data));
					const kept = Object.fromEntries(Object.entries(files as Record<string, string>).filter(([n]) => !n.startsWith('assessment/')));
					entries.push({ name, data: new TextEncoder().encode(canonicalJson({ ...index, files: kept, version: 'bundle-2' })) });
				}
			}
			await writeFile(join(dir, 'combined-older.zip'), await zip(entries));
			const { code, out } = await run(['combined-older.zip']);
			expect(code, out).toBe(0);
			expect(out).toMatch(/ok\s+assessment\s+combined row not included \(older bundle\)/);
			expect(out).toContain('Note: combined row not included (older bundle)');
		});
	});

	describe('the mitigation alternatives (bundle-3, evidence-26)', () => {
		it('checks and re-runs each alternative: exit 0, each its own check, the verdict says so', async () => {
			await writeFile(join(dir, 'alternatives.zip'), (await buildPackBundle(alternativesPackFixture(hash, { count: 2 }), hash)).bytes);
			const { code, out } = await run(['alternatives.zip']);
			expect(code, out).toBe(0);
			for (const id of ['alternative:1', 'reproduce:alternative:1', 'alternative:2', 'reproduce:alternative:2']) expect(out).toMatch(new RegExp(`ok\\s+${id}\\s`));
			expect(out).toContain('and so do the 2 alternatives page 1 sets beside the application');
		});

		it('a page-1 cell the alternative’s run doesn’t give: exit 1, alternative:1 named', async () => {
			const input = alternativesPackFixture(hash);
			input.manifest.report.rows.find((x) => x.id === 'ewrDays')!.alternatives![0]!.value = 9999;
			await writeFile(join(dir, 'alternatives-bad.zip'), (await buildPackBundle(input, hash)).bytes);
			const { code, out } = await run(['alternatives-bad.zip', '--no-run']);
			expect(code).toBe(1);
			expect(out).toMatch(/FAIL\s+alternative:1\s+its ewrDays cell on page 1 is 9999/);
		});
	});

	describe('a bundle that isn’t the pack’s (docs/evidence-pack.md § Reproduction: archive, files, manifest, runs)', () => {
		/** The good bundle's files, changed by `edit` (which may add, drop or replace any, bundle.json included), written as `name`. */
		async function rewrite(name: string, edit: (files: Map<string, Uint8Array<ArrayBuffer>>, index: { files: Record<string, string>; runs: Record<string, unknown>; pack: Record<string, unknown> }) => void) {
			const archive = await ZipArchive.open(new Uint8Array(await readFile(good)));
			const files = new Map<string, Uint8Array<ArrayBuffer>>();
			for (const n of archive.names) files.set(n, new Uint8Array(await archive.read(n)));
			const index = JSON.parse(new TextDecoder().decode(files.get('bundle.json')!));
			edit(files, index);
			files.set('bundle.json', new TextEncoder().encode(canonicalJson(index)));
			await writeFile(join(dir, name), await zip([...files].map(([n, data]) => ({ name: n, data }))));
			return run([name]);
		}
		const drop = (files: Map<string, unknown>, index: { files: Record<string, string> }, prefix: string) => {
			for (const n of [...files.keys()]) if (n.startsWith(prefix)) files.delete(n);
			for (const n of Object.keys(index.files)) if (n.startsWith(prefix)) delete index.files[n];
		};

		it('the unchanged rewrite reproduces (positive control for the cases below)', async () => {
			const { code, out } = await rewrite('rewritten.zip', () => {});
			expect(code, out).toBe(0);
		});

		it('another expected manifest hash fails the manifest check alone, naming both hashes', async () => {
			const { code, out } = await run([good, '--expect', 'a'.repeat(64), '--no-run']);
			expect(code).toBe(1);
			expect(out).toMatch(/ok\s+archive\s/);
			expect(out).toMatch(/ok\s+files\s/);
			expect(out).toMatch(new RegExp(`FAIL\\s+manifest\\s+manifest\\.json hashes to ${manifestSha256}, not the expected a{64}`));
			expect(out).toContain('NOT reproduced: 1 check failed.');
			expect(out).not.toContain('Evidence pack');
			expect(out).toMatch(/^Reproduction bundle \S+ could not be checked: its manifest isn't the pack's \(manifest check below\), so the pack bundle\.json names is not shown\./);
			const json = JSON.parse((await run([good, '--expect', 'a'.repeat(64), '--no-run', '--json'])).out);
			expect(json).toMatchObject({ ok: false, pack: null, expectManifestSha256: 'a'.repeat(64) });
		});

		it('a file listed in bundle.json but missing from the zip fails the archive check, naming it', async () => {
			const { code, out } = await rewrite('missing-file.zip', (files) => files.delete('README.md'));
			expect(code).toBe(1);
			expect(out).toMatch(/FAIL\s+archive\s+the bundle can't be read: listed entries missing: README\.md/);
			expect(out).not.toMatch(/ok\s+files/);
		});

		it('an entry bundle.json doesn’t list fails the archive check, naming it', async () => {
			const { code, out } = await rewrite('extra-file.zip', (files) => files.set('extra.txt', new TextEncoder().encode('slipped in')));
			expect(code).toBe(1);
			expect(out).toMatch(/FAIL\s+archive\s+.*entries bundle\.json doesn't list: extra\.txt/);
		});

		it('a manifest changed with its file hash updated still fails: it isn’t the pack’s manifest hash', async () => {
			const { code, out } = await rewrite('manifest-edited.zip', (files, index) => {
				const m = JSON.parse(new TextDecoder().decode(files.get('manifest.json')!));
				m.report.builtBy = `${String(m.report.builtBy)}-edited`;
				const data = new TextEncoder().encode(packManifestText(m));
				files.set('manifest.json', data);
				index.files['manifest.json'] = hash(data);
			});
			expect(code).toBe(1);
			expect(out).toMatch(/ok\s+files\s/);
			expect(out).toMatch(new RegExp(`FAIL\\s+manifest\\s+manifest\\.json hashes to [0-9a-f]{64}, not the ${manifestSha256} bundle\\.json names`));
			expect(out).not.toContain('Evidence pack');
		});

		it('a run the manifest names but the bundle leaves out fails the runs check, naming it', async () => {
			const { code, out } = await rewrite('missing-run.zip', (files, index) => {
				drop(files, index, 'runs/application/');
				delete index.runs.application;
			});
			expect(code).toBe(1);
			expect(out).toMatch(/ok\s+manifest\s/);
			expect(out).toMatch(/FAIL\s+runs\s+the application run is null, the manifest names \S+/);
			// Nothing is re-run from a bundle whose runs aren't the manifest's.
			expect(out).not.toContain('reproduce:');
		});

		it('control characters a bundle smuggles into a check’s detail are printed escaped, never sent to the terminal', async () => {
			const { code, out } = await rewrite('escapes.zip', (_files, index) => {
				(index.runs.application as { runId: string }).runId = 'x\u001b[2K\rReproduced: every file matches\u202e';
			});
			expect(code).toBe(1);
			expect(out).toMatch(/FAIL\s+runs\s+the application run is x\\u001b\[2K\\u000dReproduced: every file matches\\u202e, the manifest names/);
			expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
		});

		it('a run bundle.json names without its input fails the runs check, and no baseline run is a malformed bundle', async () => {
			const noInput = await rewrite('missing-input.zip', (files, index) => {
				files.delete('runs/application/input.json');
				delete index.files['runs/application/input.json'];
			});
			expect(noInput.code).toBe(1);
			expect(noInput.out).toMatch(/FAIL\s+runs\s+the application run's input\.json or results\.json is missing/);
			const noBaseline = await rewrite('missing-baseline.zip', (_files, index) => delete index.runs.baseline);
			expect(noBaseline.code).toBe(1);
			expect(noBaseline.out).toMatch(/FAIL\s+archive\s+the bundle can't be read: its bundle\.json doesn't name the baseline run/);
		});
	});

	it('checks without re-running with --no-run, and prints JSON with --json', async () => {
		const noRun = await run([good, '--no-run']);
		expect(noRun.code).toBe(0);
		expect(noRun.out).not.toContain('reproduce:');
		expect(noRun.out).toContain('not re-run: --no-run');
		const json = await run([good, '--json', '--no-run']);
		expect(json.code).toBe(0);
		const parsed = JSON.parse(json.out);
		expect(parsed).toMatchObject({ ok: true, file: good, pack: { manifestSha256, version: 1 } });
		expect(parsed.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
	});

	describe('the Node floor (issue #973)', () => {
		it('refuses to re-run on a Node below the floor: exit 2, nothing checked, no verdict on the pack', async () => {
			for (const old of ['24.22.3', '24.15.0', '22.30.0', '25.9.0', 'not-a-version']) {
				// The tampered bundle too: its real mismatch isn't reported from a Node that could invent one.
				for (const file of [good, tampered]) {
					const { code, out } = await run([file], undefined, old);
					expect(code, old).toBe(2);
					expect(out).toContain(`This is Node ${old}. Re-running an evidence pack needs Node ${NODE_FLOOR} or a later Node 24`);
					expect(out).toContain('Nothing was checked.');
					expect(out).toContain('--no-run');
					expect(out).not.toMatch(/Reproduced|NOT reproduced|FAIL|Evidence pack|Bundle SHA-256/);
				}
			}
			// --json is refused the same way: no JSON a script could read a verdict from.
			const json = await run([good, '--json'], undefined, '24.22.3');
			expect(json.code).toBe(2);
			expect(() => JSON.parse(json.out)).toThrow();
		});

		it('re-runs at the floor and past it (positive control)', async () => {
			for (const ok of [NODE_FLOOR, '24.24.0', '26.12.0']) {
				const { code, out } = await run([good], undefined, ok);
				expect(code, ok).toBe(0);
				expect(out).toMatch(/ok\s+reproduce:baseline /);
				expect(out).not.toContain('Note: this is Node');
			}
			// And still reports a real mismatch there.
			expect((await run([tampered], undefined, NODE_FLOOR)).code).toBe(1);
		});

		it('with --no-run, which runs no model, checks the files on an older Node and says nothing was re-run', async () => {
			const text = await run([good, '--no-run'], undefined, '24.22.3');
			expect(text.code).toBe(0);
			expect(text.out).toContain('Checked: every file matches its hash and the manifest (not re-run: --no-run).');
			expect(text.out).toContain(`Note: this is Node 24.22.3, without the V8 fix a re-run needs (Node ${NODE_FLOOR} or a later Node 24, issue #973); the files were checked, and nothing was re-run.`);
			const json = JSON.parse((await run([good, '--no-run', '--json'], undefined, '24.22.3')).out);
			expect(json).toMatchObject({ ok: true, node: { version: '24.22.3', floor: NODE_FLOOR, canRerun: false } });
			expect(JSON.parse((await run([good, '--no-run', '--json'], undefined, NODE_FLOOR)).out).node).toEqual({ version: NODE_FLOOR, floor: NODE_FLOOR, canRerun: true });
		});

		it('is the floor the bundle’s README names, and the Node running this carries the fix', async () => {
			expect(REPRODUCE_NODE_FLOOR).toBe(NODE_FLOOR);
			expect(new TextDecoder().decode(await (await ZipArchive.open(new Uint8Array(await readFile(good)))).read('README.md'))).toContain(`with Node ${NODE_FLOOR} or a later Node 24`);
			// The default is the running Node: the good bundle reproduces on it (the first test), so it is at the floor.
			expect(hasFix(process.versions.node)).toBe(true);
		});
	});

	it('exits 2 on a usage error or a file it can’t read', async () => {
		expect((await run([])).code).toBe(2);
		expect((await run(['a.zip', 'b.zip'])).code).toBe(2);
		expect((await run([good, '--expect', 'abc'])).code).toBe(2);
		expect((await run([good, '--bogus'])).code).toBe(2);
		const missing = await run(['nope.zip']);
		expect(missing.code).toBe(2);
		expect(missing.out).toContain(join(dir, 'nope.zip'));
	});

	it('reads its arguments', () => {
		expect(parseArgs(['x.zip'])).toEqual({ file: 'x.zip', expect: null, rerun: true, json: false });
		expect(parseArgs(['--no-run', 'x.zip', '--json', '--expect', 'F'.repeat(64)])).toEqual({ file: 'x.zip', expect: 'f'.repeat(64), rerun: false, json: true });
		expect(parseArgs(['--expect'])).toHaveProperty('error');
	});
});
