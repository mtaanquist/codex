import { describe, it, expect } from 'vitest';
import { bookLabel, groupBySeries, movedOrder } from './series';

const story = (id: string, seriesId: string | null) => ({ id, seriesId });

describe('groupBySeries', () => {
	it('groups by series in the given order, numbers each, and keeps the rest after', () => {
		const result = groupBySeries(
			[
				{ id: 'a', title: 'Alpha' },
				{ id: 'b', title: 'Beta' },
				{ id: 'c', title: 'Empty' }
			],
			[story('1', 'b'), story('2', null), story('3', 'a'), story('4', 'b')]
		);
		expect(result.groups).toEqual([
			{ series: { id: 'a', title: 'Alpha' }, stories: [{ id: '3', seriesId: 'a', number: 1 }] },
			{
				series: { id: 'b', title: 'Beta' },
				stories: [
					{ id: '1', seriesId: 'b', number: 1 },
					{ id: '4', seriesId: 'b', number: 2 }
				]
			}
		]);
		expect(result.loose).toEqual([story('2', null)]);
	});

	it('treats a story in an unknown series as outside any', () => {
		expect(groupBySeries([], [story('1', 'x')]).loose).toEqual([story('1', 'x')]);
	});
});

describe('movedOrder', () => {
	it('swaps with the neighbour and stops at the ends', () => {
		expect(movedOrder(['a', 'b', 'c'], 1, -1)).toEqual(['b', 'a', 'c']);
		expect(movedOrder(['a', 'b', 'c'], 1, 1)).toEqual(['a', 'c', 'b']);
		expect(movedOrder(['a', 'b'], 0, -1)).toEqual(['a', 'b']);
		expect(movedOrder(['a', 'b'], 1, 1)).toEqual(['a', 'b']);
	});
});

it('bookLabel reads as a sentence fragment', () => {
	expect(bookLabel(2, 'The Long Road')).toBe('Book 2 of The Long Road');
});
