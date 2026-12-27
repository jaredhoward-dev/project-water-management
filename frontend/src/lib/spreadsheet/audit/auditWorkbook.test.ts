// The audit workbook's file (./auditWorkbook.ts): its sheets, the live
// formulas on the Audit sheet and where they point (Parameters, the row
// above, the Model sheet), their last values, and Excel told to recompute
// on open. Read back with the import side's own zip reader.
import { evaluateAudit, farmAuditPlan, isFormula, runModel } from '@water-management/engine';
import { describe, expect, it } from 'vitest';
import { XlsxWorkbook } from '../export/writer';
import { ZipArchive } from '../import/zip';
import { auditFilename, auditLayout, buildAuditWorkbook, columnHeader, differenceFormula, formulaColumns, SHEETS } from './auditWorkbook';
import { auditFixture, auditRunOf } from './fixture';

const fx = auditFixture();
const text = async (bytes: Uint8Array<ArrayBuffer>, part: string) => new TextDecoder().decode(await (await ZipArchive.open(bytes)).read(part));
const cellXml = (sheet: string, ref: string) => new RegExp(`<c r="${ref}"[^>]*>(.*?)</c>`).exec(sheet)?.[1] ?? null;
const unescape = (s: string) => s.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const formulaOf = (sheet: string, ref: string) => {
	const m = /<f>(.*?)<\/f>/.exec(cellXml(sheet, ref) ?? '');
	return m ? unescape(m[1]!) : null;
};
const valueOf = (sheet: string, ref: string) => Number(/<v>(.*?)<\/v>/.exec(cellXml(sheet, ref) ?? '')?.[1]);

describe('buildAuditWorkbook', async () => {
	const bytes = await buildAuditWorkbook({ plan: fx.plan, run: { label: 'Baseline', engineVersion: '9.9.9' } });
	const workbook = await text(bytes, 'xl/workbook.xml');
	const [first, about, params, audit, model] = await Promise.all([1, 2, 3, 4, 5].map((i) => text(bytes, `xl/worksheets/sheet${i}.xml`)));
	const { letter, differenceLetter, lastRow } = auditLayout(fx.plan);
	const L = (key: string) => letter.get(key)!;

	it('has the disclaimer, About, Parameters, Audit and Model sheets, and asks Excel to recompute on open', () => {
		expect([...workbook.matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1])).toEqual([SHEETS.first, SHEETS.about, SHEETS.params, SHEETS.audit, SHEETS.model]);
		expect(workbook).toContain('<calcPr fullCalcOnLoad="1"/>');
		expect(first).toContain('Read this first');
	});

	it('keeps the run workbook as it was: no formulas, no recalculation flag', async () => {
		const book = new XlsxWorkbook();
		book.addDaily('Daily', ['date', 'Rain (mm)'], 'yyyy-mm-dd', 25569, [{ format: undefined, values: [1, 2] }], [11, 14]);
		expect(await text(await book.bytes(), 'xl/workbook.xml')).not.toContain('calcPr');
	});

	it('writes each parameter as a value the formulas refer to', () => {
		fx.plan.params.forEach((p, i) => expect(valueOf(params, `B${i + 2}`)).toBe(p.value));
	});

	it("starts the dam from the storage parameter on day one and from the row above after", () => {
		const initialRow = fx.plan.params.findIndex((p) => p.id === 'initial') + 2;
		expect(formulaOf(audit, `${L('dam_area')}2`)).toContain(`${SHEETS.params}!$B$${initialRow}`);
		expect(formulaOf(audit, `${L('dam_area')}3`)).toContain(`${L('dam_storage')}2`);
		expect(formulaOf(audit, `${L('dam_area')}3`)).not.toContain(`$B$${initialRow}`);
		expect(formulaOf(audit, `${L('dam_storage')}${lastRow}`)).toBe(`MIN(${L('interim_storage')}${lastRow},${SHEETS.params}!$B$${fx.plan.params.findIndex((p) => p.id === 'capacity') + 2})`);
	});

	it('writes every formula column as a formula with its computed value, and the inputs as values', () => {
		const { values } = evaluateAudit(fx.plan);
		const formulas = formulaColumns(fx.plan);
		for (const c of fx.plan.columns) {
			for (const row of [2, 3, lastRow]) {
				const ref = `${L(c.key)}${row}`;
				if (isFormula(c)) {
					expect(formulaOf(audit, ref), ref).toBe(formulas.get(c.key)!(row));
					expect(valueOf(audit, ref), ref).toBe(values.get(c.key)![row - 2]);
					expect(valueOf(model, ref), ref).toBe(fx.plan.columns.find((x) => x.key === c.key)!.model![row - 2]);
				} else {
					expect(formulaOf(audit, ref), ref).toBeNull();
					const v = c.values![row - 2];
					if (v === null) expect(cellXml(audit, ref)).toBeNull();
					else expect(valueOf(audit, ref), ref).toBe(v);
				}
			}
		}
	});

	it('compares every formula column with the Model sheet each day, and the run on About', () => {
		const f = formulaOf(audit, `${differenceLetter}5`)!;
		expect(f).toBe(differenceFormula(fx.plan, 5));
		for (const c of fx.plan.columns.filter(isFormula)) expect(f).toContain(`ABS(${L(c.key)}5-${SHEETS.model}!${L(c.key)}5)`);
		expect(valueOf(audit, `${differenceLetter}5`)).toBeLessThan(1e-6);
		expect(formulaOf(about, 'B6')).toBe(`MAX(${SHEETS.audit}!${differenceLetter}2:${differenceLetter}${lastRow})`);
		expect(valueOf(about, 'B6')).toBeLessThan(1e-6);
	});

	it('labels columns as the daily CSV does and marks the inputs', () => {
		const header = [...audit.matchAll(/<c r="[A-Z]+1"[^>]*><v>(.*?)<\/v><\/c>/g)].map((m) => unescape(m[1]!));
		expect(header[0]).toBe('date');
		expect(header).toContain('From the run: Inflow from upstream [H] (m³/day)');
		expect(header).toContain('Irrigation supplied [G] (m³/day)');
		expect(header.at(-1)).toMatch(/Largest \|Excel − model\|/);
	});
});

