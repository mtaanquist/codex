import { and, asc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database } from './auth.ts';
import { isUuid } from '../slug.ts';
import { scenes, stories, tags, universes } from './db/schema.ts';
import { storyAssistantOn, storyIsLive } from './universe-scope.ts';
import { mcpAccountEnabled, mcpInstanceEnabled } from './mcp/settings.ts';
import { MAX_MERGE_DEPTH } from './tags.ts';
import {
	effectivePreferences,
	limitChanges,
	NO_PREFERENCES,
	normalisePreferences,
	type LiveWarning,
	type PreferenceChanges,
	type PreferenceSetting,
	type StoredPreferences,
	WARNING_PREFIX,
	warningListFingerprint
} from '../assistant-preferences.ts';

// The Assistant preferences the prompts state for a piece of work, read the
// way language.ts reads the language: the callers pass ids they have already
// checked, and ownerId, where given, scopes the read too (the MCP prompts).
// A story or universe that is gone (or in a trashed universe), or not that
// owner's, reads as nothing set, and so, with assistantOn, does a story the
// Assistant is muted on.

// The admin's content warnings in list order, each with the slugs merged into it (live
// or removed after merging), whose limits it folds in (effectivePreferences,
// limitChanges).
export async function liveWarnings(db: Database): Promise<LiveWarning[]> {
	const rows = await db
		.select({
			id: tags.id,
			name: tags.name,
			slug: tags.slug,
			mergedIntoId: tags.mergedIntoId,
			removed: sql<boolean>`${tags.removedAt} is not null`
		})
		.from(tags)
		.where(eq(tags.kind, 'warning'))
		.orderBy(asc(tags.name));
	const byId = new Map(rows.map((row) => [row.id, row]));
	const live = new Map<string, LiveWarning>();
	for (const row of rows) {
		if (!row.removed && !row.mergedIntoId) {
			live.set(row.id, { id: row.id, name: row.name, slug: row.slug, merged: [], removed: [] });
		}
	}
	for (const row of rows) {
		let at = row;
		for (let depth = 0; at.mergedIntoId && depth < MAX_MERGE_DEPTH; depth++) {
			const next = byId.get(at.mergedIntoId);
			if (!next) break;
			at = next;
		}
		if (at === row || at.mergedIntoId) continue;
		// A removed warning's limits do not apply, merged or not.
		const survivor = live.get(at.id);
		if (row.removed) survivor?.removed?.push(row.slug);
		else survivor?.merged.push(row.slug);
	}
	return [...live.values()];
}

export async function storyAssistantPreferences(
	db: Database,
	storyId: string,
	ownerId?: string,
	options: { assistantOn?: boolean } = {}
): Promise<PreferenceSetting> {
	const [row] = await db
		.select({
			story: stories.assistantPreferences,
			storyNotes: stories.assistantNotes,
			storySheet: stories.styleSheet,
			universe: universes.assistantPreferences,
			universeNotes: universes.assistantNotes,
			universeSheet: universes.styleSheet
		})
		.from(stories)
		.innerJoin(universes, eq(stories.universeId, universes.id))
		.where(
			and(
				eq(stories.id, storyId),
				ownerId ? eq(stories.ownerId, ownerId) : undefined,
				storyIsLive(),
				options.assistantOn ? storyAssistantOn() : undefined
			)
		);
	if (!row) return NO_PREFERENCES;
	return effectivePreferences(
		{ preferences: row.story, notes: row.storyNotes, styleSheet: row.storySheet },
		{ preferences: row.universe, notes: row.universeNotes, styleSheet: row.universeSheet },
		await liveWarnings(db)
	);
}

export async function universePreferences(
	db: Database,
	universeId: string,
	ownerId?: string
): Promise<PreferenceSetting> {
	const [row] = await db
		.select({
			preferences: universes.assistantPreferences,
			notes: universes.assistantNotes,
			styleSheet: universes.styleSheet
		})
		.from(universes)
		.where(
			and(
				eq(universes.id, universeId),
				ownerId ? eq(universes.ownerId, ownerId) : undefined,
				isNull(universes.deletedAt)
			)
		);
	return row ? effectivePreferences(null, row, await liveWarnings(db)) : NO_PREFERENCES;
}

// The preferences of whatever an MCP prompt names, most specific first: a
// story, else a scene's story, else a universe. Ids that are not ids, and a
// story the Assistant is muted on, read as nothing set.
export async function workPreferences(
	db: Database,
	ownerId: string,
	ids: { storyId?: unknown; sceneId?: unknown; universeId?: unknown }
): Promise<PreferenceSetting> {
	const valid = (value: unknown): value is string =>
		typeof value === 'string' && isUuid(value.trim());
	const on = { assistantOn: true };
	if (valid(ids.storyId)) return storyAssistantPreferences(db, ids.storyId.trim(), ownerId, on);
	if (valid(ids.sceneId)) {
		const [row] = await db
			.select({ storyId: scenes.storyId })
			.from(scenes)
			.where(and(eq(scenes.id, ids.sceneId.trim()), isNull(scenes.deletedAt)));
		return row ? storyAssistantPreferences(db, row.storyId, ownerId, on) : NO_PREFERENCES;
	}
	if (valid(ids.universeId)) return universePreferences(db, ids.universeId.trim(), ownerId);
	return NO_PREFERENCES;
}

