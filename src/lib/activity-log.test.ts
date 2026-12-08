import { describe, expect, it } from 'vitest';
import { itemDayChanges } from './activity-log';

describe('itemDayChanges', () => {
	it('diffs the first day in the window against the count from before it', () => {
		const rows = itemDayChanges(
			[{ kind: 'scene', id: 'a', day: '2026-06-04', words: 1200 }],
			new Map([['scene:a', 1000]])
		);
		expect(rows).toEqual([{ kind: 'scene', id: 'a', day: '2026-06-04', words: 1200, change: 200 }]);
	});

	it('marks the first save on record instead of counting its whole text', () => {
		const [row] = itemDayChanges(
			[{ kind: 'note', id: 'n', day: '2026-06-04', words: 40 }],
			new Map()
		);
		expect(row.change).toBeNull();
	});

	it('chains day over day per item, and keeps kinds with the same id apart', () => {
		const rows = itemDayChanges(
			[
				{ kind: 'scene', id: 'a', day: '2026-06-03', words: 500 },
				{ kind: 'scene', id: 'a', day: '2026-06-05', words: 450 },
				{ kind: 'note', id: 'a', day: '2026-06-05', words: 10 }
			],
			new Map([['scene:a', 200]])
		);
		expect(rows.map((row) => [row.kind, row.day, row.change])).toEqual([
			['scene', '2026-06-05', -50],
			['note', '2026-06-05', null],
			['scene', '2026-06-03', 300]
		]);
	});
});
