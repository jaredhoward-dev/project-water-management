// The Network's Map layout and the grid modal (issue #17, option A's
// simplicity with nothing lost): the schematic beside the picked node and a
// list of every node, the existing grids one click away in a full-screen
// modal (the node table included), and a node's full form in a sheet from its card.
import type { Page } from '@playwright/test';
import { addMember, createProject, createRun, putModel, sampleModel, seedRunnableProject } from '../support/api.ts';
import { expectNoViolations } from '../support/a11y.ts';
import { pinClockToProject } from '../support/clock.ts';
import { waitForMapFit } from '../support/diagrams.ts';
import { API_URL } from '../support/env.ts';
import { expect, test } from '../support/fixtures.ts';
import { closeModal, doneThenClick, openNodeForm, openNodeSection, openNodeTable } from '../support/network.ts';
import { answerConfirm } from '../support/confirm.ts';
import { expectAbove } from '../support/reflow.ts';
import { scrollToEnd } from '../support/scroll.ts';
import { showHeaderControls } from '../support/sectionHeader.ts';

const nodeList = (page: Page) => page.getByRole('list', { name: 'All hydrological units' });
const card = (page: Page) => page.getByTestId('node-card');
/** Opens the header's Tables menu (a disclosure) and returns one of its links. */
async function gridLink(page: Page, name: string) {
	// On a phone the menu is in the header's More actions list.
	await showHeaderControls(page);
	const menu = page.locator('details.grids-menu');
	if (!(await menu.evaluate((d: HTMLDetailsElement) => d.open))) await menu.locator('summary').click();
	return page.getByRole('group', { name: 'Open as a table' }).getByRole('link', { name, exact: true });
}

async function savedCropArea(page: Page, projectId: string, farm: string): Promise<number> {
	const res = await page.request.get(`${API_URL}/projects/${projectId}/model`);
	const m = (await res.json()) as { nodes: { id: string; name: string }[]; cropAreas: { nodeId: string; areaM2: number }[] };
	const id = m.nodes.find((n) => n.name === farm)!.id;
	return m.cropAreas.filter((a) => a.nodeId === id).reduce((s, a) => s + a.areaM2, 0);
}

test('the map is the default: pick a node in the list, read its card, Edit opens its form', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network map');
	await createRun(page.request, project.id, 'Baseline');
	await page.goto(`/projects/${project.id}?tab=network`);

	// A page of its own: a title, one line on what the network is, and its actions.
	await expect(page.getByRole('heading', { level: 1, name: 'Network' })).toBeVisible();
	await expect(page.getByTestId('network-summary')).toHaveText('2 hydrological units · 2 dams · 1 gauge · into Outflow gauge · 32.0 km²');
	// With a run, farms are coloured by supply from the start, and a farm's label says its share (nothing else, so labels don't collide).
	await expect(page.getByLabel('Colour hydrological units by').locator('option:checked')).toHaveText('Supply, latest run');
	const upperNode = page.locator('svg.schematic g.node').filter({ hasText: 'Upper farm' });
	await expect(upperNode).toHaveAttribute('data-supply', /^(met|short|low|none)$/);
	await expect(upperNode.locator('text.meta')).toHaveText(/^(\d+% supplied|no demand)$/);
	// The layout uses the screen: it reaches the bottom of the window, and a small catchment's drawing
	// fits its card without scrolling sideways (its columns spread to the card, text at its usual size).
	// Measured once the drawing is laid out for its box (it first draws before the box is measured, issue #138).
	await waitForMapFit(page);
	const viewport = page.viewportSize()!;
	const layoutBox = (await page.locator('.map-layout').boundingBox())!;
	expect(layoutBox.y + layoutBox.height).toBeGreaterThan(viewport.height - 40);
	expect(layoutBox.y + layoutBox.height).toBeLessThanOrEqual(viewport.height);
	// …and the page itself doesn't scroll: nothing but blank padding would be below.
	await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(0);
	const box = page.locator('.map-card .scroller');
	expect(await box.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
	const drawn = (await page.locator('.map-card svg.schematic').boundingBox())!;
	expect(drawn.width).toBeGreaterThan((await box.boundingBox())!.width * 0.6);
	await expect(page.getByText('Select a hydrological unit on the map or in the list to see it here.')).toBeVisible();
	// The table isn't on the page in this layout.
	await expect(page.locator('table.net')).toHaveCount(0);
	await expect(nodeList(page).getByRole('button', { name: /^(?!Edit |Details )/ })).toHaveCount(3);
	await expect(nodeList(page).getByRole('button').first()).toContainText('Outflow gauge');
	await expect(nodeList(page).getByRole('button').first()).toContainText('outlet');

	await nodeList(page).getByRole('button', { name: /^Upper farm/ }).click();
	await expect(nodeList(page).getByRole('button', { name: /^Upper farm/ })).toHaveAttribute('aria-pressed', 'true');
	const c = card(page);
	await expect(c).toContainText('Selected · hydrological unit');
	await expect(c.getByRole('heading', { name: 'Upper farm' })).toBeVisible();
	await expect(c).toContainText(/Supplied, Baseline\s*\d+%/);
	// The dam at the end of the run (its storage series, fetched for the picked farm).
	await expect(c).toContainText(/Dam at end of run\s*\d+%/);
	await expect(c).toContainText(/Flow share\s*\d+(\.\d)?%/);
	await expect(c).toContainText(/Drains into\s*Outflow gauge/);
	await expect(c).toContainText(/Dam\s*150\u202f000 m³/);
	await expect(c.getByRole('link', { name: '20.00 ha, 1 crop' })).toHaveAttribute('href', /[?&]farm=/);
	await expectNoViolations(page);

	// A gauge's card has no farm figures.
	await nodeList(page).getByRole('button', { name: /^Outflow gauge/ }).click();
	await expect(c).toContainText('Selected · outflow gauge');
	await expect(c).not.toContainText('Supplied');

	// A row's Edit opens the node's full form in a sheet over the map; ‹ › and the picker move it to another node.
	// The card has no Edit of its own (2026-10-03): the row's is the one.
	await nodeList(page).getByRole('button', { name: /^Lower farm/ }).click();
	await expect(c.getByRole('button', { name: /^(Edit|Details) / })).toHaveCount(0);
	await nodeList(page).getByRole('button', { name: 'Edit Lower farm' }).click();
	await expect(page).toHaveURL(new RegExp(`[?&]edit=${project.model.nodes[2]!.id}`));
	const sheet = page.getByRole('dialog', { name: 'Edit Lower farm' });
	await expect(sheet.getByLabel('Hydrological unit to edit')).toHaveValue(String(project.model.nodes[2]!.id));
	await expect(sheet.getByLabel('Name', { exact: true })).toHaveValue('Lower farm');
	await expectNoViolations(page);
	await sheet.getByRole('button', { name: 'Previous hydrological unit' }).click();
	await expect(page.getByRole('dialog', { name: 'Edit Upper farm' })).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page.getByRole('dialog')).toHaveCount(0);
	await expect(page).not.toHaveURL(/edit=/);

	// The node table is a grid (Tables → Node table), every column as before.
	const table = await openNodeTable(page);
	await expect(page).toHaveURL(/[?&]grid=nodes/);
	await expect(table.locator('table.net').getByRole('textbox', { name: 'Name' })).toHaveCount(3);
	await expect(table.getByRole('button', { name: 'Sort by flow path' })).toBeVisible();
	// The table's actions sit above its first row, not under the table and the field guide (issue #463).
	const actions = table.getByTestId('grid-actions');
	await expect(actions.getByRole('button')).toHaveText(['+ Add hydrological unit', '+ Add other user', 'Sort by flow path', 'Paste from a spreadsheet…']);
	await expectAbove(actions, table.locator('table.net tbody tr').first());
	await table.getByRole('button', { name: 'Done' }).click();

	// There are no layouts to switch any more; old links still land somewhere sensible.
	await expect(page.getByRole('group', { name: 'Layout' })).toHaveCount(0);
	await page.goto(`/projects/${project.id}?tab=network&view=table`);
	await expect(page.getByRole('dialog', { name: 'Hydrological unit table' })).toBeVisible();
	await expect(page).toHaveURL(/\?tab=network&grid=nodes$/);
	await page.goto(`/projects/${project.id}?tab=network&view=node`);
	await expect(page.getByRole('dialog', { name: /^Edit / })).toBeVisible();
	await expect(page).toHaveURL(/[?&]edit=/);
});

