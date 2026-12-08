import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';
import { addEntity } from './plan';

// A field is typeable as soon as the server-rendered page shows, before the
// client takes over (#2261). Holding the client scripts back makes that window
// wide enough to type in every time; what was typed must still save.
test('a scene title typed before the page is ready still saves', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Earlyscene ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Earlyscene ${stamp}`);
	await page.getByLabel('New story').fill(`Early ${stamp}`);
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page).toHaveURL(`/stories/early-${stamp}`);
	await page.getByRole('button', { name: 'New chapter' }).click();
	await expect(page.locator('.chapter-name')).toHaveText('Untitled chapter');
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	const sceneUrl = page.url();

	await page.route('**/_app/immutable/**', async (route) => {
		await new Promise((resolve) => setTimeout(resolve, 1500));
		await route.continue();
	});
	await page.goto(sceneUrl, { waitUntil: 'commit' });
	await page.getByPlaceholder('Untitled scene').fill('Typed early');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await page.unrouteAll({ behavior: 'ignoreErrors' });
	await page.reload();
	await expect(page.getByPlaceholder('Untitled scene')).toHaveValue('Typed early');
});

test('an entity summary typed before the page is ready still saves', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Earlyentity ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, `/universes/earlyentity-${stamp}/plan`);
	await addEntity(page, 'Add character', 'Maren');
	await expect(page).toHaveURL(/entity=/);
	const entityUrl = page.url();

	await page.route('**/_app/immutable/**', async (route) => {
		await new Promise((resolve) => setTimeout(resolve, 1500));
		await route.continue();
	});
	await page.goto(entityUrl, { waitUntil: 'commit' });
	const summary = page.getByPlaceholder('One or two lines. Shown when a mention is hovered.');
	await summary.fill('A ferrywoman.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await page.unrouteAll({ behavior: 'ignoreErrors' });
	await page.reload();
	await expect(summary).toHaveValue('A ferrywoman.');
});
