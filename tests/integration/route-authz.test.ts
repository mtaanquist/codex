import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq, isNull } from 'drizzle-orm';
import { isHttpError } from '@sveltejs/kit';
import type pg from 'pg';
import {
	assets,
	chapters,
	characters,
	entityGalleryImages,
	characterStoryMemberships,
	entityCategories,
	entityRelationships,
	entitySuggestions,
	loreEntries,
	mentionPins,
	notes,
	places,
	relationTypes,
	refusedEdits,
	revisions,
	sceneMarkers,
	scenes,
	stories,
	storyDrafts,
	universes,
	users,
	publications,
	publicationReports,
	tags
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { peekToken, issueToken } from '../../src/lib/server/tokens';
import { MAX_MATCHES } from '../../src/lib/server/story-replace';
import { textHash } from '../../src/lib/text-hash';
import { storyTagView } from '../../src/lib/server/tags';
import { ensureBuiltInRelationTypes, ensureTestDatabase } from './test-db';

// Authorization lives in the route handlers, so these tests call the real
// handlers as user B with user A's ids and expect a refusal that leaves the
// database untouched. Each route also has one call as user A that succeeds,
// which proves the payload would have passed validation.

// The handlers import the app's db; point it at the test database.
vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

// Queueing would start pg-boss, email and S3 would reach the network; stub
// every function export and keep the constants.
async function stubFunctions<T extends Record<string, unknown>>(load: () => Promise<T>) {
	const actual = await load();
	return Object.fromEntries(
		Object.entries(actual).map(([key, value]) => [
			key,
			typeof value === 'function' ? vi.fn(async () => undefined) : value
		])
	);
}
vi.mock('#lib/server/jobs', (importOriginal) => stubFunctions(importOriginal));
vi.mock('#lib/server/email', (importOriginal) => stubFunctions(importOriginal));
vi.mock('#lib/server/s3-client', (importOriginal) => stubFunctions(importOriginal));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { ownedScene } = await import('#lib/server/scene-access');

const sceneRoute = await import('../../src/routes/api/scenes/[id=uuid]/+server');
const sceneMarkersRoute = await import('../../src/routes/api/scenes/[id=uuid]/markers/+server');
const sceneSplitRoute = await import('../../src/routes/api/scenes/[id=uuid]/split/+server');
const revisionsRoute = await import('../../src/routes/api/revisions/+server');
const restoreRoute = await import('../../src/routes/api/revisions/[id=uuid]/restore/+server');
const refusedRestoreRoute =
	await import('../../src/routes/api/refused-edits/[id=uuid]/restore/+server');
const refusedRoute = await import('../../src/routes/api/refused-edits/[id=uuid]/+server');
const refusedSettleRoute =
	await import('../../src/routes/api/refused-edits/[id=uuid]/settle/+server');
const notesRoute = await import('../../src/routes/api/notes/+server');
const noteRoute = await import('../../src/routes/api/notes/[id=uuid]/+server');
const characterRoute = await import('../../src/routes/api/characters/[id=uuid]/+server');
const placeRoute = await import('../../src/routes/api/places/[id=uuid]/+server');
const loreRoute = await import('../../src/routes/api/lore/[id=uuid]/+server');
const markerRoute = await import('../../src/routes/api/markers/[id=uuid]/+server');
const relationshipsRoute = await import('../../src/routes/api/relationships/+server');
const relationshipRoute = await import('../../src/routes/api/relationships/[id=uuid]/+server');
const duplicateRoute = await import('../../src/routes/api/stories/[id]/duplicate-scene/+server');
const mergeRoute = await import('../../src/routes/api/stories/[id]/merge-scenes/+server');
const sceneOrderRoute = await import('../../src/routes/api/stories/[id]/scene-order/+server');
const membersRoute = await import('../../src/routes/api/stories/[id]/members/+server');
const mentionPinsRoute = await import('../../src/routes/api/stories/[id]/mention-pins/+server');
const storyEntitiesRoute = await import('../../src/routes/api/stories/[id]/entities/+server');
const proposalRoute = await import('../../src/routes/api/stories/[id]/assistant-proposal/+server');
const proseReplaceRoute = await import('../../src/routes/api/universes/[id]/prose-replace/+server');
const cardRoute = await import('../../src/routes/api/entities/[id=uuid]/card/+server');
const galleryRoute = await import('../../src/routes/api/entities/[id=uuid]/gallery/+server');
const galleryImageRoute =
	await import('../../src/routes/api/entities/[id=uuid]/gallery/[imageId=uuid]/+server');
const reviewRoute = await import('../../src/routes/api/assistant/review/+server');
const recapRoute = await import('../../src/routes/api/assistant/recap/+server');
const enrichRoute = await import('../../src/routes/api/assistant/enrich/+server');
const shelfPage = await import('../../src/routes/@[handle]/+page.server');
const arcJobRoute = await import('../../src/routes/api/assistant/arc-job/+server');
const coauthorRoute = await import('../../src/routes/api/assistant/coauthor/+server');
const continuationRoute = await import('../../src/routes/api/assistant/continuation/+server');
const enrichJobRoute = await import('../../src/routes/api/assistant/enrich-job/+server');
const summariesJobRoute = await import('../../src/routes/api/assistant/summaries-job/+server');
const entitySuggestionRoute =
	await import('../../src/routes/api/assistant/entity-suggestions/[id=uuid]/+server');
const findReplaceRoute = await import('../../src/routes/api/stories/[id]/find-replace/+server');
const liveRoute = await import('../../src/routes/api/stories/[id]/live/+server');
const badgeRoute = await import('../../src/routes/api/entities/[id=uuid]/badge/+server');
const verifyEmailPage = await import('../../src/routes/verify-email/+page.server');
const confirmEmailChangePage = await import('../../src/routes/confirm-email-change/+page.server');
const cancelDeletionPage = await import('../../src/routes/cancel-deletion/+page.server');
const adminPage = await import('../../src/routes/admin/[[section]]/+page.server');
const adminLayout = await import('../../src/routes/admin/+layout.server');
const publishedPage = await import('../../src/routes/admin/published/+page.server');
const reportsPage = await import('../../src/routes/admin/reports/+page.server');
const tagsPage = await import('../../src/routes/admin/tags/+page.server');
const fandomsPage = await import('../../src/routes/admin/fandoms/+page.server');
const genresPage = await import('../../src/routes/admin/genres/+page.server');
const warningsPage = await import('../../src/routes/admin/warnings/+page.server');
const universeSettings = await import('../../src/routes/universes/[id]/[[section]]/+page.server');
const storySettings =
	await import('../../src/routes/stories/[id]/settings/[[section]]/+page.server');
const homePage = await import('../../src/routes/+page.server');
const storyPage = await import('../../src/routes/stories/[id]/+page.server');
const storyNotesPage = await import('../../src/routes/stories/[id]/notes/+page.server');
const universeNotesPage = await import('../../src/routes/universes/[id]/notes/+page.server');

type TestUser = { id: string; email: string; role: 'user' | 'moderator' | 'admin' };
type Seed = Awaited<ReturnType<typeof seed>>;

let s: Seed;
let A: TestUser;
let B: TestUser;

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table users cascade');
	await ensureBuiltInRelationTypes(pool);
	resetRateLimits();
	s = await seed();
	A = s.userA;
	B = s.userB;
});

