import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { ownedStory } from '#lib/server/story-access';
import { createNote, listStoryNotes, listUniverseNotes } from '#lib/server/notes';
import { notesActions, selectedNote } from '#lib/server/notes-page';
import { readingPageRef } from '#lib/server/publish';

export const load: PageServerLoad = async ({ params, locals, url }) => {
	const { story, universe } = await ownedStory(params.id, locals.user!.id);

	const [storyNotes, universeNotes] = await Promise.all([
		listStoryNotes(db, story.id, locals.user!.id),
		listUniverseNotes(db, universe.id, locals.user!.id)
	]);

	// Only this story's notes open here; universe notes link to their own view.
	const panel = await selectedNote(locals.user!.id, url, (note) => note.storyId === story.id);

	return {
		story,
		universe,
		storyNotes,
		universeNotes,
		...panel,
		reading: await readingPageRef(db, story.id)
	};
};

export const actions: Actions = notesActions(async ({ params, locals }) => {
	const { story, universe } = await ownedStory(params.id, locals.user!.id);
	return {
		notesPath: `/stories/${story.slug}/notes`,
		createNote: () =>
			createNote(
				db,
				locals.user!.id,
				{ universeId: universe.id, storyId: story.id },
				`${story.title} - Notes`
			)
	};
});
