import { keepaliveFits, saveFailure, UnretryableSaveError } from './autosave';
import { createSaveBases } from './save-bases';
import { textHash } from './text-hash';

// The save request for a note or an entity editor, with the conflict check
// the scene editors make (see scene-saver). Each save sends the fingerprints
// of the fields this editor saved or may have saved; when the record changed
// somewhere else (another tab or device), the server refuses with 409 and
// sends what it holds, and onConflict hands that to the editor, which keeps
// the writer's own fields until they choose.

export type RecordSaver<F> = {
	save: (opts: { keepalive: boolean; fields: F; body: Record<string, unknown> }) => Promise<void>;
	// The editor now shows these stored fields, so the next save builds on them.
	adopt: (stored: F) => void;
	// The next save replaces what the server holds; the server keeps that in
	// History first. With stored, the save builds on those fields (the version
	// the conflict reported); without, on what this editor last saved.
	keepMine: (stored?: F) => void;
	// The server took these fields by this editor's own hand, outside a save
	// (an accepted Assistant suggestion), so a save building on them is not
	// taken for a change made elsewhere.
	landed: (fields: F) => void;
	// The fields the server last confirmed it holds for this editor.
	saved: () => F;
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
	let overwrite = false;
	// Bumped whenever the editor settles a conflict, so a refusal for an older
	// save does not bring the notice back.
	let generation = 0;

	return {
		async save({ keepalive, fields, body }) {
			// A network error leaves the hash unsettled: the server may have saved it.
			const { hash, baseHashes } = bases.begin(text(fields));
			const started = generation;
			const json = JSON.stringify({ ...body, baseHashes, overwrite: overwrite || undefined });
			const response = await fetch(url, {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				keepalive: keepalive && keepaliveFits(json),
				body: json
			});
			bases.answered(hash);
			if (response.status === 409) {
				const answer = (await response.json().catch(() => null)) as
					(F & { conflict?: boolean }) | null;
				if (answer?.conflict && started === generation) {
					const stored = { ...answer };
					delete stored.conflict;
					onConflict(stored as F);
				}
				throw new UnretryableSaveError('changed somewhere else');
			}
			if (!response.ok) throw saveFailure(response.status);
			if (started === generation) {
				bases.landed(hash);
				saved = fields;
				overwrite = false;
			}
		},
		adopt(stored) {
			generation++;
			bases.reset(text(stored));
			saved = stored;
			overwrite = false;
			onConflict(null);
		},
		keepMine(stored) {
			generation++;
			if (stored) {
				bases.reset(text(stored));
				saved = stored;
			}
			overwrite = true;
			onConflict(null);
		},
		landed(fields) {
			bases.landed(textHash(text(fields)));
			saved = fields;
		},
		saved: () => saved
	};
}
