// The read tools: what the Assistant may look up across the universe.
import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm';
import { textHash } from '../../../text-hash.ts';
import { reviewMentionData } from '../../mention-entities.ts';
import { liveSceneIds } from '../context/sources.ts';
import type { Database } from '../../auth.ts';
import {
	characters,
	entityCategories,
	scenes,
	series,
	stories,
	universes
} from '../../db/schema.ts';
import { seriesField, seriesPlaces, storyReadingOrder } from '../../series.ts';
import {
	addedToStory,
	ENTITY_TYPES,
	entityAliasColumn,
	entityNameColumn,
	entityTable,
	entryStories,
	resolveOwnedEntity,
	type EntityType
} from '../../entity-lookups.ts';
import { storyAssistantOn } from '../../universe-scope.ts';
import { entityAppearances, getEntityCard } from '../../plan-data.ts';
import { PER_TYPE, searchAll } from '../../search.ts';
import { isUuid } from '#lib/slug';
import { effectiveLanguage, normaliseLanguage, writingLanguageName } from '#lib/writing-languages';
import { effectivePreferences, type PreferenceSetting } from '#lib/assistant-preferences';
import { liveWarnings } from '../../assistant-preferences.ts';
import { chapterLabels } from '#lib/chapter-role';
import { universeSkeleton, type SceneSummary } from '../context/sources.ts';
import { arcsInScope } from '../arc-scope.ts';
import { sceneSummaryOutOfDate, sceneSummaryToSend } from '../../summary-currency.ts';
import { MODEL_IMAGE_TYPES, type ImagePart } from '../providers/types.ts';
import {
	effectiveAssetConfig,
	getObjectOrNull,
	assetStore,
	type AssetObjectStore
} from '../../assets.ts';
import { imageSize } from '../../media-types.ts';
import {
	galleryImageInUniverse,
	galleryImagesFor,
	searchGalleryImages,
	type GalleryImage
} from '../../entity-gallery.ts';
import type { IndexScope } from '../embeddings/scene-index.ts';
import { PassageSearchRefused, searchPassages } from './passages.ts';
import {
	type ToolContext,
	type ToolOutcome,
	MAX_APPEARANCES,
	sceneBodyCap,
	loadScene
} from './context.ts';

// The language and spelling convention as the list tools give it: the tag
// and its name, or null for both when not set (infer it from the text).
function languageFields(tag: string | null) {
	const language = normaliseLanguage(tag);
	return { language, languageName: language ? writingLanguageName(language) : null };
}

// The Assistant preferences as the list tools give them: each house-style
// choice (null when not set: infer it from the text), the habit checks the
// writer leaves alone, their own notes and style sheet (each null when none),
// how much a review points out, reasons on suggested edits, the summary
// length and the default draft length (each null when not set), and the
// content limits by warning. A story gives only its own sheet: the universe's
// applies too, and list_universes gives it once rather than on every story.
function preferenceFields(setting: PreferenceSetting) {
	return {
		...setting.houseStyle,
		leaveAlone: setting.leaveAlone,
		notes: setting.notes,
		styleSheet: setting.styleSheet,
		feedback: setting.feedback,
		editReasons: setting.editReasons,
		summaryLength: setting.summaryLength,
		draftWords: setting.draftWords,
		contentLimits: setting.contentLimits.map(({ name, limit }) => ({ name, limit }))
	};
}

// The writer's live universes. The one tool that needs no universe: it is how
// an outside app finds the ids the others take.
export async function listUniverses(ctx: ToolContext): Promise<string> {
	const rows = await ctx.db
		.select({
			id: universes.id,
			name: universes.name,
			description: universes.descriptionMd,
			establishedSetting: universes.establishedSetting,
			language: universes.language,
			assistantPreferences: universes.assistantPreferences,
			assistantNotes: universes.assistantNotes,
			styleSheet: universes.styleSheet
		})
		.from(universes)
		.where(and(eq(universes.ownerId, ctx.userId), isNull(universes.deletedAt)))
		.orderBy(asc(universes.name), asc(universes.createdAt));
	// Stories the other tools can reach: live, and not muted.
	const counts = await ctx.db
		.select({ universeId: stories.universeId, n: count() })
		.from(stories)
		.where(and(eq(stories.ownerId, ctx.userId), isNull(stories.deletedAt), storyAssistantOn()))
		.groupBy(stories.universeId);
	const storyCount = new Map(counts.map((row) => [row.universeId, row.n]));
	const warnings = await liveWarnings(ctx.db);
	return JSON.stringify({
		universes: rows.map(({ assistantPreferences, assistantNotes, styleSheet, ...row }) => ({
			...row,
			...languageFields(row.language),
			preferences: preferenceFields(
				effectivePreferences(
					null,
					{ preferences: assistantPreferences, notes: assistantNotes, styleSheet },
					warnings
				)
			),
			storyCount: storyCount.get(row.id) ?? 0
		}))
	});
}

