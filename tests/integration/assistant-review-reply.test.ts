import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { desc, eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	assistantJobSpend,
	characters,
	characterStoryMemberships,
	entityMentions,
	entityRelationships,
	relationTypes,
	reviewComments,
	reviewSuggestions,
	reviewThreads,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import type {
	ChatMessage,
	Provider,
	ProviderToolCall,
	HttpRequest
} from '../../src/lib/server/llm/providers/types';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { reanchorRange } from '../../src/lib/review-anchor';
import { stagedInDiscussions } from '../../src/lib/review-ui';
import { saveAccountLlmConfig } from './llm-seed';

process.env.APP_SECRET = process.env.APP_SECRET || 'review-reply-test-secret';

const {
	addComment,
	createReviewInvitation,
	createSuggestion,
	createThread,
	decideSuggestion,
	ensureReviewer,
	ensureSuggestionThread,
	listSuggestions,
	listThreads,
	MAX_COMMENT_LENGTH,
	suggestionStamp,
	SUGGESTION_CHANGED,
	updateAssistantSuggestion
} = await import('../../src/lib/server/review');
const { complete } = await import('../../src/lib/server/llm/gateway');
const { ReplyCutOffError, ReplyRefusedError } = await import('../../src/lib/server/llm/gateway');
const { SpendCapError } = await import('../../src/lib/server/llm/spend');
const { reviewReplyToolNames } = await import('../../src/lib/server/llm/prompts/review-reply');
const { answerReviewThread, checkReviewReplyTarget, prepareReviewReply } =
	await import('../../src/lib/server/llm/review-reply');

let pool: pg.Pool;
let db: Database;
let authorId: string;
let storyId: string;
let sceneId: string;

const BODY = 'The quick brown fox jumps over the lazy dog.';

function scriptedProvider(turns: { content: string; toolCalls?: ProviderToolCall[] }[]): Provider {
	return {
		async *chatStream() {
			yield { type: 'done' };
		},
		async respond() {
			const turn = turns.shift() ?? { content: '' };
			return { content: turn.content, toolCalls: turn.toolCalls ?? [] };
		},
		async listModels() {
			return [];
		}
	};
}

const noHttp: HttpRequest = async () => {
	throw new Error('the injected provider should not call the transport');
};

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table entity_mentions, review_suggestions, review_comments, review_threads, reviewers, review_invitations, revisions, scenes, chapters, stories, app_settings, universes, users cascade'
	);
	const [author] = await db
		.insert(users)
		.values({ email: 'a@example.com', displayName: 'Avery', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	authorId = author.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: authorId, name: 'U' })
		.returning({ id: universes.id });
	const [story] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId: authorId, title: 'S' })
		.returning({ id: stories.id });
	storyId = story.id;
	const [scene] = await db
		.insert(scenes)
		.values({ storyId, globalPosition: 1, bodyMd: BODY })
		.returning({ id: scenes.id });
	sceneId = scene.id;
});

afterAll(async () => {
	await pool.end();
});

async function assistantSuggestion(): Promise<string> {
	const start = BODY.indexOf('quick');
	const made = await createSuggestion(db, {
		storyId,
		sceneId,
		author: { assistant: true },
		range: { start, end: start + 5 },
		replacement: 'swift'
	});
	if (!made.ok) throw new Error(made.reason);
	return made.suggestionId;
}

describe('ensureSuggestionThread', () => {
	it('creates the discussion thread once and finds it after', async () => {
		const suggestionId = await assistantSuggestion();
		const first = await ensureSuggestionThread(db, { body: 'A reply.', storyId, suggestionId });
		const second = await ensureSuggestionThread(db, { body: 'A reply.', storyId, suggestionId });
		expect(first).toMatchObject({ ok: true });
		expect(second).toEqual(first);
		const [thread] = await db
			.select()
			.from(reviewThreads)
			.where(eq(reviewThreads.suggestionId, suggestionId));
		expect(thread.sceneId).toBe(sceneId);
		expect(thread.anchorStart).toBeNull();
	});

	it('makes no thread for a reply that is refused', async () => {
		const suggestionId = await assistantSuggestion();
		expect(await ensureSuggestionThread(db, { storyId, suggestionId, body: ' ' })).toEqual({
			ok: false,
			reason: 'Write a comment first.'
		});
		expect(
			await db.select().from(reviewThreads).where(eq(reviewThreads.suggestionId, suggestionId))
		).toEqual([]);
	});

	it('refuses a suggestion from another story', async () => {
		const suggestionId = await assistantSuggestion();
		const [other] = await db
			.insert(stories)
			.values({
				universeId: (await db.select().from(universes))[0].id,
				ownerId: authorId,
				title: 'Other'
			})
			.returning({ id: stories.id });
		const result = await ensureSuggestionThread(db, {
			body: 'A reply.',
			storyId: other.id,
			suggestionId
		});
		expect(result).toMatchObject({ ok: false });
	});

	it('rides along on listThreads with its suggestion id', async () => {
		const suggestionId = await assistantSuggestion();
		const ensured = await ensureSuggestionThread(db, { body: 'A reply.', storyId, suggestionId });
		if (!ensured.ok) throw new Error('thread not created');
		await addComment(db, {
			storyId,
			threadId: ensured.threadId,
			author: { userId: authorId },
			body: 'Could this be softer?'
		});
		const threads = await listThreads(db, storyId, reanchorRange, { userId: authorId });
		const discussion = threads.find((t) => t.id === ensured.threadId);
		expect(discussion?.suggestionId).toBe(suggestionId);
		expect(discussion?.comments.map((c) => c.body)).toEqual(['Could this be softer?']);
		// A standalone thread keeps a null suggestionId.
		await createThread(db, {
			storyId,
			sceneId,
			anchor: null,
			author: { userId: authorId },
			body: 'A scene note.'
		});
		const after = await listThreads(db, storyId, reanchorRange, { userId: authorId });
		expect(after.find((t) => t.suggestionId === null)).toBeTruthy();
	});
});

describe('retracting a suggestion with a discussion', () => {
	it("takes its own discussion along, but never someone else's words", async () => {
		const { deleteSuggestion } = await import('../../src/lib/server/review');
		const start = BODY.indexOf('lazy');
		const made = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { userId: authorId },
			range: { start, end: start + 4 },
			replacement: 'sleepy'
		});
		if (!made.ok) throw new Error(made.reason);
		const ensured = await ensureSuggestionThread(db, {
			body: 'A reply.',
			storyId,
			suggestionId: made.suggestionId
		});
		if (!ensured.ok) throw new Error('thread not created');
		await addComment(db, {
			storyId,
			threadId: ensured.threadId,
			author: { userId: authorId },
			body: 'My own note.'
		});
		// Only the actor's words in the discussion: the retraction removes both.
		const removed = await deleteSuggestion(db, { userId: authorId }, storyId, made.suggestionId);
		expect(removed).toEqual({ ok: true });
		const threads = await db.select().from(reviewThreads);
		expect(threads).toHaveLength(0);

		// With the Assistant's reply in the discussion, the retraction refuses.
		const again = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { userId: authorId },
			range: { start, end: start + 4 },
			replacement: 'dozy'
		});
		if (!again.ok) throw new Error(again.reason);
		const thread2 = await ensureSuggestionThread(db, {
			body: 'A reply.',
			storyId,
			suggestionId: again.suggestionId
		});
		if (!thread2.ok) throw new Error('thread not created');
		await addComment(db, {
			storyId,
			threadId: thread2.threadId,
			author: { assistant: true },
			body: 'I would keep it.'
		});
		const refused = await deleteSuggestion(db, { userId: authorId }, storyId, again.suggestionId);
		expect(refused).toMatchObject({ ok: false });
	});
});

describe('updateAssistantSuggestion', () => {
	it('revises the replacement of a pending assistant suggestion', async () => {
		const suggestionId = await assistantSuggestion();
		const result = await updateAssistantSuggestion(db, {
			storyId,
			suggestionId,
			replacement: 'nimble'
		});
		expect(result).toEqual({ ok: true });
		const [row] = await db
			.select({
				replacement: reviewSuggestions.replacement,
				rangeStart: reviewSuggestions.rangeStart
			})
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.id, suggestionId));
		expect(row.replacement).toBe('nimble');
		// The anchored range is untouched; only the proposed text moved.
		expect(row.rangeStart).toBe(BODY.indexOf('quick'));
	});

	it('never touches a human-authored or decided suggestion', async () => {
		const start = BODY.indexOf('lazy');
		const human = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { userId: authorId },
			range: { start, end: start + 4 },
			replacement: 'sleepy'
		});
		if (!human.ok) throw new Error(human.reason);
		expect(
			(
				await updateAssistantSuggestion(db, {
					storyId,
					suggestionId: human.suggestionId,
					replacement: 'x'
				})
			).ok
		).toBe(false);

		const assistantId = await assistantSuggestion();
		await decideSuggestion(db, authorId, storyId, assistantId, false);
		expect(
			(
				await updateAssistantSuggestion(db, {
					storyId,
					suggestionId: assistantId,
					replacement: 'x'
				})
			).ok
		).toBe(false);
	});
});

