import {
	heldLocks,
	META_STORE,
	openLocalDb,
	OPS_STORE,
	released,
	UNSAVED_STORE
} from './local-copies';
import { isSceneText, parseTarget } from './copy-target';
import {
	entryCopyStory,
	goneEntryNotice,
	idbCopyStore,
	syncLock,
	wipeStores,
	type StoredWaiting
} from './offline-copy';
import {
	ENTRY_WORDS,
	idbOutbox,
	inWords,
	NOTE_WORDS,
	noticeRow,
	notices,
	opRow,
	sessionFor,
	waiting,
	type Notice,
	type QueuedOp,
	type SceneCopy
} from './outbox';

// For the sign-in page (#2703): what this browser still holds that never
// reached the server, from any earlier sign-in. The device cannot tell an
// account deleted elsewhere from a session that ended, so it says what waits,
// and lets the writer download it or discard it. Read only: signing in to the
// same account still sends it as before (outbox.ts).

// An unsaved copy as stored (local-copies.ts), read leniently: a copy an
// older version wrote is the writer's words all the same.
type KeptCopy = {
	target: string;
	data: Record<string, unknown>;
	source?: unknown;
	savedAt?: unknown;
};
const isKept = (value: unknown): value is KeptCopy =>
	typeof (value as KeptCopy)?.target === 'string' &&
	!!(value as KeptCopy).data &&
	typeof (value as KeptCopy).data === 'object';

// One account's waiting things, and the titles the device still holds.
export type AccountWaiting = {
	account: string;
	copies: KeptCopy[];
	ops: QueuedOp[];
	notices: Notice[];
	scenes: Record<string, { title?: string; storyId?: string }>;
	stories: Record<string, string>;
};

const isScene = (copy: { target: string }) => isSceneText(parseTarget(copy.target));
const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : null);

/** Every account but signedIn with text or changes waiting on this device;
 * accounts whose writer agreed to remove their data (signed out, deleted
 * here) are being wiped, so not listed. */
export async function gatherWaiting(signedIn?: string): Promise<AccountWaiting[]> {
	const db = await openLocalDb();
	const tx = db.transaction([UNSAVED_STORE, OPS_STORE, META_STORE]);
	const keys = await Promise.all(
		[UNSAVED_STORE, OPS_STORE, META_STORE].map(
			(name) =>
				new Promise<IDBValidKey[]>((resolve, reject) => {
					const request = tx.objectStore(name).getAllKeys();
					request.onsuccess = () => resolve(request.result);
					request.onerror = () => reject(request.error);
				})
		)
	);
	const accounts = new Set<string>();
	for (const [i, list] of keys.entries())
		for (const key of list as [unknown, unknown][]) {
			// The meta store also holds each account's sync cursor: only notices wait.
			if (i === 2 && !String(key[1]).startsWith('notice:')) continue;
			if (typeof key[0] === 'string') accounts.add(key[0]);
		}
	const found = [...accounts].filter((account) => account !== signedIn && !released(account));
	return mentioned(await Promise.all(found.map(accountWaiting)));
}

