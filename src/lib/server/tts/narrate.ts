import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { chapters, scenes, stories } from '../db/schema.ts';
import { chapterShown } from '../chapter-sql.ts';
import { storyIsLive } from '../universe-scope.ts';
import { ownedScene } from '../scene-access.ts';
import { egressHttpRequest, egressPolicy } from '../llm/egress.ts';
import { stoppedByWriter } from '../llm/providers/types.ts';
import { isForeignKeyViolation } from '../db-errors.ts';
import { errorFields, logEvent } from '../log.ts';
import { NARRATION_QUEUE } from '../queues.ts';
import { isUuid } from '../../slug.ts';
import {
	sceneChunks,
	serverChunkHash,
	voiceKey,
	type SceneVoice,
	speechServer
} from './chunk-hash.ts';
import { speechProviderFor, type SpeechProviderId } from './index.ts';
import { speechPreset } from './presets.ts';
import { resolveVoiceSettings, voiceView } from './settings.ts';
import { ProfileKeyError } from '../connection-profiles.ts';
import { speakChunk, speechIdleTimeoutMs } from './speak.ts';
import { speechCostUsd, speechSpendThisMonth } from './usage.ts';
import {
	audioSaving,
	DRAIN_DEADLINE_MS,
	MAX_SAVED_CHUNK_BYTES,
	saveChunk,
	savedChunkIds,
	savedHashesByScene,
	speechAudioStore,
	type SpeechAudioStore
} from './saved-audio.ts';
import type { HttpRequest, SpeechConnection } from './types.ts';

// Narrating a chapter or story ahead of time: a background job saves every chunk of
// every scene in the writer's service voice, skipping chunks already saved, so a run
// that stopped carries on where it left off. It reads the saved text and never changes a
// scene. Only a service voice can be saved, and only with a bucket and saving on and not
// full.

export type NarrationScope = { storyId: string; chapterId?: string };

// What the writer saw in the estimate: the voice (as its key, which covers
// the service, server, voice, model and format) and the price. The job reads
// nothing once the settings no longer match.
// profileId: the Narration profile the estimate was made with, kept in the
// job's data so a retried job is held to it too. Absent on a job queued
// before it was recorded.
export type NarrationExpect = { voiceKey: string; price: number | null; profileId?: string };

const MAX_PREVIOUS_IDS = 3;

// The ids passed on after a chunk with this id: a chunk with none (a gap)
// starts afresh. A repeated paragraph's id is not passed on twice.
function nextIds(previousIds: string[], requestId: string | null): string[] {
	if (!requestId) return [];
	return [...previousIds.filter((id) => id !== requestId), requestId].slice(-MAX_PREVIOUS_IDS);
}

export const NO_SERVICE_MESSAGE =
	'Narrating ahead of time needs a voice connection, because a device voice reads aloud only while you listen. Pick a voice connection and a voice in your Voice settings, or choose a service voice for this story.';
export const NO_KEY_MESSAGE =
	'Your voice connection has no API key saved, so nothing can be narrated. Enter the key for your voice connection under Connections, then narrate again.';
export const NO_BASE_URL_MESSAGE =
	'Your voice connection has no base URL saved, so nothing can be narrated. Enter the base URL for your voice connection under Connections, then narrate again.';
export const NO_BUCKET_MESSAGE =
	'Narrated audio is kept in the file storage of this site, and none is set up. The person who runs this site can set it up in the admin panel.';
export const SAVING_OFF_MESSAGE =
	'This site does not keep narrated audio. The person who runs this site can change that in the admin panel.';
const AUDIO_FULL_MESSAGE =
	'Your saved audio has reached the limit on this site. Audio you have not played for 90 days is cleared over time, which makes room. The person who runs this site can also raise the limit.';
export const NO_PRICE_MESSAGE =
	'You have a monthly spend cap but no price per 1,000 characters, so the cost of narrating is unknown. Enter the price of the model on your voice connection under Connections (0 for a free server), or empty the cap, then narrate again.';
