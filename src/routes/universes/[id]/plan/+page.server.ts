import { sql } from 'drizzle-orm';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { countProposals } from '#lib/server/proposals';
import { isUuid } from '#lib/slug';
import { effectiveAssetConfig } from '#lib/server/assets';
import { galleryOf } from '#lib/server/entity-gallery';
import { storyStatus } from '#lib/dashboard';
import { ownedUniverse } from '#lib/server/universe-access';
import { planActions } from '#lib/server/plan-actions';
import { createStoryInUniverse, UniverseUnavailableError } from '#lib/server/story-create';
import { quotaFailure } from '#lib/server/quotas';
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
import { listRevisions, type RevisionRow } from '#lib/server/revisions';
import {
	listRefusedEdits,
	type RefusedEditRow,
	type RefusedEntityType
} from '#lib/server/refused-edits';
import { getHistoryEntry } from '#lib/server/refused-edit-restore';
import { assistantLayout } from '#lib/server/llm/config';
import { listPendingForEntity, type EntitySuggestion } from '#lib/server/entity-suggestions';
import { planArc } from '#lib/server/llm/arc-summary';
import { loadAssistantChat } from '#lib/server/llm/chat-history';
import { listUniverseNotes } from '#lib/server/notes';
import type { EntityKind } from '#lib/components/EntityEditor.svelte';
import { formText } from '#lib/server/validation';
import { storyReadingOrder } from '#lib/server/series';

type StoryBoardRow = {
	id: string;
	slug: string;
	title: string;
	status: ReturnType<typeof storyStatus>;
	words: number;
	sceneCount: number;
};

// The no-selection centre panel: each story in a lane for its derived
// status, the same derivation as the library's pill.
async function loadStoryBoard(universeId: string): Promise<StoryBoardRow[]> {
	const result = await db.execute(sql`
		select st.id, st.slug, st.title,
			count(s.id)::int as scene_count,
			coalesce(sum(s.word_count), 0)::int as words,
			count(s.id) filter (where s.status = 'outline')::int as outline,
			count(s.id) filter (where s.status = 'draft')::int as draft,
			count(s.id) filter (where s.status = 'revised')::int as revised,
			count(s.id) filter (where s.status = 'final')::int as final
		from stories st
		left join scenes s on s.story_id = st.id and s.deleted_at is null
		where st.universe_id = ${universeId} and st.deleted_at is null
		group by st.id
		order by ${storyReadingOrder('st')}
	`);
	return result.rows.map((row) => {
		const r = row as {
			id: string;
			slug: string;
			title: string;
			scene_count: number;
			words: number;
			outline: number;
			draft: number;
			revised: number;
			final: number;
		};
		return {
			id: r.id,
			slug: r.slug,
			title: r.title,
			words: r.words,
			sceneCount: r.scene_count,
			status: storyStatus({
				sceneCount: r.scene_count,
				words: r.words,
				outline: r.outline,
				draft: r.draft,
				revised: r.revised,
				final: r.final
			})
		};
	});
}

