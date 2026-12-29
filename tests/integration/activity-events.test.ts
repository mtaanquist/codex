import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../src/lib/server/db/schema';
import {
	activityEvents,
	assistantDrafts,
	chapters,
	characters,
	entityProposals,
	entitySuggestions,
	notes,
	oauthClients,
	scenes,
	series,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import {
	accountEvents,
	purgeActivityEvents,
	recordActivityEvent
} from '../../src/lib/server/activity-events';
import { recordRevision } from '../../src/lib/server/revisions';
import { saveSceneBody } from '../../src/lib/server/scene-save';
import {
	deleteChapter,
	destroyScene,
	moveChapter,
	renameChapter,
	restoreScene,
	setChapterRole,
	trashScene
} from '../../src/lib/server/scene-lifecycle';
import { applySceneOrder } from '../../src/lib/server/scene-order';
import { deleteNote, saveNote } from '../../src/lib/server/notes';
import { destroyStory, restoreStory, trashStory } from '../../src/lib/server/story-lifecycle';
import {
	destroyUniverse,
	restoreUniverse,
	trashUniverse
} from '../../src/lib/server/universe-lifecycle';
import { saveUniverseDetails } from '../../src/lib/server/universe-details';
import { OUT_OF_SERIES } from '../../src/lib/activity-log';
import { saveStoryDetails } from '../../src/lib/server/story-details';
import {
	deleteSeries,
	reorderSeries,
	setStorySeries,
	updateSeries
} from '../../src/lib/server/series';
import { saveEntity } from '../../src/lib/server/entity-save';
import { decideEntityProposal } from '../../src/lib/server/proposals';
import { fillSceneFromDraft, addDraftAsScene } from '../../src/lib/server/scene-drafts';
import { stageAppDraft } from '../../src/lib/server/app-drafts';
import { decideEntitySuggestion } from '../../src/lib/server/entity-suggestions';
import { mergeScenes, splitScene } from '../../src/lib/server/scene-split-merge';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

process.env.APP_SECRET = process.env.APP_SECRET || 'activity-events-test-secret';

const { createReviewInvitation, createSuggestion, decideSuggestion, ensureReviewer } =
	await import('../../src/lib/server/review');

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let otherId: string;
let universeId: string;
let storyId: string;
let chapterOneId: string;
let chapterTwoId: string;
let sceneId: string;
let secondSceneId: string;

const BODY = 'The quick brown fox jumps over the lazy dog.';

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		`truncate table activity_events, review_suggestions, review_comments, review_threads,
			reviewers, review_invitations, entity_suggestions, entity_proposals, assistant_drafts,
			oauth_clients, revisions, notes, scenes, chapters, characters, series, stories,
			universes, users cascade`
	);
	const [owner, other] = await db
		.insert(users)
		.values([
			{ email: 'owner@example.com', displayName: 'Owner', passwordHash: 'x', role: 'user' },
			{ email: 'other@example.com', displayName: 'Other', passwordHash: 'x', role: 'user' }
		])
		.returning({ id: users.id });
	ownerId = owner.id;
	otherId = other.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId, name: 'Harbour', slug: 'harbour' })
		.returning({ id: universes.id });
	universeId = universe.id;
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId, title: 'Alpha', slug: 'alpha' })
		.returning({ id: stories.id });
	storyId = story.id;
	const [one, two] = await db
		.insert(chapters)
		.values([
			{ storyId, position: 1, title: 'Arrival' },
			{ storyId, position: 2, title: 'Departure' }
		])
		.returning({ id: chapters.id });
	chapterOneId = one.id;
	chapterTwoId = two.id;
	const [scene, second] = await db
		.insert(scenes)
		.values([
			{
				storyId,
				chapterId: chapterOneId,
				positionInChapter: 1,
				globalPosition: 1,
				title: 'Dockside',
				bodyMd: BODY
			},
			{
				storyId,
				chapterId: chapterOneId,
				positionInChapter: 2,
				globalPosition: 2,
				title: 'Gangway',
				bodyMd: ''
			}
		])
		.returning({ id: scenes.id });
	sceneId = scene.id;
	secondSceneId = second.id;
	await recordRevision(db, 'scene', sceneId, BODY);
});

afterAll(async () => {
	await pool.end();
});

