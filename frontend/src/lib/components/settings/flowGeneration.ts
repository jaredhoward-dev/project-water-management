// Settings → Flow generation (issue #553 round 3, docs/ui.md § Settings &
// calibration, docs/model.md §2.4h, §2.4i, §2.5): how natural flow is made. Per unit is the only
// method since issue #658 (engine 1.109.0; Fragmentation, GR4J once on the catchment rain split to
// the units, is retired, and migration 286 moved every project to Per unit): GR4J on each land
// unit's own rain, from the rainfall station settings.rainStations.units assigns it (§2.4i), or,
// for a unit without one, the §2.4h chain. Pure: the components call these.
import {
	AREAL_RAIN_FACTOR_MAX,
	AREAL_RAIN_FACTOR_MIN,
	AREAL_RAIN_FACTOR_WARN_MAX,
	AREAL_RAIN_FACTOR_WARN_MIN,
	catchmentMapOf,
	landUnits,
	unitChirpsChoiceNotes,
	unitsOnCatchmentRain,
	type LandUnitNode,
	MAP_MM_MAX,
	MAP_MM_MIN,
	mapMmError,
	PE_SOURCE_MAX,
	RAIN_PATCH_MAX,
	type NetworkNode,
	type RainPatchSource,
	type RainStationAssignment,
	type RainStationSettings,
	type SeriesMeta,
	type UnitChirpsCorrection,
	type UnitChirpsLevel,
	type UnitRainSettings,
	type UnitSatelliteRain,
	UNIT_SATELLITE_LABEL,
	UNIT_SATELLITE_RAINS
} from '@water-management/engine';
import { fmtNum } from '#lib/format/number.js';

/**
 * The one method, Per unit: `short` the plain words shown beside its name, always (issue #586 E14), `help` the
 * longer explanation.
 */
export const FLOW_METHOD = {
	label: 'Per unit',
	short: 'a runoff run for each unit with land, on its own rain',
	help: 'GR4J runs on each unit with land, on its driver rainfall: the rainfall station it is assigned, or its own CHIRPS, bias-corrected or raw; else on its own gauge, the catchment gauge scaled to its MAP, or its own CHIRPS (below). A unit with none of these runs on the catchment rain, and Run readiness lists it. Demand and the dams keep the catchment rain.'
} as const;

/** A rainfall station as the form lists it: a catchment rain series with no site (SeriesMeta with its station details). */
export type StationOption = Pick<SeriesMeta, 'id' | 'name' | 'station'>;
/** A land unit as the table needs it (the engine's, shared with run readiness). */
export type UnitNode = LandUnitNode;

/**
 * The land units that run on the catchment rain, and the land units the table lists: the engine's
 * (packages/engine/src/runReady.ts), shared with Run readiness and the assistant's get_run_readiness.
 */
export { landUnits, unitChirpsChoiceNotes, unitsOnCatchmentRain };

