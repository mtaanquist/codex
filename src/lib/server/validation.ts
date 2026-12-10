import { error } from '@sveltejs/kit';
import { isBaseHashList } from '#lib/save-bases';

// Server-side request validation shared by the API routes.

// A prose body (scene, note, entity description) past this is refused: every
// changed save also writes a full-body revision row, so an unbounded body
// would balloon storage. Two million characters is far beyond any real scene.
export const MAX_PROSE_CHARS = 2_000_000;
// A name shown wherever the author is rendered.
export const MAX_DISPLAY_NAME = 120;

// Parses a JSON request body, returning a clean 400 instead of a 500 when the
// body is missing or malformed. The bare request.json() throws a SyntaxError on
// a non-JSON body, which surfaces as an unhandled 500.
export async function readJson<T = Record<string, unknown>>(request: Request): Promise<T> {
	const body = await request.json().catch(() => null);
	if (body === null || typeof body !== 'object') error(400, 'The request was not understood.');
	return body as T;
}

// Enforces a maximum length on a prose body, after the caller has checked it is
// a string. Refuses an over-long body rather than storing it.
export function checkProseLength(value: string): void {
	if (value.length > MAX_PROSE_CHARS) error(413, 'that is too long to save');
}

// Postgres text cannot hold a null character, so a value carrying one is
// refused here instead of failing in the insert.
export function checkNoNull(value: string, what: string): void {
	if (value.includes('\u0000')) error(400, `${what} must not contain a null character.`);
}

// A form field as a string: '' when it is missing.
export function formText(data: FormData, key: string): string {
	return String(data.get(key) ?? '');
}

// The fingerprints an autosave sends for its conflict check (see save-bases).
// Absent means no check: a tab opened before the check shipped still saves
// until it reloads.
export function readBaseHashes(value: unknown, what = 'baseHashes'): string[] | null {
	if (value === undefined) return null;
	if (!isBaseHashList(value)) error(400, `${what} must be a short list of fingerprints`);
	return value;
}
