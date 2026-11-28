import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { rainMapFromJson } from '../src/geo/rainMap.js';
import { fixtureLonLat, OUTLET_CELL } from '../src/delineation/fixture.js';
import { SYNTHETIC_MAP_GRID_FILE } from './import-map-grid.js';
import { MAP_GRID_FIXTURE_FILE, mapGridFile } from './map-grid-fixture.js';

describe('the synthetic MAP grid fixture', () => {
	it('is what the generator writes (pnpm gen:map-grid-fixture after changing it)', () => {
		expect(MAP_GRID_FIXTURE_FILE).toBe(SYNTHETIC_MAP_GRID_FILE);
		expect(readFileSync(MAP_GRID_FIXTURE_FILE, 'utf8')).toBe(mapGridFile());
	});

	it('covers the synthetic DEM’s catchment (from its ridge to its outlet), so Start from the map proposes MAP offline', () => {
		const got = rainMapFromJson(JSON.parse(readFileSync(MAP_GRID_FIXTURE_FILE, 'utf8')));
		if (typeof got === 'string') throw new Error(got);
		const { cellDeg, originLon, originLat, cells } = got.grid;
		const has = new Set(cells.map((c) => `${c.row},${c.col}`));
		const at = ([lon, lat]: [number, number]) => `${Math.floor((lat - originLat) / cellDeg)},${Math.floor((lon - originLon) / cellDeg)}`;
		// The ridge's ellipse (fixture.ts: centre (256, 230), semi-axes 90 and 120 cells) and its outlet.
		for (const p of [fixtureLonLat(166, 110), fixtureLonLat(346, 110), fixtureLonLat(166, 350), fixtureLonLat(346, 350), fixtureLonLat(OUTLET_CELL.x, OUTLET_CELL.y)]) {
			expect(has.has(at(p)), `a cell at ${p.join(', ')}`).toBe(true);
		}
	});
});