/** The project's rainfall stations from its series list: every catchment rain series without a site, by name. */
export function stationOptions<S extends StationOption & Pick<SeriesMeta, 'kind'> & { siteNodeId?: string | null }>(series: readonly S[]): StationOption[] {
	return series
		.filter((s) => s.kind === 'rain_catchment_mm' && !s.siteNodeId)
		.map((s) => ({ id: s.id, name: s.name, station: s.station ?? null }))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const isEmpty = (o: object | null | undefined) => !o || Object.keys(o).length === 0;

/**
 * The setting with nothing left in it as null, so a project that assigns a
 * station and takes it away again stores what it had (none). A part still
 * set (the catchment's, a site, an unreliable period, the catchment MAP) keeps it.
 */
export function tidyStations(rs: RainStationSettings): RainStationSettings | null {
	const out: RainStationSettings = { ...rs };
	if (isEmpty(out.units)) delete out.units;
	if (isEmpty(out.sites)) delete out.sites;
	if (isEmpty(out.unreliable)) delete out.unreliable;
	for (const k of ['catchment', 'catchmentMapMm', 'catchmentMapSource'] as const) if (out[k] === null || out[k] === undefined) delete out[k];
	return Object.keys(out).length ? out : null;
}

/** The units' assignments, copied. */
const unitsOf = (rs: RainStationSettings | null | undefined): Record<string, RainStationAssignment> => ({ ...(rs?.units ?? {}) });

/**
 * The setting with a land unit's station set ('' / null: none, so the unit
 * keeps the §2.4h rule). Another station keeps the unit's scaling and its
 * correcting station.
 */
export function withUnitStation(rs: RainStationSettings | null | undefined, unitId: string, stationId: string | null): RainStationSettings | null {
	const units = unitsOf(rs);
	if (!stationId) delete units[unitId];
	else {
		const a: RainStationAssignment = { ...(units[unitId] ?? {}), stationId };
		// The new main station can't also patch its own gaps (issue #612): it leaves the patching priority.
		if (Array.isArray(a.patch)) {
			const patch = a.patch.filter((p) => !(p.source === 'station' && p.stationId === stationId));
			units[unitId] = storedPatch(a, patch);
		} else units[unitId] = a;
	}
	return tidyStations({ ...(rs ?? {}), units });
}

/**
 * The setting with each of `unitIds` on `stationId` (or none): the select-several action. With `patch`, each also
 * takes that patching priority (issue #612; its own main station left out of it).
 */
export function withUnitsStation(rs: RainStationSettings | null | undefined, unitIds: readonly string[], stationId: string | null, patch?: readonly RainPatchSource[]): RainStationSettings | null {
	let next = rs ?? null;
	for (const id of unitIds) {
		next = withUnitStation(next, id, stationId);
		if (stationId && patch) next = withUnitPatch(next, id, patch);
	}
	return next;
}

// ---------------------------------------------------------------------------
// The patching priority (issue #612, docs/model.md §2.4i)
// ---------------------------------------------------------------------------

/** One entry of a patching priority as the form's pull-down holds it: a station's id, or `chirps`. */
export type PatchValue = string;
export const CHIRPS_PATCH: PatchValue = 'chirps';

const isDefaultPatch = (p: readonly RainPatchSource[]) => p.length === 1 && p[0]!.source === 'chirps';

/** An assignment with `patch` stored: the default ([CHIRPS]) stored as none, so a unit left at it stores what it had. */
export function storedPatch(a: RainStationAssignment, patch: readonly RainPatchSource[]): RainStationAssignment {
	const { patch: _p, ...rest } = a;
	return isDefaultPatch(patch) ? rest : { ...rest, patch: patch.map((p) => ({ ...p })) };
}

/** An assignment's patching priority as the engine runs it: its own, or [CHIRPS] when it has none (the rule before). */
export const patchOf = (a: Pick<RainStationAssignment, 'patch'> | null | undefined): RainPatchSource[] => (Array.isArray(a?.patch) ? a.patch.map((p) => ({ ...p })) : [{ source: 'chirps' }]);

/** A patching priority's entries as the pull-downs hold them. */
export const patchValues = (patch: readonly RainPatchSource[]): PatchValue[] => patch.map((p) => (p.source === 'chirps' ? CHIRPS_PATCH : p.stationId));
/** And back. */
export const patchFromValues = (values: readonly PatchValue[]): RainPatchSource[] => values.map((v) => (v === CHIRPS_PATCH ? { source: 'chirps' } : { source: 'station', stationId: v }));

/** The setting with a unit's patching priority set (a unit without a station keeps none: it has no gaps to patch). */
export function withUnitPatch(rs: RainStationSettings | null | undefined, unitId: string, patch: readonly RainPatchSource[]): RainStationSettings | null {
	const units = unitsOf(rs);
	const a = units[unitId];
	if (!a) return rs ?? null;
	units[unitId] = storedPatch(a, patch.filter((p) => !(p.source === 'station' && p.stationId === a.stationId)));
	return tidyStations({ ...(rs ?? {}), units });
}

/** `values` with entry `i` set to `v`; `v` taken out of any other place it held, so no source is listed twice. */
export function patchSet(values: readonly PatchValue[], i: number, v: PatchValue): PatchValue[] {
	return values.map((x, j) => (j === i ? v : x)).filter((x, j) => j === i || x !== v);
}

/** `values` with entry `i` moved one place up (−1) or down (+1); unchanged at an end. */
export function patchMove(values: readonly PatchValue[], i: number, by: -1 | 1): PatchValue[] {
	const j = i + by;
	if (i < 0 || i >= values.length || j < 0 || j >= values.length) return [...values];
	const out = [...values];
	[out[i], out[j]] = [out[j]!, out[i]!];
	return out;
}

/** `values` without entry `i`. */
export const patchRemove = (values: readonly PatchValue[], i: number): PatchValue[] => values.filter((_, j) => j !== i);

/**
 * `values` with one more source: the first station in the list's order not yet listed and not the main station
 * (`usable` first, when given), else CHIRPS if it isn't listed; null when there is none left or the list is full.
 */
export function patchAdd(values: readonly PatchValue[], stations: readonly StationOption[], mainId: string | null, usable?: (id: string) => boolean): PatchValue[] | null {
	if (values.length >= RAIN_PATCH_MAX) return null;
	const free = stations.filter((s) => s.id !== mainId && !values.includes(s.id));
	const next = (usable && free.find((s) => usable(s.id))) ?? free[0];
	if (next) return [...values, next.id];
	return values.includes(CHIRPS_PATCH) ? null : [...values, CHIRPS_PATCH];
}

/** The usability of one station as a patch station of a unit's or the catchment's main station (the engine's stationPatchUsability, read for the form). */
export interface PatchUsability {
	usable: boolean;
	reason: string | null;
	gapDays: number;
	fills: number;
	from: string | null;
	to: string | null;
	/** The run days the gaps are counted over: the run's history, its forecast tail left out (never patched). */
	windowFrom?: string | null;
	windowTo?: string | null;
	/** The forecast tail days left out of the count. */
	forecastDays?: number;
}

/** "; gaps counted 2015-01-01 to 2020-12-31, the run’s 30 forecast days left out": which days the count covers. */
function patchWindowText(u: PatchUsability): string {
	const n = u.forecastDays ?? 0;
	const tail = n > 0 ? `the run’s ${n} forecast ${n === 1 ? 'day' : 'days'} left out` : '';
	if (u.windowFrom && u.windowTo) return `; gaps counted ${u.windowFrom} to ${u.windowTo}${tail ? `, ${tail}` : ''}`;
	return tail ? `; ${tail}` : '';
}

/**
 * "fills 40 of the main station’s 52 gap days (77 %); gaps counted 2015-01-01 to 2020-12-31; record 1990-01-01 to
 * 2004-12-31", or the reason it can't help with the same counts.
 */
export function patchUsabilityText(u: PatchUsability): string {
	const pct = u.gapDays ? Math.round((100 * u.fills) / u.gapDays) : 0;
	const span = u.from && u.to ? `; record ${u.from} to ${u.to}` : '';
	const win = patchWindowText(u);
	const fills = u.gapDays
		? `fills ${u.fills} of the main station’s ${u.gapDays} gap ${u.gapDays === 1 ? 'day' : 'days'} (${pct} %)`
		: `the main station has no gaps ${(u.forecastDays ?? 0) > 0 ? 'before the forecast' : 'in the run window'}`;
	return u.usable ? `${fills}${win}${span}` : `can’t help: ${u.reason}${u.reason?.startsWith('it has no reading') || !u.gapDays ? '' : `; ${fills}`}${win}${span}`;
}

/** The setting with a unit's "Scale to unit MAP" set. Scaling is the default, so on stores none. */
export function withUnitScale(rs: RainStationSettings | null | undefined, unitId: string, scale: boolean): RainStationSettings | null {
	const units = unitsOf(rs);
	const a = units[unitId];
	if (!a) return rs ?? null;
	const { scaleToMap: _s, ...rest } = a;
	units[unitId] = scale ? rest : { ...rest, scaleToMap: false };
	return tidyStations({ ...(rs ?? {}), units });
}

/**
 * How a station's gaps take the satellite rain (issue #1006, model.md §2.4i): bias-corrected month by month (the default,
 * stored as none) or levelled to the MAP only (levelOnly). A select, so both ways are named; `product` is what fills
 * the gaps ("CHIRPS", or the unit's satellite rain, issue #1007).
 */
export const GAP_METHOD_OPTIONS = [
	{ value: 'bias', label: 'Bias-corrected month by month' },
	{ value: 'level', label: 'Levelled to the MAP only' }
] as const;
export const gapMethodValue = (levelOnly: boolean): 'bias' | 'level' => (levelOnly ? 'level' : 'bias');
/** What each way does, for `product`. */
export const gapMethodText = (levelOnly: boolean, product = 'CHIRPS'): string =>
	levelOnly
		? `One factor every month: the station’s level ÷ the ${product} mean annual rain, so the gaps keep ${product}’s own season.`
		: `Monthly bias factors when the station and the ${product} share 5 complete years; levelled to the MAP when they share fewer.`;
export const LEVEL_ONLY_ON = gapMethodText(true);
export const LEVEL_ONLY_OFF = gapMethodText(false);

/** The setting with a unit's "Level CHIRPS to the MAP only" set (issue #1006). Unticked is the default, so it stores none. */
export function withUnitLevelOnly(rs: RainStationSettings | null | undefined, unitId: string, on: boolean): RainStationSettings | null {
	const units = unitsOf(rs);
	const a = units[unitId];
	if (!a) return rs ?? null;
	const { levelOnly: _l, ...rest } = a;
	units[unitId] = on ? { ...rest, levelOnly: true } : rest;
	return tidyStations({ ...(rs ?? {}), units });
}

/** The setting with the station that corrects a unit's CHIRPS on its station's gaps ('' / null / its own station: the default, stored as none). */
export function withUnitCorrectAgainst(rs: RainStationSettings | null | undefined, unitId: string, stationId: string | null): RainStationSettings | null {
	const units = unitsOf(rs);
	const a = units[unitId];
	if (!a) return rs ?? null;
	const { correctAgainst: _c, ...rest } = a;
	units[unitId] = stationId && stationId !== a.stationId ? { ...rest, correctAgainst: stationId } : rest;
	return tidyStations({ ...(rs ?? {}), units });
}

/** The setting with the land unit a station without coordinates stands in, whose CHIRPS its pairing reads ('' / null: none). */
export function withStationSite(rs: RainStationSettings | null | undefined, stationId: string, unitId: string | null): RainStationSettings | null {
	const sites = { ...(rs?.sites ?? {}) };
	if (unitId) sites[stationId] = { unitId };
	else delete sites[stationId];
	return tidyStations({ ...(rs ?? {}), sites });
}

/** A station's MAP, or null. */
const stationMap = (s: StationOption | undefined): number | null => s?.station?.mapMm ?? null;

/** The ratio a station unit's rain is scaled by, as the engine takes it (stationForcing.ts stationRatio): area MAP ÷ station MAP, clamped 0.25–4; × 1 without scaling or a MAP. */
export function unitRatio(unitMapMm: number | null | undefined, stationMapMm: number | null | undefined, scale: boolean): { ratio: number; own: number | null; clamped: boolean; outsideBand: boolean } {
	if (!scale || unitMapMm == null || stationMapMm == null || !(stationMapMm > 0)) return { ratio: 1, own: null, clamped: false, outsideBand: false };
	const own = unitMapMm / stationMapMm;
	const ratio = Math.min(AREAL_RAIN_FACTOR_MAX, Math.max(AREAL_RAIN_FACTOR_MIN, own));
	return { ratio, own, clamped: ratio !== own, outsideBand: own < AREAL_RAIN_FACTOR_WARN_MIN || own > AREAL_RAIN_FACTOR_WARN_MAX };
}

// ---------------------------------------------------------------------------
// A unit's driver rainfall (engine ≥ 1.114.0, docs/model.md §2.4h *CHIRPS as a unit's driver*): one select per unit
// for a station (settings.rainStations.units) or its own CHIRPS (settings.unitRain.chirpsUnits), never both.
// ---------------------------------------------------------------------------

/** The driver select's value: a station's id, `chirps:bias`, `chirps:raw`, or '' (not set: the §2.4h rule). */
export type DriverValue = string;
export const CHIRPS_DRIVER: Readonly<Record<UnitChirpsCorrection, DriverValue>> = { bias: 'chirps:bias', raw: 'chirps:raw' };
/** The CHIRPS choice a driver value names, or null (a station, or not set). */
export const chirpsOfDriver = (v: DriverValue): UnitChirpsCorrection | null => (v === CHIRPS_DRIVER.bias ? 'bias' : v === CHIRPS_DRIVER.raw ? 'raw' : null);
/** The option words, shared by the row and the select-several action. */
export const DRIVER_LABEL = {
	none: 'Not set: as before',
	bias: 'CHIRPS, bias-corrected',
	raw: 'CHIRPS, raw (levelled to the unit’s MAP)'
} as const;

/** The unit-rain setting with a unit's CHIRPS driver set, or taken away (null); an emptied map stored as none. */
export function withUnitChirps(ur: UnitRainSettings | null | undefined, unitId: string, correction: UnitChirpsCorrection | null): UnitRainSettings {
	const chirpsUnits = { ...(ur?.chirpsUnits ?? {}) };
	if (correction) chirpsUnits[unitId] = { correction };
	else delete chirpsUnits[unitId];
	const { chirpsUnits: _c, ...rest } = ur ?? { mode: 'perUnit' as const };
	return { ...rest, mode: 'perUnit', ...(Object.keys(chirpsUnits).length ? { chirpsUnits } : {}) };
}

/**
 * Both settings with each of `unitIds` given `driver`: a station (its CHIRPS choice taken away), CHIRPS (its station
 * taken away), or not set (both). With `patch` a station also takes that patching priority (the select-several action).
 * The unit-rain setting is only rewritten when a unit's choice changes, so a form that never touches CHIRPS leaves it.
 */
export function withUnitsDriver(
	rs: RainStationSettings | null | undefined,
	ur: UnitRainSettings | null | undefined,
	unitIds: readonly string[],
	driver: DriverValue,
	patch?: readonly RainPatchSource[]
): { rainStations: RainStationSettings | null | undefined; unitRain: UnitRainSettings | null | undefined } {
	const chirps = chirpsOfDriver(driver);
	const station = chirps || !driver ? null : driver;
	let rainStations = rs;
	let unitRain = ur;
	for (const id of unitIds) {
		if (station || rainStations?.units?.[id]) rainStations = withUnitsStation(rainStations, [id], station, patch);
		if ((unitRain?.chirpsUnits?.[id]?.correction ?? null) !== chirps) unitRain = withUnitChirps(unitRain, id, chirps);
	}
	return { rainStations, unitRain };
}

// ---------------------------------------------------------------------------
// A unit's satellite rain (engine ≥ 1.126.0, issue #1007, docs/model.md §2.4h *A unit's satellite rain*): CHIRPS (the
// default, stored as none), IMERG, or a gap combination (settings.unitRain.satelliteUnits). It stands where the unit's
// CHIRPS is read, so it sits beside the driver: a unit may have a station and a satellite rain both.
// ---------------------------------------------------------------------------

/**
 * The Satellite rain select's three choices: CHIRPS ('', stored as none), IMERG, and IMERG extended back with CHIRPS
 * (imergThenChirps: CHIRPS before IMERG's 1998 start and on any day IMERG lacks). The engine's chirpsThenImerg is no
 * longer offered; a unit that has it stored still shows it (satelliteOptionsFor), so the form never changes it unasked.
 */
export const SATELLITE_OPTIONS: readonly { value: '' | UnitSatelliteRain; label: string }[] = [
	{ value: '', label: UNIT_SATELLITE_LABEL.chirps },
	{ value: 'imerg', label: UNIT_SATELLITE_LABEL.imerg },
	{ value: 'imergThenChirps', label: 'IMERG, extended back with CHIRPS' }
];

/** The options for a unit whose stored choice is `current`: the three, plus a stored choice no longer offered. */
export function satelliteOptionsFor(current: UnitSatelliteRain | null | undefined): readonly { value: '' | UnitSatelliteRain; label: string }[] {
	if (!current || SATELLITE_OPTIONS.some((o) => o.value === current)) return SATELLITE_OPTIONS;
	return [...SATELLITE_OPTIONS, { value: current, label: `${UNIT_SATELLITE_LABEL[current]} (no longer offered)` }];
}

/** A unit's satellite rain by the select's name ("IMERG, extended back with CHIRPS"), CHIRPS for none. */
export const satelliteName = (choice: UnitSatelliteRain | null | undefined): string =>
	satelliteOptionsFor(choice).find((o) => o.value === (choice ?? ''))?.label.replace(/ \(no longer offered\)$/, '') ?? UNIT_SATELLITE_LABEL.chirps;

/** What the patch list's satellite entry is for a unit: its satellite rain, corrected or levelled against the station. */
export function patchSatelliteText(choice: UnitSatelliteRain | null | undefined, levelOnly: boolean): string {
	const name = satelliteName(choice);
	return levelOnly
		? `the unit’s own ${name}, levelled to the station’s rain at the unit’s MAP (one factor every month)`
		: `the unit’s own ${name}, corrected month by month against the station’s rain at the unit’s MAP`;
}

/** The select's value as a stored choice: one the engine knows, else null (CHIRPS). */
export const satelliteOfValue = (v: string): UnitSatelliteRain | null => ((UNIT_SATELLITE_RAINS as readonly string[]).includes(v) ? (v as UnitSatelliteRain) : null);

/** What the Satellite rain column means, under the table. */
export const SATELLITE_HELP =
	'Satellite rain: the rain that stands where the unit’s CHIRPS is used: its level to its MAP, a CHIRPS driver, and a station’s gaps (the patch list names it). IMERG is IMERG Final, else IMERG Late for the newest days. IMERG starts in 1998 and CHIRPS in 1981: IMERG, extended back with CHIRPS takes CHIRPS before 1998 and on any day IMERG lacks, first brought to IMERG’s level, month by month. Whether a station’s gaps take it bias-corrected or levelled to the MAP is set beside the station.';

/**
 * The unit-rain setting with a unit's satellite rain set; null (or CHIRPS) takes it away. An emptied map is stored as
 * none, and a unit already at CHIRPS returns the setting as it was, so a form that never picks one leaves it.
 */
export function withUnitSatellite(ur: UnitRainSettings | null | undefined, unitId: string, choice: UnitSatelliteRain | null): UnitRainSettings | null | undefined {
	if ((ur?.satelliteUnits?.[unitId] ?? null) === choice) return ur;
	const satelliteUnits = { ...(ur?.satelliteUnits ?? {}) };
	if (choice) satelliteUnits[unitId] = choice;
	else delete satelliteUnits[unitId];
	const { satelliteUnits: _s, ...rest } = ur ?? { mode: 'perUnit' as const };
	return { ...rest, mode: 'perUnit', ...(Object.keys(satelliteUnits).length ? { satelliteUnits } : {}) };
}

/** The unit-rain setting with each of `unitIds` given `choice` (the select-several action). */
export function withUnitsSatellite(ur: UnitRainSettings | null | undefined, unitIds: readonly string[], choice: UnitSatelliteRain | null): UnitRainSettings | null | undefined {
	let next = ur;
	for (const id of unitIds) next = withUnitSatellite(next, id, choice);
	return next;
}

/** What a unit's CHIRPS driver runs as (the engine's UnitChirpsPreview, or null before it loads). */
export interface ChirpsDriverPreview {
	applies: boolean;
	level: UnitChirpsLevel | null;
}

/**
 * The line beside a CHIRPS driver: the unit's MAP, its CHIRPS mean annual rain and the factor (k_unit), from the
 * engine's preview; `fallback` when the choice won't run as chosen (bias-corrected with no point record runs raw,
 * no CHIRPS of its own runs as not set). Before the preview loads, `rawInstead` / `noChirps` (the engine's
 * unitChirpsChoiceNotes, from the setup) give the fallback alone.
 */
export function chirpsDriverLine(
	choice: UnitChirpsCorrection,
	mapMm: number | null | undefined,
	preview: ChirpsDriverPreview | null,
	setup: { rawInstead: boolean; noChirps: boolean } = { rawInstead: false, noChirps: false }
): { text: string | null; fallback: string | null } {
	const noChirps = 'It has no CHIRPS series of its own, so it runs as Not set until it has one (Data → Data feeds → Rain for each unit).';
	const noPoint = 'There is no point rainfall record to correct its CHIRPS against (no reference gauge, and no catchment CHIRPS bias factors), so it runs on raw CHIRPS, levelled to its MAP.';
	if (!preview) return { text: null, fallback: setup.noChirps ? noChirps : choice === 'bias' && setup.rawInstead ? noPoint : null };
	const l = preview.level;
	if (!preview.applies || !l || l.source === 'unusable')
		return { text: null, fallback: l?.source === 'unusable' ? 'Its CHIRPS totals 0 mm in every complete year, so it can’t be used: the unit runs as Not set.' : noChirps };
	const map = mapMm != null ? `${fmtNum(mapMm, 0)} mm` : null;
	const k = (x: { factor: number; ownFactor: number; clamped: boolean; meanAnnualMm: number; years: number[] }, of: string) =>
		`MAP ${map} ÷ ${of} ${fmtNum(x.meanAnnualMm, 0)} mm a year (${x.years[0]}–${x.years[x.years.length - 1]}) = × ${fmtNum(x.factor, 3, true)}${x.clamped ? ` (clamped from ${fmtNum(x.ownFactor, 3, true)})` : ''}`;
	if (l.source === 'map') return { text: k(l, 'its CHIRPS'), fallback: choice === 'bias' ? noPoint : null };
	if (l.source === 'reference')
		return { text: l.kUnit ? `Corrected month by month against the reference gauge, then ${k(l.kUnit, 'its corrected CHIRPS')}` : 'Corrected month by month against the reference gauge; no MAP (or no complete year) to level it to.', fallback: null };
	if (l.source === 'bias')
		return { text: l.kUnit ? `Corrected by the catchment’s CHIRPS bias factors, then ${k(l.kUnit, 'its corrected CHIRPS')}` : 'Corrected by the catchment’s CHIRPS bias factors; no MAP (or no complete year) to level it to.', fallback: null };
	return { text: map ? 'Raw, as published: its CHIRPS has no complete calendar year to compare its MAP with.' : 'Raw, as published: the unit has no MAP to level it to.', fallback: null };
}

/** One row of the Per unit table. */
export interface UnitStationRow<N extends UnitNode = UnitNode> {
	unit: N;
	/** Its CHIRPS driver (settings.unitRain.chirpsUnits), or null; a unit with a station has none. */
	chirps: UnitChirpsCorrection | null;
	/** The driver select's value: the station, the CHIRPS choice, or ''. */
	driver: DriverValue;
	/** The unit's assignment, or null (the §2.4h rule). */
	assignment: RainStationAssignment | null;
	/** The assigned station, or null: none, or one the project no longer has (`missing`). */
	station: StationOption | null;
	missing: boolean;
	scale: boolean;
	/** The station correcting its CHIRPS: the assignment's, else its own station. */
	correctAgainst: string | null;
	/** "Level CHIRPS to the MAP only" (issue #1006): ticked = levelOnly stored. */
	levelOnly: boolean;
	/** Its satellite rain (settings.unitRain.satelliteUnits, issue #1007), or null for CHIRPS. */
	satellite: UnitSatelliteRain | null;
	ratio: ReturnType<typeof unitRatio>;
	/** Why the station's rain isn't scaled although scaling is on: no MAP on one side. */
	noRatioWhy: string | null;
	/** Its patching priority as the pull-downs hold it (issue #612): [`chirps`] by default; [] without a station. */
	patch: PatchValue[];
}

export function unitStationRows<N extends UnitNode>(
	nodes: readonly N[],
	rs: RainStationSettings | null | undefined,
	stations: readonly StationOption[],
	ur?: Pick<UnitRainSettings, 'chirpsUnits' | 'satelliteUnits'> | null
): UnitStationRow<N>[] {
	const byId = new Map(stations.map((s) => [s.id, s]));
	return landUnits(nodes).map((unit) => {
		const assignment = rs?.units?.[unit.id] ?? null;
		const c = assignment ? null : (ur?.chirpsUnits?.[unit.id]?.correction ?? null);
		const chirps = c === 'bias' || c === 'raw' ? c : null;
		const station = assignment ? (byId.get(assignment.stationId) ?? null) : null;
		const scale = assignment?.scaleToMap !== false;
		const sMap = stationMap(station ?? undefined);
		const noRatioWhy = !assignment || !station || !scale ? null : sMap === null ? 'the station has no MAP' : unit.mapMm == null ? 'the unit has no MAP' : null;
		return {
			unit,
			chirps,
			driver: assignment ? assignment.stationId : chirps ? CHIRPS_DRIVER[chirps] : '',
			assignment,
			station,
			missing: !!assignment && !station,
			scale,
			correctAgainst: assignment ? (assignment.correctAgainst ?? assignment.stationId) : null,
			levelOnly: assignment?.levelOnly === true,
			satellite: satelliteOfValue(ur?.satelliteUnits?.[unit.id] ?? ''),
			ratio: unitRatio(unit.mapMm, sMap, scale && !!station),
			noRatioWhy,
			patch: assignment ? patchValues(patchOf(assignment)) : []
		};
	});
}

/** The stations the table's rows use (assigned, correcting or patching), each once, in the stations' order, with the units on it. */
export function stationsInUse(rows: readonly UnitStationRow[], stations: readonly StationOption[]): { station: StationOption; units: string[]; corrects: string[]; patches: string[] }[] {
	return stations
		.map((station) => ({
			station,
			units: rows.filter((r) => r.station?.id === station.id).map((r) => r.unit.name),
			corrects: rows.filter((r) => r.station && r.correctAgainst === station.id).map((r) => r.unit.name),
			patches: rows.filter((r) => r.station && r.patch.includes(station.id)).map((r) => r.unit.name)
		}))
		.filter((s) => s.units.length || s.corrects.length || s.patches.length);
}

/** "Upper farm, Lower farm and 2 more". */
export function namesLine(names: readonly string[], shown = 4): string {
	if (names.length <= shown) return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? '');
	return `${names.slice(0, shown).join(', ')} and ${names.length - shown} more`;
}

