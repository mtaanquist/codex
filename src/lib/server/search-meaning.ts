import { and, eq, inArray } from 'drizzle-orm';
import type { MeaningResult } from '#lib/wire-types';
import type { Database } from './auth.ts';
import { stories } from './db/schema.ts';
import { embed, type EmbedDeps } from './llm/embeddings/index.ts';
import { nearestChunks } from './llm/embeddings/scene-index.ts';

// Search by meaning: the writer describes a moment, it is embedded with their
// own embeddings model, and the nearest passages in their indexed stories in
// one universe come back, one per scene.

export type { MeaningResult } from '#lib/wire-types';

// Longer than any description of a scene needs to be.
export const MEANING_QUERY_MAX = 500;
// Scenes listed, each with its nearest passage.
const SCENES = 10;
const PASSAGE_CHARS = 320;

// The passage as a result line: white space folded, cut at a word near
// PASSAGE_CHARS.
export function passageSnippet(content: string): string {
	const flat = content.replace(/\s+/g, ' ').trim();
	if (flat.length <= PASSAGE_CHARS) return flat;
	const cut = flat.slice(0, PASSAGE_CHARS);
	const space = cut.lastIndexOf(' ');
	return `${(space > PASSAGE_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()}...`;
}

// The caller checks passageSearchReady first. Throws what embed throws:
// EmbeddingsDisabledError, EmbeddingsKeyError, ModelChangedError (the settings
// moved while a request was retried), or the endpoint's own error.
// No spend meter is passed, so no spend cap applies to the search.
export async function searchByMeaning(
	db: Database,
	userId: string,
	universeId: string,
	query: string,
	opts: { signal?: AbortSignal } = {},
	deps?: EmbedDeps
): Promise<MeaningResult[]> {
	const text = query.trim();
	if (!text) return [];
	const { model, server, vectors } = await embed(db, userId, [text], { signal: opts.signal }, deps);
	const best = await nearestChunks(
		db,
		userId,
		{ universeId },
		{ model, server, vector: vectors[0] },
		SCENES,
		{ onePerScene: true }
	);
	if (best.length === 0) return [];
	const storyIds = [...new Set(best.map((c) => c.storyId))];
	const slugs = new Map(
		(
			await db
				.select({ id: stories.id, slug: stories.slug })
				.from(stories)
				.where(and(inArray(stories.id, storyIds), eq(stories.ownerId, userId)))
		).map((row) => [row.id, row.slug])
	);
	return best.flatMap((chunk) => {
		const slug = slugs.get(chunk.storyId);
		if (!slug) return [];
		return [
			{
				sceneId: chunk.sceneId,
				sceneTitle: chunk.sceneTitle,
				storyTitle: chunk.storyTitle,
				passage: passageSnippet(chunk.content),
				href: `/stories/${slug}?scene=${chunk.sceneId}`
			}
		];
	});
}
