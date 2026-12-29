import { browser } from '$app/env';

// What the desktop app offers its pages (desktop/start-preload.cjs). It answers
// for the page it opened itself, not for other sites, and keeps what is about
// the library on this computer from the pages of a server.
type DesktopApp = {
	run: (command: string) => Promise<void>;
	/** zoom in percent; backupFolder null when none is chosen. */
	settings: () => Promise<{ zoom: number; backupFolder: string | null }>;
	setZoom: (percent: number) => Promise<void>;
};

declare global {
	interface Window {
		codexApp?: DesktopApp;
	}
}

/** The desktop app this page is open in, if any. */
export const desktopApp = () => (browser ? window.codexApp : undefined);

export const BACK_UP = { command: 'back-up', label: 'Back up now' };
export const BACKUP_FOLDER = { command: 'backup-folder', label: 'Choose the backup folder' };
export const LIBRARY_FOLDER = { command: 'library-folder', label: 'Show the library folder' };
export const CHANGE_PLACE = {
	command: 'change-place',
	label: 'Change where your library is stored'
};
export const QUIT = { command: 'quit', label: 'Quit' };

/** Everything the app can do, for the command palette. */
export const appCommands = (local: boolean) => [
	CHANGE_PLACE,
	...(local ? [BACK_UP, BACKUP_FOLDER, LIBRARY_FOLDER] : []),
	{ command: 'zoom-in', label: 'Zoom in' },
	{ command: 'zoom-out', label: 'Zoom out' },
	{ command: 'zoom-reset', label: 'Actual size' },
	{ command: 'full-screen', label: 'Full screen' },
	QUIT
];
