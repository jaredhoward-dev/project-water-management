import {
	ACCUMULATION_MODES,
	APAN_BASES,
	APAN_UNITS_MAX,
	APAN_UNIT_MONTH_MAX,
	APAN_UNITS_SOURCE_MAX,
	apanUnitsError,
	ALLOCATION_MODE_LABEL,
	ALLOCATION_MODES,
	CALIBRATION_BOUNDS,
	CALIBRATION_FLOW_KINDS,
	calibrationPriorError,
	FIT_BOUNDS,
	PRIOR_MAX_WEIGHT,
	CHIRPS_BIAS_MODES,
	CHIRPS_FIT_PERIOD_MODES,
	defaultProjectSettings,
	EXCLUSION_REASON_MAX,
	exclusionError,
	exclusionKey,
	EXCLUSIONS_MAX,
	EWR_CHARGE_SOURCES,
	EWR_NATURAL_SOURCES,
	EWR_RULE_COMPONENTS,
	EWR_RULE_POINTS_MAX,
	EWR_RULE_SCALE_MAX,
	EWR_RULE_SOURCE_MAX,
	EWR_HIGH_FLOW_DURATION_MAX,
	EWR_HIGH_FLOW_LABEL_MAX,
	EWR_HIGH_FLOW_PER_YEAR_MAX,
	EWR_HIGH_FLOWS_MAX,
	EWR_RULE_TABLES_MAX,
	EWR_RULE_UNITS,
	EWR_RULE_VALUE_MAX,
	ewrRuleListIssues,
	EWR_RULE_SOURCE_KINDS,
	ewrRuleTableIssues,
	GR4J_PARAMS,
	LOW_FLOW_MEASURES,
	LOW_VS_CHIRPS_BASELINES,
	LOW_VS_CHIRPS_MINIMUMS,
	MAX_STARTS,
	provenanceError,
	OBJECTIVES,
	PE_SOURCE_MAX,
	AREAL_RAIN_FACTOR_MAX,
	MAP_MM_MAX,
	MAP_MM_MIN,
	UNIT_RAIN_MODES,
	UNIT_CHIRPS_CORRECTIONS,
	UNIT_SATELLITE_RAINS,
	UNIT_CHIRPS_UNITS_MAX,
	unitRainError,
	unitRainFingerprintError,
	catchmentStationFingerprintError,
	AREAL_RAIN_FACTOR_MIN,
	AREAL_RAIN_METHODS,
	resolveFitRecord,
	RETIRED_CALIBRATION_KEYS,
	RETIRED_SETTINGS_KEYS,
	RUNOFF_MODELS,
	WR2012_MAX_PENALTY_WEIGHT,
	WR2012_SCALINGS,
	wr2012FlagIssues,
	wr2012PenaltyIssues,
	wr2012ReferenceIssues,
	rainSourceError,
	QM_WET_DAY_MM_MAX,
	QM_WET_DAY_MM_MIN,
	GAP_RAIN_PRODUCTS,
	ZERO_RAIN_MODES,
	ZERO_RAIN_FILL_ABOVE_CHIRPS_MAX_MM,
	zeroFlowMonthsError,
	GAP_FILL_DONORS,
	GAP_FILL_LIMITS,
	sourceError,
	ABOVE_RATING_USES,
	FLAG_USES,
	FLOW_DAY_FLAGS,
	ratingError,
	RATING_SOURCE_MAX,
	LOW_FLOW_PERIODS_MAX,
	LOW_FLOW_TEXT_MAX,
	lowFlowPeriodsError,
	ZERO_RUN_RULES,
	CALIBRATION_ZONES_MAX,
	calibrationRulesError,
	resolveCalibrationRules,
	type CalibrationRules as CalibrationRulesT,
	RULE_CASES_MAX,
	sameRules,
	sameSignOff,
	canonicalJson,
	SELECTION_TESTS,
	ON_NEW_DATA,
	SIGNED_OFF_BY_MAX,
	declaredRuleError,
	droughtRestrictionIssues,
	ewrDailySourceIssues,
	type ProjectSettings,
	isIsoDate,
	CHECKS_KEPT_MAX,
	FLOW_MISSING_RECORDS_MAX,
	parseCheckItemId,
	WARNING_KEPT_ID,
	WARNING_KEPT_ID_MAX,
	WARNING_KEPT_NOTE_MAX,
	WARNINGS_KEPT_MAX,
	CALIBRATION_RESTS,
	type CalibrationRest
} from '@water-management/engine';
import { z } from 'zod';
import type { Db } from '../db/tx.js';
import { ApiError } from '../http/errors.js';
import { AutoRunPatch } from '../runs/autoRun.js';
import { checkCalibrationLocations } from './calibrationSite.js';
import { baselineSettingsEwrRefusal } from './ewrRules.js';
import { checkOutcomeSite, OutcomesPatch, resolveOutcomes } from './outcomeSettings.js';
import { OutlookPatch } from './outlookSettings.js';
import { ResponsibleAuthorityPatch } from './authoritySettings.js';
import { checkEwrHeadline, EwrHeadlinePatch } from './ewrHeadlineSettings.js';
import { ReferenceGaugePatch } from './referenceGaugeSettings.js';
import { checkRainStations, checkUnitChirpsDrivers, checkUnitSatelliteRain, RainStations, remapRainStations } from './rainStationSettings.js';
import { checkFlowMissing, remapForcingIds } from './flowMissingSettings.js';
import { localDate } from './timeZone.js';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Stored settings merged over the defaults (one level deep for nested
 * objects), so clients always see every field even after the engine adds new
 * ones. Unknown stored keys are kept.
 */
export function mergeSettings(stored: unknown): ProjectSettings {
	const base = defaultProjectSettings() as unknown as Json;
	const raw = isObj(stored) ? stored : {};
	const out: Json = { ...base, ...raw };
	for (const [k, v] of Object.entries(base)) {
		if (isObj(v) && isObj(raw[k])) out[k] = { ...v, ...(raw[k] as Json) };
	}
	return withoutLegacyRunoff(out) as unknown as ProjectSettings;
}

/**
 * Settings with what the legacy runoff model left behind removed (engine
 * 1.0.0, issue #16; migration 064 does the same to the stored rows): the
 * model is GR4J, the calibration group loses the legacy model's keys, and a
 * fit of the legacy model is dropped. A retired setting (RETIRED_SETTINGS_KEYS,
 * engine ≥ 1.105.0) is dropped too. A run's snapshot comes from here
 * (runs/execute.ts), and a snapshot that names any model but 'gr4j' reads as
 * a legacy run, so a project still stored as 'legacy' must not reach one.
 */
function withoutLegacyRunoff(s: Json): Json {
	s.runoffModel = 'gr4j';
	// Retired settings (engine RETIRED_SETTINGS_KEYS: ewrSplit, issue #615, 265_retire_ewr_split.sql strips the rows;
	// flowShareMethod and hiLoSplit, issue #616, 266_retire_flow_share_method.sql).
	for (const k of RETIRED_SETTINGS_KEYS) delete s[k];
	if (isObj(s.calibration)) s.calibration = withoutRetiredCalibration(s.calibration);
	if (isObj(s.fitRecord) && s.fitRecord.model !== 'gr4j') s.fitRecord = null;
	return s;
}

function withoutRetiredCalibration(c: Json): Json {
	const out = { ...c };
	for (const k of RETIRED_CALIBRATION_KEYS) delete out[k];
	return out;
}

/**
 * Why the Reserve rule tables name the outlet twice, or null: one keyed null
 * ("the outlet") beside one keyed by the outlet node's own id. The run treats
 * the two as one site and uses neither (engine ≥ 1.69.0, model.md §2.9c), so
 * a save that carries both would drop the outlet's compliance silently.
 */
export function ewrOutletTableError(ewrRules: unknown, outletIds: readonly string[]): string | null {
	const tables = Array.isArray(ewrRules) ? ewrRules.filter(isObj) : [];
	const byNull = tables.some((t) => t.siteNodeId === null || t.siteNodeId === undefined);
	const byId = tables.some((t) => typeof t.siteNodeId === 'string' && outletIds.includes(t.siteNodeId));
	return byNull && byId ? 'ewrRules: two Reserve rule tables for the outlet (one for "the outlet" and one keyed by the outlet hydrological unit): keep one' : null;
}

/**
 * Stored settings for a copy whose nodes got fresh ids (POST /projects/:id/copy,
 * `ids` old → new): each EWR rule table's site (engine ≥ 0.21.0) and the
 * outcome matrix's site (settings.outcomes.siteNodeId, issue #53 R4) follow
 * their node, as do the headline location's pointer (settings.calibrationSiteNodeId,
 * engine ≥ 1.41.0) and the site its fit record was scored at, each calibration location's row,
 * each unit's Parameters from (both its unit and its location, issue #659) and the regional
 * prior's targets. A site not in the map (already dangling) is left as it was, so
 * the copy's runs warn about it as the original's do. Anything else is
 * unchanged.
 */
