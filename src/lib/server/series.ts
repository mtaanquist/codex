// Series: named, ordered groups of stories inside one universe. A story is in
// at most one series, always one of its own universe's. position_in_series is
// a sort key with gaps allowed; the reading number shown to people is a
// story's rank among the series' live stories, so trashing one needs no
// renumbering.
import { and, asc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { series, stories, universes } from './db/schema.ts';
import type { Tx } from './story-delete.ts';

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

// Lock order for every series write, matching restoreStory and the purges:
// the account row (shared), then the universe row (shared), then series rows
// (lowest id first), then story rows. A universe or account purge locks the
// account first, so a series write either finishes before it or waits at the
// start; and every series write locks a series before its stories, so a move
// and a reorder take turns instead of deadlocking.
async function lockOwnerAndUniverse(tx: Tx, ownerId: string, universeId: string): Promise<boolean> {
	await tx.execute(sql`select id from users where id = ${ownerId} for share`);
	const result = await tx.execute(sql`
		select id from universes
		where id = ${universeId} and owner_id = ${ownerId} and deleted_at is null
		for share
	`);
	return result.rows.length > 0;
}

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
		if (!(await lockOwnerAndUniverse(tx, ownerId, universeId))) return null;
		await lockSeriesTitle(tx, universeId, clean.value.title);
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
		const universeId = await seriesUniverse(tx, ownerId, seriesId);
		if (!universeId || !(await lockOwnerAndUniverse(tx, ownerId, universeId))) return null;
		await lockSeriesTitle(tx, universeId, clean.value.title);
		if (!(await lockSeries(tx, ownerId, universeId, [seriesId])).has(seriesId)) return null;
		await tx.update(series).set(clean.value).where(eq(series.id, seriesId));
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
		await tx
			.update(stories)
			.set({ seriesId: null, positionInSeries: null })
			.where(eq(stories.seriesId, seriesId));
		await tx.delete(series).where(eq(series.id, seriesId));
		return true;
	});
}

/**
 * Puts a story into a series at the end, or takes it out with seriesId null.
 * The series must be in the story's own universe. Choosing the series the
 * story is already in leaves its place alone. Trashed stories can move too.
 * Null when the story or its universe is gone.
 */
export async function setStorySeries(
	db: Database,
	ownerId: string,
	storyId: string,
	seriesId: string | null
): Promise<Result | null> {
	// A move that lands between the first read and the locks only means the
	// read was stale; nothing is written yet, so read again.
	for (let attempt = 0; attempt < 3; attempt++) {
		const result = await trySetStorySeries(db, ownerId, storyId, seriesId);
		if (result !== 'stale') return result;
	}
	return { ok: false, reason: 'The story changed meanwhile. Try again.' };
}

async function trySetStorySeries(
	db: Database,
	ownerId: string,
	storyId: string,
	seriesId: string | null
): Promise<Result | null | 'stale'> {
	return db.transaction(async (tx) => {
		const [seen] = await tx
			.select({ universeId: stories.universeId, seriesId: stories.seriesId })
			.from(stories)
			.where(and(eq(stories.id, storyId), eq(stories.ownerId, ownerId)));
		if (!seen || !(await lockOwnerAndUniverse(tx, ownerId, seen.universeId))) return null;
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
		if (story.seriesId === seriesId) return { ok: true } as const;
		if (seriesId === null) {
			await tx
				.update(stories)
				.set({ seriesId: null, positionInSeries: null })
				.where(eq(stories.id, storyId));
			return { ok: true } as const;
		}
		await tx.execute(sql`
			update stories set series_id = ${seriesId},
				position_in_series = coalesce(
					(select max(position_in_series) from stories where series_id = ${seriesId}), 0
				) + 1
			where id = ${storyId}
		`);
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
				reason: 'The series changed while you were ordering it. Reload and try again.'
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
		return { ok: true } as const;
	});
}

