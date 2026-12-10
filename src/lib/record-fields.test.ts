import { describe, it, expect } from 'vitest';
import { entityFields, entityFieldsText, noteFields, noteFieldsText } from './record-fields';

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
