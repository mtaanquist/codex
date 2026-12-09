import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { Database } from '../../auth.ts';
import { embeddingIndexes, universes } from '../../db/schema.ts';
import { embeddingsView, EmbeddingsKeyError } from '../embeddings/config.ts';
import { errorFields, logEvent } from '../../log.ts';
import {
	embed,
	EmbeddingsDisabledError,
	ModelChangedError,
	type EmbedDeps
} from '../embeddings/embed.ts';
import { nearestChunks, type IndexScope } from '../embeddings/scene-index.ts';
import { SpendCapError, type SpendMeter } from '../spend.ts';
import { GateBusyError } from '../../mcp/call-gate.ts';
import { seriesField, seriesPlaces, type SeriesPlace } from '../../series.ts';

// The search_passages tool: the passages of the writer's own stories closest
// in meaning to a query, from the search index (scene_chunks). It is offered
// only where that index can answer: embeddings ready, and a universe whose
// full index finished on the current model.

export const PASSAGE_SEARCH_TOOL = 'search_passages';

export const DEFAULT_PASSAGES = 8;
export const MAX_PASSAGES = 20;
// A passage is at most MAX_CHUNK_CHARS (1,500) when indexed; this is the
// backstop should that ever grow.
export const MAX_PASSAGE_CHARS = 1500;
export const MAX_QUERY_CHARS = 1000;

export const NO_PASSAGE_INDEX =
	'Passage search is not available in this universe: its search index is not built. Use search_text instead.';
export const PASSAGES_OFF =
	'Passage search is turned off or not set up on this account. Use search_text instead.';
export const PASSAGES_FAILED =
	'the embeddings endpoint did not answer the search. Try search_text instead';
export const PASSAGES_CAPPED =
	'Passage search was not run: it could take this run past your spend cap.';
export const PASSAGES_MOVED =
	'The embeddings settings changed during the search. The universe may need indexing again with the new settings before passage search works. Use search_text instead.';
export const PASSAGES_BUSY = 'Too many calls at once. Try again.';

// Thrown when the caller's stillAllowed says no: the call ends as refused.
export class PassageSearchRefused extends Error {
	constructor() {
		super('Passage search is no longer allowed.');
		this.name = 'PassageSearchRefused';
	}
}

// Thrown when no read place came free after a request for the query was sent
// (for the final read, or a recheck before a retry): the call ends as busy,
// but its budget is spent.
export class PassageSearchBusy extends Error {
	constructor() {
		super(PASSAGES_BUSY);
		this.name = 'PassageSearchBusy';
	}
}

// Whether passage search can answer for the writer: in one universe, or in
// any of theirs when none is given (an outside app picks the universe per
// call).
export async function passageSearchReady(
	db: Database,
	userId: string,
	universeId?: string
): Promise<boolean> {
	// The key-free view: a key that no longer decrypts must not break every
	// turn and every MCP request; embed() reports it when a search is run.
	const config = await embeddingsView(db, userId);
	if (!config.ready) return false;
	const [row] = await db
		.select({ universeId: embeddingIndexes.universeId })
		.from(embeddingIndexes)
		.innerJoin(universes, eq(universes.id, embeddingIndexes.universeId))
		.where(
			and(
				eq(embeddingIndexes.userId, userId),
				universeId ? eq(embeddingIndexes.universeId, universeId) : undefined,
				isNotNull(embeddingIndexes.completedAt),
				eq(embeddingIndexes.model, config.model),
				eq(embeddingIndexes.server, config.server),
				eq(universes.ownerId, userId),
				isNull(universes.deletedAt)
			)
		)
		.limit(1);
	return Boolean(row);
}

export type PassageSearchContext = {
	db: Database;
	userId: string;
	// The universe, or one story in it when the reads are confined to it.
	scope: IndexScope;
	universeId: string;
	meter?: SpendMeter;
	signal?: AbortSignal;
	// The longest the embeddings request may take, where the caller has no
	// run of its own to stop it (an outside app's call).
	embedTimeoutMs?: number;
	// Runs database work in a place the caller keeps for reads, so a slow
	// endpoint holds no such place while the query is embedded. paid is true
	// for the usage row of a request already paid for, which the slot must
	// not give up on (see EmbedOptions.slot).
	readSlot?: <T>(work: () => Promise<T>, paid: boolean) => Promise<T>;
	// Asked at the start of each of the search's reads, embed's own unpaid
	// ones included: whether the caller may still search (an outside app may
	// be disconnected while it waits). False ends the search with
	// PassageSearchRefused.
	stillAllowed?: () => Promise<boolean>;
	deps?: EmbedDeps;
};

const anySlot = <T>(work: () => Promise<T>) => work();

function clampLimit(value: unknown): number {
	const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : NaN;
	if (Number.isNaN(n)) return DEFAULT_PASSAGES;
	return Math.max(1, Math.min(MAX_PASSAGES, n));
}

