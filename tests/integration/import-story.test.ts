import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { and, asc, eq, inArray, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import * as schema from '../../src/lib/server/db/schema';
import {
	chapters,
	characters,
	characterStoryMemberships,
	characterStoryNotes,
	entityCategories,
	loreEntries,
	notes,
	places,
	revisions,
	sceneMarkers,
	scenes,
	stories,
	tags,
	universes
} from '../../src/lib/server/db/schema';
import {
	buildStoryZip,
	gatherSceneFronts,
	gatherStory,
	inMemoryAsset
} from '../../src/lib/server/export';
import { parseStoryZip } from '../../src/lib/import-markdown';
import { universeTimeline } from '../../src/lib/server/revisions';
import { accountActivity } from '../../src/lib/server/activity-log';
import { writingActivity } from '../../src/lib/server/insights';
import { saveSceneBody } from '../../src/lib/server/scene-save';
import { textHash } from '../../src/lib/text-hash';
import { previewImport, runImport } from '../../src/lib/server/import-story';
import { checkTagNames, setStoryList, setStoryTags, storyTagView } from '../../src/lib/server/tags';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { zipBytes } from '../../src/lib/server/zip-stream';
import { isCoverColor } from '../../src/lib/entity-color';
import { MAX_ASSISTANT_NOTES } from '../../src/lib/assistant-preferences';
import { needsSummary } from '../../src/lib/server/llm/summaries';
import { generatedChapterSummaryIsCurrent } from '../../src/lib/server/llm/chapter-summary-request';
import { seedUser } from './seed';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let universe: { id: string; ownerId: string };

const noAssets = async () => [];

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table scenes, chapters, stories, universes, users, tags cascade');
	const owner = await seedUser(db, { email: 'imp@example.com', displayName: 'I' });
	ownerId = owner.id;
	const [row] = await db.insert(universes).values({ ownerId, name: 'Mythos' }).returning();
	universe = { id: row.id, ownerId };
	await db
		.insert(entityCategories)
		.values({ universeId: row.id, ownerId, name: 'Lore', sortOrder: 1 });
});

afterAll(async () => {
	await pool.end();
});

// A story with chapters, an unfiled scene, and story notes, built through
// the real tables so the round trip exercises the real exporter.
async function seedStory() {
	const [story] = await db
		.insert(stories)
		.values({
			universeId: universe.id,
			ownerId,
			title: 'Halden',
			author: 'A. Vane',
			brief: 'A toll-road story.',
			descriptionMd: 'The long road.'
		})
		.returning();
	const [one] = await db
		.insert(chapters)
		.values({ storyId: story.id, title: 'The Caravan', position: 1 })
		.returning();
	const [two] = await db
		.insert(chapters)
		.values({ storyId: story.id, title: 'The Toll', position: 2 })
		.returning();
	const sceneRows = await db
		.insert(scenes)
		.values([
			{
				storyId: story.id,
				chapterId: one.id,
				positionInChapter: 1,
				globalPosition: 1,
				title: 'Departure',
				status: 'final',
				bodyMd: 'The gate opened.'
			},
			{
				storyId: story.id,
				chapterId: one.id,
				positionInChapter: 2,
				globalPosition: 2,
				title: 'Night',
				status: 'draft',
				bodyMd: 'Stars over the road.'
			},
			{
				storyId: story.id,
				chapterId: two.id,
				positionInChapter: 1,
				globalPosition: 3,
				title: 'Tollgate',
				status: 'revised',
				bodyMd: 'They paid in silver.'
			},
			{
				storyId: story.id,
				globalPosition: 4,
				title: 'Loose end',
				bodyMd: 'A stray thought.'
			}
		])
		.returning();
	const [alice] = await db
		.insert(characters)
		.values({ universeId: universe.id, ownerId, name: 'Alice Vane' })
		.returning();
	await db
		.insert(characterStoryNotes)
		.values({ characterId: alice.id, storyId: story.id, notesMd: 'Limps in this book.' });
	await db.insert(notes).values([
		{
			ownerId,
			universeId: universe.id,
			storyId: story.id,
			sceneId: sceneRows.find((scene) => scene.title === 'Night')!.id,
			title: 'Threads',
			bodyMd: 'Who paid the toll?',
			pinned: true,
			createdAt: new Date('2026-01-01T10:00:00Z')
		},
		{
			ownerId,
			universeId: universe.id,
			storyId: story.id,
			bodyMd: 'An untitled idea.',
			createdAt: new Date('2026-01-02T10:00:00Z')
		}
	]);
	return story;
}

async function exportPlan(story: Awaited<ReturnType<typeof seedStory>>) {
	const bytes = await zipBytes(
		(await buildStoryZip(story, await gatherStory(db, story), noAssets)).entries
	);
	return parseStoryZip(bytes);
}

describe('previewImport', () => {
	it('counts the work and resolves every note before anything is written', async () => {
		const plan = await exportPlan(await seedStory());
		// A second character named Alice makes the note ambiguous; Bram is new.
		await db.insert(characters).values({ universeId: universe.id, ownerId, name: 'alice vane' });
		plan.notes.push({ kind: 'character', name: 'Bram', notesMd: 'New here.' });

		const preview = await previewImport(db, universe, plan);
		expect(preview.storyTitle).toBe('Halden');
		expect(preview.titleTaken).toBe(true);
		expect(preview.chapterCount).toBe(2);
		expect(preview.sceneCount).toBe(4);
		expect(preview.words).toBeGreaterThan(0);
		expect(preview.freeformNoteCount).toBe(2);
		expect(preview.notes).toEqual([
			{ kind: 'character', name: 'Alice Vane', outcome: 'ambiguous' },
			{ kind: 'character', name: 'Bram', outcome: 'create' }
		]);

		// Nothing was written.
		const storyRows = await db.select().from(stories);
		expect(storyRows).toHaveLength(1);
	});

	it('counts only numbered chapters, as the story card does', async () => {
		const plan = await exportPlan(await seedStory());
		const scene = { title: null, status: null, bodyMd: 'Before it all.' };
		plan.chapters.unshift({ title: null, role: 'prologue', scenes: [scene] });
		plan.chapters.push({ title: 'Later', scenes: [] });
		expect((await previewImport(db, universe, plan)).chapterCount).toBe(2);

		plan.chapters = [{ title: null, role: 'prologue', scenes: [scene] }];
		expect((await previewImport(db, universe, plan)).chapterCount).toBe(0);
	});
});

