import { expect, test, type Page } from '@playwright/test';
import { gotoReady, waitForHydration } from './navigate';
import { pickFromLibraryMenu } from './library';
import { addEntity } from './plan';

const SUMMARY = 'One or two lines. Shown when a mention is hovered.';

// An entry open here, changed in another window, then a detail started here
// with a value but no label yet: the save that carries it is refused.
async function conflictWithHalfDetail(page: Page, slug: string) {
	await gotoReady(page, '/');
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(slug);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, `/universes/${slug.toLowerCase().replace(/ /g, '-')}/plan`);
	await addEntity(page, 'Add character', 'Maren');
	await expect(page).toHaveURL(/entity=/);
	await waitForHydration(page);
	await page.getByPlaceholder(SUMMARY).fill('A ferrywoman.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	const other = await page.context().newPage();
	await gotoReady(other, page.url());
	await other.getByPlaceholder(SUMMARY).fill('A ferrywoman of the north.');
	await expect(other.locator('.saved')).toHaveText(/Saved just now/);
	await other.close();

	await page.getByRole('button', { name: '+ Add detail' }).click();
	await page.getByLabel('Detail value').fill('Tall');
	await expect(page.getByRole('button', { name: 'Keep mine' })).toBeVisible();
}

// A row half filled in is saved by no version, so choosing one must not
// erase it.
test('Keep mine keeps a detail with no label yet', async ({ page }) => {
	test.slow();
	await conflictWithHalfDetail(page, `Halfrow ${Date.now()}`);
	await page.getByRole('button', { name: 'Keep mine' }).click();
	await expect(page.getByPlaceholder(SUMMARY)).toHaveValue('A ferrywoman of the north.');
	await expect(page.locator('.detail-cell', { hasText: 'Tall' })).toBeVisible();
});

test('Load newer version keeps a detail with no label yet', async ({ page }) => {
	test.slow();
	await conflictWithHalfDetail(page, `Halfnewer ${Date.now()}`);
	await page.getByRole('button', { name: 'Load newer version' }).click();
	await expect(page.getByRole('button', { name: 'Put my edits back' })).toBeVisible();
	await expect(page.getByPlaceholder(SUMMARY)).toHaveValue('A ferrywoman of the north.');
	await expect(page.locator('.detail-cell', { hasText: 'Tall' })).toBeVisible();
});
