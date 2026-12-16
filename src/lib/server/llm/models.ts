import type { Database } from '../auth';
import { pickModel, resolveLlmConfig, roleExtraParams } from './config';
import { advisedHttpRequest, egressHttpRequest, egressPolicy } from './egress';
import { providerFor } from './providers';
import type { ProviderId } from './providers/presets';
import type { Connection, HttpRequest, ModelInfo, Provider } from './providers/types';

// Endpoint setup helpers, through the same egress guard as completions: model discovery
// (GET /v1/models) and a test prompt. They take the submitted endpoint and key (or the
// saved config) and work before the Assistant is turned on.

export type ModelListResult = { ok: true; models: ModelInfo[] } | { ok: false; reason: string };

// Test seam, mirroring the gateway: production passes neither.
export type DiscoveryDeps = { provider?: Provider; http?: HttpRequest };

export async function listEndpointModels(
	db: Database,
	conn: Connection,
	providerId: ProviderId = 'custom',
	deps: DiscoveryDeps = {}
): Promise<ModelListResult> {
	if (!conn.endpoint.trim()) return { ok: false, reason: 'Configure an endpoint first.' };
	const policy = await egressPolicy(db);
	const http = deps.http ?? advisedHttpRequest(egressHttpRequest(policy), policy);
	const provider = deps.provider ?? providerFor(providerId);
	try {
		return { ok: true, models: await provider.listModels(conn, http) };
	} catch (err) {
		return {
			ok: false,
			reason: err instanceof Error ? err.message : 'Could not reach the endpoint.'
		};
	}
}

export type TestConnectionResult = { ok: true; reply: string } | { ok: false; reason: string };

// Send a tiny prompt to the chosen model and return its reply, confirming the
// endpoint, key, and model all work together.
export async function testEndpointConnection(
	db: Database,
	conn: Connection,
	model: string,
	providerId: ProviderId = 'custom',
	deps: DiscoveryDeps = {},
	// The extra request parameters ride along, so a test says whether the endpoint
	// accepts them rather than leaving it to the first real request. The caller
	// passes what a chat turn would send: the account's, with the chat role's own
	// laid over them.
	extraParams?: Record<string, unknown>
): Promise<TestConnectionResult> {
	if (!conn.endpoint.trim()) return { ok: false, reason: 'Configure an endpoint first.' };
	if (!model.trim()) return { ok: false, reason: 'Choose a model to test.' };
	const policy = await egressPolicy(db);
	const http = deps.http ?? advisedHttpRequest(egressHttpRequest(policy), policy);
	const provider = deps.provider ?? providerFor(providerId);
	try {
		const response = await provider.respond(
			{
				model,
				maxTokens: 64,
				messages: [
					{
						role: 'system',
						content: 'This is a connection test. Reply in one short, friendly sentence.'
					},
					{ role: 'user', content: 'Are you receiving this?' }
				],
				...(extraParams ? { extraParams } : {})
			},
			conn,
			http
		);
		const reply = response.content.trim();
		return { ok: true, reply: reply || '(the model replied with no text)' };
	} catch (err) {
		return {
			ok: false,
			reason: err instanceof Error ? err.message : 'Could not reach the endpoint.'
		};
	}
}

// Test the account's saved config; the model defaults to the chat model, then
// any configured model.
export async function testAccountConnection(
	db: Database,
	userId: string,
	model?: string,
	deps: DiscoveryDeps = {}
): Promise<TestConnectionResult> {
	const { config } = await resolveLlmConfig(db, userId);
	const chosen = model?.trim() || pickModel(config, 'chat');
	if (!chosen && config.endpoint.trim()) {
		return {
			ok: false,
			reason: 'Select Discover models, pick a model for Rubber duck, then test again.'
		};
	}
	return testEndpointConnection(
		db,
		{ endpoint: config.endpoint, apiKey: config.apiKey },
		chosen,
		config.provider,
		deps,
		roleExtraParams(config, 'chat')
	);
}
