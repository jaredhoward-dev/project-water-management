import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NODE_26_FLOOR, NODE_FLOOR, logNodeVersion, nodeHasHeapNumberFix } from './nodeVersion.js';

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

describe('nodeHasHeapNumberFix', () => {
	it('is false on the Node 24 releases measured failing and true from 24.23.0', () => {
		expect(nodeHasHeapNumberFix('24.15.0')).toBe(false);
		expect(nodeHasHeapNumberFix('v24.22.3')).toBe(false);
		expect(nodeHasHeapNumberFix('24.23.0')).toBe(true);
		expect(nodeHasHeapNumberFix('v24.24.0')).toBe(true);
		expect(nodeHasHeapNumberFix('24.100.0')).toBe(true);
	});

	it('follows the Node 26 backport and gives Node 25 and older lines none', () => {
		expect(nodeHasHeapNumberFix('26.9.0')).toBe(false);
		expect(nodeHasHeapNumberFix('26.11.9')).toBe(false);
		expect(nodeHasHeapNumberFix(NODE_26_FLOOR)).toBe(true);
		expect(nodeHasHeapNumberFix('26.15.1')).toBe(true);
		expect(nodeHasHeapNumberFix('25.9.0')).toBe(false);
		expect(nodeHasHeapNumberFix('22.30.0')).toBe(false);
		expect(nodeHasHeapNumberFix('27.0.0')).toBe(true);
	});

	it('is null for a version it cannot read', () => {
		expect(nodeHasHeapNumberFix('')).toBeNull();
		expect(nodeHasHeapNumberFix('twenty-four')).toBeNull();
	});
});

describe('logNodeVersion', () => {
	afterEach(() => vi.restoreAllMocks());

	it('logs one info line at or past the floor', () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect(logNodeVersion('api', { node: '24.24.0', v8: '13.6.233.17-node.66' }, 'arm64')).toBe(true);
		expect(warn).not.toHaveBeenCalled();
		expect(info).toHaveBeenCalledTimes(1);
		expect(JSON.parse(info.mock.calls[0]![0] as string)).toEqual({ event: 'node_version', role: 'api', node: '24.24.0', v8: '13.6.233.17-node.66', arch: 'arm64', floor: NODE_FLOOR, hasFix: true });
	});

	it('warns below the floor and for a version it cannot read, and does not throw', () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect(logNodeVersion('worker', { node: '24.22.3', v8: '13.6.233.17-node.63' }, 'arm64')).toBe(false);
		expect(logNodeVersion('worker', { node: '?', v8: '?' }, 'arm64')).toBeNull();
		expect(info).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledTimes(2);
		expect(JSON.parse(warn.mock.calls[0]![0] as string)).toMatchObject({ event: 'node_version', node: '24.22.3', hasFix: false });
	});
});

describe('the floor, in one piece', () => {
	it("is the guard's floor", () => {
		expect(read('scripts/guards/check_node_floor.mjs')).toContain(`export const NODE_FLOOR = '${NODE_FLOOR}';`);
	});

	it('is logged at init by each Lambda entry point that runs the model', () => {
		for (const [file, role] of [['lambda.ts', 'api'], ['lambda-worker.ts', 'worker'], ['lambda-assistant.ts', 'assistant']] as const) {
			expect(read(`backend/src/${file}`), file).toContain(`logNodeVersion('${role}');`);
		}
	});
});
