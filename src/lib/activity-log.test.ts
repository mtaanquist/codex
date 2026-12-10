import { describe, expect, it } from 'vitest';
import { eventSentence, itemDayChanges, OUT_OF_SERIES } from './activity-log';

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

describe('eventSentence', () => {
	const base = { actorName: null, previousTitle: null, destination: null };

	it('names who made a change the writer accepted', () => {
		expect(eventSentence({ ...base, action: 'edited', actor: 'assistant' })).toBe(
			'Changed by the Assistant. You accepted the change.'
		);
		expect(eventSentence({ ...base, action: 'drafted', actor: 'app', actorName: 'Quill' })).toBe(
			'Drafted by Quill. You kept the draft.'
		);
		expect(
			eventSentence({ ...base, action: 'edited', actor: 'reviewer', actorName: 'Robin' })
		).toBe('Changed by Robin (reviewer). You accepted the change.');
		expect(eventSentence({ ...base, action: 'created', actor: 'app' })).toBe(
			'Suggested by a connected app. You added it.'
		);
	});

	it('counts a run of accepted edits shown as one row', () => {
		expect(
			eventSentence({ ...base, action: 'edited', actor: 'reviewer', actorName: 'Robin', count: 40 })
		).toBe('Changed by Robin (reviewer) 40 times. You accepted the changes.');
		expect(eventSentence({ ...base, action: 'edited', actor: 'assistant', count: 1 })).toBe(
			'Changed by the Assistant. You accepted the change.'
		);
	});

	it('gives the old name of a rename and where a move went', () => {
		expect(
			eventSentence({ ...base, action: 'renamed', actor: 'writer', previousTitle: 'Old' })
		).toBe('Renamed by you, from "Old".');
		expect(
			eventSentence({ ...base, action: 'moved', actor: 'writer', destination: 'Arrival' })
		).toBe('Moved by you, to Arrival.');
		expect(eventSentence({ ...base, action: 'moved', actor: 'writer' })).toBe('Moved by you.');
		expect(
			eventSentence({ ...base, action: 'moved', actor: 'writer', destination: OUT_OF_SERIES })
		).toBe('Moved by you, out of its series.');
	});

	it('tells the trash, a delete for good and a merge apart', () => {
		expect(eventSentence({ ...base, action: 'trashed', actor: 'writer' })).toBe(
			'Moved to the trash by you.'
		);
		expect(eventSentence({ ...base, action: 'destroyed', actor: 'writer' })).toBe(
			'Deleted for good by you.'
		);
		expect(
			eventSentence({ ...base, action: 'merged', actor: 'writer', destination: 'Dockside' })
		).toBe('Merged by you into "Dockside".');
		expect(eventSentence({ ...base, action: 'merged', actor: 'writer' })).toBe(
			'Merged by you into an earlier scene with no title.'
		);
	});
});
