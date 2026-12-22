// The node table's controls under its sticky parts (issue #980). The table scrolls under its header and its name and
// Remove columns, so a control can show a sliver beside them, too small to press (WCAG 2.5.8 asks for 24 px). A control
// showing less than 24 px, across or down, is marked `data-covered`, and NetworkTab.svelte's CSS puts it under its own
// cell: a pointer gets the cell, while the control keeps its place, its look, its Tab stop and its name (`inert` or
// `visibility: hidden` would drop the last two). Focus then scrolls it clear of the sticky parts, by the
// scroll-margin the sizes set here (`--cover-*`) give it.
//
// IntersectionObserver rather than a scroll listener: the browser calls back only when a control crosses the 24 px line.

export const COVERED = 'data-covered';
/** The least of a control that must show for it to be a target: WCAG 2.5.8's 24 px. */
const MIN_TARGET = 24;
const CONTROLS = 'tbody :is(input, select, button, a)';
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

function measure(wrap: HTMLElement): Insets {
	const rect = wrap.getBoundingClientRect();
	const sticky = (selector: string) => {
		const el = wrap.querySelector(selector);
		return el && getComputedStyle(el).position === 'sticky' ? el.getBoundingClientRect() : null;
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

/** Attach to the node table's scrolling box: `{@attach coveredInputs}`. */
export function coveredInputs(wrap: HTMLElement): () => void {
	let key = '';
	let scrolling: IntersectionObserver | undefined;
	let pinned: IntersectionObserver | undefined;
	const watched = new Set<Element>();

	const observerFor = (el: Element) => (el.closest(PINNED) ? pinned : scrolling);
	/** Watch the controls in the table now (a row or a cell's control comes and goes with the edits). */
	const sync = () => {
		if (!scrolling) return;
		const now = new Set(wrap.querySelectorAll(CONTROLS));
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
		const insets = measure(wrap);
		const next = `${insets.top} ${insets.left} ${insets.right}`;
		if (next === key) return;
		key = next;
		stop();
		for (const side of ['top', 'left', 'right'] as const) wrap.style.setProperty(`--cover-${side}`, `${insets[side]}px`);
		if (!insets.top && !insets.left && !insets.right) {
			// The phone's cards: nothing is sticky, so nothing is covered.
			for (const el of wrap.querySelectorAll(CONTROLS)) el.removeAttribute(COVERED);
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
	return () => {
		sizes.disconnect();
		rows.disconnect();
		stop();
	};
}