export function remapSettingNodeIds(stored: unknown, ids: ReadonlyMap<string, string>): Json {
	const s: Json = isObj(stored) ? { ...stored } : {};
	if (Array.isArray(s.ewrRules)) {
		s.ewrRules = s.ewrRules.map((t: unknown) =>
			isObj(t) && typeof t.siteNodeId === 'string' && ids.has(t.siteNodeId) ? { ...t, siteNodeId: ids.get(t.siteNodeId) } : t
		);
	}
	if (isObj(s.outcomes) && typeof s.outcomes.siteNodeId === 'string' && ids.has(s.outcomes.siteNodeId)) {
		s.outcomes = { ...s.outcomes, siteNodeId: ids.get(s.outcomes.siteNodeId) };
	}
	// The site the results are judged by (settings.ewrHeadline, issue #444) follows its node too.
	if (isObj(s.ewrHeadline) && typeof s.ewrHeadline.siteNodeId === 'string' && ids.has(s.ewrHeadline.siteNodeId)) {
		s.ewrHeadline = { ...s.ewrHeadline, siteNodeId: ids.get(s.ewrHeadline.siteNodeId) };
	}
	// The drought restriction rule's dams, units and EWR site (engine ≥ 1.54.0) follow their nodes too.
	if (isObj(s.droughtRestriction)) {
		const r = { ...s.droughtRestriction };
		const map = (list: unknown) => (Array.isArray(list) ? list.map((id) => (typeof id === 'string' && ids.has(id) ? ids.get(id) : id)) : list);
		if (r.damNodeIds !== undefined) r.damNodeIds = map(r.damNodeIds);
		if (r.nodeIds !== undefined) r.nodeIds = map(r.nodeIds);
		if (isObj(r.ewrTrigger) && typeof r.ewrTrigger.siteNodeId === 'string' && ids.has(r.ewrTrigger.siteNodeId)) r.ewrTrigger = { ...r.ewrTrigger, siteNodeId: ids.get(r.ewrTrigger.siteNodeId) };
		s.droughtRestriction = r;
	}
	// The unit-rain reference (engine ≥ 1.80.0, issue #500): its unit, and a unit's own gauge named by its key.
	if (isObj(s.unitRain) && isObj(s.unitRain.reference)) {
		const ref = { ...s.unitRain.reference };
		if (typeof ref.unitId === 'string' && ids.has(ref.unitId)) ref.unitId = ids.get(ref.unitId);
		const at = typeof ref.gauge === 'string' ? ref.gauge.indexOf('@') : -1;
		if (at > 0 && ids.has((ref.gauge as string).slice(at + 1))) ref.gauge = `${(ref.gauge as string).slice(0, at)}@${ids.get((ref.gauge as string).slice(at + 1))}`;
		s.unitRain = { ...s.unitRain, reference: ref };
	}
	// The units whose driver is their own CHIRPS (engine ≥ 1.114.0): keyed by node id.
	if (isObj(s.unitRain) && isObj(s.unitRain.chirpsUnits)) {
		s.unitRain = { ...s.unitRain, chirpsUnits: Object.fromEntries(Object.entries(s.unitRain.chirpsUnits).map(([id, c]) => [ids.get(id) ?? id, c])) };
	}
	// Each unit's satellite rain (engine ≥ 1.126.0, issue #1007): keyed by node id.
	if (isObj(s.unitRain) && isObj(s.unitRain.satelliteUnits)) {
		s.unitRain = { ...s.unitRain, satelliteUnits: Object.fromEntries(Object.entries(s.unitRain.satelliteUnits).map(([id, c]) => [ids.get(id) ?? id, c])) };
	}
	// Each unit's own A-pan (engine ≥ 1.117.0): keyed by node id.
	if (isObj(s.apanUnits) && isObj(s.apanUnits.units)) {
		s.apanUnits = { ...s.apanUnits, units: Object.fromEntries(Object.entries(s.apanUnits.units).map(([id, row]) => [ids.get(id) ?? id, row])) };
	}
	// The rainfall stations' units (issue #553): the units given a station and the unit each station stands in.
	if (isObj(s.rainStations)) s.rainStations = remapRainStations(s.rainStations, ids);
	// The headline location's pointer (engine ≥ 1.41.0 the calibration site; since 1.110.0, issue #659, the headline).
	if (typeof s.calibrationSiteNodeId === 'string' && ids.has(s.calibrationSiteNodeId)) s.calibrationSiteNodeId = ids.get(s.calibrationSiteNodeId);
	if (isObj(s.fitRecord)) s.fitRecord = remapFitRecordNodes(s.fitRecord, ids);
	// The calibration zones (issue #555): each row's gauge, and its fit record's site and zone.
	if (Array.isArray(s.calibrationZones)) {
		s.calibrationZones = s.calibrationZones.map((z: unknown) => {
			if (!isObj(z)) return z;
			const out = { ...z };
			if (typeof out.nodeId === 'string' && ids.has(out.nodeId)) out.nodeId = ids.get(out.nodeId);
			if (isObj(out.fitRecord)) out.fitRecord = remapFitRecordNodes(out.fitRecord, ids);
			return out;
		});
	}
	// Each land unit's Parameters from (engine 1.110.0, issue #659): the unit and the location it takes them from.
	if (isObj(s.unitParamsFrom)) {
		s.unitParamsFrom = Object.fromEntries(
			Object.entries(s.unitParamsFrom).map(([u, t]) => [ids.get(u) ?? u, typeof t === 'string' && ids.has(t) ? ids.get(t) : t])
		);
	}
	// The regional-prior start records' targets (issue #622): the location's gauge and its units.
	if (Array.isArray(s.gr4jPrior)) {
		s.gr4jPrior = s.gr4jPrior.map((r: unknown) => {
			if (!isObj(r) || !isObj(r.provenance) || !isObj(r.provenance.target)) return r;
			return { ...r, provenance: { ...r.provenance, target: remapTarget(r.provenance.target, ids) } };
		});
	}
	return s;
}

/** A prior target's gauge and units ({ zoneNodeId, units }), following their nodes. */
function remapTarget(t: Json, ids: ReadonlyMap<string, string>): Json {
	const out = { ...t };
	if (typeof out.zoneNodeId === 'string' && ids.has(out.zoneNodeId)) out.zoneNodeId = ids.get(out.zoneNodeId);
	if (Array.isArray(out.units)) out.units = out.units.map((u: unknown) => (typeof u === 'string' && ids.has(u) ? ids.get(u) : u));
	return out;
}

/** A fit record's site, and its zone's gauge and units (issue #555), following their nodes. */
function remapFitRecordNodes(r: Json, ids: ReadonlyMap<string, string>): Json {
	const out = { ...r };
	if (typeof out.siteNodeId === 'string' && ids.has(out.siteNodeId)) out.siteNodeId = ids.get(out.siteNodeId);
	if (isObj(out.zone)) {
		const z = { ...out.zone };
		const map = (list: unknown[]) => list.map((u: unknown) => (typeof u === 'string' && ids.has(u) ? ids.get(u) : u));
		if (typeof z.nodeId === 'string' && ids.has(z.nodeId)) z.nodeId = ids.get(z.nodeId);
		if (Array.isArray(z.units)) z.units = map(z.units);
		// The units borrowed into the location's group (engine 1.110.0, issue #659).
		if (Array.isArray(z.borrowed)) z.borrowed = map(z.borrowed);
		out.zone = z;
	}
	// Its forcing's fingerprints name units (the per-unit rain's, each unit's A-pan): they follow too, or the copy's fit
	// would read "Forcing changed since fit".
	if (isObj(out.forcing)) out.forcing = remapForcingIds(out.forcing, ids);
	return out;
}

/**
 * Settings replaced whole by a patch, never merged: a fit record describes
 * one fit, and a PE input is one kind or the other (merging `{ kind: 'pan' }`
 * over a stored monthly row would keep a stale `mm` and `source`), and an
 * areal rainfall correction (engine ≥ 1.13.0) is one set of factors with its
 * own source. The declared uncertainty rule (issue #71) is one rule: a patch
 * that changed one threshold must not keep another from an older one. So is
 * the drought restriction rule (engine ≥ 1.54.0): a level left out is gone.
 * And the EWR headline choice (issue #444): a site kept from a rule-table
 * choice under `{ source: 'pragmatic' }` would be a field no choice has. So
 * is the daily outlet EWR's source (engine ≥ 1.77.0, issue #455): its tables
 * are one set, entered together. And the rainfall stations' assignments
 * (issue #553): a unit left out of a save is unassigned, not kept. And each
 * flow record's missing periods (issue #611): a record left out has none.
 * And the units' Parameters from (issue #659): a unit left out takes its own
 * zone's.
 */
export const REPLACED_WHOLE: ReadonlySet<string> = new Set(['apanUnits', 'fitRecord', 'pe', 'arealRain', 'chirpsQuantileMap', 'gapRain', 'calibrationRules', 'evidenceUncertaintyRule', 'droughtRestriction', 'ewrHeadline', 'ewrDailySource', 'unitRain', 'rainStations', 'flowMissing', 'unitParamsFrom', 'referenceGauge']);

/**
 * settings.calibrationRules after a save (engine ≥ 1.25.0, issue #153): the
 * revision is the server's, whatever the client sent. A save that changes a
 * rule adds 1 to it and clears the sign-off, which covered the rules as they
 * were, unless the same save records a new sign-off (one that differs from
 * the stored one). A save that only signs off, or changes nothing, keeps the
 * revision.
 */
export function nextCalibrationRules(stored: unknown, sent: unknown): CalibrationRulesT {
	const before = resolveCalibrationRules(stored, []);
	const next = resolveCalibrationRules({ ...(isObj(sent) ? sent : {}), revision: before.revision }, []);
	if (sameRules(before, next)) return next;
	const newSignOff = !sameSignOff(next.signedOff, before.signedOff);
	return { ...next, revision: before.revision + 1, signedOff: newSignOff ? next.signedOff : null };
}

/**
 * What a save does to the rules' sign-off: records a new one (its rules
 * carry one that isn't the stored one; the route stamps today's date and
 * audits it with the signed-in account), withdraws it (the stored one is
 * gone and no rule changed; audited too), or neither (a rule change that
 * clears it is in the settings history already).
 */
export function signOffChange(stored: unknown, next: ProjectSettings): 'signed' | 'withdrawn' | null {
	const was = resolveCalibrationRules(stored && typeof stored === 'object' ? (stored as Record<string, unknown>).calibrationRules : undefined, []);
	const now = next.calibrationRules;
	if (now?.signedOff && !sameSignOff(now.signedOff, was.signedOff)) return 'signed';
	if (was.signedOff && !now?.signedOff && now && sameRules(was, now)) return 'withdrawn';
	return null;
}

/**
 * A settings patch applied over the stored settings: top-level keys replace,
 * and nested objects (gr4j, dataQuality, wr2012, …) merge one level deep, so
 * patching one field of a group never resets the group's other stored fields.
 * The fit record is replaced whole, and its `editedParams` recomputed from the
 * resulting parameters (a client can neither hide an edit nor invent one).
 */
export function patchSettings(stored: unknown, patch: Json): ProjectSettings {
	const current = mergeSettings(stored) as unknown as Json;
	const out: Json = { ...current, ...patch };
	for (const [k, v] of Object.entries(patch)) {
		if (!REPLACED_WHOLE.has(k) && isObj(v) && isObj(current[k])) out[k] = { ...(current[k] as Json), ...v };
	}
	if ('calibrationRules' in patch) out.calibrationRules = nextCalibrationRules(current.calibrationRules, patch.calibrationRules);
	out.fitRecord = resolveFitRecord(out as Partial<ProjectSettings> & Json);
	// Each zone's fit record too, against the zone's own parameters (issue #555). An empty list where none is stored
	// is no change (both are no zone), so it isn't stored: a run-policy-only save then still leaves updated_at alone.
	if (Array.isArray(out.calibrationZones)) {
		if (!out.calibrationZones.length && current.calibrationZones === undefined) delete out.calibrationZones;
		else out.calibrationZones = out.calibrationZones.map((z: unknown) => resolveZoneFitRecord(out.gr4j, z));
	}
	return out as unknown as ProjectSettings;
}

/** A calibration zone row with its fit record's `editedParams` recomputed against the zone's parameters (the catchment's where it has none). */
export function resolveZoneFitRecord(gr4j: unknown, z: unknown): unknown {
	if (!isObj(z) || !isObj(z.fitRecord)) return z;
	const params = { ...(isObj(gr4j) ? gr4j : {}), ...(isObj(z.gr4j) ? z.gr4j : {}) };
	return { ...z, fitRecord: resolveFitRecord({ gr4j: params, fitRecord: z.fitRecord } as unknown as Partial<ProjectSettings> & Json) };
}

/**
 * Why a save can't store this automated fit (FitRecord.auto), or null. The
 * server computes automated fits and writes their records itself
 * (calibration/store.ts applyCalibration), so a save may only carry the
 * stored record back as it was; any new or altered `auto` is refused (issue
 * #153). `stored` is the project's settings before the save, `next` what the
 * save produces.
 */
export function autoFitRecordError(stored: ProjectSettings, next: ProjectSettings): string | null {
	const refused =
		'an automated fit is applied by the server from its own run of the calibration rules (POST /projects/:id/auto-calibrations/:calibrationId/apply), never written directly';
	if (!sameAuto(stored.fitRecord, next.fitRecord)) return refused;
	// A headline gauge's automated fit lives in its row (engine 1.110.0, issue #659): the same rule, row by row.
	const wasRows = new Map((stored.calibrationZones ?? []).map((z) => [z.nodeId, z.fitRecord]));
	for (const z of next.calibrationZones ?? []) if (!sameAuto(wasRows.get(z.nodeId), z.fitRecord)) return refused;
	return null;
}

/** Whether `rec` is no automated fit, or the stored one as it was. */
function sameAuto(was: ProjectSettings['fitRecord'] | undefined, rec: ProjectSettings['fitRecord'] | undefined): boolean {
	if (!rec?.auto) return true;
	return !!was && was.fittedAt === rec.fittedAt && was.seed === rec.seed && canonicalJson(was.auto ?? null) === canonicalJson(rec.auto);
}

/**
 * Why an automated fit record doesn't belong with these rules, or null: it
 * ran under another revision, or rules whose content or sign-off differ, or
 * its parameters aren't the kept case's (a client can't claim one case and
 * store another). The fit itself runs in the browser, so the scores it
 * reports can't be re-checked here; the rules they were chosen by can.
 */
