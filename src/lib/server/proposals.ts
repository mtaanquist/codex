import { and, asc, count, eq, isNull, ne, sql } from 'drizzle-orm';
import type { ActionFailure } from './action-result.ts';
import type { Database } from './auth.ts';
import { createStoryEntity } from './create-entity.ts';
import { entryNamed } from './entity-lookups.ts';
import { changesWaiting, listEntityChanges, type EntityChangeView } from './entity-suggestions.ts';
import { foldedSql } from './sql-like.ts';
import { nameKey } from '../fold-quotes.ts';
import {
	assistantDrafts,
	entityProposals,
	entitySuggestions,
	sceneSplitProposals,
	sceneSummaryProposals,
	scenes,
	stories,
	users
} from './db/schema.ts';
import { clientDisplayName } from '../mcp-access.ts';
import { normaliseAssistantName } from './llm/prompts/persona.ts';
import type { ClientAuthor, MachineAuthor } from './review.ts';
import { locateSplitInStory, splitScene } from './scene-split-merge.ts';
import { ownedUniverseRow, storyIsLive } from './universe-scope.ts';
import { BY_ASSISTANT, recordActivityEvent } from './activity-events.ts';
import { isUniqueViolation } from './db-errors.ts';
import { locateSplitBefore } from '../scene-split-locate.ts';
import { textHash } from '../text-hash.ts';
import { toLf } from '../line-endings.ts';
import { MAX_TITLE } from '../record-fields.ts';

// Things the Assistant or a connected app proposed that are not a note on a
// scene: an entry the universe may be missing, a change to one it has (see
// entity-suggestions.ts), a scene summary, and (from an app) a scene split. They wait in the universe's Suggestions until the writer decides.
// Staging creates and changes nothing of the writer's own; accepting runs the
// same create or split the app runs for the writer's own click. Every query
// is scoped to the owner.

export type ProposedKind = 'character' | 'place' | 'lore';
export const PROPOSAL_KIND_LABEL: Record<ProposedKind, string> = {
	character: 'character',
	place: 'place',
	lore: 'lore entry'
};

const DESCRIPTION_MAX = 2000;
const SEEN_IN_MAX = 500;
const RATIONALE_MAX = 1000;
// The longest opening passage a split proposal keeps.
const BEFORE_MAX = 2000;
// The most undecided proposals one program may have waiting: entries per
// universe, splits per scene. Past that it stages nothing more until the
// writer has decided on some.
export const MAX_ENTITY_PROPOSALS_WAITING = 50;
export const MAX_SPLIT_PROPOSALS_WAITING = 5;
// And the scenes of a universe with a suggested summary of its waiting.
const MAX_SUMMARY_PROPOSALS_WAITING = 50;
const SUMMARY_MAX = 2000;

// nameRefused: the refusal is about the name itself (taken, waiting, or
// turned down before), which an outside app is not told apart.
type Staged = { ok: true; id: string } | { ok: false; reason: string; nameRefused?: true };

type AppAuthor = { client: ClientAuthor };

// The app's id and its label, copied so the label outlives the client row.
function appColumns(author: AppAuthor) {
	return {
		clientId: author.client.id,
		fromName: clientDisplayName({ clientName: author.client.name, host: author.client.host })
	};
}

