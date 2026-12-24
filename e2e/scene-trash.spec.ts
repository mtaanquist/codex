import { expect, test } from '@playwright/test';
import { openRowMenu } from './context-menu';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';
import { confirmPrompt } from './confirm';

// Chapter management and the scene trash: rename and reorder chapters from
// the sidebar, delete a scene into the trash, restore it, delete it forever,
// and drop a chapter's scenes to the unfiled list.
test('scene trash and chapter tools', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Trashfall ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Trashfall ${stamp}`);
	await page.getByLabel('New story').fill(`Bins ${stamp}`);
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page).toHaveURL(`/stories/bins-${stamp}`);

	// An untitled chapter, renamed through the right-click menu.
	await page.getByRole('button', { name: 'New chapter' }).click();
	await expect(page.locator('.chapter-name')).toHaveText('Untitled chapter');
	await (
		await openRowMenu(page, page.locator('.chapter-row'))
	)
		.getByRole('menuitem', { name: 'Rename chapter' })
		.click();
	await page.locator('.chapter-rename-input').fill('Act One');
	await page.getByTitle('Save chapter name').click();
	await expect(page.locator('.chapter-name')).toHaveText('Act One');

	// In a short window the menu and its flyout move up instead of falling off.
	const size = page.viewportSize()!;
	const row = page.locator('.chapter-row').first();
	const rowBox = (await row.boundingBox())!;
	await page.setViewportSize({ width: size.width, height: Math.max(420, rowBox.y + 60) });
	const lowMenu = await openRowMenu(page, row);
	await expect(lowMenu.getByRole('menuitem', { name: 'Delete chapter' })).toBeInViewport({
		ratio: 1
	});
	await lowMenu.getByRole('menuitem', { name: 'Chapter type' }).hover();
	await expect(lowMenu.getByRole('menuitemradio').last()).toBeInViewport({ ratio: 1 });
	await page.keyboard.press('Escape');
	await page.setViewportSize(size);

	// A second chapter, made a prologue from the menu: untitled, it shows its
	// role, and survives a reload.
	await page.getByRole('button', { name: 'New chapter' }).click();
	await expect(page.locator('.chapter-name').nth(1)).toHaveText('Untitled chapter');
	const roleMenu = await openRowMenu(page, page.locator('.chapter-row').nth(1));
	await roleMenu.getByRole('menuitem', { name: 'Chapter type' }).hover();
	await roleMenu.getByRole('menuitemradio', { name: 'Prologue' }).click();
	await expect(page.locator('.chapter-name').nth(1)).toHaveText('Prologue');
	await page.reload();
	await expect(page.locator('.chapter-name').nth(1)).toHaveText('Prologue');
	const clearMenu = await openRowMenu(page, page.locator('.chapter-row').nth(1));
	await clearMenu.getByRole('menuitem', { name: 'Chapter type' }).hover();
	await expect(clearMenu.getByRole('menuitemradio', { name: 'Prologue' })).toHaveAttribute(
		'aria-checked',
		'true'
	);
	await clearMenu.getByRole('menuitemradio', { name: 'Regular chapter' }).click();
	await expect(page.locator('.chapter-name').nth(1)).toHaveText('Untitled chapter');
	await (
		await openRowMenu(page, page.locator('.chapter-row').nth(1))
	)
		.getByRole('menuitem', { name: 'Delete chapter' })
		.click();
	await confirmPrompt(page, 'Delete chapter');
	await expect(page.locator('.chapter-row')).toHaveCount(1);

	// A scene, deleted into the trash. Deleting the open scene closes it.
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page.locator('.scene-row')).toHaveCount(1);
	await (
		await openRowMenu(page, page.locator('.scene-row'))
	)
		.getByRole('menuitem', { name: 'Delete scene' })
		.click();
	await expect(page).toHaveURL(`/stories/bins-${stamp}`);
	await expect(page.locator('.scene-row')).toHaveCount(0);

	// Restore brings it back into its chapter and opens it.
	await page.getByRole('button', { name: 'Deleted scenes' }).click();
	await page.getByTitle('Restore scene').click();
	await expect(page).toHaveURL(/scene=/);
	await expect(page.locator('.scene-row')).toHaveCount(1);
	await expect(page.locator('.trash')).toHaveCount(0);

	// Delete forever empties the trash for good.
	await (
		await openRowMenu(page, page.locator('.scene-row'))
	)
		.getByRole('menuitem', { name: 'Delete scene' })
		.click();
	await page.getByRole('button', { name: 'Deleted scenes' }).click();
	// It asks first, in the app's own prompt: Cancel has the focus, and Esc
	// backs out with nothing deleted and focus back on the button.
	const forever = page.getByTitle('Delete forever');
	await forever.click();
	const prompt = page.getByRole('alertdialog', { name: 'Delete this scene forever?' });
	await expect(prompt).toBeVisible();
	await expect(prompt.getByRole('button', { name: 'Cancel' })).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(prompt).toHaveCount(0);
	await expect(forever).toBeFocused();
	await forever.click();
	await confirmPrompt(page, 'Delete scene');
	await expect(page.locator('.trash')).toHaveCount(0);
	await expect(page.locator('.scene-row')).toHaveCount(0);

	// Deleting a chapter drops its scenes to the unfiled list.
	await page.getByRole('button', { name: 'New scene' }).click();
	await (
		await openRowMenu(page, page.locator('.chapter-row').first())
	)
		.getByRole('menuitem', { name: 'Delete chapter' })
		.click();
	await confirmPrompt(page, 'Delete chapter');
	await expect(page.locator('.chapter-name', { hasText: 'Act One' })).toHaveCount(0);
	await expect(page.locator('.unfiled-head .chapter-name')).toHaveText('Unfiled scenes');
	await expect(page.locator('.scene-row')).toHaveCount(1);
});
