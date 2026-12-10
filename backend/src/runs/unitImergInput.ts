// A land unit's IMERG, read into a run's input (engine ≥ 1.126.0, issue #1007,
// settings.unitRain.satelliteUnits, docs/model.md §2.4h *A unit's satellite
// rain*, docs/architecture.md § Our copy of the rain data).
//
// IMERG reaches a unit as its CHIRPS does: through the shared cell cache,
// over the cells of the CHIRPS feed that writes the unit's own CHIRPS (the
// first `rain_chirps_mm` at the unit by name, the series a run reads there),
// each 0.05° cell taking the 0.1° cell that holds it, with its own weight
// (feeds/fromMirror.ts readProductSeries), so it is the same area's weighted
// mean as the CHIRPS it stands in for. A day takes IMERG Final when the cache
// holds it for every cell, else IMERG Late when the cache holds that, else
// none (a gap, never 0 mm): never a mix of the two within a day. Filling the
// cache is the unit feed's fetch's (feeds/gapRainFill.ts fillUnitImerg); a
// run only reads. Not a stored series: the run's input snapshot keeps it
// (series_id null), as the gap-filling products'.
import { fromEpochDay, toEpochDay } from '@water-management/engine/calendar';
import { resolveUnitRain, unitImergSeriesKey, type DailySeries } from '@water-management/engine';
import type { Db } from '../db/tx.js';
import { gridCells, type GridConfig, type WeightedCell } from '../feeds/config.js';
import { productVersions, readProductSeries } from '../feeds/fromMirror.js';
import { fillState, type GapFillState } from '../feeds/gapRainView.js';

/** The first day each IMERG product's cache can hold (252, 437 mirror_product_first_day). */
export const UNIT_IMERG_FIRST_DAY = { imerg_final: '1998-01-01', imerg_late: '2000-06-01' } as const;

/** The product label a run's input snapshot records (provenance only; the engine reads the key). */
export const unitImergProvenance = (finalVersions: readonly string[], lateVersions: readonly string[]) => ({
	product: 'IMERG (Final, else Late)',
	version: [...finalVersions.map((v) => `Final ${v}`), ...lateVersions.map((v) => `Late ${v}`)].join(', ') || 'none'
});

/**
 * For each of `unitIds`, the CHIRPS feed that writes the unit's own CHIRPS a run reads (its first `rain_chirps_mm`
 * by name), with its cells. A unit whose CHIRPS isn't written by a CHIRPS feed (an upload) is left out.
 */
export async function unitImergFeeds(db: Db, projectId: string, unitIds: readonly string[]): Promise<Map<string, { feedId: string; cells: WeightedCell[] }>> {
	const out = new Map<string, { feedId: string; cells: WeightedCell[] }>();
	if (!unitIds.length) return out;
	const { rows } = await db.query<{ unit: string; id: string | null; config: GridConfig | null }>(
		`SELECT DISTINCT ON (t.site_node_id) t.site_node_id::text AS unit, f.id, f.config
		 FROM time_series t LEFT JOIN data_feed f ON f.project_id = t.project_id AND f.id = t.feed_id AND f.source = 'chirps'
		 WHERE t.project_id = $1 AND t.kind = 'rain_chirps_mm' AND t.site_node_id::text = ANY($2::text[])
		 ORDER BY t.site_node_id, t.name COLLATE "C"`,
		[projectId, unitIds]
	);
	for (const r of rows) if (r.id && r.config) out.set(r.unit, { feedId: r.id, cells: gridCells(r.config) });
	return out;
}

/** The distinct versions of `versions` on the days `values` has a value from them, sorted. */
const usedVersions = (values: readonly (number | null)[], versions: readonly (string | null)[]) =>
	[...new Set(values.flatMap((v, i) => (v !== null && versions[i] ? [versions[i]!] : [])))].sort();

/**
 * A unit's IMERG over `cells` from the cache: Final where the cache holds the day, else Late, through `today`,
 * leading and trailing blank days dropped. Null when the cache holds none of either.
 */
