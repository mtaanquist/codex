import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { characterBookArcs, stories } from '../db/schema.ts';
import { storyAssistantOn } from '../universe-scope.ts';
import { laterBookThan } from '../series.ts';
import { arcIsCurrent, arcRequests } from './arc-request.ts';

// Which arc the Assistant is given for each character, in the universe or
// with a story in focus. Shared by the context builders and the get_entity
// tool so both give the same arc.

export type ArcCharacter = {
	id: string;
	name: string;
	arcSummaryMd: string | null;
	arcSummaryInput: string | null;
	arcSummaryStories: string[] | null;
};

export type ScopeArc = {
	summaryMd: string;
	// Written from scenes that have changed since.
	outOfDate: boolean;
	// A per-book arc: written only from what is canon for the focus story.
	upToBook: boolean;
};

// The arc to give for each character that has one the Assistant may read.
// With a focus story in a series, a current per-book arc for it wins; with
// none, a universe arc that reads a later book of its series is left out.
export async function arcsInScope(
	db: Database,
	universeId: string,
	characters: ArcCharacter[],
	storyId?: string
): Promise<Map<string, ScopeArc>> {
	const out = new Map<string, ScopeArc>();
	const shown = characters.filter((c) => c.arcSummaryMd);
	const arcs = await arcRequests(db, universeId, shown);
	const outOfDate = new Set(
		shown.filter((c) => !arcIsCurrent(c, arcs.get(c.id) ?? null)).map((c) => c.id)
	);
	const dropped = new Set<string>();
	// An out-of-date arc may retell a story the Assistant has since been turned
	// off for, and that story's text must not be sent. So it is left out unless
	// every story it was written from is still there, out of the trash, and
	// still read. The list is stored with the arc, so this holds after the
	// scenes that mentioned the character are gone. (A current arc was built
	// from stories read now.) An empty list (the 0093 backfill, with no story
	// left) cannot be checked.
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
		dropped.add(row.id);
	}
	// An arc spans the universe's stories, so for a book of a series it may
	// tell what happens in the later books, which have not happened yet for
	// it. Such an arc is left out of a story's context rather than sent as
	// canon. Checked against the stories the arc was written from and the ones
	// a refresh would read now (a current arc's lists are the same).
	if (storyId) {
		const withArc = shown.filter((c) => !dropped.has(c.id));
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
			if ([...(readBy.get(row.id) ?? [])].some((id) => later.has(id))) dropped.add(row.id);
		}
	}
	for (const row of shown) {
		if (dropped.has(row.id)) continue;
		out.set(row.id, {
			summaryMd: row.arcSummaryMd as string,
			outOfDate: outOfDate.has(row.id),
			upToBook: false
		});
	}
	if (storyId) {
		for (const [id, arc] of await currentBookArcs(db, universeId, characters, storyId)) {
			out.set(id, { summaryMd: arc, outOfDate: false, upToBook: true });
		}
	}
	return out;
}

// The per-book arcs for this story that are current, by character id. One
// that is out of date is not given: it was kept only to stand in for a
// universe arc, and the stories it read may since have moved after the book.
async function currentBookArcs(
	db: Database,
	universeId: string,
	characters: ArcCharacter[],
	storyId: string
): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	if (characters.length === 0) return out;
	const rows = await db
		.select({
			characterId: characterBookArcs.characterId,
			arcMd: characterBookArcs.arcMd,
			input: characterBookArcs.input
		})
		.from(characterBookArcs)
		.where(
			and(
				eq(characterBookArcs.storyId, storyId),
				inArray(
					characterBookArcs.characterId,
					characters.map((c) => c.id)
				)
			)
		);
	if (rows.length === 0) return out;
	const withRow = new Set(rows.map((row) => row.characterId));
	const requests = await arcRequests(
		db,
		universeId,
		characters.filter((c) => withRow.has(c.id)),
		'short',
		{ canonFor: storyId }
	);
	for (const row of rows) {
		if (requests.get(row.characterId)?.input === row.input) out.set(row.characterId, row.arcMd);
	}
	return out;
}
