// Kept apart from validation.ts so the worker, which has no @sveltejs/kit,
// can import it.

// A prose body (scene, note, entity description) past this is refused: every
// changed save also writes a full-body revision row, so an unbounded body
// would balloon storage. Two million characters is far beyond any real scene.
export const MAX_PROSE_CHARS = 2_000_000;
