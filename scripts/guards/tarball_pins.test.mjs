import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lockTarballIntegrity, pinsFromInstall, PINS_FILE, treeDigest, urlTarballImporters, verifyInstalled } from './tarball_pins.mjs';

const URL = 'https://cdn.example.test/pkg-1.0.0/pkg-1.0.0.tgz';
const INTEGRITY = `sha512-${'A'.repeat(86)}==`;
const lockOf = (resolution) => `lockfileVersion: '9.0'

importers:

  .: {}

  frontend:
    dependencies:
      left:
        specifier: 1.0.0
        version: 1.0.0
    devDependencies:
      '@scope/pkg':
        specifier: ${URL}
        version: ${URL}

  e2e:
    devDependencies:
      '@scope/pkg':
        specifier: ${URL}
        version: ${URL}

packages:

  '@scope/pkg@${URL}':
    resolution: {${resolution}}
    version: 1.0.0

snapshots:

  '@scope/pkg@${URL}': {}
`;
const LOCK = lockOf(`integrity: ${INTEGRITY}, tarball: ${URL}`);
const STRIPPED = lockOf(`tarball: ${URL}`);

/** A fake install: both workspaces link one store copy of the package, as pnpm does. */
function install(t) {
	const root = mkdtempSync(join(tmpdir(), 'tarball-pins-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const store = join(root, 'node_modules', '.pnpm', 'pkg', 'node_modules', '@scope', 'pkg');
	mkdirSync(join(store, 'dist'), { recursive: true });
	writeFileSync(join(store, 'package.json'), '{"name":"@scope/pkg","version":"1.0.0"}\n');
	writeFileSync(join(store, 'dist', 'index.js'), 'module.exports = 1;\n');
	for (const ws of ['frontend', 'e2e']) {
		mkdirSync(join(root, ws, 'node_modules', '@scope'), { recursive: true });
		symlinkSync(store, join(root, ws, 'node_modules', '@scope', 'pkg'), 'dir');
	}
	return { root, store };
}

test('the lockfile readers find the URL tarball, its importers and its integrity', () => {
	assert.deepEqual(urlTarballImporters(LOCK), [
		{ importer: 'frontend', name: '@scope/pkg', url: URL },
		{ importer: 'e2e', name: '@scope/pkg', url: URL }
	]);
	assert.deepEqual([...lockTarballIntegrity(LOCK)], [[URL, INTEGRITY]]);
	assert.deepEqual([...lockTarballIntegrity(STRIPPED)], [[URL, undefined]]);
	assert.deepEqual(urlTarballImporters(STRIPPED).length, 2);
});

test('an install that matches its pin verifies, with or without the lockfile integrity', (t) => {
	const { root, store } = install(t);
	const pins = { [URL]: { name: '@scope/pkg', integrity: INTEGRITY, tree: treeDigest(store) } };
	for (const lock of [LOCK, STRIPPED]) {
		assert.deepEqual(verifyInstalled(root, lock, pins), { problems: [], verified: ['frontend/node_modules/@scope/pkg', 'e2e/node_modules/@scope/pkg'], skipped: [] });
	}
});

test('a changed, added, removed or renamed file fails the install', (t) => {
	const { root, store } = install(t);
	const pins = { [URL]: { name: '@scope/pkg', integrity: INTEGRITY, tree: treeDigest(store) } };
	const changes = [
		() => writeFileSync(join(store, 'dist', 'index.js'), 'module.exports = 2;\n'),
		() => writeFileSync(join(store, 'dist', 'extra.js'), ''),
		() => rmSync(join(store, 'dist', 'extra.js')),
		() => renameSync(join(store, 'dist', 'index.js'), join(store, 'dist', 'main.js'))
	];
	for (const change of changes) {
		change();
		const { problems, verified } = verifyInstalled(root, STRIPPED, pins);
		assert.deepEqual(verified, []);
		assert.equal(problems.length, 2);
		assert.match(problems[0], /^frontend\/node_modules\/@scope\/pkg: the installed files of https:\/\/cdn\.example\.test\S+ are not the pinned ones/);
		assert.match(problems[0], /pinned tree\s+sha512-/);
	}
});

test('an installed URL tarball with no pin fails; one that is not installed is skipped', (t) => {
	const { root } = install(t);
	const { problems } = verifyInstalled(root, LOCK, {});
	assert.equal(problems.length, 2);
	assert.match(problems[0], /is installed but has no pin/);
	rmSync(join(root, 'e2e'), { recursive: true });
	rmSync(join(root, 'frontend'), { recursive: true });
	assert.deepEqual(verifyInstalled(root, LOCK, {}), { problems: [], verified: [], skipped: ['frontend/node_modules/@scope/pkg', 'e2e/node_modules/@scope/pkg'] });
});

test('--write takes the integrity from the lockfile and refuses one that is missing', (t) => {
	const { root, store } = install(t);
	assert.deepEqual(pinsFromInstall(root, LOCK), { pins: { [URL]: { name: '@scope/pkg', integrity: INTEGRITY, tree: treeDigest(store) } }, problems: [] });
	const stripped = pinsFromInstall(root, STRIPPED);
	assert.deepEqual(stripped.pins, {});
	assert.match(stripped.problems[0], /has no integrity\. Run a plain pnpm install/);
});

test('the CLI exits 1 on a mismatch and 0 on a match (what pnpm install sees)', (t) => {
	const { root, store } = install(t);
	const here = dirname(fileURLToPath(import.meta.url));
	mkdirSync(join(root, 'scripts', 'guards'), { recursive: true });
	writeFileSync(join(root, 'scripts', 'guards', 'tarball_pins.mjs'), readFileSync(join(here, 'tarball_pins.mjs')));
	writeFileSync(join(root, 'pnpm-lock.yaml'), STRIPPED);
	writeFileSync(join(root, PINS_FILE), JSON.stringify({ [URL]: { name: '@scope/pkg', integrity: INTEGRITY, tree: treeDigest(store) } }));
	const run = () => execFileSync(process.execPath, [join(root, 'scripts', 'guards', 'tarball_pins.mjs')], { encoding: 'utf8', stdio: 'pipe' });
	assert.match(run(), /frontend\/node_modules\/@scope\/pkg, e2e\/node_modules\/@scope\/pkg match/);
	writeFileSync(join(store, 'dist', 'index.js'), 'module.exports = "changed";\n');
	assert.throws(run, (err) => err.status === 1 && /are not the pinned ones/.test(err.stderr));
});
