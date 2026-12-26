// scripts/ci/runner_report.mjs (CI's cores-and-memory line) and
// scripts/worker-cap.mjs (the vitest worker cap it prints). No network.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_WORKERS, workerCap } from '../worker-cap.mjs';
import { main, readRunner, reportLine, summaryMarkdown } from './runner_report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const SCRIPT = join(HERE, 'runner_report.mjs');

const RUNNER = {
	cores: 4,
	nproc: 4,
	cpus: 4,
	memTotalMib: 15990,
	memFreeMib: 14200,
	node: 'v24.15.0',
	arch: 'x64',
	cpuModel: 'Example  CPU "X"\n 64-Core'
};

test('the cap is min(4, cores − 1), never under 1', () => {
	assert.equal(MAX_WORKERS, 4);
	assert.deepEqual(
		[1, 2, 3, 4, 5, 6, 8, 16, 20, 64].map((c) => workerCap(c)),
		[1, 1, 2, 3, 4, 4, 4, 4, 4, 4]
	);
	assert.equal(workerCap(0), 1);
});

test('with no argument the cap reads this machine', () => {
	assert.equal(workerCap(), workerCap(os.availableParallelism()));
});

test('every capped vitest config takes the cap from scripts/worker-cap.mjs', () => {
	for (const config of ['backend/vitest.config.ts', 'frontend/vitest.config.ts', 'packages/engine/vitest.config.ts']) {
		const text = readFileSync(join(ROOT, config), 'utf8');
		assert.match(text, /import \{ workerCap[^}]*\} from '(\.\.\/)+scripts\/worker-cap\.mjs';/, `${config} imports workerCap`);
		assert.match(text, /maxWorkers: (workerCap\(\)|workers\b)/, `${config} sets maxWorkers from it`);
		assert.doesNotMatch(text, /availableParallelism/, `${config} computes no cap of its own`);
	}
});

test('the line is one line of key=value pairs with the cap for its cores', () => {
	assert.equal(
		reportLine(RUNNER),
		'runner-report: cores=4 nproc=4 cpus=4 mem_total_mib=15990 mem_free_mib=14200 vitest_worker_cap=3 node=v24.15.0 arch=x64 cpu="Example CPU X 64-Core"'
	);
	assert.match(reportLine({ ...RUNNER, cores: 16 }), / vitest_worker_cap=4 /);
	assert.match(reportLine({ ...RUNNER, cores: 2 }), / vitest_worker_cap=1 /);
});

test('a number the machine does not give is "na", not a failure', () => {
	const line = reportLine({ ...RUNNER, nproc: null, cpuModel: null });
	assert.match(line, / nproc=na /);
	assert.match(line, / cpu="na"$/);
});

test('this machine reports whole positive numbers', () => {
	const r = readRunner();
	for (const key of /** @type {const} */ (['cores', 'memTotalMib'])) {
		assert.ok(Number.isInteger(r[key]) && r[key] > 0, `${key}=${r[key]}`);
	}
	assert.equal(r.cores, os.availableParallelism());
	assert.match(reportLine(r), /^runner-report: cores=\d+ nproc=(\d+|na) cpus=\d+ mem_total_mib=\d+ mem_free_mib=\d+ vitest_worker_cap=[1-4] node=v\d+\.\d+\.\d+\S* arch=\S+ cpu=".*"$/);
});

