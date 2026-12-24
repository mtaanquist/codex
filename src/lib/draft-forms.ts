// Brief forms for a scene or chapter draft that the writer has open, and a quick
// note not saved yet, so one half typed is still there after the panel was
// closed, another scene was opened, or the page was reloaded. Kept in memory and
// in sessionStorage (this tab only, gone when it closes), and dropped when the
// draft is started, the form is cancelled, the note is saved, or the writer
// signs out.

import { untrack } from 'svelte';
import { page } from '$app/state';

const PREFIX = 'codex.draft-form.';
const memory = new Map<string, unknown>();
// Keyed by the signed-in account too, so an account's sign-out drops its own
// briefs and no one else's (a tab is per browser tab, not per account).
const keyOf = (kind: Kind, id: string) => `${PREFIX}${page.data.user?.id ?? 'none'}.${kind}.${id}`;
// The key before it named the account: a brief this tab kept before the update
// is still read (sign-out drops these with any account's).
const oldKeyOf = (kind: Kind, id: string) => `${PREFIX}${kind}.${id}`;

type Kind = 'scene' | 'chapter' | 'quick-note';

// Private browsing and a full or blocked store throw; the memory copy then
// carries the form for the page's life.
function store(): Storage | null {
	try {
		return typeof sessionStorage === 'undefined' ? null : sessionStorage;
	} catch {
		return null;
	}
}

// parse makes the form from a stored value, field by field: a field that is
// missing or not the type expected (the length box bound while empty, a value
// from an older version of the app) takes its default, so one odd field never
// costs the writer the brief they typed. It returns undefined only for a
// value that is no form at all, which is then dropped.
export function readDraftForm<T>(
	kind: Kind,
	id: string,
	parse: (value: unknown) => T | undefined
): T | undefined {
	const key = keyOf(kind, id);
	let value: unknown;
	if (memory.has(key)) value = memory.get(key);
	else {
		try {
			const raw = store()?.getItem(key) ?? store()?.getItem(oldKeyOf(kind, id));
			if (!raw) return undefined;
			value = JSON.parse(raw);
		} catch {
			value = null;
		}
	}
	const form = parse(value);
	if (form === undefined) dropDraftForm(kind, id);
	return form;
}

// A stored value as a plain object, for a parse function to read fields off.
export function storedFields(value: unknown): Record<string, unknown> | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

// A stored length in words: null when the box was empty or the value is not
// a number, for the caller's default to stand in.
export function storedWords(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function keepDraftForm(kind: Kind, id: string, value: unknown): void {
	// The cards call this from an effect: a page data refresh must not run it
	// again and bring back a form dropped a moment before.
	const key = untrack(() => keyOf(kind, id));
	memory.set(key, value);
	try {
		store()?.setItem(key, JSON.stringify(value));
	} catch {
		// Kept in memory only.
	}
}

export function dropDraftForm(kind: Kind, id: string): void {
	const key = keyOf(kind, id);
	memory.delete(key);
	try {
		store()?.removeItem(key);
		store()?.removeItem(oldKeyOf(kind, id));
	} catch {
		// Nothing was stored.
	}
}

// For sign-out: the next person at this browser does not find the account's
// briefs. Keys from before they named an account go with any.
export function dropAllDraftForms(account: string): void {
	const theirs = (key: string) =>
		[`${PREFIX}${account}.`, `${PREFIX}scene.`, `${PREFIX}chapter.`].some((start) =>
			key.startsWith(start)
		);
	for (const key of memory.keys()) if (theirs(key)) memory.delete(key);
	try {
		const held = store();
		if (!held) return;
		for (let i = held.length - 1; i >= 0; i--) {
			const key = held.key(i);
			if (key && theirs(key)) held.removeItem(key);
		}
	} catch {
		// Nothing was stored.
	}
}
