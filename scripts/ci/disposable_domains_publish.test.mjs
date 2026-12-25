// disposable-domains.yml's publish step (scripts/ci/disposable_domains_publish.mjs),
// run as the step runs it, against a fake `gh` and `git` on PATH that answer
// from a state file and record every call. No network, no real repository.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { FILE, branchFor, commitMarker, declinedIn, failureBody, failureReason, listOf, pullRequestLink } from './disposable_domains_publish.mjs';

const SCRIPT = new URL('./disposable_domains_publish.mjs', import.meta.url).pathname;
const COMMIT = 'ab12cd3' + '0'.repeat(33);
const BRANCH = 'chore/disposable-domains-ab12cd3';
const TOKEN = 'fake-token-not-a-secret';

const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const cmd = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'));
const at = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const call = { cmd, args, auth: process.env.GIT_CONFIG_VALUE_0 !== undefined };
if (at('--body-file')) call.body = fs.readFileSync(at('--body-file'), 'utf8');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(call) + '\\n');
const line = cmd + ' ' + args.slice(0, 2).join(' ');
if (state.failOn && line.startsWith(state.failOn)) {
	console.error('fake failure of \`' + line + '\`');
	process.exit(1);
}
const out = (v) => process.stdout.write(v === null || v === undefined ? '' : String(v) + '\\n');
if (cmd === 'gh') {
	if (line === 'gh issue list') out(at('--state') === 'open' ? state.openIssue : JSON.stringify(state.closed ?? []));
	else if (line === 'gh issue create') out('https://github.com/example/repo/issues/77');
	else if (line === 'gh pr list') out(state.pr);
} else if (args[0] === 'ls-remote') {
	for (const b of state.heads ?? []) out('1'.repeat(40) + '\\trefs/heads/' + b);
} else if (args[0] === 'show') process.stdout.write(state.branchFile ?? '');
`;

const vendored = (/** @type {string} */ fetched, /** @type {string[]} */ domains) => `// header\n// Fetched: ${fetched}. ${domains.length} domains, sha256 of the upstream file\nexport const DISPOSABLE_DOMAINS_TEXT = \`\n${domains.join('\n')}\n\`;\n`;

/**
 * @param {Record<string, unknown>} state what the fakes answer
 * @param {Record<string, string>} [env]
 */
function run(state, env = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'dd-publish-'));
	const bin = join(dir, 'bin');
	mkdirSync(bin);
	for (const name of ['gh', 'git']) {
		writeFileSync(join(bin, name), FAKE);
		chmodSync(join(bin, name), 0o755);
	}
	mkdirSync(join(dir, dirname(FILE)), { recursive: true });
	writeFileSync(join(dir, FILE), vendored('2027-01-01', ['a.example', 'b.example']));
	writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
	writeFileSync(join(dir, 'body.md'), 'Monthly refresh.\n\n- Domains: 100 → 110 (+12 / -2)\n');
	writeFileSync(join(dir, 'refresh.log'), 'reading upstream\n::error::disposable domains refresh refused: the list would go from 100 to 300 domains (200.0 %), beyond ±20 %\n');
	const r = spawnSync(process.execPath, [SCRIPT], {
		cwd: dir,
		encoding: 'utf8',
		env: {
			// Only the fakes and node, so a real gh or git can never answer.
			PATH: `${bin}:${dirname(process.execPath)}`,
			TMPDIR: dir,
			FAKE_STATE: join(dir, 'state.json'),
			FAKE_LOG: join(dir, 'calls.jsonl'),
			REPO: 'example/repo',
			GH_TOKEN: TOKEN,
			REFRESH_OUTCOME: 'success',
			CHANGED: 'true',
			COMMIT,
			OLD_COUNT: '100',
			NEW_COUNT: '110',
			BODY_FILE: join(dir, 'body.md'),
			REFRESH_LOG: join(dir, 'refresh.log'),
			RUN_URL: 'https://github.com/example/repo/actions/runs/1',
			TODAY: '2027-01-01',
			...env
		}
	});
	const log = join(dir, 'calls.jsonl');
	/** @type {{ cmd: string, args: string[], auth: boolean, body?: string }[]} */
	const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
	const lines = calls.map((c) => `${c.cmd} ${c.args.slice(0, 2).join(' ')}`);
	const find = (/** @type {string} */ prefix) => calls.filter((c) => `${c.cmd} ${c.args.join(' ')}`.startsWith(prefix));
	return { ...r, calls, lines, find };
}

test('unchanged: no branch, no issue, green', () => {
	const r = run({}, { CHANGED: 'false' });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.lines, ['gh issue list']);
});

test('unchanged with an issue open: main caught up, so the issue is closed', () => {
	const r = run({ openIssue: 5 }, { CHANGED: 'false' });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.lines, ['gh issue list', 'gh issue close']);
	assert.equal(r.find('gh issue close')[0].args[2], '5');
});

