import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq, inArray, sql } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	assets,
	chapters,
	characters,
	characterStoryMemberships,
	entityCategories,
	entityMentions,
	entityRelationships,
	entitySuggestions,
	loreEntries,
	notes,
	notifications,
	pendingObjectDeletions,
	places,
	publicationAssets,
	publications,
	relationTypes,
	reviewComments,
	reviewers,
	reviewInvitations,
	reviewThreads,
	revisions,
	sceneMarkers,
	scenes,
	sessions,
	stories,
	syncDeletions,
	syncOps,
	universes,
	userExports,
	userIdentities,
	users
} from '../../src/lib/server/db/schema';
import {
	deleteAsset,
	sweepDeletedObjects,
	type AssetObjectStore
} from '../../src/lib/server/assets';
import {
	sweepUnusedAssets,
	UNREFERENCED_DAYS,
	UNUSED_ASSET_GRACE_DAYS
} from '../../src/lib/server/unused-assets';
import {
	adminCancelDeletion,
	cancelAccountDeletion,
	listAccountsDueForPurge,
	purgeAccount,
	scheduleAccountDeletion
} from '../../src/lib/server/account-deletion';
import { setUserSuspended } from '../../src/lib/server/admin';
import { requestExport, runUserExport } from '../../src/lib/server/user-exports';
import { issueToken } from '../../src/lib/server/tokens';
import { sentToken } from './token-helpers';
import { createSession, validateSession, type Database } from '../../src/lib/server/auth';
import {
	ensureBuiltInRelationTypes,
	ensureTestDatabase,
	TEST_DATABASE_URL,
	waitForLock
} from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

let pool: pg.Pool;
let db: Database;

const removedKeys: string[] = [];
const stubStore = {
	remove: async (key: string) => {
		removedKeys.push(key);
	}
} as unknown as AssetObjectStore;

async function makeUser(email: string) {
	const user = await seedUser(db, { email, displayName: email });
	return user.id;
}

// A full account: a universe with a category, all three entity kinds, a
// story with a chapter and scene, a marker, a revision, a mention,
// node, a membership, a story-scoped and a universe-wide relationship, a
// publication with an asset reference, plus a session and a stray asset.
async function seedFullAccount(ownerId: string) {
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	const [category] = await db
		.insert(entityCategories)
		.values({ universeId: universe.id, ownerId, name: 'Lore', sortOrder: 0 })
		.returning();
	const [alice] = await db
		.insert(characters)
		.values({ universeId: universe.id, ownerId, name: 'Alice', categoryId: category.id })
		.returning();
	const [place] = await db
		.insert(places)
		.values({ universeId: universe.id, ownerId, name: 'Halden' })
		.returning();
	await db
		.insert(loreEntries)
		.values({ universeId: universe.id, ownerId, categoryId: category.id, title: 'Toll' });
	const [story] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId, title: 'Doomed', visibility: 'public' })
		.returning();
	const [chapter] = await db
		.insert(chapters)
		.values({ storyId: story.id, title: 'Ch1', position: 1 })
		.returning();
	const [scene] = await db
		.insert(scenes)
		.values({
			storyId: story.id,
			chapterId: chapter.id,
			globalPosition: 1,
			title: 'S1',
			bodyMd: 'Alice.'
		})
		.returning();
	await db
		.insert(sceneMarkers)
		.values({ sceneId: scene.id, ownerId, anchorStart: 0, anchorEnd: 5 });
	await db.insert(revisions).values({ entityType: 'scene', entityId: scene.id, bodyMd: 'Alice.' });
	await db.insert(entityMentions).values({
		sourceType: 'scene',
		sourceId: scene.id,
		targetType: 'character',
		targetId: alice.id,
		position: 0,
		surroundingText: 'Alice.'
	});
	await db.insert(characterStoryMemberships).values({ characterId: alice.id, storyId: story.id });
	const [livesIn] = await db.select().from(relationTypes).where(eq(relationTypes.key, 'lives_in'));
	for (const storyId of [story.id, null]) {
		await db.insert(entityRelationships).values({
			universeId: universe.id,
			ownerId,
			fromType: 'character',
			fromId: alice.id,
			toType: 'place',
			toId: place.id,
			relationTypeId: livesIn.id,
			storyId
		});
	}
	const [asset] = await db
		.insert(assets)
		.values({
			ownerId,
			universeId: universe.id,
			kind: 'inline',
			filename: 'x.png',
			contentType: 'image/png',
			byteSize: 1,
			storageKey: `key-${ownerId}`
		})
		.returning();
	const [pub] = await db
		.insert(publications)
		.values({
			storyId: story.id,
			ownerId,
			handle: ownerId.slice(0, 8),
			title: 'Doomed',
			content: {},
			isCurrent: true
		})
		.returning();
	await db.insert(publicationAssets).values({ publicationId: pub.id, assetId: asset.id });
	await db.insert(sessions).values({
		userId: ownerId,
		tokenHash: crypto.randomUUID(),
		expiresAt: new Date(Date.now() + 60_000)
	});
	// A finished user export plus a pending one with no stored file yet; the
	// purge must sweep the stored object and skip the keyless row.
	await db.insert(userExports).values({
		ownerId,
		scope: 'story',
		targetId: story.id,
		format: 'zip',
		status: 'ready',
		storageKey: `exports/${ownerId}/done.zip`,
		filename: 'done.zip'
	});
	await db
		.insert(userExports)
		.values({ ownerId, scope: 'account', format: 'zip', status: 'pending' });
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table publication_assets, publications, scene_markers, revisions, entity_mentions, entity_relationships, character_story_memberships, place_story_memberships, character_story_notes, place_story_notes, lore_story_notes, scenes, chapters, characters, places, lore_entries, entity_categories, assets, pending_object_deletions, stories, universes, auth_tokens, sessions, notifications, users cascade'
	);
	await ensureBuiltInRelationTypes(pool);
	removedKeys.length = 0;
});

