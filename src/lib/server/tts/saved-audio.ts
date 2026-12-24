import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { pendingObjectDeletions, sceneAudioChunks } from '../db/schema.ts';
import {
	assetMigrationSource,
	effectiveAssetConfig,
	ObjectNotFoundError,
	s3AssetStore,
	scheduleObjectDeletions,
	type AssetObjectStore
} from '../assets.ts';
import { errorFields, logEvent } from '../log.ts';
import { savedAudioLimit } from '../settings.ts';

// Saved speech audio: each chunk read is kept in the asset bucket under the scene and
// the chunk hash (text, voice, model, format), so listening again costs nothing. Only a
// whole chunk is saved, and only within the admin's per-writer limit (audioSaving).
// Unused chunks go in the nightly sweep (audio-sweep.ts), and a scene's audio with the
// scene, story, universe or account.

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

// Where saved audio goes: the asset bucket and its key prefix.
export type SpeechAudioStore = { store: AssetObjectStore; prefix: string };

export async function speechAudioStore(db: Database): Promise<SpeechAudioStore | null> {
	const config = await effectiveAssetConfig(db);
	return config ? { store: s3AssetStore(config), prefix: config.prefix } : null;
}

// A chunk longer than this is streamed but not saved, so one request cannot
// hold an unbounded buffer. Ten minutes of 64 kbps audio is about 5 MB.
export const MAX_SAVED_CHUNK_BYTES = 32 * 1024 * 1024;

// Whether a newly made chunk is saved: 'save', 'off' when the admin set the
// limit to 0, or 'full' when the writer's saved audio has reached the limit.
// Checked before each chunk is made, so two chunks made at once can take a
// writer a little past the limit; the next one is then not saved.
export type AudioSaving = 'save' | 'off' | 'full';

export async function audioSaving(db: Database, userId: string): Promise<AudioSaving> {
	const limit = await savedAudioLimit(db);
	if (limit === null) return 'save';
	if (limit === 0) return 'off';
	return (await savedAudioBytes(db, userId)) >= limit ? 'full' : 'save';
}

// The bytes of the writer's saved audio.
async function savedAudioBytes(db: Database, userId: string): Promise<number> {
	const [row] = await db
		.select({ bytes: sql<number>`coalesce(sum(${sceneAudioChunks.byteSize}), 0)::float8` })
		.from(sceneAudioChunks)
		.where(eq(sceneAudioChunks.userId, userId));
	return row?.bytes ?? 0;
}

type SavedChunk = {
	body: ReadableStream<Uint8Array>;
	contentType: string;
	requestId: string | null;
};

// A service request id older than this is not passed on for continuity. It is
// not known whether ElevenLabs refuses an old one or only ignores it, so an
// old saved chunk starts the next one afresh rather than risk a refusal.
const CONTINUITY_ID_MAX_AGE_MS = 2 * 60 * 60 * 1000;

// What looking for a saved chunk found. saved is null on a miss; mayStore is
// false when the chunk made instead must not be saved: the bucket failed to
// answer, or the object may still be in the bucket a migration copies from.
export type SavedLookup = { saved: SavedChunk | null; mayStore: boolean };

// The saved audio for this chunk. A row whose object is missing (a restore
// from a dump taken after the object went) is dropped, so the chunk is made
// and saved again, except while a bucket migration runs, when the object may
// not have been copied yet: then the row stays and the chunk is made without
// saving. A bucket that fails to answer is logged and treated as a miss, so
// listening still works.
export async function openSavedChunk(
	db: Database,
	audio: SpeechAudioStore,
	sceneId: string,
	hash: string
): Promise<SavedLookup> {
	const [row] = await db
		.update(sceneAudioChunks)
		.set({ lastUsedAt: sql`now()` })
		.where(and(eq(sceneAudioChunks.sceneId, sceneId), eq(sceneAudioChunks.hash, hash)))
		.returning();
	if (!row) return { saved: null, mayStore: true };
	let body: Readable;
	try {
		body = await audio.store.get(row.storageKey);
	} catch (error) {
		if (!(error instanceof ObjectNotFoundError)) {
			logEvent('warn', 'speech.saved_read_failed', { sceneId, ...errorFields(error) });
			return { saved: null, mayStore: false };
		}
		if (await assetMigrationSource(db)) return { saved: null, mayStore: false };
		await db.delete(sceneAudioChunks).where(eq(sceneAudioChunks.id, row.id));
		return { saved: null, mayStore: true };
	}
	const fresh = Date.now() - row.createdAt.getTime() < CONTINUITY_ID_MAX_AGE_MS;
	return {
		saved: {
			body: Readable.toWeb(body) as ReadableStream<Uint8Array>,
			contentType: row.contentType,
			requestId: fresh ? row.requestId : null
		},
		mayStore: true
	};
}

