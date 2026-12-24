import {
	ConflictSaveError,
	keepaliveFits,
	OutdatedAppError,
	RetryConflictError,
	saveFailure,
	saveTimeoutMs,
	UnretryableSaveError
} from './autosave';
import { createSaveBases, MAX_BASE_HASHES } from './save-bases';
import { newSaveSource } from './save-order';
import type { SavePosition } from './local-copies';
import type { SavedScene } from './offline-copy';
import { toLf } from './line-endings';
import { textHash } from './text-hash';
import { saveProtocolHeaders, outdatedApp } from './save-protocol';

// The scene editors' save request, with the conflict check. Each save sends
// the fingerprint of the text this editor last saw on the server; when the
// scene changed somewhere else in the meantime (another tab or device, an
// accepted suggestion), the server refuses and returns its version, and
// onConflict hands it to the editor to offer a choice.

// partial: the refused edits were built on the scene's text from before a
// merge or split, so they hold only part of it now and must not replace it.
export type SceneConflict = { bodyMd: string; title: string | null; partial?: boolean };

// The scene, or its story or universe, is in the trash (or the scene was
// merged away in another window). The server kept the text as a refused
// edit, shown in the scene's History.
export class SceneInTrashError extends UnretryableSaveError {}

// The scene is gone for good (purged from the trash) or not this account's:
// nothing keeps the text, so it lives only in this page (#2557).
export class SceneGoneError extends UnretryableSaveError {}

export const SCENE_GONE_NOTICE =
	'This scene was deleted for good or can no longer be reached from this account, so what you type here is not saved anywhere. Copy your text out before you leave this page.';

// What a scene editor shows once it learns its scene, story or universe is in
// the trash (the save does not say which).
export const SCENE_IN_TRASH_NOTICE =
	'This scene, or its story or universe, was moved to the trash, or the scene was merged into another scene. What you type here is not saved to it but kept in its History: restore it from the trash to get it back.';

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
	// Load newer version: this editor's conflict copies stay listed while its
	// edits are held only on screen, until put back (keepMine) or dismissed (releaseHeld).
	holdCopies: () => void;
	releaseHeld: () => void;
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
	// one this editor opened with or last saved. While a conflict is reported,
	// against what it had saved when the conflict was reported, so a save
	// forced out since (Load newer version sends the edits first) does not
	// make the writer's own edits look unchanged.
	titleEdited: (title: string | null) => boolean;
	// The same test for the text.
	bodyEdited: (bodyMd: string) => boolean;
	// The conflict copies this editor's refused saves made or met while the
	// conflict shows, the one holding the latest refused text last.
	copies: () => string[];
	// Whether hash is a text this editor saved or may have saved, the same
	// test rebase applies.
	knows: (hash: string) => boolean;
	// Where this editor's saves stand, for the copy kept on the device.
	position: () => SavePosition;
	// Carries on from a copy a page left on the device (see local-copies): its
	// next save builds on what that page's saves were built on. The save
	// number stays this page's own, so a late save from that page is not
	// dropped as older but meets the conflict check.
	resume: (position: Omit<SavePosition, 'order'>) => void;
};

export { MAX_BASE_HASHES };
export { SAVE_TIMEOUT_MS, saveTimeoutMs } from './autosave';

