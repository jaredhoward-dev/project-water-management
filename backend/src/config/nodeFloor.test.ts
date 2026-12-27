// The backend's one Node floor (nodeVersion.ts NODE_FLOOR, issue #973) is the
// one a newly issued pack's README names (the engine's REPRODUCE_NODE_FLOOR,
// which `pnpm reproduce:pack` refuses below), and nodeCanRerun, which the
// server's re-run of an issued pack stops on (evidence/packReproduceParts.ts
// refuseRerunBelowFloor), says yes only where the fix is known to be.
// nodeVersion.test.ts holds NODE_FLOOR to scripts/guards/check_node_floor.mjs.
import { REPRODUCE_NODE_FLOOR } from '@water-management/engine';
import { describe, expect, it } from 'vitest';
import { NODE_26_FLOOR, NODE_FLOOR, nodeCanRerun, nodeHasHeapNumberFix, printableNode } from './nodeVersion.js';

describe('the Node floor of a re-run', () => {
	it('is the floor the engine writes into a pack’s README', () => {
		expect(NODE_FLOOR).toBe(REPRODUCE_NODE_FLOOR);
	});

	it('allows a re-run only on a release known to carry the fix', () => {
		for (const v of [NODE_FLOOR, `v${NODE_FLOOR}`, '24.23.1', '24.24.0', '24.100.0', NODE_26_FLOOR, '26.13.0', '27.0.0', '30.1.2']) expect(nodeCanRerun(v), v).toBe(true);
		for (const v of ['24.22.0', '24.22.99', '24.0.0', '22.20.0', '20.19.5', '25.0.0', '25.99.0', '26.0.0', '26.11.9']) expect(nodeCanRerun(v), v).toBe(false);
	});

	it('does not allow one on a version it cannot read (where nodeHasHeapNumberFix answers null, not false)', () => {
		for (const v of ['', 'latest', '24', '24.23', 'node']) {
			expect(nodeHasHeapNumberFix(v), v).toBeNull();
			expect(nodeCanRerun(v), v).toBe(false);
		}
	});

	it('prints a version as digits and dots, and anything else as unknown', () => {
		expect(printableNode('24.22.0')).toBe('24.22.0');
		expect(printableNode('v24.22.0')).toBe('24.22.0');
		for (const v of ['', '24.22', '24.22.0-nightly2026', '24.22.0\n{"event":"x"}', 'v24.x <b>']) expect(printableNode(v), v).toBe('unknown');
	});
});
