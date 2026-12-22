// The Scenarios page's layout (?tab=scenarios, issue #17 option A; the
// scenario editor's own behaviour is scenarios.spec.ts): the section header
// carries the counts and + New scenario, which opens the create dialog at
// `new=1` (Back closes it); the list is a rail beside the scenario, as tall as
// the window, its rows scrolling inside it and staying in view while the
// scenario scrolls; with none picked the newest opens in place; Run, the
// status moves and Delete sit in the scenario's head row; override mode
// brings its banner into view clear of the record bar, and its tables' boxes fit
// the window above that bar (and the save bar), so a wide node table's sideways
// scrollbar can be reached, and a control showing under 24 px beside its sticky
// parts is no target but is still a Tab stop (issue #980). Thirty scenarios at
// 1440 × 960, 1280 × 800 and on a phone; a viewer; axe in both themes and on
// a phone. The Applicant view with thirty applications: New application is
// its section header's action, on the first screen. Synthetic data only.
import type { Locator, Page } from '@playwright/test';
import { expectNoViolations } from '../support/a11y.ts';
import { pinClockToProject } from '../support/clock.ts';
import { addMember, createRun, seedRunnableProject } from '../support/api.ts';
import { API_URL } from '../support/env.ts';
import { expect, test } from '../support/fixtures.ts';
import { expectNoSidewaysScroll } from '../support/reflow.ts';
import { createScenario, header, newDialog, openScenarios, rail, scenarioList, seedManyScenarios } from '../support/scenarios.ts';
import { headerControl } from '../support/sectionHeader.ts';
import { anySaveBar, openSettings } from '../support/settings.ts';

test('the header counts the scenarios; + New scenario opens a dialog that Back and Esc close, and creating picks the new one', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1440, height: 960 });
	const project = await seedRunnableProject(page.request, 'Scenarios page header');
	const runId = await createRun(page.request, project.id, 'Baseline');
	const first = await createScenario(page.request, project.id, { name: 'Older what-if', baseRunId: runId });
	expect((await page.request.patch(`${API_URL}/projects/${project.id}/scenarios/${first}`, { data: { status: 'submitted' } })).status()).toBe(200);
	const newest = await createScenario(page.request, project.id, { name: 'Newest what-if', baseRunId: runId });

	// None picked: the newest opens, in place.
	await openScenarios(page, project.id);
	await expect(page).toHaveURL(new RegExp(`[?&]scenario=${newest}`));
	await expect(page.getByRole('heading', { level: 2, name: 'Newest what-if' })).toBeVisible();
	await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
	await expect(header(page).getByTestId('section-context')).toHaveText('2 scenarios · 1 draft · 1 submitted · none run yet');
	await expect(scenarioList(page).getByRole('button')).toHaveText([/^Newest what-if\s*Draft/, /^Older what-if\s*Submitted/]);

	// + New scenario: a link to `new=1`; Back closes the dialog and stays on the scenario.
	await header(page).getByRole('link', { name: '+ New scenario', exact: true }).click();
	await expect(page).toHaveURL(/[?&]new=1/);
	const dialog = newDialog(page);
	await expect(dialog).toBeVisible();
	await expect(dialog.getByLabel('Name', { exact: true })).toBeFocused();
	await expect(dialog.getByLabel('Base run')).toHaveValue(runId);
	await page.goBack();
	await expect(dialog).toBeHidden();
	await expect(page).not.toHaveURL(/new=1/);
	await expect(page).toHaveURL(new RegExp(`[?&]scenario=${newest}`));

	// Esc closes it too, dropping `new` in place.
	await header(page).getByRole('link', { name: '+ New scenario', exact: true }).click();
	await expect(dialog).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(dialog).toBeHidden();
	await expect(page).not.toHaveURL(/new=1/);

	// Creating: the new scenario is picked, the dialog closed, and Back goes to the one picked before, not the dialog.
	await header(page).getByRole('link', { name: '+ New scenario', exact: true }).click();
	await dialog.getByLabel('Name', { exact: true }).fill('Made in the dialog');
	await dialog.getByRole('button', { name: 'Create scenario' }).click();
	await expect(page.getByRole('heading', { level: 2, name: 'Made in the dialog' })).toBeVisible();
	await expect(dialog).toBeHidden();
	await expect(page).not.toHaveURL(/new=1/);
	await expect(header(page).getByTestId('section-context')).toHaveText('3 scenarios · 2 drafts · 1 submitted · none run yet');
	await page.goBack();
	await expect(page.getByRole('heading', { level: 2, name: 'Newest what-if' })).toBeVisible();
	await expect(newDialog(page)).toBeHidden();

	// The default pick replaces the bare list in history: Back from it leaves the section.
	await page.getByRole('link', { name: 'Summary', exact: true }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Summary' })).toBeVisible();
	await page.getByRole('link', { name: 'Scenarios', exact: true }).click();
	await expect(page).toHaveURL(/[?&]scenario=/);
	await page.goBack();
	await expect(page.getByRole('heading', { level: 1, name: 'Summary' })).toBeVisible();
});

