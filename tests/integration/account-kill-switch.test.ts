import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// The Assistant kill switch, called as the real account action against the
// test database: engaging it also stops the writer's index jobs (#1965).

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

const cancelEmbeddingsJobs = vi.fn(async () => 0);
vi.mock('#lib/server/jobs', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/jobs')>()),
	cancelEmbeddingsJobs
}));

process.env.APP_SECRET = process.env.APP_SECRET || 'account-kill-switch-secret';

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { accountLlmView } = await import('#lib/server/llm/config');
const { actions } = await import('../../src/routes/account/[[section]]/+page.server');

let userId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table users cascade');
	const [user] = await db
		.insert(users)
		.values({
			email: 'kill-switch@example.com',
			displayName: 'K',
			passwordHash: 'x',
			role: 'user',
			llmConfig: { enabled: true, provider: 'custom', endpoint: 'http://local/v1' }
		})
		.returning({ id: users.id });
	userId = user.id;
	cancelEmbeddingsJobs.mockClear();
});

afterAll(async () => {
	await pool.end();
});

function toggle(engaged: boolean) {
	const form = new FormData();
	if (engaged) form.set('killSwitch', 'on');
	const run = actions.toggleAssistant as (event: unknown) => Promise<unknown>;
	return run({ request: { formData: async () => form }, locals: { user: { id: userId } } });
}

describe('toggleAssistant', () => {
	it('stops the index jobs when the kill switch is engaged', async () => {
		expect(await toggle(true)).toMatchObject({ saved: true });
		expect((await accountLlmView(db, userId)).enabled).toBe(false);
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
	});

	it('leaves them alone when the kill switch is released', async () => {
		expect(await toggle(false)).toMatchObject({ saved: true });
		expect((await accountLlmView(db, userId)).enabled).toBe(true);
		expect(cancelEmbeddingsJobs).not.toHaveBeenCalled();
	});
});
