import { describe, it, expect } from 'vitest';
import { offlineStory, pageFrom, readingOrder, stepMove } from './offline-view';
import type { SyncOp } from './server/sync-ops';

const rows = [
	{ kind: 'stories', value: { id: 'st', title: 'Tale' } },
	{ kind: 'chapters', value: { id: 'c2', position: 2, title: 'Two' } },
	{ kind: 'chapters', value: { id: 'c1', position: 1, title: 'One' } },
	{ kind: 'scenes', value: { id: 'a', chapterId: 'c1', globalPosition: 1, bodyMd: 'A' } },
	{ kind: 'scenes', value: { id: 'b', chapterId: 'c1', globalPosition: 2, bodyMd: 'B' } },
	{ kind: 'scenes', value: { id: 'c', chapterId: 'c2', globalPosition: 3, bodyMd: 'C' } },
	{ kind: 'scenes', value: { id: 'z', chapterId: 'c2', globalPosition: 4, deletedAt: 'x' } },
	{
		kind: 'reviews',
		value: {
			sceneId: 'a',
			threads: [{ id: 't1', suggestionId: null, resolvedAt: null, comments: [] }],
			suggestions: [{ id: 'g1', sceneId: 'a', status: 'pending' }]
		}
	}
];
let n = 0;
const op = (fields: Record<string, unknown>) =>
	({ id: `op${++n}`, storyId: 'st', ...fields }) as SyncOp;
const ids = (view: NonNullable<ReturnType<typeof offlineStory>>) =>
	readingOrder(view).map((scene) => scene.id);

describe('offlineStory', () => {
	it('orders chapters and scenes, and keeps the trash apart', () => {
		const view = offlineStory('st', rows, [])!;
		expect(view.chapters.map((c) => c.id)).toEqual(['c1', 'c2']);
		expect(ids(view)).toEqual(['a', 'b', 'c']);
		expect(view.scenes.get('z')!.trashed).toBe(true);
	});

	it('lays queued changes on top, the way the server applies them', () => {
		const view = offlineStory('st', rows, [
			op({ type: 'chapter.create', chapterId: 'c3', title: 'Three' }),
			op({ type: 'scene.create', sceneId: 'n', chapterId: 'c3' }),
			op({ type: 'scene.move', sceneId: 'a', chapterId: 'c2', afterId: 'c' }),
			op({ type: 'scene.move', sceneId: 'b', chapterId: 'c2', afterId: 'gone' }),
			op({ type: 'scene.trash', sceneId: 'c' }),
			op({ type: 'scene.restore', sceneId: 'z' }),
			op({ type: 'chapter.move', chapterId: 'c3', afterId: null }),
			op({ type: 'chapter.rename', chapterId: 'c1', title: 'First' }),
			op({ type: 'thread.reply', threadId: 't1', body: 'Yes' }),
			op({ type: 'thread.resolve', threadId: 't1' }),
			op({ type: 'suggestion.reply', suggestionId: 'g1', body: 'Hm' }),
			op({ type: 'suggestion.reject', suggestionId: 'g1' }),
			// Another story's change is not this one's.
			{ ...op({ type: 'scene.trash', sceneId: 'b' }), storyId: 'other' }
		])!;
		expect(view.chapters.map((c) => [c.id, c.title])).toEqual([
			['c3', 'Three'],
			['c1', 'First'],
			['c2', 'Two']
		]);
		expect(ids(view)).toEqual(['n', 'a', 'b', 'z']);
		expect(view.scenes.get('c')!.trashed).toBe(true);
		const review = view.reviews.get('a')!;
		expect(review.threads[0].comments.map((c) => c.body)).toEqual(['Yes']);
		expect(review.threads[0].resolvedAt).not.toBeNull();
		expect(review.threads[1]).toMatchObject({ suggestionId: 'g1' });
		expect(review.suggestions[0].status).toBe('rejected');
	});

	it('shows nothing for a story in the trash', () => {
		expect(offlineStory('st', [{ kind: 'stories', value: { id: 'st', deletedAt: 'x' } }], [])).toBe(
			null
		);
	});
});

describe('stepMove', () => {
	it('moves within a chapter and across its edges', () => {
		const view = offlineStory('st', rows, [])!;
		expect(stepMove(view, 'b', -1)).toEqual({ chapterId: 'c1', afterId: null });
		expect(stepMove(view, 'a', 1)).toEqual({ chapterId: 'c1', afterId: 'b' });
		expect(stepMove(view, 'b', 1)).toEqual({ chapterId: 'c2', afterId: null });
		expect(stepMove(view, 'c', -1)).toEqual({ chapterId: 'c1', afterId: 'b' });
		expect(stepMove(view, 'a', -1)).toBe(null);
		// The last chapter's last scene moves out of any chapter.
		expect(stepMove(view, 'c', 1)).toEqual({ chapterId: null, afterId: null });
	});
});

describe('pageFrom', () => {
	const at = (from: string) => pageFrom(from, 'https://codex.test', '/');
	it('reads a story pane and scene, the library, and another page', () => {
		expect(at('/stories/s1/review?scene=x')).toEqual({ story: 's1', scene: 'x', pane: 'review' });
		expect(at('/')).toEqual({ story: null, scene: null, pane: null });
		expect(at('/settings?tab=a')).toMatchObject({ from: '/settings?tab=a' });
	});
	it('never leads off the site', () => {
		for (const from of [
			'/.//evil.test',
			'//evil.test/x',
			'https://evil.test/x',
			'/\\evil.test',
			'http://['
		]) {
			expect(at(from)).toEqual({ story: null, scene: null, pane: null });
		}
	});
});
