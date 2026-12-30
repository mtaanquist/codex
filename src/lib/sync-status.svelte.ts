import { heldLocks, lockName, openTargets, type LocalCopy } from './local-copies';
import {
	idbOutbox,
	notices,
	recordTargets,
	replayNow,
	unparkedHere,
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
	// Notes and entries with fields kept here, held versions too.
	notes: 0,
	entries: 0,
	// Of all these, those no open editor sends itself, not held versions nor
	// parked copies: what the next send takes, shown while online.
	unsent: 0,
	// Everything that goes out on its own, open editors' too (not held note or
	// entry versions nor parked copies, which wait for their editor; scenes have
	// no held versions): what "All changes saved" waits on.
	pending: 0,
	notices: [] as Notice[],
	// One of the kept notes or entries is open in this tab.
	openHere: false,
	online: true,
	signedOut: false,
	wrongAccount: false,
	// How many sends since this page loaded took something: an editor opened
	// around one may have read its text before it.
	sends: 0,
	// Something waiting just went out.
	justSaved: false
});

let savedTimer: ReturnType<typeof setTimeout> | undefined;

/** Counts again what waits on this device for account. */
export async function refreshSyncStatus(account: string): Promise<void> {
	try {
		const [queued, copies, list, live, sendable] = await Promise.all([
			idbOutbox.ops(account),
			idbOutbox.copies(account),
			notices(account),
			heldLocks(),
			idbOutbox.records(account)
		]);
		const records = await recordTargets(account, live);
		// As replayNow skips them: an editor's own copy, or one an editor puts back.
		const left = <T extends LocalCopy>(list: T[]) =>
			list.filter(
				(copy) =>
					!live.has(lockName(copy.source, copy.target)) &&
					!live.has(copy.target) &&
					!openTargets.includes(copy.target)
			);
		const sends = waiting(
			queued,
			left(copies),
			left(sendable.filter((copy) => !copy.parked && !unparkedHere(copy))).map(
				(copy) => copy.target
			)
		);
		Object.assign(syncStatus, waiting(queued, copies, records), {
			notices: list,
			openHere: records.some((target) => openTargets.includes(target)),
			unsent: sends.scenes + sends.other + sends.notes + sends.entries,
			pending: ((all) => all.scenes + all.other + all.notes + all.entries)(
				waiting(
					queued,
					copies,
					sendable.filter((copy) => !copy.parked && !unparkedHere(copy)).map((copy) => copy.target)
				)
			)
		});
	} catch {
		// No device database (a private window): nothing is kept, nothing waits.
	}
	syncStatus.online = globalThis.navigator?.onLine !== false;
}

type Replayed = { result: ReplayResult; sent: boolean };
let last: Promise<unknown> = Promise.resolve();

/** Sends what waits, then counts again; sent: whether anything went out. One at
 * a time in this tab, also where there are no Web Locks to see to it. */
export function replayAndRefresh(account: string): Promise<Replayed> {
	const next = last.then(() => replayOnce(account));
	last = next.catch(() => {});
	return next;
}
async function replayOnce(account: string): Promise<Replayed> {
	await refreshSyncStatus(account);
	const before = syncStatus.pending;
	// Everything kept, parked copies too: parking one leaves it, and only a
	// send that went makes this smaller.
	const held = () => syncStatus.scenes + syncStatus.other + syncStatus.notes + syncStatus.entries;
	const heldBefore = held();
	const result = await replayNow(account).catch(() => 'offline' as const);
	syncStatus.signedOut = result === 'signed-out';
	syncStatus.wrongAccount = result === 'wrong-account';
	await refreshSyncStatus(account);
	if (result === 'done' && before > 0 && syncStatus.pending === 0) {
		syncStatus.justSaved = true;
		clearTimeout(savedTimer);
		savedTimer = setTimeout(() => (syncStatus.justSaved = false), 5000);
	}
	const sent = held() < heldBefore;
	if (sent) syncStatus.sends++;
	return { result, sent };
}
