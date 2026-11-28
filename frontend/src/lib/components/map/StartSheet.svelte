<!--
	Start the model from the map, in a side sheet over the Map (`start=1`;
	issue #326 C3, docs/design/start-from-map.md, docs/ui.md § Map). Four
	steps, each read from the server's state, so a reload lands where the
	editor was: the boundary (Delineate, Draw or Upload, the existing tools),
	the points (what each unit's boundary, dam, other point and gauge is in the
	model, and the outlet; a dam or an abstraction point is part of the unit
	whose boundary holds it, never a unit of its own: start-16, #523 C1), the
	proposal (every value ticked one by one, nothing applied
	unticked), and data and the first run: a to-do list of the data proposals
	in the order a run reads them, each with its status from what the project
	holds now (startData.ts, StartDataList; the Getting started pill keeps the
	same list once the sheet is closed, issue #646), and each unit's rain and
	MAP reviewed together with a Tick all (StartUnitsData). Typing the model in
	on the Network stays the other way.
	Each proposed unit's card carries its piece's number and tint, as on the
	map (pieces.ts): the cards are the map's key, and a card with the focus or
	the pointer lights its piece (`onhighlight`); a piece clicked on the map
	opens here at its card (`focusKey`).
-->
<script lang="ts">
	import HelpTip from '#lib/components/help/HelpTip.svelte';
	import { tick } from 'svelte';
	import { api, type MapFeature, type StartProposal, type StartState, type StartTicks } from '#lib/api/index.js';
	import { confirmDialog } from '#lib/components/common/confirm.svelte.js';
	import Dialog from '#lib/components/common/Dialog.svelte';
	import { fmtNum } from '#lib/format/number.js';
	import { featureName } from './mapList';
	import AreaBasisChoice from './AreaBasisChoice.svelte';
	import { offersEffective } from './areaBasis';
	import PieceBadge from './PieceBadge.svelte';
	import StartDataList from './StartDataList.svelte';
	import StartUnitsData from './StartUnitsData.svelte';
	import type { DataItem } from './startData';
	import { proposalPieces, REST_KEY } from './pieces';
	import { OUTLET_KEY, placementLine, withPlacement } from './placement';
	import { isPlanWaiting, planOutcomeText, planWaitingText } from './planWait';
	import { PlanWait } from './planWait.svelte';
	import {
		applySummary,
		applyTicks,
		candidatePoints,
		choicesFor,
		countText,
		defaultChoice,
		defaultOutlet,
		drainsIntoName,
		duplicateName,
		emptyName,
		initialTicks,
		km2Text,
		NO_ELEVATION_BOUNDARY,
		openStart,
		outletGauges,
		planBeforeBoundaries,
		proposeBody,
		restDrainsIntoName,
		restIsEmpty,
		restOffersArea,
		restOffersDrainsInto,
		ROLE_LABEL,
		startStep,
		STEP_LABEL,
		tickAll,
		unitOffers,
		type PointChoice,
		type StartDraft
	} from './startFlow';

	let {
		open = $bindable(false),
		projectId,
		features,
		info,
		draft = $bindable(),
		onupload,
		ondelineate,
		ondraw,
		onplace,
		onsubcatchments = null,
		ondrawunit,
		dataItems = null,
		nodes = [],
		modelDirty = false,
		ondataapplied,
		onproposed,
		onapplied,
		ondiscarded,
		onhighlight,
		focusKey = null
	}: {
		open?: boolean;
		projectId: string;
		features: MapFeature[];
		/** GET …/map/start: the DEM, whether the model is empty, the proposals. */
		info: StartState;
		/** The choices and ticks, kept by the Map tab so closing the sheet loses nothing. */
		draft: StartDraft;
		/** Open the Upload sheet (the sheet closes into it). */
		onupload: () => void;
		/** The existing tools: the sheet closes into them. */
		ondelineate: (() => void) | null;
		ondraw: () => void;
		onplace: () => void;
		/** Sub-catchments, one per click (with an elevation model; null without one): the pieces saved come back here as units' boundaries. */
		onsubcatchments?: (() => void) | null;
		/** Draw a unit's boundary (an other area). */
		ondrawunit: () => void;
		/** The data step's to-do list (startData.ts), null while MapTab reads what the project holds. */
		dataItems?: readonly DataItem[] | null;
		/** The model's nodes, for the units' rain and MAP review's rows. */
		nodes?: readonly { id: string; name: string }[];
		/** Unsaved model edits: the review's Apply waits. */
		modelDirty?: boolean;
		/** The units' rain or MAP was applied: the map reloads the model and the list. */
		ondataapplied: () => Promise<void> | void;
		onproposed: (p: StartProposal) => Promise<void> | void;
		onapplied: (p: StartProposal) => Promise<void> | void;
		ondiscarded: () => Promise<void> | void;
		/** A card took the focus or the pointer (its piece's key), or let it go (null): the map lights that piece. */
		onhighlight?: (key: string | null) => void;
		/** A piece clicked on the map: its card is brought into view and focused. */
		focusKey?: string | null;
	} = $props();

	const uid = $props.id();
	const step = $derived(startStep(info, features, draft.pointsAsked));
	const pending = $derived(openStart(info));
	/** The open proposal's pieces by key: the cards read their number and tint from the same list the map draws (pieces.ts). */
	const pieceOf = $derived(new Map(pending ? proposalPieces(pending.plan).map((x) => [x.key, x]) : []));
	const boundary = $derived(features.find((f) => f.kind === 'catchment_boundary') ?? null);
	const STEPS = ['boundary', 'points', 'review', 'data'] as const;

	// --- the points: what each is in the model, and the outlet ---
	const candidates = $derived(candidatePoints(features));
	const gauges = $derived(outletGauges(features));
	const choiceOf = (f: MapFeature): PointChoice => draft.picked[f.id] ?? defaultChoice(f);
	const outlet = $derived(draft.outlet ?? defaultOutlet(features));
	const chosen = $derived(candidates.filter((f) => f.id !== outlet && choiceOf(f) !== 'none'));
	const kindWord = (f: MapFeature) => (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon' ? (f.kind === 'dam' ? 'dam' : 'area') : f.kind === 'dam' ? 'dam' : f.kind === 'gauge' ? 'gauge' : 'point');
	const memberNames = (ms: { name: string }[] | undefined) => (ms ?? []).map((m) => m.name || 'unnamed').join(', ');

	let busy = $state<null | 'propose' | 'apply' | 'discard'>(null);
	let error = $state<string | null>(null);
	let bodyEl: HTMLElement | undefined = $state();
	/** The sheet's title takes the focus when the step changes (the focused control went with the old step). */
	async function focusTitle() {
		await tick();
		const h = bodyEl?.closest('dialog')?.querySelector<HTMLElement>('h2');
		if (!h) return;
		h.tabIndex = -1;
		h.focus();
	}

	// --- a catchment too large to route within the request (#646 item 3): the proposal without the order now, the routed one from the worker ---
	/** What came of the background routing, once it is done (refused, failed; a routed proposal says itself). */
	let routed = $state<string | null>(null);
	const plan = new PlanWait(
		() => projectId,
		async (r) => {
			routed = planOutcomeText(r);
			// The routed proposal replaced the one without the order: the sheet shows it (fresh ticks, its own id).
			if (r.status === 'proposed' && r.proposal?.mode === 'start') await onproposed(r.proposal);
		}
	);
	// svelte-ignore state_referenced_locally
	if (info.request?.kind === 'start' && isPlanWaiting(info.request)) plan.start(info.request);
	$effect(() => () => plan.stop());

	async function proposeNow() {
		busy = 'propose';
		error = null;
		routed = null;
		try {
			const body = withPlacement(proposeBody(Object.fromEntries(candidates.map((f) => [f.id, choiceOf(f)])), outlet), draft.placement);
			const r = await api.start.propose(projectId, body);
			plan.start(r.request);
			await onproposed(r.proposal);
			void focusTitle();
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		} finally {
			busy = null;
		}
	}
	function propose(e: SubmitEvent) {
		e.preventDefault();
		void proposeNow();
	}
	/** Use that channel: the point goes on the larger channel its card names, and the network is proposed again. */
	function useLarger(key: string) {
		draft.placement.useLarger[key] = true;
		void proposeNow();
	}
	/** Another outlet: the old one's channel choice doesn't carry over. */
	function setOutlet(id: string) {
		draft.outlet = id;
		delete draft.placement.useLarger[OUTLET_KEY];
	}

	// --- the proposal: its ticks, kept in the draft by proposal id (a new proposal starts unticked) ---
	$effect(() => {
		if (pending && !draft.ticks[pending.id]) draft.ticks[pending.id] = initialTicks(pending.plan);
	});
	const ticks = $derived<StartTicks | null>(pending ? (draft.ticks[pending.id] ?? null) : null);
	const dup = $derived(ticks ? duplicateName(ticks) : null);
	const blank = $derived(ticks ? emptyName(ticks) : false);
	/** A name the server would refuse: empty, or the one used twice. */
	const bad = (n: string) => !n.trim() || (!!dup && n.trim().toLowerCase() === dup.toLowerCase());

	async function apply(p: StartProposal) {
		if (!ticks) return;
		const ok = await confirmDialog({ title: 'Apply the ticked values?', message: `${applySummary(ticks)} It is saved now as one change in History.`, confirmLabel: 'Apply' });
		if (!ok) return;
		busy = 'apply';
		error = null;
		try {
			const r = await api.start.apply(projectId, p.id, applyTicks(ticks));
			await onapplied(r.proposal);
			void focusTitle();
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		} finally {
			busy = null;
		}
	}
	async function discard(p: StartProposal) {
		const ok = await confirmDialog({
			title: 'Discard the proposed model?',
			message: 'The proposal and your ticks go; nothing in the model changes. You can propose again from the points.',
			confirmLabel: 'Discard',
			danger: true
		});
		if (!ok) return;
		busy = 'discard';
		error = null;
		try {
			await api.start.discard(projectId, p.id);
			draft.pointsAsked = true;
			delete draft.ticks[p.id];
			await ondiscarded();
			void focusTitle();
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		} finally {
			busy = null;
		}
	}
	// --- the cards as the map's key: a card lights its piece, a piece picked on the map brings its card ---
	const light = (key: string | null) => onhighlight?.(key);
	function cardOut(e: FocusEvent, key: string) {
		// Focus moving within the card keeps it lit.
		if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) light(null);
		void key;
	}
	$effect(() => {
		const k = focusKey;
		if (!k || step !== 'review') return;
		void tick().then(() => {
			const card = bodyEl?.closest('dialog')?.querySelector<HTMLElement>(`[data-piece-card="${CSS.escape(k)}"]`);
			if (!card) return;
			card.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
			card.querySelector<HTMLElement>('input, select, button')?.focus();
		});
	});
	const featureNameOf = (id: string) => {
		const f = features.find((x) => x.id === id);
		return f ? featureName(f) : 'a point since deleted';
	};
</script>

<Dialog bind:open title="Start the model from the map" side>
	<span bind:this={bodyEl} hidden></span>
	<div class="start" data-testid="start-sheet" data-step={step}>
		{#if step !== 'closed'}
			<ol class="steps" aria-label="Steps">
				{#each STEPS as s, i (s)}
					<li aria-current={s === step ? 'step' : undefined} class:done={STEPS.indexOf(step) > i}>
						<span class="n" aria-hidden="true">{i + 1}</span>{STEP_LABEL[s]}{#if STEPS.indexOf(step) > i}<span class="visually-hidden"> (done)</span>{/if}
					</li>
				{/each}
			</ol>
		{/if}

		{#if step === 'closed'}
			<p data-testid="start-closed">
				The model has hydrological units already, so it isn’t started from the map. <strong>Divide the model</strong> (in the header, with an elevation model on the server) proposes each unit’s area from its boundary on the map, the elevation model ordering and checking them; the map’s per-feature tools (Delineate, Accept as an area, Use this area) change one unit at a time, and the Network the rest.
			</p>
		{:else if step === 'boundary'}
			<h3 class="sub">Put the catchment’s boundary on the map <HelpTip key="start-from-map" /></h3>
			<p class="lead">The units, their areas and their order are proposed inside it. Use whichever you have:</p>
			<div class="ways">
				{#if ondelineate}
					<button type="button" class="btn btn-primary" onclick={ondelineate} data-testid="start-delineate">Delineate from the outlet</button>
				{/if}
				<button type="button" class={ondelineate ? 'btn' : 'btn btn-primary'} onclick={ondraw} data-testid="start-draw">Draw the boundary</button>
				<button type="button" class="btn" onclick={onupload}>Upload a map file</button>
			</div>
			{#if !ondelineate}
				<!-- Delineation off (DEM_URL empty, maps.md § Delineation): say so, rather than leave the way out unexplained (WP-4.10). -->
				<p class="hint" data-testid="start-no-dem">{NO_ELEVATION_BOUNDARY}</p>
			{/if}
			{#if gauges.length}
				<p class="hint">
					Or, with no boundary, the outlet gauge on the map can be the outlet:
					<button type="button" class="link" onclick={() => ((draft.pointsAsked = true), void focusTitle())} data-testid="start-skip-boundary">go on to the points</button>.
				</p>
			{/if}
		{:else if step === 'points'}
			<form id="{uid}-points" onsubmit={propose} novalidate data-testid="start-points">
				<h3 class="sub">Say what each feature on the map is <HelpTip key="start-from-map" /></h3>
				<p class="lead">
					Each unit is its own boundary on the map (draw, upload or save sub-catchments for them), and its area is the boundary’s{info.elevation ? '; the elevation model proposes their order and checks each area' : '; without an elevation model on the server, the order is yours to set'}. A dam or an abstraction point is never a unit of its own: the dams inside a unit’s boundary make up its composite dam, and the abstraction points are its river pump. Their volume, the area draining to the dam and the pump’s capacity are yours to enter.
				</p>
				{#if candidates.length}
					<ul class="points">
						{#each candidates as f (f.id)}
							<li data-feature={f.id}>
								<label for="{uid}-role-{f.id}" class="pname">{featureName(f)} <span class="muted small">({kindWord(f)})</span></label>
								{#if f.id === outlet}
									<span class="muted small">The outlet</span>
								{:else}
									<select id="{uid}-role-{f.id}" value={choiceOf(f)} onchange={(e) => (draft.picked[f.id] = e.currentTarget.value as PointChoice)}>
										{#each choicesFor(f) as value (value)}<option {value}>{ROLE_LABEL[value]}</option>{/each}
									</select>
								{/if}
							</li>
						{/each}
					</ul>
				{:else}
					<p class="muted" data-testid="start-no-points">No units’ boundaries, dams or points on the map yet: the whole catchment becomes one unit unless you draw or upload the units’ boundaries.</p>
				{/if}
				<p class="ways">
					<button type="button" class="btn btn-sm" onclick={ondrawunit} data-testid="start-draw-unit">Draw a unit’s boundary</button>
					{#if onsubcatchments}<button type="button" class="btn btn-sm" onclick={onsubcatchments} data-testid="start-subcatchments">Sub-catchments, one per click</button>{/if}
					<button type="button" class="btn btn-sm" onclick={onplace} data-testid="start-place">Place a point</button>
				</p>
				<div class="field">
					<label for="{uid}-outlet">The outlet (the outflow gauge) <HelpTip key="outlet-placement" /></label>
					<select id="{uid}-outlet" value={outlet} onchange={(e) => setOutlet(e.currentTarget.value)} data-testid="start-outlet">
						{#if boundary}<option value="">The boundary’s own outlet</option>{:else if !outlet}<option value="" disabled>Choose a gauge…</option>{/if}
						{#each gauges as g (g.id)}<option value={g.id}>{featureName(g)} (gauge)</option>{/each}
					</select>
					<span class="hint">{boundary ? 'Where the river leaves the boundary, unless a gauge on the map marks it.' : 'Without a boundary the outlet is a gauge on the map.'}</span>
				</div>
				<p class="hint" data-testid="start-count">{countText(chosen.map(choiceOf))}</p>
			</form>
		{:else if step === 'review' && pending && ticks}
			{@const p = pending.plan}
			<div class="review" data-testid="start-review">
				<p class="lead">
					Tick each value to take it; anything unticked is left for you to type. The catchment above the outlet: <strong data-testid="start-catchment">{km2Text(p.catchment.areaM2 ?? p.catchment.boundaryAreaM2)}</strong>.
				</p>
				{#if plan.waiting && plan.waiting.fallbackId === pending.id}
					<div class="waiting" role="status" data-testid="start-routing" data-status={plan.waiting.status}>
						<p>{planWaitingText(plan.waiting)}</p>
						{#if plan.waiting.status === 'running' && plan.waiting.progress !== null}<progress max="100" value={plan.waiting.progress} aria-label="How far it is"></progress>{/if}
					</div>
				{:else if routed}
					<p class="hint" role="status" data-testid="start-routed">{routed}</p>
				{/if}
				{#if planBeforeBoundaries(p)}
					<p class="err" role="alert" data-testid="start-before-boundaries">This proposal makes a unit at each dam and abstraction point, from before units followed your boundaries: discard it and propose again.</p>
				{/if}
				{#if p.warnings.length || p.dropped.length}
					<ul class="warnings" data-testid="start-warnings">
						{#each p.warnings as w (w)}<li>{w}</li>{/each}
						{#each p.dropped as d (d.featureId)}<li>
								{d.name || featureNameOf(d.featureId)} isn’t a unit: it {d.reason}.{#if d.placement?.larger}
									<button type="button" class="link" disabled={!!busy} onclick={() => useLarger(d.featureId)} data-testid="start-dropped-use-larger">Use the larger channel beside it</button>{/if}
							</li>{/each}
					</ul>
				{/if}
				{#if p.outlet.placement?.larger}
					<p><button type="button" class="btn btn-sm" disabled={!!busy} onclick={() => useLarger(OUTLET_KEY)} data-testid="start-outlet-use-larger">Use that channel for the outlet</button></p>
				{/if}
				{#if p.outlet.placement}<p class="hint" data-testid="start-outlet-placement">The outlet: {placementLine(p.outlet.placement, p.outlet.snapDistanceM, pending.methodVersion)}</p>{/if}
				<div class="field">
					<label for="{uid}-outlet-name">Outflow gauge’s name</label>
					<input id="{uid}-outlet-name" bind:value={ticks.outletName} maxlength="100" aria-invalid={bad(ticks.outletName) ? 'true' : undefined} aria-describedby={bad(ticks.outletName) ? `${uid}-names` : undefined} />
				</div>
				<p class="tick-all">
					<button type="button" class="btn btn-sm" onclick={() => pending && (draft.ticks[pending.id] = tickAll(pending.plan, ticks))} data-testid="start-tick-all">Tick every value</button>
					<span class="hint">{p.units.length} {p.units.length === 1 ? 'unit' : 'units'}, upstream first.</span>
				</p>
				{#if dup || blank}<p class="err" role="alert" id="{uid}-names">{dup ? `Two hydrological units would be called “${dup}”: give each its own name.` : 'Every hydrological unit needs a name: fill in the empty one.'}</p>{/if}
				<ul class="units">
					{#each ticks.units as t, i (t.key)}
						{@const u = p.units[i]!}
						{@const offer = unitOffers(u)}
						<li
							class="unit"
							data-testid="start-unit"
							data-key={u.key}
							data-piece-card={u.key}
							onmouseenter={() => light(u.key)}
							onmouseleave={() => light(null)}
							onfocusin={() => light(u.key)}
							onfocusout={(e) => cardOut(e, u.key)}
						>
							<div class="field">
								<label for="{uid}-name-{u.key}" class="named"
									><PieceBadge label={pieceOf.get(u.key)?.label ?? String(i + 1)} tint={pieceOf.get(u.key)?.tint ?? -1} /> <span>Name <span class="muted small">· {u.role === 'unit' ? 'its boundary' : ROLE_LABEL[u.role].toLowerCase()}: “{u.featureName}”</span></span></label
								>
								<input id="{uid}-name-{u.key}" bind:value={t.name} maxlength="100" aria-invalid={bad(t.name) ? 'true' : undefined} aria-describedby={bad(t.name) ? `${uid}-names` : undefined} />
							</div>
							{#if u.role === 'gauge' && u.totalAreaM2 !== null}<p class="hint">It measures {km2Text(u.totalAreaM2)} of the catchment above it; a gauge owns no land of its own.</p>{/if}
							{#if offer.area}
								<label class="check">
									<input type="checkbox" bind:checked={t.area} data-testid="start-tick-area" />
									{#if u.role === 'unit'}
										<span>Area <strong>{km2Text(u.areaM2)}</strong>: its boundary on the map{u.demAreaM2 ? ` (the elevation model gives ${km2Text(u.demAreaM2)} draining to its outflow)` : ''}</span>
									{:else}
										<span>Area <strong>{km2Text(u.areaM2)}</strong>: what drains to it and to no unit above it (its whole catchment: {km2Text(u.totalAreaM2)}), saved as its parcel</span>
									{/if}
								</label>
								{#if t.area && offersEffective(u.areaM2, u.nonContributingM2)}
									<!-- Its piece holds pans (195): gross (the default) or effective, chosen here, never silently. -->
									<AreaBasisChoice areaM2={u.areaM2!} ncM2={u.nonContributingM2!} bind:basis={() => t.areaBasis ?? 'gross', (v) => (t.areaBasis = v)} testid="start-area-basis" />
								{/if}
							{:else if u.role !== 'user'}
								<p class="hint">No area proposed: type it on the Network, or draw its parcel and Use it.</p>
							{/if}
							{#if offer.drainsInto}
								<label class="check">
									<input type="checkbox" bind:checked={t.drainsInto} data-testid="start-tick-drains" />
									<span>Drains into <strong>{drainsIntoName(p, ticks, u)}</strong></span>
								</label>
							{:else}
								<p class="hint">Drains into the outflow gauge until you set the order on the Network.</p>
							{/if}
							{#if u.members?.some((m) => m.role === 'dam')}
								<p class="hint" data-testid="start-composite-dam">Its composite dam: {memberNames(u.members.filter((m) => m.role === 'dam'))}. Its volume and the area draining to it are yours to enter on the unit; the register of dams is a reference only.</p>
							{/if}
							{#if u.members?.some((m) => m.role === 'abstraction')}
								<p class="hint" data-testid="start-river-pump">Its river pump: {memberNames(u.members.filter((m) => m.role === 'abstraction'))}. Its capacity is yours to enter on the unit.</p>
							{/if}
							{#if placementLine(u.placement, u.snapDistanceM, pending.methodVersion)}<p class="hint" data-testid="start-placement">{placementLine(u.placement, u.snapDistanceM, pending.methodVersion)}</p>{/if}
							{#if u.placement?.larger}
								{#if u.placement.larger.outline}<p class="hint">If the dam is on that river, <button type="button" class="link" disabled={!!busy} onclick={() => useLarger(u.key)} data-testid="start-use-outline-channel">use that channel</button>; if it is filled by a pump or a furrow, keep it.</p>{:else}<p class="hint">A much larger channel runs {fmtNum(u.placement.larger.distanceM, 0)} m away: <button type="button" class="link" disabled={!!busy} onclick={() => useLarger(u.key)} data-testid="start-use-larger">use that channel</button>, or keep the point if it is on the small stream.</p>{/if}
							{/if}
						</li>
					{/each}
					<li
						class="unit"
						data-testid="start-rest"
						data-piece-card={REST_KEY}
						onmouseenter={() => light(REST_KEY)}
						onmouseleave={() => light(null)}
						onfocusin={() => light(REST_KEY)}
						onfocusout={(e) => cardOut(e, REST_KEY)}
					>
						{#if pieceOf.has(REST_KEY)}<PieceBadge label="R" tint={-1} />{/if}
						<label class="check">
							<input type="checkbox" bind:checked={ticks.rest.include} data-testid="start-tick-rest" />
							<span>Add <strong>the rest of the catchment</strong> as a unit (what drains to the outlet through no unit; without it the model’s catchment is only the units’)</span>
						</label>
						{#if restIsEmpty(p)}
							<p class="hint" data-testid="start-rest-empty">The units’ boundaries cover the catchment, so nothing is left for it: Tick every value leaves it out.</p>
						{/if}
						{#if p.rest.members?.length}
							<p class="hint" data-testid="start-rest-members">In no unit’s boundary: {memberNames(p.rest.members)}{ticks.rest.include ? '; linked to the rest of the catchment' : ''}.</p>
						{/if}
						{#if ticks.rest.include}
							<div class="field">
								<label for="{uid}-rest-name">Its name</label>
								<input id="{uid}-rest-name" bind:value={ticks.rest.name} maxlength="100" aria-invalid={bad(ticks.rest.name) ? 'true' : undefined} aria-describedby={bad(ticks.rest.name) ? `${uid}-names` : undefined} />
							</div>
							{#if restOffersDrainsInto(p)}
								<label class="check">
									<input type="checkbox" bind:checked={() => !!ticks.rest.drainsInto, (v) => (ticks.rest.drainsInto = v)} data-testid="start-tick-rest-drains" />
									<span>Drains into <strong>{restDrainsIntoName(p, ticks)}</strong>: the first unit its flow path meets, from where most of it drains</span>
								</label>
							{:else}
								<p class="hint" data-testid="start-rest-outflow">{p.fromDem && (p.rest.geometry || p.rest.drainsIntoProposed === false) ? 'Drains into the outflow gauge: no unit lies below it.' : 'Drains into the outflow gauge until you set the order on the Network.'}</p>
							{/if}
							{#if restOffersArea(p)}
								<label class="check">
									<input type="checkbox" bind:checked={ticks.rest.area} data-testid="start-tick-rest-area" />
									{#if p.rest.geometry}
										<span>Area <strong>{km2Text(p.rest.areaM2)}</strong>{p.fromDem ? '' : ' (the boundary)'}, saved as its parcel</span>
									{:else}
										<span>Area <strong>{km2Text(p.rest.areaM2)}</strong>: the catchment less the units’ boundaries (no outline of its own)</span>
									{/if}
								</label>
								{#if ticks.rest.area && offersEffective(p.rest.areaM2, p.rest.nonContributingM2)}
									<AreaBasisChoice
										areaM2={p.rest.areaM2!}
										ncM2={p.rest.nonContributingM2!}
										bind:basis={() => ticks.rest.areaBasis ?? 'gross', (v) => (ticks.rest.areaBasis = v)}
										testid="start-rest-area-basis"
									/>
								{/if}
							{/if}
						{/if}
					</li>
				</ul>
				<details class="how">
					<summary>How it was made</summary>
					<dl class="facts">
						<dt>Dataset</dt>
						<dd>{pending.dataset ?? 'None: no elevation model on the server'}</dd>
						<dt>Method</dt>
						<dd>{pending.method} [{pending.methodVersion}]</dd>
						{#if p.cellSizeM}<dt>Cell size</dt><dd>{fmtNum(p.cellSizeM, 0)} m</dd>{/if}
						{#if p.pans}<dt>Pans</dt><dd>{p.pans.method}</dd>{/if}
					</dl>
					<p class="hint">A proposal from an elevation model, not a survey: check each area against the map before you tick it. <HelpTip key="elevation-model" label="About the elevation model’s accuracy" /></p>
				</details>
			</div>
		{:else if step === 'data'}
			<div data-testid="start-data">
				<p class="lead">The network is in. Next, the data, each proposed from the map and accepted where it lives, in the order a run reads it; each line says what the project holds now.</p>
				{#if dataItems}
					<StartDataList items={dataItems} />
				{:else}
					<p class="muted" data-testid="start-data-loading">Reading what the project holds…</p>
				{/if}
				<StartUnitsData {projectId} {nodes} {modelDirty} onapplied={ondataapplied} />
			</div>
		{/if}
		{#if error}<p class="err" role="alert" data-testid="start-error">{error}</p>{/if}
	</div>

	{#snippet actions()}
		<button type="button" class="btn" onclick={() => (open = false)}>Close</button>
		{#if step === 'points'}
			{#if draft.pointsAsked && !boundary}<button type="button" class="btn" onclick={() => ((draft.pointsAsked = false), void focusTitle())}>Back</button>{/if}
			<button type="submit" form="{uid}-points" class="btn btn-primary" disabled={busy === 'propose' || (!boundary && !outlet)} data-testid="start-propose">
				{busy === 'propose' ? 'Proposing…' : 'Propose the network'}
			</button>
		{:else if step === 'review' && pending}
			{@const p = pending}
			<button type="button" class="btn btn-ghost" disabled={!!busy} onclick={() => discard(p)} data-testid="start-discard">{busy === 'discard' ? 'Discarding…' : 'Discard'}</button>
			<button type="button" class="btn btn-primary" disabled={!!busy || !!dup || blank || planBeforeBoundaries(p.plan)} onclick={() => apply(p)} data-testid="start-apply">{busy === 'apply' ? 'Applying…' : 'Apply the ticked values'}</button>
		{/if}
	{/snippet}
</Dialog>

<style>
	.start {
		container: start-sheet / inline-size;
	}
	.start,
	.review,
	form {
		display: grid;
		gap: 0.75rem;
	}
	.tick-all {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		margin: 0;
	}
	.steps {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem 0.75rem;
		font-size: 0.85rem;
		color: var(--text-muted);
	}
	.steps li {
		display: flex;
		align-items: center;
		gap: 0.3rem;
	}
	.steps li[aria-current='step'] {
		color: var(--text);
		font-weight: 600;
	}
	.steps .n {
		display: inline-grid;
		place-items: center;
		width: 1.4rem;
		height: 1.4rem;
		border-radius: 50%;
		border: 1px solid var(--border);
		font-size: var(--font-xs);
	}
	.steps li[aria-current='step'] .n {
		background: var(--accent);
		border-color: var(--accent);
		color: var(--accent-contrast);
	}
	.steps li.done .n {
		background: var(--accent-soft);
	}
	.sub {
		font-size: 0.95rem;
		margin: 0;
	}
	.lead {
		margin: 0;
	}
	.ways {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.points,
	.units,
	.warnings {
		margin: 0;
		padding: 0;
		display: grid;
		gap: 0.5rem;
	}
	.points,
	.units {
		list-style: none;
	}
	.warnings {
		padding-left: 1.2rem;
	}
	.points li {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 15rem);
		gap: 0.25rem 0.75rem;
		align-items: center;
	}
	.pname {
		overflow-wrap: anywhere;
	}
	.unit {
		display: grid;
		gap: 0.4rem;
		padding: 0.6rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--bg);
	}
	.field {
		display: grid;
		gap: 0.25rem;
	}
	.named {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}
	.check {
		min-height: 24px;
	}
	.hint {
		font-size: 0.85rem;
		color: var(--text-muted);
		margin: 0;
	}
	.err {
		color: var(--danger);
		margin: 0;
	}
	.waiting {
		display: grid;
		gap: 0.4rem;
		padding: 0.6rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--accent-soft);
	}
	.waiting p {
		margin: 0;
	}
	.waiting progress {
		width: 100%;
	}
	.how summary {
		cursor: pointer;
		min-height: 24px;
		color: var(--accent);
		font-weight: 600;
	}
	.how[open] summary {
		margin-bottom: 0.5rem;
	}
	.facts {
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: 0.25rem 0.75rem;
		margin: 0 0 0.5rem;
	}
	.facts dt {
		color: var(--text-muted);
	}
	.facts dd {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.link {
		background: none;
		border: none;
		padding: 0;
		color: var(--accent);
		text-decoration: underline;
		cursor: pointer;
		font: inherit;
		min-height: 24px;
	}
	@container start-sheet (max-width: 26rem) {
		.points li {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
