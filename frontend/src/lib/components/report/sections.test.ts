import { afterEach, describe, expect, it } from 'vitest';
import type { Run } from '#lib/api/types.js';
import { FORECAST_RAIN_NOTE, REPORT_NOT_EVIDENCE, REPORT_NOT_SIGNED } from '@water-management/engine';
import { disclaimerSection, forecastNote, isReportReady, readFirst, reportCharts, reportPeriod, reportRunName, reportSections, reportStamp, reportTimeZone } from './sections';

const tz = process.env.TZ;
afterEach(() => {
	process.env.TZ = tz;
});

describe('the run report’s dates (issue #878: the project’s clock, never the viewer’s)', () => {
	it('dates a moment near the project’s midnight on the project’s day, whatever the viewer’s zone (skewed TZ)', () => {
		// 22:30 UTC is already 27 Oct in Johannesburg, still 26 Oct in St John's.
		const at = '2026-10-26T22:30:00.000Z';
		for (const viewer of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
			process.env.TZ = viewer;
			expect(reportStamp(at, 'Africa/Johannesburg')).toBe('27 Oct 2026 00:30');
			expect(reportStamp(at, 'America/St_Johns')).toBe('26 Oct 2026 20:00');
			expect(reportRunName({ label: '', createdAt: at }, 'Africa/Johannesburg')).toBe('Run of 27 Oct 2026 00:30');
			expect(reportRunName({ label: 'Dry year', createdAt: at }, 'Africa/Johannesburg')).toBe('Dry year');
		}
		// One minute before the project's midnight stays on the earlier day.
		expect(reportStamp('2026-10-26T21:59:00.000Z', 'Africa/Johannesburg')).toBe('26 Oct 2026 23:59');
		expect(reportStamp(null, 'Africa/Johannesburg')).toBe('–');
	});

	it('takes the project’s zone, the default zone when the API sends none', () => {
		expect(reportTimeZone({ timeZone: 'America/St_Johns' })).toBe('America/St_Johns');
		expect(reportTimeZone({})).toBe('Africa/Johannesburg');
		expect(reportTimeZone(null)).toBe('Africa/Johannesburg');
	});
});

type R = Pick<Run, 'summary' | 'model' | 'notes'>;
const run = (over: { curtailment?: boolean; nodes?: number; notes?: string; assurance?: number } = {}): R =>
	({
		summary: {
			farms: [],
			warnings: [],
			calibration: null,
			...(over.curtailment ? { curtailment: {} } : {}),
			...(over.assurance !== undefined ? { supplyAssurance: { reliability: Array.from({ length: over.assurance }, (_, i) => ({ nodeId: `n${i}` })) } } : {})
		},
		model: { nodes: Array.from({ length: over.nodes ?? 0 }, (_, i) => ({ id: `n${i}`, name: `Node ${i}` })) },
		notes: over.notes ?? ''
	}) as unknown as R;

describe('reportSections', () => {
	it('lists every section in the report order when the run has the data for all of them', () => {
		expect(reportSections(run({ curtailment: true, nodes: 3, notes: 'Baseline for the licence.', assurance: 2 }), { previousPublication: true }).map((s) => s.id)).toEqual([
			'cover',
			'network',
			'inputs',
			'calibration',
			'curtailment',
			'ewr',
			'assurance',
			'farms',
			'notes',
			'changes',
			'validation',
			'signoff',
			'disclaimer'
		]);
	});

	it('leaves out a section whose data the run lacks, with no placeholder', () => {
		const ids = reportSections(run()).map((s) => s.id);
		expect(ids).toEqual(['cover', 'inputs', 'calibration', 'ewr', 'farms', 'validation', 'signoff', 'disclaimer']);
	});

	it('prints the assurance of supply only for a run that has it with someone to assure (engine ≥ 0.32.0)', () => {
		expect(reportSections(run({ assurance: 1 })).find((s) => s.id === 'assurance')?.title).toBe('Assurance of supply');
		expect(reportSections(run({ assurance: 0 })).some((s) => s.id === 'assurance')).toBe(false);
		expect(reportSections(run()).some((s) => s.id === 'assurance')).toBe(false);
	});

	it('lists the changes since the previous publication only when there is one (issue #70)', () => {
		expect(reportSections(run(), { previousPublication: true }).find((s) => s.id === 'changes')?.title).toBe('Changes since the previous publication');
		expect(reportSections(run()).some((s) => s.id === 'changes')).toBe(false);
	});

	it('always closes with the validation statement, the sign-off and the disclaimer (WP-3.13), even when unsigned', () => {
		expect(reportSections(run()).slice(-3).map((s) => s.title)).toEqual(['Validation statement', 'Professional sign-off', 'Disclaimer']);
	});

	it('opened from Compare runs (against a baseline) is an impact report, the impact first after the cover', () => {
		const s = reportSections(run({ nodes: 3 }), { impact: true });
		expect(s.slice(0, 3).map((x) => [x.id, x.title])).toEqual([
			['cover', 'Impact report'],
			['impact', 'Impact against the baseline'],
			['network', 'Network']
		]);
		expect(reportSections(run()).some((x) => x.id === 'impact')).toBe(false);
		expect(reportSections(run())[0]!.title).toBe('Catchment report');
	});

	it('treats whitespace-only notes as no notes', () => {
		expect(reportSections(run({ notes: '  \n ' })).some((s) => s.id === 'notes')).toBe(false);
	});

	it('copes with a run from an older API that has no model snapshot', () => {
		const r = { ...run(), model: undefined } as R;
		expect(reportSections(r).some((s) => s.id === 'network')).toBe(false);
	});
});

