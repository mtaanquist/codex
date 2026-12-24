import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	assets,
	connectionProfiles,
	assistantDrafts,
	chapters,
	characterBookArcs,
	characters,
	entitlements,
	entityCategories,
	loreEntries,
	places,
	plans,
	reviewSuggestions,
	reviewThreads,
	revisions,
	scenes,
	stories,
	series,
	tags,
	universes,
	users
} from '../../src/lib/server/db/schema';
import {
	createChapter,
	createScene,
	deleteChapter,
	destroyScene,
	moveChapter,
	renameChapter,
	restoreScene,
	trashScene
} from '../../src/lib/server/scene-lifecycle';
import { duplicateScene, mergeScenes, splitScene } from '../../src/lib/server/scene-split-merge';
import { applySceneOrder } from '../../src/lib/server/scene-order';
import { saveSceneBody } from '../../src/lib/server/scene-save';
import { setSceneStatus } from '../../src/lib/server/scene-status';
import { rebuildSceneMentions, universeMentionContext } from '../../src/lib/server/mentions';
import { saveStoryDetails } from '../../src/lib/server/story-details';
import { restoreStory, STORY_TRASH_DAYS, trashStory } from '../../src/lib/server/story-lifecycle';
import { saveUniverseDetails } from '../../src/lib/server/universe-details';
import {
	createSeries,
	deleteSeries,
	reorderSeries,
	setStorySeries,
	updateSeries
} from '../../src/lib/server/series';
import { purgeStory } from '../../src/lib/server/story-delete';
import { sweepUnusedAssets } from '../../src/lib/server/unused-assets';
import { publishStory } from '../../src/lib/server/publish';
import { setEntityBadgeImage } from '../../src/lib/server/entity-badge';
import {
	clearUserAvatar,
	createAsset,
	deleteAsset,
	ObjectNotFoundError,
	setStoryCover,
	setUserAvatar,
	type AssetConfig,
	type AssetObjectStore
} from '../../src/lib/server/assets';
import { recountStorageUsed } from '../../src/lib/server/quotas';
import { UNIVERSE_TRASH_DAYS } from '../../src/lib/server/universe-lifecycle';
import { purgeAccount } from '../../src/lib/server/account-deletion';
import { runImport } from '../../src/lib/server/import-story';
import { saveEntity } from '../../src/lib/server/entity-save';
import {
	saveAccountLlmConfig as saveAccountSettings,
	saveStoryLlmOverride
} from '../../src/lib/server/llm/config';
import {
	createProfile,
	deleteProfile,
	duplicateProfile,
	setUseProfile,
	updateProfile
} from '../../src/lib/server/connection-profiles';
import {
	addDraftAsScene,
	fillSceneFromDraft,
	requestChapterDraft
} from '../../src/lib/server/scene-drafts';
import { replaceProse } from '../../src/lib/server/prose-replace';
import { storeBookArc } from '../../src/lib/server/llm/arc-summary';
import { renameTag } from '../../src/lib/server/tags';
import { warningKey } from '../../src/lib/assistant-preferences';
import type { ArcRequest } from '../../src/lib/server/llm/arc-request';
import {
	findInStory,
	replaceInStory,
	type SceneReplacement
} from '../../src/lib/server/story-replace';
import { recordRevision, restoreRevision } from '../../src/lib/server/revisions';
import {
	clearReviews,
	addComment,
	createSuggestion,
	decideSuggestion,
	ensureSuggestionThread,
	reopenRejectedSuggestion,
	reviseAcceptedSuggestion
} from '../../src/lib/server/review';
import {
	newStoryFromDraft,
	replaceCover,
	restoreDraftScene,
	saveDraft
} from '../../src/lib/server/story-drafts';
import {
	purgeUniverse,
	restoreUniverse,
	trashUniverse
} from '../../src/lib/server/universe-lifecycle';
import {
	createStoryInUniverse,
	createUniverse,
	standaloneUniverse
} from '../../src/lib/server/story-create';
import type { Database } from '../../src/lib/server/auth';
import { lockStoryScenes } from '../../src/lib/server/row-locks';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { saveAccountLlmConfig } from './llm-seed';

// Finds lock-order deadlocks between write operations without having to guess
// which pairs to race. For every operation and every row it might lock, a
// holder locks the row first, so the operation stops there; while it waits,
// the rows it already holds are probed. Two such stops that each wait for a
// row the other holds, in modes that conflict, are a deadlock waiting for the
// right timing. The same stops then pause one operation while another runs,
// to catch a check made before a lock (positions read, a chapter looked up)
// going stale by the time the write lands.
//
// Advisory locks count as locks here too: a holder takes each one in turn, and
// the ones an operation holds while it waits are read from pg_locks.
//
// What this does not see:
// - A cycle through three or more operations. Every pair taking its locks in
//   one order rules those out as well, so only pairs are compared.
// - A row an operation inserts while it runs (a new scene, a copy). No holder
//   can lock it ahead of time; the second describe block covers those by hand.
// - Deleting a story from its page, which is the purge with an owner check.

process.env.APP_SECRET = process.env.APP_SECRET || 'lock-order-test-secret';

// An import stores its bundled images through the configured storage; here
// that is an in-memory store, like the one the uploads below use.
vi.mock('../../src/lib/server/assets', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../src/lib/server/assets')>();
	return {
		...actual,
		effectiveAssetConfig: async () => ({
			endpoint: undefined,
			region: 'auto',
			bucket: 'test',
			prefix: 'codex-assets',
			accessKeyId: 'id',
			secretAccessKey: 'secret'
		}),
		s3AssetStore: () => ({
			async put() {},
			async upload() {},
			async get(key: string) {
				throw new actual.ObjectNotFoundError(key);
			},
			async remove() {}
		})
	};
});

// Each scenario gets fresh ids under its own prefix, which is quicker than
// truncating between scenarios. Within one, id order differs from position
// order and from insertion order, so a lock taken in id order, in position
// order and in table-scan order each come out different.
const KEYS = {
	user: 1,
	universe: 2,
	story: 3,
	book2: 5,
	spinoff: 4,
	ch1: 12,
	ch2: 11,
	A: 23,
	B: 21,
	C: 24,
	D: 22,
	T: 25,
	aldric: 31,
	quay: 32,
	toll: 33,
	category: 34,
	image: 41,
	saga: 52,
	sequel: 51,
	passEdit: 62,
	followUpB: 61,
	followUpA: 63,
	passNote: 64,
	profile: 71,
	spareProfile: 72,
	voiceProfile: 73
};
type Key = keyof typeof KEYS;
const S = {} as Record<Key, string>;
let scenario = 0;

const NAMES: Record<Key, string> = {
	user: 'user',
	universe: 'universe',
	story: 'story',
	book2: 'story Book Two',
	spinoff: 'story Spinoff',
	ch1: 'chapter 1',
	ch2: 'chapter 2',
	A: 'scene A',
	B: 'scene B',
	C: 'scene C',
	D: 'scene D',
	T: 'trashed scene T',
	aldric: 'character Aldric',
	quay: 'place Quay',
	toll: 'lore entry Toll',
	category: 'lore category',
	image: 'image',
	saga: 'series Saga',
	sequel: 'series Sequel',
	passEdit: 'accepted pass edit',
	followUpA: 'follow-up A',
	followUpB: 'follow-up B',
	passNote: 'pattern note',
	profile: 'Assistant connection',
	spareProfile: 'spare Assistant connection',
	voiceProfile: 'Voice connection'
};

// What a holder takes: a row, or an advisory lock by the text its key hashes.
type Target = { name: string } & ({ table: string; key: Key } | { advisory: () => string });

