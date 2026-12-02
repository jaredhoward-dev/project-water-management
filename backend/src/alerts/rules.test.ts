// Hysteresis (WP-2.13): a rule fires once on crossing, stays quiet while the
// value hovers at the line, and re-arms only after recovering past the margin.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALERT_KINDS, DAM_MARGIN, dailyCap, DEFAULT_DAILY_CAP, defaultMode, fires, recovered, step, THRESHOLD, type AlertKind } from './rules.js';

afterEach(() => vi.unstubAllEnvs());

/** Run a value series through step(), returning each step and how many events opened. */
function simulate(kind: AlertKind, threshold: number, values: (number | null)[]) {
	let firing = false;
	let opened = 0;
	const steps = values.map((v) => {
		const s = step(firing, kind, threshold, v);
		if (s === 'open') {
			firing = true;
			opened++;
		} else if (s === 'clear') firing = false;
		return s;
	});
	return { steps, opened, firing };
}

describe('dam_below hysteresis', () => {
	it('fires once on crossing below the threshold', () => {
		expect(simulate('dam_below', 0.3, [0.5, 0.4, 0.29, 0.2]).steps).toEqual(['keep', 'keep', 'open', 'keep']);
	});

	it('sends one alert for a dam hovering at the threshold, not one a day', () => {
		const hover = [0.31, 0.29, 0.31, 0.29, 0.32, 0.28, 0.34, 0.29];
		const r = simulate('dam_below', 0.3, hover);
		expect(r.opened).toBe(1);
		expect(r.steps.filter((s) => s === 'clear')).toEqual([]);
	});

	it('re-arms only after recovering to threshold + 5 points, then fires again on the next crossing', () => {
		const r = simulate('dam_below', 0.3, [0.2, 0.34, 0.349, 0.35, 0.36, 0.29]);
		expect(r.steps).toEqual(['open', 'keep', 'keep', 'clear', 'keep', 'open']);
		expect(r.opened).toBe(2);
		expect(recovered('dam_below', 0.3, 0.3 + DAM_MARGIN)).toBe(true);
	});

	it('re-arms at a full dam when the threshold + 5 points is past 100 % (a level of 96–99 %, which the editor allows)', () => {
		// The dam is a fraction 0–1: 0.97 + 0.05 can never be reached, so the event would fire once and never again.
		const r = simulate('dam_below', 0.97, [0.9, 0.99, 1, 0.9]);
		expect(r.steps).toEqual(['open', 'keep', 'clear', 'open']);
		expect(recovered('dam_below', 0.99, 1)).toBe(true);
		expect(recovered('dam_below', 0.99, 0.995)).toBe(false);
		expect(recovered('dam_below', 0.95, 1)).toBe(true);
		expect(recovered('dam_below', 0.95, 0.999)).toBe(false);
	});

	it('clears when the figure is gone (the farm left the publication), and does nothing on none while quiet', () => {
		expect(simulate('dam_below', 0.3, [0.2, null]).steps).toEqual(['open', 'clear']);
		expect(simulate('dam_below', 0.3, [null, Number.NaN]).steps).toEqual(['keep', 'keep']);
	});
});

describe('the other kinds', () => {
	it('ewr_forecast_fail fires at N days and re-arms at N − 2 or fewer (never below 0)', () => {
		expect(simulate('ewr_forecast_fail', 3, [0, 3, 2, 3, 1, 4]).steps).toEqual(['keep', 'open', 'keep', 'keep', 'clear', 'open']);
		expect(recovered('ewr_forecast_fail', 1, 0)).toBe(true);
		expect(recovered('ewr_forecast_fail', 1, 1)).toBe(false);
	});

	it('data_stale fires past its threshold of late days and re-arms once under it', () => {
		expect(simulate('data_stale', 3, [-5, 3, 4, 3, 2, 5]).steps).toEqual(['keep', 'keep', 'open', 'keep', 'clear', 'open']);
	});

	it('feed_failing and job_dead fire at N and re-arm only at 0', () => {
		expect(simulate('feed_failing', 3, [1, 3, 5, 1, 0, 3]).steps).toEqual(['keep', 'open', 'keep', 'keep', 'clear', 'open']);
		expect(simulate('job_dead', 1, [0, 1, 2, 0]).steps).toEqual(['keep', 'open', 'keep', 'clear']);
	});

	it('farms_short fires at N farms short and re-arms only when none is (issue #120)', () => {
		expect(simulate('farms_short', 2, [0, 1, 2, 3, 1, 0, 2]).steps).toEqual(['keep', 'keep', 'open', 'keep', 'keep', 'clear', 'open']);
		// A person's publication has no value: a firing alert clears, a quiet one stays quiet.
		expect(simulate('farms_short', 1, [3, null, null]).steps).toEqual(['open', 'clear', 'keep']);
	});

	it('restriction_published never fires on a value (each notice change is its own event)', () => {
		expect(fires('restriction_published', 0, 100)).toBe(false);
	});
});

