// Typographic quotes and apostrophes and the plain ones they stand for. Primes are
// included because some models substitute them for apostrophes. Every fold is one
// character for one character, so positions in a folded text hold in the original.
const APOSTROPHES = '\u2018\u2019\u201a\u201b\u2032';
const DOUBLES = '\u201c\u201d\u201e\u201f\u2033';

/** The two strings Postgres `translate()` takes to fold as foldQuotes does. */
export const FOLD_FROM = APOSTROPHES + DOUBLES;
export const FOLD_TO = "'".repeat(APOSTROPHES.length) + '"'.repeat(DOUBLES.length);

const FOLDED = new RegExp(`[${FOLD_FROM}]`, 'g');

export function foldQuotes(text: string): string {
	return text.replace(FOLDED, (ch) => FOLD_TO[FOLD_FROM.indexOf(ch)]);
}

/** What two names must share to count as the same name: case, runs of spaces
 * and the style of an apostrophe or quote make no difference. */
export function nameKey(name: string): string {
	return foldQuotes(name).replace(/\s+/g, ' ').trim().toLowerCase();
}
