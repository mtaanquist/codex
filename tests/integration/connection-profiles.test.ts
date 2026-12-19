import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// Connection profiles: ownership, the key kept out of every view, delete
// while in use, and a base URL change.

process.env.APP_SECRET = process.env.APP_SECRET || 'connection-profiles-test-secret';

const profiles = await import('../../src/lib/server/connection-profiles');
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
