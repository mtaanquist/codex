import { browser } from '$app/env';
import { EditorView } from '@codemirror/view';
import { Compartment, EditorState, type TransactionSpec } from '@codemirror/state';
import { proseExtensions, showNewerText } from './editor';
import { createAutosave, PAGE_HIDE_WAIT_MS, type SaveStatus } from './autosave';
import { localCopyKeeper, type LocalKeeper } from './local-copies';
import { notesCard } from './notes-card.svelte';
import { syncLock } from './offline-copy';
import { createRecordSaver, restoreLocalCopy } from './record-saver';
import { replayAndRefresh } from './sync-status.svelte';
import { noteFields, noteFieldsText, type NoteFields } from './record-fields';
import { RecordConflict } from './record-conflict.svelte';
import type { NewNote } from './wire-types';

// One note being written in this window: its text, cursor and undo history, and
// its saves. The notes card and the note's own page both show this, one at a
// time, and take it over from each other as it is. So opening a note never waits
// for a save, and this window never meets its own words as a change made
// elsewhere. It lives until its last words are stored.

const SAVE_DEBOUNCE_MS = 800;

export type OpenedNote = {
	id: string;
	title: string | null;
	bodyMd: string;
	// The server's time as it read the note. A page can hold an older reading:
	// Kit reads one when the pointer passes over a link.
	readAt?: string;
};

type Opening = { account?: string; create: NewNote | null; prefill: string };

const live: Record<string, NoteSession | undefined> = {};
// What notes no longer live held last, for a page read before that was stored.
// shortcut: the last 20, raise it if an older reading of one before them shows up.
const stored: Record<string, (OpenedNote & { readAt: string }) | undefined> = {};
const MAX_STORED = 20;

/** The note to show: as this window has it, unless the server read it since. */
export function openNoteSession(note: OpenedNote, opening: Opening): NoteSession {
	// Never kept on the server, where one writer's note would meet another's.
	if (!browser) return new NoteSession(note, opening);
	const { id, readAt = '' } = note;
	const session = live[id];
	if (session) {
		if (!session.autosave.hasUnsaved() && readAt > session.asOf) session.adopt(note, readAt);
		return session;
	}
	const last = stored[id];
	return (live[id] = new NoteSession(last && readAt < last.readAt ? last : note, opening));
}

/** For the window's own events: a note no longer shown can still be saving. */
export const flushNotesOnPageHide = () => {
	for (const session of Object.values(live)) session?.autosave.flushOnPageHide();
};
export const warnOfUnsavedNotes = (event: BeforeUnloadEvent) => {
	for (const session of Object.values(live)) {
		// Left, and on this device: the next visit sends it.
		if (session && (session.shown || !session.onDevice)) session.autosave.warnBeforeUnload(event);
	}
};

export class NoteSession {
	readonly id: string;
	title = $state('');
	status = $state<SaveStatus>('idle');
	// What makes a note not stored yet, sent with its saves until one lands.
	create: NewNote | null;
	onCreated: (() => void) | undefined;
	#created: boolean;
	#account: string | undefined;
	#readAt: string;
	#history = new Compartment();
	// The text while no view shows it; the view has it otherwise.
	#state: EditorState;
	#view: EditorView | undefined;
	#onTaken: (() => void) | undefined;
	#prefilled: boolean;
	#restored = false;
	#dropped = false;
	// No longer shown, and its last words are on this device.
	onDevice = false;
	// A save landed since the lists of notes were last told.
	#changed = false;

