import { describe, it, expect, vi } from 'vitest';
import { isHttpError } from '@sveltejs/kit';
import { MAX_BASE_HASHES, storedFingerprint } from '#lib/scene-saver';
import { textHash } from '#lib/text-hash';
import { SAVE_PROTOCOL, SAVE_PROTOCOL_HEADER, saveProtocolHeaders } from '#lib/save-protocol';

// Only the request checks are under test; the scene lookup and save are stubbed.
vi.mock('#lib/server/db', () => ({ db: {} }));
vi.mock('#lib/server/scene-access', () => ({
	ownedScene: async () => ({ id: 'scene', bodyMd: 'Words.', title: 'Gate' }),
	sceneInTrash: async () => null
}));
vi.mock('#lib/server/jobs', () => ({ queueSceneMentions: async () => {} }));
const rateLimitWrites = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/write-guard', () => ({ rateLimitWrites }));
vi.mock('#lib/server/scene-save', () => ({
	saveSceneBody: async () => ({ ok: true, bodyChanged: false, wordCount: 1 })
}));
vi.mock('#lib/server/scene-status', () => ({ setSceneStatus: async () => true }));

const { GET, PUT } = await import('./+server');

async function statusFor(
	baseHashes: string[],
	fields: { bodyMd?: string; title?: string; order?: unknown; account?: unknown } = {}
): Promise<number> {
	const body = JSON.stringify({ bodyMd: 'Words.', baseHashes, ...fields });
	const event = {
		params: { id: 'scene' },
		locals: { user: { id: 'user' } },
		request: new Request('http://localhost/api/scenes/scene', { method: 'PUT', body })
	};
	try {
		return ((await PUT(event as never)) as Response).status;
	} catch (err) {
		if (isHttpError(err)) return err.status;
		throw err;
	}
}

const hashes = (n: number) => Array.from({ length: n }, (_, i) => textHash(`text ${i}`));

describe('scene save fingerprints', () => {
	it('accepts as many fingerprints as the editor may send', async () => {
		expect(await statusFor(hashes(MAX_BASE_HASHES))).toBe(200);
	});

	it('refuses more than that', async () => {
		expect(await statusFor(hashes(MAX_BASE_HASHES + 1))).toBe(400);
	});

	it('refuses one no editor could have sent', async () => {
		expect(await statusFor(['not a fingerprint'])).toBe(400);
		expect(await statusFor([textHash('a'), 'x'.repeat(32)])).toBe(400);
	});
});

describe('scene save order', () => {
	it('takes a numbered save, or none, and refuses a malformed number', async () => {
		expect(await statusFor(hashes(1), { order: { source: 'editor-copy-1', seq: 3 } })).toBe(200);
		expect(await statusFor(hashes(1))).toBe(200);
		expect(await statusFor(hashes(1), { order: { source: 'editor-copy-1', seq: -1 } })).toBe(400);
		expect(await statusFor(hashes(1), { order: 'late' })).toBe(400);
	});
});

describe('scene save account', () => {
	it('refuses only another account named, before the rate limit counts it', async () => {
		rateLimitWrites.mockClear();
		expect(await statusFor(hashes(1), { account: 'someone-else' })).toBe(409);
		expect(rateLimitWrites).not.toHaveBeenCalled();
		// Missing or unreadable: no account named, so the save goes on.
		for (const account of [undefined, null, 5, { id: 'x' }])
			expect(await statusFor(hashes(1), { account })).toBe(200);
		expect(await statusFor(hashes(1), { account: 'user' })).toBe(200);
		expect(rateLimitWrites).toHaveBeenCalledTimes(5);
	});
});

describe('scene save text', () => {
	// Postgres text cannot hold one; the save is refused before the query.
	it('refuses a null character in the body or the title', async () => {
		expect(await statusFor(hashes(1), { bodyMd: 'Wor\u0000ds.' })).toBe(400);
		expect(await statusFor(hashes(1), { title: 'Ti\u0000tle' })).toBe(400);
	});

	it('refuses a title past the limit', async () => {
		expect(await statusFor(hashes(1), { title: 'x'.repeat(500) })).toBe(200);
		expect(await statusFor(hashes(1), { title: 'x'.repeat(501) })).toBe(400);
	});
});

describe('scene text check', () => {
	const headers: Record<string, string> = {};
	const get = async (known: string) =>
		await (
			(await GET({
				params: { id: 'scene' },
				url: new URL(`http://localhost/api/scenes/scene?known=${known}`),
				locals: { user: { id: 'user' } },
				setHeaders: (set: Record<string, string>) => Object.assign(headers, set)
			} as never)) as Response
		).json();

	it('is never kept in the browser cache', async () => {
		await get('');
		expect(headers['cache-control']).toBe('no-store');
	});

	it('leaves the text out when the editor already holds it', async () => {
		expect(await get(storedFingerprint('Gate', 'Words.'))).toEqual({ unchanged: true });
		expect(await get(storedFingerprint('Gate', 'Older words.'))).toEqual({
			bodyMd: 'Words.',
			title: 'Gate'
		});
	});
});

describe('scene save from a page of another save protocol', () => {
	const save = async (headers: Record<string, string>) => {
		const event = {
			params: { id: 'scene' },
			locals: { user: { id: 'user' } },
			request: new Request('http://localhost/api/scenes/scene', {
				method: 'PUT',
				headers,
				body: JSON.stringify({ bodyMd: 'Words.', baseHashes: hashes(1) })
			})
		};
		try {
			return ((await PUT(event as never)) as Response).status;
		} catch (err) {
			if (isHttpError(err)) return err.status;
			throw err;
		}
	};

	it('refuses a page of another save protocol, and takes this one or none', async () => {
		expect(await save({ [SAVE_PROTOCOL_HEADER]: String(SAVE_PROTOCOL - 1) })).toBe(412);
		expect(await save(saveProtocolHeaders)).toBe(200);
		// MCP and scripts send none.
		expect(await save({})).toBe(200);
	});
});
