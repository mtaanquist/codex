// Passages found by meaning for a review: where to look, what a scene's
// prompt can hold, and the lookups themselves.
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { dbNowText } from '../db-clock.ts';
import { scenes, stories, universes } from '../db/schema.ts';
import { estimateTokens } from './context/assemble.ts';
import { contextBudgetTokens, tokensForChars } from './context/budgets.ts';
import { MAX_CHUNK_CHARS } from './embeddings/chunks.ts';
import {
	relatedPassageText,
	REVIEW_RELATED_END,
	REVIEW_RELATED_HEADING,
	type RelatedPassage
} from './prompts/review.ts';
import {
	relatedBudgetTokens,
	relatedIndexReady,
	relatedPassages,
	sceneRelatedQuery
} from './enrich-context.ts';
import { PASSAGE_EMBED_TIMEOUT_MS } from '../mcp/constants.ts';
import { type ReviewCategory } from '../../review-shape.ts';
import { type GatewayDeps } from './gateway.ts';
import { type SpendMeter } from './spend.ts';
import { errorFields, logEvent } from '../log.ts';
import type { IndexScope } from './embeddings/scene-index.ts';

// Passages from other scenes help only a pass that can raise continuity: the
// general pass, or one with the lore category. A queries pass checks against
// the real world or canon, not the other scenes.
export function sendsRelated(categories: ReviewCategory[]): boolean {
	return categories.length === 0 || categories.includes('lore');
}

// Where a pass looks for related passages: the whole universe, or only the
// story when it sits in the owner's standalone universe, which holds one-off
// stories that have nothing to do with each other. Null when there is nowhere
// to look (a story that is gone, or a universe pass over a standalone one).
type RelatedWhere = { universeId: string; scope: IndexScope };

export async function relatedWhere(
	db: Database,
	scope: { storyId: string } | { universeId: string }
): Promise<RelatedWhere | null> {
	const [row] = await db
		.select({ universeId: universes.id, standalone: universes.standalone })
		.from(universes)
		.where(
			'storyId' in scope
				? eq(
						universes.id,
						sql`(select ${stories.universeId} from ${stories} where ${stories.id} = ${scope.storyId})`
					)
				: eq(universes.id, scope.universeId)
		);
	if (!row) return null;
	// Passages found here are shown to the review as evidence, so for a book
	// of a series the later books stay out: they have not happened yet for it.
	if (!row.standalone) {
		return {
			universeId: row.universeId,
			scope:
				'storyId' in scope
					? { universeId: row.universeId, canonFor: scope.storyId }
					: { universeId: row.universeId }
		};
	}
	return 'storyId' in scope ? { universeId: row.universeId, scope } : null;
}

// The heading and closing line of the passages block, which a confirm round's
// leftover budget pays for on top of the passages.
export const RELATED_FRAME_TOKENS = estimateTokens(
	`${REVIEW_RELATED_HEADING}\n\n${REVIEW_RELATED_END}`
);
// Below this (one whole passage and its markers) a pass does not ask for
// passages, since none would fit.
export const MIN_RELATED_TOKENS = tokensForChars(MAX_CHUNK_CHARS) + 32;

// A passage as a lookup returns it: with the id of the scene it is from.
type FoundPassage = RelatedPassage & { id: string };

// What a run has looked up by meaning: the passages each scene was sent, with
// the database time just before the lookup, and whether the lookups are off
// for the rest of the run because one failed or timed out, so a stalled
// embeddings server holds up one request, not each.
export type RelatedRun = {
	byScene: Map<string, { passages: FoundPassage[]; at: string }>;
	off: boolean;
};

export function newRelatedRun(): RelatedRun {
	return { byScene: new Map(), off: false };
}

// relatedWhere for a lookup: a database error leaves the passages out, as a
// failed lookup does, and turns the run's lookups off, rather than failing the
// pass.
export async function lookupWhere(
	db: Database,
	scope: { storyId: string } | { universeId: string },
	run: RelatedRun,
	userId: string
): Promise<RelatedWhere | null> {
	if (run.off) return null;
	try {
		return await relatedWhere(db, scope);
	} catch (err) {
		logEvent('warn', 'assistant.review_related_failed', { userId, ...errorFields(err) });
		run.off = true;
		return null;
	}
}

// Whether any of these scenes was edited or deleted since at, so passages
// taken from them may no longer read as they did. Known gap: a save stamps
// updated_at with its transaction's start, so one that started before at and
// committed after the lookup read the old text is not seen here. The window is
// one save's length, and the next run looks the passages up afresh.
async function scenesChangedSince(db: Database, ids: string[], at: string): Promise<boolean> {
	if (ids.length === 0) return false;
	const unique = [...new Set(ids)];
	const [row] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(scenes)
		.where(
			and(
				inArray(scenes.id, unique),
				isNull(scenes.deletedAt),
				sql`${scenes.updatedAt} <= ${at}::timestamptz`
			)
		);
	return (row?.n ?? 0) < unique.length;
}

