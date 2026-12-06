import { and, eq, lt, notInArray, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { sceneAudioChunks, scenes } from '../db/schema.ts';
import { scheduleObjectDeletions } from '../assets.ts';
import { sceneChunkHashes, type SceneVoice } from './chunk-hash.ts';
import { voiceView } from './settings.ts';

// Removes saved speech audio no longer used: a chunk whose hash is not among
// the chunks of its scene's saved text in the writer's current voice, model
// and format (the paragraph was edited, or the voice changed). Run by the
// nightly unused-asset job, never on save, so autosave never waits on it.
// Only a chunk not played for UNUSED_AUDIO_DAYS goes, which also keeps a chunk
// saved for text newer than the body this run read, and lets a writer try
// another voice for a few days and come back without paying again.

export const UNUSED_AUDIO_DAYS = 7;

// The service voice a writer's scenes are read in, or null for the device
// voice, whose audio is never saved. The key does not matter here: a writer
// who takes their key out keeps their saved audio.
async function writerVoice(db: Database, userId: string): Promise<SceneVoice | null> {
	const view = await voiceView(db, userId);
	if (!view.provider || !view.voice) return null;
	return {
		provider: view.provider,
		voiceId: view.voice.id,
		model: view.model,
		format: view.format
	};
}

export async function sweepUnusedSpeechAudio(
	db: Database
): Promise<{ count: number; bytes: number }> {
	const stale = sql`now() - make_interval(days => ${UNUSED_AUDIO_DAYS})`;
	const candidates = await db
		.selectDistinct({ sceneId: sceneAudioChunks.sceneId, userId: sceneAudioChunks.userId })
		.from(sceneAudioChunks)
		.where(lt(sceneAudioChunks.lastUsedAt, stale));
	const voices = new Map<string, SceneVoice | null>();
	let count = 0;
	let bytes = 0;
	for (const { sceneId, userId } of candidates) {
		if (!voices.has(userId)) voices.set(userId, await writerVoice(db, userId));
		const voice = voices.get(userId)!;
		const [scene] = await db
			.select({ bodyMd: scenes.bodyMd })
			.from(scenes)
			.where(eq(scenes.id, sceneId));
		const keep = scene && voice ? sceneChunkHashes(scene.bodyMd, voice) : [];
		const gone = await db.transaction(async (tx) => {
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
		count += gone.length;
		bytes += gone.reduce((sum, row) => sum + row.byteSize, 0);
	}
	return { count, bytes };
}
