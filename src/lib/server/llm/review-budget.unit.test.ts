import { describe, expect, it } from 'vitest';
import { focusedPassBudget } from './scene-review';

describe('focusedPassBudget', () => {
	it('leaves the sparing pass on the account limit', () => {
		expect(focusedPassBudget([], 64)).toBeUndefined();
		expect(focusedPassBudget([], 64, true)).toBeUndefined();
	});

	it('gives a first pass the per-area figure for each area it checks', () => {
		expect(focusedPassBudget(['prose'], 64)).toBe(64);
		expect(focusedPassBudget(['mechanics', 'prose'], 64)).toBe(128);
		expect(focusedPassBudget(['mechanics', 'prose', 'lore'], 64)).toBe(192);
		expect(focusedPassBudget(['mechanics', 'prose', 'lore'], 20)).toBe(60);
	});

	it("gives a later pass on a budget-stopped scene one area's worth", () => {
		expect(focusedPassBudget(['prose'], 64, true)).toBe(64);
		expect(focusedPassBudget(['mechanics', 'prose', 'lore'], 64, true)).toBe(64);
		expect(focusedPassBudget(['mechanics', 'prose', 'lore'], 30, true)).toBe(30);
	});
});
