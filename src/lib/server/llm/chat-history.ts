import { and, asc, desc, eq, inArray, notInArray, sql, type SQL } from 'drizzle-orm';
import type { Database } from '../auth';
import {
	assistantChatMessages,
	assistantChats,
	assistantChatSummaries,
	users,
	type AssistantChatMeta
} from '../db/schema';
import { ENTITY_TYPES, entityTable } from '../entity-lookups.ts';
import {
	readChatSettings,
	type AttachmentEntityType,
	type ChatModelInfo,
	type ChatModelSettings,
	type ChatSummary
} from '../../assistant-chat.ts';
import type { EffortLevel } from '../../assistant-tuning.ts';
import { chatModelInfo, resolveLlmConfig } from './config';
import { isUuid } from '../../slug.ts';
import { estimateTokens } from './context/assemble';
import { CHAT_BUDGET_TOKENS } from './context/budgets';
import type { ChatMessage } from './providers/types';

// The persisted Assistant chats: any number per scope per user, each loaded
// when the writer opens it and appended as turns complete. The scope is a
// story (the Write/Review/story-Plan surfaces) or a universe (universe Plan).
// The synthesized opening line is never stored; references and split proposals
// ride in meta so the panel can rebuild its chips and cards after a reload.

// Keeps a chat from growing without bound; the oldest turns drop on append,
// like a scrollback buffer.
const MAX_TURNS = 200;

// Which conversation a turn belongs to: a story or a universe, never both. The
// schema CHECK enforces the exclusive or; this type keeps the callers honest.
export type ChatScope = { storyId: string } | { universeId: string };

// The WHERE clause for a scope, paired with the per-user filter at each call.
function scopeWhere(scope: ChatScope): SQL {
	return 'storyId' in scope
		? eq(assistantChatMessages.storyId, scope.storyId)
		: eq(assistantChatMessages.universeId, scope.universeId);
}

function chatScopeWhere(scope: ChatScope): SQL {
	return 'storyId' in scope
		? eq(assistantChats.storyId, scope.storyId)
		: eq(assistantChats.universeId, scope.universeId);
}

// The story_id/universe_id pair an insert sets: one column, the other null.
function scopeValues(scope: ChatScope): { storyId: string | null; universeId: string | null } {
	return 'storyId' in scope
		? { storyId: scope.storyId, universeId: null }
		: { storyId: null, universeId: scope.universeId };
}

export type StoredChatMessage = {
	role: 'user' | 'assistant';
	content: string;
	meta: AssistantChatMeta | null;
};

// A scope's chats, the most recently used first.
export async function listChats(
	db: Database,
	userId: string,
	scope: ChatScope
): Promise<ChatSummary[]> {
	const rows = await db
		.select({
			id: assistantChats.id,
			title: assistantChats.title,
			updatedAt: assistantChats.updatedAt
		})
		.from(assistantChats)
		.where(and(eq(assistantChats.userId, userId), chatScopeWhere(scope)))
		.orderBy(desc(assistantChats.updatedAt), desc(assistantChats.id));
	return rows.map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() }));
}

// The writer's chat by id, or null when it is not theirs (or does not exist).
export async function getChat(
	db: Database,
	userId: string,
	chatId: string
): Promise<{
	id: string;
	title: string;
	scope: ChatScope;
	settings: ChatModelSettings;
} | null> {
	if (!isUuid(chatId)) return null;
	const [row] = await db
		.select({
			id: assistantChats.id,
			title: assistantChats.title,
			settings: assistantChats.settings,
			storyId: assistantChats.storyId,
			universeId: assistantChats.universeId,
			profileId: users.assistantProfileId
		})
		.from(assistantChats)
		.innerJoin(users, eq(users.id, assistantChats.userId))
		.where(and(eq(assistantChats.id, chatId), eq(assistantChats.userId, userId)));
	if (!row) return null;
	// A model pick belongs to the Assistant profile it was made under
	// (setChatSettings): under another the chat runs on the usual model, and
	// the pick is kept for when that profile is in use again.
	const settings = readChatSettings(row.settings);
	if (((row.settings as { profileId?: unknown } | null)?.profileId ?? null) !== row.profileId) {
		delete settings.model;
	}
	return {
		id: row.id,
		title: row.title,
		scope: row.storyId ? { storyId: row.storyId } : { universeId: row.universeId! },
		settings
	};
}

