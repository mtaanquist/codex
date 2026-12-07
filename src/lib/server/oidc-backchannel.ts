import { and, eq } from 'drizzle-orm';
import { decodeProtectedHeader, type JWTPayload } from 'jose';
import type * as client from 'openid-client';
import { revokeAllSessions } from './account.ts';
import type { Database } from './auth.ts';
import { userIdentities } from './db/schema.ts';
import { JWT_CLOCK_TOLERANCE_SECONDS, ProviderJwtError, verifyProviderJwt } from './oidc.ts';

// OpenID Connect Back-Channel Logout 1.0: the provider posts a signed logout
// token when someone's session there ends, and Codex signs that account out.
// Codex keeps no link between its sessions and the provider's (no sid), so a
// token is matched on its sub, and every Codex session of the account made
// before the token was issued ends, the same as signing out in each browser.
// Outside apps and personal access tokens are separate credentials and stay.

export const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';

// How old a logout token may be (from its iat). The spec leaves exp optional
// in older providers, so this bounds how long a captured token works, and how
// long a jti has to be remembered to refuse it again.
export const LOGOUT_TOKEN_MAX_AGE_SECONDS = 5 * 60;
// A logout token is a few hundred bytes; anything far larger is not one.
const MAX_TOKEN_LENGTH = 16 * 1024;

export type LogoutToken = {
	issuer: string;
	subject: string | null;
	sid: string | null;
	jti: string;
	// When the provider issued it (iat), in seconds since the epoch.
	issuedAt: number;
};

// typ values a logout token may carry. RFC 8725 explicit typing says
// logout+jwt; a generic JWT (or no typ) is allowed by the spec, and an ID
// token is still refused by the events and nonce checks below.
function typAllowed(typ: unknown): boolean {
	if (typ === undefined) return true;
	if (typeof typ !== 'string') return false;
	const value = typ.toLowerCase().replace(/^application\//, '');
	return value === 'logout+jwt' || value === 'jwt';
}

function invalid(message: string): ProviderJwtError {
	return new ProviderJwtError('invalid_claims', message);
}

// Checks a logout token as section 2.6 of the spec says: the signature as for
// an ID token (never skipped, whatever OIDC_VERIFY_ID_TOKEN_SIGNATURE says,
// since anyone can post here), iss, aud, iat (and exp when present), the
// events claim, no nonce, and a sub or sid. Throws a ProviderJwtError. Does
// not check replay; see logoutTokenSeen.
export async function verifyLogoutToken(
	config: client.Configuration,
	token: string,
	now = Date.now()
): Promise<LogoutToken> {
	if (token.length > MAX_TOKEN_LENGTH) throw invalid('The logout token is too long.');
	let typ: unknown;
	try {
		typ = decodeProtectedHeader(token).typ;
	} catch (err) {
		throw new ProviderJwtError('bad_signature', 'The token is not a signed JWT.', { cause: err });
	}
	if (!typAllowed(typ)) throw invalid('The token is not a logout token (typ).');
	const payload: JWTPayload = await verifyProviderJwt(config, token, {
		claims: {
			issuer: config.serverMetadata().issuer,
			audience: config.clientMetadata().client_id,
			requiredClaims: ['iat', 'jti'],
			maxTokenAge: LOGOUT_TOKEN_MAX_AGE_SECONDS,
			currentDate: new Date(now)
		}
	});
	// Several audiences: the token must say it is for this client (azp), as
	// OpenID Connect asks of an ID token.
	const clientId = config.clientMetadata().client_id;
	if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId) {
		throw invalid('A token for several audiences must name this client in azp.');
	}
	if (payload.azp !== undefined && payload.azp !== clientId) {
		throw invalid('The token names another client in azp.');
	}
	const events = payload.events;
	const event =
		typeof events === 'object' && events !== null && !Array.isArray(events)
			? (events as Record<string, unknown>)[BACKCHANNEL_LOGOUT_EVENT]
			: undefined;
	if (typeof event !== 'object' || event === null || Array.isArray(event)) {
		throw invalid('The token has no back-channel logout event.');
	}
	if ('nonce' in payload) throw invalid('A logout token must not carry a nonce.');
	if (typeof payload.jti !== 'string' || !payload.jti) throw invalid('The token has no jti.');
	const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
	if (payload.sub !== undefined && text(payload.sub) === null)
		throw invalid('The sub is malformed.');
	if (payload.sid !== undefined && text(payload.sid) === null)
		throw invalid('The sid is malformed.');
	const subject = text(payload.sub);
	const sid = text(payload.sid);
	if (subject === null && sid === null) throw invalid('The token has neither a sub nor a sid.');
	return { issuer: payload.iss!, subject, sid, jti: payload.jti, issuedAt: payload.iat! };
}

