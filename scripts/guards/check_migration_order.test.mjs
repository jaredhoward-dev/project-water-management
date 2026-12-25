import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkOrder, checkUnchanged, explainUnreadable, firstParent } from './check_migration_order.mjs';

const MAIN = ['001_init.sql', '175_delineation.sql', '180_evaporation_reference.sql', '181_evaporation_accepted.sql'];

test('a migration after the base highest passes', () => {
	const { added, problems } = checkOrder(MAIN, [...MAIN, '182_divide_proposal.sql']);
	assert.deepEqual(added, ['182_divide_proposal.sql']);
	assert.deepEqual(problems, []);
});

test('no new migration passes, and so does a branch behind its base', () => {
	assert.deepEqual(checkOrder(MAIN, MAIN).problems, []);
	assert.deepEqual(checkOrder(MAIN, MAIN.slice(0, 2)).problems, []);
});

test('a number reserved before the base moved past it fails, with the rename (the 178 after 181 case)', () => {
	const { problems } = checkOrder(MAIN, [...MAIN, '178_start_proposal.sql']);
	assert.equal(problems.length, 1);
	assert.equal(problems[0].name, '178_start_proposal.sql');
	assert.equal(problems[0].renamed, '182_start_proposal.sql');
	assert.match(problems[0].message, /sorts before 181_evaporation_accepted\.sql/);
	assert.match(problems[0].message, /git mv backend\/migrations\/178_start_proposal\.sql backend\/migrations\/182_start_proposal\.sql/);
});

test('a number the base already uses fails, even when its name sorts after', () => {
	const { problems } = checkOrder(MAIN, [...MAIN, '181_zz_late.sql']);
	assert.equal(problems.length, 1);
	assert.equal(problems[0].renamed, '182_zz_late.sql');
	assert.match(problems[0].message, /shares its number/);
});

test("several late files get consecutive numbers in their order, past the change's good ones", () => {
	const { problems } = checkOrder(MAIN, [...MAIN, '178_a.sql', '179_b.sql', '183_c.sql']);
	assert.deepEqual(
		problems.map((p) => [p.name, p.renamed]),
		[
			['178_a.sql', '184_a.sql'],
			['179_b.sql', '185_b.sql']
		]
	);
});

test('files that are not migrations are ignored, as the runner ignores them', () => {
	assert.deepEqual(checkOrder(MAIN, [...MAIN, 'README.md', '100_notes.txt']).problems, []);
});

test('an empty base accepts anything', () => {
	assert.deepEqual(checkOrder([], ['001_init.sql']).problems, []);
});

const blobs = (pairs) => new Map(pairs);

test('applied migrations with the same contents pass, and so does one the change lacks', () => {
	const base = blobs([['039_api_keys.sql', 'aaa'], ['040_b.sql', 'bbb']]);
	assert.deepEqual(checkUnchanged(base, blobs([['039_api_keys.sql', 'aaa'], ['041_c.sql', 'ccc']]), base, 'backend@0.4.0'), []);
});

test('a released migration edited, even in a comment, fails against the release (039 in #570)', () => {
	const problems = checkUnchanged(blobs([['039_api_keys.sql', 'aaa']]), blobs([['039_api_keys.sql', 'abc']]), blobs([['039_api_keys.sql', 'aaa']]), 'backend@0.4.0');
	assert.equal(problems.length, 1);
	assert.equal(problems[0].name, '039_api_keys.sql');
	assert.match(problems[0].message, /differs from backend@0\.4\.0/);
	assert.match(problems[0].message, /git checkout backend@0\.4\.0 -- backend\/migrations\/039_api_keys\.sql/);
});

test('putting an edited file back as released passes while the base still has the edit', () => {
	assert.deepEqual(checkUnchanged(blobs([['039_api_keys.sql', 'edited']]), blobs([['039_api_keys.sql', 'aaa']]), blobs([['039_api_keys.sql', 'aaa']]), 'backend@0.4.0'), []);
});

