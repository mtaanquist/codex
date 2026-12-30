import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { isRedirect } from '@sveltejs/kit';
import type { ResolveOptions } from '@sveltejs/kit/hooks';

// The hook only touches the database to validate a session cookie; these
// requests carry none (or a stale one), so the session check is stubbed.
vi.mock('#lib/server/db', () => ({ db: {} }));
vi.mock('#lib/server/auth', () => ({
	SESSION_COOKIE: 'session',
	validateSession: vi.fn(async () => null)
}));
// Read ORIGIN live so vi.stubEnv can set it per test.
vi.mock('$app/env/private', () => ({
	get ORIGIN() {
		return process.env.ORIGIN || undefined;
	}
}));
vi.mock('#lib/server/provider-logout', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/provider-logout')>()),
	signedOutOnRequest: vi.fn(async () => null)
}));
vi.mock('#lib/server/log', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/log')>()),
	logEvent: vi.fn()
}));

const { validateSession } = await import('#lib/server/auth');
const { logEvent } = await import('#lib/server/log');
const { signedOutOnRequest } = await import('#lib/server/provider-logout');
const { handle, handleError } = await import('./hooks.server');

function request(
	path: string,
	cookie?: string,
	origin = 'http://localhost',
	{
		method = 'GET',
		isDataRequest = false,
		headers = {},
		body
	}: {
		method?: string;
		isDataRequest?: boolean;
		headers?: Record<string, string>;
		body?: string;
	} = {}
) {
	const resolve = vi.fn(async () => new Response('ok'));
	const cookies = {
		// Only the session cookie is set.
		get: vi.fn((name: string) => (name === 'session' ? cookie : undefined)),
		delete: vi.fn(),
		set: vi.fn(),
		serialize: vi.fn((name: string, value: string) => `${name}=${value}; Path=/; Max-Age=0`)
	};
	const url = new URL(`${origin}${path}`);
	const event = {
		url,
		request: new Request(url, { method, headers, body }),
		isDataRequest,
		isRemoteRequest: false,
		cookies,
		locals: {}
	};
	return { event, resolve, cookies };
}

// The outcome of a request: 'resolved' when it reached the route, or the
// redirect target, whether returned as a 303 or thrown for SvelteKit to answer.
async function outcome(path: string, cookie?: string) {
	const { event, resolve } = request(path, cookie);
	let response: Response;
	try {
		response = await handle({ event, resolve } as never);
	} catch (err) {
		if (isRedirect(err)) return `${err.status} ${err.location}`;
		throw err;
	}
	if (response.status === 303) return `303 ${response.headers.get('location')}`;
	expect(resolve).toHaveBeenCalledTimes(1);
	return 'resolved';
}

const PROTECTED = [
	'/api/scenes/2f1c6a7e-3b4d-4c5e-8f90-1a2b3c4d5e6f',
	'/api/notes',
	'/api/passkeys/register-options',
	'/api/universes/u/prose-replace',
	'/admin',
	'/admin/users',
	'/stories/x',
	'/universes/x',
	'/settings',
	// Near misses on the public paths and prefixes.
	'/assets',
	'/assetsX',
	'/assetsX/file',
	'/artifacts',
	'/review',
	'/docsx',
	'/loginx',
	'/signup/extra',
	'/healthz/x'
];

const PUBLIC = [
	'/',
	'/login',
	'/login/totp',
	'/login/link',
	'/signup',
	'/verify-email',
	'/forgot-password',
	'/reset-password',
	'/cancel-deletion',
	'/confirm-email-change',
	'/review-email-opt-out',
	'/api/passkeys/signin-options',
	'/api/passkeys/signin',
	'/docs',
	'/browse',
	'/healthz',
	'/@writer',
	'/@writer/a-story',
	'/assets/2f1c6a7e-3b4d-4c5e-8f90-1a2b3c4d5e6f',
	'/artifacts/abc',
	'/review/token',
	'/docs/getting-started'
];

