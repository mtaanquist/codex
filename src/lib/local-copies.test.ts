import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	editedFields,
	localCopyKeeper,
	openTargets,
	parseLocalCopy,
	unedited,
	type LocalCopy,
	type LocalStore
} from './local-copies';
import { textHash } from './text-hash';

// The store as a Map, keyed the way the IndexedDB store is.
function memoryStore() {
	const rows = new Map<string, LocalCopy>();
	const key = (account: string, target: string, source: string) => `${account}|${target}|${source}`;
	const store: LocalStore = {
		getAll: async (account, target) =>
			[...rows.values()].filter((row) => row.account === account && row.target === target),
		put: async (copy) => void rows.set(key(copy.account, copy.target, copy.source), copy),
		delete: async (account, target, source) => void rows.delete(key(account, target, source))
	};
	return { rows, store };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

// No Web Locks unless a test brings its own: Node 24+ has a real
// navigator.locks, whose locks would outlive the keepers that took them.
beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('navigator', {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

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
			source: 'sourceAAAA',
			data: { bodyMd: 'two' }
		});
		expect(await keeper.kept()).toBe(true);
	});

	it('writes at least every two seconds while the writer keeps typing', async () => {
		const { rows, store } = memoryStore();
		const { keeper, type } = keeperFor(store, 'user-1');
		for (let i = 0; i < 9; i++) {
			type(`text ${i}`);
			keeper.write();
			await vi.advanceTimersByTimeAsync(250);
		}
		// 2250 ms of typing, never pausing 300 ms: written once, at 2 s.
		expect([...rows.values()][0]?.data).toEqual({ bodyMd: 'text 7' });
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
		expect(await keeper.kept()).toBe(false);
	});

	it('clears its copy once the snapshot is gone, as a held version is', async () => {
		const { rows, store } = memoryStore();
		let held = true;
		const keeper = localCopyKeeper<{ bodyMd: string }>({
			account: 'user-1',
			target: 'note:1:held',
			store,
			snapshot: () =>
				held
					? { data: { bodyMd: 'old' }, baseHashes: [], order: { source: 'sourceAAAA', seq: 2 } }
					: null
		});
		keeper.writeNow();
		await flush();
		held = false;
		keeper.clear();
		await flush();
		expect(rows.size).toBe(0);
	});

	it('does not clear for a save of older text than it kept since', async () => {
		const { rows, store } = memoryStore();
		const { keeper, type } = keeperFor(store, 'user-1');
		const sentOlder = keeper.writeNow();
		type('newer');
		keeper.writeNow();
		keeper.clear(sentOlder);
		await flush();
		expect([...rows.values()][0].data).toEqual({ bodyMd: 'newer' });
	});

	it('keeps a copy per tab, and reads the newest other copy', async () => {
		const { rows, store } = memoryStore();
		keeperFor(store, 'user-1', 'sourceBBBB').keeper.writeNow();
		await vi.advanceTimersByTimeAsync(10);
		const newer = keeperFor(store, 'user-1', 'sourceCCCC');
		newer.type('newer');
		newer.keeper.writeNow();
		await flush();
		const mine = keeperFor(store, 'user-1');
		mine.keeper.writeNow();
		mine.keeper.clear();
		await flush();
		expect(rows.size).toBe(2);
		expect(await mine.keeper.read()).toMatchObject({
			source: 'sourceCCCC',
			data: { bodyMd: 'newer' }
		});
	});

	it('drops a copy it took once its own copy is written', async () => {
		const { rows, store } = memoryStore();
		keeperFor(store, 'user-1', 'sourceBBBB').keeper.writeNow();
		await flush();
		const { keeper } = keeperFor(store, 'user-1');
		const copy = (await keeper.read())!;
		keeper.writeNow();
		keeper.drop(copy);
		await flush();
		expect([...rows.values()].map((row) => row.source)).toEqual(['sourceAAAA']);
	});

	it('keeps a newer copy written by the page it took one from', async () => {
		const { rows, store } = memoryStore();
		const other = keeperFor(store, 'user-1', 'sourceBBBB');
		other.keeper.writeNow();
		await flush();
		const { keeper } = keeperFor(store, 'user-1');
		const copy = (await keeper.read())!;
		await vi.advanceTimersByTimeAsync(5);
		other.type('newer');
		other.keeper.writeNow();
		await flush();
		keeper.drop(copy);
		await flush();
		expect([...rows.values()].map((row) => row.source)).toContain('sourceBBBB');
	});

	it('keeps the copy it took when its own write fails', async () => {
		const { rows, store } = memoryStore();
		keeperFor(store, 'user-1', 'sourceBBBB').keeper.writeNow();
		await flush();
		store.put = () => Promise.reject(new Error('quota'));
		const { keeper } = keeperFor(store, 'user-1');
		const copy = (await keeper.read())!;
		keeper.writeNow();
		keeper.drop(copy);
		await flush();
		expect(rows.size).toBe(1);
		expect(await keeper.kept()).toBe(false);
	});

	it('skips the copy of an editor still open in another tab, or about to be', async () => {
		const { store } = memoryStore();
		keeperFor(store, 'user-1', 'sourceBBBB').keeper.writeNow();
		await flush();
		// That tab's editor holds the lock, or has asked for it.
		let locks: { held: { name: string }[]; pending: { name: string }[] } = {
			held: [],
			pending: [{ name: 'codex-local:sourceBBBB' }]
		};
		vi.stubGlobal('navigator', { locks: { query: async () => locks } });
		const mine = keeperFor(store, 'user-1');
		expect(await mine.keeper.read()).toBeNull();
		locks = { held: [{ name: 'codex-local:sourceBBBB' }], pending: [] };
		expect(await mine.keeper.read()).toBeNull();
		locks = { held: [], pending: [] };
		expect(await mine.keeper.read()).toMatchObject({ source: 'sourceBBBB' });
	});

	it('waits for an editor of this tab to let go of its copy, and frees its own on release', async () => {
		const held = new Set<string>();
		vi.stubGlobal('navigator', {
			locks: {
				request: (name: string, run: () => Promise<void>) => {
					held.add(name);
					return run().then(() => held.delete(name));
				},
				query: async () => ({ held: [...held].map((name) => ({ name })) })
			}
		});
		const { store } = memoryStore();
		// The editor just left, its save still out; the scene opens again.
		const left = keeperFor(store, 'user-1', 'sourceBBBB');
		left.keeper.writeNow();
		await flush();
		const reading = keeperFor(store, 'user-1').keeper.read();
		await vi.advanceTimersByTimeAsync(100);
		left.keeper.release();
		await flush();
		expect(await reading).toMatchObject({ source: 'sourceBBBB' });
	});

	it('reads again once an editor of this tab that held on past the wait lets go', async () => {
		const held = new Set<string>();
		vi.stubGlobal('navigator', {
			locks: {
				request: (name: string, run: () => Promise<void>) => {
					held.add(name);
					return run().then(() => held.delete(name));
				},
				query: async () => ({ held: [...held].map((name) => ({ name })) })
			}
		});
		const { store } = memoryStore();
		const left = keeperFor(store, 'user-1', 'sourceBBBB');
		left.keeper.writeNow();
		await flush();
		const later = vi.fn();
		const reading = keeperFor(store, 'user-1').keeper.read(later);
		await vi.advanceTimersByTimeAsync(3000);
		// Its save is still out: nothing to put back yet.
		expect(await reading).toBeNull();
		expect(later).not.toHaveBeenCalled();
		left.keeper.release();
		await flush();
		expect(later).toHaveBeenCalledTimes(1);
	});

	it('holds its lock only while its copy is on the device', async () => {
		const held = new Set<string>();
		vi.stubGlobal('navigator', {
			locks: {
				request: (name: string, run: () => Promise<void>) => {
					held.add(name);
					return run().then(() => held.delete(name));
				}
			}
		});
		const { rows, store } = memoryStore();
		const { keeper } = keeperFor(store, 'user-1');
		keeper.writeNow();
		await flush();
		expect(held).toEqual(new Set(['codex-local:sourceAAAA']));
		// The save landed: the copy goes, and the lock with it.
		keeper.clear();
		await flush();
		expect(rows.size).toBe(0);
		expect(held.size).toBe(0);
		// Typing again keeps a copy, and takes the lock again.
		keeper.writeNow();
		await flush();
		expect(held.size).toBe(1);
		// A write before the copy's delete lands keeps the lock.
		keeper.clear();
		keeper.writeNow();
		await flush();
		expect(rows.size).toBe(1);
		expect(held.size).toBe(1);
		keeper.release();
		await flush();
		expect(held.size).toBe(0);
	});

	it('keeps its lock when its copy could not be deleted', async () => {
		const held = new Set<string>();
		vi.stubGlobal('navigator', {
			locks: {
				request: (name: string, run: () => Promise<void>) => {
					held.add(name);
					return run().then(() => held.delete(name));
				}
			}
		});
		const { store } = memoryStore();
		store.delete = async () => {
			throw new Error('quota');
		};
		const { keeper } = keeperFor(store, 'user-1');
		keeper.writeNow();
		await flush();
		keeper.clear();
		await flush();
		expect(held.size).toBe(1);
	});

	it('keeps nothing without an account, and reads only its own account', async () => {
		const { rows, store } = memoryStore();
		keeperFor(store, null).keeper.writeNow();
		await flush();
		expect(rows.size).toBe(0);
		keeperFor(store, 'user-1', 'sourceBBBB').keeper.writeNow();
		await flush();
		expect(await keeperFor(store, 'user-2').keeper.read()).toBeNull();
		expect(await keeperFor(store, 'user-1').keeper.read()).toMatchObject({ account: 'user-1' });
	});
});

