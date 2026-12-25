// V8 stress guard for issue #973 (docs/engine-audit.md V2): the engine's
// invented catchment, run and captured in child processes under
// `node --stress-compaction`, must give the same summary.unitEwr, and the
// same output, as an unstressed child on the same Node binary.
//
// Under Node 24's V8 with that flag, while unitEwrMet's day loop and the
// row it returns sat together in its per-unit callback, now and then the
// first unit's EWR required, met and outflow came out as the next unit's
// under its own id, with its own day count and every daily series right.
// The mechanism is not known (not V1's: the loop's own sums were right).
// network/unitEwr.ts keeps the loop in its own function (unitEwrOver), an
// empirical workaround: 0 of 720 stressed runs against about 20 of 720.
//
// In the `perf` project, not `pnpm test`, for assurance-jit.perf.test.ts's
// reasons: the fault depends on JIT and GC timing, so the stress is
// probabilistic, and it needs the machine to itself. Run it alone with
// `pnpm test:backend:perf`. The harness's unstressed half is
// unit-ewr-jit.test.ts, in the unit suite.
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UnitEwrJitRun } from './unit-ewr-jit.child.js';

const run = promisify(execFile);
const CHILDREN = 4;
const RUNS = 60;

let dir = '';
let bundle = '';

async function child(flags: string[], runs: number): Promise<UnitEwrJitRun[]> {
	const { stdout } = await run(process.execPath, [...flags, bundle, String(runs)], { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
	return stdout
		.trim()
		.split('\n')
		.map((l) => JSON.parse(l) as UnitEwrJitRun);
}

describe('unit EWR sums under V8 compaction stress (issue #973)', () => {
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), 'wm-unit-ewr-jit-'));
		bundle = join(dir, 'unit-ewr-jit.child.mjs');
		await build({ entryPoints: [fileURLToPath(new URL('./unit-ewr-jit.child.ts', import.meta.url))], bundle: true, platform: 'node', format: 'esm', outfile: bundle, logLevel: 'error' });
	});
	afterAll(async () => {
		if (dir) await rm(dir, { recursive: true, force: true });
	});

	it(`every stressed run, captured or not, is the unstressed run to the bit (${CHILDREN} children × ${RUNS} runs)`, async () => {
		// The reference is a child on the same binary: Math.tanh and ** may differ in the last bit between Node versions.
		const [ref] = await child([], 1);
		const results = await Promise.all(Array.from({ length: CHILDREN }, async (_, c) => ({ c, runs: await child(['--stress-compaction'], RUNS) })));
		const bad = results.flatMap(({ c, runs }) =>
			runs.flatMap((r, i) => {
				if (r.unitEwr !== ref!.unitEwr) return [`child ${c} run ${i}: summary.unitEwr is ${r.figures}, not ${ref!.figures}`];
				return r.output !== ref!.output ? [`child ${c} run ${i}: the output differs from the unstressed run outside summary.unitEwr`] : [];
			})
		);
		for (const { runs } of results) expect(runs).toHaveLength(RUNS);
		expect(bad).toEqual([]);
	}, 900_000);
});
