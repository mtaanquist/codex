import { and, asc, eq, isNull } from 'drizzle-orm';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { chapters, entityCategories, scenes } from '#lib/server/db/schema';
import { storyPreferences } from '#lib/server/preferences';
import { storyPageSetup } from '#lib/server/page-setup';
import { type RevisionRow } from '#lib/server/revisions';
import { type RefusedEditRow } from '#lib/server/refused-edits';
import { getHistoryEntry } from '#lib/server/refused-edit-restore';
import { readSceneMarkers, readStoryMarkers } from '#lib/server/markers';
import { loadSceneLive, loadStoryLive, type InSceneEntity } from '#lib/server/story-live';
import { reviewMentionData } from '#lib/server/mention-entities';
import { ownedStory } from '#lib/server/story-access';
import { effectiveLanguage } from '#lib/writing-languages';
import { readingPageRef } from '#lib/server/publish';
import { createSceneNote, listSceneNotes, listStoryNotes } from '#lib/server/notes';
import { isUuid } from '#lib/slug';
import { assistantLayout, saveStoryLlmOverride } from '#lib/server/llm/config';
import { waitingDrafts } from '#lib/server/scene-drafts';
import { assistantDraftJobState } from '#lib/server/jobs';
import { loadAssistantChat } from '#lib/server/llm/chat-history';
import { listTrashedScenes } from '#lib/server/scene-lifecycle';
import { resumeScene } from '#lib/server/last-place';
import { sceneManageActions } from '#lib/server/scene-manage-actions';
import { formText } from '#lib/server/validation';
import { listDrafts } from '#lib/server/story-drafts';
import { storySeriesPlace } from '#lib/server/series';