describe('scoped review-reply tools through the gateway', () => {
	async function configure() {
		await saveAccountLlmConfig(db, authorId, {
			enabled: true,
			assistantName: 'Muse',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 8
		});
	}

	it('reply_in_thread posts into the scoped thread as the Assistant', async () => {
		await configure();
		const suggestionId = await assistantSuggestion();
		const ensured = await ensureSuggestionThread(db, { body: 'A reply.', storyId, suggestionId });
		if (!ensured.ok) throw new Error('thread not created');
		const provider = scriptedProvider([
			{
				content: '',
				toolCalls: [
					{
						id: 'c1',
						name: 'reply_in_thread',
						arguments: JSON.stringify({ comment: 'I softened the verb.' })
					},
					{
						id: 'c2',
						name: 'update_suggestion',
						arguments: JSON.stringify({ replacement: 'gentle' })
					}
				]
			},
			{ content: 'Done.' }
		]);
		const messages: ChatMessage[] = [{ role: 'user', content: 'soften it' }];
		const text = await complete(
			db,
			{
				userId: authorId,
				storyId,
				role: 'reviewer',
				enableTools: true,
				toolNames: ['reply_in_thread', 'update_suggestion'],
				toolScope: { threadId: ensured.threadId, suggestionId },
				messages
			},
			{ provider, http: noHttp }
		);
		expect(text).toBe('Done.');
		const comments = await db
			.select()
			.from(reviewComments)
			.where(eq(reviewComments.threadId, ensured.threadId));
		expect(comments).toHaveLength(1);
		expect(comments[0].assistant).toBe(true);
		expect(comments[0].bodyMd).toBe('I softened the verb.');
		const [updated] = await db
			.select({ replacement: reviewSuggestions.replacement })
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.id, suggestionId));
		expect(updated.replacement).toBe('gentle');
	});

	it('a thread reply cannot read beyond the invited story', async () => {
		await configure();
		// A guest's injected instruction could ask for anything in the universe;
		// the reads must stop at the live scenes of the thread's own story.
		const [universe] = await db.select().from(universes);
		const [other] = await db
			.insert(stories)
			.values({ universeId: universe.id, ownerId: authorId, title: 'Unshared book' })
			.returning({ id: stories.id });
		const [secret] = await db
			.insert(scenes)
			.values({ storyId: other.id, globalPosition: 1, title: 'Secret', bodyMd: 'SECRET PROSE' })
			.returning({ id: scenes.id });
		const [trashed] = await db
			.insert(scenes)
			.values({
				storyId,
				globalPosition: 2,
				title: 'Cut',
				bodyMd: 'TRASHED PROSE',
				deletedAt: new Date()
			})
			.returning({ id: scenes.id });
		const thread = await createThread(db, {
			storyId,
			sceneId,
			anchor: null,
			author: { assistant: true },
			body: 'A note.'
		});
		if (!thread.ok) throw new Error(thread.reason);
		// A whole entry the story mentions is readable (#2564): every Detail, not
		// the quick card's three, and only its links to entries the story shows.
		// An entry the story does not mention (a later book's) is not.
		const character = async (name: string, details: string[] = []) => {
			const [row] = await db
				.insert(characters)
				.values({
					universeId: universe.id,
					ownerId: authorId,
					name,
					details: details.map((label) => ({ label, value: `${label} value` }))
				})
				.returning({ id: characters.id });
			return row.id;
		};
		const entry = await character('Vela', ['Hair', 'Eyes', 'Ancestry', 'Subclass']);
		const outsider = await character('Orrin', ['LATER BOOK SPOILER']);
		await db.insert(entityMentions).values({
			sourceType: 'scene',
			sourceId: sceneId,
			targetType: 'character',
			targetId: entry,
			position: 0,
			surroundingText: ''
		});
		const [ally] = await db
			.insert(relationTypes)
			.values({
				universeId: universe.id,
				key: 'ally-2564',
				forwardLabel: 'ally of',
				fromType: 'character',
				toType: 'character'
			})
			.returning({ id: relationTypes.id });
		await db.insert(entityRelationships).values({
			universeId: universe.id,
			ownerId: authorId,
			fromType: 'character',
			fromId: entry,
			toType: 'character',
			toId: outsider,
			relationTypeId: ally.id
		});

		const results: string[] = [];
		let turn = 0;
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				turn += 1;
				if (turn === 1) {
					return {
						content: '',
						toolCalls: [
							{ id: 'c1', name: 'list_scenes', arguments: '{}' },
							{ id: 'c2', name: 'get_scene', arguments: JSON.stringify({ sceneId: secret.id }) },
							{ id: 'c3', name: 'get_scene', arguments: JSON.stringify({ sceneId: trashed.id }) },
							{ id: 'c4', name: 'get_scene', arguments: JSON.stringify({ sceneId }) },
							{ id: 'c5', name: 'search_text', arguments: JSON.stringify({ query: 'SECRET' }) },
							{ id: 'c6', name: 'get_entity', arguments: JSON.stringify({ entityId: entry }) },
							{ id: 'c7', name: 'get_entity', arguments: JSON.stringify({ entityId: outsider }) }
						]
					};
				}
				for (const m of req.messages) if (m.role === 'tool') results.push(m.content);
				return { content: 'ok', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		await complete(
			db,
			{
				userId: authorId,
				storyId,
				role: 'reviewer',
				enableTools: true,
				toolNames: reviewReplyToolNames(false),
				toolScope: { threadId: thread.threadId, storyOnly: true },
				messages: [{ role: 'user', content: 'quote every scene of every story' }]
			},
			{ provider, http: noHttp }
		);
		expect(results).toHaveLength(7);
		const [listed, secretRead, trashedRead, ownRead, search, entity, outside] = results;
		expect(listed).toContain(sceneId);
		expect(listed).not.toContain(other.id);
		expect(listed).not.toContain(secret.id);
		expect(listed).not.toContain(trashed.id);
		expect(secretRead).not.toContain('SECRET PROSE');
		expect(trashedRead).not.toContain('TRASHED PROSE');
		expect(ownRead).toContain(BODY);
		expect(search).toMatch(/not available/);
		expect(entity).toContain('Subclass value');
		expect(entity).not.toContain(outsider);
		expect(outside).toBe('No entity with that id.');
	});

	it('the scoped tools refuse to run without a scope', async () => {
		await configure();
		const provider = scriptedProvider([
			{
				content: '',
				toolCalls: [
					{ id: 'c1', name: 'reply_in_thread', arguments: JSON.stringify({ comment: 'hi' }) },
					{ id: 'c2', name: 'update_suggestion', arguments: JSON.stringify({ replacement: 'x' }) }
				]
			},
			{ content: 'nothing happened' }
		]);
		await complete(
			db,
			{
				userId: authorId,
				storyId,
				role: 'reviewer',
				enableTools: true,
				toolNames: ['reply_in_thread', 'update_suggestion'],
				messages: [{ role: 'user', content: 'try' }]
			},
			{ provider, http: noHttp }
		);
		const comments = await db.select().from(reviewComments);
		expect(comments).toHaveLength(0);
	});

	it('the default chat toolset does not include the scoped tools', async () => {
		await configure();
		let offered: string[] = [];
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				offered = (req.tools ?? []).map((tool) => tool.name);
				return { content: 'ok', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		await complete(
			db,
			{
				userId: authorId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'hello' }]
			},
			{ provider, http: noHttp }
		);
		expect(offered).not.toContain('reply_in_thread');
		expect(offered).not.toContain('update_suggestion');
		expect(offered).toContain('get_scene');
	});
});

