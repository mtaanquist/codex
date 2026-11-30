import { describe, expect, it } from 'vitest';
import { JS_TRIM_CLASS } from './chapter-sql';

// chapterShown trims a title in SQL with this class, so it must strip exactly
// what chapterLabel's trim() strips (#1932). Postgres and JavaScript read the
// class's escapes the same way.
describe('JS_TRIM_CLASS', () => {
	it('matches the characters trim() strips', () => {
		const matches = new RegExp(`^${JS_TRIM_CLASS}$`);
		const differ: string[] = [];
		for (let code = 0; code <= 0xffff; code += 1) {
			const char = String.fromCharCode(code);
			if (matches.test(char) !== (char.trim() === '')) differ.push(`U+${code.toString(16)}`);
		}
		expect(differ).toEqual([]);
	});
});
