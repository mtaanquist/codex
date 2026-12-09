import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import {
	characters,
	characterStoryMemberships,
	entityMentions,
	scenes,
	series,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import type { EmbeddingsProvider } from '../../src/lib/server/llm/embeddings';
import { ensureTestDatabase } from './test-db';

// What the Assistant and the MCP endpoint know of a book series: the reading
// order, each story's series and number, and the rule that the earlier books
// of a series are canon for book N while the later ones are left out of what
// is taken as canon for it. Stories outside the series keep the
// universe-wide treatment.

process.env.APP_SECRET = process.env.APP_SECRET || 'series-assistant-test-secret';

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
const { saveAccountLlmConfig, saveStoryLlmOverride } = await import('#lib/server/llm/config');
const { saveEmbeddingsConfig } = await import('#lib/server/llm/embeddings/config');
const { indexScenes, enableEmbeddingIndex, completeEmbeddingIndex, nearestChunks } =
	await import('#lib/server/llm/embeddings/scene-index');
const { embed } = await import('#lib/server/llm/embeddings/embed');
const { dispatchToolCall } = await import('#lib/server/llm/tools/dispatch');
const { NO_EARLIER_BOOKS, NO_SERIES } = await import('#lib/server/llm/tools/dispatch');
const { createPersonalToken, resolveBearer } = await import('#lib/server/mcp/oauth');
const { callMcpTool } = await import('#lib/server/mcp/tools');
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { createSeries, reorderSeries, setStorySeries } = await import('#lib/server/series');
const { assembleContext, assembleReviewReplyContext, assembleStoryFrame } =
	await import('#lib/server/llm/context/assemble');
const { relatedWhere } = await import('#lib/server/llm/scene-review');
const { universeSkeleton } = await import('#lib/server/llm/context/sources');
const { arcRequest } = await import('#lib/server/llm/arc-request');

const ORIGIN = 'http://localhost';

// Every passage mentions the sea, so a search for it finds every scene and
// the scope alone decides what comes back.
const embeddingsProvider: EmbeddingsProvider = {
	async embed(request) {
		return {
			vectors: request.input.map((text) => [text.toLowerCase().split('sea').length - 1, 1]),
			usage: { promptTokens: request.input.length * 10, completionTokens: 0 }
		};
	}
};
const embedDeps = { provider: embeddingsProvider, sleep: async () => {} };

let userId: string;
let universeId: string;
let sagaId: string;
let sideId: string;
// Saga: one, two, three in reading order. Side: spin. Lone: in no series.
let book: Record<'one' | 'two' | 'three' | 'spin' | 'lone', string>;
let sceneOf: Record<string, string>;
let characterId: string;

async function story(title: string, brief: string) {
	const [row] = await db
		.insert(stories)
		.values({ universeId, ownerId: userId, title, brief })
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
	await pool.query('truncate table users, oauth_clients cascade');
	resetRateLimits();
	sceneOf = {};
	const [user] = await db
		.insert(users)
		.values({
			email: 'series-assistant@example.com',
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
	await saveEmbeddingsConfig(db, userId, {
		enabled: true,
		provider: 'custom',
		endpoint: 'http://embeddings.test/v1',
		apiKey: '',
		model: 'fake-embed',
		pricePerToken: 0.000001
	});
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'Aldermoor' })
		.returning({ id: universes.id });
	universeId = universe.id;
	// Created out of reading order, so the order below can only come from the
	// series.
	const lone = await story('Lone Tale', 'A standalone.');
	const three = await story('Book Three', 'The end.');
	const spin = await story('Spin', 'A side story.');
	const one = await story('Book One', 'The start.');
	const two = await story('Book Two', 'The middle.');
	book = { one, two, three, spin, lone };
	const saga = await createSeries(db, userId, universeId, { title: 'Saga', descriptionMd: null });
	const side = await createSeries(db, userId, universeId, { title: 'Side', descriptionMd: null });
	if (!saga?.ok || !side?.ok) throw new Error('series not made');
	sagaId = saga.id;
	sideId = side.id;
	await db
		.update(series)
		.set({ createdAt: new Date('2026-01-01') })
		.where(eq(series.id, sagaId));
	await db
		.update(series)
		.set({ createdAt: new Date('2026-01-02') })
		.where(eq(series.id, sideId));
	for (const id of [one, two, three]) await setStorySeries(db, userId, id, sagaId);
	await setStorySeries(db, userId, spin, sideId);

	const [character] = await db
		.insert(characters)
		.values({ universeId, ownerId: userId, name: 'Mira', arcSummaryMd: 'Mira becomes queen.' })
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

async function identity() {
	const made = await createPersonalToken(db, {
		userId,
		name: 'Script',
		permissions: ['read'],
		expiresInDays: 30
	});
	if (!made.ok) throw new Error(made.reason);
	return (await resolveBearer(db, made.token))!;
}

function inApp(name: string, args: Record<string, unknown>, storyId?: string) {
	return dispatchToolCall(
		{ db, userId, universeId, storyId, embedDeps },
		{ id: 'call', name, arguments: JSON.stringify(args) }
	);
}

describe('reading order and series on the tools', () => {
	it('lists stories in reading order with their series and number over MCP', async () => {
		const result = await callMcpTool(db, await identity(), 'list_stories', { universeId }, ORIGIN);
		const listed = JSON.parse(result.text).stories as {
			id: string;
			series: { id: string; title: string; number: number } | null;
		}[];
		expect(listed.map((s) => s.id)).toEqual([book.one, book.two, book.three, book.spin, book.lone]);
		expect(listed.map((s) => s.series)).toEqual([
			{ id: sagaId, title: 'Saga', number: 1 },
			{ id: sagaId, title: 'Saga', number: 2 },
			{ id: sagaId, title: 'Saga', number: 3 },
			{ id: sideId, title: 'Side', number: 1 },
			null
		]);
		expect(listed[0]).not.toHaveProperty('positionInSeries');
	});

	it('follows a reorder of the series', async () => {
		await reorderSeries(db, userId, sagaId, [book.three, book.one, book.two]);
		const result = await callMcpTool(db, await identity(), 'list_stories', { universeId }, ORIGIN);
		const listed = JSON.parse(result.text).stories as {
			id: string;
			series: { number: number } | null;
		}[];
		expect(listed.slice(0, 3).map((s) => [s.id, s.series!.number])).toEqual([
			[book.three, 1],
			[book.one, 2],
			[book.two, 3]
		]);
	});

	it('gives list_scenes the same series fields in the app and over MCP', async () => {
		const app = await inApp('list_scenes', {});
		const mcp = await callMcpTool(db, await identity(), 'list_scenes', { universeId }, ORIGIN);
		expect(mcp.text).toBe(app.result);
		const listed = JSON.parse(app.result).stories as {
			storyId: string;
			series: { id: string; number: number } | null;
		}[];
		expect(listed.map((s) => s.storyId)).toEqual([
			book.one,
			book.two,
			book.three,
			book.spin,
			book.lone
		]);
		expect(listed[1].series).toEqual({ id: sagaId, title: 'Saga', number: 2 });
		expect(listed[4].series).toBeNull();
	});
});

describe('find_appearances', () => {
	it('gives each appearance its story series place', async () => {
		const found = JSON.parse(
			(await inApp('find_appearances', { entityId: characterId })).result
		) as {
			storyId: string;
			series: { id: string; title: string; number: number } | null;
		}[];
		const places = new Map(found.map((a) => [a.storyId, a.series]));
		expect(places.get(book.two)).toEqual({ id: sagaId, title: 'Saga', number: 2 });
		expect(places.get(book.lone)).toBeNull();
	});
});

type Passages = {
	passages: { storyId: string; series: { id: string; number: number } | null }[];
};

describe('search_passages with a series scope', () => {
	beforeEach(async () => {
		await enableEmbeddingIndex(db, userId, universeId);
		await indexScenes(db, { userId, scope: { universeId }, deps: embedDeps });
		await completeEmbeddingIndex(db, userId, universeId, 'fake-embed');
	});

	const storiesFound = (text: string) =>
		(JSON.parse(text) as Passages).passages.map((p) => p.storyId).sort();

	it('searches the universe, one series, or the books before a story, the same on both surfaces', async () => {
		const mcpIdentity = await identity();
		const cases: [Record<string, unknown>, string[]][] = [
			[{}, Object.values(book)],
			[{ seriesId: sagaId }, [book.one, book.two, book.three]],
			[{ beforeStoryId: book.three }, [book.one, book.two]],
			[{ beforeStoryId: book.one }, []],
			[{ seriesId: sagaId, beforeStoryId: book.two }, [book.one]],
			[{ seriesId: sagaId.toUpperCase(), beforeStoryId: book.two }, [book.one]]
		];
		for (const [args, expected] of cases) {
			const app = await inApp('search_passages', { query: 'sea', limit: 20, ...args });
			expect(storiesFound(app.result), JSON.stringify(args)).toEqual([...expected].sort());
			const mcp = await callMcpTool(
				db,
				mcpIdentity,
				'search_passages',
				{ universeId, query: 'sea', limit: 20, ...args },
				ORIGIN,
				{ embeddings: embedDeps }
			);
			expect(mcp.text).toBe(app.result);
		}
	});

	it('says which book each passage is from', async () => {
		const app = await inApp('search_passages', { query: 'sea', limit: 20 });
		const places = new Map(
			(JSON.parse(app.result) as Passages).passages.map((p) => [p.storyId, p.series])
		);
		expect(places.get(book.three)).toMatchObject({ id: sagaId, number: 3 });
		expect(places.get(book.lone)).toBeNull();
	});

	it('follows a reorder without indexing again', async () => {
		await reorderSeries(db, userId, sagaId, [book.three, book.one, book.two]);
		const app = await inApp('search_passages', { query: 'sea', beforeStoryId: book.two });
		expect(storiesFound(app.result)).toEqual([book.three, book.one].sort());
	});

	it('refuses a series or story it cannot use', async () => {
		const [elsewhere] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Elsewhere' })
			.returning({ id: universes.id });
		const other = await createSeries(db, userId, elsewhere.id, { title: 'X', descriptionMd: null });
		if (!other?.ok) throw new Error('series not made');
		const mcpIdentity = await identity();
		const cases: [Record<string, unknown>, string][] = [
			[{ seriesId: other.id }, NO_SERIES],
			[{ seriesId: 'nope' }, NO_SERIES],
			[{ beforeStoryId: book.lone }, NO_EARLIER_BOOKS],
			[{ beforeStoryId: 'nope' }, NO_EARLIER_BOOKS]
		];
		for (const [args, answer] of cases) {
			const app = await inApp('search_passages', { query: 'sea', ...args });
			expect(app.result, JSON.stringify(args)).toBe(answer);
			const mcp = await callMcpTool(
				db,
				mcpIdentity,
				'search_passages',
				{ universeId, query: 'sea', ...args },
				ORIGIN,
				{ embeddings: embedDeps }
			);
			expect(mcp).toEqual({ text: answer, isError: false });
		}
		expect(
			(await inApp('search_passages', { query: 'sea', seriesId: sideId, beforeStoryId: book.two }))
				.result
		).toContain('another series');
	});

	it('is refused, not told of a missing series, once access is gone', async () => {
		// The series lookup is one of the search's reads, so it asks first.
		const refused = await dispatchToolCall(
			{
				db,
				userId,
				universeId,
				embedDeps,
				external: {
					sceneBodyCap: 1000,
					client: { id: 'c', name: 'App', host: 'app.example' },
					maxNotesPerScene: 5,
					origin: ORIGIN,
					stillAllowed: async () => false
				}
			},
			{
				id: 'call',
				name: 'search_passages',
				arguments: JSON.stringify({ query: 'sea', seriesId: 'nope' })
			}
		);
		expect(refused.refused).toBe(true);
		// Over MCP: a universe trashed under the app reads as one that does not exist.
		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universeId));
		expect(
			await callMcpTool(
				db,
				await identity(),
				'search_passages',
				{ universeId, query: 'sea', seriesId: 'nope' },
				ORIGIN,
				{ embeddings: embedDeps }
			)
		).toEqual({ text: 'No universe with that id.', isError: true });
	});

	it("refuses another writer's series and a story from another universe", async () => {
		const [stranger] = await db
			.insert(users)
			.values({ email: 'stranger@example.com', displayName: 'S', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		const [theirs] = await db
			.insert(universes)
			.values({ ownerId: stranger.id, name: 'Theirs' })
			.returning({ id: universes.id });
		const theirSeries = await createSeries(db, stranger.id, theirs.id, {
			title: 'Theirs',
			descriptionMd: null
		});
		if (!theirSeries?.ok) throw new Error('series not made');
		const [theirStory] = await db
			.insert(stories)
			.values({ universeId: theirs.id, ownerId: stranger.id, title: 'T' })
			.returning({ id: stories.id });
		await setStorySeries(db, stranger.id, theirStory.id, theirSeries.id);
		expect(
			(await inApp('search_passages', { query: 'sea', seriesId: theirSeries.id })).result
		).toBe(NO_SERIES);
		expect(
			(await inApp('search_passages', { query: 'sea', beforeStoryId: theirStory.id })).result
		).toBe(NO_EARLIER_BOOKS);
		// Over MCP, their universe reads as one that does not exist.
		expect(
			await callMcpTool(
				db,
				await identity(),
				'search_passages',
				{ universeId: theirs.id, query: 'sea', seriesId: theirSeries.id },
				ORIGIN,
				{ embeddings: embedDeps }
			)
		).toEqual({ text: 'No universe with that id.', isError: true });

		// The writer's own book in a series of another universe of theirs.
		const [elsewhere] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Elsewhere' })
			.returning({ id: universes.id });
		const away = await createSeries(db, userId, elsewhere.id, {
			title: 'Away',
			descriptionMd: null
		});
		if (!away?.ok) throw new Error('series not made');
		const [awayStory] = await db
			.insert(stories)
			.values({ universeId: elsewhere.id, ownerId: userId, title: 'Away One' })
			.returning({ id: stories.id });
		await setStorySeries(db, userId, awayStory.id, away.id);
		expect(
			(await inApp('search_passages', { query: 'sea', beforeStoryId: awayStory.id })).result
		).toBe(NO_EARLIER_BOOKS);
	});

	it('leaves the later books out of an in-app search on a book with no series arguments', async () => {
		const onBook = await inApp('search_passages', { query: 'sea', limit: 20 }, book.two);
		expect(storiesFound(onBook.result)).toEqual([book.one, book.two, book.spin, book.lone].sort());
		const onLone = await inApp('search_passages', { query: 'sea', limit: 20 }, book.lone);
		expect(storiesFound(onLone.result)).toEqual(Object.values(book).sort());
		// Series arguments still say where to look.
		const whole = await inApp(
			'search_passages',
			{ query: 'sea', limit: 20, seriesId: sagaId },
			book.one
		);
		expect(storiesFound(whole.result)).toEqual([book.one, book.two, book.three].sort());
	});

	it('refuses a trashed story as beforeStoryId', async () => {
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, book.three));
		const app = await inApp('search_passages', { query: 'sea', beforeStoryId: book.three });
		expect(app.result).toBe(NO_EARLIER_BOOKS);
	});

	it('refuses a story the Assistant is turned off for as beforeStoryId', async () => {
		await saveStoryLlmOverride(db, book.three, { enabled: false });
		const app = await inApp('search_passages', { query: 'sea', beforeStoryId: book.three });
		expect(app.result).toBe(NO_EARLIER_BOOKS);
	});

	it('leaves a muted earlier book out of the earlier-books search', async () => {
		await saveStoryLlmOverride(db, book.one, { enabled: false });
		const app = await inApp('search_passages', { query: 'sea', beforeStoryId: book.three });
		expect(storiesFound(app.result)).toEqual([book.two]);
	});

	it('leaves the later books out of a universe search for a book of the series', async () => {
		const { model, server, vectors } = await embed(db, userId, ['sea'], {}, embedDeps);
		const found = async (canonFor?: string) =>
			(
				await nearestChunks(
					db,
					userId,
					{ universeId, canonFor },
					{ model, server, vector: vectors[0] },
					20
				)
			)
				.map((c) => c.storyId)
				.sort();
		expect(await found(book.two)).toEqual([book.one, book.two, book.spin, book.lone].sort());
		expect(await found(book.lone)).toEqual(Object.values(book).sort());
		expect(await found()).toEqual(Object.values(book).sort());
	});
});