test('--summary appends a table to GITHUB_STEP_SUMMARY; without it nothing is written', () => {
	const dir = mkdtempSync(join(os.tmpdir(), 'runner-report-test-'));
	const file = join(dir, 'summary.md');
	/** @type {string[]} */
	const lines = [];
	const log = (/** @type {string} */ l) => lines.push(l);
	assert.equal(main([], { env: { GITHUB_STEP_SUMMARY: file }, runner: RUNNER, log }), 0);
	assert.throws(() => readFileSync(file), /ENOENT/);
	assert.equal(main(['--summary'], { env: { GITHUB_STEP_SUMMARY: file }, runner: RUNNER, log }), 0);
	const written = readFileSync(file, 'utf8');
	assert.equal(written, summaryMarkdown(RUNNER) + '\n');
	assert.match(written, /\| Cores \(`os\.availableParallelism\(\)`\) \| 4 \|/);
	assert.match(written, /\| Vitest workers under the cap \(`scripts\/worker-cap\.mjs`\) \| 3 \|/);
	assert.match(written, /\| Memory \| 15990 MiB \(14200 MiB free\) \|/);
	assert.deepEqual(lines, [reportLine(RUNNER), reportLine(RUNNER)]);
});

test('--summary with no file, or one it cannot write, still exits 0 and says so', () => {
	/** @type {string[]} */
	const lines = [];
	const log = (/** @type {string} */ l) => lines.push(l);
	assert.equal(main(['--summary'], { env: {}, runner: RUNNER, log }), 0);
	assert.match(lines[1], /no GITHUB_STEP_SUMMARY/);
	const dir = mkdtempSync(join(os.tmpdir(), 'runner-report-test-'));
	assert.equal(main(['--summary'], { env: { GITHUB_STEP_SUMMARY: join(dir, 'missing', 'summary.md') }, runner: RUNNER, log }), 0);
	assert.match(lines[3], /could not write the step summary/);
});

test('run as CI runs it, it prints the line first and exits 0', () => {
	const out = execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
	assert.match(out.split('\n')[0], /^runner-report: cores=\d+ /);
});

/** Each job's text in a workflow file, by job id. @param {string} file */
function workflowJobs(file) {
	const text = readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8');
	/** @type {Record<string, string>} */
	const jobs = {};
	let name = '';
	for (const line of text.slice(text.indexOf('\njobs:')).split('\n')) {
		const m = /^ {2}([a-z0-9-]+):\s*$/.exec(line);
		if (m) name = m[1];
		else if (name) jobs[name] = (jobs[name] ?? '') + line + '\n';
	}
	return jobs;
}
/** The job's steps that run the report. @param {Record<string, string>} jobs @param {string} job */
const reportCalls = (jobs, job) => [...(jobs[job] ?? '').matchAll(/run: node scripts\/ci\/runner_report\.mjs( --summary)?\n/g)];

test('each job that runs a suite prints the line, and one writes the summary', () => {
	const jobs = workflowJobs('ci.yml');
	for (const job of ['test', 'test-west', 'db-test', 'e2e', 'verify']) {
		assert.equal(reportCalls(jobs, job).length, 1, `${job} prints the runner line once`);
	}
	const withSummary = Object.keys(jobs).filter((job) => reportCalls(jobs, job).some((c) => c[1]));
	assert.deepEqual(withSummary, ['test'], 'only the unit job writes the step summary (a matrix would write a copy a shard)');
});

test("the weekly coverage workflow's jobs print the line too, before their suite, and leave the summary to the coverage table", () => {
	const jobs = workflowJobs('coverage.yml');
	// Every job there runs vitest: a new one must print the line and be named here.
	assert.deepEqual(Object.keys(jobs), ['unit', 'db']);
	for (const [job, suite] of [['unit', 'run: pnpm test:coverage\n'], ['db', 'run: pnpm test:backend:db:coverage\n']]) {
		const calls = reportCalls(jobs, job);
		assert.equal(calls.length, 1, `${job} prints the runner line once`);
		assert.equal(calls[0][1], undefined, `${job} writes no runner table: its step summary is the coverage report`);
		const at = jobs[job].indexOf(suite);
		assert.ok(at > 0, `${job} runs ${suite.trim()}`);
		assert.ok(/** @type {number} */ (calls[0].index) < at, `${job} prints the line before its suite`);
		assert.ok(jobs[job].indexOf('run: pnpm install --frozen-lockfile\n') < /** @type {number} */ (calls[0].index), `${job} prints the line after the install`);
	}
});
