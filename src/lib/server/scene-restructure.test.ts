import { describe, expect, it } from 'vitest';
import { textHash } from '#lib/text-hash';
import { builtBeforeRestructure, textForms } from './scene-restructure';

describe('scene restructure record', () => {
	it('knows a text in the forms a save may build on', () => {
		const forms = textForms('One.\r\nTwo.  ');
		expect(forms).toContain(textHash('One.\r\nTwo.  '));
		expect(forms).toContain(textHash('One.\nTwo.  '));
		expect(forms).toContain(textHash('One.\nTwo.'));
	});

	it('takes a save for partial only on a restructured scene, built on none of its texts since', () => {
		expect(builtBeforeRestructure(null, ['a'])).toBe(false);
		expect(builtBeforeRestructure(['a', 'b'], ['x', 'b'])).toBe(false);
		expect(builtBeforeRestructure(['a', 'b'], ['x'])).toBe(true);
		expect(builtBeforeRestructure(['a'], null)).toBe(false);
	});
});
