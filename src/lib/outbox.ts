import type { OpResult, SyncOp } from './server/sync-ops';
import {
	heldLocks,
	lockName,
	META_STORE,
	openTargets,
	openLocalDb,
	OPS_STORE,
	parseLocalCopy,
	recordLanded,
	released,
	ROWS_STORE,
	storedScene,
	unedited,
	UNSAVED_STORE,
	type LocalCopy
} from './local-copies';
import { isSceneText, parseTarget } from './copy-target';
import { keepSavedScene, signedOut, type SavedScene } from './offline-copy';
import { SAVE_TIMEOUT_MS, saveTimeoutMs } from './autosave';
import { newSaveSource, type SaveOrder } from './save-order';
import {
	entityFieldsText,
	noteFieldsText,
	type EntityFields,
	type NoteFields
} from './record-fields';
import type { NewNote } from './wire-types';
import { outdatedApp, saveProtocolHeaders } from './save-protocol';
import { textHash } from './text-hash';

// What this device sends once it can reach the server again (#2054): the
// structure and review changes queued offline (POST /api/sync/ops, see
// src/lib/server/sync-ops.ts for each answer), then the text of every scene,
// note and entry edited here whose editor is closed, through the normal save
// with the fingerprints it was built on. Everything is kept per account and
// only ever sent for that account. Nothing leaves the device until the server answers
// for it: an answer other than "applied" becomes a notice for "Changed
// elsewhere", with any words the change carried.

export type QueuedOp = { seq: number; op: SyncOp };
type SceneFields = { bodyMd: string; title?: string };
export type SceneCopy = LocalCopy<SceneFields>;
// A note's or a character's, place's or lore entry's fields.
export type RecordCopy = LocalCopy<NoteFields | EntityFields>;

// Something the writer should know about a change made offline.
export type Notice = {
	id: string;
	at: number;
	message: string;
	// Words that did not land anywhere (a reply, a title, a scene's text).
	text?: string;
};

export type OutboxStore = {
	ops: (account: string) => Promise<QueuedOp[]>;
	dropOp: (account: string, seq: number) => Promise<void>;
	// The scene text left on this device, every page's copy.
	copies: (account: string) => Promise<SceneCopy[]>;
	// The note and entry fields left on this device (not held versions).
	records: (account: string) => Promise<RecordCopy[]>;
	// Deletes the copy unless it was written again since it was read.
	dropCopy: (copy: LocalCopy) => Promise<void>;
	// Records on the copy the order of the send about to go (copy.sent); null
	// when it was written again since it was read, and waits for the next replay.
	sending: (copy: LocalCopy) => Promise<SaveOrder | null>;
	// The server answered a note's or entry's copy but did not take it: the
	// copy stays, no longer sent, for its editor to put back (copy.parked).
	// 'gone': deleted or written again since (an editor has it).
	park: (copy: LocalCopy) => Promise<'parked' | 'gone' | 'failed'>;
	// Where the offline copy has the scene, for scene.keep.
	scene: (
		account: string,
		sceneId: string
	) => Promise<{ storyId: string; chapterId: string | null; title?: string } | null>;
	notice: (account: string, notice: Notice) => Promise<void>;
	// The text landed: the offline copy holds it now (see keepSavedScene).
	saved: (account: string, sceneId: string, fields: SavedScene) => Promise<void>;
	// Drops a scene's row from the offline copy.
	forget: (account: string, sceneId: string) => Promise<void>;
	// Counts a send the server answered but did not take, on the stored item;
	// returns the count so far.
	opFailed: (account: string, seq: number) => Promise<number>;
	copyFailed: (copy: LocalCopy) => Promise<number>;
	// scene.keep made the copy's scene again, empty: the stored copy is built on
	// that now, so a replay cut off before its text went still sends it there.
	remade: (copy: SceneCopy) => Promise<void>;
};

export type ReplayResult = 'done' | 'offline' | 'signed-out' | 'outdated' | 'wrong-account';

const MAX_OPS = 100;
// Failed sends of one item before the writer is told it is stuck.
const TELL_AFTER = 3;