afterAll(async () => {
	await pool.end();
});

describe('purgeAccount', () => {
	it('waits for a universe added at the same time and removes it too', async () => {
		const victim = await makeUser('late-universe@example.com');
		const client = await pool.connect();
		try {
			await client.query('begin');
			await client.query(`insert into universes (owner_id, name) values ($1, 'Late')`, [victim]);
			const purge = purgeAccount(db, victim, stubStore);
			await new Promise((resolve) => setTimeout(resolve, 300));
			await client.query('commit');
			await purge;
		} finally {
			client.release();
		}
		expect(await db.select().from(users).where(eq(users.id, victim))).toEqual([]);
		expect(await db.select().from(universes).where(eq(universes.ownerId, victim))).toEqual([]);
	});

	it('waits for a story added at the same time and removes it too', async () => {
		const victim = await makeUser('late@example.com');
		const [universe] = await db
			.insert(universes)
			.values({ ownerId: victim, name: 'U' })
			.returning();
		const client = await pool.connect();
		try {
			await client.query('begin');
			await client.query(
				`insert into stories (universe_id, owner_id, title, slug) values ($1, $2, 'Late', 'late')`,
				[universe.id, victim]
			);
			const purge = purgeAccount(db, victim, stubStore);
			// Give the purge time to reach the universe row before the story commits.
			await new Promise((resolve) => setTimeout(resolve, 300));
			await client.query('commit');
			await purge;
		} finally {
			client.release();
		}
		expect(await db.select().from(users).where(eq(users.id, victim))).toEqual([]);
	});

	it('erases everything the account owns and leaves other accounts intact', async () => {
		const victim = await makeUser('victim@example.com');
		const bystander = await makeUser('bystander@example.com');
		await seedFullAccount(victim);
		await seedFullAccount(bystander);
		await issueToken(db, victim, 'email_verify', 60);
		// Notifications joined the schema after the cascade was written; an
		// account with one must still purge (regression: the FK aborted it).
		for (const userId of [victim, bystander]) {
			await db
				.insert(notifications)
				.values({ userId, kind: 'review_activity', payload: { title: 'A comment' } });
		}

		// A connected sign-in provider goes with the account (cascade).
		for (const userId of [victim, bystander]) {
			await db
				.insert(userIdentities)
				.values({ userId, issuer: 'https://id.example.com', subject: `sub-${userId}` });
		}

		// What a details read suggested; it belongs to no universe.
		for (const ownerId of [victim, bystander]) {
			await db.insert(entitySuggestions).values({
				ownerId,
				entityKind: 'character',
				entityId: crypto.randomUUID(),
				field: 'alias',
				value: 'Al'
			});
		}

		// What a device synced: a deletion to tell, an offline change applied.
		for (const userId of [victim, bystander]) {
			await db
				.insert(syncDeletions)
				.values({ ownerId: userId, kind: 'stories', rowId: crypto.randomUUID() });
			await db.insert(syncOps).values({ ownerId: userId, opId: crypto.randomUUID() });
		}

		// A note that belongs to no universe, with its history.
		const looseNotes = await db
			.insert(notes)
			.values([
				{ ownerId: victim, bodyMd: 'Loose.' },
				{ ownerId: bystander, bodyMd: 'Kept.' }
			])
			.returning();
		await db.insert(revisions).values(
			looseNotes.map(({ id, bodyMd }) => ({
				entityType: 'note' as const,
				entityId: id,
				bodyMd,
				reason: 'autosave' as const
			}))
		);

		await purgeAccount(db, victim, stubStore);

		expect((await db.select().from(notes)).map((note) => note.bodyMd)).toEqual(['Kept.']);
		const looseIds = looseNotes.map((note) => note.id);
		expect(
			await db.select().from(revisions).where(inArray(revisions.entityId, looseIds))
		).toHaveLength(1);

		// The victim is gone, root and branch, with the deletions the purge recorded.
		for (const table of [syncDeletions, syncOps]) {
			expect(await db.select().from(table).where(eq(table.ownerId, victim))).toHaveLength(0);
			expect(await db.select().from(table).where(eq(table.ownerId, bystander))).toHaveLength(1);
		}
		expect((await db.select().from(entitySuggestions)).map((row) => row.ownerId)).toEqual([
			bystander
		]);
		expect(await db.select().from(users).where(eq(users.id, victim))).toHaveLength(0);
		expect(
			await db.select().from(userIdentities).where(eq(userIdentities.userId, victim))
		).toHaveLength(0);
		expect(
			await db.select().from(userIdentities).where(eq(userIdentities.userId, bystander))
		).toHaveLength(1);
		expect(
			await db.select().from(notifications).where(eq(notifications.userId, victim))
		).toHaveLength(0);
		expect(
			await db.select().from(notifications).where(eq(notifications.userId, bystander))
		).toHaveLength(1);
		for (const table of [universes, stories, characters, places, loreEntries, assets]) {
			const rows = await db.select().from(table).where(eq(table.ownerId, victim));
			expect(rows).toHaveLength(0);
		}
		expect(removedKeys).toEqual([`key-${victim}`, `exports/${victim}/done.zip`]);

		// The bystander is untouched, and only their story-scoped rows remain.
		expect(await db.select().from(users).where(eq(users.id, bystander))).toHaveLength(1);
		expect(await db.select().from(stories).where(eq(stories.ownerId, bystander))).toHaveLength(1);
		expect(
			await db.select().from(characters).where(eq(characters.ownerId, bystander))
		).toHaveLength(1);
		expect(await db.select().from(scenes)).toHaveLength(1);
		expect(await db.select().from(sceneMarkers)).toHaveLength(1);
		expect(await db.select().from(entityMentions)).toHaveLength(1);
		expect(await db.select().from(publications)).toHaveLength(1);
		expect(await db.select().from(entityRelationships)).toHaveLength(2);
	});

	it("erases the account's name as a reviewer, from the authors' offline copies too", async () => {
		const victim = await makeUser('reviewing-victim@example.com');
		const author = await makeUser('reviewed-author@example.com');
		const story = await seedStory(db, author);
		const scene = await seedScene(db, story.id);
		const [invitation] = await db
			.insert(reviewInvitations)
			.values({ storyId: story.id, createdBy: author, tokenHash: 'hash' })
			.returning();
		const [reviewer] = await db
			.insert(reviewers)
			.values({ invitationId: invitation.id, userId: victim, displayName: 'Maren' })
			.returning();
		const [thread] = await db
			.insert(reviewThreads)
			.values({ storyId: story.id, sceneId: scene.id })
			.returning();
		await db
			.insert(reviewComments)
			.values({ threadId: thread.id, authorReviewerId: reviewer.id, bodyMd: 'Pacing.' });
		const stamp = async () =>
			(
				await pool.query<{ xid: string }>(
					`select sync_xid::text as xid from review_comments where thread_id = $1`,
					[thread.id]
				)
			).rows[0].xid;
		const before = await stamp();
		await purgeAccount(db, victim, stubStore);
		const [erased] = await db.select().from(reviewers).where(eq(reviewers.id, reviewer.id));
		expect(erased.displayName).toBe('Deleted account');
		expect(await stamp()).not.toBe(before);
	});

	it('with requireSchedule, a cancellation that cleared the schedule aborts the purge', async () => {
		const rescued = await makeUser('rescued@example.com');
		await seedFullAccount(rescued);
		// deletionScheduledAt is null (a cancellation landed before the worker
		// reached this row). The scheduled purge must leave the account whole.
		await purgeAccount(db, rescued, stubStore, { requireSchedule: true });
		expect(await db.select().from(users).where(eq(users.id, rescued))).toHaveLength(1);
		expect(await db.select().from(stories).where(eq(stories.ownerId, rescued))).toHaveLength(1);
		expect(removedKeys).toEqual([]);

		// Once the schedule stands, the same call purges.
		await db
			.update(users)
			.set({ deletionScheduledAt: sql`now()` })
			.where(eq(users.id, rescued));
		await purgeAccount(db, rescued, stubStore, { requireSchedule: true });
		expect(await db.select().from(users).where(eq(users.id, rescued))).toHaveLength(0);
	});
});

