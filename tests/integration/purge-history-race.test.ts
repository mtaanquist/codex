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
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import { purgeUniverse } from '../../src/lib/server/universe-lifecycle';
import { purgeStory } from '../../src/lib/server/story-delete';
import { deleteNote } from '../../src/lib/server/notes';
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
		'truncate table refused_edits, revisions, notes, characters, stories, universes, users cascade'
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
