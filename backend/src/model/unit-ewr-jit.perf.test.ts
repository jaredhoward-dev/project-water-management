// V8 stress guard for issue #973 (docs/engine-audit.md V2): the engine's
// invented catchment, run and captured in child processes under
// `node --stress-compaction`, must give the same summary.unitEwr, and the
// same output, as an unstressed child on the same Node binary.
//
// Under Node 24's V8 with that flag, while unitEwrMet's day loop and the
// row it returns sat together in its per-unit callback, now and then the
// first unit's EWR required, met and outflow came out as the next unit's
// under its own id, with its own day count and every daily series right.
// It is V8's Maglev code entered by on-stack replacement in the day loop
// (engine-audit.md V2 has what is and is not established): the first row's
// floats change at the moment the next row's object literal is built.
// network/unitEwr.ts keeps the loop in its own function (unitEwrOver), so
// the object built beside the loop is read and dropped before the next one
// is built: 0 of 720 stressed runs against about 20 of 720. Half the
// children also run with `--single-threaded-gc`, under which the old form
// failed about 30 runs in 100 instead of 3 to 5 (Node 24.15.0 and 24.22.3).
//
// A second catchment (the child's restrictionJitInput) has a drought
// restriction on both farms, two Priority users with a fixed restriction %,
// land cover and a Reserve rule table, so the summaries built from day loops
// that the sweep reshaped run under the same stress (engine-audit.md § Day
// loops and kept objects). A third (recordsJitInput) has an observed flow
// record, a WR2012 reference and a tail of forecast rain, and is run as a
// forecast run, for the calibration statistics, the WR2012 report and the
// forecast summary, which the other two never build. The whole output is
// compared for every catchment, and a difference names the parts of the
// summary it is in.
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
import { jitDifference, type UnitEwrJitRun } from './unit-ewr-jit.child.js';

const run = promisify(execFile);
const CHILDREN = 4;
const RUNS = 60;

let dir = '';
let bundle = '';

async function child(flags: string[], runs: number, catchment: 'plain' | 'restriction' | 'records' = 'plain'): Promise<UnitEwrJitRun[]> {
	const { stdout } = await run(process.execPath, [...flags, bundle, String(runs), catchment], { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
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

	// Each catchment in turn (never both at once: the stress needs the machine to itself). The whole output is
	// compared, so every float of every summary is; a difference names the summary's parts that differ.
	it.each(['plain', 'restriction', 'records'] as const)(`every stressed run of the %s catchment, captured or not, is the unstressed run to the bit (${CHILDREN} children × ${RUNS} runs)`, async (catchment) => {
		// The reference is a child on the same binary: Math.tanh and ** may differ in the last bit between Node versions.
		const [ref] = await child([], 1, catchment);
		const results = await Promise.all(Array.from({ length: CHILDREN }, async (_, c) => ({ c, runs: await child(c % 2 ? ['--stress-compaction', '--single-threaded-gc'] : ['--stress-compaction'], RUNS, catchment) })));
		const bad = results.flatMap(({ c, runs }) =>
			runs.flatMap((r, i) => {
				const d = jitDifference(r, ref!);
				return d ? [`child ${c} run ${i} ${d}`] : [];
			})
		);
		for (const { runs } of results) expect(runs).toHaveLength(RUNS);
		expect(bad).toEqual([]);
	}, 900_000);
});
