import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq } from 'drizzle-orm';
import type pg from 'pg';
import {
	characterBookArcs,
	characters,
	characterStoryMemberships,
	entityMentions,
	places,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import type { GatewayDeps } from '../../src/lib/server/llm/gateway';
import type { HttpRequest, Provider } from '../../src/lib/server/llm/providers/types';
import { ensureTestDatabase } from './test-db';
import { saveModelPricing, saveAccountLlmConfig } from './llm-seed';

// Per-book character arcs for a book series: for a book whose universe arc
// reads a later book of its series, the arc job also writes an arc from what
// is canon for that book, and that book's context and get_entity give it in
// place of the universe arc.

process.env.APP_SECRET = process.env.APP_SECRET || 'series-book-arcs-test-secret';

vi.mock('#lib/server/db', async () => {
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { createPool } = await import('../../src/lib/server/db/pool');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = createPool(TEST_DATABASE_URL);
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { saveStoryLlmOverride } = await import('#lib/server/llm/config');
const { dispatchToolCall, NO_STORY } = await import('#lib/server/llm/tools/dispatch');
const { createPersonalToken, resolveBearer } = await import('#lib/server/mcp/oauth');
const { callMcpTool } = await import('#lib/server/mcp/tools');
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { createSeries, reorderSeries, setStorySeries } = await import('#lib/server/series');
const { assembleContext } = await import('#lib/server/llm/context/assemble');
const { arcRequest } = await import('#lib/server/llm/arc-request');
const { summariseCharacterArc, planArc } = await import('#lib/server/llm/arc-summary');
const { enrichRequest } = await import('#lib/server/llm/enrich');
const { purgeStory } = await import('#lib/server/story-delete');
const { purgeUniverse } = await import('#lib/server/universe-lifecycle');

const ORIGIN = 'http://localhost';

// The arc the stub writes says how far its request read.
const UNIVERSE_ARC = 'Mira becomes queen.';
const ARC_TO_TWO = 'Mira wins the war.';
const ARC_TO_ONE = 'Mira leaves home.';
const prompts: string[] = [];
// Prompts the stub declines, as a model refusing would.
let refuses: ((prompt: string) => boolean) | null = null;
// Prompts the endpoint turns down as too long.
let tooLong: ((prompt: string) => boolean) | null = null;
const stubProvider: Provider = {
	async *chatStream() {
		yield { type: 'done' };
	},
	async respond(req) {
		const prompt = JSON.stringify(req.messages);
		prompts.push(prompt);
		if (tooLong?.(prompt)) throw new Error('Endpoint returned 400: Too long');
		return {
			content: prompt.includes('Book Three')
				? UNIVERSE_ARC
				: prompt.includes('Book Two')
					? ARC_TO_TWO
					: ARC_TO_ONE,
			toolCalls: [],
			finishReason: refuses?.(prompt) ? 'refusal' : undefined,
			usage: { promptTokens: 1000, completionTokens: 0 }
		};
	},
	async listModels() {
		return [];
	}
};
const noHttp: HttpRequest = async () => {
	throw new Error('the injected provider should not call the transport');
};
const deps: GatewayDeps = { provider: stubProvider, http: noHttp };

let userId: string;
let universeId: string;
let sagaId: string;
let sideId: string;
// Saga: one, two, three in reading order. Side: spin. Lone: in no series.
let book: Record<'one' | 'two' | 'three' | 'spin' | 'lone', string>;
let sceneOf: Record<string, string>;
let characterId: string;

async function story(title: string) {
	const [row] = await db
		.insert(stories)
		.values({ universeId, ownerId: userId, title })
		.returning({ id: stories.id });
	const [scene] = await db
		.insert(scenes)
		.values({
			storyId: row.id,
			globalPosition: 1,
			title: `${title} opening`,
			summaryMd: `${title} begins.`,
			bodyMd: `Mira sails the sea in ${title}.`
		})
		.returning({ id: scenes.id });
	sceneOf[row.id] = scene.id;
	return row.id;
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table users, oauth_clients, assistant_job_spend cascade');
	resetRateLimits();
	prompts.length = 0;
	refuses = null;
	tooLong = null;
	sceneOf = {};
	const [user] = await db
		.insert(users)
		.values({
			email: 'series-book-arcs@example.com',
			displayName: 'Mira',
			passwordHash: 'x',
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date(),
			mcpEnabled: true
		})
		.returning({ id: users.id });
	userId = user.id;
	await saveAccountLlmConfig(db, userId, {
		enabled: true,
		assistantName: '',
		persona: 'balanced',
		endpoint: 'https://api.example.com/v1',
		apiKey: 'sk',
		models: { chat: 'chat-model' },
		toolCallBudget: 8
	});
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'Aldermoor' })
		.returning({ id: universes.id });
	universeId = universe.id;
	const one = await story('Book One');
	const two = await story('Book Two');
	const three = await story('Book Three');
	const spin = await story('Spin');
	const lone = await story('Lone Tale');
	book = { one, two, three, spin, lone };
	const saga = await createSeries(db, userId, universeId, { title: 'Saga', descriptionMd: null });
	const side = await createSeries(db, userId, universeId, { title: 'Side', descriptionMd: null });
	if (!saga?.ok || !side?.ok) throw new Error('series not made');
	sagaId = saga.id;
	sideId = side.id;
	for (const id of [one, two, three]) await setStorySeries(db, userId, id, sagaId);
	await setStorySeries(db, userId, spin, side.id);

	const [character] = await db
		.insert(characters)
		.values({ universeId, ownerId: userId, name: 'Mira' })
		.returning({ id: characters.id });
	characterId = character.id;
	for (const id of Object.values(book)) {
		await db.insert(characterStoryMemberships).values({ characterId, storyId: id });
		await db.insert(entityMentions).values({
			sourceType: 'scene',
			sourceId: sceneOf[id],
			targetType: 'character',
			targetId: characterId,
			position: 0,
			surroundingText: `Mira in ${id}`
		});
	}
});

