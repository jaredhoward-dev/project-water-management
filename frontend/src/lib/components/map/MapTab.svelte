<script module lang="ts">
	// The map itself is a chunk of its own, and MapLibre one more below it
	// (CatchmentMap.svelte imports it when it mounts): the list and card here
	// load with the tab; the map library only once the map is drawn. The
	// small tool sheets share one chunk (below: one chunk each would cost
	// more in overhead than it saves, ui-playbook § 6); Start from the map, the
	// largest, opened on few visits (an empty model), loads when opened,
	// which keeps the tab under its 60 KB budget (61 → 57 KB, issue #374;
	// splitting Divide the model too saved 2 KB more for 3 KB of overhead).
	// Upload map file (the sheet and its review table, importReview.ts) loads
	// when opened too: round 3's delineation work took the tab back to 62 KB,
	// and the split brought it to 58 KB for ~1.8 KB of overhead in the total.
	const loadMap = () => import('./CatchmentMap.svelte');
	const loadStartSheet = () => import('./StartSheet.svelte');
	const loadUploadSheet = () => import('./UploadSheet.svelte');
	// Divide the model's sheet too, opened from the header on few visits (2026-10-02: the tools moving onto the map took the
	// tab past its 60 KB, 62 KB; this brings it to 57 KB).
	const loadDivideSheet = () => import('./DivideSheet.svelte');
	// The click bar shows only while dividing by clicks: its own chunk keeps the tab under its budget (check:bundle).
	const loadClickBar = () => import('./ClickBar.svelte');
	// The map's checks render only when there is something to check (most visits have none): a chunk of their own.
	const loadMapChecks = () => import('./MapChecks.svelte');
	// The A-pan grid layer's toggle and state: a chunk of its own, loaded once the tab is up; and the measure
	// bar, shown only while measuring (2026-11-08: the evaporation grid layers took the tab past its 60 KB ceiling, 61 KB).
	const loadEvaporationGrids = () => import('./EvaporationGridToggles.svelte');
	const loadMeasureBar = () => import('./measure/MeasureBar.svelte');
	// The sheets a tool opens once its point, shape or cut is on the map (Place, Delineate, Save a drawing, Split,
	// Trace, Paste coordinates): one chunk for all six (sheets.ts), so they cost one request, warmed when a tool
	// starts (the sheet opens a click or more later). 2026-10-11, issue #521: the tab was at its 60 KB ceiling;
	// this takes ~8 KB out of it.
	const loadPlaceSheet = () => import('./sheets').then((m) => ({ default: m.PlaceSheet }));
	const loadDelineateSheet = () => import('./sheets').then((m) => ({ default: m.DelineateSheet }));
	const loadDraftSheet = () => import('./sheets').then((m) => ({ default: m.DraftSheet }));
	const loadSplitSheet = () => import('./sheets').then((m) => ({ default: m.SplitSheet }));
	const loadTraceSheet = () => import('./sheets').then((m) => ({ default: m.TraceSheet }));
	const loadPasteSheet = () => import('./sheets').then((m) => ({ default: m.PasteSheet }));
	const SHEETS = [loadPlaceSheet, loadDelineateSheet, loadDraftSheet, loadSplitSheet, loadTraceSheet, loadPasteSheet];
</script>

