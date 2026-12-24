import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc, eq, sql } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	characters,
	revisions,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import {
	createCheckpoint,
	getRevision,
	listRevisions,
	recordRevision,
	restoreRevision,
	storyTimeline,
	universeRevisionCount,
	universeTimeline,
	type TimelineFilter
} from '../../src/lib/server/revisions';
import { saveEntity } from '../../src/lib/server/entity-save';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let strangerId: string;
let universeId: string;
let storyId: string;
let sceneId: string;
let aliceId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table revisions, scenes, chapters, characters, stories, universes, users cascade'
	);

	const [owner] = await db
		.insert(users)
		.values({ email: 'rev@example.com', displayName: 'Rev', passwordHash: 'x', role: 'user' })
		.returning();
	ownerId = owner.id;
	const [stranger] = await db
		.insert(users)
		.values({ email: 'rev2@example.com', displayName: 'Rev2', passwordHash: 'x', role: 'user' })
		.returning();
	strangerId = stranger.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	universeId = universe.id;
	const [story] = await db.insert(stories).values({ universeId, ownerId, title: 'S' }).returning();
	storyId = story.id;
	const [scene] = await db
		.insert(scenes)
		.values({ storyId, globalPosition: 1, title: 'Opening', bodyMd: 'First draft.' })
		.returning();
	sceneId = scene.id;
	const [alice] = await db
		.insert(characters)
		.values({ universeId, ownerId, name: 'Alice', bodyMd: 'A smuggler.' })
		.returning();
	aliceId = alice.id;
});

afterAll(async () => {
	await pool.end();
});

// A revision for the scene and one for Alice, renamed to Alice Vane.
async function seedRevisions() {
	await recordRevision(db, 'scene', sceneId, 'First draft.');
	await saveEntity(db, 'character', aliceId, ownerId, {
		name: 'Alice Vane',
		tags: [],
		summaryMd: null,
		bodyMd: 'A smuggler with debts.'
	});
}

