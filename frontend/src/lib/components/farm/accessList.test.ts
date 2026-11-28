import { describe, expect, it, vi } from 'vitest';
import type { FarmAccessPerson } from '#lib/api/index.js';
import { FarmAccessList } from './accessList.svelte';

/** A promise answered by hand, so a test chooses which farm's answer comes back first. */
function deferred<T>() {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
	return { promise, resolve, reject };
}

const person = (name: string) => ({ name, role: 'farmer' }) as unknown as FarmAccessPerson;

describe('FarmAccessList (the river card’s who-can-see list)', () => {
	it('asks once per farm and keeps the list while that farm is shown', async () => {
		const fetch = vi.fn(async () => [person('A')]);
		const list = new FarmAccessList(fetch);
		await list.load('p', 'n1');
		await list.load('p', 'n1');
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(list.people).toEqual([person('A')]);
	});

	it('drops the last farm’s list when another farm is shown, and asks for the new one', async () => {
		const fetch = vi.fn(async (_p: string, n: string) => [person(n)]);
		const list = new FarmAccessList(fetch);
		await list.load('p', 'n1');
		list.show('p', 'n2');
		expect(list.people).toBeNull();
		await list.load('p', 'n2');
		expect(list.people).toEqual([person('n2')]);
	});

	it('never lets a late answer for the farm left behind land on the new farm', async () => {
		const pending: Record<string, ReturnType<typeof deferred<FarmAccessPerson[]>>> = {};
		const list = new FarmAccessList((_p, n) => (pending[n] = deferred<FarmAccessPerson[]>()).promise);
		const first = list.load('p', 'n1');
		list.show('p', 'n2');
		pending.n1!.resolve([person('n1')]);
		await first;
		expect(list.people).toBeNull();
		const second = list.load('p', 'n2');
		pending.n2!.resolve([person('n2')]);
		await second;
		expect(list.people).toEqual([person('n2')]);
	});

	it('never lets a late failure for the farm left behind mark the new farm failed', async () => {
		const pending: Record<string, ReturnType<typeof deferred<FarmAccessPerson[]>>> = {};
		const list = new FarmAccessList((_p, n) => (pending[n] = deferred<FarmAccessPerson[]>()).promise);
		const first = list.load('p', 'n1');
		list.show('p', 'n2');
		pending.n1!.reject(new Error('offline'));
		await first;
		expect(list.failed).toBe(false);
	});

	it('says the shown farm’s own failure, and asks again next time', async () => {
		const fetch = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([person('A')]);
		const list = new FarmAccessList(fetch);
		await list.load('p', 'n1');
		expect([list.people, list.failed]).toEqual([null, true]);
		await list.load('p', 'n1');
		expect([list.people, list.failed]).toEqual([[person('A')], false]);
	});
});
