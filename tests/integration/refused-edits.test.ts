import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import * as schema from '../../src/lib/server/db/schema';
import { characters, notes, refusedEdits, universes, users } from '../../src/lib/server/db/schema';
import { purgeUniverse } from '../../src/lib/server/universe-lifecycle';
import {
	listRefusedEdits,
	purgeRefusedEdits,
	recordRefusedEdit,
	REFUSED_EDIT_DAYS,
	REFUSED_EDITS_PER_ITEM
} from '../../src/lib/server/refused-edits';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let strangerId: string;
const entityId = randomUUID();

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
	await pool.query('truncate table users cascade');
	const [owner, stranger] = await db
		.insert(users)
		.values([
			{ email: 'refused@example.com', displayName: 'R', passwordHash: 'x', role: 'user' },
			{ email: 'other@example.com', displayName: 'O', passwordHash: 'x', role: 'user' }
		])
		.returning();
	ownerId = owner.id;
	strangerId = stranger.id;
});

beforeEach(async () => {
	await pool.query('truncate table refused_edits');
});

afterAll(async () => {
	await pool.end();
});

const fields = { name: 'Alys', tags: ['Al'], summaryMd: null };

describe('recordRefusedEdit', () => {
	it('keeps each different refusal once, newest first', async () => {
		const edit = { ownerId, entityType: 'character' as const, entityId, bodyMd: 'A', fields };
		await recordRefusedEdit(db, edit);
		await recordRefusedEdit(db, { ...edit, bodyMd: 'B' });
		await recordRefusedEdit(db, { ...edit, fields: { ...fields, name: 'Alice' } });
		// The same again (a retry, or key order that differs) adds nothing.
		await recordRefusedEdit(db, {
			...edit,
			fields: { summaryMd: null, tags: ['Al'], name: 'Alys' }
		});
		const rows = await db.select().from(refusedEdits);
		expect(rows).toHaveLength(3);
		const listed = await listRefusedEdits(db, ownerId, 'character', entityId);
		// The retried one counts from its latest refusal.
		expect(listed[0].id).toBe(
			rows.find((row) => row.bodyMd === 'A' && row.fields?.name === 'Alys')!.id
		);
		expect(await listRefusedEdits(db, strangerId, 'character', entityId)).toEqual([]);
	});

	it('tells a title apart from none', async () => {
		const edit = { ownerId, entityType: 'note' as const, entityId, bodyMd: 'A' };
		await recordRefusedEdit(db, edit);
		await recordRefusedEdit(db, { ...edit, title: 'T' });
		await recordRefusedEdit(db, { ...edit, title: null });
		expect(await db.select().from(refusedEdits)).toHaveLength(2);
	});
});

describe('refused edits per item', () => {
	it('keeps only the newest ones for an item', async () => {
		const edit = { ownerId, entityType: 'scene' as const, entityId };
		for (let i = 0; i <= REFUSED_EDITS_PER_ITEM; i++) {
			await recordRefusedEdit(db, { ...edit, bodyMd: `Version ${i}` });
		}
		await recordRefusedEdit(db, { ...edit, entityId: randomUUID(), bodyMd: 'Another item.' });
		const rows = await db.select().from(refusedEdits).where(eq(refusedEdits.entityId, entityId));
		expect(rows).toHaveLength(REFUSED_EDITS_PER_ITEM);
		expect(rows.map((row) => row.bodyMd)).not.toContain('Version 0');
		expect(await db.select().from(refusedEdits)).toHaveLength(REFUSED_EDITS_PER_ITEM + 1);
	});
});

describe('purgeRefusedEdits', () => {
	it(`drops refused edits older than ${REFUSED_EDIT_DAYS} days`, async () => {
		const edit = { ownerId, entityType: 'scene' as const, entityId };
		await recordRefusedEdit(db, { ...edit, bodyMd: 'old' });
		await recordRefusedEdit(db, { ...edit, bodyMd: 'recent' });
		await db
			.update(refusedEdits)
			.set({ createdAt: sql`now() - make_interval(days => ${REFUSED_EDIT_DAYS + 1})` })
			.where(eq(refusedEdits.bodyMd, 'old'));
		expect(await purgeRefusedEdits(db)).toBe(1);
		expect((await db.select().from(refusedEdits)).map((row) => row.bodyMd)).toEqual(['recent']);
	});

	it('goes with the account', async () => {
		await recordRefusedEdit(db, {
			ownerId: strangerId,
			entityType: 'scene',
			entityId,
			bodyMd: 'x'
		});
		await db.delete(users).where(eq(users.id, strangerId));
		expect(await db.select().from(refusedEdits)).toEqual([]);
	});
});

describe('deleting an item for good', () => {
	// A save that holds an item's row keeps its refused edit as it commits,
	// which may be after the delete has passed the item's refused edits.
	it("drops a refused edit kept by a save that held one of the universe's items", async () => {
		const [universe] = await db
			.insert(universes)
			.values({ ownerId, name: 'Gone', slug: `gone-${randomUUID()}`, deletedAt: new Date() })
			.returning({ id: universes.id });
		const [character] = await db
			.insert(characters)
			.values({ universeId: universe.id, ownerId, name: 'Alys' })
			.returning({ id: characters.id });
		const [note] = await db
			.insert(notes)
			.values({ universeId: universe.id, ownerId, title: 'N', bodyMd: '' })
			.returning({ id: notes.id });

		const saver = await pool.connect();
		try {
			await saver.query('begin');
			await saver.query('select id from characters where id = $1 for update', [character.id]);
			await saver.query('select id from notes where id = $1 for update', [note.id]);
			for (const [type, id] of [
				['character', character.id],
				['note', note.id]
			]) {
				await saver.query(
					`insert into refused_edits (owner_id, entity_type, entity_id, body_md)
					values ($1, $2, $3, 'typed meanwhile')`,
					[ownerId, type, id]
				);
			}
			const purged = purgeUniverse(db, universe.id);
			// Wait until the purge is blocked on a held row, then let the save commit.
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
			await saver.query('commit');
			expect(await purged).toBe(true);
		} finally {
			saver.release();
		}
		expect(
			await db
				.select()
				.from(refusedEdits)
				.where(sql`${refusedEdits.entityId} in (${character.id}, ${note.id})`)
		).toEqual([]);
	});
});
