// "Check reproduction" (roadmap WP-3.1, docs/ui.md § Runs): a run re-run on
// the server from its stored inputs comes out identical on the same engine,
// and a viewer can check it too; a server that can't check gives no verdict.
import { addMember, createRun, seedRunnableProject } from '../support/api.ts';
import { expect, test } from '../support/fixtures.ts';

test('a run re-run from its stored inputs is identical, for an editor and a viewer', async ({ page, owner, signIn }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Reproduce');
	const run = await createRun(page.request, project.id, 'Stored inputs');

	await page.goto(`/projects/${project.id}?tab=runs&run=${run}`);
	await expect(page.getByRole('heading', { level: 2, name: 'Stored inputs' })).toBeVisible();
	const panel = page.getByTestId('reproduce');
	await expect(panel.getByRole('heading', { name: 'Reproduction' })).toBeVisible();
	// A run made now stored its inputs, so the list doesn't tag it.
	const list = page.getByRole('region', { name: 'Runs', exact: true });
	await expect(list.getByText('Can’t be re-run', { exact: true })).toHaveCount(0);

	await panel.getByRole('button', { name: 'Check reproduction' }).click();
	await expect(panel.getByTestId('reproduce-result')).toHaveText(
		/^Identical: re-run from its stored inputs, every result and daily output matches \(engine \d+\.\d+\.\d+\)\.$/
	);
	await expect(panel.getByRole('list', { name: 'Differences' })).toHaveCount(0);

	const viewer = await signIn('Reproduce viewer');
	await addMember(page.request, project.id, viewer.user.email, 'viewer');
	await viewer.page.goto(`/projects/${project.id}?tab=runs&run=${run}`);
	const seen = viewer.page.getByTestId('reproduce');
	await seen.getByRole('button', { name: 'Check reproduction' }).click();
	await expect(seen.getByTestId('reproduce-result')).toHaveText(/^Identical: /);
});

test('a server that can’t check a run right now says Not checked, with no verdict, and the next check replaces it', async ({ page, owner }) => {
	void owner;
	const project = await seedRunnableProject(page.request, 'Not checked');
	const run = await createRun(page.request, project.id, 'Below the floor');
	// The answer of a server whose Node is below the floor (issue #973); the e2e server's own Node is past it.
	const url = `**/projects/${project.id}/runs/${run}/reproduce`;
	await page.route(url, (route) =>
		route.fulfill({
			status: 503,
			contentType: 'application/json',
			headers: { 'access-control-allow-origin': new URL(page.url()).origin, 'access-control-allow-credentials': 'true' },
			body: JSON.stringify({ error: 'this server can’t check a run right now', code: 'reproduce_node_below_floor' })
		})
	);
	await page.goto(`/projects/${project.id}?tab=runs&run=${run}`);
	const panel = page.getByTestId('reproduce');
	const check = panel.getByRole('button', { name: 'Check reproduction' });
	await check.click();
	await expect(panel.getByTestId('reproduce-result')).toHaveText('Not checked: this server can’t check a run right now.');
	await expect(panel.getByRole('alert')).toHaveCount(0);

	await page.unroute(url);
	await check.click();
	await expect(panel.getByTestId('reproduce-result')).toHaveText(/^Identical: /);
});
