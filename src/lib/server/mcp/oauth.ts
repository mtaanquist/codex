import { randomBytes, randomUUID } from 'node:crypto';
import { advisoryLock } from '../row-locks.ts';
import { and, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { apiTokens, oauthClients, oauthCodes, oauthGrants, sessions, users } from '../db/schema.ts';
import { isUuid } from '../../slug.ts';
import { hashToken } from '../tokens.ts';
import {
	BASE_PERMISSION,
	GRANTABLE_PERMISSIONS,
	parsePermissions,
	withUsableApply,
	type McpPermission
} from '../../mcp-access.ts';
import {
	ACCESS_TOKEN_TTL_MS,
	CODE_TTL_MS,
	LAST_USED_REFRESH_MS,
	MAX_PERSONAL_TOKEN_NAME,
	MAX_PERSONAL_TOKENS,
	PERSONAL_TOKEN_EXPIRY_DAYS,
	PERSONAL_TOKEN_HOST,
	REFRESH_REUSE_GRACE_MS,
	REFRESH_TOKEN_TTL_MS,
	REVOKED_CLIENT_RETENTION,
	SPENT_CODE_RETENTION,
	UNUSED_CLIENT_RETENTION
} from './constants.ts';
import type { OauthClient } from './clients.ts';
import { redirectHost, verifyPkce } from './rules.ts';

// The authorization server's state: codes, grants and tokens. Every function
// takes the database, so the integration tests run them against a real one.
//
// The rules that hold throughout:
// - A code or token is stored only as a hash and resolves to exactly one user.
// - Permissions live on the grant, not the token, so a change or a revoke
//   takes effect on the next request.
// - The account must be in good standing and have external access on, checked
//   every time a credential is used.

const ACCESS_PREFIX = 'cdx_at_';
const REFRESH_PREFIX = 'cdx_rt_';
const CODE_PREFIX = 'cdx_ac_';
const PERSONAL_PREFIX = 'cdx_pat_';

function newSecret(prefix: string): string {
	return prefix + randomBytes(32).toString('base64url');
}

// Issuing a credential and revoking every credential of an account must not
// overlap, or the one issued while the other runs survives it. Both take a
// lock on the user's row first: whoever issues takes it shared (`holdUser`),
// whoever revokes takes it for update (`lockUserForRevocation`; a code
// exchange is among these, since it may end the tokens of another address), so a
// revocation waits for an issue in flight and the next issue sees its result.
// The user lock always comes before any lock on a code, token or grant row,
// which is why the issuers look the user up by hash before locking the row
// they came for.
//
// Two issuers of one account do run side by side, so whatever touches the
// tokens that descend from one code also takes `lockFamily` first (after the
// user lock and any code row, before any token row): a refresh and a
// revocation of the same family then run one after the other, and neither
// can hold a token row the other is waiting for.
// FOR NO KEY UPDATE shuts out the issuers' FOR SHARE all the same, without
// waiting behind every insert that points at the user's row (those take the
// row FOR KEY SHARE, which only a full FOR UPDATE conflicts with).
async function lockUserForRevocation(tx: Database, userId: string): Promise<void> {
	await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update');
}

// Whether the account may use external access at all right now. With
// `holdUser` (inside a transaction that issues something) the row is locked
// shared until that transaction ends.
async function accountUsable(db: Database, userId: string, holdUser = false): Promise<boolean> {
	const query = db
		.select({
			emailVerifiedAt: users.emailVerifiedAt,
			approvedAt: users.approvedAt,
			suspendedAt: users.suspendedAt,
			deletionScheduledAt: users.deletionScheduledAt,
			mcpEnabled: users.mcpEnabled
		})
		.from(users)
		.where(eq(users.id, userId));
	const [user] = await (holdUser ? query.for('share') : query);
	return Boolean(
		user &&
		user.emailVerifiedAt &&
		user.approvedAt &&
		!user.suspendedAt &&
		!user.deletionScheduledAt &&
		user.mcpEnabled
	);
}

async function lockFamily(tx: Database, familyId: string): Promise<void> {
	await advisoryLock(tx, 'oauth-family', familyId);
}

// ============ Authorization codes ============

// Issues the code the consent page sends back to the app, or null when the
// account may not use external access or the session that pressed Allow
// (`sessionId`) has ended. A password change signs the other sessions out and
// spends every code under the user lock, so a code is either issued before
// that and spent by it, or refused after it.
export async function createAuthorizationCode(
	db: Database,
	input: {
		userId: string;
		client: OauthClient;
		permissions: readonly McpPermission[];
		redirectUri: string;
		codeChallenge: string;
		sessionId?: string;
	}
): Promise<string | null> {
	const { sessionId } = input;
	if (sessionId !== undefined && !isUuid(sessionId)) return null;
	return db.transaction(async (tx) => {
		if (!(await accountUsable(tx, input.userId, true))) return null;
		if (sessionId !== undefined) {
			const [session] = await tx
				.select({ id: sessions.id })
				.from(sessions)
				.where(
					and(
						eq(sessions.id, sessionId),
						eq(sessions.userId, input.userId),
						isNull(sessions.revokedAt),
						gt(sessions.expiresAt, sql`now()`)
					)
				);
			if (!session) return null;
		}
		const code = newSecret(CODE_PREFIX);
		await tx.insert(oauthCodes).values({
			codeHash: hashToken(code),
			userId: input.userId,
			clientId: input.client.id,
			permissions: [...input.permissions],
			redirectUri: input.redirectUri,
			codeChallenge: input.codeChallenge,
			expiresAt: new Date(Date.now() + CODE_TTL_MS)
		});
		return code;
	});
}

export type TokenSet = {
	accessToken: string;
	refreshToken: string;
	expiresInSeconds: number;
	permissions: McpPermission[];
};

// Every failure reads the same to the client (invalid_grant), so a probe
// learns nothing about which check refused it.
export type TokenResult = { ok: true; tokens: TokenSet } | { ok: false };

async function issueTokens(
	db: Database,
	input: { userId: string; grantId: string; familyId: string; permissions: readonly string[] }
): Promise<TokenSet> {
	const accessToken = newSecret(ACCESS_PREFIX);
	const refreshToken = newSecret(REFRESH_PREFIX);
	const base = { userId: input.userId, grantId: input.grantId, familyId: input.familyId };
	await db.insert(apiTokens).values([
		{
			...base,
			kind: 'access',
			tokenHash: hashToken(accessToken),
			expiresAt: new Date(Date.now() + ACCESS_TOKEN_TTL_MS)
		},
		{
			...base,
			kind: 'refresh',
			tokenHash: hashToken(refreshToken),
			expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS)
		}
	]);
	return {
		accessToken,
		refreshToken,
		expiresInSeconds: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
		permissions: parsePermissions(input.permissions)
	};
}