afterAll(async () => {
	await pool.end();
});

const mira = () => ({ id: characterId, name: 'Mira', universeId });

async function writeArcs(jobId?: string) {
	return await summariseCharacterArc(db, { userId, characterId, jobId }, deps);
}

async function bookArcs(): Promise<Record<string, string>> {
	const rows = await db
		.select({ storyId: characterBookArcs.storyId, arcMd: characterBookArcs.arcMd })
		.from(characterBookArcs)
		.where(eq(characterBookArcs.characterId, characterId));
	return Object.fromEntries(rows.map((row) => [row.storyId, row.arcMd]));
}

async function contextFor(storyId: string) {
	return (await assembleContext(db, { userId, storyId }))!.text;
}

describe('the request for a per-book arc', () => {
	it('reads what is canon for the book: every story but the later books of its series', async () => {
		const toTwo = await arcRequest(db, mira(), 'short', { canonFor: book.two });
		expect(new Set(toTwo!.storyIds)).toEqual(new Set([book.one, book.two, book.spin, book.lone]));
		const toOne = await arcRequest(db, mira(), 'short', { canonFor: book.one });
		expect(new Set(toOne!.storyIds)).toEqual(new Set([book.one, book.spin, book.lone]));
		// The last book and a story in no series read the whole universe.
		const universe = await arcRequest(db, mira());
		for (const id of [book.three, book.lone]) {
			const request = await arcRequest(db, mira(), 'short', { canonFor: id });
			expect(request!.input).toBe(universe!.input);
		}
	});
});

