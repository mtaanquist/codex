import { describe, expect, it } from 'vitest';
import { FOLD_FROM, FOLD_TO, foldQuotes, nameKey } from './fold-quotes';

describe('foldQuotes', () => {
	it('folds one character for one character', () => {
		expect(FOLD_FROM).toHaveLength(FOLD_TO.length);
		expect(foldQuotes('\u201cT\u2019ren\u201d')).toBe('"T\'ren"');
		expect(foldQuotes(FOLD_FROM)).toBe(FOLD_TO);
	});

	it('gives names that differ only in style, case or spacing one key', () => {
		expect(nameKey(' T\u2019ren  Vale')).toBe(nameKey("t'ren vale"));
		expect(nameKey("T'ren")).not.toBe(nameKey('Tren'));
	});
});
