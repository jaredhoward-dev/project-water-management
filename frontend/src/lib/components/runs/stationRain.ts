// Runs & results → Rain for each unit, its rainfall stations (issue #553,
// docs/ui.md § Runs & results, docs/model.md §2.4i): which station forced the
// catchment and each land unit, both MAPs and the ratio, the days by source,
// and each station's CHIRPS pairing, as summary.stations reports them (engine
// ≥ 1.91.0). Read defensively: a run from before it has none. The report's
// inputs (report/inputs.ts) word them with the same helpers.
import { AREAL_RAIN_FACTOR_MAX, AREAL_RAIN_FACTOR_MIN, type RainStationSummary, type StationAreaForcing, type StationPairingFit } from '@water-management/engine';
import { fmtNum } from '#lib/format/number.js';

export type StationsResult = RainStationSummary;

/** summary.stations when the run has it (engine ≥ 1.91.0, settings.rainStations assigned an area); null otherwise. */
export function stationsOf(summary: unknown): StationsResult | null {
	// A stored summary is JSON from whichever engine made the run: checked, not trusted to the type.
	const s = (summary as { stations?: unknown } | null | undefined)?.stations as Partial<StationsResult> | null | undefined;
	if (!s || typeof s !== 'object' || !Array.isArray(s.units) || !Array.isArray(s.pairings)) return null;
	if (!s.catchment && !s.units.length) return null;
	return s as StationsResult;
}

/** The catchment first, then the units in the run's farm order (summary.farms); a unit it doesn't name goes last. */
export function stationAreas(s: Pick<StationsResult, 'catchment' | 'units'>, order: readonly string[] = []): StationAreaForcing[] {
	const at = new Map(order.map((id, i) => [id, i]));
	const units = s.units
		.map((u, i) => ({ u, i: at.get(u.nodeId ?? '') ?? order.length + i }))
		.sort((a, b) => a.i - b.i)
		.map((x) => x.u);
	return s.catchment ? [s.catchment, ...units] : units;
}

/** "× 1.16 (863 ÷ 745 mm)", "× 1, not scaled to MAP", or "× 1, no MAP for the unit" (a missing MAP leaves the station's rain as it is). */
export function ratioText(a: Pick<StationAreaForcing, 'ratio' | 'ownRatio' | 'scaleToMap' | 'areaMapMm' | 'stationMapMm' | 'nodeId'>): string {
	if (!a.scaleToMap) return '× 1, not scaled to MAP';
	if (a.ownRatio === null || a.areaMapMm === null || a.stationMapMm === null) {
		const missing = a.stationMapMm === null ? 'the station' : a.nodeId === null ? 'the catchment' : 'the unit';
		return `× 1, no MAP for ${missing}`;
	}
	return `× ${fmtNum(a.ratio, 2, true)} (${fmtNum(a.areaMapMm)} ÷ ${fmtNum(a.stationMapMm)} mm)`;
}

/**
 * Which CHIRPS a pairing corrected: since engine 1.105.0 (issue #612) the area's own, a unit's or the catchment's;
 * before, the CHIRPS at the station (its own cell, or the CHIRPS of the unit it stands in).
 */
export function chirpsAtText(p: Pick<StationPairingFit, 'chirpsAt'>): string {
	if ('catchment' in p.chirpsAt) return 'the catchment’s CHIRPS';
	return 'unitId' in p.chirpsAt ? `the CHIRPS of ${p.chirpsAt.unitName || p.chirpsAt.unitId}` : 'its own CHIRPS cell';
}

/**
 * An area's patching priority as the run read it (issue #612), in words: "Ridge × 2.00 (40 days), then CHIRPS
 * (12 days)"; "nothing" for an empty one. Null for the corrected CHIRPS alone (the default) and for a run from before.
 */