// Stages a suggested new entry. The caller has checked the universe is the
// owner's. Refused for a name the universe already has (as a name, an alias
// or a keyword), one already waiting, and one the writer dismissed before, so
// a program that asks again and again adds nothing.
export async function stageEntityProposal(
	db: Database,
	input: {
		ownerId: string;
		universeId: string;
		kind: string;
		name: string;
		description?: string;
		seenIn?: string;
		author: MachineAuthor;
	}
): Promise<Staged> {
	if (!(input.kind in PROPOSAL_KIND_LABEL)) {
		return { ok: false, reason: 'The kind must be character, place or lore.' };
	}
	const kind = input.kind as ProposedKind;
	const name = input.name.replace(/\s+/g, ' ').trim();
	if (!name) return { ok: false, reason: 'Give the name of the entry.' };
	if (name.length > MAX_TITLE) {
		return { ok: false, reason: 'That name is too long.' };
	}
	if (await entryNamed(db, input.universeId, name)) {
		return {
			ok: false,
			nameRefused: true,
			reason: `This universe already has an entry named "${name}", or one that lists it as another name. Do not suggest it again.`
		};
	}
	const earlier = await db
		.select({ status: entityProposals.status })
		.from(entityProposals)
		.where(
			and(
				eq(entityProposals.universeId, input.universeId),
				sql`lower(${foldedSql(entityProposals.name)}) = ${nameKey(name)}`
			)
		);
	const waitingAlready = {
		ok: false as const,
		nameRefused: true as const,
		reason: `"${name}" is already suggested and waiting for the writer.`
	};
	if (earlier.some((row) => row.status === 'pending')) return waitingAlready;
	if (earlier.some((row) => row.status === 'dismissed')) {
		return {
			ok: false,
			nameRefused: true,
			reason: `The writer has turned down "${name}" before. Do not suggest it again.`
		};
	}
	const [waiting] = await db
		.select({ n: count() })
		.from(entityProposals)
		.where(
			and(
				eq(entityProposals.universeId, input.universeId),
				eq(entityProposals.status, 'pending'),
				'client' in input.author
					? eq(entityProposals.clientId, input.author.client.id)
					: eq(entityProposals.assistant, true)
			)
		);
	if (waiting.n >= MAX_ENTITY_PROPOSALS_WAITING) {
		return {
			ok: false,
			reason: `This universe already has ${waiting.n} of your suggested entries waiting for the writer. Suggest no more until they have decided on some.`
		};
	}
	try {
		// In a transaction of its own, so a refused insert does not spoil one the
		// caller is already in.
		const [row] = await db.transaction((tx) =>
			tx
				.insert(entityProposals)
				.values({
					ownerId: input.ownerId,
					universeId: input.universeId,
					kind,
					name,
					descriptionMd: input.description?.trim().slice(0, DESCRIPTION_MAX) || null,
					seenIn: input.seenIn?.trim().slice(0, SEEN_IN_MAX) || null,
					...('client' in input.author ? appColumns(input.author) : { assistant: true })
				})
				.returning({ id: entityProposals.id })
		);
		return { ok: true, id: row.id };
	} catch (err) {
		// The same name was suggested at the same moment and landed first (see
		// entity_proposals_pending_name_idx).
		if (isUniqueViolation(err)) return waitingAlready;
		throw err;
	}
}

// Stages a scene split an app proposed. The caller has checked the scene is
// the owner's and reachable, and passes its text. The opening passage must be
// found once in the scene, as the confirm will look for it.
export async function stageSplitProposal(
	db: Database,
	input: {
		ownerId: string;
		storyId: string;
		sceneId: string;
		bodyMd: string;
		before: string;
		rationale: string;
		// Only an app: in the app itself a split proposal is a card in the chat.
		author: AppAuthor;
	}
): Promise<Staged> {
	if (input.before.length > BEFORE_MAX) {
		return {
			ok: false,
			reason: 'Quote only the opening words of the new scene, not the whole of it.'
		};
	}
	const location = locateSplitBefore(toLf(input.bodyMd), toLf(input.before));
	if (!location.ok) return { ok: false, reason: location.reason };
	const mine = and(
		eq(sceneSplitProposals.sceneId, input.sceneId),
		eq(sceneSplitProposals.status, 'pending'),
		eq(sceneSplitProposals.clientId, input.author.client.id)
	);
	const open = await db
		.select({ before: sceneSplitProposals.before })
		.from(sceneSplitProposals)
		.where(mine);
	const proposedAlready = {
		ok: false as const,
		reason: 'You have already proposed this split; it is waiting for the writer.'
	};
	if (open.some((row) => row.before === input.before)) return proposedAlready;
	if (open.length >= MAX_SPLIT_PROPOSALS_WAITING) {
		return {
			ok: false,
			reason: `This scene already has ${open.length} of your split proposals waiting for the writer. Propose no more until they have decided on some.`
		};
	}
	try {
		const [row] = await db.transaction((tx) =>
			tx
				.insert(sceneSplitProposals)
				.values({
					ownerId: input.ownerId,
					storyId: input.storyId,
					sceneId: input.sceneId,
					before: input.before,
					rationale: input.rationale.trim().slice(0, RATIONALE_MAX),
					...appColumns(input.author)
				})
				.returning({ id: sceneSplitProposals.id })
		);
		return { ok: true, id: row.id };
	} catch (err) {
		// The same split, proposed at the same moment, landed first (see
		// scene_split_proposals_pending_idx).
		if (isUniqueViolation(err)) return proposedAlready;
		throw err;
	}
}

