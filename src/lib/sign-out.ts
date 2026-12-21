import { resolve } from '$app/paths';
import { page } from '$app/state';
import { askConfirm, type ConfirmOptions } from './confirm.svelte';
import { flushOpenEditors } from './autosave';
import { dropAllDraftForms } from './draft-forms';
import { replaceState } from '$app/navigation';
import { untrack } from 'svelte';
import { LANDING_PARAM, openLocalDb, signOutLanded, stopKeeping } from './local-copies';
import { dropAppShell, syncLock, wipeAccount } from './offline-copy';
import {
	ENTRY_WORDS,
	idbOutbox,
	inWords,
	newId,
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
const REACH_TIMEOUT_MS = 10_000;
export const SEND_TIMEOUT_MS = 30_000;
// How long a send stopped at its timeout may take to end, and the wipe may take.
export const STOP_TIMEOUT_MS = 5000;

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
export const signOutSubmit = leaveSubmit();

/** The account deletion form's onsubmit: asked first (confirm), then the same
 * as signing out, except the device is wiped only once the deletion lands (the
 * sign-in page, signOutLanded), so a refused password removes nothing. */
export const deleteAccountSubmit = (confirm: ConfirmOptions) => leaveSubmit(confirm);

// The words of each way out.
const WORDS = {
	signOut: {
		offline: 'Signing out needs a connection',
		stays: 'you are still signed in',
		ask: 'Sign out and remove changes from this device?',
		removes: 'Signing out removes them.',
		go: 'Sign out and remove them',
		anyway: 'sign out anyway',
		goAnyway: 'Sign out anyway'
	},
	deleteAccount: {
		offline: 'Deleting your account needs a connection',
		stays: 'your account is not deleted',
		ask: 'Delete your account and remove changes from this device?',
		removes: 'Deleting your account removes them.',
		go: 'Delete and remove them',
		anyway: 'delete your account anyway',
		goAnyway: 'Delete anyway'
	}
};
type Words = (typeof WORDS)['signOut'];

function leaveSubmit(confirm?: ConfirmOptions) {
	return (event: SubmitEvent) => leave(event, confirm);
}

function leave(event: SubmitEvent, confirm?: ConfirmOptions): void {
	const form = event.target as HTMLFormElement;
	if (checked.has(form)) {
		checked.delete(form);
		return;
	}
	event.preventDefault();
	const submitter = event.submitter as HTMLButtonElement | null;
	void (async () => {
		if (confirm && !(await askConfirm(confirm))) return;
		const words = confirm ? WORDS.deleteAccount : WORDS.signOut;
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
				title: words.offline,
				body: `Codex cannot reach its server, so ${words.stays}, and your changes stay on this device. Try again once you are online.`,
				confirmLabel: 'OK'
			});
			return;
		}
		// Sent with the form: the page it lands on in this tab wipes the device again.
		const token = newId();
		if (account && !(await mayDropDeviceCopy(account, words, !confirm, token))) return;
		const field = form.elements?.namedItem(LANDING_PARAM) as HTMLInputElement | null;
		if (field) field.value = token;
		dropAllDraftForms();
		checked.add(form);
		form.requestSubmit(submitter);
	})();
}

