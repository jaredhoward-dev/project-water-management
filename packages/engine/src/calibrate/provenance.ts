// Calibration provenance (issue #4, assessor review): the stored calibration
// exclusions, and the record of the fit whose parameters a project uses.
//
// - settings.calibrationExclusions: periods left out of every calibration
//   score (Fit automatically and the run's calibration statistics), each a
//   whole water year or a date range, and each with a reason, so an awkward
//   period can't be dropped without leaving a record.
// - settings.fitRecord: what "Apply to form" wrote, and how it was found
//   (objective, seed, budget, window, exclusions, the validation scores and
//   notes, engine version, time). It describes the parameters only while they
//   are the fitted ones: `editedParams` lists those changed by hand since
//   (the backend recomputes it on every save, and each run snapshots it).
import { dayText, toEpochDay, waterYearLabel, isIsoDate as isRealDate } from '../calendar';
import { DEFAULT_UNIT_MAP_PERIOD, defaultDataQualitySettings, stationSeriesKey, type RainStationAssignment, rainCheckLimits, resolveArealRain, resolveUnitRain, resolveChirpsQuantileMap, resolveGapRain, resolvePe, type GapRainSettings, type ArealRain, type CalibrationFitStatus, type CalibrationFlowKind, type ChirpsBiasMode, type ChirpsFitPeriod, type ChirpsQuantileMap, type PeInput, type ProjectSettings, type UnitRainSettings, type RainCheckLimits, type RainSourcePeriod, type ZeroRainSettings, ZERO_RAIN_FILL_ABOVE_CHIRPS_MM } from '../project';
import { apanBasisIsUnits, apanUnitsError, type ApanBasis, type ApanUnitsSettings } from '../evaporation/apanUnits';
import type { ChirpsFactorSet } from '../rain';
import { GR4J_PARAMS } from '../runoff/params';
import { unitRainFingerprintChanged, unitRainFingerprintOfSummary, type UnitRainFingerprint } from '../runoff/unitRainFingerprint';
import { catchmentStationFingerprint, catchmentStationFingerprintChanged, catchmentStationSettingChanged, patchChainOfSetting, type CatchmentStationFingerprint } from '../runoff/stationFingerprint';
import type { RunSummary } from '../project';
import type { RunoffModelId } from '../runoff/types';
import { sameOrigin, sameProvenance, type SeriesOrigin, type SeriesProvenance } from '../seriesProvenance';
import type { FlowGapFillSettings, FlowGapFillSpec } from '../flowGapFill';
import type { AutoCalibrationReport } from './auto';
import type { CalibrationReport, DifferentialTest, IndependentRecordTest, MarPenaltyResult, ScoredPeriod, StartResult, ValidationTest } from './calibrate';
import type { CalibrationBounds, FitBounds, ParamSet } from './params';
import type { PriorFitResult } from './prior';
import type { DayQuality } from './dayFlags';
import { resolveQualityFlags, type QualityFlagSettings } from './qualityFlagSettings';
import type { ObjectiveId } from './objectives';
import { resolveCalibrationRules, sameRules, type CalibrationRules } from './rulesSettings';
import { KEPT_SUSPECT_CHECKS, parseCheckItemId } from '../checkItems';

/** A period left out of calibration scores: a whole water year (Oct–Sep), or a date range. Always with a reason. */
export type CalibrationExclusion = { waterYear: number; reason: string } | { start: string; end: string; reason: string };

/** An exclusion as the inclusive dates it covers. */
export interface ExclusionRange {
	start: string;
	end: string;
	reason: string;
}

/** Longest reason stored. */
export const EXCLUSION_REASON_MAX = 500;
/** Most exclusions a project may store. */
export const EXCLUSIONS_MAX = 100;

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const isIsoDate = (v: unknown): v is string => typeof v === 'string' && ISO.test(v) && isRealDate(v);

/** The dates an exclusion covers: water year Y is 1 October Y to 30 September Y + 1. */
export function exclusionRange(x: CalibrationExclusion): ExclusionRange {
	return 'waterYear' in x
		? { start: `${x.waterYear}-10-01`, end: `${x.waterYear + 1}-09-30`, reason: x.reason }
		: { start: x.start, end: x.end, reason: x.reason };
}

export const exclusionRanges = (list: readonly CalibrationExclusion[] | null | undefined): ExclusionRange[] => (list ?? []).map(exclusionRange);

/** "WY 2015/16" or "1 Jan 2015 – 31 Mar 2015" (day first, engine ≥ 1.100.0). */
export const exclusionLabel = (x: CalibrationExclusion): string =>
	'waterYear' in x ? `WY ${waterYearLabel(x.waterYear)}` : `${dayText(x.start)} – ${dayText(x.end)}`;

/** Why an exclusion is invalid, or null. */
export function exclusionError(x: unknown): string | null {
	if (typeof x !== 'object' || x === null) return 'not an exclusion';
	const o = x as Record<string, unknown>;
	if (typeof o.reason !== 'string' || !o.reason.trim()) return 'needs a reason';
	if (o.reason.length > EXCLUSION_REASON_MAX) return `reason longer than ${EXCLUSION_REASON_MAX} characters`;
	if ('waterYear' in o) {
		return Number.isInteger(o.waterYear) && (o.waterYear as number) >= 1800 && (o.waterYear as number) <= 2200 ? null : 'water year must be a whole year';
	}
	if (!isIsoDate(o.start) || !isIsoDate(o.end)) return 'dates must be YYYY-MM-DD';
	return o.start > o.end ? 'ends before it starts' : null;
}

/** What identifies an exclusion (its period): the same period can't be listed twice. */
export const exclusionKey = (x: CalibrationExclusion): string => ('waterYear' in x ? `wy:${x.waterYear}` : `${x.start}/${x.end}`);

/**
 * The first problem with a list of exclusions ("Exclusion 2: needs a reason"),
 * or null. `noun` names the entries of another dated-period list, such as
 * settings.zeroRainRuns' "keep-dry period".
 */
export function exclusionsError(list: readonly unknown[], noun = 'exclusion'): string | null {
	const Noun = noun.charAt(0).toUpperCase() + noun.slice(1);
	if (list.length > EXCLUSIONS_MAX) return `at most ${EXCLUSIONS_MAX} ${noun}s`;
	const seen = new Set<string>();
	for (let i = 0; i < list.length; i++) {
		const err = exclusionError(list[i]);
		if (err) return `${Noun} ${i + 1}: ${err}`;
		const key = exclusionKey(list[i] as CalibrationExclusion);
		if (seen.has(key)) return `${Noun} ${i + 1}: ${exclusionLabel(list[i] as CalibrationExclusion)} is listed twice`;
		seen.add(key);
	}
	return null;
}

/**
 * Stored exclusions as the engine uses them: invalid entries are dropped with
 * a warning (the backend rejects them on save; this guards older or imported
 * settings).
 */
export function sanitizeExclusions(raw: unknown, warnings: string[], what = 'calibration exclusion'): CalibrationExclusion[] {
	if (raw == null) return [];
	if (!Array.isArray(raw)) {
		warnings.push(`${what}s are not a list; ignored`);
		return [];
	}
	const out: CalibrationExclusion[] = [];
	for (const x of raw) {
		const err = exclusionError(x);
		if (err) {
			warnings.push(`${what} ${JSON.stringify(x).slice(0, 80)} ${err}; ignored`);
			continue;
		}
		const o = x as Record<string, unknown>;
		const reason = (o.reason as string).trim();
		out.push('waterYear' in o ? { waterYear: o.waterYear as number, reason } : { start: o.start as string, end: o.end as string, reason });
	}
	return out;
}

/**
 * The kept items of settings.checksKept that change a fit's days: the fitted record's (`seriesId`) outliers and flat
 * stretches, sorted, as keptSuspectRanges reads them. None without the record's id: no kept item reaches a record
 * the input doesn't name.
 */
const keptForFit = (kept: readonly string[] | null | undefined, seriesId: string | null | undefined): string[] => {
	if (!seriesId) return [];
	return [
		...new Set(
			(kept ?? []).filter((id) => {
				const r = parseCheckItemId(id);
				return !!r && r.seriesId === seriesId && KEPT_SUSPECT_CHECKS.has(r.check);
			})
		)
	].sort();
};

/**
 * The window a fit scored, as inclusive epoch days (null = open on that side,
 * the record's own start or end), read as a run reads the settings' window
 * (prepare.ts): an invalid date is no bound, and a reversed window scores the
 * whole record.
 */
type ScoredWindow = { from: number | null; to: number | null };
function scoredWindow(start: unknown, end: unknown): ScoredWindow {
	const day = (v: unknown) => (isIsoDate(v) ? v : null);
	const a = day(start);
	const b = day(end);
	if (a && b && a > b) return { from: null, to: null };
	return { from: a ? toEpochDay(a) : null, to: b ? toEpochDay(b) : null };
}

const OPEN_WINDOW: ScoredWindow = { from: null, to: null };

/**
 * The days a list of exclusions (or missing periods) leaves out inside the
 * window a fit scored, as merged inclusive epoch-day ranges, sorted: what
 * scoring reads of the list. The list is first sanitized as a run sanitizes it
 * (sanitizeExclusions: an invalid entry, which a run drops with a warning,
 * leaves out nothing here either), and days outside `window` are dropped, as
 * no score reads them. Two lists that leave out the same scored days are equal
 * however they are written: a reworded reason, another order, a water year as
 * its dates, one period split in two, an invalid entry, or a period wholly
 * outside the window.
 */
function excludedDaysKey(list: unknown, window: ScoredWindow = OPEN_WINDOW): [number, number][] {
	const ranges = exclusionRanges(sanitizeExclusions(list, []))
		.map((r) => [Math.max(toEpochDay(r.start), window.from ?? -Infinity), Math.min(toEpochDay(r.end), window.to ?? Infinity)] as [number, number])
		.filter(([a, b]) => a <= b)
		.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const out: [number, number][] = [];
	for (const [a, b] of ranges) {
		const last = out[out.length - 1];
		if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
		else out.push([a, b]);
	}
	return out;
}

/** The two lists leave out the same scored days (excludedDaysKey). */
const sameExcludedDays = (a: unknown, b: unknown, window: ScoredWindow) => sameJson(excludedDaysKey(a, window), excludedDaysKey(b, window));

