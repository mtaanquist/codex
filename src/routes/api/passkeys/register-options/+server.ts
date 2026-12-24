import { error } from '@sveltejs/kit';
import { publicOrigin } from '#lib/server/origin';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { readJson } from '#lib/server/validation';
import { secretsAvailable } from '#lib/server/crypto';
import { accountCodeRefusal } from '#lib/server/account-code';
import { checkReauth, reauthRefusal } from '#lib/server/reauth';
import { accountProvider } from '#lib/server/oidc';
import { PASSKEY_CHALLENGE_COOKIE, startPasskeyRegistration } from '#lib/server/passkeys';

// Step one of adding a passkey: hand the browser its creation options and
// hold the challenge in a signed, short-lived cookie.
//
// Adding a passkey is gated by the current password (or a fresh sign-in with
// the outside provider), the same as removing one: a passkey is password-free
// at sign-in and survives a password reset, so a borrowed session must not be
// able to add a durable credential without re-proving who it is. It also skips
// the two-factor code at sign-in, so it takes one here. Shares the
// re-auth throttle with the account page's other gated actions.
export const POST: RequestHandler = async ({ cookies, locals, request, url }) => {
	if (!secretsAvailable()) {
		error(503, 'Set APP_SECRET on the server to use passkeys.');
	}
	const body = await readJson<{ password?: unknown; code?: unknown }>(request);
	const outcome = await checkReauth(db, {
		userId: locals.user!.id,
		sessionId: locals.session!.id,
		cookies,
		password: String(body.password ?? '')
	});
	if (outcome.status !== 'ok') {
		const provider =
			outcome.status === 'needs_provider' ? await accountProvider(db, locals.user!.id) : null;
		error(outcome.status === 'limited' ? 429 : 400, reauthRefusal(outcome, provider?.name ?? null));
	}
	const wrong = await accountCodeRefusal(locals.user!.id, String(body.code ?? ''));
	if (wrong) error(wrong.status, wrong.message);
	const origin = publicOrigin(url);
	const { options, challengeToken } = await startPasskeyRegistration(db, locals.user!, origin);
	cookies.set(PASSKEY_CHALLENGE_COOKIE, challengeToken, {
		path: '/',
		httpOnly: true,
		sameSite: 'lax',
		maxAge: 600
	});
	return Response.json(options);
};
