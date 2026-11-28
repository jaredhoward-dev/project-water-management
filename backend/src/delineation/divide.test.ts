// The pure parts of dividing a model that has nodes (divide.ts) that need no
// database; the routes and the plan are divide.db.test.ts's.
import { describe, expect, it } from 'vitest';
import { newUnitOverlaps, type Polygonal } from './divide.js';

const square = (x: number, y: number, size: number): Polygonal => ({
	type: 'Polygon',
	coordinates: [[[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]]]
});

describe('a new unit’s boundary against the units’ areas on the map (#670)', () => {
	const farm = { featureId: 'f-farm', name: 'Farm A', geometry: square(0, 0, 1) };
	const hill = { featureId: 'f-hill', name: 'Hillside', geometry: square(5, 5, 1) };

	it('names each unit whose area holds the new one, or lies inside it, and says that unit keeps its area', () => {
		const inside = newUnitOverlaps([{ key: 'n1', name: 'Sub-catchment 1', geometry: square(0.2, 0.2, 0.3) }], [farm, hill]);
		expect(inside).toEqual([
			'Sub-catchment 1 is a new unit, and its boundary overlaps Farm A’s area on the map. That unit keeps its area: dividing never takes land from a unit unseen, so the land they share counts twice until its boundary is redrawn on the map or a smaller area typed on the Network.'
		]);
		// A new unit around two units' areas names both.
		const around = newUnitOverlaps([{ key: 'n2', name: 'Big piece', geometry: square(-1, -1, 10) }], [farm, hill]);
		expect(around[0]).toMatch(/^Big piece is a new unit, and its boundary overlaps the areas of Farm A and Hillside on the map\. Those units keep their areas: .* until their boundaries are redrawn/);
	});

	it('names a unit whose area the new one only partly overlaps, neither’s inner point inside the other', () => {
		// Squares offset by three quarters of a side: their middles lie outside each other, yet they share a sixteenth of each.
		expect(newUnitOverlaps([{ key: 'n4', name: 'Offset', geometry: square(0.75, 0.75, 1) }], [farm, hill])).toEqual([
			'Offset is a new unit, and its boundary overlaps Farm A’s area on the map. That unit keeps its area: dividing never takes land from a unit unseen, so the land they share counts twice until its boundary is redrawn on the map or a smaller area typed on the Network.'
		]);
		const strip = { featureId: 'f-strip', name: 'Strip farm', geometry: { type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, 1], [0, 1], [0, 0]]] } as Polygonal };
		// Two halves of a MultiPolygon, the second overlapping the farm only partly.
		const multi: Polygonal = { type: 'MultiPolygon', coordinates: [[[[20, 20], [21, 20], [21, 21], [20, 21], [20, 20]]], [[[9.5, 0.5], [12, 0.5], [12, 3], [9.5, 3], [9.5, 0.5]]]] };
		expect(newUnitOverlaps([{ key: 'n5', name: 'Two pieces', geometry: multi }], [strip])).toHaveLength(1);
	});

	it('says nothing for a neighbour that only shares an edge, or a sliver along it', () => {
		const east: Polygonal = { type: 'Polygon', coordinates: [[[1, 0], [2, 0], [2, 1], [1, 1], [1, 0]]] };
		expect(newUnitOverlaps([{ key: 'n6', name: 'Neighbour', geometry: east }], [farm])).toEqual([]);
		// Digitised independently, the shared edge overlaps by 0.00001° (a metre): a sliver, not shared land.
		const sliver: Polygonal = { type: 'Polygon', coordinates: [[[0.99999, 0], [2, 0], [2, 1], [0.99999, 1], [0.99999, 0]]] };
		expect(newUnitOverlaps([{ key: 'n7', name: 'Neighbour', geometry: sliver }], [farm])).toEqual([]);
	});

	it('says nothing for a new unit beside the others, or for its own outline', () => {
		expect(newUnitOverlaps([{ key: 'n3', name: 'Apart', geometry: square(2, 2, 1) }], [farm, hill])).toEqual([]);
		expect(newUnitOverlaps([{ key: 'f-farm', name: 'Same', geometry: farm.geometry }], [farm])).toEqual([]);
	});
});
