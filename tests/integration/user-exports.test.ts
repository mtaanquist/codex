import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Readable } from 'node:stream';
import { strFromU8, unzipSync } from 'fflate';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	chapters,
	characters,
	entityCategories,
	pendingObjectDeletions,
	scenes,
	stories,
	universes,
	userExports
} from '../../src/lib/server/db/schema';
import { sweepDeletedObjects, type AssetObjectStore } from '../../src/lib/server/assets';
import {
	dropExpiredExports,
	exportForDownload,
	failStaleExports,
	listUserExports,
	pruneOwnerExports,
	requestExport,
	runUserExport
} from '../../src/lib/server/user-exports';
import type { Database } from '../../src/lib/server/auth';
import { createSeries, setStorySeries } from '../../src/lib/server/series';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedUser } from './seed';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let otherId: string;
let universeId: string;
let storyId: string;

// An in-memory asset bucket; the real one is thin S3 calls.
function memoryStore() {
	const objects = new Map<string, Buffer>();
	const store: AssetObjectStore = {
		async put(key, body) {
			objects.set(key, Buffer.from(body));
		},
		async upload(key, body) {
			const parts: Buffer[] = [];
			for await (const chunk of body) parts.push(Buffer.from(chunk));
			objects.set(key, Buffer.concat(parts));
		},
		async get(key) {
			const data = objects.get(key);
			if (!data) throw new Error(`missing: ${key}`);
			return Readable.from(data);
		},
		async remove(key) {
			objects.delete(key);
		}
	};
	return { store, objects };
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table users, pending_object_deletions cascade');

	const owner = await seedUser(db, { email: 'exp-owner@example.com', displayName: 'O' });
	ownerId = owner.id;
	const other = await seedUser(db, { email: 'exp-other@example.com', displayName: 'X' });
	otherId = other.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId, name: 'Ardenfall', slug: 'ardenfall' })
		.returning();
	universeId = universe.id;
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId, title: 'The Toll', slug: 'the-toll' })
		.returning();
	storyId = story.id;
	const [chapter] = await db
		.insert(chapters)
		.values({ storyId, title: 'One', position: 1 })
		.returning();
	await db.insert(scenes).values({
		storyId,
		chapterId: chapter.id,
		globalPosition: 1,
		title: 'Departure',
		bodyMd: 'The gate opened.'
	});
	// Mirror the universe-settings e2e: a category and a character with a
	// summary, so the universe export exercises the same shape it does there.
	const [category] = await db
		.insert(entityCategories)
		.values({ universeId, ownerId, name: 'Mythos', sortOrder: 0 })
		.returning();
	await db.insert(characters).values({
		universeId,
		ownerId,
		name: 'Histor',
		categoryId: category.id,
		summaryMd: 'Keeper of the record.'
	});
});

afterAll(async () => {
	await pool.end();
});

async function build(
	scope: 'account' | 'story' | 'universe',
	format: 'zip' | 'epub',
	targetId?: string
) {
	const requested = await requestExport(db, ownerId, { scope, targetId, format });
	expect(requested.ok).toBe(true);
	const id = (requested as { ok: true; id: string }).id;
	const { store, objects } = memoryStore();
	const ran = await runUserExport(db, id, store, 'shared');
	return { id, ran, store, objects };
}

describe('requestExport', () => {
	it("refuses a story that is not the owner's", async () => {
		const result = await requestExport(db, otherId, {
			scope: 'story',
			targetId: storyId,
			format: 'zip'
		});
		expect(result).toMatchObject({ ok: false });
	});

	it('refuses a format that does not fit the scope', async () => {
		expect(await requestExport(db, ownerId, { scope: 'account', format: 'epub' })).toMatchObject({
			ok: false
		});
	});
});

