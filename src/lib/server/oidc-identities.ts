// Accounts and the provider's identities: signing in with one, creating an
// account for one, connecting and removing them, and the pending link that
// asks for the account's own sign-in first.
import { and, desc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { endOtherAccess } from './account.ts';
import { gateAccount, type CredentialResult, type Database } from './auth.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
import { isUniqueViolation } from './db-errors.ts';
import { authTokens, userIdentities, users } from './db/schema.ts';
import { identityRemoval, isConfiguredIssuer, lockSignInMethods } from './sign-in-methods.ts';
import { rateLimit } from './rate-limit.ts';
import { DUMMY_HASH, verifyPassword } from './password.ts';
import { EMAIL_RE } from './signup.ts';
import { hashToken, issueToken, revokeTokens } from './tokens.ts';
import {
	checkSignInCode,
	isTotpEnabled,
	isTotpLocked,
	TOTP_CODE_LIMIT,
	TOTP_CODE_WINDOW_MS
} from './two-factor.ts';
import { MAX_DISPLAY_NAME } from './validation.ts';
import type { SignupMode } from '../signup-mode.ts';
import type { OidcClaims } from './oidc.ts';
import { oidcSettings, type OidcSettings } from './oidc-settings.ts';

// ---------- Identities ----------

export type IdentitySignIn = CredentialResult | { status: 'unknown' };

// The account connected to this provider identity, through the same gates as
// a password sign-in. 'unknown' when no account is connected to it.
export async function signInWithIdentity(
	db: Database,
	issuer: string,
	subject: string
): Promise<IdentitySignIn> {
	const [row] = await db
		.select({ identityId: userIdentities.id, user: users })
		.from(userIdentities)
		.innerJoin(users, eq(userIdentities.userId, users.id))
		.where(and(eq(userIdentities.issuer, issuer), eq(userIdentities.subject, subject)));
	if (!row) return { status: 'unknown' };
	const result = gateAccount(row.user);
	if (result.status === 'ok') {
		await db
			.update(userIdentities)
			.set({ lastUsedAt: sql`now()` })
			.where(eq(userIdentities.id, row.identityId));
	}
	return result;
}

// The display name for a new account: the provider's name, else its user
// name, else the part of the email before the @.
export function provisionedDisplayName(claims: OidcClaims): string {
	const candidates = [claims.name, claims.preferredUsername, claims.email?.split('@')[0]];
	for (const candidate of candidates) {
		const name = candidate?.trim().slice(0, MAX_DISPLAY_NAME).trim();
		if (name) return name;
	}
	return 'New writer';
}

export type ProvisionResult =
	// A new account and its identity. approved: it skipped the approval queue.
	| { status: 'created'; userId: string; email: string; displayName: string; approved: boolean }
	// The signup mode takes no accounts without an invite code, or none at all.
	| { status: 'invite_only' }
	| { status: 'closed' }
	// The provider sent no usable email address.
	| { status: 'no_email' }
	// The provider has not checked that the address is the person's.
	| { status: 'email_unverified' }
	// Another account already uses that email. Nothing was made or linked.
	| { status: 'email_taken' }
	// A callback running at the same moment connected this identity first.
	| { status: 'exists' };

// A new account for a provider identity no account is connected to, following
// the signup mode the way the sign-up form does: open creates it approved,
// approval creates it waiting for an admin, invite and closed refuse (there is
// no way to give an invite code on this path). There is no password. Only an
// email the provider says it checked (email_verified) makes an account:
// otherwise someone could claim another person's address at the provider and
// hold an account the owner later takes up, still signed in to it through
// their own provider account. An email that already has an account is never
// linked to it.
export async function provisionIdentity(
	db: Database,
	claims: OidcClaims,
	mode: SignupMode
): Promise<ProvisionResult> {
	if (mode === 'none') return { status: 'closed' };
	if (mode === 'invite') return { status: 'invite_only' };
	const email = providerEmail(claims.email);
	if (email === null) return { status: 'no_email' };
	if (!claims.emailVerified) return { status: 'email_unverified' };
	const displayName = provisionedDisplayName(claims);
	const approved = mode === 'open';
	try {
		// One transaction, so an account never exists without the identity that
		// signs in to it.
		const userId = await db.transaction(async (tx) => {
			const [user] = await tx
				.insert(users)
				.values({
					email,
					displayName,
					passwordHash: null,
					role: 'user',
					emailVerifiedAt: sql`now()`,
					approvedAt: approved ? sql`now()` : null
				})
				.returning({ id: users.id });
			await tx.insert(userIdentities).values({
				userId: user.id,
				issuer: claims.issuer,
				subject: claims.subject,
				email,
				lastUsedAt: sql`now()`
			});
			return user.id;
		});
		return { status: 'created', userId, email, displayName, approved };
	} catch (err) {
		if (!isUniqueViolation(err)) throw err;
		// Two callbacks for the same new identity: the second waits on the
		// first's row and fails once it commits. Tell that apart from an email
		// some other account holds.
		const [existing] = await db
			.select({ id: userIdentities.id })
			.from(userIdentities)
			.where(
				and(eq(userIdentities.issuer, claims.issuer), eq(userIdentities.subject, claims.subject))
			);
		return existing ? { status: 'exists' } : { status: 'email_taken' };
	}
}

// Whether this provider identity is connected to this account.
export async function identityBelongsTo(
	db: Database,
	userId: string,
	issuer: string,
	subject: string
): Promise<boolean> {
	const [row] = await db
		.select({ id: userIdentities.id })
		.from(userIdentities)
		.where(
			and(
				eq(userIdentities.userId, userId),
				eq(userIdentities.issuer, issuer),
				eq(userIdentities.subject, subject)
			)
		);
	if (!row) return false;
	await db
		.update(userIdentities)
		.set({ lastUsedAt: sql`now()` })
		.where(eq(userIdentities.id, row.id));
	return true;
}

// The provider identities of an account at the configured provider, for the
// account page. Null when OIDC is not set up.
export async function accountProvider(
	db: Database,
	userId: string,
	settings: OidcSettings | null = oidcSettings()
): Promise<{ name: string; connected: boolean } | null> {
	if (!settings) return null;
	const rows = await db
		.select({ issuer: userIdentities.issuer })
		.from(userIdentities)
		.where(eq(userIdentities.userId, userId));
	return {
		name: settings.name,
		connected: rows.some((row) => isConfiguredIssuer(row.issuer, settings))
	};
}

// ---------- Connecting an identity to an account ----------

export type LinkResult =
	| { ok: true; identityId: string }
	// The identity already belongs to another account.
	| { ok: false; reason: 'taken' }
	// This account already has an identity from this provider.
	| { ok: false; reason: 'already_linked' };

// Whether the account already has an identity from this issuer.
export async function hasIdentityFor(db: Database, userId: string, issuer: string) {
	const [row] = await db
		.select({ id: userIdentities.id })
		.from(userIdentities)
		.where(and(eq(userIdentities.userId, userId), eq(userIdentities.issuer, issuer)));
	return Boolean(row);
}

// Why this identity cannot be connected to this account, or null when it
// can: it belongs to an account already, or the account has one from this
// issuer.
async function identityClash(
	db: Database,
	userId: string,
	claims: Pick<OidcClaims, 'issuer' | 'subject'>
): Promise<'taken' | 'already_linked' | null> {
	const [owner] = await db
		.select({ userId: userIdentities.userId })
		.from(userIdentities)
		.where(
			and(eq(userIdentities.issuer, claims.issuer), eq(userIdentities.subject, claims.subject))
		);
	if (owner) return owner.userId === userId ? 'already_linked' : 'taken';
	if (await hasIdentityFor(db, userId, claims.issuer)) return 'already_linked';
	return null;
}

// Stores the identity for the account. The two unique indexes settle a race;
// the checks before the insert only pick the reason. Never says which account
// holds a taken identity.
export async function linkIdentity(
	db: Database,
	userId: string,
	claims: Pick<OidcClaims, 'issuer' | 'subject' | 'email'>
): Promise<LinkResult> {
	const clash = await identityClash(db, userId, claims);
	if (clash) return { ok: false, reason: clash };
	try {
		const [row] = await db
			.insert(userIdentities)
			.values({
				userId,
				issuer: claims.issuer,
				subject: claims.subject,
				email: providerEmail(claims.email)
			})
			.returning({ id: userIdentities.id });
		return { ok: true, identityId: row.id };
	} catch (err) {
		if (isUniqueViolation(err, 'user_identities_issuer_subject_idx')) {
			return { ok: false, reason: 'taken' };
		}
		if (isUniqueViolation(err, 'user_identities_user_issuer_idx')) {
			return { ok: false, reason: 'already_linked' };
		}
		throw err;
	}
}

// ---------- Connecting by a verified email (OIDC_LINK_BY_EMAIL) ----------

// Why an account never takes a provider identity by a matching email and its
// owner connects the provider by hand from Account > Security instead. A
// provider sign-in skips Codex two-factor, so an account that turned it on
// keeps it; an admin account is the one most worth taking over through a
// provider that gets an address wrong. The one place this rule lives.
async function emailLinkExclusion(
	db: Database,
	user: Pick<typeof users.$inferSelect, 'id' | 'role'>
): Promise<'admin' | 'two_factor' | null> {
	if (user.role === 'admin') return 'admin';
	if (await isTotpEnabled(db, user.id)) return 'two_factor';
	return null;
}

export type EmailLinkResult =
	| { status: 'linked'; userId: string; email: string; identityId: string }
	// Nothing was linked. Only a reason with an account behind it names it.
	| { status: 'skipped'; reason: 'no_email' | 'email_unverified' | 'non_ascii' | 'no_account' }
	| {
			status: 'skipped';
			userId: string;
			reason:
				| 'admin'
				| 'two_factor'
				| 'already_linked'
				| 'taken'
				| Exclude<CredentialResult['status'], 'ok'>;
	  };

// With OIDC_LINK_BY_EMAIL on, a provider identity no account is connected to
// is connected to the account whose email matches the one the provider says it
// checked (email_verified exactly true), when that account could sign in now,
// is not excluded (emailLinkExclusion) and has no identity from this provider
// yet. Never matched on a user name: preferred_username can change and is not
// unique (OpenID Connect Core 5.7). A claim with anything but ASCII in it is
// never matched, since lowercasing can turn such a character into an ASCII
// letter (the Kelvin sign becomes k). The account is checked and linked with
// its row locked. In the same transaction every other session, app grant and
// sign-in link ends, and any pending email change is dropped. (Connecting by
// hand from Account > Security ends none of these: the owner is signed in and
// confirmed who they are first.) That does not take back an account someone
// else registered under the address and an admin approved or confirmed
// without proof: its password and passkeys keep working. Only approving
// addresses known to be the person's prevents that (see SELF-HOSTING.md).
export async function linkByVerifiedEmail(
	db: Database,
	claims: Pick<OidcClaims, 'issuer' | 'subject' | 'email' | 'emailVerified'>
): Promise<EmailLinkResult> {
	const email = providerEmail(claims.email);
	if (email === null) return { status: 'skipped', reason: 'no_email' };
	if (claims.emailVerified !== true) return { status: 'skipped', reason: 'email_unverified' };
	if (!/^[\x20-\x7e]*$/.test(String(claims.email).trim())) {
		return { status: 'skipped', reason: 'non_ascii' };
	}
	try {
		return await db.transaction(async (tx): Promise<EmailLinkResult> => {
			const [user] = await tx.select().from(users).where(eq(users.email, email)).for('update');
			if (!user) return { status: 'skipped', reason: 'no_account' };
			const gate = gateAccount(user);
			if (gate.status !== 'ok') return { status: 'skipped', userId: user.id, reason: gate.status };
			// Before the exclusion, so an admin or two-factor account is never asked
			// to confirm a link that cannot be made.
			const clash = await identityClash(tx, user.id, claims);
			if (clash) return { status: 'skipped', userId: user.id, reason: clash };
			const excluded = await emailLinkExclusion(tx, user);
			if (excluded) return { status: 'skipped', userId: user.id, reason: excluded };
			const result = await linkIdentity(tx, user.id, claims);
			// Thrown so the transaction rolls back: a refused insert may have
			// aborted it.
			if (!result.ok) throw new EmailLinkRefused(user.id, result.reason);
			await endOtherAccess(tx, user.id, null);
			await revokeTokens(tx, user.id, 'email_change');
			await tx.update(users).set({ pendingEmail: null }).where(eq(users.id, user.id));
			return { status: 'linked', userId: user.id, email, identityId: result.identityId };
		});
	} catch (err) {
		if (err instanceof EmailLinkRefused) {
			return { status: 'skipped', userId: err.userId, reason: err.reason };
		}
		throw err;
	}
}

class EmailLinkRefused extends Error {
	constructor(
		readonly userId: string,
		readonly reason: 'taken' | 'already_linked'
	) {
		super(reason);
	}
}

// ---------- Confirming a link at the first sign-in ----------

// With OIDC_LINK_BY_EMAIL on, an account emailLinkExclusion keeps out of
// automatic linking can still be connected at its first provider sign-in:
// the callback leaves a pending link and asks for the account's Codex
// password, and its authenticator code too when two-factor is on. Only a POST
// with the right answers links, and signs in. The pending link is a sealed
// cookie naming a single-use oidc_link token in the database, which holds the
// count of wrong answers, so a replayed cookie cannot reset it.

export const OIDC_PENDING_LINK_COOKIE = 'oidc_pending_link';
export const OIDC_PENDING_LINK_PATH = '/login/oidc/link';
export const OIDC_PENDING_LINK_TTL_MS = 10 * 60 * 1000;
// Wrong answers one pending link takes before it is spent.
export const OIDC_LINK_ATTEMPT_LIMIT = 5;
const PENDING_LINK_KIND = 'oidc-pending-link';

export const OIDC_PENDING_LINK_COOKIE_OPTIONS = {
	path: OIDC_PENDING_LINK_PATH,
	httpOnly: true,
	sameSite: 'lax',
	maxAge: OIDC_PENDING_LINK_TTL_MS / 1000
} as const;

// What the confirm step asks for: the password, and with two-factor on the
// code as well.
export type LinkFactor = 'password' | 'password_totp';

export type PendingLink = {
	// The raw oidc_link token; only its hash is stored.
	token: string;
	userId: string;
	issuer: string;
	subject: string;
	// The account's email, as the provider's verified claim matched it.
	email: string;
	expiresAt: number;
};

// What an excluded account confirms a link with, or null for an account with
// no password (passkeys only, or made through a provider), which connects by
// hand from Account > Security.
export async function linkConfirmFactor(db: Database, userId: string): Promise<LinkFactor | null> {
	const [user] = await db
		.select({ passwordHash: users.passwordHash })
		.from(users)
		.where(eq(users.id, userId));
	if (!user?.passwordHash) return null;
	return (await isTotpEnabled(db, userId)) ? 'password_totp' : 'password';
}

// A new pending link for the account, replacing any earlier one, as the
// sealed cookie value.
export async function startPendingLink(
	db: Database,
	link: Omit<PendingLink, 'token' | 'expiresAt'>,
	now = Date.now()
): Promise<string> {
	await revokeTokens(db, link.userId, 'oidc_link');
	const token = await issueToken(db, link.userId, 'oidc_link', OIDC_PENDING_LINK_TTL_MS / 60_000);
	return encryptSecret(
		JSON.stringify({
			k: PENDING_LINK_KIND,
			...link,
			token,
			expiresAt: now + OIDC_PENDING_LINK_TTL_MS
		})
	);
}

// The pending link in a cookie, or null when it is missing, tampered with,
// malformed, or past its ten minutes. Whether its token is still live is
// pendingLinkLive's question.
export function openPendingLink(sealed: string | undefined, now = Date.now()): PendingLink | null {
	if (!sealed) return null;
	let value: unknown;
	try {
		value = JSON.parse(decryptSecret(sealed));
	} catch {
		return null;
	}
	if (typeof value !== 'object' || value === null) return null;
	const v = value as Record<string, unknown>;
	if (v.k !== PENDING_LINK_KIND) return null;
	for (const key of ['token', 'userId', 'issuer', 'subject', 'email'] as const) {
		if (typeof v[key] !== 'string' || !v[key]) return null;
	}
	if (typeof v.expiresAt !== 'number' || !(now <= v.expiresAt)) return null;
	return {
		token: v.token as string,
		userId: v.userId as string,
		issuer: v.issuer as string,
		subject: v.subject as string,
		email: v.email as string,
		expiresAt: v.expiresAt
	};
}

function pendingTokenIs(pending: Pick<PendingLink, 'token' | 'userId'>) {
	return and(
		eq(authTokens.tokenHash, hashToken(pending.token)),
		eq(authTokens.kind, 'oidc_link'),
		eq(authTokens.userId, pending.userId),
		isNull(authTokens.consumedAt),
		gt(authTokens.expiresAt, sql`now()`)
	);
}

// Whether the pending link's token is unused, unexpired and not spent by
// wrong answers or a newer pending link.
export async function pendingLinkLive(
	db: Database,
	pending: Pick<PendingLink, 'token' | 'userId'>
): Promise<boolean> {
	const [row] = await db
		.select({ id: authTokens.id })
		.from(authTokens)
		.where(pendingTokenIs(pending));
	return Boolean(row);
}

// Whether the answers on the confirm step are right. The code is only tried
// once the password is right, so a wrong password spends no code. A right
// password with the account's code budget (totp:<user id>, shared with the
// code prompt) used up is 'code_limited', and with code entry locked is
// 'code_locked_out'; neither tries the code. A wrong code counts toward the
// lock like one at the code prompt; 'code_locked' is the one that set it and
// 'code_warned' the one that reached the owner warning.
export async function checkLinkAnswer(
	db: Database,
	userId: string,
	factor: LinkFactor,
	answer: { password: string; code: string }
): Promise<'right' | 'wrong' | 'code_limited' | 'code_locked' | 'code_warned' | 'code_locked_out'> {
	const [user] = await db
		.select({ passwordHash: users.passwordHash })
		.from(users)
		.where(eq(users.id, userId));
	if (!user?.passwordHash) {
		await verifyPassword(DUMMY_HASH, answer.password);
		return 'wrong';
	}
	if (!(await verifyPassword(user.passwordHash, answer.password))) return 'wrong';
	if (factor === 'password') return 'right';
	// Asked first, so a code refused for the lock does not spend the budget.
	if (await isTotpLocked(db, userId)) return 'code_locked_out';
	if (!rateLimit(`totp:${userId}`, TOTP_CODE_LIMIT, TOTP_CODE_WINDOW_MS).allowed) {
		return 'code_limited';
	}
	const result = await checkSignInCode(db, userId, answer.code);
	if (result.status === 'wrong') {
		return result.lockedNow ? 'code_locked' : result.warnNow ? 'code_warned' : 'wrong';
	}
	return result.status === 'right' ? 'right' : 'code_locked_out';
}

// Counts an answer against the pending link before it is checked, in one
// conditional update, so parallel posts cannot get more than
// OIDC_LINK_ATTEMPT_LIMIT answers checked between them. Returns the answer's
// number (1 to the limit), or null when the link is no longer live or every
// answer it allows is taken. A right answer spends the link in
// confirmPendingLink; the answer that reaches the limit spends it if wrong
// (spendPendingLink).
export async function claimLinkAttempt(
	db: Database,
	pending: Pick<PendingLink, 'token' | 'userId'>
): Promise<number | null> {
	const [row] = await db
		.update(authTokens)
		.set({ failedAttempts: sql`${authTokens.failedAttempts} + 1` })
		.where(and(pendingTokenIs(pending), lt(authTokens.failedAttempts, OIDC_LINK_ATTEMPT_LIMIT)))
		.returning({ attempts: authTokens.failedAttempts });
	return row?.attempts ?? null;
}

// Gives back an answer claimed but never checked.
export async function refundLinkAttempt(
	db: Database,
	pending: Pick<PendingLink, 'token' | 'userId'>
): Promise<void> {
	await db
		.update(authTokens)
		.set({ failedAttempts: sql`greatest(${authTokens.failedAttempts} - 1, 0)` })
		.where(pendingTokenIs(pending));
}

// Spends the pending link for good. False when it was already used or spent.
export async function spendPendingLink(
	db: Database,
	pending: Pick<PendingLink, 'token' | 'userId'>
): Promise<boolean> {
	const [row] = await db
		.update(authTokens)
		.set({ consumedAt: sql`now()` })
		.where(pendingTokenIs(pending))
		.returning({ id: authTokens.id });
	return Boolean(row);
}

export type ConfirmLinkResult =
	| LinkResult
	// The pending link was used, spent or replaced in the meantime.
	| { ok: false; reason: 'expired' }
	// The account's email, or what it confirms with, changed since the
	// provider sign-in or the answer was checked.
	| { ok: false; reason: 'changed' }
	| { ok: false; reason: Exclude<CredentialResult['status'], 'ok'> };

// Links the pending identity once the answers for `factor` checked out, with
// the account's row locked: only while the account still has the email the
// provider matched, could sign in now, and still confirms with `factor`. The
// token is spent in the same transaction, so a link is made once.
export async function confirmPendingLink(
	db: Database,
	pending: PendingLink,
	factor: LinkFactor
): Promise<ConfirmLinkResult> {
	try {
		return await db.transaction(async (tx): Promise<ConfirmLinkResult> => {
			const [user] = await tx
				.select()
				.from(users)
				.where(eq(users.id, pending.userId))
				.for('update');
			if (!user || user.email !== pending.email) return { ok: false, reason: 'changed' };
			const gate = gateAccount(user);
			if (gate.status !== 'ok') return { ok: false, reason: gate.status };
			if ((await linkConfirmFactor(tx, user.id)) !== factor) {
				return { ok: false, reason: 'changed' };
			}
			const [spent] = await tx
				.update(authTokens)
				.set({ consumedAt: sql`now()` })
				.where(pendingTokenIs(pending))
				.returning({ id: authTokens.id });
			if (!spent) return { ok: false, reason: 'expired' };
			const result = await linkIdentity(tx, user.id, pending);
			if (!result.ok) throw new EmailLinkRefused(user.id, result.reason);
			return result;
		});
	} catch (err) {
		if (err instanceof EmailLinkRefused) return { ok: false, reason: err.reason };
		throw err;
	}
}

// The longest email address there can be (RFC 5321).
const MAX_EMAIL_LENGTH = 254;

// A provider's email claim as it may be shown or stored: an address of at
// most 254 characters, trimmed and lowercased as sign-up does, or null. The
// claim is whatever the provider sent, so anything else is left out rather
// than put on a page.
export function providerEmail(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const email = value.trim().toLowerCase();
	return email.length <= MAX_EMAIL_LENGTH && EMAIL_RE.test(email) ? email : null;
}

// The account's identities, newest first, with each email passed through
// providerEmail (rows stored before that check may hold anything).
export async function listIdentities(db: Database, userId: string) {
	const rows = await db
		.select({
			id: userIdentities.id,
			issuer: userIdentities.issuer,
			email: userIdentities.email,
			createdAt: userIdentities.createdAt,
			lastUsedAt: userIdentities.lastUsedAt
		})
		.from(userIdentities)
		.where(eq(userIdentities.userId, userId))
		.orderBy(desc(userIdentities.createdAt));
	return rows.map((row) => ({ ...row, email: providerEmail(row.email) }));
}

// The name to show for an identity: the configured provider's name, or the
// issuer's host for one left over from a provider no longer configured.
export function identityProviderName(issuer: string, settings: OidcSettings | null): string {
	if (isConfiguredIssuer(issuer, settings)) return settings!.name;
	try {
		return new URL(issuer).host;
	} catch {
		return issuer;
	}
}

export type UnlinkResult =
	| { ok: true; issuer: string }
	| { ok: false; reason: 'not_found' | 'last_method' | 'needs_password' };

// Removes an identity from the account, but only while another way to sign in
// remains (a password, a passkey, or an identity at the configured provider),
// and never the last one at the configured provider of an account with no
// password (see identityRemoval). Checked with the account row locked (see
// lockSignInMethods), like every other removal of a way to sign in. Whoever
// signed in with the identity is signed out: every session but keepSessionId,
// and outside access too (see endOtherAccess).
export async function unlinkIdentity(
	db: Database,
	userId: string,
	identityId: string,
	keepSessionId: string | null,
	settings: OidcSettings | null = oidcSettings()
): Promise<UnlinkResult> {
	return await db.transaction(async (tx) => {
		const methods = await lockSignInMethods(tx, userId, settings);
		if (!methods || !methods.identities.some((row) => row.id === identityId)) {
			return { ok: false, reason: 'not_found' } as const;
		}
		const removal = identityRemoval(methods, identityId);
		if (removal !== 'ok') return { ok: false, reason: removal } as const;
		const [removed] = await tx
			.delete(userIdentities)
			.where(and(eq(userIdentities.id, identityId), eq(userIdentities.userId, userId)))
			.returning({ issuer: userIdentities.issuer });
		await endOtherAccess(tx, userId, keepSessionId);
		return { ok: true, issuer: removed.issuer } as const;
	});
}
