import { describe, expect, it } from 'vitest';
import { focusedPassBudget, priorNotesBudget, reviewTiers, sendsRelated } from './scene-review';
import { newestNotesWithin } from './prompts/review';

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

describe('priorNotesBudget', () => {
	it('takes a share of a known window, whatever the lookups per area', () => {
		expect(priorNotesBudget(100_000)).toBe(15_000);
		expect(priorNotesBudget(100_000, 100)).toBe(15_000);
	});

	it('scales the unknown-window budget with the lookups per area', () => {
		expect(priorNotesBudget(undefined)).toBe(12_000);
		expect(priorNotesBudget(undefined, 64)).toBe(12_000);
		// 200 (the gateway ceiling) + 100 notes.
		expect(priorNotesBudget(undefined, 100)).toBe(14_063);
		// 48 + 16 notes.
		expect(priorNotesBudget(undefined, 16)).toBe(3_000);
	});

	it("fits the first two passes' notes at 100 per area in the compact line", () => {
		const many = Array.from({ length: 300 }, (_, i) => ({
			kind: 'suggestion' as const,
			quote: 'q'.repeat(400),
			body: `Fix ${i}. ${'x'.repeat(400)}`
		}));
		const kept = newestNotesWithin(many, priorNotesBudget(undefined, 100));
		expect(kept).toHaveLength(many.length);
		expect(kept.every((note) => note.compact)).toBe(true);
	});
});

// #2274: a queries pass keeps the world (a clash with the writer's own lore is
// not a query) but sends no passages from other scenes.
describe('what a queries pass sends', () => {
	it('keeps the world tiers and leaves out the related passages', () => {
		expect(reviewTiers(['queries'])).toBeUndefined();
		expect(reviewTiers(['mechanics'])).toBeDefined();
		expect(sendsRelated(['queries'])).toBe(false);
		expect(sendsRelated(['queries', 'lore'])).toBe(true);
		expect(sendsRelated([])).toBe(true);
	});
});