afterAll(async () => {
	await pool.end();
});

async function seed() {
	const [a] = await db
		.insert(users)
		.values({ email: 'authz-a@example.com', displayName: 'A', passwordHash: 'x', role: 'user' })
		.returning();
	const [b] = await db
		.insert(users)
		.values({ email: 'authz-b@example.com', displayName: 'B', passwordHash: 'x', role: 'user' })
		.returning();
	const userA: TestUser = { id: a.id, email: a.email, role: 'user' };
	const userB: TestUser = { id: b.id, email: b.email, role: 'user' };

	const [universeA] = await db
		.insert(universes)
		.values({ ownerId: a.id, name: 'UA', slug: 'ua' })
		.returning();
	const [universeB] = await db
		.insert(universes)
		.values({ ownerId: b.id, name: 'UB', slug: 'ub' })
		.returning();
	const [storyA] = await db
		.insert(stories)
		.values({ universeId: universeA.id, ownerId: a.id, title: 'SA', slug: 'sa' })
		.returning();
	const [storyB] = await db
		.insert(stories)
		.values({ universeId: universeB.id, ownerId: b.id, title: 'SB', slug: 'sb' })
		.returning();
	const [sceneA1] = await db
		.insert(scenes)
		.values({ storyId: storyA.id, globalPosition: 1, bodyMd: 'Alpha walks in. Second part here.' })
		.returning();
	const [sceneA2] = await db
		.insert(scenes)
		.values({ storyId: storyA.id, globalPosition: 2, bodyMd: 'Alpha leaves.' })
		.returning();
	const [sceneB1] = await db
		.insert(scenes)
		.values({ storyId: storyB.id, globalPosition: 1, bodyMd: 'B prose. More B prose.' })
		.returning();
	const [categoryA] = await db
		.insert(entityCategories)
		.values({ universeId: universeA.id, ownerId: a.id, name: 'Lore', sortOrder: 0 })
		.returning();
	const [charA1] = await db
		.insert(characters)
		.values({ universeId: universeA.id, ownerId: a.id, name: 'Alpha', bodyMd: 'A body' })
		.returning();
	const [charA2] = await db
		.insert(characters)
		.values({ universeId: universeA.id, ownerId: a.id, name: 'Beta', bodyMd: 'B body' })
		.returning();
	const [charB] = await db
		.insert(characters)
		.values({ universeId: universeB.id, ownerId: b.id, name: 'Gamma', bodyMd: 'G body' })
		.returning();
	const [placeA] = await db
		.insert(places)
		.values({ universeId: universeA.id, ownerId: a.id, name: 'Harbour', bodyMd: 'Wet' })
		.returning();
	const [loreA] = await db
		.insert(loreEntries)
		.values({
			universeId: universeA.id,
			ownerId: a.id,
			categoryId: categoryA.id,
			title: 'Old law',
			bodyMd: 'Rules'
		})
		.returning();
	const [noteA] = await db
		.insert(notes)
		.values({ ownerId: a.id, universeId: universeA.id, storyId: storyA.id, bodyMd: 'A note' })
		.returning();
	const [markerA] = await db
		.insert(sceneMarkers)
		.values({ sceneId: sceneA1.id, ownerId: a.id, anchorStart: 0, anchorEnd: 5 })
		.returning();
	const [friendOf] = await db
		.select()
		.from(relationTypes)
		.where(and(eq(relationTypes.key, 'friend_of'), isNull(relationTypes.universeId)));
	const [rivalOf] = await db
		.select()
		.from(relationTypes)
		.where(and(eq(relationTypes.key, 'rival_of'), isNull(relationTypes.universeId)));
	const [relationshipA] = await db
		.insert(entityRelationships)
		.values({
			universeId: universeA.id,
			ownerId: a.id,
			fromType: 'character',
			fromId: charA1.id,
			toType: 'character',
			toId: charA2.id,
			relationTypeId: friendOf.id
		})
		.returning();
	const [revisionA] = await db
		.insert(revisions)
		.values({ entityType: 'scene', entityId: sceneA1.id, bodyMd: 'An older draft.' })
		.returning();
	await db.insert(characterStoryMemberships).values({ characterId: charA1.id, storyId: storyA.id });
	await db
		.insert(mentionPins)
		.values({ storyId: storyA.id, name: 'Al', targetType: 'character', targetId: charA1.id });

	return {
		userA,
		userB,
		universeA,
		universeB,
		storyA,
		storyB,
		sceneA1,
		sceneA2,
		sceneB1,
		charA1,
		charA2,
		charB,
		placeA,
		loreA,
		noteA,
		markerA,
		relationshipA,
		revisionA,
		friendOf,
		rivalOf
	};
}

// Every row of every application table, so a refused call can be shown to
// have written nothing anywhere.
async function snapshot(): Promise<string[]> {
	const { rows: tables } = await pool.query<{ name: string }>(
		`select table_name as name from information_schema.tables
		 where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`
	);
	const union = tables
		.map(({ name }) => `select '${name}' as t, to_jsonb(x)::text as r from "${name}" x`)
		.join(' union all ');
	const { rows } = await pool.query<{ t: string; r: string }>(union);
	return rows.map((row) => `${row.t} ${row.r}`).sort();
}

type Handler = (event: never) => unknown;

function event(
	user: TestUser | null,
	options: {
		params?: Record<string, string>;
		body?: unknown;
		method?: string;
		path?: string;
		form?: FormData;
	} = {}
) {
	const url = new URL(`http://localhost${options.path ?? '/'}`);
	const method = options.method ?? 'POST';
	const init: RequestInit = { method };
	if (options.form) {
		init.body = options.form;
	} else if (options.body !== undefined) {
		init.body = JSON.stringify(options.body);
		init.headers = { 'content-type': 'application/json' };
	}
	return {
		params: options.params ?? {},
		url,
		request: new Request(url, init),
		locals: { user, session: null },
		cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn(), getAll: vi.fn(() => []) },
		getClientAddress: () => '127.0.0.1',
		setHeaders: vi.fn()
	};
}

// The HTTP status a handler answered with, whether it returned a Response or
// threw a SvelteKit HttpError.
async function statusOf(handler: Handler, ev: ReturnType<typeof event>): Promise<number> {
	try {
		const result = await handler(ev as never);
		if (result instanceof Response) return result.status;
		throw new Error(`handler returned ${JSON.stringify(result)} instead of a Response`);
	} catch (err) {
		if (isHttpError(err)) return err.status;
		throw err;
	}
}

async function expectRefused(handler: Handler, ev: ReturnType<typeof event>, status = 404) {
	const before = await snapshot();
	expect(await statusOf(handler, ev)).toBe(status);
	expect(await snapshot()).toEqual(before);
}

async function expectAllowed(handler: Handler, ev: ReturnType<typeof event>, status = 200) {
	expect(await statusOf(handler, ev)).toBe(status);
}

