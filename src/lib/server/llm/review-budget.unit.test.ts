import { describe, expect, it } from 'vitest';
import { focusedPassBudget } from './scene-review';

describe('focusedPassBudget', () => {
	it('leaves the sparing pass on the account limit', () => {
		expect(focusedPassBudget([])).toBeUndefined();
	});

	it('gives a pass 64 calls for each area it checks', () => {
		expect(focusedPassBudget(['prose'])).toBe(64);
		expect(focusedPassBudget(['mechanics', 'prose'])).toBe(128);
		expect(focusedPassBudget(['mechanics', 'prose', 'lore'])).toBe(192);
	});
});
