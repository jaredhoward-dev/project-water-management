// Entry of the standalone engine reproduction (issue #973, engine-audit.md V2).
// build-engine-repro.sh bundles this with the engine as it was before the
// workaround (git d6b71ea83^) into one CommonJS file that needs nothing but
// `node`. The input is the engine's invented test catchment (synthetic).
//
//   node --stress-compaction --single-threaded-gc engine-repro.cjs 40
//
// prints one JSON line: how many of the runs gave unit `a` unit `b`'s EWR
// volumes, and each distinct summary.unitEwr seen. Exit 1 when any run did.
// V=mix alternates plain and capture runs as unit-ewr-jit.child.ts does;
// V=short ends the record in 2004 (4 years instead of 13).
import { runModelCapturing, runModelWithoutChecks } from './old/packages/engine/src/index';
import { testCatchment } from './old/packages/engine/src/outlook/testCatchment';

declare const process: { argv: string[]; env: Record<string, string | undefined>; versions: { v8: string; node: string }; exitCode: number };

const V = process.env.V ?? 'plain';
const SPLITS = ['2006-10-01', '2008-03-01', '2004-02-29', '2009-05-17'];
const input = testCatchment(V === 'short' ? { end: '2004-09-30' } : {});
input.settings.effectiveRainStoreMm = 0;
const runs = Number(process.argv[2] ?? 40);
let wrong = 0;
const seen = new Map<string, number>();
for (let i = 0; i < runs; i++) {
	const out = V === 'mix' && i % 5 !== 0 ? runModelCapturing(input, SPLITS[i % SPLITS.length]!).output : runModelWithoutChecks(input);
	const rows = out.summary.unitEwr!;
	const figures = JSON.stringify(rows.map((u) => [u.nodeId, u.requiredM3, u.metM3, u.outflowM3, u.daysNotMet]));
	seen.set(figures, (seen.get(figures) ?? 0) + 1);
	// The two farms' outflows differ; equal means row `a` holds row `b`'s floats.
	if (rows[0]!.outflowM3 === rows[1]!.outflowM3) wrong++;
}
console.log(JSON.stringify({ V, node: process.versions.node, v8: process.versions.v8, runs, wrong, distinct: [...seen.entries()] }));
if (wrong) process.exitCode = 1;
