import { fail, redirect } from '@sveltejs/kit';
import { and, asc, count, eq, isNull } from 'drizzle-orm';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { isUuid } from '#lib/slug';
import { effectiveAssetConfig } from '#lib/server/assets';
import { galleryOf } from '#lib/server/entity-gallery';
import { chapters, sceneMarkers, scenes } from '#lib/server/db/schema';
import type { EntityType } from '#lib/server/entity-lookups';
import { readStoryNotes } from '#lib/server/entity-story-notes';
import { ownedStory } from '#lib/server/story-access';
import { listStoryNotes, listUniverseNotes } from '#lib/server/notes';
import { countProposals } from '#lib/server/proposals';
import { readingPageRef } from '#lib/server/publish';
import { planActions } from '#lib/server/plan-actions';
import { declareMembership, membershipStatus, storyEntityLists } from '#lib/server/membership';
import { listRevisions, type RevisionRow } from '#lib/server/revisions';
import { listRefusedEdits, type RefusedEditRow } from '#lib/server/refused-edits';
import { getHistoryEntry } from '#lib/server/refused-edit-restore';
import {
	entityAppearances,
	entityMentionCount,
	planEntityLists,
	resolvePlanEntity,
	type PlanAppearance
} from '#lib/server/plan-data';
import {
	listEntityRelationships,
	listRelationTypes,
	type RelationshipView
} from '#lib/server/relationships';
import { muteActions } from '#lib/server/assistant-mute';
import { assistantLayout } from '#lib/server/llm/config';
import { loadAssistantChat } from '#lib/server/llm/chat-history';
import { listPendingForEntity, type EntitySuggestion } from '#lib/server/entity-suggestions';
import { planArc } from '#lib/server/llm/arc-summary';
import type { EntityKind } from '#lib/components/EntityEditor.svelte';
import { formText } from '#lib/server/validation';

