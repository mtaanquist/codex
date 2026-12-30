import { expect, test, type Page } from '@playwright/test';
import { gotoReady, waitForHydration } from './navigate';
import { newStory } from './library';
import { savedWith } from './saves';

const editor = (page: Page) => page.getByRole('textbox', { name: 'Scene text' });

// Chromium in these tests never brings a page back alive, so Back shows the
// HTML it kept from the first load.
test('Back after a full page load shows the text as saved since', async ({ page }) => {
	await newStory(page, `Back ${Date.now()}`);
	const saved = savedWith(page, '/api/scenes/', 'Written since.');
	await editor(page).click();
	await page.keyboard.type('Written since.');
	await saved;
	await gotoReady(page, '/docs');
	await page.goBack();
	await expect(editor(page)).toHaveText('Written since.');
	await waitForHydration(page);
	const more = savedWith(page, '/api/scenes/', 'And more.');
	await editor(page).click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' And more.');
	await more;
});
