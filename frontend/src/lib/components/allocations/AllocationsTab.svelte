<script lang="ts">
	import { isScenarioRun } from '#lib/components/runs/scenarioRun.js';
	import { runPickName } from '#lib/components/compare/picker.js';
	// Allocations (?tab=allocations, WP-3.10, issue #17 option A, docs/ui.md
	// § Allocations): a run's modelled use against the registered volumes.
	// The section header counts the volumes and the units above registered and
	// carries the run picker (`run=`), Download CSV and, for editors, Import
	// (`import=1`) and + Add volume (`volume=new`; Change is `volume=<id>`),
	// each a side sheet. Under it a list of each unit and water source, the
	// ones to look into first (above registered, then use with nothing
	// registered), beside the picked unit's water years and its registered
	// volumes (`unit=`). The page flows in the window's one scroll: each long
	// list shows its first few (the ones that matter most) with a "Show all"
	// that opens the rest in place, and nothing scrolls inside a card. Under
	// them, "On the map" (issue #510, AllocationUseMap; `map=1`): each unit's
	// area shaded by its band of use, irrigated area or dam capacity ÷
	// registered, its code loaded when opened,
	// and offered only where the per-unit comparison is (never to a viewer
	// who sees totals). Below:
	// every registered volume with its source file and the imported files;
	// then "Registered against the run, per hydrological unit"
	// (AllocationUnitTotals): each unit's irrigated area, water use and dam
	// against the run, the first few until "Show all", with the catchment's
	// totals; then the over/under-use chart (UsePlot, shared with the evidence
	// report; its first ten rows until "Show all"), and every unit's water
	// years (the WUA manager's cross-unit view), that table folded whole
	// behind "Show all units' water years" since issue #175: it is the picked
	// unit's table for every unit, so the page leads with the one.
	// Between the comparison and the volumes: "Registered users by hydrological
	// unit" (AllocationRegisteredUsers, the operator's table: one row per
	// registered user per farm, each unit's subtotal, the catchment total; no run
	// needed), then "On the map", which shades the units by those subtotals with
	// no run, or against the run when there is one to compare. Editors load and
	// remove invented demo users from the table's panel (315).
	// Viewers never see holder names (decision D3; the API leaves them out, RLS
	// enforces it), and see each volume only when an owner allows it (162):
	// otherwise totals per water source (AllocationTotals). Owners switch that
	// here, under "What viewers see". Beside it, the comparison band
	// (settings.allocationTolerance, issue #521, moved here from Settings → EWR)
	// with the baseline's allocation mode (always compare only): editors save it
	// with its own Save, the same settings PATCH the Settings save bar sends, and
	// the page's settings draft takes the change in (onProjectChange). Farmers
	// never reach the workspace.
	import { confirmDialog } from '#lib/components/common/confirm.svelte.js';
	import { focusAfterRemove } from '#lib/a11y/focusAfterRemove.js';
	import { tick, untrack } from 'svelte';
	import { hashId, focusAnchor, holdAnchor } from '#lib/help/anchor.js';
	import { guardedGoto } from '#lib/nav/leaveGuard.js';
	import { settleSelect } from '#lib/nav/runPick.js';
	import { page } from '$app/state';
	import type { AllocationComparison, AllocationMode } from '@water-management/engine';
	import { api, type Allocation, type AllocationCapYears, type AllocationList, type Project, type RunMeta } from '#lib/api/index.js';
	import { ALLOCATION_MODE_LABEL, type ProjectSettings } from '@water-management/engine';
	import NumberInput from '#lib/components/common/NumberInput.svelte';
	import FieldHistoryLine from '#lib/components/history/FieldHistoryLine.svelte';
	import LoadState from '#lib/components/common/LoadState.svelte';
	import { foldList } from '#lib/components/common/fold.js';
	import { fillHeader } from '#lib/components/workspace/headerSlot.svelte.js';
	import { fmtDate, fmtNum } from '#lib/format/number.js';
	import { projectToday } from '#lib/components/projects/freshness.js';
	import { withoutParam, withParam } from '#lib/workspace/overlays.js';
	import AllocationForm from './AllocationForm.svelte';
	import HelpTip from '#lib/components/help/HelpTip.svelte';
	import AllocationImport from './AllocationImport.svelte';
	import AllocationTotals from './AllocationTotals.svelte';
	import AllocationRegisteredUsers from './AllocationRegisteredUsers.svelte';
	import AllocationUnitTotals from './AllocationUnitTotals.svelte';
	import AllocationUseMap from './AllocationUseMap.svelte';
	import type { AllocationComparisonTotals } from '#lib/api/index.js';
	import UsePlot from './UsePlot.svelte';
	import YearTable from './YearTable.svelte';
	import { comparisonUseRows } from './usePlot';
	import { registeredUsers, unitSubtotals } from './registeredUsers';
	import {
		allocationsContext,
		AUTHORISATION_LABEL,
		capYearsText,
		comparisonRows,
		conditionsSummary,
		emptyBandNote,
		foldYears,
		MODE_NOTE,
		pickUnit,
		PURPOSE_LABEL,
		rowsInListOrder,
		shortHash,
		SOURCE_LABEL,
		storageSentence,
		areaHa,
		unitRows,
		unitStatusText,
		volumeCell,
		VIEWER_UNITS_NOTE,
		waterYearLabel,
		bandText
	} from './allocations';

	let {
		projectId,
		runs,
		canEdit,
		isOwner = false,
		settings = null,
		timeZone,
		onProjectChange
	}: {
		projectId: string;
		runs: RunMeta[] | null;
		canEdit: boolean;
		isOwner?: boolean;
		/** The saved settings, for the comparison band (none: the band card waits). */
		settings?: Pick<ProjectSettings, 'allocationTolerance'> | null;
		/** The project's IANA zone (058): "in force today" is the project's day, as the API's totals and comparison count it. */
		timeZone?: string;
		/** The saved project after the band's save, so the page (and its settings draft) takes it in. */
		onProjectChange?: (p: Project) => void;
	} = $props();

	const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
	const runList = $derived(runs ?? []);
	const url = $derived(page.url);

	// --- the registered volumes ---
	let data = $state<AllocationList | null>(null);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let notice = $state<string | null>(null);
	/** A delete, an import's removal or the viewers' switch that failed: an error, not a notice (the last action's outcome either way). */
	let actionError = $state<string | null>(null);
	function failed(err: unknown) {
		notice = null;
		actionError = msg(err);
	}
	/**
	 * The next action starts (an import or a volume sheet opened, a delete, a removed import, the
	 * viewers' switch, the band typed or saved): the last one's outcome goes, its success notice, its
	 * error and the band's Saved alike, so a notice never stays to read as this action's (issue #670).
	 */
	function startAction() {
		notice = null;
		actionError = null;
		bandStatus = null;
	}
	async function load() {
		loading = true;
		error = null;
		try {
			data = await api.allocations.list(projectId);
		} catch (e) {
			error = msg(e);
		} finally {
			loading = false;
		}
	}
	$effect(() => {
		void projectId;
		untrack(load);
	});
	// A link to the comparison band (Settings' Find a setting, `#alloc-band`): the card draws once the
	// volumes are in, after the browser's own jump found nothing, so land on it then, hold it while the
	// page settles, and focus its heading (as Settings and EWR do for theirs).
	let bandLanded = false;
	$effect(() => {
		if (!data || bandLanded) return;
		bandLanded = true;
		if (untrack(() => hashId(page.url.hash)) !== 'alloc-band') return;
		let release = () => {};
		tick().then(() => {
			const el = document.getElementById('alloc-band');
			if (!el) return;
			release = holdAnchor(el);
			const heading = el.querySelector<HTMLElement>('h2');
			if (heading) {
				if (!heading.hasAttribute('tabindex')) heading.tabIndex = -1;
				focusAnchor(heading);
			}
		});
		return () => release();
	});
	const sourceById = $derived(new Map((data?.sources ?? []).map((s) => [s.id, s])));
	/** The files imported: the demo users (315) are listed with their notice and Remove demo users, not as a file. */
	const importedFiles = $derived((data?.sources ?? []).filter((s) => s.kind !== 'demo'));
	const unmatchedCount = $derived(data?.allocations.filter((a) => a.nodeId === null).length ?? 0);
	/** Bumped on every change so the comparison reloads. */
	let version = $state(0);
	async function changed(message?: string) {
		actionError = null;
		// A change with nothing to say (a volume saved or deleted) leaves no older notice behind either.
		notice = message ?? null;
		await load();
		version++;
	}

	// --- which run: `run=`, else the published run (what members and farmers see), else the latest ---
	const defaultRun = $derived(runList.find((r) => r.published && !isScenarioRun(r)) ?? runList[0] ?? null);
	const runParam = $derived(url.searchParams.get('run'));
	const named = $derived(runParam ? (runList.find((r) => r.id === runParam) ?? null) : null);
	/** `run=` names a run that isn't in the list (deleted since): the default is shown, and said. */
	const gone = $derived(!!runParam && !!runs && !named);
	const run = $derived(named ?? defaultRun);
	// A scenario's run names its scenario (runPickName), as the other pages' run pickers do.
	const runLabel = (r: RunMeta) => `${runPickName(r)} · ${fmtDate(r.createdAt, true)}${r.published ? ' · published' : ''}`;
	// A pick the leave guard stops (Stay) puts the menu back on the run still shown (nav/runPick.ts).
	function pickRun(select: HTMLSelectElement) {
		void settleSelect(select, guardedGoto(withParam(url, 'run', select.value), { reset: false }), () => run?.id);
	}

	// --- the comparison for that run ---
	let comparison = $state.raw<AllocationComparison | null>(null);
	/** A viewer who can't read each volume (162, D3): the run's use summed per water source and year. */
	let yearTotals = $state.raw<AllocationComparisonTotals | null>(null);
	let yearTotalsWithheld = $state(false);
	/** What the compared run's allocation mode did to its use (engine ≥ 1.18.0). */
	let runMode = $state<AllocationMode>('none');
	/** A cap run's water years per unit and source (engine ≥ 1.18.0; the days the limit bound from 1.40.0). */
	let capYears = $state.raw<AllocationCapYears[]>([]);
	/** The run has a forecast tail: the cap's counts (from its summary) include its forecast days, the comparison doesn't. */
	let capForecast = $state(false);
	let cLoading = $state(false);
	let cError = $state<string | null>(null);
	let wanted = '';
	/** Forget what the page shows for another run: the page names the run picked, so its figures mustn't stay under that name while it loads (or once it failed). */
	function clearComparison() {
		comparison = null;
		yearTotals = null;
		yearTotalsWithheld = false;
		runMode = 'none';
		capYears = [];
		capForecast = false;
	}
	async function loadComparison(id: string) {
		// The same run again (a volume or the band changed) keeps its figures on screen until the new ones land.
		if (id !== wanted) clearComparison();
		wanted = id;
		cLoading = true;
		cError = null;
		try {
			const r = await api.allocations.compare(projectId, id);
			if (wanted === id) {
				comparison = r.comparison;
				yearTotals = r.totals ?? null;
				yearTotalsWithheld = r.totalsWithheld === 'allocation_mode';
				runMode = r.run.allocationMode ?? 'none';
				capYears = r.capYears ?? [];
				capForecast = !!r.run.forecastFrom;
			}
		} catch (e) {
			if (wanted === id) {
				clearComparison();
				cError = msg(e);
			}
		} finally {
			if (wanted === id) cLoading = false;
		}
	}
	$effect(() => {
		// Reload when the run changes or the allocations do.
		void version;
		const id = run?.id;
		if (id) untrack(() => loadComparison(id));
	});
	const rows = $derived(comparison ? comparisonRows(comparison) : []);
	const units = $derived(comparison ? unitRows(comparison) : []);

	// --- the picked unit (`unit=`), else the first on the list ---
	const unitParam = $derived(url.searchParams.get('unit'));
	const pickedId = $derived(pickUnit(units, unitParam));
	const pickedName = $derived(units.find((u) => u.nodeId === pickedId)?.name ?? '');
	/** `unit=` names a unit that isn't on this run's list (removed since, or not in this run): the first is shown, and said, as `gone` for a run. */
	const unitGone = $derived(!!unitParam && !!comparison && units.length > 0 && unitParam !== pickedId);
	const pickedYears = $derived(rows.filter((r) => r.nodeId === pickedId));
	const pickedStorage = $derived(comparison?.nodes.find((n) => n.nodeId === pickedId)?.storage ?? null);
	// The dam against its registered storage (s21b), in words (issue #72).
	const storageLine = $derived(pickedStorage && comparison ? storageSentence(pickedStorage, comparison.tolerance) : null);
	const pickedCap = $derived(capYears.filter((c) => c.nodeId === pickedId));
	const pickedVolumes = $derived(data?.allocations.filter((a) => a.nodeId === pickedId) ?? []);
	const tally = $derived.by(() => {
		const n = (s: string) => units.filter((u) => u.status === s).length;
		return [
			[n('over'), 'above registered'],
			[n('unregistered'), 'with no registered volume']
		]
			.filter(([k]) => k)
			.map(([k, w]) => `${k} ${w}`)
			.join(' · ');
	});

	// --- the page flows in the window's one scroll; each long list shows its first few until "Show all" (ui-playbook § 2) ---
	let pageW = $state(0);
	// The same width as the container query that sets the two columns (56rem at 14 px).
	const side = $derived(pageW >= 784);
	// Beside the picked unit, five rows sit about level with it and leave the Registered volumes card's top edge
	// inside a 1440 × 960 window; stacked, six keep the unit near the first screen.
	const UNIT_CAP = $derived(side ? 5 : 6);
	const VOL_CAP = 8;
	const YEAR_CAP = 6;
	// Every unit's water years stay folded away until asked for (issue #175): none shown, as foldList with no cap.
	const ROW_CAP = 0;
	let unitsAll = $state(false);
	let volsAll = $state(false);
	let yearsAll = $state(false);
	let rowsAll = $state(false);
	// A shared `unit=` link keeps its row shown under the fold (both its sources).
	const unitFold = $derived(foldList(units, (u) => u.nodeId, pickedId, unitsAll, UNIT_CAP));
	// The volumes in the API's order (unmatched first); folding one away isn't worth a button, as foldList.
	const volFold = $derived.by(() => {
		const all = data?.allocations ?? [];
		const shown = volsAll || all.length <= VOL_CAP + 1 ? all : all.slice(0, VOL_CAP);
		return { shown, hidden: all.length - shown.length };
	});
	const yearFold = $derived(foldYears(pickedYears, yearsAll, YEAR_CAP));
	const listRows = $derived(rowsInListOrder(rows, units));
	const rowFold = $derived(foldList(listRows, (r) => r.nodeId, null, rowsAll, ROW_CAP));
	/** The picked unit's bars: modelled use against the registered volume, on one scale. */
	const barScale = $derived(Math.max(1, ...yearFold.shown.map((r) => Math.max(r.year.modelledM3, r.year.registeredM3))));
	// The over/under-use chart: every unit and source with a registered volume, in the list's order, the first
	// CHART_CAP until "Show all"; the axis is the whole chart's, so opening it doesn't rescale the marks shown.
	const CHART_CAP = 10;
	let chartAll = $state(false);
	const use = $derived(comparison ? comparisonUseRows(comparison, units) : null);
	const chartFold = $derived(use ? foldList(use.rows, (r) => r.key, null, chartAll, CHART_CAP) : { shown: [], hidden: 0 });
	const bothSources = $derived(new Set(pickedYears.map((r) => r.source)).size > 1);

	let detailEl: HTMLElement | undefined = $state();
	function choose(e: MouseEvent, id: string) {
		if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		void guardedGoto(withParam(url, 'unit', id), { reset: false }).then(() => {
			// Stacked, the detail is under the list; beside an opened list read far down, it has scrolled away above.
			if (detailEl && (!side || detailEl.getBoundingClientRect().top < 0)) detailEl.scrollIntoView({ block: 'start' });
		});
	}

	// --- the map of the units shaded by band (issue #510): `map=1`; a unit picked there opens its comparison above ---
	const mapOpen = $derived(url.searchParams.get('map') === '1');
	function pickFromMap(id: string) {
		void guardedGoto(withParam(url, 'unit', id), { reset: false }).then(() => detailEl?.scrollIntoView({ block: 'start' }));
	}
	// A unit picked while the map shades what is registered: its registered users in the table above.
	let usersFocus = $state<{ id: string; at: number } | null>(null);
	const pickRegistered = (id: string) => (usersFocus = { id, at: Date.now() });

	// --- what is registered per unit, in force today: the map's run-free shading (the Registered users table's subtotals) ---
	const registeredByUnit = $derived(
		data && !data.unitsHidden ? { units: data.nodes, subtotals: unitSubtotals(registeredUsers(data.allocations, data.nodes, projectToday(timeZone), data.canSeeHolders)) } : null
	);

	// --- the sheets: add or change a volume (`volume=new|<id>`), import (`import=1`); editors only ---
	const volumeParam = $derived(url.searchParams.get('volume'));
	const editing = $derived(volumeParam && volumeParam !== 'new' ? (data?.allocations.find((a) => a.id === volumeParam) ?? null) : null);
	let formOpen = $state(false);
	$effect(() => {
		formOpen = canEdit && !!data && (volumeParam === 'new' || !!editing);
	});
	// Opening a sheet is the next action: the last one's notice goes (issue #670).
	$effect(() => {
		if (formOpen || importOpen) untrack(startAction);
	});
	$effect(() => {
		// Closed (Save, Cancel, Esc, the ✕): drop `volume` in place, so Back goes to where it was opened from.
		if (!formOpen && data && untrack(() => volumeParam)) void guardedGoto(withoutParam(url, 'volume'), { replace: true, reset: false });
	});
	const importParam = $derived(url.searchParams.get('import'));
	let importOpen = $state(false);
	$effect(() => {
		importOpen = canEdit && importParam === '1';
	});
	$effect(() => {
		if (!importOpen && untrack(() => importParam)) void guardedGoto(withoutParam(url, 'import'), { replace: true, reset: false });
	});
	const openSheet = (name: string, value: string) => guardedGoto(withParam(url, name, value), { reset: false });

	// Where a Delete sits: the Registered volumes table or the picked unit's volumes. After the delete the same list's
	// next Delete takes the focus, else its heading (ui-playbook § "A delete puts the focus on what took the row's place").
	const DELETE_IN = {
		table: { selector: '#alloc-vol-table button[data-alloc-delete]', fallback: 'alloc-list-h' },
		unit: { selector: '#alloc-unit-vols button[data-alloc-delete]', fallback: 'alloc-unit-h' }
	} as const;
	async function remove(a: Allocation, from: keyof typeof DELETE_IN) {
		const { selector, fallback } = DELETE_IN[from];
		const at = [...document.querySelectorAll<HTMLElement>(selector)].findIndex((b) => b.dataset.allocDelete === a.id);
		const ok = await confirmDialog({
			title: a.waterUse === '21b' ? 'Delete this registered storage?' : 'Delete this registered volume?',
			message: `Delete the registered ${a.waterUse === '21b' ? 'storage' : 'volume'} ${a.registrationNo || ''} (${a.waterUse === '21b' ? `${fmtNum(a.storageM3)} m³` : `${fmtNum(a.volumeM3PerYear)} m³/a`})?`,
			confirmLabel: 'Delete',
			danger: true
		});
		if (!ok) return;
		startAction();
		try {
			await api.allocations.remove(projectId, a.id);
			await changed();
			await focusAfterRemove(at, selector, fallback);
		} catch (err) {
			failed(err);
		}
	}

	async function undoImport(id: string, fileName: string, n: number) {
		const at = [...document.querySelectorAll<HTMLElement>('#alloc-sources button[data-source-remove]')].findIndex((b) => b.dataset.sourceRemove === id);
		const ok = await confirmDialog({
			title: 'Remove this import?',
			message: `Remove the import of ${fileName} and its ${n} registered volume${n === 1 ? '' : 's'}?`,
			confirmLabel: 'Remove import',
			danger: true
		});
		if (!ok) return;
		startAction();
		try {
			await api.allocations.removeSource(projectId, id);
			await changed(`Removed the import of ${fileName}.`);
			await focusAfterRemove(at, '#alloc-sources button[data-source-remove]', 'alloc-list-h');
		} catch (err) {
			failed(err);
		}
	}

	// --- whether viewers read each registered volume (162, D3): owners ---
	// --- the comparison band (settings.allocationTolerance, issue #521): typed here, saved with its own Save ---
	const savedBand = $derived(settings?.allocationTolerance ?? 0.1);
	let bandTyped = $state<number | null>(null);
	const band = $derived(bandTyped ?? savedBand);
	const bandDirty = $derived(bandTyped !== null && bandTyped !== savedBand);
	let bandSaving = $state(false);
	let bandStatus = $state<{ ok: boolean; text: string } | null>(null);
	/**
	 * The band field changed: a number is the band typed; an empty field (null) isn't a band, so the
	 * saved one stays (the field shows it again on blur) and the card says so (issue #670).
	 */
	function typeBand(v: number | null) {
		startAction();
		bandTyped = v;
		if (v === null) bandStatus = { ok: true, text: emptyBandNote(savedBand) };
	}
	async function saveBand() {
		if (!bandDirty || bandSaving) return;
		const sent = bandTyped!;
		bandSaving = true;
		startAction();
		try {
			const p = await api.projects.update(projectId, { settings: { allocationTolerance: sent } });
			onProjectChange?.(p);
			if (bandTyped === sent) bandTyped = null;
			bandStatus = { ok: true, text: 'Saved. The comparison reads with the new band.' };
			version++;
		} catch (err) {
			bandStatus = { ok: false, text: msg(err) };
		} finally {
			bandSaving = false;
		}
	}

	let unitsSaving = $state(false);
	async function setViewerUnits(box: HTMLInputElement) {
		const on = box.checked;
		startAction();
		unitsSaving = true;
		try {
			await api.allocations.setViewerUnits(projectId, on);
			await changed(on ? 'Viewers now see each farm’s registered volumes.' : 'Viewers now see registered volumes as totals only.');
		} catch (err) {
			// Not saved: the box goes back to what is saved (its `checked` is one-way, and the saved value didn't change, so nothing redraws it).
			box.checked = data?.viewerUnits ?? !on;
			failed(err);
		} finally {
			unitsSaving = false;
		}
	}

	const validity = (a: Allocation) =>
		a.validFrom || a.validTo ? `${a.validFrom ? fmtDate(a.validFrom) : '…'} – ${a.validTo ? fmtDate(a.validTo) : '…'}` : 'open';

	$effect(() => fillHeader({ context: headerContext, actions: headerActions }));
