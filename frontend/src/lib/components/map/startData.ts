// Start from the map's last step as a to-do list (issue #646 item 2, the
// hydrologist's review F2–F4; docs/design/start-from-map.md § The flow, step
// 4, docs/ui.md § Map): every data proposal a model started from the map
// needs before its first run, in the order a run reads them, each with a
// status worked out from what the project holds now (never a stored
// checkbox), and where it is accepted. The Start sheet's data step and the
// Map's Getting started pill show the same list, so it stays after the sheet
// is closed, until every item that a run needs is done. Pure: MapTab passes
// in what it has loaded.
import type { ProjectModel, ProjectSettings } from '@water-management/engine';
import type { MapFeature } from '#lib/api/types.js';
import { fmtDay, fmtNum, localIsoDate } from '#lib/format/number.js';
import type { RainReads } from './mapSetup';
import type { StaleValue } from './stale';

/**
 * Rain from the boundary reads at most 100 CHIRPS cells in 25 rows (backend feeds/config.ts BBOX_MAX_CELLS,
 * BBOX_MAX_ROWS), about this many km² at South African latitudes (docs/maps.md § Rain from the boundary, Limits).
 */
export const BOUNDARY_RAIN_MAX_KM2 = 2500;

export type DataItemId =
	| 'network'
	| 'method'
	| 'rain'
	| 'catchment-map'
	| 'unit-rain'
	| 'unit-map'
	| 'evaporation'
	| 'et0'
	| 'wr2012'
	| 'flow'
	| 'dams'
	| 'crops'
	| 'ewr'
	| 'run'
	| 'calibrate';
/** `done`; `partial` = started, or done for some units; `todo`; `unknown` = still loading. */
export type DataStatus = 'done' | 'partial' | 'todo' | 'unknown';

export interface DataItem {
	id: DataItemId;
	title: string;
	status: DataStatus;
	/** One line: what is there, or what to do. */
	detail: string;
	/** Where the value is proposed and accepted (a `?tab=` link on the project page)… */
	href: string;
	/** …and that place in words, the link's text ("Data → Data feeds"). */
	where: string;
	/** A second way in, when the value has one (Evaporation from the map beside the A-pan row). */
	more?: { href: string; text: string };
	/** A run goes without it (a check, or a value that has a stand-in): it never keeps the list open. */
	optional?: boolean;
}

/** A feed as the list reads it (GET …/feeds): its source and, for a unit's CHIRPS feed, the unit. */
export interface DataFeed {
	source: string;
	config: { unit?: { nodeId: string } | null };
}
/** A series as the list reads it (GET …/series). */
export interface DataSeries {
	kind: string;
	siteNodeId?: string | null;
	length: number;
}

export interface DataInput {
	model: Pick<ProjectModel, 'nodes' | 'cropAreas'>;
	/** null while loading. */
	settings: Pick<ProjectSettings, 'apanMm' | 'pe' | 'wr2012' | 'unitRain' | 'rainStations' | 'ewrPragmaticM3PerDay' | 'ewrDailySource' | 'fitRecord'> | null;
	/** null while loading (or unreadable: the items reading it stay unknown). */
	feeds: readonly DataFeed[] | null;
	series: readonly DataSeries[] | null;
	features: readonly Pick<MapFeature, 'kind' | 'nodeId'>[];
	hasBoundary: boolean;
	/** MapRainLink's read of the feed list for the boundary. */
	rain: RainReads;
	runs: readonly { createdAt: string }[] | null;
	/** Feeds are set up by owners (data_feed's RLS): an editor's lines say so. */
	owner: boolean;
	/** The boundary's area, m² (null without one): past BOUNDARY_RAIN_MAX_KM2 the rain item says it is too large for one feed. */
	boundaryAreaM2?: number | null;
	/** Values read over an outline redrawn since (stale.ts staleValues, issue #646 F7/F8): their items read Started until proposed again. */
	stale?: readonly StaleValue[];
	/**
	 * Whether an A-pan grid is loaded on this server (GET …/evaporation-proposals' datasets, kind `apan`): without one nothing
	 * on the map proposes the A-pan (Evaporation from the map's reference ET grid proposes GR4J's monthly PE), so the
	 * Evaporation item says it has to be typed. null or absent: not read (the A-pan is set, or the read failed).
	 */
	apanGrid?: boolean | null;
}

