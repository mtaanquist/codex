import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Readable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { strFromU8, unzipSync } from 'fflate';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	assets,
	characters,
	entityGalleryImages,
	places,
	universes,
	users
} from '../../src/lib/server/db/schema';
import {
	addGalleryImage,
	galleryOf,
	listGallery,
	MAX_GALLERY_IMAGES,
	removeGalleryImage,
	reorderGallery,
	updateGalleryImage
} from '../../src/lib/server/entity-gallery';
import type { AssetConfig, CheckableStore } from '../../src/lib/server/assets';
import type { Database } from '../../src/lib/server/auth';
import {
	dispatchToolCall,
	GALLERY_DESCRIPTION_CLIP,
	type ToolContext
} from '../../src/lib/server/llm/tools/dispatch';
import { scanAssetUse, tablesWithoutMarkTrigger } from '../../src/lib/server/unused-assets';
import { purgeUniverse, trashUniverse } from '../../src/lib/server/universe-lifecycle';
import { purgeAccount } from '../../src/lib/server/account-deletion';
import {
	bucketAssetLoader,
	buildUniverseExport,
	galleryMarkdown
} from '../../src/lib/server/export';
import { zipBytes } from '../../src/lib/server/zip-stream';
import {
	complete,
	completeDetailed,
	MAX_IMAGE_BYTES_PER_TURN
} from '../../src/lib/server/llm/gateway';
import { resolveLlmConfig } from '../../src/lib/server/llm/config';
import { setUseProfile } from '../../src/lib/server/connection-profiles';
import type {
	ChatMessage,
	Provider,
	ProviderToolCall
} from '../../src/lib/server/llm/providers/types';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { saveModelContext, saveAccountLlmConfig } from './llm-seed';

process.env.APP_SECRET = process.env.APP_SECRET || 'entity-gallery-test-secret';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let strangerId: string;
let universeId: string;
let otherUniverseId: string;
let characterId: string;
let placeId: string;
let strangerCharacterId: string;
let strangerUniverseId: string;

const config: AssetConfig = {
	endpoint: undefined,
	region: 'auto',
	bucket: 'test',
	prefix: 'codex-assets',
	accessKeyId: 'id',
	secretAccessKey: 'secret'
};

function memoryStore() {
	const objects = new Map<string, Buffer>();
	const store: CheckableStore = {
		async put(key, body) {
			objects.set(key, body as Buffer);
		},
		async upload(key, body) {
			const parts: Buffer[] = [];
			for await (const chunk of body) parts.push(Buffer.from(chunk));
			objects.set(key, Buffer.concat(parts));
		},
		async get(key) {
			const body = objects.get(key);
			if (!body) throw new Error(`missing: ${key}`);
			return Readable.from(body);
		},
		async has(key) {
			return objects.has(key);
		},
		async remove(key) {
			objects.delete(key);
		}
	};
	return { store, objects };
}

// A PNG header the size reader can parse; the pixel data is never decoded.
function png(width: number, height: number) {
	const size = Buffer.alloc(8);
	size.writeUInt32BE(width, 0);
	size.writeUInt32BE(height, 4);
	return Buffer.concat([
		Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
		size,
		Buffer.from('pixels')
	]);
}
const PNG = png(640, 480);
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypavif'), Buffer.alloc(8)]);

let store: CheckableStore;

async function add(
	entityId = characterId,
	extra: { caption?: string; descriptionMd?: string; bytes?: Buffer; userId?: string } = {}
) {
	return addGalleryImage(db, store, config, extra.userId ?? ownerId, entityId, {
		filename: 'a.png',
		contentType: 'image/png',
		bytes: extra.bytes ?? PNG,
		caption: extra.caption,
		descriptionMd: extra.descriptionMd
	});
}