// The stories of the universe, in reading order (see storyReadingOrder). A
// muted story is left out, as it is from every other tool; its book still
// counts in the reading numbers, which are the ones the writer sees.
export async function listStories(ctx: ToolContext): Promise<string> {
	const rows = await ctx.db
		.select({
			id: stories.id,
			title: stories.title,
			brief: stories.brief,
			language: stories.language,
			universeLanguage: universes.language,
			assistantPreferences: stories.assistantPreferences,
			assistantNotes: stories.assistantNotes,
			styleSheet: stories.styleSheet,
			universePreferences: universes.assistantPreferences,
			universeNotes: universes.assistantNotes,
			universeSheet: universes.styleSheet
		})
		.from(stories)
		.innerJoin(universes, eq(stories.universeId, universes.id))
		.where(
			and(
				eq(stories.universeId, ctx.universeId),
				eq(stories.ownerId, ctx.userId),
				isNull(stories.deletedAt),
				storyAssistantOn()
			)
		)
		.orderBy(storyReadingOrder());
	const places = await seriesPlaces(ctx.db, ctx.universeId);
	const counts = rows.length
		? await ctx.db
				.select({ storyId: scenes.storyId, n: count() })
				.from(scenes)
				.where(
					and(
						inArray(
							scenes.storyId,
							rows.map((row) => row.id)
						),
						isNull(scenes.deletedAt)
					)
				)
				.groupBy(scenes.storyId)
		: [];
	const sceneCount = new Map(counts.map((row) => [row.storyId, row.n]));
	const warnings = await liveWarnings(ctx.db);
	return JSON.stringify({
		stories: rows.map(
			({
				language,
				universeLanguage,
				assistantPreferences,
				assistantNotes,
				styleSheet,
				universePreferences,
				universeNotes,
				universeSheet,
				...row
			}) => ({
				...row,
				series: seriesField(places.get(row.id)),
				...languageFields(effectiveLanguage(language, universeLanguage)),
				preferences: preferenceFields(
					effectivePreferences(
						{ preferences: assistantPreferences, notes: assistantNotes, styleSheet },
						{ preferences: universePreferences, notes: universeNotes, styleSheet: universeSheet },
						warnings
					)
				),
				sceneCount: sceneCount.get(row.id) ?? 0
			})
		)
	});
}

// An entity card, but only for an entity of the context's universe. The card
// lookup is scoped to the owner alone, and an id from another of the writer's
// universes must read as a miss here like any other.
export async function loadEntityCard(ctx: ToolContext, entityId: string) {
	if (!isUuid(entityId)) return null;
	const entity = await resolveOwnedEntity(ctx.db, ctx.userId, entityId, (table) => ({
		universeId: table.universeId
	}));
	if (entity?.universeId !== ctx.universeId) return null;
	return getEntityCard(ctx.db, ctx.userId, entityId);
}

// The chapter and scene skeleton for every story in the universe (or only the
// focus story under scope.storyOnly), so the model can find any scene's id and
// read it with get_scene. ctx.universeId is owner-verified by the gateway
// before any tool runs, so the skeleton query needs no further scoping.
export async function listScenes(ctx: ToolContext): Promise<string> {
	const stories = await universeSkeleton(
		ctx.db,
		ctx.universeId,
		ctx.scope?.storyOnly ? (ctx.storyId ?? null) : undefined
	);
	const scene = (s: SceneSummary) => ({
		id: s.id,
		title: s.title,
		status: s.status,
		summary: s.summaryMd,
		...(s.summaryOutOfDate && { summaryOutOfDate: true })
	});
	return JSON.stringify({
		stories: stories.map((story) => {
			// The name the writer sees: the title, the type, or "Chapter N".
			const labels = chapterLabels(story.chapters);
			return {
				storyId: story.storyId,
				storyTitle: story.storyTitle,
				series: seriesField(story.series),
				chapters: story.chapters.map((c, index) => ({
					// Two empty untitled chapters share a label; the id tells them apart.
					id: c.id,
					title: c.title,
					label: labels[index],
					...(c.role && { role: c.role }),
					summary: c.summaryMd,
					scenes: c.scenes.map(scene)
				})),
				unfiledScenes: story.orphans.map(scene)
			};
		})
	});
}

