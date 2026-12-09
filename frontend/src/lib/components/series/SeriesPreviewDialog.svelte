<script lang="ts">
	// "Preview all data" (Input time series card header) / a row's own "Preview":
	// every input series' daily value, side by side, plus columns for how the
	// model actually used that day's data (rain gap-fill + source, CHIRPS bias
	// correction, flow in m³/day, calibration exclusions — all computed with the
	// engine's own prepareRun/rain.ts/quality.ts, see ./preview.ts).
	//
	// Same modal <dialog> as "New team"/"Add data" (Dialog.svelte — native focus
	// trap, Esc-to-close and focus-return-to-opener; verified against this
	// project's Playwright/Chromium build, so no extra JS is needed here for
	// either). Data is whatever SeriesTab has already loaded (same `values`
	// store the chart uses) — this dialog fetches nothing itself.
	//
	// Every column header carries an ⓘ HelpTip (series.<kind> for a raw series,
	// preview.<column> for a derived one, keys set in ./preview.ts): where the
	// number comes from, how it's derived and what it tells you. The bubble is a
	// top-layer popover, so neither the sideways scroll nor the sticky header
	// clips it; the headers have no sort or other click behaviour to trigger.
	//
	// With `loadAreas`, the dialog also shows each area's rain under its station
	// (issue #553: the average catchment rainfall and each land unit, the Full
	// CSV's derived columns, derivedRain.ts): asked for when the dialog opens,
	// computed by SeriesTab in its own lazily loaded chunk, never stored.
	//
	// With `loadGapRain` (issue #604 R4-E: settings.gapRain chooses ERA5-Land
	// or IMERG Late), the dialog asks for the products a run would read over
	// the CHIRPS feed's cells when it opens, so Rain used fills a gap day as a
	// run does and names the product (IMERG with its version), with the
	// products' credits under the table.
	// The View select (issue #613) picks the column set: All (every column, as
	// before), one land unit (its station raw and adjusted, its CHIRPS raw and
	// bias-corrected with the factors, its rain used and source, then the series
	// stored at it; a unit without a station under per-unit rain, its §2.4h
	// chain instead: own gauge, catchment gauge × MAP ratio, CHIRPS raw and
	// levelled, rain used and the link each day came from), or a group (stations, the average catchment rainfall, flow).
	// The column checkboxes hide columns within the view, and only that view: switching views shows the new
	// one's columns whole (issue #933; a column hidden in All stayed hidden in a unit's view). SeriesTab keeps the
	// view in the URL (`preview=`) while the dialog is open.
	import { rainCredits, type DailySeries, type NetworkNode, type ProjectSettings, type SeriesMeta } from '@water-management/engine';
	import { untrack } from 'svelte';
	import Dialog from '#lib/components/common/Dialog.svelte';
	import { followRetry } from '#lib/components/common/loadState.js';
	import HelpTip from '#lib/components/help/HelpTip.svelte';
	import { kindLabel } from '#lib/series/kinds.js';
	import { fmtDay, fmtNum, fmtReading } from '#lib/format/number.js';
	import type { Daily } from './coverage';
	import {
		areaColumnCell,
		areaData,
		areaTitle,
		chainOf,
		CHAIN_RULE_TEXT,
		chirpsLevelText,
		stationLinesOf,
		buildAreaColumns,
		buildPreviewColumns,
		previewRowsBuilder,
		columnsForView,
		FLAG_LABEL,
		filterPreviewRows,
		headerUnit,
		previewViews,
		PREVIEW_ALL,
		resolveView,
		seriesColumnId,
		shownSeriesIds,
		type PreviewArea,
		type PreviewFlag,
		type RainSource
	} from './preview';
	import { satelliteSentence } from './rainSources';

	let {
		open = $bindable(false),
		list,
		values,
		settings,
		/** Set when opened from a row's own "Preview" button: that series' column is un-hidden, scrolled into view and highlighted. Null (the card header's "Preview all data" button) shows every column. */
		focusSeriesId = null,
		failed = {},
		onRetry,
		loadAreas,
		loadGapRain,
		nodes = [],
		view = $bindable(PREVIEW_ALL)
	}: {
		open?: boolean;
		list: SeriesMeta[];
		values: Record<string, Daily>;
		/** Always there: SeriesTab is drawn only once the project (and so its settings) is loaded. */
		settings: ProjectSettings;
		focusSeriesId?: string | null;
		/** Series whose values failed to load, with the error (SeriesTab's loadValues). */
		failed?: Record<string, string>;
		onRetry?: () => void;
		/** Each area's rain under its station (SeriesTab, derivedRain.ts); asked for on every open, so it is never older than its inputs. */
		loadAreas?: () => Promise<PreviewArea[]>;
		/** The gap-filling products' input series (SeriesTab, series/gapRain.ts gapRainInputSeries); asked for on every open. */
		loadGapRain?: () => Promise<Record<string, DailySeries>>;
		/** The model's nodes: the land units the View select offers, in the model's order. */
		nodes?: readonly NetworkNode[];
		/** The view's id (preview.ts previewViews): `all`, `unit:<id>`, `stations`, `catchment` or `flow`; one not offered reads as All. */
		view?: string;
	} = $props();

	// The gap-filling products (issue #604 R4-E): none until asked for; a failure says so and the days run on CHIRPS alone.
	let gapSeries = $state.raw<Record<string, DailySeries>>({});
	let gapError = $state<string | null>(null);
	let gapAsk = 0;
	async function fetchGapRain() {
		if (!loadGapRain) return;
		const ask = ++gapAsk;
		gapError = null;
		try {
			const got = await loadGapRain();
			if (ask === gapAsk) gapSeries = got;
		} catch (e) {
			if (ask === gapAsk) gapError = e instanceof Error ? e.message : String(e);
		}
	}

	const uid = $props.id();

	let query = $state('');
	let missingOnly = $state(false);
	let flaggedOnly = $state(false);
	let scrollTop = $state(0);
	let scrollEl: HTMLDivElement | undefined = $state();
	let hidden = $state(new Set<string>());

	// Each area's derived lines: null until asked for, then the areas (each with its lines or why not) or the error.
	let areas = $state.raw<PreviewArea[] | null>(null);
	let areasLoading = $state(false);
	let areasError = $state<string | null>(null);
	let areasAsk = 0;
	async function fetchAreas() {
		if (!loadAreas) return;
		const ask = ++areasAsk;
		areasLoading = true;
		areasError = null;
		try {
			const got = await loadAreas();
			if (ask === areasAsk) areas = got;
		} catch (e) {
			if (ask === areasAsk) areasError = e instanceof Error ? e.message : String(e);
		} finally {
			if (ask === areasAsk) areasLoading = false;
		}
	}
	const areaLines = $derived(new Map((areas ?? []).map((a) => [a.nodeId, areaData(a)])));
	const areasFailed = $derived((areas ?? []).filter((a) => a.error));

	const columns = $derived([...buildPreviewColumns(list), ...buildAreaColumns(areas ?? [])]);
	const views = $derived(previewViews(nodes, settings, list));
	const activeView = $derived(resolveView(views, view));
	const unitViews = $derived(views.filter((v) => v.kind === 'unit'));
	const groupViews = $derived(views.filter((v) => v.kind === 'group'));
	// A view this project doesn't offer (a stale link to a deleted unit) reads as All, and says so in the URL too.
	$effect(() => {
		if (open && list.length && view !== activeView) view = activeView;
	});
	// Columns hidden belong to the view they were hidden in: a new view starts with every column shown.
	let hiddenIn = untrack(() => activeView);
	$effect(() => {
		const v = activeView;
		untrack(() => {
			if (v === hiddenIn) return;
			hiddenIn = v;
			if (hidden.size) hidden = new Set();
		});
	});
	const viewColumns = $derived(columnsForView(activeView, columns, { list, areas: areas ?? [] }));
	const visibleColumns = $derived(viewColumns.filter((c) => !hidden.has(c.id)));
	// The area a unit's or the catchment's view is about (its lines, or why not), for the factors panel.
	const viewArea = $derived.by(() => {
		if (activeView === 'catchment') return { nodeId: null, name: 'the catchment', found: (areas ?? []).find((a) => a.nodeId === null) ?? null };
		if (!activeView.startsWith('unit:')) return null;
		const nodeId = activeView.slice('unit:'.length);
		return { nodeId, name: views.find((v) => v.id === activeView)?.label ?? '', found: (areas ?? []).find((a) => a.nodeId === nodeId) ?? null };
	});
	const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
	const stationNameOf = (id: string) => list.find((s) => s.id === id)?.name || 'a station no longer in the project';
	// A unit's view shows its station and CHIRPS as raw lines: the search and the toggles read those series there too.
	const visibleSeriesIds = $derived(shownSeriesIds(visibleColumns));
	const missingIds = $derived(list.filter((s) => !values[s.id]).map((s) => s.id));
	const failedIds = $derived(missingIds.filter((id) => id in failed));
	const pendingIds = $derived(missingIds.filter((id) => !(id in failed)));
	const namesOf = (ids: string[]) =>
		list
			.filter((s) => ids.includes(s.id))
			.map((s) => s.name || kindLabel(s.kind))
			.join(', ');
	const failedNames = $derived(namesOf(failedIds));
	const pendingNames = $derived(namesOf(pendingIds));
	// The first error, as the server or the network gave it (one is enough: they are usually the same).
	const failedReason = $derived(failedIds.length ? failed[failedIds[0]!] : '');

	// One builder for the dialog's life: it keeps the run's derived rain columns and each series' cells between
	// rebuilds, so a series arriving while the dialog is open costs its own cells, not every row's (preview.ts).
	const buildRows = previewRowsBuilder();
	const rows = $derived(buildRows(list, values, settings, gapSeries));
	// The credits a product's days carry, once any row's rain came from it (docs/data-sources.md).
	const credits = $derived.by(() => {
		const era5l = rows.some((r) => r.derived.rainSource === 'era5l');
		const versions = rows.filter((r) => r.derived.rainSource === 'imergLate' && r.derived.rainSourceVersion).map((r) => r.derived.rainSourceVersion!);
		// A unit's IMERG as read (issue #1007): IMERG Final, else Late, so both are credited once an area shows it.
		const unitImerg = (areas ?? []).some((a) => !!areaData(a)?.imerg);
		if (unitImerg) versions.push('V07');
		return era5l || versions.length ? rainCredits({ era5l, ...(unitImerg ? { imergFinalVersions: ['V07'] } : {}), imergVersions: versions.sort() }, new Date().toISOString().slice(0, 10)) : [];
	});
	const noValues = $derived(rows.length === 0 && list.length > 0 && missingIds.length === list.length);
	// Still waiting on at least one series and none has failed; once one fails, the error shows instead.
	const loading = $derived(noValues && failedIds.length === 0);
	const filtered = $derived(filterPreviewRows(rows, { query, missingOnly, flaggedOnly, visibleSeriesIds }));

	// Un-hide (never re-hide other columns) the focused series on open; the
	// header "Preview all data" button (focusSeriesId null) resets to every column.
	let wasOpen = false;
	$effect(() => {
		if (open && !wasOpen) {
			if (focusSeriesId !== null && !columnsForView(activeView, columns, { list, areas: areas ?? [] }).some((c) => c.id === seriesColumnId(focusSeriesId))) view = PREVIEW_ALL;
			if (focusSeriesId === null) hidden = new Set();
			else if (hidden.has(seriesColumnId(focusSeriesId))) {
				const next = new Set(hidden);
				next.delete(seriesColumnId(focusSeriesId));
				hidden = next;
			}
			query = '';
			void fetchAreas();
			void fetchGapRain();
			missingOnly = false;
			flaggedOnly = false;
			scrollTop = 0;
			if (scrollEl) {
				scrollEl.scrollTop = 0;
				if (focusSeriesId) {
					const target = scrollEl.querySelector(`[data-series-col="${CSS.escape(seriesColumnId(focusSeriesId))}"]`);
					target?.scrollIntoView({ inline: 'center', block: 'nearest' });
				}
			}
		}
		wasOpen = open;
	});

	function toggleColumn(id: string) {
		const next = new Set(hidden);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		hidden = next;
	}

	// Fixed-height row virtualisation: a long record is too many real <tr>s, so
	// only the rows in (and just around) the scrollport are rendered; two
	// spacer rows hold the scrollbar's height for the rest.
	const ROW_H = 28;
	// The scroll box fills the dialog, so its height follows the window; 380 until measured.
	let viewportH = $state(380);
	const BUFFER = 8;
	const startIdx = $derived(Math.max(0, Math.floor(scrollTop / ROW_H) - BUFFER));
	const visibleCount = $derived(Math.ceil(viewportH / ROW_H) + BUFFER * 2);
	const endIdx = $derived(Math.min(filtered.length, startIdx + visibleCount));
	const visibleRows = $derived(filtered.slice(startIdx, endIdx));
	const topH = $derived(startIdx * ROW_H);
	const bottomH = $derived((filtered.length - endIdx) * ROW_H);
	const colCount = $derived(visibleColumns.length + 1);

	const numText = fmtReading;
	const flagList = (flags: PreviewFlag[]) => flags.map((f) => FLAG_LABEL[f]).join(', ');
	// Where Rain used came from, in words beside the value (the colour is never the only cue).
	const RAIN_SOURCE_LABEL: Record<Exclude<RainSource, 'none'>, string> = { catchment: 'catchment', chirps: 'CHIRPS', era5l: 'ERA5-Land', imergLate: 'IMERG Late', forecast: 'forecast' };
	const sourceText = (s: RainSource, version: string | null | undefined) => (s === 'imergLate' && version ? `${RAIN_SOURCE_LABEL[s]} ${version}` : RAIN_SOURCE_LABEL[s as Exclude<RainSource, 'none'>]);

	// Focus the search when it appears. `autofocus` alone only works if the
	// search is there when the dialog opens: Svelte applies it only while focus
	// is on <body>. Opened while the values still load, the dialog puts focus
	// on its Close button, and the search, mounting later, never got it. Leave
	// focus alone if the user has already moved into a field.
	function focusSearch(input: HTMLInputElement) {
		const active = document.activeElement;
		const dialog = input.closest('dialog');
		if (!active || active === document.body || active === dialog || (dialog?.contains(active) && active.tagName === 'BUTTON')) input.focus();
	}

	// Each Try again takes itself out of the dialog (the loading line, or the list once loaded): the focus
	// follows within its own block (followRetry), so the values' and the areas' retries don't find each other's.
	function retryValues(e: MouseEvent) {
		const button = e.currentTarget as HTMLElement;
		followRetry(button, { scope: button.closest('[data-retry-scope]') });
		onRetry?.();
	}
	function retryGapRain(e: MouseEvent) {
		const button = e.currentTarget as HTMLElement;
		followRetry(button, { scope: button.closest('[data-retry-scope]') });
		void fetchGapRain();
	}
	function retryAreas(e: MouseEvent) {
		const button = e.currentTarget as HTMLElement;
		followRetry(button, { scope: button.closest('[data-retry-scope]') });
		void fetchAreas();
	}

	function onScroll(e: Event) {
		scrollTop = (e.currentTarget as HTMLDivElement).scrollTop;
	}