describe('a dam with a release rule', async () => {
	// The fixture's farm with a fixed release and an outlet: the workbook carries the rule, not a refusal.
	const input = structuredClone(fx.input);
	Object.assign(input.model.nodes.find((n) => n.id === fx.nodeId)!, { damReleaseRule: 'fixed', damReleaseM3Day: Array(12).fill(40), damOutletCapacityM3Day: 25 });
	const out = runModel(input);
	const planned = farmAuditPlan(auditRunOf(input, out, fx.nodeId), fx.nodeId);
	if (!('plan' in planned)) throw new Error(`unsupported: ${planned.unsupported.join(', ')}`);
	const plan = planned.plan;
	const bytes = await buildAuditWorkbook({ plan, run: { label: 'Baseline', engineVersion: '9.9.9' } });
	const [about, audit] = await Promise.all([2, 4].map((i) => text(bytes, `xl/worksheets/sheet${i}.xml`)));
	const { letter } = auditLayout(plan);
	const L = (key: string) => letter.get(key)!;
	const paramCell = (id: string) => `${SHEETS.params}!$B$${plan.params.findIndex((p) => p.id === id) + 2}`;

	it('writes the release as a live formula from the month’s amount, the outlet and the storage above dead storage', () => {
		const f = formulaOf(audit, `${L('dam_release')}5`)!;
		expect(f.startsWith(`MAX(0,MIN(${L('release_amount')}5,${paramCell('outlet')},MAX(${L('dam_storage')}4+`)).toBe(true);
		expect(f.endsWith(`,0)-${paramCell('dead')}))`)).toBe(true);
		// Irrigation, the interim storage and the outflow read it.
		for (const key of ['supplied', 'interim_storage', 'outflow']) expect(formulaOf(audit, `${L(key)}5`), key).toContain(`${L('dam_release')}5`);
		const { values, largestDifference } = evaluateAudit(plan);
		expect(valueOf(audit, `${L('dam_release')}5`)).toBe(values.get('dam_release')![3]);
		expect(Math.max(...values.get('dam_release')!)).toBe(25);
		expect(Math.max(...largestDifference)).toBeLessThan(1e-6);
	});

	it('heads the amount as an input and says so on the About sheet', () => {
		const header = [...audit.matchAll(/<c r="[A-Z]+1"[^>]*><v>(.*?)<\/v><\/c>/g)].map((m) => unescape(m[1]!));
		expect(header).toContain('From the run: Release amount this month (the release rule’s) (m³/day)');
		expect(header).toContain('Released below the dam (before irrigation; joins the outflow) [X] (m³/day)');
		expect(about).toContain('the dam release rule’s amount for the month');
		expect(about).toContain('the dam’s release rule and its outlet');
	});
});

describe('a river pump under the trigger supply rule', async () => {
	// The fixture's farm pumping from the river while its dam is low: the workbook carries the pump and the rule's switch.
	const input = structuredClone(fx.input);
	Object.assign(input.model.nodes.find((n) => n.id === fx.nodeId)!, { supplyRule: 'trigger', pumpCapacityM3Day: 30, supplyTriggerPct: 1, supplyStopPct: 1, damInitialPct: 0.5 });
	const out = runModel(input);
	const planned = farmAuditPlan(auditRunOf(input, out, fx.nodeId), fx.nodeId);
	if (!('plan' in planned)) throw new Error(`unsupported: ${planned.unsupported.join(', ')}`);
	const plan = planned.plan;
	const bytes = await buildAuditWorkbook({ plan, run: { label: 'Baseline', engineVersion: '9.9.9' } });
	const [about, audit, model] = await Promise.all([2, 4, 5].map((i) => text(bytes, `xl/worksheets/sheet${i}.xml`)));
	const { letter } = auditLayout(plan);
	const L = (key: string) => letter.get(key)!;
	const paramCell = (id: string) => `${SHEETS.params}!$B$${plan.params.findIndex((p) => p.id === id) + 2}`;

	it('writes the switch as a formula over the row above, starting on the dam, with no model column beside it', () => {
		expect(formulaOf(audit, `${L('on_river')}2`)).toBe(`IF(0<${paramCell('on_river_start')},IF(${paramCell('initial')}<${paramCell('supply_stop')},1,0),IF(${paramCell('initial')}<${paramCell('supply_trigger')},1,0))`);
		expect(formulaOf(audit, `${L('on_river')}5`)).toBe(`IF(0<${L('on_river')}4,IF(${L('dam_storage')}4<${paramCell('supply_stop')},1,0),IF(${L('dam_storage')}4<${paramCell('supply_trigger')},1,0))`);
		const { values, largestDifference } = evaluateAudit(plan);
		// It starts half full, below the trigger (the capacity): on the river from day one.
		expect(valueOf(audit, `${L('on_river')}2`)).toBe(1);
		expect(valueOf(audit, `${L('on_river')}5`)).toBe(values.get('on_river')![3]);
		expect(cellXml(model, `${L('on_river')}5`)).toBeNull();
		expect(formulaOf(audit, `${auditLayout(plan).differenceLetter}5`)).not.toContain(`${SHEETS.model}!${L('on_river')}5`);
		expect(Math.max(...largestDifference)).toBeLessThan(1e-6);
	});

	it('writes what the pump takes as a formula the supply, the storage and the outflow read', () => {
		const f = formulaOf(audit, `${L('river_abstraction')}5`)!;
		expect(f.startsWith(`MAX(0,MIN(IF(0<${L('on_river')}5,MAX(0,MIN(${paramCell('pump')},`)).toBe(true);
		for (const key of ['supplied', 'interim_storage', 'outflow']) expect(formulaOf(audit, `${L(key)}5`), key).toContain(`${L('river_abstraction')}5`);
		const { values } = evaluateAudit(plan);
		expect(valueOf(audit, `${L('river_abstraction')}5`)).toBe(values.get('river_abstraction')![3]);
		expect(valueOf(model, `${L('river_abstraction')}5`)).toBe(out.series.find((s) => s.nodeId === fx.nodeId && s.key === 'river_abstraction')!.values[3]);
	});

	it('heads the pump column with its letter and explains the working column on the About sheet', () => {
		const header = [...audit.matchAll(/<c r="[A-Z]+1"[^>]*><v>(.*?)<\/v><\/c>/g)].map((m) => unescape(m[1]!));
		expect(header).toContain('Pumped from the river (before the dam; part of G) [Gr] (m³/day)');
		expect(header).toContain('On the river today (1) or on the dam (0): the trigger supply rule’s switch');
		expect(about).toContain('is a working column the model stores no numbers for');
		expect(about).toContain('the supply rule and whether its river pump has a capacity');
	});
});

