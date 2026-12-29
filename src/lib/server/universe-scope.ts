// The trash rules, and the one for open review links, for lookups that do not go through ownedStory or
// ownedUniverse. Trashing a universe or a story only stamps its deleted_at, so
// any query that reaches a story, scene, or entity by id must also check that
// its universe (and, for story content, its story) is live. Worker-safe:
// nothing here touches $env.
import { and, eq, gt, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Database } from './auth.ts';
import { notes, reviewInvitations, stories, universes } from './db/schema.ts';

/** A where-clause condition: the universe this column points at is not in the
 * trash. A correlated subquery, so it needs no join and works whatever the
 * outer query already joins. */
export function inLiveUniverse(universeId: AnyPgColumn): SQL {
	return sql`exists (select 1 from ${universes} where ${universes.id} = ${universeId} and ${universes.deletedAt} is null)`;
}

/** The universe if the user owns it and it is live, or, with deleted: true,
 * if the user owns it and it is in the trash. */
export async function ownedUniverseRow(
	db: Database,
	userId: string,
	universeId: string,
	options: { deleted?: boolean } = {}
): Promise<{ id: string } | null> {
	const [row] = await db
		.select({ id: universes.id })
		.from(universes)
		.where(
			and(
				eq(universes.id, universeId),
				eq(universes.ownerId, userId),
				options.deleted ? isNotNull(universes.deletedAt) : isNull(universes.deletedAt)
			)
		);
	return row ?? null;
}

/** A where-clause condition: the Assistant is not muted on this story. Its
 * prose stays out of universe-wide Assistant work (chat tools, context,
 * continuity, enrichment, arcs) as well as its own surfaces. */
export function storyAssistantOn(): SQL {
	return sql`not (${stories.llmConfig} @> '{"enabled": false}'::jsonb)`;
}

/** Which of these stories the Assistant may still read. A long universe-wide
 * run asks again before each part, since a story may be muted or trashed
 * after it began. */
export async function assistantReadable(
	db: Pick<Database, 'select'>,
	storyIds: string[]
): Promise<Set<string>> {
	const rows = await db
		.select({ id: stories.id })
		.from(stories)
		.where(and(inArray(stories.id, storyIds), storyIsLive(), storyAssistantOn()));
	return new Set(rows.map((row) => row.id));
}

/** Whether the story and its universe are live, read in a statement of its
 * own: taken after a row lock, it sees a trash that committed while the lock
 * was awaited, which a condition in the locking statement would not. It
 * narrows the race with a story or universe trash but does not close it: a
 * trash takes no scene lock, so one may still commit just after this check. */
export async function storyLive(tx: Pick<Database, 'select'>, storyId: string): Promise<boolean> {
	const [row] = await tx
		.select({ id: stories.id })
		.from(stories)
		.where(and(eq(stories.id, storyId), storyIsLive()));
	return !!row;
}

/** A where-clause condition for a query with stories in its FROM: the story
 * is not in the trash and neither is its universe. */
export function storyIsLive(): SQL {
	return sql`(${stories.deletedAt} is null and ${inLiveUniverse(stories.universeId)})`;
}

/** A where-clause condition: the story this column points at is live and so
 * is its universe. Aliased tables keep the correlation safe when the outer
 * query also reads stories. */
export function inLiveStory(storyId: AnyPgColumn): SQL {
	return sql`exists (select 1 from stories live_story join universes live_universe on live_universe.id = live_story.universe_id where live_story.id = ${storyId} and live_story.deleted_at is null and live_universe.deleted_at is null)`;
}

/** A where-clause condition for a query with notes in its FROM: the universe
 * and the story the note belongs to, if any, are live. */
export function noteIsLive(): SQL {
	return sql`((${notes.universeId} is null or ${inLiveUniverse(notes.universeId)}) and (${notes.storyId} is null or ${inLiveStory(notes.storyId)}))`;
}

/** A where-clause condition for a query with reviewInvitations in its FROM: the
 * link is neither revoked nor expired. */
export function invitationIsOpen(): SQL | undefined {
	return and(
		isNull(reviewInvitations.revokedAt),
		or(isNull(reviewInvitations.expiresAt), gt(reviewInvitations.expiresAt, sql`now()`))
	);
}
