import { expect, test, type Page } from '@playwright/test';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';
import { confirmPrompt } from './confirm';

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

	// Its Details page shows the same place, read only, linking to the universe.
	await gotoReady(page, `${new URL(page.url()).pathname}/settings`);
	const place = page.locator('[data-series-place]');
	await expect(place).toContainText('Book 2 of The Long Road');
	await expect(place.getByRole('combobox')).toHaveCount(0);
	await expect(place.getByRole('link', { name: "universe's settings" })).toHaveAttribute(
		'href',
		`/universes/serial-${stamp}#series`
	);

	// The library groups the two under the series, in reading order.
	await gotoReady(page, '/');
	const section = page.locator('.universe-section', { hasText: universe });
	await expect(section.getByRole('heading', { name: 'The Long Road' })).toBeVisible();
	await expect(section.locator('.story-card').first()).toContainText('Book 1');
	await expect(section.locator('.story-card').first()).toContainText('Second Dawn');
});

test('series: a save refused because the series went keeps focus in the section', async ({
	page
}) => {
	const stamp = Date.now();
	const universe = `Vanish ${stamp}`;
	await gotoReady(page, '/');
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(universe);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page).toHaveURL(`/universes/vanish-${stamp}`);
	await page.getByRole('button', { name: 'New series' }).first().click();
	await page.getByRole('menuitem', { name: 'New series' }).click();
	await page.getByLabel('Series title').fill('Short Run');
	await page.getByRole('button', { name: 'Create series' }).click();
	await expect(page.getByRole('heading', { name: 'Short Run' })).toBeFocused();

	// Open the edit form, then delete the series in another tab.
	await page.getByRole('button', { name: 'Edit Short Run' }).click();
	const other = await page.context().newPage();
	await gotoReady(other, `/universes/vanish-${stamp}`);
	await other.getByRole('button', { name: 'Delete Short Run' }).click();
	await confirmPrompt(other, 'Delete series');
	await expect(other.getByRole('heading', { name: 'Short Run' })).toHaveCount(0);
	await other.close();

	await page.getByLabel('Title', { exact: true }).fill('Longer Run');
	await page.getByRole('button', { name: 'Save series' }).click();
	await expect(page.getByText('That series is no longer there.')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Save series' })).toHaveCount(0);
	await expect(page.locator('#series-heading')).toBeFocused();
});