describe('ownedScene', () => {
	it('returns the scene to its owner', async () => {
		const row = await ownedScene(db, A.id, s.sceneA1.id);
		expect(row?.id).toBe(s.sceneA1.id);
	});

	it('returns null for another user', async () => {
		expect(await ownedScene(db, B.id, s.sceneA1.id)).toBeNull();
	});

	it('returns null for a trashed scene unless asked for the trash', async () => {
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, s.sceneA1.id));
		expect(await ownedScene(db, A.id, s.sceneA1.id)).toBeNull();
		expect((await ownedScene(db, A.id, s.sceneA1.id, { deleted: true }))?.id).toBe(s.sceneA1.id);
		expect(await ownedScene(db, B.id, s.sceneA1.id, { deleted: true })).toBeNull();
	});

	it('returns null for a live scene when asked for the trash', async () => {
		expect(await ownedScene(db, A.id, s.sceneA1.id, { deleted: true })).toBeNull();
	});

	it('returns null for an unknown id', async () => {
		expect(await ownedScene(db, A.id, '00000000-0000-4000-8000-000000000000')).toBeNull();
	});
});

describe('scene routes refuse another user', () => {
	it('PUT /api/scenes/[id]', async () => {
		const body = { title: 'Taken', bodyMd: 'Overwritten by B.' };
		await expectRefused(
			sceneRoute.PUT,
			event(B, { method: 'PUT', params: { id: s.sceneA1.id }, body })
		);
		await expectAllowed(
			sceneRoute.PUT,
			event(A, { method: 'PUT', params: { id: s.sceneA1.id }, body })
		);
	});

	it('GET /api/scenes/[id]', async () => {
		await expectRefused(sceneRoute.GET, event(B, { method: 'GET', params: { id: s.sceneA1.id } }));
		await expectAllowed(sceneRoute.GET, event(A, { method: 'GET', params: { id: s.sceneA1.id } }));
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, s.sceneA1.id));
		await expectRefused(sceneRoute.GET, event(B, { method: 'GET', params: { id: s.sceneA1.id } }));
		await expectAllowed(
			sceneRoute.GET,
			event(A, { method: 'GET', params: { id: s.sceneA1.id } }),
			410
		);
	});

	it('PUT /api/scenes/[id] keeps the text of a save to a scene in the trash', async () => {
		const [before] = await db.select().from(scenes).where(eq(scenes.id, s.sceneA1.id));
		const late = (bodyMd: string) =>
			event(A, { method: 'PUT', params: { id: s.sceneA1.id }, body: { title: 'Late', bodyMd } });
		const keptText = async () =>
			(
				await db
					.select({ bodyMd: refusedEdits.bodyMd, title: refusedEdits.title })
					.from(refusedEdits)
					.where(eq(refusedEdits.entityId, s.sceneA1.id))
			).map((row) => `${row.title}: ${row.bodyMd}`);

		// Trashed itself (as a merge bins the scene it folds in).
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, s.sceneA1.id));
		// Another user, or no scene at all, still gets a plain 404 and writes nothing.
		await expectRefused(sceneRoute.PUT, {
			...late('Not theirs.'),
			locals: { user: B, session: null }
		});
		await expectRefused(
			sceneRoute.PUT,
			event(A, {
				method: 'PUT',
				params: { id: '00000000-0000-4000-8000-000000000000' },
				body: { bodyMd: 'Nowhere.' }
			})
		);
		await expectAllowed(sceneRoute.PUT, late('Typed after the trash.'), 410);

		// Or its universe trashed.
		await db.update(scenes).set({ deletedAt: null }).where(eq(scenes.id, s.sceneA1.id));
		await db
			.update(universes)
			.set({ deletedAt: new Date() })
			.where(eq(universes.id, s.universeA.id));
		await expectAllowed(sceneRoute.PUT, late('Saved into the trash.'), 410);

		const [after] = await db.select().from(scenes).where(eq(scenes.id, s.sceneA1.id));
		expect(after.bodyMd).toBe(before.bodyMd);
		expect((await keptText()).sort()).toEqual([
			'Late: Saved into the trash.',
			'Late: Typed after the trash.'
		]);
	});

	it('PATCH /api/scenes/[id]', async () => {
		const body = { status: 'final' };
		await expectRefused(
			sceneRoute.PATCH,
			event(B, { method: 'PATCH', params: { id: s.sceneA1.id }, body })
		);
		await expectAllowed(
			sceneRoute.PATCH,
			event(A, { method: 'PATCH', params: { id: s.sceneA1.id }, body })
		);
	});

	it('POST /api/scenes/[id]/markers', async () => {
		const body = { anchorStart: 0, anchorEnd: 5, bodyMd: 'check' };
		await expectRefused(sceneMarkersRoute.POST, event(B, { params: { id: s.sceneA1.id }, body }));
		await expectAllowed(
			sceneMarkersRoute.POST,
			event(A, { params: { id: s.sceneA1.id }, body }),
			201
		);
	});

	it('POST /api/scenes/[id]/split', async () => {
		const offset = 'Alpha walks in. '.length;
		await expectRefused(
			sceneSplitRoute.POST,
			event(B, { params: { id: s.sceneA1.id }, body: { offset } })
		);
		await expectRefused(
			sceneSplitRoute.POST,
			event(B, { params: { id: s.sceneA1.id }, body: { before: 'Second part here.' } })
		);
		await expectAllowed(
			sceneSplitRoute.POST,
			event(A, { params: { id: s.sceneA1.id }, body: { offset } })
		);
	});
});

// Payload checks on the split route, here because this file already calls the
// real handler: the owner is refused on a bad baseHash, and a tab that sends
// only an offset (no baseHash) still splits.
describe('scene split route checks its payload', () => {
	const offset = 'Alpha walks in. '.length;
	const split = (body: unknown) =>
		event(A, { params: { id: s.sceneA1.id }, body: body as Record<string, unknown> });

	it('refuses a baseHash that is not a short string', async () => {
		await expectRefused(sceneSplitRoute.POST, split({ offset, baseHash: 12 }), 400);
		await expectRefused(sceneSplitRoute.POST, split({ offset, baseHash: null }), 400);
		await expectRefused(sceneSplitRoute.POST, split({ offset, baseHash: 'x'.repeat(33) }), 400);
	});

	it('refuses a request with neither an offset nor a passage', async () => {
		await expectRefused(sceneSplitRoute.POST, split({ offset: '3' }), 400);
		await expectRefused(sceneSplitRoute.POST, split({}), 400);
	});

	it('refuses a baseHash of text the scene no longer holds', async () => {
		const before = await snapshot();
		const status = await statusOf(
			sceneSplitRoute.POST,
			split({ offset, baseHash: textHash('older text') })
		);
		expect(status).toBeGreaterThanOrEqual(400);
		expect(await snapshot()).toEqual(before);
	});

	it('splits on an offset alone, and on an offset with the matching baseHash', async () => {
		const [scene] = await db.select().from(scenes).where(eq(scenes.id, s.sceneA1.id));
		await expectAllowed(sceneSplitRoute.POST, split({ offset, baseHash: textHash(scene.bodyMd) }));
		const [first] = await db.select().from(scenes).where(eq(scenes.id, s.sceneA1.id));
		expect(first.bodyMd.length).toBeLessThan(scene.bodyMd.length);
		await expectAllowed(sceneSplitRoute.POST, split({ offset: 5 }));
	});
});

