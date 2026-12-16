import { sql } from 'drizzle-orm';
import type { Database } from './auth.ts';

// Write paths lock rows of several kinds in one order: a story's scenes, the story,
// entities, then chapters, each lowest id first (lock first; a plain UPDATE locks in plan
// order). Rows only updated are locked for no key update, so foreign-key checks pass.
// tests/integration/lock-order.test.ts checks the write paths against this.

/** Takes the transaction-scoped advisory lock named by parts joined with ':'
 * (scene:<id>, quota:<userId>, ...). Every such lock is taken here, so two
 * sites that mean one lock (autosave's revision lock and review anchoring)
 * cannot drift apart. */
export async function advisoryLock(
	tx: Pick<Database, 'execute'>,
	...parts: string[]
): Promise<void> {
	await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${parts.join(':')}))`);
}

/** Locks every scene row of the story, trashed ones too, then the story row,
 * which a story with no scenes yet still has. Adding, moving or renumbering
 * scenes holds the whole story, so two such changes take turns. The advisory
 * lock comes first so a caller that waited sees, and locks, a scene the one
 * before it added: a row inserted after the scene select started is not
 * locked by it. */
export async function lockStoryScenes(tx: Database, storyId: string): Promise<void> {
	await advisoryLock(tx, 'story-scenes', storyId);
	await tx.execute(sql`select id from scenes where story_id = ${storyId} order by id for update`);
	await tx.execute(sql`select id from stories where id = ${storyId} for no key update`);
}

/** Locks every chapter row of the story, before renumbering them. */
export async function lockStoryChapters(tx: Database, storyId: string): Promise<void> {
	await tx.execute(
		sql`select id from chapters where story_id = ${storyId} order by id for no key update`
	);
}
