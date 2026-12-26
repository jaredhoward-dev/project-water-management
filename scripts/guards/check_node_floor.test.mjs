// check_node_floor.mjs: the repo's own Node pins stay at or past the release
// that fixed the V8 fault behind issue #973, and so does the Node running this.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NODE_26_FLOOR, NODE_FLOOR, REPO_ROOT, atLeast, enginesProblems, hasFix, repoProblems, runningNodeProblems, toolVersionsProblems, workflowProblems } from './check_node_floor.mjs';

const pkg = (node) => JSON.stringify(node === undefined ? {} : { engines: { node } });
const wf = (...lines) => [{ where: '.github/workflows/x.yml', text: ['jobs:', '  a:', '    steps:', '      - uses: actions/setup-node@abc # v7', '        with:', ...lines].join('\n') }];

test('hasFix follows the changelogs: 24.23.0 and 26.12.0 on, never 25 or older lines', () => {
	for (const v of ['24.23.0', 'v24.24.0', '24.100.1', NODE_26_FLOOR, '26.15.1', '27.0.0']) assert.equal(hasFix(v), true, v);
	for (const v of ['24.15.0', 'v24.22.3', '24.0.0', '26.9.0', '26.11.4', '25.9.0', '22.30.0']) assert.equal(hasFix(v), false, v);
	for (const v of ['24', '', 'lts/*', '24.23']) assert.equal(hasFix(v), null, v);
	assert.equal(atLeast('24.23.0', NODE_FLOOR), true);
	assert.equal(atLeast('24.9.9', '24.10.0'), false);
});

test('engines.node at or past the floor passes (positive control)', () => {
	assert.deepEqual(enginesProblems(pkg(`>=${NODE_FLOOR}`)), []);
	assert.deepEqual(enginesProblems(pkg('>=24.24.0')), []);
});

test('engines.node that is missing, loose or below the floor fails', () => {
	assert.match(enginesProblems(pkg())[0], /no engines\.node/);
	for (const loose of ['>=24', '24', '^24.23.0', '>=24.23', '*']) assert.match(enginesProblems(pkg(loose))[0], /not ">=X\.Y\.Z"/, loose);
	for (const low of ['>=24.22.3', '>=24.0.0', '>=22.0.0', '>=25.1.0']) assert.match(enginesProblems(pkg(low))[0], /lacks V8 commit/, low);
});

test('.tool-versions with one exact release at or past the floor passes (positive control)', () => {
	assert.deepEqual(toolVersionsProblems(`# tools\nnodejs ${NODE_FLOOR}\npython 3.14\n`), []);
	assert.deepEqual(toolVersionsProblems('nodejs 24.24.0 # the fix\n# nodejs 24\n'), []);
});

test('.tool-versions with a bare major, an old release, a fallback list or no line fails', () => {
	assert.match(toolVersionsProblems('nodejs 24\n')[0], /not one exact X\.Y\.Z release/);
	assert.match(toolVersionsProblems('nodejs 24.24.0 24.15.0\n')[0], /not one exact X\.Y\.Z release/);
	assert.match(toolVersionsProblems('nodejs lts\n')[0], /not one exact/);
	assert.match(toolVersionsProblems('nodejs 24.22.3\n')[0], /lacks V8 commit/);
	assert.match(toolVersionsProblems('python 3.14\n')[0], /0 nodejs lines/);
	assert.match(toolVersionsProblems('nodejs 24.24.0\nnodejs 24.23.0\n')[0], /2 nodejs lines/);
});

test('a workflow on the 24 line or an exact fixed release passes (positive control)', () => {
	assert.deepEqual(workflowProblems(wf('          node-version: 24', '          cache: pnpm')), []);
	assert.deepEqual(workflowProblems(wf("          node-version: '24.x'")), []);
	assert.deepEqual(workflowProblems(wf('          node-version: 24.24.0 # pinned')), []);
	assert.deepEqual(workflowProblems(wf('          # node-version: 22')), []);
});

test('a workflow on an old exact release, another major or a loose spec fails, with its line', () => {
	assert.match(workflowProblems(wf('          node-version: 24.22.3'))[0], /x\.yml:6: node-version 24\.22\.3/);
	for (const bad of ['22', '"24.15"', 'lts/*', '26', '>=24']) assert.equal(workflowProblems(wf(`          node-version: ${bad}`)).length, 1, bad);
});

test('the running Node is refused below the floor and passed at it', () => {
	assert.deepEqual(runningNodeProblems('24.23.0'), []);
	assert.deepEqual(runningNodeProblems('26.15.1'), []);
	assert.match(runningNodeProblems('24.22.3')[0], /Node 24\.22\.3, which lacks V8 commit 7d5eb1df2a72/);
	assert.equal(runningNodeProblems('not-a-version').length, 1);
});

test("this checkout's pins hold the floor (package.json, .tool-versions, the workflows)", () => {
	assert.deepEqual(repoProblems(REPO_ROOT, NODE_FLOOR), []);
});

test(`the Node running the guards carries the fix (${process.versions.node}; floor ${NODE_FLOOR})`, () => {
	assert.deepEqual(runningNodeProblems(), []);
});