// The rows, in the tables the scene and story operations write.
const ROWS: { table: string; key: Key }[] = [
	{ table: 'users', key: 'user' },
	{ table: 'universes', key: 'universe' },
	{ table: 'stories', key: 'story' },
	{ table: 'stories', key: 'book2' },
	{ table: 'stories', key: 'spinoff' },
	{ table: 'chapters', key: 'ch1' },
	{ table: 'chapters', key: 'ch2' },
	{ table: 'scenes', key: 'A' },
	{ table: 'scenes', key: 'B' },
	{ table: 'scenes', key: 'C' },
	{ table: 'scenes', key: 'D' },
	{ table: 'scenes', key: 'T' },
	{ table: 'characters', key: 'aldric' },
	{ table: 'places', key: 'quay' },
	{ table: 'lore_entries', key: 'toll' },
	{ table: 'assets', key: 'image' },
	{ table: 'series', key: 'saga' },
	{ table: 'series', key: 'sequel' },
	{ table: 'connection_profiles', key: 'profile' },
	{ table: 'connection_profiles', key: 'spareProfile' },
	{ table: 'connection_profiles', key: 'voiceProfile' },
	// Only there when an operation's prepare made them (seedPassEdits).
	{ table: 'review_suggestions', key: 'passEdit' },
	{ table: 'review_suggestions', key: 'followUpA' },
	{ table: 'review_suggestions', key: 'followUpB' },
	{ table: 'review_threads', key: 'passNote' }
];

// The advisory locks the write paths take (row-locks.ts, revisions.ts,
// review.ts, story-drafts.ts, slugs.ts, quotas.ts).
const ADVISORY: { name: string; advisory: () => string }[] = [
	{ name: 'the story-scenes lock', advisory: () => `story-scenes:${S.story}` },
	...(['A', 'B', 'C', 'D', 'T'] as const).map((key) => ({
		name: `the revision lock of ${NAMES[key]}`,
		advisory: () => `scene:${S[key]}`
	})),
	{ name: 'the revision lock of character Aldric', advisory: () => `character:${S.aldric}` },
	{ name: 'the revision lock of place Quay', advisory: () => `place:${S.quay}` },
	{ name: 'the revision lock of lore entry Toll', advisory: () => `lore_entry:${S.toll}` },
	{ name: 'the draft-restore lock of scene T', advisory: () => `draft-restore:${S.story}:${S.T}` },
	{ name: 'the slug lock of the account', advisory: () => `slugs:${S.user}` },
	{ name: 'the quota lock of the account', advisory: () => `quota:${S.user}` }
];

const TARGETS: Target[] = [...ROWS.map((row) => ({ ...row, name: NAMES[row.key] })), ...ADVISORY];

let pool: pg.Pool;
let opPool: pg.Pool;
let db: Database;
let opDb: Database;
let limitedPlanId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	// A lock-order bug under test must fail the run, not hang it.
	opPool = new pg.Pool({
		connectionString: TEST_DATABASE_URL,
		options: '-c lock_timeout=5000'
	});
	db = drizzle(pool, { schema });
	opDb = drizzle(opPool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
	await pool.query(
		'truncate table entity_mentions, scene_markers, revisions, scenes, chapters, characters, stories, universes, users cascade'
	);
	// A plan with limits, so the creates and restores take the quota lock.
	const [plan] = await db
		.insert(plans)
		.values({ key: 'lock-order-limits', name: 'Lock order limits' })
		.onConflictDoUpdate({ target: plans.key, set: { name: 'Lock order limits' } })
		.returning({ id: plans.id });
	limitedPlanId = plan.id;
	await db
		.insert(entitlements)
		.values([
			{ planId: plan.id, key: 'max_universes', value: 100 },
			{ planId: plan.id, key: 'max_stories', value: 100 }
		])
		.onConflictDoNothing();
});

afterAll(async () => {
	await opPool.end();
	await pool.end();
});

async function seed() {
	scenario += 1;
	for (const [key, n] of Object.entries(KEYS))
		S[key as Key] =
			`00000000-0000-4000-8000-${String(scenario).padStart(6, '0')}${String(n).padStart(6, '0')}`;
	await db.insert(users).values({
		id: S.user,
		email: `locks${scenario}@example.com`,
		displayName: 'L',
		passwordHash: 'x',
		role: 'user',
		planId: limitedPlanId,
		handle: `locks${scenario}`,
		publicArchiveEnabled: true
	});
	// The connections in use and a spare one, which the profile writers lock.
	// IP literals, so the base URL check looks up no host.
	await db.insert(connectionProfiles).values([
		{
			id: S.profile,
			type: 'assistant',
			userId: S.user,
			name: 'Assistant',
			provider: 'custom',
			endpoint: 'https://api.example.com/v1'
		},
		{
			id: S.spareProfile,
			type: 'assistant',
			userId: S.user,
			name: 'Spare',
			provider: 'custom',
			endpoint: 'https://1.0.0.1/v1'
		},
		{
			id: S.voiceProfile,
			type: 'narration',
			userId: S.user,
			name: 'Voice',
			provider: 'openai-compatible',
			endpoint: 'https://1.0.0.2/v1'
		}
	]);
	await db
		.update(users)
		.set({ assistantProfileId: S.profile, narrationProfileId: S.voiceProfile })
		.where(eq(users.id, S.user));
	await db.insert(universes).values({ id: S.universe, ownerId: S.user, name: 'Lockland' });
	// The story is book 1 of Saga, before Book Two; Sequel holds Spinoff, so a
	// move of the story there lands after a real member and a reorder of Saga
	// orders two books: a shared place in either would show.
	await db.insert(series).values([
		{ id: S.saga, universeId: S.universe, ownerId: S.user, title: 'Saga' },
		{ id: S.sequel, universeId: S.universe, ownerId: S.user, title: 'Sequel' }
	]);
	const book = (key: Key, seriesId: string, positionInSeries: number) => ({
		id: S[key],
		universeId: S.universe,
		ownerId: S.user,
		title: NAMES[key],
		seriesId,
		positionInSeries
	});
	await db
		.insert(stories)
		.values([
			{ ...book('story', S.saga, 1), title: 'Turns' },
			book('book2', S.saga, 2),
			book('spinoff', S.sequel, 1)
		]);
	await db.insert(chapters).values([
		{ id: S.ch1, storyId: S.story, position: 1, title: 'One' },
		{ id: S.ch2, storyId: S.story, position: 2, title: 'Two' }
	]);
	const scene = (key: Key, chapterId: string, inChapter: number, global: number) => ({
		id: S[key],
		storyId: S.story,
		chapterId,
		positionInChapter: inChapter,
		globalPosition: global,
		title: NAMES[key],
		bodyMd: `Aldric walks in. ${NAMES[key]} goes on.`
	});
	await db
		.insert(scenes)
		.values([
			scene('A', S.ch1, 1, 1),
			scene('B', S.ch1, 2, 2),
			scene('C', S.ch2, 1, 3),
			scene('D', S.ch2, 2, 4)
		]);
	await db.insert(scenes).values({ ...scene('T', S.ch2, 3, 5), deletedAt: new Date() });
	await db
		.insert(characters)
		.values({ id: S.aldric, universeId: S.universe, ownerId: S.user, name: 'Aldric' });
	await db
		.insert(places)
		.values({ id: S.quay, universeId: S.universe, ownerId: S.user, name: 'Quay' });
	await db.insert(entityCategories).values({
		id: S.category,
		universeId: S.universe,
		ownerId: S.user,
		name: 'Customs',
		sortOrder: 0
	});
	await db.insert(loreEntries).values({
		id: S.toll,
		universeId: S.universe,
		ownerId: S.user,
		title: 'Toll',
		categoryId: S.category
	});
	// An image nothing uses, unused long enough for the unused-image sweep.
	await db.insert(assets).values({
		id: S.image,
		ownerId: S.user,
		universeId: S.universe,
		kind: 'inline',
		filename: 'map.png',
		contentType: 'image/png',
		byteSize: 10,
		storageKey: `codex-assets/${S.image}`,
		createdAt: new Date(Date.now() - 60 * 86_400_000),
		unreferencedSince: new Date(Date.now() - 60 * 86_400_000)
	});
	// One context for the four scenes: the same rows as four separate rebuilds,
	// in a fraction of the queries (this runs before every scenario). Each
	// rebuild locks only its own scene, so they run side by side.
	const context = await universeMentionContext(db, S.universe);
	await Promise.all(
		[S.A, S.B, S.C, S.D].map((sceneId) => rebuildSceneMentions(db, sceneId, context))
	);
}

