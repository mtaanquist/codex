import { eq } from 'drizzle-orm';
import { connectionProfiles, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { speechPreset } from '../../src/lib/server/tts/presets';
import type { SpeechProviderId } from '../../src/lib/server/tts/index';

// Sets a writer's Voice up from the old one-connection voice_config shape, as
// the 4.4.0 baseline (formerly migration 0158) carries it over: a Narration profile with the service, base
// URL, key and price (on the model read with), the use pointed at it, and the
// voice, model and format kept for it in voice_config.byProfile. The profile
// in use is changed in place, so a run started on it carries on; a config with
// no service points the use at none (the device voice). Returns the profile
// id, or null.
export async function setVoiceConfig(
	db: Database,
	userId: string,
	legacy: Record<string, unknown>
): Promise<string | null> {
	const provider = legacy.provider as SpeechProviderId | null | undefined;
	const cap = legacy.spendCapUsd;
	let profileId: string | null = null;
	let byProfile = {};
	if (provider === 'elevenlabs' || provider === 'openai-compatible') {
		const preset = speechPreset(provider);
		const model = (legacy.model as string | undefined) || preset.defaultModel;
		const price = legacy.pricePer1kCharsUsd;
		const values = {
			provider,
			endpoint: (legacy.endpoint as string | undefined) ?? preset.endpoint,
			apiKeyEnc: (legacy.apiKeyEnc as string | null | undefined) ?? null,
			keyServer: null,
			models: typeof price === 'number' ? { [model]: { pricePer1kCharsUsd: price } } : {}
		};
		const [user] = await db
			.select({ id: users.narrationProfileId })
			.from(users)
			.where(eq(users.id, userId));
		if (user?.id) {
			await db.update(connectionProfiles).set(values).where(eq(connectionProfiles.id, user.id));
			profileId = user.id;
		} else {
			const [row] = await db
				.insert(connectionProfiles)
				.values({ type: 'narration', userId, name: `Voice ${provider}`, ...values })
				.returning({ id: connectionProfiles.id });
			profileId = row.id;
		}
		byProfile = {
			[profileId]: { voice: legacy.voice, model: legacy.model, format: legacy.format }
		};
	}
	await db
		.update(users)
		.set({
			narrationProfileId: profileId,
			voiceConfig: { ...(cap !== undefined ? { spendCapUsd: cap } : {}), byProfile }
		})
		.where(eq(users.id, userId));
	return profileId;
}

// Sets the stored key of the writer's Narration profile in use.
export async function setVoiceKey(db: Database, userId: string, apiKeyEnc: string | null) {
	const [user] = await db
		.select({ id: users.narrationProfileId })
		.from(users)
		.where(eq(users.id, userId));
	await db
		.update(connectionProfiles)
		.set({ apiKeyEnc, keyServer: null })
		.where(eq(connectionProfiles.id, user.id!));
}

// A universe's or story's voice_config with this voice picked for the
// writer's Narration profile in use (see scope-voice.ts).
export async function scopePick(db: Database, userId: string, voice: unknown) {
	const [user] = await db
		.select({ id: users.narrationProfileId })
		.from(users)
		.where(eq(users.id, userId));
	return { byProfile: { [user?.id ?? 'none']: { voice } } };
}