async function addOk(entityId = characterId, extra: Parameters<typeof add>[1] = {}) {
	const result = await add(entityId, extra);
	if (!result.ok) throw new Error(result.reason);
	return result.id;
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	store = memoryStore().store;
	await pool.query(
		'truncate table entity_gallery_images, assets, characters, places, universes, users cascade'
	);
	const insertUser = async (email: string) =>
		(
			await db
				.insert(users)
				.values({ email, displayName: 'A', passwordHash: 'x', role: 'user' })
				.returning()
		)[0].id;
	ownerId = await insertUser('gallery@example.com');
	strangerId = await insertUser('gallery2@example.com');
	const newUniverse = async (owner: string, name: string) =>
		(await db.insert(universes).values({ ownerId: owner, name }).returning())[0].id;
	universeId = await newUniverse(ownerId, 'U');
	otherUniverseId = await newUniverse(ownerId, 'Other');
	strangerUniverseId = await newUniverse(strangerId, 'Theirs');
	characterId = (
		await db.insert(characters).values({ universeId, ownerId, name: 'Aria' }).returning()
	)[0].id;
	placeId = (
		await db.insert(places).values({ universeId, ownerId, name: 'Harbour' }).returning()
	)[0].id;
	strangerCharacterId = (
		await db
			.insert(characters)
			.values({ universeId: strangerUniverseId, ownerId: strangerId, name: 'Bram' })
			.returning()
	)[0].id;
});

afterAll(async () => {
	await pool.end();
});

describe('the gallery', () => {
	it('adds, captions, orders and removes images', async () => {
		const first = await addOk(characterId, { caption: 'Front', descriptionMd: 'Red coat.' });
		const second = await addOk();
		expect((await listGallery(db, ownerId, characterId))!.map((image) => image.id)).toEqual([
			first,
			second
		]);
		const [row] = await db.select().from(assets).where(eq(assets.id, first));
		expect(row).toMatchObject({ kind: 'gallery', universeId, ownerId, contentType: 'image/png' });

		expect(
			await updateGalleryImage(db, ownerId, characterId, second, {
				caption: ' Back ',
				descriptionMd: 'The scar.'
			})
		).toEqual({ ok: true });
		expect(await reorderGallery(db, ownerId, characterId, [second, first])).toEqual({ ok: true });
		expect(await listGallery(db, ownerId, characterId)).toMatchObject([
			{ id: second, caption: 'Back', descriptionMd: 'The scar.' },
			{ id: first, caption: 'Front', descriptionMd: 'Red coat.' }
		]);

		// The plan pages load the same list with the page.
		expect(await galleryOf(db, characterId)).toEqual(await listGallery(db, ownerId, characterId));
		expect(await galleryOf(db, strangerCharacterId)).toEqual([]);

		// An order that leaves an image out is refused whole.
		expect((await reorderGallery(db, ownerId, characterId, [first])).ok).toBe(false);

		expect(await removeGalleryImage(db, ownerId, characterId, first)).toEqual({ ok: true });
		expect((await listGallery(db, ownerId, characterId))!.map((image) => image.id)).toEqual([
			second
		]);
		// The image stays for the unused image sweep.
		expect(await db.select().from(assets).where(eq(assets.id, first))).toHaveLength(1);
	});

	it('counts each image against the storage used', async () => {
		await addOk();
		const [owner] = await db.select().from(users).where(eq(users.id, ownerId));
		expect(owner.storageUsedBytes).toBe(PNG.length);
	});

	it('refuses a file that is not an image, whatever its stated type', async () => {
		const result = await add(characterId, { bytes: Buffer.from('<html>not an image</html>') });
		expect(result).toMatchObject({ ok: false, code: 'invalid' });
		expect(await db.select().from(entityGalleryImages)).toHaveLength(0);
	});

	it('holds at most the hard limit of images', async () => {
		const [existing] = await db
			.insert(assets)
			.values({
				ownerId,
				universeId,
				kind: 'gallery',
				filename: 'x.png',
				contentType: 'image/png',
				byteSize: 1,
				storageKey: 'k'
			})
			.returning();
		// Rows only, so the test does not upload fifty files.
		await pool.query(
			`insert into assets (owner_id, universe_id, kind, filename, content_type, byte_size, storage_key)
			 select $1, $2, 'gallery', 'x.png', 'image/png', 1, 'k' || g from generate_series(2, $3) g`,
			[ownerId, universeId, MAX_GALLERY_IMAGES]
		);
		const ids = (await db.select({ id: assets.id }).from(assets)).map((row) => row.id);
		expect(ids).toContain(existing.id);
		await db.insert(entityGalleryImages).values(
			ids.map((assetId, position) => ({
				assetId,
				ownerId,
				universeId,
				entityType: 'character' as const,
				entityId: characterId,
				position
			}))
		);
		expect(await add()).toMatchObject({ ok: false, code: 'over_limit' });
		// Another entry still has room.
		expect((await add(placeId)).ok).toBe(true);
	});

	it('lets only one of several uploads at the same time take the last slot', async () => {
		await pool.query(
			`insert into assets (owner_id, universe_id, kind, filename, content_type, byte_size, storage_key)
			 select $1, $2, 'gallery', 'x.png', 'image/png', 1, 'k' || g from generate_series(1, $3) g`,
			[ownerId, universeId, MAX_GALLERY_IMAGES - 1]
		);
		const ids = (await db.select({ id: assets.id }).from(assets)).map((row) => row.id);
		await db.insert(entityGalleryImages).values(
			ids.map((assetId, position) => ({
				assetId,
				ownerId,
				universeId,
				entityType: 'character' as const,
				entityId: characterId,
				position
			}))
		);
		const results = await Promise.all(Array.from({ length: 5 }, () => add()));
		expect(results.filter((result) => result.ok)).toHaveLength(1);
		expect(results.filter((result) => !result.ok)).toHaveLength(4);
		for (const result of results.filter((result) => !result.ok)) {
			expect(result).toMatchObject({ code: 'over_limit' });
		}
		const [{ count }] = (
			await pool.query(
				'select count(*)::int as count from entity_gallery_images where entity_id = $1',
				[characterId]
			)
		).rows;
		expect(count).toBe(MAX_GALLERY_IMAGES);
	});

	it("does nothing to another writer's entry or image", async () => {
		const mine = await addOk();
		expect(await listGallery(db, strangerId, characterId)).toBeNull();
		expect((await add(characterId, { userId: strangerId })).ok).toBe(false);
		expect((await updateGalleryImage(db, strangerId, characterId, mine, { caption: 'x' })).ok).toBe(
			false
		);
		expect((await removeGalleryImage(db, strangerId, characterId, mine)).ok).toBe(false);
		expect((await reorderGallery(db, strangerId, characterId, [mine])).ok).toBe(false);
		// Nor can an image be addressed through another entry.
		expect((await removeGalleryImage(db, ownerId, placeId, mine)).ok).toBe(false);
		expect(await listGallery(db, ownerId, characterId)).toHaveLength(1);
	});
});