// Stages a new summary for a scene as it stands now, in place of one the same
// program has waiting there. The caller has checked the scene is the owner's
// and reachable.
export async function stageSummaryProposal(
	db: Database,
	input: {
		ownerId: string;
		sceneId: string;
		summary: string;
		// The textHash of the scene's text it was written from.
		version: string;
		author: MachineAuthor;
	}
): Promise<{ ok: true } | { ok: false; reason: string; turnedDown?: true }> {
	const summary = toLf(input.summary).trim();
	if (!summary) return { ok: false, reason: 'Give the text of the summary.' };
	if (summary.length > SUMMARY_MAX) {
		return { ok: false, reason: `That is too long; keep it under ${SUMMARY_MAX} characters.` };
	}
	const client = 'client' in input.author ? input.author.client : null;
	return await db.transaction(async (tx) => {
		// Locked, so two calls sent together cannot both leave one waiting.
		const [scene] = await tx
			.select({
				bodyMd: scenes.bodyMd,
				summaryMd: scenes.summaryMd,
				universeId: stories.universeId
			})
			.from(scenes)
			.innerJoin(stories, eq(scenes.storyId, stories.id))
			.where(eq(scenes.id, input.sceneId))
			.for('update', { of: scenes });
		if (!scene?.bodyMd.trim()) {
			return { ok: false, reason: 'That scene has no text to summarise.' };
		}
		if (textHash(scene.bodyMd) !== input.version) {
			return {
				ok: false,
				reason:
					'The text of the scene is not the one with that version. Read it again with get_scene and give the version it shows.'
			};
		}
		const fromAuthor = and(
			eq(sceneSummaryProposals.ownerId, input.ownerId),
			client
				? eq(sceneSummaryProposals.clientId, client.id)
				: isNull(sceneSummaryProposals.fromName)
		);
		const [dismissed] = await tx
			.select({ id: sceneSummaryProposals.id })
			.from(sceneSummaryProposals)
			.where(
				and(
					fromAuthor,
					eq(sceneSummaryProposals.sceneId, input.sceneId),
					eq(sceneSummaryProposals.status, 'dismissed'),
					eq(sceneSummaryProposals.summaryMd, summary)
				)
			)
			.limit(1);
		if (dismissed) {
			return {
				ok: false,
				reason: 'The writer has turned that summary down before. Do not suggest it again.',
				turnedDown: true
			};
		}
		const mine = and(fromAuthor, eq(sceneSummaryProposals.status, 'pending'));
		const [waiting] = await tx
			.select({ n: count() })
			.from(sceneSummaryProposals)
			.innerJoin(scenes, eq(sceneSummaryProposals.sceneId, scenes.id))
			.innerJoin(stories, eq(scenes.storyId, stories.id))
			.where(
				and(
					mine,
					ne(sceneSummaryProposals.sceneId, input.sceneId),
					summaryWaiting(input.ownerId, scene.universeId)
				)
			);
		if (waiting.n >= MAX_SUMMARY_PROPOSALS_WAITING) {
			return {
				ok: false,
				reason: `This universe already has ${waiting.n} of your suggested summaries waiting for the writer. Suggest no more until they have decided on some.`
			};
		}
		await tx
			.delete(sceneSummaryProposals)
			.where(and(mine, eq(sceneSummaryProposals.sceneId, input.sceneId)));
		await tx.insert(sceneSummaryProposals).values({
			ownerId: input.ownerId,
			sceneId: input.sceneId,
			summaryMd: summary,
			// Copied in SQL, which keeps the microseconds a Date drops.
			sceneUpdatedAt: sql`(select ${scenes.updatedAt} from ${scenes} where ${scenes.id} = ${input.sceneId})`,
			...(client && appColumns({ client }))
		});
		return { ok: true };
	});
}

// The suggested summaries waiting for the writer, on live scenes of live
// stories. Read with the scene and its story joined.
const summaryWaiting = (ownerId: string, universeId?: string) =>
	and(
		eq(sceneSummaryProposals.ownerId, ownerId),
		eq(sceneSummaryProposals.status, 'pending'),
		eq(stories.ownerId, ownerId),
		storyIsLive(),
		isNull(scenes.deletedAt),
		universeId ? eq(stories.universeId, universeId) : undefined
	);