describe('boreholes', async () => {
	// The fixture's farm with three boreholes: a primary one with an annual cap, one into the dam, a supplemental one the river pays for.
	const input = structuredClone(fx.input);
	const bh = (id: string, over: object) => ({ id, nodeId: fx.nodeId, name: `=Borehole ${id}`, capacityM3Day: 5, annualCapM3: null, mode: 'supplemental' as const, emergencyBelowPct: 0.5, target: 'direct' as const, depletionFactor: 0, ...over });
	input.model.boreholes = [...(input.model.boreholes ?? []).filter((b) => b.nodeId !== fx.nodeId), bh('a', { mode: 'primary', annualCapM3: 40 }), bh('b', { target: 'dam' }), bh('c', { depletionFactor: 0.5 })];
	Object.assign(input.model.nodes.find((n) => n.id === fx.nodeId)!, { streamDepletionLagDays: 5 });
	const out = runModel(input);
	const planned = farmAuditPlan(auditRunOf(input, out, fx.nodeId), fx.nodeId);
	if (!('plan' in planned)) throw new Error(`unsupported: ${planned.unsupported.join(', ')}`);
	const plan = planned.plan;
	const bytes = await buildAuditWorkbook({ plan, run: { label: 'Baseline', engineVersion: '9.9.9' } });
	const [about, params, audit, model] = await Promise.all([2, 3, 4, 5].map((i) => text(bytes, `xl/worksheets/sheet${i}.xml`)));
	const { letter } = auditLayout(plan);
	const L = (key: string) => letter.get(key)!;
	const paramCell = (id: string) => `${SHEETS.params}!$B$${plan.params.findIndex((p) => p.id === id) + 2}`;

	it('writes each borehole as a working column in the supply order, its annual cap counted from the row above', () => {
		expect(formulaOf(audit, `${L('borehole_1_pumped')}5`)).toBe(`MAX(0,MIN(MAX(0,MIN(${paramCell('borehole_1_capacity')},${paramCell('borehole_1_annual')}-IF(0<${L('water_year_start')}5,0,${L('borehole_1_year')}4))),${L('demand')}5))`);
		expect(formulaOf(audit, `${L('borehole_1_year')}2`)).toBe(`IF(0<${L('water_year_start')}2,0,${paramCell('borehole_1_year_start')})+${L('borehole_1_pumped')}2`);
		expect(formulaOf(audit, `${L('groundwater_used')}5`)).toBe(`${L('borehole_1_pumped')}5+${L('borehole_3_pumped')}5`);
		expect(formulaOf(audit, `${L('supplied')}5`)).toBe(`MIN(${L('dam_supplied')}5+${L('groundwater_used')}5,${L('demand')}5)`);
		expect(formulaOf(audit, `${L('depletion_store')}2`)).toContain(paramCell('depletion_store_start'));
		expect(formulaOf(audit, `${L('outflow')}5`)).toBe(`${L('outflow_before_depletion')}5-${L('baseflow_depletion')}5`);
		const { values, largestDifference } = evaluateAudit(plan);
		expect(Math.max(...largestDifference)).toBeLessThan(1e-6);
		// (The fixture's farm has no demand to pump for; the engine's audit tests hold the formulas to runs that pump.)
		expect(valueOf(audit, `${L('groundwater_used')}5`)).toBe(values.get('groundwater_used')![3]);
		expect(valueOf(model, `${L('groundwater_used')}5`)).toBe(out.series.find((s) => s.nodeId === fx.nodeId && s.key === 'groundwater_used')!.values[3]);
		// Working columns: blank on the Model sheet, out of the difference; the compared ones are in it.
		for (const k of ['borehole_1_pumped', 'borehole_1_year', 'dam_supplied', 'depletion_due']) {
			expect(cellXml(model, `${L(k)}5`), k).toBeNull();
			expect(formulaOf(audit, `${auditLayout(plan).differenceLetter}5`), k).not.toContain(`${SHEETS.model}!${L(k)}5`);
		}
		for (const k of ['groundwater_used', 'groundwater_to_dam', 'depletion_store', 'baseflow_depletion', 'depletion_deficit']) expect(formulaOf(audit, `${auditLayout(plan).differenceLetter}5`), k).toContain(`${SHEETS.model}!${L(k)}5`);
	});

	it('heads the columns, puts each borehole on the Parameters sheet with its name defused, and explains them on the About sheet', () => {
		const header = [...audit.matchAll(/<c r="[A-Z]+1"[^>]*><v>(.*?)<\/v><\/c>/g)].map((m) => unescape(m[1]!));
		expect(header).toContain('Groundwater pumped to the crop (part of G) [GW] (m³/day)');
		expect(header).toContain('Groundwater pumped into the dam [GWd] (m³/day)');
		expect(header).toContain('Stream depletion taken from the river below (from pumping) [Dep] (m³/day)');
		expect(header.some((h) => h.startsWith('From the run: A water year starts today'))).toBe(true);
		expect(header.some((h) => h.startsWith('='))).toBe(false);
		const labels = [...params.matchAll(/<c r="A\d+"[^>]*><v>(.*?)<\/v><\/c>/g)].map((m) => unescape(m[1]!));
		expect(labels.some((l) => l.includes('Borehole a: the most it pumps in a water year (from 1 October)'))).toBe(true);
		expect(labels.some((l) => l.startsWith('='))).toBe(false);
		expect(about).toContain('Each borehole has its own column for what it pumps that day');
		expect(about).toContain('are working columns the model stores no numbers for');
		expect(about).toContain('each borehole’s mode, where it pumps to and whether it has an annual cap');
	});
});

