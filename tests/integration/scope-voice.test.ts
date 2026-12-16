import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { connectionProfiles, stories, universes } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { setVoiceConfig } from './voice-profile';
import { ensureTestDatabase } from './test-db';
import { seedStory, seedUser } from './seed';

// The voice chosen for a universe and a story, saved through the settings
// forms and read back the way the player and the settings page read it.

vi.mock('#lib/server/db', () => import('./mock-db'));
// Set to make the next scope save find the connection switched (see saveScopeVoice).
const race = vi.hoisted(() => ({ switched: false }));
vi.mock('#lib/server/tts/scope-voice', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../src/lib/server/tts/scope-voice')>();
	return {
		...actual,
		saveScopeVoice: (...args: Parameters<typeof actual.saveScopeVoice>) => {
			if (!race.switched) return actual.saveScopeVoice(...args);
			race.switched = false;
			return Promise.resolve(false);
		}
	};
});

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { saveScopeVoice, SCOPE_VOICE_STALE, scopeVoices } =
	await import('../../src/lib/server/tts/scope-voice');
const { scopeVoiceSettings } = await import('../../src/lib/server/tts/scope-voice-page');
const { resolveVoiceSettings } = await import('../../src/lib/server/tts/settings');
const { deleteProfile, setUseProfile } = await import('../../src/lib/server/connection-profiles');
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
// The account's service, for scopeVoices.
const on = (id: string | null) => ({
	profileId: id,
	provider: 'elevenlabs' as const,
	endpoint: EL
});