export const CHANGED_MESSAGE =
	'Your voice settings changed after you started, so nothing more was narrated. Narrate again to see the new estimate.';
export const CONNECTION_CHANGED_MESSAGE =
	'Your voice connection was switched or deleted after you started, so nothing more was narrated. Narrate again to use the one in use now.';

type Ready = {
	ok: true;
	profileId: string;
	provider: SpeechProviderId;
	connection: SpeechConnection;
	voice: SceneVoice;
	voiceName: string;
	service: string;
	pricePer1kCharsUsd?: number;
	spendCapUsd?: number;
	audio: SpeechAudioStore;
};

export type NarrationSetup = Ready | { ok: false; message: string };

// What narrating the story reads with, or why it cannot be offered. The
// story's or universe's voice counts, as when listening.
export async function narrationSetup(
	db: Database,
	userId: string,
	storyId: string,
	deps: { audio?: SpeechAudioStore | null } = {}
): Promise<NarrationSetup> {
	let settings;
	try {
		settings = await resolveVoiceSettings(db, userId, { storyId });
	} catch (err) {
		if (err instanceof ProfileKeyError) return { ok: false, message: err.message };
		throw err;
	}
	const { profileId, provider, connection, voice } = settings;
	if (!profileId || !provider || voice.kind !== 'provider') {
		return { ok: false, message: NO_SERVICE_MESSAGE };
	}
	if (!connection) {
		return { ok: false, message: settings.endpoint ? NO_KEY_MESSAGE : NO_BASE_URL_MESSAGE };
	}
	// Without a price the cap could not be held, so nothing is bought (see
	// reserveSpeech).
	if (settings.spendCapUsd !== undefined && settings.pricePer1kCharsUsd === undefined) {
		return { ok: false, message: NO_PRICE_MESSAGE };
	}
	const audio = deps.audio === undefined ? await speechAudioStore(db) : deps.audio;
	if (!audio) return { ok: false, message: NO_BUCKET_MESSAGE };
	const saving = await audioSaving(db, userId);
	if (saving === 'off') return { ok: false, message: SAVING_OFF_MESSAGE };
	if (saving === 'full') return { ok: false, message: AUDIO_FULL_MESSAGE };
	return {
		ok: true,
		profileId,
		provider,
		connection,
		voice: {
			provider,
			server: speechServer(connection.endpoint),
			voiceId: voice.id,
			model: settings.model,
			format: settings.format
		},
		voiceName: voice.name,
		service: speechPreset(provider).label,
		pricePer1kCharsUsd: settings.pricePer1kCharsUsd,
		spendCapUsd: settings.spendCapUsd,
		audio
	};
}

export function narrationExpect(ready: Ready): NarrationExpect {
	return {
		voiceKey: voiceKey(ready.voice),
		price: ready.pricePer1kCharsUsd ?? null,
		profileId: ready.profileId
	};
}

export function sameExpect(a: NarrationExpect, b: unknown): boolean {
	if (!b || typeof b !== 'object') return false;
	const other = b as Record<string, unknown>;
	return a.voiceKey === other.voiceKey && a.price === (other.price ?? null);
}

// The live scenes narrated that have something to read, in story order.
// The estimate and the job's progress both count these.
async function scopeScenes(
	db: Database,
	userId: string,
	scope: NarrationScope,
	voice: SceneVoice
): Promise<{ id: string; bodyMd: string }[]> {
	const where = [
		eq(scenes.storyId, scope.storyId),
		eq(stories.ownerId, userId),
		storyIsLive(),
		isNull(scenes.deletedAt)
	];
	if (scope.chapterId) where.push(eq(scenes.chapterId, scope.chapterId));
	const rows = await db
		.select({ id: scenes.id, bodyMd: scenes.bodyMd })
		.from(scenes)
		.innerJoin(stories, eq(scenes.storyId, stories.id))
		.where(and(...where))
		.orderBy(asc(scenes.globalPosition));
	return rows.filter((row) => sceneChunks(row.bodyMd, voice).length > 0);
}

