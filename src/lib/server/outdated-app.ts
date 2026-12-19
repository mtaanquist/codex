import { APP_OUTDATED_HEADER, SAVE_PROTOCOL, SAVE_PROTOCOL_HEADER } from '#lib/save-protocol';

// The refusal of a save sent by a page that speaks another save protocol
// (#2664), marked so the page tells it from other 412s: it keeps the text and
// reloads, instead of saving in a shape the server would read differently.
// A request that names no protocol (MCP, scripts) is not from a page: null.
export function outdatedApp(request: Request): Response | null {
	const sent = request.headers.get(SAVE_PROTOCOL_HEADER);
	if (sent === null || sent === String(SAVE_PROTOCOL)) return null;
	return Response.json(
		{ message: 'Codex has been updated. Reload the page to keep saving.' },
		{ status: 412, headers: { [APP_OUTDATED_HEADER]: '1' } }
	);
}
