import { afterEach, describe, expect, it, vi } from 'vitest';

const user = vi.hoisted(() => ({ id: 'a1' as string | undefined }));
vi.mock('$app/state', () => ({ page: { data: { user } } }));
import {
	dropAllDraftForms,
	dropDraftForm,
	keepDraftForm,
	readDraftForm,
	storedFields,
	storedWords
} from './draft-forms';

// A small sessionStorage, as the browser gives one.
function fakeStorage(): Storage {
	const held = new Map<string, string>();
	return {
		get length() {
			return held.size;
		},
		key: (i: number) => [...held.keys()][i] ?? null,
		getItem: (key: string) => held.get(key) ?? null,
		setItem: (key: string, value: string) => void held.set(key, value),
		removeItem: (key: string) => void held.delete(key),
		clear: () => held.clear()
	};
}

// A form with a brief and a length, read field by field as the cards do.
const hasBrief = (value: unknown) => {
	const form = storedFields(value);
	if (!form) return undefined;
	return {
		brief: typeof form.brief === 'string' ? form.brief : '',
		...('targetWords' in form ? { targetWords: storedWords(form.targetWords) } : {})
	};
};

afterEach(() => {
	for (const account of ['a1', 'b2']) dropAllDraftForms(account);
	user.id = 'a1';
	vi.unstubAllGlobals();
});

describe('draft forms', () => {
	it('keeps a form for its scene or chapter and drops it', () => {
		vi.stubGlobal('sessionStorage', fakeStorage());
		keepDraftForm('scene', 's1', { brief: 'The ferry.' });
		keepDraftForm('chapter', 's1', { brief: 'The flight.' });
		expect(readDraftForm('scene', 's1', hasBrief)).toEqual({ brief: 'The ferry.' });
		expect(readDraftForm('chapter', 's1', hasBrief)).toEqual({ brief: 'The flight.' });
		expect(readDraftForm('scene', 's2', hasBrief)).toBeUndefined();
		dropDraftForm('scene', 's1');
		expect(readDraftForm('scene', 's1', hasBrief)).toBeUndefined();
		expect(readDraftForm('chapter', 's1', hasBrief)).toEqual({ brief: 'The flight.' });
	});

	// #2726: a brief half-typed in a tab open during the update.
	it('reads a brief kept under the key from before it named the account', () => {
		const store = fakeStorage();
		vi.stubGlobal('sessionStorage', store);
		store.setItem('codex.draft-form.scene.s1', JSON.stringify({ brief: 'Before the update.' }));
		expect(readDraftForm('scene', 's1', hasBrief)).toEqual({ brief: 'Before the update.' });
		dropDraftForm('scene', 's1');
		expect(store.length).toBe(0);
	});

	it('writes through to the session store, which is what a reload reads', () => {
		const store = fakeStorage();
		vi.stubGlobal('sessionStorage', store);
		keepDraftForm('scene', 's1', { brief: 'The ferry.' });
		expect(JSON.parse(store.getItem('codex.draft-form.a1.scene.s1')!)).toEqual({
			brief: 'The ferry.'
		});
		// Seeded as a reload would find it, with nothing in memory.
		store.setItem('codex.draft-form.a1.scene.s9', JSON.stringify({ brief: 'From before.' }));
		expect(readDraftForm('scene', 's9', hasBrief)).toEqual({ brief: 'From before.' });
	});

	it('drops a stored value that is no form at all', () => {
		const store = fakeStorage();
		vi.stubGlobal('sessionStorage', store);
		for (const raw of ['"text"', 'null', '[1]', '7', '{not json']) {
			store.setItem('codex.draft-form.a1.scene.s3', raw);
			expect(readDraftForm('scene', 's3', hasBrief)).toBeUndefined();
			expect(store.getItem('codex.draft-form.a1.scene.s3')).toBeNull();
		}
	});

	it('keeps the brief when another field is odd', () => {
		const store = fakeStorage();
		vi.stubGlobal('sessionStorage', store);
		// The length box was empty when the card went: Svelte binds that as
		// null. From memory, as on a tab switch...
		keepDraftForm('scene', 's5', { brief: 'Half typed.', targetWords: null });
		expect(readDraftForm('scene', 's5', hasBrief)).toEqual({
			brief: 'Half typed.',
			targetWords: null
		});
		// ...and from the store, as on a reload.
		for (const targetWords of ['null', '"900"', '{}']) {
			store.setItem(
				'codex.draft-form.a1.scene.s6',
				`{"brief":"Half typed.","targetWords":${targetWords}}`
			);
			expect(readDraftForm('scene', 's6', hasBrief)).toEqual({
				brief: 'Half typed.',
				targetWords: null
			});
		}
		expect(store.getItem('codex.draft-form.a1.scene.s6')).not.toBeNull();
		expect(storedWords(900)).toBe(900);
		expect(storedWords(Number.NaN)).toBeNull();
	});

	it("clears the account's forms on sign-out and leaves other keys alone", () => {
		const store = fakeStorage();
		vi.stubGlobal('sessionStorage', store);
		store.setItem('something-else', '1');
		// From before forms named their account: whose is not known, so they go.
		store.setItem('codex.draft-form.scene.old', JSON.stringify({ brief: 'old' }));
		keepDraftForm('scene', 's1', { brief: 'a' });
		keepDraftForm('chapter', 'c1', { brief: 'b' });
		user.id = 'b2';
		keepDraftForm('scene', 's2', { brief: 'theirs' });
		dropAllDraftForms('a1');
		// Another account's brief in this tab stays.
		expect(readDraftForm('scene', 's2', hasBrief)).toEqual({ brief: 'theirs' });
		user.id = 'a1';
		expect(readDraftForm('scene', 's1', hasBrief)).toBeUndefined();
		expect(readDraftForm('chapter', 'c1', hasBrief)).toBeUndefined();
		expect(store.length).toBe(2);
		expect(store.getItem('something-else')).toBe('1');
	});

	it('still works when the store throws', () => {
		vi.stubGlobal('sessionStorage', {
			getItem: () => {
				throw new Error('blocked');
			},
			setItem: () => {
				throw new Error('full');
			},
			removeItem: () => {
				throw new Error('blocked');
			},
			key: () => null,
			length: 0,
			clear: () => {}
		});
		keepDraftForm('scene', 's1', { brief: 'kept in memory' });
		expect(readDraftForm('scene', 's1', hasBrief)).toEqual({ brief: 'kept in memory' });
		dropDraftForm('scene', 's1');
		expect(readDraftForm('scene', 's1', hasBrief)).toBeUndefined();
		expect(readDraftForm('scene', 'never', hasBrief)).toBeUndefined();
	});
});
