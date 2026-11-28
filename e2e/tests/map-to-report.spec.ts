// The whole chain from an empty project to a report, as a fresh owner drives
// it (docs/design/start-from-map.md § The flow, docs/maps.md § Delineation and
// § Start from the map, docs/ui.md § Map and § Report), against the committed
// synthetic DEM the e2e API reads (DEM_URL, support/dem.ts). Each stage has
// its own spec (map-delineate, map-subcatchments, map-start, map-start-data,
// report, server-report); this one checks the hand-overs between them:
// - Start from the map: Delineate the catchment from its outlet, Sub-catchments
//   with one click below the dam (two pieces: above the dam, and the outlet's),
//   a dam placed inside the upper piece, the proposal ticked and applied.
// - The data step: the units' rain and MAP reviewed together (Tick all,
//   Apply), after which Rain for each unit and MAP for each unit are Done (no
//   sliver "rest of the catchment" left without land to read rain for:
//   start.ts REST_SLIVER); Rain from the boundary from its link (Apply), then
//   Done. The synthetic MAP grid and CHIRPS fixtures (and their committed
//   copy) cover the synthetic DEM's catchment, so each unit's MAP is proposed
//   and the feeds Start created fetch offline (scoped worker ticks,
//   FEED_SOURCE=fixtures), as they would read CHIRPS in production.
// - What a user types by hand: the A-pan row and the dam's volume (the list
//   says both are the user's to enter).
// - Run the model from Runs & results, open its report, and (with MinIO and
//   Mailpit up, as CI has them) Email me the PDF, rendered by a worker tick.
import type { Page } from '@playwright/test';
import { updateSettings } from '../support/api.ts';
import { answerConfirm } from '../support/confirm.ts';
import { FIXTURE_DAM, FIXTURE_OUTLET } from '../support/dem.ts';
import { API_URL } from '../support/env.ts';
import { expect, test } from '../support/fixtures.ts';
import { runJobsTick } from '../support/jobs.ts';
import { openMap } from '../support/map.ts';
import { loadSyntheticMapGrid } from '../support/mapGrid.ts';

const startSheet = (page: Page) => page.getByRole('dialog', { name: 'Start the model from the map' });
const bar = (page: Page) => page.getByTestId('map-draw-bar');
const listItem = (page: Page, id: string) => startSheet(page).getByTestId('start-data-list').locator(`[data-item="${id}"]`);
/** Inside the upper piece, on the river above the dam wall's click. [lon, lat] */
const DAM_POINT: [number, number] = [FIXTURE_DAM[0], -33.4];

const S3 = process.env.S3_ENDPOINT ?? 'http://127.0.0.1:9002';
const MAILPIT = process.env.MAILPIT_URL ?? 'http://localhost:8026';
const reachable = (url: string) =>
	fetch(url, { signal: AbortSignal.timeout(1500) })
		.then((r) => r.ok)
		.catch(() => false);

/** The project's feeds, as Data feeds lists them. */
const feedsOf = async (page: Page, id: string) =>
	((await (await page.request.get(`${API_URL}/projects/${id}/feeds`)).json()) as { feeds: { name: string; lastDataDate: string | null; lastError: string | null }[] }).feeds;