test('the card opens under the list, so a pick never moves the rows; each row has its own Edit', async ({ page, owner, signIn }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network list order');
	await page.goto(`/projects/${project.id}?tab=network`);
	await waitForMapFit(page);
	const rowY = async (name: string) => (await nodeList(page).getByRole('button', { name: new RegExp(`^${name}`) }).boundingBox())!.y;
	// Nothing picked yet: the hint sits where the card will, below the list.
	const before = await rowY('Lower farm');
	await nodeList(page).getByRole('button', { name: /^Upper farm/ }).click();
	await expect(card(page)).toBeVisible();
	expect(await rowY('Lower farm')).toBe(before);
	await nodeList(page).getByRole('button', { name: /^Outflow gauge/ }).click();
	await expect(card(page)).toContainText('Selected · outflow gauge');
	expect(await rowY('Lower farm')).toBe(before);
	const listBox = (await nodeList(page).boundingBox())!;
	expect((await card(page).boundingBox())!.y).toBeGreaterThanOrEqual(listBox.y + listBox.height);

	// Every row shows its Edit, picked or not. Each opens that node's form.
	await expect(nodeList(page).getByRole('button', { name: 'Edit Outflow gauge' })).toBeVisible();
	await expect(nodeList(page).getByRole('button', { name: 'Edit Lower farm' })).toBeVisible();
	await nodeList(page).getByRole('button', { name: /^Lower farm/ }).focus();
	await page.keyboard.press('Tab');
	const rowEdit = nodeList(page).getByRole('button', { name: 'Edit Lower farm' });
	await expect(rowEdit).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(page).toHaveURL(new RegExp(`[?&]edit=${project.model.nodes[2]!.id}`));
	await expect(page.getByRole('dialog', { name: 'Edit Lower farm' })).toBeVisible();
	await page.goBack();
	await expect(page.getByRole('dialog')).toHaveCount(0);
	await expectNoViolations(page);

	// A viewer's row reads Details, as the card does.
	const viewer = await signIn('Network list viewer');
	await addMember(page.request, project.id, viewer.user.email, 'viewer');
	const v = viewer.page;
	await v.goto(`/projects/${project.id}?tab=network`);
	const vList = v.getByRole('list', { name: 'All hydrological units' });
	await vList.getByRole('button', { name: /^Upper farm/ }).click();
	await vList.getByRole('button', { name: 'Details Upper farm' }).click();
	await expect(v.getByRole('dialog', { name: 'Upper farm: details' })).toBeVisible();
});

