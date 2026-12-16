import { describe, expect, it } from 'vitest';
import {
	layerVoice,
	normaliseScopeVoice,
	scopeVoiceFromForm,
	voiceNotice,
	type AccountVoice,
	type ScopeVoice
} from './scope-voice';
import { speechPreset } from './presets';

const EL = speechPreset('elevenlabs').endpoint;
const account: AccountVoice = {
	provider: 'elevenlabs',
	endpoint: EL,
	voice: { kind: 'provider', id: 'acct', name: 'Account' }
};
const universe: ScopeVoice = {
	kind: 'provider',
	provider: 'elevenlabs',
	endpoint: EL,
	id: 'uni',
	name: 'Uni'
};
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

	it('passes over a voice saved for another address of the same service', () => {
		const moved: AccountVoice = { ...account, endpoint: 'https://speech.example.com/' };
		expect(layerVoice(moved, universe, null)).toEqual({
			voice: account.voice,
			from: 'account',
			skipped: 'universe'
		});
		// The same address written differently still matches.
		expect(layerVoice({ ...account, endpoint: `${EL.toUpperCase()}/` }, universe, null).from).toBe(
			'universe'
		);
		// An account with no address stored reads as the service's own.
		expect(layerVoice({ ...account, endpoint: '' }, universe, null).from).toBe('universe');
	});

	it('counts another path on the same host as another server, as the account does', () => {
		const onPath: ScopeVoice = {
			kind: 'provider',
			provider: 'elevenlabs',
			endpoint: 'https://speech.lan/kokoro/v1',
			id: 'uni',
			name: 'Uni'
		};
		const at = (endpoint: string) => layerVoice({ ...account, endpoint }, onPath, null).from;
		expect(at('https://SPEECH.lan/kokoro/v1/')).toBe('universe');
		expect(at('https://speech.lan/piper/v1')).toBe('account');
	});

	it('passes over every service voice once the account has no service', () => {
		const deviceOnly: AccountVoice = { provider: null, endpoint: '', voice: { kind: 'device' } };
		expect(layerVoice(deviceOnly, universe, null)).toEqual({
			voice: { kind: 'device' },
			from: 'account',
			skipped: 'universe'
		});
	});
});

describe('voiceNotice', () => {
	it('says nothing when the chosen voice is used', () => {
		expect(voiceNotice(layerVoice(account, universe, story), true, true)).toBeNull();
	});

	it('names the level passed over and what reads instead', () => {
		expect(voiceNotice(layerVoice(account, null, stale), true, true)).toMatch(
			/chosen for this story belongs to another server than your voice connection uses now, so your account voice/
		);
		expect(voiceNotice(layerVoice(account, universe, stale), true, true)).toMatch(
			/so the voice chosen for this universe reads instead/
		);
	});

	it('says when a service voice is passed over because no connection is in use', () => {
		const deviceOnly: AccountVoice = { provider: null, endpoint: '', voice: { kind: 'device' } };
		expect(voiceNotice(layerVoice(deviceOnly, universe, null), false, false)).toMatch(
			/chosen for this universe is from a voice service, and your account reads with the device voice/
		);
	});

	it('says when a service voice cannot be used without a key', () => {
		expect(voiceNotice(layerVoice(account, universe, null), false, true)).toMatch(
			/not fully set up/
		);
	});
});

