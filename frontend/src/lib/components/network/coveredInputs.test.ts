// The node table's controls under its sticky header, name and Remove columns (coveredInputs.ts, issue #980), with fake
// observers and boxes: no layout here. The browser side (what a pointer hits, Tab, axe) is e2e/tests/scenarios-page.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COVERED, coverInsets, coveredInputs, markCovered, rootMargins, scrollClear } from './coveredInputs';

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
	/** `overlay`: the dialog the control is in, inside the table or round the whole of it. */
	constructor(
		readonly pinned = false,
		readonly overlay: 'in the table' | 'round the table' | null = null
	) {}
	closest(selector: string) {
		if (selector.includes('dialog')) return this.overlay;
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

describe('scrollClear', () => {
	// The open part: x 271 to 867, y 121 to 451.
	const insets = { top: 70, left: 170, right: 34 };
	const scrolled = (rect: { left: number; top: number; right: number; bottom: number }, inside = '') => {
		const wrap = { clientLeft: 1, clientTop: 1, clientWidth: 800, clientHeight: 400, scrollLeft: 100, scrollTop: 100, getBoundingClientRect: () => ({ left: 100, top: 50 }) };
		const el = { getBoundingClientRect: () => rect, closest: (s: string) => (inside && s.includes(inside) ? {} : null) };
		scrollClear(wrap as unknown as HTMLElement, el as unknown as Element, insets);
		return [wrap.scrollLeft - 100, wrap.scrollTop - 100];
	};
	it('leaves a control that is already clear where it is', () => {
		expect(scrolled({ left: 300, top: 200, right: 380, bottom: 224 })).toEqual([0, 0]);
	});
	it('brings one out from under the name column, the Remove column and the header, with 4 px for the focus ring', () => {
		expect(scrolled({ left: 195, top: 200, right: 275, bottom: 224 })).toEqual([-80, 0]);
		expect(scrolled({ left: 863, top: 200, right: 943, bottom: 224 })).toEqual([80, 0]);
		expect(scrolled({ left: 300, top: 103, right: 380, bottom: 127 })).toEqual([0, -22]);
		expect(scrolled({ left: 195, top: 103, right: 275, bottom: 127 })).toEqual([-80, -22]);
	});
	it('never scrolls sideways for a control in a sticky column, nor down for one in the header', () => {
		expect(scrolled({ left: 120, top: 103, right: 200, bottom: 127 }, 'th.sticky')).toEqual([0, -22]);
		expect(scrolled({ left: 195, top: 90, right: 219, bottom: 114 }, 'thead')).toEqual([-80, 0]);
	});
});

describe('coveredInputs', () => {
	const doc = new EventTarget();
	const inters: { margin: string; seen: Set<unknown>; live: boolean }[] = [];
	const resizes: (() => void)[] = [];
	const mutations: (() => void)[] = [];
	const live = () => inters.filter((o) => o.live);

	beforeEach(() => {
		vi.stubGlobal('document', doc);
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
		const part = (position: string, rect: object) => ({ position, getBoundingClientRect: () => rect, getClientRects: () => ({ length: 1 }) });
		const parts = {
			thead: part('sticky', { bottom: 121 }),
			'thead th.sticky': part('sticky', { right: 271 }),
			'thead th.rm': part('sticky', { left: 867 })
		};
		const wrap = Object.assign(new EventTarget(), {
			clientLeft: 1,
			clientTop: 1,
			clientWidth: 800,
			clientHeight: 400,
			scrollLeft: 100,
			scrollTop: 0,
			getBoundingClientRect: () => ({ left: 100, top: 50 }),
			contains: (el: unknown) => el === 'in the table',
			querySelector: (s: keyof typeof parts) => parts[s],
			querySelectorAll: () => controls
		});
		return { wrap: wrap as unknown as HTMLElement, parts };
	}

	it('watches each control against its own open part', () => {
		const field = new FakeControl();
		const name = new FakeControl(true);
		const { wrap } = table([field, name]);
		coveredInputs(wrap);
		resizes[0]!();
		expect(live().map((o) => [o.margin, [...o.seen]])).toEqual([
			['-94px -58px 0px -194px', [field]],
			['-94px 0px 0px 0px', [name]]
		]);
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
		// As a phone has it: the header isn't drawn, so its parts have no boxes and a rect of zeros, yet still compute as
		// sticky, and the page is scrolled down past the box's top.
		for (const p of Object.values(parts)) p.getClientRects = () => ({ length: 0 });
		for (const p of Object.values(parts)) p.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0 });
		wrap.getBoundingClientRect = () => ({ left: 10, top: -2000 }) as DOMRect;
		resizes[0]!();
		expect(live()).toHaveLength(0);
		expect(c.attrs.has(COVERED)).toBe(false);
	});

	it('leaves alone the controls of a dialog opened from a row (the notes), but not a table that is itself in a dialog (the grid modal)', () => {
		const note = new FakeControl(true, 'in the table');
		const field = new FakeControl(false, 'round the table');
		const { wrap } = table([note, field]);
		coveredInputs(wrap);
		resizes[0]!();
		expect(live().map((o) => [...o.seen])).toEqual([[field], []]);
		const e = new Event('focusin');
		Object.defineProperty(e, 'target', { value: Object.assign(note, { getBoundingClientRect: () => ({ left: 0, top: 0, right: 80, bottom: 24 }) }) });
		wrap.scrollTop = 100;
		wrap.dispatchEvent(e);
		expect(wrap.scrollTop).toBe(100);
	});

	it('scrolls a control focused by the keyboard or a script clear, but not one being pressed', () => {
		const { wrap } = table([]);
		const stop = coveredInputs(wrap);
		resizes[0]!();
		const focus = () => {
			wrap.scrollLeft = 100;
			const e = new Event('focusin');
			Object.defineProperty(e, 'target', { value: { closest: () => null, getBoundingClientRect: () => ({ left: 195, top: 200, right: 275, bottom: 224 }) } });
			wrap.dispatchEvent(e);
			return wrap.scrollLeft;
		};
		expect(focus()).toBe(20);
		doc.dispatchEvent(new Event('pointerdown'));
		expect(focus()).toBe(100);
		doc.dispatchEvent(new Event('click'));
		expect(focus()).toBe(20);
		// A press dragged off its control has no click: the next key ends it.
		doc.dispatchEvent(new Event('pointerdown'));
		doc.dispatchEvent(new Event('keydown'));
		expect(focus()).toBe(20);
		stop();
		expect(focus()).toBe(100);
	});

	it('stops watching when the table goes', () => {
		const { wrap } = table([new FakeControl()]);
		const stop = coveredInputs(wrap);
		resizes[0]!();
		stop();
		expect(live()).toHaveLength(0);
	});
});
