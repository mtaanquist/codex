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

	// The worker keeps only built code and static files: no page, data or API
	// answer. The app shell is the page's own, kept apart (offline-shell.ts).
	const cached = await page.evaluate(async () => {
		const urls: string[] = [];
		for (const name of await caches.keys()) {
			if (name === 'codex-app-shell') continue;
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
	await expect(page.getByText('This page needs a connection.')).toBeVisible();

	// Back online, the page asked for opens.
	await context.setOffline(false);
	await expect(page).toHaveURL('/account');
	await expect(page.getByText('This page needs a connection.')).toBeHidden();

	// The connection came back before this page had loaded, so nothing tells it.
	// The try may be used up already if the step above took over 2 seconds.
	await page.evaluate(() => sessionStorage.clear());
	await page.goto('/offline-app?from=%2Faccount');
	await expect(page).toHaveURL('/account');

	// Only once: a page that fails to load comes back here, and is not asked for every 2 seconds.
	await page.goto('/offline-app?from=%2Faccount');
	await page.waitForTimeout(4000);
	await expect(page.getByText('This page needs a connection.')).toBeVisible();
});