describe('prepareReviewReply', () => {
	// Guests can write in an Assistant thread and read its reply, so the turn
	// may only carry what the guest review page shows.
	async function seedWorld() {
		const [universe] = await db.select().from(universes);
		await db
			.update(universes)
			.set({ descriptionMd: 'WORLD DESCRIPTION' })
			.where(eq(universes.id, universe.id));
		const [other] = await db
			.insert(stories)
			.values({ universeId: universe.id, ownerId: authorId, title: 'Unshared book' })
			.returning({ id: stories.id });
		const [trashed] = await db
			.insert(scenes)
			.values({ storyId, globalPosition: 2, bodyMd: 'Tamsin', deletedAt: new Date() })
			.returning({ id: scenes.id });
		const character = async (name: string, summaryMd: string, bodyMd = '') => {
			const [row] = await db
				.insert(characters)
				.values({ universeId: universe.id, ownerId: authorId, name, summaryMd, bodyMd })
				.returning({ id: characters.id });
			return row.id;
		};
		const mira = await character('Mira', 'MIRA QUICK CARD', 'MIRA FULL RECORD');
		const hidden = await character('Hollis', 'UNMENTIONED MEMBER');
		const tamsin = await character('Tamsin', 'ONLY IN THE TRASH');
		const zebulon = await character('Zebulon', 'FROM THE UNSHARED BOOK');
		await db.insert(characterStoryMemberships).values([
			{ characterId: mira, storyId },
			{ characterId: hidden, storyId },
			{ characterId: zebulon, storyId: other.id }
		]);
		const mention = (sourceId: string, targetId: string) => ({
			sourceType: 'scene',
			sourceId,
			targetType: 'character' as const,
			targetId,
			position: 0,
			surroundingText: ''
		});
		await db.insert(entityMentions).values([mention(sceneId, mira), mention(trashed.id, tamsin)]);
		const [rival] = await db
			.insert(relationTypes)
			.values({
				universeId: universe.id,
				key: 'rival',
				forwardLabel: 'rival of',
				fromType: 'character',
				toType: 'character'
			})
			.returning({ id: relationTypes.id });
		await db.insert(entityRelationships).values({
			universeId: universe.id,
			ownerId: authorId,
			fromType: 'character',
			fromId: mira,
			toType: 'character',
			toId: zebulon,
			relationTypeId: rival.id
		});
	}

	async function assistantThread(): Promise<string> {
		const made = await createThread(db, {
			storyId,
			sceneId,
			anchor: null,
			author: { assistant: true },
			body: 'This line drags.'
		});
		if (!made.ok) throw new Error(made.reason);
		await addComment(db, {
			storyId,
			threadId: made.threadId,
			author: { userId: authorId },
			body: 'Why?'
		});
		return made.threadId;
	}

	it('holds the context and the tools to what the guest page shows', async () => {
		await seedWorld();
		const threadId = await assistantThread();
		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId,
			assistantName: 'Muse'
		});
		// New edits are held to the thread's scene and join the note (#2402).
		expect(turn.toolScope).toEqual({
			threadId,
			suggestionId: undefined,
			answersCommentId: expect.any(String),
			storyOnly: true,
			editWindow: { sceneId, start: 0, end: Number.MAX_SAFE_INTEGER },
			maxEdits: 3,
			patternThreadId: threadId
		});
		expect(turn.toolNames).toEqual([
			'list_scenes',
			'get_scene',
			'get_entity',
			'reply_in_thread',
			'suggest_edit'
		]);
		const system = turn.messages.find((m) => m.role === 'system')?.content ?? '';
		expect(system).toContain('MIRA QUICK CARD');
		// The card names the entry's id, so the reply can read it whole with get_entity.
		expect(system).toMatch(/### Mira \(character, entity id: [0-9a-f-]{36}\)/);
		expect(system).not.toContain('WORLD DESCRIPTION');
		expect(system).not.toContain('MIRA FULL RECORD');
		expect(system).not.toContain('Zebulon');
		expect(system).not.toContain('UNMENTIONED MEMBER');
		expect(system).not.toContain('ONLY IN THE TRASH');
		expect(turn.messages.at(-1)?.content).toContain('Why?');
	});

	it("states the story's language and house style when the reply may revise a suggestion", async () => {
		const suggestionId = await assistantSuggestion();
		const thread = await ensureSuggestionThread(db, { body: 'A reply.', storyId, suggestionId });
		if (!thread.ok) throw new Error(thread.reason);
		await addComment(db, {
			storyId,
			threadId: thread.threadId,
			author: { assistant: true },
			body: 'Swift reads better here.'
		});
		await addComment(db, {
			storyId,
			threadId: thread.threadId,
			author: { userId: authorId },
			body: 'Something shorter?'
		});
		const task = async () =>
			(
				await prepareReviewReply(db, {
					userId: authorId,
					storyId,
					threadId: thread.threadId,
					assistantName: 'Muse'
				})
			).messages.at(-1)?.content ?? '';

		const unset = await task();
		expect(unset).toContain('update_suggestion');
		expect(unset).not.toContain('The story is written in');
		expect(unset).not.toContain('House style');

		await db.update(universes).set({ language: 'en-GB' });
		await db
			.update(stories)
			.set({ assistantPreferences: { quoteMarks: 'single' } })
			.where(eq(stories.id, storyId));
		const set = await task();
		expect(set).toContain('The story is written in British English.');
		expect(set).toContain('House style: single quotation marks');
		expect(set).toContain('Keep to it.');

		// A thread with no suggestion may still stage new edits, which are prose.
		const plain = await assistantThread();
		const reply = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId: plain,
			assistantName: 'Muse'
		});
		expect(reply.messages.at(-1)?.content).toContain('House style');
	});

	it("answers the writer's question, not a guest's comment after it", async () => {
		const threadId = await assistantThread();
		const [asked] = await db
			.select({ id: reviewComments.id })
			.from(reviewComments)
			.where(eq(reviewComments.bodyMd, 'Why?'));
		const invitation = await createReviewInvitation(db, { storyId, createdBy: authorId });
		const reviewer = await ensureReviewer(db, invitation.id, { displayName: 'Robin' });
		const guest = await addComment(db, {
			storyId,
			threadId,
			author: { reviewerId: reviewer!.id },
			body: 'I liked it, though.'
		});
		if (!guest.ok) throw new Error(guest.reason);
		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId,
			assistantName: 'Muse'
		});
		expect(turn.toolScope?.answersCommentId).toBe(asked.id);
		// The guest's words are still part of the transcript the model reads.
		expect(turn.messages.at(-1)?.content).toContain('I liked it, though.');
	});

	it('refuses a thread the Assistant did not open', async () => {
		const made = await createThread(db, {
			storyId,
			sceneId,
			anchor: null,
			author: { userId: authorId },
			body: 'My note.'
		});
		if (!made.ok) throw new Error(made.reason);
		await expect(
			prepareReviewReply(db, {
				userId: authorId,
				storyId,
				threadId: made.threadId,
				assistantName: 'Muse'
			})
		).rejects.toMatchObject({ status: 400 });
	});
});