describe('revision routes refuse another user', () => {
	it('POST /api/revisions', async () => {
		const targets = [
			{ entityType: 'scene', entityId: s.sceneA1.id },
			{ entityType: 'character', entityId: s.charA1.id },
			{ entityType: 'place', entityId: s.placeA.id },
			{ entityType: 'lore_entry', entityId: s.loreA.id },
			{ entityType: 'note', entityId: s.noteA.id }
		];
		for (const target of targets) {
			await expectRefused(revisionsRoute.POST, event(B, { body: { ...target, label: 'Mine' } }));
		}
		await expectAllowed(
			revisionsRoute.POST,
			event(A, { body: { ...targets[0], label: 'Mine' } }),
			201
		);
	});

	it('POST /api/revisions/[id]/restore', async () => {
		await expectRefused(
			restoreRoute.POST,
			event(B, {
				params: { id: s.revisionA.id },
				body: { entityType: 'scene', entityId: s.sceneA1.id }
			})
		);
		// A's revision cannot be restored onto B's own scene either.
		await expectRefused(
			restoreRoute.POST,
			event(B, {
				params: { id: s.revisionA.id },
				body: { entityType: 'scene', entityId: s.sceneB1.id }
			})
		);
		await expectAllowed(
			restoreRoute.POST,
			event(A, {
				params: { id: s.revisionA.id },
				body: { entityType: 'scene', entityId: s.sceneA1.id }
			})
		);
	});

	it('POST /api/refused-edits/[id]/restore', async () => {
		const [kept, planted] = await db
			.insert(refusedEdits)
			.values([
				{ ownerId: A.id, entityType: 'scene', entityId: s.sceneA1.id, bodyMd: 'Typed in A.' },
				// A row naming B as owner over A's scene restores nothing either.
				{ ownerId: B.id, entityType: 'scene', entityId: s.sceneA1.id, bodyMd: 'Planted.' }
			])
			.returning();
		await expectRefused(refusedRestoreRoute.POST, event(B, { params: { id: kept.id }, body: {} }));
		await expectRefused(
			refusedRestoreRoute.POST,
			event(B, { params: { id: planted.id }, body: {} })
		);
		await expectAllowed(refusedRestoreRoute.POST, event(A, { params: { id: kept.id }, body: {} }));
	});

	it('GET /api/refused-edits/[id] and POST .../settle', async () => {
		const [kept, planted] = await db
			.insert(refusedEdits)
			.values([
				{ ownerId: A.id, entityType: 'scene', entityId: s.sceneA1.id, bodyMd: 'Typed in A.' },
				{ ownerId: B.id, entityType: 'scene', entityId: s.sceneA1.id, bodyMd: 'Planted.' }
			])
			.returning();
		await expectRefused(refusedRoute.GET, event(B, { method: 'GET', params: { id: kept.id } }));
		// B's own row over A's scene does not show A's text.
		await expectRefused(refusedRoute.GET, event(B, { method: 'GET', params: { id: planted.id } }));
		await expectAllowed(refusedRoute.GET, event(A, { method: 'GET', params: { id: kept.id } }));
		await expectRefused(refusedSettleRoute.POST, event(B, { params: { id: kept.id } }));
		await expectAllowed(refusedSettleRoute.POST, event(A, { params: { id: kept.id } }));
	});
});

describe('note routes refuse another user', () => {
	it('POST /api/notes', async () => {
		await expectRefused(
			notesRoute.POST,
			event(B, { body: { storyId: s.storyA.id, title: 'Jot', bodyMd: 'B was here' } })
		);
		// B's own story with A's scene is refused as a scene outside the story.
		await expectRefused(
			notesRoute.POST,
			event(B, { body: { storyId: s.storyB.id, sceneId: s.sceneA1.id, bodyMd: 'B was here' } }),
			400
		);
		await expectAllowed(
			notesRoute.POST,
			event(A, { body: { storyId: s.storyA.id, sceneId: s.sceneA1.id, bodyMd: 'A jot' } })
		);
	});

	it('PUT /api/notes/[id]', async () => {
		const body = { title: 'Taken', bodyMd: 'Overwritten by B.' };
		await expectRefused(
			noteRoute.PUT,
			event(B, { method: 'PUT', params: { id: s.noteA.id }, body })
		);
		await expectAllowed(
			noteRoute.PUT,
			event(A, { method: 'PUT', params: { id: s.noteA.id }, body })
		);
	});
});

// Every load and action under a story or a universe, found by glob so a new page
// or action is covered without a row here. The handlers check the owner before
// they read the form, so an empty one is enough.
describe('story and universe pages refuse another user', () => {
	const pages = Object.entries(
		import.meta.glob<{ load: Handler; actions?: Record<string, Handler> }>([
			'../../src/routes/stories/[[]id[]]/**/+page.server.ts',
			'../../src/routes/universes/[[]id[]]/**/+page.server.ts'
		])
	);

	it('finds the pages', () => {
		expect(pages.length).toBeGreaterThanOrEqual(11);
	});

	it.each(pages)('%s', async (path, importPage) => {
		const page = await importPage();
		const id = path.includes('/stories/') ? s.storyA.id : s.universeA.id;
		// A real draft: an unknown one answers 404 to anybody.
		const [draft] = await db
			.insert(storyDrafts)
			.values({
				storyId: s.storyA.id,
				ownerId: A.id,
				label: 'Draft 1',
				content: { scenes: [], chapters: [] } as never
			})
			.returning();
		const params = { id, draft: draft.id };
		const handlers = [['load', page.load] as const, ...Object.entries(page.actions ?? {})];
		const before = await snapshot();
		for (const [name, handler] of handlers) {
			resetRateLimits();
			const ev =
				name === 'load'
					? event(B, { method: 'GET', params })
					: event(B, { params, form: new FormData() });
			const status = await statusOf(handler, ev).catch((err: unknown) => `not refused: ${err}`);
			expect(status, name).toBe(404);
		}
		expect(await snapshot()).toEqual(before);
	});
});

describe('notes pages', () => {
	it('opens a note only on the page of its own scope', async () => {
		const [universeNote] = await db
			.insert(notes)
			.values({ ownerId: s.userA.id, universeId: s.universeA.id, bodyMd: 'World note' })
			.returning();
		const opened = async (page: { load: Handler }, id: string, noteId: string) => {
			const ev = event(A, { method: 'GET', params: { id }, path: `/notes?note=${noteId}` });
			const data = (await page.load(ev as never)) as { selected: { id: string } | null };
			return data.selected?.id ?? null;
		};
		expect(await opened(storyNotesPage, s.storyA.id, s.noteA.id)).toBe(s.noteA.id);
		expect(await opened(storyNotesPage, s.storyA.id, universeNote.id)).toBeNull();
		expect(await opened(universeNotesPage, s.universeA.id, universeNote.id)).toBe(universeNote.id);
		expect(await opened(universeNotesPage, s.universeA.id, s.noteA.id)).toBeNull();
	});
});

