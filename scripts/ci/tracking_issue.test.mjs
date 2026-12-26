// scripts/ci/tracking_issue.mjs against a fake `gh` on PATH that answers from
// a state file and records every call. No network.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Failure, cleanText, run, trackingIssue } from './tracking_issue.mjs';

const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'));
const at = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const call = { args };
if (at('--body-file')) call.body = fs.readFileSync(at('--body-file'), 'utf8');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(call) + '\\n');
const line = args.slice(0, 2).join(' ');
if ((state.failOn ?? []).includes(line)) {
	console.error('fake failure of \`gh ' + line + '\`');
	process.exit(1);
}
if (line === 'issue list') process.stdout.write(state.openIssue ? state.openIssue + '\\n' : '');
else if (line === 'issue create') process.stdout.write((state.createAnswer ?? 'https://github.com/example/repo/issues/77') + '\\n');
`;

/** @param {Record<string, unknown>} state */
function setup(state) {
	const dir = mkdtempSync(join(tmpdir(), 'tracking-issue-test-'));
	mkdirSync(join(dir, 'bin'));
	writeFileSync(join(dir, 'bin', 'gh'), FAKE);
	chmodSync(join(dir, 'bin', 'gh'), 0o755);
	writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
	const log = join(dir, 'calls.jsonl');
	const env = { PATH: `${join(dir, 'bin')}:${dirname(process.execPath)}`, FAKE_STATE: join(dir, 'state.json'), FAKE_LOG: log };
	const issue = trackingIssue({ repo: 'example/repo', label: 'some-label', description: 'Waits on a person', env });
	/** @returns {{ args: string[], body?: string }[]} */
	const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
	return { issue, calls, lines: () => calls().map((c) => c.args.slice(0, 2).join(' ')) };
}

test('open: the open issue of the label, in the repository given; null when there is none', () => {
	const some = setup({ openIssue: 12 });
	assert.equal(some.issue.open(), 12);
	assert.deepEqual(some.calls()[0].args, ['issue', 'list', '--state', 'open', '--label', 'some-label', '--json', 'number', '--jq', '.[0].number // empty', '--repo', 'example/repo']);
	assert.equal(setup({}).issue.open(), null);
});

test('create: makes the label first, passes the text as a file, answers the number', () => {
	const t = setup({});
	assert.equal(t.issue.create('A title', 'The text\n'), 77);
	assert.deepEqual(t.lines(), ['label create', 'issue create']);
	const [label, create] = t.calls();
	assert.deepEqual(label.args.slice(2), ['some-label', '--repo', 'example/repo', '--color', 'FBCA04', '--description', 'Waits on a person']);
	assert.equal(create.body, 'The text\n');
	assert.equal(create.args[create.args.indexOf('--label') + 1], 'some-label');
	assert.equal(create.args[create.args.indexOf('--title') + 1], 'A title');
});

test('create: a label that already exists is not a failure; an answer with no issue link is', () => {
	const t = setup({ failOn: ['label create'] });
	assert.equal(t.issue.create('A title', 'x'), 77);
	const bad = setup({ createAnswer: 'something else' });
	assert.throws(() => bad.issue.create('A title', 'x'), (err) => err instanceof Failure && /no issue link/.test(err.what));
});

test('edit, comment and close name the issue and never open one', () => {
	const t = setup({ openIssue: 5 });
	t.issue.edit(5, 'New title', 'New text\n');
	t.issue.comment(5, 'A comment\n');
	t.issue.close(5, 'done');
	assert.deepEqual(t.lines(), ['issue edit', 'issue comment', 'issue close']);
	const [edit, comment, close] = t.calls();
	assert.equal(edit.args[2], '5');
	assert.equal(edit.body, 'New text\n');
	assert.equal(comment.args[2], '5');
	assert.equal(comment.body, 'A comment\n');
	assert.deepEqual(close.args.slice(2, 5), ['5', '--comment', 'done']);
});

test('keep: opens the issue when none is open, else replaces its title and text and comments; never a second issue', () => {
	const none = setup({});
	assert.deepEqual(none.issue.keep('A title', 'The text\n', 'Still so.\n'), { issue: 77, opened: true });
	assert.deepEqual(none.lines(), ['issue list', 'label create', 'issue create']);
	const open = setup({ openIssue: 5 });
	assert.deepEqual(open.issue.keep('A newer title', 'Newer text\n', 'Still so.\n'), { issue: 5, opened: false });
	assert.deepEqual(open.lines(), ['issue list', 'issue edit', 'issue comment']);
	const [, edit, comment] = open.calls();
	assert.equal(edit.args[edit.args.indexOf('--title') + 1], 'A newer title');
	assert.equal(edit.body, 'Newer text\n');
	assert.equal(comment.body, 'Still so.\n');
});

test('settle: closes the open issue with the comment; does nothing when none is open', () => {
	const open = setup({ openIssue: 5 });
	assert.equal(open.issue.settle('done'), 5);
	assert.deepEqual(open.lines(), ['issue list', 'issue close']);
	assert.deepEqual(open.calls()[1].args.slice(2, 5), ['5', '--comment', 'done']);
	const none = setup({});
	assert.equal(none.issue.settle('done'), null);
	assert.deepEqual(none.lines(), ['issue list']);
});

test('report: a comment on the open issue, else a new one; never a second issue', () => {
	const open = setup({ openIssue: 5 });
	open.issue.report('It failed', 'why\n');
	assert.deepEqual(open.lines(), ['issue list', 'issue comment']);
	const none = setup({});
	none.issue.report('It failed', 'why\n');
	assert.deepEqual(none.lines(), ['issue list', 'label create', 'issue create']);
	assert.equal(none.calls()[2].args[none.calls()[2].args.indexOf('--title') + 1], 'It failed');
});

test('report: does not throw when gh fails', () => {
	const t = setup({ failOn: ['issue list'] });
	assert.doesNotThrow(() => t.issue.report('It failed', 'why\n'));
	assert.deepEqual(t.lines(), ['issue list']);
});

test('a failing gh is a Failure that carries its stderr as cleaned text', () => {
	const t = setup({ openIssue: 5, failOn: ['issue edit'] });
	assert.throws(() => t.issue.edit(5, 't', 'b'), (err) => err instanceof Failure && err.what === '`gh issue edit` failed' && /fake failure of 'gh issue edit'/.test(err.reason));
});

test('run: a command that is not there is a Failure; ok lets a non-zero exit through', () => {
	assert.throws(() => run('no-such-command-here', []), Failure);
	assert.equal(run(process.execPath, ['-e', 'process.exit(3)'], { ok: true }).status, 3);
});

test('a repository that is not owner/name is refused', () => {
	assert.throws(() => trackingIssue({ repo: 'example/repo --flag', label: 'x', description: 'y' }), /owner\/name/);
});

test('cleanText: the error lines, no backticks, printable only, cut short', () => {
	assert.equal(cleanText('noise\n::error::the `real` reason\nmore'), "the 'real' reason");
	assert.equal(cleanText(''), '(the step wrote no output)');
	assert.equal(cleanText('a\u0007b'), 'a?b');
	assert.equal(cleanText('x'.repeat(5000)).length, 1500);
});
