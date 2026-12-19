import { version } from '$app/env';
import { updated } from '$app/state';

// A page names the build it runs on its saves. The server refuses a save from
// a page of another build (412 with APP_OUTDATED_HEADER; other 412s mean
// something else): the page counts the save as not made yet, keeps the text
// and tries again, and asks SvelteKit to look for the new build, which shows
// the update prompt so the writer reloads.
export const APP_BUILD_HEADER = 'x-app-build';
export const APP_OUTDATED_HEADER = 'x-app-outdated';
export const appBuildHeaders = { [APP_BUILD_HEADER]: version };

/** Whether the server refused the request as sent by an outdated page; if so,
 * it also brings up the update prompt. */
export function outdatedApp(response: Response): boolean {
	if (response.status !== 412 || !response.headers.has(APP_OUTDATED_HEADER)) return false;
	void updated.check();
	return true;
}
