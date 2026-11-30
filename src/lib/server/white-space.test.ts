import { describe, expect, it } from 'vitest';
import { WHITE_SPACE_CLASS } from './white-space';

// SQL trims and tests text with this class, so it must match exactly what
// trim() strips. This checks the JavaScript side; the integration test
// white-space.test.ts checks that Postgres reads the class the same way.
describe('WHITE_SPACE_CLASS', () => {
	it('matches the characters trim() strips', () => {
		const matches = new RegExp(`^[${WHITE_SPACE_CLASS}]$`);
		const differ: string[] = [];
		for (let code = 0; code <= 0xffff; code += 1) {
			const char = String.fromCharCode(code);
			if (matches.test(char) !== (char.trim() === '')) differ.push(`U+${code.toString(16)}`);
		}
		expect(differ).toEqual([]);
	});
});