// Saves the model and effort picked for a chat; an empty setting clears it.
// Only writes when the value changed, so a send that carries the same setting
// as last time costs no write. profileId: the Assistant profile the panel's
// model list came from; when another one is in use now (switched in another
// tab), nothing is saved and this returns false.
export async function setChatSettings(
	db: Database,
	userId: string,
	chatId: string,
	settings: ChatModelSettings,
	profileId?: string | null
): Promise<boolean> {
	const picked = Object.keys(settings).length > 0;
	// Only a model belongs to a profile: an effort alone, or Default, is not checked.
	const checked = settings.model !== undefined && profileId !== undefined;
	if (checked && profileId !== null && !isUuid(profileId)) return false;
	const inUse = sql`(select ${users.assistantProfileId} from ${users} where ${users.id} = ${userId})`;
	// Saved with the Assistant profile in use, which the model pick is for.
	const stored = assistantChats.settings;
	const fresh = picked
		? sql`${JSON.stringify(settings)}::jsonb || jsonb_strip_nulls(jsonb_build_object('profileId', ${inUse}))`
		: sql`null::jsonb`;
	// Default, with or without an effort, keeps a model picked under another
	// profile, with that profile.
	const value =
		settings.model !== undefined
			? fresh
			: sql`case when ${stored} ? 'model' and ${stored} ->> 'profileId' is distinct from ${inUse}::text
				then (${stored} - 'effort') || ${JSON.stringify(settings)}::jsonb else ${fresh} end`;
	const written = await db
		.update(assistantChats)
		.set({ settings: value })
		.where(
			and(
				eq(assistantChats.id, chatId),
				eq(assistantChats.userId, userId),
				sql`${assistantChats.settings} is distinct from ${value}`,
				// In the same statement, so a profile switch cannot land between check and write.
				checked ? sql`${inUse} is not distinct from ${profileId ?? null}::uuid` : undefined
			)
		)
		.returning({ id: assistantChats.id });
	if (written.length > 0 || !checked) return true;
	// Nothing written: the same setting is stored already, or the profile changed.
	const [user] = await db
		.select({ profileId: users.assistantProfileId })
		.from(users)
		.where(eq(users.id, userId));
	return (user?.profileId ?? null) === profileId;
}

export const CHAT_PROFILE_CHANGED =
	'The Assistant profile was changed in another window, so the model list has been reloaded. Pick the model again.';

// What the panel's model chip starts from: the Assistant profile in use and
// the usual chat model under it.
export async function chatModelState(
	db: Database,
	userId: string,
	scope: ChatScope
): Promise<{ profileId: string | null; model: ChatModelInfo }> {
	const [[user], model] = await Promise.all([
		db.select({ profileId: users.assistantProfileId }).from(users).where(eq(users.id, userId)),
		// The chip is a convenience: a config that cannot be read (a key that no
		// longer decrypts) must not take the page down with it.
		resolveLlmConfig(db, userId, scope).then(
			(resolved) => chatModelInfo(resolved.config),
			(): ChatModelInfo => ({ model: '', effort: null, claude: false })
		)
	]);
	return { profileId: user?.profileId ?? null, model };
}

// Saves only the effort picked for a chat, keeping its model as stored, so a
// tab that has not seen a newer model pick does not put the old one back.
export async function setChatEffort(
	db: Database,
	userId: string,
	chatId: string,
	effort: EffortLevel
): Promise<void> {
	await db
		.update(assistantChats)
		.set({
			settings: sql`coalesce(${assistantChats.settings}, '{}'::jsonb) || ${JSON.stringify({ effort })}::jsonb`
		})
		.where(and(eq(assistantChats.id, chatId), eq(assistantChats.userId, userId)));
}

function sameScope(a: ChatScope, b: ChatScope): boolean {
	return 'storyId' in a
		? 'storyId' in b && a.storyId === b.storyId
		: 'universeId' in b && a.universeId === b.universeId;
}

// The chat a request continues: the named one when it is the writer's and
// belongs to this scope, or, with no id, a new chat titled from its first
// message. Returns null for an id that is not the writer's chat in this scope.
export async function resolveChat(
	db: Database,
	userId: string,
	scope: ChatScope,
	chatId: string | null,
	title: string
): Promise<string | null> {
	if (chatId) {
		const chat = await getChat(db, userId, chatId);
		return chat && sameScope(chat.scope, scope) ? chat.id : null;
	}
	const [row] = await db
		.insert(assistantChats)
		.values({ ...scopeValues(scope), userId, title })
		.returning({ id: assistantChats.id });
	return row.id;
}

// A new chat under an id the panel picked, so the panel knows the id even if
// the request is stopped before the reply starts. Sending under the same id
// again reaches the same chat (created false); an id that is someone else's
// chat, or this writer's chat in another scope, is null.
export async function openNewChat(
	db: Database,
	userId: string,
	scope: ChatScope,
	newId: string,
	title: string
): Promise<{ id: string; created: boolean; title: string } | null> {
	const [row] = await db
		.insert(assistantChats)
		.values({ id: newId, ...scopeValues(scope), userId, title })
		.onConflictDoNothing()
		.returning({ id: assistantChats.id });
	if (row) return { id: row.id, created: true, title };
	const chat = await getChat(db, userId, newId);
	return chat && sameScope(chat.scope, scope)
		? { id: chat.id, created: false, title: chat.title }
		: null;
}