describe('the images a gallery holds', () => {
	it('are in use for the unused image sweep until taken out', async () => {
		expect(await tablesWithoutMarkTrigger(db)).toEqual([]);
		const id = await addOk();
		expect((await scanAssetUse(db)).unused.map((row) => row.id)).not.toContain(id);
		await removeGalleryImage(db, ownerId, characterId, id);
		expect((await scanAssetUse(db)).unused.map((row) => row.id)).toContain(id);
	});

	it('go with the universe purge, leaving the images to the sweep', async () => {
		const id = await addOk();
		await trashUniverse(db, ownerId, universeId);
		expect(await purgeUniverse(db, universeId)).toBe(true);
		expect(await db.select().from(entityGalleryImages)).toHaveLength(0);
		const [row] = await db.select().from(assets).where(eq(assets.id, id));
		expect(row.universeId).toBeNull();
		expect(row.unreferencedSince).not.toBeNull();
	});

	it('do not stop an account from being deleted', async () => {
		await addOk();
		await purgeAccount(db, ownerId, store);
		expect(await db.select().from(users).where(eq(users.id, ownerId))).toHaveLength(0);
		expect(await db.select().from(entityGalleryImages)).toHaveLength(0);
		expect(await db.select().from(assets).where(eq(assets.ownerId, ownerId))).toHaveLength(0);
	});
});