export const NOTHING_TO_NARRATE_MESSAGE = 'There is no text to narrate here yet.';

// Whether any scene in the scope has something to read in this voice.
export async function narrationHasText(
	db: Database,
	userId: string,
	scope: NarrationScope,
	ready: Ready
): Promise<boolean> {
	return (await scopeScenes(db, userId, scope, ready.voice)).length > 0;
}

// The story's title, with the chapter's name when one is narrated, quoted for
// a notice: "Tides" or "Tides: Chapter 2". Null when the story is not the
// writer's live story, or the chapter is not in it.
export async function narrationLabel(
	db: Database,
	userId: string,
	scope: NarrationScope
): Promise<string | null> {
	const [story] = await db
		.select({ title: stories.title })
		.from(stories)
		.where(and(eq(stories.id, scope.storyId), eq(stories.ownerId, userId), storyIsLive()));
	if (!story) return null;
	if (!scope.chapterId) return `"${story.title}"`;
	const [chapter] = await db
		.select({ title: chapterShown })
		.from(chapters)
		.where(and(eq(chapters.id, scope.chapterId), eq(chapters.storyId, scope.storyId)));
	return chapter ? `"${story.title}: ${chapter.title}"` : null;
}

// repeat: the same text as an earlier chunk of the scene. It is saved under
// the same hash, so it is read once and never bought twice.
type PlannedChunk = {
	text: string;
	hash: string;
	saved: boolean;
	repeat: boolean;
	requestId: string | null;
};

// The scene's chunks in this voice, each marked saved or not. A repeat counts
// as saved: the first one's audio plays for it.
async function planScene(
	db: Database,
	sceneId: string,
	bodyMd: string,
	voice: SceneVoice
): Promise<PlannedChunk[]> {
	const chunks = voiceChunks(bodyMd, voice);
	const saved = await savedChunkIds(
		db,
		sceneId,
		chunks.map((chunk) => chunk.hash)
	);
	return markSaved(chunks, saved);
}

function voiceChunks(bodyMd: string, voice: SceneVoice): { text: string; hash: string }[] {
	return sceneChunks(bodyMd, voice).map((chunk) => ({
		text: chunk.text,
		hash: serverChunkHash(chunk.text, voice)
	}));
}

function markSaved(
	chunks: { text: string; hash: string }[],
	saved: Map<string, string | null>
): PlannedChunk[] {
	const seen = new Set<string>();
	return chunks.map((chunk) => {
		const repeat = seen.has(chunk.hash);
		seen.add(chunk.hash);
		return {
			...chunk,
			saved: repeat || saved.has(chunk.hash),
			repeat,
			requestId: saved.get(chunk.hash) ?? null
		};
	});
}

function characters(text: string): number {
	return Array.from(text).length;
}

export type NarrationEstimate =
	| {
			available: true;
			service: string;
			voiceName: string;
			// Scenes with something to read.
			scenes: number;
			chunks: number;
			// Chunks already saved, which cost nothing.
			saved: number;
			// Characters still to send to the service.
			characters: number;
			// At the price in Voice settings; null without one.
			costUsd: number | null;
			spentUsd: number;
			capUsd: number | null;
			// What the service says is left on the account, where it reports it.
			credits: { remaining: number; resetsAt: string | null } | null;
			expect: NarrationExpect;
	  }
	| { available: false; message: string };