export async function unitImergSeries(db: Db, cells: readonly WeightedCell[], today: string): Promise<DailySeries | null> {
	const start = UNIT_IMERG_FIRST_DAY.imerg_final;
	if (today < start) return null;
	const window = { start, end: today };
	const final = await readProductSeries(db, 'imerg_final', cells, window);
	const late = await readProductSeries(db, 'imerg_late', cells, { start: UNIT_IMERG_FIRST_DAY.imerg_late, end: today });
	// Both answers start on their window's first day and drop their trailing blank days (seriesFromCache).
	const lateOff = toEpochDay(late.startDate) - toEpochDay(final.startDate);
	const n = toEpochDay(today) - toEpochDay(start) + 1;
	const fromFinal = new Array<number | null>(n).fill(null);
	const fromLate = new Array<number | null>(n).fill(null);
	const values = new Array<number | null>(n).fill(null);
	for (let i = 0; i < n; i++) {
		const f = final.values[i] ?? null;
		if (f !== null) {
			values[i] = fromFinal[i] = f;
			continue;
		}
		const l = i - lateOff >= 0 ? (late.values[i - lateOff] ?? null) : null;
		if (l !== null) values[i] = fromLate[i] = l;
	}
	let a = 0;
	while (a < n && values[a] === null) a++;
	if (a === n) return null;
	let b = n - 1;
	while (values[b] === null) b--;
	const finalVersions = usedVersions(fromFinal, await productVersions(db, 'imerg_final', window));
	const lateVersions = usedVersions(fromLate.slice(Math.max(0, lateOff)), await productVersions(db, 'imerg_late', { start: late.startDate, end: today }));
	return { startDate: fromEpochDay(toEpochDay(start) + a), values: values.slice(a, b + 1), provenance: unitImergProvenance(finalVersions, lateVersions) };
}

/**
 * The run input series of every land unit whose satellite rain reads IMERG (settings.unitRain.satelliteUnits), keyed
 * unitImergSeriesKey. Null when no unit chose IMERG, so another project's input is as before. A unit without IMERG in
 * the cache (or without a CHIRPS feed) is left out, and the engine says so and runs it on its CHIRPS.
 */
export async function unitImergInputs(db: Db, projectId: string, settings: { unitRain?: unknown }, today = new Date().toISOString().slice(0, 10)): Promise<Record<string, DailySeries> | null> {
	const units = Object.keys(resolveUnitRain(settings.unitRain ?? null, []).satelliteUnits ?? {});
	if (!units.length) return null;
	const out: Record<string, DailySeries> = {};
	for (const [unit, feed] of await unitImergFeeds(db, projectId, units)) {
		const s = await unitImergSeries(db, feed.cells, today);
		if (s) out[unitImergSeriesKey(unit)] = s;
	}
	return out;
}

/** One land unit in GET …/feeds/unit-imerg (docs/api.md § Data feeds). */
export interface UnitImergView {
	nodeId: string;
	/** The CHIRPS feed whose cells its IMERG is read over. */
	feedId: string;
	/** Its IMERG as a run reads it (Final, else Late), or null while the cache holds none for its cells. */
	series: DailySeries | null;
	/** What that feed's latest fetch made of each product (last_meta.gapImergFinal / gapImergLate, 437); null before one. */
	fill: { final: GapFillState | null; late: GapFillState | null };
}

/**
 * Each land unit whose satellite rain reads IMERG, with its IMERG as a run would read it (the Data tab's preview, issue
 * #1007, docs/ui.md § Data): from the cell cache only, never the copy. A unit whose CHIRPS isn't written by a feed is
 * left out. Any signed-in session that can view the project.
 */
export async function unitImergView(db: Db, projectId: string, today = new Date().toISOString().slice(0, 10)): Promise<{ units: UnitImergView[] }> {
	const { rows } = await db.query<{ settings: { unitRain?: unknown } | null }>('SELECT settings FROM project WHERE id = $1', [projectId]);
	const chosen = Object.keys(resolveUnitRain(rows[0]?.settings?.unitRain ?? null, []).satelliteUnits ?? {});
	const feeds = await unitImergFeeds(db, projectId, chosen);
	const units: UnitImergView[] = [];
	for (const [nodeId, feed] of [...feeds].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
		const { rows: meta } = await db.query<{ final: unknown; late: unknown; at: string | null }>(
			`SELECT last_meta->'gapImergFinal' AS final, last_meta->'gapImergLate' AS late, to_char(last_attempt_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
			 FROM data_feed WHERE id = $1`,
			[feed.feedId]
		);
		const s = await unitImergSeries(db, feed.cells, today);
		units.push({
			nodeId,
			feedId: feed.feedId,
			series: s ? { startDate: s.startDate, values: s.values, ...(s.provenance ? { provenance: s.provenance } : {}) } : null,
			fill: { final: fillState(meta[0]?.final, meta[0]?.at ?? null), late: fillState(meta[0]?.late, meta[0]?.at ?? null) }
		});
	}
	return { units };
}
