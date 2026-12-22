import { heldLocks, lockName, openTargets } from './local-copies';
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
	// Of scenes and other, those no open editor sends itself: what the next
	// send takes, shown while online.
	unsent: 0,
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
		const [queued, copies, list, live] = await Promise.all([
			idbOutbox.ops(account),
			idbOutbox.copies(account),
			notices(account),
			heldLocks()
		]);
		const opened = await openedOnly(account, live);
		const left = copies.filter(
			// As replayNow skips them: an editor's own copy, or one an editor puts back.
			(copy) =>
				!live.has(lockName(copy.source, copy.target)) &&
				!live.has(copy.target) &&
				!openTargets.includes(copy.target)
		);
		const sends = waiting(queued, left);
		Object.assign(syncStatus, waiting(queued, copies, opened), {
			notices: list,
			unsent: sends.scenes + sends.other
		});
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
