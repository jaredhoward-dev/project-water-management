// renderer-deps.yml's pin-issue job (scripts/ci/renderer_deps_pin_issue.mjs),
// run as the job runs it, against a fake `gh` and `docker` on PATH that answer
// from a state file and record every call. No network, no registry.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { DOCKERFILE, IMAGE, PACKAGE_JSON, PACKAGE_LOCK, PIN_FILE, inputsHash, pinText } from '../guards/renderer_deps_image.mjs';
import { LABEL, decide, issueText, pinCommand, publishText } from './renderer_deps_pin_issue.mjs';

const SCRIPT = new URL('./renderer_deps_pin_issue.mjs', import.meta.url).pathname;
const FILES = {
	[DOCKERFILE]: 'FROM base AS deps\nRUN build\nFROM scratch AS deps-export\nCOPY --from=deps /out /out\nFROM base\nCOPY --from=deps /out /out\n',
	[PACKAGE_JSON]: '{"name":"renderer-deps"}\n',
	[PACKAGE_LOCK]: '{"lockfileVersion":3}\n'
};
const INPUTS = inputsHash({ dockerfile: FILES[DOCKERFILE], packageJson: FILES[PACKAGE_JSON], packageLock: FILES[PACKAGE_LOCK] });
const OLD_INPUTS = 'a'.repeat(24);
const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;
const UNSET = JSON.stringify({ image: IMAGE, inputs: null, digest: null });
const PIN_COMMAND = `node scripts/guards/renderer_deps_image.mjs pin ${D1}`;