export async function getScene(ctx: ToolContext, sceneId: string): Promise<string> {
	const scene = await loadScene(ctx, sceneId);
	if (!scene) return 'No scene with that id in this story.';
	const cap = sceneBodyCap(ctx);
	const body =
		scene.bodyMd.length > cap
			? `${scene.bodyMd.slice(0, cap)}\n...(truncated: showing the first ${cap} of ${scene.bodyMd.length} characters)`
			: scene.bodyMd;
	return JSON.stringify({
		id: scene.id,
		title: scene.title,
		status: scene.status,
		summary: sceneSummaryToSend(scene),
		// Names the text that was read, for suggest_scene_summary.
		version: textHash(scene.bodyMd),
		...(sceneSummaryOutOfDate(scene) && { summaryOutOfDate: true }),
		body
	});
}

export const NO_STORY = 'No story with that id in this universe.';

// Whether the id is a live story of this universe the Assistant is on for.
async function readableStory(ctx: ToolContext, storyId: string): Promise<boolean> {
	if (!isUuid(storyId)) return false;
	const [story] = await ctx.db
		.select({ id: stories.id })
		.from(stories)
		.where(
			and(
				eq(stories.id, storyId),
				eq(stories.universeId, ctx.universeId),
				eq(stories.ownerId, ctx.userId),
				isNull(stories.deletedAt),
				storyAssistantOn()
			)
		);
	return !!story;
}

// A storyId the Assistant is turned off for reads as missing, like a trashed
// one. A character comes with the arc the Assistant wrote for them: for the focus
// story of an in-app session, or else (an outside app has none) storyId, the
// arc as context for that story would give it (see arcsInScope), so for a
// book of a series its per-book arc, and never one that tells a later book.
// Left out where scene reads are confined to the focus story (ToolScope), as
// an arc retells other stories.
export async function getEntity(
	ctx: ToolContext,
	entityId: string,
	storyId: string
): Promise<string> {
	// An in-app session's open story decides; the argument is for outside apps.
	if (ctx.storyId) storyId = ctx.storyId;
	else if (storyId) {
		if (!(await readableStory(ctx, storyId))) return NO_STORY;
	}
	// A review reply (storyOnly) lands where guests read it, so it reaches only
	// the entries its quick cards show, and their links among them (#2564).
	let inStory: Set<string> | null = null;
	if (ctx.scope?.storyOnly) {
		if (!ctx.storyId) return 'No entity with that id.';
		const { entities } = await reviewMentionData(ctx.db, {
			universeId: ctx.universeId,
			storyId: ctx.storyId,
			sceneIds: await liveSceneIds(ctx.db, ctx.storyId),
			restrictToMentioned: true
		});
		inStory = new Set(entities.map((entity) => entity.id));
		if (!inStory.has(entityId)) return 'No entity with that id.';
	}
	const card = await loadEntityCard(ctx, entityId);
	if (!card) return 'No entity with that id.';
	return JSON.stringify({
		id: card.id,
		kind: card.kind,
		name: card.name,
		summary: card.summaryMd,
		description: card.bodyMd,
		aliases: card.aliases,
		details: card.details,
		// Titles of other stories stay out of a review reply, which guests read.
		...(card.kind !== 'lore' &&
			!ctx.scope?.storyOnly && {
				stories: (await entryStories(ctx.db, card.kind, [card.id], true)).get(card.id) ?? []
			}),
		related: card.related
			.filter((r) => !inStory || inStory.has(r.id))
			.map((r) => ({ id: r.id, name: r.name, kind: r.kind, label: r.label })),
		// The arc goes before the gallery: an outside app's result is cut at a
		// length limit, and a long gallery must not push the arc past it.
		...(card.kind === 'character'
			? { arc: await characterArc(ctx, card.id, storyId || undefined) }
			: {}),
		gallery: ((await galleryImagesFor(ctx.db, [card.id])).get(card.id) ?? []).map(galleryEntry)
	});
}