describe('river off-takes', async () => {
	// A river off-take into the fixture's farm that tops up its dam, from another farm of its network, with half its
	// conveyance loss seeping back below that farm: the fixture's farm is audited for the water arriving, the other
	// for what is taken from it. (An off-take's destination can't drain into its source, so the source is whichever
	// farm the network allows.)
	const rule = (id: string, fromNodeId: string, toNodeId: string, over: object) => ({ id, fromNodeId, toNodeId, months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], maxRateM3s: 0.01, dailyCapM3: null, minStoragePct: 0, enabled: true, priority: 0, source: 'river' as const, handsOffM3Day: null, handsOffEwr: false, lossPct: 0.2, sizing: 'capacity' as const, ...over });
	const others = fx.input.model.nodes.filter((n) => n.kind === 'farm' && n.id !== fx.nodeId).map((n) => n.id);
	const build = async (audited: (other: string) => string, keys: string[], topUpDam = true) => {
		for (const other of others) {
			const input = structuredClone(fx.input);
			input.model.transfers = [rule('in', other, fx.nodeId, { topUpDam, lossReturnPct: 0.5 })] as typeof input.model.transfers;
			const out = runModel(input);
			const nodeId = audited(other);
			if (!keys.every((key) => out.series.some((s) => s.nodeId === nodeId && s.key === key && s.values.some((v) => v > 0)))) continue;
			const planned = farmAuditPlan(auditRunOf(input, out, nodeId), nodeId);
			// (Another farm of a random network may carry a feature the workbook refuses.)
			if (!('plan' in planned)) continue;
			const plan = planned.plan;
			const bytes = await buildAuditWorkbook({ plan, run: { label: 'Baseline', engineVersion: '9.9.9' } });
			const [about, audit, model] = await Promise.all([2, 4, 5].map((i) => text(bytes, `xl/worksheets/sheet${i}.xml`)));
			const { letter, differenceLetter } = auditLayout(plan);
			return { out, nodeId, plan, about, audit, model, differenceLetter, L: (key: string) => letter.get(key)! };
		}
		throw new Error(`the fixture network has no farm the workbook audits with ${keys.join(', ')}`);
	};
	const into = await build(() => fx.nodeId, ['offtake_in']);
	const from = await build((other) => other, ['offtake_out', 'offtake_loss_return']);
	// The same off-take without a top-up rule: what the demand leaves flows on.
	const passing = await build(() => fx.nodeId, ['offtake_in'], false);
	const headers = (audit: string) => [...audit.matchAll(/<c r="[A-Z]+1"[^>]*><v>(.*?)<\/v><\/c>/g)].map((m) => unescape(m[1]!));
	const stored = (x: typeof into, key: string) => x.out.series.find((s) => s.nodeId === x.nodeId && s.key === key)!.values;

	it('takes what arrives as an input and writes what the unit does with it as formulas', () => {
		const { plan, audit, model, differenceLetter, L } = into;
		expect(formulaOf(audit, `${L('offtake_in')}5`)).toBeNull();
		expect(valueOf(audit, `${L('offtake_in')}5`)).toBe(stored(into, 'offtake_in')[3]);
		expect(formulaOf(audit, `${L('offtake_used')}5`)).toBe(`MIN(${L('offtake_in')}5,${L('demand')}5)`);
		expect(formulaOf(audit, `${L('offtake_to_dam')}5`)).toBe(`${L('offtake_in')}5-${L('offtake_used')}5`);
		expect(formulaOf(audit, `${L('offtake_passed')}5`)).toBe(`${L('offtake_in')}5-${L('offtake_used')}5-${L('offtake_to_dam')}5`);
		expect(formulaOf(audit, `${L('demand_left')}5`)).toBe(`${L('demand')}5-${L('offtake_used')}5`);
		expect(formulaOf(audit, `${L('supplied')}5`)!.startsWith(`${L('offtake_used')}5+MIN(`)).toBe(true);
		expect(formulaOf(audit, `${L('supplied')}5`)!.endsWith(`,${L('demand_left')}5)`)).toBe(true);
		expect(formulaOf(audit, `${L('interim_storage')}5`)).toContain(`+${L('offtake_to_dam')}5`);
		expect(formulaOf(audit, `${L('outflow')}5`)!.endsWith(`+${L('offtake_passed')}5`)).toBe(true);
		const { values, largestDifference } = evaluateAudit(plan);
		expect(Math.max(...largestDifference)).toBeLessThan(1e-6);
		expect(valueOf(audit, `${L('offtake_to_dam')}5`)).toBe(values.get('offtake_to_dam')![3]);
		expect(valueOf(model, `${L('offtake_to_dam')}5`)).toBe(stored(into, 'offtake_to_dam')[3]);
		// Working columns: blank on the Model sheet, out of the difference; the compared ones are in it.
		for (const k of ['offtake_passed', 'demand_left']) {
			expect(cellXml(model, `${L(k)}5`), k).toBeNull();
			expect(formulaOf(audit, `${differenceLetter}5`), k).not.toContain(`${SHEETS.model}!${L(k)}5`);
		}
		for (const k of ['offtake_used', 'offtake_to_dam']) expect(formulaOf(audit, `${differenceLetter}5`), k).toContain(`${SHEETS.model}!${L(k)}5`);
	});

	it('takes what the off-takes took and the seepage back as inputs, and the outflow reads them', () => {
		const { plan, audit, L } = from;
		for (const k of ['offtake_out', 'offtake_loss_return']) {
			expect(formulaOf(audit, `${L(k)}5`), k).toBeNull();
			expect(valueOf(audit, `${L(k)}5`), k).toBe(stored(from, k)[3]);
		}
		const f = formulaOf(audit, `${L('outflow')}5`)!;
		expect(f.startsWith('MAX(0,')).toBe(true);
		expect(f.endsWith(`-${L('offtake_out')}5)+${L('offtake_loss_return')}5`)).toBe(true);
		expect(formulaOf(audit, `${L('balance_residual')}5`)).toContain(`+${L('offtake_loss_return')}5-${L('offtake_out')}5`);
		expect(Math.max(...evaluateAudit(plan).largestDifference)).toBeLessThan(1e-6);
	});

	it('heads the columns and explains the off-takes on the About sheet', () => {
		expect(headers(into.audit)).toContain('From the run: Delivered by river off-takes into this unit (after conveyance losses) (m³/day)');
		expect(headers(into.audit)).toContain('River off-take water that met the demand directly (part of G) (m³/day)');
		expect(headers(from.audit)).toContain('From the run: Taken by river off-takes from the flow leaving this unit (m³/day)');
		expect(into.about).toContain('Water a river off-take delivers into the unit meets its demand first');
		expect(into.about).toContain('What is left goes into the dam before the release and the irrigation');
		expect(into.about).toContain(', and what river off-takes deliver into the unit (settled between the units, as the transfer J is)');
		expect(from.about).toContain('What the off-takes from this unit take leaves the flow leaving it after the unit’s own use');
		expect(from.about).toContain('what they take from the flow leaving it, their conveyance losses seeping back to the river below it');
	});

	it('says on the About sheet that a farm without a top-up rule lets the rest flow on, and writes nothing into its dam', () => {
		const { plan, about, audit, L } = passing;
		const sentence = (x: string) => unescape(x).match(/Water a river off-take delivers into the unit[^<]*/)![0];
		expect(sentence(about)).toBe(
			'Water a river off-take delivers into the unit meets its demand first: MIN(what arrived, D). What is left flows on with the outflow (its rules don’t top up the dam). The unit’s own sources (the dam) are asked for the demand left, and G is the off-take water used plus what they gave. How much each off-take takes is decided between the units (the flow at its source, its capacity, what its destination needs), so those volumes are inputs here; the model checks them in its own verification.'
		);
		expect(about).not.toContain('goes into the dam before the release');
		// The farm with a top-up rule gets the other sentence, and only that one.
		expect(sentence(into.about)).toContain('What is left goes into the dam before the release and the irrigation (its rules top up the dam); a full dam spills it.');
		expect(into.about).not.toContain('What is left flows on with the outflow');
		expect(headers(audit)).toContain('River off-take water that went into the dam (none: its rules don’t top up the dam) (m³/day)');
		expect(formulaOf(audit, `${L('offtake_to_dam')}5`)).toBe('0');
		expect(formulaOf(audit, `${L('interim_storage')}5`)).not.toContain(L('offtake_to_dam'));
		expect(Math.max(...evaluateAudit(plan).largestDifference)).toBeLessThan(1e-6);
	});
});

