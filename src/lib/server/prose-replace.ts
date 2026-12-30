import { and, eq, isNull } from 'drizzle-orm';
import type { Database } from './auth';
import { scenes, stories } from './db/schema';
import { queueSceneMentions } from './jobs';
import { writeReplacement } from './story-replace';
import { inLiveStory } from './universe-scope.ts';
import { nameMatches, replaceWholeWord } from '#lib/prose-replace';
import { toLf } from '#lib/line-endings';
import { containsText } from './sql-like';

// Renaming an entity can sweep the old name out of the prose: count first
// so the offer says what it will touch, then replace through find and
// replace's per-scene write, so it is undoable from History.

// Live scenes in the universe whose prose contains the text at all; the
// whole-word check happens in code on this shortlist.
async function candidateScenes(db: Database, universeId: string, find: string) {
	return await db
		.select({ id: scenes.id, bodyMd: scenes.bodyMd })
		.from(scenes)
		.innerJoin(stories, eq(scenes.storyId, stories.id))
		.where(
			and(
				eq(stories.universeId, universeId),
				isNull(stories.deletedAt),
				isNull(scenes.deletedAt),
				containsText(scenes.bodyMd, find)
			)
		);
}

export type ProseMatchCount = { scenes: number; occurrences: number };

export async function countProseMatches(
	db: Database,
	universeId: string,
	find: string,
	replace: string
): Promise<ProseMatchCount> {
	const rows = await candidateScenes(db, universeId, find);
	let scenesMatched = 0;
	let occurrences = 0;
	for (const row of rows) {
		const found = nameMatches(row.bodyMd, find, replace).length;
		if (found > 0) {
			scenesMatched += 1;
			occurrences += found;
		}
	}
	return { scenes: scenesMatched, occurrences };
}

export type ProseReplaceResult = ProseMatchCount & {
	// Scenes left alone because the sweep would take them past the save limit.
	tooLong: { sceneId: string; title: string | null }[];
};

export async function replaceProse(
	db: Database,
	universeId: string,
	find: string,
	replace: string
): Promise<ProseReplaceResult> {
	const label = `Renamed "${find}" to "${replace}"`;
	// The shortlist only names the scenes worth locking; the body is read
	// again under the lock inside each transaction, never trusted from here.
	const rows = await candidateScenes(db, universeId, find);
	const result: ProseReplaceResult = { scenes: 0, occurrences: 0, tooLong: [] };
	for (const row of rows) {
		// Lock the scene row, re-read its current body, and compute and write
		// the replacement inside one transaction, so an autosave landing between
		// the shortlist read and the write is never overwritten with stale text.
		// A scene trashed meanwhile, or whose word no longer matches, is skipped.
		const changed = await db.transaction(async (tx) => {
			const [scene] = await tx
				.select({ bodyMd: scenes.bodyMd, title: scenes.title })
				.from(scenes)
				.where(and(eq(scenes.id, row.id), isNull(scenes.deletedAt), inLiveStory(scenes.storyId)))
				.for('update');
			if (!scene) return 0;
			let count = 0;
			const written = await writeReplacement(tx, row.id, scene.bodyMd, label, (markers) => {
				const replaced = replaceWholeWord(toLf(scene.bodyMd), find, replace, markers);
				count = replaced.count;
				return replaced;
			});
			if (written === 'too_long') result.tooLong.push({ sceneId: row.id, title: scene.title });
			return written === 'written' ? count : 0;
		});
		if (changed === 0) continue;
		result.scenes += 1;
		result.occurrences += changed;
		await queueSceneMentions(row.id);
	}
	return result;
}
