import { expect, test } from '@playwright/test';
import pg from 'pg';
import { e2eDatabaseUrl } from './database';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';

// Runs as the account with the Assistant switched on. No worker runs here: the
// start and the job status are stubbed, and what the job writes goes to the database.
test.use({ storageState: 'e2e/.auth/assistant.json' });

test("a scene's summary is shown, and written again when asked (#3099)", async ({ page }) => {
	await gotoReady(page, '/');
	const name = `Scene summary ${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(name);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${name} - settings`);
	await gotoReady(page, '/');
	await startStoryInUniverse(page, name);
	await page.getByLabel('New story').fill('Tides');
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page.locator('.story-title')).toHaveText('Tides');

	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	try {
		const { rows } = await pool.query<{ id: string; story_id: string }>(
			`insert into scenes (story_id, global_position, title, body_md, summary_md, summary_generated_at)
			 select st.id, 0, 'The quay', 'The lamp goes out.', 'Bram leads.', now() + interval '1 minute'
			 from stories st join universes u on u.id = st.universe_id where u.name = $1
			 returning id, story_id`,
			[name]
		);
		const [{ id, story_id: storyId }] = rows;
		const started: unknown[] = [];
		await page.route('**/api/assistant/summaries-job', async (route) => {
			started.push(route.request().postDataJSON());
			await pool.query(`update scenes set summary_md = 'Mira leads.' where id = $1`, [id]);
			await route.fulfill({ json: { ok: true, jobId: 'job-1' } });
		});
		await page.route('**/api/jobs/status*', (route) => route.fulfill({ json: { state: 'done' } }));

		await gotoReady(page, `/stories/${storyId}?scene=${id}`);
		const open = async () => {
			await page.getByRole('link', { name: 'The quay' }).first().click({ button: 'right' });
			await page.getByRole('menuitem', { name: 'Assistant' }).hover();
			await page.getByRole('menuitem', { name: 'Scene summary...' }).click();
		};
		await open();
		const dialog = page.getByRole('dialog', { name: 'Summary of "The quay"' });
		await expect(dialog).toContainText('Bram leads.');
		await dialog.getByRole('button', { name: 'Refresh summary' }).click();
		await expect(dialog).toContainText('Mira leads.');
		expect(started).toEqual([{ storyId, sceneId: id }]);
		// The next one comes back the same, which the dialog says.
		await expect(dialog.getByRole('button', { name: 'Refresh summary' })).toBeEnabled();
		await dialog.getByRole('button', { name: 'Refresh summary' }).click();
		await expect(dialog).toContainText('No new summary was saved.');
		await dialog.getByRole('button', { name: 'Close' }).last().click();
		await expect(dialog).toHaveCount(0);

		// One the writer wrote is shown, and left alone.
		await pool.query(
			`update scenes set summary_md = 'Mine.', summary_generated_at = null where id = $1`,
			[id]
		);
		await open();
		await expect(dialog).toContainText('You wrote this summary');
		await expect(dialog.getByRole('button', { name: 'Refresh summary' })).toBeDisabled();
	} finally {
		await pool.end();
	}
});