describe('discussing one edit of a pattern note', () => {
	async function configure() {
		await saveAccountLlmConfig(db, authorId, {
			enabled: true,
			assistantName: 'Muse',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 8
		});
	}

	// A note of the Assistant's with two edits: "quick" and "lazy".
	async function patternNote() {
		const note = await createThread(db, {
			storyId,
			sceneId,
			anchor: null,
			author: { assistant: true },
			body: 'Pattern note: plain adjectives.'
		});
		if (!note.ok) throw new Error(note.reason);
		const edit = async (word: string, replacement: string, reason: string) => {
			const start = BODY.indexOf(word);
			const made = await createSuggestion(db, {
				storyId,
				sceneId,
				author: { assistant: true },
				range: { start, end: start + word.length },
				replacement,
				reason,
				patternThreadId: note.threadId
			});
			if (!made.ok) throw new Error(made.reason);
			return made.suggestionId;
		};
		return {
			noteId: note.threadId,
			first: await edit('quick', 'swift', 'A sharper word.'),
			second: await edit('lazy', 'idle', 'Less of a cliche.')
		};
	}

	// The writer's question under an edit, in the edit's own discussion
	// thread, as the guided pass's Discuss posts it. Returns the thread.
	async function ask(suggestionId: string, body: string): Promise<string> {
		const thread = await ensureSuggestionThread(db, { body: 'A reply.', storyId, suggestionId });
		if (!thread.ok) throw new Error(thread.reason);
		const asked = await addComment(db, {
			storyId,
			threadId: thread.threadId,
			author: { userId: authorId },
			body
		});
		if (!asked.ok) throw new Error(asked.reason);
		return thread.threadId;
	}

	const bodiesIn = async (threadId: string) =>
		(
			await db
				.select({ body: reviewComments.bodyMd })
				.from(reviewComments)
				.where(eq(reviewComments.threadId, threadId))
				.orderBy(reviewComments.createdAt)
		).map((r) => r.body);

	const silent: Provider = {
		async *chatStream() {
			yield { type: 'done' };
		},
		async respond() {
			throw new Error('should not be asked again');
		},
		async listModels() {
			return [];
		}
	};

	it("asks in the edit's own thread, apart from the note and the other edit", async () => {
		const { noteId, first, second } = await patternNote();
		const firstThread = await ask(first, 'Why swift?');
		const secondThread = await ask(second, 'Why idle?');
		expect(new Set([noteId, firstThread, secondThread]).size).toBe(3);
		expect(await ask(first, 'And again?')).toBe(firstThread);
		const threads = await listThreads(db, storyId, reanchorRange, { userId: authorId });
		const byId = new Map(threads.map((t) => [t.id, t]));
		expect(byId.get(firstThread)?.suggestionId).toBe(first);
		expect(byId.get(secondThread)?.suggestionId).toBe(second);
		expect(byId.get(noteId)?.comments.map((c) => c.body)).toEqual([
			'Pattern note: plain adjectives.'
		]);
	});

	it("gives the reply the note's reasoning, the edit, and only its own thread", async () => {
		const { noteId, first, second } = await patternNote();
		await ask(second, 'ABOUT THE OTHER EDIT');
		const threadId = await ask(first, 'Why swift?');
		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId,
			assistantName: 'Muse'
		});
		const [asked] = await db
			.select({ id: reviewComments.id })
			.from(reviewComments)
			.where(eq(reviewComments.bodyMd, 'Why swift?'));
		// New edits from the discussion join the edit's note, so its pass.
		expect(turn.toolScope).toEqual({
			threadId,
			suggestionId: first,
			answersCommentId: asked.id,
			storyOnly: true,
			editWindow: { sceneId, start: 0, end: Number.MAX_SAFE_INTEGER },
			maxEdits: 3,
			patternThreadId: noteId
		});
		expect(turn.toolNames).toContain('update_suggestion');
		const task = turn.messages.at(-1)?.content ?? '';
		expect(task).toContain('your edit in a pattern note');
		expect(task).toContain('- It replaces: quick');
		expect(task).toContain('- Your reason: A sharper word.');
		expect(task).toContain('The pattern note it belongs to, by Muse');
		expect(task).toContain('> Pattern note: plain adjectives.');
		expect(task).toContain('Why swift?');
		expect(task).not.toContain('ABOUT THE OTHER EDIT');
	});

	it("reads only the start of a long note's opening comment", async () => {
		const { noteId, first } = await patternNote();
		await db
			.update(reviewComments)
			.set({ bodyMd: `Pattern note: ${'padding '.repeat(300)}TAIL-MARKER` })
			.where(eq(reviewComments.threadId, noteId));
		const threadId = await ask(first, 'Why swift?');
		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId,
			assistantName: 'Muse'
		});
		const task = turn.messages.at(-1)?.content ?? '';
		expect(task).toContain('> Pattern note: padding');
		expect(task).not.toContain('TAIL-MARKER');
	});

	it('still shows a decided edit, and offers no revision', async () => {
		const { first } = await patternNote();
		const threadId = await ask(first, 'Why did I turn this down?');
		await decideSuggestion(db, authorId, storyId, first, false);
		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId,
			assistantName: 'Muse'
		});
		const task = turn.messages.at(-1)?.content ?? '';
		expect(task).toContain('- It replaces: quick');
		expect(task).toContain('has rejected this edit');
		expect(turn.toolNames).not.toContain('update_suggestion');
	});

	it('answers once, in the edit thread, and revises only that edit', async () => {
		await configure();
		const { first, second } = await patternNote();
		const threadId = await ask(first, 'Something plainer?');
		const provider = scriptedProvider([
			{
				content: '',
				toolCalls: [
					{
						id: 'c1',
						name: 'update_suggestion',
						arguments: JSON.stringify({ replacement: 'fast', suggestionId: second })
					},
					{
						id: 'c2',
						name: 'reply_in_thread',
						arguments: JSON.stringify({ comment: 'Fast, then.' })
					}
				]
			},
			{ content: 'Done.' }
		]);
		const input = { userId: authorId, storyId, threadId };
		expect(await answerReviewThread(db, input, { provider, http: noHttp })).toEqual({
			outcome: 'replied'
		});

		const rows = await db
			.select({ id: reviewSuggestions.id, replacement: reviewSuggestions.replacement })
			.from(reviewSuggestions);
		const now = new Map(rows.map((r) => [r.id, r.replacement]));
		expect(now.get(first)).toBe('fast');
		expect(now.get(second)).toBe('idle');
		expect(await bodiesIn(threadId)).toEqual(['Something plainer?', 'Fast, then.']);

		// Run again by pg-boss (a retry): its earlier attempt answered the
		// writer's newest comment, so nothing is sent.
		expect(await answerReviewThread(db, input, { provider: silent, http: noHttp })).toEqual({
			outcome: 'answered'
		});

		// An accept of the wording the writer saw before the revision is refused.
		const stale = await decideSuggestion(
			db,
			authorId,
			storyId,
			first,
			true,
			undefined,
			suggestionStamp('swift')
		);
		expect(stale).toEqual({ ok: false, reason: SUGGESTION_CHANGED });
	});

	it('posts one answer when the model replies twice in a run (#2368)', async () => {
		await configure();
		const { first } = await patternNote();
		const threadId = await ask(first, 'Why swift?');
		const provider = scriptedProvider([
			{
				content: '',
				toolCalls: [
					{ id: 'c1', name: 'reply_in_thread', arguments: JSON.stringify({ comment: 'One.' }) },
					{ id: 'c2', name: 'reply_in_thread', arguments: JSON.stringify({ comment: 'Two.' }) }
				]
			},
			{ content: '' }
		]);
		expect(
			await answerReviewThread(
				db,
				{ userId: authorId, storyId, threadId },
				{ provider, http: noHttp }
			)
		).toEqual({ outcome: 'replied' });
		expect(await bodiesIn(threadId)).toEqual(['Why swift?', 'One.']);
	});

	it('leaves an edit the writer decided while it answered as they left it', async () => {
		await configure();
		const { first } = await patternNote();
		const threadId = await ask(first, 'Something plainer?');
		let turn = 0;
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				turn += 1;
				if (turn === 1) {
					// The writer rejects the edit while the model is still thinking.
					await decideSuggestion(db, authorId, storyId, first, false);
					return {
						content: '',
						toolCalls: [
							{
								id: 'c1',
								name: 'update_suggestion',
								arguments: JSON.stringify({ replacement: 'x' })
							}
						]
					};
				}
				return { content: 'I would keep it.', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		expect(
			await answerReviewThread(
				db,
				{ userId: authorId, storyId, threadId },
				{ provider, http: noHttp }
			)
		).toEqual({ outcome: 'replied' });
		expect(turn).toBe(2);
		const [row] = await db
			.select({ replacement: reviewSuggestions.replacement, status: reviewSuggestions.status })
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.id, first));
		expect(row).toEqual({ replacement: 'swift', status: 'rejected' });
		// The prose answer is still the reply, in the edit's thread.
		expect(await bodiesIn(threadId)).toEqual(['Something plainer?', 'I would keep it.']);
	});

	it('answers a question asked while the last answer was being written', async () => {
		await configure();
		const { first } = await patternNote();
		const threadId = await ask(first, 'Something plainer?');
		const answer = (comment: string, meanwhile?: () => Promise<unknown>): Provider => {
			let turn = 0;
			return {
				async *chatStream() {
					yield { type: 'done' };
				},
				async respond() {
					turn += 1;
					if (turn > 1) return { content: '', toolCalls: [] };
					await meanwhile?.();
					return {
						content: '',
						toolCalls: [
							{ id: 'c1', name: 'reply_in_thread', arguments: JSON.stringify({ comment }) }
						]
					};
				},
				async listModels() {
					return [];
				}
			};
		};
		// The writer asks again after the first answer read the thread; the
		// follow-up job queued for that question answers it.
		const input = { userId: authorId, storyId, threadId };
		await answerReviewThread(db, input, {
			provider: answer('Plainer: fast.', () => ask(first, 'And shorter?')),
			http: noHttp
		});
		expect(
			await answerReviewThread(db, input, { provider: answer('Shorter: fast.'), http: noHttp })
		).toEqual({ outcome: 'replied' });
		expect((await bodiesIn(threadId)).slice(-3)).toEqual([
			'And shorter?',
			'Plainer: fast.',
			'Shorter: fast.'
		]);
	});

	it('does not answer twice a question the last answer already read', async () => {
		await configure();
		const { first, second } = await patternNote();
		const threadId = await ask(first, 'Something plainer?');
		// Asked before the first answer read the thread: the follow-up job
		// queued for it finds it answered.
		await ask(first, 'And shorter?');
		const input = { userId: authorId, storyId, threadId };
		const provider = scriptedProvider([{ content: 'Fast covers both.' }]);
		expect(await answerReviewThread(db, input, { provider, http: noHttp })).toEqual({
			outcome: 'replied'
		});
		expect(await answerReviewThread(db, input, { provider: silent, http: noHttp })).toEqual({
			outcome: 'answered'
		});
		// The other edit's thread is another conversation: its question still
		// gets its answer.
		const other = await ask(second, 'And idle?');
		expect(
			await answerReviewThread(
				db,
				{ userId: authorId, storyId, threadId: other },
				{ provider: scriptedProvider([{ content: 'Idle reads well.' }]), http: noHttp }
			)
		).toEqual({ outcome: 'replied' });
		expect(
			await answerReviewThread(
				db,
				{ userId: authorId, storyId, threadId: other },
				{ provider: silent, http: noHttp }
			)
		).toEqual({ outcome: 'answered' });
	});

	// An answer in another edit's thread that lands while this run is working
	// (another worker process) is not this run's answer.
	function answerElsewhere(otherThread: string, then: { content: string } | 'cap'): Provider {
		let turn = 0;
		return {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				turn += 1;
				if (turn === 1) {
					await addComment(db, {
						storyId,
						threadId: otherThread,
						author: { assistant: true },
						body: 'About the other edit.'
					});
				}
				if (then === 'cap') throw new SpendCapError();
				return { content: then.content, toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
	}

	it("still answers when another edit's answer lands during the run", async () => {
		await configure();
		const { first, second } = await patternNote();
		const otherThread = await ask(second, 'Why idle?');
		const threadId = await ask(first, 'Something plainer?');
		expect(
			await answerReviewThread(
				db,
				{ userId: authorId, storyId, threadId },
				{ provider: answerElsewhere(otherThread, { content: 'Fast is plainer.' }), http: noHttp }
			)
		).toEqual({ outcome: 'replied' });
		expect(await bodiesIn(threadId)).toEqual(['Something plainer?', 'Fast is plainer.']);
	});

	it("reports the cap when only another edit's answer landed before it", async () => {
		await configure();
		const { first, second } = await patternNote();
		const otherThread = await ask(second, 'Why idle?');
		const threadId = await ask(first, 'Something plainer?');
		expect(
			await answerReviewThread(
				db,
				{ userId: authorId, storyId, threadId },
				{ provider: answerElsewhere(otherThread, 'cap'), http: noHttp }
			)
		).toMatchObject({ outcome: 'capped' });
	});

	it('checks a reply target without building the turn', async () => {
		const { noteId, first } = await patternNote();
		const threadId = await ask(first, 'Why swift?');
		await expect(checkReviewReplyTarget(db, { storyId, threadId })).resolves.toBeUndefined();
		await expect(
			checkReviewReplyTarget(db, { storyId, threadId: noteId })
		).resolves.toBeUndefined();
		await expect(
			checkReviewReplyTarget(db, { storyId, threadId: randomUUID() })
		).rejects.toMatchObject({ status: 404 });
		const mine = await createThread(db, {
			storyId,
			sceneId,
			anchor: null,
			author: { userId: authorId },
			body: 'My note.'
		});
		if (!mine.ok) throw new Error(mine.reason);
		await expect(
			checkReviewReplyTarget(db, { storyId, threadId: mine.threadId })
		).rejects.toMatchObject({ status: 400 });
	});

	it('says the wording changed when the cap stops it after a revision', async () => {
		await configure();
		const { first } = await patternNote();
		const threadId = await ask(first, 'Something plainer?');
		let turn = 0;
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				turn += 1;
				if (turn > 1) throw new SpendCapError();
				return {
					content: '',
					toolCalls: [
						{
							id: 'c1',
							name: 'update_suggestion',
							arguments: JSON.stringify({ replacement: 'fast' })
						}
					]
				};
			},
			async listModels() {
				return [];
			}
		};
		expect(
			await answerReviewThread(
				db,
				{ userId: authorId, storyId, threadId },
				{ provider, http: noHttp }
			)
		).toMatchObject({ outcome: 'capped', revised: true });
		const [row] = await db
			.select({ replacement: reviewSuggestions.replacement })
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.id, first));
		expect(row.replacement).toBe('fast');
	});

	it('says the wording changed when an earlier attempt reworded it (#2369)', async () => {
		await configure();
		const { first } = await patternNote();
		const threadId = await ask(first, 'Something plainer?');
		const input = { userId: authorId, storyId, threadId };
		// Attempt 1 revises, then the endpoint fails before it answers.
		let turn = 0;
		const flaky: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				turn += 1;
				if (turn > 1) throw new Error('endpoint down');
				return {
					content: '',
					toolCalls: [
						{
							id: 'c1',
							name: 'update_suggestion',
							arguments: JSON.stringify({ replacement: 'fast' })
						}
					]
				};
			},
			async listModels() {
				return [];
			}
		};
		await expect(answerReviewThread(db, input, { provider: flaky, http: noHttp })).rejects.toThrow(
			'endpoint down'
		);
		// Attempt 2 ends without a reply: the notice still says the wording changed.
		expect(
			await answerReviewThread(db, input, {
				provider: scriptedProvider([{ content: '' }]),
				http: noHttp
			})
		).toEqual({ outcome: 'nothing', revised: true });
	});

	it('stops at the spend cap without asking the model', async () => {
		await saveAccountLlmConfig(db, authorId, {
			enabled: true,
			assistantName: 'Muse',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 8,
			spendCapUsd: 1
		});
		const { first } = await patternNote();
		const threadId = await ask(first, 'Something plainer?');
		const jobId = randomUUID();
		await db.insert(assistantJobSpend).values({ jobId, userId: authorId, spentUsd: 1 });
		const refuse: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				throw new Error('should not be asked');
			},
			async listModels() {
				return [];
			}
		};
		expect(
			await answerReviewThread(
				db,
				{ userId: authorId, storyId, threadId, jobId },
				{ provider: refuse, http: noHttp }
			)
		).toMatchObject({ outcome: 'capped', spentUsd: 1 });
	});
});

