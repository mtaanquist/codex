import { sql, type SQL } from 'drizzle-orm';
import { CHAPTER_ROLES, CHAPTER_ROLE_LABELS, UNNUMBERED_CHAPTER_LABEL } from '../chapter-role.ts';
import { chapters } from './db/schema.ts';
import { WHITE_SPACE_CLASS } from './white-space.ts';

// Whether the chapter row under `alias` gets a number: a regular chapter (no
// role) with a live scene. Front and back matter and empty chapters do not.
function numbered(alias: string) {
	const c = sql.identifier(alias);
	return sql`${c}.role is null and exists (select 1 from scenes s where s.chapter_id = ${c}.id and s.deleted_at is null)`;
}

// A chapter's place among the story's numbered chapters (chapterNumbers in
// SQL), null for a role chapter or an empty one. Read it with ordinalOf.
export const chapterOrdinal = sql<
	number | null
>`(case when ${numbered('chapters')} then (select count(*) from ${chapters} c2 where c2.story_id = ${chapters.storyId} and c2.position <= ${chapters.position} and ${numbered('c2')}) end)`;

// How many numbered chapters a story has, as a whole number: the count the
// story's chapter totals show, matching the last chapterOrdinal.
export function numberedChapterCount(storyId: SQL) {
	return sql<number>`(select count(*)::int from chapters nc where nc.story_id = ${storyId} and ${numbered('nc')})`;
}

// chapterOrdinal as chapterLabel takes it (a count comes back as a string).
export function ordinalOf(value: unknown): number | null {
	return value === null || value === undefined ? null : Number(value);
}

const roleShown = sql.join(
	CHAPTER_ROLES.map((role) => sql`when ${role} then ${CHAPTER_ROLE_LABELS[role]}`),
	sql` `
);

// Trimmed as chapterLabel's trim() trims (see WHITE_SPACE_CLASS).
const trimmedTitle = sql`regexp_replace(coalesce(${chapters.title}, ''), ${sql.raw(`'^[${WHITE_SPACE_CLASS}]+|[${WHITE_SPACE_CLASS}]+$'`)}, '', 'g')`;

// chapterLabel in SQL: the name a chapter shows, for selecting, searching and
// sorting by it.
export const chapterShown = sql<string>`(case when ${trimmedTitle} = '' then (case ${chapters.role} ${roleShown} else coalesce('Chapter ' || ${chapterOrdinal}, ${UNNUMBERED_CHAPTER_LABEL}) end) else ${trimmedTitle} end)`;
