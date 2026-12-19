import { error } from '@sveltejs/kit';
import { version } from '$app/env';
import { APP_BUILD_HEADER } from '#lib/app-build';

// Refuses a save sent by a page built before this server's build (#2664), with
// a status of its own: the page reloads and keeps its text, instead of saving
// in a shape the server may now read differently. A request that names no
// build (MCP, scripts) is not from a page and goes through.
export function refuseOutdatedApp(request: Request): void {
	const build = request.headers.get(APP_BUILD_HEADER);
	if (build !== null && build !== version) {
		error(412, 'Codex has been updated. Reload the page to keep saving.');
	}
}
