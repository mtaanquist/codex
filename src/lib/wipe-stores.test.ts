import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// wipeStores against a small stand-in for IndexedDB that keeps its rule that
// matters here: a transaction takes requests only while a callback of its own
// runs (and the promises that callback settles), and commits once none are
// left. So a check that awaited anything else before deleting would throw.

type Key = (string | number | Key[])[];
type Entry = { key: Key; value: unknown };

// IndexedDB's key order: numbers, then strings, then arrays.
function cmp(a: unknown, b: unknown): number {
	const rank = (v: unknown) => (Array.isArray(v) ? 2 : typeof v === 'string' ? 1 : 0);
	if (rank(a) !== rank(b)) return rank(a) - rank(b);
	if (!Array.isArray(a)) return a === b ? 0 : (a as string) < (b as string) ? -1 : 1;
	const bs = b as unknown[];
	for (let i = 0; i < Math.min(a.length, bs.length); i++) {
		const c = cmp(a[i], bs[i]);
		if (c) return c;
	}
	return a.length - bs.length;
}

type Range = { lower: Key; upper: Key };
const inRange = (key: Key, r: Range) => cmp(key, r.lower) >= 0 && cmp(key, r.upper) <= 0;

const data: Record<string, Entry[]> = {};
const deleted: [string, Range][] = [];

function fakeDb() {
	return {
		transaction() {
			let active = true;
			let pending = 0;
			const tx = {
				oncomplete: null as null | (() => void),
				onerror: null,
				onabort: null,
				objectStore: (name: string) => ({
					getAll: (r: Range) =>
						request(() => data[name].filter((e) => inRange(e.key, r)).map((e) => e.value)),
					getAllKeys: (r: Range) =>
						request(() => data[name].filter((e) => inRange(e.key, r)).map((e) => e.key)),
					delete: (r: Range) => request(() => void deleted.push([name, r]))
				})
			};
			// Active until the task that runs a callback ends, microtasks included.
			const settle = () =>
				setTimeout(() => {
					active = false;
					if (pending === 0) tx.oncomplete?.();
				});
			function request(run: () => unknown) {
				if (!active) throw new Error('TransactionInactiveError');
				pending++;
				const req = { result: undefined as unknown, onsuccess: null as null | (() => void) };
				setTimeout(() => {
					req.result = run();
					pending--;
					active = true;
					req.onsuccess?.();
					settle();
				});
				return req;
			}
			settle();
			return tx;
		}
	};
}

vi.mock('./local-copies', async (original) => ({
	...(await original<typeof import('./local-copies')>()),
	openLocalDb: async () => fakeDb()
}));

const { wipeStores } = await import('./offline-copy');

beforeEach(() => {
	vi.stubGlobal('IDBKeyRange', { bound: (lower: Key, upper: Key) => ({ lower, upper }) });
	data.unsaved = [
		{ key: ['a1', 'note:n1', 'tab'], value: { target: 'note:n1' } },
		{ key: ['a2', 'note:n2', 'tab'], value: { target: 'note:n2' } }
	];
	data.ops = [{ key: ['a1', 7], value: { seq: 7 } }];
	data.meta = [
		{ key: ['a1', 'cursor'], value: { key: 'cursor' } },
		{ key: ['a1', 'notice:k'], value: { key: 'notice:k' } }
	];
	data.rows = [];
	deleted.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

describe('wipeStores', () => {
	it('reads what waits of that account in the deleting transaction, and keeps all if it changed', async () => {
		const seen: unknown[] = [];
		const wiped = await wipeStores('a1', (now) => {
			seen.push(now);
			return false;
		});
		expect(seen).toEqual([
			{ copies: [{ target: 'note:n1' }], ops: [{ seq: 7 }], notices: [{ key: 'notice:k' }] }
		]);
		expect(wiped).toBe(false);
		expect(deleted).toEqual([]);
	});

	it('deletes every store of that account when nothing changed', async () => {
		expect(await wipeStores('a1', () => true)).toBe(true);
		expect(deleted.map(([name]) => name).sort()).toEqual(['meta', 'ops', 'rows', 'unsaved']);
		expect(deleted.every(([, r]) => cmp(r.lower, ['a1']) === 0)).toBe(true);
	});

	it('the stand-in refuses a request after the transaction went idle', async () => {
		const tx = fakeDb().transaction();
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(() => tx.objectStore('rows').delete({ lower: [], upper: [] })).toThrow();
	});
});