function autoRecordMismatch(rec: NonNullable<ProjectSettings['fitRecord']>, rules: ReturnType<typeof resolveCalibrationRules>, which: 'saved' | 'file’s'): string | null {
	const auto = rec.auto!;
	const ran = auto.rules;
	if (ran.revision !== rules.revision)
		return `this automated fit ran under calibration rules revision ${ran.revision}, but the ${which} rules are revision ${rules.revision}: run it again under the ${which} rules`;
	if (!sameRules(ran, rules) || !sameSignOff(ran.signedOff, rules.signedOff))
		return `this automated fit ran under other calibration rules than the ${which} revision ${rules.revision} (their content or sign-off differs): run it again under the ${which} rules`;
	const kept = auto.cases[auto.chosen];
	if (!kept?.params || rec.free.some((k) => kept.params![k] !== rec.params[k]))
		return 'the fit record’s parameters are not those of the case the calibration rules kept';
	return null;
}

/** Why an imported project's automated fit record doesn't match the file's own calibration rules, or null. */
export function importedAutoFitError(settings: Record<string, unknown>): string | null {
	const rules = resolveCalibrationRules(settings.calibrationRules, []);
	// The top level's, and (engine 1.110.0, issue #659) a headline gauge's row's.
	const rows = Array.isArray(settings.calibrationZones) ? (settings.calibrationZones as { fitRecord?: ProjectSettings['fitRecord'] }[]) : [];
	for (const rec of [settings.fitRecord as ProjectSettings['fitRecord'] | undefined, ...rows.map((z) => z?.fitRecord)]) {
		if (!rec?.auto) continue;
		const err = autoRecordMismatch(rec, rules, 'file’s');
		if (err) return err;
	}
	return null;
}

const monthly = z.array(z.number().finite()).length(12);
/** 12 monthly values ≥ 0: a negative A-pan or pragmatic EWR month is refused (engine ≥ 1.69.0, ER-17); migration 187 clamped stored rows. */
const monthlyNonNeg = z.array(z.number().finite().min(0)).length(12);

const dqDays = (min: number) => z.number().int().min(min).max(366);
/** The zero-run and low-vs-CHIRPS limits (engine RAIN_CHECK_KEYS): also recorded in a fit's forcing. */
const RainChecks = z.object({
	zeroRunRule: z.enum(ZERO_RUN_RULES),
	zeroRunMinWetDays: dqDays(1),
	zeroRunUsualShare: z.number().gt(0).max(1),
	zeroRunMinDays: dqDays(1),
	zeroRunChirpsCheck: z.boolean(),
	lowVsChirpsRatio: z.number().gt(0).lt(1),
	lowVsChirpsBaseline: z.enum(LOW_VS_CHIRPS_BASELINES),
	lowVsChirpsMinimum: z.enum(LOW_VS_CHIRPS_MINIMUMS)
});
/** settings.dataQuality, any subset (the engine's resolveDataQuality ranges). */
const DataQualityPatch = z
	.object({
		agreementMinRatio: z.number().gt(0).max(1),
		agreementMaxRatio: z.number().min(1).max(100),
		agreementMinDays: dqDays(1),
		outlierFactorRain: z.number().gt(1).max(1000),
		outlierFactorFlow: z.number().gt(1).max(1000),
		flatlineRainDays: dqDays(2),
		flatlineEvapDays: dqDays(2),
		flatlineFlowMinDays: dqDays(2),
		flatlineFlowMaxDays: dqDays(2),
		...RainChecks.shape
	})
	.partial()
	.strict();

/**
 * The cross-field rule of settings.dataQuality, on the settings a patch
 * produces: the flow flat-line cap can't be below its floor. null when fine.
 */
export function dataQualityPatchError(settings: Pick<ProjectSettings, 'dataQuality'>): string | null {
	const dq = settings.dataQuality;
	return dq.flatlineFlowMaxDays < dq.flatlineFlowMinDays
		? `settings.dataQuality: the flow flat-line cap (${dq.flatlineFlowMaxDays} days) can't be below its floor (${dq.flatlineFlowMinDays} days)`
		: null;
}

/**
 * Licence data never drives the baseline (issue #507, docs/allocations.md §
 * Allocation modes): a project's own settings compare registered volumes
 * only. The engine's `cap` and `fullAllocation` modes stay, for scenarios
 * (a `settings.set` op on `allocationMode`, docs/scenarios.md).
 */
export const BASELINE_ALLOCATION_MODE_ERROR =
	"settings.allocationMode: the baseline only compares registered volumes ('none'); capping use at them or a full allocation is a scenario (settings.set allocationMode), since licence data never drives the baseline";

/** A settings patch's refusal: any baseline allocation mode but 'none' (PATCH /projects/:id). */
export function baselineAllocationModeError(patch: { allocationMode?: unknown } | undefined): string | null {
	return patch?.allocationMode !== undefined && patch.allocationMode !== 'none' ? BASELINE_ALLOCATION_MODE_ERROR : null;
}

/**
 * Settings arriving from outside a save (an import, a copy, a restore of an
 * older revision or of a run's inputs, which may be a scenario's): a baseline
 * allocation mode other than 'none' becomes 'none', and the returned note says
 * so for the revision's reason. Null (nothing changed) otherwise. Mutates
 * and returns nothing else: the caller stores `settings` as it was given.
 */
export function normaliseBaselineAllocationMode(settings: Record<string, unknown>): string | null {
	const mode = settings.allocationMode;
	if (mode === undefined || mode === null || mode === 'none') return null;
	settings.allocationMode = 'none';
	const label = (ALLOCATION_MODE_LABEL as Record<string, string>)[String(mode)] ?? String(mode);
	return `Allocation mode “${label}” set to compare only: licence data never drives the baseline (a cap or a full allocation is a scenario).`;
}

/**
 * WR2012 reference data (engine reference/wr2012.ts), entered by the user:
 * every field required (the MAP may be null), plus the engine's plausibility
 * checks — the MAR within the rain on the quaternary when its MAP is given,
 * and the 12 monthly means (Mm³ per month) adding up to the MAR within 5 %.
 */
/**
 * Where the reference's quaternary was looked up on the map (engine
 * Wr2012Lookup, docs/maps.md § Quaternary lookup): the point, the code found
 * there and the feature the point came from as it stood, so the Map's Checks
 * can flag the reference after that feature is redrawn. Provenance only.
 */
const Wr2012Lookup = z
	.object({
		point: z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]),
		code: z.string().trim().min(1).max(16),
		feature: z
			.object({
				id: z.string().uuid(),
				kind: z.enum(['catchment_boundary', 'gauge']),
				updatedAt: z.iso.datetime({ offset: true }),
				areaM2: z.number().min(0).max(1e13).nullable(),
				// The boundary's outline hash (geo/geomHash.ts, followups F7); absent before it was recorded.
				geomHash: z
					.string()
					.regex(/^[0-9a-f]{32}$/)
					.optional()
			})
			.strict()
			.nullable()
	})
	.strict();
const Wr2012Reference = z
	.object({
		quaternary: z.string().trim().min(1).max(16),
		areaKm2: z.number().positive().max(1e6),
		marMm3: z.number().min(0).max(1e6),
		monthlyMm3: z.array(z.number().min(0).max(1e6)).length(12),
		periodStart: z.number().int().min(1800).max(2200),
		periodEnd: z.number().int().min(1800).max(2200),
		mapMm: z.number().positive().max(20_000).nullable(),
		source: z.string().trim().min(1).max(500),
		lookup: Wr2012Lookup.nullable().optional()
	})
	.strict()
	.superRefine((r, ctx) => {
		for (const i of wr2012ReferenceIssues(r)) ctx.addIssue({ code: 'custom', path: [i.field], message: i.message });
	});
const pct = z.number().gt(0).max(1000);
const Wr2012Flags = z
	.object({ notePct: pct, queryPct: pct, queryWetterPct: pct, unusablePct: pct })
	.strict()
	.superRefine((f, ctx) => {
		for (const i of wr2012FlagIssues(f)) ctx.addIssue({ code: 'custom', path: [i.field], message: i.message });
	});
/**
 * The calibration penalty group: a weight, plus an optional MAR band
 * (marLowMm3 / marHighMm3, engine reference/wr2012.ts) — both or neither, low
 * ≤ high — used instead of the single scaled WR2012 MAR when two published
 * estimates disagree (issue #4 phase 6).
 */
const Wr2012CalibrationPenalty = z
	.object({
		enabled: z.boolean(),
		weight: z.number().min(0).max(WR2012_MAX_PENALTY_WEIGHT),
		marLowMm3: z.number().min(0).max(1e6).nullable(),
		marHighMm3: z.number().min(0).max(1e6).nullable()
	})
	.strict()
	.superRefine((p, ctx) => {
		for (const i of wr2012PenaltyIssues(p)) ctx.addIssue({ code: 'custom', path: [i.field], message: i.message });
	});
/**
 * A Reserve rule table for one EWR site (engine reserve/rules.ts, model.md
 * §2.9c): the shape here, then the engine's own checks (rising % points, 12
 * rows × points, natural flows when they are the source), so the form, the
 * API and the run agree on what is usable. siteNodeId null = the outlet; that
 * it names a gauge is checked by the run, which knows the network.
 */
const ruleGrid = z.array(z.array(z.number().finite().min(0).max(EWR_RULE_VALUE_MAX)).max(EWR_RULE_POINTS_MAX)).length(12);
/**
 * A freshet or flood component (engine ≥ 0.33.0, model.md §2.9d); the ranges
 * and the "fits in a year" check are the engine's (ewrRuleTableIssues).
 */
const EwrHighFlow = z
	.object({
		label: z.string().trim().min(1).max(EWR_HIGH_FLOW_LABEL_MAX),
		months: z.array(z.number().int().min(1).max(12)).min(1).max(12),
		peakM3s: z.number().finite().gt(0).max(EWR_RULE_VALUE_MAX),
		durationDays: z.number().int().min(1).max(EWR_HIGH_FLOW_DURATION_MAX),
		perYear: z.number().int().min(1).max(EWR_HIGH_FLOW_PER_YEAR_MAX)
	})
	.strict();
const EwrRuleTable = z
	.object({
		siteNodeId: z.string().min(1).max(100).nullable(),
		source: z.string().trim().min(1).max(EWR_RULE_SOURCE_MAX),
		// Engine ≥ 1.5.0 (WP-3.7), optional so a table saved before stays valid: gazetted, desktop or other.
		sourceKind: z.enum(EWR_RULE_SOURCE_KINDS).nullable().optional(),
		// ER9 (issue #71), optional: the recommended ecological category, "A" … "F" or a band like "B/C" (ewrRuleTableIssues checks the form).
		category: z.string().max(3).nullable().optional(),
		component: z.enum(EWR_RULE_COMPONENTS),
		unit: z.enum(EWR_RULE_UNITS),
		points: z.array(z.number().finite()).max(EWR_RULE_POINTS_MAX),
		ewr: ruleGrid,
		naturalSource: z.enum(EWR_NATURAL_SOURCES),
		natural: ruleGrid.nullable(),
		scale: z.number().finite().gt(0).max(EWR_RULE_SCALE_MAX),
		// Engine ≥ 0.33.0, both optional so a table saved before stays valid: the low-flow grid of a total table, and the high-flow components.
		lowFlow: ruleGrid.nullable().optional(),
		highFlows: z.array(EwrHighFlow).max(EWR_HIGH_FLOWS_MAX).optional(),
		// Engine ≥ 1.11.0 (issue #46), optional: the determination's natural MAR at the site, Mm³/a, for the run's nMAR check.
		naturalMarMcm: z.number().finite().gt(0).max(EWR_RULE_VALUE_MAX).nullable().optional()
	})
	.strict()
	.superRefine((t, ctx) => {
		for (const i of ewrRuleTableIssues(t)) ctx.addIssue({ code: 'custom', path: [i.field], message: i.message });
	});
