import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { connectionProfiles, stories, universes, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { setVoiceConfig } from './voice-profile';
import { ensureTestDatabase } from './test-db';

// The voice chosen for a universe and a story, saved through the settings
// forms and read back the way the player and the settings page read it.

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { scopeVoices } = await import('../../src/lib/server/tts/scope-voice');
const { scopeVoiceSettings } = await import('../../src/lib/server/tts/scope-voice-page');
const { resolveVoiceSettings } = await import('../../src/lib/server/tts/settings');
const { setUseProfile } = await import('../../src/lib/server/connection-profiles');
const universePage = await import('../../src/routes/universes/[id]/[[section]]/+page.server');
const storySettings =
	await import('../../src/routes/stories/[id]/settings/[[section]]/+page.server');

const EL = 'https://api.elevenlabs.io';

let user: { id: string; displayName: string };
let other: { id: string; displayName: string };
let universeId: string;
let storyId: string;

function post(
	fields: Record<string, string>,
	params: Record<string, string>,
	as: { id: string; displayName: string } = user
) {
	const body = new FormData();
	for (const [key, value] of Object.entries(fields)) body.set(key, value);
	return {
		request: new Request('http://localhost/', { method: 'POST', body }),
		params,
		locals: { user: as, session: null }
	} as never;
}

const saveStory = (fields: Record<string, string>, as = user) =>
	storySettings.actions.saveVoice(post(fields, { id: storyId }, as));
const saveUniverse = (fields: Record<string, string>, as = user) =>
	universePage.actions.saveVoice(post(fields, { id: universeId }, as));

let profileId: string;

async function setAccountVoice(config: Record<string, unknown>) {
	return setVoiceConfig(db, user.id, config);
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table scenes, chapters, stories, universes, users cascade');
	const [created] = await db
		.insert(users)
		.values({ email: 'voice@example.com', displayName: 'V', passwordHash: 'x', role: 'user' })
		.returning();
	user = { id: created.id, displayName: 'V' };
	const [stranger] = await db
		.insert(users)
		.values({ email: 'voice2@example.com', displayName: 'W', passwordHash: 'x', role: 'user' })
		.returning();
	other = { id: stranger.id, displayName: 'W' };
	const [universe] = await db.insert(universes).values({ ownerId: user.id, name: 'U' }).returning();
	universeId = universe.id;
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId: user.id, title: 'S' })
		.returning();
	storyId = story.id;
	// The account reads with a service voice; no key is needed to save choices.
	profileId = (await setAccountVoice({
		provider: 'elevenlabs',
		endpoint: 'https://api.elevenlabs.io',
		apiKeyEnc: null,
		voice: { id: 'acct', name: 'Account' }
	}))!;
});

afterAll(async () => {
	await pool.end();
});

