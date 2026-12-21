import { resolve } from '$app/paths';
import { page } from '$app/state';
import { askConfirm } from './confirm.svelte';
import { dropAllDraftForms } from './draft-forms';
import { openLocalDb, stopKeeping } from './local-copies';
import { dropAppShell, syncLock, wipeAccount } from './offline-copy';
import {
	ENTRY_WORDS,
	idbOutbox,
	inWords,
	NOTE_WORDS,
	notices,
	openedOnly,
	replayNow,
	waiting
} from './outbox';

// Forms already through the check, submitted again.
const checked = new WeakSet<HTMLFormElement>();

// How long the reachability check and the last send may take; past that the
// writer is told, rather than the sign-out hanging without a word.
export const REACH_TIMEOUT_MS = 10_000;
export const SEND_TIMEOUT_MS = 30_000;

const within = <T>(work: Promise<T>, ms: number): Promise<T | undefined> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<undefined>(
		(resolve) => (timer = setTimeout(() => resolve(undefined), ms))
	);
	return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

/** The sign-out forms' onsubmit: sends what waits on this device first; if
 * anything is still only here, asks before it goes; then removes everything
 * this account keeps in the browser and signs out. */
export function signOutSubmit(event: SubmitEvent): void {
	const form = event.target as HTMLFormElement;
	if (checked.has(form)) {
		checked.delete(form);
		return;
	}
	event.preventDefault();
	const submitter = event.submitter as HTMLButtonElement | null;
	void (async () => {
		const account = page.data.user?.id;
		// The sign-out itself needs the server: without it the session stays,
		// and wiping the device (and stopping every tab keeping) would leave
		// tabs signed in that keep nothing.
		const reachable = await fetch(resolve('/healthz'), {
			cache: 'no-store',
			signal: AbortSignal.timeout(REACH_TIMEOUT_MS)
		}).then(
			(response) => response.ok,
			() => false
		);
		if (!reachable) {
			await askConfirm({
				title: 'Signing out needs a connection',
				body: 'Codex cannot reach its server, so you are still signed in, and your changes stay on this device. Try again once you are online.',
				confirmLabel: 'OK'
			});
			return;
		}
		if (account && !(await mayDropDeviceCopy(account))) return;
		dropAllDraftForms();
		checked.add(form);
		form.requestSubmit(submitter);
	})();
}

async function mayDropDeviceCopy(account: string): Promise<boolean> {
	// No device database (some private windows): nothing is kept here. One that
	// fails to open (another tab blocks it) may hold text, so it is asked about below.
	if (typeof indexedDB === 'undefined') return true;
	try {
		await openLocalDb();
		let sent: string | undefined;
		if (navigator.onLine) {
			// In the lock the tabs' syncs take, so no other tab sends the same ops at once.
			// Not sent in time (a stuck lock or a stalled request): what still waits
			// is counted below, and the writer asked before it goes.
			const replay = () => replayNow(account);
			const locks = navigator.locks;
			const signal = AbortSignal.timeout(SEND_TIMEOUT_MS);
			sent = await within(
				(locks ? locks.request(syncLock(account), { signal }, replay) : replay()).catch(
					() => undefined
				),
				SEND_TIMEOUT_MS
			);
		}
		const [queued, copies, kept, opened] = await Promise.all([
			idbOutbox.ops(account),
			idbOutbox.copies(account),
			notices(account),
			openedOnly(account)
		]);
		const { scenes, other, notes, entries } = waiting(queued, copies, opened);
		// Every kind the wipe removes, named: scenes, notes, entries, the rest.
		const what = inWords([
			[scenes, 'scene', 'scenes'],
			[notes, ...NOTE_WORDS],
			[entries, ...ENTRY_WORDS],
			[other + kept.filter((notice) => notice.text).length, 'other change', 'other changes']
		]);
		if (what) {
			const ok = await askConfirm({
				title: 'Sign out and remove changes from this device?',
				body: `${what}: changes only on this device. Signing out removes them. ${
					sent === 'signed-out'
						? 'Your session has already ended, so they could not be sent. To keep them, cancel, sign in again in another tab and come back here, or copy your text first.'
						: 'To keep them, connect to the internet and open what you changed until it is saved, or copy your text first.'
				}`,
				confirmLabel: 'Sign out and remove them',
				danger: true
			});
			if (!ok) return false;
		}
		stopKeeping(account);
		await dropAppShell().catch(() => {});
		await wipeAccount(account);
	} catch {
		const anyway = await askConfirm({
			title: 'Could not remove your data from this device',
			body: 'Your stories and any changes not yet sent may still be stored in this browser. Try again, or sign out anyway and clear this site’s data in the browser’s settings.',
			confirmLabel: 'Sign out anyway',
			danger: true
		});
		// Staying signed in: the editors keep their unsaved text again.
		if (!anyway) stopKeeping(false);
		return anyway;
	}
	return true;
}