const EwrRuleList = z
	.array(EwrRuleTable)
	.max(EWR_RULE_TABLES_MAX)
	.superRefine((list, ctx) => {
		const err = ewrRuleListIssues(list);
		if (err) ctx.addIssue({ code: 'custom', message: err });
	});
const bounded = (key: string) => {
	const p = GR4J_PARAMS.find((x) => x.key === key)!;
	return z.number().min(p.min).max(p.max);
};
// A date that exists (engine ≥ 1.69.0: 2001-02-29 no longer runs as 1 March).
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => isIsoDate(s), 'not a calendar date');

/**
 * A dated period with a reason: a whole water year, or a date range (engine
 * calibrate/provenance.ts). Calibration exclusions and the zero-rain run
 * periods share it. The engine's own check (real dates, start ≤ end) runs
 * too, so the two can't disagree.
 */
const datedPeriod = (noun: string) => {
	const reason = z.string().trim().min(1, `a ${noun} needs a reason`).max(EXCLUSION_REASON_MAX);
	return z
		.union([
			z.object({ waterYear: z.number().int().min(1800).max(2200), reason }).strict(),
			z.object({ start: isoDate, end: isoDate, reason }).strict()
		])
		.superRefine((x, ctx) => {
			const err = exclusionError(x);
			if (err) ctx.addIssue({ code: 'custom', message: `${noun} ${err}` });
		});
};

/** At most EXCLUSIONS_MAX, and no period listed twice. */
const periodList = (noun: string) =>
	z
		.array(datedPeriod(noun))
		.max(EXCLUSIONS_MAX)
		.refine((list) => new Set(list.map(exclusionKey)).size === list.length, `a ${noun} period is listed twice`);

export const CalibrationExclusion = datedPeriod('calibration exclusion');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * settings.flowMissing (engine ≥ 1.102.0, issue #611, recordPeriods.ts):
 * series id → that flow record's periods treated as missing, each a dated
 * period with a reason as the calibration exclusions' are. At most
 * EXCLUSIONS_MAX a record and FLOW_MISSING_RECORDS_MAX records: a save past
 * either is refused, never cut. Replaced whole (REPLACED_WHOLE); the route
 * checks the ids are flow records of the project (flowMissingSettings.ts).
 */
export const FlowMissing = z
	.record(
		z.string(),
		z
			.array(datedPeriod('flow missing period'))
			.max(EXCLUSIONS_MAX, `flow missing periods: at most ${EXCLUSIONS_MAX} periods a record; merge neighbouring periods into one`)
			.refine((list) => new Set(list.map(exclusionKey)).size === list.length, 'a flow missing period is listed twice for one record')
	)
	.superRefine((r, ctx) => {
		const keys = Object.keys(r);
		if (keys.some((k) => !UUID.test(k))) ctx.addIssue({ code: 'custom', message: 'flow missing periods: a flow record is named by its series id' });
		if (keys.length > FLOW_MISSING_RECORDS_MAX) ctx.addIssue({ code: 'custom', message: `flow missing periods: at most ${FLOW_MISSING_RECORDS_MAX} flow records` });
	});

/** A data-check item id (engine checkItems.ts): `<check>:<series id>:<start>:<end>`, two real dates in order. */
const CheckItemId = z
	.string()
	.max(100)
	.refine((id) => /^[a-z][a-z0-9]{0,31}:[0-9a-f-]{36}:/i.test(id) && UUID.test(id.split(':')[1] ?? '') && parseCheckItemId(id) !== null, 'a kept data check is named by its item id, <check>:<series id>:<start>:<end>');

/**
 * settings.checksKept (engine ≥ 1.102.0, issue #611): the data-check items
 * kept as recorded, each once, at most CHECKS_KEPT_MAX (refused past it,
 * never cut). Only a kept outlier or flat stretch of a flow record changes a
 * run (its days aren't suspect).
 */
export const ChecksKept = z
	.array(CheckItemId)
	.max(CHECKS_KEPT_MAX, `kept data checks: at most ${CHECKS_KEPT_MAX}; reopen some before keeping more`)
	.refine((list) => new Set(list).size === list.length, 'a kept data check is listed twice');

/**
 * settings.warningsKept (issue #611): the run warnings and problems from elsewhere kept (accepted) on the Warnings
 * page, each `{ id, note }` once, at most WARNINGS_KEPT_MAX (refused past it, never cut). Ids are the page's
 * (`run:…` or `problem:…`, engine checkItems.ts WARNING_KEPT_ID); the note is optional. No run effect.
 */
export const WarningsKept = z
	.array(
		z
			.object({
				id: z.string().max(WARNING_KEPT_ID_MAX).regex(WARNING_KEPT_ID, 'a kept warning is named by its id, run:… or problem:…, with no spaces'),
				note: z.string().max(WARNING_KEPT_NOTE_MAX, `a kept warning’s note: at most ${WARNING_KEPT_NOTE_MAX} characters`)
			})
			.strict()
	)
	.max(WARNINGS_KEPT_MAX, `kept warnings: at most ${WARNINGS_KEPT_MAX}; reopen some before keeping more`)
	.refine((list) => new Set(list.map((x) => x.id)).size === list.length, 'a kept warning is listed twice');

/**
 * settings.chirpsFitPeriod (engine ≥ 0.29.0, issue #40): 'all', or water-year
 * ranges, each with a reason, none overlapping. The double-mass breaks only
 * propose ranges (the Settings form); there is no automatic mode. The engine
 * resolves the same rules (rain.ts resolveChirpsFitPeriod), so a stored value
 * never runs differently from what was validated.
 */
const waterYear = z.number().int().min(1800).max(2200);
const ChirpsFitPeriod = z.union([
	z.enum(CHIRPS_FIT_PERIOD_MODES),
	z
		.array(
			z
				.object({
					fromWaterYear: waterYear,
					toWaterYear: waterYear,
					reason: z.string().trim().min(1, 'a CHIRPS fit range needs a reason').max(EXCLUSION_REASON_MAX)
				})
				.strict()
				.refine((r) => r.fromWaterYear <= r.toWaterYear, 'a CHIRPS fit range must end at or after the water year it starts')
		)
		.min(1, 'list at least one CHIRPS fit range')
		.max(EXCLUSIONS_MAX)
		.refine(
			(list) => list.every((r, i) => list.every((x, j) => j === i || r.fromWaterYear > x.toWaterYear || r.toWaterYear < x.fromWaterYear)),
			'CHIRPS fit ranges must not overlap'
		)
]);
const ExclusionList = periodList('calibration exclusion');

/**
 * settings.rainSource (engine ≥ 0.30.0, issue #40 (b)): periods whose
 * catchment rain comes from another series × monthly factors. Checked by the
 * engine's own rainSourceError, the rule its resolver (rainSourcePeriods.ts
 * resolveRainSource) drops a period by, so the two can't disagree: fixed
 * factors need their provenance, 'fit' needs a reference that isn't CHIRPS
 * when the period says CHIRPS ingests its gauge, no two periods overlap.
 */
const RainSource = z
	.array(z.unknown())
	.max(EXCLUSIONS_MAX)
	.superRefine((list, ctx) => {
		const err = rainSourceError(list);
		if (err) ctx.addIssue({ code: 'custom', message: err });
	});

/**
 * settings.pe (engine ≥ 0.31.0, issue #39): where GR4J's potential
 * evaporation comes from. `{ kind: 'pan' }` = pan coefficient × A-pan (the
 * default); `{ kind: 'monthly' }` = 12 water-year monthly totals (mm, 0 to
 * 10 000, as `apanMm` is bounded in practice) with a required source note.
 * Replaced whole on a patch. A monthly row of zeros is accepted: the engine
 * refuses GR4J on it (GR4J_NO_PET, naming Settings → Demand), the same as an
 * A-pan row of zeros under 'pan' is saved and then refused; the workbook
 * runoff model doesn't read PE at all, so a zero row isn't wrong in itself.
 */
const PeInput = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('pan') }).strict(),
	z
		.object({
			kind: z.literal('monthly'),
			mm: z.array(z.number().finite().min(0).max(10_000)).length(12),
			source: z.string().trim().min(1, 'a monthly PE needs its source').max(PE_SOURCE_MAX)
		})
		.strict()
]);

/**
 * settings.arealRain (engine ≥ 1.13.0, docs/model.md §2.4g): the rain GR4J
 * runs on × 12 water-year monthly factors (each within the CHIRPS clamp,
 * 0.25–4), with how they were derived and a required source note; null =
 * none. Replaced whole on a patch. The engine's arealRainError applies the
 * same rules to a stored value.
 */
const ArealRain = z
	.object({
		factors: z.array(z.number().finite().min(AREAL_RAIN_FACTOR_MIN).max(AREAL_RAIN_FACTOR_MAX)).length(12),
		method: z.enum(AREAL_RAIN_METHODS),
		source: z.string().trim().min(1, 'an areal rainfall correction needs its source').max(PE_SOURCE_MAX)
	})
	.strict();

/**
 * settings.apanUnits (engine ≥ 1.117.0, docs/model.md §2.3b): each land unit's
 * 12 monthly A-pan from one A-pan grid, its dataset label and its source line.
 * The engine's apanUnitsError applies the same rules to a stored value.
 */
export const ApanUnits = z
	.object({
		dataset: z.string().trim().min(1).max(50),
		source: z.string().trim().min(1).max(APAN_UNITS_SOURCE_MAX),
		units: z
			.record(z.string().uuid('a land unit is named by its node id'), z.array(z.number().finite().min(0).max(APAN_UNIT_MONTH_MAX)).length(12))
			.refine((r) => Object.keys(r).length >= 1 && Object.keys(r).length <= APAN_UNITS_MAX, `from 1 to ${APAN_UNITS_MAX} units`)
	})
	.strict()
	.superRefine((v, ctx) => {
		const err = apanUnitsError(v);
		if (err) ctx.addIssue({ code: 'custom', message: err });
	});

/**
 * settings.unitRain (issue #482, docs/model.md §2.4h): each land unit runs
 * GR4J on its own rain (`perUnit`, the only flow generation method since
 * engine 1.109.0, issue #658: the retired `catchment`, Fragmentation, is
 * still read, as an older export or client may send it, and stored as
 * `perUnit`, as the engine runs it), the catchment gauge's own MAP with its source, the
 * period a unit's CHIRPS MAP factor is computed over (null/absent = 1991–2020),
 * and the reference gauge and unit whose monthly factors level every unit's
 * CHIRPS (engine ≥ 1.80.0, issue #500; null/absent = none).
 * Replaced whole on a patch. The engine's unitRainError applies the same rules
 * to a stored value, and here too, so the form, the save and the run agree.
 */