test('changed, nothing on origin: commits the one file, pushes without force, opens one issue with the link', () => {
	const r = run({});
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.find('git commit')[0].args.slice(-2), ['--', FILE]);
	const push = r.find('git push')[0];
	assert.deepEqual(push.args, ['push', 'origin', `HEAD:refs/heads/${BRANCH}`]);
	assert.ok(push.auth, 'the push carries the token through git\'s environment');
	assert.ok(!r.calls.some((c) => c.args.some((a) => a.includes(TOKEN) || /^(-f|--force.*|\+.*)$/.test(a))), 'no token and no force in any argument');
	assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));
	assert.equal(r.find('gh issue create').length, 1);
	assert.ok(r.find('gh issue create')[0].args.includes('disposable-domains'));
	// Written again with its own number, so the pull request closes it.
	const edit = r.find('gh issue edit 77')[0];
	const link = edit.body?.match(/\]\((https:\/\/github\.com\/example\/repo\/compare\/[^)]+)\)/)?.[1];
	assert.ok(link, edit.body);
	const url = new URL(link);
	assert.equal(url.pathname, `/example/repo/compare/main...${BRANCH}`);
	assert.equal(url.searchParams.get('quick_pull'), '1');
	assert.equal(url.searchParams.get('title'), 'chore(auth): refresh the disposable-domain list (100 → 110 domains)');
	assert.match(url.searchParams.get('body') ?? '', /\+12 \/ -2[\s\S]*## Issues\n\nFixes #77\n$/);
	assert.match(edit.body ?? '', /\+12 \/ -2/);
	assert.match(edit.body ?? '', new RegExp(COMMIT));
	assert.equal(r.find('gh issue comment').length, 0);
	assert.equal(r.find('gh pr create').length + r.find('gh workflow').length, 0);
});

test('rerun, the branch is on origin with the same list (another fetch date): nothing pushed, the open issue updated, not a second one', () => {
	const r = run({ heads: [BRANCH], branchFile: vendored('2026-12-01', ['a.example', 'b.example']), openIssue: 77 });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.find('git push').length + r.find('git commit').length, 0);
	assert.equal(r.find('gh issue create').length, 0);
	assert.match(r.find('gh issue edit 77')[0].body ?? '', /pushed by an earlier run/);
	assert.equal(r.find('gh issue comment 77').length, 1);
});

test('the branch is on origin and no issue is open (the run that pushed it died): the issue is opened', () => {
	const r = run({ heads: [BRANCH], branchFile: vendored('2026-12-01', ['a.example', 'b.example']) });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.find('git push').length, 0);
	assert.equal(r.find('gh issue create').length, 1);
});

