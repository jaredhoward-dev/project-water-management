// EWR (River & reserve until issue #558; issue #17, option A · Outcomes; docs/ui.md § EWR): one
// run's river against its EWR. The KPI tiles (the EWR headline, the Summary's card until issue #558),
// the reserve strip (the Summary's until issue #558), the flow chart with its windows and shading,
// the days below the reserve per water year, the panels moved from Runs & results, the run picker,
// the links in from the Summary and Runs & results (old #res-… links and ?tab= aliases included),
// the empty state and a viewer.
import type { Page } from '@playwright/test';
import { addMember, createProject, createRun, putModel, sampleModel, updateSettings } from '../support/api.ts';
import { expectNoViolations } from '../support/a11y.ts';
import { answerConfirm } from '../support/confirm.ts';
import { API_URL } from '../support/env.ts';
import { expect, test } from '../support/fixtures.ts';
import { openRiver, riverTile, riverTiles, seedRiverProject } from '../support/river.ts';
import { grouped, ungroup } from '../support/format.ts';
import { pinClockToProject } from '../support/clock.ts';

/** Visible elements on the page that scroll vertically inside themselves (the window is the page's one scroll). */
const innerScrollers = (page: Page) =>
	page.locator('.page').evaluate((root) =>
		[...root.querySelectorAll('*')]
			.filter((e) => e.checkVisibility() && /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 1)
			.map((e) => `${e.tagName.toLowerCase()}.${e.className}`)
	);

type Catchment = { ewrDaysNotMet: number; ewrFractionDaysNotMet: number; meanSimulatedOutflowM3Day: number; meanNaturalFlowM3Day: number };

test('the tiles, the flow chart, the water-year bars and the moved panels, for the newest run', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1440, height: 960 });
	const id = await seedRiverProject(page.request, 'River page');
	await createRun(page.request, id, 'Baseline');
	const second = await createRun(page.request, id, 'Second');
	await openRiver(page, id);

	await expect(page.getByRole('navigation', { name: 'Project sections' }).getByRole('link', { name: 'EWR', exact: true })).toHaveAttribute('aria-current', 'page');
	await expect(page.getByRole('heading', { level: 1, name: 'EWR' })).toBeVisible();
	const context = page.getByTestId('river-context');
	await expect(context).toContainText('Second');
	await expect(context).toContainText('1 Oct 2019 – 30 Sep 2022');
	await expect(context).toContainText(/engine \d+\.\d+\.\d+/);
	await expect(context).toContainText('EWR: pragmatic, by month');
	await expect(page.getByLabel('Run', { exact: true })).toHaveValue(second);

	// The tiles, from the run's own summary.
	const res = await page.request.get(`${API_URL}/projects/${id}/runs/${second}`);
	const c = ((await res.json()) as { run: { summary: { catchment: Catchment } } }).run.summary.catchment;
	// EWR not met, worded as the Summary's card is (issue #162: this tile said "Reserve met" for the same figure).
	// The Worst month tile is gone (issue #175): it restated the largest share in the EWR by month grid's All years row.
	// So is Days below the reserve (issue #177): it repeated this tile's count, and its days a year are a sub line here.
	await expect(riverTiles(page).locator('dt')).toHaveText(['EWR not met', 'Mean simulated outflow']);
	await expect(riverTile(page, 'ewr')).toContainText(`${(c.ewrFractionDaysNotMet * 100).toFixed(1)}%of days`);
	// Both from the pragmatic test the tile counts: its days of the record, then per average year (1 096 days here).
	const perYear = (c.ewrDaysNotMet * 365.25) / 1096;
	const perYearText = perYear < 10 ? String(Math.round(perYear * 10) / 10) : grouped(Math.round(perYear));
	await expect(riverTile(page, 'ewr').locator('dd.sub')).toContainText([
		`${grouped(c.ewrDaysNotMet)} of 1\u202f096 days at the outflow gauge`,
		`${perYearText} ${perYearText === '1' ? 'day' : 'days'} in an average year`
	]);
	await expect(page.locator('[data-kpi="below"]')).toHaveCount(0);
	await expect(riverTile(page, 'outflow')).toContainText(`${Math.round((100 * c.meanSimulatedOutflowM3Day) / c.meanNaturalFlowM3Day)}% of natural`);
	await expect(page.locator('[data-kpi="worst"]')).toHaveCount(0);
	// Same inputs twice, so every change is zero, against the run before.
	await expect(riverTile(page, 'ewr')).toContainText(/0 pp\s*no change\s*vs previous run/);
	await expect(page.getByText('Changes are against the previous run, Baseline.')).toBeVisible();

	// The chart and the bars, then the panels that were Runs & results' River & Reserve group.
	await expect(page.locator('#res-ewr').getByRole('img', { name: /^EWR vs simulated outflow: line chart of Simulated outflow/ })).toBeVisible();
	const years = page.getByRole('region', { name: 'Days below the reserve, each water year' });
	await expect(years.getByRole('img', { name: /^Days below the reserve per water year\. Second: \d+ days below in 3 water years\.$/ })).toBeVisible();
	// The value axis names its unit, and bars that are all 0 say so on the plot rather than looking empty.
	await expect(years.getByTestId('reserve-years-unit')).toHaveText('days below');
	const total = Number(/Second: (\d+) days below/.exec((await years.getByRole('img').getAttribute('aria-label'))!)![1]);
	await expect(years.getByTestId('reserve-years-none')).toHaveCount(total === 0 ? 1 : 0);
	// The last water year's label sits whole inside the plot, not cut off at its right edge (issue #162: "2024/2…").
	const lastLabel = years.locator('text.x').last();
	await expect(lastLabel).toHaveText('2021/22');
	const svgBox = (await years.locator('svg').boundingBox())!;
	const labelBox = (await lastLabel.boundingBox())!;
	expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(svgBox.x + svgBox.width);
	const heat = page.getByRole('region', { name: /^Days below the EWR, by month/ });
	await expect(heat).toBeVisible();
	// % of days not met in the EWR traffic light's three bands, as the portfolio's (stated in the key), each month's
	// band in its words too; the number stays on every month that missed a day.
	await expect(heat.getByRole('list', { name: 'Colour key' }).getByRole('listitem')).toHaveText([
		'Green: under 5% of days not met',
		'Amber: 5% to under 20%',
		'Red: 20% or more',
		'Not simulated'
	]);
	const cells = await heat.locator('tbody td[title]').evaluateAll((tds) => tds.map((td) => ({ cls: td.className.split(' ')[0], title: td.getAttribute('title')!, text: td.querySelector('span[aria-hidden]')!.textContent!.trim() })));
	const simulated = cells.filter((c) => !c.title.endsWith('not simulated'));
	expect(simulated.length).toBeGreaterThan(0);
	for (const c of simulated) {
		const [, notMet, of, band] = /not met on (\d+) of (\d+) days \(\d+%, (green|amber|red)\)/.exec(c.title)!;
		expect(c.cls, c.title).toBe(band);
		expect(band, c.title).toBe(Number(notMet) * 100 < 5 * Number(of) ? 'green' : Number(notMet) * 100 < 20 * Number(of) ? 'amber' : 'red');
		expect(c.text, c.title).toBe(Number(notMet) > 0 ? String(Math.round((100 * Number(notMet)) / Number(of))) : '');
	}
	await expect(page.getByTestId('uncertainty-panel')).toBeVisible();
	await expect(page.getByTestId('outcome-matrix')).toBeVisible();
	await expect(page.getByRole('region', { name: 'Water account' })).toBeVisible();
	// No rule table: the months met by the daily EWR in use (engine 1.116.0), and a line saying what judging them by a
	// rule table too needs and where, not nothing (issue #465); no switch.
	const months = page.locator('#res-reserve');
	await expect(months.getByRole('heading', { level: 2, name: 'Pragmatic EWR met, by month' })).toBeVisible();
	await expect(months.getByTestId('months-judge')).toHaveCount(0);
	const stub = months.getByTestId('reserve-stub');
	await expect(stub).toHaveText('To judge the months by a Reserve rule table too: set one in Settings → Reserve rule tables.');
	await expect(stub.getByRole('link', { name: 'set one in Settings → Reserve rule tables' })).toHaveAttribute('href', '?tab=settings#set-reserve');
	// The panels are the page's own sections, peers of the flow chart and the water-year bars (h2): as h3s they sat
	// under "Days below the reserve, each water year" in a screen reader's outline. No level is skipped.
	await expect(heat.getByRole('heading', { level: 2, name: /^Days below the EWR, by month/ })).toBeVisible();
	await expect(page.locator('#res-ewr-grid').getByRole('heading', { level: 3, name: /^EWR required vs met, each water year/ })).toBeVisible();
	await expect(page.getByRole('region', { name: 'Water account' }).getByRole('heading', { level: 2, name: /^Water account/ })).toBeVisible();
	const levels = await page.getByTestId('river-body').locator('h2, h3, h4, h5, h6').evaluateAll((hs) => hs.filter((h) => h.checkVisibility()).map((h) => Number(h.tagName[1])));
	expect(levels[0]).toBe(2);
	for (let i = 1; i < levels.length; i++) expect(levels[i]! - levels[i - 1]!, `heading ${i}: ${levels.join(' ')}`).toBeLessThanOrEqual(1);
	// Findings first: the two monthly panels, named apart, then the water account; the run-it-yourself tools after
	// them, under their own heading, each one row (name, purpose, ⓘ, Run) until it has run.
	expect(await page.locator('[id^="res-"]').evaluateAll((els) => els.map((e) => e.id))).toEqual([
		// The reserve strip beside the tiles (the Summary's until issue #558).
		'res-reserve-strip',
		'res-ewr',
		'res-reserve-years',
		'res-reserve',
		'res-ewr-grid',
		// Each unit on the map, folded until asked for (ewr-map.spec.ts).
		'res-ewr-map',
		'res-water-account',
		'res-uncertainty',
		'res-sensitivity',
		'res-outcomes',
		'res-irrigation',
		'res-outlook'
	]);
	const tools = page.getByRole('region', { name: 'How sure, and what if' });
	const rows = tools.getByTestId('tool-row');
	await expect(rows.getByRole('heading', { level: 3 })).toHaveText([/^Uncertainty bands/, /^Sensitivity runs/, /^Outcome matrix/, /^How much irrigation can the catchment support\?/, /^Seasonal outlook/]);
	await expect(rows.getByRole('button', { name: /^Run/ })).toHaveText(['Run…', 'Run sensitivity', 'Run…', 'Run…', 'Run…']);
	await expect(rows.getByRole('button', { name: /^About / })).toHaveCount(5);
	for (const row of await rows.all()) expect((await row.boundingBox())!.height).toBeLessThan(60);
	await expect(tools.getByLabel(/^Demand levels/)).toHaveCount(0);

	// The page flows in the window's one scroll (it was fitted to the window until 2026-09-29, and read as the
	// whole page): the chart has a fixed, generous height with the bars beside it as tall, and the next panel's top
	// edge shows inside 1440 × 960, so there is visibly more below.
	const vh = page.viewportSize()!.height;
	const chart = (await page.getByRole('region', { name: 'Flow vs reserve' }).boundingBox())!;
	const bars = (await years.boundingBox())!;
	expect(bars.x).toBeGreaterThan(chart.x + chart.width);
	expect(Math.abs(chart.y + chart.height - (bars.y + bars.height))).toBeLessThan(2);
	expect(chart.height).toBeGreaterThan(500);
	expect((await page.locator('#res-ewr figure.chart .u-over').boundingBox())!.height).toBeGreaterThan(300);
	// The reserve strip beside the tiles (the Summary's until issue #558), its top level with theirs, over the chart.
	const tilesBox = (await page.locator('dl.kpis').boundingBox())!;
	const strip = (await page.getByRole('region', { name: 'Days below the reserve', exact: true }).boundingBox())!;
	expect(strip.x).toBeGreaterThan(tilesBox.x + tilesBox.width - 1);
	expect(Math.abs(strip.y - tilesBox.y)).toBeLessThan(2);
	expect(chart.y).toBeGreaterThan(Math.max(strip.y + strip.height, tilesBox.y + tilesBox.height) - 1);
	// The next panel is the months met (findings first, issue #465).
	expect((await page.locator('#res-reserve').boundingBox())!.y).toBeLessThan(vh);
	expect(await innerScrollers(page)).toEqual([]);
});

