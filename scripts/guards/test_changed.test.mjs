// scripts/test-changed.mjs (pnpm test:changed) must say when it can't find its
// base, not test "nothing": it once fell back to HEAD (only the uncommitted
// changes) whenever git had no merge-base with origin/main, as in a shallow
// clone or one without that remote (docs/testing.md § Git history in CI).
// These cases stop before it would run pnpm.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../test-changed.mjs', import.meta.url));
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|GITHUB_)/.test(k)));
const git = (cwd, ...args) =>
	execFileSync('git', ['-c', 'user.name=guard test', '-c', 'user.email=guard@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const run = (cwd, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', env: cleanEnv() });

function origin(t) {
	const dir = mkdtempSync(join(tmpdir(), 'test-changed-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repo = join(dir, 'origin');
	git(dir, 'init', '-q', '-b', 'main', 'origin');
	for (const n of ['one', 'two', 'three']) {
		writeFileSync(join(repo, 'README.md'), `${n}\n`);
		git(repo, 'add', 'README.md');
		git(repo, 'commit', '-q', '-m', n);
	}
	return { dir, repo, url: pathToFileURL(repo).href };
}

test('no origin/main: exit 2 with the fix, not "nothing changed"', (t) => {
	const o = origin(t);
	const r = run(o.repo);
	assert.equal(r.status, 2);
	assert.match(r.stderr, /^test:changed: git finds no merge-base of HEAD and origin\/main, so the changed files can't be listed\. Run git fetch origin, or name the base/);
	assert.doesNotMatch(r.stdout, /nothing changed/);
});

test('a shallow clone with no path to origin/main: exit 2, and it says the clone is shallow', (t) => {
	const o = origin(t);
	git(o.dir, 'clone', '-q', '--depth=1', o.url, 'shallow');
	const shallow = join(o.dir, 'shallow');
	// A commit on top, then main moves on at the origin and is fetched at depth 1.
	writeFileSync(join(shallow, 'x.txt'), 'x\n');
	git(shallow, 'add', 'x.txt');
	git(shallow, 'commit', '-q', '-m', 'work');
	writeFileSync(join(o.repo, 'README.md'), 'four\n');
	git(o.repo, 'commit', '-q', '-am', 'four');
	git(shallow, 'fetch', '-q', '--depth=1', 'origin', 'main');
	const r = run(shallow);
	assert.equal(r.status, 2);
	assert.match(r.stderr, /no merge-base of HEAD and origin\/main \(this clone is shallow\).*Run git fetch origin --unshallow/);
});

test('a base git cannot read, or none after --base: exit 2', (t) => {
	const o = origin(t);
	const bad = run(o.repo, '--base', 'no-such-rev');
	assert.equal(bad.status, 2);
	assert.match(bad.stderr, /^test:changed: git can't diff against no-such-rev: /);
	const none = run(o.repo, '--base');
	assert.equal(none.status, 2);
	assert.match(none.stderr, /--base needs a revision/);
});

test('with a base and no changes it still says so (positive control)', (t) => {
	const o = origin(t);
	const r = run(o.repo, '--base', 'HEAD');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /test:changed: nothing changed since HEAD\./);
});
