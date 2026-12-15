import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';

import type { Database } from '../../src/lib/server/auth';
import { reserveSpeech } from '../../src/lib/server/tts/usage';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedEmbeddings, seedUser } from './seed';

process.env.APP_SECRET = process.env.APP_SECRET || 'account-usage-test-secret';

const { accountUsage } = await import('../../src/lib/server/account-usage');
const { recordAssistantUsage, USAGE_PAGE_SIZE } = await import('../../src/lib/server/llm/usage');

// The account Usage page's loader (#2224): one section per source, each priced
// with its own price list and paged on its own.

let pool: pg.Pool;
let db: Database;
let userId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table assistant_usage, speech_usage, app_settings, users cascade');
	const user = await seedUser(db, { email: 'w@example.com', displayName: 'Wren' });
	userId = user.id;
});

afterAll(async () => {
	await pool.end();
});

// The Assistant prices 'shared-model' at $2/$10 per million; the embeddings
// model of the same name costs $0.10 per million.
async function configure() {
	await pool.query(`update users set llm_config = $2 where id = $1`, [
		userId,
		JSON.stringify({
			enabled: true
		})
	]);
	await pool.query(
		`with made as (
		   insert into connection_profiles (type, user_id, name, provider, endpoint, models)
		   values ('assistant', $1, 'Assistant', 'custom', 'https://api.example.com/v1', $2) returning id)
		 update users set assistant_profile_id = made.id from made where users.id = $1`,
		[
			userId,
			JSON.stringify({ 'shared-model': { priceManual: { prompt: 0.000002, completion: 0.00001 } } })
		]
	);
	await seedEmbeddings(db, userId, {
		endpoint: 'https://embed.example.com/v1',
		model: 'shared-model',
		pricePerToken: 0.0000001
	});
}

function source(list: Awaited<ReturnType<typeof accountUsage>>, id: string) {
	const found = list.find((s) => s.id === id);
	if (!found) throw new Error(`no ${id} source`);
	return found;
}

