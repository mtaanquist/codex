import { describe, it, expect } from 'vitest';
import { booksBeforeLastAppearance, canonForBook, type OrderedStory } from './series';

// Reading order: saga a1, a2, a3; side b1, b2; then lone.
const order: OrderedStory[] = [
	{ id: 'a1', seriesId: 'a', readable: true },
	{ id: 'a2', seriesId: 'a', readable: true },
	{ id: 'a3', seriesId: 'a', readable: true },
	{ id: 'b1', seriesId: 'b', readable: true },
	{ id: 'b2', seriesId: 'b', readable: false },
	{ id: 'lone', seriesId: null, readable: true }
];

describe('canonForBook', () => {
	it('keeps everything but the later books of the focus series', () => {
		const keep = canonForBook(order, 'a2');
		expect(order.map((s) => s.id).filter(keep)).toEqual(['a1', 'a2', 'b1', 'b2', 'lone']);
	});

	it('keeps everything for a story in no series, or one it does not know', () => {
		for (const focus of ['lone', 'missing']) {
			expect(order.map((s) => s.id).filter(canonForBook(order, focus))).toHaveLength(6);
		}
	});
});

describe('booksBeforeLastAppearance', () => {
	it('gives every readable book before the last one appeared in, per series', () => {
		expect(booksBeforeLastAppearance(order, ['a1', 'a3', 'b2', 'lone'])).toEqual([
			'a1',
			'a2',
			'b1'
		]);
	});

	it('gives none for one book per series, or a story in no series', () => {
		expect(booksBeforeLastAppearance(order, ['a1', 'b1', 'lone'])).toEqual([]);
	});

	it('skips an unreadable book', () => {
		expect(
			booksBeforeLastAppearance(
				order.map((s) => (s.id === 'a1' ? { ...s, readable: false } : s)),
				['a1', 'a3']
			)
		).toEqual(['a2']);
	});
});
