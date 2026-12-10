import { describe, it, expect } from 'vitest';
import {
	entityFields,
	entityFieldsText,
	halfFilledDetails,
	holdEdits,
	keptFields,
	noteFields,
	noteFieldsText,
	savedCategory,
	shownDetails
} from './record-fields';

describe('record fields', () => {
	it('tidies a note as the server stores it', () => {
		expect(noteFields('  Plan ', 'Body ')).toEqual({ title: 'Plan', bodyMd: 'Body ' });
		expect(noteFields('   ', '')).toEqual({ title: null, bodyMd: '' });
		expect(noteFieldsText(noteFields(' A', 'b'))).toBe(noteFieldsText(noteFields('A ', 'b')));
	});

	it('tidies an entity as the server stores it, keeping only the fields the save carries', () => {
		const fields = entityFields({
			name: ' Alice ',
			tags: [' Al ', ''],
			summaryMd: '  ',
			bodyMd: 'Body',
			details: [
				{ label: ' Age ', value: '40' },
				{ label: '', value: 'x' }
			]
		});
		expect(fields).toEqual({
			name: 'Alice',
			tags: ['Al'],
			summaryMd: null,
			bodyMd: 'Body',
			details: [{ label: 'Age', value: '40' }]
		});
		expect('categoryId' in fields).toBe(false);
	});

	it('tells a missing field from an empty one, and reads details in any key order', () => {
		const base = { name: 'A', tags: [], summaryMd: null, bodyMd: '' };
		expect(entityFieldsText(entityFields(base))).not.toBe(
			entityFieldsText(entityFields({ ...base, categoryId: null }))
		);
		expect(entityFieldsText(entityFields({ ...base, storyNotesMd: '' }))).not.toBe(
			entityFieldsText(entityFields(base))
		);
		expect(entityFieldsText({ ...base, details: [{ value: '1', label: 'a' } as never] })).toBe(
			entityFieldsText({ ...base, details: [{ label: 'a', value: '1' }] })
		);
	});
});

describe('keptFields', () => {
	const entry = (over: Partial<Parameters<typeof entityFields>[0]> = {}) =>
		entityFields({
			name: 'Alice',
			tags: ['Al'],
			summaryMd: 'A smith.',
			bodyMd: 'Body.',
			details: [{ label: 'Age', value: '40' }],
			categoryId: 'c1',
			storyNotesMd: 'Notes.',
			...over
		});

	it('keeps the fields changed here and takes the rest from the stored version', () => {
		const lastSaved = entry();
		const mine = entry({ bodyMd: 'Body, edited here.' });
		const stored = entry({
			name: 'Alicia',
			tags: ['Al', 'Ally'],
			summaryMd: 'A smith, renamed elsewhere.',
			details: [{ label: 'Age', value: '41' }],
			categoryId: 'c2',
			storyNotesMd: 'Notes from elsewhere.'
		});
		expect(keptFields(mine, lastSaved, stored)).toEqual({
			...stored,
			bodyMd: 'Body, edited here.'
		});
	});

	it('keeps a field changed in both windows as it is here', () => {
		const lastSaved = entry();
		const mine = entry({ name: 'Ali', summaryMd: 'Mine.' });
		const stored = entry({ name: 'Alicia', summaryMd: 'Theirs.' });
		expect(keptFields(mine, lastSaved, stored)).toEqual(mine);
	});

	it('compares details by label and value, whatever their key order', () => {
		const lastSaved = entry();
		const mine = { ...entry(), details: [{ value: '40', label: 'Age' }] };
		const stored = entry({ details: [{ label: 'Age', value: '41' }] });
		expect(keptFields(mine, lastSaved, stored).details).toEqual([{ label: 'Age', value: '41' }]);
	});

	it('works on a note title and text', () => {
		const lastSaved = noteFields('Plan', 'Old.');
		const mine = noteFields('Plan', 'Mine.');
		const stored = noteFields('Renamed', 'Theirs.');
		expect(keptFields(mine, lastSaved, stored)).toEqual(noteFields('Renamed', 'Mine.'));
	});
});

describe('holdEdits', () => {
	const fields = (title: string | null, bodyMd: string) => ({ title, bodyMd });

	it('holds the version as it is on the first load', () => {
		const held = holdEdits(null, fields('Mine', 'Old.'), fields('Old', 'Old.'));
		expect(held).toEqual({ mine: fields('Mine', 'Old.'), base: fields('Old', 'Old.') });
	});

	it('on a second load, holds a field changed since that the held version left alone', () => {
		// First load: only the title was changed here.
		const first = holdEdits(null, fields('Mine', 'Old.'), fields('Old', 'Old.'));
		// On the newer version the writer changed the text, which clashed again.
		const second = holdEdits(first, fields('Newer', 'Newer. Typed.'), fields('Newer', 'Newer.'));
		expect(second.mine).toEqual(fields('Mine', 'Newer. Typed.'));
		// Putting back on a third version keeps both of the writer's changes.
		expect(keptFields(second.mine, second.base, fields('Third', 'Third.'))).toEqual(
			fields('Mine', 'Newer. Typed.')
		);
	});

	it('keeps a field the held version changed over a later change to it', () => {
		const first = holdEdits(null, fields('Old', 'Mine.'), fields('Old', 'Old.'));
		const second = holdEdits(first, fields('Old', 'Newer. Typed.'), fields('Old', 'Newer.'));
		expect(second).toEqual(first);
	});
});

describe('shownDetails', () => {
	it('leaves the rows alone when they already save as the loaded ones', () => {
		const onScreen = [
			{ label: 'Age', value: '32' },
			{ label: '', value: 'Tall' }
		];
		expect(shownDetails(onScreen, [{ label: 'Age', value: '32' }])).toBeNull();
	});

	it('keeps a half-filled row after the loaded ones', () => {
		const half = { label: '', value: 'Tall' };
		const shown = shownDetails(
			[{ label: 'Age', value: '32' }, half, { label: '', value: ' ' }],
			[{ label: 'Status', value: 'Alive' }]
		);
		expect(shown).toEqual([{ label: 'Status', value: 'Alive' }, half]);
		expect(shown?.[1]).toBe(half);
	});
});

describe('savedCategory', () => {
	// A save from an editor opened before the universe had any category
	// compares the same fields as one sent after the first is made.
	it('carries an empty category for characters and places', () => {
		expect(savedCategory('character', null)).toBeNull();
		expect(savedCategory('place', null)).toBeNull();
		const atMount = entityFields({
			name: 'Maren',
			tags: [],
			summaryMd: null,
			bodyMd: '',
			categoryId: savedCategory('character', null)
		});
		expect(entityFieldsText(atMount)).toContain('"c":null');
	});

	it('leaves out an empty lore category, which the server does not take', () => {
		expect(savedCategory('lore', null)).toBeUndefined();
		expect(savedCategory('lore', 'cat-1')).toBe('cat-1');
	});
});

describe('halfFilledDetails', () => {
	// No save holds these, so the editor asks before the tab closes.
	it('finds rows with only a label or only a value', () => {
		const rows = [
			{ label: 'Age', value: '32' },
			{ label: '', value: 'Tall' },
			{ label: 'Status', value: '  ' },
			{ label: ' ', value: '' }
		];
		expect(halfFilledDetails(rows)).toEqual([rows[1], rows[2]]);
		expect(halfFilledDetails([{ label: 'Age', value: '32' }])).toEqual([]);
	});
});