// Uploads land here; the bucket has no part in the locks.
const memoryStore: AssetObjectStore = {
	async put() {},
	async upload() {},
	async get(key) {
		throw new ObjectNotFoundError(key);
	},
	async remove() {}
};
const assetConfig: AssetConfig = {
	endpoint: undefined,
	region: 'auto',
	bucket: 'test',
	prefix: 'codex-assets',
	accessKeyId: 'id',
	secretAccessKey: 'secret'
};

// prepare runs after the seed and before anything is held: what the operation
// needs to exist first (a saved draft, a suggestion to accept).
type Op = {
	name: string;
	prepare?: () => Promise<void>;
	run: (db: Database) => Promise<unknown>;
};

async function seedFor(...ops: Op[]) {
	await seed();
	for (const op of ops) await op.prepare?.();
}

// What the prepare steps left for their operation.
const made = {
	sceneDraftId: '',
	draftId: '',
	suggestionId: '',
	acceptedId: '',
	revisionId: '',
	tagId: '',
	replacements: [] as SceneReplacement[]
};

async function saveDraftOfStory() {
	const draft = ok(await saveDraft(db, S.user, S.story, { label: 'First', note: '' })) as {
		id: string;
	};
	made.draftId = draft.id;
}

// An accepted edit on scene D with two follow-ups still waiting, under fixed
// ids so the holders can lock them: one follow-up's id sorts before the
// edit's, one after, and table-scan order (follow-ups first) differs from id
// order. Safe to call twice in one scenario.
async function seedPassEdits() {
	const [existing] = await db
		.select({ id: reviewSuggestions.id })
		.from(reviewSuggestions)
		.where(eq(reviewSuggestions.id, S.passEdit));
	if (existing) return;
	const [scene] = await db.select().from(scenes).where(eq(scenes.id, S.D));
	const [base, applied] = await db
		.insert(revisions)
		.values([
			{
				entityType: 'scene',
				entityId: S.D,
				bodyMd: scene.bodyMd.replace('walks', 'ambles')
			},
			{ entityType: 'scene', entityId: S.D, bodyMd: scene.bodyMd, reason: 'suggestion' }
		])
		.returning({ id: revisions.id });
	const [note] = await db
		.insert(reviewThreads)
		.values({ id: S.passNote, storyId: S.story, sceneId: S.D })
		.returning({ id: reviewThreads.id });
	const followUp = (key: Key, word: string) => {
		const start = scene.bodyMd.indexOf(word);
		return {
			id: S[key],
			storyId: S.story,
			sceneId: S.D,
			assistant: true,
			baseRevisionId: applied.id,
			rangeStart: start,
			rangeEnd: start + word.length,
			replacement: word.toUpperCase(),
			patternThreadId: note.id,
			followsSuggestionId: S.passEdit
		};
	};
	await db.insert(reviewSuggestions).values([
		followUp('followUpB', 'goes'),
		followUp('followUpA', 'on'),
		{
			id: S.passEdit,
			storyId: S.story,
			sceneId: S.D,
			assistant: true,
			baseRevisionId: base.id,
			rangeStart: 'Aldric '.length,
			rangeEnd: 'Aldric ambles'.length,
			replacement: 'walks',
			status: 'accepted',
			decidedByUserId: S.user,
			decidedAt: new Date(),
			appliedRevisionId: applied.id,
			appliedStart: 'Aldric '.length
		}
	]);
}

const WORD = { matchCase: true, wholeWord: true };

const ok = (result: unknown) => {
	if (result === false || result === null) throw new Error('refused');
	if (typeof result === 'object' && result && 'ok' in result && result.ok === false)
		throw new Error(`refused: ${JSON.stringify(result)}`);
	return result;
};

// A scene draft the Assistant wrote, ready to keep. Fill needs its scene empty.
async function stageSceneDraft(sceneId: string, emptyScene: boolean) {
	if (emptyScene) {
		await db.update(scenes).set({ bodyMd: '', wordCount: 0 }).where(eq(scenes.id, sceneId));
		await rebuildSceneMentions(db, sceneId);
	}
	const [row] = await db
		.insert(assistantDrafts)
		.values({
			userId: S.user,
			storyId: S.story,
			sceneId,
			brief: 'b',
			targetWords: 500,
			textMd: 'Aldric came back.',
			status: 'ready'
		})
		.returning({ id: assistantDrafts.id });
	return row.id;
}

const BOOK_ARC_REQUEST: ArcRequest = {
	messages: [],
	input: 'fingerprint',
	storyIds: [],
	staleSummaryStories: []
};

