// The child process of unit-ewr-jit.perf.test.ts (issue #973): runs the
// engine's invented catchment (GR4J without a soil-water store, the input of
// the warm-start test that failed in CI) several times, capturing its state on
// the test's split days and plainly, under whatever V8 flags its parent starts
// it with, and prints one line of JSON per run: a hash of summary.unitEwr and
// of the whole output. Bundled by the test with esbuild and run with plain
// `node`, so the flags reach only the model, not a TypeScript loader.
import { createHash } from 'node:crypto';
import { runModelCapturing, runModelWithoutChecks, type ModelInput, type ModelOutput } from '@water-management/engine';
import { testCatchment } from '../../../packages/engine/src/outlook/testCatchment.js';

export interface UnitEwrJitRun {
	/** sha256 of summary.unitEwr's JSON. */
	unitEwr: string;
	/** sha256 of the whole output's JSON. */
	output: string;
	/** summary.unitEwr itself, to say what differed. */
	figures: string;
}

/** The capture days of warmstart.test.ts that failed in CI, and two more of its splits. */
const SPLITS = ['2006-10-01', '2008-03-01', '2004-02-29', '2009-05-17'];

export function unitEwrJitInput(): ModelInput {
	const input = testCatchment();
	input.settings.effectiveRainStoreMm = 0;
	return input;
}

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const line = (out: ModelOutput): UnitEwrJitRun => ({ unitEwr: sha(out.summary.unitEwr), output: sha(out), figures: JSON.stringify(out.summary.unitEwr?.map((u) => [u.nodeId, u.requiredM3, u.metM3, u.outflowM3, u.daysNotMet])) });

/** Run `i` of the child: a plain run first and every fifth run, a capture run on one of the split days otherwise. */
export function unitEwrJitRun(input: ModelInput, i: number): UnitEwrJitRun {
	return line(i % 5 === 0 ? runModelWithoutChecks(input) : runModelCapturing(input, SPLITS[i % SPLITS.length]!).output);
}

// Run as a script (the bundle's entry), not when the test imports the helpers.
if (process.argv[1] && /unit-ewr-jit\.child\.m?js$/.test(process.argv[1])) {
	const runs = Number(process.argv[2] ?? 6);
	const input = unitEwrJitInput();
	for (let i = 0; i < runs; i++) process.stdout.write(`${JSON.stringify(unitEwrJitRun(input, i))}\n`);
}
