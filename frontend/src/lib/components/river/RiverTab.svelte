<script lang="ts">
	import { dailyEwrName } from '#lib/components/ewr/notMet.js';
	// EWR (River & reserve until issue #558, which made it the one EWR results
	// page; issue #17, option A · Outcomes): one run's river, for the run the
	// URL names (`run=`) or else the newest (river.ts pickRiverRun). The page
	// header and run picker, two KPI tiles (river.ts riverKpis: the EWR
	// headline card, the Summary's until issue #558, merged with the EWR not met
	// tile, and the mean outflow), the days below the reserve in each of the
	// last twelve months (ReserveStrip, the Summary's until issue #558), then
	// the flow against the EWR (the app's one flow vs reserve chart, with its
	// 30 days / 1 year / All switch and the days below the reserve shaded) beside
	// the days below the reserve per water year. The page flows in the window's
	// one scroll (nothing is sized to the window, and no card or table scrolls
	// inside itself); the chart has a fixed height. Below it, the panels that were Runs & results' River & Reserve group,
	// with their `#res-…` ids, findings first (issue #465): the months met (ReserveMonths: by the daily EWR in
	// use, engine 1.116.0, or the Reserve rule tables, a switch apart), days below the EWR by month (with the EWR required vs
	// met per site and water year under its grid), each unit against the EWR required at it on the map
	// (ewr/EwrUnitMap, folded until asked for) and the water account; then, under "How sure, and
	// what if", the run-it-yourself tools, each one row until it has run (common/ToolRow): the
	// uncertainty bands, the sensitivity runs, the outcome matrix and the seasonal outlook.
	// Another run picked keeps the page on screen, aria-busy, until its record is in (docs/ui.md § EWR).
	import { onDestroy, tick, untrack } from 'svelte';
	import { fillHeader } from '#lib/components/workspace/headerSlot.svelte.js';
	import { guardedGoto } from '#lib/nav/leaveGuard.js';
	import { page } from '$app/state';
	import { api, type Project, type Run, type RunMeta, type RunSeriesRef } from '#lib/api/index.js';
	import Lazy from '#lib/components/common/Lazy.svelte';
	import LoadState from '#lib/components/common/LoadState.svelte';
	import Delta from '#lib/components/compare/Delta.svelte';
	import { runOptionLabel } from '#lib/components/compare/picker.js';
	import EwrHeatmap from '#lib/components/ewr/EwrHeatmap.svelte';
	import EwrRequiredMet from '#lib/components/ewr/EwrRequiredMet.svelte';
	import EwrUnitMap from '#lib/components/ewr/EwrUnitMap.svelte';
	import HelpTip from '#lib/components/help/HelpTip.svelte';
	import { runHref } from '#lib/components/overview/attention.js';
	import { historyDays } from '#lib/components/overview/latestRun.js';
	import { hasRuleLine } from '#lib/components/overview/summaryChart.js';
	import { resolveHeadline } from '#lib/components/runs/ewrAssurance.js';
	import { heatmapHeadlineNote, judgedByText } from '#lib/components/ewr/headline.js';
	import { detailCache } from '#lib/components/runs/cache.js';
	import { fmtDay } from '#lib/format/number.js';
	import { landOnAnchor } from '#lib/help/anchor.js';
	import { runLanding, settleSelect } from '#lib/nav/runPick.js';
	import type { ModelEditor } from '#lib/model/editor.svelte.js';
	import UncertaintyPanel from '#lib/components/uncertainty/UncertaintyPanel.svelte';
	import SensitivityPanel from '#lib/components/uncertainty/SensitivityPanel.svelte';
	import OutcomeMatrixPanel from '#lib/components/outcomes/OutcomeMatrixPanel.svelte';
	import IrrigationSupportPanel from '#lib/components/outcomes/IrrigationSupportPanel.svelte';
	import { plantedHaOf } from '#lib/components/outcomes/irrigationSupport.js';
	import type { MatrixShare } from '#lib/components/outcomes/matrix.js';
	import OutlookPanel from '#lib/components/outlook/OutlookPanel.svelte';
	import WaterAccountPanel from '#lib/components/reliability/WaterAccountPanel.svelte';
	import { RIVER_STRIP_ANCHOR, riverAnchor, riverHref } from './links';
	import ReserveMonths from './ReserveMonths.svelte';
	import ReserveStrip from './ReserveStrip.svelte';
	import { EWR_MONTHS_HEADING, ewrRuleText, monthsJudge, monthsMetHeading, pickRiverRun, reserveStubText, reserveYearsWords, riverKpis, riverNavGroups, scenarioRunNote, type MonthsJudge } from './river';
	import SectionNav from '#lib/components/common/SectionNav.svelte';
	import { fmtProjectWhen } from '#lib/components/project/project.js';
	import { projectTimeZoneReader } from '#lib/components/project/projectClock.js';

	// Run dates on the project's clock, as its run report dates them (issue #899).
	const timeZone = projectTimeZoneReader();
	const fmtWhen = (iso: string) => fmtProjectWhen(iso, timeZone());

	// The panels every run shows (the uncertainty bands, the outcome matrix, the seasonal outlook, the
	// water account) are in this tab's chunk: only this tab uses them, and as chunks of their own they
	// loaded on every visit anyway, paying split overhead (issue #9). The flow chart (uPlot), the
	// water-year bars (shared with Compare runs) and Reserve compliance (only with a rule table) stay lazy.
	const loadFlowVsReserve = () => import('#lib/components/overview/FlowVsReserve.svelte');
	const loadReserveYears = () => import('#lib/components/compare/ReserveYearsChart.svelte');

	let {
		projectId,
		project,
		editor,
		runs,
		canEdit,
		onProjectChange
	}: {
		projectId: string;
		project: Project;
		editor: ModelEditor;
		/** The page's runs list (null if it couldn't be loaded). */
		runs: RunMeta[] | null;
		canEdit: boolean;
		/** The outcome matrix saved a project setting (its Reserve site): the page takes the new project. */
		onProjectChange?: (p: Project) => void;
	} = $props();

	// The outcome matrix's sweep and matrix, for the irrigation support board beside it (one lookup, one set of years).
	let matrixShare = $state.raw<MatrixShare | null>(null);
	let matrixPanel = $state<ReturnType<typeof OutcomeMatrixPanel> | undefined>();

	const pick = $derived(pickRiverRun(runs, page.url.searchParams.get('run')));
	// Newest first, for the picker.
	const ordered = $derived([...(runs ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)));
	const name = (r: RunMeta) => r.label || 'Untitled run';
	// A scenario's run says so under the header, with its base run a link away (docs/ui.md § EWR).
	const scenarioNote = $derived(pick ? scenarioRunNote(pick.run, runs) : null);

	// A run picked is a new history entry, so Back returns to the run before.
	// A pick the leave guard stops (Stay) puts the menu back on the run still shown (nav/runPick.ts settleSelect).
	function choose(select: HTMLSelectElement) {
		const url = new URL(page.url.href);
		url.searchParams.set('run', select.value);
		url.hash = '';
		void settleSelect(select, guardedGoto(url, { reset: false }), () => pick?.run.id);
	}

	// --- the run's record and the one before it, through the Runs tab's cache ---
	// `detail` is the record on screen. Another run picked keeps it there (marked busy) until the next one is in,
	// so the page never empties under a reader scrolled down; a record that fails clears it, so nothing stale stays.
	type Detail = { run: Run; series: RunSeriesRef[] };
	let detail = $state.raw<Detail | null>(null);
	/** The run before the one on screen, for the tiles' changes. */
	let previous = $state.raw<Run | null>(null);
	let loading = $state(false);
	let error = $state<string | null>(null);
	let previousError = $state<string | null>(null);
	const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

	async function fetchDetail(id: string): Promise<Detail> {
		const hit = detailCache.get(id);
		if (hit) return hit;
		const d = await api.runs.get(projectId, id);
		detailCache.set(id, d);
		return d;
	}

	let loadKey = '';
	async function load(runId: string, previousId: string | null) {
		const key = (loadKey = `${runId}|${previousId ?? ''}`);
		const hit = detailCache.get(runId) ?? null;
		const previousHit = previousId ? (detailCache.get(previousId)?.run ?? null) : null;
		error = previousError = null;
		// A cached record swaps in at once; otherwise the one on screen stays, busy, until this one is in.
		if (hit) {
			detail = hit;
			previous = previousHit;
		}
		loading = !hit;
		const prev = previousId && !previousHit ? fetchDetail(previousId) : null;
		try {
			const d = await fetchDetail(runId);
			if (loadKey === key && !hit) {
				detail = d;
				previous = previousHit;
			}
		} catch (e) {
			if (loadKey === key) {
				error = msg(e);
				detail = previous = null;
			}
		} finally {
			if (loadKey === key) loading = false;
		}
		if (prev) {
			try {
				const p = await prev;
				if (loadKey === key) previous = p.run;
			} catch (e) {
				if (loadKey === key) previousError = msg(e);
			}
		}
	}
	const retry = () => pick && load(pick.run.id, pick.previous?.id ?? null);
	$effect(() => {
		const runId = pick?.run.id ?? null;
		const previousId = pick?.previous?.id ?? null;
		untrack(() => {
			if (!runId) {
				loadKey = '';
				detail = previous = null;
			} else if (`${runId}|${previousId ?? ''}` !== loadKey) load(runId, previousId);
		});
	});

	/** The record shown: the run picked, or the one before it while the picked one's record loads. */
	const shown = $derived(detail);
	/** The run picked isn't the one on screen yet: its record is loading (the panels are aria-busy meanwhile). */
	const busy = $derived(!!pick && (loading || (!!shown && shown.run.id !== pick.run.id)));
	/** The run before the one on screen, from the list (the change line names it). */
	const shownPrevious = $derived.by(() => {
		const p = shown ? pickRiverRun(runs, shown.run.id) : null;
		return p && !p.gone ? p.previous : null;
	});
	const summary = $derived(shown?.run.summary ?? null);
	// What the results are judged by: the project's choice (settings.ewrHeadline, issue #444) applied to this run.
	const headline = $derived(project.settings.ewrHeadline ?? null);
	const judged = $derived(summary ? resolveHeadline(summary, headline) : null);
	// When a Reserve rule table judges the Reserve (the tile's rule months), the panels that count the pragmatic EWR
	// are named for it, not "the reserve" (issue #177); the flow chart keeps its name when it draws the outlet's rule
	// requirement. Reserve compliance shows whenever the run has a table, whatever judges the headline.
	const ruleTable = $derived(!!judged?.site);
	/** The side index from this page width (rem), as Settings: a 1440 px window, where the EWR grid and the
	 *  flow chart beside the years bars still fit the column beside it (issue #462). */
	const RIVER_RAIL_FROM_REM = 80;
	const hasAssurance = $derived(!!summary?.ewrAssurance?.length);
	const ruleLine = $derived(!!shown && hasRuleLine(shown.series));
	const yearsWords = $derived(reserveYearsWords(ruleTable, summary?.catchment.outletEwr));
	const reserveStub = $derived(reserveStubText(!!project.settings.ewrRules?.length, canEdit));
	// The months met by the daily EWR in use or the rule tables (river.ts monthsJudge): the reader's pick, else the daily EWR
	// unless the project judges by a rule table by choice.
	// A link that names the rule tables' months asks for them (`&months=rules`, links.ts riverHref).
	let monthsPick = $state<MonthsJudge | null>(page.url.searchParams.get('months') === 'rules' ? 'rules' : null);
	const monthsShown = $derived(summary ? monthsJudge(summary, headline, monthsPick) : 'rules');
	const kpis = $derived(
		shown ? riverKpis(shown.run.summary, historyDays(shown.run), previous && previous.id === shownPrevious?.id ? { summary: previous.summary, days: historyDays(previous) } : null, headline) : []
	);

	// --- a link to one of the panels (`#res-reserve`, or an old Runs & results link sent here):
	// the panels render once the record is in, after the browser's own jump, and most are lazy
	// chunks drawn later still, so land then with the shared landing (help/anchor.ts landOnAnchor,
	// as Runs & results does): it waits for the panel and its heading, holds the panel in view while
	// the page settles and focuses the heading. Its own code here followed a panel's first box, so on a
	// fresh load `#res-ewr-grid` and `#res-water-account` left the focus on the body (issue #586 R4-F).
	// Once per run shown (nav/runPick.ts runLanding), after the picked run's record is in, so a link that picks
	// another run and names a panel lands on the new run's panel rather than the run before's.
	let destroyed = false;
	const landing = runLanding((hash) => {
		if (!riverAnchor(hash)) return () => {};
		let gone = false;
		let release = () => {};
		tick().then(() => {
			if (!destroyed && !gone) release = landOnAnchor(hash);
		});
		return () => {
			gone = true;
			release();
		};
	});
	$effect(() => {
		if (!shown || busy) return;
		const runId = shown.run.id;
		untrack(() => landing.shown(runId, page.url.hash.slice(1)));
	});
	onDestroy(() => {
		destroyed = true;
		landing.stop();
	});

	// --- the chart's fixed height: generous where the page is wide (it is the page's main content), less on a phone.
	let firstW = $state(0);
	const flowH = $derived(firstW >= 640 ? 420 : 280);

	// The section header (workspace/SectionHeader) carries the title; the page gives it the run line,
	// the run picker and Open in Runs & results.
	$effect(() => fillHeader({ context: headerContext, actions: headerActions }));

	const LEGACY_TITLE =
		'Legacy runoff model (the original workbook’s): does not conserve water at the event scale (audit H1). Workbook comparison only, not evidence.';
