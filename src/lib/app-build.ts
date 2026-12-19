import { version } from '$app/env';

// A page names the build it runs on its saves, so the server can refuse a save
// from code older than its own (412) and the page reloads, keeping its text.
export const APP_BUILD_HEADER = 'x-app-build';
export const appBuildHeaders = { [APP_BUILD_HEADER]: version };