export const load: PageServerLoad = async ({ params, locals, url, request }) => {
	const { story, universe } = await ownedStory(params.id, locals.user!.id);

	// scene: edit one scene; story: the continuous editor; preview: the
	// read-only, export-faithful render of the whole story.
	const viewParam = url.searchParams.get('view');
	const view =
		viewParam === 'story'
			? ('story' as const)
			: viewParam === 'preview'
				? ('preview' as const)
				: ('scene' as const);
	const wholeStory = view === 'story' || view === 'preview';
	const selectedId = view === 'scene' ? url.searchParams.get('scene') : null;

	// Opening the story without naming a scene (or with a broken ?scene=):
	// go to the scene the writer last had open, else the one edited last, by
	// a redirect, so the history entry names the scene and Back from another
	// scene returns to it. Other parameters ride along. Only for a GET: a form
	// posting to the bare URL renders here after its action, and a redirect
	// would send the browser back to repeat or lose it, so that render just
	// shows the scene.
	let openId = selectedId && isUuid(selectedId) ? selectedId : null;
	if (view === 'scene' && !openId) {
		const scene = await resumeScene(db, story);
		if (scene && request.method === 'GET') {
			const to = new URL(url);
			to.searchParams.set('scene', scene.id);
			redirect(302, to.pathname + to.search + to.hash);
		}
		openId = scene?.id ?? null;
	}

	const selectScene = async () => {
		if (!openId) return null;
		const [row] = await db
			.select()
			.from(scenes)
			.where(and(eq(scenes.id, openId), eq(scenes.storyId, story.id), isNull(scenes.deletedAt)));
		return row ?? null;
	};

	// Everything below needs only the story and universe ids, so it runs as
	// one parallel wave instead of a dozen serial round-trips - this is the
	// hottest navigation path in the app (review finding #193).
	const [
		live,
		chapterList,
		storyDoc,
		selectedScene,
		storyDocMarkers,
		mentionData,
		loreCategories,
		preferences,
		trashedScenes,
		pageSetup,
		assistant,
		storyNotes,
		drafts
	] = await Promise.all([
		// Sibling stories, the scene list and the to-do list (sceneless here;
		// the open scene's part follows once it is known).
		loadStoryLive(db, {
			storyId: story.id,
			universeId: universe.id,
			sceneId: null,
			ownerId: locals.user!.id
		}),
		db
			.select()
			.from(chapters)
			.where(eq(chapters.storyId, story.id))
			.orderBy(asc(chapters.position)),
		// The story and preview views render every scene as one document.
		wholeStory
			? db
					.select({
						id: scenes.id,
						chapterId: scenes.chapterId,
						title: scenes.title,
						bodyMd: scenes.bodyMd
					})
					.from(scenes)
					.where(and(eq(scenes.storyId, story.id), isNull(scenes.deletedAt)))
					.orderBy(asc(scenes.globalPosition))
			: Promise.resolve(null),
		selectScene(),
		// Marker highlights for the continuous view's stitched editors.
		view === 'story'
			? readStoryMarkers(db, story.id)
			: Promise.resolve({} as Awaited<ReturnType<typeof readStoryMarkers>>),
		// Known entities feed the editor's live underlines, the autocomplete, and
		// the hover cards (category colour and name drive the badges, related
		// lists become the card's chips), together with the disambiguation
		// context (story members and the author's pins for shared names). The
		// review surface uses the same shape; this is the shared loader, with the
		// full cast since the author sees everything.
		reviewMentionData(db, {
			universeId: universe.id,
			storyId: story.id,
			sceneIds: [],
			restrictToMentioned: false
		}),
		// The selection menu's lore submenu offers every category.
		db
			.select({ id: entityCategories.id, name: entityCategories.name })
			.from(entityCategories)
			.where(eq(entityCategories.universeId, universe.id))
			.orderBy(asc(entityCategories.sortOrder), asc(entityCategories.name)),
		// The user's preferences with this story's overrides applied.
		storyPreferences(db, locals.user!.id, story.id),
		listTrashedScenes(db, story.id),
		// Loaded for every editor view, not just preview: the editor shows the
		// story's default text alignment, and the preview also honours the scene
		// break and paragraph style so it matches the export.
		storyPageSetup(db, story.id),
		// What Assistant UI to render: the tab, whether surfaces are live, the
		// per-story mute, the Assistant's name. Absent entirely when not enabled,
		// the way asset-backed features hide when no bucket is configured.
		assistantLayout(db, locals.user!.id, story.id),
		// The Notes panel's story-wide list; the Notes page is reached from it.
		listStoryNotes(db, story.id, locals.user!.id),
		// The drafts crumb in the app bar.
		listDrafts(db, story.id)
	]);

	// A well-formed ?scene= naming no live scene of this story (trashed,
	// deleted, or another story's) opens where a bare open would. Checked
	// after the wave since it is rare; the resumed scene is always live, so
	// this cannot loop.
	if (view === 'scene' && openId && !selectedScene && request.method === 'GET') {
		const scene = await resumeScene(db, story);
		if (scene && scene.id !== openId) {
			const to = new URL(url);
			to.searchParams.set('scene', scene.id);
			redirect(302, to.pathname + to.search + to.hash);
		}
	}

	const { storySiblings, scenes: sceneList, storyTodos, changedElsewhere } = live;
	const {
		entities: mentionEntities,
		storyMembers: storyMemberIds,
		pins: mentionPins
	} = mentionData;

	// The scene-keyed wave: timeline, markers, preview, and who is mentioned
	// in the open scene (read from the worker-built index).
	let sceneNotes: Awaited<ReturnType<typeof listSceneNotes>> = [];
	let sceneRevisions: RevisionRow[] = [];
	let sceneRefused: RefusedEditRow[] = [];
	let revisionPreview = null;
	let sceneMarkers: Awaited<ReturnType<typeof readSceneMarkers>>['markers'] = [];
	// The fingerprint of the text the marker anchors count into.
	let sceneMarkersVersion: string | null = null;
	let inScene: InSceneEntity[] = [];
	if (selectedScene) {
		const revisionParam = url.searchParams.get('revision');
		// Guard the uuid cast, the same as ?scene above.
		const revisionId = revisionParam && isUuid(revisionParam) ? revisionParam : null;
		const [sceneLive, markers, preview, notesOnScene] = await Promise.all([
			loadSceneLive(db, selectedScene.id, locals.user!.id),
			readSceneMarkers(db, selectedScene.id),
			revisionId
				? getHistoryEntry(db, locals.user!.id, revisionId, 'scene', selectedScene.id)
				: Promise.resolve(null),
			// The Notes panel: what is written about this scene, not the story.
			listSceneNotes(db, selectedScene.id, locals.user!.id)
		]);
		sceneRevisions = sceneLive.revisions;
		sceneRefused = sceneLive.refused;
		inScene = sceneLive.inScene;
		sceneMarkers = markers.markers;
		sceneMarkersVersion = markers.version;
		revisionPreview = preview ?? null;
		sceneNotes = notesOnScene;
	}

	// With the Assistant off for the account its tab is hidden, unless drafts
	// it wrote before still wait here to be kept or discarded.
	// They are listed there, and on a muted story, where the panel shows only
	// the drafts too.
	const waiting =
		!assistant.tabEnabled || assistant.muted
			? await waitingDrafts(db, locals.user!.id, story.id, assistantDraftJobState)
			: [];
	const draftsWaiting = !assistant.tabEnabled && waiting.length > 0;

	// The stored conversation seeds the Assistant tab; nothing to load while
	// the tab is gated off.
	const assistantChat = assistant.tabEnabled
		? await loadAssistantChat(db, locals.user!.id, { storyId: story.id })
		: null;

	return {
		trashedScenes,
		story,
		universe,
		reading: await readingPageRef(db, story.id),
		// "Book N of <Series>" under the title in the sidebar header.
		seriesPlace: await storySeriesPlace(db, story.id),
		// The story's language (its own, else its universe's) sets the editor's
		// spell-check language; the editor preference covers a story with none.
		preferences: {
			...preferences,
			writingLanguage:
				effectiveLanguage(story.language, universe.language) ?? preferences.writingLanguage
		},
		assistantChat,
		storySiblings,
		chapters: chapterList,
		scenes: sceneList,
		selectedScene,
		// Where the caret was when the writer last left this scene, if it is
		// the scene they last had open; the page puts it back on a fresh open.
		resumeAt:
			selectedScene && selectedScene.id === story.lastSceneId && story.lastSceneOffset !== null
				? { sceneId: selectedScene.id, offset: story.lastSceneOffset }
				: null,
		sceneNotes,
		storyNotes,
		drafts: drafts.map((draft) => ({ id: draft.id, label: draft.label })),
		sceneRevisions,
		sceneRefused,
		changedElsewhere,
		revisionPreview,
		sceneMarkers,
		sceneMarkersVersion,
		storyTodos,
		storyDocMarkers,
		mentionEntities,
		mentionPins,
		loreCategories,
		storyMemberIds,
		inScene,
		view,
		storyDoc,
		pageSetup,
		assistant: { ...assistant, draftsWaiting, waitingDrafts: waiting },
		// Carried through the story view so toggling back lands on the scene
		// that was open before.
		returnSceneId: url.searchParams.get('scene')
	};
};

