import { version } from '$app/env';
import { APP_BUILD_HEADER, APP_OUTDATED_HEADER } from '#lib/app-build';

// The refusal of a save sent by a page built before this server's build
// (#2664), marked so the page tells it from other 412s: it keeps the text and
// reloads, instead of saving in a shape the server may now read differently.
// A request that names no build (MCP, scripts) is not from a page: null.
export function outdatedApp(request: Request): Response | null {
	const build = request.headers.get(APP_BUILD_HEADER);
	if (build === null || build === version) return null;
	return Response.json(
		{ message: 'Codex has been updated. Reload the page to keep saving.' },
		{ status: 412, headers: { [APP_OUTDATED_HEADER]: '1' } }
	);
}
