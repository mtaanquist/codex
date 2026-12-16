import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// Connection profiles: ownership, the key kept out of every view, delete
// while in use, a base URL change, and migration 0158 carrying each old
// settings shape over (on a database of its own, migrated to 0157 first).

process.env.APP_SECRET = process.env.APP_SECRET || 'connection-profiles-test-secret';

const profiles = await import('../../src/lib/server/connection-profiles');
const { encryptSecret } = await import('../../src/lib/server/crypto');
const { saveVoiceSettings } = await import('../../src/lib/server/tts/settings');
const { saveEgressPolicy } = await import('../../src/lib/server/llm/egress');

const KEY = 'sk-profile-secret-123';

let pool: pg.Pool;
let db: Database;

async function addUser(email: string): Promise<string> {
	const { rows } = await pool.query(
		`insert into users (email, display_name, password_hash, role) values ($1, 'W', 'x', 'user') returning id`,
		[email]
	);
	return rows[0].id;
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

afterAll(async () => {
	await pool?.query(`delete from app_settings where key = 'llm-egress'`);
	await pool?.end();
});

describe('connection profiles', () => {
	let wren: string;
	let tam: string;

	beforeEach(async () => {
		await pool.query('truncate table users cascade');
		wren = await addUser('wren@example.com');
		tam = await addUser('tam@example.com');
		// The servers here are on this machine; the egress check has its own test.
		await saveEgressPolicy(db, { policy: 'open', allowlist: [] });
	});

	it("refuses a base URL the site's egress policy would refuse", async () => {
		const local = await custom(wren, 'Before');
		if (!local.ok) throw new Error(local.reason);
		await saveEgressPolicy(db, { policy: 'block-private', allowlist: [] });
		// A copy keeps the source's server, so that server is checked too.
		expect(await profiles.duplicateProfile(db, wren, local.id, { name: 'Copy' })).toMatchObject({
			ok: false,
			reason: expect.stringMatching(/private or local network/)
		});
		expect(await custom(wren)).toMatchObject({
			ok: false,
			reason: expect.stringMatching(/private or local network/)
		});
		await saveEgressPolicy(db, { policy: 'allowlist', allowlist: ['models.example'] });
		const made = await custom(wren, 'Listed', 'https://models.example/v1');
		if (!made.ok) throw new Error(made.reason);
		expect(
			await profiles.updateProfile(db, wren, made.id, { endpoint: 'https://other.example/v1' })
		).toMatchObject({ ok: false, reason: expect.stringMatching(/Allowed hosts/) });
		expect(
			await profiles.duplicateProfile(db, wren, made.id, {
				name: 'Copy',
				endpoint: 'https://other.example/v1'
			})
		).toMatchObject({ ok: false });
	});

	const custom = (userId: string, name = 'Local', endpoint = 'http://localhost:1234/v1') =>
		profiles.createProfile(db, userId, {
			type: 'assistant',
			name,
			provider: 'custom',
			endpoint,
			apiKey: KEY,
			models: { m: { priceManual: { prompt: 1, completion: 2 }, context: 8000, vision: true } }
		});

	it('creates a profile and never shows its key', async () => {
		const made = await custom(wren);
		expect(made.ok).toBe(true);
		const [view] = await profiles.listProfiles(db, wren);
		expect(view).toMatchObject({ name: 'Local', hasKey: true, inUse: false });
		expect(view.models.m).toEqual({
			priceManual: { prompt: 1, completion: 2 },
			context: 8000,
			vision: true
		});
		expect(JSON.stringify(view)).not.toContain(KEY);
		expect(JSON.stringify(view)).not.toMatch(/apiKey/);
		// Stored encrypted.
		const { rows } = await pool.query('select api_key_enc from connection_profiles');
		expect(rows[0].api_key_enc).not.toContain(KEY);
	});

	it('refuses an unknown provider, a taken name and a preset base URL change', async () => {
		expect(
			await profiles.createProfile(db, wren, { type: 'narration', name: 'X', provider: 'openai' })
		).toMatchObject({ ok: false });
		await custom(wren);
		expect(await custom(wren)).toMatchObject({ ok: false, reason: expect.stringMatching(/name/) });
		const claude = await profiles.createProfile(db, wren, {
			type: 'assistant',
			name: 'Claude',
			provider: 'anthropic',
			endpoint: 'http://evil.example'
		});
		if (!claude.ok) throw new Error(claude.reason);
		const [view] = await profiles.listProfiles(db, wren, 'assistant');
		expect(view.endpoint).toBe('https://api.anthropic.com');
		expect(
			await profiles.updateProfile(db, wren, claude.id, { endpoint: 'http://evil.example' })
		).toMatchObject({ ok: false });
	});

	it("keeps a writer out of another writer's profiles", async () => {
		const made = await custom(wren);
		if (!made.ok) throw new Error(made.reason);
		expect(await profiles.listProfiles(db, tam)).toEqual([]);
		expect(await profiles.setUseProfile(db, tam, 'assistant', made.id)).toMatchObject({
			ok: false
		});
		expect(await profiles.updateProfile(db, tam, made.id, { name: 'Mine' })).toMatchObject({
			ok: false
		});
		expect(await profiles.duplicateProfile(db, tam, made.id, { name: 'Copy' })).toMatchObject({
			ok: false
		});
		expect(await profiles.deleteProfile(db, tam, made.id)).toMatchObject({ ok: false });
		// Even written past the code, the use only resolves to its own writer's profile.
		await pool.query('update users set assistant_profile_id = $1 where id = $2', [made.id, tam]);
		expect(await profiles.resolveUseProfile(db, tam, 'assistant')).toBeNull();
	});

	it('points a use at a profile of its type only, and resolves its key', async () => {
		const made = await custom(wren);
		if (!made.ok) throw new Error(made.reason);
		expect(await profiles.setUseProfile(db, wren, 'embeddings', made.id)).toMatchObject({
			ok: false
		});
		await expect(
			pool.query('update users set embeddings_profile_id = $1 where id = $2', [made.id, wren])
		).rejects.toThrow(/foreign key/);
		expect(await profiles.setUseProfile(db, wren, 'assistant', made.id)).toEqual({ ok: true });
		const resolved = await profiles.resolveUseProfile(db, wren, 'assistant');
		expect(resolved).toMatchObject({ id: made.id, apiKey: KEY });
		expect(await profiles.useProfile(db, wren, 'assistant')).not.toHaveProperty('apiKey');
	});

	it('refuses to delete a profile in use, unless a replacement is picked', async () => {
		const one = await custom(wren, 'One');
		const two = await custom(wren, 'Two');
		if (!one.ok || !two.ok) throw new Error('not made');
		await profiles.setUseProfile(db, wren, 'assistant', one.id);
		expect(await profiles.deleteProfile(db, wren, one.id)).toMatchObject({
			ok: false,
			inUse: true
		});
		expect(await profiles.deleteProfile(db, wren, one.id, two.id)).toEqual({ ok: true });
		expect((await profiles.useProfile(db, wren, 'assistant'))?.id).toBe(two.id);
		// Null leaves the use on none.
		expect(await profiles.deleteProfile(db, wren, two.id, null)).toEqual({ ok: true });
		expect(await profiles.useProfile(db, wren, 'assistant')).toBeNull();
	});

	it('resolves a profile with its key for its owner only', async () => {
		const made = await custom(wren);
		if (!made.ok) throw new Error(made.reason);
		expect(await profiles.resolveProfile(db, wren, made.id)).toMatchObject({ apiKey: KEY });
		expect(await profiles.resolveProfile(db, tam, made.id)).toBeNull();
		expect(await profiles.resolveProfile(db, wren, 'not-a-uuid')).toBeNull();
	});

	it('refuses a change posted for a base URL that is no longer stored', async () => {
		const made = await custom(wren);
		if (!made.ok) throw new Error(made.reason);
		await profiles.updateProfile(db, wren, made.id, { endpoint: 'http://b.example/v1' });
		expect(
			await profiles.updateProfile(db, wren, made.id, {
				apiKey: 'for-the-old-server',
				shownEndpoint: 'http://localhost:1234/v1'
			})
		).toMatchObject({ ok: false, stale: true });
		expect(
			await profiles.updateProfile(db, wren, made.id, {
				apiKey: 'for-b',
				shownEndpoint: 'http://b.example/v1'
			})
		).toEqual({ ok: true, versions: expect.anything() });
	});

	it('drops the key and the models typed or reported for the old server when it changes', async () => {
		const made = await custom(wren);
		if (!made.ok) throw new Error(made.reason);
		// Another path on the same origin is the same server.
		expect(
			await profiles.updateProfile(db, wren, made.id, { endpoint: 'http://localhost:1234/v2' })
		).toEqual({ ok: true, versions: expect.anything() });
		expect((await profiles.listProfiles(db, wren))[0]).toMatchObject({
			hasKey: true,
			models: { m: { priceManual: { prompt: 1, completion: 2 }, context: 8000, vision: true } }
		});
		// Another port on the same host drops the key and what was reported, not
		// what was typed (#2625).
		expect(
			await profiles.updateProfile(db, wren, made.id, { endpoint: 'https://localhost:1235/v1' })
		).toEqual({ ok: true, keyDropped: true, versions: expect.anything() });
		const [moved] = await profiles.listProfiles(db, wren);
		expect(moved.hasKey).toBe(false);
		expect(moved.models).toEqual({
			m: { priceManual: { prompt: 1, completion: 2 }, vision: true }
		});
		await profiles.updateProfile(db, wren, made.id, { endpoint: 'http://other.example/v1' });
		expect((await profiles.listProfiles(db, wren))[0].models).toEqual({});
	});

	it("keeps a Narration connection's voice picks for its first server, not another", async () => {
		const made = await profiles.createProfile(db, wren, {
			type: 'narration',
			name: 'Kokoro',
			provider: 'openai-compatible',
			endpoint: '',
			models: { kokoro: { pricePer1kCharsUsd: 0 } }
		});
		if (!made.ok) throw new Error(made.reason);
		const picks = { voice: { id: 'af', name: 'Af' }, model: 'kokoro', format: 'mp3' };
		await pool.query(`update users set voice_config = $2 where id = $1`, [
			wren,
			{ spendCapUsd: 3, byProfile: { [made.id]: picks, other: picks } }
		]);
		const stored = async () =>
			(await pool.query('select voice_config from users where id = $1', [wren])).rows[0]
				.voice_config;
		await profiles.updateProfile(db, wren, made.id, { endpoint: 'http://localhost:8880/v1' });
		expect((await stored()).byProfile[made.id]).toEqual(picks);
		expect((await profiles.listProfiles(db, wren))[0].models).toEqual({
			kokoro: { pricePer1kCharsUsd: 0 }
		});
		// A move refused for a taken name leaves the picks alone.
		await profiles.createProfile(db, wren, {
			type: 'narration',
			name: 'Taken',
			provider: 'openai-compatible'
		});
		expect(
			await profiles.updateProfile(db, wren, made.id, {
				name: 'Taken',
				endpoint: 'http://localhost:8880/v2'
			})
		).toMatchObject({ ok: false });
		expect((await stored()).byProfile[made.id]).toEqual(picks);
		await profiles.updateProfile(db, wren, made.id, { endpoint: 'http://localhost:8880/v2' });
		expect(await stored()).toEqual({ spendCapUsd: 3, byProfile: { other: picks } });
		expect((await profiles.listProfiles(db, wren))[0].models).toEqual({});
	});

	it('hands a patch sent with a new base URL the cleaned models, not the old server ones', async () => {
		const made = await custom(wren);
		if (!made.ok) throw new Error(made.reason);
		await profiles.updateProfile(db, wren, made.id, {
			endpoint: 'http://other.example/v1',
			patch: (stored) => {
				expect(stored.endpoint).toBe('http://other.example/v1');
				return { models: { ...stored.models, n: { contextManual: 4000 } } };
			}
		});
		const [view] = await profiles.listProfiles(db, wren);
		expect(view.models).toEqual({ n: { contextManual: 4000 } });
	});

	it('drops carried-over discovered data when the first base URL is entered', async () => {
		const made = await profiles.createProfile(db, wren, {
			type: 'embeddings',
			name: 'Emptied',
			provider: 'custom',
			models: { e: { pricePerToken: 0.1, dimensions: 768 } }
		});
		if (!made.ok) throw new Error(made.reason);
		await profiles.updateProfile(db, wren, made.id, { endpoint: 'http://new.example/v1' });
		const [view] = await profiles.listProfiles(db, wren);
		expect(view.models).toEqual({ e: { pricePerToken: 0.1 } });
	});

	it('gives a key saved before any base URL to the first one entered', async () => {
		const made = await custom(wren, 'Later', '');
		if (!made.ok) throw new Error(made.reason);
		expect(
			await profiles.updateProfile(db, wren, made.id, { endpoint: 'http://other.example/v1' })
		).toEqual({ ok: true, versions: expect.anything() });
		await profiles.setUseProfile(db, wren, 'assistant', made.id);
		expect((await profiles.resolveUseProfile(db, wren, 'assistant'))?.apiKey).toBe(KEY);
		expect((await profiles.listProfiles(db, wren))[0].hasKey).toBe(true);
	});

	it('copies the key on a duplicate only within the same server', async () => {
		const made = await custom(wren);
		if (!made.ok) throw new Error(made.reason);
		await profiles.duplicateProfile(db, wren, made.id, { name: 'Same' });
		await profiles.duplicateProfile(db, wren, made.id, {
			name: 'Elsewhere',
			endpoint: 'http://other.example/v1'
		});
		const byName = Object.fromEntries(
			(await profiles.listProfiles(db, wren)).map((view) => [
				view.name,
				[view.hasKey, Object.keys(view.models)]
			])
		);
		expect(byName).toEqual({
			Elsewhere: [false, []],
			Local: [true, ['m']],
			Same: [true, ['m']]
		});
	});

	it('patches models under the lock and renames', async () => {
		const made = await custom(wren);
		if (!made.ok) throw new Error(made.reason);
		await profiles.updateProfile(db, wren, made.id, {
			name: 'Renamed',
			patch: (stored) => ({ models: { ...stored.models, n: { contextManual: 4000 } } })
		});
		const [view] = await profiles.listProfiles(db, wren);
		expect(view.name).toBe('Renamed');
		expect(Object.keys(view.models).sort()).toEqual(['m', 'n']);
	});

	it('keeps the per-profile voice picks through a Voice settings save', async () => {
		await pool.query(
			`update users set voice_config = '{"provider":"elevenlabs","byProfile":{"p":{"model":"m"}}}' where id = $1`,
			[wren]
		);
		expect(await saveVoiceSettings(db, wren, { spendCapUsd: 3 })).toEqual({ ok: true });
		const { rows } = await pool.query('select voice_config from users where id = $1', [wren]);
		expect(rows[0].voice_config).toMatchObject({
			spendCapUsd: 3,
			byProfile: { p: { model: 'm' } }
		});
	});

	it('goes with the account', async () => {
		await custom(wren);
		await pool.query('delete from users where id = $1', [wren]);
		const { rows } = await pool.query('select count(*)::int as n from connection_profiles');
		expect(rows[0].n).toBe(0);
	});
});

describe('migration 0158 (connection profiles)', () => {
	const url = new URL(TEST_DATABASE_URL);
	url.pathname = `${url.pathname}_profiles_mig`;
	let migPool: pg.Pool;
	let oldFolder: string;
	const ids: Record<string, string> = {};
	const enc = () => encryptSecret(KEY);

	beforeAll(async () => {
		const admin = new URL(url);
		const name = admin.pathname.slice(1);
		admin.pathname = '/postgres';
		const client = new pg.Client({ connectionString: admin.toString() });
		await client.connect();
		try {
			await client.query(`drop database if exists "${name}" with (force)`);
		} finally {
			await client.end();
		}
		await ensureTestDatabase(url.toString());
		migPool = new pg.Pool({ connectionString: url.toString() });
		oldFolder = mkdtempSync(join(tmpdir(), 'codex-mig-'));
		cpSync('drizzle', oldFolder, { recursive: true });
		const journalPath = join(oldFolder, 'meta', '_journal.json');
		const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
		journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < 158);
		writeFileSync(journalPath, JSON.stringify(journal));
		await migrate(drizzle(migPool), { migrationsFolder: oldFolder });

		const user = async (key: string, llm: object, voice: object = {}) => {
			const { rows } = await migPool.query(
				`insert into users (email, display_name, password_hash, role, llm_config, voice_config)
				 values ($1, 'W', 'x', 'user', $2, $3) returning id`,
				[`${key}@example.com`, llm, voice]
			);
			ids[key] = rows[0].id;
		};
		await user('none', { enabled: false, assistantName: 'Ada' });
		await user('assistant', {
			enabled: true,
			provider: 'anthropic',
			endpoint: 'https://api.anthropic.com/v1',
			apiKeyEnc: enc(),
			models: { chat: 'claude-x' },
			tuning: { chat: { maxTokens: 900 } },
			cacheTtl: '1h',
			webSearch: true,
			modelPricing: { 'claude-x': { prompt: 1, completion: 5 } },
			modelPricingManual: { 'claude-y': { prompt: 2, completion: 6 } },
			modelContextManual: { 'claude-x': 200000 },
			modelVision: { 'claude-x': true }
		});
		await user(
			'all',
			{
				enabled: true,
				provider: 'openai',
				endpoint: 'https://api.openai.com/v1',
				apiKeyEnc: enc(),
				supportsTools: true,
				embeddings: {
					enabled: true,
					provider: 'voyage',
					endpoint: 'https://api.voyageai.com/v1',
					apiKeyEnc: enc(),
					keyServer: 'voyage',
					model: 'voyage-3.5',
					pricePerToken: 0.0000001,
					dimensions: 1024
				}
			},
			{
				provider: 'elevenlabs',
				apiKeyEnc: enc(),
				voice: { id: 'v1', name: 'Vera' },
				pricePer1kCharsUsd: 0.3,
				spendCapUsd: 5
			}
		);
		await user(
			'empty',
			{ provider: 'custom', endpoint: '', apiKeyEnc: enc() },
			{ provider: 'openai-compatible', endpoint: '', model: '  ' }
		);
		// Base URLs emptied in 4.3.2: one price for the last server set, one
		// typed for the next.
		const emptied = { provider: 'custom', endpoint: '', lastServer: 'custom http://a.example' };
		await user('emptied', {
			embeddings: { ...emptied, model: 'e', pricePerToken: 0.1 }
		});
		await user('nextPrice', {
			embeddings: { ...emptied, model: 'e', pricePerToken: 0.2, priceForNextServer: true }
		});
		const { rows } = await migPool.query(
			`insert into universes (owner_id, name, llm_config) values ($1, 'U', '{"models":{"chat":"claude-z"}}') returning id`,
			[ids.assistant]
		);
		ids.universe = rows[0].id;

		await migrate(drizzle(migPool), { migrationsFolder: 'drizzle' });
	}, 120_000);

	afterAll(async () => {
		await migPool?.end();
		if (oldFolder) rmSync(oldFolder, { recursive: true, force: true });
	});

	const profilesOf = async (key: string) =>
		(
			await migPool.query(
				`select p.type, p.name, p.provider, p.endpoint, p.api_key_enc is not null as key,
					p.key_server, p.models, p.settings,
					coalesce(p.id in (u.assistant_profile_id, u.embeddings_profile_id, u.narration_profile_id), false) as pointed
				 from connection_profiles p join users u on u.id = p.user_id
				 where u.id = $1 order by p.type`,
				[ids[key]]
			)
		).rows;

	it("drops an emptied embeddings base URL's price unless it was typed for the next server", async () => {
		const [emptied] = await profilesOf('emptied');
		expect(emptied.endpoint).toBe('');
		expect(emptied.models).toEqual({ e: {} });
		expect((await profilesOf('nextPrice'))[0].models).toEqual({ e: { pricePerToken: 0.2 } });
	});

	it('makes nothing for an account with no connection', async () => {
		expect(await profilesOf('none')).toEqual([]);
	});

	it('carries an Assistant connection over, with its models, settings and picks', async () => {
		const [assistant, ...rest] = await profilesOf('assistant');
		expect(rest).toEqual([]);
		expect(assistant).toMatchObject({
			type: 'assistant',
			name: 'Assistant - Claude (Anthropic)',
			provider: 'anthropic',
			endpoint: 'https://api.anthropic.com/v1',
			key: true,
			key_server: null,
			pointed: true,
			settings: { cacheTtl: '1h', webSearch: true },
			models: {
				'claude-x': {
					price: { prompt: 1, completion: 5 },
					contextManual: 200000,
					vision: true
				},
				'claude-y': { priceManual: { prompt: 2, completion: 6 } }
			}
		});
		const { rows } = await migPool.query(
			`select u.llm_config, u.assistant_profile_id as id, x.llm_config as universe
			 from users u join universes x on x.owner_id = u.id where u.id = $1`,
			[ids.assistant]
		);
		expect(rows[0].llm_config.byProfile[rows[0].id]).toEqual({
			models: { chat: 'claude-x' },
			tuning: { chat: { maxTokens: 900 } }
		});
		// The old keys stay, unread.
		expect(rows[0].llm_config.apiKeyEnc).toBeTruthy();
		expect(rows[0].universe.byProfile[rows[0].id]).toEqual({ models: { chat: 'claude-z' } });
	});

	it('carries all three over, and the key still decrypts through the profile', async () => {
		const made = await profilesOf('all');
		expect(made.map((p) => [p.type, p.name, p.pointed])).toEqual([
			['assistant', 'Assistant - ChatGPT (OpenAI)', true],
			['embeddings', 'Embeddings - Voyage AI', true],
			['narration', 'Voice - ElevenLabs', true]
		]);
		expect(made[1]).toMatchObject({
			key_server: 'voyage',
			models: { 'voyage-3.5': { pricePerToken: 0.0000001, dimensions: 1024 } }
		});
		expect(made[2]).toMatchObject({
			endpoint: 'https://api.elevenlabs.io',
			models: { eleven_multilingual_v2: { pricePer1kCharsUsd: 0.3 } }
		});
		const migDb = drizzle(migPool, { schema }) as unknown as Database;
		for (const type of profiles.PROFILE_TYPES) {
			expect((await profiles.resolveUseProfile(migDb, ids.all, type))?.apiKey).toBe(KEY);
		}
		const { rows } = await migPool.query(
			'select voice_config, narration_profile_id as id from users where id = $1',
			[ids.all]
		);
		expect(rows[0].voice_config.byProfile[rows[0].id]).toEqual({
			voice: { id: 'v1', name: 'Vera' }
		});
		expect(rows[0].voice_config.spendCapUsd).toBe(5);
	});

	it('carries a custom server with an empty base URL over as it was', async () => {
		const made = await profilesOf('empty');
		expect(made.map((p) => [p.type, p.provider, p.endpoint, p.key])).toEqual([
			['assistant', 'custom', '', true],
			['narration', 'openai-compatible', '', false]
		]);
		const { rows } = await migPool.query(
			'select voice_config, narration_profile_id as id from users where id = $1',
			[ids.empty]
		);
		// A blank model is no pick.
		expect(rows[0].voice_config.byProfile[rows[0].id]).toEqual({});
	});
});