export const actions: Actions = {
	...sceneManageActions((slug) => `/stories/${slug}`),
	// The per-story mute on the Assistant tab. A story can only subtract: muting
	// writes enabled:false, un-muting clears the override so the story follows
	// the account again. Neither can light the Assistant up when the account is
	// off (the master is the kill switch). The default enhance reloads the page,
	// so the gate re-renders.
	// "New note on this scene" from the Notes panel: makes the note and opens
	// it in Notes mode, which is where notes are managed.
	newSceneNote: async ({ request, params, locals }) => {
		const { story, universe } = await ownedStory(params.id, locals.user!.id);
		const sceneId = formText(await request.formData(), 'sceneId');
		if (!isUuid(sceneId)) {
			return fail(400, { scope: 'scene-note', message: 'Could not add a note to that scene.' });
		}
		const [scene] = await db
			.select({ id: scenes.id, deletedAt: scenes.deletedAt })
			.from(scenes)
			.where(and(eq(scenes.id, sceneId), eq(scenes.storyId, story.id)));
		if (!scene) {
			return fail(400, { scope: 'scene-note', message: 'Could not add a note to that scene.' });
		}
		if (scene.deletedAt) {
			return fail(409, {
				scope: 'scene-note',
				message: 'That scene is in the trash. Restore it to add a note to it.'
			});
		}
		const noteId = await createSceneNote(db, locals.user!.id, universe.id, story.id, sceneId);
		redirect(303, `/stories/${story.slug}/notes?note=${noteId}`);
	},
	muteAssistant: async ({ params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		await saveStoryLlmOverride(db, story.id, { enabled: false });
		return { scope: 'assistant-mute' };
	},
	unmuteAssistant: async ({ params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		await saveStoryLlmOverride(db, story.id, { enabled: null });
		return { scope: 'assistant-mute' };
	}
};
