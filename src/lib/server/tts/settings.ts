import { eq, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { users } from '../db/schema.ts';
import { decryptSecret, encryptSecret, secretsAvailable } from '../crypto.ts';
import { NOT_CHANGED, staleConnection } from '../llm/config.ts';
import { EgressDeniedError, egressHttpRequest, egressPolicy } from '../llm/egress.ts';
import { speechProviderFor, type SpeechProviderId } from './index.ts';
import { normaliseSpeechProviderId, speechPreset } from './presets.ts';
import { layerVoice, scopeVoices, type LayeredVoice, type VoiceScope } from './scope-voice.ts';
import {
	SpeechProviderError,
	type HttpRequest,
	type SpeechConnection,
	type SpeechVoice
} from './types.ts';

// The writer's Voice settings, kept in users.voice_config: one speech service
// connected with their own key, the default voice, the model and format, the
// price they entered and a spend cap. Independent of the Assistant and its
// switch. The device voice needs none of it: which voice a device uses is
// chosen and kept on that device, so all the server records is that the
// default is the device voice.

export type StoredVoiceConfig = {
	// Null until the writer picks a service: only the device voice is offered.
	provider: SpeechProviderId | null;
	// Where the service is reached. Fixed by the preset for ElevenLabs.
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

// What a change of service clears, as the page names it when it asks first.
export const VOICE_CLEARS = ['key', 'voice', 'model', 'price'] as const;
export type VoiceClear = (typeof VOICE_CLEARS)[number];

const MAX_NAME_LENGTH = 200;
const FORMAT_PATTERN = /^[a-z0-9_]{1,64}$/i;

function text(raw: unknown): string {
	return typeof raw === 'string' ? raw.trim() : '';
}

function amount(raw: unknown, allowZero: boolean): number | undefined {
	return typeof raw === 'number' && Number.isFinite(raw) && (allowZero ? raw >= 0 : raw > 0)
		? raw
		: undefined;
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
		...(amount(value.pricePer1kCharsUsd, true) !== undefined
			? { pricePer1kCharsUsd: amount(value.pricePer1kCharsUsd, true) }
			: {}),
		...(amount(value.spendCapUsd, false) !== undefined
			? { spendCapUsd: amount(value.spendCapUsd, false) }
			: {})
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
	voice: { id: string; name: string } | null;
	model: string;
	format: string;
	pricePer1kCharsUsd?: number;
	spendCapUsd?: number;
};

export async function voiceView(db: Database, userId: string): Promise<VoiceView> {
	const config = await readConfig(db, userId);
	const preset = config.provider ? speechPreset(config.provider) : null;
	return {
		provider: config.provider,
		endpoint: config.endpoint,
		hasKey: config.apiKeyEnc !== null,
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
// server. connection is null while no service is connected or no key is
// saved, and voice says the device voice is the default when no service
// voice is chosen. With a scope, voice is the one chosen for that universe
// or story (see scope-voice.ts), and from and skipped say where it came from.
export type ResolvedVoiceSettings = {
	provider: SpeechProviderId | null;
	connection: SpeechConnection | null;
	voice: LayeredVoice['voice'];
	from: LayeredVoice['from'];
	skipped?: LayeredVoice['skipped'];
	model: string;
	format: string;
	pricePer1kCharsUsd?: number;
	spendCapUsd?: number;
};

// Throws VoiceKeyError when the stored key cannot be decrypted.
export async function resolveVoiceSettings(
	db: Database,
	userId: string,
	scope?: VoiceScope
): Promise<ResolvedVoiceSettings> {
	const [config, chosen] = await Promise.all([
		readConfig(db, userId),
		scope ? scopeVoices(db, userId, scope) : { universe: null, story: null }
	]);
	const preset = config.provider ? speechPreset(config.provider) : null;
	let connection: SpeechConnection | null = null;
	if (config.provider && config.apiKeyEnc) {
		let apiKey: string;
		try {
			apiKey = decryptSecret(config.apiKeyEnc);
		} catch {
			throw new VoiceKeyError();
		}
		connection = { endpoint: config.endpoint, apiKey };
	}
	const layered = layerVoice(
		{
			provider: config.provider,
			endpoint: config.endpoint,
			voice: config.voice ? { kind: 'provider', ...config.voice } : { kind: 'device' }
		},
		chosen.universe,
		chosen.story
	);
	return {
		provider: config.provider,
		connection,
		...layered,
		model: config.model ?? preset?.defaultModel ?? '',
		format: config.format ?? preset?.defaultFormat ?? '',
		pricePer1kCharsUsd: config.pricePer1kCharsUsd,
		spendCapUsd: config.spendCapUsd
	};
}

// A field left out keeps what is stored, so a form posts only what the writer
// edited (see #lib/edited-fields).
export type SaveVoiceInput = {
	// A change of service: posted on its own, never with the other fields.
	provider?: SpeechProviderId | null;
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
				shownProvider: input.shownProvider,
				shownEndpoint: input.shownEndpoint
			}
		);
		if (refusal) return { ok: false, reason: refusal, stale: true };

		const next: StoredVoiceConfig = { ...existing };
		const cleared: VoiceClear[] = [];
		if (input.provider !== undefined && input.provider !== existing.provider) {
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
			next.provider = input.provider;
			next.endpoint = input.provider ? speechPreset(input.provider).endpoint : '';
			next.apiKeyEnc = null;
			delete next.voice;
			delete next.model;
			delete next.format;
			delete next.pricePer1kCharsUsd;
		}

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
			if (cap === null || cap === 0) delete next.spendCapUsd;
			else if (Number.isFinite(cap) && cap > 0) next.spendCapUsd = cap;
			else return { ok: false, reason: 'Enter an amount in dollars, or leave it blank.' };
		}

		if (input.signal?.aborted) return { ok: false, reason: NOT_CHANGED };
		await tx
			.update(users)
			.set({ voiceConfig: sql`${JSON.stringify(next)}::jsonb` })
			.where(eq(users.id, userId));
		return { ok: true, ...(cleared.length > 0 ? { cleared } : {}) };
	});
}

export type TestVoiceResult = { ok: true; voices: SpeechVoice[] } | { ok: false; reason: string };

// Lists the voices on the connected service, which proves the key works.
// Errors come back in plain words for the page.
export async function testVoiceConnection(
	db: Database,
	userId: string,
	deps: { http?: HttpRequest; signal?: AbortSignal } = {}
): Promise<TestVoiceResult> {
	try {
		const settings = await resolveVoiceSettings(db, userId);
		if (!settings.provider) return { ok: false, reason: 'Pick a voice service first.' };
		if (!settings.connection) return { ok: false, reason: 'Enter your API key first.' };
		const http = deps.http ?? egressHttpRequest(await egressPolicy(db));
		const voices = await speechProviderFor(settings.provider).listVoices(
			settings.connection,
			http,
			deps.signal
		);
		return { ok: true, voices };
	} catch (err) {
		if (
			err instanceof SpeechProviderError ||
			err instanceof VoiceKeyError ||
			err instanceof EgressDeniedError
		) {
			return { ok: false, reason: err.message };
		}
		return { ok: false, reason: 'Could not reach the voice service. Try again.' };
	}
}