// The service's own word on what is left, or null when it does not report it
// or does not answer quickly.
async function remainingCredits(
	db: Database,
	ready: Ready,
	http: HttpRequest | undefined
): Promise<{ remaining: number; resetsAt: string | null } | null> {
	const provider = speechProviderFor(ready.provider);
	if (!provider.remainingCredits) return null;
	try {
		const transport = http ?? egressHttpRequest(await egressPolicy(db), 10_000);
		const credits = await provider.remainingCredits(
			ready.connection,
			transport,
			AbortSignal.timeout(10_000)
		);
		return {
			remaining: credits.remaining,
			resetsAt: credits.resetsAt ? credits.resetsAt.toISOString() : null
		};
	} catch (error) {
		logEvent('warn', 'speech.credits_failed', errorFields(error));
		return null;
	}
}

// What narrating the chapter or story would send: only the chunks not saved
// yet count, since a saved one is not sent again.
export async function estimateNarration(
	db: Database,
	userId: string,
	scope: NarrationScope,
	opts: { timeZone: string; http?: HttpRequest; audio?: SpeechAudioStore | null }
): Promise<NarrationEstimate> {
	const ready = await narrationSetup(db, userId, scope.storyId, { audio: opts.audio });
	if (!ready.ok) return { available: false, message: ready.message };
	let sceneCount = 0;
	let chunks = 0;
	let saved = 0;
	let chars = 0;
	const toRead = await scopeScenes(db, userId, scope, ready.voice);
	const savedOf = await savedHashesByScene(
		db,
		toRead.map((scene) => scene.id)
	);
	for (const scene of toRead) {
		const savedHashes = savedOf.get(scene.id) ?? new Map<string, null>();
		const plan = markSaved(voiceChunks(scene.bodyMd, ready.voice), savedHashes);
		sceneCount += 1;
		chunks += plan.length;
		for (const chunk of plan) {
			// A repeat is neither sent nor one of the parts already saved.
			if (chunk.repeat) continue;
			if (chunk.saved) saved += 1;
			else chars += characters(chunk.text);
		}
	}
	const [spent, credits] = await Promise.all([
		speechSpendThisMonth(db, userId, opts.timeZone),
		chars > 0 ? remainingCredits(db, ready, opts.http) : Promise.resolve(null)
	]);
	return {
		available: true,
		service: ready.service,
		voiceName: ready.voiceName,
		scenes: sceneCount,
		chunks,
		saved,
		characters: chars,
		costUsd:
			ready.pricePer1kCharsUsd === undefined
				? null
				: speechCostUsd(chars, ready.pricePer1kCharsUsd),
		spentUsd: spent.costUsd,
		capUsd: ready.spendCapUsd ?? null,
		credits,
		expect: narrationExpect(ready)
	};
}

export type NarrationProgress = { completed: number; total: number };

export type NarrationResult = {
	// done: every scene narrated. stopped: the job was stopped (by the writer,
	// or the queue, which runs it again). The rest end the run early, with
	// message saying why in plain words.
	// deleted: the story or the chapter was deleted while it ran.
	outcome: 'done' | 'stopped' | 'cap' | 'limit' | 'unavailable' | 'changed' | 'failed' | 'deleted';
	message?: string;
	// For 'failed': whether trying again later might work.
	retryable?: boolean;
	scenes: number;
	completed: number;
	// Chunks read by the service and saved in this run.
	made: number;
	// Nothing in the scope had text to read when the run began (scenes can
	// also drop to 0 when every scene is deleted while it runs).
	empty?: boolean;
};

function capMessage(spentUsd: number, capUsd: number, overCap: boolean): string {
	if (capUsd === 0) {
		return 'Your monthly spend cap is $0, so nothing can be narrated. Raise the cap in your Voice settings, then narrate again.';
	}
	if (overCap) {
		return `One paragraph would cost more than your monthly spend cap of $${capUsd.toFixed(2)} on its own. Raise the cap in your Voice settings, then narrate again.`;
	}
	return `Narrating stopped at your monthly spend cap: about $${spentUsd.toFixed(2)} of $${capUsd.toFixed(2)} used this month. Raise the cap in your Voice settings, then narrate again to carry on where it stopped.`;
}

