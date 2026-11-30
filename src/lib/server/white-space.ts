// The characters JavaScript's trim() and \s treat as white space, as the body
// of a regex bracket class. Postgres reads these escapes the same way, so SQL
// can trim or test text exactly as the app does: its own \s and btrim leave
// out the Unicode spaces (#1932).
export const WHITE_SPACE_CLASS =
	'\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff';