test('the map key names only what the drawing has, in groups, drawn like the map', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Map key');
	await createRun(page.request, project.id, 'Baseline');
	await page.goto(`/projects/${project.id}?tab=network`);
	const key = page.getByTestId('map-key');

	// Both units have dams and the only gauge is the outlet: no plain-unit or gauge entry to hunt for.
	await expect(key.getByText('Hydrological unit with a dam', { exact: true })).toBeVisible();
	await expect(key.getByText('Hydrological unit', { exact: true })).toHaveCount(0);
	await expect(key.getByText('Gauge', { exact: true })).toHaveCount(0);
	await expect(key.getByText('Outflow gauge', { exact: true })).toBeVisible();
	// The dam swatch is the map's dam symbol, wave included.
	await expect(key.locator('li', { hasText: 'with a dam' }).locator('path.dam-water')).toHaveCount(1);

	// Shapes, lines and colours are separate, headed groups.
	await expect(key.locator('.key-h')).toHaveText(['Hydrological units', 'Lines', 'Colour: supply']);
	await expect(key.getByText('River, thicker with more area upstream')).toBeVisible();
	// A colour band fills both unit shapes, so it matches the squares on the map too.
	const band = key.locator('li[data-supply]').first();
	await expect(band.locator('circle.farm')).toHaveCount(1);
	await expect(band.locator('rect.farm')).toHaveCount(1);
	// Drawn in the map's own colours.
	const river = await page.locator('svg.schematic path.river').first().evaluate((e) => getComputedStyle(e).stroke);
	expect(await key.locator('path.arrow-river').evaluate((e) => getComputedStyle(e).fill)).toBe(river);

	await page.getByLabel('Colour hydrological units by').selectOption({ label: 'Dam level, end of latest run' });
	await expect(key.locator('.key-h').last()).toHaveText('Colour: dam level');
});

test('colour farms by dam level (end of the latest run), with its own words', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network colours');
	await createRun(page.request, project.id, 'Baseline');
	await pinClockToProject(page, project.id, 'lastRunAt'); // "ran today" on the run's own day (support/clock.ts)
	await page.goto(`/projects/${project.id}?tab=network`);
	const colourBy = page.getByLabel('Colour hydrological units by');
	const upper = page.locator('svg.schematic g.node').filter({ hasText: 'Upper farm' });

	// Dam level: fetched when picked; every farm here has a dam.
	await colourBy.selectOption({ label: 'Dam level, end of latest run' });
	await expect(upper.locator('text.meta')).toHaveText(/^\d+(% full|%, at its minimum)$/);
	await expect(upper).toHaveAttribute('data-supply', /^(met|short|low)$/);
	await expect(page.getByText(/^Hydrological units coloured by how full their dam was at the end of run “Baseline”, ran today\./)).toBeVisible();
	// The node list's dots follow the colours.
	await expect(nodeList(page).getByRole('button', { name: /^Upper farm/ }).locator('.dot')).toHaveAttribute('data-band', /^(met|short|low)$/);
	await expectNoViolations(page);

	// Irrigated area is no longer a mode (issue #174): the menu holds the run's two and Nothing.
	await expect(colourBy.locator('option')).toHaveText(['Nothing', 'Supply, latest run', 'Dam level, end of latest run']);
});

// The colouring's "Loading the latest run's results…" sat in the map card's header, wrapped it onto a
// second row at 1280 px and moved the map ~25 px when the load ended. It lies over the map now.
test('the map stays put while the latest run’s results load and after', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network loading line');
	const runId = await createRun(page.request, project.id, 'Baseline');
	let release!: () => void;
	const held = new Promise<void>((r) => (release = r));
	await page.route(
		(url) => url.pathname.endsWith(`/projects/${project.id}/runs/${runId}`),
		async (route) => {
			if (route.request().method() === 'GET') await held;
			await route.fallback();
		}
	);
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto(`/projects/${project.id}?tab=network`);
	const status = page.locator('.map-card .map-body').getByRole('status');
	await expect(status).toHaveText('Loading the latest run’s results…');
	await expect(page.locator('svg.schematic g.node').first()).toBeVisible();
	const before = (await page.locator('.map-card .map-body').boundingBox())!;

	release();
	await expect(page.locator('svg.schematic g.node').filter({ hasText: 'Upper farm' })).toHaveAttribute('data-supply', /^(met|short|low)$/);
	await expect(status).toHaveText('');
	const after = (await page.locator('.map-card .map-body').boundingBox())!;
	expect(after.y).toBe(before.y);
	expect(after.height).toBe(before.height);
});

