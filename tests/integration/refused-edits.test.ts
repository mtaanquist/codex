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
	pruneRefusedEdits,
	purgeRefusedEdits,
	recordRefusedEdit,
	REFUSED_EDIT_DAYS,
	REFUSED_EDITS_PER_ITEM,
	settleCopiesOf,
	settleRefusedEdit,
	WAITING_COPIES_PER_SCENE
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
	it('keeps a declined copy refused again in History from now', async () => {
		const longAgo = new Date(Date.now() - (REFUSED_EDIT_DAYS + 5) * 86_400_000);
		const [declined] = await db
			.insert(refusedEdits)
			.values({
				ownerId,
				entityType: 'scene',
				entityId,
				bodyMd: 'Declined.',
				declined: true,
				createdAt: longAgo,
				settledAt: longAgo
			})
			.returning();
		await recordRefusedEdit(db, { ownerId, entityType: 'scene', entityId, bodyMd: 'Declined.' });
		await purgeRefusedEdits(db);
		const [row] = await db.select().from(refusedEdits).where(eq(refusedEdits.id, declined.id));
		expect(row.settledAt!.getTime()).toBeGreaterThan(longAgo.getTime());
	});

	// #2729 item 1.
	it("takes a new save's whole answer for a copy in History a merge marked partial, not for one waiting", async () => {
		const scene = { ownerId, entityType: 'scene' as const, entityId };
		const rested = await recordRefusedEdit(db, { ...scene, bodyMd: 'In History.' });
		await settleRefusedEdit(db, ownerId, rested);
		const waitingId = await recordRefusedEdit(db, { ...scene, bodyMd: 'Waiting.' });
		await db.update(refusedEdits).set({ partial: true });
		await recordRefusedEdit(db, { ...scene, bodyMd: 'In History.' });
		await recordRefusedEdit(db, { ...scene, bodyMd: 'Waiting.' });
		const partialOf = async (id: string) =>
			(await db.select().from(refusedEdits).where(eq(refusedEdits.id, id)))[0].partial;
		expect(await partialOf(rested)).toBe(false);
		expect(await partialOf(waitingId)).toBe(true);
		// A partial save of a whole copy in History marks it partial.
		await settleRefusedEdit(db, ownerId, rested);
		await recordRefusedEdit(db, { ...scene, bodyMd: 'In History.', partial: true });
		expect(await partialOf(rested)).toBe(true);
	});
});