test('the flow chart: 30 days / 1 year / All, and the days below the reserve shaded to the EWR not met tile’s count', async ({ page, owner }) => {
	void owner;
	const id = await seedRiverProject(page.request, 'River chart');
	await createRun(page.request, id, 'Baseline');
	await openRiver(page, id);
	const flow = page.getByRole('region', { name: 'Flow vs reserve' });
	const fig = flow.locator('figure.chart');
	const windows = flow.getByRole('group', { name: 'Time window' });
	await expect(windows.getByRole('button', { name: '1 year' })).toHaveAttribute('aria-pressed', 'true');
	await expect(fig).toHaveAttribute('data-view-end', '2022-09-30');
	await expect(fig).toHaveAttribute('data-view-start', '2021-09-30');
	await windows.getByRole('button', { name: '30 days' }).click();
	await expect(fig).toHaveAttribute('data-view-start', '2022-08-31');
	await expect(windows.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true');
	await windows.getByRole('button', { name: 'All' }).click();
	await expect(fig).toHaveAttribute('data-view-start', '2019-10-01');
	await expect(windows.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');

	const below = /^([\d\u202f]+) of /.exec((await riverTile(page, 'ewr').locator('dd.sub').first().textContent())!)![1]!.replace(/\D/g, '');
	expect(Number(below)).toBeGreaterThan(0);
	await expect(fig).toHaveAttribute('data-shaded', /^\d+$/);
	await expect(fig).toContainText(`Shaded: the ${grouped(Number(below))} days the outflow was below the pragmatic EWR line (EWR not met).`);
});

test('the flow chart keeps the Runs tab’s controls: m³/s ↔ m³/day, and Earlier / Later by the window', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1440, height: 960 });
	const id = await seedRiverProject(page.request, 'River chart controls');
	await createRun(page.request, id, 'Baseline');
	await openRiver(page, id);
	const flow = page.getByRole('region', { name: 'Flow vs reserve' });
	const fig = flow.locator('figure.chart');
	const units = flow.getByRole('group', { name: 'Flow units' });
	const move = flow.getByRole('group', { name: 'Move through the record' });
	const windows = flow.getByRole('group', { name: 'Time window' });
	const simulated = fig.locator('.u-legend tr.u-series', { has: page.locator('.u-label', { hasText: /^Simulated outflow/ }) });
	const shaded = await fig.getAttribute('data-shaded');
	const caption = /Shaded: the [\d\u202f]+ days/.exec((await fig.textContent()) ?? '')![0];

	// Units: the legend names the unit and a hovered day's value is 86 400 times larger in m³/day.
	await expect(units.getByRole('button', { name: 'm³/s' })).toHaveAttribute('aria-pressed', 'true');
	await expect(simulated.locator('.u-label')).toHaveText('Simulated outflow (m³/s)');
	const plot = fig.locator('.u-over');
	const box = (await plot.boundingBox())!;
	const valueAt = async () => {
		await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
		await expect(simulated.locator('.u-value')).not.toHaveText('–');
		return ungroup((await simulated.locator('.u-value').textContent())!);
	};
	const perSecond = await valueAt();
	// The read-out's day is day first, as the axis ticks are (LineChart's Date row through fmtDay, issue #521): the
	// chart opens on the last water year, so the hovered day is in October 2021 to September 2022.
	const day = fig.locator('.u-legend tr.u-series').first();
	await expect(day.locator('.u-label')).toHaveText('Date');
	await expect(day.locator('.u-value')).toHaveText(/^(?:[1-9]|[12]\d|3[01]) (?:(?:Oct|Nov|Dec) 2021|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep) 2022)$/);
	await units.getByRole('button', { name: 'm³/day' }).click();
	await expect(units.getByRole('button', { name: 'm³/day' })).toHaveAttribute('aria-pressed', 'true');
	await expect(simulated.locator('.u-label')).toHaveText('Simulated outflow (m³/day)');
	await expect(flow.getByRole('img', { name: /^EWR vs simulated outflow: line chart of Simulated outflow/ })).toBeVisible();
	await expect(fig).toHaveAttribute('data-ready', 'true');
	const perDay = await valueAt();
	expect(perDay / perSecond).toBeGreaterThan(86_400 * 0.98);
	expect(perDay / perSecond).toBeLessThan(86_400 * 1.02);
	// The shading is days, not flows: the same in either unit.
	await expect(fig).toHaveAttribute('data-shaded', shaded!);
	await expect(fig).toContainText(caption);
	await page.mouse.move(0, 0);

	// Earlier / Later step by the window picked and stop at the ends. The chart opens on the last year.
	const later = move.getByRole('button', { name: /Later/ });
	const earlier = move.getByRole('button', { name: /Earlier/ });
	await expect(fig).toHaveAttribute('data-view-end', '2022-09-30');
	await expect(later).toBeDisabled();
	await earlier.click();
	await expect(fig).toHaveAttribute('data-view-start', '2020-09-30');
	await expect(fig).toHaveAttribute('data-view-end', '2021-09-30');
	await expect(windows.getByRole('button', { name: '1 year' })).toHaveAttribute('aria-pressed', 'true');
	await earlier.click();
	// Two years back reaches the first day: the window stops there.
	await expect(fig).toHaveAttribute('data-view-start', '2019-10-01');
	await expect(earlier).toBeDisabled();
	await later.click();
	await later.click();
	await expect(fig).toHaveAttribute('data-view-end', '2022-09-30');
	await expect(later).toBeDisabled();
	// 30 days steps a month at a time.
	await windows.getByRole('button', { name: '30 days' }).click();
	await expect(fig).toHaveAttribute('data-view-start', '2022-08-31');
	await earlier.click();
	await expect(fig).toHaveAttribute('data-view-start', '2022-08-01');
	await expect(fig).toHaveAttribute('data-view-end', '2022-08-31');
	await expect(windows.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true');
	await expect(later).toBeEnabled();
	// All shows the whole record: nowhere to move, so Earlier / Later step aside (as on every chart).
	await windows.getByRole('button', { name: 'All' }).click();
	await expect(fig).toHaveAttribute('data-view-start', '2019-10-01');
	await expect(move).toHaveCount(0);
});

