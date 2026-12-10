import { createHash, randomUUID } from 'node:crypto';
import {
	type AllocationEntry,
	type CreditedEt0Product,
	type Et0FeedDays,
	et0ProductsRead,
	forecastRainSourceOf,
	type ForecastRainSource,
	forecastSplit,
	gaugeSeriesKey,
	resolveFitRecord,
	runForecastChecked,
	runModelChecked,
	seriesDigest,
	type CalibrationFlowKind,
	type DailySeries,
	type ModelInput,
	type ModelOutput,
	type OpClass,
	type MapAreaEntry,
	type RainStationInputs,
	stationSeriesKey,
	type RunVerification,
	type ScenarioOp,
	type SeriesChoice,
	type SeriesPick,
	type SeriesKind,
	seriesOrigin,
	type SeriesOrigin,
	type SeriesProvenance,
	type SeriesSpan,
	type UnitRainKind,
	type UnitRainSettings,
	unitRainSeriesKey,
	withoutEwrKeepingRules,
	withoutForecastTail
} from '@water-management/engine';
import { isUnitRainKind } from '../series/site.js';
import { referenceCellInput } from './referenceCell.js';
import { gapRainInputs } from './gapRainInput.js';
import { unitImergInputs } from './unitImergInput.js';
import { stationInputs } from './stationInput.js';
import { constantValue, float8ArrayParam } from '../db/float8Array.js';
import { type Db, withUser } from '../db/tx.js';
import { ApiError } from '../http/errors.js';
import { DEFAULT_TIME_ZONE, localDate } from '../projects/timeZone.js';
import { recordAudit } from '../history/record.js';
import { loadModel } from '../model/store.js';
import { requireRole } from '../projects/access.js';
import { mergeSettings } from '../projects/settings.js';
import { type SeriesHashes, stampRun } from './stamp.js';
import { type PublishedRecords, publishedRecordMeta, riverGauge } from './publishedRecords.js';
import { logEvent } from '../logging/logEvent.js';

/**
 * SHA-256 hex of a series' values (engine `seriesDigest`: the values as JSON,
 * null = missing day), stored in the run's input snapshot as `valuesSha256`
 * and the key of the values' `series_blob` (021_series_blob.sql).
 */
export const seriesHash = (values: readonly (number | null)[]): string => createHash('sha256').update(seriesDigest(values)).digest('hex');

/** Gather everything the engine needs for a project. */
export async function loadModelInput(db: Db, projectId: string): Promise<ModelInput> {
	return (await loadLiveInput(db, projectId)).input;
}

/** Which series each kind (or gauge record, `<kind>@<node id>`) of a live input was read from (run_input_series.series_id, 056_accepted_series). */
export type InputSeriesIds = Partial<Record<keyof ModelInput['series'], string>>;

/** loadModelInput, with the id of the series each kind came from. */
async function loadLiveInput(db: Db, projectId: string): Promise<{ input: ModelInput; seriesIds: InputSeriesIds; publishedRecords: PublishedRecords }> {
	const { rows: p } = await db.query<{ settings: unknown }>('SELECT settings FROM project WHERE id = $1', [projectId]);
	const model = await loadModel(db, projectId);
	// First series of each kind by name — the engine takes one per kind. By the name's bytes (COLLATE "C"), not the
	// database's collation, which differs between musl and glibc Postgres (issue #523; engine compareSeriesNames).
	const { rows: s } = await db.query<{
		id: string;
		kind: SeriesKind;
		start_date: string;
		values: (number | null)[];
		product: string | null;
		product_version: string | null;
		site_node_id: string | null;
		source: string | null;
		source_unit: string | null;
		source_unit_factor: number | null;
		dws_station: string | null;
		station_map_mm: number | null;
		station_map_source: string | null;
	}>(
		// The outlet's: the first of each kind among the series with no site. A gauge node's own
		// flow records (084_gauge_records): the first of each kind per site, keyed `<kind>@<node id>`
		// (engine gaugeSeriesKey), which only the plausibility checks read. A land unit's own rain likewise (209).
		// dws_station: an outlet flow record whose every reading a DWS feed wrote, read in the same statement as the
		// values (#523 G8, runs/publishedRecords.ts): the station, else null.
		`SELECT DISTINCT ON (site_node_id, kind) id, kind, start_date, "values", product, product_version, site_node_id,
			source, source_unit, source_unit_factor, station_map_mm, station_map_source,
			CASE WHEN site_node_id IS NULL AND kind IN ('flow_observed_m3s', 'flow_logger_m3s') AND feed_days IS NOT NULL THEN (
				SELECT f.config->>'station' FROM data_feed f
				WHERE f.project_id = t.project_id AND f.id = t.feed_id AND f.source = 'dws'
				  AND EXISTS (SELECT 1 FROM unnest(t."values") v WHERE v IS NOT NULL)
				  AND NOT EXISTS (
					SELECT 1 FROM unnest(t."values") WITH ORDINALITY u(v, o)
					WHERE u.v IS NOT NULL AND NOT t.feed_days @> (t.start_date + (u.o - 1)::int)
				  )
			) END AS dws_station
		 FROM time_series t WHERE project_id = $1 ORDER BY site_node_id NULLS FIRST, kind, name COLLATE "C"`,
		[projectId]
	);
	const series: ModelInput['series'] = {};
	const seriesIds: InputSeriesIds = {};
	const publishedRecords: PublishedRecords = {};
	for (const r of s) {
		const station = riverGauge(r.dws_station);
		if (station && r.site_node_id === null) publishedRecords[r.kind as CalibrationFlowKind] = station;
		// A land unit's own rain (209_unit_rain_series, issue #482): `<kind>@<unit id>` (engine unitRainSeriesKey), which
		// only settings.unitRain `perUnit` reads. The site CHECK allows no other kind a site.
		const key =
			r.site_node_id === null
				? r.kind
				: isUnitRainKind(r.kind)
					? unitRainSeriesKey(r.kind as UnitRainKind, r.site_node_id)
					: gaugeSeriesKey(r.kind as CalibrationFlowKind, r.site_node_id);
		seriesIds[key] = r.id;
		// The product and version (032_series_provenance.sql) ride along for the run's snapshot; the model ignores them.
		const provenance = r.product !== null && r.product_version !== null ? { product: r.product, version: r.product_version } : null;
		// So do where the values came from and the unit they were given in (107_series_source.sql).
		const origin = seriesOrigin({ source: r.source, sourceUnit: r.source_unit, sourceUnitFactor: r.source_unit_factor });
		// And its id (engine ≥ 1.102.0, issue #611): the settings that name a record by it (settings.flowMissing, a rain
		// record's unreliable periods, settings.checksKept) match it there.
		series[key] = { startDate: r.start_date, values: r.values, provenance, origin, seriesId: r.id };
	}
	// settings.autoRun (runs/autoRun.ts) says when the project runs, not how, settings.outcomes
	// (projects/outcomeSettings.ts) how its results are read, and settings.outlook
	// (projects/outlookSettings.ts) how a seasonal outlook is set up, and settings.responsibleAuthority
	// (projects/authoritySettings.ts) who decides its applications, and settings.ewrHeadline (projects/ewrHeadlineSettings.ts)
	// which EWR test its results are judged by: none is a model input, so runs don't record them.
	const { autoRun: _autoRun, outcomes: _outcomes, outlook: _outlook, responsibleAuthority: _authority, ewrHeadline: _headline, referenceGauge: _reference, ...settings } = mergeSettings(
		p[0]?.settings
	) as unknown as Record<string, unknown>;
	// A rainfall station's MAP (239_rain_stations.sql, issue #553) is the catchment gauge's: the catchment rain
	// series the run reads (the first rain_catchment_mm with no site, above) gives settings.unitRain its gauge MAP.
	const read = s.find((r) => r.site_node_id === null && r.kind === 'rain_catchment_mm');
	const unitRain = stationGaugeMap(settings.unitRain, read ? { mapMm: read.station_map_mm, mapSource: read.station_map_source } : null);
	if (unitRain !== settings.unitRain) settings.unitRain = unitRain;
	// Registered volumes (engine ≥ 1.18.0, issue #72): what settings.allocationMode caps or scales the run
	// to, and what its summary compares with. Only when the project has any, so a project without them
	// runs on the same input as before.
	const allocations = await allocationsForRun(db, projectId);
	// The reference gauge's CHIRPS cell (engine ≥ 1.80.0, issue #500, runs/referenceCell.ts): read from the cell cache, not a
	// stored series, so it has no series id; only when settings.unitRain names a reference, so other inputs are as before.
	const cell = await referenceCellInput(db, projectId, (settings as { unitRain?: UnitRainSettings | null }).unitRain, series);
	if (cell) (series as Record<string, DailySeries>)[cell.key] = cell.series;
	// The rainfall stations (engine ≥ 1.91.0, issue #553, runs/stationInput.ts): each station's record, the CHIRPS at its
	// own cell where the cache holds it, and its details; only when settings.rainStations assigns one, so other inputs are
	// as before. A station's record names its series (241_station_input_series), so a manual run counts as a person
	// accepting it (series/hold.ts) and its download shows the run; the cell's CHIRPS is no series and names none.
	const stationed = await stationInputs(db, projectId, settings.rainStations, read?.id ?? null, series);
	if (stationed) {
		Object.assign(series, stationed.series);
		for (const id of Object.keys(stationed.stations)) (seriesIds as Record<string, string>)[stationSeriesKey(id)] = id;
	}
	// The gap-filling products (engine ≥ 1.101.0, issue #604 R4-B, runs/gapRainInput.ts): ERA5-Land and IMERG Late over
	// the CHIRPS feed's cells, from the cell cache; only when settings.gapRain asks for one, so other inputs are as before.
	// Not stored series: the run's input snapshot keeps them, as the reference cell's.
	const chirpsRead = s.find((r) => r.site_node_id === null && r.kind === 'rain_chirps_mm');
	const gapRain = await gapRainInputs(db, projectId, settings, chirpsRead?.id ?? null);
	if (gapRain) Object.assign(series, gapRain);
	// Each land unit's IMERG (engine ≥ 1.126.0, issue #1007, runs/unitImergInput.ts): Final, else Late, over its CHIRPS
	// feed's cells, from the cell cache; only for a unit whose settings.unitRain.satelliteUnits reads IMERG, so other
	// inputs are as before. Not stored series: the run's input snapshot keeps them.
	const unitImerg = await unitImergInputs(db, projectId, settings);
	if (unitImerg) Object.assign(series, unitImerg);
	// The EWR is assessed and reported in the baseline, never applied (issue #523 B4, projects/ewrRules.ts): the
	// rules that keep water for it are a scenario's, so whatever the store holds, the baseline runs without them.
	// A save refuses them and 220 switched the stored ones off, so this normally changes nothing.
	const baseline = withoutEwrKeepingRules({ settings: settings as unknown as ModelInput['settings'], model: allocations.length ? { ...model, allocations } : model }).project;
	const seriesChoice = await chirpsSeriesChoice(db, projectId);
	// Units whose area is from an earlier outline of their polygon (issue #646 F6): the run warns. Only when there are any.
	const mapAreas = await staleMapAreas(db, projectId);
	return {
		input: {
			settings: baseline.settings,
			model: baseline.model,
			series,
			...(seriesChoice ? { seriesChoice } : {}),
			...(stationed ? { stations: stationed.stations } : {}),
			...(mapAreas.length ? { mapAreas } : {})
		},
		seriesIds,
		publishedRecords
	};
}

