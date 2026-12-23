import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { newStory } from './library';

// The text the newer version replaced is gone from undo, or Ctrl+Z would bring
// it back and save it over the other window's words.
test('undo after loading a newer version in Review keeps the newer text', async ({ page }) => {
	test.slow();
	await newStory(page, `Weir ${Date.now()}`);
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	await editor.click();
	await page.keyboard.type('The weir held.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	const write = page.url();
	await page.getByRole('link', { name: 'Review', exact: true }).click();
	const prose = page.locator('.review-edit .cm-content');
	await expect(prose).toContainText('The weir held.');

	const other = await page.context().newPage();
	await gotoReady(other, write);
	await other.getByRole('textbox', { name: 'Scene text' }).click();
	await other.keyboard.press('ControlOrMeta+End');
	await other.keyboard.type(' Newer.');
	await expect(other.locator('.saved')).toHaveText(/Saved just now/);
	await other.close();

	await prose.click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' Mine.');
	await page.getByRole('button', { name: 'Load newer version' }).click();
	await expect(prose).toHaveText('The weir held. Newer.');
	await prose.click();
	await page.keyboard.press('ControlOrMeta+z');
	await expect(prose).toHaveText('The weir held. Newer.');
});