export type ChunkToSave = {
	userId: string;
	sceneId: string;
	hash: string;
	voiceKey: string;
	contentType: string;
	requestId: string | null;
	characters: number;
	bytes: Buffer;
};

// Writes the object, then the row. When the row cannot land (the same chunk
// was saved by another request, or the scene was deleted meanwhile) the
// object is removed again, so no object is left without a row. The key is
// queued for the deferred object sweep before the object is written and taken
// off once the row is in, so a crash in between (or a failed removal) leaves
// an object the sweep removes, not one nothing knows about.
export async function saveChunk(
	db: Database,
	audio: SpeechAudioStore,
	chunk: ChunkToSave
): Promise<boolean> {
	const storageKey = `${audio.prefix}/speech/${randomUUID()}`;
	await scheduleObjectDeletions(db, [{ storageKey, ownerId: chunk.userId }]);
	await audio.store.put(storageKey, chunk.bytes, chunk.contentType);
	try {
		const inserted = await db
			.insert(sceneAudioChunks)
			.values({
				userId: chunk.userId,
				sceneId: chunk.sceneId,
				hash: chunk.hash,
				voiceKey: chunk.voiceKey,
				storageKey,
				contentType: chunk.contentType,
				byteSize: chunk.bytes.length,
				requestId: chunk.requestId,
				characters: chunk.characters
			})
			.onConflictDoNothing({ target: [sceneAudioChunks.sceneId, sceneAudioChunks.hash] })
			.returning({ id: sceneAudioChunks.id });
		if (inserted.length > 0) {
			// Left queued, the sweep sees the row and keeps the object.
			await db
				.delete(pendingObjectDeletions)
				.where(eq(pendingObjectDeletions.storageKey, storageKey))
				.catch(() => {});
			return true;
		}
	} catch (error) {
		await audio.store.remove(storageKey).catch(() => {});
		throw error;
	}
	await audio.store.remove(storageKey).catch(() => {});
	return false;
}

export type KeepWholeOptions = {
	maxBytes: number;
	// How long a read may wait for the next part before the reply is given up.
	idleMs: number;
	onWhole: (bytes: Buffer) => void;
	// Closes the connection to the service, for a reply given up partway.
	stopUpstream: () => void;
	// The most the read may take once the listener has gone (DRAIN_DEADLINE_MS).
	drainMs?: number;
};

// How long a reply may keep being read after the listener went away: twice
// the idle timeout for a server on the writer's own network, which may send
// nothing until the whole paragraph is made.
export const DRAIN_DEADLINE_MS = 10 * 60_000;

// Passes the stream through and hands the whole of it to onWhole once it has
// ended normally. The audio is paid for once the service answers, so a
// listener who goes away (Next, Stop, a replaced fetch-ahead) does not end the
// read: the rest is read in the background and saved, so the paragraph is not
// bought again. That background read stops, without saving, when the reply
// goes past maxBytes or goes silent for idleMs. A reply that errors partway,
// or goes past maxBytes, never reaches onWhole.
export function keepWhole(
	stream: ReadableStream<Uint8Array>,
	options: KeepWholeOptions
): ReadableStream<Uint8Array> {
	const reader = stream.getReader();
	const parts: Uint8Array[] = [];
	let size = 0;
	let over = false;
	let failed = false;
	// Set once the end was read, so the whole reply is handed on only once.
	let finished = false;
	let inflight: Promise<unknown> | null = null;

	const giveUp = () => {
		failed = true;
		parts.length = 0;
		options.stopUpstream();
		reader.cancel().catch(() => {});
	};

	// The next part, or null at the end. Only one read runs at a time.
	const next = async (): Promise<Uint8Array | null> => {
		if (finished) return null;
		const idle = setTimeout(giveUp, options.idleMs);
		try {
			const { value, done } = await reader.read();
			if (failed) throw new Error('The reply went silent.');
			if (done) {
				finished = true;
				const whole = Buffer.concat(parts);
				parts.length = 0;
				if (!over && whole.length > 0) options.onWhole(whole);
				return null;
			}
			if (!over) {
				size += value.byteLength;
				if (size > options.maxBytes) {
					over = true;
					parts.length = 0;
				} else parts.push(value);
			}
			return value;
		} catch (err) {
			failed = true;
			parts.length = 0;
			throw err;
		} finally {
			clearTimeout(idle);
		}
	};
	const read = () => {
		const pending = next();
		inflight = pending;
		return pending;
	};

	// Read after the listener went away. Besides the idle timer, the whole
	// background read has a deadline, so a service that trickles bytes
	// cannot hold the connection and the buffer open for long.
	const drain = async () => {
		await inflight?.catch(() => {});
		if (finished || failed) return;
		const deadline = setTimeout(giveUp, options.drainMs ?? DRAIN_DEADLINE_MS);
		try {
			while (!failed && !finished) {
				if (over) return giveUp();
				if ((await read()) === null) return;
			}
		} catch {
			// Cut off or given up: nothing is saved.
		} finally {
			clearTimeout(deadline);
		}
	};

	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const part = await read();
				if (part) controller.enqueue(part);
				else controller.close();
			} catch (err) {
				controller.error(err);
			}
		},
		cancel() {
			void drain();
		}
	});
}