/**
 * settings.unitRain as a run reads it (issue #658): always Per unit, the only
 * flow generation method since engine 1.109.0, so the run's stored inputs say
 * what it ran (the run comparison reads them); absent, null or the retired
 * `catchment` become `{ mode: 'perUnit' }` with the rest kept. With the
 * catchment rain station's MAP (issue #553) that MAP and its source are its
 * gauge MAP: the station wins over the settings, so a run reads the MAP stored
 * with the series it reads (239 copied each project's gaugeMapMm /
 * gaugeMapSource onto that series, so a run is bit-identical across it).
 * Without a station MAP the setting keeps its own (or none). A value that isn't
 * an object at all is returned as it is, for the engine to warn of.
 */
export function stationGaugeMap(unitRain: unknown, station: { mapMm: number | null; mapSource: string | null } | null): unknown {
	if (unitRain !== null && unitRain !== undefined && (typeof unitRain !== 'object' || Array.isArray(unitRain))) return unitRain;
	const stored = (unitRain ?? {}) as Record<string, unknown>;
	const gauge = station && station.mapMm !== null ? { gaugeMapMm: station.mapMm, gaugeMapSource: station.mapSource } : {};
	return { ...stored, mode: 'perUnit', ...gauge };
}

/**
 * The CHIRPS series a run reads and the others it could have read in their
 * place, each with the first and last day it holds a value (engine
 * ModelInput.seriesChoice, ≥ 1.90.0, issue #561): the outlet's and each land
 * unit's own, sited at it. The run warns when another spans more of it than
 * the one it reads. Only where there are two or more, so another
 * project's input is as before; null when there are none.
 */
export async function chirpsSeriesChoice(db: Db, projectId: string): Promise<SeriesChoice | null> {
	const { rows } = await db.query<SeriesSpan & { siteNodeId: string | null }>(
		`SELECT name, site_node_id AS "siteNodeId",
			to_char(start_date + d.first - 1, 'YYYY-MM-DD') AS "firstDay",
			to_char(start_date + d.last - 1, 'YYYY-MM-DD') AS "lastDay"
		 FROM time_series s
		 -- One pass over the array. Subscripting it per day ("values"[i] over
		 -- generate_subscripts) detoasted the whole array for every day: 6.8 s
		 -- for a record of some 16 000 days, most of a client-sized run (followups.md § V1 run budget).
		 CROSS JOIN LATERAL (SELECT min(o)::int AS first, max(o)::int AS last FROM unnest(s."values") WITH ORDINALITY u(v, o) WHERE v IS NOT NULL) d
		 WHERE s.project_id = $1 AND s.kind = 'rain_chirps_mm'
		 ORDER BY s.site_node_id NULLS FIRST, s.name COLLATE "C"`,
		[projectId]
	);
	// By site, each in the order a run picks (the first is the one it reads, as loadLiveInput's DISTINCT ON).
	const bySite = new Map<string | null, SeriesSpan[]>();
	for (const { siteNodeId, ...span } of rows) bySite.set(siteNodeId, [...(bySite.get(siteNodeId) ?? []), span]);
	const pick = (spans: SeriesSpan[]): SeriesPick => ({ name: spans[0]!.name, others: spans.slice(1) });
	const choice: SeriesChoice = {};
	const outlet = bySite.get(null);
	if (outlet && outlet.length > 1) choice.rain_chirps_mm = pick(outlet);
	const units = [...bySite].filter((e): e is [string, SeriesSpan[]] => e[0] !== null && e[1].length > 1);
	if (units.length) choice.unitChirps = Object.fromEntries(units.map(([id, spans]) => [id, pick(spans)]));
	return choice.rain_chirps_mm || choice.unitChirps ? choice : null;
}