describe('demand objects', async () => {
	// Two objects on the fixture's farm: a town supplied first (per person, with a basic-needs floor, 60 % returning)
	// and a works sharing with the crops, off at weekends.
	const input = structuredClone(fx.input);
	const object = (over: object) => ({ nodeId: fx.nodeId, category: 'industrial', sizing: 'monthly', monthlyM3Day: Array(12).fill(40), count: null, litresPerUnitDay: null, lossPct: 0, monthlyFactor: null, returnPct: 0, priority: 'shared', destination: 'internal', enabled: true, waterSource: null, ...over });
	input.model.demandObjects = [
		...(input.model.demandObjects ?? []).filter((o) => o.nodeId !== fx.nodeId),
		object({ id: 'audit-a', name: '=Town', category: 'municipal', sizing: 'perUnit', monthlyM3Day: null, count: 300, litresPerUnitDay: 80, returnPct: 0.6, priority: 'first' }),
		object({ id: 'audit-b', name: 'Works', returnPct: 0.1, schedule: [{ label: 'Weekends', span: 'always', from: null, to: null, easterFrom: null, easterTo: null, weekdays: [6, 7], factor: 0 }] })
	] as typeof input.model.demandObjects;
	const out = runModel(input);
	const planned = farmAuditPlan(auditRunOf(input, out, fx.nodeId), fx.nodeId);
	if (!('plan' in planned)) throw new Error(`unsupported: ${planned.unsupported.join(', ')}`);
	const plan = planned.plan;
	const bytes = await buildAuditWorkbook({ plan, run: { label: 'Baseline', engineVersion: '9.9.9' } });
	const [about, params, audit, model] = await Promise.all([2, 3, 4, 5].map((i) => text(bytes, `xl/worksheets/sheet${i}.xml`)));
	const { letter, differenceLetter } = auditLayout(plan);
	const L = (key: string) => letter.get(key)!;
	const paramCell = (id: string) => `${SHEETS.params}!$B$${plan.params.findIndex((p) => p.id === id) + 2}`;
	const stored = (key: string) => out.series.find((s) => s.nodeId === fx.nodeId && s.key === key)!.values;

	it('takes each object’s month’s demand, factor and schedule as inputs and writes its demand, its supply and the return flow as formulas', () => {
		for (const k of ['object_1_amount', 'object_1_factor', 'object_2_amount', 'object_2_factor', 'object_2_schedule']) expect(formulaOf(audit, `${L(k)}5`), k).toBeNull();
		expect(valueOf(audit, `${L('object_2_amount')}5`)).toBe(40);
		expect(formulaOf(audit, `${L('object_demand@audit-a')}5`)).toBe(`IF(${L('object_1_factor')}5<1,MAX(${L('object_1_amount')}5*${L('object_1_factor')}5,MIN(${paramCell('object_1_floor')},${L('object_1_amount')}5)),${L('object_1_amount')}5*${L('object_1_factor')}5)`);
		expect(formulaOf(audit, `${L('object_demand@audit-b')}5`)).toBe(`${L('object_2_amount')}5*${L('object_2_factor')}5*${L('object_2_schedule')}5`);
		expect(formulaOf(audit, `${L('demand')}5`)).toBe(`${L('crop_demand')}5+(${L('object_demand@audit-a')}5+${L('object_demand@audit-b')}5)`);
		expect(formulaOf(audit, `${L('supply_level_2_asks')}5`)).toBe(`${L('crop_demand')}5+${L('object_demand@audit-b')}5`);
		expect(formulaOf(audit, `${L('supply_level_2_left')}5`)).toBe(`IF(${L('supply_level_1_left')}5<${L('supply_level_1_asks')}5,0,${L('supply_level_1_left')}5-${L('supply_level_1_asks')}5)`);
		expect(formulaOf(audit, `${L('object_supplied@audit-b')}5`)).toBe(`IF(${L('supplied')}5<${L('demand')}5,IF(${L('supply_level_2_left')}5<${L('supply_level_2_asks')}5,${L('object_demand@audit-b')}5*(${L('supply_level_2_left')}5/${L('supply_level_2_asks')}5),${L('object_demand@audit-b')}5),${L('object_demand@audit-b')}5)`);
		expect(formulaOf(audit, `${L('return_flow')}5`)).toBe(`${paramCell('return')}*${L('crops_supplied')}5+${paramCell('object_1_return')}*${L('object_supplied@audit-a')}5+${paramCell('object_2_return')}*${L('object_supplied@audit-b')}5`);
		const { values, largestDifference } = evaluateAudit(plan);
		expect(Math.max(...largestDifference)).toBeLessThan(1e-6);
		expect(stored('object_supplied@audit-a').some((v) => v > 0)).toBe(true);
		expect(valueOf(audit, `${L('object_supplied@audit-a')}5`)).toBe(values.get('object_supplied@audit-a')![3]);
		expect(valueOf(model, `${L('object_supplied@audit-a')}5`)).toBe(stored('object_supplied@audit-a')[3]);
		// Working columns: blank on the Model sheet, out of the difference; the compared ones are in it.
		for (const k of ['crop_demand', 'crops_supplied', 'supply_level_1_asks', 'supply_level_2_left']) {
			expect(cellXml(model, `${L(k)}5`), k).toBeNull();
			expect(formulaOf(audit, `${differenceLetter}5`), k).not.toContain(`${SHEETS.model}!${L(k)}5`);
		}
		for (const k of ['object_demand@audit-a', 'object_supplied@audit-a', 'object_demand@audit-b', 'object_supplied@audit-b', 'basic_needs']) expect(formulaOf(audit, `${differenceLetter}5`), k).toContain(`${SHEETS.model}!${L(k)}5`);
	});

	it('heads the columns and the parameters with each object’s name defused, and explains them on the About sheet', () => {
		const header = [...audit.matchAll(/<c r="[A-Z]+1"[^>]*><v>(.*?)<\/v><\/c>/g)].map((m) => unescape(m[1]!));
		expect(header).toContain('Demand object "Works": supplied (m³/day)');
		expect(header).toContain('Supply level 2 asks (the crops, Works) (m³/day)');
		expect(header).toContain('From the run: Works: its schedule’s factor (0 = off that day)');
		expect(header.some((h) => h.includes('=Town'))).toBe(true);
		expect(header.some((h) => h.startsWith('='))).toBe(false);
		const labels = [...params.matchAll(/<c r="A\d+"[^>]*><v>(.*?)<\/v><\/c>/g)].map((m) => unescape(m[1]!));
		expect(labels.some((l) => l.includes('=Town: basic-needs floor'))).toBe(true);
		expect(labels.some((l) => l.startsWith('='))).toBe(false);
		expect(about).toContain('G, is shared by supply level, level 1 first');
		expect(about).toContain('a factor below 1 never takes a domestic or municipal object below its basic-needs floor');
		expect(about).toContain('and for each demand object its month’s demand, its demand factor and its schedule’s factor when it has one, as the model has them');
		expect(about).toContain('each demand object’s supply level and whether it has a schedule or a floor');
	});
});