// The stream to send the browser, saving the chunk once it has arrived whole,
// even when the browser has gone before the end (see keepWhole). The save runs
// after the last byte is passed on, so the listener never waits for the
// bucket; a failed save is logged and the chunk is made again next time.
export function streamAndSave(
	db: Database,
	audio: SpeechAudioStore,
	stream: ReadableStream<Uint8Array>,
	chunk: Omit<ChunkToSave, 'bytes'>,
	reading: { idleMs: number; stopUpstream: () => void; maxBytes?: number }
): ReadableStream<Uint8Array> {
	return keepWhole(stream, {
		maxBytes: reading.maxBytes ?? MAX_SAVED_CHUNK_BYTES,
		idleMs: reading.idleMs,
		stopUpstream: reading.stopUpstream,
		onWhole: (bytes) => {
			saveChunk(db, audio, { ...chunk, bytes }).catch((error) => {
				logEvent('warn', 'speech.save_failed', { sceneId: chunk.sceneId, ...errorFields(error) });
			});
		}
	});
}

// Of the given chunk hashes, the ones the scene has saved audio for. A cost
// estimate counts only the others: a saved chunk is played from the bucket and
// not billed. Only meaningful while a bucket is set up.
export async function savedChunkHashes(
	db: Database,
	sceneId: string,
	hashes: string[]
): Promise<Set<string>> {
	return new Set((await savedChunkIds(db, sceneId, hashes)).keys());
}

// The hashes saved for each of these scenes, whatever the voice, without
// request ids.
export async function savedHashesByScene(
	db: Database,
	sceneIds: string[]
): Promise<Map<string, Map<string, null>>> {
	const byScene = new Map<string, Map<string, null>>();
	if (sceneIds.length === 0) return byScene;
	const rows = await db
		.select({ sceneId: sceneAudioChunks.sceneId, hash: sceneAudioChunks.hash })
		.from(sceneAudioChunks)
		.where(inArray(sceneAudioChunks.sceneId, sceneIds));
	for (const row of rows) {
		const hashes = byScene.get(row.sceneId) ?? new Map<string, null>();
		byScene.set(row.sceneId, hashes.set(row.hash, null));
	}
	return byScene;
}

// Those of the hashes saved for the scene, each with the service's request id for continuity while it is
// fresh enough to pass on (see CONTINUITY_ID_MAX_AGE_MS), else null.
export async function savedChunkIds(
	db: Database,
	sceneId: string,
	hashes: string[]
): Promise<Map<string, string | null>> {
	if (hashes.length === 0) return new Map();
	const rows = await db
		.select({
			hash: sceneAudioChunks.hash,
			requestId: sceneAudioChunks.requestId,
			createdAt: sceneAudioChunks.createdAt
		})
		.from(sceneAudioChunks)
		.where(and(eq(sceneAudioChunks.sceneId, sceneId), inArray(sceneAudioChunks.hash, hashes)));
	const now = Date.now();
	return new Map(
		rows.map((row) => [
			row.hash,
			now - row.createdAt.getTime() < CONTINUITY_ID_MAX_AGE_MS ? row.requestId : null
		])
	);
}

// Deletes the scenes' saved audio rows and queues their objects for the
// deferred object sweep. Run in the transaction that deletes the scenes, after
// their rows are locked, so no chunk saved meanwhile is missed (its insert
// waits on the scene lock and then fails its foreign key).
export async function dropSceneAudio(tx: Tx | Database, sceneIds: string[]): Promise<void> {
	if (sceneIds.length === 0) return;
	const gone = await tx
		.delete(sceneAudioChunks)
		.where(inArray(sceneAudioChunks.sceneId, sceneIds))
		.returning({ storageKey: sceneAudioChunks.storageKey, ownerId: sceneAudioChunks.userId });
	await scheduleObjectDeletions(tx, gone);
}