/**
 * settings.flowMissing as the scored days each record leaves out, without the records that leave none out: two that
 * leave out the same scored days compare equal.
 */
const nonEmpty = (fm: Record<string, unknown> | null | undefined, window: ScoredWindow): Record<string, [number, number][]> =>
	Object.fromEntries(
		Object.entries(fm && typeof fm === 'object' ? fm : {})
			.map(([k, l]) => [k, Array.isArray(l) ? excludedDaysKey(l, window) : []] as const)
			.filter(([, days]) => days.length > 0)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
	);

/** Day flags (1 = excluded) for a run of `days` days from `startDate`. */
export function excludedDayMask(ranges: readonly { start: string; end: string }[], startDate: string, days: number): Uint8Array {
	const d0 = toEpochDay(startDate);
	const mask = new Uint8Array(days);
	for (const x of ranges) {
		const a = Math.max(0, toEpochDay(x.start) - d0);
		const b = Math.min(days - 1, toEpochDay(x.end) - d0);
		for (let t = a; t <= b; t++) mask[t] = 1;
	}
	return mask;
}

// ---------------------------------------------------------------------------
// Fit record
// ---------------------------------------------------------------------------

/**
 * The fit whose parameters "Apply to form" wrote into the settings, and how
 * it was made: enough to reproduce it (same engine version, inputs and seed
 * give the same parameters) and to judge it by its validation, not its
 * in-sample score.
 */
export interface FitRecord {
	/** ISO timestamp of the fit. */
	fittedAt: string;
	engineVersion: string;
	model: RunoffModelId;
	objective: ObjectiveId;
	/** The box the search explored (issue #4 phase 6 §"make the logger fit identifiable"; 'prior': the regional prior's p10–p90, issue #622). */
	bounds: FitBounds;
	seed: number;
	/** Starts of the full fit and each one's result (calibration research CR-2); absent on records made before it: one start. */
	starts?: number;
	startResults?: StartResult[];
	/** Model runs per optimisation. */
	budget: number;
	/** Model runs used over every stage. */
	evaluations: number;
	cancelled: boolean;
	/** Parameters fitted; the rest kept their value. */
	free: string[];
	/** Every parameter of `model` as fitted (what Apply wrote, for the free ones). */
	params: ParamSet;
	/** The parameters before the fit. */
	startParams: ParamSet;
	/** The record fitted to, and the series it was compared with. */
	flowKind: string;
	/**
	 * Where the fit was scored (engine ≥ 1.41.0, settings.calibrationSiteNodeId):
	 * null = the outlet, else the gauge node whose record `flowKind` is and
	 * whose simulated flow it was compared with. Absent on a record made
	 * before it: the outlet.
	 */
	siteNodeId?: string | null;
	/**
	 * The calibration location the fit was one step of (engine 1.106.0, issue
	 * #555; 1.110.0, issue #659, ./locations.ts): its gauge (null = the
	 * outlet's location; before 1.110.0 the calibration site's own zone), the
	 * land units its parameters are for, and those of them borrowed from
	 * elsewhere (Parameters from; absent when none). Absent on a fit made
	 * without a gauge location. Read it through fitRecordZone, which reads a
	 * record the 1.110.0 conversion moved into a gauge's row as that row's.
	 */
	zone?: { nodeId: string | null; units: string[]; borrowed?: string[] };
	simulatedKey: 'simulated_outflow';
	/** The calibration window and exclusions the fit used (the form's, at the time). */
	calibrationStart: string | null;
	calibrationEnd: string | null;
	exclusions: CalibrationExclusion[];
	/**
	 * settings.flowMissing at the time (engine ≥ 1.102.0, issue #611): each
	 * record's own missing periods, which leave days out of the fit as the
	 * exclusions do. Absent = none (and on a record made before it).
	 */
	flowMissing?: Record<string, CalibrationExclusion[]>;
	/** The stored series fitted to (engine ≥ 1.102.0, CalibrationReport.flowSeriesId): whose kept checks are the fit's. Absent when the input didn't say. */
	flowSeriesId?: string;
	/**
	 * The kept outlier and flat-stretch items of the fitted record
	 * (`flowSeriesId`) in settings.checksKept at the time (engine ≥ 1.102.0,
	 * issue #611), sorted: their days weren't suspect, so they decide the days
	 * fitted as settings.qualityFlags do. Absent = none.
	 */
	checksKept?: string[];
	/**
	 * settings.qualityFlags at the time (engine ≥ 1.22.0, CR-18/19): the gauged
	 * ranges and how flagged days were scored, which decide the days fitted as
	 * the window and exclusions do. Absent on a record made before it.
	 */
	qualityFlags?: QualityFlagSettings;
	/** The report's quality-flag summary (CR-22) and the fit on all days (CR-19); absent before engine 1.22.0. */
	dayQuality?: DayQuality | null;
	fitAllDays?: ScoredPeriod | null;
	/** Whether the split-sample and dry → wet tests were asked for, and the independent record. */
	validate: boolean;
	validationRecord: CalibrationFlowKind | null;
	/** The fitted parameters over the whole window: in-sample. */
	fit: ScoredPeriod;
	/** The parameters before the fit, on the same days. */
	before: ScoredPeriod;
	/**
	 * The forcing the fit ran under: `settings.panCoefficient`,
	 * `settings.apanMm` (water-year months) and `settings.chirpsBiasCorrection`
	 * at the time. GR4J's parameters trade off against evaporation, so a fit
	 * is only valid for the forcing it was fitted under — the pan coefficient
	 * must be held fixed, never calibrated. CHIRPS bias correction changes the
	 * rain fed to the model on the days CHIRPS fills a gap in the catchment
	 * record, so a fit's parameters are comparable only under the mode it ran
	 * under too. Absent on records made before `forcing` existed;
	 * `chirpsBiasCorrection` absent on a `forcing` made before it was tracked.
	 * `settings.zeroRainRuns` (engine ≥ 0.15.0) is recorded too: it decides
	 * which zero-rain days CHIRPS fills, and (engine ≥ 0.20.0, its
	 * accumulation fields) which multi-day accumulations are spread, so it
	 * changes the rain the fit saw; absent on a `forcing` made before it, and
	 * the accumulation fields absent on one made before 0.20.0.
	 * `settings.chirpsFitPeriod` (engine ≥ 0.29.0) decides which factors fill
	 * each gap, so it is recorded too, with the factors themselves per fit
	 * range (`chirpsFactors`, from the fit's own run); both absent on a
	 * `forcing` made before them.
	 * `chirpsSource` is the product and version the CHIRPS series held
	 * (issue #40 part c; null = not recorded, absent on a record made before
	 * it was tracked): the monthly CHIRPS factors are fitted on those values,
	 * so a different version changes the rain on every gap-filled day.
	 * `settings.rainSource` (engine ≥ 0.30.0) replaces the rain over its
	 * periods, so it is recorded too; a `forcing` without it ran with none.
	 * `settings.pe` (engine ≥ 0.31.0, issue #39) is where GR4J's potential
	 * evaporation came from: a `forcing` without it ran `{ kind: 'pan' }`
	 * (pan coefficient × A-pan). Under `kind: 'monthly'` the pan coefficient
	 * and A-pan don't reach GR4J, so a change to them alone is no GR4J
	 * forcing change (it still changes demand and dam evaporation, which the
	 * run records).
	 * `rainChecks` (engine ≥ 1.20.0, issue #66) is settings.dataQuality's
	 * zero-run and low-vs-CHIRPS limits: they decide which zero runs a run
	 * treats as missing and which years the CHIRPS fit leaves out, so they
	 * change the rain the fit saw. A `forcing` without it ran the defaults
	 * (they were engine constants).
	 */
	forcing?: {
		panCoefficient: number[];
		apanMm: number[];
		chirpsBiasCorrection?: ChirpsBiasMode;
		zeroRainRuns?: ZeroRainSettings;
		chirpsFitPeriod?: ChirpsFitPeriod;
		chirpsFactors?: ChirpsFactorSet[] | null;
		chirpsSource?: SeriesProvenance | null;
		rainSource?: RainSourcePeriod[];
		pe?: PeInput;
		/**
		 * The areal rainfall correction the fit ran under (engine ≥ 1.13.0,
		 * docs/model.md §2.4g); null = none. Absent on a record made before it,
		 * which ran with none, so a correction added since is a change.
		 */
		arealRain?: ArealRain | null;
		/**
		 * The CHIRPS gap map the fit ran under (engine ≥ 1.53.0, CR-23,
		 * settings.chirpsQuantileMap). Recorded only when it was on: absent =
		 * off, as every fit before it ran, so a map turned on since is a change.
		 */
		chirpsQuantileMap?: ChirpsQuantileMap | null;
		/**
		 * The gap-filling product the fit ran under (engine ≥ 1.101.0, issue
		 * #604 R4-B, settings.gapRain). Recorded only when not CHIRPS alone:
		 * absent = CHIRPS alone, as every fit before it ran, so a product chosen
		 * since is a change.
		 */
		gapRain?: GapRainSettings | null;
		/** Where the pan-coefficient row came from (engine ≥ 0.31.1); provenance only, never a forcing change. */
		panCoefficientSource?: string;
		/**
		 * The daily A-pan series the fit ran on (engine ≥ 0.40.0, issue #45,
		 * docs/model.md §2.3a): its start, length and the SHA-256 of its values,
		 * as a run's input snapshot records them; null = the project had none.
		 * Absent on a record made before it was tracked, which is never flagged.
		 */
		apanDaily?: ApanDailyFingerprint | null;
		/**
		 * The daily reference ET series the fit ran on (engine ≥ 1.104.0, issue
		 * #604 R5-E, docs/model.md §2.4a): the same fingerprint as `apanDaily`;
		 * null = the project had none. Absent on a record made before it was
		 * tracked, which is never flagged.
		 */
		et0Daily?: Et0DailyFingerprint | null;
		/** settings.dataQuality's rain-check limits (engine ≥ 1.20.0); absent = the defaults. */
		rainChecks?: RainCheckLimits;
		/**
		 * The A-pan per hydro unit the fit ran under (engine ≥ 1.117.0,
		 * settings.apanUnits, docs/model.md §2.3b): each covered unit's 12
		 * months; null = the one catchment row. Absent on a record made before
		 * it, which ran on the one row, so a per-unit A-pan set since is a change.
		 */
		apanUnits?: { dataset: string; units: Record<string, number[]> } | null;
		/**
		 * Runoff from each unit's own rain (engine ≥ 1.78.0, settings.unitRain
		 * `perUnit`, docs/model.md §2.4h): the setting and each land unit's rule,
		 * the record it names and its factors. Recorded only when on: absent =
		 * catchment rain, as every fit before it ran, so turning it on since is
		 * a change, and so is any unit's rule, record or factor changing.
		 */
		unitRain?: UnitRainFingerprint | null;
		/**
		 * Under Fragmentation, the forcing its share runs ran on (engine ≥
		 * 1.105.0, issue #616, docs/model.md §2.5): the Per unit setup's
		 * fingerprint, since each unit's natural MAR share splits the flow the
		 * fit was scored on. A unit's station, MAP or CHIRPS level moving since
		 * is a change. null = no land unit at the fit; absent under Per unit
		 * (`unitRain` is it) and on a record made before it, never flagged.
		 */
		shareRain?: UnitRainFingerprint | null;
		/**
		 * The catchment's rainfall station (engine ≥ 1.91.0, settings.rainStations
		 * .catchment, docs/model.md §2.4i): its station, scaling, correcting
		 * station, the catchment MAP and ratio, and the pairing's factors.
		 * Recorded only with one: absent = the catchment rain without a station,
		 * as every fit before it ran, so assigning one since is a change.
		 */
		catchmentStation?: CatchmentStationFingerprint | null;
	};
	/**
	 * Where the fitted record (flowKind) came from and the unit it was given
	 * in (107_series_source.sql, engine ≥ 1.23.0): null = not recorded,
	 * absent on a record made before it was tracked (never flagged).
	 */
	observedOrigin?: SeriesOrigin | null;
	/**
	 * The fitted record's gap filling (settings.flowGapFill, engine ≥ 1.23.0):
	 * its spec (null = not filled). Whether the fit scored the filled days is
	 * `qualityFlags.infilled`. Absent on a record made before it. A record
	 * from the branch before the quality flags may carry a `useFilledDays`,
	 * never read.
	 */
	flowGapFill?: { spec: FlowGapFillSpec | null; useFilledDays?: boolean };
	splitSample: ValidationTest | null;
	differential: DifferentialTest | null;
	independentRecord: IndependentRecordTest | null;
	/**
	 * The soft WR2012 MAR penalty when it was on: its weight, the simulated
	 * MAR ratio, and the fit without it. null when it was off.
	 */
	marPenalty: MarPenaltyResult | null;
	/**
	 * The regional GR4J prior the fit used (engine 1.106.0, issue #622,
	 * docs/model.md §2.10m): its penalty weight, whether it bounded the
	 * search, its ranges and where it came from (the donor dataset, its
	 * SHA-256 and reference load, the donors kept, the leave-one-out skill).
	 * Absent when the fit used none.
	 */
	prior?: PriorFitResult;
	/** The report's notes (limits of the validation, cancellation). */
	notes: string[];
	/**
	 * Set when automated calibration (engine ≥ 1.25.0, issue #153, ./auto.ts)
	 * picked this fit, rather than a person: the rules it ran under, the water
	 * years they left out and every case it fitted, with why each was or wasn't
	 * kept. The seed and engine version are the record's own. Absent on a fit a
	 * person chose.
	 */
	auto?: AutoFitRecord;
	/**
	 * Fitted parameters whose value in the settings no longer matches the fit
	 * (edited by hand since). Empty = the settings hold the fitted values. Set
	 * by the server on save and by each run; a client can't clear it.
	 */
	editedParams: string[];
}

