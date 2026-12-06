import type { Database } from '../auth';
import {
	pickModel,
	resolveLlmConfig,
	roleExtraParams,
	saveDiscoverySnapshots,
	type ModelContextMap,
	type ModelPricing
} from './config';
import { advisedHttpRequest, egressHttpRequest, egressPolicy } from './egress';
import { providerFor } from './providers';
import type { ProviderId } from './providers/presets';
import type { Connection, HttpRequest, ModelInfo, Provider } from './providers/types';

// Endpoint setup helpers, all through the same egress guard as completions, for
// the account Assistant settings (UI deferred):
//  - model discovery (GET /v1/models), so the writer picks from a dropdown
//    instead of typing a model name;
//  - a "test connection" that sends a tiny prompt and returns the model's reply,
//    so the writer sees it actually works (the SMTP "send a test" analogue).
// Each takes the submitted endpoint/key (or the saved config) and works before
// the master toggle is on, since the writer is mid-setup.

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

// Discover models from the account's saved config. Works before the master
// toggle is on (the writer is mid-setup); only an endpoint is required.
export async function discoverModels(
	db: Database,
	userId: string,
	deps: DiscoveryDeps = {}
): Promise<DiscoveryResult> {
	const { config } = await resolveLlmConfig(db, userId);
	const result = await listEndpointModels(
		db,
		{ endpoint: config.endpoint, apiKey: config.apiKey },
		config.provider,
		deps
	);
	// Snapshot any reported prices so the usage log can estimate costs, and any
	// reported context windows so the Assistant can size what it sends; an
	// endpoint that reports neither clears the previous snapshots. A window the
	// writer entered by hand lives in a separate map and survives this.
	if (result.ok) {
		const pricing: ModelPricing = {};
		const context: ModelContextMap = {};
		for (const model of result.models) {
			if (model.pricing) pricing[model.id] = model.pricing;
			if (model.contextLength) context[model.id] = model.contextLength;
		}
		const stored = await saveDiscoverySnapshots(db, userId, config, { pricing, context });
		if (!stored) {
			return {
				ok: false,
				reason:
					'The provider or base URL changed while models were being looked up. Discover models again.'
			};
		}
	}
	return result.ok ? { ...result, provider: config.provider, endpoint: config.endpoint } : result;
}

// The connection a discovery ran on rides along with its list.
export type DiscoveryResult =
	| (ModelListResult & { ok: false })
	| { ok: true; models: ModelInfo[]; provider: ProviderId; endpoint: string };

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
