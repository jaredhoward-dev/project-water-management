// The Node patch a Lambda really runs, said once per cold start.
//
// Why: engine-audit.md V2 (issue #973) is a fault of V8's Maglev compiler
// that Node 24.23.0 fixed (docs/upstream/v8-maglev-deopt-heapnumber.md). The
// repo holds its own Node at or past that release (root package.json
// `engines`, .tool-versions; scripts/guards/check_node_floor.mjs), but the
// zip Lambdas run AWS's managed `nodejs24.x` runtime and AWS picks its patch:
// nothing in Terraform can pin it. So the entry points that run the model
// log the version at init, where it can be read
// (docs/deployment.md § The Lambdas' Node version), and warn below the floor.
// The fetcher, migrate and renderer entry points reach no model code, so they
// log nothing; nodeVersion.test.ts reads their imports and fails when one does.
//
// It warns and does not refuse to start: the engine's own workarounds
// (`unitEwrOver` and the other `…Over` helpers) and the `checkUnitEwr`
// self-check hold on any Node, and an API that is down is worse than one
// that is running on them alone.
//
// This module imports only the log helper, so every Lambda bundle can carry it.
import { logEvent } from '../logging/logEvent.js';

/** The first Node 24 release with V8 commit 7d5eb1df2a72. Keep equal to scripts/guards/check_node_floor.mjs's NODE_FLOOR (nodeVersion.test.ts compares them). */
export const NODE_FLOOR = '24.23.0';

/** The first Node 26 release with the same fix; Node 25 never got it. */
export const NODE_26_FLOOR = '26.12.0';

const parse = (version: string): [number, number, number] | null => {
	const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};

const atLeast = (a: [number, number, number], b: [number, number, number]) => {
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
	return true;
};

/**
 * Whether this Node release carries the fix: true or false where the
 * changelogs say (24.23.0 and later on 24, 26.12.0 and later on 26, 27 and
 * later, none before 24.23.0 nor on 25), null for a version string that
 * cannot be read.
 */
export function nodeHasHeapNumberFix(version: string): boolean | null {
	const v = parse(version);
	if (!v) return null;
	if (v[0] < 24 || v[0] === 25) return false;
	if (v[0] === 24) return atLeast(v, parse(NODE_FLOOR)!);
	if (v[0] === 26) return atLeast(v, parse(NODE_26_FLOOR)!);
	return true;
}

/**
 * Whether figures computed on this Node may be held against stored ones, as
 * the server's re-run of an issued evidence pack does
 * (jobs/handlers/pack-reproduce.ts, evidence/packReproduceParts.ts): only on
 * a release known to carry the fix. A version that cannot be read is not
 * one, as for `pnpm reproduce:pack` (scripts/reproduce-pack, which refuses the
 * same way; docs/evidence-pack.md § Reproduction, The Node floor).
 */
export const nodeCanRerun = (version: string): boolean => nodeHasHeapNumberFix(version) === true;

/** A Node version as a log line or a stored job error may carry it: its digits and dots, or `unknown` for anything else. */
export const printableNode = (version: string): string => (/^v?\d+\.\d+\.\d+$/.test(version) ? version.replace(/^v/, '') : 'unknown');

/**
 * Log `{ event: 'node_version', role, node, v8, arch, floor, hasFix }` once:
 * at INFO when the release carries the fix, at WARN when it does not or the
 * version cannot be read.
 */
export function logNodeVersion(role: string, versions: { node: string; v8: string } = process.versions, arch: string = process.arch): boolean | null {
	const hasFix = nodeHasHeapNumberFix(versions.node);
	logEvent(hasFix ? 'info' : 'warn', { event: 'node_version', role, node: versions.node, v8: versions.v8, arch, floor: NODE_FLOOR, hasFix });
	return hasFix;
}
