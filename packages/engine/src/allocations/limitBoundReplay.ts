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
 * limitBoundKind as it was before engine 1.126.2: "took all its room" within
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
	/** The rule before 1.126.2 on the room the run applied. */
	before: AllocationLimitBound[];
	/** The rule before 1.126.2 on a room summed again from the use columns (engine < 1.126.2, ER-48). */
	resummed: AllocationLimitBound[];
	/** Days the run's own counter had nothing left (room 0 or within the tolerance) and the unit went short. */
	ranOutShortDays: number;
	/** The largest |what the run had left − the budget less the use summed again|, m³. */
	maxDriftM3: number;
}

// The kinds in the order their counts are kept, three to a rule and water year.
const KINDS = ['volumeDays', 'rateDays', 'monthsDays'] as const;
/** The three rules replayLimitBound compares, in the order of its `now`, `before` and `resummed`. */
const RULES = 3;

/** One capped source's columns over the run's days, as replayOver reads them. */
interface ReplayColumns {
	source: 'surface' | 'groundwater';
	day0: number;
	days: number;
	budget: Float64Array;
	limit: Float64Array | null;
	outside: Uint8Array | null;
	/** What was left of the year's budget each day; absent in a run that stored only the room. */
	left: ArrayLike<number> | undefined;
	room: ArrayLike<number>;
	supplied: ArrayLike<number>;
	groundwater: ArrayLike<number> | undefined;
	groundwaterToDam: ArrayLike<number> | undefined;
	demand: ArrayLike<number>;
	deficit: ArrayLike<number>;
}

/**
 * replayLimitBound's loop over the run's days, in its own function (the
 * day-loop rule, docs/engine-audit.md § Day loops and kept objects). Each
 * day's kind under each rule is counted into `counts` (rule, then water year
 * from `wy0`, then KINDS), a typed array, so no row is built beside the loop;
 * replayLimitBound builds the rows from the counts and takes the two figures
 * returned here apart at once.
 */
function replayOver(c: ReplayColumns, wy0: number, years: number, counts: Int32Array): { ranOutShortDays: number; maxDriftM3: number } {
	const count = (k: number, y: number, kind: Kind) => {
		if (kind) counts[(k * years + (y - wy0)) * KINDS.length + KINDS.indexOf(kind)]!++;
	};
	let wy = NaN;
	let used = 0;
	let ranOutShortDays = 0;
	let maxDriftM3 = 0;
	for (let t = 0; t < c.days; t++) {
		const y = waterYearOf(c.day0 + t);
		if (y !== wy) {
			wy = y;
			used = 0;
		}
		const b = c.budget[t]!;
		if (!(b < Infinity)) continue;
		const use = c.source === 'surface' ? c.supplied[t]! - (c.groundwater?.[t] ?? 0) : (c.groundwater?.[t] ?? 0) + (c.groundwaterToDam?.[t] ?? 0);
		const lim = c.limit ? c.limit[t]! : Infinity;
		const left = c.left ? c.left[t]! : c.room[t]!;
		const o = c.outside?.[t] === 1;
		const again = Math.max(0, b - used);
		count(0, y, limitBoundKind(left, lim, o, use, c.demand[t]!, c.deficit[t]!, b));
		count(1, y, limitBoundKindBefore(left, lim, o, use, c.demand[t]!, c.deficit[t]!, b));
		count(2, y, limitBoundKindBefore(again, lim, o, use, c.demand[t]!, c.deficit[t]!, b));
		// Without a left column the room hides what is left on a day the limit is lower: only compare where it shows.
		if (c.left || !c.limit) maxDriftM3 = Math.max(maxDriftM3, Math.abs(left - again));
		if (left <= 1e-9 * Math.max(b, 1) && c.deficit[t]! > 1e-9 * Math.max(c.demand[t]!, 1)) ranOutShortDays++;
		used += use;
	}
	return { ranOutShortDays, maxDriftM3 };
}

/** One rule's rows from replayOver's counts: a row for each water year with a bound day, in date order (no loop over days). */
function boundRows(counts: Int32Array, k: number, wy0: number, years: number): AllocationLimitBound[] {
	const rows: AllocationLimitBound[] = [];
	for (let y = 0; y < years; y++) {
		const at = (k * years + y) * KINDS.length;
		const volumeDays = counts[at]!;
		const rateDays = counts[at + 1]!;
		const monthsDays = counts[at + 2]!;
		const days = volumeDays + rateDays + monthsDays;
		if (days > 0) rows.push({ waterYear: wy0 + y, days, volumeDays, rateDays, monthsDays });
	}
	return rows;
}

/** Every capped source of a cap run, replayed from its columns. */
export function replayLimitBound(input: ModelInput, out: ModelOutput): LimitBoundReplay[] {
	const mode = resolveAllocationMode(input.settings?.allocationMode, []);
	if (mode !== 'cap') return [];
	const nodes = input.model.nodes;
	const plan = matchAllocations(input.model.allocations, mode, nodes, []);
	const day0 = toEpochDay(out.startDate);
	const wy0 = waterYearOf(day0);
	const years = out.days > 0 ? waterYearOf(day0 + out.days - 1) - wy0 + 1 : 0;
	const get = new Map(out.series.map((s) => [`${s.nodeId}|${s.key}`, s.values]));
	const res: LimitBoundReplay[] = [];
	for (let i = 0; i < nodes.length; i++) {
		const id = nodes[i]!.id;
		const allocs = plan.byNode.get(i) ?? [];
		for (const source of ['surface', 'groundwater'] as const) {
			const budget = yearBudgets(allocs, source, day0, out.days);
			const room = get.get(`${id}|${source === 'surface' ? ALLOCATION_SERIES.surfaceRoom.key : ALLOCATION_SERIES.groundwaterRoom.key}`);
			if (!budget || !room) continue;
			const counts = new Int32Array(RULES * years * KINDS.length);
			const { ranOutShortDays, maxDriftM3 } = replayOver(
				{
					source,
					day0,
					days: out.days,
					budget,
					limit: dailyLimits(allocs, source, day0, out.days),
					outside: outsideMonths(allocs, source, day0, out.days),
					left: get.get(`${id}|${source === 'surface' ? ALLOCATION_SERIES.surfaceLeft.key : ALLOCATION_SERIES.groundwaterLeft.key}`),
					room,
					supplied: get.get(`${id}|supplied`)!,
					groundwater: get.get(`${id}|groundwater_used`),
					groundwaterToDam: get.get(`${id}|groundwater_to_dam`),
					demand: get.get(`${id}|demand`)!,
					deficit: get.get(`${id}|deficit`)!
				},
				wy0,
				years,
				counts
			);
			res.push({
				nodeId: id,
				waterSource: source,
				now: boundRows(counts, 0, wy0, years),
				before: boundRows(counts, 1, wy0, years),
				resummed: boundRows(counts, 2, wy0, years),
				ranOutShortDays,
				maxDriftM3
			});
		}
	}
	return res;
}
