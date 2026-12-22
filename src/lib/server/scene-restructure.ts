import { sql } from 'drizzle-orm';
import { scenes } from './db/schema.ts';
import { toLf } from '#lib/line-endings';
import { textHash } from '#lib/text-hash';

// Which texts a scene has held since its last merge or split
// (scenes.texts_since_restructure), so a conflict copy built on any other text
// is known to hold only part of the scene now (refused-edits partial).

// The most texts kept; past it the oldest go, and a copy built on one of them
// is taken for partial, which only means it is copied from rather than kept.
// shortcut: such a copy is called partial though it may predate no merge or split
// (the dialog's wording allows for it); record the pre-restructure texts if writers report it.
const TEXTS_KEPT = 50;

// A text's fingerprints in every form a save may have built on it: as stored,
// with plain newlines (as the editor counts it), and without trailing blank
// space. A merge or split starts the record with its new text's.
export function textForms(text: string): string[] {
	const lf = toLf(text);
	return [...new Set([textHash(text), textHash(lf), textHash(lf.trimEnd())])];
}

/** A write of the scene's body: its text joins the record, if the scene has
 * one (it was merged or split since it was made). */
export const withTextSinceRestructure = (text: string) =>
	sql`case when ${scenes.textsSinceRestructure} is null then null else jsonb_path_query_array(${JSON.stringify(textForms(text))}::jsonb || ${scenes.textsSinceRestructure}, ${`$[0 to ${TEXTS_KEPT * 3 - 1}]`}::jsonpath) end`;

/** Whether a save built on bases holds only part of the scene: it was merged
 * or split (since is its record), and none of the bases is a text it has
 * held since. */
export function builtBeforeRestructure(
	since: string[] | null,
	bases: string[] | null | undefined
): boolean {
	return since !== null && !!bases && !bases.some((hash) => since.includes(hash));
}