export function createSceneSaver(
	sceneId: string,
	initialBodyMd: string,
	onConflict: (conflict: SceneConflict | null) => void,
	// For an editor that saves the title: the title it opened with.
	initialTitle?: string | null,
	// A save landed: the server holds this text (and title, when sent).
	onLanded?: (fields: SavedScene) => void,
	// Conflict copies left the story's "Scenes with two versions" list.
	onCopiesSettled?: () => void
): SceneSaver {
	const settle = (ids: string[]) => {
		if (ids.length > 0) void Promise.all(ids.map(settleCopy)).then(() => onCopiesSettled?.());
	};
	// The fingerprints of the texts the server may hold (see save-bases).
	const bases = createSaveBases(initialBodyMd);
	// The text the server holds as far as this editor knows, for bodyEdited.
	let savedBody = initialBodyMd;
	// The same for the title, so a rename made elsewhere is not undone.
	const titleBases = initialTitle === undefined ? null : createSaveBases(storedTitle(initialTitle));
	// The title the server holds as far as this editor knows. A save sends the
	// title only when the writer changed it from this, so a rename made in
	// another window does not hold up saving the text.
	let savedTitle = storedTitle(initialTitle ?? null);
	let overwrite = false;
	// What this editor had saved when the reported conflict came in.
	let conflictSaved: { body: string; title: string } | null = null;
	// The conflict copies the server kept of this editor's refused saves.
	let keptIds: string[] = [];
	// Those the writer chose to keep their own text over: settled once that
	// text lands, since a refusal on the way makes them wait again.
	let settleOnLand: string[] = [];
	// Those of edits held on screen after Load newer version (holdCopies).
	let heldIds: string[] = [];
	// Set by a refusal that said its edits hold only part of the scene, until
	// the conflict ends: nothing this editor holds may replace the scene.
	let partial = false;
	function report(conflict: SceneConflict | null) {
		if (!conflict) {
			conflictSaved = null;
			// The writer chose here (or the edits landed after all), so the copies
			// leave the story's "Scenes with two versions" list; they stay in History.
			// Part of the scene was never a choice: those stay listed to copy from.
			if (!partial) settle(keptIds);
			// A held version is older still: the editor drops it, its copies stay listed.
			else heldIds = [];
			keptIds = [];
			partial = false;
			onConflict(null);
			return;
		}
		conflictSaved ??= { body: savedBody, title: savedTitle };
		partial ||= conflict.partial === true;
		onConflict({ ...conflict, partial });
	}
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
			const sentKeepalive = keepalive && keepaliveFits(body);
			try {
				const response = await fetch(`/api/scenes/${sceneId}`, {
					method: 'PUT',
					headers: { 'content-type': 'application/json', ...saveProtocolHeaders },
					keepalive: sentKeepalive,
					body,
					// A close-tab save sent as keepalive outlives the page; nothing
					// waits on it.
					signal: sentKeepalive ? undefined : controller.signal
				});
				bases.answered(hash, response.status);
				if (titleSave) titleBases?.answered(titleSave.hash, response.status);
				if (response.status === 409) {
					const answer = (await response.json().catch(() => null)) as
						(SceneConflict & { conflict?: boolean; keptId?: unknown; partial?: unknown }) | null;
					// Without the stored version there is nothing to show the writer,
					// so the save is tried again rather than held without a notice.
					if (!answer?.conflict || typeof answer.bodyMd !== 'string')
						throw new RetryConflictError('save refused without the stored version');
					// The editor moved to a new base while this save was out (the
					// writer chose, or an accept landed): the next try builds on it.
					const keptId = typeof answer.keptId === 'string' ? answer.keptId : null;
					if (started !== generation) {
						// The retry carries this text onto the new base: settled once it
						// lands, so a retry refused with the same text keeps it listed.
						if (keptId && !settleOnLand.includes(keptId)) settleOnLand.push(keptId);
						throw new RetryConflictError('save refused before the base moved');
					}
					// A Keep mine refused again: the copies it was to settle wait for
					// the writer's next choice. Last: the copy that holds the latest
					// refused text.
					keptIds = [...settleOnLand, ...keptIds].filter((id) => id !== keptId);
					settleOnLand = [];
					if (keptId) keptIds.push(keptId);
					report({
						bodyMd: answer.bodyMd,
						title: answer.title ?? null,
						partial: answer.partial === true
					});
					throw new ConflictSaveError('the scene changed somewhere else', keptId !== null);
				}
				if (response.status === 410) throw new SceneInTrashError('the scene is in the trash');
				if (response.status === 404) throw new SceneGoneError('the scene is gone');
				// Not saved yet, like a lost connection: the text stays and goes again.
				if (outdatedApp(response)) throw new OutdatedAppError('save refused: the app was updated');
				if (!response.ok) throw saveFailure(response.status);
				// A later save of this editor's landed first; this one changed
				// nothing, so the server does not hold its text.
				const answer = (await response.json().catch(() => ({}))) as { superseded?: boolean };
				if (answer.superseded) return;
			} finally {
				clearTimeout(timer);
			}
			onLanded?.({
				bodyMd,
				...(titleSave ? { title: storedTitle(title ?? null) || null } : {})
			});
			if (started === generation) {
				bases.landed(hash);
				savedBody = bodyMd;
				if (titleSave) {
					titleBases?.landed(titleSave.hash);
					savedTitle = storedTitle(title ?? null);
				}
				overwrite = false;
				settle(settleOnLand);
				settleOnLand = [];
				// A save sent while a conflict showed (the edits sent before
				// loading the newer version) was taken: the server holds this
				// editor's text, so nothing is in conflict any more.
				if (conflictSaved) report(null);
			}
		},
		holdCopies() {
			heldIds.push(...keptIds);
			keptIds = [];
		},
		releaseHeld() {
			settle(heldIds);
			heldIds = [];
		},
		adopt(bodyMd, title) {
			generation++;
			bases.reset(bodyMd);
			savedBody = bodyMd;
			if (title !== undefined) {
				titleBases?.reset(storedTitle(title));
				savedTitle = storedTitle(title);
			}
			overwrite = false;
			report(null);
		},
		keepMine(serverBodyMd, serverTitle) {
			generation++;
			if (serverBodyMd !== undefined) {
				bases.reset(serverBodyMd);
				savedBody = serverBodyMd;
			}
			if (serverTitle !== undefined) {
				titleBases?.reset(storedTitle(serverTitle));
				savedTitle = storedTitle(serverTitle);
			}
			overwrite = true;
			settleOnLand.push(...keptIds, ...heldIds);
			keptIds = [];
			heldIds = [];
			report(null);
		},
		rebase(bodyMd, fromHash) {
			if (!bases.knows(fromHash)) return;
			generation++;
			bases.reset(bodyMd);
			savedBody = bodyMd;
			// A refusal caused by the accept itself is settled too.
			report(null);
		},
		titleEdited: (title) => storedTitle(title) !== (conflictSaved?.title ?? savedTitle),
		// Line breaks compared as the editor shows them: a stored \r\n is one.
		bodyEdited: (bodyMd) => toLf(bodyMd) !== toLf(conflictSaved?.body ?? savedBody),
		knows: bases.knows,
		copies: () => [...keptIds],
		position: () => ({
			baseHashes: bases.current(),
			titleHashes: titleBases?.current(),
			order: { source, seq }
		}),
		resume(position) {
			generation++;
			bases.resume(position.baseHashes);
			if (position.titleHashes) titleBases?.resume(position.titleHashes);
		}
	};
}

