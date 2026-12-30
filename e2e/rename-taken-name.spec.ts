import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu } from './library';
import { addEntity } from './plan';

// Renaming an entry to a name another one has says so, whatever the
// apostrophe, and still saves (#3072).
test('renaming to a taken name says so', async ({ page }) => {
	await gotoReady(page, '/');
	const slug = `twin-${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(slug);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page).toHaveURL(`/universes/${slug}`);

	await gotoReady(page, `/universes/${slug}/plan`);
	await addEntity(page, 'Add character', "Ta'len");
	await expect(page.locator('.ent-row', { hasText: "Ta'len" })).toBeVisible();
	await addEntity(page, 'Add character', 'Bryn');
	await page.locator('.ent-row', { hasText: 'Bryn' }).click();

	const name = page.locator('.detail-title-input');
	const notice = page.getByText('This universe already has an entry named "Ta\'len"');
	await expect(name).toHaveValue('Bryn');
	await expect(notice).toHaveCount(0);
	const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.ok());
	await name.fill('ta’len');
	await expect(notice).toBeVisible();
	await saved;
	await expect(notice).toBeVisible();
	await name.fill('Bryn');
	await expect(notice).toHaveCount(0);
});