// The chat the panel opens with: the most recently used one, if any.
export async function loadAssistantChat(
	db: Database,
	userId: string,
	scope: ChatScope
): Promise<{
	chats: ChatSummary[];
	chatId: string | null;
	messages: StoredChatMessage[];
	summarised: boolean;
	settings: ChatModelSettings;
	model: ChatModelInfo;
	profileId: string | null;
}> {
	const [chats, { model, profileId }] = await Promise.all([
		listChats(db, userId, scope),
		chatModelState(db, userId, scope)
	]);
	const current = chats[0];
	if (!current)
		return {
			chats,
			chatId: null,
			messages: [],
			summarised: false,
			settings: {},
			model,
			profileId
		};
	const [messages, [summary], chat] = await Promise.all([
		listChat(db, userId, current.id),
		db
			.select({ id: assistantChatSummaries.id })
			.from(assistantChatSummaries)
			.where(eq(assistantChatSummaries.chatId, current.id)),
		getChat(db, userId, current.id)
	]);
	return {
		chats,
		chatId: current.id,
		messages,
		summarised: Boolean(summary),
		settings: chat?.settings ?? {},
		model,
		profileId
	};
}

export async function listChat(
	db: Database,
	userId: string,
	chatId: string
): Promise<StoredChatMessage[]> {
	const rows = await db
		.select({
			role: assistantChatMessages.role,
			content: assistantChatMessages.content,
			meta: assistantChatMessages.meta
		})
		.from(assistantChatMessages)
		.where(and(eq(assistantChatMessages.userId, userId), eq(assistantChatMessages.chatId, chatId)))
		.orderBy(asc(assistantChatMessages.createdAt), asc(assistantChatMessages.id));
	return withEntityTypes(db, userId, rows);
}

// An entity attachment stored before its entry type was kept (#1185) gets the
// type here, looked up by id, so its chip shows the right icon. The stored
// rows stay as they are; an entry that is gone keeps the default icon.
async function withEntityTypes(
	db: Database,
	userId: string,
	rows: StoredChatMessage[]
): Promise<StoredChatMessage[]> {
	const untyped = (a: { kind: string; entityType?: string }) =>
		a.kind === 'entity' && !a.entityType;
	const ids = [
		...new Set(
			rows.flatMap((row) => (row.meta?.attachments ?? []).filter(untyped).map((a) => a.id))
		)
	].filter(isUuid);
	if (!ids.length) return rows;
	const types = new Map<string, AttachmentEntityType>();
	await Promise.all(
		ENTITY_TYPES.map(async (type) => {
			const table = entityTable(type);
			const found = await db
				.select({ id: table.id })
				.from(table)
				.where(and(inArray(table.id, ids), eq(table.ownerId, userId)));
			for (const row of found) types.set(row.id, type === 'lore_entry' ? 'lore' : type);
		})
	);
	if (!types.size) return rows;
	return rows.map((row) =>
		row.meta?.attachments?.some((a) => untyped(a) && types.has(a.id))
			? {
					...row,
					meta: {
						...row.meta,
						attachments: row.meta.attachments.map((a) =>
							untyped(a) && types.has(a.id) ? { ...a, entityType: types.get(a.id) } : a
						)
					}
				}
			: row
	);
}

export async function appendChat(
	db: Database,
	userId: string,
	scope: ChatScope,
	chatId: string,
	message: StoredChatMessage
): Promise<boolean> {
	if (!message.content.trim() && !message.meta) return true;
	try {
		await db.insert(assistantChatMessages).values({
			...scopeValues(scope),
			chatId,
			userId,
			role: message.role,
			content: message.content,
			meta: message.meta
		});
	} catch (err) {
		// The chat was deleted (in another tab) since the request named it.
		if (isForeignKeyViolation(err)) return false;
		throw err;
	}
	// Trim the scrollback to the newest MAX_TURNS rows. Rows can share a
	// created_at, so the cut is by row (id breaks ties), not by timestamp.
	const keep = db
		.select({ id: assistantChatMessages.id })
		.from(assistantChatMessages)
		.where(eq(assistantChatMessages.chatId, chatId))
		.orderBy(desc(assistantChatMessages.createdAt), desc(assistantChatMessages.id))
		.limit(MAX_TURNS);
	await db
		.delete(assistantChatMessages)
		.where(
			and(eq(assistantChatMessages.chatId, chatId), notInArray(assistantChatMessages.id, keep))
		);
	// The picker lists chats by when they were last used.
	await db
		.update(assistantChats)
		.set({ updatedAt: sql`clock_timestamp()` })
		.where(eq(assistantChats.id, chatId));
	return true;
}

