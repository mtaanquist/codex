import { error } from '@sveltejs/kit';
import { publicOrigin } from '#lib/server/origin';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { readJson } from '#lib/server/validation';
import { SESSION_COOKIE } from '#lib/server/auth';
import { finishPasskeySignIn, PASSKEY_CHALLENGE_COOKIE } from '#lib/server/passkeys';
import { addressKey, rateLimit } from '#lib/server/rate-limit';
import { logEvent } from '#lib/server/log';
import { takeReturnTo } from '#lib/server/return-to';
import { ACCOUNT_GATE_MESSAGES, createSessionIfMethodRemains } from '#lib/server/sign-in';

// Step two of passkey sign-in: verify the assertion, apply the same account
// gates as the password path, and create the session. A verified passkey
// already proves possession plus a local check, so no TOTP step follows.
export const POST: RequestHandler = async ({ cookies, getClientAddress, request, url }) => {
	if (!rateLimit(`passkey:${addressKey(getClientAddress())}`, 30, 5 * 60 * 1000).allowed) {
		error(429, 'Too many attempts. Wait a few minutes.');
	}
	const body = await readJson<{ response?: AuthenticationResponseJSON }>(request);
	if (!body.response?.id) {
		error(400, 'That passkey was not recognised.');
	}
	const origin = publicOrigin(url);
	const result = await finishPasskeySignIn(
		db,
		body.response,
		cookies.get(PASSKEY_CHALLENGE_COOKIE),
		origin
	);
	cookies.delete(PASSKEY_CHALLENGE_COOKIE, { path: '/' });

	if (result.status === 'invalid') {
		logEvent('info', 'login.passkey_failed', { ip: getClientAddress() });
		error(400, 'That passkey was not recognised.');
	}
	if (result.status !== 'ok') {
		error(403, ACCOUNT_GATE_MESSAGES[result.status]);
	}

	// Made only if the passkey was not removed while this request ran.
	const session = await createSessionIfMethodRemains(
		db,
		result.user.id,
		{ passkeyCredentialId: body.response.id },
		{ userAgent: request.headers.get('user-agent'), ip: getClientAddress() }
	);
	if (!session) {
		logEvent('info', 'login.passkey_failed', {
			reason: 'passkey_removed',
			ip: getClientAddress()
		});
		error(400, 'That passkey was not recognised.');
	}
	logEvent('info', 'login.passkey_ok', { userId: result.user.id });
	cookies.set(SESSION_COOKIE, session.token, {
		path: '/',
		httpOnly: true,
		sameSite: 'lax',
		expires: session.expiresAt
	});
	// The page goes here next: a page that was waiting on the sign-in, or home.
	return Response.json({ ok: true, next: takeReturnTo(cookies) ?? '/' });
};
