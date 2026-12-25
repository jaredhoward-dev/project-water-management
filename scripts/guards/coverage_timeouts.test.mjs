// A unit test's own timeout scales with coverage, or it isn't there
// (scripts/guards/coverage_timeouts.mjs, docs/testing.md § Coverage). The
// first half tests the reader on invented sources; the second holds the repo
// to the rule, and both vitest configs to the one factor.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { COVERAGE_SLOWDOWN_FACTOR, coverageSlowdown } from '../coverage-slowdown.mjs';
import { PENDING, problems, timeouts, unitTestFiles, unscaled } from './coverage_timeouts.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const src = (...lines) => lines.join('\n') + '\n';

describe('reading a test file’s timeouts', () => {
	it('refuses a plain number after the test, in its options, and wrapped onto its own line', () => {
		const bad = unscaled(
			src(
				"describe('a suite', () => {",
				"\tit('runs the engine', () => {",
				'\t\texpect(run()).toBe(1);',
				'\t}, 60_000);',
				"\tit('fits', { timeout: 120_000 }, () => {",
				'\t\tfit();',
				'\t});',
				'\tit(',
				"\t\t'rebuilds the fixture',",
				'\t\tasync () => {',
				'\t\t\tawait build();',
				'\t\t},',
				'\t\t300_000',
				'\t);',
				'});'
			)
		);
		assert.deepEqual(
			bad.map((t) => [t.line, t.expr, t.shape, t.call]),
			[
				[4, '60_000', 'trailing', 'it'],
				[5, '120_000', 'option', 'it'],
				[13, '300_000', 'wrapped', 'it']
			]
		);
	});

	it('refuses one on a hook, on test.each and under a loop, and arithmetic without the factor', () => {
		const bad = unscaled(
			src(
				'beforeAll(() => {',
				'\texamples = build();',
				'}, 60_000);',
				'for (const ex of examples) {',
				'\ttest.each([',
				'\t\t[1, 2],',
				'\t\t[3, 4]',
				"\t])('adds %i', (a, b) => {",
				'\t\tadd(a, b);',
				'\t}, 2 * 60_000);',
				'}'
			)
		);
		assert.deepEqual(
			bad.map((t) => [t.line, t.expr, t.call]),
			[
				[3, '60_000', 'beforeAll'],
				[10, '2 * 60_000', 'test']
			]
		);
	});

	it('accepts the factor: imported, read from the environment in place, or through a constant the file names', () => {
		const source = src(
			"import { COVERAGE_SLOWDOWN } from './testing/coverageSlowdown';",
			'const slow = Number(process.env.COVERAGE_SLOWDOWN ?? 1);',
			"it('a', () => {",
			'\ta();',
			'}, 60_000 * COVERAGE_SLOWDOWN);',
			"it('b', { timeout: 240_000 * slow }, () => {",
			'\tb();',
			'});',
			'beforeAll(() => {',
			'\tc();',
			'}, 120_000 * Number(process.env.COVERAGE_SLOWDOWN ?? 1));'
		);
		assert.deepEqual(unscaled(source), []);
		assert.deepEqual(
			timeouts(source).map((t) => [t.line, t.scaled]),
			[
				[5, true],
				[6, true],
				[11, true]
			]
		);
	});

	it('does not take another constant for the factor', () => {
		const bad = unscaled(src('const slower = 3;', "it('a', () => {", '\ta();', '}, 60_000 * slower);'));
		assert.deepEqual(
			bad.map((t) => t.expr),
			['60_000 * slower']
		);
	});

	it('leaves alone a timeout with no number in it, and numbers that are no test’s timeout', () => {
		const source = src(
			"it('a shard', () => {",
			'\tsoak();',
			'}, shardTimeoutMs(to - from));',
			"it('waits', async () => {",
			'\tawait new Promise((resolve) => {',
			'\t\tsetTimeout(resolve, 5);',
			'\t}, 1_000);',
			'\tconst got = points.map((p) => {',
			'\t\treturn grid(p);',
			'\t}, 10_000);',
			"\texpect(parse('-- migrate: statement_timeout = 900s')).toEqual({ timeout: 900 });",
			'});'
		);
		assert.deepEqual(unscaled(source), []);
	});
});

