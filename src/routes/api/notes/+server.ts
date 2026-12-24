import { error } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { scenes, stories } from '#lib/server/db/schema';
import { createSceneNote, createStoryNote } from '#lib/server/notes';
import { rateLimitWrites } from '#lib/server/write-guard';
import { TITLE_TOO_LONG, titleTooLong } from '#lib/record-fields';
import { checkProseLength, readJson } from '#lib/server/validation';
import { isUuid } from '#lib/slug';
import { storyIsLive } from '#lib/server/universe-scope';

// The quick-note jot: creates a story note (attached to a scene when one is
// named) and saves its text in one request, so the writer never has to leave
// the editor for the Notes page.
export const POST: RequestHandler = async ({ request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const payload = await readJson<{
		storyId?: unknown;
		sceneId?: unknown;
		title?: unknown;
		bodyMd?: unknown;
	}>(request);
	const storyId = typeof payload.storyId === 'string' ? payload.storyId : '';
	if (!isUuid(storyId)) error(400, 'storyId must name a story');
	if (typeof payload.bodyMd !== 'string' || payload.bodyMd.trim() === '') {
		error(400, 'bodyMd must be a non-empty string');
	}
	checkProseLength(payload.bodyMd);
	if (typeof payload.title === 'string' && titleTooLong(payload.title, null)) {
		error(400, TITLE_TOO_LONG);
	}
	// shortcut: the trash checks below are read without a lock, so a trash
	// landing between them and the insert leaves the new note in the trash with
	// its text (restorable, nothing lost); lock the parents only if that matters.
	const [story] = await db
		.select({ id: stories.id, universeId: stories.universeId, slug: stories.slug })
		.from(stories)
		.where(and(eq(stories.id, storyId), eq(stories.ownerId, locals.user!.id), storyIsLive()));
	if (!story) error(404, 'Story not found');
	let sceneId: string | null = null;
	if (payload.sceneId !== undefined && payload.sceneId !== null) {
		if (typeof payload.sceneId !== 'string' || !isUuid(payload.sceneId)) {
			error(400, 'sceneId must name a scene');
		}
		const [scene] = await db
			.select({ id: scenes.id, deletedAt: scenes.deletedAt })
			.from(scenes)
			.where(and(eq(scenes.id, payload.sceneId), eq(scenes.storyId, story.id)));
		if (!scene) error(400, 'That scene is not in this story');
		// QuickNote reads the 409 as "offer a story note instead", keeping the text.
		if (scene.deletedAt) {
			error(409, 'That scene is in the trash. Your text is still here: save it as a story note.');
		}
		sceneId = scene.id;
	}
	// Made with its text in one transaction: no blank note, no later save to fail.
	const text = {
		title: typeof payload.title === 'string' ? payload.title : null,
		bodyMd: payload.bodyMd
	};
	const noteId = sceneId
		? await createSceneNote(db, locals.user!.id, story.universeId, story.id, sceneId, text)
		: await createStoryNote(db, locals.user!.id, story.universeId, story.id, text);
	return Response.json({ id: noteId, href: `/stories/${story.slug}/notes?note=${noteId}` });
};
