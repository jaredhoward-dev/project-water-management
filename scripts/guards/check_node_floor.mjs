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
//     release at or past the floor, never an older exact release. The
//     workflows are read as YAML by the guards' own small reader (parseYaml in
//     yaml_subset.mjs: the root package has no dependencies, so no YAML
//     library), which knows block and flow mappings and lists, block scalars,
//     quotes and comments, so a `run:` script or a quoted string is never
//     taken for a key. A `${{ matrix.<axis> }}` is held through that axis in
//     its own job's `strategy.matrix` (`include:` entries too), whatever the
//     case of either name, as GitHub reads them, and every leg of that matrix
//     must get a value for it once GitHub's include and exclude rules are
//     applied (matrixLegs); two names in one matrix that differ only in case,
//     any other expression, a matrix whose legs cannot be worked out, and a
//     file the reader cannot read, fail. A `node-version-file` may only name
//     .tool-versions (the check above). An action's input names are read
//     whatever their case (`Node-Version`), as GitHub reads them, and an
//     `actions/setup-node` step with neither input fails: it would leave the
//     runner image's own Node;
//   - the Node running the guard carries the fix. A workflow's
//     `node-version: 24` is whichever 24 the runner has, so this is the line
//     that fails a CI job on a runner that resolved an older patch.
//
// What it cannot hold: the zip Lambdas' managed `nodejs24.x` runtime, whose
// patch AWS picks. Those log theirs at init (backend/src/config/nodeVersion.ts;
// docs/deployment.md § The Lambdas' Node version).
//
// What it leaves out on purpose: the Dockerfiles. The floor is there for code
// that runs the model, and no image of this repo's runs it on Node.
// backend/renderer.Dockerfile has a Node (the Playwright base image's), which
// starts lambda-renderer.mjs and nothing else, and
// backend/src/config/nodeVersion.test.ts fails if that entry point comes to
// import model code. ingest/Dockerfile is Python and has no Node. If that
// test ever has to let the renderer run the model, hold its image's Node here
// in the same change.
//
// Run:   pnpm check:pins
// Tests: scripts/guards/check_node_floor.test.mjs (pnpm test:guards), which
//        also runs these checks on the repo and on the Node running them, so
//        CI's guard-tests step enforces the floor.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { YamlUnreadable, parseYaml, scalarValue } from './yaml_subset.mjs';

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

const entry = (node, key) => (node?.kind === 'map' ? node.entries.find((e) => e.key === key) : undefined);

/** More legs than this and the guard does not list them. */
const MAX_LEGS = 4096;

/** Names in a matrix are one name whatever their case (GitHub's contexts reference, § matrix context: "The variable names are case insensitive"). */
const nameOf = (key) => key.toLowerCase();

/**
 * The first name in a matrix (its own keys, or one include or exclude
 * entry's) that this guard will not read because of its case: a second
 * spelling of a name beside it, which is one variable to GitHub with two
 * values, or `Include` / `EXCLUDE`, which its docs do not say is the keyword
 * or an axis. → { line, message }, or null.
 */
function caseProblem(matrix) {
	const lists = ['include', 'exclude'].map((key) => entry(matrix, key)?.value).filter((v) => v?.kind === 'seq');
	for (const map of [matrix, ...lists.flatMap((v) => v.items)]) {
		if (map?.kind !== 'map') continue;
		const seen = new Map();
		for (const { key, line } of map.entries) {
			const name = nameOf(key);
			if (seen.has(name)) return { line, message: `${seen.get(name)} and ${key} differ only in case, which GitHub reads as one variable` };
			if (map === matrix && (name === 'include' || name === 'exclude') && key !== name) return { line, message: `${key} is ${name} in another case, and GitHub does not document which it takes that for` };
			seen.set(name, key);
		}
	}
	return null;
}

/** A value as the number GitHub's `==` turns it into when types differ (expressions reference, § Operators). A string takes any form JavaScript reads, which is wider than JSON's: more pairs are left undecided, none fewer. */
const asNumber = (v) => (typeof v === 'string' ? Number(v.trim()) : Number(v));

/**
 * Whether two scalar nodes are one matrix value: true, false, or null when
 * GitHub's docs do not settle it. The include and exclude rules say that
 * values match, not how they are compared. Two readings are open: as typed
 * YAML values, or by the expression operator `==`, which ignores a string's
 * case and turns values of different types into numbers. Where both agree
 * (24 and 24.0, true and True; 24 and 22) that is the answer; where they do not
 * (1 and '1', linux and Linux, 0 and null, NaN and itself) it is null.
 * The runner's published source compares with `==` (actions/runner,
 * src/Sdk/WorkflowParser/Conversion/MatrixBuilder.cs, read 2026-12-26), but
 * that is no documented promise, so this guard does not lean on it.
 */