describe('the gallery tools', () => {
	const ctx = (more: Partial<ToolContext> = {}): ToolContext => ({
		db,
		userId: ownerId,
		universeId,
		assetStore: store,
		...more
	});
	const call = (context: ToolContext, name: string, args: Record<string, unknown>) =>
		dispatchToolCall(context, { id: 'c', name, arguments: JSON.stringify(args) });
	const external: ToolContext['external'] = {
		sceneBodyCap: 1000,
		client: { id: 'client', name: 'App', host: 'app.example' },
		maxNotesPerScene: 5,
		origin: 'https://codex.example'
	};

	it('get_entity lists the gallery with captions and descriptions', async () => {
		const id = await addOk(characterId, { caption: 'Armour', descriptionMd: 'Dented plate.' });
		const outcome = await call(ctx(), 'get_entity', { entityId: characterId });
		expect(JSON.parse(outcome.result).gallery).toEqual([
			{ id, caption: 'Armour', description: 'Dented plate.' }
		]);
	});

	it('get_entity clips a long description, leaves it whole in get_entity_image, and puts the arc first', async () => {
		const long = 'Plate. '.repeat(500).trim();
		const id = await addOk(characterId, { caption: 'Armour', descriptionMd: long });
		const outcome = await call(ctx(), 'get_entity', { entityId: characterId });
		const [entry] = JSON.parse(outcome.result).gallery;
		expect(entry.description.length).toBeLessThanOrEqual(GALLERY_DESCRIPTION_CLIP + 3);
		expect(entry.description.endsWith('...')).toBe(true);
		expect(long.startsWith(entry.description.slice(0, -3))).toBe(true);
		// An outside app's result is cut at a length limit, so the arc must come
		// before the gallery.
		expect(outcome.result.indexOf('"arc"')).toBeGreaterThan(-1);
		expect(outcome.result.indexOf('"arc"')).toBeLessThan(outcome.result.indexOf('"gallery"'));
		const image = await call(ctx(), 'get_entity_image', { imageId: id });
		expect(JSON.parse(image.result).description).toBe(long);
	});

	it('get_entity_image attaches the image only for a model that can view it', async () => {
		const id = await addOk(characterId, { caption: 'Armour', descriptionMd: 'Dented plate.' });
		const blind = await call(ctx(), 'get_entity_image', { imageId: id });
		expect(blind.image).toBeUndefined();
		const text = JSON.parse(blind.result);
		expect(text).toMatchObject({
			id,
			entity: { id: characterId, kind: 'character', name: 'Aria' },
			caption: 'Armour',
			description: 'Dented plate.'
		});
		expect(text.image).toMatch(/^not attached: This model is not set to view images/);

		const seeing = await call(ctx({ vision: true }), 'get_entity_image', { imageId: id });
		expect(seeing.image).toEqual({
			mediaType: 'image/png',
			data: PNG.toString('base64'),
			width: 640,
			height: 480
		});
		expect(JSON.parse(seeing.result).image).toBe('attached');

		// An outside app always gets the image.
		const app = await call(ctx({ external }), 'get_entity_image', { imageId: id });
		expect(app.image?.data).toBe(PNG.toString('base64'));
	});

	it('get_entity_image holds back a format the endpoints do not take', async () => {
		const id = await addOk(characterId, { bytes: AVIF });
		const outcome = await call(ctx({ vision: true }), 'get_entity_image', { imageId: id });
		expect(outcome.image).toBeUndefined();
		expect(JSON.parse(outcome.result).image).toMatch(/format that cannot be sent/);
	});

	it('get_entity_image holds back an image too large for the endpoints', async () => {
		const id = await addOk(characterId, { bytes: png(9000, 100) });
		const outcome = await call(ctx({ vision: true }), 'get_entity_image', { imageId: id });
		expect(outcome.image).toBeUndefined();
		expect(JSON.parse(outcome.result).image).toMatch(/^not attached: .*too large/);
	});

	it('get_entity_image holds back an image whose size cannot be read', async () => {
		const id = await addOk(characterId, { bytes: Buffer.from('89504e470d0a1a0a', 'hex') });
		const outcome = await call(ctx({ vision: true }), 'get_entity_image', { imageId: id });
		expect(outcome.image).toBeUndefined();
		expect(JSON.parse(outcome.result).image).toMatch(/^not attached: /);
	});

	it("get_entity_image reaches only the writer's own images in this universe", async () => {
		const mine = await addOk();
		const theirs = await addOk(strangerCharacterId, { userId: strangerId });
		const missing = { result: 'No image with that id.', staged: false };
		expect(await call(ctx({ vision: true }), 'get_entity_image', { imageId: theirs })).toEqual(
			missing
		);
		expect(
			await call(ctx({ vision: true, universeId: otherUniverseId }), 'get_entity_image', {
				imageId: mine
			})
		).toEqual(missing);
		expect(
			await call(
				ctx({ external, userId: strangerId, universeId: strangerUniverseId }),
				'get_entity_image',
				{
					imageId: mine
				}
			)
		).toEqual(missing);
		// A trashed universe reads as missing too.
		await trashUniverse(db, ownerId, universeId);
		expect(await call(ctx({ vision: true }), 'get_entity_image', { imageId: mine })).toEqual(
			missing
		);
	});

	it("search_entity_images finds captions and descriptions in the writer's universe only", async () => {
		const armour = await addOk(characterId, { caption: 'Armour', descriptionMd: 'Dented plate.' });
		const map = await addOk(placeId, { caption: 'Map', descriptionMd: 'The harbour walls.' });
		await addOk(strangerCharacterId, { userId: strangerId, caption: 'Armour too' });
		const otherPlace = (
			await db
				.insert(places)
				.values({ universeId: otherUniverseId, ownerId, name: 'Elsewhere' })
				.returning()
		)[0].id;
		await addOk(otherPlace, { caption: 'Armour elsewhere' });

		const found = async (query: string, more: Partial<ToolContext> = {}) =>
			JSON.parse((await call(ctx(more), 'search_entity_images', { query })).result) as {
				imageId: string;
			}[];
		expect(await found('armour')).toEqual([
			{
				imageId: armour,
				entity: { id: characterId, kind: 'character', name: 'Aria' },
				caption: 'Armour',
				description: 'Dented plate.'
			}
		]);
		expect((await found('WALLS')).map((row) => row.imageId)).toEqual([map]);
		// The entity's name finds its images too.
		expect((await found('harbour')).map((row) => row.imageId)).toEqual([map]);
		// The stranger, searching their own universe, sees only their own.
		const theirs = await found('armour', { userId: strangerId, universeId: strangerUniverseId });
		expect(theirs.map((row) => row.imageId)).not.toContain(armour);
		expect(theirs).toHaveLength(1);
		// And naming another writer's universe finds nothing.
		expect(await found('armour', { userId: strangerId, universeId })).toEqual([]);
	});
});

