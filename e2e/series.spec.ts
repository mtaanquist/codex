import { expect, test, type Page } from '@playwright/test';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';

// Book series: make one on the universe settings page, add two stories,
// reorder them from the keyboard, and see the order kept after a reload and in
// the library.

async function newStory(page: Page, universe: string, title: string) {
	await gotoReady(page, '/');
	await startStoryInUniverse(page, universe);
	await page.getByLabel('New story').fill(title);
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page).toHaveURL(/\/stories\//);
}

test('series: create, add two stories, reorder, and keep the order', async ({ page }) => {
	const stamp = Date.now();
	const universe = `Serial ${stamp}`;
	await gotoReady(page, '/');
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(universe);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page).toHaveURL(`/universes/serial-${stamp}`);

	await newStory(page, universe, 'First Light');
	await newStory(page, universe, 'Second Dawn');

	await gotoReady(page, `/universes/serial-${stamp}`);
	await page.getByRole('button', { name: 'New series' }).first().click();
	await page.getByRole('menuitem', { name: 'New series' }).click();
	await page.getByLabel('Series title').fill('The Long Road');
	await page.getByRole('button', { name: 'Create series' }).click();
	// Focus lands on the new series.
	await expect(page.getByRole('heading', { name: 'The Long Road' })).toBeFocused();

	const pick = page.getByLabel('Story to add to The Long Road');
	await pick.selectOption({ label: 'First Light' });
	await page.getByRole('button', { name: 'Add to series' }).click();
	const order = page.getByRole('list', { name: 'Reading order of The Long Road' });
	await expect(order.getByRole('listitem')).toHaveCount(1);
	await expect(pick).toBeFocused();
	await pick.selectOption({ label: 'Second Dawn' });
	await page.getByRole('button', { name: 'Add to series' }).click();
	await expect(order.getByRole('listitem')).toHaveCount(2);
	await expect(order.getByRole('listitem').nth(1)).toContainText('Book 2 of The Long Road');

	// Move the second story up from the keyboard; focus stays on its buttons.
	await page.getByRole('button', { name: 'Move Second Dawn up' }).focus();
	await page.keyboard.press('Enter');
	await expect(order.getByRole('listitem').first()).toContainText('Second Dawn');
	await expect(page.getByRole('button', { name: 'Move Second Dawn down' })).toBeFocused();

	await page.reload();
	await expect(order.getByRole('listitem').first()).toContainText('Second Dawn');
	await expect(order.getByRole('listitem').first()).toContainText('Book 1 of The Long Road');
	await expect(order.getByRole('listitem').nth(1)).toContainText('First Light');

	// The story's sidebar header names its place in the series.
	await order.getByRole('link', { name: 'First Light' }).click();
	await expect(page.locator('.outline-head')).toContainText('Book 2 of The Long Road');

	// The library groups the two under the series, in reading order.
	await gotoReady(page, '/');
	const section = page.locator('.universe-section', { hasText: universe });
	await expect(section.getByRole('heading', { name: 'The Long Road' })).toBeVisible();
	await expect(section.locator('.story-card').first()).toContainText('Book 1');
	await expect(section.locator('.story-card').first()).toContainText('Second Dawn');
});
