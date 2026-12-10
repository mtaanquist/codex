import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { inArray } from 'drizzle-orm';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import * as schema from '../../src/lib/server/db/schema';
import {
	characters,
	notes,
	refusedEdits,
	revisions,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import { purgeUniverse } from '../../src/lib/server/universe-lifecycle';
import { purgeStory } from '../../src/lib/server/story-delete';
import { deleteNote } from '../../src/lib/server/notes';
import { createCheckpoint, restoreRevision } from '../../src/lib/server/revisions';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// Notes and entries are not locked before a delete for good reaches them. A
// save that holds one of them writes its History (a revision, or a refused
// edit) and commits while the delete waits on the row; the delete must still
// take that History with it, and must not deadlock with a save that updates
// its latest autosave revision.

let pool: pg.Pool;
let db: Database;
let ownerId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table refused_edits, revisions, notes, scenes, characters, stories, universes, users cascade'
	);
	const [owner] = await db
		.insert(users)
		.values({ email: 'race@example.com', displayName: 'R', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	ownerId = owner.id;
});

afterAll(async () => {
	await pool.end();
});

type Item = { table: 'notes' | 'characters'; type: 'note' | 'character'; id: string };

/**
 * Holds each item's row as a save does, starts the delete, and once the
 * delete waits on a held row writes what the save would (a new revision, an
 * update of the latest autosave revision, and a refused edit) and commits.
 */
async function deleteDuringSave(items: Item[], remove: () => Promise<unknown>) {
	// The latest autosave revision each save coalesces into.
	const [latest] = await db
		.insert(revisions)
		.values({ entityType: items[0].type, entityId: items[0].id, bodyMd: 'a', reason: 'autosave' })
		.returning({ id: revisions.id });
	const saver = await pool.connect();
	try {
		await saver.query('begin');
		for (const item of items) {
			await saver.query(`select id from ${item.table} where id = $1 for update`, [item.id]);
		}
		const removed = remove();
		await expect
			.poll(
				async () =>
					(
						await pool.query(
							`select count(*)::int as n from pg_stat_activity
							where datname = current_database() and wait_event_type = 'Lock'`
						)
					).rows[0].n,
				{ timeout: 3000 }
			)
			.toBeGreaterThan(0);
		await saver.query(`update revisions set body_md = 'ab' where id = $1`, [latest.id]);
		for (const item of items) {
			await saver.query(
				`insert into revisions (entity_type, entity_id, body_md, reason)
				values ($1, $2, 'typed meanwhile', 'checkpoint')`,
				[item.type, item.id]
			);
			await saver.query(
				`insert into refused_edits (owner_id, entity_type, entity_id, body_md)
				values ($1, $2, $3, 'typed meanwhile')`,
				[ownerId, item.type, item.id]
			);
		}
		await saver.query('commit');
		await removed;
	} finally {
		saver.release();
	}
	const ids = items.map((item) => item.id);
	expect(await db.select().from(revisions).where(inArray(revisions.entityId, ids))).toEqual([]);
	expect(await db.select().from(refusedEdits).where(inArray(refusedEdits.entityId, ids))).toEqual(
		[]
	);
}

async function universe(deleted = false) {
	const [row] = await db
		.insert(universes)
		.values({
			ownerId,
			name: 'U',
			slug: `u-${randomUUID()}`,
			deletedAt: deleted ? new Date() : null
		})
		.returning({ id: universes.id });
	return row.id;
}

describe('deleting for good while a save holds the item', () => {
	it("takes the History of the universe's notes and entries", async () => {
		const universeId = await universe(true);
		const [character] = await db
			.insert(characters)
			.values({ universeId, ownerId, name: 'Alys' })
			.returning({ id: characters.id });
		const [note] = await db
			.insert(notes)
			.values({ universeId, ownerId, title: 'N', bodyMd: '' })
			.returning({ id: notes.id });
		await deleteDuringSave(
			[
				{ table: 'notes', type: 'note', id: note.id },
				{ table: 'characters', type: 'character', id: character.id }
			],
			async () => expect(await purgeUniverse(db, universeId)).toBe(true)
		);
	});

	it("takes the History of the universe's entries when only an entry is held", async () => {
		const universeId = await universe(true);
		const [character] = await db
			.insert(characters)
			.values({ universeId, ownerId, name: 'Alys' })
			.returning({ id: characters.id });
		await deleteDuringSave(
			[{ table: 'characters', type: 'character', id: character.id }],
			async () => expect(await purgeUniverse(db, universeId)).toBe(true)
		);
	});

	it("takes the History of a story's notes", async () => {
		const universeId = await universe();
		const [story] = await db
			.insert(stories)
			.values({ universeId, ownerId, title: 'S', deletedAt: new Date() })
			.returning({ id: stories.id });
		const [note] = await db
			.insert(notes)
			.values({ storyId: story.id, ownerId, title: 'N', bodyMd: '' })
			.returning({ id: notes.id });
		await deleteDuringSave([{ table: 'notes', type: 'note', id: note.id }], async () =>
			expect(await purgeStory(db, story.id)).toBe(true)
		);
	});

	it("takes a deleted note's History", async () => {
		const universeId = await universe();
		const [note] = await db
			.insert(notes)
			.values({ universeId, ownerId, title: 'N', bodyMd: '' })
			.returning({ id: notes.id });
		await deleteDuringSave([{ table: 'notes', type: 'note', id: note.id }], async () =>
			expect(await deleteNote(db, note.id, ownerId)).toBe(true)
		);
	});
});

