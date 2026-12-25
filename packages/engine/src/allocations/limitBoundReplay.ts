// Test support for the days the licence limit bound (docs/model.md §2.12a):
// redo a cap run's `limitBound` from its stored columns three ways, so a test
// can say whether a change of rule moves any figure. Used by mode.test.ts and
// ../fuzz/capRunsOut.test.ts; not part of the engine's API. It reads a run
// from its start (not a resumed one) with no dam rule out of the catchment.
import { toEpochDay, waterYearOf } from '../calendar';
import type { AllocationLimitBound, ModelInput, ModelOutput } from '../project';
import { ALLOCATION_SERIES, dailyLimits, limitBoundKind, matchAllocations, outsideMonths, resolveAllocationMode, yearBudgets } from './mode';

type Kind = ReturnType<typeof limitBoundKind>;

/**
 * limitBoundKind as it was before engine 1.126.3: "took all its room" within
 * 10⁻⁹ of the room (of 1 m³ at least), "left against the limit" within 10⁻⁹
 * of the budget. Kept only to compare with.
 */
export function limitBoundKindBefore(left: number, limit: number, outside: boolean, use: number, demand: number, deficit: number, budget: number): Kind {
	if (!(deficit > 1e-9 * Math.max(demand, 1))) return null;
	const room = Math.min(left, limit);
	if (room === Infinity || use < room - 1e-9 * Math.max(room, 1)) return null;
	return left <= limit + 1e-9 * Math.max(budget, 1) ? 'volumeDays' : outside ? 'monthsDays' : 'rateDays';
}

export interface LimitBoundReplay {
	nodeId: string;
	waterSource: 'surface' | 'groundwater';
	/** Today's rule on the room the run applied: what the summary must say. */
	now: AllocationLimitBound[];
	/** The rule before 1.126.3 on the room the run applied. */
	before: AllocationLimitBound[];
	/** The rule before 1.126.3 on a room summed again from the use columns (engine < 1.126.2, ER-48). */
	resummed: AllocationLimitBound[];
	/** Days the run's own counter had nothing left (room 0 or within the tolerance) and the unit went short. */
	ranOutShortDays: number;
	/** The largest |what the run had left − the budget less the use summed again|, m³. */
	maxDriftM3: number;
}

/** Every capped source of a cap run, replayed from its columns. */
export function replayLimitBound(input: ModelInput, out: ModelOutput): LimitBoundReplay[] {
	const mode = resolveAllocationMode(input.settings?.allocationMode, []);
	if (mode !== 'cap') return [];
	const nodes = input.model.nodes;
	const plan = matchAllocations(input.model.allocations, mode, nodes, []);
	const day0 = toEpochDay(out.startDate);
	const get = new Map(out.series.map((s) => [`${s.nodeId}|${s.key}`, s.values]));
	const res: LimitBoundReplay[] = [];
	for (let i = 0; i < nodes.length; i++) {
		const id = nodes[i]!.id;
		const allocs = plan.byNode.get(i) ?? [];
		for (const source of ['surface', 'groundwater'] as const) {
			const budget = yearBudgets(allocs, source, day0, out.days);
			const room = get.get(`${id}|${source === 'surface' ? ALLOCATION_SERIES.surfaceRoom.key : ALLOCATION_SERIES.groundwaterRoom.key}`);
			if (!budget || !room) continue;
			const LEFT = get.get(`${id}|${source === 'surface' ? ALLOCATION_SERIES.surfaceLeft.key : ALLOCATION_SERIES.groundwaterLeft.key}`);
			const limit = dailyLimits(allocs, source, day0, out.days);
			const outside = outsideMonths(allocs, source, day0, out.days);
			const G = get.get(`${id}|supplied`)!;
			const GW = get.get(`${id}|groundwater_used`);
			const GD = get.get(`${id}|groundwater_to_dam`);
			const D = get.get(`${id}|demand`)!;
			const W = get.get(`${id}|deficit`)!;
			const tallies = [new Map<number, AllocationLimitBound>(), new Map<number, AllocationLimitBound>(), new Map<number, AllocationLimitBound>()];
			const add = (k: number, wy: number, kind: Kind) => {
				if (!kind) return;
				const y = tallies[k]!.get(wy) ?? { waterYear: wy, days: 0, volumeDays: 0, rateDays: 0, monthsDays: 0 };
				y.days++;
				y[kind]++;
				tallies[k]!.set(wy, y);
			};
			let wy = NaN;
			let used = 0;
			let ranOutShortDays = 0;
			let maxDriftM3 = 0;
			for (let t = 0; t < out.days; t++) {
				const y = waterYearOf(day0 + t);
				if (y !== wy) {
					wy = y;
					used = 0;
				}
				const b = budget[t]!;
				if (!(b < Infinity)) continue;
				const use = source === 'surface' ? G[t]! - (GW?.[t] ?? 0) : (GW?.[t] ?? 0) + (GD?.[t] ?? 0);
				const lim = limit ? limit[t]! : Infinity;
				const left = LEFT ? LEFT[t]! : room[t]!;
				const o = outside?.[t] === 1;
				const again = Math.max(0, b - used);
				add(0, y, limitBoundKind(left, lim, o, use, D[t]!, W[t]!, b));
				add(1, y, limitBoundKindBefore(left, lim, o, use, D[t]!, W[t]!, b));
				add(2, y, limitBoundKindBefore(again, lim, o, use, D[t]!, W[t]!, b));
				// Without a left column the room hides what is left on a day the limit is lower: only compare where it shows.
				if (LEFT || !limit) maxDriftM3 = Math.max(maxDriftM3, Math.abs(left - again));
				if (left <= 1e-9 * Math.max(b, 1) && W[t]! > 1e-9 * Math.max(D[t]!, 1)) ranOutShortDays++;
				used += use;
			}
			res.push({ nodeId: id, waterSource: source, now: [...tallies[0]!.values()], before: [...tallies[1]!.values()], resummed: [...tallies[2]!.values()], ranOutShortDays, maxDriftM3 });
		}
	}
	return res;
}