describe('handle without a session', () => {
	beforeEach(() => {
		vi.mocked(validateSession).mockClear();
	});

	it.each(PROTECTED)('sends %s to the sign-in page', async (path) => {
		expect(await outcome(path)).toBe('303 /login');
	});

	it.each(PUBLIC)('lets %s through', async (path) => {
		expect(await outcome(path)).toBe('resolved');
	});

	it('clears a stale session cookie and still refuses a protected path', async () => {
		const { event, resolve, cookies } = request('/stories/x', 'stale-token');
		const response: Response = await handle({ event, resolve } as never);
		expect(response.status).toBe(303);
		expect(response.headers.get('location')).toBe('/login');
		expect(validateSession).toHaveBeenCalledTimes(1);
		expect(cookies.delete).toHaveBeenCalledWith('session', { path: '/' });
		expect(response.headers.get('set-cookie')).toMatch(/^session=; .*Max-Age=0/);
		expect(resolve).not.toHaveBeenCalled();
	});

	// #2715, #2727: the answer of an agreed sign-out or deletion was lost.
	it('tells a request still carrying an agreed-ended session that it ended', async () => {
		vi.mocked(signedOutOnRequest).mockResolvedValueOnce('s1');
		const { event, resolve, cookies } = request('/stories/x', 'stale-token');
		const response: Response = await handle({ event, resolve } as never);
		expect(response.status).toBe(303);
		expect(cookies.set).toHaveBeenCalledWith('codex-signed-out', 's1', expect.anything());
		expect(response.headers.get('set-cookie')).toMatch(/codex-signed-out=s1/);
	});

	it('has Back load a kept page again only when signed in and not an answered form', async () => {
		const page = readFileSync('src/app.html', 'utf8');
		const marked = async (method: string, signedIn = true) => {
			if (signedIn)
				vi.mocked(validateSession).mockResolvedValueOnce({ user: {}, session: {} } as never);
			const { event, resolve } = request('/', 'token', undefined, { method });
			await handle({ event, resolve } as never);
			const [, options] = resolve.mock.calls[0] as unknown as [unknown, ResolveOptions];
			return String(await options.transformPageChunk!({ html: page, done: true })).includes(
				'<html lang="en" data-ask-again>'
			);
		};
		expect(await marked('GET')).toBe(true);
		expect(await marked('POST')).toBe(false);
		expect(await marked('GET', false)).toBe(false);
	});

	it('passes a sign-out of an ended session to its route', async () => {
		// The route marks the ended session signed out, so its device data goes.
		const { event, resolve, cookies } = request('/logout', 'stale-token', undefined, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: 'agreed-session=x'
		});
		const response: Response = await handle({ event, resolve } as never);
		expect(response.status).toBe(200);
		expect(resolve).toHaveBeenCalledTimes(1);
		expect(cookies.delete).toHaveBeenCalledWith('session', { path: '/' });
	});

	it("passes the provider's logout post to its route without reading the session", async () => {
		const { event, resolve, cookies } = request(
			'/login/oidc/backchannel-logout',
			'some-session-token',
			undefined,
			{
				method: 'POST',
				headers: {
					'content-type': 'application/x-www-form-urlencoded',
					origin: 'https://id.example'
				},
				body: 'logout_token=x'
			}
		);
		const response: Response = await handle({ event, resolve } as never);
		expect(response.status).toBe(200);
		expect(resolve).toHaveBeenCalledTimes(1);
		expect(validateSession).not.toHaveBeenCalled();
		expect(cookies.get).not.toHaveBeenCalled();
	});

	it.each([
		['a data request', { isDataRequest: true }],
		['a form post', { method: 'POST' }]
	])('throws the redirect for %s so SvelteKit answers it', async (_label, options) => {
		const { event, resolve } = request('/stories/x', undefined, undefined, options);
		await expect(handle({ event, resolve } as never)).rejects.toSatisfy(
			(err) => isRedirect(err) && err.location === '/login'
		);
	});

	// #1360: only the writer's own visit to the consent page is remembered for
	// after sign-in. An image, script or frame on another site that loads the page
	// must not choose where the writer lands.
	it.each([
		['a page navigation', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }, true],
		['a browser that sends no fetch metadata', {}, true],
		['an image', { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' }, false],
		['a script fetch', { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }, false],
		['a frame', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }, false]
	])(
		'remembers the consent page only for a navigation: %s',
		async (_label, headers, remembered) => {
			const { event, resolve } = request('/oauth/authorize?client_id=a', undefined, undefined, {
				headers
			});
			const response: Response = await handle({ event, resolve } as never);
			expect(response.status).toBe(303);
			expect(response.headers.get('location')).toBe('/login');
			const cookie = response.headers.get('set-cookie');
			if (remembered) expect(cookie).toMatch(/^return_to=\/oauth\/authorize\?client_id=a;/);
			else expect(cookie).toBeNull();
		}
	);
});

