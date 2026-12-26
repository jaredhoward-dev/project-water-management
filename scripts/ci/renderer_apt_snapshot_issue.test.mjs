// renderer-apt-snapshot.yml's step (scripts/ci/renderer_apt_snapshot_issue.mjs),
// run as the job runs it, against a fake `gh` on PATH that answers from a
// state file and records every call. No network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { DOCKERFILE } from '../guards/renderer_apt_snapshot.mjs';
import { LABEL, issueTitle } from './renderer_apt_snapshot_issue.mjs';

const SCRIPT = new URL('./renderer_apt_snapshot_issue.mjs', import.meta.url).pathname;
const SNAPSHOT = '20260601T000000Z';
const dockerfile = (/** @type {string} */ snapshot) => `FROM base AS deps\nARG APT_SNAPSHOT=${snapshot}\nRUN build\n`;
// 2026-06-01 + 90 days is 2026-08-30: the last fresh day.
const FRESH = '2026-08-30';
const STALE = '2026-09-29';

const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'));
const at = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const call = { args, token: process.env.GH_TOKEN !== undefined };
if (at('--body-file')) call.body = fs.readFileSync(at('--body-file'), 'utf8');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(call) + '\\n');
const line = args.slice(0, 2).join(' ');
if ((state.failOn ?? []).includes(line)) {
	console.error('fake failure of \`gh ' + line + '\`');
	process.exit(1);
}
if (line === 'issue list') process.stdout.write(state.openIssue ? state.openIssue + '\\n' : '');
else if (line === 'issue create') process.stdout.write('https://github.com/example/repo/issues/77\\n');
`;

/**
 * @param {{ dockerfile?: string | null, openIssue?: number, failOn?: string[] }} state
 * @param {Record<string, string>} [env]
 */
function run(state, env = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'apt-snapshot-issue-'));
	const bin = join(dir, 'bin');
	mkdirSync(bin);
	writeFileSync(join(bin, 'gh'), FAKE);
	chmodSync(join(bin, 'gh'), 0o755);
	if (state.dockerfile !== null) {
		mkdirSync(join(dir, dirname(DOCKERFILE)), { recursive: true });
		writeFileSync(join(dir, DOCKERFILE), state.dockerfile ?? dockerfile(SNAPSHOT));
	}
	writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
	const r = spawnSync(process.execPath, [SCRIPT], {
		cwd: dir,
		encoding: 'utf8',
		env: {
			// Only the fake and node, so a real gh can never answer.
			PATH: `${bin}:${dirname(process.execPath)}`,
			TMPDIR: dir,
			FAKE_STATE: join(dir, 'state.json'),
			FAKE_LOG: join(dir, 'calls.jsonl'),
			REPO: 'example/repo',
			GH_TOKEN: 'fake-token-not-a-secret',
			RUN_URL: 'https://github.com/example/repo/actions/runs/1',
			TODAY: STALE,
			...env
		}
	});
	const log = join(dir, 'calls.jsonl');
	/** @type {{ args: string[], token: boolean, body?: string }[]} */
	const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
	const lines = calls.map((c) => c.args.slice(0, 2).join(' '));
	const find = (/** @type {string} */ line) => calls.filter((c) => c.args.slice(0, 2).join(' ') === line);
	const titleOf = (/** @type {{ args: string[] }} */ c) => c.args[c.args.indexOf('--title') + 1];
	return { ...r, calls, lines, find, titleOf };
}

test('stale, no issue: one is opened under the label, with the age in the title and the bump procedure in the text', () => {
	const r = run({});
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.lines, ['issue list', 'label create', 'issue create']);
	const label = r.find('label create')[0];
	assert.deepEqual(label.args.slice(2), [LABEL, '--repo', 'example/repo', '--color', 'FBCA04', '--description', "The renderer image's apt snapshot is over 90 days old"]);
	const create = r.find('issue create')[0];
	assert.equal(create.args[create.args.indexOf('--label') + 1], LABEL);
	assert.equal(r.titleOf(create), "Move the renderer image's apt snapshot (120 days old)");
	assert.equal(r.titleOf(create), issueTitle({ age: 120 }));
	const body = create.body ?? '';
	assert.match(body, /\*\*120 days old\*\* \(`APT_SNAPSHOT=20260601T000000Z`/);
	assert.match(body, /pnpm gen:renderer-apt/);
	assert.match(r.stdout, /^::warning::.*issue opened \(label renderer-apt-snapshot\)\.$/m);
});

test('stale with the issue open: its title and text are replaced and a comment added, never a second issue', () => {
	const r = run({ openIssue: 9 });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.lines, ['issue list', 'issue edit', 'issue comment']);
	const edit = r.find('issue edit')[0];
	assert.equal(edit.args[2], '9');
	assert.equal(r.titleOf(edit), "Move the renderer image's apt snapshot (120 days old)");
	assert.match(edit.body ?? '', /\*\*120 days old\*\*/);
	const comment = r.find('issue comment')[0];
	assert.equal(comment.args[2], '9');
	assert.equal(comment.body, 'Still stale as of 2026-09-29: APT_SNAPSHOT=20260601T000000Z is 120 days old ([run](https://github.com/example/repo/actions/runs/1)).');
	assert.equal(r.find('issue create').length, 0);
});

test('fresh with the issue open: it is closed, naming the snapshot and its age', () => {
	const r = run({ openIssue: 9, dockerfile: dockerfile('20260920T000000Z') });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.lines, ['issue list', 'issue close']);
	assert.deepEqual(r.find('issue close')[0].args.slice(2, 5), ['9', '--comment', 'APT_SNAPSHOT=20260920T000000Z is 9 days old as of 2026-09-29; closing automatically.']);
});

test('fresh, no issue: nothing written, green', () => {
	const r = run({}, { TODAY: FRESH });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.lines, ['issue list']);
	assert.match(r.stdout, /90 days old \(limit 90\)\.$/m);
});

test('the limit is past 90 days, not at it, and MAX_DAYS moves it', () => {
	assert.deepEqual(run({}, { TODAY: FRESH }).lines, ['issue list']);
	assert.deepEqual(run({}, { TODAY: '2026-08-31' }).lines, ['issue list', 'label create', 'issue create']);
	assert.deepEqual(run({}, { TODAY: FRESH, MAX_DAYS: '30' }).lines, ['issue list', 'label create', 'issue create']);
});

test('every gh call names the repository, and gh has the token', () => {
	const r = run({ openIssue: 9 });
	for (const c of r.calls) {
		assert.equal(c.args[c.args.indexOf('--repo') + 1], 'example/repo');
		assert.ok(c.token);
	}
});

test('no readable snapshot: red, reported in the issue, and never read as fresh', () => {
	for (const text of ['FROM base\n', dockerfile('20260231T000000Z'), null]) {
		const r = run({ dockerfile: text, openIssue: 9 });
		assert.equal(r.status, 1);
		assert.match(r.stderr, /::error::renderer apt snapshot: `backend\/renderer\.Dockerfile`'s snapshot could not be read/);
		assert.deepEqual(r.lines, ['issue list', 'issue comment']);
		assert.equal(r.find('issue close').length, 0);
		assert.match(r.find('issue comment')[0].body ?? '', /failed on 2026-09-29/);
	}
	const none = run({ dockerfile: 'FROM base\n' });
	assert.deepEqual(none.lines, ['issue list', 'label create', 'issue create']);
	assert.equal(none.titleOf(none.find('issue create')[0]), 'The renderer apt snapshot age check failed');
});

test('a nonsense MAX_DAYS is a failure, not a pass', () => {
	const r = run({}, { MAX_DAYS: 'ninety' });
	assert.equal(r.status, 1);
	assert.equal(r.find('issue close').length, 0);
});

test('API failure while reading the issue: red, and no issue opened blind', () => {
	const r = run({ failOn: ['issue list'] });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /::error::renderer apt snapshot: `gh issue list` failed/);
	assert.match(r.stderr, /::error::and the issue could not be written/);
	assert.equal(r.find('issue create').length, 0);
});

test('API failure while writing: red, and the failure is written to the open issue as a comment', () => {
	const r = run({ openIssue: 9, failOn: ['issue edit'] });
	assert.equal(r.status, 1);
	assert.deepEqual(r.lines, ['issue list', 'issue edit', 'issue list', 'issue comment']);
	assert.match(r.find('issue comment')[0].body ?? '', /failed on 2026-09-29: `gh issue edit` failed/);
});

test('REPO must be owner/name, and TODAY a date', () => {
	for (const env of [{ REPO: 'example/repo --flag' }, { TODAY: 'tomorrow' }]) {
		const r = run({}, env);
		assert.equal(r.status, 2);
		assert.equal(r.calls.length, 0);
	}
});