export function sameValue(a, b) {
	const [x, y] = [scalarValue(a), scalarValue(b)];
	if (typeof x !== typeof y || (x === null) !== (y === null)) return asNumber(x) === asNumber(y) ? null : false;
	if (Number.isNaN(x) && Number.isNaN(y)) return null;
	if (x === y) return true;
	return typeof x === 'string' && (x.toLowerCase() === y.toLowerCase() || x.toUpperCase() === y.toUpperCase()) ? null : false;
}

/**
 * The legs (combinations) of a job's `strategy.matrix` mapping, by GitHub's
 * documented rules (docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax,
 * § jobs.<job_id>.strategy.matrix, .include and .exclude, read 2026-12-26):
 *   - the axes (every key but include and exclude) multiply out;
 *   - `exclude` entries are applied first ("All include combinations are
 *     processed after exclude"): each removes the legs that match all its
 *     pairs ("only has to be a partial match": a partial entry matches every
 *     leg that has them);
 *   - then each `include` entry, in order, is added to every original leg
 *     whose axis values it would not overwrite; when it fits none, it is a
 *     new leg of its own, which holds only its own keys and which no later
 *     entry extends.
 * Names match whatever their case (nameOf), values as sameValue says.
 * → { legs: [{ keys: Set of lower-case names, label }] }, or
 * { unreadable, line } when a value that decides a match is no plain value
 * (an expression, a mapping), a name's case is unclear (caseProblem), or a
 * match turns on two values GitHub's docs do not say are equal or not.
 * Values that decide nothing (an include entry's keys that are no axis) are
 * not read.
 */
export function matrixLegs(matrix) {
	const clash = caseProblem(matrix);
	if (clash) return { unreadable: clash.message, line: clash.line };
	const plain = (node) => node?.kind === 'scalar' && node.style !== 'block' && !node.value.includes('${{');
	const axes = [];
	for (const e of matrix.entries) {
		if (e.key === 'include' || e.key === 'exclude') continue;
		if (e.value?.kind !== 'seq' || e.value.items.length === 0 || !e.value.items.every(plain)) return { unreadable: `its axis ${e.key} is no list of plain values`, line: e.line };
		axes.push({ key: e.key, values: e.value.items });
	}
	const listOf = (key) => {
		const e = entry(matrix, key);
		if (!e) return { items: [] };
		if (e.value?.kind !== 'seq' || e.value.items.some((x) => x?.kind !== 'map')) return { unreadable: `its ${key} is no list of mappings`, line: e.line };
		return { items: e.value.items };
	};
	const exclude = listOf('exclude');
	if (exclude.unreadable) return exclude;
	const include = listOf('include');
	if (include.unreadable) return include;

	// A leg: each axis's name → { key (as the matrix writes it), value }.
	let legs = axes.length ? [new Map()] : [];
	for (const { key, values } of axes) {
		if (legs.length * values.length > MAX_LEGS) return { unreadable: `it has more than ${MAX_LEGS} legs`, line: matrix.line };
		legs = legs.flatMap((leg) => values.map((value) => new Map(leg).set(nameOf(key), { key, value })));
	}
	// Whether every pair is the leg's own. One pair that differs settles it; without one, a pair the docs leave open is kept in `open`.
	let open = null;
	const matches = (leg, pairs) => {
		let unsettled = null;
		for (const e of pairs) {
			const own = leg.get(nameOf(e.key))?.value;
			const same = own ? sameValue(own, e.value) : false;
			if (same === false) return false;
			if (same === null) unsettled ??= { own, value: e.value };
		}
		open ??= unsettled;
		return unsettled === null;
	};
	const isAxis = (key) => axes.some((a) => nameOf(a.key) === nameOf(key));
	for (const item of exclude.items) {
		const bad = item.entries.find((e) => !plain(e.value));
		if (bad) return { unreadable: `its exclude entry's ${bad.key} is no plain value`, line: bad.line };
		legs = legs.filter((leg) => !matches(leg, item.entries));
	}
	const show = (pairs) => pairs.map(({ key, value }) => `${key}: ${plain(value) ? value.value : '…'}`).join(', ');
	const out = legs.map((leg) => ({ keys: new Set(leg.keys()), label: `leg ${show([...leg.values()])}` }));
	for (const item of include.items) {
		const pins = item.entries.filter((e) => isAxis(e.key));
		const bad = pins.find((e) => !plain(e.value));
		if (bad) return { unreadable: `its include entry's ${bad.key} is no plain value`, line: bad.line };
		const names = item.entries.map((e) => nameOf(e.key));
		const fits = out.slice(0, legs.length).filter((_, i) => matches(legs[i], pins));
		for (const leg of fits) for (const name of names) leg.keys.add(name);
		if (!fits.length) out.push({ keys: new Set(names), label: `leg added by the include entry at line ${item.line} (${show(item.entries)})` });
	}
	if (open) {
		const written = (n) => (n.style === 'quoted' ? `'${n.value}'` : n.value);
		return { unreadable: `${written(open.value)} here and ${written(open.own)} at line ${open.own.line} may be one value or two to GitHub, whose docs do not say; write both the same way`, line: open.value.line };
	}
	return { legs: out };
}

