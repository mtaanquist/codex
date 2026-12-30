import { sql } from 'drizzle-orm';
import type { Database } from './auth';
import { WORDS_SQL } from './insights';
import {
	ACTIVITY_DAYS,
	ACTIVITY_PAGE_SIZE,
	itemDayChanges,
	type ActivityKind,
	type ItemDayChange
} from '../activity-log';
import { pageIndex } from './paging';

type ActivityRow = ItemDayChange & {
	name: string | null;
	// The story the item belongs to, or for a universe item its universe.
	context: string | null;
	storySlug: string | null;
	universeSlug: string | null;
};

export type ActivityPage = {
	rows: ActivityRow[];
	page: number;
	hasMore: boolean;
};

type ItemInfo = {
	name: string | null;
	context: string | null;
	storySlug: string | null;
	universeSlug: string | null;
};

// Every live item the user owns that has a version history, with what the
// log shows next to it. Trashed stories and universes stay out, as they do
// in the universe timeline.
function ownedItems(userId: string) {
	return sql`
		select 'scene'::text as kind, s.id, s.title as name, st.title as context,
			st.slug as story_slug, u.slug as universe_slug
		from scenes s
		join stories st on st.id = s.story_id
		join universes u on u.id = st.universe_id
		where st.owner_id = ${userId} and s.deleted_at is null
			and st.deleted_at is null and u.deleted_at is null

		union all
		select 'note', n.id, n.title, coalesce(st.title, u.name), st.slug, u.slug
		from notes n
		left join stories st on st.id = n.story_id
		left join universes u on u.id = coalesce(n.universe_id, st.universe_id)
		where n.owner_id = ${userId} and u.deleted_at is null
			and (st.id is null or st.deleted_at is null)
		union all
		select 'character', x.id, x.name, u.name, null, u.slug
		from characters x join universes u on u.id = x.universe_id
		where x.owner_id = ${userId} and x.deleted_at is null and u.deleted_at is null
		union all
		select 'place', x.id, x.name, u.name, null, u.slug
		from places x join universes u on u.id = x.universe_id
		where x.owner_id = ${userId} and x.deleted_at is null and u.deleted_at is null
		union all
		select 'lore_entry', x.id, x.title, u.name, null, u.slug
		from lore_entries x join universes u on u.id = x.universe_id
		where x.owner_id = ${userId} and x.deleted_at is null and u.deleted_at is null`;
}

// Local midnight ACTIVITY_DAYS - 1 days back, so the window holds today. A
// zone Node knows but Postgres does not (their zone data can differ) falls
// back to UTC instead of failing the page.
async function windowStart(db: Database, timezone: string): Promise<{ at: Date; zone: string }> {
	const query = (zone: string) =>
		db.execute(sql`
			select (((now() at time zone ${zone})::date - ${ACTIVITY_DAYS}::int + 1)::timestamp
				at time zone ${zone}) as bound
		`);
	let zone = timezone;
	let result;
	try {
		result = await query(zone);
	} catch (error) {
		// 22023: Postgres does not know the zone. Not run inside a transaction,
		// which a failed statement would leave aborted.
		const failed = error as { code?: string; cause?: { code?: string } };
		if ((failed.cause?.code ?? failed.code) !== '22023') throw error;
		zone = 'UTC';
		result = await query(zone);
	}
	return { at: (result.rows[0] as { bound: Date }).bound, zone };
}

/**
 * The writer's editing over the last ACTIVITY_DAYS days, from version
 * history: one row per item per day it was saved, with the change in its word
 * count. Days follow the writer's timezone. Paged, newest day first.
 */
export async function accountActivity(
	db: Database,
	userId: string,
	timezone: string,
	page = 0
): Promise<ActivityPage> {
	const index = pageIndex(page);
	// Rows from before revisions.word_count existed are counted from the body.
	const words = (alias: string) =>
		sql.raw(`coalesce(${alias}.word_count, ${WORDS_SQL(`${alias}.body_md`)})`);
	const bound = await windowStart(db, timezone);
	const zone = bound.zone;

	// Per item, through the revisions index: the last revision before the
	// window, or the text it was imported with (the count its first day is
	// compared with), once per item that
	// has a save in the window, then the last revision of each day in the
	// window (its end-of-day count). Bodies are read only for the picked rows.
	// Materialized so the planner cannot fold the baseline into the day rows.
	const dayRows = await db.execute(sql`
		with items as (${ownedItems(userId)}),
		touched as materialized (
			select i.*, case when b.found then ${words('b')}::int end as baseline
			from items i
			left join lateral (
				select true as found, rv.word_count, rv.body_md
				from revisions rv
				where rv.entity_type = i.kind and rv.entity_id = i.id
					and (rv.created_at < ${bound.at} or rv.reason = 'import')
				order by rv.created_at desc, rv.id desc
				limit 1
			) b on true
			where exists (
				select 1 from revisions w
				where w.entity_type = i.kind and w.entity_id = i.id and w.created_at >= ${bound.at}
					and w.reason is distinct from 'import'
			)
		)
		select t.kind, t.id, t.name, t.context, t.story_slug, t.universe_slug, t.baseline,
			p.day, ${words('d')}::int as words
		from touched t
		cross join lateral (
			select distinct on (x.day) x.day, x.id
			from (
				select ((r.created_at at time zone ${zone})::date)::text as day, r.created_at, r.id
				from revisions r
				where r.entity_type = t.kind and r.entity_id = t.id and r.created_at >= ${bound.at}
					and r.reason is distinct from 'import'
			) x
			order by x.day, x.created_at desc, x.id desc
		) p
		join revisions d on d.id = p.id
	`);

	type DayRow = {
		kind: ActivityKind;
		id: string;
		day: string;
		words: number;
		name: string | null;
		context: string | null;
		story_slug: string | null;
		universe_slug: string | null;
		baseline: number | null;
	};
	const info = new Map<string, ItemInfo>();
	const days = (dayRows.rows as DayRow[]).map((row) => {
		info.set(`${row.kind}:${row.id}`, {
			name: row.name,
			context: row.context,
			storySlug: row.story_slug,
			universeSlug: row.universe_slug
		});
		return { kind: row.kind, id: row.id, day: row.day, words: row.words };
	});
	const baseline = new Map<string, number>();
	for (const row of dayRows.rows as DayRow[]) {
		if (row.baseline !== null) baseline.set(`${row.kind}:${row.id}`, row.baseline);
	}
	// A save that left the word count as it was (a rename, a relationship
	// recorded on both entries) is not shown.
	// An empty first save is not shown either.
	const all = itemDayChanges(days, baseline).filter(
		(row) => row.change !== 0 && !(row.change === null && row.words === 0)
	);
	const start = index * ACTIVITY_PAGE_SIZE;
	return {
		rows: all.slice(start, start + ACTIVITY_PAGE_SIZE).map((row) => ({
			...row,
			...info.get(`${row.kind}:${row.id}`)!
		})),
		page: index,
		hasMore: all.length > start + ACTIVITY_PAGE_SIZE
	};
}
