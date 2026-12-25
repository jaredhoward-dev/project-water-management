// Parameters from (issue #659 option 2), rendered with Svelte's server renderer: a row per land unit with its select
// named for the unit, what it runs on, the fit's refusal in a live region with the rows behind it marked, and nothing
// while no location is ticked.
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { defaultProjectSettings, newCalibrationZone, type NetworkNode, type ProjectSettings } from '@water-management/engine';
import UnitParamsTable from './UnitParamsTable.svelte';

// HelpTip links to the glossary under the app's base path.
vi.mock('$app/paths', () => ({ resolve: (p: string) => `/${p}`, asset: (f: string) => `/${f}` }));

const node = (id: string, name: string, kind: NetworkNode['kind'], downstreamNodeId: string | null, areaKm2 = 0) => ({ id, name, kind, downstreamNodeId, areaKm2 }) as NetworkNode;
const nodes = [node('G', 'Outflow gauge', 'gauge', null), node('H', 'Weir', 'gauge', 'G'), node('A', 'Upper farm', 'farm', 'H', 12), node('B', 'Lower farm', 'farm', 'G', 20)];
const settings = (over: Partial<ProjectSettings> = {}): ProjectSettings => ({
	...defaultProjectSettings(),
	calibrateAtOutlet: true,
	calibrationRest: 'nearest',
	calibrationZones: [{ ...newCalibrationZone('H'), enabled: true }],
	...over
});

describe('UnitParamsTable', () => {
	it('lists each land unit with a select named for it and what it runs on, folded while every unit takes its own zone’s', () => {
		const html = render(UnitParamsTable, { props: { assignments: null, nodes, settings: settings(), readonly: false } }).body;
		expect(html).toMatch(/<legend class="label">Parameters from /);
		expect(html).toContain('aria-label="Parameters from: Lower farm"');
		expect(html).toContain('aria-label="Parameters from: Upper farm"');
		expect(html).toContain('Runs on: Outflow gauge (its own zone)');
		expect(html).toContain('No unit borrows another location’s parameters');
		expect(html).not.toContain('data-testid="unit-params-error"');
	});

	/** The opening tag of the select named for a unit. */
	const selectOf = (html: string, unit: string) => html.match(new RegExp(`<select[^>]*aria-label="Parameters from: ${unit}"[^>]*>`))![0];
	const refused = { assignments: { A: 'G' }, nodes, settings: settings({ unitParamsFrom: { A: 'G' } }) };

	it('shows the fit’s refusal when a choice leaves a location with no unit draining through it', () => {
		const html = render(UnitParamsTable, { props: { ...refused, readonly: false } }).body;
		expect(html).toMatch(/<div role="status" class="plan-status[^"]*">(<!--[^>]*-->)*\s*<div class="alert alert-warning[^"]*" data-testid="unit-params-error">\s*<span id="[^"]+-plan">Fit automatically can’t run: the calibration location "Weir" has no land unit/);
		expect(html).toContain('Upper farm from Outflow gauge (outlet)');
	});

	it('marks the row whose choice is behind the refusal, ties it to the message, counts it and offers a way to it', () => {
		const html = render(UnitParamsTable, { props: { ...refused, readonly: false } }).body;
		const planId = html.match(/<span id="([^"]+-plan)">/)![1]!;
		// The borrowed unit's select is invalid and described by the refusal; the other row is neither.
		const upper = selectOf(html, 'Upper farm');
		expect(upper).toContain('aria-invalid="true"');
		expect(upper.match(/aria-describedby="([^"]*)"/)![1]!.split(' ')).toContain(planId);
		const lower = selectOf(html, 'Lower farm');
		expect(lower).not.toContain('aria-invalid');
		expect(lower).not.toContain(planId);
		// In words too (not colour alone), once: under the marked row only.
		expect(html.match(/data-testid="unit-params-row-problem"/g)).toHaveLength(1);
		expect(html).toContain('This choice is part of why Fit automatically can’t run.');
		expect(html).toMatch(/data-testid="unit-params-marked">1 choice behind this is marked in the table\.</);
		expect(html).toMatch(/<button type="button"[^>]*data-testid="unit-params-first"[^>]*>Go to it: Upper farm<\/button>/);
		// The fold's line carries its “needs fixing” words (app.css shows them while a field inside is invalid).
		expect(html).toContain('needs fixing');
	});

	it('marks nothing while the fit can run, and gives a viewer the mark without the button', () => {
		const fine = render(UnitParamsTable, { props: { assignments: null, nodes, settings: settings(), readonly: false } }).body;
		expect(fine).not.toContain('aria-invalid');
		expect(fine).not.toContain('unit-params-row-problem');
		const viewer = render(UnitParamsTable, { props: { ...refused, readonly: true } }).body;
		expect(selectOf(viewer, 'Upper farm')).toContain('aria-invalid="true"');
		expect(viewer).toContain('data-testid="unit-params-marked"');
		expect(viewer).not.toContain('data-testid="unit-params-first"');
	});

	it('is nothing while no location is ticked', () => {
		const html = render(UnitParamsTable, { props: { assignments: null, nodes, settings: settings({ calibrateAtOutlet: false, calibrationZones: [] }), readonly: false } }).body;
		expect(html).not.toContain('data-testid="unit-params');
	});
});
