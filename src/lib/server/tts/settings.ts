import { and, eq, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { connectionProfiles, users } from '../db/schema.ts';
import { NOT_CHANGED } from '../llm/config.ts';
import {
	asObject,
	listProfiles,
	ProfileKeyError,
	resolveUseProfile,
	useProfile,
	type Profile
} from '../connection-profiles.ts';
import {
	EgressDeniedError,
	EgressTimeoutError,
	egressAdvice,
	egressHttpRequest,
	egressPolicy,
	type EgressPolicy
} from '../llm/egress.ts';
import { speechProviderFor, type SpeechProviderId } from './index.ts';
import { normaliseSpeechProviderId, speechPreset } from './presets.ts';
import {
	layerVoice,
	scopeVoices,
	type AccountVoice,
	type LayeredVoice,
	type VoiceScope
} from './scope-voice.ts';
import { PROBE_TEXT } from './openai-speech.ts';
import { releaseSpeech, reserveSpeech, settleSpeech } from './usage.ts';
import {
	SpeechProviderError,
	type HttpRequest,
	type SpeechConnection,
	type SpeechProbe,
	type SpeechVoice,
	UNREACHABLE_MESSAGE
} from './types.ts';
import { errorFields, logEvent } from '../log.ts';

// The writer's Voice settings. Which Narration connection profile reads is
// users.narration_profile_id (none: the device voice); the service, base URL,
// key and price per model live on that profile (connection-profiles.ts). Kept
// in users.voice_config: the picks made under each profile (default voice,
// model, format) by profile id in byProfile, so switching back restores them,
// and the monthly spend cap, which is the use's, not the profile's. The old
// connection keys of voice_config stay in place, unread, for one release.
// The device voice needs none of it: which voice a device uses is chosen and
// kept on that device.

type VoicePicks = {
	// The default voice on the service. Absent means the device voice.
	voice?: { id: string; name: string };
	// Absent means the service's default (see SpeechPreset).
	model?: string;
	format?: string;
};

type StoredVoiceConfig = {
	byProfile: Record<string, VoicePicks>;
	// The most speech may spend in one calendar month, in USD, across all
	// listening. Kept apart from the Assistant's spend. Absent means no cap.
	spendCapUsd?: number;
};

const MAX_NAME_LENGTH = 200;
const FORMAT_PATTERN = /^[a-z0-9_]{1,64}$/i;

function text(raw: unknown): string {
	return typeof raw === 'string' ? raw.trim() : '';
}

function amount(raw: unknown): number | undefined {
	return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

function normalisePicks(raw: unknown): VoicePicks {
	const value = asObject(raw);
	const voice = asObject(value.voice);
	const voiceId = text(voice.id);
	return {
		...(voiceId ? { voice: { id: voiceId, name: text(voice.name) || voiceId } } : {}),
		...(text(value.model) ? { model: text(value.model) } : {}),
		...(text(value.format) ? { format: text(value.format) } : {})
	};
}

function normaliseVoiceConfig(raw: unknown): StoredVoiceConfig {
	const value = asObject(raw);
	const cap = amount(value.spendCapUsd);
	return {
		byProfile: Object.fromEntries(
			Object.entries(asObject(value.byProfile)).map(([id, picks]) => [id, normalisePicks(picks)])
		),
		// A cap of 0 is a real cap: nothing may be spent.
		...(cap !== undefined ? { spendCapUsd: cap } : {})
	};
}

async function readConfig(db: Database, userId: string): Promise<StoredVoiceConfig> {
	const [row] = await db
		.select({ voiceConfig: users.voiceConfig })
		.from(users)
		.where(eq(users.id, userId));
	return normaliseVoiceConfig(row?.voiceConfig);
}

// The key-free view for the account page and what needs no key. provider is
// null while no Narration profile is in use (the device voice). model and
// format have the service's defaults applied; empty with no profile. The
// price is the profile's for the model read with.
export type VoiceView = {
	profileId: string | null;
	profileName: string | null;
	provider: SpeechProviderId | null;
	endpoint: string;
	hasKey: boolean;
	// Whether the service can be used: it has its address, and its key when
	// it needs one.
	connected: boolean;
	voice: { id: string; name: string } | null;
	model: string;
	format: string;
	pricePer1kCharsUsd?: number;
	spendCapUsd?: number;
};

function viewOf(
	config: StoredVoiceConfig,
	profile: (Profile & { hasKey: boolean }) | null
): VoiceView {
	const provider = profile ? normaliseSpeechProviderId(profile.provider) : null;
	const preset = provider ? speechPreset(provider) : null;
	const picks = (profile && config.byProfile[profile.id]) || {};
	const endpoint = profile?.endpoint ?? '';
	const model = picks.model ?? preset?.defaultModel ?? '';
	return {
		profileId: profile?.id ?? null,
		profileName: profile?.name ?? null,
		provider,
		endpoint,
		hasKey: !!profile?.hasKey,
		connected: !!preset && !!endpoint && (!!profile?.hasKey || !preset.keyRequired),
		voice: (provider && picks.voice) || null,
		model,
		format: picks.format ?? preset?.defaultFormat ?? '',
		pricePer1kCharsUsd: profile?.models[model]?.pricePer1kCharsUsd,
		spendCapUsd: config.spendCapUsd
	};
}

export async function voiceView(db: Database, userId: string): Promise<VoiceView> {
	const [config, profile] = await Promise.all([
		readConfig(db, userId),
		useProfile(db, userId, 'narration')
	]);
	return viewOf(config, profile);
}

// The view of each of the writer's Narration profiles, as if it were in use.
export async function narrationViews(db: Database, userId: string): Promise<VoiceView[]> {
	const [config, profiles] = await Promise.all([
		readConfig(db, userId),
		listProfiles(db, userId, 'narration')
	]);
	return profiles.map((profile) => viewOf(config, profile));
}

// The account's voice as a universe's or story's choice is laid over it.
export function accountVoice(view: VoiceView): AccountVoice {
	return {
		profileId: view.profileId,
		provider: view.provider,
		endpoint: view.endpoint,
		voice: view.voice ? { kind: 'provider', ...view.voice } : { kind: 'device' }
	};
}

// What playback runs with. The key is plaintext here and must not leave the
// server. connection is null while no profile is in use, or it has no base
// URL, or no key is saved for a service that needs one (its apiKey is empty
// for a server that takes none), and voice says the device voice is the
// default when no service voice is chosen. With a scope, voice is the one
// chosen for that universe or story (see scope-voice.ts), and from and
// skipped say where it came from.
export type ResolvedVoiceSettings = {
	profileId: string | null;
	provider: SpeechProviderId | null;
	// The base URL, empty when none is saved (a server that needs one).
	endpoint: string;
	connection: SpeechConnection | null;
	voice: LayeredVoice['voice'];
	from: LayeredVoice['from'];
	skipped?: LayeredVoice['skipped'];
	model: string;
	format: string;
	pricePer1kCharsUsd?: number;
	spendCapUsd?: number;
};

// The settings without the key, for what needs no connection: finding audio
// already saved. connected says whether a connection would be made; the key
// is not read, so one that can no longer be decrypted still counts.
export type VoiceIdentity = Omit<ResolvedVoiceSettings, 'connection'> & {
	connected: boolean;
};

function identityOf(
	view: VoiceView,
	chosen: Awaited<ReturnType<typeof scopeVoices>>
): VoiceIdentity {
	return {
		profileId: view.profileId,
		provider: view.provider,
		endpoint: view.endpoint,
		connected: view.connected,
		...layerVoice(accountVoice(view), chosen.universe, chosen.story),
		model: view.model,
		format: view.format,
		pricePer1kCharsUsd: view.pricePer1kCharsUsd,
		spendCapUsd: view.spendCapUsd
	};
}

const NO_SCOPE = { universe: null, story: null };

export async function resolveVoiceIdentity(
	db: Database,
	userId: string,
	scope?: VoiceScope
): Promise<VoiceIdentity> {
	const view = await voiceView(db, userId);
	return identityOf(view, scope ? await scopeVoices(db, userId, scope, view.profileId) : NO_SCOPE);
}

// Throws ProfileKeyError when the profile's key cannot be decrypted.
export async function resolveVoiceSettings(
	db: Database,
	userId: string,
	scope?: VoiceScope
): Promise<ResolvedVoiceSettings> {
	const [config, profile] = await Promise.all([
		readConfig(db, userId),
		resolveUseProfile(db, userId, 'narration')
	]);
	const view = viewOf(config, profile && { ...profile, hasKey: !!profile.apiKey });
	const chosen = scope ? await scopeVoices(db, userId, scope, view.profileId) : NO_SCOPE;
	const { connected, ...identity } = identityOf(view, chosen);
	return {
		...identity,
		connection: connected && profile ? { endpoint: view.endpoint, apiKey: profile.apiKey } : null
	};
}

// A field left out keeps what is stored, so a form posts only what the writer
// edited (see #lib/edited-fields). The voice, model and format are kept for
// the profile in use.
export type SaveVoiceInput = {
	// 'device' for the device voice, else the service's voice id.
	voiceId?: string;
	voiceName?: string;
	// Blank puts the service's default back.
	model?: string;
	format?: string;
	// Null clears it.
	spendCapUsd?: number | null;
	// The profile the form was shown with ('' for none); a save made for
	// another one than is in use is refused as stale.
	shownProfileId?: string;
	// Its base URL: a voice listed by the old server is not for a moved one.
	shownEndpoint?: string;
	signal?: AbortSignal;
};

export type SaveVoiceResult = { ok: true } | { ok: false; reason: string; stale?: true };

const DEVICE_VOICE = 'device';

const CONNECTION_CHANGED =
	'Not saved, because the voice connection was changed somewhere else, such as in another tab. Check the settings and make your change again.';
const CONNECTION_CHANGED_CAP_SAVED =
	'Your voice, model and format changes were not saved, because the voice connection was changed somewhere else, such as in another tab. Your spend cap was saved. Check the settings and make your change again.';
const NOT_TESTED =
	'Not tested, because the voice connection was changed somewhere else, such as in another tab. Check the settings and try again.';
const NO_CONNECTION = 'Pick a voice connection first.';
const UNKNOWN_SERVICE =
	'The voice connection in use names a service Codex cannot read with. Pick another voice connection.';

export async function saveVoiceSettings(
	db: Database,
	userId: string,
	input: SaveVoiceInput
): Promise<SaveVoiceResult> {
	return db.transaction(async (tx) => {
		const [row] = await tx
			.select({
				voiceConfig: users.voiceConfig,
				profileId: users.narrationProfileId,
				provider: connectionProfiles.provider,
				endpoint: connectionProfiles.endpoint
			})
			.from(users)
			.leftJoin(
				connectionProfiles,
				and(
					eq(connectionProfiles.id, users.narrationProfileId),
					eq(connectionProfiles.userId, users.id)
				)
			)
			.where(eq(users.id, userId))
			.for('no key update', { of: users });
		const profileId = row?.profileId ?? null;
		const existing = normaliseVoiceConfig(row?.voiceConfig);
		const provider = normaliseSpeechProviderId(row?.provider);
		const preset = provider ? speechPreset(provider) : null;
		const picks: VoicePicks = { ...(profileId ? existing.byProfile[profileId] : {}) };
		let picked =
			input.voiceId !== undefined || input.model !== undefined || input.format !== undefined;
		// The cap is the account's, so only the picks are held to the profile
		// and server shown: they are refused, and the cap is still saved (as the
		// Assistant's).
		const stale =
			picked &&
			((input.shownProfileId !== undefined && input.shownProfileId !== (profileId ?? '')) ||
				(input.shownEndpoint !== undefined && input.shownEndpoint !== (row?.endpoint ?? '')));
		if (stale) {
			picked = false;
			input = { ...input, voiceId: undefined, model: undefined, format: undefined };
		}
		if (picked && !profileId) return { ok: false, reason: NO_CONNECTION };
		if (picked && !preset) return { ok: false, reason: UNKNOWN_SERVICE };

		if (input.voiceId !== undefined) {
			const id = input.voiceId.trim();
			if (!id || id === DEVICE_VOICE) {
				delete picks.voice;
			} else {
				const name = (input.voiceName ?? '').trim() || id;
				if (id.length > MAX_NAME_LENGTH || name.length > MAX_NAME_LENGTH) {
					return { ok: false, reason: 'That voice name is too long.' };
				}
				picks.voice = { id, name };
			}
		}
		if (input.model !== undefined) {
			const model = input.model.trim();
			if (model.length > MAX_NAME_LENGTH)
				return { ok: false, reason: 'That model name is too long.' };
			// The service's default is stored as no choice, so the page can tell
			// a chosen model from the default.
			if (model && model !== preset?.defaultModel) picks.model = model;
			else delete picks.model;
		}
		if (input.format !== undefined) {
			const format = input.format.trim();
			if (format && preset?.formatFixed && !preset.formats.includes(format)) {
				return { ok: false, reason: `Pick one of the formats: ${preset.formats.join(', ')}.` };
			}
			if (format && !FORMAT_PATTERN.test(format)) {
				return {
					ok: false,
					reason: 'Enter the format as the service writes it, such as mp3_44100_64.'
				};
			}
			if (format && format !== preset?.defaultFormat) picks.format = format;
			else delete picks.format;
		}

		// The rest of the stored object (the old connection keys) stays as it is.
		const next: Record<string, unknown> = { ...asObject(row?.voiceConfig) };
		if (profileId && picked) {
			next.byProfile = { ...asObject(next.byProfile), [profileId]: picks };
		}
		if (input.spendCapUsd !== undefined) {
			const cap = input.spendCapUsd;
			if (cap === null) delete next.spendCapUsd;
			else if (Number.isFinite(cap) && cap >= 0) next.spendCapUsd = cap;
			else return { ok: false, reason: 'Enter an amount in dollars, or leave it blank.' };
		}

		if (input.signal?.aborted) return { ok: false, reason: NOT_CHANGED };
		await tx
			.update(users)
			.set({ voiceConfig: sql`${JSON.stringify(next)}::jsonb` })
			.where(eq(users.id, userId));
		if (!stale) return { ok: true };
		const capSaved = next.spendCapUsd !== asObject(row?.voiceConfig).spendCapUsd;
		return {
			ok: false,
			stale: true,
			reason: capSaved ? CONNECTION_CHANGED_CAP_SAVED : CONNECTION_CHANGED
		};
	});
}

// What Test connection found. `summary` says it in plain words for a service
// checked by reading a sample; a failed sample still brings the voices the
// server listed, so the writer can pick one and test again.
export type TestVoiceResult =
	| { ok: true; voices: SpeechVoice[]; summary?: string }
	| { ok: false; reason: string; voices?: SpeechVoice[] };

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// The probe's findings as sentences for the page.
function probeSummary(probe: SpeechProbe): string {
	const lines: string[] = [];
	if (probe.voices === null) {
		lines.push(
			'The server does not list its voices, so type the voice name its documentation gives.'
		);
	} else if (probe.voices.length === 0) {
		lines.push('The server listed no voices.');
	} else {
		lines.push(`The server listed ${plural(probe.voices.length, 'voice')}.`);
	}
	if (probe.formats.some((f) => f.accepted)) {
		lines.push(`It read a short sample with the voice ${probe.sampleVoice}.`);
	}
	if (probe.streams === true) {
		lines.push('It seems to send audio while it is still making it, so playback starts quickly.');
	} else if (probe.streams === false) {
		lines.push(
			'It seems to send each paragraph only once all of it is ready, so there may be a pause before each one plays.'
		);
	}
	const refused = probe.formats.find((f) => !f.accepted);
	const accepted = probe.formats.find((f) => f.accepted);
	if (refused && accepted) {
		lines.push(
			`It does not take the ${refused.format} format, but it does take ${accepted.format}. Choose ${accepted.format} under Audio format.`
		);
	}
	return lines.join(' ');
}

// The refusal for a key a server asked for when none is saved.
const KEY_ASKED =
	'The server asks for an API key. Enter it for this connection under Connections, then test again.';

// A probe failure that shows no sample was read: refused (the key, the
// destination) or never connected. A timeout after sending may have been.
function refusedUnsent(err: unknown): boolean {
	if (err instanceof EgressDeniedError) return true;
	if (!(err instanceof SpeechProviderError)) return false;
	return (
		err.kind === 'auth' ||
		(err.kind === 'unreachable' && !(err.cause instanceof EgressTimeoutError))
	);
}

// Runs `use` on the saved connection, with errors in plain words for the page.
async function withVoiceConnection(
	db: Database,
	userId: string,
	// profileId: the connection the caller was shown ('' for none); another
	// one in use now is refused, so nothing is sent to a connection not chosen.
	deps: { http?: HttpRequest; profileId?: string },
	use: (
		settings: ResolvedVoiceSettings & { provider: SpeechProviderId; connection: SpeechConnection },
		http: HttpRequest
	) => Promise<TestVoiceResult>
): Promise<TestVoiceResult> {
	let policy: EgressPolicy | undefined;
	let endpoint = '';
	let hasKey = false;
	try {
		const settings = await resolveVoiceSettings(db, userId);
		const { provider, connection } = settings;
		if (deps.profileId !== undefined && deps.profileId !== (settings.profileId ?? '')) {
			return { ok: false, reason: NOT_TESTED };
		}
		if (!provider) {
			return { ok: false, reason: settings.profileId ? UNKNOWN_SERVICE : NO_CONNECTION };
		}
		if (!connection) {
			return {
				ok: false,
				reason: settings.endpoint
					? "Enter the connection's API key under Connections first."
					: "Enter the server's base URL under Connections first."
			};
		}
		endpoint = connection.endpoint;
		hasKey = !!connection.apiKey;
		policy = await egressPolicy(db);
		return await use({ ...settings, provider, connection }, deps.http ?? egressHttpRequest(policy));
	} catch (err) {
		if (err instanceof EgressDeniedError) {
			return { ok: false, reason: policy ? egressAdvice(err, policy, endpoint) : err.message };
		}
		if (err instanceof SpeechProviderError && err.kind === 'auth' && !hasKey) {
			return { ok: false, reason: KEY_ASKED };
		}
		if (err instanceof SpeechProviderError || err instanceof ProfileKeyError) {
			return { ok: false, reason: err.message };
		}
		logEvent('error', 'speech.connection_failed', errorFields(err));
		return { ok: false, reason: UNREACHABLE_MESSAGE };
	}
}

// Lists the voices on the saved connection and nothing more, so it never
// reads (or pays for) a sample: for the voice pickers on a universe's or a
// story's settings page.
export async function listServiceVoices(
	db: Database,
	userId: string,
	deps: { http?: HttpRequest; signal?: AbortSignal } = {}
): Promise<TestVoiceResult> {
	return withVoiceConnection(db, userId, deps, async (settings, http) => ({
		ok: true,
		voices: await speechProviderFor(settings.provider).listVoices(
			settings.connection,
			http,
			deps.signal
		)
	}));
}

// Checks the saved connection: lists the voices on the account, or, for a
// service checked by trying it, lists what it can and reads a short sample.
// Errors come back in plain words for the page.
export async function testVoiceConnection(
	db: Database,
	userId: string,
	deps: { http?: HttpRequest; signal?: AbortSignal; timeZone?: string; profileId?: string } = {}
): Promise<TestVoiceResult> {
	return withVoiceConnection(db, userId, deps, async (settings, http) => {
		const preset = speechPreset(settings.provider);
		const provider = speechProviderFor(settings.provider);
		if (!provider.probe) {
			const voices = await provider.listVoices(settings.connection, http, deps.signal);
			return { ok: true, voices };
		}
		// The sample is speech like any other: it counts toward the month and
		// is not read once the cap is reached. Two samples at most are held.
		const model = settings.model || preset.defaultModel;
		const reservation = await reserveSpeech(db, {
			userId,
			sceneId: null,
			profileId: settings.profileId,
			provider: settings.provider,
			model,
			voiceId: settings.voice.kind === 'provider' ? settings.voice.id : '',
			characters: 2 * Array.from(PROBE_TEXT).length,
			pricePer1kCharsUsd: settings.pricePer1kCharsUsd,
			spendCapUsd: settings.spendCapUsd,
			timeZone: deps.timeZone ?? 'UTC'
		});
		// A sample counts once the service took it, even if it was then cut off.
		// When the probe throws (a stop, a timeout) it cannot say which samples
		// were taken, so each one sent counts, as listening keeps a chunk's
		// reservation once its request went out. Only none sent is freed.
		let sent = 0;
		const settle = async (read: number) => {
			if (!reservation.ok) return;
			if (read === 0) await releaseSpeech(db, reservation.id).catch(() => {});
			else
				await settleSpeech(db, reservation.id, {
					characters: read * Array.from(PROBE_TEXT).length,
					reported: false,
					requestId: null
				}).catch(() => {});
		};
		let probe: SpeechProbe;
		try {
			probe = await provider.probe(
				{
					voice: settings.voice.kind === 'provider' ? settings.voice.id : undefined,
					model,
					format: settings.format || preset.defaultFormat,
					sample: reservation.ok,
					onSent: () => (sent += 1)
				},
				settings.connection,
				http,
				deps.signal
			);
		} catch (err) {
			await settle(refusedUnsent(err) ? 0 : sent);
			throw err;
		}
		await settle(probe.formats.filter((f) => f.accepted).length);
		const voices = probe.voices ?? [];
		if (probe.failure) {
			const failure =
				probe.failure.kind === 'auth' && !settings.connection.apiKey
					? KEY_ASKED
					: probe.failure.message;
			return {
				ok: false,
				reason: `Reading a short sample with the voice ${probe.sampleVoice} did not work. ${failure}`,
				voices
			};
		}
		const summary = reservation.ok
			? probeSummary(probe)
			: reservation.reason === 'no-price'
				? `${probeSummary(probe)} It did not read a sample, because you have a monthly spend cap but no price. Enter the price (0 for a free server), or empty the cap.`
				: `${probeSummary(probe)} It did not read a sample, because listening has reached your monthly spend cap.`;
		return { ok: true, voices, summary };
	});
}

// Checks a speech connection without reading a sample, so it costs nothing:
// lists the voices, or for a server checked by trying it, reaches it and lists
// what it can. For Test connection on the Connections page.
export async function checkSpeechConnection(
	db: Database,
	providerId: SpeechProviderId,
	connection: SpeechConnection,
	deps: { http?: HttpRequest; signal?: AbortSignal } = {}
): Promise<{ ok: true; voices: SpeechVoice[] | null } | { ok: false; reason: string }> {
	if (!connection.endpoint) return { ok: false, reason: "Enter the server's base URL first." };
	if (speechPreset(providerId).keyRequired && !connection.apiKey) {
		return { ok: false, reason: 'Enter your API key first.' };
	}
	const policy = await egressPolicy(db);
	const http = deps.http ?? egressHttpRequest(policy);
	const provider = speechProviderFor(providerId);
	try {
		const voices = provider.probe
			? (await provider.probe({ sample: false }, connection, http, deps.signal)).voices
			: await provider.listVoices(connection, http, deps.signal);
		return { ok: true, voices };
	} catch (err) {
		if (err instanceof EgressDeniedError) {
			return { ok: false, reason: egressAdvice(err, policy, connection.endpoint) };
		}
		if (err instanceof SpeechProviderError && err.kind === 'auth' && !connection.apiKey) {
			return { ok: false, reason: KEY_ASKED };
		}
		if (err instanceof SpeechProviderError) return { ok: false, reason: err.message };
		logEvent('error', 'speech.connection_failed', errorFields(err));
		return { ok: false, reason: UNREACHABLE_MESSAGE };
	}
}
