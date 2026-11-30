import { sql } from 'drizzle-orm';
import { CHAPTER_ROLES, CHAPTER_ROLE_LABELS, UNNUMBERED_CHAPTER_LABEL } from '../chapter-role.ts';
import { chapters } from './db/schema.ts';

// A chapter's place among the story's regular chapters with live scenes
// (chapterNumbers in SQL), null for a role chapter or an empty one. Read it
// with ordinalOf.
export const chapterOrdinal = sql<
	number | null
>`(case when ${chapters.role} is null and exists (select 1 from scenes s1 where s1.chapter_id = ${chapters.id} and s1.deleted_at is null) then (select count(*) from ${chapters} c2 where c2.story_id = ${chapters.storyId} and c2.position <= ${chapters.position} and c2.role is null and exists (select 1 from scenes s2 where s2.chapter_id = c2.id and s2.deleted_at is null)) end)`;

// chapterOrdinal as chapterLabel takes it (a count comes back as a string).
export function ordinalOf(value: unknown): number | null {
	return value === null || value === undefined ? null : Number(value);
}

const roleShown = sql.join(
	CHAPTER_ROLES.map((role) => sql`when ${role} then ${CHAPTER_ROLE_LABELS[role]}`),
	sql` `
);

// The characters JavaScript's trim() strips, as a Postgres regex bracket
// class: btrim and \s leave out the Unicode spaces (#1932).
export const JS_TRIM_CLASS =
	'[\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]';
const trimmedTitle = sql`regexp_replace(coalesce(${chapters.title}, ''), ${sql.raw(`'^${JS_TRIM_CLASS}+|${JS_TRIM_CLASS}+$'`)}, '', 'g')`;

// chapterLabel in SQL: the name a chapter shows, for selecting, searching and
// sorting by it.
export const chapterShown = sql<string>`(case when ${trimmedTitle} = '' then (case ${chapters.role} ${roleShown} else coalesce('Chapter ' || ${chapterOrdinal}, ${UNNUMBERED_CHAPTER_LABEL}) end) else ${trimmedTitle} end)`;
