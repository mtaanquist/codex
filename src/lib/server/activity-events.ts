import { and, desc, eq, gt, lt, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import {
	activityEvents,
	chapters,
	characters,
	loreEntries,
	notes,
	places,
	scenes,
	series,
	stories,
	universes,
	users
} from './db/schema.ts';
import { chapterShown } from './chapter-sql.ts';
import {
	ACTIVITY_EVENT_DAYS,
	ACTIVITY_PAGE_SIZE,
	type ActivityAction,
	type ActivityActor,
	type ActivityItemKind
} from '../activity-log.ts';
import { pageIndex } from './paging.ts';

// The account activity log's events (#2227). Every write happens in the
// transaction of the change it records: the change and its event commit
// together, or neither does.

export type EventActor = { actor: ActivityActor; actorName?: string | null };

export const BY_WRITER: EventActor = { actor: 'writer' };
export const BY_ASSISTANT: EventActor = { actor: 'assistant' };

export type ActivityEventInput = EventActor & {
	action: ActivityAction;
	itemKind: ActivityItemKind;
	itemId: string;
	previousTitle?: string | null;
	destination?: string | null;
};

// A run of renames of one item this close together (a title typed into an
// autosaving field) is kept as one event.
const RENAME_RUN_MINUTES = 10;
// A run that gave an untitled item its first title (hidden from the log)
// takes in only saves this close together: the rest of the same typing. A
// later change is a real rename, from the title the item had by then.
const FIRST_TITLE_GAP_SECONDS = 60;
// Accepted edits by one source to one item, each this close to the last (a
// pass through a reviewer's suggestions), show as one row with a count. They
// are stored one by one, so the accept and its event still commit together.
const EDIT_RUN_MINUTES = 10;

type ItemRow = { ownerId: string; title: string | null; context: string | null };

// The item's owner, title and story or universe, as the row stands now.
async function itemRow(
	tx: Database,
	kind: ActivityItemKind,
	id: string
): Promise<ItemRow | undefined> {
	switch (kind) {
		case 'scene': {
			const [row] = await tx
				.select({ ownerId: stories.ownerId, title: scenes.title, context: stories.title })
				.from(scenes)
				.innerJoin(stories, eq(stories.id, scenes.storyId))
				.where(eq(scenes.id, id));
			return row;
		}
		case 'chapter': {
			const [row] = await tx
				.select({ ownerId: stories.ownerId, title: chapterShown, context: stories.title })
				.from(chapters)
				.innerJoin(stories, eq(stories.id, chapters.storyId))
				.where(eq(chapters.id, id));
			return row;
		}
		case 'story': {
			const [row] = await tx
				.select({ ownerId: stories.ownerId, title: stories.title, context: universes.name })
				.from(stories)
				.innerJoin(universes, eq(universes.id, stories.universeId))
				.where(eq(stories.id, id));
			return row;
		}
		case 'note': {
			const [row] = await tx
				.select({
					ownerId: notes.ownerId,
					title: notes.title,
					context: sql<string | null>`coalesce(${stories.title}, ${universes.name})`
				})
				.from(notes)
				.leftJoin(stories, eq(stories.id, notes.storyId))
				.leftJoin(universes, eq(universes.id, notes.universeId))
				.where(eq(notes.id, id));
			return row;
		}
		case 'character':
		case 'place': {
			const table = kind === 'character' ? characters : places;
			const [row] = await tx
				.select({ ownerId: table.ownerId, title: table.name, context: universes.name })
				.from(table)
				.innerJoin(universes, eq(universes.id, table.universeId))
				.where(eq(table.id, id));
			return row;
		}
		case 'universe': {
			const [row] = await tx
				.select({
					ownerId: universes.ownerId,
					title: universes.name,
					context: sql<string | null>`null`
				})
				.from(universes)
				.where(eq(universes.id, id));
			return row;
		}
		case 'series': {
			const [row] = await tx
				.select({ ownerId: series.ownerId, title: series.title, context: universes.name })
				.from(series)
				.innerJoin(universes, eq(universes.id, series.universeId))
				.where(eq(series.id, id));
			return row;
		}
		case 'lore_entry': {
			const [row] = await tx
				.select({ ownerId: loreEntries.ownerId, title: loreEntries.title, context: universes.name })
				.from(loreEntries)
				.innerJoin(universes, eq(universes.id, loreEntries.universeId))
				.where(eq(loreEntries.id, id));
			return row;
		}
	}
}

/**
 * Records one event in the caller's transaction. The owner, title and context
 * are read from the item as it stands, so call it after a rename or a move
 * and before a delete that removes the row. An item that is not found
 * records nothing.
 */
export async function recordActivityEvent(tx: Database, event: ActivityEventInput): Promise<void> {
	const item = await itemRow(tx, event.itemKind, event.itemId);
	if (!item) return;
	if (event.action === 'renamed' && event.actor === 'writer') {
		const [run] = await tx
			.select({
				id: activityEvents.id,
				previousTitle: activityEvents.previousTitle,
				recent: sql<boolean>`${activityEvents.createdAt} > clock_timestamp() - make_interval(secs => ${FIRST_TITLE_GAP_SECONDS})`
			})
			.from(activityEvents)
			.where(
				and(
					eq(activityEvents.ownerId, item.ownerId),
					eq(activityEvents.itemId, event.itemId),
					eq(activityEvents.action, 'renamed'),
					eq(activityEvents.actor, 'writer'),
					gt(
						activityEvents.createdAt,
						sql`clock_timestamp() - make_interval(mins => ${RENAME_RUN_MINUTES})`
					)
				)
			)
			.orderBy(desc(activityEvents.createdAt))
			.limit(1)
			.for('update');
		const closesFirstTitle = run && !run.previousTitle && !!event.previousTitle && !run.recent;
		if (run && !closesFirstTitle) {
			// Typed back to where the run started: nothing was renamed.
			if ((run.previousTitle ?? null) === (item.title ?? null)) {
				await tx.delete(activityEvents).where(eq(activityEvents.id, run.id));
			} else {
				await tx
					.update(activityEvents)
					.set({ title: item.title, context: item.context, createdAt: sql`clock_timestamp()` })
					.where(eq(activityEvents.id, run.id));
			}
			return;
		}
	}
	await tx.insert(activityEvents).values({
		ownerId: item.ownerId,
		actor: event.actor,
		actorName: event.actorName ?? null,
		action: event.action,
		itemKind: event.itemKind,
		itemId: event.itemId,
		title: item.title,
		previousTitle: event.previousTitle ?? null,
		destination: event.destination ?? null,
		context: item.context
	});
}

/**
 * Takes the share on the owner's row that an event's insert needs, for a
 * change that should take it before its other locks (the account purge
 * locks the owner first).
 */
export async function holdEventOwner(tx: Database, ownerId: string): Promise<void> {
	await tx.select({ id: users.id }).from(users).where(eq(users.id, ownerId)).for('key share');
}

/** Deletes events older than ACTIVITY_EVENT_DAYS. Run by the worker's daily sweep. */
export async function purgeActivityEvents(db: Database): Promise<number> {
	const removed = await db
		.delete(activityEvents)
		.where(lt(activityEvents.createdAt, sql`now() - make_interval(days => ${ACTIVITY_EVENT_DAYS})`))
		.returning({ id: activityEvents.id });
	return removed.length;
}

type ActivityEventRow = {
	id: string;
	actor: ActivityActor;
	actorName: string | null;
	action: ActivityAction;
	itemKind: ActivityItemKind;
	itemId: string;
	title: string | null;
	previousTitle: string | null;
	destination: string | null;
	context: string | null;
	createdAt: Date;
	// How many accepted edits the row stands for (1 for any other action).
	count: number;
	// Where the item can be opened, while it is still there.
	storySlug: string | null;
	universeSlug: string | null;
	live: boolean;
};

export type ActivityEventPage = {
	rows: ActivityEventRow[];
	page: number;
	hasMore: boolean;
};

/**
 * The owner's events over the last ACTIVITY_EVENT_DAYS days, newest first,
 * paged. Only the owner's own rows are read. Each row says where its item can
 * be opened, when it is still there and not in the trash.
 */
export async function accountEvents(
	db: Database,
	ownerId: string,
	page = 0
): Promise<ActivityEventPage> {
	const index = pageIndex(page);
	const result = await db.execute(sql`
		with shown as (
			select * from activity_events e
			where e.owner_id = ${ownerId}
				and e.created_at >= now() - make_interval(days => ${ACTIVITY_EVENT_DAYS})
				-- A first title on an untitled item is not a rename. Its run is still
				-- stored, so the rest of the typing joins it rather than starting a
				-- rename from a half-typed title.
				and not (e.action = 'renamed' and coalesce(e.previous_title, '') = '')
		),
		-- An accepted edit continues a run when the event before it on the same
		-- item is an accepted edit by the same source, at most EDIT_RUN_MINUTES
		-- earlier. Any other event on the item ends the run, and every other
		-- event is a run of its own.
		previous as (
			select s.*,
				lag(s.action) over item as prev_action,
				lag(s.actor) over item as prev_actor,
				lag(s.actor_name) over item as prev_actor_name,
				lag(s.created_at) over item as prev_created_at
			from shown s
			window item as (partition by s.item_id order by s.created_at, s.id)
		),
		runs as (
			select p.*,
				sum(
					case when p.action = 'edited' and p.prev_action = 'edited'
						and p.prev_actor = p.actor
						and p.prev_actor_name is not distinct from p.actor_name
						and p.prev_created_at >= p.created_at - make_interval(mins => ${EDIT_RUN_MINUTES})
					then 0 else 1 end
				) over (partition by p.item_id order by p.created_at, p.id) as run
			from previous p
		),
		-- A run shows as its newest event.
		ranked as (
			select r.*,
				count(*) over run_of as run_count,
				row_number() over (run_of order by r.created_at desc, r.id desc) as newest
			from runs r
			window run_of as (partition by r.item_id, r.run)
		)
		select e.id, e.actor, e.actor_name, e.action, e.item_kind, e.item_id, e.title,
			e.previous_title, e.destination, e.context, e.created_at, e.run_count,
			l.story_slug, l.universe_slug, l.live
		from ranked e
		left join lateral (
			select x.*, true as live from (
			select st.slug as story_slug, u.slug as universe_slug
			from scenes s join stories st on st.id = s.story_id join universes u on u.id = st.universe_id
			where e.item_kind = 'scene' and s.id = e.item_id and s.deleted_at is null
				and st.deleted_at is null and u.deleted_at is null
			union all
			select st.slug, u.slug
			from chapters c join stories st on st.id = c.story_id join universes u on u.id = st.universe_id
			where e.item_kind = 'chapter' and c.id = e.item_id
				and st.deleted_at is null and u.deleted_at is null
			union all
			select st.slug, u.slug
			from stories st join universes u on u.id = st.universe_id
			where e.item_kind = 'story' and st.id = e.item_id
				and st.deleted_at is null and u.deleted_at is null
			union all
			select st.slug, u.slug
			from notes n
			left join stories st on st.id = n.story_id
			left join universes u on u.id = coalesce(n.universe_id, st.universe_id)
			where e.item_kind = 'note' and n.id = e.item_id and u.deleted_at is null
				and (st.id is null or st.deleted_at is null)
			union all
			select null, u.slug from characters x join universes u on u.id = x.universe_id
			where e.item_kind = 'character' and x.id = e.item_id and x.deleted_at is null
				and u.deleted_at is null
			union all
			select null, u.slug from places x join universes u on u.id = x.universe_id
			where e.item_kind = 'place' and x.id = e.item_id and x.deleted_at is null
				and u.deleted_at is null
			union all
			select null, u.slug from lore_entries x join universes u on u.id = x.universe_id
			where e.item_kind = 'lore_entry' and x.id = e.item_id and x.deleted_at is null
				and u.deleted_at is null
			union all
			select null, u.slug from universes u
			where e.item_kind = 'universe' and u.id = e.item_id and u.deleted_at is null
			union all
			select null, u.slug from series x join universes u on u.id = x.universe_id
			where e.item_kind = 'series' and x.id = e.item_id and u.deleted_at is null
			) x
			limit 1
		) l on true
		where e.newest = 1
		order by e.created_at desc, e.id desc
		limit ${ACTIVITY_PAGE_SIZE + 1} offset ${index * ACTIVITY_PAGE_SIZE}
	`);
	type Raw = {
		id: string;
		actor: ActivityActor;
		actor_name: string | null;
		action: ActivityAction;
		item_kind: ActivityItemKind;
		item_id: string;
		title: string | null;
		previous_title: string | null;
		destination: string | null;
		context: string | null;
		created_at: Date | string;
		run_count: number | string;
		story_slug: string | null;
		universe_slug: string | null;
		live: boolean | null;
	};
	const raw = result.rows as Raw[];
	return {
		rows: raw.slice(0, ACTIVITY_PAGE_SIZE).map((row) => ({
			id: row.id,
			actor: row.actor,
			actorName: row.actor_name,
			action: row.action,
			itemKind: row.item_kind,
			itemId: row.item_id,
			title: row.title,
			previousTitle: row.previous_title,
			destination: row.destination,
			context: row.context,
			createdAt: new Date(row.created_at),
			count: Number(row.run_count),
			storySlug: row.story_slug,
			universeSlug: row.universe_slug,
			live: row.live === true
		})),
		page: index,
		hasMore: raw.length > ACTIVITY_PAGE_SIZE
	};
}
