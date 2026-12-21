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

// A copy read as the page leaves the scene is not put back: the paused editor
// would drop it, and the copy is then the only place its words are. It stays
// for the next open.
test('a copy read while the scene is leaving stays for the next open', async ({
	page,
	context
}) => {
	test.slow();
	await newStory(page, `Offline leaving ${Date.now()}`);
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page.locator('.scene-row')).toHaveCount(2);
	const secondUrl = page.url();
	await page.locator('.scene-row').first().click();
	await expect(page).not.toHaveURL(secondUrl);
	const sceneUrl = page.url();
	const sceneId = new URL(sceneUrl).searchParams.get('scene');
	const editor = page.getByRole('textbox', { name: 'Scene text' });

	await context.setOffline(true);
	await editor.click();
	await page.keyboard.type('Written offline.');
	await expect(page.locator('.saved')).toHaveText(/Offline, kept on this device/);
	const crashed = page.waitForEvent('crash');
	void (await context.newCDPSession(page)).send('Page.crash').catch(() => {});
	await crashed;
	await page.close();
	await context.setOffline(false);

	const next = await context.newPage();
	// The check whether the copy's save landed waits until the page is leaving.
	let answer!: () => void;
	const answered = new Promise<void>((resolve) => (answer = resolve));
	const checking = next.waitForRequest((r) => r.url().includes(`/api/scenes/${sceneId}?source=`));
	await next.route(`**/api/scenes/${sceneId}?source=*`, async (route) => {
		await answered;
		await route.continue();
	});
	await gotoReady(next, sceneUrl);
	await checking;
	let arrive!: () => void;
	const arrived = new Promise<void>((resolve) => (arrive = resolve));
	await next.route('**/__data.json*', async (route) => {
		await arrived;
		await route.continue();
	});
	await next.locator('.scene-row').nth(1).click();
	await expect(next.locator('.editor.is-leaving')).toHaveCount(1);
	answer();
	await next.waitForTimeout(500);
	arrive();
	await expect(next).toHaveURL(secondUrl);
	await next.unroute('**/__data.json*');

	await next.locator('.scene-row').first().click();
	await expect(next).toHaveURL(sceneUrl);
	await expect(next.getByRole('textbox', { name: 'Scene text' })).toContainText('Written offline.');
});