// Call inside a transaction that holds the user lock.
async function revokeFamily(db: Database, familyId: string): Promise<void> {
	await lockFamily(db, familyId);
	await db
		.update(apiTokens)
		.set({ revokedAt: sql`now()` })
		.where(and(eq(apiTokens.familyId, familyId), isNull(apiTokens.revokedAt)));
}

// Exchanges a code for tokens. The code row is locked, so two requests with
// the same code cannot both succeed; the second finds it spent, and a spent
// code presented again takes back the tokens the first use issued.
export async function exchangeCode(
	db: Database,
	input: { code: string; clientId: string; redirectUri: string; codeVerifier: string }
): Promise<TokenResult> {
	return db.transaction(async (tx) => {
		const codeHash = hashToken(input.code);
		// Whose code it is, read without a lock, so the user lock comes first.
		const [owner] = await tx
			.select({ userId: oauthCodes.userId })
			.from(oauthCodes)
			.where(eq(oauthCodes.codeHash, codeHash));
		if (!owner) return { ok: false };
		// The exclusive lock, not the issuers' shared one: connecting from the
		// app's other address ends the tokens that went to the first, so an
		// exchange is a revocation too, and must not run beside a refresh or
		// another exchange of the same account.
		await lockUserForRevocation(tx, owner.userId);
		const usable = await accountUsable(tx, owner.userId);
		const [row] = await tx
			.select({ code: oauthCodes, client: oauthClients })
			.from(oauthCodes)
			.innerJoin(oauthClients, eq(oauthCodes.clientId, oauthClients.id))
			.where(eq(oauthCodes.codeHash, codeHash))
			.for('update', { of: oauthCodes });
		if (!row) return { ok: false };
		const { code, client } = row;
		if (code.usedAt) {
			if (code.familyId) await revokeFamily(tx, code.familyId);
			return { ok: false };
		}
		if (
			code.expiresAt.getTime() <= Date.now() ||
			client.clientId !== input.clientId ||
			code.redirectUri !== input.redirectUri ||
			!verifyPkce(input.codeVerifier, code.codeChallenge) ||
			!usable
		) {
			return { ok: false };
		}

		const familyId = randomUUID();
		await tx
			.update(oauthCodes)
			.set({ usedAt: sql`now()`, familyId })
			.where(eq(oauthCodes.id, code.id));

		// One live grant per writer and client: connecting again (a second
		// device, or after the app lost its tokens) updates it in place.
		const granted = {
			permissions: code.permissions,
			// Only a self-registered client is vouched for by where its code goes.
			redirectHost: client.kind === 'dcr' ? redirectHost(code.redirectUri) : null
		};
		// Connecting from the app's other address: the tokens that went to
		// the first one end, so the host the grant shows is where every live
		// token of it was sent.
		const [earlier] = await tx
			.select({ id: oauthGrants.id, redirectHost: oauthGrants.redirectHost })
			.from(oauthGrants)
			.where(
				and(
					eq(oauthGrants.userId, code.userId),
					eq(oauthGrants.clientId, client.id),
					isNull(oauthGrants.revokedAt)
				)
			);
		if (
			earlier &&
			(earlier.redirectHost ?? client.host) !== (granted.redirectHost ?? client.host)
		) {
			await revokeGrantTokens(tx, earlier.id);
		}
		const [grant] = await tx
			.insert(oauthGrants)
			.values({ userId: code.userId, clientId: client.id, ...granted })
			.onConflictDoUpdate({
				target: [oauthGrants.userId, oauthGrants.clientId],
				targetWhere: isNull(oauthGrants.revokedAt),
				set: granted
			})
			.returning();
		const tokens = await issueTokens(tx, {
			userId: code.userId,
			grantId: grant.id,
			familyId,
			permissions: grant.permissions
		});
		return { ok: true, tokens };
	});
}