test('the reserve strip: the days below the EWR in each month of the run, adding up to the EWR not met tile (the Summary’s until issue #558)', async ({ page, owner }) => {
	void owner;
	const id = await seedRiverProject(page.request, 'River strip', 120);
	await createRun(page.request, id, 'Baseline');
	await openRiver(page, id);
	const strip = page.getByRole('region', { name: 'Days below the reserve', exact: true });
	await expect(strip).toHaveAttribute('id', 'res-reserve-strip');
	// The run is 120 days (1 Oct 2019 – 28 Jan 2020): its four months, each in words for a screen reader.
	await expect(strip.getByTestId('reserve-strip-what')).toHaveText(
		'Days each month the outflow was below the pragmatic EWR (EWR not met), the run’s last 4 months: Oct 2019 – Jan 2020'
	);
	const months = strip.getByRole('listitem');
	await expect(months).toHaveCount(4);
	await expect(months.nth(3)).toHaveAttribute('data-month', '2020-01');
	await expect(months.nth(3)).toContainText(/^Jan 2020: (EWR met every day \(28 days\)|below the EWR on \d+ of 28 days)/);
	// The months add up to the tile's count: the same test, one framing ("EWR not met", issue #162).
	const counts = await months.evaluateAll((lis) => lis.map((li) => Number(li.getAttribute('data-not-met'))));
	await expect(riverTile(page, 'ewr').locator('dt')).toContainText('EWR not met');
	const notMet = Number(/(\d+) of 120 days/.exec((await riverTile(page, 'ewr').textContent()) ?? '')![1]);
	expect(counts.reduce((a, b) => a + b, 0)).toBe(notMet);
	// Each bar in the EWR traffic light's band for its month (under 5 % of days green, under 20 % amber), stated in a key.
	const days = [31, 30, 31, 28];
	const bands = await months.evaluateAll((lis) => lis.map((li) => li.getAttribute('data-band')));
	expect(bands).toEqual(counts.map((n, i) => (n * 100 < 5 * days[i]! ? 'green' : n * 100 < 20 * days[i]! ? 'amber' : 'red')));
	await expect(strip.getByTestId('reserve-strip-key').locator('.item')).toHaveText(['Green: under 5% of days below the EWR', 'Amber: 5% to under 20%', 'Red: 20% or more']);
});

test('the Summary has no EWR: the headline card and the strip are here, and the flow chart is drawn once (issues #162, #558)', async ({ page, owner }) => {
	void owner;
	const id = await seedRiverProject(page.request, 'River summary chart');
	await createRun(page.request, id, 'Baseline');
	await page.goto(`/projects/${id}`);
	await expect(page.getByRole('region', { name: 'Latest run', exact: true }).locator('[data-headline="supply"]')).toBeVisible();
	await expect(page.getByRole('region', { name: 'Days below the reserve', exact: true })).toHaveCount(0);
	await expect(page.getByRole('region', { name: 'Flow vs reserve' })).toHaveCount(0);
	await expect(page.locator('figure.chart')).toHaveCount(0);
	await openRiver(page, id);
	await expect(page.getByRole('region', { name: 'Days below the reserve', exact: true }).getByRole('listitem')).toHaveCount(12);
	await expect(page.locator('figure.chart')).toHaveCount(1);
});