async function lockWaits(): Promise<number> {
	const result = await pool.query(
		`select count(*)::int as n from pg_stat_activity
		where datname = current_database() and wait_event_type = 'Lock'`
	);
	return result.rows[0].n;
}

// Polls until this many statements in this database wait on a lock.
async function waiting(n: number) {
	await expect.poll(lockWaits, { timeout: 3000 }).toBeGreaterThanOrEqual(n);
}

async function historyOf(id: string) {
	return db
		.select()
		.from(revisions)
		.where(inArray(revisions.entityId, [id]));
}

describe('History written while the item is deleted for good', () => {
	async function liveNote() {
		const universeId = await universe();
		const [note] = await db
			.insert(notes)
			.values({ universeId, ownerId, title: 'N', bodyMd: 'now' })
			.returning({ id: notes.id });
		return note.id;
	}

	async function liveScene() {
		const universeId = await universe();
		const [story] = await db
			.insert(stories)
			.values({ universeId, ownerId, title: 'S' })
			.returning({ id: stories.id });
		const [scene] = await db
			.insert(scenes)
			.values({ storyId: story.id, positionInChapter: 1, globalPosition: 1, bodyMd: 'now' })
			.returning({ id: scenes.id });
		return scene.id;
	}

	// The delete holds the row while a restore waits on it, then removes the
	// item and its History and commits.
	async function restoreDuringDelete(
		table: 'notes' | 'scenes',
		type: 'note' | 'scene',
		id: string
	) {
		const [old] = await db
			.insert(revisions)
			.values({ entityType: type, entityId: id, bodyMd: 'earlier', reason: 'checkpoint' })
			.returning({ id: revisions.id });
		const deleter = await pool.connect();
		try {
			await deleter.query('begin');
			await deleter.query(`select id from ${table} where id = $1 for update`, [id]);
			const restored = restoreRevision(db, ownerId, old.id, type, id);
			await waiting(1);
			await deleter.query(`delete from ${table} where id = $1`, [id]);
			await deleter.query('delete from revisions where entity_id = $1', [id]);
			await deleter.query('commit');
			expect(await restored).toMatchObject({ ok: false, code: 'not_found' });
		} finally {
			deleter.release();
		}
		expect(await historyOf(id)).toEqual([]);
	}

	it('does not restore a note deleted meanwhile', async () => {
		await restoreDuringDelete('notes', 'note', await liveNote());
	});

	it('does not restore a scene deleted meanwhile', async () => {
		await restoreDuringDelete('scenes', 'scene', await liveScene());
	});

	it('keeps a checkpoint from outliving a note deleted meanwhile', async () => {
		const id = await liveNote();
		// Holds the checkpoint's insert (only this test's, by its label) so the
		// checkpoint has read the note and waits there while the delete runs.
		let holder: pg.PoolClient | undefined;
		let deleter: pg.PoolClient | undefined;
		try {
			await pool.query(`
				create or replace function hold_race_insert() returns trigger as $$
				begin
					if new.label = 'race-hold' then perform pg_advisory_xact_lock(424242); end if;
					return new;
				end $$ language plpgsql`);
			await pool.query(`
				create or replace trigger hold_race_insert before insert on revisions
				for each row execute function hold_race_insert()`);
			holder = await pool.connect();
			deleter = await pool.connect();
			const del = deleter;
			await holder.query('begin');
			await holder.query('select pg_advisory_xact_lock(424242)');
			const checkpoint = createCheckpoint(db, ownerId, 'note', id, 'race-hold');
			await waiting(1);
			await del.query('begin');
			let done = false;
			const deleted = (async () => {
				await del.query('delete from notes where id = $1', [id]);
				await del.query('delete from revisions where entity_id = $1', [id]);
				await del.query('commit');
				done = true;
			})();
			// The delete either finished or waits on the note the checkpoint holds.
			await expect.poll(async () => done || (await lockWaits()) >= 2).toBe(true);
			await holder.query('commit');
			await Promise.all([checkpoint, deleted]);
		} finally {
			holder?.release();
			deleter?.release();
			await pool.query('drop trigger if exists hold_race_insert on revisions');
			await pool.query('drop function if exists hold_race_insert()');
		}
		expect(await historyOf(id)).toEqual([]);
	});
});
