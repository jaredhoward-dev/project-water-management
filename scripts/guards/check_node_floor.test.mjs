// check_node_floor.mjs: the repo's own Node pins stay at or past the release
// that fixed the V8 fault behind issue #973, and so does the Node running this.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { NODE_26_FLOOR, NODE_FLOOR, REPO_ROOT, atLeast, enginesProblems, hasFix, repoProblems, runningNodeProblems, toolVersionsProblems, workflowProblems, yamlKeyValues } from './check_node_floor.mjs';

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

// The forms below each passed silently before: the line check read only `node-version: <one word>`.
const matrixWf = (...matrix) => [
	{
		where: '.github/workflows/x.yml',
		text: ['jobs:', '  a:', '    strategy:', '      matrix:', ...matrix, '    steps:', '      - uses: actions/setup-node@abc # v7', '        with:', '          node-version: ${{ matrix.node }}'].join('\n')
	}
];

test('a matrix of Node versions is read through its axis: the 24 line and fixed releases pass (positive control)', () => {
	assert.deepEqual(workflowProblems(matrixWf('        node: [24.24.0, 24.x]')), []);
	assert.deepEqual(workflowProblems(matrixWf('        node: [ "24", \'24.23.0\' ] # two legs')), []);
	assert.deepEqual(workflowProblems(matrixWf('        node:', '          - 24.24.0', '          # the newest 24', '          - 24')), []);
	assert.deepEqual(workflowProblems(matrixWf('        shard: [1, 2]', '        include:', '          - node: 24.24.0', '            shard: 1')), []);
});

test('a matrix leg below the floor fails, in a one-line list, a block list and an include entry, with its line', () => {
	assert.deepEqual(
		workflowProblems(matrixWf('        node: [24.24.0, 22.x]')).map((p) => p.slice(0, 61)),
		['.github/workflows/x.yml:5: matrix.node (a node-version) 22.x;']
	);
	assert.match(workflowProblems(matrixWf('        node: [24.22.3]'))[0], /x\.yml:5: matrix\.node \(a node-version\) 24\.22\.3/);
	const block = workflowProblems(matrixWf('        node:', '          - 24.24.0', "          - '24.15.0' # old", '          - 22'));
	assert.equal(block.length, 2);
	assert.match(block[0], /x\.yml:7: matrix\.node \(a node-version\) 24\.15\.0/);
	assert.match(block[1], /x\.yml:8: matrix\.node \(a node-version\) 22;/);
	assert.match(workflowProblems(matrixWf('        shard: [1]', '        include:', '          - node: 24.22.3'))[0], /x\.yml:7: matrix\.node \(a node-version\) 24\.22\.3/);
});

test('a matrix axis named node-version is held the same way', () => {
	const text = (axis) => ['    strategy:', '      matrix:', axis, '    steps:', '      - with:', '          node-version: ${{ matrix.node-version }}'].join('\n');
	assert.deepEqual(workflowProblems([{ where: 'w.yml', text: text('        node-version: [24, 24.24.0]') }]), []);
	assert.match(workflowProblems([{ where: 'w.yml', text: text('        node-version: [24, 22.x]') }])[0], /w\.yml:3: node-version 22\.x/);
	assert.match(workflowProblems([{ where: 'w.yml', text: text('        os: [ubuntu-latest]') }])[0], /w\.yml:6: .*gives matrix\.node-version no value/);
});

test('a node-version the guard cannot resolve fails: an axis with no values, another expression, an open list', () => {
	assert.match(workflowProblems(matrixWf('        os: [ubuntu-latest]'))[0], /reads matrix\.node, but the workflow gives it no value/);
	for (const expr of ['${{ env.NODE }}', '${{ inputs.node }}', '${{ vars.NODE_VERSION }}', '${{ matrix.node || 22 }}']) assert.equal(workflowProblems(wf(`          node-version: ${expr}`)).length, 1, expr);
	assert.match(workflowProblems(matrixWf('        node: [24.24.0,', '          22.x]'))[0], /x\.yml:5: matrix\.node \(a node-version\) is a list that does not close on its line/);
	assert.match(workflowProblems(wf('          node-version:'))[0], /x\.yml:6: node-version is no value on its line and no list under it/);
});

test('node-version as a list on the step is read item by item', () => {
	assert.deepEqual(workflowProblems(wf('          node-version: [24, 24.24.0]')), []);
	assert.match(workflowProblems(wf('          node-version: [24, 22]'))[0], /x\.yml:6: node-version 22;/);
	assert.deepEqual(workflowProblems(wf('          node-version:', '            - 24.24.0', '          cache: pnpm')), []);
	assert.match(workflowProblems(wf('          node-version:', '            - 24.24.0', '            - 24.22.3', '          cache: pnpm'))[0], /x\.yml:8: node-version 24\.22\.3/);
});

