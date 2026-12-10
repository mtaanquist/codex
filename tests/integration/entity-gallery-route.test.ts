import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import {
	assets,
	characters,
	entityGalleryImages,
	universes,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// The gallery image endpoint against the test database: a caption save older
// than one already landed for the same image is refused, so the page-hide
// resend and the regular save cannot leave the older text behind.

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const route =
	await import('../../src/routes/api/entities/[id=uuid]/gallery/[imageId=uuid]/+server');

let ownerId: string;
let characterId: string;
let imageId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

afterAll(async () => {
	await pool.end();
});

beforeEach(async () => {
	await pool.query(
		'truncate table entity_gallery_images, assets, characters, universes, users cascade'
	);
	const [owner] = await db
		.insert(users)
		.values({ email: 'gr@example.com', displayName: 'G', passwordHash: 'x', role: 'user' })
		.returning();
	ownerId = owner.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	const [character] = await db
		.insert(characters)
		.values({ universeId: universe.id, ownerId, name: 'Aria' })
		.returning();
	characterId = character.id;
	const [asset] = await db
		.insert(assets)
		.values({
			ownerId,
			universeId: universe.id,
			kind: 'gallery',
			filename: 'a.png',
			contentType: 'image/png',
			byteSize: 10,
			storageKey: `gallery/${crypto.randomUUID()}`
		})
		.returning();
	imageId = asset.id;
	await db.insert(entityGalleryImages).values({
		assetId: imageId,
		ownerId,
		universeId: universe.id,
		entityType: 'character',
		entityId: characterId,
		position: 0
	});
});

function patch(body: Record<string, unknown>) {
	const event = {
		params: { id: characterId, imageId },
		request: new Request('http://localhost/api', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		}),
		locals: { user: { id: ownerId } }
	};
	return route.PATCH(event as unknown as Parameters<typeof route.PATCH>[0]);
}

const caption = async () =>
	(
		await db
			.select({ caption: entityGalleryImages.caption })
			.from(entityGalleryImages)
			.where(eq(entityGalleryImages.assetId, imageId))
	)[0].caption;

describe('saving a gallery caption', () => {
	it('refuses a save older than one that already landed', async () => {
		const source = 'gallery-saver-1';
		const newer = await patch({ caption: 'New', order: { source, seq: 2 } });
		expect(newer.status).toBe(200);
		const older = await patch({ caption: 'Old', order: { source, seq: 1 } });
		expect(older.status).toBe(409);
		expect(await caption()).toBe('New');
	});

	it('takes saves in order, from another saver, and with no order', async () => {
		expect((await patch({ caption: 'One', order: { source: 'saver-aaa', seq: 1 } })).status).toBe(
			200
		);
		expect((await patch({ caption: 'Two', order: { source: 'saver-aaa', seq: 2 } })).status).toBe(
			200
		);
		// Another copy of the page numbers its saves from the start.
		expect((await patch({ caption: 'Three', order: { source: 'saver-bbb', seq: 1 } })).status).toBe(
			200
		);
		expect((await patch({ caption: 'Four' })).status).toBe(200);
		expect(await caption()).toBe('Four');
	});

	it('refuses a malformed order', async () => {
		await expect(patch({ caption: 'X', order: { source: '!', seq: 1 } })).rejects.toMatchObject({
			status: 400
		});
	});
});
