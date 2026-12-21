// The service worker's rules (src/service-worker/index.ts), kept here so they
// can be tested outside a worker. Only the built code and static files are
// cached: pages and API answers are never stored, since they can hold one
// account's data and a browser can be shared.

const PREFIX = 'codex-shell-';

// The page shown for a page load that fails for want of a connection: the
// app shell (the /offline-app route, which shows the library and stories from the
// copy kept on the device), else this static file, which holds nothing of
// anyone's. The shell is the signed-in writer's page, so it is not one of the
// worker's caches: the page keeps it in APP_SHELL_CACHE while signed in on a
// computer that is not shared, and signing out deletes it.
export const OFFLINE_PAGE = 'offline.html';
export const APP_SHELL = 'offline-app';
export const APP_SHELL_CACHE = 'codex-app-shell';

// One cache per build, so a new version never mixes with the old one's files.
export function shellCacheName(version: string): string {
	return PREFIX + version;
}

// Earlier builds' caches, to delete once this build has taken over. Caches the
// worker did not make are left alone.
export function oldShellCaches(names: string[], current: string): string[] {
	return names.filter((name) => name.startsWith(PREFIX) && name !== current);
}

// Where each built file and static file is served. Their paths are relative to
// the base path, which is the worker's scope: SvelteKit registers it there.
export function precachePaths(scope: string, files: { path: string }[]): string[] {
	return files.map(({ path }) => new URL(path.replace(/^\//, ''), scope).pathname);
}

export type Handling = 'cached' | 'page' | 'network';

// cached: a built or static file, served from the cache. page: a page load,
// from the network, with the offline page when there is no connection.
// network: everything else, untouched by the worker.
export function handling(
	request: { method: string; mode: string; url: string },
	origin: string,
	precached: Set<string>
): Handling {
	if (request.method !== 'GET') return 'network';
	const url = new URL(request.url);
	if (url.origin !== origin) return 'network';
	if (request.mode === 'navigate') return 'page';
	// Built files carry their hash in the name, so the query is never needed.
	return precached.has(url.pathname) ? 'cached' : 'network';
}

// A proxy's or gateway's answer that the app is down (the bundled Caddy gives
// 502): a page load falls back as with no connection. The app's own pages,
// error pages too, carry X-Codex-App (hooks.server.ts), a header no proxy adds;
// without that check an app 503 would bounce between the page and the offline app.
export function gatewayDown(response: { status: number; headers: Headers }): boolean {
	return [502, 503, 504].includes(response.status) && !response.headers.has('x-codex-app');
}

// Where a page load that found no connection goes: the app shell, with the
// address asked for, which it opens from the copy on the device if it can.
export function shellAddress(shell: string, asked: URL): string {
	return `${shell}?from=${encodeURIComponent(asked.pathname + asked.search)}`;
}