describe('saving the voice for a universe and a story', () => {
	it('saves each choice and reads it back, story over universe over account', async () => {
		expect(await saveUniverse({ voice: 'service:uni', voiceName: 'Uni' })).toEqual({
			action: 'voice',
			saved: true
		});
		expect(await scopeVoices(db, user.id, { storyId })).toEqual({
			universe: {
				kind: 'provider',
				profileId,
				provider: 'elevenlabs',
				endpoint: EL,
				id: 'uni',
				name: 'Uni'
			},
			story: null
		});
		expect((await resolveVoiceSettings(db, user.id, { storyId })).voice).toEqual({
			kind: 'provider',
			id: 'uni',
			name: 'Uni'
		});

		await saveStory({ voice: 'device', deviceVoiceName: 'Samantha' });
		expect(await resolveVoiceSettings(db, user.id, { storyId })).toMatchObject({
			voice: { kind: 'device', name: 'Samantha' },
			from: 'story'
		});
		// The universe itself still reads with its own.
		expect((await resolveVoiceSettings(db, user.id, { universeId })).voice).toMatchObject({
			id: 'uni'
		});

		// Back to inheriting clears the key, so the universe's voice applies.
		await saveStory({ voice: '' });
		const [row] = await db
			.select({ voiceConfig: stories.voiceConfig })
			.from(stories)
			.where(eq(stories.id, storyId));
		expect(row.voiceConfig).toEqual({});
		expect((await resolveVoiceSettings(db, user.id, { storyId })).from).toBe('universe');

		await saveUniverse({ voice: '' });
		expect(await resolveVoiceSettings(db, user.id, { storyId })).toMatchObject({
			voice: { kind: 'provider', id: 'acct' },
			from: 'account'
		});
	});

	it('stores a typed voice id for the account service, never a key', async () => {
		await saveStory({ voice: 'typed', typedVoiceId: 'my-clone', apiKey: 'sk_nope' });
		const [row] = await db
			.select({ voiceConfig: stories.voiceConfig })
			.from(stories)
			.where(eq(stories.id, storyId));
		expect(row.voiceConfig).toEqual({
			voice: {
				kind: 'provider',
				profileId,
				provider: 'elevenlabs',
				endpoint: EL,
				id: 'my-clone',
				name: 'my-clone'
			}
		});
	});

	it('refuses a service voice without a service connected', async () => {
		await setAccountVoice({});
		const result = (await saveStory({ voice: 'service:v' })) as {
			status: number;
			data: { message: string };
		};
		expect(result.status).toBe(400);
		expect(result.data.message).toMatch(/Connect a voice service/);
		expect((await scopeVoices(db, user.id, { storyId })).story).toBeNull();
	});

	it('refuses a writer who does not own the story or universe', async () => {
		await expect(saveStory({ voice: 'device' }, other)).rejects.toMatchObject({ status: 404 });
		await expect(saveUniverse({ voice: 'device' }, other)).rejects.toMatchObject({
			status: 404
		});
		expect(await scopeVoices(db, user.id, { storyId })).toEqual({ universe: null, story: null });
	});

	it('passes over a saved voice once the account moves to another service', async () => {
		await saveStory({ voice: 'service:old', voiceName: 'Old' });
		await setAccountVoice({});
		expect(await resolveVoiceSettings(db, user.id, { storyId })).toMatchObject({
			voice: { kind: 'device' },
			from: 'account',
			skipped: 'story'
		});
		expect(await scopeVoiceSettings(db, user.id, { storyId })).toEqual({
			saved: {
				kind: 'provider',
				profileId,
				provider: 'elevenlabs',
				endpoint: EL,
				id: 'old',
				name: 'Old'
			},
			inherited: 'Device voice',
			service: null,
			savedStale: true
		});
	});

	it('passes over a voice saved for another connection on the same service, and keeps it for that one', async () => {
		await saveStory({ voice: 'service:mine', voiceName: 'Mine' });
		const [second] = await db
			.insert(connectionProfiles)
			.values({
				type: 'narration',
				userId: user.id,
				name: 'Second',
				provider: 'elevenlabs',
				endpoint: EL
			})
			.returning();
		await setUseProfile(db, user.id, 'narration', second.id);
		expect(await resolveVoiceSettings(db, user.id, { storyId })).toMatchObject({
			profileId: second.id,
			voice: { kind: 'device' },
			from: 'account',
			skipped: 'story'
		});
		// Switching back restores both the story's voice and the account's.
		await setUseProfile(db, user.id, 'narration', profileId);
		expect(await resolveVoiceSettings(db, user.id, { storyId })).toMatchObject({
			voice: { kind: 'provider', id: 'mine' },
			from: 'story'
		});
		expect((await resolveVoiceSettings(db, user.id, { universeId })).voice).toMatchObject({
			id: 'acct'
		});
	});

	it('passes over a saved voice once the account points at another server', async () => {
		await saveStory({ voice: 'service:clone', voiceName: 'Clone' });
		await setAccountVoice({
			provider: 'elevenlabs',
			endpoint: 'https://speech.example.com',
			apiKeyEnc: null,
			voice: { id: 'acct', name: 'Account' }
		});
		expect(await resolveVoiceSettings(db, user.id, { storyId })).toMatchObject({
			voice: { kind: 'provider', id: 'acct' },
			from: 'account',
			skipped: 'story'
		});
		expect((await scopeVoiceSettings(db, user.id, { storyId })).savedStale).toBe(true);
		// A voice chosen now keeps the new address, and counts again.
		await saveStory({ voice: 'service:clone', voiceName: 'Clone' });
		expect((await scopeVoices(db, user.id, { storyId })).story).toMatchObject({
			endpoint: 'https://speech.example.com'
		});
		expect((await resolveVoiceSettings(db, user.id, { storyId })).from).toBe('story');
	});

	it('clears a stale voice, and leaves the voice alone while it is only shown', async () => {
		await saveStory({ voice: 'service:old', voiceName: 'Old' });
		await setAccountVoice({});
		expect(await saveStory({ voice: 'stale' })).toEqual({ action: 'voice', saved: false });
		expect((await scopeVoices(db, user.id, { storyId })).story).toMatchObject({ id: 'old' });
		expect(await saveStory({ voice: '' })).toEqual({ action: 'voice', saved: true });
		expect((await scopeVoices(db, user.id, { storyId })).story).toBeNull();
	});

	it('leaves the voice alone while the voice id box is still empty', async () => {
		await saveStory({ voice: 'device', deviceVoiceName: 'Samantha' });
		expect(await saveStory({ voice: 'typed', typedVoiceId: '' })).toEqual({
			action: 'voice',
			saved: false
		});
		expect((await scopeVoices(db, user.id, { storyId })).story).toEqual({
			kind: 'device',
			name: 'Samantha'
		});
	});

	it('does not touch the story or universe updated time', async () => {
		const at = new Date('2020-01-01T00:00:00Z');
		await db.update(stories).set({ updatedAt: at }).where(eq(stories.id, storyId));
		await pool.query('update universes set updated_at = $1 where id = $2', [at, universeId]);
		await saveStory({ voice: 'device' });
		await saveUniverse({ voice: 'device' });
		const [story] = await db
			.select({ updatedAt: stories.updatedAt })
			.from(stories)
			.where(eq(stories.id, storyId));
		const [universe] = await db
			.select({ updatedAt: universes.updatedAt })
			.from(universes)
			.where(eq(universes.id, universeId));
		expect(story.updatedAt).toEqual(at);
		expect(universe.updatedAt).toEqual(at);
	});

	it('shows the settings page what the level above reads with', async () => {
		await saveUniverse({ voice: 'device', deviceVoiceName: 'Daniel' });
		expect(await scopeVoiceSettings(db, user.id, { storyId })).toEqual({
			saved: null,
			inherited: 'Device voice: Daniel',
			service: { label: 'ElevenLabs', connected: false },
			savedStale: false
		});
		expect(await scopeVoiceSettings(db, user.id, { universeId })).toMatchObject({
			saved: { kind: 'device', name: 'Daniel' },
			inherited: 'ElevenLabs: Account'
		});
	});

	it('offers the voice list for a server that needs no key', async () => {
		await setAccountVoice({
			provider: 'openai-compatible',
			endpoint: 'http://kokoro.lan:8880/v1',
			apiKeyEnc: null
		});
		expect((await scopeVoiceSettings(db, user.id, { storyId })).service).toEqual({
			label: 'OpenAI-compatible speech server',
			connected: true
		});
	});

	it("does not read another writer's choices into a scope", async () => {
		await saveStory({ voice: 'device', deviceVoiceName: 'Samantha' });
		expect(await scopeVoices(db, other.id, { storyId })).toEqual({ universe: null, story: null });
	});
});
