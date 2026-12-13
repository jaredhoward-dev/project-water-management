// Settings → Flow generation → Per unit's station table (FlowGenerationUnits.svelte, issue #553 round 3), rendered
// with Svelte's server renderer: a row per land unit with its driver rainfall select (the stations, or its own CHIRPS
// bias-corrected or raw, engine ≥ 1.114.0), the scaling and its ratio, the correcting station, and each station in use
// once with its MAP; a CHIRPS driver's fallback line; a viewer's fields
// are disabled with no select-several action. The browser flow is pinned by e2e/tests/flow-generation.spec.ts.
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import FlowGenerationUnits from './FlowGenerationUnits.svelte';

vi.mock('$app/paths', () => ({ resolve: (p: string) => `/${p}`, asset: (f: string) => `/${f}` }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/') } }));

/** The markup without Svelte's hydration comments, stripped until none are left (CodeQL js/incomplete-multi-character-sanitization). */
const text = (body: string) => {
	let s = body;
	for (let prev = ''; prev !== s; ) {
		prev = s;
		s = s.replace(/<!--[\s\S]*?-->/g, '');
	}
	return s;
};

const nodes = [
	{ id: 'a', name: 'Upper unit', kind: 'farm' as const, areaKm2: 10, mapMm: 900, mapSource: 'grid' },
	{ id: 'b', name: 'Lower unit', kind: 'farm' as const, areaKm2: 5, mapMm: null, mapSource: null },
	{ id: 'g', name: 'Gauge', kind: 'gauge' as const, areaKm2: 0, mapMm: null, mapSource: null }
];
const stations = [
	{ id: 's1', name: 'Ridge', station: { mapMm: 600, mapSource: 'ridge record', lat: null, lon: null } },
	{ id: 's2', name: 'Vlei', station: { mapMm: 500, mapSource: 'vlei record', lat: -33.9, lon: 18.9 } }
];
const rows = (body: string) => body.match(/data-testid="flowgen-row"/g)?.length ?? 0;

describe('FlowGenerationUnits', () => {
	it('lists each land unit with a driver select: not set by default, CHIRPS bias-corrected or raw, then the stations', () => {
		const body = text(render(FlowGenerationUnits, { props: { value: null, nodes, stations } }).body);
		expect(rows(body)).toBe(2);
		expect(body).toContain('0 of 2 units with land have a rainfall station.');
		expect(body).toContain('aria-label="Driver rainfall for Upper unit"');
		const select = body.match(/aria-label="Driver rainfall for Upper unit"[\s\S]*?<\/select>/)![0];
		expect([...select.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => [m[1], m[2]])).toEqual([
			['', 'Not set: as before'],
			['chirps:bias', 'CHIRPS, bias-corrected'],
			['chirps:raw', 'CHIRPS, raw (levelled to the unit’s MAP)'],
			['s1', 'Ridge'],
			['s2', 'Vlei']
		]);
		expect(select).toContain('<optgroup label="Rainfall stations">');
		expect(body).toContain('MAP: 900 mm (grid)');
		expect(body).toContain('MAP: No MAP');
		expect(body).not.toContain('data-testid="flowgen-stations"');
		// Tick-several is there for an editor.
		expect(body).toContain('Assign to the ticked units');
	});

	it('shows an assigned unit’s ratio and correcting station, and each station in use once with its MAP', () => {
		const value = { units: { a: { stationId: 's1' }, b: { stationId: 's1', correctAgainst: 's2' } } };
		const body = text(render(FlowGenerationUnits, { props: { value, nodes, stations } }).body);
		expect(body).toContain('2 of 2 units with land have a rainfall station.');
		expect(body).toContain('× 1.5');
		expect(body).toContain('× 1: the unit has no MAP');
		expect(body).toContain('aria-label="Station correcting Upper unit’s satellite rain"');
		expect(body).toContain('Its station (Ridge)');
		// Ridge is listed once though two units run on it; Vlei corrects one.
		expect(body.match(/data-testid="flowgen-station"/g)).toHaveLength(2);
		expect(body).toContain('600 mm (ridge record)');
		expect(body).toContain('Runs Upper unit and Lower unit.');
		// Ridge has no place: it asks for the unit it stands in; Vlei reads its own.
		expect(body).toContain('Stands in');
		expect(body).toContain('Its CHIRPS is read at its own place');
	});

	it('gives each unit with a station its patching priority (issue #612): the corrected CHIRPS by default, an ordered list of pull-downs', () => {
		const def = text(render(FlowGenerationUnits, { props: { value: { units: { a: { stationId: 's1' } } }, nodes, stations } }).body);
		expect(def).toContain('aria-label="Patch source 1 for Upper unit"');
		expect(def.match(/data-testid="flowgen-patch-entry" data-source="chirps"/g)).toHaveLength(1);
		// The driver select shows the station.
		expect(def).toMatch(/aria-label="Driver rainfall for Upper unit"[\s\S]*?<option value="s1" selected/);
		const value = { units: { a: { stationId: 's1', patch: [{ source: 'station' as const, stationId: 's2' }, { source: 'chirps' as const }] }, b: { stationId: 's2', patch: [] } } };
		const body = text(render(FlowGenerationUnits, { props: { value, nodes, stations } }).body);
		const a = body.match(/aria-label="Then patch gaps from, for Upper unit"[\s\S]*?<\/ol>/)![0];
		expect(a.match(/data-testid="flowgen-patch-entry" data-source="([^"]+)"/g)!.map((x) => x.split('"').at(-2))).toEqual(['s2', 'chirps']);
		// The main station is no choice in its own patch list.
		expect(a).not.toMatch(/<option value="s1"/);
		expect(a).toContain('aria-label="Move patch source 1 for Upper unit up"');
		expect(a).toContain('aria-label="Remove patch source 2 for Upper unit"');
		// An empty list says where the gaps go.
		expect(body).toContain('data-testid="flowgen-patch-none"');
		// Vlei patches Upper unit, so it is a station in use.
		expect(body).toContain('Patches Upper unit.');
	});

	it('names a station the project no longer has instead of picking another', () => {
		const body = text(render(FlowGenerationUnits, { props: { value: { units: { a: { stationId: 'gone' } } }, nodes, stations } }).body);
		expect(body).toContain('A station the project no longer has');
		expect(body).toContain('data-testid="flowgen-missing"');
	});

	it('says how to add a station when the project has none; CHIRPS is still a driver, for one unit or the ticked ones', () => {
		const body = text(render(FlowGenerationUnits, { props: { value: null, nodes, stations: [] } }).body);
		expect(body).toContain('data-testid="flowgen-no-stations"');
		expect(body).not.toContain('<optgroup label="Rainfall stations">');
		expect(body).toContain('CHIRPS, bias-corrected');
		expect(body).toContain('Assign to the ticked units');
	});

	it('a unit with CHIRPS as its driver shows it selected, says so in the state line, and names a fallback before a run', () => {
		const unitRain = { mode: 'perUnit' as const, chirpsUnits: { a: { correction: 'bias' as const }, b: { correction: 'raw' as const } } };
		const rainSeries = [{ kind: 'rain_chirps_mm', siteNodeId: 'a' }];
		const body = text(render(FlowGenerationUnits, { props: { value: null, unitRain, nodes, stations, rainSeries } }).body);
		expect(body).toContain('0 of 2 units with land have a rainfall station, and 2 run on their own CHIRPS.');
		expect(body).toMatch(/aria-label="Driver rainfall for Upper unit"[\s\S]*?<option value="chirps:bias" selected/);
		expect(body).toMatch(/aria-label="Driver rainfall for Lower unit"[\s\S]*?<option value="chirps:raw" selected/);
		// No reference gauge and no catchment gauge with CHIRPS: bias-corrected runs raw; Lower unit has no CHIRPS of its own.
		const fallbacks = [...body.matchAll(/data-testid="flowgen-chirps-fallback">([^<]*)</g)].map((m) => m[1]);
		expect(fallbacks).toEqual([
			'There is no point rainfall record to correct its CHIRPS against (no reference gauge, and no catchment CHIRPS bias factors), so it runs on raw CHIRPS, levelled to its MAP.',
			'It has no CHIRPS series of its own, so it runs as Not set until it has one (Data → Data feeds → Rain for each unit).'
		]);
		// A station's controls stay empty for a CHIRPS unit.
		expect(body).not.toContain('aria-label="Scale to unit MAP: Upper unit"');
		// With a project the figures load from the engine's preview: until then the row says so (not for a unit with no CHIRPS).
		const loading = text(render(FlowGenerationUnits, { props: { value: null, unitRain, nodes, stations, rainSeries, projectId: 'p' } }).body);
		expect(loading.match(/data-testid="flowgen-chirps-pending">Working out its MAP ÷ its CHIRPS mean annual rain…</g)).toHaveLength(1);
		expect(loading).toMatch(/aria-describedby="[^"]*-driver-a"/);
	});

	it('for a viewer, disables the fields and has no select-several action', () => {
		const body = text(render(FlowGenerationUnits, { props: { value: { units: { a: { stationId: 's1' } } }, nodes, stations, readonly: true } }).body);
		expect(body).toMatch(/aria-label="Driver rainfall for Upper unit"[^>]*disabled|disabled[^>]*aria-label="Driver rainfall for Upper unit"/);
		expect(body).not.toContain('Assign to the ticked units');
		expect(body).not.toContain('Tick every unit');
		expect(body).toContain('See it in Series details');
	});

	it('gives each unit a Satellite rain select (issue #1007): CHIRPS by default, its choice selected, and the line saying what it stands for', () => {
		const def = text(render(FlowGenerationUnits, { props: { value: null, nodes, stations } }).body);
		const select = def.match(/aria-label="Satellite rain for Upper unit"[\s\S]*?<\/select>/)![0];
		expect([...select.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => [m[1], m[2]])).toEqual([
			['', 'CHIRPS'],
			['imerg', 'IMERG'],
			['imergThenChirps', 'IMERG, extended back with CHIRPS']
		]);
		expect(select).toMatch(/<option value="" selected/);
		expect(def).toContain('data-testid="flowgen-satellite-help"');
		expect(def).toContain('IMERG starts in 1998 and CHIRPS in 1981');
		expect(def).toContain('Set their satellite rain');
		// Beside a station: a unit may have both.
		const unitRain = { mode: 'perUnit' as const, satelliteUnits: { a: 'imergThenChirps' as const } };
		const body = text(render(FlowGenerationUnits, { props: { value: { units: { a: { stationId: 's1' } } }, unitRain, nodes, stations } }).body);
		expect(body).toMatch(/aria-label="Satellite rain for Upper unit"[\s\S]*?<option value="imergThenChirps" selected/);
		expect(body).toMatch(/aria-label="Satellite rain for Lower unit"[\s\S]*?<option value="" selected/);
		expect(body).toContain('1 of 2 units with land has a rainfall station. 1 unit reads a satellite rain other than CHIRPS.');
		// The patch list names that rain, offering the three by name, and the gap method says it is that rain bias-corrected.
		const patch = body.match(/aria-label="Patch source 1 for Upper unit"[\s\S]*?<\/select>/)![0];
		expect([...patch.matchAll(/<option value="(sat:[^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => [m[1], m[2]])).toEqual([
			['sat:', 'CHIRPS, corrected'],
			['sat:imerg', 'IMERG, corrected'],
			['sat:imergThenChirps', 'IMERG, extended back with CHIRPS, corrected']
		]);
		expect(patch).toMatch(/<option value="sat:imergThenChirps" selected/);
		expect(body).toContain('the unit’s own IMERG, extended back with CHIRPS, corrected month by month against the station’s rain at the unit’s MAP');
		const method = body.match(/aria-label="How Upper unit’s IMERG, extended back with CHIRPS meets the station"[\s\S]*?<\/select>/)![0];
		expect(method).toMatch(/<option value="bias" selected[^>]*>Bias-corrected month by month<\/option>/);
		expect(method).toContain('Levelled to the MAP only');
		expect(body).toContain('Monthly bias factors when the station and the IMERG, extended back with CHIRPS share 5 complete years');
		// A stored choice no longer offered still shows, so the form never changes it unasked.
		const old = text(render(FlowGenerationUnits, { props: { value: null, unitRain: { mode: 'perUnit' as const, satelliteUnits: { a: 'chirpsThenImerg' as const } }, nodes, stations } }).body);
		expect(old).toMatch(/<option value="chirpsThenImerg" selected[^>]*>CHIRPS, gaps from IMERG \(no longer offered\)<\/option>/);
		// A viewer sees it, disabled.
		const ro = text(render(FlowGenerationUnits, { props: { value: null, unitRain, nodes, stations, readonly: true } }).body);
		expect(ro).toMatch(/aria-label="Satellite rain for Upper unit"[^>]*disabled|disabled[^>]*aria-label="Satellite rain for Upper unit"/);
		expect(ro).not.toContain('Set their satellite rain');
	});
});
