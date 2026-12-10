// Series: named, ordered groups of stories inside one universe. A story is in
// at most one series, always one of its own universe's. position_in_series is
// a sort key with gaps allowed; the reading number shown to people is a
// story's rank among the series' live stories, so trashing one needs no
// renumbering.
import { and, asc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { series, stories, universes } from './db/schema.ts';
import type { Tx } from './story-delete.ts';
import { BY_WRITER, recordActivityEvent } from './activity-events.ts';
import { movedScenes } from './scene-order.ts';
import { OUT_OF_SERIES } from '../activity-log.ts';

export const SERIES_TITLE_MAX = 200;
export const SERIES_DESCRIPTION_MAX = 20_000;

export type SeriesInput = { title: string; descriptionMd: string | null };

export type SeriesStory = { id: string; slug: string; title: string; number: number };

export type SeriesRow = {
	id: string;
	title: string;
	descriptionMd: string | null;
	stories: SeriesStory[];
};

export type Result = { ok: true } | { ok: false; reason: string };

/**
 * The order stories of a universe are read in: each series in the order it
 * was made, its stories in series order, then stories in no series, oldest
 * first. An ORDER BY list for queries over stories; alias is the stories
 * table's alias in raw SQL. Left out, the table must appear under its own
 * name "stories" (not aliased) in the query.
 */
export function storyReadingOrder(alias?: string): SQL {
	const t = sql.raw(alias ?? '"stories"');
	return sql`(select se.created_at from series se where se.id = ${t}.series_id) asc nulls last,
		${t}.series_id asc nulls last, ${t}.position_in_series asc nulls last,
		${t}.created_at asc, ${t}.id asc`;
}

/** Trims and checks a series title and description; a reason on rejection. */
export function cleanSeriesInput(
	input: SeriesInput
): { ok: true; value: SeriesInput } | { ok: false; reason: string } {
	const title = input.title.trim();
	const descriptionMd = input.descriptionMd?.trim() || null;
	if (!title) return { ok: false, reason: 'The series needs a title.' };
	if (title.length > SERIES_TITLE_MAX) {
		return { ok: false, reason: `Series titles can be at most ${SERIES_TITLE_MAX} characters.` };
	}
	if (descriptionMd && descriptionMd.length > SERIES_DESCRIPTION_MAX) {
		return {
			ok: false,
			reason: `Series descriptions can be at most ${SERIES_DESCRIPTION_MAX} characters.`
		};
	}
	// Postgres text cannot hold a NUL. (validation.ts has the same check, but
	// it pulls in SvelteKit, and the worker loads this module.)
	if (title.includes('\0') || descriptionMd?.includes('\0')) {
		return { ok: false, reason: 'The series has a character that cannot be saved.' };
	}
	return { ok: true, value: { title, descriptionMd } };
}

/** The universe's series, oldest first, each with its live stories in order;
 * none while the universe is in the trash. Callers check who may see them. */
export async function listSeries(db: Database, universeId: string): Promise<SeriesRow[]> {
	const rows = await db
		.select({ id: series.id, title: series.title, descriptionMd: series.descriptionMd })
		.from(series)
		.innerJoin(universes, eq(universes.id, series.universeId))
		.where(and(eq(series.universeId, universeId), isNull(universes.deletedAt)))
		.orderBy(asc(series.createdAt), asc(series.id));
	const members = await db
		.select({
			id: stories.id,
			slug: stories.slug,
			title: stories.title,
			seriesId: stories.seriesId
		})
		.from(stories)
		.where(
			and(
				eq(stories.universeId, universeId),
				isNull(stories.deletedAt),
				sql`${stories.seriesId} is not null`
			)
		)
		.orderBy(asc(stories.positionInSeries), asc(stories.createdAt), asc(stories.id));
	const bySeries = new Map<string, SeriesStory[]>();
	for (const member of members) {
		const list = bySeries.get(member.seriesId as string) ?? [];
		list.push({ id: member.id, slug: member.slug, title: member.title, number: list.length + 1 });
		bySeries.set(member.seriesId as string, list);
	}
	return rows.map((row) => ({ ...row, stories: bySeries.get(row.id) ?? [] }));
}

/**
 * A story's place in its series: the series title and the story's reading
 * number (its rank among the series' live stories, as listSeries counts it).
 * Null when the story is in no series, or it or its universe is in the trash.
 */
export async function storySeriesPlace(
	db: Database,
	storyId: string
): Promise<{ seriesId: string; title: string; number: number } | null> {
	const result = await db.execute(sql`
		select se.id, se.title, (
			select count(*) from stories o
			where o.series_id = s.series_id and o.deleted_at is null
				and (o.position_in_series, o.created_at, o.id)
					<= (s.position_in_series, s.created_at, s.id)
		)::int as number
		from stories s join series se on se.id = s.series_id and se.universe_id = s.universe_id
		join universes u on u.id = s.universe_id and u.deleted_at is null
		where s.id = ${storyId} and s.deleted_at is null
	`);
	const row = result.rows[0] as { id: string; title: string; number: number } | undefined;
	return row ? { seriesId: row.id, title: row.title, number: row.number } : null;
}

// Lock order for every series write, matching restoreStory and the purges:
// the account row (shared), then the universe row (shared), then series rows
// (lowest id first), then story rows. A universe or account purge locks the
// account first, so a series write either finishes before it or waits at the
// start; and every series write locks a series before its stories, so a move
// and a reorder take turns instead of deadlocking.
// Null when the universe is gone; else whether it is the standalone-stories
// universe, which holds no series.
async function lockOwnerAndUniverse(
	tx: Tx,
	ownerId: string,
	universeId: string
): Promise<{ standalone: boolean } | null> {
	await tx.execute(sql`select id from users where id = ${ownerId} for share`);
	const result = await tx.execute(sql`
		select standalone from universes
		where id = ${universeId} and owner_id = ${ownerId} and deleted_at is null
		for share
	`);
	const row = result.rows[0] as { standalone: boolean } | undefined;
	return row ? { standalone: row.standalone } : null;
}

export const STANDALONE_NO_SERIES = 'Standalone stories cannot be put in a series.';

// The series rows the owner has in the universe, locked for update in id order.
async function lockSeries(
	tx: Tx,
	ownerId: string,
	universeId: string,
	ids: string[]
): Promise<Set<string>> {
	const sorted = [...new Set(ids)].sort();
	const found = new Set<string>();
	for (const id of sorted) {
		const result = await tx.execute(sql`
			select id from series
			where id = ${id} and owner_id = ${ownerId} and universe_id = ${universeId}
			for update
		`);
		if (result.rows.length > 0) found.add(id);
	}
	return found;
}

// The series' universe, read without a lock to start the lock order above.
async function seriesUniverse(tx: Tx, ownerId: string, seriesId: string): Promise<string | null> {
	const [row] = await tx
		.select({ universeId: series.universeId })
		.from(series)
		.where(and(eq(series.id, seriesId), eq(series.ownerId, ownerId)));
	return row?.universeId ?? null;
}

// Locks the owner, the universe and the series; false when any is gone.
async function lockOwnedSeries(tx: Tx, ownerId: string, seriesId: string): Promise<boolean> {
	const universeId = await seriesUniverse(tx, ownerId, seriesId);
	if (!universeId || !(await lockOwnerAndUniverse(tx, ownerId, universeId))) return false;
	return (await lockSeries(tx, ownerId, universeId, [seriesId])).has(seriesId);
}

// Locks a series' stories in id order before an update that changes them all.
// The update alone would lock them in scan order, and a bulk write such as a
// warning rename's limit move (tags.ts) locks stories in id order.
async function lockSeriesStories(tx: Tx, seriesId: string): Promise<void> {
	await tx
		.select({ id: stories.id })
		.from(stories)
		.where(eq(stories.seriesId, seriesId))
		.orderBy(asc(stories.id))
		.for('no key update');
}

/** Creates a series in a universe the owner has; null when the universe is gone. */
export async function createSeries(
	db: Database,
	ownerId: string,
	universeId: string,
	input: SeriesInput
): Promise<({ ok: true; id: string } | { ok: false; reason: string }) | null> {
	const clean = cleanSeriesInput(input);
	if (!clean.ok) return clean;
	return db.transaction(async (tx) => {
		const universe = await lockOwnerAndUniverse(tx, ownerId, universeId);
		if (!universe) return null;
		if (universe.standalone) return { ok: false, reason: STANDALONE_NO_SERIES } as const;
		const [row] = await tx
			.insert(series)
			.values({ universeId, ownerId, ...clean.value })
			.returning({ id: series.id });
		return { ok: true, id: row.id } as const;
	});
}

/** Renames or re-describes a series; null when it is gone. */
export async function updateSeries(
	db: Database,
	ownerId: string,
	seriesId: string,
	input: SeriesInput
): Promise<Result | null> {
	const clean = cleanSeriesInput(input);
	if (!clean.ok) return clean;
	return db.transaction(async (tx) => {
		if (!(await lockOwnedSeries(tx, ownerId, seriesId))) return null;
		const [before] = await tx
			.select({ title: series.title })
			.from(series)
			.where(eq(series.id, seriesId));
		await tx.update(series).set(clean.value).where(eq(series.id, seriesId));
		if (before && before.title !== clean.value.title) {
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'renamed',
				itemKind: 'series',
				itemId: seriesId,
				previousTitle: before.title
			});
		}
		return { ok: true } as const;
	});
}