test('a migration no release has must match the base', () => {
	const problems = checkUnchanged(blobs([['236_new.sql', 'aaa']]), blobs([['236_new.sql', 'bbb']]), blobs([]), 'backend@0.4.0');
	assert.equal(problems.length, 1);
	assert.match(problems[0].message, /differs from the base/);
	assert.deepEqual(checkUnchanged(blobs([['236_new.sql', 'aaa']]), blobs([['236_new.sql', 'aaa']]), blobs([]), 'backend@0.4.0'), []);
});

test('without a release the base is the reference, and files that are not migrations may change', () => {
	assert.equal(checkUnchanged(blobs([['039_api_keys.sql', 'aaa']]), blobs([['039_api_keys.sql', 'b']])).length, 1);
	assert.deepEqual(checkUnchanged(blobs([['README.md', 'aaa']]), blobs([['README.md', 'bbb']])), []);
});

// ── The base in CI's shallow clone ──────────────────────────────────────────
// Real repositories, since the fault was git's own: a shallow boundary on the
// commit under test (run 48382921436). No network: the "remote" is a file://
// path, which serves depth-limited fetches as GitHub does.

const GUARD = fileURLToPath(new URL('./check_migration_order.mjs', import.meta.url));
// The runner's own variables (and a developer's GIT_DIR) must not leak in.
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|GITHUB_)/.test(k)));
const git = (cwd, ...args) =>
	execFileSync('git', ['-c', 'user.name=guard test', '-c', 'user.email=guard@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
		cwd,
		encoding: 'utf8',
		env: cleanEnv(),
		stdio: ['ignore', 'pipe', 'pipe']
	}).trim();

function addMigration(repo, name) {
	mkdirSync(join(repo, 'backend/migrations'), { recursive: true });
	writeFileSync(join(repo, 'backend/migrations', name), `select '${name}';\n`);
	git(repo, 'add', `backend/migrations/${name}`);
	git(repo, 'commit', '-q', '-m', `add ${name}`);
	return git(repo, 'rev-parse', 'HEAD');
}