test('after a dam capacity edit the card’s Dam at end of run agrees with the map’s dam colouring: both read the run’s capacity (issue #173)', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network dam end of run');
	await createRun(page.request, project.id, 'Baseline');
	// Upper farm's dam halved after the run (150 000 m³ in the run, 75 000 m³ now).
	const upperId = project.model.nodes[1]!.id;
	await putModel(page.request, project.id, {
		...project.model,
		nodes: project.model.nodes.map((n) => (n.id === upperId ? { ...n, damCapacityM3: 75_000 } : n))
	});
	await page.goto(`/projects/${project.id}?tab=network`);
	await page.getByLabel('Colour hydrological units by').selectOption({ label: 'Dam level, end of latest run' });
	const meta = page.locator('svg.schematic g.node').filter({ hasText: 'Upper farm' }).locator('text.meta');
	// The % is the run's (issue #173); the dam edited since adds its capacity now (issue #444).
	await expect(meta).toHaveText(/^\d+(% full|%, at its minimum) · now 75\u202f000 m³$/);
	const mapPct = (await meta.textContent())!.match(/^(\d+)%/)![1];

	await nodeList(page).getByRole('button', { name: /^Upper farm/ }).click();
	const tile = card(page).locator('.tile').filter({ hasText: 'Dam at end of run' });
	await expect(tile.locator('.t-v')).toHaveText(`${mapPct}%`);
	await expect(tile.locator('.t-s')).toHaveText('of 150\u202f000 m³ in the run');
	await expect(card(page)).toContainText(/Dam\s*75\u202f000 m³/);
});

test('without a run there is nothing to colour by, so the menu isn’t offered', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network colours no run');
	await page.goto(`/projects/${project.id}?tab=network`);
	await expect(page.locator('svg.schematic g.node').filter({ hasText: 'Upper farm' })).toBeVisible();
	await expect(page.getByLabel('Colour hydrological units by')).toHaveCount(0);
	await expect(page.locator('svg.schematic g.node[data-supply]')).toHaveCount(0);
});

test('a note’s link opens the map with its node picked', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network map node link');
	await page.goto(`/projects/${project.id}?tab=network&node=${project.model.nodes[1]!.id}`);
	await expect(card(page).getByRole('heading', { name: 'Upper farm' })).toBeVisible();
	// Its notes are on the card, as on the table row.
	await expect(card(page).getByRole('button', { name: /^Notes on Upper farm/ })).toBeVisible();
});

test('the grids open in a modal from the map, edit the same model, save, and close back to the map', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Grid modal');
	await page.goto(`/projects/${project.id}?tab=network`);

	await (await gridLink(page, 'Planted areas')).click();
	await expect(page).toHaveURL(/\?tab=network&grid=planted-areas$/);
	const grid = page.getByRole('dialog', { name: 'Planted areas' });
	// The Crops tab's own grid, unchanged: same labels, same total row.
	const area = grid.getByLabel('Orchard on Upper farm, ha');
	await expect(area).toHaveValue('20');
	await expect(grid.getByRole('heading', { name: 'Crop factors' })).toHaveCount(0);
	// One heading per modal: the title names the grid, the grid has no heading of its own.
	await expect(grid.getByRole('heading')).toHaveText(['Planted areas']);
	await expect(grid).toContainText('No unsaved changes');
	await expectNoViolations(page);

	await area.fill('30');
	await area.press('Tab');
	await expect(grid).toContainText('Unsaved changes to the model');
	// Done leaves the edit for the page's save bar and drops the grid from the URL.
	await grid.getByRole('button', { name: 'Done' }).click();
	await expect(grid).toHaveCount(0);
	await expect(page).toHaveURL(/\?tab=network$/);
	await expect(page.getByRole('region', { name: 'Unsaved model changes' })).toBeVisible();

	// Another grid shows the same unsaved model, and saves it with a reason.
	await (await gridLink(page, 'Crop factors')).click();
	const factors = page.getByRole('dialog', { name: 'Crop factors' });
	await expect(factors.getByLabel('Orchard crop factor, Oct')).toHaveValue('0.6');
	await expect(factors.getByRole('heading')).toHaveText(['Crop factors']);
	await factors.getByRole('textbox', { name: 'Reason for this change (optional)' }).fill('Block replanted');
	await factors.getByRole('button', { name: 'Save changes' }).click();
	await expect(factors).toContainText('No unsaved changes');
	expect(await savedCropArea(page, project.id, 'Upper farm')).toBe(300_000);
	await page.keyboard.press('Escape');
	await expect(factors).toHaveCount(0);
	await expect(page).toHaveURL(/\?tab=network$/);

	// The menu names every grid in the order Crops & demand's does (issue #463); it closes on Escape.
	const menu = page.locator('details.grids-menu');
	await menu.locator('summary').click();
	await expect(page.getByRole('group', { name: 'Open as a table' }).getByRole('link')).toHaveText([
		'Hydrological unit table',
		'Crop factors',
		'Planted areas',
		'Irrigation systems',
		'Transfers',
		'Demands'
	]);
	await page.keyboard.press('Escape');
	await expect(page.getByRole('group', { name: 'Open as a table' })).toBeHidden();
	await expect(menu.locator('summary')).toBeFocused();

	// Transfers too; Back closes a grid as well.
	await (await gridLink(page, 'Transfers')).click();
	await expect(page.getByRole('dialog', { name: 'Transfers' }).getByLabel('Enabled, transfer 1')).toBeChecked();
	await page.goBack();
	await expect(page.getByRole('dialog', { name: 'Transfers' })).toHaveCount(0);

	// The crop grids live only in the modal now (Crops & demand is cards and bars), so they open over the Crops tab too.
	await page.goto(`/projects/${project.id}?tab=crops&grid=planted-areas`);
	await expect(page.getByRole('dialog', { name: 'Planted areas' }).getByLabel('Orchard on Upper farm, ha')).toHaveValue('30');
	await closeModal(page);
	await expect(page).toHaveURL(/\?tab=crops$/);

	// Over the grid's own tab it isn't opened: the Transfers table is already on the page.
	await page.goto(`/projects/${project.id}?tab=transfers&grid=transfers`);
	await expect(page.getByLabel('Enabled, transfer 1')).toBeChecked();
	await expect(page.getByRole('dialog')).toHaveCount(0);
	await expect(page).toHaveURL(/\?tab=transfers$/);
});

