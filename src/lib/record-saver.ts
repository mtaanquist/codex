import {
	type Autosave,
	ConflictSaveError,
	keepaliveFits,
	RetryConflictError,
	SaveAgainError,
	saveFailure,
	saveTimeoutMs
} from './autosave';
import { createSaveBases } from './save-bases';
import { newSaveSource } from './save-order';
import { recordLanded, type LocalKeeper, type SavePosition } from './local-copies';
import { keptFields } from './record-fields';
import { textHash } from './text-hash';

// The save request for a note or an entity editor, with the conflict check
// the scene editors make (see scene-saver). Each save sends the fingerprints
// of the fields this editor saved or may have saved; when the record changed
// somewhere else (another tab or device), the server refuses with 409 and
// sends what it holds, and onConflict hands that to the editor, which keeps
// the writer's own fields until they choose.

export type RecordSaver<F> = {
	// The record's save endpoint.
	url: string;
	save: (opts: { keepalive: boolean; fields: F; body: Record<string, unknown> }) => Promise<void>;
	// The editor now shows these stored fields, so the next save builds on them.
	adopt: (stored: F) => void;
	// The next save replaces what the server holds; the server keeps that in
	// History first. With stored, the save builds on those fields (the version
	// the conflict reported); without, on what this editor last saved.
	keepMine: (stored?: F) => void;
	// The server changed the record by this editor's own hand, outside a save
	// (an accepted Assistant suggestion), from before to after. When before is
	// a version this editor saved or may have saved, after becomes its base,
	// so the next save is not taken for a change made elsewhere, and a
	// conflict notice the accept caused (reporting after) goes.
	rebase: (before: F, after: F) => void;
	// A save of these fields (a copy's, from a page now gone) is known to
	// have landed: the next save builds on them.
	landed: (fields: F) => void;
	// The fields the server last confirmed it holds for this editor.
	saved: () => F;
	// The server's time as it answered the last save that landed, or refused one
	// for the version the writer then chose about; '' before that.
	landedAt: () => string;
	// What tells the fields the writer changed in this window: saved, or while
	// a conflict is reported, what was saved when it was reported, so a save
	// forced out since (Load newer version sends the edits first) does not
	// make the writer's own edits look unchanged.
	base: () => F;
	// Where this editor's saves stand, and carrying on from a copy a page left
	// on the device (see local-copies), as the scene saver does.
	position: () => SavePosition;
	resume: (position: Omit<SavePosition, 'order'>) => void;
	// Saves wait for this first (a restored copy's landed check), but not a
	// page-hide save, which has no time to wait.
	holdUntil: (wait: Promise<unknown>) => void;
};

export function createRecordSaver<F>(options: {
	url: string;
	initial: F;
	// The canonical text of the fields (see record-fields).
	text: (fields: F) => string;
	onConflict: (stored: F | null) => void;
}): RecordSaver<F> {
	const { url, text, onConflict } = options;
	const bases = createSaveBases(text(options.initial));
	let saved = options.initial;
	let landedAt = '';
	let refusedAt = '';
	let overwrite = false;
	// Bumped whenever the editor settles a conflict, so a refusal for an older
	// save does not bring the notice back.
	let generation = 0;
	// The fingerprint of the stored version the notice shows, if one does.
	let conflictHash: string | null = null;
	// What this editor had saved when the reported conflict came in.
	let conflictSaved: F | null = null;
	function report(stored: F | null) {
		conflictHash = stored ? textHash(text(stored)) : null;
		if (!stored) conflictSaved = null;
		else conflictSaved ??= saved;
		onConflict(stored);
	}
	// Numbered as the scene editor's are: a save aborted on the timeout may
	// still reach the server after its retry (see save-order).
	const source = newSaveSource();
	let seq = 0;
	let hold: Promise<unknown> | null = null;

	return {
		url,
		async save({ keepalive, fields, body }) {
			// Before any wait, so the device copy written as the save starts
			// holds its number (and its fingerprint, unless held: nothing is sent
			// while held, and the bases may change with the landed answer).
			const number = ++seq;
			const started = generation;
			if (hold && !keepalive) {
				await hold;
				// The editor moved to another base meanwhile (it took the server's
				// fields back): these may be stale, so the next try reads them again.
				if (started !== generation) throw new SaveAgainError('base moved while held');
			}
			// A network error leaves the hash unsettled: the server may have saved it.
			const { hash, baseHashes } = bases.begin(text(fields));
			const json = JSON.stringify({
				...body,
				baseHashes,
				overwrite: overwrite || undefined,
				order: { source, seq: number }
			});
			const controller = new AbortController();
			// Covers reading a refusal's body too. Without it a stalled connection
			// holds a leave guard or Load newer version, which wait for this save.
			const timer = setTimeout(() => controller.abort(), saveTimeoutMs(json));
			const sentKeepalive = keepalive && keepaliveFits(json);
			try {
				const response = await fetch(url, {
					method: 'PUT',
					headers: { 'content-type': 'application/json' },
					keepalive: sentKeepalive,
					body: json,
					// A close-tab save sent as keepalive outlives the page; nothing
					// waits on it.
					signal: sentKeepalive ? undefined : controller.signal
				});
				bases.answered(hash, response.status);
				if (response.status === 409) {
					const answer = (await response.json().catch(() => null)) as
						(F & { conflict?: boolean; readAt?: string }) | null;
					// Without the stored version there is nothing to show the writer,
					// so the save is tried again rather than held without a notice.
					if (!answer?.conflict)
						throw new RetryConflictError('save refused without the stored version');
					// The editor moved to a new base while this save was out (an
					// accept landed, or the writer chose): the next try builds on it.
					if (started !== generation)
						throw new RetryConflictError('save refused before the base moved');
					const stored = { ...answer };
					delete stored.conflict;
					delete stored.readAt;
					refusedAt = answer.readAt ?? '';
					report(stored as F);
					throw new ConflictSaveError('changed somewhere else');
				}
				if (!response.ok) throw saveFailure(response.status);
				// A later save of this editor's landed first; this one changed
				// nothing, so the server does not hold its fields.
				const answer = (await response.json().catch(() => ({}))) as {
					superseded?: boolean;
					savedAt?: string;
				};
				landedAt = answer.savedAt ?? landedAt;
				if (answer.superseded) return;
			} finally {
				clearTimeout(timer);
			}
			if (started === generation) {
				bases.landed(hash);
				saved = fields;
				overwrite = false;
				// A save sent while a conflict showed (the edits sent before
				// loading the newer version) was taken: the server holds this
				// editor's fields, so nothing is in conflict any more.
				if (conflictSaved) report(null);
			}
		},
		adopt(stored) {
			generation++;
			if (conflictHash) landedAt = refusedAt;
			bases.reset(text(stored));
			saved = stored;
			overwrite = false;
			report(null);
		},
		keepMine(stored) {
			generation++;
			if (stored) {
				landedAt = refusedAt;
				bases.reset(text(stored));
				saved = stored;
			}
			overwrite = true;
			report(null);
		},
		rebase(before, after) {
			if (!bases.knows(textHash(text(before)))) return;
			// A save still on its way landed before the accept, so its answer
			// must not move the base back.
			generation++;
			bases.landed(textHash(text(after)));
			saved = after;
			// A refusal caused by the accept itself (a save that reached the
			// server just after it, which reported the accepted version) is
			// settled too; one that reported anything else is a real conflict.
			if (conflictHash === textHash(text(after))) report(null);
		},
		landed(fields) {
			// Added beside the base, not over it: a newer base (a rebase, or a
			// page-hide save answered meanwhile) must stay.
			const hash = textHash(text(fields));
			if (!bases.knows(hash)) bases.resume([...bases.current(), hash]);
		},
		saved: () => saved,
		landedAt: () => landedAt,
		base: () => conflictSaved ?? saved,
		position: () => ({ baseHashes: bases.current(), order: { source, seq } }),
		resume(position) {
			generation++;
			bases.resume(position.baseHashes);
		},
		holdUntil(wait) {
			hold = wait.catch(() => {});
		}
	};
}

