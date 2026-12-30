import { expect, test } from '@playwright/test';
import { confirmPrompt } from './confirm';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu } from './library';
import { addEntity } from './plan';

// An entry is deleted from its own page, with what was typed last, and comes
// back from the universe's settings or goes for good there (#3078).
test('a deleted entry is restored from the settings, then deleted for good', async ({ page }) => {
	await gotoReady(page, '/');
	const slug = `trash-${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(slug);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page).toHaveURL(`/universes/${slug}`);
	await expect(page.getByText('Deleted entries')).toHaveCount(0);

	const row = page.locator('.ent-row', { hasText: 'Aria' });
	const deleteEntry = async () => {
		await page.getByRole('button', { name: 'Delete character', exact: true }).click();
		await confirmPrompt(page, 'Delete character');
		await expect(page).toHaveURL(`/universes/${slug}/plan`);
		await expect(row).toHaveCount(0);
	};
	await gotoReady(page, `/universes/${slug}/plan`);
	await addEntity(page, 'Add character', 'Aria');
	await row.first().click();
	await page.locator('.detail .cm-content').fill('Sings at dusk.');
	// A name left blank is not saved, so nothing is deleted under it.
	const name = page.locator('.detail-title-input');
	await name.fill('');
	await page.getByRole('button', { name: 'Delete character', exact: true }).click();
	await confirmPrompt(page, 'Delete character');
	await expect(page.getByText('That was not deleted').first()).toBeVisible();
	await name.fill('Aria');
	await deleteEntry();

	await gotoReady(page, `/universes/${slug}`);
	await page.getByRole('button', { name: 'Restore Aria' }).click();
	await expect(page.getByText('Restored.')).toBeVisible();
	await gotoReady(page, `/universes/${slug}/plan`);
	await row.first().click();
	await expect(page.locator('.detail .cm-content')).toHaveText('Sings at dusk.');
	await deleteEntry();

	await gotoReady(page, `/universes/${slug}`);
	await page.getByRole('button', { name: 'Delete Aria forever' }).click();
	await confirmPrompt(page, 'Delete forever');
	await expect(page.getByText('Deleted for good.', { exact: true })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Restore Aria' })).toHaveCount(0);
});
