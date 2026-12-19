import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { newStory } from './library';

// Words typed while the connection is down are kept on the device (#2050): a
// reload that finds no connection does not lose them, and once the
// connection is back they are sent as usual.
test('text typed offline survives a reload and lands on reconnect', async ({ page, context }) => {
	test.slow();
	await newStory(page, `Offline ${Date.now()}`);
	const sceneUrl = page.url();
	const sceneId = new URL(sceneUrl).searchParams.get('scene');
	const editor = page.getByRole('textbox', { name: 'Scene text' });

	const firstSave = page.waitForResponse(
		(r) => r.url().includes('/api/scenes/') && r.request().method() === 'PUT' && r.ok()
	);
	await editor.click();
	await page.keyboard.type('Written online.');
	await firstSave;

	await context.setOffline(true);
	await page.keyboard.type(' Written offline.');
	await expect(page.locator('.saved')).toHaveText(/Offline, kept on this device/);
	// No connection: the reload fails, and the page-hide save with it.
	await page.reload().catch(() => {});

	await context.setOffline(false);
	const replayed = page.waitForResponse(
		(r) => r.url().includes(`/api/scenes/${sceneId}`) && r.request().method() === 'PUT' && r.ok()
	);
	await gotoReady(page, sceneUrl);
	await expect(editor).toContainText('Written online. Written offline.');
	await replayed;
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	const stored = await page.request.get(`/api/scenes/${sceneId}`);
	expect((await stored.json()).bodyMd).toBe('Written online. Written offline.');
});
