import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { isHttpError } from '@sveltejs/kit';
import type pg from 'pg';
import {
	places,
	reviewSuggestions,
	revisions,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import type { Provider, StreamEvent } from '../../src/lib/server/llm/providers/types';
import { ensureTestDatabase } from './test-db';
import { CHAT_WINDOW_TURNS } from '../../src/lib/assistant-chat';
import { MAX_REWRITE_CHARS } from '../../src/lib/assistant-slash';
import { saveModelPricing, saveAccountLlmConfig } from './llm-seed';
import { seedStory, seedUser } from './seed';

// The shared assistant endpoint wrapper: the SSE pump persists a reply only
// when the turn ends cleanly, and the gates refuse a muted story or a muted
// account. The gateway runs for real against the test database; only the
// provider is stubbed.

process.env.APP_SECRET = process.env.APP_SECRET || 'assistant-route-test-secret';

const providerSlot = vi.hoisted(() => ({ current: null as Provider | null }));

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});
vi.mock('../../src/lib/server/llm/providers/index.ts', () => ({
	providerFor: () => {
		if (!providerSlot.current) throw new Error('no stub provider set');
		return providerSlot.current;
	}
}));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { saveStoryLlmOverride, saveUniverseModels } =
	await import('../../src/lib/server/llm/config');
const { CHAT_PROFILE_CHANGED, deleteChat, listChat, listChats, resolveChat } =
	await import('../../src/lib/server/llm/chat-history');
const {
	assistantSseResponse,
	requireAssistantGate,
	requireAssistantStory,
	requireAssistantUniverse,
	throwAssistantError
} = await import('../../src/lib/server/llm/assistant-route');
const { ReplyCutOffError } = await import('../../src/lib/server/llm/gateway');
const chatRoute = await import('../../src/routes/api/assistant/chat/+server');
const chatsRoute = await import('../../src/routes/api/assistant/chats/[id]/+server');
const modelsRoute = await import('../../src/routes/api/assistant/models/+server');
const contextRoute = await import('../../src/routes/api/assistant/context/+server');
const coauthorRoute = await import('../../src/routes/api/assistant/coauthor/+server');
const rereadRoute = await import('../../src/routes/api/assistant/pattern-reread/+server');

let userId: string;
let universeId: string;
let storyId: string;
let sceneId: string;
let chatId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	providerSlot.current = null;
	resetRateLimits();
	await pool.query('truncate table users cascade');
	const [user] = await db
		.insert(users)
		.values({ email: 'w@example.com', displayName: 'Wren', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	userId = user.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'U' })
		.returning({ id: universes.id });
	universeId = universe.id;
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId: userId, title: 'S' })
		.returning({ id: stories.id });
	storyId = story.id;
	const [scene] = await db
		.insert(scenes)
		.values({
			storyId,
			globalPosition: 1,
			title: 'Scene 1',
			bodyMd: 'The first half ends here.\n\nThe second half starts here.'
		})
		.returning({ id: scenes.id });
	sceneId = scene.id;
	chatId = (await resolveChat(db, userId, { storyId }, null, 'Chat'))!;
	await configure(true);
});

afterAll(async () => {
	await pool.end();
});

async function configure(enabled: boolean) {
	await saveAccountLlmConfig(db, userId, {
		enabled,
		assistantName: '',
		persona: 'balanced',
		endpoint: 'https://api.example.com/v1',
		apiKey: 'sk',
		models: { chat: 'chat-model' },
		toolCallBudget: 8
	});
}

// A provider whose live stream is the given generator; respond is unused by the
// plain (tool-less) turns.
function streamingProvider(
	chatStream: (signal?: AbortSignal) => AsyncIterable<StreamEvent>
): Provider {
	return {
		chatStream: (_req, _conn, _http, signal) => chatStream(signal),
		async respond() {
			return { content: '', toolCalls: [] };
		},
		async listModels() {
			return [];
		}
	};
}

function sse(request: Request, enableTools = false, created = false) {
	return assistantSseResponse({
		request,
		userId,
		scope: { storyId },
		chat: { id: chatId, created },
		role: 'chat',
		enableTools,
		messages: [{ role: 'user', content: 'hello' }],
		errorMessage: 'The Assistant could not complete that request.'
	});
}

function parseFrames(text: string): StreamEvent[] {
	return text
		.split('\n\n')
		.filter((chunk) => chunk.startsWith('data: '))
		.map((chunk) => JSON.parse(chunk.slice('data: '.length)) as StreamEvent);
}

async function expectStatus(promise: Promise<unknown>, status: number) {
	try {
		await promise;
	} catch (err) {
		expect(isHttpError(err) && err.status).toBe(status);
		return;
	}
	throw new Error(`expected a ${status}`);
}

