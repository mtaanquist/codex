import { chapterRoleOf, type ChapterRole } from '../chapter-role.ts';
import { slugify } from '../slug.ts';
import { and, asc, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { logEvent } from './log.ts';
import { tagsForStories, universeFandom } from './tags.ts';
import { listSeries, storyReadingOrder } from './series.ts';
import {
	assistantDrafts,
	assets,
	chapters,
	characterBookArcs,
	characters,
	characterStoryNotes,
	entityCategories,
	entityRelationships,
	loreEntries,
	loreStoryNotes,
	notes,
	places,
	placeStoryNotes,
	relationTypes,
	sceneMarkers,
	scenes,
	stories,
	storyDrafts,
	universes
} from './db/schema.ts';
import { draftOutline, type DraftContent, type DraftEntityType } from '../drafts.ts';
import { bodyText, toLf } from '../line-endings.ts';
import { findAssetReferences, rewriteAssetReferences } from '../markdown.ts';
import { preferenceLines } from '../assistant-preferences.ts';
import { effectiveAssetConfig, assetStore, type CheckableStore } from './assets.ts';
import { galleryImagesFor } from './entity-gallery.ts';
import { extensionFor } from './media-types.ts';
import { assetEntry, textEntry, type ZipArchive, type ZipEntry } from './zip-stream.ts';
import {
	ENTITY_TYPES,
	entityAliasColumn,
	entityNameColumn,
	entityTable,
	namesByType,
	type EntityType
} from './entity-lookups.ts';

// Story export: a zip of markdown files with YAML front matter, in
// chapter order, with referenced images bundled into assets/ and the
// links rewritten. Markdown in, markdown out; nothing is trapped.
// Runs in the worker too (artifact generation).

// chapter.md's fields. A summary the Assistant wrote is marked so an import
// keeps refreshing it instead of taking it as the writer's own.
function chapterFront(chapter: {
	title: string | null;
	role?: string | null;
	summaryMd?: string | null;
	summaryGeneratedAt?: Date | string | null;
}) {
	return {
		title: chapter.title,
		role: chapter.role ?? null,
		'summary-by': summaryBy(chapter)
	};
}

function summaryBy(row: { summaryMd?: string | null; summaryGeneratedAt?: Date | string | null }) {
	return row.summaryGeneratedAt && row.summaryMd?.trim() ? 'assistant' : null;
}

// Front matter as written: an object goes in as JSON, which is valid YAML.
type Front = Record<string, string | object | null | undefined>;

// The most marker text written for one story.
// shortcut: counted per story and markers past it shrink unsaid, count per archive and list them if anyone reaches it.
const MAX_MARKER_TEXT_CHARS = 5_000_000;

/** What the writer keeps on each scene beside its text, as front matter by scene
 * id. Apart from gatherStory, whose content reviewers and readers are shown too. */
export async function gatherSceneFronts(
	db: Database,
	storyId: string
): Promise<Map<string, Front>> {
	const live = and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt));
	const rows = await db
		.select({
			id: scenes.id,
			bodyMd: scenes.bodyMd,
			summaryMd: scenes.summaryMd,
			summaryGeneratedAt: scenes.summaryGeneratedAt,
			storyTime: scenes.storyTime,
			povCharacterId: scenes.povCharacterId,
			locationId: scenes.locationId,
			charactersPresent: scenes.charactersPresent
		})
		.from(scenes)
		.where(live);
	const markerRows = await db
		.select({
			sceneId: sceneMarkers.sceneId,
			kind: sceneMarkers.kind,
			note: sceneMarkers.bodyMd,
			anchorStart: sceneMarkers.anchorStart,
			anchorEnd: sceneMarkers.anchorEnd,
			resolvedAt: sceneMarkers.resolvedAt
		})
		.from(sceneMarkers)
		.innerJoin(scenes, eq(sceneMarkers.sceneId, scenes.id))
		.where(live)
		.orderBy(asc(sceneMarkers.anchorStart), asc(sceneMarkers.createdAt));
	// Each scene's text as the archive holds it, and how far that moved it.
	const bodies = new Map(
		rows.map((row) => {
			const whole = toLf(row.bodyMd);
			const body = bodyText(whole);
			return [row.id, { body, lead: whole.indexOf(body) }];
		})
	);
	const markers = new Map<string, object[]>();
	let written = 0;
	for (const { sceneId, kind, note, resolvedAt, ...anchor } of markerRows) {
		const scene = bodies.get(sceneId);
		if (!scene) continue; // restored from the trash between the two reads
		const { body, lead } = scene;
		const start = Math.max(0, (anchor.anchorStart ?? 0) - lead);
		// Many markers over a whole long scene would fill the memory with its text:
		// past the limit a marker keeps its place and only the first of its words.
		const longest = written > MAX_MARKER_TEXT_CHARS ? 200 : Infinity;
		const end = Math.max(0, (anchor.anchorEnd ?? 0) - lead);
		const text = body.slice(start, Math.min(end, start + longest));
		written += text.length;
		const placed = text !== '';
		// Nothing left to say: no note, and no words it points at.
		if (!placed && !note) continue;
		const list = markers.get(sceneId) ?? [];
		list.push({
			...(note && { note }),
			...(placed && { text, start }),
			...(kind !== 'todo' && { kind }),
			...(resolvedAt && { resolved: true })
		});
		markers.set(sceneId, list);
	}
	const characterNames = await namesByType(db, 'character', [
		...new Set(
			rows.flatMap((row) => [row.povCharacterId ?? [], row.charactersPresent ?? []].flat())
		)
	]);
	const placeNames = await namesByType(
		db,
		'place',
		rows.flatMap((row) => row.locationId ?? [])
	);
	return new Map(
		rows.map((row) => [
			row.id,
			{
				summary: row.summaryMd,
				'summary-by': summaryBy(row),
				pov: characterNames.get(row.povCharacterId ?? ''),
				location: placeNames.get(row.locationId ?? ''),
				time: row.storyTime,
				characters: (row.charactersPresent ?? []).flatMap((id) => characterNames.get(id) ?? []),
				markers: markers.get(row.id)
			}
		])
	);
}

function frontMatter(fields: Front): string {
	const lines = ['---'];
	for (const [key, value] of Object.entries(fields)) {
		if (value === null || value === undefined || value === '') continue;
		if (Array.isArray(value)) {
			if (value.length === 0) continue;
			lines.push(`${key}:`);
			for (const item of value) lines.push(`  - ${JSON.stringify(item)}`);
			continue;
		}
		lines.push(`${key}: ${JSON.stringify(value)}`);
	}
	lines.push('---', '');
	return lines.join('\n');
}

