// Busy and inert regions keep their text at full contrast (WCAG 1.4.3; a11y hunt, round 2026-11-28 lane S).
// Calibration dimmed the run on screen to opacity 0.7 while another loaded, which took --text-muted to 2.94:1 in
// light and 3.81:1 in dark; EWR's tools and Outputs' sections, inert while busy, went to 0.55 (--text 3.95:1,
// --text-muted 2.25:1 in light). An inactive control is exempt, its text isn't: say busy in words (a role=status
// line) and dim only the controls. And a component that can be on a page twice never hard-codes an id (WCAG 4.1.1
// in spirit, and every aria-labelledby / aria-controls pointing at the first copy): the evidence report shows two
// licence-impact boards. A source scan, as keepFocus.test.ts.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', '..');

function walk(dir: string): string[] {
	return readdirSync(dir).flatMap((f) => {
		const p = join(dir, f);
		if (statSync(p).isDirectory()) return f === 'node_modules' || f.startsWith('.') ? [] : walk(p);
		return /\.(svelte|css)$/.test(f) ? [p] : [];
	});
}

/** The CSS of a file: a .css file whole, a component's <style> blocks; comments out. */
function css(path: string): string {
	const src = readFileSync(path, 'utf8');
	const body = path.endsWith('.css') ? src : [...src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
	return body.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Each innermost rule: its selector list and its declarations (an @media block's rules come out on their own). */
function rules(text: string): { selector: string; body: string }[] {
	return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1]!.trim(), body: m[2]! }));
}

/** A selector list's selectors: split at its top-level commas only (not inside :is(…)). */
function selectors(list: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < list.length; i++) {
		if (list[i] === '(') depth++;
		else if (list[i] === ')') depth--;
		else if (list[i] === ',' && depth === 0) {
			out.push(list.slice(start, i).trim());
			start = i + 1;
		}
	}
	return [...out, list.slice(start).trim()];
}

/** Does the rule make what it selects see-through: opacity under 1, or a filter's opacity()? */
function fades(body: string): boolean {
	const op = /(?:^|[;\s])opacity\s*:\s*([\d.]+)/.exec(body);
	if (op && Number(op[1]) < 1) return true;
	return /filter\s*:[^;]*opacity\(/.test(body);
}

/** A selector whose subject is a control (exempt from 1.4.3 while it can't act), not a region of text. */
const CONTROL_SUBJECT = /:is\(\s*(?:button|input|select|textarea|\.btn)(?:\s*,\s*(?:button|input|select|textarea|\.btn))*\s*\)\)?$|(?:^|\s)(?:button|input|select|textarea|\.btn)(?:\[[^\]]*\]|:[\w-]+(?:\([^)]*\))?)*\)?$/;

describe('busy and inert regions keep their text at full contrast', () => {
	const offenders = walk(SRC).flatMap((path) =>
		rules(css(path))
			.filter((r) => fades(r.body))
			.flatMap((r) => selectors(r.selector))
			.filter((s) => /\[aria-busy|\[inert\]|\[data-loading|\.busy\b|\.loading\b/.test(s))
			.filter((s) => !CONTROL_SUBJECT.test(s.replace(/\s+/g, ' ')))
			.map((s) => `${relative(SRC, path)}: ${s}`)
	);

	it('no busy, loading or inert region is faded (dim its controls, say busy in words)', () => {
		expect(offenders).toEqual([]);
	});

	it('the scan sees a faded busy region (positive control)', () => {
		const sample = rules(".results[aria-busy='true'] { opacity: 0.7; }\n.tools[inert] :global(:is(button, input, select, textarea, .btn)) { opacity: 0.55; }");
		const hit = sample.filter((r) => fades(r.body)).map((r) => r.selector);
		expect(hit.filter((s) => !CONTROL_SUBJECT.test(s))).toEqual([".results[aria-busy='true']"]);
	});

	it('each page that keeps the run before on screen says busy in a status line', () => {
		const at = (p: string) => readFileSync(join(SRC, 'lib', 'components', p), 'utf8');
		expect(at('calibration/CalibrationResults.svelte')).toMatch(/role="status" data-testid="calibration-run-busy"[\s\S]*?\{#if busy\}/);
		expect(at('river/RiverTab.svelte')).toMatch(/role="status" data-testid="river-busy">\{#if busy\}/);
		expect(at('outputs/OutputsTab.svelte')).toMatch(/role="status" data-testid="outputs-busy">\{#if busy\}/);
	});
});

describe('a component that can be on a page twice has no fixed id', () => {
	// LicenceImpactBoard: twice in the evidence report (full authorised use, then the modelled runs).
	// ReferenceGaugeCheck: once today (Model quality on Calibration), but a component, so never a fixed id.
	const COMPONENTS = ['report/LicenceImpactBoard.svelte', 'calibration/ReferenceGaugeCheck.svelte'];
	it.each(COMPONENTS)('%s builds its ids from $props.id() (or its parent)', (p) => {
		const src = readFileSync(join(SRC, 'lib', 'components', p), 'utf8');
		expect(src.match(/\b(?:id|for|aria-controls|aria-labelledby|aria-describedby)="[^"{]+"/g) ?? []).toEqual([]);
	});
});
