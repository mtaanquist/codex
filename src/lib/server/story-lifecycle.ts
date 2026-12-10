// Story trash. Deleting a story is a soft delete: it leaves every live read at
// once but sits restorable for the same window as a trashed universe, after
// which the worker purges it for good. A trashed story frees its slug for
// reuse; a restore that finds it taken comes back under a fresh one. Runs in
// the worker too.
import { and, eq, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { stories, universes } from './db/schema.ts';
import { untrash } from './slugs.ts';
import { BY_WRITER, recordActivityEvent } from './activity-events.ts';
import { holdCountQuota } from './quotas.ts';
import { purgeStory } from './story-delete.ts';
import { UNIVERSE_TRASH_DAYS } from './universe-lifecycle.ts';

export const STORY_TRASH_DAYS = UNIVERSE_TRASH_DAYS;

// The story if the user owns it, its universe is live, and it is live or, with
// deleted: true, in the trash.
async function ownedStoryRow(
	db: Database,
	userId: string,
	storyId: string,
	options: { deleted?: boolean } = {}
): Promise<{ id: string } | null> {
	const [row] = await db
		.select({ id: stories.id })
		.from(stories)
		.innerJoin(universes, eq(stories.universeId, universes.id))
		.where(
			and(
				eq(stories.id, storyId),
				eq(stories.ownerId, userId),
				isNull(universes.deletedAt),
				options.deleted ? isNotNull(stories.deletedAt) : isNull(stories.deletedAt)
			)
		);
	return row ?? null;
}

/** Moves a story to the trash. Nothing inside is touched. */
export async function trashStory(db: Database, userId: string, storyId: string): Promise<boolean> {
	const story = await ownedStoryRow(db, userId, storyId);
	if (!story) return false;
	await db.transaction(async (tx) => {
		await tx
			.update(stories)
			.set({ deletedAt: sql`now()` })
			.where(eq(stories.id, story.id));
		await recordActivityEvent(tx, {
			...BY_WRITER,
			action: 'trashed',
			itemKind: 'story',
			itemId: story.id
		});
	});
	return true;
}

/** Brings a trashed story back whole, under a fresh slug if its old one was
 * reused meanwhile. */
export async function restoreStory(
	db: Database,
	userId: string,
	storyId: string
): Promise<boolean> {
	return db.transaction(async (tx) => {
		// The universe row, shared, so a trash or restore of the universe
		// (which update it) takes turns with this, and the count below never
		// sees the universe live while it is going to the trash. The account row
		// comes first, shared too: the account and universe purges lock it
		// before anything else, then take this universe and story in orders of
		// their own, so whichever comes second waits at the start.
		await tx.execute(sql`select id from users where id = ${userId} for share`);
		await tx.execute(sql`
			select u.id from universes u join stories s on s.universe_id = u.id
			where s.id = ${storyId} and s.owner_id = ${userId}
			for share of u
		`);
		// A second restore of the same story waits here, then finds it live and
		// does nothing, rather than counting it against the limit.
		await tx.execute(
			sql`select id from stories where id = ${storyId} and owner_id = ${userId} for update`
		);
		const story = await ownedStoryRow(tx, userId, storyId, { deleted: true });
		if (!story) return false;
		await holdCountQuota(tx, userId, { stories: 1 }, 'restore');
		await untrash(tx, 'stories', story.id);
		await recordActivityEvent(tx, {
			...BY_WRITER,
			action: 'restored',
			itemKind: 'story',
			itemId: story.id
		});
		return true;
	});
}

export type TrashedStory = {
	id: string;
	title: string;
	universeName: string;
	deletedAt: Date;
	daysLeft: number;
};

/** The dashboard's deleted-stories block, newest deletion first. A story in a
 * trashed universe shows under its universe instead. */
export async function listTrashedStories(db: Database, userId: string): Promise<TrashedStory[]> {
	const rows = await db
		.select({
			id: stories.id,
			title: stories.title,
			universeName: universes.name,
			deletedAt: stories.deletedAt
		})
		.from(stories)
		.innerJoin(universes, eq(stories.universeId, universes.id))
		.where(
			and(eq(stories.ownerId, userId), isNotNull(stories.deletedAt), isNull(universes.deletedAt))
		)
		.orderBy(sql`${stories.deletedAt} desc`);
	return rows.map((row) => {
		const deletedAt = row.deletedAt as Date;
		const elapsed = Date.now() - deletedAt.getTime();
		const daysLeft = Math.max(0, STORY_TRASH_DAYS - Math.floor(elapsed / 86_400_000));
		return { id: row.id, title: row.title, universeName: row.universeName, deletedAt, daysLeft };
	});
}

/** Deletes a trashed story for good, right now. Owner-guarded. */
export async function destroyStory(
	db: Database,
	userId: string,
	storyId: string
): Promise<boolean> {
	const story = await ownedStoryRow(db, userId, storyId, { deleted: true });
	if (!story) return false;
	return purgeStory(db, story.id, { byWriter: true });
}

/** Stories whose trash window has elapsed and are due for the purge. */
export async function listStoriesDueForPurge(db: Database): Promise<string[]> {
	const rows = await db
		.select({ id: stories.id })
		.from(stories)
		.where(
			and(
				isNotNull(stories.deletedAt),
				lte(stories.deletedAt, sql`now() - make_interval(days => ${STORY_TRASH_DAYS})`)
			)
		);
	return rows.map((row) => row.id);
}