/**
 * The land units whose area was taken from a polygon on the map (Use, or Start/Divide) that has been redrawn since
 * (engine ModelInput.mapAreas, issue #646 F6): the area the model holds and the one the outline gives now, on the
 * basis the unit took (195; the gross area when the effective one has no pans figure any more). The Map's Checks
 * list the same units (frontend map/mapChecks.ts). Empty when there are none, so another project's input is as before.
 */
export async function staleMapAreas(db: Db, projectId: string): Promise<MapAreaEntry[]> {
	const { rows } = await db.query<{ nodeId: string; modelKm2: number; areaM2: number; ncM2: number | null; basis: 'gross' | 'effective' | null }>(
		`SELECT n.id AS "nodeId", n.area_km2 AS "modelKm2", f.area_m2 AS "areaM2", f.non_contributing_m2 AS "ncM2", n.area_basis AS basis
		 FROM node n JOIN map_feature f ON f.id = n.area_feature_id AND f.project_id = n.project_id
		 WHERE n.project_id = $1 AND n.kind = 'farm' AND n.area_source = 'map' AND f.area_m2 > 0
		 ORDER BY n.sort_order, n.id`,
		[projectId]
	);
	const out: MapAreaEntry[] = [];
	for (const r of rows) {
		const effective = r.basis === 'effective' && r.ncM2 !== null && r.areaM2 - Math.min(r.ncM2, r.areaM2) > 0;
		const outlineKm2 = (effective ? r.areaM2 - Math.min(r.ncM2!, r.areaM2) : r.areaM2) / 1e6;
		// The frontend's alreadyAccepted tolerance: a Use copies the figure exactly, so anything more is another outline.
		if (Math.abs(outlineKm2 - r.modelKm2) > 1e-9) out.push({ nodeId: r.nodeId, modelKm2: r.modelKm2, outlineKm2 });
	}
	return out;
}

/**
 * A project's allocations as a run reads them (engine AllocationEntry), in id
 * order: the volume, source, storage (and whether it is storage only, 21b), validity and match, and the licence conditions
 * (a cap run applies the months and the rate, engine ≥ 1.37.0). Never the holder's name, the
 * registration number or the property: a run's stored input is readable by
 * every viewer, and the engine needs none of them (D3, docs/allocations.md §
 * Who sees what). Read under the caller's RLS, like the rest of the input.
 */
export async function allocationsForRun(db: Db, projectId: string): Promise<AllocationEntry[]> {
	const { rows } = await db.query<AllocationEntry & { waterUse: '21a' | '21b' }>(
		`SELECT id, node_id AS "nodeId", water_source AS "waterSource", volume_m3_year AS "volumeM3PerYear", storage_m3 AS "storageM3",
			valid_from AS "validFrom", valid_to AS "validTo", months::int[] AS months, max_rate_m3s AS "maxRateM3s", water_use AS "waterUse"
		 FROM allocation WHERE project_id = $1 ORDER BY id`,
		[projectId]
	);
	// A take (21a) carries no waterUse, so its input reads as it did before 137 (engine 1.59.0); a
	// storage-only row (21b) says so, and no mode counts it as a take (issue #72).
	return rows.map(({ waterUse, ...a }) => (waterUse === '21b' ? { ...a, waterUse } : a));
}

/**
 * Log a structured JSON line CloudWatch's self-check metric filter matches
 * (infra/alarms.tf, `aws_cloudwatch_log_metric_filter.self_check_failed`) when
 * a saved run fails one of the engine's own self-checks — a model bug, not a
 * user error (docs/followups.md "Alert on a failed self-check in production").
 * Only failed check ids go in the line: no user data, no farm names or
 * values, nothing that could identify the client. A run with no failed
 * checks (including one from an engine too old to carry `verification`)
 * logs nothing.
 */
export function logSelfCheckFailure(projectId: string, runId: string, output: { summary: { verification?: RunVerification } }): void {
	const checks = output.summary.verification?.checks.filter((c) => !c.passed).map((c) => c.id) ?? [];
	if (checks.length === 0) return;
	logEvent('error', { event: 'self_check_failed', projectId, runId, checks });
}

/**
 * What made a run (model_run.trigger, 042_auto_rerun.sql): a person (`manual`:
 * Run, a queued re-run, an import, a scenario), the debounced re-run after
 * new data (`auto`, WP-2.11), or a forecast run (`forecast`, WP-2.12).
 */
export const RUN_TRIGGERS = ['manual', 'auto', 'forecast'] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];

/**
 * How many unkept runs of each automatic trigger a project keeps: the newest
 * auto run (and, with WP-2.12, forecast run) replaces the one before, so a
 * daily feed doesn't grow storage and never pushes a person's run out.
 */
export const AUTOMATIC_RUNS_KEPT = 1;

/** Default for RUNS_KEPT_PER_PROJECT. */
export const DEFAULT_RUNS_KEPT = 20;

/**
 * How many runs a project keeps (`RUNS_KEPT_PER_PROJECT`, default 20). A run
 * of a long catchment is several MB of daily outputs, so without a cap
 * storage grows with every press of Run. Invalid values fall back to the
 * default rather than disabling the cap.
 */
export function runsKeptPerProject(env: string | undefined = process.env.RUNS_KEPT_PER_PROJECT): number {
	const n = Number(env);
	return env !== undefined && env.trim() !== '' && Number.isInteger(n) && n >= 1 ? n : DEFAULT_RUNS_KEPT;
}

/**
 * Most pinned runs per project (the model_run_pin_limit trigger, 015_run_pinned.sql, enforces the same number).
 * A cited run's pin doesn't count (024_scenarios.sql): it is kept anyway.
 */
export const PINNED_RUNS_PER_PROJECT_MAX = 10;

/**
 * True for a run the storage cap never trims and the DELETE route refuses, as
 * a SQL expression over `model_run r`: one an editor pinned (015_run_pinned),
 * one the evidence history names, now or before (010_run_nomination), or one
 * something **cites** (`model_run_cited`, 021_series_blob.sql; a
 * publication in the project's history cites its run, 022_publication.sql,
 * so a published run is kept until its last publication is trimmed from the
 * history of 12). The single exemption path for all of them, so they can't
 * drift apart.
 *
 * A new kind of citation is not added here: its migration adds one EXISTS
 * clause to `model_run_cited` (CREATE OR REPLACE; the pattern is in
 * 021_series_blob.sql), as 024_scenarios.sql did for a scenario's base run,
 * and this expression, trimRuns and the DELETE route pick it up unchanged.
 *
 * It is `app_run_kept` (045_contributor_scope.sql), the SECURITY DEFINER
 * function the database's own trims use (an application's runs,
 * app_trim_application_runs in 046, and a deleted application's,
 * scenario_drop_application_runs): one definition, so the API and the
 * database can't disagree about which runs are kept (issue #77).
 */
export const RUN_KEPT_SQL = `app_run_kept(r.id)`;

/**
 * What cites a run, as a SQL expression over `model_run r`: a jsonb list of
 * `{ kind, id, name }`, oldest first, of the citations the caller can see
 * (RLS): publications (022_publication.sql; `name` is the day it was
 * published, YYYY-MM-DD, in the project's time zone, 058/059), scenarios (024_scenarios.sql) and sign-offs
 * (036_signoff.sql; `name` is the signer's full name) and evidence packs
 * (112_evidence_pack.sql; `name` is `version N`) and mitigation alternatives a
 * scenario past draft cites (298; `name` is that scenario's). Assessments add their kind
 * here with their migration. `model_run_cited`
 * answers "is it cited at all", including citations the caller can't see.
 */