const OBSERVED = ['flow_observed_m3s', 'flow_logger_m3s'];
/** The daily A-pan series (an A-pan record read instead of the monthly row). */
const DAILY_APAN = 'evap_apan_mm';
/** The daily reference ET series (an `agera5_et0` feed's, or a station's own): GR4J reads it under a monthly PE row only. */
const DAILY_ET0 = 'evap_et0_mm';
const plural = (n: number, one: string, many = `${one}s`) => `${fmtNum(n)} ${n === 1 ? one : many}`;
/** "2 of 3 units": done for some. */
const someOf = (k: number, m: number) => `${fmtNum(k)} of ${plural(m, 'unit')}`;

/** Every land unit's share of a per-unit value: done for all, partial for some, to do for none (done with no land unit). */
function perUnit(k: number, m: number): DataStatus {
	if (!m || k === m) return 'done';
	return k ? 'partial' : 'todo';
}

/**
 * The to-do list, in the order a run reads it: the units' areas, how natural
 * flow is made, the catchment's rain and MAP, each unit's rain and MAP,
 * evaporation (and the daily ET₀ under a monthly PE row), the WR2012 check, observed flow, the composite dams, the
 * cultivated area, the EWR, then Run the model, and after it the fit to the
 * observed flow and a run that uses it (WP-4.10's "first calibrated run").
 */