/** Deletes a series. Its stories stay in the universe, in no series. */
export async function deleteSeries(
	db: Database,
	ownerId: string,
	seriesId: string
): Promise<boolean> {
	return db.transaction(async (tx) => {
		if (!(await lockOwnedSeries(tx, ownerId, seriesId))) return false;
		await lockSeriesStories(tx, seriesId);
		// Before the delete, which takes the row and its title.
		await recordActivityEvent(tx, {
			...BY_WRITER,
			action: 'deleted',
			itemKind: 'series',
			itemId: seriesId
		});
		// Series membership is not an edit: keep updated_at (its $onUpdate would bump it).
		await tx
			.update(stories)
			.set({ seriesId: null, positionInSeries: null, updatedAt: sql`${stories.updatedAt}` })
			.where(eq(stories.seriesId, seriesId));
		await tx.delete(series).where(eq(series.id, seriesId));
		return true;
	});
}

/**
 * Puts a story into a series at the end, or takes it out with seriesId null.
 * The series must be in the story's own universe. Choosing the series the
 * story is already in leaves its place alone. Trashed stories can move too.
 * Null when the story or its universe is gone. With from, the move only
 * happens while the story is still in that series (null: in none); otherwise
 * it is refused as moved, so a page showing an old list cannot move it.
 */