/** An origin with three migrations on main, and CI's clone of it (fetch-depth: 2). */
function ciClone(t, [first, second, third] = ['001_init.sql', '002_second.sql', '003_third.sql']) {
	const dir = mkdtempSync(join(tmpdir(), 'check-migrations-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const origin = join(dir, 'origin');
	mkdirSync(origin);
	git(origin, 'init', '-q', '-b', 'main');
	addMigration(origin, first);
	const base = addMigration(origin, second);
	const head = addMigration(origin, third);
	const clone = join(dir, 'ci');
	git(dir, 'clone', '-q', '--depth=2', '--no-tags', pathToFileURL(origin).href, clone);
	return { origin, clone, base, head };
}

const fetchReleaseTags = (clone) => git(clone, 'fetch', '-q', '--no-tags', '--depth=2', 'origin', 'refs/tags/backend@*:refs/tags/backend@*');
const runGuard = (cwd, args = [], env = {}) =>
	spawnSync(process.execPath, [GUARD, ...args], { cwd, encoding: 'utf8', env: { ...cleanEnv(), GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', ...env } });

test('CI finds the base when a release tag sits on the child of the commit under test (run 48382921436)', (t) => {
	const { origin, clone, base, head } = ciClone(t);
	// main moves and is released right after the push under test…
	addMigration(origin, '004_fourth.sql');
	git(origin, 'tag', 'backend@0.31.0');
	// …and the job's depth-2 tag fetch puts the shallow boundary on HEAD.
	fetchReleaseTags(clone);
	assert.equal(git(clone, 'rev-parse', 'HEAD'), head);
	assert.throws(() => git(clone, 'ls-tree', 'HEAD^1:backend/migrations'), /Not a valid object name HEAD\^1:backend\/migrations/, 'the state that failed: HEAD^1 is cut off');
	assert.equal(firstParent('HEAD', clone), base);
	const run = runGuard(clone);
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /003_third\.sql after 002_second\.sql, ok/);
});

test('CI still fails a late migration in that state, against the real base', (t) => {
	const { origin, clone } = ciClone(t, ['001_init.sql', '005_fifth.sql', '003_late.sql']);
	addMigration(origin, '006_sixth.sql');
	git(origin, 'tag', 'backend@0.31.0');
	fetchReleaseTags(clone);
	const run = runGuard(clone);
	assert.equal(run.status, 1, run.stderr);
	assert.match(run.stderr, /::error file=backend\/migrations\/003_late\.sql::003_late\.sql sorts before 005_fifth\.sql, the base's highest/);
});

test('firstParent reads the first of a merge commit\'s parents and nothing from a root commit or its message', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'check-migrations-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	git(dir, 'init', '-q', '-b', 'main');
	writeFileSync(join(dir, 'a'), 'a');
	git(dir, 'add', 'a');
	git(dir, 'commit', '-q', '-m', 'root\n\nparent 0000000000000000000000000000000000000000');
	const root = git(dir, 'rev-parse', 'HEAD');
	assert.equal(firstParent('HEAD', dir), undefined);
	git(dir, 'switch', '-q', '-c', 'pr');
	writeFileSync(join(dir, 'b'), 'b');
	git(dir, 'add', 'b');
	git(dir, 'commit', '-q', '-m', 'pr');
	git(dir, 'switch', '-q', 'main');
	writeFileSync(join(dir, 'c'), 'c');
	git(dir, 'add', 'c');
	git(dir, 'commit', '-q', '-m', 'main moves');
	const mainTip = git(dir, 'rev-parse', 'HEAD');
	// GitHub's merge ref: the base's tip first, the PR's head second.
	git(dir, 'merge', '-q', '--no-ff', '-m', 'merge ref', 'pr');
	assert.equal(firstParent('HEAD', dir), mainTip);
	assert.notEqual(mainTip, root);
});

test('a base that truly is not in the clone fails with the git state and the fix, not a raw git error', (t) => {
	const { clone, head } = ciClone(t);
	const missing = 'ab'.repeat(20);
	const run = runGuard(clone, ['--base', missing], { GITHUB_SHA: head });
	assert.equal(run.status, 2);
	assert.doesNotMatch(run.stderr, /fatal:/);
	assert.match(run.stderr, new RegExp(`can't read the base's migrations: ${missing} is not in this clone`));
	assert.match(run.stderr, new RegExp(`HEAD is ${head}; the clone is shallow; event push; GITHUB_SHA ${head}`));
	assert.match(run.stderr, /fetch-depth: 2/);
});

test('a root commit under test says it has no base', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'check-migrations-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	git(dir, 'init', '-q', '-b', 'main');
	addMigration(dir, '001_init.sql');
	const run = runGuard(dir, [], { GITHUB_EVENT_NAME: 'workflow_dispatch' });
	assert.equal(run.status, 2);
	assert.match(run.stderr, /is a root commit, so it has no base .*event workflow_dispatch.*--base <rev>/);
	assert.doesNotMatch(run.stderr, /fatal:/);
});

test('the diagnosis tells a missing commit from one without migrations, and local from CI', (t) => {
	const { clone } = ciClone(t);
	assert.match(explainUnreadable('the base', 'origin/nowhere', clone, {}), /origin\/nowhere is not in this clone \(HEAD is [0-9a-f]{40}; the clone is shallow\)\. To fix: run git fetch origin/);
	const empty = git(clone, 'commit-tree', '-m', 'empty', git(clone, 'mktree', '--missing'));
	assert.match(explainUnreadable('the base', empty, clone, {}), /is there \(a commit\) but has no backend\/migrations/);
});
