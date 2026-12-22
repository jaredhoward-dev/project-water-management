// The node table's controls under its sticky header, name and Remove columns (coveredInputs.ts, issue #980), with fake
// observers and boxes: no layout here. The browser side (what a pointer hits, Tab, axe) is e2e/tests/scenarios-page.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COVERED, coverInsets, coveredInputs, markCovered, rootMargins } from './coveredInputs';

const box = { left: 100, top: 50, width: 800 };

describe('coverInsets', () => {
	it('is how far each sticky part reaches into the box, rounded up to a whole pixel', () => {
		expect(coverInsets(box, { headBottom: 120.4, nameRight: 270.2, removeLeft: 865.5 })).toEqual({ top: 71, left: 171, right: 35 });
	});
	it('is 0 for a part the table does not have, or that is not sticky (a view-only table, the phone cards)', () => {
		expect(coverInsets(box, { headBottom: 120, nameRight: 270, removeLeft: null })).toEqual({ top: 70, left: 170, right: 0 });
		expect(coverInsets(box, { headBottom: null, nameRight: null, removeLeft: null })).toEqual({ top: 0, left: 0, right: 0 });
	});
});

describe('rootMargins', () => {
	it('leaves out 24 px beside each sticky edge, so only a control showing 24 px or more reaches the rest', () => {
		expect(rootMargins({ top: 70, left: 170, right: 34 }).scrolling).toBe('-94px -58px 0px -194px');
	});
	it('counts the header alone for the controls in the sticky columns, which never pass under them', () => {
		expect(rootMargins({ top: 70, left: 170, right: 34 }).pinned).toBe('-94px 0px 0px 0px');
	});
	it('leaves out nothing on a side with no sticky part', () => {
		expect(rootMargins({ top: 70, left: 170, right: 0 }).scrolling).toBe('-94px 0px 0px -194px');
		expect(rootMargins({ top: 0, left: 0, right: 0 })).toEqual({ scrolling: '0px 0px 0px 0px', pinned: '0px 0px 0px 0px' });
	});
});

class FakeControl {
	attrs = new Set<string>();
	constructor(readonly pinned = false) {}
	closest() {
		return this.pinned ? {} : null;
	}
	toggleAttribute(name: string, on: boolean) {
		if (on) this.attrs.add(name);
		else this.attrs.delete(name);
	}
	removeAttribute(name: string) {
		this.attrs.delete(name);
	}
}

describe('markCovered', () => {
	it('marks a control that left the open part, and clears it when it comes back', () => {
		const c = new FakeControl();
		markCovered([{ target: c as unknown as Element, isIntersecting: false }]);
		expect(c.attrs.has(COVERED)).toBe(true);
		markCovered([{ target: c as unknown as Element, isIntersecting: true }]);
		expect(c.attrs.has(COVERED)).toBe(false);
	});
});

describe('coveredInputs', () => {
	const inters: { margin: string; seen: Set<unknown>; live: boolean }[] = [];
	const resizes: (() => void)[] = [];
	const mutations: (() => void)[] = [];
	const live = () => inters.filter((o) => o.live);

	beforeEach(() => {
		inters.length = resizes.length = mutations.length = 0;
		vi.stubGlobal(
			'IntersectionObserver',
			class {
				rec: (typeof inters)[number];
				constructor(_cb: unknown, opts: { rootMargin: string }) {
					this.rec = { margin: opts.rootMargin, seen: new Set(), live: true };
					inters.push(this.rec);
				}
				observe(el: unknown) {
					this.rec.seen.add(el);
				}
				unobserve(el: unknown) {
					this.rec.seen.delete(el);
				}
				disconnect() {
					this.rec.live = false;
				}
			}
		);
		vi.stubGlobal(
			'ResizeObserver',
			class {
				constructor(cb: () => void) {
					resizes.push(cb);
				}
				observe() {}
				disconnect() {}
			}
		);
		vi.stubGlobal(
			'MutationObserver',
			class {
				constructor(cb: () => void) {
					mutations.push(cb);
				}
				observe() {}
				disconnect() {}
			}
		);
		vi.stubGlobal('getComputedStyle', (el: { position: string }) => ({ position: el.position }));
	});
	afterEach(() => vi.unstubAllGlobals());

	function table(controls: FakeControl[]) {
		const part = (position: string, rect: object) => ({ position, getBoundingClientRect: () => rect });
		const parts = {
			thead: part('sticky', { bottom: 121 }),
			'thead th.sticky': part('sticky', { right: 271 }),
			'thead th.rm': part('sticky', { left: 867 })
		};
		const vars = new Map<string, string>();
		const wrap = {
			clientLeft: 1,
			clientTop: 1,
			clientWidth: 800,
			style: { setProperty: (k: string, v: string) => vars.set(k, v) },
			getBoundingClientRect: () => ({ left: 100, top: 50 }),
			querySelector: (s: keyof typeof parts) => parts[s],
			querySelectorAll: () => controls
		};
		return { wrap: wrap as unknown as HTMLElement, parts, vars };
	}

	it('watches each control against its own open part and gives the CSS the sticky sizes', () => {
		const field = new FakeControl();
		const name = new FakeControl(true);
		const { wrap, vars } = table([field, name]);
		coveredInputs(wrap);
		resizes[0]!();
		expect(live().map((o) => [o.margin, [...o.seen]])).toEqual([
			['-94px -58px 0px -194px', [field]],
			['-94px 0px 0px 0px', [name]]
		]);
		expect(Object.fromEntries(vars)).toEqual({ '--cover-top': '70px', '--cover-left': '170px', '--cover-right': '34px' });
	});

	it('picks up controls added later and lets removed ones go', () => {
		const [a, b] = [new FakeControl(), new FakeControl()];
		const controls = [a];
		const { wrap } = table(controls);
		coveredInputs(wrap);
		resizes[0]!();
		controls.splice(0, 1, b);
		mutations[0]!();
		expect([...live()[0]!.seen]).toEqual([b]);
	});

	it('starts over only when a sticky size changes, and clears every mark once nothing is sticky (the phone cards)', () => {
		const c = new FakeControl();
		const { wrap, parts } = table([c]);
		coveredInputs(wrap);
		resizes[0]!();
		resizes[0]!();
		expect(inters).toHaveLength(2);
		c.attrs.add(COVERED);
		for (const p of Object.values(parts)) p.position = 'static';
		resizes[0]!();
		expect(live()).toHaveLength(0);
		expect(c.attrs.has(COVERED)).toBe(false);
	});

	it('stops watching when the table goes', () => {
		const { wrap } = table([new FakeControl()]);
		const stop = coveredInputs(wrap);
		resizes[0]!();
		stop();
		expect(live()).toHaveLength(0);
	});
});