export async function setStorySeries(
	db: Database,
	ownerId: string,
	storyId: string,
	seriesId: string | null,
	options: { from?: string | null } = {}
): Promise<Result | null> {
	// A move that lands between the first read and the locks only means the
	// read was stale; nothing is written yet, so read again.
	for (let attempt = 0; attempt < 3; attempt++) {
		const result = await trySetStorySeries(db, ownerId, storyId, seriesId, options.from);
		if (result !== 'stale') return result;
	}
	return { ok: false, reason: 'The story changed meanwhile. Try again.' };
}

export const STORY_MOVED = 'The story was moved meanwhile. Try again.';

async function trySetStorySeries(
	db: Database,
	ownerId: string,
	storyId: string,
	seriesId: string | null,
	from: string | null | undefined
): Promise<Result | null | 'stale'> {
	return db.transaction(async (tx) => {
		const [seen] = await tx
			.select({ universeId: stories.universeId, seriesId: stories.seriesId })
			.from(stories)
			.where(and(eq(stories.id, storyId), eq(stories.ownerId, ownerId)));
		const universe = seen && (await lockOwnerAndUniverse(tx, ownerId, seen.universeId));
		if (!universe) return null;
		if (seriesId !== null && universe.standalone) {
			return { ok: false, reason: STANDALONE_NO_SERIES } as const;
		}
		// The story's current series as well as the target, so a reorder of
		// either waits for this move (or this waits for it).
		const wanted = [seriesId, seen.seriesId].filter((id): id is string => id !== null);
		const locked = await lockSeries(tx, ownerId, seen.universeId, wanted);
		if (seriesId !== null && !locked.has(seriesId)) {
			return { ok: false, reason: 'Pick a series from this universe.' } as const;
		}
		const [story] = await tx
			.select({ seriesId: stories.seriesId })
			.from(stories)
			.where(eq(stories.id, storyId))
			.for('no key update');
		if (!story) return null;
		// Moved by another write between the first read and the locks: its
		// series is not locked here, so start over rather than race it.
		if (story.seriesId !== seen.seriesId) return 'stale' as const;
		if (from !== undefined && story.seriesId !== from) {
			return { ok: false, reason: STORY_MOVED } as const;
		}
		if (story.seriesId === seriesId) return { ok: true } as const;
		if (seriesId === null) {
			await tx
				.update(stories)
				.set({ seriesId: null, positionInSeries: null, updatedAt: sql`${stories.updatedAt}` })
				.where(eq(stories.id, storyId));
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'moved',
				itemKind: 'story',
				itemId: storyId,
				destination: OUT_OF_SERIES
			});
			return { ok: true } as const;
		}
		await tx.execute(sql`
			update stories set series_id = ${seriesId},
				position_in_series = coalesce(
					(select max(position_in_series) from stories where series_id = ${seriesId}), 0
				) + 1
			where id = ${storyId}
		`);
		const [target] = await tx
			.select({ title: series.title })
			.from(series)
			.where(eq(series.id, seriesId));
		await recordActivityEvent(tx, {
			...BY_WRITER,
			action: 'moved',
			itemKind: 'story',
			itemId: storyId,
			destination: target ? `the series ${target.title}` : null
		});
		return { ok: true } as const;
	});
}