// crypto.randomUUID needs a secure origin; the unsaved copies also work on
// plain http, so a scene.keep can be made there too.
export function newId(): string {
	if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
	const b = crypto.getRandomValues(new Uint8Array(16));
	b[6] = (b[6] & 0x0f) | 0x40;
	b[8] = (b[8] & 0x3f) | 0x80;
	const hex = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const sceneOf = (copy: SceneCopy) => parseTarget(copy.target)!.id;
const notice = (message: string, text?: string): Notice => ({
	id: newId(),
	at: Date.now(),
	message,
	...(text ? { text } : {})
});
const words = (copy: SceneCopy) =>
	[copy.data.title?.trim(), copy.data.bodyMd].filter(Boolean).join('\n\n');

/**
 * Sends what waits on this device for account: the queued ops in order (with
 * a scene.keep for each scene whose text waits, so a scene trashed or deleted
 * elsewhere is there to take it), then the text. Stops, keeping the rest, at a
 * lost connection, an ended session, an outdated page or another account. An
 * item the server answers but does not take stays for the next replay: an op
 * holds up the ops after it (they may depend on it), a scene's text only itself.
 */
export async function replayOutbox(
	account: string,
	store: OutboxStore,
	fetcher: typeof fetch = fetch,
	// The locks of open editors, and the targets of this tab's: they send
	// their copies themselves.
	live: Set<string> = new Set(),
	// The same read again right before each send, for an editor opened since.
	liveNow: () => Promise<Set<string>> = async () => live
): Promise<ReplayResult> {
	const queued = await store.ops(account);
	const all = await store.copies(account);
	const openIn = (locks: Set<string>, copy: LocalCopy) =>
		locks.has(lockName(copy.source, copy.target)) || locks.has(copy.target);
	const open = (copy: LocalCopy) => openIn(live, copy);
	// Null, so the copy is left: an editor took it since the replay began.
	// shortcut: an editor that reads the copy between this check and the send
	// record misses that record, so one of the two saves can make a needless
	// conflict copy (no words lost); take the copy's Web Lock for the send if
	// that shows up.
	const sending = async (copy: LocalCopy) =>
		openIn(await liveNow(), copy) ? null : store.sending(copy);
	const copies = all.filter((copy) => !open(copy)).sort((a, b) => a.savedAt - b.savedAt);
	// A parked copy waits for its editor (see park).
	const records = (await store.records(account))
		.filter((copy) => !open(copy) && !copy.parked && !unparked.has(copyKey(copy)))
		.sort((a, b) => a.savedAt - b.savedAt);
	if (queued.length === 0 && copies.length === 0 && records.length === 0) return 'done';

	const made = new Set(
		queued.flatMap(({ op }) => (op.type === 'scene.create' ? [op.sceneId] : []))
	);
	// Scenes this device left in the trash: a scene.keep would bring them back.
	// Their text still goes, into the trashed scene's History. The trash op
	// stays queued until that text is through (sent again, it is answered as
	// before), so a later replay still knows not to keep the scene.
	const trashed = new Set<string>();
	for (const { op } of queued) {
		if (op.type === 'scene.trash') trashed.add(op.sceneId);
		if (op.type === 'scene.restore') trashed.delete(op.sceneId);
	}
	const keeps: SyncOp[] = [];
	// Scene titles from the offline copy, for notices about a review edit (whose
	// copy has no title).
	const names = new Map<string, string>();
	for (const sceneId of new Set(copies.map(sceneOf))) {
		const where = await store.scene(account, sceneId);
		if (where?.title) names.set(sceneId, where.title);
		if (made.has(sceneId) || trashed.has(sceneId) || !where) continue;
		keeps.push({
			id: newId(),
			type: 'scene.keep',
			sceneId,
			storyId: where.storyId,
			chapterId: where.chapterId
		});
	}
	const titled = (copy: SceneCopy) =>
		`“${copy.data.title?.trim() || names.get(sceneOf(copy)) || 'Untitled scene'}”`;

	const ops = [...queued.map((q) => q.op), ...keeps];
	const results = new Map<string, OpResult>();
	const post = (chunk: SyncOp[]) => postOps(account, chunk, fetcher);
	// Why the op queue stopped: an HTTP status, or the server's word on an op.
	let stuck: string | null = null;
	// Sent even when empty, to check the account before any text goes.
	for (let at = 0; at === 0 || at < ops.length; at += MAX_OPS) {
		const chunk = ops.slice(at, at + MAX_OPS);
		let answer = await post(chunk);
		// One change the server will never take refuses its whole request:
		// send them one at a time, so only that one is held up, and keep its
		// words in a notice.
		if (answer === 'invalid') {
			answer = [];
			for (const op of chunk) {
				const one = await post([op]);
				if (one === 'invalid') answer.push(invalidResult(op));
				else if (typeof one !== 'object' || one.length === 0) {
					if (typeof one === 'number') stuck = `HTTP ${one}`;
					else if (typeof one === 'string') return one;
					break;
				} else answer.push(...one);
				// Sent apart, the rest would not be held behind it (sync-ops.ts applyOps).
				if (answer.some((result) => result.status === 'failed')) break;
			}
		}
		if (typeof answer === 'string') return answer;
		if (typeof answer === 'number') {
			stuck = `HTTP ${answer}`;
			break;
		}
		for (const result of answer) results.set(result.id, result);
		const failed = answer.find((result) => result.status === 'failed');
		if (failed) stuck ??= failed.message ?? 'failed';
		// The server stopped early (a passing error), or held ops behind a failed
		// one only within this request: the rest go next time.
		if (failed || answer.length < chunk.length) {
			stuck ??= 'not answered';
			break;
		}
	}
	// The ops stopped before the scene.keeps: send them on their own, so the
	// text of scenes no stuck op makes still goes.
	const unsent = keeps.filter((op) => !results.has(op.id));
	if (stuck && unsent.length > 0) {
		const answer = await post(unsent);
		if (typeof answer === 'string' && answer !== 'invalid') return answer;
		if (typeof answer === 'object') for (const result of answer) results.set(result.id, result);
	}

	// Scenes whose text must wait: the op that makes them is not through yet.
	const held = new Set<string>();
	// Scenes whose text cannot land: their words go into a notice.
	const lost = new Map<string, string>();
	const recreated = new Set<string>();
	// Scenes merged into another elsewhere: their text goes there (mergedInto).
	const merged = new Map<string, string>();
	// A skipped scene.keep's message, said with its text's own notice as one.
	const skipped = new Map<string, string>();
	let kept = false;
	// Every scene with text on the device, an open editor's too.
	const texts = new Set(all.map(sceneOf));
	// Applied trash ops whose scene's text is still to go (sent again, each is
	// answered as before, so a replay cut short still knows), and scenes whose
	// text stays (an open editor sends its own).
	const textWaits: { seq: number; sceneId: string }[] = [];
	const textLeft = new Set(all.filter(open).map(sceneOf));
	for (const { seq, op } of queued) {
		const result = results.get(op.id);
		if (!result || result.status === 'failed') {
			if (op.type === 'scene.create') held.add(op.sceneId);
			// The op the queue stopped at.
			if (stuck && !kept && (await store.opFailed(account, seq)) === TELL_AFTER) {
				await store.notice(account, stuckNotice('a change made offline', stuck));
			}
			kept = true;
			continue;
		}
		const told =
			result.status === 'applied'
				? undefined
				: notice(result.message ?? 'A change was not applied.', result.body ?? result.title);
		if (op.type === 'scene.create' && result.status !== 'applied' && result.status !== 'changed')
			lost.set(op.sceneId, '');
		if (
			result.status === 'applied' &&
			op.type === 'scene.trash' &&
			trashed.has(op.sceneId) &&
			texts.has(op.sceneId)
		) {
			textWaits.push({ seq, sceneId: op.sceneId });
			continue;
		}
		if (told) await store.notice(account, told);
		await store.dropOp(account, seq);
	}
	for (const op of keeps) {
		if (op.type !== 'scene.keep') continue;
		const result = results.get(op.id);
		if (!result || result.status === 'failed') held.add(op.sceneId);
		// Not kept (the story is in the trash, or gone): its text still goes, and
		// the save says whether it lands, in the trash's History, or not at all.
		else if (result.status === 'changed' || result.status === 'skipped') {
			if (result.recreated) recreated.add(op.sceneId);
			if (typeof result.mergedInto === 'string') merged.set(op.sceneId, result.mergedInto);
			const message = result.message ?? 'A scene changed elsewhere.';
			if (result.status === 'skipped') skipped.set(op.sceneId, message);
			else await store.notice(account, notice(message));
		}
	}

	for (const copy of copies) {
		const sceneId = sceneOf(copy);
		if (held.has(sceneId)) {
			textLeft.add(sceneId);
			continue;
		}
		const why = lost.get(sceneId);
		if (why !== undefined) {
			await store.notice(
				account,
				notice(
					why ||
						'A scene you wrote offline could not be added to its story. Your text is kept here: copy it into a scene.',
					words(copy)
				)
			);
			await store.dropCopy(copy);
			continue;
		}
		const into = merged.get(sceneId);
		if (into) {
			// Unchanged only when every save this copy may have made held the same
			// text: one with no answer may have landed, and the text typed back since.
			const same = (hashes: string[] | undefined, text: string) =>
				!!hashes?.length && hashes.every((hash) => hash === textHash(text));
			// The merged scene keeps its own name, so a rename made here goes nowhere.
			const title = copy.data.title?.trim();
			if (title && !same(copy.titleHashes, title)) {
				// By the name it had, not the one that was not kept.
				const was = names.get(sceneId);
				const why = `${was ? `“${was}”` : 'A scene'} was merged into another scene elsewhere, so the name you gave it offline was not kept.`;
				await store.notice(account, notice(why, title));
			}
			// Text not changed here is already in the merged scene.
			if (same(copy.baseHashes, copy.data.bodyMd)) {
				await store.dropCopy(copy);
				continue;
			}
		}
		if (recreated.has(sceneId)) await store.remade(copy);
		// An accept queued offline is not in the device's text: built on its own
		// bases, the copy meets the conflict check and the accepted text stays.
		let outcome = await sendText(
			account,
			copy,
			recreated.has(sceneId),
			fetcher,
			(fields) => store.saved(account, sceneId, fields),
			() => sending(copy),
			into
		);
		// Kept as a copy in the merged scene, as the keep's notice said.
		if (into && outcome === 'conflict') outcome = 'saved';
		if (
			outcome === 'offline' ||
			outcome === 'signed-out' ||
			outcome === 'outdated' ||
			outcome === 'wrong-account'
		) {
			for (const message of skipped.values()) await store.notice(account, notice(message));
			return outcome;
		}
		// Taken by an editor since it was read: its text is left, but the editor sends it.
		if (outcome === 'kept') {
			textLeft.add(sceneId);
			continue;
		}
		if (typeof outcome === 'number') {
			if ((await store.copyFailed(copy)) === TELL_AFTER) {
				await store.notice(account, stuckNotice(titled(copy), `HTTP ${outcome}`));
			}
			kept = true;
			textLeft.add(sceneId);
			continue;
		}
		if (outcome !== 'saved') {
			const kept = outcome === 'gone' || outcome === 'refused' ? words(copy) : undefined;
			const why = [skipped.get(sceneId), TEXT_NOTICE[outcome](titled(copy))];
			skipped.delete(sceneId);
			await store.notice(account, notice(why.filter(Boolean).join(' '), kept));
		}
		await store.dropCopy(copy);
	}
	for (const message of skipped.values()) await store.notice(account, notice(message));
	// A scene merged away elsewhere, its text through: its row goes, so the
	// offline view does not offer it for another edit (another partial copy).
	for (const sceneId of merged.keys()) {
		if (!textLeft.has(sceneId)) await store.forget(account, sceneId);
	}
	for (const { seq, sceneId } of textWaits) {
		if (textLeft.has(sceneId)) {
			kept = true;
			continue;
		}
		await store.dropOp(account, seq);
	}
	for (const copy of records) {
		const outcome = await sendRecord(account, copy, fetcher, () => sending(copy));
		if (
			outcome === 'offline' ||
			outcome === 'signed-out' ||
			outcome === 'outdated' ||
			outcome === 'wrong-account'
		)
			return outcome;
		if (outcome === 'kept') continue;
		if (typeof outcome === 'number') {
			if ((await store.copyFailed(copy)) === TELL_AFTER) {
				await store.notice(account, stuckNotice(named(copy), `HTTP ${outcome}`));
			}
			kept = true;
			continue;
		}
		if (outcome === 'saved') {
			await store.dropCopy(copy);
			continue;
		}
		// Never made, so there is no note to open: the words go with the notice.
		if (outcome === 'refused' && 'create' in copy.data) {
			const { title, bodyMd } = copy.data as NoteFields;
			const text = [title, bodyMd].filter(Boolean).join('\n\n');
			await store.notice(account, notice(UNMADE_NOTICE(named(copy)), text));
			await store.dropCopy(copy);
			continue;
		}
		// Not dropped: every field stays for the editor, whose restore and
		// conflict choice handle it when the writer opens the item.
		const parked = await store.park(copy);
		// Gone or written again since: an editor has it, and nothing is said.
		if (parked === 'gone') continue;
		// Not marked on the device: not sent again from this page either.
		await store.notice(account, notice(RECORD_NOTICE[outcome](named(copy))));
		// Only once the writer has been told: a failed notice keeps it counted and retried.
		if (parked === 'failed') unparked.add(copyKey(copy));
	}
	return kept || held.size > 0 ? 'offline' : 'done';
}

const stuckNotice = (what: string, why: string) =>
	notice(`Could not send ${what} (${why}). It stays on this device and will be tried again.`);
const TEXT_NOTICE = {
	conflict: (titled: string) =>
		`${titled} was also changed elsewhere while you were offline. Both versions are kept: open the story to compare them and choose.`,
	setAside: (titled: string) =>
		`${titled} was also changed elsewhere while you were offline. Your offline text is the same as a version you already set aside, so it stays in the scene’s History and is not asked about again.`,
	trash: (titled: string) =>
		`${titled} is in the trash, or its story is. Your offline text is kept in the scene’s History.`,
	refused: (titled: string) =>
		`${titled}: your offline text could not be saved, the server did not accept it (it may be too long). It is kept here: copy it into the scene.`,
	gone: (titled: string) =>
		`${titled} was deleted for good, so your offline text could not be saved to it. It is kept here: copy it into a scene.`
};

const named = (copy: RecordCopy) =>
	'name' in copy.data
		? `“${copy.data.name || 'An entry'}”`
		: `“${copy.data.title || 'Untitled note'}”`;
const UNMADE_NOTICE = (named: string) =>
	`${named}: your new note could not be saved, the server did not accept it (it may be too long). It is kept here: copy it into shorter notes.`;
const RECORD_NOTICE = {
	conflict: (named: string) =>
		`${named} was also changed elsewhere. Your version is kept on this device: open it to compare the two and choose.`,
	refused: (named: string) =>
		`${named}: your offline changes could not be saved, the server did not accept them. They are kept on this device: open it to see them.`,
	gone: (named: string) =>
		`${named} could not be saved just now: it, its category, or the story or universe it is in may be in the trash. Your changes are kept on this device: open it once it is back to save them.`
};

// The save a note's or entry's editor would make of the copy's fields.
function recordSave(copy: RecordCopy): {
	url: string;
	text: string;
	body: Record<string, unknown>;
} {
	const { kind, id, storyId } = parseTarget(copy.target)!;
	if (kind === 'note') {
		// create: a note typed offline and not stored yet (see NoteEditor).
		const fields = copy.data as NoteFields & { create?: NewNote };
		return {
			url: `/api/notes/${id}`,
			text: noteFieldsText(fields),
			body: { title: fields.title, bodyMd: fields.bodyMd, create: fields.create }
		};
	}
	const fields = copy.data as EntityFields;
	return {
		url: `/api/${kind}/${id}`,
		text: entityFieldsText(fields),
		body: {
			name: fields.name,
			[kind === 'lore' ? 'keywords' : 'aliases']: fields.tags,
			summaryMd: fields.summaryMd,
			bodyMd: fields.bodyMd,
			details: fields.details,
			// Lore's empty category is left out of the fields; the server leaves it out too.
			categoryId: fields.categoryId ?? null,
			...(storyId ? { storyId, storyNotesMd: fields.storyNotesMd ?? '' } : {})
		}
	};
}

// One note's or entry's fields through its editor's save, built on what the
// copy was built on. Not sent when one of its saves landed after all.
async function sendRecord(
	account: string,
	copy: RecordCopy,
	fetcher: typeof fetch,
	sending: () => Promise<SaveOrder | null>
): Promise<
	| 'saved'
	| 'conflict'
	| 'gone'
	| 'refused'
	| 'kept'
	| Exclude<ReplayResult, 'done'>
	// An answer that took nothing (a 5xx, a proxy's page): this copy waits.
	| number
> {
	const { url, text, body } = recordSave(copy);
	if (await recordLanded(url, copy, text, fetcher)) return 'saved';
	const order = await sending();
	if (!order) return 'kept';
	const sent = JSON.stringify({ ...body, baseHashes: copy.baseHashes, order, account });
	let response: Response;
	try {
		response = await fetcher(url, {
			method: 'PUT',
			headers: { 'content-type': 'application/json', ...saveProtocolHeaders },
			body: sent,
			signal: AbortSignal.timeout(saveTimeoutMs(sent))
		});
	} catch {
		return 'offline';
	}
	if (signedOut(response)) return 'signed-out';
	if (outdatedApp(response)) return 'outdated';
	const answer = await appJson(response);
	if (response.status === 409 && answer?.wrongAccount === true) return 'wrong-account';
	// The server kept the refused fields as a conflict copy (see refused-edits).
	if (response.status === 409) return answer?.conflict === true ? 'conflict' : 409;
	if (response.status === 404) return appMessage(response, answer) ? 'gone' : 404;
	if (await refusedAsSent(response)) return 'refused';
	if (!response.ok || typeof answer?.savedAt !== 'string') return response.status;
	return 'saved';
}

// One scene's text through the scene save, built on what it was built on
// (on an empty scene when scene.keep made it again). into: the scene it was
// merged into, which takes the text, without the title, as a partial copy.
async function sendText(
	account: string,
	copy: SceneCopy,
	// Only this replay's scene.keep says so: an empty scene may have been emptied
	// elsewhere, and the text then meets the conflict check.
	remade: boolean,
	fetcher: typeof fetch,
	onSaved: (fields: SavedScene) => Promise<void>,
	sending: () => Promise<SaveOrder | null>,
	into?: string
): Promise<
	| 'saved'
	// The copy changed since it was read, or its send could not be recorded: it waits.
	| 'kept'
	| 'conflict'
	| 'setAside'
	| 'trash'
	| 'gone'
	| 'refused'
	| 'offline'
	| 'signed-out'
	| 'outdated'
	| 'wrong-account'
	// An answer that took nothing (a 5xx, a proxy's page): this copy waits.
	| number
> {
	const empty = [textHash('')];
	const title = copy.data.title?.trim();
	const limit = AbortSignal.timeout(SAVE_TIMEOUT_MS);
	const stored = remade || into ? null : await storedScene(sceneOf(copy), copy, fetcher, limit);
	// No answer in all that time: sending now could leave out a rename that never landed.
	if (!stored && limit.aborted) return 'offline';
	const titleBases = remade ? empty : copy.titleHashes;
	let bodyMd = copy.data.bodyMd;
	let baseHashes = remade ? empty : copy.baseHashes;
	// The title goes only where this page changed it and the server did not
	// take it from this page's saves (the rule editedFields applies), so a
	// rename made elsewhere is not undone by an unchanged one, and one whose
	// save never landed still goes, to meet the conflict check.
	const sendTitle =
		!into &&
		title !== undefined &&
		titleBases !== undefined &&
		!stored?.titleLanded &&
		// Not read: a title one of this page's saves held may have landed.
		(stored
			? !unedited(titleBases, title, (stored.title ?? '').trim())
			: !titleBases.includes(textHash(title)));
	// Text the copy did not change (only its title did), or a save of it that
	// landed after all (see storedScene), is not sent over newer text: the
	// stored text goes instead, so only the title can meet the conflict check.
	if (!remade) {
		if (stored && (stored.landed || unedited(copy.baseHashes, bodyMd, stored.bodyMd))) {
			if (!sendTitle) return 'saved';
			bodyMd = stored.bodyMd;
			baseHashes = [textHash(bodyMd)];
		}
	}
	const order = await sending();
	if (!order) return 'kept';
	const sent = JSON.stringify({
		bodyMd,
		title: sendTitle ? title : undefined,
		titleHashes: sendTitle ? titleBases : undefined,
		baseHashes,
		order,
		partial: into ? true : undefined,
		// Another account signed in since (another tab) must not take this text.
		account
	});
	let response: Response;
	try {
		response = await fetcher(`/api/scenes/${into ?? sceneOf(copy)}`, {
			method: 'PUT',
			headers: { 'content-type': 'application/json', ...saveProtocolHeaders },
			body: sent,
			// Holds the sync lock: a dead connection must not hold it for good.
			signal: AbortSignal.timeout(saveTimeoutMs(sent))
		});
	} catch {
		return 'offline';
	}
	if (signedOut(response)) return 'signed-out';
	if (outdatedApp(response)) return 'outdated';
	// Only the app's own answers end the copy: a proxy's or a gateway's 2xx,
	// 409 or 410 (a login page, an HTML error) took nothing, and the copy waits.
	const body = await appJson(response);
	if (response.status === 409 && body?.wrongAccount === true) return 'wrong-account';
	if (response.status === 409)
		return body?.conflict !== true ? 409 : body.setAside === true ? 'setAside' : 'conflict';
	if (response.status === 410) return typeof body?.message === 'string' ? 'trash' : 410;
	if (response.status === 404) return appMessage(response, body) ? 'gone' : 404;
	if (await refusedAsSent(response)) return 'refused';
	if (!response.ok || typeof body?.savedAt !== 'string') return response.status;
	const fields: SavedScene = { bodyMd };
	if (sendTitle) fields.title = title || null;
	else if (remade) fields.title = null;
	if (!into) await onSaved(fields).catch(() => {});
	return 'saved';
}

// The app's own answer that the same request will always be refused (too
// long, malformed): its JSON error. A proxy's, a CDN's or a gateway's 4xx (an
// HTML page, a 403 challenge) is not, and keeps everything for the next try.
async function refusedAsSent(response: Response): Promise<boolean> {
	if (![400, 413, 422].includes(response.status)) return false;
	return typeof (await appJson(response))?.message === 'string';
}

// Whether a 404 is the app's own word that the item is gone: a proxy's may be JSON too.
const appMessage = (response: Response, body: Record<string, unknown> | null) =>
	typeof body?.message === 'string' && response.headers.has('x-codex-app');

// The JSON body of an answer that says it is JSON, or null.
async function appJson(response: Response): Promise<Record<string, unknown> | null> {
	if (!response.headers.get('content-type')?.includes('application/json')) return null;
	const body = await response
		.clone()
		.json()
		.catch(() => null);
	return body && typeof body === 'object' ? body : null;
}

// Sends ops: the answers, 'invalid' when the server refused them as sent, the
// status of an answer that took nothing, or why the replay stops.
async function postOps(
	account: string,
	ops: SyncOp[],
	fetcher: typeof fetch
): Promise<OpResult[] | 'invalid' | number | Exclude<ReplayResult, 'done'>> {
	let response: Response;
	try {
		response = await fetcher('/api/sync/ops', {
			method: 'POST',
			headers: { 'content-type': 'application/json', ...saveProtocolHeaders },
			body: JSON.stringify({ account, ops })
		});
	} catch {
		return 'offline';
	}
	if (signedOut(response)) return 'signed-out';
	if (outdatedApp(response)) return 'outdated';
	// A proxy's 409 is not the app saying another account is signed in.
	if (response.status === 409 && (await appJson(response))?.wrongAccount === true)
		return 'wrong-account';
	if (await refusedAsSent(response)) return 'invalid';
	if (!response.ok) return response.status;
	const body = (await response.json().catch(() => null)) as { results?: OpResult[] } | null;
	return Array.isArray(body?.results) ? body.results : response.status;
}

// An op the server refused as sent: dropped, its words kept in the notice.
function invalidResult(op: SyncOp): OpResult {
	return {
		id: op.id,
		status: 'refused',
		message: 'A change made offline could not be applied: the server did not accept it.',
		...('body' in op ? { body: op.body } : {}),
		...('title' in op && op.title ? { title: op.title } : {})
	};
}

/** How much waits on this device: scenes with unsent text or queued changes,
 * other changes, and the notes and entries (characters, places, lore) with
 * fields kept here (records: their copies' targets, see recordTargets). */
export function waiting(
	queued: QueuedOp[],
	copies: SceneCopy[],
	records: string[] = []
): { scenes: number; other: number; notes: number; entries: number } {
	const scenes = new Set(copies.map(sceneOf));
	let other = 0;
	for (const { op } of queued) {
		if ('sceneId' in op) scenes.add(op.sceneId);
		else other++;
	}
	// An entry's copy is kept per story it was opened in, and a held version
	// apart: count each note or entry once.
	const items = new Set(records.map((target) => target.split(':', 2).join(':')));
	const notes = [...items].filter((item) => item.startsWith('note:')).length;
	const entries = items.size - notes;
	return { scenes: scenes.size, other, notes, entries };
}

// The words for notes and entries kept on the device, the same everywhere.
export const NOTE_WORDS: [string, string] = ['note', 'notes'];
export const ENTRY_WORDS: [string, string] = [
	'character, place or lore entry',
	'characters, places or lore entries'
];

/** Names counts in words: "2 scenes, 1 note and 1 entry". */
export function inWords(counts: [number, string, string][]): string {
	const parts = counts
		.filter(([n]) => n > 0)
		.map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
	return parts.length < 2
		? (parts[0] ?? '')
		: `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

// Every key of one account (see offline-copy.ts).
const range = (account: string) => IDBKeyRange.bound([account], [account, []]);

async function run<T>(
	stores: string[],
	mode: IDBTransactionMode,
	fn: (tx: IDBTransaction) => IDBRequest<T> | void
): Promise<T> {
	const db = await openLocalDb();
	return new Promise<T>((resolve, reject) => {
		const tx = db.transaction(stores, mode);
		const request = fn(tx);
		tx.oncomplete = () => resolve(request ? request.result : (undefined as T));
		tx.onerror = tx.onabort = () => reject(tx.error);
	});
}

// Every unsaved copy this account left on the device.
const unsaved = (account: string) =>
	run<unknown[]>([UNSAVED_STORE], 'readonly', (tx) =>
		tx.objectStore(UNSAVED_STORE).getAll(range(account))
	);

/** The targets of the note and entry copies on the device, held versions
 * too (those wait for their editor, to put back or dismiss). */
export async function recordTargets(
	account: string,
	// Lock names of editors open now, whose copies are theirs to send.
	live: Set<string> = new Set()
): Promise<string[]> {
	return (await unsaved(account)).flatMap((value) => {
		const { target, source } = value as { target?: unknown; source?: unknown };
		if (typeof target !== 'string' || isSceneText(parseTarget(target))) return [];
		return typeof source === 'string' && live.has(lockName(source, target)) ? [] : [target];
	});
}

let lastSeq = 0;

/** Queues a change made offline, after every change queued before it. */
export async function queueOp(account: string, op: SyncOp): Promise<void> {
	// Signed out elsewhere: this page's next load removes what it would keep.
	if (released(account)) throw new Error('signed out on this device');
	// Time-ordered across tabs, and after every op stored, whatever the clock
	// did since (set back, then a new page load). add, not put: another tab may
	// have taken the same number, and its op stays.
	for (;;) {
		try {
			return await run([OPS_STORE], 'readwrite', (tx) => {
				const store = tx.objectStore(OPS_STORE);
				const last = store.openKeyCursor(range(account), 'prev');
				last.onsuccess = () => {
					const highest = (last.result?.key as [string, number] | undefined)?.[1] ?? 0;
					lastSeq = Math.max(lastSeq + 1, Date.now() * 1000, highest + 1);
					store.add({ account, seq: lastSeq, op });
				};
			});
		} catch (err) {
			if ((err as DOMException | null)?.name !== 'ConstraintError') throw err;
		}
	}
}

export const idbOutbox: OutboxStore = {
	ops: async (account) =>
		(
			await run<unknown[]>([OPS_STORE], 'readonly', (tx) =>
				tx.objectStore(OPS_STORE).getAll(range(account))
			)
		).flatMap(opRow),
	dropOp: (account, seq) =>
		run([OPS_STORE], 'readwrite', (tx) => void tx.objectStore(OPS_STORE).delete([account, seq])),
	copies: async (account) =>
		(await unsaved(account)).flatMap((value) => {
			const target = (value as { target?: unknown }).target;
			if (typeof target !== 'string' || !isSceneText(parseTarget(target))) return [];
			const copy = parseLocalCopy<SceneFields>(value, account, target);
			return copy && typeof copy.data.bodyMd === 'string' ? [copy] : [];
		}),

	records: async (account) =>
		(await unsaved(account)).flatMap((value) => {
			const target = (value as { target?: unknown }).target;
			const of = parseTarget(target);
			// A held version waits for its editor.
			if (typeof target !== 'string' || !of || isSceneText(of) || of.held) return [];
			const copy = parseLocalCopy<NoteFields | EntityFields>(value, account, target);
			return copy && typeof copy.data.bodyMd === 'string' ? [copy] : [];
		}),
	sending: async (copy) => {
		let order: SaveOrder | null = null;
		await run([UNSAVED_STORE], 'readwrite', (tx) => {
			const store = tx.objectStore(UNSAVED_STORE);
			const key = [copy.account, copy.target, copy.source];
			store.get(key).onsuccess = (event) => {
				const now = (event.target as IDBRequest<LocalCopy | undefined>).result;
				// shortcut: savedAt (ms) stands for "not written again since it was read",
				// as in dropCopy; two writes in one ms make at worst a needless conflict
				// copy; give copies a write counter if that shows up.
				if (now?.savedAt !== copy.savedAt) return;
				order = { source: now.sent?.source ?? newSaveSource(), seq: (now.sent?.seq ?? 0) + 1 };
				store.put({ ...now, sent: order });
			};
			// Not recorded: sent under a fresh source as before #2698, so the copy is
			// not stuck; at worst a lost answer makes a needless conflict copy.
		}).catch(() => (order = { source: newSaveSource(), seq: 1 }));
		return order;
	},
	park: async (copy) => {
		let parked: 'parked' | 'gone' | 'failed' = 'gone';
		await run([UNSAVED_STORE], 'readwrite', (tx) => {
			const store = tx.objectStore(UNSAVED_STORE);
			const key = [copy.account, copy.target, copy.source];
			store.get(key).onsuccess = (event) => {
				const now = (event.target as IDBRequest<LocalCopy | undefined>).result;
				// Written again since: its page is back and sends it itself.
				if (now?.savedAt !== copy.savedAt) return;
				// shortcut: its editor resends it on its old bases and is refused again;
				// the same words are kept once, merged words make a second conflict copy;
				// record the refusal's stored version on the copy if that is noisy.
				store.put({ ...now, parked: true });
				parked = 'parked';
			};
		}).catch(() => (parked = 'failed'));
		return parked;
	},
	dropCopy: (copy) =>
		run([UNSAVED_STORE], 'readwrite', (tx) => {
			const store = tx.objectStore(UNSAVED_STORE);
			const key = [copy.account, copy.target, copy.source];
			store.get(key).onsuccess = (event) => {
				const now = (event.target as IDBRequest<LocalCopy | undefined>).result;
				if (now?.savedAt === copy.savedAt) store.delete(key);
			};
		}),
	scene: async (account, sceneId) => {
		const row = await run<{ value: Record<string, unknown> } | undefined>(
			[ROWS_STORE],
			'readonly',
			(tx) => tx.objectStore(ROWS_STORE).get([account, 'scenes', sceneId])
		);
		if (!row || typeof row.value.storyId !== 'string') return null;
		const chapterId = row.value.chapterId;
		return {
			storyId: row.value.storyId,
			chapterId: typeof chapterId === 'string' ? chapterId : null,
			...(typeof row.value.title === 'string' ? { title: row.value.title } : {})
		};
	},
	saved: keepSavedScene,
	forget: (account, sceneId) =>
		run([ROWS_STORE], 'readwrite', (tx) => {
			tx.objectStore(ROWS_STORE).delete([account, 'scenes', sceneId]);
		}),
	opFailed: (account, seq) => countFailure(OPS_STORE, [account, seq]),
	copyFailed: (copy) => countFailure(UNSAVED_STORE, [copy.account, copy.target, copy.source]),
	remade: (copy) =>
		run([UNSAVED_STORE], 'readwrite', (tx) => {
			const store = tx.objectStore(UNSAVED_STORE);
			const key = [copy.account, copy.target, copy.source];
			store.get(key).onsuccess = (event) => {
				const now = (event.target as IDBRequest<SceneCopy | undefined>).result;
				const empty = [textHash('')];
				// Not one written again since: its page knows its own bases.
				if (now?.savedAt === copy.savedAt)
					store.put({ ...now, baseHashes: empty, titleHashes: empty });
			};
		}),
	notice: (account, item) =>
		run([META_STORE], 'readwrite', (tx) => {
			tx.objectStore(META_STORE).put({ account, key: `notice:${item.id}`, value: item });
		})
};

async function countFailure(storeName: string, key: IDBValidKey): Promise<number> {
	let attempts = 0;
	await run([storeName], 'readwrite', (tx) => {
		const store = tx.objectStore(storeName);
		store.get(key).onsuccess = (event) => {
			const item = (event.target as IDBRequest<{ attempts?: number } | undefined>).result;
			if (!item) return;
			attempts = (item.attempts ?? 0) + 1;
			store.put({ ...item, attempts });
		};
	});
	return attempts;
}

/** A stored queued change as read back, or none for a row not shaped as one
 * (another version, a damaged store): skipped, so it does not hide everything
 * else that waits. */
export function opRow(row: unknown): QueuedOp[] {
	const { seq, op } = (row ?? {}) as { seq?: unknown; op?: unknown };
	return typeof seq === 'number' && op && typeof op === 'object' ? [{ seq, op: op as SyncOp }] : [];
}

/** A stored notice as read back (its meta row), or none for an unreadable one. */
export function noticeRow(row: unknown): Notice[] {
	const v = (row as { value?: Notice } | null)?.value;
	if (!v || typeof v !== 'object') return [];
	if (typeof v.message === 'string') return [v];
	// Keep words even when the message is unreadable.
	return typeof v.text === 'string'
		? [{ ...v, message: 'These words could not be saved.', at: Number(v.at) || 0 }]
		: [];
}

export async function notices(account: string): Promise<Notice[]> {
	const rows = await run<unknown[]>([META_STORE], 'readonly', (tx) =>
		tx.objectStore(META_STORE).getAll(IDBKeyRange.bound([account, 'notice:'], [account, 'notice;']))
	);
	return rows.flatMap(noticeRow).sort((a, b) => a.at - b.at);
}

export function dismissNotice(account: string, id: string): Promise<void> {
	return run([META_STORE], 'readwrite', (tx) => {
		tx.objectStore(META_STORE).delete([account, `notice:${id}`]);
	});
}

/** Whose the browser's session is, asked of the server with an empty send
 * (a replay with nothing to send asks nothing, and an open editor's save names
 * no account): this account's, this account's in another session than the
 * page's (signed in again since: 'renewed'), another's, none, or unknown for
 * any other answer (outdated, slowed, no answer), when the sign-out goes on as
 * before: it removes nothing until the server has carried it out anyway. */
export async function sessionFor(
	account: string,
	signal?: AbortSignal,
	pageSession?: string
): Promise<'mine' | 'renewed' | 'elsewhere' | 'signed-out' | 'unknown'> {
	let session: unknown;
	const fetcher: typeof fetch = async (input, init) => {
		const response = await fetch(input, { ...init, signal });
		session = await response
			.clone()
			.json()
			.then(
				(body) => body?.session,
				() => undefined
			);
		return response;
	};
	const answer = await postOps(account, [], fetcher);
	// Only the app's answer to the send proves a live session of this account.
	if (Array.isArray(answer))
		return typeof session === 'string' && pageSession && session !== pageSession
			? 'renewed'
			: 'mine';
	if (answer === 'wrong-account') return 'elsewhere';
	return answer === 'signed-out' ? 'signed-out' : 'unknown';
}

// Aborts when either does (AbortSignal.any is missing before Safari 17.4);
// release: the request is done, so neither holds a listener for it any more.
export function eitherSignal(
	a: AbortSignal,
	b: AbortSignal
): { signal: AbortSignal; release: () => void } {
	const both = new AbortController();
	const pairs = [a, b].map((one) => [one, () => both.abort(one.reason)] as const);
	const release = () => {
		for (const [one, abort] of pairs) one.removeEventListener('abort', abort);
	};
	for (const [one, abort] of pairs) {
		if (one.aborted) abort();
		else one.addEventListener('abort', abort, { once: true });
	}
	if (both.signal.aborted) release();
	return { signal: both.signal, release };
}

// Copies the server did not take whose park could not be written: this page
// sends them no more, so a failing device store does not resend each replay.
const unparked = new Set<string>();
const copyKey = (copy: LocalCopy) =>
	JSON.stringify([copy.account, copy.target, copy.source, copy.savedAt]);
/** Whether this page stopped sending the copy (its park could not be written). */
export const unparkedHere = (copy: LocalCopy) => unparked.has(copyKey(copy));

/** Sends what waits, leaving alone the copies of editors open in any tab.
 * signal: stops the sends (a sign-out that waited long enough). */
export async function replayNow(account: string, signal?: AbortSignal): Promise<ReplayResult> {
	// Both stop it: the sign-out's signal and a request's own (a time cap).
	const fetcher: typeof fetch = async (input, init) => {
		if (!signal || !init?.signal) return fetch(input, { ...init, signal: signal ?? init?.signal });
		const both = eitherSignal(signal, init.signal);
		try {
			return await fetch(input, { ...init, signal: both.signal });
		} finally {
			both.release();
		}
	};
	const live = async () => new Set([...(await heldLocks()), ...openTargets]);
	return replayOutbox(account, idbOutbox, fetcher, await live(), live);
}