// Flow mappings (`{ key: value }`) matched no pattern and passed silently before, whatever version they named.
const flowMatrixWf = (matrix, use = '${{ matrix.node }}') => [
	{ where: '.github/workflows/x.yml', text: ['jobs:', '  a:', '    strategy:', `      ${matrix}`, '    steps:', '      - uses: actions/setup-node@abc # v7', `        with: { node-version: "${use}" }`].join('\n') }
];

test('a flow mapping on the step (`with: { node-version: … }`) is read: at the floor it passes, below it fails', () => {
	assert.deepEqual(workflowProblems(wf('        with: { node-version: 24 }')), []);
	assert.deepEqual(workflowProblems(wf("        with: { cache: pnpm, 'node-version': \"24.24.0\" } # pinned")), []);
	assert.deepEqual(workflowProblems(wf('        with: { node-version: [24, 24.23.0], cache: pnpm }')), []);
	assert.match(workflowProblems(wf('        with: { node-version: 20 }'))[0], /x\.yml:6: node-version 20;/);
	assert.match(workflowProblems(wf('        with: { cache: pnpm, node-version: 24.22.3 }'))[0], /x\.yml:6: node-version 24\.22\.3;/);
	assert.match(workflowProblems(wf('        with: {node-version: "22.x"}'))[0], /x\.yml:6: node-version 22\.x;/);
	assert.match(workflowProblems(wf('        with: { node-version: [24, 20] }'))[0], /x\.yml:6: node-version 20;/);
	// The same step written as one flow mapping, and a mapping that goes on over lines.
	assert.match(workflowProblems([{ where: 'w.yml', text: 'steps:\n  - { uses: actions/setup-node@abc, with: { node-version: 20 } }' }])[0], /w\.yml:2: node-version 20;/);
	assert.match(workflowProblems(wf('        with: {', '          cache: pnpm, node-version: 20', '        }'))[0], /x\.yml:7: node-version 20;/);
	assert.equal(workflowProblems(wf('        with: {', '          node-version: 20,', '        }')).length, 1);
});

test('a flow-mapping matrix axis named node-version is read: at the floor it passes, below it fails', () => {
	const use = '${{ matrix.node-version }}';
	assert.deepEqual(workflowProblems(flowMatrixWf('matrix: { node-version: [24, 24.24.0] }', use)), []);
	assert.deepEqual(workflowProblems(flowMatrixWf('matrix: { os: [ubuntu-latest], node-version: [ "24.x" ] }', use)), []);
	assert.match(workflowProblems(flowMatrixWf('matrix: { node-version: [20] }', use))[0], /x\.yml:4: node-version 20;/);
	assert.match(workflowProblems(flowMatrixWf('matrix: { os: [ubuntu-latest], node-version: [24.24.0, 24.22.3] }', use))[0], /x\.yml:4: node-version 24\.22\.3;/);
	assert.match(workflowProblems(flowMatrixWf('matrix: { os: [ubuntu-latest] }', use))[0], /x\.yml:7: .*gives matrix\.node-version no value/);
});

test('a flow-mapping matrix axis read through ${{ matrix.node }} is read: at the floor it passes, below it fails', () => {
	assert.deepEqual(workflowProblems(flowMatrixWf('matrix: { node: [24, 24.24.0] }')), []);
	assert.deepEqual(workflowProblems(flowMatrixWf('matrix: { shard: [1, 2], include: [{ node: 24.24.0, shard: 1 }] }')), []);
	assert.match(workflowProblems(flowMatrixWf('matrix: { node: [20] }'))[0], /x\.yml:4: matrix\.node \(a node-version\) 20;/);
	assert.match(workflowProblems(flowMatrixWf('matrix: { node: 22 }'))[0], /x\.yml:4: matrix\.node \(a node-version\) 22;/);
	assert.match(workflowProblems(flowMatrixWf('matrix: { shard: [1], include: [{ shard: 1, node: 24.22.3 }] }'))[0], /x\.yml:4: matrix\.node \(a node-version\) 24\.22\.3;/);
	assert.match(workflowProblems(flowMatrixWf('matrix: { os: [ubuntu-latest] }'))[0], /reads matrix\.node, but the workflow gives it no value/);
	// The block step form with a flow matrix, and the flow step form with a block matrix.
	assert.match(workflowProblems(matrixWf('        include: [{ node: 20 }]'))[0], /x\.yml:5: matrix\.node \(a node-version\) 20;/);
	assert.match(workflowProblems([{ where: 'w.yml', text: 'matrix:\n  node: [20]\nsteps:\n  - with: { node-version: "${{ matrix.node }}" }' }])[0], /w\.yml:2: matrix\.node \(a node-version\) 20;/);
});

