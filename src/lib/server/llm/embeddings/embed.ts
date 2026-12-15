import type { Database } from '../../auth.ts';
import { logEvent } from '../../log.ts';
import { ceilingTokens } from '../context/budgets.ts';
import { advisedHttpRequest, egressHttpRequest, egressPolicy } from '../egress.ts';
import { isTransientFailure, RETRY_DELAYS_MS } from '../retry.ts';
import { SpendCapError, type SpendMeter } from '../spend.ts';
import { EMBEDDINGS_ROLE, recordAssistantUsage } from '../usage.ts';
import { EndpointReplyError, type HttpRequest, type TokenUsage } from '../providers/types.ts';
import {
	embeddingsSettings,
	resolveEmbeddings,
	saveEmbeddingsDimensions,
	storyMuted,
	type ResolvedEmbeddings
} from './config.ts';
import { openaiEmbeddings, type EmbeddingResponse, type EmbeddingsProvider } from './openai.ts';

// The one entry point for turning text into vectors with the writer's own
// embeddings model. Every request goes through the egress guard, logs a usage
// row (role 'embeddings'), and, given a spend meter, is held back if it could
// take the run past the account's spend cap.

// Refused before anything is sent: embeddings are off, not set up, or the
// Assistant's kill switch is engaged. A retry is refused the same way, so a
// job should end on it rather than retry.
export class EmbeddingsDisabledError extends Error {
	constructor() {
		super('Embeddings are turned off or not set up on this account.');
		this.name = 'EmbeddingsDisabledError';
	}
}

// The writer changed the model or server while a run was going: what it
// would now send goes to the new one, which a full index has to start over
// with.
export const MODEL_CHANGED_MESSAGE =
	'The embeddings model or server changed while indexing. Index again to use the new one.';
// The writer changed the price after starting a full index: it runs only on
// the price they saw in the estimate.
export const PRICE_CHANGED_MESSAGE =
	'The embeddings price changed after indexing started. Check the new estimate and index again.';
export class ModelChangedError extends Error {
	constructor(message = MODEL_CHANGED_MESSAGE) {
		super(message);
		this.name = 'ModelChangedError';
	}
}

// What a run started on: the model and server (see embeddingsServer) and, for
// a run the writer started from an estimate, the price per token (null for
// none). An absent price is not checked.
export type RunExpect = { model: string; server: string; price?: number | null };

// The reason settings saved since a run started stop it, or null when they
// are still the ones it expects.
export function expectChanged(
	expect: RunExpect,
	now: { model: string; server: string; price?: { prompt: number } }
): string | null {
	if (expect.model !== now.model || expect.server !== now.server) return MODEL_CHANGED_MESSAGE;
	if (expect.price !== undefined && expect.price !== (now.price?.prompt ?? null)) {
		return PRICE_CHANGED_MESSAGE;
	}
	return null;
}

// Texts per request. Well inside every supported server's limit (OpenAI takes
// 2,048 inputs, Voyage 1,000), and small enough that one failed request does
// not waste much.
export const EMBED_BATCH_SIZE = 64;

// The wait before a retry. Its timer is cleared when signal aborts.
function realSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

// A wait between retries that ends early, with the signal's reason, when the
// signal aborts, so a caller's timeout also covers the wait. The sleep is
// given the signal too (the real one clears its timer); one that ignores it
// is raced against it.
function abortableSleep(
	sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
	ms: number,
	signal: AbortSignal | undefined
): Promise<void> {
	if (!signal) return sleep(ms);
	signal.throwIfAborted();
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener('abort', onAbort, { once: true });
		sleep(ms, signal).then(
			() => {
				signal.removeEventListener('abort', onAbort);
				resolve();
			},
			(err) => {
				signal.removeEventListener('abort', onAbort);
				reject(err);
			}
		);
	});
}

export type EmbedOptions = {
	// A background run's spend meter (see jobSpendMeter). Each request is
	// recorded on it, and one that could pass the cap is not sent.
	meter?: SpendMeter;
	// The story the texts come from: required for a story's text, since a
	// story the writer muted for the Assistant is refused. Also logged with
	// the usage row.
	storyId?: string;
	signal?: AbortSignal;
	// Runs embed's database work in a place the caller keeps for it: the reads
	// before the first request (paid false), then each usage row (paid true).
	// The request itself runs outside it. A usage row follows a request that
	// was paid for, so the slot must not give up on it.
	slot?: <T>(work: () => Promise<T>, paid: boolean) => Promise<T>;
	// What a run started on (see RunExpect). Settings saved since are refused
	// with ModelChangedError before anything is sent. Without it, the model and
	// server of embed's own first read are expected, so a later request or a
	// resend never goes to a server the writer has since moved away from.
	expect?: RunExpect;
};