// Passages closest in meaning to query, from scenes not in the request, when
// the universe has a finished index on the writer's current embeddings model
// and server; none otherwise. One embeddings request, on the pass's meter. A
// failure leaves them out rather than failing the pass (see relatedPassages).
// The index covers only the writer's own live, unmuted stories, and only
// passages of a scene as it is now are used, so a contradiction since fixed is
// not shown as evidence. One per scene, so a long scene cannot fill them.
export async function reviewRelated(
	db: Database,
	opts: {
		userId: string;
		where: RelatedWhere | null;
		query: string;
		exclude: string[];
		budgetTokens: number;
		run: RelatedRun;
		meter?: SpendMeter;
		signal?: AbortSignal;
	},
	deps: GatewayDeps
): Promise<FoundPassage[]> {
	if (!opts.where || opts.run.off) return [];
	return await relatedPassages(
		db,
		{
			userId: opts.userId,
			scope: opts.where.scope,
			universeId: opts.where.universeId,
			query: opts.query,
			exclude: new Set(opts.exclude),
			budgetTokens: opts.budgetTokens,
			meter: opts.meter,
			signal: opts.signal,
			feature: 'review',
			embedTimeoutMs: deps.embedTimeoutMs ?? PASSAGE_EMBED_TIMEOUT_MS,
			onePerScene: true,
			currentOnly: true,
			// Each passage with its markers and the blank line before it.
			passageTokens: (passage) => estimateTokens(relatedPassageText(passage)) + 1,
			onFailure: () => {
				opts.run.off = true;
			}
		},
		deps.embeddings
	);
}

// What a scene pass may spend on passages: a quarter of the context budget, or
// 0 when that cannot fit even one passage (a small context window).
function sceneRelatedBudget(contextWindow: number | undefined): number {
	const budget = relatedBudgetTokens(contextBudgetTokens(contextWindow));
	return budget < MIN_RELATED_TOKENS ? 0 : budget;
}

// The most a scene pass of these categories may spend on passages found by
// meaning, for the estimate: their budget and framing when the pass asks for
// them, one fits, and the story's universe has a finished index, otherwise 0.
export async function sceneRelatedTokens(
	db: Database,
	opts: {
		userId: string;
		storyId: string;
		categories: ReviewCategory[];
		contextWindow: number | undefined;
	}
): Promise<number> {
	if (!sendsRelated(opts.categories)) return 0;
	const budget = sceneRelatedBudget(opts.contextWindow);
	if (budget === 0) return 0;
	const where = await relatedWhere(db, { storyId: opts.storyId });
	if (!where || !(await relatedIndexReady(db, opts.userId, where.universeId))) return 0;
	return budget + RELATED_FRAME_TOKENS;
}

// The passages a scene pass sends: the closest to the scene itself, within a
// quarter of the context budget. A run passes related, so a scene reviewed
// again after a budget stop in the same run reuses what its first pass found
// instead of asking the embeddings model again, unless a scene those passages
// came from has been edited since.
export async function sceneRelated(
	db: Database,
	opts: {
		userId: string;
		storyId: string;
		sceneId: string;
		contextWindow: number | undefined;
		run: RelatedRun;
		meter?: SpendMeter;
		signal?: AbortSignal;
	},
	deps: GatewayDeps
): Promise<RelatedPassage[]> {
	const budgetTokens = sceneRelatedBudget(opts.contextWindow);
	if (budgetTokens === 0) return [];
	const known = opts.run.byScene.get(opts.sceneId);
	if (
		known &&
		!(await scenesChangedSince(
			db,
			known.passages.map((p) => p.id),
			known.at
		))
	) {
		return known.passages;
	}
	const at = await dbNowText(db);
	const [row] = await db
		.select({ title: scenes.title, summaryMd: scenes.summaryMd, bodyMd: scenes.bodyMd })
		.from(scenes)
		.where(eq(scenes.id, opts.sceneId));
	const found = row
		? await reviewRelated(
				db,
				{
					userId: opts.userId,
					where: await lookupWhere(db, { storyId: opts.storyId }, opts.run, opts.userId),
					query: sceneRelatedQuery(row),
					exclude: [opts.sceneId],
					budgetTokens,
					run: opts.run,
					meter: opts.meter,
					signal: opts.signal
				},
				deps
			)
		: [];
	opts.run.byScene.set(opts.sceneId, { passages: found, at });
	return found;
}