test('an empty section: the empty state starts one, and with no run there is nothing to start from', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Scenarios page empty');
	await openScenarios(page, project.id);
	await expect(header(page).getByTestId('section-context')).toHaveText('No scenarios yet');
	await expect(page.getByText('Run the model first: a scenario is a set of changes to a run.')).toBeVisible();
	await expect(header(page).getByRole('link', { name: '+ New scenario' })).toHaveCount(0);
	// With nothing to start from, `new=1` opens nothing.
	await openScenarios(page, project.id, '&new=1');
	await expect(page.getByRole('dialog')).toHaveCount(0);

	await createRun(page.request, project.id, 'Baseline');
	await openScenarios(page, project.id);
	await expect(page.getByTestId('scenarios-empty')).toBeVisible();
	await rail(page).getByRole('link', { name: 'Start a scenario', exact: true }).click();
	await expect(newDialog(page)).toBeVisible();
	await expectNoViolations(page);
});

test('thirty scenarios: the rail fills the window and scrolls inside itself, stays in view as the scenario scrolls, and Run is in the head row', async ({ page, owner }) => {
	void owner;
	const project = await seedManyScenarios(page.request, 'Scenarios page big');
	for (const [width, height] of [
		[1440, 960],
		[1280, 800]
	] as const) {
		await page.setViewportSize({ width, height });
		await openScenarios(page, project.id, `&scenario=${project.ids[0]}`);
		await expect(page.getByRole('heading', { level: 2, name: /what-if 1:/ })).toBeVisible();
		await expect(scenarioList(page).getByRole('button')).toHaveCount(30);
		await expect(header(page).getByTestId('section-context')).toHaveText('30 scenarios · 30 drafts · none run yet');

		// The rail reaches the window's bottom; its rows scroll inside it.
		const box = (await rail(page).boundingBox())!;
		expect(box.y + box.height).toBeLessThanOrEqual(height);
		expect(box.y + box.height).toBeGreaterThan(height - 40);
		const list = await scenarioList(page).evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight }));
		expect(list.sh).toBeGreaterThan(list.ch);
		// The oldest (picked) is the last row: in reach by scrolling the list, not the page.
		await scenarioList(page).getByRole('button', { name: /what-if 1:/ }).scrollIntoViewIfNeeded();
		await expect(scenarioList(page).getByRole('button', { name: /what-if 1:/ })).toBeInViewport();

		// Run and the status moves are in the head row, on the first screen, above the changes.
		const run = page.getByTestId('scenario-actions').getByRole('button', { name: 'Run scenario' });
		await expect(run).toBeInViewport();
		const changesY = (await page.getByRole('heading', { level: 3, name: 'Changes' }).boundingBox())!.y;
		expect((await run.boundingBox())!.y).toBeLessThan(changesY);
		await expect(page.getByTestId('scenario-actions').getByRole('button', { name: 'Submit', exact: true })).toBeVisible();

		// Scrolling the scenario keeps the rail in view, and no shorter.
		// Scroll to the end and read the rail once the page is really there: the scenario's lower panels can still be
		// growing the page, so a single scroll can land short (CI run 46033108045 read the rail at the top, 85 px).
		await expect
			.poll(() =>
				page.evaluate(() => {
					window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
					return window.scrollY > 0 && Math.ceil(window.scrollY + window.innerHeight) >= document.documentElement.scrollHeight - 1;
				})
			)
			.toBe(true);
		const stuck = (await rail(page).boundingBox())!;
		expect(stuck.y).toBeGreaterThanOrEqual(0);
		expect(stuck.y).toBeLessThan(40);
		expect(stuck.height).toBeGreaterThanOrEqual(box.height - 1);
		await expectNoSidewaysScroll(page);
	}
	await expectNoViolations(page);
});

test('on a phone the list stacks above the scenario, a few rows high, scrolling inside itself', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 390, height: 844 });
	const project = await seedManyScenarios(page.request, 'Scenarios page phone', 12);
	await openScenarios(page, project.id);
	await expect(page.getByRole('heading', { level: 2, name: /what-if 12:/ })).toBeVisible();
	const list = (await scenarioList(page).boundingBox())!;
	const heading = (await page.getByRole('heading', { level: 2, name: /what-if 12:/ }).boundingBox())!;
	expect(heading.y).toBeGreaterThan(list.y + list.height);
	const inner = await scenarioList(page).evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight }));
	expect(inner.sh).toBeGreaterThan(inner.ch);
	await expectNoSidewaysScroll(page);
	await expectNoViolations(page);
	// The header's own controls are in its More actions list on a phone.
	await (await headerControl(page, 'link', '+ New scenario')).click();
	await expect(newDialog(page)).toBeVisible();
	await expectNoViolations(page);
});

test('override mode opens with its banner in view, clear of the record bar, at 1280 × 800', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1280, height: 800 });
	const project = await seedManyScenarios(page.request, 'Scenarios page override', 1);
	await openScenarios(page, project.id);
	await page.getByRole('button', { name: 'Edit in the model tables' }).click();
	const close = page.getByTestId('override-mode').getByRole('button', { name: 'Close override mode' });
	await expect(close).toBeInViewport();
	const closeBox = (await close.boundingBox())!;
	const recordBox = (await page.getByTestId('override-record').boundingBox())!;
	expect(closeBox.y + closeBox.height).toBeLessThanOrEqual(recordBox.y);
	await close.click();
	await expect(page.getByTestId('override-mode')).toHaveCount(0);
});