const OPS: Op[] = [
	{
		name: 'fill a scene from its draft',
		prepare: async () => {
			made.sceneDraftId = await stageSceneDraft(S.D, true);
		},
		run: async (db) => ok(await fillSceneFromDraft(db, S.user, made.sceneDraftId))
	},
	{
		name: 'add a draft as a new scene',
		prepare: async () => {
			made.sceneDraftId = await stageSceneDraft(S.B, false);
		},
		run: async (db) => ok(await addDraftAsScene(db, S.user, made.sceneDraftId))
	},
	{
		name: 'save scene text',
		run: async (db) =>
			ok(
				await saveSceneBody(db, S.A, {
					title: null,
					bodyMd: 'Aldric runs out.',
					anchors: null,
					baseHashes: null,
					overwrite: false
				})
			)
	},
	{
		name: 'save scene title',
		run: async (db) =>
			ok(
				await saveSceneBody(db, S.A, {
					title: 'Renamed',
					bodyMd: `Aldric walks in. ${NAMES.A} goes on.`,
					anchors: null,
					baseHashes: null,
					overwrite: false
				})
			)
	},
	{ name: 'rebuild mentions', run: async (db) => ok(await rebuildSceneMentions(db, S.B)) },
	{
		name: 'set scene status',
		run: async (db) => ok(await setSceneStatus(db, S.user, S.A, 'final'))
	},
	{ name: 'trash scene', run: async (db) => ok(await trashScene(db, S.user, S.C)) },
	{ name: 'restore scene', run: async (db) => ok(await restoreScene(db, S.user, S.T)) },
	{ name: 'trash scene A', run: async (db) => ok(await trashScene(db, S.user, S.A)) },
	{ name: 'split scene', run: async (db) => ok(await splitScene(db, S.user, S.A, 6)) },
	{ name: 'split scene C', run: async (db) => ok(await splitScene(db, S.user, S.C, 6)) },
	{ name: 'duplicate scene', run: async (db) => ok(await duplicateScene(db, S.user, S.B)) },
	{ name: 'duplicate scene D', run: async (db) => ok(await duplicateScene(db, S.user, S.D)) },
	{
		name: 'merge scenes',
		run: async (db) => ok(await mergeScenes(db, S.user, S.story, [S.B, S.C]))
	},
	{
		name: 'merge scenes A and D',
		run: async (db) => ok(await mergeScenes(db, S.user, S.story, [S.A, S.D]))
	},
	{
		name: 'reorder scenes',
		run: async (db) =>
			ok(
				await applySceneOrder(db, S.story, {
					chapters: [
						{ id: S.ch1, sceneIds: [S.D, S.A] },
						{ id: S.ch2, sceneIds: [S.C, S.B] }
					],
					orphanSceneIds: []
				})
			)
	},
	{ name: 'create scene', run: async (db) => ok(await createScene(db, S.user, S.story, S.ch1)) },
	{
		name: 'create scene in chapter 2',
		run: async (db) => ok(await createScene(db, S.user, S.story, S.ch2))
	},
	{ name: 'create chapter', run: async (db) => ok(await createChapter(db, S.user, S.story)) },
	{ name: 'rename chapter', run: async (db) => ok(await renameChapter(db, S.user, S.ch1, 'Uno')) },
	{ name: 'move chapter', run: async (db) => ok(await moveChapter(db, S.user, S.ch2, 'up')) },
	{ name: 'delete chapter', run: async (db) => ok(await deleteChapter(db, S.user, S.ch2)) },
	{ name: 'delete chapter 1', run: async (db) => ok(await deleteChapter(db, S.user, S.ch1)) },
	{
		name: 'rename story',
		run: async (db) =>
			await saveStoryDetails(
				db,
				S.user,
				{ id: S.story },
				{
					title: 'Other Turns',
					author: null,
					brief: null,
					descriptionMd: null,
					styleNotes: null,
					coverColor: null
				}
			)
	},
	{
		name: 'mute story for the Assistant',
		run: async (db) => await saveStoryLlmOverride(db, S.story, { enabled: false })
	},
	{
		name: 'save the Assistant settings',
		run: async (db) =>
			ok(
				await saveAccountSettings(db, S.user, {
					enabled: true,
					models: { coauthor: 'm' },
					webSearch: true
				})
			)
	},
	{
		name: 'add a connection and use it',
		run: async (db) =>
			ok(
				await createProfile(db, S.user, {
					type: 'assistant',
					name: 'Second',
					provider: 'custom',
					endpoint: 'https://1.1.1.1/v1',
					use: true
				})
			)
	},
	{
		name: 'rename the connection',
		run: async (db) => ok(await updateProfile(db, S.user, S.profile, { name: 'Renamed' }))
	},
	{
		name: 'stop using the connection',
		run: async (db) => ok(await setUseProfile(db, S.user, 'assistant', null))
	},
	{
		name: 'delete the connection in use',
		run: async (db) => ok(await deleteProfile(db, S.user, S.profile, null))
	},
	{
		name: 'delete the connection in use for the spare one',
		run: async (db) => ok(await deleteProfile(db, S.user, S.profile, S.spareProfile))
	},
	{
		name: 'duplicate the connection on another base URL',
		run: async (db) =>
			ok(
				await duplicateProfile(db, S.user, S.profile, {
					name: 'Copy',
					endpoint: 'https://1.1.1.2/v1'
				})
			)
	},
	{
		name: 'move the Voice connection to another base URL',
		run: async (db) =>
			ok(await updateProfile(db, S.user, S.voiceProfile, { endpoint: 'https://1.1.1.3/v1' }))
	},
	{
		name: 'rename universe',
		run: async (db) =>
			await saveUniverseDetails(
				db,
				S.user,
				{ id: S.universe },
				{ name: 'Other Lockland', descriptionMd: null, establishedSetting: false }
			)
	},
	{
		name: 'create series',
		run: async (db) =>
			ok(await createSeries(db, S.user, S.universe, { title: 'More', descriptionMd: null }))
	},
	{
		name: 'rename series',
		run: async (db) =>
			ok(await updateSeries(db, S.user, S.saga, { title: 'Saga II', descriptionMd: null }))
	},
	{ name: 'delete series', run: async (db) => ok(await deleteSeries(db, S.user, S.saga)) },
	{
		// Rewriting the story's series (an indexed column, so a new row version
		// with a new index entry) puts it after Book Two in any scan of the
		// series, which then meets its books out of id order.
		name: 'delete series after its first book was rewritten',
		prepare: async () => {
			for (const seriesId of [S.sequel, S.saga]) {
				await db.update(stories).set({ seriesId }).where(eq(stories.id, S.story));
			}
		},
		run: async (db) => ok(await deleteSeries(db, S.user, S.saga))
	},
	{
		// Moves the writers' limits on a warning to its new slug, locking the
		// stories that have one in id order.
		name: 'rename a warning the books have a limit on',
		prepare: async () => {
			const slug = `lock-warning-${scenario}`;
			const [tag] = await db
				.insert(tags)
				.values({ kind: 'warning', name: slug, slug })
				.returning({ id: tags.id });
			made.tagId = tag.id;
			for (const id of [S.story, S.book2]) {
				await db
					.update(stories)
					.set({ assistantPreferences: { [warningKey(slug)]: 'avoid' } })
					.where(eq(stories.id, id));
			}
		},
		run: async (db) =>
			ok(await renameTag(db, 'warning', made.tagId, `Lock warning ${scenario} renamed`))
	},
	{
		name: 'move story to another series',
		run: async (db) => ok(await setStorySeries(db, S.user, S.story, S.sequel, { from: S.saga }))
	},
	{
		name: 'take story out of its series',
		run: async (db) => ok(await setStorySeries(db, S.user, S.story, null))
	},
	{
		name: 'reorder series',
		run: async (db) => ok(await reorderSeries(db, S.user, S.saga, [S.book2, S.story]))
	},
	{ name: 'trash story', run: async (db) => ok(await trashStory(db, S.user, S.story)) },
	{
		name: 'restore story',
		prepare: async () => {
			await trashStory(db, S.user, S.story);
		},
		run: async (db) => ok(await restoreStory(db, S.user, S.story))
	},
	{
		name: 'purge story',
		prepare: async () => {
			await trashStory(db, S.user, S.story);
		},
		run: async (db) => ok(await purgeStory(db, S.story))
	},
	{
		name: 'purge story on schedule',
		prepare: async () => {
			await trashStory(db, S.user, S.story);
			await db
				.update(stories)
				.set({ deletedAt: new Date(Date.now() - (STORY_TRASH_DAYS + 1) * 86_400_000) })
				.where(eq(stories.id, S.story));
		},
		run: async (db) => ok(await purgeStory(db, S.story, { dueAfterDays: STORY_TRASH_DAYS }))
	},
	{ name: 'sweep unused images', run: async (db) => await sweepUnusedAssets(db) },
	{ name: 'delete an image', run: async (db) => ok(await deleteAsset(db, S.user, S.image)) },
	{
		name: 'replace the avatar',
		prepare: async () => {
			await db.update(users).set({ avatarAssetId: S.image }).where(eq(users.id, S.user));
		},
		run: async (db) =>
			ok(
				await setUserAvatar(db, memoryStore, assetConfig, S.user, {
					filename: 'avatar.png',
					contentType: 'image/png',
					bytes: Buffer.from('89504e470d0a1a0a', 'hex')
				})
			)
	},
	{
		name: 'clear the avatar',
		prepare: async () => {
			await db.update(users).set({ avatarAssetId: S.image }).where(eq(users.id, S.user));
		},
		run: async (db) => await clearUserAvatar(db, S.user)
	},
	{ name: 'recount storage', run: async (db) => await recountStorageUsed(db, S.user) },
	{
		name: 'set the story cover',
		run: async (db) => await replaceCover(db, S.story, S.image)
	},
	{
		name: 'upload a story cover',
		prepare: async () => {
			await db.update(stories).set({ coverAssetId: S.image }).where(eq(stories.id, S.story));
		},
		run: async (db) =>
			ok(
				await setStoryCover(
					db,
					memoryStore,
					assetConfig,
					S.user,
					{ id: S.story, universeId: S.universe },
					{
						filename: 'cover.png',
						contentType: 'image/png',
						bytes: Buffer.from('89504e470d0a1a0a', 'hex')
					}
				)
			)
	},
	{
		name: 'publish the story',
		prepare: async () => {
			await db
				.update(scenes)
				.set({ bodyMd: `Aldric walks in. ![map](/assets/${S.image})` })
				.where(eq(scenes.id, S.A));
		},
		run: async (db) => ok(await publishStory(db, S.user, S.story))
	},
	{
		name: 'replace a badge image',
		prepare: async () => {
			await db.update(characters).set({ badgeAssetId: S.image }).where(eq(characters.id, S.aldric));
		},
		run: async (db) =>
			ok(
				await setEntityBadgeImage(db, memoryStore, assetConfig, S.user, S.aldric, {
					filename: 'badge.png',
					contentType: 'image/png',
					bytes: Buffer.from('89504e470d0a1a0a', 'hex')
				})
			)
	},
	{
		name: 'delete trashed scene for good',
		run: async (db) => ok(await destroyScene(db, S.user, S.T))
	},
	{
		name: 'find and replace prose',
		run: async (db) => await replaceProse(db, S.universe, 'walks', 'strides')
	},
	{
		name: 'find and replace in a story',
		prepare: async () => {
			const found = await findInStory(db, { storyId: S.story, chapterId: null }, 'walks', WORD);
			made.replacements = found.scenes.map((scene) => ({
				sceneId: scene.sceneId,
				baseHash: scene.baseHash,
				starts: scene.matches.map((match) => match.start)
			}));
		},
		run: async (db) =>
			await replaceInStory(
				db,
				{ storyId: S.story, chapterId: null },
				{ find: 'walks', replace: 'strides', options: WORD, scenes: made.replacements }
			)
	},
	{
		name: 'restore scene revision',
		prepare: async () => {
			await recordRevision(db, 'scene', S.B, 'Aldric walked in, once.', 'checkpoint');
			const [row] = await db
				.select({ id: revisions.id })
				.from(revisions)
				.where(eq(revisions.entityId, S.B));
			made.revisionId = row.id;
		},
		run: async (db) => ok(await restoreRevision(db, S.user, made.revisionId, 'scene', S.B))
	},
	{
		// Pins a base revision under scene B's revision lock.
		name: 'suggest a change to scene B',
		run: async (db) =>
			ok(
				await createSuggestion(db, {
					storyId: S.story,
					sceneId: S.B,
					author: { userId: S.user },
					range: { start: 0, end: 'Aldric'.length },
					replacement: 'He'
				})
			)
	},
	{
		name: 'accept review suggestion',
		prepare: async () => {
			const created = ok(
				await createSuggestion(db, {
					storyId: S.story,
					sceneId: S.C,
					author: { userId: S.user },
					range: { start: 0, end: 'Aldric'.length },
					replacement: 'He'
				})
			) as { suggestionId: string };
			made.suggestionId = created.suggestionId;
		},
		run: async (db) => ok(await decideSuggestion(db, S.user, S.story, made.suggestionId, true))
	},
	{
		name: 'put back an accepted suggestion',
		prepare: async () => {
			const start = 'Aldric '.length;
			const created = ok(
				await createSuggestion(db, {
					storyId: S.story,
					sceneId: S.C,
					author: { userId: S.user },
					range: { start, end: start + 'walks'.length },
					replacement: 'strides'
				})
			) as { suggestionId: string };
			ok(await decideSuggestion(db, S.user, S.story, created.suggestionId, true));
			made.acceptedId = created.suggestionId;
		},
		run: async (db) =>
			ok(
				await reviseAcceptedSuggestion(db, S.user, S.story, made.acceptedId, {
					undo: true
				})
			)
	},
	{
		// Locks the edit and the follow-ups it withdraws.
		name: 'put back an accepted pass edit with follow-ups',
		prepare: seedPassEdits,
		run: async (db) =>
			ok(await reviseAcceptedSuggestion(db, S.user, S.story, S.passEdit, { undo: true }))
	},
	{
		// Locks the follow-up and the edit it follows.
		name: 'reopen a turned-down follow-up',
		prepare: async () => {
			await seedPassEdits();
			await db
				.update(reviewSuggestions)
				.set({ status: 'rejected', decidedByUserId: S.user, decidedAt: new Date() })
				.where(eq(reviewSuggestions.id, S.followUpB));
		},
		run: async (db) => ok(await reopenRejectedSuggestion(db, S.user, S.story, S.followUpB))
	},
	{
		// A re-read of the pass edit staging its follow-up on the pattern note:
		// locks the edit before the note thread, as clearing the notes does.
		name: 'stage a follow-up',
		prepare: async () => {
			await seedPassEdits();
			await db
				.update(reviewSuggestions)
				.set({ status: 'rejected', withdrawnAt: new Date() })
				.where(inArray(reviewSuggestions.id, [S.followUpA, S.followUpB]));
		},
		run: async (db) =>
			ok(
				await createSuggestion(db, {
					storyId: S.story,
					sceneId: S.D,
					author: { assistant: true },
					range: { start: 0, end: 'Aldric'.length },
					replacement: 'He',
					patternThreadId: S.passNote,
					followsSuggestionId: S.passEdit
				})
			)
	},
	{
		// Creates the edit's discussion thread (its foreign key locks the
		// edit), then locks the thread to add the comment.
		name: 'discuss a pass edit',
		prepare: seedPassEdits,
		run: async (db) => {
			const thread = ok(
				await ensureSuggestionThread(db, {
					body: 'A reply.',
					storyId: S.story,
					suggestionId: S.followUpA
				})
			) as { threadId: string };
			return ok(
				await addComment(db, {
					storyId: S.story,
					threadId: thread.threadId,
					author: { userId: S.user },
					body: 'Not this one.'
				})
			);
		}
	},
	{
		name: 'clear review notes',
		prepare: seedPassEdits,
		run: async (db) => clearReviews(db, S.story, 'all', '9999-01-01T00:00:00Z')
	},
	{
		name: 'restore scene from draft',
		prepare: saveDraftOfStory,
		run: async (db) => ok(await restoreDraftScene(db, S.story, made.draftId, S.A))
	},
	{
		name: 'add back trashed scene from draft',
		prepare: async () => {
			await db.update(scenes).set({ deletedAt: null }).where(eq(scenes.id, S.T));
			await saveDraftOfStory();
			await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, S.T));
		},
		run: async (db) => ok(await restoreDraftScene(db, S.story, made.draftId, S.T))
	},
	{
		name: 'new story from draft',
		prepare: saveDraftOfStory,
		run: async (db) => {
			const [story] = await db.select().from(stories).where(eq(stories.id, S.story));
			return ok(await newStoryFromDraft(db, S.user, story, made.draftId, 'Copy'));
		}
	},
	{
		name: 'purge universe',
		prepare: async () => {
			await trashUniverse(db, S.user, S.universe);
		},
		run: async (db) => ok(await purgeUniverse(db, S.universe))
	},
	{
		// With no images there is no image owner to lock first; the account row
		// must still come before the universe row.
		name: 'purge universe with no images',
		prepare: async () => {
			await db.delete(assets).where(eq(assets.id, S.image));
			await trashUniverse(db, S.user, S.universe);
		},
		run: async (db) => ok(await purgeUniverse(db, S.universe))
	},
	{
		name: 'purge universe on schedule',
		prepare: async () => {
			await trashUniverse(db, S.user, S.universe);
			await db
				.update(universes)
				.set({ deletedAt: new Date(Date.now() - (UNIVERSE_TRASH_DAYS + 1) * 86_400_000) })
				.where(eq(universes.id, S.universe));
		},
		run: async (db) =>
			ok(await purgeUniverse(db, S.universe, { dueAfterDays: UNIVERSE_TRASH_DAYS }))
	},
	{
		name: 'delete the account',
		run: async (db) => await purgeAccount(db, S.user, null)
	},
	{
		name: 'create universe',
		run: async (db) => await createUniverse(db, S.user, 'Second Lockland')
	},
	{
		name: 'import a story',
		run: async (db) =>
			await runImport(
				db,
				{ id: S.universe, ownerId: S.user },
				{
					story: { title: 'Imported', author: null, brief: null, descriptionMd: '' },
					chapters: [],
					unfiled: [{ title: null, status: null, bodyMd: 'Aldric came by boat.' }],
					notes: [],
					assets: [],
					problems: []
				}
			)
	},
	{
		name: 'import a story with images',
		run: async (db) =>
			await runImport(
				db,
				{ id: S.universe, ownerId: S.user },
				{
					story: { title: 'Pictured', author: null, brief: null, descriptionMd: '' },
					chapters: [],
					unfiled: [{ title: null, status: null, bodyMd: 'A map: ![map](assets/map.png)' }],
					notes: [],
					assets: [
						{
							id: 'map',
							path: 'map.png',
							bytes: new Uint8Array(Buffer.from('89504e470d0a1a0a', 'hex'))
						}
					],
					problems: []
				}
			)
	},
	{
		name: 'upload an image',
		run: async (db) =>
			ok(
				await createAsset(db, memoryStore, assetConfig, S.user, {
					universeId: S.universe,
					kind: 'inline',
					filename: 'upload.png',
					contentType: 'image/png',
					bytes: Buffer.from('89504e470d0a1a0a', 'hex')
				})
			)
	},
	{
		name: 'restore universe',
		prepare: async () => {
			await trashUniverse(db, S.user, S.universe);
		},
		run: async (db) => ok(await restoreUniverse(db, S.user, S.universe))
	},
	{
		// The seeded universe stands in for a trashed standalone-stories
		// universe, which a new standalone story brings back.
		name: 'new standalone story',
		prepare: async () => {
			await db
				.update(universes)
				.set({ standalone: true, deletedAt: new Date() })
				.where(eq(universes.id, S.universe));
		},
		run: async (db) => {
			const universe = await standaloneUniverse(db, S.user);
			return ok(await createStoryInUniverse(db, S.user, universe.id, 'Loose'));
		}
	},
	{
		name: 'save place with a first story note',
		run: async (db) =>
			ok(
				await saveEntity(db, 'place', S.quay, S.user, {
					name: 'Quay',
					tags: [],
					summaryMd: null,
					bodyMd: 'Aldric keeps a boat here.',
					storyId: S.story,
					storyNotesMd: 'Low tide.'
				})
			)
	},
	{
		name: 'save lore entry',
		run: async (db) =>
			ok(
				await saveEntity(db, 'lore', S.toll, S.user, {
					name: 'Toll',
					tags: [],
					summaryMd: null,
					bodyMd: 'Aldric pays it.',
					categoryId: S.category
				})
			)
	},
	{
		// The arc job's per-book arc insert: it locks the story and the
		// character, which a universe or account purge deletes.
		name: 'write a per-book arc',
		run: async (db) => await storeBookArc(db, S.aldric, S.story, 'Arc.', BOOK_ARC_REQUEST)
	},
	{
		name: 'save character with a first story note',
		run: async (db) =>
			ok(
				await saveEntity(db, 'character', S.aldric, S.user, {
					name: 'Aldric',
					tags: ['Al'],
					summaryMd: null,
					bodyMd: '',
					storyId: S.story,
					storyNotesMd: 'Limps.'
				})
			)
	}
];