</script>

{#snippet headerContext()}
	{#if pick}
		<span class="river-context" data-testid="river-context">
			<strong class="lbl">{name(pick.run)}</strong>
			{#if pick.run.legacy}<span class="badge badge-warn" title={LEGACY_TITLE}>Workbook comparison</span>{/if}
			{#if pick.run.evidence === 'current'}<span class="badge badge-owner">Evidence</span>{/if}
			<span>· {fmtDay(pick.run.startDate)} – {fmtDay(pick.run.endDate)}</span>
			<span>· engine {pick.run.engineVersion}</span>
			{#if summary && !busy}<span>· {ewrRuleText(summary)}</span>{/if}
			<span role="status" data-testid="river-busy">{#if busy}· loading its record; the run before’s stays below until it is in…{/if}</span>
		</span>
	{:else}
		<span>Whether enough water stays in the river for its Ecological Reserve, run by run.</span>
	{/if}
{/snippet}
{#snippet headerActions()}
	{#if pick}
		<!-- Laid out like the other sections' run pickers (Units & supply, Allocations): the name is for screen readers
		     beside the title, and shows over the select in a phone's More actions list (SectionHeader). -->
		<label class="run-pick">
			<span class="visually-hidden">Run</span>
			<!-- Named "Run" itself too: a label round a select would add its chosen option to the name. -->
			<select aria-label="Run" value={pick.run.id} onchange={(e) => choose(e.currentTarget)}>
				{#each ordered as r, i (r.id)}<option value={r.id}>{runOptionLabel(r, (iso) => fmtWhen(iso), i === 0)}</option>{/each}
			</select>
		</label>
		<a class="btn" href={runHref(pick.run.id)}>Open in Runs &amp; results</a>
	{/if}
{/snippet}

{#if runs === null}
	<p class="alert alert-error" role="alert">The run list couldn’t be loaded, so there is nothing to show yet. Reload the page to try again.</p>
{:else if !pick}
	<section class="panel empty" aria-labelledby="river-empty-h">
		<h2 id="river-empty-h">No run yet</h2>
		<p class="muted">
			After a run, this page shows the simulated outflow against the EWR, how often the reserve was met, the days below it each
			water year, compliance by month and the uncertainty on those findings.
		</p>
		{#if canEdit}<a class="btn btn-primary" href="?tab=runs">Run the model</a>{:else}<p class="muted small">An editor can run the model.</p>{/if}
	</section>
{:else}
	<!-- In-page menu (common/SectionNav, as on Settings and Runs): the page runs to eight panels
	     under its first screen. From 80rem of page a side index on the left, every group named over
	     its links; narrower a bar under the header, its links evenly spaced (issue #162, #462). The
	     page's own widths are read from river-body, the column beside the index. -->
	<SectionNav groups={shown && summary ? riverNavGroups(ruleLine, ruleTable, summary.catchment.outletEwr, monthsMetHeading(monthsShown, summary.catchment.outletEwr)) : []} label="EWR sections" railFrom={RIVER_RAIL_FROM_REM}>
	<!-- data-run: the run whose record is on screen; aria-busy while another run picked is loading (both for the tests). -->
	<div class="river-body" data-testid="river-body" data-run={shown?.run.id} aria-busy={busy}>
	{#if pick.gone}
		<!-- `run=` names a run that's gone (deleted since the link was made): the newest is shown, and said (as Hydrological units). -->
		<p class="alert alert-info" role="note">That run no longer exists, so this shows the newest run.</p>
	{/if}
	{#if scenarioNote}
		<!-- A scenario's run (also once its scenario is deleted): which scenario, and its base run one link away, so the
		     scenario's EWR can be read against the base without hunting the Run menu. -->
		<p class="scenario-note muted small" data-testid="river-scenario-note">
			Scenario run: <strong>{scenarioNote.name}</strong>{#if scenarioNote.base}, against the base run
				<strong>{name(scenarioNote.base)}</strong> ({fmtWhen(scenarioNote.base.createdAt)}){/if}.
			{#if scenarioNote.base}<a href={riverHref(scenarioNote.base.id)} data-testid="river-show-base">Show the base run</a>{/if}
			{#if scenarioNote.scenarioId}<a href="?tab=scenarios&scenario={encodeURIComponent(scenarioNote.scenarioId)}">Open the scenario</a>{/if}
		</p>
	{/if}
	<!-- Which EWR the results are judged by (issue #444), at the top: the project's choice, set first thing in Settings.
	     Left out when there is nothing to choose (no rule table in the run, automatic). -->
	{#if judged && (hasAssurance || (headline && headline.source !== 'auto'))}
		<p class="judged muted small" data-testid="river-judged-by">
			Results are judged by <strong>{judgedByText(judged.site, headline, summary?.catchment.outletEwr)}</strong>.
			<a href="?tab=settings#set-judge">{canEdit ? 'Change' : 'Where this is set'}</a>{#if judged.fellBack}<span class="fell-back"
					>This run has no Reserve rule table at the chosen site, so it is judged automatically.</span
				>{/if}
		</p>
	{/if}
	<div class="first" bind:clientWidth={firstW}>
		<!-- The tiles, and beside them where the column is wide enough (under them on a phone) the days below the
		     reserve in each of the last twelve months: the Summary's strip until issue #558. Side by side, so the
		     flow chart and the next panel's top still show in a 1440 × 960 window. -->
		<div class="top" class:with-strip={!!shown}>
		<div class="tiles">
		<LoadState loading={loading && !shown} error={shown ? null : error} {retry}>
			<dl class="stats kpis" aria-label="EWR figures">
				{#each kpis as k (k.id)}
					<div class="stat" class:flagged={k.flagged} data-kpi={k.id}>
						<dt>{k.term}{#if k.help} <HelpTip key={k.help} />{/if}</dt>
						<dd class="value" class:none={k.value === '–'}>{k.value}{#if k.unit}<small>{k.unit}</small>{/if}</dd>
						{#each k.sub as line, i (i)}<dd class="sub">{line}</dd>{/each}
						{#if k.delta}<dd class="sub change"><Delta m={k.delta} spec={k.spec} /> vs previous run</dd>{/if}
					</div>
				{/each}
			</dl>
			{#if shownPrevious}
				<p class="muted small after">
					{#if previousError && !busy}
						The previous run couldn’t be loaded ({previousError}), so no changes are shown.
					{:else}
						Changes are against the previous run, <a href="?tab=river&run={encodeURIComponent(shownPrevious.id)}">{name(shownPrevious)}</a>.
					{/if}
				</p>
			{/if}
		</LoadState>
		</div>
		{#if shown}
			<ReserveStrip
				id={RIVER_STRIP_ANCHOR}
				compliance={shown.run.summary.ewrCompliance}
				forecastFrom={shown.run.summary.forecast?.from ?? null}
				{ruleTable}
				daily={shown.run.summary.catchment.outletEwr}
			/>
		{/if}
		</div>
		{#if shown}
			<div class="cols">
				<div class="flow-cell" id="res-ewr">
					<Lazy load={loadFlowVsReserve}>
						{#snippet children(FlowVsReserve)}
							<FlowVsReserve projectId={projectId} runId={shown!.run.id} refs={shown!.series} forecastFrom={shown!.run.summary.forecast?.from ?? null} height={flowH} units pannable {ruleTable} daily={shown!.run.summary.catchment.outletEwr} />
						{/snippet}
					</Lazy>
				</div>
				<section class="panel years" id="res-reserve-years" aria-labelledby="years-h">
					<h2 id="years-h">{yearsWords.heading}</h2>
					<Lazy load={loadReserveYears}>
						{#snippet children(ReserveYearsChart)}
							<ReserveYearsChart
								runs={[{ name: name(shown!.run), projectId, runId: shown!.run.id, colour: 'var(--series-2)', forecastFrom: shown!.run.summary.forecast?.from ?? null }]}
								minHeight={240}
								below={yearsWords.below}
								daily={dailyEwrName(summary?.catchment.outletEwr)}
							/>
						{/snippet}
					</Lazy>
				</section>
			</div>
		{/if}
	</div>

	{#if shown && summary}
		{@const shownRun = shown.run}
		{@const runSeries = shown.series}
		<!-- The findings are the page's own sections, h2 as the flow chart and the water-year bars are: as h3s a screen
		     reader's outline put them under the bars' heading. Keyed on the run: their own state (the EWR grid's
		     focused cell and site, Reserve compliance's site and Show all, the water account's year) is the run's, and
		     starts afresh with the next run's record. -->
		{#key shownRun.id}
		<div class="panels findings">
			<!-- The months met, by the daily EWR in use (engine 1.116.0) or the Reserve rule tables, a switch apart. -->
			<div class="panel" id="res-reserve">
				<ReserveMonths {projectId} runId={shownRun.id} {summary} judge={monthsShown} onjudge={(j) => (monthsPick = j)} stub={reserveStub} />
			</div>
			<div class="panel" id="res-ewr-grid">
				{#if summary.ewrCompliance}
					<EwrHeatmap compliance={summary.ewrCompliance} headlineNote={heatmapHeadlineNote(judged?.site ?? null, headline, summary.catchment.outletEwr)} daily={dailyEwrName(summary.catchment.outletEwr)} title={EWR_MONTHS_HEADING} headingLevel={2} />
				{:else}
					<h2>{EWR_MONTHS_HEADING}</h2>
					<p class="muted">This run was made before the monthly EWR compliance grid existed. Run the model again to see it.</p>
				{/if}
				<!-- The volume side of compliance, per site and water year (the water account's tail until issue #175). -->
				<EwrRequiredMet assurance={summary.supplyAssurance} headingLevel={3} />
			</div>
			<!-- Each unit against the EWR required at it, on the map (folded until asked for, `ewrMap=1`). -->
			<EwrUnitMap {projectId} runId={shownRun.id} {summary} />
			<!-- The last finding, straight after the EWR by month: it sat below the three tools until issue #465. -->
			<div class="panel" id="res-water-account">
				<WaterAccountPanel assurance={summary.supplyAssurance} engineVersion={shownRun.engineVersion} balanceHref="{runHref(shownRun.id)}#res-water-balance" headingLevel={2} />
			</div>
		</div>
		{/key}
		<!-- The run-it-yourself tools, under the menu's name for them (issue #465). Each is one row (name, purpose, ⓘ,
		     Run) until it has a result or an editor opens its form (common/ToolRow). Inert (and dimmed) while another
		     run's record loads: they are the run on screen's, so a Run there would start a job on a run the header no
		     longer names. Kept in place rather than hidden, so the page keeps its height under a reader scrolled down. -->
		<section class="tools" aria-labelledby="river-tools-h" inert={busy}>
			<h2 id="river-tools-h">How sure, and what if</h2>
			<div class="panels">
				<!-- The uncertainty bands (issue #4 phase 9) qualify the EWR and Reserve findings above, and after
				     them the sensitivity runs (CR-21): the same question for the inputs the record can't settle. A card
				     each since issue #521 § 14, so each card's actions are its own. -->
				<div class="panel" id="res-uncertainty">
					{#key shownRun.id}
						<UncertaintyPanel {projectId} runId={shownRun.id} runEngineVersion={shownRun.engineVersion} canEdit={canEdit} />
					{/key}
				</div>
				<div class="panel" id="res-sensitivity">
					{#key shownRun.id}
						<SensitivityPanel {projectId} runId={shownRun.id} />
					{/key}
				</div>
				<div class="panel" id="res-outcomes">
					{#key shownRun.id}
						<OutcomeMatrixPanel
							{projectId}
							run={shownRun}
							hasNaturalFlow={runSeries.some((r) => r.nodeId === null && r.key === 'natural_flow')}
							outcomes={project.settings.outcomes}
							nodes={editor.model.nodes}
							ewrRules={project.settings.ewrRules}
							daily={summary?.catchment.outletEwr}
							{onProjectChange}
							onview={(v) => (matrixShare = v)}
							bind:this={matrixPanel}
							canEdit={canEdit}
						/>
					{/key}
				</div>
				<!-- Reads the outcome matrix's sweep (shared through onview, not looked up again); its Run… opens the matrix's form. -->
				<div class="panel" id="res-irrigation">
					{#key shownRun.id}
						<IrrigationSupportPanel
							source={matrixShare}
							plantedHa={plantedHaOf(shownRun.model)}
							fullAllocation={shownRun.settings?.allocationMode === 'fullAllocation'}
							canEdit={canEdit}
							onRun={() => matrixPanel?.open()}
						/>
					{/key}
				</div>
				<div class="panel" id="res-outlook">
					{#key shownRun.id}
						<OutlookPanel {projectId} run={shownRun} outlook={project.settings.outlook} canEdit={canEdit} droughtRestriction={project.settings.droughtRestriction ?? null} daily={summary?.catchment.outletEwr} {onProjectChange} />
					{/key}
				</div>
			</div>
		</section>
	{/if}
	</div>
	</SectionNav>
{/if}

<style>
	.river-context {
		display: contents;
	}
	.river-context .lbl {
		color: var(--text);
	}
	.empty {
		max-width: 44rem;
	}
	.empty h2 {
		margin-top: 0;
		font-size: 1.05rem;
	}
	.judged {
		margin: 0 0 0.75rem;
	}
	.scenario-note {
		margin: 0 0 0.75rem;
	}
	.scenario-note a + a {
		margin-left: 0.75rem;
	}
	.judged .fell-back {
		display: block;
		color: var(--warning);
	}
	.river-body {
		container: river-body / inline-size;
	}
	.first {
		display: grid;
		gap: 1rem;
		margin-bottom: 1rem;
	}
	.top {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 1rem;
		align-items: start;
	}
	.tiles {
		min-width: 0;
	}
	/* Two tiles side by side, at every width. */
	.kpis {
		grid-template-columns: repeat(2, minmax(0, 1fr));
		margin-bottom: 0.4rem;
	}
	@media (max-width: 760px) {
		.kpis {
			gap: 0.5rem;
		}
	}
	.stat dt {
		display: flex;
		align-items: center;
		gap: 0.25rem;
	}
	.stat {
		padding: 0.75rem 0.95rem;
	}
	.stat dd.value {
		font-size: 1.6rem;
		line-height: 1.2;
		margin: 0.1rem 0;
	}
	.stat dd.sub {
		font-size: var(--font-xs);
		font-weight: 400;
		color: var(--text-muted);
		margin-top: 0.15rem;
	}
	.stat dd.none {
		color: var(--text-muted);
	}
	.stat.flagged {
		border-color: color-mix(in srgb, var(--warning) 55%, var(--border));
		box-shadow: inset 3px 0 0 var(--warning);
	}
	.after {
		margin: 0;
	}
	.cols {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 1rem;
		align-items: start;
	}
	.flow-cell {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.flow-cell :global(.flow) {
		margin-bottom: 0;
	}
	.years {
		display: flex;
		flex-direction: column;
		min-width: 0;
		margin: 0;
	}
	.years h2 {
		margin: 0 0 0.4rem;
		font-size: 1.05rem;
	}
	/* The page is the one scroll: the water-year table (Show as a table) grows with its rows instead of
	   scrolling in its 18rem box. */
	.years :global(div.table-wrap) {
		max-height: none;
	}
	/* Wide: the bars beside the chart, as tall as it (the grid row stretches them; their plot takes what
	   is left). Opening their table makes the row taller; the chart keeps its height at the row's top. */
	/* From the column's width, not the window's: beside the side index the column is 13rem narrower (issue #462).
	   56rem is the column a 1100 px window gave it before (240 px sidebar, gutters, scrollbar). */
	@container river-body (min-width: 56rem) {
		/* The tiles beside the reserve strip, half the column each, both as tall as the taller. */
		.top.with-strip {
			grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
			align-items: stretch;
		}
		.cols {
			grid-template-columns: minmax(0, 1fr) clamp(300px, 36cqi, 400px);
			align-items: stretch;
		}
		.flow-cell {
			align-self: start;
		}
	}
	/* The panels moved from Runs & results, full width: Reserve compliance's tables and the EWR grid need it. */
	.panels > .panel {
		min-width: 0;
	}
	/* The findings' headings are h2 (the page's sections), sized as the charts' above them. */
	.findings :global(h2) {
		font-size: 1.05rem;
	}
	/* Nor do the panels' tables scroll in a box of their own (the app's 70vh cap, the EWR grid's): they
	   grow with the page and scroll only sideways when they are wide. Long ones fold instead
	   (Reserve compliance's month by month shows its first rows, then Show all). */
	.panels :global(div.table-wrap) {
		max-height: none;
	}
	.tools h2 {
		margin: 1.5rem 0 0.75rem;
		font-size: 1.05rem;
	}
	/* Another run's record is loading: the page on screen is the run before's (aria-busy). The tools can't be used
	   meanwhile (inert), and look it; the rest stays readable, so a quick swap doesn't flash the page. */
	.river-body[aria-busy='true'] {
		cursor: progress;
	}
	/* Only the controls dim (an inactive control is exempt from WCAG 1.4.3); the text keeps its full contrast. */
	.tools[inert] :global(:is(button, input, select, textarea, .btn)) {
		opacity: 0.55;
	}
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
</style>
