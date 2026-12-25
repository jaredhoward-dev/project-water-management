import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NoBaseError, collectFindings, isPiiColumn, piiColumnsInMigration, resolveBase, sdkDependenciesInDiff, unknownHostsInDiff } from './check_compliance_drift.mjs';

const piiMigration = `--- a/backend/migrations/006_x.sql
+++ b/backend/migrations/006_x.sql
@@ -0,0 +1,6 @@
+create table farm_contact (
+  id uuid primary key,
+  phone_number text,
+  mobile text not null,
+  created_at timestamptz not null default now()
+);
`;

test('a PII-shaped column in a new table is found', () => {
	assert.deepEqual(piiColumnsInMigration(piiMigration), ['mobile', 'phone_number']);
	assert.deepEqual(piiColumnsInMigration('+alter table app_user add column if not exists display_name text;'), ['display_name']);
});

test('PII is matched per snake_case token', () => {
	for (const c of ['email', 'email_verified_at', 'client_ip', 'first_name', 'display_name', 'user_agent', 'home_address']) assert.ok(isPiiColumn(c), c);
	for (const c of ['capacity_m3', 'pipeline', 'name', 'dam_name', 'skip_reason', 'ship_date']) assert.ok(!isPiiColumn(c), c);
});

test('non-PII columns, comments and non-schema diffs stay quiet', () => {
	assert.deepEqual(piiColumnsInMigration('+create table dam (\n+  id uuid,\n+  capacity_m3 numeric\n+);'), []);
	assert.deepEqual(piiColumnsInMigration('+-- email text\n+create table x (id uuid);'), []);
	assert.deepEqual(piiColumnsInMigration('+update app_user set email text;'), [], 'no create/alter table');
	assert.deepEqual(piiColumnsInMigration('-create table x (\n-  email text\n-);'), [], 'removed lines are not additions');
});

test('unknown outbound hosts are found; local, AWS, the site and comments are not', () => {
	const diff = [
		"+const a = 'https://api.segment.io/v1/track';",
		"+const b = 'http://localhost:3001';",
		"+const c = 'https://email.af-south-1.amazonaws.com';",
		"+const d = 'https://water-management.jaredhoward.com/verify';",
		'+// see https://docs.somewhere.io for details',
		" const e = 'https://unchanged.example.net';",
	].join('\n');
	assert.deepEqual(unknownHostsInDiff(diff), ['api.segment.io']);
});

test('SDK dependencies are found; ordinary deps are not', () => {
	const diff = '+    "@sentry/sveltekit": "^9.0.0",\n+    "uplot": "^1.6.0",\n+    "posthog-js": "1.0.0"';
	assert.deepEqual(sdkDependenciesInDiff(diff), ['@sentry/sveltekit', 'posthog-js']);
});

test('collectFindings fires without the companion doc and stays quiet with it', () => {
	const diffs = {
		'backend/migrations/006_x.sql': piiMigration,
		'frontend/src/lib/telemetry.ts': "+fetch('https://api.segment.io/v1/track')",
		'frontend/package.json': '+    "@sentry/sveltekit": "^9.0.0",',
	};
	const diffFor = (f) => diffs[f] ?? '';
	const bare = collectFindings({ files: Object.keys(diffs), diffFor });
	assert.deepEqual(bare.map((f) => f.rule), ['pii-column', 'outbound-host', 'sdk-dependency']);

	const withDocs = collectFindings({ files: [...Object.keys(diffs), 'docs/data-model.md', 'docs/security.md'], diffFor });
	assert.deepEqual(withDocs, []);
});

test('tests and non-source files are ignored', () => {
	const f = collectFindings({
		files: ['backend/src/mail/transport.test.ts', 'docs/api.md'],
		diffFor: () => "+const x = 'https://api.segment.io'",
	});
	assert.deepEqual(f, []);
});

