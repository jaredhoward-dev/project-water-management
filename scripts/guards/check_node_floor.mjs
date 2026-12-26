// The Node floor: no Node this repo picks for itself runs below the release
// that fixed the V8 fault behind engine-audit.md V2 (issue #973; V8 commit
// 7d5eb1df2a72, in Node 24.23.0, docs/upstream/v8-maglev-deopt-heapnumber.md).
//
// This guard keeps the floor whole:
//   - the root package.json's `engines.node` is `>=X.Y.Z` on the 24 line, at
//     or past the floor (pnpm warns at install on an older Node; it does not
//     refuse, since engineStrict is not set, so the last check below is
//     what stops one);
//   - .tool-versions names one exact Node release, at or past the floor
//     (`nodejs 24` let asdf or mise keep an installed 24.15.0);
//   - every workflow's `node-version` is the 24 line (`24`, `24.x`) or a
//     release at or past the floor, never an older exact release;
//   - the Node running the guard carries the fix. A workflow's
//     `node-version: 24` is whichever 24 the runner has, so this is the line
//     that fails a CI job on a runner that resolved an older patch.
//
// What it cannot hold: the zip Lambdas' managed `nodejs24.x` runtime, whose
// patch AWS picks. Those log theirs at init (backend/src/config/nodeVersion.ts;
// docs/deployment.md § The Lambdas' Node version).
//
// Run:   pnpm check:pins
// Tests: scripts/guards/check_node_floor.test.mjs (pnpm test:guards), which
//        also runs these checks on the repo and on the Node running them, so
//        CI's guard-tests step enforces the floor.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The first Node 24 release with the fix. backend/src/config/nodeVersion.ts repeats it (its test compares them). */
export const NODE_FLOOR = '24.23.0';
/** The first Node 26 release with it; Node 25 never got it. */
export const NODE_26_FLOOR = '26.12.0';

const EXACT = /^(\d+)\.(\d+)\.(\d+)$/;
const parts = (v) => EXACT.exec(v).slice(1).map(Number);
/** a >= b, both exact X.Y.Z. */
export function atLeast(a, b) {
	const [x, y] = [parts(a), parts(b)];
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
	return true;
}

/** Whether a Node release (X.Y.Z, a leading v allowed) carries the fix; null when it cannot be read. */
export function hasFix(version) {
	const v = String(version).replace(/^v/, '');
	if (!EXACT.test(v)) return null;
	const major = parts(v)[0];
	if (major < 24 || major === 25) return false;
	if (major === 24) return atLeast(v, NODE_FLOOR);
	if (major === 26) return atLeast(v, NODE_26_FLOOR);
	return true;
}

/** Problems with the root package.json's text. */
export function enginesProblems(text, where = 'package.json') {
	const range = JSON.parse(text).engines?.node;
	if (typeof range !== 'string') return [`${where}: no engines.node; it holds the Node floor (>=${NODE_FLOOR})`];
	const m = /^>=(\d+\.\d+\.\d+)$/.exec(range);
	if (!m) return [`${where}: engines.node is "${range}", not ">=X.Y.Z"; write the floor whole (>=${NODE_FLOOR}), since ">=24" admits releases without the V8 fix`];
	if (!hasFix(m[1])) return [`${where}: engines.node "${range}" admits Node ${m[1]}, which lacks V8 commit 7d5eb1df2a72 (issue #973); the floor is >=${NODE_FLOOR}`];
	return [];
}

/** Problems with .tool-versions' text. */
export function toolVersionsProblems(text, where = '.tool-versions') {
	const lines = text
		.split(/\r?\n/)
		.map((l) => l.replace(/#.*$/, '').trim())
		.filter((l) => /^nodejs(\s|$)/.test(l));
	if (lines.length !== 1) return [`${where}: ${lines.length} nodejs lines; keep one exact release at or past ${NODE_FLOOR}`];
	const versions = lines[0].split(/\s+/).slice(1);
	if (versions.length !== 1 || !EXACT.test(versions[0])) return [`${where}: "${lines[0]}" is not one exact X.Y.Z release; a bare major lets asdf or mise keep an installed release older than ${NODE_FLOOR}`];
	if (!hasFix(versions[0])) return [`${where}: nodejs ${versions[0]} lacks V8 commit 7d5eb1df2a72 (issue #973); the floor is ${NODE_FLOOR}`];
	return [];
}

/** Problems with the `node-version` inputs of workflows ([{ where, text }]). */
export function workflowProblems(workflows) {
	const problems = [];
	for (const { where, text } of workflows) {
		text.split(/\r?\n/).forEach((raw, i) => {
			const m = /^\s*node-version:\s*['"]?([^'"#\s]+)['"]?\s*(#.*)?$/.exec(raw);
			if (!m) return;
			const v = m[1];
			if (/^24(\.x)?$/.test(v)) return;
			if (EXACT.test(v) ? !hasFix(v) : true) problems.push(`${where}:${i + 1}: node-version ${v}; use 24 (the runner's newest 24, which this guard's own run checks) or an exact release at or past ${NODE_FLOOR}`);
		});
	}
	return problems;
}

/** A problem when the running Node lacks the fix. */
export function runningNodeProblems(version = process.versions.node) {
	if (hasFix(version)) return [];
	return [`this is Node ${version}, which lacks V8 commit 7d5eb1df2a72: the engine's unit EWR summary can come out wrong on it (issue #973, engine-audit.md V2). Use Node 24 at or past ${NODE_FLOOR} (nvm install 24; .tool-versions names the release)`];
}

/** Every check on a checkout at `root`, with the running Node. */
export function repoProblems(root, version = process.versions.node) {
	const workflowDir = join(root, '.github', 'workflows');
	return [
		...enginesProblems(readFileSync(join(root, 'package.json'), 'utf8')),
		...toolVersionsProblems(readFileSync(join(root, '.tool-versions'), 'utf8')),
		...workflowProblems(
			readdirSync(workflowDir)
				.filter((f) => /\.ya?ml$/.test(f))
				.map((f) => ({ where: `.github/workflows/${f}`, text: readFileSync(join(workflowDir, f), 'utf8') }))
		),
		...runningNodeProblems(version)
	];
}

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function main() {
	const problems = repoProblems(REPO_ROOT);
	if (problems.length) {
		console.error(`::error::Node floor:\n${problems.join('\n')}`);
		process.exit(1);
	}
	console.log(`Node floor: ${NODE_FLOOR} in package.json engines and .tool-versions; workflows on the 24 line; running Node ${process.versions.node} carries the fix.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
