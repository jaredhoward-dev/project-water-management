<script module lang="ts">
	// The last element that had the focus, <body> aside. A link that opens a dialog through the URL
	// (`?settings=1`, `?grid=…`, `?new=1`) loses the focus to <body> when SvelteKit's navigation resets
	// it, before the dialog opens, so the dialog had nothing to hand it back to and closing it left the
	// focus at the top of the page.
	let lastFocused: HTMLElement | null = null;
	if (typeof document !== 'undefined')
		document.addEventListener(
			'focusin',
			(e) => {
				if (e.target instanceof HTMLElement && e.target !== document.body) lastFocused = e.target;
			},
			true
		);
</script>

<script lang="ts">
	// Thin wrapper over the native <dialog> (focus trap, Esc to close, backdrop).
	import type { Snippet } from 'svelte';
	import { escapeIsFor } from './dialogEscape';

	let {
		open = $bindable(false),
		title,
		// A wider dialog (720px), for content like a data table that doesn't fit the default 440px.
		wide = false,
		// Near full-viewport, for a big data table: the body becomes a flex column so a child
		// with `flex: 1; min-height: 0` takes the remaining height and scrolls on its own.
		full = false,
		// A sheet down the right edge, full height, for editing one thing beside the page
		// (the per-farm planted areas, crops/FarmCropsDrawer.svelte). Full width on a phone.
		side = false,
		// A side sheet wide enough for a long form in sections, three fields to a row
		// (a node's form, network/NetworkTab.svelte). Full width on a phone, like any side sheet.
		extraWide = false,
		// Leave the body's inputs at their own widths: a grid shown as it is (model/GridModal.svelte).
		keepInputs = false,
		// Fixed under the title, above the scrolling body (a side sheet's picker), so nothing scrolls under it.
		subhead,
		// Open beside this element (the button that opened it) instead of centred, so the
		// pointer barely moves (workspace/SectionsMenu.svelte). Centred on a phone.
		anchor,
		// Asked before Escape or the close button closes it; false keeps it open (Add data's "discard the file?").
		// May answer later (a promise), when it asks in the app's own confirm dialog.
		beforeclose,
		// The ✕ in the corner. A question (ConfirmDialog) leaves it out: its Cancel button is the way out.
		closeButton = true,
		// A question that needs an answer (ConfirmDialog): role alertdialog, described by its body.
		alert = false,
		children,
		actions
	}: {
		open?: boolean;
		title: string;
		wide?: boolean;
		full?: boolean;
		side?: boolean;
		extraWide?: boolean;
		keepInputs?: boolean;
		subhead?: Snippet;
		anchor?: HTMLElement;
		beforeclose?: () => boolean | Promise<boolean>;
		closeButton?: boolean;
		alert?: boolean;
		children: Snippet;
		actions: Snippet;
	} = $props();

	let el: HTMLDialogElement | undefined = $state();
	let anchored = $state(false);
	const titleId = `dlg-${Math.random().toString(36).slice(2, 9)}`;
	const bodyId = `${titleId}-body`;

	// What had the focus when it opened: the native dialog hands it back on close(). When that was
	// <body> (a link's navigation reset it, see lastFocused), the element that had it before.
	let opener: HTMLElement | null = null;
	// Shown, and its `close` event not handled yet: the hand-back below is still owed (see the teardown).
	let closeOwed = false;

	$effect(() => {
		if (!el) return;
		if (open && !el.open) {
			const active = document.activeElement;
			opener =
				active instanceof HTMLElement && active !== document.body
					? active
					: lastFocused?.isConnected && !el.contains(lastFocused) && !lastFocused.closest('dialog:not([open])')
						? lastFocused
						: null;
			el.showModal();
			closeOwed = true;
			place(el);
			// Chromium makes a scrolling container keyboard-focusable, and showModal() then focuses the
			// scrolling body itself when its content overflows: hand the focus to the first real control.
			if (document.activeElement === el.querySelector(`#${CSS.escape(bodyId)}`)) firstControl(el)?.focus();
		} else if (!open && el.open) el.close();
	});

	/** The dialog's first control a person would act on (what showModal() focuses when the body doesn't scroll). */
	function firstControl(d: HTMLDialogElement): HTMLElement | null {
		const sel = 'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
		return [...d.querySelectorAll<HTMLElement>(sel)].find((x) => x.offsetParent !== null || x.getClientRects().length > 0) ?? null;
	}

	// A caller that removes the dialog as it closes (`{#if open}` round a lazy
	// dialog: the sign-off, SignoffSection.svelte) takes it out of the page
	// while it is still open, and a removed dialog hands the focus to nobody:
	// it fell to <body>, and the next Tab started from the top of the page.
	// Put it back on the opener, as close() would have.
	// The same for one removed after it closed but before its `close` event ran (the browser fires it
	// from a queued task, and a removed dialog's event no longer reaches `onclose` as this one's): the
	// grid modal, whose `{#if}` follows the URL, once SvelteKit 3.5.3 stopped waiting on the error
	// pages before a navigation and the URL drop took the dialog out ahead of that task. The hand-back
	// `onclose` does is done here, so it never depends on which of the two comes first.
	$effect(() => {
		const d = el;
		if (!d) return;
		return () => {
			// Svelte removes the DOM before teardowns run, so an open `d` here is already detached.
			if (!d.open && !closeOwed) return;
			closeOwed = false;
			const active = document.activeElement;
			if (opener?.isConnected && (!active || active === document.body || d.contains(active))) opener.focus();
		};
	});

	/** Beside `anchor` (to its right, top-aligned), kept 8 px inside the viewport. */
	function place(d: HTMLDialogElement) {
		anchored = !!anchor && window.innerWidth > 640;
		if (!anchor || !anchored) return;
		const a = anchor.getBoundingClientRect();
		const r = d.getBoundingClientRect();
		const left = Math.max(8, Math.min(a.right + 8, window.innerWidth - r.width - 8));
		const top = Math.max(8, Math.min(a.top, window.innerHeight - r.height - 8));
		d.style.left = `${left}px`;
		d.style.top = `${top}px`;
	}

	// Escape closes the dialog at once, but the browser fires `close` from a
	// queued task, so `open` would stay true until it runs, and a trigger
	// pressed in that gap (Escape, then Enter on the button that opened it)
	// sets `open` to the true it already is: nothing reopens. `cancel` comes
	// synchronously with the Escape, so follow it too. Only the dialog's own:
	// a file input's `cancel` (its picker dismissed) bubbles up to here.
	// With a `beforeclose`, a `cancel` that still comes (the window's keydown
	// below prevents Escape's) asks it too, rather than closing unasked.
	function oncancel(e: Event) {
		if (e.target !== el || e.defaultPrevented) return;
		if (beforeclose) {
			e.preventDefault();
			requestClose();
			return;
		}
		open = false;
	}

	// The browser fires `close` from a queued task. If the dialog was closed and shown again before
	// that task ran (a question answered, the next one asked at once: the leave guard's Stay, then
	// Back again), the stale event would set `open = false` and shut the new one. Only a dialog
	// that really is closed follows it, and only while it is still this one's: a caller that
	// removes the dialog as it closes (`{#if}` round it, the grid modal) and shows a new one before
	// the event runs (a grid link pressed as the grid closes) had the removed dialog's event, its
	// `el` already cleared, set the binding the new one shares to false, shutting it.
	function onclose(e: Event) {
		if (!el || e.currentTarget !== el || el.open) return;
		open = false;
		closeOwed = false;
		// The native dialog hands the focus back to what had it when it opened; with nothing to hand it to
		// (<body> after a link's navigation) it stays on the closed dialog's control: the opener instead,
		// unless something outside took the focus meanwhile.
		const active = document.activeElement;
		if ((!active || active === document.body || el?.contains(active)) && opener?.isConnected) opener.focus();
	}

	/** Close unless `beforeclose` says no. */
	let asking = false;
	async function requestClose() {
		if (!beforeclose) {
			open = false;
			return;
		}
		// One question at a time: a second Escape while it is up does nothing.
		if (asking) return;
		asking = true;
		try {
			if (await beforeclose()) open = false;
		} finally {
			asking = false;
		}
	}

	// With a `beforeclose`, Escape is handled here rather than through `cancel`:
	// once a page has refused one `cancel` with no click since, Chrome closes on
	// the next Escape without firing it, so the question would be skipped.
	// Listened for on the window, not the dialog: when the focus has fallen out
	// of the dialog to <body> (a control that had it was disabled) the key never
	// reaches the dialog. A key from inside another dialog (the question
	// `beforeclose` asks, stacked on this one, or a dialog nested inside
	// this one's DOM) is that dialog's.
	function onkeydown(e: KeyboardEvent) {
		if (!beforeclose || !open || !el?.open || e.key !== 'Escape' || e.defaultPrevented) return;
		// The innermost dialog round the key's target takes it (dialogEscape.ts): not one stacked beside this
		// (the question `beforeclose` asks), nor one nested in it (a paste dialog over a grid, issue #931).
		const t = e.target instanceof Node ? e.target : null;
		if (!escapeIsFor(el, t, document.body, document.documentElement)) return;
		e.preventDefault();
		requestClose();
	}