/**
 * Override mode's node table, grown past its box with added units (each an edit, so Edits to record lists them):
 * the box fits the window above the sticky record bar and the save bar, so scrolling the page brings the whole box,
 * its sideways scrollbar and last row included, clear of both; its header stays over the pinned name cells as it
 * scrolls down; and the table scrolls sideways under the mouse. (2026-11-09: the box was 70vh whatever the bar
 * covered, so its scrollbar sat under Edits to record, and the rows' name cells painted over the header.)
 */
async function expectNodeTableClearOfBars(page: Page) {
	const mode = page.getByTestId('override-mode');
	const add = page.getByRole('button', { name: '+ Add hydrological unit' });
	for (let i = 0; i < 14; i++) await add.click();
	await expect(page.getByTestId('override-record').getByRole('button', { name: /^Record \d+ changes$/ })).toBeEnabled();
	await expect(mode).toBeVisible();
	const wrap = page.locator('.tables .table-wrap.net-wrap');
	// Taller and wider than its box: the case where the cap and the sideways scrollbar matter.
	const size = await wrap.evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight, sw: el.scrollWidth, cw: el.clientWidth }));
	expect(size.sh).toBeGreaterThan(size.ch);
	expect(size.sw).toBeGreaterThan(size.cw);
	// Scroll the page until the box's foot meets the record bar's top, redoing the scroll against the page as it is now:
	// a page still growing leaves a single scroll short of it.
	await expect
		.poll(() =>
			wrap.evaluate((el) => {
				const foot = () => el.getBoundingClientRect().bottom - document.querySelector('[data-testid="override-record"]')!.getBoundingClientRect().top;
				// settled: inside the poll, redone until the foot meets the bar.
				window.scrollBy({ top: foot() + 2, behavior: 'instant' });
				return el.getBoundingClientRect().top >= 0 && foot() <= 0;
			})
		)
		.toBe(true);
	const box = (await wrap.boundingBox())!;
	const record = (await page.getByTestId('override-record').boundingBox())!;
	expect(box.y).toBeGreaterThanOrEqual(0);
	expect(box.y + box.height).toBeLessThanOrEqual(record.y);
	const bar = anySaveBar(page);
	// settled: every edit above is in (Record N changes is enabled), and a save bar draws in the same update as the edit that raises it.
	if (await bar.count()) {
		const saveBox = (await bar.boundingBox())!;
		expect(record.y + record.height).toBeLessThanOrEqual(saveBox.y + 1);
	}
	// The box's foot (its sideways scrollbar) is the box itself to a pointer, not the bar over it.
	const hit = await wrap.evaluate((el) => {
		const r = el.getBoundingClientRect();
		const at = document.elementFromPoint(r.left + r.width / 2, r.bottom - 3);
		return !!at && el.contains(at);
	});
	expect(hit).toBe(true);
	// Scrolled down inside its box, the header stays over the rows: the pinned name cells pass under it.
	await expect
		.poll(() =>
			wrap.evaluate((el) => {
				el.scrollTop = el.scrollHeight;
				const name = el.querySelector('thead th.sticky')!.getBoundingClientRect();
				const at = document.elementFromPoint(name.left + 8, name.bottom - 4);
				return el.scrollTop > 0 && !!at && !!at.closest('thead');
			})
		)
		.toBe(true);
	// And it scrolls sideways under the mouse.
	expect(await wrap.evaluate((el) => el.scrollLeft)).toBe(0);
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.wheel(400, 0); // settled: the poll below waits for the wheel's scroll, and any sideways move passes.
	await expect.poll(() => wrap.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
}

test('override mode at 1280 × 800: a node table past its box fits above Edits to record, its sideways scrollbar in reach; axe passes', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1280, height: 800 });
	const project = await seedManyScenarios(page.request, 'Scenarios page override scroll', 1);
	await openScenarios(page, project.id);
	await page.getByRole('button', { name: 'Edit in the model tables' }).click();
	await expectNodeTableClearOfBars(page);
	// The sticky header's controls stay 12 px above the rows, so a row scrolled part-way under the header leaves its
	// inputs room for a 24 px target (WCAG 2.5.8; axe 4.14.1 flagged two inputs a row half under it, PR #971).
	const gaps = await page.locator('.tables .table-wrap.net-wrap thead').evaluate((head) => {
		const bottom = head.getBoundingClientRect().bottom;
		return [...head.querySelectorAll('button, select, input, a')].map((c) => bottom - c.getBoundingClientRect().bottom);
	});
	expect(gaps.length).toBeGreaterThan(0);
	expect(Math.min(...gaps)).toBeGreaterThanOrEqual(12);
	await expectNoViolations(page);
});

/** What of a node table's control shows past the sticky header, name and Remove columns, in px, and whether a pointer reaches it there. */
interface Shown {
	label: string;
	w: number;
	h: number;
	hit: boolean;
}

