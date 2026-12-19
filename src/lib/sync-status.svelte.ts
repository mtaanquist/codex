import { heldLocks } from './local-copies';
import {
	idbOutbox,
	notices,
	openedOnly,
	replayNow,
	waiting,
	type Notice,
	type ReplayResult
} from './outbox';

// The one plain indicator of what this device still holds for the server
// (SyncStatus.svelte in the app bar): changes waiting, notices about changes
// made offline that did not go as asked, and whether the session ended.
export const syncStatus = $state({
	scenes: 0,
	other: 0,
	// Notes and entries whose text is sent once they are opened again.
	notes: 0,
	entries: 0,
	notices: [] as Notice[],
	online: true,
	signedOut: false,
	wrongAccount: false,
	// Something waiting just went out.
	justSaved: false
});

let savedTimer: ReturnType<typeof setTimeout> | undefined;

/** Counts again what waits on this device for account. */
export async function refreshSyncStatus(account: string): Promise<void> {
	try {
		const [queued, copies, list, opened] = await Promise.all([
			idbOutbox.ops(account),
			idbOutbox.copies(account),
			notices(account),
			heldLocks().then((live) => openedOnly(account, live))
		]);
		Object.assign(syncStatus, waiting(queued, copies, opened), { notices: list });
	} catch {
		// No device database (a private window): nothing is kept, nothing waits.
	}
	syncStatus.online = globalThis.navigator?.onLine !== false;
}

/** Sends what waits, then counts again; sent: whether anything went out. */
export async function replayAndRefresh(
	account: string
): Promise<{ result: ReplayResult; sent: boolean }> {
	await refreshSyncStatus(account);
	const before = syncStatus.scenes + syncStatus.other;
	const result = await replayNow(account).catch(() => 'offline' as const);
	syncStatus.signedOut = result === 'signed-out';
	syncStatus.wrongAccount = result === 'wrong-account';
	await refreshSyncStatus(account);
	if (result === 'done' && before > 0 && syncStatus.scenes + syncStatus.other === 0) {
		syncStatus.justSaved = true;
		clearTimeout(savedTimer);
		savedTimer = setTimeout(() => (syncStatus.justSaved = false), 5000);
	}
	return { result, sent: syncStatus.scenes + syncStatus.other < before };
}
