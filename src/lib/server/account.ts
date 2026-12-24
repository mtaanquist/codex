import { and, desc, eq, isNull, lt, ne, sql } from 'drizzle-orm';
import type { Database } from './auth';
import { sessions, users } from './db/schema';
import { hashPassword, isPasswordSet, verifyPassword } from './password';
import { consumeToken, peekToken, reserveToken, revokeTokens } from './tokens';
import { isUniqueViolation } from './db-errors.ts';
import { EMAIL_RE } from './signup.ts';
import { MAX_DISPLAY_NAME } from './validation.ts';
import { endTotpChallenge } from './two-factor';
import { revokeAllGrants } from './mcp/oauth.ts';
import type { Role } from '#lib/roles';
import { MIN_PASSWORD } from '#lib/password';
import { normaliseLanguage } from '#lib/writing-languages';

const EMAIL_CHANGE_TTL_MINUTES = 60 * 24;

export type AccountResult = { ok: true } | { ok: false; reason: string };

// Re-confirms the account password for a sensitive action. Security-relevant
// mutations (change password/email, delete, and turning two-factor off or
// rotating its recovery codes) require it, or a fresh sign-in with the outside
// provider (see reauth.ts), so a bare session is not enough. False for an
// account with no password.
export async function verifyAccountPassword(
	db: Database,
	userId: string,
	password: string
): Promise<boolean> {
	const [user] = await db
		.select({ passwordHash: users.passwordHash })
		.from(users)
		.where(eq(users.id, userId));
	return Boolean(user) && (await verifyPassword(user.passwordHash, password));
}

const MAX_PEN_NAME = 120;

// Saves the always-editable identity fields: the required display name and the
// optional pen name (the name stories are published under when it differs).
export async function saveIdentity(
	db: Database,
	userId: string,
	input: { displayName: string; penName: string; nativeLanguage?: string }
): Promise<AccountResult> {
	// Capped like the pen name: the display name renders on every page that
	// shows the author, so an unbounded value should not reach the database.
	const name = input.displayName.trim().slice(0, MAX_DISPLAY_NAME);
	if (!name) return { ok: false, reason: 'Enter a display name.' };
	const pen = input.penName.trim().slice(0, MAX_PEN_NAME);
	// Left out, the native language stays as it is.
	const native = input.nativeLanguage === undefined ? undefined : input.nativeLanguage.trim();
	const nativeLanguage = native === undefined ? undefined : normaliseLanguage(native);
	if (native && !nativeLanguage) return { ok: false, reason: 'Pick a language from the list.' };
	await db
		.update(users)
		.set({
			displayName: name,
			penName: pen || null,
			...(nativeLanguage !== undefined ? { nativeLanguage } : {})
		})
		.where(eq(users.id, userId));
	return { ok: true };
}

// The publish-time pen-name choice: records the name the author picked when
// first going public (which may simply be their display name, making the
// fallback a decision rather than an accident), but never overwrites a pen
// name already set.
export async function setPenNameIfUnset(
	db: Database,
	userId: string,
	rawPenName: string
): Promise<void> {
	const pen = rawPenName.trim().slice(0, MAX_PEN_NAME);
	if (!pen) return;
	await db
		.update(users)
		.set({ penName: pen })
		.where(and(eq(users.id, userId), isNull(users.penName)));
}

export type ProfileLink = { label: string; url: string };

const MAX_LINKS = 8;
const MAX_LINK_LABEL = 60;
const MAX_LINK_URL = 200;

// Normalises the links posted from the profile form (a JSON array, or the
// parsed value). Drops rows with no address, trims and caps lengths, and keeps
// at most a handful. Rendering decides which addresses become live anchors, so
// no scheme check is needed here.
export function parseLinks(raw: unknown): ProfileLink[] {
	let value = raw;
	if (typeof raw === 'string') {
		try {
			value = JSON.parse(raw);
		} catch {
			return [];
		}
	}
	if (!Array.isArray(value)) return [];
	const links: ProfileLink[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		if (!item || typeof item !== 'object') continue;
		const url = String((item as Record<string, unknown>).url ?? '')
			.trim()
			.slice(0, MAX_LINK_URL);
		// Drop blanks and duplicate addresses; the public page keys on the URL.
		if (!url || seen.has(url)) continue;
		seen.add(url);
		const label = String((item as Record<string, unknown>).label ?? '')
			.trim()
			.slice(0, MAX_LINK_LABEL);
		links.push({ label, url });
		if (links.length >= MAX_LINKS) break;
	}
	return links;
}

