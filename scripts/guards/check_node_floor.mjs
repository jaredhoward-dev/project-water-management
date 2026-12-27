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
//     workflows are read as YAML by a small reader of this file's own
//     (parseYaml: the root package has no dependencies, so no YAML library),
//     which knows block and flow mappings and lists, block scalars, quotes and
//     comments, so a `run:` script or a quoted string is never taken for a
//     key. A `${{ matrix.<axis> }}` is held through that axis in its own
//     job's `strategy.matrix` (`include:` entries too); any other
//     expression, and a file the reader cannot read, fails. A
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

/** A workflow this guard cannot read: `line` is 1-based. */
export class YamlUnreadable extends Error {
	constructor(line, message) {
		super(message);
		this.line = line;
	}
}

const BLANK = /^\s*(#.*)?$/;
const indentOf = (line) => line.length - line.trimStart().length;
/** Where a comment starts in plain text (a `#` at its start or after white space); its length when there is none. */
function commentAt(text) {
	const m = /(^|\s)#/.exec(text);
	return m ? m.index : text.length;
}

/**
 * A reader for the YAML GitHub workflows are written in: block mappings and
 * sequences by indentation, flow mappings and sequences (`{ … }`, `[ … ]`, on
 * one line or several), block scalars (`|`, `>`, whose text is kept whole and
 * never read as YAML), single- and double-quoted scalars, plain scalars and
 * comments. The tree it returns:
 *   { kind: 'map', line, entries: [{ key, line, value }] }
 *   { kind: 'seq', line, items: [node] }
 *   { kind: 'scalar', line, value, style: 'plain' | 'quoted' | 'block' }
 *   null for a key or an item with no value
 * with 1-based lines. It is no full YAML parser, and it does not guess: an
 * anchor, an alias, a tag, a merge key, a `?` key, a tab in the indentation,
 * a second document, a repeated key, a quote that does not close on its line
 * and anything else outside that list throws YamlUnreadable.
 */
export function parseYaml(text) {
	const lines = text.split(/\r?\n/);
	let i = 0;
	let started = false;
	const fail = (message, line = i + 1) => {
		throw new YamlUnreadable(Math.min(line, lines.length), message);
	};
	const skipBlank = () => {
		while (i < lines.length && BLANK.test(lines[i])) i++;
		if (i < lines.length && /^\s*\t/.test(lines[i])) fail('a tab in the indentation');
		if (i < lines.length && started && /^(---|\.\.\.)(\s|$)/.test(lines[i])) fail('a second YAML document');
		return i < lines.length;
	};

	/** A quoted scalar that starts at `at` in `s`: { value, end } (end: just past the closing quote), or null when it does not close. */
	const quoted = (s, at) => {
		const q = s[at];
		let value = '';
		for (let j = at + 1; j < s.length; j++) {
			if (q === '"' && s[j] === '\\') value += s[++j] ?? '';
			else if (q === "'" && s[j] === "'" && s[j + 1] === "'") value += s[j++];
			else if (s[j] === q) return { value, end: j + 1 };
			else value += s[j];
		}
		return null;
	};

	/** The key that opens a block mapping line's text: { key, after } (after: just past its colon), or null when the text is no `key:`. */
	const keyOf = (c) => {
		if (c[0] === '"' || c[0] === "'") {
			const q = quoted(c, 0);
			const m = q && /^\s*:(?=\s|$)/.exec(c.slice(q.end));
			return m ? { key: q.value, after: q.end + m[0].length } : null;
		}
		if (/^[[{|>]/.test(c)) return null;
		const stop = commentAt(c);
		const m = /:(?=\s|$)/.exec(c.slice(0, stop));
		if (!m) return null;
		const key = c.slice(0, m.index).trimEnd();
		if (key === '' || key === '<<' || /^[?&*!]/.test(key)) fail(`a key this guard does not read (${key || 'empty'})`);
		return { key, after: m.index + 1 };
	};

	const isDash = (c) => /^-(\s|$)/.test(c);

	// ---- flow collections: a character reader over the lines from (i, col) ----
	let col = 0;
	const flowSkip = () => {
		for (;;) {
			if (i >= lines.length) fail('a flow collection that does not close', lines.length);
			const s = lines[i];
			while (col < s.length && /\s/.test(s[col])) col++;
			if (col >= s.length || (s[col] === '#' && (col === 0 || /\s/.test(s[col - 1])))) {
				i++;
				col = 0;
				continue;
			}
			return s[col];
		}
	};
	const flowScalar = () => {
		const s = lines[i];
		const line = i + 1;
		if (s[col] === '"' || s[col] === "'") {
			const q = quoted(s, col);
			if (!q) fail('a quote that does not close on its line');
			col = q.end;
			return { kind: 'scalar', line, value: q.value, style: 'quoted' };
		}
		if (/[&*!|>%@`]/.test(s[col]) || /^\?(\s|$)/.test(s.slice(col))) fail(`a value this guard does not read (${s.slice(col, col + 20)})`);
		const from = col;
		while (col < s.length) {
			if (s.startsWith('${{', col)) {
				const end = s.indexOf('}}', col + 3);
				if (end < 0) fail('an expression that does not close on its line');
				col = end + 2;
				continue;
			}
			const c = s[col];
			if (c === ',' || c === ']' || c === '}' || c === '[' || c === '{') break;
			if (c === ':' && (col + 1 >= s.length || /[\s,\]}]/.test(s[col + 1]))) break;
			if (c === '#' && /\s/.test(s[col - 1] ?? ' ')) break;
			col++;
		}
		const value = s.slice(from, col).trimEnd();
		if (value === '') fail('an empty item in a flow collection');
		return { kind: 'scalar', line, value, style: 'plain' };
	};
	const flowNode = () => {
		const open = flowSkip();
		const line = i + 1;
		if (open === '[') {
			col++;
			const items = [];
			for (;;) {
				if (flowSkip() === ']') break;
				items.push(flowNode());
				const next = flowSkip();
				if (next === ',') col++;
				else if (next !== ']') fail(next === ':' ? 'a `key: value` pair inside a flow list without braces' : 'a flow list whose items are not separated by commas');
			}
			col++;
			return { kind: 'seq', line, items };
		}
		if (open === '{') {
			col++;
			const entries = [];
			for (;;) {
				if (flowSkip() === '}') break;
				const key = flowScalar();
				let value = null;
				if (flowSkip() === ':') {
					col++;
					const next = flowSkip();
					if (next !== ',' && next !== '}') value = flowNode();
				}
				if (entries.some((e) => e.key === key.value)) fail(`the key ${key.value} twice in one mapping`, key.line);
				entries.push({ key: key.value, line: key.line, value });
				const next = flowSkip();
				if (next === ',') col++;
				else if (next !== '}') fail('a flow mapping whose entries are not separated by commas');
			}
			col++;
			return { kind: 'map', line, entries };
		}
		return flowScalar();
	};

	// ---- block structure ----
	/** The value that starts at `at` on the current line, in a block whose parent sits at `parentIndent`. */
	const inline = (at, parentIndent) => {
		const s = lines[i];
		const line = i + 1;
		const start = at + indentOf(s.slice(at));
		const c = s.slice(start);
		if (c[0] === '|' || c[0] === '>') {
			const h = /^[|>](?:([1-9])[+-]?|[+-]([1-9])?)?\s*(?:\s#.*)?$/.exec(c);
			if (!h) fail(`a block scalar header this guard does not read (${c})`);
			const explicit = h[1] ?? h[2];
			i++;
			let j = i;
			while (j < lines.length && lines[j].trim() === '') j++;
			const width = explicit ? Math.max(parentIndent, 0) + Number(explicit) : j < lines.length ? indentOf(lines[j]) : 0;
			const body = [];
			if (width > parentIndent) {
				while (i < lines.length && (lines[i].trim() === '' || indentOf(lines[i]) >= width)) body.push(lines[i++].slice(width));
			}
			return { kind: 'scalar', line, value: body.join('\n'), style: 'block' };
		}
		if (c[0] === '[' || c[0] === '{') {
			col = start;
			const node = flowNode();
			if (!BLANK.test(lines[i].slice(col)) || (lines[i][col] === '#' && !/\s/.test(lines[i][col - 1]))) fail('text after a flow collection closes');
			i++;
			return node;
		}
		if (c[0] === '"' || c[0] === "'") {
			const q = quoted(c, 0);
			if (!q) fail('a quote that does not close on its line');
			if (!/^(\s+#.*|\s*)$/.test(c.slice(q.end))) fail('text after a quoted value closes');
			i++;
			return { kind: 'scalar', line, value: q.value, style: 'quoted' };
		}
		if (/^[&*!%@`]/.test(c) || /^\?(\s|$)/.test(c)) fail(`a value this guard does not read (an anchor, alias, tag or the like: ${c.slice(0, 20)})`);
		// A plain scalar, and the deeper lines that continue it.
		const parts = [c.slice(0, commentAt(c)).trimEnd()];
		i++;
		while (skipBlank() && indentOf(lines[i]) > parentIndent) {
			const more = lines[i].trim();
			if (isDash(more) || keyOf(more)) fail('a key or a list item under a plain value');
			parts.push(more.slice(0, commentAt(more)).trimEnd());
			i++;
		}
		return { kind: 'scalar', line, value: parts.join(' '), style: 'plain' };
	};

	/** The node whose first line is the current one (not blank), under a parent at `parentIndent`. */
	const node = (parentIndent) => {
		const n = indentOf(lines[i]);
		const c = lines[i].slice(n);
		if (isDash(c)) return seq(n);
		if (keyOf(c)) return map(n);
		return inline(n, parentIndent);
	};

	const map = (n) => {
		const out = { kind: 'map', line: i + 1, entries: [] };
		while (skipBlank()) {
			const at = indentOf(lines[i]);
			if (at < n) break;
			const c = lines[i].slice(at);
			if (at > n) fail('a line indented deeper than the mapping it follows');
			if (isDash(c)) break;
			const k = keyOf(c);
			if (!k) fail('a line that is no `key:` inside a mapping');
			const line = i + 1;
			if (out.entries.some((e) => e.key === k.key)) fail(`the key ${k.key} twice in one mapping`);
			let value = null;
			if (BLANK.test(c.slice(k.after))) {
				i++;
				if (skipBlank()) {
					const next = indentOf(lines[i]);
					if (next > n) value = node(n);
					else if (next === n && isDash(lines[i].slice(next))) value = seq(n);
				}
			} else value = inline(at + k.after, n);
			out.entries.push({ key: k.key, line, value });
		}
		return out;
	};

	const seq = (n) => {
		const out = { kind: 'seq', line: i + 1, items: [] };
		while (skipBlank()) {
			const at = indentOf(lines[i]);
			if (at < n) break;
			const c = lines[i].slice(at);
			if (at > n) fail('a line indented deeper than the list it follows');
			if (!isDash(c)) break;
			if (BLANK.test(c.slice(1))) {
				i++;
				out.items.push(skipBlank() && indentOf(lines[i]) > n ? node(n) : null);
				continue;
			}
			// The item starts on the dash's line: read it as a block at the item's own column.
			lines[i] = `${' '.repeat(at)} ${c.slice(1)}`;
			out.items.push(node(n));
		}
		return out;
	};

	if (skipBlank() && /^---(\s+#.*|\s*)$/.test(lines[i])) i++;
	started = true;
	if (!skipBlank()) return null;
	const root = node(-1);
	if (skipBlank()) fail('a line that fits no mapping or list above it');
	return root;
}

const entry = (node, key) => (node?.kind === 'map' ? node.entries.find((e) => e.key === key) : undefined);

/**
 * Problems with the Node versions workflows ([{ where, text }]) ask for.
 * Each file is read as YAML (parseYaml), so text inside a `run:` block or a
 * quoted string is never taken for a key. Then:
 *   - every `node-version` key outside a job's `strategy` (a step's `with:`,
 *     a called workflow's `with:`), as a scalar or a list, is the 24 line or
 *     a release at or past the floor;
 *   - one that reads `${{ matrix.<axis> }}` is held through that axis in the
 *     `strategy.matrix` of the job it is in, and only that job's: the axis's
 *     own values and every `include:` entry's. No such axis there fails;
 *   - any other expression fails, and so does a file that cannot be read;
 *   - `node-version-file` may only name .tool-versions (the file this guard
 *     holds to the floor).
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
			let given = false;
			const take = (e) => {
				given = true;
				const s = scalars(e.value);
				if (s.unreadable) problems.add(`${at(e.line)}: ${label} is ${s.unreadable}; ${readable}`);
				for (const v of s.values ?? []) checkVersion(v.value, v.line, label);
			};
			if (axis !== 'include' && axis !== 'exclude' && entry(matrix, axis)) take(entry(matrix, axis));
			const include = entry(matrix, 'include');
			if (include) {
				if (include.value?.kind !== 'seq' || include.value.items.some((x) => x?.kind !== 'map')) problems.add(`${at(include.line)}: node-version reads matrix.${axis}, and this matrix's include is no list of mappings, so this guard cannot tell what it adds; ${readable}`);
				else for (const item of include.value.items) if (entry(item, axis)) take(entry(item, axis));
			}
			if (!given) problems.add(`${at(useLine)}: node-version reads matrix.${axis}, but its job's strategy.matrix gives it no value; ${fix}`);
		};
		const walk = (node, job, depth) => {
			if (node?.kind === 'seq') for (const item of node.items) walk(item, job, depth + 1);
			if (node?.kind !== 'map') return;
			for (const e of node.entries) {
				// A job's strategy holds axes, not uses: an axis is checked when a node-version reads it.
				if (job && node === job && e.key === 'strategy') continue;
				if (e.key === 'node-version') {
					const s = scalars(e.value);
					if (s.unreadable) problems.add(`${at(e.line)}: node-version is ${s.unreadable}; ${readable}`);
					for (const v of s.values ?? []) {
						const expr = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(v.value);
						if (expr) checkAxis(job, expr[1], v.line);
						else checkVersion(v.value, v.line, 'node-version');
					}
					continue;
				}
				if (e.key === 'node-version-file') {
					const v = e.value?.kind === 'scalar' && e.value.style !== 'block' ? e.value.value : null;
					if (v !== '.tool-versions') problems.add(`${at(e.line)}: node-version-file ${v ?? 'that is no plain value'}; name .tool-versions (the one file this guard holds to ${NODE_FLOOR}) or give node-version`);
					continue;
				}
				// The jobs: each entry of the top-level `jobs` mapping.
				if (depth === 0 && e.key === 'jobs' && e.value?.kind === 'map') for (const j of e.value.entries) walk(j.value, j.value, 2);
				else walk(e.value, job, depth + 1);
			}
		};
		try {
			const root = parseYaml(text);
			if (root?.kind !== 'map') problems.add(`${at(1)}: not a YAML mapping, so this guard cannot read it as a workflow`);
			else walk(root, null, 0);
		} catch (e) {
			if (!(e instanceof YamlUnreadable)) throw e;
			problems.add(`${at(e.line)}: this guard cannot read the file past here (${e.message}), so it cannot say which Node it asks for; write it in a form the reader takes (parseYaml in scripts/guards/check_node_floor.mjs)`);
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
