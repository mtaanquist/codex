import type { Autosave, NotSent } from './autosave';
import type { ConflictHolding } from './conflict-leave';
import { partsGiven, withoutCopy, type HeldPart } from './held-version';
import type { SceneConflict, SceneSaver } from './scene-saver';

// A scene editor's text and title, and which of them were changed in this window.
export type SceneVersion = {
	bodyMd: string;
	title: string;
	bodyEdited: boolean;
	titleEdited: boolean;
};

type SceneConflictEditor = {
	saver: SceneSaver;
	autosave: Autosave;
	// What the editor shows; null before it is mounted and once it is gone.
	shown: () => SceneVersion | null;
	// Shows the parts given, with undo history cleared (see showNewerText).
	// stored: they are the server's, not the writer's own put back.
	show: (parts: { bodyMd?: string; title?: string }, stored: boolean) => void;
	// The page is swapping the scene. The paused editor would drop a swap-in,
	// and the next save would then overwrite the newer text, so nothing is done.
	paused: () => boolean;
	// Queues a save of what the editor shows now.
	schedule: () => void;
};

// The Write pane's and the review centre's answer to a save refused because
// the scene changed in another window: Load newer version, Keep mine, and Put
// back (notes and entries have RecordConflict). A part not changed here is not
// the writer's to keep: the other window's stands. The editor is passed as a
// function, read only when the writer acts, so the saver and autosave can be
// made after this and report into it.
export class SceneConflictFlow {
	// The stored scene, when a save was refused because it changed elsewhere.
	conflict = $state.raw<SceneConflict | null>(null);
	// Set when edits typed since a refusal could not be sent (offline).
	notSent = $state<NotSent>(false);
	// The writer's own version, held after they loaded the newer one.
	kept = $state.raw<SceneVersion | null>(null);
	// The conflict copies whose text kept holds, and which parts of it each gave.
	#keptCopies: HeldPart[] = [];
	// True while Load newer version or Put back is under way.
	settling = false;

	#editor: () => SceneConflictEditor;
	constructor(editor: () => SceneConflictEditor) {
		this.#editor = editor;
	}

	// The saver's onConflict.
	report = (next: SceneConflict | null) => {
		this.conflict = next;
		// A held version predates the merge or split too: putting it back
		// would replace the whole scene with part of it (#2706).
		if (next?.partial) this.kept = null;
	};

	// The writer's own version waits for their choice, or is held to put back.
	holding = (): ConflictHolding => (this.conflict ? 'conflict' : this.kept ? 'kept' : null);

	// Swap in the newer text. The edits made here are held, to put back; the
	// server kept them when it refused them (refused-edits, shown in History).
	loadNewer = async () => {
		const { saver, autosave, shown, paused } = this.#editor();
		if (!shown() || !this.conflict || paused() || this.settling) return;
		this.settling = true;
		try {
			// Edits typed since the refusal go out first: refused, the server
			// keeps them with this window's other refused versions (shown in
			// History). If they could not be sent, nothing is loaded.
			const delivered = await autosave.settle();
			const now = shown();
			if (!now || paused()) return;
			if (!this.conflict) {
				// They were taken (the writer undid the change that clashed, such
				// as a title edit): the scene holds this text, so the older text
				// the notice reported must not replace it.
				this.notSent = false;
				return;
			}
			this.notSent = delivered ? false : autosave.notSentReason();
			if (!delivered) return;
			// Part of the scene is not held to put back: its copy waits on the
			// story's list to copy from.
			if (!this.conflict.partial) {
				const { kept } = this;
				// The newest copy's text is held for the parts it gave the held
				// version (all of them on a first load).
				const newest = saver.copies().at(-1);
				if (!kept) this.#keptCopies = [];
				const gave = partsGiven(kept, now);
				if (newest && (gave.body || gave.title)) this.#keptCopies.push({ id: newest, ...gave });
				// On a second load, the held version keeps what it held; a part it
				// did not change but the writer has changed since is held now.
				this.kept = !kept
					? now
					: {
							bodyMd: kept.bodyEdited ? kept.bodyMd : now.bodyMd,
							bodyEdited: kept.bodyEdited || now.bodyEdited,
							title: kept.titleEdited ? kept.title : now.title,
							titleEdited: kept.titleEdited || now.titleEdited
						};
				saver.holdCopies();
			}
			this.adopt(this.conflict);
		} finally {
			this.settling = false;
		}
	};

	// The held version replaces the newer one, which stays in History. Words
	// typed since Load newer version go out first, or they would be replaced unsent.
	putBack = async () => {
		const { saver, autosave, shown, show, paused, schedule } = this.#editor();
		if (!shown() || !this.kept || paused() || this.settling) return;
		this.settling = true;
		try {
			const delivered = await autosave.settle();
			// A save refused again shows its own conflict; the held version waits.
			if (!shown() || !this.kept || paused() || this.conflict) return;
			this.notSent = delivered ? false : autosave.notSentReason();
			if (!delivered) return;
			const mine = this.kept;
			this.kept = null;
			show(
				{
					...(mine.titleEdited && { title: mine.title }),
					...(mine.bodyEdited && { bodyMd: mine.bodyMd })
				},
				false
			);
			saver.keepMine();
			schedule();
			void autosave.flush();
		} finally {
			this.settling = false;
		}
	};

	keepMine = () => {
		const { saver, autosave, shown, show, paused } = this.#editor();
		const newer = this.conflict;
		// Read before the saver moves on: it tells what was changed here.
		const mine = shown();
		if (!mine || !newer || newer.partial || paused()) return;
		this.notSent = false;
		saver.keepMine(newer.bodyMd, newer.title);
		show(
			{
				...(!mine.titleEdited && { title: newer.title ?? '' }),
				...(!mine.bodyEdited && { bodyMd: newer.bodyMd })
			},
			true
		);
		void autosave.flush();
	};

	// The editor takes the server's text and title. The bases take the text as
	// stored, \r\n and all, since the server checks its fingerprint; the editor
	// shows it with plain newlines.
	adopt = (stored: SceneConflict) => {
		const { saver, autosave, show } = this.#editor();
		saver.adopt(stored.bodyMd, stored.title);
		show({ bodyMd: stored.bodyMd, title: stored.title ?? '' }, true);
		// What is shown now is what the server holds: nothing to save.
		autosave.discard();
	};

	// The writer is done with the held version.
	dismiss = () => {
		this.kept = null;
		this.#editor().saver.releaseHeld();
	};

	// The writer kept the scene's version over copy id: the parts of the held
	// version that copy gave are let go, so Put back cannot bring them back, and
	// the held version with them once nothing of it is left. Other copies wait
	// for their own choice (#2719).
	dropKept = (id: string) => {
		this.kept = withoutCopy(this.kept, this.#keptCopies, id);
	};
}