describe('demand objects at a full allocation', async () => {
	// The same town on the fixture's farm, registered at a volume and run at a full allocation (docs/model.md §2.12a).
	const input = structuredClone(fx.input);
	input.model.demandObjects = [
		...(input.model.demandObjects ?? []).filter((o) => o.nodeId !== fx.nodeId),
		{ id: 'audit-a', nodeId: fx.nodeId, name: 'Town', category: 'municipal', sizing: 'perUnit', monthlyM3Day: null, count: 300, litresPerUnitDay: 80, lossPct: 0, monthlyFactor: null, returnPct: 0.6, priority: 'first', destination: 'internal', enabled: true, waterSource: null }
	] as typeof input.model.demandObjects;
	input.model.allocations = [...(input.model.allocations ?? []).filter((a) => a.nodeId !== fx.nodeId), { id: 'audit-al', nodeId: fx.nodeId, waterSource: 'surface', volumeM3PerYear: 5000 }] as typeof input.model.allocations;
	input.settings = { ...input.settings, allocationMode: 'fullAllocation' };
	const out = runModel(input);
	const planned = farmAuditPlan(auditRunOf(input, out, fx.nodeId), fx.nodeId);
	if (!('plan' in planned)) throw new Error(`unsupported: ${planned.unsupported.join(', ')}`);
	const plan = planned.plan;
	const bytes = await buildAuditWorkbook({ plan, run: { label: 'At full allocation', engineVersion: '9.9.9' } });
	const [about, audit] = await Promise.all([2, 4].map((i) => text(bytes, `xl/worksheets/sheet${i}.xml`)));
	const { letter } = auditLayout(plan);
	const L = (key: string) => letter.get(key)!;
	const paramCell = (id: string) => `${SHEETS.params}!$B$${plan.params.findIndex((p) => p.id === id) + 2}`;

	it('takes the allocation’s factor as an input and writes the object’s demand from the scaled demand, floor included', () => {
		const k = out.series.find((s) => s.nodeId === fx.nodeId && s.key === 'allocation_demand_factor')!.values;
		expect(Array.from(k).some((v) => v !== 1)).toBe(true);
		expect(formulaOf(audit, `${L('allocation_demand_factor')}5`)).toBeNull();
		expect(valueOf(audit, `${L('allocation_demand_factor')}5`)).toBe(k[3]);
		const scaled = `${L('object_1_amount')}5*${L('allocation_demand_factor')}5`;
		expect(formulaOf(audit, `${L('object_demand@audit-a')}5`)).toBe(`IF(${L('object_1_factor')}5<1,MAX(${scaled}*${L('object_1_factor')}5,MIN(${paramCell('object_1_floor')},${scaled})),${scaled}*${L('object_1_factor')}5)`);
		expect(Math.max(...evaluateAudit(plan).largestDifference)).toBeLessThan(1e-6);
	});

	it('says so on the About sheet', () => {
		expect(unescape(about)).toContain("× the full allocation's factor (the registered use), then × its own demand factor");
		expect(about).toContain('and the full allocation’s factor on their demand, as the run fitted it');
		expect(unescape(about)).not.toContain("is its month's demand × its demand factor");
	});
});

