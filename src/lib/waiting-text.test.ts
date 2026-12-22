import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredWaiting } from './offline-copy';
import {
	discardWaiting,
	mentioned,
	storedStamp,
	waitingMarkdown,
	waitingStamp,
	waitingWords,
	type AccountWaiting
} from './waiting-text';

const mocks = vi.hoisted(() => ({
	whose: 'signed-out' as string,
	locks: new Set<string>(),
	stored: null as StoredWaiting | null
}));
vi.mock('./outbox', async (original) => ({
	...(await original<typeof import('./outbox')>()),
	sessionFor: async () => mocks.whose
}));
vi.mock('./local-copies', async (original) => ({
	...(await original<typeof import('./local-copies')>()),
	heldLocks: async () => mocks.locks
}));
vi.mock('./offline-copy', async (original) => ({
	...(await original<typeof import('./offline-copy')>()),
	// As the real one: deletes only if the check on what is stored passes.
	wipeStores: async (_: string, unchanged: (now: StoredWaiting) => boolean) =>
		unchanged(mocks.stored!)
}));

const one = (over: Partial<AccountWaiting> = {}): AccountWaiting => ({
	account: 'a1',
	copies: [],
	ops: [],
	notices: [],
	scenes: {},
	stories: {},
	...over
});

const kept = one({
	copies: [
		{ target: 'scene:s1', data: { bodyMd: 'The ferry left at dawn.' } },
		{ target: 'review:s1', data: { bodyMd: 'Reviewed text.' } },
		{ target: 'note:n1', data: { title: 'Ferry', bodyMd: 'Ask about the ferry.' } },
		{ target: 'note:n1:held', data: { title: 'Ferry', bodyMd: 'Older words.' } },
		{ target: 'characters:c1:st1', data: { name: 'Ada', bodyMd: 'Tall.', tags: ['crew'] } },
		{ target: 'scene:s2', data: { bodyMd: '  ' } },
		{ target: 'scene:s3', data: { bodyMd: ' ', title: 'Renamed' } }
	],
	ops: [
		{ seq: 1, op: { id: 'o1', type: 'thread.reply', threadId: 't1', body: 'Agreed.' } },
		{ seq: 2, op: { id: 'o2', type: 'scene.move', sceneId: 's1', chapterId: null, afterId: null } },
		{ seq: 3, op: { id: 'o3', type: 'chapter.rename', chapterId: 'ch1', title: 'Arrival' } }
	] as AccountWaiting['ops'],
	notices: [
		{ id: 'x', at: 1, message: 'A reply could not be saved.', text: 'Lost reply.' },
		{ id: 'y', at: 2, message: 'A scene moved.' }
	],
	scenes: { s1: { title: 'Dawn', storyId: 'st1' } },
	stories: { st1: 'The Crossing' }
});