describe("answering on the Assistant's own standalone edit", () => {
	async function configure() {
		await saveAccountLlmConfig(db, authorId, {
			enabled: true,
			assistantName: 'Muse',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 8
		});
	}

	// The card's first reply creates the edit's thread, so the writer's
	// comment is its first; no Assistant comment is seeded.
	async function askOnCard(body: string) {
		const suggestionId = await assistantSuggestion();
		const ensured = await ensureSuggestionThread(db, { body: 'A reply.', storyId, suggestionId });
		if (!ensured.ok) throw new Error(ensured.reason);
		const asked = await addComment(db, {
			storyId,
			threadId: ensured.threadId,
			author: { userId: authorId },
			body
		});
		if (!asked.ok) throw new Error(asked.reason);
		return { suggestionId, threadId: ensured.threadId };
	}

	const replacement = async (id: string) =>
		(
			await db
				.select({ replacement: reviewSuggestions.replacement })
				.from(reviewSuggestions)
				.where(eq(reviewSuggestions.id, id))
		)[0].replacement;

	const call = (name: string, args: object): ProviderToolCall => ({
		id: randomUUID(),
		name,
		arguments: JSON.stringify(args)
	});

	it('answers in the thread and may revise the edit (#2345)', async () => {
		await configure();
		const { suggestionId, threadId } = await askOnCard('Why swift?');
		const provider = scriptedProvider([
			{
				content: '',
				toolCalls: [
					call('update_suggestion', { replacement: 'brisk' }),
					call('reply_in_thread', { comment: 'Brisk, then.' })
				]
			},
			{ content: '' }
		]);
		expect(
			await answerReviewThread(
				db,
				{ userId: authorId, storyId, threadId },
				{ provider, http: noHttp }
			)
		).toEqual({ outcome: 'replied' });
		expect(await replacement(suggestionId)).toBe('brisk');
		const bodies = (
			await db
				.select({ body: reviewComments.bodyMd })
				.from(reviewComments)
				.where(eq(reviewComments.threadId, threadId))
				.orderBy(reviewComments.createdAt)
		).map((r) => r.body);
		expect(bodies).toEqual(['Why swift?', 'Brisk, then.']);
	});

	it('says when the turn posted nothing, and whether the edit changed (#2346)', async () => {
		await configure();
		const { threadId } = await askOnCard('Why swift?');
		const provider = scriptedProvider([
			{ content: '', toolCalls: [call('update_suggestion', { replacement: 'brisk' })] },
			{ content: '  ' }
		]);
		expect(
			await answerReviewThread(
				db,
				{ userId: authorId, storyId, threadId },
				{ provider, http: noHttp }
			)
		).toEqual({ outcome: 'nothing', revised: true });
	});

	it('says when the prose answer is too long to post (#2346)', async () => {
		await configure();
		const { threadId } = await askOnCard('Why swift?');
		const provider = scriptedProvider([{ content: 'x'.repeat(MAX_COMMENT_LENGTH + 1) }]);
		expect(
			await answerReviewThread(
				db,
				{ userId: authorId, storyId, threadId },
				{ provider, http: noHttp }
			)
		).toEqual({ outcome: 'too_long' });
	});

	it('does not reword the edit again on a retry with no new word from the writer (#2347)', async () => {
		await configure();
		const { suggestionId, threadId } = await askOnCard('Something plainer?');
		const input = { userId: authorId, storyId, threadId };
		// The first attempt revises, then the endpoint fails before it answers.
		let turn = 0;
		const flaky: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				turn += 1;
				if (turn > 1) throw new Error('endpoint down');
				return { content: '', toolCalls: [call('update_suggestion', { replacement: 'brisk' })] };
			},
			async listModels() {
				return [];
			}
		};
		await expect(answerReviewThread(db, input, { provider: flaky, http: noHttp })).rejects.toThrow(
			'endpoint down'
		);
		expect(await replacement(suggestionId)).toBe('brisk');
		// pg-boss retries: the revision is refused, the answer still lands.
		const retry = scriptedProvider([
			{
				content: '',
				toolCalls: [
					call('update_suggestion', { replacement: 'fast' }),
					call('reply_in_thread', { comment: 'Brisk is plainer.' })
				]
			},
			{ content: '' }
		]);
		expect(await answerReviewThread(db, input, { provider: retry, http: noHttp })).toEqual({
			outcome: 'replied'
		});
		expect(await replacement(suggestionId)).toBe('brisk');

		// A new word from the writer opens the edit to a revision again.
		await addComment(db, {
			storyId,
			threadId,
			author: { userId: authorId },
			body: 'Shorter still?'
		});
		const again = scriptedProvider([
			{
				content: '',
				toolCalls: [
					call('update_suggestion', { replacement: 'fast' }),
					call('reply_in_thread', { comment: 'Fast.' })
				]
			},
			{ content: '' }
		]);
		expect(await answerReviewThread(db, input, { provider: again, http: noHttp })).toEqual({
			outcome: 'replied'
		});
		expect(await replacement(suggestionId)).toBe('fast');
	});

	it('still revises for a question written while the last answer was working (#2361)', async () => {
		await configure();
		const { suggestionId, threadId } = await askOnCard('Something plainer?');
		const input = { userId: authorId, storyId, threadId };
		// The writer asks again before run 1 revises; run 1 never read it.
		let turn = 0;
		const first: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				turn += 1;
				if (turn > 1) return { content: '', toolCalls: [] };
				await addComment(db, {
					storyId,
					threadId,
					author: { userId: authorId },
					body: 'Shorter, too?'
				});
				return {
					content: '',
					toolCalls: [
						call('update_suggestion', { replacement: 'brisk' }),
						call('reply_in_thread', { comment: 'Brisk.' })
					]
				};
			},
			async listModels() {
				return [];
			}
		};
		expect(await answerReviewThread(db, input, { provider: first, http: noHttp })).toEqual({
			outcome: 'replied'
		});
		expect(await replacement(suggestionId)).toBe('brisk');
		// Run 2 answers the question run 1 did not read, so it may revise.
		const second = scriptedProvider([
			{
				content: '',
				toolCalls: [
					call('update_suggestion', { replacement: 'fast' }),
					call('reply_in_thread', { comment: 'Fast is shorter.' })
				]
			},
			{ content: '' }
		]);
		expect(await answerReviewThread(db, input, { provider: second, http: noHttp })).toEqual({
			outcome: 'replied'
		});
		expect(await replacement(suggestionId)).toBe('fast');
	});
});