export const STORY_DELETED_MESSAGE = 'The story was deleted, so narrating stopped.';
export const CHAPTER_DELETED_MESSAGE = 'The chapter was deleted, so narrating stopped.';

// Whether the writer's story is live and, when a chapter is narrated, the
// chapter is still in it. One query, run before each paragraph bought.
async function scopeIsLive(db: Database, userId: string, scope: NarrationScope): Promise<boolean> {
	const where = [eq(stories.id, scope.storyId), eq(stories.ownerId, userId), storyIsLive()];
	if (scope.chapterId) {
		where.push(
			sql`exists (select 1 from ${chapters} where ${chapters.id} = ${scope.chapterId} and ${chapters.storyId} = ${stories.id})`
		);
	}
	const rows = await db
		.select({ id: stories.id })
		.from(stories)
		.where(and(...where));
	return rows.length > 0;
}

// The message for a story or chapter deleted since the run began, or null
// while both are still there.
async function scopeDeleted(
	db: Database,
	userId: string,
	scope: NarrationScope
): Promise<string | null> {
	if (await scopeIsLive(db, userId, scope)) return null;
	if (scope.chapterId && (await narrationLabel(db, userId, { storyId: scope.storyId }))) {
		return CHAPTER_DELETED_MESSAGE;
	}
	return STORY_DELETED_MESSAGE;
}

// Whether the scene is still there and not in the trash.
async function sceneIsLive(db: Database, sceneId: string): Promise<boolean> {
	const rows = await db
		.select({ id: scenes.id })
		.from(scenes)
		.where(and(eq(scenes.id, sceneId), isNull(scenes.deletedAt)));
	return rows.length > 0;
}

// How long a reply already arriving may still be read once the queue ends
// the run (an expiry, a shutdown). Shorter than the narration queue's first
// retry delay (see narrationSendOptions), so the retry never buys a paragraph
// this run is still reading. A writer's Stop is not retried, so its reply is
// read to the end as usual.
export const STOPPED_READ_MS = 45_000;

const LIMIT_MESSAGE =
	'Narrating stopped because your saved audio reached the limit on this site. Audio you have not played for 90 days is cleared over time, which makes room. The person who runs this site can also raise the limit.';

// Reads the whole stream, or null when it is longer than a chunk may be
// saved. Errors partway (the service cut off) propagate, as does a reply that
// goes silent for idleMs or is still arriving at deadlineMs (or stoppedMs
// after stopped aborts other than by the writer): each closes the connection
// through stopUpstream.
async function readWhole(
	stream: ReadableStream<Uint8Array>,
	limits: {
		idleMs: number;
		deadlineMs: number;
		stopped?: AbortSignal;
		stoppedMs: number;
		stopUpstream: () => void;
	}
): Promise<Buffer | null> {
	const parts: Uint8Array[] = [];
	let size = 0;
	let gaveUp = false;
	const reader = stream.getReader();
	const giveUp = () => {
		gaveUp = true;
		limits.stopUpstream();
		reader.cancel().catch(() => {});
	};
	const deadline = setTimeout(giveUp, limits.deadlineMs);
	let stoppedTimer: ReturnType<typeof setTimeout> | undefined;
	const onStopped = () => {
		if (stoppedByWriter(limits.stopped)) return;
		stoppedTimer = setTimeout(giveUp, limits.stoppedMs);
	};
	if (limits.stopped?.aborted) onStopped();
	else limits.stopped?.addEventListener('abort', onStopped, { once: true });
	try {
		for (;;) {
			const idle = setTimeout(giveUp, limits.idleMs);
			let read: ReadableStreamReadResult<Uint8Array>;
			try {
				read = await reader.read();
			} finally {
				clearTimeout(idle);
			}
			if (gaveUp) throw new Error('The reply went silent.');
			if (read.done) break;
			size += read.value.byteLength;
			if (size > MAX_SAVED_CHUNK_BYTES) {
				await reader.cancel();
				return null;
			}
			parts.push(read.value);
		}
	} finally {
		clearTimeout(deadline);
		clearTimeout(stoppedTimer);
		limits.stopped?.removeEventListener('abort', onStopped);
	}
	return Buffer.concat(parts);
}