test('a fresh owner goes from an empty project to a report: delineate, sub-catchments, a dam, Start, the data list, a run, its report', async ({ page, owner }) => {
	void owner;
	// One chain (each stage needs the last): a delineation, a routed proposal, two data proposals, a run, a report.
	test.setTimeout(180_000);
	// The synthetic MAP grid the units' MAP is proposed from (it covers the synthetic DEM's catchment).
	await loadSyntheticMapGrid();

	// 1. A new project, guided (the default): it opens on its Map, at Start from the map's first step.
	await page.goto('/');
	await page.getByRole('button', { name: 'New project' }).first().click();
	const dialog = page.getByRole('dialog', { name: 'New project' });
	await dialog.getByLabel('Name').fill('Map to report');
	await expect(dialog.getByRole('radio', { name: 'Guided, from the map' })).toBeChecked();
	await dialog.getByRole('button', { name: 'Create project' }).click();
	await expect(page).toHaveURL(/\/projects\/[^/?]+\?tab=map&start=1$/);
	await expect(page.locator('.map-page[data-ready]')).toBeVisible();
	await expect(page.getByTestId('start-sheet')).toHaveAttribute('data-step', 'boundary');
	const id = /\/projects\/([^/?]+)/.exec(page.url())![1]!;

	// 2. Delineate the catchment from its outlet, and accept it as the boundary.
	await startSheet(page).getByTestId('start-delineate').click();
	await bar(page).getByTestId('map-enter-coordinates').click();
	const d = page.getByRole('dialog', { name: 'Delineate a catchment' });
	await d.getByLabel('Latitude').fill(String(FIXTURE_OUTLET[1]));
	await d.getByLabel('Longitude').fill(String(FIXTURE_OUTLET[0]));
	await d.getByTestId('delineate-submit').click();
	await page.getByRole('dialog', { name: 'The delineated catchment' }).getByTestId('delineate-accept-boundary').click();
	await expect(page.getByTestId('start-sheet')).toHaveAttribute('data-step', 'points');

	// 3. Sub-catchments, one click below the dam: the piece above it and the outlet's, back in the sheet as units.
	await startSheet(page).getByTestId('start-subcatchments').click();
	const clicks = page.getByTestId('map-click-bar');
	await expect(clicks).toBeVisible();
	await expect(page.locator('.map-wrap')).not.toHaveAttribute('data-status', 'loading');
	// settled: Enter coordinates is a <details> only a click or a failed map opens, and the map has stopped loading (awaited above).
	if (!(await clicks.getByTestId('map-click-lat').isVisible())) await clicks.getByText('Enter coordinates').click();
	await clicks.getByTestId('map-click-lat').fill(String(FIXTURE_DAM[1]));
	await clicks.getByTestId('map-click-lon').fill(String(FIXTURE_DAM[0]));
	await clicks.getByTestId('map-click-add').click();
	await expect(clicks.getByTestId('map-click-piece')).toHaveCount(1);
	await clicks.getByTestId('map-click-save').click();
	await expect(page.getByTestId('map-notice')).toContainText('each a hydrological unit in the Start sheet');
	await expect(page.getByTestId('start-sheet')).toHaveAttribute('data-step', 'points');

	// 4. The dam, placed inside the upper piece: part of its unit's composite dam.
	await startSheet(page).getByTestId('start-place').click();
	await bar(page).getByTestId('map-enter-coordinates').click();
	const place = page.getByRole('dialog', { name: 'Place a point' });
	await place.getByLabel('Kind').selectOption('dam');
	await place.getByLabel(/^Name/).fill('Valley dam');
	await place.getByLabel('Latitude').fill(String(DAM_POINT[1]));
	await place.getByLabel('Longitude').fill(String(DAM_POINT[0]));
	await place.getByRole('button', { name: 'Place the point' }).click();
	await expect(page.getByTestId('map-notice')).toContainText('Placed dam “Valley dam” on the map.');
	await expect(startSheet(page).getByTestId('start-count')).toHaveText('2 units, plus the rest of the catchment; 1 dam or pump as part of the unit around it.');

	// 5. The proposal: Tick all, Apply. The pieces cover the catchment, so the rest has no land (not a sliver of it).
	await startSheet(page).getByTestId('start-propose').click();
	await expect(page.getByTestId('start-sheet')).toHaveAttribute('data-step', 'review');
	const review = page.getByTestId('start-review');
	await expect(review.getByTestId('start-unit')).toHaveCount(2);
	await expect(review.getByTestId('start-unit').first().getByTestId('start-composite-dam')).toContainText('Its composite dam: Valley dam.');
	await startSheet(page).getByTestId('start-tick-all').click();
	await expect(review.getByTestId('start-tick-rest')).not.toBeChecked();
	await expect(review.getByTestId('start-rest-empty')).toHaveText('The units’ boundaries cover the catchment, so nothing is left for it: Tick every value leaves it out.');
	await startSheet(page).getByTestId('start-apply').click();
	await page.getByRole('alertdialog', { name: 'Apply the ticked values?' }).getByRole('button', { name: 'Apply' }).click();
	await expect(page.getByTestId('start-sheet')).toHaveAttribute('data-step', 'data');
	await expect(page.getByTestId('map-notice')).toContainText('Started the model from the map.');
	for (const item of ['unit-rain', 'rain', 'evaporation', 'dams', 'run']) await expect(listItem(page, item)).toHaveAttribute('data-status', 'todo');

	// 6. The units' rain and MAP, reviewed together: Tick all, Apply (after the confirm), and both items are Done for every unit with land.
	const units = startSheet(page).getByTestId('start-units-data');
	await expect(units).toHaveAttribute('data-ready', 'true');
	await expect(units.getByTestId('start-units-tick-rain')).toHaveCount(2);
	await expect(units.getByTestId('start-units-tick-map')).toHaveCount(2);
	await expect(units).toContainText('MAP: ');
	await units.getByTestId('start-units-tick-all').click();
	await units.getByTestId('start-units-apply').click();
	await answerConfirm(page, true, '2 units get their MAP from the MAP grid synthetic');
	await expect(units.getByTestId('start-units-data-done')).toHaveText('Applied: MAP for 2 units; 2 feeds created, 0 updated.');
	await expect(listItem(page, 'unit-rain')).toHaveAttribute('data-status', 'done');
	await expect(listItem(page, 'unit-map')).toHaveAttribute('data-status', 'done');

	// Every unit reads its own rain now, so the boundary's rain is optional (round 4).
	await expect(listItem(page, 'rain')).toContainText('(optional)');

	// 7. Rain from the boundary anyway, from its link: Apply on Data feeds, and the item is Done back on the Map.
	await startSheet(page).getByRole('link', { name: 'Rain from the boundary' }).click();
	const boundaryRain = page.getByRole('region', { name: 'Rain from the catchment boundary' });
	await boundaryRain.getByTestId('boundary-rain-apply').click();
	await expect(boundaryRain.getByTestId('boundary-rain-done')).toContainText('the CHIRPS feed now reads');
	await openMap(page, id, '&start=1');
	await expect(listItem(page, 'rain')).toHaveAttribute('data-status', 'done');

	// 8. The feeds Start created fetch (fixtures, no network): a few scoped ticks, never another spec's jobs.
	for (let i = 0; i < 6 && (await feedsOf(page, id)).some((f) => !f.lastDataDate); i++) await runJobsTick({ projects: [id] });
	const feeds = await feedsOf(page, id);
	expect(feeds, 'the boundary’s feed and one per unit').toHaveLength(3);
	for (const f of feeds) expect(f, f.name).toMatchObject({ lastError: null, lastDataDate: expect.any(String) });

	// By hand: the monthly A-pan and the dam's volume (the list says both are the user's to enter).
	await updateSettings(page.request, id, { apanMm: [150, 180, 220, 230, 190, 160, 110, 80, 60, 60, 80, 110] });
	const model = await (await page.request.get(`${API_URL}/projects/${id}/model`)).json();
	const upper = model.nodes.find((n: { name: string }) => n.name === 'Sub-catchment 1');
	expect(upper, 'the upper piece is a unit').toBeTruthy();
	expect(upper.mapMm, 'its MAP, from the grid').toBeGreaterThan(300);
	upper.damCapacityM3 = 2_000_000;
	upper.pctRunoffToDam = 0.5;
	expect((await page.request.put(`${API_URL}/projects/${id}/model`, { data: model })).status()).toBe(200);
	await openMap(page, id, '&start=1');
	await expect(listItem(page, 'evaporation')).toHaveAttribute('data-status', 'done');
	await expect(listItem(page, 'dams')).toHaveAttribute('data-status', 'done');

	// 9. Run the model from its link in the list.
	await startSheet(page).getByTestId('start-run').click();
	await expect(page).toHaveURL(/[?&]tab=runs/);
	await page.getByLabel(/^Run label/).fill('First from the map');
	await page.getByRole('button', { name: 'Run model' }).click();
	await expect(page.getByRole('heading', { level: 2, name: 'First from the map' })).toBeVisible();
	await openMap(page, id, '&start=1');
	await expect(listItem(page, 'run')).toHaveAttribute('data-status', 'done');

	// 10. Its report: the run's label, and the units and the dam Start made.
	await page.goto(`/projects/${id}?tab=runs`);
	await page.getByRole('link', { name: 'Report', exact: true }).click();
	await expect(page.locator('main[data-report-ready="true"]')).toBeVisible();
	const report = page.getByRole('main');
	await expect(report).toContainText('First from the map');
	const tree = page.getByRole('region', { name: '1. Network' }).getByRole('list', { name: 'Drainage tree' });
	await expect(tree.getByRole('listitem').first()).toHaveText('Outflow gauge, gauge, outlet, level 1');
	await expect(tree.getByRole('listitem').nth(1)).toHaveText(/^Sub-catchment at the outlet, hydrological unit, level 2/);
	await expect(tree.getByRole('listitem').nth(2)).toHaveText(/^Sub-catchment 1, hydrological unit, level 3/);

	// 11. The server's PDF (MinIO and Mailpit; CI has both, a laptop without them stops at the page).
	if (!((await reachable(`${S3}/minio/health/live`)) && (await reachable(`${MAILPIT}/api/v1/info`)))) {
		test.skip(!process.env.CI, 'the server PDF needs MinIO and Mailpit: pnpm dev:s3:up && pnpm dev:mail:up');
	}
	const control = page.locator('.server-pdf');
	await page.getByRole('button', { name: 'Email me the PDF' }).click();
	await expect(control).toHaveAttribute('data-state', 'queued');
	await runJobsTick({ projects: [id], schedule: false });
	await expect(control).toHaveAttribute('data-state', 'done');
	await expect(page.getByRole('link', { name: 'Download the generated PDF' })).toBeVisible();
});
