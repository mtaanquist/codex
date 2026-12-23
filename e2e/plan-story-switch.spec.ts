import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { seedStory, seedUniverse } from './library';
import { addEntity } from './plan';

// An entry's "In this book" notes belong to one story. A link from one story's
// Plan page to the same entry in another story's must not carry them over.
test("the same entry opened in another story shows that story's own notes", async ({ page }) => {
	const universe = await seedUniverse('Two books');
	const first = await seedStory(universe.id, 'Alpha');
	const second = await seedStory(universe.id, 'Beta');
	await gotoReady(page, `/stories/${first.slug}/plan`);
	await addEntity(page, 'Add character', 'Yuri');
	await expect(page).toHaveURL(/entity=/);
	const query = new URL(page.url()).search;
	const notes = page.getByPlaceholder('Notes that apply only to this story.');
	await notes.fill('Alpha notes on Yuri.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	// As a notification's link does: a client navigation, not a page load.
	const open = async (slug: string) => {
		const href = `/stories/${slug}/plan${query}`;
		await page.evaluate((to) => {
			const link = Object.assign(document.createElement('a'), { href: to });
			document.body.append(link);
			link.click();
		}, href);
		await expect(page).toHaveURL(href);
	};
	await open(second.slug);
	await expect(notes).toHaveValue('');

	// Left before the pause that saves: the words still go to the story they were typed in.
	const saved = page.waitForResponse((response) => response.request().method() === 'PUT');
	await notes.fill('Beta notes on Yuri.');
	await open(first.slug);
	await saved;
	await expect(notes).toHaveValue('Alpha notes on Yuri.');
	await page.reload();
	await expect(notes).toHaveValue('Alpha notes on Yuri.');
	await gotoReady(page, `/stories/${second.slug}/plan${query}`);
	await expect(notes).toHaveValue('Beta notes on Yuri.');
});

// The entry's last save goes out after the page has moved on to the next one.
test('moving from a character to a lore entry at once keeps the aliases', async ({ page }) => {
	const universe = await seedUniverse('Alias keeper');
	const story = await seedStory(universe.id, 'Aliased');
	await gotoReady(page, `/stories/${story.slug}/plan`);
	await addEntity(page, 'Add Lore entry', 'The Treaty');
	await expect(page.getByRole('button', { name: 'Add keyword' })).toBeVisible();
	await addEntity(page, 'Add character', 'Yuri');
	await page.getByRole('button', { name: 'Add alias' }).click();
	await page.getByRole('textbox', { name: 'Add alias' }).fill('The Quiet One');
	await page.getByRole('textbox', { name: 'Add alias' }).press('Enter');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	const saved = page.waitForResponse((response) => response.request().method() === 'PUT');
	await page.getByPlaceholder('Notes that apply only to this story.').fill('Limps.');
	await page.locator('.ent-row', { hasText: 'The Treaty' }).click();
	await expect(page.getByRole('button', { name: 'Add keyword' })).toBeVisible();
	await saved;
	await page.locator('.ent-row', { hasText: 'Yuri' }).click();
	await expect(page.getByRole('button', { name: 'Add alias' })).toBeVisible();
	await page.reload();
	await expect(page.getByText('The Quiet One')).toBeVisible();
});