describe('thresholds', () => {
	it('accepts each kind’s range and refuses the rest (the 051 CHECK)', () => {
		expect(THRESHOLD.dam_below.safeParse(0.3).success).toBe(true);
		expect(THRESHOLD.dam_below.safeParse(30).success).toBe(false);
		expect(THRESHOLD.dam_below.safeParse(0).success).toBe(false);
		expect(THRESHOLD.ewr_forecast_fail.safeParse(2.5).success).toBe(false);
		expect(THRESHOLD.data_stale.safeParse(61).success).toBe(false);
		expect(THRESHOLD.restriction_published.safeParse(0).success).toBe(true);
		expect(THRESHOLD.restriction_published.safeParse(1).success).toBe(false);
		expect(THRESHOLD.farms_short.safeParse(1).success).toBe(true);
		expect(THRESHOLD.farms_short.safeParse(0).success).toBe(false);
		expect(THRESHOLD.farms_short.safeParse(1.5).success).toBe(false);
	});
});

describe('defaultMode (mirrors 051 alert_audience; alerts.db.test.ts checks the database side)', () => {
	it('gives an applicant nothing, a farmer dam and notice alerts only, and viewers opt-in kinds', () => {
		for (const k of ALERT_KINDS) expect(defaultMode('contributor', k)).toBeNull();
		expect(ALERT_KINDS.filter((k) => defaultMode('farmer', k) !== null)).toEqual(['dam_below', 'restriction_published']);
		expect(defaultMode('viewer', 'dam_below')).toBe('off');
		expect(defaultMode('viewer', 'ewr_forecast_fail')).toBe('off');
		expect(defaultMode('viewer', 'data_stale')).toBeNull();
		expect(defaultMode('editor', 'job_dead')).toBe('off');
		expect(defaultMode('owner', 'job_dead')).toBe('immediate');
		// farms_short (issue #120): the WUA's staff; a viewer may opt in; a farmer never (neighbours' shortfalls).
		expect(defaultMode('editor', 'farms_short')).toBe('immediate');
		expect(defaultMode('owner', 'farms_short')).toBe('immediate');
		expect(defaultMode('viewer', 'farms_short')).toBe('off');
		expect(defaultMode('farmer', 'farms_short')).toBeNull();
	});

	it('gives an analyst (435, issue #960) exactly a viewer’s defaults', () => {
		expect(ALERT_KINDS.map((k) => defaultMode('analyst', k))).toEqual(ALERT_KINDS.map((k) => defaultMode('viewer', k)));
	});
});

describe('a value that is not a number (a NaN or an infinity from a broken figure)', () => {
	it('clears a firing rule and never opens a quiet one, for every kind', () => {
		for (const kind of ALERT_KINDS) {
			for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
				expect(step(true, kind, DEFAULT_TEST_THRESHOLD[kind], v), `${kind} firing, ${v}`).toBe('clear');
				expect(step(false, kind, DEFAULT_TEST_THRESHOLD[kind], v), `${kind} quiet, ${v}`).toBe('keep');
			}
		}
		// Positive control: a real value past the line opens it.
		expect(step(false, 'dam_below', 0.3, 0.1)).toBe('open');
		expect(step(false, 'job_dead', 1, 1)).toBe('open');
	});
});

describe('dailyCap (ALERTS_DAILY_CAP: what the worker claims by and GET /me/alerts says)', () => {
	it('is the default when unset or blank', () => {
		vi.stubEnv('ALERTS_DAILY_CAP', undefined);
		expect(dailyCap()).toBe(DEFAULT_DAILY_CAP);
		for (const blank of ['', '   ']) {
			vi.stubEnv('ALERTS_DAILY_CAP', blank);
			expect(dailyCap(), JSON.stringify(blank)).toBe(DEFAULT_DAILY_CAP);
		}
	});

	it('takes a whole number of 0 or more, 0 sending every alert to the digest', () => {
		for (const [raw, n] of [['0', 0], ['2', 2], [' 12 ', 12], ['1000', 1000]] as const) {
			vi.stubEnv('ALERTS_DAILY_CAP', raw);
			expect(dailyCap(), raw).toBe(n);
		}
	});

	it('falls back to the default on a negative, a fraction or words, rather than claiming by them', () => {
		for (const raw of ['-1', '2.5', 'five', 'NaN', 'Infinity', '1e400']) {
			vi.stubEnv('ALERTS_DAILY_CAP', raw);
			expect(dailyCap(), raw).toBe(DEFAULT_DAILY_CAP);
		}
	});
});

const DEFAULT_TEST_THRESHOLD: Record<AlertKind, number> = {
	dam_below: 0.3,
	ewr_forecast_fail: 3,
	data_stale: 3,
	restriction_published: 0,
	job_dead: 1,
	feed_failing: 3,
	farms_short: 1
};
