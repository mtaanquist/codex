import { page } from '$app/state';
import { askConfirm } from './confirm.svelte';
import { dropAllDraftForms } from './draft-forms';
import { openLocalDb, stopKeeping } from './local-copies';
import { dropAppShell, wipeAccount } from './offline-copy';
import { idbOutbox, inWords, notices, openedOnly, replayNow, waiting } from './outbox';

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
			[notes, 'note', 'notes'],
			[entries, 'character, place or lore entry', 'characters, places or lore entries'],
			[other + kept.filter((notice) => notice.text).length, 'other change', 'other changes']
		]);
		if (what) {
			const ok = await askConfirm({
				title: 'Sign out and remove changes from this device?',
				body: `${what}: changes only on this device. Signing out removes them. To keep them, connect to the internet and open what you changed until it is saved, or copy your text first.`,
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