describe('reportCharts', () => {
	it('draws the hydrograph with the calibration and the EWR chart with the EWR section', () => {
		expect(reportCharts(reportSections(run()))).toEqual(['hydrograph', 'ewr']);
		expect(reportCharts([{ id: 'cover', title: '' }])).toEqual([]);
	});
});

describe('isReportReady', () => {
	it('waits for the data and for every chart to draw', () => {
		expect(isReportReady(false, ['hydrograph'], { hydrograph: true })).toBe(false);
		expect(isReportReady(true, ['hydrograph', 'ewr'], { hydrograph: true })).toBe(false);
		expect(isReportReady(true, ['hydrograph', 'ewr'], { hydrograph: true, ewr: false })).toBe(false);
		expect(isReportReady(true, ['hydrograph', 'ewr'], { hydrograph: true, ewr: true })).toBe(true);
	});

	it('is ready at once when the data is in and there is nothing to draw', () => {
		expect(isReportReady(true, [], {})).toBe(true);
	});
});

describe('forecastNote', () => {
	type F = Pick<Run, 'summary' | 'forecastRainSource'>;
	const forecastRun = (source?: Run['forecastRainSource']): F =>
		({ summary: { forecast: { from: '2022-01-29', to: '2022-02-11' } }, ...(source !== undefined ? { forecastRainSource: source } : {}) }) as unknown as F;

	it('credits CHIRPS-GEFS on a forecast run whose forecast days a CHIRPS-GEFS feed wrote', () => {
		expect(forecastNote(forecastRun('chirps_gefs'))).toBe(FORECAST_RAIN_NOTE('2022-01-29', 'chirps_gefs'));
		expect(forecastNote(forecastRun('chirps_gefs'))).toMatch(/^From 2022-01-29, this run uses forecast rain \(CHIRPS-GEFS/);
	});

	it('credits ECMWF open data, CC BY 4.0, on a forecast an ECMWF ENS feed wrote (issue #604 R4-E)', () => {
		expect(forecastNote(forecastRun('ecmwf_ens'))).toBe(FORECAST_RAIN_NOTE('2022-01-29', 'ecmwf_ens'));
		expect(forecastNote(forecastRun('ecmwf_ens'))).toContain('(the ECMWF ENS forecast; ECMWF open data, CC BY 4.0)');
	});

	it('gives any other forecast run (uploaded, or its source not recorded) the plain line', () => {
		const plain = /^From 2022-01-29, this run uses forecast rain, not recorded rain\./;
		expect(forecastNote(forecastRun('other'))).toMatch(plain);
		expect(forecastNote(forecastRun(null))).toMatch(plain);
		expect(forecastNote(forecastRun())).toMatch(plain);
	});

	it('gives a run with no forecast days none', () => {
		expect(forecastNote({ summary: {} } as unknown as F)).toBeNull();
	});
});

describe('readFirst (the cover box)', () => {
	const sections = reportSections(run({ nodes: 3 }));
	const signer = { fullName: 'A Person', registrationBody: 'ECSA', registrationNo: '123' };

	it('points to the Disclaimer by its section number', () => {
		expect(disclaimerSection(sections)).toBe(sections.length - 1);
		expect(readFirst(sections, [], false).text).toContain(`(see the Disclaimer, section ${sections.length - 1})`);
	});

	it('says who signed, or that no one did', () => {
		expect(readFirst(sections, [signer], false).status).toBe('Signed off by A Person (ECSA 123).');
		expect(readFirst(sections, [], false).status).toBe(REPORT_NOT_SIGNED);
	});

	it('marks an unsigned run used as evidence as not for a licence application, and only that', () => {
		expect(readFirst(sections, [], true).notEvidence).toBe(REPORT_NOT_EVIDENCE);
		expect(readFirst(sections, [], false).notEvidence).toBeNull();
		expect(readFirst(sections, [signer], true).notEvidence).toBeNull();
	});
});

describe('the report’s day counts (issue #51 on the printed report)', () => {
	it('counts a forecast run’s summary figures over its recorded days, as the Runs tab does, and its period over every day', () => {
		// 1 Jan to 31 Jan, forecast from 25 Jan: 31 days in the run, 24 recorded.
		const run = { startDate: '2022-01-01', endDate: '2022-01-31', forecastFrom: '2022-01-25' };
		expect(reportPeriod(run)).toEqual({ days: 31, summaryDays: 24, summaryEnd: '2022-01-24' });
	});

	it('counts an ordinary run over all its days', () => {
		expect(reportPeriod({ startDate: '2022-01-01', endDate: '2022-01-31', forecastFrom: null })).toEqual({ days: 31, summaryDays: 31, summaryEnd: '2022-01-31' });
		expect(reportPeriod({ startDate: '2022-01-01', endDate: '2022-01-31' })).toEqual({ days: 31, summaryDays: 31, summaryEnd: '2022-01-31' });
	});
});