const writersOwnSummary = sql<boolean>`${scenes.summaryGeneratedAt} is null and btrim(coalesce(${scenes.summaryMd}, '')) <> ''`;

const listSummaryProposals = (db: Database, ownerId: string, universeId: string) =>
	db
		.select({
			id: sceneSummaryProposals.id,
			storyId: stories.id,
			storyTitle: stories.title,
			sceneId: scenes.id,
			sceneTitle: scenes.title,
			summary: sceneSummaryProposals.summaryMd,
			// The scene's summary now, and whether the writer wrote it.
			current: sql<string>`coalesce(${scenes.summaryMd}, '')`,
			writersOwn: writersOwnSummary,
			sceneChanged: sql<boolean>`${scenes.updatedAt} > ${sceneSummaryProposals.sceneUpdatedAt}`,
			from: sceneSummaryProposals.fromName,
			// The same for a newer suggestion that takes this one's place: a program has
			// one waiting per scene. An app that is gone sends no more, so its id does.
			slot: sql<string>`concat(${scenes.id}, ' ', coalesce(${sceneSummaryProposals.clientId}, case when ${sceneSummaryProposals.fromName} is not null then ${sceneSummaryProposals.id} end))`
		})
		.from(sceneSummaryProposals)
		.innerJoin(scenes, eq(sceneSummaryProposals.sceneId, scenes.id))
		.innerJoin(stories, eq(scenes.storyId, stories.id))
		.where(summaryWaiting(ownerId, universeId))
		.orderBy(asc(sceneSummaryProposals.createdAt));
type SummaryProposalView = Awaited<ReturnType<typeof listSummaryProposals>>[number];

export type EntityProposalView = {
	id: string;
	kind: ProposedKind;
	name: string;
	description: string | null;
	seenIn: string | null;
	from: string;
};
export type SplitProposalView = {
	id: string;
	storyId: string;
	storyTitle: string;
	sceneId: string;
	sceneTitle: string | null;
	before: string;
	rationale: string;
	from: string;
};

// A draft an app staged on a scene, waiting on that scene to be kept or
// discarded. Listed here too so the writer finds it from the universe.
export type AppDraftView = {
	id: string;
	storyId: string;
	storyTitle: string;
	sceneId: string;
	sceneTitle: string | null;
	// "Drafted by <app>."
	note: string | null;
};

// Only drafts on live scenes of live stories wait for anyone (the same rule
// as the ceiling in stageAppDraft).
const appDraftWaiting = (ownerId: string) =>
	and(
		eq(assistantDrafts.userId, ownerId),
		eq(assistantDrafts.status, 'ready'),
		eq(assistantDrafts.source, 'app'),
		isNull(scenes.deletedAt),
		eq(stories.ownerId, ownerId),
		storyIsLive()
	);

async function assistantName(db: Database, ownerId: string): Promise<string> {
	const [row] = await db
		.select({ llmConfig: users.llmConfig })
		.from(users)
		.where(eq(users.id, ownerId));
	const raw = (row?.llmConfig ?? {}) as { assistantName?: unknown };
	return normaliseAssistantName(raw.assistantName) || 'Assistant';
}

