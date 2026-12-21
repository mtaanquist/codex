import { describe, expect, it } from 'vitest';
import {
	LANDED_SAVES,
	newSaveSource,
	parseSaveOrder,
	savedLanded,
	supersededSave,
	withLanded
} from './save-order';

describe('save order', () => {
	it('names each copy apart, in a form the server takes', () => {
		const a = newSaveSource();
		expect(a).not.toBe(newSaveSource());
		expect(parseSaveOrder({ source: a, seq: 1 })).toEqual({ source: a, seq: 1 });
	});

	it('takes no order as none, and refuses a malformed one', () => {
		expect(parseSaveOrder(undefined)).toBeNull();
		for (const bad of [
			'x',
			{ source: 'short', seq: 1 },
			{ source: 'abcdefgh!', seq: 1 },
			{ source: 'abcdefghij', seq: 0 },
			{ source: 'abcdefghij', seq: 1.5 },
			{ source: 'abcdefghij', seq: 2 ** 31 },
			{ source: 'abcdefghij', seq: '2' }
		]) {
			expect(parseSaveOrder(bad)).toBe('invalid');
		}
	});

	it('drops only an older save from the copy that saved last', () => {
		const stored = { saveSource: 'copy-aaaa', saveSeq: 5 };
		expect(supersededSave(stored, { source: 'copy-aaaa', seq: 4 })).toBe(true);
		expect(supersededSave(stored, { source: 'copy-aaaa', seq: 5 })).toBe(true);
		expect(supersededSave(stored, { source: 'copy-aaaa', seq: 6 })).toBe(false);
		// Another copy is checked by the text it saved from instead.
		expect(supersededSave(stored, { source: 'copy-bbbb', seq: 1 })).toBe(false);
		expect(supersededSave(stored, null)).toBe(false);
		expect(supersededSave({ saveSource: null, saveSeq: null }, { source: 'x', seq: 1 })).toBe(
			false
		);
	});

	it('records each copy once, newest first, a bounded number', () => {
		const a = { source: 'copy-a', seq: 1 };
		let saves = withLanded([], a, 'h1');
		saves = withLanded(saves, { source: 'copy-b', seq: 4 }, 'h2');
		saves = withLanded(saves, { ...a, seq: 2 }, 'h3');
		expect(saves).toEqual([
			['copy-a', 2, 'h3'],
			['copy-b', 4, 'h2']
		]);
		for (let i = 0; i < LANDED_SAVES + 5; i++)
			saves = withLanded(saves, { source: `c${i}`, seq: 1 }, 'h');
		expect(saves).toHaveLength(LANDED_SAVES);
		// An older save of a copy landing late keeps the copy's later record.
		const later = withLanded([], { ...a, seq: 5 }, 'later');
		expect(withLanded(later, { ...a, seq: 4 }, 'older')).toEqual([['copy-a', 5, 'later']]);
	});

	it('tells a landed save only by its copy, number and very text', () => {
		const saves = withLanded([], { source: 'copy-a', seq: 3 }, 'sent');
		const at = (seq: number, hash: string, source = 'copy-a') =>
			savedLanded(saves, { source, seq }, hash);
		expect(at(3, 'sent')).toBe(true);
		// Typed over after that save went: its words are not on the server.
		expect(at(3, 'typed after')).toBe(false);
		// A later save of the copy landed, newer than the copy kept.
		expect(at(2, 'older')).toBe(true);
		expect(at(4, 'sent')).toBe(false);
		expect(at(3, 'sent', 'copy-b')).toBe(false);
	});
});
