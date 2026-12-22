// Removes the service worker Codex 5.x registers here, for an install rolled
// back to 4.4.x (#2707). The browser's update check for the 5.x worker fetches
// this file and installs it in that worker's place. It deletes the caches 5.x
// made (only those, in case the origin is shared) and unregisters. IndexedDB
// and other storage are left alone: a writer's unsent text from 5.x waits
// there for 5.x again. Open pages
// are not reloaded, so nothing typed in them is lost; with no fetch handler,
// their requests go straight to the network from now on.
self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((names) =>
				Promise.all(
					names
						.filter((name) => name.startsWith('codex-shell-') || name === 'codex-app-shell')
						.map((name) => caches.delete(name))
				)
			)
			.then(() => self.registration.unregister())
	);
});