describe('runUserExport', () => {
	it('builds and stores an account zip, then serves it to its owner only', async () => {
		const { id, ran, objects } = await build('account', 'zip');
		expect(ran).toMatchObject({ ok: true, ownerId });

		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));
		expect(row.status).toBe('ready');
		expect(row.contentType).toBe('application/zip');
		expect(row.byteSize).toBeGreaterThan(0);
		// A zip starts with the PK magic bytes.
		expect(objects.get(row.storageKey!)?.subarray(0, 2).toString()).toBe('PK');
		expect(row.storageKey).toMatch(new RegExp(`^shared/exports/${ownerId}/`));

		expect(await exportForDownload(db, id, ownerId)).not.toBeNull();
		expect(await exportForDownload(db, id, otherId)).toBeNull();
	});

	it('builds a story zip and a story EPUB', async () => {
		const zip = await build('story', 'zip', storyId);
		expect(zip.ran).toMatchObject({ ok: true });
		const [zipRow] = await db.select().from(userExports).where(eq(userExports.id, zip.id));
		expect(zipRow.contentType).toBe('application/zip');

		await db
			.update(scenes)
			.set({ bodyMd: `The gate opened. ![x](/assets/${randomUUID()})` })
			.where(eq(scenes.storyId, storyId));
		const epub = await build('story', 'epub', storyId);
		expect(epub.ran).toMatchObject({ ok: true, missingImages: 1 });
		const [epubRow] = await db.select().from(userExports).where(eq(userExports.id, epub.id));
		expect(epubRow.contentType).toBe('application/epub+zip');
		expect(epubRow.filename).toMatch(/\.epub$/);
	});

	it("writes the story's series into a story zip", async () => {
		const created = await createSeries(db, ownerId, universeId, {
			title: 'The Gate Cycle',
			descriptionMd: null
		});
		if (!created?.ok) throw new Error('series not created');
		await setStorySeries(db, ownerId, storyId, created.id);
		const zip = await build('story', 'zip', storyId);
		expect(zip.ran).toMatchObject({ ok: true });
		const [row] = await db.select().from(userExports).where(eq(userExports.id, zip.id));
		const files = unzipSync(new Uint8Array(zip.objects.get(row.storageKey!)!));
		const storyMd = Object.entries(files).find(([name]) => name.endsWith('story.md'));
		expect(storyMd).toBeDefined();
		const text = strFromU8(storyMd![1]);
		expect(text).toContain('series: "The Gate Cycle"');
		expect(text).toContain('series-position: "1"');
	});

	it('builds a universe zip', async () => {
		const { id, ran } = await build('universe', 'zip', universeId);
		expect(ran).toMatchObject({ ok: true });
		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));
		expect(row.status).toBe('ready');
	});

	it('records a failure when the target is gone', async () => {
		const requested = await requestExport(db, ownerId, {
			scope: 'story',
			targetId: storyId,
			format: 'zip'
		});
		const id = (requested as { ok: true; id: string }).id;
		// Detach the target so the build cannot find it.
		await db
			.update(userExports)
			.set({ targetId: '00000000-0000-4000-8000-000000000000' })
			.where(eq(userExports.id, id));
		const ran = await runUserExport(db, id, memoryStore().store);
		expect(ran).toMatchObject({ ok: false });
		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));
		expect(row.status).toBe('failed');
		expect(row.error).toBeTruthy();
	});
	it('removes the archive of a dropped build at once when it cannot be queued', async () => {
		const requested = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const id = (requested as { ok: true; id: string }).id;
		const { store, objects } = memoryStore();
		const droppedMidRun: AssetObjectStore = {
			...store,
			async upload(key, body, contentType) {
				await db.delete(userExports).where(eq(userExports.id, id));
				await store.upload(key, body, contentType);
			}
		};
		await pool.query(`
			create function refuse_queue() returns trigger language plpgsql as $$
			begin raise exception 'queue down'; end $$`);
		await pool.query(
			// Only the due-at-once queueing; the build's own queueing before its upload goes through.
			"create trigger refuse_queue before insert on pending_object_deletions for each row when (new.deleted_at < '2000-01-01') execute function refuse_queue()"
		);
		try {
			expect(await runUserExport(db, id, droppedMidRun)).toMatchObject({
				ok: false,
				reason: 'export removed during build'
			});
		} finally {
			await pool.query('drop trigger refuse_queue on pending_object_deletions');
			await pool.query('drop function refuse_queue()');
		}
		expect(objects.size).toBe(0);
	});

	it('keeps the archive when the ready update committed but its reply was lost', async () => {
		const requested = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const id = (requested as { ok: true; id: string }).id;
		const { store, objects } = memoryStore();
		// A database whose ready update commits, then reports a dropped connection.
		const lostReply = new Proxy(db, {
			get(target, prop, receiver) {
				if (prop !== 'update') return Reflect.get(target, prop, receiver);
				return (table: typeof userExports) => {
					const builder = target.update(table);
					const set = builder.set.bind(builder);
					builder.set = ((values: { status?: string }) => {
						const query = set(values as never);
						if (values.status !== 'ready') return query;
						const where = query.where.bind(query);
						query.where = ((condition: never) => {
							const filtered = where(condition);
							const returning = filtered.returning.bind(filtered);
							filtered.returning = ((fields: never) =>
								returning(fields).then(() => {
									throw new Error('connection lost');
								})) as never;
							return filtered;
						}) as never;
						return query;
					}) as never;
					return builder;
				};
			}
		});

		expect(await runUserExport(lostReply, id, store)).toEqual({
			ok: true,
			ownerId,
			missingImages: 0
		});
		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));
		expect(row.status).toBe('ready');
		expect(objects.has(row.storageKey!)).toBe(true);
		// Queued before the upload; a sweep past the wait keeps it.
		expect(await sweepDeletedObjects(db, store, 0)).toEqual({ removed: 0, kept: 1, failed: 0 });
		expect(objects.has(row.storageKey!)).toBe(true);
	});

	it('leaves only the ready archive after overlapping runs, once past the wait', async () => {
		const requested = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const id = (requested as { ok: true; id: string }).id;
		const { store, objects } = memoryStore();
		// A retry of the same job runs to the end while this run uploads.
		const overlapped: AssetObjectStore = {
			...store,
			async upload(key, body, contentType) {
				expect(await runUserExport(db, id, store)).toMatchObject({ ok: true });
				await store.upload(key, body, contentType);
			}
		};
		expect(await runUserExport(db, id, overlapped)).toMatchObject({ ok: true });
		expect(objects.size).toBe(2);
		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));

		// Zero grace stands in for the wait having passed.
		expect(await sweepDeletedObjects(db, store, 0)).toEqual({ removed: 1, kept: 1, failed: 0 });
		expect([...objects.keys()]).toEqual([row.storageKey]);
		expect(await db.select().from(pendingObjectDeletions)).toEqual([]);
	});

	it('removes the archive of a run that stopped after its upload, once past the wait', async () => {
		const requested = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const id = (requested as { ok: true; id: string }).id;
		const { store, objects } = memoryStore();
		// The archive is stored, then the run dies before marking its row ready.
		const dies: AssetObjectStore = {
			...store,
			async upload(key, body, contentType) {
				await store.upload(key, body, contentType);
				throw new Error('worker killed');
			}
		};
		await runUserExport(db, id, dies);
		expect(objects.size).toBe(1);
		expect(await sweepDeletedObjects(db, store, 1)).toEqual({ removed: 0, kept: 0, failed: 0 });
		expect(objects.size).toBe(1);

		expect(await sweepDeletedObjects(db, store, 0)).toEqual({ removed: 1, kept: 0, failed: 0 });
		expect(objects.size).toBe(0);
	});

	it('gives a retried build a fresh key, so the sweep cannot take its archive', async () => {
		const requested = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const id = (requested as { ok: true; id: string }).id;
		const { store, objects } = memoryStore();
		await pool.query(`
			create function refuse_ready() returns trigger language plpgsql as $$
			begin
				if new.status = 'ready' then raise exception 'database gone'; end if;
				return new;
			end $$`);
		await pool.query(
			'create trigger refuse_ready before update on user_exports for each row execute function refuse_ready()'
		);
		try {
			expect(await runUserExport(db, id, store)).toMatchObject({ ok: false });
		} finally {
			await pool.query('drop trigger refuse_ready on user_exports');
			await pool.query('drop function refuse_ready()');
		}
		const [firstKey] = objects.keys();
		// The job is retried.
		await db.update(userExports).set({ status: 'pending' }).where(eq(userExports.id, id));
		expect(await runUserExport(db, id, store)).toMatchObject({ ok: true });
		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));
		expect(row.storageKey).not.toBe(firstKey);

		expect(await sweepDeletedObjects(db, store, 0)).toEqual({ removed: 1, kept: 1, failed: 0 });
		expect(objects.has(firstKey)).toBe(false);
		expect(objects.has(row.storageKey!)).toBe(true);
	});

	it("leaves another run's ready archive alone when its own ready update fails", async () => {
		const requested = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const id = (requested as { ok: true; id: string }).id;
		const { store, objects } = memoryStore();
		const otherKey = `exports/${ownerId}/other-run.zip`;
		// Another run of the same export finishes while this one uploads.
		const overlapped: AssetObjectStore = {
			...store,
			async upload(key, body, contentType) {
				await store.put(otherKey, Buffer.from('zip'), 'application/zip');
				await db
					.update(userExports)
					.set({ status: 'ready', storageKey: otherKey })
					.where(eq(userExports.id, id));
				await store.upload(key, body, contentType);
			}
		};
		await pool.query(`
			create function refuse_ready() returns trigger language plpgsql as $$
			begin
				if new.status = 'ready' and new.storage_key <> '${otherKey}' then
					raise exception 'database gone';
				end if;
				return new;
			end $$`);
		await pool.query(
			'create trigger refuse_ready before update on user_exports for each row execute function refuse_ready()'
		);
		try {
			expect(await runUserExport(db, id, overlapped)).toMatchObject({ ok: false });
		} finally {
			await pool.query('drop trigger refuse_ready on user_exports');
			await pool.query('drop function refuse_ready()');
		}
		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));
		expect(row).toMatchObject({ status: 'ready', storageKey: otherKey });
		expect(objects.has(otherKey)).toBe(true);
		const queued = await db.select().from(pendingObjectDeletions);
		const ownKey = [...objects.keys()].find((key) => key !== otherKey);
		expect(queued.map((entry) => entry.storageKey)).toEqual([ownKey]);
	});

	it('queues the archive when the row cannot be marked ready', async () => {
		const requested = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const id = (requested as { ok: true; id: string }).id;
		const { store, objects } = memoryStore();
		await pool.query(`
			create function refuse_ready() returns trigger language plpgsql as $$
			begin
				if new.status = 'ready' then raise exception 'database gone'; end if;
				return new;
			end $$`);
		await pool.query(
			'create trigger refuse_ready before update on user_exports for each row execute function refuse_ready()'
		);
		try {
			expect(await runUserExport(db, id, store)).toMatchObject({ ok: false });
		} finally {
			await pool.query('drop trigger refuse_ready on user_exports');
			await pool.query('drop function refuse_ready()');
		}
		const [key] = objects.keys();
		const queued = await db.select().from(pendingObjectDeletions);
		expect(queued.map((row) => row.storageKey)).toEqual([key]);
		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));
		expect(row).toMatchObject({ status: 'failed', storageKey: null });
	});
});

