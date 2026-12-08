import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { Database } from '../../auth.ts';
import { embeddingIndexes, sceneChunks, scenes, stories } from '../../db/schema.ts';
import { errorFields, logEvent } from '../../log.ts';
import { tokensForChars } from '../context/budgets.ts';
import { isLockTimeout } from '../../db-errors.ts';
import { jobSpendMeter } from '../job-spend.ts';
import { SpendCapError, spentFields } from '../spend.ts';
import { chunkHash, chunkScene } from './chunks.ts';
import { WHITE_SPACE_CLASS } from '../../white-space.ts';
import { earlierBookThan, laterBookThan } from '../../series.ts';
import {
	embeddingsReady,
	embeddingsServer,
	embeddingsSettings,
	EmbeddingsKeyError,
	heldEmbeddingsSettings,
	normaliseEmbeddings,
	storyMuted,
	type EmbeddingsSettings
} from './config.ts';
import { isTransientFailure } from '../retry.ts';
import {
	embed,
	EmbeddingsDisabledError,
	EMBED_BATCH_SIZE,
	ModelChangedError,
	MODEL_CHANGED_MESSAGE,
	expectChanged,
	type RunExpect,
	type EmbedDeps,
	type EmbedResult
} from './embed.ts';

export { MODEL_CHANGED_MESSAGE } from './embed.ts';

// The search index: each scene's passages embedded with the writer's own
// embeddings model, kept in scene_chunks. A writer turns it on per universe
// (embedding_indexes); the index then covers their own live stories there.
// Indexing only reads scenes. Trashed scenes, and stories muted for the
// Assistant, are left out.

// A series scope is the books of one series; with before, only the books of
// that story's series that come before it. canonFor on a universe leaves out
// the later books of that story's series (see laterBookThan). The index is
// per scene, so a story moving into, out of or within a series needs nothing
// re-embedded: these only filter which stories are read.
export type IndexScope =
	| { storyId: string }
	| { universeId: string; canonFor?: string }
	| { seriesId: string; before?: string };

// A first full index above this many tokens asks the writer first.
export const EMBED_CONFIRM_TOKENS = 50_000;

// Scenes read per query while indexing.
const SCENE_PAGE = 50;

// The model and server (see embeddingsServer) vectors are made with.
type Stamp = { model: string; server: string };

// A scene is current when it has passages of the given model and server read
// at its present updated_at, or has no text and no passages. Text is told
// from white space exactly as chunkScene does it.
const HAS_TEXT = sql.raw(`s.body_md ~ '[^${WHITE_SPACE_CLASS}]'`);
function sceneStale(model: SQL, server: SQL): SQL {
	return sql`(
		(${HAS_TEXT} and not exists (
			select 1 from scene_chunks c
			where c.scene_id = s.id and c.model = ${model} and c.server = ${server}
				and c.scene_updated_at = s.updated_at
		))
		or (not ${HAS_TEXT} and exists (select 1 from scene_chunks c where c.scene_id = s.id))
	)`;
}

// The writer's own live, unmuted stories, as `st`, in the scope.
// A story, as `st`, the index may read: not in the trash, in a universe not in
// the trash, and not muted for the Assistant.
const READABLE_STORY = sql.raw(`st.deleted_at is null
		and exists (select 1 from universes u where u.id = st.universe_id and u.deleted_at is null)
		and coalesce(st.llm_config ->> 'enabled', '') <> 'false'`);

function scopeWhere(scope: IndexScope): SQL {
	if ('storyId' in scope) return sql`st.id = ${scope.storyId}`;
	if ('seriesId' in scope) {
		return scope.before
			? sql`st.series_id = ${scope.seriesId} and ${earlierBookThan(scope.before, 'st')}`
			: sql`st.series_id = ${scope.seriesId}`;
	}
	return scope.canonFor
		? sql`st.universe_id = ${scope.universeId} and not ${laterBookThan(scope.canonFor, 'st')}`
		: sql`st.universe_id = ${scope.universeId}`;
}

function ownStories(userId: string, scope: IndexScope): SQL {
	return sql`st.owner_id = ${userId} and ${scopeWhere(scope)} and ${READABLE_STORY}`;
}

// The same, only where the writer has turned the index on.
const INDEX_ON = sql.raw(`exists (
	select 1 from embedding_indexes ei
	where ei.user_id = st.owner_id and ei.universe_id = st.universe_id
)`);
function indexedStories(userId: string, scope: IndexScope): SQL {
	return sql`${ownStories(userId, scope)} and ${INDEX_ON}`;
}

type StaleScene = { id: string; storyId: string; bodyMd: string; updatedAt: string };

// The next page of live scenes that need indexing, story by story, after
// `after`. updatedAt is Postgres's own text, so writing it back loses no
// precision.
async function staleScenes(
	db: Database,
	userId: string,
	scope: IndexScope,
	stamp: Stamp,
	after: StaleScene | null
): Promise<StaleScene[]> {
	const { rows } = await db.execute<{
		id: string;
		story_id: string;
		body_md: string;
		updated_at: string;
	}>(sql`
		select s.id, s.story_id, s.body_md, s.updated_at::text as updated_at
		from scenes s join stories st on st.id = s.story_id
		where ${indexedStories(userId, scope)}
			and s.deleted_at is null
			and ${sceneStale(sql`${stamp.model}`, sql`${stamp.server}`)}
			${after ? sql`and (s.story_id, s.id) > (${after.storyId}::uuid, ${after.id}::uuid)` : sql``}
		order by s.story_id, s.id
		limit ${SCENE_PAGE}
	`);
	return rows.map((r) => ({
		id: r.id,
		storyId: r.story_id,
		bodyMd: r.body_md,
		updatedAt: r.updated_at
	}));
}

// Drops the passages of the writer's trashed scenes in the scope.
async function dropTrashedChunks(db: Database, userId: string, scope: IndexScope): Promise<number> {
	const { rows } = await db.execute<{ scene_id: string }>(sql`
		delete from scene_chunks where scene_id in (
			select s.id from scenes s join stories st on st.id = s.story_id
			where ${indexedStories(userId, scope)} and s.deleted_at is not null
		)
		returning scene_id
	`);
	return new Set(rows.map((r) => r.scene_id)).size;
}