export function patchText(a: Pick<StationAreaForcing, 'patches'>): string | null {
	const p = a.patches;
	if (!p || (p.length === 1 && p[0]!.source === 'chirps')) return null;
	if (!p.length) return 'nothing';
	const days = (n: number) => (n === 1 ? '1 day' : `${fmtNum(n)} days`);
	return p
		.map((x) => (x.source === 'chirps' ? `CHIRPS (${days(x.days)})` : x.skipped ? `${x.stationName} (skipped: ${x.skipped})` : `${x.stationName} × ${fmtNum(x.ratio, 2, true)} (${days(x.days)})`))
		.join(', then ');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A pairing's 12 factors in words ("Jan 1.20, Feb 1, …"), or why it was refused. */
export function pairingFactorsText(p: Pick<StationPairingFit, 'refused' | 'months' | 'levelled'>): string {
	if (p.refused !== null) return `refused: ${p.refused}`;
	// A pairing too short to fit (engine ≥ 1.124.0): one factor in every month, the MAP level.
	if (p.levelled) return `levelled to MAP: × ${fmtNum(p.levelled.factor, 3, true)} every month (${fmtNum(p.levelled.levelMm, 0)} ÷ ${fmtNum(p.levelled.chirpsMeanMm, 0)} mm)`;
	return p.months.map((m) => `${MONTHS[m.month - 1]} ${fmtNum(m.factor, 2, true)}`).join(', ');
}

/**
 * "1995-01-01 to 2020-12-31; 26 complete years (accumulations counted)", or "–" without a shared day. The dates are
 * the fit's first and last shared day, with the §2.4d accumulation windows left out; the complete years are counted
 * with those windows' days read (engine ≥ 1.96.0, model.md §2.4i), so they may cover a year the dates don't, and the
 * two are not written as one period.
 */
export function pairingPeriodText(p: Pick<StationPairingFit, 'fitFrom' | 'fitTo' | 'commonYears' | 'levelled'>): string {
	// A pairing too short to fit (engine ≥ 1.124.0): its shared days fed no fit.
	if (p.levelled?.chosen) return 'not fitted: levelled to the MAP by choice';
	if (p.levelled) return `not fitted: ${p.commonYears === 1 ? '1 complete year' : `${fmtNum(p.commonYears)} complete years`} in common, too few`;
	if (!p.fitFrom || !p.fitTo) return '–';
	return `${p.fitFrom} to ${p.fitTo}; ${p.commonYears === 1 ? '1 complete year' : `${fmtNum(p.commonYears)} complete years`} (accumulations counted)`;
}

/** The name of the station whose pairing corrects an area's CHIRPS, or null when none does. */
export function correctedByName(s: Pick<StationsResult, 'pairings'>, a: Pick<StationAreaForcing, 'correctedBy'>): string | null {
	if (a.correctedBy === null) return null;
	return s.pairings.find((p) => p.stationId === a.correctedBy)?.stationName ?? a.correctedBy;
}

/** "the units’ area-weighted mean" or "entered", for the catchment MAP's line. */
export function catchmentMapText(s: Pick<StationsResult, 'catchmentMapMm' | 'catchmentMapFromUnits'>): string | null {
	if (s.catchmentMapMm === null) return null;
	return `${fmtNum(s.catchmentMapMm)} mm (${s.catchmentMapFromUnits ? 'the units’ area-weighted mean' : 'entered'})`;
}

/**
 * What the hydrologist should look at, in words: refused pairings, a ratio
 * held at its bound, an area whose ratio is 1 for want of a MAP, and an area
 * whose gap days had no corrected CHIRPS (they fell to the next fallback).
 */
export function stationNotes(s: Pick<StationsResult, 'pairings' | 'catchment' | 'units'>): string[] {
	const out: string[] = [];
	for (const p of s.pairings) {
		const area = p.areaId === null ? 'the catchment' : p.areaName;
		if (p.refused !== null)
			out.push(
				p.areaName
					? `${p.stationName}: its CHIRPS pairing for ${area} was refused (${p.refused}${p.notLevelled ? `; its CHIRPS can’t be levelled to the MAP instead: ${p.notLevelled}` : ''}), so its CHIRPS doesn’t patch that area’s gaps.`
					: `${p.stationName}: its CHIRPS pairing was refused (${p.refused}), so the areas it corrects fill their gaps from the next fallback.`
			);
		else if (p.levelled)
			out.push(
				p.levelled.chosen
					? `${p.stationName}: ${area}’s CHIRPS is levelled to the MAP (× ${fmtNum(p.levelled.factor, 3, true)} every month) as its rain settings choose (Level CHIRPS to the MAP only), not bias-corrected month by month.`
					: `${p.stationName}: its CHIRPS pairing for ${area} couldn’t be fitted (${p.levelled.why}), so ${area}’s CHIRPS is levelled to the MAP instead (× ${fmtNum(p.levelled.factor, 3, true)} every month), not bias-corrected month by month.`
			);
		else if (p.notLevelled)
			// Level to the MAP only was ticked but nothing to level to (engine ≥ 1.125.0): the monthly fit ran instead.
			out.push(`${p.stationName}: ${area} is set to level its CHIRPS to the MAP only, but it can’t be levelled (${p.notLevelled}), so it is bias-corrected month by month.`);
	}
	for (const a of stationAreas(s)) {
		if (a.clamped) out.push(`${a.name}: the MAP ratio ${fmtNum(a.ownRatio, 2, true)} was held at the ${AREAL_RAIN_FACTOR_MIN}–${AREAL_RAIN_FACTOR_MAX} bound; check its MAP and ${a.stationName}’s.`);
		else if (a.scaleToMap && a.ownRatio === null) out.push(`${a.name}: ${ratioText(a).slice(5)}, so ${a.stationName}’s rain is used as recorded.`);
		// A patch station that filled none of the main station's gaps (issue #612).
		for (const p of a.patches ?? [])
			if (p.source === 'station' && !p.skipped && p.fills === 0 && p.gapDays > 0) out.push(`${a.name}: the patch station ${p.stationName} has no reading on any of ${a.stationName}’s gap days, so it fills none.`);
		if (a.correctedBy === null && a.days.fallback > 0)
			out.push(`${a.name}: no CHIRPS pairing corrects its gaps, so ${a.days.fallback === 1 ? '1 day comes' : `${fmtNum(a.days.fallback)} days come`} from the next fallback (${a.nodeId === null ? 'the forecast rain' : 'the catchment rain'}).`);
	}
	return out;
}
