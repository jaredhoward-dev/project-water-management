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
//     release at or past the floor, never an older exact release: as a
//     scalar, a one-line list (`[24.24.0, 22.x]`), a block list, either of
//     the first two inside a flow mapping (`with: { node-version: 24 }`), or a
//     `${{ matrix.<axis> }}` whose axis values are held the same way; any
//     other expression, and a form that cannot be read, fails. A
//     `node-version-file` may only name .tool-versions (the check above);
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

const stripComment = (s) => s.replace(/(^|\s)#.*$/, '').trim();
const unquote = (s) => s.replace(/^(['"])(.*)\1$/, '$2');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * One value of a flow mapping (`{ key: value, … }`), read from `from` in a
 * comment-free line: up to the `,` or `}` that ends it, with quotes, a flow
 * list and a `${{ … }}` expression each taken whole. { text } or, for a quote
 * or a list that does not close on the line, { open }.
 */
function flowValue(line, from) {
	let i = from;
	let depth = 0;
	while (i < line.length) {
		const c = line[i];
		if (line.startsWith('${{', i)) {
			const end = line.indexOf('}}', i + 3);
			if (end < 0) return { open: 'an expression' };
			i = end + 2;
			continue;
		}
		if (c === '"' || c === "'") {
			const end = line.indexOf(c, i + 1);
			if (end < 0) return { open: 'a quote' };
			i = end + 1;
			continue;
		}
		if (c === '[') depth++;
		else if (c === ']') depth--;
		else if (depth === 0 && (c === ',' || c === '}')) break;
		i++;
	}
	if (depth !== 0) return { open: 'a list' };
	return { text: line.slice(from, i).trim() };
}

/** The entries of one value's text: a flow list's items, or the scalar. */
function valueEntries(rest, line) {
	if (rest.startsWith('[')) {
		if (!rest.endsWith(']')) return [{ unreadable: `a list that does not close on its line (${rest})`, line }];
		const items = rest.slice(1, -1).split(',').map((x) => unquote(x.trim()));
		if (items.some((x) => x === '')) return [{ unreadable: `a list with an empty item (${rest})`, line }];
		return items.map((value) => ({ value, line }));
	}
	return [{ value: unquote(rest), line }];
}

/**
 * The values a workflow gives `key`, wherever it is a mapping key (a step's
 * `with:`, a matrix axis, a matrix `include:` entry), in each form YAML
 * writes them: a scalar (`key: 24`), a flow list (`key: [24.24.0, 22.x]`), a
 * block list (`key:` and `- 24` lines under it), or any of the first two
 * inside a flow mapping (`with: { key: 24 }`, `matrix: { key: [24] }`,
 * `include: [{ key: 24 }]`: the key after a `{` or a `,`, on the mapping's
 * first line or a later one). Each is { value, line } (1-based); a form that
 * cannot be read is { unreadable, line }, never skipped.
 */
export function yamlKeyValues(text, key) {
	const lines = text.split(/\r?\n/);
	const keyLine = new RegExp(`^(\\s*(?:-\\s+)?)(['"]?)${escapeRe(key)}\\2\\s*:(?:\\s+(.*))?$`);
	// The key inside a flow mapping: after its `{` or a `,` (never at the line's start, which keyLine reads).
	const flowKey = new RegExp(`[{,]\\s*(['"]?)${escapeRe(key)}\\1\\s*:`, 'g');
	const out = [];
	lines.forEach((raw, i) => {
		const m = keyLine.exec(raw);
		if (!m) {
			const line = stripComment(raw);
			for (const f of line.matchAll(flowKey)) {
				const v = flowValue(line, f.index + f[0].length);
				if (v.open) out.push({ unreadable: `in a flow mapping, with ${v.open} that does not close on its line`, line: i + 1 });
				else if (v.text === '') out.push({ unreadable: 'in a flow mapping, with no value', line: i + 1 });
				else if (v.text.startsWith('{')) out.push({ unreadable: `a mapping (${v.text})`, line: i + 1 });
				else out.push(...valueEntries(v.text, i + 1));
			}
			return;
		}
		const rest = stripComment(m[3] ?? '');
		if (rest !== '') return void out.push(...valueEntries(rest, i + 1));
		// No value on the line: a block list under it (items at the key's indent or deeper).
		const indent = m[1].length;
		let found = 0;
		for (let j = i + 1; j < lines.length; j++) {
			if (/^\s*(#.*)?$/.test(lines[j])) continue;
			const item = /^(\s*)-\s+(.*)$/.exec(lines[j]);
			if (!item || item[1].length < indent) break;
			out.push({ value: unquote(stripComment(item[2])), line: j + 1 });
			found++;
		}
		if (!found) out.push({ unreadable: 'no value on its line and no list under it', line: i + 1 });
	});
	return out;
}

/**
 * Problems with the Node versions workflows ([{ where, text }]) ask for:
 * every `node-version`, as a scalar, a flow list or a block list; a
 * `${{ matrix.<axis> }}` one through that axis's values; and
 * `node-version-file`, which may only name .tool-versions (the file this
 * guard holds to the floor).
 */
export function workflowProblems(workflows) {
	const problems = [];
	const fix = `use 24 (the runner's newest 24, which this guard's own run checks) or an exact release at or past ${NODE_FLOOR}`;
	for (const { where, text } of workflows) {
		const axes = new Set();
		const check = (key, viaMatrix) => {
			const label = viaMatrix ? `matrix.${key} (a node-version)` : key;
			for (const e of yamlKeyValues(text, key)) {
				if (e.unreadable) {
					problems.push(`${where}:${e.line}: ${label} is ${e.unreadable}; write it as a scalar or a one-line or block list, so this guard can read it`);
					continue;
				}
				const v = e.value;
				const expr = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(v);
				if (expr && !viaMatrix) {
					if (expr[1] !== 'node-version') axes.add(expr[1]);
					else if (yamlKeyValues(text, key).every((x) => x.unreadable || /^\$\{\{/.test(x.value))) problems.push(`${where}:${e.line}: node-version ${v}, but the workflow gives matrix.node-version no value; ${fix}`);
					continue;
				}
				if (/^24(\.x)?$/.test(v)) continue;
				if (EXACT.test(v) ? !hasFix(v) : true) problems.push(`${where}:${e.line}: ${viaMatrix ? `${label} ${v}` : `node-version ${v}`}; ${fix}`);
			}
		};
		check('node-version', false);
		for (const axis of axes) {
			if (!yamlKeyValues(text, axis).length) problems.push(`${where}: node-version reads matrix.${axis}, but the workflow gives it no value; ${fix}`);
			check(axis, true);
		}
		for (const e of yamlKeyValues(text, 'node-version-file')) {
			if (e.value !== '.tool-versions') problems.push(`${where}:${e.line}: node-version-file ${e.unreadable ?? e.value}; name .tool-versions (the one file this guard holds to ${NODE_FLOOR}) or give node-version`);
		}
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