describe('entity routes refuse another user', () => {
	const cases = [
		{ name: 'characters', route: () => characterRoute.PUT, id: () => s.charA1.id, tags: 'aliases' },
		{ name: 'places', route: () => placeRoute.PUT, id: () => s.placeA.id, tags: 'aliases' },
		{ name: 'lore', route: () => loreRoute.PUT, id: () => s.loreA.id, tags: 'keywords' }
	];
	for (const entity of cases) {
		it(`PUT /api/${entity.name}/[id]`, async () => {
			const body = { name: 'Renamed', [entity.tags]: ['Ren'], summaryMd: 'S', bodyMd: 'Taken' };
			await expectRefused(
				entity.route(),
				event(B, { method: 'PUT', params: { id: entity.id() }, body })
			);
			await expectAllowed(
				entity.route(),
				event(A, { method: 'PUT', params: { id: entity.id() }, body })
			);
		});
	}

	it('GET /api/{characters,places,lore,notes}/[id] (whether a save landed)', async () => {
		const path = '/?source=copy-a-page&seq=1&sent=x';
		for (const [route, id] of [
			[characterRoute, s.charA1.id],
			[placeRoute, s.placeA.id],
			[loreRoute, s.loreA.id],
			[noteRoute, s.noteA.id]
		] as const) {
			await expectRefused(route.GET, event(B, { method: 'GET', params: { id }, path }));
			await expectAllowed(route.GET, event(A, { method: 'GET', params: { id }, path }));
		}
	});

	it('PUT /api/characters/[id] refuses B attaching story notes to A story', async () => {
		await expectRefused(
			characterRoute.PUT,
			event(B, {
				method: 'PUT',
				params: { id: s.charB.id },
				body: { name: 'Gamma', bodyMd: 'G body', storyId: s.storyA.id, storyNotesMd: 'x' }
			})
		);
	});

	it('GET /api/entities/[id]/card', async () => {
		for (const id of [s.charA1.id, s.placeA.id, s.loreA.id]) {
			await expectRefused(cardRoute.GET, event(B, { method: 'GET', params: { id } }));
			await expectAllowed(cardRoute.GET, event(A, { method: 'GET', params: { id } }));
		}
	});
});

describe('badge and suggestion routes refuse another user', () => {
	it('PUT and DELETE /api/entities/[id]/badge', async () => {
		for (const [method, body] of [['PUT', { color: null }], ['DELETE']] as const) {
			const ev = (user: TestUser) => event(user, { method, params: { id: s.charA1.id }, body });
			await expectRefused(badgeRoute[method], ev(B));
			await expectAllowed(badgeRoute[method], ev(A));
		}
	});

	it('POST /api/assistant/entity-suggestions/[id]', async () => {
		const [row] = await db
			.insert(entitySuggestions)
			.values({
				ownerId: A.id,
				entityKind: 'character',
				entityId: s.charA1.id,
				field: 'alias',
				value: 'Al'
			})
			.returning();
		const ev = (user: TestUser) =>
			event(user, { params: { id: row.id }, body: { decision: 'accept' } });
		await expectRefused(entitySuggestionRoute.POST, ev(B));
		await expectAllowed(entitySuggestionRoute.POST, ev(A));
	});
});

describe('gallery routes refuse another user', () => {
	async function imageOfA(): Promise<string> {
		const [asset] = await db
			.insert(assets)
			.values({
				ownerId: A.id,
				universeId: s.charA1.universeId,
				kind: 'gallery',
				filename: 'a.png',
				contentType: 'image/png',
				byteSize: 1,
				storageKey: 'k'
			})
			.returning();
		await db.insert(entityGalleryImages).values({
			assetId: asset.id,
			ownerId: A.id,
			universeId: s.charA1.universeId,
			entityType: 'character',
			entityId: s.charA1.id,
			position: 0
		});
		return asset.id;
	}

	it('GET and PUT /api/entities/[id]/gallery', async () => {
		const imageId = await imageOfA();
		const params = { id: s.charA1.id };
		await expectRefused(galleryRoute.GET, event(B, { method: 'GET', params }));
		await expectAllowed(galleryRoute.GET, event(A, { method: 'GET', params }));
		const body = { ids: [imageId] };
		await expectRefused(galleryRoute.PUT, event(B, { method: 'PUT', params, body }));
		await expectAllowed(galleryRoute.PUT, event(A, { method: 'PUT', params, body }));
	});

	it('PATCH and DELETE /api/entities/[id]/gallery/[imageId]', async () => {
		const imageId = await imageOfA();
		const params = { id: s.charA1.id, imageId };
		const body = { caption: 'Mine' };
		await expectRefused(galleryImageRoute.PATCH, event(B, { method: 'PATCH', params, body }));
		await expectAllowed(galleryImageRoute.PATCH, event(A, { method: 'PATCH', params, body }));
		await expectRefused(galleryImageRoute.DELETE, event(B, { method: 'DELETE', params }));
		await expectAllowed(galleryImageRoute.DELETE, event(A, { method: 'DELETE', params }));
	});
});

describe('marker routes refuse another user', () => {
	it('PUT /api/markers/[id]', async () => {
		const body = { resolved: true };
		await expectRefused(
			markerRoute.PUT,
			event(B, { method: 'PUT', params: { id: s.markerA.id }, body })
		);
		await expectAllowed(
			markerRoute.PUT,
			event(A, { method: 'PUT', params: { id: s.markerA.id }, body })
		);
	});

	it('DELETE /api/markers/[id]', async () => {
		await expectRefused(
			markerRoute.DELETE,
			event(B, { method: 'DELETE', params: { id: s.markerA.id } })
		);
		await expectAllowed(
			markerRoute.DELETE,
			event(A, { method: 'DELETE', params: { id: s.markerA.id } })
		);
	});
});

describe('relationship routes refuse another user', () => {
	it('POST /api/relationships', async () => {
		const body = {
			fromKind: 'character',
			fromId: s.charA1.id,
			relationTypeId: s.rivalOf.id,
			toId: s.charA2.id
		};
		await expectRefused(relationshipsRoute.POST, event(B, { body }));
		// From B's own character to A's is refused as an unknown target.
		await expectRefused(
			relationshipsRoute.POST,
			event(B, { body: { ...body, fromId: s.charB.id, toId: s.charA1.id } })
		);
		await expectAllowed(relationshipsRoute.POST, event(A, { body }), 201);
	});

	it('DELETE /api/relationships/[id]', async () => {
		const params = { id: s.relationshipA.id };
		await expectRefused(relationshipRoute.DELETE, event(B, { method: 'DELETE', params }));
		await expectAllowed(relationshipRoute.DELETE, event(A, { method: 'DELETE', params }));
	});
});

