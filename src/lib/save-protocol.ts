import { updated } from '$app/state';

// The shape of a save: what the scene save, the shared request helpers and the
// offline ops send, and what they get back. Bump SAVE_PROTOCOL only when that
// shape changes in a way an older page would get wrong; a deploy that leaves it
// alone keeps open pages saving. Pages send it on every save; the scene save
// and the offline ops refuse a different one with 412 and APP_OUTDATED_HEADER
// (other 412s mean something else). The note and entry saves refuse it too when
// it is sent, which only the outbox does (their editors do not): a bump for a
// change to their shape must make their editors send it. The page counts that save as not made yet, keeps the text
// and tries again, and asks SvelteKit to look for the new build, which shows
// the update prompt.
export const SAVE_PROTOCOL = 1;
export const SAVE_PROTOCOL_HEADER = 'x-save-protocol';
export const APP_OUTDATED_HEADER = 'x-app-outdated';
export const saveProtocolHeaders = { [SAVE_PROTOCOL_HEADER]: String(SAVE_PROTOCOL) };

/** Whether the server refused the request as sent by an outdated page; if so,
 * it also brings up the update prompt. */
export function outdatedApp(response: Response): boolean {
	if (response.status !== 412 || !response.headers.has(APP_OUTDATED_HEADER)) return false;
	void updated.check();
	return true;
}