describe('recordRevision', () => {
	it('coalesces a changed autosave into the latest, and skips an unchanged one', async () => {
		expect(await recordRevision(db, 'scene', sceneId, 'First draft.')).toEqual({
			recorded: true
		});
		expect(await recordRevision(db, 'scene', sceneId, 'First draft.')).toEqual({
			recorded: false
		});
		expect(await recordRevision(db, 'scene', sceneId, 'Second draft.')).toEqual({
			recorded: true
		});
		// The change rolled the single autosave entry forward rather than adding one.
		const rows = await listRevisions(db, 'scene', sceneId);
		expect(rows).toHaveLength(1);
		const body = await getRevision(db, rows[0].id, 'scene', sceneId);
		expect(body?.bodyMd).toBe('Second draft.');
	});

	it('always records a checkpoint, even on unchanged text', async () => {
		expect(
			await recordRevision(db, 'scene', sceneId, 'Second draft.', 'checkpoint', {
				label: 'Before edits'
			})
		).toMatchObject({ recorded: true });
		const rows = await listRevisions(db, 'scene', sceneId);
		expect(rows[0]).toMatchObject({ reason: 'checkpoint', label: 'Before edits' });
	});

	it('starts a new autosave entry once the coalesce window has passed', async () => {
		const id = randomUUID();
		await recordRevision(db, 'scene', id, 'A.');
		// Age the entry well past the coalesce window.
		await db
			.update(revisions)
			.set({ createdAt: sql`now() - interval '10 minutes'` })
			.where(eq(revisions.entityId, id));
		await recordRevision(db, 'scene', id, 'B.');
		expect(await listRevisions(db, 'scene', id)).toHaveLength(2);
	});

	it('starts a new autosave entry after ten minutes of writing without a pause', async () => {
		const id = randomUUID();
		for (let i = 1; i <= 20; i++) {
			await recordRevision(db, 'scene', id, `Save ${i}.`);
			// 110 seconds pass before the next save.
			await db
				.update(revisions)
				.set({
					startedAt: sql`${revisions.startedAt} - interval '110 seconds'`,
					createdAt: sql`${revisions.createdAt} - interval '110 seconds'`
				})
				.where(eq(revisions.entityId, id));
		}
		await recordRevision(db, 'scene', id, 'oops');
		const rows = await listRevisions(db, 'scene', id);
		const bodies = await Promise.all(
			rows.map(async (row) => (await getRevision(db, row.id, 'scene', id))?.bodyMd)
		);
		expect(bodies).toEqual(['oops', 'Save 18.', 'Save 12.', 'Save 6.']);
	});

	it('lists every checkpoint, however many autosaves came after it', async () => {
		const id = randomUUID();
		await recordRevision(db, 'scene', id, 'Marked.', 'checkpoint', { label: 'Act one done' });
		await db.insert(revisions).values(
			Array.from({ length: 3 }, (_, i) => ({
				entityType: 'scene' as const,
				entityId: id,
				bodyMd: `Autosave ${i}.`,
				reason: 'autosave' as const,
				createdAt: new Date(Date.now() + (i + 1) * 60_000)
			}))
		);
		const rows = await listRevisions(db, 'scene', id, 2);
		expect(rows.map((row) => row.label ?? row.reason)).toEqual([
			'autosave',
			'autosave',
			'Act one done'
		]);
	});

	it('stores the word count of each body, including a coalesced one', async () => {
		const id = randomUUID();
		const wordsOf = async () =>
			(
				await db
					.select({ wordCount: revisions.wordCount })
					.from(revisions)
					.where(eq(revisions.entityId, id))
			).map((row) => row.wordCount);
		await recordRevision(db, 'scene', id, 'One two three.');
		expect(await wordsOf()).toEqual([3]);
		await recordRevision(db, 'scene', id, 'One two three four five.');
		expect(await wordsOf()).toEqual([5]);
		await recordRevision(db, 'scene', id, 'Six.', 'checkpoint');
		expect((await wordsOf()).sort()).toEqual([1, 5]);
	});

	it('does not coalesce an autosave into a preceding checkpoint', async () => {
		const id = randomUUID();
		await recordRevision(db, 'scene', id, 'A.');
		await recordRevision(db, 'scene', id, 'A.', 'checkpoint', { label: 'Mark' });
		await recordRevision(db, 'scene', id, 'B.');
		expect(await listRevisions(db, 'scene', id)).toHaveLength(3);
	});
	it('orders a checkpoint after an autosave that landed while its transaction waited', async () => {
		// A split or merge opens its transaction, then waits for the scene lock
		// while an autosave records the text from before. Its checkpoint must
		// still sort after that autosave, so a later autosave does not coalesce
		// over the text from before the split.
		const id = randomUUID();
		let resume!: () => void;
		const autosaved = new Promise<void>((resolve) => (resume = resolve));
		let started!: () => void;
		const opened = new Promise<void>((resolve) => (started = resolve));
		const split = db.transaction(async (tx) => {
			await tx.execute(sql`select now()`);
			started();
			await autosaved;
			await recordRevision(tx, 'scene', id, 'Head.', 'checkpoint', { label: 'Split' });
		});
		await opened;
		await new Promise((resolve) => setTimeout(resolve, 20));
		await recordRevision(db, 'scene', id, 'Before the split.');
		resume();
		await split;
		await recordRevision(db, 'scene', id, 'Head, typed on.');
		const rows = await db
			.select({ bodyMd: revisions.bodyMd, reason: revisions.reason })
			.from(revisions)
			.where(eq(revisions.entityId, id))
			.orderBy(asc(revisions.createdAt));
		expect(rows).toEqual([
			{ bodyMd: 'Before the split.', reason: 'autosave' },
			{ bodyMd: 'Head.', reason: 'checkpoint' },
			{ bodyMd: 'Head, typed on.', reason: 'autosave' }
		]);
	});

	it('orders a coalesced autosave after a checkpoint recorded while it waited', async () => {
		const id = randomUUID();
		await recordRevision(db, 'scene', id, 'A.');
		let resume!: () => void;
		const marked = new Promise<void>((resolve) => (resume = resolve));
		let started!: () => void;
		const opened = new Promise<void>((resolve) => (started = resolve));
		const typing = db.transaction(async (tx) => {
			await tx.execute(sql`select now()`);
			started();
			await marked;
			await recordRevision(tx, 'scene', id, 'B.');
		});
		await opened;
		await new Promise((resolve) => setTimeout(resolve, 20));
		await recordRevision(db, 'scene', id, 'A.', 'checkpoint', { label: 'Mark' });
		resume();
		await typing;
		const rows = await db
			.select({ bodyMd: revisions.bodyMd, reason: revisions.reason })
			.from(revisions)
			.where(eq(revisions.entityId, id))
			.orderBy(asc(revisions.createdAt));
		expect(rows).toEqual([
			{ bodyMd: 'A.', reason: 'autosave' },
			{ bodyMd: 'A.', reason: 'checkpoint' },
			{ bodyMd: 'B.', reason: 'autosave' }
		]);
	});
});

