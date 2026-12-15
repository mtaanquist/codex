import { eq, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { users } from '../db/schema.ts';
import { decryptSecret, encryptSecret, secretsAvailable } from '../crypto.ts';
import { NOT_CHANGED, staleConnection } from '../llm/config.ts';
import { sameSpeechServer } from '../../speech-server.ts';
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
import { layerVoice, scopeVoices, type LayeredVoice, type VoiceScope } from './scope-voice.ts';
import { PROBE_TEXT } from './openai-speech.ts';
import { releaseSpeech, reserveSpeech, settleSpeech } from './usage.ts';
import type { VoiceClear } from '../../voice-connection.ts';
import {
	SpeechProviderError,
	type HttpRequest,
	type SpeechConnection,
	type SpeechProbe,
	type SpeechVoice,
	UNREACHABLE_MESSAGE
} from './types.ts';
import { errorFields, logEvent } from '../log.ts';

export { VOICE_CLEARS, type VoiceClear } from '../../voice-connection.ts';

// The writer's Voice settings, kept in users.voice_config: one speech service
// connected with their own key, the default voice, the model and format, the
// price they entered and a spend cap. Independent of the Assistant and its
// switch. The device voice needs none of it: which voice a device uses is
// chosen and kept on that device, so all the server records is that the
// default is the device voice.

export type StoredVoiceConfig = {
	// Null until the writer picks a service: only the device voice is offered.
	provider: SpeechProviderId | null;
	// Where the service is reached. Fixed by the preset for ElevenLabs; the
	// base URL the writer entered for an OpenAI-compatible server.
	endpoint: string;
	apiKeyEnc: string | null;
	// The default voice on the service. Absent means the device voice.
	voice?: { id: string; name: string };
	// Absent means the service's default (see SpeechPreset).
	model?: string;
	format?: string;
	// USD per 1,000 characters sent, as the writer typed it. Absent means no
	// known price, so the spend cap cannot be applied; 0 is a free service.
	pricePer1kCharsUsd?: number;
	// The most speech may spend in one calendar month, in USD, across all
	// listening. Kept apart from the Assistant's spend. Absent means no cap.
	spendCapUsd?: number;
};

const MAX_NAME_LENGTH = 200;
const MAX_ENDPOINT_LENGTH = 2000;
const FORMAT_PATTERN = /^[a-z0-9_]{1,64}$/i;

function text(raw: unknown): string {
	return typeof raw === 'string' ? raw.trim() : '';
}

function amount(raw: unknown): number | undefined {
	return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

export function normaliseVoiceConfig(raw: unknown): StoredVoiceConfig {
	const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const provider = normaliseSpeechProviderId(value.provider);
	const voice = value.voice as { id?: unknown; name?: unknown } | undefined;
	const voiceId = text(voice?.id);
	return {
		provider,
		endpoint: provider ? text(value.endpoint) || speechPreset(provider).endpoint : '',
		apiKeyEnc:
			provider && typeof value.apiKeyEnc === 'string' && value.apiKeyEnc ? value.apiKeyEnc : null,
		...(provider && voiceId ? { voice: { id: voiceId, name: text(voice?.name) || voiceId } } : {}),
		...(provider && text(value.model) ? { model: text(value.model) } : {}),
		...(provider && text(value.format) ? { format: text(value.format) } : {}),
		...(amount(value.pricePer1kCharsUsd) !== undefined
			? { pricePer1kCharsUsd: amount(value.pricePer1kCharsUsd) }
			: {}),
		// A cap of 0 is a real cap: nothing may be spent.
		...(amount(value.spendCapUsd) !== undefined ? { spendCapUsd: amount(value.spendCapUsd) } : {})
	};
}

async function readConfig(db: Database, userId: string): Promise<StoredVoiceConfig> {
	const [row] = await db
		.select({ voiceConfig: users.voiceConfig })
		.from(users)
		.where(eq(users.id, userId));
	return normaliseVoiceConfig(row?.voiceConfig);
}

// The key-free view for the account page. model and format have the
// service's defaults applied; empty with no service.
export type VoiceView = {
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

function isConnected(config: StoredVoiceConfig): boolean {
	if (!config.provider || !config.endpoint) return false;
	return config.apiKeyEnc !== null || !speechPreset(config.provider).keyRequired;
}

export async function voiceView(db: Database, userId: string): Promise<VoiceView> {
	const config = await readConfig(db, userId);
	const preset = config.provider ? speechPreset(config.provider) : null;
	return {
		provider: config.provider,
		endpoint: config.endpoint,
		hasKey: config.apiKeyEnc !== null,
		connected: isConnected(config),
		voice: config.voice ?? null,
		model: config.model ?? preset?.defaultModel ?? '',
		format: config.format ?? preset?.defaultFormat ?? '',
		pricePer1kCharsUsd: config.pricePer1kCharsUsd,
		spendCapUsd: config.spendCapUsd
	};
}

// A stored key that cannot be read back: APP_SECRET changed since it was
// saved, or the value is damaged. The writer enters the key again.
export class VoiceKeyError extends Error {
	constructor() {
		super(
			'The saved voice service API key can no longer be read. Enter it again in Voice settings.'
		);
		this.name = 'VoiceKeyError';
	}
}

// What playback runs with. The key is plaintext here and must not leave the
// server. connection is null while no service is connected, or it has no
// base URL, or no key is saved for a service that needs one (its apiKey is
// empty for a server that takes none), and voice says the device voice is the
// default when no service voice is chosen. With a scope, voice is the one
// chosen for that universe or story (see scope-voice.ts), and from and
// skipped say where it came from.
export type ResolvedVoiceSettings = {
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
// already saved. connected says whether a connection would be made (see
// isConnected); the key is not read, so one that can no longer be decrypted
// still counts.
export type VoiceIdentity = Omit<ResolvedVoiceSettings, 'connection'> & {
	connected: boolean;
};

async function loadVoice(db: Database, userId: string, scope?: VoiceScope) {
	const [config, chosen] = await Promise.all([
		readConfig(db, userId),
		scope ? scopeVoices(db, userId, scope) : { universe: null, story: null }
	]);
	const preset = config.provider ? speechPreset(config.provider) : null;
	const layered = layerVoice(
		{
			provider: config.provider,
			endpoint: config.endpoint,
			voice: config.voice ? { kind: 'provider', ...config.voice } : { kind: 'device' }
		},
		chosen.universe,
		chosen.story
	);
	const identity: VoiceIdentity = {
		provider: config.provider,
		endpoint: config.endpoint,
		connected: isConnected(config),
		...layered,
		model: config.model ?? preset?.defaultModel ?? '',
		format: config.format ?? preset?.defaultFormat ?? '',
		pricePer1kCharsUsd: config.pricePer1kCharsUsd,
		spendCapUsd: config.spendCapUsd
	};
	return { config, identity };
}

export async function resolveVoiceIdentity(
	db: Database,
	userId: string,
	scope?: VoiceScope
): Promise<VoiceIdentity> {
	return (await loadVoice(db, userId, scope)).identity;
}

// Throws VoiceKeyError when the stored key cannot be decrypted.
export async function resolveVoiceSettings(
	db: Database,
	userId: string,
	scope?: VoiceScope
): Promise<ResolvedVoiceSettings> {
	const { config, identity } = await loadVoice(db, userId, scope);
	let connection: SpeechConnection | null = null;
	if (identity.connected) {
		let apiKey = '';
		if (config.apiKeyEnc) {
			try {
				apiKey = decryptSecret(config.apiKeyEnc);
			} catch {
				throw new VoiceKeyError();
			}
		}
		connection = { endpoint: config.endpoint, apiKey };
	}
	return {
		provider: identity.provider,
		endpoint: identity.endpoint,
		connection,
		voice: identity.voice,
		from: identity.from,
		...(identity.skipped ? { skipped: identity.skipped } : {}),
		model: identity.model,
		format: identity.format,
		pricePer1kCharsUsd: identity.pricePer1kCharsUsd,
		spendCapUsd: identity.spendCapUsd
	};
}

// A field left out keeps what is stored, so a form posts only what the writer
// edited (see #lib/edited-fields).
export type SaveVoiceInput = {
	// A change of service or of base URL: posted on its own, never with the
	// other fields. The base URL applies only to a service that takes one.
	provider?: SpeechProviderId | null;
	endpoint?: string;
	// Blank keeps the stored key.
	apiKey?: string;
	// 'device' for the device voice, else the service's voice id.
	voiceId?: string;
	voiceName?: string;
	// Blank puts the service's default back.
	model?: string;
	format?: string;
	// Null clears it.
	pricePer1kCharsUsd?: number | null;
	spendCapUsd?: number | null;
	// The service the form was shown with ('' for none); a save made for
	// another one than is stored is refused as stale.
	shownProvider?: string;
	shownEndpoint?: string;
	// What a change of service may clear, as the page counted it when it
	// asked first. Absent skips the check.
	mayClear?: VoiceClear[];
	signal?: AbortSignal;
};

export type SaveVoiceResult =
	{ ok: true; cleared?: VoiceClear[] } | { ok: false; reason: string; stale?: true };

export const DEVICE_VOICE = 'device';

// A base URL as stored, or why it is refused. Plain http is allowed, since a
// server on the writer's own network rarely has a certificate.
export function checkEndpoint(raw: string): { endpoint: string } | { reason: string } {
	const endpoint = raw.trim();
	if (!endpoint) return { endpoint };
	if (endpoint.length > MAX_ENDPOINT_LENGTH) return { reason: 'That base URL is too long.' };
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return { reason: 'Enter the base URL as a web address, such as http://localhost:8880/v1.' };
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		return { reason: 'The base URL must start with http:// or https://.' };
	}
	if (url.username || url.password) {
		return { reason: 'Put the key in the API key box, not in the base URL.' };
	}
	// Request paths are added to the end, so anything after ? or # would
	// swallow them.
	if (url.search || url.hash || /[?#]/.test(endpoint)) {
		return { reason: 'Enter the base URL without anything after a ? or #.' };
	}
	return { endpoint };
}

export async function saveVoiceSettings(
	db: Database,
	userId: string,
	input: SaveVoiceInput
): Promise<SaveVoiceResult> {
	return db.transaction(async (tx) => {
		const [row] = await tx
			.select({ voiceConfig: users.voiceConfig })
			.from(users)
			.where(eq(users.id, userId))
			.for('no key update');
		const existing = normaliseVoiceConfig(row?.voiceConfig);
		const refusal = staleConnection(
			{ provider: existing.provider ?? '', endpoint: existing.endpoint },
			{
				provider: input.provider === undefined ? undefined : (input.provider ?? ''),
				endpoint: input.endpoint,
				shownProvider: input.shownProvider,
				shownEndpoint: input.shownEndpoint
			}
		);
		if (refusal) return { ok: false, reason: refusal, stale: true };

		const next: StoredVoiceConfig = { ...existing };
		const cleared: VoiceClear[] = [];
		const provider = input.provider === undefined ? existing.provider : input.provider;
		// A preset's address is its own; only a service that takes a base URL
		// stores what was posted.
		let endpoint = existing.endpoint;
		if (provider && !speechPreset(provider).endpoint) {
			if (input.endpoint !== undefined) {
				const checked = checkEndpoint(input.endpoint);
				if ('reason' in checked) return { ok: false, reason: checked.reason };
				endpoint = checked.endpoint;
			} else if (provider !== existing.provider) {
				endpoint = '';
			}
		} else if (provider !== existing.provider) {
			endpoint = provider ? speechPreset(provider).endpoint : '';
		}
		// Another service, or another server for the same one (see
		// speechServer: another address, port or path): what was saved for the
		// old one would be sent to the new one, or name voices and models it may
		// not have. A first base URL clears nothing.
		const connectionChanged =
			provider !== existing.provider ||
			(!!existing.endpoint && !!endpoint && !sameSpeechServer(endpoint, existing.endpoint)) ||
			(!!existing.endpoint && !endpoint);
		if (connectionChanged) {
			// Key, voice, model and format belong to the old service; the price
			// is that service's too. The cap is the writer's own limit and stays.
			if (existing.apiKeyEnc) cleared.push('key');
			if (existing.voice) cleared.push('voice');
			if (existing.model || existing.format) cleared.push('model');
			if (existing.pricePer1kCharsUsd !== undefined) cleared.push('price');
			if (input.mayClear && cleared.some((kind) => !input.mayClear!.includes(kind))) {
				return {
					ok: false,
					stale: true,
					reason:
						'Not changed, because settings were saved somewhere else meanwhile, such as in another tab. Check them and make the change again.'
				};
			}
			next.apiKeyEnc = null;
			delete next.voice;
			delete next.model;
			delete next.format;
			delete next.pricePer1kCharsUsd;
		}
		next.provider = provider;
		next.endpoint = endpoint;

		// A key of only spaces is no key: the stored one stays.
		const apiKey = input.apiKey?.trim();
		if (apiKey) {
			if (!next.provider) return { ok: false, reason: 'Pick a voice service first.' };
			if (!secretsAvailable()) {
				return { ok: false, reason: 'Set APP_SECRET on the server before storing an API key.' };
			}
			next.apiKeyEnc = encryptSecret(apiKey);
		}

		if (input.voiceId !== undefined) {
			const id = input.voiceId.trim();
			if (!id || id === DEVICE_VOICE) {
				delete next.voice;
			} else {
				if (!next.provider) return { ok: false, reason: 'Pick a voice service first.' };
				const name = (input.voiceName ?? '').trim() || id;
				if (id.length > MAX_NAME_LENGTH || name.length > MAX_NAME_LENGTH) {
					return { ok: false, reason: 'That voice name is too long.' };
				}
				next.voice = { id, name };
			}
		}

		const preset = next.provider ? speechPreset(next.provider) : null;
		if (input.model !== undefined) {
			const model = input.model.trim();
			if (model.length > MAX_NAME_LENGTH)
				return { ok: false, reason: 'That model name is too long.' };
			// The service's default is stored as no choice, so the page can tell
			// a chosen model from the default.
			if (model && model !== preset?.defaultModel) next.model = model;
			else delete next.model;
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
			if (format && format !== preset?.defaultFormat) next.format = format;
			else delete next.format;
		}

		if (input.pricePer1kCharsUsd !== undefined) {
			const price = input.pricePer1kCharsUsd;
			if (price === null) delete next.pricePer1kCharsUsd;
			else if (Number.isFinite(price) && price >= 0) next.pricePer1kCharsUsd = price;
			else return { ok: false, reason: 'Enter the price in dollars, or leave it blank.' };
		}
		if (input.spendCapUsd !== undefined) {
			const cap = input.spendCapUsd;
			if (cap === null) delete next.spendCapUsd;
			else if (Number.isFinite(cap) && cap >= 0) next.spendCapUsd = cap;
			else return { ok: false, reason: 'Enter an amount in dollars, or leave it blank.' };
		}

		if (input.signal?.aborted) return { ok: false, reason: NOT_CHANGED };
		// The picks kept per connection profile (migration 0158) are not this form's.
		const { byProfile } = (row?.voiceConfig ?? {}) as { byProfile?: unknown };
		await tx
			.update(users)
			.set({
				voiceConfig: sql`${JSON.stringify(byProfile ? { ...next, byProfile } : next)}::jsonb`
			})
			.where(eq(users.id, userId));
		return { ok: true, ...(cleared.length > 0 ? { cleared } : {}) };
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
export function probeSummary(probe: SpeechProbe): string {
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
	'The server asks for an API key. Enter it in your Voice settings, then test again.';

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
	deps: { http?: HttpRequest },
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
		if (!provider) return { ok: false, reason: 'Pick a voice service first.' };
		if (!connection) {
			const stored = await voiceView(db, userId);
			return {
				ok: false,
				reason: stored.endpoint ? 'Enter your API key first.' : "Enter the server's base URL first."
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
		if (err instanceof SpeechProviderError || err instanceof VoiceKeyError) {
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
	deps: { http?: HttpRequest; signal?: AbortSignal; timeZone?: string } = {}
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