describe('context for a book of a series', () => {
	it('keeps the earlier books in the backbone, with their place, and leaves the later ones out', async () => {
		const frame = await assembleStoryFrame(db, { userId, storyId: book.two });
		const text = frame!.text;
		expect(text).toContain(
			`This story is book 2 of 3 in the series "Saga" (story id: ${book.two}).`
		);
		// No series id: search_passages with it would reach the later books.
		expect(text).not.toContain(sagaId);
		expect(text).toContain(
			'The earlier books of the series are established canon for it. To search them with search_passages, pass this story id as beforeStoryId.'
		);
		expect(text).toContain('The later books of the series have not happened yet for it');
		expect(text).toContain('### Book One\nBook 1 of 3 in the series "Saga".\nThe start.');
		expect(text).not.toContain('### Book Three');
		// Other series and standalone stories keep the universe-wide treatment.
		expect(text).toContain('### Spin\nBook 1 of 1 in the series "Side".');
		expect(text).toContain('### Lone Tale');
		expect(text.indexOf('### Book One')).toBeLessThan(text.indexOf('### Spin'));
		expect(text.indexOf('### Spin')).toBeLessThan(text.indexOf('### Lone Tale'));
	});

	it('keeps the series place out of the guest-visible reply context', async () => {
		const reply = await assembleReviewReplyContext(db, { userId, storyId: book.two });
		expect(reply!.text).not.toContain('in the series');
		expect(reply!.text).not.toContain('Book One');
	});

	it('looks for related review passages in the earlier books only', async () => {
		expect(await relatedWhere(db, { storyId: book.two })).toEqual({
			universeId,
			scope: { universeId, canonFor: book.two }
		});
		expect(await relatedWhere(db, { universeId })).toEqual({ universeId, scope: { universeId } });
	});

	it('leaves a muted earlier book out of the backbone, and keeps its number', async () => {
		await saveStoryLlmOverride(db, book.one, { enabled: false });
		const frame = await assembleStoryFrame(db, { userId, storyId: book.three });
		expect(frame!.text).not.toContain('### Book One');
		expect(frame!.text).toContain('### Book Two\nBook 2 of 3 in the series "Saga".');
		expect(frame!.text).toContain('This story is book 3 of 3');
	});

	it('gives a story outside a series every other story', async () => {
		const frame = await assembleStoryFrame(db, { userId, storyId: book.lone });
		for (const title of ['Book One', 'Book Two', 'Book Three', 'Spin']) {
			expect(frame!.text).toContain(`### ${title}`);
		}
		expect(frame!.text).not.toContain('This story is book');
	});

	it('follows a reorder', async () => {
		await reorderSeries(db, userId, sagaId, [book.two, book.three, book.one]);
		const frame = await assembleStoryFrame(db, { userId, storyId: book.three });
		expect(frame!.text).toContain('This story is book 2 of 3');
		expect(frame!.text).toContain('### Book Two');
		expect(frame!.text).not.toContain('### Book One');
	});

	it('orders the universe outline series by series', async () => {
		const skeleton = await universeSkeleton(db, universeId);
		expect(skeleton.map((s) => s.storyId)).toEqual([
			book.one,
			book.two,
			book.three,
			book.spin,
			book.lone
		]);
		const universe = await assembleContext(db, { userId, universeId });
		expect(universe!.text).toContain('### Story: Book Three\nBook 3 of 3 in the series "Saga".');
	});

	it('leaves out an arc read from a later book, and keeps it elsewhere', async () => {
		const arc = await arcRequest(db, { id: characterId, name: 'Mira', universeId });
		await db
			.update(characters)
			.set({ arcSummaryInput: arc!.input, arcSummaryStories: arc!.storyIds })
			.where(eq(characters.id, characterId));
		const arcIn = async (storyId: string) =>
			(await assembleContext(db, { userId, storyId }))!.text.includes('Mira becomes queen.');
		expect(await arcIn(book.two)).toBe(false);
		expect(await arcIn(book.three)).toBe(true);
		expect(await arcIn(book.lone)).toBe(true);
	});

	it('reads no muted book for an arc, so muting a later book does not drop the arc', async () => {
		await saveStoryLlmOverride(db, book.three, { enabled: false });
		const arc = await arcRequest(db, { id: characterId, name: 'Mira', universeId });
		expect(arc!.storyIds).not.toContain(book.three);
		await db
			.update(characters)
			.set({ arcSummaryInput: arc!.input, arcSummaryStories: arc!.storyIds })
			.where(eq(characters.id, characterId));
		const context = await assembleContext(db, { userId, storyId: book.two });
		expect(context!.text).toContain('Mira becomes queen.');
	});
});

describe('staleness of an arc by series order', () => {
	it('changes the arc fingerprint on a reorder of a series it reads, and not of one it does not', async () => {
		const before = await arcRequest(db, { id: characterId, name: 'Mira', universeId });
		await reorderSeries(db, userId, sagaId, [book.three, book.two, book.one]);
		const reordered = await arcRequest(db, { id: characterId, name: 'Mira', universeId });
		expect(reordered!.input).not.toBe(before!.input);

		// A character in the side series only is untouched by the saga's order.
		const [other] = await db
			.insert(characters)
			.values({ universeId, ownerId: userId, name: 'Tam' })
			.returning({ id: characters.id });
		await db.insert(entityMentions).values({
			sourceType: 'scene',
			sourceId: sceneOf[book.spin],
			targetType: 'character',
			targetId: other.id,
			position: 0,
			surroundingText: 'Tam'
		});
		const tam = await arcRequest(db, { id: other.id, name: 'Tam', universeId });
		await reorderSeries(db, userId, sagaId, [book.one, book.two, book.three]);
		expect((await arcRequest(db, { id: other.id, name: 'Tam', universeId }))!.input).toBe(
			tam!.input
		);
	});
});