describe('the Assistant and the vision setting', () => {
	async function configure(vision: boolean, provider: 'custom' | 'anthropic' = 'custom') {
		const saved = await saveAccountLlmConfig(db, ownerId, {
			enabled: true,
			provider,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 8,
			modelVision: vision ? { 'chat-model': true } : {}
		});
		expect(saved.ok).toBe(true);
	}

	async function run(
		imageIds: string | string[],
		refusal?: string
	): Promise<{
		tool: ChatMessage | undefined;
		tools: ChatMessage[];
		calls: number;
		refused: number;
		largest: number;
	}> {
		const seen: ChatMessage[][] = [];
		let calls = 0;
		let refused = 0;
		// The most base64 image data any one request carried.
		let largest = 0;
		const ids = Array.isArray(imageIds) ? imageIds : [imageIds];
		const turns: { content: string; toolCalls?: ProviderToolCall[] }[] = [
			{
				content: '',
				toolCalls: ids.map((imageId, i) => ({
					id: `c${i + 1}`,
					name: 'get_entity_image',
					arguments: JSON.stringify({ imageId })
				}))
			},
			{ content: 'She wears red.' }
		];
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				calls += 1;
				if (refusal && req.messages.some((message) => message.images?.length)) {
					refused += 1;
					throw new Error(refusal);
				}
				const bytes = req.messages
					.flatMap((message) => message.images ?? [])
					.reduce((sum, image) => sum + image.data.length, 0);
				largest = Math.max(largest, bytes);
				seen.push(req.messages);
				const turn = turns.shift() ?? { content: '' };
				return { content: turn.content, toolCalls: turn.toolCalls ?? [] };
			},
			async listModels() {
				return [];
			}
		};
		await complete(
			db,
			{
				userId: ownerId,
				universeId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'what does Aria wear?' }]
			},
			{
				provider,
				http: async () => {
					throw new Error('no transport');
				},
				assetStore: store
			}
		);
		const tools = (seen[1] ?? []).filter((message) => message.role === 'tool');
		return { tool: tools[0], tools, calls, refused, largest };
	}

	it('sends the image to a model marked as able to read images', async () => {
		await configure(true);
		const id = await addOk(characterId, { caption: 'Red coat' });
		const { tool } = await run(id);
		expect(tool?.images).toEqual([
			{ mediaType: 'image/png', data: PNG.toString('base64'), width: 640, height: 480 }
		]);
	});

	it('reads the mark from the connection in use (#2415)', async () => {
		await configure(true);
		const marked = (await resolveLlmConfig(db, ownerId)).config.profileId!;
		// Another connection serving the same model id, with no mark there.
		const other = await saveAccountLlmConfig(db, ownerId, {
			endpoint: 'https://other.example.com/v1',
			models: { chat: 'chat-model' }
		});
		expect(other.ok).toBe(true);
		const id = await addOk(characterId, { caption: 'Red coat' });
		expect((await run(id)).tool?.images).toBeUndefined();

		await setUseProfile(db, ownerId, 'assistant', marked);
		expect((await run(id)).tool?.images).toHaveLength(1);
	});

	it('sends the caption and description alone to any other model', async () => {
		await configure(false);
		const id = await addOk(characterId, { caption: 'Red coat', descriptionMd: 'Long, wool.' });
		const { tool } = await run(id);
		expect(tool?.images).toBeUndefined();
		expect(tool?.content).toContain('Red coat');
		expect(tool?.content).toContain('Long, wool.');
	});

	it('asks once more without the image when the endpoint turns it down', async () => {
		await configure(true);
		const id = await addOk(characterId, { caption: 'Red coat' });
		const { tool, calls, refused } = await run(
			id,
			'Endpoint returned 400: user message after tool message'
		);
		expect(refused).toBe(1);
		expect(calls).toBe(3);
		expect(tool?.images).toBeUndefined();
		expect(tool?.content).toContain('Red coat');
		expect(tool?.content).toContain('did not accept the image');
	});

	it('asks once more without the images when any endpoint finds the request too large', async () => {
		for (const provider of ['custom', 'anthropic'] as const) {
			await configure(true, provider);
			const id = await addOk(characterId, { caption: 'Red coat' });
			const { tool, calls, refused } = await run(id, 'Endpoint returned 413: request too large');
			expect(refused).toBe(1);
			expect(calls).toBe(3);
			expect(tool?.images).toBeUndefined();
			expect(tool?.content).toContain('did not accept the image');
		}
	});

	it('asks Claude once more without the image when it cannot process the image', async () => {
		await configure(true, 'anthropic');
		const id = await addOk(characterId, { caption: 'Red coat' });
		const { tool, calls, refused } = await run(
			id,
			'Endpoint returned 400: {"type":"error","error":{"type":"invalid_request_error","message":"Could not process image"}}'
		);
		expect(refused).toBe(1);
		expect(calls).toBe(3);
		expect(tool?.images).toBeUndefined();
		expect(tool?.content).toContain('did not accept the image');
	});

	it('asks Claude once more without the image when the image is too large', async () => {
		await configure(true, 'anthropic');
		const id = await addOk(characterId, { caption: 'Red coat' });
		const { refused, calls } = await run(
			id,
			'Endpoint returned 400: messages.1.content.0.image.source.base64: image exceeds 5 MB maximum'
		);
		expect(refused).toBe(1);
		expect(calls).toBe(3);
	});

	it('fails the turn on a Claude 400 that is not about an image', async () => {
		await configure(true, 'anthropic');
		const id = await addOk(characterId, { caption: 'Red coat' });
		await expect(run(id, 'Endpoint returned 400: max_tokens is too large')).rejects.toThrow(
			'max_tokens'
		);
		// A request error that only lists image among the accepted content types.
		await expect(
			run(
				id,
				"Endpoint returned 400: messages.2.content.0.type: Input tag 'foo' found using 'type' does not match any of the expected tags: 'text', 'image', 'tool_use', 'tool_result', 'document'"
			)
		).rejects.toThrow('expected tags');
	});

	it('stops counting refused images towards the context window', async () => {
		await configure(true);
		// About 8,300 tokens of image on the custom provider: the window has room
		// for it, but not for it and the long second round together.
		await saveModelContext(db, ownerId, { 'chat-model': 16_000 });
		const id = await addOk(characterId, { caption: 'Red coat', bytes: png(2500, 2500) });
		const choices: (string | undefined)[] = [];
		let round = 0;
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				if (req.messages.some((message) => message.images?.length)) {
					throw new Error('Endpoint returned 400: user message after tool message');
				}
				choices.push(req.toolChoice);
				round += 1;
				if (round === 1) {
					return {
						content: '',
						toolCalls: [
							{ id: 'c1', name: 'get_entity_image', arguments: JSON.stringify({ imageId: id }) }
						]
					};
				}
				if (round === 2) {
					// Long enough that the image, had it stayed counted, would
					// tip the next round over the window.
					return {
						content: 'x'.repeat(24_000),
						toolCalls: [
							{ id: 'c2', name: 'get_entity', arguments: JSON.stringify({ entityId: characterId }) }
						]
					};
				}
				return { content: 'She wears red.', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		const content = await complete(
			db,
			{
				userId: ownerId,
				universeId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'what does Aria wear?' }]
			},
			{
				provider,
				http: async () => {
					throw new Error('no transport');
				},
				assetStore: store
			}
		);
		expect(content).toBe('She wears red.');
		// The round after the retry still offers the tools: no context stop.
		expect(choices).toEqual([undefined, undefined, undefined]);
	});

	it('goes on with the tools when only the refused image tipped the round over the window', async () => {
		await configure(true);
		// The image fits nowhere in this window, the rest of the turn easily.
		await saveModelContext(db, ownerId, { 'chat-model': 12_000 });
		const id = await addOk(characterId, { caption: 'Red coat', bytes: png(2500, 2500) });
		const seen: { choice: string | undefined; nudged: boolean }[] = [];
		let round = 0;
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				if (req.messages.some((message) => message.images?.length)) {
					throw new Error('Endpoint returned 400: user message after tool message');
				}
				seen.push({
					choice: req.toolChoice,
					nudged: req.messages.some((m) => m.content.includes('context window is nearly full'))
				});
				round += 1;
				return round === 1
					? {
							content: '',
							toolCalls: [
								{ id: 'c1', name: 'get_entity_image', arguments: JSON.stringify({ imageId: id }) }
							]
						}
					: { content: 'She wears red.', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		const result = await completeDetailed(
			db,
			{
				userId: ownerId,
				universeId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'what does Aria wear?' }]
			},
			{
				provider,
				http: async () => {
					throw new Error('no transport');
				},
				assetStore: store
			}
		);
		expect(result.content).toBe('She wears red.');
		expect(result.stopped).toBeUndefined();
		expect(seen).toEqual([
			{ choice: undefined, nudged: false },
			{ choice: undefined, nudged: false }
		]);
	});

	it('stops attaching images once the turn holds as much image data as one request can carry', async () => {
		await configure(true);
		// Each just under the largest image a tool attaches, so about 4.9 MB once
		// encoded: four fit in the turn's budget and the fifth does not.
		const big = Buffer.concat([png(640, 480), Buffer.alloc(3_700_000)]);
		const ids: string[] = [];
		for (let i = 0; i < 5; i++) ids.push(await addOk(characterId, { bytes: big }));
		const { tools, largest } = await run(ids);
		expect(tools.map((message) => message.images?.length ?? 0)).toEqual([1, 1, 1, 1, 0]);
		expect(tools[4].content).toContain('as much as one request can carry');
		expect(largest).toBeLessThanOrEqual(MAX_IMAGE_BYTES_PER_TURN);
	});
});

