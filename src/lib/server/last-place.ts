import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { scenes, stories } from './db/schema.ts';
import { lastTouchedScene } from './scene-access.ts';

// Records the scene the writer has open, and where the caret is in it. A null
// offset (the scene just opened, caret not read yet) keeps the stored offset
// when the scene is the same one, and clears it otherwise. The scene must be
// a live scene of the story; returns false when it is not. Leaves the story's
// updated_at alone: reading a scene is not editing the story.
export async function rememberPlace(
	db: Database,
	storyId: string,
	sceneId: string,
	offset: number | null
): Promise<boolean> {
	const rows = await db
		.update(stories)
		.set({
			updatedAt: sql`${stories.updatedAt}`,
			lastSceneId: sceneId,
			lastSceneOffset:
				offset === null
					? sql`case when ${stories.lastSceneId} = ${sceneId}::uuid then ${stories.lastSceneOffset} end`
					: offset
		})
		.where(
			and(
				eq(stories.id, storyId),
				sql`exists (select 1 from ${scenes} where ${scenes.id} = ${sceneId}::uuid and ${scenes.storyId} = ${storyId}::uuid and ${scenes.deletedAt} is null)`
			)
		)
		.returning({ id: stories.id });
	return rows.length > 0;
}

// The scene a story opens on when none is named: the one the writer last had
// open, with the caret offset to put back, or the scene edited last when that
// one is gone (trashed, deleted, or never recorded).
export async function resumeScene(
	db: Database,
	story: { id: string; lastSceneId: string | null; lastSceneOffset: number | null }
) {
	if (story.lastSceneId) {
		const [row] = await db
			.select()
			.from(scenes)
			.where(
				and(
					eq(scenes.id, story.lastSceneId),
					eq(scenes.storyId, story.id),
					isNull(scenes.deletedAt)
				)
			);
		if (row) return { scene: row, offset: story.lastSceneOffset };
	}
	return { scene: await lastTouchedScene(db, story.id), offset: null };
}