const HANDLE_RE = /^[a-z0-9][a-z0-9-]{2,29}$/;

// Saves the public-page fields: the bio, external links, commissions state,
// and whether the @handle page is listed publicly. All are stored verbatim;
// the bio and commissions line collapse to null when blank.
export async function saveProfile(
	db: Database,
	userId: string,
	input: {
		bioMd: string;
		profilePublic: boolean;
		links: ProfileLink[];
		commissionsOpen: boolean;
		commissionsMd: string;
	}
): Promise<AccountResult> {
	const bio = input.bioMd.trim();
	const commissions = input.commissionsMd.trim();
	await db
		.update(users)
		.set({
			bioMd: bio || null,
			profilePublic: input.profilePublic,
			links: input.links,
			commissionsOpen: input.commissionsOpen,
			commissionsMd: commissions || null
		})
		.where(eq(users.id, userId));
	return { ok: true };
}

// Claims a public handle. A handle is claimed once and never changed:
// publications carry a denormalised copy and the reader matches on it alone, so
// freeing a handle would serve someone's editions under another name. The
// IS NULL guard makes it write-once.
export async function claimHandle(
	db: Database,
	userId: string,
	rawHandle: string
): Promise<AccountResult> {
	const handle = rawHandle.trim().toLowerCase();
	if (!HANDLE_RE.test(handle)) {
		return { ok: false, reason: 'Handles are 3-30 characters: letters, numbers, and dashes.' };
	}
	try {
		const claimed = await db
			.update(users)
			.set({ handle })
			.where(and(eq(users.id, userId), isNull(users.handle)))
			.returning({ id: users.id });
		if (claimed.length === 0) {
			return { ok: false, reason: 'You already have a handle; it cannot be changed.' };
		}
	} catch (error) {
		if (isUniqueViolation(error)) {
			return { ok: false, reason: 'That handle is taken.' };
		}
		throw error;
	}
	return { ok: true };
}

// Admins grant publishing to other accounts; they can also turn it on for
// their own account here, rather than needing a second admin to do it. A
// regular user still has to be granted publishing by an admin.
export async function enableOwnPublishing(
	db: Database,
	user: { id: string; role: Role }
): Promise<AccountResult> {
	if (user.role !== 'admin') {
		return { ok: false, reason: 'Only an admin can enable publishing.' };
	}
	await db.update(users).set({ publicArchiveEnabled: true }).where(eq(users.id, user.id));
	return { ok: true };
}

// Verifies the current password before setting a new one (see
// setAccountPassword for what a new password ends).
export async function changePassword(
	db: Database,
	userId: string,
	currentSessionId: string,
	currentPassword: string,
	newPassword: string
): Promise<AccountResult> {
	if (newPassword.length < MIN_PASSWORD) {
		return { ok: false, reason: `Use a password of at least ${MIN_PASSWORD} characters.` };
	}
	if (!(await verifyAccountPassword(db, userId, currentPassword))) {
		return { ok: false, reason: 'That is not your current password.' };
	}
	return await setAccountPassword(db, userId, currentSessionId, newPassword);
}

// Sets the password, or a first one for an account that has none. Checks
// nothing about who is asking: the caller must already have confirmed it (the
// current password, or a fresh sign-in with the outside provider). Ends every
// other session and outside access (see endOtherAccess), so a device that still
// held the old password is signed out; the caller's own session is kept so they
// are not logged out mid-change.
export async function setAccountPassword(
	db: Database,
	userId: string,
	currentSessionId: string,
	newPassword: string
): Promise<AccountResult> {
	if (newPassword.length < MIN_PASSWORD) {
		return { ok: false, reason: `Use a password of at least ${MIN_PASSWORD} characters.` };
	}
	const passwordHash = await hashPassword(newPassword);
	await db.transaction((tx) => storePassword(tx, userId, passwordHash, currentSessionId));
	return { ok: true };
}

