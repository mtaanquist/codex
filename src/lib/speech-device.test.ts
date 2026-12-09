import { describe, it, expect, vi, afterEach } from 'vitest';
import { deviceSpeechBackend, groupVoices, voiceLabel, type DeviceVoice } from './speech-device';

const voice = (name: string, lang: string, localService = true): DeviceVoice => ({
	voiceURI: name,
	name,
	lang,
	localService,
	default: false
});

describe('groupVoices', () => {
	it('puts online voices apart from the ones on the device', () => {
		const { local, online } = groupVoices([
			voice('Google UK English', 'en-GB', false),
			voice('Daniel', 'en-GB'),
			voice('Alva', 'sv-SE')
		]);
		expect(local.map((v) => v.name)).toEqual(['Daniel', 'Alva']);
		expect(online.map((v) => v.name)).toEqual(['Google UK English']);
	});

	it('lists voices in the writing language first', () => {
		const { local } = groupVoices(
			[voice('Daniel', 'en-GB'), voice('Sara', 'da-DK'), voice('Alva', 'sv-SE')],
			'da'
		);
		expect(local.map((v) => v.name)).toEqual(['Sara', 'Daniel', 'Alva']);
	});
});

describe('voiceLabel', () => {
	it('names the voice and its language', () => {
		expect(voiceLabel(voice('Daniel', 'en-GB'))).toBe('Daniel (en-GB)');
		expect(voiceLabel(voice('Plain', ''))).toBe('Plain');
	});
});

describe('deviceSpeechBackend', () => {
	afterEach(() => {
		delete (globalThis as Record<string, unknown>).window;
		delete (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
	});
	type Spoken = { text: string; onend?: () => void; onerror?: (e: { error: string }) => void };

	function stubSynth() {
		const spoken: Spoken[] = [];
		let cancels = 0;
		const synth = {
			paused: false,
			speak: (utterance: Spoken) => spoken.push(utterance),
			cancel: () => (cancels += 1),
			pause: () => {},
			resume: () => {}
		};
		class Utterance {
			text: string;
			voice = null;
			lang = '';
			constructor(text: string) {
				this.text = text;
			}
		}
		Object.assign(globalThis, {
			window: { speechSynthesis: synth },
			SpeechSynthesisUtterance: Utterance
		});
		return { spoken, cancels: () => cancels };
	}

	it('ignores a late error from a paragraph already cancelled', () => {
		const { spoken, cancels } = stubSynth();
		const backend = deviceSpeechBackend({ voice: () => null, lang: () => '' });
		const first = { ended: vi.fn(), failed: vi.fn() };
		const second = { ended: vi.fn(), failed: vi.fn() };
		backend.speak('One.', first, 0);
		backend.cancel();
		backend.speak('Two.', second, 1);
		const before = cancels();
		spoken[0].onerror?.({ error: 'synthesis-failed' });
		expect(cancels()).toBe(before);
		expect(second.failed).not.toHaveBeenCalled();
		spoken[1].onend?.();
		expect(second.ended).toHaveBeenCalledOnce();
	});

	it('fails the paragraph speaking now on its own error', () => {
		const { spoken, cancels } = stubSynth();
		const backend = deviceSpeechBackend({ voice: () => null, lang: () => '' });
		const done = { ended: vi.fn(), failed: vi.fn() };
		backend.speak('One.', done, 0);
		spoken[0].onerror?.({ error: 'synthesis-failed' });
		expect(cancels()).toBe(1);
		expect(done.failed).toHaveBeenCalledOnce();
	});
});
