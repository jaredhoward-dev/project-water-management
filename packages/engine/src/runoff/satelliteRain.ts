// A land unit's satellite rain (engine ≥ 1.126.0, issue #1007, docs/model.md
// §2.4h *A unit's satellite rain*). settings.unitRain.satelliteUnits chooses,
// per land unit, what stands in the place of its own CHIRPS
// (`rain_chirps_mm@<unit>`): IMERG alone, CHIRPS with its gaps from IMERG, or
// IMERG with its gaps from CHIRPS. A unit left out reads its CHIRPS, to the bit.
//
// Every reader of a unit's own CHIRPS asks unitSatelliteSeries for it (the
// forcing chain, its level to the MAP, a CHIRPS driver, a station's pairing
// and patching, the record checks that compare a gauge with it, the
// preview's lines), so the choice reaches all of them through one rule and
// nothing downstream has to know which product it is: the same station bias
// correction and level-to-MAP rules (§2.4h, §2.4i) apply to the chosen rain.
//
// The unit's IMERG is the input's `rain_imerg_mm@<unit>` (unitImergSeriesKey):
// IMERG Final where the copy holds the day, else IMERG Late, over the cells of
// the unit's CHIRPS feed (backend runs/unitImergInput.ts). A gap combination
// first brings the filling product to the main one's level, month by month,
// over the days both have (Σ main ÷ Σ filler, §2.4b's linear scaling with its
// 90-day / 50 mm minimum sample, the whole overlap's ratio for a month short
// of it, clamped 0.25–4): CHIRPS and IMERG don't sit at the same level (IMERG
// Final runs some 15 % below the gauge-merged monthly product in the study
// behind the issue), so a raw fill would step the record where a gap starts.
// The merged record then goes through the unit's own rules as one record.
//
// A choice with no IMERG in the input (the cell cache doesn't hold it yet, or
// the unit's CHIRPS isn't written by a feed) runs on the unit's CHIRPS, with a
// warning (satelliteWarnings). Pure: the merge is memoised on the two series
// objects, so the readers share one.
import { fromEpochDay, monthOfEpochDay, toEpochDay } from '../calendar';
import {
	AREAL_RAIN_FACTOR_MAX,
	AREAL_RAIN_FACTOR_MIN,
	unitImergSeriesKey,
	unitRainSeriesKey,
	UNIT_SATELLITE_LABEL,
	UNIT_SATELLITE_RAINS,
	type DailySeries,
	type ModelInput,
	type ProjectSettings,
	type UnitSatelliteRain,
	type UnitSatelliteSummary
} from '../project';
import { CHIRPS_FACTOR_MIN_DAYS, CHIRPS_FACTOR_MIN_MM } from '../rain';

const reading = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const clamp = (k: number) => Math.min(AREAL_RAIN_FACTOR_MAX, Math.max(AREAL_RAIN_FACTOR_MIN, k));

/** The unit's choice in the settings, or null for CHIRPS (none, or a value the engine doesn't know). */
export function unitSatelliteChoice(settings: Pick<ProjectSettings, 'unitRain'> | null | undefined, nodeId: string): UnitSatelliteRain | null {
	const c = settings?.unitRain?.satelliteUnits?.[nodeId];
	return (UNIT_SATELLITE_RAINS as readonly unknown[]).includes(c) ? (c as UnitSatelliteRain) : null;
}

/** What unitSatelliteSeries made of a unit's choice: the series every reader takes, and its summary. */
export interface UnitSatellite {
	series: DailySeries | undefined;
	summary: UnitSatelliteSummary;
}

const memo = new WeakMap<DailySeries, Map<string, { chirps: DailySeries | undefined; out: UnitSatellite }>>();

/** The first and last day a series has a reading (ISO), or nulls. */
function span(s: DailySeries | undefined): { from: string | null; to: string | null } {
	if (!s) return { from: null, to: null };
	let a = -1;
	let b = -1;
	for (let i = 0; i < s.values.length; i++) {
		if (!reading(s.values[i])) continue;
		if (a < 0) a = i;
		b = i;
	}
	const d0 = toEpochDay(s.startDate);
	return a < 0 ? { from: null, to: null } : { from: fromEpochDay(d0 + a), to: fromEpochDay(d0 + b) };
}

