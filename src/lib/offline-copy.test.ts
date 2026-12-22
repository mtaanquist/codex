import { describe, it, expect, vi } from 'vitest';
import {
	copyRow,
	entryCopyStory,
	goneEntryNotice,
	pageWrite,
	RetryLaterError,
	signedOut,
	SignedOutError,
	syncDown,
	waitingScenes,
	whileSyncYields,
	wipeAccount,
	type ChangesPage,
	type CopyRow,
	type CopyStore
} from './offline-copy';

// The device database as Maps, with the same all-or-nothing page write.
function memoryStore() {
	const rows = new Map<string, CopyRow>();
	const cursors = new Map<string, string>();
	const filling = new Map<string, number>();
	const key = (account: string, kind: string, id: string) => `${account}|${kind}|${id}`;
	const store: CopyStore = {
		cursor: async (account) => cursors.get(account) ?? null,
		filling: async (account) => filling.get(account) ?? null,
		apply: async (account, write) => {
			const mine = () => [...rows.entries()].filter(([, row]) => row.account === account);
			if (write.clear) for (const [k] of mine()) rows.delete(k);
			for (const row of write.put) rows.set(key(account, row.kind, row.id), row);
			for (const { kind, id } of write.drop) rows.delete(key(account, kind, id));
			for (const storyId of write.dropStories)
				for (const [k, row] of mine()) if (row.storyId === storyId) rows.delete(k);
			cursors.set(account, write.cursor);
			if (write.filling !== undefined) filling.set(account, write.filling);
			else filling.delete(account);
		},
		list: async (account, kind) =>
			[...rows.values()].filter((row) => row.account === account && row.kind === kind),
		story: async (account, storyId) =>
			[...rows.values()].filter((row) => row.account === account && row.storyId === storyId)
	};
	return { rows, cursors, store };
}

const page = (extra: Partial<ChangesPage>): ChangesPage => ({
	cursor: 'c',
	more: false,
	reset: false,
	deleted: [],
	...extra
});

// A fetch that answers each call with the next page, recording the URLs.
function server(pages: ChangesPage[]) {
	const urls: string[] = [];
	const fetcher = (async (url: string) => {
		urls.push(url);
		return Response.json(pages.shift());
	}) as unknown as typeof fetch;
	return { urls, fetcher };
}

describe('pageWrite', () => {
	it('keys rows by kind and id, and a story by its own id', () => {
		const write = pageWrite(
			'a',
			page({
				stories: [{ id: 's1', title: 'One' }],
				scenes: [{ id: 'x1', storyId: 's1', bodyMd: 'Hi' }],
				reviews: [{ sceneId: 'x1', storyId: 's1', threads: [] }],
				characters: [{ id: 'c1', name: 'Ann' }]
			}),
			false
		);
		expect(write.put.map((row) => [row.kind, row.id, row.storyId])).toEqual([
			['stories', 's1', 's1'],
			['scenes', 'x1', 's1'],
			['reviews', 'x1', 's1'],
			['characters', 'c1', '']
		]);
		expect(write.clear).toBe(false);
	});

	it('drops a deleted scene with its notes, and a story with everything in it', () => {
		const write = pageWrite(
			'a',
			page({
				deleted: [
					{ kind: 'scene', id: 'x1' },
					{ kind: 'story', id: 's2' },
					{ kind: 'something-new', id: 'z' }
				]
			}),
			false
		);
		expect(write.drop).toEqual([
			{ kind: 'scenes', id: 'x1' },
			{ kind: 'reviews', id: 'x1' },
			{ kind: 'stories', id: 's2' }
		]);
		expect(write.dropStories).toEqual(['s2']);
	});

	it('clears the copy on a first fill and on a reset', () => {
		expect(pageWrite('a', page({}), true).clear).toBe(true);
		expect(pageWrite('a', page({ reset: true }), false).clear).toBe(true);
	});
});

