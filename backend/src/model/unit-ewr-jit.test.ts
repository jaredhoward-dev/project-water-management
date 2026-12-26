// The unstressed half of unit-ewr-jit.perf.test.ts (issue #973), in the unit
// suite so the stress harness can't rot unnoticed: its input still builds,
// has units with an EWR to sum, and a plain run and a capture run give the
// same output to the bit. The stress run itself is opt-in (perf project).
import { describe, expect, it } from 'vitest';
import { jitDifference, restrictionJitInput, unitEwrJitInput, unitEwrJitRun } from './unit-ewr-jit.child.js';

describe('the unit EWR stress harness (issue #973)', () => {
	it('builds the invented catchment and gives the same unit EWR sums and output on a plain run and a capture run', () => {
		const input = unitEwrJitInput();
		const plain = unitEwrJitRun(input, 0);
		const captured = unitEwrJitRun(input, 1);
		expect(plain).toEqual({ unitEwr: expect.stringMatching(/^[0-9a-f]{64}$/), output: expect.stringMatching(/^[0-9a-f]{64}$/), figures: expect.any(String), parts: expect.any(Object), restriction: '' });
		const figures = JSON.parse(plain.figures) as [string, number, number, number, number][];
		expect(figures.length).toBeGreaterThan(1);
		// Different sums per unit, so one unit's figures under another's id would show.
		expect(new Set(figures.map((f) => f[1])).size).toBe(figures.length);
		expect(figures.every((f) => f[1] > 0)).toBe(true);
		expect(captured).toEqual(plain);
	});

	it('builds the restriction catchment with two unit rows and two Priority user rows whose figures differ, the same on a plain run and a capture run', () => {
		const input = restrictionJitInput();
		const plain = unitEwrJitRun(input, 0);
		const captured = unitEwrJitRun(input, 1);
		const rows = JSON.parse(plain.restriction) as Record<'units' | 'users', { nodeId: string; avgDemandM3Day: number; avgRestrictedDemandM3Day: number; avgSuppliedM3Day: number; avgCutOnRestrictedDaysM3Day: number | null }[]>;
		expect(rows.units.map((r) => r.nodeId)).toEqual(['a', 'b']);
		expect(rows.users.map((r) => r.nodeId)).toEqual(['u1', 'u2']);
		// Every row was cut on some day, and no two rows share a figure, so one row's floats under another's id would show.
		for (const r of [...rows.units, ...rows.users]) {
			expect(r.avgCutOnRestrictedDaysM3Day).toBeGreaterThan(0);
			expect(r.avgRestrictedDemandM3Day).toBeLessThan(r.avgDemandM3Day);
		}
		for (const k of ['avgDemandM3Day', 'avgRestrictedDemandM3Day', 'avgSuppliedM3Day', 'avgCutOnRestrictedDaysM3Day'] as const) expect(new Set([...rows.units, ...rows.users].map((r) => r[k])).size).toBe(4);
		// The summaries the sweep reshaped are in this catchment's output.
		for (const k of ['droughtRestriction', 'landCover', 'unitEwr']) expect(plain.parts).toHaveProperty(k);
		expect(captured).toEqual(plain);
	});

	it("names the summary's parts that differ between two runs", () => {
		const a = unitEwrJitRun(restrictionJitInput(), 0);
		expect(jitDifference(a, a)).toBeNull();
		const b = { ...a, output: 'x', parts: { ...a.parts, droughtRestriction: 'x', '(series)': 'y' }, restriction: '{}' };
		expect(jitDifference(b, a)).toBe(`differs in the output outside its summary, summary.droughtRestriction: summary.droughtRestriction's rows are {}, not ${a.restriction}`);
	});
});