/** "3 of 5 units have a station": the Per unit table's state line. */
export function assignmentLine(rows: readonly UnitStationRow[]): string {
	if (!rows.length) return 'No unit has land yet: give a unit an area in Network to list it here.';
	const assigned = rows.filter((r) => r.station).length;
	const chirps = rows.filter((r) => r.chirps).length;
	const sat = rows.filter((r) => r.satellite).length;
	const of = rows.length === 1 ? '1 unit' : `${rows.length} units`;
	const satellite = sat ? ` ${sat === 1 ? '1 unit reads' : `${sat} units read`} a satellite rain other than CHIRPS.` : '';
	return `${assigned} of ${of} with land ${assigned === 1 ? 'has' : 'have'} a rainfall station${chirps ? `, and ${chirps} ${chirps === 1 ? 'runs' : 'run'} on ${chirps === 1 ? 'its' : 'their'} own CHIRPS` : ''}.${satellite}`;
}


// ---------------------------------------------------------------------------
// The catchment's MAP (settings.rainStations.catchmentMapMm / catchmentMapSource, issue #612 follow-up, model.md §2.4i)
// ---------------------------------------------------------------------------

export { MAP_MM_MAX, MAP_MM_MIN, PE_SOURCE_MAX };

/**
 * The setting with the catchment's MAP and its source set. A blank source is none, and a MAP and source both blank
 * remove the pair, so the engine takes the land units' area-weighted mean again (stored as none, as before the field).
 * A MAP without its source (or a source without its MAP) is kept as typed: catchmentMapFormError says what's missing
 * and the API refuses it, so nothing half-entered is saved as something else.
 */