test('the run picker: another run is a URL, Back returns, a reload keeps it', async ({ page, owner }) => {
	void owner;
	const id = await seedRiverProject(page.request, 'River picker');
	const baseline = await createRun(page.request, id, 'Baseline');
	await createRun(page.request, id, 'Second');
	await openRiver(page, id);
	const context = page.getByTestId('river-context');
	await expect(context).toContainText('Second');

	await page.getByLabel('Run', { exact: true }).selectOption(baseline);
	await expect(page).toHaveURL(new RegExp(`[?&]tab=river&run=${baseline}$`));
	await expect(context).toContainText('Baseline');
	// The oldest run: nothing before it to compare with.
	await expect(page.getByText(/^Changes are against the previous run/)).toHaveCount(0);
	await expect(riverTile(page, 'ewr')).not.toContainText('vs previous run');
	await expect(page.getByRole('region', { name: 'Days below the reserve, each water year' }).getByRole('img', { name: /Baseline: \d+ days below/ })).toBeVisible();

	await page.reload();
	await expect(context).toContainText('Baseline');
	await expect(page.getByLabel('Run', { exact: true })).toHaveValue(baseline);

	await page.goBack();
	await expect(page).toHaveURL(/[?&]tab=river$/);
	await expect(context).toContainText('Second');
	await expect(page.getByLabel('Run', { exact: true })).not.toHaveValue(baseline);
	await expect(page.getByRole('note').filter({ hasText: 'no longer exists' })).toHaveCount(0);

	// A link to a run that's gone (deleted since the link was made): the newest instead, said so, as Hydrological units does.
	await page.goto(`/projects/${id}?tab=river&run=00000000-0000-4000-8000-000000000000`);
	await expect(page.getByRole('note').filter({ hasText: 'That run no longer exists, so this shows the newest run.' })).toBeVisible();
	await expect(context).toContainText('Second');
	await expect(riverTiles(page)).toHaveCount(2);
	// Picking a run names it in the URL, and the note goes.
	await page.getByLabel('Run', { exact: true }).selectOption(baseline);
	await expect(context).toContainText('Baseline');
	await expect(page.getByRole('note').filter({ hasText: 'no longer exists' })).toHaveCount(0);
});

test('another run: the page stays, marked busy, while its record loads, then swaps; a record that fails leaves nothing stale', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1440, height: 960 });
	const id = await seedRiverProject(page.request, 'River switch');
	const first = await createRun(page.request, id, 'First');
	const second = await createRun(page.request, id, 'Second');
	await createRun(page.request, id, 'Third');
	const newest = await createRun(page.request, id, 'Newest');
	await openRiver(page, id);
	const body = page.getByTestId('river-body');
	await expect(body).toHaveAttribute('data-run', newest);
	await expect(body).toHaveAttribute('aria-busy', 'false');

	// Scrolled down to the water account, the reader picks the first run, whose record is slow to come.
	const account = page.getByRole('region', { name: 'Water account' });
	await account.scrollIntoViewIfNeeded();
	await expect(account).toBeInViewport();
	expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
	// Where the reader sees it: the account's place in the window. Not scrollY: the header above can change height
	// with the run it names (its controls fit beside a shorter context line), and the browser's scroll anchoring then
	// moves scrollY to keep what is in view where it was, which is the point.
	// Within a pixel: scroll anchoring sets a whole-pixel scrollY.
	const onScreen = async () => (await account.boundingBox())!.y;
	const seen = await onScreen();
	let release!: () => void;
	const held = new Promise<void>((r) => (release = r));
	let holding!: () => void;
	const isHeld = new Promise<void>((r) => (holding = r));
	await page.route(`**/projects/${id}/runs/${first}`, async (route) => {
		holding();
		await held;
		await route.continue();
	});
	await page.getByLabel('Run', { exact: true }).selectOption(first);
	await isHeld;
	// Until it is in, the newest run's panels stay where they were, marked busy: the page doesn't empty or get shorter.
	await expect(body).toHaveAttribute('aria-busy', 'true');
	await expect(body).toHaveAttribute('data-run', newest);
	await expect(account).toBeInViewport();
	// Said in words (a status line in the header), not by dimming: the run before's text keeps its full contrast
	// (WCAG 1.4.3); only the inert tools' controls dim.
	await expect(page.getByTestId('river-busy')).toContainText('loading its record');
	await expect(page.getByRole('heading', { name: 'How sure, and what if' })).toHaveCSS('opacity', '1');
	await expect(page.locator('section.tools')).toHaveCSS('opacity', '1');
	await expect(riverTiles(page)).toHaveCount(2);
	expect(Math.abs((await onScreen()) - seen)).toBeLessThanOrEqual(1);
	// The tools are the newest run's, not the first's the header now names: inert until the swap, so none of their
	// Run buttons can start a job on the wrong run (a click can't reach one, nor can focus).
	const tools = page.locator('section[aria-labelledby="river-tools-h"]');
	const ensemble = page.getByTestId('uncertainty-panel').locator('button', { hasText: 'Run…' });
	const takesFocus = () => ensemble.evaluate((b: HTMLElement) => (b.focus({ preventScroll: true }), document.activeElement === b));
	await expect(tools).toHaveAttribute('inert', '');
	expect(await takesFocus()).toBe(false);
	release();
	await expect(body).toHaveAttribute('data-run', first);
	await expect(body).toHaveAttribute('aria-busy', 'false');
	await expect(page.getByTestId('river-busy')).toHaveText('');
	await expect(page.getByTestId('river-context')).toContainText('First');
	// The first run: nothing before it, so no change line (the newest run's would be stale).
	await expect(riverTile(page, 'ewr')).not.toContainText('vs previous run');
	await expect(page.getByRole('region', { name: 'Days below the reserve, each water year' }).getByRole('img', { name: /^Days below the reserve per water year\. First:/ })).toBeVisible();
	await expect(page.locator('#res-ewr figure.chart')).toHaveAttribute('data-ready', 'true');
	// Swapped and drawn: the panels' remount (keyed on the run) didn't move the page, and the tools are the first run's, usable.
	await expect(account).toBeInViewport();
	expect(Math.abs((await onScreen()) - seen)).toBeLessThanOrEqual(1);
	await expect(tools).not.toHaveAttribute('inert');
	expect(await takesFocus()).toBe(true);

	// A record that fails: the error, and nothing of the run before it.
	await page.route(`**/projects/${id}/runs/${second}`, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Something went wrong' }) }));
	await page.getByLabel('Run', { exact: true }).selectOption(second);
	await expect(page.getByRole('alert')).toBeVisible();
	await expect(body).toHaveAttribute('aria-busy', 'false');
	await expect(body).not.toHaveAttribute('data-run');
	await expect(riverTiles(page)).toHaveCount(0);
	await expect(page.locator('#res-water-account')).toHaveCount(0);
	await expect(page.locator('#res-ewr')).toHaveCount(0);
});

test('another run picked over a field it can’t take: Stay keeps the run, and the Run menu says the run still shown', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1440, height: 960 });
	const id = await seedRiverProject(page.request, 'River stay');
	const first = await createRun(page.request, id, 'First');
	const newest = await createRun(page.request, id, 'Newest');
	await openRiver(page, id);
	const body = page.getByTestId('river-body');
	await expect(body).toHaveAttribute('data-run', newest);
	// A monthly plan's month holding text it can't take: picking another run would drop it, so the leave guard asks.
	const outlook = page.getByTestId('seasonal-outlook');
	await outlook.getByRole('button', { name: 'Run…' }).click();
	await outlook.getByRole('checkbox', { name: 'Add a monthly plan' }).check();
	const jan = outlook.getByLabel('Jan (%)');
	await jan.fill('lots');
	await jan.blur();
	await expect(jan).toHaveAttribute('aria-invalid', 'true');
	const runMenu = page.getByLabel('Run', { exact: true });
	await runMenu.selectOption(first);
	await answerConfirm(page, false, 'Leave without saving?');
	// Stay: the page, the URL and the menu all still the newest run (nav/runPick.ts settleSelect).
	await expect(body).toHaveAttribute('data-run', newest);
	await expect(page).not.toHaveURL(new RegExp(`[?&]run=${first}`));
	await expect(runMenu).toHaveValue(newest);
	await expect(jan).toHaveValue('lots');
	// Leave: the run picked, named by the menu and the URL.
	await runMenu.selectOption(first);
	await answerConfirm(page, true, 'Leave without saving?');
	await expect(body).toHaveAttribute('data-run', first);
	await expect(page).toHaveURL(new RegExp(`[?&]run=${first}`));
	await expect(runMenu).toHaveValue(first);
});