/**
 * Every input and select of the node table's rows that a sticky part covers in part, as it is now. `hit`: the control is
 * what a pointer finds in the middle of the part that shows. Controls below the box's foot, or outside the window, are
 * left out: nothing sticky covers those.
 */
const partlyCovered = (wrap: Locator) =>
	wrap.evaluate((el): Shown[] => {
		const top = el.querySelector('thead')!.getBoundingClientRect().bottom;
		const left = el.querySelector('thead th.sticky')!.getBoundingClientRect().right;
		const right = el.querySelector('thead th.rm')!.getBoundingClientRect().left;
		const foot = Math.min(el.getBoundingClientRect().top + el.clientTop + el.clientHeight, document.querySelector('[data-testid="override-record"]')!.getBoundingClientRect().top);
		return [...el.querySelectorAll<HTMLElement>('tbody :is(input, select)')].flatMap((c) => {
			const r = c.getBoundingClientRect();
			// The name column stays put sideways, so only the header covers its input.
			const pinned = !!c.closest('th.sticky');
			const [x0, x1] = pinned ? [r.left, r.right] : [Math.max(r.left, left), Math.min(r.right, right)];
			const y0 = Math.max(r.top, top);
			const [w, h] = [x1 - x0, r.bottom - y0];
			const cut = w < r.width - 0.1 || h < r.height - 0.1;
			if (!cut || w <= 0 || h <= 0 || r.bottom > foot) return [];
			const at = document.elementFromPoint((x0 + x1) / 2, (y0 + r.bottom) / 2);
			return [{ label: c.getAttribute('aria-label') ?? c.id, w, h, hit: at === c }];
		});
	});

/** Scrolls the box so that a control of one row (its Kind for `left` and `top`) shows that many px past each named sticky edge, with the box's top just below the app header. */
const scrollToSliver = (wrap: Locator, edges: { left?: number; right?: number; top?: number }) =>
	wrap.evaluate((el, { left, right, top }) => {
		const row = el.querySelectorAll('tbody tr')[8]!;
		const fields = [...row.querySelectorAll('td:not(.rm) :is(input, select)')];
		const edge = (s: string) => el.querySelector(s)!.getBoundingClientRect();
		el.scrollIntoView({ block: 'start', behavior: 'instant' });
		el.scrollTo({ top: 0, left: 0, behavior: 'instant' });
		if (left !== undefined) el.scrollLeft += fields[0]!.getBoundingClientRect().right - left - edge('thead th.sticky').right;
		if (right !== undefined) {
			// The first field that starts under or past the Remove column.
			const next = fields.find((f) => f.getBoundingClientRect().left + right > edge('thead th.rm').left)!;
			el.scrollLeft += next.getBoundingClientRect().left + right - edge('thead th.rm').left;
		}
		if (top !== undefined) el.scrollTop += fields[0]!.getBoundingClientRect().bottom - top - edge('thead').bottom;
	}, edges);

test('override mode: a node table control showing under 24 px beside the sticky header, name or Remove column is not a target at any scroll position, and Tab still reaches it', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1280, height: 800 });
	const project = await seedManyScenarios(page.request, 'Scenarios page covered inputs', 1);
	await openScenarios(page, project.id);
	await page.getByRole('button', { name: 'Edit in the model tables' }).click();
	const add = page.getByRole('button', { name: '+ Add hydrological unit' });
	for (let i = 0; i < 14; i++) await add.click();
	await expect(page.getByTestId('override-record').getByRole('button', { name: /^Record \d+ changes$/ })).toBeEnabled();
	const wrap = page.locator('.tables .table-wrap.net-wrap');

	for (const edges of [
		{ left: 4 },
		{ left: 20 },
		{ right: 4 },
		{ right: 20 },
		{ top: 6 },
		{ top: 18 },
		{ left: 4, top: 6 },
		{ left: 20, top: 18 },
		{ right: 4, top: 6 },
		{ right: 20, top: 18 }
	]) {
		await test.step(`scrolled to ${JSON.stringify(edges)}`, async () => {
			const small = (c: Shown) => c.w < 23.9 || c.h < 23.9;
			// The scroll left the thin slices it was meant to (else the check below proves nothing); redone while the page settles.
			await expect
				.poll(async () => {
					await scrollToSliver(wrap, edges);
					return (await partlyCovered(wrap)).filter(small).length;
				})
				.toBeGreaterThan(0);
			await expect.poll(async () => (await partlyCovered(wrap)).filter((c) => small(c) && c.hit)).toEqual([]);
			await expectNoViolations(page, { rules: ['target-size'], include: '.tables .table-wrap.net-wrap' });
		});
	}
	// The control: covered in part but showing 24 px or more, it still takes a press.
	await scrollToSliver(wrap, { left: 40 });
	await expect.poll(async () => (await partlyCovered(wrap)).some((c) => c.w >= 39 && c.w <= 41 && c.hit)).toBe(true);

	// Tab (or Shift+Tab) to a covered control scrolls the whole of it clear of the sticky parts (top: 60 is a row wholly below the header).
	for (const [edges, key] of [
		[{ left: 4, top: 60 }, 'Shift+Tab'],
		[{ right: 4, top: 60 }, 'Tab'],
		[{ left: 4, top: 6 }, 'Shift+Tab'],
		[{ right: 4, top: 6 }, 'Tab']
	] as const) {
		await test.step(`${key} to a control at ${JSON.stringify(edges)}`, async () => {
			await scrollToSliver(wrap, edges);
			// Focus the control one stop away from the covered one, then scroll back: focus scrolls the box itself.
			const target = await wrap.evaluate((el, forward) => {
				const fields = [...el.querySelectorAll('tbody tr')[8]!.querySelectorAll<HTMLElement>('td:not(.rm) :is(input, select)')];
				const removeLeft = el.querySelector('thead th.rm')!.getBoundingClientRect().left;
				const i = forward ? fields.findIndex((f) => f.getBoundingClientRect().right > removeLeft) : 0;
				fields[forward ? i - 1 : i + 1]!.focus();
				return fields[i]!.getAttribute('aria-label')!;
			}, key === 'Tab');
			await scrollToSliver(wrap, edges);
			await expect.poll(async () => (await partlyCovered(wrap)).some((c) => c.label === target && c.w < 5)).toBe(true);
			await page.keyboard.press(key);
			await expect(wrap.getByLabel(target, { exact: true }).and(page.locator(':focus'))).toHaveCount(1);
			// How far the focused control reaches past each edge, in px; none when the whole of it is clear.
			await expect
				.poll(() =>
					wrap.evaluate((el) => {
						const r = document.activeElement!.getBoundingClientRect();
						const edge = (s: string) => el.querySelector(s)!.getBoundingClientRect();
						const past = {
							header: edge('thead').bottom - r.top,
							name: edge('thead th.sticky').right - r.left,
							remove: r.right - edge('thead th.rm').left,
							foot: r.bottom - (el.getBoundingClientRect().top + el.clientTop + el.clientHeight)
						};
						return Object.entries(past).filter(([, px]) => px > 0);
					})
				)
				.toEqual([]);
			await expect.poll(() => page.evaluate(() => document.activeElement!.hasAttribute('data-covered'))).toBe(false);
		});
	}
});

