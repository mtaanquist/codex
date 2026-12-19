import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';

// Every file in static/; anything else outside the build folder is a cached answer.
const statics = new Set(['/offline.html', '/robots.txt']);

test.use({ serviceWorkers: 'allow' });

// The service worker keeps the built code and an offline page, so a page load
// with no connection shows that page instead of the browser's own error.
test('a page opened with no connection shows the offline page', async ({ page, context }) => {
	await gotoReady(page, '/');
	// Wait until the worker has cached its files and controls the page.
	await page.evaluate(async () => {
		await navigator.serviceWorker.ready;
		if (!navigator.serviceWorker.controller) {
			await new Promise((resolve) =>
				navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })
			);
		}
	});

	// Only built code and static files are kept: no page, data or API answer.
	const cached = await page.evaluate(async () => {
		const urls: string[] = [];
		for (const name of await caches.keys()) {
			for (const request of await (await caches.open(name)).keys()) {
				urls.push(new URL(request.url).pathname);
			}
		}
		return urls;
	});
	expect(cached).toContain('/offline.html');
	expect(
		cached.filter((path) => !path.startsWith('/_app/immutable/') && !statics.has(path))
	).toEqual([]);

	await context.setOffline(true);
	await page.goto('/account');
	await expect(page.getByRole('heading', { level: 1, name: 'No connection' })).toBeVisible();

	await context.setOffline(false);
	await page.getByRole('link', { name: 'Try again' }).click();
	await expect(page).toHaveURL('/account');
	await expect(page.getByRole('heading', { level: 1, name: 'No connection' })).toBeHidden();
});