	constructor(note: OpenedNote, { account, create, prefill }: Opening) {
		this.id = note.id;
		this.title = note.title ?? '';
		this.create = create;
		this.#created = !create;
		this.#prefilled = !!prefill;
		this.#account = account;
		this.#readAt = note.readAt ?? '';
		this.#state = EditorState.create({
			doc: prefill || note.bodyMd,
			extensions: proseExtensions({
				label: 'Note text',
				placeholder: 'Jot anything: ideas, threads to pull, things to remember...',
				onDocChanged: () => this.autosave.schedule(),
				compartments: { history: this.#history }
			})
		});
		this.saver = createRecordSaver<NoteFields>({
			url: `/api/notes/${note.id}`,
			initial: noteFields(note.title, note.bodyMd),
			text: noteFieldsText,
			onConflict: (theirs) => (this.flow.conflict = theirs)
		});
		this.local = localCopyKeeper<NoteFields>({
			account,
			target: `note:${note.id}`,
			snapshot: () => ({
				// With what makes a new note, so the outbox can make it too.
				data: { ...this.#fields(), ...this.#creating() },
				base: this.saver.saved(),
				...this.saver.position()
			})
		});
		this.held = localCopyKeeper<NoteFields>({
			account,
			target: `note:${note.id}:held`,
			snapshot: () => this.flow.heldCopy()
		});
		this.autosave = createAutosave({
			local: this.local,
			debounceMs: SAVE_DEBOUNCE_MS,
			// Each save would only be refused again until the writer chooses.
			// Not once left: refused again, the note is let go.
			held: () => this.shown && this.flow.conflict !== null,
			onStatus: (status) => {
				this.status = status;
				if (status === 'saved') {
					this.flow.saved();
					this.#changed = true;
				}
				if (status !== 'saving' && !this.#view) void this.#letGo();
			},
			save: ({ keepalive }) => this.#save(keepalive)
		});
	}

	readonly saver;
	readonly local: LocalKeeper<NoteFields>;
	readonly held: LocalKeeper<NoteFields>;
	readonly autosave;
	readonly flow: RecordConflict<NoteFields> = new RecordConflict<NoteFields>(() => ({
		saver: this.saver,
		autosave: this.autosave,
		shown: this.#shown,
		show: this.#show,
		held: this.held,
		local: this.local
	}));

	get state() {
		return this.#view?.state ?? this.#state;
	}
	dispatch(spec: TransactionSpec) {
		if (this.#view) this.#view.dispatch(spec);
		else this.#state = this.#state.update(spec).state;
	}

	#fields = () => noteFields(this.title, this.state.doc.toString());
	// Not once dropped: a copy read late stays for the next open.
	#shown = () => (this.#dropped ? null : this.#fields());
	// Undo history is cleared with the text (see showNewerText), or undo would
	// bring the replaced version back and save it.
	#show = (fields: NoteFields) => {
		this.title = fields.title ?? '';
		if (this.state.doc.toString() !== fields.bodyMd)
			showNewerText(this, fields.bodyMd, this.#history);
	};
	// Not a state proxy: the device copy cannot hold one.
	#creating = () => (this.#created ? {} : { create: $state.snapshot(this.create) });

	async #save(keepalive: boolean) {
		const fields = this.#fields();
		const { title } = this;
		// Typed and taken out again before a save: nothing to make a note of.
		if (!this.#created && !title.trim() && !fields.bodyMd.trim()) return;
		await this.saver.save({
			keepalive,
			fields,
			body: {
				title,
				bodyMd: fields.bodyMd,
				...(this.#created ? {} : { account: this.#account, ...this.#creating() })
			}
		});
		if (this.#created) return;
		this.#created = true;
		notesCard.changes++;
		this.onCreated?.();
	}

	get shown() {
		return !!this.#view;
	}
	/** The server's time this text is known to be as new as. */
	get asOf() {
		const landed = this.saver.landedAt();
		return landed > this.#readAt ? landed : this.#readAt;
	}
	/** The server read the note after this text was stored: that stands. */
	adopt(note: OpenedNote, readAt: string) {
		this.#readAt = readAt;
		const fields = noteFields(note.title, note.bodyMd);
		if (noteFieldsText(fields) === noteFieldsText(this.saver.saved())) return;
		this.saver.adopt(fields);
		this.#show(fields);
		this.autosave.discard();
	}

	/** Shows the note here, taking it over from where it was shown. */
	attach(parent: HTMLElement, onTaken?: () => void): EditorView {
		const taken = this.#onTaken;
		this.#unmount();
		this.#onTaken = onTaken;
		const view = (this.#view = new EditorView({ parent, state: this.#state }));
		taken?.();
		// A new note's first words, or a title typed into the server-rendered field
		// before hydration: its input event fired before the handler was attached.
		// The field has autocomplete off, so browser form restoration cannot put
		// stale text there to be saved.
		const typed = this.#prefilled || this.#fields().title !== this.saver.saved().title;
		if (typed && !this.autosave.hasUnsaved()) this.autosave.schedule();
		this.#prefilled = false;
		if (!this.#restored) {
			this.#restored = true;
			void restoreLocalCopy({
				local: this.local,
				saver: this.saver,
				autosave: this.autosave,
				text: noteFieldsText,
				shown: this.#shown,
				show: this.#show
			});
			void this.flow.restoreHeld();
		}
		return view;
	}

	/** The place that showed it goes; nothing, when another took it over.
	 * givenUp: the writer agreed to lose what is not saved. */
	detach(view: EditorView, givenUp: boolean) {
		if (view !== this.#view) return;
		this.#unmount();
		if (givenUp) void this.drop();
		else void this.#finish();
	}

	#unmount() {
		if (!this.#view) return;
		this.onDevice = false;
		this.#state = this.#view.state;
		this.#view.destroy();
		this.#view = undefined;
		this.#onTaken = undefined;
	}

	async flush(): Promise<void> {
		await this.autosave.flush();
		await this.autosave.pageHideSettled(PAGE_HIDE_WAIT_MS);
	}

	// Left: the last words go out, held or not (the server keeps refused edits).
	async #finish() {
		this.#tellLists();
		await this.autosave.settle();
		await this.autosave.pageHideSettled(PAGE_HIDE_WAIT_MS);
		await this.#letGo();
	}
	// Until the server has the words of a note no longer shown, or refused them
	// for good, it stays live and the autosave keeps trying.
	async #letGo() {
		this.onDevice = await this.local.kept();
		if (this.#view || this.#dropped) return;
		this.#tellLists();
		const unsaved = this.autosave.hasUnsaved();
		const refused = this.autosave.notSentReason() === 'refused' && this.onDevice;
		if (unsaved && !this.flow.conflict && !refused) return;
		await this.drop();
		const account = this.#account;
		if (!unsaved || !this.onDevice || !account) return;
		// The outbox takes the copy from here, and tells the writer. In the lock
		// every sync takes, so nothing is sent twice.
		const replay = () => replayAndRefresh(account);
		void (navigator.locks ? navigator.locks.request(syncLock(account), replay) : replay());
	}
	#tellLists() {
		if (this.#changed) notesCard.changes++;
		this.#changed = false;
	}

	/** Lets the note go as it is, without another save. */
	async drop() {
		if (this.#dropped) return;
		this.#dropped = true;
		if (live[this.id] === this) delete live[this.id];
		if (this.#created) {
			delete stored[this.id];
			stored[this.id] = { ...this.saver.saved(), id: this.id, readAt: this.asOf };
			const ids = Object.keys(stored);
			if (ids.length > MAX_STORED) delete stored[ids[0]];
		}
		this.held.release();
		await this.autosave.teardown(false);
	}
}
