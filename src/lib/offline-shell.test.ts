import { describe, expect, it } from 'vitest';
import {
	APP_SHELL_CACHE,
	gatewayDown,
	handling,
	oldShellCaches,
	precachePaths,
	shellAddress,
	shellCacheName
} from './offline-shell';

describe('shell caches', () => {
	it('names one cache per build and deletes only earlier builds of its own', () => {
		const current = shellCacheName('200');
		expect(
			oldShellCaches([shellCacheName('100'), current, 'someone-else', APP_SHELL_CACHE], current)
		).toEqual([shellCacheName('100')]);
	});

	it('puts each file under the base path', () => {
		const files = [{ path: '_app/immutable/a.js' }, { path: '/offline.html' }];
		expect(precachePaths('https://codex.example/', files)).toEqual([
			'/_app/immutable/a.js',
			'/offline.html'
		]);
		expect(precachePaths('https://codex.example/codex/', files)).toEqual([
			'/codex/_app/immutable/a.js',
			'/codex/offline.html'
		]);
	});
});

describe('handling', () => {
	const origin = 'https://codex.example';
	const precached = new Set(['/_app/immutable/a.js']);
	const get = (url: string, mode = 'cors') =>
		handling({ method: 'GET', mode, url }, origin, precached);

	it('serves built files from the cache', () => {
		expect(get(`${origin}/_app/immutable/a.js`)).toBe('cached');
	});

	it('leaves pages to the network, with the offline page as the fallback', () => {
		expect(get(`${origin}/stories/abc`, 'navigate')).toBe('page');
	});

	it('never handles data, API calls, posts or other sites', () => {
		expect(get(`${origin}/stories/abc/__data.json`)).toBe('network');
		expect(get(`${origin}/api/scenes/1`)).toBe('network');
		expect(get(`${origin}/_app/version.json`)).toBe('network');
		expect(
			handling({ method: 'POST', mode: 'navigate', url: `${origin}/login` }, origin, precached)
		).toBe('network');
		expect(get('https://elsewhere.example/_app/immutable/a.js')).toBe('network');
	});
});

describe('gatewayDown', () => {
	const answer = (status: number, headers: Record<string, string> = {}) => ({
		status,
		headers: new Headers(headers)
	});
	it('falls back on a gateway error page, not on the app’s own', () => {
		expect([502, 503, 504].map((status) => gatewayDown(answer(status)))).toEqual([
			true,
			true,
			true
		]);
		expect(gatewayDown(answer(503, { 'x-codex-app': '1' }))).toBe(false);
		// A proxy may add security headers to its own error pages.
		expect(gatewayDown(answer(502, { 'x-frame-options': 'DENY' }))).toBe(true);
		expect(gatewayDown(answer(500))).toBe(false);
	});
});

describe('shell address', () => {
	it('carries the address asked for', () => {
		const asked = new URL('https://codex.example/stories/tale?scene=a&b=1');
		expect(shellAddress('/offline-app', asked)).toBe(
			'/offline-app?from=%2Fstories%2Ftale%3Fscene%3Da%26b%3D1'
		);
	});
});