const noSlot = <T>(work: () => Promise<T>) => work();

// Test seam: production passes none.
export type EmbedDeps = {
	provider?: EmbeddingsProvider;
	http?: HttpRequest;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export type EmbedResult = {
	// The model that produced the vectors, the server it ran on, and how many
	// numbers each holds. Vectors from a different model, server or size are
	// not comparable with these.
	model: string;
	server: string;
	dimensions: number;
	// One vector per input text, in order.
	vectors: number[][];
};

function connection(config: ResolvedEmbeddings) {
	return { endpoint: config.endpoint, apiKey: config.apiKey };
}

async function embedBatch(
	db: Database,
	userId: string,
	config: ResolvedEmbeddings,
	input: string[],
	opts: EmbedOptions,
	provider: EmbeddingsProvider,
	http: HttpRequest,
	sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
	recheck: () => Promise<void>
): Promise<number[][]> {
	const meter = opts.meter;
	const ceiling: TokenUsage = {
		promptTokens: input.reduce((sum, text) => sum + ceilingTokens(text), 0),
		completionTokens: 0
	};
	// Only the request is retried: once it succeeded it is never sent again,
	// whatever happens to the bookkeeping after it.
	let reply: EmbeddingResponse;
	for (let attempt = 0; ; attempt += 1) {
		// Only the writer's embeddings price counts, as recordEmbeddings does: the
		// Assistant's price for a model of the same name is not this one's. With
		// none the request cannot be priced, so only a cap already reached holds
		// it back.
		const price = config.price;
		if (meter && (price ? meter.wouldPassCap(config.model, ceiling, price) : meter.capReached)) {
			meter.hold(price ? meter.exceedsCap(config.model, ceiling, price) : false);
			throw new SpendCapError();
		}
		try {
			reply = await provider.embed(
				{ model: config.model, input },
				connection(config),
				http,
				opts.signal
			);
			break;
		} catch (err) {
			if (attempt >= RETRY_DELAYS_MS.length || opts.signal?.aborted || !isTransientFailure(err)) {
				throw err;
			}
			logEvent('warn', 'embeddings.retry', {
				userId,
				model: config.model,
				attempt: attempt + 1,
				error: err instanceof Error ? err.message : 'request failed'
			});
			await abortableSleep(sleep, RETRY_DELAYS_MS[attempt], opts.signal);
			// The kill switch, a mute or new settings during the wait stop the
			// resend too.
			await recheck();
		}
	}
	meter?.recordEmbeddings(config.model, reply.usage, config.price);
	await (opts.slot ?? noSlot)(
		() =>
			recordAssistantUsage(db, {
				userId,
				storyId: opts.storyId,
				role: EMBEDDINGS_ROLE,
				provider: config.provider,
				profileId: config.profileId ?? undefined,
				model: config.model,
				usage: reply.usage,
				price: config.price
			}),
		true
	);
	return reply.vectors;
}

async function guardedHttp(db: Database, deps: EmbedDeps): Promise<HttpRequest> {
	if (deps.http) return deps.http;
	const policy = await egressPolicy(db);
	return advisedHttpRequest(egressHttpRequest(policy), policy);
}

// Embed texts with the writer's embeddings model. Throws EmbeddingsDisabledError
// when embeddings may not run (or opts.storyId is muted) and ModelChangedError
// when the settings are no longer opts.expect (or, without it, the model and
// server first read), both checked again before every request after the first
// and before every retry; SpendCapError when the next
// request could pass the meter's cap; and the endpoint's or the egress guard's
// own error otherwise.
// Requests already made stay recorded. Empty texts are refused: every server
// rejects them.
export async function embed(
	db: Database,
	userId: string,
	texts: string[],
	opts: EmbedOptions = {},
	deps: EmbedDeps = {}
): Promise<EmbedResult> {
	const { config, http } = await (opts.slot ?? noSlot)(async () => {
		if (!(await embeddingsSettings(db, userId)).ready) throw new EmbeddingsDisabledError();
		if (opts.storyId && (await storyMuted(db, opts.storyId))) throw new EmbeddingsDisabledError();
		return {
			config: await resolveEmbeddings(db, userId),
			http: await guardedHttp(db, deps)
		};
	}, false);
	// A second read: settings saved between the two may have turned it off.
	if (!config.ready) throw new EmbeddingsDisabledError();
	const changed = opts.expect && expectChanged(opts.expect, config);
	if (changed) throw new ModelChangedError(changed);
	// The requests go to config's server with config's key: settings that
	// moved to another one since stop them, whether or not the caller said
	// what it expects.
	const expect: RunExpect = opts.expect ?? { model: config.model, server: config.server };
	if (texts.some((text) => !text.trim())) throw new Error('Cannot embed an empty text.');
	const provider = deps.provider ?? openaiEmbeddings;
	const sleep = deps.sleep ?? realSleep;

	// A long run stops at the kill switch, a story mute, or settings saved
	// while earlier requests ran, rather than send the rest.
	const recheck = async () => {
		const now = await (opts.slot ?? noSlot)(async () => {
			const settings = await embeddingsSettings(db, userId);
			const muted = settings.ready && opts.storyId ? await storyMuted(db, opts.storyId) : false;
			return { settings, muted };
		}, false);
		if (!now.settings.ready || now.muted) throw new EmbeddingsDisabledError();
		const moved = expectChanged(expect, now.settings);
		if (moved) throw new ModelChangedError(moved);
	};

	// A run longer than one request that stops part way (a price change, say)
	// throws away the vectors of the requests already made, though they were
	// paid for. indexScenes groups whole scenes into one call of at most a
	// batch, so only a single scene longer than a batch reaches here, and no
	// scene is fully covered by the batches before the stop: there is nothing
	// it could store.
	const vectors: number[][] = [];
	for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
		if (start > 0) await recheck();
		const batch = texts.slice(start, start + EMBED_BATCH_SIZE);
		vectors.push(
			...(await embedBatch(db, userId, config, batch, opts, provider, http, sleep, recheck))
		);
	}
	const dimensions = vectors[0]?.length ?? config.dimensions ?? 0;
	if (vectors.some((vector) => vector.length !== dimensions)) {
		throw new EndpointReplyError('The endpoint returned embeddings of different sizes.');
	}
	return { model: config.model, server: config.server, dimensions, vectors };
}