describe('runUserExport when the upload fails partway', () => {
	it('marks the row failed with the upload error', async () => {
		const requested = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const id = (requested as { ok: true; id: string }).id;
		const failing: AssetObjectStore = {
			...memoryStore().store,
			async upload(_key, body) {
				for await (const chunk of body) {
					void chunk;
					break;
				}
				throw new Error('connection reset');
			}
		};
		expect(await runUserExport(db, id, failing)).toMatchObject({
			ok: false,
			reason: 'connection reset'
		});
		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));
		expect(row.status).toBe('failed');
		expect(row.error).toBe('connection reset');
	});
});

describe('runUserExport without storage', () => {
	it('marks the row failed instead of leaving it pending', async () => {
		const requested = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const id = (requested as { ok: true; id: string }).id;
		const ran = await runUserExport(db, id, null);
		expect(ran).toMatchObject({ ok: false });
		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));
		expect(row.status).toBe('failed');
		expect(row.error).toBeTruthy();
	});
});

describe('failStaleExports', () => {
	// A worker killed mid-build (out of memory) never reaches the catch that
	// marks the row failed, so a row left pending for hours is swept.
	it('fails exports pending for too long and leaves fresh ones alone', async () => {
		const stale = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const fresh = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const staleId = (stale as { ok: true; id: string }).id;
		const freshId = (fresh as { ok: true; id: string }).id;
		await db
			.update(userExports)
			.set({ createdAt: new Date(Date.now() - 14 * 3_600_000) })
			.where(eq(userExports.id, staleId));

		// Listing the exports is what the owner sees, so it sweeps first.
		const list = await listUserExports(db, ownerId, { scope: 'account' });
		expect(list.find((row) => row.id === staleId)?.status).toBe('failed');
		expect(list.find((row) => row.id === freshId)?.status).toBe('pending');

		// A late run of the stale job does not resurrect it.
		const ran = await runUserExport(db, staleId, memoryStore().store);
		expect(ran).toMatchObject({ ok: false });
		expect(await failStaleExports(db)).toBe(0);
	});

	it('shows a build the sweep failed mid-run as ready, without the sweep note', async () => {
		const requested = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const id = (requested as { ok: true; id: string }).id;
		const { store } = memoryStore();
		// The sweep lands while the build is uploading.
		const sweptMidRun: AssetObjectStore = {
			...store,
			async upload(key, body, contentType) {
				await db
					.update(userExports)
					.set({ status: 'failed', error: 'The export did not finish. Try again.' })
					.where(eq(userExports.id, id));
				await store.upload(key, body, contentType);
			}
		};
		expect(await runUserExport(db, id, sweptMidRun)).toMatchObject({ ok: true });
		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));
		expect(row.status).toBe('ready');
		expect(row.error).toBeNull();
	});

	it('queues the archive of a build whose row was dropped mid-run', async () => {
		const requested = await requestExport(db, ownerId, { scope: 'account', format: 'zip' });
		const id = (requested as { ok: true; id: string }).id;
		const { store, objects } = memoryStore();
		const droppedMidRun: AssetObjectStore = {
			...store,
			async upload(key, body, contentType) {
				await db.delete(userExports).where(eq(userExports.id, id));
				await store.upload(key, body, contentType);
			}
		};
		expect(await runUserExport(db, id, droppedMidRun)).toMatchObject({ ok: false });
		const [key] = objects.keys();
		const queued = await db.select().from(pendingObjectDeletions);
		expect(queued.map((row) => [row.storageKey, row.ownerId])).toEqual([[key, ownerId]]);
	});
});

