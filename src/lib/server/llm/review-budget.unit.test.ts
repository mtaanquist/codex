import { describe, expect, it } from 'vitest';
import { focusedPassBudget } from './scene-review';

describe('focusedPassBudget', () => {
	it('leaves the sparing pass on the account limit', () => {
		expect(focusedPassBudget([])).toBeUndefined();
		expect(focusedPassBudget([], true)).toBeUndefined();
	});

	it('gives a first pass 64 calls for each area it checks', () => {
		expect(focusedPassBudget(['prose'])).toBe(64);
		expect(focusedPassBudget(['mechanics', 'prose'])).toBe(128);
		expect(focusedPassBudget(['mechanics', 'prose', 'lore'])).toBe(192);
	});

	it("gives a later pass on a budget-stopped scene one area's worth", () => {
		expect(focusedPassBudget(['prose'], true)).toBe(64);
		expect(focusedPassBudget(['mechanics', 'prose', 'lore'], true)).toBe(64);
	});
});
