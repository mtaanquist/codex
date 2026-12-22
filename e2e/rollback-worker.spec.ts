import { expect, test } from '@playwright/test';

// A 5.x install rolled back to 4.4.x (#2707): the browser still holds 5.x's
// service worker at /service-worker.js. Its next update check gets 4.4.x's
// file, which must delete the worker's caches and unregister, and leave the
// device's offline copies (IndexedDB) alone.
test.use({ storageState: { cookies: [], origins: [] } });

// Stands in for the 5.x worker: takes over at once and keeps a cache, like 5.x.
const standIn = `
self.addEventListener('install', (event) => {
	event.waitUntil(caches.open('codex-shell-5.0.0').then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
`;

test('the served worker removes a 5.x registration and its caches, and keeps IndexedDB', async ({
	context,
	page
}) => {
	await context.route('**/service-worker.js', (route) =>
		route.fulfill({ contentType: 'text/javascript', body: standIn })
	);
	await page.goto('/');
	await page.evaluate(async () => {
		await navigator.serviceWorker.register('/service-worker.js');
		await navigator.serviceWorker.ready;
		await caches.open('codex-app-shell');
		await new Promise((resolve, reject) => {
			const open = indexedDB.open('codex-offline-test');
			open.onupgradeneeded = () => open.result.createObjectStore('scenes');
			open.onsuccess = () => {
				open.result.close();
				resolve(null);
			};
			open.onerror = () => reject(open.error);
		});
	});
	expect(await page.evaluate(() => caches.keys())).toHaveLength(2);

	// From here the server's own file answers, as after the rollback.
	await context.unrouteAll();
	await page.evaluate(async () => {
		const registration = await navigator.serviceWorker.getRegistration();
		await registration?.update();
	});

	await expect
		.poll(() =>
			page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)
		)
		.toBe(0);
	expect(await page.evaluate(() => caches.keys())).toEqual([]);
	const databases = await page.evaluate(async () =>
		(await indexedDB.databases()).map((database) => database.name)
	);
	expect(databases).toContain('codex-offline-test');
});

test('the worker is served as uncached JavaScript', async ({ request }) => {
	const response = await request.get('/service-worker.js');
	expect(response.status()).toBe(200);
	expect(response.headers()['content-type']).toMatch(/javascript/);
	expect(response.headers()['cache-control'] ?? '').not.toMatch(/max-age=[1-9]|immutable/);
});