describe('story routes refuse another user', () => {
	it('POST /api/stories/[id]/duplicate-scene', async () => {
		const body = { sceneId: s.sceneA1.id };
		await expectRefused(duplicateRoute.POST, event(B, { params: { id: s.storyA.id }, body }));
		// B's own story with A's scene: refused by the scene lookup.
		await expectRefused(duplicateRoute.POST, event(B, { params: { id: s.storyB.id }, body }));
		await expectAllowed(duplicateRoute.POST, event(A, { params: { id: s.storyA.id }, body }));
	});

	it('POST /api/stories/[id]/merge-scenes', async () => {
		const body = { sceneIds: [s.sceneA1.id, s.sceneA2.id] };
		await expectRefused(mergeRoute.POST, event(B, { params: { id: s.storyA.id }, body }));
		await expectRefused(mergeRoute.POST, event(B, { params: { id: s.storyB.id }, body }));
		await expectAllowed(mergeRoute.POST, event(A, { params: { id: s.storyA.id }, body }));
	});

	it('PUT /api/stories/[id]/scene-order', async () => {
		const body = { chapters: [], orphanSceneIds: [s.sceneA2.id, s.sceneA1.id] };
		await expectRefused(
			sceneOrderRoute.PUT,
			event(B, { method: 'PUT', params: { id: s.storyA.id }, body })
		);
		// A's scenes cannot be pulled into B's own story's order.
		await expectRefused(
			sceneOrderRoute.PUT,
			event(B, {
				method: 'PUT',
				params: { id: s.storyB.id },
				body: { chapters: [], orphanSceneIds: [s.sceneB1.id, s.sceneA1.id] }
			}),
			409
		);
		await expectAllowed(
			sceneOrderRoute.PUT,
			event(A, { method: 'PUT', params: { id: s.storyA.id }, body })
		);
	});

	it('PUT /api/stories/[id]/members', async () => {
		const declare = { kind: 'character', entityId: s.charA2.id, member: true };
		const remove = { kind: 'character', entityId: s.charA1.id, member: false };
		for (const body of [declare, remove]) {
			await expectRefused(
				membersRoute.PUT,
				event(B, { method: 'PUT', params: { id: s.storyA.id }, body })
			);
		}
		await expectRefused(
			membersRoute.PUT,
			event(B, { method: 'PUT', params: { id: s.storyB.id }, body: declare })
		);
		await expectRefused(
			membersRoute.PUT,
			event(B, {
				method: 'PUT',
				params: { id: s.storyB.id },
				body: { kind: 'place', entityId: s.placeA.id, member: true }
			})
		);
		await expectAllowed(
			membersRoute.PUT,
			event(A, { method: 'PUT', params: { id: s.storyA.id }, body: declare })
		);
	});

	it('POST and DELETE /api/stories/[id]/mention-pins', async () => {
		const pin = { name: 'Bet', targetType: 'character', targetId: s.charA2.id };
		await expectRefused(
			mentionPinsRoute.POST,
			event(B, { params: { id: s.storyA.id }, body: pin })
		);
		await expectRefused(
			mentionPinsRoute.POST,
			event(B, { params: { id: s.storyB.id }, body: { ...pin, targetId: s.charA1.id } })
		);
		await expectRefused(
			mentionPinsRoute.DELETE,
			event(B, { method: 'DELETE', params: { id: s.storyA.id }, body: { name: 'Al' } })
		);
		await expectAllowed(
			mentionPinsRoute.POST,
			event(A, { params: { id: s.storyA.id }, body: pin })
		);
		await expectAllowed(
			mentionPinsRoute.DELETE,
			event(A, { method: 'DELETE', params: { id: s.storyA.id }, body: { name: 'Al' } })
		);
	});

	it('POST /api/stories/[id]/entities', async () => {
		const body = { type: 'character', name: 'Planted' };
		await expectRefused(storyEntitiesRoute.POST, event(B, { params: { id: s.storyA.id }, body }));
		await expectAllowed(storyEntitiesRoute.POST, event(A, { params: { id: s.storyA.id }, body }));
	});

	it('GET /api/stories/[id]/live', async () => {
		const get = (user: TestUser) => event(user, { method: 'GET', params: { id: s.storyA.id } });
		await expectRefused(liveRoute.GET, get(B));
		await expectAllowed(liveRoute.GET, get(A));
	});

	it('POST /api/stories/[id]/assistant-proposal', async () => {
		const body = { sceneId: s.sceneA1.id, before: 'Second part here.', confirmed: null };
		await expectRefused(proposalRoute.POST, event(B, { params: { id: s.storyA.id }, body }));
		await expectAllowed(proposalRoute.POST, event(A, { params: { id: s.storyA.id }, body }));
	});
});

describe('find and replace', () => {
	const payload = () => ({
		find: 'Alpha',
		replace: 'Omega',
		scenes: [{ sceneId: s.sceneA1.id, baseHash: textHash(s.sceneA1.bodyMd), starts: [0] }]
	});
	const post = (user: TestUser, body: unknown) =>
		event(user, { params: { id: s.storyA.id }, body });

	it('GET and POST refuse another user', async () => {
		const get = (user: TestUser) =>
			event(user, { method: 'GET', params: { id: s.storyA.id }, path: '/?q=Alpha' });
		await expectRefused(findReplaceRoute.GET, get(B));
		await expectAllowed(findReplaceRoute.GET, get(A));
		await expectRefused(findReplaceRoute.POST, post(B, payload()));
		await expectAllowed(findReplaceRoute.POST, post(A, payload()));
		const [after] = await db.select().from(scenes).where(eq(scenes.id, s.sceneA1.id));
		expect(after.bodyMd).toBe('Omega walks in. Second part here.');
	});

	it('refuses a chapter of another story and too many matches', async () => {
		const [chapterB] = await db
			.insert(chapters)
			.values({ storyId: s.storyB.id, title: 'CB', position: 1 })
			.returning();
		await expectRefused(
			findReplaceRoute.POST,
			post(A, { ...payload(), chapterId: chapterB.id }),
			404
		);
		const starts = Array.from({ length: MAX_MATCHES + 1 }, (_, i) => i);
		await expectRefused(
			findReplaceRoute.POST,
			post(A, { ...payload(), scenes: [{ ...payload().scenes[0], starts }] }),
			400
		);
	});
});

// A mail scanner opens links before the reader does.
describe('opening an emailed link does not spend it', () => {
	for (const [kind, page] of [
		['email_verify', verifyEmailPage],
		['email_change', confirmEmailChangePage],
		['deletion_cancel', cancelDeletionPage]
	] as const) {
		it(kind, async () => {
			const token = await issueToken(db, A.id, kind, 60);
			const before = await snapshot();
			const path = `/?token=${token}`;
			expect(await page.load(event(null, { method: 'GET', path }) as never)).toEqual({
				valid: true
			});
			expect(await snapshot()).toEqual(before);
			await page.actions.default(event(null, { path }) as never);
			expect(await peekToken(db, kind, token)).toBeNull();
		});
	}
});

