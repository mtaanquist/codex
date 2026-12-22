import { describe, expect, it } from 'vitest';
import { partsGiven, withoutCopy, type HeldPart } from './held-version';

const held = (bodyEdited: boolean, titleEdited: boolean) => ({
	bodyMd: 'Mine.',
	title: 'Mine',
	bodyEdited,
	titleEdited
});

describe('held version parts', () => {
	it('lets go only the part the declined copy gave', () => {
		// First load: c1 gives the text; second load: c2 gives the title.
		const parts: HeldPart[] = [];
		let kept = null as ReturnType<typeof held> | null;
		parts.push({ id: 'c1', ...partsGiven(kept, held(true, false)) });
		kept = held(true, false);
		parts.push({ id: 'c2', ...partsGiven(kept, held(true, true)) });
		kept = held(true, true);
		expect(parts).toEqual([
			{ id: 'c1', body: true, title: false },
			{ id: 'c2', body: false, title: true }
		]);
		// Declining c2 keeps c1's text to put back, not the title.
		const left = withoutCopy(kept, parts, 'c2');
		expect(left).toMatchObject({ bodyEdited: true, titleEdited: false });
		// Then declining c1 leaves nothing held.
		expect(withoutCopy(left, parts, 'c1')).toBeNull();
		// A copy the held version did not take from changes nothing.
		expect(withoutCopy(kept, parts, 'c3')).toBe(kept);
	});
});
