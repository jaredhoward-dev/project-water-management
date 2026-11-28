// The Data tab's per-chart tables run once per record while the tab loads (chartDerived.ts): the tab replaces its
// values map as each series arrives and re-derives them all. Counts passes of the heavy leaf functions (stubbed
// here: their answers are pinned by their own tests), not wall-clock.
import { describe, expect, it, vi } from 'vitest';
import * as engine from '@water-management/engine';
import { defaultProjectSettings, resolveDataQuality } from '@water-management/engine';
import type { Daily } from './coverage';
import * as zeroRain from './zeroRain';
import * as flowFill from './flowFill';
import * as flowFlags from '#lib/calibration/flowFlags.js';

vi.mock('@water-management/engine', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@water-management/engine')>();
	return {
		...actual,
		observedAgreement: vi.fn(() => ({})),
		doubleMass: vi.fn(() => ({})),
		rainVsChirps: vi.fn(() => null),
		recordFlowFlags: vi.fn(() => new Uint8Array(0))
	};
});
vi.mock('./zeroRain', () => ({ zeroRainShading: vi.fn(() => ({})) }));
vi.mock('./flowFill', () => ({ flowFillShading: vi.fn(() => null) }));
vi.mock('#lib/calibration/flowFlags.js', () => ({ flowFlagLanes: vi.fn(() => []) }));

const { chartDerived } = await import('./chartDerived');

const rec = (n: number): Daily => ({ startDate: '2020-01-01', values: Array.from({ length: n }, (_, i) => i) });

describe('chartDerived while the series arrive one at a time', () => {
	it('works each table out once for its records, not again on every later arrival', () => {
		const settings = defaultProjectSettings();
		const dq = resolveDataQuality(settings.dataQuality);
		const memo = chartDerived();
		const ids = ['rain', 'chirps', 'observed', 'logger', ...Array.from({ length: 20 }, (_, i) => `other${i}`)];
		const recs = Object.fromEntries(ids.map((id) => [id, rec(50)]));
		vi.clearAllMocks();
		let values: Record<string, Daily> = {};
		// As the tab does: each arrival replaces `values` and every derived reads it again.
		for (const id of ids) {
			values = { ...values, [id]: recs[id]! };
			const { rain, chirps, observed, logger } = values;
			if (rain) memo.shading(rain, chirps ?? null, settings.zeroRainRuns ?? null, settings.chirpsBiasCorrection, settings.chirpsFitPeriod, dq);
			if (observed) {
				const fill = memo.flowShading(observed, 'flow_observed_m3s', settings.flowGapFill, null, settings.qualityFlags);
				memo.flagLanes(observed, 'flow_observed_m3s', null, null, settings, dq, fill);
			}
			if (observed && logger) memo.agreement(observed, logger, dq);
			if (rain && chirps) {
				memo.lowVsChirps(rain, chirps, dq);
				memo.doubleMass(rain, chirps, settings.zeroRainRuns ?? null, dq);
			}
		}
		// The shading ran with no CHIRPS, then again once CHIRPS arrived; never for the 20 unrelated arrivals.
		expect(zeroRain.zeroRainShading).toHaveBeenCalledTimes(2);
		expect(flowFill.flowFillShading).toHaveBeenCalledTimes(1);
		expect(engine.recordFlowFlags).toHaveBeenCalledTimes(1);
		expect(flowFlags.flowFlagLanes).toHaveBeenCalledTimes(1);
		expect(engine.observedAgreement).toHaveBeenCalledTimes(1);
		expect(engine.rainVsChirps).toHaveBeenCalledTimes(1);
		expect(engine.doubleMass).toHaveBeenCalledTimes(1);
	});

	it('works a table out again when a record it reads or a setting changes', () => {
		const settings = defaultProjectSettings();
		const dq = resolveDataQuality(settings.dataQuality);
		const memo = chartDerived();
		const [rain, chirps] = [rec(10), rec(10)];
		vi.clearAllMocks();
		memo.doubleMass(rain, chirps, null, dq);
		memo.doubleMass(rain, chirps, null, dq);
		expect(engine.doubleMass).toHaveBeenCalledTimes(1);
		// A new CHIRPS record (the second argument), new limits, an edited catchment rain.
		memo.doubleMass(rain, rec(10), null, dq);
		memo.doubleMass(rain, chirps, null, resolveDataQuality({ ...(settings.dataQuality ?? {}) }));
		memo.doubleMass({ ...rain }, chirps, null, dq);
		expect(engine.doubleMass).toHaveBeenCalledTimes(4);
	});
});
