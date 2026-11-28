// The Data tab's per-chart derived tables (SeriesTab.svelte): the charted catchment rain's zero-rain shading, the
// charted flow record's gap fill and Fit-automatically flag lanes, gauge vs logger agreement, catchment rain vs
// CHIRPS, and the double mass. Each read the whole `values` map, which the tab replaces as each series' values
// arrive, so each re-ran over its 40-year records on every arrival while the tab loaded, though the records it reads
// had not changed. Wrapped in perValues (./perValues.ts), each runs once per record object and argument list: the
// records it reads, and the settings it reads (by identity: the tab derives `dq` once per data-quality change, and
// the rest are the settings' own fields). A new tab instance makes its own (memo held weakly, per record).
import {
	agreementOptions,
	doubleMass,
	locationCalibrationSettings,
	observedAgreement,
	rainVsChirps,
	rainVsChirpsCheck,
	recordFlowFlags,
	resolveChirpsFitPeriod,
	resolveFlowGapFill,
	resolveQualityFlags,
	resolveZeroRain,
	toEpochDay,
	type CalibrationFlowKind,
	type DataQualitySettings,
	type GapFillKind,
	type ProjectSettings
} from '@water-management/engine';
import { flowFlagLanes } from '#lib/calibration/flowFlags.js';
import type { Daily } from './coverage';
import { flowFillShading, type FlowFillShading } from './flowFill';
import { perValues } from './perValues';
import { zeroRainShading } from './zeroRain';

type Settings = ProjectSettings | null | undefined;

export function chartDerived() {
	return {
		/** Gauge vs logger, over the two records. */
		agreement: perValues((observed: Daily, logger: Daily, dq: DataQualitySettings) =>
			observedAgreement({ flow_observed_m3s: observed, flow_logger_m3s: logger }, agreementOptions(dq))
		),
		/** Catchment rain's water years far below CHIRPS. */
		lowVsChirps: perValues((rain: Daily, chirps: Daily, dq: DataQualitySettings) => rainVsChirpsCheck(rainVsChirps({ rain_catchment_mm: rain, rain_chirps_mm: chirps }, dq))),
		/** Double mass of catchment rain against CHIRPS, on the days a run would use. */
		doubleMass: perValues((rain: Daily, chirps: Daily, zeroRainRuns: ProjectSettings['zeroRainRuns'] | null, dq: DataQualitySettings) =>
			doubleMass({ rain_catchment_mm: rain, rain_chirps_mm: chirps }, resolveZeroRain(zeroRainRuns, []), dq)
		),
		/** The charted catchment rain's missing and spread days; accumulations judged against the CHIRPS a run reads. */
		shading: perValues(
			(
				rain: Daily,
				chirps: Daily | null,
				zeroRainRuns: ProjectSettings['zeroRainRuns'] | null,
				bias: ProjectSettings['chirpsBiasCorrection'],
				fitPeriod: ProjectSettings['chirpsFitPeriod'],
				dq: DataQualitySettings
			) => zeroRainShading(rain, resolveZeroRain(zeroRainRuns, []), chirps, bias ?? 'monthly', { fitPeriod: resolveChirpsFitPeriod(fitPeriod, []), dq })
		),
		/** The days a run fills in the charted flow record, with the donor record it fills from. */
		flowShading: perValues(
			(record: Daily, kind: GapFillKind, flowGapFill: ProjectSettings['flowGapFill'], donor: Daily | null, qualityFlags: ProjectSettings['qualityFlags']) =>
				flowFillShading(kind, record, resolveFlowGapFill(flowGapFill), donor, resolveQualityFlags(qualityFlags).lowFlowPeriods)
		),
		/**
		 * The per-day quality flags of a flow record Fit automatically can score: a gauge location's own rules (its
		 * row of the located settings) over the outlet's.
		 */
		flagLanes: perValues(
			(
				record: Daily,
				kind: CalibrationFlowKind,
				sited: string | null,
				located: ProjectSettings | null,
				settings: Settings,
				dq: DataQualitySettings,
				flowShading: FlowFillShading | null
			) => {
				const here = sited && located ? locationCalibrationSettings(located, sited) : settings;
				const qualityFlags = resolveQualityFlags(here?.qualityFlags);
				const flags = recordFlowFlags({
					kind,
					series: record,
					start: toEpochDay(record.startDate),
					days: record.values.length,
					settings: { qualityFlags, dataQuality: dq },
					siteNodeId: sited,
					flowFill: flowShading ? { [kind]: flowShading } : null
				});
				return flowFlagLanes(flags, record.startDate, qualityFlags);
			}
		)
	};
}
