// Writes the committed synthetic MAP grid (backend/fixtures/geo/map-grid.synthetic.json;
// docs/maps.md § MAP grid), which `pnpm import:map-grid` loads with no argument.
// Invented values on 0.01° cells: a floor of 300 mm and smooth hills of rainfall
// on it, never real data. Deterministic: map-grid-fixture.test.ts holds the
// committed file to it, so it fails until you re-run this after changing it.
//
// The boxes it covers, each whole 0.01° cells:
//  * region Z round the seeded examples' synthetic catchments
//    (scripts/examples/map.ts; the Sandspruit at 21.31° E, 33.79° S), with
//    its hill at 21.35° E, 33.62° S (the grid's first form, issue #481);
//  * the synthetic DEM's catchment (src/delineation/fixture.ts, 20.6–20.9° E,
//    33.26–33.54° S), from 20.5° E, with a lower hill of its own, so Start
//    from the map over that DEM proposes each unit's MAP offline (dev, e2e).
//
//   pnpm gen:map-grid-fixture
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MAP_GRID_FIXTURE_FILE = fileURLToPath(new URL('../fixtures/geo/map-grid.synthetic.json', import.meta.url));

const CELL_DEG = 0.01;

/** Boxes of whole cells, [west, south, east, north] in hundredths of a degree (exact on the grid). */
const BOXES: [number, number, number, number][] = [
	// Region Z: the examples' catchments.
	[2120, -3375, 2160, -3340],
	[2125, -3380, 2160, -3375],
	// The synthetic DEM's catchment, from 20.5° E.
	[2050, -3375, 2120, -3315]
];

/** Gaussian hills on the floor: centre, height (mm) and spread (degrees). */
const FLOOR_MM = 300;
const HILLS = [
	{ lon: 21.35, lat: -33.62, mm: 500, sigma: 0.1 },
	{ lon: 20.74, lat: -33.42, mm: 250, sigma: 0.1 }
];

const centre = (hundredths: number) => Number(((hundredths + 0.5) / 100).toFixed(3));

/** MAP at a point, mm, rounded to whole millimetres. */
export function syntheticMapMm(lon: number, lat: number): number {
	let v = FLOOR_MM;
	for (const h of HILLS) v += h.mm * Math.exp(-((lon - h.lon) ** 2 + (lat - h.lat) ** 2) / (2 * h.sigma * h.sigma));
	return Math.round(v);
}

/** The grid's cells as [lon, lat, mm], south to north, then west to east, each once. */
export function mapGridCells(): [number, number, number][] {
	const seen = new Set<string>();
	const cells: { row: number; col: number }[] = [];
	for (const [w, s, e, n] of BOXES) {
		for (let row = s; row < n; row++) {
			for (let col = w; col < e; col++) {
				const k = `${row},${col}`;
				if (seen.has(k)) continue;
				seen.add(k);
				cells.push({ row, col });
			}
		}
	}
	cells.sort((a, b) => a.row - b.row || a.col - b.col);
	return cells.map(({ row, col }) => {
		const lon = centre(col);
		const lat = centre(row);
		return [lon, lat, syntheticMapMm(lon, lat)];
	});
}

/** The file's text, as the import reads it (geo/rainMap.ts rainMapFromJson). */
export function mapGridFile(): string {
	return `${JSON.stringify({
		cellDeg: CELL_DEG,
		source: 'Invented MAP grid for tests and demos (backend/fixtures/geo/map-grid.synthetic.json): smooth hills of rainfall over region Z and the synthetic DEM’s catchment, never real data',
		version: 'synthetic 1',
		attribution: 'Synthetic test data',
		cells: mapGridCells()
	})}\n`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	writeFileSync(MAP_GRID_FIXTURE_FILE, mapGridFile());
	console.log(`wrote ${MAP_GRID_FIXTURE_FILE} (${mapGridCells().length} cells)`);
}