export type TestEmbeddingsResult = { ok: true; dimensions: number } | { ok: false; reason: string };

// Embed one short text with the saved settings and report the vector size,
// storing it with the config. Works before embeddings are switched on, since
// the writer is mid-setup. Like the Assistant's test, it is not logged.
export async function testEmbeddings(
	db: Database,
	userId: string,
	deps: EmbedDeps = {}
): Promise<TestEmbeddingsResult> {
	try {
		// Inside the try: a key saved under another APP_SECRET fails to decrypt.
		const config = await resolveEmbeddings(db, userId);
		const result = await testEmbeddingsConnection(db, connection(config), config.model, deps);
		if (result.ok) await saveEmbeddingsDimensions(db, userId, config, result.dimensions);
		return result;
	} catch (err) {
		return {
			ok: false,
			reason: err instanceof Error ? err.message : 'Could not reach the endpoint.'
		};
	}
}

// Embed one short text on a connection and report the vector size; stores
// nothing (a connection profile's test stores it on the profile).
export async function testEmbeddingsConnection(
	db: Database,
	conn: { endpoint: string; apiKey: string },
	model: string,
	deps: EmbedDeps = {}
): Promise<TestEmbeddingsResult> {
	if (!conn.endpoint) return { ok: false, reason: 'Enter a base URL first.' };
	if (!model) return { ok: false, reason: 'Enter a model name first.' };
	try {
		const provider = deps.provider ?? openaiEmbeddings;
		const reply = await provider.embed(
			{ model, input: ['This is a connection test.'] },
			conn,
			await guardedHttp(db, deps)
		);
		return { ok: true, dimensions: reply.vectors[0].length };
	} catch (err) {
		return {
			ok: false,
			reason: err instanceof Error ? err.message : 'Could not reach the endpoint.'
		};
	}
}