/** How automated calibration chose a fit (FitRecord.auto). */
export interface AutoFitRecord {
	/** settings.calibrationRules as the fit ran, revision and sign-off included. */
	rules: CalibrationRules;
	/** The water years the exclusion rule left out, on top of `exclusions`, each with the rule's reason. */
	ruleExclusions: CalibrationExclusion[];
	/** Index of the kept case in `cases`. */
	chosen: number;
	cases: AutoFitCase[];
}

/** One case of an automated fit, as the record keeps it: enough to see why the kept one won. */
export interface AutoFitCase {
	label: string;
	/** 'project' or a pan coefficient preset id. */
	pan: string;
	bounds: CalibrationBounds;
	objective: ObjectiveId;
	/** The held-out score the rules select by; null when there was none. */
	score: number | null;
	eligible: boolean;
	reasons: string[];
	/** The case's fitted parameters; null when it failed. */
	params: ParamSet | null;
}

/** What the fit record keeps of a report whose `chosen` case was applied (FitRecord.auto). */
export function autoFitRecordOf(r: AutoCalibrationReport & { chosen: number }): AutoFitRecord {
	return {
		rules: resolveCalibrationRules(r.rules, []),
		ruleExclusions: r.ruleExclusions.map((x) => ({ ...x })),
		chosen: r.chosen,
		cases: r.cases.map((c) => ({
			label: c.label,
			pan: c.pan.id,
			bounds: c.bounds,
			objective: c.objective,
			score: c.score,
			eligible: c.eligible,
			reasons: [...c.reasons],
			params: c.report ? { ...c.report.params } : null
		}))
	};
}

/**
 * Which daily A-pan series (`evap_apan_mm`) a fit ran on: what a run's input
 * snapshot records for it (`RunSeriesSnapshot`: start, length, and
 * `valuesSha256`, the SHA-256 hex of `seriesDigest(values)`).
 */
export interface ApanDailyFingerprint {
	startDate: string;
	length: number;
	valuesSha256: string;
}

/**
 * Which part of the daily reference ET series (`evap_et0_mm`, engine ≥
 * 1.104.0) a fit ran on: the A-pan's fingerprint over its days through
 * `through`, the last day the fit scored (et0FitWindow). A caller saying what
 * it is now fingerprints the series through the record's own `through`, so
 * days a feed appended after the fit never count as a change.
 */
export interface Et0DailyFingerprint extends ApanDailyFingerprint {
	through: string;
}

/**
 * The last day a fit scored, of the fit, its validation tests and its score on
 * every observed day (fitAllDays; every `end` of their scored periods): what a
 * daily reference ET fingerprint runs through (Et0DailyFingerprint).
 */
export function fitScoredThrough(r: Pick<CalibrationReport, 'fit' | 'splitSample' | 'differential' | 'independentRecord'> & Partial<Pick<CalibrationReport, 'fitAllDays'>>): string {
	let last = r.fit.end;
	const walk = (v: unknown, depth: number) => {
		if (!v || typeof v !== 'object' || depth > 4) return;
		const o = v as Record<string, unknown>;
		if (typeof o.end === 'string' && typeof o.start === 'string' && o.end > last && /^\d{4}-\d{2}-\d{2}$/.test(o.end)) last = o.end;
		for (const x of Object.values(o)) walk(x, depth + 1);
	};
	// The fit on every observed day (CR-19) too: its score reads flagged days after the last scored one (round 4 H3).
	walk([r.splitSample, r.differential, r.independentRecord, r.fitAllDays ?? null], 0);
	return last;
}

/** settings.apanUnits as a fit records it: the grid and each unit's 12 months; null when unset or unusable. */
function apanUnitsOf(settings: { apanBasis?: unknown; apanUnits?: unknown }): { dataset: string; units: Record<string, number[]> } | null {
	// Only under the 'units' basis: under the catchment row the stored rows aren't read.
	if (!apanBasisIsUnits(settings.apanBasis)) return null;
	const raw = settings.apanUnits;
	if (raw === null || raw === undefined || apanUnitsError(raw)) return null;
	const r = raw as ApanUnitsSettings;
	return { dataset: r.dataset, units: Object.fromEntries(Object.keys(r.units).sort().map((id) => [id, [...r.units[id]!]])) };
}

/** Whether two A-pan per hydro unit records give GR4J other PE: one on a side only, a unit added or taken out, or another month. */
function apanUnitsChanged(a: { units: Record<string, number[]> } | null, b: { units: Record<string, number[]> } | null): boolean {
	if (!a || !b) return !a !== !b;
	const ka = Object.keys(a.units).sort();
	const kb = Object.keys(b.units).sort();
	return !sameJson(ka, kb) || ka.some((id) => !closeArray(a.units[id]!, b.units[id]!));
}

const sameApanDaily = (a: ApanDailyFingerprint | null, b: ApanDailyFingerprint | null): boolean =>
	a === null || b === null ? a === b : a.startDate === b.startDate && a.length === b.length && a.valuesSha256 === b.valuesSha256;

export interface FitContext {
	/** The Settings form the fit ran on. */
	settings: Pick<ProjectSettings, 'calibrationStart' | 'calibrationEnd' | 'panCoefficient' | 'apanMm' | 'chirpsBiasCorrection'> & {
		calibrationExclusions?: CalibrationExclusion[] | null;
		/** Each record's own missing periods (engine ≥ 1.102.0); absent = none. */
		flowMissing?: Record<string, CalibrationExclusion[]> | null;
		/** The kept data checks (engine ≥ 1.102.0); absent = none. */
		checksKept?: string[] | null;
		/** Engine ≥ 1.22.0; absent = the defaults. */
		qualityFlags?: QualityFlagSettings | null;
		zeroRainRuns?: ZeroRainSettings;
		chirpsFitPeriod?: ChirpsFitPeriod;
		rainSource?: RainSourcePeriod[];
		/** GR4J's PE input (engine ≥ 0.31.0); absent = `{ kind: 'pan' }`. */
		pe?: PeInput | null;
		/** The areal rainfall correction (engine ≥ 1.13.0); absent = none. */
		arealRain?: ArealRain | null;
		/** The CHIRPS gap map (engine ≥ 1.53.0); absent = off. */
		chirpsQuantileMap?: ChirpsQuantileMap | null;
		/** The gap-filling product (engine ≥ 1.101.0); absent = CHIRPS alone. */
		gapRain?: GapRainSettings | null;
		panCoefficientSource?: string;
		/** Gap filling of the observed flow records (engine ≥ 1.23.0); absent = none. */
		flowGapFill?: FlowGapFillSettings | null;
		/** settings.dataQuality (engine ≥ 1.20.0): its rain-check limits are recorded; absent = the defaults. */
		dataQuality?: Partial<RainCheckLimits> | null;
		/** The A-pan per hydro unit (engine ≥ 1.117.0) and whether the run reads it; absent = none. */
		apanUnits?: ApanUnitsSettings | null;
		apanBasis?: ApanBasis | null;
	};
	validate: boolean;
	validationRecord: CalibrationFlowKind | null;
	engineVersion: string;
	fittedAt: string;
	/** The CHIRPS series' product and version when the fit ran (null = not recorded); omit when not known. */
	chirpsSource?: SeriesProvenance | null;
	/** The daily A-pan series the fit ran on (null = none); omit when not known. */
	apanDaily?: ApanDailyFingerprint | null;
	/** The daily reference ET series the fit ran on, through the fit's last scored day (null = none); omit when not known. */
	et0Daily?: Et0DailyFingerprint | null;
	/** The fitted record's source and unit (null = not recorded); omit when not known. */
	observedOrigin?: SeriesOrigin | null;
	/** How automated calibration chose the fit; omit for a fit a person chose. */
	auto?: AutoFitRecord;
}