// Postgres row lock modes, weakest first, and which pairs conflict.
type Mode = 'key share' | 'share' | 'no key update' | 'update';
const MODES: Mode[] = ['key share', 'share', 'no key update', 'update'];
function conflicts(a: Mode, b: Mode): boolean {
	const [lo, hi] = [MODES.indexOf(a), MODES.indexOf(b)].sort();
	// key share only conflicts with update; share conflicts with the two
	// update modes; the update modes conflict with each other.
	if (lo === 0) return hi === 3;
	if (lo === 1) return hi >= 2;
	return true;
}

// The heavyweight tuple lock a waiter takes, by the row lock mode it wants.
const TUPLE_LOCK_MODE: Record<string, Mode> = {
	AccessShareLock: 'key share',
	RowShareLock: 'share',
	ExclusiveLock: 'no key update',
	AccessExclusiveLock: 'update'
};

// One stop of an operation: the row it waits for and every row it holds.
type Stop = { op: string; want: string; wantMode: Mode; held: Map<string, Mode> };

// The strongest lock another transaction holds on a row, found by trying each
// mode without waiting, strongest-conflicting first.
async function heldMode(probe: pg.PoolClient, table: string, rowId: string): Promise<Mode | null> {
	const tries: [string, Mode][] = [
		['key share', 'update'],
		['share', 'no key update'],
		['no key update', 'share'],
		['update', 'key share']
	];
	// NOWAIT does not cover following a row's update chain: a key share probe
	// waits there when the newer version was deleted, key-updated or locked for
	// update, all of which conflict with key share, so a timeout means update.
	await probe.query(`set lock_timeout = '500ms'`);
	try {
		for (const [lock, held] of tries) {
			try {
				await probe.query(`select 1 from ${table} where id = $1 for ${lock} nowait`, [rowId]);
			} catch (error) {
				if ((error as { code?: string }).code !== '55P03') throw error;
				if (/lock timeout/.test((error as Error).message)) return 'update';
				return held;
			}
		}
		return null;
	} finally {
		await probe.query('reset lock_timeout');
	}
}

