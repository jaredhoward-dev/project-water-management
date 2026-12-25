// The unstressed half of unit-ewr-jit.perf.test.ts (issue #973), in the unit
// suite so the stress harness can't rot unnoticed: its input still builds,
// has units with an EWR to sum, and a plain run and a capture run give the
// same output to the bit. The stress run itself is opt-in (perf project).
import { describe, expect, it } from 'vitest';
import { unitEwrJitInput, unitEwrJitRun } from './unit-ewr-jit.child.js';

describe('the unit EWR stress harness (issue #973)', () => {
	it('builds the invented catchment and gives the same unit EWR sums and output on a plain run and a capture run', () => {
		const input = unitEwrJitInput();
		const plain = unitEwrJitRun(input, 0);
		const captured = unitEwrJitRun(input, 1);
		expect(plain).toEqual({ unitEwr: expect.stringMatching(/^[0-9a-f]{64}$/), output: expect.stringMatching(/^[0-9a-f]{64}$/), figures: expect.any(String) });
		const figures = JSON.parse(plain.figures) as [string, number, number, number, number][];
		expect(figures.length).toBeGreaterThan(1);
		// Different sums per unit, so one unit's figures under another's id would show.
		expect(new Set(figures.map((f) => f[1])).size).toBe(figures.length);
		expect(figures.every((f) => f[1] > 0)).toBe(true);
		expect(captured).toEqual(plain);
	});
});
