import { expect, test } from '@playwright/test';
import { gotoReady, waitForHydration } from './navigate';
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
	await expect(page).toHaveURL(/entity=/);
	const first = page.url();
	await addEntity(page, 'Add character', 'Bryn');
	// Creating opens the entry, on a page of its own.
	await expect(page).not.toHaveURL(first);
	await waitForHydration(page);

	const name = page.locator('.detail-title-input');
	const notice = page.getByText('already has an entry that goes by that name: "Ta\'len"');
	await expect(name).toHaveValue('Bryn');
	await expect(notice).toHaveCount(0);
	await name.fill('ta’len');
	await expect(notice).toBeVisible();
	await name.fill('Bryn');
	await expect(notice).toHaveCount(0);
});
