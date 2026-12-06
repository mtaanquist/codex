import { describe, expect, it } from 'vitest';
import {
	layerVoice,
	normaliseScopeVoice,
	scopeVoiceFromForm,
	voiceNotice,
	type AccountVoice,
	type ScopeVoice
} from './scope-voice';

const account: AccountVoice = {
	provider: 'elevenlabs',
	voice: { kind: 'provider', id: 'acct', name: 'Account' }
};
const universe: ScopeVoice = { kind: 'provider', provider: 'elevenlabs', id: 'uni', name: 'Uni' };
const story: ScopeVoice = { kind: 'device', name: 'Samantha' };
// A voice from a service the account no longer uses.
const stale = {
	kind: 'provider',
	provider: 'old-service',
	id: 'old',
	name: 'Old'
} as unknown as ScopeVoice;

describe('layerVoice', () => {
	it('takes the story over the universe over the account', () => {
		expect(layerVoice(account, universe, story)).toEqual({
			voice: { kind: 'device', name: 'Samantha' },
			from: 'story'
		});
		expect(layerVoice(account, universe, null)).toEqual({
			voice: { kind: 'provider', id: 'uni', name: 'Uni' },
			from: 'universe'
		});
		expect(layerVoice(account, null, null)).toEqual({ voice: account.voice, from: 'account' });
	});

	it('reads a device voice with no name as the device voice', () => {
		expect(layerVoice(account, null, { kind: 'device' })).toEqual({
			voice: { kind: 'device' },
			from: 'story'
		});
	});

	it('passes over a voice from another service and says so', () => {
		expect(layerVoice(account, null, stale)).toEqual({
			voice: account.voice,
			from: 'account',
			skipped: 'story'
		});
		expect(layerVoice(account, universe, stale)).toEqual({
			voice: { kind: 'provider', id: 'uni', name: 'Uni' },
			from: 'universe',
			skipped: 'story'
		});
	});

	it('passes over every service voice once the account has no service', () => {
		const deviceOnly: AccountVoice = { provider: null, voice: { kind: 'device' } };
		expect(layerVoice(deviceOnly, universe, null)).toEqual({
			voice: { kind: 'device' },
			from: 'account',
			skipped: 'universe'
		});
	});
});

describe('voiceNotice', () => {
	it('says nothing when the chosen voice is used', () => {
		expect(voiceNotice(layerVoice(account, universe, story), true)).toBeNull();
	});

	it('names the level passed over and what reads instead', () => {
		expect(voiceNotice(layerVoice(account, null, stale), true)).toMatch(
			/chosen for this story belongs to a voice service you no longer use, so your account voice/
		);
		expect(voiceNotice(layerVoice(account, universe, stale), true)).toMatch(
			/so the voice chosen for this universe reads instead/
		);
	});

	it('says when a service voice cannot be used without a key', () => {
		expect(voiceNotice(layerVoice(account, universe, null), false)).toMatch(/no saved API key/);
	});
});

describe('normaliseScopeVoice', () => {
	it('keeps a well-formed voice and drops anything else', () => {
		expect(normaliseScopeVoice({ kind: 'device', name: '  Samantha ' })).toEqual(story);
		expect(normaliseScopeVoice({ kind: 'device', name: '' })).toEqual({ kind: 'device' });
		expect(normaliseScopeVoice({ kind: 'provider', provider: 'elevenlabs', id: 'v' })).toEqual({
			kind: 'provider',
			provider: 'elevenlabs',
			id: 'v',
			name: 'v'
		});
		expect(normaliseScopeVoice({ kind: 'provider', provider: 'elevenlabs', id: '' })).toBeNull();
		expect(normaliseScopeVoice({ kind: 'provider', provider: 'nope', id: 'v' })).toBeNull();
		expect(normaliseScopeVoice({ kind: 'provider', apiKey: 'x' })).toBeNull();
		expect(normaliseScopeVoice(null)).toBeNull();
	});

	it('never keeps a key or anything but the voice', () => {
		expect(
			normaliseScopeVoice({
				kind: 'provider',
				provider: 'elevenlabs',
				id: 'v',
				name: 'V',
				apiKey: 'secret'
			})
		).toEqual({ kind: 'provider', provider: 'elevenlabs', id: 'v', name: 'V' });
	});
});

describe('scopeVoiceFromForm', () => {
	const form = (fields: Record<string, string>) => {
		const data = new FormData();
		for (const [key, value] of Object.entries(fields)) data.set(key, value);
		return data;
	};

	it('reads each choice', () => {
		expect(scopeVoiceFromForm(form({ voice: '' }), 'elevenlabs')).toEqual({
			ok: true,
			voice: null
		});
		expect(scopeVoiceFromForm(form({ voice: 'device' }), null)).toEqual({
			ok: true,
			voice: { kind: 'device' }
		});
		expect(
			scopeVoiceFromForm(form({ voice: 'device', deviceVoiceName: ' Samantha ' }), null)
		).toEqual({ ok: true, voice: story });
		expect(
			scopeVoiceFromForm(form({ voice: 'service:v-1', voiceName: 'Narrator' }), 'elevenlabs')
		).toEqual({
			ok: true,
			voice: { kind: 'provider', provider: 'elevenlabs', id: 'v-1', name: 'Narrator' }
		});
		expect(
			scopeVoiceFromForm(form({ voice: 'typed', typedVoiceId: 'custom' }), 'elevenlabs')
		).toEqual({
			ok: true,
			voice: { kind: 'provider', provider: 'elevenlabs', id: 'custom', name: 'custom' }
		});
	});

	it('refuses a service voice without a service or an id', () => {
		expect(scopeVoiceFromForm(form({ voice: 'service:v-1' }), null).ok).toBe(false);
		expect(scopeVoiceFromForm(form({ voice: 'typed', typedVoiceId: ' ' }), 'elevenlabs').ok).toBe(
			false
		);
		expect(scopeVoiceFromForm(form({ voice: 'other' }), 'elevenlabs').ok).toBe(false);
	});
});