async function setAccountVoice(config: Record<string, unknown>) {
	return setVoiceConfig(db, user.id, config);
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table scenes, chapters, stories, universes, users cascade');
	const created = await seedUser(db, { email: 'voice@example.com', displayName: 'V' });
	user = { id: created.id, displayName: 'V' };
	const stranger = await seedUser(db, { email: 'voice2@example.com', displayName: 'W' });
	other = { id: stranger.id, displayName: 'W' };
	const [universe] = await db.insert(universes).values({ ownerId: user.id, name: 'U' }).returning();
	universeId = universe.id;
	const story = await seedStory(db, user.id, { universeId, title: 'S' });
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
		expect(await scopeVoices(db, user.id, { storyId }, on(profileId))).toEqual({
			universe: {
				kind: 'provider',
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
		expect(row.voiceConfig).toEqual({ byProfile: {} });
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
			byProfile: {
				[profileId]: {
					voice: {
						kind: 'provider',
						provider: 'elevenlabs',
						endpoint: EL,
						id: 'my-clone',
						name: 'my-clone'
					}
				}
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
		expect(result.data.message).toMatch(/Pick a voice connection/);
		expect((await scopeVoices(db, user.id, { storyId }, on(profileId))).story).toBeNull();
	});

	it('refuses a writer who does not own the story or universe', async () => {
		await expect(saveStory({ voice: 'device' }, other)).rejects.toMatchObject({ status: 404 });
		await expect(saveUniverse({ voice: 'device' }, other)).rejects.toMatchObject({
			status: 404
		});
		expect(await scopeVoices(db, user.id, { storyId }, on(profileId))).toEqual({
			universe: null,
			story: null
		});
	});

	it('keeps the voices chosen per connection, and switching back restores them', async () => {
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
		// The same service and server: the voice chosen for the first is still not used.
		await setUseProfile(db, user.id, 'narration', second.id);
		expect(await resolveVoiceSettings(db, user.id, { storyId })).toMatchObject({
			profileId: second.id,
			voice: { kind: 'device' },
			from: 'account'
		});
		expect(await scopeVoiceSettings(db, user.id, { storyId })).toMatchObject({
			saved: null,
			profileId: second.id,
			connection: 'Second',
			otherPicks: true
		});
		await saveStory({ voice: 'service:theirs', voiceName: 'Theirs', voiceShownProfile: second.id });
		// And on the device voice, the story's device pick is its own.
		await setUseProfile(db, user.id, 'narration', null);
		await saveStory({ voice: 'device', deviceVoiceName: 'Samantha' });
		expect((await resolveVoiceSettings(db, user.id, { storyId })).voice).toEqual({
			kind: 'device',
			name: 'Samantha'
		});
		// Switching back restores each.
		await setUseProfile(db, user.id, 'narration', profileId);
		expect(await resolveVoiceSettings(db, user.id, { storyId })).toMatchObject({
			voice: { kind: 'provider', id: 'mine' },
			from: 'story'
		});
		await setUseProfile(db, user.id, 'narration', second.id);
		expect((await resolveVoiceSettings(db, user.id, { storyId })).voice).toMatchObject({
			id: 'theirs'
		});
		// A pick kept for a connection since deleted is not counted as another's.
		await setUseProfile(db, user.id, 'narration', profileId);
		await saveStory({ voice: '' });
		await deleteProfile(db, user.id, second.id);
		await db
			.update(stories)
			.set({
				voiceConfig: { byProfile: { [second.id]: { voice: { kind: 'device' } } } }
			})
			.where(eq(stories.id, storyId));
		expect((await scopeVoiceSettings(db, user.id, { storyId })).otherPicks).toBe(false);
	});

	it('keeps a story set to Device voice on the device voice after a connection is picked', async () => {
		await setUseProfile(db, user.id, 'narration', null);
		await saveStory({ voice: 'device', deviceVoiceName: 'Samantha' });
		await setUseProfile(db, user.id, 'narration', profileId);
		expect(await resolveVoiceSettings(db, user.id, { storyId })).toMatchObject({
			voice: { kind: 'device', name: 'Samantha' },
			from: 'story'
		});
		expect(await scopeVoiceSettings(db, user.id, { storyId })).toMatchObject({
			saved: { kind: 'device', name: 'Samantha' },
			sharedDevice: 'shown'
		});
		// A pick of its own for the connection wins, and clearing it shows the device pick again.
		await saveStory({ voice: 'service:mine', voiceName: 'Mine' });
		expect((await scopeVoiceSettings(db, user.id, { storyId })).sharedDevice).toBe('behind');
		expect((await resolveVoiceSettings(db, user.id, { storyId })).voice).toMatchObject({
			id: 'mine'
		});
		await saveStory({ voice: '' });
		expect((await resolveVoiceSettings(db, user.id, { storyId })).voice).toMatchObject({
			kind: 'device'
		});
		// Clearing the device pick it shows lets the account voice read.
		await saveStory({ voice: '' });
		expect(await resolveVoiceSettings(db, user.id, { storyId })).toMatchObject({
			voice: { kind: 'provider', id: 'acct' },
			from: 'account'
		});
		expect((await scopeVoiceSettings(db, user.id, { storyId })).sharedDevice).toBeNull();
	});

	it('answers 409 when the connection is switched between reading the form and saving', async () => {
		for (const save of [saveStory, saveUniverse]) {
			race.switched = true;
			expect(await save({ voice: 'device' })).toMatchObject({
				status: 409,
				data: { message: SCOPE_VOICE_STALE }
			});
		}
	});

	it("reads a service voice kept under 'none' while that service is in use (#2639)", async () => {
		const voice = {
			kind: 'provider',
			provider: 'elevenlabs',
			endpoint: EL,
			id: 'old',
			name: 'Old'
		};
		await db
			.update(stories)
			.set({ voiceConfig: { byProfile: { none: { voice } } } })
			.where(eq(stories.id, storyId));
		expect((await scopeVoices(db, user.id, { storyId }, on(profileId))).story).toEqual(voice);
		expect(
			(
				await scopeVoices(
					db,
					user.id,
					{ storyId },
					{ ...on(profileId), endpoint: 'https://x.example' }
				)
			).story
		).toBeNull();
		// "Use the voice above" clears it.
		expect(await saveScopeVoice(db, { storyId }, profileId, null)).toBe(true);
		expect((await scopeVoices(db, user.id, { storyId }, on(profileId))).story).toBeNull();
	});

	it('stores nothing when the connection was switched after the form was read', async () => {
		await setUseProfile(db, user.id, 'narration', null);
		expect(await saveScopeVoice(db, { storyId }, profileId, { kind: 'device', name: 'Late' })).toBe(
			false
		);
		expect((await scopeVoices(db, user.id, { storyId }, on(profileId))).story).toBeNull();
		expect((await scopeVoices(db, user.id, { storyId }, on(null))).story).toBeNull();
		expect(await saveScopeVoice(db, { storyId }, null, { kind: 'device' })).toBe(true);
	});

	it('refuses a save from a page shown for another connection', async () => {
		const result = (await saveStory({ voice: 'service:v', voiceShownProfile: '' })) as {
			status: number;
		};
		expect(result.status).toBe(409);
		expect((await scopeVoices(db, user.id, { storyId }, on(profileId))).story).toBeNull();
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
		expect((await scopeVoices(db, user.id, { storyId }, on(profileId))).story).toMatchObject({
			endpoint: 'https://speech.example.com'
		});
		expect((await resolveVoiceSettings(db, user.id, { storyId })).from).toBe('story');
	});

	it('clears a stale voice, and leaves the voice alone while it is only shown', async () => {
		await saveStory({ voice: 'service:old', voiceName: 'Old' });
		await setAccountVoice({ provider: 'elevenlabs', endpoint: 'https://speech.example.com' });
		expect(await saveStory({ voice: 'stale' })).toEqual({ action: 'voice', saved: false });
		expect((await scopeVoices(db, user.id, { storyId }, on(profileId))).story).toMatchObject({
			id: 'old'
		});
		expect(await saveStory({ voice: '' })).toEqual({ action: 'voice', saved: true });
		expect((await scopeVoices(db, user.id, { storyId }, on(profileId))).story).toBeNull();
	});

	it('leaves the voice alone while the voice id box is still empty', async () => {
		await saveStory({ voice: 'device', deviceVoiceName: 'Samantha' });
		expect(await saveStory({ voice: 'typed', typedVoiceId: '' })).toEqual({
			action: 'voice',
			saved: false
		});
		expect((await scopeVoices(db, user.id, { storyId }, on(profileId))).story).toEqual({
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
			savedStale: false,
			profileId,
			endpoint: EL,
			connection: 'Voice elevenlabs',
			otherPicks: false,
			sharedDevice: null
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
		expect(await scopeVoices(db, other.id, { storyId }, on(profileId))).toEqual({
			universe: null,
			story: null
		});
	});
});

describe('migration 0160 (universe and story voices per connection)', () => {
	// Run again on rows in the shape before it.
	async function runMigration() {
		const sql = readFileSync('drizzle/0160_scope-voices-by-profile.sql', 'utf8');
		for (const statement of sql.split('--> statement-breakpoint')) await pool.query(statement);
	}

	it("copies each pick under the owner's Narration connection, or under none, keeping the old key", async () => {
		const voice = {
			kind: 'provider',
			provider: 'elevenlabs',
			endpoint: EL,
			id: 'old',
			name: 'Old'
		};
		await db.update(universes).set({ voiceConfig: { voice } }).where(eq(universes.id, universeId));
		await db
			.update(stories)
			.set({ voiceConfig: { voice: { kind: 'device', name: 'Samantha' } } })
			.where(eq(stories.id, storyId));
		const [otherUniverse] = await db
			.insert(universes)
			.values({ ownerId: other.id, name: 'O', voiceConfig: { voice: { kind: 'device' } } })
			.returning();
		await runMigration();
		const [universe] = await db
			.select({ voiceConfig: universes.voiceConfig })
			.from(universes)
			.where(eq(universes.id, universeId));
		expect(universe.voiceConfig).toEqual({ voice, byProfile: { [profileId]: { voice } } });
		expect((await scopeVoices(db, user.id, { storyId }, on(profileId))).story).toEqual({
			kind: 'device',
			name: 'Samantha'
		});
		const [moved] = await db
			.select({ voiceConfig: universes.voiceConfig })
			.from(universes)
			.where(eq(universes.id, otherUniverse.id));
		expect(moved.voiceConfig).toEqual({
			voice: { kind: 'device' },
			byProfile: { none: { voice: { kind: 'device' } } }
		});
		// A second run changes nothing, not even a pick made since for that connection.
		await saveUniverse({ voice: 'device' });
		const [since] = await db
			.select({ voiceConfig: universes.voiceConfig })
			.from(universes)
			.where(eq(universes.id, universeId));
		await runMigration();
		const [again] = await db
			.select({ voiceConfig: universes.voiceConfig })
			.from(universes)
			.where(eq(universes.id, universeId));
		expect(again.voiceConfig).toEqual(since.voiceConfig);
		expect((await scopeVoices(db, user.id, { universeId }, on(profileId))).universe).toEqual({
			kind: 'device'
		});
	});
});