const ENTITIES_PER_PAGE = 100;
// A page also ends here, in characters, so it fits an outside app's length limit.
const ENTITY_PAGE_CHARS = 100_000;
const SUMMARY_CLIP = 300;

export async function listEntities(
	ctx: ToolContext,
	kind: string,
	storyId: string,
	offset: unknown
): Promise<string> {
	const types = ENTITY_TYPES.filter((type) => !kind || ENTITY_KIND[type] === kind);
	if (types.length === 0) return 'The kind must be character, place or lore.';
	if (storyId && !(await readableStory(ctx, storyId))) return NO_STORY;
	const all: { type: EntityType; id: string; name: string }[] = [];
	for (const type of types) {
		if (storyId && type === 'lore_entry') continue;
		const table = entityTable(type);
		const name = entityNameColumn(table);
		const rows = await ctx.db
			.select({ id: table.id, name })
			.from(table)
			.where(
				and(
					eq(table.universeId, ctx.universeId),
					eq(table.ownerId, ctx.userId),
					isNull(table.deletedAt),
					storyId ? addedToStory(type, table.id, storyId) : undefined
				)
			)
			.orderBy(asc(sql`lower(${name})`), asc(table.id));
		all.push(...rows.map((row) => ({ type, ...row })));
	}
	// Some models send a number as text.
	const start = Math.max(0, Math.floor(Number(offset)) || 0);
	const page = all.slice(start, start + ENTITIES_PER_PAGE);
	const found = new Map<string, object>();
	for (const type of types) {
		const ids = page.filter((entry) => entry.type === type).map((entry) => entry.id);
		if (ids.length === 0) continue;
		const table = entityTable(type);
		const rows = await ctx.db
			.select({
				id: table.id,
				aliases: entityAliasColumn(table),
				summary: sql<string | null>`left(${table.summaryMd}, ${SUMMARY_CLIP + 1})`,
				category: entityCategories.name
			})
			.from(table)
			.leftJoin(entityCategories, eq(entityCategories.id, table.categoryId))
			.where(inArray(table.id, ids));
		const inStories = await entryStories(ctx.db, type, ids, true);
		for (const { id, summary, ...row } of rows) {
			found.set(id, {
				...row,
				summary:
					summary && summary.length > SUMMARY_CLIP
						? `${summary.slice(0, SUMMARY_CLIP).trimEnd()}...`
						: summary,
				...(type !== 'lore_entry' && { stories: inStories.get(id) ?? [] })
			});
		}
	}
	const entities: object[] = [];
	let used = 0;
	for (const { type, id, name } of page) {
		const entry = { id, kind: ENTITY_KIND[type], name, ...found.get(id) };
		used += JSON.stringify(entry).length;
		if (entities.length > 0 && used > ENTITY_PAGE_CHARS) break;
		entities.push(entry);
	}
	const next = start + entities.length;
	return JSON.stringify({
		total: all.length,
		...(entities.length > 0 && next < all.length && { nextOffset: next }),
		entities
	});
}

// How much of an image's description get_entity shows; get_entity_image has
// it whole. A gallery holds up to 50 images of up to 4000 characters each.
export const GALLERY_DESCRIPTION_CLIP = 200;

function galleryEntry(image: GalleryImage) {
	const description =
		image.descriptionMd.length > GALLERY_DESCRIPTION_CLIP
			? `${image.descriptionMd.slice(0, GALLERY_DESCRIPTION_CLIP).trimEnd()}...`
			: image.descriptionMd;
	return { id: image.id, caption: image.caption, description };
}

const ENTITY_KIND = { character: 'character', place: 'place', lore_entry: 'lore' } as const;

// The largest image handed to a model: base64 makes it a third bigger, and
// Claude takes at most 5 MB an image. Gallery uploads are shrunk to this in
// the browser (GALLERY_IMAGE_BYTES), so only an image that could not be
// shrunk, such as an animated one, is held back.
export const MAX_TOOL_IMAGE_BYTES = 3_750_000;
// The longest side in pixels an image handed to a model may have: Claude takes
// none longer than 8000 px. Uploads are shrunk to 2560 px in the browser.
const MAX_TOOL_IMAGE_EDGE = 8000;

