import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';

// A scene rename must survive a browser reload, even one inside the
// autosave debounce window: the pending edit is flushed on the way out.
// The flush races the reloading page's own load, so the assertion allows
// a second reload rather than demanding the very first paint win.
test('scene title survives a reload', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Titlefall ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Titlefall ${stamp}`);
	await page.getByLabel('New story').fill(`Names ${stamp}`);
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page).toHaveURL(`/stories/names-${stamp}`);

	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);

	// Reload before the debounced autosave fires; the rename must not be lost.
	await page.locator('.editor-title-input').fill('The Hook');
	await page.reload();
	await expect(async () => {
		await page.reload();
		await expect(page.locator('.editor-title-input')).toHaveValue('The Hook');
	}).toPass({ timeout: 15_000 });
});

// Opening a story without naming a scene resumes the one edited last.
test('opening a story resumes the last-edited scene', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Resumefall ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Resumefall ${stamp}`);
	await page.getByLabel('New story').fill(`Bookmarks ${stamp}`);
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page).toHaveURL(`/stories/bookmarks-${stamp}`);

	// Two scenes; the second one gets the most recent edit.
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page.locator('.scene-row')).toHaveCount(2);
	const saved = page.waitForResponse(
		(response) => response.url().includes('/api/scenes/') && response.request().method() === 'PUT'
	);
	await page.locator('.editor-title-input').fill('Second thoughts');
	await saved;

	// Landing on the bare story URL opens that scene again.
	await gotoReady(page, `/stories/bookmarks-${stamp}`);
	await expect(page.locator('.editor-title-input')).toHaveValue('Second thoughts');

	// The sidebar filter narrows the tree by name; clearing restores it.
	await page.getByLabel('Filter chapters and scenes...').fill('second');
	await expect(page.locator('.scene-row')).toHaveCount(1);
	await expect(page.locator('.scene-row .scene-name')).toHaveText('Second thoughts');
	// A drop would count the filtered rows, not the chapter's.
	await expect(page.locator('.scene-row')).toHaveAttribute('draggable', 'false');
	await page.getByLabel('Filter chapters and scenes...').fill('zzz-no-such-scene');
	await expect(
		page.locator('.empty-state-text', { hasText: 'No chapters or scenes match.' })
	).toBeVisible();
	await page.getByRole('button', { name: 'Clear' }).click();
	await expect(page.locator('.scene-row')).toHaveCount(2);
	await expect(page.locator('.scene-row').first()).toHaveAttribute('draggable', 'true');
});
