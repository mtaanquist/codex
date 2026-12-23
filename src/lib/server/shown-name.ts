import { eq, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { users } from './db/schema.ts';

// The name others see an author by, as authorName (author-name.ts) picks it:
// the pen name when set, so guests never learn the account's own name.
export const shownName = sql<string>`coalesce(nullif(trim(${users.penName}), ''), ${users.displayName})`;

export async function shownNameOf(db: Database, userId: string): Promise<string> {
	const [row] = await db.select({ name: shownName }).from(users).where(eq(users.id, userId));
	return row?.name ?? 'The author';
}