/**
 * Problems with the Node versions workflows ([{ where, text }]) ask for.
 * Each file is read as YAML (parseYaml), so text inside a `run:` block or a
 * quoted string is never taken for a key. Then:
 *   - every `node-version` key outside a job's `strategy` (a step's `with:`,
 *     a called workflow's `with:`), as a scalar or a list, is the 24 line or
 *     a release at or past the floor;
 *   - one that reads `${{ matrix.<axis> }}` is held through that axis in the
 *     `strategy.matrix` of the job it is in, and only that job's: the axis's
 *     own values and every `include:` entry's. No such axis there fails, and
 *     so does a matrix with an `include:` where some leg gets no value for
 *     it (matrixLegs), or whose legs cannot be worked out. The axis is found
 *     whatever its case (`matrix.Node` reads `node`), and a matrix with two
 *     names that differ only in case fails;
 *   - any other expression fails, and so does a file that cannot be read;
 *   - `node-version-file` may only name .tool-versions (the file this guard
 *     holds to the floor);
 *   - the entries of a `with:` mapping are action inputs, whose names GitHub
 *     reads whatever their case: `Node-Version` is held as `node-version`.
 *     Every other key but a matrix's names (a job id, `strategy`) keeps its
 *     case;
 *   - an `actions/setup-node` step whose `with:` has neither input fails.
 */
