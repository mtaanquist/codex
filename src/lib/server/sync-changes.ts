import { and, eq, inArray, isNull, lt, sql, type SQL } from 'drizzle-orm';
import type { Database } from './auth.ts';
import {
	chapters,
	characterStoryNotes,
	characters,
	entityCategories,
	entityRelationships,
	loreEntries,
	loreStoryNotes,
	notes,
	placeStoryNotes,
	places,
	relationTypes,
	scenes,
	stories,
	syncDeletions,
	syncOps,
	universes
} from './db/schema.ts';
import { listSuggestions, listThreads } from './review.ts';
import { createAnchorMapper, WRITER_DIFF_BUDGET } from '../review-anchor.ts';
import { isUuid } from '../slug.ts';
import { SYNC_EPOCH_KEY } from './backups.ts';

// The changes endpoint: what a device needs to keep its offline copy of the
// account current (#2053, #2054). Every row the copy holds carries sync_xid, the
// transaction that last changed what the copy holds of it (the sync_stamp
// trigger, migration 0162), and rows deleted for good leave a row in
// sync_deletions. A sync takes the xmin of a snapshot before it reads: every
// change it cannot see belongs to a transaction at or past that xmin, so the
// next sync asks for rows stamped at or past it. Some rows come twice; none is
// missed. A first fill (no cursor) reads everything and is paged like any other
// sync, the pages keyed by kind and id.
// Each table has an (owner or story, sync_xid) index (migration 0165), and the
// route is on a per-user budget (syncLimit).
// shortcut: each page re-runs its kind's id query from the start, and the
// sync_deleted trigger loads whole rows (to_jsonb(OLD)) on bulk purges. Fine at
// current sizes; keep a page's id list between pages once a large account's
// sync is slow.

// A page stops at whichever comes first.
const PAGE_ROWS = 500;
const PAGE_CHARS = 2_000_000;
const QUERY_ROWS = 100;
// 3: notes joined, so older copies fill again to get them.
const CURSOR_VERSION = 3;
// Deletions and op answers are kept this long (purgeSyncRecords). A cursor
// from before then may have missed a deletion, so it starts a first fill; a
// day early, for a transaction still running when its snapshot was taken.
export const SYNC_KEEP_DAYS = 56;
const DAY_MS = 86_400_000;
const CURSOR_DAYS = SYNC_KEEP_DAYS - 1;

type Cursor = {
	// Rows stamped at or past this xid are sent; null sends everything.
	since: string | null;
	// When since and upTo were taken (epoch ms).
	sinceAt: number | null;
	// The xmin taken when this sync began: the next sync's since.
	upTo: string;
	upToAt: number;
	// Where the pages got to: the kind's index and the last id sent.
	kind: number;
	after: string | null;
};

const XID = /^\d{1,20}$/;
// A transaction id as Postgres can read one: at most 2^64 - 1.
const isXid = (value: unknown): value is string =>
	typeof value === 'string' && XID.test(value) && BigInt(value) < 2n ** 64n;

// The cursor names the account, the database cluster (its transaction ids
// start again in another), its timeline (a point-in-time recovery starts a
// new one), the database itself (dropped and created again for a restore), and
// the sync epoch restoreDumpFile and migration 0167 write (a restore into the
// same database brings back older rows and stamps), so one from another
// account, cluster, timeline, database or restore is no use here: it starts a
// first fill instead.
// bound is all of them, as boundTo gives them.
type Since = { since: string; sinceAt: number };

function encodeCursor(owner: string, cursor: Cursor | Since): string {
	const state =
		'upTo' in cursor
			? { v: CURSOR_VERSION, a: owner, ...cursor }
			: { v: CURSOR_VERSION, a: owner, since: cursor.since, sinceAt: cursor.sinceAt };
	return Buffer.from(JSON.stringify(state)).toString('base64url');
}