/**
 * Sets the reading order of a series. storyIds must name every live story in
 * it, once each, in the new order. Trashed stories in the series keep their
 * relative order after the live ones, so a restore puts them back at the end.
 */
export async function reorderSeries(
	db: Database,
	ownerId: string,
	seriesId: string,
	storyIds: string[]
): Promise<Result | null> {
	return db.transaction(async (tx) => {
		if (!(await lockOwnedSeries(tx, ownerId, seriesId))) return null;
		await lockSeriesStories(tx, seriesId);
		const members = await tx
			.select({ id: stories.id, deletedAt: stories.deletedAt })
			.from(stories)
			.where(eq(stories.seriesId, seriesId))
			.orderBy(asc(stories.positionInSeries), asc(stories.createdAt), asc(stories.id));
		const live = members.filter((m) => !m.deletedAt).map((m) => m.id);
		const given = new Set(storyIds);
		if (
			given.size !== storyIds.length ||
			given.size !== live.length ||
			live.some((id) => !given.has(id))
		) {
			return {
				ok: false,
				reason: 'The series changed while you were ordering it. Try again.'
			} as const;
		}
		const order = [...storyIds, ...members.filter((m) => m.deletedAt).map((m) => m.id)];
		// Every move into or out of this series locks it, so the members read
		// above still hold; the series check is a guard all the same.
		await tx.execute(sql`
			update stories set position_in_series = o.n
			from unnest(array[${sql.join(
				order.map((id) => sql`${id}`),
				sql`, `
			)}]::uuid[]) with ordinality as o(id, n)
			where stories.id = o.id and stories.series_id = ${seriesId}
		`);
		const [named] = await tx
			.select({ title: series.title })
			.from(series)
			.where(eq(series.id, seriesId));
		for (const id of movedScenes(live, storyIds)) {
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'moved',
				itemKind: 'story',
				itemId: id,
				destination: named
					? `place ${storyIds.indexOf(id) + 1} in the series ${named.title}`
					: `place ${storyIds.indexOf(id) + 1} in its series`
			});
		}
		return { ok: true } as const;
	});
}

