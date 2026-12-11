import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import * as schema from '../../src/lib/server/db/schema';
import { refusedEdits, users } from '../../src/lib/server/db/schema';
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

describe('listRefusedEdits', () => {
	it('lists both caps worth, newest first', async () => {
		await db.insert(refusedEdits).values(
			Array.from({ length: 2 * REFUSED_EDITS_PER_ITEM + 5 }, (_, i) => ({
				ownerId,
				entityType: 'scene' as const,
				entityId,
				bodyMd: `Copy ${i}`,
				saveSource: `copy-number-${i}`,
				createdAt: new Date(Date.UTC(2026, 0, 1, 0, i))
			}))
		);
		const listed = await listRefusedEdits(db, ownerId, 'scene', entityId);
		expect(listed).toHaveLength(2 * REFUSED_EDITS_PER_ITEM);
		expect(listed[0].createdAt.getTime()).toBe(
			Date.UTC(2026, 0, 1, 0, 2 * REFUSED_EDITS_PER_ITEM + 4)
		);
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