test('Runs & results links here for its run, and an old link to a moved panel lands on it here', async ({ page, owner }) => {
	void owner;
	const id = await seedRiverProject(page.request, 'River from runs');
	const baseline = await createRun(page.request, id, 'Baseline');
	await createRun(page.request, id, 'Second');

	// The run header links here, keeping the run.
	await page.goto(`/projects/${id}?tab=runs&run=${baseline}`);
	await expect(page.getByRole('heading', { level: 2, name: 'Baseline' })).toBeVisible();
	const link = page.getByRole('navigation', { name: 'Outcomes for this run' }).getByRole('link', { name: 'EWR for this run' });
	await expect(link).toHaveAttribute('href', `?tab=river&run=${baseline}`);
	await link.click();
	await expect(page).toHaveURL(new RegExp(`[?&]tab=river&run=${baseline}$`));
	await expect(page.getByTestId('river-context')).toContainText('Baseline');

	// A bookmark to EWR by month on Runs & results: here instead, same run, the panel scrolled to with focus on it.
	await page.goto(`/projects/${id}?tab=runs&run=${baseline}#res-ewr-grid`);
	await expect(page).toHaveURL(new RegExp(`[?&]tab=river&run=${baseline}#res-ewr-grid$`));
	const heading = page.locator('#res-ewr-grid').getByRole('heading', { name: /^Days below the EWR, by month/ });
	await expect(heading).toBeFocused();
	await expect(heading).toBeInViewport();
});

test('a fresh load of a link to a panel lands on it with the focus on its heading (WCAG 2.4.3, issue #586 R4-F)', async ({ page, owner }) => {
	void owner;
	const id = await seedRiverProject(page.request, 'River fresh link');
	const baseline = await createRun(page.request, id, 'Baseline');
	// A later run too, so the link's run= isn't the one the page would show by itself.
	await createRun(page.request, id, 'Second');
	await pinClockToProject(page, id, 'lastRunAt'); // "today" on the run's own day (support/clock.ts)
	// The links Runs & results gives, loaded afresh: these two left the focus on the page's body.
	for (const anchor of ['res-ewr-grid', 'res-water-account', 'res-reserve-years']) {
		await page.goto(`/projects/${id}?tab=overview`);
		await page.goto(`/projects/${id}?tab=river&run=${baseline}#${anchor}`);
		const heading = page.locator(`#${anchor}`).getByRole('heading', { level: 2 }).first();
		await expect(heading).toBeFocused();
		await expect(heading).toBeInViewport();
	}
	// The run picker says when each run was made as Calibration's does, not year first (issue #586 R4-F).
	await expect(page.getByRole('combobox', { name: 'Run' }).locator(`option[value="${baseline}"]`)).toHaveText(/^Baseline · today \d{2}:\d{2} · \d{4}(–\d{4})?$/);
});

test('the Summary links here, and ?tab=ewr and the old ?tab=reserve open it', async ({ page, owner }) => {
	void owner;
	const id = await seedRiverProject(page.request, 'River from summary');
	const run = await createRun(page.request, id, 'Baseline');
	await page.goto(`/projects/${id}`);
	// The EWR's results left the Summary (issue #558): one link under its supply list, for the run it shows.
	await page.getByRole('link', { name: /^Reserve and EWR results\s+EWR$/ }).click();
	await expect(page).toHaveURL(new RegExp(`[?&]tab=river&run=${run}$`));
	await expect(riverTiles(page)).toHaveCount(2);
	for (const alias of ['ewr', 'reserve']) {
		await page.goto(`/projects/${id}?tab=${alias}`);
		await expect(page.getByRole('heading', { level: 1, name: 'EWR' })).toBeVisible();
		await expect(page.getByRole('navigation', { name: 'Project sections' }).getByRole('link', { name: 'EWR', exact: true })).toHaveAttribute('aria-current', 'page');
		await expect(riverTiles(page)).toHaveCount(2);
	}
});

test('before the first run: the frame, and a way to run the model', async ({ page, owner }) => {
	void owner;
	const project = await createProject(page.request, 'River empty');
	await page.goto(`/projects/${project.id}?tab=river`);
	await expect(page.getByRole('heading', { level: 1, name: 'EWR' })).toBeVisible();
	const empty = page.getByRole('region', { name: 'No run yet' });
	await expect(empty).toContainText('After a run, this page shows the simulated outflow against the EWR');
	await expect(empty.getByRole('link', { name: 'Run the model' })).toHaveAttribute('href', '?tab=runs');
	await expect(page.getByLabel('Run', { exact: true })).toHaveCount(0);
	await expectNoViolations(page);
});

test('a viewer reads it too, with no run button', async ({ page, owner, signIn }) => {
	void owner;
	const id = await seedRiverProject(page.request, 'River viewer');
	const viewer = await signIn('River viewer');
	await addMember(page.request, id, viewer.user.email, 'viewer');

	await viewer.page.goto(`/projects/${id}?tab=river`);
	await expect(viewer.page.getByRole('region', { name: 'No run yet' })).toContainText('An editor can run the model.');
	await expect(viewer.page.getByRole('link', { name: 'Run the model' })).toHaveCount(0);

	await createRun(page.request, id, 'Baseline');
	await viewer.page.goto(`/projects/${id}`);
	await viewer.page.getByRole('navigation', { name: 'Project sections' }).getByRole('link', { name: 'EWR', exact: true }).click();
	await expect(riverTiles(viewer.page)).toHaveCount(2);
	await expect(viewer.page.getByTestId('river-context')).toContainText('Baseline');
	await expect(viewer.page.getByRole('region', { name: /^Days below the EWR, by month/ })).toBeVisible();
});

test.describe('nothing scrolls inside a card, and no accessibility violations', () => {
	for (const [label, viewport] of [
		['desktop', { width: 1440, height: 960 }],
		['phone', { width: 390, height: 844 }]
	] as const) {
		test(label, async ({ page, owner }) => {
			void owner;
			await page.setViewportSize(viewport);
			const id = await seedRiverProject(page.request, `River a11y ${label}`);
			await createRun(page.request, id, 'Baseline');
			await createRun(page.request, id, 'Second');
			await openRiver(page, id);
			await expect(page.getByRole('region', { name: 'Days below the reserve, each water year' }).getByRole('img')).toBeVisible();
			await expect(page.getByTestId('outcome-matrix')).toBeVisible();
			await expect(page.getByRole('region', { name: 'Water account' })).toBeVisible();
			if (label === 'phone') expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
			expect(await innerScrollers(page)).toEqual([]);
			await expectNoViolations(page);
		});
	}
});

const MONTHS = ['Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep'];
const POINTS = [10, 20, 30, 40, 50, 60, 70, 80, 90, 99];