// The advisory locks a backend holds, by name. One it holds that is not in
// ADVISORY is named by its key, so it still counts as held.
async function heldAdvisory(probe: pg.PoolClient, pid: number): Promise<string[]> {
	const { rows } = await probe.query<{ key: string }>(
		`select ((classid::bigint << 32) | objid::bigint)::text as key from pg_locks
		 where pid = $1 and locktype = 'advisory' and granted`,
		[pid]
	);
	if (rows.length === 0) return [];
	const names = new Map<string, string>();
	for (const lock of ADVISORY) {
		const hashed = await probe.query<{ key: string }>('select hashtext($1)::bigint::text as key', [
			lock.advisory()
		]);
		names.set(hashed.rows[0].key, lock.name);
	}
	return rows.map((row) => names.get(row.key) ?? `advisory lock ${row.key}`);
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 10));

// Runs the operation while a holder has the row locked. When the operation
// stops on that row, `meanwhile` runs before the holder lets go. Resolves with
// whether it stopped and what it threw.
async function pausedAt(
	op: Op,
	target: Target,
	meanwhile: (probe: pg.PoolClient, waiter: number) => Promise<void>
): Promise<{ stopped: boolean; failure: unknown }> {
	const holder = await pool.connect();
	const probe = await pool.connect();
	try {
		await holder.query('begin');
		if ('advisory' in target)
			await holder.query('select pg_advisory_xact_lock(hashtext($1))', [target.advisory()]);
		else
			await holder.query(`select 1 from ${target.table} where id = $1 for update`, [S[target.key]]);
		const holderPid = (await holder.query('select pg_backend_pid() as pid')).rows[0].pid;
		let settled = false;
		let failure: unknown = null;
		const running = op
			.run(opDb)
			.catch((error) => (failure = error))
			.finally(() => (settled = true));

		let waiter: number | null = null;
		for (let i = 0; i < 250 && !settled && waiter === null; i++) {
			const { rows } = await probe.query(
				`select pid from pg_stat_activity
				 where datname = current_database() and $1 = any(pg_blocking_pids(pid))`,
				[holderPid]
			);
			if (rows.length > 0) waiter = rows[0].pid;
			else await pause();
		}
		try {
			if (waiter !== null) await meanwhile(probe, waiter);
		} finally {
			await holder.query('rollback');
			await running;
		}
		return { stopped: waiter !== null, failure };
	} finally {
		holder.release();
		probe.release();
	}
}

async function stopsFor(op: Op): Promise<{ stops: Stop[]; failures: string[] }> {
	const stops: Stop[] = [];
	const failures: string[] = [];
	for (const target of TARGETS) {
		await seedFor(op);
		const { failure } = await pausedAt(op, target, async (probe, waiter) => {
			const { rows: tuple } = await probe.query(
				`select mode from pg_locks where pid = $1 and locktype = 'tuple'`,
				[waiter]
			);
			// An advisory lock is exclusive. For a row, no tuple lock means the
			// operation waits behind the holder's transaction id outright, which
			// only an update-mode request does.
			const wantMode =
				'advisory' in target || tuple.length === 0 ? 'update' : TUPLE_LOCK_MODE[tuple[0].mode];
			const held = new Map<string, Mode>();
			for (const other of ROWS) {
				if ('key' in target && other.key === target.key) continue;
				const mode = await heldMode(probe, other.table, S[other.key]);
				if (mode) held.set(NAMES[other.key], mode);
			}
			for (const name of await heldAdvisory(probe, waiter)) held.set(name, 'update');
			stops.push({ op: op.name, want: target.name, wantMode, held });
		});
		if (failure) failures.push(`${op.name} (holding ${target.name}): ${failure}`);
	}
	return { stops, failures };
}