/** The settings exclude exactly the fit's exclusions and the water years its rule left out (date ranges compared). */
function withRuleYears(settings: Partial<ProjectSettings>, record: FitRecord, window: ScoredWindow): boolean {
	const rule = record.auto?.ruleExclusions ?? [];
	if (!rule.length) return false;
	return sameExcludedDays(settings.calibrationExclusions, [...(Array.isArray(record.exclusions) ? record.exclusions : []), ...rule], window);
}

/** Whether any water year an automated fit's rule left out is still scored under these exclusions. */
function ruleYearsScored(exclusions: unknown, ruleYears: readonly CalibrationExclusion[], window: ScoredWindow): boolean {
	if (!ruleYears.length) return false;
	// Merged, so a year the settings leave out in two pieces is left out.
	const kept = excludedDaysKey(exclusions, window);
	return excludedDaysKey(ruleYears, window).some(([a, b]) => !kept.some(([ka, kb]) => ka <= a && kb >= b));
}

/** The fit record for a report, as Apply stores it. */
export function fitRecordFromReport(r: CalibrationReport, ctx: FitContext): FitRecord {
	return {
		fittedAt: ctx.fittedAt,
		engineVersion: ctx.engineVersion,
		model: r.model,
		objective: r.objective,
		bounds: r.bounds,
		seed: r.seed,
		starts: r.starts,
		startResults: r.startResults.map((x) => ({ ...x, params: { ...x.params } })),
		budget: r.budget,
		evaluations: r.evaluations,
		cancelled: r.cancelled,
		free: [...r.free],
		params: { ...r.params },
		startParams: { ...r.startParams },
		flowKind: r.flowKind,
		siteNodeId: r.siteNodeId ?? null,
		...(r.zoneUnits ? { zone: { nodeId: r.zoneNodeId ?? null, units: [...r.zoneUnits], ...(r.zoneBorrowed?.length ? { borrowed: [...r.zoneBorrowed] } : {}) } } : {}),
		simulatedKey: r.simulatedKey,
		calibrationStart: ctx.settings.calibrationStart ?? null,
		calibrationEnd: ctx.settings.calibrationEnd ?? null,
		exclusions: (ctx.settings.calibrationExclusions ?? []).map((x) => ({ ...x })),
		...(ctx.settings.flowMissing && Object.keys(ctx.settings.flowMissing).length ? { flowMissing: structuredClone(ctx.settings.flowMissing) } : {}),
		...(r.flowSeriesId ? { flowSeriesId: r.flowSeriesId } : {}),
		...(keptForFit(ctx.settings.checksKept, r.flowSeriesId).length ? { checksKept: keptForFit(ctx.settings.checksKept, r.flowSeriesId) } : {}),
		qualityFlags: resolveQualityFlags(ctx.settings.qualityFlags, []),
		...(r.dayQuality !== undefined ? { dayQuality: structuredClone(r.dayQuality) } : {}),
		...(r.fitAllDays !== undefined ? { fitAllDays: r.fitAllDays } : {}),
		validate: ctx.validate,
		validationRecord: ctx.validationRecord,
		fit: r.fit,
		before: r.before,
		forcing: {
			panCoefficient: [...ctx.settings.panCoefficient],
			apanMm: [...ctx.settings.apanMm],
			chirpsBiasCorrection: ctx.settings.chirpsBiasCorrection,
			...(ctx.settings.zeroRainRuns ? { zeroRainRuns: structuredClone(ctx.settings.zeroRainRuns) } : {}),
			chirpsFitPeriod: structuredClone(ctx.settings.chirpsFitPeriod ?? 'all'),
			...(r.chirpsFactors !== undefined ? { chirpsFactors: structuredClone(r.chirpsFactors) } : {}),
			...(ctx.chirpsSource !== undefined ? { chirpsSource: ctx.chirpsSource ? { ...ctx.chirpsSource } : null } : {}),
			rainSource: structuredClone(ctx.settings.rainSource ?? []),
			pe: structuredClone(resolvePe(ctx.settings.pe, [])),
			arealRain: resolveArealRain(ctx.settings.arealRain, []),
			...(gapMapOf(ctx.settings) ? { chirpsQuantileMap: gapMapOf(ctx.settings) } : {}),
			...(resolveGapRain(ctx.settings.gapRain, []) ? { gapRain: resolveGapRain(ctx.settings.gapRain, []) } : {}),
			...(ctx.settings.panCoefficientSource ? { panCoefficientSource: ctx.settings.panCoefficientSource } : {}),
			...(ctx.apanDaily !== undefined ? { apanDaily: ctx.apanDaily ? { ...ctx.apanDaily } : null } : {}),
			...(ctx.et0Daily !== undefined ? { et0Daily: ctx.et0Daily ? { ...ctx.et0Daily } : null } : {}),
			rainChecks: rainChecksOf(ctx.settings.dataQuality),
			// Only when set (engine ≥ 1.117.0), so a fit without it records as before.
			...(apanUnitsOf(ctx.settings) ? { apanUnits: apanUnitsOf(ctx.settings) } : {}),
			...(r.unitRain ? { unitRain: structuredClone(r.unitRain) } : {}),
			...(r.shareRain !== undefined ? { shareRain: r.shareRain ? structuredClone(r.shareRain) : null } : {}),
			...(r.catchmentStation ? { catchmentStation: structuredClone(r.catchmentStation) } : {})
		},
		...(ctx.observedOrigin !== undefined ? { observedOrigin: ctx.observedOrigin ? { ...ctx.observedOrigin } : null } : {}),
		// A gauge's record is never gap filled (the specs are the outlet records').
		flowGapFill: { spec: r.siteNodeId ? null : fillSpecOf(ctx.settings.flowGapFill, r.flowKind) },
		splitSample: r.splitSample,
		differential: r.differential,
		independentRecord: r.independentRecord,
		marPenalty: r.marPenalty ?? null,
		...(r.prior ? { prior: structuredClone(r.prior) } : {}),
		notes: [...r.notes],
		// JSON, not structuredClone: a page may hand in a reactive proxy.
		...(ctx.auto ? { auto: JSON.parse(JSON.stringify(ctx.auto)) as AutoFitRecord } : {}),
		editedParams: []
	};
}

/** Keys of a runoff model's calibratable parameters. */
const PARAM_KEYS: Record<RunoffModelId, readonly string[]> = {
	gr4j: GR4J_PARAMS.map((p) => p.key)
};

/** The settings' current value of a model's parameter. */
function currentParam(settings: Partial<ProjectSettings>, _model: RunoffModelId, key: string): unknown {
	return (settings.gr4j as Record<string, unknown> | undefined)?.[key];
}

const close = (a: unknown, b: unknown) =>
	typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

/** Fitted parameters whose value in `settings` differs from the fit. */
export function editedParams(settings: Partial<ProjectSettings>, record: Pick<FitRecord, 'model' | 'free' | 'params'>): string[] {
	const keys = PARAM_KEYS[record.model] ?? [];
	return record.free.filter((k) => keys.includes(k) && !close(currentParam(settings, record.model, k), record.params[k]));
}

/**
 * The settings' fit record with `editedParams` recomputed against the
 * settings' parameters; null when there is none. The backend stores this on
 * every save and each run snapshots it.
 */
export function resolveFitRecord(settings: Partial<ProjectSettings> & Record<string, unknown>): FitRecord | null {
	const r = settings.fitRecord as FitRecord | null | undefined;
	if (!r || typeof r !== 'object' || !(r.model in PARAM_KEYS) || !Array.isArray(r.free) || typeof r.params !== 'object') return null;
	return { ...r, editedParams: editedParams(settings, r) };
}