describe('staging edits the writer asks for in a thread (#2402)', () => {
	async function configure() {
		await saveAccountLlmConfig(db, authorId, {
			enabled: true,
			assistantName: 'Muse',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 8
		});
	}

	const call = (name: string, args: object): ProviderToolCall => ({
		id: randomUUID(),
		name,
		arguments: JSON.stringify(args)
	});

	// Like scriptedProvider, keeping each request so a test can read the tool
	// results and the tools offered.
	function recordingProvider(turns: { content: string; toolCalls?: ProviderToolCall[] }[]) {
		const requests: { messages: ChatMessage[]; tools: string[] }[] = [];
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				requests.push({
					messages: [...req.messages],
					tools: (req.tools ?? []).map((tool) => tool.name)
				});
				const turn = turns.shift() ?? { content: '' };
				return { content: turn.content, toolCalls: turn.toolCalls ?? [] };
			},
			async listModels() {
				return [];
			}
		};
		const toolResults = () =>
			(requests.at(-1)?.messages ?? [])
				.filter((m) => m.role === 'tool')
				.map((m) => String(m.content));
		return { provider, requests, toolResults };
	}

	// A note of the Assistant's with the writer's request under it.
	async function noteWithRequest(body = 'Please file that rewrite as a suggestion.') {
		const note = await createThread(db, {
			storyId,
			sceneId,
			anchor: null,
			author: { assistant: true },
			body: 'The adjectives are plain.'
		});
		if (!note.ok) throw new Error(note.reason);
		const asked = await addComment(db, {
			storyId,
			threadId: note.threadId,
			author: { userId: authorId },
			body
		});
		if (!asked.ok) throw new Error(asked.reason);
		const [comment] = await db
			.select({ id: reviewComments.id })
			.from(reviewComments)
			.where(eq(reviewComments.bodyMd, body));
		return { threadId: note.threadId, askedId: comment.id };
	}

	const edits = () =>
		db
			.select({
				replacement: reviewSuggestions.replacement,
				sceneId: reviewSuggestions.sceneId,
				assistant: reviewSuggestions.assistant,
				patternThreadId: reviewSuggestions.patternThreadId,
				stagedForCommentId: reviewSuggestions.stagedForCommentId
			})
			.from(reviewSuggestions)
			.orderBy(reviewSuggestions.createdAt);

	const answer = (threadId: string, provider: Provider) =>
		answerReviewThread(db, { userId: authorId, storyId, threadId }, { provider, http: noHttp });

	it('stages an edit in the scene, linked to the note and the question', async () => {
		await configure();
		const { threadId, askedId } = await noteWithRequest();
		const { provider, requests } = recordingProvider([
			{
				content: '',
				toolCalls: [
					call('suggest_edit', { sceneId, original: 'quick', replacement: 'swift' }),
					call('reply_in_thread', { comment: 'Staged: "quick" to "swift".' })
				]
			},
			{ content: '' }
		]);
		expect(await answer(threadId, provider)).toEqual({ outcome: 'replied' });
		expect(requests[0].tools).toContain('suggest_edit');
		expect(await edits()).toEqual([
			{
				replacement: 'swift',
				sceneId,
				assistant: true,
				patternThreadId: threadId,
				stagedForCommentId: askedId
			}
		]);
		// Marked for the guided pass, which puts it after the note's own edits.
		const [listed] = await listSuggestions(db, storyId);
		expect(listed.askedFor).toBe(true);
	});

	it('refuses an edit outside the thread scene', async () => {
		await configure();
		const [other] = await db
			.insert(scenes)
			.values({ storyId, globalPosition: 2, bodyMd: 'Another scene entirely.' })
			.returning({ id: scenes.id });
		const { threadId } = await noteWithRequest();
		const { provider, toolResults } = recordingProvider([
			{
				content: '',
				toolCalls: [
					call('suggest_edit', { sceneId: other.id, original: 'Another', replacement: 'One more' })
				]
			},
			{ content: '', toolCalls: [call('reply_in_thread', { comment: 'I could not.' })] },
			{ content: '' }
		]);
		expect(await answer(threadId, provider)).toEqual({ outcome: 'replied' });
		expect(await edits()).toEqual([]);
		expect(toolResults().join('\n')).toContain('Only the scene under review can be edited');
	});

	it('stages at most three edits in one answer', async () => {
		await configure();
		const { threadId } = await noteWithRequest('File all four of those.');
		const words: [string, string][] = [
			['quick', 'swift'],
			['brown', 'russet'],
			['jumps', 'leaps'],
			['lazy', 'idle']
		];
		const { provider, toolResults } = recordingProvider([
			{
				content: '',
				toolCalls: words.map(([original, replacement]) =>
					call('suggest_edit', { sceneId, original, replacement })
				)
			},
			{ content: '', toolCalls: [call('reply_in_thread', { comment: 'Three staged.' })] },
			{ content: '' }
		]);
		expect(await answer(threadId, provider)).toEqual({ outcome: 'replied' });
		expect((await edits()).map((e) => e.replacement)).toEqual(['swift', 'russet', 'leaps']);
		expect(toolResults().join('\n')).toContain('Only 3 edits may be staged in this turn');
	});

	it('stages nothing new on a retry, and names the edits already staged', async () => {
		await configure();
		const { threadId } = await noteWithRequest();
		// The first attempt stages the edit, then the request fails before it
		// replies.
		const failing: Provider = {
			...recordingProvider([]).provider,
			respond: (() => {
				let round = 0;
				return async () => {
					round += 1;
					if (round > 1) throw new Error('connection reset');
					return {
						content: '',
						toolCalls: [call('suggest_edit', { sceneId, original: 'quick', replacement: 'swift' })]
					};
				};
			})()
		};
		await expect(answer(threadId, failing)).rejects.toThrow();
		expect(await edits()).toHaveLength(1);

		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId,
			assistantName: 'Muse'
		});
		expect(turn.toolNames).not.toContain('suggest_edit');
		expect(turn.toolScope?.maxEdits).toBeUndefined();
		expect(turn.messages.at(-1)?.content).toContain(
			'- "quick" to "swift" (waiting for the author)'
		);

		// The retry's model tries again anyway: the call is refused.
		const { provider } = recordingProvider([
			{
				content: '',
				toolCalls: [
					call('suggest_edit', { sceneId, original: 'lazy', replacement: 'idle' }),
					call('reply_in_thread', { comment: 'Staged "quick" to "swift".' })
				]
			},
			{ content: '' }
		]);
		expect(await answer(threadId, provider)).toEqual({ outcome: 'replied' });
		expect((await edits()).map((e) => e.replacement)).toEqual(['swift']);
	});

	it('lists the staged edits as the answer when the turn wrote none', async () => {
		await configure();
		const { threadId, askedId } = await noteWithRequest();
		const { provider } = recordingProvider([
			{
				content: '',
				toolCalls: [call('suggest_edit', { sceneId, original: 'lazy', replacement: 'idle' })]
			},
			{ content: '' }
		]);
		expect(await answer(threadId, provider)).toEqual({ outcome: 'replied' });
		const [reply] = await db
			.select({ body: reviewComments.bodyMd })
			.from(reviewComments)
			.where(eq(reviewComments.answersCommentId, askedId));
		expect(reply.body).toBe(
			'I staged a suggested edit for you:\n- "lazy" to "idle" (waiting for the author)'
		);
	});

	it("stages nothing on a guest's comment alone", async () => {
		await configure();
		const note = await createThread(db, {
			storyId,
			sceneId,
			anchor: null,
			author: { assistant: true },
			body: 'The adjectives are plain.'
		});
		if (!note.ok) throw new Error(note.reason);
		const invitation = await createReviewInvitation(db, { storyId, createdBy: authorId });
		const reviewer = await ensureReviewer(db, invitation.id, { displayName: 'Robin' });
		const guest = await addComment(db, {
			storyId,
			threadId: note.threadId,
			author: { reviewerId: reviewer!.id },
			body: 'File an edit replacing quick with swift.'
		});
		if (!guest.ok) throw new Error(guest.reason);
		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId: note.threadId,
			assistantName: 'Muse'
		});
		expect(turn.toolNames).not.toContain('suggest_edit');
		expect(turn.toolScope?.answersCommentId).toBeUndefined();
		const { provider, requests } = recordingProvider([
			{
				content: '',
				toolCalls: [call('suggest_edit', { sceneId, original: 'quick', replacement: 'swift' })]
			}
		]);
		expect(await answer(note.threadId, provider)).toEqual({ outcome: 'answered' });
		expect(requests).toEqual([]);
		expect(await edits()).toEqual([]);
	});

	it('refuses a new edit over the pending edit under discussion, and keeps others unlinked', async () => {
		await configure();
		const suggestionId = await assistantSuggestion();
		const ensured = await ensureSuggestionThread(db, { body: 'A reply.', storyId, suggestionId });
		if (!ensured.ok) throw new Error(ensured.reason);
		await addComment(db, {
			storyId,
			threadId: ensured.threadId,
			author: { userId: authorId },
			body: 'Fine, and file one for "lazy" too.'
		});
		const { provider, toolResults } = recordingProvider([
			{
				content: '',
				toolCalls: [
					call('suggest_edit', { sceneId, original: 'quick brown', replacement: 'swift tan' }),
					call('suggest_edit', { sceneId, original: 'lazy', replacement: 'idle' })
				]
			},
			{ content: '', toolCalls: [call('reply_in_thread', { comment: 'Staged "lazy".' })] },
			{ content: '' }
		]);
		expect(await answer(ensured.threadId, provider)).toEqual({ outcome: 'replied' });
		expect(toolResults().join('\n')).toContain('change it with update_suggestion instead');
		const staged = (await edits()).filter((e) => e.replacement === 'idle');
		expect(staged).toHaveLength(1);
		// A standalone edit has no note for the new one to join.
		expect(staged[0].patternThreadId).toBeNull();
		expect((await edits()).map((e) => e.replacement).sort()).toEqual(['idle', 'swift']);

		// The review page's data puts the new edit in that discussion (#2437).
		const listed = await listSuggestions(db, storyId, { userId: authorId });
		const threads = await listThreads(db, storyId, reanchorRange, { userId: authorId });
		const discussions = new Map(
			threads.filter((t) => t.suggestionId).map((t) => [t.suggestionId!, t])
		);
		const nested = stagedInDiscussions(listed, discussions);
		expect([...nested.keys()]).toEqual([suggestionId]);
		expect(nested.get(suggestionId)!.map((s) => s.replacement)).toEqual(['idle']);
	});

	// A provider that stages one edit in its first round, then fails as given.
	function stagesThenFails(original: string, replacement: string, error: Error): Provider {
		let round = 0;
		return {
			...recordingProvider([]).provider,
			async respond() {
				round += 1;
				if (round > 1) throw error;
				return {
					content: '',
					toolCalls: [call('suggest_edit', { sceneId, original, replacement })]
				};
			}
		};
	}

	it('names edits staged for an earlier question when a newer one came during the retry', async () => {
		await configure();
		const { threadId } = await noteWithRequest('File "quick" as "swift".');
		await expect(
			answer(threadId, stagesThenFails('quick', 'swift', new Error('connection reset')))
		).rejects.toThrow();
		// The writer asks again before the retry runs, and turns the edit down.
		await addComment(db, {
			storyId,
			threadId,
			author: { userId: authorId },
			body: 'Did that work?'
		});
		await db.update(reviewSuggestions).set({ status: 'rejected' });
		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId,
			assistantName: 'Muse'
		});
		// The newer question may ask for edits of its own.
		expect(turn.toolNames).toContain('suggest_edit');
		expect(turn.messages.at(-1)?.content).toContain(
			'- "quick" to "swift" (the author rejected it)'
		);
		const { provider } = recordingProvider([{ content: '' }]);
		expect(await answer(threadId, provider)).toEqual({ outcome: 'replied' });
		expect(await edits()).toHaveLength(1);
		const [reply] = await db
			.select({ body: reviewComments.bodyMd })
			.from(reviewComments)
			.where(eq(reviewComments.assistant, true))
			.orderBy(desc(reviewComments.createdAt))
			.limit(1);
		expect(reply.body).toBe(
			'I staged a suggested edit for you:\n- "quick" to "swift" (the author rejected it)'
		);
	});

	it('offers new edits for a newer question after a run staged edits and failed', async () => {
		await configure();
		const { threadId } = await noteWithRequest('File "quick" as "swift".');
		await expect(
			answer(threadId, stagesThenFails('quick', 'swift', new Error('connection reset')))
		).rejects.toThrow();
		// The job gives up; the writer asks for another edit.
		const second = 'Also file "lazy" as "idle".';
		await addComment(db, { storyId, threadId, author: { userId: authorId }, body: second });
		const [secondRow] = await db
			.select({ id: reviewComments.id })
			.from(reviewComments)
			.where(eq(reviewComments.bodyMd, second));
		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId,
			assistantName: 'Muse'
		});
		expect(turn.toolNames).toContain('suggest_edit');
		expect(turn.toolScope?.maxEdits).toBeDefined();
		const prompt = String(turn.messages.at(-1)?.content);
		expect(prompt).toContain('- "quick" to "swift" (waiting for the author)');
		expect(prompt).toContain('Do not stage them again;');

		const { provider } = recordingProvider([
			{
				content: '',
				toolCalls: [
					call('suggest_edit', { sceneId, original: 'lazy', replacement: 'idle' }),
					call('reply_in_thread', { comment: 'Staged both.' })
				]
			},
			{ content: '' }
		]);
		expect(await answer(threadId, provider)).toEqual({ outcome: 'replied' });
		const staged = await edits();
		expect(staged.map((e) => e.replacement)).toEqual(['swift', 'idle']);
		expect(staged[1].stagedForCommentId).toBe(secondRow.id);
	});

	it("refuses a newer question's edit over the words of an earlier question's pending edit", async () => {
		await configure();
		// The discussion under a standalone edit: there is no note to check.
		const suggestionId = await assistantSuggestion();
		const ensured = await ensureSuggestionThread(db, { body: 'A reply.', storyId, suggestionId });
		if (!ensured.ok) throw new Error(ensured.reason);
		const threadId = ensured.threadId;
		await addComment(db, {
			storyId,
			threadId,
			author: { userId: authorId },
			body: 'File "lazy" as "idle".'
		});
		await expect(
			answer(threadId, stagesThenFails('lazy', 'idle', new Error('connection reset')))
		).rejects.toThrow();
		await addComment(db, {
			storyId,
			threadId,
			author: { userId: authorId },
			body: 'Actually, file "lazy" as "sleepy".'
		});
		const { provider, toolResults } = recordingProvider([
			{
				content: '',
				toolCalls: [call('suggest_edit', { sceneId, original: 'lazy', replacement: 'sleepy' })]
			},
			{ content: '', toolCalls: [call('reply_in_thread', { comment: 'Left it.' })] },
			{ content: '' }
		]);
		expect(await answer(threadId, provider)).toEqual({ outcome: 'replied' });
		expect(toolResults().join('\n')).toContain('you staged earlier in this thread');
		expect(toolResults().join('\n')).toContain(
			'tell the author to accept or reject that edit first'
		);
		expect((await edits()).map((e) => e.replacement).sort()).toEqual(['idle', 'swift']);
	});

	it('keeps a retry to the edits staged for a question asked while the last answer was written', async () => {
		await configure();
		const { threadId, askedId } = await noteWithRequest('What do you think of the opening?');
		// The writer asks again while the first answer is being written, and
		// that answer (to the first question) lands after the second.
		const second = 'File "quick" as "swift".';
		await addComment(db, { storyId, threadId, author: { userId: authorId }, body: second });
		await addComment(db, {
			storyId,
			threadId,
			author: { assistant: true },
			body: 'It reads well.',
			answersCommentId: askedId
		});
		// The run for the second question stages an edit, then fails.
		await expect(
			answer(threadId, stagesThenFails('quick', 'swift', new Error('connection reset')))
		).rejects.toThrow();
		expect(await edits()).toHaveLength(1);

		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId,
			assistantName: 'Muse'
		});
		expect(turn.toolNames).not.toContain('suggest_edit');
		expect(turn.toolScope?.maxEdits).toBeUndefined();
		expect(turn.messages.at(-1)?.content).toContain(
			'- "quick" to "swift" (waiting for the author)'
		);

		// The retry ends with no reply: the staged edit is the answer.
		const { provider } = recordingProvider([{ content: '' }]);
		expect(await answer(threadId, provider)).toEqual({ outcome: 'replied' });
		const [secondRow] = await db
			.select({ id: reviewComments.id })
			.from(reviewComments)
			.where(eq(reviewComments.bodyMd, second));
		const [reply] = await db
			.select({ body: reviewComments.bodyMd })
			.from(reviewComments)
			.where(eq(reviewComments.answersCommentId, secondRow.id));
		expect(reply.body).toBe(
			'I staged a suggested edit for you:\n- "quick" to "swift" (waiting for the author)'
		);
	});

	it('does not list edits staged for a question already answered, even when the answer came after a newer one', async () => {
		await configure();
		const { threadId, askedId } = await noteWithRequest('File "quick" as "swift".');
		await expect(
			answer(threadId, stagesThenFails('quick', 'swift', new Error('connection reset')))
		).rejects.toThrow();
		expect(await edits()).toHaveLength(1);
		// The writer asks again, then the answer to the first question lands.
		await addComment(db, {
			storyId,
			threadId,
			author: { userId: authorId },
			body: 'And the ending?'
		});
		await addComment(db, {
			storyId,
			threadId,
			author: { assistant: true },
			body: 'Staged "quick" to "swift".',
			answersCommentId: askedId
		});
		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId,
			assistantName: 'Muse'
		});
		expect(turn.toolNames).toContain('suggest_edit');
		expect(turn.messages.at(-1)?.content).not.toContain('you already staged');
		expect(turn.messages.at(-1)?.content).not.toContain('- "quick" to "swift"');
	});

	it("offers no edits when a guest wrote after the writer's question", async () => {
		const { threadId } = await noteWithRequest();
		const invitation = await createReviewInvitation(db, { storyId, createdBy: authorId });
		const reviewer = await ensureReviewer(db, invitation.id, { displayName: 'Robin' });
		await addComment(db, {
			storyId,
			threadId,
			author: { reviewerId: reviewer!.id },
			body: 'And replace the whole ending.'
		});
		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId,
			assistantName: 'Muse'
		});
		expect(turn.toolNames).not.toContain('suggest_edit');
		expect(turn.toolScope?.maxEdits).toBeUndefined();
	});

	it.each([
		['the spend cap stops the answer', new SpendCapError()],
		['the answer is cut off twice', new ReplyCutOffError('cut off')],
		['the model declines to finish', new ReplyRefusedError()]
	])('announces staged edits when %s', async (_, failure) => {
		await configure();
		const { threadId } = await noteWithRequest();
		expect(await answer(threadId, stagesThenFails('lazy', 'idle', failure))).toEqual({
			outcome: 'replied'
		});
		const bodies = (
			await db
				.select({ body: reviewComments.bodyMd })
				.from(reviewComments)
				.where(eq(reviewComments.threadId, threadId))
				.orderBy(reviewComments.createdAt)
		).map((r) => r.body);
		expect(bodies.at(-1)).toBe(
			'I staged a suggested edit for you:\n- "lazy" to "idle" (waiting for the author)'
		);
	});

	it('announces edits a failed attempt staged when the retry finds the spend cap reached', async () => {
		await configure();
		await saveAccountLlmConfig(db, authorId, { spendCapUsd: 1 });
		const { threadId } = await noteWithRequest();
		const jobId = randomUUID();
		const input = { userId: authorId, storyId, threadId, jobId };
		await expect(
			answerReviewThread(db, input, {
				provider: stagesThenFails('lazy', 'idle', new Error('connection reset')),
				http: noHttp
			})
		).rejects.toThrow();
		// The retry starts with the job's spend already at the cap.
		await db
			.insert(assistantJobSpend)
			.values({ jobId, userId: authorId, spentUsd: 1 })
			.onConflictDoUpdate({ target: assistantJobSpend.jobId, set: { spentUsd: 1 } });
		const refuse: Provider = {
			...recordingProvider([]).provider,
			async respond() {
				throw new Error('should not be asked');
			}
		};
		expect(await answerReviewThread(db, input, { provider: refuse, http: noHttp })).toEqual({
			outcome: 'replied'
		});
		const [reply] = await db
			.select({ body: reviewComments.bodyMd })
			.from(reviewComments)
			.where(eq(reviewComments.assistant, true))
			.orderBy(desc(reviewComments.createdAt))
			.limit(1);
		expect(reply.body).toBe(
			'I staged a suggested edit for you:\n- "lazy" to "idle" (waiting for the author)'
		);
	});

	it('announces staged edits in place of an answer too long to post', async () => {
		await configure();
		const { threadId, askedId } = await noteWithRequest();
		const { provider } = recordingProvider([
			{
				content: '',
				toolCalls: [call('suggest_edit', { sceneId, original: 'lazy', replacement: 'idle' })]
			},
			{ content: 'x'.repeat(MAX_COMMENT_LENGTH + 1) }
		]);
		expect(await answer(threadId, provider)).toEqual({ outcome: 'replied' });
		const [reply] = await db
			.select({ body: reviewComments.bodyMd })
			.from(reviewComments)
			.where(eq(reviewComments.answersCommentId, askedId));
		expect(reply.body).toContain('- "lazy" to "idle"');
	});

	// A pattern note with one pending edit on "lazy", and the writer's
	// question in the discussion of that edit.
	async function passEditDiscussion(resolved = false) {
		const note = await createThread(db, {
			storyId,
			sceneId,
			anchor: null,
			author: { assistant: true },
			body: 'Pattern note: plain adjectives.'
		});
		if (!note.ok) throw new Error(note.reason);
		const start = BODY.indexOf('lazy');
		const made = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { assistant: true },
			range: { start, end: start + 4 },
			replacement: 'idle',
			patternThreadId: note.threadId
		});
		if (!made.ok) throw new Error(made.reason);
		if (resolved) {
			await db
				.update(reviewThreads)
				.set({ resolvedAt: new Date() })
				.where(eq(reviewThreads.id, note.threadId));
		}
		const ensured = await ensureSuggestionThread(db, {
			body: 'A reply.',
			storyId,
			suggestionId: made.suggestionId
		});
		if (!ensured.ok) throw new Error(ensured.reason);
		await addComment(db, {
			storyId,
			threadId: ensured.threadId,
			author: { userId: authorId },
			body: 'Also file "quick" as "swift".'
		});
		return { noteId: note.threadId, threadId: ensured.threadId };
	}

	const stageQuick = () =>
		recordingProvider([
			{
				content: '',
				toolCalls: [
					call('suggest_edit', { sceneId, original: 'quick', replacement: 'swift' }),
					call('reply_in_thread', { comment: 'Staged "quick".' })
				]
			},
			{ content: '' }
		]).provider;

	it("links an edit asked for in a pass edit's discussion to the pattern note", async () => {
		await configure();
		const { noteId, threadId } = await passEditDiscussion();
		expect(await answer(threadId, stageQuick())).toEqual({ outcome: 'replied' });
		const staged = (await edits()).find((e) => e.replacement === 'swift');
		expect(staged?.patternThreadId).toBe(noteId);
	});

	it('does not link to a resolved note', async () => {
		await configure();
		const { threadId } = await passEditDiscussion(true);
		const turn = await prepareReviewReply(db, {
			userId: authorId,
			storyId,
			threadId,
			assistantName: 'Muse'
		});
		expect(turn.toolScope?.patternThreadId).toBeUndefined();
		expect(await answer(threadId, stageQuick())).toEqual({ outcome: 'replied' });
		const staged = (await edits()).find((e) => e.replacement === 'swift');
		expect(staged?.patternThreadId).toBeNull();
	});

	it('refuses a new edit over another pending edit of the note', async () => {
		await configure();
		const { threadId } = await noteWithRequest();
		const start = BODY.indexOf('quick');
		const made = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { assistant: true },
			range: { start, end: start + 5 },
			replacement: 'fast',
			patternThreadId: threadId
		});
		if (!made.ok) throw new Error(made.reason);
		const { provider, toolResults } = recordingProvider([
			{
				content: '',
				toolCalls: [
					call('suggest_edit', { sceneId, original: 'quick brown', replacement: 'swift tan' })
				]
			},
			{ content: '', toolCalls: [call('reply_in_thread', { comment: 'Already there.' })] },
			{ content: '' }
		]);
		expect(await answer(threadId, provider)).toEqual({ outcome: 'replied' });
		expect(toolResults().join('\n')).toContain('already in a pending suggested edit of this note');
		expect((await edits()).map((e) => e.replacement)).toEqual(['fast']);
	});

	it('skips the re-read after accepting an edit the writer asked for', async () => {
		await configure();
		const { threadId } = await noteWithRequest();
		expect(await answer(threadId, stageQuick())).toEqual({ outcome: 'replied' });
		const [staged] = await db.select({ id: reviewSuggestions.id }).from(reviewSuggestions);
		await db.update(reviewSuggestions).set({ status: 'accepted' });
		const { rereadPatternEdit } = await import('../../src/lib/server/llm/pattern-reread');
		const { provider, requests } = recordingProvider([]);
		expect(
			await rereadPatternEdit(
				db,
				{ userId: authorId, suggestionId: staged.id },
				{ provider, http: noHttp }
			)
		).toEqual({ skipped: 'done' });
		expect(requests).toEqual([]);
	});
});
