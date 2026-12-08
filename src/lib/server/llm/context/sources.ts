import type { ChapterRole } from '../../../chapter-role.ts';
import { and, asc, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { Database } from '../../auth.ts';
import {
	chapters,
	characterStoryNotes,
	loreEntries,
	loreStoryNotes,
	notes,
	placeStoryNotes,
	scenes,
	stories,
	universes
} from '../../db/schema.ts';
import { entityTable } from '../../entity-lookups.ts';
import { storyEntityLists, type MemberKind } from '../../membership.ts';
import { listEntityRelationships } from '../../relationships.ts';
import type { EntityDetail } from '#lib/entity-snapshot';
import { storyAssistantOn } from '../../universe-scope.ts';
import { arcIsCurrent, arcRequests } from '../arc-request.ts';
import { chapterSummaryToSend } from '../chapter-summary-request.ts';
import { sceneSummaryToSend } from '../../summary-currency.ts';
import { laterBookThan, seriesPlaces, storyReadingOrder, type SeriesPlace } from '../../series.ts';

// The deterministic "what is in scope" queries that feed context assembly. Each
// returns plain typed data; the rendering and budgeting live in assemble.ts.
// These draw on the existing mention index and entity queries rather than
// re-scanning prose (storyEntityLists is members-or-mentioned, the same list the
// story Plan shows). Everything here is owner-scoped through the story, which
// loadStoryScope validates first.

export type ScopeKind = 'character' | 'place' | 'lore';

export type StoryScope = {
	storyId: string;
	universeId: string;
	storyTitle: string;
	storyBrief: string | null;
	storyDescription: string | null;
	// The author's genre and craft intent, so feedback calibrates to it.
	storyStyleNotes: string | null;
	universeName: string;
	universeDescription: string | null;
	// True for an established published setting; the Assistant may then draw
	// on its own canon knowledge, with the author's material taking precedence.
	universeEstablished: boolean;
	// The story's place in its series, when it is in one. Left out (as in a
	// test's scope) reads as in none.
	series?: SeriesPlace | null;
};

export type UniverseScope = {
	universeId: string;
	universeName: string;
	universeDescription: string | null;
	universeEstablished: boolean;
};

// The universe frame for the universe-Plan surface (no story focus), but only
// if the user owns it. Null means no such universe for this user.
export async function loadUniverseScope(
	db: Database,
	userId: string,
	universeId: string
): Promise<UniverseScope | null> {
	const [row] = await db
		.select({
			universeId: universes.id,
			universeName: universes.name,
			universeDescription: universes.descriptionMd,
			universeEstablished: universes.establishedSetting
		})
		.from(universes)
		.where(
			and(eq(universes.id, universeId), eq(universes.ownerId, userId), isNull(universes.deletedAt))
		);
	return row ?? null;
}

// The story and its universe, but only if the user owns it. Null means no such
// story for this user, which the caller turns into "no context".
export async function loadStoryScope(
	db: Database,
	userId: string,
	storyId: string
): Promise<StoryScope | null> {
	const [row] = await db
		.select({
			storyId: stories.id,
			universeId: stories.universeId,
			storyTitle: stories.title,
			storyBrief: stories.brief,
			storyDescription: stories.descriptionMd,
			storyStyleNotes: stories.styleNotes,
			universeName: universes.name,
			universeDescription: universes.descriptionMd,
			universeEstablished: universes.establishedSetting
		})
		.from(stories)
		.innerJoin(universes, eq(stories.universeId, universes.id))
		.where(
			and(
				eq(stories.id, storyId),
				eq(stories.ownerId, userId),
				isNull(stories.deletedAt),
				isNull(universes.deletedAt)
			)
		);
	if (!row) return null;
	const series = (await seriesPlaces(db, row.universeId)).get(row.storyId) ?? null;
	return { ...row, series };
}

export type CurrentScene = {
	id: string;
	title: string | null;
	summaryMd: string | null;
	bodyMd: string;
	wordCount: number;
};

export type NeighbourScene = {
	id: string;
	title: string | null;
	summaryMd: string | null;
	side: 'before' | 'after';
};

// The current scene in full plus a window of neighbouring scene summaries, found
// by global position. No sceneId (a chat with nothing open) yields an empty
// neighbourhood rather than guessing.
export async function sceneNeighbourhood(
	db: Database,
	storyId: string,
	sceneId: string | undefined,
	window = 2
): Promise<{ current: CurrentScene | null; neighbours: NeighbourScene[] }> {
	if (!sceneId) return { current: null, neighbours: [] };
	const ordered = await db
		.select({
			id: scenes.id,
			title: scenes.title,
			summaryMd: scenes.summaryMd,
			summaryGeneratedAt: scenes.summaryGeneratedAt,
			updatedAt: scenes.updatedAt
		})
		.from(scenes)
		.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)))
		.orderBy(asc(scenes.globalPosition));
	const index = ordered.findIndex((s) => s.id === sceneId);
	if (index === -1) return { current: null, neighbours: [] };

	const [current] = await db
		.select({
			id: scenes.id,
			title: scenes.title,
			summaryMd: scenes.summaryMd,
			summaryGeneratedAt: scenes.summaryGeneratedAt,
			updatedAt: scenes.updatedAt,
			bodyMd: scenes.bodyMd,
			wordCount: scenes.wordCount
		})
		.from(scenes)
		.where(eq(scenes.id, sceneId));

	const neighbour = (i: number, side: NeighbourScene['side']): NeighbourScene => ({
		id: ordered[i].id,
		title: ordered[i].title,
		summaryMd: sceneSummaryToSend(ordered[i]),
		side
	});
	const neighbours: NeighbourScene[] = [];
	for (let i = Math.max(0, index - window); i < index; i++) neighbours.push(neighbour(i, 'before'));
	for (let i = index + 1; i <= Math.min(ordered.length - 1, index + window); i++)
		neighbours.push(neighbour(i, 'after'));
	return {
		current: current
			? {
					id: current.id,
					title: current.title,
					summaryMd: sceneSummaryToSend(current),
					bodyMd: current.bodyMd,
					wordCount: current.wordCount
				}
			: null,
		neighbours
	};
}