</script>

<Dialog bind:open title="Input time series — daily preview" full>
	<p class="muted period" role="status" aria-live="polite">
		{#if rows.length}{fmtDay(rows[0]!.date)} → {fmtDay(rows[rows.length - 1]!.date)} · {fmtNum(filtered.length)} of {fmtNum(rows.length)} days shown{/if}
	</p>

	{#if loading}
		<div class="state" role="status" aria-live="polite" data-loading><span class="spinner" aria-hidden="true"></span> Loading…</div>
	{:else if noValues}
		<div class="alert alert-error" role="alert">
			Couldn't load the values of {failedNames} ({failedReason}).{pendingIds.length ? ` Still loading: ${pendingNames}.` : ''}
			{#if onRetry}<button type="button" class="btn btn-sm" data-retry onclick={retryValues}>Try again</button>{/if}
		</div>
	{:else if rows.length === 0}
		<p class="muted">No series data loaded yet.</p>
	{:else}
		<div data-retry-scope>
			{#if missingIds.length > 0}
				<div class="alert alert-warning" role="status">
					{#if failedIds.length}{failedIds.length} series couldn't be loaded and show{failedIds.length === 1 ? 's' : ''} blank: {failedNames} ({failedReason}).{/if}
					{#if pendingIds.length}{pendingIds.length} series {pendingIds.length === 1 ? "isn't" : "aren't"} loaded yet and show{pendingIds.length === 1 ? 's' : ''} blank: {pendingNames}.{/if}
					{#if onRetry}<button type="button" class="btn btn-sm" data-retry onclick={retryValues}>Try again</button>{/if}
				</div>
			{/if}
		</div>

		<div data-retry-scope>
			{#if gapError}
				<div class="alert alert-warning" role="status" data-testid="preview-gap-rain">
					Couldn’t load ERA5-Land and IMERG Late ({gapError}): Rain used shows the days CHIRPS alone would fill.
					<button type="button" class="btn btn-sm" data-retry onclick={retryGapRain}>Try again</button>
				</div>
			{/if}
		</div>

		<div data-retry-scope>
			{#if areasLoading}
				<p class="muted areas-note" role="status" data-testid="preview-areas" data-loading><span class="spinner" aria-hidden="true"></span> Computing each area’s rain under its station…</p>
			{:else if areasError || areasFailed.length}
				<div class="alert alert-warning" role="status" data-testid="preview-areas">
					{#if areasError}Couldn’t compute each area’s rain ({areasError}).{:else}Couldn’t compute the rain of {areasFailed.map((a) => `${areaTitle(a)} (${a.error})`).join(', ')}.{/if}
					<button type="button" class="btn btn-sm" data-retry onclick={retryAreas}>Try again</button>
				</div>
			{/if}
		</div>

		<div class="controls">
			<div class="view-pick">
				<label for="{uid}-view">View</label>
				<select id="{uid}-view" bind:value={() => activeView, (v) => (view = v)} data-testid="preview-view">
					<option value={PREVIEW_ALL}>All</option>
					{#if unitViews.length}
						<optgroup label="Units with land">
							{#each unitViews as v (v.id)}<option value={v.id}>{v.label}</option>{/each}
						</optgroup>
					{/if}
					{#if groupViews.length}
						<optgroup label="Groups">
							{#each groupViews as v (v.id)}<option value={v.id}>{v.label}</option>{/each}
						</optgroup>
					{/if}
				</select>
				<HelpTip key="preview.view" label="About the View select" />
			</div>
			<div class="search-row">
				<label for="{uid}-q" class="visually-hidden">Search by date or value</label>
				<!-- svelte-ignore a11y_autofocus -->
				<input
					id="{uid}-q"
					type="search"
					autofocus
					{@attach focusSearch}
					autocomplete="off"
					placeholder="Date (2015, Mar 2015 or 14 Mar 2015) or value (&gt; 20, = 0)"
					bind:value={query}
				/>
			</div>
			<div class="toggles" role="group" aria-label="Filter rows">
				<label><input type="checkbox" bind:checked={missingOnly} /> Missing only</label>
				<label><input type="checkbox" bind:checked={flaggedOnly} /> Flagged only</label>
			</div>
			<details class="picker">
				<summary class="btn btn-sm">Columns</summary>
				<div class="picker-panel">
					{#if viewColumns.some((c) => c.group === 'series')}<fieldset>
						<legend>Series</legend>
						{#each viewColumns.filter((c) => c.group === 'series') as col (col.id)}
							<label><input type="checkbox" checked={!hidden.has(col.id)} onchange={() => toggleColumn(col.id)} /> {col.label}</label>
						{/each}
					</fieldset>{/if}
					{#if viewColumns.some((c) => c.group === 'derived')}<fieldset>
						<legend>How the model used it</legend>
						{#each viewColumns.filter((c) => c.group === 'derived') as col (col.id)}
							<label><input type="checkbox" checked={!hidden.has(col.id)} onchange={() => toggleColumn(col.id)} /> {col.label}</label>
						{/each}
					</fieldset>{/if}
					{#if viewColumns.some((c) => c.group === 'area')}
						<fieldset>
							<legend>Each area’s rain (derived, not stored)</legend>
							{#each viewColumns.filter((c) => c.group === 'area') as col (col.id)}
								<label><input type="checkbox" checked={!hidden.has(col.id)} onchange={() => toggleColumn(col.id)} /> {col.label}</label>
							{/each}
						</fieldset>
					{/if}
				</div>
			</details>
		</div>

		{#if viewArea && !areasLoading && !areasError}
			{@const lines = stationLinesOf(viewArea.found?.lines)}
			{@const chain = chainOf(viewArea.found?.chain)}
			<!-- A unit's satellite rain (issue #1007): what stands where its CHIRPS is read, or that it has none to read. -->
			{@const satText = viewArea.found?.error ? null : satelliteSentence(viewArea.name, (lines ?? chain)?.satellite)}
			<div class="factors" data-testid="preview-factors">
				{#if satText}<p data-testid="preview-satellite">{satText}</p>{/if}
				{#if viewArea.found?.error}
					<p data-testid="preview-area-error">Couldn’t compute {viewArea.name}’s rain: {viewArea.found.error}. Its derived columns are left out; the series stored for it are shown.</p>
				{:else if chain}
					{@const r = chain.recipe}
					<p data-testid="preview-chain-rule">{viewArea.name} has no rainfall station: under per-unit rain a run reads {CHAIN_RULE_TEXT[chain.rule]} (§2.4h).</p>
					{#if r.gaugeMapFactor !== null}
						<p>
							MAP ratio × {fmtNum(r.gaugeMapFactor, 3)}{#if chain.mapMm !== null && chain.gaugeMapMm !== null}: its MAP {fmtNum(chain.mapMm, 1)} mm ÷ the catchment gauge’s MAP {fmtNum(chain.gaugeMapMm, 1)} mm{/if}{r.gaugeMapClamped
								? ` (clamped from ${fmtNum(r.gaugeMapOwnFactor ?? 0, 3)})`
								: ''}.
						</p>
					{/if}
					{#if r.chirps?.source === 'unusable'}
						<p>Its CHIRPS totals 0 mm in every complete year, so a run doesn’t read it.</p>
					{:else if r.chirps}
						<p>Its CHIRPS is levelled {chirpsLevelText(chain)}{r.chirps.source === 'reference' ? ', the reference gauge’s factors January to December:' : '.'}</p>
						{#if r.chirps.source === 'reference'}
							<ul aria-label="Reference gauge factors by month">
								{#each r.chirps.factors as k, m (m)}<li><span class="muted">{MONTHS[m]}</span> {fmtNum(k, 2)}</li>{/each}
							</ul>
						{/if}
					{/if}
				{:else if lines}
					{#if lines.refused}
						<p>
							The pairing that corrects {viewArea.name}’s CHIRPS against {stationNameOf(lines.correctAgainst)} is refused: {lines.refused}.{lines.notLevelled
								? ` Its CHIRPS can’t be levelled to the MAP instead: ${lines.notLevelled}.`
								: ''} Its CHIRPS isn’t corrected, so its gaps fall to the next fallback.
						</p>
					{:else if lines.levelled}
						<!-- A pairing too short to fit (engine 1.124.0, model.md §2.4i): one factor, the station days' level ÷ the CHIRPS mean annual rain. -->
						<p data-testid="preview-levelled">
							{#if lines.levelled.chosen}{viewArea.name}’s CHIRPS is levelled to the MAP, as its rain settings choose (Level CHIRPS to the MAP only), not bias-corrected against {stationNameOf(lines.correctAgainst)}: × {fmtNum(lines.levelled.factor, 3)} in every{:else}{viewArea.name}’s CHIRPS can’t be bias-corrected against {stationNameOf(lines.correctAgainst)}: {lines.levelled.why}. Its CHIRPS is levelled to the MAP instead: × {fmtNum(lines.levelled.factor, 3)} in every{/if}
							month ({fmtNum(lines.levelled.levelMm, 0)} mm ÷ {fmtNum(lines.levelled.chirpsMeanMm, 0)} mm, the station days’ level ÷ the CHIRPS mean annual rain over {lines.levelled.years.length}
							complete {lines.levelled.years.length === 1 ? 'year' : 'years'}{lines.levelled.inPeriod ? ' of the MAP period' : ''}{lines.levelled.clamped ? `, held at the bound from ${fmtNum(lines.levelled.ownFactor, 3)}` : ''}), so its gaps keep CHIRPS’s own season.
						</p>
					{:else if lines.factors}
						<!-- One pairing per area since engine 1.105.0 (issue #612): fitted against the station's rain taken to this area's MAP over this area's own CHIRPS. -->
						<p>
							CHIRPS bias factors f(m) for {viewArea.name}, fitted against {stationNameOf(lines.correctAgainst)}’s rain adjusted to {viewArea.name}’s MAP over {viewArea.nodeId === null
								? 'the catchment CHIRPS'
								: 'its own CHIRPS'}, January to December{lines.chirpsRaw ? '' : ` (${viewArea.name} has no CHIRPS of its own to correct)`}:
						</p>
						<ul aria-label="CHIRPS bias factors by month">
							{#each lines.factors as k, m (m)}<li><span class="muted">{MONTHS[m]}</span> {fmtNum(k, 2)}</li>{/each}
						</ul>
					{:else}
						<p>No CHIRPS bias factors were fitted against {stationNameOf(lines.correctAgainst)}.</p>
					{/if}
					{#if (lines.forcing.patches ?? []).some((p) => p.source === 'station')}
						<!-- The patching priority as the run reads it (issue #612): each station × its ratio, or why it is skipped, then CHIRPS. -->
						<p data-testid="preview-patch-chain">
							Its station’s gaps are patched from {(lines.forcing.patches ?? [])
								.map((p, i) =>
									p.source === 'chirps'
										? `${i + 1}. its corrected CHIRPS (${p.days} ${p.days === 1 ? 'day' : 'days'})`
										: `${i + 1}. ${p.stationName || stationNameOf(p.stationId)} × ${fmtNum(p.ratio, 3)} (${p.skipped ? `skipped: ${p.skipped}` : `${p.days} ${p.days === 1 ? 'day' : 'days'}`})`
								)
								.join(', ')}, in that order.
						</p>
					{/if}
				{:else}
					<p class="muted">A run reads no rain of {viewArea.name}’s own with the settings as saved (no rainfall station, and per-unit rain is off), so it has no derived rain lines; the series stored for it are shown.</p>
				{/if}
			</div>
		{/if}
		{#if viewColumns.length === 0 && !areasLoading}
			<p class="muted" data-testid="preview-view-empty">Nothing is stored or derived for this view yet.</p>
		{/if}

		<!-- Focusable, so the table scrolls from the keyboard (arrows, Page Up/Down) with nothing to focus inside it. -->
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<div
			class="scroll"
			bind:this={scrollEl}
			bind:clientHeight={viewportH}
			onscroll={onScroll}
			tabindex="0"
			role="region"
			aria-label="Input time series: the daily table"
		>
			<table class="data compact" aria-rowcount={filtered.length + 1}>
				<caption class="visually-hidden">{activeView === PREVIEW_ALL ? 'Daily values for every input series, plus how the model used them' : `Daily values: ${views.find((v) => v.id === activeView)?.label ?? ''}`}</caption>
				<thead>
					<tr aria-rowindex="1">
						<th scope="col" class="datecol">Date <HelpTip key="preview.date" label="About the date column" /></th>
						{#each visibleColumns as col (col.id)}
							{@const unit = headerUnit(col)}
							<th scope="col" class:num={col.id !== 'excluded' && col.area?.line !== 'source'} class:hl={col.seriesId === focusSeriesId} data-series-col={col.id}>
								{col.label}{#if unit}
									<span class="u">({unit})</span>
								{/if}
								<HelpTip key={col.helpKey} label="About {col.label}" />
								{#if col.group === 'area'}<span class="derived" data-testid="derived-tag">Derived · not stored</span>{/if}
							</th>
						{/each}
					</tr>
				</thead>
				<tbody>
					{#if topH > 0}<tr class="spacer" aria-hidden="true" style="height: {topH}px"><td colspan={colCount}></td></tr>{/if}
					{#each visibleRows as row, i (row.date)}
						<tr aria-rowindex={startIdx + i + 2}>
							<td class="datecol">{fmtDay(row.date)}</td>
							{#each visibleColumns as col (col.id)}
								{#if col.group === 'series'}
									{@const cell = row.series[col.seriesId!]}
									<td class="num" class:flag={cell && cell.flags.length > 0} class:hl={col.seriesId === focusSeriesId}>
										{numText(cell?.value ?? null)}{#if cell && cell.flags.length}<span class="tag" data-testid="cell-flags"> · {flagList(cell.flags)}</span>{/if}
									</td>
								{:else if col.id.startsWith('m3day:')}
									{@const cell = row.series[col.seriesId!]}
									<td class="num" class:hl={col.seriesId === focusSeriesId}>{numText(cell?.m3Day ?? null)}</td>
								{:else if col.id === 'rainUsed'}
									<td class="num">
										{numText(row.derived.rainUsedMm)}{#if row.derived.rainSource && row.derived.rainSource !== 'none'}<span class="tag" data-testid="rain-source"> · {sourceText(row.derived.rainSource, row.derived.rainSourceVersion)}</span>{/if}
									</td>
								{:else if col.id === 'chirpsFactor'}
									<td class="num">{row.derived.chirpsFactor == null ? '–' : `${fmtNum(row.derived.chirpsFactor, 2)}×`}</td>
								{:else if col.id === 'chirpsCorrected'}
									<td class="num">{numText(row.derived.chirpsCorrectedMm)}</td>
								{:else if col.area}
									{@const { value: v, flags } = areaColumnCell(col, row, areaLines.get(col.area.nodeId))}
									<td class:num={col.area.line !== 'source'} class="area" class:flag={flags.length > 0}>
										{typeof v === 'string' ? v : numText(v)}{#if flags.length}<span class="tag" data-testid="cell-flags"> · {flagList(flags)}</span>{/if}
									</td>
								{:else if col.id === 'excluded'}
									<td class:flag={row.derived.excluded}>
										{row.derived.excluded ? 'Excluded' : '–'}{#if row.derived.exclusionReason}<span class="tag" data-testid="exclusion-reason"> · {row.derived.exclusionReason}</span>{/if}
									</td>
								{/if}
							{/each}
						</tr>
					{/each}
					{#if bottomH > 0}<tr class="spacer" aria-hidden="true" style="height: {bottomH}px"><td colspan={colCount}></td></tr>{/if}
				</tbody>
			</table>
			{#if filtered.length === 0}
				<p class="muted none">No days match this search.</p>
			{/if}
		</div>
		{#if credits.length}
			<!-- Each product's credit wherever its values show (issue #604 R4-E, docs/data-sources.md), word for word. -->
			<ul class="credits muted" data-testid="preview-credits" aria-label="Rain data credits">
				{#each credits as c (c.product)}{#each c.lines as l (l)}<li><strong>{c.name}:</strong> {l}</li>{/each}{/each}
			</ul>
		{/if}
	{/if}
	{#snippet actions()}
		<button type="button" class="btn" onclick={() => (open = false)}>Close</button>
	{/snippet}
</Dialog>

<style>
	.credits {
		margin: 0.5rem 0 0;
		padding-left: 1.1rem;
		font-size: var(--font-sm);
		flex: none;
	}
	.period {
		margin: -0.25rem 0 0.75rem;
		font-size: 0.85rem;
		min-height: 1.2em;
	}
	.controls {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem 1rem;
		margin-bottom: 0.6rem;
	}
	.search-row {
		flex: 1 1 260px;
	}
	.view-pick {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		font-size: 0.85rem;
		min-width: 0;
	}
	.view-pick select {
		min-width: 0;
		max-width: 22rem;
	}
	.factors {
		font-size: 0.85rem;
		margin: 0 0 0.6rem;
	}
	.factors p {
		margin: 0 0 0.3rem;
	}
	.factors ul {
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem 0.9rem;
		list-style: none;
		margin: 0;
		padding: 0;
		font-variant-numeric: tabular-nums;
	}
	.search-row input {
		width: 100%;
	}
	.toggles {
		display: flex;
		gap: 0.75rem;
		font-size: 0.85rem;
		white-space: nowrap;
	}
	.toggles label {
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
	}
	.picker {
		position: relative;
	}
	.picker-panel {
		position: absolute;
		right: 0;
		top: calc(100% + 0.25rem);
		z-index: 5;
		display: flex;
		gap: 1rem;
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		box-shadow: var(--popover-shadow);
		padding: 0.6rem 0.8rem;
		max-height: 320px;
		overflow-y: auto;
	}
	.picker-panel fieldset {
		border: 0;
		padding: 0;
		margin: 0;
		min-width: 160px;
	}
	.picker-panel legend {
		font-size: var(--font-xs);
		font-weight: 600;
		color: var(--text-muted);
		padding: 0;
		margin-bottom: 0.25rem;
	}
	.picker-panel label {
		display: flex;
		align-items: center;
		gap: 0.35rem;
		font-size: var(--font-sm);
		padding: 0.1rem 0;
		white-space: nowrap;
	}
	.scroll {
		flex: 1;
		min-height: 0;
		overflow: auto;
		border: 1px solid var(--border);
		border-radius: var(--radius);
	}
	.scroll:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
	/* Exactly ROW_H tall, border included, so the spacers' sums line up with the
	   rows they stand for: with the table's own padding a row was ~29 px, and the
	   rows drifted from their spacers down a long record (as Download → Preview's
	   did, export/DailyTableDialog.svelte). */
	table.data tbody tr {
		height: 28px;
	}
	table.data tbody td {
		padding-block: 0;
		line-height: 27px;
	}
	/* A spacer is only its height, with no rule. */
	table.data tbody tr.spacer td {
		border: 0;
	}
	table.data th,
	table.data td {
		white-space: nowrap;
	}
	.datecol {
		position: sticky;
		left: 0;
		z-index: 1;
		background: var(--surface);
		box-shadow: 1px 0 0 var(--border);
	}
	/* The pinned date keeps the row's hover, which its own background would hide. */
	table.data tbody tr:hover .datecol {
		background: var(--row-hover);
	}
	thead th.datecol {
		z-index: 3;
		background: var(--surface-2);
	}
	table.data td.flag {
		background: var(--row-flag);
	}
	/* Which check flagged a value, Rain used's source, an exclusion's reason: on screen, compact, the row still 28 px. */
	.tag {
		font-size: var(--font-xs);
		/* Its own small line box: at the cell's 27 px, the smaller text's baseline shift grew the line, and every row, by ~1 px. */
		line-height: 1;
		color: var(--text-2);
	}
	.hl {
		background: var(--accent-soft);
	}
	/* An area's derived column: said in its header, and its cells set apart from the stored values. */
	.derived {
		display: block;
		font-size: var(--font-xs);
		font-weight: 400;
		color: var(--text-2);
	}
	table.data td.area {
		font-style: italic;
	}
	.areas-note {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.85rem;
		margin: 0 0 0.5rem;
	}
	.state {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 1.5rem 1rem;
		color: var(--text-muted);
		justify-content: center;
	}
	.spinner {
		width: 14px;
		height: 14px;
		border: 2px solid var(--border-strong);
		border-top-color: var(--accent);
		border-radius: 50%;
		animation: spin 0.8s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.spinner {
			animation-duration: 2.4s;
		}
	}
	.none {
		text-align: center;
		padding: 1rem;
	}
</style>