// ── The base, in the clones CI really has ───────────────────────────────────
// Real repositories (the faults are git's own answers in a shallow clone); the
// "remote" is a file:// path, which serves depth-limited fetches as GitHub does.

const DETECTOR = fileURLToPath(new URL('./check_compliance_drift.mjs', import.meta.url));
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|GITHUB_|BASE_SHA$|COMPLIANCE_)/.test(k)));
const git = (cwd, ...args) =>
	execFileSync('git', ['-c', 'user.name=guard test', '-c', 'user.email=guard@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
		cwd,
		encoding: 'utf8',
		env: cleanEnv(),
		stdio: ['ignore', 'pipe', 'pipe']
	}).trim();

/** An origin whose main has four commits; the third adds a PII migration with no doc change. */
function origin(t) {
	const dir = mkdtempSync(join(tmpdir(), 'compliance-base-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repo = join(dir, 'origin');
	mkdirSync(join(repo, 'backend/migrations'), { recursive: true });
	git(repo, 'init', '-q', '-b', 'main');
	const commit = (file, text) => {
		writeFileSync(join(repo, file), text);
		git(repo, 'add', file);
		git(repo, 'commit', '-q', '-m', `add ${file}`);
		return git(repo, 'rev-parse', 'HEAD');
	};
	const a = commit('README.md', 'one\n');
	const b = commit('backend/migrations/001_init.sql', 'create table dam (id uuid);\n');
	const c = commit('backend/migrations/002_contact.sql', 'create table farm_contact (\n  id uuid,\n  phone_number text\n);\n');
	const d = commit('README.md', 'two\n');
	return { dir, repo, url: pathToFileURL(repo).href, a, b, c, d, commit };
}
const clone = (o, name, ...args) => {
	git(o.dir, 'clone', '-q', ...args, o.url, name);
	return join(o.dir, name);
};
const CI = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push' };
const detect = (cwd, env) => spawnSync(process.execPath, [DETECTOR], { cwd, encoding: 'utf8', env: { ...cleanEnv(), ...env } });

test('the base is the merge-base with BASE_SHA, and with origin/main without one', (t) => {
	const o = origin(t);
	const full = clone(o, 'full');
	assert.deepEqual(resolveBase(full, { ...CI, BASE_SHA: o.b }), { base: o.b, note: undefined });
	// A branch off b, with main since moved on: the base is where it left main.
	git(full, 'switch', '-q', '-c', 'work', o.b);
	writeFileSync(join(full, 'x.txt'), 'x\n');
	git(full, 'add', 'x.txt');
	git(full, 'commit', '-q', '-m', 'work');
	assert.equal(resolveBase(full, {}).base, o.b);
	assert.equal(resolveBase(full, { BASE_SHA: o.d }).base, o.b);
	// Positive control for the detector on a found base: the PII migration is seen.
	git(full, 'switch', '-q', 'main');
	const run = detect(full, { ...CI, BASE_SHA: o.b });
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /\[pii-column\]/);
	assert.match(run.stdout, /1 compliance-drift finding\(s\) across 2 changed files/);
});

test('a push whose before is missing diffs HEAD against its first parent, not against itself', (t) => {
	const o = origin(t);
	// Reproduce: origin/main is HEAD, so the old fallback (merge-base HEAD
	// origin/main) was HEAD and the detector reported "No compliance drift
	// across 0 changed files" for whatever the push held.
	const gone = 'a'.repeat(40);
	git(o.repo, 'reset', '-q', '--hard', o.c);
	const full = clone(o, 'full');
	assert.equal(git(full, 'merge-base', 'HEAD', 'origin/main'), o.c);
	const got = resolveBase(full, { ...CI, BASE_SHA: gone });
	assert.equal(got.base, o.b);
	assert.match(got.note, new RegExp(`BASE_SHA ${gone} is not in this clone; HEAD is already part of origin/main; diffing against HEAD's first parent ${o.b}`));
	const run = detect(full, { ...CI, BASE_SHA: gone });
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /::notice::BASE_SHA a+ is not in this clone/);
	assert.match(run.stdout, /\[pii-column\]/);
	// An all-zero before (a new branch) is the same case.
	assert.equal(resolveBase(full, { ...CI, BASE_SHA: '0'.repeat(40) }).base, o.b);
	// Locally there is nothing committed to compare, and it says so.
	assert.match(resolveBase(full, {}).note, /HEAD is already part of origin\/main, so there is nothing committed to compare/);
});

