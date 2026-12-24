import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { exportArtifacts, publications, userExports } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

// The two download routes: /exports/<id>, a writer's own export, and
// /artifacts/<id>, an edition's file. Who gets the file, and who gets a 404.

vi.mock('#lib/server/db', () => import('./mock-db'));
// The bucket, in memory: every key holds the same bytes.
vi.mock('#lib/server/assets', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../src/lib/server/assets')>()),
	effectiveAssetConfig: async () => ({ region: 'auto', bucket: 'test', prefix: '' }),
	s3AssetStore: () => ({ get: async () => Readable.from([Buffer.from('ZIPBYTES')]) })
}));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { publishStory } = await import('#lib/server/publish');
const exportsRoute = await import('../../src/routes/exports/[id=uuid]/+server');
const artifactsRoute = await import('../../src/routes/artifacts/[id=uuid]/+server');

let ownerId: string;
let otherId: string;

// The body when the file is served, the status when it is refused.
async function download(route: { GET: unknown }, id: string, userId: string | null) {
	try {
		const event = { params: { id }, locals: { user: userId && { id: userId } } };
		return await (await (route.GET as (event: unknown) => Promise<Response>)(event)).text();
	} catch (thrown) {
		const status = (thrown as { status?: number }).status;
		if (typeof status !== 'number') throw thrown;
		return status;
	}
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table export_artifacts, publications, user_exports, scenes, stories, universes, users cascade'
	);
	ownerId = (await seedUser(db, { handle: 'inkwright', publicArchiveEnabled: true })).id;
	otherId = (await seedUser(db)).id;
});

afterAll(async () => {
	await pool.end();
});

it('serves a finished export to its owner only, until it expires', async () => {
	const [row] = await db
		.insert(userExports)
		.values({
			ownerId,
			scope: 'account',
			format: 'zip',
			status: 'ready',
			storageKey: 'exports/one.zip',
			expiresAt: new Date(Date.now() + 60_000)
		})
		.returning();
	expect(await download(exportsRoute, row.id, ownerId)).toBe('ZIPBYTES');
	expect(await download(exportsRoute, row.id, otherId)).toBe(404);
	expect(await download(exportsRoute, row.id, null)).toBe(404);
	await db.update(userExports).set({ expiresAt: new Date(Date.now() - 1000) });
	expect(await download(exportsRoute, row.id, ownerId)).toBe(404);
});

describe('an edition file', () => {
	it('goes to readers only while downloads are on and the edition stands', async () => {
		const story = await seedStory(db, ownerId, { visibility: 'public' });
		await seedScene(db, story.id, { bodyMd: 'The gate opened.' });
		const edition = await publishStory(db, ownerId, story.id);
		if (!edition.ok) throw new Error(edition.reason);
		const [{ id }] = await db
			.insert(exportArtifacts)
			.values({
				publicationId: edition.publicationId,
				format: 'epub',
				storageKey: 'editions/one.epub',
				filename: 'one.epub',
				contentType: 'application/epub+zip',
				byteSize: 8
			})
			.returning();
		const change = (values: Partial<typeof publications.$inferInsert>) =>
			db.update(publications).set(values).where(eq(publications.id, edition.publicationId));

		expect(await download(artifactsRoute, id, ownerId)).toBe('ZIPBYTES');
		expect(await download(artifactsRoute, id, otherId)).toBe(404);
		await change({ downloadsPublic: true });
		expect(await download(artifactsRoute, id, otherId)).toBe('ZIPBYTES');
		expect(await download(artifactsRoute, id, null)).toBe('ZIPBYTES');
		await change({ removedAt: new Date() });
		expect(await download(artifactsRoute, id, null)).toBe(404);
	});
});
