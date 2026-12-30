import { redirect, type RequestEvent } from '@sveltejs/kit';
import type { Handle, HandleServerError, ServerInit } from '@sveltejs/kit/hooks';
import { db } from '#lib/server/db';
import { SESSION_COOKIE, validateSession } from '#lib/server/auth';
import {
	setSignedOut,
	SIGNED_OUT_COOKIE_OPTIONS,
	signedOutOnRequest
} from '#lib/server/provider-logout';
import { SIGNED_OUT_COOKIE } from '#lib/local-copies';
import { errorFields, logEvent } from '#lib/server/log';
import { assertOriginConfigured, publicOrigin } from '#lib/server/origin';
import { isLocalLibrary, notLocal } from '#lib/server/local-library';
import { dev } from '$app/env';
import { isForbiddenCrossSiteForm } from '#lib/server/csrf';
import { inSaveOrder, readSaveOrder } from '#lib/server/autosave-order';
import {
	isPageNavigation,
	isReturnablePath,
	rememberReturnTo,
	returnToForForm,
	storeReturnTo
} from '#lib/server/return-to';
import { AUTHORIZE_FIELDS } from '#lib/server/mcp/authorize';

export const init: ServerInit = () => {
	assertOriginConfigured();
};

const PUBLIC_PATHS = new Set([
	// The landing page; the root route shows the library once signed in.
	'/',
	'/login',
	// The two-factor challenge runs before a session exists; it guards itself on
	// the signed challenge cookie.
	'/login/totp',
	// Asking for a sign-in link by email, and using one.
	'/login/link',
	// Signing in through an outside provider, and its return; the callback
	// guards itself on the sealed challenge cookie.
	'/login/oidc',
	'/login/oidc/callback',
	// Connecting the provider to an existing account at its first sign-in;
	// it guards itself on the sealed pending-link cookie.
	'/login/oidc/link',
	// Signing out of a session that already ended (run out, revoked elsewhere):
	// the route still marks it ended, so its device data goes as agreed.
	'/logout',
	// After a sign-out, on the way to the provider's own sign-out page.
	'/logout/provider',
	'/signup',
	'/verify-email',
	'/forgot-password',
	'/reset-password',
	'/cancel-deletion',
	'/confirm-email-change',
	// A guest reviewer's unsubscribe link; it guards itself on the signed
	// token it carries.
	'/review-email-opt-out',
	// Passkey sign-in runs before a session exists; the endpoints guard
	// themselves on the signed challenge cookie.
	'/api/passkeys/signin-options',
	'/api/passkeys/signin',
	// The help pages. The question mark in the bar is there for a guest
	// reviewer and a reader too, and neither has an account.
	'/docs',
	// The public Browse page; it answers 404 itself while Browse is off.
	'/browse',
	// Liveness probe for the reverse proxy and orchestrators; no auth.
	'/healthz'
]);
// Routes that other programs call with their own credential, or with none:
// the MCP endpoint (bearer token only, checked by the route itself) and
// the OAuth endpoints an outside app talks to before and after a writer allows
// it, and the sign-in provider's back-channel logout (a signed logout token).
// The session cookie is not read for these at all, so a browser session can
// never stand in for the credential they ask for.
const NO_SESSION_PATHS = new Set([
	'/api/mcp',
	'/oauth/register',
	'/oauth/token',
	'/oauth/revoke',
	'/login/oidc/backchannel-logout'
]);
const NO_SESSION_PREFIXES = [
	'/.well-known/oauth-authorization-server',
	'/.well-known/oauth-protected-resource'
];

function ignoresSession(pathname: string): boolean {
	return (
		NO_SESSION_PATHS.has(pathname) ||
		NO_SESSION_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix + '/'))
	);
}

// Pages a signed-in user has no reason to see; bounce them home instead.
// The provider callback is not one: connecting a provider from the account
// page returns through it while signed in.
const AUTH_PATHS = new Set(['/login', '/login/link', '/login/oidc', '/login/oidc/link', '/signup']);
// Reader pages are public; assets and export downloads check publication
// state themselves, and review pages guard on the magic-link token.
const PUBLIC_PREFIXES = ['/@', '/assets/', '/artifacts/', '/review/', '/docs/'];