test('a flow mapping the guard cannot read whole fails as unreadable, never passes', () => {
	assert.match(workflowProblems(flowMatrixWf('matrix: { node: [24.24.0,'))[0], /x\.yml:4: matrix\.node \(a node-version\) is in a flow mapping, with a list that does not close on its line/);
	assert.match(workflowProblems(wf('        with: { node-version: }'))[0], /x\.yml:6: node-version is in a flow mapping, with no value/);
	assert.match(workflowProblems(wf('        with: { node-version: { major: 20 } }'))[0], /x\.yml:6: node-version is a mapping/);
	assert.match(workflowProblems(wf('        with: { node-version: "20 }'))[0], /x\.yml:6: node-version is in a flow mapping, with a quote that does not close/);
	assert.equal(workflowProblems(wf('        with: { node-version: ${{ env.NODE }} }')).length, 1);
});

test('node-version-file may only name .tool-versions, the file the guard holds to the floor', () => {
	assert.deepEqual(workflowProblems(wf('          node-version-file: .tool-versions')), []);
	assert.deepEqual(workflowProblems(wf("          node-version-file: '.tool-versions' # held by toolVersionsProblems")), []);
	for (const file of ['.nvmrc', '.node-version', 'package.json', 'frontend/.tool-versions']) assert.match(workflowProblems(wf(`          node-version-file: ${file}`))[0], /x\.yml:6: node-version-file .*name \.tool-versions/, file);
});

test('yamlKeyValues reads a key as a scalar, a one-line list and a block list, and says what it cannot read', () => {
	assert.deepEqual(yamlKeyValues('a: 1 # one\n  - a: "2"\n\'a\': 3\nab: 9\n# a: 8', 'a'), [{ value: '1', line: 1 }, { value: '2', line: 2 }, { value: '3', line: 3 }]);
	assert.deepEqual(yamlKeyValues('a: [1, "2"]', 'a'), [{ value: '1', line: 1 }, { value: '2', line: 1 }]);
	assert.deepEqual(yamlKeyValues('a:\n- 1\n\n  - 2 # two\nb: 3', 'a'), [{ value: '1', line: 2 }, { value: '2', line: 4 }]);
	assert.deepEqual(yamlKeyValues('  a:\n  b: 1', 'a'), [{ unreadable: 'no value on its line and no list under it', line: 1 }]);
	assert.match(yamlKeyValues('a: [1,', 'a')[0].unreadable, /does not close/);
	assert.match(yamlKeyValues('a: [1,,2]', 'a')[0].unreadable, /empty item/);
	assert.deepEqual(yamlKeyValues('x: { a: 1, b: 2 }\ny: {b: 3, "a": [4, \'5\']} # a: 6\nz: [{ a: "${{ m.a }}" }, { ab: 7, ba: 8 }]', 'a'), [{ value: '1', line: 1 }, { value: '4', line: 2 }, { value: '5', line: 2 }, { value: '${{ m.a }}', line: 3 }]);
});

test('the running Node is refused below the floor and passed at it', () => {
	assert.deepEqual(runningNodeProblems('24.23.0'), []);
	assert.deepEqual(runningNodeProblems('26.15.1'), []);
	assert.match(runningNodeProblems('24.22.3')[0], /Node 24\.22\.3, which lacks V8 commit 7d5eb1df2a72/);
	assert.equal(runningNodeProblems('not-a-version').length, 1);
});

test("the evidence pack bundle README's floor is this one (the engine cannot import a script, so it repeats it)", () => {
	// packages/engine/src/evidence/bundle.ts writes REPRODUCE_NODE_FLOOR into every newly issued pack's README;
	// scripts/reproduce-pack refuses a re-run below NODE_FLOOR. One number, or the README sends a reader to a Node the command refuses.
	const m = /^export const REPRODUCE_NODE_FLOOR = '([^']+)';$/m.exec(readFileSync(join(REPO_ROOT, 'packages/engine/src/evidence/bundle.ts'), 'utf8'));
	assert.ok(m, 'packages/engine/src/evidence/bundle.ts no longer exports REPRODUCE_NODE_FLOOR as a string literal');
	assert.equal(m[1], NODE_FLOOR);
});

test("this checkout's pins hold the floor (package.json, .tool-versions, the workflows)", () => {
	assert.deepEqual(repoProblems(REPO_ROOT, NODE_FLOOR), []);
});

test(`the Node running the guards carries the fix (${process.versions.node}; floor ${NODE_FLOOR})`, () => {
	assert.deepEqual(runningNodeProblems(), []);
});