describe('localCopyKeeper before the first save', () => {
	it('keeps a copy that reads back', async () => {
		const { store } = memoryStore();
		localCopyKeeper<{ bodyMd: string }>({
			account: 'user-1',
			target: 'scene:1',
			store,
			snapshot: () => ({
				data: { bodyMd: 'x' },
				baseHashes: ['abc'],
				order: { source: 'sourceCCCC', seq: 0 }
			})
		}).writeNow();
		await flush();
		expect(await keeperFor(store, 'user-1').keeper.read()).toMatchObject({ data: { bodyMd: 'x' } });
	});
});

describe('openTargets', () => {
	const make = () =>
		localCopyKeeper({
			account: 'a',
			target: 'scene:9',
			store: memoryStore().store,
			snapshot: () => null
		});
	it('lists an editor open in the browser until let go, and none rendered on the server', () => {
		make();
		expect(openTargets).toEqual([]);
		vi.stubGlobal('window', {});
		const keeper = make();
		expect(openTargets).toEqual(['scene:9']);
		keeper.release();
		keeper.release();
		expect(openTargets).toEqual([]);
		vi.unstubAllGlobals();
	});
});

describe('parseLocalCopy', () => {
	const copy = {
		account: 'u',
		target: 't',
		source: 'sourceAAAA',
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
		['a source that is not its own', { ...copy, source: 'sourceBBBB' }],
		['no data', { ...copy, data: null }],
		['nothing', undefined]
	])('refuses %s', (_, value) => {
		expect(parseLocalCopy(value, 'u', 't')).toBeNull();
	});
});