// Stores a new password hash and ends what it replaces: any in-flight email
// change (if it was wanted, requesting it again costs one form; after a reset
// it was possibly started by whoever the owner is recovering from), every
// outstanding reset link, so one issued before cannot take the account over
// afterwards, any sign-in at the two-factor step, and the access endOtherAccess ends. Call it inside the change's
// transaction.
export async function storePassword(
	tx: Database,
	userId: string,
	passwordHash: string,
	keepSessionId: string | null
): Promise<void> {
	await tx.update(users).set({ passwordHash, pendingEmail: null }).where(eq(users.id, userId));
	await revokeTokens(tx, userId, 'email_change');
	await revokeTokens(tx, userId, 'password_reset');
	// A provider link waiting to be connected was confirmed with the old password.
	await revokeTokens(tx, userId, 'oidc_link');
	// A sign-in waiting for its two-factor code passed the old password.
	await endTotpChallenge(tx, userId);
	await endOtherAccess(tx, userId, keepSessionId);
}

// What a change to how the account signs in ends (a new password, a
// disconnected provider, a removed passkey): every session but `keepSessionId`
// (all of them when null), sign-in links, and outside apps and personal access
// tokens, which each have to be connected or made again. Whoever held the old
// way in is then out everywhere. Call it inside the change's transaction.
export async function endOtherAccess(
	tx: Database,
	userId: string,
	keepSessionId: string | null
): Promise<void> {
	// A sign-in link still in an inbox would open a new session afterwards.
	await revokeTokens(tx, userId, 'sign_in');
	await revokeAllGrants(tx, userId);
	await tx
		.update(sessions)
		.set({ revokedAt: sql`now()` })
		.where(
			and(
				eq(sessions.userId, userId),
				keepSessionId === null ? undefined : ne(sessions.id, keepSessionId),
				isNull(sessions.revokedAt)
			)
		);
}

// Whether the account has a password at all. One made through an outside
// sign-in provider has none until it sets one.
export async function accountHasPassword(db: Database, userId: string): Promise<boolean> {
	const [user] = await db
		.select({ passwordHash: users.passwordHash })
		.from(users)
		.where(eq(users.id, userId));
	return isPasswordSet(user?.passwordHash ?? null);
}

export type EmailChangeResult =
	{ ok: true; tokenId: string; newEmail: string } | { ok: false; reason: string };

// Begins an email change after checking the password (see startEmailChange).
export async function requestEmailChange(
	db: Database,
	userId: string,
	currentPassword: string,
	newEmail: string
): Promise<EmailChangeResult> {
	if (!EMAIL_RE.test(newEmail.trim().toLowerCase())) {
		return { ok: false, reason: 'Enter a valid email address.' };
	}
	if (!(await verifyAccountPassword(db, userId, currentPassword))) {
		return { ok: false, reason: 'That is not your current password.' };
	}
	return await startEmailChange(db, userId, newEmail);
}

// Begins an email change: checks the address is valid and new, records it as
// pending, and returns a token id for the link sent to the new address. The
// live email does not change until the link is confirmed. Checks nothing about
// who is asking: the caller must already have confirmed it.
export async function startEmailChange(
	db: Database,
	userId: string,
	newEmail: string
): Promise<EmailChangeResult> {
	const email = newEmail.trim().toLowerCase();
	if (!EMAIL_RE.test(email)) return { ok: false, reason: 'Enter a valid email address.' };

	const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
	if (!user) return { ok: false, reason: 'That account no longer exists.' };
	if (email === user.email) {
		return { ok: false, reason: 'That is already your email address.' };
	}

	// Do not reveal whether the address already belongs to another account: a
	// distinct "already in use" message turns this into an enumeration oracle.
	// A taken address simply fails at confirmation time (confirmEmailChange
	// catches the unique violation), keeping signup, reset, and change quiet.

	// Revoke any earlier pending change before issuing the new one, so an older
	// link cannot later confirm whatever address is pending at that moment.
	const tokenId = await db.transaction(async (tx) => {
		await lockAccount(tx, userId);
		await revokeTokens(tx, userId, 'email_change');
		await tx.update(users).set({ pendingEmail: email }).where(eq(users.id, userId));
		return reserveToken(tx, userId, 'email_change', EMAIL_CHANGE_TTL_MINUTES);
	});
	return { ok: true, tokenId, newEmail: email };
}

// Taken before an account's tokens, as every change to it does: in one order, two
// at once wait instead of deadlocking, and an email change's link only ever
// confirms the address it was made for.
export async function lockAccount(tx: Database, userId: string): Promise<void> {
	await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update');
}

