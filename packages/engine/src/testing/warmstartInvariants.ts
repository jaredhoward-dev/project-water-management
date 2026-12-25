// Capture and resume (engine ≥ 1.1.0, ../warmstart, docs/model.md §2.16)
// as checks on any input: capturing leaves the run as it was, and a run
// resumed from the snapshot is the same days of the uninterrupted run, every
// series to the bit, in the same order, and every Reserve month it assesses
// is the uninterrupted run's month to the bit (base flow included, engine ≥
// 1.6.0).
import { fromEpochDay, toEpochDay } from '../calendar';
import type { ModelInput, ModelOutput } from '../project';
import { runModelCapturing, runModelFrom, runModelWithoutChecks } from '../run';

/** A float64's bits as 16 hex digits (sign, exponent, mantissa), so a last-bit difference and −0 against 0 show. */
export function float64Bits(v: number): string {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, v);
	return `0x${view.getUint32(0).toString(16).padStart(8, '0')}${view.getUint32(4).toString(16).padStart(8, '0')}`;
}

/** A value for a failure message: a number with its float64 bits (−0 written as -0), anything else as JSON. */
export function showValue(v: unknown): string {
	if (typeof v === 'number') return `${Object.is(v, -0) ? '-0' : String(v)} [${float64Bits(v)}]`;
	if (v === undefined) return 'undefined';
	const text = JSON.stringify(v) ?? String(v);
	return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

type Output = Pick<ModelOutput, 'series' | 'days' | 'endDate'>;
const seriesName = (s: { nodeId: string | null; key: string }) => `${s.nodeId ?? '(catchment)'}/${s.key}`;
/** The date of run day `i` of a run of `days` days ending on `endDate`. */
const dateOfDay = (o: Pick<ModelOutput, 'days' | 'endDate'>, i: number) => fromEpochDay(toEpochDay(o.endDate) - (o.days - 1) + i);

/**
 * The first place two plain values differ, as `path: a vs b` (numbers with
 * their bits): arrays by index, objects key by key in `a`'s order, leaves by
 * Object.is. A key whose value is undefined counts as absent, and the keys'
 * order counts, as both do in JSON. Null when nothing differs.
 */
export function firstValueDifference(a: unknown, b: unknown, path: string): string | null {
	if (Object.is(a, b)) return null;
	const plain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) return `${path}: ${a.length} items vs ${b.length}`;
		for (let i = 0; i < a.length; i++) {
			const d = firstValueDifference(a[i], b[i], `${path}[${i}]`);
			if (d) return d;
		}
		return null;
	}
	if (plain(a) && plain(b)) {
		const keys = (o: Record<string, unknown>) => Object.keys(o).filter((k) => o[k] !== undefined);
		const ka = keys(a);
		const kb = keys(b);
		for (const k of ka) {
			if (!kb.includes(k)) return `${path}.${k}: ${showValue(a[k])} vs absent`;
			const d = firstValueDifference(a[k], b[k], `${path}.${k}`);
			if (d) return d;
		}
		for (const k of kb) if (!ka.includes(k)) return `${path}.${k}: absent vs ${showValue(b[k])}`;
		if (ka.join('\n') !== kb.join('\n')) return `${path}: same keys in another order, [${ka.join(', ')}] vs [${kb.join(', ')}]`;
		return null;
	}
	return `${path}: ${showValue(a)} vs ${showValue(b)}`;
}

/**
 * Where two runs of the same input differ (issue #973), null when they don't:
 * the first series (node id and key) with the first day (index and date) and
 * both values with their bits, else the first summary or other field by its
 * path. `a` is the run under test, `b` the reference.
 */
export function outputDifference(a: ModelOutput, b: ModelOutput): string | null {
	const names = (o: Pick<ModelOutput, 'series'>) => o.series.map(seriesName).join(', ');
	if (names(a) !== names(b)) return `series differ: [${names(a)}] vs [${names(b)}]`;
	for (const [j, s] of a.series.entries()) {
		const r = b.series[j]!;
		if (s.values.length !== r.values.length) return `series ${seriesName(s)}: ${s.values.length} days vs ${r.values.length}`;
		for (let i = 0; i < s.values.length; i++) {
			if (!Object.is(s.values[i], r.values[i])) return `series ${seriesName(s)} on day ${i} (${dateOfDay(b, i)}): ${showValue(s.values[i])} vs ${showValue(r.values[i])}`;
		}
		const { values: _s, ...meta } = s;
		const { values: _r, ...refMeta } = r;
		const d = firstValueDifference(meta, refMeta, `series ${seriesName(s)}`);
		if (d) return d;
	}
	const { series: _a, ...restA } = a;
	const { series: _b, ...restB } = b;
	return firstValueDifference(restA, restB, 'output');
}