test("a shallow boundary moved onto HEAD still gives the base when it is HEAD's recorded parent", (t) => {
	const o = origin(t);
	git(o.repo, 'reset', '-q', '--hard', o.c);
	const shallow = clone(o, 'shallow', '--depth=2');
	// A release tagged on HEAD and fetched at depth 1 marks HEAD shallow (the
	// state of run 48382921436): its parent b is in the clone but unreachable.
	git(o.repo, 'tag', 'backend@1.0.0', o.c);
	git(shallow, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', 'refs/tags/backend@*:refs/tags/backend@*');
	assert.throws(() => git(shallow, 'rev-parse', '--verify', 'HEAD^1'));
	assert.throws(() => git(shallow, 'merge-base', 'HEAD', o.b));
	assert.deepEqual(resolveBase(shallow, { ...CI, BASE_SHA: o.b }), { base: o.b, note: undefined });
	const run = detect(shallow, { ...CI, BASE_SHA: o.b });
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /\[pii-column\]/);
});

test('no common ancestor in a shallow clone is exit 2 with the state and the fix, never "no drift"', (t) => {
	const o = origin(t);
	// Depth 1 at d, then the PR base a fetched alone: both commits are here,
	// the history that joins them is not.
	git(o.repo, 'branch', 'base', o.a);
	const shallow = clone(o, 'shallow', '--depth=1');
	git(shallow, 'fetch', '-q', '--depth=1', 'origin', 'refs/heads/base');
	assert.throws(() => resolveBase(shallow, { ...CI, BASE_SHA: o.a }), (e) => e instanceof NoBaseError && new RegExp(`git finds no common ancestor of HEAD and BASE_SHA ${o.a}`).test(e.message));
	const run = detect(shallow, { ...CI, GITHUB_EVENT_NAME: 'pull_request', BASE_SHA: o.a });
	assert.equal(run.status, 2);
	assert.match(run.stderr, new RegExp(`^::error::check:compliance: git finds no common ancestor of HEAD and BASE_SHA ${o.a} \\(${o.a}\\), so what HEAD changed can't be worked out \\(HEAD is ${o.d}; the clone is shallow; event pull_request\\)\\. A shallow clone hides the history that joins them\\. To fix: the checkout needs fetch-depth: 0`));
	assert.doesNotMatch(run.stdout, /No compliance drift/);
	// A depth-1 clone whose base is missing has no parent to fall back to either.
	const one = clone(o, 'one', '--depth=1');
	assert.throws(() => resolveBase(one, { ...CI, BASE_SHA: 'b'.repeat(40) }), (e) => e instanceof NoBaseError && new RegExp(`HEAD's parent ${o.c} is not in this clone \\(HEAD is ${o.d}; the clone is shallow; event push\\)`).test(e.message));
});

test('no base at all is an error naming the fix, locally and in CI', (t) => {
	const o = origin(t);
	const full = clone(o, 'full');
	git(full, 'remote', 'remove', 'origin');
	assert.throws(() => resolveBase(full, {}), (e) => e instanceof NoBaseError && /there is no origin\/main here, so there is no base to diff against .*To fix: run git fetch origin/.test(e.message));
	// CI still has the commit's own parent.
	assert.equal(resolveBase(full, CI).base, o.c);
	const run = detect(full, {});
	assert.equal(run.status, 2);
	assert.match(run.stderr, /^check:compliance: there is no origin\/main here/);
});
