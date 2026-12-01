import { describe, expect, it } from 'vitest';
import { editedNames, keepEdited } from './edited-fields';

describe('editedNames', () => {
	it('is the name of the control, or the names its data-edits gives', () => {
		expect(editedNames({ name: 'spendCapUsd', dataset: {} })).toEqual(['spendCapUsd']);
		expect(editedNames({ name: '', dataset: {} })).toEqual([]);
		expect(editedNames({ dataset: { edits: 'chat-temperature' } })).toEqual(['chat-temperature']);
	});

	it('reads a JSON list, names with spaces and all', () => {
		expect(
			editedNames({ name: 'price-in-a b', dataset: { edits: '["price-in-a b","price-out-a b"]' } })
		).toEqual(['price-in-a b', 'price-out-a b']);
		expect(editedNames({ dataset: { edits: '[broken' } })).toEqual([]);
	});
});

describe('keepEdited', () => {
	function form(fields: [string, string][]) {
		const data = new FormData();
		for (const [name, value] of fields) data.append(name, value);
		return data;
	}

	it('posts only the edited fields and the ones always sent', () => {
		const data = form([
			['shownProvider', 'custom'],
			['spendCapUsd', '5'],
			['toolCallLimit', '8'],
			['apiKey', '']
		]);
		keepEdited(data, new Set(['spendCapUsd']), ['shownProvider']);
		expect([...data.entries()]).toEqual([
			['shownProvider', 'custom'],
			['spendCapUsd', '5']
		]);
	});

	it('posts an edited checkbox left unchecked as empty, and leaves an unedited one out', () => {
		const data = form([['shownProvider', 'custom']]);
		keepEdited(data, new Set(['webSearch']), ['shownProvider'], ['webSearch', 'embeddingsEnabled']);
		expect(Object.fromEntries(data)).toEqual({ shownProvider: 'custom', webSearch: '' });
	});

	it('posts nothing but the fields always sent when nothing was edited', () => {
		const data = form([
			['assistantName', 'Margin'],
			['persona', 'concise']
		]);
		keepEdited(data, new Set(), []);
		expect([...data.keys()]).toEqual([]);
	});
});