test('a viewer reads a grid in the modal, and can only close it', async ({ page, owner, signIn }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Grid modal viewer');
	const viewer = await signIn('Grid modal viewer');
	await addMember(page.request, project.id, viewer.user.email, 'viewer');
	const v = viewer.page;
	await v.goto(`/projects/${project.id}?tab=network&grid=planted-areas`);
	const grid = v.getByRole('dialog', { name: 'Planted areas' });
	await expect(grid.getByLabel('Orchard on Upper farm, ha')).not.toBeEditable();
	await expect(grid.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
	await grid.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(v).not.toHaveURL(/grid=/);
});

test.describe('phone', () => {
	test.use({ viewport: { width: 390, height: 844 } });

	test('the map stacks: schematic, then the card and the list; a grid fills the screen', async ({ page, owner }) => {
		void owner;
		const project = await seedRunnableProject(page.request, 'Network map phone');
		await page.goto(`/projects/${project.id}?tab=network`);
		await nodeList(page).getByRole('button', { name: /^Upper farm/ }).click();
		await expect(card(page).getByRole('heading', { name: 'Upper farm' })).toBeVisible();
		const drawing = (await page.locator('svg.schematic').boundingBox())!;
		const cardBox = (await card(page).boundingBox())!;
		expect(cardBox.y).toBeGreaterThan(drawing.y);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
		await expectNoViolations(page);

		await (await gridLink(page, 'Planted areas')).click();
		const grid = page.getByRole('dialog', { name: 'Planted areas' });
		await expect(grid.getByLabel('Orchard on Upper farm, ha')).toBeVisible();
		// Edge to edge (the page's scrollbar gutter aside).
		const box = (await grid.boundingBox())!;
		expect(box.x).toBe(0);
		expect(box.width).toBeGreaterThan(370);
		await expectNoViolations(page);
	});
});

/** Whether `inner`'s box lies inside `outer`'s (both on screen now). */
async function inside(inner: import('@playwright/test').Locator, outer: import('@playwright/test').Locator): Promise<boolean> {
	const [a, b] = [await inner.boundingBox(), await outer.boundingBox()];
	return !!a && !!b && a.x >= b.x - 1 && a.y >= b.y - 1 && a.x + a.width <= b.x + b.width + 1 && a.y + a.height <= b.y + b.height + 1;
}

test('a pick is kept in the URL: Back steps through the picks and a reload keeps the last', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network pick URL');
	const [, upper, lower] = project.model.nodes.map((n) => n.id as string);
	await page.goto(`/projects/${project.id}?tab=network`);
	await nodeList(page).getByRole('button', { name: /^Upper farm/ }).click();
	await expect(page).toHaveURL(new RegExp(`[?&]node=${upper}`));
	await nodeList(page).getByRole('button', { name: /^Lower farm/ }).click();
	await expect(page).toHaveURL(new RegExp(`[?&]node=${lower}`));
	await expect(card(page).getByRole('heading', { name: 'Lower farm' })).toBeVisible();
	await page.goBack();
	await expect(page).toHaveURL(new RegExp(`[?&]node=${upper}`));
	await expect(card(page).getByRole('heading', { name: 'Upper farm' })).toBeVisible();
	await expect(nodeList(page).getByRole('button', { name: /^Upper farm/ })).toHaveAttribute('aria-pressed', 'true');
	await page.goForward();
	await expect(card(page).getByRole('heading', { name: 'Lower farm' })).toBeVisible();
	await page.reload();
	await expect(card(page).getByRole('heading', { name: 'Lower farm' })).toBeVisible();
	// Editing a node picks it too, so closing the sheet leaves the map on it.
	await nodeList(page).getByRole('button', { name: /^Upper farm/ }).click();
	await nodeList(page).getByRole('button', { name: 'Edit Upper farm' }).click();
	await page.getByRole('dialog', { name: 'Edit Upper farm' }).getByRole('button', { name: 'Next hydrological unit' }).click();
	await expect(page).toHaveURL(new RegExp(`[?&]node=${lower}`));
	await closeModal(page);
	await expect(card(page).getByRole('heading', { name: 'Lower farm' })).toBeVisible();
});

test('on a big network a picked node is brought into view, in the drawing and in the list', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1280, height: 800 });
	const project = await createProject(page.request, 'Network big pick');
	const model = sampleModel();
	const [gauge, farm] = [model.nodes[0]!, model.nodes[1]!];
	model.nodes = [gauge, ...Array.from({ length: 30 }, (_, i) => ({ ...farm, id: crypto.randomUUID(), name: `Unit ${String(i + 1).padStart(2, '0')}`, sortOrder: i + 2 }))];
	model.cropAreas = [];
	model.transfers = [];
	await putModel(page.request, project.id, model);
	await page.goto(`/projects/${project.id}?tab=network`);
	await waitForMapFit(page);
	const scroller = page.locator('.map-card .scroller');
	const list = page.locator('.node-list');

	// The last row of the list: its node on the drawing scrolls into the drawing's box.
	await nodeList(page).getByRole('button', { name: /^Unit 30/ }).click();
	const last = page.locator('svg.schematic g.node.selected');
	await expect(last).toContainText('Unit 30');
	await expect.poll(() => inside(last, scroller)).toBe(true);

	// A node picked on the drawing: its row scrolls into the list's card.
	await nodeList(page).getByRole('button', { name: /^Unit 30/ }).scrollIntoViewIfNeeded();
	const first = page.locator('svg.schematic g.node').filter({ hasText: 'Unit 01' });
	await first.scrollIntoViewIfNeeded();
	await first.click();
	const row = nodeList(page).getByRole('button', { name: /^Unit 01/ });
	await expect(row).toHaveAttribute('aria-pressed', 'true');
	await expect.poll(() => inside(row, list)).toBe(true);

	// A link to the last node lands with both in view.
	await page.goto(`/projects/${project.id}?tab=network&node=${model.nodes.at(-1)!.id as string}`);
	await waitForMapFit(page);
	await expect.poll(() => inside(page.locator('svg.schematic g.node.selected'), scroller)).toBe(true);
	await expect.poll(() => inside(nodeList(page).getByRole('button', { name: /^Unit 30/ }), list)).toBe(true);
});

