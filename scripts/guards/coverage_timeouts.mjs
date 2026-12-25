// A test's own timeout must scale with coverage (docs/testing.md § Coverage).
//
// The engine's and the backend's unit tests make no wall-clock claim: their
// timeouts only catch a hang, and a coverage run multiplies each project's by
// scripts/coverage-slowdown.mjs's factor, since v8's counters slow CPU-bound
// code several times over. A timeout written on a test as a plain number
// replaces that scaled guard with an unscaled one, so the test is held tighter
// under coverage than a test with no timeout at all. The weekly Coverage
// workflow failed six times on exactly that (`{ timeout: 60_000 }` on the
// precomputed channels' tests, 2026-11-09 to 2026-12-15).
//
// So in those projects a per-test timeout is either absent (the project's
// applies) or multiplied by COVERAGE_SLOWDOWN (each workspace's
// coverageSlowdown.ts, or a constant the file reads from the environment
// variable of that name). The perf projects (`*.perf.test.ts`) are exempt:
// they never run under coverage. So are the backend's DB tests
// (`*.db.test.ts`), whose project sets no scaled guard.
//
// No TypeScript parser (the root package has no dependencies): it reads the
// three shapes Prettier leaves a timeout in.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** The unit projects this guard reads: where their test files live, and what their vitest config leaves out. */
export const PROJECTS = Object.freeze([
	{ name: 'engine', dirs: ['packages/engine/src'], skip: /\.perf\.test\.ts$/ },
	{ name: 'backend', dirs: ['backend/src', 'backend/scripts', 'scripts/reproduce-pack'], skip: /\.(db|perf|db\.perf)\.test\.ts$/ }
]);

/**
 * Files that still carry an unscaled timeout, each with who is to fix it. A
 * file listed here that no longer has one fails the guard, so the list only
 * shrinks. Empty is the goal.
 */
export const PENDING = Object.freeze([
	// The calibration tests, left to the change that owns packages/engine/src/calibrate.
	'packages/engine/src/calibrate/calibrate.test.ts',
	'packages/engine/src/calibrate/locations.legacy.test.ts',
	'packages/engine/src/calibrate/site.test.ts',
	'packages/engine/src/calibrate/zones.test.ts'
]);

// A test, a suite, or a hook: a hook's timeout replaces the project's hookTimeout the same way.
const TEST_CALL = /^\s*(?:it|test|describe|beforeAll|beforeEach|afterAll|afterEach)\b/;
const NUMBER_ONLY = /^[\d_\s*+()]+$/;

/** The names a file binds to the coverage factor: the import, or a constant read from the environment. */
function factorNames(source) {
	const names = new Set(['COVERAGE_SLOWDOWN']);
	for (const m of source.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=[^;\n]*COVERAGE_SLOWDOWN/g)) names.add(m[1]);
	return names;
}

/** The line that opens the call a closing line at `indent` ends: the nearest line above at that indentation that opens something. */
function openerOf(lines, from, indent) {
	for (let i = from - 1; i >= 0; i--) {
		const line = lines[i];
		if (line.trim() === '') continue;
		const lead = /^\s*/.exec(line)[0];
		if (lead.length < indent.length) return null;
		if (lead === indent && !/^[\])}]/.test(line.trim())) return line;
	}
	return null;
}

/**
 * Every per-test timeout in a test file's source.
 * @param {string} source
 * @returns {{ line: number, expr: string, scaled: boolean, literal: boolean, shape: 'option' | 'trailing' | 'wrapped', call: string }[]}
 *   `scaled`: it is multiplied by the coverage factor. `literal`: it is nothing but a number. `call`: what carries it (`it`, `beforeAll`, …).
 */
export function timeouts(source) {
	const lines = source.split('\n');
	const names = factorNames(source);
	const scaled = (expr) => [...names].some((n) => new RegExp(`(^|[^\\w$.])${n.replace(/\$/g, '\\$')}\\b`).test(expr) || expr.includes(`env.${n}`));
	const found = [];
	const add = (i, expr, shape, opener) => found.push({ line: i + 1, expr: expr.trim(), scaled: scaled(expr), literal: NUMBER_ONLY.test(expr.trim()), shape, call: /^\s*(\w+)/.exec(opener)[1] });
	lines.forEach((line, i) => {
		// it('…', { timeout: 60_000 }, () => {
		const option = TEST_CALL.test(line) ? /\{\s*timeout:\s*([^}]+?)\s*\}/.exec(line) : null;
		if (option) add(i, option[1], 'option', line);
		// }, 60_000);
		const trailing = /^(\s*)\},\s*(\d[^;]*?)\);\s*(?:\/\/.*)?$/.exec(line);
		const opener = trailing && (openerOf(lines, i, trailing[1]) ?? '');
		if (trailing && TEST_CALL.test(opener)) add(i, trailing[2], 'trailing', opener);
		// },\n 60_000 * slow\n);
		const wrapped = /^\s*(\d[^;,]*?)\s*$/.exec(line);
		const close = wrapped && /^(\s*)\);/.exec(lines[i + 1] ?? '');
		const wrapOpener = close && /^\s*\},\s*$/.test(lines[i - 1] ?? '') ? (openerOf(lines, i + 1, close[1]) ?? '') : '';
		if (TEST_CALL.test(wrapOpener)) add(i, wrapped[1], 'wrapped', wrapOpener);
	});
	return found;
}

/** The timeouts the guard refuses: a number in them, and no coverage factor. */
export const unscaled = (source) => timeouts(source).filter((t) => !t.scaled && /\d/.test(t.expr));

function walk(dir, out = []) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const e of entries) {
		if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'coverage') continue;
		const p = join(dir, e.name);
		if (e.isDirectory()) walk(p, out);
		else if (e.name.endsWith('.test.ts')) out.push(p);
	}
	return out;
}

/** The unit projects' test files, as repo-relative paths with forward slashes. */
export function unitTestFiles(root) {
	const files = [];
	for (const project of PROJECTS)
		for (const dir of project.dirs)
			for (const file of walk(join(root, dir))) {
				const rel = relative(root, file).split(sep).join('/');
				if (!project.skip.test(rel)) files.push(rel);
			}
	return files.sort();
}

/**
 * What is wrong, as messages; empty when nothing is.
 * @param {string} root
 * @param {{ pending?: readonly string[], read?: (rel: string) => string, files?: string[] }} [opts]
 */
export function problems(root, opts = {}) {
	const pending = opts.pending ?? PENDING;
	const read = opts.read ?? ((rel) => readFileSync(join(root, rel), 'utf8'));
	const files = opts.files ?? unitTestFiles(root);
	const out = [];
	for (const rel of files) {
		const bad = unscaled(read(rel));
		if (pending.includes(rel)) {
			if (bad.length === 0) out.push(`${rel}: every timeout scales now; take it off PENDING (scripts/guards/coverage_timeouts.mjs)`);
			continue;
		}
		for (const t of bad) out.push(`${rel}:${t.line}: timeout ${t.expr} is not multiplied by COVERAGE_SLOWDOWN, so a coverage run holds this test tighter than one with no timeout; drop it, or write ${t.expr} * COVERAGE_SLOWDOWN (docs/testing.md § Coverage)`);
	}
	for (const rel of pending) if (!files.includes(rel)) out.push(`${rel}: on PENDING but not a unit test file; remove it (scripts/guards/coverage_timeouts.mjs)`);
	return out;
}
