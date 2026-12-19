import { page } from '$app/state';
import { askConfirm } from './confirm.svelte';
import { dropAllDraftForms } from './draft-forms';
import { openLocalDb, stopKeeping } from './local-copies';
import { dropAppShell, wipeAccount } from './offline-copy';
import { idbOutbox, notices, replayNow, waiting } from './outbox';

// Forms already through the check, submitted again.
const checked = new WeakSet<HTMLFormElement>();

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
		if (account && !(await mayDropDeviceCopy(account))) return;
		dropAllDraftForms();
		checked.add(form);
		form.requestSubmit(submitter);
	})();
}

async function mayDropDeviceCopy(account: string): Promise<boolean> {
	try {
		await openLocalDb();
	} catch {
		return true; // No device database (a private window): nothing is kept here.
	}
	try {
		if (navigator.onLine) await replayNow(account).catch(() => {});
		const [queued, copies, kept] = await Promise.all([
			idbOutbox.ops(account),
			idbOutbox.copies(account),
			notices(account)
		]);
		const { scenes, other } = waiting(queued, copies);
		const words = other + kept.filter((notice) => notice.text).length;
		const n = scenes + words;
		if (n > 0) {
			const what =
				words === 0
					? `${scenes} scene${scenes === 1 ? ' has' : 's have'} changes that are`
					: `${n} change${n === 1 ? ' is' : 's are'}`;
			const ok = await askConfirm({
				title: 'Sign out and remove changes from this device?',
				body: `${what} only on this device. Signing out removes them. To keep them, connect to the internet and wait until they are sent, or copy your text first.`,
				confirmLabel: 'Sign out and remove them',
				danger: true
			});
			if (!ok) return false;
		}
		stopKeeping();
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
