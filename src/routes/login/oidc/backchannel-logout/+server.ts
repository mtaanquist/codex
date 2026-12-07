import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { logEvent } from '#lib/server/log';
import {
	oidcConfiguration,
	oidcErrorFields,
	oidcSettings,
	ProviderJwtError
} from '#lib/server/oidc';
import {
	endSessionsForIdentity,
	logoutTokenSeen,
	rememberLogoutToken,
	verifyLogoutToken,
	type LogoutToken
} from '#lib/server/oidc-backchannel';

// The back-channel logout URI registered with the provider (OpenID Connect
// Back-Channel Logout 1.0). The provider posts a logout token here, server to
// server, when someone signs out there; no browser and no session cookie are
// involved, so the cross-site form check and the session lookup skip this
// path (see csrf.ts and hooks.server.ts). Answers 200 when the logout is done
// (also when no account is connected to that identity, so the answer never
// says whether one exists, and for a token already acted on) and 400
// otherwise, always with no-store.
//
// There is no rate limit: a limit could drop real logouts and leave sessions
// open. Each request costs one signature check, and a token naming an
// unknown key id makes jose fetch the key list again at most every 30 seconds.

const NO_STORE = { 'cache-control': 'no-store' };
// A logout token is a few hundred bytes, so a body far past that is refused
// before it is read.
const MAX_BODY_BYTES = 64 * 1024;

function refuse(error: string, description: string): Response {
	return new Response(JSON.stringify({ error, error_description: description }), {
		status: 400,
		headers: { ...NO_STORE, 'content-type': 'application/json' }
	});
}

function log(level: 'info' | 'warn', outcome: string, fields: Record<string, unknown> = {}) {
	logEvent(level, 'oidc.backchannel_logout', { outcome, ...fields });
}

export const POST: RequestHandler = async ({ request }) => {
	const settings = oidcSettings();
	if (!settings) return new Response('Not found', { status: 404, headers: NO_STORE });

	const type = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
	if (type !== 'application/x-www-form-urlencoded') {
		log('warn', 'invalid_request', { reason: 'content_type' });
		return refuse('invalid_request', 'Send the logout token as a form.');
	}
	const length = Number(request.headers.get('content-length') ?? 0);
	if (!(length <= MAX_BODY_BYTES)) {
		log('warn', 'invalid_request', { reason: 'too_large' });
		return refuse('invalid_request', 'The request is too large.');
	}
	const token = new URLSearchParams(await request.text()).get('logout_token');
	if (!token) {
		log('warn', 'invalid_request', { reason: 'no_token' });
		return refuse('invalid_request', 'The logout_token parameter is missing.');
	}

	const config = await oidcConfiguration(settings);
	if (!config) {
		log('warn', 'unavailable', { reason: 'discovery' });
		return refuse('temporarily_unavailable', 'The provider configuration could not be read.');
	}

	let logout: LogoutToken;
	try {
		logout = await verifyLogoutToken(config, token);
	} catch (err) {
		if (!(err instanceof ProviderJwtError)) throw err;
		log('warn', 'invalid_token', oidcErrorFields(err));
		return refuse('invalid_request', 'The logout token is not valid.');
	}
	// Already acted on: the logout is done, so say so again without doing
	// anything. A provider that lost the first answer and sends the token
	// again then sees it succeed.
	if (logoutTokenSeen(logout)) {
		log('info', 'replayed');
		return new Response(null, { status: 200, headers: NO_STORE });
	}
	// Codex does not record which provider session a Codex session came from,
	// so a token naming only a sid cannot be matched. Refusing it lets the
	// provider show the logout as failed rather than done.
	if (logout.subject === null) {
		log('warn', 'no_subject');
		return refuse('invalid_request', 'The logout token must include a sub claim.');
	}

	const result = await endSessionsForIdentity(db, logout.issuer, logout.subject);
	rememberLogoutToken(logout);
	if (result.status === 'unknown_subject') {
		log('info', 'unknown_subject', { sessions: 0 });
	} else {
		log('info', 'ended', { userId: result.userId, sessions: result.sessions });
	}
	return new Response(null, { status: 200, headers: NO_STORE });
};