describe('assistantSseResponse', () => {
	it('streams the turn and stores the reply once on a clean done', async () => {
		providerSlot.current = streamingProvider(async function* () {
			yield { type: 'token', text: 'Hello, ' };
			yield { type: 'token', text: 'writer.' };
			yield { type: 'done' };
		});
		const response = sse(new Request('http://localhost/api/assistant/chat', { method: 'POST' }));
		expect(response.headers.get('content-type')).toBe('text/event-stream');
		const frames = parseFrames(await response.text());
		expect(frames).toEqual([
			{ type: 'token', text: 'Hello, ' },
			{ type: 'token', text: 'writer.' },
			{ type: 'done' }
		]);
		expect(await listChat(db, userId, chatId)).toEqual([
			{ role: 'assistant', content: 'Hello, writer.', meta: null }
		]);
	});

	it('sends a comment while the model is silent, so a proxy keeps the reply open', async () => {
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
		try {
			let answer = () => {};
			const silent = new Promise<void>((resolve) => (answer = resolve));
			providerSlot.current = streamingProvider(async function* () {
				await silent;
				yield { type: 'token', text: 'At last.' };
				yield { type: 'done' };
			});
			const response = sse(new Request('http://localhost/api/assistant/chat', { method: 'POST' }));
			expect(response.headers.get('x-accel-buffering')).toBe('no');
			const reader = response.body!.getReader();
			// At once, which sends the headers, and again while it stays silent.
			for (const wait of [0, 15_000]) {
				vi.advanceTimersByTime(wait);
				const { value } = await reader.read();
				expect(new TextDecoder().decode(value)).toBe(': wait\n\n');
			}
			answer();
			let rest = '';
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				rest += new TextDecoder().decode(value);
			}
			expect(parseFrames(rest)).toEqual([{ type: 'token', text: 'At last.' }, { type: 'done' }]);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('stores nothing when the client aborts mid-stream', async () => {
		providerSlot.current = streamingProvider(async function* (signal) {
			yield { type: 'token', text: 'A partial ' };
			// Hold the stream open until the client goes away, then fail the way
			// an aborted fetch does.
			await new Promise<void>((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener('abort', () => resolve(), { once: true });
			});
			throw new DOMException('The operation was aborted.', 'AbortError');
		});
		const controller = new AbortController();
		const response = sse(
			new Request('http://localhost/api/assistant/chat', {
				method: 'POST',
				signal: controller.signal
			})
		);
		const reader = response.body!.getReader();
		// The comment that sends the headers.
		await reader.read();
		const first = await reader.read();
		expect(parseFrames(new TextDecoder().decode(first.value))).toEqual([
			{ type: 'token', text: 'A partial ' }
		]);
		controller.abort();
		let rest = '';
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			rest += new TextDecoder().decode(value);
		}
		// No error frame for a client that has gone, and no partial reply stored.
		expect(parseFrames(rest)).toEqual([]);
		expect(await listChat(db, userId, chatId)).toEqual([]);
	});

	it('drops a chat it created when the stream stores nothing', async () => {
		providerSlot.current = streamingProvider(async function* () {
			yield { type: 'error', message: 'upstream failed' };
		});
		const response = sse(
			new Request('http://localhost/api/assistant/recap', { method: 'POST' }),
			false,
			true
		);
		await response.text();
		expect(await listChats(db, userId, { storyId })).toEqual([]);
	});

	it('sends the fallback error and drops the new chat when the messages cannot be prepared', async () => {
		const response = assistantSseResponse({
			request: new Request('http://localhost/api/assistant/chat', { method: 'POST' }),
			userId,
			scope: { storyId },
			chat: { id: chatId, created: true },
			role: 'chat',
			enableTools: false,
			messages: async () => {
				throw new Error('connection terminated');
			},
			errorMessage: 'The Assistant could not complete that request.'
		});
		expect(parseFrames(await response.text())).toEqual([
			{ type: 'error', message: 'The Assistant could not complete that request.' }
		]);
		expect(await listChats(db, userId, { storyId })).toEqual([]);
	});

	it('loses a reply quietly when its chat was deleted mid-stream', async () => {
		providerSlot.current = streamingProvider(async function* () {
			await deleteChat(db, userId, chatId);
			yield { type: 'token', text: 'Too late.' };
			yield { type: 'done' };
		});
		const response = sse(new Request('http://localhost/api/assistant/chat', { method: 'POST' }));
		const frames = parseFrames(await response.text());
		expect(frames.at(-1)).toEqual({ type: 'done' });
		expect(await listChats(db, userId, { storyId })).toEqual([]);
	});

	it('stores nothing when the provider reports an error', async () => {
		providerSlot.current = streamingProvider(async function* () {
			yield { type: 'token', text: 'Half a thought' };
			yield { type: 'error', message: 'upstream failed' };
		});
		const response = sse(new Request('http://localhost/api/assistant/chat', { method: 'POST' }));
		const frames = parseFrames(await response.text());
		expect(frames.at(-1)).toEqual({ type: 'error', message: 'upstream failed' });
		expect(await listChat(db, userId, chatId)).toEqual([]);
	});

	it('stores nothing and sends the fallback error when the provider throws', async () => {
		providerSlot.current = streamingProvider(async function* () {
			yield { type: 'token', text: 'Half a thought' };
			throw new Error('socket hang up');
		});
		const response = sse(new Request('http://localhost/api/assistant/chat', { method: 'POST' }));
		const frames = parseFrames(await response.text());
		expect(frames.at(-1)).toEqual({
			type: 'error',
			message: 'The Assistant could not complete that request.'
		});
		expect(await listChat(db, userId, chatId)).toEqual([]);
	});

	it.each([
		['length' as const, /cut off at the \d+ token limit, twice in a row/],
		['refusal' as const, /declined to answer/],
		['paused' as const, /stopped partway through a web search/],
		[401, /^Endpoint returned 401: Bad key$/]
	])('tells the writer why a turn with tools ended: %s', async (reason, message) => {
		providerSlot.current = {
			...streamingProvider(async function* () {}),
			async respond() {
				if (typeof reason === 'number') throw new Error(`Endpoint returned ${reason}: Bad key`);
				return { content: '', toolCalls: [], finishReason: reason };
			}
		};
		const request = new Request('http://localhost/api/assistant/chat', { method: 'POST' });
		const frames = parseFrames(await sse(request, true).text());
		expect(frames.at(-1)).toEqual({ type: 'error', message: expect.stringMatching(message) });
	});

	it('tells the writer which host the egress guard refused and what to ask the admin', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://llm.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 8
		});
		// Saving refuses a loopback address, so the connection is moved there by hand.
		await pool.query(
			`update connection_profiles set endpoint = 'http://127.0.0.1:9/v1'
			 where id = (select assistant_profile_id from users where id = $1)`,
			[userId]
		);
		// The stub sends through the real guarded transport, which the default
		// policy refuses for a loopback address before connecting.
		providerSlot.current = {
			...streamingProvider(async function* () {}),
			chatStream: async function* (_req, conn, http) {
				await http(`${conn.endpoint}/chat/completions`, { method: 'POST', headers: {} });
				yield { type: 'done' };
			}
		};
		const response = sse(new Request('http://localhost/api/assistant/chat', { method: 'POST' }));
		const frames = parseFrames(await response.text());
		expect(frames.at(-1)).toEqual({
			type: 'error',
			message: expect.stringMatching(
				/^Codex is not allowed to connect to 127\.0\.0\.1, because it is on a private or local network\. Ask your site admin/
			)
		});
	});

	it('attaches a proposal to the stored reply', async () => {
		const turns = [
			{
				content: '',
				toolCalls: [
					{
						id: 'c1',
						name: 'propose_scene_split',
						arguments: JSON.stringify({
							sceneId,
							newSceneStart: 'The second half',
							rationale: 'A clean change of focus.'
						})
					}
				]
			},
			{ content: 'Split before the second half.', toolCalls: [] }
		];
		providerSlot.current = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				return turns.shift() ?? { content: '', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		const response = sse(
			new Request('http://localhost/api/assistant/chat', { method: 'POST' }),
			true
		);
		const frames = parseFrames(await response.text());
		expect(frames.at(-1)).toEqual({ type: 'done' });
		const proposal = {
			sceneId,
			sceneTitle: 'Scene 1',
			before: 'The second half',
			rationale: 'A clean change of focus.'
		};
		expect(await listChat(db, userId, chatId)).toEqual([
			{
				role: 'assistant',
				content: 'Split before the second half.',
				meta: { proposals: [proposal] }
			}
		]);
	});

	it('stores the suggested-entries card with the reply', async () => {
		const turns = [
			{
				content: '',
				toolCalls: [
					{
						id: 'c1',
						name: 'suggest_entity',
						arguments: JSON.stringify({ kind: 'place', name: 'The Salt Road' })
					}
				]
			},
			{ content: 'I suggested a place.', toolCalls: [] }
		];
		providerSlot.current = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				return turns.shift() ?? { content: '', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		const response = sse(
			new Request('http://localhost/api/assistant/chat', { method: 'POST' }),
			true
		);
		const frames = parseFrames(await response.text());
		const href = `/universes/${universeId}/suggestions`;
		expect(frames).toContainEqual({ type: 'suggested', count: 1, href });
		expect(frames.at(-1)).toEqual({ type: 'done' });
		expect(await listChat(db, userId, chatId)).toEqual([
			{
				role: 'assistant',
				content: 'I suggested a place.',
				meta: { suggested: { count: 1, href } }
			}
		]);
	});

	it('stores the cut-short note with a reply that hit the tool-call limit', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'm' },
			toolCallBudget: 1
		});
		providerSlot.current = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				return req.toolChoice === 'none'
					? { content: 'What I read so far.', toolCalls: [] }
					: {
							content: '',
							toolCalls: [{ id: 'c1', name: 'get_scene', arguments: JSON.stringify({ sceneId }) }]
						};
			},
			async listModels() {
				return [];
			}
		};
		const response = sse(
			new Request('http://localhost/api/assistant/chat', { method: 'POST' }),
			true
		);
		const frames = parseFrames(await response.text());
		expect(frames).toContainEqual({ type: 'stopped', reason: 'budget' });
		expect(await listChat(db, userId, chatId)).toEqual([
			{ role: 'assistant', content: 'What I read so far.', meta: { stopped: 'budget' } }
		]);
	});

	it('stores a reply that was cut short before any text, so its note survives a reload', async () => {
		providerSlot.current = streamingProvider(async function* () {
			yield { type: 'stopped', reason: 'context' };
			yield { type: 'done' };
		});
		const response = sse(new Request('http://localhost/api/assistant/chat', { method: 'POST' }));
		expect(parseFrames(await response.text())).toEqual([
			{ type: 'stopped', reason: 'context' },
			{ type: 'done' }
		]);
		expect(await listChat(db, userId, chatId)).toEqual([
			{ role: 'assistant', content: '', meta: { stopped: 'context' } }
		]);
	});

	it('sends an error and no done when the reply cannot be stored', async () => {
		providerSlot.current = streamingProvider(async function* () {
			yield { type: 'token', text: 'Lost.' };
			yield { type: 'done' };
		});
		const insert = vi.spyOn(db, 'insert').mockImplementationOnce(() => {
			throw new Error('the database went away');
		});
		try {
			const response = sse(new Request('http://localhost/api/assistant/chat', { method: 'POST' }));
			expect(parseFrames(await response.text())).toEqual([
				{ type: 'token', text: 'Lost.' },
				{ type: 'error', message: 'The Assistant could not complete that request.' }
			]);
		} finally {
			insert.mockRestore();
		}
		expect(await listChat(db, userId, chatId)).toEqual([]);
	});
});