const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const cmd = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'));
const at = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const call = { cmd, args, token: process.env.GH_TOKEN !== undefined };
if (at('--body-file')) call.body = fs.readFileSync(at('--body-file'), 'utf8');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(call) + '\\n');
const line = cmd + ' ' + args.slice(0, 2).join(' ');
if (cmd === 'docker') {
	if (state.served) process.stdout.write(state.served + '\\n');
	else {
		console.error(state.dockerError ?? 'ERROR: unexpected status from HEAD request: 401 Unauthorized \`denied\`');
		process.exit(1);
	}
} else {
	if ((state.failOn ?? []).includes(line)) {
		console.error('fake failure of \`' + line + '\`');
		process.exit(1);
	}
	if (line === 'gh issue list') process.stdout.write(state.openIssue ? state.openIssue + '\\n' : '');
	else if (line === 'gh issue create') process.stdout.write('https://github.com/example/repo/issues/77\\n');
}
`;

/**
 * @param {{ pin?: string, served?: string, dockerError?: string, openIssue?: number, failOn?: string[] }} state
 * @param {Record<string, string>} [env]
 * @param {string[]} [args] the script's arguments (`summary`: the publish job's last step)
 */
function run(state, env = {}, args = []) {
	const dir = mkdtempSync(join(tmpdir(), 'deps-pin-issue-'));
	const bin = join(dir, 'bin');
	mkdirSync(bin);
	for (const name of ['gh', 'docker']) {
		writeFileSync(join(bin, name), FAKE);
		chmodSync(join(bin, name), 0o755);
	}
	for (const [file, text] of Object.entries({ ...FILES, [PIN_FILE]: state.pin ?? UNSET })) {
		mkdirSync(join(dir, dirname(file)), { recursive: true });
		writeFileSync(join(dir, file), text);
	}
	writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
	const summaryFile = join(dir, 'summary.md');
	const r = spawnSync(process.execPath, [SCRIPT, ...args], {
		cwd: dir,
		encoding: 'utf8',
		env: {
			// Only the fakes and node, so a real gh or docker can never answer.
			PATH: `${bin}:${dirname(process.execPath)}`,
			TMPDIR: dir,
			FAKE_STATE: join(dir, 'state.json'),
			FAKE_LOG: join(dir, 'calls.jsonl'),
			REPO: 'example/repo',
			GH_TOKEN: 'fake-token-not-a-secret',
			PUBLISH_RESULT: 'success',
			PUBLISH_DIGEST: '',
			RUN_URL: 'https://github.com/example/repo/actions/runs/1',
			TODAY: '2027-01-01',
			GITHUB_STEP_SUMMARY: summaryFile,
			...env
		}
	});
	const log = join(dir, 'calls.jsonl');
	/** @type {{ cmd: string, args: string[], token: boolean, body?: string }[]} */
	const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
	const gh = calls.filter((c) => c.cmd === 'gh');
	const lines = gh.map((c) => c.args.slice(0, 2).join(' '));
	const find = (/** @type {string} */ line) => gh.filter((c) => c.args.slice(0, 2).join(' ') === line);
	const titleOf = (/** @type {{ args: string[] }} */ c) => c.args[c.args.indexOf('--title') + 1];
	const summary = existsSync(summaryFile) ? readFileSync(summaryFile, 'utf8') : '';
	return { ...r, calls, lines, find, titleOf, summary };
}

test('decide: every state', () => {
	const pinned = { inputs: 'x', digest: D1 };
	assert.deepEqual(decide({ pin: pinned, inputs: 'x', served: D1, pushed: null }), { state: 'fresh' });
	assert.deepEqual(decide({ pin: pinned, inputs: 'x', served: D2, pushed: null }), { state: 'mismatch' });
	assert.deepEqual(decide({ pin: pinned, inputs: 'x', served: null, pushed: null }), { state: 'unreadable' });
	assert.deepEqual(decide({ pin: pinned, inputs: 'y', served: D2, pushed: null }), { state: 'stale', image: 'readable', digest: D2 });
	assert.deepEqual(decide({ pin: pinned, inputs: 'y', served: null, pushed: D2 }), { state: 'stale', image: 'private', digest: D2 });
	assert.deepEqual(decide({ pin: pinned, inputs: 'y', served: null, pushed: null }), { state: 'stale', image: 'unpublished', digest: null });
	const unset = { inputs: null, digest: null };
	assert.deepEqual(decide({ pin: unset, inputs: 'y', served: D1, pushed: D1 }), { state: 'unset', image: 'readable', digest: D1 });
	assert.deepEqual(decide({ pin: unset, inputs: 'y', served: null, pushed: D1 }), { state: 'unset', image: 'private', digest: D1 });
	assert.deepEqual(decide({ pin: unset, inputs: 'y', served: null, pushed: null }), { state: 'unset', image: 'unpublished', digest: null });
	// What the registry serves wins over what this run says it pushed.
	assert.deepEqual(decide({ pin: unset, inputs: 'y', served: D2, pushed: D1 }), { state: 'unset', image: 'readable', digest: D2 });
});

test('the image is looked up by its inputs tag, with no login and no token in reach of docker', () => {
	const r = run({ pin: pinText(INPUTS, D1), served: D1 });
	const docker = r.calls.filter((c) => c.cmd === 'docker');
	assert.equal(docker.length, 1);
	assert.deepEqual(docker[0].args, ['buildx', 'imagetools', 'inspect', `${IMAGE}:in-${INPUTS}`, '--format', '{{.Manifest.Digest}}']);
	assert.ok(!r.calls.some((c) => c.cmd === 'docker' && c.args.includes('login')));
});

test('fresh, no issue: nothing written, green', () => {
	const r = run({ pin: pinText(INPUTS, D1), served: D1 });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.lines, ['issue list']);
});

test('fresh with an issue open: it is closed, naming the digest', () => {
	const r = run({ pin: pinText(INPUTS, D1), served: D1, openIssue: 9 });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.lines, ['issue list', 'issue close']);
	const close = r.find('issue close')[0];
	assert.equal(close.args[2], '9');
	assert.ok(close.args[4].includes(D1) && close.args[4].includes(INPUTS));
});

test('stale, image published: one issue with what is stale, the digest and the exact command', () => {
	const r = run({ pin: pinText(OLD_INPUTS, D2), served: D1 });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.lines, ['issue list', 'label create', 'issue create']);
	const create = r.find('issue create')[0];
	assert.equal(create.args[create.args.indexOf('--label') + 1], LABEL);
	assert.equal(r.titleOf(create), `Move the renderer deps image pin to in-${INPUTS}`);
	const body = create.body ?? '';
	assert.ok(body.includes(OLD_INPUTS) && body.includes(INPUTS) && body.includes(D1));
	assert.ok(body.includes(`${PIN_COMMAND}\npnpm check:pins`));
	// Whole lines, compared exactly: a substring test on a host or a URL passes wherever it sits in the text.
	const bodyLines = body.split('\n');
	const COST = 'Until the pin matches, every renderer image build (each pull request, each `backend@` release) runs the deps stage against snapshot.ubuntu.com, the dependency issue #987 exists to remove.';
	assert.equal(bodyLines.filter((l) => l.endsWith(COST)).length, 1, body);
	assert.equal(bodyLines.find((l) => l.startsWith('- Checked: ')), '- Checked: 2027-01-01 ([run](https://github.com/example/repo/actions/runs/1))');
});

test('stale with an issue open: its title and text are replaced and a comment added, never a second issue', () => {
	const r = run({ pin: pinText(OLD_INPUTS, D2), served: D1, openIssue: 9 });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.lines, ['issue list', 'issue edit', 'issue comment']);
	assert.equal(r.find('issue edit')[0].args[2], '9');
	assert.ok((r.find('issue edit')[0].body ?? '').includes(PIN_COMMAND));
	assert.equal(r.find('issue comment')[0].args[2], '9');
	assert.match(r.find('issue comment')[0].body ?? '', /Still open as of 2027-01-01/);
});

test('stale, pushed by this run but not readable: the owner step, and no pin command', () => {
	const r = run({ pin: pinText(OLD_INPUTS, D2) }, { PUBLISH_RESULT: 'failure', PUBLISH_DIGEST: D1 });
	assert.equal(r.status, 0, r.stderr);
	const body = r.find('issue create')[0].body ?? '';
	assert.ok(body.includes(D1) && body.includes('Change visibility'));
	assert.ok(!body.includes('renderer_deps_image.mjs pin '));
	// The registry's words arrive as data: inside the fence, no backticks.
	assert.ok(body.includes("401 Unauthorized 'denied'"));
});

test('stale, nothing published: says the publishing job failed and to run it again', () => {
	const r = run({ pin: pinText(OLD_INPUTS, D2) }, { PUBLISH_RESULT: 'failure' });
	assert.equal(r.status, 0, r.stderr);
	const create = r.find('issue create')[0];
	assert.equal(r.titleOf(create), `Publish and pin the renderer deps image for in-${INPUTS}`);
	assert.match(create.body ?? '', /ended as failure/);
	assert.match(create.body ?? '', /Run workflow/);
	assert.ok(!(create.body ?? '').includes('renderer_deps_image.mjs pin '));
});

test('unset, first run, package still private: the three steps, the first ticked, no command yet', () => {
	const r = run({}, { PUBLISH_RESULT: 'failure', PUBLISH_DIGEST: D1 });
	assert.equal(r.status, 0, r.stderr);
	const create = r.find('issue create')[0];
	assert.equal(r.titleOf(create), 'Pin the renderer deps image (first time)');
	const body = create.body ?? '';
	assert.match(body, /- \[x\] \*\*1\. .*\n- \[ \] \*\*2\. Owner, once: make the package public\..*Change visibility.*\n- \[ \] \*\*3\. /);
	assert.ok(body.includes(D1));
	assert.ok(!body.includes('renderer_deps_image.mjs pin '));
});

test('unset, image readable: steps one and two ticked, the third carries the command', () => {
	const r = run({ served: D1 }, { PUBLISH_DIGEST: D1 });
	assert.equal(r.status, 0, r.stderr);
	const body = r.find('issue create')[0].body ?? '';
	assert.match(body, /- \[x\] \*\*1\. .*\n- \[x\] \*\*2\. .*\n- \[ \] \*\*3\. /);
	assert.ok(body.includes(PIN_COMMAND));
});

test('unset, nothing published: no step ticked, run the workflow again', () => {
	const r = run({}, { PUBLISH_RESULT: 'failure' });
	assert.equal(r.status, 0, r.stderr);
	const body = r.find('issue create')[0].body ?? '';
	assert.match(body, /- \[ \] \*\*1\. .*ended as failure.*Run workflow/);
	assert.ok(!body.includes('[x]'));
});

test('digest mismatch: the tag serves another digest than the pin; reported, and the new digest is not a command', () => {
	const r = run({ pin: pinText(INPUTS, D1), served: D2 });
	assert.equal(r.status, 0, r.stderr);
	const create = r.find('issue create')[0];
	assert.equal(r.titleOf(create), 'The renderer deps image tag no longer serves the pinned digest');
	const body = create.body ?? '';
	assert.ok(body.includes(D1) && body.includes(D2));
	assert.ok(!body.includes('renderer_deps_image.mjs pin '));
});

test('pinned for these inputs but unreadable: says builds on the pin fail', () => {
	const r = run({ pin: pinText(INPUTS, D1) }, { PUBLISH_RESULT: 'success' });
	assert.equal(r.status, 0, r.stderr);
	const create = r.find('issue create')[0];
	assert.equal(r.titleOf(create), 'The pinned renderer deps image cannot be read without a login');
	assert.match(create.body ?? '', /fails until it can/);
});

test('an answer from docker that is no digest counts as unreadable', () => {
	const r = run({ pin: pinText(INPUTS, D1), served: 'latest' });
	assert.equal(r.titleOf(r.find('issue create')[0]), 'The pinned renderer deps image cannot be read without a login');
});

test('a digest from the publish job that is no digest is ignored', () => {
	const r = run({}, { PUBLISH_RESULT: 'failure', PUBLISH_DIGEST: '$(touch x); `id`' });
	assert.equal(r.status, 0, r.stderr);
	const body = r.find('issue create')[0].body ?? '';
	assert.ok(!body.includes('touch') && !body.includes('[x]'));
});

test('API failure while reading the issue: red, and nothing else attempted beyond the report', () => {
	const r = run({ pin: pinText(OLD_INPUTS, D2), served: D1, failOn: ['gh issue list'] });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /::error::renderer deps pin: `gh issue list` failed/);
	assert.match(r.stderr, /::error::and the issue could not be written/);
	assert.equal(r.find('issue create').length, 0);
});

test('API failure while writing: red, and the failure is written to the open issue as a comment', () => {
	const r = run({ pin: pinText(OLD_INPUTS, D2), served: D1, openIssue: 9, failOn: ['gh issue edit'] });
	assert.equal(r.status, 1);
	assert.deepEqual(r.lines, ['issue list', 'issue edit', 'issue list', 'issue comment']);
	assert.match(r.find('issue comment')[0].body ?? '', /failed on 2027-01-01: `gh issue edit` failed/);
});

test('a malformed pin: red, reported in a new issue, no lookup', () => {
	const r = run({ pin: JSON.stringify({ image: 'ghcr.io/someone/else', inputs: null, digest: null }) });
	assert.equal(r.status, 1);
	assert.equal(r.calls.filter((c) => c.cmd === 'docker').length, 0);
	const create = r.find('issue create')[0];
	assert.equal(r.titleOf(create), 'The renderer deps image pin check failed');
	assert.match(create.body ?? '', /is malformed/);
});

test('REPO must be owner/name', () => {
	const r = run({}, { REPO: 'example/repo --flag' });
	assert.equal(r.status, 2);
	assert.equal(r.calls.length, 0);
});

test('issueText never offers a pin command for a digest builds cannot read', () => {
	for (const image of /** @type {const} */ (['private', 'unpublished'])) {
		for (const state of /** @type {const} */ (['unset', 'stale'])) {
			const pin = state === 'unset' ? { inputs: null, digest: null } : { inputs: OLD_INPUTS, digest: D2 };
			const { body } = issueText({ decision: { state, image, digest: image === 'private' ? D1 : null }, pin, inputs: INPUTS, served: null, publishResult: 'failure', reason: 'r', runUrl: '', today: '2027-01-01' });
			assert.ok(!body.includes('renderer_deps_image.mjs pin '), `${state}/${image}`);
		}
	}
});

// The one rule for the pin command, and the two places that show it.

test('pinCommand: only for a digest that was read without a login', () => {
	assert.equal(pinCommand({ image: 'readable', digest: D1 }), `\`\`\`bash\n${PIN_COMMAND}\npnpm check:pins\n\`\`\``);
	assert.equal(pinCommand({ image: 'private', digest: D1 }), null);
	assert.equal(pinCommand({ image: 'unpublished', digest: null }), null);
	assert.equal(pinCommand({ image: 'readable', digest: null }), null);
	assert.equal(pinCommand({ image: 'readable', digest: 'sha256:short' }), null);
});

