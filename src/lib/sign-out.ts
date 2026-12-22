import { resolve } from '$app/paths';
import { page } from '$app/state';
import { askConfirm, type ConfirmOptions } from './confirm.svelte';
import { flushOpenEditors } from './autosave';
import { dropAllDraftForms } from './draft-forms';
import {
	AGREED_FIELD,
	AGREED_FOR_ANOTHER,
	agreeToRelease,
	releaseWiped,
	keepFor,
	openLocalDb,
	releases,
	storeReleases
} from './local-copies';
import { dropAppShell, syncLock, whileSyncYields, wipeAccount } from './offline-copy';
import {
	ENTRY_WORDS,
	idbOutbox,
	inWords,
	NOTE_WORDS,
	notices,
	openedOnly,
	replayNow,
	sessionFor,
	waiting
} from './outbox';

// Forms already through the check, submitted again.
const checked = new WeakSet<HTMLFormElement>();
// Forms whose check is running: a second click does not start another.
const leaving = new WeakSet<HTMLFormElement>();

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
 * anything is still only here, asks before it goes; then signs out. Everything
 * the account keeps in the browser goes once the server has signed it out (the
 * next page load, checkDeviceData), so a refused sign-out removes nothing. */
export const signOutSubmit = leaveSubmit();

/** The account deletion form's onsubmit: asked first (confirm), then the same
 * as signing out: the device is wiped once the deletion lands, so a refused
 * password removes nothing. */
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
	if (leaving.has(form)) return;
	leaving.add(form);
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
		const whose = account
			? await sessionFor(account, AbortSignal.timeout(REACH_TIMEOUT_MS), page.data.user?.sessionId)
			: null;
		// Signed in again since (another tab, as the prompt below advises): the
		// session this page would name may be purged, so the page loads afresh
		// first, its editors' text saved (or kept on the device) before it goes.
		if (whose === 'renewed') {
			await within(flushOpenEditors(), SEND_TIMEOUT_MS);
			window.location.reload();
			return;
		}
		// A tab still showing an account another one replaced in this browser:
		// nothing of this page's account is counted, sent or removed.
		if (whose === 'elsewhere') {
			await askConfirm({
				title: 'Another account is signed in',
				body: AGREED_FOR_ANOTHER,
				confirmLabel: 'OK'
			});
			return;
		}
		const session = page.data.user?.sessionId;
		if (account && !(await mayDropDeviceCopy(account, session, words))) return;
		// Names the session whose agreement was just recorded: the server says it
		// ended (SIGNED_OUT_COOKIE) only for that one, never for a sign-out that
		// skipped this check and an older agreement left on the device.
		const field = form.elements?.namedItem(AGREED_FIELD) as HTMLInputElement | null;
		if (field && account && session && typeof indexedDB !== 'undefined') field.value = session;
		// The tab's brief forms go once the server carried it out (checkReleases):
		// a refused one keeps them. That needs the agreement recorded; without one,
		// they go now.
		const recorded = releases().some(
			(release) => release.account === account && release.session === session
		);
		if (!recorded) dropAllDraftForms(account ?? 'none');
		checked.add(form);
		form.requestSubmit(submitter);
	})().finally(() => leaving.delete(form));
}

