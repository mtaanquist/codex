import { cleanDetails, type EntityDetail } from './entity-snapshot.ts';

// The fields a note or entity autosave writes, normalized the way the server
// stores them, and a canonical text of them for the conflict check. The
// editor and the server build the same text from the same fields, so its
// fingerprint (see save-bases) tells the server whether the stored record is
// one the editor saved or may have saved. A save from a copy that fell behind
// another tab or device is refused instead of replacing the newer words.

// The longest title or name a save, a rename or the Plan sidebar takes.
export const MAX_TITLE = 500;

export const TITLE_TOO_LONG = `A title or name can be at most ${MAX_TITLE} characters.`;

// What a save still takes. The fields stop typing at MAX_TITLE, so a longer one is an
// import's, an undo of one, or typed offline before the limit: refusing it would hold
// back the text saved with it.
const MAX_SAVED_TITLE = 10_000;

// Whether a new title or name is over the limit; with the stored one, whether a save's is.
export function titleTooLong(title: string | null | undefined, stored?: string | null): boolean {
	const limit = stored === undefined ? MAX_TITLE : Math.max(MAX_SAVED_TITLE, stored?.length ?? 0);
	return (title ?? '').trim().length > limit;
}

export type NoteFields = { title: string | null; bodyMd: string };

export function noteFields(title: string | null | undefined, bodyMd: string): NoteFields {
	return { title: title?.trim() || null, bodyMd };
}

export function noteFieldsText(fields: NoteFields): string {
	return JSON.stringify([fields.title, fields.bodyMd]);
}

// An entity's fields. The optional ones are present only when the save
// carries them (the details and category when the editor shows them, the
// "In this book" notes at story scope), so a field the save leaves alone is
// not checked either.
export type EntityFields = {
	name: string;
	tags: string[];
	summaryMd: string | null;
	bodyMd: string;
	details?: EntityDetail[];
	categoryId?: string | null;
	storyNotesMd?: string;
};

export function entityFields(input: {
	name: string;
	tags: string[];
	summaryMd: string | null;
	bodyMd: string;
	details?: unknown;
	categoryId?: string | null;
	storyNotesMd?: string;
}): EntityFields {
	const fields: EntityFields = {
		name: input.name.trim(),
		tags: input.tags.map((tag) => tag.trim()).filter((tag) => tag !== ''),
		summaryMd: input.summaryMd?.trim() || null,
		bodyMd: input.bodyMd
	};
	if (input.details !== undefined) fields.details = cleanDetails(input.details);
	if (input.categoryId !== undefined) fields.categoryId = input.categoryId;
	if (input.storyNotesMd !== undefined) fields.storyNotesMd = input.storyNotesMd;
	return fields;
}

// The category an entity save carries, client and server alike: lore's
// category cannot be empty, so an empty one is left out there. The editor
// sends it even while the universe has no categories, so its saves compare
// the same fields before and after the first category is made elsewhere.
export function savedCategory(
	kind: 'character' | 'place' | 'lore',
	categoryId: string | null | undefined
): string | null | undefined {
	return kind === 'lore' && categoryId === null ? undefined : categoryId;
}

export function entityFieldsText(fields: EntityFields): string {
	return JSON.stringify({
		n: fields.name,
		t: fields.tags,
		s: fields.summaryMd,
		b: fields.bodyMd,
		// Stored details come back from jsonb with their keys reordered.
		d: fields.details?.map((detail) => [detail.label, detail.value]),
		c: fields.categoryId,
		sn: fields.storyNotesMd
	});
}

// The detail rows an editor shows when loading fields (a conflict choice):
// null when the rows on screen already save as next, so nothing moves. Else
// next, followed by the rows on screen that are only half filled in (a value
// with no label yet, or the other way round): saves leave those out, so no
// version holds them, and replacing the rows would erase the typing.
export function shownDetails<D extends EntityDetail>(
	onScreen: D[],
	next: EntityDetail[]
): (D | EntityDetail)[] | null {
	if (fieldText('details', cleanDetails(onScreen)) === fieldText('details', next)) return null;
	return [...next.map((detail) => ({ ...detail })), ...halfFilledDetails(onScreen)];
}

// Detail rows with a label but no value, or the other way round: no save
// holds them, so they exist only on screen.
export function halfFilledDetails<D extends EntityDetail>(rows: D[]): D[] {
	return rows.filter((row) => !row.label.trim() !== !row.value.trim());
}

// One field as the conflict check compares it (details by label and value,
// since stored ones come back with their keys reordered).
function fieldText(key: string, value: unknown): string {
	if (key === 'details' && Array.isArray(value))
		return JSON.stringify((value as EntityDetail[]).map((detail) => [detail.label, detail.value]));
	return JSON.stringify(value ?? null);
}

// What "Keep mine" saves after a conflict, field by field: the writer's value
// where they changed the field in this window (it differs from what this
// window last saved), the stored version's where they did not, so a change
// made elsewhere to another field is not undone.
export function keptFields<F extends object>(mine: F, lastSaved: F, stored: F): F {
	const kept = { ...mine };
	for (const key of Object.keys(mine) as (keyof F & string)[]) {
		if (!(key in stored)) continue;
		if (fieldText(key, mine[key]) === fieldText(key, lastSaved[key])) kept[key] = stored[key];
	}
	return kept;
}

// The writer's own version, held after they loaded the newer one, with what
// this window had saved then: keptFields(mine, base, shown) puts back only
// the fields changed here.
export type HeldEdits<F> = { mine: F; base: F };

// Holds the writer's version as the newer one loads. On a second load, a
// field the held version did not change but the writer has changed since is
// held from now on; the rest stays as first held.
export function holdEdits<F extends object>(
	held: HeldEdits<F> | null,
	mine: F,
	base: F
): HeldEdits<F> {
	if (!held) return { mine, base };
	const next = { mine: { ...held.mine }, base: { ...held.base } };
	for (const key of Object.keys(mine) as (keyof F & string)[]) {
		const heldEdited = fieldText(key, held.mine[key]) !== fieldText(key, held.base[key]);
		const nowEdited = fieldText(key, mine[key]) !== fieldText(key, base[key]);
		if (!heldEdited && nowEdited) {
			next.mine[key] = mine[key];
			next.base[key] = base[key];
		}
	}
	return next;
}
