import { and, eq, lt, notInArray, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { sceneAudioChunks, scenes } from '../db/schema.ts';
import { scheduleObjectDeletions } from '../assets.ts';
import { errorFields, logEvent } from '../log.ts';
import { sceneChunkHashes, voiceKey, type SceneVoice, speechServer } from './chunk-hash.ts';
import { accountVoice, narrationViews } from './settings.ts';
import { layerVoice, scopeVoices } from './scope-voice.ts';

// Removes saved speech audio no longer used: a chunk whose hash is not among
// the chunks of its scene's saved text in the voice the scene is read in now
// (the story's or universe's choice over the writer's default; see
// scope-voice.ts), with the writer's model and format (the paragraph was edited, or the voice changed). Run by the
// nightly unused-asset job, never on save, so autosave never waits on it.
// Only a chunk not played for UNUSED_AUDIO_DAYS goes, which also keeps a chunk
// saved for text newer than the body this run read, and lets a writer try
// another voice for a few days and come back without paying again.
//
// Only scenes that may hold an unused chunk are cut: one saved since the chunk
// was made (scenes.updated_at past the chunk's created_at), or one with a chunk
// read in another voice than the scene's current one (voice_key). A change to
// a body that keeps updated_at as it was is not seen here; such a chunk is
// still removed once it has gone unplayed for long enough (see below).
//
// Any chunk not played for UNPLAYED_AUDIO_DAYS goes too, even one still read:
// saved audio can always be made again, and this frees room for a writer at
// the admin's limit (see audioSaving in saved-audio.ts).

const UNUSED_AUDIO_DAYS = 7;
const UNPLAYED_AUDIO_DAYS = 90;

// The service voices each of a writer's stories is read in, one for each of
// the writer's Narration profiles whose voice there is a service voice: a
// switch of profile discards no saved audio, so the voices picked under a
// profile not in use count as in use too. None means the device voice, whose
// audio is never saved. The key does not matter here: a writer who takes
// their key out keeps their saved audio. Read once per story.
async function storyVoices(
	db: Database,
	userId: string
): Promise<(storyId: string) => Promise<SceneVoice[]>> {
	const views = await narrationViews(db, userId);
	const known = new Map<string, SceneVoice[]>();
	return async (storyId) => {
		if (known.has(storyId)) return known.get(storyId)!;
		const found: SceneVoice[] = [];
		for (const view of views) {
			const chosen = await scopeVoices(db, userId, { storyId }, view.profileId);
			const { voice } = layerVoice(accountVoice(view), chosen.universe, chosen.story);
			if (view.provider && voice.kind === 'provider') {
				found.push({
					provider: view.provider,
					server: speechServer(view.endpoint),
					voiceId: voice.id,
					model: view.model,
					format: view.format
				});
			}
		}
		known.set(storyId, found);
		return found;
	};
}

type Freed = { storageKey: string; ownerId: string; byteSize: number };

async function sweepScene(
	db: Database,
	userId: string,
	sceneId: string,
	voices: SceneVoice[]
): Promise<Freed[]> {
	const stale = sql`now() - make_interval(days => ${UNUSED_AUDIO_DAYS})`;
	const [scene] = await db
		.select({ bodyMd: scenes.bodyMd })
		.from(scenes)
		.where(eq(scenes.id, sceneId));
	const keep = scene ? voices.flatMap((voice) => sceneChunkHashes(scene.bodyMd, voice)) : [];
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
			const voiceFor = await storyVoices(db, userId);
			const candidates = await db
				.select({
					sceneId: sceneAudioChunks.sceneId,
					storyId: scenes.storyId,
					edited: sql<boolean>`bool_or(${scenes.updatedAt} > ${sceneAudioChunks.createdAt})`,
					voiceKeys: sql<string[]>`array_agg(distinct ${sceneAudioChunks.voiceKey})`
				})
				.from(sceneAudioChunks)
				.innerJoin(scenes, eq(scenes.id, sceneAudioChunks.sceneId))
				.where(and(eq(sceneAudioChunks.userId, userId), lt(sceneAudioChunks.lastUsedAt, stale)))
				.groupBy(sceneAudioChunks.sceneId, scenes.storyId);
			for (const { sceneId, storyId, edited, voiceKeys } of candidates) {
				try {
					const voices = await voiceFor(storyId);
					const current = new Set(voices.map(voiceKey));
					// With only the device voice every chunk is unused.
					if (voices.length > 0 && !edited && voiceKeys.every((key) => current.has(key))) continue;
					const gone = await sweepScene(db, userId, sceneId, voices);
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
