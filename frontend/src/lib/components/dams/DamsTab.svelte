<script lang="ts">
	// Dams (issue #17, option A · Outcomes): how full each dam was at the end
	// of a run: the one the header's Run menu picks (`run=<id>`), else the
	// newest (river.ts pickRiverRun, as EWR and Outputs pick it). A scenario's
	// run is named as the other pickers name it and says so under the header,
	// and the dams it added show (its run's own model). A card per dam (% full, band, change over the run's
	// last 30 days, a storage sparkline of its last year captioned with what
	// it shows, its first and last day and its low, charts/Sparkline.svelte,
	// links to its node on
	// the Network and, for a farm's dam, the farm drawer) beside the picked
	// dam's storage chart (`dam=<nodeId>`, 30 days / 1 year / All, % full or
	// m³). Each card also carries what the Dam levels table (moved here from
	// the Summary, merged into the cards 2026-09-29, issue #175) listed: the
	// lowest level in the run's last year (the sparkline's mark) and the days
	// at the minimum operating level. The page flows in the window's one scroll: every dam's card shows, emptiest
	// first (no card list scrolls inside itself, and none folds away), and on a
	// wide page the chart sticks beside the cards as they are read down.
	// Before a run the cards show each dam's capacity. Under the chart, the
	// assurance of supply of the unit the dam belongs to (issue #444,
	// reliability/NodeAssurance): a dam has none of its own, so it is labelled
	// as the unit's, with a link to the unit on Hydrological units. Under that, in the same panel, what the
	// register and the map propose for the dam (issue #326 B-dams), folded to one line of what is proposed,
	// so the panel stays the window's height; a card's Proposals opens it (until 2026-10-13 it was a panel
	// under every card, so with nine dams it sat 1,700 px below the chart, under an empty column).
	// Between the chart and the assurance, the dam seen from space against the run's surface area (issue #604 R5-B,
	// DamObservedBox), folded to one line the same way.
	// The levels come from overview/damLevels.ts, the loader the Summary's
	// Dams today card and the Network's colour by dam level share; the series
	// come through the Runs tab's cache.
	import { fillHeader } from '#lib/components/workspace/headerSlot.svelte.js';
	import { tick, untrack } from 'svelte';
	import { guardedGoto } from '#lib/nav/leaveGuard.js';
	import { settleSelect } from '#lib/nav/runPick.js';
	import { page } from '$app/state';
	import { beforeForecast, type DailySeries } from '@water-management/engine';
	import { api, type Run, type RunMeta, type RunSeriesRef } from '#lib/api/index.js';
	import LineChart from '#lib/components/charts/LineChart.svelte';
	import Sparkline from '#lib/components/charts/Sparkline.svelte';
	import LoadState from '#lib/components/common/LoadState.svelte';
	import NodeAssurance from '#lib/components/reliability/NodeAssurance.svelte';
	import { supplyHref } from '#lib/components/supply/links.js';
	import { runHref } from '#lib/components/overview/attention.js';
	import { forecastBand } from '#lib/components/forecast/forecast.js';
	import { AGO_DAYS, capacityOver, damsInRun, levelBand, loadDamLevels, LOW_PCT, type DamLevel } from '#lib/components/overview/damLevels.js';
	import { ranAgo } from '#lib/components/overview/latestRun.js';
	import { pickRiverRun, scenarioRunNote } from '#lib/components/river/river.js';
	import { runOptionLabel } from '#lib/components/compare/picker.js';
	import { isScenarioRun } from '#lib/components/runs/scenarioRun.js';
	import { FLOW_OPEN_DAYS, FLOW_WINDOWS } from '#lib/components/overview/summaryChart.js';
	import { cachedSeries, detailCache } from '#lib/components/runs/cache.js';
	import { fmtDay, fmtNum } from '#lib/format/number.js';
	import type { ModelEditor } from '#lib/model/editor.svelte.js';
	import { withParam } from '#lib/workspace/overlays.js';
	import { mapNodeHref } from '#lib/workspace/mapLinks.js';
	import { MappedNodes } from '#lib/workspace/mappedNodes.svelte.js';
	import { changeWords, DAM_CHANGED, damCards, damsRunText, damsSummary, fmtVolume, pickDam, SPARK_CAPTION, storageChartSeries, storageSpark, type StorageUnit } from './dams';
	import DamProposalsBox from './DamProposalsBox.svelte';
	import DamObservedBox from './DamObservedBox.svelte';
	import { fmtProjectWhen } from '#lib/components/project/project.js';
	import { projectTimeZoneReader } from '#lib/components/project/projectClock.js';

	// Run dates on the project's clock, as its run report dates them (issue #899).
	const timeZone = projectTimeZoneReader();
	const fmtWhen = (iso: string) => fmtProjectWhen(iso, timeZone());

	let {
		projectId,
		editor,
		runs,
		readonly,
		onModelChanged = () => {}
	}: {
		projectId: string;
		editor: ModelEditor;
		/** The page's runs list (null if it couldn't be loaded). */
		runs: RunMeta[] | null;
		readonly: boolean;
		/** Reload the saved model after a proposal is used (it is saved on the server, issue #326 B-dams). */
		onModelChanged?: () => Promise<void> | void;
	} = $props();

	// Which dams have a map feature, for their "Show on map" links (issue #326 A2): fetched after the
	// page has drawn, so the map's list never delays it (workspace/mapLinks.ts).
	const mapped = new MappedNodes(() => projectId, api.map.linkedNodes);
	// After the first paint, and again if the workspace switches project under this tab.
	$effect(() => {
		void projectId;
		void untrack(() => mapped.load());
	});

	const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
	// --- which run: `run=`, else the newest; a picked run is a step in history, the dam pick kept ---
	const pick = $derived(pickRiverRun(runs, page.url.searchParams.get('run')));
	/** The run the page shows (named `latest` from before it had a picker: the newest unless `run=` picks another). */
	const latest = $derived(pick?.run ?? null);
	// Newest first, for the picker.
	const ordered = $derived([...(runs ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)));
	const isNewest = $derived(!!latest && ordered[0]?.id === latest.id);
	const scenarioNote = $derived(latest ? scenarioRunNote(latest, runs) : null);
	// A pick the leave guard stops (Stay) puts the menu back on the run still shown (nav/runPick.ts).
	function chooseRun(select: HTMLSelectElement) {
		void settleSelect(select, guardedGoto(withParam(page.url, 'run', select.value), { reset: false }), () => latest?.id);
	}
	const theRun = $derived(isNewest ? 'the latest run' : 'this run');

	// --- the shown run's record (its model and stored series), through the Runs cache ---
	let run = $state.raw<Run | null>(null);
	let refs = $state.raw<RunSeriesRef[]>([]);
	let runLoading = $state(false);
	let runError = $state<string | null>(null);
	let runAttempt = $state(0);
	let runKey = '';
	$effect(() => {
		const id = latest?.id ?? null;
		const key = id ? `${id}|${runAttempt}` : '';
		untrack(() => {
			if (key === runKey) return;
			runKey = key;
			runError = null;
			const hit = id ? detailCache.get(id) : undefined;
			run = hit?.run ?? null;
			refs = hit?.series ?? [];
			runLoading = !!id && !hit;
			if (!id || hit) return;
			api.runs
				.get(projectId, id)
				.then((d) => {
					detailCache.set(id, d);
					if (runKey === key) {
						run = d.run;
						refs = d.series;
					}
				})
				.catch((e) => {
					if (runKey === key) runError = msg(e);
				})
				.finally(() => {
					if (runKey === key) runLoading = false;
				});
		});
	});

	// --- each dam's daily storage in that run, a few at a time; kept for the sparklines and the chart ---
	let levels = $state.raw<DamLevel[]>([]);
	let storage = $state.raw<Map<string, DailySeries>>(new Map());
	let damsTotal = $state(0);
	let damsDone = $state(0);
	let damsLoading = $state(false);
	let damsError = $state<string | null>(null);
	let damsAttempt = $state(0);
	let damsKey = '';
	$effect(() => {
		const r = run;
		const key = r ? `${r.id}|${damsAttempt}` : '';
		untrack(() => {
			if (key === damsKey) return;
			damsKey = key;
			levels = [];
			storage = new Map();
			damsDone = 0;
			damsError = null;
			if (!r) {
				damsTotal = 0;
				damsLoading = false;
				return;
			}
			const id = r.id;
			const list = damsInRun(r.model?.nodes as { id: string }[] | undefined, editor.model.nodes, refs);
			damsTotal = list.length;
			damsLoading = list.length > 0;
			if (!list.length) return;
			const current = () => damsKey === key;
			const got = new Map<string, DailySeries>();
			loadDamLevels(
				list,
				async (nodeId) => {
					const s = await cachedSeries(id, 'dam_storage', nodeId, () => api.runs.series(projectId, id, 'dam_storage', nodeId));
					got.set(nodeId, s);
					return s;
				},
				4,
				(n) => {
					if (current()) damsDone = n;
				},
				// A forecast run's cards are its record's (issue #51); the chart still shows the forecast days, in their band.
				r.summary.forecast?.from ?? null
			)
				.then((l) => {
					if (!current()) return;
					levels = l;
					storage = got;
				})
				.catch((e) => {
					if (current()) damsError = msg(e);
				})
				.finally(() => {
					if (current()) damsLoading = false;
				});
		});
	});

	// --- the cards, the picked dam and the header line ---
	// The run's own model marks a dam edited since the run (issue #444): its figures are the run's, its head capacity today's.
	// A scenario's run is its scenario's model, not an earlier one: nothing on it is "changed since", and a dam it added has a card.
	const cards = $derived(damCards(editor.model.nodes, levels, run?.model?.nodes as { id: string }[] | undefined, { scenario: !!latest && isScenarioRun(latest) }));
	const damParam = $derived(page.url.searchParams.get('dam'));
	const picked = $derived(pickDam(cards, damParam));
	// A failed run list is not "no run yet": the header says which it is, as the alert below does.
	const runText = $derived(
		runs === null ? 'run list couldn’t be loaded' : latest ? damsRunText(latest, isNewest, ranAgo(latest.createdAt, new Date(), timeZone())) : null
	);
	const summary = $derived(damsSummary(cards.length, cards.reduce((s, c) => s + c.nowCapacityM3, 0), runText));
	// The card's sparkline is its record's, as its figures are (issue #51): a forecast run's stops before the forecast.
	const record = (s: DailySeries): DailySeries => ({ startDate: s.startDate, values: Array.from(beforeForecast(s.values, s.startDate, run?.summary.forecast?.from)) });
	const sparks = $derived(new Map(cards.map((c) => [c.nodeId, storage.has(c.nodeId) ? storageSpark(record(storage.get(c.nodeId)!), c.capacityM3, 365, 60, c.level ? capacityOver(c.level, storage.get(c.nodeId)!.startDate) : undefined) : null])));
	const pct = (v: number) => `${fmtNum(v, 0)}%`;
	const BAND_WORDS = { 'at-min': 'at its minimum level', low: `below ${LOW_PCT}%`, ok: '' } as const;
	/** Why a card has no level: the run list didn't load, before a run, while loading, or the run has no storage for it. */
	function noLevel(): string {
		if (runs === null) return 'Run list couldn’t be loaded';
		if (!latest) return 'No run yet';
		if (damsLoading && damsTotal) return `Loading dam levels (${damsDone} of ${damsTotal})…`;
		if (runLoading || damsLoading) return 'Loading…';
		if (runError || damsError) return 'Level couldn’t be loaded';
		return isNewest ? 'Not in the latest run' : 'Not in this run';
	}

	// --- picking a dam: a link (`dam=<id>`, so it can be shared and Back returns); stacked, the chart comes into view ---
	let pageW = $state(0);
	// The container query that sets the two columns is 56rem: in px at the root's font size (14 px, app.css), so one number drives both.
	const SIDE_REM = 56;
	const remPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 14;
	const side = $derived(pageW >= SIDE_REM * remPx);
	let chartEl: HTMLElement | undefined = $state();
	function choose(e: MouseEvent, id: string) {
		if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		void guardedGoto(withParam(page.url, 'dam', id), { reset: false }).then(() => {
			if (!side) chartEl?.scrollIntoView({ block: 'start' });
		});
	}

	// --- the chart of the picked dam ---
	let unit = $state<StorageUnit>('pct');
	const pickedSeries = $derived(picked ? (storage.get(picked.nodeId) ?? null) : null);
	const chartSeries = $derived(picked && pickedSeries ? storageChartSeries(pickedSeries, picked.capacityM3, picked.minPct, unit, picked.level ? capacityOver(picked.level, pickedSeries.startDate) : undefined) : []);
	// A fixed plot height: taller beside the cards, where it sits level with the first few.
	const chartH = $derived(side ? 420 : 260);
	// Beside the cards the panel sticks, so the unit's assurance under the chart takes its height from the plot
	// (never under 240 px) and the panel stays the height it was; stacked, the page flows and the plot keeps 260 px.
	let assuranceH = $state(0);
	// The proposals' folded line gives up its height too; opened, the panel grows (and sticks by its foot, below)
	// rather than the plot jumping, so only the closed height counts.
	let proposalsH = $state(0);
	let proposalsClosedH = $state(0);
	let proposalsOpen = $state(false);
	$effect(() => {
		const h = proposalsH;
		if (!proposalsOpen) proposalsClosedH = h;
	});
	// The satellite views' fold (issue #604 R5-B) gives up its closed height the same way.
	let observedH = $state(0);
	let observedClosedH = $state(0);
	let observedOpen = $state(false);
	$effect(() => {
		const h = observedH;
		if (!observedOpen) observedClosedH = h;
	});
	const plotH = $derived(side ? Math.max(240, chartH - assuranceH - proposalsClosedH - observedClosedH) : chartH);
	// The sticky panel's height: one taller than the window (the proposals opened) sticks by its foot, so all of it can be read.
	let panelH = $state(0);
	// --- the proposals box (issue #326 B-dams): every hydrological unit, the dams first in the cards' order ---
	const proposalUnits = $derived.by(() => {
		const farms = editor.model.nodes.filter((n) => n.kind === 'farm');
		const order = new Map(cards.map((c, i) => [c.nodeId, i]));
		return [...farms].sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity)).map((n) => ({ id: n.id, name: n.name }));
	});
	const proposalStart = $derived(damParam && proposalUnits.some((u) => u.id === damParam) ? damParam : (cards[0]?.nodeId ?? null));
	const cardIds = $derived(cards.map((c) => c.nodeId));
	// With a run the box is the picked dam's, inside its chart panel; before a run (no chart, no pick) or with no dam, a panel of its own.
	const proposalsInline = $derived(!!latest && cards.length > 0);
	const PROPOSALS_ID = 'dam-proposals';
	// Dam of picked a dam: the page picks it (a step in history, as a card click is).
	function pickFromProposals(id: string) {
		void guardedGoto(withParam(page.url, 'dam', id), { reset: false });
	}
	// A card's Proposals: pick the dam (the box follows the pick), open the box, then bring it into view with the keyboard on its picker.
	function toProposals(e: MouseEvent, id: string) {
		if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		void guardedGoto(withParam(page.url, 'dam', id), { reset: false }).then(async () => {
			proposalsOpen = true;
			await tick();
			const box = document.getElementById(PROPOSALS_ID);
			box?.scrollIntoView({ block: proposalsInline && side ? 'nearest' : 'start' });
			box?.querySelector<HTMLElement>('select')?.focus({ preventScroll: true });
		});
	}
	// The section header (workspace/SectionHeader) carries the title; the tab gives it the summary line and Open in Runs & results.
	$effect(() => fillHeader({ context: headerContext, actions: headerActions }));
