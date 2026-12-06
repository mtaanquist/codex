import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { Database } from '../../src/lib/server/auth';
import { createSession } from '../../src/lib/server/auth';
import { apiTokens, oauthClients, oauthGrants, sessions } from '../../src/lib/server/db/schema';

// For checking what a change to how an account signs in ends: two sessions,
// a connected app and a personal access token, made straight in the tables.
export async function giveAccess(db: Database, userId: string) {
	const current = await createSession(db, userId);
	const other = await createSession(db, userId);
	const [client] = await db
		.insert(oauthClients)
		.values({
			clientId: `personal:${randomUUID()}`,
			kind: 'personal',
			clientName: 'Night Script',
			host: 'personal',
			redirectUris: []
		})
		.returning({ id: oauthClients.id });
	const [grant] = await db
		.insert(oauthGrants)
		.values({ userId, clientId: client.id, permissions: ['read'] })
		.returning({ id: oauthGrants.id });
	await db.insert(apiTokens).values({
		userId,
		grantId: grant.id,
		kind: 'personal',
		tokenHash: randomUUID(),
		familyId: randomUUID(),
		expiresAt: new Date(Date.now() + 86_400_000)
	});
	return { currentSessionId: current.id, otherSessionId: other.id };
}

// The account's sessions, grants and tokens that are still live.
export async function liveAccess(db: Database, userId: string) {
	const liveSessions = await db
		.select({ id: sessions.id })
		.from(sessions)
		.where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
	const grants = await db
		.select({ id: oauthGrants.id })
		.from(oauthGrants)
		.where(and(eq(oauthGrants.userId, userId), isNull(oauthGrants.revokedAt)));
	const tokens = await db
		.select({ id: apiTokens.id })
		.from(apiTokens)
		.where(and(eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)));
	return {
		sessions: liveSessions.map((row) => row.id),
		grants: grants.length,
		tokens: tokens.length
	};
}