test('twenty water years with a rule table: every table grows with the page, and Month by month shows two years, then Show all', async ({ page, owner }) => {
	void owner;
	// Seeding and running twenty years of daily data is most of the time.
	test.setTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 960 });
	const id = await seedRiverProject(page.request, 'River twenty years', 20 * 365 + 5);
	// Synthetic: asks for nothing but in January, where it asks for more than the river carries.
	await updateSettings(page.request, id, {
		ewrRules: [{ siteNodeId: null, source: 'Synthetic rule table', component: 'total', unit: 'mcm', points: POINTS, ewr: MONTHS.map((m) => POINTS.map(() => (m === 'Jan' ? 1000 : 0))), naturalSource: 'run', natural: null, scale: 1 }]
	});
	await createRun(page.request, id, 'Long record');
	await openRiver(page, id);
	// A rule table: the bars count the pragmatic EWR, so they say so (issue #177).
	const years = page.getByRole('region', { name: 'Days below the pragmatic EWR, each water year' });
	await expect(years.getByRole('img', { name: /in 20 water years\.$/ })).toBeVisible();
	// The months met open on the daily EWR (engine 1.116.0); its table grows with the page too.
	await expect(page.getByRole('region', { name: 'Pragmatic EWR met, by month' }).getByRole('table', { name: /^By month of the year/ }).locator('tbody tr')).toHaveCount(12);
	expect(await innerScrollers(page)).toEqual([]);
	await page.getByTestId('months-judge').getByRole('button', { name: 'Reserve rule tables' }).click();
	const reserve = page.getByRole('region', { name: /^Reserve rules met, by month/ });
	await expect(reserve.getByRole('table', { name: /^Each month at the outlet/ }).locator('tbody tr')).toHaveCount(20);
	await expect(page.getByRole('region', { name: /^Days below the EWR, by month/ })).toBeVisible();
	expect(await innerScrollers(page)).toEqual([]);

	// The water-year table under the bars: all twenty rows in the page, the chart keeping its height beside it.
	const chartH = (await page.getByRole('region', { name: 'Flow vs reserve' }).boundingBox())!.height;
	await years.getByText('Show as a table').click();
	await expect(years.getByRole('table').locator('tbody tr')).toHaveCount(20);
	await expect(years.getByRole('table').locator('tbody tr').last()).toHaveText(/^2038\/39/);
	expect((await page.getByRole('region', { name: 'Flow vs reserve' }).boundingBox())!.height).toBeCloseTo(chartH, 0);
	expect(await innerScrollers(page)).toEqual([]);

	// Month by month: 240 rows would add seven screens, so the first 24, then all of them in place, and back.
	await reserve.getByText(/^Month by month \(240 months\)/).click();
	const each = reserve.getByRole('table', { name: /^Each complete month/ });
	await expect(each.locator('tbody tr')).toHaveCount(24);
	await expect(each.locator('tbody tr').first()).toHaveText(/^Oct 2019/);
	const more = reserve.getByRole('button', { name: 'Show all 240 months' });
	await expect(more).toHaveAttribute('aria-expanded', 'false');
	await expect(more).toHaveAttribute('aria-controls', (await each.locator('xpath=..').getAttribute('id'))!);
	expect(await innerScrollers(page)).toEqual([]);
	await more.click();
	await expect(each.locator('tbody tr')).toHaveCount(240);
	await expect(each.locator('tbody tr').last()).toHaveText(/^Sep 2039/);
	const fewer = reserve.getByRole('button', { name: 'Show the first 24 months' });
	await expect(fewer).toHaveAttribute('aria-expanded', 'true');
	expect(await innerScrollers(page)).toEqual([]);
	await expectNoViolations(page);
	await fewer.click();
	await expect(each.locator('tbody tr')).toHaveCount(24);

	// On a phone: stacked, nothing scrolling inside itself or sideways.
	await page.setViewportSize({ width: 390, height: 844 });
	await openRiver(page, id);
	await expect(years.getByRole('img')).toBeVisible();
	await expect(page.getByRole('region', { name: /^Days below the EWR, by month/ })).toBeVisible();
	expect(await innerScrollers(page)).toEqual([]);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('with a Reserve rule table the panels that count the pragmatic EWR name it, not the reserve; the flow chart keeps its name while it draws the rule (issue #177)', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1440, height: 960 });
	const id = await seedRiverProject(page.request, 'River with rules');
	// A synthetic table at the outlet that asks for nothing but in January.
	const table = (siteNodeId: string | null) => ({
		siteNodeId,
		source: 'Synthetic rule table',
		component: 'total',
		unit: 'mcm',
		points: POINTS,
		ewr: MONTHS.map((m) => POINTS.map(() => (m === 'Jan' ? 1000 : 0))),
		naturalSource: 'run',
		natural: null,
		scale: 1
	});
	await updateSettings(page.request, id, { ewrRules: [table(null)] });
	await createRun(page.request, id, 'At the outlet');
	await openRiver(page, id);
	const menu = page.getByRole('navigation', { name: 'EWR sections' });
	// The water-year bars are the pragmatic EWR's days, in the heading, the drawing's name and its table.
	await expect(page.getByRole('region', { name: 'Days below the reserve, each water year' })).toHaveCount(0);
	const years = page.getByRole('region', { name: 'Days below the pragmatic EWR, each water year' });
	await expect(years.getByRole('img', { name: /^Days below the pragmatic EWR per water year\. At the outlet: \d+ days below in 3 water years\.$/ })).toBeVisible();
	await years.getByText('Show as a table').click();
	await expect(years.getByRole('table', { name: 'Days below the pragmatic EWR per water year' })).toBeVisible();
	// The flow chart draws the outlet's rule requirement, the line the Reserve is judged by: still "Flow vs reserve".
	const flow = page.getByRole('region', { name: 'Flow vs reserve' });
	await expect(flow.locator('figure.chart')).toContainText('The Reserve rule requirement line');
	await expect(menu.getByRole('link', { name: 'Flow vs reserve' })).toBeVisible();
	await expectNoViolations(page);

	// The table moves to a gauge upstream: the Reserve is judged there, and the chart draws only the pragmatic EWR.
	const model = sampleModel();
	const outlet = model.nodes[0]!;
	const gauge = { ...outlet, id: crypto.randomUUID(), name: 'Upper gauge', downstreamNodeId: outlet.id, sortOrder: 4 };
	model.nodes[1]!.downstreamNodeId = gauge.id;
	model.nodes.push(gauge);
	await putModel(page.request, id, model);
	await updateSettings(page.request, id, { ewrRules: [table(gauge.id)] });
	await createRun(page.request, id, 'At the gauge');
	await page.goto(`/projects/${id}?tab=river`);
	await expect(page.getByTestId('river-context')).toContainText('At the gauge');
	const pragmatic = page.getByRole('region', { name: 'Flow vs pragmatic EWR' });
	await expect(pragmatic.locator('figure.chart')).toHaveAttribute('data-ready', 'true');
	await expect(pragmatic.locator('figure.chart')).not.toContainText('Reserve rule requirement');
	await expect(page.getByRole('region', { name: 'Flow vs reserve' })).toHaveCount(0);
	await expect(menu.getByRole('link', { name: 'Flow vs pragmatic EWR' })).toBeVisible();
	await expect(page.getByRole('region', { name: 'Days below the pragmatic EWR, each water year' }).getByRole('img')).toBeVisible();
});

/** Two runs whose flow charts are labelled apart: the first (`outlet`) draws the outlet's rule requirement ("Flow vs
 *  reserve"), the newest only the pragmatic EWR ("Flow vs pragmatic EWR"). Opens EWR on the newest, drawn. */
