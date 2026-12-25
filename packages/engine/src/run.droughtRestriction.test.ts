// The drought restriction rule (engine 1.54.0, WP-3.8, docs/model.md §2.7i):
// on each review date the level is decided from the farm dams' storage at the
// start of the day, as a share of their capacity, and each part of every
// unit's demand is cut by the level's share until the next review or lift
// date; a domestic or municipal object never goes below its basic-needs
// floor. Off by default: every run without the rule is what it was. Hand
// examples worked in the comments; random networks for the invariants.
import { describe, expect, it } from 'vitest';
import type { Monthly } from './calendar';
import { diffInputs, type RunInputsSnapshot } from './compare';
import { damHasFilled, droughtRestrictionIssues, droughtRestrictionNodeIssues, levelCut, restrictedObjectDemand, restrictionFillShare, restrictionLevelFor, restrictionRuleFromNotice, RESTRICTION_SERIES } from './network/restriction';
import { entersServiceAfter } from './network/development';
import { fromEpochDay, toEpochDay } from './calendar';
import type { CropArea, CropDef, DemandObject, DroughtRestrictionRule, ModelInput, ModelOutput, NetworkNode, RunSeries } from './project';
import { captureModelState, runModel, runModelFrom, runModelWith, runModelWithoutChecks, withVerification } from './run';
import { applyScenario, classifyOp, validateScenarioOps } from './scenario';
import { cloneInput, randomDroughtRestriction, randomInput, Rng } from './testing/fuzz';
import { checkForecastPrefix, withForecastTail } from './testing/forecastInvariants';
import { checkResume } from './testing/warmstartInvariants';
import { checkAll, sameOutput } from './testing/invariants';
import { checkDroughtRestriction, checkInvariants } from './verify/checks';
import { ENGINE_VERSION } from './version';
import { COVERAGE_SLOWDOWN } from './testing/coverageSlowdown';

const flat = (v: number) => new Array(12).fill(v);

function node(id: string, over: Partial<NetworkNode> = {}): NetworkNode {
	return {
		id,
		name: id,
		kind: 'farm',
		downstreamNodeId: null,
		sortOrder: 0,
		areaKm2: 1,
		pctUpstreamToDam: 0,
		pctRunoffToDam: 1,
		damCapacityM3: 0,
		damInitialPct: 0,
		damMinPct: 0,
		divertCapacityM3Day: 0,
		irrigationEfficiency: 1,
		returnFlowFraction: 0,
		damAreaFullM2: 0,
		damAreaExponent: 0.7,
		damSeepagePerDay: 0,
		...over
	};
}

// 1 000 people at 230 l a day: 230 m³/day, a basic-needs floor of 25 m³/day.
const village = (over: Partial<DemandObject> = {}): DemandObject => ({
	id: 'village',
	nodeId: 'A',
	name: 'Village',
	category: 'domestic',
	sizing: 'perUnit',
	monthlyM3Day: null,
	count: 1000,
	litresPerUnitDay: 230,
	lossPct: 0,
	monthlyFactor: null,
	returnPct: 0,
	priority: 'first',
	destination: 'internal',
	enabled: true,
	note: '',
	...over
});

/**
 * Unit A with a 1 000 m³ dam, full on 1 October 2020, no inflow, no dam
 * losses; its crop needs 100 m³/day in October (1 000 m² × A-pan 3 100 mm ÷ 31
 * days, crop factor 1, efficiency 1). It drains to gauge G. Ten days.
 */
function model(rule: DroughtRestrictionRule | null | undefined, over: { objects?: DemandObject[]; initialPct?: number; days?: number } = {}): ModelInput {
	const crops: CropDef[] = [{ id: 'c', name: 'Crop', cropFactor: flat(1) }];
	const cropAreas: CropArea[] = [{ nodeId: 'A', cropId: 'c', areaM2: 1000 }];
	const days = over.days ?? 10;
	return {
		settings: {
			ewrPragmaticM3PerDay: flat(0) as unknown as Monthly,
			apanMm: flat(3100) as unknown as Monthly,
			lakeEvapFactor: 0,
			effectiveRainStoreMm: 0,
			...(rule !== undefined ? { droughtRestriction: rule } : {})
		},
		model: {
			nodes: [node('A', { downstreamNodeId: 'G', damCapacityM3: 1000, damInitialPct: over.initialPct ?? 1 }), node('G', { kind: 'gauge', areaKm2: 0, sortOrder: 1 })],
			crops,
			cropAreas,
			transfers: [],
			...(over.objects ? { demandObjects: over.objects } : {})
		},
		series: { rain_catchment_mm: { startDate: '2020-10-01', values: new Array(days).fill(0) } }
	};
}

const run = (input: ModelInput) => withVerification(input, runModelWith(input, (ctx) => ({ naturalFlowM3Day: new Array(ctx.days).fill(0) })));
function get(out: { series: RunSeries[] }, nodeId: string | null, key: string): number[] {
	const s = out.series.find((x) => x.nodeId === nodeId && x.key === key);
	if (!s) throw new Error(`no series ${nodeId}/${key}`);
	return s.values;
}
const passed = (out: ModelOutput) => expect(out.summary.verification?.passed, JSON.stringify(out.summary.verification?.checks.filter((c) => !c.passed))).toBe(true);

// Reviewed on 5 October: below 70 % of capacity the crops are cut by half.
const halfBelow70: DroughtRestrictionRule = { reviewDates: ['10-05'], levels: [{ label: 'Level 1', belowPct: 0.7, cuts: { crops: 0.5 } }] };

