// Series: named, ordered groups of stories inside one universe. A story is in
// at most one series, always one of its own universe's. position_in_series is
// a sort key with gaps allowed; the reading number shown to people is a
// story's rank among the series' live stories, so trashing one needs no
// renumbering.
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { series, stories, universes } from './db/schema.ts';
import type { Tx } from './story-delete.ts';
import { checkNoNull } from './validation.ts';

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
	checkNoNull(title, 'title');
	if (descriptionMd) checkNoNull(descriptionMd, 'description');
	return { ok: true, value: { title, descriptionMd } };
}

/** The universe's series, oldest first, each with its live stories in order. */
export async function listSeries(db: Database, universeId: string): Promise<SeriesRow[]> {
	const rows = await db
		.select({ id: series.id, title: series.title, descriptionMd: series.descriptionMd })
		.from(series)
		.where(eq(series.universeId, universeId))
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

// The series row if the user owns it and its universe is live, locked for
// update so membership changes to one series take turns.
async function lockOwnedSeries(
	tx: Tx,
	ownerId: string,
	seriesId: string
): Promise<{ id: string; universeId: string } | null> {
	const result = await tx.execute(sql`
		select s.id, s.universe_id from series s
		join universes u on u.id = s.universe_id and u.deleted_at is null
		where s.id = ${seriesId} and s.owner_id = ${ownerId}
		for update of s
	`);
	const row = result.rows[0] as { id: string; universe_id: string } | undefined;
	return row ? { id: row.id, universeId: row.universe_id } : null;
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
	const [universe] = await db
		.select({ id: universes.id })
		.from(universes)
		.where(
			and(eq(universes.id, universeId), eq(universes.ownerId, ownerId), isNull(universes.deletedAt))
		);
	if (!universe) return null;
	const [row] = await db
		.insert(series)
		.values({ universeId, ownerId, ...clean.value })
		.returning({ id: series.id });
	return { ok: true, id: row.id };
}

/** Renames or re-describes a series; false when it is gone. */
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
 * story is already in leaves its place alone. Trashed stories can move too, so
 * the story only needs to be the owner's.
 */
export async function setStorySeries(
	db: Database,
	ownerId: string,
	storyId: string,
	seriesId: string | null
): Promise<Result | null> {
	return db.transaction(async (tx) => {
		const [story] = await tx
			.select({ id: stories.id, universeId: stories.universeId, seriesId: stories.seriesId })
			.from(stories)
			.where(and(eq(stories.id, storyId), eq(stories.ownerId, ownerId)));
		if (!story) return null;
		if (seriesId === null) {
			await tx
				.update(stories)
				.set({ seriesId: null, positionInSeries: null })
				.where(eq(stories.id, story.id));
			return { ok: true } as const;
		}
		const target = await lockOwnedSeries(tx, ownerId, seriesId);
		if (!target || target.universeId !== story.universeId) {
			return { ok: false, reason: 'Pick a series from this universe.' } as const;
		}
		if (story.seriesId === seriesId) return { ok: true } as const;
		// The series row is locked, so two stories joining at once take turns
		// and get distinct places.
		await tx.execute(sql`
			update stories set series_id = ${seriesId},
				position_in_series = coalesce(
					(select max(position_in_series) from stories where series_id = ${seriesId}), 0
				) + 1
			where id = ${story.id}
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
		await tx.execute(sql`
			update stories set position_in_series = o.n
			from unnest(array[${sql.join(
				order.map((id) => sql`${id}`),
				sql`, `
			)}]::uuid[]) with ordinality as o(id, n)
			where stories.id = o.id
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

// A title from an import file is checked here rather than by cleanSeriesInput,
// which answers a null character with an HTTP error.
function usableImportTitle(title: string): boolean {
	const trimmed = title.trim();
	return trimmed !== '' && trimmed.length <= SERIES_TITLE_MAX && !trimmed.includes('\u0000');
}

export type ImportSeriesOutcome = 'join' | 'create' | 'ambiguous' | 'invalid';

/** What an import naming this series title would do in the universe. */
export async function importSeriesOutcome(
	db: Database,
	universeId: string,
	title: string
): Promise<ImportSeriesOutcome> {
	if (!usableImportTitle(title)) return 'invalid';
	const ids = await seriesIdsByTitle(db, universeId, title.trim());
	return ids.length === 0 ? 'create' : ids.length === 1 ? 'join' : 'ambiguous';
}

/**
 * Inside an import's transaction: the id of the universe's one series with
 * this title, created when there is none. When several share the title, or
 * the title is not usable, the outcome says so instead. A lock per title
 * keeps two imports of one series from creating it twice.
 */
export async function seriesForImport(
	tx: Tx,
	universe: { id: string; ownerId: string },
	title: string
): Promise<{ id: string } | { id: null; outcome: 'ambiguous' | 'invalid' }> {
	if (!usableImportTitle(title)) return { id: null, outcome: 'invalid' };
	const name = title.trim();
	await tx.execute(
		sql`select pg_advisory_xact_lock(hashtextextended(${`series-title:${universe.id}:${name}`}, 0))`
	);
	const ids = await seriesIdsByTitle(tx, universe.id, name);
	if (ids.length > 1) return { id: null, outcome: 'ambiguous' };
	if (ids.length === 1) return { id: ids[0] };
	const [row] = await tx
		.insert(series)
		.values({ universeId: universe.id, ownerId: universe.ownerId, title: name })
		.returning({ id: series.id });
	return { id: row.id };
}