async function seedFlowSwap(page: Page, name: string) {
	await page.setViewportSize({ width: 1440, height: 960 });
	const id = await seedRiverProject(page.request, name);
	const table = (siteNodeId: string | null) => ({
		siteNodeId,
		source: 'Synthetic rule table',
		component: 'total',
		unit: 'mcm',
		points: POINTS,
		ewr: MONTHS.map((m) => POINTS.map(() => (m === 'Jan' ? 1000 : 0))),
		naturalSource: 'run',
		natural: null,
		scale: 1
	});
	// The first run draws the outlet's rule requirement ("Flow vs reserve"); the newest, with the table moved to a gauge
	// upstream, only the pragmatic EWR ("Flow vs pragmatic EWR"): the two runs' charts are labelled apart.
	await updateSettings(page.request, id, { ewrRules: [table(null)] });
	const outlet = await createRun(page.request, id, 'At the outlet');
	const model = sampleModel();
	const gauge = { ...model.nodes[0]!, id: crypto.randomUUID(), name: 'Upper gauge', downstreamNodeId: model.nodes[0]!.id, sortOrder: 4 };
	model.nodes[1]!.downstreamNodeId = gauge.id;
	model.nodes.push(gauge);
	await putModel(page.request, id, model);
	await updateSettings(page.request, id, { ewrRules: [table(gauge.id)] });
	await createRun(page.request, id, 'At the gauge');
	// Not openRiver: it waits on the chart named Flow vs reserve.
	await page.goto(`/projects/${id}?tab=river`);
	await expect(page.getByTestId('river-context')).toContainText('At the gauge');
	const flow = page.locator('#res-ewr section.flow');
	const fig = flow.locator('figure.chart');
	await expect(flow.getByRole('heading', { level: 2 })).toHaveText('Flow vs pragmatic EWR');
	await expect(fig).toHaveAttribute('data-ready', 'true');
	await expect(fig).not.toContainText('Reserve rule requirement');
	return { id, outlet, flow, fig };
}

test('another run: the flow chart keeps the run before’s heading and caption with its lines until the next run’s are in', async ({ page, owner }) => {
	void owner;
	const { id, outlet, flow, fig } = await seedFlowSwap(page, 'River flow swap');

	// The first run's series are slow to come: its record is in (the newest run's previous), so the page swaps, but the
	// chart keeps the newest run's lines, and with them their heading and caption, never the first run's words on them.
	let release!: () => void;
	const held = new Promise<void>((r) => (release = r));
	let holding!: () => void;
	const isHeld = new Promise<void>((r) => (holding = r));
	await page.route(`**/projects/${id}/runs/${outlet}/series**`, async (route) => {
		holding();
		await held;
		await route.continue();
	});
	await page.getByLabel('Run', { exact: true }).selectOption(outlet);
	await isHeld;
	await expect(page.getByTestId('river-body')).toHaveAttribute('data-run', outlet);
	await expect(flow).toHaveAttribute('aria-busy', 'true');
	await expect(flow.getByRole('heading', { level: 2 })).toHaveText('Flow vs pragmatic EWR');
	await expect(fig).not.toContainText('Reserve rule requirement');
	release();
	await expect(flow).toHaveAttribute('aria-busy', 'false');
	await expect(flow.getByRole('heading', { level: 2 })).toHaveText('Flow vs reserve');
	await expect(fig).toContainText('The Reserve rule requirement line');
});

test('another run whose series fail: the error sits under that run’s heading, not the run before’s', async ({ page, owner }) => {
	void owner;
	const { id, outlet, flow, fig } = await seedFlowSwap(page, 'River flow swap fails');
	// The first run's series are held (the chart keeps the newest run's lines and heading), then fail.
	let release!: () => void;
	const held = new Promise<void>((r) => (release = r));
	let holding!: () => void;
	const isHeld = new Promise<void>((r) => (holding = r));
	await page.route(`**/projects/${id}/runs/${outlet}/series**`, async (route) => {
		holding();
		await held;
		await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Something went wrong' }) });
	});
	await page.getByLabel('Run', { exact: true }).selectOption(outlet);
	await isHeld;
	await expect(page.getByTestId('river-body')).toHaveAttribute('data-run', outlet);
	await expect(flow).toHaveAttribute('aria-busy', 'true');
	await expect(flow.getByRole('heading', { level: 2 })).toHaveText('Flow vs pragmatic EWR');
	release();
	await expect(flow).toHaveAttribute('aria-busy', 'false');
	// The error is the first run's, so it sits under the first run's heading, and no line of the newest run's is left.
	await expect(flow.getByRole('alert')).toContainText('Something went wrong');
	await expect(flow.getByRole('heading', { level: 2 })).toHaveText('Flow vs reserve');
	await expect(fig).toHaveCount(0);
});

test('with a Reserve rule table the headline tile is Reserve rules met, with the pragmatic EWR’s days under it, and the strip is named for the test it counts (issue #558)', async ({ page, owner }) => {
	void owner;
	const id = await seedRiverProject(page.request, 'River headline rules', 120);
	// A synthetic table that asks for nothing: the Reserve rules are the table's, not the pragmatic EWR's.
	const points = [10, 20, 30, 40, 50, 60, 70, 80, 90, 99];
	await updateSettings(page.request, id, {
		ewrRules: [
			{ siteNodeId: null, source: 'Synthetic rule table for tests', component: 'total', unit: 'mcm', points, ewr: Array.from({ length: 12 }, () => points.map(() => 0)), naturalSource: 'run', natural: null, scale: 1 }
		]
	});
	await createRun(page.request, id, 'With rules');
	await openRiver(page, id);
	await expect(riverTiles(page).locator('dt')).toHaveText(['Reserve rules met', 'Mean simulated outflow']);
	const head = page.locator('[data-kpi="reserve"]');
	await expect(head).toContainText('of months');
	await expect(head.locator('dd.sub').first()).toHaveText(/^\d+ of \d+ months at the outlet$/);
	// The pragmatic EWR's days under the months, named as that test: the share and the count, then a year's worth.
	await expect(head.locator('dd.sub')).toContainText([/^EWR not met \(pragmatic\): [\d.]+% of days, \d+ of 120 days at the outflow gauge$/, /^[\d.]+ days? in an average year$/]);
	await expect(page.locator('[data-kpi="ewr"]')).toHaveCount(0);
	// No "Days below the reserve": that would call the pragmatic count the Reserve the tile beside it judges.
	await expect(page.getByRole('region', { name: 'Days below the reserve', exact: true })).toHaveCount(0);
	const strip = page.getByRole('region', { name: 'Days below the pragmatic EWR', exact: true });
	await expect(strip.getByRole('list', { name: 'Days below the pragmatic EWR by month, Oct 2019 – Jan 2020' })).toBeVisible();
	await expect(strip.getByTestId('reserve-strip-what')).toHaveText(
		'Days each month the outflow was below the pragmatic EWR (EWR not met), the run’s last 4 months: Oct 2019 – Jan 2020. The Reserve rules met tile judges whole months by the rule table instead.'
	);
	await expect(strip.getByRole('listitem').nth(3)).toContainText(/^Jan 2020: (pragmatic EWR met every day \(28 days\)|below the pragmatic EWR on \d+ of 28 days)/);
	await expectNoViolations(page);
});

