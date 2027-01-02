// A project document whose settings hold a rain-source period a save refuses
// (docs/api.md § Projects, "Import a project file"). A project saved before a
// rule was added keeps such a period, and its runs drop it with a warning
// (engine rainSourcePeriods.ts resolveRainSource); its download must still
// import. So the import does what a run does with settings.rainSource: leaves
// the period out, keeps the others, and names it in the import report with
// the period as the file had it. The save itself (SettingsPatch) stays strict.
//
// A fit record's forcing is different: no run reads it, it records what the
// fit ran on, so its list is kept word for word and the report says so. It
// skips the schema's rules, so each period must still have a period's shape
// (KeptPeriod), and import.ts holds the settings to their size with it back in.
//
// Only a list whose every entry can be named (an object with two real dates)
// is treated so; anything else is a malformed document, left as it is for the
// schema to refuse.
//
// Reached from lambda.ts through the routes: never import dotenv here.
import { rainSourceError, resolveRainSource } from '@water-management/engine';
import { isIsoDate } from '@water-management/engine/calendar';
import { z } from 'zod';
import { IMPORT_REPORT_LIMITS, IMPORT_REPORT_MAX_BYTES, ImportReportNote } from './importReport.js';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export const PERIOD_LEFT_OUT = 'rain-source-period-left-out';
export const FIT_PERIOD_KEPT = 'fit-record-rain-source-kept';

const word = z.string().max(500).refine((s) => !s.includes('\0'));
const Era = z.object({ series: word, fromWaterYear: z.number(), toWaterYear: z.number() }).strict();
/** A period's fields and their types (engine RainSourcePeriod), without the rules between them that a stored one may break. */
const KeptPeriod = z
	.object({
		start: word,
		end: word,
		series: word,
		factors: z.union([z.literal('fit'), z.array(z.number()).max(12)]),
		provenance: z.object({ source: word, fittedFrom: word, fittedTo: word, method: word }).strict().optional(),
		fitReference: Era.optional(),
		fallback: Era.optional(),
		gaugeInChirps: z.boolean().optional(),
		quantileMap: z.object({ fromWaterYear: z.number(), toWaterYear: z.number(), wetDayMm: z.number() }).strict().optional(),
		reason: word
	})
	.strict();

/** Put the fit records' own lists back into the parsed settings. */
type Restore = (settings: Json) => void;

export interface RainSourceImport {
	/** The document to validate: the one given, or a copy without the periods. Never changes the one given. */
	raw: unknown;
	/** What was left out or kept as it was, for the import report; empty = nothing. */
	notes: ImportReportNote[];
	restore: Restore;
}

/** A list the schema refuses only for its periods: each one an object with real start and end dates, no more than a save takes. */
function namedPeriods(list: unknown): list is Json[] {
	if (!Array.isArray(list) || rainSourceError(list) === null) return false;
	return list.every((p) => isObj(p) && isIsoDate(p.start) && isIsoDate(p.end)) && !resolveWarnings(list).some((w) => w.startsWith('rain source lists'));
}

function resolveWarnings(list: unknown[]): string[] {
	const warnings: string[] = [];
	resolveRainSource(list, warnings);
	return warnings;
}

/** The periods a run keeps, as the file has them, and each one it drops with its warning. */
function split(list: Json[]): { kept: Json[]; dropped: { period: Json; why: string }[] } {
	const kept: Json[] = [];
	const dropped: { period: Json; why: string }[] = [];
	for (const period of list) {
		// The run's own verdict on this period after the ones kept so far (an overlap drops the later in the list).
		const [warning] = resolveWarnings([...kept, period]);
		if (warning === undefined) kept.push(period);
		else dropped.push({ period, why: warning.replace(/; ignored$/, '') });
	}
	return { kept, dropped };
}

const clip = (s: string) => (s.length <= IMPORT_REPORT_LIMITS.message ? s : `${s.slice(0, IMPORT_REPORT_LIMITS.message - 1)}…`);

const asGiven = (raw: unknown): RainSourceImport => ({ raw, notes: [], restore: () => undefined });

/** The document with its refused rain-source periods treated as a run treats them. */
export function readRainSource(raw: unknown): RainSourceImport {
	if (!isObj(raw) || !isObj(raw.settings)) return asGiven(raw);
	const settings: Json = { ...raw.settings };
	const notes: unknown[] = [];
	const restores: Restore[] = [];

	if (namedPeriods(settings.rainSource)) {
		const { kept, dropped } = split(settings.rainSource);
		settings.rainSource = kept;
		for (const { period, why } of dropped) {
			notes.push({
				code: PERIOD_LEFT_OUT,
				severity: 'warning',
				message: `Left out of the settings, as a run leaves it out: ${why}. To use the period, add it again with that put right. The file had: ${JSON.stringify(period)}`
			});
		}
	}

	const keepFit = (record: unknown, whose: string, find: (s: Json) => unknown): unknown => {
		if (!isObj(record) || !isObj(record.forcing) || !namedPeriods(record.forcing.rainSource)) return record;
		const list = record.forcing.rainSource;
		// Not a period's shape: a malformed document, for the schema to refuse.
		if (!KeptPeriod.array().safeParse(list).success) return record;
		notes.push({
			code: FIT_PERIOD_KEPT,
			severity: 'warning',
			// Clipped: the record itself still holds every period.
			message: clip(`${whose} records rain-source periods a save now refuses; the record keeps them as the file had them: ${split(list).dropped.map((d) => d.why).join('; ')}`)
		});
		restores.push((s) => {
			const parsed = find(s);
			if (isObj(parsed) && isObj(parsed.forcing)) parsed.forcing.rainSource = structuredClone(list);
		});
		return { ...record, forcing: { ...record.forcing, rainSource: [] } };
	};
	if (settings.fitRecord !== undefined) settings.fitRecord = keepFit(settings.fitRecord, 'The calibration fit', (s) => s.fitRecord);
	if (Array.isArray(settings.calibrationZones)) {
		settings.calibrationZones = settings.calibrationZones.map((z: unknown, i) =>
			isObj(z) ? { ...z, fitRecord: keepFit(z.fitRecord, `The fit of calibration location ${i + 1}`, (s) => (s.calibrationZones as Json[] | undefined)?.[i]?.fitRecord) } : z
		);
	}

	if (!notes.length) return asGiven(raw);
	// Nothing is left out that the report can't hold in full: a period too long for a note leaves the document to the schema's refusal.
	const checked = ImportReportNote.array().safeParse(notes);
	if (!checked.success || Buffer.byteLength(JSON.stringify(checked.data)) > IMPORT_REPORT_MAX_BYTES) return asGiven(raw);
	return { raw: { ...raw, settings }, notes: checked.data, restore: (s) => restores.forEach((f) => f(s)) };
}
