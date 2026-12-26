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
// listed below.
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

	// One import or re-export with its clause (names, braces, commas and stars only, so no other statement's quotes are taken for one), a bare `import '…'`, or a dynamic import.
	const IMPORT = /(?:^|\n)[ \t]*(?:import|export)\b([\w$\s{},*]*?)(?:\bfrom\s*)?['"]([^'"\n]+)['"]|\bimport\(\s*['"]([^'"\n]+)['"]\s*\)/g;

	const importsOf = (source: string) =>
		[...source.matchAll(IMPORT)]
			.map((m) => ({ clause: (m[1] ?? '').trim(), specifier: (m[2] ?? m[3])!, dynamic: m[3] !== undefined }))
			// `import type …` and `export type … from` are erased; `export type X = '…'` is no import at all.
			.filter((i) => i.dynamic || !/^type\b/.test(i.clause));

	/** The value names of `{ a, type B, c as d }` (the imported names, not their aliases); null for a default, namespace, star or dynamic import. */
	const valueNames = (clause: string): string[] | null => {
		const m = /^\{([^}]*)\}$/.exec(clause);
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
		const found: { file: string; specifier: string; clause: string; dynamic: boolean }[] = [];
		const queue = [new URL(`backend/src/${entry}`, root)];
		while (queue.length) {
			const url = queue.pop()!;
			if (seen.has(url.href)) continue;
			seen.add(url.href);
			if (url.href.endsWith('.json')) continue;
			for (const i of importsOf(readFileSync(url, 'utf8'))) {
				if (i.specifier.startsWith('@water-management/engine')) found.push({ file: url.href.slice(root.href.length), ...i });
				else if (/^\.\.?\//.test(i.specifier)) {
					const next = resolveLocal(url, i.specifier);
					// A relative string that is no module (a fixtures folder in a `new URL(…)` beside an import) resolves to nothing.
					if (next) queue.push(next);
				}
			}
		}
		return { files: seen.size, found };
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
	});

	it('finds the model where it is: the API, worker and assistant entry points reach a function that runs it', () => {
		for (const entry of ['lambda.ts', 'lambda-worker.ts', 'lambda-assistant.ts']) {
			const names = engineImports(entry).found.flatMap((i) => (i.specifier === '@water-management/engine' ? (valueNames(i.clause) ?? []) : []));
			expect(names.filter((n) => /^run(Model|Forecast)/.test(n)), entry).not.toEqual([]);
		}
	});

	it('the harmless engine subpaths import nothing but the calendar', () => {
		for (const [subpath, file] of Object.entries(HARMLESS_SUBPATHS)) {
			const specifiers = importsOf(read(`packages/engine/src/${file}`)).map((i) => i.specifier);
			expect(specifiers.filter((s) => s !== './calendar'), subpath).toEqual([]);
		}
		const exportsMap = JSON.parse(read('packages/engine/package.json')).exports as Record<string, string>;
		for (const [subpath, file] of Object.entries(HARMLESS_SUBPATHS)) expect(exportsMap[`./${subpath}`], subpath).toBe(`./src/${file}`);
	});

	it.each(['lambda-fetcher.ts', 'lambda-migrate.ts', 'lambda-renderer.ts'])('%s reaches no model code, so it needs no node_version line', (entry) => {
		const { files, found } = engineImports(entry);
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