const isTime = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function decodeCursor(owner: string, raw: string): Cursor | Since | null {
	let state: Record<string, unknown>;
	try {
		state = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
	} catch {
		return null;
	}
	if (typeof state !== 'object' || state === null) return null;
	if (state.v !== CURSOR_VERSION || state.a !== owner) return null;
	const { since, sinceAt, upTo, upToAt, kind, after } = state;
	// Too old to trust: deletions it needs may be gone (SYNC_KEEP_DAYS).
	const at = isTime(sinceAt) && Date.now() - sinceAt < CURSOR_DAYS * DAY_MS ? sinceAt : null;
	if (since !== null && at === null) return null;
	if (upTo === undefined) {
		return isXid(since) && at !== null ? { since, sinceAt: at } : null;
	}
	if (since !== null && !isXid(since)) return null;
	if (!isXid(upTo) || !isTime(upToAt)) return null;
	if (!Number.isInteger(kind) || (kind as number) < 0 || (kind as number) >= KINDS.length) {
		return null;
	}
	if (after !== null && !(typeof after === 'string' && isUuid(after))) return null;
	return {
		since,
		sinceAt: since === null ? null : at,
		upTo,
		upToAt,
		kind: kind as number,
		after
	};
}

const changed = (column: SQL, since: string | null) =>
	since === null ? sql`true` : sql`${column} >= ${since}::xid8`;
const ownedStories = (owner: string) => sql`select id from stories where owner_id = ${owner}`;

// Each kind the copy holds: the ids of the account's rows changed since a
// point (all of them when since is null), and the rows for some of those ids.
// A row gone by the time it is loaded is left out; its deletion is recorded.
type Kind = {
	key: keyof Omit<SyncChanges, 'cursor' | 'more' | 'reset'>;
	ids: (owner: string, since: string | null) => SQL;
	load: (db: Database, owner: string, ids: string[]) => Promise<Map<string, unknown>>;
};

const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((row) => [row.id, row]));

function loadUniverses(db: Database, owner: string, ids: string[]) {
	return db
		.select({
			id: universes.id,
			name: universes.name,
			slug: universes.slug,
			language: universes.language,
			deletedAt: universes.deletedAt
		})
		.from(universes)
		.where(and(inArray(universes.id, ids), eq(universes.ownerId, owner)));
}

function loadStories(db: Database, owner: string, ids: string[]) {
	return db
		.select({
			id: stories.id,
			universeId: stories.universeId,
			title: stories.title,
			slug: stories.slug,
			language: stories.language,
			seriesId: stories.seriesId,
			positionInSeries: stories.positionInSeries,
			deletedAt: stories.deletedAt
		})
		.from(stories)
		.where(and(inArray(stories.id, ids), eq(stories.ownerId, owner)));
}

function loadChapters(db: Database, owner: string, ids: string[]) {
	return db
		.select({
			id: chapters.id,
			storyId: chapters.storyId,
			position: chapters.position,
			title: chapters.title,
			role: chapters.role,
			summaryMd: chapters.summaryMd
		})
		.from(chapters)
		.innerJoin(stories, eq(chapters.storyId, stories.id))
		.where(and(inArray(chapters.id, ids), eq(stories.ownerId, owner)));
}

function loadScenes(db: Database, owner: string, ids: string[]) {
	return db
		.select({
			id: scenes.id,
			storyId: scenes.storyId,
			chapterId: scenes.chapterId,
			positionInChapter: scenes.positionInChapter,
			globalPosition: scenes.globalPosition,
			title: scenes.title,
			bodyMd: scenes.bodyMd,
			status: scenes.status,
			summaryMd: scenes.summaryMd,
			povCharacterId: scenes.povCharacterId,
			locationId: scenes.locationId,
			storyTime: scenes.storyTime,
			charactersPresent: scenes.charactersPresent,
			wordCount: scenes.wordCount,
			deletedAt: scenes.deletedAt
		})
		.from(scenes)
		.innerJoin(stories, eq(scenes.storyId, stories.id))
		.where(and(inArray(scenes.id, ids), eq(stories.ownerId, owner)));
}

