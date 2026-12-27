// The Excel audit workbook for one farm of a run (issue #68): its daily water
// balance as live Excel formulas over the farm's inputs, beside the model's
// own numbers and a column with the largest difference each day, so Excel
// (or LibreOffice, or Google Sheets) recomputes the model independently.
// The engine decides the columns and formulas (verify/audit.ts
// farmAuditPlan); this lays them out and writes them with the run export's
// writer (../export/writer.ts). Pure (no I/O): ./collect.ts fetches.
//
// Sheets: the disclaimer; About (the run, how to read the file, the largest
// difference over the run as a formula); Parameters (the farm's fixed
// inputs, one cell each, that the formulas refer to); Audit (date, inputs as
// values, formula columns, the difference column); Model (the same columns
// with the run's stored numbers).
import { auditFormula, evaluateAudit, isCompared, isFormula, type AuditColumn, type FarmAuditPlan } from '@water-management/engine';
import { DATE_FORMAT, numberFormat } from '../export/formats';
import { defuse } from '../export/names';
import { readFirstRows, rowCells } from '../export/workbook';
import { colName, XlsxWorkbook, type XlsxCell, type XlsxDailyColumn } from '../export/writer';

export interface AuditWorkbookInput {
	plan: FarmAuditPlan;
	/** The run as GET …/runs/:runId names it. */
	run: { label: string; engineVersion: string };
	/** The site's address, for the disclaimer's Terms URL; '' leaves the path. */
	site?: string;
}

/** Excel's serial for 1970-01-01 (the 1900 date system). */
const EPOCH_SERIAL = 25569;
export const SHEETS = { first: 'Read this first', about: 'About', params: 'Parameters', audit: 'Audit', model: 'Model' } as const;
/** The Audit sheet's last column: on each day, the largest |formula − model| over the formula columns. */
export const DIFFERENCE_HEADER = 'Largest |Excel − model| over the formula columns';

/** A column's header, as the daily CSV writes a farm column: label [letter] (unit); a column taken from the run as given says so. */
export function columnHeader(c: AuditColumn): string {
	return defuse(`${isFormula(c) ? '' : 'From the run: '}${c.label}${c.letter ? ` [${c.letter}]` : ''}${c.unit ? ` (${c.unit})` : ''}`);
}

/** Where each thing sits: a column's letter on Audit and Model (A is the date), a parameter's cell. */
export function auditLayout(plan: FarmAuditPlan) {
	const letter = new Map(plan.columns.map((c, i) => [c.key, colName(i + 1)]));
	const paramRow = new Map(plan.params.map((p, i) => [p.id, i + 2]));
	const paramRef = (id: string) => {
		const r = paramRow.get(id);
		if (r === undefined) throw new Error(`audit: no parameter ${id}`);
		return `${SHEETS.params}!$B$${r}`;
	};
	return { letter, paramRef, differenceLetter: colName(plan.columns.length + 1), lastRow: plan.days + 1 };
}

const ROW = '\u0000';
const ROW_ABOVE = '\u0001';

/**
 * Each formula column's formula as a function of its sheet row: row 2 (the
 * first day) takes the row above from its starting parameter, every later
 * row from the row above.
 */
export function formulaColumns(plan: FarmAuditPlan): Map<string, (row: number) => string> {
	const { letter, paramRef } = auditLayout(plan);
	const out = new Map<string, (row: number) => string>();
	for (const c of plan.columns) {
		if (!isFormula(c)) continue;
		const text = (first: boolean) =>
			auditFormula(
				c.expr,
				(key, prev) => {
					const l = letter.get(key);
					if (!l) throw new Error(`audit: no column ${key}`);
					if (!prev) return `${l}${ROW}`;
					if (first) return paramRef(plan.initial[key] ?? '');
					return `${l}${ROW_ABOVE}`;
				},
				paramRef
			);
		const first = text(true);
		const rest = text(false);
		out.set(c.key, (row) => (row === 2 ? first : rest).replaceAll(ROW, String(row)).replaceAll(ROW_ABOVE, String(row - 1)));
	}
	return out;
}

/** The difference column's formula on `row`: MAX over the formula columns the run stores of ABS(Audit − Model). */
export function differenceFormula(plan: FarmAuditPlan, row: number): string {
	const { letter } = auditLayout(plan);
	const terms = plan.columns.filter(isCompared).map((c) => `ABS(${letter.get(c.key)}${row}-${SHEETS.model}!${letter.get(c.key)}${row})`);
	return `MAX(${terms.join(',')})`;
}