describe('handle with a session', () => {
	beforeEach(() => {
		vi.mocked(validateSession).mockResolvedValue({ user: {}, session: {} } as never);
	});
	afterEach(() => {
		vi.mocked(validateSession).mockResolvedValue(null);
	});

	it.each(['/login', '/login/link', '/signup'])('sends %s to the library', async (path) => {
		expect(await outcome(path, 'live-token')).toBe('303 /');
	});

	// The page says who is signed in instead of dropping the link silently.
	it('lets a sign-in link through', async () => {
		expect(await outcome('/login/link?token=abc', 'live-token')).toBe('resolved');
	});

	it('refuses to use a sign-in link', async () => {
		const { event, resolve } = request('/login/link?token=abc&/use', 'live-token', undefined, {
			method: 'POST'
		});
		await expect(handle({ event, resolve } as never)).rejects.toSatisfy(
			(err) => isRedirect(err) && err.location === '/'
		);
	});
});

// #1946, #1961: autosaves of one form run in the order they were made.
describe('autosave order', () => {
	beforeEach(() => {
		vi.mocked(validateSession).mockImplementation(
			async (_db, token) => ({ user: { id: token }, session: {} }) as never
		);
	});
	afterEach(() => {
		vi.mocked(validateSession).mockReset();
		vi.mocked(validateSession).mockResolvedValue(null);
	});

	function autosave(user: string, body: string) {
		return request('/account/assistant?/saveEmbeddings', user, undefined, {
			method: 'POST',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				'x-sveltekit-action': 'true'
			},
			body
		});
	}
	async function send(user: string, body: string) {
		const { event, resolve } = autosave(user, body);
		const response: Response = await handle({ event, resolve } as never);
		return { response, resolve };
	}

	it('refuses an older save with a 409 that carries the security headers', async () => {
		expect((await send('writer-a', 'autosave-order=hookform.5')).resolve).toHaveBeenCalled();
		const { response, resolve } = await send('writer-a', 'autosave-order=hookform.4');
		expect(resolve).not.toHaveBeenCalled();
		expect(response.status).toBe(409);
		expect(response.headers.get('x-frame-options')).toBe('DENY');
		expect(response.headers.get('x-content-type-options')).toBe('nosniff');
	});

	it("keeps each writer's forms apart", async () => {
		await send('writer-a', 'autosave-order=shared.5');
		expect((await send('writer-b', 'autosave-order=shared.1')).resolve).toHaveBeenCalled();
	});

	it('passes posts without the field, and leaves the body for the action', async () => {
		const { event, resolve } = autosave('writer-a', 'model=m');
		resolve.mockImplementation(async () => new Response(await event.request.text()));
		const response: Response = await handle({ event, resolve } as never);
		expect(await response.text()).toBe('model=m');
		expect(response.headers.get('x-frame-options')).toBe('DENY');
	});
});

describe('security headers', () => {
	async function headersFor(path: string, origin?: string) {
		const { event, resolve } = request(path, undefined, origin);
		const response: Response = await handle({ event, resolve } as never);
		return response.headers;
	}

	it.each(['/', '/healthz', '/assets/2f1c6a7e-3b4d-4c5e-8f90-1a2b3c4d5e6f'])(
		'sets the baseline headers on %s',
		async (path) => {
			const headers = await headersFor(path);
			expect(headers.get('x-content-type-options')).toBe('nosniff');
			expect(headers.get('referrer-policy')).toBe('same-origin');
			expect(headers.get('x-frame-options')).toBe('DENY');
			expect(headers.get('x-codex-app')).toBe('1');
		}
	);

	it('sets them on the signed-out redirect to the sign-in page', async () => {
		const headers = await headersFor('/stories/x', 'https://codex.example');
		expect(headers.get('location')).toBe('/login');
		expect(headers.get('x-frame-options')).toBe('DENY');
		expect(headers.get('x-content-type-options')).toBe('nosniff');
		expect(headers.get('referrer-policy')).toBe('same-origin');
		expect(headers.get('strict-transport-security')).toBe('max-age=31536000');
	});

	it('sets them on the signed-in redirect away from sign-in', async () => {
		vi.mocked(validateSession).mockResolvedValueOnce({ user: {}, session: {} } as never);
		const { event, resolve } = request('/login', 'live-token');
		const response: Response = await handle({ event, resolve } as never);
		expect(response.status).toBe(303);
		expect(response.headers.get('location')).toBe('/');
		expect(response.headers.get('x-frame-options')).toBe('DENY');
		expect(response.headers.get('set-cookie')).toBeNull();
	});

	describe('HSTS', () => {
		afterEach(() => {
			vi.unstubAllEnvs();
		});

		it('is sent when ORIGIN is https, whatever the request protocol', async () => {
			vi.stubEnv('ORIGIN', 'https://codex.example');
			expect((await headersFor('/', 'http://codex.example')).get('strict-transport-security')).toBe(
				'max-age=31536000'
			);
			expect(
				(await headersFor('/', 'https://codex.example')).get('strict-transport-security')
			).toBe('max-age=31536000');
		});

		// adapter-node 6 reports https for a plain-HTTP request when no protocol
		// header is configured; HSTS there would pin the browser for a year.
		it('is not sent when ORIGIN is http, even if the request looks like https', async () => {
			vi.stubEnv('ORIGIN', 'http://localhost:3000');
			expect(
				(await headersFor('/', 'https://localhost:3000')).get('strict-transport-security')
			).toBeNull();
			expect(
				(await headersFor('/', 'http://localhost:3000')).get('strict-transport-security')
			).toBeNull();
		});
	});
});