// A scene's review notes, whole: threads and suggestions as the review page
// shows them (anchors mapped onto the scene's current text), so a change to
// the text or to any note sends the scene's notes again.
// shortcut: names shown on the notes (a reviewer's or the writer's display
// name, the Assistant's name) and the status of the edit a follow-up follows are
// read through joins nothing stamps, so a rename reaches a device when the
// scene's notes next change; stamp those rows too if that proves confusing.
async function loadReviews(db: Database, owner: string, ids: string[]) {
	const rows = await db
		.select({ id: scenes.id, storyId: scenes.storyId })
		.from(scenes)
		.innerJoin(stories, eq(scenes.storyId, stories.id))
		.where(and(inArray(scenes.id, ids), eq(stories.ownerId, owner)));
	const mapper = createAnchorMapper(WRITER_DIFF_BUDGET);
	const viewer = { userId: owner };
	const out = [];
	for (const storyId of new Set(rows.map((row) => row.storyId))) {
		const sceneIds = rows.filter((row) => row.storyId === storyId).map((row) => row.id);
		const threads = await listThreads(db, storyId, mapper, viewer, { sceneIds });
		const suggestions = await listSuggestions(db, storyId, viewer, mapper, { sceneIds });
		for (const sceneId of sceneIds) {
			out.push({
				sceneId,
				storyId,
				threads: threads.filter((thread) => thread.sceneId === sceneId),
				suggestions: suggestions.filter((suggestion) => suggestion.sceneId === sceneId)
			});
		}
	}
	return out;
}

function loadCategories(db: Database, owner: string, ids: string[]) {
	return db
		.select({
			id: entityCategories.id,
			universeId: entityCategories.universeId,
			name: entityCategories.name,
			color: entityCategories.color,
			sortOrder: entityCategories.sortOrder
		})
		.from(entityCategories)
		.where(and(inArray(entityCategories.id, ids), eq(entityCategories.ownerId, owner)));
}

// An entry in the trash is left out: trashing one records a deletion for the
// devices (entity-trash.ts), and restoring it stamps the row, so it is sent again.
// Characters, places and lore in one shape: lore's title and keywords stand as
// the name and aliases, as everywhere mentions are matched.
function loadEntities(table: typeof characters | typeof places | typeof loreEntries) {
	return (db: Database, owner: string, ids: string[]) =>
		db
			.select({
				id: table.id,
				universeId: table.universeId,
				name: 'title' in table ? table.title : table.name,
				aliases: 'keywords' in table ? table.keywords : table.aliases,
				summaryMd: table.summaryMd,
				bodyMd: table.bodyMd,
				details: table.details,
				categoryId: table.categoryId,
				autoDetectMentions: table.autoDetectMentions,
				badgeColor: table.badgeColor
			})
			.from(table)
			.where(and(inArray(table.id, ids), eq(table.ownerId, owner), isNull(table.deletedAt)));
}

function loadEntityNotes(
	table: typeof characterStoryNotes | typeof placeStoryNotes | typeof loreStoryNotes
) {
	const entityId =
		'characterId' in table
			? table.characterId
			: 'placeId' in table
				? table.placeId
				: table.loreEntryId;
	return (db: Database, owner: string, ids: string[]) =>
		db
			.select({ id: table.id, entityId, storyId: table.storyId, notesMd: table.notesMd })
			.from(table)
			.innerJoin(stories, eq(table.storyId, stories.id))
			.where(and(inArray(table.id, ids), eq(stories.ownerId, owner)));
}

function loadNotes(db: Database, owner: string, ids: string[]) {
	return db
		.select({
			id: notes.id,
			universeId: notes.universeId,
			storyId: notes.storyId,
			chapterId: notes.chapterId,
			sceneId: notes.sceneId,
			title: notes.title,
			bodyMd: notes.bodyMd,
			pinned: notes.pinned
		})
		.from(notes)
		.where(and(inArray(notes.id, ids), eq(notes.ownerId, owner)));
}

// shortcut: a relation type's labels ride on its relationships, so renaming a
// universe's own type reaches a device when the relationship next changes;
// stamp relation_types too if renaming types becomes common.
function loadRelationships(db: Database, owner: string, ids: string[]) {
	return db
		.select({
			id: entityRelationships.id,
			universeId: entityRelationships.universeId,
			storyId: entityRelationships.storyId,
			fromType: entityRelationships.fromType,
			fromId: entityRelationships.fromId,
			toType: entityRelationships.toType,
			toId: entityRelationships.toId,
			notesMd: entityRelationships.notesMd,
			forwardLabel: relationTypes.forwardLabel,
			reverseLabel: relationTypes.reverseLabel,
			bidirectional: relationTypes.bidirectional
		})
		.from(entityRelationships)
		.innerJoin(relationTypes, eq(entityRelationships.relationTypeId, relationTypes.id))
		.where(and(inArray(entityRelationships.id, ids), eq(entityRelationships.ownerId, owner)));
}

