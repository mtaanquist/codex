import { and, eq } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { userIdentities, users, webauthnCredentials } from './db/schema.ts';
import type { OidcSettings } from './oidc.ts';
import { isPasswordSet } from './password.ts';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

export type SignInMethods = {
	hasPassword: boolean;
	passkeyIds: string[];
	// usable: at the configured provider. One left over from a provider this
	// instance no longer uses signs no one in and confirms nothing.
	identities: { id: string; usable: boolean }[];
};

// Whether a stored issuer is the configured provider's. The ID token's iss is
// stored; the setting may differ from it by a trailing slash.
export function isConfiguredIssuer(issuer: string, settings: OidcSettings | null): boolean {
	const trim = (value: string) => value.replace(/\/+$/, '');
	return settings !== null && trim(settings.issuer.href) === trim(issuer);
}

async function readSignInMethods(
	tx: Pick<Database, 'select'>,
	userId: string,
	settings: OidcSettings | null,
	lock: boolean
): Promise<SignInMethods | null> {
	const query = tx
		.select({ passwordHash: users.passwordHash })
		.from(users)
		.where(eq(users.id, userId));
	const [user] = lock ? await query.for('update') : await query;
	if (!user) return null;
	const passkeys = await tx
		.select({ id: webauthnCredentials.id })
		.from(webauthnCredentials)
		.where(eq(webauthnCredentials.userId, userId));
	const identities = await tx
		.select({ id: userIdentities.id, issuer: userIdentities.issuer })
		.from(userIdentities)
		.where(eq(userIdentities.userId, userId));
	return {
		hasPassword: isPasswordSet(user.passwordHash),
		passkeyIds: passkeys.map((row) => row.id),
		identities: identities.map((row) => ({
			id: row.id,
			usable: isConfiguredIssuer(row.issuer, settings)
		}))
	};
}

// The ways an account can sign in, read with its users row locked. Every
// removal of a sign-in method (a passkey, a connected provider) calls this
// inside its transaction before checking another method remains, so two
// removals at once wait on the same row and the second sees what the first
// left. Null when the account does not exist.
export async function lockSignInMethods(
	tx: Tx,
	userId: string,
	settings: OidcSettings | null
): Promise<SignInMethods | null> {
	return await readSignInMethods(tx, userId, settings, true);
}

// The way in a sign-in used: the provider identity by its stored issuer and
// subject, the passkey by the credential id the authenticator sent, the password
// by the hash it matched.
export type SignInMethodUsed =
	| { identity: { issuer: string; subject: string } }
	| { passkeyCredentialId: string }
	| { passwordHash: string };

// Whether the identity, passkey or password a sign-in used is still the account's,
// read with the users row locked first, in the same order as
// lockSignInMethods. A removal holds that lock until it commits, so a sign-in
// that found the method before the removal sees it gone here and makes no
// session that the removal's sign-out would have missed. FOR NO KEY UPDATE
// still waits behind the removal's FOR UPDATE, without blocking inserts that
// point at the users row (see lockUserForRevocation in mcp/oauth.ts).
export async function lockedMethodRemains(
	tx: Tx,
	userId: string,
	method: SignInMethodUsed
): Promise<boolean> {
	const [user] = await tx
		.select({ passwordHash: users.passwordHash })
		.from(users)
		.where(eq(users.id, userId))
		.for('no key update');
	if (!user) return false;
	if ('passwordHash' in method) return user.passwordHash === method.passwordHash;
	const rows =
		'identity' in method
			? await tx
					.select({ id: userIdentities.id })
					.from(userIdentities)
					.where(
						and(
							eq(userIdentities.userId, userId),
							eq(userIdentities.issuer, method.identity.issuer),
							eq(userIdentities.subject, method.identity.subject)
						)
					)
			: await tx
					.select({ id: webauthnCredentials.id })
					.from(webauthnCredentials)
					.where(
						and(
							eq(webauthnCredentials.userId, userId),
							eq(webauthnCredentials.credentialId, method.passkeyCredentialId)
						)
					);
	return rows.length > 0;
}

// The same, unlocked, for showing on a page. A removal checks again under the
// lock.
export async function signInMethods(
	db: Database,
	userId: string,
	settings: OidcSettings | null
): Promise<SignInMethods | null> {
	return await readSignInMethods(db, userId, settings, false);
}

// Whether a way in is left once the given passkey or identity is gone.
export function anotherMethodRemains(
	methods: SignInMethods,
	removing: { passkeyId?: string; identityId?: string }
): boolean {
	return (
		methods.hasPassword ||
		methods.passkeyIds.some((id) => id !== removing.passkeyId) ||
		methods.identities.some((row) => row.usable && row.id !== removing.identityId)
	);
}

export type IdentityRemoval = 'ok' | 'last_method' | 'needs_password';

// Whether an identity may be disconnected. Besides leaving a way in, an
// account with no password keeps its last identity at the configured
// provider: the account actions confirm who is there with the password or a
// fresh provider sign-in, never a passkey, so without both every one of them
// would be out of reach.
export function identityRemoval(methods: SignInMethods, identityId: string): IdentityRemoval {
	const removing = methods.identities.find((row) => row.id === identityId);
	if (
		!methods.hasPassword &&
		removing?.usable &&
		!methods.identities.some((row) => row.usable && row.id !== identityId)
	) {
		return 'needs_password';
	}
	return anotherMethodRemains(methods, { identityId }) ? 'ok' : 'last_method';
}
