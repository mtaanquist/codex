// The service worker's rules (src/service-worker/index.ts), kept here so they
// can be tested outside a worker. Only the built code and static files are
// cached: pages and API answers are never stored, since they can hold one
// account's data and a browser can be shared.

const PREFIX = 'codex-shell-';

// The page shown for a page load that fails for want of a connection. A static
// file, so it holds nothing of anyone's. A later app shell that can show pages
// from data kept on the device replaces this one address.
export const OFFLINE_PAGE = 'offline.html';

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