test('branches of older upstream commits are listed for deletion, never touched', () => {
	const r = run({ heads: ['chore/disposable-domains-0659917', 'chore/disposable-domains-not-ours'] });
	assert.equal(r.status, 0, r.stderr);
	const body = r.find('gh issue edit 77')[0].body ?? '';
	assert.match(body, /## Older refresh branches[\s\S]*- `chore\/disposable-domains-0659917`/);
	assert.ok(!body.includes('not-ours'));
	assert.deepEqual(r.find('git push')[0].args, ['push', 'origin', `HEAD:refs/heads/${BRANCH}`]);
});

test('the branch is on origin with another list: nothing pushed, red, and said in the issue', () => {
	const r = run({ heads: [BRANCH], branchFile: vendored('2026-12-01', ['a.example', 'z.example']), openIssue: 77 });
	assert.equal(r.status, 1);
	assert.equal(r.find('git push').length, 0);
	assert.match(r.find('gh issue comment 77')[0].body ?? '', /holds another list/);
	assert.equal(r.find('gh issue edit').length, 0);
});

test('a pull request is already open on the branch: said in the issue; with no issue, nothing is opened', () => {
	const state = { heads: [BRANCH], branchFile: vendored('2026-12-01', ['a.example', 'b.example']), pr: 12 };
	const quiet = run(state);
	assert.equal(quiet.status, 0, quiet.stderr);
	assert.equal(quiet.find('gh issue create').length + quiet.find('gh issue edit').length, 0);
	const r = run({ ...state, openIssue: 77 });
	assert.match(r.find('gh issue edit 77')[0].body ?? '', /Pull request #12 is open/);
});

test('a waiting issue for this commit closed as not planned: not pushed or reported again', () => {
	const r = run({ closed: [{ number: 40, stateReason: 'NOT_PLANNED', body: `text\n\n${commitMarker(COMMIT)}\n` }] });
	assert.equal(r.status, 0, r.stderr);
	assert.ok(!r.find('gh issue list --state closed')[0].args.includes('--search'), 'read from the issues themselves, not a text search');
	assert.equal(r.calls.filter((c) => c.cmd === 'git').length, 0);
	assert.equal(r.find('gh issue create').length, 0);
	assert.match(r.stdout, /turned down in issue #40/);
});

test('the waiting issue carries the marker for its commit, so closing it as not planned is what declines', () => {
	const r = run({});
	const body = r.find('gh issue edit 77')[0].body ?? '';
	assert.equal(declinedIn([{ number: 77, stateReason: 'NOT_PLANNED', body }], COMMIT), 77);
});

test('a failure issue that names the branch, closed as not planned, declines nothing: the refresh is pushed and reported', () => {
	// The "holds another list" report as the script writes it; the person deleted the branch and closed it.
	const failed = run({ heads: [BRANCH], branchFile: vendored('2026-12-01', ['a.example', 'z.example']) });
	assert.equal(failed.status, 1);
	const body = failed.find('gh issue create')[0].body ?? '';
	assert.ok(body.includes(BRANCH), 'the failure names the branch');
	const r = run({ closed: [{ number: 41, stateReason: 'NOT_PLANNED', body }] });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.find('git push').length, 1);
	assert.equal(r.find('gh issue create').length, 1);
});

test('not a decline: closed as completed, another commit\'s waiting issue, an older-branches list, the marker inside other text', () => {
	const other = 'f'.repeat(40);
	const closed = [
		{ number: 1, stateReason: 'COMPLETED', body: `${commitMarker(COMMIT)}\n` },
		{ number: 2, stateReason: 'NOT_PLANNED', body: `## Older refresh branches\n\n- \`${BRANCH}\`\n\n${commitMarker(other)}\n` },
		{ number: 3, stateReason: 'NOT_PLANNED', body: `quoted: ${commitMarker(COMMIT)} in a sentence, ${BRANCH}` },
		{ number: 4, stateReason: 'NOT_PLANNED', body: failureBody({ what: `\`${BRANCH}\` is already on origin`, reason: COMMIT, runUrl: '', today: '2027-01-01' }) }
	];
	assert.equal(declinedIn(closed, COMMIT), null);
	const r = run({ closed });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.find('git push').length, 1);
	assert.equal(r.find('gh issue create').length, 1);
});

test('unchanged on a run pinned to another ref: the waiting issue stays open, and the log says why', () => {
	for (const REF of ['9cf2bee345b0276e1b65cee7484beb51e5c715b1', 'some-tag']) {
		const r = run({ openIssue: 5 }, { CHANGED: 'false', REF });
		assert.equal(r.status, 0, r.stderr);
		assert.deepEqual(r.lines, ['gh issue list']);
		assert.match(r.stdout, /issue #5 stays open/);
	}
	// The scheduled run, and a hand run left at the default, do close it.
	const r = run({ openIssue: 5 }, { CHANGED: 'false', REF: 'main' });
	assert.deepEqual(r.lines, ['gh issue list', 'gh issue close']);
});

test('the refresh failed: red, and the reason is in a new issue', () => {
	const r = run({}, { REFRESH_OUTCOME: 'failure', CHANGED: '' });
	assert.equal(r.status, 1);
	const created = r.find('gh issue create')[0];
	assert.match(created.body ?? '', /from 100 to 300 domains/);
	assert.match(created.body ?? '', /actions\/runs\/1/);
	assert.equal(r.calls.filter((c) => c.cmd === 'git').length, 0);
});

test('the refresh failed with an issue open: a comment, its text kept', () => {
	const r = run({ openIssue: 77 }, { REFRESH_OUTCOME: 'failure', CHANGED: '' });
	assert.equal(r.status, 1);
	assert.deepEqual(r.lines, ['gh issue list', 'gh issue comment']);
	assert.match(r.find('gh issue comment 77')[0].body ?? '', /beyond ±20 %/);
});

test('a refused push: red, and reported in the issue', () => {
	const r = run({ failOn: 'git push' });
	assert.equal(r.status, 1);
	assert.match(r.find('gh issue create')[0].body ?? '', /`git push origin` failed[\s\S]*fake failure/);
});

test('gh itself failing: red, no crash', () => {
	const r = run({ failOn: 'gh issue' }, { CHANGED: 'false' });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /::error::/);
});

test('the pieces', () => {
	assert.equal(branchFor(COMMIT), BRANCH);
	assert.equal(listOf(vendored('2026-12-01', ['a.example'])), 'a.example\n');
	assert.equal(listOf(`// another header\n${vendored('2027-01-01', ['a.example'])}`), listOf(vendored('2026-12-01', ['a.example'])));
	assert.equal(listOf('no list here'), '');
	// Upstream's text is data: no backtick survives, and it is cut short.
	const reason = failureReason(`noise\n::error::line 3 is not a lower-case domain: "\`\`\`@someone ${'x'.repeat(5000)}"`);
	assert.ok(!reason.includes('`') && !reason.includes('noise') && reason.length <= 1500);
	assert.equal(failureReason(''), '(the step wrote no output)');
	assert.match(pullRequestLink({ repo: 'o/r', base: 'main', branch: 'b', title: 'a & b', body: 'x\ny' }), /^https:\/\/github\.com\/o\/r\/compare\/main\.\.\.b\?quick_pull=1&title=a\+%26\+b&body=x%0Ay$/);
});