describe('refused edits per item', () => {
	it('keeps only the newest ones for an item', async () => {
		const edit = { ownerId, entityType: 'note' as const, entityId };
		for (let i = 0; i <= REFUSED_EDITS_PER_ITEM; i++) {
			await recordRefusedEdit(db, { ...edit, bodyMd: `Version ${i}` });
		}
		await recordRefusedEdit(db, { ...edit, entityId: randomUUID(), bodyMd: 'Another item.' });
		const rows = await db.select().from(refusedEdits).where(eq(refusedEdits.entityId, entityId));
		expect(rows).toHaveLength(REFUSED_EDITS_PER_ITEM);
		expect(rows.map((row) => row.bodyMd)).not.toContain('Version 0');
		expect(await db.select().from(refusedEdits)).toHaveLength(REFUSED_EDITS_PER_ITEM + 1);
	});

	it("never drops a scene's conflict copy still waiting for a choice", async () => {
		const edit = { ownerId, entityType: 'scene' as const, entityId };
		const first = await recordRefusedEdit(db, { ...edit, bodyMd: 'Waiting.' });
		const settled = await recordRefusedEdit(db, { ...edit, bodyMd: 'Chosen on.' });
		await settleRefusedEdit(db, ownerId, settled);
		for (let i = 0; i < REFUSED_EDITS_PER_ITEM; i++) {
			await settleRefusedEdit(
				db,
				ownerId,
				await recordRefusedEdit(db, { ...edit, bodyMd: `Version ${i}` })
			);
		}
		await pruneRefusedEdits(db, 'scene', entityId);
		const ids = (await db.select().from(refusedEdits)).map((row) => row.id);
		expect(ids).toContain(first);
		expect(ids).not.toContain(settled);
	});

	it('settles the oldest waiting copies but the first past the cap into History, deleting none', async () => {
		await db.insert(refusedEdits).values(
			Array.from({ length: WAITING_COPIES_PER_SCENE + 2 }, (_, i) => ({
				ownerId,
				entityType: 'scene' as const,
				entityId,
				bodyMd: `Copy ${i}`,
				createdAt: new Date(Date.UTC(2026, 0, 1, 0, i))
			}))
		);
		await pruneRefusedEdits(db, 'scene', entityId);
		const rows = await db.select().from(refusedEdits);
		expect(rows).toHaveLength(WAITING_COPIES_PER_SCENE + 2);
		const settledBodies = rows.filter((row) => row.settledAt !== null).map((row) => row.bodyMd);
		expect(settledBodies.sort()).toEqual(['Copy 1', 'Copy 2']);
		// Kept in History like a new one: listed first, with the time it was
		// typed, and not purged for its age.
		const listed = await listRefusedEdits(db, ownerId, 'scene', entityId);
		const settled = rows.filter((row) => row.settledAt !== null);
		expect(
			listed
				.slice(0, 2)
				.map((row) => row.id)
				.sort()
		).toEqual(settled.map((row) => row.id).sort());
		expect(listed.slice(0, 2).map((row) => row.createdAt.getTime())).toContain(
			Date.UTC(2026, 0, 1, 0, 1)
		);
		await purgeRefusedEdits(db);
		expect(await db.select().from(refusedEdits)).toHaveLength(WAITING_COPIES_PER_SCENE + 2);
	});

	it('keeps a save into the trash through a flood of copies settled by the cap', async () => {
		const flood = WAITING_COPIES_PER_SCENE + REFUSED_EDITS_PER_ITEM + 5;
		await db.insert(refusedEdits).values([
			...Array.from({ length: flood }, (_, i) => ({
				ownerId,
				entityType: 'scene' as const,
				entityId,
				bodyMd: `Copy ${i}`,
				createdAt: new Date(Date.UTC(2026, 0, 1, 0, i))
			})),
			{
				ownerId,
				entityType: 'scene' as const,
				entityId,
				bodyMd: 'Typed into the trash.',
				saveSource: 'copy-a',
				createdAt: new Date(Date.UTC(2026, 1, 1))
			}
		]);
		await pruneRefusedEdits(db, 'scene', entityId);
		await pruneRefusedEdits(db, 'scene', entityId);
		const bodies = (await db.select().from(refusedEdits)).map((row) => row.bodyMd);
		expect(bodies).toContain('Typed into the trash.');
	});

	it('keeps the first copies, settled by the cap, over copies settled before', async () => {
		await db.insert(refusedEdits).values([
			...Array.from({ length: WAITING_COPIES_PER_SCENE + 2 }, (_, i) => ({
				ownerId,
				entityType: 'scene' as const,
				entityId,
				bodyMd: `Copy ${i}`,
				createdAt: new Date(Date.UTC(2026, 0, 1, 0, i))
			})),
			...Array.from({ length: REFUSED_EDITS_PER_ITEM }, (_, i) => ({
				ownerId,
				entityType: 'scene' as const,
				entityId,
				bodyMd: `Chosen on ${i}.`,
				createdAt: new Date(Date.UTC(2026, 1, 1, 0, i)),
				settledAt: new Date(Date.UTC(2026, 1, 2, 0, i))
			}))
		]);
		// Settled by the first prune, ranked by when they were settled by the next.
		await pruneRefusedEdits(db, 'scene', entityId);
		await pruneRefusedEdits(db, 'scene', entityId);
		const bodies = (await db.select().from(refusedEdits)).map((row) => row.bodyMd);
		expect(bodies).toContain('Copy 1');
		expect(bodies).toContain('Copy 2');
		expect(bodies).not.toContain('Chosen on 0.');
	});

	it('keeps the first copy waiting through a flood of stale copies', async () => {
		const edit = { ownerId, entityType: 'scene' as const, entityId };
		const first = await recordRefusedEdit(db, { ...edit, bodyMd: 'Genuine.' });
		for (let i = 0; i < WAITING_COPIES_PER_SCENE + REFUSED_EDITS_PER_ITEM + 10; i++)
			await recordRefusedEdit(db, { ...edit, bodyMd: `Stale ${i}` });
		const [kept] = await db.select().from(refusedEdits).where(eq(refusedEdits.id, first));
		expect(kept).toMatchObject({ bodyMd: 'Genuine.', settledAt: null });
		const waitingRows = await db.execute(
			sql`select count(*)::int as n from refused_edits where settled_at is null`
		);
		expect(waitingRows.rows[0].n).toBe(WAITING_COPIES_PER_SCENE);
	});
});