// One gallery image: what is known of it as text, and the image itself where
// the model can view it and the endpoints take its type and size. The image
// must be the writer's and in this universe; any other id reads as missing.
export async function getEntityImage(ctx: ToolContext, imageId: string): Promise<ToolOutcome> {
	const image = isUuid(imageId)
		? await galleryImageInUniverse(ctx.db, ctx.userId, ctx.universeId, imageId)
		: null;
	if (!image) return { result: 'No image with that id.', staged: false };
	let attached: ImagePart | undefined;
	let notShown: string | undefined;
	if (!ctx.external && !ctx.vision) {
		notShown =
			'This model is not set to view images, so go by the caption and description. The writer can turn on "Can read images" for the model under Account, Assistant, Models.';
	} else if (!MODEL_IMAGE_TYPES.includes(image.contentType)) {
		notShown = 'The image is in a format that cannot be sent; go by the caption and description.';
	} else if (image.byteSize > MAX_TOOL_IMAGE_BYTES) {
		notShown = 'The image is too large to send; go by the caption and description.';
	} else {
		const store = ctx.assetStore ?? (await configuredStore(ctx.db));
		const body = store ? await getObjectOrNull(store, image.storageKey) : null;
		if (body) {
			const chunks: Buffer[] = [];
			for await (const chunk of body) chunks.push(Buffer.from(chunk));
			const bytes = Buffer.concat(chunks);
			const size = imageSize(bytes);
			if (!size || Math.max(size.width, size.height) > MAX_TOOL_IMAGE_EDGE) {
				notShown = size
					? 'The image is too large to send; go by the caption and description.'
					: 'The size of the image could not be read; go by the caption and description.';
			} else {
				attached = { mediaType: image.contentType, data: bytes.toString('base64'), ...size };
			}
		} else {
			notShown = 'The image file could not be read; go by the caption and description.';
		}
	}
	return {
		result: JSON.stringify({
			id: image.id,
			entity: { id: image.entityId, kind: ENTITY_KIND[image.entityType], name: image.entityName },
			caption: image.caption,
			description: image.descriptionMd,
			image: attached ? 'attached' : `not attached: ${notShown}`
		}),
		staged: false,
		...(attached ? { image: attached } : {})
	};
}

async function configuredStore(db: Database): Promise<AssetObjectStore | null> {
	const config = await effectiveAssetConfig(db);
	return config ? assetStore(config) : null;
}

export async function searchEntityImages(ctx: ToolContext, query: string): Promise<string> {
	if (!query.trim()) return 'Provide a search query.';
	const found = await searchGalleryImages(ctx.db, ctx.userId, ctx.universeId, query);
	return JSON.stringify(
		found.map((image) => ({
			imageId: image.id,
			entity: { id: image.entityId, kind: ENTITY_KIND[image.entityType], name: image.entityName },
			caption: image.caption,
			description: image.descriptionMd
		}))
	);
}

async function characterArc(ctx: ToolContext, characterId: string, storyId: string | undefined) {
	if (ctx.scope?.storyOnly) return null;
	const rows = await ctx.db
		.select({
			id: characters.id,
			name: characters.name,
			arcSummaryMd: characters.arcSummaryMd,
			arcSummaryInput: characters.arcSummaryInput,
			arcSummaryStories: characters.arcSummaryStories
		})
		.from(characters)
		.where(eq(characters.id, characterId));
	const arc = (await arcsInScope(ctx.db, ctx.universeId, rows, storyId || undefined)).get(
		characterId
	);
	return arc ? { text: arc.summaryMd, outOfDate: arc.outOfDate, upToBook: arc.upToBook } : null;
}

export async function findAppearances(ctx: ToolContext, entityId: string): Promise<string> {
	const card = await loadEntityCard(ctx, entityId);
	if (!card) return 'No entity with that id.';
	const appearances = await entityAppearances(
		ctx.db,
		{ kind: card.kind, id: entityId },
		{ universeId: ctx.universeId },
		{ assistant: true }
	);
	const places = await seriesPlaces(ctx.db, ctx.universeId);
	return JSON.stringify(
		appearances.slice(0, MAX_APPEARANCES).map((a) => ({
			storyId: a.storyId,
			storyTitle: a.storyTitle,
			series: seriesField(places.get(a.storyId)),
			sceneId: a.sceneId,
			sceneTitle: a.sceneTitle,
			position: a.position,
			snippet: a.snippet
		}))
	);
}

export const NO_SERIES = 'No series with that id in this universe.';
export const NO_EARLIER_BOOKS =
	'That story is not in a series, or is not in this universe, so it has no earlier books.';