export type PrecedingScene = { title: string | null; bodyMd: string };

// The full prose of the scene immediately before the focus scene by global
// position, skipping trashed scenes. The Write action uses this as a continuity
// and voice anchor when the current scene is empty or short; ordinary chat does
// not load it. Null when there is no scene before this one (or no focus scene).
export async function precedingSceneBody(
	db: Database,
	storyId: string,
	sceneId: string | undefined
): Promise<PrecedingScene | null> {
	if (!sceneId) return null;
	const [focus] = await db
		.select({ globalPosition: scenes.globalPosition })
		.from(scenes)
		.where(and(eq(scenes.id, sceneId), eq(scenes.storyId, storyId)));
	if (!focus) return null;
	const [prev] = await db
		.select({ title: scenes.title, bodyMd: scenes.bodyMd })
		.from(scenes)
		.where(
			and(
				eq(scenes.storyId, storyId),
				isNull(scenes.deletedAt),
				lt(scenes.globalPosition, focus.globalPosition)
			)
		)
		.orderBy(desc(scenes.globalPosition))
		.limit(1);
	return prev ?? null;
}

// The ids of a story's scenes that are not in the trash.
export async function liveSceneIds(db: Database, storyId: string): Promise<string[]> {
	const rows = await db
		.select({ id: scenes.id })
		.from(scenes)
		.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)));
	return rows.map((row) => row.id);
}

export type SceneSummary = {
	id: string;
	title: string | null;
	summaryMd: string | null;
	status: string;
};

export type ChapterSkeleton = {
	id: string;
	title: string | null;
	role: ChapterRole | null;
	summaryMd: string | null;
	scenes: SceneSummary[];
};