describe('the rule over a set of files', () => {
	const files = {
		'packages/engine/src/a.test.ts': src("it('a', () => {", '\ta();', '}, 300_000);'),
		'packages/engine/src/b.test.ts': src("it('b', () => {", '\tb();', '});'),
		'backend/src/c.test.ts': src("it('c', () => {", '\tc();', '}, 30_000 * COVERAGE_SLOWDOWN);')
	};
	const run = (pending, over = files) => problems(root, { pending, files: Object.keys(over), read: (rel) => over[rel] });

	it('names the file, the line and the fix', () => {
		const out = run([]);
		assert.equal(out.length, 1);
		assert.match(out[0], /^packages\/engine\/src\/a\.test\.ts:3: timeout 300_000 is not multiplied by COVERAGE_SLOWDOWN/);
		assert.match(out[0], /300_000 \* COVERAGE_SLOWDOWN/);
	});

	it('lets a pending file through, until it is fixed or gone', () => {
		assert.deepEqual(run(['packages/engine/src/a.test.ts']), []);
		assert.match(run(['packages/engine/src/a.test.ts', 'packages/engine/src/b.test.ts']).join('\n'), /b\.test\.ts: every timeout scales now; take it off PENDING/);
		assert.match(run(['packages/engine/src/gone.test.ts']).join('\n'), /gone\.test\.ts: on PENDING but not a unit test file/);
	});
});

describe('the unit projects', () => {
	const files = unitTestFiles(root);

	it('are the engine’s and the backend’s unit tests: the perf projects and the DB tests are exempt', () => {
		assert.ok(files.includes('packages/engine/src/run.invariants.test.ts'));
		assert.ok(files.includes('backend/src/delineation/channelArchive.test.ts'));
		assert.ok(files.includes('backend/scripts/examples/catchments.test.ts'));
		assert.ok(files.includes('packages/engine/src/fuzz/shard.test.ts'));
		assert.deepEqual(
			files.filter((f) => /\.perf\.test\.ts$|\.db\.test\.ts$/.test(f)),
			[]
		);
		// They exist, so the filter is doing the work.
		assert.match(read('backend/vitest.config.ts'), /'src\/\*\*\/\*\.perf\.test\.ts'/);
		assert.match(read('packages/engine/vitest.config.ts'), /'src\/\*\*\/\*\.perf\.test\.ts'/);
	});

	it('set no timeout a coverage run does not scale', () => {
		assert.deepEqual(problems(root), []);
	});

	it('the pending list holds only files that still need the fix', () => {
		for (const rel of PENDING) assert.ok(unscaled(read(rel)).length > 0, rel);
	});
});

describe('scripts/coverage-slowdown.mjs', () => {
	it('is 1 without coverage and the factor with it, however the flag is spelled', () => {
		assert.equal(coverageSlowdown(['node', 'vitest', 'run']), 1);
		assert.equal(coverageSlowdown(['node', 'vitest', 'run', '--coverage']), COVERAGE_SLOWDOWN_FACTOR);
		assert.equal(coverageSlowdown(['node', 'vitest', 'run', '--coverage.reportsDirectory=coverage/db']), COVERAGE_SLOWDOWN_FACTOR);
		assert.equal(coverageSlowdown(['node', 'vitest', 'run', '--coverageish']), 1);
		assert.ok(COVERAGE_SLOWDOWN_FACTOR > 1);
	});

	it('is where both vitest configs take the factor from, and hand it to the tests', () => {
		for (const [config, path] of [
			['packages/engine/vitest.config.ts', '../../scripts/coverage-slowdown.mjs'],
			['backend/vitest.config.ts', '../scripts/coverage-slowdown.mjs']
		]) {
			const text = read(config);
			assert.ok(text.includes(`from '${path}'`), `${config} imports the factor`);
			assert.match(text, /COVERAGE_SLOWDOWN: String\(coverageSlowdown\)/, `${config} hands it to the tests`);
			assert.doesNotMatch(text, /includes\('--coverage'\)/, `${config} keeps no factor of its own`);
			assert.match(text, /testTimeout: [\d_]+ \* coverageSlowdown/, `${config} scales the unit guard`);
		}
	});

	it('is read by each workspace’s helper under the same name', () => {
		for (const helper of ['packages/engine/src/testing/coverageSlowdown.ts', 'backend/src/__tests__/coverageSlowdown.ts']) {
			assert.match(read(helper), /export const COVERAGE_SLOWDOWN = Number\(process\.env\.COVERAGE_SLOWDOWN \?\? 1\);/, helper);
		}
	});
});
