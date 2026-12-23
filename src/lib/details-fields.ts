import { isBaseHashList } from './save-bases';
import { textHash } from './text-hash';
import { toLf } from './line-endings';

// A story's or universe's details form posts every field on each save. Each text
// field goes with the fingerprints of what this page last saw stored (see
// save-bases), so a page left open keeps a field another window has changed
// since, instead of writing its older text over it.

const BASE_PREFIX = 'base:';
export const baseField = (name: string) => `${BASE_PREFIX}${name}`;

// The slug of the address the form's page is at.
export const PAGE_SLUG = 'pageSlug';

export const CHANGED_ELSEWHERE =
	'Changed in another window too. Nothing here is saved until you choose which text to keep.';

export type FieldConflict = { name: string; stored: string };

export const detailText = (value: string | null | undefined) => toLf(value ?? '').trim();

/** The fingerprints posted for each field; a field without them (a page from
 * before they were sent) is not checked. Null when they are malformed. */
export function readFieldBases(data: FormData, names: string[]): Map<string, string[]> | null {
	const bases = new Map<string, string[]>();
	for (const name of names) {
		const posted = data.get(baseField(name));
		if (posted === null) continue;
		const hashes = String(posted).split(' ');
		if (!isBaseHashList(hashes)) return null;
		bases.set(name, hashes);
	}
	return bases;
}

/** What to save of the posted text fields: one this page did not change keeps the
 * stored text, and one changed both here and elsewhere is a conflict. */
export function settleFields<F extends Record<string, string | null>>(
	posted: F,
	stored: F,
	bases: Map<string, string[]>
): { fields: F; conflicts: FieldConflict[] } {
	const fields = { ...posted };
	const conflicts: FieldConflict[] = [];
	for (const [name, hashes] of bases) {
		const now = detailText(stored[name]);
		const mine = detailText(posted[name]);
		if (now === mine || hashes.includes(textHash(now))) continue;
		if (hashes[0] === textHash(mine))
			(fields as Record<string, string | null>)[name] = stored[name];
		else conflicts.push({ name, stored: stored[name] ?? '' });
	}
	return { fields, conflicts };
}
