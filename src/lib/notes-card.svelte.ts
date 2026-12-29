import { tick } from 'svelte';
import { page } from '$app/state';
import { newId } from '#lib/outbox';
import type { NewNote, NoteListItem, NoteOriginKind } from '#lib/wire-types';

// The notes card (NotesCard, in the root layout) and what asks for it: the top
// bar, the shortcut, the command palette and the Notes tabs.
export const notesCard = $state<{
	view: 'closed' | 'list' | 'note';
	// The note asked for: its id, picked here for a new one.
	note: string | null;
	isNew: boolean;
	// A new note for the whole universe, from its own New note button.
	forUniverse: boolean;
	// Whether the note was opened from the list, which Esc then goes back to.
	fromList: boolean;
	// Counts the asks, so asking again for what is open still moves the cursor there.
	asks: number;
	// Counts the changes the card saved, for the badge and the page's lists.
	changes: number;
}>({
	view: 'closed',
	note: null,
	isNew: false,
	forUniverse: false,
	fromList: false,
	asks: 0,
	changes: 0
});

export function openNotes(): void {
	// Asked while a note is open: the cursor goes into it.
	if (notesCard.view === 'closed') notesCard.view = 'list';
	notesCard.asks++;
}

// Whether the open note may go: set by the card, which asks the writer when that
// would lose text neither saved nor kept on this device.
export const leaving: { allowed: () => true | Promise<boolean> } = { allowed: () => true };

// Notes changed since their own page was last gone to, each with its last save.
// Reading a note, in the card or on its page, waits for that: before it, a note
// just left would come back as it was. Set by NoteEditor as it goes.
export const noteSaves: Record<string, Promise<unknown> | undefined> = {};

// Whether the writer has put the cursor outside the card, also since `from` had
// it. The card asks after every wait, and then leaves the cursor alone. A dialog
// is elsewhere too: the writer may be typing in the command palette.
export function cursorElsewhere(from?: Element | null): boolean {
	const at = document.activeElement;
	if (!at || at === document.body || at === from) return false;
	return !at.closest('.notes-card');
}

// A page's list of notes, read again on its own once the card has changed one.
// Not by reading the page again: a failed read there makes Kit load the whole
// page, and a good one can write over what is typed in an autosaving form.
export function freshNotes(
	fromPage: () => NoteListItem[],
	of: 'scene' | 'story' | 'universe' | 'all',
	id: () => string | undefined = () => undefined
) {
	let read = $state.raw<{ instead: NoteListItem[]; notes: NoteListItem[] } | null>(null);
	// Derived, so other news in the page's data does not read the list again.
	const listed = $derived(fromPage());
	const query = $derived(`of=${of}&id=${id() ?? ''}`);
	$effect(() => {
		const instead = listed;
		const url = `/api/notes?${query}`;
		// Also for a page that was loading while the card saved.
		if (notesCard.changes === 0) return;
		let current = true;
		fetch(url)
			.then((response) => (response.ok ? response.json() : null))
			.catch(() => null)
			.then((data: { notes: NoteListItem[] } | null) => {
				if (current && data) read = { instead, notes: data.notes };
			});
		return () => (current = false);
	});
	return {
		get notes() {
			return read?.instead === listed ? read.notes : listed;
		}
	};
}

export async function closeNotes(): Promise<void> {
	if (await leaving.allowed()) notesCard.view = 'closed';
}

/** Opens a note by id, or 'new' for an empty one. */
export async function openNote(
	note: string,
	opts: { fromList?: boolean; forUniverse?: boolean } = {}
) {
	if (notesCard.view === 'note' && note !== notesCard.note) {
		const from = document.activeElement;
		const allowed = leaving.allowed();
		if (allowed !== true) {
			if (!(await allowed)) return;
			// The question gives the cursor back as it goes.
			await tick();
			if (cursorElsewhere(from)) return;
		}
	}
	Object.assign(notesCard, {
		view: 'note',
		note: note === 'new' ? newId() : note,
		isNew: note === 'new',
		fromList: opts.fromList ?? false,
		forUniverse: opts.forUniverse ?? false
	});
	notesCard.asks++;
}

/** For a link to a note's own page: a plain click opens the card instead, and
 * a click with a modifier stays the browser's. */
export function openNoteOnClick(event: MouseEvent, id: string): void {
	if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
	event.preventDefault();
	void openNote(id);
}

// The chat the Assistant panel shows, kept here by the panel.
export const openChat = $state<{ id: string | null; title: string }>({ id: null, title: '' });

type Named = { id: string; name?: string | null; title?: string | null };

// Where the writer is, from the open page's data. Only the writer's own pages:
// a public page's data names someone else's story.
export function notesPlace() {
	const own = /^\/(stories|universes)\//.test(page.route.id ?? '');
	const data = (own ? page.data : {}) as {
		story?: Named;
		universe?: Named;
		selectedScene?: Named | null;
		selected?: Named | null;
		selectedKind?: NoteOriginKind;
	};
	const chat = openChat.id
		? { kind: 'chat' as const, id: openChat.id, name: openChat.title }
		: null;
	let spot: { kind: NoteOriginKind; id: string; name: string } | null = null;
	if (data.selectedScene) {
		const { id, title } = data.selectedScene;
		spot = { kind: 'scene', id, name: title || 'Untitled scene' };
	} else if (data.selected && data.selectedKind) {
		const { id, name, title } = data.selected;
		spot = { kind: data.selectedKind, id, name: name || title || 'Untitled entry' };
	}
	return {
		// The scene or Plan entry; else the chat.
		spot: spot ?? chat,
		// The chat, while something else is the spot.
		chat: spot ? chat : null,
		story: data.story ? { id: data.story.id, name: data.story.title ?? '' } : null,
		universe: data.universe ? { id: data.universe.id, name: data.universe.name ?? '' } : null
	};
}

/** A note made here and now. fromChat: the cursor was in the Assistant panel. */
export function newNoteHere(fromChat: boolean, forUniverse: boolean): NewNote {
	const { spot, chat, story, universe } = notesPlace();
	const origin = (fromChat && chat) || spot;
	return {
		storyId: forUniverse ? null : (story?.id ?? null),
		universeId: universe?.id ?? null,
		origin: origin ?? { kind: 'page', id: null, name: document.title.replace(/ - Codex$/, '') }
	};
}