// What waits for the writer in one universe, oldest first. A split proposal
// on a scene or story in the trash is not listed.
export async function listProposals(
	db: Database,
	ownerId: string,
	universeId: string
): Promise<{
	entities: EntityProposalView[];
	changes: (EntityChangeView & { from: string })[];
	summaries: (SummaryProposalView & { from: string })[];
	splits: SplitProposalView[];
	drafts: AppDraftView[];
}> {
	const entityRows = await db
		.select()
		.from(entityProposals)
		.where(
			and(
				eq(entityProposals.ownerId, ownerId),
				eq(entityProposals.universeId, universeId),
				eq(entityProposals.status, 'pending')
			)
		)
		.orderBy(asc(entityProposals.createdAt));
	const splitRows = await db
		.select({
			proposal: sceneSplitProposals,
			storyTitle: stories.title,
			sceneTitle: scenes.title
		})
		.from(sceneSplitProposals)
		.innerJoin(scenes, eq(sceneSplitProposals.sceneId, scenes.id))
		.innerJoin(stories, eq(scenes.storyId, stories.id))
		.where(
			and(
				eq(sceneSplitProposals.ownerId, ownerId),
				eq(sceneSplitProposals.status, 'pending'),
				eq(stories.universeId, universeId),
				eq(stories.ownerId, ownerId),
				storyIsLive(),
				isNull(scenes.deletedAt)
			)
		)
		.orderBy(asc(sceneSplitProposals.createdAt));
	const drafts = await db
		.select({
			id: assistantDrafts.id,
			storyId: stories.id,
			storyTitle: stories.title,
			sceneId: scenes.id,
			sceneTitle: scenes.title,
			note: assistantDrafts.note
		})
		.from(assistantDrafts)
		.innerJoin(scenes, eq(assistantDrafts.sceneId, scenes.id))
		.innerJoin(stories, eq(scenes.storyId, stories.id))
		.where(and(appDraftWaiting(ownerId), eq(stories.universeId, universeId)))
		.orderBy(asc(assistantDrafts.createdAt));
	const changeRows = await listEntityChanges(db, ownerId, universeId);
	const summaryRows = await listSummaryProposals(db, ownerId, universeId);
	const assistant =
		entityRows.some((row) => row.assistant) ||
		[...changeRows, ...summaryRows].some((row) => !row.from)
			? await assistantName(db, ownerId)
			: 'Assistant';
	return {
		entities: entityRows.map((row) => ({
			id: row.id,
			kind: row.kind,
			name: row.name,
			description: row.descriptionMd,
			seenIn: row.seenIn,
			from: row.assistant ? assistant : (row.fromName ?? 'A connected app')
		})),
		changes: changeRows.map((row) => ({ ...row, from: row.from ?? assistant })),
		summaries: summaryRows.map((row) => ({ ...row, from: row.from ?? assistant })),
		splits: splitRows.map(({ proposal, storyTitle, sceneTitle }) => ({
			id: proposal.id,
			// The scene's story now, which is where the split would land.
			storyId: proposal.storyId,
			storyTitle,
			sceneId: proposal.sceneId,
			sceneTitle,
			before: proposal.before,
			rationale: proposal.rationale,
			from: proposal.fromName ?? 'A connected app'
		})),
		drafts
	};
}

// How many things wait for the writer in each of their universes: suggested
// entries, changes to entries, scene summaries, proposed splits and drafts from apps, by the rules listProposals
// lists them by. Universes with nothing waiting are left out. With a
// universeId, only that universe is counted (a Plan page's sidebar).
export async function countProposals(
	db: Database,
	ownerId: string,
	universeId?: string
): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	const add = (rows: { universeId: string; n: number }[]) => {
		for (const { universeId, n } of rows) counts.set(universeId, (counts.get(universeId) ?? 0) + n);
	};
	add(
		await db
			.select({ universeId: entityProposals.universeId, n: count() })
			.from(entityProposals)
			.where(
				and(
					eq(entityProposals.ownerId, ownerId),
					eq(entityProposals.status, 'pending'),
					universeId ? eq(entityProposals.universeId, universeId) : undefined
				)
			)
			.groupBy(entityProposals.universeId)
	);
	add(
		await db
			// Never null: changesWaiting takes only the rows with a universe.
			.select({ universeId: sql<string>`${entitySuggestions.universeId}`, n: count() })
			.from(entitySuggestions)
			.where(changesWaiting(ownerId, universeId))
			.groupBy(entitySuggestions.universeId)
	);
	add(
		await db
			.select({ universeId: stories.universeId, n: count() })
			.from(sceneSummaryProposals)
			.innerJoin(scenes, eq(sceneSummaryProposals.sceneId, scenes.id))
			.innerJoin(stories, eq(scenes.storyId, stories.id))
			.where(summaryWaiting(ownerId, universeId))
			.groupBy(stories.universeId)
	);
	add(
		await db
			.select({ universeId: stories.universeId, n: count() })
			.from(sceneSplitProposals)
			.innerJoin(scenes, eq(sceneSplitProposals.sceneId, scenes.id))
			.innerJoin(stories, eq(scenes.storyId, stories.id))
			.where(
				and(
					eq(sceneSplitProposals.ownerId, ownerId),
					eq(sceneSplitProposals.status, 'pending'),
					eq(stories.ownerId, ownerId),
					storyIsLive(),
					isNull(scenes.deletedAt),
					universeId ? eq(stories.universeId, universeId) : undefined
				)
			)
			.groupBy(stories.universeId)
	);
	add(
		await db
			.select({ universeId: stories.universeId, n: count() })
			.from(assistantDrafts)
			.innerJoin(scenes, eq(assistantDrafts.sceneId, scenes.id))
			.innerJoin(stories, eq(scenes.storyId, stories.id))
			.where(
				and(appDraftWaiting(ownerId), universeId ? eq(stories.universeId, universeId) : undefined)
			)
			.groupBy(stories.universeId)
	);
	return counts;
}