export const UnitRain = z
	.object({
		mode: z.enum(UNIT_RAIN_MODES),
		gaugeMapMm: z.number().finite().min(MAP_MM_MIN).max(MAP_MM_MAX).nullable().optional(),
		gaugeMapSource: z.string().trim().max(PE_SOURCE_MAX).nullable().optional(),
		mapPeriod: z.object({ start: isoDate, end: isoDate }).strict().nullable().optional(),
		// The reference gauge and unit (engine ≥ 1.80.0, issue #500): the gauge's series key and the unit whose centre picks the
		// CHIRPS cell. pinnedFactors is engine-only, so strict() refuses it here.
		reference: z.object({ gauge: z.string().max(250), unitId: z.string().min(1).max(200) }).strict().nullable().optional(),
		// Each land unit whose driver rainfall is its own CHIRPS (engine ≥ 1.114.0, §2.4h): unit id → its correction. The
		// units are checked against the network by checkUnitChirpsDrivers (rainStationSettings.ts) on the save.
		chirpsUnits: z
			.record(z.string().uuid('a land unit is named by its node id'), z.object({ correction: z.enum(UNIT_CHIRPS_CORRECTIONS) }).strict())
			.refine((r) => Object.keys(r).length <= UNIT_CHIRPS_UNITS_MAX, `at most ${UNIT_CHIRPS_UNITS_MAX} units can have CHIRPS as their driver`)
			.nullable()
			.optional(),
		// Each land unit whose satellite rain isn't CHIRPS (engine ≥ 1.126.0, issue #1007, §2.4h): unit id → IMERG, or a
		// combination. CHIRPS alone is none. The units are checked against the network by checkUnitSatelliteRain on the save.
		satelliteUnits: z
			.record(z.string().uuid('a land unit is named by its node id'), z.enum(UNIT_SATELLITE_RAINS))
			.refine((r) => Object.keys(r).length <= UNIT_CHIRPS_UNITS_MAX, `at most ${UNIT_CHIRPS_UNITS_MAX} units can have a satellite rain other than CHIRPS`)
			.nullable()
			.optional()
	})
	.strict()
	.superRefine((v, ctx) => {
		const err = unitRainError(v);
		if (err) ctx.addIssue({ code: 'custom', message: `unit rain: ${err}` });
	})
	.transform((v) => ({ ...v, mode: 'perUnit' as const }));

/**
 * settings.chirpsQuantileMap (engine ≥ 1.53.0, CR-23, docs/model.md §2.4b
 * *Quantile map*): the CHIRPS gap fill's wet-day threshold; null = off.
 * Replaced whole on a patch. The engine's chirpsQuantileMapError applies the
 * same rules to a stored value (a table test holds the two together).
 */
export const ChirpsQuantileMap = z
	.object({ wetDayMm: z.number().finite().min(QM_WET_DAY_MM_MIN).max(QM_WET_DAY_MM_MAX) })
	.strict();

/**
 * settings.gapRain (engine ≥ 1.101.0, issue #604 R4-B, docs/model.md §2.4b
 * *Gap-filling product*): which product fills the catchment rain's blank
 * days, and whether IMERG Late fills the recent ones; null = CHIRPS alone.
 * Replaced whole on a patch. The engine's gapRainError applies the same
 * rules to a stored value.
 */
export const GapRain = z.object({ product: z.enum(GAP_RAIN_PRODUCTS), imergLate: z.boolean() }).strict();

const scoreValue = z.number().finite().nullable();
const scoreSet = z.record(z.string().max(40), scoreValue).refine((o) => Object.keys(o).length <= 30, 'too many scores');
const scoreInterval = z.object({ lo: z.number().finite(), hi: z.number().finite() }).strict().nullable();
const ScoredPeriod = z
	.object({
		start: isoDate,
		end: isoDate,
		waterYears: z.array(z.number().int()).max(500),
		scores: scoreSet,
		// Engine ≥ 1.19.0 (CR-5): bootstrap intervals and benchmark scores. Optional: a record made before them has neither.
		intervals: z
			.object({
				level: z.number().gt(0).lt(1),
				resamples: z.number().int().min(1).max(100_000),
				seed: z.number().int().min(0).max(2 ** 32 - 1),
				years: z.number().int().min(0).max(500),
				kgePrime: scoreInterval,
				nse: scoreInterval,
				kgeLowHigh: scoreInterval
			})
			.strict()
			.nullable()
			.optional(),
		benchmarks: z
			.object({ meanFlow: scoreSet, climatology: scoreSet, halfWindowDays: z.number().int().min(0).max(183), builtFrom: z.enum(['period', 'calibration']).optional() })
			.strict()
			.nullable()
			.optional(),
		// Engine ≥ 1.19.0 (CR-28): the WR2012 five-statistic table on these days. Optional: absent on a record made before it.
		wr2012Fit: z
			.object({
				waterYears: z.array(z.number().int()).max(500),
				logYears: z.number().int().min(0).max(500),
				stats: z
					.array(
						z
							.object({
								key: z.enum(['mar', 'meanLog', 'sd', 'logSd', 'seasonalIndex']),
								observed: z.number().finite().nullable(),
								simulated: z.number().finite().nullable(),
								diffPct: z.number().finite().nullable(),
								bandPct: z.number().finite().min(0),
								withinBand: z.boolean().nullable()
							})
							.strict()
					)
					.max(5),
				bandsConfirmed: z.boolean()
			})
			.strict()
			.nullable()
			.optional()
	})
	.strict();
/**
 * One observed record's gap filling (engine flowGapFill.ts, engine ≥ 1.23.0),
 * replaced whole; null = not filled. The donor must be another record: the
 * patch schema checks it against the key it sits under.
 */
const GapFillSpec = z
	.object({
		interpolateMaxDays: z.number().int().min(0).max(GAP_FILL_LIMITS.interpolateMaxDays),
		donor: z.enum(GAP_FILL_DONORS).nullable(),
		donorMaxDays: z.number().int().min(1).max(GAP_FILL_LIMITS.donorMaxDays),
		donorMinOverlapDays: z.number().int().min(GAP_FILL_LIMITS.donorMinOverlapDaysMin).max(GAP_FILL_LIMITS.donorMinOverlapDaysMax)
	})
	.strict();
const notOwnDonor = (kind: string) => (s: z.infer<typeof GapFillSpec> | null) => s === null || s.donor !== kind;
const FlowGapFill = z
	.object({
		flow_observed_m3s: GapFillSpec.nullable().refine(notOwnDonor('flow_observed_m3s'), 'a record cannot fill its own gaps: pick another record as the donor'),
		flow_logger_m3s: GapFillSpec.nullable().refine(notOwnDonor('flow_logger_m3s'), 'a record cannot fill its own gaps: pick another record as the donor')
		// Whether filled days are scored is qualityFlags.infilled (engine ≥ 1.23.0); the retired `useFilledDays` is refused.
	})
	.partial()
	.strict();

const params = z.record(z.string().max(40), z.number().finite()).refine((o) => Object.keys(o).length <= 30, 'too many parameters');

/**
 * One record's gauged range (engine dayFlags.ts GaugeRating, CR-18): the
 * highest and lowest field gaugings in m³/s (null = not known) and a source,
 * required once either is set. The engine's ratingError is the rule.
 */
const GaugeRating = z
	.object({
		gaugedMaxM3s: z.number().finite().gt(0).nullable(),
		gaugedMinM3s: z.number().finite().min(0).nullable(),
		source: z.string().max(RATING_SOURCE_MAX)
	})
	.strict()
	.superRefine((r, ctx) => {
		const err = ratingError(r);
		if (err) ctx.addIssue({ code: 'custom', message: err });
	});
/** settings.qualityFlags (engine ≥ 1.22.0, CR-18/19): the gauged ranges and how the fit scores flagged days. */
const QualityFlags = z
	.object({
		ratings: z.object({ flow_observed_m3s: GaugeRating.optional(), flow_logger_m3s: GaugeRating.optional() }).strict(),
		aboveRating: z.enum(ABOVE_RATING_USES),
		belowRating: z.enum(FLAG_USES),
		suspect: z.enum(FLAG_USES),
		infilled: z.enum(FLAG_USES),
		// Engine ≥ 1.81.0 (issue #507 item 2): the months the river is known to stop, 1–12 each once (zeroFlowMonthsError).
		// Optional, so settings and fit records from before it still validate (absent = none).
		zeroFlowMonths: z
			.array(z.number())
			.max(12)
			.superRefine((v, ctx) => {
				const err = zeroFlowMonthsError(v);
				if (err) ctx.addIssue({ code: 'custom', message: err });
			})
			.optional(),
		// Engine ≥ 1.90.0 (issue #557): periods in which only a record's low flows are valid (lowFlowPeriodsError is
		// the rule). Optional, so settings and fit records from before it still validate (absent = none).
		lowFlowPeriods: z
			.array(
				z
					.object({
						kind: z.enum(CALIBRATION_FLOW_KINDS),
						start: z.string(),
						end: z.string(),
						maxM3s: z.number().finite().gt(0),
						reason: z.string().max(LOW_FLOW_TEXT_MAX),
						source: z.string().max(RATING_SOURCE_MAX)
					})
					.strict()
			)
			.max(LOW_FLOW_PERIODS_MAX)
			.superRefine((v, ctx) => {
				const err = lowFlowPeriodsError(v);
				if (err) ctx.addIssue({ code: 'custom', message: err });
			})
			.optional()
	})
	.strict();
/** settings.zeroRainRuns.fillAboveChirpsMm (engine ≥ 1.81.0, issue #507 item 3): mm, 0 to the engine's maximum. */
const FillAboveChirpsMm = z.number().finite().min(0).max(ZERO_RAIN_FILL_ABOVE_CHIRPS_MAX_MM);
const dayCount = z.number().int().min(0).max(1_000_000);
/** A fit's quality-flag summary (engine DayQuality, CR-22), as the browser reports it. */
const DayQuality = z
	.object({
		flowKind: z.enum(CALIBRATION_FLOW_KINDS),
		rating: z.object({ gaugedMaxM3s: z.number().finite().nullable(), gaugedMinM3s: z.number().finite().nullable(), source: z.string().max(RATING_SOURCE_MAX) }).strict().nullable(),
		use: QualityFlags.omit({ ratings: true, zeroFlowMonths: true, lowFlowPeriods: true }),
		// Engine ≥ 1.81.0: the river-stops months the flags read. Absent on an older record.
		zeroFlowMonths: z.array(z.number().int().min(1).max(12)).max(12).optional(),
		windowDays: dayCount,
		// periodHigh (engine ≥ 1.90.0, issue #557) is absent on an older record.
		flow: z
			.object({
				...(Object.fromEntries(FLOW_DAY_FLAGS.filter((f) => f !== 'periodHigh').map((f) => [f, dayCount])) as Record<Exclude<(typeof FLOW_DAY_FLAGS)[number], 'periodHigh'>, typeof dayCount>),
				periodHigh: dayCount.optional()
			})
			.strict(),
		scoredDays: dayCount,
		censoredDays: dayCount,
		leftOutDays: dayCount,
		suspectZeroDays: dayCount,
		// Engine ≥ 1.62.0 (QF-3): zero flow held for a long stretch, scored. Absent on an older record.
		longZeroDays: dayCount.optional(),
		rain: z.object({ observed: dayCount, infilled: dayCount, missing: dayCount, zeroRunDays: dayCount }).strict().nullable(),
		notes: z.array(z.string().max(2000)).max(20)
	})
	.strict();
/**
 * settings.calibrationRules (engine ≥ 1.25.0, issue #153, engine
 * calibrate/rulesSettings.ts): replaced whole on a save. `revision` is
 * optional in a patch and ignored (patchSettings sets it); in a fit record
 * it is the revision the fit ran under.
 */
const calibrationRulesShape = {
	revision: z.number().int().min(1).max(1_000_000),
	exclusions: z.object({ maxFlaggedShare: z.number().gt(0).lt(1).nullable() }).strict(),
	forcing: z.object({ pan: z.array(z.string().min(1).max(40)).min(1).max(RULE_CASES_MAX) }).strict(),
	cases: z
		.object({
			bounds: z.array(z.enum(CALIBRATION_BOUNDS)).min(1).max(CALIBRATION_BOUNDS.length),
			objectives: z.array(z.enum(OBJECTIVES)).min(1).max(OBJECTIVES.length)
		})
		.strict(),
	selection: z.object({ test: z.enum(SELECTION_TESTS), score: z.enum(OBJECTIVES) }).strict(),
	// The seed, starts and model runs per fit: bounds checked by calibrationRulesError.
	run: z.object({ seed: z.number().int(), starts: z.number().int(), budget: z.number().int() }).strict(),
	after: z.object({ onNewData: z.enum(ON_NEW_DATA), ensemble: z.boolean() }).strict(),
	filters: z.object({ wr2012Mar: z.boolean(), typicalParams: z.boolean() }).strict(),
	// The signer's typed name (a signature) and the date, which the server replaces with today's on a new sign-off (routes.ts).
	signedOff: z.object({ by: z.string().trim().min(1).max(SIGNED_OFF_BY_MAX), on: isoDate }).strict().nullable()
};
const rulesChecked = (r: Parameters<typeof calibrationRulesError>[0], ctx: z.RefinementCtx) => {
	const err = calibrationRulesError(r);
	if (err) ctx.addIssue({ code: 'custom', message: err });
};
const CalibrationRulesPatch = z
	.object({ ...calibrationRulesShape, revision: calibrationRulesShape.revision.optional() })
	.strict()
	.superRefine((r, ctx) => rulesChecked({ ...r, revision: r.revision ?? 1 }, ctx));