describe('save paths record revisions', () => {
	it('saveEntity writes a revision for a body change only', async () => {
		await saveEntity(db, 'character', aliceId, ownerId, {
			name: 'Alice',
			tags: [],
			summaryMd: null,
			bodyMd: 'A smuggler with debts.'
		});
		expect(await listRevisions(db, 'character', aliceId)).toHaveLength(1);
		// A name-only save changes the snapshot, so it registers in History
		// even though the body is untouched; it coalesces into the recent
		// autosave entry rather than appending.
		await saveEntity(db, 'character', aliceId, ownerId, {
			name: 'Alice Vane',
			tags: [],
			summaryMd: null,
			bodyMd: 'A smuggler with debts.'
		});
		const rows = await listRevisions(db, 'character', aliceId);
		expect(rows).toHaveLength(1);
		const revision = await getRevision(db, rows[0].id, 'character', aliceId);
		expect(revision?.snapshot?.name).toBe('Alice Vane');
	});
});

describe('createCheckpoint', () => {
	it('snapshots the current body with a label and checks ownership', async () => {
		await recordRevision(db, 'scene', sceneId, 'An autosave that never reached the scene.');
		const ok = await createCheckpoint(db, ownerId, 'scene', sceneId, 'Plotted');
		expect(ok).toMatchObject({ ok: true });
		const rows = await listRevisions(db, 'scene', sceneId);
		expect(rows[0]).toMatchObject({ reason: 'checkpoint', label: 'Plotted' });
		const revision = await getRevision(db, rows[0].id, 'scene', sceneId);
		// The checkpoint snapshots the stored scene body, not the latest
		// revision row.
		expect(revision?.bodyMd).toBe('First draft.');

		expect(await createCheckpoint(db, strangerId, 'scene', sceneId)).toMatchObject({
			ok: false
		});
	});
});

describe('restoreRevision', () => {
	it('restores the text and stacks a new revision on top', async () => {
		// Checkpoints never coalesce, so they give a deterministic older revision
		// to restore regardless of how the autosaves above collapsed.
		await recordRevision(db, 'scene', sceneId, 'Older body here.', 'checkpoint', {
			label: 'Older'
		});
		await recordRevision(db, 'scene', sceneId, 'Newer body now.', 'checkpoint', {
			label: 'Newer'
		});
		const timeline = await listRevisions(db, 'scene', sceneId);
		const older = timeline.find((row) => row.label === 'Older')!;
		const result = await restoreRevision(db, ownerId, older.id, 'scene', sceneId);
		expect(result).toMatchObject({ ok: true });

		const [scene] = await db.select().from(scenes).where(eq(scenes.id, sceneId));
		expect(scene.bodyMd).toBe('Older body here.');
		expect(scene.wordCount).toBe(3);

		const after = await listRevisions(db, 'scene', sceneId);
		expect(after).toHaveLength(timeline.length + 1);
		expect(after[0]).toMatchObject({ reason: 'restore' });
	});

	it('leaves a scene that already has the text untouched', async () => {
		const [before] = await db.select().from(scenes).where(eq(scenes.id, sceneId));
		await recordRevision(db, 'scene', sceneId, before.bodyMd, 'checkpoint', { label: 'Same' });
		const timeline = await listRevisions(db, 'scene', sceneId);
		const same = timeline.find((row) => row.label === 'Same')!;
		expect(await restoreRevision(db, ownerId, same.id, 'scene', sceneId)).toMatchObject({
			ok: true
		});
		const [after] = await db.select().from(scenes).where(eq(scenes.id, sceneId));
		// The row was not rewritten, so its summary is not marked out of date.
		expect(after.updatedAt).toEqual(before.updatedAt);
		expect(await listRevisions(db, 'scene', sceneId)).toHaveLength(timeline.length);
	});

	it('rejects a revision belonging to another entity', async () => {
		await seedRevisions();
		const [aliceRevision] = await listRevisions(db, 'character', aliceId);
		const result = await restoreRevision(db, ownerId, aliceRevision.id, 'scene', sceneId);
		expect(result).toMatchObject({
			ok: false,
			code: 'not_found',
			reason: 'That revision does not exist.'
		});
	});

	it('rejects another user', async () => {
		await seedRevisions();
		const [revision] = await listRevisions(db, 'scene', sceneId);
		expect(await restoreRevision(db, strangerId, revision.id, 'scene', sceneId)).toMatchObject({
			ok: false,
			code: 'not_found',
			reason: 'That item does not exist.'
		});
	});
});

