// A small YAML reader for the repo's guards: the subset GitHub workflows are
// written in, read into a tree that keeps each node's line. The root package
// has no dependencies, so there is no YAML library to use; a guard that needs
// to know where in a file a key stands (a job's, a step's) reads it with this
// rather than by line patterns. It never guesses: what it does not know it
// throws on (YamlUnreadable), and a guard turns that into a failure.
//
// Used by: check_node_floor.mjs.
// Tests:   scripts/guards/yaml_subset.test.mjs (pnpm test:guards).

/** Text parseYaml cannot read: `line` is 1-based. */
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

/** A double-quoted scalar's escapes (YAML 1.2 § 5.7) that workflows have a use for; any other is refused, not guessed at. */
const ESCAPE = /^\\(?:([0tnr"/\\ ])|x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4}))/;
const ESCAPED = { 0: '\0', t: '\t', n: '\n', r: '\r', '"': '"', '/': '/', '\\': '\\', ' ': ' ' };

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
 * a second document, a repeated key, an unusual escape, a quote that does not close on its line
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
			if (q === '"' && s[j] === '\\') {
				const e = ESCAPE.exec(s.slice(j));
				if (!e) fail(`an escape this reader does not know (${s.slice(j, j + 2)})`);
				value += e[1] ? ESCAPED[e[1]] : String.fromCodePoint(Number.parseInt(e[2] ?? e[3], 16));
				j += e[0].length - 1;
			}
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

/**
 * The value a scalar node stands for, by YAML 1.2's core schema
 * (yaml.org/spec/1.2.2, § 10.3.2): null, a boolean, a number or a string.
 * Only a plain scalar has a type of its own; a quoted or block one is always
 * a string, so 24 and 24.0 are one number and '24' is neither.
 */
export function scalarValue(node) {
	const text = node.value;
	if (node.style !== 'plain') return text;
	if (/^(~|null|Null|NULL|)$/.test(text)) return null;
	if (/^(true|True|TRUE)$/.test(text)) return true;
	if (/^(false|False|FALSE)$/.test(text)) return false;
	if (/^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/.test(text) || /^0o[0-7]+$/.test(text) || /^0x[0-9a-fA-F]+$/.test(text)) return Number(text);
	if (/^[-+]?\.(inf|Inf|INF)$/.test(text)) return text[0] === '-' ? -Infinity : Infinity;
	if (/^\.(nan|NaN|NAN)$/.test(text)) return NaN;
	return text;
}