</script>

{#snippet headerContext()}
	<span data-testid="allocations-summary"
		>{data ? (data.unitsHidden ? 'Registered volumes as totals per water source' : allocationsContext(data.allocations.length, unmatchedCount, comparison ? units : null)) : ''}</span
	>
{/snippet}
{#snippet headerActions()}
	{#if runList.length > 1 && run}
		<label class="run-pick">
			<span class="visually-hidden">Run compared</span>
			<select value={run.id} onchange={(e) => pickRun(e.currentTarget)}>
				{#each runList as r (r.id)}<option value={r.id}>{runLabel(r)}</option>{/each}
			</select>
		</label>
	{/if}
	{#if data?.allocations.length}<a class="btn" href={api.allocations.exportUrl(projectId)} download>Download CSV</a>{/if}
	{#if canEdit}
		<a class="btn" href={withParam(url, 'import', '1')} data-sveltekit-reset="false">Import</a>
		<a class="btn" href={withParam(url, 'volume', 'new')} data-sveltekit-reset="false">+ Add volume</a>
	{/if}
{/snippet}

<!-- Busy while the volumes or the run's comparison are loading: the comparison renders above the rest of the page
     and moves it down when it lands, so assistive tech and the e2e helper (support/allocations.ts) wait for it. -->
<div class="allocations" bind:clientWidth={pageW} aria-busy={loading || cLoading} data-testid="allocations-page">
	{#if gone}<p class="alert alert-info" role="note">That run no longer exists, so this compares the {defaultRun?.published ? 'published' : 'newest'} run.</p>{/if}
	{#if unitGone && !data?.unitsHidden}<p class="alert alert-info" role="note">That hydrological unit isn’t in this run, so this shows {pickedName}.</p>{/if}
	{#if notice}<p class="alert alert-info slim" role="status">{notice}</p>{/if}
	{#if actionError}<p class="alert alert-error slim" role="alert">{actionError}</p>{/if}

	{#if data?.unitsHidden}
		<AllocationTotals totals={data.totals} years={yearTotals} yearsWithheld={yearTotalsWithheld} runLabel={run ? run.label || 'Untitled run' : null} loading={cLoading} error={cError} retry={run ? () => loadComparison(run.id) : undefined} />
	{:else}
	{#if !run}
		<section class="panel" aria-labelledby="alloc-compare-h" data-testid="allocation-compare">
			<h2 id="alloc-compare-h">Modelled use vs registered volume <HelpTip key="registered-vs-modelled" /></h2>
			<p class="muted">Run the model to compare its use with the registered volumes.</p>
		</section>
	{:else}
		<div class="compare" data-testid="allocation-compare">
			<p class="muted intro">
				Run “{run.label || 'Untitled run'}”{run.published ? ' (published)' : ''}: the model’s abstraction per water year (October–September) next to the volume
				registered for it. Modelled use is <strong>modelled, not metered</strong>, and a registered volume can be incomplete, so a difference is something to look into,
				not a finding about anyone’s use.
			</p>
			<LoadState loading={cLoading && !comparison} error={cError} retry={() => run && loadComparison(run.id)}>
				{#if comparison}
					{#if MODE_NOTE[runMode]}<p class="alert alert-info slim" data-testid="allocation-mode-note">{MODE_NOTE[runMode]}</p>{/if}
					{#if comparison.unmatchedAllocationIds.length}
						<p class="alert alert-info slim">
							{comparison.unmatchedAllocationIds.length} registered volume{comparison.unmatchedAllocationIds.length === 1 ? ' is' : 's are'} not matched to a hydrological unit yet,
							so {comparison.unmatchedAllocationIds.length === 1 ? 'it is' : 'they are'} not counted.{canEdit ? ' Change a volume to match it.' : ''}
						</p>
					{/if}
					{#if comparison.notInRunAllocationIds.length}
						<p class="alert alert-info slim">
							{comparison.notInRunAllocationIds.length} registered volume{comparison.notInRunAllocationIds.length === 1 ? ' belongs' : 's belong'} to a hydrological unit this run
							doesn't have (added or removed since it ran).
						</p>
					{/if}
					{#if units.length}
						<div class="first">
							<section class="panel list-card" aria-labelledby="alloc-compare-h">
								<div class="panel-head">
									<h2 id="alloc-compare-h">Modelled use vs registered volume <HelpTip key="registered-vs-modelled" /></h2>
									<span class="muted small">Each hydrological unit and source, mean water year{tally ? ` · ${tally}` : ''}</span>
								</div>
								<ul class="units" id="alloc-units" aria-label="Hydrological units, the ones to look into first">
									{#each unitFold.shown as u (u.key)}
										<li class="unit st-{u.status}" class:picked={u.nodeId === pickedId} data-unit={u.nodeId} data-status={u.status}>
											<p class="unit-head">
												<a class="name" href={withParam(url, 'unit', u.nodeId)} aria-current={u.nodeId === pickedId ? 'true' : undefined} onclick={(e) => choose(e, u.nodeId)}>{u.name}</a>
												<span class="src">{SOURCE_LABEL[u.source]}</span>
											</p>
											<p class="figs">
												<span class="status status-{u.status}">{unitStatusText(u)}</span>
												{#if u.ratio !== null}<span class="ratio">{fmtNum(u.ratio * 100, 0)} %</span>{/if}
											</p>
											<p class="facts">
												{u.registeredM3 > 0 ? `Registered ${fmtNum(u.registeredM3)}` : 'Nothing registered'} · modelled {fmtNum(u.modelledM3)} m³{u.partOnly ? ' in the part year' : ' a year'}{u.atIntake ? ', taken at the intake' : ''}
											</p>
										</li>
									{/each}
								</ul>
								{#if unitsAll || unitFold.hidden}
									<button type="button" class="btn btn-sm more" aria-expanded={unitsAll} aria-controls="alloc-units" onclick={() => (unitsAll = !unitsAll)}>
										{unitsAll ? `Show the ${UNIT_CAP} to look into first` : `Show all ${fmtNum(units.length)} hydrological units and sources`}
									</button>
								{/if}
							</section>

							<section class="panel detail" aria-labelledby="alloc-unit-h" bind:this={detailEl} data-testid="allocation-unit">
								<div class="panel-head">
									<h2 id="alloc-unit-h">{pickedName}</h2>
									{#if pickedId}
										<p class="links small">
											<a href="?tab=network&node={encodeURIComponent(pickedId)}" aria-label="{pickedName} on the Network">On the Network</a>
											<a href="?tab=supply&unit={encodeURIComponent(pickedId)}" aria-label="{pickedName} in Hydrological units">Hydrological units</a>
										</p>
									{/if}
								</div>
								<div class="detail-body">
									<p class="small muted ycap" aria-hidden="true" data-testid="allocation-unit-bars-caption">Modelled use per water year (October–September), m³</p>
									<ul class="ybars" aria-hidden="true" data-testid="allocation-unit-bars">
										{#each yearFold.shown as r (r.key)}
											<li class="st-{r.year.status}">
												<span class="yl">{waterYearLabel(r.year.waterYear)}{bothSources ? ` · ${r.source === 'surface' ? 'surface' : 'ground'}` : ''}{r.year.partial ? ' (part)' : ''}</span>
												<span class="track">
													<span class="bar" style:width="{(100 * r.year.modelledM3) / barScale}%"></span>
													{#if r.year.registeredM3 > 0}<span class="tick" style:left="{(100 * r.year.registeredM3) / barScale}%"></span>{/if}
												</span>
												<span class="yv">{fmtNum(r.year.modelledM3)} m³</span>
											</li>
										{/each}
									</ul>
									<p class="small muted key" aria-hidden="true"><span class="kbar"></span>modelled use (modelled, not metered) <span class="ktick"></span>registered volume</p>
									<YearTable id="alloc-unit-years" rows={yearFold.shown} tolerance={comparison.tolerance} showName={false} caption="{pickedName}: modelled use against the registered volume per water source and water year" testid="allocation-unit-years" />
									{#if yearsAll || yearFold.folded}
										<button type="button" class="btn btn-sm more" aria-expanded={yearsAll} aria-controls="alloc-unit-years" onclick={() => (yearsAll = !yearsAll)}>
											{yearsAll ? `Show the latest ${YEAR_CAP} water years` : `Show all ${fmtNum(yearFold.years)} water years`}
										</button>
									{/if}
									<!-- Under the picked unit's years since issue #175 (it was under every unit's table, now folded away). -->
									<p class="hint muted" data-testid="allocation-band-note">
										“Within band” is within {bandText(comparison.tolerance)} of the registered volume. A part year compares the days the run covers with the
										registered volume prorated to them, and isn’t counted in the whole water years.
										<HelpTip key="allocation-band" />
									</p>
									{#if pickedCap.length}
										<div class="cap-years" data-testid="allocation-cap-years">
											{#each pickedCap as c (c.waterSource)}
												<p class="small">{#if pickedCap.length > 1 || bothSources}<strong>{SOURCE_LABEL[c.waterSource]}:</strong> {/if}{capYearsText(c, capForecast)}</p>
											{/each}
										</div>
									{/if}
									{#if storageLine}
										<p class="small storage" data-testid="allocation-storage">{storageLine}</p>
									{/if}
									<h3 class="sub-h">Registered volumes for this hydrological unit</h3>
									{#if pickedVolumes.length}
										<ul class="vols" id="alloc-unit-vols">
											{#each pickedVolumes as a (a.id)}
												<li>
													<span class="vol-main"
														><strong>{volumeCell(a)}</strong>{#if a.waterUse === '21b' && a.storageM3 !== null}: {fmtNum(a.storageM3)} m³{/if} · {SOURCE_LABEL[a.waterSource]} · {AUTHORISATION_LABEL[a.authorisation]}{#if a.irrigatedAreaHa !== null} · {areaHa(a.irrigatedAreaHa)} irrigated{/if}</span
													>
													<span class="small muted">
														{a.registrationNo || 'No registration number'}{data?.canSeeHolders && a.holder ? ` · ${a.holder}` : ''} · valid {validity(a)}
													</span>
													{#if canEdit}
														<span class="vol-actions">
															<button type="button" class="btn btn-sm btn-ghost" onclick={() => openSheet('volume', a.id)} aria-label="Change {a.registrationNo || 'this volume'}">Change</button>
															<button type="button" class="btn btn-sm btn-ghost" data-alloc-delete={a.id} onclick={() => remove(a, 'unit')} aria-label="Delete {a.registrationNo || 'this volume'}">Delete</button>
														</span>
													{/if}
												</li>
											{/each}
										</ul>
									{:else}
										<p class="muted small">None: the model abstracts here with no registered volume in force.</p>
									{/if}
								</div>
							</section>
						</div>
					{:else}
						<section class="panel" aria-labelledby="alloc-compare-h">
							<h2 id="alloc-compare-h">Modelled use vs registered volume <HelpTip key="registered-vs-modelled" /></h2>
							<p class="muted" data-testid="allocation-compare-empty">This run has no modelled abstraction and no registered volume to compare.</p>
						</section>
					{/if}
				{/if}
			</LoadState>
		</div>
	{/if}

	<!-- A viewer who reads only totals per water source (162) reads no row, so no table: AllocationTotals says what they see. -->
	{#if data && !data.unitsHidden}
		<AllocationRegisteredUsers {projectId} {data} {canEdit} {timeZone} focusUnit={usersFocus} onstart={startAction} onchanged={changed} onfailed={failed} />
	{/if}
	{#if registeredByUnit && (data?.allocations.length || (comparison && units.length))}
		<AllocationUseMap
			{projectId}
			comparison={comparison && units.length ? comparison : null}
			registered={registeredByUnit}
			open={mapOpen}
			picked={pickedId}
			onpick={pickFromMap}
			onpickRegistered={pickRegistered}
		/>
	{/if}

	<section class="panel" aria-labelledby="alloc-list-h">
		<div class="panel-head">
			<h2 id="alloc-list-h">Registered volumes <HelpTip key="registered-volume" label="About registered volumes" /></h2>
			{#if data && !data.canSeeHolders && data.allocations.length}<span class="muted small">Names of registered users are shown to editors only.</span>{/if}
		</div>
		<LoadState {loading} {error} retry={load}>
			{#if data}
				{#if data.allocations.length}
					<div class="table-wrap vol-wrap">
						<table class="data vol-table" id="alloc-vol-table" data-testid="allocation-list">
							<caption class="visually-hidden">Registered and licensed volumes</caption>
							<thead>
								<tr>
									<th scope="col">Hydrological unit or user<span class="sub">registration</span></th>
									{#if data.canSeeHolders}<th scope="col">Registered user</th>{/if}
									<th scope="col">Authorisation<span class="sub">purpose</span></th>
									<th scope="col" class="num">Volume (m³/a)<span class="sub">source</span></th>
									<th scope="col" class="num">Storage (m³)<span class="sub">irrigated area (ha)</span></th>
									<th scope="col">Valid<span class="sub">from</span></th>
									{#if canEdit}<th scope="col"><span class="visually-hidden">Actions</span></th>{/if}
								</tr>
							</thead>
							<tbody>
								{#each volFold.shown as a (a.id)}
									{@const src = a.sourceId ? sourceById.get(a.sourceId) : undefined}
									<tr class:flag={a.nodeId === null}>
										<th scope="row">{a.nodeName ?? 'Not matched'}<span class="sub">{a.registrationNo || '–'}</span></th>
										{#if data.canSeeHolders}<td data-label="Registered user">{a.holder ?? '–'}</td>{/if}
										<td data-label="Authorisation">{AUTHORISATION_LABEL[a.authorisation]}<span class="sub">{PURPOSE_LABEL[a.purpose]}</span></td>
										<td class="num" data-label="Volume (m³/a)">{a.waterUse === '21b' ? volumeCell(a) : fmtNum(a.volumeM3PerYear)}<span class="sub">{SOURCE_LABEL[a.waterSource]}</span></td>
										<td class="num" data-label="Storage (m³)" data-testid="allocation-storage-area"
											>{fmtNum(a.storageM3)}<span class="sub">{a.irrigatedAreaHa === null ? '–' : areaHa(a.irrigatedAreaHa)}</span></td
										>
										<td data-label="Valid">
											{validity(a)}
											{#if conditionsSummary(a)}<span class="sub" data-testid="allocation-conditions" title={a.conditions.join('\n') || undefined}>{conditionsSummary(a)}</span>{/if}
											<span class="sub">{#if src}<span title="SHA-256 {src.sha256}">{src.fileName} · {shortHash(src.sha256)}</span>{:else}Entered by hand{/if}</span>
										</td>
										{#if canEdit}
											<td class="row-actions">
												<button type="button" class="btn btn-sm btn-ghost" onclick={() => openSheet('volume', a.id)} aria-label="Change {a.registrationNo || 'this volume'}">Change</button>
												<button type="button" class="btn btn-sm btn-ghost" data-alloc-delete={a.id} onclick={() => remove(a, 'table')} aria-label="Delete {a.registrationNo || 'this volume'}">Delete</button>
											</td>
										{/if}
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
					{#if volsAll || volFold.hidden}
						<button type="button" class="btn btn-sm more" aria-expanded={volsAll} aria-controls="alloc-vol-table" onclick={() => (volsAll = !volsAll)}>
							{volsAll ? `Show the first ${VOL_CAP} registered volumes` : `Show all ${fmtNum(data.allocations.length)} registered volumes`}
						</button>
					{/if}
				{:else}
					<p class="muted" data-testid="allocations-empty">
						No registered volumes yet.{canEdit ? ' Import a WARMS extract or the CSV template, or add one by hand (Import and + Add volume, above).' : ''}
					</p>
				{/if}

				{#if importedFiles.length}
					<h3 class="sub-h">Imported files <HelpTip key="warms-import" label="About importing registered volumes" /></h3>
					<ul class="sources" id="alloc-sources">
						{#each importedFiles as s (s.id)}
							<li>
								<span><strong>{s.fileName}</strong> · {s.rows} row{s.rows === 1 ? '' : 's'} · {fmtDate(s.importedAt, true)}{s.importedBy ? ` by ${s.importedBy}` : ''}</span>
								<span class="mono small" title="SHA-256 of the file">{s.sha256}</span>
								{#if s.reference}<span class="small muted">{s.reference}</span>{/if}
								{#if canEdit}<button type="button" class="btn btn-sm btn-ghost" data-source-remove={s.id} onclick={() => undoImport(s.id, s.fileName, s.rows)}>Remove this import</button>{/if}
							</li>
						{/each}
					</ul>
				{/if}
			{/if}
		</LoadState>
	</section>

	{#if comparison && units.length}
		<AllocationUnitTotals {comparison} picked={pickedId} onpick={pickFromMap} />
	{/if}

	{#if comparison && rows.length}
		<section class="panel" aria-labelledby="alloc-years-h">
			<div class="panel-head">
				<h2 id="alloc-years-h">Every hydrological unit and water year</h2>
			</div>
			{#if use?.rows.length}
				<p class="small muted chart-lead">Modelled use ÷ the registered volume, each whole water year (October–September)</p>
				<div id="alloc-use-plot" data-testid="allocation-use-plot">
					<UsePlot
						fit
						rows={chartFold.shown}
						allRows={use.rows}
						axisMax={use.axisMax}
						tolerance={comparison.tolerance}
						application={false}
						title="Modelled use as a share of the registered volume, per hydrological unit and water source, each whole water year (October–September)"
						caption="Over and under use of the registered volumes, in the list’s order (the ones to look into first). Part years, years with nothing registered and units with nothing registered aren’t drawn; the table lists them."
					/>
				</div>
				{#if chartAll || chartFold.hidden}
					<button type="button" class="btn btn-sm more" aria-expanded={chartAll} aria-controls="alloc-use-plot" onclick={() => (chartAll = !chartAll)}>
						{chartAll ? `Show the first ${CHART_CAP} in the chart` : `Show all ${fmtNum(use.rows.length)} in the chart`}
					</button>
				{/if}
			{/if}
			<p class="muted small">Every hydrological unit's water years in one table, in the list's order: the chart's numbers, and the picked unit's table above, for all of them.</p>
			{#if rowsAll || rowFold.hidden}
				<button type="button" class="btn btn-sm more" aria-expanded={rowsAll} aria-controls="alloc-all-years" onclick={() => (rowsAll = !rowsAll)}>
					{rowsAll ? "Hide all units' water years" : `Show all units' water years (${fmtNum(listRows.length)} rows)`}
				</button>
			{/if}
			<div id="alloc-all-years">
				{#if rowFold.shown.length}
					<YearTable
						rows={rowFold.shown}
						tolerance={comparison.tolerance}
						caption="Modelled use against the registered volume per hydrological unit, water source and water year"
						testid="allocation-compare-table"
					/>
				{/if}
			</div>
		</section>
	{/if}
	{/if}

	{#if data}
		<!-- How the comparison reads, and (owners) what viewers see: side by side where there is room. -->
		<div class="foot">
			<section class="panel" id="alloc-band" aria-labelledby="alloc-band-h" data-testid="allocation-band">
				<div class="band-head">
					<h2 id="alloc-band-h">Comparison band</h2>
					{#if canEdit}
						<button type="button" class="btn btn-sm btn-primary" disabled={!bandDirty || bandSaving || band === null} onclick={saveBand}>{bandSaving ? 'Saving…' : 'Save'}</button>
					{/if}
				</div>
				<div class="band-row">
					<div class="band-field">
						<span class="lbl"><span class="lbl-text">Allocation mode</span><HelpTip key="settings.allocationMode" /></span>
						<span class="alloc-mode" data-testid="settings-allocation-mode">{ALLOCATION_MODE_LABEL.none}</span>
					</div>
					<div class="band-field">
						<span class="lbl"><label for="alloc-band-tol">Comparison band <span class="u">(± %)</span></label><HelpTip key="settings.allocationTolerance" /></span>
						<NumberInput
							id="alloc-band-tol"
							min={0}
							max={99}
							scale={100}
							disabled={!canEdit}
							value={band}
							nullable
							invalidMessage="Enter a number from 0 to 99, or leave it empty for the saved band"
							onchange={typeBand}
							aria-describedby="alloc-band-h1 alloc-band-h2"
						/>
					</div>
				</div>
				<p class="small" class:err={bandStatus && !bandStatus.ok} role="status" data-testid="allocation-band-status">{bandStatus?.text ?? ''}</p>
				<p class="small muted" id="alloc-band-h1">
					Modelled use within this share of a registered volume counts as “within band”. ±10 % by default, a provisional default not yet confirmed by the catchment’s hydrologist.
				</p>
				<p class="small muted" id="alloc-band-h2">
					The baseline compares each unit’s modelled use with its registered volumes and changes nothing: licence data never drives the baseline, whose use comes from the
					crops, demands, pumps and boreholes you enter. To cap use at the volumes, or to see “if every registered or licensed volume were taken in full”, make a scenario
					that sets the allocation mode.
				</p>
				<FieldHistoryLine field="settings:allocationTolerance" />
				<FieldHistoryLine field="settings:allocationMode" />
			</section>
			{#if isOwner}
				<section class="panel" aria-labelledby="alloc-viewers-h" data-testid="allocation-viewer-units">
					<h2 id="alloc-viewers-h">What viewers see <HelpTip key="allocation-viewer-access" label="About what viewers see" /></h2>
					<label class="check">
						<input type="checkbox" checked={data.viewerUnits} disabled={unitsSaving} onchange={(e) => setViewerUnits(e.currentTarget)} />
						Viewers see each farm’s registered volumes
					</label>
					<p class="small muted">{VIEWER_UNITS_NOTE} Names of registered users are never shown to viewers.</p>
				</section>
			{/if}
		</div>
	{/if}

	{#if canEdit && data}
		<AllocationForm {projectId} nodes={data.nodes} canSeeHolders={data.canSeeHolders} allocation={editing} bind:open={formOpen} onsaved={() => changed()} />
		<AllocationImport {projectId} bind:open={importOpen} onimported={(m) => changed(m)} />
	{/if}
</div>

<style>
	/* The band and what viewers see, side by side where there is room (issue #521). */
	.foot {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 24rem), 1fr));
		gap: 1rem;
		align-items: start;
	}
	.foot .panel {
		margin: 0;
	}
	.band-head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem 0.75rem;
	}
	.band-head h2 {
		margin: 0 auto 0 0;
	}
	.band-row {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		gap: 0.5rem 1.5rem;
		margin-top: 0.5rem;
	}
	.band-field {
		display: grid;
		gap: 0.2rem;
	}
	.band-field :global(input) {
		width: 8rem;
	}
	.lbl {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		min-height: 24px;
	}
	.lbl label,
	.lbl-text {
		font-weight: 500;
		font-size: 0.85rem;
		color: var(--text-2);
	}
	.u {
		font-weight: 400;
		color: var(--text-muted);
	}
	/* Read, not chosen (issue #507): as tall as the field beside it, so the two sit on one line. */
	.alloc-mode {
		display: flex;
		align-items: center;
		min-height: 36px;
	}
	.foot p {
		margin: 0.35rem 0 0;
		max-width: 75ch;
	}
	.err {
		color: var(--danger);
	}
	.allocations {
		container: alloc-page / inline-size;
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}
	.allocations > :global(*),
	.allocations .panel {
		margin: 0;
	}
	.slim {
		margin: 0;
		padding: 0.4rem 0.75rem;
	}
	.compare {
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
	}
	.intro {
		margin: 0;
		max-width: 110ch;
		font-size: 0.9rem;
	}
	.run-pick select {
		max-width: min(24rem, 60vw);
		min-height: 36px;
	}
	.sub {
		display: block;
		font-weight: 400;
		font-size: var(--font-xs);
		color: var(--text-2);
	}
	.chart-lead {
		margin: 0;
	}
	.sub-h {
		margin: 0.75rem 0 0.4rem;
		font-size: 1rem;
	}
	.panel-head .small {
		overflow-wrap: anywhere;
	}

	/* The status words, in the list and both year tables. */
	.allocations :global(.status) {
		display: inline-block;
		white-space: nowrap;
		padding: 0.05rem 0.45rem;
		border-radius: 999px;
		font-size: var(--font-xs);
		font-weight: 600;
		border: 1px solid var(--border);
		background: var(--surface-2);
		color: var(--text-2);
	}
	.allocations :global(.status-over),
	.allocations :global(.status-unregistered) {
		background: var(--warning-soft);
		color: var(--warning);
		border-color: color-mix(in srgb, var(--warning) 40%, transparent);
	}
	.allocations :global(.status-within) {
		background: var(--success-soft);
		color: var(--success);
		border-color: color-mix(in srgb, var(--success) 40%, transparent);
	}

	/* The first block: the list beside the picked unit. */
	.first {
		display: grid;
		gap: 1rem;
	}
	.list-card,
	.detail {
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
	}
	.units {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 0.5rem;
		align-content: start;
	}
	.unit {
		position: relative;
		display: grid;
		gap: 0.15rem;
		padding: 0.45rem 0.7rem 0.45rem 0.85rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--surface);
		box-shadow: inset 4px 0 0 var(--border-strong);
	}
	.unit.st-over,
	.unit.st-unregistered {
		box-shadow: inset 4px 0 0 var(--warning);
	}
	.unit.st-within {
		box-shadow: inset 4px 0 0 var(--success);
	}
	.unit.picked {
		border-color: var(--accent);
		outline: 1px solid var(--accent);
	}
	.unit p {
		margin: 0;
	}
	.unit-head {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		justify-content: space-between;
		gap: 0 0.5rem;
	}
	.name {
		font-weight: 600;
		min-width: 0;
		overflow-wrap: anywhere;
		color: var(--text);
		display: inline-flex;
		align-items: center;
		min-height: 24px;
		text-decoration: underline;
		text-decoration-color: var(--border-strong);
		text-underline-offset: 3px;
	}
	/* The whole row picks the unit: the name's link is stretched over it. */
	.name::after {
		content: '';
		position: absolute;
		inset: 0;
		border-radius: var(--radius);
	}
	.name:focus-visible {
		outline: none;
	}
	.unit:has(.name:focus-visible) {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.src,
	.facts {
		font-size: var(--font-sm);
		color: var(--text-2);
	}
	.figs {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.2rem 0.5rem;
	}
	.ratio {
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	.detail .panel-head {
		flex-wrap: wrap;
	}
	.detail h2 {
		overflow-wrap: anywhere;
	}
	.links {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.9rem;
		margin: 0;
	}
	.links a {
		display: inline-flex;
		align-items: center;
		min-height: 24px;
	}
	.detail-body {
		min-height: 0;
	}
	.cap-years p {
		margin: 0.5rem 0 0;
	}
	.storage {
		margin: 0.5rem 0 0;
		color: var(--text-2);
	}
	.vols,
	.sources {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 0.5rem;
	}
	.vols li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0 0.75rem;
		padding-bottom: 0.4rem;
		border-bottom: 1px solid var(--border);
	}
	.vol-main {
		flex: 1 1 100%;
	}
	.vols .muted {
		flex: 1 1 12rem;
	}
	.more {
		align-self: flex-start;
		margin-top: 0.6rem;
	}
	/* The picked unit's water years as bars: modelled use, with the registered volume as a line across it. */
	.ybars {
		list-style: none;
		margin: 0 0 0.25rem;
		padding: 0;
		display: grid;
		gap: 0.3rem;
	}
	.ycap {
		margin: 0 0 0.3rem;
	}
	.ybars li {
		display: grid;
		grid-template-columns: 8.5rem minmax(0, 1fr) auto;
		align-items: center;
		gap: 0.5rem;
		font-size: var(--font-sm);
		font-variant-numeric: tabular-nums;
	}
	/* Each bar's value beside it, so the bars read without the table (the table below holds both figures). */
	.yv {
		min-width: 5.5rem;
		text-align: right;
	}
	/* A phone: a narrower year column (a long "2019/20 · ground (part)" wraps), so the bars keep their length. */
	@media (max-width: 640px) {
		.ybars li {
			grid-template-columns: 5.5rem minmax(0, 1fr) auto;
		}
	}
	.ybars .track {
		position: relative;
		height: 0.9rem;
		background: var(--surface-2);
		border-radius: 3px;
	}
	.ybars .bar,
	.kbar {
		display: block;
		height: 100%;
		border-radius: 3px;
		background: var(--accent);
	}
	.ybars .st-over .bar,
	.ybars .st-unregistered .bar {
		background: var(--warning);
	}
	.ybars .st-within .bar {
		background: var(--success);
	}
	.ybars .tick,
	.ktick {
		position: absolute;
		top: -0.2rem;
		bottom: -0.2rem;
		width: 2px;
		margin-left: -1px;
		background: var(--text);
	}
	.key {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.2rem 0.4rem;
		margin: 0 0 0.6rem;
	}
	.kbar {
		display: inline-block;
		width: 1.2rem;
		height: 0.6rem;
	}
	.ktick {
		position: static;
		display: inline-block;
		height: 0.9rem;
		margin-left: 0.5rem;
	}
	@media (forced-colors: active) {
		.ybars .bar,
		.kbar {
			background: CanvasText;
		}
		.ybars .tick,
		.ktick {
			background: Highlight;
		}
	}
	.vol-actions {
		white-space: nowrap;
	}
	.sources li {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.1rem;
		overflow-wrap: anywhere;
	}
	.row-actions {
		white-space: nowrap;
	}
	.hint {
		font-size: var(--font-sm);
		margin: 0.5rem 0 0;
	}

	/* Wide: the list in a column beside the picked unit. */
	@container alloc-page (min-width: 56rem) {
		.first {
			grid-template-columns: minmax(17rem, 26rem) minmax(0, 1fr);
			align-items: start;
		}
	}
	/* The page is the one scroll: the volumes table grows with its rows (eight until "Show all") instead of
	   scrolling inside the global 70vh cap; it still scrolls sideways if it must. */
	.vol-wrap {
		max-height: none;
	}

	/* Narrow (a phone): each registered volume is a card of label–value lines, the page scrolls rather than a box. */
	@container alloc-page (max-width: 40rem) {
		.vol-wrap {
			border: 0;
			background: none;
		}
		.vol-table thead {
			display: none;
		}
		.vol-table,
		.vol-table tbody {
			display: block;
		}
		.vol-table tr {
			display: grid;
			grid-template-columns: repeat(2, minmax(0, 1fr));
			gap: 0.35rem 0.75rem;
			padding: 0.6rem 0;
			border-bottom: 1px solid var(--border);
		}
		.vol-table th,
		.vol-table td {
			display: block;
			padding: 0;
			border-bottom: none;
			text-align: left;
			overflow-wrap: anywhere;
			white-space: normal;
			min-width: 0;
		}
		.vol-table th,
		.vol-table .row-actions {
			grid-column: 1 / -1;
		}
		.vol-table td[data-label]::before {
			content: attr(data-label);
			display: block;
			font-size: var(--font-xs);
			color: var(--text-2);
		}
	}
	@media (max-width: 640px) {
		.run-pick select {
			min-height: 44px;
		}
	}
</style>
