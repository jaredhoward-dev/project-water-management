<script lang="ts">
	// An area's rain under its rainfall station, opened from its row on the Data tab (issue #553 round 5,
	// docs/ui.md § Data): the rain used with the four lines behind it (the station as recorded, the station ×
	// the MAP ratio, the area's CHIRPS as stored and corrected) on one chart, a strip under it for the days the
	// rain used didn't come from the station, the day counts and the pairing's factors in words, and a CSV of
	// those lines. The lines are ./derivedRain.ts's, computed by the parent from the model input when opened.
	// A unit whose satellite rain stands in its CHIRPS's place (issue #1007) adds its IMERG as read, keeps its CHIRPS
	// as stored, and its corrected line names the chosen rain.
	import LineChart from '#lib/components/charts/LineChart.svelte';
	import DownloadMenu from '#lib/components/export/DownloadMenu.svelte';
	import { followRetry } from '#lib/components/common/loadState.js';
	import { fmtNum } from '#lib/format/number.js';
	import type { AreaRainLines } from './derivedRain';
	import { satelliteRead, satelliteSentence, satelliteWord, sourceLanes, sourceSummary } from './rainSources';
	import { datedCsv } from './groupedCsv';

	let {
		id,
		name,
		stationName,
		correctingName,
		lines,
		loading = false,
		error = null,
		onretry
	}: {
		/** The panel's element id (the row's disclosure controls it). */
		id: string;
		/** The area: "Average catchment rainfall" or the unit's name. */
		name: string;
		stationName: string;
		/** The station its CHIRPS is corrected against. */
		correctingName: string;
		lines: AreaRainLines | null;
		loading?: boolean;
		error?: string | null;
		onretry?: () => void;
	} = $props();

	const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
	const lanes = $derived(lines ? sourceLanes(lines.startDate, lines.source) : []);
	// Rain used last, so it is drawn over the four lines behind it, and a little wider; the palette in its order,
	// skipping --series-4 (LineChart's band colour); the strip's --series-9 / -10 stay clear of these.
	const series = $derived.by(() => {
		const l = lines;
		if (!l) return [];
		const at = (label: string, values: (number | null)[], color: string, style?: 'dashed', width?: number) => ({ label, startDate: l.startDate, values, color, ...(style ? { style } : {}), ...(width ? { width } : {}) });
		// Under a satellite rain the CHIRPS as stored is its own line, and the raw one is the chosen rain's (not drawn: IMERG alone is the IMERG line).
		const stored = l.chirpsStored ?? (satelliteRead(l) ? null : l.chirpsRaw);
		return [
			at(`${stationName} as recorded`, l.stationRaw, '--series-2', 'dashed'),
			at(`${stationName} × ${fmtNum(l.forcing.ratio, 2)}`, l.stationScaled, '--series-3'),
			...(stored ? [at('CHIRPS as stored', stored, '--series-5', 'dashed')] : []),
			...(l.imerg ? [at('IMERG as read', l.imerg, '--series-7', 'dashed')] : []),
			...(l.chirpsCorrected ? [at(`${satelliteWord(l)} corrected against ${correctingName}`, l.chirpsCorrected, '--series-6')] : []),
			at('Rain used', l.rainUsed, '--series-1', undefined, 2)
		];
	});
	const satelliteText = $derived(satelliteSentence(name, lines?.satellite));
	const fileName = $derived(`${name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase() || 'area'}-rain.csv`);
	const csvItem = $derived(
		lines
			? [
					{
						label: `${name}: rain used and its lines (CSV)`,
						url: `build:area-rain:${id}`,
						hint: 'Rain used, its source, the station and CHIRPS lines',
						build: async () => {
							const l = lines!;
							const text = datedCsv(
								[`${name}: rain used from ${stationName}; ${satelliteWord(l)} corrected against ${correctingName}; computed from the stored inputs, not stored`, ...(satelliteText ? [satelliteText] : [])],
								series.map((s) => ({ header: `${s.label} (mm)`, startDate: s.startDate, values: s.values })).concat([{ header: 'Rain used from', startDate: l.startDate, values: l.source as never }])
							);
							return { blob: new Blob([text], { type: 'text/csv;charset=utf-8' }), filename: fileName };
						}
					}
				]
			: []
	);
</script>

<div class="area-rain" {id} data-testid="area-rain">
	{#if error}
		<p class="err" role="alert">Couldn’t compute the rain of {name}: {error} {#if onretry}<button
				type="button"
				class="btn btn-sm"
				data-retry
				onclick={(e) => {
					// The computing line takes its place: the focus follows (followRetry).
					followRetry(e.currentTarget);
					onretry();
				}}>Try again</button
			>{/if}</p>
	{:else if loading || !lines}
		<p class="muted" role="status" data-loading={loading || undefined}>{loading ? 'Computing the rain from the stored inputs…' : 'A run reads no station for this area with the settings as saved.'}</p>
	{:else}
		<div class="area-head">
		<p class="facts" data-testid="area-rain-days">
			{sourceSummary(lines.source)}{#if satelliteText}{' '}<span data-testid="area-rain-satellite">{satelliteText}</span>{/if}
			{#if lines.refused}
				The station pairing for its CHIRPS gaps is refused: {lines.refused}.{lines.notLevelled ? ` Its CHIRPS can’t be levelled to the MAP instead: ${lines.notLevelled}.` : ''}
			{:else if lines.levelled}
				<!-- A pairing too short to fit (engine 1.124.0, model.md §2.4i): one factor, not fitted month by month. -->
				{#if lines.levelled.chosen}Its CHIRPS is levelled to the MAP, as its rain settings choose (Level CHIRPS to the MAP only), not bias-corrected against {correctingName}{:else}Its CHIRPS can’t be bias-corrected against {correctingName} ({lines.levelled.why}), so it is levelled to the MAP{/if}: × {fmtNum(lines.levelled.factor, 3)} in every month ({fmtNum(lines.levelled.levelMm, 0)} ÷
				{fmtNum(lines.levelled.chirpsMeanMm, 0)} mm).
			{:else if lines.factors}
				CHIRPS factors for {name}, fitted against {correctingName} adjusted to its MAP, January to December: {lines.factors.map((k, m) => `${MONTHS[m]} ${fmtNum(k, 2)}`).join(', ')}.
			{/if}
		</p>
		<DownloadMenu label="Rain used (CSV)" items={csvItem} align="end" />
		</div>
		<LineChart
			title="{name}: rain used and the lines behind it"
			unit="mm/day"
			height={280}
			{series}
			recentDays={365}
			recentLabel="Last year"
			{lanes}
			lanesLabel="Where the rain used came from"
			lanesNote="no strip: the station’s own reading × its ratio"
		/>
	{/if}
</div>

<style>
	.area-rain {
		display: grid;
		gap: 0.5rem;
		padding: 0.5rem 0 0.75rem;
		min-width: 0;
	}
	.facts {
		margin: 0;
		max-width: 60rem;
		font-size: 0.85rem;
		color: var(--text-2);
	}
	.err {
		margin: 0;
		color: var(--danger);
	}
	.area-head {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		justify-content: space-between;
		gap: 0.5rem 1rem;
	}
</style>