describe('purgeAccount and files already waiting to be removed', () => {
	// An image row, long unused and uploaded long ago, so the sweep frees it.
	async function oldImage(ownerId: string, key: string) {
		const longAgo = new Date(
			Date.now() - (Math.max(UNREFERENCED_DAYS, UNUSED_ASSET_GRACE_DAYS) + 1) * 86_400_000
		);
		const [row] = await db
			.insert(assets)
			.values({
				ownerId,
				kind: 'inline',
				filename: 'passport-scan.jpg',
				contentType: 'image/jpeg',
				byteSize: 1,
				storageKey: key,
				createdAt: longAgo,
				unreferencedSince: longAgo
			})
			.returning({ id: assets.id });
		return row.id;
	}

	it('removes the files of the images it had already deleted, at once', async () => {
		const victim = await makeUser('victim@example.com');
		const bystander = await makeUser('bystander@example.com');
		await oldImage(victim, 'freed-victim');
		await oldImage(bystander, 'freed-bystander');
		const deleted = await oldImage(victim, 'deleted-victim');
		await db.update(assets).set({ unreferencedSince: null }).where(eq(assets.id, deleted));
		expect(await sweepUnusedAssets(db)).toMatchObject({ count: 2 });
		expect(await deleteAsset(db, victim, deleted)).toBe(true);
		const queued = await db.select().from(pendingObjectDeletions);
		expect(
			new Map(queued.map((row) => [row.storageKey, row.ownerId === victim ? 'victim' : 'other']))
		).toEqual(
			new Map([
				['freed-victim', 'victim'],
				['deleted-victim', 'victim'],
				['freed-bystander', 'other']
			])
		);

		await purgeAccount(db, victim, stubStore);

		expect(removedKeys.sort()).toEqual(['deleted-victim', 'freed-victim']);
		const left = await db.select().from(pendingObjectDeletions);
		expect(left.map((row) => [row.storageKey, row.ownerId])).toEqual([
			['freed-bystander', bystander]
		]);
	});

	it.each([
		['the scheduled purge', { requireSchedule: true }],
		['admin deletion', {}]
	])('%s leaves an object it could not remove queued for the sweep', async (_caller, options) => {
		const victim = await makeUser('victim@example.com');
		await db
			.update(users)
			.set({ deletionScheduledAt: sql`now()` })
			.where(eq(users.id, victim));
		await oldImage(victim, 'kept-image');
		await oldImage(victim, 'stuck-image');
		let failedOnce = false;
		const flakyStore = {
			remove: async (key: string) => {
				if (key === 'stuck-image' && !failedOnce) {
					failedOnce = true;
					throw new Error('S3 timeout');
				}
				removedKeys.push(key);
			}
		} as unknown as AssetObjectStore;

		await purgeAccount(db, victim, flakyStore, options);

		expect(await db.select().from(users).where(eq(users.id, victim))).toHaveLength(0);
		expect(removedKeys).toEqual(['kept-image']);
		const queued = await db.select().from(pendingObjectDeletions);
		expect(queued.map((row) => row.storageKey)).toEqual(['stuck-image']);
		// Due at once, whatever the backup wait.
		expect(await sweepDeletedObjects(db, flakyStore, 365)).toEqual({
			removed: 1,
			kept: 0,
			failed: 0
		});
		expect(removedKeys).toEqual(['kept-image', 'stuck-image']);
		expect(await db.select().from(pendingObjectDeletions)).toHaveLength(0);
	});

	it('queues every object in the purge, so none is lost if the worker dies after it', async () => {
		const victim = await makeUser('victim@example.com');
		await oldImage(victim, 'live-image');
		await db.insert(userExports).values({
			ownerId: victim,
			scope: 'account',
			format: 'zip',
			status: 'ready',
			storageKey: 'exports/victim.zip'
		});
		// No store stands in for a crash right after the commit.
		await purgeAccount(db, victim, null);
		const queued = await db.select().from(pendingObjectDeletions);
		expect(queued.map((row) => [row.storageKey, row.ownerId]).sort()).toEqual([
			['exports/victim.zip', victim],
			['live-image', victim]
		]);
		expect(await sweepDeletedObjects(db, stubStore, 365)).toMatchObject({ removed: 2 });
		expect(removedKeys.sort()).toEqual(['exports/victim.zip', 'live-image']);
	});

	it('leaves them queued when there is no store to remove them from', async () => {
		const victim = await makeUser('victim@example.com');
		const id = await oldImage(victim, 'deleted-victim');
		expect(await deleteAsset(db, victim, id)).toBe(true);
		await purgeAccount(db, victim, null);
		expect(await db.select().from(pendingObjectDeletions)).toHaveLength(1);
	});
});