test('the node sheet runs in the order water moves, with the section menu fixed above it', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network sheet order');
	await page.goto(`/projects/${project.id}?tab=network`);
	const sheet = await openNodeForm(page, 'Upper farm');
	const legends = [
		'Catchment area',
		'Flow share',
		'Dam',
		'Dam survey and releases',
		'Routing',
		'Supply',
		'Irrigation',
		'Demand objects',
		'Combined boreholes (one capacity)',
		'Individual boreholes',
		'Land cover',
		// The unit's own base-flow loss and gain (engine 1.86.0, issue #523 B1).
		'Base-flow loss and gain',
		// Last, where the unit's water leaves it: the reach below (engine 1.75.0, issue #444).
		'Bed losses in the reach below'
	];
	await expect(sheet.locator('details.sec > summary > .sec-title')).toHaveText(legends);
	// The pages' section menu (common/SectionNav, issue #462), as a bar in the sheet's fixed sub-header: the same
	// sections in the same order, each by its legend word for word, on the bar and in More alike (issue #586 R4-N).
	const menu = sheet.getByRole('navigation', { name: 'Sections of the form' });
	const onBar = menu.locator('.groups').getByRole('link');
	await expect(onBar.first()).toBeVisible();
	const kept = await onBar.count();
	await expect(onBar).toHaveText(legends.slice(0, kept));
	const more = menu.getByRole('button', { name: /^More sections/ });
	if (kept < legends.length) {
		await more.click();
		await expect(menu.locator('.pop').getByRole('link')).toHaveText(legends.slice(kept));
		await page.keyboard.press('Escape');
		await expect(more).toBeFocused();
	} else await expect(more).toHaveCount(0);
	// At most two rows: the bar's links and More, by their distinct tops.
	// By role, as section-nav.spec.ts's barRows: the fit's hidden copies of More (tabindex -1, laid out apart) aren't the bar.
	const boxes = await Promise.all([...(await onBar.all()), ...(await more.all())].map((l) => l.boundingBox()));
	const tops = boxes.map((b) => Math.round(b!.y));
	expect(new Set(tops).size).toBeLessThanOrEqual(2);
	await expect(menu.getByText('On this page')).toHaveCount(0);

	const url = page.url();
	await menu.getByRole('link', { name: 'Routing', exact: true }).click();
	// The section's card heading (its summary, issue #521) takes the focus.
	const target = sheet.locator('details.sec').filter({ has: page.locator('summary > .sec-title', { hasText: /^Routing$/ }) }).locator(':scope > summary');
	await expect(target).toBeFocused();
	await expect(target).toBeInViewport();
	// No fragment in the URL (the sheet's own `edit=` stays as it was), and the section is marked as the one being read.
	expect(page.url()).toBe(url);
	await expect(menu.getByRole('link', { name: 'Routing', exact: true })).toHaveAttribute('aria-current', 'location');
	// The menu sits in the sheet's fixed sub-header, so it is still on screen after the jump, and the page under the
	// sheet keeps its own scroll padding (the menu covers none of it).
	await expect(menu).toBeInViewport();
	expect(await page.evaluate(() => document.documentElement.style.scrollPaddingTop)).toBe('');
	// Scrolling the form by hand moves the mark: the last section, once the form is at its end.
	await scrollToEnd(sheet.locator('.body'));
	if (kept === legends.length) await expect(menu.getByRole('link', { name: 'Bed losses in the reach below' })).toHaveAttribute('aria-current', 'location');
	else await expect(more).toHaveAccessibleName(/including the one being read/);
	await expectNoViolations(page);
});

