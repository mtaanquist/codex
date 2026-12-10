import { describe, it, expect } from 'vitest';
import {
	COPYEDIT_CATEGORIES,
	isFullReview,
	isPatternNote,
	patternNoteName,
	parseCategories,
	REVIEW_CATEGORIES,
	splitQuery
} from './review-shape';

describe('parseCategories', () => {
	it('keeps known categories in canonical order and drops the rest', () => {
		expect(parseCategories(['lore', 'mechanics'])).toEqual(['mechanics', 'lore']);
		expect(parseCategories(['prose', 'nonsense', 'notes'])).toEqual(['prose']);
		expect(parseCategories(['queries', 'lore'])).toEqual(['lore', 'queries']);
	});

	it('de-duplicates and tolerates non-arrays', () => {
		expect(parseCategories(['mechanics', 'mechanics'])).toEqual(['mechanics']);
		expect(parseCategories(undefined)).toEqual([]);
		expect(parseCategories('mechanics')).toEqual([]);
		expect(parseCategories(null)).toEqual([]);
	});
});

describe('isFullReview', () => {
	it('is true only when all three copyedit categories are present', () => {
		expect(isFullReview([...COPYEDIT_CATEGORIES])).toBe(true);
		expect(isFullReview([...REVIEW_CATEGORIES])).toBe(true);
		expect(isFullReview(['mechanics', 'prose'])).toBe(false);
		expect(isFullReview(['mechanics', 'prose', 'queries'])).toBe(false);
		expect(isFullReview([])).toBe(false);
	});

	it('leaves queries out of the copyedit', () => {
		expect(COPYEDIT_CATEGORIES).not.toContain('queries');
	});
});

describe('splitQuery', () => {
	it('reads the source label and strips it from the text', () => {
		expect(splitQuery('Query (real world): Was the bridge built by 1890?')).toEqual({
			source: 'real-world',
			text: 'Was the bridge built by 1890?'
		});
		expect(splitQuery('Query (canon): The archmage is older than this.')).toEqual({
			source: 'canon',
			text: 'The archmage is older than this.'
		});
	});

	it('tolerates case, a hyphen, and a missing colon', () => {
		expect(splitQuery('  query (Real-World) Check the lyrics.').source).toBe('real-world');
		expect(splitQuery('QUERY (CANON): x').source).toBe('canon');
		// A dash after the label would render as a list item.
		expect(splitQuery('Query (canon): - Is this canon?').text).toBe('Is this canon?');
		expect(splitQuery('Query (canon): \u2014 Is this canon?').text).toBe('Is this canon?');
		// A minus sign is part of the text.
		expect(splitQuery('Query (real world): -40 degrees in July?').text).toBe(
			'-40 degrees in July?'
		);
		// A list on the next line keeps its first marker.
		expect(splitQuery('Query (canon):\n- One\n- Two').text).toBe('\n- One\n- Two');
	});

	it('reads a label the model put in bold or italics', () => {
		expect(splitQuery('**Query (real world):** Was the bridge built by 1890?')).toEqual({
			source: 'real-world',
			text: 'Was the bridge built by 1890?'
		});
		expect(splitQuery('*Query (canon):* Is she older?')).toEqual({
			source: 'canon',
			text: 'Is she older?'
		});
		expect(splitQuery('__Query (canon)__: Is she older?').text).toBe('Is she older?');
		expect(splitQuery('_Query (real world)_ - Check the date.').text).toBe('Check the date.');
		// Markers the model did not pair up are taken too.
		expect(splitQuery('**Query (canon):* Is she older?').text).toBe('Is she older?');
		expect(splitQuery('*Query (canon):** Is she older?').text).toBe('Is she older?');
		expect(splitQuery('*Query (canon): Is she older?').text).toBe('Is she older?');
		// Emphasis that opens the text stays.
		expect(splitQuery('Query (canon): *Vorpal* is spelled two ways.').text).toBe(
			'*Vorpal* is spelled two ways.'
		);
	});

	it('leaves any other comment untouched', () => {
		for (const body of [
			'The pacing drags.',
			'Pattern note (epithets): x',
			'Query (lore): x',
			'A query (canon): not at the start'
		]) {
			expect(splitQuery(body)).toEqual({ source: null, text: body });
		}
	});
});

describe('isPatternNote', () => {
	it('knows a pattern note by its label', () => {
		expect(isPatternNote('Pattern note (epithets): x')).toBe(true);
		expect(isPatternNote('**Pattern note (epithets):** x')).toBe(true);
		expect(isPatternNote('pattern note: x')).toBe(true);
		expect(isPatternNote('Could the ford scene be tighter?')).toBe(false);
		expect(isPatternNote('A pattern note (epithets): not at the start')).toBe(false);
		expect(isPatternNote('## Pattern note (epithets)\nx')).toBe(true);
		expect(isPatternNote('> Pattern note (epithets): x')).toBe(true);
	});

	it('reads the pattern a note names', () => {
		expect(patternNoteName('**Pattern note (POV epithets):** x')).toBe('POV epithets');
		expect(patternNoteName('Pattern note: no name')).toBeNull();
		expect(patternNoteName('The pacing drags.')).toBeNull();
	});
});