describe('exportForDownload', () => {
	it('refuses an expired export', async () => {
		const { id } = await build('account', 'zip');
		await db
			.update(userExports)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(userExports.id, id));
		expect(await exportForDownload(db, id, ownerId)).toBeNull();
	});
});

describe('pruneOwnerExports', () => {
	it('removes expired exports and their stored objects', async () => {
		const { id, store, objects } = await build('account', 'zip');
		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));
		expect(objects.has(row.storageKey!)).toBe(true);
		await db
			.update(userExports)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(userExports.id, id));

		await pruneOwnerExports(db, store, ownerId);
		expect(objects.has(row.storageKey!)).toBe(false);
		expect((await db.select().from(userExports).where(eq(userExports.id, id))).length).toBe(0);
	});

	it('leaves an archive it could not remove queued for the sweep', async () => {
		const { id, store, objects } = await build('account', 'zip');
		const [row] = await db.select().from(userExports).where(eq(userExports.id, id));
		await db
			.update(userExports)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(userExports.id, id));
		const failing = {
			...store,
			remove: async () => {
				throw new Error('S3 down');
			}
		};

		await pruneOwnerExports(db, failing, ownerId);
		expect((await db.select().from(userExports).where(eq(userExports.id, id))).length).toBe(0);
		expect(objects.has(row.storageKey!)).toBe(true);
		// Due at once, whatever the backup wait.
		expect(await sweepDeletedObjects(db, store, 365)).toEqual({ removed: 1, kept: 0, failed: 0 });
		expect(objects.has(row.storageKey!)).toBe(false);
		expect(await db.select().from(pendingObjectDeletions)).toHaveLength(0);
	});
});

