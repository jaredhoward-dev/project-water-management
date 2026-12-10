// One line under each settings panel's heading saying what it is set to now
// (issue #468), so the page reads as a list of current values and a panel
// needn't be scanned field by field to know whether it matters. They follow the
// unsaved form. Pure: SettingsTab (Model settings, settingsSummaries) and
// CalibrationSettings (the Calibration page's four panels, calibrationSummaries)
// pass the derived figures in.
import { defaultDataQualitySettings, resolveGapRain, zeroFlowMonthsText, type ProjectSettings } from '@water-management/engine';
import { gapRainChoiceText } from '#lib/components/series/gapRain.js';
import { dailyEwrWithSource } from '#lib/components/ewr/notMet.js';
import type { AutoRunSettings, OutcomeSettings, OutlookSettings } from '#lib/api/types.js';
import { fmtDay, fmtNum, fmtPct, fmtQty } from '#lib/format/number.js';
import type { SettingsSectionId } from './sections';

/** What Model settings' lines read. */
export interface SummaryInput {
	s: ProjectSettings & { autoRun?: Partial<AutoRunSettings>; outcomes?: OutcomeSettings; outlook?: OutlookSettings };
	/** The pragmatic EWR in a year (Mm³). */
	ewrAnnualMm3: number;
	/** Where the daily EWR at the outlet comes from (the EWR panel's own line). */
	ewrSource: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** settings.gapRain as a run takes it: null for CHIRPS alone (absent, null or the default written out). */
const gapRainOf = (s: Pick<ProjectSettings, 'gapRain'>) => resolveGapRain(s.gapRain, []);

/** "1 Oct 2015 – 30 Sep 2020", "from 1 Oct 2015", "to …", or null for neither. */
export function dateSpan(start: string | null | undefined, end: string | null | undefined): string | null {
	if (start && end) return `${fmtDay(start)} – ${fmtDay(end)}`;
	if (start) return `from ${fmtDay(start)}`;
	if (end) return `to ${fmtDay(end)}`;
	return null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtMonthDay = (month: number, day: number) => `${day} ${MONTHS[month - 1] ?? month}`;

/** How many of the data-quality limits differ from their defaults (a missing one is the default). */
export function changedLimits(dq: Record<string, unknown> | undefined): number {
	if (!dq) return 0;
	const d = defaultDataQualitySettings() as unknown as Record<string, unknown>;
	return Object.keys(d).filter((k) => k in dq && JSON.stringify(dq[k]) !== JSON.stringify(d[k])).length;
}

/** What the Calibration page's settings panels' lines read (issue #586). */
export interface CalibrationSummaryInput {
	s: SummaryInput['s'];
	/** The sum of the hydrological units' areas (km²), the catchment area when none is set. */
	unitAreaKm2: number;
	/** The PE GR4J runs on in a year (mm). */
	peAnnualMm: number;
	/**
	 * The ticked calibration locations by name (issue #659), and the headline's name when there are several; null
	 * while the network isn't known.
	 */
	locations?: { names: string[]; headline: string | null; /** The outlet is one of them (settings.calibrateAtOutlet). */ outlet: boolean } | null;
}

/**
 * The lines of the four panels on the Calibration page, Flow calibration, Calibration record, Fit the parameters and
 * the WR2012 check (CalibrationSettings.svelte, issue #586 round 3).
 */
/** "Calibrated at Weir, Outlet · headline Weir" (past three, "Calibrated at 4 locations"), or that none is; null while not known. */
function locationsText(l: CalibrationSummaryInput['locations']): string | null {
	if (!l) return null;
	if (!l.names.length) return 'No location calibrated';
	const where = l.names.length > 3 ? `${fmtNum(l.names.length)} locations` : l.names.join(', ');
	return `Calibrated at ${where}${l.headline ? ` · headline ${l.headline}` : ''}`;
}

export function calibrationSummaries(i: CalibrationSummaryInput): Partial<Record<SettingsSectionId, string>> {
	const s = i.s;
	const exclusions = s.calibrationExclusions?.length ?? 0;
	const area = s.calibration?.catchmentAreaKm2 ?? null;
	const g = s.gr4j;
	const span = dateSpan(s.calibrationStart, s.calibrationEnd);
	return {
		'set-flow': [
			g ? `GR4J X1 ${fmtNum(g.x1, 0)} mm, X3 ${fmtNum(g.x3, 0)} mm, X4 ${fmtNum(g.x4, 2, true)} days${g.x2 ? `, X2 ${fmtNum(g.x2, 2, true)} mm` : ''}` : 'GR4J',
			`${fmtNum(area != null && area > 0 ? area : i.unitAreaKm2, 1, true)} km²`,
			`PE ${fmtNum(i.peAnnualMm)} mm a year${s.pe?.kind === 'monthly' ? ' (monthly PE)' : ''}`,
			s.arealRain ? 'areal correction on' : null
		]
			.filter(Boolean)
			.join(' · '),
		'set-record': [
			locationsText(i.locations),
			// The outlet location's window (the top level's) and what it leaves out, said as the outlet's (issue #659); not
			// named when the outlet isn't a location, as no fit uses them.
			...(!i.locations || i.locations.outlet
				? [
						i.locations ? `outlet: ${span ?? 'the whole flow record'}` : (span ?? 'The whole flow record'),
						exclusions ? `${plural(exclusions, 'period')} left out` : null,
						// Engine ≥ 1.90.0 (issue #557): named only when set.
						s.qualityFlags?.lowFlowPeriods?.length ? `low flows only in ${plural(s.qualityFlags.lowFlowPeriods.length, 'period')}` : null,
						// Engine ≥ 1.81.0 (issue #507 item 2): named only when set.
						s.qualityFlags?.zeroFlowMonths?.length ? `river stops ${zeroFlowMonthsText(s.qualityFlags.zeroFlowMonths)}` : null
					]
				: [])
		]
			.filter(Boolean)
			.join(' · '),
		// Not the fit record's line: the page's header says where the parameters came from (fitSummary), and the panel
		// repeated it word for word (issue #586, C19). The panel's own state is its calibration rules.
		'set-fit': s.calibrationRules
			? `Calibration rules revision ${s.calibrationRules.revision} · ${s.calibrationRules.signedOff ? `signed off by ${s.calibrationRules.signedOff.by}` : 'draft, not signed off'}`
			: 'No calibration rules',
		'set-wr2012': s.wr2012?.reference
			? `On: quaternary ${s.wr2012.reference.quaternary || '(unnamed)'}, MAR ${fmtQty(s.wr2012.reference.marMm3, 3)} Mm³`
			: 'Off: runs aren’t compared with WR2012'
	};
}

export function settingsSummaries(i: SummaryInput): Partial<Record<SettingsSectionId, string>> {
	const s = i.s;
	const apan = (s.apanMm ?? []).reduce((t, v) => t + (v || 0), 0);
	const ranges = Array.isArray(s.chirpsFitPeriod) ? s.chirpsFitPeriod.length : 0;
	const bias = s.chirpsBiasCorrection === 'none' ? 'Raw CHIRPS fills gaps' : 'CHIRPS bias-corrected per month fills gaps';
	const zr = s.zeroRainRuns;
	const restrict = s.droughtRestriction;
	const auto = s.autoRun;
	return {
		'set-period': dateSpan(s.simulationStart, s.simulationEnd) ?? 'The whole rain record',
		'set-rain': [
			// The gap-filling product (engine ≥ 1.101.0, issue #604): first, only when one is chosen, so the line reads as before otherwise.
			gapRainOf(s) ? `Gaps from ${gapRainChoiceText(gapRainOf(s))}` : null,
			bias + (s.chirpsBiasCorrection !== 'none' && s.chirpsQuantileMap ? ', quantile-mapped' : ''),
			s.chirpsBiasCorrection === 'none' ? null : ranges ? `fitted on ${plural(ranges, 'range')} of years` : 'fitted on the whole record',
			zr?.mode === 'asRecorded' ? 'zero runs as recorded' : 'zero runs treated as missing',
			s.rainSource?.length ? plural(s.rainSource.length, 'rain-source period') : null
		]
			.filter(Boolean)
			.join(' · '),
		'set-demand': [
			`A-pan ${fmtNum(apan)} mm a year`,
			`effective rain ${fmtPct(s.effectiveRainFraction ?? 0, 0)}`,
			`soil-water store ${fmtNum(s.effectiveRainStoreMm ?? 0)} mm`,
			// Under GR4J the threshold only decides which rain days reduce irrigation demand (it moved here from Flow calibration, issue #521).
			`rain threshold ${fmtNum(s.calibration?.rainThresholdMm ?? 0, 1, true)} mm`,
			s.lakeEvapFactorMonthly ? 'dam evaporation by month' : `dam evaporation ${fmtNum(s.lakeEvapFactor ?? 0, 2, true)} × A-pan`
		].join(' · '),
		// Flow generation (issue #553 round 3): the method (Per unit, the only one since issue #658), the
		// units on a station, and what each unit's natural MAR share splits (one share per unit since the flow-share methods
		// went, issue #616).
		'set-share': [
			'Per unit',
			// The catchment's station (issue #612 follow-up): said only when set, since most projects run on the rain series.
			s.rainStations?.catchment ? 'catchment rain from a station' : null,
			(() => {
				const n = Object.keys(s.rainStations?.units ?? {}).length;
				return n ? `${plural(n, 'unit')} on a rainfall station` : 'no unit on a rainfall station';
			})(),
			// CHIRPS as a unit's driver (engine ≥ 1.114.0): said only when set, as the catchment's station is.
			(() => {
				const n = Object.keys(s.unitRain?.chirpsUnits ?? {}).filter((id) => !s.rainStations?.units?.[id]).length;
				return n ? (n === 1 ? '1 unit on its own CHIRPS' : `${n} units on their own CHIRPS`) : null;
			})(),
			// A unit's satellite rain other than CHIRPS (engine ≥ 1.126.0, issue #1007): said only when set.
			(() => {
				const n = Object.keys(s.unitRain?.satelliteUnits ?? {}).length;
				return n ? (n === 1 ? '1 unit on IMERG satellite rain' : `${n} units on IMERG satellite rain`) : null;
			})(),
			'EWR by each unit’s natural MAR'
		]
			.filter(Boolean)
			.join(' · '),
		'set-restrict': restrict ? `On: ${plural(restrict.levels?.length ?? 0, 'level')}, reviewed on ${plural(restrict.reviewDates?.length ?? 0, 'date')}` : 'Off',
		'set-ewr': [
			i.ewrSource,
			s.ewrDailySource && s.ewrDailySource.method !== 'pragmatic' ? null : `${fmtQty(i.ewrAnnualMm3, 3)} Mm³ a year`,
		]
			.filter(Boolean)
			.join(' · '),
		// Moved out of EWR (issue #521): the window results average over, and when a water year counts as met.
		'set-reporting': `${dateSpan(s.reportStart, s.reportEnd) ? `Reporting ${dateSpan(s.reportStart, s.reportEnd)}` : 'Reporting over the whole run'} · a water year is met at ${Math.round((s.assuranceAnnualThreshold ?? 0.9) * 1000) / 10} % of demand`,
		'set-reserve': s.ewrRules?.length
			? // A 'pragmatic' charge source is the daily outlet EWR, whichever source it comes from (engine ≥ 1.77.0, run.ts ewrChargeSites).
				`${plural(s.ewrRules.length, 'rule table')} · the EWR charge follows ${s.ewrChargeSource === 'ruleTable' ? 'the rule tables' : dailyEwrWithSource(s.ewrDailySource)}`
			: // The panel's own line says what having none means.
				'',
		'set-quality': (() => {
			const changed = changedLimits(s.dataQuality as unknown as Record<string, unknown> | undefined);
			return changed ? `${plural(changed, 'limit')} changed from the defaults` : 'The default limits';
		})(),
		'set-outcomes': (() => {
			const o = s.outcomes;
			const m = o?.yearClassMethod ?? 'auto';
			const classes = m === 'terciles' ? 'Terciles' : m === 'quintiles' ? 'Quintiles' : 'Automatic year classes';
			return `${classes}${o?.siteNodeId ? '' : ' · read at the outlet'}`;
		})(),
		'set-outlook': (() => {
			const o = s.outlook;
			const season = o?.season ? `Season ${fmtMonthDay(o.season.startMonth, o.season.startDay)} – ${fmtMonthDay(o.season.endMonth, o.season.endDay)}` : 'The default season';
			return o?.planningShare != null ? `${season} · planning share ${fmtPct(o.planningShare, 0)}` : season;
		})(),
		'set-evidence': s.evidenceUncertaintyRule ? 'An uncertainty rule is declared' : 'No uncertainty rule declared',
		'set-auto': auto?.enabled
			? `On: ${fmtNum(auto.debounceMinutes ?? 0)} minutes after new data, ${auto.publish === 'if_no_new_warnings' ? 'publishes if no new warnings' : 'never publishes'}`
			: 'Off: runs only when someone runs the model'
	};
}
