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

// The account forms about signing in, ending sessions and deleting the account.
// Any account page answers them, so they are refused by name.
export const NOT_LOCAL_ACTIONS = [
	'startTotp',
	'confirmTotp',
	'cancelTotp',
	'disableTotp',
	'regenerateRecovery',
	'removePasskey',
	'startReauth',
	'connectOidc',
	'disconnectOidc',
	'changeEmail',
	'changePassword',
	'linkApp',
	'revokeSession',
	'revokeOthers',
	'deleteAccount'
];

export function notLocal({ pathname, searchParams }: URL): boolean {
	return (
		pathname.startsWith('/@') ||
		NOT_LOCAL.some((path) => pathname === path || pathname.startsWith(`${path}/`)) ||
		(pathname.startsWith('/account') &&
			NOT_LOCAL_ACTIONS.some((action) => searchParams.has(`/${action}`)))
	);
}

export const WRITER_EMAIL = 'writer@localhost';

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
	// One that ran out while the app is open would stop every save.
	const expiresAt = new Date(Date.now() + 100 * 365 * 86_400_000);
	return (await createSession(db, writer.id, { userAgent: 'Codex desktop', expiresAt })).token;
}