// Exchanges a refresh token for a new pair. The old refresh token is spent in
// the same transaction. Presenting a revoked one, or one spent longer ago than
// the grace window, means it was copied, so every token descended from the
// same code is revoked. Within the window a spent token gets another new pair
// and leaves the first one live: an app that refreshes twice at once, or
// retries after losing the reply, would otherwise be disconnected
// (OAuth 2.0 Security BCP, RFC 9700 section 4.14.2).
export async function refreshTokens(
	db: Database,
	input: { refreshToken: string; clientId: string }
): Promise<TokenResult> {
	return db.transaction(async (tx) => {
		const isRefresh = and(
			eq(apiTokens.tokenHash, hashToken(input.refreshToken)),
			eq(apiTokens.kind, 'refresh')
		);
		// As in exchangeCode: the user lock before the token's.
		const [owner] = await tx
			.select({ userId: apiTokens.userId, familyId: apiTokens.familyId })
			.from(apiTokens)
			.where(isRefresh);
		if (!owner) return { ok: false };
		const usable = await accountUsable(tx, owner.userId, true);
		await lockFamily(tx, owner.familyId);
		const [row] = await tx
			.select({
				token: apiTokens,
				grant: oauthGrants,
				client: oauthClients,
				// Against the database clock, which stamped usedAt.
				retry: sql<boolean>`coalesce(${apiTokens.usedAt} > now() - make_interval(secs => ${REFRESH_REUSE_GRACE_MS / 1000}), false)`
			})
			.from(apiTokens)
			.innerJoin(oauthGrants, eq(apiTokens.grantId, oauthGrants.id))
			.innerJoin(oauthClients, eq(oauthGrants.clientId, oauthClients.id))
			.where(isRefresh)
			.for('update', { of: apiTokens });
		if (!row) return { ok: false };
		const { token, grant, client, retry } = row;
		if (token.revokedAt || (token.usedAt && !retry)) {
			await revokeFamily(tx, token.familyId);
			return { ok: false };
		}
		if (
			token.expiresAt.getTime() <= Date.now() ||
			grant.revokedAt ||
			client.clientId !== input.clientId ||
			!usable
		) {
			return { ok: false };
		}
		// A retry leaves alone the pair the first use issued, which the app
		// may already be using.
		if (!token.usedAt) {
			await tx
				.update(apiTokens)
				.set({ usedAt: sql`now()` })
				.where(eq(apiTokens.id, token.id));
			// The access token this refresh token came with is replaced too.
			await tx
				.update(apiTokens)
				.set({ revokedAt: sql`now()` })
				.where(
					and(
						eq(apiTokens.familyId, token.familyId),
						eq(apiTokens.kind, 'access'),
						isNull(apiTokens.revokedAt)
					)
				);
		}
		const tokens = await issueTokens(tx, {
			userId: token.userId,
			grantId: grant.id,
			familyId: token.familyId,
			permissions: grant.permissions
		});
		return { ok: true, tokens };
	});
}

