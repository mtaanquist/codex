import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalCopy } from './local-copies';
import type { QueuedOp, ReplayResult } from './outbox';

// What the device holds, as the mocked stores read it.
const device = {
	ops: [] as QueuedOp[],
	copies: [] as LocalCopy[],
	records: [] as LocalCopy[],
	// Every note and entry target, held versions too (recordTargets).
	targets: [] as string[],
	// Copies this page stopped sending (unparkedHere).
	unparked: [] as string[],
	replay: async (): Promise<ReplayResult> => 'done'
};

vi.mock('./local-copies', async (original) => ({
	...(await original<typeof import('./local-copies')>()),
	heldLocks: async () => new Set<string>()
}));
vi.mock('./outbox', async (original) => ({
	...(await original<typeof import('./outbox')>()),
	idbOutbox: {
		ops: async () => device.ops,
		copies: async () => device.copies,
		records: async () => device.records
	},
	notices: async () => [],
	recordTargets: async () => device.targets,
	replayNow: () => device.replay(),
	unparkedHere: (copy: LocalCopy) => device.unparked.includes(copy.target)
}));

const { syncStatus, refreshSyncStatus, replayAndRefresh } = await import('./sync-status.svelte');
const { openTargets } = await import('./local-copies');

const copy = (target: string, extra: Partial<LocalCopy> = {}): LocalCopy => ({
	account: 'a',
	target,
	source: `page-${target}`,
	data: { bodyMd: 'x' },
	baseHashes: [],
	order: { source: `page-${target}`, seq: 1 },
	savedAt: 1,
	...extra
});

beforeEach(() => {
	device.ops = [];
	device.copies = [copy('scene:s1')];
	device.records = [copy('note:n1'), copy('note:n2', { parked: true })];
	device.targets = ['note:n1', 'note:n2', 'characters:c1:st1:held'];
	device.replay = async () => 'done';
	device.unparked = [];
	syncStatus.justSaved = false;
});

describe('syncStatus.pending', () => {
	it('counts what goes out on its own, not parked copies or held versions', async () => {
		await refreshSyncStatus('a');
		expect(syncStatus).toMatchObject({ scenes: 1, notes: 2, entries: 1, pending: 2, unsent: 2 });
	});

	it('tells when a kept note is open in this tab', async () => {
		await refreshSyncStatus('a');
		expect(syncStatus.openHere).toBe(false);
		openTargets.push('note:n2');
		try {
			await refreshSyncStatus('a');
			expect(syncStatus.openHere).toBe(true);
		} finally {
			openTargets.length = 0;
		}
	});

	it('leaves out a copy this page stopped sending', async () => {
		device.unparked = ['note:n1'];
		await refreshSyncStatus('a');
		expect(syncStatus).toMatchObject({ notes: 2, pending: 1, unsent: 1 });
	});
});

describe('replayAndRefresh', () => {
	it('says all changes are saved and something went once what goes on its own went, a parked note left', async () => {
		device.replay = async () => {
			device.copies = [];
			device.records = device.records.filter((left) => left.parked);
			return 'done';
		};
		const { sends } = syncStatus;
		expect(await replayAndRefresh('a')).toEqual({ result: 'done', sent: true });
		expect(syncStatus.sends).toBe(sends + 1);
		expect(syncStatus.pending).toBe(0);
		expect(syncStatus.justSaved).toBe(true);
	});

	it('says nothing went when a replay only parked a copy', async () => {
		device.copies = [];
		device.replay = async () => {
			device.records = device.records.map((left) => ({ ...left, parked: true }));
			return 'done';
		};
		expect(await replayAndRefresh('a')).toEqual({ result: 'done', sent: false });
	});

	it('says neither when nothing went', async () => {
		device.replay = async () => 'offline';
		expect(await replayAndRefresh('a')).toEqual({ result: 'offline', sent: false });
		expect(syncStatus.justSaved).toBe(false);
	});

	it('says something went, but not all saved, when part of it is left', async () => {
		device.replay = async () => {
			device.copies = [];
			return 'done';
		};
		expect(await replayAndRefresh('a')).toEqual({ result: 'done', sent: true });
		expect(syncStatus.pending).toBe(1);
		expect(syncStatus.justSaved).toBe(false);
	});

	it('sends one at a time', async () => {
		let sending = 0;
		let most = 0;
		device.replay = async () => {
			most = Math.max(most, ++sending);
			await new Promise((done) => setTimeout(done));
			sending--;
			return 'done';
		};
		await Promise.all([replayAndRefresh('a'), replayAndRefresh('a')]);
		expect(most).toBe(1);
	});
});
