import type { SearchResult } from '#lib/wire-types';
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { foldQuotes, nameKey } from '../fold-quotes.ts';
import { scenes, stories, universes } from './db/schema.ts';
import { containsText, foldedSql } from './sql-like.ts';
import { storyAssistantOn } from './universe-scope.ts';
import {
	entityAliasColumn,
	entityNameColumn,
	entityTable,
	type EntityType,
	entryStories
} from './entity-lookups.ts';

async function inTurn<T extends readonly unknown[]>(
	queries: T
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
	const results: unknown[] = [];
	for (const query of queries) results.push(await query);
	return results as { -readonly [K in keyof T]: Awaited<T[K]> };
}

// The command palette's search: everything the user owns that has a name,
// matched by substring, each result carrying the link that opens it.

export type { SearchResult } from '#lib/wire-types';

export const PER_TYPE = 5;
// Shorter queries match most prose and cannot use a trigram index, so the
// palette's first keystrokes search names only.
const MIN_PASSAGE_QUERY = 3;

export async function searchAll(
	db: Database,
	userId: string,
	query: string,
	// Restricts the search to one universe (the Assistant's universe-scoped
	// search_text tool); the command palette omits it and searches everything.
	// assistant: leaves out stories the Assistant is muted on, and their scenes.
	// oneAtATime: runs the queries in turn on one connection at a time, for a
	// caller that must not take seven connections at once (an outside app).
	// perType: how many results of each type to return at most.
	opts?: {
		universeId?: string;
		assistant?: boolean;
		oneAtATime?: boolean;
		perType?: number;
	}
): Promise<SearchResult[]> {
	const trimmed = query.trim();
	if (trimmed === '') return [];
	const perType = opts?.perType ?? PER_TYPE;
	// Folded into every subquery's filter; undefined conditions are ignored by
	// drizzle's and(), so an absent universe means no restriction.
	const inUniverse = opts?.universeId ? eq(universes.id, opts.universeId) : undefined;
	const assistantOn = opts?.assistant ? storyAssistantOn() : undefined;

	const entityMatches = (type: EntityType) => {
		const table = entityTable(type);
		const name = entityNameColumn(table);
		return db
			.select({
				id: table.id,
				name,
				universeSlug: universes.slug,
				universeName: universes.name
			})
			.from(table)
			.innerJoin(universes, eq(table.universeId, universes.id))
			.where(
				and(
					eq(table.ownerId, userId),
					isNull(table.deletedAt),
					isNull(universes.deletedAt),
					inUniverse,
					or(
						containsText(name, trimmed),
						containsText(sql`array_to_string(${entityAliasColumn(table)}, ' ')`, trimmed)
					)
				)
			)
			.orderBy(asc(name), asc(table.id))
			.limit(perType);
	};

	// All seven queries are independent and run on a pooled connection, so the
	// palette pays one round trip's latency per keystroke instead of seven.
	// A query is sent when it is awaited, so listing them here sends nothing.
	const queries = [
		db
			.select({ id: universes.id, slug: universes.slug, name: universes.name })
			.from(universes)
			.where(
				and(
					eq(universes.ownerId, userId),
					containsText(universes.name, trimmed),
					isNull(universes.deletedAt),
					inUniverse
				)
			)
			.orderBy(asc(universes.name))
			.limit(perType),
		db
			.select({
				id: stories.id,
				slug: stories.slug,
				title: stories.title,
				universeName: universes.name
			})
			.from(stories)
			.innerJoin(universes, eq(stories.universeId, universes.id))
			.where(
				and(
					eq(stories.ownerId, userId),
					containsText(stories.title, trimmed),
					isNull(stories.deletedAt),
					isNull(universes.deletedAt),
					inUniverse,
					assistantOn
				)
			)
			.orderBy(asc(stories.title))
			.limit(perType),
		db
			.select({
				id: scenes.id,
				title: scenes.title,
				storySlug: stories.slug,
				storyTitle: stories.title
			})
			.from(scenes)
			.innerJoin(stories, eq(scenes.storyId, stories.id))
			.innerJoin(universes, eq(stories.universeId, universes.id))
			.where(
				and(
					eq(stories.ownerId, userId),
					containsText(scenes.title, trimmed),
					isNull(scenes.deletedAt),
					isNull(stories.deletedAt),
					isNull(universes.deletedAt),
					inUniverse,
					assistantOn
				)
			)
			.orderBy(asc(scenes.title))
			.limit(perType),
		// Matches inside the prose itself, shown as a snippet around the first
		// hit. The pattern escapes ILIKE wildcards, so the match is a literal
		// substring and strpos on the lowercased text always finds it. The blanks
		// around the text tell its own edges from a cut through a word.
		trimmed.length < MIN_PASSAGE_QUERY
			? []
			: db
					.select({
						id: scenes.id,
						title: scenes.title,
						storySlug: stories.slug,
						storyTitle: stories.title,
						snippet: sql<string>`substr(' ' || ${scenes.bodyMd} || ' ', greatest(strpos(lower(${foldedSql(scenes.bodyMd)}), lower(${foldQuotes(trimmed)})) - 40, 1), ${trimmed.length + 82})`
					})
					.from(scenes)
					.innerJoin(stories, eq(scenes.storyId, stories.id))
					.where(
						and(
							// The user's story ids are gathered first (an ARRAY initplan),
							// so the planner reaches scenes through scenes_story_idx and
							// only scans this user's prose, rather than starting from the
							// instance-wide trigram index.
							sql`${scenes.storyId} = any(array(${db
								.select({ id: stories.id })
								.from(stories)
								.innerJoin(universes, eq(stories.universeId, universes.id))
								.where(
									and(
										eq(stories.ownerId, userId),
										isNull(stories.deletedAt),
										isNull(universes.deletedAt),
										inUniverse,
										assistantOn
									)
								)}))`,
							containsText(scenes.bodyMd, trimmed),
							isNull(scenes.deletedAt)
						)
					)
					.orderBy(asc(stories.title), asc(scenes.globalPosition))
					.limit(perType),
		entityMatches('character'),
		entityMatches('place'),
		entityMatches('lore_entry')
	] as const;
	const [universeRows, storyRows, sceneRows, passageRows, characterRows, placeRows, loreRows] =
		opts?.oneAtATime ? await inTurn(queries) : await Promise.all(queries);

	const entityResults = async (
		type: 'character' | 'place' | 'lore',
		rows: (typeof characterRows)[number][]
	): Promise<SearchResult[]> => {
		const added = await entryStories(
			db,
			type === 'lore' ? 'lore_entry' : type,
			rows.map((row) => row.id),
			opts?.assistant
		);
		return rows.map((row) => {
			const inStories = added.get(row.id) ?? [];
			// Two entries of one name are told apart by the stories they are in.
			const shared = rows.some(
				(other) => other !== row && nameKey(other.name) === nameKey(row.name)
			);
			// The Assistant may be off for the story it is in, so "in no story" is not said to it.
			const where =
				inStories.map((story) => story.title).join(', ') || (opts?.assistant ? '' : 'in no story');
			return {
				type,
				id: row.id,
				label: row.name,
				sublabel:
					shared && where && type !== 'lore' ? `${row.universeName} - ${where}` : row.universeName,
				href: `/universes/${row.universeSlug}/plan?entity=${row.id}`,
				...(type !== 'lore' && { stories: inStories })
			};
		});
	};

	return [
		...storyRows.map((row): SearchResult => ({
			type: 'story',
			label: row.title,
			sublabel: row.universeName,
			href: `/stories/${row.slug}`
		})),
		...sceneRows.map((row): SearchResult => ({
			type: 'scene',
			label: row.title ?? 'Untitled scene',
			sublabel: row.storyTitle,
			href: `/stories/${row.storySlug}?scene=${row.id}`
		})),
		...passageRows.map((row): SearchResult => ({
			type: 'passage',
			label: row.snippet
				.replace(/^\S{1,30}\s|\s\S{1,30}$/g, '')
				.replace(/\s+/g, ' ')
				.trim(),
			sublabel: `${row.title ?? 'Untitled scene'} - ${row.storyTitle}`,
			href: `/stories/${row.storySlug}?scene=${row.id}`
		})),
		...universeRows.map((row): SearchResult => ({
			type: 'universe',
			label: row.name,
			sublabel: null,
			href: `/universes/${row.slug}/plan`
		})),
		...(await entityResults('character', characterRows)),
		...(await entityResults('place', placeRows)),
		...(await entityResults('lore', loreRows))
	];
}