describe('waitingMarkdown', () => {
	it('puts every waiting text under a heading with its title and story', () => {
		const md = waitingMarkdown([kept], new Date('2026-12-22T10:00:00Z'));
		expect(md).toContain('Downloaded 2026-12-22.');
		expect(md).toContain('## Scene “Dawn” in “The Crossing”\n\n```\nThe ferry left at dawn.\n```');
		expect(md).toContain(
			'## Review edits of scene “Dawn” in “The Crossing”\n\n```\nReviewed text.\n```'
		);
		expect(md).toContain('## Note “Ferry”\n\n```\nAsk about the ferry.\n```');
		expect(md).toContain(
			'## Note “Ferry” (version kept after a conflict)\n\n```\nOlder words.\n```'
		);
		expect(md).toContain(
			'## Character, place or lore entry “Ada” in “The Crossing”\n\n```\nTall.\n\nTags: crew\n```'
		);
		expect(md).toContain('## Reply to a review comment\n\n```\nAgreed.\n```');
		expect(md).toContain('## Chapter name\n\n```\nArrival\n```');
		expect(md).toContain(
			'## Could not be saved\n\n_A reply could not be saved._\n\n```\nLost reply.\n```'
		);
		expect(md).toContain('## Scene “Renamed”\n\n_No text, only the title._\n\n## ');
		// Text cleared on the device counts, so the file says so too.
		expect(md).toContain('## Scene Untitled scene\n\n_No text on this device._');
		// Words that look like the file's own headings stay inside their fence.
		const tricky = waitingMarkdown([
			one({ copies: [{ target: 'scene:s4', data: { bodyMd: '## Scene “X”\n```js\n```' } }] })
		]);
		expect(tricky).toContain('````\n## Scene “X”\n```js\n```\n````');
		// Nothing without words: a move, a notice with no text.
		expect(md).not.toContain('A scene moved.');
		expect(md.match(/^## /gm)).toHaveLength(10);
	});

	it('names each earlier sign-in when there are several, and falls back without titles', () => {
		const md = waitingMarkdown([
			one({ copies: [{ target: 'scene:s9', data: { bodyMd: 'Words.' } }] }),
			one({ account: 'a2', copies: [{ target: 'note:n2', data: { bodyMd: 'More.' } }] })
		]);
		expect(md).toContain('# Earlier sign-in 1 of 2');
		expect(md).toContain('## Scene Untitled scene\n\n```\nWords.\n```');
		expect(md).toContain('# Earlier sign-in 2 of 2');
		expect(md).not.toContain('no words of their own');
		expect(md).toContain('## Note (untitled)\n\n```\nMore.\n```');
	});

	it('keeps a title on its heading line, and says when nothing has words', () => {
		const md = waitingMarkdown([
			one({ copies: [{ target: 'note:n3', data: { title: 'Act\n# 2 \\ end', bodyMd: 'x' } }] })
		]);
		expect(md).toContain('## Note “Act # 2 \\\\ end”\n\n```\nx\n```');
		const marked = waitingMarkdown([
			one({ copies: [{ target: 'note:n4', data: { title: '*a* _b_ <i> `c` [d]', bodyMd: 'y' } }] })
		]);
		expect(marked).toContain('## Note “\\*a\\* \\_b\\_ \\<i\\> \\`c\\` \\[d\\]”');
		const plain = waitingMarkdown([
			one({ copies: [{ target: 'note:n5', data: { title: "Ada's notes. (1)", bodyMd: 'z' } }] })
		]);
		expect(plain).toContain("## Note “Ada's notes. (1)”");
		expect(waitingMarkdown([])).toContain('Nothing is waiting');
		const wordless = one({
			ops: [
				{ seq: 1, op: { id: 'o', type: 'scene.trash', sceneId: 's1' } }
			] as AccountWaiting['ops']
		});
		expect(waitingMarkdown([wordless])).toContain('no words of their own');
	});

	it('keeps a note that is only a title, and an entry that is only a name', () => {
		const md = waitingMarkdown([
			one({
				copies: [
					{ target: 'note:n5', data: { title: 'Only a title', bodyMd: '' } },
					{ target: 'places:p1:st1', data: { name: 'Harbour', bodyMd: ' ', tags: [] } }
				]
			})
		]);
		expect(md).toContain('## Note “Only a title”\n\n```\nOnly a title\n```');
		expect(md).toContain('## Character, place or lore entry “Harbour”\n\n```\nHarbour\n```');
		expect(md).not.toContain('no words of their own');
	});
});

describe('mentioned', () => {
	it('leaves out an account holding only notices without words', () => {
		const wordless = one({
			account: 'a2',
			notices: [{ id: 'k', at: 1, message: 'A scene moved.' }]
		});
		const worded = one({ notices: [{ id: 'k', at: 1, message: 'm', text: 'Lost.' }] });
		expect(mentioned([wordless, worded])).toEqual([worded]);
	});
});

describe('waitingWords', () => {
	it('counts as signing out does, across accounts', () => {
		expect(waitingWords([kept, one({ copies: [{ target: 'note:n2', data: {} }] })])).toBe(
			'3 scenes, 2 notes, 1 character, place or lore entry and 3 other changes'
		);
		expect(waitingWords([one()])).toBe('');
	});
});

describe('discardWaiting', () => {
	const copy = { target: 'note:n1', source: 'tab', savedAt: 5, data: { bodyMd: 'x' } };
	const gathered = one({
		copies: [copy],
		ops: [
			{ seq: 7, op: { id: 'o', type: 'thread.reply', threadId: 't', body: 'b' } }
		] as AccountWaiting['ops'],
		notices: [{ id: 'k', at: 1, message: 'm', text: 't' }]
	});
	const confirmed = waitingStamp(gathered);
	const stored = (over: Partial<StoredWaiting> = {}): StoredWaiting => ({
		copies: [copy],
		ops: [
			{ account: 'a1', seq: 7, op: { id: 'o', type: 'thread.reply', threadId: 't', body: 'b' } }
		],
		notices: [
			{ account: 'a1', key: 'notice:k', value: { id: 'k', at: 1, message: 'm', text: 't' } }
		],
		...over
	});
	beforeEach(() => {
		mocks.whose = 'signed-out';
		mocks.locks = new Set();
		mocks.stored = stored();
	});

	it('discards what was confirmed, still stored as it was', async () => {
		expect(storedStamp(stored())).toBe(confirmed);
		expect(await discardWaiting('a1', confirmed)).toBe('wiped');
		mocks.whose = 'elsewhere';
		expect(await discardWaiting('a1', confirmed)).toBe('wiped');
	});

	it('counts a damaged row the same as gathering did, so it does not block the discard', async () => {
		// Gathering skipped these (idbOutbox.ops, notices): so does the check.
		mocks.stored = stored({
			ops: [
				{ account: 'a1', seq: 7, op: { id: 'o', type: 'thread.reply', threadId: 't', body: 'b' } },
				null,
				{ account: 'a1', seq: 9, op: null }
			],
			notices: [
				{ account: 'a1', key: 'notice:k', value: { id: 'k', at: 1, message: 'm', text: 't' } },
				{ account: 'a1', key: 'notice:z', value: 'garbled' }
			]
		});
		expect(await discardWaiting('a1', confirmed)).toBe('wiped');
	});

	it('keeps it all when anything changed, or the account may be writing', async () => {
		mocks.stored = stored({ copies: [{ ...copy, savedAt: 6 }] });
		expect(await discardWaiting('a1', confirmed)).toBe('changed');
		mocks.stored = stored({
			ops: [
				{ account: 'a1', seq: 7, op: { id: 'o', type: 'thread.reply', threadId: 't', body: 'b' } },
				{
					...{
						account: 'a1',
						seq: 7,
						op: { id: 'o', type: 'thread.reply', threadId: 't', body: 'b' }
					},
					seq: 8
				}
			]
		});
		expect(await discardWaiting('a1', confirmed)).toBe('changed');
		mocks.stored = stored();
		mocks.whose = 'mine';
		expect(await discardWaiting('a1', confirmed)).toBe('signed-in');
		mocks.whose = 'unknown';
		expect(await discardWaiting('a1', confirmed)).toBe('unknown');
		mocks.whose = 'signed-out';
		for (const lock of ['codex-local:tab', 'note:n2']) {
			mocks.locks = new Set(['codex-sync:a1', lock]);
			expect(await discardWaiting('a1', confirmed)).toBe('editing');
		}
	});

	it('keeps it all when another tab holds the sync lock too long', async () => {
		const request = () => Promise.reject(new DOMException('slow', 'TimeoutError'));
		vi.stubGlobal('navigator', { locks: { request } });
		try {
			expect(await discardWaiting('a1', confirmed)).toBe('syncing');
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