async function mayDropDeviceCopy(
	account: string,
	words: Words,
	wipeNow: boolean,
	token: string
): Promise<boolean> {
	// No device database (some private windows): nothing is kept here. One that
	// fails to open (another tab blocks it) may hold text, so it is asked about below.
	if (typeof indexedDB === 'undefined') return true;
	try {
		await openLocalDb();
		// This page's editors first: a last edit still in its pause, or a save on
		// its way, is then either on the server or counted below.
		await within(flushOpenEditors(), SEND_TIMEOUT_MS);
		let sent: string | undefined;
		let late = false;
		if (navigator.onLine) {
			// In the lock the tabs' syncs take, so no other tab sends the same ops at once.
			// Not sent in time (a stuck lock or a stalled request): what still waits
			// is counted below, and the writer asked before it goes.
			const stop = new AbortController();
			const replay = () => replayNow(account, stop.signal);
			const locks = navigator.locks;
			let ended = false;
			const sending = (
				locks ? locks.request(syncLock(account), { signal: stop.signal }, replay) : replay()
			)
				.catch(() => undefined)
				.finally(() => (ended = true));
			sent = await within(sending, SEND_TIMEOUT_MS);
			if (!ended) {
				late = true;
				// Stopped, and ended before anything is counted or wiped: a late
				// answer must not write a notice or a scene back after the wipe.
				stop.abort();
				await within(sending, STOP_TIMEOUT_MS);
				if (!ended) throw new Error('the last send did not stop');
			}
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
				title: words.ask,
				body: `${what}: changes only on this device. ${words.removes} ${
					sent === 'signed-out'
						? 'Your session has already ended, so they could not be sent. To keep them, cancel, sign in again in another tab and come back here, or copy your text first.'
						: late
							? 'Sending them took too long. To keep them, cancel and try again in a moment, or copy your text first.'
							: navigator.onLine
								? 'They have not reached the server yet. To keep them, cancel, open what you changed and wait until it is saved, or copy your text first.'
								: 'To keep them, connect to the internet and open what you changed until it is saved, or copy your text first.'
				}`,
				confirmLabel: words.go,
				danger: true
			});
			if (!ok) return false;
		}
		stopKeeping(account, token, page.data.user?.sessionId);
		if (!wipeNow) return true;
		await dropAppShell().catch(() => {});
		// A wipe that never ends (another tab blocks the database, or holds the
		// sync lock) is a failed one, and one still waiting for the lock stops:
		// a writer who stays keeps what they type next.
		const stopWipe = new AbortController();
		const wiping = wipeAccount(account, stopWipe.signal).then(() => true);
		if (!(await within(wiping, STOP_TIMEOUT_MS))) {
			stopWipe.abort();
			wiping.catch(() => {});
			throw new Error('the device data was not removed in time');
		}
	} catch {
		const anyway = await askConfirm({
			title: 'Could not remove your data from this device',
			body: `Your stories and any changes not yet sent may still be stored in this browser. If you ${words.anyway}, changes not yet sent are removed from this device and are lost, and Codex tries again to remove the rest on the next page; to be sure, also clear this site’s data in the browser’s settings. To keep your changes, cancel and try again.`,
			confirmLabel: words.goAnyway,
			danger: true
		});
		// Staying signed in: the editors keep their unsaved text again. Going on:
		// armed here too (a failure before the count skipped it), so the landing
		// page wipes again and the other tabs stop keeping.
		stopKeeping(anyway && account, token, page.data.user?.sessionId);
		return anyway;
	}
	return true;
}

let landing: Promise<void> | null = null;
const stopLanding = new AbortController();

/** Once per page load (the layout and the provider sign-out page both wait on
 * it): on the page this tab's sign-out or account deletion landed on, wipes
 * the account's device data again, in the time sign-out gives its own wipe,
 * and tells the writer when it could not. */
export function landAfterSignOut(signedIn: string | false, session?: string): Promise<void> {
	landing ??= (async () => {
		const url = new URL(location.href);
		const token = url.searchParams.get(LANDING_PARAM);
		const account = signOutLanded(signedIn, token, session);
		if (token !== null) {
			url.searchParams.delete(LANDING_PARAM);
			// Untracked: a caller's effect must not re-run when the address changes.
			const state = untrack(() => page.state);
			// The router may not be up yet: the address then keeps a used-up token.
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- the page's own address
			replaceState(url, state).catch(() => {});
		}
		if (!account) return;
		const wiping = wipeAccount(account, stopLanding.signal).then(() => true);
		const wiped = await within(wiping, STOP_TIMEOUT_MS).catch(() => false);
		// Stopped because someone signed in on this page: what they write stays.
		if (wiped || stopLanding.signal.aborted) return;
		stopLanding.abort();
		wiping.catch(() => {});
		await askConfirm({
			title: 'Could not remove your data from this device',
			body: 'Your stories and any changes not yet sent may still be stored in this browser. To remove them, clear this site’s data in the browser’s settings.',
			confirmLabel: 'OK'
		});
	})();
	return landing;
}

/** Someone signed in on the landing page: a wipe still waiting for the sync
 * lock must not remove what they write next. */
export const stopLandingWipe = () => stopLanding.abort();