// RFC 7009: revoking either token of a pair ends that connection. Unknown
// tokens are not an error. It waits for a refresh of the same account that is
// in flight, so the pair that refresh issues is revoked too.
export async function revokeToken(db: Database, token: string): Promise<void> {
	await db.transaction(async (tx) => {
		const [row] = await tx
			.select({
				userId: apiTokens.userId,
				familyId: apiTokens.familyId,
				kind: apiTokens.kind,
				grantId: apiTokens.grantId
			})
			.from(apiTokens)
			.where(eq(apiTokens.tokenHash, hashToken(token)));
		if (!row) return;
		await lockUserForRevocation(tx, row.userId);
		await revokeFamily(tx, row.familyId);
		// A personal token is its whole grant: without this it would stay in the
		// writer's list, and count toward the limit, with nothing behind it.
		if (row.kind === 'personal' && row.grantId) {
			await tx
				.update(oauthGrants)
				.set({ revokedAt: sql`now()` })
				.where(and(eq(oauthGrants.id, row.grantId), isNull(oauthGrants.revokedAt)));
		}
	});
}

// ============ Bearer resolution ============

export type BearerIdentity = {
	userId: string;
	tokenId: string;
	grantId: string;
	// The registered client's row id and how it is named and vouched for.
	client: { id: string; clientName: string; host: string };
	permissions: McpPermission[];
};

// The one place an access token becomes a user. Returns null for anything
// that is not a live access token (an app's, or a personal one) of a live
// grant on a usable account; the caller answers 401 without saying which.
// A personal token resolves exactly as an app's does: its grant holds the
// permissions and its client row the name the writer gave it.
export async function resolveBearer(db: Database, token: string): Promise<BearerIdentity | null> {
	if (!token) return null;
	const [row] = await db
		.select({ token: apiTokens, grant: oauthGrants, client: oauthClients })
		.from(apiTokens)
		.innerJoin(oauthGrants, eq(apiTokens.grantId, oauthGrants.id))
		.innerJoin(oauthClients, eq(oauthGrants.clientId, oauthClients.id))
		.where(
			and(
				eq(apiTokens.tokenHash, hashToken(token)),
				inArray(apiTokens.kind, ['access', 'personal'])
			)
		);
	if (!row) return null;
	const { token: stored, grant, client } = row;
	// A personal token belongs to a personal client and no other kind does.
	if ((stored.kind === 'personal') !== (client.kind === 'personal')) return null;
	if (stored.revokedAt || grant.revokedAt || stored.expiresAt.getTime() <= Date.now()) return null;
	// The token says whose it is; the grant must agree.
	if (grant.userId !== stored.userId) return null;
	if (!(await accountUsable(db, stored.userId))) return null;

	if (!grant.lastUsedAt || Date.now() - grant.lastUsedAt.getTime() > LAST_USED_REFRESH_MS) {
		await db
			.update(oauthGrants)
			.set({ lastUsedAt: sql`now()` })
			.where(eq(oauthGrants.id, grant.id));
	}
	return {
		userId: stored.userId,
		tokenId: stored.id,
		grantId: grant.id,
		client: {
			id: client.id,
			clientName: client.clientName,
			host: grant.redirectHost ?? client.host
		},
		permissions: parsePermissions(grant.permissions)
	};
}

// Whether a token has the shape of one this server issues (any kind): a known
// prefix and 32 random bytes in base64url. An unknown token of this shape is
// an old one whose row the daily clean-up removed, not a feasible guess.
const ISSUED_SHAPE = new RegExp(
	`^(?:${[ACCESS_PREFIX, REFRESH_PREFIX, CODE_PREFIX, PERSONAL_PREFIX].join('|')})[A-Za-z0-9_-]{43}$`
);
export function issuedTokenShape(token: string): boolean {
	return ISSUED_SHAPE.test(token);
}