test('fields only another set-up reads fold behind one line saying why, read-only, with what would use them', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network unused fields');
	await page.goto(`/projects/${project.id}?tab=network`);
	await page.getByTestId('section-header').getByRole('button', { name: '+ Add hydrological unit' }).click();
	const sheet = page.getByRole('dialog', { name: /^Edit Unit/ });
	// No dam: the dam's other fields are one line, not seven greyed-out cells (issue #521); opened, they show read-only.
	const dam = await openNodeSection(sheet, 'Dam');
	const noDam = dam.locator('details.unused');
	await expect(noDam.locator('summary')).toContainText('Not used without a dam (capacity 0): Initial, Minimum level, Area when full, Area exponent, Seepage, Seepage returning, Outlet capacity.');
	const minimum = sheet.getByLabel('Minimum level (%)');
	await expect(minimum).toBeHidden();
	await noDam.locator('summary').click();
	await expect(noDam.getByText('Enter a capacity to use these.', { exact: true })).toBeVisible();
	await expect(minimum).toHaveAttribute('readonly', '');
	await expect(minimum).toHaveAccessibleDescription(/^Not used without a dam \(capacity 0\)/);
	// The flow share is the unit's natural MAR share, shown after a run, not a field (engine 1.105.0, issue #616): no
	// manual share or high/low areas to fold away.
	const share = await openNodeSection(sheet, 'Flow share');
	await expect(share.getByTestId('node-share')).toContainText('After a run');
	await expect(share.locator('details.unused')).toHaveCount(0);
	await expect(sheet.getByLabel('Manual (%)')).toHaveCount(0);
	const area = await openNodeSection(sheet, 'Catchment area');
	await expect(area.locator('details.unused')).toHaveCount(0);
	await expect(sheet.getByLabel('High-MAP (km²)')).toHaveCount(0);
	// A capacity: the dam's fields are used, and editable among the first ones.
	await sheet.getByLabel('Capacity (m³)').fill('5000');
	await expect(minimum).not.toHaveAttribute('readonly', '');
	await expect(dam.locator('details.unused')).toHaveCount(0);
});

test('removing a node from its sheet asks, names what goes with it, and leaves the focus on the page', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network sheet remove');
	await page.goto(`/projects/${project.id}?tab=network`);
	const sheet = await openNodeForm(page, 'Upper farm');
	await sheet.getByRole('button', { name: 'Remove Upper farm' }).click();
	const box = page.getByRole('alertdialog', { name: 'Remove “Upper farm”?' });
	await expect(box).toContainText('Its 1 crop area and 1 transfer go with it.');
	await expect(box).not.toContainText('(s)');
	await expect(box.getByRole('button', { name: 'Remove hydrological unit' })).toBeVisible();
	await answerConfirm(page, true);
	await expect(page.getByRole('dialog', { name: /^Edit / })).toHaveCount(0);
	// The focus goes to the list row now in its place, as the node table does (issue #933).
	await expect(nodeList(page).getByRole('button', { name: /^Lower farm/ })).toBeFocused();
	await expect(nodeList(page).getByRole('button', { name: /^(?!Edit |Details )/ })).toHaveCount(2);
});

test('a unit’s sheet points to its planted areas and transfers', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network sheet elsewhere');
	await page.goto(`/projects/${project.id}?tab=network`);
	const sheet = await openNodeForm(page, 'Upper farm');
	const line = sheet.getByTestId('node-elsewhere');
	await expect(line).toHaveText('Set elsewhere: its crops, 20.00 ha planted, 1 crop; its transfers, 1 transfer, to Lower farm.');
	// The planted areas open in the farm drawer, in place of the sheet.
	const planted = line.getByRole('link', { name: '20.00 ha planted, 1 crop' });
	await expect(planted).toHaveAttribute('href', /[?&]farm=/);
	await expect(planted).not.toHaveAttribute('href', /[?&]edit=/);
	await expect(line.getByRole('link', { name: '1 transfer, to Lower farm' })).toHaveAttribute('href', '?tab=transfers');
});

test('the header adds an other water user, opening its form on its name', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network add user');
	await page.goto(`/projects/${project.id}?tab=network`);
	await page.getByTestId('section-header').getByRole('button', { name: '+ Add other user' }).click();
	const sheet = page.getByRole('dialog', { name: 'Edit Other user 1' });
	await expect(sheet.getByLabel('Name', { exact: true })).toBeFocused();
	await expect(sheet.getByRole('combobox', { name: 'Kind' })).toHaveValue('user');
});

test('an empty network offers the map as a start to an editor, and tells a viewer who builds it', async ({ page, owner, signIn }) => {
	void owner;
	const project = await createProject(page.request, 'Network empty');
	await page.goto(`/projects/${project.id}?tab=network`);
	const empty = page.getByTestId('network-empty');
	await expect(empty.getByRole('button', { name: 'Add outflow gauge' })).toBeVisible();
	await expect(empty.getByRole('link', { name: 'Start from the map' })).toHaveAttribute('href', '?tab=map&start=1');

	const viewer = await signIn('Network empty viewer');
	await addMember(page.request, project.id, viewer.user.email, 'viewer');
	await viewer.page.goto(`/projects/${project.id}?tab=network`);
	const vEmpty = viewer.page.getByTestId('network-empty');
	await expect(vEmpty).toHaveText('No hydrological units yet. An editor builds the network here or from the Map.');
	await expect(vEmpty.getByRole('button')).toHaveCount(0);
	await expect(vEmpty.getByRole('link')).toHaveCount(0);
});

test('the drawing’s text and the supply tile say it in the workspace’s words', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Network words');
	await createRun(page.request, project.id, 'Baseline');
	await page.goto(`/projects/${project.id}?tab=network`);
	const tree = page.getByRole('list', { name: 'Drainage tree' });
	await expect(tree).toContainText('Upper farm, hydrological unit');
	await expect(tree).not.toContainText(', farm,');
	await nodeList(page).getByRole('button', { name: /^Upper farm/ }).click();
	// The tile's tint has its band in words under it.
	await expect(card(page).getByTestId('supply-band')).toHaveText(/supplied$/);
});