describe('river abstractions beside the dam', async () => {
	// The fixture's farm with a works on its own river pump (model.md §2.7j) and a town on the dam.
	const input = structuredClone(fx.input);
	const object = (over: object) => ({ nodeId: fx.nodeId, category: 'industrial', sizing: 'monthly', monthlyM3Day: Array(12).fill(40), count: null, litresPerUnitDay: null, lossPct: 0, monthlyFactor: null, returnPct: 0, priority: 'shared', destination: 'internal', enabled: true, waterSource: null, ...over });
	input.model.demandObjects = [
		...(input.model.demandObjects ?? []).filter((o) => o.nodeId !== fx.nodeId),
		object({ id: 'audit-a', name: 'Town', category: 'municipal', returnPct: 0.6, priority: 'first' }),
		object({ id: 'audit-b', name: '=Works', returnPct: 0.1, waterSource: 'river', riverPumpM3Day: 25 })
	] as typeof input.model.demandObjects;
	const out = runModel(input);
	const planned = farmAuditPlan(auditRunOf(input, out, fx.nodeId), fx.nodeId);
	if (!('plan' in planned)) throw new Error(`unsupported: ${planned.unsupported.join(', ')}`);
	const plan = planned.plan;
	const bytes = await buildAuditWorkbook({ plan, run: { label: 'Baseline', engineVersion: '9.9.9' } });
	const [about, params, audit, model] = await Promise.all([2, 3, 4, 5].map((i) => text(bytes, `xl/worksheets/sheet${i}.xml`)));
	const { letter, differenceLetter } = auditLayout(plan);
	const L = (key: string) => letter.get(key)!;
	const paramCell = (id: string) => `${SHEETS.params}!$B$${plan.params.findIndex((p) => p.id === id) + 2}`;
	const stored = (key: string) => out.series.find((s) => s.nodeId === fx.nodeId && s.key === key)!.values;

	it('writes the take as a formula within its pump, compared with the model’s, and G, T and U from it', () => {
		expect(stored('river_take@audit-b').some((v) => (v ?? 0) > 0)).toBe(true);
		const wants = `MAX(0,MIN(${L('object_demand@audit-b')}5,${paramCell('river_take_1_pump')}))`;
		const level = plan.columns.find((c) => /^river_level_\d+_wants$/.test(c.key))!.key.replace(/_wants$/, '');
		expect(formulaOf(audit, `${L(`${level}_wants`)}5`)).toBe(wants);
		expect(formulaOf(audit, `${L(`${level}_takes`)}5`)).toBe(`MIN(${L(`${level}_wants`)}5,${L('river_free')}5)`);
		expect(formulaOf(audit, `${L('river_take@audit-b')}5`)).toBe(`IF(${L(`${level}_takes`)}5<${L(`${level}_wants`)}5,${wants}*(${L(`${level}_takes`)}5/${L(`${level}_wants`)}5),${wants})`);
		expect(formulaOf(audit, `${L('object_supplied@audit-b')}5`)).toBe(`${L('river_take@audit-b')}5`);
		expect(formulaOf(audit, `${L('supplied')}5`)).toBe(`${L('dam_side_supplied')}5+${L('river_take@audit-b')}5`);
		expect(formulaOf(audit, `${L('outflow')}5`)).toBe(`MAX(0,${L('river_flow_past')}5-${L('river_taken')}5)+${L('return_flow')}5`);
		const { values, largestDifference } = evaluateAudit(plan);
		expect(Math.max(...largestDifference)).toBeLessThan(1e-6);
		expect(valueOf(audit, `${L('river_take@audit-b')}5`)).toBe(values.get('river_take@audit-b')![3]);
		expect(valueOf(model, `${L('river_take@audit-b')}5`)).toBe(stored('river_take@audit-b')[3]);
		// The working columns are blank on the Model sheet and left out of the difference; the take is in it.
		expect(cellXml(model, `${L('dam_side_supplied')}5`)).toBeNull();
		expect(formulaOf(audit, `${differenceLetter}5`)).toContain(`${SHEETS.model}!${L('river_take@audit-b')}5`);
		expect(formulaOf(audit, `${differenceLetter}5`)).not.toContain(`${SHEETS.model}!${L('river_free')}5`);
	});

	it('names the pump on the Parameters sheet, defused, and explains the abstractions on the About sheet', async () => {
		const labels = [...params.matchAll(/<c r="A\d+"[^>]*><v>(.*?)<\/v><\/c>/g)].map((m) => unescape(m[1]!));
		expect(labels.some((l) => l.includes('River abstraction "=Works": pump capacity'))).toBe(true);
		expect(labels.some((l) => l.startsWith('='))).toBe(false);
		const plain = unescape(about);
		expect(plain).toContain('A demand with a river abstraction of its own (the crops, or a demand object) is not asked of the dam side');
		expect(plain).toContain('Of the demands that draw on the dam, what the dam side supplies is shared by supply level');
		expect(plain).toContain('which demands have a river abstraction and whether its pump has a capacity');
		expect(unescape((await text(await buildAuditWorkbook({ plan: fx.plan, run: { label: 'Baseline', engineVersion: '9.9.9' } }), 'xl/worksheets/sheet2.xml')))).not.toContain('River abstractions');
		expect(plain).not.toContain('An abstraction with a pool');
	});

	it('carries a pool’s storage from the row above, starting full, and explains pools on the About sheet', async () => {
		const pooled = structuredClone(input);
		Object.assign(pooled.model.demandObjects!.find((o) => o.id === 'audit-b')!, { riverPoolM3: 300 });
		const ran = runModel(pooled);
		const r = farmAuditPlan(auditRunOf(pooled, ran, fx.nodeId), fx.nodeId);
		if (!('plan' in r)) throw new Error(`unsupported: ${r.unsupported.join(', ')}`);
		const file = await buildAuditWorkbook({ plan: r.plan, run: { label: 'Baseline', engineVersion: '9.9.9' } });
		const [aboutPool, auditPool, modelPool] = await Promise.all([2, 4, 5].map((i) => text(file, `xl/worksheets/sheet${i}.xml`)));
		const at = (key: string) => auditLayout(r.plan).letter.get(key)!;
		const start = `${SHEETS.params}!$B$${r.plan.params.findIndex((p) => p.id === 'river_take_1_pool_start') + 2}`;
		expect(formulaOf(auditPool!, `${at('river_take_1_held')}2`)).toBe(`MAX(0,${start}-${at('river_take_1_drawn')}2)`);
		expect(formulaOf(auditPool!, `${at('river_take_1_held')}5`)).toBe(`MAX(0,${at('river_pool@audit-b')}4-${at('river_take_1_drawn')}5)`);
		expect(formulaOf(auditPool!, `${at('river_pool@audit-b')}5`)).toBe(`${at('river_take_1_held')}5+${at('river_take_1_refill')}5`);
		expect(valueOf(modelPool!, `${at('river_pool@audit-b')}5`)).toBe(ran.series.find((s) => s.nodeId === fx.nodeId && s.key === 'river_pool@audit-b')!.values[3]);
		expect(Math.max(...evaluateAudit(r.plan).largestDifference)).toBeLessThan(1e-6);
		const plain = unescape(aboutPool!);
		expect(plain).toContain('An abstraction with a pool draws what the flow left it short of from its pool');
		expect(plain).toContain('whether its pump has a capacity or a pool');
		expect(plain).toContain("(the dam's storage and the river abstractions’ pools carry from day to day; day one starts from the storage parameters)");
	});
});

describe('names', () => {
	it('defuse a unit or run named like a formula', async () => {
		const plan = { ...fx.plan, name: '=HYPERLINK("x")' };
		const about = await text(await buildAuditWorkbook({ plan, run: { label: '+run', engineVersion: '1' } }), 'xl/worksheets/sheet2.xml');
		expect(about).toContain('Audit workbook: =HYPERLINK');
		expect(about).toContain('&apos;+run');
		expect(columnHeader({ key: 'x', letter: null, label: '=1+1', unit: '', expr: 0 })).toBe("'=1+1");
	});

	it('make a file name from the run and the unit', () => {
		expect(auditFilename('Baseline 2026/27', 'Upper farm: dam')).toBe('baseline_2026_27_upper_farm_dam_audit.xlsx');
		expect(auditFilename('***', '')).toBe('x_x_audit.xlsx');
	});
});
