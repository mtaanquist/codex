// The words of a scene as they are read aloud. Pure, so the browser's own
// voices and a server voice read exactly the same text.
//
// A scene body is markdown with a few Codex additions. Mentions, comments and
// selection marks live beside the text (as plain names, or as anchored rows),
// so nothing about them is in body_md. What is in it and is not read:
// markdown syntax (emphasis, headings, quotes, lists, links keep their text),
// images, the paragraph command markers (\center, \indent and friends), \page
// breaks, and "TODO:" lines, which are notes to the writer.

import { markdownToPlainText } from './markdown.ts';
import { findTodoLines } from './todo-markers.ts';
import { sha256Hex } from './sha256.ts';

// The body with its TODO lines cut out, newline and all, so a TODO line inside
// a paragraph does not split it in two.
function withoutTodoLines(body: string): string {
	let out = '';
	let from = 0;
	for (const line of findTodoLines(body)) {
		out += body.slice(from, line.from);
		from = Math.min(body.length, line.to + 1);
	}
	return out + body.slice(from);
}

// The paragraphs to read, in order: one entry per block of prose (a paragraph,
// a heading, a list item), whitespace collapsed, empty blocks dropped.
export function speakableParagraphs(body: string): string[] {
	return markdownToPlainText(withoutTodoLines(body).replace(/\r\n?/g, '\n'))
		.split('\n')
		.filter(Boolean);
}

// A run of paragraphs sent to a voice in one request. first and last are the
// indexes of the paragraphs it covers; a paragraph longer than the limit is
// cut into several chunks that share its index.
export type SpeechChunk = { text: string; first: number; last: number };

const PARAGRAPH_JOIN = '\n\n';

// Cuts one over-long paragraph into pieces of at most `limit` characters:
// at a sentence end where one fits, else at a space, else mid-word.
function splitLong(text: string, limit: number): string[] {
	const pieces: string[] = [];
	let rest = text;
	while (rest.length > limit) {
		const window = rest.slice(0, limit + 1);
		let cut = -1;
		for (const match of window.matchAll(/[.!?]["'\u201d\u2019)\]]*\s+/g)) {
			const end = match.index + match[0].trimEnd().length;
			if (end <= limit) cut = end;
		}
		if (cut <= 0) cut = window.lastIndexOf(' ');
		if (cut <= 0) cut = limit;
		pieces.push(rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).trimStart();
	}
	if (rest) pieces.push(rest);
	return pieces;
}

// Groups paragraphs, in order, into chunks of at most `limit` characters
// (paragraphs are joined by a blank line, which counts). A voice provider
// charges and caches per chunk, so editing one paragraph changes only the
// chunk that holds it.
export function chunkParagraphs(paragraphs: string[], limit: number): SpeechChunk[] {
	if (!Number.isInteger(limit) || limit < 1)
		throw new RangeError('limit must be a positive integer');
	const chunks: SpeechChunk[] = [];
	let open: SpeechChunk | null = null;
	paragraphs.forEach((paragraph, index) => {
		if (paragraph.length > limit) {
			if (open) chunks.push(open);
			open = null;
			for (const piece of splitLong(paragraph, limit)) {
				chunks.push({ text: piece, first: index, last: index });
			}
			return;
		}
		if (open && open.text.length + PARAGRAPH_JOIN.length + paragraph.length <= limit) {
			open.text += PARAGRAPH_JOIN + paragraph;
			open.last = index;
			return;
		}
		if (open) chunks.push(open);
		open = { text: paragraph, first: index, last: index };
	});
	if (open) chunks.push(open);
	return chunks;
}

// What a voice reads a chunk with. settings holds whatever the provider takes
// (speed, stability and so on); key order does not matter.
export type SpeechVoiceOptions = {
	voice: string;
	model?: string;
	settings?: Record<string, unknown>;
	format?: string;
};

// JSON with object keys sorted, so two equal settings objects always give the
// same string.
function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
	if (value && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
	}
	return JSON.stringify(value ?? null);
}

// The fingerprint a saved chunk of audio is filed under: the prepared text and
// everything that changes how it sounds. It is taken over the prepared text,
// not the markdown, so a formatting-only edit (bold, alignment, a blank line)
// keeps the audio. Bump the leading version if the text preparation changes
// what is read.
export function speechChunkHash(text: string, options: SpeechVoiceOptions): string {
	return sha256Hex(
		stableJson([
			'speech-v1',
			text,
			options.voice,
			options.model ?? '',
			options.settings ?? {},
			options.format ?? ''
		])
	);
}
