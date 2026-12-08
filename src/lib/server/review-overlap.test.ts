import { describe, it, expect } from 'vitest';
import { areasLabel, overlappingReviews, type ReviewRequest } from './review-overlap';
import type { RunningAssistantJob } from './running-jobs';

function job(over: Partial<RunningAssistantJob>): RunningAssistantJob {
	return {
		id: 'j',
		kind: 'review',
		mode: 'full',
		storyId: 's',
		chapterId: null,
		sceneId: null,
		universeId: null,
		title: 'Saltglass',
		startedAt: '2026-12-08T00:00:00.000Z',
		categories: [],
		...over
	};
}

const request = (over: Partial<ReviewRequest> = {}): ReviewRequest => ({
	storyId: 's',
	universeId: 'u',
	categories: [],
	...over
});

const overlaps = (j: Partial<RunningAssistantJob>, r: Partial<ReviewRequest> = {}) =>
	overlappingReviews([job(j)], request(r));

describe('overlappingReviews', () => {
	it('matches a whole story against one of its chapters, both ways', () => {
		expect(overlaps({}, { chapterId: 'c' })).toHaveLength(1);
		expect(overlaps({ chapterId: 'c' }, {})).toHaveLength(1);
	});

	it('keeps two different chapters, or two stories, apart', () => {
		expect(overlaps({ chapterId: 'a' }, { chapterId: 'b' })).toEqual([]);
		expect(overlaps({ storyId: 'other' })).toEqual([]);
	});

	it('needs the areas to overlap', () => {
		expect(overlaps({ categories: ['prose'] }, { categories: ['mechanics'] })).toEqual([]);
		expect(
			overlaps({ categories: ['prose', 'lore'] }, { categories: ['mechanics', 'lore'] })
		).toHaveLength(1);
		// The general pass can touch anything a copyedit checks.
		expect(overlaps({ categories: [] }, { categories: ['mechanics'] })).toHaveLength(1);
		expect(overlaps({ categories: ['mechanics'] }, { categories: [] })).toHaveLength(1);
		expect(overlaps({ categories: ['queries'] }, { categories: ['lore'] })).toEqual([]);
		// The general pass does not raise fact queries (#2332).
		expect(overlaps({ categories: [] }, { categories: ['queries'] })).toEqual([]);
		expect(overlaps({ categories: ['queries'] }, { categories: [] })).toEqual([]);
		expect(overlaps({ categories: [] }, { categories: ['queries', 'prose'] })).toHaveLength(1);
	});

	it('counts a continuity check against lore only', () => {
		const continuity = { mode: 'continuity' as const, categories: [] };
		expect(overlaps(continuity, { categories: ['lore'] })).toHaveLength(1);
		expect(overlaps(continuity, { categories: ['prose'] })).toEqual([]);
		expect(overlaps(continuity, { categories: [] })).toEqual([]);
	});

	it('reaches every story in a universe check, and no other universe', () => {
		const universe = { mode: 'continuity' as const, storyId: null, universeId: 'u' };
		expect(overlaps(universe, { categories: ['lore'] })).toMatchObject([{ same: false }]);
		expect(overlaps({ ...universe, universeId: 'v' }, { categories: ['lore'] })).toEqual([]);
	});

	it('marks the identical review as the same, and a pattern pass as different', () => {
		expect(overlaps({ categories: ['prose'] }, { categories: ['prose'] })).toMatchObject([
			{ same: true }
		]);
		expect(
			overlaps({ categories: ['prose'], patterns: 'chapter' }, { categories: ['prose'] })
		).toMatchObject([{ same: false }]);
	});

	it('leaves other kinds of job out', () => {
		expect(overlaps({ kind: 'summaries' })).toEqual([]);
	});
});

describe('areasLabel', () => {
	it('names what a review checks in the window words', () => {
		expect(areasLabel(job({ categories: [] }))).toBe('general notes');
		expect(areasLabel(job({ categories: ['mechanics', 'prose', 'lore'] }))).toBe(
			'spelling and grammar, prose and style, entities and lore'
		);
		expect(areasLabel(job({ categories: ['prose'], patterns: 'book' }))).toBe(
			'prose and style, habits that repeat in the prose'
		);
		expect(areasLabel(job({ mode: 'continuity' }))).toBe('continuity between the scenes');
		expect(areasLabel(job({ categories: ['queries'] }))).toBe('fact and canon queries');
	});
});
