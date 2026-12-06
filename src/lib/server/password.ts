import { hash, verify } from '@node-rs/argon2';

// argon2id with the OWASP-recommended parameters (19 MiB, 2 iterations).
const PARAMS = { memoryCost: 19456, timeCost: 2, parallelism: 1 };

// A valid hash of a throwaway password. Verified in place of a missing hash
// (an unknown email, or an account with no password) so the answer takes the
// same time either way.
export const DUMMY_HASH =
	'$argon2id$v=19$m=19456,t=2,p=1$9kz8Iw6tXEkTYPTKrCUt0g$zuCnbUeMW0FRTmdH6eCAKsIQqZg72Sl6chFf/O2cFbw';

export function hashPassword(password: string): Promise<string> {
	return hash(password, PARAMS);
}

// Whether a stored hash is a password at all: null (an account made through
// an outside provider) and empty both mean the account has none.
export function isPasswordSet(passwordHash: string | null): passwordHash is string {
	return passwordHash !== null && passwordHash !== '';
}

// False for an account with no password, whatever is typed.
export async function verifyPassword(
	passwordHash: string | null,
	password: string
): Promise<boolean> {
	if (!isPasswordSet(passwordHash)) {
		await verify(DUMMY_HASH, password).catch(() => false);
		return false;
	}
	return verify(passwordHash, password).catch(() => false);
}
