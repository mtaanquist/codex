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

// Raw HTML is shown as text in Codex (the renderer escapes it), but its tags
// and comments are not words, so they are not read.
const HTML_COMMENT = /<!--[\s\S]*?-->/g;
const HTML_BREAK = /<br\s*\/?>/gi;
const HTML_TAG = /<\/?[a-zA-Z][^<>]*>/g;

// The paragraphs to read, in order: one entry per block of prose (a paragraph,
// a heading, a list item), whitespace collapsed, empty blocks dropped.
export function speakableParagraphs(body: string): string[] {
	const normalised = body.replace(/\r\n?/g, '\n').replace(HTML_COMMENT, ' ');
	return markdownToPlainText(withoutTodoLines(normalised))
		.split('\n')
		.map((line) => line.replace(HTML_BREAK, ' ').replace(HTML_TAG, '').replace(/\s+/g, ' ').trim())
		.filter(Boolean);
}

// A piece of a paragraph sent to a voice in one request. Each paragraph is its
// own chunk, or several when it is longer than the limit, so an edit to one
// paragraph changes only that paragraph's chunks. Continuity across chunks is
// the voice provider's job (request ids), not the grouping's.
export type SpeechChunk = { text: string; paragraph: number };

const SENTENCE_END = /[.!?]["'\u201d\u2019)\]]*\s+/g;

// Cuts a text into pieces of at most `limit` UTF-16 code units (JavaScript
// string length, which is what most providers count as characters): at a
// sentence end where one fits, else at a space, else mid-word, never between
// the two halves of a surrogate pair (an emoji, say).
export function splitText(text: string, limit: number): string[] {
	if (!Number.isInteger(limit) || limit < 2)
		throw new RangeError('limit must be an integer of 2 or more');
	const pieces: string[] = [];
	let rest = text;
	while (rest.length > limit) {
		const window = rest.slice(0, limit + 1);
		let cut = -1;
		for (const match of window.matchAll(SENTENCE_END)) {
			const end = match.index + match[0].trimEnd().length;
			if (end <= limit) cut = end;
		}
		if (cut <= 0) cut = window.lastIndexOf(' ');
		if (cut <= 0) {
			cut = limit;
			const before = rest.charCodeAt(cut - 1);
			if (before >= 0xd800 && before <= 0xdbff) cut--;
		}
		pieces.push(rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).trimStart();
	}
	if (rest) pieces.push(rest);
	return pieces;
}

// One chunk per paragraph, in order, splitting only a paragraph longer than
// `limit` (see splitText). A voice provider charges and caches per chunk.
export function chunkParagraphs(paragraphs: string[], limit: number): SpeechChunk[] {
	return paragraphs.flatMap((paragraph, index) =>
		splitText(paragraph, limit).map((text) => ({ text, paragraph: index }))
	);
}

// The chunks of a scene body, in order. The player and the server both cut
// the text this way, so a chunk index and hash mean the same on each side.
export function speechChunks(body: string, limit: number): SpeechChunk[] {
	return chunkParagraphs(speakableParagraphs(body), limit);
}

// What a voice reads a chunk with. settings holds whatever the provider takes
// (speed, stability and so on); key order does not matter.
export type SpeechVoiceOptions = {
	// The service and the server it is reached at (the origin of its address),
	// so audio from one server is never filed under another's voice of the
	// same name.
	provider?: string;
	server?: string;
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
			'speech-v2',
			text,
			options.provider ?? '',
			options.server ?? '',
			options.voice,
			options.model ?? '',
			options.settings ?? {},
			options.format ?? ''
		])
	);
}
