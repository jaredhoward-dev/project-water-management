import { describe, expect, it } from 'vitest';
import type { Monthly } from '../calendar';
import type { ModelInput, ModelOutput, NetworkNode, WaterBalanceRow } from '../project';
import { runModel, runModelChecked, runModelWith, withVerification } from '../run';
import { blankEwrRuleTable } from '../reserve/rules';
import { testCatchment } from '../outlook/testCatchment';
import { randomInput } from '../testing/fuzz';
import { FARM_COLUMNS } from './columns';
import { checkUnitEwr } from './checks';
import { bothDetails, verifyRun } from './verify';

const zeros = new Array(12).fill(0) as unknown as Monthly;
const flat = (v: number) => new Array(12).fill(v) as unknown as Monthly;

function node(id: string, over: Partial<NetworkNode> = {}): NetworkNode {
	return {
		id,
		name: `Farm ${id}`,
		kind: 'farm',
		downstreamNodeId: null,
		sortOrder: 0,
		areaKm2: 1,
		pctUpstreamToDam: 0,
		pctRunoffToDam: 0,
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

// Farm u (a quarter of the area, no dam) drains into farm b, which has a dam,
// a diversion, return flow and one crop. Day 1 is worked by hand below.
const handInput = (): ModelInput => ({
	// Natural flow is injected (runModelWith), so no runoff model runs and there is no store balance to check.
	settings: { ewrPragmaticM3PerDay: zeros, apanMm: flat(100) },
	model: {
		nodes: [
			node('u', { areaKm2: 1, downstreamNodeId: 'b' }),
			node('b', {
				areaKm2: 3,
				pctUpstreamToDam: 0.4,
				pctRunoffToDam: 0.5,
				divertCapacityM3Day: 100,
				damCapacityM3: 1000,
				damInitialPct: 0.5,
				irrigationEfficiency: 0.8,
				returnFlowFraction: 0.1
			})
		],
		crops: [{ id: 'c', name: 'Crop', cropFactor: [...flat(0.5)] }],
		cropAreas: [{ nodeId: 'b', cropId: 'c', areaM2: 10_000 }],
		transfers: []
	},
	series: { rain_catchment_mm: { startDate: '2021-01-01', values: [0, 3] } }
});
const handRun = () => withVerification(handInput(), runModelWith(handInput(), () => ({ naturalFlowM3Day: [1000, 1000] })));
const col = (out: ModelOutput, nodeId: string | null, key: string) => out.series.find((s) => s.nodeId === nodeId && s.key === key)!.values;

describe('farm working columns (engine 0.12.0)', () => {
	it('match a day worked by hand', () => {
		const out = handRun();
		const b = (k: string) => col(out, 'b', k)[0]!;
		const F = 500 / 31; // 10 000 m² × 100 mm × 0.5 / 1000 / 31 days
		const D = F / 0.8; // abstraction demand at 80 % efficiency (N1)
		expect(b('gross_demand')).toBeCloseTo(F, 9);
		expect(b('effective_rain')).toBe(0);
		expect(b('soil_water')).toBe(0);
		expect(b('crop_requirement')).toBeCloseTo(F, 9);
		expect(b('demand')).toBeCloseTo(D, 9);
		expect(b('inflow_upstream')).toBeCloseTo(250, 9); // H: farm u's quarter of 1000
		expect(b('runoff')).toBeCloseTo(750, 9); // I
		expect(b('upstream_to_dam')).toBeCloseTo(100, 9); // K = 250 × 0.4
		expect(b('upstream_below_dam')).toBeCloseTo(150, 9); // L
		expect(b('runoff_to_dam')).toBeCloseTo(375, 9); // M = 750 × 0.5
		expect(b('runoff_below_dam')).toBeCloseTo(375, 9); // N
		expect(b('diverted_to_dam')).toBeCloseTo(100, 9); // O = MIN(100, 150 + 375)
		expect(b('supplied')).toBeCloseTo(D, 9); // G: 500 + 375 + 100 + 100 is plenty
		expect(b('interim_storage')).toBeCloseTo(1075 - D, 9); // P
		expect(b('dam_storage')).toBe(1000); // Q
		expect(b('spill')).toBeCloseTo(75 - D, 9); // R
		expect(b('below_dam_not_diverted')).toBeCloseTo(425, 9); // S
		expect(b('return_flow')).toBeCloseTo(D / 10, 9); // T = β (1 − e) G = 0.5 × 0.2 × D
		expect(b('outflow')).toBeCloseTo(500 - (9 * D) / 10, 9); // U = R + S + T
		expect(Math.abs(b('balance_residual'))).toBeLessThan(1e-9); // V
		// Day 2: 3 mm of rain → 10 000 × 0.65 / 1000 × 3 = 19.5 m³ effective, more than the demand F:
		// F is used, and the other 19.5 − F m³ stays in the soil store (N3), 1000 × (19.5 − F) / 10 000 mm.
		expect(col(out, 'b', 'effective_rain')[1]).toBeCloseTo(F, 9);
		expect(col(out, 'b', 'demand')[1]).toBe(0);
		expect(col(out, 'b', 'soil_water')[1]).toBeCloseTo((1000 * (19.5 - F)) / 10_000, 9);
	});

	it('are emitted for farms only, one per catalogue entry', () => {
		const out = handRun();
		// The optional columns come only with the feature that makes them (senior users, WP-1.33): none here.
		const always = FARM_COLUMNS.filter((c) => !c.optional);
		for (const c of always) expect(out.series.some((s) => s.nodeId === 'b' && s.key === c.key), c.key).toBe(true);
		const farmKeys = out.series.filter((s) => s.nodeId === 'b').map((s) => s.key);
		expect(farmKeys.sort()).toEqual(always.map((c) => c.key).sort());
	});
});

describe('verification (engine 0.12.0)', () => {
	it('passes every check on a sound run and reports the largest residual as float noise', () => {
		const out = handRun();
		const v = out.summary.verification!;
		expect(v.checks.map((c) => c.id)).toEqual(['balance', 'workings', 'soilWater', 'runoff', 'transfers', 'reports', 'ewrAttribution', 'groundwater', 'landCover', 'allocations', 'operatingRules', 'droughtRestriction', 'assurance']);
		expect(v.checks.filter((c) => !c.passed)).toEqual([]);
		expect(v.passed).toBe(true);
		expect(v.maxResidual!.valueM3Day).toBeLessThan(1e-9);
		expect(out.summary.warnings.some((w) => w.startsWith('self-check failed'))).toBe(false);
	});

	it('passes on random networks', () => {
		for (const seed of [1, 2, 3]) {
			const v = runModelChecked(randomInput(seed, { maxDays: 400 })).summary.verification!;
			expect(v.checks.filter((c) => !c.passed), `seed ${seed}`).toEqual([]);
		}
	});

	it('is a step after runModel: runModel alone has none, and the series are the same', () => {
		const input = randomInput(7, { maxDays: 200 });
		const plain = runModel(input);
		expect(plain.summary.verification).toBeUndefined();
		const checked = runModelChecked(input);
		expect(checked.summary.verification!.passed).toBe(true);
		expect(checked.series).toEqual(plain.series);
	});

	it('adds each failed check to the warnings', () => {
		const input = handInput();
		const out = handRun();
		const tampered: ModelOutput = structuredClone(out);
		tampered.series.find((s) => s.nodeId === 'b' && s.key === 'dam_storage')!.values[1]! += 10;
		const warned = withVerification(input, tampered).summary.warnings.filter((w) => w.startsWith('self-check failed'));
		expect(warned.length).toBeGreaterThanOrEqual(2);
		expect(warned[0]).toContain('"Farm b" on 2021-01-02');
	});

	it('catches a broken balance and names the farm and the date, not the ids', () => {
		const input = handInput();
		const out = handRun();
		const tampered: ModelOutput = structuredClone(out);
		const storage = tampered.series.find((s) => s.nodeId === 'b' && s.key === 'dam_storage')!;
		storage.values[1] = storage.values[1]! + 10; // 10 m³ appear from nowhere on day 2
		const { verification } = verifyRun(input, tampered);
		expect(verification.passed).toBe(false);
		const balance = verification.checks.find((c) => c.id === 'balance')!;
		expect(balance.passed).toBe(false);
		expect(balance.detail).toContain('"Farm b" on 2021-01-02');
		expect(balance.detail).not.toMatch(/\bday \d/);
		// The working columns no longer add up either; the other checks don't look at storage that way.
		expect(verification.checks.find((c) => c.id === 'workings')!.passed).toBe(false);
	});

	it('catches a soil-water store that overflows or hands out rain that never fell (N3)', () => {
		const input = handInput();
		const out = handRun();
		const check = (o: ModelOutput) => verifyRun(input, o).verification.checks.find((c) => c.id === 'soilWater')!;
		expect(check(out).passed).toBe(true);
		const over: ModelOutput = structuredClone(out);
		over.series.find((s) => s.nodeId === 'b' && s.key === 'soil_water')!.values[1] = 26; // store size 25 mm
		expect(check(over).detail).toContain('"Farm b" on 2021-01-02');
		expect(check(over).detail).toContain('outside 0 … 25 mm');
		// Rain used on the dry first day, and demand lowered to match: the workings still add up, the store doesn't.
		const free: ModelOutput = structuredClone(out);
		free.series.find((s) => s.nodeId === 'b' && s.key === 'effective_rain')!.values[0] = 5;
		free.series.find((s) => s.nodeId === 'b' && s.key === 'demand')!.values[0]! -= 5;
		expect(check(free).passed).toBe(false);
		expect(check(free).detail).toContain('effective rain used 5');
		// A run from before engine 0.14.0 has no store column: nothing to check.
		const old: ModelOutput = structuredClone(out);
		old.series = old.series.filter((s) => s.key !== 'soil_water');
		expect(check(old).passed).toBe(true);
	});

	it('reports a check that cannot run as failed, with the reason', () => {
		const input = handInput();
		const out = handRun();
		const broken: ModelOutput = structuredClone(out);
		delete (broken.summary as { ewrCompliance?: unknown }).ewrCompliance;
		const reports = verifyRun(input, broken).verification.checks.find((c) => c.id === 'reports')!;
		expect(reports.passed).toBe(false);
		expect(reports.detail).toMatch(/^the check could not run: /);
	});
});

describe('the assurance self-check (engine 1.34.0, issue #192)', () => {
	// A random network with two demand nodes whose sums differ, so a swap between them shows, and supply in the stress
	// grids (a node's and the system's), so a cell can be broken.
	const supplied = (g: (number | null)[][]) => g.some((row) => row.some((v) => v !== null && v > 0.01));
	const pick = () => {
		for (let seed = 1; seed < 60; seed++) {
			const input = randomInput(seed, { maxDays: 400 });
			const out = runModelChecked(input);
			const r = out.summary.supplyAssurance?.reliability ?? [];
			const stress = out.summary.supplyAssurance?.stress;
			if (!stress || !supplied(stress.system.ratio) || !stress.nodes.some((nd) => supplied(nd.ratio))) continue;
			if (r.length >= 2 && r[0]!.demandM3 > 0 && r[1]!.demandM3 > 0 && r[0]!.demandM3 !== r[1]!.demandM3) return { input, out };
		}
		throw new Error('no random network with two demand nodes');
	};
	const { input, out } = pick();
	const check = (o: ModelOutput) => verifyRun(input, o).verification.checks.find((c) => c.id === 'assurance')!;

	it('passes on a sound run (the positive control)', () => {
		expect(check(out)).toMatchObject({ passed: true, detail: null });
	});

	it('fails when a node carries another node’s sums under its own id, as the V8 miscompile left it', () => {
		const t: ModelOutput = structuredClone(out);
		const [a, b] = t.summary.supplyAssurance!.reliability;
		// Everything but the identity from the other node: what issue #192 produced.
		t.summary.supplyAssurance!.reliability[0] = { ...structuredClone(b!), nodeId: a!.nodeId, name: a!.name, kind: a!.kind };
		const c = check(t);
		expect(c.passed).toBe(false);
		const name = input.model.nodes.find((n) => n.id === a!.nodeId)!.name;
		expect(c.detail).toContain(`assurance "${name}"`);
		expect(c.detail).toContain('its own daily series add up to');
	});

	it('fails on one month, a demand-day count, a stress cell or the system grid off', () => {
		const month: ModelOutput = structuredClone(out);
		const m = month.summary.supplyAssurance!.reliability[0]!.months.find((x) => x.demandM3 > 0)!;
		m.suppliedM3 += 1;
		expect(check(month).detail).toMatch(/water-year month \d+ doesn't add up/);

		const days: ModelOutput = structuredClone(out);
		days.summary.supplyAssurance!.reliability[1]!.demandDays += 1;
		expect(check(days).detail).toMatch(/demand days met, its own daily series give/);

		const cell = (o: ModelOutput, grid: (sa: NonNullable<ModelOutput['summary']['supplyAssurance']>) => (number | null)[][]) => {
			const g = grid(o.summary.supplyAssurance!);
			for (const row of g) {
				const j = row.findIndex((v) => v !== null && v > 0.01);
				if (j >= 0) {
					row[j] = row[j]! / 2;
					return o;
				}
			}
			throw new Error('no cell with supply');
		};
		// A node whose grid has a supplied cell (which one depends on the random network).
		const k = out.summary.supplyAssurance!.stress.nodes.findIndex((nd) => supplied(nd.ratio));
		expect(k).toBeGreaterThanOrEqual(0);
		expect(check(cell(structuredClone(out), (sa) => sa.stress.nodes[k]!.ratio)).detail).toMatch(/^assurance stress grid "/);
		expect(check(cell(structuredClone(out), (sa) => sa.stress.system.ratio)).detail).toMatch(/^assurance stress grid system /);
	});

	it('fails on failure runs, the annual measure or a month’s ratios off (every figure of a node is redone)', () => {
		const withRuns = out.summary.supplyAssurance!.reliability.findIndex((r) => r.failureRuns > 0);
		expect(withRuns).toBeGreaterThanOrEqual(0);
		type R = NonNullable<ModelOutput['summary']['supplyAssurance']>['reliability'][number];
		const tamper = (i: number, f: (r: R) => void) => {
			const t: ModelOutput = structuredClone(out);
			f(t.summary.supplyAssurance!.reliability[i]!);
			return check(t).detail;
		};
		for (const f of [(r: R) => (r.failureRuns += 1), (r: R) => (r.longestFailureDays += 1), (r: R) => (r.meanFailureDays! += 0.5), (r: R) => (r.meanFailureDeficitM3! *= 1.01), (r: R) => (r.maxFailureDeficitM3 *= 1.01)])
			expect(tamper(withRuns, f)).toMatch(/: failure runs \d+ \(longest/);
		for (const f of [(r: R) => (r.waterYears += 1), (r: R) => (r.partWaterYears = (r.partWaterYears ?? 0) + 1), (r: R) => (r.waterYearsMet += 1), (r: R) => (r.annualReliability = 1.5)])
			expect(tamper(0, f)).toMatch(/water years met \(\d+ part years\), its own daily series give/);
		const month = out.summary.supplyAssurance!.reliability[0]!.months.findIndex((m) => m.demandDays > 0);
		for (const f of [(r: R) => (r.months[month]!.timeReliability! /= 2), (r: R) => (r.months[month]!.volumetricReliability! /= 2)])
			expect(tamper(0, f)).toMatch(/water-year month \d+'s reliability ratios don't follow/);
	});

	it('holds the water account’s EWR rows to each site’s own series, the pragmatic EWR and a rule table alike', () => {
		const met: ModelOutput = structuredClone(out);
		// Off by 1 % (and 1 m³, for a year that met nothing): the random network's EWR may run to 10¹⁰ m³/day.
		const row = met.summary.supplyAssurance!.waterAccount.years[0]!.ewr[0]!;
		row.metM3 = row.metM3 * 1.01 + 1;
		expect(check(met).detail).toMatch(/^assurance water account EWR at the outlet in \d{4}: required \/ met \/ days not met/);
		const days: ModelOutput = structuredClone(out);
		days.summary.supplyAssurance!.waterAccount.total.ewr[0]!.daysNotMet += 1;
		expect(check(days).detail).toMatch(/^assurance water account EWR at the outlet in the run:/);
		// The outlet following a demanding rule table (ewrChargeSource 'ruleTable'): positive control, then tampered.
		const table = { ...blankEwrRuleTable(null), source: 'Invented test table', ewr: Array.from({ length: 12 }, () => [50, 40, 30, 30, 20, 20, 10, 10, 5, 1]) };
		const byRule: ModelInput = { ...input, settings: { ...input.settings, ewrRules: [table], ewrChargeSource: 'ruleTable' } };
		const ruled = runModelChecked(byRule);
		expect(ruled.summary.supplyAssurance!.waterAccount.total.ewr[0]!.ewrSource).toBe('ruleTable');
		const ruleCheck = (o: ModelOutput) => verifyRun(byRule, o).verification.checks.find((c) => c.id === 'assurance')!;
		expect(ruleCheck(ruled)).toMatchObject({ passed: true, detail: null });
		const bad: ModelOutput = structuredClone(ruled);
		bad.summary.supplyAssurance!.waterAccount.total.ewr[0]!.requiredM3 *= 1.01;
		expect(ruleCheck(bad).detail).toMatch(/^assurance water account EWR at the outlet in the run:/);
	});

	it('fails when a farm or water user is missing or listed twice, and passes a run without the summary', () => {
		const short: ModelOutput = structuredClone(out);
		short.summary.supplyAssurance!.reliability.pop();
		expect(check(short).detail).toMatch(/^assurance lists \d+ farms and water users, the model has \d+/);
		const twice: ModelOutput = structuredClone(out);
		const r = twice.summary.supplyAssurance!.reliability;
		r[1] = structuredClone(r[0]!);
		expect(check(twice).detail).toMatch(/listed twice/);
		const none: ModelOutput = structuredClone(out);
		delete none.summary.supplyAssurance;
		expect(check(none).passed).toBe(true);
	});
});

describe('the unit EWR self-check (engine 1.126.1, issue #973)', () => {
	// The invented catchment: two farms whose EWR volumes differ, so one's figures under the other's id show.
	const input = testCatchment({ end: '2003-09-30' });
	const out = runModelChecked(input);
	const check = (o: ModelOutput) => verifyRun(input, o).verification.checks.find((c) => c.id === 'reports')!;

	it('passes on a sound run (the positive control), whose units have different EWR volumes', () => {
		const [a, b] = out.summary.unitEwr!;
		expect(a!.requiredM3).toBeGreaterThan(0);
		expect(a!.requiredM3).not.toBe(b!.requiredM3);
		expect(out.summary.verification!.passed).toBe(true);
		expect(check(out)).toMatchObject({ passed: true, detail: null });
		expect(checkUnitEwr(input, out)).toBeNull();
	});

	it('fails when a unit carries another unit’s volumes under its own id and day count, as the fault of engine-audit.md V2 left it', () => {
		const t: ModelOutput = structuredClone(out);
		const [a, b] = t.summary.unitEwr!;
		t.summary.unitEwr![0] = { ...a!, requiredM3: b!.requiredM3, metM3: b!.metM3, outflowM3: b!.outflowM3 };
		const c = check(t);
		expect(c.passed).toBe(false);
		const name = input.model.nodes.find((n) => n.id === a!.nodeId)!.name;
		expect(c.detail).toContain(`unit EWR "${name}"`);
		expect(c.detail).toContain('its own daily series give');
	});

	it('fails on one figure off, a unit missing, listed twice or of another kind, and has nothing to check on a run without the summary', () => {
		for (const key of ['requiredM3', 'metM3', 'outflowM3', 'daysNotMet'] as const) {
			const t: ModelOutput = structuredClone(out);
			t.summary.unitEwr![1]![key] += 1;
			expect(check(t).detail, key).toContain('its own daily series give');
		}
		const fewer: ModelOutput = structuredClone(out);
		fewer.summary.unitEwr!.pop();
		expect(check(fewer).detail).toMatch(/unit EWR lists 1 farms and water users, the model has 2/);
		const twice: ModelOutput = structuredClone(out);
		twice.summary.unitEwr![1] = structuredClone(twice.summary.unitEwr![0]!);
		expect(check(twice).detail).toMatch(/listed twice/);
		const kind: ModelOutput = structuredClone(out);
		kind.summary.unitEwr![0]!.kind = 'user';
		expect(check(kind).detail).toMatch(/listed as kind user, the model has it as kind farm/);
		const none: ModelOutput = structuredClone(out);
		delete none.summary.unitEwr;
		expect(check(none).passed).toBe(true);
	});
});

describe('two checks under the reports id (issue #973)', () => {
	const input = testCatchment({ end: '2002-09-30' });
	const out = runModelChecked(input);
	const check = (o: ModelOutput) => verifyRun(input, o).verification.checks.find((c) => c.id === 'reports')!;

	it('gives both findings when the report totals and the unit EWR figures are both off', () => {
		const t: ModelOutput = structuredClone(out);
		t.summary.unitEwr![0]!.outflowM3 += 5;
		const unitOnly = check(t).detail!;
		t.summary.ewrCompliance!.days[0]![0]! += 1;
		const both = check(t);
		const grid: ModelOutput = structuredClone(out);
		grid.summary.ewrCompliance!.days[0]![0]! += 1;
		const gridOnly = check(grid).detail!;
		expect(gridOnly).toMatch(/^EWR grid: /);
		expect(unitOnly).toMatch(/^unit EWR "Farm A": /);
		expect(both.passed).toBe(false);
		expect(both.detail).toBe(`${gridOnly}; ${unitOnly}`);
	});

	it('bothDetails: null when both pass, one finding alone, and a check that throws beside the other’s finding', () => {
		const ok = () => null;
		const bad = (text: string) => () => text;
		const boom = () => {
			throw new Error('no grid');
		};
		expect(bothDetails(ok, ok)(input, out)).toBeNull();
		expect(bothDetails(bad('first'), ok)(input, out)).toBe('first');
		expect(bothDetails(ok, bad('second'))(input, out)).toBe('second');
		expect(bothDetails(bad('first'), bad('second'))(input, out)).toBe('first; second');
		expect(bothDetails(boom, bad('second'))(input, out)).toBe('the check could not run: no grid; second');
	});
});

describe('water balance per water year (engine 0.12.0)', () => {
	const volumeKeys = ['naturalFlowM3', 'farmRunoffM3', 'demandM3', 'suppliedM3', 'returnFlowM3', 'consumptiveUseM3', 'transfersM3', 'spillM3', 'outflowM3'] as const;
	const scaleOf = (r: WaterBalanceRow) => Math.max(1, r.openingStorageM3, r.farmRunoffM3, r.outflowM3, r.closingStorageM3, r.suppliedM3);

	it('closes every year and adds up to the run', () => {
		for (const seed of [4, 5, 6]) {
			const out = runModelChecked(randomInput(seed));
			const wb = out.summary.waterBalance!;
			const where = `seed ${seed}`;
			expect(wb.years.reduce((s, y) => s + y.days, 0), where).toBe(out.days);
			expect(wb.total.waterYear).toBeNull();
			for (const [i, y] of wb.years.entries()) {
				expect(Math.abs(y.residualM3), `${where} ${y.waterYear}`).toBeLessThan(1e-9 * scaleOf(y));
				expect(y.consumptiveUseM3).toBeCloseTo(y.suppliedM3 - y.returnFlowM3, 6);
				if (i > 0) expect(y.openingStorageM3).toBe(wb.years[i - 1]!.closingStorageM3);
				if (i > 0) expect(y.waterYear).toBe(wb.years[i - 1]!.waterYear! + 1);
				expect(y.runoff, where).not.toBeNull();
				expect(Math.abs(y.runoff!.residualMm)).toBeLessThan(1e-6 * Math.max(1, y.rainMm ?? 0));
			}
			expect(wb.total.openingStorageM3).toBe(wb.years[0]!.openingStorageM3);
			expect(wb.total.closingStorageM3).toBe(wb.years.at(-1)!.closingStorageM3);
			for (const k of volumeKeys) {
				const sum = wb.years.reduce((s, y) => s + y[k], 0);
				expect(Math.abs(wb.total[k] - sum), `${where} ${k}`).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(sum)));
			}
		}
	});

	it('splits the run at 1 October', () => {
		const input = handInput();
		const days = 400;
		input.series.rain_catchment_mm = { startDate: '2020-09-01', values: new Array(days).fill(1) };
		const out = withVerification(input, runModelWith(input, () => ({ naturalFlowM3Day: new Array(days).fill(1000) })));
		const wb = out.summary.waterBalance!;
		// 2020-09-01 … 2020-09-30 is water year 2019; 2020-10-01 … 2021-09-30 is 2020; the rest 2021.
		expect(wb.years.map((y) => [y.waterYear, y.days])).toEqual([
			[2019, 30],
			[2020, 365],
			[2021, 5]
		]);
		expect(wb.total.naturalFlowM3).toBe(400_000);
		expect(wb.areaKm2).toBe(4);
		// 1000 m³/day over 4 km² is 0.25 mm/day against 1 mm of rain.
		expect(wb.total.runoffCoefficient).toBeCloseTo(0.25, 12);
	});
});