describe('the arc job', () => {
	it('writes a per-book arc for each book with a later book the universe arc reads', async () => {
		expect((await writeArcs()).outcome).toBe('written');
		expect(prompts).toHaveLength(3);
		expect(await bookArcs()).toEqual({ [book.one]: ARC_TO_ONE, [book.two]: ARC_TO_TWO });
		const [row] = await db
			.select({ arcSummaryMd: characters.arcSummaryMd })
			.from(characters)
			.where(eq(characters.id, characterId));
		expect(row.arcSummaryMd).toBe(UNIVERSE_ARC);
		const [stored] = await db
			.select()
			.from(characterBookArcs)
			.where(
				and(eq(characterBookArcs.characterId, characterId), eq(characterBookArcs.storyId, book.one))
			);
		const request = await arcRequest(db, mira(), 'short', { canonFor: book.one });
		expect(stored.input).toBe(request!.input);
		expect(new Set(stored.storyIds)).toEqual(new Set(request!.storyIds));
	});

	it('skips a per-book arc that is current, and rewrites the ones a change reaches', async () => {
		await writeArcs();
		prompts.length = 0;
		await writeArcs();
		// Only the universe arc, which a refresh always rewrites.
		expect(prompts).toHaveLength(1);

		prompts.length = 0;
		await db
			.update(scenes)
			.set({ summaryMd: 'Book Two turns.' })
			.where(eq(scenes.id, sceneOf[book.two]));
		await writeArcs();
		// Book two's arc and the universe arc read it; book one's does not.
		expect(prompts).toHaveLength(2);
		expect(prompts.some((p) => p.includes('Book Two turns.') && !p.includes('Book Three'))).toBe(
			true
		);
	});

	it('gives a book whose scenes were not sampled an arc of its own', async () => {
		// Book two's one scene falls between the scenes a request samples once
		// book three has a hundred more.
		const extra = await db
			.insert(scenes)
			.values(
				Array.from({ length: 100 }, (_, i) => ({
					storyId: book.three,
					globalPosition: i + 2,
					summaryMd: `Book Three, part ${i + 2}.`
				}))
			)
			.returning({ id: scenes.id });
		await db.insert(entityMentions).values(
			extra.map((scene) => ({
				sourceType: 'scene',
				sourceId: scene.id,
				targetType: 'character' as const,
				targetId: characterId,
				position: 0,
				surroundingText: 'Mira again'
			}))
		);
		const universe = await arcRequest(db, mira());
		expect(universe!.storyIds).not.toContain(book.two);
		await writeArcs();
		expect(Object.keys(await bookArcs()).sort()).toEqual([book.one, book.two].sort());
	});

	// With 144 more scenes in book two, the universe arc's sample skips book
	// three's one scene, so it reads no later book for book two.
	async function bookTwoCrowdsOutBookThree() {
		const extra = await db
			.insert(scenes)
			.values(
				Array.from({ length: 144 }, (_, i) => ({
					storyId: book.two,
					globalPosition: i + 2,
					summaryMd: `Book Two, part ${i + 2}.`
				}))
			)
			.returning({ id: scenes.id });
		await db.insert(entityMentions).values(
			extra.map((scene) => ({
				sourceType: 'scene',
				sourceId: scene.id,
				targetType: 'character' as const,
				targetId: characterId,
				position: 0,
				surroundingText: 'Mira again'
			}))
		);
	}

	it('writes no per-book arc past the last book of a series the universe arc reads', async () => {
		await bookTwoCrowdsOutBookThree();
		const universe = await arcRequest(db, mira());
		expect(universe!.storyIds).toContain(book.two);
		expect(universe!.storyIds).not.toContain(book.three);
		await writeArcs();
		// Book one only: the universe arc as is serves book two.
		expect(prompts).toHaveLength(2);
		expect(Object.keys(await bookArcs())).toEqual([book.one]);
		const [entity] = await db.select().from(characters).where(eq(characters.id, characterId));
		expect((await planArc(db, { kind: 'character', entity }))!.stale).toBe(false);
		expect(await contextFor(book.two)).toContain(entity.arcSummaryMd!);
		expect(await contextFor(book.two)).not.toContain('Across the stories up to this book');
		expect(await contextFor(book.one)).toContain(
			`Across the stories up to this book: ${ARC_TO_ONE}`
		);
	});

	it('keeps a book arc that no longer applies while the new universe arc fails', async () => {
		await writeArcs();
		await bookTwoCrowdsOutBookThree();
		// The stored universe arc still reads book three, so book two needs its
		// own arc until a universe arc that does not is stored.
		refuses = (prompt) => prompt.includes('Book Two, part');
		await expect(writeArcs()).rejects.toThrow();
		expect(Object.keys(await bookArcs()).sort()).toEqual([book.one, book.two].sort());
		expect(await contextFor(book.two)).toContain('Across the stories up to this book');
		refuses = null;
		await writeArcs();
		expect(Object.keys(await bookArcs())).toEqual([book.one]);
		expect(await contextFor(book.two)).not.toContain('Across the stories up to this book');
	});

	it('keeps a book arc that no longer applies when the run stops at the spend cap', async () => {
		await writeArcs();
		await bookTwoCrowdsOutBookThree();
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 8,
			spendCapUsd: 1
		});
		await saveModelPricing(db, userId, { 'chat-model': { prompt: 0.001, completion: 0 } });
		// A retried job that has already spent its cap.
		await pool.query(
			'insert into assistant_job_spend (job_id, user_id, spent_usd) values ($1, $2, 1)',
			['arcs-spent', userId]
		);
		expect((await writeArcs('arcs-spent')).outcome).toBe('capped');
		expect(Object.keys(await bookArcs()).sort()).toEqual([book.one, book.two].sort());
		expect(await contextFor(book.two)).toContain('Across the stories up to this book');
	});

	it('gives a book the character is not in, between two they are, the arc of the books before it', async () => {
		await db.delete(entityMentions).where(eq(entityMentions.sourceId, sceneOf[book.two]));
		await writeArcs();
		// Book two reads what book one does, so its arc is reused, not asked for.
		expect(prompts).toHaveLength(2);
		expect(await bookArcs()).toEqual({ [book.one]: ARC_TO_ONE, [book.two]: ARC_TO_ONE });
		expect(await contextFor(book.two)).toContain(
			`Across the stories up to this book: ${ARC_TO_ONE}`
		);
		expect(await contextFor(book.two)).not.toContain(UNIVERSE_ARC);
	});

	it('writes the universe arc when a per-book arc is declined, and says so', async () => {
		refuses = (prompt) => !prompt.includes('Book Three');
		const result = await writeArcs();
		expect(result).toEqual({ outcome: 'written', skippedBooks: 2 });
		expect(await bookArcs()).toEqual({});
		const [entity] = await db.select().from(characters).where(eq(characters.id, characterId));
		expect(entity.arcSummaryMd).toBe(UNIVERSE_ARC);
		expect((await planArc(db, { kind: 'character', entity }))!.stale).toBe(true);
		refuses = null;
		expect(await writeArcs()).toEqual({ outcome: 'written' });
		expect(Object.keys(await bookArcs())).toHaveLength(2);
	});

	it('leaves out a book whose request is too long for the model', async () => {
		tooLong = (prompt) => !prompt.includes('Book Three');
		expect(await writeArcs()).toEqual({ outcome: 'written', skippedBooks: 2 });
	});

	it('keeps a per-book arc written at the detailed length current', async () => {
		await db
			.update(universes)
			.set({ assistantPreferences: { summaryLength: 'detailed' } })
			.where(eq(universes.id, universeId));
		await writeArcs();
		expect(prompts[0]).not.toBe(
			JSON.stringify((await arcRequest(db, mira(), 'short', { canonFor: book.one }))!.messages)
		);
		expect(await contextFor(book.two)).toContain(
			`Across the stories up to this book: ${ARC_TO_TWO}`
		);
	});

	it('removes the per-book arcs that no longer apply', async () => {
		await writeArcs();
		await setStorySeries(db, userId, book.three, null);
		await writeArcs();
		// Book two is now the last book of the saga.
		expect(Object.keys(await bookArcs())).toEqual([book.one]);

		await db.delete(entityMentions).where(eq(entityMentions.targetId, characterId));
		expect((await writeArcs()).outcome).toBe('empty');
		expect(await bookArcs()).toEqual({});
	});

	it('stops at the spend cap, keeping the per-book arcs already written', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 8,
			spendCapUsd: 1
		});
		// $1 a request.
		await saveModelPricing(db, userId, { 'chat-model': { prompt: 0.001, completion: 0 } });
		const result = await writeArcs('arcs-capped');
		expect(result.outcome).toBe('capped');
		expect(prompts).toHaveLength(1);
		expect(await bookArcs()).toEqual({ [book.one]: ARC_TO_ONE });
		const [row] = await db
			.select({ arcSummaryMd: characters.arcSummaryMd })
			.from(characters)
			.where(eq(characters.id, characterId));
		expect(row.arcSummaryMd).toBeNull();
	});
});