/** How the fit record relates to the settings it sits in: what a reader must know before trusting it. */
export interface FitRecordStatus {
	/** Parameters changed by hand since the fit. */
	editedParams: string[];
	/**
	 * The fit is of another runoff model than the one the run uses (GR4J): a
	 * stored fit of the legacy model, removed in engine 1.0.0 (issue #16).
	 */
	otherModel: boolean;
	/** The calibration window, exclusions or flow record differ from the fit's. */
	windowChanged: boolean;
	exclusionsChanged: boolean;
	/**
	 * An automated fit's rule left water years out (FitRecord.auto.ruleExclusions)
	 * that the settings' exclusions don't: a run scores days the fit never saw,
	 * so its statistics aren't in-sample (engine ≥ 1.69.0).
	 */
	ruleYearsScored?: boolean;
	/**
	 * The quality-flag settings (a gauged range, or how extrapolated, suspect
	 * or infilled days are scored; engine ≥ 1.22.0) differ from the fit's, so
	 * other days would be fitted. False on a record made before them.
	 */
	qualityFlagsChanged: boolean;
	flowKindChanged: boolean;
	/**
	 * The calibration site (settings.calibrationSiteNodeId, engine ≥ 1.41.0)
	 * differs from the fit's: another gauge's record, or the outlet's. A
	 * record made before it was fitted at the outlet.
	 */
	siteChanged: boolean;
	/**
	 * The potential-evaporation input (`settings.pe`: its kind, or its
	 * monthly row; not its source note), the pan coefficient and A-pan
	 * evaporation (only while `pe` is `{ kind: 'pan' }`, the only time GR4J
	 * reads them), CHIRPS bias correction, CHIRPS fit period, rain-source
	 * periods, zero-rain run settings or the data-quality rain-check limits
	 * (engine ≥ 1.20.0; the forcing GR4J runs under) have changed since the fit. False for records made before `forcing` was recorded, and a
	 * field added to `forcing` later (`chirpsBiasCorrection`, `zeroRainRuns`)
	 * never flags a record made before it: there is nothing to compare
	 * against. Also true when `chirpsSourceChanged`.
	 */
	forcingChanged: boolean;
	/**
	 * The CHIRPS series now holds another product or version than the fit ran
	 * on (CHIRPS v2.0 → v3.0): the monthly CHIRPS factors, and so every
	 * gap-filled day's rain, changed. False when the record or the caller
	 * doesn't know the version.
	 */
	chirpsSourceChanged: boolean;
	/**
	 * The daily A-pan series (engine ≥ 0.40.0, issue #45) was added, removed
	 * or changed since a GR4J fit that ran on pan coefficient × A-pan, and
	 * GR4J still does: the PE on the days it covers changed. False when the
	 * record or the caller doesn't know the series, and
	 * under a monthly PE (the series doesn't reach GR4J). Also sets
	 * `forcingChanged`.
	 */
	apanDailyChanged: boolean;
	/**
	 * The A-pan per hydro unit (engine ≥ 1.117.0, settings.apanUnits) was set,
	 * cleared or changed since a GR4J fit that ran on pan coefficient × A-pan,
	 * and GR4J still does: a unit's grid row, a unit added or taken out, or the
	 * source itself. Absent when it hasn't. Also sets `forcingChanged`.
	 */
	apanUnitsChanged?: true;
	/**
	 * The daily reference ET series (engine ≥ 1.104.0, issue #604 R5-E) was
	 * added, removed or changed since a GR4J fit that ran on a monthly PE row,
	 * and GR4J still does: the PE on the days it covers changed. False when
	 * the record or the caller doesn't know the series, and under pan
	 * coefficient × A-pan (the series doesn't reach GR4J). Also sets
	 * `forcingChanged`.
	 */
	et0DailyChanged: boolean;
	/**
	 * The monthly CHIRPS factors the run applies drifted from those the fit
	 * recorded (`forcing.chirpsFactors`) by more than CHIRPS_FACTOR_TOLERANCE
	 * in some month, with the same bias-correction mode, fit period and CHIRPS
	 * product (issue #51): the factors are fitted on every day the catchment
	 * rain and CHIRPS share, so a logger reporting beside a daily CHIRPS feed,
	 * or preliminary CHIRPS turning final, moves them run to run, and with
	 * them the rain on every gap CHIRPS fills. False when the record or the
	 * caller doesn't know the factors, and when one of those settings (or the
	 * product) changed, which forcingChanged / chirpsSourceChanged already
	 * say. Also sets `forcingChanged`.
	 */
	chirpsFactorsChanged: boolean;
	/**
	 * The catchment's rainfall station (engine ≥ 1.91.0, docs/model.md §2.4i)
	 * was assigned or removed since the fit, another station, scaling or
	 * correcting station chosen, or (when the caller gives a run's) its ratio,
	 * catchment MAP or pairing factors moved by more than 2 %. Its own caveat;
	 * also sets `forcingChanged`. Absent when not.
	 */
	catchmentStationChanged?: true;
	/**
	 * The fit ran under Fragmentation (one GR4J run on the catchment rain,
	 * split between the units), retired in engine 1.109.0 (issue #658,
	 * docs/model.md §2.4h, §2.5): every run is Per unit now (GR4J per land
	 * unit on its own rain), so the parameters were not fitted for this method.
	 * Its own caveat; also sets `forcingChanged`. Absent when not, and on a
	 * record made before `forcing` was recorded.
	 */
	methodChanged?: true;
	/**
	 * The fitted record now comes from another source, or was given in
	 * another unit, than when it was fitted (107_series_source.sql, engine ≥
	 * 1.23.0): a unit conversion error or another station changes what the
	 * parameters were fitted to. False when the record or the caller doesn't
	 * know the source.
	 */
	observedOriginChanged: boolean;
	/**
	 * The fitted record's gap filling spec changed while infilled days are
	 * scored both at the fit and now (engine ≥ 1.23.0): the filled days the fit
	 * scored aren't the ones a run scores. A change of the infilled treatment
	 * itself is qualityFlagsChanged, never this too.
	 */
	flowFillChanged: boolean;
	/**
	 * An automated fit's calibration rules (FitRecord.auto) no longer match
	 * settings.calibrationRules: the rules would now pick another way. False
	 * on a fit a person chose. A sign-off alone is no change.
	 */
	rulesChanged: boolean;
	/** An automated fit ran under draft rules, not signed off (#90): not evidence. False on a fit a person chose. */
	draftRules: boolean;
}

/**
 * How far a monthly CHIRPS factor may move from the fit's before the fit's
 * forcing counts as changed (issue #51): 2 % relative. Below it the drift of
 * a growing overlap is noise against the factors' own uncertainty (§2.4b
 * fits each on at least 90 shared days); above it the gap-filled rain moves
 * by more than a gauge's typical catch error.
 */
export const CHIRPS_FACTOR_TOLERANCE = 0.02;

/**
 * Whether two CHIRPS factor sets (the fit's and a run's, rain.ts
 * chirpsFactorSets) differ beyond the tolerance: another number of fit
 * ranges, a month with a factor on one side only, or a month whose factor
 * moved by more than CHIRPS_FACTOR_TOLERANCE of the fit's. Null (no monthly
 * correction) on both sides is the same.
 */
export function chirpsFactorsDrifted(then: readonly ChirpsFactorSet[] | null, now: readonly ChirpsFactorSet[] | null, tolerance = CHIRPS_FACTOR_TOLERANCE): boolean {
	if (!then || !now) return !then !== !now;
	if (then.length !== now.length) return true;
	return then.some((set, i) => {
		const a = set.factors;
		const b = now[i]!.factors;
		if (a.length !== b.length) return true;
		return a.some((f, m) => {
			const g = b[m];
			if (f == null || g == null) return (f == null) !== (g == null);
			return Math.abs(g - f) > tolerance * Math.abs(f);
		});
	});
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Every element of two same-length numeric arrays is `close`. */
const closeArray = (a: readonly number[] | null | undefined, b: readonly number[] | null | undefined): boolean =>
	!!a && !!b && a.length === b.length && a.every((v, i) => close(v, b[i]));

/**
 * The rain-check limits of a stored settings.dataQuality or a forcing's
 * `rainChecks`, over the defaults: absent (a record or settings from before
 * engine 1.20.0) ran the defaults, when they were engine constants.
 */
function rainChecksOf(dq: Partial<RainCheckLimits> | undefined | null): RainCheckLimits {
	return rainCheckLimits({ ...defaultDataQualitySettings(), ...(dq ?? {}) });
}

/** Settings without zeroRainRuns predate it (engine < 0.15.0): flagged zero runs ran as recorded. */
const zeroRainOf = (s: Partial<ProjectSettings>) => {
	const z = { mode: 'asRecorded', keepDry: [], missing: [], ...(s.zeroRainRuns ?? {}) } as Partial<ZeroRainSettings>;
	return { mode: z.mode, keepDry: z.keepDry, missing: z.missing };
};
/**
 * The zero-run fill threshold a 'missing'-mode fill ran with (engine ≥ 1.81.0,
 * issue #507 item 3), or null where none applied: 'asRecorded' fills
 * nothing, settings without zeroRainRuns at all ran as recorded (zeroRainOf),
 * and a fit recorded by an engine before 1.81.0 filled every flagged day.
 * Otherwise an absent field ran the default (settings saved before 1.81.0
 * keep running without it).
 */
const ZERO_RAIN_FILL_SINCE = [1, 81, 0];
const engineBefore = (v: string | undefined, since: readonly number[]): boolean => {
	const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v ?? '');
	if (!m) return false;
	for (let i = 0; i < 3; i++) if (Number(m[i + 1]) !== since[i]) return Number(m[i + 1]) < since[i]!;
	return false;
};
const fillThresholdOf = (z: Partial<ZeroRainSettings> | undefined, oldEngine = false): number | null =>
	z && (z.mode ?? 'missing') === 'missing' ? (z.fillAboveChirpsMm ?? (oldEngine ? null : ZERO_RAIN_FILL_ABOVE_CHIRPS_MM)) : null;

/**
 * The accumulation fields (engine ≥ 0.20.0), absent ones as the engine runs
 * them today ('spread', no periods). Compared only when the fit recorded them:
 * a forcing made before them has nothing to compare against.
 */
const accumulationOf = (z: Partial<ZeroRainSettings> | undefined) => ({
	accumulationMode: z?.accumulationMode ?? 'spread',
	keepReadings: z?.keepReadings ?? [],
	addAccumulations: z?.addAccumulations ?? []
});

/**
 * Whether two PE inputs give GR4J different potential evaporation: another
 * kind, or another `monthly` row. The `source` note is left out on purpose:
 * rewording where the numbers came from doesn't change what GR4J ran on, so
 * it must not ask for a refit (the fit record still keeps the note).
 */
const peChanged = (a: PeInput, b: PeInput): boolean =>
	a.kind !== b.kind || (a.kind === 'monthly' && b.kind === 'monthly' && !closeArray(a.mm, b.mm));

/**
 * Whether two areal rainfall corrections give GR4J different rain: one where
 * there was none (or the reverse), or another factor in some month. The method
 * and source note are left out, as the PE source is: rewording where a factor
 * came from doesn't change the rain the fit ran on. A correction of all 1s is
 * the same rain as none.
 */
const ONES = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
const arealRainChanged = (a: ArealRain | null, b: ArealRain | null): boolean => !closeArray(a?.factors ?? ONES, b?.factors ?? ONES);

/** The CHIRPS gap map a run under these settings applies (engine ≥ 1.53.0): only in mode 'monthly'; null = off. */
function gapMapOf(s: { chirpsQuantileMap?: unknown; chirpsBiasCorrection?: ChirpsBiasMode }): ChirpsQuantileMap | null {
	return (s.chirpsBiasCorrection ?? 'monthly') === 'monthly' ? resolveChirpsQuantileMap(s.chirpsQuantileMap, []) : null;
}