export async function narrate(
	db: Database,
	input: {
		userId: string;
		scope: NarrationScope;
		// Absent skips the check (a job queued before it was recorded).
		expect?: NarrationExpect;
		timeZone: string;
		signal?: AbortSignal;
		onProgress?: (progress: NarrationProgress) => Promise<void>;
	},
	// idleMs and deadlineMs: how long a reply may go silent, and take in all,
	// once it has started; stoppedMs: how long it may still take once the run
	// is stopped (see readWhole).
	deps: {
		http?: HttpRequest;
		audio?: SpeechAudioStore | null;
		idleMs?: number;
		deadlineMs?: number;
		stoppedMs?: number;
	} = {}
): Promise<NarrationResult> {
	const { userId, scope, signal } = input;
	const result: NarrationResult = { outcome: 'done', scenes: 0, completed: 0, made: 0 };
	const end = (outcome: NarrationResult['outcome'], extra: Partial<NarrationResult> = {}) =>
		Object.assign(result, { outcome, ...extra });

	// Read again before each scene, so a change made while it runs (another
	// voice, the bucket) takes effect at the next scene rather than after the
	// whole story. The cap, the price and the key are also read before each
	// paragraph bought (see below).
	let expect = input.expect;
	// The run keeps to the connection it was started on (and a retry of it):
	// one switched or deleted meanwhile stops it.
	const setup = async (): Promise<Ready | NarrationResult> => {
		const fresh = await narrationSetup(db, userId, scope.storyId, { audio: deps.audio });
		const started = expect?.profileId;
		if (
			started !== undefined &&
			(fresh.ok ? fresh.profileId : (await voiceView(db, userId)).profileId) !== started
		) {
			return end('changed', { message: CONNECTION_CHANGED_MESSAGE });
		}
		if (!fresh.ok) {
			const limit = fresh.message === AUDIO_FULL_MESSAGE || fresh.message === SAVING_OFF_MESSAGE;
			return end(limit ? 'limit' : 'unavailable', {
				message: fresh.message === AUDIO_FULL_MESSAGE ? LIMIT_MESSAGE : fresh.message
			});
		}
		expect ??= narrationExpect(fresh);
		// A job queued before the profile was recorded keeps to the first one.
		if (expect.profileId === undefined) expect = { ...expect, profileId: fresh.profileId };
		if (!sameExpect(narrationExpect(fresh), expect)) {
			return end('changed', { message: CHANGED_MESSAGE });
		}
		return fresh;
	};

	const first = await setup();
	if (!('ok' in first)) return result;
	const sceneIds = (await scopeScenes(db, userId, scope, first.voice)).map((scene) => scene.id);
	result.scenes = sceneIds.length;
	if (sceneIds.length === 0) result.empty = true;
	const report = () =>
		input.onProgress?.({ completed: result.completed, total: result.scenes }).catch((error) => {
			logEvent('warn', 'speech.narrate_progress', errorFields(error));
		});
	await report();

	let ready: Ready = first;
	for (const [index, sceneId] of sceneIds.entries()) {
		if (signal?.aborted) return end('stopped');
		if (index > 0) {
			const fresh = await setup();
			if (!('ok' in fresh)) return result;
			ready = fresh;
		}
		// Read now, not when the run began: the saved text as it is.
		const scene = await ownedScene(db, userId, sceneId);
		// A scene deleted before or while it is read leaves the count rather
		// than counting as narrated.
		const dropScene = async () => {
			result.scenes -= 1;
			await report();
		};
		if (!scene) {
			const deleted = await scopeDeleted(db, userId, scope);
			if (deleted) return end('deleted', { message: deleted });
			await dropScene();
			continue;
		}
		const plan = await planScene(db, sceneId, scene.bodyMd, ready.voice);
		let sceneGone = false;
		// The ids of the chunks just before, for a continuous voice; a gap (a
		// saved chunk too old to pass on) starts afresh, as the player does.
		let previousIds: string[] = [];
		// The request ids of the chunks read in this run, by hash, for a repeat.
		const readIds = new Map<string, string | null>();
		for (const chunk of plan) {
			if (chunk.saved) {
				const requestId =
					chunk.repeat && readIds.has(chunk.hash)
						? (readIds.get(chunk.hash) ?? null)
						: chunk.requestId;
				previousIds = nextIds(previousIds, requestId);
				continue;
			}
			if (signal?.aborted) return end('stopped');
			// Checked before each paragraph bought, so a story or chapter deleted
			// partway through a scene stops the buying at once.
			const deleted = await scopeDeleted(db, userId, scope);
			if (deleted) return end('deleted', { message: deleted });
			// A trashed scene is saved to without a foreign-key failure, so it is
			// looked for here.
			if (!(await sceneIsLive(db, sceneId))) {
				sceneGone = true;
				break;
			}
			const saving = await audioSaving(db, userId);
			if (saving !== 'save') {
				return end('limit', { message: saving === 'off' ? SAVING_OFF_MESSAGE : LIMIT_MESSAGE });
			}
			// One read without the key, so a lower cap, a price changed or a key
			// taken out stops the buying at the next paragraph, not the next scene.
			const live = await voiceView(db, userId);
			if (live.profileId !== ready.profileId) {
				return end('changed', { message: CONNECTION_CHANGED_MESSAGE });
			}
			if (!live.connected) {
				return end('unavailable', {
					message: !live.provider
						? NO_SERVICE_MESSAGE
						: live.endpoint
							? NO_KEY_MESSAGE
							: NO_BASE_URL_MESSAGE
				});
			}
			if ((live.pricePer1kCharsUsd ?? null) !== (ready.pricePer1kCharsUsd ?? null)) {
				return end('changed', { message: CHANGED_MESSAGE });
			}
			// A Stop or an expiry closes the connection only until the service
			// starts answering. The reply is paid for from then on, so it is read
			// to the end and saved (bounded by the idle timeout and a deadline),
			// and the run stops after it, as listening does (see keepWhole).
			const upstream = new AbortController();
			const stop = () => upstream.abort(signal?.reason);
			const detach = () => signal?.removeEventListener('abort', stop);
			if (signal?.aborted) stop();
			else signal?.addEventListener('abort', stop, { once: true });
			let spoken: Awaited<ReturnType<typeof speakChunk>>;
			try {
				spoken = await speakChunk(
					db,
					{
						userId,
						sceneId,
						profileId: ready.profileId,
						provider: ready.provider,
						connection: ready.connection,
						voiceId: ready.voice.voiceId,
						model: ready.voice.model,
						format: ready.voice.format,
						pricePer1kCharsUsd: ready.pricePer1kCharsUsd,
						spendCapUsd: live.spendCapUsd,
						text: chunk.text,
						previousIds,
						timeZone: input.timeZone,
						signal: upstream.signal,
						onAnswered: detach
					},
					{ http: deps.http }
				);
			} finally {
				detach();
			}
			if (!spoken.ok) {
				if (spoken.kind === 'cap') {
					return end('cap', {
						message: capMessage(spoken.spentUsd, spoken.capUsd, spoken.overCap)
					});
				}
				if (spoken.kind === 'no-price') return end('unavailable', { message: NO_PRICE_MESSAGE });
				if (spoken.kind === 'cancelled') return end('stopped');
				return end('failed', { message: spoken.message, retryable: spoken.retryable });
			}
			let bytes: Buffer | null;
			try {
				bytes = await readWhole(spoken.spoken.audio, {
					idleMs: deps.idleMs ?? (await speechIdleTimeoutMs(ready.connection.endpoint)),
					deadlineMs: deps.deadlineMs ?? DRAIN_DEADLINE_MS,
					stopped: signal,
					stoppedMs: deps.stoppedMs ?? STOPPED_READ_MS,
					stopUpstream: () => upstream.abort()
				});
			} catch {
				if (signal?.aborted) return end('stopped');
				return end('failed', {
					message:
						'The voice service stopped partway through the audio. Narrate again to carry on.',
					retryable: true
				});
			}
			readIds.set(chunk.hash, spoken.spoken.requestId);
			if (bytes && bytes.length > 0) {
				let inserted: boolean;
				try {
					inserted = await saveChunk(db, ready.audio, {
						userId,
						sceneId,
						hash: chunk.hash,
						voiceKey: voiceKey(ready.voice),
						contentType: spoken.spoken.contentType,
						requestId: spoken.spoken.requestId,
						characters: spoken.spoken.charactersBilled,
						bytes
					});
				} catch (error) {
					// The scene was deleted while it was read: on to the next one,
					// as for a scene deleted before its turn.
					if (isForeignKeyViolation(error)) {
						sceneGone = true;
						break;
					}
					// Not tried again: each attempt would buy the chunk once more.
					logEvent('warn', 'speech.save_failed', { sceneId, ...errorFields(error) });
					return end('failed', {
						message:
							'Narrating stopped because the audio could not be saved to the file storage of this site. Tell the person who runs this site, then narrate again.',
						retryable: false
					});
				}
				// False: saved meanwhile by a listener, so not made by this run.
				if (inserted) result.made += 1;
			} else {
				// Empty, or longer than a chunk may be saved: kept out of the
				// bucket, so the estimate and a later run count it again. Rare
				// enough (a chunk is a paragraph) not to track.
				logEvent('warn', 'speech.narrate_not_saved', { sceneId, bytes: bytes?.length ?? null });
			}
			previousIds = nextIds(previousIds, spoken.spoken.requestId);
		}
		// Trashed while its last paragraph was read.
		if (sceneGone || !(await sceneIsLive(db, sceneId))) {
			await dropScene();
			continue;
		}
		result.completed += 1;
		await report();
	}
	// Deleted while the last scene was read: not "finished".
	const deleted = await scopeDeleted(db, userId, scope);
	if (deleted) return end('deleted', { message: deleted });
	return result;
}