// The whole story as a skeleton of chapter and scene summaries (no bodies), so
// the model knows the shape of the work without the full prose.
export async function storySkeleton(
	db: Database,
	storyId: string
): Promise<{ chapters: ChapterSkeleton[]; orphans: SceneSummary[] }> {
	const chapterRows = await db
		.select({
			id: chapters.id,
			title: chapters.title,
			role: chapters.role,
			summaryMd: chapters.summaryMd,
			summaryGeneratedAt: chapters.summaryGeneratedAt,
			summaryInput: chapters.summaryInput
		})
		.from(chapters)
		.where(eq(chapters.storyId, storyId))
		.orderBy(asc(chapters.position));
	const sceneRows = await db
		.select({
			id: scenes.id,
			title: scenes.title,
			summaryMd: scenes.summaryMd,
			summaryGeneratedAt: scenes.summaryGeneratedAt,
			updatedAt: scenes.updatedAt,
			status: scenes.status,
			chapterId: scenes.chapterId
		})
		.from(scenes)
		.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)))
		.orderBy(asc(scenes.globalPosition));

	const byChapter = new Map<string, SceneSummary[]>();
	const rowsByChapter = new Map<string, typeof sceneRows>();
	const orphans: SceneSummary[] = [];
	for (const scene of sceneRows) {
		if (scene.chapterId)
			rowsByChapter.set(scene.chapterId, [...(rowsByChapter.get(scene.chapterId) ?? []), scene]);
		const summary: SceneSummary = {
			id: scene.id,
			title: scene.title,
			summaryMd: sceneSummaryToSend(scene),
			status: scene.status
		};
		if (scene.chapterId) {
			const list = byChapter.get(scene.chapterId) ?? [];
			list.push(summary);
			byChapter.set(scene.chapterId, list);
		} else {
			orphans.push(summary);
		}
	}
	return {
		chapters: chapterRows.map((chapter) => {
			const chapterScenes = byChapter.get(chapter.id) ?? [];
			return {
				id: chapter.id,
				title: chapter.title,
				role: chapter.role,
				summaryMd: chapterSummaryToSend(chapter, rowsByChapter.get(chapter.id) ?? []),
				scenes: chapterScenes
			};
		}),
		orphans
	};
}

export type StorySkeleton = {
	storyId: string;
	storyTitle: string;
	storyBrief: string | null;
	// The story's place in its series, null when it is in none.
	series: SeriesPlace | null;
	chapters: ChapterSkeleton[];
	orphans: SceneSummary[];
	sceneCount: number;
};

// Caps the universe backbone/outline so a sprawling series cannot fan out into
// an unbounded skeleton; in reading order so the cut keeps the earliest books
// (the most likely continuity references). Provisional, like the other
// context caps.
const MAX_UNIVERSE_STORIES = 25;

// Every owned story in the universe as a chapter/scene skeleton, for the
// universe-Plan outline and the universe-scoped list_scenes tool. Summaries
// only, no bodies; the model pulls a body on demand with get_scene.
export async function universeSkeleton(
	db: Database,
	universeId: string,
	// Narrows the skeleton to this one story; null matches no story at all.
	onlyStoryId?: string | null,
	// Leaves out the later books of this story's series, for context that is
	// taken as canon for it (see laterBookThan). Applied before the cap, so a
	// long series does not spend the cap on books that are then dropped.
	canonFor?: string
): Promise<StorySkeleton[]> {
	if (onlyStoryId === null) return [];
	const storyRows = await db
		.select({ id: stories.id, title: stories.title, brief: stories.brief })
		.from(stories)
		.where(
			and(
				eq(stories.universeId, universeId),
				isNull(stories.deletedAt),
				storyAssistantOn(),
				onlyStoryId ? eq(stories.id, onlyStoryId) : undefined,
				canonFor ? sql`not ${laterBookThan(canonFor)}` : undefined
			)
		)
		.orderBy(...storyReadingOrder());
	const places = await seriesPlaces(db, universeId);
	const out: StorySkeleton[] = [];
	for (const story of storyRows.slice(0, MAX_UNIVERSE_STORIES)) {
		const skeleton = await storySkeleton(db, story.id);
		const sceneCount =
			skeleton.chapters.reduce((n, c) => n + c.scenes.length, 0) + skeleton.orphans.length;
		out.push({
			storyId: story.id,
			storyTitle: story.title,
			storyBrief: story.brief,
			series: places.get(story.id) ?? null,
			chapters: skeleton.chapters,
			orphans: skeleton.orphans,
			sceneCount
		});
	}
	return out;
}

export type RecapScene = {
	id: string;
	title: string | null;
	summaryMd: string | null;
	bodyMd: string;
	status: string;
};

