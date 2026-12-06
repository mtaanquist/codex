import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { chunkParagraphs, speakableParagraphs, speechChunkHash } from './speech-text';
import { sha256Hex } from './sha256';

describe('speakableParagraphs', () => {
	it('splits on blank lines and drops markdown syntax', () => {
		const body = [
			'# The gate',
			'',
			'She **pushed** the *gate*, and it [opened](https://example.com).',
			'',
			'> A quoted line',
			'',
			'- first item',
			'- second item'
		].join('\n');
		expect(speakableParagraphs(body)).toEqual([
			'The gate',
			'She pushed the gate, and it opened.',
			'A quoted line',
			'first item',
			'second item'
		]);
	});

	it('leaves out paragraph markers, page breaks, images and TODO lines', () => {
		const body = [
			'\\center The end of the beginning.',
			'',
			'\\indent2 An indented line.',
			'',
			'\\page',
			'',
			'![A map of the valley](/assets/7f0c8a52-6a39-4d55-9bd7-5b4a1f1f9a11)',
			'',
			'TODO: check the dates',
			'',
			'Before the note',
			'TODO: rewrite this',
			'after the note.'
		].join('\n');
		expect(speakableParagraphs(body)).toEqual([
			'The end of the beginning.',
			'An indented line.',
			'Before the note after the note.'
		]);
	});

	it('joins soft line breaks and collapses whitespace', () => {
		expect(speakableParagraphs('One line\ncarries on   here.\r\n\r\n\r\nNext.')).toEqual([
			'One line carries on here.',
			'Next.'
		]);
	});

	it('gives nothing for an empty or markup-only scene', () => {
		expect(speakableParagraphs('')).toEqual([]);
		expect(speakableParagraphs('\\page\n\n---\n\nTODO: later')).toEqual([]);
	});
});

describe('chunkParagraphs', () => {
	it('groups paragraphs under the limit, counting the joining blank line', () => {
		const chunks = chunkParagraphs(['aaaa', 'bbbb', 'cccc'], 10);
		expect(chunks).toEqual([
			{ text: 'aaaa\n\nbbbb', first: 0, last: 1 },
			{ text: 'cccc', first: 2, last: 2 }
		]);
	});

	it('cuts a paragraph over the limit at sentence ends, then spaces', () => {
		const long = 'One two three. Four five six. Seven eight nine ten eleven.';
		const chunks = chunkParagraphs(['Short.', long, 'After.'], 20);
		for (const chunk of chunks) expect(chunk.text.length).toBeLessThanOrEqual(20);
		expect(chunks[0]).toEqual({ text: 'Short.', first: 0, last: 0 });
		expect(chunks[1].text).toBe('One two three.');
		expect(chunks[2].text).toBe('Four five six.');
		expect(chunks.filter((c) => c.first === 1).every((c) => c.last === 1)).toBe(true);
		expect(
			chunks
				.filter((c) => c.first === 1)
				.map((c) => c.text)
				.join(' ')
		).toBe(long);
		expect(chunks.at(-1)).toEqual({ text: 'After.', first: 2, last: 2 });
	});

	it('cuts mid-word only when a word is longer than the limit', () => {
		expect(chunkParagraphs(['abcdefghij'], 4).map((c) => c.text)).toEqual(['abcd', 'efgh', 'ij']);
	});

	it('refuses a limit that is not a positive integer', () => {
		expect(() => chunkParagraphs(['a'], 0)).toThrow(RangeError);
	});
});

describe('speechChunkHash', () => {
	const voice = { voice: 'v1', model: 'm', settings: { speed: 1, stability: 0.5 }, format: 'mp3' };

	it('ignores formatting-only edits', () => {
		const plain = chunkParagraphs(speakableParagraphs('She ran.\n\nHe stayed.'), 1000);
		const styled = chunkParagraphs(
			speakableParagraphs('\\center She **ran**.\n\n\n\n_He_ stayed.\nTODO: tighten'),
			1000
		);
		expect(styled.map((c) => c.text)).toEqual(plain.map((c) => c.text));
		expect(speechChunkHash(styled[0].text, voice)).toBe(speechChunkHash(plain[0].text, voice));
	});

	it('changes with the text, voice, model, settings or format', () => {
		const base = speechChunkHash('She ran.', voice);
		expect(speechChunkHash('She ran!', voice)).not.toBe(base);
		expect(speechChunkHash('She ran.', { ...voice, voice: 'v2' })).not.toBe(base);
		expect(speechChunkHash('She ran.', { ...voice, model: 'n' })).not.toBe(base);
		expect(
			speechChunkHash('She ran.', { ...voice, settings: { speed: 1.1, stability: 0.5 } })
		).not.toBe(base);
		expect(speechChunkHash('She ran.', { ...voice, format: 'opus' })).not.toBe(base);
	});

	it('does not depend on the order of the settings keys', () => {
		expect(speechChunkHash('x', { voice: 'v', settings: { a: 1, b: { c: 2, d: 3 } } })).toBe(
			speechChunkHash('x', { voice: 'v', settings: { b: { d: 3, c: 2 }, a: 1 } })
		);
	});

	it('is a SHA-256 hex digest', () => {
		expect(speechChunkHash('x', voice)).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe('sha256Hex', () => {
	it('matches the platform implementation', () => {
		const samples = [
			'',
			'abc',
			'a'.repeat(55),
			'a'.repeat(56),
			'b'.repeat(64),
			'\u00c6bler \u2014 \ud83d\ude00'
		];
		for (const sample of samples) {
			expect(sha256Hex(sample)).toBe(createHash('sha256').update(sample, 'utf8').digest('hex'));
		}
	});
});