<script lang="ts">
	import type { ProjectSettings } from '@water-management/engine';
	// Catchment map (?tab=map, issue #288, roadmap WP-3.12; laid out as a
	// Network-style workspace in #326 E3–E6; docs/ui.md § Map, docs/maps.md).
	// The map on the left, fitted to the window, its tools on its left edge
	// (MapToolPalette), Layers and Key over its corners; on the right one panel
	// at a time: the picked feature's Details, the Features list grouped by
	// kind, the Checks (until 2026-10-02 the tools were header buttons and the
	// column stacked all three with the layers). The list does
	// everything the map does (the map is never the only way). The pick is in
	// the URL (`feature=<id>`, or `node=<nodeId>` for a node's parcel) so Back
	// undoes it; Upload (`upload=1`), Place a point (`place=1`) and Every
	// feature (`grid=map-features`) open over the page from the header and
	// the list, each in the URL. Viewers read. Editors draw on the map
	// (#326 C1, D1, D4): Draw a shape and Place a point put the map in a
	// drawing mode with a draw bar over it (draw/), and a drawing is saved only
	// through its sheet's confirm. Anyone can Measure (measure/, the drawing
	// mode with nothing saved) and Download GeoJSON (mapExport.ts, built from
	// the loaded list); the Layers panel turns on the quaternary outlines
	// (`layers=quaternaries`, #326 A6, A7), the river network (`layers=rivers`,
	// #345, an editor adding its reaches as rivers one at a time) and, with a
	// DEM configured, the relief (`layers=relief`, docs/maps.md § Relief).
	// With a DEM on the server, editors can Delineate (`delineate=1`, #326
	// B-delineate, docs/design/delineation.md): click the river, and the
	// catchment above it is proposed, drawn dashed, until they accept or reject it.
	// With the same DEM, Sub-catchments (ClickBar, clickPieces.svelte.ts) makes
	// each click on a river an outlet: the map draws every click's incremental
	// catchment, numbered by click, and Save keeps them as areas.
	// On an empty model, editors can Start the model from the map (`start=1`,
	// #326 C3, docs/design/start-from-map.md): units from the user's own
	// boundaries (start-16), the dams and pumps inside each linked to it, their
	// order proposed and ticked value by value; the empty map leads with
	// Delineate and Draw (D4).
	import HelpTip from '#lib/components/help/HelpTip.svelte';
	import { tick, untrack } from 'svelte';
	import { guardedGoto } from '#lib/nav/leaveGuard.js';
	import { page } from '$app/state';
	import { PUBLIC_CHANNELS_URL, PUBLIC_TERRAIN_URL, PUBLIC_TILES_GLYPHS_URL, PUBLIC_TILES_URL } from '$app/env/public';
	import { api, type DamTraceProposal, type DamTraceState, type MinOccurrence, type DelineationRequest, type DelineationState, type MapFeature, type MapFeatureList, type Role, type RunMeta, type StartState } from '#lib/api/index.js';
	import { confirmDialog } from '#lib/components/common/confirm.svelte.js';
	import Dialog from '#lib/components/common/Dialog.svelte';
	import Lazy from '#lib/components/common/Lazy.svelte';
	import LoadState from '#lib/components/common/LoadState.svelte';
	import { prefetch } from '#lib/components/common/lazy.js';
	import { fillHeader } from '#lib/components/workspace/headerSlot.svelte.js';
	import { saveBlob } from '#lib/export/download.js';
	import { fmtNum, localIsoDate } from '#lib/format/number.js';
	import type { ModelEditor } from '#lib/model/editor.svelte.js';
	import { TAB_GRIDS, withParam, withoutParam } from '#lib/workspace/overlays.js';
	import { appIsDark, watchAppTheme } from './appTheme';
	import FeatureList from './FeatureList.svelte';
	import { mapChecks, type MapCheck, type MapCheckInputs } from './mapChecks';
	import { restOfCatchment, staleValues } from './stale';
	import { alreadyAccepted, areaTargets, areaText, DAM_POSITION_LABEL, featureSummary, isPolygon, KIND_LABEL, KIND_NODES, takesArea, takesDamPosition } from './mapData';
	import { areaSourceOf, boundaryNextStep, type BoundaryNextStep, delineationLines, featureName, headerLine, inListOrder, keyGroups, pickedFeature, presentKey } from './mapList';
	import { channelColour, channelMinKm2AtZoom, donorColour, glyphsUrl, overlayColours, riverNetworkColour } from './mapStyle';
	import { exportFileName, geoJsonText } from './mapExport';
	import { channelsWanted, chirpsCells, demRiversOffered, layerAsked, layersOn, MAP_GRID_KINDS, MAP_GRIDS, unitLabels } from './mapLayers';
	import { MapGridLayer } from './mapGridLayer.svelte';
	import type { EvaporationGrids } from './EvaporationGridToggles.svelte';
	import { DemGridLayer } from './demGridLayer.svelte';
	import { AreaFill } from './areaFill.svelte';
	import MapLayers from './MapLayers.svelte';
	import { QuaternaryLayer } from './quaternaryLayer.svelte';
	import { PriorDonorLayer } from './priorDonorLayer.svelte';
	import { DONOR_FRAME_MAX_ZOOM, DONOR_PICK_MAX_ZOOM, donorBbox, donorTargetName } from './priorDonors';
	import { priorZoneFromUrl } from '#lib/calibration/priorLinks.js';
	import { RiverLayer } from './riverLayer.svelte';
	import { MeasureDraft } from './measure/measureDraft.svelte';
	import MapKeyRow from './MapKeyRow.svelte';
	import { featureResult, featureZone, viewLabel } from './mapResults';
	import { MapResults } from './mapResults.svelte';
	import { BAND_WORD } from './mapStatus';
	import { ClickDivider, clickShape } from './clickPieces.svelte';
	import { ChannelLayer } from './channelLayer.svelte';
	import { openChannelArchive, staticChannels } from './channelArchive';
	import { afterPollError, BACKGROUND_POLL_STOPPED, backgroundOutcome, backgroundPollStops, isWaiting, openProposal, outcomeShown, POLL_MS } from './delineation';
	import { ApiError } from '#lib/api/client.js';
	import { openDivide, openStart, type StartDraft } from './startFlow';
	import type { DivideChoice, DivideDraft } from './divideFlow';
	import { emptyPlacement } from './placement';
	import { litPieces, piecesShape } from './pieces';
	import type { MapAreaBasis, MapGeometry, MapPosition } from '#lib/api/types.js';
	import { basisNote, basisOptions, offersEffective, takenAreaM2 } from './areaBasis';
	import { Draft } from './draw/draft.svelte';
	import DrawBar from './draw/DrawBar.svelte';
	import { DRAW_CHOICES, editableCorners } from './draw/shape';
	import MapRainLink from './MapRainLink.svelte';
	import MapSearch from './MapSearch.svelte';
	import { frameFor } from './mapSearch';
	import MapSetupPill from './MapSetupPill.svelte';
	import { mapSetupSteps, type RainReads } from './mapSetup';
	import { startDataItems, type DataFeed, type DataInput, type DataSeries } from './startData';
	import { startDataLoader } from './startDataLoad';
	import MapToolPalette from './MapToolPalette.svelte';
	import { toolStrip } from './mapTools';
	import SourceList from './SourceList.svelte';

	let {
		projectId,
		editor,
		canEdit,
		runs = null,
		role = null,
		projectName = null,
		settings = null,
		onModelChanged
	}: {
		projectId: string;
		editor: ModelEditor;
		canEdit: boolean;
		/** The project's runs, newest first (null = not loaded): the results on the map read one (#326 A1). */
		runs?: RunMeta[] | null;
		/** The caller's role: below editor the map shows the published run only. */
		role?: Role | null;
		/** The project's name, for the GeoJSON download's file name. */
		projectName?: string | null;
		/** The project's saved settings: the calibration zones the map can colour by (issue #555). */
		settings?: ProjectSettings | null;
		/** An area was accepted into the model: the page reloads its inputs. */
		onModelChanged: () => Promise<void> | void;
	} = $props();

	const uid = $props.id();
	const tilesUrl = PUBLIC_TILES_URL?.trim() || null;
	/** The labels' glyphs (#326 A6): empty = no labels, nothing fetched (docs/maps.md § Labels). */
	const glyphs = glyphsUrl(PUBLIC_TILES_GLYPHS_URL, typeof location === 'undefined' ? '' : location.origin);
	/** The relief's DEM (docs/maps.md § Relief): empty = no Relief layer offered, nothing fetched. */
	const terrainUrl = PUBLIC_TERRAIN_URL?.trim() || null;
	const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
	const GRID_ID = 'map-features';

	let data = $state<MapFeatureList | null>(null);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let notice = $state<string | null>(null);
	/** The step a notice offers (the accept toast's Divide the model or Start from the map), shown only while that notice is the one up. */
	let noticeNext = $state<{ text: string; step: Pick<BoundaryNextStep, 'label'> & { sheet: BoundaryNextStep['sheet'] | 'delineate' } } | null>(null);
	/** The notice that changed the model, while it shows: it ends with a link to Runs & results, where Run model is. */
	let runNotice = $state<string | null>(null);

	async function load() {
		loading = !data;
		error = null;
		try {
			data = await api.map.list(projectId);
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

	const features = $derived(data?.features ?? []);
	const ordered = $derived(inListOrder(features));
	const boundary = $derived(features.find((f) => f.kind === 'catchment_boundary') ?? null);
	const nodes = $derived(data?.nodes ?? []);
	const farms = $derived(areaTargets(nodes));
	const featureById = $derived(new Map(features.map((f) => [f.id, f])));
	const fromMap = $derived(farms.filter((n) => n.areaSource === 'map'));
	const sourceName = $derived(new Map((data?.sources ?? []).map((s) => [s.id, s.fileName])));

	// --- the pick, in the URL (`feature=<id>`; `node=<nodeId>` picks that node's parcel) ---
	const params = $derived(page.url.searchParams);
	const picked = $derived(pickedFeature(features, params.get('feature'), params.get('node')));
	const selectedId = $derived(picked?.id ?? null);
	/** Picks a feature: a history entry, so Back goes to the one before. A node link's `node` gives way to it. */
	function select(id: string): Promise<void> {
		if (id === selectedId && params.get('feature') === id) return Promise.resolve();
		const q = new URLSearchParams(page.url.search);
		q.set('feature', id);
		q.delete('node');
		return guardedGoto(`?${q}`, { reset: false });
	}
	/**
	 * A pick from the list. Stacked (a phone, a narrow column) the card sits above the list, so bring
	 * it into view once it shows the pick; beside the list it is already in view.
	 */
	let cardEl: HTMLElement | undefined = $state();
	async function selectFromList(id: string) {
		await select(id);
		sideTab = 'details';
		if (!layoutEl || getComputedStyle(layoutEl).gridTemplateColumns.trim().split(/\s+/).length > 1) return;
		await tick();
		cardEl?.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
	}
	/** The URL with `drop` closed and `id` picked, in place (after a save in a sheet, or a pick from the grid). */
	function pickInPlace(id: string | null, ...drop: string[]) {
		const q = new URLSearchParams(page.url.search);
		for (const d of drop) q.delete(d);
		q.delete('node');
		if (id) q.set('feature', id);
		else q.delete('feature');
		return guardedGoto(`?${q}`, { replace: true, reset: false });
	}

	// --- the sheets and the grid: open while the URL names them; closing drops the param in place ---
	function overlay(name: string, value: string, allowed: () => boolean) {
		let open = $state(false);
		const asked = $derived(params.get(name) === value && allowed());
		$effect(() => {
			open = asked;
		});
		$effect(() => {
			if (!open && untrack(() => params.has(name))) void guardedGoto(withoutParam(page.url, name), { replace: true, reset: false });
		});
		return {
			get open() {
				return open;
			},
			set open(v: boolean) {
				open = v;
			}
		};
	}
	const upload = overlay('upload', '1', () => canEdit);
	const place = overlay('place', '1', () => canEdit);
	// Until the state is in, a `delineate=1` link is kept (a reload, a deep link), so the param isn't dropped before it can be judged.
	const delineateSheet = overlay('delineate', '1', () => canEdit && (!delineationLoaded || !!delineation?.available));
	// Trace a dam from typed coordinates (#326 C2): a sheet in the URL like Place and Delineate, kept until the state is in.
	const traceSheet = overlay('trace', '1', () => canEdit && (!damTraceLoaded || !!damTrace?.available));
	const grid = overlay('grid', GRID_ID, () => true);
	// Until the state is in, a `start=1` link is kept (a reload, a deep link), as Delineate's is.
	const startSheet = overlay('start', '1', () => canEdit && (!startLoaded || !!startInfo));
	// Divide a model that has nodes (#326 C3's follow-up): the same state, its own sheet.
	const divideSheet = overlay('divide', '1', () => canEdit && (!startLoaded || !!startInfo));
	// The consistency checks (#326 A4): the side column's Checks tab. `checks=1` (the sheet they were in until 2026-10-02) opens the tab.
	// The checks are worked out below, beside the Start state they read (`checks`).
	async function pickFromCheck(id: string) {
		await select(id);
		sideTab = 'details';
	}
	/** A Use that failed, said in the Checks tab (acceptArea says it on the feature's row). */
	let checkError = $state<string | null>(null);
	/** A unit's area from an earlier outline (F6): Use the polygon's area now, on the basis the unit took, through the Map's Use. */
	async function useFromCheck(u: NonNullable<MapCheck['use']>) {
		const f = features.find((x) => x.id === u.featureId);
		const n = farms.find((x) => x.id === u.nodeId);
		if (!f || !n) return;
		areaTarget[f.id] = n.id;
		areaBasis[f.id] = n.areaBasis === 'effective' && offersEffective(f.areaM2, f.nonContributingM2) ? 'effective' : 'gross';
		checkError = null;
		await acceptArea(f);
		if (rowError?.id === f.id) checkError = rowError.text;
	}

	// --- the side column: one thing at a time (Details · Features · Checks, and on a wide page Layers · Key), the Sub-catchments panel taking it over ---
	type SideTab = 'details' | 'features' | 'checks' | 'layers' | 'key';
	const SIDE_TABS: { id: SideTab; label: string }[] = [
		{ id: 'details', label: 'Details' },
		{ id: 'features', label: 'Features' },
		{ id: 'checks', label: 'Checks' }
	];
	/** Layers and Key join the tabs while the column shows them (`panelsInSide`); otherwise they are panels over the map. */
	const PANEL_TABS: { id: SideTab; label: string }[] = [
		{ id: 'layers', label: 'Layers' },
		{ id: 'key', label: 'Key' }
	];
	let sideTab = $state<SideTab>('features');
	// A new pick (on the map, in the list, a link, Back) shows its details; the pick going (a delete) shows the list again.
	let lastPick: string | null = null;
	$effect(() => {
		const id = selectedId;
		untrack(() => {
			if (id && id !== lastPick) sideTab = 'details';
			else if (!id && lastPick && sideTab === 'details') sideTab = 'features';
			lastPick = id;
		});
	});
	$effect(() => {
		if (params.get('checks') !== '1') return;
		untrack(() => {
			sideTab = 'checks';
			void guardedGoto(withoutParam(page.url, 'checks'), { replace: true, reset: false });
		});
	});
	const tabEls: Record<string, HTMLButtonElement | undefined> = $state({});
	/** Arrow keys, Home and End move between the tabs (the focus and the choice together). */
	function tabKey(e: KeyboardEvent) {
		const i = sideTabs.findIndex((t) => t.id === sideTab);
		const n = sideTabs.length;
		const to = e.key === 'ArrowRight' ? (i + 1) % n : e.key === 'ArrowLeft' ? (i - 1 + n) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1;
		if (to < 0) return;
		e.preventDefault();
		sideTab = sideTabs[to]!.id;
		tabEls[sideTab]?.focus();
	}

	async function imported(r: { fileName: string; ids: string[] }) {
		await load();
		await pickInPlace(r.ids[0] ?? selectedId, 'upload');
		notice = `Imported ${r.ids.length} ${r.ids.length === 1 ? 'feature' : 'features'} from ${r.fileName}.`;
	}
	async function placed(f: MapFeature) {
		draft.cancel();
		await load();
		await pickInPlace(f.id, 'place');
		notice = `Placed ${KIND_LABEL[f.kind].toLowerCase()} ${f.name ? `“${f.name}”` : ''} on the map.`;
		await returnToStart();
	}

	// --- delineation (#326 B-delineate): on when the server has a DEM; one open proposal, drawn on the map ---
	let delineation = $state<DelineationState | null>(null);
	let delineationLoaded = $state(false);
	async function loadDelineation() {
		if (!canEdit) return;
		try {
			delineation = await api.delineation.get(projectId);
		} catch {
			// Unavailable is the same as off: the tool isn't offered.
			delineation = null;
		} finally {
			delineationLoaded = true;
		}
	}
	$effect(() => {
		void projectId;
		untrack(loadDelineation);
	});
	const pendingProposal = $derived(openProposal(delineation));
	/** The point placed is a delineation's outlet, not a feature: the draw bar asks to delineate. */
	let delineating = $state(false);
	function startDelineate() {
		notice = null;
		dividing = false;
		backToSheet = null;
		measure.cancel();
		tracing = false;
		draft.place('gauge');
		delineating = true;
		void afterStart();
	}
	$effect(() => {
		if (!draft.active) delineating = false;
	});
	// Warm the sheets' chunk as a tool starts, or as a sheet opens from a link, so the sheet is there when it opens.
	$effect(() => {
		if (draft.active || place.open || delineateSheet.open || traceSheet.open) for (const l of SHEETS) prefetch(l);
	});
	/** Where the delineation's point was clicked, kept for the sheet once the draft is gone. */
	let delineateAt = $state<MapPosition | null>(null);
	/** The channels the map drew where it was clicked (channelMinKm2AtZoom), sent with it; null when typed. */
	let delineateMinKm2 = $state<number | null>(null);
	/** Which step the sheet opens at: asking for a point (from the header's mode), else deciding a waiting proposal (Review it, a link). */
	let delineateStep = $state<'ask' | 'decide'>('decide');
	let delineateWasOpen = false;
	$effect(() => {
		if (!delineateSheet.open) {
			delineateAt = null;
			delineateMinKm2 = null;
			delineateStep = 'decide';
			if (delineateWasOpen) {
				void untrack(focusAfterDelineate);
				// A delineation the sheet left with the background worker: the map watches it (issue #938). Nothing to ask the
				// server for: the sheet said which (Accept and Reject reload the state themselves, and leave none waiting).
				untrack(() => {
					const w = sheetWaiting;
					sheetWaiting = null;
					delineateOutcome = null;
					delineateFromNotice = false;
					if (w && isWaiting(w) && delineation) delineation = { ...delineation, request: w };
				});
			}
		}
		delineateWasOpen = delineateSheet.open;
	});
	/**
	 * A background delineation still running when its sheet closed (issue #938): the map asks about it every POLL_MS
	 * while the sheet stays closed (the open sheet asks for itself), and when it finishes, the toast (a live region)
	 * says what came of it, with a link that opens the sheet again.
	 */
	/** What the open sheet has left with the background worker, as it last said (its `onwaiting`). */
	let sheetWaiting: DelineationRequest | null = null;
	/** A background delineation that came to nothing with the sheet closed: the notice's link shows it in the sheet again. */
	let delineateOutcome = $state<DelineationRequest | null>(null);
	/** The sheet was opened by that notice's own link, not by another opener (an older proposal's Review it): only then is the outcome shown. */
	let delineateFromNotice = $state(false);
	const backgroundRequest = $derived(!delineateSheet.open && delineation?.request && isWaiting(delineation.request) ? delineation.request : null);
	let backgroundFailures = 0;
	// Asks about one request while the sheet is closed; past the bound (delineation.ts BACKGROUND_POLL_LIMIT_MS)
	// the map stops and says so, with a link that opens the sheet (which asks for itself).
	let backgroundAsks = { id: '', n: 0 };
	$effect(() => {
		const r = backgroundRequest;
		if (!r) return;
		if (backgroundAsks.id !== r.id) backgroundAsks = { id: r.id, n: 0 };
		if (backgroundPollStops(backgroundAsks.n)) {
			untrack(() => {
				backgroundAsks = { id: '', n: 0 };
				if (delineation) delineation = { ...delineation, request: null };
				notice = BACKGROUND_POLL_STOPPED.text;
				noticeNext = { text: BACKGROUND_POLL_STOPPED.text, step: { sheet: 'delineate', label: BACKGROUND_POLL_STOPPED.label } };
			});
			return;
		}
		const timer = setTimeout(() => {
			backgroundAsks.n++;
			void untrack(() => pollBackground(r.id));
		}, POLL_MS);
		return () => clearTimeout(timer);
	});
	async function pollBackground(id: string) {
		let r: DelineationRequest;
		try {
			r = (await api.delineation.request(projectId, id)).request;
		} catch (err) {
			if (delineateSheet.open || delineation?.request?.id !== id) return;
			backgroundFailures++;
			const again = afterPollError(backgroundFailures, err instanceof ApiError ? err.status : undefined) === 'retry';
			if (!again) backgroundFailures = 0;
			// A new object asks again in POLL_MS; given up, the request is dropped from the map's copy (the sheet still finds it).
			delineation = { ...delineation, request: again ? { ...delineation.request } : null };
			return;
		}
		backgroundFailures = 0;
		// The sheet opened meanwhile: it asks, and says what came of it, itself.
		if (delineateSheet.open || !delineation || delineation.request?.id !== id) return;
		if (isWaiting(r)) {
			delineation = { ...delineation, request: r };
			return;
		}
		const out = backgroundOutcome(r);
		await loadDelineation();
		if (!out || delineateSheet.open) return;
		notice = out.text;
		noticeNext = { text: out.text, step: { sheet: 'delineate', label: out.label } };
		// A refusal (beside a larger channel: its offer) or a failure is shown again when the link opens the sheet.
		delineateOutcome = outcomeShown(r) ? r : null;
	}
	/**
	 * The sheet closed. Its opener (the draw bar's Delineate…, the Review it link) is
	 * usually gone by then, so the dialog had nothing to hand focus back to: the
	 * Delineate button takes it, else the map, never <body> (WCAG 2.4.3). A focus
	 * already placed (Accept picks the new feature's card) is left where it is.
	 */
	async function focusAfterDelineate() {
		await tick();
		const at = document.activeElement;
		if (at && at !== document.body) return;
		const btn = document.querySelector<HTMLButtonElement>('[data-testid="map-start-delineate"]');
		if (btn) btn.focus();
		else mapRef?.focusMap();
	}
	async function openDelineate(at: MapPosition | null) {
		delineateAt = at;
		delineateMinKm2 = at ? (shownChannelKm2() ?? null) : null;
		delineateStep = 'ask';
		await guardedGoto(withParam(page.url, 'delineate', '1'), { reset: false });
	}
	/** A proposal came back: the drawing mode ends and the sheet (still open) shows it from the reloaded state. */
	async function proposed() {
		draft.cancel();
		delineateAt = null;
		delineateStep = 'decide';
		await loadDelineation();
	}
	async function delineationAccepted(f: MapFeature, summary: string) {
		// A boundary is a map feature only: say so, and where the next step is (its card, which Accept picks).
		const next = f.kind === 'catchment_boundary' ? boundaryNext : null;
		await Promise.all([load(), loadDelineation()]);
		await pickInPlace(f.id, 'delineate');
		// The notice says the save has landed, so it waits for the pick: shown first, a click on a side tab in between was
		// undone when the pick then showed Details.
		notice = next ? `Saved ${summary} on the map as the catchment boundary. It isn’t in the model yet.` : `Saved ${summary} on the map.`;
		// The toast carries the next step too (on a phone the card is below the map); it goes with this notice.
		noticeNext = next ? { text: notice, step: next } : null;
		await returnToStart();
	}
	async function delineationRejected() {
		backToSheet = null;
		notice = 'Rejected the delineated catchment; nothing on the map changed.';
		await loadDelineation();
		delineateSheet.open = false;
	}

	// --- start the model from the map (#326 C3): editors, while the model is empty (or just started from it) ---
	let startInfo = $state<StartState | null>(null);
	let startLoaded = $state(false);
	// The consistency checks (#326 A4). Since issue #646 item 4, also what a map edit left behind (F6–F9): the
	// acceptances' polygons (GET …/map/features `accepted`) and Start's rest of the catchment; and the WR2012
	// reference's lookup (followups F8/F14).
	const checkInputs = $derived<MapCheckInputs>({ accepted: data?.accepted ?? null, rest: restOfCatchment(startInfo?.proposals), wr2012: settings?.wr2012?.reference ?? null });
	const checks = $derived(mapChecks(features, nodes, {}, checkInputs));
	async function loadStart() {
		if (!canEdit) return;
		try {
			startInfo = await api.start.get(projectId);
		} catch {
			// Unavailable: the flow isn't offered; the Network and the per-feature tools still are.
			startInfo = null;
		} finally {
			startLoaded = true;
		}
	}
	$effect(() => {
		void projectId;
		untrack(loadStart);
	});
	const pendingStart = $derived(openStart(startInfo));
	/** The flow is offered while the model is empty. */
	const canStart = $derived(canEdit && !!startInfo?.modelEmpty);
	/** A tool opened from the Start sheet (Delineate, Draw, Place): once it saves, the sheet opens again where it was. */
	let backToSheet: 'start' | 'divide' | null = null;
	async function returnToStart() {
		const sheet = backToSheet;
		if (!sheet) return;
		backToSheet = null;
		await guardedGoto(withParam(page.url, sheet, '1'), { reset: false });
	}
	/**
	 * Leave the sheet for one of the map's own tools (the sheet's param goes first, in place). Every tool
	 * clears the flag as it starts, so it is set after: a tool started any other way, or a rejected
	 * delineation, never brings the sheet back.
	 */
	async function fromStart(start: () => unknown, back = true, sheet: 'start' | 'divide' = 'start') {
		await guardedGoto(withoutParam(page.url, sheet), { replace: true, reset: false });
		await start();
		backToSheet = back ? sheet : null;
	}
	/** What the editor chose and ticked in the sheet: kept here, so closing it or leaving for a tool loses nothing. */
	let startDraft = $state<StartDraft>({ picked: {}, outlet: null, pointsAsked: false, ticks: {}, placement: emptyPlacement() });
	async function startApplied() {
		notice = 'Started the model from the map. Its hydrological units are on the Network now, and each unit’s point and parcel stand for it on the map.';
		await Promise.all([load(), loadStart(), onModelChanged()]);
	}

	// --- the data step's to-do list (issue #646): what a model started from the map holds now, read when it is one ---
	/** Started from the map and past its review: the data step's list is shown (the sheet's step 4, then the Getting started pill). */
	const startedData = $derived(canEdit && !!startInfo?.startedFromMap && !startInfo.modelEmpty);
	/** What MapRainLink read from the feed list about the boundary (the Getting started pill's rain step). */
	let rainReads = $state<RainReads>(null);
	let dataSettings = $state.raw<DataInput['settings']>(null);
	let dataFeeds = $state.raw<DataFeed[] | null>(null);
	let dataSeries = $state.raw<DataSeries[] | null>(null);
	let dataApanGrid = $state.raw<boolean | null>(null);
	/** Read again after anything on this tab changes them; following a link to another tab remounts the Map, which reads them afresh. */
	// Latest wins (startDataLoad.ts): a read from before the last change never sets the list back.
	const readStartData = startDataLoader();
	async function loadStartData() {
		const r = await readStartData(projectId);
		if (!r.current) return;
		// One that can't be read leaves its items Checking: no status is better than a wrong one.
		dataSettings = r.value.settings;
		dataFeeds = r.value.feeds;
		dataSeries = r.value.series;
		dataApanGrid = r.value.apanGrid ?? null;
	}
	$effect(() => {
		if (startedData) untrack(() => void loadStartData());
	});
	const dataItems = $derived(
		startedData && data
			? startDataItems({
					model: editor.model,
					settings: dataSettings,
					feeds: dataFeeds,
					series: dataSeries,
					features,
					hasBoundary: !!boundary,
					rain: boundary ? rainReads : null,
					runs,
					owner: role === 'owner',
					boundaryAreaM2: boundary?.areaM2 ?? null,
					apanGrid: dataApanGrid,
					// Values read over an outline redrawn since (issue #646 F7/F8): their items read Started until proposed again.
					stale: staleValues(features, nodes, data?.accepted)
				})
			: null
	);
	async function startDataApplied() {
		await Promise.all([onModelChanged(), loadStartData()]);
	}
	async function startDiscarded() {
		notice = 'Discarded the proposed model; nothing in the model changed.';
		await loadStart();
	}

	// --- divide a model that has nodes from the map (#326 C3's follow-up): editors, with a DEM on the server ---
	const pendingDivide = $derived(openDivide(startInfo));
	const canDivide = $derived(canEdit && !!startInfo && !startInfo.modelEmpty && startInfo.elevation);
	/** The boundary's next step on its card (and named in the accept notice): Start from the map or Divide the model, whichever applies. */
	const boundaryNext = $derived(
		canEdit
			? boundaryNextStep({ canStart, canDivide: !!canDivide, pendingStart: !!pendingStart, pendingDivide: !!pendingDivide, unitAreasFromMap: farms.filter((n) => n.areaSource === 'map').length })
			: null
	);
	let divideDraft = $state<DivideDraft>({ picked: {}, outlet: null, ticks: {}, placement: emptyPlacement() });
	async function divideApplied() {
		notice = 'Divided the model from the map. The ticked areas, order, gauges and new units are in the model, each unit’s area its boundary on the map.';
		await Promise.all([load(), loadStart(), onModelChanged()]);
	}
	async function divideDiscarded() {
		notice = 'Discarded the proposed division; nothing in the model changed.';
		await loadStart();
	}

	// --- each proposed unit's piece told apart (pieces.ts): a card lights its piece, a piece picked on the map opens its card ---
	/** The piece lit on the map (a card has the focus or the pointer, or the pointer is over the piece). */
	let pieceLit = $state<string | null>(null);
	/** The card to bring into view when its sheet opens: a piece clicked on the map. */
	let pieceFocus = $state<string | null>(null);
	// Worked out once per proposal; lighting a piece (a hover) only swaps `highlight` (litPieces), so the map redraws the proposal alone.
	const pieceShapes = $derived(piecesShape(pendingStart ?? pendingDivide));
	const pieces = $derived(litPieces(pieceShapes, pieceLit));

	// --- sub-catchments from clicks: each click on a river an outlet, its incremental catchment drawn numbered by click ---
	const divider = new ClickDivider(
		(clicks) => api.subcatchments.pieces(projectId, clicks),
		(clicks) => api.subcatchments.save(projectId, clicks)
	);
	/** The mode is on: each point placed is an outlet, added at once, and the draw bar gives way to the click bar. */
	let dividing = $state(false);
	/** The page's width: from 56rem (784 px at the 14 px root, the side column's breakpoint) the click panel sits beside the map, else above it. */
	let pageWidth = $state(0);
	const wide = $derived(pageWidth >= 784);
	let clickLit = $state<string | null>(null);
	const clickPieces = $derived(dividing ? clickShape(divider.result, clickLit) : null);
	/**
	 * The catchment boundary the clicks are within, as the map knows it before the server's first answer (which then says):
	 * its delineated outlet when an accepted delineation made it, else the lowest click.
	 */
	const clickWithin = $derived(
		boundary ? { name: boundary.name, outlet: delineation?.proposals.some((p) => p.status === 'accepted' && p.featureId === boundary.id) ? ('delineation' as const) : ('lowest' as const) } : null
	);
	/** The delineated catchment's sheet: a unit meant inside the boundary, so switch to Sub-catchments, one per click (the proposal stays waiting). */
	async function subcatchmentsFromSheet() {
		await guardedGoto(withoutParam(page.url, 'delineate'), { replace: true, reset: false });
		startDividing();
	}
	function startDividing() {
		if (dividing) return void doneDividing();
		notice = null;
		backToSheet = null;
		measure.cancel();
		delineating = false;
		tracing = false;
		draft.place('other');
		draft.snapOn = false;
		prefetch(loadClickBar);
		dividing = true;
		void afterStart();
	}
	// A point placed (a click, Enter at the crosshair) is an outlet straight away; the draft is ready for the next one.
	$effect(() => {
		const g = draft.geometry;
		if (!dividing || draft.mode !== 'place' || g?.type !== 'Point') return;
		untrack(() => {
			draft.place('other');
			draft.snapOn = false;
			void divider.add(g.coordinates, shownChannelKm2());
		});
	});
	// Another tool took the map (Draw, Place, Cancel in a sheet): the mode ends, its clicks kept until it is opened again.
	$effect(() => {
		if (dividing && draft.mode !== 'place') untrack(() => (dividing = false));
	});
	async function doneDividing() {
		if (divider.unsaved) {
			const ok = await confirmDialog({
				title: 'Drop these clicks?',
				message: 'The sub-catchments from your clicks haven’t been saved.',
				confirmLabel: 'Drop them',
				cancelLabel: 'Keep clicking',
				danger: true
			});
			if (!ok) return;
		}
		divider.clear();
		dividing = false;
		clickLit = null;
		backToSheet = null;
		draft.cancel();
		await tick();
		document.querySelector<HTMLButtonElement>('[data-testid="map-start-delineate"]')?.focus();
	}
	/** The panel's "One catchment, above a point": leave the clicks (asking first if unsaved) for Delineate's point. */
	async function toOneCatchment() {
		if (divider.unsaved) {
			const ok = await confirmDialog({
				title: 'Drop these clicks?',
				message: 'The sub-catchments from your clicks haven’t been saved.',
				confirmLabel: 'Drop them',
				cancelLabel: 'Keep clicking',
				danger: true
			});
			if (!ok) return;
		}
		divider.clear();
		dividing = false;
		clickLit = null;
		startDelineate();
	}
	async function saveClicks() {
		const r = await divider.save();
		if (!r) return;
		dividing = false;
		clickLit = null;
		draft.cancel();
		await load();
		// Straight on to the network: the Start sheet on an empty model (each saved piece marked a hydrological unit there),
		// the Divide sheet on one with nodes (each piece listed to say which unit it stands for). Nothing is written to the
		// model until the sheet's Apply; opened from the Start sheet's points step (#646 F13), it is the same sheet coming back.
		const sheet = canStart ? 'start' : canDivide ? 'divide' : null;
		// A sub-catchment already on the map that the clicks took land from was redrawn (docs/maps.md § Sub-catchments from clicks):
		// in the sheet too, as the unit it stands for, so the editor sees its new area beside the unit's area now and ticks it.
		const redrew = r.redrawn ?? [];
		if (sheet === 'start') {
			for (const f of [...r.features, ...redrew]) startDraft.picked[f.id] = 'unit';
			startDraft.pointsAsked = true;
			notice = `Saved ${r.summary} on the map as areas, each a hydrological unit in the Start sheet: check them, propose the model, then check each unit’s name and area and apply.`;
		} else if (sheet === 'divide') {
			// Each saved piece a new hydrological unit there (#670; divideFlow's NEW_UNIT, written out so that module stays in
			// the sheet's chunk): the editor may pick a unit already in the model instead.
			for (const f of r.features) divideDraft.picked[f.id] = 'new-unit' satisfies DivideChoice;
			for (const f of redrew) if (f.nodeId) divideDraft.picked[f.id] = f.nodeId satisfies DivideChoice;
			notice = `Saved ${r.summary} on the map as areas, each a new hydrological unit in the Divide sheet (or pick the unit it stands for): propose the division, then check each unit’s name and area and apply.`;
		} else {
			if (r.features[0]) await pickInPlace(r.features[0].id);
			notice = `Saved ${r.summary} on the map as areas. Link each to its unit and Use its area, or rename it on its card.`;
		}
		backToSheet = sheet;
		await returnToStart();
	}
	async function pickPiece(key: string) {
		pieceFocus = key;
		await guardedGoto(withParam(page.url, pendingStart ? 'start' : 'divide', '1'), { reset: false });
	}
	$effect(() => {
		// A sheet closed: nothing is lit or waiting to be focused.
		if (!startSheet.open && !divideSheet.open) untrack(() => ((pieceLit = null), (pieceFocus = null)));
	});

	// --- drawing (#326 C1, D1): the draft, the draw bar over the map, and the sheets that save it ---
	const draft = new Draft();
	let mapState = $state<'loading' | 'ready' | 'failed'>('loading');
	let drawSaving = $state(false);
	let drawError = $state<string | null>(null);
	let draftSheetOpen = $state(false);
	let pasteOpen = $state(false);
	/** The features the map draws: the one being edited is drawn as the draft instead. */
	const mapFeatures = $derived(draft.mode === 'edit' && draft.feature ? features.filter((f) => f.id !== draft.feature!.id) : features);
	// What a corner can snap to (#326 C2): every feature on the map (the draft leaves out the one being edited).
	// Not while placing a trace's point: snapping would pull a click inside the water onto a shoreline drawn already.
	$effect(() => {
		draft.snapFeatures = tracing ? [] : features;
	});

	async function afterStart() {
		drawError = null;
		await tick();
		// The map takes the keyboard focus, so Enter adds a corner at once; its label says how.
		if (mapState === 'ready') mapRef?.focusMap();
	}
	/** Draw a shape: the boundary when there is none yet (D4), else a parcel, or the choice given. */
	function startDraw(choiceId?: string) {
		notice = null;
		backToSheet = null;
		measure.cancel();
		delineating = false;
		tracing = false;
		const id = choiceId ?? (boundary ? 'farm_parcel' : 'catchment_boundary');
		draft.draw(DRAW_CHOICES.find((c) => c.id === id));
		void afterStart();
	}
	function startPlace() {
		notice = null;
		backToSheet = null;
		measure.cancel();
		delineating = false;
		tracing = false;
		dividing = false;
		draft.place('gauge');
		void afterStart();
	}
	function startEdit(f: MapFeature) {
		notice = null;
		backToSheet = null;
		measure.cancel();
		delineating = false;
		tracing = false;
		if (draft.edit(f)) void afterStart();
	}
	// --- split a polygon along a drawn line (#326 C2): the cut is drawn as a line, the parts previewed, saved together ---
	let splitOpen = $state(false);
	function startSplit(f: MapFeature) {
		notice = null;
		measure.cancel();
		delineating = false;
		tracing = false;
		if (draft.split(f)) void afterStart();
	}
	async function splitDone(parts: [MapFeature, MapFeature]) {
		const whole = featureName(draft.feature ?? parts[0]);
		await load();
		await pickInPlace(parts[0].id);
		notice = `Split ${whole} in two: ${parts.map((f) => (f.name ? `“${f.name}”` : KIND_LABEL[f.kind].toLowerCase())).join(' and ')}.`;
		// As drafted(): the sheet closes once the pick has landed, so the side column doesn't change under a click.
		splitOpen = false;
		draft.cancel();
	}

	// --- trace a dam (#326 C2): on when the server has water occurrence data; a point inside the water, then the outline as a drawing ---
	let damTrace = $state<DamTraceState | null>(null);
	let damTraceLoaded = $state(false);
	async function loadDamTrace() {
		if (!canEdit) return;
		try {
			damTrace = await api.map.damTraceState(projectId);
		} catch {
			// Unavailable is the same as off: the tool isn't offered.
			damTrace = null;
		} finally {
			damTraceLoaded = true;
		}
	}
	$effect(() => {
		void projectId;
		untrack(loadDamTrace);
	});
	/** The point placed is inside a dam's water, not a feature: the draw bar asks to trace. */
	let tracing = $state(false);
	let minOccurrence = $state<MinOccurrence>(25);
	function startTrace() {
		notice = null;
		measure.cancel();
		delineating = false;
		dividing = false;
		draft.place('dam');
		tracing = true;
		void afterStart();
	}
	$effect(() => {
		if (!draft.active || draft.mode !== 'place') tracing = false;
	});
	/** The server's outline becomes the drawing: a dam, to adjust and save. */
	async function traced(t: DamTraceProposal) {
		traceSheet.open = false;
		tracing = false;
		draft.trace(t.geometry, t);
		mapRef?.frameGeometry(t.geometry);
		// The control that asked (Trace the outline, or the sheet's Trace) is gone: the next step is Save….
		await tick();
		document.querySelector<HTMLElement>('[data-testid="map-draft-save"]')?.focus();
	}
	async function traceAt(at: MapPosition) {
		drawSaving = true;
		drawError = null;
		try {
			await traced(await api.map.traceDam(projectId, { lon: at[0], lat: at[1], minOccurrence }));
		} catch (err) {
			drawError = msg(err);
		} finally {
			drawSaving = false;
		}
	}
	/** Save: a new shape opens its sheet, a new point the Place sheet (with its position); an edit saves at once. */
	async function saveDraft() {
		const g = draft.geometry;
		if (!g) return;
		if (draft.mode === 'draw') {
			draftSheetOpen = true;
			return;
		}
		if (draft.mode === 'split') {
			splitOpen = true;
			return;
		}
		if (draft.mode === 'place' && tracing) {
			if (g.type === 'Point') await traceAt(g.coordinates);
			return;
		}
		if (draft.mode === 'place' && delineating) {
			await openDelineate(g.type === 'Point' ? g.coordinates : null);
			return;
		}
		if (draft.mode === 'place') {
			await guardedGoto(withParam(page.url, 'place', '1'), { reset: false });
			return;
		}
		const f = draft.feature;
		if (!f) return;
		drawSaving = true;
		drawError = null;
		try {
			await api.map.update(projectId, f.id, g.type === 'Point' ? { lon: g.coordinates[0], lat: g.coordinates[1] } : { geometry: g });
			draft.cancel();
			await load();
			await pickInPlace(f.id);
			notice = `Saved the new ${g.type === 'Point' ? 'position' : 'shape'} of ${featureName(f)}.`;
		} catch (err) {
			drawError = msg(err);
		} finally {
			drawSaving = false;
		}
	}
	async function drafted(f: MapFeature) {
		await load();
		await pickInPlace(f.id);
		notice = `Saved ${KIND_LABEL[f.kind].toLowerCase()} ${f.name ? `“${f.name}”` : ''} on the map.`;
		// Closed once the pick has landed: closing first left a moment where the side column then jumped to Details under a click.
		draftSheetOpen = false;
		draft.cancel();
		await returnToStart();
	}
	function pasted(g: MapGeometry) {
		draft.replace(g);
		pasteOpen = false;
		mapRef?.frameGeometry(g);
	}
	function located(at: MapPosition) {
		mapRef?.frameGeometry({ type: 'Point', coordinates: at });
	}

	// --- measure (#326 A7): the drawing mode with a MeasureDraft, nothing saved; anyone may measure ---
	const measure = new MeasureDraft();
	function startMeasure() {
		if (measure.active) return endMeasure();
		notice = null;
		draft.cancel();
		measure.start();
		void afterStart();
	}
	function endMeasure() {
		measure.cancel();
		if (mapState === 'ready') mapRef?.focusMap();
	}
	/** What the map is drawing with: the measurement, else the editor's draft. */
	const mapDraft = $derived(measure.active ? measure : canEdit ? draft : null);

	// --- Download GeoJSON (#326 A7): the loaded features as a file, built here (no route) ---
	function downloadGeoJson() {
		const name = exportFileName(projectName, localIsoDate());
		saveBlob(new Blob([geoJsonText(features)], { type: 'application/geo+json' }), name);
		notice = `Downloaded ${features.length} ${features.length === 1 ? 'feature' : 'features'} as ${name}.`;
	}

	// --- layers (#326 A6): the quaternary outlines, on while `layers=quaternaries` ---
	const quaternaries = new QuaternaryLayer({
		projectId: () => projectId,
		on: () => layersOn(params).has('quaternaries'),
		features: () => features,
		load: api.map.quaternaries
	});

	// --- the river network (#345): its reaches around the catchment, on while `layers=rivers` ---
	/** The map's view, for the River network layer while the project has no features. */
	let mapView = $state<[number, number, number, number] | null>(null);
	/** The map's zoom after its last move: a click sends the channels drawn at it. */
	let mapZoom = $state<number | null>(null);
	/** The least area of the terrain channels drawn at the map's zoom (mapStyle.ts channelMinKm2AtZoom), or undefined before the map reports one. */
	const shownChannelKm2 = () => (mapZoom === null ? undefined : channelMinKm2AtZoom(mapZoom));
	const rivers = new RiverLayer({
		projectId: () => projectId,
		on: () => layersOn(params).has('rivers'),
		features: () => features,
		view: () => mapView,
		load: api.map.rivers,
		add: api.map.addRiver
	});
	/** A reach clicked on the map: picked, and its facts and Add brought into view (as a feature pick shows its card). */
	async function reachFromMap(key: string) {
		rivers.picked = key;
		rivers.addError = null;
		openPanel('layers');
		await tick();
		document.querySelector('[data-testid="map-reach-picked"]')?.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
	}
	async function riverAdded(f: MapFeature) {
		notice = `Added “${f.name}” to the map as a river, from the river network.`;
		await load();
	}

	// --- the hydrological units, the MAP grids and the CHIRPS grid (docs/maps.md): on while `layers=` names them ---
	const unitsOn = $derived(layersOn(params).has('units'));
	const unitsLabelled = $derived(unitsOn ? unitLabels(features) : []);
	// The WAAS 2007 MAP and the CCWR MAP (docs/maps.md § MAP grid): one layer each, toggled on its own.
	const mapGrids = MAP_GRID_KINDS.map(
		(kind) =>
			new MapGridLayer({
				kind,
				projectId: () => projectId,
				on: () => layersOn(params).has(MAP_GRIDS[kind].layer),
				view: () => mapView,
				load: api.map.mapGrid
			})
	);
	// The A-pan grid (docs/maps.md § A-pan grid): a layer toggled on its own. Its state class and toggle load as one
	// chunk after the tab; the layer is made inside this effect, which owns its effects.
	let evaporationGrids = $state.raw<EvaporationGrids | null>(null);
	let evaporationModule = $state.raw<Awaited<ReturnType<typeof loadEvaporationGrids>> | null>(null);
	// A chunk that failed to load is said in the Layers box, with a reload (ChunkFailed; lazy.ts says why not retry).
	let evaporationFailed = $state(false);
	$effect(() => {
		if (!evaporationModule) {
			loadEvaporationGrids().then(
				(m) => (evaporationModule = m),
				() => (evaporationFailed = true)
			);
			return;
		}
		const m = evaporationModule;
		untrack(() => {
			const grids = (['apan'] as const).map(
				(kind) =>
					new m.EvaporationGridLayer({
						kind,
						projectId: () => projectId,
						on: () => layersOn(params).has(m.EVAPORATION_GRID_LAYER[kind]),
						view: () => mapView,
						load: api.map.evaporationGrid
					})
			);
			evaporationGrids = { grids, Toggles: m.default };
		});
	});
	// The regional GR4J prior's donors (docs/maps.md § Prior donors): off unless `layers=donors` (the Regional prior panel
	// links it on), for the target `priorZone=` names (the panel's For; absent: the headline).
	const donorZone = $derived(priorZoneFromUrl(params));
	const priorDonors = new PriorDonorLayer({
		projectId: () => projectId,
		on: () => layersOn(params).has('donors'),
		features: () => features,
		zone: () => donorZone,
		load: (id, zone) => api.gr4jPrior.get(id, { zone })
	});
	const donorTarget = $derived({ zone: donorZone, name: donorTargetName(donorZone, (id) => editor.model.nodes.find((n) => n.id === id)?.name) });
	const chirpsOn = $derived(layersOn(params).has('chirps'));
	const chirpsInView = $derived(chirpsOn ? chirpsCells(mapView) : null);
	const demGrid = new DemGridLayer({
		projectId: () => projectId,
		on: () => layersOn(params).has('demgrid'),
		view: () => mapView,
		load: api.map.demGrid
	});
	/** The DEM grid is offered unless the server is known to have no elevation model (an editor's delineation check says so). */
	const demGridOffered = $derived(!(canEdit && delineationLoaded && !delineation?.available));
	/** The Area fill slider (kept in this browser): the polygons' fill strength. */
	const areaFill = new AreaFill();

	// --- the elevation model's channels (issue #374): drawn while Delineate or Sub-catchments is on, where a click goes,
	// and while the DEM rivers layer is (`layers=channels`, docs/maps.md § The elevation model's channels) ---
	/**
	 * A delineated proposal waits for a decision and no other tool has the map: the channels stay drawn, dimmed, so
	 * the outline can be checked against the terrain it follows; they go once it is accepted or rejected.
	 */
	const reviewingProposal = $derived(!!pendingProposal && !draft.active && !measure.active && !dividing);
	/** The DEM rivers toggle: an editor's, once their delineation check finds an elevation model. */
	const demRiversShown = $derived(demRiversOffered(canEdit, !!delineation?.available));
	/** The layers on, as the Layers button counts them: the DEM rivers (on by default) only where their toggle is offered. */
	const layersCount = $derived([...layersOn(params)].filter((l) => l !== 'channels' || demRiversShown).length);
	/** A tool needs the channels (not the layer): the pill over the map speaks for them; the Layers box speaks for the layer. */
	const toolChannels = $derived(delineating || dividing || reviewingProposal);
	/** The channels precomputed into a static file (PUBLIC_CHANNELS_URL), read before the route, which stays the fallback tile by tile (channelArchive.ts). */
	const channelsUrl = PUBLIC_CHANNELS_URL?.trim() || null;
	const channels = new ChannelLayer({
		projectId: () => projectId,
		on: () => channelsWanted({ offered: demRiversShown, layerOn: layersOn(params).has('channels'), tool: toolChannels }),
		view: () => mapView,
		load: channelsUrl
			? staticChannels({ open: openChannelArchive(channelsUrl), fingerprint: () => delineation?.dataset?.fingerprint, fallback: api.delineation.channels })
			: api.delineation.channels
	});

	// --- the relief: the land shaded from the DEM, on while `layers=relief` (and a DEM is configured) ---
	const relief = $derived(!!terrainUrl && layersOn(params).has('relief'));
	let reliefFailed = $state(false);

	// --- per feature: link, area, delete (from the card and from Every feature) ---
	let busy = $state<string | null>(null);
	let rowError = $state<{ id: string; text: string } | null>(null);
	/** The unit each polygon's area would go to: the one picked, else the linked farm, else the farm that took its area (so In use shows). */
	let areaTarget = $state<Record<string, string>>({});
	const targetOf = (f: MapFeature) =>
		areaTarget[f.id] ?? (f.nodeId && farms.some((n) => n.id === f.nodeId) ? f.nodeId : (farms.find((n) => n.areaSource === 'map' && n.areaFeatureId === f.id)?.id ?? ''));
	/**
	 * Which of a delineated polygon's areas Use takes (195): the editor's pick, else the one the unit already took from
	 * it (so the card opens on what is in use), else gross.
	 */
	let areaBasis = $state<Record<string, MapAreaBasis>>({});
	function basisOf(f: MapFeature): MapAreaBasis {
		if (!offersEffective(f.areaM2, f.nonContributingM2)) return 'gross';
		const picked = areaBasis[f.id];
		if (picked) return picked;
		const t = farms.find((n) => n.id === targetOf(f));
		return t && t.areaSource === 'map' && t.areaFeatureId === f.id && t.areaBasis ? t.areaBasis : 'gross';
	}
	const useM2 = (f: MapFeature) => (f.areaM2 === null ? null : takenAreaM2(f.areaM2, f.nonContributingM2, basisOf(f)));

	/**
	 * A select's change the server refused: the select goes back to the saved value. Its `value` is one-way from the
	 * feature, which a refused save leaves unchanged, so nothing else would undo the choice shown beside the error.
	 */
	const revert = (el: HTMLSelectElement, saved: string) => {
		el.value = saved;
	};

	async function link(f: MapFeature, el: HTMLSelectElement) {
		const nodeId = el.value;
		busy = f.id;
		rowError = null;
		try {
			await api.map.update(projectId, f.id, { nodeId: nodeId || null }).catch((err: unknown) => {
				revert(el, f.nodeId ?? '');
				throw err;
			});
			await load();
		} catch (err) {
			rowError = { id: f.id, text: msg(err) };
		} finally {
			busy = null;
		}
	}

	/** Where a dam stands against its river (194): Start and Divide place a water user at the dam by this, '' leaving it to its outline. */
	async function setDamPosition(f: MapFeature, el: HTMLSelectElement) {
		const value = el.value;
		busy = f.id;
		rowError = null;
		try {
			await api.map.update(projectId, f.id, { damPosition: value === 'on_channel' || value === 'off_channel' ? value : null }).catch((err: unknown) => {
				revert(el, f.damPosition ?? '');
				throw err;
			});
			await load();
		} catch (err) {
			rowError = { id: f.id, text: msg(err) };
		} finally {
			busy = null;
		}
	}

	async function acceptArea(f: MapFeature) {
		const nodeId = targetOf(f);
		const n = farms.find((x) => x.id === nodeId);
		const m2 = useM2(f);
		if (!n || f.areaM2 === null || m2 === null) return;
		const basis = basisOf(f);
		// A delineated polygon with pans says which of its areas this is (195), so the choice is never silent.
		const which = offersEffective(f.areaM2, f.nonContributingM2)
			? basis === 'effective'
				? `its effective area, without the ${fmtNum(f.nonContributingM2! / 1e6, 3)} km² draining into pans`
				: `its gross area, the ${fmtNum(f.nonContributingM2! / 1e6, 3)} km² draining into pans included`
			: 'computed on the server';
		const ok = await confirmDialog({
			title: `Set ${n.name}’s area from the map?`,
			message: `${n.name}’s catchment area changes from ${fmtNum(n.areaKm2, 3)} km² to ${fmtNum(m2 / 1e6, 3)} km², the area of ${f.name ? `“${f.name}”` : 'this polygon'}, ${which}. The change is saved to the model now and recorded in History; the next run uses it.`,
			confirmLabel: 'Use this area'
		});
		if (!ok) return;
		busy = f.id;
		rowError = null;
		try {
			const r = await api.map.areaFromMap(projectId, nodeId, f.id, basis);
			notice = runNotice = `${n.name}’s area is now ${fmtNum(r.areaKm2, 3)} km², from the map${r.areaBasis === 'effective' ? ' (effective, without what drains into pans)' : ''}.`;
			await Promise.all([load(), onModelChanged()]);
		} catch (err) {
			rowError = { id: f.id, text: msg(err) };
		} finally {
			busy = null;
		}
	}

	async function remove(f: MapFeature) {
		const used = farms.filter((n) => n.areaFeatureId === f.id);
		const ok = await confirmDialog({
			title: `Delete ${f.name ? `“${f.name}”` : KIND_LABEL[f.kind].toLowerCase()}?`,
			message: `It goes from the map.${used.length ? ` ${used.map((n) => n.name).join(', ')} keep${used.length === 1 ? 's' : ''} the area taken from it.` : ''}`,
			confirmLabel: 'Delete',
			danger: true
		});
		if (!ok) return;
		busy = f.id;
		// Read before the reload: once it's gone, nothing in the list is picked, but the URL still names it.
		const wasPicked = selectedId === f.id;
		try {
			await api.map.remove(projectId, f.id);
			await load();
			if (wasPicked) await pickInPlace(null);
		} catch (err) {
			rowError = { id: f.id, text: msg(err) };
		} finally {
			busy = null;
		}
	}

	let mapRef = $state<{ showAll: () => void; frameGeometry: (g: MapGeometry) => void; focusMap: () => void; frameBox: (b: readonly [number, number, number, number], maxZoom?: number) => void }>();

	// --- the key: the map's own colours (mapStyle.ts), in the app's theme, following it when it changes ---
	let dark = $state(appIsDark());
	$effect(() => watchAppTheme(() => (dark = appIsDark())));
	/** While the channels are drawn, the lines on the map in words (the bars and the Key say the same). */
	const lineItems = $derived(channels.on ? delineationLines({ channels: channelColour(dark), riverNetwork: layersOn(params).has('rivers') ? riverNetworkColour(dark) : null }) : null);
	const key = $derived(
		presentKey(
			keyGroups(overlayColours(dark), {
				riverNetwork: layersOn(params).has('rivers') ? riverNetworkColour(dark) : null,
				channels: channels.on ? channelColour(dark) : null,
				donors: priorDonors.view?.kind === 'donors' ? donorColour(dark) : null
			}),
			features
		)
	);
	// The prior's donors framed once per answer after the layer turns on (the target and every donor in view); off clears it.
	let donorsFramed = '';
	$effect(() => {
		const v = priorDonors.view;
		const asked = priorDonors.asked;
		if (!priorDonors.on) {
			donorsFramed = '';
			return;
		}
		if (v?.kind !== 'donors' || mapState !== 'ready' || !mapRef || asked === donorsFramed) return;
		donorsFramed = asked;
		mapRef.frameBox(donorBbox(v), DONOR_FRAME_MAX_ZOOM);
	});

	// --- results on the map (#326 A1): the measure and run from the URL, each unit's and gauge's figure, the fills ---
	const results = new MapResults({
		projectId: () => projectId,
		runs: () => runs,
		role: () => role,
		nodes: () => editor.model.nodes,
		features: () => features,
		params: () => params,
		dark: () => dark,
		settings: () => settings
	});

	// --- Layers and Key: tabs in the side column on a wide page with features (until 2026-10-03 boxes over the map's corners);
	// disclosures over the map otherwise (a phone, an empty map, the Sub-catchments panel taking the column over) ---
	const panelsInSide = $derived(wide && features.length > 0 && !(canEdit && dividing));
	const sideTabs = $derived(panelsInSide ? [...SIDE_TABS, ...PANEL_TABS] : SIDE_TABS);
	// The column stops showing them (narrowed, emptied, dividing) while one is picked: back to the list.
	$effect(() => {
		if (!panelsInSide && (sideTab === 'layers' || sideTab === 'key')) untrack(() => (sideTab = 'features'));
	});
	// And while it shows them, the panels over the map are folded, so narrowing never brings back one opened long before.
	$effect(() => {
		if (!panelsInSide) return;
		untrack(() => {
			layersOpen = false;
			if (keyChoice) keyChoice = false;
		});
	});
	/** The tab the map's Layers or Key button took over from, for its second press (and Escape) to give back. */
	let tabBefore: SideTab = 'features';
	let layersOpen = $state(false);
	/**
	 * The Key starts folded everywhere (until 2026-10-03 it opened by default over a wide map showing a run's results): beside the
	 * column the list keeps the first view, and over the map (a phone, an empty map, dividing) it would cover what is under it.
	 */
	let keyChoice = $state(false);
	/** On a narrow map (a window narrowed with both open, too) the Key gives way to an open Layers panel. */
	const keyOpen = $derived(keyChoice && (wide || !layersOpen));
	/** Shown where they are now: the tab picked, or the panel open over the map. */
	const layersShown = $derived(panelsInSide ? sideTab === 'layers' : layersOpen);
	const keyShown = $derived(panelsInSide ? sideTab === 'key' : keyOpen);
	/** On a narrow map the two panels would overlap: opening one folds the other. */
	function openPanel(which: 'layers' | 'key', on = true) {
		if (panelsInSide) {
			if (on && sideTab !== which) {
				if (sideTab !== 'layers' && sideTab !== 'key') tabBefore = sideTab;
				sideTab = which;
			} else if (!on && sideTab === which) sideTab = tabBefore;
			return;
		}
		if (which === 'layers') layersOpen = on;
		else keyChoice = on;
		if (on && !wide) {
			if (which === 'layers') keyChoice = false;
			else layersOpen = false;
		}
	}
	let layersBtn: HTMLButtonElement | undefined = $state();
	let keyBtn: HTMLButtonElement | undefined = $state();
	function panelKey(e: KeyboardEvent, which: 'layers' | 'key') {
		if (e.key !== 'Escape') return;
		e.preventDefault();
		e.stopPropagation();
		openPanel(which, false);
		(which === 'layers' ? layersBtn : keyBtn)?.focus();
	}
	/** The tool palette's size: the picked name and the Key panel keep clear of it. */
	let toolsW = $state(0);
	/** The Layers button's width (its count badge widens it): on a narrow map the picked name stops short of it (--layers-clear). */
	let layersW = $state(0);
	let toolsH = $state(0);
	/** The map's bottom-left corner (Show everything, Key, and the Key's panel while it is open over the map), which the attribution keeps clear of (.map-body's --foot-w, --foot-h). */
	let footW = $state(0);
	let footH = $state(0);
	/** The search box's height over the map's top edge, and its open list's: the picked name and the tool strip start under the box
	    and its lines; the list covers them while it's open, as a list under a box does. */
	let searchH = $state(0);
	let searchListH = $state(0);
	const strip = $derived(
		toolStrip({
			measuring: measure.active,
			mode: canEdit ? draft.mode : null,
			delineating,
			dividing,
			tracing,
			traced: !!draft.traced,
			featureName: draft.feature ? featureName(draft.feature) : null
		})
	);
	const setupSteps = $derived(
		canEdit && data ? mapSetupSteps({ boundaryName: boundary ? featureName(boundary) : null, rain: boundary ? rainReads : null, canDelineate: !!delineation?.available, data: dataItems }) : null
	);
	const rainLink = $derived(
		boundary && (rainReads === 'none' || rainReads === 'changed')
			? { href: '?tab=series&rain=boundary#data-feeds', text: rainReads === 'none' ? 'Set up the rain feed from the boundary' : 'Propose its cells again' }
			: null
	);

	// --- the window fit: the layout is the height left below its top edge (ui-playbook § 2, as the Network) ---
	let layoutEl: HTMLDivElement | undefined = $state();
	let layoutTop = $state(0);
	$effect(() => {
		if (!layoutEl) return;
		const measure = () => {
			if (layoutEl) layoutTop = layoutEl.getBoundingClientRect().top + window.scrollY;
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(document.body);
		return () => ro.disconnect();
	});

	// --- the section header: the context line and the actions ---
	$effect(() => fillHeader({ context: headerContext, actions: headerActions, status: setupSteps ? headerStatus : undefined }));
</script>

{#snippet drawBar()}
	<DrawBar
		{draft}
		mapStatus={mapState}
		saving={drawSaving}
		error={drawError}
		onsave={saveDraft}
		onpaste={() => (pasteOpen = true)}
		oncoords={() =>
			tracing ? guardedGoto(withParam(page.url, 'trace', '1'), { reset: false }) : delineating ? openDelineate(draft.coords[0] ?? null) : guardedGoto(withParam(page.url, 'place', '1'), { reset: false })}
		onlocated={located}
		{delineating}
		{tracing}
		onsubcatchments={startDividing}
		lines={lineItems}
		bind:minOccurrence
	/>
{/snippet}

{#snippet headerContext()}<span data-testid="map-summary">{data ? headerLine(features, nodes) : 'Loading the map…'}</span>{/snippet}
{#snippet headerStatus()}
	{#if setupSteps}
		<MapSetupPill
			steps={setupSteps}
			{rainLink}
			uploadHref={withParam(page.url, 'upload', '1')}
			ondrawboundary={draft.mode !== 'draw' ? () => startDraw('catchment_boundary') : null}
			ondelineate={delineation?.available && !delineating ? startDelineate : null}
			startHref={dataItems ? withParam(page.url, 'start', '1') : null}
		/>
	{/if}
{/snippet}
<!-- The page's actions only: the map's tools are on the map (MapToolPalette). -->
{#snippet headerActions()}
	{#if canEdit}
		<a class="btn" href={withParam(page.url, 'upload', '1')} data-testid="map-open-upload">Upload map file</a>
		{#if canStart}
			<a class="btn" href={withParam(page.url, 'start', '1')} data-testid="map-start-open">{pendingStart ? 'Review the proposed model' : 'Start from the map'}</a>
		{/if}
		{#if canDivide && !pendingDivide}
			<!-- Divide the model (#326 C3's follow-up): a sheet over the page, as Start from the map is for an empty model. -->
			<a class="btn" href={withParam(page.url, 'divide', '1')} title="Each unit’s area from its boundary on the map; the elevation model orders and checks them" data-testid="map-divide-open">Divide the model</a>
		{/if}
	{/if}
{/snippet}

<!-- What a feature stands for: a select of fitting nodes for editors, else the node's name. -->
{#snippet standsFor(f: MapFeature)}
	{@const nodeKinds = KIND_NODES[f.kind]}
	{#if canEdit && nodeKinds.length}
		<select class="cap" aria-label="What {featureName(f)} stands for" value={f.nodeId ?? ''} disabled={busy === f.id} onchange={(e) => link(f, e.currentTarget)}>
			<option value="">Nothing</option>
			{#each nodes.filter((n) => nodeKinds.includes(n.kind)) as n (n.id)}<option value={n.id}>{n.name}</option>{/each}
		</select>
	{:else}
		{f.nodeName ?? '–'}
	{/if}
{/snippet}

<!-- A dam outline's position against its river (194): a select for editors, else its words. Start and Divide place a water user at the dam by it (a dam that is part of a unit is never placed, start-16). -->
{#snippet damPosition(f: MapFeature)}
	{#if canEdit}
		<select class="cap" aria-label="Where {featureName(f)} stands against its river" aria-describedby="{uid}-dam-position" value={f.damPosition ?? ''} disabled={busy === f.id} onchange={(e) => setDamPosition(f, e.currentTarget)} data-testid="map-dam-position">
			{#each ['', 'on_channel', 'off_channel'] as const as v (v)}<option value={v}>{DAM_POSITION_LABEL[v]}</option>{/each}
		</select>
		<p class="hint muted" id="{uid}-dam-position">For your records, and for a water user placed at the dam in Start or Divide; unsaid, its outline decides. Its unit’s composite dam takes the shares of upstream inflow and runoff you enter on the unit.</p>
	{:else}
		<span data-testid="map-dam-position">{DAM_POSITION_LABEL[f.damPosition ?? '']}</span>
	{/if}
{/snippet}

<!-- Area into the model: a unit and Use, for a parcel or an "other" polygon only (never a dam or the boundary). -->
{#snippet areaInto(f: MapFeature)}
	{#if takesArea(f) && farms.length}
		{@const target = farms.find((n) => n.id === targetOf(f))}
		<span class="area-into">
			<select class="cap" aria-label="Hydrological unit to take {f.name || 'this polygon'}’s area" bind:value={() => targetOf(f), (v) => (areaTarget[f.id] = v)} disabled={busy === f.id}>
				<option value="">Choose a unit…</option>
				{#each farms as n (n.id)}<option value={n.id}>{n.name} ({fmtNum(n.areaKm2, 3)} km²)</option>{/each}
			</select>
			{#if offersEffective(f.areaM2, f.nonContributingM2)}
				<!-- A delineated polygon with pans (195): gross (the default) or effective, never chosen silently. -->
				<select
					class="cap"
					aria-label="Which of {f.name || 'this polygon'}’s areas"
					bind:value={() => basisOf(f), (v) => (areaBasis[f.id] = v)}
					disabled={busy === f.id}
					data-testid="map-area-basis"
				>
					{#each basisOptions(f.areaM2!, f.nonContributingM2!, 3) as o (o.value)}<option value={o.value}>{o.label}</option>{/each}
				</select>
			{/if}
			<button
				type="button"
				class="btn btn-sm"
				disabled={!target || busy === f.id || editor.dirty || (target && alreadyAccepted(target, f, basisOf(f)))}
				aria-describedby={editor.dirty ? `${uid}-dirty` : undefined}
				onclick={() => acceptArea(f)}
			>
				{target && alreadyAccepted(target, f, basisOf(f)) ? 'In use' : `Use ${areaText(useM2(f))}`}
			</button>
		</span>
	{:else}
		<span class="muted">–</span>
	{/if}
{/snippet}

{#snippet deleteButton(f: MapFeature)}
	<button type="button" class="btn btn-sm btn-ghost" disabled={busy === f.id} onclick={() => remove(f)} aria-label="Delete {featureName(f)}">Delete</button>
{/snippet}

{#snippet dirtyHint()}
	{#if canEdit && editor.dirty}
		<p class="hint muted" id="{uid}-dirty">Save or discard your model changes first: an area from the map is saved to the model straight away.</p>
	{/if}
{/snippet}

<!-- The picked feature's figure from the run the map shows (#326 A1): the measure's, or a gauge's EWR, in words with its band. -->
{#snippet resultFacts(f: MapFeature)}
	{@const z = results.zoneOn ? featureZone(f, results.zoneBy) : null}
	{#if z}
		<dt>Calibration zone</dt>
		<dd data-testid="map-card-zone">{z}</dd>
	{/if}
	{@const r = results.ready ? featureResult(f, results.unitBy, results.ewrBy) : null}
	{#if r}
		<dt>{r.measure === 'ewr' ? 'EWR' : viewLabel(results.view)}</dt>
		<dd data-testid="map-card-result" data-band={r.band}>{r.label} · {BAND_WORD[r.band].toLowerCase()}</dd>
		{#if r.measure !== 'ewr' && results.ewrBy.get(f.nodeId ?? '')}
			{@const e = results.ewrBy.get(f.nodeId ?? '')!}
			<dt>EWR</dt>
			<dd data-testid="map-card-ewr" data-band={e.band}>{e.label} · {BAND_WORD[e.band].toLowerCase()}</dd>
		{/if}
	{/if}
{/snippet}

<!-- The unit's area, typed or from the map (E6), in words. -->
{#snippet unitArea(f: MapFeature)}
	{@const s = areaSourceOf(f, nodes)}
	{#if s}
		{s.node.name}: {fmtNum(s.node.areaKm2, 3)} km²{basisNote(s.node.areaBasis) ? ` (${basisNote(s.node.areaBasis)})` : ''} ·
		{#if s.source === 'this'}<span class="badge">From the map</span> this {KIND_LABEL[f.kind].toLowerCase()}{#if s.earlier}’s earlier outline{/if}
		{:else if s.source === 'other'}
			{@const other = s.node.areaFeatureId ? featureById.get(s.node.areaFeatureId) : undefined}
			<span class="badge">From the map</span> {other ? `“${featureName(other)}”` : 'a feature since deleted'}
		{:else}typed{/if}
	{/if}
{/snippet}

<!-- The picked feature: its facts and, for editors, its tools. -->
{#snippet pickedCard()}
	{#if picked}
		<h2 class="card-h">{featureName(picked)}</h2>
		<dl class="facts">
			<dt>Kind</dt>
			<dd>{KIND_LABEL[picked.kind]}</dd>
			<dt>{picked.geometry.type === 'Point' ? 'Position' : isPolygon(picked.geometry) ? 'Area' : 'Shape'}</dt>
			<dd>{featureSummary(picked)}</dd>
			{#if KIND_NODES[picked.kind].length}
				<dt>Stands for</dt>
				<dd>{@render standsFor(picked)}</dd>
			{/if}
			{#if takesDamPosition(picked)}
				<dt>Siting <HelpTip key="dam-siting" /></dt>
				<dd>{@render damPosition(picked)}</dd>
			{/if}
			{@render resultFacts(picked)}
			{#if areaSourceOf(picked, nodes)}
				<dt>Unit’s area</dt>
				<dd data-testid="map-card-area-source">{@render unitArea(picked)}</dd>
			{/if}
			{#if canEdit && takesArea(picked) && farms.length}
				<dt>Area into the model <HelpTip key="map-area" /></dt>
				<dd>{@render areaInto(picked)}</dd>
			{/if}
			{#if picked.sourceId && sourceName.get(picked.sourceId)}
				<dt>From</dt>
				<dd class="file">{sourceName.get(picked.sourceId)}</dd>
			{/if}
		</dl>
		{#if picked.kind === 'catchment_boundary' && boundaryNext}
			<!-- Accepting a boundary saves a map feature only: what it is, and the step that makes it the model's units. -->
			<div class="next-step" data-testid="map-boundary-next">
				<p class="small">{boundaryNext.text}</p>
				<a class="btn btn-sm btn-primary" href={withParam(page.url, boundaryNext.sheet, '1')} data-testid="map-boundary-next-open">{boundaryNext.label}</a>
			</div>
		{/if}
		{@render dirtyHint()}
		{#if rowError?.id === picked.id}<p class="err" role="alert">{rowError.text}</p>{/if}
		{#if canEdit}
			<div class="card-actions">
				{#if editableCorners(picked.geometry) && !(draft.mode === 'edit' && draft.feature?.id === picked.id)}
					{@const target = picked}
					<button type="button" class="btn btn-sm" onclick={() => startEdit(target)} data-testid="map-edit-shape">
						{picked.geometry.type === 'Point' ? 'Move the point' : 'Edit the shape'}
					</button>
				{/if}
				{#if editableCorners(picked.geometry)?.shape === 'polygon' && draft.mode !== 'split'}
					{@const target = picked}
					<button type="button" class="btn btn-sm" onclick={() => startSplit(target)} data-testid="map-split-shape">Split along a line</button>
				{/if}
				{@render deleteButton(picked)}
			</div>
		{/if}
	{:else}
		<p class="muted small pick-hint">Select a feature on the map or in the list to see it here.</p>
	{/if}
{/snippet}

<!-- Nothing on the map yet: the ways in, delineating and drawing first (#326 D4). -->
{#snippet emptyState()}
	<!-- The empty state leads with drawing (#326 D4); uploading a file is the other way in. -->
	<div class="pick-hint" data-testid="map-no-boundary">
		<p class="empty-line">
			Nothing on the map yet.{canEdit && delineationLoaded
				? delineation?.available
					? ' Start with the catchment: delineate it from its outlet on the river, or draw its boundary.'
					: ' Start with the catchment boundary: draw it on the map.'
				: ''}
		</p>
		{#if canEdit && delineationLoaded}
			<p class="empty-line ways">
				{#if delineation?.available}
					<button type="button" class="btn btn-primary" onclick={startDelineate} data-testid="map-empty-delineate">Delineate from the outlet</button>
				{/if}
				<button type="button" class={delineation?.available ? 'btn' : 'btn btn-primary'} onclick={() => startDraw('catchment_boundary')} data-testid="map-draw-boundary">Draw the boundary</button>
			</p>
			<p class="empty-line small muted">Or <a href={withParam(page.url, 'upload', '1')}>upload it from a file</a> (GeoJSON, KML or a zipped shapefile), or place a point.</p>
			{#if canStart}
				<p class="empty-line small">
					<a href={withParam(page.url, 'start', '1')} data-testid="map-empty-start">Start the model from the map</a>: the boundary, then each unit’s own boundary, and the app proposes their order and links the dams and pumps inside each.
				</p>
			{/if}
		{/if}
	</div>
{/snippet}

{#snippet layersBody()}
	<MapLayers
		{quaternaries}
		{rivers}
		{dark}
		{canEdit}
		onriveradded={riverAdded}
		onshowfeature={(id) => void selectFromList(id)}
		relief={terrainUrl ? { on: relief, failed: reliefFailed } : null}
		units={{ on: unitsOn, labels: unitsLabelled }}
		{mapGrids}
		evaporationGrids={evaporationFailed ? 'failed' : evaporationGrids}
		chirps={{ on: chirpsOn, cells: chirpsInView }}
		labels={!!glyphs}
		demGrid={demGridOffered ? demGrid : null}
		{priorDonors}
		{donorTarget}
		onframedonor={(d) => mapRef?.frameBox([d.lon, d.lat, d.lon, d.lat], DONOR_PICK_MAX_ZOOM)}
		demRivers={demRiversShown ? { on: layersOn(params).has('channels'), announce: layerAsked(params, 'channels'), layer: channels } : null}
		{areaFill}
	/>
{/snippet}
{#snippet keyBody()}
	<MapKeyRow {results} {key} {features} {canEdit} {dark} />
{/snippet}

<div class="map-page" data-ready={data ? 'true' : undefined} bind:clientWidth={pageWidth}>
	<!-- What the last action did (an import, a save, a split): a toast over the page's foot, so it never pushes the map down. It stays until
	     Dismiss, the next one, or a tool starting. The live region is always there, so each new one is announced. -->
	<div class="toast-wrap" role="status">
		{#if notice}
			<p class="toast" data-testid="map-notice">
				<span>{notice}{#if notice === runNotice}{' '}<a href="?tab=runs">Run the model</a> to see its effect.{/if}</span>
				{#if noticeNext && noticeNext.text === notice}
					<a class="btn btn-sm btn-ghost toast-next" href={withParam(page.url, noticeNext.step.sheet, '1')} onclick={() => (delineateFromNotice = noticeNext?.step.sheet === 'delineate')} data-testid="map-notice-next">{noticeNext.step.label}</a>
				{/if}
				<button type="button" class="btn btn-sm btn-ghost" onclick={() => (notice = null)}>Dismiss</button>
			</p>
		{/if}
	</div>
	{#if pendingProposal && canEdit && !delineateSheet.open}
		<p class="alert alert-info slim" data-testid="map-delineation-pending">
			A delineated catchment ({fmtNum(pendingProposal.areaM2 / 1e6, 2)} km²) is drawn dashed on the map over the terrain channels it follows, waiting for your decision.
			<a class="btn btn-sm" href={withParam(page.url, 'delineate', '1')}>Review it</a>
		</p>
	{/if}
	{#if (pendingStart || pendingDivide) && canEdit && !startSheet.open && !divideSheet.open}
		<!-- An open start or division is drawn piece by piece: say so in words, and how to read it (the sheet's cards are its key). -->
		<p class="alert alert-info slim" data-testid="map-pieces-pending">
			{pendingStart ? 'A proposed model' : 'A proposed division of the model'} is drawn on the map piece by piece, each piece tinted and numbered as its card in the sheet (R: the rest of the catchment), waiting for your decision.
			<a class="btn btn-sm" href={withParam(page.url, pendingStart ? 'start' : 'divide', '1')} data-testid="map-pieces-review">Review it</a>
		</p>
	{/if}
	<!-- Whether a rain feed reads the boundary (#326 B-rain): the Getting started pill's second step. -->
	{#if data && boundary && canEdit}<MapRainLink {projectId} {boundary} bind:reads={rainReads} />{/if}

	<LoadState {loading} {error} retry={load}>
		{#if data}
			<div class="map-layout" class:empty={!features.length} bind:this={layoutEl} style:--layout-top="{layoutTop}px">
				<section class="panel map-card" aria-label="Map">
					{#if measure.active}
						<Lazy load={loadMeasureBar}>{#snippet children(MeasureBar)}<MeasureBar {measure} ondone={endMeasure} />{/snippet}</Lazy>
					{/if}
					{#if canEdit && dividing && !wide}
						<Lazy load={loadClickBar}>{#snippet children(ClickBar)}<ClickBar {divider} pieces={clickPieces?.pieces ?? []} placement="above" mapStatus={mapState} ondone={doneDividing} onsave={saveClicks} onlit={(k) => (clickLit = k)} onone={toOneCatchment} lines={lineItems} within={clickWithin} />{/snippet}</Lazy>
					{:else if canEdit && draft.active && !dividing && !wide}
						<!-- A narrow page: above the map (the side column is below it there). On a wide page, the side column. -->
						{@render drawBar()}
					{/if}
					<div class="map-body" data-channel-tiles={channels.on ? channels.tileCount : undefined} data-channels={channels.on ? (reviewingProposal ? 'dim' : 'on') : undefined} style:--map-inset-left={toolsW ? `${toolsW + 8}px` : null} style:--layers-clear={layersW ? `${layersW + 26}px` : null} style:--map-inset-top={mapState === 'ready' && searchH ? `${searchH - searchListH + 6}px` : null} style:--foot-w={footW ? `calc(${footW}px + 0.6rem + 6px)` : null} style:--foot-h={footH ? `calc(${footH}px + 0.6rem + 6px)` : null} style:min-height={toolsH ? `calc(${toolsH}px + 4rem)` : null}>
						<!-- At least the tools' height and the key row under them, so the tool column stays inside the card while the map's chunk loads or when it fails (on a phone it ran over the Features list, issue #521). -->
						<!-- The tools, on the map's left edge where they act (until 2026-10-02, buttons in the header). -->
						{#if mapState !== 'failed' || canEdit}
							<div class="tools-at ov" bind:clientWidth={toolsW} bind:clientHeight={toolsH}>
								<MapToolPalette
									{canEdit}
									showMeasure={mapState !== 'failed'}
									measuring={measure.active}
									measureDisabled={draft.active}
									drawing={draft.mode === 'draw'}
									placing={draft.mode === 'place' && !delineating && !tracing && !dividing}
									delineate={delineation?.available ? { on: delineating || dividing } : null}
									trace={damTrace?.available ? { on: tracing } : null}
									onmeasure={startMeasure}
									ondraw={() => startDraw()}
									onplace={startPlace}
									ondelineate={() => (dividing ? doneDividing() : startDelineate())}
									ontrace={startTrace}
								/>
							</div>
						{/if}
						{#if mapState === 'ready'}
							<!-- Find the area before drawing or starting (issue #523 C5): over the map's top edge, between the tools and the zoom
							     buttons, so it costs the map no height (until 2026-10-12 a row above the map). Our own reference tables only; the
							     view moves, nothing is saved. Once the map is drawn (there is a view to move); without WebGL there is none. The
							     picked name and the tool strip start under it (--map-inset-top). -->
							<div class="search-at ov" bind:clientHeight={searchH}>
								<MapSearch
									{projectId}
									bind:listHeight={searchListH}
									onpick={(h) => {
										const f = frameFor(h);
										mapRef?.frameBox(f.bbox, f.maxZoom);
									}}
								/>
							</div>
						{/if}
						<div class="map-top ov">
							{#if strip}
								<!-- The tool that's on, where the eye is; the bar above says how to use it (hidden from assistive tech: the bar's heading names it). -->
								<p class="map-pill strip small" aria-hidden="true" data-testid="map-tool-strip">{strip}</p>
							{/if}
							{#if dividing && divider.busy === 'pieces'}
								<p class="map-pill small" aria-hidden="true" data-testid="map-click-busy">Working out the sub-catchments…</p>
							{:else if channels.on && toolChannels && (channels.noView || channels.zoomIn || channels.error || channels.paused || channels.loading)}
								<!-- Only what needs saying: the bars and the Key already say what the terrain channels are. -->
								<p class="map-pill channel-note small" role="status" data-testid="map-channels-note">
									<span class="swatch" aria-hidden="true" style:background={channelColour(dark)}></span>
									{#if channels.noView}
										The terrain channels are drawn on the map, which isn’t showing here.
									{:else if channels.zoomIn}
										{reviewingProposal ? 'Zoom in to see the terrain channels the outline follows.' : 'Zoom in to see the terrain channels.'}
									{:else if channels.paused}
										New terrain channels are paused for this hour; delineation still works.
									{:else if channels.error}
										<span class="err">The terrain channels couldn’t be drawn: {channels.error}</span>
									{:else}
										Drawing the terrain channels…
									{/if}
								</p>
							{/if}
						</div>
						<!-- Layers (#326 A6, #345; a box in the side column until 2026-10-02): under the zoom buttons, its panel over the map's right edge. -->
						<!-- svelte-ignore a11y_no_static_element_interactions -->
						<div class="layers-at ov" onkeydown={(e) => panelKey(e, 'layers')}>
							<button type="button" class="btn btn-sm map-ctl" aria-expanded={layersShown} aria-controls={panelsInSide ? `${uid}-panel-layers` : `${uid}-layers`} bind:this={layersBtn} bind:offsetWidth={layersW} onclick={() => openPanel('layers', !layersShown)} data-testid="map-layers-toggle">
								<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" class="ctl-ic"><path d="m10 3 7 3.8-7 3.8-7-3.8z" /><path d="m3 10.4 7 3.8 7-3.8" /><path d="m3 13.8 7 3.8 7-3.8" /></svg>
								Layers{#if layersCount}<span class="ctl-count" aria-hidden="true">{layersCount}</span><span class="visually-hidden">{` (${layersCount} on)`}</span>{/if}
							</button>
							{#if canEdit && !tilesUrl && !layersShown}
								<!-- An operator's matter (docs/maps.md says how to serve a basemap): a small note under Layers, never a line above the map. Owners and editors only. -->
								<p class="map-chip small" data-testid="map-no-tiles">No basemap configured (docs/maps.md)</p>
							{/if}
							{#if !panelsInSide}
								<div class="panel-over layers-panel" id="{uid}-layers" hidden={!layersOpen}>
									{@render layersBody()}
								</div>
							{/if}
						</div>
						<!-- svelte-ignore a11y_no_static_element_interactions -->
						<div class="foot-at ov" onkeydown={(e) => panelKey(e, 'key')} style:--tools-h="{toolsH}px" bind:clientWidth={footW} bind:clientHeight={footH}>
							<!-- The key (#326 E7, A1; a row under the map until 2026-10-02): what the areas are coloured by, which run, and what each colour means. -->
							<!-- Focusable: it can scroll on a short map with nothing to focus inside (ui-playbook § 5). -->
							{#if !panelsInSide}
								<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
								<div class="panel-over key-panel" id="{uid}-key" hidden={!keyOpen} role="region" aria-label="Map key" tabindex="0">
									{@render keyBody()}
								</div>
							{/if}
							<div class="foot-row">
								{#if features.length && mapState === 'ready'}
									<!-- On the map, not the header: the map's own view action (issue #374). -->
									<button type="button" class="btn btn-sm map-ctl" onclick={() => mapRef?.showAll()} data-testid="map-show-everything">Show everything</button>
								{/if}
								<button type="button" class="btn btn-sm map-ctl" aria-expanded={keyShown} aria-controls={panelsInSide ? `${uid}-panel-key` : `${uid}-key`} bind:this={keyBtn} onclick={() => openPanel('key', !keyShown)} data-testid="map-key-toggle">
									Key{#if results.on || results.zoneOn}<span class="ctl-sub">· {viewLabel(results.view)}</span>{/if}
								</button>
							</div>
						</div>
						<Lazy load={loadMap}>
							{#snippet children(CatchmentMap)}
								<CatchmentMap
									bind:this={mapRef}
									features={mapFeatures}
									{selectedId}
									onselect={select}
									{tilesUrl}
									label="Map of the catchment"
									fills={results.fills}
									fill
									draft={mapDraft}
									{glyphs}
									quaternaries={quaternaries.outlines}
									pickedQuaternary={quaternaries.picked}
									onquaternary={(code) => (quaternaries.picked = code)}
									rivers={rivers.reaches}
									channels={channels.lines}
									channelsDim={reviewingProposal}
									riversCredit={rivers.credited}
									pickedReach={rivers.picked}
									onreach={reachFromMap}
									{terrainUrl}
									{relief}
									onreliefError={() => (reliefFailed = true)}
									onstatus={(s) => (mapState = s)}
									onview={(b, z) => {
										mapView = b;
										mapZoom = z;
									}}
									proposal={clickPieces ?? pendingProposal ?? pieces}
									onpiecehover={(k) => (dividing ? (clickLit = k) : (pieceLit = k))}
									onpiecepick={canEdit && !dividing ? pickPiece : undefined}
									units={unitsLabelled}
									waasGrid={mapGrids[0]!.draw}
									ccwrGrid={mapGrids[1]!.draw}
									apanGrid={evaporationGrids?.grids[0]?.draw ?? null}
									chirps={chirpsInView}
									demGrid={demGrid.points}
									donors={priorDonors.view}
									fillScale={areaFill.scale}
								/>
							{/snippet}
						</Lazy>
					</div>
				</section>

				<aside class="map-side" aria-label="Features">
					{#if canEdit && draft.active && !dividing && wide}
						<!-- Drawing, beside the map: the drawing's controls at the column's head, so nothing sits above or over the map;
						     the tabs stay below them (Layers and Key while drawing), and they go on Finish or Cancel (2026-10-03). -->
						<div class="panel side-box card draw-panel" data-testid="map-draw-side">
							{@render drawBar()}
						</div>
					{/if}
					{#if canEdit && dividing && wide}
						<!-- Beside the map: the clicks' key takes the column over, so the map keeps its height. -->
						<div class="panel side-box card click-panel">
							<Lazy load={loadClickBar}>{#snippet children(ClickBar)}<ClickBar {divider} pieces={clickPieces?.pieces ?? []} placement="side" mapStatus={mapState} ondone={doneDividing} onsave={saveClicks} onlit={(k) => (clickLit = k)} onone={toOneCatchment} lines={lineItems} within={clickWithin} />{/snippet}</Lazy>
						</div>

					{:else if !features.length}
						<section class="panel side-box card" aria-label="Picked feature" data-testid="map-feature-card" bind:this={cardEl}>
							{@render emptyState()}
						</section>
					{:else}
						<!-- One thing at a time: the picked feature, every feature, or the checks (until 2026-10-02 stacked, each squeezing the others). -->
						<div class="panel side-box side-tabs">
							<div class="tabs" role="tablist" aria-label="Side panel" data-testid="map-side-tabs">
								{#each sideTabs as t (t.id)}
									<button
										type="button"
										role="tab"
										class="tab"
										id="{uid}-tab-{t.id}"
										aria-selected={sideTab === t.id}
										aria-controls="{uid}-panel-{t.id}"
										tabindex={sideTab === t.id ? 0 : -1}
										bind:this={tabEls[t.id]}
										onclick={() => (sideTab = t.id)}
										onkeydown={tabKey}
										data-testid="map-tab-{t.id}"
									>
										<!-- The name is the words on the tab, count included ("Checks 2 warnings"), so
										     a voice command says what it reads (WCAG 2.5.3, axe's label-content-name-mismatch);
										     the space keeps the count a word of its own and collapses in the flex row. -->
										{t.label}
										{#if t.id === 'features'}<span class="tab-count">{features.length}</span>{:else if t.id === 'checks' && checks.length}<span class="tab-count warn">{checks.length}</span><span class="visually-hidden">&nbsp;{checks.length === 1 ? 'warning' : 'warnings'}</span>{/if}
									</button>
								{/each}
							</div>
							<div class="tab-panel card" role="tabpanel" id="{uid}-panel-details" aria-labelledby="{uid}-tab-details" hidden={sideTab !== 'details'} data-testid="map-feature-card" bind:this={cardEl}>
								{@render pickedCard()}
							</div>
							<div class="tab-panel list-box" role="tabpanel" id="{uid}-panel-features" aria-labelledby="{uid}-tab-features" hidden={sideTab !== 'features'}>
								<div class="list-head">
									<!-- The tab says "Features"; the heading names the list for the list's groups. -->
									<h2 class="visually-hidden" id="{uid}-list-h">Features</h2>
									<span class="list-actions">
										<button type="button" class="btn btn-sm" onclick={downloadGeoJson} data-testid="map-download-geojson">Download GeoJSON</button>
										<a class="btn btn-sm" href={withParam(page.url, 'grid', GRID_ID)} data-testid="map-open-grid">Every feature</a>
									</span>
								</div>
								<FeatureList {features} {nodes} {selectedId} onselect={selectFromList} labelledby="{uid}-list-h" />
							</div>
							<div class="tab-panel checks-box" role="tabpanel" id="{uid}-panel-checks" aria-labelledby="{uid}-tab-checks" hidden={sideTab !== 'checks'}>
								<!-- The map's consistency checks (#326 A4): warnings only, each with its features to pick. -->
								<p class="checks-line small" data-testid="map-checks-line">
									{#if checks.length}
										<span><strong>{checks.length} {checks.length === 1 ? 'warning' : 'warnings'}</strong> from the map’s checks</span>
									{:else}
										<span class="muted">The map’s checks found no problems.</span>
									{/if}
								</p>
								{#if checkError}<p class="err small" role="alert" data-testid="map-check-error">{checkError}</p>{/if}
								{#if checks.length}<Lazy load={loadMapChecks}>{#snippet children(MapChecks)}<MapChecks {features} {nodes} inputs={checkInputs} onpick={pickFromCheck} onuse={canEdit ? useFromCheck : undefined} {busy} heading={false} />{/snippet}</Lazy>{/if}
							</div>
							{#if panelsInSide}
								<!-- Layers and Key (until 2026-10-03 boxes over the map); the map's buttons pick these tabs, Escape gives the tab back. -->
								<!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_interactive_supports_focus -->
								<div class="tab-panel layers-tab" role="tabpanel" id="{uid}-panel-layers" aria-labelledby="{uid}-tab-layers" hidden={sideTab !== 'layers'} onkeydown={(e) => panelKey(e, 'layers')}>
									{@render layersBody()}
								</div>
								<!-- Focusable: the key has nothing to focus inside while the kinds colour the areas, and it can scroll. -->
								<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
								<div class="tab-panel key-tab" role="tabpanel" id="{uid}-panel-key" aria-labelledby="{uid}-tab-key" hidden={sideTab !== 'key'} tabindex="0" onkeydown={(e) => panelKey(e, 'key')}>
									{@render keyBody()}
								</div>
							{/if}
						</div>
					{/if}
				</aside>
			</div>

			{#if upload.open}
				<Lazy load={loadUploadSheet}>
					{#snippet children(UploadSheet)}
						<UploadSheet bind:open={upload.open} {projectId} sources={data!.sources} onimported={imported} />
					{/snippet}
				</Lazy>
			{/if}
			{#if delineateSheet.open && delineation}
				<Lazy load={loadDelineateSheet}>
					{#snippet children(DelineateSheet)}
				<DelineateSheet
					bind:open={delineateSheet.open}
					{projectId}
					info={delineation!}
					at={delineateAt}
					minKm2={delineateMinKm2}
					step={delineateStep}
					{boundary}
					onproposed={proposed}
					onaccepted={delineationAccepted}
					onrejected={delineationRejected}
					onsubcatchments={delineation?.available ? () => subcatchmentsFromSheet() : null}
					outcome={delineateFromNotice ? delineateOutcome : null}
					onwaiting={(r) => (sheetWaiting = r)}
				/>
					{/snippet}
				</Lazy>
			{/if}
			{#if startSheet.open && startInfo}
				<Lazy load={loadStartSheet}>
					{#snippet children(StartSheet)}
				<StartSheet
					bind:open={startSheet.open}
					{projectId}
					{features}
					info={startInfo!}
					bind:draft={startDraft}
					onupload={() => fromStart(() => guardedGoto(withParam(page.url, 'upload', '1'), { reset: false }), false)}
					ondelineate={delineation?.available ? () => fromStart(startDelineate) : null}
					ondraw={() => fromStart(() => startDraw('catchment_boundary'))}
					onplace={() => fromStart(startPlace)}
					onsubcatchments={delineation?.available ? () => fromStart(startDividing) : null}
					ondrawunit={() => fromStart(() => startDraw('other-area'))}
					{dataItems}
					nodes={editor.model.nodes}
					modelDirty={editor.dirty}
					ondataapplied={startDataApplied}
					onproposed={loadStart}
					onapplied={startApplied}
					ondiscarded={startDiscarded}
					onhighlight={(k) => (pieceLit = k)}
					focusKey={pieceFocus}
				/>
					{/snippet}
				</Lazy>
			{/if}
			{#if divideSheet.open && startInfo}
				<Lazy load={loadDivideSheet}>
					{#snippet children(DivideSheet)}
				<DivideSheet
					bind:open={divideSheet.open}
					{projectId}
					{features}
					nodes={editor.model.nodes}
					info={startInfo!}
					bind:draft={divideDraft}
					onplace={() => fromStart(startPlace, true, 'divide')}
					onproposed={loadStart}
					onapplied={divideApplied}
					ondiscarded={divideDiscarded}
					onhighlight={(k) => (pieceLit = k)}
					focusKey={pieceFocus}
				/>
					{/snippet}
				</Lazy>
			{/if}
			{#if place.open}
				<Lazy load={loadPlaceSheet}>
					{#snippet children(PlaceSheet)}
				<PlaceSheet
					bind:open={place.open}
					{projectId}
					{nodes}
					at={draft.mode === 'place' ? (draft.coords[0] ?? null) : null}
					kind={draft.mode === 'place' ? draft.kind : 'gauge'}
					onplaced={placed}
				/>
					{/snippet}
				</Lazy>
			{/if}
			{#if draftSheetOpen && draft.geometry}
				<Lazy load={loadDraftSheet}>
					{#snippet children(DraftSheet)}
				<DraftSheet
					bind:open={draftSheetOpen}
					{projectId}
					{nodes}
					geometry={draft.geometry!}
					kind={draft.kind}
					hasBoundary={!!boundary}
					traced={draft.traced ? { lon: draft.traced.click[0], lat: draft.traced.click[1], minOccurrence: draft.traced.minOccurrence, edited: draft.tracedEdited } : null}
					onsaved={drafted}
				/>
					{/snippet}
				</Lazy>
			{/if}
			{#if splitOpen && draft.mode === 'split' && draft.feature && draft.splitResult && 'parts' in draft.splitResult}
				{@const parts = draft.splitResult.parts}
				{@const feature = draft.feature}
				<Lazy load={loadSplitSheet}>
					{#snippet children(SplitSheet)}<SplitSheet bind:open={splitOpen} {projectId} {feature} {parts} onsaved={splitDone} />{/snippet}
				</Lazy>
			{/if}
			{#if traceSheet.open && damTrace}
				<Lazy load={loadTraceSheet}>
					{#snippet children(TraceSheet)}<TraceSheet bind:open={traceSheet.open} {projectId} info={damTrace!} at={draft.mode === 'place' ? (draft.coords[0] ?? null) : null} bind:minOccurrence ontraced={traced} />{/snippet}
				</Lazy>
			{/if}
			{#if pasteOpen && draft.active}
				<Lazy load={loadPasteSheet}>
					{#snippet children(PasteSheet)}<PasteSheet bind:open={pasteOpen} shape={draft.shape} onpasted={pasted} />{/snippet}
				</Lazy>
			{/if}
			{#if grid.open}
				<Dialog bind:open={grid.open} title={TAB_GRIDS[GRID_ID].title} full>
					<div class="grid-body" data-testid="map-grid">
						{#if features.length}
							<p class="muted small grid-note">
									Areas are computed on the server from each polygon (geodesic, WGS84).
									{#if results.ready}Result and Band: {viewLabel(results.view).toLowerCase()} for what each area stands for, and the EWR at gauges, from the run the map shows.{/if}
									{#if results.zoneOn}Calibration zone: its unit’s, from the saved settings.{/if}
								</p>
							<div class="table-wrap">
								<table class="data map-table" data-testid="map-feature-table">
									<caption class="visually-hidden">Map features, what each stands for, and its area</caption>
									<thead>
										<tr>
											<th scope="col">Feature</th>
											<th scope="col">Kind</th>
											<th scope="col" class="num">Area or position</th>
											<th scope="col">Stands for</th>
											<th scope="col">Unit’s area</th>
											{#if results.ready}<th scope="col">Result</th><th scope="col">Band</th>{/if}
											{#if results.zoneOn}<th scope="col">Calibration zone</th>{/if}
											{#if canEdit}<th scope="col">Area into the model <HelpTip key="map-area" /></th><th scope="col"><span class="visually-hidden">Actions</span></th>{/if}
										</tr>
									</thead>
									<tbody>
										{#each ordered as f (f.id)}
											<tr class:picked={f.id === selectedId} data-feature={f.id}>
												<th scope="row">
													<button type="button" class="link" onclick={() => pickInPlace(f.id, 'grid')}>{featureName(f)}</button>
												</th>
												<td><span class="cell-label" aria-hidden="true">Kind </span>{KIND_LABEL[f.kind]}</td>
												<td class="num"><span class="cell-label" aria-hidden="true">Area or position </span>{featureSummary(f)}</td>
												<td><span class="cell-label" aria-hidden="true">Stands for </span>{@render standsFor(f)}</td>
												<td><span class="cell-label" aria-hidden="true">Unit’s area </span>{#if areaSourceOf(f, nodes)}{@render unitArea(f)}{:else}<span class="muted">–</span>{/if}</td>
												{#if results.ready}
													{@const r = featureResult(f, results.unitBy, results.ewrBy)}
													<td data-testid="map-grid-result"><span class="cell-label" aria-hidden="true">Result{' '}</span>{#if r}{r.label}{:else}<span class="muted">–</span>{/if}</td>
													<td data-testid="map-grid-band" data-band={r?.band}><span class="cell-label" aria-hidden="true">Band{' '}</span>{#if r}{BAND_WORD[r.band]}{:else}<span class="muted">–</span>{/if}</td>
												{/if}
												{#if results.zoneOn}
													<td data-testid="map-grid-zone"><span class="cell-label" aria-hidden="true">Calibration zone{' '}</span>{featureZone(f, results.zoneBy) ?? '–'}</td>
												{/if}
												{#if canEdit}
													<td class="area-cell"><span class="cell-label" aria-hidden="true">Area into the model </span>{@render areaInto(f)}</td>
													<td class="row-actions">{@render deleteButton(f)}</td>
												{/if}
											</tr>
											{#if rowError?.id === f.id}
												<tr><td colspan={(canEdit ? 7 : 5) + (results.ready ? 2 : 0) + (results.zoneOn ? 1 : 0)}><p class="err" role="alert">{rowError.text}</p></td></tr>
											{/if}
										{/each}
									</tbody>
								</table>
							</div>
							{@render dirtyHint()}
						{:else}
							<p class="muted">Nothing on the map yet.</p>
						{/if}

						{#if farms.length}
							<section class="grid-section" aria-labelledby="{uid}-areas-h">
								<h2 id="{uid}-areas-h">Where each hydrological unit’s area came from <span class="muted small">{fromMap.length} of {farms.length} from the map</span></h2>
								<ul class="areas" data-testid="map-area-sources">
									{#each farms as n (n.id)}
										{@const src = n.areaFeatureId ? featureById.get(n.areaFeatureId) : undefined}
										<li data-node={n.id}>
											<strong>{n.name}</strong>: {fmtNum(n.areaKm2, 3)} km² ·
											{#if n.areaSource === 'map'}
												<span class="badge">From the map</span>
												{src ? `“${featureName(src)}”` : 'a feature since deleted'}{#if src && !alreadyAccepted(n, src)}<span data-testid="map-area-earlier">’s earlier outline (the Checks offer its area now)</span>{/if}
											{:else}
												typed
											{/if}
										</li>
									{/each}
								</ul>
								<p class="hint muted">Typing a new area on the Network replaces one from the map. The WR2012 check can propose its quaternary’s values from the map: <a href="?tab=calibration#set-wr2012">Calibration → WR2012 check</a>.</p>
							</section>
						{/if}

						{#if data.sources.length}
							<section class="grid-section" aria-labelledby="{uid}-src-h">
								<h2 id="{uid}-src-h">Imported files</h2>
								<SourceList sources={data.sources} />
							</section>
						{/if}
					</div>
					{#snippet actions()}
						<button type="button" class="btn" onclick={() => (grid.open = false)}>Close</button>
					{/snippet}
				</Dialog>
			{/if}
		{/if}
	</LoadState>
</div>

<style>
	/* The page's container: the layout's columns follow its width, not the window's (the sidebar takes 240 px). */
	.map-page {
		container: map-page / inline-size;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.75rem;
	}
	.slim {
		padding: 0.5rem 0.75rem;
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		align-items: center;
		margin: 0;
	}
	/* Stacked by default (a phone, a narrow column): the map, then the card, the list. */
	.map-layout {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 1rem;
	}
	/* Stacked with nothing on the map, the empty state's ways in (Delineate, Draw, Start) come before the blank map. */
	.map-layout.empty .map-side {
		order: -1;
	}
	.map-card,
	.side-box {
		margin: 0;
		min-width: 0;
	}
	.checks-line {
		margin: 0 0 0.4rem;
	}
	.map-card {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	/* Over the map's top middle (the tools and the picked name are top-left, the zoom top-right): the tool that's on, then the
	   channels' key and status, or the busy line. */
	.map-top {
		position: absolute;
		z-index: 3;
		top: calc(0.5rem + var(--map-inset-top, 0px));
		left: calc(var(--map-inset-left, 0px) + 0.6rem);
		right: 3.4rem;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.3rem;
		pointer-events: none;
	}
	.map-pill {
		max-width: 30rem;
		margin: 0;
		padding: 0.25rem 0.7rem;
		border-radius: 1rem;
		background: var(--surface);
		border: 1px solid var(--border-strong);
		box-shadow: var(--shadow);
	}
	.strip {
		font-weight: 600;
		border-color: var(--accent);
		color: var(--text);
	}
	/* The search box over the map's top edge: right of the tools, clear of MapLibre's zoom buttons (10 px in, 29 px wide), above
	   the corners' boxes so its list of matches covers them while open. Clicks pass through beside its controls. */
	.search-at {
		position: absolute;
		z-index: 5;
		top: 0.6rem;
		left: calc(var(--map-inset-left, 0px) + 0.6rem);
		right: calc(10px + 29px + 0.6rem);
		pointer-events: none;
	}
	.search-at > :global(*) {
		pointer-events: auto;
	}
	.tools-at {
		position: absolute;
		z-index: 4;
		top: 0.6rem;
		left: 0.6rem;
	}
	/* Under MapLibre's zoom buttons (top right, 10 px in, two 29 px buttons). */
	.layers-at {
		position: absolute;
		z-index: 4;
		top: 76px;
		right: 10px;
		display: flex;
		flex-direction: column;
		align-items: flex-end;
		gap: 6px;
		max-height: calc(100% - 76px - 10px);
		max-width: calc(100% - var(--map-inset-left, 0px) - 1.2rem);
	}
	/* A narrow map (a phone): the search's lines reach the Layers button's column, so Layers starts under them (its open list covers it). */
	@container map-body (max-width: 46rem) {
		.layers-at {
			top: max(76px, calc(var(--map-inset-top, 0px) + 0.6rem));
			max-height: calc(100% - max(76px, calc(var(--map-inset-top, 0px) + 0.6rem)) - 10px);
		}
		/* The picked name, under the search too, stops short of the Layers button beside it (CatchmentMap's --map-inset-right). */
		.map-body > :global(:not(.ov)) {
			/* The button's measured width + its 10px from the edge + a 6px gap + the name's own 0.6rem start (7.5rem until measured). */
			--map-inset-right: var(--layers-clear, 7.5rem);
		}
	}
	/* The corners' boxes pass clicks through between their controls (a feature under the gap stays clickable). */
	.layers-at,
	.foot-at {
		pointer-events: none;
	}
	.layers-at > :global(*),
	.foot-at > :global(*) {
		pointer-events: auto;
	}
	.foot-at {
		position: absolute;
		z-index: 4;
		left: 0.6rem;
		bottom: 0.6rem;
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 6px;
		/* Clear of the tools above it. */
		max-height: calc(100% - var(--tools-h, 0px) - 1.8rem);
		max-width: calc(100% - 1.2rem);
	}
	/* MapLibre's attribution (its bottom-right group) keeps clear of the bottom-left corner (.foot-at: the buttons, and the
	   Key's panel while open over the map): beside it on a wide map, above it on a narrow one, where beside would squeeze it
	   into a column of one or two words a line. A long credit ran under Show everything and Key, at 1280 px as on a phone
	   (PR #570; map-layers.spec.ts checks the boxes never meet, with the Key open too). */
	.map-body :global(.maplibregl-ctrl-bottom-right) {
		max-width: calc(100% - var(--foot-w, 0px));
	}
	@container map-body (max-width: 30rem) {
		.map-body :global(.maplibregl-ctrl-bottom-right) {
			max-width: none;
			bottom: var(--foot-h, 0px);
		}
	}
	.foot-row {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}
	.map-ctl {
		background: var(--surface);
		box-shadow: var(--shadow);
		min-height: 32px;
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
	}
	.map-ctl[aria-expanded='true'] {
		background: var(--accent-soft);
		border-color: var(--accent);
	}
	.ctl-ic {
		fill: none;
		stroke: currentColor;
		stroke-width: 1.6;
		stroke-linejoin: round;
	}
	.ctl-sub {
		color: var(--text-muted);
	}
	.ctl-count {
		display: inline-grid;
		place-items: center;
		min-width: 1.3rem;
		height: 1.3rem;
		padding: 0 0.3rem;
		border-radius: 999px;
		background: var(--accent);
		color: var(--accent-contrast);
		font-size: var(--font-xs);
		font-weight: 700;
	}
	/* A panel over the map: it scrolls in its own box, never the page. */
	.panel-over {
		min-height: 0;
		overflow-y: auto;
		padding: 0.6rem 0.75rem;
		background: var(--surface);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-sm);
		box-shadow: var(--shadow);
	}
	.panel-over:focus-visible {
		outline: 3px solid var(--focus);
		outline-offset: 1px;
	}
	.panel-over[hidden] {
		display: none;
	}
	.layers-panel {
		width: min(22rem, 100%);
	}
	.key-panel {
		width: min(19rem, 100%);
		padding: 0.5rem 0.65rem;
	}
	/* While the key says what each line is for (Delineate's terrain channels and mapped rivers), a little wider, so it wraps less. */
	.key-panel:has(:global(.noted)) {
		width: min(23rem, 100%);
	}
	/* An operator's note (no basemap), small, under the Layers button. */
	.map-chip {
		margin: 0;
		padding: 0.1rem 0.45rem;
		border-radius: var(--radius-sm);
		background: var(--surface);
		border: 1px solid var(--border);
		color: var(--text-muted);
		text-align: right;
	}
	/* The last action's toast: over the page's foot, in the content beside the sidebar, above the save bar while it shows. */
	.toast-wrap {
		position: fixed;
		z-index: 40;
		left: var(--sidebar-w, 0px);
		right: 0;
		bottom: calc(var(--dock-h, 0px) + 1rem);
		display: flex;
		justify-content: center;
		padding: 0 1rem;
		pointer-events: none;
	}
	.toast {
		pointer-events: auto;
		display: flex;
		align-items: center;
		gap: 0.75rem;
		max-width: 40rem;
		margin: 0;
		padding: 0.5rem 0.5rem 0.5rem 0.9rem;
		background: var(--text);
		color: var(--bg);
		border-radius: var(--radius);
		box-shadow: var(--popover-shadow);
	}
	/* The toast swaps the page's colours: its Dismiss and focus ring take the toast's text colour (ui-playbook § 4). */
	.toast .btn {
		color: var(--bg);
		flex: none;
	}
	.toast .btn:focus-visible {
		outline-color: var(--bg);
	}
	/* The toast's next step (after accepting a boundary): outlined in the toast's text colour, so it reads as the action. */
	.toast .toast-next {
		border: 1px solid var(--bg);
		font-weight: 600;
	}
	/* The side column's tabs: one panel at a time. */
	.tabs {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.1rem;
		border-bottom: 1px solid var(--border);
		margin: -0.25rem 0 0.6rem;
	}
	.tab {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
		min-height: 36px;
		padding: 0.3rem 0.5rem;
		margin-bottom: -1px;
		border: 0;
		border-bottom: 2px solid transparent;
		background: none;
		color: var(--text-2);
		font: inherit;
		font-weight: 600;
		cursor: pointer;
	}
	.tab:hover {
		color: var(--text);
	}
	.tab[aria-selected='true'] {
		color: var(--text);
		border-bottom-color: var(--accent);
	}
	.tab:focus-visible {
		outline: 3px solid var(--focus);
		outline-offset: -3px;
	}
	.tab-count {
		font-size: var(--font-xs);
		font-weight: 600;
		padding: 0 0.4rem;
		border-radius: 999px;
		background: var(--surface-2, var(--bg));
		color: var(--text-2);
	}
	.tab-count.warn {
		background: var(--warning-soft);
		color: var(--text);
	}
	.tab-panel[hidden] {
		display: none;
	}
	.list-actions {
		display: inline-flex;
		flex: none;
		gap: 0.4rem;
		white-space: nowrap;
	}
	/* The boundary's next step (Start from the map or Divide the model): a tinted box under its facts. */
	.next-step {
		display: grid;
		justify-items: start;
		gap: 0.4rem;
		margin: 0.6rem 0 0;
		padding: 0.55rem 0.7rem;
		border: 1px solid var(--border-strong);
		border-left: 3px solid var(--accent);
		border-radius: var(--radius-sm);
		background: var(--surface-2);
	}
	.next-step p {
		margin: 0;
	}
	.channel-note {
		display: flex;
		gap: 0.45rem;
		align-items: center;
		margin: 0;
		color: var(--text-muted);
	}
	.channel-note .swatch {
		flex: none;
		width: 1.25rem;
		height: 3px;
		border-radius: 2px;
	}
	.channel-note .err {
		color: var(--danger);
	}
	.map-body {
		container: map-body / inline-size;
		position: relative;
		min-height: 0;
	}
	.map-side {
		display: grid;
		gap: 0.75rem;
		align-content: start;
		min-width: 0;
	}
	/* 56rem = 784 px at the 14 px root: the side column from about a 1030 px window with the sidebar. */
	@container map-page (min-width: 56rem) {
		.map-layout {
			grid-template-columns: minmax(0, 1fr) clamp(18rem, 30%, 24rem);
			align-items: start;
		}
		/* Beside the map, the side column keeps its place. */
		.map-layout.empty .map-side {
			order: 0;
		}
	}
	/* Window fit (a dashboard, as the Network): with the side column and a window at least 620 px high,
	   the layout is the height left below its top, less the gutter and the save bar while it shows.
	   The map fills its card; the list scrolls inside its own; the page doesn't scroll. */
	@media (min-height: 620px) {
		@container map-page (min-width: 56rem) {
			.map-layout {
				height: max(30rem, calc(100vh - var(--layout-top, 0px) - var(--dock-h, 0px) - 1rem));
				align-items: stretch;
			}
			.map-card {
				min-height: 0;
			}
			.map-body {
				flex: 1;
				display: flex;
				flex-direction: column;
			}
			/* The lazy loader's box passes the card's height on to CatchmentMap (`fill`). */
			.map-body > :global(:not(.ov)) {
				flex: 1;
				display: flex;
				flex-direction: column;
				min-height: 0;
			}
			.map-side {
				display: flex;
				flex-direction: column;
				min-height: 0;
			}
			/* One panel at a time fills the column under the tabs and scrolls in its box (the list in its own). */
			.side-tabs,
			.map-side > .card {
				flex: 1;
				min-height: 0;
				display: flex;
				flex-direction: column;
			}
			.tab-panel:not([hidden]) {
				flex: 1;
				min-height: 0;
				overflow-y: auto;
			}
			.list-box:not([hidden]) {
				display: flex;
				flex-direction: column;
				overflow: hidden;
			}
			.list-box :global(.list-scroll) {
				flex: 1;
				min-height: 0;
				overflow-y: auto;
			}
			.map-side > .card {
				overflow-y: auto;
			}
		}
	}
	.card-h {
		margin: 0 0 0.5rem;
		font-size: 1.05rem;
		overflow-wrap: break-word;
	}
	.facts {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr);
		gap: 0.35rem 0.75rem;
		margin: 0;
		align-items: baseline;
	}
	.facts dt {
		color: var(--text-muted);
		font-size: 0.85rem;
	}
	.facts dd {
		margin: 0;
		min-width: 0;
		overflow-wrap: break-word;
	}
	.card-actions {
		margin-top: 0.6rem;
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
		justify-content: flex-end;
	}
	.empty-line {
		margin: 0 0 0.5rem;
	}
	.ways {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.pick-hint {
		margin: 0;
	}
	.list-head {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 0.5rem;
		margin-bottom: 0.4rem;
	}
	/* A select in a card or a cell stops at ~16rem, not the column's whole width. */
	.cap {
		max-width: min(100%, 16rem);
	}
	.area-into {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
		align-items: center;
	}
	.err {
		color: var(--danger);
		margin: 0.4rem 0 0;
	}
	.hint {
		font-size: 0.85rem;
		margin: 0.5rem 0 0;
	}
	/* Every feature (grid=map-features): the table, then the units' areas and the imported files. */
	.grid-body {
		container: map-grid / inline-size;
		flex: 1;
		min-height: 0;
		overflow: auto;
	}
	.grid-note {
		margin: 0 0 0.5rem;
	}
	.grid-section {
		margin-top: 1.25rem;
	}
	.grid-section h2 {
		font-size: 1rem;
		margin: 0 0 0.5rem;
	}
	.areas {
		margin: 0;
		padding-left: 1.1rem;
		display: grid;
		gap: 0.3rem;
	}
	.grid-body .table-wrap {
		max-height: none;
	}
	tr.picked {
		background: var(--accent-soft);
	}
	.link {
		background: none;
		border: none;
		padding: 0;
		color: var(--accent);
		text-decoration: underline;
		cursor: pointer;
		font: inherit;
		text-align: left;
		min-height: 24px;
	}
	.cell-label {
		display: none;
	}
	/* A narrow modal (a phone): each row a card, every cell labelled, rather than a table that scrolls sideways. */
	@container map-grid (max-width: 46rem) {
		.map-table thead {
			display: none;
		}
		.map-table,
		.map-table tbody,
		.map-table tr,
		.map-table th,
		.map-table td {
			display: block;
		}
		.map-table tr {
			padding: 0.5rem 0;
			border-bottom: 1px solid var(--border);
		}
		.map-table th,
		.map-table td {
			border: 0;
			padding: 0.15rem 0;
			text-align: left;
		}
		.cell-label {
			display: inline-block;
			margin-right: 0.4rem;
			color: var(--text-muted);
			font-size: 0.85rem;
		}
	}
	/* The drawing bar in the side column: the card is its box, so the bar drops its own border. */
	.draw-panel :global(.draw-bar) {
		border: 0;
		padding: 0;
		background: none;
	}
	/* Stacked in the column, the two checkboxes need the room a 24 px target asks for (WCAG 2.5.8). */
	.draw-panel :global(label:has(> input[type='checkbox'])) {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
		min-height: 32px;
	}
</style>