describe('normaliseScopeVoice', () => {
	it('keeps a well-formed voice and drops anything else', () => {
		expect(normaliseScopeVoice({ kind: 'device', name: '  Samantha ' })).toEqual(story);
		expect(normaliseScopeVoice({ kind: 'device', name: '' })).toEqual({ kind: 'device' });
		// A voice saved without an address belongs to the service's own.
		expect(normaliseScopeVoice({ kind: 'provider', provider: 'elevenlabs', id: 'v' })).toEqual({
			kind: 'provider',
			provider: 'elevenlabs',
			endpoint: EL,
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
		).toEqual({ kind: 'provider', provider: 'elevenlabs', endpoint: EL, id: 'v', name: 'V' });
	});
});

describe('scopeVoiceFromForm', () => {
	const form = (fields: Record<string, string>) => {
		const data = new FormData();
		for (const [key, value] of Object.entries(fields)) data.set(key, value);
		return data;
	};
	const service = {
		profileId: 'p1',
		provider: 'elevenlabs' as const,
		endpoint: 'https://speech.example.com'
	};
	const none = { provider: null, endpoint: '' };

	it('reads each choice', () => {
		expect(scopeVoiceFromForm(form({ voice: '' }), service)).toEqual({ ok: true, voice: null });
		expect(scopeVoiceFromForm(form({ voice: 'device' }), none)).toEqual({
			ok: true,
			voice: { kind: 'device' }
		});
		expect(
			scopeVoiceFromForm(form({ voice: 'device', deviceVoiceName: ' Samantha ' }), none)
		).toEqual({ ok: true, voice: story });
		expect(
			scopeVoiceFromForm(form({ voice: 'service:v-1', voiceName: 'Narrator' }), service)
		).toEqual({
			ok: true,
			voice: {
				kind: 'provider',
				provider: 'elevenlabs',
				endpoint: service.endpoint,
				id: 'v-1',
				name: 'Narrator'
			}
		});
		expect(scopeVoiceFromForm(form({ voice: 'typed', typedVoiceId: 'custom' }), service)).toEqual({
			ok: true,
			voice: {
				kind: 'provider',
				provider: 'elevenlabs',
				endpoint: service.endpoint,
				id: 'custom',
				name: 'custom'
			}
		});
	});

	it("stores the service's own address when the account has none", () => {
		expect(
			scopeVoiceFromForm(form({ voice: 'service:v' }), {
				profileId: 'p1',
				provider: 'elevenlabs',
				endpoint: ''
			})
		).toMatchObject({ voice: { endpoint: EL } });
	});

	it('refuses a post for another connection than the one in use', () => {
		expect(
			scopeVoiceFromForm(form({ voice: 'device', voiceShownProfile: 'p2' }), service)
		).toMatchObject({ ok: false, stale: true });
		expect(scopeVoiceFromForm(form({ voice: 'device', voiceShownProfile: 'p1' }), service)).toEqual(
			{ ok: true, voice: { kind: 'device' } }
		);
		expect(scopeVoiceFromForm(form({ voice: 'device', voiceShownProfile: '' }), none)).toEqual({
			ok: true,
			voice: { kind: 'device' }
		});
	});

	it('refuses a post for a base URL the connection has moved from', () => {
		const shown = (endpoint: string) =>
			scopeVoiceFromForm(
				form({ voice: 'service:v-1', voiceShownProfile: 'p1', voiceShownEndpoint: endpoint }),
				service
			);
		expect(shown('https://old.example.com')).toMatchObject({ ok: false, stale: true });
		expect(shown('https://SPEECH.example.com/')).toMatchObject({ ok: true });
		// A Device voice is no server's.
		expect(
			scopeVoiceFromForm(
				form({
					voice: 'device',
					voiceShownProfile: 'p1',
					voiceShownEndpoint: 'https://old.example.com'
				}),
				service
			)
		).toEqual({ ok: true, voice: { kind: 'device' } });
	});

	it('leaves the stored voice alone for a stale voice shown as is, or no id typed yet', () => {
		expect(scopeVoiceFromForm(form({ voice: 'stale' }), service)).toEqual({
			ok: true,
			unchanged: true
		});
		expect(scopeVoiceFromForm(form({ voice: 'typed', typedVoiceId: ' ' }), service)).toEqual({
			ok: true,
			unchanged: true
		});
	});

	it('refuses a service voice without a service, and unknown choices', () => {
		expect(scopeVoiceFromForm(form({ voice: 'service:v-1' }), none).ok).toBe(false);
		expect(scopeVoiceFromForm(form({ voice: 'other' }), service).ok).toBe(false);
	});
});