// The story's scenes in order, up to and including the focus scene, for a
// recap. With no focus scene (or one not found) the whole story is returned, so
// "catch me up" off a story with nothing open recaps everything. Bodies ride
// along because summaries are sparse until summary maintenance fills them; the
// assembler prefers a summary and falls back to a body excerpt.
export async function scenesUpTo(
	db: Database,
	storyId: string,
	sceneId: string | undefined
): Promise<RecapScene[]> {
	const ordered = await db
		.select({
			id: scenes.id,
			title: scenes.title,
			summaryMd: scenes.summaryMd,
			summaryGeneratedAt: scenes.summaryGeneratedAt,
			updatedAt: scenes.updatedAt,
			bodyMd: scenes.bodyMd,
			status: scenes.status
		})
		.from(scenes)
		.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)))
		.orderBy(asc(scenes.globalPosition));
	const index = sceneId ? ordered.findIndex((s) => s.id === sceneId) : -1;
	return (index === -1 ? ordered : ordered.slice(0, index + 1)).map((scene) => ({
		id: scene.id,
		title: scene.title,
		summaryMd: sceneSummaryToSend(scene),
		bodyMd: scene.bodyMd,
		status: scene.status
	}));
}

export type ScopeEntity = {
	kind: ScopeKind;
	id: string;
	name: string;
	summaryMd: string | null;
	details: EntityDetail[];
	aliases: string[];
	// The per-story overlay note (character/place/lore_story_notes), if any.
	storyNote: string | null;
	relationships: { label: string; otherName: string }[];
	// A character's arc across the universe's stories, when the Assistant has
	// written one.
	arcSummaryMd?: string | null;
	// The arc was written from scenes that have changed since.
	arcOutOfDate?: boolean;
};

// Characters and places that are declared members of, or mentioned in, this
// story, with the detail the model needs: summary, quick details, aliases,
// relationships, and the per-story note. Capped so a dense universe cannot fan
// out into an unbounded number of relationship queries; the budget trims the
// rendering further. (Perf: relationships are fetched per entity for now,
// mirroring the editor; a single-pass variant exists - relatedEntitySummaries -
// if this proves hot.)
const MAX_SCOPE_ENTITIES = 50;

export async function inScopeEntities(
	db: Database,
	universeId: string,
	storyId: string
): Promise<ScopeEntity[]> {
	const lists = await storyEntityLists(db, universeId, storyId);
	return buildScopeEntities(
		db,
		universeId,
		lists.characters.map((c) => c.id),
		lists.places.map((p) => p.id),
		storyId
	);
}

// Every character and place in the universe, for the universe-Plan surface
// (no story focus, so no per-story overlay note). Shares the entity-building
// body with the story path.
export async function universeEntities(db: Database, universeId: string): Promise<ScopeEntity[]> {
	const idsIn = async (type: MemberKind) => {
		const table = entityTable(type);
		const rows = await db
			.select({ id: table.id })
			.from(table)
			.where(eq(table.universeId, universeId));
		return rows.map((row) => row.id);
	};
	return buildScopeEntities(db, universeId, await idsIn('character'), await idsIn('place'));
}