type Passage = { content: string; hash: string; vector?: number[] };

// The model and server a run embeds with.
type RunModel = Stamp & { userId: string };

// Whether the writer's settings, held until the transaction ends, are still
// the ones the run started with.
async function stillRunModel(tx: Database, run: RunModel): Promise<boolean> {
	const now = await heldEmbeddingsSettings(tx, run.userId);
	return now.model === run.model && now.server === run.server;
}

// Replaces a scene's passages with ones read at updatedAt. A run that read the
// scene earlier than the passages already stored leaves them alone, and a
// scene trashed or deleted meanwhile, or one whose index was turned off,
// gets none. Throws ModelChangedError when the writer moved to another model
// or server since the run started, so the run stops rather than replace
// passages that may still be current for the new settings.
async function writeSceneChunks(
	db: Database,
	run: RunModel,
	scene: StaleScene,
	passages: Passage[],
	dimensions: number
): Promise<boolean> {
	return await db.transaction(async (tx) => {
		if (!(await stillRunModel(tx, run))) throw new ModelChangedError();
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`scene-chunks:${scene.id}`}, 0))`
		);
		// The index row is held while the rows go in, so turning the index off
		// either waits for this and then deletes them, or wins and leaves none.
		const live = await tx.execute(sql`
			select 1 from embedding_indexes ei
			join stories st on st.owner_id = ei.user_id and st.universe_id = ei.universe_id
			join scenes s on s.story_id = st.id
			where s.id = ${scene.id} and s.deleted_at is null
			for share of ei
		`);
		if (live.rows.length === 0) return false;
		const newer = await tx.execute(sql`
			select 1 from scene_chunks
			where scene_id = ${scene.id} and scene_updated_at > ${scene.updatedAt}::timestamptz
			limit 1
		`);
		if (newer.rows.length > 0) return false;
		await tx.delete(sceneChunks).where(eq(sceneChunks.sceneId, scene.id));
		if (passages.length > 0) {
			await tx.insert(sceneChunks).values(
				passages.map((p, chunkIndex) => ({
					sceneId: scene.id,
					chunkIndex,
					content: p.content,
					contentHash: p.hash,
					model: run.model,
					server: run.server,
					dimensions,
					embedding: p.vector!,
					sceneUpdatedAt: sql`${scene.updatedAt}::timestamptz`
				}))
			);
		}
		return true;
	});
}

export type IndexResult = {
	// The embeddings model the run used, and the server (see embeddingsServer).
	model: string;
	server: string;
	// Scenes brought up to date, and passages embedded or kept from before.
	scenes: number;
	embedded: number;
	reused: number;
	// Trashed or emptied scenes whose passages were dropped.
	removed: number;
	// The run reached the end of the scope.
	complete: boolean;
	disabled?: true;
	capped?: true;
	aborted?: true;
	// The writer moved to another model or server while it ran, or changed the
	// price of a run they started.
	modelChanged?: true;
	// The endpoint's error, when it failed, and whether the same request might
	// work later (a busy or unreachable server) rather than fail the same way
	// again (a refused key, a rejected request).
	error?: string;
	retryable?: true;
	spentUsd?: number;
};

// Why a run did not reach the end, in words for the writer, for the
// activity card of an index they started.
export function indexStopReason(result: IndexResult): string {
	if (result.capped) {
		return 'It reached your spend cap for background work. Raise the cap on the Assistant page, then select Continue.';
	}
	if (result.disabled) {
		return 'Embeddings were turned off or are not fully set up (for example, the base URL is empty), or the Assistant was switched off. To keep searching by meaning, finish the Embeddings settings on the Assistant page and select Continue.';
	}
	return result.error ?? 'It stopped before it finished. Select Continue to carry on.';
}

type Work = { scene: StaleScene; passages: Passage[]; missing: string[] };

// Brings the scope's scenes up to date: passages whose text is unchanged keep
// their vector, the rest are embedded, a batch of about 64 at a time across
// scenes. Vectors of another model are never kept. Stops at the spend
// cap, a Stop, or an endpoint that keeps failing; what it finished stays.
export async function indexScenes(
	db: Database,
	opts: {
		userId: string;
		scope: IndexScope;
		jobId?: string;
		signal?: AbortSignal;
		deps?: EmbedDeps;
		// The model and server the caller checked the index against (see
		// storyIndexStamp), and for a run the writer started, the price of its
		// estimate. Settings saved since stop the run.
		expect?: RunExpect;
	}
): Promise<IndexResult> {
	const { userId, scope } = opts;
	const config = await embeddingsSettings(db, userId);
	const { server } = config;
	const run: RunModel = { userId, model: config.model, server };
	const expect: RunExpect = {
		model: config.model,
		server,
		...(opts.expect?.price === undefined ? {} : { price: opts.expect.price })
	};
	const result: IndexResult = {
		model: config.model,
		server,
		scenes: 0,
		embedded: 0,
		reused: 0,
		removed: 0,
		complete: false
	};
	if (!config.ready) return { ...result, disabled: true };
	const changed = opts.expect && expectChanged(opts.expect, config);
	if (changed) return { ...result, modelChanged: true, error: changed };
	const meter = await jobSpendMeter(db, { userId, jobId: opts.jobId });
	result.removed += await dropTrashedChunks(db, userId, scope);
	// embed() refuses to send once the settings moved (opts.expect); this
	// stops the run when they moved while a request ran. A reply carries no
	// price: when only the price moved, its vectors are still the run's model
	// and already paid for, so the reason is returned for the caller to store
	// them first and then stop.
	const stillSame = async (embedded: EmbedResult): Promise<string | null> => {
		const changed = expectChanged({ model: config.model, server }, embedded);
		if (changed) throw new ModelChangedError(changed);
		const now = await embeddingsSettings(db, userId);
		const moved = expectChanged(expect, now);
		if (moved === MODEL_CHANGED_MESSAGE) throw new ModelChangedError(moved);
		return moved;
	};

	const plan = async (scene: StaleScene): Promise<Work> => {
		const texts = chunkScene(scene.bodyMd);
		const stored = await db
			.select({
				hash: sceneChunks.contentHash,
				model: sceneChunks.model,
				server: sceneChunks.server,
				embedding: sceneChunks.embedding
			})
			.from(sceneChunks)
			.where(eq(sceneChunks.sceneId, scene.id));
		const kept = new Map(
			stored
				.filter((c) => c.model === config.model && c.server === server)
				.map((c) => [c.hash, c.embedding])
		);
		const passages = texts.map((content) => {
			const hash = chunkHash(content);
			return { content, hash, vector: kept.get(hash) };
		});
		const missing = [...new Set(passages.filter((p) => !p.vector).map((p) => p.content))];
		return { scene, passages, missing };
	};

	// A story muted while the run goes is left out; the rest carry on.
	const mutedNow = async (err: unknown, storyId: string) =>
		err instanceof EmbeddingsDisabledError && (await storyMuted(db, storyId));

	// mayResend false: the price moved, so a scene that needs embedding again
	// is left for the next run instead. False when the scene's story was muted
	// on the way, so the rest of it is left out too.
	const finish = async (work: Work, embedded?: EmbedResult, offset = 0, mayResend = true) => {
		const vectors = new Map<string, number[]>();
		work.missing.forEach((text, i) => vectors.set(text, embedded!.vectors[offset + i]));
		let passages = work.passages.map((p) => ({
			...p,
			vector: p.vector ?? vectors.get(p.content)
		}));
		let dimensions = embedded?.dimensions ?? passages[0]?.vector?.length ?? 0;
		let sent = work.missing.length;
		// A kept vector of another size means the server changed its vectors
		// under the same model name: embed the whole scene again.
		let late: string | null = null;
		if (passages.some((p) => p.vector!.length !== dimensions)) {
			if (!mayResend) return true;
			let again: EmbedResult;
			try {
				again = await embed(
					db,
					userId,
					passages.map((p) => p.content),
					{ meter, storyId: work.scene.storyId, signal: opts.signal, expect },
					opts.deps
				);
			} catch (err) {
				if (await mutedNow(err, work.scene.storyId)) return false;
				throw err;
			}
			late = await stillSame(again);
			passages = passages.map((p, i) => ({ ...p, vector: again.vectors[i] }));
			dimensions = again.dimensions;
			sent += passages.length;
		}
		if (await writeSceneChunks(db, run, work.scene, passages, dimensions)) {
			if (passages.length === 0) result.removed += 1;
			else result.scenes += 1;
			result.embedded += sent;
			result.reused += Math.max(0, passages.length - sent);
		}
		if (late) throw new ModelChangedError(late);
		return true;
	};

	// Embeds a group of scenes in one go and stores each.
	const flush = async (group: Work[]) => {
		const texts = group.flatMap((w) => w.missing);
		const storyId = group[0].scene.storyId;
		let embedded: EmbedResult;
		try {
			embedded = await embed(
				db,
				userId,
				texts,
				{ meter, storyId, signal: opts.signal, expect },
				opts.deps
			);
		} catch (err) {
			if (await mutedNow(err, storyId)) return;
			throw err;
		}
		const late = await stillSame(embedded);
		let offset = 0;
		for (const work of group) {
			if (!(await finish(work, embedded, offset, !late))) break;
			offset += work.missing.length;
		}
		if (late) throw new ModelChangedError(late);
	};

	try {
		let after: StaleScene | null = null;
		for (;;) {
			const page = await staleScenes(db, userId, scope, expect, after);
			if (page.length === 0) break;
			after = page[page.length - 1];
			// A group is one story's scenes (embed checks one story's mute) and
			// at most a batch of texts, unless one scene alone is more.
			let group: Work[] = [];
			let size = 0;
			for (const scene of page) {
				if (opts.signal?.aborted) throw opts.signal.reason ?? new Error('Stopped.');
				const work = await plan(scene);
				if (work.missing.length === 0) {
					await finish(work);
					continue;
				}
				const sameStory = group.length === 0 || group[0].scene.storyId === scene.storyId;
				if (group.length > 0 && (!sameStory || size + work.missing.length > EMBED_BATCH_SIZE)) {
					await flush(group);
					group = [];
					size = 0;
				}
				group.push(work);
				size += work.missing.length;
			}
			if (group.length > 0) await flush(group);
		}
		result.complete = true;
	} catch (err) {
		if (err instanceof EmbeddingsDisabledError) result.disabled = true;
		else if (err instanceof SpendCapError) {
			result.capped = true;
			result.spentUsd = spentFields(meter).spentUsd;
		} else if (opts.signal?.aborted) result.aborted = true;
		else {
			result.error = err instanceof Error ? err.message : 'The embeddings request failed.';
			if (err instanceof ModelChangedError) result.modelChanged = true;
			const final = err instanceof EmbeddingsKeyError || err instanceof ModelChangedError;
			if (isTransientFailure(err) && !final) result.retryable = true;
			logEvent('warn', 'embeddings.index_failed', { userId, ...errorFields(err) });
		}
	} finally {
		await meter.flush();
	}
	return result;
}

// The writer's index for a universe, if they turned it on: the model and
// server its last full index finished with, if any.
export async function embeddingIndexFor(
	db: Database,
	userId: string,
	universeId: string
): Promise<{ model: string | null; server: string | null; completedAt: Date | null } | null> {
	const [row] = await db
		.select({
			model: embeddingIndexes.model,
			server: embeddingIndexes.server,
			completedAt: embeddingIndexes.completedAt
		})
		.from(embeddingIndexes)
		.where(and(eq(embeddingIndexes.userId, userId), eq(embeddingIndexes.universeId, universeId)));
	return row ?? null;
}

// The universes a writer deleted the index for, as a jsonb array of ids under
// this key of users.llm_config. They are not indexed on their own (see
// startAutoIndex); indexing one again from the account page takes it off.
const INDEX_DELETED_KEY = 'embeddingIndexDeleted';
function indexDeleted(llmConfig: string): SQL {
	return sql.raw(`coalesce(case
		when jsonb_typeof(${llmConfig} -> '${INDEX_DELETED_KEY}') = 'array'
		then ${llmConfig} -> '${INDEX_DELETED_KEY}' end, '[]'::jsonb)`);
}
const INDEX_DELETED = indexDeleted('llm_config');

// Turns the index on for a universe, ahead of a full index, which is the
// caller's to queue. One already on reads as not finished until that full
// index ends, so a run that stops early is shown as one to continue.
// created_at moves to now, so an automatic start that could not queue its job
// does not take away a row the writer turned on meanwhile, and a queued
// automatic job this joins runs with the writer's consent (see startAutoIndex).
export async function enableEmbeddingIndex(
	db: Database,
	userId: string,
	universeId: string
): Promise<void> {
	await db.transaction(async (tx) => {
		// The users row first, as everywhere: an automatic start holds it while
		// it adds the index row.
		await tx.execute(sql`
			update users set llm_config = llm_config
				|| jsonb_build_object(${INDEX_DELETED_KEY}::text, ${INDEX_DELETED} - ${universeId}::text)
			where id = ${userId}
		`);
		await tx
			.insert(embeddingIndexes)
			.values({ userId, universeId })
			.onConflictDoUpdate({
				target: [embeddingIndexes.userId, embeddingIndexes.universeId],
				set: { completedAt: null, createdAt: sql`now()` }
			});
	});
}

// Records a full index that reached the end with this model and server (the
// current one when none is given), so the worker keeps it current from now
// on. False, recording nothing, when the writer has moved to another model or
// server since: what the run indexed is not current for the new one.
export async function completeEmbeddingIndex(
	db: Database,
	userId: string,
	universeId: string,
	model: string,
	server?: string
): Promise<boolean> {
	return await db.transaction(async (tx) => {
		const now = await heldEmbeddingsSettings(tx, userId);
		if (now.model !== model || (server !== undefined && now.server !== server)) {
			return false;
		}
		await tx
			.update(embeddingIndexes)
			.set({ model, server: now.server, completedAt: sql`now()` })
			.where(and(eq(embeddingIndexes.userId, userId), eq(embeddingIndexes.universeId, universeId)));
		return true;
	});
}

// Hands the story's universe back to the writer: upkeep stops until they
// index it again from the account page, with an estimate. For upkeep that
// would send more than a first index may without asking (a long story pasted
// or imported), or that reached the spend cap.
export async function reopenEmbeddingIndex(
	db: Database,
	userId: string,
	storyId: string
): Promise<void> {
	await db
		.update(embeddingIndexes)
		.set({ completedAt: null })
		.where(
			and(
				eq(embeddingIndexes.userId, userId),
				eq(
					embeddingIndexes.universeId,
					sql`(select ${stories.universeId} from ${stories} where ${stories.id} = ${storyId})`
				)
			)
		);
}

// Turns the index off for a universe and drops its passages. The universe is
// remembered, so it is not indexed again on its own (see startAutoIndex). The
// mark goes in first: an automatic start that holds the users row either
// finishes before it, and its index row is deleted below, or waits for it and
// sees the mark. Ids of universes that no longer exist leave the list.
export async function removeEmbeddingIndex(
	db: Database,
	userId: string,
	universeId: string
): Promise<void> {
	await db.transaction(async (tx) => {
		await tx.execute(sql`
			update users set llm_config = llm_config || jsonb_build_object(
				${INDEX_DELETED_KEY}::text,
				(
					select coalesce(jsonb_agg(distinct listed.id), '[]'::jsonb) from (
						select e as id from jsonb_array_elements_text(${indexDeleted('users.llm_config')}) e
						union select ${universeId}::text
					) listed
					where exists (select 1 from universes u where u.id::text = listed.id)
				)
			)
			where id = ${userId}
		`);
		await tx
			.delete(embeddingIndexes)
			.where(and(eq(embeddingIndexes.userId, userId), eq(embeddingIndexes.universeId, universeId)));
		const own = tx
			.select({ id: scenes.id })
			.from(scenes)
			.innerJoin(stories, eq(stories.id, scenes.storyId))
			.where(and(eq(stories.ownerId, userId), eq(stories.universeId, universeId)));
		await tx.delete(sceneChunks).where(inArray(sceneChunks.sceneId, own));
	});
}

// Only the keys of users.llm_config that currentStamp reads, for queries over
// many writers: the rest holds large snapshots (pricing, context).
const STAMP_CONFIG = sql.raw(
	`jsonb_build_object('enabled', usr.llm_config -> 'enabled', 'embeddings', usr.llm_config -> 'embeddings')`
);

// The model and server a writer's embeddings run with now, when they may run.
function currentStamp(llmConfig: unknown): Stamp | null {
	const raw = (llmConfig ?? {}) as { enabled?: unknown; embeddings?: unknown };
	const config = normaliseEmbeddings(raw.embeddings);
	if (!embeddingsReady(raw.enabled === true, config)) return null;
	return { model: config.model, server: embeddingsServer(config) };
}

// Whose index keeps this story current, if anyone's: its owner, when the
// story's universe has a finished index for the model and server they use
// now, with that model and server.
export async function storyIndexStamp(
	db: Database,
	storyId: string
): Promise<(Stamp & { userId: string }) | null> {
	const { rows } = await db.execute<{
		owner_id: string;
		model: string;
		server: string | null;
		llm_config: unknown;
	}>(sql`
		select st.owner_id, ei.model, ei.server, usr.llm_config from stories st
		join embedding_indexes ei on ei.user_id = st.owner_id and ei.universe_id = st.universe_id
		join users usr on usr.id = st.owner_id
		where st.id = ${storyId} and ei.completed_at is not null
	`);
	const row = rows[0];
	const now = row && currentStamp(row.llm_config);
	return now && now.model === row.model && now.server === row.server
		? { userId: row.owner_id, ...now }
		: null;
}

export async function storyIndexOwner(db: Database, storyId: string): Promise<string | null> {
	return (await storyIndexStamp(db, storyId))?.userId ?? null;
}

// Stories whose finished index has fallen behind (a save whose job was
// dropped, a scene restored or trashed), for the worker's sweep. Each writer's
// longest-waiting story comes before anyone's second, and among those the
// oldest change first, so one writer with many stories cannot fill a sweep.
export async function storiesBehindIndex(
	db: Database,
	limit = 100
): Promise<{ userId: string; storyId: string }[]> {
	// The settings are read here rather than in SQL, which cannot tell a
	// server from its URL the way embeddingsServer does.
	const { rows: writers } = await db.execute<{ id: string; llm_config: unknown }>(sql`
		select usr.id, ${STAMP_CONFIG} as llm_config from users usr
		where exists (
			select 1 from embedding_indexes ei
			where ei.user_id = usr.id and ei.completed_at is not null
		)
	`);
	const current = writers.flatMap((row) => {
		const stamp = currentStamp(row.llm_config);
		return stamp ? [{ user_id: row.id, ...stamp }] : [];
	});
	if (current.length === 0) return [];
	const { rows } = await db.execute<{ owner_id: string; story_id: string }>(sql`
		with behind as (
			select st.owner_id, st.id as story_id, (
				select min(s.updated_at) from scenes s where s.story_id = st.id and (
					(s.deleted_at is null and ${sceneStale(sql.raw('ei.model'), sql.raw('ei.server'))})
					or (s.deleted_at is not null and exists (select 1 from scene_chunks c where c.scene_id = s.id))
				)
			) as since
			from embedding_indexes ei
			join jsonb_to_recordset(${JSON.stringify(current)}::jsonb)
				as cur(user_id uuid, model text, server text)
				on cur.user_id = ei.user_id and cur.model = ei.model and cur.server = ei.server
			join stories st on st.owner_id = ei.user_id and st.universe_id = ei.universe_id
			where ei.completed_at is not null
				and st.deleted_at is null
				and exists (select 1 from universes u where u.id = st.universe_id and u.deleted_at is null)
				and coalesce(st.llm_config ->> 'enabled', '') <> 'false'
		)
		select owner_id, story_id from behind
		where since is not null
		order by row_number() over (partition by owner_id order by since, story_id), since, story_id
		limit ${limit}
	`);
	return rows.map((r) => ({ userId: r.owner_id, storyId: r.story_id }));
}

// The settings an estimate was made with. Starting an index sends them back,
// so it runs only on the model, server and price the writer saw.
export type EstimatedWith = {
	model: string;
	server: string;
	// USD per token, or null when the writer entered no price.
	price: number | null;
};

export function estimatedWith(config: EmbeddingsSettings): EstimatedWith {
	return { model: config.model, server: config.server, price: config.price?.prompt ?? null };
}

export function sameEstimate(a: EstimatedWith, b: unknown): boolean {
	if (!b || typeof b !== 'object') return false;
	const other = b as Record<string, unknown>;
	return a.model === other.model && a.server === other.server && a.price === other.price;
}

export type IndexEstimate = EstimatedWith & {
	// Scenes the index would read, and roughly the tokens that sends.
	scenes: number;
	estTokens: number;
	// Only when the writer entered a price for the model.
	estCostUsd?: number;
	// Large enough to ask the writer first.
	confirm: boolean;
};

// What indexing the writer's stories in a universe (or one story) would send
// now, counted without sending anything. Every passage of a scene that needs
// indexing is counted, so it is an upper bound.
export async function estimateEmbeddingIndex(
	db: Database,
	userId: string,
	scope: IndexScope
): Promise<IndexEstimate> {
	const config = await embeddingsSettings(db, userId);
	const { rows } = await db.execute<{ scenes: number; chars: number }>(sql`
		select count(*)::int as scenes, coalesce(sum(length(s.body_md)), 0)::bigint as chars
		from scenes s join stories st on st.id = s.story_id
		where ${ownStories(userId, scope)}
			and s.deleted_at is null and ${HAS_TEXT}
			and ${sceneStale(sql`${config.model}`, sql`${config.server}`)}
	`);
	const scenesToRead = Number(rows[0]?.scenes ?? 0);
	const estTokens = tokensForChars(Number(rows[0]?.chars ?? 0));
	return {
		...estimatedWith(config),
		scenes: scenesToRead,
		estTokens,
		...(config.price ? { estCostUsd: estTokens * config.price.prompt } : {}),
		confirm: estTokens > EMBED_CONFIRM_TOKENS
	};
}

// The first index of a universe starts on its own when the writer has turned
// on Index universes automatically and has embeddings set up and ready, and
// has scene text there: after an import, a first scene, or the setting turned
// on for universes written before. The worker's sweep looks every few minutes,
// and an import asks at once. A universe that has an index row (on, waiting
// for the writer, or stopped) or whose index the writer deleted is left alone,
// so each universe starts on its own at most once. A universe that alone would
// send more than a first index may without asking is claimed to wait for the
// writer (see startAutoIndex); the rest start only while together they stay
// within that (see autoIndexWithinTotal).

// How long an automatic start waits on a writer's held users row to claim a
// universe.
const AUTO_LOCK_TIMEOUT_MS = 2_000;

// The total rule, in one place. tokens are what each of a writer's candidate
// universes would send. One that alone is over what a first index may send
// without asking always passes: startAutoIndex claims it to wait for the
// writer, so it leaves the candidates and does not count. The others pass only
// while together they stay within that; over it, none start and each waits
// for the writer's Index, and once what is left falls within it (the writer
// indexed some), the rest start as usual.
function autoIndexWithinTotal(tokens: number[]): boolean[] {
	const small = (t: number) => t <= EMBED_CONFIRM_TOKENS;
	const total = tokens.filter(small).reduce((sum, t) => sum + t, 0);
	return tokens.map((t) => !small(t) || total <= EMBED_CONFIRM_TOKENS);
}

// Under this key of users.llm_config, the ids of the universes the total rule
// last held back, as a sorted jsonb array, so the account page can show them as
// waiting for the writer. While a writer's candidates are exactly those, they
// are not counted again: nothing starts until the set changes (a universe gets
// its first text, or the writer indexes, deletes, trashes or mutes one). Text
// that grows or shrinks inside the set is not seen until then, so a held
// universe that grows past what a first index may send without asking stays
// held rather than claimed to wait: either way it waits for the writer's Index,
// which shows the estimate.
const AUTO_INDEX_HELD_KEY = 'embeddingAutoIndexHeld';
function heldJson(llmConfig: string): SQL {
	return sql.raw(`case
		when jsonb_typeof(${llmConfig} -> '${AUTO_INDEX_HELD_KEY}') = 'array'
		then ${llmConfig} -> '${AUTO_INDEX_HELD_KEY}' end`);
}
const sameSet = (ids: string[], held: string[] | null) =>
	held !== null && JSON.stringify([...ids].sort()) === JSON.stringify([...held].sort());

// Universes to index on their own now, each writer's in turn, at most limit:
// live universes with scene text in a live story the writer has not muted.
// universeId narrows the answer, not the total each writer is judged by.
export async function universesToAutoIndex(
	db: Database,
	opts: { userId?: string; universeId?: string; limit?: number } = {}
): Promise<{ userId: string; universeId: string }[]> {
	// Readiness is read here, as in storiesBehindIndex.
	const { rows: writers } = await db.execute<{
		id: string;
		llm_config: unknown;
		held: string[] | null;
		has_held: boolean;
	}>(sql`
		select usr.id, ${STAMP_CONFIG} as llm_config, ${heldJson('usr.llm_config')} as held,
			usr.llm_config ? ${AUTO_INDEX_HELD_KEY}::text as has_held
		from users usr
		where usr.llm_config -> 'embeddings' ->> 'enabled' = 'true'
			and usr.llm_config -> 'embeddings' ->> 'autoIndex' = 'true'
			${opts.userId ? sql`and usr.id = ${opts.userId}` : sql``}
	`);
	// hasHeld: the key is there at all, so an old value that is not a list of
	// ids (a hash, before the ids were kept) is cleared too.
	const ready = new Map<string, Stamp & { held: string[] | null; hasHeld: boolean }>();
	for (const row of writers) {
		const stamp = currentStamp(row.llm_config);
		if (stamp) ready.set(row.id, { ...stamp, held: row.held, hasHeld: row.has_held });
	}
	if (ready.size === 0) return [];
	// The candidates first, which stops at each story's first scene with text;
	// only theirs are then counted. Nothing is counted for a writer with none.
	const { rows: todo } = await db.execute<{ owner_id: string; universe_id: string }>(sql`
		select distinct st.owner_id, st.universe_id from stories st
		join users usr on usr.id = st.owner_id
		where st.owner_id = any(${`{${[...ready.keys()].join(',')}}`}::uuid[])
			and ${READABLE_STORY}
			and exists (
				select 1 from scenes s where s.story_id = st.id and s.deleted_at is null and ${HAS_TEXT}
			)
			and not exists (
				select 1 from embedding_indexes ei
				where ei.user_id = st.owner_id and ei.universe_id = st.universe_id
			)
			and not (${indexDeleted('usr.llm_config')} ? st.universe_id::text)
	`);
	const candidates = new Map<string, string[]>();
	for (const row of todo) {
		candidates.set(row.owner_id, [...(candidates.get(row.owner_id) ?? []), row.universe_id]);
	}
	// A writer with no candidates left holds nothing back, so their last held
	// set (universes since emptied, trashed or muted) is forgotten.
	for (const [owner, { hasHeld }] of ready) {
		if (hasHeld && !candidates.has(owner)) await recordHeld(db, owner, null);
	}
	for (const [owner, ids] of candidates) {
		if (sameSet(ids, ready.get(owner)!.held)) candidates.delete(owner);
	}
	if (candidates.size === 0) return [];
	// What each would send, counted as estimateEmbeddingIndex counts it, on the
	// writer's own model and server.
	const pairs = [...candidates].flatMap(([owner, ids]) => {
		const { model, server } = ready.get(owner)!;
		return ids.map((universe_id) => ({ user_id: owner, universe_id, model, server }));
	});
	const { rows: counted } = await db.execute<{
		owner_id: string;
		universe_id: string;
		chars: string;
	}>(sql`
		select cur.user_id as owner_id, cur.universe_id, coalesce((
			select sum(length(s.body_md)) from stories st
			join scenes s on s.story_id = st.id and s.deleted_at is null and ${HAS_TEXT}
			where st.owner_id = cur.user_id and st.universe_id = cur.universe_id
				and ${READABLE_STORY}
				and ${sceneStale(sql.raw('cur.model'), sql.raw('cur.server'))}
		), 0)::bigint as chars
		from jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb)
			as cur(user_id uuid, universe_id uuid, model text, server text)
	`);
	const byWriter = new Map<string, { owner_id: string; universe_id: string; tokens: number }[]>();
	for (const row of counted) {
		const list = byWriter.get(row.owner_id) ?? [];
		list.push({ ...row, tokens: tokensForChars(Number(row.chars)) });
		byWriter.set(row.owner_id, list);
	}
	const passed: { owner_id: string; universe_id: string }[] = [];
	for (const [owner, list] of byWriter) {
		const pass = autoIndexWithinTotal(list.map((row) => row.tokens));
		passed.push(...list.filter((_, k) => pass[k]));
		const held = list.filter((_, k) => !pass[k]).map((row) => row.universe_id);
		const was = ready.get(owner)!;
		if (held.length > 0 ? !sameSet(held, was.held) : was.hasHeld) {
			await recordHeld(db, owner, held.length > 0 ? held : null);
		}
	}
	const turn = new Map<string, number>();
	return passed
		.filter((row) => !opts.universeId || row.universe_id === opts.universeId)
		.sort((a, b) =>
			a.owner_id === b.owner_id
				? a.universe_id.localeCompare(b.universe_id)
				: a.owner_id.localeCompare(b.owner_id)
		)
		.map((row) => {
			const n = turn.get(row.owner_id) ?? 0;
			turn.set(row.owner_id, n + 1);
			return { row, n };
		})
		.sort((a, b) => a.n - b.n || a.row.owner_id.localeCompare(b.row.owner_id))
		.slice(0, opts.limit ?? 100)
		.map(({ row }) => ({ userId: row.owner_id, universeId: row.universe_id }));
}

// Records the universes the total rule held back (see AUTO_INDEX_HELD_KEY), or
// with null that it holds none back now, so an old set cannot hold back a later
// one. Never waits on a held users row: one that is busy is counted again next
// time.
async function recordHeld(db: Database, userId: string, held: string[] | null): Promise<void> {
	const json = held === null ? null : JSON.stringify([...held].sort());
	const value =
		json === null
			? sql`llm_config - ${AUTO_INDEX_HELD_KEY}::text`
			: sql`llm_config || jsonb_build_object(${AUTO_INDEX_HELD_KEY}::text, ${json}::jsonb)`;
	await db.execute(sql`
		update users set llm_config = ${value}
		where id = (
			select id from users where id = ${userId}
				and llm_config -> ${AUTO_INDEX_HELD_KEY}::text is distinct from ${json}::jsonb
			for no key update skip locked
		)
	`);
}

// Adds the universe's index row for an automatic start, under the users row
// held FOR SHARE, so a Delete index or a settings save either lands first and
// is seen here, or waits for the row this adds. The created_at it wrote, as
// Postgres's text so a cleanup matches it exactly, or null when it added none.
// Gives up on a row held past AUTO_LOCK_TIMEOUT_MS.
async function claimAutoIndex(
	db: Database,
	userId: string,
	universeId: string,
	expect: EstimatedWith
): Promise<string | null> {
	return await db.transaction(async (tx) => {
		await tx.execute(sql.raw(`set local lock_timeout = ${AUTO_LOCK_TIMEOUT_MS}`));
		const now = await heldEmbeddingsSettings(tx, userId);
		if (!now.ready || !now.autoIndex || !sameEstimate(expect, estimatedWith(now))) return null;
		const { rows: deleted } = await tx.execute(sql`
			select 1 from users where id = ${userId} and ${INDEX_DELETED} ? ${universeId}::text
		`);
		if (deleted.length > 0) return null;
		const { rows: added } = await tx.execute<{ created_at: string }>(sql`
			insert into embedding_indexes (user_id, universe_id) values (${userId}, ${universeId})
			on conflict do nothing
			returning created_at::text as created_at
		`);
		return added[0]?.created_at ?? null;
	});
}

// What an automatic first index queues: a full index on the settings it was
// estimated with. autoClaimedAt is the created_at its claim wrote: while the
// index row still has it, the writer has not selected Index since, so the
// worker checks the setting and the size again before it runs.
export type AutoIndexJob = {
	userId: string;
	universeId: string;
	expect: EstimatedWith;
	autoClaimedAt: string;
};

// Starts a universe's first index on its own. 'queued': the job is queued.
// 'waiting': it would send more than a first index may without asking, so the
// universe waits for the writer on the account page with its estimate, the
// way upkeep hands one back. 'skipped': not ready, already on, or the writer
// deleted its index. queue sends the job (see
// queueEmbeddingsIndex); one it could not send leaves the universe for the
// next sweep.
export async function startAutoIndex(
	db: Database,
	userId: string,
	universeId: string,
	queue: (job: AutoIndexJob) => Promise<string | 'coalesced' | null>
): Promise<'queued' | 'waiting' | 'skipped'> {
	const settings = await embeddingsSettings(db, userId);
	if (!settings.ready || !settings.autoIndex) return 'skipped';
	// Nothing to read (its scenes already have passages, say from a story
	// moved in from an indexed universe) still claims the universe: its job
	// only records the index as finished, and the sweep does not meet it again.
	const estimate = await estimateEmbeddingIndex(db, userId, { universeId });
	const expect = estimatedWith(settings);
	let claimed: string | null;
	try {
		claimed = await claimAutoIndex(db, userId, universeId, expect);
	} catch (error) {
		// A users row held past the timeout: the next sweep tries again.
		if (!isLockTimeout(error)) throw error;
		logEvent('warn', 'embeddings.auto_index_busy', { userId, universeId });
		return 'skipped';
	}
	if (!claimed) return 'skipped';
	if (estimate.confirm) {
		logEvent('info', 'embeddings.auto_index_waiting', {
			userId,
			universeId,
			estTokens: estimate.estTokens
		});
		return 'waiting';
	}
	let job: string | null;
	try {
		job = await queue({ userId, universeId, expect, autoClaimedAt: claimed });
	} catch (error) {
		logEvent('error', 'embeddings.auto_index_failed', {
			userId,
			universeId,
			...errorFields(error)
		});
		job = null;
	}
	if (job === null) {
		// Only the row added above: one the writer turned on meanwhile has a
		// newer created_at (see enableEmbeddingIndex).
		await db
			.delete(embeddingIndexes)
			.where(
				and(
					eq(embeddingIndexes.userId, userId),
					eq(embeddingIndexes.universeId, universeId),
					isNull(embeddingIndexes.completedAt),
					sql`${embeddingIndexes.createdAt} = ${claimed}::timestamptz`
				)
			);
		return 'skipped';
	}
	logEvent('info', 'embeddings.auto_index', { userId, universeId, estTokens: estimate.estTokens });
	return 'queued';
}

// What autoIndexHeldBack gives when the index row is gone.
export const AUTO_INDEX_GONE = 'The index was deleted before this started.';

// Why a queued automatic first index should not run after all, or null to run
// it. An index row that is gone (Delete index since the worker looked) stops
// it. Once the writer has selected Index or Continue on the universe since it
// was claimed (the row's created_at moved, see enableEmbeddingIndex), it runs
// as theirs. Otherwise it waits for the writer, with its index left
// unfinished, when they turned the setting off or the universe grew past what
// a first index may send without asking (a long story added since). Settings
// that moved or are no longer ready are left to the run to report: under them
// every scene counts as one to read.
export async function autoIndexHeldBack(
	db: Database,
	job: { userId: string; universeId: string; autoClaimedAt: string; expect?: RunExpect }
): Promise<string | null> {
	const { userId, universeId } = job;
	const { rows: claim } = await db.execute<{ unchanged: boolean }>(sql`
		select created_at = ${job.autoClaimedAt}::timestamptz as unchanged from embedding_indexes
		where user_id = ${userId} and universe_id = ${universeId}
	`);
	if (claim.length === 0) return AUTO_INDEX_GONE;
	if (!claim[0].unchanged) return null;
	const now = await embeddingsSettings(db, userId);
	if (!now.ready || (job.expect && expectChanged(job.expect, now))) return null;
	if (!now.autoIndex) {
		return 'Automatic indexing was turned off before this finished. Select Continue under Search index on the Assistant page to index this universe.';
	}
	if ((await estimateEmbeddingIndex(db, userId, { universeId })).confirm) {
		return 'This universe grew too large to index without asking first. See the estimate under Search index on the Assistant page.';
	}
	return null;
}

export type IndexStatus = {
	universeId: string;
	name: string;
	// 'off': not turned on. 'partial': turned on, its first full index not
	// finished (stopped, still running, or grown too large after it was
	// queued on its own). 'current': kept current automatically.
	// 'model-changed': indexed with another model or server, so it needs a full
	// index again. 'deleted': off because the writer deleted its index, so it
	// is not indexed on its own.
	state: 'off' | 'deleted' | 'partial' | 'current' | 'model-changed';
	// Off and held back by the total rule (see AUTO_INDEX_HELD_KEY), so it
	// waits for the writer's Index rather than for the next sweep.
	held: boolean;
	// Scenes with text in the writer's stories there, and how many of them are
	// indexed as they stand now with the current model and server.
	scenes: number;
	indexed: number;
};

// Every universe the writer has a live, unmuted story in, or an index they can
// still delete, with how far its index is. universeId keeps only that one;
// settings saves reading them again when the caller already has them.
export async function embeddingIndexStatus(
	db: Database,
	userId: string,
	opts: { universeId?: string; settings?: EmbeddingsSettings } = {}
): Promise<IndexStatus[]> {
	const config = opts.settings ?? (await embeddingsSettings(db, userId));
	const { rows } = await db.execute<{
		universe_id: string;
		name: string;
		enabled: boolean;
		model: string | null;
		server: string | null;
		completed: boolean;
		deleted: boolean;
		held: boolean;
		scenes: number;
		indexed: number;
	}>(sql`
		select u.id as universe_id, u.name,
			ei.user_id is not null as enabled, ei.model, ei.server,
			ei.completed_at is not null as completed,
			exists (
				select 1 from users where users.id = ${userId}
					and ${indexDeleted('users.llm_config')} ? u.id::text
			) as deleted,
			exists (
				select 1 from users where users.id = ${userId}
					and ${heldJson('users.llm_config')} ? u.id::text
			) as held,
			count(s.id)::int as scenes,
			count(s.id) filter (
				where not ${sceneStale(sql`${config.model}`, sql`${config.indexServer}`)}
			)::int as indexed
		from universes u
		left join stories st on st.universe_id = u.id and st.owner_id = ${userId}
			and st.deleted_at is null and coalesce(st.llm_config ->> 'enabled', '') <> 'false'
		left join scenes s on s.story_id = st.id and s.deleted_at is null and ${HAS_TEXT}
		left join embedding_indexes ei on ei.user_id = ${userId} and ei.universe_id = u.id
		where u.deleted_at is null and (st.id is not null or ei.user_id is not null)
			${opts.universeId ? sql`and u.id = ${opts.universeId}` : sql``}
		group by u.id, u.name, u.standalone, ei.user_id, ei.model, ei.server, ei.completed_at
		order by u.standalone, lower(u.name)
	`);
	return rows.map((r) => ({
		universeId: r.universe_id,
		name: r.name,
		state: !r.enabled
			? r.deleted
				? 'deleted'
				: 'off'
			: !r.completed
				? 'partial'
				: r.model === config.model && r.server === config.indexServer
					? 'current'
					: 'model-changed',
		held: !r.enabled && !r.deleted && r.held && config.ready && config.autoIndex,
		scenes: r.scenes,
		indexed: r.indexed
	}));
}

export type NearestChunk = {
	sceneId: string;
	storyId: string;
	universeId: string;
	chunkIndex: number;
	// The passage as it was embedded. The scene may have changed since.
	content: string;
	sceneTitle: string | null;
	storyTitle: string;
	// Cosine distance: 0 is the same direction, 2 the opposite.
	distance: number;
};

// The passages closest in meaning to a query vector, within the writer's own
// live, unmuted stories in a universe (or one story) they turned the index on
// for. query is what embed() returned for the query text: only passages of
// that model, server and size are compared. The search is exact, which is fast at the size of one writer's
// universe.
export async function nearestChunks(
	db: Database,
	userId: string,
	scope: IndexScope,
	query: { model: string; server: string; vector: number[] },
	limit = 10,
	opts: {
		// Only each scene's nearest passage, so one long scene cannot fill the list.
		onePerScene?: boolean;
		// Scenes left out before the limit, so their passages do not take its slots.
		excludeScenes?: readonly string[];
		// Only passages embedded from the scene as it is now, not before an edit.
		currentOnly?: boolean;
	} = {}
): Promise<NearestChunk[]> {
	if (query.vector.length === 0) return [];
	const take = Math.max(1, Math.min(100, Math.floor(limit)));
	const vector = JSON.stringify(query.vector);
	const distinct = opts.onePerScene ? sql`distinct on (c.scene_id)` : sql``;
	const order = opts.onePerScene
		? sql`c.scene_id, distance, c.chunk_index`
		: sql`distance, c.scene_id, c.chunk_index`;
	const excluded = opts.excludeScenes?.length
		? sql`and c.scene_id <> all(string_to_array(${opts.excludeScenes.join(',')}, ',')::uuid[])`
		: sql``;
	const current = opts.currentOnly ? sql`and c.scene_updated_at = s.updated_at` : sql``;
	const { rows } = await db.execute<{
		scene_id: string;
		story_id: string;
		universe_id: string;
		chunk_index: number;
		content: string;
		scene_title: string | null;
		story_title: string;
		distance: number;
	}>(sql`
		select * from (
			select ${distinct} c.scene_id, s.story_id, st.universe_id, c.chunk_index, c.content,
				s.title as scene_title, st.title as story_title,
				(c.embedding <=> ${vector}::vector) as distance
			from scene_chunks c
			join scenes s on s.id = c.scene_id
			join stories st on st.id = s.story_id
			where ${indexedStories(userId, scope)}
				and s.deleted_at is null
				and c.model = ${query.model} and c.server = ${query.server}
				and c.dimensions = ${query.vector.length}
				${excluded}
				${current}
			order by ${order}
		) nearest
		order by distance, scene_id, chunk_index
		limit ${take}
	`);
	return rows.map((r) => ({
		sceneId: r.scene_id,
		storyId: r.story_id,
		universeId: r.universe_id,
		chunkIndex: r.chunk_index,
		content: r.content,
		sceneTitle: r.scene_title,
		storyTitle: r.story_title,
		distance: Number(r.distance)
	}));
}