export function withCatchmentMap(rs: RainStationSettings | null | undefined, mapMm: number | null, source: string | null): RainStationSettings | null {
	const out: RainStationSettings = { ...(rs ?? {}) };
	const src = source?.trim() ? source.trim() : null;
	out.catchmentMapMm = mapMm;
	out.catchmentMapSource = src;
	return tidyStations(out);
}

/** Why the catchment's MAP can't be saved, or null: the API's rule (rainStationSettings.ts), in the form's words. */
export function catchmentMapFormError(rs: RainStationSettings | null | undefined): string | null {
	const map = rs?.catchmentMapMm ?? null;
	const source = typeof rs?.catchmentMapSource === 'string' && rs.catchmentMapSource.trim() ? rs.catchmentMapSource : null;
	if (map === null) return source === null ? null : 'The catchment MAP source needs its MAP: enter the MAP, or clear the source.';
	const err = mapMmError(map, source);
	if (err === null) return null;
	if (err === 'a MAP needs its source') return 'The catchment MAP needs its source: the study or isohyet map it was read from.';
	return `The catchment ${err}.`;
}

/** The catchment MAP the catchment station's ratio uses, as the engine takes it (stationForcing.ts catchmentMapOf), with the ratio. */
export interface CatchmentMapReadout {
	/** The stored MAP, or null (the units' mean). */
	entered: number | null;
	/** The land units' area-weighted mean MAP: null when a unit lacks one (`missing`) or there is no land unit; undefined when the nodes aren't known. */
	unitsMean: number | null | undefined;
	/** The land units without a MAP (the mean needs every one). */
	missing: string[];
	/** The MAP in use: the entered one, else the units' mean (undefined when that isn't known). */
	inUse: number | null | undefined;
	/** The station's rain × this: catchment MAP ÷ station MAP, clamped; × 1 without scaling or either MAP. */
	ratio: ReturnType<typeof unitRatio>;
	/** Why the rain isn't scaled although a station is set, or null. */
	noRatioWhy: string | null;
}

