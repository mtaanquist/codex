// "This is a shared computer", ticked on the sign-in page: the browser then
// keeps no offline copy of the writer's stories (#2053). Kept in the browser,
// not the account, so it holds for whichever way the writer signs in next
// (password, passkey, provider, emailed link) and stays ticked for the next
// person at that computer. The unsaved-text buffer (local-copies.ts) still runs.
const KEY = 'codex-shared-computer';

export function isSharedComputer(): boolean {
	try {
		return localStorage.getItem(KEY) === '1';
	} catch {
		// No storage (a locked-down profile): keep nothing.
		return true;
	}
}

export function setSharedComputer(shared: boolean): void {
	try {
		if (shared) localStorage.setItem(KEY, '1');
		else localStorage.removeItem(KEY);
	} catch {
		// No storage: isSharedComputer already answers true.
	}
}
