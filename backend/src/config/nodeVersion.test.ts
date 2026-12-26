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
	// bare `import '…'` and `import('…')`. Text that only looks like one (in a comment or a string) is
	// taken too: that errs towards following too much. An `import(` whose argument is neither a plain
	// string nor a const holding one (`const sdk = '…'; await import(sdk)`, which keeps a bundler from
	// following it) is `unreadable`, which fails the walk. `import (` with a space is read only before
	// a string: the formatter writes no call that way, and prose does ("at import (ingest/soils.py)").
	// `import(\` is inside a regular expression (no argument starts with a backslash).
	const FROM = /\bfrom\s*(['"])([^'"\n]+)\1/g;
	const SIDE_EFFECT = /(?<![\w$.])import\s*(['"])([^'"\n]+)\1/g;
	const DYNAMIC = /(?<![\w$.])import(\s*)\(/g;
	const DYNAMIC_CONST = /^\s*([A-Za-z_$][\w$]*)\s*\)/;
	// Each comment whole, one way only (a pattern that could also end one early backtracks without end on a long clause that is no import).
	const COMMENT = String.raw`\/\*(?:(?!\*\/)[\s\S])*\*\/|\/\/[^\n]*(?![^\n])`;
	const DYNAMIC_ARG = new RegExp(String.raw`^(?:\s|${COMMENT})*(['"])([^'"\n]+)\1(?:\s|${COMMENT})*[,)]`);
	// The clause of the statement a `from` ends: names, braces, commas, stars and comments back to its
	// `import` or `export`, never across another statement's keyword. Sticky, so it is tried at one place.
	const STATEMENT = new RegExp(String.raw`(?<![\w$.])(?:import|export)\b((?:${COMMENT}|(?!\b(?:import|export)\b)[\w$\s{},*])*?)from\s*['"]`, 'y');
	const KEYWORD = /(?<![\w$.])(?:import|export)\b/g;

	type Import = { clause: string | null; specifier: string; dynamic: boolean; unreadable?: string };

	/** A `from`'s clause without its comments; null when the text before it is no import or export clause this reads. */
	const clauseBefore = (source: string, fromAt: number): string | null => {
		// The earliest keyword whose statement reaches this `from`: a later one that also does is a word in one of the clause's comments.
		for (const k of source.slice(0, fromAt).matchAll(KEYWORD)) {
			STATEMENT.lastIndex = k.index;
			const m = STATEMENT.exec(source);
			if (m && m.index + m[0].length > fromAt) return m[1]!.replace(new RegExp(COMMENT, 'g'), ' ').trim();
		}
		return null;
	};

	/** `import type …` and `export type … from` are erased (a default import that is named `type` is not one). */
	const typeOnly = (clause: string | null) => clause !== null && /^type\s+[\w$*{]/.test(clause);

	const allImportsOf = (source: string): Import[] => {
		const found: (Import & { at: number })[] = [];
		for (const m of source.matchAll(FROM)) found.push({ at: m.index, clause: clauseBefore(source, m.index), specifier: m[2]!, dynamic: false });
		for (const m of source.matchAll(SIDE_EFFECT)) found.push({ at: m.index, clause: '', specifier: m[2]!, dynamic: false });
		for (const m of source.matchAll(DYNAMIC)) {
			const rest = source.slice(m.index + m[0].length);
			const arg = DYNAMIC_ARG.exec(rest);
			const named = DYNAMIC_CONST.exec(rest)?.[1];
			const held = named ? [...source.matchAll(new RegExp(String.raw`\bconst\s+${named.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\s*=\s*(['"])([^'"\n]+)\1\s*;`, 'g'))] : [];
			if (arg) found.push({ at: m.index, clause: '', specifier: arg[2]!, dynamic: true });
			else if (m[1] !== '' || rest.startsWith('\\')) continue;
			else if (held.length === 1) found.push({ at: m.index, clause: '', specifier: held[0]![2]!, dynamic: true });
			else found.push({ at: m.index, clause: '', specifier: '', dynamic: true, unreadable: `import(${rest.slice(0, 40).split('\n')[0]}…` });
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

