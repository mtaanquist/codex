// The shape of an Assistant review request, shared by the client (the review
// modal and the action helpers) and the server (the endpoints, the prompt
// builder, and the background job), so both ends agree on the wire. A review
// runs over one level and checks a set of categories.
//
// Keep this module free of server-only and framework imports: it is pulled into
// the browser bundle and into the worker.

export type ReviewLevel = 'scene' | 'chapter' | 'story';

// The longest review comment or reply, checked by the server and set as the
// reply box's maxlength.
export const MAX_COMMENT_LENGTH = 5000;

// The exhaustive review categories. An empty set is the sparing "general notes"
// pass (a few high-value observations); the three copyedit categories together
// are the full copyedit, which also runs the cross-scene consistency pass at
// story or multi-scene scope. Queries (real-world facts, anachronisms, quoted
// material, and canon in an established setting) are opt-in on top: never part
// of the full copyedit unless picked.
export const REVIEW_CATEGORIES = ['mechanics', 'prose', 'lore', 'queries'] as const;
export type ReviewCategory = (typeof REVIEW_CATEGORIES)[number];
export const COPYEDIT_CATEGORIES: readonly ReviewCategory[] = ['mechanics', 'prose', 'lore'];

// Narrows an unknown payload field to a clean, de-duplicated category list, in
// canonical order, so an endpoint can trust whatever a client sends.
export function parseCategories(value: unknown): ReviewCategory[] {
	if (!Array.isArray(value)) return [];
	return REVIEW_CATEGORIES.filter((category) => value.includes(category));
}

// All three copyedit categories selected: the full copyedit pass.
export function isFullReview(categories: ReviewCategory[]): boolean {
	return COPYEDIT_CATEGORIES.every((category) => categories.includes(category));
}

// The pattern pass a chapter or story review can add: look for habits that
// repeat across each chapter, or across the whole book at once. Only offered
// when the review covers the prose (see coversProse).
export type PatternScope = 'chapter' | 'book';

export function parsePatternScope(value: unknown): PatternScope | undefined {
	return value === 'chapter' || value === 'book' ? value : undefined;
}

// A pattern note opens with "Pattern note (<the pattern>):", as the pattern
// pass and leave_pattern_note write it; emphasis, a heading mark or a quote
// mark before the label is allowed. A model writing in the story's language
// may translate the label, so only an app's note is held to it.
const PATTERN_LABEL = /^[\s*_#>]*pattern note\b(?:\s*\(([^)]+)\))?/i;

export function isPatternNote(body: string): boolean {
	return PATTERN_LABEL.test(body);
}

// The pattern a note names in its label, or null when it names none.
export function patternNoteName(body: string): string | null {
	return PATTERN_LABEL.exec(body)?.[1]?.trim() || null;
}

// The sparing general pass, or any pass with the prose category.
export function coversProse(categories: ReviewCategory[]): boolean {
	return categories.length === 0 || categories.includes('prose');
}

// The pattern pass a review actually runs: none unless it covers the prose,
// and a chapter review looks at its chapter even when the whole book was asked.
export function runPatternScope(
	categories: ReviewCategory[],
	patterns: PatternScope | undefined,
	chapterId: string | undefined
): PatternScope | undefined {
	if (!patterns || !coversProse(categories)) return undefined;
	return patterns === 'book' && chapterId ? 'chapter' : patterns;
}

// Human labels, used in the modal and in the review prompt's intro line.
export const CATEGORY_LABELS: Record<ReviewCategory, string> = {
	mechanics: 'spelling and grammar',
	prose: 'prose and style',
	lore: 'entities, continuity, and lore',
	queries: 'fact queries'
};

// Where a query comes from, so the writer can tell it apart from a
// contradiction with their own lore. A query is a comment whose body opens
// "Query (real world):" or "Query (canon):"; the label lives in the body, so it
// round-trips through export and reads the same over MCP.
export type QuerySource = 'real-world' | 'canon';

export const QUERY_LABELS: Record<QuerySource, string> = {
	'real-world': 'Real-world query',
	canon: 'Canon query'
};

// A dash and space after the label are dropped too, so the text does not
// render as a list item; a dash with no space after it ("-40") is kept. Only
// spaces and tabs are taken after the label, so a list that starts on the
// next line keeps its first marker. Bold or italic markers around the label
// ("**Query (canon):**") are taken with it, both of them even when the model
// did not pair them up ("**Query (canon):*"). A closing marker counts only
// straight after the label, so emphasis that opens the text is kept.
const QUERY_OPENING =
	/^\s*[*_]{0,2}query\s*\(\s*(real[\s-]*world|canon)\s*\)[ \t]*:?[*_]{0,2}[ \t]*:?[ \t]*(?:[-\u2013\u2014]+[ \t]+)?/i;

// The source of a query note and its text after the opening label; null
// source for any other comment, whose body comes back untouched.
export function splitQuery(body: string): { source: QuerySource | null; text: string } {
	const match = QUERY_OPENING.exec(body);
	if (!match) return { source: null, text: body };
	const source: QuerySource = match[1].toLowerCase() === 'canon' ? 'canon' : 'real-world';
	return { source, text: body.slice(match[0].length) };
}
