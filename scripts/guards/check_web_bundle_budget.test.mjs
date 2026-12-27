import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	BUDGET,
	MAX_ENTRY_KB,
	WORKSPACE_PAGE,
	budgetEntries,
	effectiveBudget,
	kb,
	newEntry,
	pageBuildWorkerViolations,
	landingChunks,
	landingFirstLoad,
	measureLandingFirstLoad,
	mapChunks,
	measure,
	parseEntry,
	readBudgetEntries,
	spreadsheetChunkViolations,
	tabChunks,
	tabModules,
	violations,
} from './check_web_bundle_budget.mjs';

const budget = { totalCodeKb: 30, largestChunkKb: 5, largestTabChunkKb: 7, largestWorkerKb: 8, largestSpreadsheetWorkerKb: 12, largestSpreadsheetChunkKb: 9, largestAssetKb: 3, landingKb: 6, landingFirstLoadKb: 10, mapKb: 20 };

test('kb rounds up once, not per file', () => {
	assert.equal(kb(0), 0);
	assert.equal(kb(1), 1);
	assert.equal(kb(1024), 1);
	assert.equal(kb(1025), 2);
	// Two 600-byte files are 2 KB rounded each but 2 KB summed only when summed first.
	const m = measure([
		{ path: 'a.js', gzipBytes: 600 },
		{ path: 'b.js', gzipBytes: 600 },
	]);
	assert.equal(m.totalCodeKb, 2);
	const m3 = measure([
		{ path: 'a.js', gzipBytes: 300 },
		{ path: 'b.js', gzipBytes: 300 },
		{ path: 'c.js', gzipBytes: 300 },
	]);
	assert.equal(m3.totalCodeKb, 1, 'three 300-byte chunks are 1 KB, not 3');
});

test('JS and CSS count as code; everything else is an asset', () => {
	const m = measure([
		{ path: '_app/immutable/chunks/x.js', gzipBytes: 2048 },
		{ path: '_app/immutable/assets/y.css', gzipBytes: 1024 },
		{ path: 'fonts/z.woff2', gzipBytes: 4096 },
		{ path: 'index.html', gzipBytes: 512 },
	]);
	assert.equal(m.codeCount, 2);
	assert.equal(m.totalCodeKb, 3);
	assert.deepEqual(m.largestChunk, { path: '_app/immutable/chunks/x.js', kb: 2 });
	assert.deepEqual(m.largestAsset, { path: 'fonts/z.woff2', kb: 4 });
});

test('a build under every ceiling passes', () => {
	const m = measure([
		{ path: 'a.js', gzipBytes: 4 * 1024 },
		{ path: 'b.css', gzipBytes: 1024 },
		{ path: 'icon.png', gzipBytes: 1024 },
	]);
	assert.deepEqual(violations(m, budget), []);
});

