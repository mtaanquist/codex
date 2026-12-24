import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { strFromU8, unzipSync } from 'fflate';
import { Readable } from 'node:stream';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	assets,
	chapters,
	characters,
	characterStoryNotes,
	notes,
	scenes,
	stories,
	universes
} from '../../src/lib/server/db/schema';
import {
	bucketAssetLoader,
	inMemoryAsset,
	buildStoryZip,
	gatherStory,
	type ExportStory
} from '../../src/lib/server/export';
import { buildEpub } from '../../src/lib/server/epub';
import type { CheckableStore } from '../../src/lib/server/assets';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { zipBytes } from '../../src/lib/server/zip-stream';
import { seedUser } from './seed';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let story: ExportStory & { coverAssetId: string | null };

const ASSET_ID = '0b154c2d-13ef-4f3c-9a85-2f1c0a9d8e11';
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

const loader = async (ids: string[]) =>
	ids
		.filter((id) => id === ASSET_ID)
		.map((id) => inMemoryAsset(id, 'image/png', new Uint8Array(PNG)));

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table scenes, chapters, stories, universes, users cascade');

	const owner = await seedUser(db, { email: 'exp@example.com', displayName: 'E' });
	ownerId = owner.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: owner.id, name: 'U' })
		.returning();
	const [storyRow] = await db
		.insert(stories)
		.values({
			universeId: universe.id,
			ownerId: owner.id,
			title: 'Book of Ash',
			author: 'A. Vane',
			brief: 'A toll-road story.'
		})
		.returning();
	story = storyRow;
	const [chapter] = await db
		.insert(chapters)
		.values({ storyId: story.id, title: 'The Caravan', position: 1 })
		.returning();
	await db.insert(scenes).values([
		{
			storyId: story.id,
			chapterId: chapter.id,
			globalPosition: 1,
			title: 'Departure',
			bodyMd: `The gate *opened*.\n\n![gate](/assets/${ASSET_ID})`
		},
		{
			storyId: story.id,
			globalPosition: 2,
			title: 'Loose end',
			bodyMd: 'An unfiled thought.'
		}
	]);
});

afterAll(async () => {
	await pool.end();
});

describe('buildStoryZip', () => {
	it('lays out front-mattered files, bundles assets, and rewrites links', async () => {
		const { filename, entries: archived } = await buildStoryZip(
			story,
			await gatherStory(db, story),
			loader
		);
		const bytes = await zipBytes(archived);
		expect(filename).toBe('book-of-ash.zip');
		const entries = unzipSync(bytes);
		const names = Object.keys(entries).sort();
		expect(names).toEqual([
			`book-of-ash/assets/${ASSET_ID}.png`,
			'book-of-ash/chapters/01-the-caravan/01-departure.md',
			'book-of-ash/chapters/01-the-caravan/chapter.md',
			'book-of-ash/story.md',
			'book-of-ash/unfiled/01-loose-end.md'
		]);
		expect(strFromU8(entries['book-of-ash/chapters/01-the-caravan/chapter.md'])).toContain(
			'title: "The Caravan"'
		);

		const storyFile = strFromU8(entries['book-of-ash/story.md']);
		expect(storyFile).toContain('title: "Book of Ash"');
		expect(storyFile).toContain('author: "A. Vane"');

		const sceneFile = strFromU8(entries['book-of-ash/chapters/01-the-caravan/01-departure.md']);
		expect(sceneFile).toContain('title: "Departure"');
		expect(sceneFile).toContain(`![gate](../../assets/${ASSET_ID}.png)`);
		expect(Buffer.from(entries[`book-of-ash/assets/${ASSET_ID}.png`]).equals(PNG)).toBe(true);
	});

	it('includes story notes with asset links rewritten, skipping empty ones', async () => {
		const [storyRow] = await db.select().from(stories).where(eq(stories.id, story.id));
		const [alice] = await db
			.insert(characters)
			.values({
				universeId: storyRow.universeId,
				ownerId: storyRow.ownerId,
				name: 'Alice Vane'
			})
			.returning();
		const [bert] = await db
			.insert(characters)
			.values({ universeId: storyRow.universeId, ownerId: storyRow.ownerId, name: 'Bert' })
			.returning();
		await db.insert(characterStoryNotes).values([
			{
				characterId: alice.id,
				storyId: story.id,
				notesMd: `Limps in this book.\n\n![scar](/assets/${ASSET_ID})`
			},
			// An empty overlay row (created by opening the entity) exports nothing.
			{ characterId: bert.id, storyId: story.id, notesMd: '' }
		]);

		const bytes = await zipBytes(
			(await buildStoryZip(story, await gatherStory(db, story), loader)).entries
		);
		const entries = unzipSync(bytes);
		const note = strFromU8(entries['book-of-ash/notes/characters/alice-vane.md']);
		expect(note).toContain('name: "Alice Vane"');
		expect(note).toContain('kind: "character"');
		expect(note).toContain('Limps in this book.');
		expect(note).toContain(`![scar](../../assets/${ASSET_ID}.png)`);
		expect(Object.keys(entries).some((name) => name.includes('bert'))).toBe(false);
	});

	it('includes freeform notes under notebook/ with asset links rewritten', async () => {
		const [storyRow] = await db.select().from(stories).where(eq(stories.id, story.id));
		await db.insert(notes).values({
			ownerId: storyRow.ownerId,
			universeId: storyRow.universeId,
			storyId: story.id,
			title: 'Session 1',
			bodyMd: `They met.\n\n![map](/assets/${ASSET_ID})`
		});

		const bytes = await zipBytes(
			(await buildStoryZip(story, await gatherStory(db, story), loader)).entries
		);
		const entries = unzipSync(bytes);
		const note = strFromU8(entries['book-of-ash/notebook/session-1.md']);
		expect(note).toContain('title: "Session 1"');
		expect(note).toContain('They met.');
		expect(note).toContain(`![map](../assets/${ASSET_ID}.png)`);
	});
});

