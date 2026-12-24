import { describe, expect, it } from 'vitest';
import { parseTarget } from './copy-target';

describe('parseTarget', () => {
	it('reads every target the editors write', () => {
		const of = (kind: string, id: string, storyId: string | null = null, held = false) => ({
			kind,
			id,
			storyId,
			held
		});
		expect(parseTarget('scene:x')).toEqual(of('scene', 'x'));
		expect(parseTarget('review:x')).toEqual(of('review', 'x'));
		expect(parseTarget('note:n:held')).toEqual(of('note', 'n', null, true));
		expect(parseTarget('lore:l:s')).toEqual(of('lore', 'l', 's'));
		expect(parseTarget('characters:c:s:held')).toEqual(of('characters', 'c', 's', true));
		// At universe scope there is no story.
		expect(parseTarget('places:p:')).toEqual(of('places', 'p'));
		expect(parseTarget('places:p::held')).toEqual(of('places', 'p', null, true));
	});

	it('reads nothing else', () => {
		for (const target of ['', 'scene:', 'chapter:x', 'lore:l', 'note:n:s', 7, null])
			expect(parseTarget(target)).toBeNull();
	});
});
