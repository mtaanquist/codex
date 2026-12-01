import { describe, expect, it } from 'vitest';
import {
	chapterInSentence,
	chapterLabel,
	chapterLabels,
	chapterNumbers,
	chapterRoleOf,
	UNNUMBERED_CHAPTER_LABEL
} from './chapter-role';

describe('chapterLabels', () => {
	it('numbers untitled regular chapters by their place', () => {
		expect(chapterLabels([{ title: null }, { title: null }])).toEqual(['Chapter 1', 'Chapter 2']);
	});

	it('counts only regular chapters, and names an untitled role chapter by its role', () => {
		expect(
			chapterLabels([
				{ title: null, role: 'dedication' },
				{ title: null, role: 'prologue' },
				{ title: null, role: null },
				{ title: 'The storm', role: null },
				{ title: null },
				{ title: null, role: 'authors_note' }
			])
		).toEqual(['Dedication', 'Prologue', 'Chapter 1', 'The storm', 'Chapter 3', "Author's note"]);
	});

	it('shows the title over the role', () => {
		expect(chapterLabels([{ title: 'Before', role: 'prologue' }])).toEqual(['Before']);
	});

	it('treats a blank title as no title', () => {
		expect(chapterLabels([{ title: '   ' }, { title: '', role: 'epilogue' }])).toEqual([
			'Chapter 1',
			'Epilogue'
		]);
	});

	it('treats an unknown role as a regular chapter', () => {
		expect(chapterLabels([{ title: null, role: 'interlude' }, { title: null }])).toEqual([
			'Chapter 1',
			'Chapter 2'
		]);
	});
});

describe('chapterNumbers and chapterLabel', () => {
	it('gives role chapters no number', () => {
		expect(chapterNumbers([{ title: null, role: 'foreword' }, { title: 'A' }])).toEqual([null, 1]);
	});

	it('labels one chapter from its number', () => {
		expect(chapterLabel({ title: null, role: null }, 4)).toBe('Chapter 4');
		expect(chapterLabel({ title: null, role: 'afterword' }, null)).toBe('Afterword');
		// An empty regular chapter has no number.
		expect(chapterLabel({ title: null, role: null }, null)).toBe(UNNUMBERED_CHAPTER_LABEL);
	});

	it('numbers without gaps, skipping chapters with no scenes (#1898)', () => {
		const chapters = [
			{ id: 'a', title: null },
			{ id: 'b', title: null },
			{ id: 'c', title: 'Named' },
			{ id: 'd', title: null }
		];
		const scenes = [
			{ chapterId: 'b' },
			{ chapterId: 'c' },
			{ chapterId: 'd' },
			{ chapterId: null }
		];
		expect(chapterNumbers(chapters, scenes)).toEqual([null, 1, 2, 3]);
		expect(chapterLabels(chapters, scenes)).toEqual([
			UNNUMBERED_CHAPTER_LABEL,
			'Chapter 1',
			'Named',
			'Chapter 3'
		]);
		// A chapter carrying its own scenes, as an edition's do.
		expect(
			chapterLabels([
				{ title: null, scenes: [] },
				{ title: null, scenes: [{}] }
			])
		).toEqual([UNNUMBERED_CHAPTER_LABEL, 'Chapter 1']);
	});
});

describe('chapterRoleOf', () => {
	it('keeps known roles and drops anything else', () => {
		expect(chapterRoleOf('acknowledgements')).toBe('acknowledgements');
		expect(chapterRoleOf('Prologue')).toBeNull();
		expect(chapterRoleOf(undefined)).toBeNull();
		expect(chapterRoleOf(3)).toBeNull();
	});
});

describe('chapterInSentence', () => {
	it('quotes a title or a role, and leaves "Chapter N" bare', () => {
		expect(chapterInSentence({ title: ' The River ' }, 2)).toEqual({
			name: '"The River"',
			quoted: true
		});
		expect(chapterInSentence({ title: null, role: 'epilogue' }, null)).toEqual({
			name: '"Epilogue"',
			quoted: true
		});
		expect(chapterInSentence({ title: '  ' }, 3)).toEqual({ name: 'Chapter 3', quoted: false });
	});

	it('has no name for an untitled chapter with no number', () => {
		expect(chapterInSentence({ title: null }, null)).toBeNull();
	});
});