/**
 * The 12 factors (January first) that bring `filler` to `main`'s level: Σ main ÷ Σ filler over the days both read, by
 * calendar month, with §2.4b's minimum sample (90 shared days and 50 mm of the filler); a month short of it takes the
 * whole overlap's ratio when that meets the sample, else 1. Clamped to 0.25–4.
 */
export function satelliteFillFactors(main: DailySeries, filler: DailySeries): { factors: number[]; pooledMonths: number[] } {
	const m0 = toEpochDay(main.startDate);
	const f0 = toEpochDay(filler.startDate);
	const from = Math.max(m0, f0);
	const to = Math.min(m0 + main.values.length, f0 + filler.values.length);
	const sumMain = new Array<number>(12).fill(0);
	const sumFill = new Array<number>(12).fill(0);
	const n = new Array<number>(12).fill(0);
	for (let d = from; d < to; d++) {
		const a = main.values[d - m0];
		const b = filler.values[d - f0];
		if (!reading(a) || !reading(b)) continue;
		const m = monthOfEpochDay(d) - 1;
		sumMain[m] = sumMain[m]! + a;
		sumFill[m] = sumFill[m]! + b;
		n[m] = n[m]! + 1;
	}
	const enough = (days: number, mm: number) => days >= CHIRPS_FACTOR_MIN_DAYS && mm >= CHIRPS_FACTOR_MIN_MM && mm > 0;
	const allDays = n.reduce((x, y) => x + y, 0);
	const allFill = sumFill.reduce((x, y) => x + y, 0);
	const allMain = sumMain.reduce((x, y) => x + y, 0);
	const pooled = enough(allDays, allFill) ? clamp(allMain / allFill) : 1;
	const pooledMonths: number[] = [];
	const factors = n.map((days, m) => {
		if (enough(days, sumFill[m]!)) return clamp(sumMain[m]! / sumFill[m]!);
		pooledMonths.push(m + 1);
		return pooled;
	});
	return { factors, pooledMonths };
}

/** `main` where it reads, else `filler` × its month's factor; over both series' spans together. */
function merged(main: DailySeries, filler: DailySeries, factors: readonly number[]): { series: DailySeries; mainDays: number; fillDays: number } {
	const m0 = toEpochDay(main.startDate);
	const f0 = toEpochDay(filler.startDate);
	const from = Math.min(m0, f0);
	const to = Math.max(m0 + main.values.length, f0 + filler.values.length);
	const values = new Array<number | null>(to - from).fill(null);
	let mainDays = 0;
	let fillDays = 0;
	for (let d = from; d < to; d++) {
		const a = d >= m0 && d < m0 + main.values.length ? main.values[d - m0] : null;
		if (reading(a)) {
			values[d - from] = a;
			mainDays++;
			continue;
		}
		const b = d >= f0 && d < f0 + filler.values.length ? filler.values[d - f0] : null;
		if (reading(b)) {
			values[d - from] = b * factors[monthOfEpochDay(d) - 1]!;
			fillDays++;
		}
	}
	return { series: { startDate: fromEpochDay(from), values }, mainDays, fillDays };
}

const countReadings = (s: DailySeries | undefined) => (s ? s.values.reduce<number>((n, v) => n + (reading(v) ? 1 : 0), 0) : 0);

/**
 * The record a unit reads in the place of its own CHIRPS, and what it is (null when the unit reads its CHIRPS: no
 * choice). Memoised on the two series objects, so every reader in a run shares one merge.
 */