/**
 * Which of a fit's recorded forcing fields differ from the settings, or null
 * when there is nothing recorded to compare. `panCoefficient` and `apanMm`
 * count only while the settings' `pe` is `{ kind: 'pan' }`: under
 * `kind: 'monthly'` GR4J never reads them (they still drive demand and dam
 * evaporation, which aren't part of a fit's forcing). `pe` is the PE input
 * itself (engine ≥ 0.31.0; either side without one is `{ kind: 'pan' }`).
 */
function forcingDiff(
	settings: Partial<ProjectSettings>,
	record: FitRecord
): {
	panCoefficient: boolean;
	apanMm: boolean;
	pe: boolean;
	arealRain: boolean;
	chirpsBiasCorrection: boolean;
	zeroRainRuns: boolean;
	chirpsFitPeriod: boolean;
	chirpsQuantileMap: boolean;
	gapRain: boolean;
	rainSource: boolean;
	rainChecks: boolean;
	unitRain: boolean;
	apanUnits: boolean;
} | null {
	if (!record.forcing) return null;
	const pe = resolvePe(settings.pe, []);
	const panReachesGr4j = pe.kind === 'pan';
	// The A-pan per hydro unit (engine ≥ 1.117.0): under it the A-pan row isn't read, so only the units' rows compare.
	const unitsNow = apanUnitsOf(settings);
	const unitsThen = record.forcing.apanUnits ?? null;
	return {
		panCoefficient: panReachesGr4j && !closeArray(settings.panCoefficient, record.forcing.panCoefficient),
		apanMm: panReachesGr4j && !(unitsNow && unitsThen) && !closeArray(settings.apanMm, record.forcing.apanMm),
		apanUnits: panReachesGr4j && apanUnitsChanged(unitsNow, unitsThen),
		// Engine ≥ 0.31.0. A forcing without it ran pan coefficient × A-pan, so a monthly PE now is a change.
		pe: peChanged(pe, resolvePe(record.forcing.pe, [])),
		// Engine ≥ 1.13.0. A forcing without it ran with none, so a correction added since is a change.
		arealRain: arealRainChanged(resolveArealRain(settings.arealRain, []), resolveArealRain(record.forcing.arealRain, [])),
		// Absent on a forcing recorded before this field existed: nothing to compare, so never flagged.
		chirpsBiasCorrection: record.forcing.chirpsBiasCorrection !== undefined && settings.chirpsBiasCorrection !== record.forcing.chirpsBiasCorrection,
		zeroRainRuns:
			record.forcing.zeroRainRuns !== undefined &&
			(!sameJson(zeroRainOf(settings), zeroRainOf({ zeroRainRuns: record.forcing.zeroRainRuns })) ||
				(record.forcing.zeroRainRuns.accumulationMode !== undefined &&
					!sameJson(accumulationOf(settings.zeroRainRuns), accumulationOf(record.forcing.zeroRainRuns))) ||
				fillThresholdOf(settings.zeroRainRuns) !== fillThresholdOf(record.forcing.zeroRainRuns, engineBefore(record.engineVersion, ZERO_RAIN_FILL_SINCE))),
		// Engine ≥ 0.29.0; absent on an older forcing, so never flagged there.
		chirpsFitPeriod: record.forcing.chirpsFitPeriod !== undefined && !sameJson(settings.chirpsFitPeriod ?? 'all', record.forcing.chirpsFitPeriod),
		// Engine ≥ 1.53.0. A forcing without it ran without the gap map, so one turned on since is a change.
		chirpsQuantileMap: !sameJson(gapMapOf(settings), gapMapOf({ chirpsQuantileMap: record.forcing.chirpsQuantileMap, chirpsBiasCorrection: record.forcing.chirpsBiasCorrection })),
		// Engine ≥ 1.101.0. A forcing without it ran on CHIRPS alone, so a product chosen since is a change.
		gapRain: !sameJson(resolveGapRain(settings.gapRain, []), resolveGapRain(record.forcing.gapRain, [])),
		// Engine ≥ 0.30.0. A forcing without it predates rain-source periods, so it ran with none.
		rainSource: !sameJson(settings.rainSource ?? [], record.forcing.rainSource ?? []),
		// Engine ≥ 1.20.0. A forcing without it ran the defaults, so a limit changed since is a change.
		rainChecks: !sameJson(rainChecksOf(settings.dataQuality), rainChecksOf(record.forcing.rainChecks)),
		// Engine ≥ 1.78.0. A forcing without it ran on the catchment rain: before 1.109.0 under Fragmentation, a change
		// now that Per unit is the only method; from 1.109.0 a model with no land unit, which runs so still. The settings
		// alone can't tell such a fit from one whose units were given land since (the nodes aren't here): a run's own
		// fingerprint does (FitForcingNow.unitRain, unitRainChanged below), so the fit reads changed once a run has one.
		unitRain: (record.forcing.unitRain || fitFlowMethod(record) === 'fragmentation') && unitRainSettingChanged(settings.unitRain, record.forcing.unitRain ?? null, settings.rainStations)
	};
}

/**
 * Whether settings.unitRain differs from what a fit recorded of it (engine ≥
 * 1.78.0): on one side only, or another gauge MAP or MAP period. The units'
 * rules and factors depend on the model and its series too, so a run's own
 * fingerprint (FitForcingNow.unitRain) compares those. The units' station
 * assignments (`stations`, settings.rainStations) are compared with the units
 * the fit's fingerprint lists.
 */
function unitRainSettingChanged(now: unknown, then: UnitRainFingerprint | null, stations?: unknown): boolean {
	// Per unit is the only method since engine 1.109.0 (issue #658): a fit without a fingerprint ran Fragmentation.
	const u = resolveUnitRain(now, []);
	if (!then) return true;
	const gauge = u.gaugeMapMm ?? null;
	const period = u.mapPeriod ?? DEFAULT_UNIT_MAP_PERIOD;
	// The reference gauge and unit (engine ≥ 1.80.0): another one, or one on a side only.
	const ref = u.reference ?? null;
	const was = then.reference ?? null;
	const refChanged = !ref || !was ? !ref !== !was : ref.gauge !== was.gauge || ref.unitId !== was.unitId;
	return gauge !== then.gaugeMapMm || period.start !== then.mapPeriod.start || period.end !== then.mapPeriod.end || refChanged || unitStationsChanged(stations, then) || unitChirpsChoicesChanged(u.chirpsUnits, stations, then) || unitSatelliteChoicesChanged(u.satelliteUnits, then);
}

/**
 * Whether the land units' satellite rain (settings.unitRain.satelliteUnits, engine ≥ 1.126.0, issue #1007) differs from
 * what the fit's units read: another choice, or one on a side only (CHIRPS is none on both).
 */
function unitSatelliteChoicesChanged(choices: UnitRainSettings['satelliteUnits'], then: UnitRainFingerprint): boolean {
	return then.units.some((u) => (choices?.[u.nodeId] ?? null) !== (u.satellite ?? null));
}

/**
 * Whether the land units' CHIRPS drivers (settings.unitRain.chirpsUnits, engine ≥ 1.114.0) differ from the ones the
 * fit's units ran on: another correction, or one on a side only. A unit with a station runs on it, so its choice is
 * none. A choice the fit's unit couldn't run on (it had no usable CHIRPS: chirpsSource null or unusable) isn't a
 * change from the settings alone; a run's own fingerprint compares what ran.
 */
function unitChirpsChoicesChanged(choices: UnitRainSettings['chirpsUnits'], stations: unknown, then: UnitRainFingerprint): boolean {
	const units = stations && typeof stations === 'object' ? (stations as { units?: unknown }).units : null;
	const assigned = units && typeof units === 'object' && !Array.isArray(units) ? (units as Record<string, unknown>) : {};
	for (const u of then.units) {
		const c = assigned[u.nodeId] ? null : (choices?.[u.nodeId]?.correction ?? null);
		const now = c === 'bias' || c === 'raw' ? c : null;
		const was = u.chirpsChoice ?? null;
		if (now === was) continue;
		if (now !== null && was === null && (u.chirpsSource === null || u.chirpsSource === 'unusable')) continue;
		return true;
	}
	return false;
}

/**
 * Whether the land units' rainfall stations (settings.rainStations.units,
 * engine ≥ 1.91.0, §2.4i) differ from the stations the fit's units ran on:
 * a unit given a station, another one, or none, or another station
 * correcting its CHIRPS. Only units the fit's fingerprint lists are compared
 * (a unit added or removed since changes what a run's own fingerprint
 * compares); scaling and the ratio need a run's (FitForcingNow.unitRain).
 */
function unitStationsChanged(stations: unknown, then: UnitRainFingerprint): boolean {
	const units = stations && typeof stations === 'object' ? (stations as { units?: unknown }).units : null;
	const now = units && typeof units === 'object' && !Array.isArray(units) ? (units as Record<string, Partial<RainStationAssignment> | null>) : {};
	for (const u of then.units) {
		const a = now[u.nodeId];
		const station = a && typeof a.stationId === 'string' && a.stationId ? a.stationId : null;
		const was = u.rule === 'station' && u.rainKey?.startsWith(STATION_KEY_PREFIX) ? u.rainKey.slice(STATION_KEY_PREFIX.length) : null;
		if (station !== was) return true;
		if (station && u.stationPatch !== undefined && patchChainOfSetting(a?.patch, station).join('\n') !== u.stationPatch.join('\n')) return true;
		if (station && u.stationCorrectAgainst !== undefined && (typeof a?.correctAgainst === 'string' && a.correctAgainst ? a.correctAgainst : station) !== u.stationCorrectAgainst) return true;
	}
	return false;
}
const STATION_KEY_PREFIX = stationSeriesKey('');

/** The engine from which Per unit is the only flow generation method (issue #658): Fragmentation is retired. */
const PER_UNIT_ONLY_SINCE = [1, 109, 0];

/**
 * The flow generation method a fit ran under (issue #553): its forcing records
 * per-unit rain only under Per unit; null when it predates `forcing`. Before
 * engine 1.109.0 a fit without it ran under Fragmentation (or under Per unit
 * on a model with no land unit, which ran on the catchment rain as
 * Fragmentation does, and reads as it: "not fitted for this method", which is
 * what unitRainSettingChanged already said of such a fit). From 1.109.0 every
 * fit is Per unit (issue #658), a model with no land unit included. A
 * Fragmentation fit's parameters were made on other rain: methodChanged.
 */
