import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { chapters, stories, universes, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// The narrate endpoint against the test database, with no asset bucket set
// up: it says why narrating is not offered, and never queues a job.

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});
const queueNarration = vi.fn(async () => 'job-1');
vi.mock('#lib/server/jobs', () => ({ queueNarration }));

process.env.APP_SECRET = process.env.APP_SECRET || 'speech-narrate-route-secret';

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { encryptSecret } = await import('#lib/server/crypto');
const { NO_BUCKET_MESSAGE } = await import('#lib/server/tts/narrate');
const route = await import('../../src/routes/api/speech/narrate/+server');

let ownerId: string;
let strangerId: string;
let storyId: string;
let otherChapterId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	queueNarration.mockClear();
	await pool.query('truncate table chapters, scenes, stories, universes, users cascade');
	const [owner] = await db
		.insert(users)
		.values({ email: 'nr@example.com', displayName: 'N', passwordHash: 'x', role: 'user' })
		.returning();
	ownerId = owner.id;
	const [stranger] = await db
		.insert(users)
		.values({ email: 'nr2@example.com', displayName: 'N2', passwordHash: 'x', role: 'user' })
		.returning();
	strangerId = stranger.id;
	await db
		.update(users)
		.set({
			voiceConfig: {
				provider: 'elevenlabs',
				endpoint: 'https://api.elevenlabs.io',
				apiKeyEnc: encryptSecret('sk-key'),
				voice: { id: 'voice-1', name: 'Narrator' }
			}
		})
		.where(eq(users.id, ownerId));
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	const [story] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId, title: 'S' })
		.returning();
	storyId = story.id;
	const [other] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId, title: 'Other' })
		.returning();
	const [chapter] = await db
		.insert(chapters)
		.values({ storyId: other.id, position: 0, title: 'C' })
		.returning();
	otherChapterId = chapter.id;
});

afterAll(async () => {
	await pool.end();
});

const cookies = { get: () => undefined };

async function get(query: Record<string, string>, user = ownerId) {
	const url = new URL(`http://codex.test/api/speech/narrate?${new URLSearchParams(query)}`);
	try {
		return (await route.GET({ url, locals: { user: { id: user } }, cookies } as never)) as Response;
	} catch (err) {
		return err as { status: number; body: { message: string } };
	}
}

async function post(body: Record<string, unknown>, user = ownerId) {
	const request = new Request('http://codex.test/api/speech/narrate', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
	try {
		return (await route.POST({
			request,
			locals: { user: { id: user } },
			cookies
		} as never)) as Response;
	} catch (err) {
		return err as { status: number; body: { message: string } };
	}
}

describe('/api/speech/narrate', () => {
	it('says why narrating is not offered without a bucket, and queues nothing', async () => {
		const res = (await get({ storyId })) as Response;
		expect(await res.json()).toEqual({ available: false, message: NO_BUCKET_MESSAGE });
		const refused = (await post({ storyId, expect: { voiceKey: 'k', price: null } })) as {
			status: number;
			body: { message: string };
		};
		expect(refused.status).toBe(400);
		expect(refused.body.message).toBe(NO_BUCKET_MESSAGE);
		expect(queueNarration).not.toHaveBeenCalled();
	});

	it("refuses another writer's story and a chapter from another story", async () => {
		expect(((await get({ storyId }, strangerId)) as { status: number }).status).toBe(404);
		expect(((await get({ storyId, chapterId: otherChapterId })) as { status: number }).status).toBe(
			404
		);
		expect(((await get({})) as { status: number }).status).toBe(400);
	});
});