describe('the export', () => {
	it('bundles gallery images and lists them in the entry', async () => {
		const id = await addOk(characterId, { caption: 'Armour', descriptionMd: 'Dented plate.' });
		const [universe] = await db.select().from(universes).where(eq(universes.id, universeId));
		const archive = await buildUniverseExport(db, universe, bucketAssetLoader(db, ownerId, store));
		const files = unzipSync(await zipBytes(archive.entries));
		const entry = Object.keys(files).find((name) => name.endsWith('aria.md'))!;
		const text = strFromU8(files[entry]);
		expect(text).toContain('## Gallery');
		expect(text).toContain(`![Armour](../assets/${id}.png)`);
		expect(text).toContain('Dented plate.');
		expect(Buffer.from(files[`assets/${id}.png`]).equals(PNG)).toBe(true);
	});

	it('escapes emphasis characters in the caption line', () => {
		const text = galleryMarkdown([{ id: 'x', caption: 'a *bold* _move_', descriptionMd: '' }]);
		expect(text).toContain('*a \\*bold\\* \\_move\\_*');
	});

	it('escapes a backslash in the alt text, so the link still closes', () => {
		const text = galleryMarkdown([{ id: 'x', caption: 'Sword \\', descriptionMd: '' }]);
		expect(text).toContain('![Sword \\\\](/assets/x)');
	});
});