// Whether a connection a request was let in on is still good: its token and
// grant live, and the account usable. For a call that waited after
// resolveBearer let it in.
export async function credentialLive(
	db: Database,
	identity: Pick<BearerIdentity, 'tokenId' | 'grantId' | 'userId'>
): Promise<boolean> {
	const [row] = await db
		.select({ id: apiTokens.id })
		.from(apiTokens)
		.innerJoin(oauthGrants, eq(apiTokens.grantId, oauthGrants.id))
		.where(
			and(
				eq(apiTokens.id, identity.tokenId),
				eq(oauthGrants.id, identity.grantId),
				eq(oauthGrants.userId, identity.userId),
				isNull(apiTokens.revokedAt),
				isNull(oauthGrants.revokedAt),
				gt(apiTokens.expiresAt, sql`now()`)
			)
		);
	return Boolean(row) && (await accountUsable(db, identity.userId));
}

// Whether the grant still holds every permission in needed. The identity's
// permissions were read when the request arrived; connecting the app again
// updates the grant in place, so every call that waited its turn reads them
// again (see callMcpTool).
export async function grantPermits(
	db: Database,
	grantId: string,
	needed: readonly string[]
): Promise<boolean> {
	const [row] = await db
		.select({ permissions: oauthGrants.permissions })
		.from(oauthGrants)
		.where(eq(oauthGrants.id, grantId));
	return Boolean(row) && needed.every((permission) => row.permissions.includes(permission));
}

// ============ Grants (the Account page) ============

export type GrantView = {
	id: string;
	clientName: string;
	host: string;
	permissions: McpPermission[];
	createdAt: Date;
	lastUsedAt: Date | null;
};

export async function listGrants(db: Database, userId: string): Promise<GrantView[]> {
	const rows = await db
		.select({
			id: oauthGrants.id,
			clientName: oauthClients.clientName,
			host: sql<string>`coalesce(${oauthGrants.redirectHost}, ${oauthClients.host})`,
			permissions: oauthGrants.permissions,
			createdAt: oauthGrants.createdAt,
			lastUsedAt: oauthGrants.lastUsedAt
		})
		.from(oauthGrants)
		.innerJoin(oauthClients, eq(oauthGrants.clientId, oauthClients.id))
		.where(
			and(
				eq(oauthGrants.userId, userId),
				isNull(oauthGrants.revokedAt),
				// Personal tokens have a list of their own.
				ne(oauthClients.kind, 'personal')
			)
		)
		.orderBy(desc(oauthGrants.createdAt));
	return rows.map((row) => ({ ...row, permissions: parsePermissions(row.permissions) }));
}

// ============ Personal access tokens ============
// A token the writer makes on the Account page for a program of their own
// that cannot go through the consent page. It is a grant like an app's (same
// permissions, same revocation, same checks on every use) on a client row of
// kind 'personal' that carries its name, with one long-lived token in
// api_tokens. The secret is returned once, here, and stored only as a hash.

export type PersonalTokenView = {
	// The grant's id: what the list revokes by.
	id: string;
	name: string;
	permissions: McpPermission[];
	createdAt: Date;
	lastUsedAt: Date | null;
	// Null once the clean-up has removed the expired token row.
	expiresAt: Date | null;
};

export type CreatePersonalToken =
	{ ok: true; id: string; token: string; expiresAt: Date } | { ok: false; reason: string };

const live = (userId: string) =>
	and(
		eq(oauthGrants.userId, userId),
		isNull(oauthGrants.revokedAt),
		eq(oauthClients.kind, 'personal')
	);

export async function listPersonalTokens(
	db: Database,
	userId: string
): Promise<PersonalTokenView[]> {
	const rows = await db
		.select({
			id: oauthGrants.id,
			name: oauthClients.clientName,
			permissions: oauthGrants.permissions,
			createdAt: oauthGrants.createdAt,
			lastUsedAt: oauthGrants.lastUsedAt,
			expiresAt: apiTokens.expiresAt
		})
		.from(oauthGrants)
		.innerJoin(oauthClients, eq(oauthGrants.clientId, oauthClients.id))
		.leftJoin(apiTokens, eq(apiTokens.grantId, oauthGrants.id))
		.where(live(userId))
		.orderBy(desc(oauthGrants.createdAt));
	return rows.map((row) => ({ ...row, permissions: parsePermissions(row.permissions) }));
}

