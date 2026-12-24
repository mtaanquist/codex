import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';
import { savedWith } from './saves';

// Item 2 of the capability review: find/replace inside the editor, and
// body-text search from the command palette.
test('find in the editor and search the prose from the palette', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Findfall ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Findfall ${stamp}`);
	await page.getByLabel('New story').fill(`Needles ${stamp}`);
	await page.getByRole('button', { name: 'Create story' }).click();

	// A scene with something to find. The word carries the stamp so the
	// palette search cannot hit older test runs.
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	await page.locator('.cm-content').click();
	const save = savedWith(page, '/api/scenes/', `needle${stamp} near the well.`);
	await page.keyboard.type(`The haystack hid a needle${stamp} near the well.`);
	await save;

	// Find and replace: Mod-F opens the panel, replace rewrites the word.
	// The replacement is a document change, so it autosaves on its own.
	await page.keyboard.press('ControlOrMeta+f');
	const panel = page.locator('.cm-panel.cm-search');
	await expect(panel).toBeVisible();
	const resave = savedWith(page, '/api/scenes/', `pin${stamp}`);
	await panel.getByRole('textbox', { name: 'Find', exact: true }).fill(`needle${stamp}`);
	await panel.getByRole('textbox', { name: 'Replace', exact: true }).fill(`pin${stamp}`);
	await panel.getByText('replace all', { exact: true }).click();
	await expect(page.locator('.cm-content')).toContainText(`pin${stamp}`);
	await page.keyboard.press('Escape');
	await expect(panel).toHaveCount(0);
	await resave;

	// The palette finds the prose and lands on the scene.
	await page.keyboard.press('ControlOrMeta+k');
	await page.getByPlaceholder('Search, or type a command...').fill(`pin${stamp}`);
	const passage = page.locator('.modal-panel .menu-item', { hasText: 'In the text' });
	await expect(passage).toHaveCount(1);
	await expect(passage).toContainText(`pin${stamp} near the well`);
	await passage.click();
	await expect(page).toHaveURL(/scene=/);
	await expect(page.locator('.cm-content')).toContainText(`pin${stamp}`);

	// The jump selects the match in the editor, so the eye lands on it.
	await expect
		.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ''))
		.toBe(`pin${stamp}`);

	// The same jump into a different, freshly mounted scene must select the
	// match too. This was the bug: the find ran before the new editor's view
	// existed and never reapplied, so only same-scene jumps worked.
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	await expect(page.locator('.cm-content')).not.toContainText(`pin${stamp}`);

	await page.keyboard.press('ControlOrMeta+k');
	await page.getByPlaceholder('Search, or type a command...').fill(`pin${stamp}`);
	const jump = page.locator('.modal-panel .menu-item', { hasText: 'In the text' });
	await expect(jump).toHaveCount(1);
	await jump.click();
	await expect(page.locator('.cm-content')).toContainText(`pin${stamp}`);
	await expect
		.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ''))
		.toBe(`pin${stamp}`);
});