describe('syncDown', () => {
	it('fills in pages, keeping the cursor of each, and asks from it next time', async () => {
		const { store, rows, cursors } = memoryStore();
		const first = server([
			page({ cursor: 'p1', more: true, stories: [{ id: 's1' }] }),
			page({ cursor: 'done1', scenes: [{ id: 'x1', storyId: 's1', bodyMd: 'A' }] })
		]);
		await syncDown('a', store, first.fetcher);
		expect(first.urls).toEqual([
			'/api/sync/changes?account=a',
			'/api/sync/changes?account=a&cursor=p1'
		]);
		expect(cursors.get('a')).toBe('done1');
		expect(rows.size).toBe(2);

		const next = server([
			page({
				cursor: 'done2',
				scenes: [{ id: 'x1', storyId: 's1', bodyMd: 'B' }],
				deleted: [{ kind: 'story', id: 's1' }]
			})
		]);
		await syncDown('a', store, next.fetcher);
		expect(next.urls).toEqual(['/api/sync/changes?account=a&cursor=done1']);
		// The story went, and its scene with it.
		expect(rows.size).toBe(0);
	});

	it('stops a fill after its page while this tab signs out, and goes on from there', async () => {
		const { store, cursors } = memoryStore();
		const first = server([
			page({ cursor: 'p1', more: true, stories: [{ id: 's1' }] }),
			page({ cursor: 'done1' })
		]);
		await whileSyncYields(() => syncDown('a', store, first.fetcher));
		expect(first.urls).toEqual(['/api/sync/changes?account=a']);
		expect(cursors.get('a')).toBe('p1');
	});

	it('replaces the copy on a reset, and leaves other accounts alone', async () => {
		const { store, rows } = memoryStore();
		await syncDown('b', store, server([page({ stories: [{ id: 'theirs' }] })]).fetcher);
		await syncDown('a', store, server([page({ stories: [{ id: 'old' }] })]).fetcher);
		await syncDown('a', store, server([page({ reset: true, stories: [{ id: 'new' }] })]).fetcher);
		expect([...rows.values()].map((row) => `${row.account}:${row.id}`).sort()).toEqual([
			'a:new',
			'b:theirs'
		]);
	});

	it('sweeps for notes and entries deleted for good on the last page of a fill only', async () => {
		const { store } = memoryStore();
		const sweeps: (number | undefined)[] = [];
		const apply = store.apply;
		store.apply = async (account, write) => {
			sweeps.push(write.sweep);
			await apply(account, write);
		};
		const pages = [page({ cursor: 'p1', more: true }), page({ cursor: 'p2' })];
		await syncDown('a', store, server(pages).fetcher);
		// After that, a change with no reset; then a reset in two pages.
		await syncDown('a', store, server([page({ cursor: 'p3' })]).fetcher);
		const reset = [page({ cursor: 'p4', more: true, reset: true }), page({ cursor: 'p5' })];
		await syncDown('a', store, server(reset).fetcher);
		// A fill cut short sweeps when a later sync finishes it.
		const cut = server([page({ cursor: 'p6', more: true, reset: true })]);
		await expect(syncDown('a', store, cut.fetcher)).rejects.toThrow();
		await syncDown('a', store, server([page({ cursor: 'p7' })]).fetcher);
		const at = expect.any(Number);
		expect(sweeps).toEqual([undefined, at, undefined, undefined, at, undefined, at]);
		// The sweep spares copies saved since the fill began, the cut one's start.
		const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
		await expect(
			syncDown('a', store, server([page({ cursor: 'p8', more: true, reset: true })]).fetcher)
		).rejects.toThrow();
		now.mockReturnValue(2000);
		await syncDown('a', store, server([page({ cursor: 'p9' })]).fetcher);
		now.mockRestore();
		expect(sweeps.at(-1)).toBe(1000);
	});

	it('keeps the pages it got when a later one fails, and goes on from there', async () => {
		const { store, cursors } = memoryStore();
		const fetcher = (async (url: string) =>
			url.includes('p1')
				? new Response('down', { status: 503 })
				: Response.json(page({ cursor: 'p1', more: true }))) as unknown as typeof fetch;
		await expect(syncDown('a', store, fetcher)).rejects.toThrow('503');
		expect(cursors.get('a')).toBe('p1');
	});

	it('writes nothing when the session is another account’s', async () => {
		const { store, rows } = memoryStore();
		const fetcher = (async () =>
			Response.json({ wrongAccount: true }, { status: 409 })) as unknown as typeof fetch;
		await expect(syncDown('a', store, fetcher)).rejects.toThrow('409');
		expect(rows.size).toBe(0);
	});

	it('tells when to ask again when throttled', async () => {
		const { store } = memoryStore();
		const fetcher = (async () =>
			new Response('', {
				status: 429,
				headers: { 'Retry-After': '42' }
			})) as unknown as typeof fetch;
		await expect(syncDown('a', store, fetcher)).rejects.toMatchObject({ seconds: 42 });
		await expect(syncDown('a', store, fetcher)).rejects.toBeInstanceOf(RetryLaterError);
	});

	it('stops at the sign-in page', async () => {
		const { store } = memoryStore();
		const login = new Response('<html>', { status: 200 });
		Object.defineProperty(login, 'redirected', { value: true });
		Object.defineProperty(login, 'url', { value: 'http://x/login' });
		expect(signedOut(login)).toBe(true);
		const fetcher = (async () => login) as unknown as typeof fetch;
		await expect(syncDown('a', store, fetcher)).rejects.toBeInstanceOf(SignedOutError);
	});
});