async function accountWaiting(account: string): Promise<AccountWaiting> {
	const db = await openLocalDb();
	const values = await new Promise<unknown[]>((resolve, reject) => {
		const request = db
			.transaction(UNSAVED_STORE)
			.objectStore(UNSAVED_STORE)
			.getAll(IDBKeyRange.bound([account], [account, []]));
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	const copies = values.filter(isKept);
	const [ops, kept, storyRows] = await Promise.all([
		idbOutbox.ops(account),
		notices(account),
		idbCopyStore.list(account, 'stories').catch(() => [])
	]);
	const scenes: AccountWaiting['scenes'] = {};
	for (const copy of copies) {
		const id = parseTarget(copy.target)?.id;
		if (id && isScene(copy))
			scenes[id] = (await idbOutbox.scene(account, id).catch(() => null)) ?? {};
	}
	const stories = Object.fromEntries(
		storyRows.map((row) => [row.id, String(row.value.title ?? '')])
	);
	return { account, copies, ops, notices: kept, scenes, stories };
}

/** The accounts the page names: one with nothing counted (only notices without
 * words) is not mentioned, so Discard leaves it alone too. */
export const mentioned = (all: AccountWaiting[]) => all.filter((one) => waitingWords([one]));

/** What waits, in words ("2 scenes and 1 note"), counted as signing out counts it. */
export function waitingWords(all: AccountWaiting[]): string {
	const total = { scenes: 0, notes: 0, entries: 0, other: 0 };
	for (const one of all) {
		const sceneCopies = one.copies.filter(isScene);
		const opened = one.copies.filter((copy) => !isScene(copy));
		const counts = waiting(
			one.ops,
			sceneCopies as SceneCopy[],
			opened.map((copy) => copy.target)
		);
		total.scenes += counts.scenes;
		total.notes += counts.notes;
		total.entries += counts.entries;
		total.other += counts.other + one.notices.filter((notice) => notice.text).length;
	}
	return inWords([
		[total.scenes, 'scene', 'scenes'],
		[total.notes, ...NOTE_WORDS],
		[total.entries, ...ENTRY_WORDS],
		[total.other, 'other change', 'other changes']
	]);
}

// A code fence longer than any run of backticks in the words.
const fence = (words: string) =>
	'`'.repeat((words.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length + 1), 3));

const tags = (value: unknown) =>
	Array.isArray(value) && value.length > 0 ? `Tags: ${value.join(', ')}` : '';

// On one line, with the inline Markdown characters escaped so it shows as typed:
// after the opening quote no block construct can start, so others stay readable.
const quoted = (title: string | undefined | null, fallback: string) =>
	title?.trim()
		? `“${title
				.trim()
				.replace(/\s+/g, ' ')
				.replace(/[\\`*_[\]<>&~]/g, '\\$&')}”`
		: fallback;

/** Every waiting text as one Markdown file, a heading for each with its title
 * and story where the device still holds them. Changes without words (a scene
 * moved) are counted on the page but have nothing to download. */
export function waitingMarkdown(all: AccountWaiting[], now = new Date()): string {
	const out = [
		'# Writing kept in this browser',
		`Downloaded ${now.toISOString().slice(0, 10)}. This writing never reached the Codex server. Each piece follows its heading, between two lines of \`\`\` marks, exactly as it was written.`
	];
	let sections = 0;
	for (const [i, one] of all.entries()) {
		if (all.length > 1) out.push(`# Earlier sign-in ${i + 1} of ${all.length}`);
		const inStory = (storyId: string | null | undefined) =>
			storyId && one.stories[storyId] ? ` in ${quoted(one.stories[storyId], '')}` : '';
		// The words fenced, so a line of them that looks like a heading (or a
		// rule) cannot pass for one of the file's; remark: what the file says about them.
		const section = (heading: string, words: string | null, remark?: string) => {
			if (!words && !remark) return;
			out.push(`## ${heading}`);
			if (remark) out.push(`_${remark}_`);
			if (words) out.push(`${fence(words)}\n${words}\n${fence(words)}`);
			sections++;
		};
		for (const copy of one.copies) {
			const of = parseTarget(copy.target);
			const held = of?.held ? ' (version kept after a conflict)' : '';
			if (of && isSceneText(of)) {
				const row = one.scenes[of.id] ?? {};
				const title = quoted(text(copy.data.title) ?? row.title, 'Untitled scene');
				const what = of.kind === 'review' ? `Review edits of scene ${title}` : `Scene ${title}`;
				// Emptied text, or a title changed over it, is still the writer's change.
				const words = text(copy.data.bodyMd);
				section(
					`${what}${inStory(row.storyId)}${held}`,
					words,
					words
						? undefined
						: text(copy.data.title)
							? 'No text, only the title.'
							: 'No text on this device.'
				);
				continue;
			}
			const note = of?.kind === 'note';
			const name = text(copy.data.name) ?? text(copy.data.title);
			const heading = note
				? `Note ${quoted(name, '(untitled)')}`
				: `Character, place or lore entry ${quoted(name, '(unnamed)')}`;
			// The name is in the heading already, unless it is all there is.
			const words =
				[
					goneEntryNotice({ ...copy, data: { ...copy.data, name: null, title: null }, savedAt: 0 })
						.text,
					tags(copy.data.tags)
				]
					.filter(Boolean)
					.join('\n\n') || name;
			section(
				`${heading}${inStory(entryCopyStory(copy.target))}${held}`,
				words,
				words ? undefined : 'Its words were cleared on this device.'
			);
		}
		for (const { op } of one.ops) {
			if (op.type === 'thread.reply' || op.type === 'suggestion.reply')
				section('Reply to a review comment', text(op.body));
			if (op.type === 'chapter.create' || op.type === 'chapter.rename')
				section('Chapter name', text(op.title));
		}
		for (const notice of one.notices)
			if (text(notice.text)) section('Could not be saved', notice.text!, notice.message);
	}
	if (all.length === 0) out.push('Nothing is waiting in this browser any more.');
	else if (sections === 0)
		out.push('The changes waiting hold no words of their own (a scene moved, for example).');
	return out.join('\n\n') + '\n';
}

