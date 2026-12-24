import { error } from '@sveltejs/kit';
import { TITLE_TOO_LONG, titleTooLong } from '#lib/record-fields';
import { isBaseHashList } from '#lib/save-bases';
import { hasNullCharacter, MAX_PROSE_CHARS } from './prose-limit.ts';
import { MAX_EMAIL_LENGTH } from './signup.ts';

// Server-side request validation shared by the API routes.

export { MAX_PROSE_CHARS };
const NULL_REFUSED = 'The text contains a null character, which cannot be saved. Remove it.';

// Parses a JSON request body, returning a clean 400 instead of a 500 when the
// body is missing or malformed. The bare request.json() throws a SyntaxError on
// a non-JSON body, which surfaces as an unhandled 500.
export async function readJson<T = Record<string, unknown>>(request: Request): Promise<T> {
	const body = await request.json().catch(() => null);
	if (body === null || typeof body !== 'object') error(400, 'The request was not understood.');
	if (hasNullCharacter(body)) error(400, NULL_REFUSED);
	return body as T;
}

// Enforces a maximum length on a prose body, after the caller has checked it is
// a string. Refuses an over-long body rather than storing it.
export function checkProseLength(value: string): void {
	if (value.length > MAX_PROSE_CHARS) error(413, 'that is too long to save');
}

// Refuses a changed title or name past the limit (see titleTooLong).
export function checkTitleLength(title: unknown, stored: string | null): void {
	if (typeof title === 'string' && titleTooLong(title, stored)) error(400, TITLE_TOO_LONG);
}

// A form field as a string: '' when it is missing.
export function formText(data: FormData, key: string): string {
	const value = String(data.get(key) ?? '');
	if (hasNullCharacter(value)) error(400, NULL_REFUSED);
	return value;
}

// The email field of a form anyone can post, as accounts store it. Cut one past
// the limit: still refused as too long, but never logged or echoed whole.
export function formEmail(data: FormData): string {
	return formText(data, 'email')
		.trim()
		.toLowerCase()
		.slice(0, MAX_EMAIL_LENGTH + 1);
}

// The fingerprints an autosave sends for its conflict check (see save-bases).
// Absent means no check: a tab opened before the check shipped still saves
// until it reloads.
export function readBaseHashes(value: unknown, what = 'baseHashes'): string[] | null {
	if (value === undefined) return null;
	if (!isBaseHashList(value)) error(400, `${what} must be a short list of fingerprints`);
	return value;
}
