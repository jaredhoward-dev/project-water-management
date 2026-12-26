#!/usr/bin/env node
// Print the cores and memory of the machine a CI job runs on, and the vitest
// worker count the configs' cap gives for those cores, as one line:
//
//   runner-report: cores=4 nproc=4 cpus=4 mem_total_mib=15990 mem_free_mib=14200 vitest_worker_cap=3 node=v24.15.0 arch=x64 cpu="AMD EPYC 7763 64-Core Processor"
//
// `cores` is os.availableParallelism(), the number vitest's own default and
// scripts/worker-cap.mjs both start from; `vitest_worker_cap` is that module's
// workerCap(cores), the same function the vitest configs call, so the log line
// is what the suites ran with (docs/testing.md § Memory). `nproc` is the
// coreutils command's answer (`na` where there is none) and `cpus` the logical
// processors the OS lists, printed beside it so a container CPU limit shows.
//
// Usage: node scripts/ci/runner_report.mjs [--summary]
//   --summary  also append a small table to $GITHUB_STEP_SUMMARY (one job
//              only, or a matrix would write a copy a shard).
// It never fails a job: a number it cannot read is printed as `na`.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { workerCap } from '../worker-cap.mjs';

const MIB = 1024 * 1024;

/** `nproc`'s answer, or null where the command is missing or prints no number. */
export function nprocCount() {
	try {
		const n = Number.parseInt(execFileSync('nproc', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }), 10);
		return Number.isInteger(n) && n > 0 ? n : null;
	} catch {
		return null;
	}
}

/** What this machine reports. */
export function readRunner() {
	const cpus = os.cpus();
	return {
		cores: os.availableParallelism(),
		nproc: nprocCount(),
		cpus: cpus.length,
		memTotalMib: Math.round(os.totalmem() / MIB),
		memFreeMib: Math.round(os.freemem() / MIB),
		node: process.version,
		arch: process.arch,
		cpuModel: cpus[0]?.model ?? null
	};
}

/**
 * @typedef {ReturnType<typeof readRunner>} Runner
 */

const orNa = (/** @type {unknown} */ v) => (v === null || v === undefined || v === '' ? 'na' : String(v));
/** One line, no quotes or line breaks from the CPU's name. */
const clean = (/** @type {string | null} */ s) => (s ?? '').replace(/["\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();

/** The log line. @param {Runner} r */
export function reportLine(r) {
	return [
		'runner-report:',
		`cores=${orNa(r.cores)}`,
		`nproc=${orNa(r.nproc)}`,
		`cpus=${orNa(r.cpus)}`,
		`mem_total_mib=${orNa(r.memTotalMib)}`,
		`mem_free_mib=${orNa(r.memFreeMib)}`,
		`vitest_worker_cap=${workerCap(r.cores)}`,
		`node=${orNa(r.node)}`,
		`arch=${orNa(r.arch)}`,
		`cpu="${clean(r.cpuModel) || 'na'}"`
	].join(' ');
}

/** The step summary's Markdown. @param {Runner} r */
export function summaryMarkdown(r) {
	return [
		'### Runner',
		'',
		'| | |',
		'|---|---|',
		`| Cores (\`os.availableParallelism()\`) | ${orNa(r.cores)} |`,
		`| \`nproc\` | ${orNa(r.nproc)} |`,
		`| Logical processors | ${orNa(r.cpus)} |`,
		`| Memory | ${orNa(r.memTotalMib)} MiB (${orNa(r.memFreeMib)} MiB free) |`,
		`| Vitest workers under the cap (\`scripts/worker-cap.mjs\`) | ${workerCap(r.cores)} |`,
		`| Node | ${orNa(r.node)} ${orNa(r.arch)} |`,
		`| CPU | ${(clean(r.cpuModel) || 'na').replace(/\|/g, '/')} |`,
		''
	].join('\n');
}

/**
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, runner?: Runner, log?: (line: string) => void }} [io]
 */
export function main(argv, io = {}) {
	const env = io.env ?? process.env;
	const log = io.log ?? console.log;
	const runner = io.runner ?? readRunner();
	log(reportLine(runner));
	if (argv.includes('--summary')) {
		const file = env.GITHUB_STEP_SUMMARY;
		if (!file) {
			log('runner-report: no GITHUB_STEP_SUMMARY, so no summary written');
		} else {
			try {
				appendFileSync(file, summaryMarkdown(runner) + '\n');
			} catch (err) {
				log(`runner-report: could not write the step summary (${err instanceof Error ? err.message : String(err)})`);
			}
		}
	}
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.exitCode = main(process.argv.slice(2));
}