async function events(userId = ownerId) {
	return (await accountEvents(db, userId)).rows;
}

async function stagedEdit(
	author: Parameters<typeof createSuggestion>[1]['author']
): Promise<string> {
	const start = BODY.indexOf('quick');
	const made = await createSuggestion(db, {
		storyId,
		sceneId,
		author,
		range: { start, end: start + 'quick'.length },
		replacement: 'slow'
	});
	if (!made.ok) throw new Error(made.reason);
	return made.suggestionId;
}

describe('changes made by others', () => {
	it('records an accepted Assistant edit, and no words of it', async () => {
		const id = await stagedEdit({ assistant: true });
		expect(await decideSuggestion(db, ownerId, storyId, id, true)).toMatchObject({ ok: true });
		const [event] = await events();
		expect(event).toMatchObject({
			actor: 'assistant',
			action: 'edited',
			itemKind: 'scene',
			itemId: sceneId,
			title: 'Dockside',
			context: 'Alpha',
			storySlug: 'alpha',
			live: true
		});
		const [stored] = await db.select().from(activityEvents);
		expect(JSON.stringify(stored)).not.toContain('slow');
		expect(JSON.stringify(stored)).not.toContain('quick');
	});

	it('names the reviewer whose suggestion was accepted', async () => {
		const invitation = await createReviewInvitation(db, { storyId, createdBy: ownerId });
		const reviewer = await ensureReviewer(db, invitation.id, { displayName: 'Robin' });
		const id = await stagedEdit({ reviewerId: reviewer!.id });
		await decideSuggestion(db, ownerId, storyId, id, true);
		expect(await events()).toMatchObject([{ actor: 'reviewer', actorName: 'Robin' }]);
	});

	it('names the app whose suggestion was accepted', async () => {
		const [client] = await db
			.insert(oauthClients)
			.values({
				clientId: 'quill',
				kind: 'dcr',
				clientName: 'Quill',
				host: 'quill.example',
				redirectUris: []
			})
			.returning({ id: oauthClients.id });
		const id = await stagedEdit({
			client: { id: client.id, name: 'Quill', host: 'quill.example' }
		});
		await decideSuggestion(db, ownerId, storyId, id, true);
		const [event] = await events();
		expect(event.actor).toBe('app');
		expect(event.actorName).toContain('Quill');
	});

	it('records nothing for a rejected suggestion or the writer accepting their own', async () => {
		const rejected = await stagedEdit({ assistant: true });
		await decideSuggestion(db, ownerId, storyId, rejected, false);
		const own = await stagedEdit({ userId: ownerId });
		await decideSuggestion(db, ownerId, storyId, own, true);
		expect(await events()).toEqual([]);
	});

	it('records an entry the writer added from an app suggestion', async () => {
		const [proposal] = await db
			.insert(entityProposals)
			.values({ ownerId, universeId, kind: 'character', name: 'Mara', fromName: 'Quill' })
			.returning({ id: entityProposals.id });
		const decided = await decideEntityProposal(db, ownerId, universeId, proposal.id, 'accept');
		expect(decided).toMatchObject({ ok: true });
		expect(await events()).toMatchObject([
			{
				actor: 'app',
				actorName: 'Quill',
				action: 'created',
				itemKind: 'character',
				title: 'Mara',
				context: 'Harbour',
				universeSlug: 'harbour'
			}
		]);
	});

	it("names the app of a kept draft from the app's name and host", async () => {
		const staged = await stageAppDraft(db, {
			userId: ownerId,
			storyId,
			sceneId: secondSceneId,
			textMd: 'Rain on the gangway.',
			brief: 'b',
			client: { name: 'Quill', host: 'quill.example' }
		});
		if (!staged.ok) throw new Error(staged.reason);
		await fillSceneFromDraft(db, ownerId, staged.draftId);
		expect(await events()).toMatchObject([
			{ actor: 'app', actorName: 'Quill (quill.example)', action: 'drafted' }
		]);
	});

	it('records a kept draft, by the Assistant or by an app named only in its note', async () => {
		const [mine, theirs] = await db
			.insert(assistantDrafts)
			.values([
				{
					userId: ownerId,
					storyId,
					sceneId: secondSceneId,
					brief: 'b',
					targetWords: 100,
					textMd: 'Rain on the gangway.',
					status: 'ready'
				},
				{
					userId: ownerId,
					storyId,
					sceneId,
					brief: 'b',
					targetWords: 100,
					textMd: 'A gull calls.',
					status: 'ready',
					source: 'app',
					note: 'Drafted by Quill.'
				}
			])
			.returning({ id: assistantDrafts.id });
		expect(await fillSceneFromDraft(db, ownerId, mine.id)).toMatchObject({ ok: true });
		const added = await addDraftAsScene(db, ownerId, theirs.id);
		expect(added).toMatchObject({ ok: true });
		const rows = await events();
		expect(rows).toHaveLength(2);
		expect(rows).toContainEqual(
			expect.objectContaining({ actor: 'assistant', action: 'drafted', itemId: secondSceneId })
		);
		expect(rows).toContainEqual(
			expect.objectContaining({
				actor: 'app',
				actorName: 'Quill',
				action: 'drafted',
				itemId: (added as { newSceneId: string }).newSceneId
			})
		);
	});

	it('records an Assistant suggestion applied to an entry', async () => {
		const [alice] = await db
			.insert(characters)
			.values({ universeId, ownerId, name: 'Alice', bodyMd: '' })
			.returning({ id: characters.id });
		const [suggestion] = await db
			.insert(entitySuggestions)
			.values({
				ownerId,
				entityKind: 'character',
				entityId: alice.id,
				field: 'alias',
				value: 'Al'
			})
			.returning({ id: entitySuggestions.id });
		expect(await decideEntitySuggestion(db, ownerId, suggestion.id, 'accept')).toMatchObject({
			ok: true
		});
		expect(await events()).toMatchObject([
			{ actor: 'assistant', action: 'edited', itemKind: 'character', title: 'Alice' }
		]);
	});

	it('records a confirmed split with who proposed it, and not a split of the writer', async () => {
		const at = BODY.indexOf('jumps');
		expect(await splitScene(db, ownerId, sceneId, at)).toMatchObject({ ok: true });
		expect(await events()).toEqual([]);
		const [row] = await db
			.select({ bodyMd: scenes.bodyMd })
			.from(scenes)
			.where(eq(scenes.id, sceneId));
		const cut = await splitScene(db, ownerId, sceneId, row.bodyMd.indexOf('brown'), undefined, {
			actor: 'assistant'
		});
		expect(cut).toMatchObject({ ok: true });
		expect(await events()).toMatchObject([
			{ actor: 'assistant', action: 'split', itemId: sceneId }
		]);
	});
});