// Takes a conflict copy off the story's "Scenes with two versions" list; it stays in
// History. Lost on a network error: the copy then waits there to be chosen on.
function settleCopy(id: string): Promise<unknown> {
	return fetch(`/api/refused-edits/${id}/settle`, { method: 'POST' }).catch(() => {});
}

// A title as the server stores it, '' for none.
function storedTitle(title: string | null): string {
	return title?.trim() ?? '';
}

// When the window comes back (into view, from the back-forward cache, back
// online), an editor with nothing unsaved quietly takes text saved elsewhere
// meanwhile, so the writer does not type onto the older version. Unsaved
// edits are never replaced: they go out as usual and meet the conflict check.
// Returns check, to run it at another moment, and stop, which stops listening.
// The window's own events check at most every RECHECK_AFTER_MS, so the
// whole-story view's many editors do not each fetch on every return.
const RECHECK_AFTER_MS = 30_000;

// One fingerprint for a scene's title and text.
export function storedFingerprint(title: string | null, bodyMd: string): string {
	return textHash(JSON.stringify([title?.trim() ?? '', bodyMd]));
}

export function watchStoredScene(
	sceneId: string,
	opts: {
		// Nothing unsaved, no conflict showing: asked before and after the fetch.
		idle: () => boolean;
		// Changes whenever a save lands or the shown text is swapped.
		version: () => string;
		// storedFingerprint of what the editor holds, so an unchanged scene
		// comes back without its text.
		known: () => string;
		show: (stored: SceneConflict) => void;
		// Whether the scene is in the trash, or merged away (false: back again).
		inTrash: (trashed: boolean) => void;
	}
): { check: (event?: Event) => Promise<void>; stop: () => void } {
	let checking = false;
	let lastCheck = -Infinity;
	const check = async (event?: Event) => {
		// A normal load already has the stored text; only a page restored from
		// the back-forward cache may be behind.
		if (event?.type === 'pageshow' && !(event as PageTransitionEvent).persisted) return;
		if (checking || document.visibilityState !== 'visible' || !opts.idle()) return;
		if (event && Date.now() - lastCheck < RECHECK_AFTER_MS) return;
		lastCheck = Date.now();
		checking = true;
		const version = opts.version();
		try {
			const known = encodeURIComponent(opts.known());
			const response = await fetch(`/api/scenes/${sceneId}?known=${known}`);
			if (response.ok || response.status === 410) opts.inTrash(response.status === 410);
			if (!response.ok) return;
			const stored = (await response.json()) as SceneConflict;
			// An edit typed while the fetch was out wins (it meets the conflict
			// check), and a save that landed meanwhile may be newer than the answer.
			if (typeof stored.bodyMd === 'string' && opts.idle() && opts.version() === version) {
				opts.show(stored);
			}
		} catch {
			// Offline or no answer: the next return checks again.
		} finally {
			checking = false;
		}
	};
	document.addEventListener('visibilitychange', check);
	window.addEventListener('pageshow', check);
	window.addEventListener('online', check);
	return {
		check,
		stop: () => {
			document.removeEventListener('visibilitychange', check);
			window.removeEventListener('pageshow', check);
			window.removeEventListener('online', check);
		}
	};
}
