import { and, eq, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { stories, universes } from '../db/schema.ts';
import type { SpeechProviderId } from './index.ts';
import { normaliseSpeechProviderId, speechPreset } from './presets.ts';
import { sameSpeechServer } from '../../speech-server.ts';

// The voice a universe or a story is read in, laid over the account's default
// voice the way Assistant models are (story over universe over account). An
// override only names a voice: the service, its key, model and format stay on
// the account. Kept in universes.voice_config and stories.voice_config as
// { voice }, absent when the level uses the voice from the level above.

// A device voice may name the voice it would like; voices differ per device,
// so the name is only a hint the player looks for. A service voice remembers
// which Narration profile, service and address it belongs to, so one chosen
// for another profile, or before the profile moved to another server, is
// never sent to the one in use. One saved before profiles has no profileId
// and is matched on its service and address alone.
export type ScopeVoice =
	| { kind: 'device'; name?: string }
	| {
			kind: 'provider';
			profileId?: string;
			provider: SpeechProviderId;
			endpoint: string;
			id: string;
			name: string;
	  };

export type ScopeLevel = 'account' | 'universe' | 'story';

// The account's speech service (its Narration profile), as an override is
// matched against it.
export type AccountService = {
	profileId?: string | null;
	provider: SpeechProviderId | null;
	endpoint: string;
};

// The voice the account settings give, before any override.
export type AccountVoice = AccountService & {
	voice: { kind: 'device' } | { kind: 'provider'; id: string; name: string };
};

// Whether a saved service voice belongs to the account's service as it is now.
export function voiceOnService(
	voice: Extract<ScopeVoice, { kind: 'provider' }>,
	account: AccountService
): boolean {
	return (
		(voice.profileId === undefined || voice.profileId === account.profileId) &&
		voice.provider === account.provider &&
		sameSpeechServer(voice.endpoint, account.endpoint || speechPreset(voice.provider).endpoint)
	);
}

export type LayeredVoice = {
	voice: { kind: 'device'; name?: string } | { kind: 'provider'; id: string; name: string };
	// Where the voice came from.
	from: ScopeLevel;
	// A more specific level chose a service voice from a service the account no
	// longer uses, so it was passed over.
	skipped?: Exclude<ScopeLevel, 'account'>;
};

const MAX_NAME_LENGTH = 200;

function text(raw: unknown): string {
	return typeof raw === 'string' ? raw.trim().slice(0, MAX_NAME_LENGTH) : '';
}

export function normaliseScopeVoice(raw: unknown): ScopeVoice | null {
	if (!raw || typeof raw !== 'object') return null;
	const value = raw as Record<string, unknown>;
	if (value.kind === 'device') {
		const name = text(value.name);
		return name ? { kind: 'device', name } : { kind: 'device' };
	}
	if (value.kind === 'provider') {
		const provider = normaliseSpeechProviderId(value.provider);
		const id = text(value.id);
		if (!provider || !id) return null;
		// Saved before the address was kept: the service's own address.
		const endpoint =
			typeof value.endpoint === 'string' && value.endpoint.trim()
				? value.endpoint.trim()
				: speechPreset(provider).endpoint;
		const profileId = text(value.profileId);
		return {
			kind: 'provider',
			...(profileId ? { profileId } : {}),
			provider,
			endpoint,
			id,
			name: text(value.name) || id
		};
	}
	return null;
}

// The most specific usable choice wins: the story's, then the universe's, then
// the account's. A service voice for another service or address than the
// account's is passed over, and the result says which level it came from.
export function layerVoice(
	account: AccountVoice,
	universe: ScopeVoice | null,
	story: ScopeVoice | null
): LayeredVoice {
	let skipped: LayeredVoice['skipped'];
	for (const [from, choice] of [
		['story', story],
		['universe', universe]
	] as const) {
		if (!choice) continue;
		if (choice.kind === 'device') {
			return {
				voice: choice.name ? { kind: 'device', name: choice.name } : { kind: 'device' },
				from,
				...(skipped ? { skipped } : {})
			};
		}
		if (voiceOnService(choice, account)) {
			return {
				voice: { kind: 'provider', id: choice.id, name: choice.name },
				from,
				...(skipped ? { skipped } : {})
			};
		}
		skipped ??= from;
	}
	return { voice: account.voice, from: 'account', ...(skipped ? { skipped } : {}) };
}

const LEVEL_PHRASE = { story: 'this story', universe: 'this universe' } as const;

// Why the player is not reading with the voice chosen for the scene's story or
// universe, in plain words, or null when it is.
export function voiceNotice(layered: LayeredVoice, usable: boolean): string | null {
	if (layered.voice.kind === 'provider' && !usable) {
		return 'Your voice service is not fully set up (it needs its base URL), so a device voice reads instead. Finish it in your Voice settings.';
	}
	if (!layered.skipped) return null;
	const instead =
		layered.from === 'account'
			? 'your account voice'
			: `the voice chosen for ${LEVEL_PHRASE[layered.from]}`;
	return `The voice chosen for ${LEVEL_PHRASE[layered.skipped]} belongs to a voice service you no longer use, so ${instead} reads instead. Choose a new voice in its settings.`;
}

export type VoiceScope = { storyId: string } | { universeId: string };

// The voices chosen on the universe and on the story. A story brings its own
// universe. Only the user's own universe and story count.
export async function scopeVoices(
	db: Database,
	userId: string,
	scope: VoiceScope
): Promise<{ universe: ScopeVoice | null; story: ScopeVoice | null }> {
	const universeVoice = sql<unknown>`${universes.voiceConfig} -> 'voice'`;
	if ('storyId' in scope) {
		const [row] = await db
			.select({
				storyVoice: sql<unknown>`${stories.voiceConfig} -> 'voice'`,
				universeVoice
			})
			.from(stories)
			.innerJoin(universes, eq(universes.id, stories.universeId))
			.where(
				and(
					eq(stories.id, scope.storyId),
					eq(stories.ownerId, userId),
					eq(universes.ownerId, userId)
				)
			);
		return {
			universe: normaliseScopeVoice(row?.universeVoice),
			story: normaliseScopeVoice(row?.storyVoice)
		};
	}
	const [row] = await db
		.select({ universeVoice })
		.from(universes)
		.where(and(eq(universes.id, scope.universeId), eq(universes.ownerId, userId)));
	return { universe: normaliseScopeVoice(row?.universeVoice), story: null };
}

// Sets the voice for a universe or a story, or with null clears it so the
// level above applies again. The caller checks ownership.
export async function saveScopeVoice(
	db: Database,
	scope: VoiceScope,
	voice: ScopeVoice | null
): Promise<void> {
	const clean = normaliseScopeVoice(voice);
	if ('storyId' in scope) {
		await db
			.update(stories)
			.set({
				voiceConfig: clean
					? sql`${stories.voiceConfig} || ${JSON.stringify({ voice: clean })}::jsonb`
					: sql`${stories.voiceConfig} - 'voice'`,
				updatedAt: sql`${stories.updatedAt}`
			})
			.where(eq(stories.id, scope.storyId));
		return;
	}
	await db
		.update(universes)
		.set({
			voiceConfig: clean
				? sql`${universes.voiceConfig} || ${JSON.stringify({ voice: clean })}::jsonb`
				: sql`${universes.voiceConfig} - 'voice'`,
			updatedAt: sql`${universes.updatedAt}`
		})
		.where(eq(universes.id, scope.universeId));
}

// The voice a settings form posted, in `voice`: '' to use the level above,
// 'device' (with an optional `deviceVoiceName`), 'service:<id>' for a voice
// listed from the account's service (with its `voiceName`), or 'typed' with
// the id in `typedVoiceId`. 'stale' (a voice from a service the account
// left, shown as it is) and 'typed' with no id yet leave the stored voice
// alone: unchanged.
export function scopeVoiceFromForm(
	data: FormData,
	account: AccountService
):
	| { ok: true; voice: ScopeVoice | null }
	| { ok: true; unchanged: true }
	| { ok: false; reason: string } {
	const field = (name: string) => {
		const value = data.get(name);
		return typeof value === 'string' ? value.trim() : '';
	};
	const choice = field('voice');
	if (choice === '') return { ok: true, voice: null };
	if (choice === 'stale' || (choice === 'typed' && !field('typedVoiceId'))) {
		return { ok: true, unchanged: true };
	}
	if (choice === 'device') {
		const name = field('deviceVoiceName');
		if (name.length > MAX_NAME_LENGTH) return { ok: false, reason: 'That voice name is too long.' };
		return { ok: true, voice: name ? { kind: 'device', name } : { kind: 'device' } };
	}
	const listed = choice.startsWith('service:');
	if (!listed && choice !== 'typed') return { ok: false, reason: 'Pick a voice from the list.' };
	if (!account.provider || !account.profileId) {
		return { ok: false, reason: 'Connect a voice service in your Voice settings first.' };
	}
	const id = listed ? choice.slice('service:'.length).trim() : field('typedVoiceId');
	const name = (listed && field('voiceName')) || id;
	if (!id) return { ok: false, reason: 'Pick a voice from the list.' };
	if (id.length > MAX_NAME_LENGTH || name.length > MAX_NAME_LENGTH) {
		return { ok: false, reason: 'That voice name is too long.' };
	}
	const endpoint = account.endpoint || speechPreset(account.provider).endpoint;
	return {
		ok: true,
		voice: {
			kind: 'provider',
			profileId: account.profileId,
			provider: account.provider,
			endpoint,
			id,
			name
		}
	};
}