const GONE: ActionFailure = {
	ok: false,
	code: 'not_found',
	reason: 'That suggestion is no longer there.'
};

// The writer's decision on a suggested entry, made on the page of the
// universe it was suggested for: a proposal of another universe is not found,
// and nothing is decided. Accepting creates the entry in that universe as the
// Plan sidebar does (a lore entry files under the universe's first category),
// with the description as its summary.
export async function decideEntityProposal(
	db: Database,
	ownerId: string,
	universeId: string,
	proposalId: string,
	decision: 'accept' | 'dismiss'
): Promise<{ ok: true; entityId: string | null } | ActionFailure> {
	return await db.transaction(async (tx) => {
		const [proposal] = await tx
			.select()
			.from(entityProposals)
			.where(
				and(
					eq(entityProposals.id, proposalId),
					eq(entityProposals.ownerId, ownerId),
					eq(entityProposals.universeId, universeId),
					eq(entityProposals.status, 'pending')
				)
			)
			.for('update');
		if (!proposal) return GONE;
		if (!(await ownedUniverseRow(tx, ownerId, proposal.universeId))) return GONE;
		const settle = (status: 'accepted' | 'dismissed', entityId: string | null) =>
			tx
				.update(entityProposals)
				.set({ status, entityId, decidedAt: sql`now()` })
				.where(eq(entityProposals.id, proposal.id));
		if (decision === 'dismiss') {
			await settle('dismissed', null);
			return { ok: true, entityId: null };
		}
		// The name may have been taken since it was suggested.
		if (await entryNamed(tx, proposal.universeId, proposal.name)) {
			return {
				ok: false,
				code: 'conflict',
				reason: `This universe now has an entry named "${proposal.name}". Dismiss the suggestion.`
			};
		}
		const itemKind = proposal.kind === 'lore' ? 'lore_entry' : proposal.kind;
		const created = await createStoryEntity(
			tx,
			{ universeId: proposal.universeId, ownerId },
			itemKind,
			proposal.name,
			{ summaryMd: proposal.descriptionMd ?? undefined }
		);
		if (!created.ok) return created;
		const entityId = created.id;
		await settle('accepted', entityId);
		await recordActivityEvent(tx, {
			...(proposal.assistant ? BY_ASSISTANT : { actor: 'app', actorName: proposal.fromName }),
			action: 'created',
			itemKind,
			itemId: entityId
		});
		return { ok: true, entityId };
	});
}

// What the writer is told when the split point can no longer be placed. The
// locating code words its failures for the program that proposed ("include
// more surrounding text"); none of that is something the writer can act on.
const SPLIT_STALE: ActionFailure = {
	ok: false,
	code: 'conflict',
	reason:
		'The scene has changed since this was proposed, so it cannot be split here. Dismiss the proposal.'
};

