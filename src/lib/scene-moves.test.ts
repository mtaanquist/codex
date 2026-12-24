import { describe, expect, it } from 'vitest';
import { neighbourSpot } from './scene-moves';

describe('neighbourSpot', () => {
	const groups = [
		{ chapterId: 'one', sceneIds: ['a', 'b'] },
		{ chapterId: 'empty', sceneIds: [] },
		{ chapterId: null, sceneIds: ['c'] }
	];

	it('moves within a chapter', () => {
		expect(neighbourSpot(groups, 'b', 'up')).toEqual({ chapterId: 'one', index: 0 });
		expect(neighbourSpot(groups, 'a', 'down')).toEqual({ chapterId: 'one', index: 2 });
	});

	it('goes on into the group next to it, an empty chapter included', () => {
		expect(neighbourSpot(groups, 'b', 'down')).toEqual({ chapterId: 'empty', index: 0 });
		expect(neighbourSpot(groups, 'c', 'up')).toEqual({ chapterId: 'empty', index: 0 });
		expect(neighbourSpot([groups[0], groups[2]], 'c', 'up')).toEqual({
			chapterId: 'one',
			index: 2
		});
	});

	it('has nowhere to go at the ends', () => {
		expect(neighbourSpot(groups, 'a', 'up')).toBeNull();
		expect(neighbourSpot(groups, 'c', 'down')).toBeNull();
		expect(neighbourSpot(groups, 'gone', 'up')).toBeNull();
	});
});