describe('the drought restriction rule (engine 1.54.0)', () => {
	it('is engine 1.54.0 or later', () => {
		const [maj, min] = ENGINE_VERSION.split('.').map(Number);
		expect(maj! > 1 || (maj === 1 && min! >= 52)).toBe(true);
	});

	it('picks the deepest level whose threshold the storage share is below', () => {
		const t = [0.7, 0.4, 0.2];
		expect([1, 0.7, 0.69, 0.4, 0.39, 0.2, 0.1, 0].map((s) => restrictionLevelFor(s, t))).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
		// A cut that leaves a town under its floor keeps MIN(floor, demand); without a cut the demand, to the bit.
		expect(restrictedObjectDemand(230, 1, 25)).toBe(25);
		expect(restrictedObjectDemand(20, 1, 25)).toBe(20);
		expect(restrictedObjectDemand(230, 0.5, 25)).toBe(115);
		expect(restrictedObjectDemand(0.1 + 0.2, 0, 25)).toBe(0.1 + 0.2);
		expect(restrictedObjectDemand(230, 0.5, null)).toBe(115);
	});

	describe('the hand example: a dam emptying at 100 m³/day, reviewed on 5 October', () => {
		const out = run(model(halfBelow70));
		it('decides on the review date from the storage at the start of the day, and holds it', () => {
			// Day 0 (1 October): the latest date before it is last year's review, so it is decided: full, level 0.
			// Days 0–3 take 100 each: 1 000 → 600. Day 4 (5 October) starts at 600, 60 % < 70 %: level 1 from then on.
			expect(get(out, null, RESTRICTION_SERIES.level.key)).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
			expect(get(out, null, 'restriction_cut@crops')).toEqual([0, 0, 0, 0, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
			expect(get(out, 'A', RESTRICTION_SERIES.restricted.key)).toEqual([100, 100, 100, 100, 50, 50, 50, 50, 50, 50]);
			expect(get(out, 'A', 'supplied')).toEqual([100, 100, 100, 100, 50, 50, 50, 50, 50, 50]);
			expect(get(out, 'A', 'dam_storage')).toEqual([900, 800, 700, 600, 550, 500, 450, 400, 350, 300]);
			// The demand and the deficit stay the unrestricted demand's: the cut shows as a shortfall.
			expect(get(out, 'A', 'demand')).toEqual(new Array(10).fill(100));
			expect(get(out, 'A', 'deficit')).toEqual([0, 0, 0, 0, 50, 50, 50, 50, 50, 50]);
			passed(out);
		});
		it('a river abstraction’s unmet demand is after the cut (engine 1.111.0): take + short = the restricted ask', () => {
			// The crops on their own river abstraction on a dry river; the dam (60 %, serving nothing) is below 70 % from
			// the start (last year's review decides day 0), so the crops' ask is cut to 50 every day.
			const m = model(halfBelow70, { initialPct: 0.6 });
			Object.assign(m.model.nodes[0]!, { cropWaterSource: 'river', cropRiverPumpM3Day: null });
			const o = run(m);
			passed(o);
			expect(get(o, 'A', 'river_take@crops')).toEqual(new Array(10).fill(0));
			expect(get(o, 'A', RESTRICTION_SERIES.restricted.key)).toEqual(new Array(10).fill(50));
			expect(get(o, 'A', 'river_short@crops')).toEqual(new Array(10).fill(50));
			// The deficit stays the unrestricted demand's.
			expect(get(o, 'A', 'deficit')).toEqual(new Array(10).fill(100));
		});
		it('reports the days per level, per water year and over the run, and each unit’s mean demands', () => {
			const s = out.summary.droughtRestriction!;
			expect(s.daysByLevel).toEqual([4, 6]);
			expect(s.years).toEqual([{ waterYear: 2020, days: 10, daysByLevel: [4, 6] }]);
			expect(s.reviews).toBe(2);
			// The cut on restricted days only: 50 a day, where the run mean (100 − 70) dilutes it to 30.
			expect(s.units).toEqual([{ nodeId: 'A', name: 'A', avgDemandM3Day: 100, avgRestrictedDemandM3Day: 70, avgSuppliedM3Day: 70, avgCutOnRestrictedDaysM3Day: 50, daysByLevel: [4, 6] }]);
			expect(s.rule).toEqual(halfBelow70);
		});
		it('adds no column for a part no level cuts, and none on the gauge', () => {
			expect(out.series.filter((x) => x.key.startsWith(RESTRICTION_SERIES.cutPrefix)).map((x) => x.key)).toEqual(['restriction_cut@crops']);
			expect(out.series.some((x) => x.nodeId === 'G' && x.key === RESTRICTION_SERIES.restricted.key)).toBe(false);
		});
	});

	it('ends on a lift date, and a run that starts after a lift starts unrestricted whatever the storage', () => {
		// Lifted on 8 October (day 7): back to 100 a day from then.
		const lifted = run(model({ ...halfBelow70, liftDates: ['10-08'] }));
		expect(get(lifted, null, RESTRICTION_SERIES.level.key)).toEqual([0, 0, 0, 0, 1, 1, 1, 0, 0, 0]);
		expect(get(lifted, 'A', 'supplied')).toEqual([100, 100, 100, 100, 50, 50, 50, 100, 100, 100]);
		passed(lifted);
		// Half full from the start (50 % < 70 %), but the latest date before 1 October is a lift (30 September):
		// no level until the review on 5 October, which starts at 500 − 4 × 100 = 100 (10 %).
		const late = run(model({ ...halfBelow70, liftDates: ['09-30'] }, { initialPct: 0.5 }));
		expect(get(late, null, RESTRICTION_SERIES.level.key)).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
		expect(late.summary.droughtRestriction!.reviews).toBe(1);
		passed(late);
		// Without the lift the first day is decided from the starting storage: 50 %, level 1 from day 0.
		const early = run(model(halfBelow70, { initialPct: 0.5 }));
		expect(get(early, null, RESTRICTION_SERIES.level.key)).toEqual(new Array(10).fill(1));
		expect(get(early, 'A', 'supplied').slice(0, 2)).toEqual([50, 50]);
		passed(early);
	});

	it('reads the storage at the start of the review day, never later: a review on 3 October sees 800 m³', () => {
		// Day 2 (3 October) starts at 800 (80 %) and ends at 700 (70 %). With a 75 % threshold the start of the day
		// gives no level (80 % isn't below 75 %), where the end of it would give level 1; with 85 %, level 1.
		const r = run(model({ reviewDates: ['10-03'], levels: [{ belowPct: 0.75, cuts: { crops: 0.5 } }] }));
		expect(get(r, null, RESTRICTION_SERIES.level.key)).toEqual(new Array(10).fill(0));
		const r2 = run(model({ reviewDates: ['10-03'], levels: [{ belowPct: 0.85, cuts: { crops: 0.5 } }] }));
		expect(get(r2, null, RESTRICTION_SERIES.level.key)).toEqual([0, 0, 1, 1, 1, 1, 1, 1, 1, 1]);
		passed(r2);
	});

	it('never cuts a town below its basic-needs floor, and cuts each part by its own share', () => {
		// Two levels: below 70 % the crops lose half and the village 20 %; below 50 % the crops and the village everything.
		const rule: DroughtRestrictionRule = {
			reviewDates: ['10-01', '10-04', '10-07'],
			levels: [
				{ belowPct: 0.7, cuts: { crops: 0.5, domestic: 0.2 } },
				{ belowPct: 0.5, cuts: { crops: 1, domestic: 1 } }
			]
		};
		// 10 000 m³ dam at 60 %: 6 000. Day 0 (1 October) review: 60 % → level 1: crops 50, village 230 × 0.8 = 184.
		const input = model(rule, { objects: [village()], initialPct: 0.6 });
		input.model.nodes[0]!.damCapacityM3 = 10_000;
		const out = run(input);
		const lv = get(out, null, RESTRICTION_SERIES.level.key);
		expect(lv.slice(0, 3)).toEqual([1, 1, 1]);
		expect(get(out, 'A', RESTRICTION_SERIES.restricted.key)[0]).toBeCloseTo(50 + 184, 9);
		// Days 0–2 take 234 each: 6 000 → 5 298 (52.98 %): level 1 again on 4 October; then → 4 596 (45.96 %) on 7 October: level 2.
		expect(lv).toEqual([1, 1, 1, 1, 1, 1, 2, 2, 2, 2]);
		// Level 2 cuts the crops to nothing and the village to its floor, 25 m³/day, not 0.
		expect(get(out, 'A', RESTRICTION_SERIES.restricted.key)[6]).toBeCloseTo(25, 9);
		expect(get(out, 'A', 'object_supplied@village')[6]).toBeCloseTo(25, 9);
		expect(get(out, null, 'restriction_cut@domestic')[6]).toBe(1);
		passed(out);
	});

	describe('off by default', () => {
		it('a rule absent, null or cutting nothing changes no series and no summary, to the bit, on random networks', () => {
			for (let seed = 1; seed <= 12; seed++) {
				const base = randomInput(seed);
				base.settings.droughtRestriction = undefined;
				delete base.settings.droughtRestriction;
				// A Priority user's fixed restriction % (engine 1.86.0) is kept: it applies only at a level that cuts some
				// part of a unit's demand (engine-audit.md P2, decided 2026-10-12), so a rule cutting nothing leaves it whole too.
				let off: ModelOutput;
				try {
					off = runModel(base);
				} catch {
					continue;
				}
				expect(off.series.some((x) => x.key === RESTRICTION_SERIES.level.key || x.key === RESTRICTION_SERIES.restricted.key), `seed ${seed}`).toBe(false);
				expect(off.summary.droughtRestriction, `seed ${seed}`).toBeUndefined();
				const withNull = cloneInput(base);
				withNull.settings.droughtRestriction = null;
				expect(sameOutput(runModel(withNull), off), `seed ${seed}: null`).toBe(true);
				// A rule whose levels cut nothing: in force, but every other series and summary figure unchanged to the bit.
				const noCut = cloneInput(base);
				noCut.settings.droughtRestriction = { reviewDates: ['10-01', '04-01'], levels: [{ belowPct: 1, cuts: {} }] };
				const on = runModel(noCut);
				const extra = new Set<string>([RESTRICTION_SERIES.level.key, RESTRICTION_SERIES.restricted.key]);
				const kept = on.series.filter((x) => !extra.has(x.key));
				expect(kept.length, `seed ${seed}`).toBe(off.series.length);
				kept.forEach((x, i) => {
					const y = off.series[i]!;
					expect(`${x.nodeId}|${x.key}`).toBe(`${y.nodeId}|${y.key}`);
					for (let t = 0; t < x.values.length; t++) if (!Object.is(x.values[t], y.values[t])) throw new Error(`seed ${seed}: ${x.nodeId}|${x.key}[${t}] ${x.values[t]} vs ${y.values[t]}`);
				});
				const { droughtRestriction: _r, verification: _v, ...rest } = on.summary;
				const { verification: _w, ...restOff } = off.summary;
				expect(JSON.stringify(rest), `seed ${seed}`).toBe(JSON.stringify(restOff));
			}
		});
	});

	describe('random networks with a rule', () => {
		const withRule = (seed: number) => {
			const x = randomInput(seed);
			x.settings.droughtRestriction = randomDroughtRestriction(new Rng(seed ^ 0x2a), x.model.nodes);
			return x;
		};
		it('every invariant holds: the balance, the self-checks (the level, the cuts, the floor, supply within the restricted demand), order invariance, determinism', () => {
			const failures: string[] = [];
			let ran = 0;
			let restricted = 0;
			for (let seed = 1; seed <= 25 && failures.length < 3; seed++) {
				const x = withRule(seed);
				const bad = checkAll(x, seed);
				if (bad && !bad.startsWith('threw')) failures.push(`seed ${seed}: ${bad}`);
				if (bad) continue;
				ran++;
				// The seeds do restrict: some day at a level that cuts something.
				const out = runModelWithoutChecks(x);
				const cuts = out.series.filter((c) => c.key.startsWith(RESTRICTION_SERIES.cutPrefix));
				if (cuts.some((c) => c.values.some((v) => v > 0))) restricted++;
			}
			expect(failures).toEqual([]);
			expect(ran).toBeGreaterThan(10);
			expect(restricted).toBeGreaterThan(5);
		}, 300_000 * COVERAGE_SLOWDOWN);
		it('is causal: a forecast tail changes no level (or anything else) on the historical days', () => {
			const failures: string[] = [];
			for (let seed = 1; seed <= 12; seed++) {
				const bad = checkForecastPrefix(withForecastTail(withRule(seed), seed));
				if (bad) failures.push(`seed ${seed}: ${bad}`);
			}
			expect(failures).toEqual([]);
		});
		it('is causal: a run cut short has the full run’s levels on its days', () => {
			for (let seed = 1; seed <= 12; seed++) {
				const x = withRule(seed);
				let full: ModelOutput;
				try {
					full = runModelWithoutChecks(x);
				} catch {
					continue;
				}
				if (full.days < 20) continue;
				const short = cloneInput(x);
				const end = new Date(Date.parse(full.startDate) + (Math.floor(full.days / 2) - 1) * 86_400_000).toISOString().slice(0, 10);
				short.settings.simulationStart = full.startDate;
				short.settings.simulationEnd = end;
				const part = runModelWithoutChecks(short);
				const a = get(full, null, RESTRICTION_SERIES.level.key);
				expect(get(part, null, RESTRICTION_SERIES.level.key), `seed ${seed}`).toEqual(a.slice(0, part.days));
			}
		});
		it('a run resumed from a snapshot keeps the level held since the last review', () => {
			const input = model(halfBelow70);
			const full = runModelWithoutChecks(input);
			// 7 October: level 1, decided on the 5th, isn't a review day: the snapshot must carry it.
			const snap = captureModelState(input, '2020-10-07');
			const tail = runModelFrom(snap, input);
			expect(get(tail, null, RESTRICTION_SERIES.level.key)).toEqual(get(full, null, RESTRICTION_SERIES.level.key).slice(6));
			expect(get(tail, 'A', 'supplied')).toEqual(get(full, 'A', 'supplied').slice(6));
			// From the run's first day: no level held yet, so the resumed run decides it as the capture run did.
			const first = runModelFrom(captureModelState(input, '2020-10-01'), input);
			expect(get(first, null, RESTRICTION_SERIES.level.key)).toEqual(get(full, null, RESTRICTION_SERIES.level.key));
			// The self-check holds on both (engine 1.54.0): it starts from the state the summary records.
			expect(tail.summary.droughtRestriction!.start).toEqual({ levelsBefore: { A: 1 }, ewrFailedBefore: false, damStorageBeforeM3: { A: get(full, 'A', 'dam_storage')[5] } });
			expect(first.summary.droughtRestriction!.start!.levelsBefore).toBeNull();
			expect(checkDroughtRestriction(input, tail)).toBeNull();
			expect(checkDroughtRestriction(input, first)).toBeNull();
			// A resumed run that forgot the held level fails it.
			const forgot = { ...tail, summary: { ...tail.summary, droughtRestriction: { ...tail.summary.droughtRestriction!, start: { ...tail.summary.droughtRestriction!.start!, levelsBefore: { A: 0 } } } } };
			expect(checkDroughtRestriction(input, forgot)).toMatch(/day 0: drought restriction level 1 ≠ 0/);
		});
		it('a resumed run is the uninterrupted run to the bit, and passes the self-check, on random networks', () => {
			let checked = 0;
			for (let seed = 1; seed <= 14; seed++) {
				const x = withRule(seed);
				let full: ModelOutput;
				try {
					full = runModelWithoutChecks(x);
				} catch {
					continue;
				}
				if (!full.summary.droughtRestriction || full.days < 4) continue;
				const rng = new Rng(seed * 7);
				for (const k of [0, rng.int(1, full.days - 1), full.days - 1]) {
					expect(checkResume(x, k, full), `seed ${seed} day ${k}`).toBeNull();
					const at = new Date(Date.parse(`${full.startDate}T00:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);
					const tail = runModelFrom(captureModelState(x, at), x);
					expect(checkDroughtRestriction(x, tail), `seed ${seed} day ${k}`).toBeNull();
					checked++;
				}
			}
			expect(checked).toBeGreaterThan(10);
		}, 300_000 * COVERAGE_SLOWDOWN);
	});

	describe('the self-check', () => {
		const input = model(halfBelow70);
		const out = run(input);
		const tamper = (key: string, nodeId: string | null, t: number, v: number): ModelOutput => ({
			...out,
			series: out.series.map((x) => (x.nodeId === nodeId && x.key === key ? { ...x, values: x.values.map((y, i) => (i === t ? v : y)) } : x))
		});
		it('passes the run, and is in checkInvariants', () => {
			expect(checkDroughtRestriction(input, out)).toBeNull();
			expect(checkInvariants(input, out)).toBeNull();
			expect(out.summary.verification!.checks.find((c) => c.id === 'droughtRestriction')?.passed).toBe(true);
		});
		it('catches a level its review didn’t decide, a cut that isn’t the level’s and a restricted demand that isn’t the cut', () => {
			expect(checkDroughtRestriction(input, tamper(RESTRICTION_SERIES.level.key, null, 3, 1))).toMatch(/day 3: drought restriction level 1 ≠ 0/);
			expect(checkDroughtRestriction(input, tamper('restriction_cut@crops', null, 5, 0.4))).toMatch(/restriction_cut@crops 0\.4 ≠ level 1's cut 0\.5/);
			expect(checkDroughtRestriction(input, tamper(RESTRICTION_SERIES.restricted.key, 'A', 5, 60))).toMatch(/A day 5: restricted demand 60 ≠ 50/);
			expect(checkDroughtRestriction(input, tamper('supplied', 'A', 5, 55))).toMatch(/never raises supply/);
			// The check works the dates out itself: a rule whose review moved a day doesn't match the run's levels.
			const moved = { ...input, settings: { ...input.settings, droughtRestriction: { ...halfBelow70, reviewDates: ['10-06'] } } };
			expect(checkDroughtRestriction(moved, out)).toMatch(/day 4: drought restriction level 1 ≠ 0/);
		});
		it('refuses restriction columns without the rule', () => {
			const off = { ...input, settings: { ...input.settings, droughtRestriction: null } };
			expect(checkDroughtRestriction(off, out)).toMatch(/without a drought restriction rule/);
		});
	});

	describe('the rule’s own checks (the save, the scenario op and the form)', () => {
		it('accepts a good rule and names every problem of a bad one', () => {
			expect(droughtRestrictionIssues(halfBelow70)).toEqual([]);
			expect(droughtRestrictionIssues({ reviewDates: ['01-01'], liftDates: ['05-01'], levels: [{ belowPct: 1, cuts: {} }], source: 'WUA decision' })).toEqual([]);
			const msgs = (v: unknown) => droughtRestrictionIssues(v).map((i) => `${i.field}: ${i.message}`);
			expect(msgs(null)[0]).toMatch(/must be a rule/);
			expect(msgs({ reviewDates: [], levels: [] }).join('\n')).toMatch(/at least one review date[\s\S]*at least one level/);
			expect(msgs({ reviewDates: ['02-29'], levels: [{ belowPct: 0.5, cuts: {} }] })[0]).toMatch(/29 February/);
			expect(msgs({ reviewDates: ['01-01', '01-01'], levels: [{ belowPct: 0.5, cuts: {} }] })[0]).toMatch(/listed twice/);
			expect(msgs({ reviewDates: ['01-01'], liftDates: ['01-01'], levels: [{ belowPct: 0.5, cuts: {} }] })[0]).toMatch(/both a review date and a lift date/);
			expect(msgs({ reviewDates: ['01-01'], levels: [{ belowPct: 0, cuts: {} }] })[0]).toMatch(/above 0 and at most 1/);
			expect(msgs({ reviewDates: ['01-01'], levels: [{ belowPct: 0.5, cuts: {} }, { belowPct: 0.6, cuts: {} }] })[0]).toMatch(/must start below level 1's 50 %/);
			expect(msgs({ reviewDates: ['01-01'], levels: [{ belowPct: 0.5, cuts: { crops: 0.4 } }, { belowPct: 0.3, cuts: { crops: 0.2 } }] })[0]).toMatch(/cuts crops less than level 1/);
			expect(msgs({ reviewDates: ['01-01'], levels: [{ belowPct: 0.5, cuts: { crops: 0.4 } }, { belowPct: 0.3, cuts: {} }] })[0]).toMatch(/doesn't cut crops, which level 1 does/);
			expect(msgs({ reviewDates: ['01-01'], levels: [{ belowPct: 0.5, cuts: { trees: 0.4 } }] })[0]).toMatch(/"trees" is not a part of demand/);
			expect(msgs({ reviewDates: ['01-01'], levels: [{ belowPct: 0.5, cuts: { crops: 1.2 } }] })[0]).toMatch(/from 0 to 1/);
		});
		it('a run with a rule it can’t use runs without it and says why', () => {
			const out = run(model({ reviewDates: ['13-01'], levels: [{ belowPct: 0.5, cuts: {} }] }));
			expect(out.summary.warnings.join('\n')).toMatch(/drought restriction rule is not applied: reviewDates\[0\]/);
			expect(out.summary.droughtRestriction).toBeUndefined();
		});
		it('cuts by level and part', () => {
			expect(levelCut(halfBelow70, 0, 'crops')).toBe(0);
			expect(levelCut(halfBelow70, 1, 'crops')).toBe(0.5);
			expect(levelCut(halfBelow70, 1, 'domestic')).toBe(0);
		});
	});

	describe('as a scenario op and in the run comparison', () => {
		const base = model(null);
		it('settings.set droughtRestriction sets or clears the rule, is checked like a save, and is a baseline assumption', () => {
			const on = applyScenario(base, [{ op: 'settings.set', path: 'droughtRestriction', value: halfBelow70 }]);
			expect(on.problems).toEqual([]);
			expect(on.input.settings.droughtRestriction).toEqual(halfBelow70);
			expect(base.settings.droughtRestriction).toBeNull();
			const off = applyScenario(on.input, [{ op: 'settings.set', path: 'droughtRestriction', value: null }]);
			expect(off.input.settings.droughtRestriction).toBeNull();
			// Off over no rule changes nothing: no key written, no problem.
			const none = { ...base, settings: { ...base.settings } };
			delete none.settings.droughtRestriction;
			const same = applyScenario(none, [{ op: 'settings.set', path: 'droughtRestriction', value: null }]);
			expect(same.problems).toEqual([]);
			expect('droughtRestriction' in same.input.settings).toBe(false);
			const bad = applyScenario(base, [{ op: 'settings.set', path: 'droughtRestriction', value: { reviewDates: [], levels: [] } as unknown as DroughtRestrictionRule }]);
			expect(bad.problems[0]).toMatch(/droughtRestriction reviewDates needs at least one review date/);
			expect(validateScenarioOps([{ op: 'settings.set', path: 'droughtRestriction', value: halfBelow70 }]).errors).toEqual([]);
			expect(classifyOp({ op: 'settings.set', path: 'droughtRestriction', value: halfBelow70 }, ['A'], base)).toBe('baseline');
		});
		it('the run comparison lists what changed in the rule', () => {
			const snap = (rule: DroughtRestrictionRule | null): RunInputsSnapshot => ({ settings: { droughtRestriction: rule }, model: base.model, series: {} });
			const text = (a: DroughtRestrictionRule | null, b: DroughtRestrictionRule | null) => diffInputs(snap(a), snap(b)).filter((c) => c.subject === 'Drought restriction rule').map((c) => c.text);
			expect(text(null, null)).toEqual([]);
			expect(text(null, halfBelow70)).toEqual(['Drought restriction rule: off → reviewed 5 Oct; Level 1 (below 70 %): crops 50 %']);
			const deeper: DroughtRestrictionRule = { reviewDates: ['10-05', '01-01'], liftDates: ['05-01'], levels: [{ label: 'Level 1', belowPct: 0.6, cuts: { crops: 0.5, municipal: 0.1 } }, { belowPct: 0.3, cuts: { crops: 1, municipal: 0.3 } }] };
			expect(text(halfBelow70, deeper)).toEqual([
				'Drought restriction rule: review dates 5 Oct → 1 Jan, 5 Oct',
				'Drought restriction rule: lift dates none → 1 May',
				'Drought restriction rule: level 1 starts below 70 % → 60 %',
				'Drought restriction rule: level 1 cut on municipal (town) demand objects 0 % → 10 %',
				'Drought restriction rule: added Level 2 (below 30 %): crops 100 %, municipal (town) demand objects 30 %'
			]);
			expect(text(deeper, null)[0]).toMatch(/^Drought restriction rule: reviewed 5 Oct, 1 Jan, lifted 1 May; .* → off$/);
		});
	});
});

/**
 * Two units A and B, each 1 000 m³ of dam and 100 m³/day of crop demand in
 * October (as `model`), draining to gauge G: A full, B half full on 1 October.
 * Every farm dam's total is 75 %; B's alone 50 %.
 */
function twoUnits(rule: DroughtRestrictionRule, ewr = 0): ModelInput {
	const crops: CropDef[] = [{ id: 'c', name: 'Crop', cropFactor: flat(1) }];
	return {
		settings: { ewrPragmaticM3PerDay: flat(ewr) as unknown as Monthly, apanMm: flat(3100) as unknown as Monthly, lakeEvapFactor: 0, effectiveRainStoreMm: 0, droughtRestriction: rule },
		model: {
			nodes: [
				node('A', { downstreamNodeId: 'G', damCapacityM3: 1000, damInitialPct: 1 }),
				node('B', { downstreamNodeId: 'G', damCapacityM3: 1000, damInitialPct: 0.5, sortOrder: 1 }),
				node('G', { kind: 'gauge', areaKm2: 0, sortOrder: 2 })
			],
			crops,
			cropAreas: [
				{ nodeId: 'A', cropId: 'c', areaM2: 1000 },
				{ nodeId: 'B', cropId: 'c', areaM2: 1000 }
			],
			transfers: []
		},
		series: { rain_catchment_mm: { startDate: '2020-10-01', values: new Array(10).fill(0) } }
	};
}

describe('which storage, which units, and the EWR trigger (engine 1.54.0)', () => {
	const base: DroughtRestrictionRule = { reviewDates: ['10-01'], levels: [{ label: 'Level 1', belowPct: 0.7, cuts: { crops: 0.5 } }] };
	const level = (out: ModelOutput, id: string | null) => get(out, id, RESTRICTION_SERIES.level.key);

	it('every farm dam’s total by default: 75 % is above 70 %, so no level', () => {
		const out = run(twoUnits(base));
		expect(level(out, null)).toEqual(new Array(10).fill(0));
		passed(out);
	});

	it('the listed dams only: B at 50 % restricts both units', () => {
		const out = run(twoUnits({ ...base, basis: 'dams', damNodeIds: ['B'] }));
		expect(level(out, null)[0]).toBe(1);
		expect(get(out, 'A', 'supplied')[0]).toBe(50);
		expect(get(out, 'B', 'supplied')[0]).toBe(50);
		passed(out);
	});

	it('each unit its own dam: A full is not restricted, B half full is; the catchment column is the deepest', () => {
		const out = run(twoUnits({ ...base, basis: 'own' }));
		expect(level(out, 'A')).toEqual(new Array(10).fill(0));
		expect(level(out, 'B')).toEqual(new Array(10).fill(1));
		expect(level(out, null)).toEqual(new Array(10).fill(1));
		expect(get(out, 'A', 'supplied')[0]).toBe(100);
		expect(get(out, 'B', 'supplied')[0]).toBe(50);
		// No per-part cut column: each unit's level says it.
		expect(out.series.some((x) => x.key.startsWith(RESTRICTION_SERIES.cutPrefix))).toBe(false);
		expect(out.summary.droughtRestriction!.units.map((u) => [u.nodeId, u.daysByLevel])).toEqual([
			['A', [10, 0]],
			['B', [0, 10]]
		]);
		passed(out);
	});

	it('only the listed units are cut: A under B’s storage, B left alone', () => {
		const out = run(twoUnits({ ...base, basis: 'dams', damNodeIds: ['B'], nodeIds: ['A'] }));
		expect(get(out, 'A', 'supplied')[0]).toBe(50);
		expect(get(out, 'B', 'supplied')[0]).toBe(100);
		expect(out.series.some((x) => x.nodeId === 'B' && x.key === RESTRICTION_SERIES.restricted.key)).toBe(false);
		expect(out.summary.droughtRestriction!.units.map((u) => u.nodeId)).toEqual(['A']);
		passed(out);
	});

	it('ids that don’t fit the network are left out with a warning; with no unit left the rule isn’t applied', () => {
		const odd = run(twoUnits({ ...base, basis: 'dams', damNodeIds: ['B', 'G'], nodeIds: ['A', 'nope'] }));
		expect(odd.summary.warnings.join('\n')).toMatch(/“G” has no dam; left out[\s\S]*the unit nope isn't in the model; left out/);
		passed(odd);
		const none = run(twoUnits({ ...base, nodeIds: ['nope'] }));
		expect(none.summary.warnings.join('\n')).toMatch(/cuts no hydrological unit/);
		expect(none.summary.droughtRestriction).toBeUndefined();
		passed(none);
		expect(droughtRestrictionNodeIssues({ ...base, ewrTrigger: { siteNodeId: 'A', level: 1 } }, twoUnits(base).model.nodes).map((i) => i.message)).toEqual(['“A” isn\'t a gauge']);
	});

	it('the EWR trigger: a review after a day the outlet’s EWR wasn’t met is at least its level, known at the start of the day', () => {
		// 50 m³/day of EWR and no inflow: never met. Storage alone (below 10 %) never restricts. The run's first day
		// can't know the day before, so only the review on 5 October (day 4) sees it.
		const rule: DroughtRestrictionRule = { reviewDates: ['10-01', '10-05'], levels: [{ belowPct: 0.1, cuts: { crops: 0.5 } }], ewrTrigger: { siteNodeId: null, level: 1 } };
		const input = twoUnits(rule, 50);
		const out = run(input);
		expect(level(out, null)).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
		expect(out.summary.droughtRestriction!.ewrReviews).toBe(1);
		passed(out);
		// A shortfall column the trigger didn't follow fails the self-check (the outlet's: the catchment column).
		const tampered = { ...out, series: out.series.map((x) => (x.nodeId === null && x.key === 'ewr_shortfall' ? { ...x, values: x.values.map((v, t) => (t === 3 ? 0 : v)) } : x)) };
		expect(checkDroughtRestriction(input, tampered)).toMatch(/day 4: drought restriction level 1 ≠ 0/);
	});

	it('a gauge that isn’t an EWR site can’t be the trigger’s site', () => {
		const nodes = twoUnits(base).model.nodes.map((n) => (n.id === 'G' ? { ...n, downstreamNodeId: 'A', ewrSite: false } : n.id === 'A' ? { ...n, downstreamNodeId: null } : n));
		expect(droughtRestrictionNodeIssues({ ...base, ewrTrigger: { siteNodeId: 'G', level: 1 } }, nodes).map((i) => i.message)).toEqual(['“G” isn\'t an EWR site']);
	});

	it('the self-check catches a unit’s own level, a stray cut column and a miscounted EWR review', () => {
		const ownRule: DroughtRestrictionRule = { ...base, basis: 'own' };
		const input = twoUnits(ownRule);
		const out = run(input);
		const withSeries = (series: RunSeries[]): ModelOutput => ({ ...out, series });
		// B's own level on day 2 set to 0: the catchment column (the deepest) still says 1, so only the unit's column is wrong.
		const lowered = withSeries(out.series.map((x) => (x.nodeId === 'B' && x.key === RESTRICTION_SERIES.level.key ? { ...x, values: x.values.map((v, t) => (t === 2 ? 0 : v)) } : x)));
		expect(checkDroughtRestriction(input, lowered)).toMatch(/B day 2: drought restriction level 0 ≠ 1 \(its own dam\)/);
		const dropped = withSeries(out.series.filter((x) => !(x.nodeId === 'B' && x.key === RESTRICTION_SERIES.level.key)));
		expect(checkDroughtRestriction(input, dropped)).toMatch(/B: no restriction_level column under the 'own' basis/);
		const stray = withSeries([...out.series, { nodeId: null, key: `${RESTRICTION_SERIES.cutPrefix}crops`, values: new Array(10).fill(0.5) } as RunSeries]);
		expect(checkDroughtRestriction(input, stray)).toMatch(/restriction_cut@crops: a column for a part no level cuts, or under the own basis/);
		// The EWR trigger's count of reviews after a failed day.
		const trig: DroughtRestrictionRule = { reviewDates: ['10-01', '10-05'], levels: [{ belowPct: 0.1, cuts: { crops: 0.5 } }], ewrTrigger: { siteNodeId: null, level: 1 } };
		const tInput = twoUnits(trig, 50);
		const tOut = run(tInput);
		const miscounted = { ...tOut, summary: { ...tOut.summary, droughtRestriction: { ...tOut.summary.droughtRestriction!, ewrReviews: 2 } } };
		expect(checkDroughtRestriction(tInput, miscounted)).toMatch(/EWR-triggered reviews 2 ≠ 1/);
	});

	it('a run resumed the day of a review after a failed EWR day carries the failure, and the self-check reads it from the summary', () => {
		const rule: DroughtRestrictionRule = { reviewDates: ['10-01', '10-05'], levels: [{ belowPct: 0.1, cuts: { crops: 0.5 } }], ewrTrigger: { siteNodeId: null, level: 1 }, basis: 'own' };
		const input = twoUnits(rule, 50);
		const full = runModelWithoutChecks(input);
		// 5 October is day 4, a review; the 4th failed its EWR, known only from the snapshot.
		const snap = captureModelState(input, '2020-10-05');
		expect(snap.state.restrictionEwrFailed).toBe(true);
		const tail = runModelFrom(snap, input);
		expect(level(tail, null)).toEqual(level(full, null).slice(4));
		expect(level(tail, null)[0]).toBe(1);
		expect(get(tail, 'A', 'supplied')).toEqual(get(full, 'A', 'supplied').slice(4));
		expect(tail.summary.droughtRestriction!.start!.ewrFailedBefore).toBe(true);
		expect(checkDroughtRestriction(input, tail)).toBeNull();
		// A summary that says the day before met its EWR fails the check, as does a unit's starting storage left out.
		const start = tail.summary.droughtRestriction!.start!;
		const met = { ...tail, summary: { ...tail.summary, droughtRestriction: { ...tail.summary.droughtRestriction!, start: { ...start, ewrFailedBefore: false } } } };
		expect(checkDroughtRestriction(input, met)).toMatch(/day 0: drought restriction level 1 ≠ 0/);
		const noStorage = { ...tail, summary: { ...tail.summary, droughtRestriction: { ...tail.summary.droughtRestriction!, start: { ...start, damStorageBeforeM3: { A: start.damStorageBeforeM3.A! } } } } };
		expect(checkDroughtRestriction(input, noStorage)).toMatch(/B: dam_storage column or starting storage missing/);
	});

	it('the comparison names each change', () => {
		const snap = (rule: DroughtRestrictionRule): RunInputsSnapshot => ({ settings: { droughtRestriction: rule }, model: twoUnits(base).model, series: {} });
		const lines = diffInputs(snap(base), snap({ ...base, basis: 'dams', damNodeIds: ['B'], nodeIds: ['A'], ewrTrigger: { siteNodeId: 'G', level: 1 } }))
			.filter((c) => c.subject === 'Drought restriction rule')
			.map((c) => c.text);
		expect(lines).toEqual([
			'Drought restriction rule: storage read every farm dam → the storage of B',
			'Drought restriction rule: units cut every unit → A',
			"Drought restriction rule: no EWR trigger → at least level 1 when the EWR at G wasn't met the day before a review"
		]);
	});
});

describe('a rule from the published restriction notice (engine 1.54.0)', () => {
	it('one level in force below 100 %, every part cut by the notice’s %, from the day it was published to the next', () => {
		const { rule, reason } = restrictionRuleFromNotice({ level: 'restricted', pct: 30, publishedOn: '2026-11-03', nextExpectedOn: '2027-01-15' });
		expect(reason).toBeNull();
		expect(droughtRestrictionIssues(rule)).toEqual([]);
		expect(rule!.reviewDates).toEqual(['11-03']);
		expect(rule!.liftDates).toEqual(['01-15']);
		expect(rule!.levels).toHaveLength(1);
		expect(rule!.levels[0]!.belowPct).toBe(1);
		expect(Object.values(rule!.levels[0]!.cuts)).toEqual(new Array(8).fill(0.3));
		expect(rule!.source).toMatch(/published restriction notice of 2026-11-03 \(30 %\)/);
	});
	it('no rule for a notice that cuts nothing; 29 February becomes 1 March', () => {
		expect(restrictionRuleFromNotice({ level: 'none', pct: null, publishedOn: '2026-11-03', nextExpectedOn: null }).rule).toBeNull();
		expect(restrictionRuleFromNotice({ level: 'advisory', pct: null, publishedOn: '2026-11-03', nextExpectedOn: null }).reason).toMatch(/no % cut/);
		const leap = restrictionRuleFromNotice({ level: 'advisory', pct: 10, publishedOn: '2028-02-29', nextExpectedOn: null });
		expect(leap.rule!.reviewDates).toEqual(['03-01']);
		expect(leap.rule!.liftDates).toBeUndefined();
		expect(leap.rule!.levels[0]!.label).toBe('Advisory notice');
	});
});

describe('first filling: a new dam left out of the reviews until it fills (engine 1.70.0, issue #90 Q30)', () => {
	it('the fill share is the mildest level’s threshold, or full without a level', () => {
		expect(restrictionFillShare([0.6, 0.3])).toBe(0.6);
		expect(restrictionFillShare([1])).toBe(1);
		expect(restrictionFillShare([])).toBe(1);
	});

	it('a dam has filled when its share is not below the fill share, read as a level reads it; never without capacity', () => {
		expect(damHasFilled(600, 1000, 0.6)).toBe(true);
		expect(damHasFilled(599.999, 1000, 0.6)).toBe(false);
		expect(damHasFilled(1000, 1000, 1)).toBe(true);
		expect(damHasFilled(0, 0, 0.6)).toBe(false);
		expect(damHasFilled(5, 0, 0)).toBe(false);
		// Consistent with the level: a dam that has filled never by itself reads below the mildest level.
		for (const q of [0, 299.9, 300, 599.9, 600, 600.1, 1000]) expect(damHasFilled(q, 1000, 0.6)).toBe(restrictionLevelFor(q / 1000, [0.6, 0.3]) === 0);
	});

	it('entersServiceAfter: a dam in service after the record’s first day only; not on it, not without a date, not a bad date', () => {
		const start = toEpochDay('2021-10-01');
		const dam = (over: Partial<NetworkNode>) => node('A', { damCapacityM3: 1000, ...over });
		expect(entersServiceAfter(dam({ damInServiceFrom: '2021-10-02' }), start)).toBe(true);
		expect(entersServiceAfter(dam({ damInServiceFrom: '2030-01-01' }), start)).toBe(true);
		expect(entersServiceAfter(dam({ damInServiceFrom: '2021-10-01' }), start)).toBe(false);
		expect(entersServiceAfter(dam({ damInServiceFrom: '2020-01-01' }), start)).toBe(false);
		expect(entersServiceAfter(dam({}), start)).toBe(false);
		expect(entersServiceAfter(dam({ damInServiceFrom: '2021-02-30' }), start)).toBe(false);
		expect(entersServiceAfter(node('A', { damInServiceFrom: '2021-10-02' }), start)).toBe(false);
	});

	describe('the self-check', () => {
		// The hand model's dam (A) in service from 3 October, catching 300 m³/day with a 100 m³/day crop; reviewed daily.
		const rule: DroughtRestrictionRule = { reviewDates: ['10-03', '10-04', '10-05', '10-06', '10-07'], levels: [{ label: 'Level 1', belowPct: 0.7, cuts: { crops: 0.5 } }] };
		const input = model(rule, { initialPct: 0, days: 8 });
		input.model.nodes[0] = { ...input.model.nodes[0]!, damInServiceFrom: '2020-10-03' };
		const out = withVerification(input, runModelWith(input, (ctx) => ({ naturalFlowM3Day: new Array(ctx.days).fill(300) })));

		it('passes on the run: the dam fills 200 m³ a day and joins on 7 October (800 ≥ 700); no level while it fills', () => {
			passed(out);
			expect(get(out, 'A', 'dam_storage')).toEqual([0, 0, 200, 400, 600, 800, 1000, 1000]);
			expect(out.summary.droughtRestriction!.filling).toEqual([{ nodeId: 'A', inServiceFrom: '2020-10-03', joinedOn: '2020-10-07' }]);
			expect(get(out, null, RESTRICTION_SERIES.level.key)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
		});

		it('catches a level decided as if the filling dam counted, and a wrong join day', () => {
			const tampered = { ...out, series: out.series.map((x) => (x.nodeId === null && x.key === RESTRICTION_SERIES.level.key ? { ...x, values: x.values.map((v, t) => (t === 2 ? 1 : v)) } : x)) };
			expect(checkDroughtRestriction(input, tampered)).toMatch(/day 2: drought restriction level 1 ≠ 0/);
			const wrongDay = { ...out, summary: { ...out.summary, droughtRestriction: { ...out.summary.droughtRestriction!, filling: [{ nodeId: 'A', inServiceFrom: '2020-10-03', joinedOn: '2020-10-06' }] } } };
			expect(checkDroughtRestriction(input, wrongDay)).toMatch(/the dams filling/);
			const none = { ...out, summary: { ...out.summary, droughtRestriction: { ...out.summary.droughtRestriction!, filling: undefined } } };
			expect(checkDroughtRestriction(input, none)).toMatch(/the dams filling/);
		});
	});

	it('random networks with dams coming into service: every invariant holds, and some dams are filling', () => {
		const failures: string[] = [];
		let filling = 0;
		for (let seed = 1; seed <= 60 && failures.length < 3; seed++) {
			const x = randomInput(seed);
			const span = runModelWithoutChecks(x);
			const days = span.days;
			const d0 = toEpochDay(span.startDate);
			const g = new Rng(seed ^ 0x51);
			// Every dam comes into service somewhere in the first half of the run.
			x.model.nodes = x.model.nodes.map((n) => (n.kind === 'farm' && n.damCapacityM3 > 0 ? { ...n, damInServiceFrom: fromEpochDay(d0 + 1 + g.int(0, Math.max(1, Math.floor(days / 2)))) } : n));
			x.settings.droughtRestriction = randomDroughtRestriction(new Rng(seed ^ 0x2a), x.model.nodes);
			const bad = checkAll(x, seed);
			if (bad && !bad.startsWith('threw')) failures.push(`seed ${seed}: ${bad}`);
			if (bad) continue;
			if (runModelWithoutChecks(x).summary.droughtRestriction?.filling?.length) filling++;
		}
		expect(failures).toEqual([]);
		expect(filling).toBeGreaterThan(10);
	}, 300_000 * COVERAGE_SLOWDOWN);
});