// Puts back the fields this account left unsaved on this device (a reload or
// crash while offline, see local-copies) and saves them as an edit, built on
// what they were built on: a change made elsewhere since meets the conflict
// check. Skipped once the writer has typed here: the copy stays for the next
// time the editor opens.
export async function restoreLocalCopy<F extends object>(editor: {
	local: LocalKeeper<F>;
	saver: RecordSaver<F>;
	autosave: Autosave;
	text: (fields: F) => string;
	// The fields as the editor shows them; null before it is mounted.
	shown: () => F | null;
	show: (fields: F) => void;
	// The story an entry editor is opened in (its notes there are its fields).
	story?: string;
}): Promise<void> {
	const { local, saver, autosave, text } = editor;
	const copy = await local.read(() => void restoreLocalCopy(editor));
	const shown = editor.shown();
	// Typed here already, even if saved: an older copy must not go over it.
	if (!copy || !shown || autosave.hasUnsaved() || autosave.edits() > 0) return;
	// Only the fields the writer changed in the copy (against what its editor
	// had saved); the rest as shown now, so a change made elsewhere to them is
	// not undone. Unless the server holds one of the copy's unanswered saves:
	// the writer may have typed back over it, so the copy goes back whole.
	const unanswered = copy.baseHashes.slice(1).includes(textHash(text(shown)));
	const fields = copy.base && !unanswered ? keptFields(copy.data, copy.base, shown) : copy.data;
	// Unless the server already holds them (a page-hide save that landed).
	if (text(fields) === text(shown)) return local.drop(copy);
	// Put back at once, not after the network; its save waits for the answer
	// whether a save of it landed, its page closed before that answer (#2698).
	const landed = recordLanded(saver.url, copy, text(copy.data), undefined, editor.story);
	saver.holdUntil(landed);
	saver.resume(copy);
	editor.show(fields);
	autosave.schedule();
	const putBack = autosave.edits();
	local.writeNow();
	const answer = await landed;
	// Only now: the copy holds the record of the outbox's sends (sent), and a
	// page closed during the wait leaves it for the next open.
	// shortcut: closed during the wait, both this copy and the put-back (new
	// source, old bases) stay, and a replay can make a needless conflict copy;
	// carry sent over to the put-back if that shows up.
	local.drop(copy);
	// Landed, and nothing changed here since (typed, or an accepted suggestion):
	// the server holds it, and its fields as they are now go back, not the
	// page's, which may have been read before that save committed. Otherwise
	// it goes as built, to the conflict check.
	const now = editor.shown();
	const current = answer?.fields;
	if (
		current &&
		typeof current === 'object' &&
		now &&
		autosave.edits() === putBack &&
		text(now) === text(fields)
	) {
		saver.adopt(current as F);
		editor.show(current as F);
		autosave.discard();
	} else if (answer) {
		// Typed on meanwhile: the server holds the copy, so the next save
		// builds on it rather than meeting the writer's own text as a conflict.
		saver.landed(copy.data);
	}
}
