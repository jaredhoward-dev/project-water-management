// What the warm-start checks say when a run differs (issue #973): the first
// series, the day and its date, and both values with their float64 bits.
import { describe, expect, it } from 'vitest';
import { toEpochDay } from '../calendar';
import { testCatchment } from '../outlook/testCatchment';
import type { ModelOutput } from '../project';
import { runModelWithoutChecks } from '../run';
import { checkResume, firstValueDifference, float64Bits, outputDifference, showValue, tailDifference } from './warmstartInvariants';

const input = testCatchment({ end: '2002-09-30' });
const full = runModelWithoutChecks(input);
const copy = (): ModelOutput => structuredClone(full);
const day = (date: string) => toEpochDay(date) - toEpochDay(full.startDate);

describe('float64Bits and showValue', () => {
	it('writes the sign, exponent and mantissa as 16 hex digits', () => {
		expect(float64Bits(0)).toBe('0x0000000000000000');
		expect(float64Bits(-0)).toBe('0x8000000000000000');
		expect(float64Bits(1)).toBe('0x3ff0000000000000');
		expect(float64Bits(0.1 + 0.2)).toBe('0x3fd3333333333334');
		expect(float64Bits(0.3)).toBe('0x3fd3333333333333');
		expect(float64Bits(NaN)).toBe('0x7ff8000000000000');
	});

	it('tells −0 from 0 and two numbers that print alike', () => {
		expect(showValue(-0)).toBe('-0 [0x8000000000000000]');
		expect(showValue(0)).toBe('0 [0x0000000000000000]');
		expect(showValue(0.1 + 0.2)).not.toBe(showValue(0.3));
		expect(showValue(undefined)).toBe('undefined');
		expect(showValue(null)).toBe('null');
		expect(showValue('x')).toBe('"x"');
		expect(showValue('y'.repeat(500)).length).toBeLessThan(130);
	});
});

describe('firstValueDifference', () => {
	it('is null for equal values, an undefined key counting as absent', () => {
		expect(firstValueDifference({ a: [1, { b: NaN }], c: undefined }, { a: [1, { b: NaN }] }, 'x')).toBeNull();
	});

	it('names the path of the first leaf that differs, with both values', () => {
		expect(firstValueDifference({ a: [1, { b: 0 }] }, { a: [1, { b: -0 }] }, 'x')).toBe('x.a[1].b: 0 [0x0000000000000000] vs -0 [0x8000000000000000]');
		expect(firstValueDifference({ a: 1 }, { a: null }, 'x')).toBe('x.a: 1 [0x3ff0000000000000] vs null');
		expect(firstValueDifference([1, 2], [1], 'x')).toBe('x: 2 items vs 1');
		expect(firstValueDifference({ a: [1] }, { a: { 0: 1 } }, 'x')).toBe('x.a: [1] vs {"0":1}');
	});

	it('names a key only one side has, and keys in another order', () => {
		expect(firstValueDifference({ a: 1, b: 2 }, { a: 1 }, 'x')).toBe('x.b: 2 [0x4000000000000000] vs absent');
		expect(firstValueDifference({ a: 1 }, { a: 1, b: 'z' }, 'x')).toBe('x.b: absent vs "z"');
		expect(firstValueDifference({ a: 1, b: 2 }, { b: 2, a: 1 }, 'x')).toBe('x: same keys in another order, [a, b] vs [b, a]');
	});
});

describe('outputDifference', () => {
	it('is null for a run and its copy', () => {
		expect(outputDifference(copy(), full)).toBeNull();
	});

	it('names the first series, the day and its date, and both values to the bit', () => {
		const other = copy();
		const j = other.series.findIndex((s) => s.nodeId === 'a' && s.key === 'dam_storage');
		const i = day('2001-03-01');
		const was = full.series[j]!.values[i]!;
		// The next float64 up: the same digits for most of the print, another last bit.
		const next = new Float64Array([was]);
		new BigUint64Array(next.buffer)[0]! += 1n;
		other.series[j]!.values[i] = next[0]!;
		other.series[j + 1]!.values[0] = -1;
		expect(outputDifference(other, full)).toBe(`series a/dam_storage on day ${i} (2001-03-01): ${showValue(next[0])} vs ${showValue(was)}`);
		expect(float64Bits(next[0]!)).not.toBe(float64Bits(was));
	});

	it('sees −0 against 0 in a series', () => {
		const other = copy();
		const j = other.series.findIndex((s) => s.values[5] === 0);
		other.series[j]!.values[5] = -0;
		expect(outputDifference(other, full)).toMatch(/ on day 5 \(2000-10-06\): -0 \[0x8000000000000000\] vs 0 \[0x0000000000000000\]$/);
	});

	it('names a series field, then the summary field by its path', () => {
		const label = copy();
		label.series[2]!.label += '!';
		expect(outputDifference(label, full)).toMatch(/^series .+\.label: ".+!" vs ".+"$/);
		const summary = copy();
		summary.summary.farms[0]!.avgSuppliedM3Day += 1e-9;
		expect(outputDifference(summary, full)).toMatch(/^output\.summary\.farms\[0\]\.avgSuppliedM3Day: \S+ \[0x[0-9a-f]{16}\] vs \S+ \[0x[0-9a-f]{16}\]$/);
		const days = copy();
		days.endDate = '2002-09-29';
		expect(outputDifference(days, full)).toBe('output.endDate: "2002-09-29" vs "2002-09-30"');
	});
});

describe('tailDifference and checkResume', () => {
	it('a resumed run that differs is named by series, run day, date and both values', () => {
		const k = day('2001-10-01');
		const tail = copy();
		for (const s of tail.series) s.values = s.values.slice(k);
		tail.days = full.days - k;
		expect(tailDifference(full, tail, k)).toBeNull();
		const j = tail.series.findIndex((s) => s.nodeId === 'a' && s.key === 'dam_storage');
		tail.series[j]!.values[3]! += 1;
		expect(tailDifference(full, tail, k)).toBe(`a/dam_storage on 3 days after the snapshot (run day ${k + 3}, 2001-10-04): ${showValue(tail.series[j]!.values[3])} vs ${showValue(full.series[j]!.values[k + 3])}`);
	});

	it('a capture run that is not the uninterrupted run is reported with the place it differs and the odd run out', () => {
		expect(checkResume(input, day('2001-10-01'), full)).toBeNull();
		// A reference that isn't this input's run stands in for a run that came out differently.
		const off = copy();
		const j = off.series.findIndex((s) => s.nodeId === 'b' && s.key === 'dam_storage');
		const i = day('2002-02-10');
		off.series[j]!.values[i]! += 0.5;
		expect(checkResume(input, day('2001-10-01'), off)).toBe(
			`capturing at 2001-10-01 changed the run: series b/dam_storage on day ${i} (2002-02-10): ${showValue(full.series[j]!.values[i])} vs ${showValue(off.series[j]!.values[i])} (capture run vs uninterrupted run; a third run matches the capture run)`
		);
	});
});