// Compares a story (the row alias given, `stories` by default) with the focus
// story in the focus story's series, in the reading order listSeries uses.
// False for a story in another series or in none.
function placeAgainst(focusStoryId: string, alias: string, op: '<' | '>'): SQL {
	const t = sql.raw(alias);
	return sql`exists (
		select 1 from stories focus
		where focus.id = ${focusStoryId}
			and focus.series_id = ${t}.series_id
			and (${t}.position_in_series, ${t}.created_at, ${t}.id)
				${sql.raw(op)} (focus.position_in_series, focus.created_at, focus.id)
	)`;
}

/** Whether a story is an earlier book than the focus story in the focus story's series. */
export function earlierBookThan(focusStoryId: string, alias = 'stories'): SQL {
	return placeAgainst(focusStoryId, alias, '<');
}

/**
 * Whether a story is a later book than the focus story in the focus story's
 * series. The Assistant leaves these out of what it treats as canon for the
 * focus story: they have not happened yet for it.
 */
export function laterBookThan(focusStoryId: string, alias = 'stories'): SQL {
	return placeAgainst(focusStoryId, alias, '>');
}

export type SeriesPlace = {
	seriesId: string;
	seriesTitle: string;
	// The reading number, and how many live books the series has.
	number: number;
	of: number;
};

/** Each live story in a series of the universe, by story id, with its place there. */
export async function seriesPlaces(
	db: Database,
	universeId: string
): Promise<Map<string, SeriesPlace>> {
	const places = new Map<string, SeriesPlace>();
	for (const row of await listSeries(db, universeId)) {
		for (const story of row.stories) {
			places.set(story.id, {
				seriesId: row.id,
				seriesTitle: row.title,
				number: story.number,
				of: row.stories.length
			});
		}
	}
	return places;
}

/** The series a story is in, as the Assistant's tools give it: null when in none. */
export function seriesField(place: SeriesPlace | undefined | null) {
	return place ? { id: place.seriesId, title: place.seriesTitle, number: place.number } : null;
}

/** "Book 2 of 3 in the series "Title"", for a line the Assistant reads. */
export function seriesPlaceLine(place: SeriesPlace): string {
	return `Book ${place.number} of ${place.of} in the series "${place.seriesTitle}"`;
}

export type OrderedStory = {
	id: string;
	seriesId: string | null;
	// Out of the trash and read by the Assistant.
	readable: boolean;
};

/** Every story of the universe, trashed ones too, in reading order. */
export async function universeStoryOrder(
	db: Database,
	universeId: string
): Promise<OrderedStory[]> {
	const rows = await db
		.select({
			id: stories.id,
			seriesId: stories.seriesId,
			readable: sql<boolean>`(${stories.deletedAt} is null and not (${stories.llmConfig} @> '{"enabled": false}'::jsonb))`
		})
		.from(stories)
		.where(eq(stories.universeId, universeId))
		.orderBy(storyReadingOrder());
	return rows;
}

/**
 * Whether a story is canon for the focus story: anything but a later book of
 * its series. In memory, from universeStoryOrder: within a series the reading
 * order is the order laterBookThan compares in.
 */
export function canonForBook(
	order: OrderedStory[],
	focusStoryId: string
): (storyId: string) => boolean {
	const rank = new Map(order.map((story, i) => [story.id, i]));
	const focus = order.find((story) => story.id === focusStoryId);
	const focusRank = rank.get(focusStoryId) ?? -1;
	const seriesOf = new Map(order.map((story) => [story.id, story.seriesId]));
	return (storyId) =>
		!focus?.seriesId ||
		seriesOf.get(storyId) !== focus.seriesId ||
		(rank.get(storyId) ?? -1) <= focusRank;
}

/**
 * The readable books that come before a later book of their series among
 * these stories (the ones a character's universe arc reads, say), in reading
 * order. A book need not be among the stories itself: a book between two of
 * them counts too.
 */
export function booksBeforeLastRead(order: OrderedStory[], storyIds: string[]): string[] {
	const given = new Set(storyIds);
	const lastIn = new Map<string, number>();
	order.forEach((story, i) => {
		if (story.seriesId && given.has(story.id)) lastIn.set(story.seriesId, i);
	});
	return order
		.filter(
			(story, i) =>
				story.readable && story.seriesId !== null && i < (lastIn.get(story.seriesId) ?? -1)
		)
		.map((story) => story.id);
}