// The job's progress, kept on its row in pg-boss's job table while it runs
// so the status poll can read it without a table of its own. pg-boss writes
// the row's output only when the job settles, which replaces this. The
// integration test pins it to the installed pg-boss.
// retryCount names the attempt, so one that is still running after the queue
// gave up on it cannot write over the next attempt's progress.
export async function saveNarrationProgress(
	db: Database,
	job: { id: string; retryCount: number },
	progress: NarrationProgress
): Promise<void> {
	await db.execute(sql`
		update pgboss.job set output = ${JSON.stringify(progress)}::jsonb
		where name = ${NARRATION_QUEUE} and id = ${job.id}::uuid and state = 'active'
			and retry_count = ${job.retryCount}
	`);
}

// What the writer's narration job says: its progress while it runs, and why
// it stopped once it has. Null for another writer's job or one not found.
export async function narrationJobStatus(
	db: Database,
	userId: string,
	jobId: string
): Promise<{ completed?: number; total?: number; reason?: string } | null> {
	if (!isUuid(jobId)) return null;
	const { rows } = await db.execute<{ output: Record<string, unknown> | null }>(sql`
		select output from pgboss.job
		where name = ${NARRATION_QUEUE} and id = ${jobId}::uuid
			and data @> ${JSON.stringify({ userId })}::jsonb
	`);
	if (rows.length === 0) return null;
	const output = rows[0].output ?? {};
	const number = (value: unknown) =>
		typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
	return {
		completed: number(output.completed),
		total: number(output.total),
		reason: typeof output.reason === 'string' ? output.reason : undefined
	};
}
