import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NODE_26_FLOOR, NODE_FLOOR, logNodeVersion, nodeHasHeapNumberFix } from './nodeVersion.js';

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

describe('nodeHasHeapNumberFix', () => {
	it('is false on the Node 24 releases measured failing and true from 24.23.0', () => {
		expect(nodeHasHeapNumberFix('24.15.0')).toBe(false);
		expect(nodeHasHeapNumberFix('v24.22.3')).toBe(false);
		expect(nodeHasHeapNumberFix('24.23.0')).toBe(true);
		expect(nodeHasHeapNumberFix('v24.24.0')).toBe(true);
		expect(nodeHasHeapNumberFix('24.100.0')).toBe(true);
	});

	it('follows the Node 26 backport and gives Node 25 and older lines none', () => {
		expect(nodeHasHeapNumberFix('26.9.0')).toBe(false);
		expect(nodeHasHeapNumberFix('26.11.9')).toBe(false);
		expect(nodeHasHeapNumberFix(NODE_26_FLOOR)).toBe(true);
		expect(nodeHasHeapNumberFix('26.15.1')).toBe(true);
		expect(nodeHasHeapNumberFix('25.9.0')).toBe(false);
		expect(nodeHasHeapNumberFix('22.30.0')).toBe(false);
		expect(nodeHasHeapNumberFix('27.0.0')).toBe(true);
	});

	it('is null for a version it cannot read', () => {
		expect(nodeHasHeapNumberFix('')).toBeNull();
		expect(nodeHasHeapNumberFix('twenty-four')).toBeNull();
	});
});

describe('logNodeVersion', () => {
	afterEach(() => vi.restoreAllMocks());

	it('logs one info line at or past the floor', () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect(logNodeVersion('api', { node: '24.24.0', v8: '13.6.233.17-node.66' }, 'arm64')).toBe(true);
		expect(warn).not.toHaveBeenCalled();
		expect(info).toHaveBeenCalledTimes(1);
		expect(JSON.parse(info.mock.calls[0]![0] as string)).toEqual({ event: 'node_version', role: 'api', node: '24.24.0', v8: '13.6.233.17-node.66', arch: 'arm64', floor: NODE_FLOOR, hasFix: true });
	});

	it('warns below the floor and for a version it cannot read, and does not throw', () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect(logNodeVersion('worker', { node: '24.22.3', v8: '13.6.233.17-node.63' }, 'arm64')).toBe(false);
		expect(logNodeVersion('worker', { node: '?', v8: '?' }, 'arm64')).toBeNull();
		expect(info).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledTimes(2);
		expect(JSON.parse(warn.mock.calls[0]![0] as string)).toMatchObject({ event: 'node_version', node: '24.22.3', hasFix: false });
	});
});

describe('the floor, in one piece', () => {
	it("is the guard's floor", () => {
		expect(read('scripts/guards/check_node_floor.mjs')).toContain(`export const NODE_FLOOR = '${NODE_FLOOR}';`);
	});

	it('is logged at init by each Lambda entry point that runs the model', () => {
		for (const [file, role] of [['lambda.ts', 'api'], ['lambda-worker.ts', 'worker'], ['lambda-assistant.ts', 'assistant']] as const) {
			expect(read(`backend/src/${file}`), file).toContain(`logNodeVersion('${role}');`);
		}
	});
});

