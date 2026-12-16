import { and, eq, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { stories, universes, users } from '../db/schema.ts';
import type { SpeechProviderId } from './index.ts';
import { normaliseSpeechProviderId, speechPreset } from './presets.ts';
import { sameSpeechServer } from '../../speech-server.ts';

// The voice a universe or a story is read in, laid over the account's default
// voice the way Assistant models are (story over universe over account). An
// override only names a voice: the service, its key, model and format stay on
// the account. Kept per Narration profile, like the Assistant's model picks,
// in universes.voice_config and stories.voice_config as
// { byProfile: { <profile id, or 'none' for the device voice>: { voice } } },
// absent when the level uses the voice from the level above. So a switch of
// profile shows that profile's picks, and switching back restores them. A
// device voice chosen under 'none' also holds for any profile with no pick
// of its own there, so a story kept free stays free after a paid one is
// picked.

// A device voice may name the voice it would like; voices differ per device,
// so the name is only a hint the player looks for. A service voice remembers
// which service and address it belongs to, so one chosen before the profile
// moved to another server is never sent to the new one.
export type ScopeVoice =
	| { kind: 'device'; name?: string }
	| { kind: 'provider'; provider: SpeechProviderId; endpoint: string; id: string; name: string };

type ScopeLevel = 'account' | 'universe' | 'story';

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
		return { kind: 'provider', provider, endpoint, id, name: text(value.name) || id };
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
// universe, in plain words, or null when it is. inUse: a voice connection is
// picked (with none, the account reads with the device voice).
export function voiceNotice(layered: LayeredVoice, usable: boolean, inUse: boolean): string | null {
	if (layered.voice.kind === 'provider' && !usable) {
		return 'Your voice connection is not fully set up (it needs its base URL), so a device voice reads instead. Finish it under Connections.';
	}
	if (!layered.skipped) return null;
	const instead =
		layered.from === 'account'
			? 'your account voice'
			: `the voice chosen for ${LEVEL_PHRASE[layered.from]}`;
	if (!inUse) {
		return `The voice chosen for ${LEVEL_PHRASE[layered.skipped]} is from a voice service, and your account reads with the device voice, so ${instead} reads instead. Pick a voice connection in your Voice settings, or choose a new voice in its settings.`;
	}
	return `The voice chosen for ${LEVEL_PHRASE[layered.skipped]} belongs to another server than your voice connection uses now, so ${instead} reads instead. Choose a new voice in its settings.`;
}

export type VoiceScope = { storyId: string } | { universeId: string };

// The key a level's picks are kept under for the Narration profile in use.
export function scopeKey(profileId: string | null | undefined): string {
	return profileId ?? 'none';
}

// A level's pick for a profile, or else its pick under 'none': a device voice,
// or a service voice of the service in use (one saved before profiles, #2639).
function pickFor(own: unknown, none: unknown, account: AccountService): ScopeVoice | null {
	const shared = normaliseScopeVoice(none);
	const fits =
		shared?.kind === 'device' ||
		(shared?.kind === 'provider' && !!account.profileId && voiceOnService(shared, account));
	return normaliseScopeVoice(own) ?? (fits ? shared : null);
}

// The voices chosen on the universe and on the story for the Narration
// profile in use (profileId null: none). A story brings its own universe. Only the
// user's own universe and story count.
export async function scopeVoices(
	db: Database,
	userId: string,
	scope: VoiceScope,
	account: AccountService
): Promise<{ universe: ScopeVoice | null; story: ScopeVoice | null }> {
	const path = `{byProfile,${scopeKey(account.profileId)},voice}`;
	const universeVoice = sql<unknown>`${universes.voiceConfig} #> ${path}::text[]`;
	const universeNone = sql<unknown>`${universes.voiceConfig} #> '{byProfile,none,voice}'`;
	if ('storyId' in scope) {
		const [row] = await db
			.select({
				storyVoice: sql<unknown>`${stories.voiceConfig} #> ${path}::text[]`,
				storyNone: sql<unknown>`${stories.voiceConfig} #> '{byProfile,none,voice}'`,
				universeVoice,
				universeNone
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
			universe: pickFor(row?.universeVoice, row?.universeNone, account),
			story: pickFor(row?.storyVoice, row?.storyNone, account)
		};
	}
	const [row] = await db
		.select({ universeVoice, universeNone })
		.from(universes)
		.where(and(eq(universes.id, scope.universeId), eq(universes.ownerId, userId)));
	return { universe: pickFor(row?.universeVoice, row?.universeNone, account), story: null };
}

// The keys of the profiles a voice is chosen for at this level (see scopeKey),
// and whether the pick under 'none' is a device voice (see pickFor).
export async function scopePicks(
	db: Database,
	scope: VoiceScope
): Promise<{ keys: string[]; noneDevice: boolean }> {
	const table = 'storyId' in scope ? stories : universes;
	const id = 'storyId' in scope ? scope.storyId : scope.universeId;
	const [row] = await db
		.select({ picks: sql<unknown>`${table.voiceConfig} -> 'byProfile'` })
		.from(table)
		.where(eq(table.id, id));
	const picks =
		row?.picks && typeof row.picks === 'object'
			? (row.picks as Record<string, { voice?: unknown } | undefined>)
			: {};
	return {
		keys: Object.keys(picks),
		noneDevice: normaliseScopeVoice(picks.none?.voice)?.kind === 'device'
	};
}

// Sets the voice for a universe or a story under one Narration profile, or
// with null clears it so the level above applies again for that profile:
// its own pick, or with none the pick under 'none' it was showing
// (see pickFor). The picks for other profiles stay. The caller checks
// ownership. False when the owner no longer uses that profile, checked in
// the same statement, so a switch since the form was read stores nothing.
export async function saveScopeVoice(
	db: Database,
	scope: VoiceScope,
	profileId: string | null | undefined,
	voice: ScopeVoice | null
): Promise<boolean> {
	const clean = normaliseScopeVoice(voice);
	const table = 'storyId' in scope ? stories : universes;
	const id = 'storyId' in scope ? scope.storyId : scope.universeId;
	const picks = sql`coalesce(${table.voiceConfig} -> 'byProfile', '{}'::jsonb)`;
	const key = scopeKey(profileId);
	const next = clean
		? sql`${picks} || jsonb_build_object(${key}::text, ${JSON.stringify({ voice: clean })}::jsonb)`
		: sql`case when ${picks} ? ${key}::text then ${picks} - ${key}::text
			when ${picks} #>> '{none,voice,kind}' in ('device', 'provider') then ${picks} - 'none'
			else ${picks} end`;
	const saved = await db
		.update(table)
		.set({
			voiceConfig: sql`${table.voiceConfig} || jsonb_build_object('byProfile', ${next})`,
			updatedAt: sql`${table.updatedAt}`
		})
		.where(
			and(
				eq(table.id, id),
				sql`exists (select 1 from ${users} where ${users.id} = ${table.ownerId}
					and ${users.narrationProfileId} is not distinct from ${profileId ?? null}::uuid)`
			)
		)
		.returning({ id: table.id });
	return saved.length > 0;
}

export const SCOPE_VOICE_STALE =
	'Not saved, because your voice connection was changed somewhere else, such as in another tab. Check the voice and pick it again.';

// The voice a settings form posted, in `voice`: '' to use the level above,
// 'device' (with an optional `deviceVoiceName`), 'service:<id>' for a voice
// listed from the account's service (with its `voiceName`), or 'typed' with
// the id in `typedVoiceId`. 'stale' (a voice from a service the account
// left, shown as it is) and 'typed' with no id yet leave the stored voice
// alone: unchanged. `voiceShownProfile` and `voiceShownEndpoint` are the
// profile and base URL the form was shown for; a post for another profile, or
// a service voice for another server, than is in use now is refused as stale.
export function scopeVoiceFromForm(
	data: FormData,
	account: AccountService
):
	| { ok: true; voice: ScopeVoice | null }
	| { ok: true; unchanged: true }
	| { ok: false; reason: string; stale?: true } {
	const field = (name: string) => {
		const value = data.get(name);
		return typeof value === 'string' ? value.trim() : '';
	};
	if (data.has('voiceShownProfile') && field('voiceShownProfile') !== (account.profileId ?? '')) {
		return { ok: false, stale: true, reason: SCOPE_VOICE_STALE };
	}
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
		return { ok: false, reason: 'Pick a voice connection in your Voice settings first.' };
	}
	// A service voice is one of the server shown; a Device or inherited pick is not.
	if (
		data.has('voiceShownEndpoint') &&
		!sameSpeechServer(field('voiceShownEndpoint'), account.endpoint)
	) {
		return { ok: false, stale: true, reason: SCOPE_VOICE_STALE };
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
		voice: { kind: 'provider', provider: account.provider, endpoint, id, name }
	};
}
