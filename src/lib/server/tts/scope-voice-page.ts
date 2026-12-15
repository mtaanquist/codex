import type { Database } from '../auth.ts';
import { speechPreset } from './presets.ts';
import { listProfiles } from '../connection-profiles.ts';
import {
	layerVoice,
	scopeKey,
	scopePicks,
	scopeVoices,
	type LayeredVoice,
	type ScopeVoice,
	type VoiceScope,
	voiceOnService
} from './scope-voice.ts';
import { accountVoice, voiceView } from './settings.ts';

// What the Voice section on a universe's or a story's settings page shows.
export type ScopeVoiceSettings = {
	// The voice chosen at this level, or null to use the level above.
	saved: ScopeVoice | null;
	// What "use the voice above" reads with, as a label.
	inherited: string;
	// The account's voice service, for its voices; null with none picked.
	// connected: set up enough to ask (a base URL, and a key if it needs one).
	service: { label: string; connected: boolean } | null;
	// The saved voice belongs to another server than the connection uses now,
	// so it is passed over.
	savedStale: boolean;
	// The Narration connection in use ('' and null for the device voice): the
	// picks are kept per connection, and a save names the one it was made for.
	profileId: string;
	// Its base URL, so the page asks again for the voices when it changes.
	endpoint: string;
	connection: string | null;
	// No voice is chosen here for this connection, but one is for another.
	otherPicks: boolean;
	// With a connection in use, the Device voice chosen here with none (see
	// pickFor): 'shown' when it reads, as this connection has no pick of its
	// own; 'behind' when clearing this connection's pick brings it back.
	sharedDevice: 'shown' | 'behind' | null;
};

function voiceLabel(voice: LayeredVoice['voice'], serviceLabel: string | null): string {
	if (voice.kind === 'device') return voice.name ? `Device voice: ${voice.name}` : 'Device voice';
	return serviceLabel ? `${serviceLabel}: ${voice.name}` : voice.name;
}

export async function scopeVoiceSettings(
	db: Database,
	userId: string,
	scope: VoiceScope
): Promise<ScopeVoiceSettings> {
	const view = await voiceView(db, userId);
	const [chosen, { keys, noneDevice }, profiles] = await Promise.all([
		scopeVoices(db, userId, scope, view.profileId),
		scopePicks(db, scope),
		listProfiles(db, userId, 'narration')
	]);
	// Picks kept for a profile since deleted do not count.
	const others = new Set(['none', ...profiles.map((p) => p.id)]);
	others.delete(scopeKey(view.profileId));
	const account = accountVoice(view);
	const forStory = 'storyId' in scope;
	const above = layerVoice(account, forStory ? chosen.universe : null, null);
	const saved = forStory ? chosen.story : chosen.universe;
	const serviceLabel = view.provider ? speechPreset(view.provider).label : null;
	return {
		saved,
		inherited: voiceLabel(above.voice, serviceLabel),
		service: serviceLabel ? { label: serviceLabel, connected: view.connected } : null,
		savedStale: saved?.kind === 'provider' && !voiceOnService(saved, account),
		profileId: view.profileId ?? '',
		endpoint: view.endpoint,
		connection: view.profileName,
		otherPicks: !saved && keys.some((key) => others.has(key)),
		sharedDevice:
			view.profileId && noneDevice ? (keys.includes(view.profileId) ? 'behind' : 'shown') : null
	};
}