describe('timelines', () => {
	it('story timeline lists scene revisions with names', async () => {
		await seedRevisions();
		await recordRevision(db, 'scene', sceneId, 'Second draft.', 'checkpoint');
		const rows = await storyTimeline(db, storyId);
		const types = new Set(rows.map((row) => row.entityType));
		expect(types).toEqual(new Set(['scene']));
		expect(rows.find((row) => row.entityType === 'scene')?.entityName).toBe('Opening');
		// Newest first.
		const times = rows.map((row) => row.createdAt.getTime());
		expect([...times].sort((a, b) => b - a)).toEqual(times);
	});

	it('universe timeline spans entities and scenes, with story context', async () => {
		await seedRevisions();
		const rows = await universeTimeline(db, universeId);
		const types = new Set(rows.map((row) => row.entityType));
		expect(types).toEqual(new Set(['character', 'scene']));
		const character = rows.find((row) => row.entityType === 'character');
		expect(character?.entityName).toBe('Alice Vane');
		expect(character?.storyTitle ?? null).toBe(null);
		const scene = rows.find((row) => row.entityType === 'scene');
		expect(scene?.entityName).toBe('Opening');
		expect(scene?.storyTitle).toBeTruthy();
		expect(scene?.storySlug).toBeTruthy();
	});
});

describe('universe timeline limits', () => {
	it('returns the newest rows across entities when one has a long history', async () => {
		const [busy] = await db
			.insert(scenes)
			.values({ storyId, globalPosition: 50, title: 'Busy', bodyMd: '' })
			.returning();
		const [quiet] = await db
			.insert(characters)
			.values({ universeId, ownerId, name: 'Quiet', bodyMd: '' })
			.returning();
		const hour = 60 * 60 * 1000;
		const base = Date.now() + 1000 * hour;
		// Ten older scene saves, then one newer character save, then one newest
		// scene save: the top three must interleave the two entities.
		await db.insert(revisions).values([
			...Array.from({ length: 10 }, (_, i) => ({
				entityType: 'scene' as const,
				entityId: busy.id,
				bodyMd: `old ${i}`,
				reason: 'autosave',
				createdAt: new Date(base + i * hour)
			})),
			{
				entityType: 'character',
				entityId: quiet.id,
				bodyMd: 'q',
				reason: 'autosave',
				createdAt: new Date(base + 20 * hour)
			},
			{
				entityType: 'scene',
				entityId: busy.id,
				bodyMd: 'newest',
				reason: 'autosave',
				createdAt: new Date(base + 30 * hour)
			}
		]);
		const rows = await universeTimeline(db, universeId, 3);
		expect(rows.map((row) => [row.entityName, row.createdAt.getTime()])).toEqual([
			['Busy', base + 30 * hour],
			['Quiet', base + 20 * hour],
			['Busy', base + 9 * hour]
		]);
		expect((await storyTimeline(db, storyId, 2)).map((row) => row.createdAt.getTime())).toEqual([
			base + 30 * hour,
			base + 9 * hour
		]);
	});

	it('applies a filter to the whole history, not to the newest rows', async () => {
		const hour = 60 * 60 * 1000;
		const [entry] = await db
			.insert(characters)
			.values({ universeId, ownerId, name: 'Kept', bodyMd: '' })
			.returning();
		await db.insert(revisions).values([
			{
				entityType: 'character',
				entityId: entry.id,
				bodyMd: 'kept',
				reason: 'checkpoint',
				createdAt: new Date(Date.now() - 24 * 30 * hour)
			},
			...Array.from({ length: 5 }, (_, i) => ({
				entityType: 'scene' as const,
				entityId: sceneId,
				bodyMd: `later ${i}`,
				reason: 'autosave',
				createdAt: new Date(Date.now() + (3000 + i) * hour)
			}))
		]);
		const names = async (filter: TimelineFilter, limit = 3) =>
			(await universeTimeline(db, universeId, limit, filter)).map((row) => row.entityName);
		expect(await names('all')).not.toContain('Kept');
		expect(await names('checkpoints', 50)).toContain('Kept');
		expect(
			(await universeTimeline(db, universeId, 50, 'checkpoints')).every(
				(row) => row.reason === 'checkpoint'
			)
		).toBe(true);
		expect(
			(await universeTimeline(db, universeId, 50, 'world')).some(
				(row) => row.entityType === 'scene'
			)
		).toBe(false);
		expect(await names('week', 50)).not.toContain('Kept');
	});

	it('counts every revision in the universe', async () => {
		await seedRevisions();
		await recordRevision(db, 'scene', sceneId, 'Second draft.', 'checkpoint');
		const [{ total }] = (
			await pool.query(
				`select count(*)::int as total from revisions r
				where r.entity_id in (select s.id from scenes s join stories st on st.id = s.story_id
					where st.universe_id = $1)
				or r.entity_id in (select id from characters where universe_id = $1)`,
				[universeId]
			)
		).rows;
		expect(total).toBe(3);
		expect(await universeRevisionCount(db, universeId)).toBe(total);
		// An imported scene's first text is not on the timeline, nor counted.
		await recordRevision(db, 'scene', sceneId, 'As imported.', 'import');
		expect(await universeRevisionCount(db, universeId)).toBe(total);
	});
});