// Cosine distance (0 to 2) as the 0 to 1 similarity the tool promises: 1 is
// the closest, and a passage pointing away from the query reads as 0.
export function similarityOf(distance: number): number {
	return Math.round(Math.max(0, Math.min(1, 1 - distance)) * 1000) / 1000;
}

export async function searchPassages(
	ctx: PassageSearchContext,
	query: string,
	limit: unknown
): Promise<string> {
	const text = query.trim();
	if (!text) return 'Provide a search query.';
	if (text.length > MAX_QUERY_CHARS) {
		return `The query is too long. Keep it under ${MAX_QUERY_CHARS} characters.`;
	}
	// Checked on every call: the tool list an app or a turn was given may be
	// older than the index, and an app names its universe per call.
	const slot = ctx.readSlot ?? anySlot;
	const read = <T>(work: () => Promise<T>) =>
		slot(async () => {
			if (ctx.stillAllowed && !(await ctx.stillAllowed())) throw new PassageSearchRefused();
			return await work();
		}, false);
	// The usage row of a paid request is recorded whatever happened meanwhile.
	// embed's first read comes before any request; every later one is a
	// recheck, which only follows a request already sent.
	let embedReads = 0;
	const embedSlot = <T>(work: () => Promise<T>, paid: boolean) => {
		if (paid) return slot(work, true);
		embedReads += 1;
		return read(work);
	};
	if (!(await read(() => passageSearchReady(ctx.db, ctx.userId, ctx.universeId)))) {
		return NO_PASSAGE_INDEX;
	}
	const signals = [
		ctx.signal,
		ctx.embedTimeoutMs ? AbortSignal.timeout(ctx.embedTimeoutMs) : undefined
	].filter((signal): signal is AbortSignal => signal !== undefined);
	let vector: { model: string; server: string; vector: number[] };
	try {
		// No storyId: the query is the caller's text, not a story's.
		const result = await embed(
			ctx.db,
			ctx.userId,
			[text],
			{
				meter: ctx.meter,
				signal: signals.length > 0 ? AbortSignal.any(signals) : undefined,
				slot: embedSlot
			},
			ctx.deps
		);
		vector = { model: result.model, server: result.server, vector: result.vectors[0] ?? [] };
	} catch (err) {
		if (err instanceof PassageSearchRefused) throw err;
		if (err instanceof EmbeddingsDisabledError) return PASSAGES_OFF;
		if (err instanceof SpendCapError) return PASSAGES_CAPPED;
		if (err instanceof ModelChangedError) return PASSAGES_MOVED;
		// No place for embed's own reads. Before its first request nothing was
		// sent; on a recheck before a retry one was, so the budget stays spent.
		if (err instanceof GateBusyError) throw embedReads > 1 ? new PassageSearchBusy() : err;
		// The key error's text is ours and tells the writer what to do. An
		// endpoint's own reply is not passed on to the chat model, which may be
		// another provider and could repeat it.
		if (err instanceof EmbeddingsKeyError) return err.message;
		// The run was stopped: nothing to tell the model, and the endpoint's own
		// error must not reach it either.
		if (ctx.signal?.aborted) throw new DOMException('The search was stopped.', 'AbortError');
		logEvent('warn', 'embeddings.search_failed', { userId: ctx.userId, ...errorFields(err) });
		// eslint-disable-next-line preserve-caught-error -- the cause is logged above, and a cause would reach toolFailure, which reads its code
		throw new Error(PASSAGES_FAILED);
	}
	// The query is paid for by now, so a full read line ends the search as busy
	// but paid: the call is not refunded as one turned away before it did
	// anything.
	let rows: Awaited<ReturnType<typeof nearestChunks>> | null;
	let places = new Map<string, SeriesPlace>();
	try {
		rows = await read(async () => {
			// Embeddings may have been switched off while the query was embedded.
			if (!(await embeddingsView(ctx.db, ctx.userId)).ready) return null;
			const found = await nearestChunks(ctx.db, ctx.userId, ctx.scope, vector, clampLimit(limit));
			// Each passage says which book it is from, so a later book reads as one.
			if (found.length > 0) places = await seriesPlaces(ctx.db, ctx.universeId);
			return found;
		});
	} catch (err) {
		if (err instanceof GateBusyError) throw new PassageSearchBusy();
		throw err;
	}
	if (!rows) return PASSAGES_OFF;
	return JSON.stringify({
		passages: rows.map((row) => ({
			sceneId: row.sceneId,
			sceneTitle: row.sceneTitle,
			storyId: row.storyId,
			storyTitle: row.storyTitle,
			series: seriesField(places.get(row.storyId)),
			text: row.content.slice(0, MAX_PASSAGE_CHARS),
			similarity: similarityOf(row.distance)
		}))
	});
}