describe('deletes, renames and moves', () => {
	it('records a renamed scene once per run of typing, and drops a rename typed back', async () => {
		const save = (title: string) =>
			saveSceneBody(db, sceneId, {
				title,
				bodyMd: BODY,
				anchors: null,
				baseHashes: null,
				overwrite: false
			});
		await save('Docks');
		await save('Docksid');
		await save('Dockyard');
		expect(await events()).toMatchObject([
			{ actor: 'writer', action: 'renamed', title: 'Dockyard', previousTitle: 'Dockside' }
		]);
		await save('Dockside');
		expect(await events()).toEqual([]);
	});

	it('does not log a first title on an untitled scene or note as a rename', async () => {
		await db.update(scenes).set({ title: null }).where(eq(scenes.id, sceneId));
		const save = (title: string) =>
			saveSceneBody(db, sceneId, {
				title,
				bodyMd: BODY,
				anchors: null,
				baseHashes: null,
				overwrite: false
			});
		// Saved mid-typing, then finished: still one first title.
		await save('Do');
		await save('Dockyard');
		const [note] = await db
			.insert(notes)
			.values({ ownerId, storyId, universeId, title: '', bodyMd: '' })
			.returning({ id: notes.id });
		await saveNote(db, note.id, ownerId, { title: 'Pl', bodyMd: '' });
		await saveNote(db, note.id, ownerId, { title: 'Plans', bodyMd: '' });
		expect(await events()).toEqual([]);
	});

	it('keeps a note that belongs to no story open to its page', async () => {
		const [note] = await db
			.insert(notes)
			.values({ ownerId, title: 'Prices', bodyMd: '' })
			.returning({ id: notes.id });
		await saveNote(db, note.id, ownerId, { title: 'Ferry prices', bodyMd: '' });
		expect(await events()).toMatchObject([{ action: 'renamed', itemKind: 'note', live: true }]);
		await deleteNote(db, note.id, ownerId);
		expect((await events()).every((row) => !row.live)).toBe(true);
	});

	it('logs a real rename made a few minutes after a first title', async () => {
		await db.update(scenes).set({ title: null }).where(eq(scenes.id, sceneId));
		const save = (title: string) =>
			saveSceneBody(db, sceneId, {
				title,
				bodyMd: BODY,
				anchors: null,
				baseHashes: null,
				overwrite: false
			});
		await save('Dockyard');
		// The writer comes back later, still inside the ten-minute rename window.
		await db.execute(
			sql`update activity_events set created_at = created_at - interval '3 minutes'`
		);
		await save('Harb');
		await save('Harbour');
		expect(await events()).toMatchObject([
			{ action: 'renamed', title: 'Harbour', previousTitle: 'Dockyard' }
		]);
	});

	it('records a scene moved to the trash, restored, and deleted for good', async () => {
		await trashScene(db, ownerId, sceneId);
		expect(await events()).toMatchObject([
			{ action: 'trashed', itemKind: 'scene', title: 'Dockside', live: false }
		]);
		await restoreScene(db, ownerId, sceneId);
		await trashScene(db, ownerId, sceneId);
		await destroyScene(db, ownerId, sceneId);
		expect((await events()).map((row) => [row.action, row.title])).toEqual([
			['destroyed', 'Dockside'],
			['trashed', 'Dockside'],
			['restored', 'Dockside'],
			['trashed', 'Dockside']
		]);
	});

	it('records a scene merged into another', async () => {
		expect(await mergeScenes(db, ownerId, storyId, [sceneId, secondSceneId])).toMatchObject({
			ok: true
		});
		expect(await events()).toMatchObject([
			{ action: 'merged', itemId: secondSceneId, title: 'Gangway', destination: 'Dockside' }
		]);
	});

	it('names no title for a merge into an untitled scene', async () => {
		await db.update(scenes).set({ title: '' }).where(eq(scenes.id, sceneId));
		await mergeScenes(db, ownerId, storyId, [sceneId, secondSceneId]);
		expect(await events()).toMatchObject([{ action: 'merged', destination: null }]);
	});

	it('gives a scene moved among the unfiled scenes its new place', async () => {
		await db.update(scenes).set({ chapterId: null, positionInChapter: null });
		await applySceneOrder(db, storyId, {
			chapters: [
				{ id: chapterOneId, sceneIds: [] },
				{ id: chapterTwoId, sceneIds: [] }
			],
			orphanSceneIds: [secondSceneId, sceneId]
		});
		const [event] = await events();
		expect(event.destination).toMatch(/^place [12] in Unfiled scenes$/);
	});

	it('gives a scene moved within its chapter its new place', async () => {
		await applySceneOrder(db, storyId, {
			chapters: [
				{ id: chapterOneId, sceneIds: [secondSceneId, sceneId] },
				{ id: chapterTwoId, sceneIds: [] }
			],
			orphanSceneIds: []
		});
		const [event] = await events();
		expect(event.destination).toMatch(/^place [12] in Arrival$/);
	});

	it('records scenes moved, with the chapter one moved into', async () => {
		const result = await applySceneOrder(db, storyId, {
			chapters: [
				{ id: chapterOneId, sceneIds: [sceneId] },
				{ id: chapterTwoId, sceneIds: [secondSceneId] }
			],
			orphanSceneIds: []
		});
		expect(result).toEqual({ ok: true });
		expect(await events()).toMatchObject([
			{ action: 'moved', itemId: secondSceneId, title: 'Gangway', destination: 'Departure' }
		]);
	});

	it('records chapter renames, moves and deletes', async () => {
		await renameChapter(db, ownerId, chapterOneId, 'Landfall');
		await moveChapter(db, ownerId, chapterOneId, 'down');
		await deleteChapter(db, ownerId, chapterTwoId);
		const rows = await events();
		expect(rows.map((row) => [row.action, row.title, row.previousTitle, row.destination])).toEqual([
			['deleted', 'Departure', null, null],
			['moved', 'Landfall', null, 'place 2 of 2 chapters'],
			['renamed', 'Landfall', 'Arrival', null]
		]);
	});

	it('logs an untitled chapter by its number after a move, and a role that changes its label', async () => {
		await db.update(chapters).set({ title: null });
		// Only a chapter with scenes is numbered.
		await db
			.update(scenes)
			.set({ chapterId: chapterTwoId, positionInChapter: 1 })
			.where(eq(scenes.id, secondSceneId));
		await moveChapter(db, ownerId, chapterTwoId, 'up');
		expect(await events()).toMatchObject([{ action: 'moved', title: 'Chapter 1' }]);
		await setChapterRole(db, ownerId, chapterTwoId, 'prologue');
		expect((await events())[0]).toMatchObject({
			action: 'renamed',
			title: 'Prologue',
			previousTitle: 'Chapter 1'
		});
	});

	it('records note renames and deletes', async () => {
		const [note] = await db
			.insert(notes)
			.values({ ownerId, storyId, universeId, title: 'Ideas', bodyMd: '' })
			.returning({ id: notes.id });
		await saveNote(db, note.id, ownerId, { title: 'Plans', bodyMd: 'secret words' });
		await deleteNote(db, note.id, ownerId);
		expect(
			(await events()).map((row) => [row.action, row.title, row.previousTitle, row.context])
		).toEqual([
			['deleted', 'Plans', null, 'Alpha'],
			['renamed', 'Plans', 'Ideas', 'Alpha']
		]);
	});

	it('records story renames, series moves and deletes', async () => {
		const [saga] = await db
			.insert(series)
			.values({ universeId, ownerId, title: 'Saga' })
			.returning({ id: series.id });
		await saveStoryDetails(
			db,
			ownerId,
			{ id: storyId },
			{
				title: 'Beta',
				author: null,
				brief: null,
				descriptionMd: null,
				styleNotes: null,
				coverColor: null
			}
		);
		expect(await setStorySeries(db, ownerId, storyId, saga.id)).toMatchObject({ ok: true });
		expect(await setStorySeries(db, ownerId, storyId, null)).toMatchObject({ ok: true });
		await trashStory(db, ownerId, storyId);
		await restoreStory(db, ownerId, storyId);
		await trashStory(db, ownerId, storyId);
		await destroyStory(db, ownerId, storyId);
		expect(
			(await events()).map((row) => [row.action, row.title, row.previousTitle, row.destination])
		).toEqual([
			['destroyed', 'Beta', null, null],
			['trashed', 'Beta', null, null],
			['restored', 'Beta', null, null],
			['trashed', 'Beta', null, null],
			['moved', 'Beta', null, OUT_OF_SERIES],
			['moved', 'Beta', null, 'the series Saga'],
			['renamed', 'Beta', 'Alpha', null]
		]);
	});

	it('records series renames, reorders and deletes', async () => {
		const [saga] = await db
			.insert(series)
			.values({ universeId, ownerId, title: 'Saga' })
			.returning({ id: series.id });
		const [sequel] = await db
			.insert(stories)
			.values({ universeId, ownerId, title: 'Sequel', slug: 'sequel' })
			.returning({ id: stories.id });
		await setStorySeries(db, ownerId, storyId, saga.id);
		await setStorySeries(db, ownerId, sequel.id, saga.id);
		await db.delete(activityEvents);
		await updateSeries(db, ownerId, saga.id, { title: 'Cycle', descriptionMd: null });
		expect(await reorderSeries(db, ownerId, saga.id, [sequel.id, storyId])).toMatchObject({
			ok: true
		});
		await deleteSeries(db, ownerId, saga.id);
		const rows = await events();
		expect(rows.map((row) => [row.action, row.itemKind, row.title, row.previousTitle])).toEqual([
			['deleted', 'series', 'Cycle', null],
			['moved', 'story', rows[1].title, null],
			['renamed', 'series', 'Cycle', 'Saga']
		]);
		expect(rows[1].destination).toMatch(/^place [12] in the series Cycle$/);
	});

	it('records universe renames, trash, restore and deletes for good', async () => {
		await saveUniverseDetails(
			db,
			ownerId,
			{ id: universeId },
			{ name: 'Port', descriptionMd: null, establishedSetting: false }
		);
		await trashUniverse(db, ownerId, universeId);
		await restoreUniverse(db, ownerId, universeId);
		await trashUniverse(db, ownerId, universeId);
		await destroyUniverse(db, ownerId, universeId);
		expect(
			(await events()).map((row) => [row.action, row.itemKind, row.title, row.previousTitle])
		).toEqual([
			['destroyed', 'universe', 'Port', null],
			['trashed', 'universe', 'Port', null],
			['restored', 'universe', 'Port', null],
			['trashed', 'universe', 'Port', null],
			['renamed', 'universe', 'Port', 'Harbour']
		]);
	});

	it('records a renamed entry', async () => {
		const [alice] = await db
			.insert(characters)
			.values({ universeId, ownerId, name: 'Alice', bodyMd: '' })
			.returning({ id: characters.id });
		await saveEntity(db, 'character', alice.id, ownerId, {
			name: 'Alys',
			tags: [],
			summaryMd: null,
			bodyMd: ''
		});
		expect(await events()).toMatchObject([
			{ action: 'renamed', itemKind: 'character', title: 'Alys', previousTitle: 'Alice' }
		]);
	});
});