// Which items wait, each by what names it in the store (a copy also by when it
// was written): equal only when nothing was added, changed or sent since.
const stamp = (copies: KeptCopy[], seqs: unknown[], noticeIds: unknown[]) =>
	JSON.stringify(
		[
			...copies.map((copy) => `u:${copy.target}:${copy.source}:${copy.savedAt}`),
			...seqs.map((seq) => `o:${seq}`),
			...noticeIds.map((id) => `n:${id}`)
		].sort()
	);

/** The stamp of what was gathered (and shown, and confirmed). */
export const waitingStamp = (one: AccountWaiting) =>
	stamp(
		one.copies,
		one.ops.map((op) => op.seq),
		one.notices.map((notice) => notice.id)
	);

/** The stamp of what is stored now, from wipeStores' read: rows read back as
 * gathering reads them, so a damaged one counts the same both times. */
export const storedStamp = (now: StoredWaiting) =>
	stamp(
		now.copies.filter(isKept),
		now.ops.flatMap(opRow).map((op) => op.seq),
		now.notices.flatMap(noticeRow).map((notice) => notice.id)
	);

export type DiscardResult = 'wiped' | 'changed' | 'editing' | 'syncing' | 'signed-in' | 'unknown';

/** Discards one account's waiting things the writer confirmed (confirmed: its
 * waitingStamp then). Checked in the account's sync lock, right before the
 * delete: the browser's session is not this account's (asked of the server),
 * no editor in any tab holds a lock, and, in the deleting transaction itself,
 * nothing waits but what was confirmed. Otherwise nothing goes. */
export async function discardWaiting(account: string, confirmed: string): Promise<DiscardResult> {
	const run = async (): Promise<DiscardResult> => {
		const whose = await sessionFor(account, AbortSignal.timeout(10_000));
		if (whose === 'mine' || whose === 'renewed') return 'signed-in';
		// No answer (offline, a server error): whose session it is stays unknown.
		if (whose === 'unknown') return 'unknown';
		// Every lock but the syncs (this one is ours) is an editor's, holding or
		// reading back a copy.
		const live = [...(await heldLocks())];
		// (Its name does not say which account: any account's editor stops it.)
		if (live.some((name) => !name.startsWith('codex-sync:'))) return 'editing';
		const wiped = await wipeStores(account, (now) => storedStamp(now) === confirmed);
		return wiped ? 'wiped' : 'changed';
	};
	const locks = globalThis.navigator?.locks;
	// shortcut: plain http has no Web Locks, so a tab of the account open there is
	// not seen; the session and stamp checks still hold.
	if (!locks) return run();
	return locks
		.request(syncLock(account), { signal: AbortSignal.timeout(5000) }, run)
		.catch((err: unknown) => {
			// Another tab's sync kept the lock: it is sending or updating.
			if (
				(err as DOMException)?.name === 'AbortError' ||
				(err as DOMException)?.name === 'TimeoutError'
			)
				return 'syncing';
			throw err;
		});
}