describe('purgeAccount lock order', () => {
	// Every storage path locks the account row before asset rows (see
	// lockStorageOwners). While another transaction holds the account row, as
	// an image delete or upload does, the purge must wait on it before it
	// touches any of the account's images, or the two deadlock.
	it('waits on the account row before it locks any of its images', async () => {
		const owner = await makeUser('purged@example.com');
		const [avatar] = await db
			.insert(assets)
			.values({
				ownerId: owner,
				universeId: null,
				kind: 'avatar',
				filename: 'a.png',
				contentType: 'image/png',
				byteSize: 10,
				storageKey: `avatar-${owner}`
			})
			.returning({ id: assets.id });
		const holder = await pool.connect();
		const probe = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select id from users where id = $1 for no key update', [owner]);
			const purge = purgeAccount(db, owner, stubStore);
			// Until the purge is stuck waiting on the account row.
			await waitForLock(pool);
			await probe.query('begin');
			const free = await probe
				.query('select id from assets where id = $1 for update nowait', [avatar.id])
				.then(
					() => true,
					() => false
				);
			await probe.query('rollback');
			await holder.query('rollback');
			await purge;
			expect(free).toBe(true);
			expect(await db.select().from(assets).where(eq(assets.ownerId, owner))).toHaveLength(0);
			expect(await db.select().from(users).where(eq(users.id, owner))).toHaveLength(0);
		} finally {
			holder.release();
			probe.release();
		}
	});
});