// Set on every response that passes through handle, endpoints included.
// adapter-node serves the built static files (/_app/immutable and static/)
// before handle runs, so those do not get them. The Content-Security-Policy for
// pages (scripts and frame-ancestors) comes from the csp option in vite.config.ts.
// HSTS follows the configured ORIGIN, not the request URL, so a self-hosted
// install without TLS is never pinned to HTTPS: adapter-node can report https
// for a plain-HTTP request when no protocol header is set. It skips
// includeSubDomains because sibling hosts on a self-hoster's domain may not
// serve HTTPS.
function setSecurityHeaders(headers: Headers, url: URL) {
	headers.set('X-Content-Type-Options', 'nosniff');
	headers.set('Referrer-Policy', 'same-origin');
	headers.set('X-Frame-Options', 'DENY');
	// Marks the app's own answers: a 502-504 without it is a gateway's (offline-shell.ts).
	headers.set('X-Codex-App', '1');
	if (new URL(publicOrigin(url)).protocol === 'https:') {
		headers.set('Strict-Transport-Security', 'max-age=31536000');
	}
}

async function postedReturnTo(event: RequestEvent): Promise<string | null> {
	try {
		const form = await event.request.clone().formData();
		return returnToForForm(event.url.pathname, form, AUTHORIZE_FIELDS);
	} catch {
		// Not a form.
		return null;
	}
}

// A redirect thrown from handle bypasses resolve, so it would leave without
// the headers above. A page navigation gets a plain 303 built here instead.
// Data, remote and form-action requests still throw: SvelteKit answers those
// with JSON its client reads, which a plain 303 would break.
async function redirectFromHook(
	event: RequestEvent,
	location: string,
	staleCookie: boolean,
	signedOut: string | null = null
): Promise<Response> {
	const method = event.request.method;
	if (event.isDataRequest || event.isRemoteRequest || (method !== 'GET' && method !== 'HEAD')) {
		// An answer on the consent page from a writer whose sign-in has ended:
		// the app's request is in the form, so it is remembered from there and
		// the writer comes back to the page after signing in.
		if (location === '/login' && method === 'POST' && isReturnablePath(event.url.pathname)) {
			storeReturnTo(event.cookies, await postedReturnTo(event));
		}
		redirect(303, location);
	}
	const headers = new Headers({ location });
	// A page that has to survive sign-in is remembered for afterwards.
	const returnTo =
		location === '/login' && isPageNavigation(event.request)
			? rememberReturnTo(event.cookies, event.url)
			: null;
	if (returnTo) headers.append('set-cookie', returnTo);
	// The stale-session delete is only applied by SvelteKit on its own
	// responses, so it is carried here by hand.
	if (staleCookie) {
		headers.append(
			'set-cookie',
			event.cookies.serialize(SESSION_COOKIE, '', { path: '/', maxAge: 0 })
		);
	}
	if (signedOut) {
		headers.append(
			'set-cookie',
			event.cookies.serialize(SIGNED_OUT_COOKIE, signedOut, SIGNED_OUT_COOKIE_OPTIONS)
		);
	}
	setSecurityHeaders(headers, event.url);
	return new Response(null, { status: 303, headers });
}

