// check_node_floor.mjs: the repo's own Node pins stay at or past the release
// that fixed the V8 fault behind issue #973, and so does the Node running this.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { NODE_26_FLOOR, NODE_FLOOR, REPO_ROOT, atLeast, enginesProblems, hasFix, repoProblems, runningNodeProblems, sameValue, toolVersionsProblems, workflowProblems } from './check_node_floor.mjs';

const pkg = (node) => JSON.stringify(node === undefined ? {} : { engines: { node } });
const wf = (...lines) => [{ where: '.github/workflows/x.yml', text: ['jobs:', '  a:', '    steps:', '      - uses: actions/setup-node@abc # v7', '        with:', ...lines].join('\n') }];
// The same step with no `with:` yet, for the forms that write their own (a key twice in one mapping is unreadable).
const stepWf = (...lines) => [{ where: '.github/workflows/x.yml', text: ['jobs:', '  a:', '    steps:', '      - uses: actions/setup-node@abc # v7', '        name: Node', ...lines].join('\n') }];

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
	// A commented-out line is no key (the step's own node-version is what is read).
	assert.deepEqual(workflowProblems(wf('          node-version: 24', '          # node-version: 22')), []);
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
	assert.deepEqual(workflowProblems(matrixWf('        shard: [1, 2]', '        include:', '          - node: 24.24.0', '            shard: 1', '          - node: 24', '            shard: 2')), []);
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
	const text = (axis) => ['jobs:', '  a:', '    strategy:', '      matrix:', axis, '    steps:', '      - with:', '          node-version: ${{ matrix.node-version }}'].join('\n');
	assert.deepEqual(workflowProblems([{ where: 'w.yml', text: text('        node-version: [24, 24.24.0]') }]), []);
	assert.deepEqual(workflowProblems([{ where: 'w.yml', text: text('        node-version: [24, 22.x]') }]).map((p) => p.slice(0, 55)), ['w.yml:5: matrix.node-version (a node-version) 22.x; use']);
	assert.match(workflowProblems([{ where: 'w.yml', text: text('        os: [ubuntu-latest]') }])[0], /w\.yml:8: node-version reads matrix\.node-version, but its job's strategy\.matrix gives it no value/);
});