const CalibrationRules = z.object(calibrationRulesShape).strict().superRefine(rulesChecked);
/** FitRecord.auto (engine AutoFitRecord): how automated calibration chose the fit. */
const AutoFitRecord = z
	.object({
		rules: CalibrationRules,
		ruleExclusions: ExclusionList,
		chosen: z.number().int().min(0).max(RULE_CASES_MAX - 1),
		cases: z
			.array(
				z
					.object({
						label: z.string().max(300),
						pan: z.string().max(40),
						bounds: z.enum(CALIBRATION_BOUNDS),
						objective: z.enum(OBJECTIVES),
						score: z.number().finite().nullable(),
						eligible: z.boolean(),
						reasons: z.array(z.string().max(2000)).max(20),
						params: params.nullable()
					})
					.strict()
			)
			.min(1)
			.max(RULE_CASES_MAX)
	})
	.strict()
	.refine((a) => a.chosen < a.cases.length && a.cases[a.chosen]!.eligible, 'the kept case must be one of the cases, and eligible');
const ValidationTest = z.object({ params, calibration: ScoredPeriod, validation: ScoredPeriod });
const flowKind = z.enum(CALIBRATION_FLOW_KINDS);

/**
 * The regional GR4J prior a fit used (engine calibrate/prior.ts PriorFitResult,
 * issue #622): its weight, whether it bounded the search, the ranges and the
 * provenance the prior route gave. Checked by the engine's own rule.
 */
const PriorFitResult = z
	.object({
		weight: z.number().min(0).max(PRIOR_MAX_WEIGHT),
		bounded: z.boolean(),
		ranges: z.unknown(),
		provenance: z.unknown(),
		penaltyAtFit: z.number().min(0).nullable(),
		penaltyAtStart: z.number().min(0).nullable(),
		// Engine 1.120.0: the same fit without the prior, when the hydrologist asked for it (what the prior cost); null when cancelled first.
		unpriored: z.object({ params, bounds: z.enum(FIT_BOUNDS), fit: ScoredPeriod, penaltyAtFit: z.number().min(0).nullable() }).strict().nullable().optional()
	})
	.strict()
	.superRefine((v, ctx) => {
		const err = calibrationPriorError({ weight: v.weight, ranges: v.ranges, provenance: v.provenance });
		if (err) ctx.addIssue({ code: 'custom', message: `regional prior: ${err}` });
		else if (JSON.stringify(v.provenance).length > 8_000) ctx.addIssue({ code: 'custom', message: 'regional prior: the provenance is too large' });
	});

/**
 * The record of the fit whose parameters Apply wrote (engine FitRecord). The
 * browser runs the fit, so this is what the client reports; `editedParams`
 * is recomputed by the server on every save (routes.ts), whatever is sent,
 * and the seed and engine version let anyone reproduce the fit.
 */
export const FitRecord = z
	.object({
		fittedAt: z.iso.datetime({ offset: true }),
		engineVersion: z.string().max(40),
		model: z.enum(RUNOFF_MODELS),
		objective: z.enum(OBJECTIVES),
		// 'prior': the regional prior's p10–p90 box (issue #622), with `prior` below.
		bounds: z.enum(FIT_BOUNDS),
		seed: z.number().int().min(0).max(2 ** 31 - 1),
		// Records made before multi-start fits (CR-2) have neither: one start.
		starts: z.number().int().min(1).max(MAX_STARTS).optional(),
		startResults: z
			.array(z.object({ seed: z.number().int().min(0).max(2 ** 31 - 1), params, score: z.number().finite().nullable(), best: z.boolean() }).strict())
			.max(MAX_STARTS)
			.optional(),
		budget: z.number().int().min(1).max(1_000_000),
		evaluations: z.number().int().min(0),
		cancelled: z.boolean(),
		free: z.array(z.string().max(40)).min(1).max(30),
		params,
		startParams: params,
		flowKind,
		// Engine ≥ 1.41.0: the gauge the fit was scored at (null = the outlet); absent on a record made before it.
		siteNodeId: z.string().min(1).max(100).nullable().optional(),
		// Engine ≥ 1.102.0 (issue #611): the stored series fitted to, whose kept checks are the fit's; absent when the input didn't say.
		flowSeriesId: z.string().uuid().optional(),
		simulatedKey: z.literal('simulated_outflow'),
		calibrationStart: isoDate.nullable(),
		calibrationEnd: isoDate.nullable(),
		exclusions: ExclusionList,
		// Engine ≥ 1.102.0 (issue #611): each record's missing periods and the kept outliers and flat stretches at the fit; absent = none.
		flowMissing: FlowMissing.optional(),
		checksKept: ChecksKept.optional(),
		// Engine ≥ 1.22.0 (CR-18/19/22): the quality-flag settings, their summary and the fit on all days. Optional: absent on a record made before them.
		qualityFlags: QualityFlags.optional(),
		dayQuality: DayQuality.nullable().optional(),
		fitAllDays: ScoredPeriod.nullable().optional(),
		validate: z.boolean(),
		validationRecord: flowKind.nullable(),
		fit: ScoredPeriod,
		before: ScoredPeriod,
		splitSample: ValidationTest.strict().nullable(),
		differential: ValidationTest.extend({
			dryYears: z.array(z.number().int()).max(500),
			wetYears: z.array(z.number().int()).max(500),
			wetDryRatio: z.number().finite(),
			// Engine ≥ 1.19.0: what ranked the years (the reference gauge, or the fitted record). Optional: absent = 'observed'.
			rankedBy: z.enum(['observed', 'reference']).optional()
		})
			.strict()
			.nullable(),
		independentRecord: ValidationTest.extend({
			flowKind,
			simulatedKey: z.literal('simulated_outflow'),
			overlapDays: z.number().int().min(0)
		})
			.strict()
			.nullable(),
		marPenalty: z
			.object({
				weight: z.number().min(0).max(WR2012_MAX_PENALTY_WEIGHT),
				targetMarMm3: z.number().finite().min(0),
				marLowMm3: z.number().finite().min(0).nullable(),
				marHighMm3: z.number().finite().min(0).nullable(),
				basis: z.enum(['overlap', 'whole']),
				marRatio: z.number().finite(),
				unpenalised: z.object({ params, fit: ScoredPeriod, marRatio: z.number().finite() }).strict().nullable()
			})
			.strict()
			.nullable()
			.default(null),
		// Engine 1.106.0 (issue #622): the regional prior the fit used; absent when it used none.
		prior: PriorFitResult.optional(),
		notes: z.array(z.string().max(2000)).max(50),
		editedParams: z.array(z.string().max(40)).max(30).default([]),
		// The forcing the fit ran under (issue #4 pan-coefficient provenance):
		// GR4J's parameters trade off against the evaporation forcing, so the
		// pan coefficient is held fixed and recorded, never fitted; CHIRPS bias
		// correction changes the rain fed to the model on the days CHIRPS fills
		// a gap, so it's recorded too. Absent on records made before `forcing`;
		// `chirpsBiasCorrection` optional so a `forcing` made before it was
		// added still validates.
		forcing: z
			.object({
				panCoefficient: z.array(z.number().min(0).max(2)).length(12),
				apanMm: monthly,
				chirpsBiasCorrection: z.enum(CHIRPS_BIAS_MODES).optional(),
				// Engine ≥ 0.29.0 (issue #40): the CHIRPS fit period, and the factors per fit segment. Optional, as above.
				chirpsFitPeriod: ChirpsFitPeriod.optional(),
				chirpsFactors: z
					.array(
						z
							.object({ label: z.string().max(600), fittedOn: z.string().max(100).optional(), factors: z.array(z.number().finite().nullable()).length(12) })
							.strict()
					)
					.max(EXCLUSIONS_MAX + 3)
					.nullable()
					.optional(),
				// Engine ≥ 0.30.0 (issue #40 (b)): the rain-source periods. Optional, as above.
				rainSource: RainSource.optional(),
				// Engine ≥ 0.31.0 (issue #39): GR4J's PE input. Optional, as above; absent = ran as 'pan'.
				pe: PeInput.optional(),
				// Engine ≥ 1.13.0: the areal rainfall correction (null = none). Optional, as above; absent = ran with none.
				arealRain: ArealRain.nullable().optional(),
				// Engine ≥ 1.53.0 (CR-23): the CHIRPS gap map, recorded only when on. Optional, as above; absent = off.
				chirpsQuantileMap: ChirpsQuantileMap.nullable().optional(),
				// Engine ≥ 1.101.0 (issue #604 R4-B): the gap-filling product, recorded only when not CHIRPS alone. Optional, as above.
				gapRain: GapRain.nullable().optional(),
				// Engine ≥ 0.31.1: where the pan-coefficient row came from (provenance only). Optional, as above.
				panCoefficientSource: z.string().max(PE_SOURCE_MAX).optional(),
				// Engine ≥ 0.15.0 (CR-20): which zero-rain days CHIRPS fills. Optional, as above.
				zeroRainRuns: z
					.object({
						mode: z.enum(ZERO_RAIN_MODES),
						keepDry: periodList('keep-dry period'),
						missing: periodList('missing-rain period'),
						// Engine ≥ 0.20.0 (audit B4): multi-day accumulations. Optional, so a record made before them still validates.
						accumulationMode: z.enum(ACCUMULATION_MODES).optional(),
						keepReadings: periodList('keep-reading period').optional(),
						addAccumulations: periodList('listed accumulation').optional(),
						// Engine ≥ 1.81.0 (issue #507 item 3): the CHIRPS fill threshold. Optional, as above.
						fillAboveChirpsMm: FillAboveChirpsMm.optional()
					})
					.strict()
					.optional(),
				// Issue #40 part c: the CHIRPS series' product and version the fit
				// ran on (null = not recorded). Optional, as above.
				chirpsSource: z
					.object({ product: z.string(), version: z.string() })
					.strict()
					.refine((p) => provenanceError(p) === null, 'not a valid product and version')
					.nullable()
					.optional(),
				// Engine ≥ 0.40.0 (issue #45): the daily A-pan series the fit ran on,
				// as a run's input snapshot records it (null = none). Optional, as above.
				apanDaily: z
					.object({ startDate: isoDate, length: z.number().int().min(0).max(60_000), valuesSha256: z.string().regex(/^[0-9a-f]{64}$/) })
					.strict()
					.nullable()
					.optional(),
				// Engine ≥ 1.104.0 (issue #604 R5-E): the daily reference ET series the fit ran on, the same fingerprint over its
				// days through the fit's last scored day (`through`). Optional, as above.
				et0Daily: z
					.object({ startDate: isoDate, length: z.number().int().min(0).max(60_000), valuesSha256: z.string().regex(/^[0-9a-f]{64}$/), through: isoDate })
					.strict()
					.nullable()
					.optional(),
				// Engine ≥ 1.20.0 (issue #66): the data-quality rain-check limits the fit ran under. Optional, as above; absent = the defaults.
				rainChecks: RainChecks.strict().optional(),
				// Engine ≥ 1.78.0 (issue #482): runoff from each unit's own rain. Optional, as above; absent = a Fragmentation fit
				// (before engine 1.109.0) or, from 1.109.0, a model with no land unit (catchment rain).
				unitRain: z
					.unknown()
					.superRefine((v, ctx) => {
						const err = unitRainFingerprintError(v);
						if (err) ctx.addIssue({ code: 'custom', message: `unit rain fingerprint: ${err}` });
					})
					.optional(),
				// Engines 1.105.0 – 1.108.x (issue #616): under Fragmentation, retired in 1.109.0 (issue #658), the Per unit forcing
				// the unit shares ran on (null with no land unit). Kept so an older fit record still saves; no engine since writes it.
				shareRain: z
					.unknown()
					.superRefine((v, ctx) => {
						const err = unitRainFingerprintError(v);
						if (err) ctx.addIssue({ code: 'custom', message: `share rain fingerprint: ${err}` });
					})
					.optional(),
				// Engine ≥ 1.117.0: each unit's own A-pan the fit ran on (CCWR A-pan (Hydrological Unit)), recorded only then.
				apanUnits: z
					.object({ dataset: z.string().max(50), units: z.record(z.string().max(200), z.array(z.number().finite().min(0).max(APAN_UNIT_MONTH_MAX)).length(12)) })
					.strict()
					.nullable()
					.optional(),
				// Engine ≥ 1.91.0 (issue #553): the catchment's rainfall station, recorded only with one. Optional, as above.
				catchmentStation: z
					.unknown()
					.superRefine((v, ctx) => {
						const err = catchmentStationFingerprintError(v);
						if (err) ctx.addIssue({ code: 'custom', message: `catchment station fingerprint: ${err}` });
					})
					.optional()
			})
			.strict()
			.optional(),
		// Engine ≥ 1.23.0 (issue #66): the fitted record's source and given unit (107_series_source.sql; null = not recorded),
		// and its gap filling. Optional: a record made before them has neither.
		observedOrigin: z
			.object({
				source: z.string().refine((v) => sourceError(v) === null, 'not a valid source').nullable(),
				unit: z.string().min(1).max(20).nullable(),
				factor: z.number().finite().positive().nullable()
			})
			.strict()
			.nullable()
			.optional(),
		// `useFilledDays` only on a record made on the branch before the quality flags (never deployed); never read.
		flowGapFill: z.object({ spec: GapFillSpec.nullable(), useFilledDays: z.boolean().optional() }).strict().optional(),
		// Engine ≥ 1.25.0 (issue #153): set when automated calibration picked the fit. Optional: absent on a fit a person chose.
		auto: AutoFitRecord.optional(),
		// Engine 1.106.0 (issue #555): the calibration zone the fit was one step of; absent on a fit made without zones.
		// Engine 1.110.0 (issue #659): `borrowed`, the units of its group borrowed from elsewhere (settings.unitParamsFrom).
		zone: z
			.object({
				nodeId: z.string().min(1).max(100).nullable(),
				units: z.array(z.string().min(1).max(100)).max(5000),
				borrowed: z.array(z.string().min(1).max(100)).max(5000).optional()
			})
			.strict()
			.optional()
	})
	.strict();