describe('universe routes refuse another user', () => {
	it('GET /api/universes/[id]/prose-replace', async () => {
		const params = { id: s.universeA.id };
		const path = '/api/universes/x/prose-replace?q=Alpha';
		await expectRefused(proseReplaceRoute.GET, event(B, { method: 'GET', params, path }));
		await expectAllowed(proseReplaceRoute.GET, event(A, { method: 'GET', params, path }));
	});

	it('POST /api/universes/[id]/prose-replace', async () => {
		const params = { id: s.universeA.id };
		const body = { find: 'Alpha', replace: 'Omega' };
		await expectRefused(proseReplaceRoute.POST, event(B, { params, body }));
		await expectAllowed(proseReplaceRoute.POST, event(A, { params, body }));
	});
});

describe('the public author page', () => {
	it('never carries the account name behind a pen name', async () => {
		for (const profilePublic of [false, true]) {
			await db
				.update(users)
				.set({ handle: 'pen', displayName: 'Real Name', penName: 'Pen', profilePublic })
				.where(eq(users.id, A.id));
			const data = await shelfPage.load(
				event(null, { method: 'GET', params: { handle: 'pen' } }) as never
			);
			expect(data).toMatchObject({ author: 'Pen' });
			expect(JSON.stringify(data)).not.toContain('Real Name');
		}
	});
});

// Only the refusal is exercised: the ownership check runs before the
// Assistant gate, so no model endpoint is needed. A success call would need one.
describe('assistant routes refuse another user', () => {
	it('POST /api/assistant/review', async () => {
		await expectRefused(reviewRoute.POST, event(B, { body: { sceneId: s.sceneA1.id } }));
	});

	it('POST /api/assistant/recap', async () => {
		await expectRefused(
			recapRoute.POST,
			event(B, { body: { storyId: s.storyA.id, sceneId: s.sceneA1.id } })
		);
	});

	it('POST /api/assistant/enrich, the read and the estimate', async () => {
		for (const scope of [{ storyId: s.storyA.id }, { universeId: s.universeA.id }]) {
			for (const extra of [{}, { estimate: true }, { mode: 'book' }]) {
				await expectRefused(
					enrichRoute.POST,
					event(B, { body: { ...scope, ...extra, entityId: s.charA1.id } })
				);
			}
		}
	});
});

describe('Assistant job and generation routes refuse another user', () => {
	it.each([
		['arc-job', arcJobRoute.POST, () => ({ characterId: s.charA1.id })],
		['coauthor', coauthorRoute.POST, () => ({ storyId: s.storyA.id, instruction: 'Write.' })],
		['continuation', continuationRoute.POST, () => ({ storyId: s.storyA.id, textBefore: 'And' })],
		['enrich-job, a story', enrichJobRoute.POST, () => ({ storyId: s.storyA.id })],
		['enrich-job, a universe', enrichJobRoute.POST, () => ({ universeId: s.universeA.id })],
		['summaries-job', summariesJobRoute.POST, () => ({ storyId: s.storyA.id })]
	])('%s', async (_name, handler, body) => {
		await expectRefused(handler as Handler, event(B, { body: body() }));
	});
});

describe('Assistant models on a universe and a story', () => {
	function picks() {
		const form = new FormData();
		form.set('utility', 'big-local');
		return form;
	}
	const cases = [
		{
			name: 'universe',
			action: () => universeSettings.actions.saveAssistantModels,
			id: () => s.universeA.id,
			stored: async () =>
				(await db.select().from(universes).where(eq(universes.id, s.universeA.id)))[0].llmConfig
		},
		{
			name: 'story',
			action: () => storySettings.actions.saveAssistantModels,
			id: () => s.storyA.id,
			stored: async () =>
				(await db.select().from(stories).where(eq(stories.id, s.storyA.id)))[0].llmConfig
		}
	];
	for (const c of cases) {
		it(`a ${c.name}'s models are saved by its owner and by no one else`, async () => {
			// Picks are saved for the owner's Assistant connection (#2415).
			await pool.query(
				`with made as (
				   insert into connection_profiles (type, user_id, name, provider, endpoint)
				   values ('assistant', $1, 'Assistant', 'custom', 'https://llm.example.com/v1') returning id)
				 update users set assistant_profile_id = made.id from made where users.id = $1`,
				[A.id]
			);

			await expectRefused(
				c.action() as Handler,
				event(B, { params: { id: c.id() }, form: picks() })
			);
			expect(await c.stored()).toEqual({});

			const result = await (c.action() as (ev: never) => Promise<unknown>)(
				event(A, { params: { id: c.id() }, form: picks() }) as never
			);
			expect(result).toMatchObject({ saved: true });
			const [{ assistantProfileId }] = await db
				.select({ assistantProfileId: users.assistantProfileId })
				.from(users)
				.where(eq(users.id, A.id));
			expect(await c.stored()).toEqual({
				byProfile: { [assistantProfileId!]: { models: { utility: 'big-local' } } }
			});
		});
	}
});

describe('admin actions refuse a non-admin', () => {
	function adminForm(targetId: string) {
		const form = new FormData();
		form.set('userId', targetId);
		form.set('id', targetId);
		form.set('code', 'ABCD');
		form.set('mode', 'open');
		form.set('allowance', '5');
		form.set('email', 'someone@example.com');
		form.set('policy', 'any');
		return form;
	}

	it('has actions to check', () => {
		expect(Object.keys(adminPage.actions).length).toBeGreaterThan(10);
	});

	for (const [name, action] of Object.entries(adminPage.actions)) {
		it(`${name} refuses a signed-in non-admin, a moderator and a missing user`, async () => {
			const [mod] = await db
				.insert(users)
				.values({
					email: 'mod@example.com',
					displayName: 'M',
					passwordHash: 'x',
					role: 'moderator'
				})
				.returning();
			const moderator: TestUser = { id: mod.id, email: mod.email, role: 'moderator' };
			for (const user of [B, moderator, null]) {
				await expectRefused(
					action as Handler,
					event(user, { path: `/admin?/${name}`, form: adminForm(A.id) })
				);
			}
		});
	}
});