test('override mode on a phone: after an edit made far down the node cards, the controls of an earlier card still take a press', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 390, height: 844 });
	const project = await seedManyScenarios(page.request, 'Scenarios page phone cards', 1);
	await openScenarios(page, project.id);
	await page.getByRole('button', { name: 'Edit in the model tables' }).click();
	const add = page.getByRole('button', { name: '+ Add hydrological unit' });
	for (let i = 0; i < 6; i++) await add.click();
	const wrap = page.locator('.tables .table-wrap.net-wrap');
	const rows = wrap.locator('tbody tr');
	// A new Kind swaps the card's fields, with the table's top far above the window.
	const kind = rows.last().getByLabel(/^Kind of /);
	await kind.scrollIntoViewIfNeeded();
	await expect.poll(() => wrap.evaluate((el) => el.getBoundingClientRect().top)).toBeLessThan(-844);
	await expect(rows.last().getByLabel(/^Dam capacity of /)).toHaveCount(1);
	await kind.selectOption({ label: 'Gauge' });
	await expect(rows.last().getByLabel(/^Dam capacity of /)).toHaveCount(0);

	const earlier = rows.first().locator('td:not(.rm) input').first();
	await earlier.click();
	await expect(earlier).toBeFocused();
	await expect(wrap.locator('[data-covered]')).toHaveCount(0);
});

test('override mode with the catchment’s save bar showing: Edits to record sits above the save bar, and the node table above both', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1280, height: 800 });
	const project = await seedManyScenarios(page.request, 'Scenarios page override save bar', 1);
	await openSettings(page, project.id);
	const apan = page.locator('#set-demand').getByLabel('A-pan evaporation, Oct, mm');
	await apan.fill('152');
	await apan.blur();
	await expect(anySaveBar(page)).toBeVisible();
	await page.getByRole('navigation', { name: 'Project sections' }).getByRole('link', { name: 'Scenarios', exact: true }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Scenarios' })).toBeVisible();
	await expect(anySaveBar(page)).toBeVisible();
	await page.getByRole('button', { name: 'Edit in the model tables' }).click();
	await expectNodeTableClearOfBars(page);
});

test('a viewer reads the list and a scenario, with no New scenario and no create dialog', async ({ page, owner, signIn }) => {
	void owner;
	const project = await seedManyScenarios(page.request, 'Scenarios page viewer', 3);
	const viewer = await signIn('Scenarios page viewer');
	await addMember(page.request, project.id, viewer.user.email, 'viewer');
	await openScenarios(viewer.page, project.id, '&new=1');
	await expect(viewer.page.getByRole('heading', { level: 2, name: /what-if 3:/ })).toBeVisible();
	await expect(viewer.page.getByRole('dialog')).toHaveCount(0);
	await expect(header(viewer.page).getByRole('link', { name: '+ New scenario' })).toHaveCount(0);
	await expect(viewer.page.getByTestId('scenario-actions')).toHaveCount(0);
	await expect(header(viewer.page).getByTestId('section-context')).toHaveText('3 scenarios · 3 drafts · none run yet');
});

