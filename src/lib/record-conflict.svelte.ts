import type { Autosave, NotSent } from './autosave';
import type { LocalKeeper, SavePosition } from './local-copies';
import type { RecordSaver } from './record-saver';
import { holdEdits, keptFields, type HeldEdits } from './record-fields';

type ConflictEditor<F> = {
	saver: RecordSaver<F>;
	autosave: Autosave;
	// The fields as the editor shows them; null before it is mounted.
	shown: () => F | null;
	show: (fields: F) => void;
	// Called with the fields about to be shown on Load newer version and on
	// Keep mine (the entry editor's rename offer follows them).
	adopting?: (fields: F, on: 'load' | 'keep') => void;
	// The held version's device copy, under its own target (snapshot:
	// heldCopy), so the edits typed after loading the newer version, which the
	// editor's own copy keeps, do not write over it.
	held: LocalKeeper<F>;
	// The editor's own device copy.
	local: LocalKeeper<F>;
};

// A note or entry editor's answer to a save refused because the record
// changed in another window (the scene and review editors have their own:
// they hold text, not fields). Load newer version, Keep mine, and Put back.
// The editor is passed as a function, read only when the writer acts, so the
// saver and autosave can be made after this and report into it.
export class RecordConflict<F extends object> {
	// The stored record, when a save was refused because it changed elsewhere.
	// Raw (not deep) state, here and in kept: the saver and the device copies
	// take these objects, and IndexedDB cannot clone a state proxy.
	conflict = $state.raw<F | null>(null);
	// Set when edits typed since a refusal could not be sent (offline).
	notSent = $state<NotSent>(false);
	// The writer's own version, held after they loaded the newer one (see
	// holdEdits).
	kept = $state.raw<HeldEdits<F> | null>(null);
	#settling = false;
	// Put back, and its save not yet known to have landed or reached the device
	// copy: the held copy stays, the only one on the device, until a save lands (saved).
	#clearHeldOnSave = false;

	#editor: () => ConflictEditor<F>;
	constructor(editor: () => ConflictEditor<F>) {
		this.#editor = editor;
	}

	holding = (): 'conflict' | 'kept' | null =>
		this.conflict ? 'conflict' : this.kept ? 'kept' : null;

	loadNewer = async () => {
		const { saver, autosave, shown, show, adopting, held } = this.#editor();
		if (!shown() || !this.conflict || this.#settling) return;
		this.#settling = true;
		try {
			// Edits typed since the refusal go out first: refused, the server
			// keeps them with this window's other refused versions (shown in
			// History). If they could not be sent, nothing is loaded.
			const delivered = await autosave.settle();
			// No conflict left: those edits were taken, so nothing loads.
			const mine = shown();
			if (!mine || !this.conflict) {
				this.notSent = false;
				return;
			}
			this.notSent = delivered ? false : autosave.notSentReason();
			if (!delivered) return;
			// A second load keeps the writer's own version, not the newer one
			// shown since.
			const before = this.kept;
			this.#clearHeldOnSave = false;
			this.kept = holdEdits(before, mine, saver.base());
			// The held copy is on the device before the editor's own copy, which
			// holds the same edits, goes with the discard below.
			held.writeNow();
			const onDevice = await held.kept();
			// Not on the device, typed meanwhile (or settled): nothing loads, so
			// nothing typed is dropped unsent; the writer chooses again.
			const now = shown();
			if (!onDevice || !now || !this.conflict || JSON.stringify(now) !== JSON.stringify(mine)) {
				this.kept = before;
				if (before) held.writeNow();
				else held.clear();
				// Not silent: the writer selects it again once the typing is saved.
				this.notSent = this.conflict ? 'retry' : false;
				return;
			}
			const stored = this.conflict;
			saver.adopt(stored);
			adopting?.(stored, 'load');
			show(stored);
			// What is shown now is what the server holds: nothing to save. The
			// held copy keeps the writer's version until put back or closed.
			autosave.discard();
		} finally {
			this.#settling = false;
		}
	};

	keepMine = () => {
		const { saver, autosave, shown, show, adopting } = this.#editor();
		if (!this.conflict) return;
		this.notSent = false;
		// A field not changed here is not the writer's to keep: the other
		// window's stands, so a change made there is not undone.
		const mine = shown();
		if (mine) {
			const fields = keptFields(mine, saver.base(), this.conflict);
			adopting?.(fields, 'keep');
			show(fields);
		}
		saver.keepMine(this.conflict);
		autosave.schedule();
		void autosave.flush();
	};

	// The writer is done with the held version: its device copy goes too.
	dismiss = () => {
		this.kept = null;
		this.#editor().held.clear();
	};

	// The held version replaces the newer one, which stays in History. Only
	// the fields changed in this window go back; the rest stay as shown. Edits
	// typed since Load newer version go out first, or they would be replaced unsent.
	putBack = async () => {
		const { saver, autosave, shown, show, held, local } = this.#editor();
		if (!this.kept || !shown() || this.#settling) return;
		this.#settling = true;
		try {
			const delivered = await autosave.settle();
			const now = shown();
			// A save refused again shows its own conflict; the held version waits.
			if (!this.kept || !now || this.conflict) return;
			this.notSent = delivered ? false : autosave.notSentReason();
			if (!delivered) return;
			show(keptFields(this.kept.mine, this.kept.base, now));
			this.kept = null;
			saver.keepMine();
			autosave.schedule();
			// Set before the flush, so a save landing during it (saved) lets the held copy go too.
			this.#clearHeldOnSave = true;
			// Once the save landed, or wrote the editor's own copy, which holds it now.
			void autosave
				.flush()
				.then(async () => {
					const safe = !autosave.hasUnsaved() || (await local.kept());
					// A version held again since (Load newer after a refusal) has its own copy.
					if (this.kept || !safe || !this.#clearHeldOnSave) return;
					this.#clearHeldOnSave = false;
					held.clear();
				})
				.catch(() => {});
		} finally {
			this.#settling = false;
		}
	};

	// A save landed (the autosave's 'saved'): the server holds the editor's text.
	saved = () => {
		if (!this.#clearHeldOnSave || this.kept) return;
		this.#clearHeldOnSave = false;
		this.#editor().held.clear();
	};

	// The held version as its device copy keeps it.
	heldCopy = (): (SavePosition & { data: F; base: F }) | null => {
		if (!this.kept) return null;
		return { data: this.kept.mine, base: this.kept.base, ...this.#editor().saver.position() };
	};

	// A held version a page left on the device (closed before it was put back
	// or dismissed) is held here again, to put back or dismiss.
	restoreHeld = async () => {
		const { held, shown } = this.#editor();
		const copy = await held.read();
		// Not once the editor is gone: its held keeper is released, and the copy stays for the next open.
		if (!copy?.base || this.kept || !shown()) return;
		this.kept = { mine: copy.data, base: copy.base };
		held.writeNow();
		held.drop(copy);
	};
}