describe('moderation pages', () => {
	async function moderator(): Promise<TestUser> {
		const [mod] = await db
			.insert(users)
			.values({ email: 'mod@example.com', displayName: 'M', passwordHash: 'x', role: 'moderator' })
			.returning();
		return { id: mod.id, email: mod.email, role: 'moderator' };
	}

	async function edition() {
		const [row] = await db
			.insert(publications)
			.values({
				storyId: s.storyA.id,
				ownerId: A.id,
				handle: 'a',
				title: 'SA',
				content: { chapters: [] }
			})
			.returning();
		return row;
	}

	it('the admin layout refuses a plain user and a missing user, and lets a moderator in', async () => {
		for (const user of [B, null]) {
			await expect(
				adminLayout.load(event(user, { method: 'GET', path: '/admin' }) as never)
			).rejects.toMatchObject({ status: 404 });
		}
		const mod = await moderator();
		expect(
			await adminLayout.load(event(mod, { method: 'GET', path: '/admin/published' }) as never)
		).toEqual({ openReports: 0, health: null });
	});

	it('the reports queue refuses a plain user and a missing user', async () => {
		const row = await edition();
		const [report] = await db
			.insert(publicationReports)
			.values({ publicationId: row.id, reason: 'spam' })
			.returning();
		for (const [name, action] of Object.entries(reportsPage.actions)) {
			const f = new FormData();
			f.set('publicationId', row.id);
			f.set('reportId', report.id);
			f.set('storyId', row.storyId);
			f.set('reason', 'spam');
			for (const user of [B, null]) {
				await expectRefused(
					action as Handler,
					event(user, { path: `/admin/reports?/${name}`, form: f })
				);
			}
		}
	});

	it("the published page's actions refuse a plain user and a missing user", async () => {
		const row = await edition();
		const form = () => {
			const f = new FormData();
			f.set('publicationId', row.id);
			f.set('storyId', row.storyId);
			f.set('reason', 'spam');
			return f;
		};
		for (const [name, action] of Object.entries(publishedPage.actions)) {
			for (const user of [B, null]) {
				await expectRefused(
					action as Handler,
					event(user, { path: `/admin/published?/${name}`, form: form() })
				);
			}
		}
	});

	it('a moderator can take an edition down, and is recorded as the one who did', async () => {
		await db.update(stories).set({ visibility: 'public' }).where(eq(stories.id, s.storyA.id));
		const row = await edition();
		const mod = await moderator();
		const f = new FormData();
		f.set('publicationId', row.id);
		f.set('reason', 'spam');
		const result = await publishedPage.actions.takedown(
			event(mod, { path: '/admin/published?/takedown', form: f }) as never
		);
		expect(result).toEqual({ scope: 'published', done: true });
		const [after] = await db.select().from(publications).where(eq(publications.id, row.id));
		expect(after.removedAt).not.toBeNull();
		expect(after.removedBy).toBe(mod.id);
		expect(after.removedReason).toBe('spam');
	});
});

describe('story tags and their moderation', () => {
	function tagForm(genreId: string) {
		const form = new FormData();
		form.append('genres', genreId);
		form.set('tags', 'Found Family');
		form.set('fandoms', '');
		return form;
	}

	it("a story's tags are saved by its owner and by no one else", async () => {
		const [genre] = await db
			.insert(tags)
			.values({ kind: 'genre', name: 'Fantasy', slug: 'fantasy-authz' })
			.returning();
		await expectRefused(
			storySettings.actions.saveTags as Handler,
			event(B, { params: { id: s.storyA.id }, form: tagForm(genre.id) })
		);
		const result = await storySettings.actions.saveTags(
			event(A, { params: { id: s.storyA.id }, form: tagForm(genre.id) }) as never
		);
		expect(result).toMatchObject({ saved: true });
		const view = await storyTagView(db, s.storyA.id);
		expect(view.genres.map((tag) => tag.id)).toEqual([genre.id]);
	});

	it('keeps a picked name that contains a comma whole', async () => {
		await db
			.insert(tags)
			.values({ kind: 'fandom', name: 'Love, Death & Robots', slug: 'love,-death-&-robots' });
		const form = new FormData();
		form.append('fandoms', 'Love, Death & Robots');
		form.append('tags', 'Hurt, comfort');
		const result = await storySettings.actions.saveTags(
			event(A, { params: { id: s.storyA.id }, form }) as never
		);
		expect(result).toMatchObject({ saved: true });
		const view = await storyTagView(db, s.storyA.id);
		expect(view.fandoms.map((tag) => tag.name)).toContain('Love, Death & Robots');
		expect(view.tags.map((tag) => tag.name)).toEqual(['Hurt, comfort']);
	});

	for (const [page, kind, actions] of [
		['tags', 'tag', tagsPage.actions],
		['fandoms', 'fandom', fandomsPage.actions],
		['genres', 'genre', genresPage.actions],
		['warnings', 'warning', warningsPage.actions]
	] as const) {
		it(`the ${page} page's actions refuse a plain user and a missing user`, async () => {
			const [tag] = await db
				.insert(tags)
				.values({ kind, name: 'X', slug: `x-${kind}` })
				.returning();
			for (const [name, action] of Object.entries(actions)) {
				for (const user of [B, null]) {
					const form = new FormData();
					form.set('id', tag.id);
					form.set('name', 'Y');
					form.set('target', 'Z');
					form.set('names', 'New');
					await expectRefused(
						action as Handler,
						event(user, { path: `/admin/${page}?/${name}`, form })
					);
				}
			}
		});
	}
});

describe('nothing new is made inside the trash', () => {
	const TRASHED_SCENE = 'That scene is in the trash. Restore it to add a note to it.';

	it("the home page's new story refuses a trashed universe", async () => {
		await db
			.update(universes)
			.set({ deletedAt: new Date() })
			.where(eq(universes.id, s.universeA.id));
		const form = new FormData();
		form.set('universeId', s.universeA.id);
		form.set('title', 'Late');
		const before = await snapshot();
		const result = await homePage.actions.createStory(event(A, { form }) as never);
		expect(result).toMatchObject({ status: 404 });
		expect(await snapshot()).toEqual(before);
	});

	it('a new story note refuses a trashed story on both paths', async () => {
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, s.storyA.id));
		await expectRefused(
			notesRoute.POST,
			event(A, { body: { storyId: s.storyA.id, bodyMd: 'Jot' } })
		);
		const before = await snapshot();
		const status = await Promise.resolve()
			.then(() =>
				storyNotesPage.actions.createNote(event(A, { params: { id: s.storyA.id } }) as never)
			)
			.then(
				() => 0,
				(err: unknown) => (isHttpError(err) ? err.status : 0)
			);
		expect(status).toBe(404);
		expect(await snapshot()).toEqual(before);
	});

	it('a new note from QuickNote is made with its text in one step', async () => {
		const response = await notesRoute.POST(
			event(A, { body: { storyId: s.storyA.id, title: ' Jot ', bodyMd: 'Kept text.' } }) as never
		);
		expect(response.status).toBe(200);
		const { id } = await response.json();
		const [note] = await db.select().from(notes).where(eq(notes.id, id));
		expect(note).toMatchObject({ title: 'Jot', bodyMd: 'Kept text.', storyId: s.storyA.id });
		const history = await db.select().from(revisions).where(eq(revisions.entityId, id));
		expect(history.map((row) => row.bodyMd)).toEqual(['Kept text.']);
	});

	it('a new note refuses a trashed scene on both paths', async () => {
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, s.sceneA2.id));
		await expectRefused(
			notesRoute.POST,
			event(A, { body: { storyId: s.storyA.id, sceneId: s.sceneA2.id, bodyMd: 'Jot' } }),
			409
		);
		const form = new FormData();
		form.set('sceneId', s.sceneA2.id);
		const before = await snapshot();
		const result = await storyPage.actions.newSceneNote(
			event(A, { params: { id: s.storyA.id }, form }) as never
		);
		expect(result).toMatchObject({ status: 409, data: { message: TRASHED_SCENE } });
		expect(await snapshot()).toEqual(before);
	});
});