test('the run summary and the issue show the pin command in the same states, and the same command', () => {
	const pin = { inputs: null, digest: null };
	for (const readable of [true, false]) {
		const image = readable ? 'readable' : 'private';
		const issue = issueText({ decision: { state: 'unset', image, digest: D1 }, pin, inputs: INPUTS, served: readable ? D1 : null, publishResult: readable ? 'success' : 'failure', reason: 'r', runUrl: '', today: '2027-01-01' }).body;
		const text = publishText({ inputs: INPUTS, digest: D1, readable, revision: 'abc1234', reason: 'r' });
		const command = pinCommand({ image, digest: D1 });
		for (const [where, shown] of [['issue', issue], ['summary', text.summary]]) {
			assert.equal(shown.includes('renderer_deps_image.mjs pin '), readable, `${where}, ${image}`);
			if (command !== null) assert.ok(shown.includes(command), `${where} carries pinCommand's text`);
			else assert.ok(shown.includes('Change visibility'), `${where} carries the owner step`);
		}
		assert.equal(text.annotation.includes('renderer_deps_image.mjs pin '), readable);
		assert.ok(text.annotation.startsWith(readable ? '::notice::' : '::error::'));
	}
});

test('summary, the first real run (pushed, package still private): red, the owner step, and no pin command anywhere', () => {
	const r = run({}, { PUBLISH_DIGEST: D1, REVISION: 'f6b2ba981' }, ['summary']);
	assert.equal(r.status, 1);
	assert.ok(r.summary.includes(D1) && r.summary.includes(`${IMAGE}:in-${INPUTS}`) && r.summary.includes('from f6b2ba981'));
	assert.ok(r.summary.includes('Change visibility') && r.summary.includes('no pin command yet'));
	assert.ok(r.summary.includes("401 Unauthorized 'denied'"));
	assert.ok(!`${r.summary}${r.stdout}${r.stderr}`.includes('renderer_deps_image.mjs pin '));
	assert.match(r.stderr, /^::error::The image was pushed .* but can't be read without a login/m);
});

test('summary, image readable: green, the command the issue gives', () => {
	const r = run({ served: D1 }, { PUBLISH_DIGEST: D1 }, ['summary']);
	assert.equal(r.status, 0, r.stderr);
	assert.ok(r.summary.includes(`${PIN_COMMAND}\npnpm check:pins`));
	assert.ok(r.summary.includes('It can be read without a login.'));
	assert.match(r.stdout, /^::notice::.*renderer_deps_image\.mjs pin sha256:1{64}$/m);
});

test('summary reads the pushed digest itself, with no login, and writes no issue', () => {
	const r = run({ served: D1 }, { PUBLISH_DIGEST: D1 }, ['summary']);
	assert.deepEqual(r.calls.map((c) => [c.cmd, ...c.args]), [['docker', 'buildx', 'imagetools', 'inspect', `${IMAGE}@${D1}`, '--format', '{{.Manifest.Digest}}']]);
});

test('summary: the registry serving another digest for the one asked is not readable', () => {
	const r = run({ served: D2 }, { PUBLISH_DIGEST: D1 }, ['summary']);
	assert.equal(r.status, 1);
	assert.ok(!r.summary.includes('renderer_deps_image.mjs pin '));
});

test('summary without a pushed digest: refused, nothing read, nothing written', () => {
	for (const digest of ['', '$(touch x)']) {
		const r = run({ served: D1 }, { PUBLISH_DIGEST: digest }, ['summary']);
		assert.equal(r.status, 2);
		assert.equal(r.calls.length, 0);
		assert.equal(r.summary, '');
	}
});

test('an argument that is not a command is refused', () => {
	const r = run({ served: D1 }, {}, ['publish']);
	assert.equal(r.status, 2);
	assert.equal(r.calls.length, 0);
});
