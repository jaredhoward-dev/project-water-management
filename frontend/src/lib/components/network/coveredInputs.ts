// The node table's controls under its sticky parts (issue #980). The table scrolls under its header and its name and
// Remove columns, so a control can show a sliver beside them, too small to press (WCAG 2.5.8 asks for 24 px). A control
// showing less than 24 px, across or down, is marked `data-covered`, and NetworkTab.svelte's CSS puts it under its own
// cell: a pointer gets the cell, while the control keeps its place, its look, its Tab stop and its name (`inert` or
// `visibility: hidden` would drop the last two). Focus from the keyboard then scrolls it clear of the sticky parts, here
// and not by a `scroll-margin`: Chromium doesn't scroll sideways to a control with 32 px or more inside the box, and it
// counts what lies under a sticky part as inside, so a control wholly under the name column stayed there.
//
// IntersectionObserver rather than a scroll listener: the browser calls back only when a control crosses the 24 px line.

import { inViewDelta } from './scroll';

export const COVERED = 'data-covered';
/** The least of a control that must show for it to be a target: WCAG 2.5.8's 24 px. */
const MIN_TARGET = 24;
const CONTROLS = 'tbody :is(input, select, button, a)';
/** Drawn over the page, not in the table, though its markup is in a row (the notes drawer) or a heading (a ⓘ's bubble). */
const OVERLAY = 'dialog, [popover]';
/** The cells that stay put sideways: only the header covers their controls. */
const PINNED = 'th.sticky, td.rm';

export interface Insets {
	top: number;
	left: number;
	right: number;
}

/** How far each sticky part reaches into the scrolling box (its inner edge: no border, no scrollbar); null is a part that isn't there. */
export function coverInsets(
	box: { left: number; top: number; width: number },
	parts: { headBottom: number | null; nameRight: number | null; removeLeft: number | null }
): Insets {
	const reach = (px: number | null) => (px === null ? 0 : Math.max(0, Math.ceil(px)));
	return {
		top: reach(parts.headBottom === null ? null : parts.headBottom - box.top),
		left: reach(parts.nameRight === null ? null : parts.nameRight - box.left),
		right: reach(parts.removeLeft === null ? null : box.left + box.width - parts.removeLeft)
	};
}

/**
 * The observers' rootMargins: the box less each sticky part and 24 px beside it. A control reaches what is left
 * exactly when at least 24 px of it shows past the part. (The box's foot has no sticky part.)
 */
export function rootMargins({ top, left, right }: Insets): { scrolling: string; pinned: string } {
	const cut = (inset: number) => (inset > 0 ? `-${inset + MIN_TARGET}px` : '0px');
	return { scrolling: `${cut(top)} ${cut(right)} 0px ${cut(left)}`, pinned: `${cut(top)} 0px 0px 0px` };
}

export function markCovered(entries: Pick<IntersectionObserverEntry, 'target' | 'isIntersecting'>[]) {
	for (const e of entries) e.target.toggleAttribute(COVERED, !e.isIntersecting);
}

/** Is `el` in an overlay opened from the table? The table may itself be in one (the grid modal), which doesn't count. */
function inOverlay(wrap: HTMLElement, el: Element): boolean {
	const overlay = el.closest(OVERLAY);
	return !!overlay && wrap.contains(overlay);
}

const controlsOf = (wrap: HTMLElement) => [...wrap.querySelectorAll(CONTROLS)].filter((el) => !inOverlay(wrap, el));

function measure(wrap: HTMLElement): Insets {
	const rect = wrap.getBoundingClientRect();
	const sticky = (selector: string) => {
		const el = wrap.querySelector(selector);
		// On a phone the header isn't drawn, yet it still computes as sticky, with a rect of zeros.
		return el && el.getClientRects().length > 0 && getComputedStyle(el).position === 'sticky' ? el.getBoundingClientRect() : null;
	};
	return coverInsets(
		{ left: rect.left + wrap.clientLeft, top: rect.top + wrap.clientTop, width: wrap.clientWidth },
		{
			headBottom: sticky('thead')?.bottom ?? null,
			nameRight: sticky('thead th.sticky')?.right ?? null,
			removeLeft: sticky('thead th.rm')?.left ?? null
		}
	);
}

