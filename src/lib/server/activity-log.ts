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

export type ActivityRow = ItemDayChange & {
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
		select 'chapter', c.id, c.title, st.title, st.slug, u.slug
		from chapters c
		join stories st on st.id = c.story_id
		join universes u on u.id = st.universe_id
		where st.owner_id = ${userId} and st.deleted_at is null and u.deleted_at is null
		union all
		select 'note', n.id, n.title, coalesce(st.title, u.name), st.slug, u.slug
		from notes n
		left join stories st on st.id = n.story_id
		join universes u on u.id = coalesce(n.universe_id, st.universe_id)
		where n.owner_id = ${userId} and u.deleted_at is null
			and (st.id is null or st.deleted_at is null)
		union all
		select 'character', x.id, x.name, u.name, null, u.slug
		from characters x join universes u on u.id = x.universe_id
		where x.owner_id = ${userId} and u.deleted_at is null
		union all
		select 'place', x.id, x.name, u.name, null, u.slug
		from places x join universes u on u.id = x.universe_id
		where x.owner_id = ${userId} and u.deleted_at is null
		union all
		select 'lore_entry', x.id, x.title, u.name, null, u.slug
		from lore_entries x join universes u on u.id = x.universe_id
		where x.owner_id = ${userId} and u.deleted_at is null`;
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
	const clock = await db.execute(sql`
		select (((now() at time zone ${timezone})::date - ${ACTIVITY_DAYS}::int + 1)::timestamp
			at time zone ${timezone}) as bound
	`);
	const { bound } = clock.rows[0] as { bound: Date };

	// The last revision per item per day carries its end-of-day word count;
	// the day lands in an inner select so distinct-on and order-by name the
	// same expression.
	const dayRows = await db.execute(sql`
		with items as (${ownedItems(userId)})
		select picked.kind, picked.id, picked.day, ${words('picked')}::int as words,
			picked.name, picked.context, picked.story_slug, picked.universe_slug
		from (
			select distinct on (x.kind, x.id, x.day) x.*
			from (
				select i.kind, i.id, i.name, i.context, i.story_slug, i.universe_slug,
					((r.created_at at time zone ${timezone})::date)::text as day,
					r.word_count, r.body_md, r.created_at
				from items i
				join revisions r on r.entity_type = i.kind and r.entity_id = i.id
					and r.created_at >= ${bound}
			) x
			order by x.kind, x.id, x.day, x.created_at desc
		) picked
	`);
	// Each touched item's last count from before the window, so its first day
	// in the window diffs against real prior work instead of zero.
	const baselineRows = await db.execute(sql`
		with items as (${ownedItems(userId)})
		select i.kind, i.id, ${words('r')}::int as words
		from items i
		cross join lateral (
			select rv.word_count, rv.body_md
			from revisions rv
			where rv.entity_type = i.kind and rv.entity_id = i.id and rv.created_at < ${bound}
			order by rv.created_at desc
			limit 1
		) r
		where exists (
			select 1 from revisions w
			where w.entity_type = i.kind and w.entity_id = i.id and w.created_at >= ${bound}
		)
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
	const baseline = new Map(
		(baselineRows.rows as { kind: string; id: string; words: number }[]).map((row) => [
			`${row.kind}:${row.id}`,
			row.words
		])
	);
	const all = itemDayChanges(days, baseline);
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
