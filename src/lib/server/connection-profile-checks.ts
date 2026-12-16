import type { Database } from './auth.ts';
import {
	ProfileKeyError,
	resolveProfile,
	updateProfile,
	type ProfileModels,
	type ResolvedProfile
} from './connection-profiles.ts';
import { listEndpointModels, testEndpointConnection, type DiscoveryDeps } from './llm/models.ts';
import { suggestedModel } from './llm/providers/model-guide.ts';
import type { ProviderId } from './llm/providers/presets.ts';
import type { ModelInfo } from './llm/providers/types.ts';
import { testEmbeddingsConnection, type EmbedDeps } from './llm/embeddings/embed.ts';
import { saveEmbeddingsDimensions } from './llm/embeddings/config.ts';
import { checkSpeechConnection } from './tts/settings.ts';
import type { SpeechProviderId } from './tts/index.ts';
import type { HttpRequest } from './tts/types.ts';

// Test connection and model discovery for one connection profile, on the
// Connections page. Each runs through the egress guard like any request.

export type CheckResult = { ok: true; message: string } | { ok: false; reason: string };

const GONE = 'That connection profile no longer exists.';

async function load(
	db: Database,
	userId: string,
	id: string
): Promise<ResolvedProfile | { reason: string }> {
	try {
		return (await resolveProfile(db, userId, id)) ?? { reason: GONE };
	} catch (err) {
		if (err instanceof ProfileKeyError) return { reason: err.message };
		throw err;
	}
}

// Sends a short request with the model given (the provider's suggestion for
// chat when none is). An embeddings test stores the vector size it found on
// that model.
export async function testProfile(
	db: Database,
	userId: string,
	id: string,
	model: string,
	deps: { assistant?: DiscoveryDeps; embeddings?: EmbedDeps; speech?: { http?: HttpRequest } } = {}
): Promise<CheckResult> {
	const profile = await load(db, userId, id);
	if ('reason' in profile) return { ok: false, reason: profile.reason };
	const conn = { endpoint: profile.endpoint, apiKey: profile.apiKey };
	if (profile.type === 'assistant') {
		const provider = profile.provider as ProviderId;
		const chosen = model.trim() || suggestedModel(provider, 'chat');
		const result = await testEndpointConnection(
			db,
			conn,
			chosen,
			provider,
			deps.assistant,
			profile.settings.extraParams
		);
		return result.ok ? { ok: true, message: `${chosen} replied: ${result.reply}` } : result;
	}
	if (profile.type === 'embeddings') {
		const chosen = model.trim();
		const result = await testEmbeddingsConnection(db, conn, chosen, deps.embeddings);
		if (!result.ok) return result;
		await saveEmbeddingsDimensions(
			db,
			userId,
			{ profileId: id, endpoint: profile.endpoint, model: chosen },
			result.dimensions
		);
		return {
			ok: true,
			message: `${chosen} works. Each of its vectors holds ${result.dimensions} numbers.`
		};
	}
	const result = await checkSpeechConnection(
		db,
		profile.provider as SpeechProviderId,
		conn,
		deps.speech
	);
	if (!result.ok) return result;
	const count = result.voices?.length ?? 0;
	return {
		ok: true,
		message:
			result.voices === null
				? 'Connected. The server does not list its voices, so type the voice to use.'
				: `Connected. ${count} ${count === 1 ? 'voice' : 'voices'} found.`
	};
}

export type ProfileDiscovery =
	| { ok: true; models: ModelInfo[]; versions?: { before: string; after: string } }
	| { ok: false; reason: string };

// Lists an Assistant profile's models and keeps what the server reported
// (prices, context windows) on the profile, replacing the last discovery.
// What the writer typed is kept. Nothing is stored when the base URL changed
// while the list was on its way.
export async function discoverProfileModels(
	db: Database,
	userId: string,
	id: string,
	deps: DiscoveryDeps = {}
): Promise<ProfileDiscovery> {
	const profile = await load(db, userId, id);
	if ('reason' in profile) return { ok: false, reason: profile.reason };
	if (profile.type !== 'assistant') {
		return { ok: false, reason: 'Only Assistant connections list their models.' };
	}
	const result = await listEndpointModels(
		db,
		{ endpoint: profile.endpoint, apiKey: profile.apiKey },
		profile.provider as ProviderId,
		deps
	);
	if (!result.ok) return result;
	let moved = false;
	const saved = await updateProfile(db, userId, id, {
		patch: (stored) => {
			if (stored.endpoint !== profile.endpoint) {
				moved = true;
				return null;
			}
			const models: ProfileModels = Object.create(null);
			for (const [model, entry] of Object.entries(stored.models)) {
				const rest = { ...entry };
				delete rest.price;
				delete rest.context;
				if (Object.keys(rest).length > 0) models[model] = rest;
			}
			for (const info of result.models) {
				if (info.id === '__proto__' || (!info.pricing && !info.contextLength)) continue;
				models[info.id] = {
					...models[info.id],
					...(info.pricing ? { price: info.pricing } : {}),
					...(info.contextLength ? { context: info.contextLength } : {})
				};
			}
			return { models };
		}
	});
	if (!saved.ok) return saved;
	if (moved) {
		return {
			ok: false,
			reason: 'The base URL changed while models were being looked up. Discover models again.'
		};
	}
	return { ...result, versions: saved.versions };
}
