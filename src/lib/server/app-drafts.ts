import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { isUniqueViolation } from './db-errors.ts';
import { assistantDrafts, scenes, stories } from './db/schema.ts';
import { clientDisplayName } from '../mcp-access.ts';
import { MAX_APP_DRAFTS_WAITING } from './mcp/constants.ts';
import { clampDraftWords, isBlankDraft, MAX_DRAFT_BRIEF_CHARS } from '#lib/scene-draft';
import { wordCount } from '#lib/word-count';

// Apart from scene-drafts.ts, which reaches the Assistant's tools through its
// gateway: the tools stage these drafts.

// The statuses of a draft the writer has not decided on.
export const OPEN = ['pending', 'running', 'ready'] as const;

// The longest draft an app may stage, in characters: room for the longest
// scene a draft may be asked for.
const APP_DRAFT_MAX_CHARS = 60_000;

// A draft a connected app wrote, staged ready to read. It takes the same
// place as one the Assistant wrote: one undecided draft a scene, shown on the
// scene, and kept only by the writer (into the empty scene, or as a new scene
// after it). The caller has checked the scene is the user's and reachable.
// The app's name and host are kept on the draft (and its label in the note,
// so the card says who wrote it).
export async function stageAppDraft(
	db: Database,
	input: {
		userId: string;
		storyId: string;
		sceneId: string;
		textMd: string;
		brief: string;
		client: { name: string; host: string };
	}
): Promise<{ ok: true; draftId: string } | { ok: false; reason: string }> {
	const text = input.textMd.trim();
	if (isBlankDraft(text)) return { ok: false, reason: 'Give the text of the draft.' };
	if (text.length > APP_DRAFT_MAX_CHARS) {
		return {
			ok: false,
			reason: `That draft is too long; keep it under ${APP_DRAFT_MAX_CHARS} characters.`
		};
	}
	const waiting = {
		ok: false as const,
		reason:
			'This scene already has a draft the writer has not decided on. Stage another once they have kept or discarded it.'
	};
	const mine = and(
		eq(assistantDrafts.userId, input.userId),
		eq(assistantDrafts.sceneId, input.sceneId)
	);
	const [open] = await db
		.select({ id: assistantDrafts.id })
		.from(assistantDrafts)
		.where(and(mine, inArray(assistantDrafts.status, OPEN)))
		.limit(1);
	if (open) return waiting;
	// A ceiling on what apps leave for the writer to read in one universe.
	const [{ n }] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(assistantDrafts)
		.where(
			and(
				eq(assistantDrafts.userId, input.userId),
				eq(assistantDrafts.status, 'ready'),
				eq(assistantDrafts.source, 'app'),
				sql`${assistantDrafts.storyId} in (select ${stories.id} from ${stories} where ${stories.universeId} = (select ${stories.universeId} from ${stories} where ${stories.id} = ${input.storyId}) and ${stories.deletedAt} is null)`,
				// A draft on a scene in the trash is not waiting for anyone.
				sql`exists (select 1 from ${scenes} where ${scenes.id} = ${assistantDrafts.sceneId} and ${scenes.deletedAt} is null)`
			)
		);
	if (n >= MAX_APP_DRAFTS_WAITING) {
		return {
			ok: false,
			reason: `This universe already has ${n} drafts from apps waiting for the writer. Stage no more until they have kept or discarded some.`
		};
	}
	try {
		// In a transaction of its own, so a refused insert does not spoil one the
		// caller is already in.
		const [row] = await db.transaction((tx) =>
			tx
				.insert(assistantDrafts)
				.values({
					userId: input.userId,
					storyId: input.storyId,
					sceneId: input.sceneId,
					brief: input.brief.trim().slice(0, MAX_DRAFT_BRIEF_CHARS),
					targetWords: clampDraftWords(wordCount(text)),
					textMd: text,
					status: 'ready',
					source: 'app',
					clientName: input.client.name,
					clientHost: input.client.host,
					note: `Drafted by ${clientDisplayName({ clientName: input.client.name, host: input.client.host })}.`
				})
				.returning({ id: assistantDrafts.id })
		);
		// A failed draft of the writer's own on this scene is left where it is.
		// It is theirs to try again or discard; an app does not clear it away.
		return { ok: true, draftId: row.id };
	} catch (err) {
		// Another draft for the scene landed first.
		if (isUniqueViolation(err)) return waiting;
		throw err;
	}
}