// The shared entity body: given explicit id lists, fetch detail, the per-story
// overlay note when a story is in scope, and relationships. Capped so a dense
// universe cannot fan out into an unbounded number of relationship queries.
async function buildScopeEntities(
	db: Database,
	universeId: string,
	characterIds: string[],
	placeIds: string[],
	storyId?: string
): Promise<ScopeEntity[]> {
	const detailRows = async (type: MemberKind, ids: string[]) => {
		if (ids.length === 0) return [];
		const table = entityTable(type);
		return await db
			.select({
				id: table.id,
				name: table.name,
				summaryMd: table.summaryMd,
				details: table.details,
				aliases: table.aliases,
				arcSummaryMd: 'arcSummaryMd' in table ? table.arcSummaryMd : sql<null>`null`,
				arcSummaryInput: 'arcSummaryInput' in table ? table.arcSummaryInput : sql<null>`null`,
				arcSummaryStories: 'arcSummaryStories' in table ? table.arcSummaryStories : sql<null>`null`
			})
			.from(table)
			.where(inArray(table.id, ids))
			.orderBy(asc(table.name));
	};
	const characterRows = await detailRows('character', characterIds);
	const placeRows = await detailRows('place', placeIds);
	// Only the characters that make the cap below have their arc checked.
	const shown = characterRows.slice(0, MAX_SCOPE_ENTITIES).filter((c) => c.arcSummaryMd);
	const arcs = await arcRequests(db, universeId, shown);
	const outOfDate = new Set(
		shown.filter((c) => !arcIsCurrent(c, arcs.get(c.id) ?? null)).map((c) => c.id)
	);
	// An out-of-date arc may retell a story the Assistant has since been turned
	// off for, and that story's text must not be sent. So it is left out unless
	// every story it was written from is still there, out of the trash, and
	// still read. The list
	// is stored with the arc, so this holds after the scenes that mentioned the
	// character are gone. (A current arc was built from stories read now.) An
	// empty list (the 0093 backfill, with no story left) cannot be checked.
	const stale = shown.filter((c) => outOfDate.has(c.id));
	const readStoryIds = [...new Set(stale.flatMap((c) => c.arcSummaryStories ?? []))];
	const stillRead = new Set(
		readStoryIds.length
			? (
					await db
						.select({ id: stories.id })
						.from(stories)
						.where(
							and(inArray(stories.id, readStoryIds), isNull(stories.deletedAt), storyAssistantOn())
						)
				).map((row) => row.id)
			: []
	);
	for (const row of stale) {
		const read = row.arcSummaryStories ?? [];
		if (read.length > 0 && read.every((id) => stillRead.has(id))) continue;
		outOfDate.delete(row.id);
		row.arcSummaryMd = null;
	}
	// An arc spans the universe's stories, so for a book of a series it may
	// tell what happens in the later books, which have not happened yet for
	// it. Such an arc is left out of a story's context rather than sent as
	// canon. Checked against the stories the arc was written from and the ones
	// a refresh would read now (a current arc's lists are the same).
	if (storyId) {
		const withArc = shown.filter((c) => c.arcSummaryMd);
		const readBy = new Map(
			withArc.map((c) => [
				c.id,
				new Set([...(c.arcSummaryStories ?? []), ...(arcs.get(c.id)?.storyIds ?? [])])
			])
		);
		const readIds = [...new Set([...readBy.values()].flatMap((ids) => [...ids]))];
		const later = new Set(
			readIds.length
				? (
						await db
							.select({ id: stories.id })
							.from(stories)
							.where(and(inArray(stories.id, readIds), laterBookThan(storyId)))
					).map((row) => row.id)
				: []
		);
		for (const row of withArc) {
			if (![...(readBy.get(row.id) ?? [])].some((id) => later.has(id))) continue;
			outOfDate.delete(row.id);
			row.arcSummaryMd = null;
		}
	}

	// The per-story overlay note only exists with a story in focus; the
	// universe surface has no such overlay, so it skips these queries.
	const characterNotes =
		storyId && characterIds.length
			? await db
					.select({
						entityId: characterStoryNotes.characterId,
						notesMd: characterStoryNotes.notesMd
					})
					.from(characterStoryNotes)
					.where(
						and(
							eq(characterStoryNotes.storyId, storyId),
							inArray(characterStoryNotes.characterId, characterIds)
						)
					)
			: [];
	const placeNotes =
		storyId && placeIds.length
			? await db
					.select({ entityId: placeStoryNotes.placeId, notesMd: placeStoryNotes.notesMd })
					.from(placeStoryNotes)
					.where(
						and(eq(placeStoryNotes.storyId, storyId), inArray(placeStoryNotes.placeId, placeIds))
					)
			: [];
	const noteFor = new Map<string, string | null>([
		...characterNotes.map((n) => [n.entityId, n.notesMd] as const),
		...placeNotes.map((n) => [n.entityId, n.notesMd] as const)
	]);

	const entities: ScopeEntity[] = [
		...characterRows.map((c) => ({
			...buildEntity('character', c, noteFor),
			arcOutOfDate: outOfDate.has(c.id)
		})),
		...placeRows.map((p) => buildEntity('place', p, noteFor))
	].slice(0, MAX_SCOPE_ENTITIES);

	for (const entity of entities) {
		const relationships = await listEntityRelationships(db, universeId, {
			kind: entity.kind,
			id: entity.id
		});
		entity.relationships = relationships.map((r) => ({ label: r.label, otherName: r.otherName }));
	}
	return entities;
}

