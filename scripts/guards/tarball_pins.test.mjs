import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isStoreDirOf, lockTarballIntegrity, lockTarballPackages, pinsFromInstall, PINS_FILE, recordedInstall, treeDigest, urlTarballImporters, verifyInstalled } from './tarball_pins.mjs';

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

// The virtual store directory pnpm gives `@scope/pkg@${URL}`.
const STORE_DIR = '@scope+pkg@https+++cdn.example.test+pkg-1.0.0+pkg-1.0.0.tgz';
const STORE_WHERE = `node_modules/.pnpm/${STORE_DIR}/node_modules/@scope/pkg`;
const LINKS = ['frontend/node_modules/@scope/pkg', 'e2e/node_modules/@scope/pkg'];

/** A fake install: both workspaces link one store copy of the package, as pnpm does. */
function install(t) {
	const root = mkdtempSync(join(tmpdir(), 'tarball-pins-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const store = join(root, 'node_modules', '.pnpm', STORE_DIR, 'node_modules', '@scope', 'pkg');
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
		assert.deepEqual(verifyInstalled(root, lock, pins), { problems: [], verified: LINKS, skipped: [], notInstalled: [] });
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

test('an installed URL tarball with no pin fails', (t) => {
	const { root } = install(t);
	const { problems } = verifyInstalled(root, LOCK, {});
	assert.equal(problems.length, 2);
	assert.match(problems[0], /is installed but has no pin/);
});

/** pnpm's own record of an install (node_modules/.pnpm/lock.yaml), as text. */
function record(root, lock) {
	mkdirSync(join(root, 'node_modules', '.pnpm'), { recursive: true });
	writeFileSync(join(root, 'node_modules', '.pnpm', 'lock.yaml'), lock);
}
// What `pnpm install --filter <another workspace>` records on a new checkout (pnpm 10.34.10): every workspace keeps its importer entry, the tarball has no package entry.
const FILTERED = LOCK.replace(/ {2}'@scope\/pkg@[^\n]*\n( {4}[^\n]*\n)*/g, '');
// The lockfile cut down as pnpm records a filtered or --prod install: no workspace names the tarball and no package entry is left.
const WITHOUT = LOCK.replace(/ {4}devDependencies:\n {6}'@scope\/pkg':\n.*\n.*\n/g, '').replace(/ {2}'@scope\/pkg@[^\n]*\n( {4}[^\n]*\n)*/g, '');

test('a workspace URL dependency with no package entry in the lockfile is still checked', (t) => {
	const { root, store } = install(t);
	assert.deepEqual(lockTarballPackages(FILTERED), [{ key: `@scope/pkg@${URL}`, name: '@scope/pkg', url: URL }]);
	assert.deepEqual(verifyInstalled(root, FILTERED, { [URL]: { name: '@scope/pkg', integrity: INTEGRITY, tree: treeDigest(store) } }).verified, LINKS);
	assert.equal(verifyInstalled(root, FILTERED, {}).problems.length, 2);
});

test('the cut-down lockfile fixture names no URL tarball', () => {
	assert.deepEqual(urlTarballImporters(WITHOUT), []);
	assert.deepEqual(lockTarballPackages(WITHOUT), []);
	assert.match(WITHOUT, /left:/);
});

test('a tarball this install left out passes, and says so in one line', (t) => {
	const { root, store } = install(t);
	const pins = { [URL]: { name: '@scope/pkg', integrity: INTEGRITY, tree: treeDigest(store) } };
	// A filtered or --prod install: the workspaces have node_modules, without the dev dependency, and pnpm pruned the store copy.
	for (const link of LINKS) unlinkSync(join(root, link));
	rmSync(join(root, 'node_modules', '.pnpm', STORE_DIR), { recursive: true });
	record(root, WITHOUT);
	const left = verifyInstalled(root, LOCK, pins);
	assert.deepEqual({ ...left, notInstalled: left.notInstalled.length }, { problems: [], verified: [], skipped: LINKS, notInstalled: 1 });
	assert.match(left.notInstalled[0], /^@scope\/pkg \(https:\/\/cdn\.example\.test\S+\) is not installed, so there is nothing to check: this install left out frontend and e2e, the only workspaces that use it\.$/);
	// Before any install (a new worktree) there is no node_modules at all.
	rmSync(join(root, 'node_modules'), { recursive: true });
	const fresh = verifyInstalled(root, LOCK, pins);
	assert.deepEqual(fresh.problems, []);
	assert.match(fresh.notInstalled[0], /nothing is installed yet: run pnpm install\.$/);
});

test('one workspace left out: the other is still verified, and still fails when wrong', (t) => {
	const { root, store } = install(t);
	const pins = { [URL]: { name: '@scope/pkg', integrity: INTEGRITY, tree: treeDigest(store) } };
	unlinkSync(join(root, LINKS[1]));
	record(root, LOCK);
	assert.deepEqual(verifyInstalled(root, LOCK, pins), { problems: [], verified: [LINKS[0]], skipped: [LINKS[1]], notInstalled: [] });
	writeFileSync(join(store, 'dist', 'index.js'), 'module.exports = 2;\n');
	assert.match(verifyInstalled(root, LOCK, pins).problems[0], /^frontend\/node_modules\/@scope\/pkg: the installed files .* are not the pinned ones/);
});

test('a store copy no workspace links is still checked: present and wrong never passes', (t) => {
	const { root, store } = install(t);
	const pins = { [URL]: { name: '@scope/pkg', integrity: INTEGRITY, tree: treeDigest(store) } };
	// A filtered install over a full one: the links are gone, the store copy stays, pnpm's record no longer names it.
	for (const link of LINKS) unlinkSync(join(root, link));
	record(root, WITHOUT);
	assert.deepEqual(verifyInstalled(root, LOCK, pins), { problems: [], verified: [STORE_WHERE], skipped: LINKS, notInstalled: [] });
	writeFileSync(join(store, 'dist', 'index.js'), 'module.exports = 2;\n');
	const { problems, verified, notInstalled } = verifyInstalled(root, LOCK, pins);
	assert.deepEqual([verified, notInstalled], [[], []]);
	assert.equal(problems.length, 1);
	assert.ok(problems[0].startsWith(`${STORE_WHERE}: the installed files of ${URL} are not the pinned ones`));
	assert.match(verifyInstalled(root, LOCK, {}).problems[0], /is installed but has no pin/);
});

// A URL tarball only another package depends on: no importer names it.
const TRANSITIVE_URL = 'https://cdn.example.test/deep-2.0.0/deep-2.0.0.tgz';
const TRANSITIVE_LOCK = `lockfileVersion: '9.0'

importers:

  backend:
    dependencies:
      left:
        specifier: 1.0.0
        version: 1.0.0

packages:

  deep@${TRANSITIVE_URL}:
    resolution: {integrity: ${INTEGRITY}, tarball: ${TRANSITIVE_URL}}
    version: 2.0.0

  left@1.0.0:
    resolution: {integrity: ${INTEGRITY}}

snapshots:

  deep@${TRANSITIVE_URL}: {}

  left@1.0.0:
    dependencies:
      deep: ${TRANSITIVE_URL}
`;
const TRANSITIVE_DIR = 'deep@https+++cdn.example.test+deep-2.0.0+deep-2.0.0.tgz';
const TRANSITIVE_WHERE = `node_modules/.pnpm/${TRANSITIVE_DIR}/node_modules/deep`;

function installTransitive(t) {
	const root = mkdtempSync(join(tmpdir(), 'tarball-pins-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const store = join(root, TRANSITIVE_WHERE);
	mkdirSync(store, { recursive: true });
	writeFileSync(join(store, 'package.json'), '{"name":"deep","version":"2.0.0"}\n');
	writeFileSync(join(store, 'index.js'), 'module.exports = 1;\n');
	return { root, store };
}

test('a transitive URL tarball is found through the virtual store', (t) => {
	const { root, store } = installTransitive(t);
	assert.deepEqual(urlTarballImporters(TRANSITIVE_LOCK), []);
	assert.deepEqual(lockTarballPackages(TRANSITIVE_LOCK), [{ key: `deep@${TRANSITIVE_URL}`, name: 'deep', url: TRANSITIVE_URL }]);
	const pins = { [TRANSITIVE_URL]: { name: 'deep', integrity: INTEGRITY, tree: treeDigest(store) } };
	record(root, TRANSITIVE_LOCK);
	assert.deepEqual(verifyInstalled(root, TRANSITIVE_LOCK, pins), { problems: [], verified: [TRANSITIVE_WHERE], skipped: [], notInstalled: [] });
	assert.deepEqual(pinsFromInstall(root, TRANSITIVE_LOCK), { pins, problems: [] });
	assert.match(verifyInstalled(root, TRANSITIVE_LOCK, {}).problems[0], /is installed but has no pin/);
	writeFileSync(join(store, 'index.js'), 'module.exports = 2;\n');
	const wrong = verifyInstalled(root, TRANSITIVE_LOCK, pins);
	assert.deepEqual(wrong.verified, []);
	assert.ok(wrong.problems[0].startsWith(`${TRANSITIVE_WHERE}: the installed files of ${TRANSITIVE_URL} are not the pinned ones`));
});

test('a transitive URL tarball that is not installed: a pass when the install left it out, a failure when pnpm recorded it', (t) => {
	const { root, store } = installTransitive(t);
	const pins = { [TRANSITIVE_URL]: { name: 'deep', integrity: INTEGRITY, tree: treeDigest(store) } };
	rmSync(join(root, 'node_modules', '.pnpm', TRANSITIVE_DIR), { recursive: true });
	record(root, "lockfileVersion: '9.0'\n\nimporters:\n\n  frontend: {}\n");
	const left = verifyInstalled(root, TRANSITIVE_LOCK, pins);
	assert.deepEqual(left.problems, []);
	assert.match(left.notInstalled[0], /^deep \(\S+\) is not installed, so there is nothing to check: this install left out the packages that depend on it\.$/);
	record(root, TRANSITIVE_LOCK);
	const { problems, notInstalled } = verifyInstalled(root, TRANSITIVE_LOCK, pins);
	assert.deepEqual(notInstalled, []);
	assert.equal(problems.length, 1);
	assert.match(problems[0], /^deep: pnpm recorded https:\S+ as installed \(node_modules\/\.pnpm\/lock\.yaml\) but no copy of it is under node_modules, so it can't be checked .* Run pnpm install --frozen-lockfile again/);
});

test('a copy that should be there and cannot be read fails, with what to run', (t) => {
	// A dangling workspace link: the store copy it pointed at is gone.
	const dangling = install(t);
	const pins = { [URL]: { name: '@scope/pkg', integrity: INTEGRITY, tree: treeDigest(dangling.store) } };
	rmSync(join(dangling.root, 'node_modules', '.pnpm', STORE_DIR), { recursive: true });
	const a = verifyInstalled(dangling.root, LOCK, pins);
	assert.deepEqual([a.verified, a.notInstalled, a.problems.length], [[], [], 2]);
	assert.match(a.problems[0], /^frontend\/node_modules\/@scope\/pkg: https:\S+ is linked here but its files are missing .* Run pnpm install --frozen-lockfile again/);

	// A store directory with nothing in it (an interrupted install).
	const empty = install(t);
	rmSync(empty.store, { recursive: true });
	for (const link of LINKS) unlinkSync(join(empty.root, link));
	const b = verifyInstalled(empty.root, LOCK, pins);
	assert.deepEqual([b.verified, b.notInstalled, b.problems.length], [[], [], 1]);
	assert.ok(b.problems[0].startsWith(`${STORE_WHERE}: ${URL} is linked here but its files are missing`));

	// pnpm recorded the tarball as installed, and no copy of it is anywhere on disk.
	const missing = install(t);
	for (const link of LINKS) unlinkSync(join(missing.root, link));
	rmSync(join(missing.root, 'node_modules', '.pnpm', STORE_DIR), { recursive: true });
	record(missing.root, LOCK);
	const c = verifyInstalled(missing.root, LOCK, pins);
	assert.deepEqual([c.verified, c.notInstalled, c.skipped], [[], [], LINKS]);
	assert.equal(c.problems.length, 1);
	assert.match(c.problems[0], /^@scope\/pkg: pnpm recorded https:\S+ as installed \(node_modules\/\.pnpm\/lock\.yaml\) but no copy of it is under node_modules, so it can't be checked .* Run pnpm install --frozen-lockfile again/);
});

test('recordedInstall reads the packages pnpm installed, not the importers, and is null before any install', (t) => {
	const { root, store } = install(t);
	assert.equal(recordedInstall(root), null);
	record(root, LOCK);
	assert.deepEqual([...recordedInstall(root)], [URL]);
	record(root, WITHOUT);
	assert.equal(recordedInstall(root).size, 0);
	assert.equal(urlTarballImporters(FILTERED).length, 2);
	record(root, FILTERED);
	assert.equal(recordedInstall(root).size, 0);
	// So a filtered install on a new checkout passes, saying so.
	const pins = { [URL]: { name: '@scope/pkg', integrity: INTEGRITY, tree: treeDigest(store) } };
	for (const link of LINKS) unlinkSync(join(root, link));
	rmSync(join(root, 'node_modules', '.pnpm', STORE_DIR), { recursive: true });
	const { problems, notInstalled } = verifyInstalled(root, LOCK, pins);
	assert.deepEqual(problems, []);
	assert.equal(notInstalled.length, 1);
});

test('the virtual store directory of a lockfile key, plain, with peers and hashed', () => {
	assert.ok(isStoreDirOf(`@scope/pkg@${URL}`, STORE_DIR));
	assert.ok(isStoreDirOf(`@scope/pkg@${URL}`, `${STORE_DIR}_react@19.0.0`));
	assert.ok(!isStoreDirOf(`@scope/pkg@${URL}`, `${STORE_DIR.replace('1.0.0.tgz', '1.0.1.tgz')}`));
	assert.ok(!isStoreDirOf(`@scope/pkg@${URL}`, 'pkg@1.0.0'));
	// A capital letter or more than 120 characters: pnpm keeps 87 and appends a hash.
	const long = `pkg@https://cdn.example.test/${'a'.repeat(120)}/pkg.tgz`;
	const longDir = `${long.replace(/[/:]/g, '+').slice(0, 87)}_0123456789abcdef0123456789abcdef`;
	assert.ok(isStoreDirOf(long, longDir));
	assert.ok(isStoreDirOf('pkg@https://cdn.example.test/Pkg-1.0.0.tgz', 'pkg@https+++cdn.example.test+Pkg-1.0.0.tgz_0123456789abcdef0123456789abcdef'));
	assert.ok(!isStoreDirOf(`@scope/pkg@${URL}`, `${STORE_DIR.slice(0, 20)}_0123456789abcdef0123456789abcdef`));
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
	// Left out of the install: exit 0 and one line that says so, never silence.
	rmSync(join(root, 'frontend'), { recursive: true });
	rmSync(join(root, 'e2e'), { recursive: true });
	rmSync(join(root, 'node_modules', '.pnpm', STORE_DIR), { recursive: true });
	assert.match(run(), /^URL tarball pins: @scope\/pkg \(\S+\) is not installed, so there is nothing to check: this install left out frontend and e2e, the only workspaces that use it\.\n$/);
	// Recorded as installed and gone: exit 1.
	mkdirSync(join(root, 'node_modules', '.pnpm'), { recursive: true });
	writeFileSync(join(root, 'node_modules', '.pnpm', 'lock.yaml'), LOCK);
	assert.throws(run, (err) => err.status === 1 && /pnpm recorded .* as installed/.test(err.stderr));
});