export function fitFlowMethod(record: Pick<FitRecord, 'forcing' | 'engineVersion'>): FlowGenerationMethod | null {
	if (!record.forcing) return null;
	return record.forcing.unitRain || !engineBefore(record.engineVersion, PER_UNIT_ONLY_SINCE) ? 'perUnit' : 'fragmentation';
}

/** The two methods a fit may have run under: Per unit, and Fragmentation (retired in engine 1.109.0, issue #658; older fits only). */
export type FlowGenerationMethod = 'fragmentation' | 'perUnit';

/** What the settings don't hold but a fit's forcing depends on: the CHIRPS series' product and version now (omit when not known). */
export interface FitForcingNow {
	chirpsSource?: SeriesProvenance | null;
	/**
	 * The CHIRPS factor sets a run applied (rain.ts chirpsFactorSets of its
	 * summary.chirpsCorrection; null = no monthly correction); omit when not
	 * known (the Settings form, which has no run).
	 */
	chirpsFactors?: ChirpsFactorSet[] | null;
	/** The daily A-pan series a run would read now (null = none); omit when not known. */
	apanDaily?: ApanDailyFingerprint | null;
	/**
	 * The daily reference ET series now, fingerprinted through the record's
	 * `forcing.et0Daily.through` (et0FitWindow; null = none on or before it);
	 * omit when not known, as a run's whole-series snapshot hash can't say it.
	 */
	et0Daily?: ApanDailyFingerprint | null;
	/** The fitted record's source and unit now (null = not recorded); omit when not known. */
	observedOrigin?: SeriesOrigin | null;
	/**
	 * The catchment's rainfall station a run applied (catchmentStationFingerprint
	 * of its summary.stations; null = none); omit when not known (the Settings
	 * form: then only settings.rainStations.catchment itself is compared).
	 */
	catchmentStation?: CatchmentStationFingerprint | null;
	/**
	 * The per-unit forcing a run applied (unitRainFingerprintOfSummary of its
	 * summary.unitRain; null = catchment rain); omit when not known (the
	 * Settings form, which has no run: then only settings.unitRain itself is compared).
	 */
	unitRain?: UnitRainFingerprint | null;
}

/**
 * What a run's summary says of the rain forcing now, for fitRecordStatus's
 * `now`: the per-unit forcing (with each station unit's pairing factors,
 * from summary.stations) and the catchment's station. The one way a screen
 * with a run should build them, so a pairing's drift is never missed. A
 * summary from before engine 1.91.0 has no stations: no catchment station,
 * as it ran. Nothing without a summary (the Settings form).
 */
export function runForcingOfSummary(summary: Pick<RunSummary, 'unitRain' | 'stations'> | null | undefined): Pick<FitForcingNow, 'unitRain' | 'catchmentStation'> {
	if (!summary) return {};
	return {
		unitRain: unitRainFingerprintOfSummary(summary.unitRain, summary.stations),
		catchmentStation: catchmentStationFingerprint(summary.stations)
	};
}

/** A record's gap-fill spec, copied; null when it isn't filled (or isn't a record a spec fills). */
function fillSpecOf(fill: FlowGapFillSettings | null | undefined, kind: string): FlowGapFillSpec | null {
	const spec = kind === 'flow_observed_m3s' || kind === 'flow_logger_m3s' ? fill?.[kind] : null;
	return spec ? { ...spec } : null;
}

/**
 * Whether the filled days a fit of `kind` scored differ from those a run scores
 * now (engine ≥ 1.23.0): only when infilled days are scored both then and now
 * (settings.qualityFlags.infilled 'include') and the record's fill spec
 * changed. A change of the infilled treatment itself is qualityFlagsChanged,
 * so one change is flagged once.
 */
function flowFillDiffers(record: FitRecord, settings: Partial<ProjectSettings>, kind: string): boolean {
	const scoredThen = record.qualityFlags?.infilled === 'include';
	const scoredNow = resolveQualityFlags(settings.qualityFlags, []).infilled === 'include';
	if (!scoredThen || !scoredNow) return false;
	// A fit at a gauge read no fill (engine ≥ 1.41.0), whatever the outlet records' specs say.
	if (record.siteNodeId) return false;
	return !sameJson(record.flowGapFill?.spec ?? null, fillSpecOf(settings.flowGapFill, kind));
}

const cmpKey = (p: { kind: string; start: string; end: string; maxM3s: number }) => `${p.kind}/${p.start}/${p.end}/${p.maxM3s}`;

/** Quality-flag settings as a fit at the record's site scored with them: a gauge's record has no gauged range and no low-flow periods. */
function flagsAsScored(q: unknown, record: FitRecord): QualityFlagSettings {
	const { lowFlowPeriods, ...rest } = resolveQualityFlags(q, []);
	// The low-flow periods (engine ≥ 1.90.0) are the outlet records', as the gauged ranges are. What scores days is
	// each period's record, dates and threshold: a reworded reason or source, or another order, is no change.
	if (record.siteNodeId) return { ...rest, ratings: {} };
	const periods = (lowFlowPeriods ?? [])
		.map((p) => ({ kind: p.kind, start: p.start, end: p.end, maxM3s: p.maxM3s, reason: '', source: '' }))
		.sort((a, b) => cmpKey(a).localeCompare(cmpKey(b)));
	return periods.length ? { ...rest, lowFlowPeriods: periods } : rest;
}

/** Compare a fit record with the settings (the form, or a run's snapshot), and with the CHIRPS series' version when `now` gives it. */
export function fitRecordStatus(settings: Partial<ProjectSettings>, record: FitRecord, now: FitForcingNow = {}): FitRecordStatus {
	const kind = settings.calibrationFlowKind ?? null;
	const forcing = forcingDiff(settings, record);
	const recorded = record.forcing?.chirpsSource;
	const chirpsSourceChanged = recorded !== undefined && now.chirpsSource !== undefined && !sameProvenance(recorded, now.chirpsSource);
	// The daily A-pan reaches GR4J only through pan coefficient × A-pan, then and now.
	const apanThen = record.forcing?.apanDaily;
	const apanDailyChanged =
		record.model === 'gr4j' &&
		resolvePe(settings.pe, []).kind === 'pan' &&
		resolvePe(record.forcing?.pe, []).kind === 'pan' &&
		apanThen !== undefined &&
		now.apanDaily !== undefined &&
		!sameApanDaily(apanThen, now.apanDaily);
	// The daily reference ET reaches GR4J only under a monthly PE row, then and now.
	const et0Then = record.forcing?.et0Daily;
	const et0DailyChanged =
		record.model === 'gr4j' &&
		resolvePe(settings.pe, []).kind === 'monthly' &&
		resolvePe(record.forcing?.pe, []).kind === 'monthly' &&
		et0Then !== undefined &&
		now.et0Daily !== undefined &&
		!sameApanDaily(et0Then, now.et0Daily);
	// The catchment's rainfall station (engine ≥ 1.91.0, §2.4i): assigned or removed since the fit, another station or
	// scaling, or (when a run says what it is now) its ratio, MAP or pairing factors moving. Only on a forcing recorded.
	const stationThen = record.forcing?.catchmentStation ?? null;
	const catchmentStationChanged =
		record.forcing !== undefined &&
		(catchmentStationSettingChanged(settings.rainStations, stationThen) || (now.catchmentStation !== undefined && catchmentStationFingerprintChanged(stationThen, now.catchmentStation)));
	// The factors drifted with the settings and product the same: a change of those is said already (issue #51).
	const factorsThen = record.forcing?.chirpsFactors;
	const chirpsFactorsChanged =
		factorsThen !== undefined &&
		now.chirpsFactors !== undefined &&
		!chirpsSourceChanged &&
		!forcing?.chirpsBiasCorrection &&
		!forcing?.chirpsFitPeriod &&
		// A station put on or taken off the catchment empties or fills the factor sets: that change is said on its own.
		!catchmentStationChanged &&
		chirpsFactorsDrifted(factorsThen, now.chirpsFactors);
	// The units' rules, records and factors, when a run says what they are now (engine ≥ 1.78.0).
	const unitRainChanged = !forcing?.unitRain && now.unitRain !== undefined && record.forcing !== undefined && unitRainFingerprintChanged(record.forcing.unitRain ?? null, now.unitRain);
	// The flow generation method (issue #553): Per unit is the only one since engine 1.109.0 (issue #658), so a fit made
	// under Fragmentation, now retired, was made on other rain.
	const methodChanged = fitFlowMethod(record) === 'fragmentation';
	// Exclusions and missing periods are compared by the days they leave out inside the window the fit scored (a
	// changed window is windowChanged), sanitized as a run reads them.
	const fitWindow = scoredWindow(record.calibrationStart, record.calibrationEnd);
	const ruleYearsKept = withRuleYears(settings, record, fitWindow);
	return {
		editedParams: editedParams(settings, record),
		otherModel: (record.model as string) !== 'gr4j',
		windowChanged: (settings.calibrationStart ?? null) !== record.calibrationStart || (settings.calibrationEnd ?? null) !== record.calibrationEnd,
		// Settings that exclude the fit's exclusions and the years its rule left out (§2.10j) are the fit's own days too.
		// A record's own missing periods (engine ≥ 1.102.0) are the fit's days too: absent on either side is none.
		exclusionsChanged:
			(!sameExcludedDays(settings.calibrationExclusions, record.exclusions, fitWindow) && !ruleYearsKept) ||
			!sameJson(nonEmpty(settings.flowMissing, fitWindow), nonEmpty(record.flowMissing, fitWindow)),
		...(!ruleYearsKept && ruleYearsScored(settings.calibrationExclusions, record.auto?.ruleExclusions ?? [], fitWindow) ? { ruleYearsScored: true } : {}),
		// Compared resolved on both sides, so a stored field left at its default is no change.
		// A fit at a gauge (engine ≥ 1.41.0) read no gauged range, so a change of the outlet records' ratings is none to it.
		// The kept outliers and flat stretches (engine ≥ 1.102.0) decide the suspect days as the flags' treatments do.
		qualityFlagsChanged:
			(record.qualityFlags !== undefined && !sameJson(flagsAsScored(settings.qualityFlags, record), flagsAsScored(record.qualityFlags, record))) ||
			!sameJson(keptForFit(settings.checksKept, record.flowSeriesId), record.checksKept ?? []),
		// The record names what was fitted (the default pick resolved), so only an explicit, different choice counts.
		flowKindChanged: kind !== null && kind !== record.flowKind,
		siteChanged: (settings.calibrationSiteNodeId ?? null) !== (record.siteNodeId ?? null),
		...(catchmentStationChanged ? { catchmentStationChanged: true as const } : {}),
		...(methodChanged ? { methodChanged: true as const } : {}),
		forcingChanged:
			methodChanged ||
			catchmentStationChanged ||
			chirpsSourceChanged ||
			apanDailyChanged ||
			et0DailyChanged ||
			chirpsFactorsChanged ||
			unitRainChanged ||
			(!!forcing &&
				(forcing.panCoefficient ||
					forcing.apanMm ||
					forcing.pe ||
					forcing.arealRain ||
					forcing.chirpsBiasCorrection ||
					forcing.zeroRainRuns ||
					forcing.chirpsFitPeriod ||
					forcing.chirpsQuantileMap ||
					forcing.gapRain ||
					forcing.rainSource ||
					forcing.rainChecks ||
					forcing.unitRain ||
					forcing.apanUnits)),
		...(forcing?.apanUnits ? { apanUnitsChanged: true as const } : {}),
		chirpsSourceChanged,
		apanDailyChanged,
		et0DailyChanged,
		chirpsFactorsChanged,
		observedOriginChanged: record.observedOrigin !== undefined && now.observedOrigin !== undefined && !sameOrigin(record.observedOrigin, now.observedOrigin),
		flowFillChanged: flowFillDiffers(record, settings, record.flowKind),
		rulesChanged: !!record.auto && !sameRules(resolveCalibrationRules(settings.calibrationRules, []), resolveCalibrationRules(record.auto.rules, [])),
		draftRules: !!record.auto && !record.auto.rules?.signedOff
	};
}