/**
 * One row of settings.calibrationZones (engine 1.106.0, issue #555; a
 * calibration location since 1.110.0, issue #659, engine
 * calibrate/locations.ts, docs/model.md §2.10n): a gauge inside the network
 * that calibrates its group of land units on its own record, with its own
 * window, exclusions, record, quality flags, GR4J parameters and fit record.
 * The route checks the gauges (calibrationSite.ts checkCalibrationLocations).
 * Its fit is the browser's stepwise fit, or, when it is the headline
 * location, an automated one the server applied (calibration/store.ts
 * applyCalibration), which a save may only carry back as stored
 * (autoFitRecordError).
 */
const CalibrationZone = z
	.object({
		nodeId: z.string().uuid(),
		enabled: z.boolean(),
		calibrationStart: isoDate.nullable(),
		calibrationEnd: isoDate.nullable(),
		calibrationFlowKind: z.enum(CALIBRATION_FLOW_KINDS).nullable(),
		calibrationExclusions: ExclusionList,
		qualityFlags: z
			.object({
				suspect: z.enum(FLAG_USES),
				zeroFlowMonths: z
					.array(z.number())
					.max(12)
					.superRefine((v, ctx) => {
						const err = zeroFlowMonthsError(v);
						if (err) ctx.addIssue({ code: 'custom', message: err });
					})
					.optional()
			})
			.strict()
			.nullable(),
		gr4j: z.object({ x1: bounded('x1'), x2: bounded('x2'), x3: bounded('x3'), x4: bounded('x4') }).strict().nullable(),
		fitRecord: FitRecord.nullable()
	})
	.strict();
/** settings.calibrationZones: the whole list, replaced on a save; a gauge at most once. */
export const CalibrationZones = z
	.array(CalibrationZone)
	.max(CALIBRATION_ZONES_MAX)
	.superRefine((list, ctx) => {
		const seen = new Set<string>();
		for (const z of list) {
			if (seen.has(z.nodeId)) ctx.addIssue({ code: 'custom', message: `calibration zones: the gauge ${z.nodeId} has two rows` });
			seen.add(z.nodeId);
		}
	});

/** At most this many units' Parameters from: the model's node cap (model/validate.ts). */
export const UNIT_PARAMS_FROM_MAX = 500;

/** The most characters a project's settings may take as JSON: held by the schema, and by an import once it has put back what the schema didn't see. */
const SETTINGS_MAX_CHARS = 64_000;
export const SETTINGS_TOO_LARGE = 'settings too large';
export const settingsFit = (settings: unknown): boolean => JSON.stringify(settings).length <= SETTINGS_MAX_CHARS;

/**
 * Validates the known fields and drops any other key (zod's default strip),
 * so a body can't store what the schema doesn't name: an unknown key used to
 * pass through into project.settings and from there into every revision,
 * copy and run input (http/mass-assignment.security.db.test.ts). Stripped
 * rather than refused so a project file from another version still imports;
 * a setting the engine adds is added here too. The whole object is size-capped.
 */