export function workflowProblems(workflows) {
	const problems = new Set();
	const fix = `use 24 (the runner's newest 24, which this guard's own run checks) or an exact release at or past ${NODE_FLOOR}`;
	const readable = 'write it as a scalar or a list of scalars, so this guard can read it';
	for (const { where, text } of workflows) {
		const at = (line) => `${where}:${line}`;
		/** The scalars of a value: itself, or a list's items. { values: [{ value, line }] } or { unreadable }. */
		const scalars = (value) => {
			if (value === null) return { unreadable: 'no value' };
			if (value.kind === 'map') return { unreadable: 'a mapping' };
			if (value.kind === 'scalar') return value.style === 'block' ? { unreadable: 'a block scalar' } : { values: [value] };
			if (value.items.some((x) => x?.kind !== 'scalar' || x.style === 'block')) return { unreadable: 'a list with an item that is no plain value' };
			return { values: value.items };
		};
		const checkVersion = (v, line, label) => {
			if (/^24(\.x)?$/.test(v)) return;
			if (EXACT.test(v) ? !hasFix(v) : true) problems.add(`${at(line)}: ${label} ${v}; ${fix}`);
		};
		const checkAxis = (job, axis, useLine) => {
			const label = `matrix.${axis} (a node-version)`;
			if (!job) {
				problems.add(`${at(useLine)}: node-version reads matrix.${axis} outside any job; ${fix}`);
				return;
			}
			const matrix = entry(entry(job, 'strategy')?.value, 'matrix')?.value;
			if (matrix?.kind !== 'map') {
				problems.add(`${at(useLine)}: node-version reads matrix.${axis}, but its job has no strategy.matrix this guard can read (a mapping of axes); ${fix}`);
				return;
			}
			const clash = caseProblem(matrix);
			if (clash) {
				problems.add(`${at(clash.line)}: node-version reads matrix.${axis}, and in its job's matrix ${clash.message}; keep one lower-case spelling`);
				return;
			}
			const name = nameOf(axis);
			const named = (map) => map.entries.find((e) => nameOf(e.key) === name);
			let given = false;
			const take = (e) => {
				given = true;
				const s = scalars(e.value);
				if (s.unreadable) problems.add(`${at(e.line)}: ${label} is ${s.unreadable}; ${readable}`);
				for (const v of s.values ?? []) checkVersion(v.value, v.line, label);
			};
			if (name !== 'include' && name !== 'exclude' && named(matrix)) take(named(matrix));
			const include = entry(matrix, 'include');
			if (include) {
				if (include.value?.kind !== 'seq' || include.value.items.some((x) => x?.kind !== 'map')) problems.add(`${at(include.line)}: node-version reads matrix.${axis}, and this matrix's include is no list of mappings, so this guard cannot tell what it adds; ${readable}`);
				else for (const item of include.value.items) if (named(item)) take(named(item));
			}
			if (!given) {
				problems.add(`${at(useLine)}: node-version reads matrix.${axis}, but its job's strategy.matrix gives it no value; ${fix}`);
				return;
			}
			// With an include, a leg can be left without the axis: one the entries do not reach, or one an entry adds.
			if (include?.value?.kind !== 'seq' || include.value.items.some((x) => x?.kind !== 'map')) return;
			const m = matrixLegs(matrix);
			if (m.unreadable) problems.add(`${at(useLine)}: node-version reads matrix.${axis}, but this guard cannot work out the legs of its job's matrix (${at(m.line)}: ${m.unreadable}), so it cannot tell that each gets a value; write the axes, include and exclude as plain values`);
			for (const leg of m.legs ?? []) {
				if (!leg.keys.has(name)) problems.add(`${at(useLine)}: node-version reads matrix.${axis}, but the ${leg.label} of its job's matrix gets no value for it, so setup-node would leave the runner's own Node there; give every leg one (${fix})`);
			}
		};
		const walk = (node, job, depth, inputs = false) => {
			if (node?.kind === 'seq') for (const item of node.items) walk(item, job, depth + 1);
			if (node?.kind !== 'map') return;
			// A step that sets Node up must say which: with neither input, setup-node leaves the runner image's own.
			const uses = entry(node, 'uses');
			if (uses?.value?.kind === 'scalar' && /^actions\/setup-node@/i.test(uses.value.value)) {
				const given = (entry(node, 'with')?.value?.entries ?? []).map((e) => e.key.toLowerCase());
				if (!given.includes('node-version') && !given.includes('node-version-file')) problems.add(`${at(uses.line)}: actions/setup-node with no node-version and no node-version-file, which leaves the runner image's own Node; ${fix}`);
			}
			for (const e of node.entries) {
				// A job's strategy holds axes, not uses: an axis is checked when a node-version reads it.
				if (job && node === job && e.key === 'strategy') continue;
				// An action's input names are case-insensitive to GitHub; any other key is YAML's, and keeps its case.
				const key = inputs ? e.key.toLowerCase() : e.key;
				if (key === 'node-version') {
					const s = scalars(e.value);
					if (s.unreadable) problems.add(`${at(e.line)}: node-version is ${s.unreadable}; ${readable}`);
					for (const v of s.values ?? []) {
						const expr = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/i.exec(v.value);
						if (expr) checkAxis(job, expr[1], v.line);
						else checkVersion(v.value, v.line, 'node-version');
					}
					continue;
				}
				if (key === 'node-version-file') {
					const v = e.value?.kind === 'scalar' && e.value.style !== 'block' ? e.value.value : null;
					if (v !== '.tool-versions') problems.add(`${at(e.line)}: node-version-file ${v ?? 'that is no plain value'}; name .tool-versions (the one file this guard holds to ${NODE_FLOOR}) or give node-version`);
					continue;
				}
				// The jobs: each entry of the top-level `jobs` mapping.
				if (depth === 0 && e.key === 'jobs' && e.value?.kind === 'map') for (const j of e.value.entries) walk(j.value, j.value, 2);
				else walk(e.value, job, depth + 1, e.key === 'with');
			}
		};
		try {
			const root = parseYaml(text);
			if (root?.kind !== 'map') problems.add(`${at(1)}: not a YAML mapping, so this guard cannot read it as a workflow`);
			else walk(root, null, 0);
		} catch (e) {
			if (!(e instanceof YamlUnreadable)) throw e;
			problems.add(`${at(e.line)}: this guard cannot read the file past here (${e.message}), so it cannot say which Node it asks for; write it in a form the reader takes (parseYaml in scripts/guards/yaml_subset.mjs)`);
		}
	}
	return [...problems];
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
