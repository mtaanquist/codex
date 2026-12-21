import { self } from '$app/service-worker';
import { assets, immutable } from '$app/manifest';
import { version } from '$app/env';
import {
	APP_SHELL,
	APP_SHELL_CACHE,
	gatewayDown,
	handling,
	shellAddress,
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
const [offlinePage, appShell] = precachePaths(self.registration.scope, [
	{ path: OFFLINE_PAGE },
	{ path: APP_SHELL }
]);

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
		// The server varies on Origin, which module scripts send and addAll did
		// not: a built file is the same whoever asks.
		event.respondWith(
			caches.match(request, { ignoreVary: true }).then((hit) => hit ?? fetch(request))
		);
	} else if (how === 'page') {
		// A failed connection or a gateway's "app down" falls back; the app's own
		// errors are shown as sent.
		event.respondWith(
			fetch(request).then(
				(response) => (gatewayDown(response) ? offline(request, response) : response),
				(error: unknown) => offline(request, error)
			)
		);
	}
});

// The app shell, at its own address (its links and built files are relative
// to it), told which page was asked for; else the static offline page.
// Without either, the gateway's answer as sent, or the connection error.
async function offline(request: Request, failed: unknown): Promise<Response> {
	const shell = await caches.match(appShell, { cacheName: APP_SHELL_CACHE, ignoreVary: true });
	const url = new URL(request.url);
	if (shell && url.pathname === appShell) return shell;
	if (shell) return Response.redirect(shellAddress(appShell, url), 302);
	const page = await caches.match(offlinePage);
	if (page) return page;
	return failed instanceof Response ? failed : Promise.reject(failed);
}