// ---------- Replay ----------

// Logout token ids seen recently, so the same token is not acted on twice
// (spec 2.6, step 7). Kept in memory: a deployment with several app processes
// only refuses a repeat within the process that saw it first, which is fine,
// since acting on a logout again only signs the same account out again.
// Remembered for longer than the token could pass the age check: an iat up to
// the clock tolerance ahead, then the age plus the tolerance, and a minute
// spare.
const MAX_REMEMBERED = 10_000;
const REMEMBER_MS = (LOGOUT_TOKEN_MAX_AGE_SECONDS + 2 * JWT_CLOCK_TOLERANCE_SECONDS + 60) * 1000;
const seen = new Map<string, number>();

function replayKey(token: Pick<LogoutToken, 'issuer' | 'jti'>): string {
	return `${token.issuer}\n${token.jti}`;
}

// Whether this token was acted on recently.
export function logoutTokenSeen(token: Pick<LogoutToken, 'issuer' | 'jti'>, now = Date.now()) {
	const until = seen.get(replayKey(token));
	return until !== undefined && until > now;
}

// Remembers a token once it has been acted on. Not before: a token whose
// logout failed part way can then be sent again by the provider.
export function rememberLogoutToken(token: Pick<LogoutToken, 'issuer' | 'jti'>, now = Date.now()) {
	const key = replayKey(token);
	if (seen.size >= MAX_REMEMBERED) {
		for (const [k, expires] of seen) if (expires <= now) seen.delete(k);
		// Still full: forget the oldest. Map keeps insertion order.
		while (seen.size >= MAX_REMEMBERED) seen.delete(seen.keys().next().value!);
	}
	seen.delete(key);
	seen.set(key, now + REMEMBER_MS);
}

export function resetSeenLogoutTokens(): void {
	seen.clear();
}

// ---------- Acting on it ----------

export type LogoutOutcome =
	// The account was found and its sessions ended (possibly none were live).
	| { status: 'ended'; userId: string; sessions: number }
	// No account is connected to that identity: nothing to do.
	| { status: 'unknown_subject' };

// Signs out the account connected to (issuer, subject), if any: the sessions
// made up to the end of the second issuedAt names. A token that arrives late
// (a provider retrying, or a queue) then leaves alone a session the person
// made after it, such as the sign-in that ended the provider session the token
// is about. No clock tolerance is added here: it would end that new sign-in
// when it comes within the tolerance of the logout.
export async function endSessionsForIdentity(
	db: Database,
	issuer: string,
	subject: string,
	issuedAt: number
): Promise<LogoutOutcome> {
	const [row] = await db
		.select({ userId: userIdentities.userId })
		.from(userIdentities)
		.where(and(eq(userIdentities.issuer, issuer), eq(userIdentities.subject, subject)));
	if (!row) return { status: 'unknown_subject' };
	// iat is whole seconds, so a session made later in that second still counts.
	const createdBy = new Date((issuedAt + 1) * 1000 - 1);
	const ended = await revokeAllSessions(db, row.userId, createdBy);
	return { status: 'ended', userId: row.userId, sessions: ended };
}