test('an applicant with thirty applications: New application in the header on the first screen, and the list scrolls inside its card', async ({ page, owner, signIn }) => {
	void owner;
	const applicant = await signIn('Scenarios page applicant');
	const project = await seedRunnableProject(page.request, 'Scenarios page applications');
	const runId = await createRun(page.request, project.id, 'Baseline');
	expect((await page.request.post(`${API_URL}/projects/${project.id}/publication`, { data: { runId } })).status()).toBe(201);
	await addMember(page.request, project.id, applicant.user.email, 'contributor');
	for (let i = 1; i <= 30; i++) await createScenario(applicant.context.request, project.id, { name: `Application ${i}: raise the dam by ${i * 1000} m³`, baseRunId: runId });

	const a = applicant.page;
	for (const [width, height] of [
		[1440, 960],
		[390, 844]
	] as const) {
		await a.setViewportSize({ width, height });
		await a.goto(`/projects/${project.id}`);
		await expect(a.getByTestId('applicant-view')).toBeVisible();
		await expect(scenarioList(a).getByRole('button')).toHaveCount(30);
		// The newest opens; New application is the section header's action, on the first screen.
		await expect(a.getByRole('heading', { level: 2, name: /^Application 30:/ })).toBeVisible();
		await expect(a.getByTestId('section-header').getByRole('link', { name: 'New application', exact: true })).toBeInViewport();
		await expect(rail(a).getByRole('link', { name: 'New application', exact: true })).toHaveCount(0);
		const list = await scenarioList(a).evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight }));
		expect(list.sh).toBeGreaterThan(list.ch);
		if (width > 900) {
			const box = (await rail(a).boundingBox())!;
			expect(box.y + box.height).toBeLessThanOrEqual(height);
		}
		await expectNoSidewaysScroll(a);
	}
	await a.getByTestId('section-header').getByRole('link', { name: 'New application', exact: true }).click();
	const dialog = newDialog(a, 'New application');
	await dialog.getByLabel('Name', { exact: true }).fill('Application 31');
	await dialog.getByRole('button', { name: 'Create application' }).click();
	await expect(a.getByRole('heading', { level: 2, name: 'Application 31' })).toBeVisible();
	await expect(scenarioList(a).getByRole('button')).toHaveCount(31);
	await expectNoViolations(a);
});

for (const colorScheme of ['light', 'dark'] as const) {
	test(`the Scenarios page and its create dialog have no violations (${colorScheme})`, async ({ page, owner }) => {
		void owner;
		await page.emulateMedia({ colorScheme });
		await page.setViewportSize({ width: 1440, height: 960 });
		const project = await seedManyScenarios(page.request, `Scenarios page a11y ${colorScheme}`, 8);
		await openScenarios(page, project.id);
		await expect(page.getByRole('heading', { level: 2, name: /what-if 8:/ })).toBeVisible();
		await expectNoViolations(page);
		await header(page).getByRole('link', { name: '+ New scenario', exact: true }).click();
		await expect(newDialog(page)).toBeVisible();
		await expectNoViolations(page);
	});
}

test('a run scenario shows its run’s validation statement under the comparison, folded shut, and passes axe at desktop and phone', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1440, height: 960 });
	const project = await seedRunnableProject(page.request, 'Scenario validation');
	const runId = await createRun(page.request, project.id, 'Baseline');
	const upper = (project.model.nodes as { id: string; name: string }[]).find((n) => n.name === 'Upper farm')!.id;
	const scenarioId = await createScenario(page.request, project.id, {
		name: 'Bigger upper dam',
		baseRunId: runId,
		ops: [{ op: 'node.set', nodeId: upper, field: 'damCapacityM3', value: 180_000 }]
	});
	const ran = await page.request.post(`${API_URL}/projects/${project.id}/scenarios/${scenarioId}/runs`, { data: {} });
	expect(ran.ok()).toBe(true);
	await openScenarios(page, project.id, `&scenario=${scenarioId}`);

	const compare = page.getByRole('region', { name: 'Scenario against its base' });
	await expect(compare.getByRole('region', { name: 'Headline results' })).toBeVisible();
	const panel = compare.getByRole('region', { name: 'Validation statement' });
	await expect(panel.getByText(/^Engine \d+\.\d+\.\d+: its checks/)).toBeVisible();
	await expect(panel.getByRole('heading', { name: 'Known limitations' })).toHaveCount(0);

	await panel.getByRole('heading', { name: 'Validation statement' }).click();
	await expect(panel.getByRole('heading', { level: 4 })).toHaveText(['Calibration', 'Data quality', /^Errata of engine \d+\.\d+\.\d+$/, 'Known limitations']);
	await expect(panel.getByRole('rowheader', { name: 'B3', exact: true })).toBeVisible();
	await expectNoViolations(page);

	await page.setViewportSize({ width: 390, height: 844 });
	await expect(panel.getByRole('heading', { level: 4, name: 'Known limitations' })).toBeVisible();
	await expectNoSidewaysScroll(page);
	await expectNoViolations(page);
});

