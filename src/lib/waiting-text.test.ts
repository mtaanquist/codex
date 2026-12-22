import { describe, expect, it } from 'vitest';
import { waitingMarkdown, waitingWords, type AccountWaiting } from './waiting-text';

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
		expect(md).toContain('## Scene “Dawn” in “The Crossing”\n\nThe ferry left at dawn.');
		expect(md).toContain('## Review edits of scene “Dawn” in “The Crossing”\n\nReviewed text.');
		expect(md).toContain('## Note “Ferry”\n\nFerry\n\nAsk about the ferry.');
		expect(md).toContain(
			'## Note “Ferry” (version kept after a conflict)\n\nFerry\n\nOlder words.'
		);
		expect(md).toContain(
			'## Character, place or lore entry “Ada” in “The Crossing”\n\nAda\n\nTall.\n\nTags: crew'
		);
		expect(md).toContain('## Reply to a review comment\n\nAgreed.');
		expect(md).toContain('## Chapter name\n\nArrival');
		expect(md).toContain('## Could not be saved\n\n_A reply could not be saved._\n\nLost reply.');
		expect(md).toContain('## Scene “Renamed”\n\n_No text, only the title._');
		// Nothing without words: an empty scene, a move, a notice with no text.
		expect(md).not.toContain('A scene moved.');
		expect(md.match(/^## /gm)).toHaveLength(9);
	});

	it('names each earlier sign-in when there are several, and falls back without titles', () => {
		const md = waitingMarkdown([
			one({ copies: [{ target: 'scene:s9', data: { bodyMd: 'Words.' } }] }),
			one({ account: 'a2', copies: [{ target: 'note:n2', data: { bodyMd: 'More.' } }] })
		]);
		expect(md).toContain('# Earlier sign-in 1 of 2');
		expect(md).toContain('## Scene Untitled scene\n\nWords.');
		expect(md).toContain('# Earlier sign-in 2 of 2');
		expect(md).toContain('## Note (untitled)\n\nMore.');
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