describe('settleCopiesOf', () => {
	it("settles a scene's waiting copies of the text it holds now, not one with another title", async () => {
		const edit = { ownerId, entityType: 'scene' as const, entityId, bodyMd: 'Sent twice.' };
		const same = await recordRefusedEdit(db, edit);
		const untitled = await recordRefusedEdit(db, { ...edit, title: null, bodyMd: 'Other.' });
		const renamed = await recordRefusedEdit(db, { ...edit, title: 'Renamed' });
		await settleCopiesOf(db, entityId, 'Sent twice.', 'Old title');
		const settled = new Map(
			(await db.select().from(refusedEdits)).map((row) => [row.id, row.settledAt !== null])
		);
		expect(settled.get(same)).toBe(true);
		expect(settled.get(untitled)).toBe(false);
		expect(settled.get(renamed)).toBe(false);
	});
});

describe('listRefusedEdits', () => {
	it('lists up to the cap, newest first', async () => {
		await db.insert(refusedEdits).values(
			Array.from({ length: REFUSED_EDITS_PER_ITEM + 5 }, (_, i) => ({
				ownerId,
				entityType: 'scene' as const,
				entityId,
				bodyMd: `Copy ${i}`,
				saveSource: `copy-number-${i}`,
				createdAt: new Date(Date.UTC(2026, 0, 1, 0, i))
			}))
		);
		const listed = await listRefusedEdits(db, ownerId, 'scene', entityId);
		expect(listed).toHaveLength(REFUSED_EDITS_PER_ITEM);
		expect(listed[0].createdAt.getTime()).toBe(Date.UTC(2026, 0, 1, 0, REFUSED_EDITS_PER_ITEM + 4));
	});

	it('lists every waiting copy besides the newest of the rest', async () => {
		const base = { ownerId, entityType: 'scene' as const, entityId };
		await db.insert(refusedEdits).values([
			{ ...base, bodyMd: 'Old, waiting', createdAt: new Date(Date.UTC(2025, 0, 1)) },
			...Array.from({ length: REFUSED_EDITS_PER_ITEM + 5 }, (_, i) => ({
				...base,
				bodyMd: `Chosen on ${i}`,
				createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
				settledAt: new Date(Date.UTC(2026, 0, 2, 0, i))
			}))
		]);
		const listed = await listRefusedEdits(db, ownerId, 'scene', entityId);
		expect(listed).toHaveLength(REFUSED_EDITS_PER_ITEM + 1);
		expect(listed.at(-1)).toMatchObject({ waiting: true });
	});
});

describe('purgeRefusedEdits', () => {
	it(`drops refused edits older than ${REFUSED_EDIT_DAYS} days`, async () => {
		const edit = { ownerId, entityType: 'scene' as const, entityId };
		await settleRefusedEdit(db, ownerId, await recordRefusedEdit(db, { ...edit, bodyMd: 'old' }));
		await recordRefusedEdit(db, { ...edit, bodyMd: 'recent' });
		// A conflict copy still waiting for the writer's choice stays, however old.
		await recordRefusedEdit(db, { ...edit, bodyMd: 'old, waiting' });
		await db
			.update(refusedEdits)
			.set({
				createdAt: sql`now() - make_interval(days => ${REFUSED_EDIT_DAYS + 2})`,
				// Settled ones age from when they were settled.
				settledAt: sql`case when ${refusedEdits.settledAt} is null then null else now() - make_interval(days => ${REFUSED_EDIT_DAYS + 1}) end`
			})
			.where(sql`${refusedEdits.bodyMd} like 'old%'`);
		expect(await purgeRefusedEdits(db)).toBe(1);
		expect((await db.select().from(refusedEdits)).map((row) => row.bodyMd).sort()).toEqual([
			'old, waiting',
			'recent'
		]);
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