function buildEntity(
	kind: ScopeKind,
	row: {
		id: string;
		name: string;
		summaryMd: string | null;
		details: EntityDetail[];
		aliases: string[] | null;
		arcSummaryMd: string | null;
	},
	noteFor: Map<string, string | null>
): ScopeEntity {
	return {
		kind,
		id: row.id,
		name: row.name,
		summaryMd: row.summaryMd,
		details: row.details ?? [],
		aliases: row.aliases ?? [],
		storyNote: noteFor.get(row.id) ?? null,
		relationships: [],
		arcSummaryMd: row.arcSummaryMd
	};
}

// Whether any of an entry's keywords appears in the scope text. Pure, so the
// activation rule is easy to pin down in tests. A plain case-insensitive
// substring match for now; smarter boundary matching is a calibration concern.
export function loreMatches(keywords: string[], scopeText: string): boolean {
	const haystack = scopeText.toLowerCase();
	return keywords.some((keyword) => {
		const needle = keyword.trim().toLowerCase();
		return needle.length > 0 && haystack.includes(needle);
	});
}

export type ScopeLore = {
	id: string;
	title: string;
	summaryMd: string | null;
	bodyMd: string;
	details: EntityDetail[];
	keywords: string[];
	storyNote: string | null;
	// Why it was injected: always-on, or a keyword matched the scope.
	activation: 'always' | 'keyword';
};

// Lore activated for this scope, the reserved activation_mode finally earning
// its keep: 'always' entries always, 'keyword' entries when a keyword appears in
// the scope text, 'manual' entries never auto-injected.
export async function activeLore(
	db: Database,
	universeId: string,
	storyId: string | undefined,
	scopeText: string
): Promise<ScopeLore[]> {
	const rows = await db
		.select({
			id: loreEntries.id,
			title: loreEntries.title,
			summaryMd: loreEntries.summaryMd,
			bodyMd: loreEntries.bodyMd,
			details: loreEntries.details,
			keywords: loreEntries.keywords,
			activationMode: loreEntries.activationMode
		})
		.from(loreEntries)
		.where(
			and(
				eq(loreEntries.universeId, universeId),
				inArray(loreEntries.activationMode, ['always', 'keyword'])
			)
		)
		.orderBy(asc(loreEntries.title));

	const selected = rows.filter(
		(row) => row.activationMode === 'always' || loreMatches(row.keywords ?? [], scopeText)
	);
	const ids = selected.map((row) => row.id);
	// The per-story lore overlay only applies with a story in focus.
	const noteRows =
		storyId && ids.length
			? await db
					.select({ loreEntryId: loreStoryNotes.loreEntryId, notesMd: loreStoryNotes.notesMd })
					.from(loreStoryNotes)
					.where(and(eq(loreStoryNotes.storyId, storyId), inArray(loreStoryNotes.loreEntryId, ids)))
			: [];
	const noteFor = new Map(noteRows.map((n) => [n.loreEntryId, n.notesMd] as const));

	return selected.map((row) => ({
		id: row.id,
		title: row.title,
		summaryMd: row.summaryMd,
		bodyMd: row.bodyMd,
		details: row.details ?? [],
		keywords: row.keywords ?? [],
		storyNote: noteFor.get(row.id) ?? null,
		activation: row.activationMode === 'always' ? 'always' : 'keyword'
	}));
}

export type ScopeNote = {
	title: string | null;
	bodyMd: string;
	scope: 'story' | 'universe';
};

// The writer's freeform notes in scope: this story's notes, then the universe's
// (the "From the universe" set the story view already peeks at). Pinned first.
export async function scopeNotes(
	db: Database,
	userId: string,
	universeId: string,
	storyId?: string
): Promise<ScopeNote[]> {
	// The universe surface has no story focus, so it shows only universe notes.
	const storyRows = storyId
		? await db
				.select({ title: notes.title, bodyMd: notes.bodyMd })
				.from(notes)
				.where(and(eq(notes.ownerId, userId), eq(notes.storyId, storyId)))
				.orderBy(desc(notes.pinned), desc(notes.updatedAt))
		: [];
	const universeRows = await db
		.select({ title: notes.title, bodyMd: notes.bodyMd })
		.from(notes)
		.where(and(eq(notes.ownerId, userId), eq(notes.universeId, universeId), isNull(notes.storyId)))
		.orderBy(desc(notes.pinned), desc(notes.updatedAt));
	return [
		...storyRows.map((n) => ({ ...n, scope: 'story' as const })),
		...universeRows.map((n) => ({ ...n, scope: 'universe' as const }))
	];
}