// The writer's decision on a proposed split, made on the page of the universe
// its story is in: a proposal of another universe is not found, and nothing
// is decided. Confirming finds the passage in the story as it now stands (it
// may have moved to another scene) and runs the normal split; the proposal is
// settled only once the split has landed. Returns the scenes to scan for
// mentions.
export async function decideSplitProposal(
	db: Database,
	ownerId: string,
	universeId: string,
	proposalId: string,
	decision: 'confirm' | 'dismiss'
): Promise<{ ok: true; splitSceneId: string | null; newSceneId: string | null } | ActionFailure> {
	const [found] = await db
		.select({ proposal: sceneSplitProposals })
		.from(sceneSplitProposals)
		.innerJoin(stories, eq(sceneSplitProposals.storyId, stories.id))
		.where(
			and(
				eq(sceneSplitProposals.id, proposalId),
				eq(sceneSplitProposals.ownerId, ownerId),
				eq(sceneSplitProposals.status, 'pending'),
				eq(stories.universeId, universeId),
				eq(stories.ownerId, ownerId)
			)
		);
	if (!found) return GONE;
	const { proposal } = found;
	const settle = (status: 'confirmed' | 'dismissed') =>
		db
			.update(sceneSplitProposals)
			.set({ status, decidedAt: sql`now()` })
			.where(
				and(eq(sceneSplitProposals.id, proposal.id), eq(sceneSplitProposals.status, 'pending'))
			)
			.returning({ id: sceneSplitProposals.id });
	if (decision === 'dismiss') {
		await settle('dismissed');
		return { ok: true, splitSceneId: null, newSceneId: null };
	}
	const location = await locateSplitInStory(db, ownerId, proposal.sceneId, proposal.before);
	// The locate follows a passage into another scene of the story, which suits
	// the Assistant's chain of splits in one chat. The writer was shown this
	// proposal on one scene, so only that scene is split.
	if (!location.ok || location.sceneId !== proposal.sceneId) return SPLIT_STALE;
	// Settled first, so two confirms of one proposal cannot both split; put
	// back if the split itself is refused.
	const [claimed] = await settle('confirmed');
	if (!claimed) return GONE;
	const result = await splitScene(
		db,
		ownerId,
		location.sceneId,
		location.offset,
		location.baseHash,
		{ actor: 'app', actorName: proposal.fromName }
	);
	if (!result.ok) {
		await db
			.update(sceneSplitProposals)
			.set({ status: 'pending', decidedAt: null })
			.where(eq(sceneSplitProposals.id, proposal.id));
		return result;
	}
	return { ok: true, splitSceneId: location.sceneId, newSceneId: result.newSceneId };
}

// The writer's decision on a suggested scene summary, made on the page of the
// universe its story is in. `summary` is the text as the writer left it:
// unchanged, it counts as an Assistant summary of the scene version it was
// written from, and goes out of date like one; edited, it is the writer's own.
// `replaces` is the summary they were shown, so one that changed since is not
// replaced unseen; `replacesOwn` is whether they were told it is their own.
export async function decideSummaryProposal(
	db: Database,
	ownerId: string,
	universeId: string,
	proposalId: string,
	decision:
		{ accept: false } | { accept: true; summary: string; replaces: string; replacesOwn: boolean }
): Promise<{ ok: true } | ActionFailure> {
	return await db.transaction(async (tx) => {
		// The scene before the suggestion, as stageSummaryProposal locks them.
		await tx.execute(sql`
			select id from scenes
			where id = (select scene_id from scene_summary_proposals where id = ${proposalId} and owner_id = ${ownerId})
			for update
		`);
		const [found] = await tx
			.select({
				summary: sceneSummaryProposals.summaryMd,
				current: scenes.summaryMd,
				writersOwn: writersOwnSummary,
				sceneId: scenes.id
			})
			.from(sceneSummaryProposals)
			.innerJoin(scenes, eq(sceneSummaryProposals.sceneId, scenes.id))
			.innerJoin(stories, eq(scenes.storyId, stories.id))
			.where(and(eq(sceneSummaryProposals.id, proposalId), summaryWaiting(ownerId, universeId)))
			.for('update', { of: [sceneSummaryProposals, scenes] });
		if (!found) return GONE;
		if (decision.accept) {
			const summary = toLf(decision.summary).trim();
			if (!summary) {
				return {
					ok: false,
					code: 'invalid',
					reason: 'Write a summary, or dismiss the suggestion.'
				};
			}
			if (
				toLf(found.current ?? '') !== toLf(decision.replaces) ||
				(found.writersOwn && !decision.replacesOwn)
			) {
				return {
					ok: false,
					code: 'conflict',
					reason: 'The summary of this scene has changed since. Compare them again, then decide.'
				};
			}
			const stamp =
				summary === found.summary
					? sql`(select ${sceneSummaryProposals.sceneUpdatedAt} from ${sceneSummaryProposals} where ${sceneSummaryProposals.id} = ${proposalId})`
					: sql`null`;
			// Raw SQL so updated_at's $onUpdate does not fire: the text is the same.
			await tx.execute(sql`
				update scenes set summary_md = ${summary}, summary_generated_at = ${stamp}
				where id = ${found.sceneId}
			`);
		}
		await tx
			.update(sceneSummaryProposals)
			.set({ status: decision.accept ? 'accepted' : 'dismissed', decidedAt: sql`now()` })
			.where(eq(sceneSummaryProposals.id, proposalId));
		return { ok: true };
	});
}
