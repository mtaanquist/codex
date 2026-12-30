import { describe, it, expect } from 'vitest';
import {
	detectMentions,
	mentionPassage,
	mentionSnippet,
	type MentionTarget
} from './mention-detect';

const alice: MentionTarget = {
	id: 'a',
	type: 'character',
	names: ['Alice Vane', 'Alice', 'Mrs. Fenwick']
};
const bram: MentionTarget = { id: 'b', type: 'character', names: ['Bram'] };

describe('detectMentions', () => {
	it('finds names and aliases with positions', () => {
		const body = 'Alice counted the coin. Bram grinned.';
		const found = detectMentions(body, [alice, bram]);
		expect(found).toEqual([
			{ targetType: 'character', targetId: 'a', position: 0, length: 5, text: 'Alice' },
			{ targetType: 'character', targetId: 'b', position: 24, length: 4, text: 'Bram' }
		]);
	});

	it('prefers the longest overlapping name', () => {
		const found = detectMentions('Alice Vane paid the toll.', [alice]);
		expect(found).toHaveLength(1);
		expect(found[0].text).toBe('Alice Vane');
	});

	it('respects word boundaries', () => {
		expect(detectMentions('Bramble hedges and abram.', [bram])).toEqual([]);
	});

	it('matches aliases containing punctuation', () => {
		const found = detectMentions('"Mrs. Fenwick," the toll-keeper said.', [alice]);
		expect(found).toHaveLength(1);
		expect(found[0].text).toBe('Mrs. Fenwick');
	});

	it('is case-sensitive', () => {
		expect(detectMentions('a bram of light', [bram])).toEqual([]);
	});

	it('ignores single-character names and blank aliases', () => {
		const odd: MentionTarget = { id: 'o', type: 'character', names: ['Q', ' ', 'Quill'] };
		const found = detectMentions('Q sent Quill.', [odd]);
		expect(found).toHaveLength(1);
		expect(found[0].text).toBe('Quill');
	});
});

describe('apostrophe and quote styles', () => {
	const straight: MentionTarget = { id: 's', type: 'character', names: ["T'ren"] };
	const curly: MentionTarget = { id: 'c', type: 'character', names: ['T\u2019ren'] };

	it('finds a name written in either style, and reports the text as written', () => {
		for (const target of [straight, curly]) {
			const found = detectMentions("T\u2019ren ran after T'ren.", [target]);
			expect(found.map((m) => [m.text, m.position, m.length])).toEqual([
				['T\u2019ren', 0, 5],
				["T'ren", 16, 5]
			]);
		}
	});

	it('treats two entries that differ only in style as sharing the name', () => {
		const [found] = detectMentions('T\u2019ren ran.', [straight, curly], {
			storyMembers: new Set(['s'])
		});
		expect(found.targetId).toBe('s');
		expect(found.candidates).toHaveLength(2);
		// With neither in the story, the spelling as written decides.
		expect(detectMentions('T\u2019ren ran.', [straight, curly])[0].targetId).toBe('c');
		expect(detectMentions("T'ren ran.", [straight, curly])[0].targetId).toBe('s');
	});

	it('applies a pin made in the other style, the exact one first', () => {
		const pins = new Map([["T'ren", 'c']]);
		expect(detectMentions('T\u2019ren', [straight, curly], { pins })[0].targetId).toBe('c');
		pins.set('T\u2019ren', 's');
		expect(detectMentions('T\u2019ren', [straight, curly], { pins })[0].targetId).toBe('s');
	});
});