describe('goneEntryNotice', () => {
	it('keeps the words of an entry deleted elsewhere', () => {
		const notice = goneEntryNotice({
			target: 'characters:c1:s1',
			savedAt: 5,
			data: {
				name: 'Ada',
				tags: ['x'],
				summaryMd: null,
				bodyMd: 'Rows the ferry.',
				details: [{ label: 'Age', value: '40' }, { label: 'Eyes', value: ' ' }, { label: 'Home' }],
				storyNotesMd: ''
			}
		});
		expect(notice.message).toMatch(/^“Ada” was deleted elsewhere/);
		expect(notice.text).toBe('Ada\n\nAge: 40\n\nRows the ferry.');
		expect(notice.id).toBe('gone:characters:c1:s1:5');
	});

	it('keeps the words of a note deleted elsewhere', () => {
		const notice = goneEntryNotice({
			target: 'note:n1',
			savedAt: 7,
			data: { title: null, bodyMd: 'Ask about the ferry.' }
		});
		expect(notice.message).toMatch(/^A note was deleted elsewhere/);
		expect(notice.text).toBe('Ask about the ferry.');
	});
});

describe('copyRow', () => {
	it('names the row a note or entry copy is of, and nothing for a scene', () => {
		expect(copyRow('note:n1')).toEqual(['notes', 'n1']);
		expect(copyRow('note:n1:held')).toEqual(['notes', 'n1']);
		expect(copyRow('lore:l1:s1:held')).toEqual(['lore', 'l1']);
		expect(copyRow('characters:c1:s1')).toEqual(['characters', 'c1']);
		expect(copyRow('scene:x')).toBeNull();
		expect(copyRow('review:x')).toBeNull();
	});
});

describe('entryCopyStory', () => {
	it('names the story an entry copy was opened in, held or not', () => {
		expect(entryCopyStory('characters:c1:s1')).toBe('s1');
		expect(entryCopyStory('lore:l1:s1:held')).toBe('s1');
		expect(entryCopyStory('characters:c1:')).toBeNull();
		expect(entryCopyStory('note:n1')).toBeNull();
		expect(entryCopyStory('scene:x')).toBeNull();
	});
});

describe('waitingScenes', () => {
	it("keeps the rows of scenes whose text waits, each account's own", () => {
		const keys = waitingScenes([
			{ account: 'a', target: 'scene:s1' },
			{ account: 'a', target: 'review:s2' },
			{ account: 'b', target: 'scene:s3' },
			{ account: 'a', target: 'note:n1' },
			{ target: 'scene:s4' },
			null
		]);
		expect([...keys].map((key) => JSON.parse(key))).toEqual([
			['a', 'scenes', 's1'],
			['a', 'scenes', 's2'],
			['b', 'scenes', 's3']
		]);
	});
});

describe('wipeAccount', () => {
	it('wipes in the sync lock, so no sync writes a page after it', async () => {
		const request = vi.fn((_name: string, _options: unknown, run: () => Promise<void>) => run());
		vi.stubGlobal('navigator', { locks: { request } });
		// No device database here: the wipe itself fails, inside the lock.
		await expect(wipeAccount('a1')).rejects.toThrow();
		expect(request).toHaveBeenCalledWith('codex-sync:a1', expect.anything(), expect.any(Function));
		vi.unstubAllGlobals();
	});

	it('wipes nothing once in the lock when the account signed in again meanwhile', async () => {
		const request = vi.fn((_name: string, _options: unknown, run: () => Promise<void>) => run());
		vi.stubGlobal('navigator', { locks: { request } });
		// No release recorded: it would fail on the missing device database if it went on.
		await expect(wipeAccount('a1', undefined, true)).resolves.toBeUndefined();
		expect(request).toHaveBeenCalled();
		vi.unstubAllGlobals();
	});
});