// The caller has checked who is asking (password, and the second factor
// when the account has one).
export async function createPersonalToken(
	db: Database,
	input: {
		userId: string;
		name: string;
		permissions: readonly string[];
		expiresInDays: number;
	}
): Promise<CreatePersonalToken> {
	const name = input.name.replace(/\s+/g, ' ').trim();
	if (!name) return { ok: false, reason: 'Give the token a name.' };
	if (name.length > MAX_PERSONAL_TOKEN_NAME) {
		return {
			ok: false,
			reason: `Keep the name to ${MAX_PERSONAL_TOKEN_NAME} characters or fewer.`
		};
	}
	if (!(PERSONAL_TOKEN_EXPIRY_DAYS as readonly number[]).includes(input.expiresInDays)) {
		return { ok: false, reason: 'Choose how long the token lasts.' };
	}
	// Only what a writer can hand out today, and always reading.
	const permissions = withUsableApply(
		parsePermissions([
			BASE_PERMISSION,
			...input.permissions.filter((permission) =>
				(GRANTABLE_PERMISSIONS as readonly string[]).includes(permission)
			)
		])
	);
	return db.transaction(async (tx) => {
		// The exclusive lock, not the issuers' shared one: the name and the
		// count are checked before the insert, and two calls side by side would
		// both pass.
		await lockUserForRevocation(tx, input.userId);
		if (!(await accountUsable(tx, input.userId))) {
			return { ok: false, reason: 'Turn on "Allow other apps to connect" first.' };
		}
		const existing = await tx
			.select({ name: oauthClients.clientName })
			.from(oauthGrants)
			.innerJoin(oauthClients, eq(oauthGrants.clientId, oauthClients.id))
			.where(live(input.userId));
		if (existing.length >= MAX_PERSONAL_TOKENS) {
			return {
				ok: false,
				reason: `You have ${existing.length} tokens. Revoke one before making another.`
			};
		}
		// The name is how its notes are attributed, so it names one token.
		if (existing.some((row) => row.name.toLowerCase() === name.toLowerCase())) {
			return { ok: false, reason: 'You already have a token with that name.' };
		}
		const [client] = await tx
			.insert(oauthClients)
			.values({
				clientId: `personal:${randomUUID()}`,
				kind: 'personal',
				clientName: name,
				host: PERSONAL_TOKEN_HOST,
				redirectUris: []
			})
			.returning({ id: oauthClients.id });
		const [grant] = await tx
			.insert(oauthGrants)
			.values({ userId: input.userId, clientId: client.id, permissions })
			.returning({ id: oauthGrants.id });
		const token = newSecret(PERSONAL_PREFIX);
		const expiresAt = new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000);
		await tx.insert(apiTokens).values({
			userId: input.userId,
			grantId: grant.id,
			kind: 'personal',
			tokenHash: hashToken(token),
			familyId: randomUUID(),
			expiresAt
		});
		return { ok: true, id: grant.id, token, expiresAt };
	});
}

// The live grant a writer already gave this client, if any.
export async function existingGrant(
	db: Database,
	userId: string,
	clientRowId: string
): Promise<{ permissions: McpPermission[]; redirectHost: string | null } | null> {
	const [row] = await db
		.select({ permissions: oauthGrants.permissions, redirectHost: oauthGrants.redirectHost })
		.from(oauthGrants)
		.where(
			and(
				eq(oauthGrants.userId, userId),
				eq(oauthGrants.clientId, clientRowId),
				isNull(oauthGrants.revokedAt)
			)
		);
	return row
		? { permissions: parsePermissions(row.permissions), redirectHost: row.redirectHost }
		: null;
}

async function revokeGrantTokens(db: Database, grantId: string): Promise<void> {
	await db
		.update(apiTokens)
		.set({ revokedAt: sql`now()` })
		.where(and(eq(apiTokens.grantId, grantId), isNull(apiTokens.revokedAt)));
}

// Disconnects one app. Scoped by user id, so one writer cannot revoke
// another's grant by guessing its id. Returns whether a grant was revoked.
export async function revokeGrant(db: Database, userId: string, grantId: string): Promise<boolean> {
	return db.transaction(async (tx) => {
		await lockUserForRevocation(tx, userId);
		const revoked = await tx
			.update(oauthGrants)
			.set({ revokedAt: sql`now()` })
			.where(
				and(
					eq(oauthGrants.id, grantId),
					eq(oauthGrants.userId, userId),
					isNull(oauthGrants.revokedAt)
				)
			)
			.returning({ id: oauthGrants.id, clientId: oauthGrants.clientId });
		if (revoked.length === 0) return false;
		await revokeGrantTokens(tx, grantId);
		// A code this app was handed a moment ago would make the grant anew.
		await tx
			.update(oauthCodes)
			.set({ usedAt: sql`now()` })
			.where(
				and(
					eq(oauthCodes.userId, userId),
					eq(oauthCodes.clientId, revoked[0].clientId),
					isNull(oauthCodes.usedAt)
				)
			);
		return true;
	});
}