test('a node-version the guard cannot resolve fails: an axis with no values, another expression, an open list', () => {
	assert.match(workflowProblems(matrixWf('        os: [ubuntu-latest]'))[0], /x\.yml:9: node-version reads matrix\.node, but its job's strategy\.matrix gives it no value/);
	for (const expr of ['${{ env.NODE }}', '${{ inputs.node }}', '${{ vars.NODE_VERSION }}', '${{ matrix.node || 22 }}']) assert.equal(workflowProblems(wf(`          node-version: ${expr}`)).length, 1, expr);
	assert.match(workflowProblems(wf('          node-version:'))[0], /x\.yml:6: node-version is no value;/);
	assert.match(workflowProblems(wf('          node-version: |', '            20'))[0], /x\.yml:6: node-version is a block scalar;/);
	assert.match(workflowProblems(wf('          node-version:', '            major: 20'))[0], /x\.yml:6: node-version is a mapping;/);
	assert.match(workflowProblems(wf('          node-version: [24, [20]]'))[0], /x\.yml:6: node-version is a list with an item that is no plain value;/);
	// A list that goes on over lines is read to its end, each item with its own line.
	assert.deepEqual(workflowProblems(matrixWf('        node: [24.24.0, # the pin', '          24.x]')), []);
	assert.match(workflowProblems(matrixWf('        node: [24.24.0,', '          22.x]'))[0], /x\.yml:6: matrix\.node \(a node-version\) 22\.x;/);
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
	assert.deepEqual(workflowProblems(stepWf('        with: { node-version: 24 }')), []);
	assert.deepEqual(workflowProblems(stepWf("        with: { cache: pnpm, 'node-version': \"24.24.0\" } # pinned")), []);
	assert.deepEqual(workflowProblems(stepWf('        with: { node-version: [24, 24.23.0], cache: pnpm }')), []);
	assert.match(workflowProblems(stepWf('        with: { node-version: 20 }'))[0], /x\.yml:6: node-version 20;/);
	assert.match(workflowProblems(stepWf('        with: { cache: pnpm, node-version: 24.22.3 }'))[0], /x\.yml:6: node-version 24\.22\.3;/);
	assert.match(workflowProblems(stepWf('        with: {node-version: "22.x"}'))[0], /x\.yml:6: node-version 22\.x;/);
	assert.match(workflowProblems(stepWf('        with: { node-version: [24, 20] }'))[0], /x\.yml:6: node-version 20;/);
	// The same step written as one flow mapping, and a mapping that goes on over lines.
	assert.match(workflowProblems([{ where: 'w.yml', text: 'jobs:\n  a:\n    steps:\n      - { uses: actions/setup-node@abc, with: { node-version: 20 } }' }])[0], /w\.yml:4: node-version 20;/);
	assert.match(workflowProblems(stepWf('        with: {', '          cache: pnpm, node-version: 20', '        }'))[0], /x\.yml:7: node-version 20;/);
	assert.equal(workflowProblems(stepWf('        with: {', '          node-version: 20,', '        }')).length, 1);
});

test('a flow-mapping matrix axis named node-version is read: at the floor it passes, below it fails', () => {
	const use = '${{ matrix.node-version }}';
	assert.deepEqual(workflowProblems(flowMatrixWf('matrix: { node-version: [24, 24.24.0] }', use)), []);
	assert.deepEqual(workflowProblems(flowMatrixWf('matrix: { os: [ubuntu-latest], node-version: [ "24.x" ] }', use)), []);
	assert.match(workflowProblems(flowMatrixWf('matrix: { node-version: [20] }', use))[0], /x\.yml:4: matrix\.node-version \(a node-version\) 20;/);
	assert.match(workflowProblems(flowMatrixWf('matrix: { os: [ubuntu-latest], node-version: [24.24.0, 24.22.3] }', use))[0], /x\.yml:4: matrix\.node-version \(a node-version\) 24\.22\.3;/);
	assert.match(workflowProblems(flowMatrixWf('matrix: { os: [ubuntu-latest] }', use))[0], /x\.yml:7: node-version reads matrix\.node-version, but its job's strategy\.matrix gives it no value/);
});

test('a flow-mapping matrix axis read through ${{ matrix.node }} is read: at the floor it passes, below it fails', () => {
	assert.deepEqual(workflowProblems(flowMatrixWf('matrix: { node: [24, 24.24.0] }')), []);
	assert.deepEqual(workflowProblems(flowMatrixWf('matrix: { shard: [1, 2], include: [{ node: 24.24.0, shard: 1 }, { node: 24, shard: 2 }] }')), []);
	assert.match(workflowProblems(flowMatrixWf('matrix: { node: [20] }'))[0], /x\.yml:4: matrix\.node \(a node-version\) 20;/);
	assert.match(workflowProblems(flowMatrixWf('matrix: { node: 22 }'))[0], /x\.yml:4: matrix\.node \(a node-version\) 22;/);
	assert.match(workflowProblems(flowMatrixWf('matrix: { shard: [1], include: [{ shard: 1, node: 24.22.3 }] }'))[0], /x\.yml:4: matrix\.node \(a node-version\) 24\.22\.3;/);
	assert.match(workflowProblems(flowMatrixWf('matrix: { os: [ubuntu-latest] }'))[0], /x\.yml:7: node-version reads matrix\.node, but its job's strategy\.matrix gives it no value/);
	// The block step form with a flow matrix, and the flow step form with a block matrix.
	assert.match(workflowProblems(matrixWf('        include: [{ node: 20 }]'))[0], /x\.yml:5: matrix\.node \(a node-version\) 20;/);
	assert.match(workflowProblems([{ where: 'w.yml', text: 'jobs:\n  a:\n    strategy:\n      matrix:\n        node: [20]\n    steps:\n      - with: { node-version: "${{ matrix.node }}" }' }])[0], /w\.yml:5: matrix\.node \(a node-version\) 20;/);
});

test('a flow mapping the guard cannot read whole fails as unreadable, never passes', () => {
	// A list left open runs into the next line's `steps:`, which no flow list holds: the file is refused there.
	assert.match(workflowProblems(flowMatrixWf('matrix: { node: [24.24.0,'))[0], /x\.yml:5: this guard cannot read the file past here \(a `key: value` pair inside a flow list without braces\)/);
	assert.match(workflowProblems(stepWf('        with: { node-version: [24'))[0], /x\.yml:6: this guard cannot read the file past here \(a flow collection that does not close\)/);
	assert.match(workflowProblems(stepWf('        with: { node-version: }'))[0], /x\.yml:6: node-version is no value;/);
	assert.match(workflowProblems(stepWf('        with: { node-version: { major: 20 } }'))[0], /x\.yml:6: node-version is a mapping;/);
	assert.match(workflowProblems(stepWf('        with: { node-version: "20 }'))[0], /x\.yml:6: this guard cannot read the file past here \(a quote that does not close on its line\)/);
	assert.match(workflowProblems(stepWf('        with: { node-version: ${{ env.NODE }} }'))[0], /x\.yml:6: node-version \$\{\{ env\.NODE \}\};/);
	assert.equal(workflowProblems(stepWf('        with: { node-version: 24 } trailing')).length, 1);
});

test('node-version-file may only name .tool-versions, the file the guard holds to the floor', () => {
	assert.deepEqual(workflowProblems(wf('          node-version-file: .tool-versions')), []);
	assert.deepEqual(workflowProblems(wf("          node-version-file: '.tool-versions' # held by toolVersionsProblems")), []);
	for (const file of ['.nvmrc', '.node-version', 'package.json', 'frontend/.tool-versions']) assert.match(workflowProblems(wf(`          node-version-file: ${file}`))[0], /x\.yml:6: node-version-file .*name \.tool-versions/, file);
});

// The axis is the job's own. Before, `matrix.node` was every `node:` key in the file: another job's axis
// stood in for one this job never had (a pass that proved nothing), and an unrelated `node:` key was held as a version.
const twoJobs = (matrixA, matrixB, useB = '${{ matrix.node }}') => [
	{
		where: '.github/workflows/x.yml',
		text: ['jobs:', '  a:', '    strategy:', '      matrix:', `        ${matrixA}`, '    steps:', '      - with:', '          node-version: ${{ matrix.node }}', '  b:', '    strategy:', '      matrix:', `        ${matrixB}`, '    steps:', '      - with:', `          node-version: ${useB}`].join('\n')
	}
];

test("a matrix axis is read in the job that uses it: another job's axis of the same name neither stands in for it nor is held for it", () => {
	assert.deepEqual(workflowProblems(twoJobs('node: [24]', 'node: [24.24.0]')), []);
	// Job b reads matrix.node and has no such axis: job a's does not answer for it.
	assert.deepEqual(
		workflowProblems(twoJobs('node: [24]', 'os: [ubuntu-latest]')).map((p) => p.slice(0, 107)),
		[".github/workflows/x.yml:15: node-version reads matrix.node, but its job's strategy.matrix gives it no value"]
	);
	// Job b's `node` axis is something else (a count of worker nodes) and its node-version is plain: nothing reads it as a version.
	assert.deepEqual(workflowProblems(twoJobs('node: [24]', 'node: [1, 2, 3]', '24')), []);
	// A `node:` key outside any matrix (a service, an input) is no axis.
	assert.deepEqual(workflowProblems([{ where: 'w.yml', text: 'env:\n  node: 18\njobs:\n  a:\n    services:\n      node: { image: x }\n    steps:\n      - with: { node-version: 24 }' }]), []);
	// Each job's own below-floor leg is found, at its line.
	assert.deepEqual(
		workflowProblems(twoJobs('node: [24.22.3]', 'node: [22]')).map((p) => p.slice(0, 63)),
		['.github/workflows/x.yml:5: matrix.node (a node-version) 24.22.3', '.github/workflows/x.yml:12: matrix.node (a node-version) 22; us']
	);
	// The same axis read by two steps is reported once.
	const twice = ['jobs:', '  a:', '    strategy: { matrix: { node: [20] } }', '    steps:', '      - with: { node-version: "${{ matrix.node }}" }', '      - with: { node-version: "${{ matrix.node }}" }'].join('\n');
	assert.equal(workflowProblems([{ where: 'w.yml', text: twice }]).length, 1);
});

test('a matrix the guard cannot resolve to values fails: an expression, an include that is no list of mappings, a use outside any job', () => {
	const job = (...strategy) => [{ where: 'w.yml', text: ['jobs:', '  a:', ...strategy, '    steps:', '      - with:', '          node-version: ${{ matrix.node }}'].join('\n') }];
	assert.match(workflowProblems(job())[0], /w\.yml:5: node-version reads matrix\.node, but its job has no strategy\.matrix this guard can read/);
	assert.match(workflowProblems(job('    strategy:', '      matrix: ${{ fromJSON(needs.plan.outputs.matrix) }}'))[0], /w\.yml:7: node-version reads matrix\.node, but its job has no strategy\.matrix/);
	assert.match(workflowProblems(job('    strategy:', '      matrix:', '        node: [24]', '        include: ${{ fromJSON(inputs.legs) }}'))[0], /w\.yml:6: node-version reads matrix\.node, and this matrix's include is no list of mappings/);
	assert.match(workflowProblems(job('    strategy:', '      matrix:', '        node: ${{ fromJSON(inputs.nodes) }}'))[0], /w\.yml:5: matrix\.node \(a node-version\) \$\{\{ fromJSON/);
	assert.match(workflowProblems(job('    strategy:', '      matrix:', '        node:', '          - { major: 24 }'))[0], /w\.yml:5: matrix\.node \(a node-version\) is a list with an item that is no plain value/);
	assert.match(workflowProblems([{ where: 'w.yml', text: 'defaults:\n  with:\n    node-version: ${{ matrix.node }}\njobs: {}' }])[0], /w\.yml:3: node-version reads matrix\.node outside any job/);
	// An axis's values and an include entry's are both held.
	assert.match(workflowProblems(job('    strategy:', '      matrix:', '        node: [24]', '        include:', '          - { os: macos, node: 24.22.3 }'))[0], /w\.yml:7: matrix\.node \(a node-version\) 24\.22\.3;/);
});

// An action's input names are case-insensitive: `Node-Version: 20` is setup-node's node-version. Before, only the
// lower-case spelling was read, so any other passed unchecked.
test("an action input's name is read whatever its case: Node-Version and NODE-VERSION-FILE are held like node-version", () => {
	assert.match(workflowProblems(stepWf('        with: { Node-Version: 20 }'))[0], /x\.yml:6: node-version 20;/);
	assert.match(workflowProblems(wf('          NODE-VERSION: 24.22.3'))[0], /x\.yml:6: node-version 24\.22\.3;/);
	assert.match(workflowProblems(wf('          Node-Version: ${{ env.NODE }}'))[0], /x\.yml:6: node-version \$\{\{ env\.NODE \}\};/);
	assert.match(workflowProblems(wf('          Node-Version-File: .nvmrc'))[0], /x\.yml:6: node-version-file \.nvmrc; name \.tool-versions/);
	// At or past the floor they pass (positive control).
	assert.deepEqual(workflowProblems(stepWf('        with: { Node-Version: 24 }')), []);
	assert.deepEqual(workflowProblems(wf('          NODE-VERSION: 24.24.0')), []);
	assert.deepEqual(workflowProblems(wf('          Node-Version-File: .tool-versions')), []);
	// Two spellings in one `with:` are two keys to YAML: each is held.
	assert.equal(workflowProblems(wf('          node-version: 24', '          Node-Version: 20')).length, 1);
});

// `matrix.Node` reads the axis `node`: GitHub's names are case-insensitive. Before, the use "found no value" and failed.
test("a matrix axis is found whatever its case, in the use, the axis and an include entry, and its values are held", () => {
	const use = (expr, ...matrix) => [{ where: 'w.yml', text: matrixWf(...matrix)[0].text.replace('${{ matrix.node }}', expr) }];
	for (const expr of ['${{ matrix.Node }}', '${{ matrix.NODE }}', '${{ Matrix.node }}']) {
		assert.deepEqual(workflowProblems(use(expr, '        node: [24, 24.24.0]')), [], expr);
		assert.match(workflowProblems(use(expr, '        node: [24, 22]'))[0], /w\.yml:5: matrix\.(node|Node|NODE) \(a node-version\) 22;/, expr);
	}
	assert.deepEqual(workflowProblems(matrixWf('        Node: [24]')), []);
	assert.match(workflowProblems(matrixWf('        Node: [20]'))[0], /x\.yml:5: matrix\.node \(a node-version\) 20;/);
	// An include entry's name too: it gives the axis, and it pins one written in another case.
	assert.deepEqual(workflowProblems(matrixWf('        os: [a, b]', '        include:', '          - { OS: a, NODE: 24 }', '          - { Os: b, Node: 24 }')), []);
	assert.match(workflowProblems(matrixWf('        os: [a, b]', '        include:', '          - { OS: a, NODE: 24 }'))[0], /the leg os: b of its job's matrix gets no value/);
	assert.match(workflowProblems(matrixWf('        os: [a]', '        include:', '          - { NODE: 20 }'))[0], /x\.yml:7: matrix\.node \(a node-version\) 20;/);
	assert.deepEqual(workflowProblems(matrixWf('        os: [a, b]', '        exclude:', '          - OS: b', '        include:', '          - { os: a, node: 24 }')), []);
	// A name that only shares letters is another axis.
	assert.match(workflowProblems(matrixWf('        nodes: [24]'))[0], /reads matrix\.node, but its job's strategy\.matrix gives it no value/);
});

test('a matrix with two names that differ only in case fails, whichever is read; so does Include', () => {
	const clash = /x\.yml:6: node-version reads matrix\.node, and in its job's matrix node and Node differ only in case/;
	assert.match(workflowProblems(matrixWf('        node: [24]', '        Node: [24]'))[0], clash);
	assert.match(workflowProblems(matrixWf('        node: [24]', '        Node: [20]'))[0], clash);
	// Two spellings of another axis leave the legs as unclear.
	assert.match(workflowProblems(matrixWf('        node: [24]', '        os: [a]', '        OS: [b]'))[0], /x\.yml:7: .* os and OS differ only in case/);
	assert.match(workflowProblems(matrixWf('        include:', '          - { node: 24, Node: 20 }'))[0], /x\.yml:6: .* node and Node differ only in case/);
	assert.match(workflowProblems(matrixWf('        node: [24]', '        Include:', '          - { node: 24 }'))[0], /x\.yml:6: .* Include is include in another case/);
	assert.match(workflowProblems(matrixWf('        node: [24]', '        EXCLUDE:', '          - { node: 24 }'))[0], /x\.yml:6: .* EXCLUDE is exclude in another case/);
});

test('a matrix axis no node-version reads is not held, whatever it is called', () => {
	const text = ['jobs:', '  a:', '    strategy:', '      matrix:', '        Node-Version: [20]', '    steps:', '      - uses: actions/setup-node@abc', '        with:', '          node-version: 24'].join('\n');
	assert.deepEqual(workflowProblems([{ where: 'w.yml', text }]), []);
});

test('sameValue: typed YAML values where every reading agrees, undecided (null) where GitHub documents none', () => {
	const scalar = (text) => (text[0] === "'" ? { value: text.slice(1, -1), style: 'quoted' } : { value: text, style: 'plain' });
	const table = [
		[true, ['24', '24.0'], ['1', '1.'], ['1', '1e0'], ['16', '0x10'], ['true', 'True'], ['~', 'null'], ["'24'", "'24'"], ['linux', "'linux'"], ['0', '-0']],
		[false, ['24', '22'], ["'24'", "'24.0'"], ['a', 'b'], ['true', 'false'], ['24', "'22'"], ['24', 'linux'], ['true', "'true'"], ['.nan', '1'], ['null', 'a']],
		[null, ['24', "'24'"], ['24.0', "'24'"], ['1', 'true'], ['0', 'null'], ['0', "''"], ['null', 'false'], ['linux', 'Linux'], ['.nan', '.nan']]
	];
	for (const [want, ...pairs] of table) {
		for (const [a, b] of pairs) {
			assert.equal(sameValue(scalar(a), scalar(b)), want, `${a} against ${b}`);
			assert.equal(sameValue(scalar(b), scalar(a)), want, `${b} against ${a}`);
		}
	}
});

// Before, `1.0` and `1` were two values: this include entry was a leg of its own and the leg shard: 1 had no Node.
test('include and exclude entries match by value, not by how it is written', () => {
	assert.deepEqual(workflowProblems(matrixWf('        shard: [1, 2]', '        include:', '          - { shard: 1.0, node: 24 }', '          - { shard: 2e0, node: 24 }')), []);
	assert.deepEqual(workflowProblems(matrixWf('        lts: [true]', '        include:', '          - { lts: True, node: 24 }')), []);
	assert.deepEqual(workflowProblems(matrixWf('        os: [a, "b"]', '        exclude:', "          - os: 'b'", '        include:', '          - { os: "a", node: 24 }')), []);
	assert.deepEqual(workflowProblems(matrixWf('        shard: [1, 2]', '        exclude:', '          - shard: 2.0', '        include:', '          - { shard: 1, node: 24 }')), []);
	// Quoted, '1' and '1.0' are two strings: the entry is a leg of its own.
	assert.match(workflowProblems(matrixWf("        shard: ['1']", '        include:', "          - { shard: '1.0', node: 24 }"))[0], /the leg shard: 1 of its job's matrix gets no value/);
});

test('a match that turns on values GitHub does not document as equal or not fails, and one another pair settles does not', () => {
	const open = /cannot work out the legs of its job's matrix \(x\.yml:\d+: .* may be one value or two to GitHub/;
	const at = (...matrix) => [{ where: 'x.yml', text: matrixWf(...matrix)[0].text }];
	assert.match(workflowProblems(at('        os: [linux]', '        include:', '          - { os: Linux, node: 24 }'))[0], open);
	assert.match(workflowProblems(at('        shard: [1, 2]', '        exclude:', "          - shard: '2'", '        include:', '          - { shard: 1, node: 24 }'))[0], open);
	assert.match(workflowProblems(at('        lts: [true]', '        include:', '          - { lts: 1, node: 24 }'))[0], open);
	// `os: b` fits no leg whatever 1 against '1' is, in either order of the pairs.
	for (const item of ["{ shard: '1', os: b, node: 24 }", "{ os: b, shard: '1', node: 24 }"]) assert.deepEqual(workflowProblems(at('        shard: [1]', '        os: [a]', '        include:', `          - ${item}`, '          - node: 24')), [], item);
});

// Before, one `include` entry with the axis made it "given": `os: [a, b]` with `include: [{ os: a, node: 24 }]`
// passed, though leg b gets an empty node-version and setup-node leaves the runner's own Node.
test('every leg of the matrix must get the axis a node-version reads: an include entry that reaches only some legs fails', () => {
	const some = workflowProblems(matrixWf('        os: [a, b]', '        include:', '          - { os: a, node: 24 }'));
	assert.equal(some.length, 1);
	assert.match(some[0], /x\.yml:11: node-version reads matrix\.node, but the leg os: b of its job's matrix gets no value for it/);
	// Below the floor as well: the value and the leg without one are both reported.
	const low = workflowProblems(matrixWf('        os: [a, b]', '        include:', '          - { os: a, node: 20 }'));
	assert.equal(low.length, 2);
	assert.match(low[0], /x\.yml:7: matrix\.node \(a node-version\) 20;/);
	assert.match(low[1], /the leg os: b of its job's matrix gets no value/);
	// The old positive control was this hole: shard 2 got nothing.
	assert.match(workflowProblems(matrixWf('        shard: [1, 2]', '        include:', '          - node: 24.24.0', '            shard: 1'))[0], /the leg shard: 2 of its job's matrix gets no value/);
});

test('include entries that reach every leg pass: one per leg, one with no axis of the matrix, an exclude that drops the bare leg (positive control)', () => {
	assert.deepEqual(workflowProblems(matrixWf('        os: [a, b]', '        include:', '          - { os: a, node: 24 }', '          - { os: b, node: 24.24.0 }')), []);
	assert.deepEqual(workflowProblems(matrixWf('        os: [a, b]', '        shard: [1, 2]', '        include:', '          - node: 24')), []);
	assert.deepEqual(workflowProblems(matrixWf('        os: [a, b]', '        exclude:', '          - os: b', '        include:', '          - { os: a, node: 24 }')), []);
	// A real axis, and include entries that only extend its legs or bring their own value.
	assert.deepEqual(workflowProblems(matrixWf('        node: [24, 24.24.0]', '        include:', '          - { node: 24, experimental: true }', '          - { node: 24.23.0, os: macos }')), []);
	// include alone: each entry is a leg.
	assert.deepEqual(workflowProblems(matrixWf('        include:', '          - { node: 24 }', '          - { node: 24.24.0, os: macos }')), []);
});

test("GitHub's include rules are followed: a new combination has only its own keys, is never extended, and exclude runs first", () => {
	// `os: b` fits no original leg, so it is a leg of its own, without the real axis `node`.
	assert.match(workflowProblems(matrixWf('        node: [24]', '        os: [a]', '        include:', '          - os: b'))[0], /the leg added by the include entry at line 8 \(os: b\) of its job's matrix gets no value/);
	// A later entry does not extend that new leg: it makes another.
	const two = workflowProblems(matrixWf('        os: [a]', '        include:', '          - os: b', '          - { os: b, node: 24 }', '          - { os: a, node: 24 }'));
	assert.equal(two.length, 1);
	assert.match(two[0], /the leg added by the include entry at line 7 \(os: b\)/);
	// include alone, one entry without the axis.
	assert.match(workflowProblems(matrixWf('        include:', '          - { node: 24 }', '          - { os: macos }'))[0], /the leg added by the include entry at line 7 \(os: macos\)/);
	// exclude removes a leg before include is applied, so the entry for it becomes a leg of its own (with its value).
	assert.deepEqual(workflowProblems(matrixWf('        os: [a, b]', '        exclude:', '          - os: b', '        include:', '          - { os: a, node: 24 }', '          - { os: b, node: 24 }')), []);
	// An exclude that matches nothing leaves the bare leg.
	assert.match(workflowProblems(matrixWf('        os: [a, b]', '        exclude:', '          - os: c', '        include:', '          - { os: a, node: 24 }'))[0], /the leg os: b of/);
});

test('a matrix whose legs the guard cannot work out fails as unreadable when an include is what gives the axis', () => {
	const cannot = /node-version reads matrix\.node, but this guard cannot work out the legs of its job's matrix/;
	assert.match(workflowProblems(matrixWf('        os: ${{ fromJSON(inputs.os) }}', '        include:', '          - { os: a, node: 24 }'))[0], cannot);
	assert.match(workflowProblems(matrixWf('        os: [a, "${{ inputs.os }}"]', '        include:', '          - { os: a, node: 24 }'))[0], cannot);
	assert.match(workflowProblems(matrixWf('        os: [a]', '        exclude: ${{ fromJSON(inputs.skip) }}', '        include:', '          - { os: a, node: 24 }'))[0], cannot);
	assert.match(workflowProblems(matrixWf('        os: [a]', '        include:', '          - { os: "${{ inputs.os }}", node: 24 }'))[0], cannot);
	// 1 and '1' are a number and a string: GitHub's docs do not say whether they match here.
	assert.match(workflowProblems(matrixWf('        shard: [1]', '        include:', "          - { shard: '1', node: 24 }"))[0], cannot);
});

// setup-node with neither input leaves whichever Node the runner image has. Before, the guard read only the keys that were there.
test('a setup-node step with no node-version and no node-version-file fails; with either it passes', () => {
	assert.match(workflowProblems(stepWf())[0], /x\.yml:4: actions\/setup-node with no node-version and no node-version-file/);
	assert.match(workflowProblems(stepWf('        with:', '          cache: pnpm'))[0], /x\.yml:4: actions\/setup-node with no node-version/);
	assert.match(workflowProblems([{ where: 'w.yml', text: 'jobs:\n  a:\n    steps:\n      - uses: Actions/Setup-Node@abc\n' }])[0], /w\.yml:4: actions\/setup-node with no node-version/);
	assert.match(workflowProblems(wf("          node-version: ''"))[0], /x\.yml:6: node-version ;/);
	assert.deepEqual(workflowProblems(stepWf('        with: { NODE-VERSION: 24 }')), []);
	assert.deepEqual(workflowProblems(wf('          node-version-file: .tool-versions')), []);
	// Another action is not setup-node.
	assert.deepEqual(workflowProblems([{ where: 'w.yml', text: 'jobs:\n  a:\n    steps:\n      - uses: actions/checkout@abc\n      - uses: someone/setup-node-like@abc\n' }]), []);
});

// Before, a key after `{` or `,` was read as YAML wherever it stood: a script's JSON or a sentence in a string failed the guard.
test('text that is not YAML is not read as YAML: a run script, a folded string, a quoted string, a comment', () => {
	const steps = (...lines) => [{ where: 'w.yml', text: ['jobs:', '  a:', '    steps:', ...lines].join('\n') }];
	assert.deepEqual(workflowProblems(steps('      - run: |', '          echo \'{ "node-version": 18 }\' > old.json', '          node-version: 18', '          - with: { node-version: 20 }', '', '            node-version-file: .nvmrc', '      - with: { node-version: 24 }')), []);
	assert.deepEqual(workflowProblems(steps('      - name: write', '        run: >-', '          printf "%s" "{ a: 1, node-version: 16 }"', '        env: { A: "x, node-version: 14", B: \'{ node-version: 12 }\' }', '      - run: echo "{ node-version: 10 }" # , node-version: 8', '      - name: "why, node-version: 6"')), []);
	assert.deepEqual(workflowProblems(steps('      - |', '        { node-version: 18 }', '      - run: |2', '            node-version: 18', '          node-version: 18')), []);
	// The script ends where its indentation does: the key after it is YAML again (and so is one after a quote closes).
	assert.match(workflowProblems(steps('      - run: |', '          echo \'{ "node-version": 24 }\'', '', '        with:', '          node-version: 20'))[0], /w\.yml:8: node-version 20;/);
	assert.match(workflowProblems(steps('      - run: |-', '          node-version: 24', '      - with: { name: "node-version: 24", node-version: 20 }'))[0], /w\.yml:6: node-version 20;/);
	assert.match(workflowProblems(steps('      - run: >+ # keep', '          node-version: 24', '        with: { "node-version": \'22\' }'))[0], /w\.yml:6: node-version 22;/);
});

test('a file the reader cannot read fails whole, with the line: it never passes on what it skipped', () => {
	const unreadable = (text, why) => {
		const problems = workflowProblems([{ where: 'w.yml', text }]);
		assert.equal(problems.length, 1, text);
		assert.match(problems[0], /this guard cannot read the file past here/, text);
		assert.ok(problems[0].includes(why), `${text}: ${problems[0]}`);
	};
	unreadable('jobs:\n  a: &job\n    steps: []\n  b: *job', 'w.yml:2: ');
	unreadable('jobs:\n  a:\n    <<: { steps: [] }', 'a key this guard does not read (<<)');
	unreadable('jobs:\n  a:\n    with: !!map { node-version: 20 }', 'w.yml:3: ');
	unreadable('jobs:\n\ta:\n    steps: []', 'a tab in the indentation');
	unreadable('jobs:\n  a:\n    with:\n      node-version: 24\n      node-version: 20', 'the key node-version twice in one mapping');
	unreadable('jobs:\n  a:\n    with: { node-version: 24, node-version: 20 }', 'the key node-version twice in one mapping');
	unreadable('jobs:\n  a:\n    name: "open\n    with: { node-version: 20 }', 'a quote that does not close on its line');
	unreadable('jobs:\n  a:\n    with:\n      node-version: 24\n        cache: pnpm', 'a key or a list item under a plain value');
	unreadable('jobs:\n  a:\n      steps: []\n    with: { node-version: 20 }', 'a line indented deeper than the mapping it follows');
	unreadable('- a\njobs:\n  a:\n    with: { node-version: 20 }', 'a line that fits no mapping or list above it');
	unreadable('jobs: {}\n---\njobs:\n  a:\n    with: { node-version: 20 }', 'a second YAML document');
	unreadable('jobs:\n  a:\n    run: |x\n      echo', 'a block scalar header');
	unreadable('jobs:\n  a:\n    ? [complex]\n    : 1', 'w.yml:3: ');
	assert.match(workflowProblems([{ where: 'w.yml', text: '# nothing\n' }])[0], /w\.yml:1: not a YAML mapping/);
	assert.match(workflowProblems([{ where: 'w.yml', text: '- a\n- b' }])[0], /w\.yml:1: not a YAML mapping/);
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