describe('accountUsage', () => {
	it('names the connection of an Assistant request, or the provider of an older row', async () => {
		await configure();
		const profileId = (
			await pool.query('select assistant_profile_id as id from users where id = $1', [userId])
		).rows[0].id;
		await recordAssistantUsage(db, { userId, role: 'chat', provider: 'deepseek', model: 'm' });
		await recordAssistantUsage(db, { userId, role: 'chat', profileId, model: 'm' });
		await recordAssistantUsage(db, { userId, role: 'chat', model: 'm' });
		const rows = source(await accountUsage(db, userId), 'assistant').rows;
		expect(rows.map((r) => r.connection).sort()).toEqual(['Assistant', 'DeepSeek', null].sort());
	});

	it('names the connection of an embeddings request, and none for an older row', async () => {
		await configure();
		const profileId = (
			await pool.query('select assistant_profile_id as id from users where id = $1', [userId])
		).rows[0].id;
		await recordAssistantUsage(db, { userId, role: 'embeddings', profileId, model: 'e' });
		await recordAssistantUsage(db, { userId, role: 'embeddings', provider: 'openai', model: 'e' });
		const rows = source(await accountUsage(db, userId), 'embeddings').rows;
		expect(rows.map((r) => r.connection).sort()).toEqual(['Assistant', null].sort());
	});

	it('lists Assistant and embeddings requests apart, each with its own totals', async () => {
		await configure();
		await recordAssistantUsage(db, {
			userId,
			role: 'chat',
			model: 'shared-model',
			usage: { promptTokens: 100000, completionTokens: 20000 }
		});
		await recordAssistantUsage(db, {
			userId,
			role: 'embeddings',
			provider: 'custom',
			model: 'shared-model',
			usage: { promptTokens: 500000, completionTokens: 0 }
		});
		const usage = await accountUsage(db, userId);
		expect(usage.map((s) => [s.id, s.unit])).toEqual([
			['assistant', 'tokens'],
			['embeddings', 'tokens-sent'],
			['voice', 'characters']
		]);

		const assistant = source(usage, 'assistant');
		expect(assistant.rows.map((r) => r.role)).toEqual(['chat']);
		expect(assistant.totals).toMatchObject({ requests: 1, promptTokens: 100000 });
		// 100,000 sent at $2 and 20,000 received at $10 per million.
		expect(assistant.rows[0].costUsd).toBeCloseTo(0.4);
		expect(assistant.costPhrase).toBe('about $0.40');

		// With no price stored on the row, the embeddings price applies, not the
		// Assistant's price for a model of the same name.
		const embeddings = source(usage, 'embeddings');
		expect(embeddings.rows.map((r) => r.role)).toEqual(['embeddings']);
		expect(embeddings.totals).toMatchObject({ requests: 1, promptTokens: 500000 });
		expect(embeddings.rows[0].costUsd).toBeCloseTo(0.05);
		expect(embeddings.costPhrase).toBe('about $0.05');
		expect(source(usage, 'voice')).toMatchObject({ rows: [], costPhrase: null });
	});

	it('records no connection for one deleted since it was read', async () => {
		const reserved = await reserveSpeech(db, {
			userId,
			sceneId: null,
			profileId: randomUUID(),
			provider: 'elevenlabs',
			model: 'm',
			voiceId: 'v',
			characters: 10,
			timeZone: 'UTC'
		});
		expect(reserved.ok).toBe(true);
		const { rows } = await pool.query('select profile_id from speech_usage where user_id = $1', [
			userId
		]);
		expect(rows).toEqual([{ profile_id: null }]);
	});

	it('names the voice connection a request went to', async () => {
		const {
			rows: [profile]
		} = await pool.query(
			`insert into connection_profiles (type, user_id, name, provider, endpoint)
			 values ('narration', $1, 'My voices', 'elevenlabs', 'https://api.elevenlabs.io') returning id`,
			[userId]
		);
		await pool.query(
			`insert into speech_usage (user_id, profile_id, provider, model, voice_id, characters, estimated)
			 values ($1, $2, 'elevenlabs', 'm', 'v', 10, false)`,
			[userId, profile.id]
		);
		const voice = source(await accountUsage(db, userId), 'voice');
		expect(voice.rows[0].connection).toBe('My voices');
	});

	// #2248: narration and listening, from speech_usage.
	it('lists voice requests in characters, at the cost stored on each', async () => {
		await pool.query(
			`insert into speech_usage
			   (user_id, provider, model, voice_id, characters, estimated, price_per_1k_chars_usd, cost_usd, created_at)
			 values ($1, 'elevenlabs', 'priced', 'v', 2000, false, 0.15, 0.3, now() - interval '2 minutes'),
			        ($1, 'openai-compatible', 'free', 'v', 500, true, null, null, now() - interval '1 minute'),
			        ($1, 'elevenlabs', 'old', 'v', 9000, false, 0.15, 1.35, now() - interval '40 days')`,
			[userId]
		);
		const voice = source(await accountUsage(db, userId), 'voice');
		expect(voice.rows.map((r) => [r.model, r.characters, r.estimated, r.costUsd])).toEqual([
			['free', 500, true, null],
			['priced', 2000, false, 0.3],
			['old', 9000, false, 1.35]
		]);
		expect(voice.rows[0]).toMatchObject({ role: 'voice', promptTokens: null, connection: null });
		// Thirty-day totals leave the 40-day-old row out.
		expect(voice.totals).toMatchObject({ requests: 2, characters: 2500, estimatedRequests: 1 });
		expect(voice.costPhrase).toBe('about $0.30, and some requests could not be priced');
	});

	it('pages voice requests on their own', async () => {
		await pool.query(
			`insert into speech_usage (user_id, provider, model, voice_id, characters, created_at)
			 select $1, 'elevenlabs', 'm', 'v', 10, now() - (n || ' minutes')::interval
			 from generate_series(1, $2::int) n`,
			[userId, USAGE_PAGE_SIZE + 1]
		);
		const usage = await accountUsage(db, userId, { voice: 1 });
		const voice = source(usage, 'voice');
		expect(voice).toMatchObject({ page: 1, hasMore: false });
		expect(voice.rows).toHaveLength(1);
		expect(voice.totals.requests).toBe(USAGE_PAGE_SIZE + 1);
		expect(source(usage, 'assistant').page).toBe(0);
	});

	it('leaves out the voice requests of other accounts', async () => {
		const other = await seedUser(db, { email: 'o@example.com', displayName: 'Other' });
		await pool.query(
			`insert into speech_usage (user_id, provider, model, voice_id, characters)
			 values ($1, 'elevenlabs', 'm', 'v', 10)`,
			[other.id]
		);
		const voice = source(await accountUsage(db, userId), 'voice');
		expect(voice.rows).toEqual([]);
		expect(voice.totals.requests).toBe(0);
	});

	it('prices a row at the price stored on it, and leaves one with no counts unpriced', async () => {
		await configure();
		await recordAssistantUsage(db, {
			userId,
			role: 'embeddings',
			model: 'old-model',
			usage: { promptTokens: 1000000, completionTokens: 0 },
			price: { prompt: 0.00000002, completion: 0 }
		});
		await recordAssistantUsage(db, { userId, role: 'embeddings', model: 'shared-model' });
		const embeddings = source(await accountUsage(db, userId), 'embeddings');
		const byModel = Object.fromEntries(embeddings.rows.map((r) => [r.model, r]));
		expect(byModel['old-model'].costUsd).toBeCloseTo(0.02);
		expect(byModel['shared-model']).toMatchObject({ promptTokens: null, costUsd: null });
		expect(embeddings.costPhrase).toBe('about $0.02, and some requests could not be priced');
	});

	it('pages each source on its own', async () => {
		await pool.query(
			`insert into assistant_usage (user_id, role, model, prompt_tokens, completion_tokens, created_at)
			 select $1, 'chat', 'm', 1, 1, now() - (n || ' minutes')::interval
			 from generate_series(1, $2::int) n`,
			[userId, USAGE_PAGE_SIZE + 1]
		);
		await recordAssistantUsage(db, { userId, role: 'embeddings', model: 'e' });
		const usage = await accountUsage(db, userId, { assistant: 1 });
		const assistant = source(usage, 'assistant');
		expect(assistant).toMatchObject({ page: 1, hasMore: false });
		expect(assistant.rows).toHaveLength(1);
		expect(assistant.totals.requests).toBe(USAGE_PAGE_SIZE + 1);
		const embeddings = source(usage, 'embeddings');
		expect(embeddings).toMatchObject({ page: 0, hasMore: false });
		expect(embeddings.rows).toHaveLength(1);
		// No price list at all: nothing is priced.
		expect(assistant.costPhrase).toBeNull();
		expect(embeddings.rows[0].costUsd).toBeNull();
	});
});
