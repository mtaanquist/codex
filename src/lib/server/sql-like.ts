import { and, ilike, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { FOLD_FROM, FOLD_TO, foldQuotes } from '../fold-quotes.ts';

/** A LIKE pattern matching text that contains `find` as it is, with LIKE's
 * own wildcards in it escaped. */
export function likePattern(find: string): string {
	return `%${find.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/** The column with its quotes and apostrophes folded, as foldQuotes does. */
export function foldedSql(column: AnyColumn | SQL): SQL<string> {
	return sql<string>`translate(${column}, ${FOLD_FROM}, ${FOLD_TO})`;
}

/** Text that contains `find` without regard to case or to the style of a quote
 * or apostrophe. The pattern lets any character stand where `find` has one, so
 * a trigram index still narrows the rows; the folded text then settles it. */
export function containsText(column: AnyColumn | SQL, find: string): SQL {
	const folded = foldQuotes(find);
	const pattern = likePattern(folded);
	if (!/['"]/.test(folded)) return ilike(column, pattern);
	return and(ilike(column, pattern.replace(/['"]/g, '_')), ilike(foldedSql(column), pattern))!;
}
