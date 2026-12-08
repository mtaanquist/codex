// Whether the "On this page" links nested under a settings sidebar item are
// shown. One choice for every settings page, remembered in this browser.
// Open on the server and until the sidebar reads storage after mounting, so
// the first render matches the server's; until then the app.html pre-paint
// script hides a closed list through html[data-settings-contents].
export const SETTINGS_CONTENTS_KEY = 'codex-settings-contents';

export const settingsContents = $state<{ open: boolean }>({ open: true });

export function syncSettingsContents() {
	try {
		settingsContents.open = localStorage.getItem(SETTINGS_CONTENTS_KEY) !== 'closed';
	} catch {
		// Storage can be blocked; the links stay open then.
	}
}

export function setSettingsContentsOpen(open: boolean) {
	settingsContents.open = open;
	if (open) delete document.documentElement.dataset.settingsContents;
	else document.documentElement.dataset.settingsContents = 'closed';
	try {
		if (open) localStorage.removeItem(SETTINGS_CONTENTS_KEY);
		else localStorage.setItem(SETTINGS_CONTENTS_KEY, 'closed');
	} catch {
		// Nothing to remember it in.
	}
}
