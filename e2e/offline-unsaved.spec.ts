import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { newStory } from './library';

// Words typed while the connection is down are kept on the device (#2050): a
// tab closed or lost without a connection does not lose them, and once the
// connection is back the next page to open the scene sends them as usual.
test('text typed offline survives the tab and lands on reconnect', async ({ page, context }) => {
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
	// The tab goes away without a word reaching the server: it crashes, so no
	// page-hide save runs. Closing it would run one: a keepalive request the
	// browser holds past the page, which can still go out once the emulated
	// connection is back.
	const crashed = page.waitForEvent('crash');
	void (await context.newCDPSession(page)).send('Page.crash').catch(() => {});
	await crashed;
	await page.close();
	await context.setOffline(false);

	const next = await context.newPage();
	const before = await next.request.get(`/api/scenes/${sceneId}`);
	expect((await before.json()).bodyMd).toBe('Written online.');
	const replayed = next.waitForResponse(
		(r) =>
			r.url().includes(`/api/scenes/${sceneId}`) &&
			r.request().method() === 'PUT' &&
			(r.request().postData() ?? '').includes('Written offline.')
	);
	await gotoReady(next, sceneUrl);
	await expect(next.getByRole('textbox', { name: 'Scene text' })).toContainText(
		'Written online. Written offline.'
	);
	expect((await replayed).ok()).toBe(true);
	await expect(next.locator('.saved')).toHaveText(/Saved just now/);

	const stored = await next.request.get(`/api/scenes/${sceneId}`);
	expect((await stored.json()).bodyMd).toBe('Written online. Written offline.');
});
