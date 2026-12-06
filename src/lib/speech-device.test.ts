import { describe, it, expect } from 'vitest';
import { groupVoices, voiceLabel, type DeviceVoice } from './speech-device';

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
