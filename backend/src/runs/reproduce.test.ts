import { ENGINE_VERSION } from '@water-management/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NODE_26_FLOOR, NODE_FLOOR } from '../config/nodeVersion.js';
import { ApiError } from '../http/errors.js';
import { jsonDifferences, REPRODUCE_DIFFERENCES_MAX, reproduceStored, reproductionDifferences, type StoredSeries } from './reproduce.js';

const out = (series: { nodeId: string | null; key: string; label: string; values: number[] }[], summary: unknown = { a: 1 }) =>
	({ summary, series }) as unknown as Parameters<typeof reproductionDifferences>[1];

describe('jsonDifferences', () => {
	it('finds nothing in equal values, whatever the key order', () => {
		expect(jsonDifferences({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toEqual([]);
	});

	it('names each differing leaf by its path, a missing key and an array of another length included', () => {
		expect(jsonDifferences({ a: 1, farms: [{ d: 3 }, { d: 4 }], x: [1] }, { a: 2, farms: [{ d: 3 }, { d: 5 }], x: [1, 2], y: null })).toEqual([
			'a',
			'farms[1].d',
			'x',
			'y'
		]);
	});
});

describe('reproductionDifferences', () => {
	const stored = (series: StoredSeries[], summary: unknown = { a: 1 }) => ({ summary, startDate: '2020-01-30', series });

	it('is empty for the same summary and outputs, non-finite values stored as null', () => {
		const r = reproductionDifferences(
			stored([{ nodeId: 'n', key: 'dam_storage', label: 'Storage', values: [1, null, 3] }], { a: 1, b: null }),
			out([{ nodeId: 'n', key: 'dam_storage', label: 'Storage', values: [1, NaN, 3] }], { a: 1, b: NaN })
		);
		expect(r).toEqual({ differences: [], total: 0 });
	});

	it('counts the differing days of a series, with the first date and the largest difference', () => {
		const r = reproductionDifferences(
			stored([{ nodeId: null, key: 'outflow', label: 'Outflow', values: [1, 2, 3, 4] }]),
			out([{ nodeId: null, key: 'outflow', label: 'Outflow', values: [1, 2.5, 3, 1] }])
		);
		expect(r.differences).toEqual([{ kind: 'series', key: 'outflow', nodeId: null, label: 'Outflow', days: 2, firstDate: '2020-01-31', maxAbsDiff: 3 }]);
	});

	it('reports series missing from or extra in the reproduction, and summary paths', () => {
		const r = reproductionDifferences(
			stored([{ nodeId: 'n', key: 'old', label: null, values: [1] }], { a: 1 }),
			out([{ nodeId: 'n', key: 'new', label: 'New', values: [1] }], { a: 2 })
		);
		expect(r.differences).toEqual([
			{ kind: 'summary', path: 'a' },
			{ kind: 'series_missing', key: 'old', nodeId: 'n', label: 'old' },
			{ kind: 'series_extra', key: 'new', nodeId: 'n', label: 'New' }
		]);
	});

	it(`lists at most ${REPRODUCE_DIFFERENCES_MAX} and counts the rest`, () => {
		const many = Object.fromEntries(Array.from({ length: REPRODUCE_DIFFERENCES_MAX + 7 }, (_, i) => [`k${i}`, i]));
		const r = reproductionDifferences(stored([], many), out([], {}));
		expect(r.differences).toHaveLength(REPRODUCE_DIFFERENCES_MAX);
		expect(r.total).toBe(REPRODUCE_DIFFERENCES_MAX + 7);
	});
});

describe('reproduceStored and the Node floor (issue #973)', () => {
	afterEach(() => vi.restoreAllMocks());

	/** A stored run whose input counts its reads and is no model: an engine that is handed it refuses it, answering `failed`. */
	const storedRun = () => {
		let reads = 0;
		const stored = {
			projectId: 'p1',
			runId: 'r1',
			base: { identical: false, engineVersionThen: ENGINE_VERSION, engineVersionNow: ENGINE_VERSION, differences: [], truncated: 0 },
			summary: {},
			startDate: '2020-01-01',
			input: new Proxy({}, {
				get: () => {
					reads++;
					return undefined;
				}
			}),
			series: []
		} as unknown as Parameters<typeof reproduceStored>[0];
		return { stored, reads: () => reads };
	};
	const thrownBy = (f: () => unknown): unknown => {
		try {
			return f();
		} catch (err) {
			return err;
		}
	};

	it('below the floor runs nothing and gives no verdict: a coded 503 naming the Node, and a warning', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		for (const node of ['24.22.0', '24.22.9', '22.20.0', '25.9.0', '26.11.0']) {
			warn.mockClear();
			const { stored, reads } = storedRun();
			const err = thrownBy(() => reproduceStored(stored, node));
			expect(err, node).toBeInstanceOf(ApiError);
			expect(err, node).toMatchObject({ status: 503, code: 'reproduce_node_below_floor' });
			expect((err as ApiError).message).toContain(`it runs Node ${node}, without a fix that Node ${NODE_FLOOR} has`);
			expect((err as ApiError).message).toContain('The run was not re-run');
			expect(reads(), node).toBe(0);
			expect(warn.mock.calls.map(([line]) => JSON.parse(line as string) as unknown), node).toEqual([
				{ event: 'run_reproduce_node_below_floor', projectId: 'p1', runId: 'r1', node, floor: NODE_FLOOR, engine: ENGINE_VERSION }
			]);
		}
	});

	it('treats a version it can’t read as below the floor, and repeats none of its text', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const err = thrownBy(() => reproduceStored(storedRun().stored, 'v24.x <script>')) as ApiError;
		expect(err).toMatchObject({ status: 503, code: 'reproduce_node_below_floor' });
		expect(err.message).toContain('Node unknown');
		expect(err.message + String(warn.mock.calls[0]![0])).not.toContain('script');
	});

	it('hands the input to the engine from the floor up (positive control)', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		for (const node of [NODE_FLOOR, '24.24.0', NODE_26_FLOOR, '27.0.0']) {
			const { stored, reads } = storedRun();
			expect(reproduceStored(stored, node).status, node).toBe('failed');
			expect(reads(), node).toBeGreaterThan(0);
		}
		expect(warn).not.toHaveBeenCalled();
	});
});