describe('the Plan page', () => {
	async function stale() {
		const [entity] = await db.select().from(characters).where(eq(characters.id, characterId));
		return (await planArc(db, { kind: 'character', entity }))!.stale;
	}

	it('asks for a refresh when a per-book arc is missing or out of date', async () => {
		await writeArcs();
		expect(await stale()).toBe(false);
		await db
			.update(characterBookArcs)
			.set({ input: 'older' })
			.where(eq(characterBookArcs.storyId, book.one));
		expect(await stale()).toBe(true);
		await writeArcs();
		expect(await stale()).toBe(false);
		await db.delete(characterBookArcs).where(eq(characterBookArcs.storyId, book.two));
		expect(await stale()).toBe(true);
	});
});

describe('series changes', () => {
	async function stale() {
		const [entity] = await db.select().from(characters).where(eq(characters.id, characterId));
		return (await planArc(db, { kind: 'character', entity }))!.stale;
	}

	it('follows a story leaving a series', async () => {
		await writeArcs();
		await setStorySeries(db, userId, book.two, null);
		expect(await stale()).toBe(true);
		// Book two is in no series now, so the universe arc is right for it.
		const two = await contextFor(book.two);
		expect(two).toContain(UNIVERSE_ARC);
		expect(two).not.toContain('up to this book');
		await writeArcs();
		expect(Object.keys(await bookArcs())).toEqual([book.one]);
		expect(await stale()).toBe(false);
	});

	it('follows a story moving to another series', async () => {
		await writeArcs();
		await setStorySeries(db, userId, book.three, sideId);
		expect(await stale()).toBe(true);
		await writeArcs();
		// Saga: one, two. Side: spin, three.
		expect(Object.keys(await bookArcs()).sort()).toEqual([book.one, book.spin].sort());
		expect(await stale()).toBe(false);
		expect(await contextFor(book.spin)).toContain('Across the stories up to this book');
		expect(await contextFor(book.two)).toContain(`Across the stories: ${UNIVERSE_ARC}`);
	});

	it('follows an earlier book going to the trash', async () => {
		await writeArcs();
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, book.one));
		expect(await stale()).toBe(true);
		await writeArcs();
		expect(Object.keys(await bookArcs())).toEqual([book.two]);
		expect(await stale()).toBe(false);
	});

	it('never lets a left-over book arc replace a universe arc that is fine for the book', async () => {
		// Mira is in books one and three; book two gets the arc of book one.
		await db.delete(entityMentions).where(eq(entityMentions.sourceId, sceneOf[book.two]));
		await writeArcs();
		expect(Object.keys(await bookArcs()).sort()).toEqual([book.one, book.two].sort());
		// Book two leaves the saga: the universe arc does not change, and is
		// right for it now.
		await setStorySeries(db, userId, book.two, null);
		const two = await contextFor(book.two);
		expect(two).toContain(`Across the stories: ${UNIVERSE_ARC}`);
		expect(two).not.toContain('up to this book');
		expect(await stale()).toBe(true);
		await writeArcs();
		expect(Object.keys(await bookArcs())).toEqual([book.one]);
		expect(await stale()).toBe(false);
	});
});