// Quick details flatten to "Label: value" lines in the front matter list.
function detailLines(details: { label: string; value: string }[]): string[] {
	return details.map((detail) => `${detail.label}: ${detail.value}`);
}

// An image an export bundles: what it is, and a way to read it. Zip and EPUB
// builds open each one only as it is written into the archive, so one image at
// a time is in memory however many the export holds.
export type AssetRef = {
	id: string;
	contentType: string;
	open(): Promise<AsyncIterable<Uint8Array>>;
};
export type AssetLoader = (ids: string[]) => Promise<AssetRef[]>;
// An image read whole, for the PDF, which inlines images into one document.
export type ExportAsset = { id: string; contentType: string; bytes: Uint8Array };

// A ref over bytes already in hand (test loaders, small fixtures).
export function inMemoryAsset(id: string, contentType: string, bytes: Uint8Array): AssetRef {
	return {
		id,
		contentType,
		open: async () =>
			(async function* () {
				yield bytes;
			})()
	};
}

// A ceiling on the image bytes read whole for one PDF. The PDF inlines every
// image into one HTML document, so without a cap a large library can exhaust
// the worker. Past it, the remaining images are left out of the PDF.
const MAX_INLINED_ASSET_BYTES = 256 * 1024 * 1024;

// Reads refs into memory, up to the budget, for the PDF path.
export async function readAssets(
	refs: AssetRef[],
	budget = MAX_INLINED_ASSET_BYTES
): Promise<ExportAsset[]> {
	const read: ExportAsset[] = [];
	let total = 0;
	let skipped = 0;
	for (const ref of refs) {
		if (total >= budget) {
			skipped++;
			continue;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of await ref.open()) chunks.push(Buffer.from(chunk));
		const bytes = Buffer.concat(chunks);
		total += bytes.length;
		read.push({ id: ref.id, contentType: ref.contentType, bytes });
	}
	if (skipped > 0) {
		logEvent('warn', 'export.image_budget', { skipped });
	}
	return read;
}

// The default loader reads from the configured bucket; absent
// configuration it returns nothing and links stay as app paths. Scoped to
// the export owner: only assets they own are bundled, the same rule the
// /assets/[id] owner path enforces. A foreign asset UUID written into prose
// (its own or another account's) resolves to nothing and its link stays an
// app path, so an export never smuggles out images the owner cannot read.
export function bucketAssetLoader(
	db: Database,
	ownerId: string,
	override?: CheckableStore
): AssetLoader {
	return async (ids) => {
		if (ids.length === 0) return [];
		let store = override;
		if (!store) {
			const config = await effectiveAssetConfig(db);
			if (!config) return [];
			store = assetStore(config);
		}
		const bucket = store;
		const rows = await db
			.select({ id: assets.id, storageKey: assets.storageKey, contentType: assets.contentType })
			.from(assets)
			.where(and(inArray(assets.id, ids), eq(assets.ownerId, ownerId)));
		const byId = new Map(rows.map((row) => [row.id, row]));
		// One image gone from the bucket is left out, instead of failing the export.
		for (let i = 0; i < rows.length; i += 20) {
			await Promise.all(
				rows.slice(i, i + 20).map(async ({ id, storageKey }) => {
					if (await bucket.has(storageKey)) return;
					byId.delete(id);
					logEvent('warn', 'export.image_missing', { assetId: id });
				})
			);
		}
		return ids.flatMap((id) => {
			const row = byId.get(id);
			if (!row) return [];
			return [{ id, contentType: row.contentType, open: () => bucket.get(row.storageKey) }];
		});
	};
}

// Wraps a loader so each asset is looked up at most once, for a run that
// builds several files from the same content (an edition's zip, EPUB and PDF).
export function cachedAssetLoader(load: AssetLoader): AssetLoader {
	const cache = new Map<string, AssetRef | null>();
	return async (ids) => {
		const missing = ids.filter((id) => !cache.has(id));
		if (missing.length > 0) {
			const loaded = new Map((await load(missing)).map((asset) => [asset.id, asset]));
			for (const id of missing) cache.set(id, loaded.get(id) ?? null);
		}
		return ids.map((id) => cache.get(id)).filter((asset): asset is AssetRef => !!asset);
	};
}