// Confirms an email change: swaps the pending address in as the live, verified
// email. Idempotent if the pending address was cleared; reports a collision if
// the address was taken in the meantime.
export async function confirmEmailChange(db: Database, token: string): Promise<AccountResult> {
	return await db.transaction(async (tx): Promise<AccountResult> => {
		// The account is locked before the link is spent: a change that superseded
		// this link has then either revoked it or not begun.
		const holder = await peekToken(tx, 'email_change', token);
		if (holder) await lockAccount(tx, holder);
		const userId = await consumeToken(tx, 'email_change', token);
		if (!userId) {
			return {
				ok: false,
				reason:
					'This confirmation link is not valid or has expired. If you got more than one email, use the newest one.'
			};
		}
		const [user] = await tx
			.select({ pendingEmail: users.pendingEmail })
			.from(users)
			.where(eq(users.id, userId));
		if (!user?.pendingEmail) return { ok: true };
		const pendingEmail = user.pendingEmail;
		try {
			// A savepoint, so a taken address still spends the link.
			await tx.transaction((sp) =>
				sp
					.update(users)
					.set({ email: pendingEmail, pendingEmail: null, emailVerifiedAt: sql`now()` })
					.where(eq(users.id, userId))
			);
		} catch (err) {
			if (!isUniqueViolation(err)) throw err;
			await tx.update(users).set({ pendingEmail: null }).where(eq(users.id, userId));
			return { ok: false, reason: 'That email address is no longer available.' };
		}
		// Links mailed to the old address must not open the account once it
		// has moved away from that inbox.
		await revokeTokens(tx, userId, 'sign_in');
		await revokeTokens(tx, userId, 'password_reset');
		return { ok: true };
	});
}

export type ActiveSession = {
	id: string;
	createdAt: Date;
	lastSeenAt: Date;
	userAgent: string | null;
	current: boolean;
};

export async function listSessions(
	db: Database,
	userId: string,
	currentSessionId: string
): Promise<ActiveSession[]> {
	const rows = await db
		.select({
			id: sessions.id,
			createdAt: sessions.createdAt,
			lastSeenAt: sessions.lastSeenAt,
			userAgent: sessions.userAgent
		})
		.from(sessions)
		.where(
			and(
				eq(sessions.userId, userId),
				isNull(sessions.revokedAt),
				sql`${sessions.expiresAt} > now()`
			)
		)
		.orderBy(desc(sessions.lastSeenAt));
	return rows.map((row) => ({ ...row, current: row.id === currentSessionId }));
}

// Revokes one of the user's own sessions. Scoped to the user so a guessed id
// from another account cannot be revoked.
export async function revokeOwnSession(
	db: Database,
	userId: string,
	sessionId: string
): Promise<boolean> {
	const [row] = await db
		.update(sessions)
		.set({ revokedAt: sql`now()` })
		.where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId), isNull(sessions.revokedAt)))
		.returning({ id: sessions.id });
	return Boolean(row);
}

// Signs the account out of every browser, as signing out on each one would.
// Outside apps and personal access tokens are left alone. createdBefore: only
// the sessions made before that time. Returns how many live sessions it
// ended.
export async function revokeAllSessions(
	db: Database,
	userId: string,
	createdBefore?: Date
): Promise<number> {
	const rows = await db
		.update(sessions)
		.set({ revokedAt: sql`now()` })
		.where(
			and(
				eq(sessions.userId, userId),
				isNull(sessions.revokedAt),
				sql`${sessions.expiresAt} > now()`,
				createdBefore ? lt(sessions.createdAt, createdBefore) : undefined
			)
		)
		.returning({ id: sessions.id });
	return rows.length;
}

// "Sign out everywhere else": revokes all of the user's sessions but the one
// they are using now.
export async function revokeOtherSessions(
	db: Database,
	userId: string,
	currentSessionId: string
): Promise<void> {
	await db
		.update(sessions)
		.set({ revokedAt: sql`now()` })
		.where(
			and(
				eq(sessions.userId, userId),
				ne(sessions.id, currentSessionId),
				isNull(sessions.revokedAt)
			)
		);
	// A sign-in link still in an inbox would open a new session afterwards.
	await revokeTokens(db, userId, 'sign_in');
}