describe('context for a book of a series', () => {
	it("gives each earlier book its own arc, and the last book and other stories the universe's", async () => {
		await writeArcs();
		const two = await contextFor(book.two);
		expect(two).toContain(`Across the stories up to this book: ${ARC_TO_TWO}`);
		expect(two).not.toContain(UNIVERSE_ARC);
		const one = await contextFor(book.one);
		expect(one).toContain(`Across the stories up to this book: ${ARC_TO_ONE}`);
		expect(one).not.toContain(ARC_TO_TWO);
		for (const id of [book.three, book.spin, book.lone]) {
			const text = await contextFor(id);
			expect(text).toContain(`Across the stories: ${UNIVERSE_ARC}`);
			expect(text).not.toContain('up to this book');
		}
	});

	it('sends an out-of-date per-book arc labelled, and leaves it out once it reads a later book', async () => {
		await writeArcs();
		await db
			.update(scenes)
			.set({ summaryMd: 'Book Two turns.' })
			.where(eq(scenes.id, sceneOf[book.two]));
		const two = await contextFor(book.two);
		expect(two).toContain(
			`Across the stories up to this book (written before later changes to the story, so it may be out of date; where it differs from the scenes, the scenes are right): ${ARC_TO_TWO}`
		);
		expect(two).not.toContain(UNIVERSE_ARC);
		// Book one's arc does not read book two, so it is still current.
		expect(await contextFor(book.one)).toContain(
			`Across the stories up to this book: ${ARC_TO_ONE}`
		);
		expect(await contextFor(book.lone)).toContain('so it may be out of date');

		// Book two now comes first, so book one, which its arc read, is a later book.
		await reorderSeries(db, userId, sagaId, [book.two, book.one, book.three]);
		const reordered = await contextFor(book.two);
		expect(reordered).not.toContain(ARC_TO_TWO);
		expect(reordered).not.toContain(UNIVERSE_ARC);
	});

	it('follows a mute of an earlier book, which changes what the per-book arc reads', async () => {
		await writeArcs();
		await saveStoryLlmOverride(db, book.one, { enabled: false });
		expect(await contextFor(book.two)).not.toContain(ARC_TO_TWO);
	});
});