</script>

{#snippet headerContext()}<span data-testid="dams-summary">{summary}</span>{/snippet}
{#snippet headerActions()}
	{#if latest && cards.length}
		<!-- Laid out like the other sections' run pickers (EWR, Outputs): named "Run" itself, as a label round a select would add its option to the name. -->
		<label class="run-pick">
			<span class="visually-hidden">Run</span>
			<select aria-label="Run" value={latest.id} onchange={(e) => chooseRun(e.currentTarget)}>
				{#each ordered as r, i (r.id)}<option value={r.id}>{runOptionLabel(r, (iso) => fmtWhen(iso), i === 0)}</option>{/each}
			</select>
		</label>
	{/if}
	{#if cards.length}<a class="btn" href={withParam(page.url, 'grid', 'nodes')}>Hydrological unit table</a>{/if}
	{#if latest}<a class="btn" href={runHref(latest.id)}>Open in Runs &amp; results</a>{/if}
{/snippet}

<div class="dams-page" bind:clientWidth={pageW}>

	{#if cards.length === 0}
		<section class="panel" aria-label="No dams yet">
			<div class="empty">
				<p>
					No dams in this catchment's model. A dam belongs to a hydrological unit: give a hydrological unit a dam capacity and its
					storage shows here after the next run.
				</p>
				<p class="empty-links">
					<a class="btn btn-sm" href="?tab=network">Open the Network</a>
					<a class="btn btn-sm" href={withParam(page.url, 'grid', 'nodes')}>{readonly ? 'Hydrological unit table' : 'Hydrological unit table: add a hydrological unit or set a dam capacity'}</a>
				</p>
			</div>
		</section>
	{:else}
		{#if runs === null}
			<!-- The page loads the run list before any tab draws, so null is a failure, never "still loading" (as EWR). -->
			<p class="alert alert-error" role="alert" data-testid="dams-runs-error">
				The run list couldn’t be loaded, so the cards show each dam's capacity only. Reload the page to try again.
			</p>
		{:else if !latest}
			<p class="alert alert-info" role="note">
				{#if readonly}
					No run yet, so the cards show each dam's capacity only. Once an editor runs the model, how full each dam was shows
					here.
				{:else}
					No run yet, so the cards show each dam's capacity only. <a href="?tab=runs">Run the model</a> (Runs &amp; results)
					to see how full each dam gets.
				{/if}
			</p>
		{/if}
		{#if pick?.gone}
			<!-- `run=` names a run that's gone (deleted since the link was made): the newest is shown, and said (as EWR). -->
			<p class="alert alert-info" role="note" data-testid="dams-run-gone">That run no longer exists, so this shows the newest run.</p>
		{/if}
		{#if scenarioNote}
			<!-- A scenario's run (also once its scenario is deleted): which scenario, and its base run one link away (as EWR). -->
			<p class="scenario-note muted small" data-testid="dams-scenario-note">
				Scenario run: <strong>{scenarioNote.name}</strong>{#if scenarioNote.base}, against the base run
					<strong>{scenarioNote.base.label || 'Untitled run'}</strong> ({fmtWhen(scenarioNote.base.createdAt)}){/if}.
				{#if scenarioNote.base}<a href={withParam(page.url, 'run', scenarioNote.base.id)} data-testid="dams-show-base">Show the base run</a>{/if}
				{#if scenarioNote.scenarioId}<a href="?tab=scenarios&scenario={encodeURIComponent(scenarioNote.scenarioId)}">Open the scenario</a>{/if}
			</p>
		{/if}

		<div class="first" class:with-chart={!!latest}>
			<section class="list" aria-labelledby="dam-cards-h">
				<h2 id="dam-cards-h" class="visually-hidden">Each dam</h2>
				<ul class="cards" aria-label="Dams">
					{#each cards as c (c.nodeId)}
						{@const band = c.level ? levelBand(c.level) : null}
						{@const chg = c.level ? changeWords(c.level, AGO_DAYS) : null}
						{@const spark = sparks.get(c.nodeId)}
						<li class="card {band ?? 'none'}" class:picked={latest && picked?.nodeId === c.nodeId} data-dam={c.nodeId}>
							<div class="card-head">
								{#if latest}
									<a
										class="name"
										href={withParam(page.url, 'dam', c.nodeId)}
										aria-current={picked?.nodeId === c.nodeId ? 'true' : undefined}
										onclick={(e) => choose(e, c.nodeId)}>{c.name}</a
									>
								{:else}
									<span class="name">{c.name}</span>
								{/if}
								<span class="cap muted">{c.nowCapacityM3 >= 1 ? fmtVolume(c.nowCapacityM3) : 'no dam now'}</span>
							</div>
							{#if c.change}
								<!-- The figures below are the run's, worked out with the dam as it was then (issue #173); say its own settings changed (issue #444); edits upstream aren't checked. -->
								<p class="changed small" data-testid="dam-changed"><span class="badge badge-warn">{DAM_CHANGED}</span> {c.change.detail}</p>
							{/if}
							{#if c.level && band}
								<p class="level">
									<span class="v">{pct(c.level.endPct)}</span> full{#if BAND_WORDS[band]}<span class="band {band}">{` · ${BAND_WORDS[band]}`}</span>{/if}
								</p>
								<p class="chg {chg?.dir ?? ''} small">
									{#if chg}<span aria-hidden="true">{chg.dir === 'up' ? '▲' : chg.dir === 'down' ? '▼' : '■'}</span> {chg.text}{:else}under {AGO_DAYS} days in the run{/if}
								</p>
								{#if c.level.minPct > 0}
									<p class="atmin small" data-testid="dam-days-at-min">
										{fmtNum(c.level.daysAtMin)} day{c.level.daysAtMin === 1 ? '' : 's'} at its minimum ({pct(c.level.minPct)}) in its last year
									</p>
								{/if}
								{#if spark}
									<!-- Above the card's stretched link so pointing at the line reads it out; a click still picks the dam (the name is the keyboard's way). -->
									<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
									<div class="spark-box" onclick={(e) => latest && choose(e, c.nodeId)}>
										<Sparkline
											values={spark.values}
											x={spark.x}
											labels={spark.labels}
											ends={spark.ends}
											caption={SPARK_CAPTION}
											name={c.name}
											format={pct}
											hi={100}
											mark="min"
											markLabel
											px={30}
											color="var(--series-1)"
											stroke={2}
										/>
									</div>
								{/if}
							{:else}
								<p class="muted small nolevel">{noLevel()}</p>
							{/if}
							<p class="links small">
								<!-- The dam's inputs (capacity, minimum level, area, curve, release rule) are its node sheet's (ui.md § Network). -->
								<!-- Only for a unit in the model now: a dam a scenario added, or one removed since the run, has no node sheet. -->
								{#if c.inModel}
									<a href="?tab=network&edit={encodeURIComponent(c.nodeId)}&section=dam" aria-label="{readonly ? 'Dam details' : 'Edit dam'}: {c.name}" data-testid="dam-edit-link">{readonly ? 'Dam details' : 'Edit dam'}</a>
									<a href="?tab=network&node={encodeURIComponent(c.nodeId)}" aria-label="{c.name} on the Network">On the Network</a>
								{/if}
								{#if mapped.has(c.nodeId)}<a href={mapNodeHref(c.nodeId)} aria-label="Show on map ({c.name})" data-testid="dam-map-link">Show on map</a>{/if}
								{#if c.farm}<a href={withParam(page.url, 'farm', c.nodeId)} aria-label="{c.name}: planted areas">Planted areas</a>{/if}
								{#if c.farm}<a href="{withParam(page.url, 'dam', c.nodeId)}#{PROPOSALS_ID}" aria-label="{c.name}: proposals from the register and the map" onclick={(e) => toProposals(e, c.nodeId)}>Proposals</a>{/if}
							</p>
						</li>
					{/each}
				</ul>
			</section>

			{#if latest}
				<section class="panel chart-panel" bind:this={chartEl} bind:offsetHeight={panelH} style:--panel-h="{panelH}px" aria-labelledby="dam-chart-h" aria-busy={runLoading || damsLoading}>
					<div class="panel-head">
						<h2 id="dam-chart-h">Storage{#if picked}: {picked.name}{/if}</h2>
						<span class="seg" role="group" aria-label="Show storage as">
							<button type="button" class="btn btn-sm" aria-pressed={unit === 'pct'} onclick={() => (unit = 'pct')}>% full</button>
							<button type="button" class="btn btn-sm" aria-pressed={unit === 'm3'} onclick={() => (unit = 'm3')}>m³</button>
						</span>
					</div>
					<LoadState loading={runLoading || damsLoading} error={runError ?? damsError} retry={() => (runError ? runAttempt++ : damsAttempt++)}>
						{#if !damsTotal}
							<p class="muted">{isNewest ? 'The latest run' : 'This run'} stored no dam storage to show.</p>
						{:else if picked?.level && pickedSeries}
							{@const l = picked.level}
							<p class="facts small" data-testid="dam-facts">
								<strong>{pct(l.endPct)} full</strong> on {fmtDay(l.endDate)} ({fmtNum((l.endPct / 100) * (l.endCapacityM3 ?? l.capacityM3))} of {fmtNum(l.endCapacityM3 ?? l.capacityM3)} m³) ·
								lowest in its last year {pct(l.lowPct)} on {fmtDay(l.lowDate)}{#if l.minPct > 0}{` · ${fmtNum(l.daysAtMin)} day${l.daysAtMin === 1 ? '' : 's'} at its minimum level (${pct(l.minPct)})`}{/if}
							</p>
							<LineChart
								title="{picked.name} storage"
								unit={unit === 'pct' ? '% of capacity' : 'm³'}
								height={plotH}
								series={chartSeries}
								recentDays={FLOW_OPEN_DAYS}
								windows={FLOW_WINDOWS}
								band={forecastBand(run?.summary.forecast?.from)}
								pannable={false}
								caption="Dashed: the dam's capacity{picked.minPct > 0 ? ' and its minimum operating level' : ''}."
							/>
						{:else}
							<p class="muted">{picked?.name ?? 'This dam'} isn't in {theRun}: {isNewest ? 'add it before the next run, or pick another dam' : 'pick another dam, or another run'}.</p>
						{/if}
					</LoadState>
					{#if run && picked}
						<!-- The picked dam seen from space against the run's surface area (issue #604 R5-B), folded to one line. -->
						<div bind:clientHeight={observedH}>
							<DamObservedBox {projectId} runId={run.id} nodeId={picked.nodeId} name={picked.name} {readonly} bind:open={observedOpen} />
						</div>
					{/if}
					{#if run && picked}
						{@const unitId = picked.nodeId}
						{@const unitHere = picked.farm}
						<div bind:clientHeight={assuranceH}>
						<NodeAssurance assurance={run.summary.supplyAssurance ?? null} nodeId={unitId} engineVersion={run.engineVersion} heading="Assurance of supply: {picked.name}">
							{#snippet lead()}The hydrological unit's supply, which this dam serves: a dam has no assurance of supply of its own.{/snippet}
							{#snippet more()}
								<!-- Only while the unit is in the model: a unit removed since the run has no card there. -->
								{#if unitHere}<a href={supplyHref(run!.id, { unit: unitId, hash: 'res-farm' })} data-testid="dam-unit-link">{picked!.name} on Hydrological units</a>{/if}
							{/snippet}
						</NodeAssurance>
						</div>
					{/if}
					{#if picked && proposalUnits.length}
						<div bind:clientHeight={proposalsH}>
							<DamProposalsBox
								id={PROPOSALS_ID}
								variant="inline"
								bind:open={proposalsOpen}
								{projectId}
								units={proposalUnits}
								dams={cardIds}
								initial={picked.nodeId}
								follow={picked.nodeId}
								onpick={pickFromProposals}
								{readonly}
								dirty={editor.dirty}
								{onModelChanged}
							/>
						</div>
					{/if}
				</section>
			{/if}
		</div>

	{/if}

	{#if proposalUnits.length && !proposalsInline}
		<DamProposalsBox id={PROPOSALS_ID} {projectId} units={proposalUnits} initial={proposalStart} follow={damParam} {readonly} dirty={editor.dirty} {onModelChanged} />
	{/if}
</div>

<style>
	.run-pick select {
		max-width: min(34rem, 60vw);
		min-height: 36px;
	}
	/* On a phone the picker is in the header's More actions list, named over its select (workspace/SectionHeader). */
	@media (max-width: 640px) {
		.run-pick select {
			min-height: 44px;
		}
	}
	.scenario-note {
		margin: 0 0 0.75rem;
	}
	.scenario-note a + a {
		margin-left: 0.75rem;
	}
	.dams-page {
		container: dams-page / inline-size;
	}
	.empty {
		padding: 1.5rem;
		text-align: center;
		color: var(--text-muted);
		border: 1px dashed var(--border-strong);
		border-radius: var(--radius);
	}
	.empty p {
		margin: 0 0 0.75rem;
	}
	.empty-links {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 0.5rem;
	}
	.first {
		display: grid;
		gap: 1rem;
		margin-bottom: 1rem;
	}
	.list {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		min-width: 0;
		min-height: 0;
	}
	.cards {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		/* Two to a row on a phone, so the chart isn't eight cards down. */
		grid-template-columns: repeat(auto-fill, minmax(min(10rem, 100%), 1fr));
		gap: 0.6rem;
		align-content: start;
	}
	/* isolation: the parts above the stretched link (z-index 1) stack inside the card, so the list paints in the
	   page's layer; without it each card's part painted after the sticky chart and got a compositing layer of its own,
	   rasterised late, so a card scrolling into view showed it blank (ui-playbook.md § 4, e2e/support/layers.ts). */
	.card {
		position: relative;
		isolation: isolate;
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
		min-width: 0;
		padding: 0.55rem 0.75rem 0.45rem 0.9rem;
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		box-shadow: inset 4px 0 0 var(--accent);
	}
	.card.low {
		box-shadow: inset 4px 0 0 var(--warning);
	}
	.card.at-min {
		box-shadow: inset 4px 0 0 var(--danger);
	}
	.card.none {
		box-shadow: inset 4px 0 0 var(--border-strong);
	}
	.card.picked {
		border-color: var(--accent);
		outline: 1px solid var(--accent);
	}
	.card-head {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 0 0.5rem;
	}
	.name {
		font-weight: 600;
		font-size: 1rem;
		min-width: 0;
		overflow-wrap: anywhere;
		color: var(--text);
	}
	a.name {
		display: inline-flex;
		align-items: center;
		min-height: 24px;
		text-decoration: underline;
		text-decoration-color: var(--border-strong);
		text-underline-offset: 3px;
	}
	/* The whole card picks the dam: the name's link is stretched over it; the other links sit above it. */
	a.name::after {
		content: '';
		position: absolute;
		inset: 0;
		border-radius: var(--radius);
	}
	a.name:focus-visible {
		outline: none;
	}
	.card:has(a.name:focus-visible) {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.cap {
		flex: none;
		font-size: var(--font-sm);
		font-variant-numeric: tabular-nums;
	}
	.level {
		margin: 0;
		font-size: 0.9rem;
		color: var(--text-2);
	}
	.level .v {
		font-size: 1.35rem;
		font-weight: 600;
		color: var(--text);
		font-variant-numeric: tabular-nums;
	}
	.band.low,
	.chg.down {
		color: var(--warning);
	}
	.band.at-min {
		color: var(--danger);
	}
	.chg.up {
		color: var(--success);
	}
	.chg,
	.atmin,
	.nolevel {
		margin: 0;
	}
	.atmin {
		color: var(--text-2);
	}
	.chg.flat {
		color: var(--text-muted);
	}
	.spark-box {
		position: relative;
		z-index: 1;
		margin-top: 0.3rem;
		cursor: pointer;
	}
	.links {
		position: relative;
		z-index: 1;
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.9rem;
		margin: 0.15rem 0 0;
		pointer-events: none;
	}
	.links a {
		pointer-events: auto;
		display: inline-flex;
		align-items: center;
		min-height: 24px;
	}
	.small {
		font-size: 0.85rem;
	}
	/* Above the card's stretched link (so it can be read and selected) but passing clicks to it, as .links does. */
	.changed {
		position: relative;
		z-index: 1;
		pointer-events: none;
		margin: 0.15rem 0 0.25rem;
		color: var(--text-2);
	}
	.chart-panel {
		margin: 0;
		min-width: 0;
		display: flex;
		flex-direction: column;
	}
	.panel-head h2 {
		font-size: 1.05rem;
	}
	.seg {
		display: inline-flex;
		gap: 0.25rem;
	}
	.facts {
		margin: 0 0 0.5rem;
		color: var(--text-2);
	}
	/* Wide: the cards in a column beside the chart. */
	@container dams-page (min-width: 56rem) {
		.first.with-chart {
			grid-template-columns: minmax(16rem, 22rem) minmax(0, 1fr);
			align-items: start;
		}
		.with-chart .cards {
			grid-template-columns: minmax(0, 1fr);
		}
		/* The chart stays in view beside the cards as they are read down (the window scrolls; nothing inside does). */
		.with-chart .chart-panel {
			position: sticky;
			/* Under the header; a panel taller than the window (its proposals opened) sticks by its foot instead,
			   1rem above the window's (and the save bar's), so its last row can always be read. */
			top: min(calc(var(--header-h, 0px) + 0.75rem), calc(100vh - var(--panel-h, 0px) - var(--dock-h, 0px) - 1rem));
		}
	}
</style>
