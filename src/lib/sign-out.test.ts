import { beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmPrompt } from './confirm.svelte';
import { dropAllDraftForms } from './draft-forms';
import { openLocalDb, agreeToRelease, releases } from './local-copies';
import { wipeAccount } from './offline-copy';
import { idbOutbox, recordTargets, replayNow, sessionFor } from './outbox';
import { deleteAccountSubmit, SEND_TIMEOUT_MS, signOutSubmit, STOP_TIMEOUT_MS } from './sign-out';

vi.mock('$app/state', () => ({ page: { data: { user: { id: 'a1', sessionId: 's1' } } } }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('./local-copies', () => ({
	AGREED_FIELD: 'agreed-session',
	AGREED_FOR_ANOTHER: 'Another account is signed in in this browser',
	keepFor: vi.fn(),
	releaseWiped: vi.fn(),
	storeReleases: vi.fn(),
	openLocalDb: vi.fn(),
	agreeToRelease: vi.fn(() => true),
	releases: vi.fn(() => [])
}));
vi.mock('./draft-forms', () => ({ dropAllDraftForms: vi.fn() }));
vi.mock('./offline-copy', () => ({
	dropAppShell: vi.fn(async () => {}),
	wipeAccount: vi.fn(async () => {}),
	syncLock: (account: string) => `codex-sync:${account}`,
	whileSyncYields: (work: () => Promise<unknown>) => work(),
	keepSavedScene: vi.fn(),
	signedOut: (response: Response) => response.status === 401
}));
vi.mock('./outbox', async (actual) => ({
	...(await actual<typeof import('./outbox')>()),
	idbOutbox: { ops: vi.fn(async () => []), copies: vi.fn(async () => []) },
	notices: vi.fn(async () => []),
	recordTargets: vi.fn(async () => []),
	replayNow: vi.fn(async () => 'done'),
	sessionFor: vi.fn(async () => 'mine')
}));

function submit() {
	const form = { requestSubmit: vi.fn() } as unknown as HTMLFormElement;
	signOutSubmit({ target: form, submitter: null, preventDefault() {} } as unknown as SubmitEvent);
	return form.requestSubmit as ReturnType<typeof vi.fn>;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('signOutSubmit', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		confirmPrompt.pending = null;
		vi.stubGlobal('navigator', { onLine: false });
		vi.stubGlobal('fetch', async () => new Response('ok'));
		vi.stubGlobal('indexedDB', {});
	});

	it('does not sign out, nor touch the device, while the server cannot be reached', async () => {
		vi.stubGlobal('fetch', async () => {
			throw new TypeError('offline');
		});
		const sent = submit();
		await settle();
		expect(confirmPrompt.pending?.title).toBe('Signing out needs a connection');
		confirmPrompt.pending?.answer(true);
		await settle();
		expect(sent).not.toHaveBeenCalled();
		expect(agreeToRelease).not.toHaveBeenCalled();
		expect(wipeAccount).not.toHaveBeenCalled();
	});

	it('sends what waits inside the lock the tabs’ syncs take', async () => {
		const held: string[] = [];
		const request = vi.fn(async (name: string, _: unknown, run: () => Promise<unknown>) => {
			held.push(name);
			try {
				return await run();
			} finally {
				held.pop();
			}
		});
		let during: string[] = [];
		vi.mocked(replayNow).mockImplementationOnce(async () => {
			during = [...held];
			return 'done';
		});
		vi.stubGlobal('navigator', { onLine: true, locks: { request } });
		const sent = submit();
		await settle();
		await settle();
		expect(during).toEqual(['codex-sync:a1']);
		expect(sent).toHaveBeenCalled();
	});

	it('stops the last send when it does not finish in time, then asks before it goes', async () => {
		vi.useFakeTimers();
		try {
			vi.stubGlobal('navigator', { onLine: true });
			let stopped = false;
			vi.mocked(replayNow).mockImplementationOnce(
				(_, signal) =>
					new Promise((resolve) =>
						signal?.addEventListener('abort', () => {
							stopped = true;
							resolve('offline');
						})
					)
			);
			vi.mocked(idbOutbox.copies).mockResolvedValueOnce([
				{ target: 'scene:s1' } as Awaited<ReturnType<typeof idbOutbox.copies>>[number]
			]);
			const sent = submit();
			await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
			expect(stopped).toBe(true);
			expect(confirmPrompt.pending?.title).toBe('Sign out and remove changes from this device?');
			expect(confirmPrompt.pending?.body).toContain('Sending them took too long');
			expect(confirmPrompt.pending?.body).not.toContain('connect to the internet');
			expect(sent).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it('wipes nothing while a send that would not stop could still write', async () => {
		vi.useFakeTimers();
		try {
			vi.stubGlobal('navigator', { onLine: true });
			vi.mocked(replayNow).mockImplementationOnce(() => new Promise(() => {}));
			submit();
			await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS + STOP_TIMEOUT_MS);
			expect(confirmPrompt.pending?.title).toBe('Could not remove your data from this device');
			expect(wipeAccount).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it('removes nothing before the server has signed out, and leaves the brief forms to it', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(releases).mockReturnValueOnce([{ account: 'a1', session: 's1' }]);
		const sent = submit();
		await settle();
		await settle();
		expect(agreeToRelease).toHaveBeenLastCalledWith('a1', 's1');
		expect(sent).toHaveBeenCalled();
		// The next page load does, once the server named the session it ended.
		expect(wipeAccount).not.toHaveBeenCalled();
		expect(dropAllDraftForms).not.toHaveBeenCalled();
	});

	it('does not hang on a wipe that never ends, on a device that cannot record the sign-out', async () => {
		vi.useFakeTimers();
		try {
			vi.mocked(agreeToRelease).mockReturnValueOnce(false);
			vi.mocked(wipeAccount).mockImplementationOnce(() => new Promise(() => {}));
			const sent = submit();
			await vi.advanceTimersByTimeAsync(STOP_TIMEOUT_MS);
			expect(confirmPrompt.pending?.title).toBe('Could not remove your data from this device');
			expect(sent).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it('signs out when the browser has no device database', async () => {
		vi.stubGlobal('indexedDB', undefined);
		const sent = submit();
		await settle();
		expect(sent).toHaveBeenCalled();
		expect(confirmPrompt.pending).toBeNull();
	});

	it('asks before signing out when the device database does not open', async () => {
		vi.mocked(openLocalDb).mockRejectedValueOnce(new Error('local database blocked'));
		const sent = submit();
		await settle();
		expect(sent).not.toHaveBeenCalled();
		expect(confirmPrompt.pending?.title).toBe('Could not remove your data from this device');
		confirmPrompt.pending?.answer(false);
		await settle();
		expect(sent).not.toHaveBeenCalled();
	});

	it('asks before removing a note or entry kept only on this device, naming it', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(recordTargets).mockResolvedValueOnce([
			'note:n1',
			'characters:c1:s1',
			'characters:c1:'
		]);
		const sent = submit();
		await settle();
		expect(sent).not.toHaveBeenCalled();
		expect(confirmPrompt.pending?.body).toMatch(
			/^1 note and 1 character, place or lore entry: changes only on this device/
		);
		confirmPrompt.pending?.answer(false);
		await settle();
		expect(sent).not.toHaveBeenCalled();
		expect(wipeAccount).not.toHaveBeenCalled();
	});

	it('does not ask to connect while online', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(recordTargets).mockResolvedValueOnce(['note:n1']);
		vi.stubGlobal('navigator', { onLine: true });
		submit();
		await settle();
		await settle();
		expect(confirmPrompt.pending?.body).toContain('have not reached the server yet');
		expect(confirmPrompt.pending?.body).not.toContain('connect to the internet');
		confirmPrompt.pending?.answer(false);
		await settle();
	});

	it('says the session ended when what waits could not be sent for it', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(recordTargets).mockResolvedValueOnce(['note:n1']);
		vi.mocked(replayNow).mockResolvedValueOnce('signed-out');
		vi.stubGlobal('navigator', { onLine: true });
		submit();
		await settle();
		await settle();
		expect(confirmPrompt.pending?.body).toContain('Your session has already ended');
		expect(confirmPrompt.pending?.body).not.toContain('connect to the internet');
		confirmPrompt.pending?.answer(false);
		await settle();
	});

	it('loads the page afresh once signed in again after its session ended', async () => {
		// The prompt above said to sign in again in another tab and come back:
		// the session this page names is gone, so it would be refused.
		const reload = vi.fn();
		vi.stubGlobal('window', { location: { reload } });
		vi.mocked(sessionFor).mockResolvedValueOnce('signed-out');
		submit();
		await settle();
		await settle();
		// Still signed out, or not known (nothing proves a live session): no reload.
		vi.mocked(sessionFor).mockResolvedValueOnce('unknown');
		submit();
		await settle();
		await settle();
		expect(reload).not.toHaveBeenCalled();
		vi.clearAllMocks();
		// The server names a session of this account other than the page's
		// (#2726), on the first click too.
		vi.mocked(sessionFor).mockResolvedValueOnce('renewed');
		const sent = submit();
		await settle();
		await settle();
		expect(reload).toHaveBeenCalled();
		expect(sent).not.toHaveBeenCalled();
		expect(agreeToRelease).not.toHaveBeenCalled();
	});

	it('says to reload first when this page is too old to send', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(recordTargets).mockResolvedValueOnce(['note:n1']);
		vi.mocked(replayNow).mockResolvedValueOnce('outdated');
		vi.stubGlobal('navigator', { onLine: true });
		submit();
		await settle();
		await settle();
		expect(confirmPrompt.pending?.body).toContain('reload this page to send them first');
		confirmPrompt.pending?.answer(false);
		await settle();
	});

	it('starts one check for a form clicked twice', async () => {
		const form = { requestSubmit: vi.fn() } as unknown as HTMLFormElement;
		const click = () =>
			signOutSubmit({
				target: form,
				submitter: null,
				preventDefault() {}
			} as unknown as SubmitEvent);
		click();
		click();
		await settle();
		await settle();
		expect(form.requestSubmit).toHaveBeenCalledTimes(1);
	});

	it('asks the server whose session it is first, even with nothing queued', async () => {
		vi.mocked(sessionFor).mockResolvedValueOnce('elsewhere');
		vi.stubGlobal('navigator', { onLine: true });
		const sent = submit();
		await settle();
		await settle();
		expect(sessionFor).toHaveBeenCalledWith('a1', expect.any(AbortSignal), 's1');
		expect(confirmPrompt.pending?.title).toBe('Another account is signed in');
		confirmPrompt.pending?.answer(true);
		await settle();
		// Nothing of this page's account is flushed, counted, agreed to or wiped.
		expect(openLocalDb).not.toHaveBeenCalled();
		expect(replayNow).not.toHaveBeenCalled();
		expect(sent).not.toHaveBeenCalled();
		expect(agreeToRelease).not.toHaveBeenCalled();
		expect(wipeAccount).not.toHaveBeenCalled();
		expect(dropAllDraftForms).not.toHaveBeenCalled();
	});

	it('stops there too when another account signs in during the last send', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(replayNow).mockResolvedValueOnce('wrong-account');
		vi.stubGlobal('navigator', { onLine: true });
		const sent = submit();
		await settle();
		await settle();
		expect(confirmPrompt.pending?.title).toBe('Another account is signed in');
		expect(recordTargets).not.toHaveBeenCalled();
		confirmPrompt.pending?.answer(true);
		await settle();
		expect(sent).not.toHaveBeenCalled();
		expect(agreeToRelease).not.toHaveBeenCalled();
		expect(wipeAccount).not.toHaveBeenCalled();
		expect(dropAllDraftForms).not.toHaveBeenCalled();
	});

	it('asks before signing out when the device data could not be removed', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(idbOutbox.ops).mockRejectedValueOnce(new Error('broken'));
		const sent = submit();
		await settle();
		expect(sent).not.toHaveBeenCalled();
		expect(confirmPrompt.pending?.title).toBe('Could not remove your data from this device');
		expect(agreeToRelease).not.toHaveBeenCalled();
		confirmPrompt.pending?.answer(true);
		await settle();
		expect(sent).toHaveBeenCalled();
		// Failed before the count: recorded here too, so the next load wipes.
		expect(agreeToRelease).toHaveBeenLastCalledWith('a1', 's1', true);
	});

	it('keeps unsaved text again when the writer stays after the device data could not be removed', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(agreeToRelease).mockReturnValueOnce(false);
		vi.mocked(wipeAccount).mockRejectedValueOnce(new Error('broken'));
		const sent = submit();
		await settle();
		expect(agreeToRelease).toHaveBeenLastCalledWith('a1', 's1');
		confirmPrompt.pending?.answer(false);
		await settle();
		expect(sent).not.toHaveBeenCalled();
		expect(agreeToRelease).toHaveBeenLastCalledWith('a1', 's1', false);
	});

	it('deleting the account asks, then about what is only on this device, and leaves the wipe to the landing', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(releases).mockReturnValueOnce([{ account: 'a1', session: 's1' }]);
		vi.mocked(recordTargets).mockResolvedValueOnce(['note:n1']);
		const field = { value: '' };
		const form = {
			requestSubmit: vi.fn(),
			elements: { namedItem: (name: string) => (name === 'agreed-session' ? field : null) }
		} as unknown as HTMLFormElement;
		deleteAccountSubmit({ title: 'Delete your account?', body: '', confirmLabel: 'Delete' })({
			target: form,
			submitter: null,
			preventDefault() {}
		} as unknown as SubmitEvent);
		await settle();
		expect(confirmPrompt.pending?.title).toBe('Delete your account?');
		confirmPrompt.pending?.answer(true);
		await settle();
		await settle();
		expect(confirmPrompt.pending?.title).toBe(
			'Delete your account and remove changes from this device?'
		);
		expect(confirmPrompt.pending?.body).toMatch(
			/^1 note: changes only on this device\. Deleting your account removes them\./
		);
		confirmPrompt.pending?.answer(true);
		await settle();
		// The next page load wipes it (checkDeviceData); a refused password
		// lands signed in to the same session, and wipes nothing.
		expect(agreeToRelease).toHaveBeenLastCalledWith('a1', 's1');
		// The form names the session agreed for: only then does the server say it ended.
		expect(field.value).toBe('s1');
		expect(wipeAccount).not.toHaveBeenCalled();
		// Its brief forms too: a refused deletion keeps them.
		expect(dropAllDraftForms).not.toHaveBeenCalled();
		expect(form.requestSubmit).toHaveBeenCalled();
	});

	it('deleting the account wipes at once on a device that cannot record it', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(agreeToRelease).mockReturnValueOnce(false);
		const form = { requestSubmit: vi.fn() } as unknown as HTMLFormElement;
		deleteAccountSubmit({ title: 'Delete your account?', body: '', confirmLabel: 'Delete' })({
			target: form,
			submitter: null,
			preventDefault() {}
		} as unknown as SubmitEvent);
		await settle();
		confirmPrompt.pending?.answer(true);
		await settle();
		await settle();
		expect(wipeAccount).toHaveBeenCalledWith('a1', expect.any(AbortSignal));
		// No release to wait on: the tab's brief forms go now.
		expect(dropAllDraftForms).toHaveBeenCalledWith('a1');
		expect(form.requestSubmit).toHaveBeenCalled();
	});
});