export const load: PageServerLoad = async ({ params, locals, url }) => {
	const { story, universe } = await ownedStory(params.id, locals.user!.id);

	// Guard the uuid casts: a tampered query value would throw in Postgres
	// and 500 instead of being ignored.
	const entityId = url.searchParams.get('entity');
	const [universeLists, storyLists, resolved, assistant] = await Promise.all([
		planEntityLists(db, universe.id),
		storyEntityLists(db, universe.id, story.id),
		entityId && isUuid(entityId)
			? resolvePlanEntity(db, universe.id, entityId)
			: Promise.resolve(null),
		// The Assistant can enrich the open entity (suggest aliases, details, a
		// summary) when it is on for this story. The Plan page also hosts the
		// Assistant chat tab (same per-story thread as the Write page).
		assistantLayout(db, locals.user!.id, story.id)
	]);
	// The sidebar shows the story's cast: declared members plus anyone
	// mentioned in its prose. The full universe lists feed the "add an
	// existing entity" selects and the relationship targets. Lore stays
	// universe-wide; it has no membership.
	const inStory = new Set([...storyLists.characters, ...storyLists.places].map((row) => row.id));
	const lists = {
		...universeLists,
		...storyLists,
		universeCharacters: universeLists.characters,
		universePlaces: universeLists.places,
		availableCharacters: universeLists.characters.filter((row) => !inStory.has(row.id)),
		availablePlaces: universeLists.places.filter((row) => !inStory.has(row.id))
	};
	const selected = resolved?.entity ?? null;
	const selectedKind: EntityKind = resolved?.kind ?? 'character';
	// The open item's timeline, and the previewed revision if the URL
	// names one. Selection above already enforced ownership.
	const revisionTarget: { type: EntityType; id: string } | null = selected
		? { type: selectedKind === 'lore' ? 'lore_entry' : selectedKind, id: selected.id }
		: null;
	const revisionId = url.searchParams.get('revision');

	// Everything below depends only on the selection, so it runs together.
	const [
		arc,
		storyNotesMd,
		appearsIn,
		mentionTotal,
		relationTypes,
		relationships,
		membership,
		assistantChat,
		assistantSuggestions,
		chapterList,
		sceneList,
		todoRows,
		revisionRows,
		refusedRows,
		revisionPreview,
		gallery
	] = await Promise.all([
		planArc(db, resolved),
		revisionTarget
			? readStoryNotes(db, revisionTarget.type, revisionTarget.id, story.id)
			: Promise.resolve(''),
		// Every mention of the selected entity in this story, for the
		// "Appears in" panel. Grouped by scene in the page.
		selected
			? entityAppearances(db, { kind: selectedKind, id: selected.id }, { storyId: story.id })
			: Promise.resolve([] as PlanAppearance[]),
		selected
			? entityMentionCount(db, { kind: selectedKind, id: selected.id }, universe.id)
			: Promise.resolve(0),
		listRelationTypes(db, universe.id),
		selected
			? listEntityRelationships(db, universe.id, { kind: selectedKind, id: selected.id })
			: Promise.resolve([] as RelationshipView[]),
		selected && selectedKind !== 'lore'
			? membershipStatus(db, selectedKind, selected.id, story.id)
			: Promise.resolve(null),
		assistant.tabEnabled
			? loadAssistantChat(db, locals.user!.id, { storyId: story.id })
			: Promise.resolve(null),
		selected
			? listPendingForEntity(db, locals.user!.id, selectedKind, selected.id)
			: Promise.resolve([] as EntitySuggestion[]),
		db
			.select({ id: chapters.id, title: chapters.title, role: chapters.role })
			.from(chapters)
			.where(eq(chapters.storyId, story.id))
			.orderBy(asc(chapters.position)),
		// Full rows for the scene board.
		db
			.select({
				id: scenes.id,
				title: scenes.title,
				status: scenes.status,
				wordCount: scenes.wordCount,
				chapterId: scenes.chapterId
			})
			.from(scenes)
			.where(and(eq(scenes.storyId, story.id), isNull(scenes.deletedAt)))
			.orderBy(asc(scenes.globalPosition)),
		// Open TODOs per scene, shown on the board cards.
		db
			.select({ sceneId: sceneMarkers.sceneId, todos: count() })
			.from(sceneMarkers)
			.innerJoin(scenes, eq(sceneMarkers.sceneId, scenes.id))
			.where(
				and(
					eq(scenes.storyId, story.id),
					isNull(scenes.deletedAt),
					eq(sceneMarkers.kind, 'todo'),
					isNull(sceneMarkers.resolvedAt)
				)
			)
			.groupBy(sceneMarkers.sceneId),
		revisionTarget
			? listRevisions(db, revisionTarget.type, revisionTarget.id)
			: Promise.resolve([] as RevisionRow[]),
		revisionTarget
			? listRefusedEdits(db, locals.user!.id, revisionTarget.type, revisionTarget.id)
			: Promise.resolve([] as RefusedEditRow[]),
		revisionTarget && revisionId && isUuid(revisionId)
			? getHistoryEntry(db, locals.user!.id, revisionId, revisionTarget.type, revisionTarget.id)
			: Promise.resolve(null),
		selected ? galleryOf(db, selected.id) : Promise.resolve([])
	]);
	const todoCounts = Object.fromEntries(todoRows.map((row) => [row.sceneId, row.todos]));

	return {
		story,
		universe,
		reading: await readingPageRef(db, story.id),
		...lists,
		// The right pane's Notes panel, the way into the Notes pages: this
		// story's notes and the universe's own, listed apart.
		storyNotes: await listStoryNotes(db, story.id, locals.user!.id),
		universeNotes: await listUniverseNotes(db, universe.id, locals.user!.id),
		// What waits in the universe's Suggestions, shown in the sidebar.
		waiting: (await countProposals(db, locals.user!.id, universe.id)).get(universe.id) ?? 0,
		selected,
		selectedKind,
		assetsConfigured: (await effectiveAssetConfig(db)) !== null,
		gallery,
		storyNotesMd,
		appearsIn,
		mentionTotal,
		relationTypes,
		relationships,
		membership,
		chapters: chapterList,
		scenes: sceneList,
		todoCounts,
		revisionTarget,
		revisionRows,
		refusedRows,
		revisionPreview,
		assistantEnabled: assistant.surfacesEnabled,
		assistant,
		assistantChat,
		assistantSuggestions,
		arc
	};
};

export const actions: Actions = {
	...planActions(async ({ params, locals }) => {
		const { story, universe } = await ownedStory(params.id, locals.user!.id);
		return {
			universeId: universe.id,
			ownerId: locals.user!.id,
			planPath: `/stories/${story.slug}/plan`,
			storyId: story.id
		};
	}),
	declareMember: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const kind = formText(data, 'kind');
		const entityId = formText(data, 'entityId');
		if (kind !== 'character' && kind !== 'place') {
			return fail(400, { kind: 'member', message: 'Pick an entity to add.' });
		}
		if (!isUuid(entityId)) {
			return fail(400, { kind: 'member', memberKind: kind, message: 'Pick an entity to add.' });
		}
		const result = await declareMembership(db, locals.user!.id, kind, entityId, story.id);
		if (!result.ok) {
			return fail(400, { kind: 'member', memberKind: kind, message: result.reason });
		}
		redirect(303, `/stories/${story.slug}/plan?entity=${entityId}`);
	},
	...muteActions
};