export const SettingsPatch = z
	.object({
		februaryDays: z.number().min(28).max(29),
		effectiveRainFraction: z.number().min(0).max(1),
		// Monthly effective-rain fractions (engine ≥ 0.43.0, issue #54), water-year
		// months, each 0–1; null = effectiveRainFraction every month.
		effectiveRainFractionMonthly: z.array(z.number().finite().min(0).max(1)).length(12).nullable(),
		// Soil-water store, mm over the cropped area (engine N3). 500 mm is well
		// past the readily available water of deep roots in a heavy soil.
		effectiveRainStoreMm: z.number().finite().min(0).max(500),
		// Open-water evaporation ÷ A-pan for the farm dams (engine N2); 2 is
		// far above any open-water factor, 0 turns dam evaporation off.
		lakeEvapFactor: z.number().finite().min(0).max(2),
		// Annual assurance of supply (engine ≥ 0.32.0, WP-3.4): a water year is
		// met when supplied ÷ demand reaches it. A fraction in (0, 1].
		assuranceAnnualThreshold: z.number().finite().gt(0).max(1),
		// Registered volumes (engine ≥ 1.18.0, issue #72): what they do to a run, and the comparison's band, a fraction in [0, 1).
		allocationMode: z.enum(ALLOCATION_MODES),
		allocationTolerance: z.number().finite().min(0).lt(1),
		// Monthly lake factors (WP-3.5), water-year months; null = lakeEvapFactor every month.
		lakeEvapFactorMonthly: z.array(z.number().finite().min(0).max(2)).length(12).nullable(),
		// Where the dam evaporation factors came from (engine ≥ 1.49.0): free text, e.g. a lake-factor preset's note; provenance only; '' = none.
		lakeEvapFactorSource: z.string().trim().max(PE_SOURCE_MAX),
		apanMm: monthlyNonNeg,
		// What each unit's A-pan runs on (engine ≥ 1.117.0): Model settings → Demand → A-pan from "CCWR A-pan (Hydrological
		// Unit)" is 'units', every other source the catchment row; null = the catchment row.
		apanBasis: z.enum(APAN_BASES).nullable(),
		// Each land unit's own 12 monthly A-pan from the CCWR A-pan grid (engine ≥ 1.117.0), written by POST …/map/unit-apan
		// (geo/unitApanRoutes.ts) and kept when the basis goes back to the catchment row; replaced whole, null = none.
		apanUnits: ApanUnits.nullable(),
		// ewrSplit (engine 1.94.0 – 1.104.x, issue #615), flowShareMethod and hiLoSplit (issue #616) are retired: not here,
		// so an older web build's patch with them still saves, the keys stripped like any other unknown one.
		// GR4J is the only model since engine 1.0.0 (issue #16); the setting records it.
		runoffModel: z.enum(RUNOFF_MODELS, { error: 'the legacy runoff model was removed in engine 1.0.0: GR4J is the only runoff model' }),
		// GR4J parameters inside the bounds calibration searches (engine
		// GR4J_PARAMS); any subset may be patched.
		gr4j: z
			.object({
				x1: bounded('x1'),
				x2: bounded('x2'),
				x3: bounded('x3'),
				x4: bounded('x4'),
				warmupDays: z.number().int().min(0).max(3650)
			})
			.partial()
			.strict(),
		panCoefficient: z.array(z.number().min(0).max(2)).length(12),
		// GR4J's PE input (engine project.ts PeInput, issue #39); replaced whole.
		pe: PeInput,
		// The areal rainfall correction on GR4J's rain (engine ≥ 1.13.0, project.ts ArealRain); replaced whole, null = none.
		arealRain: ArealRain.nullable(),
		// Rain for each land unit (issue #482, project.ts UnitRainSettings); replaced whole, null = the catchment's rain.
		unitRain: UnitRain.nullable(),
		// Which rainfall station forces the catchment and each land unit (engine ≥ 1.91.0, issue #553, rainStationSettings.ts);
		// replaced whole, null = the rain as before. The route checks its stations and units against the project.
		rainStations: RainStations.nullable(),
		// Where the pan-coefficient row came from (engine ≥ 0.31.1): free text, provenance only; '' = none.
		panCoefficientSource: z.string().trim().max(PE_SOURCE_MAX),
		chirpsBiasCorrection: z.enum(CHIRPS_BIAS_MODES),
		// Which part of the record the CHIRPS factors are fitted on (engine rain.ts, issue #40); replaced whole.
		chirpsFitPeriod: ChirpsFitPeriod,
		// The CHIRPS gap map (engine ≥ 1.53.0, CR-23); replaced whole, null = off.
		chirpsQuantileMap: ChirpsQuantileMap.nullable(),
		// The gap-filling product (engine ≥ 1.101.0, issue #604 R4-B, engine gapRain.ts); replaced whole, null = CHIRPS alone.
		gapRain: GapRain.nullable(),
		// Periods whose catchment rain comes from another series (engine rainSourcePeriods.ts, issue #40 (b)); replaced whole.
		rainSource: RainSource,
		// Flagged zero-rain runs (engine rain.ts, CR-20): any subset may be
		// patched; each list is replaced whole.
		zeroRainRuns: z
			.object({
				mode: z.enum(ZERO_RAIN_MODES),
				keepDry: periodList('keep-dry period'),
				missing: periodList('missing-rain period'),
				// Multi-day accumulations (engine accumulation.ts, audit B4).
				accumulationMode: z.enum(ACCUMULATION_MODES),
				keepReadings: periodList('keep-reading period'),
				addAccumulations: periodList('listed accumulation'),
				// Engine ≥ 1.81.0 (issue #507 item 3): fill a flagged run's day only where CHIRPS reads more than this, mm.
				fillAboveChirpsMm: FillAboveChirpsMm
			})
			.partial()
			.strict(),
		// The rain threshold and catchment area (engine CalibrationParams). The legacy runoff
		// model's keys (engine RETIRED_CALIBRATION_KEYS, e.g. in an older export) are dropped.
		calibration: z.preprocess(
			(v) => (isObj(v) ? withoutRetiredCalibration(v) : v),
			z.object({ rainThresholdMm: z.number().finite().min(0).max(1000), catchmentAreaKm2: z.number().finite().min(0).max(1e6).nullable() }).partial().strict()
		),
		ewrPragmaticM3PerDay: monthlyNonNeg,
		// Reserve rule tables per EWR site (engine ≥ 0.21.0); the list is replaced whole.
		ewrRules: EwrRuleList,
		// What the EWR charge follows and what low flows are judged on (engine ≥ 1.3.0, issue #64); pending the hydrologist.
		ewrChargeSource: z.enum(EWR_CHARGE_SOURCES),
		lowFlowMeasure: z.enum(LOW_FLOW_MEASURES),
		// Where the daily outlet EWR comes from (engine ≥ 1.77.0, issue #455, reserve/dailySource.ts): the pragmatic EWR,
		// the DRM TAB file or the DRM percentile tables; replaced whole, null = the pragmatic EWR. The engine's own checks
		// (ewrDailySourceIssues), so the form, the save and the run agree.
		ewrDailySource: z
			.unknown()
			.superRefine((v, ctx) => {
				if (v === null) return;
				for (const i of ewrDailySourceIssues(v)) ctx.addIssue({ code: 'custom', message: `daily EWR source: ${i.field ? `${i.field}: ` : ''}${i.message}` });
			}),
		// The drought restriction rule (engine ≥ 1.54.0, WP-3.8, network/restriction.ts): replaced whole, null = off.
		// The engine's own checks (droughtRestrictionIssues), so the form, the save and the run agree.
		droughtRestriction: z
			.unknown()
			.superRefine((v, ctx) => {
				if (v === null) return;
				for (const i of droughtRestrictionIssues(v)) ctx.addIssue({ code: 'custom', message: `drought restriction rule: ${i.field ? `${i.field} ` : ''}${i.message}` });
			}),
		simulationStart: isoDate.nullable(),
		simulationEnd: isoDate.nullable(),
		reportStart: isoDate.nullable(),
		reportEnd: isoDate.nullable(),
		calibrationStart: isoDate.nullable(),
		calibrationEnd: isoDate.nullable(),
		calibrationFlowKind: z.enum(CALIBRATION_FLOW_KINDS).nullable(),
		// The headline calibration location (engine 1.110.0, issue #659; the calibration site since 1.41.0): null = auto, else a
		// ticked gauge's node, or the outlet's with the outlet ticked (checked by the route, calibrationSite.ts).
		calibrationSiteNodeId: z.string().uuid().nullable(),
		// The calibration locations at the gauges (engine 1.106.0, issue #555; 1.110.0, issue #659): the whole list (an array, so a
		// patch replaces it); the route checks the gauges.
		calibrationZones: CalibrationZones,
		// Calibrate here at the outlet (engine 1.110.0, issue #659): the outlet's location is the top-level calibration settings.
		calibrateAtOutlet: z.boolean(),
		// What the units with no ticked location downstream take (engine 1.110.0, issue #659): the nearest location upstream on
		// their river, the headline's parameters, or the catchment's (gr4j).
		calibrationRest: z.enum(CALIBRATION_RESTS as [CalibrationRest, ...CalibrationRest[]]),
		// Each land unit's Parameters from (engine 1.110.0, issue #659): unit → location (a gauge with a row, or the outlet's
		// node); a unit left out takes its own zone's. Replaced whole; null = none. The route checks the nodes.
		unitParamsFrom: z
			.record(z.string().uuid(), z.string().uuid())
			.refine((m) => Object.keys(m).length <= UNIT_PARAMS_FROM_MAX, `at most ${UNIT_PARAMS_FROM_MAX} units’ parameter sources`)
			.nullable(),
		calibrationExclusions: ExclusionList,
		// One flow record's missing periods (engine ≥ 1.102.0, issue #611): replaced whole, null = none. The route checks the records.
		flowMissing: FlowMissing.nullable(),
		// The data-check items kept as recorded (engine ≥ 1.102.0, issue #611): the whole list, null = none.
		checksKept: ChecksKept.nullable(),
		// The kept run warnings and problems (issue #611): the whole list, null = none. No run effect.
		warningsKept: WarningsKept.nullable(),
		// Gap filling of the observed flow records (engine flowGapFill.ts, issue #66): either record's spec (replaced whole) or the switch.
		flowGapFill: FlowGapFill,
		// Per-day quality flags (engine calibrate/dayFlags.ts, CR-18/19): any subset of the group; `ratings` is replaced whole.
		qualityFlags: QualityFlags.partial(),
		// Automated calibration's rules (engine calibrate/rulesSettings.ts, issue #153): replaced whole; the server sets the revision.
		calibrationRules: CalibrationRulesPatch,
		// The uncertainty rule an evidence report's cited ensemble must follow (engine uncertainty/options.ts, issue #71 ER3):
		// replaced whole, or null to withdraw it. Not a model input: the settings history records who declared it and when.
		evidenceUncertaintyRule: z.unknown().superRefine((v, ctx) => {
			const err = declaredRuleError(v);
			if (err) ctx.addIssue({ code: 'custom', message: `evidence uncertainty rule: ${err}` });
		}),
		fitRecord: FitRecord.nullable(),
		// Data-quality limits (engine resolveDataQuality): gauge vs logger, and
		// (engine ≥ 1.20.0, issue #66) outliers, flat-lines, zero-rain runs and
		// low vs CHIRPS. Each field is checked on its own, so any subset can be
		// patched; the one cross-field rule (flow flat-line cap ≥ floor) is
		// checked on the merged result (dataQualityPatchError).
		dataQuality: DataQualityPatch,
		// The WR2012 check: any subset of its groups may be patched; each group is whole.
		wr2012: z
			.object({
				reference: Wr2012Reference.nullable(),
				scaling: z.enum(WR2012_SCALINGS),
				lowFlowMonths: z.array(z.number().int().min(1).max(12)).min(1).max(12).nullable(),
				flags: Wr2012Flags,
				calibrationPenalty: Wr2012CalibrationPenalty
			})
			.partial()
			.strict(),
		// When the project re-runs itself after new data (runs/autoRun.ts, WP-2.11): any subset. Not a model input.
		autoRun: AutoRunPatch,
		// How the outcome matrix reads a sweep (outcomeSettings.ts, issue #53 R4): either field. Not a model input.
		outcomes: OutcomesPatch,
		// How a seasonal outlook is set up (outlookSettings.ts, issue #53 R5): either field. Not a model input.
		outlook: OutlookPatch,
		// Who decides the project's applications (authoritySettings.ts, 163): the whole authority, or null. Not a model input.
		responsibleAuthority: ResponsibleAuthorityPatch,
		// Which EWR test the results are judged by (ewrHeadlineSettings.ts, issue #444): one whole choice. Not a model input.
		ewrHeadline: EwrHeadlinePatch,
		// The reference gauge's areas for Calibration's verification against it (referenceGaugeSettings.ts): replaced whole,
		// null = none. Not a model input.
		referenceGauge: ReferenceGaugePatch
	})
	.partial()
	.refine(settingsFit, SETTINGS_TOO_LARGE);

/**
 * A settings patch checked as a save checks it, before anything is stored
 * (PATCH /projects/:id, and the assistant's propose_settings dry run, issue
 * #610): the patch over the stored settings, or the ApiError the save
 * answers. Only reads: the network and the project's records, for the sites
 * and stations a patch names. `timeZone` dates a new sign-off of the
 * calibration rules, on the project's calendar as `today` is.
 */
export async function checkedSettingsPatch(
	db: Db,
	projectId: string,
	stored: unknown,
	patch: z.infer<typeof SettingsPatch>,
	timeZone: string
): Promise<{ settings: ProjectSettings; signOff: 'signed' | 'withdrawn' | null }> {
	// Licence data never drives the baseline (issue #507): a cap or a full allocation is a scenario's.
	const allocError = baselineAllocationModeError(patch);
	if (allocError) throw new ApiError(400, allocError);
	// Nor does the baseline keep water for the EWR (issue #523 B4): the restriction's EWR trigger is a scenario's.
	const ewrError = baselineSettingsEwrRefusal(patch);
	if (ewrError) throw ewrError;
	const settings = patchSettings(stored, patch);
	const dqError = patch.dataQuality ? dataQualityPatchError(settings) : null;
	if (dqError) throw new ApiError(400, dqError);
	// An automated fit is the server's to write (issue #153): a save only carries the stored one back.
	const autoError = patch.fitRecord !== undefined || patch.calibrationZones !== undefined ? autoFitRecordError(mergeSettings(stored), settings) : null;
	if (autoError) throw new ApiError(409, autoError);
	// A new sign-off of the calibration rules is dated by the server, and it and a withdrawal are audited with the account (issue #153).
	// Dated on the project's calendar (its time zone), as `today` is: UTC's date is a day behind around local midnight.
	const signOff = patch.calibrationRules !== undefined ? signOffChange(stored, settings) : null;
	if (signOff === 'signed') {
		const on = localDate(new Date(), timeZone);
		settings.calibrationRules = { ...settings.calibrationRules, signedOff: { by: settings.calibrationRules.signedOff!.by, on } };
	}
	const ewrRules = (settings as { ewrRules?: unknown }).ewrRules;
	// The matrix's Reserve site: a change to a gauge is checked against the network and the rule tables being saved.
	const site = (patch as { outcomes?: { siteNodeId?: string | null } }).outcomes?.siteNodeId;
	if (typeof site === 'string' && site !== resolveOutcomes(stored).siteNodeId) await checkOutcomeSite(db, projectId, site, ewrRules);
	// The EWR the results are judged by: a change to a rule-table site is checked the same way (ewrHeadlineSettings.ts).
	if (patch.ewrHeadline !== undefined) await checkEwrHeadline(db, projectId, patch.ewrHeadline, stored, ewrRules);
	// The outlet's Reserve rule table once: by null or by the outlet's id, never both (engine ≥ 1.69.0, §2.9c).
	if (patch.ewrRules !== undefined) {
		const { rows: outlets } = await db.query<{ id: string }>('SELECT id FROM node WHERE project_id = $1 AND downstream_node_id IS NULL', [projectId]);
		const outletError = ewrOutletTableError(ewrRules, outlets.map((r) => r.id));
		if (outletError) throw new ApiError(400, outletError);
	}
	// The rainfall stations (engine ≥ 1.91.0, issue #553): each named station a station of this project, each unit a land unit.
	if (patch.rainStations) await checkRainStations(db, projectId, patch.rainStations, (stored as { rainStations?: unknown } | null)?.rainStations);
	// The units whose driver is their own CHIRPS (engine ≥ 1.114.0): each a land unit, and none also given a station.
	if (patch.unitRain !== undefined || patch.rainStations !== undefined) await checkUnitChirpsDrivers(db, projectId, settings, stored);
	if (patch.unitRain !== undefined) await checkUnitSatelliteRain(db, projectId, settings, stored);
	// One flow record's missing periods (engine ≥ 1.102.0, issue #611): each named record a flow record of this project.
	if (patch.flowMissing) await checkFlowMissing(db, projectId, patch.flowMissing, (stored as { flowMissing?: unknown } | null)?.flowMissing);
	// The calibration locations (engine 1.110.0, issue #659): each new row's gauge, the rows and the headline pointer against the
	// network, and each unit's Parameters from.
	await checkCalibrationLocations(db, projectId, patch, settings, stored);
	return { settings, signOff };
}
