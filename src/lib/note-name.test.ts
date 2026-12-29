import { describe, expect, it } from 'vitest';
import { noteName, notePreview } from './note-name';

describe('noteName and notePreview', () => {
	it('uses the title, with the text under it', () => {
		const note = { title: 'Watch hours', excerpt: 'Twelve at midnight.\n\nNever before.' };
		expect(noteName(note)).toBe('Watch hours');
		expect(notePreview(note)).toBe('Twelve at midnight. Never before.');
	});

	it('uses the first line that says something until there is a title', () => {
		const note = { title: null, excerpt: '\n## Ledger\n\nCount it again.' };
		expect(noteName(note)).toBe('Ledger');
		expect(notePreview(note)).toBe('Count it again.');
		expect(noteName({ title: '', excerpt: ' \n' })).toBe('Untitled note');
	});
});