describe('editedFields', () => {
	const copy = (bodyMd: string, title: string): LocalCopy<{ bodyMd: string; title: string }> => ({
		account: 'a',
		target: 'scene:1',
		source: 'src1xxxxxxxx',
		data: { bodyMd, title },
		// The base, then a save whose outcome is unknown.
		baseHashes: [textHash('Base.'), textHash('Base. Mine.')],
		titleHashes: [textHash('Old')],
		order: { source: 'src1xxxxxxxx', seq: 1 },
		savedAt: 1
	});
	const now = { bodyMd: 'Base. Newer.', title: 'Newest' };

	it('keeps what the copy changed', () => {
		expect(editedFields(copy('Base. Mine.', 'Mine'), now)).toEqual({
			bodyMd: 'Base. Mine.',
			title: 'Mine'
		});
	});

	it('keeps the newer text where the copy changed nothing', () => {
		// A rename that landed, its copy left behind: the text stays the newer one.
		expect(editedFields(copy('Base.', 'Renamed'), now)).toEqual({
			bodyMd: 'Base. Newer.',
			title: 'Renamed'
		});
		expect(editedFields(copy('Base.', ' Old '), now)).toEqual(now);
	});

	it('keeps a title the server took from the copy, puts back one it did not', () => {
		// "Mine" went in a save the page never heard back from.
		const sent = { ...copy('Base.', 'Mine'), titleHashes: [textHash('Old'), textHash('Mine')] };
		// It landed, then the scene was renamed elsewhere: the newer name stays.
		expect(editedFields(sent, now, { titleLanded: true }).title).toBe('Newest');
		// It did not land: the rename goes again, for the conflict check.
		expect(editedFields(sent, now, { titleLanded: false }).title).toBe('Mine');
	});

	it('keeps the copy where the server holds a save it typed back over', () => {
		// "Base. Mine." landed unseen, then the writer deleted back to "Base.".
		expect(editedFields(copy('Base.', 'Old'), { bodyMd: 'Base. Mine.', title: 'Old' })).toEqual({
			bodyMd: 'Base.',
			title: 'Old'
		});
	});
});