test('each ceiling fails on its own', () => {
	const total = measure(Array.from({ length: 8 }, (_, i) => ({ path: `${i}.js`, gzipBytes: 4 * 1024 })));
	const totalMessage = violations(total, budget).join('\n');
	assert.match(totalMessage, /Total gzipped JS\+CSS is 32 KB, over the 30 KB budget by 2 KB/);
	assert.match(totalMessage, /new entry file: pnpm gen:bundle-budget <slug> <kb>/);
	assert.match(totalMessage, /scripts\/guards\/bundle-budget\/<date>-<slug>\.json/);
	assert.match(totalMessage, /Don't edit BUDGET\.totalCodeKb/);

	const chunk = measure([{ path: 'big.js', gzipBytes: 6 * 1024 }]);
	const v = violations(chunk, budget);
	assert.equal(v.length, 1);
	assert.match(v[0], /Largest chunk big\.js is 6 KB/);

	const asset = measure([
		{ path: 'a.js', gzipBytes: 1024 },
		{ path: 'font.woff2', gzipBytes: 4 * 1024 },
	]);
	assert.match(violations(asset, budget).join('\n'), /Asset font\.woff2 is 4 KB/);
});

test('a Web Worker has its own ceiling, and still counts in the total', () => {
	const m = measure([
		{ path: '_app/immutable/workers/autocal.worker-x.js', gzipBytes: 7 * 1024 },
		{ path: '_app/immutable/chunks/page.js', gzipBytes: 4 * 1024 },
	]);
	assert.deepEqual(m.largestWorker, { path: '_app/immutable/workers/autocal.worker-x.js', kb: 7 });
	assert.deepEqual(m.largestChunk, { path: '_app/immutable/chunks/page.js', kb: 4 });
	assert.equal(m.totalCodeKb, 11);
	assert.deepEqual(violations(m, budget), [], 'a 7 KB worker is over the 5 KB page-chunk ceiling but under its own 8 KB');
	const big = measure([{ path: '_app/immutable/workers/w.js', gzipBytes: 9 * 1024 }]);
	const v = violations(big, budget);
	assert.equal(v.length, 1);
	assert.match(v[0], /Web Worker _app\/immutable\/workers\/w\.js is 9 KB, over the 8 KB per-worker budget/);
	// A page chunk named like a worker elsewhere is still a page chunk.
	assert.equal(measure([{ path: '_app/immutable/chunks/workers.js', gzipBytes: 1024 }]).largestWorker.kb, 0);
});

test('a spreadsheet worker has its own ceiling, apart from the calibration worker', () => {
	const m = measure([
		{ path: '_app/immutable/workers/export.worker-abc.js', gzipBytes: 11 * 1024 },
		{ path: '_app/immutable/workers/import.worker-def.js', gzipBytes: 10 * 1024 },
		{ path: '_app/immutable/workers/autocal.worker-x.js', gzipBytes: 7 * 1024 },
	]);
	assert.deepEqual(m.largestSpreadsheetWorker, { path: '_app/immutable/workers/export.worker-abc.js', kb: 11 });
	assert.deepEqual(m.largestWorker, { path: '_app/immutable/workers/autocal.worker-x.js', kb: 7 });
	assert.equal(m.totalCodeKb, 28);
	assert.deepEqual(violations(m, budget), [], 'an 11 KB spreadsheet worker is over the 8 KB worker ceiling but under its own 12 KB');
	const big = violations(measure([{ path: '_app/immutable/workers/import.worker-z.js', gzipBytes: 13 * 1024 }]), budget);
	assert.equal(big.length, 1);
	assert.match(big[0], /Spreadsheet worker _app\/immutable\/workers\/import\.worker-z\.js is 13 KB, over the 12 KB spreadsheet-worker budget/);
	// Another worker named "…export…" is not a spreadsheet worker.
	assert.equal(measure([{ path: '_app/immutable/workers/csvexport.worker-z.js', gzipBytes: 1024 }]).largestSpreadsheetWorker.kb, 0);
});

test('a chunk a spreadsheet worker loads on demand has its own ceiling, and still counts in the total', () => {
	const m = measure([
		{ path: '_app/immutable/workers/export.worker-abc.js', gzipBytes: 4 * 1024 },
		{ path: '_app/immutable/workers/chunks/BGFC4YU.js', gzipBytes: 9 * 1024 },
	]);
	assert.deepEqual(m.largestSpreadsheetChunk, { path: '_app/immutable/workers/chunks/BGFC4YU.js', kb: 9 });
	assert.equal(m.largestWorker.kb, 0, 'not a calibration or preview worker');
	assert.equal(m.totalCodeKb, 13);
	assert.deepEqual(violations(m, budget), []);
	const big = violations(measure([{ path: '_app/immutable/workers/chunks/z.js', gzipBytes: 10 * 1024 }]), budget);
	assert.equal(big.length, 1);
	assert.match(big[0], /Spreadsheet worker chunk _app\/immutable\/workers\/chunks\/z\.js is 10 KB, over the 9 KB budget/);
});

test('the audit workbook must stay a chunk the export worker loads on demand', () => {
	const file = (name, text) => ({ path: `_app/immutable/workers/${name}`, text });
	// As Rolldown writes them: the dynamic import in backticks, the chunk importing what it shares from the worker's file.
	const lazy = file('export.worker-x.js', 'const l=()=>import(`./chunks/BGFC4YU.js`);self.onmessage=()=>{};export{l as a};');
	const chunk = file('chunks/BGFC4YU.js', 'import{a as e}from"../export.worker-x.js";export{e as auditDownload};');
	const reader = file('import.worker-y.js', 'self.onmessage=()=>{}');
	assert.deepEqual(spreadsheetChunkViolations([lazy, chunk, reader]), []);
	const inside = spreadsheetChunkViolations([file('export.worker-x.js', 'self.onmessage=()=>{}'), reader]);
	assert.equal(inside.length, 1);
	assert.match(inside[0], /export\.worker-x\.js loads no chunk on demand/);
	const eager = spreadsheetChunkViolations([lazy, chunk, file('import.worker-y.js', 'import{r}from"./chunks/Q1.js";self.onmessage=()=>{}')]);
	assert.equal(eager.length, 1);
	assert.match(eager[0], /import\.worker-y\.js imports a chunk of its own build statically/);
	assert.match(spreadsheetChunkViolations([reader])[0], /Expected one export worker .* found 0/);
});

test("the calibration and preview workers must share the page build's chunks, and the map worker be one of its entries (issue #9, WP-1.17, issue #288)", () => {
	const shared = { path: '_app/immutable/workers/autocal.worker-Ab1.js', text: 'import{c as f}from"../chunks/D39qfV0U.js";self.onmessage=()=>{}' };
	const preview = { path: '_app/immutable/workers/preview.worker-Cd2.js', text: 'import{r}from"../chunks/D39qfV0U.js";self.onmessage=()=>{}' };
	const mapWorker = { path: '_app/immutable/workers/maplibre.worker-Ef3.js', text: 'import{D as e}from"../chunks/Dcg1s4G.js";' };
	const spreadsheet = { path: '_app/immutable/workers/export.worker-x.js', text: 'self.onmessage=()=>{}' };
	assert.deepEqual(pageBuildWorkerViolations([shared, preview, mapWorker, spreadsheet]), []);
	// MapLibre's worker is self-contained (maplibre-gl 6.13+; 6.16 builds it as one file): importing nothing is fine.
	assert.deepEqual(pageBuildWorkerViolations([shared, preview, { path: mapWorker.path, text: 'var e=Object.create;self.onmessage=()=>{}' }]), []);
	// Vite's own worker build names it after the source (SvelteKit's workers/[name]-[hash].js): no map worker in the page build.
	const viteMap = pageBuildWorkerViolations([shared, preview, { path: '_app/immutable/workers/maplibre-gl-worker-Ef3.js', text: 'self.onmessage=()=>{}' }]);
	assert.equal(viteMap.length, 1);
	assert.match(viteMap[0], /Expected one map worker/);
	// Built on its own (new Worker(new URL(…))): no import from chunks/.
	const own = pageBuildWorkerViolations([{ path: shared.path, text: 'const e=1;self.onmessage=()=>{}' }, preview, mapWorker]);
	assert.equal(own.length, 1);
	assert.match(own[0], /calibration worker .* imports nothing from the page build's chunks/);
	const ownPreview = pageBuildWorkerViolations([shared, { path: preview.path, text: 'const e=1;self.onmessage=()=>{}' }, mapWorker]);
	assert.equal(ownPreview.length, 1);
	assert.match(ownPreview[0], /preview worker .*'virtual:preview-worker-url'/);
	// Vite's own worker build puts its chunks under workers/chunks/: that is not sharing.
	assert.equal(pageBuildWorkerViolations([{ path: shared.path, text: 'import{c}from"./chunks/x.js"' }, preview, mapWorker]).length, 1);
	const missing = pageBuildWorkerViolations([spreadsheet]);
	assert.equal(missing.length, 3);
	assert.match(missing[0], /Expected one calibration worker/);
	assert.match(missing[1], /Expected one preview worker/);
	assert.match(missing[2], /Expected one map worker/);
});

test('the tab modules are the LOAD map of the workspace page, nothing else', () => {
	const page = `<script module lang="ts">
	const LOAD = {
		network: () => import('#lib/components/network/NetworkTab.svelte'),
		runs: () => import("#lib/components/runs/RunsTab.svelte"),
		compare: () => import('#lib/components/compare/CompareView.svelte')
	};
	const loadAddData = () => import('#lib/components/series/AddDataDialog.svelte');
</script>`;
	assert.deepEqual(tabModules(page), [
		'src/lib/components/network/NetworkTab.svelte',
		'src/lib/components/runs/RunsTab.svelte',
		'src/lib/components/compare/CompareView.svelte',
	]);
	assert.deepEqual(tabModules('<script>const tabs = { runs: () => import("./RunsTab.svelte") };</script>'), [], 'no LOAD map, no tabs');
});

test('the real workspace page still has its LOAD map of lazy tabs', () => {
	const mods = tabModules(readFileSync(new URL(`../../frontend/${WORKSPACE_PAGE}`, import.meta.url), 'utf8'));
	assert.ok(mods.length >= 10, `found ${mods.length} tabs`);
	for (const tab of ['settings/SettingsTab.svelte', 'runs/RunsTab.svelte', 'network/NetworkTab.svelte']) {
		assert.ok(mods.includes(`src/lib/components/${tab}`), tab);
	}
	assert.ok(!mods.some((m) => m.includes('AddDataDialog')), 'a dialog the page loads lazily is not a tab');
});

test('a tab is found by the chunk that holds its module, whatever the chunk is named', () => {
	const chunks = {
		'_app/immutable/chunks/Aa1.js': { modules: ['src/lib/components/runs/RunsTab.svelte', 'src/lib/components/runs/PlausibilityPanel.svelte'], css: ['_app/immutable/assets/Bb2.css'] },
		// The Settings tab merged with code its lazy editor shares: no facade, still found.
		'_app/immutable/chunks/Cc3.js': { modules: ['src/lib/components/settings/sections.ts', 'src/lib/components/settings/SettingsTab.svelte'], css: [] },
		'_app/immutable/chunks/Dd4.js': { modules: [WORKSPACE_PAGE, 'src/lib/components/overview/OverviewTab.svelte'], css: ['_app/immutable/assets/Ee5.css'] },
	};
	const { files, errors } = tabChunks(['src/lib/components/runs/RunsTab.svelte', 'src/lib/components/settings/SettingsTab.svelte'], chunks);
	assert.deepEqual(errors, []);
	assert.deepEqual([...files].sort(), ['_app/immutable/assets/Bb2.css', '_app/immutable/chunks/Aa1.js', '_app/immutable/chunks/Cc3.js']);

	const none = tabChunks([], chunks);
	assert.equal(none.files.size, 0);
	assert.match(none.errors.join('\n'), /Found no lazy-loaded workspace tabs/);

	const missing = tabChunks(['src/lib/components/gone/GoneTab.svelte'], chunks);
	assert.match(missing.errors.join('\n'), /GoneTab\.svelte is in 0 chunks/);
	assert.match(tabChunks(['src/lib/components/runs/RunsTab.svelte'], {}).errors.join('\n'), /in 0 chunks/, 'an empty or missing chunk map fails');

	const inPage = tabChunks(['src/lib/components/overview/OverviewTab.svelte'], chunks);
	assert.equal(inPage.files.size, 0);
	assert.match(inPage.errors.join('\n'), /in the workspace page's own chunk/);
});

test('a tab chunk has its own ceiling, apart from the page chunks, and still counts in the total', () => {
	const tabs = new Set(['_app/immutable/chunks/tab.js', '_app/immutable/assets/tab.css']);
	const m = measure(
		[
			{ path: '_app/immutable/chunks/tab.js', gzipBytes: 6 * 1024 },
			{ path: '_app/immutable/assets/tab.css', gzipBytes: 1024 },
			{ path: '_app/immutable/chunks/page.js', gzipBytes: 4 * 1024 },
		],
		tabs,
	);
	assert.equal(m.tabCount, 2);
	assert.deepEqual(m.largestTabChunk, { path: '_app/immutable/chunks/tab.js', kb: 6 });
	assert.deepEqual(m.largestChunk, { path: '_app/immutable/chunks/page.js', kb: 4 });
	assert.equal(m.totalCodeKb, 11);
	assert.deepEqual(violations(m, budget), [], 'a 6 KB tab is over the 5 KB page-chunk ceiling but under its own 7 KB');

	const big = violations(measure([{ path: '_app/immutable/chunks/tab.js', gzipBytes: 8 * 1024 }], tabs), budget);
	assert.equal(big.length, 1);
	assert.match(big[0], /Workspace tab chunk _app\/immutable\/chunks\/tab\.js is 8 KB, over the 7 KB per-tab budget/);

	// The same file, not known to be a tab, is a page chunk and fails the page ceiling.
	const asPage = violations(measure([{ path: '_app/immutable/chunks/tab.js', gzipBytes: 6 * 1024 }]), budget);
	assert.equal(asPage.length, 1);
	assert.match(asPage[0], /Largest chunk _app\/immutable\/chunks\/tab\.js is 6 KB/);
});

test('an empty build is a failure, not a pass', () => {
	const v = violations(measure([{ path: 'index.html', gzipBytes: 10 }]), budget);
	assert.equal(v.length, 1);
	assert.match(v[0], /No JS or CSS files/);
});

test('the committed budget is internally sane', () => {
	const committed = readBudgetEntries();
	assert.deepEqual(committed.errors, [], 'every committed entry in scripts/guards/bundle-budget/ is well formed');
	for (const b of [BUDGET, effectiveBudget(committed.addKb)]) {
		assert.ok(b.largestChunkKb < b.totalCodeKb);
		assert.ok(b.largestChunkKb < b.largestTabChunkKb, 'a tab loads on top of the page, so its ceiling is the higher');
		assert.ok(b.largestTabChunkKb < b.totalCodeKb);
		assert.ok(b.largestWorkerKb < b.totalCodeKb);
		assert.ok(b.largestSpreadsheetWorkerKb < b.totalCodeKb);
		assert.ok(b.largestSpreadsheetChunkKb < b.totalCodeKb);
		assert.ok(Object.isFrozen(b));
	}
});

const entry = (name, data) => ({ name, text: typeof data === 'string' ? data : JSON.stringify(data) });

test('the total ceiling is the base plus every entry; the other ceilings stay the base', () => {
	const r = budgetEntries([
		entry('2026-10-01-pack-share.json', { addKb: 6, why: 'the pack share view' }),
		entry('2026-09-30-drought-rule.json', { addKb: 17, why: 'the drought restriction rule' }),
		entry('2026-10-02-drop-a-dependency.json', { addKb: -5, why: 'a dependency removed' }),
		{ name: 'README.md', text: '# not an entry' },
	]);
	assert.deepEqual(r.errors, []);
	assert.equal(r.addKb, 18);
	assert.deepEqual(r.entries.map((e) => e.name), ['2026-09-30-drought-rule.json', '2026-10-01-pack-share.json', '2026-10-02-drop-a-dependency.json'], 'in date order');
	const b = effectiveBudget(r.addKb, budget);
	assert.equal(b.totalCodeKb, 48);
	assert.equal(b.largestChunkKb, budget.largestChunkKb);
	assert.equal(budgetEntries([]).addKb, 0, 'no entries: the base');
	// 32 KB fails the 30 KB base and passes once an entry adds 2.
	const total = measure(Array.from({ length: 8 }, (_, i) => ({ path: `${i}.js`, gzipBytes: 4 * 1024 })));
	assert.equal(violations(total, effectiveBudget(1, budget)).length, 1);
	assert.deepEqual(violations(total, effectiveBudget(2, budget)), []);
});

test('a malformed entry fails loudly, naming the file', () => {
	const bad = (name, data) => budgetEntries([entry(name, data)]).errors.join('\n');
	const ok = { addKb: 3, why: 'grew' };
	assert.match(bad('2026-10-01-pack share.json', ok), /pack share\.json: an entry is named YYYY-MM-DD-<slug>\.json/);
	assert.match(bad('2026-10-01-Pack.json', ok), /an entry is named/);
	assert.match(bad('2026-10-01--pack.json', ok), /an entry is named/);
	assert.match(bad('pack.json', ok), /an entry is named/);
	assert.match(bad('2026-10-01-pack.jsn', ok), /an entry is named/);
	assert.match(bad('notes.md', ok), /the README is the only other file/);
	assert.match(bad('2026-02-30-pack.json', ok), /2026-02-30 is not a real date/);
	assert.match(bad('2026-10-01-pack.json', '{ addKb: 3 }'), /not valid JSON/);
	assert.match(bad('2026-10-01-pack.json', '[3]'), /must be a JSON object/);
	assert.match(bad('2026-10-01-pack.json', 'null'), /must be a JSON object/);
	assert.match(bad('2026-10-01-pack.json', { addKb: 0, why: 'x' }), /addKb must be a non-zero whole number/);
	assert.match(bad('2026-10-01-pack.json', { addKb: 2.5, why: 'x' }), /addKb must be a non-zero whole number/);
	assert.match(bad('2026-10-01-pack.json', { addKb: '3', why: 'x' }), /addKb must be a non-zero whole number of KB \(negative lowers the ceiling\), got "3"/);
	assert.match(bad('2026-10-01-pack.json', { why: 'x' }), /addKb must be/);
	assert.match(bad('2026-10-01-pack.json', { addKb: MAX_ENTRY_KB + 1, why: 'x' }), /more than 100 KB\. That is a design change/);
	assert.match(bad('2026-10-01-pack.json', { addKb: -(MAX_ENTRY_KB + 1), why: 'x' }), /more than 100 KB/);
	assert.match(bad('2026-10-01-pack.json', { addKb: 3, why: '  ' }), /why must be a non-empty string/);
	assert.match(bad('2026-10-01-pack.json', { addKb: 3 }), /why must be a non-empty string/);
	assert.match(bad('2026-10-01-pack.json', { addKB: 3, addKb: 3, why: 'x' }), /unknown key\(s\) addKB/);
	// A bad entry is left out of the sum and reported; the good ones still count.
	const mixed = budgetEntries([entry('2026-10-01-a.json', ok), entry('2026-10-01-b.json', { addKb: 0, why: 'x' })]);
	assert.equal(mixed.addKb, 3);
	assert.equal(mixed.errors.length, 1);
	assert.equal(parseEntry('2026-10-01-a.json', JSON.stringify(ok)).entry.addKb, 3);
});

test('the entry directory is read from disk: files only, the README skipped', () => {
	const dir = mkdtempSync(join(tmpdir(), 'bundle-budget-'));
	try {
		writeFileSync(join(dir, 'README.md'), '# rules\n');
		writeFileSync(join(dir, '2026-10-01-a.json'), JSON.stringify({ addKb: 4, why: 'a' }));
		assert.deepEqual(readBudgetEntries(dir), { entries: [{ name: '2026-10-01-a.json', addKb: 4, why: 'a' }], addKb: 4, errors: [] });
		mkdirSync(join(dir, 'old'));
		assert.match(readBudgetEntries(dir).errors.join('\n'), /old: not a file/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	assert.match(readBudgetEntries(join(tmpdir(), 'no-such-bundle-budget-dir')).errors.join('\n'), /No budget entry directory/);
});

test('gen:bundle-budget writes an entry the guard accepts, and refuses a bad one', () => {
	const e = newEntry('issue-71-pack-share', '6', '  The pack share view. Measured 1332 against 1326.  ', '2026-10-01');
	assert.deepEqual(e.errors, []);
	assert.equal(e.name, '2026-10-01-issue-71-pack-share.json');
	assert.deepEqual(JSON.parse(e.text), { addKb: 6, why: 'The pack share view. Measured 1332 against 1326.' });
	assert.ok(e.text.endsWith('}\n'));
	assert.equal(newEntry('trim', '-20', 'removed a dependency', '2026-10-01').errors.length, 0, 'a negative entry lowers the ceiling');
	assert.match(newEntry('Pack Share', '6', 'x').errors.join(), /The slug "Pack Share" must be lowercase/);
	assert.match(newEntry(undefined, undefined, undefined).errors.join(), /Usage: pnpm gen:bundle-budget <slug> <kb>/);
	assert.match(newEntry('pack', '6kb', 'x').errors.join(), /must be a whole number of KB/);
	assert.match(newEntry('pack', '6', '').errors.join(), /why must be a non-empty string/);
	assert.match(newEntry('pack', '0', 'x').errors.join(), /non-zero/);
	assert.match(newEntry('pack', '500', 'x').errors.join(), /more than 100 KB/);
	assert.match(newEntry('pack', '6', 'x').name, /^\d{4}-\d{2}-\d{2}-pack\.json$/, 'dated today by default');
});

test('the landing page is found by its modules, summed with its CSS, and has its own ceiling (issue #57)', () => {
	const chunks = {
		'_app/immutable/chunks/L1.js': { modules: ['src/lib/components/landing/Landing.svelte', 'src/lib/components/landing/Hero.svelte'], css: ['_app/immutable/assets/L1.css'] },
		'_app/immutable/chunks/L2.js': { modules: ['src/lib/components/landing/data.generated.ts'], css: [] },
		'_app/immutable/nodes/0.js': { modules: ['src/routes/+layout.svelte'], css: [] },
	};
	const { files, errors } = landingChunks(chunks);
	assert.deepEqual(errors, []);
	assert.deepEqual([...files].sort(), ['_app/immutable/assets/L1.css', '_app/immutable/chunks/L1.js', '_app/immutable/chunks/L2.js']);
	const m = measure(
		[
			{ path: '_app/immutable/chunks/L1.js', gzipBytes: 4 * 1024 },
			{ path: '_app/immutable/assets/L1.css', gzipBytes: 1024 },
			{ path: '_app/immutable/chunks/L2.js', gzipBytes: 2 * 1024 },
			{ path: '_app/immutable/nodes/0.js', gzipBytes: 1024 },
		],
		new Set(),
		files,
	);
	assert.equal(m.landingKb, 7);
	assert.equal(m.totalCodeKb, 8, 'the landing still counts in the total');
	assert.match(violations(m, budget).join('\n'), /landing page's code is 7 KB, over the 6 KB landing budget/);

	assert.match(landingChunks({}).errors.join('\n'), /Found no chunk holding/);
	const inLayout = landingChunks({ '_app/immutable/nodes/0.js': { modules: ['src/routes/+layout.svelte', 'src/lib/components/landing/Landing.svelte'], css: [] } });
	assert.match(inLayout.errors.join('\n'), /in the chunk of src\/routes\/\+layout\.svelte/);
});

test("the landing's first load: its HTML and every module it preloads, no blocking stylesheet, its own ceiling (issue #92)", () => {
	const html = [
		'<html><head>',
		'<link rel="icon" href="./favicon.svg" />',
		'<link href="./_app/immutable/entry/start.js" rel="modulepreload">',
		'<link href="/_app/immutable/chunks/A.js" rel="modulepreload">',
		'<link href="./_app/immutable/assets/inlined.css" rel="stylesheet" disabled media="(max-width: 0)">',
		'<style>body{margin:0}</style>',
		'</head></html>',
	].join('\n');
	assert.deepEqual(landingFirstLoad(html), { modules: ['_app/immutable/entry/start.js', '_app/immutable/chunks/A.js'], blockingCss: [] });
	const files = [
		{ path: '_app/immutable/entry/start.js', gzipBytes: 3 * 1024 },
		{ path: '_app/immutable/chunks/A.js', gzipBytes: 8 * 1024 },
		{ path: '_app/immutable/chunks/lazy.js', gzipBytes: 50 * 1024 },
	];
	const r = measureLandingFirstLoad(html, files);
	assert.deepEqual(r.errors, []);
	assert.equal(r.modules, 2);
	assert.equal(r.kb, 12, 'the HTML (gzipped, under 1 KB) and the two preloaded modules; not the lazy chunk');
	const m = { ...measure([{ path: 'a.js', gzipBytes: 1024 }]), landingFirstLoadKb: r.kb };
	assert.match(violations(m, budget).join('\n'), /first visit to \/welcome downloads 12 KB before its scripts run .* over the 10 KB budget/);
	assert.deepEqual(violations({ ...m, landingFirstLoadKb: 10 }, budget), []);

	const linked = html.replace('<style>', '<link href="./_app/immutable/assets/app.css" rel="stylesheet">\n<style>');
	assert.deepEqual(landingFirstLoad(linked).blockingCss, ['_app/immutable/assets/app.css']);
	assert.match(measureLandingFirstLoad(linked, files).errors.join('\n'), /links the stylesheet _app\/immutable\/assets\/app\.css, which blocks its first paint/);
	assert.match(measureLandingFirstLoad(html, []).errors.join('\n'), /preloads _app\/immutable\/entry\/start\.js, which is not in the build/);
	assert.match(measureLandingFirstLoad(null, files).errors.join('\n'), /No welcome\.html in the build/);
});

test('the map library has a ceiling of its own, outside the total and the per-chunk ceiling, and must stay lazy (issue #288)', () => {
	const chunks = {
		'_app/immutable/chunks/Map1.js': { modules: [], css: [], packages: ['maplibre-gl'] },
		'_app/immutable/chunks/Map2.js': { modules: ['src/lib/components/map/maplibre.ts'], css: ['_app/immutable/assets/ml.css'], packages: ['maplibre-gl'] },
		'_app/immutable/chunks/Pm.js': { modules: [], css: [], packages: ['fflate', 'pmtiles'] },
		'_app/immutable/workers/maplibre.worker-a.js': { modules: [], css: [], packages: ['maplibre-gl'] },
		'_app/immutable/chunks/App.js': { modules: ['src/lib/components/map/MapTab.svelte'], css: [], packages: [] },
	};
	const { files, errors } = mapChunks(chunks, ['src/lib/components/map/MapTab.svelte']);
	assert.deepEqual(errors, []);
	assert.deepEqual([...files].sort(), [
		'_app/immutable/assets/ml.css',
		'_app/immutable/chunks/Map1.js',
		'_app/immutable/chunks/Map2.js',
		'_app/immutable/chunks/Pm.js',
		'_app/immutable/workers/maplibre.worker-a.js',
	]);
	const m = measure(
		[
			{ path: '_app/immutable/chunks/Map1.js', gzipBytes: 9 * 1024 },
			{ path: '_app/immutable/chunks/Map2.js', gzipBytes: 8 * 1024 },
			{ path: '_app/immutable/assets/ml.css', gzipBytes: 1024 },
			{ path: '_app/immutable/chunks/Pm.js', gzipBytes: 1024 },
			{ path: '_app/immutable/workers/maplibre.worker-a.js', gzipBytes: 1024 },
			{ path: '_app/immutable/workers/autocal.worker-b.js', gzipBytes: 3 * 1024 },
			{ path: '_app/immutable/chunks/App.js', gzipBytes: 2 * 1024 },
		],
		new Set(),
		new Set(),
		files,
	);
	// MapLibre's worker is self-contained since maplibre-gl 6.13: map code, loaded with the map.
	assert.equal(m.mapKb, 20);
	assert.equal(m.totalCodeKb, 5, 'the map library and its worker are not in the total');
	assert.equal(m.largestChunk.kb, 2, 'nor against the per-chunk ceiling');
	assert.equal(m.largestWorker.kb, 3, "nor is MapLibre's worker against the per-worker ceiling (positive control: the app's own worker is)");
	assert.deepEqual(violations(m, budget), []);
	const over = violations(measure([{ path: 'm.js', gzipBytes: 21 * 1024 }, { path: 'app.js', gzipBytes: 1024 }], new Set(), new Set(), new Set(['m.js'])), budget);
	assert.equal(over.length, 1);
	assert.match(over[0], /map library is 21 KB, over the 20 KB map budget/);
	// MapLibre pulled into a tab's or the workspace page's chunk is an error; finding no map chunk is one too.
	const eager = mapChunks({ 'x.js': { modules: ['src/lib/components/map/MapTab.svelte'], css: [], packages: ['maplibre-gl'] } }, ['src/lib/components/map/MapTab.svelte']);
	assert.match(eager.errors.join('\n'), /MapLibre is in the chunk of src\/lib\/components\/map\/MapTab\.svelte/);
	const inPage = mapChunks({ 'y.js': { modules: [WORKSPACE_PAGE], css: [], packages: ['pmtiles'] } });
	assert.match(inPage.errors.join('\n'), /routes\/projects\/\[id\]\/\+page\.svelte/);
	assert.match(mapChunks({}).errors.join('\n'), /Found no chunk holding maplibre-gl or pmtiles/);
});