describe('get_entity', () => {
	let token: Awaited<ReturnType<typeof resolveBearer>> = null;
	beforeEach(() => {
		token = null;
	});
	async function identity() {
		if (token) return token;
		const made = await createPersonalToken(db, {
			userId,
			name: 'Script',
			permissions: ['read'],
			expiresInDays: 30
		});
		if (!made.ok) throw new Error(made.reason);
		token = await resolveBearer(db, made.token);
		return token!;
	}

	async function onBoth(args: Record<string, unknown>) {
		const app = await dispatchToolCall(
			{ db, userId, universeId },
			{ id: 'call', name: 'get_entity', arguments: JSON.stringify(args) }
		);
		const mcp = await callMcpTool(
			db,
			await identity(),
			'get_entity',
			{ universeId, ...args },
			ORIGIN
		);
		expect(mcp.text).toBe(app.result);
		return app.result;
	}

	it('gives the universe arc, or the per-book arc for a book, the same in the app and over MCP', async () => {
		await writeArcs();
		const arcOf = async (storyId?: string) =>
			JSON.parse(await onBoth({ entityId: characterId, ...(storyId ? { storyId } : {}) })).arc;
		expect(await arcOf()).toEqual({ text: UNIVERSE_ARC, outOfDate: false, upToBook: false });
		expect(await arcOf(book.two)).toEqual({ text: ARC_TO_TWO, outOfDate: false, upToBook: true });
		expect(await arcOf(book.three)).toEqual({
			text: UNIVERSE_ARC,
			outOfDate: false,
			upToBook: false
		});

		await db
			.update(scenes)
			.set({ summaryMd: 'Book Two turns.' })
			.where(eq(scenes.id, sceneOf[book.two]));
		expect(await arcOf(book.two)).toEqual({ text: ARC_TO_TWO, outOfDate: true, upToBook: true });
		expect(await arcOf()).toEqual({ text: UNIVERSE_ARC, outOfDate: true, upToBook: false });
		// Once a book it read comes after book two, it is not given at all.
		await reorderSeries(db, userId, sagaId, [book.two, book.one, book.three]);
		expect(await arcOf(book.two)).toBeNull();
	});

	it('checks a per-book arc left from the old series against the new one', async () => {
		await writeArcs();
		const arcOf = async (storyId: string) =>
			JSON.parse(await onBoth({ entityId: characterId, storyId })).arc;
		// Book two moves to Side, and book three follows it there: Side is spin,
		// two, three. The universe arc reads book three, a later book for two,
		// so the row from the Saga stands in. It was written for another place
		// in another series, so it is out of date, but every story it read is
		// still canon for book two.
		await setStorySeries(db, userId, book.two, sideId);
		await setStorySeries(db, userId, book.three, sideId);
		expect(await arcOf(book.two)).toEqual({ text: ARC_TO_TWO, outOfDate: true, upToBook: true });
		// Book one moves to Side ahead of spin. Its row read spin, a later book
		// for it now, so neither it nor the universe arc is given.
		await setStorySeries(db, userId, book.one, sideId);
		await reorderSeries(db, userId, sideId, [book.one, book.spin, book.two, book.three]);
		expect(await arcOf(book.one)).toBeNull();
	});

	it('gives a place no arc', async () => {
		const [place] = await db
			.insert(places)
			.values({ universeId, ownerId: userId, name: 'Harbour' })
			.returning({ id: places.id });
		expect(JSON.parse(await onBoth({ entityId: place.id }))).not.toHaveProperty('arc');
	});

	it("refuses a story from another universe, another writer's, trashed or muted", async () => {
		const [away] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Elsewhere' })
			.returning({ id: universes.id });
		const [awayStory] = await db
			.insert(stories)
			.values({ universeId: away.id, ownerId: userId, title: 'Away' })
			.returning({ id: stories.id });
		const [trashed] = await db
			.insert(stories)
			.values({ universeId, ownerId: userId, title: 'Gone', deletedAt: new Date() })
			.returning({ id: stories.id });
		const [muted] = await db
			.insert(stories)
			.values({ universeId, ownerId: userId, title: 'Quiet' })
			.returning({ id: stories.id });
		await saveStoryLlmOverride(db, muted.id, { enabled: false });
		for (const storyId of [
			awayStory.id,
			trashed.id,
			muted.id,
			'00000000-0000-0000-0000-000000000000',
			'nope'
		]) {
			expect(await onBoth({ entityId: characterId, storyId })).toBe(NO_STORY);
		}
	});

	it("gives an in-app session the focus story's arc when no storyId is given", async () => {
		await writeArcs();
		const inSession = async (storyId: string) =>
			JSON.parse(
				(
					await dispatchToolCall(
						{ db, userId, universeId, storyId },
						{ id: 'call', name: 'get_entity', arguments: JSON.stringify({ entityId: characterId }) }
					)
				).result
			).arc;
		expect(await inSession(book.one)).toEqual({
			text: ARC_TO_ONE,
			outOfDate: false,
			upToBook: true
		});
		expect((await inSession(book.lone)).text).toBe(UNIVERSE_ARC);
		// The open story decides, whatever storyId is passed.
		for (const other of [book.three, book.lone]) {
			const result = await dispatchToolCall(
				{ db, userId, universeId, storyId: book.one },
				{
					id: 'call',
					name: 'get_entity',
					arguments: JSON.stringify({ entityId: characterId, storyId: other })
				}
			);
			expect(JSON.parse(result.result).arc).toEqual({
				text: ARC_TO_ONE,
				outOfDate: false,
				upToBook: true
			});
		}
		// With no arc of its own, book one gets none, never the universe arc.
		await db.delete(characterBookArcs).where(eq(characterBookArcs.storyId, book.one));
		expect(await inSession(book.one)).toBeNull();
	});

	it('gives no arc where scene reads are confined to the focus story', async () => {
		await writeArcs();
		const result = await dispatchToolCall(
			{ db, userId, universeId, storyId: book.two, scope: { storyOnly: true } },
			{ id: 'call', name: 'get_entity', arguments: JSON.stringify({ entityId: characterId }) }
		);
		expect(JSON.parse(result.result).arc).toBeNull();
	});
});

describe('deleting', () => {
	it('takes the per-book arcs with the character, the story or the universe', async () => {
		await writeArcs();
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, book.one));
		await purgeStory(db, book.one);
		expect(Object.keys(await bookArcs())).toEqual([book.two]);

		await db
			.delete(characterStoryMemberships)
			.where(eq(characterStoryMemberships.characterId, characterId));
		await db.delete(characters).where(eq(characters.id, characterId));
		expect(await db.select().from(characterBookArcs)).toEqual([]);
	});

	it('purges a universe with per-book arcs in it', async () => {
		await writeArcs();
		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universeId));
		expect(await purgeUniverse(db, universeId)).toBe(true);
		expect(await db.select().from(characterBookArcs)).toEqual([]);
	});
});

describe('a story-scoped enrich of a series book', () => {
	it('reads only that book, so nothing from a later one', async () => {
		const request = await enrichRequest(db, {
			userId,
			scope: { storyId: book.one },
			entityId: characterId
		});
		const sent = JSON.stringify(request!.messages);
		expect(sent).toContain(`Mira in ${book.one}`);
		for (const id of [book.two, book.three, book.spin, book.lone]) {
			expect(sent).not.toContain(`Mira in ${id}`);
		}
	});
});