describe('the log', () => {
	it('commits an event only with its change', async () => {
		await expect(
			db.transaction(async (tx) => {
				await recordActivityEvent(tx, {
					actor: 'writer',
					action: 'deleted',
					itemKind: 'scene',
					itemId: sceneId
				});
				throw new Error('the change failed');
			})
		).rejects.toThrow('the change failed');
		expect(await db.select().from(activityEvents)).toEqual([]);
	});

	it('shows each writer only their own events', async () => {
		await trashScene(db, ownerId, sceneId);
		expect(await events(otherId)).toEqual([]);
		expect(await events(ownerId)).toHaveLength(1);
	});

	it('shows a run of accepted edits by one source on one item as one row', async () => {
		const minute = 60 * 1000;
		const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * minute);
		const edit = {
			ownerId,
			action: 'edited' as const,
			itemKind: 'scene' as const,
			title: 'Dockside'
		};
		const robin = { ...edit, itemId: sceneId, actor: 'reviewer' as const, actorName: 'Robin' };
		await db.insert(activityEvents).values([
			// An earlier pass, more than 10 minutes before the next.
			{ ...robin, createdAt: at(60) },
			{ ...robin, createdAt: at(58) },
			// A pass of three, each within minutes of the last. An edit on another
			// item meanwhile does not break it.
			{ ...robin, createdAt: at(30) },
			{ ...robin, createdAt: at(22) },
			{ ...robin, itemId: secondSceneId, createdAt: at(19) },
			{ ...robin, createdAt: at(15) },
			// Another reviewer's edit, and a rename, on the same item end a run.
			{ ...robin, actorName: 'Sam', createdAt: at(12) },
			{ ...robin, createdAt: at(10) },
			{
				...edit,
				itemId: sceneId,
				actor: 'writer',
				action: 'renamed',
				previousTitle: 'A',
				createdAt: at(8)
			},
			{ ...robin, createdAt: at(5) }
		]);
		const rows = await events();
		expect(
			rows.map((row) => [row.action, row.actorName, row.itemId === sceneId, row.count])
		).toEqual([
			['edited', 'Robin', true, 1],
			['renamed', null, true, 1],
			['edited', 'Robin', true, 1],
			['edited', 'Sam', true, 1],
			['edited', 'Robin', true, 3],
			['edited', 'Robin', false, 1],
			['edited', 'Robin', true, 2]
		]);
		expect(rows[4].createdAt.getTime()).toBeGreaterThan(at(16).getTime());
	});

	it('sweeps events older than 90 days and does not show them meanwhile', async () => {
		const base = {
			actor: 'writer' as const,
			action: 'deleted' as const,
			itemKind: 'scene' as const,
			itemId: sceneId,
			title: 'Dockside'
		};
		const day = 24 * 60 * 60 * 1000;
		await db.insert(activityEvents).values([
			{ ...base, ownerId, createdAt: new Date(Date.now() - 91 * day) },
			{ ...base, ownerId, createdAt: new Date(Date.now() - 89 * day) }
		]);
		expect(await events()).toHaveLength(1);
		expect(await purgeActivityEvents(db)).toBe(1);
		expect(await db.select().from(activityEvents)).toHaveLength(1);
	});
});