// A story's preferences, read for a copy inside a transaction: the warnings its limits
// name are share-locked first, so a rename either lands before the read or waits for the
// copy. A slug added while the lock waited means a fresh read and relock in id order.
export async function storyPreferencesForCopy(tx: Database, storyId: string): Promise<unknown> {
	const read = async (db: Database) => {
		const [row] = await db
			.select({ preferences: stories.assistantPreferences })
			.from(stories)
			.where(eq(stories.id, storyId));
		const preferences = row?.preferences ?? {};
		const slugs = Object.keys(preferences as Record<string, unknown>)
			.filter((key) => key.startsWith(WARNING_PREFIX))
			.map((key) => key.slice(WARNING_PREFIX.length));
		return { preferences, slugs };
	};
	return lockUntilSettled(tx, async (savepoint) => {
		const { slugs } = await read(savepoint);
		if (slugs.length > 0) {
			await savepoint
				.select({ id: tags.id })
				.from(tags)
				.where(and(eq(tags.kind, 'warning'), inArray(tags.slug, slugs)))
				.orderBy(asc(tags.id))
				.for('share');
		}
		const now = await read(savepoint);
		return now.slugs.some((slug) => !slugs.includes(slug)) ? RELOCK : now.preferences;
	});
}

// Preferences from an import with the content limits this site cannot use
// taken out: a limit on a slug that is neither a live warning nor merged into
// one would never apply, and would come back to life if a warning by that
// name were added later. Inside a transaction the warnings the limits name
// are share-locked first, as in savePreferences.
export async function usableContentLimits(
	db: Database,
	preferences: StoredPreferences
): Promise<{ preferences: StoredPreferences; dropped: number }> {
	const slugs = Object.keys(preferences)
		.filter((key) => key.startsWith(WARNING_PREFIX))
		.map((key) => key.slice(WARNING_PREFIX.length));
	if (slugs.length === 0) return { preferences, dropped: 0 };
	await db
		.select({ id: tags.id })
		.from(tags)
		.where(and(eq(tags.kind, 'warning'), inArray(tags.slug, slugs)))
		.orderBy(asc(tags.id))
		.for('share');
	const usable = new Set(
		(await liveWarnings(db)).flatMap((warning) => [warning.slug, ...warning.merged])
	);
	const kept = Object.fromEntries(
		Object.entries(preferences).filter(
			([key]) => !key.startsWith(WARNING_PREFIX) || usable.has(key.slice(WARNING_PREFIX.length))
		)
	) as StoredPreferences;
	return { preferences: kept, dropped: slugs.filter((slug) => !usable.has(slug)).length };
}

// The import notice for limits usableContentLimits took out.
export function droppedLimitsProblem(dropped: number): string {
	return dropped === 1
		? "story.md: one Assistant content limit is for a content warning this site's list does not have, so it was left off."
		: `story.md: ${dropped} Assistant content limits are for content warnings this site's list does not have, so they were left off.`;
}

// Whether the settings pages show the preferences form: wherever the
// preferences reach a prompt, so with the Assistant tab on (tabEnabled, from
// assistantLayout) or with connected apps switched on for the account.
export async function assistantPreferencesShown(
	db: Database,
	userId: string,
	tabEnabled: boolean
): Promise<boolean> {
	if (tabEnabled) return true;
	return (await mcpInstanceEnabled(db)) && (await mcpAccountEnabled(db, userId));
}

// The stored object with the form's changes merged over it: a value set, a
// null removed, a key the form did not carry left as it was. Done in one
// statement so two saves of different keys cannot undo each other.
function mergedPreferences(
	column: typeof stories.assistantPreferences | typeof universes.assistantPreferences,
	changes: PreferenceChanges
): SQL {
	const set = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== null));
	const cleared = Object.keys(changes).filter((key) => !(key in set));
	const merged = sql`(${column} || ${JSON.stringify(set)}::jsonb)`;
	if (cleared.length === 0) return merged;
	const keys = sql.join(
		cleared.map((key) => sql`${key}`),
		sql`, `
	);
	return sql`(${merged} - array[${keys}]::text[])`;
}

// The notice an outdated form's save answers with (see readPreferencesForm).
export const OUTDATED_WARNINGS =
	'Your other changes are saved. The list of content warnings has changed, so your content limits were not changed. Reload the page to set them.';