test('a run scenario links to the EWR page on its run, which names the scenario and switches to the base run', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1440, height: 960 });
	const project = await seedRunnableProject(page.request, 'Scenario EWR links');
	const runId = await createRun(page.request, project.id, 'Baseline');
	const upper = (project.model.nodes as { id: string; name: string }[]).find((n) => n.name === 'Upper farm')!.id;
	const scenarioId = await createScenario(page.request, project.id, {
		name: 'Hexberg Dam',
		baseRunId: runId,
		ops: [{ op: 'node.set', nodeId: upper, field: 'damCapacityM3', value: 180_000 }]
	});
	const ran = await page.request.post(`${API_URL}/projects/${project.id}/scenarios/${scenarioId}/runs`, { data: {} });
	expect(ran.ok()).toBe(true);
	const scenarioRun = ((await ran.json()) as { run: { id: string } }).run.id;
	// The run labels say "today": the clock at the project's newest run (support/clock.ts).
	await pinClockToProject(page, project.id, 'lastRunAt');
	await openScenarios(page, project.id, `&scenario=${scenarioId}`);

	const compare = page.getByRole('region', { name: 'Scenario against its base' });
	await expect(compare.getByRole('link', { name: 'EWR for the base run' })).toHaveAttribute('href', `?tab=river&run=${runId}`);
	await compare.getByRole('link', { name: 'EWR for this run' }).click();

	// The EWR page on the scenario's run: the Run menu names the scenario, and the note says whose run it is.
	await expect(page).toHaveURL(new RegExp(`[?&]tab=river&run=${scenarioRun}`));
	const body = page.getByTestId('river-body');
	await expect(body).toHaveAttribute('data-run', scenarioRun);
	await expect(body).toHaveAttribute('aria-busy', 'false');
	const select = page.getByRole('combobox', { name: 'Run' });
	await expect(select).toHaveValue(scenarioRun);
	await expect(select.locator(`option[value="${scenarioRun}"]`)).toHaveText(/^Hexberg Dam \(scenario\) · today \d{2}:\d{2} · /);
	await expect(select.locator(`option[value="${runId}"]`)).toHaveText(/^Baseline · today /);
	const note = page.getByTestId('river-scenario-note');
	await expect(note).toHaveText(/^Scenario run: Hexberg Dam, against the base run Baseline \(today \d{2}:\d{2}\)\./);
	await expect(note.getByRole('link', { name: 'Open the scenario' })).toHaveAttribute('href', `?tab=scenarios&scenario=${scenarioId}`);
	await expectNoViolations(page);

	// One link to the base: the select follows, and a run of the model has no note.
	await note.getByRole('link', { name: 'Show the base run' }).click();
	await expect(body).toHaveAttribute('data-run', runId);
	await expect(body).toHaveAttribute('aria-busy', 'false');
	await expect(select).toHaveValue(runId);
	await expect(page.getByTestId('river-scenario-note')).toHaveCount(0);
});

test('EWR months met: the base on the left and a picked run on the right, side by side at 1280, with no violations', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1280, height: 800 });
	const project = await seedRunnableProject(page.request, 'Scenario EWR months');
	const runId = await createRun(page.request, project.id, 'Baseline');
	const upper = (project.model.nodes as { id: string; name: string }[]).find((n) => n.name === 'Upper farm')!.id;
	const scenarioId = await createScenario(page.request, project.id, {
		name: 'Hexberg Dam',
		baseRunId: runId,
		ops: [{ op: 'node.set', nodeId: upper, field: 'damCapacityM3', value: 180_000 }]
	});
	const ran = await page.request.post(`${API_URL}/projects/${project.id}/scenarios/${scenarioId}/runs`, { data: {} });
	expect(ran.ok()).toBe(true);
	const scenarioRun = ((await ran.json()) as { run: { id: string } }).run.id;
	// A later run of the model, to pick on the right.
	const later = await createRun(page.request, project.id, 'Later run');
	// The run labels say "today": the clock at the project's newest run (support/clock.ts).
	await pinClockToProject(page, project.id, 'lastRunAt');
	await openScenarios(page, project.id, `&scenario=${scenarioId}`);

	const months = page.getByRole('region', { name: 'EWR months met: base against a run' });
	const base = months.getByTestId('scenario-ewr-base');
	const right = months.getByTestId('scenario-ewr-right');
	await expect(base.getByRole('heading', { level: 4 })).toHaveText(/^Base: Baseline · today \d{2}:\d{2}$/);
	await expect(right.getByRole('heading', { level: 4 })).toHaveText(/^Hexberg Dam \(scenario\) · today \d{2}:\d{2}$/);
	await expect(months.getByTestId('scenario-ewr-judged')).toContainText('on both sides');
	for (const side of [base, right]) {
		await expect(side.getByRole('img', { name: /Share of months met per month of the year/ })).toBeVisible();
		await expect(side.getByText('Months met', { exact: true })).toBeVisible();
	}
	// Side by side: the tiles start at the same height, the right column to the right of the left.
	const [b, r] = [await base.locator('dl.stats').boundingBox(), await right.locator('dl.stats').boundingBox()];
	expect(r!.x).toBeGreaterThan(b!.x + b!.width - 1);
	expect(Math.abs(r!.y - b!.y)).toBeLessThan(2);
	await expectNoSidewaysScroll(page);
	await expectNoViolations(page);

	const select = months.getByRole('combobox', { name: 'Run on the right' });
	await expect(select).toHaveValue(scenarioRun);
	await expect(select.locator('option')).toHaveCount(2);
	await select.selectOption(later);
	await expect(right.getByRole('heading', { level: 4 })).toHaveText(/^Later run · today /);
	await expect(right).toHaveAttribute('aria-busy', 'false');
	await expect(base.getByRole('heading', { level: 4 })).toHaveText(/^Base: Baseline/);

	// One "At" pick judges both sides at a hydrological unit: the flow leaving it against its share of the EWR.
	const at = months.getByRole('combobox', { name: 'At' });
	await expect(at.locator('option')).toHaveText(['The outlet', 'Upper farm', 'Lower farm']);
	await at.selectOption({ label: 'Lower farm' });
	await expect(months.getByTestId('scenario-ewr-judged')).toContainText('Each whole calendar month at Lower farm');
	for (const side of [base, right]) {
		await expect(side.getByRole('status')).toHaveText(/^Lower farm: /);
		await expect(side.getByRole('img', { name: /^Share of months met per month of the year at Lower farm/ })).toBeVisible();
	}
	await expectNoViolations(page);
	await at.selectOption({ label: 'The outlet' });
	for (const side of [base, right]) await expect(side.getByRole('status')).toHaveText(/^Outlet/);
});

