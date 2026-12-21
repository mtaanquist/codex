import { beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmPrompt } from './confirm.svelte';
import { openLocalDb, releaseOnLeave } from './local-copies';
import { wipeAccount } from './offline-copy';
import { idbOutbox, openedOnly, replayNow } from './outbox';
import { deleteAccountSubmit, SEND_TIMEOUT_MS, signOutSubmit, STOP_TIMEOUT_MS } from './sign-out';

vi.mock('$app/state', () => ({ page: { data: { user: { id: 'a1', sessionId: 's1' } } } }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('./local-copies', () => ({
	keepFor: vi.fn(),
	openLocalDb: vi.fn(),
	releaseOnLeave: vi.fn(() => true),
	releases: vi.fn(() => [])
}));
vi.mock('./offline-copy', () => ({
	dropAppShell: vi.fn(async () => {}),
	wipeAccount: vi.fn(async () => {}),
	syncLock: (account: string) => `codex-sync:${account}`,
	keepSavedScene: vi.fn(),
	signedOut: (response: Response) => response.status === 401
}));
vi.mock('./outbox', async (actual) => ({
	...(await actual<typeof import('./outbox')>()),
	idbOutbox: { ops: vi.fn(async () => []), copies: vi.fn(async () => []) },
	notices: vi.fn(async () => []),
	openedOnly: vi.fn(async () => []),
	replayNow: vi.fn(async () => 'done')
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
		expect(releaseOnLeave).not.toHaveBeenCalled();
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

	it('does not hang on a wipe that never ends', async () => {
		vi.useFakeTimers();
		try {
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
		vi.mocked(openedOnly).mockResolvedValueOnce(['note:n1', 'characters:c1:s1', 'characters:c1:']);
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
		vi.mocked(openedOnly).mockResolvedValueOnce(['note:n1']);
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
		vi.mocked(openedOnly).mockResolvedValueOnce(['note:n1']);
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

	it('asks before signing out when the device data could not be removed', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(idbOutbox.ops).mockRejectedValueOnce(new Error('broken'));
		const sent = submit();
		await settle();
		expect(sent).not.toHaveBeenCalled();
		expect(confirmPrompt.pending?.title).toBe('Could not remove your data from this device');
		expect(releaseOnLeave).not.toHaveBeenCalled();
		confirmPrompt.pending?.answer(true);
		await settle();
		expect(sent).toHaveBeenCalled();
		// Failed before the count: released here too, so the next load wipes.
		expect(releaseOnLeave).toHaveBeenLastCalledWith('a1', 's1');
	});

	it('keeps unsaved text again when the writer stays after the device data could not be removed', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(wipeAccount).mockRejectedValueOnce(new Error('broken'));
		const sent = submit();
		await settle();
		expect(releaseOnLeave).toHaveBeenLastCalledWith('a1', 's1');
		confirmPrompt.pending?.answer(false);
		await settle();
		expect(sent).not.toHaveBeenCalled();
		expect(releaseOnLeave).toHaveBeenLastCalledWith(false, 's1');
	});

	it('deleting the account asks, then about what is only on this device, and leaves the wipe to the landing', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(openedOnly).mockResolvedValueOnce(['note:n1']);
		const form = { requestSubmit: vi.fn() } as unknown as HTMLFormElement;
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
		expect(releaseOnLeave).toHaveBeenLastCalledWith('a1', 's1');
		expect(wipeAccount).not.toHaveBeenCalled();
		expect(form.requestSubmit).toHaveBeenCalled();
	});

	it('deleting the account wipes at once on a device that cannot record it', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(releaseOnLeave).mockReturnValueOnce(false);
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
		expect(form.requestSubmit).toHaveBeenCalled();
	});
});

describe('checkDeviceData', () => {
	// Once per page load: a fresh module each time.
	async function load(released: { account: string; session?: string }[], session?: string) {
		vi.resetModules();
		vi.clearAllMocks();
		const reload = vi.fn();
		vi.stubGlobal('window', { location: { reload } });
		vi.stubGlobal('fetch', async () =>
			session === undefined ? new Response('', { status: 401 }) : Response.json({ session })
		);
		const localCopies = await import('./local-copies');
		vi.mocked(localCopies.releases).mockReturnValue(released);
		const offline = await import('./offline-copy');
		const confirm = await import('./confirm.svelte');
		const signOut = await import('./sign-out');
		return { signOut, offline, confirm, keepFor: localCopies.keepFor, reload };
	}

	it('wipes every released account but the one signed in, and the provider page waits on the same', async () => {
		const { signOut, offline } = await load([{ account: 'a1', session: 's1' }]);
		await signOut.checkDeviceData(false);
		expect(offline.wipeAccount).toHaveBeenCalledWith('a1', expect.any(AbortSignal));
		await signOut.checkDeviceData(false);
		expect(offline.wipeAccount).toHaveBeenCalledTimes(1);
		// Another account signed in on the page: checked again.
		await signOut.checkDeviceData('b2', 's9');
		expect(offline.wipeAccount).toHaveBeenCalledTimes(2);
	});

	it('gives the account its data back once it signs in in another session', async () => {
		const { signOut, offline, keepFor } = await load([{ account: 'a1', session: 's1' }]);
		await signOut.checkDeviceData('a1', 's2');
		expect(keepFor).toHaveBeenCalledWith('a1');
		expect(offline.wipeAccount).not.toHaveBeenCalled();
	});

	it('asks the server about a page of the session being signed out', async () => {
		// Still signed in to it (a refused deletion): nothing removed.
		let at = await load([{ account: 'a1', session: 's1' }], 's1');
		await at.signOut.checkDeviceData('a1', 's1');
		expect(at.keepFor).toHaveBeenCalledWith('a1');
		expect(at.offline.wipeAccount).not.toHaveBeenCalled();
		// It ended (the kept app shell, or a page rendered before): removed,
		// and the page loads again.
		at = await load([{ account: 'a1', session: 's1' }]);
		await at.signOut.checkDeviceData('a1', 's1');
		expect(at.keepFor).not.toHaveBeenCalled();
		expect(at.offline.dropAppShell).toHaveBeenCalled();
		expect(at.offline.wipeAccount).toHaveBeenCalledWith('a1', expect.any(AbortSignal));
		expect(at.reload).toHaveBeenCalled();
		// The server cannot be asked: left for a later load.
		at = await load([{ account: 'a1', session: 's1' }]);
		vi.stubGlobal('fetch', async () => {
			throw new TypeError('offline');
		});
		await at.signOut.checkDeviceData('a1', 's1');
		expect(at.keepFor).not.toHaveBeenCalled();
		expect(at.offline.wipeAccount).not.toHaveBeenCalled();
	});

	it('tells the writer when the wipe does not finish in time', async () => {
		vi.useFakeTimers();
		try {
			const { signOut, offline, confirm } = await load([{ account: 'a1' }]);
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
		const { signOut, offline, confirm } = await load([{ account: 'a1', session: 's1' }]);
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
