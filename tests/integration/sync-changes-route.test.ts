import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';
import { seedUser } from './seed';

// GET /api/sync/changes: the device's offline copy fills from it.
vi.mock('#lib/server/db', () => import('./mock-db'));

const { db, pool } = (await import('#lib/server/db')) as unknown as { db: Database; pool: pg.Pool };
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { GET } = await import('../../src/routes/api/sync/changes/+server');

let userId: string;

async function get(query: string) {
	const headers: Record<string, string> = {};
	const response = (await GET({
		url: new URL(`http://localhost/api/sync/changes${query}`),
		locals: { user: { id: userId } },
		setHeaders: (set: Record<string, string>) => Object.assign(headers, set)
	} as never)) as Response;
	return { response, headers };
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table users cascade');
	resetRateLimits();
	userId = (await seedUser(db)).id;
});

afterAll(async () => {
	await pool.end();
});

describe('GET /api/sync/changes', () => {
	it("answers the signed-in account's changes, never kept in the browser's cache", async () => {
		const { response, headers } = await get(`?account=${userId}`);
		expect(response.status).toBe(200);
		expect(headers['cache-control']).toBe('no-store');
		expect(await response.json()).toHaveProperty('cursor');
	});

	it("refuses to fill another account's copy with this session's stories", async () => {
		const { response, headers } = await get(`?account=${crypto.randomUUID()}`);
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ wrongAccount: true });
		expect(headers['cache-control']).toBe('no-store');
	});

	it('slows a device that asks too often', async () => {
		let last: Response | undefined;
		for (let i = 0; i < 121; i++) last = (await get('')).response;
		expect(last!.status).toBe(429);
		expect(last!.headers.get('Retry-After')).toMatch(/^\d+$/);
		// 121 requests: longer than the default limit on a busy machine.
	}, 20_000);
});