export const CITED_BY_SQL = `(SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', c.kind, 'id', c.id, 'name', c.name) ORDER BY c.at, c.id), '[]'::jsonb) FROM (
		SELECT 'publication' AS kind, p.id, to_char(p.published_at AT TIME ZONE app_time_zone((SELECT pj.time_zone FROM project pj WHERE pj.id = p.project_id)), 'YYYY-MM-DD') AS name, p.published_at AS at FROM run_publication p WHERE p.run_id = r.id
		UNION ALL
		SELECT 'scenario', s.id, s.name, s.created_at FROM scenario s WHERE s.base_run_id = r.id
		UNION ALL
		SELECT 'signoff', so.id, so.full_name, so.signed_at FROM signoff so WHERE so.run_id = r.id
		UNION ALL
		SELECT 'pack', ep.id, 'version ' || ep.version, ep.created_at FROM evidence_pack ep WHERE ep.baseline_run_id = r.id OR ep.scenario_run_id = r.id
		UNION ALL
		SELECT 'alternative', sa.scenario_id, cs.name, sa.created_at FROM scenario_alternative sa JOIN scenario cs ON cs.id = sa.scenario_id
		WHERE sa.run_id = r.id AND cs.status <> 'draft'
	) c)`;

/** One citation of a run (RunMeta.citedBy). For a publication, `name` is the day it was published (YYYY-MM-DD, in the project's time zone). */
export interface RunCitation {
	kind: 'publication' | 'scenario' | 'signoff' | 'pack' | 'alternative';
	id: string;
	name: string;
}

/**
 * Why a cited run is kept, for a 409: `this run is cited by the publication of
 * 2026-09-25, scenario "A", so it is kept`, or without names when the caller
 * can see none of its citations.
 */
export async function citedMessage(db: Db, projectId: string, runId: string, tail = 'so it is kept'): Promise<string> {
	const { rows } = await db.query<{ cited: RunCitation[] }>(`SELECT ${CITED_BY_SQL} AS cited FROM model_run r WHERE r.project_id = $1 AND r.id = $2`, [projectId, runId]);
	const cited = rows[0]?.cited ?? [];
	if (!cited.length) return `this run is cited, ${tail}`;
	const names = cited.slice(0, 3).map((c) => (c.kind === 'publication' ? `the publication of ${c.name}` : c.kind === 'signoff' ? `the sign-off by ${c.name}` : c.kind === 'pack' ? `the evidence pack ${c.name}` : `${c.kind} "${c.name}"`));
	const more = cited.length > 3 ? ` and ${cited.length - 3} more` : '';
	return `this run is cited by ${names.join(', ')}${more}, ${tail}`;
}

/**
 * Serialise the project's run writes and removals to the end of the caller's
 * transaction: trimRuns, the run DELETE route and storeRun's stored inputs
 * all take it. Without it a new run could reuse a stored input series
 * (series_blob) in the same moment a trim frees that series' last other
 * reference and garbage-collects it, failing one of the two.
 */