/**
 * The location a stored fit record is for (engine 1.110.0, issue #659), read
 * where it is stored: `key` is the row's gauge (null for the top level, the
 * outlet's location). A record in a row with no `zone`, or a zone naming null,
 * was fitted as the calibration site before 1.110.0 and moved there by the
 * conversion (normalizeCalibrationLocations): it is that row's. `units` is
 * null when the record doesn't say (a fit made without a gauge location: every
 * unit then).
 */
export function fitRecordZone(record: Pick<FitRecord, 'zone'> | null | undefined, key: string | null): { nodeId: string | null; units: string[] | null; borrowed: string[] } {
	const z = record?.zone;
	return { nodeId: z?.nodeId ?? key, units: z ? [...z.units] : null, borrowed: [...(z?.borrowed ?? [])] };
}

/**
 * Whether a location's group changed since its fit (engine 1.110.0, issue
 * #659): a unit added or removed (a gauge ticked or unticked, a unit's
 * Parameters from changed), or one now borrowed that wasn't (or the
 * reverse). The fitted parameters were found with the old group taking the
 * candidates, so the fit is stale. False when the record doesn't say what its
 * group was (a fit made without a gauge location) and the group is every land
 * unit now.
 */
export function fitGroupChanged(record: Pick<FitRecord, 'zone'> | null | undefined, key: string | null, now: { units: readonly string[]; borrowed?: readonly string[]; allUnits?: readonly string[] }): boolean {
	const then = fitRecordZone(record, key);
	const sorted = (a: readonly string[]) => [...a].sort();
	if (then.units === null) return now.allUnits !== undefined && !sameJson(sorted(now.units), sorted(now.allUnits));
	return !sameJson(sorted(then.units), sorted(now.units)) || !sameJson(sorted(then.borrowed), sorted(now.borrowed ?? []));
}

/**
 * Were these settings' parameters fitted on the days a run scores (issue
 * #45)? Only then are the calibration statistics in-sample. `flowKind` is
 * the record the run scored (the default pick resolved). A change of forcing
 * since the fit doesn't count here, a replaced daily A-pan series included
 * (apanDailyChanged, engine ≥ 0.40.0): the days are still the ones fitted;
 * the fit record's forcingChanged says the fit may no longer hold.
 */
export function calibrationFitStatus(settings: Partial<ProjectSettings>, flowKind: CalibrationFlowKind, siteNodeId: string | null = null): CalibrationFitStatus {
	const record = resolveFitRecord(settings as Partial<ProjectSettings> & Record<string, unknown>);
	if (!record || (record.model as string) !== 'gr4j') return 'notFitted';
	const status = fitRecordStatus(settings, record);
	if (status.editedParams.length) return 'edited';
	// A fit at another site (engine ≥ 1.41.0; the run's statistics are the outlet's) scored another record's days.
	if (
		status.windowChanged ||
		status.exclusionsChanged ||
		status.ruleYearsScored ||
		status.qualityFlagsChanged ||
		record.flowKind !== flowKind ||
		(record.siteNodeId ?? null) !== siteNodeId ||
		status.flowFillChanged
	)
		return 'otherPeriod';
	return 'fitted';
}

/** Plain-language caveats for a fit record in these settings; empty when it describes them exactly. */
export function fitRecordCaveats(status: FitRecordStatus, paramLabel: (key: string) => string = (k) => k): string[] {
	const out: string[] = [];
	if (status.otherModel) out.push('The fit is of the legacy runoff model, removed in engine 1.0.0, so it does not describe the GR4J parameters.');
	if (status.editedParams.length) {
		out.push(`Parameters edited since the fit: ${status.editedParams.map(paramLabel).join(', ')}. The fit and its validation no longer describe them.`);
	}
	if (status.windowChanged) out.push('The calibration window has changed since the fit.');
	if (status.exclusionsChanged) out.push('The calibration exclusions have changed since the fit.');
	if (status.ruleYearsScored) out.push('The automated fit left some water years out by its rules, and the settings don’t exclude them, so the run’s statistics also score days the fit never saw: they are not all in-sample.');
	if (status.qualityFlagsChanged) {
		out.push('The quality-flag settings (a gauged range, a low-flow period, or how extrapolated, suspect or infilled days are scored) have changed since the fit, so it was fitted on other days. Refit before relying on the parameters.');
	}
	if (status.flowKindChanged) out.push('The calibration flow series has changed since the fit.');
	if (status.siteChanged) out.push('The calibration site has changed since the fit, so it was fitted to another gauge’s record.');
	if (status.chirpsSourceChanged) {
		out.push(
			'The CHIRPS series holds another product or version than the fit ran on, so the monthly CHIRPS factors and the rain on every day CHIRPS fills have changed. Refit before relying on the parameters.'
		);
	}
	if (status.apanDailyChanged) {
		out.push(
			'The daily A-pan evaporation series has been added, replaced or removed since the fit, so the potential evaporation GR4J runs on changed on the days it covers. GR4J’s parameters trade off against evaporation: refit before relying on them.'
		);
	}
	if (status.apanUnitsChanged) {
		out.push(
			'The A-pan per hydro unit has been set, cleared or changed since the fit (a unit’s A-pan from the grid, or which units have one), so the potential evaporation GR4J runs on changed for those units. GR4J’s parameters trade off against evaporation: refit before relying on them.'
		);
	}
	if (status.et0DailyChanged) {
		out.push(
			'The daily reference evapotranspiration series has been added, replaced or removed since the fit, so the potential evaporation GR4J runs on changed on the days it covers. GR4J’s parameters trade off against evaporation: refit before relying on them.'
		);
	}
	if (status.chirpsFactorsChanged) {
		out.push(
			`The monthly CHIRPS factors this run applies differ by more than ${CHIRPS_FACTOR_TOLERANCE * 100} % in some month from those the fit ran on: new days shared by the catchment rain and CHIRPS, or preliminary CHIRPS turned final, moved them, and with them the rain on every day CHIRPS fills. Refit, or fit the factors on fixed water years (Model settings → Rain gaps → CHIRPS gap filling → Fit ranges).`
		);
	}
	if (status.observedOriginChanged) {
		out.push('The calibration record now comes from another source, or was given in another unit, than the one the fit ran on. Check the record, then refit before relying on the parameters.');
	}
	if (status.flowFillChanged) {
		out.push('The gap filling of the calibration record has changed since the fit, so the filled days the fit read are not the ones a run reads now (Calibration → Calibration record → Flow gaps). Refit before relying on the parameters.');
	}
	if (status.draftRules) {
		out.push('Automated calibration picked this fit under draft rules, not yet signed off by the hydrologist, so it is not evidence until they are (Calibration → Fit the parameters → Calibration rules).');
	}
	if (status.rulesChanged) out.push('The calibration rules have changed since automated calibration picked this fit: run it again under the current rules.');
	if (status.catchmentStationChanged) {
		out.push(
			'The catchment’s rainfall station has changed since the fit: one was assigned or removed, another station or scaling chosen, or its MAP ratio or the monthly factors that correct the catchment CHIRPS on its gaps moved by more than 2 %. That changes the rain GR4J runs on: refit before relying on the parameters.'
		);
	}
	if (status.methodChanged) {
		out.push(
			'Parameters not fitted for this method: the fit ran under Fragmentation (one GR4J run on the catchment rain, split between the units), which is retired. Every run now makes runoff per unit, GR4J on each unit’s own rain (Model settings → Flow generation). GR4J’s parameters depend on the rain they were fitted on: refit before relying on them.'
		);
	}
	if (status.forcingChanged && !status.chirpsSourceChanged && !status.apanDailyChanged && !status.apanUnitsChanged && !status.et0DailyChanged && !status.chirpsFactorsChanged && !status.catchmentStationChanged && !status.methodChanged) {
		out.push(
			'The potential evaporation GR4J runs on (the PE input, or the pan coefficient or A-pan evaporation it is taken from), the areal rainfall correction, CHIRPS bias correction, CHIRPS fit period, CHIRPS quantile map, gap-filling product, rain-source periods, zero-rain run handling or the rain each unit runs on (runoff from each unit’s own rain, its records, MAPs and factors) has changed since the fit. GR4J’s parameters trade off against evaporation, and the areal, CHIRPS, gap-filling, rain-source and per-unit rain settings change the rain fed to it, so refit before relying on them.'
		);
	}
	return out;
}