// The table each deletion kind names, to leave out a deletion whose id is in
// use again in this account (a scene recreated from offline text keeps its id;
// ids are chosen by devices, so another account's row with that id does not count).
const DELETION_TABLES: Record<string, [string, 'owner' | 'story']> = {
	universe: ['universes', 'owner'],
	story: ['stories', 'owner'],
	chapter: ['chapters', 'story'],
	scene: ['scenes', 'story'],
	category: ['entity_categories', 'owner'],
	character: ['characters', 'owner'],
	place: ['places', 'owner'],
	lore: ['lore_entries', 'owner'],
	character_note: ['character_story_notes', 'story'],
	place_note: ['place_story_notes', 'story'],
	lore_note: ['lore_story_notes', 'story'],
	relationship: ['entity_relationships', 'owner'],
	note: ['notes', 'owner']
};

async function loadDeletions(db: Database, owner: string, ids: string[]) {
	const rows = await db
		.select({ id: syncDeletions.id, kind: syncDeletions.kind, rowId: syncDeletions.rowId })
		.from(syncDeletions)
		.where(and(inArray(syncDeletions.id, ids), eq(syncDeletions.ownerId, owner)));
	const back = new Set<string>();
	for (const kind of new Set(rows.map((row) => row.kind))) {
		const table = DELETION_TABLES[kind];
		if (!table) continue;
		// An entry in the trash is not back; the other kinds have no trash a deletion stands for.
		const inUse = ['character', 'place', 'lore'].includes(kind)
			? sql`${simpleIds(...table)(owner, null)} and deleted_at is null`
			: simpleIds(...table)(owner, null);
		const kindIds = rows.filter((row) => row.kind === kind).map((row) => row.rowId);
		const found = await db.execute(
			sql`select id from (${inUse}) as back where id in (${sql.join(
				kindIds.map((id) => sql`${id}::uuid`),
				sql`, `
			)})`
		);
		for (const row of found.rows) back.add((row as { id: string }).id);
	}
	// Keyed by the deletion's own id, which the pages run on.
	return new Map(
		rows
			.filter((row) => !back.has(row.rowId))
			.map((row) => [row.id, { kind: row.kind, id: row.rowId }])
	);
}

function simpleIds(table: string, scope: 'owner' | 'story') {
	return (owner: string, since: string | null) =>
		sql`select id from ${sql.identifier(table)} where ${
			scope === 'owner' ? sql`owner_id = ${owner}` : sql`story_id in (${ownedStories(owner)})`
		} and ${changed(sql`sync_xid`, since)}`;
}