describe('unedited', () => {
	// The review centre's rule for its copy, which has no title.
	it('tells a copy that changed nothing from one the writer typed in', () => {
		const base = [textHash('Before.')];
		expect(unedited(base, 'Before.', 'Newer elsewhere.')).toBe(true);
		expect(unedited(base, 'Typed.', 'Newer elsewhere.')).toBe(false);
		// The server holds a save the copy typed back over: the copy counts.
		expect(unedited([...base, textHash('Sent.')], 'Before.', 'Sent.')).toBe(false);
	});
});

describe('stopKeeping', () => {
	it('stops other tabs keeping only on the page this tab’s sign-out landed on', async () => {
		vi.useRealTimers();
		vi.stubGlobal('window', new EventTarget());
		const session = new Map<string, string>();
		vi.stubGlobal('sessionStorage', {
			getItem: (key: string) => session.get(key) ?? null,
			setItem: (key: string, value: string) => session.set(key, value),
			removeItem: (key: string) => session.delete(key)
		});
		// Two tabs: the module loaded twice.
		vi.resetModules();
		const signingOut = await import('./local-copies');
		vi.resetModules();
		const other = await import('./local-copies');
		const { rows, store } = memoryStore();
		const keeper = other.localCopyKeeper<{ bodyMd: string }>({
			account: 'user-1',
			target: 'scene:1',
			store,
			snapshot: () => ({
				data: { bodyMd: 'x' },
				baseHashes: ['abc'],
				order: { source: 's', seq: 1 }
			})
		});
		const told = () => new Promise((resolve) => setTimeout(resolve, 20));
		const keeps = async () => {
			rows.clear();
			keeper.writeNow();
			await keeper.kept();
			return rows.size === 1;
		};
		// The logout request failed: the next page is still signed in.
		signingOut.stopKeeping('user-1', 't1');
		expect(signingOut.signOutLanded('user-1', 't1')).toBeNull();
		await told();
		expect(await keeps()).toBe(true);
		expect(session.size).toBe(0);
		// Cancelled after a failed wipe: nothing to tell.
		signingOut.stopKeeping('user-1', 't2');
		signingOut.stopKeeping(false);
		expect(signingOut.signOutLanded(false, 't2')).toBeNull();
		await told();
		expect(await keeps()).toBe(true);
		// Signed out without this tab's token in the address (no token, another
		// tab's, an old one): an expiry, a revoke or another tab's sign-out, which
		// wipes nothing, and the tab's sign-out is dropped.
		for (const token of [null, 'other-tab', 't2']) {
			signingOut.stopKeeping('user-1', 't3');
			expect(signingOut.signOutLanded(false, token)).toBeNull();
			expect(session.size).toBe(0);
		}
		await told();
		expect(await keeps()).toBe(true);
		// This tab keeps on until the page goes: the writer may stay at the leave prompt.
		const mine = signingOut.localCopyKeeper<{ bodyMd: string }>({
			account: 'user-1',
			target: 'scene:1',
			store,
			snapshot: () => ({
				data: { bodyMd: 'x' },
				baseHashes: ['abc'],
				order: { source: 's', seq: 1 }
			})
		});
		const iKeep = async () => {
			rows.clear();
			mine.writeNow();
			await mine.kept();
			return rows.size === 1;
		};
		let clock = 0;
		vi.spyOn(performance, 'now').mockImplementation(() => clock);
		const key = (repeat: boolean) =>
			window.dispatchEvent(Object.assign(new Event('keydown'), { repeat }));
		signingOut.stopKeeping('user-1', 't4');
		expect(await iKeep()).toBe(true);
		// Right after confirming, or a held key repeating: still going.
		key(false);
		clock = 5000;
		key(true);
		window.dispatchEvent(new Event('pagehide'));
		expect(await iKeep()).toBe(false);
		// Nothing written: the earlier copy does not count as this text kept.
		expect(await mine.kept()).toBe(false);
		// Back from the back-forward cache: it loads again, keeping nothing
		// meanwhile, nor after staying at the reload's leave prompt.
		const reload = vi.fn();
		Object.assign(window, { location: { reload } });
		window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
		expect(reload).toHaveBeenCalled();
		clock = 7000;
		key(false);
		expect(await iKeep()).toBe(false);
		// With no storage for the token, staying keeps nothing either.
		const setItem = sessionStorage.setItem;
		sessionStorage.setItem = () => {
			throw new Error('no storage');
		};
		signingOut.stopKeeping('user-1', 't5');
		sessionStorage.setItem = setItem;
		window.dispatchEvent(new Event('pagehide'));
		clock = 9000;
		key(false);
		expect(await iKeep()).toBe(false);
		// A key pressed while the sign-out is still on its way: kept on...
		signingOut.stopKeeping('user-1', 't6');
		clock = 10_000;
		key(false);
		window.dispatchEvent(new Event('pagehide'));
		expect(await iKeep()).toBe(true);
		// ...and when it lands, its page wipes them, and the other tabs stop.
		expect(signingOut.signOutLanded(false, 't6')).toBe('user-1');
		expect(session.size).toBe(0);
		await told();
		expect(await keeps()).toBe(false);
		// A page rendered signed in before the sign-out, hydrating only now: its
		// session is the one that ended, so nothing is kept again.
		expect(signingOut.signOutLanded('user-1', null)).toBeNull();
		await told();
		expect(await keeps()).toBe(false);
		Object.defineProperty(performance, 'timeOrigin', { value: Date.now(), configurable: true });
		// Another account signs in in some tab: still nothing kept for this one.
		expect(signingOut.signOutLanded('user-2', null)).toBeNull();
		await told();
		expect(await keeps()).toBe(false);
		// The same account signs in again in some tab: the other tab, never
		// reloaded, keeps its copies again.
		expect(signingOut.signOutLanded('user-1', null)).toBeNull();
		await told();
		expect(await keeps()).toBe(true);
		// Stayed, and the sign-out never went: a session that ends later (it
		// expired) lands on a page with no one signed in, and wipes nothing.
		signingOut.stopKeeping('user-1', 't7');
		clock = 20_000;
		key(false);
		expect(signingOut.signOutLanded(false, null)).toBeNull();
		await told();
		expect(await keeps()).toBe(true);
		vi.mocked(performance.now).mockRestore();
	});
});
