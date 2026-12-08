// Whether the "On this page" links nested under a settings sidebar item are
// shown. One choice for every settings page, remembered in this browser.
// Open on the server and until the sidebar reads storage after mounting, so
// the first render matches the server's.
const KEY = 'codex-settings-contents';

export const settingsContents = $state<{ open: boolean }>({ open: true });

export function syncSettingsContents() {
	try {
		settingsContents.open = localStorage.getItem(KEY) !== 'closed';
	} catch {
		// Storage can be blocked; the links stay open then.
	}
}

export function setSettingsContentsOpen(open: boolean) {
	settingsContents.open = open;
	try {
		if (open) localStorage.removeItem(KEY);
		else localStorage.setItem(KEY, 'closed');
	} catch {
		// Nothing to remember it in.
	}
}