// Where search_passages looks: the universe, one series of it, or the books
// of a story's series before that story. The series and the story are
// checked against the call's universe; the index itself checks the owner.
async function passageScope(
	ctx: ToolContext,
	args: { seriesId: string; beforeStoryId: string }
): Promise<IndexScope | string> {
	if (args.beforeStoryId) {
		const [story] = isUuid(args.beforeStoryId)
			? await ctx.db
					.select({ seriesId: stories.seriesId })
					.from(stories)
					.where(
						and(
							eq(stories.id, args.beforeStoryId),
							eq(stories.universeId, ctx.universeId),
							eq(stories.ownerId, ctx.userId),
							isNull(stories.deletedAt),
							storyAssistantOn()
						)
					)
			: [];
		if (!story?.seriesId) return NO_EARLIER_BOOKS;
		if (args.seriesId && args.seriesId.toLowerCase() !== story.seriesId) {
			return 'That story is in another series. Give one of seriesId or beforeStoryId.';
		}
		return { seriesId: story.seriesId, before: args.beforeStoryId };
	}
	if (args.seriesId) {
		const [row] = isUuid(args.seriesId)
			? await ctx.db
					.select({ id: series.id })
					.from(series)
					.where(
						and(
							eq(series.id, args.seriesId),
							eq(series.universeId, ctx.universeId),
							eq(series.ownerId, ctx.userId)
						)
					)
			: [];
		if (!row) return NO_SERIES;
		return { seriesId: row.id };
	}
	return { universeId: ctx.universeId };
}

// Confined to the focus story where the scene reads are (see ToolScope); the
// series arguments then have nothing to narrow.
export async function passageSearch(
	ctx: ToolContext,
	query: string,
	limit: unknown,
	where: { seriesId: string; beforeStoryId: string }
): Promise<string> {
	if (ctx.scope?.storyOnly && !ctx.storyId) return JSON.stringify({ passages: [] });
	const stillAllowed = ctx.external?.stillAllowed;
	// The series lookups are reads of the search like any other (see
	// PassageSearchContext): in a read place, and only while the app is still
	// allowed, so a universe it lost reads as refused, not as a missing series.
	const lookup = () =>
		(ctx.external?.readSlot ?? (<T>(work: () => Promise<T>) => work()))(async () => {
			if (stillAllowed && !(await stillAllowed(ctx.db))) throw new PassageSearchRefused();
			return await passageScope(ctx, where);
		}, false);
	// A refusal or a full read line ends the call as the search's own reads do
	// (toolFailure); nothing has been paid for yet.
	// With no series arguments, a session on a book leaves out the later books
	// of its series, as get_entity does; MCP has no book and searches it all.
	const scope: IndexScope | string =
		ctx.scope?.storyOnly && ctx.storyId
			? { storyId: ctx.storyId }
			: where.seriesId || where.beforeStoryId
				? await lookup()
				: ctx.storyId
					? { universeId: ctx.universeId, canonFor: ctx.storyId }
					: { universeId: ctx.universeId };
	if (typeof scope === 'string') return scope;
	return await searchPassages(
		{
			db: ctx.db,
			userId: ctx.userId,
			universeId: ctx.universeId,
			scope,
			meter: ctx.meter,
			signal: ctx.signal,
			embedTimeoutMs: ctx.external?.embedTimeoutMs,
			readSlot: ctx.external?.readSlot,
			stillAllowed: stillAllowed && (() => stillAllowed(ctx.db)),
			deps: ctx.embedDeps
		},
		query,
		limit
	);
}

export async function searchText(ctx: ToolContext, query: string): Promise<string> {
	if (!query.trim()) return 'Provide a search query.';
	const results = await searchAll(ctx.db, ctx.userId, query, {
		universeId: ctx.universeId,
		assistant: true,
		oneAtATime: ctx.external !== undefined,
		// One past what is shown, to tell when there are more.
		perType: PER_TYPE + 1
	});
	const byType = Object.groupBy(results, (r) => r.type);
	return JSON.stringify({
		results: Object.values(byType).flatMap((found) =>
			found.slice(0, PER_TYPE).map((r) => ({
				type: r.type,
				id: r.id,
				label: r.label,
				detail: r.sublabel,
				href: r.href,
				stories: r.stories
			}))
		),
		moreOf: Object.values(byType)
			.filter((found) => found.length > PER_TYPE)
			.map((found) => found[0].type)
	});
}