test('a double-click on a node in the drawing opens its form; a single click only picks it', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1440, height: 960 });
	const project = await createProject(page.request, 'Double-click a node');
	await putModel(page.request, project.id, sampleModel());
	await page.goto(`/projects/${project.id}?tab=network`);
	const upper = page.locator('svg.schematic g.node').filter({ hasText: 'Upper farm' });
	await upper.click();
	await expect(page.getByTestId('node-card')).toContainText('Upper farm');
	await expect(page.getByRole('dialog', { name: /^Edit / })).toHaveCount(0);
	await upper.dblclick();
	const sheet = page.getByRole('dialog', { name: /^Edit Upper farm/ });
	await expect(sheet).toBeVisible();
	await expect(page).toHaveURL(/[?&]edit=/);
	// Nothing changed: a double-click isn't a drag onto another node.
	await expect(page.getByRole('region', { name: 'Unsaved model changes' })).toHaveCount(0);
});

// A sheet or grid shuts at once on Done, and its parameter leaves the URL only when the navigation
// lands. An open in that gap overtook the drop: the same one's link or Edit did nothing, and another's
// left Back reopening the one just closed (frontend/src/lib/nav/closeNav.ts).
test('a grid link pressed as the grid closes, before the URL drops it, opens that grid, and Back closes it', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Grid quick reopen');
	await page.goto(`/projects/${project.id}?tab=network`);
	const menuLink = (name: string) => page.locator('.grids-pop a', { hasText: new RegExp(`^${name}$`) });

	await (await gridLink(page, 'Planted areas')).click();
	await expect(page.getByRole('dialog', { name: 'Planted areas' })).toBeVisible();
	await doneThenClick(page, menuLink('Planted areas'));
	await expect(page.getByRole('dialog', { name: 'Planted areas' })).toBeVisible();
	await expect(page).toHaveURL(/\?tab=network&grid=planted-areas$/);
	await page.goBack();
	await expect(page.getByRole('dialog')).toHaveCount(0);
	await expect(page).toHaveURL(/\?tab=network$/);

	await (await gridLink(page, 'Planted areas')).click();
	await expect(page.getByRole('dialog', { name: 'Planted areas' })).toBeVisible();
	await doneThenClick(page, menuLink('Crop factors'));
	await expect(page.getByRole('dialog', { name: 'Crop factors' })).toBeVisible();
	await page.goBack();
	await expect(page.getByRole('dialog')).toHaveCount(0);
	await expect(page).toHaveURL(/\?tab=network$/);
});

test('a closed grid modal’s late close event leaves the grid opened after it alone', async ({ page, owner }) => {
	// The browser fires a dialog's `close` from a queued task. Done takes the grid modal out of the page
	// with the URL drop, and a grid opened before that task ran got the removed dialog's event: its `open`
	// write reached the binding the new modal shares, which shut it and dropped `grid` again (CI run
	// 40790517572, the test above). The event is held here and let go once the new modal is open: an
	// order a busy browser can run them in, made certain. Held on the dialog itself, ahead of the app's
	// own listener: once the dialog is out of the page (the URL drop can come before the task) its event
	// no longer passes the window.
	void owner;
	const project = await seedRunnableProject(page.request, 'Grid late close');
	await page.goto(`/projects/${project.id}?tab=network`);
	const grid = page.getByRole('dialog', { name: 'Planted areas' });
	await (await gridLink(page, 'Planted areas')).click();
	await expect(grid).toBeVisible();
	type Held = { dialog: HTMLDialogElement; release: boolean };
	await grid.evaluate((d) => {
		const w = window as unknown as Held;
		w.dialog = d as HTMLDialogElement;
		w.release = false;
		d.addEventListener(
			'close',
			(e) => {
				if (!w.release) e.stopImmediatePropagation();
			},
			{ capture: true }
		);
	});

	await grid.getByRole('button', { name: 'Done' }).click();
	await expect(grid).toHaveCount(0);
	await expect(page).toHaveURL(/\?tab=network$/);
	await (await gridLink(page, 'Planted areas')).click();
	await expect(grid).toBeVisible();

	// The removed dialog's close event runs now, on a dialog no longer in the page.
	const removed = await page.evaluate(() => {
		const w = window as unknown as Held;
		w.release = true;
		const d = w.dialog;
		d.dispatchEvent(new Event('close'));
		return !d.isConnected;
	});
	expect(removed).toBe(true);
	await expect(grid).toBeVisible();
	await expect(page).toHaveURL(/\?tab=network&grid=planted-areas$/);
	await expect(page.locator('html:not([data-closing])')).toBeAttached();
});

test('a unit’s Edit pressed as its sheet closes, before the URL drops it, opens that unit, and Back closes it', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Node sheet quick reopen');
	await page.goto(`/projects/${project.id}?tab=network`);
	const rowEdit = (name: string) => page.locator('button.row-edit', { hasText: name });

	await openNodeForm(page, 'Upper farm', { folded: true });
	await doneThenClick(page, rowEdit('Upper farm'));
	await expect(page.getByRole('dialog', { name: 'Edit Upper farm' })).toBeVisible();
	await page.goBack();
	await expect(page.getByRole('dialog')).toHaveCount(0);
	await expect(page).not.toHaveURL(/[?&]edit=/);

	await openNodeForm(page, 'Upper farm', { folded: true });
	await doneThenClick(page, rowEdit('Lower farm'));
	await expect(page.getByRole('dialog', { name: 'Edit Lower farm' })).toBeVisible();
	await page.goBack();
	await expect(page.getByRole('dialog')).toHaveCount(0);
	await expect(page).not.toHaveURL(/[?&]edit=/);
});