describe('shared names', () => {
	const will: MentionTarget = { id: 'c1', type: 'character', names: ['Will'] };
	const willPlace: MentionTarget = { id: 'p1', type: 'place', names: ['Will'] };
	const willLore: MentionTarget = { id: 'l1', type: 'lore_entry', names: ['Willow', 'Will'] };

	it('attributes deterministically: characters before places before lore', () => {
		const found = detectMentions('Will waits.', [willLore, willPlace, will]);
		expect(found).toHaveLength(1);
		expect(found[0].targetId).toBe('c1');
		// The full candidate set rides along, winner first.
		expect(found[0].candidates?.map((candidate) => candidate.id)).toEqual(['c1', 'p1', 'l1']);
	});

	it('entities declared in the story outrank the rest', () => {
		const found = detectMentions('Will waits.', [will, willPlace], {
			storyMembers: new Set(['p1'])
		});
		expect(found[0].targetId).toBe('p1');
	});

	it('a primary name beats an alias at the same rank', () => {
		const aliased: MentionTarget = { id: 'c2', type: 'character', names: ['Wren', 'Will'] };
		const found = detectMentions('Will waits.', [aliased, will]);
		expect(found[0].targetId).toBe('c1');
	});

	it('a pin overrides everything', () => {
		const found = detectMentions('Will waits.', [will, willPlace, willLore], {
			storyMembers: new Set(['c1']),
			pins: new Map([['Will', 'l1']])
		});
		expect(found[0].targetId).toBe('l1');
	});

	it('an unambiguous match carries no candidate set', () => {
		const found = detectMentions('Will waits.', [will]);
		expect(found[0].candidates).toBeUndefined();
	});

	it('the same string as name and alias of one entity is not ambiguous', () => {
		const doubled: MentionTarget = { id: 'c3', type: 'character', names: ['Ash', 'Ash'] };
		const found = detectMentions('Ash falls.', [doubled]);
		expect(found[0].candidates).toBeUndefined();
	});
});

describe('names in two quote styles', () => {
	it('gives the text to the entry spelled that way, whatever its type', () => {
		const targets: MentionTarget[] = [
			{ id: 'c', type: 'character', names: ["T'ren"] },
			{ id: 'p', type: 'place', names: ['T’ren'] }
		];
		expect(detectMentions('To T’ren.', targets)[0].targetId).toBe('p');
		expect(detectMentions("To T'ren.", targets)[0].targetId).toBe('c');
	});
});

describe('mentionSnippet', () => {
	it('clips around the match with ellipses only where text is cut', () => {
		const body = 'x'.repeat(100) + 'Alice' + 'y'.repeat(100);
		const snippet = mentionSnippet(body, 100, 5, 10);
		expect(snippet).toBe('...' + 'x'.repeat(10) + 'Alice' + 'y'.repeat(10) + '...');
		expect(mentionSnippet('Alice waits.', 0, 5)).toBe('Alice waits.');
	});

	it('keeps the text around a name in a language written without spaces', () => {
		const kana = 'あ'.repeat(60);
		expect(mentionSnippet(`${kana}。 Alice ${kana}`, 62, 5)).toBe(
			`...${'あ'.repeat(38)}。 Alice ${'あ'.repeat(39)}...`
		);
	});

	it('leaves out a word the cut goes through (#3064)', () => {
		const body = 'Unhappily Alice said it was Westerhaven to blame.';
		expect(mentionSnippet(body, 10, 5, 17)).toBe('Unhappily Alice said it was ...');
		expect(mentionSnippet(body, 28, 11, 16)).toBe('... said it was Westerhaven to blame.');
	});
});

describe('mentionPassage', () => {
	it('gives the paragraph around the snippet', () => {
		const window = '\nBefore.\n\nFirst line. Alice said it was Westerhaven.\n\nAfter.\n';
		expect(mentionPassage(window, '...line. Alice said...')).toBe(
			'First line. Alice said it was Westerhaven.'
		);
	});

	it('drops a word cut at the edge of the window', () => {
		expect(mentionPassage('erhaven fell. Alice wept for Wester', '... Alice wept...')).toBe(
			'...fell. Alice wept for...'
		);
	});

	it('falls back to the snippet when the text no longer holds it', () => {
		expect(mentionPassage(null, '...Alice\nwept')).toBe('...Alice wept');
	});
});

describe('detectMentions matcher reuse', () => {
	it('reuses one target list across calls and picks up a new one', () => {
		const first: MentionTarget[] = [{ id: 'a', type: 'character', names: ['Alice'] }];
		expect(detectMentions('Alice and Bram.', first)).toHaveLength(1);
		expect(detectMentions('Alice met Alice.', first)).toHaveLength(2);
		const second: MentionTarget[] = [...first, { id: 'b', type: 'character', names: ['Bram'] }];
		expect(detectMentions('Alice and Bram.', second).map((m) => m.text)).toEqual(['Alice', 'Bram']);
	});

	it('offsets positions for a slice of a larger document', () => {
		const targets: MentionTarget[] = [{ id: 'a', type: 'character', names: ['Alice'] }];
		expect(detectMentions('Alice', targets, {}, 40)[0].position).toBe(40);
	});
});
