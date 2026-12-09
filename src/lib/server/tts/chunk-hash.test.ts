import { describe, expect, it } from 'vitest';
import { serverChunkHash, speechServer, type SceneVoice } from './chunk-hash.ts';

const voice: SceneVoice = {
	provider: 'openai-compatible',
	server: speechServer('https://speech.lan/kokoro/v1'),
	voiceId: 'af_bella',
	model: 'tts-1',
	format: 'mp3'
};

describe('speechServer', () => {
	it('keeps the whole base URL, so two servers on one domain stay apart', () => {
		expect(speechServer('https://speech.lan/kokoro/v1')).toBe('https://speech.lan/kokoro/v1');
		expect(serverChunkHash('She ran.', voice)).not.toBe(
			serverChunkHash('She ran.', { ...voice, server: speechServer('https://speech.lan/piper/v1') })
		);
	});

	it('takes the same server written another way as the same', () => {
		expect(speechServer(' HTTPS://Speech.LAN/kokoro/v1/ ')).toBe('https://speech.lan/kokoro/v1');
		expect(speechServer('https://api.elevenlabs.io')).toBe('https://api.elevenlabs.io');
		expect(speechServer('https://api.elevenlabs.io/')).toBe('https://api.elevenlabs.io');
	});
});