describe('handleError', () => {
	const event = { request: { method: 'GET' }, url: new URL('http://localhost/stories/x') };

	beforeEach(() => {
		vi.mocked(logEvent).mockClear();
	});

	it('logs the stack of a server fault', () => {
		const error = new Error('boom');
		handleError({ kind: 'unknown', error, event } as never);
		expect(logEvent).toHaveBeenCalledWith(
			'error',
			'request.error',
			expect.objectContaining({ status: 500, message: 'boom', stack: error.stack })
		);
	});

	it('logs framework refusals other than 404', () => {
		handleError({
			kind: 'framework',
			error: { status: 413, message: 'Payload Too Large' },
			event
		} as never);
		expect(logEvent).toHaveBeenCalledWith(
			'error',
			'request.error',
			expect.objectContaining({ status: 413, message: 'Payload Too Large' })
		);
	});

	it('does not log expected errors', () => {
		handleError({ kind: 'app', error: { status: 403, message: 'Forbidden' }, event } as never);
		handleError({
			kind: 'framework',
			error: { status: 404, message: 'Not Found' },
			event
		} as never);
		handleError({
			kind: 'validation',
			error: { status: 400, message: 'Bad Request' },
			issues: [],
			event
		} as never);
		expect(logEvent).not.toHaveBeenCalled();
	});
});

describe('a library on this computer', () => {
	beforeEach(() => vi.stubEnv('LOCAL_LIBRARY', '1'));
	afterEach(() => vi.unstubAllEnvs());

	async function status(path: string, method = 'GET', signedIn = false) {
		if (signedIn) {
			vi.mocked(validateSession).mockResolvedValueOnce({
				user: { id: 'u1' },
				session: { id: 's1' }
			} as never);
		}
		const { event, resolve } = request(path, signedIn ? 'token' : undefined, undefined, { method });
		return (await handle({ event, resolve } as never)).status;
	}

	it.each([
		'/login',
		'/login/link',
		'/logout',
		'/signup',
		'/admin/users',
		'/browse',
		'/@writer',
		'/review/token',
		'/oauth/authorize',
		'/.well-known/oauth-protected-resource'
	])('has no %s', async (path) => {
		expect(await status(path)).toBe(404);
	});

	it('refuses the forms about signing in and deletion on every account page', async () => {
		expect(await status('/account/security?/changePassword', 'POST', true)).toBe(404);
		expect(await status('/account/apps?/deleteAccount', 'POST', true)).toBe(404);
	});

	it('takes the export and token forms', async () => {
		expect(await status('/account/security', 'GET', true)).toBe(200);
		expect(await status('/account/security?/requestExport', 'POST', true)).toBe(200);
		expect(await status('/account/apps?/createToken', 'POST', true)).toBe(200);
	});

	it('answers a window that is not signed in with 401, not the sign-in page', async () => {
		expect(await status('/')).toBe(401);
		expect(await status('/stories/x')).toBe(401);
		expect(await status('/healthz')).toBe(200);
	});

	it('serves the signed-in writer', async () => {
		expect(await status('/stories/x', 'GET', true)).toBe(200);
	});
});
