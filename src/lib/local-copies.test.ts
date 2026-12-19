import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { localCopyKeeper, parseLocalCopy, type LocalCopy, type LocalStore } from './local-copies';

// The store as a Map, keyed the way the IndexedDB store is.
function memoryStore() {
	const rows = new Map<string, LocalCopy>();
	const key = (account: string, target: string) => `${account}|${target}`;
	const store: LocalStore = {
		get: async (account, target) => rows.get(key(account, target)),
		put: async (copy) => void rows.set(key(copy.account, copy.target), copy),
		delete: async (account, target, source) => {
			if (rows.get(key(account, target))?.order.source === source)
				rows.delete(key(account, target));
		}
	};
	return { rows, store };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function keeperFor(store: LocalStore, account: string | null, source = 'sourceAAAA') {
	let text = 'one';
	const keeper = localCopyKeeper<{ bodyMd: string }>({
		account,
		target: 'scene:1',
		store,
		snapshot: () => ({ data: { bodyMd: text }, baseHashes: ['abc'], order: { source, seq: 2 } })
	});
	return { keeper, type: (next: string) => (text = next) };
}

describe('localCopyKeeper', () => {
	it('writes after a short pause, with the latest text', async () => {
		const { rows, store } = memoryStore();
		const { keeper, type } = keeperFor(store, 'user-1');
		keeper.write();
		type('two');
		keeper.write();
		await vi.advanceTimersByTimeAsync(299);
		expect(rows.size).toBe(0);
		await vi.advanceTimersByTimeAsync(1);
		expect([...rows.values()][0]).toMatchObject({
			account: 'user-1',
			target: 'scene:1',
			data: { bodyMd: 'two' }
		});
		expect(keeper.kept()).toBe(true);
	});

	it('clears its own copy, and a pending write with it', async () => {
		const { rows, store } = memoryStore();
		const { keeper } = keeperFor(store, 'user-1');
		keeper.writeNow();
		await flush();
		keeper.write();
		keeper.clear();
		await vi.advanceTimersByTimeAsync(1000);
		expect(rows.size).toBe(0);
		expect(keeper.kept()).toBe(false);
	});

	it("does not clear another tab's copy of the same target", async () => {
		const { rows, store } = memoryStore();
		const other = keeperFor(store, 'user-1', 'sourceBBBB');
		other.keeper.writeNow();
		await flush();
		keeperFor(store, 'user-1').keeper.clear();
		await flush();
		expect(rows.size).toBe(1);
	});

	it('keeps nothing without an account, and reads only its own account', async () => {
		const { rows, store } = memoryStore();
		keeperFor(store, null).keeper.writeNow();
		await flush();
		expect(rows.size).toBe(0);
		keeperFor(store, 'user-1').keeper.writeNow();
		await flush();
		expect(await keeperFor(store, 'user-2').keeper.read()).toBeNull();
		expect(await keeperFor(store, 'user-1').keeper.read()).toMatchObject({ account: 'user-1' });
	});

	it('does not count a failed write as kept', async () => {
		const { store } = memoryStore();
		store.put = () => Promise.reject(new Error('quota'));
		const { keeper } = keeperFor(store, 'user-1');
		keeper.writeNow();
		await flush();
		expect(keeper.kept()).toBe(false);
	});
});

describe('parseLocalCopy', () => {
	const copy = {
		account: 'u',
		target: 't',
		data: { bodyMd: 'x' },
		baseHashes: ['1f'],
		order: { source: 'sourceAAAA', seq: 1 },
		savedAt: 0
	};

	it('takes a copy for this account and target', () => {
		expect(parseLocalCopy(copy, 'u', 't')).toEqual(copy);
	});

	it.each([
		['another account', { ...copy, account: 'v' }],
		['bad fingerprints', { ...copy, baseHashes: ['not hex'] }],
		['bad title fingerprints', { ...copy, titleHashes: [] }],
		['a bad save number', { ...copy, order: { source: 'x', seq: 0 } }],
		['no data', { ...copy, data: null }],
		['nothing', undefined]
	])('refuses %s', (_, value) => {
		expect(parseLocalCopy(value, 'u', 't')).toBeNull();
	});
});