export function catchmentMapReadout(
	rs: RainStationSettings | null | undefined,
	nodes: readonly (UnitNode & { mapMm?: number | null })[] | undefined,
	station: StationOption | null
): CatchmentMapReadout {
	const entered = mapMmError(rs?.catchmentMapMm ?? null, 'x') === null ? (rs?.catchmentMapMm ?? null) : null;
	const mean = nodes ? catchmentMapOf(null, nodes as unknown as NetworkNode[]) : null;
	const unitsMean = mean ? mean.mapMm : undefined;
	const inUse = entered ?? unitsMean;
	const scale = rs?.catchment?.scaleToMap !== false;
	const sMap = stationMap(station ?? undefined);
	const ratio = unitRatio(inUse ?? null, sMap, scale);
	const noRatioWhy = !station
		? null
		: !scale
			? 'scaling is off, so the station’s rain is taken as recorded'
			: sMap === null
				? 'the station has no MAP'
				: inUse === null
					? mean?.missing.length
						? `the units’ mean needs every land unit’s MAP, and ${namesLine(mean.missing)} ${mean.missing.length === 1 ? 'has' : 'have'} none`
						: 'there is no land unit to take a mean MAP from'
					: null;
	return { entered, unitsMean, missing: mean?.missing ?? [], inUse, ratio, noRatioWhy };
}