describe('assistant gates', () => {
	it('requireAssistantGate refuses a muted story and allows it again once cleared', async () => {
		await saveStoryLlmOverride(db, storyId, { enabled: false });
		await expectStatus(requireAssistantGate(userId, storyId), 403);
		await expectStatus(requireAssistantStory(userId, storyId), 403);
		await saveStoryLlmOverride(db, storyId, { enabled: null });
		await expect(requireAssistantGate(userId, storyId)).resolves.toMatchObject({
			surfacesEnabled: true
		});
	});

	it('requireAssistantStory 404s a story the user does not own', async () => {
		const [other] = await db
			.insert(users)
			.values({ email: 'o@example.com', displayName: 'Other', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		await expectStatus(requireAssistantStory(other.id, storyId), 404);
	});

	it('requireAssistantUniverse checks the account gate', async () => {
		await expect(requireAssistantUniverse(userId, universeId)).resolves.toMatchObject({
			id: universeId
		});
		await configure(false);
		await expectStatus(requireAssistantUniverse(userId, universeId), 403);
	});

	it('the chat endpoint refuses a muted story and stores no turn', async () => {
		providerSlot.current = streamingProvider(async function* () {
			yield { type: 'token', text: 'should not run' };
			yield { type: 'done' };
		});
		await saveStoryLlmOverride(db, storyId, { enabled: false });
		const request = new Request('http://localhost/api/assistant/chat', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ storyId, messages: [{ role: 'user', content: 'hello' }] })
		});
		await expectStatus(
			chatRoute.POST({
				request,
				locals: { user: { id: userId } }
			} as unknown as Parameters<typeof chatRoute.POST>[0]) as Promise<unknown>,
			403
		);
		expect(await listChat(db, userId, chatId)).toEqual([]);
	});
});