export const handle: Handle = async ({ event, resolve }) => {
	event.locals.user = null;
	event.locals.session = null;

	// SvelteKit's own check is off (see vite.config.ts); like it, this one
	// only runs outside the dev server.
	if (
		!dev &&
		isForbiddenCrossSiteForm({
			method: event.request.method,
			contentType: event.request.headers.get('content-type'),
			origin: event.request.headers.get('origin'),
			selfOrigin: event.url.origin,
			pathname: event.url.pathname
		})
	) {
		const message = `Cross-site ${event.request.method} form submissions are forbidden`;
		const headers = new Headers({ 'content-type': 'text/plain' });
		setSecurityHeaders(headers, event.url);
		return new Response(message, { status: 403, headers });
	}

	// A null character in an address or its query would fail in the database.
	if (event.url.href.includes('%00')) {
		const headers = new Headers({ 'content-type': 'text/plain' });
		setSecurityHeaders(headers, event.url);
		return new Response('Bad request', { status: 400, headers });
	}

	if (isLocalLibrary() && notLocal(event.url)) {
		const headers = new Headers({ 'content-type': 'text/plain' });
		setSecurityHeaders(headers, event.url);
		return new Response('Not part of a library on this computer.', { status: 404, headers });
	}

	if (ignoresSession(event.url.pathname)) {
		const response = await resolve(event);
		setSecurityHeaders(response.headers, event.url);
		return response;
	}

	const token = event.cookies.get(SESSION_COOKIE);
	let staleCookie = false;
	// The session an agreed sign-out or deletion ended, whose answer never came.
	let signedOut: string | null = null;
	if (token) {
		const result = await validateSession(db, token);
		if (result) {
			event.locals.user = result.user;
			event.locals.session = result.session;
		} else {
			event.cookies.delete(SESSION_COOKIE, { path: '/' });
			staleCookie = true;
			signedOut = await signedOutOnRequest(db, token);
			if (signedOut) setSignedOut(event.cookies, signedOut);
		}
	}

	// The desktop app signs its window in again when it sees this.
	if (isLocalLibrary() && !event.locals.user && event.url.pathname !== '/healthz') {
		const headers = new Headers({ 'content-type': 'text/plain' });
		setSecurityHeaders(headers, event.url);
		return new Response('Close Codex and open it again.', { status: 401, headers });
	}

	if (
		!event.locals.user &&
		!PUBLIC_PATHS.has(event.url.pathname) &&
		!PUBLIC_PREFIXES.some((prefix) => event.url.pathname.startsWith(prefix))
	) {
		return redirectFromHook(event, '/login', staleCookie, signedOut);
	}
	if (
		event.locals.user &&
		AUTH_PATHS.has(event.url.pathname) &&
		// An emailed sign-in link opened while signed in: the page says which
		// account is signed in rather than dropping the link without a word.
		// Only viewing: using a link still needs a signed-out browser.
		!(
			event.url.pathname === '/login/link' &&
			event.url.searchParams.has('token') &&
			event.request.method === 'GET'
		)
	) {
		return redirectFromHook(event, '/', false);
	}

	const order = event.locals.user ? await readSaveOrder(event.request) : null;
	// Lets the script in app.html load the page again when Back finds it outdated.
	// Only where text saves itself: elsewhere the browser puts back what was typed
	// and not sent. Not one that answers a form, which would be sent again.
	const mark =
		event.request.method === 'GET' &&
		/^\/(stories|universes|notes|account)(\/|$)/.test(event.url.pathname);
	const answer = () =>
		resolve(event, {
			transformPageChunk: ({ html }) =>
				mark ? html.replace('<html lang="en"', '<html lang="en" data-ask-again') : html
		});
	const response = order
		? await inSaveOrder(event.locals.user!.id, order, answer, { signal: event.request.signal })
		: await answer();
	if (!response) {
		// An autosave out of order, or one that waited too long (see inSaveOrder).
		// Either way the form's page reads this empty answer as an error and
		// keeps its change as not saved, to send again with the next save, so
		// one status serves both.
		const headers = new Headers();
		setSecurityHeaders(headers, event.url);
		return new Response(null, { status: 409, headers });
	}
	setSecurityHeaders(response.headers, event.url);
	return response;
};

// Server faults are logged as structured events with a request id; the client
// still gets only SvelteKit's safe message. Kit 3 also passes expected errors
// here: error() throws, invalid remote arguments, and the router's 404s are the
// app working as intended. The framework's other refusals (an upload over
// BODY_SIZE_LIMIT, a POST with no matching action) stay logged, since they
// usually point at a setting or a client bug.
export const handleError: HandleServerError = ({ kind, error, event }) => {
	if (kind === 'app' || kind === 'validation') return;
	if (kind === 'framework' && error.status === 404) return;
	logEvent('error', 'request.error', {
		method: event.request.method,
		path: event.url.pathname,
		...(kind === 'framework'
			? { status: error.status, message: error.message }
			: { status: 500, ...errorFields(error) })
	});
};