const KINDS: Kind[] = [
	{
		key: 'universes',
		ids: simpleIds('universes', 'owner'),
		load: async (...a) => byId(await loadUniverses(...a))
	},
	{
		key: 'stories',
		ids: simpleIds('stories', 'owner'),
		load: async (...a) => byId(await loadStories(...a))
	},
	{
		key: 'chapters',
		ids: simpleIds('chapters', 'story'),
		load: async (...a) => byId(await loadChapters(...a))
	},
	{
		key: 'scenes',
		ids: simpleIds('scenes', 'story'),
		load: async (...a) => byId(await loadScenes(...a))
	},
	{
		key: 'reviews',
		ids: (owner, since) => {
			const owned = ownedStories(owner);
			if (since === null) {
				return sql`select scene_id as id from review_threads where story_id in (${owned})
					union select scene_id from review_suggestions where story_id in (${owned})`;
			}
			const after = (column: string) => changed(sql.raw(column), since);
			return sql`select t.scene_id as id from review_threads t
					where t.story_id in (${owned}) and ${after('t.sync_xid')}
				union select t.scene_id from review_comments c join review_threads t on t.id = c.thread_id
					where t.story_id in (${owned}) and ${after('c.sync_xid')}
				union select s.scene_id from review_suggestions s
					where s.story_id in (${owned}) and ${after('s.sync_xid')}
				union select d.row_id from sync_deletions d
					where d.owner_id = ${owner} and d.kind = 'review' and ${after('d.sync_xid')}
				union select sc.id from scenes sc
					where sc.story_id in (${owned}) and ${after('sc.sync_xid')}
						and (exists (select 1 from review_threads t where t.scene_id = sc.id)
							or exists (select 1 from review_suggestions s where s.scene_id = sc.id))`;
		},
		load: async (...a) => new Map((await loadReviews(...a)).map((row) => [row.sceneId, row]))
	},
	{
		key: 'categories',
		ids: simpleIds('entity_categories', 'owner'),
		load: async (...a) => byId(await loadCategories(...a))
	},
	{
		key: 'characters',
		ids: simpleIds('characters', 'owner'),
		load: async (...a) => byId(await loadEntities(characters)(...a))
	},
	{
		key: 'places',
		ids: simpleIds('places', 'owner'),
		load: async (...a) => byId(await loadEntities(places)(...a))
	},
	{
		key: 'lore',
		ids: simpleIds('lore_entries', 'owner'),
		load: async (...a) => byId(await loadEntities(loreEntries)(...a))
	},
	{
		key: 'characterNotes',
		ids: simpleIds('character_story_notes', 'story'),
		load: async (...a) => byId(await loadEntityNotes(characterStoryNotes)(...a))
	},
	{
		key: 'placeNotes',
		ids: simpleIds('place_story_notes', 'story'),
		load: async (...a) => byId(await loadEntityNotes(placeStoryNotes)(...a))
	},
	{
		key: 'loreNotes',
		ids: simpleIds('lore_story_notes', 'story'),
		load: async (...a) => byId(await loadEntityNotes(loreStoryNotes)(...a))
	},
	{
		key: 'relationships',
		ids: simpleIds('entity_relationships', 'owner'),
		load: async (...a) => byId(await loadRelationships(...a))
	},
	{
		key: 'notes',
		ids: simpleIds('notes', 'owner'),
		load: async (...a) => byId(await loadNotes(...a))
	},
	{
		// A first fill has nothing to drop.
		key: 'deleted',
		ids: (owner, since) =>
			since === null
				? sql`select null::uuid as id where false`
				: sql`select id from sync_deletions
					where owner_id = ${owner} and kind <> 'review' and ${changed(sql`sync_xid`, since)}`,
		load: loadDeletions
	}
];

type Rows<T extends (...args: never[]) => unknown> = Awaited<ReturnType<T>>;
type Entity = Rows<ReturnType<typeof loadEntities>>[number];
type EntityNote = Rows<ReturnType<typeof loadEntityNotes>>[number];

export type SyncChanges = {
	// Send it back on the next call.
	cursor: string;
	// More pages wait: call again at once with cursor.
	more: boolean;
	// The cursor sent was not one for this account, is no longer understood,
	// or is older than SYNC_KEEP_DAYS: this answer starts a first fill, and the
	// device replaces its copy with what the pages bring.
	reset: boolean;
	universes: Rows<typeof loadUniverses>;
	stories: Rows<typeof loadStories>;
	chapters: Rows<typeof loadChapters>;
	scenes: Rows<typeof loadScenes>;
	reviews: Rows<typeof loadReviews>;
	categories: Rows<typeof loadCategories>;
	characters: Entity[];
	places: Entity[];
	lore: Entity[];
	characterNotes: EntityNote[];
	placeNotes: EntityNote[];
	loreNotes: EntityNote[];
	relationships: Rows<typeof loadRelationships>;
	notes: Rows<typeof loadNotes>;
	deleted: { kind: string; id: string }[];
};

async function boundTo(db: Database, owner: string): Promise<string> {
	const result = await db.execute(
		sql`select system_identifier::text as id,
			(select timeline_id::text from pg_control_checkpoint()) as timeline,
			(select oid::text from pg_database where datname = current_database()) as database,
			(select value #>> '{}' from app_settings where key = ${SYNC_EPOCH_KEY}) as epoch
			from pg_control_system()`
	);
	const { id, timeline, database, epoch } = result.rows[0] as {
		id: string;
		timeline: string;
		database: string;
		epoch: string | null;
	};
	return `${owner}@${id}.${timeline}.${database}@${epoch ?? ''}`;
}

// shortcut: a long-running write transaction anywhere in the cluster holds
// xmin back, so every delta sync meanwhile resends what changed since it
// began (#2713); nothing is lost. Watch sync traffic, and bound the resend if it shows.
async function snapshot(db: Database): Promise<{ xmin: string; xmax: string }> {
	const result = await db.execute(
		sql`select pg_snapshot_xmin(s)::text as xmin, pg_snapshot_xmax(s)::text as xmax
			from pg_current_snapshot() as s`
	);
	return result.rows[0] as { xmin: string; xmax: string };
}