describe('purgeAccount and an upload it waited for', () => {
	// The upload's image lands while the purge waits on the account row; its
	// stored file must be removed with the rest, not left in the bucket.
	it('removes the stored file of an image uploaded while it waited', async () => {
		const owner = await makeUser('late-upload@example.com');
		removedKeys.length = 0;
		const holder = await pool.connect();
		const probe = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select id from users where id = $1 for no key update', [owner]);
			await holder.query(
				`insert into assets (owner_id, kind, filename, content_type, byte_size, storage_key)
				 values ($1, 'inline', 'late.png', 'image/png', 10, $2)`,
				[owner, `late-${owner}`]
			);
			const purge = purgeAccount(db, owner, stubStore);
			await waitForLock(pool);
			await holder.query('commit');
			await purge;
			expect(removedKeys).toContain(`late-${owner}`);
			expect(await db.select().from(users).where(eq(users.id, owner))).toHaveLength(0);
		} finally {
			await holder.query('rollback').catch(() => {});
			holder.release();
			probe.release();
		}
	});
});

describe('purgeAccount retries', () => {
	// A deadlock (with the export sweep, say) on the first attempt; a sequence
	// counts attempts since it survives the rollback.
	it('retries a purge that hit a deadlock', async () => {
		const victim = await makeUser('deadlocked@example.com');
		await pool.query('create sequence purge_attempts');
		await pool.query(`
			create function fail_first_purge() returns trigger language plpgsql as $$
			begin
				if nextval('purge_attempts') = 1 then
					raise exception 'injected deadlock' using errcode = '40P01';
				end if;
				return old;
			end $$`);
		await pool.query(
			`create trigger fail_first_purge before delete on users for each row
			 when (old.id = '${victim}') execute function fail_first_purge()`
		);
		try {
			await purgeAccount(db, victim, stubStore);
			expect(await db.select().from(users).where(eq(users.id, victim))).toHaveLength(0);
			const { rows } = await pool.query('select last_value from purge_attempts');
			expect(Number(rows[0].last_value)).toBe(2);
		} finally {
			await pool.query('drop trigger fail_first_purge on users');
			await pool.query('drop function fail_first_purge()');
			await pool.query('drop sequence purge_attempts');
		}
	});
});

