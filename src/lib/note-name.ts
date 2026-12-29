import type { NoteOrigin } from './wire-types.ts';

// How a list names a note and what it shows under the name: its title and the
// start of its text, or, until it has a title, its first line and the rest.
type Listed = { title: string | null; excerpt: string };

const lines = (text: string) =>
	text
		.split('\n')
		.map((line) => line.replace(/^#+\s+/, '').trim())
		.filter(Boolean);

export function noteName({ title, excerpt }: Listed): string {
	return title || lines(excerpt)[0] || 'Untitled note';
}

export function notePreview({ title, excerpt }: Listed): string {
	return lines(excerpt)
		.slice(title ? 0 : 1)
		.join(' ');
}

/** Where a note was made, in words. */
export function originLabel({ kind, name }: Pick<NoteOrigin, 'kind' | 'name'>): string {
	if (kind === 'chat') return `Assistant chat: ${name}`;
	return kind === 'scene' || kind === 'page' ? name : `Plan: ${name}`;
}
