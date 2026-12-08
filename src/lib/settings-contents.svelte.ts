// Whether the "On this page" links nested under a settings sidebar item are
// shown. One choice for every settings page, remembered in this browser.
// Open on the server and until the sidebar reads storage after mounting, so
// the first render matches the server's; until then the app.html pre-paint
// script hides a closed list through html[data-settings-contents].
export const SETTINGS_CONTENTS_KEY = 'codex-settings-contents';

export const settingsContents = $state<{ open: boolean }>({ open: true });

// The pre-paint attribute hides the list in CSS, so it must follow the state
// or another tab's reopen would leave this tab's list hidden.
function applySettingsContents(open: boolean) {
	settingsContents.open = open;
	if (open) delete document.documentElement.dataset.settingsContents;
	else document.documentElement.dataset.settingsContents = 'closed';
}

export function syncSettingsContents() {
	try {
		applySettingsContents(localStorage.getItem(SETTINGS_CONTENTS_KEY) !== 'closed');
	} catch {
		// Storage can be blocked; the links stay open then.
	}
}

export function setSettingsContentsOpen(open: boolean) {
	applySettingsContents(open);
	try {
		if (open) localStorage.removeItem(SETTINGS_CONTENTS_KEY);
		else localStorage.setItem(SETTINGS_CONTENTS_KEY, 'closed');
	} catch {
		// Nothing to remember it in.
	}
}