// Disconnects every app and kills every credential of the account: on a
// password change or reset, on scheduling deletion, and when the writer turns
// external access off, and when an admin suspends the account. Pass the
// caller's transaction so it lands with the change that caused it, and so the
// lock it takes on the user's row holds until that change is committed.
export async function revokeAllGrants(db: Database, userId: string): Promise<void> {
	await lockUserForRevocation(db, userId);
	await db
		.update(oauthGrants)
		.set({ revokedAt: sql`now()` })
		.where(and(eq(oauthGrants.userId, userId), isNull(oauthGrants.revokedAt)));
	await db
		.update(apiTokens)
		.set({ revokedAt: sql`now()` })
		.where(and(eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)));
	// A code issued a moment ago must not outlive the change either.
	await db
		.update(oauthCodes)
		.set({ usedAt: sql`now()` })
		.where(and(eq(oauthCodes.userId, userId), isNull(oauthCodes.usedAt)));
}

// ============ Clean-up ============

// Run daily by the worker. Expired tokens and old codes go; so do clients
// nobody connected (dynamic registration makes one per attempt) and clients
// whose every grant was revoked long ago.
export async function purgeExternalAccess(
	db: Database
): Promise<{ tokens: number; codes: number; clients: number }> {
	const tokens = await db
		.delete(apiTokens)
		.where(lt(apiTokens.expiresAt, sql`now()`))
		.returning({ id: apiTokens.id });
	// A personal token that has expired is over: its grant goes with it, and
	// its client row follows by the rule for revoked clients below.
	await db
		.update(oauthGrants)
		.set({ revokedAt: sql`now()` })
		.where(
			and(
				isNull(oauthGrants.revokedAt),
				sql`exists (select 1 from ${oauthClients} where ${oauthClients.id} = ${oauthGrants.clientId} and ${oauthClients.kind} = 'personal')`,
				sql`not exists (select 1 from ${apiTokens} where ${apiTokens.grantId} = ${oauthGrants.id})`
			)
		);
	const codes = await db
		.delete(oauthCodes)
		.where(lt(oauthCodes.expiresAt, sql`now() - ${SPENT_CODE_RETENTION}::interval`))
		.returning({ id: oauthCodes.id });
	// A client with a code that can still be exchanged is being connected right
	// now, or may be in a minute, so it stays. The rows are locked before they
	// are deleted, skipping any a code exchange holds: an exchange locks its
	// code and then the client (by adding the grant), and a delete that locked
	// the client and then waited on the code would deadlock with it.
	const clients = await db.transaction(async (tx) => {
		const due = await tx
			.select({ id: oauthClients.id })
			.from(oauthClients)
			.where(
				and(
					or(
						and(
							lt(oauthClients.createdAt, sql`now() - ${UNUSED_CLIENT_RETENTION}::interval`),
							sql`not exists (select 1 from ${oauthGrants} where ${oauthGrants.clientId} = ${oauthClients.id})`
						),
						and(
							sql`exists (select 1 from ${oauthGrants} where ${oauthGrants.clientId} = ${oauthClients.id})`,
							sql`not exists (select 1 from ${oauthGrants} where ${oauthGrants.clientId} = ${oauthClients.id} and (${oauthGrants.revokedAt} is null or ${oauthGrants.revokedAt} > now() - ${REVOKED_CLIENT_RETENTION}::interval))`
						)
					),
					sql`not exists (select 1 from ${oauthCodes} where ${oauthCodes.clientId} = ${oauthClients.id} and ${oauthCodes.usedAt} is null and ${oauthCodes.expiresAt} > now())`
				)
			)
			.for('update', { skipLocked: true });
		if (due.length === 0) return [];
		return tx
			.delete(oauthClients)
			.where(
				inArray(
					oauthClients.id,
					due.map((row) => row.id)
				)
			)
			.returning({ id: oauthClients.id });
	});
	return { tokens: tokens.length, codes: codes.length, clients: clients.length };
}
