import { describe, expect, it } from 'vitest';
import { MAX_QUICK_NOTE_TITLE, splitQuickNote } from './quick-note-draft';

describe('splitQuickNote', () => {
	it('names the note by its first line and keeps the rest as the body', () => {
		expect(splitQuickNote('Ledger\n\nCount it again.\n')).toEqual({
			title: 'Ledger',
			bodyMd: 'Count it again.'
		});
		expect(splitQuickNote('Ledger')).toEqual({ title: 'Ledger', bodyMd: 'Ledger' });
	});

	it('keeps every word when the first line is too long for a title', () => {
		const line = `${'word '.repeat(40)}end`;
		for (const draft of [line, `${line}\nSecond line.`]) {
			const note = splitQuickNote(draft);
			expect(note.title).toBe(line.slice(0, MAX_QUICK_NOTE_TITLE));
			expect(note.bodyMd).toBe(draft);
		}
	});

	it('takes a first line of exactly the longest title', () => {
		const line = 'x'.repeat(MAX_QUICK_NOTE_TITLE);
		expect(splitQuickNote(`${line}\nBody.`)).toEqual({ title: line, bodyMd: 'Body.' });
	});
});
