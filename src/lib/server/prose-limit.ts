// Kept apart from validation.ts so the worker, which has no @sveltejs/kit,
// can import it.

// A prose body (scene, note, entity description) past this is refused: every
// changed save also writes a full-body revision row, so an unbounded body
// would balloon storage. Two million characters is far beyond any real scene.
export const MAX_PROSE_CHARS = 2_000_000;

// Postgres text cannot hold a null character: text carrying one, anywhere in a
// parsed payload, is refused up front instead of failing in the query.
export function hasNullCharacter(value: unknown): boolean {
	if (typeof value === 'string') return value.includes('\u0000');
	if (Array.isArray(value)) return value.some(hasNullCharacter);
	if (value && typeof value === 'object') return Object.values(value).some(hasNullCharacter);
	return false;
}