/** Where `tail` (resumed at run day `k` of `full`) differs from `full`'s days k …; null when it doesn't. */
export function tailDifference(full: Output, tail: Output, k: number): string | null {
	if (tail.days !== full.days - k) return `the resumed run has ${tail.days} days, not ${full.days - k}`;
	if (tail.endDate !== full.endDate) return `the resumed run ends ${tail.endDate}, not ${full.endDate}`;
	const names = (o: Pick<ModelOutput, 'series'>) => o.series.map((x) => `${x.nodeId ?? ''}/${x.key}`).join(', ');
	if (names(tail) !== names(full)) return `series differ: [${names(tail)}] vs [${names(full)}]`;
	for (const [j, s] of full.series.entries()) {
		const t = tail.series[j]!;
		if (t.label !== s.label || t.unit !== s.unit) return `${s.nodeId}/${s.key}: label or unit differs`;
		for (let i = 0; i < t.values.length; i++) {
			if (!Object.is(t.values[i], s.values[k + i])) {
				return `${s.nodeId}/${s.key} on ${i} days after the snapshot (run day ${k + i}, ${dateOfDay(full, k + i)}): ${showValue(t.values[i])} vs ${showValue(s.values[k + i])}`;
			}
		}
	}
	return null;
}

/**
 * Where a Reserve month of `tail` (a resumed run) differs from the same
 * site's same month in `full`, every field to the bit (base flow included,
 * engine ≥ 1.6.0); null when none does. A resumed run assesses the month it
 * starts inside (from the snapshot's carry) and every later complete one.
 */
export function reserveMonthsDifference(full: Pick<ModelOutput, 'summary'>, tail: Pick<ModelOutput, 'summary'>): string | null {
	const sites = tail.summary.ewrAssurance ?? [];
	if (sites.length !== (full.summary.ewrAssurance ?? []).length) return `the resumed run assesses ${sites.length} Reserve sites, not ${full.summary.ewrAssurance?.length ?? 0}`;
	for (const [i, site] of sites.entries()) {
		const whole = full.summary.ewrAssurance![i]!;
		if (site.nodeId !== whole.nodeId || site.lowFlowMeasure !== whole.lowFlowMeasure) return `Reserve site ${i} differs`;
		for (const m of site.months) {
			const w = whole.months.find((x) => x.year === m.year && x.month === m.month);
			if (!w) return `Reserve site ${site.nodeId ?? 'outlet'}: ${m.year}-${m.month} is not a month of the uninterrupted run`;
			const keys = new Set([...Object.keys(m), ...Object.keys(w)]) as Set<keyof typeof m>;
			for (const k of keys) if (!Object.is(m[k], w[k])) return `Reserve site ${site.nodeId ?? 'outlet'} ${m.year}-${m.month} ${k}: ${String(m[k])} vs ${String(w[k])}`;
		}
	}
	return null;
}

/**
 * Capture `input`'s state at the start of run day `k` (0 … days) and resume
 * from the snapshot after a JSON round trip: null when the capture run is
 * runModelWithoutChecks' to the bit and the resumed run is its tail (every
 * series, and every Reserve month it assesses).
 * `full` is runModelWithoutChecks(input), when already run.
 */
export function checkResume(input: ModelInput, k: number, full: ModelOutput = runModelWithoutChecks(input)): string | null {
	const at = fromEpochDay(toEpochDay(full.startDate) + k);
	const { output, snapshot } = runModelCapturing(input, at);
	if (JSON.stringify(output) !== JSON.stringify(full)) {
		// Which run is the odd one out (issue #973): a third run of the same input, compared with both.
		const third = JSON.stringify(runModelWithoutChecks(input));
		const odd = third === JSON.stringify(full) ? 'a third run matches the uninterrupted run' : third === JSON.stringify(output) ? 'a third run matches the capture run' : 'a third run matches neither';
		return `capturing at ${at} changed the run: ${outputDifference(output, full) ?? 'the JSON differs but no value does'} (capture run vs uninterrupted run; ${odd})`;
	}
	const stored = JSON.parse(JSON.stringify(snapshot)) as typeof snapshot;
	if (k === full.days) return null;
	const tail = runModelFrom(stored, input);
	const d = tailDifference(full, tail, k) ?? reserveMonthsDifference(full, tail);
	return d && `resumed at ${at}: ${d}`;
}