</script>

<svelte:window {onkeydown} />

<dialog
	bind:this={el}
	class:wide
	class:full
	class:side
	class:extra-wide={extraWide}
	class:anchored
	class:keep-inputs={keepInputs}
	aria-labelledby={titleId}
	role={alert ? 'alertdialog' : undefined}
	aria-describedby={alert ? bodyId : undefined}
	{oncancel}
	{onclose}
>
	<h2 id={titleId}>{title}</h2>
	{#if subhead}<div class="subhead">{@render subhead()}</div>{/if}
	<div class="body" id={bodyId}>{@render children()}</div>
	<div class="actions">{@render actions()}</div>
	<!-- A visible way out for people who don't know Esc closes it. Last in the DOM so
	     showModal() still focuses the dialog's first real control; drawn top right. -->
	{#if closeButton}
		<button type="button" class="x" aria-label="Close dialog" title="Close (Esc)" onclick={requestClose}>
			<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" /></svg>
		</button>
	{/if}
</dialog>

<style>
	dialog {
		border: 1px solid var(--overlay-border);
		border-radius: var(--radius);
		background: var(--surface);
		color: var(--text);
		padding: 1.25rem;
		/* 100 % of the viewport the modal sits in, not 100vw: vw includes a
		   classic scrollbar (the page always shows one), so the dialog came
		   out off-centre with uneven gutters. max-width: none drops the
		   browser's own cap (calc(100% − 6px − 2em)), which made it narrower
		   than the page gutter on a phone. */
		max-width: none;
		width: min(440px, calc(100% - 2 * var(--gutter)));
		max-height: calc(100vh - 2rem);
		/* The visible height on a phone, whose 100vh runs under the browser's toolbar and hid the action row. */
		max-height: calc(100dvh - 2rem);
		overflow-y: auto;
		box-shadow: var(--overlay-shadow);
	}
	/* Beside its anchor (see place()): the inline left/top do the positioning. */
	dialog.anchored {
		margin: 0;
		right: auto;
		bottom: auto;
	}
	dialog.wide {
		width: min(720px, calc(100% - 2 * var(--gutter)));
	}
	dialog.full {
		width: min(1600px, calc(100% - 2 * var(--gutter)));
		height: calc(100vh - 2rem);
		height: calc(100dvh - 2rem);
		overflow: hidden;
	}
	dialog.full[open] {
		display: flex;
		flex-direction: column;
	}
	dialog.full .body {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
	}
	dialog.side {
		margin: 0 0 0 auto;
		width: min(480px, 100%);
		height: 100%;
		max-height: 100%;
		border-width: 0 0 0 1px;
		border-radius: 0;
	}
	dialog.side.wide {
		width: min(640px, 100%);
	}
	dialog.side.extra-wide {
		width: min(920px, 100%);
	}
	dialog.side[open] {
		display: flex;
		flex-direction: column;
	}
	.subhead {
		margin: 0 0 0.75rem;
	}
	/* The body scrolls; the title and the actions (a save row) stay in view. Clipped, not
	   hidden: a hidden box is still a scroll container, so a scrollIntoView near the end of
	   the body scrolled the whole dialog and took the title and the sub-header off screen. */
	dialog.side {
		overflow: clip;
	}
	dialog.side .body {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		margin: 0 -1.25rem;
		padding: 0 1.25rem;
	}
	/* Room for the close button so a long title never runs under it. */
	dialog:has(.x) h2 {
		padding-right: 2.25rem;
	}
	.x {
		position: absolute;
		top: 0.75rem;
		right: 0.75rem;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 2.25rem;
		height: 2.25rem;
		padding: 0;
		border: 1px solid transparent;
		border-radius: var(--radius-sm);
		background: transparent;
		color: var(--text-2);
		cursor: pointer;
	}
	.x:hover {
		background: var(--surface-2);
		border-color: var(--border);
		color: var(--text);
	}
	.x:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}
	/* A full dialog (a grid, a data table) takes the whole phone screen. */
	@media (max-width: 640px) {
		dialog.full {
			margin: 0;
			width: 100%;
			height: 100%;
			max-height: 100%;
			border-width: 0;
			border-radius: 0;
		}
		.x {
			width: 44px;
			height: 44px;
			top: 0.5rem;
			right: 0.5rem;
		}
	}
	dialog::backdrop {
		/* The fallback is for browsers whose ::backdrop doesn't inherit custom properties. */
		background: var(--overlay-backdrop, rgb(0 0 0 / 0.35));
	}
	/* Text fields fill the dialog; checkboxes and radios keep their own size, or a
	   stretched box pushes its label across the row (the series preview's column picker). */
	dialog:not(.keep-inputs) .body :global(input:not([type='checkbox']):not([type='radio'])),
	dialog:not(.keep-inputs) .body :global(textarea) {
		width: 100%;
	}
	/* Wraps rather than running off a phone's width with three long labels. */
	.actions {
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: 0.5rem;
		margin-top: 1rem;
	}
</style>