/** A story's series title and reading number, or null when it is in none. */
export async function storySeriesPlace(
	db: Database,
	storyId: string
): Promise<{ title: string; number: number } | null> {
	const result = await db.execute(sql`
		select s.title, (
			select count(*) from stories o
			where o.series_id = st.series_id and o.deleted_at is null and o.id <> st.id
				and (o.position_in_series, o.created_at, o.id)
					< (st.position_in_series, st.created_at, st.id)
		)::int + 1 as number
		from stories st join series s on s.id = st.series_id
		where st.id = ${storyId}
	`);
	const row = result.rows[0] as { title: string; number: number } | undefined;
	return row ? { title: row.title, number: Number(row.number) } : null;
}

/** The ids of the universe's series with exactly this title. */
export async function seriesIdsByTitle(
	db: Database | Tx,
	universeId: string,
	title: string
): Promise<string[]> {
	const rows = await db
		.select({ id: series.id })
		.from(series)
		.where(and(eq(series.universeId, universeId), eq(series.title, title)))
		.orderBy(asc(series.createdAt), asc(series.id));
	return rows.map((row) => row.id);
}

// One series title in one universe, held until the transaction ends, so an
// import looking a title up and a create or rename choosing it take turns
// and cannot leave two series with the same title. Taken after the universe
// row and before any series row (see the lock order above).
async function lockSeriesTitle(tx: Tx, universeId: string, title: string): Promise<void> {
	await tx.execute(
		sql`select pg_advisory_xact_lock(hashtextextended(${`series-title:${universeId}:${title}`}, 0))`
	);
}

export type ImportSeriesOutcome = 'join' | 'create' | 'ambiguous' | 'invalid';

/** What an import naming this series title would do in the universe. */
export async function importSeriesOutcome(
	db: Database,
	universeId: string,
	title: string
): Promise<ImportSeriesOutcome> {
	const clean = cleanSeriesInput({ title, descriptionMd: null });
	if (!clean.ok) return 'invalid';
	const ids = await seriesIdsByTitle(db, universeId, clean.value.title);
	return ids.length === 0 ? 'create' : ids.length === 1 ? 'join' : 'ambiguous';
}

/**
 * Inside an import's transaction: the universe's one series with this
 * title, locked, or a new one when there is none. When several share the
 * title, the title is not usable, or the universe is in the trash, the
 * outcome says so instead. Follows the lock order above, except that the
 * account row is not waited for: the import's earlier inserts already hold
 * it and the universe row in key share mode, so waiting could deadlock with
 * a purge that holds the account and waits to delete the universe. The lock
 * fails at once instead (SQLSTATE 55P03) and runImport starts over.
 */
export async function seriesForImport(
	tx: Tx,
	universe: { id: string; ownerId: string },
	title: string
): Promise<{ id: string } | { id: null; outcome: 'ambiguous' | 'invalid' | 'gone' }> {
	const clean = cleanSeriesInput({ title, descriptionMd: null });
	if (!clean.ok) return { id: null, outcome: 'invalid' };
	const name = clean.value.title;
	await tx.execute(sql`select id from users where id = ${universe.ownerId} for share nowait`);
	const live = await tx.execute(sql`
		select id from universes
		where id = ${universe.id} and owner_id = ${universe.ownerId} and deleted_at is null
		for share
	`);
	if (live.rows.length === 0) return { id: null, outcome: 'gone' };
	await lockSeriesTitle(tx, universe.id, name);
	// A rename does not hold the old title's lock, so a series found here can
	// lose the title before its row is locked; look again then. A series that
	// keeps slipping away is not guessed at.
	for (let attempt = 0; attempt < 3; attempt++) {
		const ids = await seriesIdsByTitle(tx, universe.id, name);
		if (ids.length > 1) return { id: null, outcome: 'ambiguous' };
		if (ids.length === 0) break;
		const locked = await lockSeries(tx, universe.ownerId, universe.id, ids);
		const [row] = await tx
			.select({ title: series.title })
			.from(series)
			.where(eq(series.id, ids[0]));
		if (locked.has(ids[0]) && row?.title === name) return { id: ids[0] };
		if (attempt === 2) return { id: null, outcome: 'ambiguous' };
	}
	const [row] = await tx
		.insert(series)
		.values({ universeId: universe.id, ownerId: universe.ownerId, title: name })
		.returning({ id: series.id });
	return { id: row.id };
}
