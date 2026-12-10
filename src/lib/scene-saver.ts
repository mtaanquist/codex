import { keepaliveFits, saveFailure, UnretryableSaveError } from './autosave';
import { createSaveBases, MAX_BASE_HASHES } from './save-bases';
import { newSaveSource } from './save-order';

// The scene editors' save request, with the conflict check. Each save sends
// the fingerprint of the text this editor last saw on the server; when the
// scene changed somewhere else in the meantime (another tab or device, an
// accepted suggestion), the server refuses and returns its version, and
// onConflict hands it to the editor to offer a choice.

export type SceneConflict = { bodyMd: string; title: string | null };

export type SceneSaver = {
	save: (opts: {
		keepalive: boolean;
		// Absent leaves the stored title as it is.
		title?: string | null;
		bodyMd: string;
		markers?: { id: string; anchorStart: number; anchorEnd: number }[];
	}) => Promise<void>;
	// The editor now shows this server text (loaded after a conflict, or synced
	// in from outside), so the next save builds on it.
	adopt: (bodyMd: string, title?: string | null) => void;
	// Keep the editor's text over the newer server version on the next save.
	// Without the server's text, the save builds on what this editor last saved
	// (its own edits put back after loading the newer version).
	keepMine: (serverBodyMd?: string, serverTitle?: string | null) => void;
	// The server's text changed by this editor's own hand (an accepted
	// suggestion applied to fromHash), and the editor applied the same change
	// locally. Ignored when fromHash is not a text this editor saved, so a
	// change from another window still reports as a conflict.
	rebase: (bodyMd: string, fromHash: string) => void;
	// Whether the writer changed the title in this window: it differs from the
	// one this editor opened with or last saved.
	titleEdited: (title: string | null) => boolean;
	// Whether hash is a text this editor saved or may have saved, the same
	// test rebase applies.
	knows: (hash: string) => boolean;
};

// A save that gets no answer in this time counts as a network error, so the
// autosave retries it and a page waiting on it is not held indefinitely. A
// long scene gets longer, so a slow link can still send it (about 1 KB/s),
// up to two minutes so a stalled network does not hold a scene switch long.
export const SAVE_TIMEOUT_MS = 30_000;
const SAVE_TIMEOUT_MAX_MS = 120_000;
export function saveTimeoutMs(body: string): number {
	return Math.min(SAVE_TIMEOUT_MS + body.length, SAVE_TIMEOUT_MAX_MS);
}

export { MAX_BASE_HASHES };

export function createSceneSaver(
	sceneId: string,
	initialBodyMd: string,
	onConflict: (conflict: SceneConflict | null) => void,
	// For an editor that saves the title: the title it opened with.
	initialTitle?: string | null
): SceneSaver {
	// The fingerprints of the texts the server may hold (see save-bases).
	const bases = createSaveBases(initialBodyMd);
	// The same for the title, so a rename made elsewhere is not undone.
	const titleBases = initialTitle === undefined ? null : createSaveBases(storedTitle(initialTitle));
	// The title the server holds as far as this editor knows. A save sends the
	// title only when the writer changed it from this, so a rename made in
	// another window does not hold up saving the text.
	let savedTitle = storedTitle(initialTitle ?? null);
	let overwrite = false;
	// Bumped whenever the editor settles a conflict or rebases, so a refusal
	// for an older save does not bring the notice back.
	let generation = 0;
	// This editor's saves are numbered, so one sent as the page is left is not
	// undone by an older one that reaches the server after it (see save-order).
	const source = newSaveSource();
	let seq = 0;

	return {
		async save({ keepalive, title, bodyMd, markers }) {
			// A network error leaves the hash unsettled: the server may have saved it.
			const { hash, baseHashes } = bases.begin(bodyMd);
			const sendTitle =
				title !== undefined &&
				(!titleBases || storedTitle(title) !== savedTitle || titleBases.unsettled());
			const titleSave = sendTitle && titleBases ? titleBases.begin(storedTitle(title)) : null;
			const sendOverwrite = overwrite;
			const started = generation;
			const body = JSON.stringify({
				title: sendTitle ? title : undefined,
				bodyMd,
				markers,
				baseHashes,
				titleHashes: titleSave?.baseHashes,
				overwrite: sendOverwrite || undefined,
				order: { source, seq: ++seq }
			});
			const controller = new AbortController();
			// Covers reading a refusal's body too.
			const timer = setTimeout(() => controller.abort(), saveTimeoutMs(body));
			try {
				const response = await fetch(`/api/scenes/${sceneId}`, {
					method: 'PUT',
					headers: { 'content-type': 'application/json' },
					keepalive: keepalive && keepaliveFits(body),
					body,
					// The close-tab save outlives the page; nothing waits on it.
					signal: keepalive ? undefined : controller.signal
				});
				bases.answered(hash);
				if (titleSave) titleBases?.answered(titleSave.hash);
				if (response.status === 409) {
					const conflict = (await response.json()) as SceneConflict;
					if (started === generation)
						onConflict({ bodyMd: conflict.bodyMd, title: conflict.title });
					throw new UnretryableSaveError('the scene changed somewhere else');
				}
				if (!response.ok) throw saveFailure(response.status);
				// A later save of this editor's landed first; this one changed
				// nothing, so the server does not hold its text.
				const answer = (await response.json().catch(() => ({}))) as { superseded?: boolean };
				if (answer.superseded) return;
			} finally {
				clearTimeout(timer);
			}
			if (started === generation) {
				bases.landed(hash);
				if (titleSave) {
					titleBases?.landed(titleSave.hash);
					savedTitle = storedTitle(title ?? null);
				}
				overwrite = false;
			}
		},
		adopt(bodyMd, title) {
			generation++;
			bases.reset(bodyMd);
			if (title !== undefined) {
				titleBases?.reset(storedTitle(title));
				savedTitle = storedTitle(title);
			}
			overwrite = false;
			onConflict(null);
		},
		keepMine(serverBodyMd, serverTitle) {
			generation++;
			if (serverBodyMd !== undefined) bases.reset(serverBodyMd);
			if (serverTitle !== undefined) {
				titleBases?.reset(storedTitle(serverTitle));
				savedTitle = storedTitle(serverTitle);
			}
			overwrite = true;
			onConflict(null);
		},
		rebase(bodyMd, fromHash) {
			if (!bases.knows(fromHash)) return;
			generation++;
			bases.reset(bodyMd);
			// A refusal caused by the accept itself is settled too.
			onConflict(null);
		},
		titleEdited: (title) => storedTitle(title) !== savedTitle,
		knows: bases.knows
	};
}

// A title as the server stores it, '' for none.
function storedTitle(title: string | null): string {
	return title?.trim() ?? '';
}
