import { eq, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { reviewers, users } from './db/schema.ts';

// The name others see an author by, as authorName (author-name.ts) picks it:
// the pen name when set, so guests never learn the account's own name.
export const shownName = sql<string>`coalesce(nullif(trim(${users.penName}), ''), ${users.displayName})`;

export async function shownNameOf(db: Database, userId: string): Promise<string> {
	const [row] = await db.select({ name: shownName }).from(users).where(eq(users.id, userId));
	return row?.name ?? 'The author';
}

// The reviews an account joined copy the name they show, so they follow a new one.
export async function renameReviewer(db: Database, userId: string): Promise<void> {
	await db
		.update(reviewers)
		// In one statement, so two saves at once hardly ever leave the older name.
		.set({ displayName: sql`(select ${shownName} from ${users} where ${users.id} = ${userId})` })
		.where(eq(reviewers.userId, userId));
}