// The flow chart holds its height while its first flows load, so the page under it doesn't jump down when they
// arrive. It grew ~440 px; on a slow runner the seasonal outlook's form, opened before the flows came, lost its Run
// button below the fold (seasonal-outlook.spec.ts failed on main this way, 2026-11-02). The flows are held back
// until the first height is read, so the load is late on every run here, not only on a slow one.
test('the flow chart keeps its height while its flows load', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1440, height: 960 });
	const id = await seedRiverProject(page.request, 'River page, late flows');
	await createRun(page.request, id, 'Baseline');
	let release!: () => void;
	const held = new Promise<void>((r) => (release = r));
	await page.route('**/series?key=*', async (route) => {
		await held;
		await route.continue();
	});
	// Not openRiver: it waits for the chart to draw, which the held flows stop.
	await page.goto(`/projects/${id}?tab=river`);
	await expect(riverTiles(page)).toHaveCount(2);
	const flow = page.locator('#res-ewr');
	await expect(flow.locator('section.flow')).toHaveAttribute('aria-busy', 'true');
	const before = (await flow.boundingBox())!.height;
	release();
	await expect(flow.getByRole('img', { name: /^EWR vs simulated outflow: line chart/ })).toBeVisible();
	await expect(flow.locator('section.flow')).toHaveAttribute('aria-busy', 'false');
	const after = (await flow.boundingBox())!.height;
	expect(Math.abs(after - before)).toBeLessThanOrEqual(2);
});

// The months met follow Model settings → EWR → Daily EWR from (engine 1.116.0, docs/model.md §2.9h): the client's
// hydrologist expected them to, where the panel read only the Reserve rule tables. Named for the source, a change of
// source shows after a re-run, and with a rule table too the tables' judgement is a switch away. The units are
// 12 + 8 = 20 km²; a TAB table for 20 km² scales by 1.
test('the months met follow the daily EWR in use, named for it, change with it after a re-run, and switch to the rule tables', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1440, height: 960 });
	const id = await seedRiverProject(page.request, 'River daily months');
	await createRun(page.request, id, 'Pragmatic');
	await openRiver(page, id);
	const months = page.locator('#res-reserve');
	const pragmatic = page.getByRole('region', { name: 'Pragmatic EWR met, by month' });
	await expect(pragmatic).toHaveAttribute('data-testid', 'ewr-daily-months');
	await expect(pragmatic.getByRole('status')).toHaveText(/^Outlet \(.+\): (Met in|Not met in) /);
	const menu = page.getByRole('navigation', { name: 'EWR sections' });
	await expect(menu.getByRole('link', { name: 'Pragmatic EWR met, by month' })).toHaveAttribute('href', /#res-reserve$/);

	// Synthetic TAB flows, far above the river: named for the TAB file, and no month met.
	await updateSettings(page.request, id, {
		ewrDailySource: { method: 'tab', scaling: 'area', tableMarMm3: null, tableAreaKm2: 20, tabM3s: new Array(12).fill(50), naturalPctM3s: null, reservePctM3s: null }
	});
	await createRun(page.request, id, 'TAB file');
	await openRiver(page, id);
	const tab = page.getByRole('region', { name: 'Daily EWR from the DRM TAB file met, by month' });
	await expect(tab).toBeVisible();
	await expect(pragmatic).toHaveCount(0);
	await expect(tab.getByRole('status')).toHaveText(/^Outlet \(.+\): Not met in any of the 36 complete months\.$/);
	await expect(tab.locator('.stat').filter({ hasText: 'Months met' }).locator('dd').first()).toHaveText(/^0(\.0)?\s?%$/);
	await expect(tab.locator('.stat').filter({ hasText: 'Longest run not met' }).locator('dd').first()).toHaveText(/^36\s*months$/);
	const table = tab.getByRole('table', { name: /^By month of the year/ });
	await expect(table.locator('tbody tr')).toHaveCount(12);
	// Three Octobers, each asking 50 m³/s (× 1).
	await expect(table.getByRole('row', { name: /^Oct/ }).getByRole('cell').nth(0)).toHaveText('3');
	await expect(table.getByRole('row', { name: /^Oct/ }).getByRole('cell').nth(3)).toHaveText('50.0');
	await expect(tab.getByRole('img', { name: /^Share of months met per month of the year at the outlet/ })).toBeVisible();
	await expect(menu.getByRole('link', { name: 'Daily EWR from the DRM TAB file met, by month' })).toHaveAttribute('href', /#res-reserve$/);
	await expect(months.getByTestId('reserve-stub')).toBeVisible();
	await expectNoViolations(page, { include: '#res-reserve' });

	// With a rule table too: the daily EWR first, the tables a switch away, and the menu names what is shown.
	await updateSettings(page.request, id, {
		ewrRules: [{ siteNodeId: null, source: 'Synthetic rule table', component: 'total', unit: 'mcm', points: POINTS, ewr: MONTHS.map(() => POINTS.map(() => 0)), naturalSource: 'run', natural: null, scale: 1 }]
	});
	await createRun(page.request, id, 'TAB file and rules');
	await openRiver(page, id);
	const judge = months.getByTestId('months-judge');
	await expect(judge.getByRole('button')).toHaveText(['Daily EWR from the DRM TAB file', 'Reserve rule tables']);
	await expect(judge.getByRole('button', { name: 'Daily EWR from the DRM TAB file' })).toHaveAttribute('aria-pressed', 'true');
	await expect(tab).toBeVisible();
	await expect(months.getByTestId('reserve-stub')).toHaveCount(0);
	await judge.getByRole('button', { name: 'Reserve rule tables' }).click();
	const rules = page.getByRole('region', { name: /^Reserve rules met, by month/ });
	await expect(rules.getByRole('status').filter({ hasText: 'Met in' })).toHaveText(/^Outlet \(.+\): Met in every one of the 36 complete months\.$/);
	await expect(menu.getByRole('link', { name: 'Reserve rules met, by month' })).toHaveAttribute('href', /#res-reserve$/);
	await expect(rules.getByTestId('months-judge').getByRole('button', { name: 'Reserve rule tables' })).toHaveAttribute('aria-pressed', 'true');
	await expectNoViolations(page, { include: '#res-reserve' });
});

// The daily months at a hydrological unit (docs/ui.md § EWR): "At" judges the flow leaving the unit against its
// share of the daily EWR (with the shares above it), from the run's stored series, and goes back to the outlet.
test('the daily months met can be judged at a hydrological unit, named for it, and back at the outlet', async ({ page, owner }) => {
	void owner;
	await page.setViewportSize({ width: 1440, height: 960 });
	const id = await seedRiverProject(page.request, 'River unit months');
	await createRun(page.request, id, 'Pragmatic');
	await openRiver(page, id);
	const panel = page.getByRole('region', { name: 'Pragmatic EWR met, by month' });
	const at = page.locator('#res-reserve').getByRole('combobox', { name: 'At' });
	await expect(at.locator('option')).toHaveText(['The outlet', 'Upper farm', 'Lower farm']);
	await expect(at).toHaveValue('');

	const series = page.waitForResponse((r) => /\/series\?/.test(r.url()) && r.url().includes('key=ewr_cumulative'));
	await at.selectOption({ label: 'Upper farm' });
	await series;
	await expect(panel.getByRole('status')).toHaveText(/^Upper farm: (Met in|Not met in) .*(36 complete months|of 36 months)/);
	await expect(panel).toContainText('Each whole calendar month at Upper farm: met when the flow leaving Upper farm (after its abstractions)');
	await expect(panel.getByRole('img', { name: /^Share of months met per month of the year at Upper farm/ })).toBeVisible();
	const table = panel.getByRole('table', { name: /^By month of the year/ });
	await expect(table.locator('tbody tr')).toHaveCount(12);
	await expect(table.getByRole('row', { name: /^Oct/ }).getByRole('cell').nth(0)).toHaveText('3');
	await expectNoViolations(page, { include: '#res-reserve' });

	await at.selectOption({ label: 'The outlet' });
	await expect(panel.getByRole('status')).toHaveText(/^Outlet \(.+\): (Met in|Not met in) /);
	await expect(panel.getByRole('img', { name: /^Share of months met per month of the year at the outlet/ })).toBeVisible();
});