export const load: PageServerLoad = async ({ params, locals, url }) => {
	const universe = await ownedUniverse(params.id, locals.user!.id);

	// The universe Plan page hosts an Assistant chat tab with cross-story reach
	// (its own universe-level thread, separate from the per-story threads). The
	// gate is account-level here - there is no per-universe mute.
	const assistant = await assistantLayout(db, locals.user!.id);
	const assistantChat = assistant.tabEnabled
		? await loadAssistantChat(db, locals.user!.id, { universeId: universe.id })
		: null;

	// The entity lists do not depend on the selection; resolve the selected
	// entity (if the URL names one) alongside them.
	const entityId = url.searchParams.get('entity');
	const [lists, resolved] = await Promise.all([
		planEntityLists(db, universe.id),
		// Guard the uuid casts: a tampered query value would throw in Postgres
		// and 500 instead of being ignored.
		entityId && isUuid(entityId)
			? resolvePlanEntity(db, universe.id, entityId)
			: Promise.resolve(null)
	]);
	const selected = resolved?.entity ?? null;
	const selectedKind: EntityKind = resolved?.kind ?? 'character';

	// The open entity's timeline target, if any. Selection above already
	// enforced ownership.
	const revisionTarget: { type: RefusedEntityType; id: string } | null = selected
		? { type: selectedKind === 'lore' ? 'lore_entry' : selectedKind, id: selected.id }
		: null;
	const revisionId = url.searchParams.get('revision');

	// Everything below depends only on the selection resolved above, and the
	// "Appears in" / relationship / revision panels and the no-selection story
	// board are mutually exclusive, so run them together.
	const [
		relationTypes,
		appearsIn,
		mentionTotal,
		relationships,
		revisionRows,
		refusedRows,
		revisionPreview,
		storyBoard,
		entitySuggestions,
		arc,
		gallery
	] = await Promise.all([
		listRelationTypes(db, universe.id),
		selected
			? entityAppearances(db, { kind: selectedKind, id: selected.id }, { universeId: universe.id })
			: Promise.resolve([] as PlanAppearance[]),
		selected
			? entityMentionCount(db, { kind: selectedKind, id: selected.id }, universe.id)
			: Promise.resolve(0),
		selected
			? listEntityRelationships(db, universe.id, { kind: selectedKind, id: selected.id })
			: Promise.resolve([] as RelationshipView[]),
		revisionTarget
			? listRevisions(db, revisionTarget.type, revisionTarget.id)
			: Promise.resolve([] as RevisionRow[]),
		revisionTarget
			? listRefusedEdits(db, locals.user!.id, revisionTarget.type, revisionTarget.id)
			: Promise.resolve([] as RefusedEditRow[]),
		revisionTarget && revisionId && isUuid(revisionId)
			? getHistoryEntry(db, locals.user!.id, revisionId, revisionTarget.type, revisionTarget.id)
			: Promise.resolve(null),
		selected ? Promise.resolve([] as StoryBoardRow[]) : loadStoryBoard(universe.id),
		// Pending Assistant suggestions for the selected entity.
		selected
			? listPendingForEntity(db, locals.user!.id, selectedKind, selected.id)
			: Promise.resolve([] as EntitySuggestion[]),
		planArc(db, resolved),
		selected ? galleryOf(db, selected.id) : Promise.resolve([])
	]);

	return {
		universe,
		...lists,
		storyBoard,
		// The right pane's Notes panel, the way into the universe Notes page.
		universeNotes: await listUniverseNotes(db, universe.id, locals.user!.id),
		// What waits in the universe's Suggestions, shown in the sidebar.
		waiting: (await countProposals(db, locals.user!.id, universe.id)).get(universe.id) ?? 0,
		selected,
		selectedKind,
		assetsConfigured: (await effectiveAssetConfig(db)) !== null,
		gallery,
		appearsIn,
		mentionTotal,
		relationTypes,
		relationships,
		revisionTarget,
		revisionRows,
		refusedRows,
		revisionPreview,
		entitySuggestions,
		arc,
		assistant,
		assistantChat
	};
};

export const actions: Actions = {
	...planActions(async ({ params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		return {
			universeId: universe.id,
			ownerId: locals.user!.id,
			planPath: `/universes/${universe.slug}/plan`
		};
	}),
	// The board's new-story form, so a fresh universe can grow its first
	// story without a detour through the library.
	createStory: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const title = formText(await request.formData(), 'title').trim();
		if (!title) return fail(400, { scope: 'story', message: 'Give the story a title.' });
		let story;
		try {
			story = await createStoryInUniverse(db, locals.user!.id, universe.id, title);
		} catch (err) {
			if (err instanceof UniverseUnavailableError) {
				return fail(404, { scope: 'story', message: err.message });
			}
			const message = quotaFailure(err);
			if (message === undefined) throw err;
			return fail(403, { scope: 'story', message });
		}
		redirect(303, `/stories/${story.slug}`);
	}
};