describe('buildEpub', () => {
	it('produces a structurally sound EPUB with rendered chapters', async () => {
		const content = await gatherStory(db, story);
		content.scenes[0].bodyMd += '\n\n![tracker](https://tracker.example/p.gif)';
		const { filename, entries: archived } = await buildEpub(story, content, loader, null);
		const bytes = await zipBytes(archived);
		expect(filename).toContain('.epub');
		const entries = unzipSync(bytes);

		// The mimetype entry must exist with the exact contents; fflate
		// preserves insertion order, so it is the first local file too.
		expect(strFromU8(entries['mimetype'])).toBe('application/epub+zip');
		expect(Object.keys(entries)[0]).toBe('mimetype');
		expect(strFromU8(entries['META-INF/container.xml'])).toContain('OEBPS/content.opf');

		const opf = strFromU8(entries['OEBPS/content.opf']);
		expect(opf).toContain('<dc:title>Book of Ash</dc:title>');
		expect(opf).toContain('<dc:creator>A. Vane</dc:creator>');
		expect(opf).toContain(`urn:uuid:${story.id}`);
		expect(opf).toContain('<itemref idref="ch1"/>');
		expect(opf).toContain('<itemref idref="unfiled"/>');
		expect(opf).toContain(`images/${ASSET_ID}.png`);

		const chapter = strFromU8(entries['OEBPS/ch1.xhtml']);
		expect(chapter).toContain('<h1>The Caravan</h1>');
		expect(chapter).toContain('<em>opened</em>');
		expect(chapter).toContain(`src="images/${ASSET_ID}.png"`);
		expect(entries[`OEBPS/images/${ASSET_ID}.png`]).toBeDefined();
		// A remote image would let its host see who opens the book.
		expect(chapter).not.toContain('<img src="https://tracker.example');
		expect(chapter).toContain('<a href="https://tracker.example/p.gif"');

		const nav = strFromU8(entries['OEBPS/nav.xhtml']);
		expect(nav).toContain('<a href="ch1.xhtml">The Caravan</a>');
	});
});

describe('bucketAssetLoader ownership', () => {
	it('bundles only assets the export owner owns, never a foreign UUID in prose', async () => {
		// One asset belongs to the export owner, an identical one to a stranger.
		const [own] = await db
			.insert(assets)
			.values({
				ownerId,
				kind: 'inline',
				filename: 'mine.png',
				contentType: 'image/png',
				byteSize: PNG.length,
				storageKey: 'mine'
			})
			.returning();
		const stranger = await seedUser(db, { email: 'thief@example.com', displayName: 'T' });
		const [foreign] = await db
			.insert(assets)
			.values({
				ownerId: stranger.id,
				kind: 'inline',
				filename: 'theirs.png',
				contentType: 'image/png',
				byteSize: PNG.length,
				storageKey: 'theirs'
			})
			.returning();

		// A store that would happily serve any key; ownership must be enforced
		// before it is ever reached.
		const store: CheckableStore = {
			put: async () => {},
			upload: async () => {},
			remove: async () => {},
			get: async () => Readable.from([PNG]),
			has: async (key) => key !== 'gone'
		};

		const load = bucketAssetLoader(db, ownerId, store);
		const loaded = await load([own.id, foreign.id]);
		expect(loaded.map((a) => a.id)).toEqual([own.id]);
	});

	it('leaves out an image the bucket no longer has, and says so in the archive', async () => {
		const image = { ownerId, kind: 'inline' as const, contentType: 'image/png', byteSize: 1 };
		const [kept, gone] = await db
			.insert(assets)
			.values([
				{ ...image, filename: 'kept.png', storageKey: 'kept' },
				{ ...image, filename: 'gone.png', storageKey: 'gone' }
			])
			.returning();
		const store = {
			get: async () => Readable.from([PNG]),
			has: async (key: string) => key !== 'gone'
		};
		const body = `![a](/assets/${kept.id}) ![b](/assets/${gone.id})`;
		const archive = await buildStoryZip(
			{ ...story, descriptionMd: body },
			await gatherStory(db, story),
			bucketAssetLoader(db, ownerId, store as never)
		);
		const files = unzipSync(await zipBytes(archive.entries));
		const names = Object.keys(files);
		expect(names.some((name) => name.endsWith(`${kept.id}.png`))).toBe(true);
		const note = names.find((name) => name.endsWith('missing-images.txt'))!;
		expect(strFromU8(files[note])).toContain(gone.id);
		expect(strFromU8(files[note])).not.toContain(kept.id);
	});
});
