import { beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmPrompt } from './confirm.svelte';
import { openLocalDb, stopKeeping } from './local-copies';
import { wipeAccount } from './offline-copy';
import { idbOutbox } from './outbox';
import { signOutSubmit } from './sign-out';

vi.mock('$app/state', () => ({ page: { data: { user: { id: 'a1' } } } }));
vi.mock('./local-copies', () => ({ openLocalDb: vi.fn(), stopKeeping: vi.fn() }));
vi.mock('./offline-copy', () => ({ dropAppShell: vi.fn(async () => {}), wipeAccount: vi.fn() }));
vi.mock('./outbox', () => ({
	idbOutbox: { ops: vi.fn(async () => []), copies: vi.fn(async () => []) },
	notices: vi.fn(async () => []),
	replayNow: vi.fn(async () => 'done'),
	waiting: () => ({ scenes: 0, other: 0 })
}));

function submit() {
	const form = { requestSubmit: vi.fn() } as unknown as HTMLFormElement;
	signOutSubmit({ target: form, submitter: null, preventDefault() {} } as unknown as SubmitEvent);
	return form.requestSubmit as ReturnType<typeof vi.fn>;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('signOutSubmit', () => {
	beforeEach(() => {
		confirmPrompt.pending = null;
		vi.stubGlobal('navigator', { onLine: false });
	});

	it('signs out when the browser has no device database', async () => {
		vi.mocked(openLocalDb).mockRejectedValueOnce(new Error('private window'));
		const sent = submit();
		await settle();
		expect(sent).toHaveBeenCalled();
		expect(confirmPrompt.pending).toBeNull();
	});

	it('asks before signing out when the device data could not be removed', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(idbOutbox.ops).mockRejectedValueOnce(new Error('broken'));
		const sent = submit();
		await settle();
		expect(sent).not.toHaveBeenCalled();
		expect(confirmPrompt.pending?.title).toBe('Could not remove your data from this device');
		confirmPrompt.pending?.answer(true);
		await settle();
		expect(sent).toHaveBeenCalled();
	});

	it('keeps unsaved text again when the writer stays after the device data could not be removed', async () => {
		vi.mocked(openLocalDb).mockResolvedValueOnce({} as IDBDatabase);
		vi.mocked(wipeAccount).mockRejectedValueOnce(new Error('broken'));
		const sent = submit();
		await settle();
		expect(stopKeeping).toHaveBeenLastCalledWith();
		confirmPrompt.pending?.answer(false);
		await settle();
		expect(sent).not.toHaveBeenCalled();
		expect(stopKeeping).toHaveBeenLastCalledWith(false);
	});
});