export function startDataItems(s: DataInput): DataItem[] {
	const units = s.model.nodes.filter((n) => n.kind === 'farm');
	const land = units.filter((n) => n.areaKm2 > 0);
	// Feeds are an owner's to attach (issue #646 F14): an editor who started the model is told so up front.
	const ownerNote = s.owner ? '' : ' An owner of the project attaches it.';
	const stale = s.stale ?? [];
	const staleOf = (kind: StaleValue['kind']) => stale.filter((v) => v.kind === kind);
	const unitNames = (vs: readonly StaleValue[]) => [...new Set(vs.map((v) => s.model.nodes.find((n) => n.id === v.nodeId)?.name ?? 'a unit'))].join(', ');
	const items: DataItem[] = [];

	// The units' areas: anything Apply left unticked is 0 until typed on the Network.
	const noArea = units.filter((n) => !(n.areaKm2 > 0));
	items.push({
		id: 'network',
		title: 'The units’ areas and order',
		status: noArea.length ? 'partial' : 'done',
		detail: noArea.length
			? `${plural(noArea.length, 'unit')} ${noArea.length === 1 ? 'has' : 'have'} no area yet (${noArea.map((n) => n.name).join(', ')}): type it on the Network, or remove the unit.`
			: `${plural(units.length, 'unit')}, each with an area. The Network holds the order and anything not ticked.`,
		href: '?tab=network',
		where: 'Network',
		optional: true
	});

	const set = s.settings;
	// Per unit is the only method (issue #658): nothing to choose, only said.
	items.push({
		id: 'method',
		title: 'How natural flow is made',
		status: set ? 'done' : 'unknown',
		detail: !set ? 'Reading the settings…' : 'Per unit: GR4J runs on each unit’s own rain.',
		href: '?tab=settings#set-share',
		where: 'Model settings → Flow generation'
	});

	const fed = s.feeds ? new Set(s.feeds.filter((f) => f.source === 'chirps' && f.config.unit).map((f) => f.config.unit!.nodeId)) : null;
	const withRain = fed ? land.filter((n) => fed.has(n.id)).length : 0;
	// Every land unit reads its own CHIRPS feed: GR4J runs on each unit's own rain (per unit, issue #658), so the boundary's
	// feed is not read by a run any more and never keeps the list open (round 4, lane P's end-to-end run).
	const unitsCovered = !!fed && land.length > 0 && withRain === land.length;
	const coveredNote = unitsCovered ? ' Every unit reads its own rain, so a run doesn’t need it.' : '';
	const rainStatus: DataStatus = !s.hasBoundary ? 'todo' : s.rain === 'current' ? 'done' : s.rain === 'changed' ? 'partial' : s.rain === 'none' ? 'todo' : 'unknown';
	// Past what one feed reads, say so before the editor goes to propose it (F14): Start takes catchments ~100 km across.
	const boundaryKm2 = (s.boundaryAreaM2 ?? 0) / 1e6;
	const tooLarge =
		s.hasBoundary && boundaryKm2 > BOUNDARY_RAIN_MAX_KM2 && s.rain !== 'current'
			? ` The boundary is ${fmtNum(boundaryKm2, 0)} km², more than the about ${fmtNum(BOUNDARY_RAIN_MAX_KM2, 0)} km² one rain feed reads (100 cells), so it will be refused: attach rain for each unit, or feeds for parts of the catchment.`
			: '';
	items.push({
		id: 'rain',
		title: 'Rain from the boundary',
		status: rainStatus,
		detail: !s.hasBoundary
			? 'No catchment boundary on the map, so no feed can read the cells inside it: each unit’s own rain stands in.'
			: s.rain === 'current'
				? 'A CHIRPS feed reads the cells inside the boundary.'
				: s.rain === 'changed'
					? unitsCovered
						? `The boundary changed since the rain feed took its cells.${coveredNote}`
						: `The boundary changed since the rain feed took its cells: propose them again.${tooLarge}${ownerNote}`
					: s.rain === 'none'
						? unitsCovered
							? `No rain feed reads the boundary.${coveredNote}`
							: `No rain feed reads the boundary yet: the CHIRPS feed over its cells is proposed.${tooLarge}${ownerNote}`
						: 'Reading the feeds…',
		href: '?tab=series&rain=boundary#data-feeds',
		where: 'Data → Data feeds',
		optional: !s.hasBoundary || unitsCovered
	});

	const withMap = land.filter((n) => n.mapMm != null);
	const catchmentMap = set?.rainStations?.catchmentMapMm ?? null;
	items.push({
		id: 'catchment-map',
		title: 'The catchment’s MAP',
		status: !set ? 'unknown' : catchmentMap !== null ? 'done' : land.length && withMap.length === land.length ? 'partial' : 'todo',
		detail: !set
			? 'Reading the settings…'
			: catchmentMap !== null
				? `${fmtNum(catchmentMap, 0)} mm a year${set.rainStations?.catchmentMapSource ? ` (${set.rainStations.catchmentMapSource})` : ''}.`
				: land.length && withMap.length === land.length
					? 'Not set: the units’ area-weighted mean MAP stands in. Needed only when a rainfall station forces the catchment.'
					: 'Not set, and not every unit has a MAP to stand in. Needed only when a rainfall station forces the catchment.',
		href: '?tab=settings#set-share',
		where: 'Model settings → Flow generation → The catchment’s rainfall station',
		optional: true
	});

	const staleRain = staleOf('unit-rain');
	items.push({
		id: 'unit-rain',
		title: 'Rain for each unit',
		status: !fed ? 'unknown' : staleRain.length && perUnit(withRain, land.length) === 'done' ? 'partial' : perUnit(withRain, land.length),
		detail: !fed
			? 'Reading the feeds…'
			: !land.length
				? 'No unit has an area yet, so none has rain of its own to read.'
				: staleRain.length
					? `Changed since: ${unitNames(staleRain)} ${staleRain.length === 1 ? 'reads' : 'read'} the cells of an earlier outline of its boundary. Propose the cells again.${ownerNote}`
					: withRain === land.length
					? 'Every unit has its own CHIRPS feed, over its boundary’s cells.'
					: withRain
						? `${someOf(withRain, land.length)} have their own CHIRPS feed.${ownerNote}`
						: `No unit has its own rain yet: a CHIRPS feed per unit, over its boundary’s cells, is proposed.${ownerNote}`,
		href: '?tab=series&rain=units#data-feeds',
		where: 'Data → Data feeds'
	});

	const staleMap = staleOf('unit-map');
	items.push({
		id: 'unit-map',
		title: 'MAP for each unit',
		status: staleMap.length && perUnit(withMap.length, land.length) === 'done' ? 'partial' : perUnit(withMap.length, land.length),
		detail: !land.length
			? 'No unit has an area yet.'
			: staleMap.length
				? `Changed since: the MAP of ${unitNames(staleMap)} is from an earlier outline of ${staleMap.length === 1 ? 'its' : 'their'} boundary. Propose it again.`
				: withMap.length === land.length
				? 'Every unit has its MAP, which sets its rain level and its share of the EWR.'
				: withMap.length
					? `${someOf(withMap.length, land.length)} have a MAP. The MAP grid proposes each unit’s over its boundary.`
					: 'No unit has a MAP yet: the MAP grid proposes each unit’s over its boundary.',
		href: '?tab=settings#set-unit-map',
		where: 'Model settings → Flow generation → MAP from the grid'
	});

	// The A-pan (issue #646 item 5): the monthly row, or a daily A-pan series read instead. Without either, crop demand and
	// dam evaporation are zero, and the run says nothing more about it.
	const monthlyApan = !!set && set.apanMm.some((v) => v > 0);
	const dailyApan = s.series ? s.series.some((x) => x.kind === DAILY_APAN && x.length > 0) : null;
	const apan = monthlyApan || dailyApan === true;
	const staleEvap = staleOf('evaporation');
	const evapNote = staleEvap.length ? ` Changed since: the evaporation from the map (${staleEvap.map((v) => v.what).join(', ')}) was summarised over an earlier boundary. Propose it again.` : '';
	items.push({
		id: 'evaporation',
		title: 'Evaporation',
		status: !set || (!monthlyApan && dailyApan === null) ? 'unknown' : apan ? (staleEvap.length ? 'partial' : 'done') : 'todo',
		detail: !set || (!monthlyApan && dailyApan === null)
			? 'Reading the settings…'
			: apan
				? `${monthlyApan ? 'The monthly A-pan is set' : 'A daily A-pan series is read'}${set.pe.kind === 'monthly' ? ', and an ET₀ row feeds the runoff model' : ''}.${evapNote}`
				: s.apanGrid === false
					? `A-pan not set, and it has to be typed: no A-pan grid is loaded on this server, and Evaporation from the map proposes GR4J’s monthly PE (reference ET), not the A-pan. Until it is, crop demand and dam evaporation are zero. Type the monthly A-pan on Demand, or load a daily A-pan series.${evapNote}`
					: `A-pan not set: crop demand and dam evaporation are zero. Type the monthly A-pan on Demand, or load a daily A-pan series; an ET₀ row from the map feeds the runoff model only.${evapNote}`,
		href: '?tab=settings#set-demand',
		where: 'Model settings → Demand',
		more: { href: '?tab=calibration#set-evaporation', text: 'Evaporation from the map' }
	});

	// The daily ET₀ (issue #604 R5-E): only GR4J reads it, and only under a monthly PE row, where it replaces the row's
	// share on the days it has a value. So the item is there only then, optional (the row stands in), and its link opens
	// the reference ET feed's proposal from the boundary (`?feed=agera5_et0`, DataFeedsPanel).
	if (set?.pe.kind === 'monthly') {
		const et0Series = s.series ? s.series.some((x) => x.kind === DAILY_ET0 && x.length > 0) : null;
		const et0Feed = s.feeds ? s.feeds.some((f) => f.source === 'agera5_et0') : null;
		const known = et0Series !== null && et0Feed !== null;
		items.push({
			id: 'et0',
			title: 'Daily ET₀ from the boundary',
			status: !known ? 'unknown' : et0Series ? 'done' : et0Feed ? 'partial' : 'todo',
			detail: !known
				? 'Reading the feeds…'
				: et0Series
					? 'A daily reference ET record is read: GR4J takes it over the monthly PE row on the days it has a value.'
					: et0Feed
						? 'A reference ET feed is attached: its record arrives with its first fetch.'
						: `GR4J reads the monthly PE row; a daily reference ET feed (AgERA5) over the boundary’s cells would replace its share day by day.${s.hasBoundary ? '' : ' Draw the catchment boundary first, or attach it over grid cells.'}${ownerNote}`,
			href: '?tab=series&feed=agera5_et0#data-feeds',
			where: 'Data → Data feeds',
			optional: true
		});
	}

	const wr = set?.wr2012.reference ?? null;
	items.push({
		id: 'wr2012',
		title: 'WR2012 check',
		status: !set ? 'unknown' : wr ? 'done' : 'todo',
		detail: !set ? 'Reading the settings…' : wr ? `Against quaternary ${wr.quaternary}.` : 'No WR2012 check yet: Propose from the map looks the quaternary up.',
		href: '?tab=calibration#set-wr2012',
		where: 'Calibration → WR2012 check',
		optional: true
	});

	const observed = s.series ? s.series.some((x) => OBSERVED.includes(x.kind) && !x.siteNodeId && x.length > 0) : null;
	const dws = s.feeds ? s.feeds.some((f) => f.source === 'dws') : null;
	items.push({
		id: 'flow',
		title: 'Observed flow',
		status: observed === null || dws === null ? 'unknown' : observed ? 'done' : dws ? 'partial' : 'todo',
		detail:
			observed === null || dws === null
				? 'Reading the series…'
				: observed
					? 'An observed flow record at the outlet, to calibrate against.'
					: dws
						? 'A DWS feed is attached: its record arrives with its first fetch.'
						: `No observed flow yet: the nearest gauging stations to the outlet are proposed.${ownerNote}`,
		href: '?tab=series&feed=dws#data-feeds',
		where: 'Data → Data feeds'
	});

	const damUnits = new Set(s.features.filter((f) => f.kind === 'dam' && f.nodeId).map((f) => f.nodeId!));
	const withDams = units.filter((n) => damUnits.has(n.id));
	const sized = withDams.filter((n) => n.damCapacityM3 > 0).length;
	items.push({
		id: 'dams',
		title: 'Each unit’s composite dam',
		status: perUnit(sized, withDams.length),
		detail: !withDams.length
			? 'No dam on the map is part of a unit.'
			: sized === withDams.length
				? 'Every unit with dams has its composite dam’s volume.'
				: `${someOf(sized, withDams.length)} with dams have a volume. The volume and the area draining to it are yours to enter; the register of dams is a reference only.`,
		href: '?tab=dams',
		where: 'Dams'
	});

	const planted = new Set(s.model.cropAreas.filter((c) => c.areaM2 > 0).map((c) => c.nodeId));
	const withCrops = land.filter((n) => planted.has(n.id)).length;
	const firstUnplanted = land.find((n) => !planted.has(n.id)) ?? null;
	const staleCrops = staleOf('land-cover');
	items.push({
		id: 'crops',
		title: 'Cultivated area',
		status: staleCrops.length && perUnit(withCrops, land.length) === 'done' ? 'partial' : perUnit(withCrops, land.length),
		detail: !land.length
			? 'No unit has an area yet.'
			: staleCrops.length
				? `Changed since: the planted area from land cover of ${unitNames(staleCrops)} was summed over an earlier outline. Propose it again in the unit’s drawer.`
				: withCrops === land.length
				? 'Every unit has a planted area.'
				: `${withCrops ? `${someOf(withCrops, land.length)} have a planted area` : 'No unit has a planted area yet'}: land cover proposes each unit’s, in its drawer on Crops. Skip it if nothing is irrigated.`,
		// The first unit still to plant opens in its drawer, where land cover proposes its cultivated area (maps.md § Cultivated area from land cover).
		href: firstUnplanted ? `?tab=crops&farm=${encodeURIComponent(firstUnplanted.id)}` : '?tab=crops',
		where: firstUnplanted ? `Crops → ${firstUnplanted.name || 'the unit'}’s planted areas` : 'Crops',
		optional: true
	});

	// The pragmatic monthly EWR, or a daily EWR from the DRM tables (engine ≥ 1.77.0), as the Summary's checklist reads it.
	const ewr = !!set && (set.ewrPragmaticM3PerDay.some((v) => v > 0) || (!!set.ewrDailySource && set.ewrDailySource.method !== 'pragmatic'));
	items.push({
		id: 'ewr',
		title: 'The EWR',
		status: !set ? 'unknown' : ewr ? 'done' : 'todo',
		detail: !set
			? 'Reading the settings…'
			: ewr
				? 'An EWR is set: the run reports the shortfalls at the outlet and charges them to the units upstream.'
				: 'No EWR yet, so the run reports no environmental shortfalls: type the pragmatic monthly EWR, or take a daily one from the DRM tables. Determining the Reserve stays the hydrologist’s.',
		href: '?tab=settings#set-ewr',
		where: 'Model settings → EWR',
		optional: true
	});

	items.push({
		id: 'run',
		title: 'Run the model',
		status: s.runs === null ? 'unknown' : s.runs.length ? 'done' : 'todo',
		detail: s.runs === null ? 'Reading the runs…' : s.runs.length ? `${plural(s.runs.length, 'run')} so far.` : 'Run it once rainfall is in (Runs & results).',
		href: '?tab=runs',
		where: 'Runs & results'
	});

	// A first calibrated run (WP-4.10): GR4J fitted to the outlet's observed flow, and a run since the fit. Without an
	// observed record there is nothing to fit to, so the item is optional (the defaults, or the regional prior, stand in).
	const fit = set?.fitRecord ?? null;
	const lastRun = s.runs?.length ? Math.max(...s.runs.map((r) => Date.parse(r.createdAt))) : null;
	const fittedAt = fit ? Date.parse(fit.fittedAt) : null;
	const fitDay = fit ? fmtDay(localIsoDate(new Date(fit.fittedAt))) : '';
	const calibrateKnown = !!set && s.runs !== null && (fit !== null || observed !== null);
	items.push({
		id: 'calibrate',
		title: 'Calibrate, and run with the fit',
		status: !calibrateKnown ? 'unknown' : fit ? (lastRun !== null && fittedAt !== null && lastRun > fittedAt ? 'done' : 'partial') : 'todo',
		detail: !calibrateKnown
			? 'Reading the settings…'
			: fit
				? lastRun !== null && fittedAt !== null && lastRun > fittedAt
					? `GR4J fitted on ${fitDay}, and the latest run uses the fit. The calibration’s sign-off stays the hydrologist’s.`
					: `GR4J fitted on ${fitDay}: run the model again so the results use the fit.`
				: observed
					? 'GR4J still has the parameters it started with: Fit the parameters fits them to the outlet’s observed flow, and Apply to form keeps the fit with its validation. Then run again.'
					: 'Needs an observed flow record at the outlet first (Observed flow, above). Until then GR4J runs on the parameters it has; the regional prior can start them.',
		href: '?tab=calibration#set-fit',
		where: 'Calibration → Fit the parameters',
		optional: !fit && observed === false
	});
	return items;
}

/** The item to do next: the first a run needs that isn't done (null when none is left). */
export const nextItem = (items: readonly DataItem[]): DataItem | null => items.find((i) => !i.optional && i.status !== 'done' && i.status !== 'unknown') ?? null;

/** Whether the list is finished: every item a run needs is done (an unknown one isn't). */
export const dataDone = (items: readonly DataItem[]): boolean => items.every((i) => i.optional || i.status === 'done');

/** "4 of 12": the items done, of all. */
export const dataCount = (items: readonly DataItem[]) => `${items.filter((i) => i.status === 'done').length} of ${items.length}`;

export const STATUS_WORD: Record<DataStatus, string> = { done: 'Done', partial: 'Started', todo: 'To do', unknown: 'Checking' };