// The fetcher, migrate and renderer Lambdas log no node_version line because
// none of them runs the model (docs/deployment.md § The Lambdas' Node
// version). That is a fact about their imports, so it is read from them here:
// every module each entry point reaches (static and dynamic imports, followed
// through the backend's own files; `import type` and `export type` lines
// carry no code and are skipped) may import from the engine only what is
// listed below. The specifiers are found whatever the clause before them
// holds; a dynamic import that is no plain string fails the walk.
describe('the Lambda entry points that log no Node version', () => {
	/** Engine subpaths with no model code: each is one file that imports, at most, ./calendar (checked below). */
	const HARMLESS_SUBPATHS: Record<string, string> = {
		calendar: 'calendar.ts',
		dws: 'dws.ts',
		languages: 'languages.ts',
		plans: 'plans.ts',
		provenance: 'seriesProvenance.ts',
		retention: 'retention.ts',
		'sentinel-credit': 'evidence/sentinelCredit.ts',
		'station-format': 'stationFormat.ts'
	};
	/** Values these entry points take from the engine's root: a name cleaner, the donor set's canonical JSON and the GR4J parameter table. None runs a day loop or a summary. */
	const HARMLESS_ROOT_VALUES = ['GR4J_PARAMS', 'donorSetCanonical', 'oneLineName'];

	// Every module specifier a source names, found by the specifier alone so that nothing about the
	// clause before it can hide one: `from '…'` (an import or a re-export, on one line or many), a
	// bare `import '…'` and `import('…')` (with or without white space or a comment before its
	// bracket). They are looked for in the source's code only: `codeOf` first blanks every comment,
	// regular expression and template text and fills every string, so a sentence, a pattern or a
	// message that reads like an import is never one, and nothing has to be guessed from how a call is
	// spaced. An `import(` whose argument is neither a plain string nor a const holding one
	// (`const sdk = '…'; await import(sdk)`, which keeps a bundler from following it) is `unreadable`,
	// which fails the walk. (TypeScript's own scanner would be the exact tool, but the backend's
	// `typescript` is 7, which ships the native compiler and no `createSourceFile` or `preProcessFile`.)
	const FROM = /\bfrom\s*(['"])([^'"\n]+)\1/g;
	const SIDE_EFFECT = /(?<![\w$.])import\s*(['"])([^'"\n]+)\1/g;
	const DYNAMIC = /(?<![\w$.])import\s*\(/g;
	const DYNAMIC_CONST = /^\s*([A-Za-z_$][\w$]*)\s*\)/;
	const DYNAMIC_ARG = /^\s*(['"])([^'"\n]+)\1\s*[,)]/;
	// The clause of the statement a `from` ends: names, braces, commas and stars back to its `import`
	// or `export`, never across another statement's keyword. Sticky, so it is tried at one place.
	const STATEMENT = /(?<![\w$.])(?:import|export)\b((?:(?!\b(?:import|export)\b)[\w$\s{},*])*?)from\s*['"]/y;
	const KEYWORD = /(?<![\w$.])(?:import|export)\b/g;
	/** Words a regular expression may follow (after any other word, a number or a closing bracket, `/` divides). */
	const BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'in', 'of', 'void', 'delete', 'throw', 'new', 'yield', 'await', 'else', 'do', 'instanceof']);

	type Import = { clause: string | null; specifier: string; dynamic: boolean; unreadable?: string };

	/**
	 * A source's code alone, the same length and lines: comments, regular expressions and the text of
	 * template literals are spaces (a template's `${ … }` is code and stays), and each string literal
	 * keeps its quotes round a run of `_`, its text kept in `strings` under the opening quote's index.
	 * Anything that does not close (a string or regular expression at its line's end, a comment or a
	 * template at the file's) throws: the reader lost its place, and nothing after it can be trusted.
	 */
	const codeOf = (source: string): { code: string; strings: Map<number, string> } => {
		const out = source.split('');
		const strings = new Map<number, string>();
		const n = source.length;
		const lineOf = (at: number) => source.slice(0, at).split('\n').length;
		const blank = (from: number, to: number) => {
			for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
		};
		/** The brace depth at which each open template's `${` sits. */
		const templates: number[] = [];
		let braces = 0;
		/** The last code character read, and where (what a `/` follows decides what it is). */
		let last = '';
		let lastAt = -1;
		/** Template text from `from` to its closing backtick or next `${`: blanked; the index after it. */
		const templateText = (from: number): number => {
			for (let j = from; j < n; j++) {
				if (source[j] === '\\') j++;
				else if (source[j] === '`') {
					blank(from, j);
					return j + 1;
				} else if (source[j] === '$' && source[j + 1] === '{') {
					blank(from, j);
					templates.push(braces++);
					return j + 2;
				}
			}
			throw new Error(`line ${lineOf(from)}: a template literal that does not close`);
		};
		let i = 0;
		while (i < n) {
			const c = source[i]!;
			const next = source[i + 1];
			if (/\s/.test(c)) {
				i++;
			} else if (c === '/' && next === '/') {
				const end = source.indexOf('\n', i);
				blank(i, end < 0 ? n : end);
				i = end < 0 ? n : end;
			} else if (c === '/' && next === '*') {
				const end = source.indexOf('*/', i + 2);
				if (end < 0) throw new Error(`line ${lineOf(i)}: a comment that does not close`);
				blank(i, end + 2);
				i = end + 2;
			} else if (c === "'" || c === '"') {
				let j = i + 1;
				while (j < n && source[j] !== c) {
					if (source[j] === '\n') throw new Error(`line ${lineOf(i)}: a string that does not close on its line`);
					j += source[j] === '\\' ? 2 : 1;
				}
				if (j >= n) throw new Error(`line ${lineOf(i)}: a string that does not close on its line`);
				strings.set(i, source.slice(i + 1, j));
				for (let k = i + 1; k < j; k++) out[k] = '_';
				last = c;
				lastAt = j;
				i = j + 1;
			} else if (c === '`') {
				i = templateText(i + 1);
				last = '`';
				lastAt = i - 1;
			} else if (c === '}' && templates.length && templates[templates.length - 1] === braces - 1) {
				templates.pop();
				braces--;
				i = templateText(i + 1);
				last = '`';
				lastAt = i - 1;
			} else if (c === '/' && (!/[\w$)\]}'"`]/.test(last) || (/[\w$]/.test(last) && BEFORE_REGEX.has(/[\w$]+$/.exec(source.slice(0, lastAt + 1))![0])))) {
				let j = i + 1;
				let inClass = false;
				while (j < n && (inClass || source[j] !== '/')) {
					if (source[j] === '\n') throw new Error(`line ${lineOf(i)}: a regular expression that does not close on its line`);
					if (source[j] === '[') inClass = true;
					else if (source[j] === ']') inClass = false;
					j += source[j] === '\\' ? 2 : 1;
				}
				if (j >= n) throw new Error(`line ${lineOf(i)}: a regular expression that does not close on its line`);
				j++;
				while (j < n && /[a-z]/.test(source[j]!)) j++;
				blank(i, j);
				last = ')';
				lastAt = j - 1;
				i = j;
			} else if (c === '!' && next !== '=' && /[\w$)\]}'"`]/.test(last)) {
				// TypeScript's postfix `!` (`cells[0]! / nx`): what stood before it is still what a `/` follows.
				i++;
			} else {
				if (c === '{') braces++;
				else if (c === '}') braces--;
				last = c;
				lastAt = i;
				i++;
			}
		}
		if (templates.length) throw new Error('a template literal that does not close');
		return { code: out.join(''), strings };
	};

	/** A `from`'s clause; null when the code before it is no import or export clause this reads. */
	const clauseBefore = (code: string, fromAt: number): string | null => {
		// The earliest keyword whose statement reaches this `from`.
		for (const k of code.slice(0, fromAt).matchAll(KEYWORD)) {
			STATEMENT.lastIndex = k.index;
			const m = STATEMENT.exec(code);
			if (m && m.index + m[0].length > fromAt) return m[1]!.trim();
		}
		return null;
	};

	/** `import type …` and `export type … from` are erased (a default import that is named `type` is not one). */
	const typeOnly = (clause: string | null) => clause !== null && /^type\s+[\w$*{]/.test(clause);

	const allImportsOf = (source: string): Import[] => {
		const { code, strings } = codeOf(source);
		/** The string literal a match ends with or holds as its only one: its text, by its opening quote. */
		const text = (matchAt: number, match: RegExpMatchArray) => strings.get(matchAt + match[0].indexOf(match[1]!))!;
		const found: (Import & { at: number })[] = [];
		for (const m of code.matchAll(FROM)) found.push({ at: m.index, clause: clauseBefore(code, m.index), specifier: text(m.index, m), dynamic: false });
		for (const m of code.matchAll(SIDE_EFFECT)) found.push({ at: m.index, clause: '', specifier: text(m.index, m), dynamic: false });
		for (const m of code.matchAll(DYNAMIC)) {
			const argAt = m.index + m[0].length;
			const rest = code.slice(argAt);
			const arg = DYNAMIC_ARG.exec(rest);
			const named = DYNAMIC_CONST.exec(rest)?.[1];
			const held = named ? [...code.matchAll(new RegExp(String.raw`\bconst\s+${named.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\s*=\s*(['"])([^'"\n]+)\1\s*;`, 'g'))] : [];
			if (arg) found.push({ at: m.index, clause: '', specifier: text(argAt, arg), dynamic: true });
			else if (held.length === 1) found.push({ at: m.index, clause: '', specifier: text(held[0]!.index, held[0]!), dynamic: true });
			else found.push({ at: m.index, clause: '', specifier: '', dynamic: true, unreadable: `import(${source.slice(argAt, argAt + 40).split('\n')[0]}…` });
		}
		return found.sort((x, y) => x.at - y.at).map(({ at: _at, ...i }) => i);
	};

	/** The imports that carry code. */
	const importsOf = (source: string) => allImportsOf(source).filter((i) => !typeOnly(i.clause));

	/** The value names of `{ a, type B, c as d }` (the imported names, not their aliases); null for a default, namespace, star or dynamic import, and for a clause that could not be read. */
	const valueNames = (clause: string | null): string[] | null => {
		const m = /^\{([^}]*)\}$/.exec(clause ?? '');
		if (!m) return null;
		return m[1]!
			.split(',')
			.map((s) => s.trim())
			.filter((s) => s && !/^type\b/.test(s))
			.map((s) => s.split(/\s+as\s+/)[0]!);
	};

	const resolveLocal = (from: URL, specifier: string): URL | null => {
		const base = new URL(specifier, from);
		for (const candidate of [base.href, base.href.replace(/\.js$/, '.ts'), `${base.href}.ts`, `${base.href}/index.ts`]) {
			if (/\.(ts|mjs|js|json)$/.test(candidate) && existsSync(fileURLToPath(candidate))) return new URL(candidate);
		}
		return null;
	};

	/** Every engine import reachable from an entry point, with the file that makes it. */
	const engineImports = (entry: string) => {
		const seen = new Set<string>();
		const found: { file: string; specifier: string; clause: string | null; dynamic: boolean }[] = [];
		const unreadable: string[] = [];
		const queue = [new URL(`backend/src/${entry}`, root)];
		while (queue.length) {
			const url = queue.pop()!;
			if (seen.has(url.href)) continue;
			seen.add(url.href);
			if (url.href.endsWith('.json')) continue;
			for (const i of importsOf(readFileSync(url, 'utf8'))) {
				if (i.unreadable) unreadable.push(`${url.href.slice(root.href.length)}: ${i.unreadable}`);
				else if (i.specifier.startsWith('@water-management/engine')) found.push({ file: url.href.slice(root.href.length), ...i });
				else if (/^\.\.?\//.test(i.specifier)) {
					const next = resolveLocal(url, i.specifier);
					// A relative string that is no module (a fixtures folder in a `new URL(…)` beside an import) resolves to nothing.
					if (next) queue.push(next);
				}
			}
		}
		return { files: seen.size, found, unreadable };
	};

	it('reads imports the way the entry points write them', () => {
		const source = [
			"import type { A } from './types.js';",
			"import { b, type C, d as e } from '@water-management/engine';",
			"import {\n\tf,\n\tg\n} from './multi.js';",
			"export { h } from './again.js';",
			"export type Mode = 'cap' | 'full';",
			"export const text = (x: unknown) => (typeof x === 'string' ? x : './not-a-module.js');",
			"const sdk = await import('@aws-sdk/client-s3');"
		].join('\n');
		expect(importsOf(source).map((i) => i.specifier)).toEqual(['@water-management/engine', './multi.js', './again.js', '@aws-sdk/client-s3']);
		expect(valueNames(importsOf(source)[0]!.clause)).toEqual(['b', 'd']);
		expect(valueNames('* as engine')).toBeNull();
		expect(valueNames('')).toBeNull();
		expect(valueNames(null)).toBeNull();
	});

	// Each form below is one the earlier single pattern could step over without a failure
	// (its clause allowed no `/`, so a comment inside the braces hid the whole import).
	it('finds every specifier whatever its clause holds: comments, many lines, type, side-effect, dynamic and re-export forms', () => {
		const forms: [source: string, specifier: string, carriesCode: boolean, names?: string[] | null][] = [
			["import { a /* why: it's here */, b } from './comment-block.js';", './comment-block.js', true, ['a', 'b']],
			["import {\n\tc, // the day loop's \"own\" name; see import notes\n\ttype D,\n\te as f\n} from './comment-line.js';", './comment-line.js', true, ['c', 'e']],
			["import {\n\tg,\n\th\n}\n\tfrom\n\t'./multi-line.js';", './multi-line.js', true, ['g', 'h']],
			["import type { I } from './type-only.js';", './type-only.js', false],
			["import type {\n\tJ, // a comment\n\tK\n} from './type-only-multi.js';", './type-only-multi.js', false],
			["import type * as types from './type-star.js';", './type-star.js', false],
			["import type from './default-named-type.js';", './default-named-type.js', true, null],
			["import type, { l } from './default-named-type-and-names.js';", './default-named-type-and-names.js', true, null],
			["import './side-effect.js';", './side-effect.js', true, null],
			['import "./side-effect-double.js"', './side-effect-double.js', true, null],
			["import m, { n } from './default-and-names.js';", './default-and-names.js', true, null],
			["import * as o from './namespace.js';", './namespace.js', true, null],
			["import{p}from'./minified.js';", './minified.js', true, ['p']],
			["const q = await import('./dynamic.js');", './dynamic.js', true, null],
			["const r = import(\n\t/* lazy: Lambda's cold start */\n\t'./dynamic-multi.js'\n);", './dynamic-multi.js', true, null],
			["const { s } = await import('./dynamic-with.js', { with: { type: 'json' } });", './dynamic-with.js', true, null],
			["export { t, type U } from './re-export.js';", './re-export.js', true, ['t']],
			["export {\n\tv, /* one */\n\tw\n} from './re-export-multi.js';", './re-export-multi.js', true, ['v', 'w']],
			["export * from './re-export-star.js';", './re-export-star.js', true, null],
			["export * as x from './re-export-namespace.js';", './re-export-namespace.js', true, null],
			["export type { Y } from './re-export-type.js';", './re-export-type.js', false],
			// A type export with no `from` and no semicolon must not lend its `type` to the import after it.
			["export type { Z }\nimport { runModel } from './after-type-export.js'", './after-type-export.js', true, ['runModel']],
			["export default thing\nimport { late } from './after-default-export.js'", './after-default-export.js', true, ['late']],
			["const one = 1; import { same } from './same-line.js';", './same-line.js', true, ['same']]
		];
		// Each alone, then all in one file (so that no form hides its neighbour).
		for (const [source, specifier, carriesCode, names] of forms) {
			expect(allImportsOf(source).map((i) => i.specifier), source).toEqual([specifier]);
			const read = importsOf(source);
			expect(read.map((i) => i.specifier), source).toEqual(carriesCode ? [specifier] : []);
			if (carriesCode) expect(valueNames(read[0]!.clause), source).toEqual(names);
			expect(read.filter((i) => i.unreadable), source).toEqual([]);
		}
		const all = forms.map(([source]) => source).join('\n');
		expect(allImportsOf(all).map((i) => i.specifier)).toEqual(forms.map(([, specifier]) => specifier));
		expect(importsOf(all).map((i) => i.specifier)).toEqual(forms.filter(([, , carriesCode]) => carriesCode).map(([, specifier]) => specifier));
		expect(importsOf(all).map((i) => valueNames(i.clause))).toEqual(forms.filter(([, , carriesCode]) => carriesCode).map(([, , , names]) => names));
	});

	it('takes nothing that is no import, and says so when it cannot read one', () => {
		const none = ["export type Mode = 'cap' | 'full';", "const meta = import.meta.url;", "const s = text.from('a');", "db.import('./not-a-module.js');", "const importer = 'x';", '// Pre-computed at import (ingest/soils.py) on a grid', 'const path = /^\\/reference\\/import(\\/preview)?$/;'].join('\n');
		expect(allImportsOf(none)).toEqual([]);
		// A specifier whose clause is not one this reads is still followed, with no names (so an engine import fails the check).
		const odd = allImportsOf("import { a = 1 } from '@water-management/engine';");
		expect(odd).toEqual([{ clause: null, specifier: '@water-management/engine', dynamic: false }]);
		expect(valueNames(odd[0]!.clause)).toBeNull();
		// A const that holds the specifier is read through; `import (` with a space still counts before a string.
		expect(importsOf("const sdk = '@aws-sdk/client-x';\nconst m = await import(sdk);")).toEqual([{ clause: '', specifier: '@aws-sdk/client-x', dynamic: true }]);
		expect(importsOf("const m = await import ('./spaced.js');").map((i) => i.specifier)).toEqual(['./spaced.js']);
		for (const source of ['const m = await import(name);', "let sdk = './a.js';\nawait import(sdk);", "const sdk = cond ? './a.js' : './b.js';\nawait import(sdk);", 'const m = await import(`./feeds/${kind}.js`);', "const m = await import('./a' + b);"]) {
			expect(importsOf(source).map((i) => Boolean(i.unreadable)), source).toEqual([true]);
		}
	});

	// Before, `import (` with a space was skipped unless a string followed (prose in a comment reads that
	// way), so a real call written with a space was never read; and text in a comment, a string or a regular
	// expression that looked like an import was followed.
	it('reads a dynamic import written with a space, and fails on one it cannot resolve', () => {
		expect(importsOf('const m = await import (name);').map((i) => Boolean(i.unreadable))).toEqual([true]);
		expect(importsOf('const m = await import\n\t(\n\t\tname\n\t);').map((i) => Boolean(i.unreadable))).toEqual([true]);
		expect(importsOf('const m = await import (`./feeds/${kind}.js`);').map((i) => Boolean(i.unreadable))).toEqual([true]);
		expect(importsOf("const sdk = '@aws-sdk/client-y';\nconst m = await import (sdk);")).toEqual([{ clause: '', specifier: '@aws-sdk/client-y', dynamic: true }]);
		expect(importsOf("const m = await import /* lazy */ ('./spaced-comment.js');").map((i) => i.specifier)).toEqual(['./spaced-comment.js']);
	});

	it('takes no import from a comment, a string, a template or a regular expression, and still reads the code beside them', () => {
		const none = [
			"// const a = await import('./in-line-comment.js');",
			"/* import b from './in-block-comment.js';\n   import './in-block-comment-2.js'; */",
			"/** @see import('./in-doc-comment.js') and export * from './in-doc-comment-2.js' */",
			'const c = "await import(\'./in-double-string.js\')";',
			"const d = 'import e from \"./in-single-string.js\"';",
			"const f = 'export { g } from \\'./in-escaped-string.js\\'';",
			"const h = `import i from './in-template.js'; import('./in-template-2.js')`;",
			"const j = /import\\('.\\/in-regex.js'\\)/.test(text);",
			"const k = /from\\s+['\"][^/]+\\/in-regex-class.js['\"]/g;",
			"const l = [1, 2].map((x) => x / 2).filter((x) => /import '\\.\\/in-regex-2\\.js'/.test(String(x)));",
			'// at import (ingest/soils.py) on a grid; import (name) in prose'
		].join('\n');
		expect(allImportsOf(none)).toEqual([]);
		const mixed = [
			"const url = 'https://example.com/a'; // import './after-url-comment.js'",
			"import './after-url.js';",
			"const half = total / 2; const m = await import('./after-division.js'); const q = (a + b) / c / d;",
			"const n = `${await import('./in-template-expression.js')} and import('./in-template-text.js') ${`${x / 2}` /* import('./nested.js') */}`;",
			"const o = cond ? /['\"`]/ : /[/]import\\('.\\/class-slash.js'\\)/;",
			"export { p } from './after-regex.js';",
			"const r = x.replace(/\\/\\*/g, '') && (await import('./after-comment-like-regex.js')); /* closes */",
			"const s = '/*'; import './after-comment-like-string.js'; const t = '*/';",
			// TypeScript's postfix `!` before a division is no start of a regular expression.
			"const cell = cells[0]! / nx; import './after-non-null.js'; const rest = total! / 2; const no = !/import '.\\/negated-regex.js'/.test(x);"
		].join('\n');
		expect(allImportsOf(mixed).map((i) => i.specifier)).toEqual(['./after-url.js', './after-division.js', './in-template-expression.js', './after-regex.js', './after-comment-like-regex.js', './after-comment-like-string.js', './after-non-null.js']);
		expect(allImportsOf(mixed).filter((i) => i.unreadable)).toEqual([]);
		// Text the reader cannot split into code and not-code fails; it is never read as if nothing were there.
		for (const open of ["const a = 'no end;\nimport './x.js';", "const b = `no end;\nimport './x.js';", "/* no end\nimport './x.js';", "const c = cond ? /no end\n : import('./x.js');"]) {
			expect(() => allImportsOf(open), open).toThrow(/does not close/);
		}
	});

	it('finds the model where it is: the API, worker and assistant entry points reach a function that runs it', () => {
		for (const entry of ['lambda.ts', 'lambda-worker.ts', 'lambda-assistant.ts']) {
			expect(engineImports(entry).unreadable, entry).toEqual([]);
			const names = engineImports(entry).found.flatMap((i) => (i.specifier === '@water-management/engine' ? (valueNames(i.clause) ?? []) : []));
			expect(names.filter((n) => /^run(Model|Forecast)/.test(n)), entry).not.toEqual([]);
		}
	});

	it('the harmless engine subpaths import nothing but the calendar', () => {
		for (const [subpath, file] of Object.entries(HARMLESS_SUBPATHS)) {
			const specifiers = importsOf(read(`packages/engine/src/${file}`)).map((i) => i.unreadable ?? i.specifier);
			expect(specifiers.filter((s) => s !== './calendar'), subpath).toEqual([]);
		}
		const exportsMap = JSON.parse(read('packages/engine/package.json')).exports as Record<string, string>;
		for (const [subpath, file] of Object.entries(HARMLESS_SUBPATHS)) expect(exportsMap[`./${subpath}`], subpath).toBe(`./src/${file}`);
	});

	it.each(['lambda-fetcher.ts', 'lambda-migrate.ts', 'lambda-renderer.ts'])('%s reaches no model code, so it needs no node_version line', (entry) => {
		const { files, found, unreadable } = engineImports(entry);
		// An import() whose argument is no plain string: the walk cannot say what it loads.
		expect(unreadable).toEqual([]);
		expect(files, 'the walk left the entry point').toBeGreaterThan(20);
		expect(found.length).toBeGreaterThan(0);
		// A failure here means this Lambda may now run the model: read the new
		// import, and either add `logNodeVersion('<role>')` to the entry point
		// (and move it to the list above) or, if it is as harmless as these,
		// name it here and in docs/deployment.md § The Lambdas' Node version.
		const problems = found.flatMap((i) => {
			const subpath = i.specifier.slice('@water-management/engine'.length).replace(/^\//, '');
			if (subpath) return subpath in HARMLESS_SUBPATHS ? [] : [`${i.file}: ${i.specifier}`];
			const names = valueNames(i.clause);
			if (!names) return [`${i.file}: ${i.dynamic ? 'import()' : i.clause || 'a bare import'} of the engine's root`];
			return names.filter((n) => !HARMLESS_ROOT_VALUES.includes(n)).map((n) => `${i.file}: ${n}`);
		});
		expect(problems).toEqual([]);
		expect(read(`backend/src/${entry}`)).not.toContain('logNodeVersion(');
	});
});

