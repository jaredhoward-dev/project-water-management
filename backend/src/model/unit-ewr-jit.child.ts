// The child process of unit-ewr-jit.perf.test.ts (issue #973): runs the
// engine's invented catchment (GR4J without a soil-water store, the input of
// the warm-start test that failed in CI) several times, capturing its state on
// the test's split days and plainly, under whatever V8 flags its parent starts
// it with, and prints one line of JSON per run: a hash of summary.unitEwr and
// of the whole output. Bundled by the test with esbuild and run with plain
// `node`, so the flags reach only the model, not a TypeScript loader.
//
// A third argument of `restriction` runs the second stress catchment instead
// (restrictionJitInput): the same catchment with invasive trees, a Reserve
// rule table, a drought restriction on both farms and two Priority users
// with a fixed restriction %, so summary.droughtRestriction has two unit
// rows and two user rows whose figures differ, and the land cover and EWR
// compliance summaries are built too. Each line also carries a hash of each
// part of the summary, so the parent can name the part a stressed run got
// wrong (docs/engine-audit.md § Day loops and kept objects).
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
	/** sha256 of each key of the summary, and of the output without its summary under `(series)`. */
	parts: Record<string, string>;
	/** summary.droughtRestriction's unit and user rows (every float in them), to say what differed; '' without a rule. */
	restriction: string;
}

/** The capture days of warmstart.test.ts that failed in CI, and two more of its splits. */
const SPLITS = ['2006-10-01', '2008-03-01', '2004-02-29', '2009-05-17'];

export function unitEwrJitInput(): ModelInput {
	const input = testCatchment();
	input.settings.effectiveRainStoreMm = 0;
	return input;
}

/**
 * The second stress catchment: a drought restriction (two levels, reviewed
 * four times a year, lifted in winter) on both farms, and two Priority users,
 * one on the river below each farm, with different demands and fixed
 * restriction shares, so restrictionSummary builds two unit rows and two user rows; the
 * record-wide options add land cover and a Reserve rule table. Invented.
 */
export function restrictionJitInput(): ModelInput {
	const input = testCatchment({ recordWide: true });
	input.settings.effectiveRainStoreMm = 0;
	input.settings.droughtRestriction = {
		reviewDates: ['11-01', '01-01', '02-15', '04-01'],
		liftDates: ['06-01'],
		levels: [
			{ label: 'Level 1', belowPct: 0.75, cuts: { crops: 0.2 } },
			{ label: 'Level 2', belowPct: 0.4, cuts: { crops: 0.5 } }
		]
	};
	const farmA = input.model.nodes.find((n) => n.id === 'a')!;
	const user = (id: string, name: string, sortOrder: number, m3Day: number, restrictionPct: number) => ({
		...farmA,
		id,
		name,
		kind: 'user' as const,
		sortOrder,
		downstreamNodeId: 'g',
		areaKm2: 0,
		pctUpstreamToDam: 0,
		pctRunoffToDam: 0,
		damCapacityM3: 0,
		damInitialPct: 0,
		damMinPct: 0,
		damAreaFullM2: null,
		userDemandM3Day: new Array<number>(12).fill(m3Day),
		userReturnPct: 0.2,
		userPriority: 'senior' as const,
		userRestrictionPct: restrictionPct
	});
	input.model.nodes.push(user('u1', 'Town', 3, 120, 0.3), user('u2', 'Works', 4, 45, 0.6));
	// Each user on the river below a farm (Farm A → Town → outlet, Farm B → Works → outlet), so it has water to take.
	farmA.downstreamNodeId = 'u1';
	input.model.nodes.find((n) => n.id === 'b')!.downstreamNodeId = 'u2';
	return input;
}

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const line = (out: ModelOutput): UnitEwrJitRun => {
	const dr = out.summary.droughtRestriction;
	return {
		unitEwr: sha(out.summary.unitEwr),
		output: sha(out),
		figures: JSON.stringify(out.summary.unitEwr?.map((u) => [u.nodeId, u.requiredM3, u.metM3, u.outflowM3, u.daysNotMet])),
		parts: { ...Object.fromEntries(Object.entries(out.summary).map(([k, v]) => [k, sha(v)])), '(series)': sha({ ...out, summary: null }) },
		restriction: dr ? JSON.stringify({ units: dr.units, users: dr.users ?? [] }) : ''
	};
};

/** Run `i` of the child: a plain run first and every fifth run, a capture run on one of the split days otherwise. */
export function unitEwrJitRun(input: ModelInput, i: number): UnitEwrJitRun {
	return line(i % 5 === 0 ? runModelWithoutChecks(input) : runModelCapturing(input, SPLITS[i % SPLITS.length]!).output);
}

/** What differs between a run and the reference: the summary's parts by name (with the restriction rows when they are it), or nothing. */
export function jitDifference(r: UnitEwrJitRun, ref: UnitEwrJitRun): string | null {
	if (r.output === ref.output) return null;
	const keys = [...new Set([...Object.keys(ref.parts), ...Object.keys(r.parts)])].filter((k) => r.parts[k] !== ref.parts[k]).sort();
	const rows = [...(keys.includes('unitEwr') ? [`summary.unitEwr is ${r.figures}, not ${ref.figures}`] : []), ...(keys.includes('droughtRestriction') && r.restriction !== ref.restriction ? [`summary.droughtRestriction's rows are ${r.restriction}, not ${ref.restriction}`] : [])];
	return `differs in ${keys.map((k) => (k === '(series)' ? 'the output outside its summary' : `summary.${k}`)).join(', ') || 'nothing a part hash shows'}${rows.length ? `: ${rows.join('; ')}` : ''}`;
}

// Run as a script (the bundle's entry), not when the test imports the helpers.
if (process.argv[1] && /unit-ewr-jit\.child\.m?js$/.test(process.argv[1])) {
	const runs = Number(process.argv[2] ?? 6);
	const input = process.argv[3] === 'restriction' ? restrictionJitInput() : unitEwrJitInput();
	for (let i = 0; i < runs; i++) process.stdout.write(`${JSON.stringify(unitEwrJitRun(input, i))}\n`);
}