describe('checkDeviceData', () => {
	type Release = { account: string; session?: string; ended?: boolean; wiped?: number };
	// Once per page load: a fresh module each time.
	async function load(released: Release[]) {
		vi.resetModules();
		vi.clearAllMocks();
		const reload = vi.fn();
		vi.stubGlobal('window', { location: { reload } });
		const localCopies = await import('./local-copies');
		vi.mocked(localCopies.releases).mockReturnValue(released);
		const offline = await import('./offline-copy');
		const confirm = await import('./confirm.svelte');
		const signOut = await import('./sign-out');
		const { dropAllDraftForms } = await import('./draft-forms');
		return {
			signOut,
			offline,
			confirm,
			keepFor: localCopies.keepFor,
			releaseWiped: localCopies.releaseWiped,
			reload,
			dropAllDraftForms
		};
	}
	const ended = { account: 'a1', session: 's1', ended: true };

	it('wipes every released account but the one signed in, and the provider page waits on the same', async () => {
		const { signOut, offline, dropAllDraftForms, releaseWiped } = await load([ended]);
		await signOut.checkDeviceData(false);
		expect(offline.wipeAccount).toHaveBeenCalledWith('a1', expect.any(AbortSignal), true);
		expect(releaseWiped).toHaveBeenCalledWith('a1');
		// The tab's brief forms go with it, once the sign-out or deletion landed.
		expect(dropAllDraftForms).toHaveBeenCalledWith('a1');
		await signOut.checkDeviceData(false);
		expect(offline.wipeAccount).toHaveBeenCalledTimes(1);
		// Another account signed in on the page: checked again.
		await signOut.checkDeviceData('b2', 's9');
		expect(offline.wipeAccount).toHaveBeenCalledTimes(2);
	});

	it("drops only the released account's brief forms, in a tab that loads after the wipe too", async () => {
		// Another tab of the account, with a half-written brief, lands after the
		// first one wiped; another account's forms in it stay (see draft-forms).
		const { signOut, dropAllDraftForms } = await load([{ ...ended, wiped: Date.now() }]);
		await signOut.checkDeviceData(false);
		expect(dropAllDraftForms).toHaveBeenCalledWith('a1');
		expect(dropAllDraftForms).toHaveBeenCalledTimes(1);
	});

	it('wipes nothing for a sign-out the server has not carried out', async () => {
		// The request failed, never went, or a deletion was refused.
		const { signOut, offline, keepFor, dropAllDraftForms } = await load([
			{ account: 'a1', session: 's1' }
		]);
		await signOut.checkDeviceData(false);
		await signOut.checkDeviceData('a1', 's1');
		expect(offline.wipeAccount).not.toHaveBeenCalled();
		expect(dropAllDraftForms).not.toHaveBeenCalled();
		expect(keepFor).not.toHaveBeenCalled();
	});

	it('gives the account its data back once it signs in in another session', async () => {
		const { signOut, offline, keepFor } = await load([ended]);
		await signOut.checkDeviceData('a1', 's2');
		expect(keepFor).toHaveBeenCalledWith('a1');
		expect(offline.wipeAccount).not.toHaveBeenCalled();
	});

	it('gives the signed-in account its data back before any other wipe, even one that fails', async () => {
		const { signOut, offline, keepFor, confirm } = await load([
			{ account: 'b2', session: 's8', ended: true },
			ended
		]);
		vi.mocked(offline.wipeAccount).mockRejectedValueOnce(new Error('blocked'));
		const checked = signOut.checkDeviceData('a1', 's2');
		await vi.waitFor(() => expect(confirm.confirmPrompt.pending).not.toBeNull());
		expect(keepFor).toHaveBeenCalledWith('a1');
		confirm.confirmPrompt.pending?.answer(true);
		await checked;
	});

	it('wipes and loads again a page of the session that ended', async () => {
		const { signOut, offline, reload } = await load([ended]);
		await signOut.checkDeviceData('a1', 's1');
		expect(offline.dropAppShell).toHaveBeenCalled();
		expect(offline.wipeAccount).toHaveBeenCalledWith('a1', expect.any(AbortSignal), true);
		expect(reload).toHaveBeenCalled();
	});

	it('tells the writer when the wipe does not finish in time', async () => {
		vi.useFakeTimers();
		try {
			const { signOut, offline, confirm } = await load([ended]);
			vi.mocked(offline.wipeAccount).mockImplementationOnce(() => new Promise(() => {}));
			const checked = signOut.checkDeviceData(false);
			await vi.advanceTimersByTimeAsync(STOP_TIMEOUT_MS);
			expect(confirm.confirmPrompt.pending?.title).toBe(
				'Could not remove your data from this device'
			);
			confirm.confirmPrompt.pending?.answer(true);
			await checked;
		} finally {
			vi.useRealTimers();
		}
	});

	it('stops a wipe still waiting once someone signs in on the page, without a word', async () => {
		const { signOut, offline, confirm } = await load([ended]);
		vi.mocked(offline.wipeAccount).mockImplementationOnce(
			(_account, signal) =>
				new Promise((_, reject) =>
					signal?.addEventListener('abort', () => reject(new Error('aborted')))
				)
		);
		const checked = signOut.checkDeviceData(false);
		await signOut.checkDeviceData('a1', 's2');
		await checked;
		expect(confirm.confirmPrompt.pending).toBeNull();
	});
});