describe('purgeAccount and an export build it races', () => {
	// The build stores its archive while the purge runs. Its final update must
	// wait on the purge and then find no row, so the archive gets queued rather
	// than left in the bucket with the row cascaded away.
	it('queues the archive of a build that finishes mid-purge', async () => {
		const owner = await makeUser('late-export@example.com');
		await createSession(db, owner);
		const requested = await requestExport(db, owner, { scope: 'account', format: 'zip' });
		const exportId = (requested as { ok: true; id: string }).id;
		let uploadedKey = '';
		let uploading!: () => void;
		const uploadStarted = new Promise<void>((resolve) => (uploading = resolve));
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const gatedStore = {
			async upload(key: string, body: AsyncIterable<unknown>) {
				uploadedKey = key;
				uploading();
				await gate;
				for await (const chunk of body) void chunk;
			}
		} as unknown as AssetObjectStore;
		// The backends another one is waiting on, scoped to this test's own
		// pids so parallel suites cannot satisfy or stall the wait.
		const waitForBlockedBy = async (pid: number): Promise<number> => {
			for (let i = 0; i < 500; i++) {
				const { rows } = await probe.query(
					`select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))`,
					[pid]
				);
				if (rows.length > 0) return rows[0].pid as number;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			throw new Error(`nothing waited on backend ${pid}`);
		};
		const holder = await pool.connect();
		const probe = await pool.connect();
		try {
			const build = runUserExport(db, exportId, gatedStore);
			await uploadStarted;
			// Holds the purge after it has dropped the export rows.
			await holder.query('begin');
			const holderPid = (await holder.query('select pg_backend_pid() as pid')).rows[0].pid;
			await holder.query('select id from sessions where user_id = $1 for update', [owner]);
			const purge = purgeAccount(db, owner, null);
			const purgePid = await waitForBlockedBy(holderPid);
			release();
			// The build's final update waits on the export row the purge deleted.
			await waitForBlockedBy(purgePid);
			await holder.query('commit');
			await purge;
			expect(await build).toMatchObject({ ok: false });
			const queued = await db.select().from(pendingObjectDeletions);
			expect(queued.map((row) => row.storageKey)).toContain(uploadedKey);
		} finally {
			await holder.query('rollback').catch(() => {});
			holder.release();
			probe.release();
		}
	});
});

describe('scheduleAccountDeletion and cancel', () => {
	it('deactivates, takes down editions, schedules, and can be cancelled', async () => {
		const userId = await makeUser('go@example.com');
		await seedFullAccount(userId);

		const token = await sentToken(db, await scheduleAccountDeletion(db, userId));
		const [scheduled] = await db.select().from(users).where(eq(users.id, userId));
		expect(scheduled.deletionScheduledAt).not.toBeNull();
		// The schedule itself blocks sign-in; the shared suspension column
		// stays free for admin use (regression: cancel used to lift it).
		expect(scheduled.suspendedAt).toBeNull();
		const live = await db.select().from(publications).where(eq(publications.ownerId, userId));
		expect(live.every((p) => p.removedAt !== null)).toBe(true);

		// A session opened while the deletion is pending dies at validation.
		const blocked = await createSession(db, userId);
		expect(await validateSession(db, blocked.token)).toBeNull();

		expect(await cancelAccountDeletion(db, token)).toBe(true);
		const [restored] = await db.select().from(users).where(eq(users.id, userId));
		expect(restored.deletionScheduledAt).toBeNull();
		expect(restored.suspendedAt).toBeNull();
		// The token is single-use.
		expect(await cancelAccountDeletion(db, token)).toBe(false);
	});

	it('is not scheduled when the cancel link cannot be made', async () => {
		const userId = await makeUser('stuck@example.com');
		await pool.query(
			`alter table auth_tokens add constraint no_cancel check (kind <> 'deletion_cancel') not valid`
		);
		try {
			await expect(scheduleAccountDeletion(db, userId)).rejects.toThrow();
		} finally {
			await pool.query('alter table auth_tokens drop constraint no_cancel');
		}
		const [user] = await db.select().from(users).where(eq(users.id, userId));
		expect(user.deletionScheduledAt).toBeNull();
	});

	it('cancelling a deletion never lifts an admin-imposed suspension', async () => {
		const userId = await makeUser('abuser@example.com');
		const token = await sentToken(db, await scheduleAccountDeletion(db, userId));
		expect(await setUserSuspended(db, userId, true)).toBe(true);

		expect(await cancelAccountDeletion(db, token)).toBe(true);
		const [after] = await db.select().from(users).where(eq(users.id, userId));
		expect(after.deletionScheduledAt).toBeNull();
		expect(after.suspendedAt).not.toBeNull();
	});

	it('adminCancelDeletion clears the schedule and nothing else', async () => {
		const userId = await makeUser('rescued@example.com');
		await scheduleAccountDeletion(db, userId);
		await setUserSuspended(db, userId, true);

		expect(await adminCancelDeletion(db, userId)).toBe(true);
		const [after] = await db.select().from(users).where(eq(users.id, userId));
		expect(after.deletionScheduledAt).toBeNull();
		expect(after.suspendedAt).not.toBeNull();
		// Nothing scheduled: nothing to cancel.
		expect(await adminCancelDeletion(db, userId)).toBe(false);
	});
});

describe('listAccountsDueForPurge', () => {
	it('returns only accounts past their grace window', async () => {
		const due = await makeUser('due@example.com');
		const waiting = await makeUser('waiting@example.com');
		await db
			.update(users)
			.set({ deletionScheduledAt: sql`now() - interval '1 hour'` })
			.where(eq(users.id, due));
		await db
			.update(users)
			.set({ deletionScheduledAt: sql`now() + interval '3 days'` })
			.where(eq(users.id, waiting));
		expect(await listAccountsDueForPurge(db)).toEqual([due]);
	});
});
