import {
	ELEVENLABS_BASE_URL,
	ELEVENLABS_CHARACTER_LIMITS,
	ELEVENLABS_DEFAULT_FORMAT,
	ELEVENLABS_DEFAULT_MODEL
} from './elevenlabs.ts';
import { SPEECH_PROVIDER_IDS, type SpeechProviderId } from './index.ts';

// What the Voice settings show and store for each speech service. A service
// with a fixed address carries it here; one the writer points at their own
// server (the OpenAI-compatible adapter, later) would leave it empty and take
// a base URL instead.
export type SpeechPreset = {
	id: SpeechProviderId;
	label: string;
	endpoint: string;
	keyHint: string;
	docsUrl: string;
	defaultModel: string;
	defaultFormat: string;
	// Suggestions for the model and format boxes, in the service's own spelling.
	models: string[];
	formats: string[];
};

export const SPEECH_PRESETS: readonly SpeechPreset[] = [
	{
		id: 'elevenlabs',
		label: 'ElevenLabs',
		endpoint: ELEVENLABS_BASE_URL,
		keyHint: 'sk_...',
		docsUrl: 'https://elevenlabs.io/app/settings/api-keys',
		defaultModel: ELEVENLABS_DEFAULT_MODEL,
		defaultFormat: ELEVENLABS_DEFAULT_FORMAT,
		models: Object.keys(ELEVENLABS_CHARACTER_LIMITS),
		formats: ['mp3_22050_32', 'mp3_44100_64', 'mp3_44100_96', 'mp3_44100_128', 'mp3_44100_192']
	}
];

export function speechPreset(id: SpeechProviderId): SpeechPreset {
	return SPEECH_PRESETS.find((preset) => preset.id === id)!;
}

// A posted or stored provider id, or null for no service (device voice only).
export function normaliseSpeechProviderId(raw: unknown): SpeechProviderId | null {
	return (SPEECH_PROVIDER_IDS as readonly unknown[]).includes(raw)
		? (raw as SpeechProviderId)
		: null;
}