export async function lockProjectRuns(db: Db, projectId: string): Promise<void> {
	await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('model_run_trim:' || $1::text, 0))`, [projectId]);
}

/** Also over `model_run r`: a publication (current or in the history) holds the run, for the DELETE route's message. */
export const RUN_PUBLISHED_SQL = `EXISTS (SELECT 1 FROM run_publication p WHERE p.run_id = r.id)`;

/**
 * Delete the project's oldest runs beyond the cap (run_series cascades).
 * Runs inside the caller's transaction as the signed-in editor, so RLS
 * (model_run_delete: editor) applies. Returns the ids removed.
 *
 * A kept run (RUN_KEPT_SQL: pinned, nominated as evidence now or before, or
 * cited, published runs included) is never trimmed and doesn't count against the cap: the cap keeps the
 * newest `keep` manual runs that are neither, and the newest
 * AUTOMATIC_RUNS_KEPT of each automatic trigger (`auto`, `forecast`;
 * model_run.trigger), counted apart: an auto run replaces the older auto run
 * and never pushes a person's run out, however often data arrives.
 *
 * One trim at a time per project, held to the end of the caller's
 * transaction (as the pin limit's trigger does, 015_run_pinned.sql). Without
 * it, runs saved at the same moment each trimmed before the others had
 * committed, so none saw the full count and the project kept more than
 * `keep`. With it, the second waits for the first to commit and its DELETE
 * (a new statement, READ COMMITTED) sees that run.
 *
 * A trimmed run's input references go with it (cascade), and the
 * run_input_series_gc trigger then removes every stored input series no
 * remaining run uses; kept runs keep theirs.
 */
export async function trimRuns(db: Db, projectId: string, keep = runsKeptPerProject()): Promise<string[]> {
	await lockProjectRuns(db, projectId);
	const { rows } = await db.query<{ id: string }>(
		`DELETE FROM model_run WHERE id IN (
			SELECT t.id FROM (
				SELECT r.id, r.trigger, row_number() OVER (PARTITION BY r.trigger ORDER BY r.created_at DESC, r.id DESC) AS n
				FROM model_run r
				WHERE r.project_id = $1 AND NOT ${RUN_KEPT_SQL}
			) t
			WHERE t.n > CASE WHEN t.trigger = 'manual' THEN $2::int ELSE $3::int END
		) RETURNING id`,
		[projectId, keep, AUTOMATIC_RUNS_KEPT]
	);
	// The storage cap's removals are in the project's history too (030_history.sql).
	if (rows.length) await recordAudit(db, projectId, 'run.deleted', { runIds: rows.map((r) => r.id), reason: 'trimmed' });
	return rows.map((r) => r.id);
}

/** One input series kind as a run snapshot records it (`model_run.inputs.series[kind]`). */
interface SnapshotSeries {
	startDate: string;
	length: number;
	/** SHA-256 of seriesDigest(values); absent on runs saved before the hash existed. */
	valuesSha256?: string;
	/** The series' product and version (032_series_provenance.sql), null = not recorded; absent on runs saved before it. */
	provenance?: SeriesProvenance | null;
	/** Where the values came from and the unit they were given in (107_series_source.sql), null = not recorded; absent on runs saved before it. */
	origin?: SeriesOrigin | null;
	/** The stored series it was read from (engine ≥ 1.102.0, issue #611): the settings that name a record by its id match it. Absent on runs saved before it, and on a series that isn't stored. */
	seriesId?: string;
}

/**
 * What a scenario run records about the scenario that made it, in its input
 * snapshot (`model_run.inputs.scenario`): the ops exactly as applied, their
 * hash, the base run and how each op was classed. Immutable with the run, so
 * compare shows the ops that produced it even after the scenario is edited,
 * rebased or deleted (docs/scenarios.md).
 */
export interface RunScenarioSnapshot {
	id: string;
	/** The scenario's name when the run was made. */
	name: string;
	baseRunId: string;
	ops: ScenarioOp[];
	opsSha256: string;
	ownedNodeIds: string[];
	/** classifyScenario(base, ops, ownedNodeIds), one per op. */
	classified: OpClass[];
}

/** A forecast run asked for with no forecast rain after the last observed day (409; a scheduled forecast run skips instead). */
export class NoForecastRainError extends ApiError {
	constructor() {
		super(409, 'there is no forecast rain after the last observed rain day to run: upload a forecast series or add a CHIRPS-GEFS feed');
	}
}

/**
 * Everything a run needs from the database, read before the engine runs:
 * the input, the label, the trigger and, for a scenario run, what the
 * scenario was. The input is what storeRun records as the run's snapshot and
 * input series, so a run's results always match its stored inputs, whatever
 * happens to the project while the engine runs.
 */
export interface RunPlan {
	projectId: string;
	label: string;
	input: ModelInput;
	trigger: RunTrigger;
	scenario?: RunScenarioSnapshot;
	/** A draft application's run: its label stays out of the project's log (storeRun's audit event). */
	privateLabel?: boolean;
	/** For a run of the live model: the series each input kind was read from (stored as run_input_series.series_id, 056). */
	seriesIds?: InputSeriesIds;
	/** A forecast run of the live model: where its forecast days' rain came from (inputs.forecastRainSource, forecastRainSource below). */
	forecastRainSource?: ForecastRainSource;
	/** A forecast run whose forecast days hold an ECMWF ENS feed's values, some or all (inputs.forecastRainEcmwf, forecastRainEcmwf below): ECMWF's credit is owed. */
	forecastRainEcmwf?: boolean;
	/**
	 * A run of the live model whose daily reference ET series an `agera5_et0`
	 * feed wrote (et0FeedDays below): the days it wrote, by the product it
	 * recorded for each, as they stood when the input was read. storeRun turns it into
	 * the run's `et0Products` with the run days GR4J read (engine
	 * et0ProductsRead), for AgERA5's and NASA POWER's credits.
	 */
	et0Feed?: Et0FeedDays;
	/** A scenario run: its base run's `et0Products` (the same series values), owed when the scenario's run read the series too. */
	et0Products?: CreditedEt0Product[];
	/** A run of the live model: its outlet flow records a DWS feed wrote whole (#523 G8, runs/publishedRecords.ts); storeRun marks their series. */
	publishedRecords?: PublishedRecords;
}

/** The engine half of a run: no database. Injectable in tests (runOutsideTransaction). */
export type ComputeRun = (plan: RunPlan) => ModelOutput | Promise<ModelOutput>;

/**
 * Run the engine on a plan. The engine's self-checks and water balance are
 * stored with the run (engine ≥ 0.12.0). A forecast run is reproduced by
 * runForecastChecked(loadRunInput(run)), an ordinary one by runModelChecked.
 */
export const computeRun = (plan: RunPlan): ModelOutput => (plan.trigger === 'forecast' ? runForecastChecked(plan.input) : runModelChecked(plan.input));

/**
 * The live model's plan: the project's current inputs (loadModelInput).
 * Forecast mode (WP-2.12): the history as an ordinary run, the forecast days
 * after it, summary.forecast over them. Every other run (manual, auto)
 * leaves the forecast tail out entirely (withoutForecastTail), so forecast
 * rain never reaches the figures farmers and regulators rely on; it stores
 * the input it ran on, so runModel(loadRunInput(run)) still reproduces it.
 */
export async function prepareRun(
	db: Db,
	projectId: string,
	label: string | ((input: ModelInput) => string),
	trigger: RunTrigger = 'manual'
): Promise<RunPlan> {
	const { input: live, seriesIds, publishedRecords } = await loadLiveInput(db, projectId);
	const forecastFrom = trigger === 'forecast' ? forecastSplit(live).forecastFrom : null;
	if (trigger === 'forecast' && !forecastFrom) throw new NoForecastRainError();
	const input = trigger === 'forecast' ? live : withoutForecastTail(live);
	const plan: RunPlan = { projectId, label: typeof label === 'function' ? label(input) : label, input, trigger, seriesIds, publishedRecords };
	// Not the model's: the credits' (AgERA5, NASA POWER; issue #604 R5-E), read with the input so a later fetch can't move them.
	const et0Feed = await et0FeedDays(db, seriesIds.evap_et0_mm);
	if (et0Feed) plan.et0Feed = et0Feed;
	if (forecastFrom) {
		plan.forecastRainSource = await forecastRainSource(db, seriesIds.rain_forecast_mm, forecastFrom);
		// Not the model's (it reads only the source above): the credit's, owed for any day of ECMWF's values (issue #604 R4-E).
		if (await forecastRainEcmwf(db, seriesIds.rain_forecast_mm, forecastFrom)) plan.forecastRainEcmwf = true;
		// The engine reads it too (engine ≥ 1.85.0): under per-unit rain a CHIRPS-GEFS forecast takes each unit's CHIRPS level.
		plan.input = { ...plan.input, forecastRainSource: plan.forecastRainSource };
	}
	return plan;
}

/**
 * Where a forecast run's forecast rain came from, for the report's line
 * (engine FORECAST_RAIN_NOTE): 'chirps_gefs' or 'ecmwf_ens' (issue #604
 * R4-E) only when a feed of that source wrote every day of the forecast
 * series from the first forecast day to its end (time_series.feed_id +
 * feed_days, 031_feed_days: a person's upload or edit releases the days it
 * covers, so any such day makes it 'other').
 */
export async function forecastRainSource(db: Db, seriesId: string | undefined, from: string): Promise<ForecastRainSource> {
	if (!seriesId) return 'other';
	const { rows } = await db.query<{ source: string | null; whole: boolean | null }>(
		`SELECT f.source, s.feed_days @> daterange($2::date, s.start_date + cardinality(s."values")) AS whole
		 FROM time_series s LEFT JOIN data_feed f ON f.project_id = s.project_id AND f.id = s.feed_id
		 WHERE s.id = $1`,
		[seriesId, from]
	);
	const r = rows[0];
	return r?.whole === true && (r.source === 'chirps_gefs' || r.source === 'ecmwf_ens') ? r.source : 'other';
}

/**
 * Whether any forecast day of the series, from `from` to its end, still holds
 * an ECMWF ENS feed's value (time_series.feed_id + feed_days, 031_feed_days:
 * the days the feed wrote and no person has since). forecastRainSource asks
 * for every day, which the model needs; ECMWF's CC BY credit (docs/data-
 * sources.md § ecmwf-ens) is owed for any one of them, so a forecast with a
 * day edited by hand still credits it (the report, the CSV, the workbook and
 * an evidence pack's bundle, engine runRainCredits).
 */
export async function forecastRainEcmwf(db: Db, seriesId: string | undefined, from: string): Promise<boolean> {
	if (!seriesId) return false;
	const { rows } = await db.query<{ any: boolean | null }>(
		`SELECT f.source = 'ecmwf_ens' AND s.feed_days && datemultirange(daterange($2::date, s.start_date + cardinality(s."values"))) AS any
		 FROM time_series s JOIN data_feed f ON f.project_id = s.project_id AND f.id = s.feed_id
		 WHERE s.id = $1`,
		[seriesId, from]
	);
	return rows[0]?.any === true;
}

/**
 * The days an `agera5_et0` feed wrote into a daily reference ET series and
 * still holds (time_series.feed_id + feed_days, 031_feed_days: a person's
 * upload or edit releases the days it covers), as inclusive ISO ranges, by
 * the product the ingest recorded for each (feed_agera5_days /
 * feed_power_days, 292_feed_et0_product_days); a day with neither was
 * written before that record existed, and the credit owes both for it.
 * null when no such feed wrote the series.
 */
export async function et0FeedDays(db: Db, seriesId: string | undefined): Promise<Et0FeedDays | null> {
	if (!seriesId) return null;
	type Ranges = [string, string][] | null;
	const { rows } = await db.query<{ agera5: Ranges; power: Ranges; unrecorded: Ranges }>(
		`WITH d AS (
			SELECT s.feed_days * coalesce(s.feed_agera5_days, '{}') AS agera5,
				s.feed_days * coalesce(s.feed_power_days, '{}') AS power,
				s.feed_days - coalesce(s.feed_agera5_days, '{}') - coalesce(s.feed_power_days, '{}') AS unrecorded
			 FROM time_series s JOIN data_feed f ON f.project_id = s.project_id AND f.id = s.feed_id
			 WHERE s.id = $1 AND f.source = 'agera5_et0'
		)
		SELECT (SELECT array_agg(ARRAY[lower(r)::text, (upper(r) - 1)::text] ORDER BY lower(r)) FROM unnest(d.agera5) r) AS agera5,
			(SELECT array_agg(ARRAY[lower(r)::text, (upper(r) - 1)::text] ORDER BY lower(r)) FROM unnest(d.power) r) AS power,
			(SELECT array_agg(ARRAY[lower(r)::text, (upper(r) - 1)::text] ORDER BY lower(r)) FROM unnest(d.unrecorded) r) AS unrecorded
		 FROM d`,
		[seriesId]
	);
	const r = rows[0];
	if (!r) return null;
	return { agera5: r.agera5 ?? [], power: r.power ?? [], unrecorded: r.unrecorded ?? [] };
}

/**
 * Run the live model and persist it, all in the caller's transaction.
 * Returns the new run id. The job worker's re-run uses this
 * (jobs/handlers/rerun.ts): a job's writes commit with its `done`
 * (jobs/registry.ts), and the worker's connection serves no request. A
 * request uses runLiveModel, which holds no connection while the engine runs.
 */
export async function executeRun(
	db: Db,
	projectId: string,
	label: string | ((input: ModelInput) => string),
	trigger: RunTrigger = 'manual'
): Promise<{ id: string; output: ModelOutput }> {
	const plan = await prepareRun(db, projectId, label, trigger);
	return storeRun(db, plan, computeRun(plan));
}

/**
 * A model run in two transactions with the engine between them, so no pooled
 * connection (nor any lock or snapshot) is held while it computes
 * (docs/architecture.md § A model run):
 *
 * 1. `prepare`, as `userId` in a READ ONLY REPEATABLE READ transaction: check
 *    the caller may run it and read the plan, from one consistent snapshot;
 * 2. the engine (`compute`), with no transaction open;
 * 3. `commit`, as `userId` in a new transaction: check again that the caller
 *    may run it (a user removed from the project while the engine ran writes
 *    nothing; RLS would refuse the insert anyway, this answers 403/404
 *    first), then store the run and whatever follows (trim, read back).
 *
 * The plan read in 1 is what 3 stores (settings, model, input series), so
 * the run's results always match its stored inputs. The live project may
 * change in between: the run is then a run of the project as it stood when
 * it was read, exactly as reproducible, and "what changed since this run"
 * shows the edit, as it would an edit made a moment after the run. It is not
 * redone: under a steady stream of feed writes a redo could go on for ever,
 * and the new data queues its own re-run anyway. (One transaction had the
 * same gap: nothing locked the inputs, and under READ COMMITTED each of its
 * reads could see a different moment.) A scenario run's commit refuses if
 * the scenario itself changed (scenarios/execute.ts runScenario).
 */
export async function runOutsideTransaction<P extends { run: RunPlan }, T>(
	userId: string,
	prepare: (db: Db) => Promise<P>,
	commit: (db: Db, prepared: P, output: ModelOutput) => Promise<T>,
	compute: ComputeRun = computeRun
): Promise<T> {
	const prepared = await withUser(userId, prepare, { readOnly: true });
	const output = await compute(prepared.run);
	return withUser(userId, (db) => commit(db, prepared, output));
}

/**
 * POST /projects/:id/runs and an import's run: the live model as `userId`,
 * who must be an editor when it is read and again when it is stored
 * (runOutsideTransaction). `then` runs in the storing transaction, after the
 * run is written (the route trims and reads the run back there).
 */
export function runLiveModel<T>(
	userId: string,
	projectId: string,
	label: string,
	trigger: RunTrigger,
	then: (db: Db, run: { id: string; output: ModelOutput }) => Promise<T>,
	compute?: ComputeRun
): Promise<T> {
	return runOutsideTransaction(
		userId,
		async (db) => {
			await requireRole(db, projectId, 'editor');
			return { run: await prepareRun(db, projectId, label, trigger) };
		},
		async (db, { run }, output) => {
			await requireRole(db, projectId, 'editor');
			return then(db, await storeRun(db, run, output));
		},
		compute
	);
}

/**
 * Engine problems (bad inputs, missing series) are the user's to fix: a
 * failed run answers 400 with the engine's message. An ApiError, or a
 * database error (it carries a SQLSTATE `code`; its text never reaches a
 * response), passes through unchanged. For a run route's `.catch`.
 */
export function runFailure(err: Error): never {
	if (err instanceof ApiError || (err as { code?: string }).code) throw err;
	throw new ApiError(400, `model run failed: ${err.message}`);
}

/**
 * The reference ET products a run owes credits for: from the feed's days the
 * run read (a run of the live model), or its base run's when the scenario's
 * run read the series on some day too.
 */
export function runEt0Products(plan: Pick<RunPlan, 'et0Feed' | 'et0Products'>, info: ModelOutput['summary']['et0Daily']): CreditedEt0Product[] {
	if (plan.et0Feed) return et0ProductsRead(plan.et0Feed, info);
	return info?.used && info.dailyDays > 0 ? [...(plan.et0Products ?? [])] : [];
}

/**
 * Persist a computed run, its outputs and its stored inputs, in the caller's
 * transaction: the one save path, for the live model (executeRun,
 * runLiveModel) and a scenario applied to its base run's input (`scenario`
 * set, scenarios/execute.ts runScenario). Doesn't trim; the caller does.
 *
 * The run's input series are stored too (021_series_blob.sql): each kind's
 * values go to `series_blob` under their SHA-256 (only if the project doesn't
 * hold those exact values already) and `run_input_series` records which blob
 * and start date the run used, so loadRunInput can rebuild the exact input
 * later, whatever happens to the live series, and (for a run of the live
 * model, `plan.seriesIds`) which series it was read from: a manual run's is
 * what the ingest hold takes as a person's accepted values
 * (056_accepted_series, series/hold.ts). Last, the run is stamped
 * (runs/stamp.ts, 077): sign-off and an application's decision take only a
 * run whose stamp still matches its rows.
 */
export async function storeRun(db: Db, plan: RunPlan, output: ModelOutput): Promise<{ id: string; output: ModelOutput }> {
	const { projectId, label, input, scenario, trigger } = plan;
	const opts = { privateLabel: plan.privateLabel };
	const hashes = Object.fromEntries(Object.entries(input.series).map(([k, v]) => [k, seriesHash(v.values)])) as Record<string, string>;
	const et0Products = runEt0Products(plan, output.summary.et0Daily);
	const snapshot = {
		// The fit record as it stands for these parameters (edits since the
		// fit marked), so the run shows which fit and validation produced them.
		settings: { ...input.settings, fitRecord: resolveFitRecord(input.settings) },
		model: input.model,
		// The values themselves are in series_blob (below), keyed by this hash;
		// the hash also lets "what changed" catch values corrected within the
		// same dates (compare.ts diffSeries).
		series: Object.fromEntries(
			Object.entries(input.series).map(([k, v]) => [
				k,
				{
					startDate: v.startDate,
					length: v.values.length,
					valuesSha256: hashes[k]!,
					// Absent when the input didn't know it (a scenario rerun of a run from before 032).
					...(v.provenance !== undefined ? { provenance: v.provenance } : {}),
					...(v.origin !== undefined ? { origin: v.origin } : {}),
					...(typeof v.seriesId === 'string' ? { seriesId: v.seriesId } : {})
				} satisfies SnapshotSeries
			])
		),
		...(scenario ? { scenario } : {}),
		// A forecast run: where its forecast rain came from (the report credits CHIRPS-GEFS only on 'chirps_gefs').
		...(plan.forecastRainSource ? { forecastRainSource: plan.forecastRainSource } : {}),
		// …and whether any of its forecast days held ECMWF's values: the credit's flag, not the model's.
		...(plan.forecastRainEcmwf ? { forecastRainEcmwf: true } : {}),
		// …and which reference ET products GR4J read on some run day (issue #604 R5-E): the credits' record, not the model's.
		...(et0Products.length ? { et0Products } : {}),
		// The CHIRPS series the run read and the others (engine ≥ 1.90.0, issue #561): its warning reads them, so a reproduction needs them.
		...(input.seriesChoice ? { seriesChoice: input.seriesChoice } : {}),
		// The rainfall stations' names and details (engine ≥ 1.91.0, issue #553): the forcing reads their MAPs, so a reproduction needs them.
		...(input.stations ? { stations: input.stations } : {}),
		// The units whose area is from an earlier map outline (issue #646 F6): its warning reads them, so a reproduction needs them.
		...(input.mapAreas?.length ? { mapAreas: input.mapAreas } : {})
	};
	// The id is made here, not RETURNING'd: RETURNING needs the new row to pass
	// a SELECT policy, and a contributor running their application reads no
	// run row (046_contributor_runs).
	const runId = randomUUID();
	await db.query(
		`INSERT INTO model_run (id, project_id, created_by, label, engine_version, start_date, end_date, inputs, summary, scenario_id, trigger)
		 VALUES ($1, $2, app_current_user_id(), $3, $4, $5, $6, $7, $8, $9, $10)`,
		[runId, projectId, label, output.engineVersion, output.startDate, output.endDate, JSON.stringify(snapshot), JSON.stringify(output.summary), scenario?.id ?? null, trigger]
	);
	// The inputs before the series: the database checks a series' DWS mark against the run's input of that kind
	// (235_round6_security.sql run_series_published_mark), and strips one it can't trace to a DWS feed.
	await storeRunInputs(db, projectId, runId, input.series, hashes, plan.seriesIds ?? {});
	// A published DWS gauge record's series carries who published it (#523 G8, 232): the policies show it at any holder count.
	const published = publishedRecordMeta(output.series, plan.publishedRecords);
	// Batch the per-series inserts to keep round-trips low (432 series for a client-sized run). Each array goes
	// in binary, not as text (db/float8Array.ts: ~95 MB of number text cost seconds both ends), and the next
	// batch is built while the database takes this one.
	const BATCH = 25;
	const sent: SeriesHashes = { nodeIds: [], keys: [], sha256: [], probes: [] };
	// The drift guard's probes (stampRun): the first constant series and the first sent one.
	let probeConstant = -1;
	let probeSent = -1;
	// A constant series' hash, by value and length: a run's are mostly zeros of one length.
	const constantSha = new Map<string, string>();
	const sha256Of = (values: Buffer) => createHash('sha256').update(values).digest('hex');
	const batch = (chunk: ModelOutput['series']) => {
		const params: unknown[] = [runId, projectId];
		const $ = (v: unknown) => `$${params.push(v)}`;
		const rows = chunk.map((s) => {
			const mark = s.nodeId === null ? published.get(s.key) : undefined;
			const row = `($1, $2, ${$(s.nodeId)}::uuid, ${$(s.key)}, ${$(JSON.stringify({ label: s.label, unit: s.unit, ...mark }))}::jsonb`;
			// What stampRun signs: the bytes sent are array_send's of the stored array (app_run_signing_digest, 304).
			sent.nodeIds.push(s.nodeId);
			sent.keys.push(s.key);
			const c = constantValue(s.values);
			if (c !== null) {
				// Built in the server, the same array (db/float8Array.ts constantValue): nothing to send.
				const k = `${c}:${s.values.length}`;
				let sha = constantSha.get(k);
				if (sha === undefined) constantSha.set(k, (sha = sha256Of(float8ArrayParam(s.values))));
				sent.sha256.push(sha);
				if (probeConstant < 0) probeConstant = sent.sha256.length - 1;
				return `${row}, array_fill(${$(c)}::float8, ARRAY[${$(s.values.length)}::int]))`;
			}
			const values = float8ArrayParam(s.values);
			sent.sha256.push(sha256Of(values));
			if (probeSent < 0) probeSent = sent.sha256.length - 1;
			return `${row}, ${$(values)}::float8[])`;
		});
		return { text: `INSERT INTO run_series (run_id, project_id, node_id, key, meta, "values") VALUES ${rows.join(', ')}`, params };
	};
	let inFlight: Promise<unknown> | null = null;
	for (let i = 0; i < output.series.length; i += BATCH) {
		const next = batch(output.series.slice(i, i + BATCH));
		// One statement at a time on the connection; building `next` overlapped the last one.
		await inFlight;
		inFlight = db.query(next.text, next.params);
	}
	await inFlight;
	// Last of the run's rows: sign what was stored (077_run_stamp, runs/stamp.ts),
	// so a run written past this path (a direct insert as water_app) is told apart.
	sent.probes = [probeConstant, probeSent].filter((i) => i >= 0);
	await stampRun(db, runId, sent);
	// Every way a run is made (POST /runs, the rerun job, an import's run, a scenario run) comes through here.
	await recordAudit(db, projectId, 'run.created', {
		runId,
		// A draft application's run (045_contributor_scope): its label, the
		// application's name by default, stays out of the project's log, which
		// every viewer reads.
		...(opts.privateLabel ? { application: true } : { label }),
		engineVersion: output.engineVersion,
		startDate: output.startDate,
		endDate: output.endDate,
		...(scenario ? { scenarioId: scenario.id } : {}),
		...(trigger !== 'manual' ? { trigger } : {})
	});
	logSelfCheckFailure(projectId, runId, output);
	return { id: runId, output };
}

/**
 * Write a new run's input series: each distinct content once per project
 * (series_blob), then the run's references to it (run_input_series). Last
 * in storeRun, so the project's run lock (taken here, held to commit, the
 * one trimRuns takes next anyway) covers as little of the run as it can.
 */
async function storeRunInputs(
	db: Db,
	projectId: string,
	runId: string,
	series: ModelInput['series'],
	hashes: Record<string, string>,
	seriesIds: InputSeriesIds
): Promise<void> {
	const kinds = Object.keys(series) as SeriesKind[];
	if (kinds.length === 0) return;
	await lockProjectRuns(db, projectId);
	// Most runs reuse every series of the run before, so ship only new values.
	const { rows: held } = await db.query<{ sha256: string }>(`SELECT sha256 FROM series_blob WHERE project_id = $1 AND sha256 = ANY($2::text[])`, [
		projectId,
		[...new Set(Object.values(hashes))]
	]);
	const have = new Set(held.map((r) => r.sha256));
	for (const kind of kinds) {
		const sha = hashes[kind]!;
		if (have.has(sha)) continue;
		have.add(sha);
		// The database keys the blob itself, by the SHA-256 of this very text
		// (seriesDigest, which seriesHash hashes), so no caller can plant other
		// values under a hash a later run uses (074_series_blob_digest).
		const { rows } = await db.query<{ sha: string }>('SELECT app_store_series_blob($1, $2) AS sha', [projectId, seriesDigest(series[kind]!.values)]);
		if (rows[0]!.sha !== sha) throw new Error(`stored run input ${kind} under ${rows[0]!.sha}, expected ${sha}`);
	}
	await db.query(
		`INSERT INTO run_input_series (run_id, project_id, kind, start_date, sha256, series_id)
		 SELECT $1, $2, k, d, h, s FROM unnest($3::text[], $4::date[], $5::text[], $6::uuid[]) AS t(k, d, h, s)`,
		[runId, projectId, kinds, kinds.map((k) => series[k]!.startDate), kinds.map((k) => hashes[k]!), kinds.map((k) => seriesIds[k] ?? null)]
	);
}

/** Why a run's input can't be rebuilt (loadRunInput). */
export type RunInputProblem =
	/** No such run, or not one the user can see. */
	| 'not_found'
	/** Saved before runs stored their input series (021_series_blob.sql): only hashes were kept. */
	| 'not_reproducible'
	/** The stored input disagrees with the run's own snapshot (a missing kind, a start, length or hash mismatch). */
	| 'inconsistent';

export class RunInputError extends Error {
	constructor(
		readonly problem: RunInputProblem,
		message: string
	) {
		super(message);
		this.name = 'RunInputError';
	}
}

/**
 * The exact ModelInput a run used, rebuilt from its snapshot
 * (`model_run.inputs`: settings and model) and its stored input series
 * (`run_input_series` → `series_blob`), so `runModel(await loadRunInput(db,
 * id))` recomputes the run whatever has happened to the live project since.
 * The settings are the snapshot's, with the fit record as the run resolved it
 * (provenance only; the engine never reads it).
 *
 * Runs under the caller's RLS: a run the user can't see is `not_found`, and
 * its blobs are unreadable. Throws RunInputError:
 * - `not_found`: no such run visible to the user;
 * - `not_reproducible`: a run saved before stored inputs (migration 021), which
 *   kept only hashes of its series;
 * - `inconsistent`: a stored series doesn't match the snapshot's start date,
 *   length or SHA-256 (each blob is re-hashed on the way out), or a kind is
 *   missing on either side. Should never happen; if it does the run must not
 *   be presented as reproduced.
 */
export async function loadRunInput(db: Db, runId: string): Promise<ModelInput> {
	const { rows: run } = await db.query<StoredRun>(
		'SELECT created_at, inputs, (SELECT p.time_zone FROM project p WHERE p.id = model_run.project_id) AS time_zone FROM model_run WHERE id = $1',
		[runId]
	);
	if (!run[0]) throw new RunInputError('not_found', 'run not found');
	const { rows: refs } = await db.query<StoredRef>(
		`SELECT i.kind, i.start_date, i.sha256, b."values"
		 FROM run_input_series i LEFT JOIN series_blob b ON b.project_id = i.project_id AND b.sha256 = i.sha256
		 WHERE i.run_id = $1`,
		[runId]
	);
	return rebuildRunInput(run[0], refs);
}

/**
 * loadRunInput for a **published** run of the project, read past RLS through
 * app_published_run_input / app_published_run_series (045_contributor_scope):
 * how the server rebuilds the baseline an application applies to, though a
 * contributor can't read the run's row. Answers a contributor or above; a run
 * no publication of the project names (current or in the history) is
 * `not_found`. The same checks as loadRunInput. The input is for the server
 * only: never return it to a contributor (scenarios/applicant.ts projects
 * what they may see of it).
 */
export async function loadPublishedRunInput(db: Db, projectId: string, runId: string): Promise<{ input: ModelInput; trigger: RunTrigger }> {
	const { rows: run } = await db.query<StoredRun & { trigger: RunTrigger }>(
		'SELECT created_at, inputs, "trigger", (SELECT p.time_zone FROM project p WHERE p.id = $1) AS time_zone FROM app_published_run_input($1, $2)',
		[projectId, runId]
	);
	if (!run[0]) throw new RunInputError('not_found', 'run not found');
	const { rows: refs } = await db.query<StoredRef>('SELECT kind, start_date, sha256, "values" FROM app_published_run_series($1, $2)', [projectId, runId]);
	return { input: rebuildRunInput(run[0], refs), trigger: run[0].trigger };
}

interface StoredRun {
	created_at: Date;
	/** The project's (058): the run's date in a message is the day there. */
	time_zone: string | null;
	inputs: {
		settings: ModelInput['settings'];
		model: ModelInput['model'];
		series?: Record<string, SnapshotSeries>;
		forecastRainSource?: ForecastRainSource;
		seriesChoice?: SeriesChoice | null;
		stations?: RainStationInputs | null;
		mapAreas?: MapAreaEntry[] | null;
	};
}
interface StoredRef {
	kind: string;
	start_date: string;
	sha256: string;
	values: (number | null)[] | null;
}

/** A run's input from its snapshot and its stored series, checked against each other (loadRunInput's rules). */
function rebuildRunInput(r: StoredRun, refs: StoredRef[]): ModelInput {
	const snap = r.inputs.series ?? {};
	const kinds = Object.keys(snap);
	if (refs.length === 0 && kinds.length > 0) {
		throw new RunInputError(
			'not_reproducible',
			`this run is not reproducible from stored inputs: it was made on ${localDate(r.created_at, r.time_zone ?? DEFAULT_TIME_ZONE)}, before runs stored their input series (only hashes of them were kept)`
		);
	}
	const byKind = new Map(refs.map((x) => [x.kind, x]));
	const series: Partial<Record<SeriesKind, DailySeries>> = {};
	for (const kind of kinds) {
		const want = snap[kind]!;
		const got = byKind.get(kind);
		const bad = (why: string) => new RunInputError('inconsistent', `the stored ${kind} series of this run ${why}`);
		if (!got || got.values === null) throw bad('is missing');
		if (got.start_date !== want.startDate) throw bad(`starts on ${got.start_date}, not ${want.startDate} as the run recorded`);
		if (got.values.length !== want.length) throw bad(`has ${got.values.length} days, not ${want.length} as the run recorded`);
		if (got.sha256 !== want.valuesSha256 || seriesHash(got.values) !== got.sha256) throw bad('fails its SHA-256 check');
		series[kind as SeriesKind] = {
			startDate: got.start_date,
			values: got.values,
			...(want.provenance !== undefined ? { provenance: want.provenance } : {}),
			...(want.origin !== undefined ? { origin: want.origin } : {}),
			// The series it was read from (engine ≥ 1.102.0): settings.flowMissing and the like name it, so a re-run applies them as the run did.
			...(typeof want.seriesId === 'string' ? { seriesId: want.seriesId } : {})
		};
	}
	const extra = refs.find((x) => !(x.kind in snap));
	if (extra) throw new RunInputError('inconsistent', `the run stored a ${extra.kind} series its snapshot doesn't list`);
	// A forecast run's rain source, which the engine reads (engine ≥ 1.85.0, per-unit rain on CHIRPS-GEFS days).
	const source = r.inputs.forecastRainSource;
	// The CHIRPS series it read and the others (engine ≥ 1.90.0, issue #561), which its warning reads.
	const choice = r.inputs.seriesChoice;
	// The rainfall stations' details (engine ≥ 1.91.0, issue #553), which the station forcing reads.
	const stations = r.inputs.stations;
	return {
		settings: r.inputs.settings,
		model: r.inputs.model,
		series,
		...(forecastRainSourceOf(source) ? { forecastRainSource: forecastRainSourceOf(source)! } : {}),
		...(choice ? { seriesChoice: choice } : {}),
		...(stations ? { stations } : {}),
		// The units whose area is from an earlier map outline (issue #646 F6), which its warning reads.
		...(Array.isArray(r.inputs.mapAreas) ? { mapAreas: r.inputs.mapAreas } : {})
	};
}
