import { isRedirect } from '@sveltejs/kit';
import type { FakeProvider } from './fake-oidc-provider';

// Shared by the oidc-*.test.ts files: provider settings, a cookie jar for
// route events, and running a handler that answers with a redirect.

/** Points the app at `p` (or at no provider), clearing every other OIDC_*
 * setting first; `env` adds or overrides settings when a provider is set. */
export function configureOidc(
	oidc: { resetOidcDiscovery(): void },
	p: FakeProvider | null,
	env: Record<string, string> = {}
) {
	for (const key of Object.keys(process.env)) {
		if (key.startsWith('OIDC_')) delete process.env[key];
	}
	if (p) {
		process.env.OIDC_ISSUER = p.issuer;
		process.env.OIDC_CLIENT_ID = p.clientId;
		if (p.clientSecret) process.env.OIDC_CLIENT_SECRET = p.clientSecret;
		process.env.OIDC_NAME = 'Test ID';
		Object.assign(process.env, env);
	}
	oidc.resetOidcDiscovery();
}

// Keeps the options each cookie was last set and deleted with, so a test can
// check the two match (a delete on another path leaves the cookie in place).
export function cookieJar(initial: Record<string, string> = {}) {
	const store = new Map(Object.entries(initial));
	const setWith = new Map<string, unknown>();
	const deletedWith = new Map<string, unknown>();
	return {
		store,
		setWith,
		deletedWith,
		get: (name: string) => store.get(name),
		set: (name: string, value: string, options?: unknown) => {
			store.set(name, value);
			setWith.set(name, options);
		},
		delete: (name: string, options?: unknown) => {
			store.delete(name);
			deletedWith.set(name, options);
		}
	};
}
export type Jar = ReturnType<typeof cookieJar>;

/** Runs a route handler that must redirect, and returns where to. */
export async function redirectFrom(handler: unknown, ev: unknown): Promise<string> {
	try {
		await (handler as (e: unknown) => Promise<unknown>)(ev);
	} catch (err) {
		if (isRedirect(err)) return err.location;
		throw err;
	}
	throw new Error('expected a redirect');
}