describe('runImport', () => {
	it('starts History on the imported text, and counts only the words written after it', async () => {
		const result = await runImport(db, universe, await exportPlan(await seedStory()));
		const [scene] = await db
			.select()
			.from(scenes)
			.where(and(eq(scenes.storyId, result.storyId), eq(scenes.title, 'Departure')));
		const count = async () => {
			const daily = (await writingActivity(db, universe.id, 'UTC', 1, result.storyId)).daily;
			const log = await accountActivity(db, universe.ownerId, 'UTC');
			return [
				daily.at(-1)!.words,
				log.rows.filter((row) => row.kind === 'scene').map((row) => row.change)
			];
		};
		expect(await count()).toEqual([0, []]);

		await saveSceneBody(db, scene.id, {
			title: scene.title,
			bodyMd: 'The gate opened at dawn.',
			anchors: null,
			baseHashes: [textHash(scene.bodyMd)],
			overwrite: false
		});
		const history = await db
			.select({ bodyMd: revisions.bodyMd, reason: revisions.reason })
			.from(revisions)
			.where(eq(revisions.entityId, scene.id))
			.orderBy(asc(revisions.createdAt));
		expect(history).toEqual([
			{ bodyMd: 'The gate opened.', reason: 'import' },
			{ bodyMd: 'The gate opened at dawn.', reason: 'autosave' }
		]);
		expect(await count()).toEqual([2, [2]]);

		// Four scenes and two notes came in; the settings page lists the edit alone.
		const listed = await universeTimeline(db, universe.id);
		expect(listed.map((row) => row.reason)).toEqual(['autosave']);

		const imported = await db.select().from(notes).where(eq(notes.storyId, result.storyId));
		const noteTexts = await db
			.select({ bodyMd: revisions.bodyMd })
			.from(revisions)
			.where(
				and(
					eq(revisions.entityType, 'note'),
					inArray(
						revisions.entityId,
						imported.map((note) => note.id)
					)
				)
			);
		expect(noteTexts.map((row) => row.bodyMd).sort()).toEqual(
			imported.map((note) => note.bodyMd).sort()
		);
	});

	it('round-trips a story export: chapters, scenes, statuses, and notes', async () => {
		const original = await seedStory();
		const plan = await exportPlan(original);
		const result = await runImport(db, universe, plan);

		expect(result.sceneCount).toBe(4);
		expect(result.notesAttached).toBe(1);
		expect(result.entitiesCreated).toBe(0);
		expect(result.notesSkipped).toBe(0);
		expect(result.freeformNotesCreated).toBe(2);

		const [imported] = await db.select().from(stories).where(eq(stories.id, result.storyId));
		expect(imported.title).toBe('Halden');
		expect(imported.author).toBe('A. Vane');
		expect(imported.brief).toBe('A toll-road story.');
		expect(imported.descriptionMd).toBe('The long road.');
		expect(imported.slug).not.toBe(original.slug);

		const chapterRows = await db
			.select()
			.from(chapters)
			.where(eq(chapters.storyId, result.storyId))
			.orderBy(asc(chapters.position));
		expect(chapterRows.map((c) => c.title)).toEqual(['The Caravan', 'The Toll']);

		const sceneRows = await db
			.select()
			.from(scenes)
			.where(eq(scenes.storyId, result.storyId))
			.orderBy(asc(scenes.globalPosition));
		expect(sceneRows.map((s) => [s.title, s.status, s.bodyMd])).toEqual([
			['Departure', 'final', 'The gate opened.'],
			['Night', 'draft', 'Stars over the road.'],
			['Tollgate', 'revised', 'They paid in silver.'],
			['Loose end', 'draft', 'A stray thought.']
		]);
		expect(sceneRows[0].chapterId).toBe(chapterRows[0].id);
		expect(sceneRows[2].chapterId).toBe(chapterRows[1].id);
		expect(sceneRows[3].chapterId).toBeNull();
		expect(sceneRows[0].wordCount).toBeGreaterThan(0);

		// The note attached to the existing Alice, who joined the new story.
		const [alice] = await db.select().from(characters).where(eq(characters.name, 'Alice Vane'));
		const noteRows = await db
			.select()
			.from(characterStoryNotes)
			.where(eq(characterStoryNotes.storyId, result.storyId));
		expect(noteRows).toEqual([
			expect.objectContaining({ characterId: alice.id, notesMd: 'Limps in this book.' })
		]);
		const memberships = await db
			.select()
			.from(characterStoryMemberships)
			.where(eq(characterStoryMemberships.storyId, result.storyId));
		expect(memberships).toEqual([expect.objectContaining({ characterId: alice.id })]);

		const freeform = await db
			.select()
			.from(notes)
			.where(eq(notes.storyId, result.storyId))
			.orderBy(asc(notes.createdAt));
		// Freeform notes keep their title, body, pin, scene, and created time.
		expect(
			freeform.map((n) => [
				n.title,
				n.bodyMd,
				n.pinned,
				n.sceneId,
				n.createdAt.toISOString(),
				n.universeId,
				n.ownerId
			])
		).toEqual([
			[
				'Threads',
				'Who paid the toll?',
				true,
				sceneRows[1].id,
				'2026-01-01T10:00:00.000Z',
				universe.id,
				ownerId
			],
			[null, 'An untitled idea.', false, null, '2026-01-02T10:00:00.000Z', universe.id, ownerId]
		]);
	});

	it('combines two notes that match the same entity instead of failing', async () => {
		const plan = await exportPlan(await seedStory());
		plan.notes.push({ kind: 'character', name: 'alice vane', notesMd: 'Hates the rain.' });

		const preview = await previewImport(db, universe, plan);
		expect(preview.notes).toEqual([{ kind: 'character', name: 'Alice Vane', outcome: 'match' }]);
		expect(preview.problems).toEqual([
			'2 notes belong to the character "Alice Vane", so they were combined into one note.'
		]);

		const result = await runImport(db, universe, plan);
		expect(result.notesAttached).toBe(1);
		expect(result.problems).toEqual(preview.problems);
		const noteRows = await db
			.select()
			.from(characterStoryNotes)
			.where(eq(characterStoryNotes.storyId, result.storyId));
		expect(noteRows.map((row) => row.notesMd)).toEqual(['Limps in this book.\n\nHates the rain.']);
	});

	// Each extra note for an entity used to copy everything combined so far,
	// which is quadratic in the number of notes.
	it('combines many notes for one entity in linear time, with one problem line', async () => {
		const plan = await exportPlan(await seedStory());
		const text = 'x'.repeat(10_000);
		for (let i = 0; i < 2000; i++) {
			plan.notes.push({ kind: 'character', name: 'alice vane', notesMd: text });
		}
		const started = performance.now();
		const preview = await previewImport(db, universe, plan);
		expect(performance.now() - started).toBeLessThan(2000);
		expect(preview.notes).toEqual([{ kind: 'character', name: 'Alice Vane', outcome: 'match' }]);
		expect(preview.problems).toEqual([
			'2001 notes belong to the character "Alice Vane", so they were combined into one note.'
		]);
	});

	it('round-trips chapter roles and reads an unknown role as a regular chapter', async () => {
		const original = await seedStory();
		await db
			.update(chapters)
			.set({ role: 'prologue', title: null })
			.where(eq(chapters.title, 'The Caravan'));
		const bytes = await zipBytes(
			(await buildStoryZip(original, await gatherStory(db, original), noAssets)).entries
		);
		const files = unzipSync(bytes);
		const chapterMd = Object.entries(files).find(
			([name]) => name.endsWith('/chapter.md') && strFromU8(files[name]).includes('role:')
		);
		expect(chapterMd && strFromU8(chapterMd[1])).toContain('role: "prologue"');
		const plan = parseStoryZip(bytes);
		expect(plan.chapters.map((chapter) => chapter.role ?? null)).toEqual(['prologue', null]);

		const result = await runImport(db, universe, plan);
		const roles = await db
			.select({ title: chapters.title, role: chapters.role })
			.from(chapters)
			.where(eq(chapters.storyId, result.storyId))
			.orderBy(asc(chapters.position));
		expect(roles).toEqual([
			{ title: null, role: 'prologue' },
			{ title: 'The Toll', role: null }
		]);

		// A hand-edited or newer chapter.md with a role this app does not know.
		const edited = Object.fromEntries(
			Object.entries(files).map(([name, data]) => [
				name,
				name === chapterMd![0]
					? new TextEncoder().encode(strFromU8(data).replace('"prologue"', '"interlude"'))
					: data
			])
		);
		const replan = parseStoryZip(zipSync(edited));
		expect(replan.chapters.map((chapter) => chapter.role ?? null)).toEqual([null, null]);
	});

	it('round-trips what the writer keeps on scenes beside their text, and the story goals', async () => {
		const seeded = await seedStory();
		const [original] = await db
			.update(stories)
			.set({ targetWords: 80_000, deadline: '2027-03-01', pageSetup: { pageSize: '6x9' } })
			.where(eq(stories.id, seeded.id))
			.returning();
		const [alice] = await db
			.select()
			.from(characters)
			.where(and(eq(characters.universeId, universe.id), eq(characters.name, 'Alice Vane')));
		const [gate] = await db
			.insert(places)
			.values({ universeId: universe.id, ownerId, name: 'The Gate' })
			.returning();
		const [departure] = await db
			.update(scenes)
			.set({
				summaryMd: 'They leave.',
				storyTime: 'Day 3',
				povCharacterId: alice.id,
				locationId: gate.id,
				charactersPresent: [alice.id]
			})
			.where(and(eq(scenes.storyId, original.id), eq(scenes.title, 'Departure')))
			.returning();
		await db
			.update(scenes)
			.set({ summaryMd: 'By the Assistant.', summaryGeneratedAt: new Date() })
			.where(and(eq(scenes.storyId, original.id), eq(scenes.title, 'Night')));
		await db.insert(sceneMarkers).values([
			{ sceneId: departure.id, ownerId, bodyMd: 'Which gate?', anchorStart: 4, anchorEnd: 8 },
			{ sceneId: departure.id, ownerId, bodyMd: 'Words gone.', resolvedAt: new Date() }
		]);
		const zip = await buildStoryZip(
			original,
			{
				...(await gatherStory(db, original)),
				sceneFronts: await gatherSceneFronts(db, original.id)
			},
			noAssets
		);
		// The place is another one of that name by the time of the import.
		await db.update(places).set({ name: 'Old gate' }).where(eq(places.id, gate.id));
		const plan = parseStoryZip(await zipBytes(zip.entries));
		expect(plan.problems).toEqual([]);
		plan.chapters[0].scenes[0].markers!.push({
			note: null,
			kind: 'todo',
			resolved: false,
			text: 'Edited out of the zip',
			start: 0
		});

		const preview = await previewImport(db, universe, plan);
		expect(preview.problems).toEqual([expect.stringMatching(/left off: The Gate\.$/)]);
		const result = await runImport(db, universe, plan);
		expect(result.problems).toEqual([expect.stringMatching(/left off: The Gate\.$/)]);
		const [story] = await db.select().from(stories).where(eq(stories.id, result.storyId));
		expect(story).toMatchObject({
			targetWords: 80_000,
			deadline: '2027-03-01',
			pageSetup: { pageSize: '6x9' }
		});
		const imported = await db
			.select()
			.from(scenes)
			.where(eq(scenes.storyId, result.storyId))
			.orderBy(asc(scenes.globalPosition));
		expect(imported[0]).toMatchObject({
			summaryMd: 'They leave.',
			summaryGeneratedAt: null,
			storyTime: 'Day 3',
			povCharacterId: alice.id,
			locationId: null,
			charactersPresent: [alice.id]
		});
		expect(imported[1]).toMatchObject({
			summaryMd: 'By the Assistant.',
			summaryGeneratedAt: new Date(0)
		});
		const markers = await db
			.select()
			.from(sceneMarkers)
			.where(eq(sceneMarkers.sceneId, imported[0].id))
			.orderBy(asc(sceneMarkers.anchorStart));
		expect(markers).toMatchObject([
			{ bodyMd: 'Which gate?', anchorStart: 4, anchorEnd: 8, resolvedAt: null },
			{ bodyMd: 'Words gone.', anchorStart: null, anchorEnd: null, resolvedAt: expect.any(Date) },
			{ bodyMd: 'Edited out of the zip', anchorStart: null, anchorEnd: null }
		]);
	});

	it('imports many long markers that match nowhere without holding up the server', async () => {
		const original = await seedStory();
		const zip = await buildStoryZip(original, await gatherStory(db, original), noAssets);
		const plan = parseStoryZip(await zipBytes(zip.entries));
		plan.chapters[0].scenes[0].bodyMd = 'a'.repeat(400_000);
		const text = 'b' + 'a'.repeat(40_000);
		plan.chapters[0].scenes[0].markers = Array.from({ length: 110 }, (_, index) => ({
			note: `Note ${index}`,
			kind: 'todo' as const,
			resolved: false,
			text,
			start: 5000
		}));
		const started = Date.now();
		const result = await runImport(db, universe, plan);
		expect(Date.now() - started).toBeLessThan(5000);
		const kept = await db
			.select({ start: sceneMarkers.anchorStart })
			.from(sceneMarkers)
			.innerJoin(scenes, eq(sceneMarkers.sceneId, scenes.id))
			.where(eq(scenes.storyId, result.storyId));
		expect(kept).toHaveLength(110);
		expect(kept.every((marker) => marker.start === null)).toBe(true);
		expect(result.problems.join()).toContain('could not be put back in their place: 109.');
	});

	it('places long markers that all moved as far as the first', async () => {
		const original = await seedStory();
		const zip = await buildStoryZip(original, await gatherStory(db, original), noAssets);
		const plan = parseStoryZip(await zipBytes(zip.entries));
		const scene = plan.chapters[0].scenes[0];
		scene.bodyMd = `Start. ${'long words '.repeat(6000)}End.`;
		const at = (start: number, end: number) => ({
			note: 'Here',
			kind: 'todo' as const,
			resolved: false,
			text: scene.bodyMd.slice(start, end),
			start: start + 3
		});
		scene.markers = [at(0, 6), at(7, 60_000)];
		const result = await runImport(db, universe, plan);
		expect(result.problems).toEqual([]);
		const placed = await db
			.select({ start: sceneMarkers.anchorStart })
			.from(sceneMarkers)
			.innerJoin(scenes, eq(sceneMarkers.sceneId, scenes.id))
			.where(eq(scenes.storyId, result.storyId))
			.orderBy(asc(sceneMarkers.anchorStart));
		expect(placed.map((marker) => marker.start)).toEqual([0, 7]);
	});

	it("exports a marker's words from an old body with \\r\\n and bundles a summary's image", async () => {
		const original = await seedStory();
		const assetId = '11111111-1111-1111-1111-111111111111';
		const [scene] = await db
			.update(scenes)
			.set({ bodyMd: '\r\nOne\r\n\r\nTwo\r\n', summaryMd: `![map](/assets/${assetId})` })
			.where(and(eq(scenes.storyId, original.id), eq(scenes.title, 'Departure')))
			.returning();
		await db.insert(sceneMarkers).values([
			{ sceneId: scene.id, ownerId, bodyMd: 'Blank.', anchorStart: 0, anchorEnd: 0 },
			{ sceneId: scene.id, ownerId, bodyMd: 'Gone.' },
			{ sceneId: scene.id, ownerId, anchorStart: 6, anchorEnd: 10 }
		]);
		const zip = await buildStoryZip(
			original,
			{
				...(await gatherStory(db, original)),
				sceneFronts: await gatherSceneFronts(db, original.id)
			},
			async (ids) => ids.map((id) => inMemoryAsset(id, 'image/png', new Uint8Array([1])))
		);
		const plan = parseStoryZip(await zipBytes(zip.entries));
		expect(plan.chapters[0].scenes[0].markers).toEqual([
			expect.objectContaining({ note: 'Blank.', text: '' }),
			expect.objectContaining({ text: 'Two', start: 5 }),
			expect.objectContaining({ note: 'Gone.', text: '' })
		]);
		expect(plan.assets.map((asset) => asset.id)).toEqual([assetId]);
	});

	it('writes many markers over a long scene without holding its text once per marker', async () => {
		const original = await seedStory();
		const [scene] = await db
			.update(scenes)
			.set({ bodyMd: 'é'.repeat(1_000_000) })
			.where(and(eq(scenes.storyId, original.id), eq(scenes.title, 'Departure')))
			.returning();
		await db.insert(sceneMarkers).values(
			Array.from({ length: 300 }, () => ({
				sceneId: scene.id,
				ownerId,
				anchorStart: 0,
				anchorEnd: 1_000_000
			}))
		);
		const fronts = await gatherSceneFronts(db, original.id);
		const written = (fronts.get(scene.id)!.markers as { text: string; start: number }[]).map(
			(marker) => marker.text.length
		);
		expect(written).toHaveLength(300);
		expect(written.reduce((sum, length) => sum + length, 0)).toBeLessThan(7_000_000);
	});

	it('round-trips chapter summaries', async () => {
		const original = await seedStory();
		await db
			.update(chapters)
			.set({
				summaryMd: 'They leave at dawn.\n\n![map](/assets/11111111-1111-1111-1111-111111111111)'
			})
			.where(eq(chapters.title, 'The Caravan'));
		const assetLoader = async (ids: string[]) =>
			ids.map((id) => inMemoryAsset(id, 'image/png', new Uint8Array([1, 2, 3])));
		const bytes = await zipBytes(
			(await buildStoryZip(original, await gatherStory(db, original), assetLoader)).entries
		);
		const plan = parseStoryZip(bytes);
		expect(plan.problems).toEqual([]);
		expect(plan.chapters.map((chapter) => chapter.summaryMd)).toEqual([
			'They leave at dawn.\n\n![map](../../assets/11111111-1111-1111-1111-111111111111.png)',
			null
		]);

		const result = await runImport(db, universe, plan);
		const chapterRows = await db
			.select()
			.from(chapters)
			.where(eq(chapters.storyId, result.storyId))
			.orderBy(asc(chapters.position));
		expect(chapterRows[0].summaryMd).toMatch(/^They leave at dawn\.\n\n!\[map\]/);
		expect(chapterRows[1].summaryMd).toBeNull();
	});

	it('imports an Assistant summary as out of date and keeps the writer summary as theirs', async () => {
		const original = await seedStory();
		await db
			.update(chapters)
			.set({
				summaryMd: 'The Assistant wrote this.',
				summaryGeneratedAt: new Date('2026-01-01'),
				summaryInput: 'some-fingerprint'
			})
			.where(eq(chapters.title, 'The Caravan'));
		await db
			.update(chapters)
			.set({ summaryMd: 'The writer wrote this.' })
			.where(eq(chapters.title, 'The Toll'));
		const plan = await exportPlan(original);
		expect(plan.chapters.map((chapter) => chapter.summaryByAssistant ?? false)).toEqual([
			true,
			false
		]);

		const result = await runImport(db, universe, plan);
		const [assistant, writer] = await db
			.select()
			.from(chapters)
			.where(eq(chapters.storyId, result.storyId))
			.orderBy(asc(chapters.position));
		expect(assistant.summaryMd).toBe('The Assistant wrote this.');
		expect(assistant.summaryGeneratedAt).not.toBeNull();
		expect(assistant.summaryInput).toBeNull();
		expect(
			needsSummary({
				summaryMd: assistant.summaryMd,
				summaryGeneratedAt: assistant.summaryGeneratedAt,
				changedSince: !generatedChapterSummaryIsCurrent(assistant, {
					input: 'any',
					inputAtUpgrade: 'any-at-upgrade',
					messages: []
				})
			})
		).toBe(true);
		expect(writer.summaryMd).toBe('The writer wrote this.');
		expect(writer.summaryGeneratedAt).toBeNull();
	});

	it('bundles images in the story description and links them for the import', async () => {
		const original = await seedStory();
		const imageId = '22222222-2222-2222-2222-222222222222';
		await db
			.update(stories)
			.set({ descriptionMd: `The long road.\n\n![cover](/assets/${imageId})` })
			.where(eq(stories.id, original.id));
		const [story] = await db.select().from(stories).where(eq(stories.id, original.id));
		const assetLoader = async (ids: string[]) =>
			ids.map((id) => inMemoryAsset(id, 'image/png', new Uint8Array([1, 2, 3])));
		const bytes = await zipBytes(
			(await buildStoryZip(story, await gatherStory(db, story), assetLoader)).entries
		);
		const plan = parseStoryZip(bytes);
		expect(plan.story.descriptionMd).toBe(`The long road.\n\n![cover](assets/${imageId}.png)`);
		expect(plan.assets.map((asset) => asset.id)).toEqual([imageId]);
	});

	it('creates missing entities, skips ambiguous ones, and reports both', async () => {
		const plan = await exportPlan(await seedStory());
		await db.insert(places).values([
			{ universeId: universe.id, ownerId, name: 'The Toll Road' },
			{ universeId: universe.id, ownerId, name: 'The toll road' }
		]);
		plan.notes.push(
			{ kind: 'place', name: 'The Toll Road', notesMd: 'Crowded.' },
			{ kind: 'lore', name: 'The Silver Tax', notesMd: 'Steep this year.' }
		);

		const result = await runImport(db, universe, plan);
		expect(result.notesAttached).toBe(2);
		expect(result.entitiesCreated).toBe(1);
		expect(result.notesSkipped).toBe(1);
		expect(result.problems).toEqual([expect.stringContaining('The Toll Road')]);

		const [created] = await db
			.select()
			.from(loreEntries)
			.where(eq(loreEntries.title, 'The Silver Tax'));
		expect(created).toBeTruthy();
	});

	it('round-trips the reader labels: adult, genres, warnings, tags and fandoms', async () => {
		const original = await seedStory();
		await db.update(stories).set({ isAdult: true }).where(eq(stories.id, original.id));
		const listed = await db
			.insert(tags)
			.values([
				{ kind: 'fandom', name: 'Forgotten Realms', slug: 'forgotten-realms' },
				{ kind: 'genre', name: 'Fantasy', slug: 'fantasy' },
				{ kind: 'warning', name: 'Death', slug: 'death' }
			])
			.returning();
		for (const tag of listed) {
			await setStoryList(db, original.id, tag.kind as 'fandom' | 'genre' | 'warning', [tag.id]);
		}
		const checked = await checkTagNames(db, ['Found Family']);
		if (!checked.ok) throw new Error(checked.message);
		await setStoryTags(db, original.id, checked.tags);

		const [labelled] = await db.select().from(stories).where(eq(stories.id, original.id));
		const plan = await exportPlan(labelled);
		// A fandom this site does not list is left off and reported.
		plan.story.fandoms = [...(plan.story.fandoms ?? []), 'Elsewhere'];
		const result = await runImport(db, universe, plan);

		const [imported] = await db.select().from(stories).where(eq(stories.id, result.storyId));
		expect(imported.isAdult).toBe(true);
		const view = await storyTagView(db, result.storyId);
		expect(view.genres.map((tag) => tag.name)).toEqual(['Fantasy']);
		expect(view.warnings.map((tag) => tag.name)).toEqual(['Death']);
		expect(view.tags.map((tag) => tag.name)).toEqual(['Found Family']);
		expect(view.fandoms.map((tag) => tag.name)).toEqual(['Forgotten Realms']);
		expect(result.problems.some((problem) => problem.includes('Elsewhere'))).toBe(true);
	});

	it('round-trips the style notes, language and Assistant preferences', async () => {
		const original = await seedStory();
		const settings = {
			styleNotes: 'Epic fantasy serial,\nomniscient narrator.',
			language: 'en-GB',
			assistantPreferences: {
				quoteMarks: 'single',
				tense: 'past',
				epithets: 'leave',
				feedback: 'thorough',
				editReasons: 'never',
				summaryLength: 'detailed',
				draftWords: 1800,
				useUniverseNotes: 'no',
				// A slug may hold a colon; the line splits at the last one.
				'warning:graphic:violence': 'avoid',
				'warning:death': 'write'
			},
			assistantNotes: 'Keep "ye" and "thee".\n\nLeave the dialect alone.',
			styleSheet: 'firebolt, one word\nthe Order, capital O'
		};
		// Limits come in only for warnings on this site's list.
		await db.insert(tags).values([
			{ kind: 'warning', name: 'Graphic: violence', slug: 'graphic:violence' },
			{ kind: 'warning', name: 'Death', slug: 'death' }
		]);
		await db.update(stories).set(settings).where(eq(stories.id, original.id));
		const [configured] = await db.select().from(stories).where(eq(stories.id, original.id));
		const plan = await exportPlan(configured);
		expect(plan.problems).toEqual([]);

		const result = await runImport(db, universe, plan);
		const [imported] = await db.select().from(stories).where(eq(stories.id, result.storyId));
		expect(imported).toMatchObject(settings);
	});

	it('reports and leaves off content limits for warnings this site does not list', async () => {
		const original = await seedStory();
		const [gore, blood] = await db
			.insert(tags)
			.values([
				{ kind: 'warning', name: 'Gore', slug: 'gore' },
				{ kind: 'warning', name: 'Blood', slug: 'blood' },
				{ kind: 'warning', name: 'Old', slug: 'old', removedAt: new Date() }
			])
			.returning();
		await db.update(tags).set({ mergedIntoId: gore.id }).where(eq(tags.id, blood.id));
		await db
			.update(stories)
			.set({
				assistantPreferences: {
					tense: 'past',
					'warning:gore': 'write',
					// Merged into a live warning, so it still applies.
					'warning:blood': 'avoid',
					'warning:old': 'avoid',
					'warning:elsewhere': 'avoid'
				}
			})
			.where(eq(stories.id, original.id));
		const [configured] = await db.select().from(stories).where(eq(stories.id, original.id));
		const plan = await exportPlan(configured);
		const problem =
			"story.md: 2 Assistant content limits are for content warnings this site's list does not have, so they were left off.";
		expect((await previewImport(db, universe, plan)).problems).toContain(problem);
		const result = await runImport(db, universe, plan);
		expect(result.problems).toContain(problem);
		const [imported] = await db.select().from(stories).where(eq(stories.id, result.storyId));
		expect(imported.assistantPreferences).toEqual({
			tense: 'past',
			'warning:gore': 'write',
			'warning:blood': 'avoid'
		});
	});

	it('round-trips text with line and paragraph separators, emoji, quotes, indents and blank lines', async () => {
		const original = await seedStory();
		// Four leading spaces make a code block, so a first line keeps its indent.
		const code = '    let toll = 3;';
		// U+2028 and U+2029 come in with text pasted from Word or a PDF, and
		// JSON.stringify leaves them raw in the front matter.
		const odd = 'One\u2028two\u2029three "quoted" \'single\' \u{1F409}';
		const fields = {
			title: `Halden ${odd}`,
			author: `A. Vane ${odd}`,
			brief: `A toll road.\u2028${odd}`,
			descriptionMd: `The long road.\n\n\n${odd}`,
			styleNotes: `Omniscient.\n\n${odd}\n\nNo slang.`,
			// Notes up to the limit, emoji counting as two characters.
			assistantNotes: `${odd}\n\n`.padEnd(MAX_ASSISTANT_NOTES - 2, 'x') + '\u{1F409}'
		};
		expect(fields.assistantNotes).toHaveLength(MAX_ASSISTANT_NOTES);
		await db.update(stories).set(fields).where(eq(stories.id, original.id));
		await db
			.update(chapters)
			.set({ title: `The Caravan ${odd}`, summaryMd: `${code}\n\n${odd}` })
			.where(eq(chapters.storyId, original.id));
		await db
			.update(scenes)
			.set({ title: `Departure ${odd}`, bodyMd: `${code}\n\nThe gate opened.\n\n\n${odd}` })
			.where(eq(scenes.title, 'Departure'));
		await db
			.update(notes)
			.set({ title: `Threads ${odd}`, bodyMd: `Who paid?\u2029${odd}` })
			.where(eq(notes.title, 'Threads'));
		await db
			.update(characterStoryNotes)
			.set({ notesMd: `${code}\nLimps.\n\n${odd}` })
			.where(eq(characterStoryNotes.storyId, original.id));
		await db
			.update(characters)
			.set({ name: `Alice ${odd}` })
			.where(eq(characters.name, 'Alice Vane'));

		const [configured] = await db.select().from(stories).where(eq(stories.id, original.id));
		const plan = await exportPlan(configured);
		expect(plan.problems).toEqual([]);
		const result = await runImport(db, universe, plan);
		expect(result.problems).toEqual([]);

		const [imported] = await db.select().from(stories).where(eq(stories.id, result.storyId));
		expect(imported).toMatchObject(fields);
		const [chapter] = await db
			.select()
			.from(chapters)
			.where(eq(chapters.storyId, result.storyId))
			.orderBy(asc(chapters.position));
		expect([chapter.title, chapter.summaryMd]).toEqual([`The Caravan ${odd}`, `${code}\n\n${odd}`]);
		const [scene] = await db
			.select()
			.from(scenes)
			.where(eq(scenes.storyId, result.storyId))
			.orderBy(asc(scenes.globalPosition));
		expect([scene.title, scene.bodyMd]).toEqual([
			`Departure ${odd}`,
			`${code}\n\nThe gate opened.\n\n\n${odd}`
		]);
		const [note] = await db
			.select()
			.from(notes)
			.where(eq(notes.storyId, result.storyId))
			.orderBy(asc(notes.createdAt));
		expect([note.title, note.bodyMd]).toEqual([`Threads ${odd}`, `Who paid?\u2029${odd}`]);
		const [entityNote] = await db
			.select()
			.from(characterStoryNotes)
			.where(eq(characterStoryNotes.storyId, result.storyId));
		expect(entityNote.notesMd).toBe(`${code}\nLimps.\n\n${odd}`);
		expect(result.notesAttached).toBe(1);
		expect(result.entitiesCreated).toBe(0);
	});

	it('leaves unset settings out of story.md and imports them as unset', async () => {
		const original = await seedStory();
		const files = unzipSync(
			await zipBytes(
				(await buildStoryZip(original, await gatherStory(db, original), noAssets)).entries
			)
		);
		const front = strFromU8(files['halden/story.md']);
		for (const key of [
			'style-notes',
			'language',
			'assistant-preferences',
			'assistant-notes',
			'style-sheet'
		]) {
			expect(front).not.toContain(`${key}:`);
		}
		const result = await runImport(db, universe, parseStoryZip(zipSync(files)));
		const [imported] = await db.select().from(stories).where(eq(stories.id, result.storyId));
		expect(imported).toMatchObject({
			styleNotes: null,
			language: null,
			assistantPreferences: {},
			assistantNotes: null,
			styleSheet: null
		});
	});

	it('resolves merged label names and keeps the first ones in file order', async () => {
		const original = await seedStory();
		const listed = await db
			.insert(tags)
			.values(
				['Fantasy', 'Horror', 'Romance', 'Mystery', 'Grimdark'].map((name) => ({
					kind: 'genre' as const,
					name,
					slug: name.toLowerCase()
				}))
			)
			.returning();
		const id = (name: string) => listed.find((tag) => tag.name === name)!.id;
		await db
			.update(tags)
			.set({ mergedIntoId: id('Fantasy') })
			.where(eq(tags.id, id('Grimdark')));
		const plan = await exportPlan(original);
		// A merged alias and its survivor are one genre; an unknown name takes no slot.
		plan.story.genres = ['Mystery', 'Grimdark', 'Nope', 'Fantasy', 'Romance'];
		plan.story.tags = ['A', 'a', 'B'];
		const result = await runImport(db, universe, plan);
		const view = await storyTagView(db, result.storyId);
		expect(view.genres.map((tag) => tag.name)).toEqual(['Fantasy', 'Mystery', 'Romance']);
		expect(result.problems.some((problem) => problem.startsWith('Only the first'))).toBe(false);

		plan.story.genres = ['Romance', 'Horror', 'Grimdark', 'Mystery'];
		const over = await runImport(db, universe, plan);
		expect((await storyTagView(db, over.storyId)).genres.map((tag) => tag.name)).toEqual([
			'Fantasy',
			'Horror',
			'Romance'
		]);
		expect(over.problems).toContain('Only the first 3 genres were kept.');
	});

	it('counts a merged tag name and its survivor once toward the 20 tags', async () => {
		const original = await seedStory();
		await db.insert(tags).values([
			{ kind: 'tag', name: 'Target', slug: 'target' },
			{ kind: 'tag', name: 'M', slug: 'm' }
		]);
		await pool.query(
			`update tags set merged_into_id = (select id from tags where slug = 'target') where slug = 'm'`
		);
		const plan = await exportPlan(original);
		const nineteen = Array.from({ length: 19 }, (_, i) => `t${i}`);
		plan.story.tags = ['Target', ...nineteen, 'M'];
		const result = await runImport(db, universe, plan);
		expect((await storyTagView(db, result.storyId)).tags).toHaveLength(20);
		expect(result.problems.some((problem) => problem.startsWith('Only the first'))).toBe(false);

		plan.story.tags = ['Target', ...nineteen, 'M', 'Extra'];
		const over = await runImport(db, universe, plan);
		const shown = (await storyTagView(db, over.storyId)).tags.map((tag) => tag.name);
		expect(shown).toHaveLength(20);
		expect(shown).not.toContain('Extra');
		expect(over.problems).toContain('Only the first 20 tags were kept.');
	});

	it('leaves off a removed tag and one merged into a removed tag, and says so', async () => {
		const original = await seedStory();
		await db.insert(tags).values([
			{ kind: 'tag', name: 'Gone', slug: 'gone', removedAt: new Date() },
			{ kind: 'tag', name: 'Alias', slug: 'alias' }
		]);
		await pool.query(
			`update tags set merged_into_id = (select id from tags where slug = 'gone') where slug = 'alias'`
		);
		const plan = await exportPlan(original);
		plan.story.tags = ['Kept', 'Gone', 'Alias'];
		const result = await runImport(db, universe, plan);
		expect((await storyTagView(db, result.storyId)).tags.map((tag) => tag.name)).toEqual(['Kept']);
		const stored = await pool.query(
			`select t.slug from story_tags st join tags t on t.id = st.tag_id where st.story_id = $1`,
			[result.storyId]
		);
		expect(stored.rows.map((row) => row.slug)).toEqual(['kept']);
		expect(result.problems).toEqual(
			expect.arrayContaining([
				'The tag "Gone" was removed by this site\'s moderators, so it was left off.',
				'The tag "Alias" was removed by this site\'s moderators, so it was left off.'
			])
		);
	});

	it('keeps the tags when a merge is undone while the import counts them', async () => {
		const original = await seedStory();
		await db.insert(tags).values([
			{ kind: 'tag', name: 'Target', slug: 'target' },
			{ kind: 'tag', name: 'M', slug: 'm' }
		]);
		await pool.query(
			`update tags set merged_into_id = (select id from tags where slug = 'target') where slug = 'm'`
		);
		const plan = await exportPlan(original);
		const nineteen = Array.from({ length: 19 }, (_, i) => `t${i}`);
		plan.story.tags = ['Target', ...nineteen, 'M'];
		// A moderator undoes the merge after the import's first count of the
		// tags, so a second count sees 21.
		let counts = 0;
		const racing = new Proxy(db, {
			get(target, prop) {
				const value = Reflect.get(target, prop, target);
				if (typeof value !== 'function') return value;
				if (prop !== 'execute') return value.bind(target);
				return async (query: Parameters<Database['execute']>[0]) => {
					const result = await value.call(target, query);
					const text = new PgDialect().sqlToQuery(query as SQL).sql;
					if (text.includes('with recursive chain') && ++counts === 1) {
						await pool.query(`update tags set merged_into_id = null where slug = 'm'`);
					}
					return result;
				};
			}
		});
		const result = await runImport(racing, universe, plan);
		expect(counts).toBeGreaterThan(0);
		const shown = (await storyTagView(db, result.storyId)).tags.map((tag) => tag.name);
		expect(shown).toContain('Target');
		expect(shown).toContain('t0');
	});

	it('keeps a fandom from the universe on export, and does not store it twice on import', async () => {
		const original = await seedStory();
		const [discworld] = await db
			.insert(tags)
			.values({ kind: 'fandom', name: 'Discworld', slug: 'discworld' })
			.returning();
		await db.update(universes).set({ fandomId: discworld.id }).where(eq(universes.id, universe.id));
		const plan = await exportPlan(original);
		expect(plan.story.fandoms).toEqual(['Discworld']);

		const result = await runImport(db, universe, plan);
		const stored = await pool.query('select tag_id from story_tags where story_id = $1', [
			result.storyId
		]);
		expect(stored.rows).toEqual([]);
		const view = await storyTagView(db, result.storyId);
		expect(view.fandoms).toMatchObject([{ name: 'Discworld', inherited: true }]);
	});

	it('imports the same zip twice as two independent stories', async () => {
		const plan = await exportPlan(await seedStory());
		const first = await runImport(db, universe, plan);
		const second = await runImport(db, universe, plan);
		expect(second.storyId).not.toBe(first.storyId);
		expect(second.slug).not.toBe(first.slug);
		const titles = await db.select({ title: stories.title }).from(stories);
		expect(titles.filter((row) => row.title === 'Halden')).toHaveLength(3);
	});

	// Only the story slug index is a clash a fresh pick can fix.
	it('does not try again after a clash other than the slug', async () => {
		let writes = 0;
		const counting = new Proxy(db, {
			get(target, prop) {
				const value = Reflect.get(target, prop, target);
				if (typeof value !== 'function') return value;
				if (prop !== 'transaction') return value.bind(target);
				return (...args: unknown[]) => {
					writes += 1;
					return value.apply(target, args);
				};
			}
		});
		// A scene holds one waiting draft; the parser keeps the first, so only a
		// hand-built plan carries two.
		const draft = {
			scene: { chapter: null, index: 0 },
			brief: 'Go on.',
			targetWords: null,
			pov: null,
			note: null,
			chapterBrief: null,
			source: 'assistant' as const,
			textMd: 'More prose.'
		};
		await expect(
			runImport(counting, universe, {
				story: { title: 'Twice', author: null, brief: null, descriptionMd: '' },
				chapters: [],
				unfiled: [{ title: null, status: null, bodyMd: 'Prose.' }],
				notes: [],
				waitingDrafts: [draft, draft],
				assets: [],
				problems: []
			})
		).rejects.toMatchObject({ cause: { constraint: 'assistant_drafts_open_scene_idx' } });
		expect(writes).toBe(1);
		expect(await db.select().from(stories).where(eq(stories.title, 'Twice'))).toEqual([]);
	});

	it('writes the adult flag and chapter summaries a document plan carries', async () => {
		const result = await runImport(db, universe, {
			story: {
				title: 'Rated',
				author: null,
				brief: null,
				descriptionMd: 'Summary.',
				isAdult: true
			},
			chapters: [
				{
					title: 'One',
					summaryMd: 'What happens.',
					scenes: [{ title: null, status: null, bodyMd: 'Prose.' }]
				}
			],
			unfiled: [],
			notes: [],
			freeformNotes: [
				{
					title: 'Chapter 1 notes',
					bodyMd: 'A note.',
					pinned: false,
					scene: { chapter: 0, index: 0 },
					createdAt: null
				}
			],
			assets: [],
			problems: []
		});
		const [story] = await db.select().from(stories).where(eq(stories.id, result.storyId));
		expect(story.isAdult).toBe(true);
		expect(story.descriptionMd).toBe('Summary.');
		// Imports get a placeholder cover colour like any new story.
		expect(isCoverColor(story.coverColor)).toBe(true);
		const [chapter] = await db.select().from(chapters).where(eq(chapters.storyId, story.id));
		expect(chapter.summaryMd).toBe('What happens.');
		const [scene] = await db.select().from(scenes).where(eq(scenes.storyId, story.id));
		const [note] = await db.select().from(notes).where(eq(notes.storyId, story.id));
		expect(note.sceneId).toBe(scene.id);
	});
});
