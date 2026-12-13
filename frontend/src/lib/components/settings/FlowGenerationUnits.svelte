<!--
	Settings → Flow generation → Per unit (issue #553 round 3, docs/ui.md § Model settings, docs/model.md §2.4i):
	one row per land unit with its rainfall station (settings.rainStations.units), whether the station's rain is scaled
	to the unit's MAP (the ratio shown beside it), and the station whose monthly factors correct the unit's CHIRPS on
	the station's gaps; then each station in use, once, with its MAP and where its CHIRPS is read (its coordinates, or
	the unit it stands in, settings.rainStations.sites). Satellite rain is never a unit's station: it only fills the
	station's gaps. Each unit's gaps follow its patching priority (issue #612, settings.rainStations.units[id].patch):
	an ordered list of pull-downs, other stations and CHIRPS, each station with how many of the main station's gaps
	it fills or why it can't help (patchChoices.ts, loaded when a unit has a station). The unit's Driver rainfall
	(engine ≥ 1.114.0, §2.4h *CHIRPS as a unit's driver*) is a station, or its own CHIRPS bias-corrected or raw
	(settings.unitRain.chirpsUnits, the second bound setting), never both; a CHIRPS driver shows the unit's MAP, its
	CHIRPS mean annual rain and the factor (chirpsDriverPreview.ts, loaded when a unit has one), and says when it won't
	run as chosen. "Not set" keeps the unit on the rule it ran on before stations (§2.4h), so a project from
	before them runs as it did. Several units may share a station; ticking rows sets one driver for all of them.
	Each unit's Satellite rain (engine ≥ 1.126.0, issue #1007, §2.4h *A unit's satellite rain*) is CHIRPS (stored as none),
	IMERG or a gap combination (settings.unitRain.satelliteUnits): it stands where the unit's CHIRPS is read, its level
	to the MAP, a CHIRPS driver and a station's gaps alike, so a unit may have a station and a satellite rain both;
	ticking rows sets one for all of them too.
	Bind the settings (null = none). Its own chunk (lazySections.ts): the Settings tab chunk sits at its ceiling.
-->
<script lang="ts">
	import { unitChirpsChoiceNotes, type RainStationSettings, type SeriesMeta, type UnitChirpsChoice, type UnitRainSettings } from '@water-management/engine';
	import { fmtNum } from '#lib/format/number.js';
	import { stationHref } from './unitRain';
	import PatchChain from './PatchChain.svelte';
	import {
		assignmentLine,
		CHIRPS_DRIVER,
		chirpsDriverLine,
		chirpsOfDriver,
		DRIVER_LABEL,
		withUnitsDriver,
		type ChirpsDriverPreview,
		CHIRPS_PATCH,
		namesLine,
		patchFromValues,
		withUnitPatch,
		stationsInUse,
		unitStationRows,
		withStationSite,
		withUnitCorrectAgainst,
		withUnitLevelOnly,
		GAP_METHOD_OPTIONS,
		gapMethodText,
		gapMethodValue,
		patchSatelliteText,
		SATELLITE_HELP,
		SATELLITE_OPTIONS,
		satelliteName,
		satelliteOfValue,
		satelliteOptionsFor,
		withUnitsSatellite,
		withUnitScale,
		type PatchUsability,
		type PatchValue,
		type StationOption,
		type UnitNode
	} from './flowGeneration';

	let {
		value = $bindable(),
		unitRain = $bindable(),
		readonly = false,
		nodes = [],
		stations,
		projectId,
		rainSeries,
		chirpsBiasCorrection
	}: {
		value: RainStationSettings | null | undefined;
		/** settings.unitRain: its chirpsUnits holds each unit's CHIRPS driver (engine ≥ 1.114.0). */
		unitRain?: UnitRainSettings | null | undefined;
		/** The project's rain series (kind and site), for the lines saying a CHIRPS driver won't run as chosen; without it they wait for the preview. */
		rainSeries?: readonly (Pick<SeriesMeta, 'kind'> & { siteNodeId?: string | null })[];
		/** settings.chirpsBiasCorrection: `none` makes no §2.4b factors to correct a unit's CHIRPS with. */
		chirpsBiasCorrection?: string;
		readonly?: boolean;
		nodes?: readonly UnitNode[];
		/** The project's rainfall stations (flowGeneration.ts stationOptions); undefined until the series list loads. */
		stations?: readonly StationOption[];
		/** The project, for each patch station's fill count (patchChoices.ts); without it the counts aren't shown. */
		projectId?: string;
	} = $props();

	const uid = $props.id();
	const list = $derived(stations ?? []);
	const rows = $derived(unitStationRows(nodes, value, list, unitRain));
	const inUse = $derived(stationsInUse(rows, list));
	const land = $derived(rows.map((r) => r.unit));
	/** The rows ticked for the select-several action (node ids); forgotten for a unit that is no longer one. */
	let picked = $state<string[]>([]);
	const pickedNow = $derived(picked.filter((id) => rows.some((r) => r.unit.id === id)));
	let bulkStation = $state('');
	const bulkChirps = $derived(chirpsOfDriver(bulkStation));
	/** The satellite rain the select-several action gives (issue #1007): '' is CHIRPS. */
	let bulkSatellite = $state('');
	/** The patching priority the select-several action gives (issue #612): the default, the corrected CHIRPS alone. */
	let bulkPatch = $state<PatchValue[]>([CHIRPS_PATCH]);

	// Each patch station's fill of the main station's gaps, or why it can't help (issue #612): asked for once per
	// main station and scaling, from the engine over the stored model input, when a unit has a station.
	const choiceKey = (main: string, scale: boolean) => `${main}|${scale}`;
	let usability = $state<Record<string, Record<string, PatchUsability>>>({});
	let choicesFailed = $state(false);
	const asked = new Set<string>();
	let forgot = false;
	$effect(() => {
		if (!projectId) return;
		const ids = list.map((st) => st.id);
		for (const r of rows) {
			if (!r.station) continue;
			const k = `${choiceKey(r.station.id, r.scale)}|${ids.join(',')}`;
			if (asked.has(k)) continue;
			asked.add(k);
			const [main, scale] = [r.station.id, r.scale];
			import('./patchChoices')
				.then((m) => {
					if (!forgot) m.forgetPatchChoices(projectId), (forgot = true);
					return m.patchChoices(projectId, main, scale, ids);
				})
				.then((c) => (usability = { ...usability, [k]: c }))
				.catch(() => (choicesFailed = true));
		}
	});
	const usabilityOf = (r: (typeof rows)[number]) => (r.station ? (usability[`${choiceKey(r.station.id, r.scale)}|${list.map((st) => st.id).join(',')}`] ?? null) : null);
	const allPicked = $derived(rows.length > 0 && pickedNow.length === rows.length);

	// Each CHIRPS driver's MAP, CHIRPS mean annual rain and factor (engine ≥ 1.114.0): the engine's preview over the stored
	// model input with the form's choices, unit-rain setting and CHIRPS bias mode, asked for again when any changes.
	const choices = $derived(Object.fromEntries(rows.filter((r) => r.chirps).map((r) => [r.unit.id, { correction: r.chirps! }])) as Record<string, UnitChirpsChoice>);
	const choicesKey = $derived(JSON.stringify([choices, unitRain ?? null, chirpsBiasCorrection ?? null]));
	const anyChirps = $derived(rows.some((r) => r.chirps));
	let previews = $state<{ key: string; byUnit: Record<string, ChirpsDriverPreview> } | null>(null);
	/** The key whose preview failed (no model input to run on yet): its rows say so, and a change of the choices asks again. */
	let previewFailed = $state<string | null>(null);
	let previewForgot = false;
	$effect(() => {
		const key = choicesKey;
		if (!projectId || !anyChirps || previews?.key === key || previewFailed === key) return;
		const [c, ur, bias] = JSON.parse(key) as [Record<string, UnitChirpsChoice>, UnitRainSettings | null, string | null];
		import('./chirpsDriverPreview')
			.then((m) => {
				if (!previewForgot) m.forgetChirpsDriverPreview(projectId), (previewForgot = true);
				return m.chirpsDriverPreview(projectId, c, { unitRain: ur, ...(bias ? { chirpsBiasCorrection: bias } : {}) });
			})
			.then((byUnit) => {
				if (key === choicesKey) previews = { key, byUnit };
			})
			.catch((e: unknown) => {
				// Shown on the rows (a project with no rain to run on yet), and logged, never silent.
				console.warn('the CHIRPS driver preview could not be worked out', e);
				previewFailed = key;
			});
	});
	const previewState = $derived(!projectId ? 'none' : previews?.key === choicesKey ? 'ready' : previewFailed === choicesKey ? 'failed' : 'loading');
	const notes = $derived(rainSeries ? unitChirpsChoiceNotes(nodes, { unitRain, rainStations: value, chirpsBiasCorrection }, rainSeries) : { noChirps: [], rawInstead: [] });
	const driverLine = (r: (typeof rows)[number]) =>
		chirpsDriverLine(r.chirps!, r.unit.mapMm, previewState === 'ready' ? (previews!.byUnit[r.unit.id] ?? null) : null, {
			noChirps: notes.noChirps.some((n) => n.id === r.unit.id),
			rawInstead: notes.rawInstead.some((n) => n.id === r.unit.id)
		});
	/** While the preview loads, or when it failed, what a CHIRPS row says in place of its figures (none for a unit with no CHIRPS). */
	const pendingText = (r: (typeof rows)[number]) =>
		notes.noChirps.some((n) => n.id === r.unit.id)
			? null
			: previewState === 'loading'
				? 'Working out its MAP ÷ its CHIRPS mean annual rain…'
				: previewState === 'failed'
					? 'Its MAP and CHIRPS mean annual rain show once the project has rain to run on.'
					: null;
	/** Give `ids` the driver `v` (a station, a CHIRPS choice, or '' for none), in both settings. */
	function setDriver(ids: readonly string[], v: string, patch?: Parameters<typeof withUnitsDriver>[4]) {
		const next = withUnitsDriver(value, unitRain, ids, v, patch);
		value = next.rainStations;
		if (next.unitRain !== unitRain) unitRain = next.unitRain;
	}

	const ratioText = (r: (typeof rows)[number]) => {
		if (!r.station) return '';
		if (!r.scale) return '× 1, as recorded';
		if (r.noRatioWhy) return `× 1: ${r.noRatioWhy}`;
		return `× ${fmtNum(r.ratio.ratio, 3, true)}${r.ratio.clamped ? ` (clamped from ${fmtNum(r.ratio.own ?? 0, 3, true)})` : r.ratio.outsideBand ? ', outside 0.5–2: check the MAPs' : ''}`;
	};
	const mapText = (mm: number | null | undefined, source: string | null | undefined) => (mm == null ? 'No MAP' : `${fmtNum(mm, 1, true)} mm${source ? ` (${source})` : ''}`);

	function togglePick(id: string, on: boolean) {
		picked = on ? [...pickedNow.filter((x) => x !== id), id] : pickedNow.filter((x) => x !== id);
	}
	function assignPicked() {
		setDriver(pickedNow, bulkStation, patchFromValues(bulkPatch));
		picked = [];
	}
	/** Give `ids` the satellite rain `v` ('' for CHIRPS, stored as none). */
	function setSatellite(ids: readonly string[], v: string) {
		const next = withUnitsSatellite(unitRain, ids, satelliteOfValue(v));
		if (next !== unitRain) unitRain = next;
	}
	function satellitePicked() {
		setSatellite(pickedNow, bulkSatellite);
		picked = [];
	}
</script>

<!-- One patching priority (issue #612): PatchChain.svelte, shared with the catchment's station. -->
<!-- A unit's row (`r`) names its satellite rain in the list (issue #1007): picking another there sets it, as the Satellite rain column does. -->
{#snippet chain(values: PatchValue[], set: (v: PatchValue[]) => void, mainId: string | null, who: string, use: Record<string, PatchUsability> | null, r?: (typeof rows)[number])}
	<PatchChain
		{values}
		{set}
		{mainId}
		{who}
		{use}
		stations={list}
		{readonly}
		chirpsText={r ? patchSatelliteText(r.satellite, r.levelOnly) : 'the unit’s own CHIRPS, corrected month by month against the station’s rain at the unit’s MAP'}
		satellite={r
			? {
					options: satelliteOptionsFor(r.satellite),
					value: r.satellite ?? '',
					set: (v) => setSatellite([r.unit.id], v),
					suffix: r.levelOnly ? 'levelled' : 'corrected'
				}
			: undefined}
	/>
{/snippet}

<div class="flowgen-units" id="fld-stations" data-testid="flowgen-units">
	<p class="hint state" data-testid="flowgen-assigned">{assignmentLine(rows)}</p>
	{#if stations !== undefined && !list.length}
		<p class="hint" role="note" data-testid="flowgen-no-stations">
			The project has no rainfall station yet. Add one in the Data tab with Add data → Rainfall: station, with its MAP and source.
		</p>
	{/if}
	{#if rows.length}
		{#if !readonly}
			<div class="bulk" role="group" aria-labelledby="{uid}-bulk-l" data-testid="flowgen-bulk">
				<span class="lbl" id="{uid}-bulk-l">{pickedNow.length ? `${pickedNow.length === 1 ? '1 unit' : `${pickedNow.length} units`} ticked` : 'Tick units to give them one driver'}</span>
				<label class="visually-hidden" for="{uid}-bulk">Driver rainfall for the ticked units</label>
				<select id="{uid}-bulk" bind:value={bulkStation} disabled={!pickedNow.length}>
					<option value="">{DRIVER_LABEL.none}</option>
					<option value={CHIRPS_DRIVER.bias}>{DRIVER_LABEL.bias}</option>
					<option value={CHIRPS_DRIVER.raw}>{DRIVER_LABEL.raw}</option>
					{#if list.length}
						<optgroup label="Rainfall stations">
							{#each list as s (s.id)}<option value={s.id}>{s.name}</option>{/each}
						</optgroup>
					{/if}
				</select>
				<button type="button" class="btn btn-sm" disabled={!pickedNow.length} onclick={assignPicked}>Assign to the ticked units</button>
				<label class="visually-hidden" for="{uid}-bulk-sat">Satellite rain for the ticked units</label>
				<select id="{uid}-bulk-sat" bind:value={bulkSatellite} disabled={!pickedNow.length} data-testid="flowgen-bulk-satellite">
					{#each SATELLITE_OPTIONS as o (o.value)}<option value={o.value}>{o.label}</option>{/each}
				</select>
				<button type="button" class="btn btn-sm" disabled={!pickedNow.length} onclick={satellitePicked}>Set their satellite rain</button>
				{#if bulkStation && !bulkChirps}
					<div class="bulk-chain">
						<span class="lbl">Then patch gaps from</span>
						{@render chain(bulkPatch, (v) => (bulkPatch = v), bulkStation, 'the ticked units', null)}
					</div>
				{/if}
			</div>
		{/if}
		<div class="rows-box">
			<div class="table-wrap">
				<table class="data compact" data-testid="flowgen-rows">
					<caption class="visually-hidden">Each land unit’s driver rainfall</caption>
					<thead>
						<tr>
							{#if !readonly}
								<th scope="col" class="pick">
									<label class="visually-hidden" for="{uid}-all">Tick every unit</label>
									<input id="{uid}-all" type="checkbox" checked={allPicked} onchange={(e) => (picked = e.currentTarget.checked ? rows.map((r) => r.unit.id) : [])} />
								</th>
							{/if}
							<th scope="col">Unit and its MAP</th>
							<th scope="col">Driver rainfall</th>
							<th scope="col">Satellite rain</th>
							<th scope="col">Then patch gaps from</th>
							<th scope="col">Scale to unit MAP</th>
							<th scope="col">Gaps: satellite rain against</th>
						</tr>
					</thead>
					<tbody>
						{#each rows as r (r.unit.id)}
							{@const line = r.chirps ? driverLine(r) : null}
							{@const pending = line && !line.text ? pendingText(r) : null}
							<tr data-testid="flowgen-row" data-unit={r.unit.id}>
								{#if !readonly}
									<td class="pick">
										<input type="checkbox" aria-label="Tick {r.unit.name}" checked={pickedNow.includes(r.unit.id)} onchange={(e) => togglePick(r.unit.id, e.currentTarget.checked)} />
									</td>
								{/if}
								<th scope="row">
									<span class="name">{r.unit.name}</span>
									<span class="small" data-testid="flowgen-unit-map">MAP: {mapText(r.unit.mapMm, r.unit.mapSource)}</span>
								</th>
								<td data-label="Driver rainfall">
									<select
										aria-label="Driver rainfall for {r.unit.name}"
										aria-describedby={line && (line.text || line.fallback || pending) ? `${uid}-driver-${r.unit.id}` : undefined}
										disabled={readonly}
										value={r.driver}
										aria-invalid={r.missing || undefined}
										onchange={(e) => setDriver([r.unit.id], e.currentTarget.value)}
									>
										<option value="">{DRIVER_LABEL.none}</option>
										<option value={CHIRPS_DRIVER.bias}>{DRIVER_LABEL.bias}</option>
										<option value={CHIRPS_DRIVER.raw}>{DRIVER_LABEL.raw}</option>
										{#if list.length || r.missing}
											<optgroup label="Rainfall stations">
												{#if r.missing}<option value={r.assignment?.stationId}>A station the project no longer has</option>{/if}
												{#each list as s (s.id)}<option value={s.id}>{s.name}</option>{/each}
											</optgroup>
										{/if}
									</select>
									{#if r.missing}<span class="err small" data-testid="flowgen-missing">Its station was deleted: runs keep the unit on the rule before stations until another is picked.</span>{/if}
									{#if line && (line.text || line.fallback || pending)}
										<span class="small block" id="{uid}-driver-{r.unit.id}">
											{#if line.text}<span data-testid="flowgen-chirps-level">{line.text}.</span>{/if}
											{#if pending}<span class="muted" data-testid="flowgen-chirps-pending">{pending}</span>{/if}
											{#if line.fallback}<span class="warn block" data-testid="flowgen-chirps-fallback">{line.fallback}</span>{/if}
										</span>
									{/if}
								</td>
								<td data-label="Satellite rain">
									<select
										aria-label="Satellite rain for {r.unit.name}"
										aria-describedby="{uid}-sat-help"
										data-testid="flowgen-satellite"
										disabled={readonly}
										value={r.satellite ?? ''}
										onchange={(e) => setSatellite([r.unit.id], e.currentTarget.value)}
									>
										{#each satelliteOptionsFor(r.satellite) as o (o.value)}<option value={o.value}>{o.label}</option>{/each}
									</select>
								</td>
								<td data-label="Then patch gaps from">
									{#if r.station}
										{@render chain(r.patch, (v) => (value = withUnitPatch(value, r.unit.id, patchFromValues(v))), r.station.id, r.unit.name, usabilityOf(r), r)}
									{:else}
										<span class="muted small">–</span>
									{/if}
								</td>
								<td data-label="Scale to unit MAP">
									{#if r.station}
										<label class="check">
											<input
												type="checkbox"
												aria-label="Scale to unit MAP: {r.unit.name}"
												aria-describedby="{uid}-ratio-{r.unit.id}"
												disabled={readonly}
												checked={r.scale}
												onchange={(e) => (value = withUnitScale(value, r.unit.id, e.currentTarget.checked))}
											/>
											<span id="{uid}-ratio-{r.unit.id}" data-testid="flowgen-ratio">{ratioText(r)}</span>
										</label>
									{:else}
										<span class="muted small">–</span>
									{/if}
								</td>
								<td data-label="Gaps: satellite rain against">
									{#if r.station}
										<select
											aria-label="Station correcting {r.unit.name}’s satellite rain"
											disabled={readonly}
											value={r.correctAgainst === r.station.id ? '' : (r.correctAgainst ?? '')}
											onchange={(e) => (value = withUnitCorrectAgainst(value, r.unit.id, e.currentTarget.value || null))}
										>
											<option value="">Its station ({r.station.name})</option>
											{#each list.filter((s) => s.id !== r.station?.id) as s (s.id)}<option value={s.id}>{s.name}</option>{/each}
										</select>
										<select
											data-testid="flowgen-gap-method"
											aria-label="How {r.unit.name}’s {satelliteName(r.satellite)} meets the station"
											aria-describedby="{uid}-level-{r.unit.id}"
											disabled={readonly}
											value={gapMethodValue(r.levelOnly)}
											onchange={(e) => (value = withUnitLevelOnly(value, r.unit.id, e.currentTarget.value === 'level'))}
										>
											{#each GAP_METHOD_OPTIONS as o (o.value)}<option value={o.value}>{o.label}</option>{/each}
										</select>
										<span class="small muted block" id="{uid}-level-{r.unit.id}">{gapMethodText(r.levelOnly, satelliteName(r.satellite))}</span>
									{:else}
										<span class="muted small">–</span>
									{/if}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		</div>
		{#if choicesFailed}
			<p class="hint" role="note" data-testid="flowgen-patch-unknown">How many gaps each station fills shows once the project has rain to run on.</p>
		{/if}
		<span class="hint explain">
			On a station’s days the unit runs on its rain × unit MAP ÷ station MAP (held between 0.25 and 4), or as recorded with scaling off. On its gaps and
			unreliable days the first source in its patching priority with a reading fills in: another station × unit MAP ÷ that station’s MAP, or the unit’s
			own CHIRPS, corrected month by month against the chosen station’s rain at the unit’s MAP, so a filled day sits at the unit’s MAP like a station day.
			A station that has no reading on any of the main station’s gaps can’t help, and says so. A unit can instead run on its own CHIRPS: bias-corrected
			against the reference gauge (or the catchment’s CHIRPS bias factors) and levelled to its MAP, or raw, levelled only by its MAP ÷ its CHIRPS mean
			annual rain; bias-corrected runs raw when there is no point rainfall record to correct against. A unit left Not set keeps the rule it ran on
			before stations (Units without a station, below).
		</span>
		<span class="hint explain" id="{uid}-sat-help" data-testid="flowgen-satellite-help">{SATELLITE_HELP}</span>
	{/if}
	{#if inUse.length}
		<!-- Each station once, however many units share it (issue #553): its MAP and where its CHIRPS is read for the pairing. -->
		<ul class="stations" aria-label="Stations in use" data-testid="flowgen-stations">
			{#each inUse as u (u.station.id)}
				{@const st = u.station.station}
				{@const placed = st?.lat != null && st?.lon != null}
				{@const site = value?.sites?.[u.station.id]?.unitId ?? ''}
				<li data-testid="flowgen-station" data-station={u.station.id}>
					<strong>{u.station.name}</strong>: MAP <span data-testid="flowgen-station-map">{mapText(st?.mapMm, st?.mapSource)}</span>.
					{#if u.units.length}<span class="muted">Runs {namesLine(u.units)}.</span>{/if}
					{#if u.patches.length}<span class="muted">Patches {namesLine(u.patches)}.</span>{/if}
					<a href={stationHref(u.station)}>{readonly ? 'See it in Series details' : st?.mapMm == null ? 'Set its MAP in Series details' : 'Change it in Series details'}</a>
					{#if placed}
						<span class="small block">Its CHIRPS is read at its own place ({fmtNum(st!.lat!, 4, true)}, {fmtNum(st!.lon!, 4, true)}).</span>
					{:else}
						<span class="block site">
							<label for="{uid}-site-{u.station.id}">Stands in</label>
							<select
								id="{uid}-site-{u.station.id}"
								disabled={readonly}
								value={site}
								onchange={(e) => (value = withStationSite(value, u.station.id, e.currentTarget.value || null))}
								aria-describedby="{uid}-site-{u.station.id}-h"
							>
								<option value="">Not set: no place to read its CHIRPS</option>
								{#each land as n (n.id)}<option value={n.id}>{n.name}</option>{/each}
							</select>
							<span class="small" id="{uid}-site-{u.station.id}-h">
								{site ? 'Its pairing compares it with that unit’s CHIRPS.' : 'Without coordinates or a unit, its pairing is refused and its gaps fall back to the catchment rain.'}
							</span>
						</span>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
</div>

<style>
	.flowgen-units {
		margin-top: 0.5rem;
	}
	.hint {
		display: block;
		font-size: var(--font-sm);
		max-width: 75ch;
	}
	.state {
		margin: 0 0 0.4rem;
	}
	.small {
		font-size: var(--font-sm);
	}
	.block {
		display: block;
	}
	.muted {
		color: var(--text-2);
	}
	.err {
		display: block;
		color: var(--danger);
	}
	.warn {
		color: var(--warning);
	}
	.bulk {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.4rem 0.6rem;
		margin: 0.25rem 0 0.5rem;
	}
	.bulk .lbl {
		font-size: var(--font-sm);
		color: var(--text-2);
	}
	.name {
		display: block;
	}
	th[scope='row'] .small {
		display: block;
		font-weight: 400;
		color: var(--text-2);
		overflow-wrap: anywhere;
	}
	td select {
		max-width: 100%;
	}
	.check {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
		min-height: 36px;
	}
	.pick {
		width: 2rem;
	}
	.bulk-chain {
		flex-basis: 100%;
	}
	.stations {
		margin: 0.5rem 0 0;
		padding-left: 1.1rem;
		max-width: 75ch;
	}
	.stations li + li {
		margin-top: 0.35rem;
	}
	.stations a {
		margin-left: 0.25rem;
	}
	.site {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem 0.5rem;
		margin-top: 0.2rem;
	}
	.site label {
		font-size: var(--font-sm);
		color: var(--text-2);
	}
	@media (pointer: coarse), (max-width: 640px) {
		.check,
		td select,
		.bulk select,
		.bulk .btn,
		.site select {
			min-height: var(--tap);
		}
		.pick input,
		.check input {
			min-width: 24px;
			min-height: 24px;
		}
	}
	/* Narrower than the table (a phone, or the panel beside the side index): each row is a block, the unit on top,
	   its fields under their labels (ui-playbook.md § 2 "Fit a wide table by stacking"). 40rem = 560 px. */
	.rows-box {
		container: flowgen-rows / inline-size;
	}
	@container flowgen-rows (max-width: 40rem) {
		table,
		tbody {
			display: block;
		}
		thead {
			display: none;
		}
		tr {
			display: grid;
			grid-template-columns: auto minmax(0, 1fr);
			gap: 0.4rem 0.75rem;
			padding: 0.6rem 0.25rem;
		}
		tr + tr {
			border-top: 1px solid var(--border);
		}
		table.data th,
		table.data td {
			display: block;
			padding: 0;
			border-bottom: none;
			text-align: left;
			min-width: 0;
		}
		td[data-label] {
			grid-column: 1 / -1;
		}
		td[data-label]::before {
			content: attr(data-label);
			display: block;
			font-size: var(--font-xs);
			color: var(--text-2);
		}
		td select {
			width: 100%;
		}
	}
</style>