// Share-locks the warnings with these slugs and those merged into them, in id order. A
// merge that committed while it waited is caught by a second read, and then every lock
// is let go and taken again, so a lower id is never awaited while a higher one is held.
const RELOCK = Symbol('relock');
// Runs an attempt under a savepoint. One that answers RELOCK is rolled back,
// which lets go of every lock it took, and runs again.
async function lockUntilSettled<T>(
	tx: Database,
	attempt: (savepoint: Database) => Promise<T | typeof RELOCK>
): Promise<T> {
	for (;;) {
		try {
			return await tx.transaction(async (savepoint) => {
				const result = await attempt(savepoint);
				if (result === RELOCK) throw RELOCK;
				return result;
			});
		} catch (error) {
			if (error !== RELOCK) throw error;
		}
	}
}
async function lockWarnings(tx: Database, slugs: string[]): Promise<void> {
	const posted = alias(tags, 'posted');
	const matching = (db: Database) =>
		db
			.select({ id: tags.id })
			.from(tags)
			.where(
				and(
					eq(tags.kind, 'warning'),
					or(
						inArray(tags.slug, slugs),
						inArray(
							tags.mergedIntoId,
							db
								.select({ id: posted.id })
								.from(posted)
								.where(and(eq(posted.kind, 'warning'), inArray(posted.slug, slugs)))
						)
					)
				)
			)
			.orderBy(asc(tags.id));
	await lockUntilSettled(tx, async (savepoint) => {
		const locked = new Set((await matching(savepoint).for('share')).map(({ id }) => id));
		const now = await matching(savepoint);
		return now.some(({ id }) => !locked.has(id)) ? RELOCK : undefined;
	});
}

// Saves a story's or universe's preferences form ('missing' without a live row of the
// caller's); undefined notes are kept. The form posts only changed limits with the
// warning list it was built from: when that list no longer matches the live one, read
// under share locks on the posted warnings and those merged into them, nothing changes
// ('outdated'). Tag locks come first in id order, then the row's, the order a rename or
// undone merge takes them, so none deadlock. A changed limit replaces the row's limits on
// the merged warnings too (limitChanges).
export async function savePreferences(
	db: Database,
	ownerId: string,
	target: { storyId: string } | { universeId: string },
	input: {
		changes: PreferenceChanges;
		notes: string | null | undefined;
		warningList?: string;
	}
): Promise<'saved' | 'missing' | 'outdated'> {
	const notes = input.notes === undefined ? {} : { assistantNotes: input.notes };
	const table = 'storyId' in target ? stories : universes;
	const owned = and(
		'storyId' in target ? eq(stories.id, target.storyId) : eq(universes.id, target.universeId),
		eq(table.ownerId, ownerId),
		isNull(table.deletedAt)
	);
	return db.transaction(async (tx) => {
		let changes = input.changes;
		let outdated = false;
		const limitSlugs = Object.keys(changes)
			.filter((key) => key.startsWith(WARNING_PREFIX))
			.map((key) => key.slice(WARNING_PREFIX.length));
		if (limitSlugs.length > 0) {
			await lockWarnings(tx, limitSlugs);
			const [row] = await tx
				.select({ preferences: table.assistantPreferences })
				.from(table)
				.where(owned)
				.for('update');
			if (!row) return 'missing';
			const warnings = await liveWarnings(tx);
			const live = new Set(warnings.map(({ slug }) => slug));
			outdated =
				input.warningList !== warningListFingerprint(warnings) ||
				limitSlugs.some((slug) => !live.has(slug));
			changes = outdated
				? (Object.fromEntries(
						Object.entries(changes).filter(([key]) => !key.startsWith(WARNING_PREFIX))
					) as PreferenceChanges)
				: limitChanges(
						changes,
						normalisePreferences(row.preferences),
						warnings,
						'storyId' in target
					);
		}
		const saved = await tx
			.update(table)
			.set({
				assistantPreferences: mergedPreferences(table.assistantPreferences, changes),
				...notes
			})
			.where(owned)
			.returning({ id: table.id });
		if (saved.length === 0) return 'missing';
		return outdated ? 'outdated' : 'saved';
	});
}

// Saves the style sheet of a story or a universe the caller owns (null
// clears it): 'missing' when there is no such live row of theirs.
export async function saveStyleSheet(
	db: Database,
	ownerId: string,
	target: { storyId: string } | { universeId: string },
	styleSheet: string | null
): Promise<'saved' | 'missing'> {
	const table = 'storyId' in target ? stories : universes;
	const saved = await db
		.update(table)
		.set({ styleSheet })
		.where(
			and(
				'storyId' in target ? eq(stories.id, target.storyId) : eq(universes.id, target.universeId),
				eq(table.ownerId, ownerId),
				isNull(table.deletedAt)
			)
		)
		.returning({ id: table.id });
	return saved.length > 0 ? 'saved' : 'missing';
}