/** Room for the focus ring past a sticky part. */
const RING = 4;

/** Scrolls the box so that the whole of `el` is clear of its sticky parts: a control in a sticky column moves only down or up, one in the header only sideways. */
export function scrollClear(wrap: HTMLElement, el: Element, { top, left, right }: Insets) {
	const rect = wrap.getBoundingClientRect();
	const x = rect.left + wrap.clientLeft;
	const y = rect.top + wrap.clientTop;
	const open = { left: x + left, top: y + top, right: x + wrap.clientWidth - right, bottom: y + wrap.clientHeight };
	const { dx, dy } = inViewDelta(open, el.getBoundingClientRect(), RING);
	if (dx && !el.closest(PINNED)) wrap.scrollLeft += dx;
	if (dy && !el.closest('thead')) wrap.scrollTop += dy;
}

/** Attach to the node table's scrolling box: `{@attach coveredInputs}`. */
export function coveredInputs(wrap: HTMLElement): () => void {
	let insets: Insets = { top: 0, left: 0, right: 0 };
	let key = '';
	let scrolling: IntersectionObserver | undefined;
	let pinned: IntersectionObserver | undefined;
	const watched = new Set<Element>();

	const observerFor = (el: Element) => (el.closest(PINNED) ? pinned : scrolling);
	/** Watch the controls in the table now (a row or a cell's control comes and goes with the edits). */
	const sync = () => {
		if (!scrolling) return;
		const now = new Set(controlsOf(wrap));
		for (const el of watched) {
			if (now.has(el)) continue;
			scrolling.unobserve(el);
			pinned?.unobserve(el);
			watched.delete(el);
		}
		for (const el of now) {
			if (watched.has(el)) continue;
			watched.add(el);
			observerFor(el)?.observe(el);
		}
	};
	const stop = () => {
		scrolling?.disconnect();
		pinned?.disconnect();
		scrolling = pinned = undefined;
		watched.clear();
	};
	const start = () => {
		insets = measure(wrap);
		const next = `${insets.top} ${insets.left} ${insets.right}`;
		if (next === key) return;
		key = next;
		stop();
		if (!insets.top && !insets.left && !insets.right) {
			// The phone's cards: nothing is sticky, so nothing is covered.
			for (const el of controlsOf(wrap)) el.removeAttribute(COVERED);
			return;
		}
		const margins = rootMargins(insets);
		scrolling = new IntersectionObserver(markCovered, { root: wrap, rootMargin: margins.scrolling });
		pinned = new IntersectionObserver(markCovered, { root: wrap, rootMargin: margins.pinned });
		sync();
	};

	// A ResizeObserver calls back once on observe, which is the first start().
	const sizes = new ResizeObserver(start);
	for (const el of [wrap, ...['thead', 'thead th.sticky', 'thead th.rm'].map((s) => wrap.querySelector(s))]) if (el) sizes.observe(el);
	// A row, a control, or the Remove column (a table that becomes editable) came or went.
	const rows = new MutationObserver(() => {
		start();
		sync();
	});
	rows.observe(wrap, { childList: true, subtree: true });
	// A press leaves the table where it is: scrolled under the pointer, the press would end on another control. The
	// focus comes after pointerdown (mouse) or pointerup (touch) and before click, so the press lasts until its click.
	let pressing = false;
	const press = (e: Event) => (pressing = e.type === 'pointerdown');
	const PRESS = ['pointerdown', 'click', 'pointercancel', 'keydown'];
	for (const type of PRESS) document.addEventListener(type, press, true);
	const focused = (e: Event) => {
		const el = e.target as Element;
		if (!pressing && el !== wrap && (insets.top || insets.left || insets.right) && !inOverlay(wrap, el)) scrollClear(wrap, el, insets);
	};
	wrap.addEventListener('focusin', focused);
	return () => {
		for (const type of PRESS) document.removeEventListener(type, press, true);
		wrap.removeEventListener('focusin', focused);
		sizes.disconnect();
		rows.disconnect();
		stop();
	};
}
