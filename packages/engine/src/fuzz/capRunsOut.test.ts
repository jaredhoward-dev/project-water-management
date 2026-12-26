// Random networks driven to the case the plain soak rarely meets: an
// allocation cap whose volume runs out inside a water year, on units that go
// short afterwards, many of them taking river water in a second step
// (docs/model.md §2.12a, engine-errata.md ER-48). In the unit project, not a
// soak shard: SEEDS networks, two runs each, about 4 s in all.
//
// Why the soak (shard.ts) never met ER-48, though it runs the allocations
// self-check on every seed (checkAll → checkInvariants → checkAllocations):
// a quarter of its seeds have allocations, two fifths of those a cap, with
// volumes drawn blind to the demand (0, 1–10⁴, 10³–10⁷ or 10¹⁰ m³), so few
// caps run out mid-year; and the summary's old re-summed use only left the
// run's own counter by more than the old 10⁻⁹ m³ tolerance where the unit
// took its water in two steps a day (river abstractions beside the dam side,
// a quarter of seeds) from a volume of about 10⁵ m³ or more over months.
import { describe, expect, it } from 'vitest';
import { toEpochDay, waterYearOf } from '../calendar';
import type { AllocationEntry } from '../allocations/compare';
import { replayLimitBound } from '../allocations/limitBoundReplay';
import type { ModelInput } from '../project';
import { Rng } from '../random';
import { runModel } from '../run';
import { COVERAGE_SLOWDOWN } from '../testing/coverageSlowdown';
import { randomInput } from '../testing/fuzz';
import { checkAllocations } from '../verify/checks';

const SEED0 = 1;
const SEEDS = 40;

/**
 * randomInput(seed) with a surface cap on every farm and user that uses
 * surface water: a fifth to four fifths of its largest water year's use
 * without a cap, so the volume runs out and the unit goes short; two fifths
 * with months of use (so the left column is stored); and the crops of most
 * farms on the river. null when no unit uses surface water.
 */
export function capThatRunsOut(seed: number): ModelInput | null {
	const x = randomInput(seed, { allocationModes: false });
	const g = new Rng(seed ^ 0x1b873593);
	delete x.model.allocations;
	x.settings.allocationMode = 'none';
	for (const n of x.model.nodes) {
		if (n.kind !== 'farm' || !g.bool(0.6)) continue;
		n.cropWaterSource = 'river';
		n.cropRiverPumpM3Day = null;
	}
	const free = runModel(x);
	const day0 = toEpochDay(free.startDate);
	const col = (id: string, key: string) => free.series.find((s) => s.nodeId === id && s.key === key)?.values;
	const allocations: AllocationEntry[] = [];
	for (const n of x.model.nodes) {
		if (n.kind === 'gauge') continue;
		const G = col(n.id, 'supplied');
		const GW = col(n.id, 'groundwater_used');
		if (!G) continue;
		const years = new Map<number, number>();
		for (let t = 0; t < free.days; t++) {
			const wy = waterYearOf(day0 + t);
			years.set(wy, (years.get(wy) ?? 0) + G[t]! - (GW?.[t] ?? 0));
		}
		const most = Math.max(...years.values());
		const share = g.float(0.2, 0.8);
		const months = g.bool(0.4) ? [10, 11, 12, 1, 2, 3, 4, 5] : undefined;
		if (!(most > 0)) continue;
		allocations.push({ id: `cap-${n.id}`, nodeId: n.id, waterSource: 'surface', volumeM3PerYear: most * share, ...(months ? { months } : {}) });
	}
	if (!allocations.length) return null;
	x.model.allocations = allocations;
	x.settings.allocationMode = 'cap';
	return x;
}

describe('a cap that runs out, on random networks', () => {
	it(`seeds ${SEED0}–${SEED0 + SEEDS - 1}: the allocations self-check passes and the summary's bound days are the run's own`, () => {
		const failures: string[] = [];
		let networks = 0;
		let ranOut = 0;
		let ranOutShortDays = 0;
		let resummedDiffers = 0;
		let ruleDiffers = 0;
		let maxDrift = 0;
		for (let seed = SEED0; seed < SEED0 + SEEDS; seed++) {
			const x = capThatRunsOut(seed);
			if (!x) continue;
			networks++;
			const out = runModel(x);
			const bad = checkAllocations(x, out);
			if (bad) failures.push(`seed ${seed}: ${bad}`);
			for (const r of replayLimitBound(x, out)) {
				const got = out.summary.allocations?.nodes.find((n) => n.nodeId === r.nodeId)?.sources.find((s) => s.waterSource === r.waterSource)?.limitBound ?? [];
				if (JSON.stringify(got) !== JSON.stringify(r.now)) failures.push(`seed ${seed} ${r.nodeId}: limitBound ${JSON.stringify(got)}, its columns give ${JSON.stringify(r.now)}`);
				if (r.ranOutShortDays) ranOut++;
				ranOutShortDays += r.ranOutShortDays;
				if (JSON.stringify(r.resummed) !== JSON.stringify(r.now)) resummedDiffers++;
				if (JSON.stringify(r.before) !== JSON.stringify(r.now)) ruleDiffers++;
				maxDrift = Math.max(maxDrift, r.maxDriftM3);
			}
		}
		expect(failures.join('\n')).toBe('');
		// It reached the case (2026-12-25, engine 1.126.2 + the one tolerance: 30 networks, 144 sources whose volume
		// ran out with the unit short afterwards, on 27 442 days). Floors, not pins: another engine change may move them.
		expect(networks).toBeGreaterThanOrEqual(20);
		expect(ranOut).toBeGreaterThanOrEqual(70);
		expect(ranOutShortDays).toBeGreaterThanOrEqual(10_000);
		// And ER-48's: at least one source whose use summed again leaves the run's own counter by enough to change
		// the days under the old reading and the old tolerance together (1 source, drift up to 5.6e-9 m³): with both put
		// back this test fails (seed 18: 1 day counted of 92). The re-summed reading alone no longer does, since the
		// one tolerance absorbs a drift that small; allocations/mode.test.ts's fixture is what holds that reading.
		expect(maxDrift).toBeGreaterThan(1e-9);
		expect(resummedDiffers).toBeGreaterThanOrEqual(1);
		// The 1.126.2 tolerance itself moved no day on these networks (so no figure the old rule gave on the run's own room).
		expect(ruleDiffers).toBe(0);
	}, 120_000 * COVERAGE_SLOWDOWN);
});