// Marks a stored split proposal as confirmed (recording what the split
// created) or clears that mark after a revert, so the card's state survives
// a reload. The proposal is matched by its scene and passage across the
// user's conversation for the scope; every match updates, so a re-proposed
// point stays consistent. Returns whether anything matched.
export async function setProposalConfirmed(
	db: Database,
	userId: string,
	scope: ChatScope,
	key: { sceneId: string; before: string },
	confirmed: { splitSceneId: string; newSceneId: string } | null
): Promise<boolean> {
	const rows = await db
		.select({ id: assistantChatMessages.id, meta: assistantChatMessages.meta })
		.from(assistantChatMessages)
		.where(and(eq(assistantChatMessages.userId, userId), scopeWhere(scope)));
	let matched = false;
	for (const row of rows) {
		if (!row.meta?.proposals?.some((p) => p.sceneId === key.sceneId && p.before === key.before)) {
			continue;
		}
		matched = true;
		const proposals = row.meta.proposals.map((p) =>
			p.sceneId === key.sceneId && p.before === key.before
				? { ...p, confirmed: confirmed ?? undefined }
				: p
		);
		await db
			.update(assistantChatMessages)
			.set({ meta: { ...row.meta, proposals } })
			.where(eq(assistantChatMessages.id, row.id));
	}
	return matched;
}

// Fits the transcript to the model's budget (chatBudgetTokens; MAX_TURNS bounds
// storage): newest turns kept first, oldest dropped, the newest always kept so a request
// never arrives empty. Pure, so the policy is testable.
export function fitChatTurns(
	turns: ChatMessage[],
	budgetTokens = CHAT_BUDGET_TOKENS
): ChatMessage[] {
	const kept: ChatMessage[] = [];
	let used = 0;
	for (let i = turns.length - 1; i >= 0; i--) {
		const cost = estimateTokens(turns[i].content);
		if (used > 0 && used + cost > budgetTokens) break;
		kept.push(turns[i]);
		used += cost;
	}
	kept.reverse();
	// Dropping the oldest turns can leave the transcript starting on an assistant
	// reply, which the Anthropic API rejects outright; the reply also reads as
	// an answer to a question no longer there. Both go with it.
	while (kept.length > 1 && kept[0].role === 'assistant') kept.shift();
	return kept;
}

// A reply that was stopped or failed is not stored, so the transcript can hold
// two user turns in a row. Some OpenAI-compatible servers refuse turns that do
// not alternate, so back-to-back turns of one role go out as one.
export function mergeAdjacentTurns(turns: ChatMessage[]): ChatMessage[] {
	const merged: ChatMessage[] = [];
	for (const turn of turns) {
		const last = merged[merged.length - 1];
		if (last && last.role === turn.role && (turn.role === 'user' || turn.role === 'assistant')) {
			merged[merged.length - 1] = { ...last, content: `${last.content}\n\n${turn.content}` };
		} else merged.push(turn);
	}
	return merged;
}

export function isForeignKeyViolation(err: unknown): boolean {
	for (let e = err as { code?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
		if (e.code === '23503') return true;
	}
	return false;
}

// A chat the request created that ended with no turns stored (a recap that
// failed or was stopped) is dropped, so it does not sit empty in the list.
export async function dropChatIfEmpty(db: Database, chatId: string): Promise<void> {
	const [turn] = await db
		.select({ id: assistantChatMessages.id })
		.from(assistantChatMessages)
		.where(eq(assistantChatMessages.chatId, chatId))
		.limit(1);
	if (!turn) await db.delete(assistantChats).where(eq(assistantChats.id, chatId));
}

// Deletes one of the writer's chats with its turns and summary. Returns false
// when the chat is not theirs.
export async function deleteChat(db: Database, userId: string, chatId: string): Promise<boolean> {
	if (!(await getChat(db, userId, chatId))) return false;
	await db.transaction(async (tx) => {
		// Locking the chat row first makes a turn being stored at the same moment
		// wait, then find the chat gone, instead of landing between the deletes.
		await tx
			.select({ id: assistantChats.id })
			.from(assistantChats)
			.where(eq(assistantChats.id, chatId))
			.for('update');
		await tx.delete(assistantChatMessages).where(eq(assistantChatMessages.chatId, chatId));
		await tx.delete(assistantChatSummaries).where(eq(assistantChatSummaries.chatId, chatId));
		await tx.delete(assistantChats).where(eq(assistantChats.id, chatId));
	});
	return true;
}
