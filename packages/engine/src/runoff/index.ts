import { gr4jNaturalFlow } from './simulate';
import type { NaturalFlowGenerator, RunoffModelId } from './types';

export * from './types';
export { resolveCatchmentAreaKm2 } from './area';
export * from './gr4j';
export { defaultGr4jParams, GR4J_PARAMS, type Gr4jParams } from './params';
export { GR4J_NO_PET, hasPotentialEvaporation } from './pet';
export { resolveParams, resolveWarmupDays, runoffForcing, simulateRunoff, type RunoffForcing, type RunoffTrace } from './simulate';
export {
	chirpsMeanAnnual,
	isLandUnit,
	perUnitAreaKm2,
	recipeLevel,
	unitRainFingerprint,
	unitRainFingerprintOfSummary,
	unitRainFingerprintChanged,
	unitRainFingerprintError,
	UNIT_MAP_MIN_YEARS,
	UNIT_RAIN_SOURCE,
	unitRainForcing,
	simulateUnits,
	type UnitRainFingerprint,
	type UnitRainRecipe
} from './unitRain';
export {
	catchmentStationFingerprint,
	catchmentStationFingerprintChanged,
	catchmentStationFingerprintError,
	catchmentStationSettingChanged,
	patchChainOfSetting,
	type CatchmentStationFingerprint
} from './stationFingerprint';
export { stationAreaRain, stationPatchChoices, type StationAreaRain, type StationRainDaySource } from './stationAreaRain';
export { unitAreaRain, type UnitAreaRain, type UnitRainDaySource } from './unitAreaRain';
export { unitChirpsChoicePreview, type UnitChirpsPreview } from './unitChirpsPreview';
export { satelliteFillFactors, unitSatellite, unitSatelliteChoice, unitSatelliteSeries, type UnitSatellite } from './satelliteRain';
export {
	catchmentMapOf,
	resolvePatch,
	resolveRainStations,
	stationAreaDays,
	stationPatchUsability,
	stationRatio,
	STATION_DAY_SOURCE,
	type StationPatchUsability,
	type UnitStationRecipe
} from './stationForcing';

/** The natural-flow generator for settings.runoffModel. */
export const NATURAL_FLOW: Record<RunoffModelId, NaturalFlowGenerator> = {
	gr4j: gr4jNaturalFlow
};

/**
 * NATURAL_FLOW's generator for `id`, or a plain error for a model the engine
 * doesn't have. Settings arrive from stored JSON: an unchecked lookup would
 * call whatever `id` names on the object (`toString`, `constructor`).
 */
export function naturalFlowFor(id: RunoffModelId): NaturalFlowGenerator {
	if (!Object.hasOwn(NATURAL_FLOW, id)) throw new Error(`unknown runoff model "${String(id)}"`);
	return NATURAL_FLOW[id];
}