test('EWR months met: a base run from before the months were kept says run the model, then rebase, and Rebase… opens the fold', async ({ page, owner, signIn }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Scenario EWR months older base');
	const runId = await createRun(page.request, project.id, 'Baseline');
	const upper = (project.model.nodes as { id: string; name: string }[]).find((n) => n.name === 'Upper farm')!.id;
	const scenarioId = await createScenario(page.request, project.id, {
		name: 'Hexberg Dam',
		baseRunId: runId,
		ops: [{ op: 'node.set', nodeId: upper, field: 'damCapacityM3', value: 180_000 }]
	});
	const ran = await page.request.post(`${API_URL}/projects/${project.id}/scenarios/${scenarioId}/runs`, { data: {} });
	expect(ran.ok()).toBe(true);
	// A later run of the model: what the scenario would be rebased onto.
	await createRun(page.request, project.id, 'Later run');
	// The base run as one made before engine 1.116.0 reads: no months for the daily EWR, no unit figures. The
	// comparison (GET /compare/runs, side a the base) is the base side's record.
	const older = async (p: Page) =>
		p.route(/\/compare\/runs\?/, async (route) => {
			const res = await route.fetch();
			const body = (await res.json()) as { a: { run: { summary: Record<string, unknown> } } };
			delete body.a.run.summary.ewrDailyMonths;
			delete body.a.run.summary.unitEwr;
			await route.fulfill({ response: res, json: body });
		});
	await older(page);
	await openScenarios(page, project.id, `&scenario=${scenarioId}`);

	const months = page.getByRole('region', { name: 'EWR months met: base against a run' });
	const base = months.getByTestId('scenario-ewr-base');
	await expect(base.getByTestId('ewr-daily-months-missing')).toHaveText(
		'This base run was made before the months for the daily EWR were kept, and a scenario stays on its base run: run the model again, then rebase this scenario onto the new run. Run the model, then Rebase…'
	);
	await expect(base.getByRole('link', { name: 'Run the model' })).toHaveAttribute('href', '?tab=runs');
	// The right side still shows its months.
	await expect(months.getByTestId('scenario-ewr-right').getByText('Months met', { exact: true })).toBeVisible();
	// At a unit the base side says the same, with the same steps.
	await months.getByRole('combobox', { name: 'At' }).selectOption({ label: 'Lower farm' });
	await expect(base.getByTestId('ewr-daily-months-missing')).toContainText('then rebase this scenario onto the new run.');
	await expectNoViolations(page);

	const fold = page.getByTestId('rebase-fold');
	await expect(fold).not.toHaveAttribute('open');
	await base.getByRole('button', { name: 'Rebase…' }).click();
	await expect(fold).toHaveAttribute('open', '');
	await expect(fold.getByRole('combobox', { name: 'New base run' })).toBeFocused();
	await expect(fold.getByRole('combobox', { name: 'New base run' })).toBeInViewport();

	// A viewer can't rebase: plain words, no steps.
	const viewer = await signIn('Scenario EWR months viewer');
	await addMember(page.request, project.id, viewer.user.email, 'viewer');
	await older(viewer.page);
	await openScenarios(viewer.page, project.id, `&scenario=${scenarioId}`);
	const vbase = viewer.page.getByTestId('scenario-ewr-base');
	await expect(vbase.getByTestId('ewr-daily-months-missing')).toHaveText(
		'This base run was made before the months for the daily EWR were kept, and a scenario stays on its base run: they show here once an editor rebases this scenario onto a newer run of the model.'
	);
	await expect(vbase.getByRole('link')).toHaveCount(0);
	await expect(vbase.getByRole('button')).toHaveCount(0);
});

