// yaml_subset.mjs: the guards' own YAML reader, on the forms workflows are
// written in and on every workflow of this checkout. How a guard fails on text
// it cannot read is tested with that guard (check_node_floor.test.mjs).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { YamlUnreadable, parseYaml, scalarValue } from './yaml_subset.mjs';

test('parseYaml reads the YAML workflows are written in, with each line', () => {
	const plain = (n) => (n === null ? null : n.kind === 'map' ? Object.fromEntries(n.entries.map((e) => [e.key, plain(e.value)])) : n.kind === 'seq' ? n.items.map(plain) : n.value);
	const text = [
		'---',
		'name: CI # the name',
		"'on':",
		'  push: { branches: [main, "release/*"], tags: [] }',
		'  pull_request:',
		'env:',
		'  A: "a # not a comment: here"',
		"  B: 'it''s'",
		'  C: plain text: with a colon#and a hash',
		'  D: ${{ github.event_name == \'push\' && 1 || 0 }}',
		'jobs:',
		'  build:',
		'    needs:',
		'    - lint',
		'    - test',
		'    if: github.ref ==',
		"      'refs/heads/main'",
		'    steps:',
		'      - uses: actions/checkout@abc # v6',
		'        with:',
		'          fetch-depth: 0',
		'      - name: Run',
		'        run: |',
		'          set -euo pipefail',
		'',
		'          echo "key: value" # kept',
		'        shell: bash',
		'      - run: >-',
		'          one',
		'          two',
		'      -',
		'        name: last',
		'      - - nested',
		'        - list',
		'    strategy:',
		'      matrix:',
		'        shard: [1, 2,',
		'          3, # three',
		'        ]',
		'        include:',
		'          - { shard: 1, os: "ubuntu-latest" }'
	].join('\n');
	const tree = parseYaml(text);
	assert.deepEqual(plain(tree), {
		name: 'CI',
		on: { push: { branches: ['main', 'release/*'], tags: [] }, pull_request: null },
		env: { A: 'a # not a comment: here', B: "it's", C: 'plain text: with a colon#and a hash', D: "${{ github.event_name == 'push' && 1 || 0 }}" },
		jobs: {
			build: {
				needs: ['lint', 'test'],
				if: "github.ref == 'refs/heads/main'",
				steps: [{ uses: 'actions/checkout@abc', with: { 'fetch-depth': '0' } }, { name: 'Run', run: 'set -euo pipefail\n\necho "key: value" # kept', shell: 'bash' }, { run: 'one\ntwo' }, { name: 'last' }, ['nested', 'list']],
				strategy: { matrix: { shard: ['1', '2', '3'], include: [{ shard: '1', os: 'ubuntu-latest' }] } }
			}
		}
	});
	const build = tree.entries.find((e) => e.key === 'jobs').value.entries[0].value;
	const shard = build.entries.find((e) => e.key === 'strategy').value.entries[0].value.entries[0];
	assert.deepEqual([shard.line, ...shard.value.items.map((x) => x.line)], [37, 37, 37, 38]);
	assert.deepEqual(build.entries.find((e) => e.key === 'steps').value.items.map((x) => x.line), [19, 22, 28, 32, 33]);
	assert.equal(build.entries.find((e) => e.key === 'steps').value.items[1].entries[1].value.style, 'block');
	assert.equal(parseYaml(''), null);
	assert.equal(parseYaml('# only a comment\n\n'), null);
	assert.deepEqual(plain(parseYaml('a:\r\n  - 1\r\nb: 2\r\n')), { a: ['1'], b: '2' });
});

test('parseYaml reads every workflow in this checkout whole (none falls to the unreadable path)', () => {
	const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.github', 'workflows');
	const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
	assert.ok(files.length > 10);
	for (const f of files) {
		const tree = parseYaml(readFileSync(join(dir, f), 'utf8'));
		assert.ok(tree.entries.some((e) => e.key === 'jobs' && e.value?.kind === 'map' && e.value.entries.length > 0), f);
	}
});

test('a double-quoted escape is decoded, and one the reader does not know is refused with its line', () => {
	const value = (text) => parseYaml(text).entries[0].value.value;
	assert.equal(value('a: "x\\ty\\n\\"z\\" \\\\ \\/ \\x41\\u00e9"'), 'x\ty\n"z" \\ / A\u00e9');
	assert.equal(value("a: 'x\\ty'"), 'x\\ty');
	for (const bad of ['\\q', '\\x4', '\\u00g0']) assert.throws(() => parseYaml(`b: 1\na: "${bad}"`), (e) => e instanceof YamlUnreadable && e.line === 2 && /an escape this reader does not know/.test(e.message), bad);
});

test("scalarValue types a plain scalar by YAML 1.2's core schema, and a quoted or block one never", () => {
	const plain = (value) => scalarValue({ value, style: 'plain' });
	for (const [text, want] of [['24', 24], ['24.0', 24], ['-1.5e1', -15], ['+.5', 0.5], ['010', 10], ['0o10', 8], ['0x1F', 31], ['True', true], ['FALSE', false], ['~', null], ['Null', null], ['-.inf', -Infinity], ['.NaN', NaN]]) assert.ok(Object.is(plain(text), want), text);
	// Strings in YAML 1.2, whatever 1.1 made of them.
	for (const text of ['24.x', '24.24.0', 'yes', 'off', 'tRUE', '1_000', '0b1', '1e', '.', '-']) assert.equal(plain(text), text);
	for (const style of ['quoted', 'block']) for (const text of ['24', 'true', 'null', '']) assert.equal(scalarValue({ value: text, style }), text);
});