export function unitSatellite(settings: Pick<ProjectSettings, 'unitRain'> | null | undefined, series: ModelInput['series'] | Readonly<Record<string, DailySeries | undefined>>, nodeId: string): UnitSatellite | null {
	const choice = unitSatelliteChoice(settings, nodeId);
	if (!choice) return null;
	const all = series as Record<string, DailySeries | undefined>;
	const chirps = all[unitRainSeriesKey('rain_chirps_mm', nodeId)];
	const imerg = all[unitImergSeriesKey(nodeId)];
	const imergSpan = span(imerg);
	const versions = imerg?.provenance?.version;
	const base = { choice, imergFrom: imergSpan.from, imergTo: imergSpan.to, ...(typeof versions === 'string' && versions ? { imergVersions: versions } : {}) };
	if (!imerg || imergSpan.from === null) {
		return { series: chirps, summary: { ...base, ran: 'chirps', chirpsDays: countReadings(chirps), imergDays: 0, fillFactors: null } };
	}
	let byChoice = memo.get(imerg);
	if (!byChoice) memo.set(imerg, (byChoice = new Map()));
	const hit = byChoice.get(choice);
	if (hit && hit.chirps === chirps) return hit.out;
	let out: UnitSatellite;
	if (choice === 'imerg' || !chirps || span(chirps).from === null) {
		// IMERG alone (or a gap combination with no CHIRPS to combine: IMERG is all there is).
		out = { series: imerg, summary: { ...base, ran: choice, chirpsDays: 0, imergDays: countReadings(imerg), fillFactors: null } };
	} else {
		const [main, filler] = choice === 'chirpsThenImerg' ? [chirps, imerg] : [imerg, chirps];
		const { factors, pooledMonths } = satelliteFillFactors(main, filler);
		const m = merged(main, filler, factors);
		out = {
			series: m.series,
			summary: {
				...base,
				ran: choice,
				chirpsDays: choice === 'chirpsThenImerg' ? m.mainDays : m.fillDays,
				imergDays: choice === 'chirpsThenImerg' ? m.fillDays : m.mainDays,
				fillFactors: factors,
				...(pooledMonths.length ? { fillPooledMonths: pooledMonths } : {})
			}
		};
	}
	byChoice.set(choice, { chirps, out });
	return out;
}

/** The record a unit reads as its own CHIRPS: its satellite rain when it chose one, else `rain_chirps_mm@<unit>`. */
export function unitSatelliteSeries(settings: Pick<ProjectSettings, 'unitRain'> | null | undefined, series: ModelInput['series'] | Readonly<Record<string, DailySeries | undefined>>, nodeId: string): DailySeries | undefined {
	const s = unitSatellite(settings, series, nodeId);
	return s ? s.series : (series as Record<string, DailySeries | undefined>)[unitRainSeriesKey('rain_chirps_mm', nodeId)];
}


const fmt = (k: number) => (Math.round(k * 100) / 100).toString();

/**
 * The run's notes on a unit's satellite rain: what it read in its CHIRPS's place (so "CHIRPS" in the unit's other
 * notes is read as that rain), or that it had no IMERG and ran on its CHIRPS; with a reference gauge, that the
 * reference's factors were fitted against CHIRPS.
 */
export function satelliteWarnings(name: string, s: UnitSatelliteSummary, opts: { reference: boolean }): string[] {
	const unit = `unit rain: "${name}"`;
	if (s.ran === 'chirps')
		return [
			`${unit}: its satellite rain is ${UNIT_SATELLITE_LABEL[s.choice]}, but the run has no IMERG for it (our copy's IMERG isn't in the cell cache for its CHIRPS feed's cells yet, or its CHIRPS isn't written by a feed), so it runs on its CHIRPS`
		];
	const fill = s.fillFactors ? `; the ${s.choice === 'chirpsThenImerg' ? 'IMERG' : 'CHIRPS'} days × ${s.fillFactors.map(fmt).join(', ')} (January to December) to the ${s.choice === 'chirpsThenImerg' ? 'CHIRPS' : 'IMERG'} level` : '';
	const out = [
		`${unit} reads ${UNIT_SATELLITE_LABEL[s.choice]} as its satellite rain (${s.imergDays} days of IMERG${s.chirpsDays ? `, ${s.chirpsDays} of CHIRPS` : ''}${fill}): where this run's notes say its CHIRPS, it is this rain`
	];
	if (opts.reference) out.push(`${unit}: the reference gauge's monthly factors were fitted against CHIRPS; they shape its IMERG's season too, and its MAP factor still levels it to its MAP`);
	return out;
}