/** The About sheet's rows; the largest difference over the run is a formula. */
function aboutRows(input: AuditWorkbookInput, largest: number): (XlsxCell | undefined)[][] {
	const { plan, run } = input;
	const { differenceLetter, lastRow } = auditLayout(plan);
	const end = new Date(Date.parse(`${plan.startDate}T00:00:00Z`) + (plan.days - 1) * 86_400_000).toISOString().slice(0, 10);
	const inputs = plan.columns.filter((c) => !isFormula(c));
	const firstFormula = plan.columns.findIndex(isFormula);
	// A dam with a release rule: the release is a formula; the month's amount it reads is an input, when the rule has amounts.
	const release = plan.columns.some((c) => c.key === 'dam_release');
	const releaseAmount = plan.columns.some((c) => c.key === 'release_amount');
	// A river pump: what it takes is a formula; under the trigger rule its switch is a working column the run stores no series for.
	const pump = plan.columns.some((c) => c.key === 'river_abstraction');
	// Working columns: formulas the run stores no series for (the trigger rule's switch, each borehole's pumping and
	// its water year's total, the demand left for the dam, what the dam supplied, the stream depletion's steps).
	const working = plan.columns.filter((c) => isFormula(c) && !isCompared(c));
	const workingLetters = working.map((c) => colName(plan.columns.indexOf(c) + 1)).join(', ');
	// Boreholes: a working column each, in the supply order; their annual caps restart on the calendar input's 1 October.
	const boreholes = plan.columns.some((c) => c.key === 'groundwater_used');
	const yearStart = plan.columns.some((c) => c.key === 'water_year_start');
	// River off-takes: what arrives, what is taken from the flow leaving the unit and what seeps back below it are
	// inputs (settled between units); what the unit does with the water that arrives is formulas.
	const has = (key: string) => plan.columns.some((c) => c.key === key);
	const offtakeIn = has('offtake_in');
	const offtakeOut = has('offtake_out');
	const offtakeBack = has('offtake_loss_return');
	const offtakeInputs = [offtakeIn ? 'what river off-takes deliver into the unit' : '', offtakeOut ? 'what they take from the flow leaving it' : '', offtakeBack ? 'their conveyance losses seeping back to the river below it' : ''].filter(Boolean);
	// Demand objects: each one's month's demand, demand factor and schedule are inputs (from the run's model); its
	// demand, the supply shared by level and the return flow by each part's own share are formulas.
	const objects = has('crops_supplied');
	// Under a full allocation's demand factor (an input column of its own on a farm with objects): the object's
	// scaled demand comes first, and its demand factor and floor act on that.
	const allocated = objects && has('allocation_demand_factor');
	const scheduled = plan.columns.some((c) => /^object_\d+_schedule$/.test(c.key));
	// River abstractions beside the dam: the dam side is asked for the demands that draw on the dam only, and each
	// abstraction takes from the flow past the dam, by supply level, within its pump.
	const river = has('river_flow_past');
	const pools = has('river_pool_room');
	const s = (v: string): XlsxCell => ({ t: 's', v });
	return [
		[s(defuse(`Audit workbook: ${plan.name}`))],
		[s('Run'), s(defuse(run.label))],
		[s('Engine version'), s(run.engineVersion)],
		[s('Period'), s(`${plan.startDate} to ${end} (${plan.days} days)`)],
		[],
		[
			s('Largest |Excel − model| over the run (m³, m³/day or m²)'),
			{ t: 'f', f: `MAX(${SHEETS.audit}!${differenceLetter}2:${differenceLetter}${lastRow})`, v: largest, z: '0.00E+00' }
		],
		[],
		[s('What this is'), s(`The ${SHEETS.audit} sheet recomputes this unit's daily water balance with live formulas, so this spreadsheet checks the model's arithmetic on its own.`)],
		[s('Inputs'), s(`Columns B to ${colName(inputs.length)} of ${SHEETS.audit} are inputs taken from the run as given, not recomputed here: rain, the open-water evaporation depth, the demand side (gross demand, the effective rain used, the demand factor) and what arrives from the rest of the network (H, I, J and the EWR Z)${releaseAmount ? ', and the dam release rule’s amount for the month, as the model has it' : ''}${offtakeInputs.length ? `, and ${offtakeInputs.join(', ')} (settled between the units, as the transfer J is)` : ''}${yearStart ? ', and a calendar column marking 1 October, when the boreholes’ annual caps start again' : ''}${objects ? ', and for each demand object its month’s demand, its demand factor and its schedule’s factor when it has one, as the model has them' : ''}${allocated ? ', and the full allocation’s factor on their demand, as the run fitted it' : ''}. The model checks those in its own verification.`)],
		[
			s('Formulas'),
			s(`Columns ${colName(firstFormula + 1)} to ${colName(plan.columns.length)} are formulas over the inputs, the ${SHEETS.params} sheet and the row above (the dam's storage${pools ? ' and the river abstractions’ pools carry' : ' carries'} from day to day; day one starts from the storage parameter${pools ? 's' : ''}).`)
		],
		...(offtakeIn || offtakeOut || offtakeBack
			? [
					[
						s('River off-takes'),
						s(
							[
								offtakeIn
									? `Water a river off-take delivers into the unit meets its demand first: MIN(what arrived, D). ${has('offtake_passed') && plan.columns.find((c) => c.key === 'offtake_to_dam')?.expr === 0 ? 'What is left flows on with the outflow (its rules don’t top up the dam).' : 'What is left goes into the dam before the release and the irrigation (its rules top up the dam); a full dam spills it.'} The unit’s own sources (the dam${pump ? ', the river pump' : ''}${boreholes ? ', the boreholes' : ''}) are asked for the demand left, and G is the off-take water used plus what they gave.`
									: '',
								offtakeOut ? 'What the off-takes from this unit take leaves the flow leaving it after the unit’s own use, never below nothing.' : '',
								offtakeBack ? 'Canal seepage coming back below this unit joins its outflow after that.' : '',
								'How much each off-take takes is decided between the units (the flow at its source, its capacity, what its destination needs), so those volumes are inputs here; the model checks them in its own verification.'
							]
								.filter(Boolean)
								.join(' ')
						)
					]
				]
			: []),
		...(objects
			? [
					[
						s('Demand objects'),
						s(
							`${
								allocated
									? `Each demand object's demand is its month's demand${scheduled ? ' × its schedule’s factor' : ''} × the full allocation's factor (the registered use), then × its own demand factor${has('basic_needs') ? '; a demand factor below 1 never takes a domestic or municipal object below its basic-needs floor (or its demand at the full allocation without the demand factor, when that is less)' : ''}`
									: `Each demand object's demand is its month's demand × its demand factor${scheduled ? ' × its schedule’s factor' : ''}${has('basic_needs') ? '; a factor below 1 never takes a domestic or municipal object below its basic-needs floor (or its demand without the factor, when that is less)' : ''}`
							}. The unit's demand D is the crops' abstraction demand (F ÷ e) plus the objects'. ${river ? 'Of the demands that draw on the dam, what the dam side supplies' : 'What the unit is supplied, G,'} is shared by supply level, level 1 first: a level gets what is left up to what it asks, and when that is short each of its members gets the same share of its demand. The crops are a member of one level. The return flow T is r × the crops' part plus each object's own return share × its part. Each level's members are named in its column header; the return shares${has('basic_needs') ? ' and floors' : ''} are on the ${SHEETS.params} sheet.`
						)
					]
				]
			: []),
		...(river
			? [
					[
						s('River abstractions'),
						s(
							`A demand with a river abstraction of its own (the crops, or a demand object) is not asked of the dam side: the dam${pump ? ', the unit’s river pump' : ''}${boreholes ? ', the boreholes' : ''}${offtakeIn ? ', the off-take water' : ''} supply only the demands that draw on the dam (the working columns Demand on the dam side and Supplied by the dam side stand where D and G do on a unit without one). After the dam side, the abstractions take from the flow past the dam: its spill, the flow below it${pump ? ' the unit’s pump left' : ''}, the returned seepage${release ? ', the release' : ''}${offtakeIn ? ', off-take water flowing on' : ''}, before any return flow${/pass-inflow/.test(plan.columns.find((c) => c.key === 'river_free')?.label ?? '') ? ', above what the pass-inflow release keeps in the river' : ''}. By supply level, level 1 first: each abstraction wants its demand, at most its pump's capacity (on the ${SHEETS.params} sheet when it has one); the level takes what it wants up to the flow left, and when that is short each of its abstractions gets the same share of what it wants. What a river-sourced demand is supplied is what its abstraction took; G is the dam side's supply plus the takes; the return flow gains each take's own return share; the outflow is the flow past the dam less what they took, plus the return flow. Three working columns per supply level (what it wants, what it takes, the flow left) and the two for the flow carry this; the model stores no numbers for them.${pools ? ` An abstraction with a pool draws what the flow left it short of from its pool (at most what the pool held at the end of the day before, and within its pump); after the last level the pools refill from the flow left, each the same share of its room, up to its capacity. The pools start full, hold water only (no rain, evaporation or seepage), and what they refill leaves the river with the takes. Each pool's storage is a formula carried from the row above and compared with the model's; what is drawn, left and refilled are working columns.` : ''}`
						)
					]
				]
			: []),
		...(boreholes
			? [
					[
						s('Boreholes'),
						s(
							`Each borehole has its own column for what it pumps that day, in the model's supply order: primary boreholes to the crop first, then those that pump into the dam, the dam${pump ? ' and the river pump' : ''}, then supplemental and emergency boreholes for what is left. Each pumps at most its capacity${yearStart ? ' and what its annual cap leaves, counted from 1 October in the column beside it' : ''}. The share of the pumping that the river loses enters a lag store; what falls due each day is taken from the flow leaving the unit [Dep], and what the river can't give stays owed [Dd]. Capacities, caps, levels and shares are on the ${SHEETS.params} sheet.`
						)
					]
				]
			: []),
		[s('Model'), s(`The ${SHEETS.model} sheet holds the model's own numbers in the same columns. The last column of ${SHEETS.audit} is each day's largest difference: float noise, far below a litre, when the two agree.${working.length === 1 ? ` Column ${workingLetters} (${working[0]!.key === 'on_river' ? 'on the river today, 1 or 0' : 'a step of the working'}) is a working column the model stores no numbers for: it is blank on ${SHEETS.model} and left out of the difference.` : working.length ? ` Columns ${workingLetters} are working columns the model stores no numbers for (steps the model takes inside a day, such as each borehole's pumping): they are blank on ${SHEETS.model} and left out of the difference, and the columns computed from them are compared.` : ''} Excel sets a difference within about 1e-15 of zero to exactly 0, so it can read 0 where the model's own check shows 1e-12: the two agree.`)],
		[s('Letters'), s('Letters in brackets are the Water Balance Tool workbook’s FarmTemplate columns (docs/model.md §2.7).')],
		[
			s('Editing'),
			s(
				`Change a parameter or an input and every later day recomputes. A few formulas were shaped by the parameters when the file was written (the evaporation limit when b > 1, the seepage split, the diversion cap${release ? ', the dam’s release rule and its outlet' : ''}${pump ? ', the supply rule and whether its river pump has a capacity' : ''}${boreholes ? ', each borehole’s mode, where it pumps to and whether it has an annual cap' : ''}${objects ? ', each demand object’s supply level and whether it has a schedule or a floor' : ''}${river ? ', which demands have a river abstraction and whether its pump has a capacity' : ''}${pools ? ' or a pool' : ''}), so a structural change is a new export.`
			)
		]
	];
}

/** A working column on the Model sheet: the run stores no series for it, so its cells are blank there. */
const WORKING_ONLY: ArrayLike<number | null> = { length: 0 };

/** The workbook as .xlsx bytes. */
export async function buildAuditWorkbook(input: AuditWorkbookInput): Promise<Uint8Array<ArrayBuffer>> {
	const { plan } = input;
	const { values, largestDifference } = evaluateAudit(plan);
	const formulas = formulaColumns(plan);
	const book = new XlsxWorkbook();

	const first = rowCells(readFirstRows(input.site));
	book.addRows(SHEETS.first, first.cells, first.lastCol, [120]);
	const worst = largestDifference.reduce((a, b) => Math.max(a, b), 0);
	book.addRows(SHEETS.about, aboutRows(input, worst), 1, [44, 120]);
	const params: (XlsxCell | undefined)[][] = [
		[{ t: 's', v: 'Parameter' }, { t: 's', v: 'Value' }, { t: 's', v: 'Unit' }],
		...plan.params.map((p): XlsxCell[] => [{ t: 's', v: defuse(p.label) }, { t: 'n', v: p.value }, { t: 's', v: p.unit ?? '' }])
	];
	book.addRows(SHEETS.params, params, 2, [60, 16, 10]);

	const day0 = Date.parse(`${plan.startDate}T00:00:00Z`) / 86_400_000 + EPOCH_SERIAL;
	const header = ['date', ...plan.columns.map(columnHeader)];
	const widths = [11, ...plan.columns.map(() => 14)];
	const audit: XlsxDailyColumn[] = plan.columns.map((c) => ({
		format: numberFormat(c.unit),
		values: isFormula(c) ? values.get(c.key)! : c.values!,
		...(isFormula(c) ? { formula: formulas.get(c.key)! } : {})
	}));
	audit.push({ format: '0.00E+00', values: largestDifference, formula: (row) => differenceFormula(plan, row) });
	book.addDaily(SHEETS.audit, [...header, DIFFERENCE_HEADER], DATE_FORMAT, day0, audit, [...widths, 18]);
	const model: XlsxDailyColumn[] = plan.columns.map((c) => ({ format: numberFormat(c.unit), values: isCompared(c) ? c.model : isFormula(c) ? WORKING_ONLY : c.values! }));
	book.addDaily(SHEETS.model, header, DATE_FORMAT, day0, model, widths);
	return book.bytes();
}

/** The file name: `<run>_<unit>_audit.xlsx`, each name lower-cased and reduced to letters, digits, `-` and `_` (as the server's export names). */
export function auditFilename(runLabel: string, unitName: string): string {
	const slug = (s: string) =>
		s
			.normalize('NFKD')
			.replace(/[^\w-]+/g, '_')
			.replace(/^_+|_+$/g, '')
			.slice(0, 60)
			.toLowerCase() || 'x';
	return `${slug(runLabel)}_${slug(unitName)}_audit.xlsx`;
}