async function mayDropDeviceCopy(
	account: string,
	session: string | undefined,
	words: Words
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
			// This tab's own fill stops after its page, so a long first fill does not hold the lock.
			const sending = whileSyncYields(() =>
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
			// Another account signed in since the check in leave: stop there too.
			if (sent === 'wrong-account') {
				await askConfirm({
					title: 'Another account is signed in',
					body: AGREED_FOR_ANOTHER,
					confirmLabel: 'OK'
				});
				return false;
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
						: sent === 'outdated'
							? 'Codex was updated, so this page cannot send them. To keep them, cancel and reload this page to send them first, or copy your text first.'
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
		// Recorded before the request: once the server carried it out, no tab
		// keeps copies for the account, and every page load removes its data. Not
		// before: a sign-out or deletion the server refuses (a stale page of an
		// account replaced in this browser, a wrong password) removes nothing.
		const recorded = agreeToRelease(account, session);
		// The shell holds the account: without it, a failed load lands on the
		// static offline page rather than the account's library.
		await dropAppShell().catch(() => {});
		// shortcut: a device that cannot record it (storage blocked) removes it
		// now, before the server answers; record it elsewhere (a cookie) if that is reported.
		if (recorded) return true;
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
			body: `Your stories and any changes not yet sent may still be stored in this browser, and removing them may still finish later, even if you cancel. Copy any text you need first. If you ${words.anyway}, changes not yet sent are removed from this device; to be sure everything goes, also clear this site’s data in the browser’s settings.`,
			confirmLabel: words.goAnyway,
			danger: true
		});
		// Staying signed in: nothing is released. Going on: recorded here too (a
		// failure before the count skipped it), so the next page load wipes again.
		agreeToRelease(account, session, anyway);
		return anyway;
	}
	return true;
}

let lastCheck: { key: string; done: Promise<void>; stop: AbortController } | null = null;

/** Each page load, and each change of who is signed in on it (the layout; the
 * provider sign-out page waits on it): removes the device data of every
 * account released on this device (see agreeToRelease) but the one signed in
 * now, in the time sign-out gives its own wipe, and tells the writer when it
 * could not. */
export function checkDeviceData(signedIn: string | false, session?: string): Promise<void> {
	const key = JSON.stringify([signedIn, session]);
	if (lastCheck?.key === key) return lastCheck.done;
	// Someone signed in on this page: a wipe still waiting for the sync lock
	// stops, and what they write stays unless this check removes it again.
	lastCheck?.stop.abort();
	const stop = new AbortController();
	lastCheck = { key, stop, done: checkReleases(signedIn, session, stop) };
	return lastCheck.done;
}

async function checkReleases(
	signedIn: string | false,
	session: string | undefined,
	stop: AbortController
) {
	let list = releases();
	storeReleases(list);
	// Signed in again since: the account's data is its own, first of all.
	if (list.some((release) => release.account === signedIn && release.session !== session)) {
		keepFor(signedIn as string);
		list = list.filter((release) => release.account !== signedIn);
	}
	// Each tab's brief forms of an account go once its sign-out or deletion
	// landed, in whichever tab loads; another account's stay.
	for (const release of list) if (release.ended) dropAllDraftForms(release.account);
	for (const release of list) {
		// Not carried out (yet): the request is on its way, failed, or never went.
		if (!release.ended) continue;
		if (release.account !== signedIn) {
			if (!(await wipe(release.account, stop))) return;
			releaseWiped(release.account);
			continue;
		}
		// This page holds the session that ended: the app shell a device kept,
		// or a page rendered before the sign-out landed.
		await dropAppShell().catch(() => {});
		if (await wipe(release.account, stop)) window.location.reload();
		return;
	}
}

/** Removes everything the account keeps on this device, in the time sign-out
 * gives its own wipe, and tells the writer when it could not. ifReleased: only
 * while the account's release still stands (see wipeAccount). */
export async function wipe(
	account: string,
	stop: AbortController,
	ifReleased = true
): Promise<boolean> {
	const wiping = wipeAccount(account, stop.signal, ifReleased).then(() => true);
	const wiped = await within(wiping, STOP_TIMEOUT_MS).catch(() => false);
	// Stopped because someone signed in on this page: the next check decides.
	if (wiped || stop.signal.aborted) return wiped === true;
	stop.abort();
	wiping.catch(() => {});
	await askConfirm({
		title: 'Could not remove your data from this device',
		body: 'Your stories and any changes not yet sent may still be stored in this browser. To remove them, clear this site’s data in the browser’s settings.',
		confirmLabel: 'OK'
	});
	return false;
}