describe('dropExpiredExports', () => {
	it("queues every owner's expired archives for the sweep and keeps live ones", async () => {
		const expired = await build('account', 'zip');
		const live = await build('story', 'zip', storyId);
		await db
			.update(userExports)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(userExports.id, expired.id));
		const [expiredRow] = await db.select().from(userExports).where(eq(userExports.id, expired.id));
		const [liveRow] = await db.select().from(userExports).where(eq(userExports.id, live.id));

		expect(await dropExpiredExports(db)).toBe(1);
		expect((await db.select().from(userExports)).map((row) => row.id)).toEqual([live.id]);
		expect(await sweepDeletedObjects(db, expired.store, 365)).toEqual({
			removed: 1,
			kept: 0,
			failed: 0
		});
		expect(expired.objects.has(expiredRow.storageKey!)).toBe(false);
		expect(live.objects.has(liveRow.storageKey!)).toBe(true);
	});
});

describe('listUserExports', () => {
	it("lists the owner's exports for a scope, newest first", async () => {
		const older = await build('story', 'zip', storyId);
		await db
			.update(userExports)
			.set({ createdAt: new Date(Date.now() - 60_000) })
			.where(eq(userExports.id, older.id));
		const newer = await build('story', 'epub', storyId);
		await build('account', 'zip');
		const list = await listUserExports(db, ownerId, { scope: 'story', targetId: storyId });
		expect(list.map((row) => row.id)).toEqual([newer.id, older.id]);
		expect(list.every((row) => row.scope === 'story' && row.targetId === storyId)).toBe(true);
	});
});
