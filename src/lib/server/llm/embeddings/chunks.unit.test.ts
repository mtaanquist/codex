import { describe, it, expect } from 'vitest';
import { chunkHash, chunkScene, hasText, MAX_CHUNK_CHARS } from './chunks';

describe('chunkScene', () => {
	it('has no passages for blank text', () => {
		expect(chunkScene('')).toEqual([]);
		expect(chunkScene('  \n\n \t\n')).toEqual([]);
	});

	it('packs short paragraphs into one passage', () => {
		expect(chunkScene('First.\n\nSecond.\r\n\r\nThird.')).toEqual(['First.\n\nSecond.\n\nThird.']);
	});

	it('starts a new passage when the next paragraph would not fit', () => {
		const a = 'a'.repeat(15);
		const b = 'b'.repeat(15);
		const c = 'c'.repeat(40);
		// Under half the limit, a passage never ends early.
		expect(chunkScene(`${a}\n\n${b}\n\n${c}`, 64)).toEqual([`${a}\n\n${b}`, c]);
	});

	it('cuts a long paragraph between sentences', () => {
		const sentence = 'The tide came in fast.';
		const paragraph = Array(6).fill(sentence).join(' ');
		const passages = chunkScene(paragraph, 50);
		expect(passages.every((p) => p.length <= 50)).toBe(true);
		expect(passages.join(' ')).toBe(paragraph);
		expect(passages[0]).toBe(`${sentence} ${sentence}`);
	});

	it('cuts a sentence with no end at a space, and a word with no space at the limit', () => {
		const words = Array(20).fill('word').join(' ');
		const passages = chunkScene(words, 22);
		expect(passages.every((p) => p.length <= 22)).toBe(true);
		expect(passages.join(' ')).toBe(words);
		expect(chunkScene('x'.repeat(50), 20)).toEqual([
			'x'.repeat(20),
			'x'.repeat(20),
			'x'.repeat(10)
		]);
	});

	it('changes only the passages near an edit, wherever it is (#1881)', () => {
		// Dialogue-like paragraphs of uneven length. Packing by running length
		// alone moved every later cut for an edit near the start (up to 18
		// passages changed here).
		let seed = 7;
		const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
		const paragraphs = Array.from({ length: 200 }, (_, i) =>
			`Line ${i} said something. `.repeat(2 + Math.floor(next() * 12)).trim()
		);
		const before = new Set(chunkScene(paragraphs.join('\n\n')));
		expect(before.size).toBeGreaterThan(20);
		for (let at = 0; at < 100; at += 1) {
			const edited = [...paragraphs];
			edited[at] = `${edited[at]} And more.`;
			const after = chunkScene(edited.join('\n\n'));
			expect(after.filter((p) => !before.has(p)).length).toBeLessThanOrEqual(5);
			expect(after.every((p) => p.length <= MAX_CHUNK_CHARS)).toBe(true);
			expect(after.join('\n\n')).toBe(edited.join('\n\n'));
		}
	});

	it('leaves the passages before an edit as they were', () => {
		const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} `.repeat(20).trim());
		const before = chunkScene(paragraphs.join('\n\n'));
		const after = chunkScene([...paragraphs, 'A new ending.'].join('\n\n'));
		expect(after.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
	});
});

describe('chunkHash', () => {
	it('is stable and tells texts apart', () => {
		expect(chunkHash('a')).toBe(chunkHash('a'));
		expect(chunkHash('a')).not.toBe(chunkHash('b'));
		expect(chunkHash('a')).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe('hasText', () => {
	it('agrees with chunkScene on what is blank', () => {
		for (const blank of ['', ' \t\r\n', '\u00a0\ufeff\u2003\u3000']) {
			expect(hasText(blank)).toBe(false);
			expect(chunkScene(blank)).toEqual([]);
		}
		for (const text of ['a', '\u00a0*\u00a0', '\u200b']) {
			expect(hasText(text)).toBe(true);
			expect(chunkScene(text)).toHaveLength(1);
		}
	});
});
