import { eq } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { userIdentities, users, webauthnCredentials } from './db/schema.ts';
import { isPasswordSet } from './password.ts';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

export type SignInMethods = {
	hasPassword: boolean;
	passkeyIds: string[];
	identityIds: string[];
};

// The ways an account can sign in, read with its users row locked. Every
// removal of a sign-in method (a passkey, a connected provider) calls this
// inside its transaction before checking another method remains, so two
// removals at once wait on the same row and the second sees what the first
// left. Null when the account does not exist.
export async function lockSignInMethods(tx: Tx, userId: string): Promise<SignInMethods | null> {
	const [user] = await tx
		.select({ passwordHash: users.passwordHash })
		.from(users)
		.where(eq(users.id, userId))
		.for('update');
	if (!user) return null;
	const passkeys = await tx
		.select({ id: webauthnCredentials.id })
		.from(webauthnCredentials)
		.where(eq(webauthnCredentials.userId, userId));
	const identities = await tx
		.select({ id: userIdentities.id })
		.from(userIdentities)
		.where(eq(userIdentities.userId, userId));
	return {
		hasPassword: isPasswordSet(user.passwordHash),
		passkeyIds: passkeys.map((row) => row.id),
		identityIds: identities.map((row) => row.id)
	};
}

// Whether a way in is left once the given passkey or identity is gone.
export function anotherMethodRemains(
	methods: SignInMethods,
	removing: { passkeyId?: string; identityId?: string }
): boolean {
	return (
		methods.hasPassword ||
		methods.passkeyIds.some((id) => id !== removing.passkeyId) ||
		methods.identityIds.some((id) => id !== removing.identityId)
	);
}
