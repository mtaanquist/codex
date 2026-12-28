import { eq, sql } from 'drizzle-orm';
import { createSession, type Database } from './auth.ts';
import { users } from './db/schema.ts';

// The desktop app's own library: one writer on their own machine, with no
// sign-in page, email, admin or public pages. The desktop app sets
// LOCAL_LIBRARY and signs its window in itself; a server never sets it.
export function isLocalLibrary(): boolean {
	return process.env.LOCAL_LIBRARY === '1';
}

// What a local library has no use for: accounts and how to get into one,
// running a site, public pages, invited reviewers, and apps that ask for
// access through a browser that is not signed in here.
const NOT_LOCAL = [
	'/login',
	'/logout',
	'/signup',
	'/verify-email',
	'/forgot-password',
	'/reset-password',
	'/confirm-email-change',
	'/cancel-deletion',
	'/admin',
	'/browse',
	'/review',
	'/review-email-opt-out',
	'/oauth',
	'/.well-known',
	'/api/passkeys'
];

export function notLocal(pathname: string, method: string): boolean {
	return (
		pathname.startsWith('/@') ||
		NOT_LOCAL.some((path) => pathname === path || pathname.startsWith(`${path}/`)) ||
		// The section shows only the export there, whose requests go elsewhere.
		// Its forms change how to sign in, end sessions, or delete the account.
		(pathname === '/account/security' && method !== 'GET' && method !== 'HEAD')
	);
}

const WRITER_EMAIL = 'writer@localhost';

/** The library's one writer, made the first time, signed in: the session token. */
export async function openLocalSession(db: Database, displayName: string): Promise<string> {
	await db
		.insert(users)
		.values({
			email: WRITER_EMAIL,
			displayName: displayName.trim() || 'Writer',
			role: 'user',
			emailVerifiedAt: sql`now()`,
			approvedAt: sql`now()`
		})
		.onConflictDoNothing();
	const [writer] = await db
		.select({ id: users.id })
		.from(users)
		.where(eq(users.email, WRITER_EMAIL));
	return (await createSession(db, writer.id, { userAgent: 'Codex desktop' })).token;
}