// A Buffer view over built bytes, for the object store, without copying them.
export function asBuffer(bytes: Uint8Array): Buffer {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export type ExportStory = {
	id: string;
	title: string;
	author: string | null;
	brief: string | null;
	descriptionMd: string | null;
	// Present for a live story; a frozen edition's export leaves it out.
	isAdult?: boolean;
	// The writer's settings for the Assistant, for a live story only: an
	// edition is for readers and never carries them.
	styleNotes?: string | null;
	language?: string | null;
	assistantPreferences?: unknown;
	assistantNotes?: string | null;
	styleSheet?: string | null;
	targetWords?: number | null;
	deadline?: string | null;
	pageSetup?: unknown;
};

// The content the builders consume: a live story gathered from the database,
// or a published edition's frozen prose converted to the same shape. Keeping
// the builders pure over this lets both paths share them.
export type ExportScene = {
	// Present for live scenes; frozen editions do not carry scene ids.
	id?: string;
	chapterId: string | null;
	title: string | null;
	status?: string | null;
	bodyMd: string;
};
// A story-scoped note overlay on a universe entity. The id only seeds the
// filename slug when the name does not.
type ExportNote = {
	id: string;
	kind: 'character' | 'place' | 'lore';
	name: string;
	notesMd: string;
};
// A freeform writer note, for the working archive.
type ExportFreeformNote = {
	id: string;
	title: string | null;
	bodyMd: string;
	pinned: boolean;
	sceneId: string | null;
	createdAt: Date;
};
export type StoryContent = {
	// Summaries are absent for frozen editions, which keep none.
	chapters: {
		id: string;
		title: string | null;
		role?: ChapterRole | null;
		summaryMd?: string | null;
		summaryGeneratedAt?: Date | null;
	}[];
	scenes: ExportScene[];
	// Both absent for frozen editions: notes are working material, not manuscript.
	notes?: ExportNote[];
	freeformNotes?: ExportFreeformNote[];
	// Saved drafts, for the working archive only.
	drafts?: ExportDraft[];
	// The story's genres, warnings, fandoms and tags, for a live story.
	labels?: { kind: string; name: string }[];
	// The series a live story is in and its reading number there; set by the
	// single-story export only.
	series?: StorySeries | null;
	// From gatherSceneFronts, for the writer's own archives only.
	sceneFronts?: Map<string, Front>;
};

// A story's series in story.md, for people reading the archive: the title,
// the reading number, and in a universe archive the series file, which tells
// apart two series with the same title.
type StorySeries = { title: string; number: number; file?: string };

// The story.md front matter: what the story is, and how it is labelled for
// readers, so an export round-trips the labels too.
function storyFront(
	story: ExportStory,
	labels: { kind: string; name: string }[] = [],
	series: StorySeries | null = null
) {
	// Includes the fandom the story gets from its universe, so a story exported
	// on its own keeps it; an import into a universe with that fandom does not
	// store it on the story again.
	const names = (kind: string) => labels.filter((tag) => tag.kind === kind).map((tag) => tag.name);
	return {
		title: story.title,
		author: story.author,
		brief: story.brief,
		adult: story.isAdult ? 'true' : null,
		genres: names('genre'),
		'content-warnings': names('warning'),
		fandoms: names('fandom'),
		tags: names('tag'),
		series: series?.title,
		'series-position': series ? String(series.number) : null,
		'series-file': series?.file,
		'target-words': story.targetWords ? String(story.targetWords) : null,
		deadline: story.deadline,
		'page-setup':
			Object.keys(story.pageSetup ?? {}).length > 0 ? (story.pageSetup as object) : null,
		...assistantFront(story)
	};
}

// The language and Assistant settings a story or universe.md carries, each
// left out when not set. Notes stay one JSON-quoted line however many lines
// they hold; the importer reads them back as typed.
function assistantFront(owner: {
	styleNotes?: string | null;
	language?: string | null;
	assistantPreferences?: unknown;
	assistantNotes?: string | null;
	styleSheet?: string | null;
}) {
	return {
		'style-notes': owner.styleNotes,
		language: owner.language,
		'assistant-preferences': preferenceLines(owner.assistantPreferences),
		'assistant-notes': owner.assistantNotes,
		'style-sheet': owner.styleSheet
	};
}

// A saved draft as the archives carry it: a folder under drafts/ holding the
// story as it was, worldbuilding included.
export type ExportDraft = {
	id: string;
	label: string;
	noteMd: string | null;
	createdAt: Date;
	content: DraftContent;
};

export async function gatherDrafts(db: Database, storyId: string): Promise<ExportDraft[]> {
	return db
		.select({
			id: storyDrafts.id,
			label: storyDrafts.label,
			noteMd: storyDrafts.noteMd,
			createdAt: storyDrafts.createdAt,
			content: storyDrafts.content
		})
		.from(storyDrafts)
		.where(eq(storyDrafts.storyId, storyId))
		.orderBy(asc(storyDrafts.createdAt));
}

export async function gatherStory(db: Database, story: ExportStory): Promise<StoryContent> {
	const chapterList = await db
		.select({
			id: chapters.id,
			title: chapters.title,
			role: chapters.role,
			summaryMd: chapters.summaryMd,
			summaryGeneratedAt: chapters.summaryGeneratedAt
		})
		.from(chapters)
		.where(eq(chapters.storyId, story.id))
		.orderBy(asc(chapters.position));
	const sceneList = await db
		.select({
			id: scenes.id,
			chapterId: scenes.chapterId,
			title: scenes.title,
			status: scenes.status,
			bodyMd: scenes.bodyMd
		})
		.from(scenes)
		.where(and(eq(scenes.storyId, story.id), isNull(scenes.deletedAt)))
		.orderBy(asc(scenes.globalPosition));
	return {
		chapters: chapterList,
		scenes: sceneList,
		notes: await gatherStoryNotes(db, story.id),
		freeformNotes: await gatherStoryFreeformNotes(db, story.id),
		labels: (await tagsForStories(db, [story.id])).get(story.id) ?? []
	};
}

async function gatherStoryFreeformNotes(
	db: Database,
	storyId: string
): Promise<ExportFreeformNote[]> {
	return db
		.select({
			id: notes.id,
			title: notes.title,
			bodyMd: notes.bodyMd,
			pinned: notes.pinned,
			sceneId: notes.sceneId,
			createdAt: notes.createdAt
		})
		.from(notes)
		.where(eq(notes.storyId, storyId))
		.orderBy(asc(notes.createdAt));
}

async function gatherStoryNotes(db: Database, storyId: string): Promise<ExportNote[]> {
	const characterNotes = await db
		.select({ id: characters.id, name: characters.name, notesMd: characterStoryNotes.notesMd })
		.from(characterStoryNotes)
		.innerJoin(characters, eq(characterStoryNotes.characterId, characters.id))
		.where(
			and(
				eq(characterStoryNotes.storyId, storyId),
				ne(characterStoryNotes.notesMd, ''),
				isNull(characters.deletedAt)
			)
		)
		.orderBy(asc(characters.name));
	const placeNotes = await db
		.select({ id: places.id, name: places.name, notesMd: placeStoryNotes.notesMd })
		.from(placeStoryNotes)
		.innerJoin(places, eq(placeStoryNotes.placeId, places.id))
		.where(
			and(
				eq(placeStoryNotes.storyId, storyId),
				ne(placeStoryNotes.notesMd, ''),
				isNull(places.deletedAt)
			)
		)
		.orderBy(asc(places.name));
	const loreNotes = await db
		.select({ id: loreEntries.id, name: loreEntries.title, notesMd: loreStoryNotes.notesMd })
		.from(loreStoryNotes)
		.innerJoin(loreEntries, eq(loreStoryNotes.loreEntryId, loreEntries.id))
		.where(
			and(
				eq(loreStoryNotes.storyId, storyId),
				ne(loreStoryNotes.notesMd, ''),
				isNull(loreEntries.deletedAt)
			)
		)
		.orderBy(asc(loreEntries.title));
	return [
		...characterNotes.map((note) => ({ ...note, kind: 'character' as const })),
		...placeNotes.map((note) => ({ ...note, kind: 'place' as const })),
		...loreNotes.map((note) => ({ ...note, kind: 'lore' as const }))
	];
}

// The universe archive's folder and front-matter keys per entity type.
const ARCHIVE_LAYOUT = {
	character: { dir: 'characters', nameKey: 'name', tagsKey: 'aliases' },
	place: { dir: 'places', nameKey: 'name', tagsKey: 'aliases' },
	lore_entry: { dir: 'lore', nameKey: 'title', tagsKey: 'keywords' }
} as const satisfies Record<EntityType, { dir: string; nameKey: string; tagsKey: string }>;

// Subdirectory per note kind, matching the universe archive's layout.
const NOTE_DIRS = { character: 'characters', place: 'places', lore: 'lore' } as const;

// Distinct names within one directory: slugify's fallback only covers an
// EMPTY slug, so same-slugging names ("Jon" and "Jon.") would otherwise
// silently overwrite each other in the zip. First taker keeps the bare
// name; the rest suffix -2, -3, ...
function uniqueNamer(): (base: string) => string {
	const used = new Set<string>();
	return (base) => {
		let name = base;
		let n = 2;
		while (used.has(name)) name = `${base}-${n++}`;
		used.add(name);
		return name;
	};
}

// Tells the writer which images the text links to are not in the archive.
function missingImages(root: string, wanted: string[], loaded: AssetRef[]): ZipEntry[] {
	const found = new Set(loaded.map((asset) => asset.id));
	const missing = wanted.filter((id) => !found.has(id));
	if (missing.length === 0) return [];
	const text =
		'These images could not be read from storage and are not in this archive.\n' +
		'Search the files for an id to see where the image belongs.\n\n';
	return [textEntry(`${root}missing-images.txt`, text + missing.join('\n') + '\n')];
}

export async function buildStoryZip(
	story: ExportStory,
	content: StoryContent,
	loadAssets: AssetLoader
): Promise<ZipArchive> {
	const {
		chapters: chapterList,
		scenes: sceneList,
		notes: noteList = [],
		freeformNotes: freeformList = [],
		drafts: draftList = []
	} = content;

	const root = slugify(story.title, 'story');
	const draftDocList = draftFolders(draftList, `${root}/drafts`);
	const referenced = [
		...new Set([
			...findAssetReferences(story.descriptionMd ?? ''),
			...[...(content.sceneFronts?.values() ?? [])].flatMap(summaryAssets),
			...sceneList.flatMap((scene) => findAssetReferences(scene.bodyMd)),
			...chapterList.flatMap((chapter) => findAssetReferences(chapter.summaryMd ?? '')),
			...noteList.flatMap((note) => findAssetReferences(note.notesMd)),
			...freeformList.flatMap((note) => findAssetReferences(note.bodyMd)),
			...docAssets(draftDocList)
		])
	];
	const loaded = await loadAssets(referenced);
	const assetPath = new Map(
		loaded.map((asset) => [asset.id, `assets/${asset.id}.${extensionFor(asset.contentType)}`])
	);

	const entries: ZipEntry[] = [];
	entries.push(
		textEntry(
			`${root}/story.md`,
			frontMatter(storyFront(story, content.labels, content.series)) +
				rewriteAssetReferences(story.descriptionMd ?? '', (id) =>
					assetPath.has(id) ? assetPath.get(id)! : `/assets/${id}`
				)
		)
	);

	// Each scene's file path under the root, so notebook notes can name the
	// scene they hang off in a form the importer resolves.
	const scenePaths = new Map<string, string>();
	const sceneFile = (scene: (typeof sceneList)[number], index: number, dir: string) => {
		const name = `${String(index + 1).padStart(2, '0')}-${slugify(scene.title, 'scene')}.md`;
		if (scene.id) scenePaths.set(scene.id, `${dir}/${name}`);
		// Bundled assets get relative links; unbundled ones keep app paths.
		const up = '../'.repeat(dir.split('/').length);
		const body = rewriteAssetReferences(scene.bodyMd, (id) =>
			assetPath.has(id) ? `${up}${assetPath.get(id)}` : `/assets/${id}`
		);
		entries.push(
			textEntry(
				`${root}/${dir}/${name}`,
				frontMatter({
					title: scene.title,
					status: scene.status,
					...content.sceneFronts?.get(scene.id ?? '')
				}) + body
			)
		);
	};

	chapterList.forEach((chapter, chapterIndex) => {
		const dir = `chapters/${String(chapterIndex + 1).padStart(2, '0')}-${slugify(chapter.title, 'chapter')}`;
		// Carries the chapter's exact title (the folder name is only a slug)
		// and summary, and keeps empty chapters present in the archive.
		const up = '../'.repeat(dir.split('/').length);
		const summary = rewriteAssetReferences(chapter.summaryMd ?? '', (id) =>
			assetPath.has(id) ? `${up}${assetPath.get(id)}` : `/assets/${id}`
		);
		entries.push(
			textEntry(`${root}/${dir}/chapter.md`, frontMatter(chapterFront(chapter)) + summary)
		);
		sceneList
			.filter((scene) => scene.chapterId === chapter.id)
			.forEach((scene, sceneIndex) => sceneFile(scene, sceneIndex, dir));
	});
	sceneList
		.filter((scene) => scene.chapterId === null)
		.forEach((scene, sceneIndex) => sceneFile(scene, sceneIndex, 'unfiled'));

	const noteNamers = {
		character: uniqueNamer(),
		place: uniqueNamer(),
		lore: uniqueNamer()
	};
	for (const note of noteList) {
		const dir = `notes/${NOTE_DIRS[note.kind]}`;
		const up = '../'.repeat(dir.split('/').length);
		const body = rewriteAssetReferences(note.notesMd, (id) =>
			assetPath.has(id) ? `${up}${assetPath.get(id)}` : `/assets/${id}`
		);
		entries.push(
			textEntry(
				`${root}/${dir}/${noteNamers[note.kind](slugify(note.name, note.id))}.md`,
				frontMatter({ name: note.name, kind: note.kind }) + body
			)
		);
	}

	const freeformNamer = uniqueNamer();
	for (const note of freeformList) {
		const up = '../'.repeat('notebook'.split('/').length);
		const body = rewriteAssetReferences(note.bodyMd, (id) =>
			assetPath.has(id) ? `${up}${assetPath.get(id)}` : `/assets/${id}`
		);
		entries.push(
			textEntry(
				`${root}/notebook/${freeformNamer(slugify(note.title ?? '', note.id))}.md`,
				frontMatter({
					title: note.title,
					pinned: note.pinned ? 'true' : null,
					scene: note.sceneId ? scenePaths.get(note.sceneId) : null,
					created: note.createdAt.toISOString()
				}) + body
			)
		);
	}

	// Draft docs carry full paths from the zip root, so their links climb back
	// to root/assets rather than to the top.
	entries.push(
		...docEntries(draftDocList, (id) => (assetPath.has(id) ? `${root}/${assetPath.get(id)}` : null))
	);

	for (const asset of loaded) {
		entries.push(assetEntry(`${root}/${assetPath.get(asset.id)!}`, asset));
	}
	entries.push(...missingImages(`${root}/`, referenced, loaded));

	return { filename: `${root}.zip`, entries };
}

// One document destined for the account archive, gathered before any assets
// are loaded so references can be rewritten in a second pass. Docs without
// front matter (relationships, reviews) carry their heading in the body.
type Doc = {
	dir: string;
	name: string;
	front?: Front;
	body: string;
	// An image of the doc's own, linked in the front matter under coverKey.
	coverId?: string | null;
	coverKey?: string;
};

// Review threads for the account export, gathered by an injected loader so
// the review module (whose import closure is not worker-safe) stays out of
// this file's; the worker imports the builders for edition artifacts.
export type ExportReviewThread = {
	sceneTitle: string | null;
	resolved: boolean;
	// The text the thread points at in the current scene body; null for
	// whole-scene comments and for anchors that no longer fit.
	excerpt: string | null;
	anchorLost: boolean;
	// Lost because that part of the scene could not be compared with the
	// version the thread was made on, not because the words are gone.
	anchorNotSought?: boolean;
	// What a lost anchor pointed at when the thread was made.
	originalText?: string | null;
	comments: { authorName: string; isOwner: boolean; createdAt: Date; body: string }[];
};
export type ReviewLoader = (storyId: string) => Promise<ExportReviewThread[]>;

function reviewsMarkdown(threads: ExportReviewThread[]): string {
	const lines = ['# Review feedback', ''];
	for (const thread of threads) {
		const state = thread.resolved ? 'resolved' : 'open';
		lines.push(`## ${thread.sceneTitle ?? 'Untitled scene'} (${state})`, '');
		const quote = (text: string) => {
			for (const excerptLine of text.split('\n')) lines.push(`> ${excerptLine}`);
		};
		if (thread.excerpt) {
			quote(thread.excerpt);
		} else if (thread.anchorLost) {
			lines.push(
				thread.anchorNotSought
					? '> This could not be checked against the current text.'
					: '> The text this thread pointed at has since changed.'
			);
			if (thread.originalText) {
				lines.push('>', '> It read:', '>');
				quote(thread.originalText);
			}
		} else {
			lines.push('> On the whole scene.');
		}
		lines.push('');
		for (const comment of thread.comments) {
			const role = comment.isOwner ? 'author' : 'reviewer';
			const date = comment.createdAt.toISOString().slice(0, 10);
			lines.push(`${comment.authorName} (${role}), ${date}:`, '', comment.body.trim(), '');
		}
	}
	return lines.join('\n');
}

// Everything one account owns, as a single markdown archive: every universe
// with its characters, places, lore, and relationships, and every story's
// chapters, scenes, and story notes, with referenced images and covers
// bundled and links rewritten. This is the "export first" safety net before
// account deletion, so review feedback rides along when a loader is given,
// and so do the account's waiting drafts.
export async function buildAccountExport(
	db: Database,
	userId: string,
	loadAssets: AssetLoader,
	loadReviews?: ReviewLoader
): Promise<ZipArchive> {
	const docs: Doc[] = [];
	const universeList = await db
		.select()
		.from(universes)
		.where(and(eq(universes.ownerId, userId), isNull(universes.deletedAt)))
		.orderBy(asc(universes.createdAt));

	const uName = uniqueNamer();
	for (const universe of universeList) {
		const uDir = `universes/${uName(slugify(universe.name, universe.id))}`;
		docs.push(...(await gatherUniverseDocs(db, universe, uDir, loadReviews, userId)));
	}
	// Notes that belong to no story or universe.
	const looseNotes = await db
		.select({ id: notes.id, title: notes.title, bodyMd: notes.bodyMd })
		.from(notes)
		.where(and(eq(notes.ownerId, userId), isNull(notes.universeId)))
		.orderBy(asc(notes.createdAt));
	docs.push(...notebookDocs(looseNotes, 'notebook'));
	return packDocs(docs, loadAssets, 'codex-export.zip');
}

/** One universe's archive: characters/, places/, lore/, and a folder per
 * story, rooted at the top of the zip. */
export async function buildUniverseExport(
	db: Database,
	universe: typeof universes.$inferSelect,
	loadAssets: AssetLoader
): Promise<ZipArchive> {
	const docs = await gatherUniverseDocs(db, universe, '.');
	return packDocs(docs, loadAssets, `${slugify(universe.name, universe.id)}.zip`);
}

async function gatherUniverseDocs(
	db: Database,
	universe: typeof universes.$inferSelect,
	uDir: string,
	loadReviews?: ReviewLoader,
	// The account whose waiting drafts ride along; the account export only.
	waitingDraftsOf?: string
): Promise<Doc[]> {
	const docs: Doc[] = [];
	{
		docs.push({
			dir: uDir,
			name: 'universe.md',
			front: {
				name: universe.name,
				fandom: (await universeFandom(db, universe.id))?.name ?? null,
				...assistantFront(universe)
			},
			body: universe.descriptionMd ?? ''
		});

		// Universe-scoped freeform notes (story notes ride with their stories).
		const universeNoteRows = await db
			.select({ id: notes.id, title: notes.title, bodyMd: notes.bodyMd })
			.from(notes)
			.where(and(eq(notes.universeId, universe.id), isNull(notes.storyId)))
			.orderBy(asc(notes.createdAt));
		docs.push(...notebookDocs(universeNoteRows, `${uDir}/notebook`));

		const categories = new Map(
			(
				await db
					.select({ id: entityCategories.id, name: entityCategories.name })
					.from(entityCategories)
					.where(eq(entityCategories.universeId, universe.id))
			).map((c) => [c.id, c.name])
		);
		const categoryName = (id: string | null) => (id ? (categories.get(id) ?? null) : null);

		for (const type of ENTITY_TYPES) {
			const table = entityTable(type);
			const name = entityNameColumn(table);
			const rows = await db
				.select({
					id: table.id,
					name,
					tags: entityAliasColumn(table),
					categoryId: table.categoryId,
					badgeColor: table.badgeColor,
					badgeAssetId: table.badgeAssetId,
					details: table.details,
					summaryMd: table.summaryMd,
					bodyMd: table.bodyMd
				})
				.from(table)
				.where(and(eq(table.universeId, universe.id), isNull(table.deletedAt)))
				.orderBy(asc(name));
			const { dir, nameKey, tagsKey } = ARCHIVE_LAYOUT[type];
			const fileName = uniqueNamer();
			const galleries = await galleryImagesFor(
				db,
				rows.map((row) => row.id)
			);
			const arcs = type === 'character' ? await characterArcs(db, universe.id) : null;
			for (const row of rows) {
				docs.push({
					dir: `${uDir}/${dir}`,
					name: `${fileName(slugify(row.name, row.id))}.md`,
					front: {
						[nameKey]: row.name,
						[tagsKey]: row.tags.length ? row.tags.join(', ') : null,
						category: categoryName(row.categoryId),
						'badge-color': row.badgeColor,
						details: detailLines(row.details),
						...arcs?.get(row.id)
					},
					coverId: row.badgeAssetId,
					coverKey: 'badge-image',
					body: [joinBody(row.summaryMd, row.bodyMd), galleryMarkdown(galleries.get(row.id))]
						.filter(Boolean)
						.join('\n\n')
				});
			}
		}

		// One file per series, named apart like story folders; each story.md
		// names its series file as well as the title.
		const seriesOf = new Map<string, StorySeries>();
		const seriesFile = uniqueNamer();
		for (const row of await listSeries(db, universe.id)) {
			const name = `${seriesFile(slugify(row.title, row.id))}.md`;
			docs.push({
				dir: `${uDir}/series`,
				name,
				front: { title: row.title },
				body: row.descriptionMd ?? ''
			});
			for (const member of row.stories) {
				seriesOf.set(member.id, {
					title: row.title,
					number: member.number,
					file: `series/${name}`
				});
			}
		}

		const storyList = await db
			.select()
			.from(stories)
			.where(and(eq(stories.universeId, universe.id), isNull(stories.deletedAt)))
			.orderBy(storyReadingOrder());
		const storyFolder = uniqueNamer();
		const storyTagNames = await tagsForStories(
			db,
			storyList.map((story) => story.id)
		);
		for (const story of storyList) {
			const sDir = `${uDir}/stories/${storyFolder(slugify(story.title, story.id))}`;
			docs.push({
				dir: sDir,
				name: 'story.md',
				front: storyFront(story, storyTagNames.get(story.id), seriesOf.get(story.id)),
				body: story.descriptionMd ?? '',
				coverId: story.coverAssetId
			});
			const {
				chapters: chapterList,
				scenes: sceneList,
				notes: noteList = []
			} = await gatherStory(db, story);
			const sceneFronts = await gatherSceneFronts(db, story.id);
			// Scene paths relative to the story folder, as the importer reads a
			// notebook note's scene.
			const scenePaths = new Map<string, string>();
			const addScene = (scene: (typeof sceneList)[number], index: number, dir: string) => {
				const name = `${String(index + 1).padStart(2, '0')}-${slugify(scene.title, 'scene')}.md`;
				if (scene.id) scenePaths.set(scene.id, `${dir.slice(sDir.length + 1)}/${name}`);
				docs.push({
					dir,
					name,
					front: {
						title: scene.title,
						status: scene.status,
						...sceneFronts.get(scene.id ?? '')
					},
					body: scene.bodyMd
				});
			};
			chapterList.forEach((chapter, ci) => {
				const dir = `${sDir}/chapters/${String(ci + 1).padStart(2, '0')}-${slugify(chapter.title, 'chapter')}`;
				docs.push({
					dir,
					name: 'chapter.md',
					front: chapterFront(chapter),
					body: chapter.summaryMd ?? ''
				});
				sceneList
					.filter((s) => s.chapterId === chapter.id)
					.forEach((s, si) => addScene(s, si, dir));
			});
			sceneList
				.filter((s) => s.chapterId === null)
				.forEach((s, si) => addScene(s, si, `${sDir}/unfiled`));
			const storyNoteNamers = {
				character: uniqueNamer(),
				place: uniqueNamer(),
				lore: uniqueNamer()
			};
			for (const note of noteList) {
				docs.push({
					dir: `${sDir}/notes/${NOTE_DIRS[note.kind]}`,
					name: `${storyNoteNamers[note.kind](slugify(note.name, note.id))}.md`,
					front: { name: note.name, kind: note.kind },
					body: note.notesMd
				});
			}
			// This story's freeform notes.
			const storyNoteRows = await db
				.select({
					id: notes.id,
					title: notes.title,
					bodyMd: notes.bodyMd,
					pinned: notes.pinned,
					sceneId: notes.sceneId
				})
				.from(notes)
				.where(eq(notes.storyId, story.id))
				.orderBy(asc(notes.createdAt));
			docs.push(...notebookDocs(storyNoteRows, `${sDir}/notebook`, (id) => scenePaths.get(id)));
			docs.push(...draftFolders(await gatherDrafts(db, story.id), `${sDir}/drafts`));
			const storyRelationships = await gatherRelationships(db, universe.id, story.id);
			if (storyRelationships) {
				docs.push({ dir: sDir, name: 'relationships.md', body: storyRelationships });
			}
			if (waitingDraftsOf) {
				docs.push(...(await waitingDraftDocs(db, story.id, waitingDraftsOf, scenePaths, sDir)));
			}
			if (loadReviews) {
				const threads = await loadReviews(story.id);
				if (threads.length > 0) {
					docs.push({ dir: sDir, name: 'reviews.md', body: reviewsMarkdown(threads) });
				}
			}
		}

		const relationshipsMd = await gatherRelationships(db, universe.id);
		if (relationshipsMd) {
			docs.push({ dir: uDir, name: 'relationships.md', body: relationshipsMd });
		}
	}
	return docs;
}

// The Assistant's arc summaries, by character: across the universe, and up to one book.
async function characterArcs(db: Database, universeId: string): Promise<Map<string, Front>> {
	const arcs = await db
		.select({ id: characters.id, arc: characters.arcSummaryMd })
		.from(characters)
		.where(and(eq(characters.universeId, universeId), isNotNull(characters.arcSummaryMd)));
	const books = await db
		.select({
			id: characterBookArcs.characterId,
			story: stories.title,
			arc: characterBookArcs.arcMd
		})
		.from(characterBookArcs)
		.innerJoin(stories, eq(characterBookArcs.storyId, stories.id))
		.where(and(eq(stories.universeId, universeId), isNull(stories.deletedAt)))
		.orderBy(storyReadingOrder());
	const fronts = new Map<string, Front>(arcs.map(({ id, arc }) => [id, { arc }]));
	for (const { id, ...book } of books) {
		const front = fronts.get(id) ?? {};
		fronts.set(id, { ...front, 'book-arcs': [...((front['book-arcs'] as object[]) ?? []), book] });
	}
	return fronts;
}

// A writer's undecided drafts on a story's scenes, one file each under
// waiting-drafts/, naming its scene by path as the importer reads it. A draft
// still being written is left out: there is nothing to read yet.
async function waitingDraftDocs(
	db: Database,
	storyId: string,
	userId: string,
	scenePaths: Map<string, string>,
	sDir: string
): Promise<Doc[]> {
	const rows = await db
		.select({
			sceneId: assistantDrafts.sceneId,
			brief: assistantDrafts.brief,
			targetWords: assistantDrafts.targetWords,
			pov: assistantDrafts.pov,
			note: assistantDrafts.note,
			chapterBrief: assistantDrafts.chapterBrief,
			textMd: assistantDrafts.textMd,
			source: assistantDrafts.source
		})
		.from(assistantDrafts)
		.where(
			and(
				eq(assistantDrafts.storyId, storyId),
				eq(assistantDrafts.userId, userId),
				eq(assistantDrafts.status, 'ready')
			)
		)
		.orderBy(asc(assistantDrafts.createdAt));
	const namer = uniqueNamer();
	return rows.flatMap((row) => {
		// A scene in the trash has no path, and its draft waits on nothing.
		const scene = row.sceneId ? scenePaths.get(row.sceneId) : undefined;
		if (!scene) return [];
		const stem = scene
			.replace(/^chapters\//, '')
			.replace(/\.md$/, '')
			.replace(/\//g, '-');
		return [
			{
				dir: `${sDir}/waiting-drafts`,
				name: `${namer(stem)}.md`,
				front: {
					scene,
					brief: row.brief,
					words: String(row.targetWords),
					pov: row.pov,
					note: row.note,
					'chapter-brief': row.chapterBrief,
					source: row.source
				},
				body: row.textMd
			}
		];
	});
}

// Every relationship in the universe, or those that hold in one story only, once
// each in its forward direction, as one readable markdown list.
async function gatherRelationships(
	db: Database,
	universeId: string,
	storyId?: string
): Promise<string | null> {
	const rows = await db
		.select({
			fromType: entityRelationships.fromType,
			fromId: entityRelationships.fromId,
			toType: entityRelationships.toType,
			toId: entityRelationships.toId,
			notesMd: entityRelationships.notesMd,
			label: relationTypes.forwardLabel
		})
		.from(entityRelationships)
		.innerJoin(relationTypes, eq(entityRelationships.relationTypeId, relationTypes.id))
		.where(
			and(
				eq(entityRelationships.universeId, universeId),
				storyId ? eq(entityRelationships.storyId, storyId) : isNull(entityRelationships.storyId)
			)
		)
		.orderBy(asc(relationTypes.sortOrder), asc(entityRelationships.createdAt));
	if (rows.length === 0) return null;

	const names: Record<EntityType, Map<string, string>> = {
		character: new Map(),
		place: new Map(),
		lore_entry: new Map()
	};
	for (const type of ['character', 'place', 'lore_entry'] as const) {
		const ids = [
			...new Set(
				rows.flatMap((row) => [
					...(row.fromType === type ? [row.fromId] : []),
					...(row.toType === type ? [row.toId] : [])
				])
			)
		];
		names[type] = await namesByType(db, type, ids);
	}

	// One to an entry in the trash stays out with it.
	const shown = rows.filter(
		(row) =>
			names[row.fromType as EntityType].has(row.fromId) &&
			names[row.toType as EntityType].has(row.toId)
	);
	if (shown.length === 0) return null;

	const kindLabel: Record<EntityType, string> = {
		character: 'character',
		place: 'place',
		lore_entry: 'lore'
	};
	const side = (type: string, id: string) => {
		const entityType = type as EntityType;
		return `${names[entityType].get(id)} (${kindLabel[entityType]})`;
	};
	const lines = ['# Relationships', ''];
	for (const row of shown) {
		lines.push(
			`- ${side(row.fromType, row.fromId)} - ${row.label} - ${side(row.toType, row.toId)}`
		);
		const note = row.notesMd?.trim();
		if (note) for (const noteLine of note.split('\n')) lines.push(`  ${noteLine}`);
	}
	return lines.join('\n') + '\n';
}

async function packDocs(
	docs: Doc[],
	loadAssets: AssetLoader,
	filename: string
): Promise<ZipArchive> {
	// Collect every referenced and cover asset, load once, then write each doc
	// with links rewritten relative to its own depth.
	const referenced = docAssets(docs);
	const loaded = await loadAssets(referenced);
	const assetPath = new Map(
		loaded.map((a) => [a.id, `assets/${a.id}.${extensionFor(a.contentType)}`])
	);

	const entries: ZipEntry[] = docEntries(docs, (id) => assetPath.get(id) ?? null);
	for (const asset of loaded) {
		entries.push(assetEntry(assetPath.get(asset.id)!, asset));
	}
	entries.push(...missingImages('', referenced, loaded));
	if (docs.length === 0)
		entries.push(textEntry('README.md', '# Codex export\n\nThere is no content here yet.\n'));

	return { filename, entries };
}

// An entity's gallery as a section of its file: each image linked (so the
// export bundles it), with its caption and description. Empty when it has no
// images.
export function galleryMarkdown(
	images: { id: string; caption: string; descriptionMd: string }[] | undefined
): string {
	if (!images?.length) return '';
	const parts = ['## Gallery'];
	for (const image of images) {
		// A trailing backslash would escape the closing bracket.
		const alt = image.caption.replace(/[[\]\n]/g, ' ').replace(/\\/g, '\\\\');
		const lines = [`![${alt}](/assets/${image.id})`];
		if (image.caption) lines.push(`*${escapeEmphasis(image.caption)}*`);
		if (image.descriptionMd) lines.push(image.descriptionMd);
		parts.push(lines.join('\n\n'));
	}
	return parts.join('\n\n');
}

// A caption inside *...* with the characters that would end or nest the
// emphasis escaped.
function escapeEmphasis(text: string): string {
	return text.replace(/[\\*_`]/g, (char) => `\\${char}`);
}

function joinBody(summaryMd: string | null, bodyMd: string): string {
	return [summaryMd?.trim(), bodyMd.trim()].filter(Boolean).join('\n\n');
}

// Freeform notes as archive docs under a notebook/ folder, one file each.
// Pinning and the scene a note hangs off are written when the rows carry
// them; scenePath gives that scene's file path, as the importer reads it.
function notebookDocs(
	rows: {
		id: string;
		title: string | null;
		bodyMd: string;
		pinned?: boolean;
		sceneId?: string | null;
	}[],
	dir: string,
	scenePath?: (sceneId: string) => string | undefined
): Doc[] {
	const namer = uniqueNamer();
	return rows.map((note) => ({
		dir,
		name: `${namer(slugify(note.title ?? '', note.id))}.md`,
		front: {
			title: note.title,
			pinned: note.pinned ? 'true' : null,
			scene: note.sceneId ? (scenePath?.(note.sceneId) ?? null) : null
		},
		body: note.bodyMd
	}));
}

// The images in a scene's summary, which its front matter carries with app links.
function summaryAssets(front: Front | null | undefined): string[] {
	return typeof front?.summary === 'string' ? findAssetReferences(front.summary) : [];
}

// Every image a set of docs points at, covers included.
function docAssets(docs: Doc[]): string[] {
	const referenced = new Set<string>();
	for (const doc of docs) {
		findAssetReferences(doc.body).forEach((id) => referenced.add(id));
		summaryAssets(doc.front).forEach((id) => referenced.add(id));
		if (doc.coverId) referenced.add(doc.coverId);
	}
	return [...referenced];
}

// Docs as zip entries, each image link rewritten relative to the doc's own
// depth. assetFile gives a bundled image's path from the zip root, or null
// to keep the app path.
function docEntries(docs: Doc[], assetFile: (id: string) => string | null): ZipEntry[] {
	return docs.map((doc) => {
		// A '.' base (the single-universe export) roots files at the top of
		// the zip; drop it from paths and depth alike.
		const parts = doc.dir.split('/').filter((part) => part && part !== '.');
		const up = '../'.repeat(parts.length);
		const linkFor = (id: string) => {
			const file = assetFile(id);
			return file ? `${up}${file}` : `/assets/${id}`;
		};
		let head = '';
		if (doc.front) {
			const front = { ...doc.front };
			if (doc.coverId && assetFile(doc.coverId))
				front[doc.coverKey ?? 'cover'] = linkFor(doc.coverId);
			head = frontMatter(front);
		}
		return textEntry(
			[...parts, doc.name].join('/'),
			head + rewriteAssetReferences(doc.body, linkFor)
		);
	});
}

const DRAFT_ENTITY_LAYOUT: Record<DraftEntityType, (typeof ARCHIVE_LAYOUT)[EntityType]> =
	ARCHIVE_LAYOUT;
const DRAFT_NOTE_DIRS: Record<DraftEntityType, string> = {
	character: NOTE_DIRS.character,
	place: NOTE_DIRS.place,
	lore_entry: NOTE_DIRS.lore
};

// Each saved draft as its own folder: a draft.md naming it, then the story
// laid out like the live archive (story.md, chapters/, unfiled/, notebook/,
// notes/), plus the worldbuilding as it was (characters/, places/, lore/,
// relationships.md).
function draftFolders(drafts: ExportDraft[], base: string): Doc[] {
	const folder = uniqueNamer();
	return drafts.flatMap((draft) =>
		draftDocs(draft, `${base}/${folder(slugify(draft.label, draft.id))}`)
	);
}

function draftDocs(draft: ExportDraft, dir: string): Doc[] {
	const { content } = draft;
	const docs: Doc[] = [
		{
			dir,
			name: 'draft.md',
			front: { name: draft.label, saved: draft.createdAt.toISOString() },
			body: draft.noteMd ?? ''
		},
		{
			dir,
			name: 'story.md',
			front: {
				title: content.story.title,
				author: content.story.author,
				brief: content.story.brief
			},
			body: content.story.descriptionMd ?? '',
			coverId: content.story.coverAssetId
		}
	];
	const outline = draftOutline(content);
	// Each scene's file path inside the draft folder, for the notes that name it.
	const scenePaths = new Map<string, string>();
	const addScene = (scene: DraftContent['scenes'][number], index: number, sceneDir: string) => {
		const name = `${String(index + 1).padStart(2, '0')}-${slugify(scene.title, 'scene')}.md`;
		scenePaths.set(scene.id, `${sceneDir.slice(dir.length + 1)}/${name}`);
		docs.push({
			dir: sceneDir,
			name,
			front: {
				title: scene.title,
				status: scene.status,
				summary: scene.summaryMd,
				'summary-by': summaryBy(scene),
				time: scene.storyTime
			},
			body: scene.bodyMd
		});
	};
	outline.chapters.forEach((chapter, ci) => {
		const chapterDir = `${dir}/chapters/${String(ci + 1).padStart(2, '0')}-${slugify(chapter.title, 'chapter')}`;
		docs.push({
			dir: chapterDir,
			name: 'chapter.md',
			front: chapterFront({ ...chapter, role: chapterRoleOf(chapter.role) }),
			body: chapter.summaryMd ?? ''
		});
		chapter.scenes.forEach((scene, si) => addScene(scene, si, chapterDir));
	});
	outline.unfiled.forEach((scene, si) => addScene(scene, si, `${dir}/unfiled`));
	docs.push(...notebookDocs(content.notes, `${dir}/notebook`, (id) => scenePaths.get(id)));

	const entityName = new Map(content.entities.map((entity) => [entity.id, entity.name]));
	const fileNamers = { character: uniqueNamer(), place: uniqueNamer(), lore_entry: uniqueNamer() };
	const noteNamers = { character: uniqueNamer(), place: uniqueNamer(), lore_entry: uniqueNamer() };
	for (const entity of content.entities) {
		const { dir: kindDir, nameKey, tagsKey } = DRAFT_ENTITY_LAYOUT[entity.type];
		docs.push({
			dir: `${dir}/${kindDir}`,
			name: `${fileNamers[entity.type](slugify(entity.name, entity.id))}.md`,
			front: {
				[nameKey]: entity.name,
				[tagsKey]: entity.aliases.length ? entity.aliases.join(', ') : null,
				category: entity.categoryName,
				details: detailLines(entity.details)
			},
			body: joinBody(entity.summaryMd, entity.bodyMd)
		});
		if (entity.storyNotesMd) {
			docs.push({
				dir: `${dir}/notes/${DRAFT_NOTE_DIRS[entity.type]}`,
				name: `${noteNamers[entity.type](slugify(entity.name, entity.id))}.md`,
				front: {
					name: entity.name,
					kind: entity.type === 'lore_entry' ? 'lore' : entity.type
				},
				body: entity.storyNotesMd
			});
		}
	}
	if (content.relationships.length > 0) {
		const lines = ['# Relationships', ''];
		for (const relationship of content.relationships) {
			const from = entityName.get(relationship.fromId) ?? 'Unknown';
			const to = entityName.get(relationship.toId) ?? 'Unknown';
			const scope = relationship.storyOnly ? ' (this story only)' : '';
			lines.push(`- ${from} - ${relationship.label} - ${to}${scope}`);
			const note = relationship.notesMd?.trim();
			if (note) for (const noteLine of note.split('\n')) lines.push(`  ${noteLine}`);
		}
		docs.push({ dir, name: 'relationships.md', body: lines.join('\n') + '\n' });
	}
	return docs;
}
