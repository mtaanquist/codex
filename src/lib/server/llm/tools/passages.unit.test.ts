import { describe, it, expect } from 'vitest';
import { similarityOf } from './passages';

describe('similarityOf', () => {
	it('keeps to 0 to 1 over the whole cosine distance range', () => {
		expect(similarityOf(0)).toBe(1);
		expect(similarityOf(0.25)).toBe(0.75);
		expect(similarityOf(1.5)).toBe(0);
		expect(similarityOf(2)).toBe(0);
		// Rounding can put a distance a hair below 0.
		expect(similarityOf(-1e-9)).toBe(1);
	});
});
