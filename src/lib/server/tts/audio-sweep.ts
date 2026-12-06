import { and, eq, gt, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { sceneAudioChunks, scenes } from '../db/schema.ts';
import { scheduleObjectDeletions } from '../assets.ts';
import { errorFields, logEvent } from '../log.ts';
import { originOf } from '../llm/config.ts';
import { sceneChunkHashes, voiceKey, type SceneVoice } from './chunk-hash.ts';
import { voiceView } from './settings.ts';

// Removes saved speech audio no longer used: a chunk whose hash is not among
// the chunks of its scene's saved text in the writer's current voice, model
// and format (the paragraph was edited, or the voice changed). Run by the
// nightly unused-asset job, never on save, so autosave never waits on it.
// Only a chunk not played for UNUSED_AUDIO_DAYS goes, which also keeps a chunk
// saved for text newer than the body this run read, and lets a writer try
// another voice for a few days and come back without paying again.
//
// Only scenes that may hold an unused chunk are cut: one saved since the chunk
// was made (scenes.updated_at past the chunk's created_at), or one with a chunk
// read in another voice than the writer's current one (voice_key). A change to
// a body that keeps updated_at as it was is not seen here; such a chunk is
// still removed once it has gone unplayed for long enough (see below).
//
// Any chunk not played for UNPLAYED_AUDIO_DAYS goes too, even one still read:
// saved audio can always be made again, and this frees room for a writer at
// the admin's limit (see audioSaving in saved-audio.ts).

export const UNUSED_AUDIO_DAYS = 7;
export const UNPLAYED_AUDIO_DAYS = 90;

// The service voice a writer's scenes are read in, or null for the device
// voice, whose audio is never saved. The key does not matter here: a writer
// who takes their key out keeps their saved audio.
async function writerVoice(db: Database, userId: string): Promise<SceneVoice | null> {
	const view = await voiceView(db, userId);
	if (!view.provider || !view.voice) return null;
	return {
		provider: view.provider,
		server: originOf(view.endpoint),
		voiceId: view.voice.id,
		model: view.model,
		format: view.format
	};
}

type Freed = { storageKey: string; ownerId: string; byteSize: number };

async function sweepScene(
	db: Database,
	userId: string,
	sceneId: string,
	voice: SceneVoice | null
): Promise<Freed[]> {
	const stale = sql`now() - make_interval(days => ${UNUSED_AUDIO_DAYS})`;
	const [scene] = await db
		.select({ bodyMd: scenes.bodyMd })
		.from(scenes)
		.where(eq(scenes.id, sceneId));
	const keep = scene && voice ? sceneChunkHashes(scene.bodyMd, voice) : [];
	return db.transaction(async (tx) => {
		const rows = await tx
			.delete(sceneAudioChunks)
			.where(
				and(
					eq(sceneAudioChunks.sceneId, sceneId),
					eq(sceneAudioChunks.userId, userId),
					// Read again here: a chunk played since the list was read stays.
					lt(sceneAudioChunks.lastUsedAt, stale),
					keep.length > 0 ? notInArray(sceneAudioChunks.hash, keep) : undefined
				)
			)
			.returning({
				storageKey: sceneAudioChunks.storageKey,
				ownerId: sceneAudioChunks.userId,
				byteSize: sceneAudioChunks.byteSize
			});
		await scheduleObjectDeletions(tx, rows);
		return rows;
	});
}

export async function sweepUnusedSpeechAudio(
	db: Database
): Promise<{ count: number; bytes: number; failed: number }> {
	const stale = sql`now() - make_interval(days => ${UNUSED_AUDIO_DAYS})`;
	const writers = await db
		.selectDistinct({ userId: sceneAudioChunks.userId })
		.from(sceneAudioChunks)
		.where(lt(sceneAudioChunks.lastUsedAt, stale));
	let count = 0;
	let bytes = 0;
	let failed = 0;
	// One writer, then one scene, at a time, each on its own: a failure is
	// logged and the rest still go.
	for (const { userId } of writers) {
		try {
			const expired = await db.transaction(async (tx) => {
				const rows = await tx
					.delete(sceneAudioChunks)
					.where(
						and(
							eq(sceneAudioChunks.userId, userId),
							lt(
								sceneAudioChunks.lastUsedAt,
								sql`now() - make_interval(days => ${UNPLAYED_AUDIO_DAYS})`
							)
						)
					)
					.returning({
						storageKey: sceneAudioChunks.storageKey,
						ownerId: sceneAudioChunks.userId,
						byteSize: sceneAudioChunks.byteSize
					});
				await scheduleObjectDeletions(tx, rows);
				return rows;
			});
			count += expired.length;
			bytes += expired.reduce((sum, row) => sum + row.byteSize, 0);
			const voice = await writerVoice(db, userId);
			const candidates = await db
				.selectDistinct({ sceneId: sceneAudioChunks.sceneId })
				.from(sceneAudioChunks)
				.innerJoin(scenes, eq(scenes.id, sceneAudioChunks.sceneId))
				.where(
					and(
						eq(sceneAudioChunks.userId, userId),
						lt(sceneAudioChunks.lastUsedAt, stale),
						// With the device voice every chunk is unused.
						voice
							? or(
									gt(scenes.updatedAt, sceneAudioChunks.createdAt),
									ne(sceneAudioChunks.voiceKey, voiceKey(voice))
								)
							: undefined
					)
				);
			for (const { sceneId } of candidates) {
				try {
					const gone = await sweepScene(db, userId, sceneId, voice);
					count += gone.length;
					bytes += gone.reduce((sum, row) => sum + row.byteSize, 0);
				} catch (error) {
					failed += 1;
					logEvent('error', 'speech.unused_sweep_scene_failed', { sceneId, ...errorFields(error) });
				}
			}
		} catch (error) {
			failed += 1;
			logEvent('error', 'speech.unused_sweep_writer_failed', { userId, ...errorFields(error) });
		}
	}
	return { count, bytes, failed };
}