const describeHeld = (held: Map<string, Mode>) =>
	[...held].map(([row, mode]) => `${row} (${mode})`).join(', ');

// Two stops deadlock when each waits for a row the other holds, in modes that
// conflict, and nothing they both hold keeps them from being there at once.
function deadlocks(stops: Stop[]): string[] {
	const found = new Set<string>();
	for (const one of stops)
		for (const two of stops) {
			const blocks = (a: Stop, b: Stop) => {
				const mode = b.held.get(a.want);
				return mode !== undefined && conflicts(a.wantMode, mode);
			};
			if (!blocks(one, two) || !blocks(two, one)) continue;
			const together = [...one.held].every(([row, mode]) => {
				const other = two.held.get(row);
				return other === undefined || !conflicts(mode, other);
			});
			if (!together) continue;
			const pair = [one, two]
				.map(
					(stop) =>
						`${stop.op} holds ${describeHeld(stop.held)} and waits for ${stop.want} (${stop.wantMode})`
				)
				.sort();
			found.add(pair.join('; '));
		}
	return [...found].sort();
}

// What a database error says, or null for a refusal (an operation that found
// its scene gone, say), which is a fine outcome of a race.
function databaseError(error: unknown): string | null {
	if (!error) return null;
	const code =
		(error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
	return code ? `${code} ${(error as { cause?: Error }).cause?.message ?? error}` : null;
}

// Positions that two live scenes, two chapters, or two stories of a series share.
async function sharedPositions(): Promise<string[]> {
	const { rows } = await pool.query(
		`select 'scene' as kind, global_position::text as at from scenes
		 where story_id = $1 and deleted_at is null group by global_position having count(*) > 1
		 union all
		 select 'scene in chapter', chapter_id || ' ' || position_in_chapter from scenes
		 where story_id = $1 and deleted_at is null and chapter_id is not null
		 group by chapter_id, position_in_chapter having count(*) > 1
		 union all
		 select 'chapter', position::text from chapters
		 where story_id = $1 group by position having count(*) > 1
		 union all
		 select 'story in series', series_id || ' ' || position_in_series from stories
		 where universe_id = $2 and series_id is not null
		 group by series_id, position_in_series having count(*) > 1`,
		[S.story, S.universe]
	);
	return rows.map((row) => `${row.kind} position ${row.at}`);
}

// Pauses one operation at a stop, runs another to its end (or until it waits
// too), then lets the first go on. Both must finish without a database error,
// and no two scenes or chapters may end up sharing a position.
async function race(first: Op, stop: Stop, second: Op): Promise<string[]> {
	await seedFor(first, second);
	const row = TARGETS.find((target) => target.name === stop.want)!;
	let secondFailure: unknown = null;
	let secondRun: Promise<unknown> = Promise.resolve();
	const { stopped, failure } = await pausedAt(first, row, async (probe) => {
		let settled = false;
		secondRun = second
			.run(opDb)
			.catch((error) => (secondFailure = error))
			.finally(() => (settled = true));
		for (let i = 0; i < 50 && !settled; i++) {
			const { rows } = await probe.query(
				`select count(*)::int as n from pg_stat_activity
				 where datname = current_database() and wait_event_type = 'Lock'`
			);
			if (rows[0].n > 1) break;
			await pause();
		}
	});
	await secondRun;
	if (!stopped) return [];
	const label = `${second.name} while ${first.name} waits for ${stop.want}`;
	const problems = [
		databaseError(failure) && `${label}: ${first.name} failed: ${databaseError(failure)}`,
		databaseError(secondFailure) &&
			`${label}: ${second.name} failed: ${databaseError(secondFailure)}`,
		...(await sharedPositions()).map((shared) => `${label}: ${shared} is shared`)
	];
	return problems.filter((problem): problem is string => Boolean(problem));
}

let stopsCache: Stop[] | null = null;
async function allStops(): Promise<{ stops: Stop[]; failures: string[] }> {
	const stops: Stop[] = [];
	const failures: string[] = [];
	for (const op of OPS) {
		const result = await stopsFor(op);
		stops.push(...result.stops);
		failures.push(...result.failures);
	}
	stopsCache = stops;
	return { stops, failures };
}

// The operations that add, move or remove scenes, chapters and series
// members, raced against every stop of every operation.
const RACERS = [
	'restore scene',
	'trash scene',
	'split scene C',
	'duplicate scene',
	'merge scenes',
	'reorder scenes',
	'create scene in chapter 2',
	'create chapter',
	'move chapter',
	'delete chapter',
	'move story to another series',
	'reorder series'
];

describe('lock order', () => {
	it('every operation succeeds on the seeded story', async () => {
		for (const op of OPS) {
			await seedFor(op);
			await op.run(opDb).catch((error) => {
				throw new Error(`${op.name}: ${error}`);
			});
		}
	}, 60_000);

	it('no two operations take the same rows in opposite orders', async () => {
		const { stops, failures } = await allStops();
		expect(failures).toEqual([]);
		expect(deadlocks(stops)).toEqual([]);
	}, 600_000);

	it('an operation run while another waits leaves both done and positions distinct', async () => {
		const stops = stopsCache ?? (await allStops()).stops;
		const problems: string[] = [];
		const t = Date.now();
		// Stops of one operation that hold the same rows are the same point in
		// its work for this purpose; one of each is enough. A purge only runs on
		// a trashed story or universe, which every racer refuses, and an account
		// is deleted only once it is signed out everywhere, so no purge is raced.
		const unraced = new Set([
			'purge story',
			'purge story on schedule',
			'purge universe',
			'purge universe on schedule',
			'delete the account'
		]);
		const seen = new Set<string>();
		const points = stops.filter((stop) => {
			const at = `${stop.op}: ${[...stop.held.keys()].sort().join()}`;
			if (unraced.has(stop.op) || seen.has(at)) return false;
			seen.add(at);
			return true;
		});
		for (const stop of points) {
			const first = OPS.find((op) => op.name === stop.op)!;
			for (const name of RACERS) {
				const second = OPS.find((op) => op.name === name)!;
				problems.push(...(await race(first, stop, second)));
			}
		}
		process.stderr.write(`races ${points.length * RACERS.length} in ${Date.now() - t}ms\n`);
		expect(problems).toEqual([]);
	}, 900_000);
});

// Scene rows that are not there when a change starts waiting: a story with no
// scenes yet, and a scene another change adds while this one waits. The
// seeded races never insert while another operation waits, so these run on
// their own.
describe('lock order around scenes being added', () => {
	async function emptyStory() {
		await seed();
		await db.delete(scenes).where(eq(scenes.storyId, S.story));
	}

	// Runs `first` in a transaction that stays open until `second` waits on it
	// (or finishes), then commits it and lets `second` finish.
	async function overlap(
		first: (tx: Database) => Promise<unknown>,
		second: () => Promise<unknown>
	): Promise<unknown> {
		const holder = await pool.connect();
		const probe = await pool.connect();
		try {
			const holderPid = (await holder.query('select pg_backend_pid() as pid')).rows[0].pid;
			let secondFailure: unknown = null;
			let secondRun: Promise<unknown> = Promise.resolve();
			await drizzle(holder, { schema }).transaction(async (tx) => {
				await first(tx as unknown as Database);
				let settled = false;
				secondRun = second()
					.catch((error) => (secondFailure = error))
					.finally(() => (settled = true));
				for (let i = 0; i < 100 && !settled; i++) {
					const { rows } = await probe.query(
						`select 1 from pg_stat_activity
						 where datname = current_database() and $1 = any(pg_blocking_pids(pid))`,
						[holderPid]
					);
					if (rows.length > 0) break;
					await pause();
				}
			});
			await secondRun;
			return secondFailure;
		} finally {
			holder.release();
			probe.release();
		}
	}

	it('two scenes created at once get their own positions', async () => {
		await emptyStory();
		const failure = await overlap(
			(tx) => createScene(tx, S.user, S.story, S.ch1),
			() => createScene(opDb, S.user, S.story, S.ch1)
		);
		expect(failure).toBeNull();
		expect(await sharedPositions()).toEqual([]);
		const rows = await db.select({ id: scenes.id }).from(scenes).where(eq(scenes.storyId, S.story));
		expect(rows).toHaveLength(2);
	});

	it('a chapter deleted while a scene is created in it keeps the scene', async () => {
		await emptyStory();
		const failure = await overlap(
			(tx) => createScene(tx, S.user, S.story, S.ch1),
			() => deleteChapter(opDb, S.user, S.ch1)
		);
		expect(failure).toBeNull();
		const rows = await db
			.select({ chapterId: scenes.chapterId })
			.from(scenes)
			.where(eq(scenes.storyId, S.story));
		expect(rows).toEqual([{ chapterId: null }]);
	});

	// Otherwise a mention rebuild of the new scene, holding it while it waits
	// for the story, deadlocks with the waiter that now holds the story.
	it('a change that waited also locks the scene added meanwhile', async () => {
		await seed();
		let unlocked: string[] = [];
		const failure = await overlap(
			(tx) => duplicateScene(tx, S.user, S.B),
			() =>
				opDb.transaction(async (tx) => {
					await lockStoryScenes(tx, S.story);
					const { rows } = await pool.query(
						'select id from scenes where story_id = $1 for update skip locked',
						[S.story]
					);
					unlocked = rows.map((row) => row.id);
				})
		);
		expect(failure).toBeNull();
		expect(unlocked).toEqual([]);
	});

	// A scene delete or merge locks the scene and then, by cascade, its drafts.
	// Asking for a chapter draft must take them the same way round: its new
	// rows reference the scenes (a lock on each), and only after that does it
	// touch the failed drafts they replace.
	it('a chapter draft waiting on a scene holds none of the failed drafts it replaces', async () => {
		await seed();
		await saveAccountLlmConfig(db, S.user, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { coauthor: 'write-model' },
			toolCallBudget: 8
		});
		const [failed] = await db
			.insert(assistantDrafts)
			.values({
				userId: S.user,
				storyId: S.story,
				sceneId: S.A,
				brief: 'b',
				targetWords: 500,
				status: 'failed',
				note: 'The endpoint was down.'
			})
			.returning({ id: assistantDrafts.id });
		const holder = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select 1 from scenes where id = $1 for update', [S.A]);
			const holderPid = (await holder.query('select pg_backend_pid() as pid')).rows[0].pid;
			const asking = requestChapterDraft(
				opDb,
				{
					userId: S.user,
					storyId: S.story,
					chapterId: S.ch1,
					brief: 'What happens.',
					targetWords: 500,
					pov: null,
					scenes: [{ sceneId: S.A, brief: 'x' }]
				},
				{ queue: async (job) => job.jobId }
			);
			let waiting = false;
			for (let i = 0; i < 200 && !waiting; i++) {
				const { rows } = await pool.query(
					`select 1 from pg_stat_activity
					 where datname = current_database() and $1 = any(pg_blocking_pids(pid))`,
					[holderPid]
				);
				waiting = rows.length > 0;
				if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(waiting).toBe(true);
			// The failed draft's row is free while the request waits on the scene.
			const { rows: free } = await pool.query(
				'select id, status from assistant_drafts where id = $1 for update skip locked',
				[failed.id]
			);
			expect(free).toHaveLength(1);
			// And still failed: it is discarded only after the new rows are in.
			expect(free[0].status).toBe('failed');
			await holder.query('commit');
			expect(await asking).toMatchObject({ ok: true });
		} finally {
			await holder.query('rollback').catch(() => {});
			holder.release();
		}
		const [after] = await db
			.select({ status: assistantDrafts.status })
			.from(assistantDrafts)
			.where(eq(assistantDrafts.id, failed.id));
		expect(after.status).toBe('discarded');
	});

	// The purge reads the trash state under the row lock, so a restore that
	// committed while it waited leaves the work in place.
	it('a story restored while its purge waits is kept', async () => {
		await seed();
		await trashStory(db, S.user, S.story);
		let purged: unknown = null;
		const failure = await overlap(
			(tx) => restoreStory(tx, S.user, S.story),
			async () => (purged = await purgeStory(opDb, S.story))
		);
		expect(failure).toBeNull();
		expect(purged).toBe(false);
		expect(await db.select().from(scenes).where(eq(scenes.storyId, S.story))).toHaveLength(5);
	});

	it('a scene restored while its delete waits is kept', async () => {
		await seed();
		let destroyed: unknown = null;
		const failure = await overlap(
			(tx) => restoreScene(tx, S.user, S.T),
			async () => (destroyed = await destroyScene(opDb, S.user, S.T))
		);
		expect(failure).toBeNull();
		expect(destroyed).toBe(false);
		expect(await db.select().from(scenes).where(eq(scenes.id, S.T))).toHaveLength(1);
	});

	it('a universe restored while its purge waits is kept', async () => {
		await seed();
		await trashUniverse(db, S.user, S.universe);
		let purged: unknown = null;
		const failure = await overlap(
			(tx) => restoreUniverse(tx, S.user, S.universe),
			async () => (purged = await purgeUniverse(opDb, S.universe))
		);
		expect(failure).toBeNull();
		expect(purged).toBe(false);
		expect(await db.select().from(stories).where(eq(stories.id, S.story))).toHaveLength(1);
		expect(await db.select().from(assets).where(eq(assets.id, S.image))).toHaveLength(1);
	});

	// The end state of a per-book arc insert and a purge, either one first: an
	// insert after the purge stores nothing, and a purge after the insert takes
	// the new row with the character. overlap() runs them one after the other,
	// so this does not guard their lock order; the "write a per-book arc" entry
	// in OPS does, in the "no two operations" check.
	it('a per-book arc written while a universe or account is purged leaves no row', async () => {
		const purges: [string, (db: Database) => Promise<unknown>][] = [
			['purge universe', (db) => purgeUniverse(db, S.universe)],
			['delete the account', (db) => purgeAccount(db, S.user, null)]
		];
		const write = (db: Database) => storeBookArc(db, S.aldric, S.story, 'Arc.', BOOK_ARC_REQUEST);
		const arcRows = async () =>
			db.select().from(characterBookArcs).where(eq(characterBookArcs.characterId, S.aldric));
		for (const [name, purge] of purges) {
			for (const writeFirst of [true, false]) {
				await seed();
				await trashUniverse(db, S.user, S.universe);
				const failure = writeFirst
					? await overlap(write, () => purge(opDb))
					: await overlap(purge, () => write(opDb));
				expect(failure, `${name}, write first: ${writeFirst}`).toBeNull();
				expect(await arcRows()).toEqual([]);
				expect(await db.select().from(characters).where(eq(characters.id, S.aldric))).toEqual([]);
			}
		}
	});

	// The move must read the chapter list under its lock, or it writes back a
	// position the delete just freed and leaves a gap the next create fills twice.
	it('a chapter moved while its neighbour is deleted keeps positions compact', async () => {
		await seed();
		const failure = await overlap(
			(tx) => deleteChapter(tx, S.user, S.ch2),
			() => moveChapter(opDb, S.user, S.ch1, 'down')
		);
		expect(failure).toBeNull();
		const rows = await db
			.select({ id: chapters.id, position: chapters.position })
			.from(chapters)
			.where(eq(chapters.storyId, S.story));
		expect(rows).toEqual([{ id: S.ch1, position: 1 }]);
	});
});