describe('chats over the endpoints', () => {
	function chatPost(body: object, as = userId) {
		const request = new Request('http://localhost/api/assistant/chat', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});
		return chatRoute.POST({
			request,
			locals: { user: { id: as } }
		} as unknown as Parameters<typeof chatRoute.POST>[0]) as Promise<Response>;
	}

	function onChat(method: 'GET' | 'DELETE', id: string, as = userId) {
		return chatsRoute[method]({
			params: { id },
			locals: { user: { id: as } }
		} as unknown as Parameters<typeof chatsRoute.GET>[0]) as Promise<Response>;
	}

	// The chat endpoint offers tools, so a reply can come back either way.
	beforeEach(() => {
		providerSlot.current = {
			...streamingProvider(async function* () {
				yield { type: 'token', text: 'Answer.' };
				yield { type: 'done' };
			}),
			async respond() {
				return { content: 'Answer.', toolCalls: [] };
			}
		};
	});

	it('starts a new chat titled from the first message and says which', async () => {
		const response = await chatPost({
			storyId,
			messages: [{ role: 'user', content: 'Who is   Marra?' }]
		});
		await response.text();
		const newId = response.headers.get('x-chat-id')!;
		expect(newId).not.toBe(chatId);
		const chats = await listChats(db, userId, { storyId });
		expect(chats[0]).toMatchObject({ id: newId, title: 'Who is Marra?' });
		expect((await listChat(db, userId, newId)).map((m) => m.content)).toEqual([
			'Who is   Marra?',
			'Answer.'
		]);
	});

	it('continues the named chat', async () => {
		const response = await chatPost({
			storyId,
			chatId,
			messages: [{ role: 'user', content: 'Go on.' }]
		});
		await response.text();
		expect(response.headers.get('x-chat-id')).toBe(chatId);
		expect(await listChat(db, userId, chatId)).toHaveLength(2);
		expect(await listChats(db, userId, { storyId })).toHaveLength(1);
	});

	it('404s a chat from another scope or another writer', async () => {
		const universeChat = (await resolveChat(db, userId, { universeId }, null, 'U'))!;
		await expectStatus(
			chatPost({ storyId, chatId: universeChat, messages: [{ role: 'user', content: 'x' }] }),
			404
		);
		const [other] = await db
			.insert(users)
			.values({ email: 'o@example.com', displayName: 'O', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		await expectStatus(onChat('GET', chatId, other.id), 404);
		await expectStatus(onChat('DELETE', chatId, other.id), 404);
		expect(await listChats(db, userId, { storyId })).toHaveLength(1);
	});

	it('starts a new chat under the id the panel picked, and reaches it again by that id', async () => {
		const picked = '0f8fad5b-d9cb-469f-a165-70867728950e';
		const first = await chatPost({
			storyId,
			newChatId: picked,
			messages: [{ role: 'user', content: 'First.' }]
		});
		await first.text();
		expect(first.headers.get('x-chat-id')).toBe(picked);
		expect(first.headers.get('x-chat-created')).toBe('1');
		// The panel never learned the id (stopped early), so it sends it again.
		const again = await chatPost({
			storyId,
			newChatId: picked,
			messages: [{ role: 'user', content: 'Second.' }]
		});
		await again.text();
		expect(again.headers.get('x-chat-id')).toBe(picked);
		// The chat already held the first send: its stored title comes back.
		expect(again.headers.get('x-chat-created')).toBe('0');
		expect(decodeURIComponent(again.headers.get('x-chat-title') ?? '')).toBe('First.');
		expect((await listChat(db, userId, picked)).map((m) => m.content)).toEqual([
			'First.',
			'Answer.',
			'Second.',
			'Answer.'
		]);
	});

	it("refuses a picked id that is another writer's chat, another story's, or not a uuid", async () => {
		const [other] = await db
			.insert(users)
			.values({ email: 'p@example.com', displayName: 'P', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		const [otherUniverse] = await db
			.insert(universes)
			.values({ ownerId: other.id, name: 'P' })
			.returning({ id: universes.id });
		const [otherStory] = await db
			.insert(stories)
			.values({ universeId: otherUniverse.id, ownerId: other.id, title: 'P' })
			.returning({ id: stories.id });
		await saveAccountLlmConfig(db, other.id, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 8
		});
		// Another writer, on their own story, naming this writer's chat.
		await expectStatus(
			chatPost(
				{
					storyId: otherStory.id,
					newChatId: chatId,
					messages: [{ role: 'user', content: 'x' }]
				},
				other.id
			),
			404
		);
		// The same writer, naming a chat that belongs to another story.
		const [second] = await db
			.insert(stories)
			.values({ universeId, ownerId: userId, title: 'S2' })
			.returning({ id: stories.id });
		await expectStatus(
			chatPost({
				storyId: second.id,
				newChatId: chatId,
				messages: [{ role: 'user', content: 'x' }]
			}),
			404
		);
		await expectStatus(
			chatPost({ storyId, newChatId: 'nope', messages: [{ role: 'user', content: 'x' }] }),
			400
		);
		expect(await listChat(db, userId, chatId)).toHaveLength(0);
	});

	it('does not load or delete a chat whose story is in the trash', async () => {
		await db.update(stories).set({ deletedAt: new Date() });
		await expectStatus(onChat('GET', chatId), 404);
		await expectStatus(onChat('DELETE', chatId), 404);
		await db.update(stories).set({ deletedAt: null });
		expect(await listChats(db, userId, { storyId })).toHaveLength(1);
	});

	it('runs a chat on its own model and keeps that choice with the chat', async () => {
		const models: string[] = [];
		providerSlot.current = {
			...streamingProvider(async function* () {
				yield { type: 'token', text: 'Answer.' };
				yield { type: 'done' };
			}),
			chatStream: (req) => {
				models.push(req.model);
				return (async function* (): AsyncIterable<StreamEvent> {
					yield { type: 'token', text: 'Answer.' };
					yield { type: 'done' };
				})();
			},
			async respond(req) {
				models.push(req.model);
				return { content: 'Answer.', toolCalls: [] };
			}
		};
		await (
			await chatPost({
				storyId,
				chatId,
				messages: [{ role: 'user', content: 'Hi.' }],
				settings: { model: 'other-model', effort: 'bogus' }
			})
		).text();
		expect(models.at(-1)).toBe('other-model');
		expect((await (await onChat('GET', chatId)).json()).settings).toEqual({ model: 'other-model' });

		// A send without a setting (an older client) leaves the stored choice
		// alone and runs on it.
		models.length = 0;
		await (
			await chatPost({ storyId, chatId, messages: [{ role: 'user', content: 'Again.' }] })
		).text();
		expect(models.at(-1)).toBe('other-model');
		expect((await (await onChat('GET', chatId)).json()).settings).toEqual({ model: 'other-model' });

		// Anything but a settings object leaves it alone too.
		await (
			await chatPost({
				storyId,
				chatId,
				messages: [{ role: 'user', content: 'Third.' }],
				settings: null
			})
		).text();
		expect(models.at(-1)).toBe('other-model');
		expect((await (await onChat('GET', chatId)).json()).settings).toEqual({ model: 'other-model' });

		// Picking Default in the chip clears it, and the next send runs on the default.
		const patch = async (body: unknown) =>
			chatsRoute.PATCH({
				params: { id: chatId },
				request: new Request('http://localhost', {
					method: 'PATCH',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body)
				}),
				locals: { user: { id: userId } }
			} as unknown as Parameters<typeof chatsRoute.PATCH>[0]);
		// The effort alone keeps the stored model, so a tab that has not seen a
		// newer model pick does not put the old one back.
		expect((await patch({ effort: 'high' })).status).toBe(200);
		expect((await (await onChat('GET', chatId)).json()).settings).toEqual({
			model: 'other-model',
			effort: 'high'
		});
		await expectStatus(patch({ effort: 'loud' }), 400);
		// Clearing takes an explicit {}.
		await expectStatus(patch({}), 400);
		const patched = await patch({ settings: {} });
		expect(patched.status).toBe(200);
		expect((await (await onChat('GET', chatId)).json()).settings).toEqual({});
		await (
			await chatPost({
				storyId,
				chatId,
				messages: [{ role: 'user', content: 'Once more.' }],
				settings: {}
			})
		).text();
		expect(models.at(-1)).toBe('chat-model');
	});

	it('starts the response before a slow summary, and says once turns were summarised (#2967)', async () => {
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
		try {
			let finishSummary = () => {};
			const slow = new Promise<void>((resolve) => (finishSummary = resolve));
			let calls = 0;
			providerSlot.current = {
				...providerSlot.current!,
				async respond() {
					calls += 1;
					if (calls > 1) return { content: 'Answer.', toolCalls: [] };
					await slow;
					return { content: 'Marra left home.', toolCalls: [] };
				}
			};
			const response = await chatPost({
				storyId,
				chatId,
				messages: Array.from({ length: CHAT_WINDOW_TURNS }, (_, i) => ({
					role: i % 2 ? 'user' : 'assistant',
					content: `Turn ${i}`
				}))
			});
			const reader = response.body!.getReader();
			vi.advanceTimersByTime(15_000);
			const first = await reader.read();
			expect(new TextDecoder().decode(first.value)).toBe(': wait\n\n');
			finishSummary();
			let rest = '';
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				rest += new TextDecoder().decode(value);
			}
			expect(calls).toBe(2);
			expect(parseFrames(rest)).toEqual([
				{ type: 'summarised' },
				{ type: 'token', text: 'Answer.' },
				{ type: 'done' }
			]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('sends two user turns in a row as one, so the turns alternate', async () => {
		const roles: string[][] = [];
		const contents: string[][] = [];
		const answer = async function* (): AsyncIterable<StreamEvent> {
			yield { type: 'token', text: 'Answer.' };
			yield { type: 'done' };
		};
		const record = (messages: { role: string; content: string }[]) => {
			const turns = messages.filter((m) => m.role !== 'system');
			roles.push(turns.map((m) => m.role));
			contents.push(turns.map((m) => m.content));
		};
		providerSlot.current = {
			...streamingProvider(answer),
			chatStream: (req) => {
				record(req.messages);
				return answer();
			},
			async respond(req) {
				record(req.messages);
				return { content: 'Answer.', toolCalls: [] };
			}
		};
		// The reply to the first question was stopped, so it is not in the history.
		await (
			await chatPost({
				storyId,
				chatId,
				messages: [
					{ role: 'user', content: 'First question.' },
					{ role: 'user', content: 'Second question.' }
				]
			})
		).text();
		expect(roles.at(-1)).toEqual(['user']);
		expect(contents.at(-1)![0]).toBe('First question.\n\nSecond question.');
	});

	it("states the story's language and house style to a story chat, and nothing when unset", async () => {
		const systems: string[] = [];
		const answer = async function* (): AsyncIterable<StreamEvent> {
			yield { type: 'token', text: 'Answer.' };
			yield { type: 'done' };
		};
		const record = (messages: { role: string; content: string }[]) =>
			systems.push(
				messages
					.filter((m) => m.role === 'system')
					.map((m) => m.content)
					.join('\n')
			);
		providerSlot.current = {
			...streamingProvider(answer),
			chatStream: (req) => {
				record(req.messages);
				return answer();
			},
			async respond(req) {
				record(req.messages);
				return { content: 'Answer.', toolCalls: [] };
			}
		};
		const ask = async () =>
			(await chatPost({ storyId, chatId, messages: [{ role: 'user', content: 'Hi.' }] })).text();

		await ask();
		const unset = systems.at(-1)!;
		expect(unset).not.toContain('The story is written in');
		expect(unset).not.toContain('House style:');
		expect(unset).not.toContain('The writer uses these on purpose');
		expect(unset).not.toContain("The writer's own notes");

		await db.update(universes).set({ language: 'en-GB' }).where(eq(universes.id, universeId));
		await db
			.update(stories)
			.set({
				assistantPreferences: { quoteMarks: 'single', filterVerbs: 'leave' },
				assistantNotes: 'Long sentences on purpose.'
			})
			.where(eq(stories.id, storyId));
		await ask();
		expect(systems.at(-1)).toContain('The story is written in British English.');
		expect(systems.at(-1)).toContain('Answer the writer in the language they write to you in.');
		expect(systems.at(-1)).toContain('House style: single quotation marks');
		expect(systems.at(-1)).toContain('Keep to it.');
		expect(systems.at(-1)).toContain('unless the writer asks about them');
		expect(systems.at(-1)).toContain('filter verbs');
		expect(systems.at(-1)).toContain(
			"--- the writer's notes ---\nLong sentences on purpose.\n--- end of the notes ---"
		);

		// Cleared again, the frame reads exactly as it did before anything was set.
		await db.update(universes).set({ language: null }).where(eq(universes.id, universeId));
		await db
			.update(stories)
			.set({ assistantPreferences: {}, assistantNotes: null })
			.where(eq(stories.id, storyId));
		await ask();
		expect(systems.at(-1)).toBe(unset);
	});

	it('sends attachments with the newest message only, and stores them with it', async () => {
		const sent: string[][] = [];
		const answer = async function* (): AsyncIterable<StreamEvent> {
			yield { type: 'token', text: 'Answer.' };
			yield { type: 'done' };
		};
		providerSlot.current = {
			...streamingProvider(answer),
			chatStream: (req) => {
				sent.push(req.messages.filter((m) => m.role === 'user').map((m) => m.content));
				return answer();
			},
			async respond(req) {
				sent.push(req.messages.filter((m) => m.role === 'user').map((m) => m.content));
				return { content: 'Answer.', toolCalls: [] };
			}
		};
		const attachment = { kind: 'scene', id: sceneId, label: 'Scene 1' };
		// Gone since it was picked: left out, and the header says which were sent.
		const gone = { kind: 'note', id: '11111111-1111-4111-8111-111111111111', label: 'Old' };
		// Renamed since it was picked: stored, and reported, under its name now.
		const stale = { ...attachment, label: 'An older title' };
		const first = await chatPost({
			storyId,
			chatId,
			messages: [{ role: 'user', content: 'Where to cut?', attachments: [stale, gone] }]
		});
		await first.text();
		expect(first.headers.get('x-chat-attachments')).toBe(`scene:${sceneId}=Scene%201`);
		expect(sent.at(-1)!.at(-1)).toContain('The first half ends here.');
		expect((await listChat(db, userId, chatId))[0].meta).toEqual({ attachments: [attachment] });

		// The next message names the earlier attachment but does not send it again.
		await (
			await chatPost({
				storyId,
				chatId,
				messages: [
					{ role: 'user', content: 'Where to cut?', attachments: [attachment] },
					{ role: 'assistant', content: 'Answer.' },
					{ role: 'user', content: 'And then?' }
				]
			})
		).text();
		const last = sent.at(-1)!;
		expect(last[0]).toContain(
			'(The writer attached scene "Scene 1" to this message. The text was sent with that message and is not repeated here.)'
		);
		// A message without attachments says nothing about them.
		expect(
			(
				await chatPost({ storyId, chatId, messages: [{ role: 'user', content: 'Hi.' }] })
			).headers.get('x-chat-attachments')
		).toBeNull();
		expect(last.join('\n')).not.toContain('The first half ends here.');
	});

	it('stores what an entry is as read here, not as the browser sent it', async () => {
		const [place] = await db
			.insert(places)
			.values({ universeId, ownerId: userId, name: 'The Quay' })
			.returning({ id: places.id });
		const forged = { kind: 'entity', id: place.id, label: 'The Quay', entityType: 'character' };
		const response = await chatPost({
			storyId,
			chatId,
			messages: [{ role: 'user', content: 'Where is it?', attachments: [forged] }]
		});
		await response.text();
		expect(response.headers.get('x-chat-attachments')).toBe(`entity:${place.id}`);
		// Straight from the table: listChat fills in a missing type when it reads.
		const stored = await pool.query(
			`select meta from assistant_chat_messages where chat_id = $1 order by created_at limit 1`,
			[chatId]
		);
		expect(stored.rows[0].meta).toEqual({
			attachments: [{ ...forged, entityType: 'place' }]
		});
	});

	it('reports an attachment that was both cut to fit and renamed', async () => {
		await pool.query(`update scenes set body_md = repeat('A long night. ', 4000) where id = $1`, [
			sceneId
		]);
		const response = await chatPost({
			storyId,
			chatId,
			messages: [
				{
					role: 'user',
					content: 'Too long?',
					attachments: [{ kind: 'scene', id: sceneId, label: 'An older title' }]
				}
			]
		});
		await response.text();
		expect(response.headers.get('x-chat-attachments')).toBe(`scene:${sceneId}!=Scene%201`);
		expect((await listChat(db, userId, chatId))[0].meta).toEqual({
			attachments: [{ kind: 'scene', id: sceneId, label: 'Scene 1', shortened: true }]
		});
	});

	it('drops a new chat again when a step before its first turn fails', async () => {
		// A stored key that no longer decrypts makes the config unreadable.
		await pool.query(
			`update connection_profiles set api_key_enc = 'not-a-secret'
			 where id = (select assistant_profile_id from users where id = $1)`,
			[userId]
		);
		const before = (await listChats(db, userId, { storyId })).length;
		const response = await chatPost({
			storyId,
			newChatId: '22222222-2222-4222-8222-222222222222',
			messages: [{ role: 'user', content: 'Hi.' }]
		});
		expect(response.status).toBe(500);
		expect(await listChats(db, userId, { storyId })).toHaveLength(before);
	});

	it('says the message was not stored when a step before storing it fails', async () => {
		await pool.query(
			`update connection_profiles set api_key_enc = 'not-a-secret'
			 where id = (select assistant_profile_id from users where id = $1)`,
			[userId]
		);
		const response = await chatPost({
			storyId,
			chatId,
			messages: [{ role: 'user', content: 'Hi.' }]
		});
		expect(response.status).toBe(500);
		expect(response.headers.get('x-chat-stored')).toBe('0');
		expect((await response.json()).message).toMatch(/before your message was stored/);
		expect(await listChat(db, userId, chatId)).toEqual([]);
	});

	it('refuses a model pick made under an Assistant profile no longer in use (#2583)', async () => {
		const {
			rows: [{ profile }]
		} = await pool.query<{ profile: string }>(
			'select assistant_profile_id as profile from users where id = $1',
			[userId]
		);
		const patch = (body: unknown) =>
			chatsRoute.PATCH({
				params: { id: chatId },
				request: new Request('http://localhost', {
					method: 'PATCH',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body)
				}),
				locals: { user: { id: userId } }
			} as unknown as Parameters<typeof chatsRoute.PATCH>[0]);
		expect((await patch({ settings: { model: 'x' }, profileId: profile })).status).toBe(200);

		// The panel's model list came from another profile (switched in another tab).
		const stale = '33333333-3333-4333-8333-333333333333';
		const refused = await patch({ settings: { model: 'y' }, profileId: stale });
		expect(refused.status).toBe(409);
		const body = await refused.json();
		expect(body).toMatchObject({ message: CHAT_PROFILE_CHANGED, profileId: profile });
		expect(body.model.model).toBe('chat-model');
		expect((await (await onChat('GET', chatId)).json()).settings).toEqual({ model: 'x' });
		expect((await patch({ settings: { model: 'y' }, profileId: null })).status).toBe(409);
		expect((await patch({ settings: { model: 'y' }, profileId: 'not-a-uuid' })).status).toBe(409);
		// The same pick again under the profile in use writes nothing and is fine.
		expect((await patch({ settings: { model: 'x' }, profileId: profile })).status).toBe(200);
		// The effort alone and clearing the pick are not checked: neither names a model.
		expect((await patch({ effort: 'high' })).status).toBe(200);
		expect((await (await onChat('GET', chatId)).json()).settings).toEqual({
			model: 'x',
			effort: 'high'
		});
		expect((await patch({ settings: {}, profileId: stale })).status).toBe(200);
		expect((await (await onChat('GET', chatId)).json()).settings).toEqual({});
		// An effort with no model (Default) is not a pick from the list either.
		expect((await patch({ settings: { effort: 'low' }, profileId: stale })).status).toBe(200);
		expect((await (await onChat('GET', chatId)).json()).settings).toEqual({ effort: 'low' });
		// A tab from before the check sends no profile id and saves as before.
		expect((await patch({ settings: { model: 'z' } })).status).toBe(200);
		expect((await (await onChat('GET', chatId)).json()).settings).toEqual({ model: 'z' });

		// A new chat's first send with such a pick stores nothing and leaves no chat.
		const before = (await listChats(db, userId, { storyId })).length;
		const sent = await chatPost({
			storyId,
			newChatId: '44444444-4444-4444-8444-444444444444',
			messages: [{ role: 'user', content: 'Hi.' }],
			settings: { model: 'y' },
			profileId: stale
		});
		expect(sent.status).toBe(409);
		expect(sent.headers.get('x-chat-stored')).toBe('0');
		expect((await sent.json()).profileId).toBe(profile);
		expect(await listChats(db, userId, { storyId })).toHaveLength(before);
		// With no model picked there is nothing to check: the send goes ahead,
		// and an effort alone is saved.
		const plain = await chatPost({
			storyId,
			newChatId: '55555555-5555-4555-8555-555555555555',
			messages: [{ role: 'user', content: 'Hi.' }],
			settings: {},
			profileId: stale
		});
		expect(plain.status).toBe(200);
		await plain.text();
		const effortChat = '66666666-6666-4666-8666-666666666666';
		const effortOnly = await chatPost({
			storyId,
			newChatId: effortChat,
			messages: [{ role: 'user', content: 'Hi.' }],
			settings: { effort: 'high' },
			profileId: stale
		});
		expect(effortOnly.status).toBe(200);
		await effortOnly.text();
		expect((await (await onChat('GET', effortChat)).json()).settings).toEqual({ effort: 'high' });
	});

	it("refuses to save the model on another writer's chat", async () => {
		const [other] = await db
			.insert(users)
			.values({ email: 'o@example.com', displayName: 'O', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		await expectStatus(
			Promise.resolve(
				chatsRoute.PATCH({
					params: { id: chatId },
					request: new Request('http://localhost', {
						method: 'PATCH',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ settings: { model: 'x' } })
					}),
					locals: { user: { id: other.id } }
				} as unknown as Parameters<typeof chatsRoute.PATCH>[0])
			),
			404
		);
		expect((await (await onChat('GET', chatId)).json()).settings).toEqual({});
	});

	it('loads and deletes a chat', async () => {
		await (
			await chatPost({ storyId, chatId, messages: [{ role: 'user', content: 'Hi.' }] })
		).text();
		const loaded = await (await onChat('GET', chatId)).json();
		expect(loaded).toEqual({
			messages: [
				{ role: 'user', content: 'Hi.', meta: null },
				{ role: 'assistant', content: 'Answer.', meta: null }
			],
			summarised: false,
			settings: {}
		});
		expect((await onChat('DELETE', chatId)).status).toBe(200);
		expect(await listChats(db, userId, { storyId })).toEqual([]);
	});
});

describe('the model list', () => {
	function getModels(query = '', as = userId) {
		return modelsRoute.GET({
			url: new URL(`http://localhost/api/assistant/models${query}`),
			locals: { user: { id: as } }
		} as unknown as Parameters<typeof modelsRoute.GET>[0]) as Promise<Response>;
	}

	it("lists the endpoint's models with the ones already set", async () => {
		providerSlot.current = {
			...streamingProvider(async function* () {}),
			async listModels() {
				return [{ id: 'b-model' }, { id: 'a-model' }];
			}
		};
		// With the Assistant profile the list is for, which a pick from it carries (#2583).
		const {
			rows: [{ profile }]
		} = await pool.query<{ profile: string }>(
			'select assistant_profile_id as profile from users where id = $1',
			[userId]
		);
		expect(await (await getModels()).json()).toEqual({
			models: ['a-model', 'b-model', 'chat-model'],
			complete: true,
			profileId: profile
		});
	});

	it('still offers the models already set when the endpoint cannot list them', async () => {
		providerSlot.current = {
			...streamingProvider(async function* () {}),
			async listModels() {
				throw new Error('no listing');
			}
		};
		expect(await (await getModels()).json()).toMatchObject({
			models: ['chat-model'],
			complete: false
		});
	});

	it('refuses while the Assistant is off', async () => {
		await configure(false);
		await expectStatus(getModels(), 403);
	});

	it("offers a model set for the story the panel is on, to that story's writer only", async () => {
		providerSlot.current = {
			...streamingProvider(async function* () {}),
			async listModels() {
				throw new Error('no listing');
			}
		};
		await saveStoryLlmOverride(db, storyId, { models: { chat: 'story-model' } });
		expect((await (await getModels(`?storyId=${storyId}`)).json()).models).toEqual(['story-model']);
		expect((await (await getModels()).json()).models).toEqual(['chat-model']);
		const [other] = await db
			.insert(users)
			.values({ email: 'o@example.com', displayName: 'O', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		await saveAccountLlmConfig(db, other.id, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 8
		});
		await expectStatus(getModels(`?storyId=${storyId}`, other.id), 404);

		// The same for a universe, and a story in it offers the universe's too.
		await saveUniverseModels(db, universeId, { utility: 'universe-model' });
		expect((await (await getModels(`?universeId=${universeId}`)).json()).models).toEqual([
			'chat-model',
			'universe-model'
		]);
		expect((await (await getModels(`?storyId=${storyId}`)).json()).models).toEqual([
			'story-model',
			'universe-model'
		]);
		await expectStatus(getModels(`?universeId=${universeId}`, other.id), 404);
	});
});

describe('writing and rewriting a passage', () => {
	function coauthor(body: object, as = userId) {
		return coauthorRoute.POST({
			request: new Request('http://localhost/api/assistant/coauthor', {
				method: 'POST',
				body: JSON.stringify({ storyId, sceneId, instruction: 'Tighten it.', ...body })
			}),
			locals: { user: { id: as } }
		} as unknown as Parameters<typeof coauthorRoute.POST>[0]) as Promise<Response>;
	}

	// A provider that answers with the given reply; `prompts` collects what it was sent.
	function replying(content: string, finishReason: 'stop' | 'length' = 'stop') {
		const prompts: string[] = [];
		providerSlot.current = {
			...streamingProvider(async function* () {}),
			async respond(req) {
				prompts.push(JSON.stringify(req.messages));
				return { content, toolCalls: [], finishReason };
			}
		};
		return prompts;
	}

	const selection = (text: string) => ({ reference: { kind: 'selection', text } });

	it('sends a passage at the limit whole, and refuses a longer one', async () => {
		const prompts = replying('Shorter.');
		const longest = `${'x'.repeat(MAX_REWRITE_CHARS - 8)}THE-TAIL`;
		const response = await coauthor({ rewrite: true, ...selection(longest) });
		expect(await response.json()).toEqual({ text: 'Shorter.', cutOff: false });
		expect(prompts[0]).toContain('THE-TAIL');
		expect(prompts[0]).toContain('Rewrite this passage of the current scene:');
		await expectStatus(coauthor({ rewrite: true, ...selection(`x${longest}`) }), 400);
		expect(prompts).toHaveLength(1);
	});

	it('takes a longer selection as the place to write from', async () => {
		replying('More.');
		const response = await coauthor(selection('x'.repeat(MAX_REWRITE_CHARS + 1)));
		expect(response.status).toBe(200);
	});

	it('says when the reply stopped at the length limit', async () => {
		replying('Half a sent', 'length');
		const response = await coauthor({ rewrite: true, ...selection('A passage.') });
		expect(await response.json()).toEqual({ text: 'Half a sent', cutOff: true });
	});

	it("refuses another writer's story", async () => {
		const prompts = replying('Never.');
		const [other] = await db
			.insert(users)
			.values({ email: 'o@example.com', displayName: 'O', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		await expectStatus(coauthor({}, other.id), 404);
		expect(prompts).toHaveLength(0);
	});
});

describe('the context picker', () => {
	function getContext(query: string) {
		return contextRoute.GET({
			url: new URL(`http://localhost/api/assistant/context?${query}`),
			locals: { user: { id: userId } }
		} as unknown as Parameters<typeof contextRoute.GET>[0]) as Promise<Response>;
	}

	it('searches the library and prices the whole book on the chat model', async () => {
		const found = await (await getContext('q=Scene')).json();
		expect(found.items.map((item: { label: string }) => item.label)).toEqual(['Scene 1']);
		expect((await (await getContext(`storyId=${storyId}`)).json()).usd).toBeNull();
		await saveModelPricing(db, userId, { 'chat-model': { prompt: 0.001, completion: 0.002 } });
		const priced = await (await getContext(`storyId=${storyId}&model=chat-model`)).json();
		expect(priced.usd).toBeCloseTo(priced.tokens * 0.001);
	});

	it("refuses a story that is not a story, or not the writer's", async () => {
		await expectStatus(getContext('storyId=nope'), 404);
		await expectStatus(getContext('storyId=11111111-1111-4111-8111-111111111111'), 404);
		const theirs = await seedStory(db, (await seedUser(db)).id);
		await expectStatus(getContext(`storyId=${theirs.id}`), 404);
	});

	it('refuses while the Assistant is off', async () => {
		await configure(false);
		await expectStatus(getContext('q='), 403);
	});
});

describe('the pattern re-read endpoint', () => {
	function rereadPost(body: object, as = userId) {
		const request = new Request('http://localhost/api/assistant/pattern-reread', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});
		return rereadRoute.POST({
			request,
			locals: { user: { id: as } }
		} as unknown as Parameters<typeof rereadRoute.POST>[0]) as Promise<Response>;
	}

	async function suggestion(): Promise<string> {
		const [revision] = await db
			.insert(revisions)
			.values({
				entityType: 'scene',
				entityId: sceneId,
				bodyMd: 'x',
				wordCount: 1,
				reason: 'autosave'
			})
			.returning({ id: revisions.id });
		const [row] = await db
			.insert(reviewSuggestions)
			.values({
				storyId,
				sceneId,
				assistant: true,
				baseRevisionId: revision.id,
				rangeStart: 0,
				rangeEnd: 3,
				replacement: 'A'
			})
			.returning({ id: reviewSuggestions.id });
		return row.id;
	}

	it('wants a suggestion id, and one that exists', async () => {
		await expectStatus(rereadPost({}), 400);
		await expectStatus(rereadPost({ suggestionId: 'nope' }), 400);
		await expectStatus(rereadPost({ suggestionId: '11111111-1111-4111-8111-111111111111' }), 404);
	});

	it('is for the story owner only, with the Assistant on', async () => {
		const suggestionId = await suggestion();
		const [other] = await db
			.insert(users)
			.values({ email: 'o@example.com', displayName: 'Oz', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		await expectStatus(rereadPost({ suggestionId }, other.id), 404);

		// An edit that is not an accepted pattern edit is skipped without a request.
		const skipped = await rereadPost({ suggestionId });
		expect(await skipped.json()).toEqual({ skipped: 'gone' });

		await configure(false);
		await expectStatus(rereadPost({ suggestionId }), 403);
	});
});

describe('throwAssistantError', () => {
	it('passes a cut-off reply on with its own advice', () => {
		try {
			throwAssistantError(new ReplyCutOffError('Raise Longest reply.'), 'Generic.');
		} catch (err) {
			expect(isHttpError(err) && err.status).toBe(502);
			expect(isHttpError(err) && err.body.message).toBe('Raise Longest reply.');
		}
		expect.assertions(2);
	});
});
