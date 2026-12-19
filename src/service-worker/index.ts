import { self } from '$app/service-worker';
import { assets, immutable } from '$app/manifest';
import { version } from '$app/env';
import {
	handling,
	OFFLINE_PAGE,
	oldShellCaches,
	precachePaths,
	shellCacheName
} from '#lib/offline-shell';

// Keeps the built code and static files (offline.html among them) so the app
// opens with no connection. Pages and API answers are never cached; see
// src/lib/offline-shell.ts.
const CACHE = shellCacheName(version);
const PRECACHED = precachePaths(self.registration.scope, [...immutable, ...assets]);
const precached = new Set(PRECACHED);
const [offlinePage] = precachePaths(self.registration.scope, [{ path: OFFLINE_PAGE }]);

self.addEventListener('install', (event) => {
	// A new build takes over at once: open pages learn of it through SvelteKit's
	// version check (UpdatePrompt.svelte) and are asked to reload.
	event.waitUntil(
		caches
			.open(CACHE)
			.then((cache) => cache.addAll(PRECACHED))
			.then(() => self.skipWaiting())
	);
});

self.addEventListener('activate', (event) => {
	// shortcut: an open tab of the old build loses its cached lazy chunks here, so it
	// cannot load them offline until reloaded; keep old caches until no client uses them if that bites.
	event.waitUntil(
		caches
			.keys()
			.then((names) => Promise.all(oldShellCaches(names, CACHE).map((name) => caches.delete(name))))
			.then(() => self.clients.claim())
	);
});

self.addEventListener('fetch', (event) => {
	const request = event.request;
	const how = handling(request, self.location.origin, precached);
	if (how === 'cached') {
		event.respondWith(caches.match(request).then((hit) => hit ?? fetch(request)));
	} else if (how === 'page') {
		// Only a failed connection falls back; a server error is shown as sent.
		event.respondWith(
			fetch(request).catch(
				async (error: unknown) => (await caches.match(offlinePage)) ?? Promise.reject(error)
			)
		);
	}
});