/** One page of what changed in the account since the cursor (everything when
 * there is none). */
export async function readChanges(
	db: Database,
	owner: string,
	rawCursor: string | null
): Promise<SyncChanges> {
	const bound = await boundTo(db, owner);
	// Taken before anything is read: see the top of this file.
	const { xmin, xmax } = await snapshot(db);
	let decoded = rawCursor === null ? null : decodeCursor(bound, rawCursor);
	// A cursor past every transaction here comes from before the database was
	// rolled back (a volume snapshot keeps the cluster's identity and timeline):
	// the rows it saw may be gone, so it starts a first fill. One the database
	// has caught up with since is not caught: SELF-HOSTING.md asks for the
	// restore path after such a rollback.
	const ahead = (xid: string | null) => xid !== null && BigInt(xid) > BigInt(xmax);
	if (decoded && (ahead(decoded.since) || ('upTo' in decoded && ahead(decoded.upTo)))) {
		decoded = null;
	}
	const reset = rawCursor !== null && decoded === null;
	const cursor: Cursor =
		decoded && 'upTo' in decoded
			? decoded
			: {
					since: decoded?.since ?? null,
					sinceAt: decoded?.sinceAt ?? null,
					upTo: xmin,
					upToAt: Date.now(),
					kind: 0,
					after: null
				};

	const page = Object.fromEntries(KINDS.map((kind) => [kind.key, [] as unknown[]])) as Record<
		Kind['key'],
		unknown[]
	>;
	let rows = 0;
	let chars = 0;
	for (let k = cursor.kind; k < KINDS.length; k++) {
		const kind = KINDS[k];
		let after = k === cursor.kind ? cursor.after : null;
		for (;;) {
			const found = await db.execute(
				sql`select id from (${kind.ids(owner, cursor.since)}) as changed
					where ${after === null ? sql`true` : sql`id > ${after}::uuid`}
					order by id limit ${QUERY_ROWS}`
			);
			const ids = found.rows.map((row) => (row as { id: string }).id);
			if (ids.length === 0) break;
			const loaded = await kind.load(db, owner, ids);
			for (const id of ids) {
				after = id;
				const row = loaded.get(id);
				if (row === undefined) continue;
				page[kind.key].push(row);
				rows += 1;
				chars += JSON.stringify(row).length;
				if (rows >= PAGE_ROWS || chars >= PAGE_CHARS) {
					return {
						...(page as unknown as SyncChanges),
						cursor: encodeCursor(bound, { ...cursor, kind: k, after }),
						more: true,
						reset
					};
				}
			}
			if (ids.length < QUERY_ROWS) break;
		}
	}
	return {
		...(page as unknown as SyncChanges),
		cursor: encodeCursor(bound, { since: cursor.upTo, sinceAt: cursor.upToAt }),
		more: false,
		reset
	};
}

/** Drops deletions older than SYNC_KEEP_DAYS (a device that has not synced
 * since starts a first fill, see decodeCursor) and clears the stored answers of
 * ops applied that long ago, and the ops of stories deleted before they came. An op's key row stays until its story is deleted for
 * good, so an op sent again never applies twice (sync-ops.ts): a device that never
 * got an answer may send its op again after any time offline. */
export async function purgeSyncRecords(db: Database): Promise<number> {
	const cutoff = sql`now() - make_interval(days => ${SYNC_KEEP_DAYS})`;
	const deletions = await db
		.delete(syncDeletions)
		.where(lt(syncDeletions.createdAt, cutoff))
		.returning({ id: syncDeletions.id });
	const answers = await db
		.update(syncOps)
		.set({ result: null })
		// Only applied answers: the others carry the writer's words back to the device.
		.where(and(lt(syncOps.createdAt, cutoff), sql`${syncOps.result}->>'status' = 'applied'`))
		.returning({ opId: syncOps.opId });
	// Ops that named a story already deleted for good when they came: deleting the
	// story cleared the others, and these hold words of it. Nothing of theirs
	// applied, so one sent again is only refused again.
	const orphans = await db
		.delete(syncOps)
		.where(
			sql`${syncOps.storyId} is not null and not exists (select 1 from stories where stories.id = ${syncOps.storyId})`
		)
		.returning({ opId: syncOps.opId });
	return deletions.length + answers.length + orphans.length;
}
