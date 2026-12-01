// Front and back matter: a chapter can be marked as a dedication, a
// prologue, and so on. A chapter with no role is a regular chapter, and only
// regular chapters with scenes are numbered ("Chapter 3" is the third).
// The writer's order is kept as it is; a role never moves a chapter.
export const CHAPTER_ROLES = [
	'dedication',
	'foreword',
	'prologue',
	'epilogue',
	'afterword',
	'acknowledgements',
	'authors_note'
] as const;

export type ChapterRole = (typeof CHAPTER_ROLES)[number];

export const CHAPTER_ROLE_LABELS: Record<ChapterRole, string> = {
	dedication: 'Dedication',
	foreword: 'Foreword',
	prologue: 'Prologue',
	epilogue: 'Epilogue',
	afterword: 'Afterword',
	acknowledgements: 'Acknowledgements',
	authors_note: "Author's note"
};

// The type a chapter with no role has, as the chapter menu names it.
export const REGULAR_CHAPTER_LABEL = 'Regular chapter';

export function isChapterRole(value: unknown): value is ChapterRole {
	return typeof value === 'string' && (CHAPTER_ROLES as readonly string[]).includes(value);
}

// Reads a stored or imported role: anything that is not a known role (an
// edition saved before roles, a hand-edited chapter.md) is a regular chapter.
export function chapterRoleOf(value: unknown): ChapterRole | null {
	return isChapterRole(value) ? value : null;
}

// The name of a chapter's type: its role, or a regular chapter.
export function chapterTypeLabel(value: unknown): string {
	const role = chapterRoleOf(value);
	return role ? CHAPTER_ROLE_LABELS[role] : REGULAR_CHAPTER_LABEL;
}

// A chapter with no scenes is a placeholder: it has no number, so the
// chapters around it number without a gap, the same in the outline, the
// exports and an edition (which leaves it out).
type LabelledChapter = {
	id?: string;
	title: string | null;
	role?: string | null;
	// The chapter's own scenes, where the caller has them per chapter.
	scenes?: readonly unknown[];
};
type PlacedScene = { chapterId: string | null };

// What an untitled regular chapter with no scenes shows.
export const UNNUMBERED_CHAPTER_LABEL = 'Untitled chapter';

// Each chapter's number among the regular chapters with scenes, null for a
// role chapter or an empty one. Emptiness comes from each chapter's own
// scenes, or from `scenes` by chapter id; given neither, no chapter is empty.
export function chapterNumbers(
	chapters: readonly LabelledChapter[],
	scenes?: readonly PlacedScene[]
): (number | null)[] {
	const filled = scenes ? new Set(scenes.map((scene) => scene.chapterId)) : null;
	const empty = (chapter: LabelledChapter) =>
		chapter.scenes
			? chapter.scenes.length === 0
			: filled !== null && chapter.id !== undefined && !filled.has(chapter.id);
	let count = 0;
	return chapters.map((chapter) =>
		chapterRoleOf(chapter.role) || empty(chapter) ? null : ++count
	);
}

// The name a chapter shows: its title, else its role, else "Chapter N", or
// UNNUMBERED_CHAPTER_LABEL for an empty one (number null).
export function chapterLabel(chapter: LabelledChapter, number: number | null): string {
	const title = chapter.title?.trim();
	if (title) return title;
	const role = chapterRoleOf(chapter.role);
	if (role) return CHAPTER_ROLE_LABELS[role];
	return number === null ? UNNUMBERED_CHAPTER_LABEL : `Chapter ${number}`;
}

// How a sentence names a chapter: a title or role is quoted, "Chapter N"
// reads as a name already, and an untitled empty chapter has none (null), so
// the sentence says "this chapter" or "your chapter" instead.
export function chapterInSentence(
	chapter: LabelledChapter,
	number: number | null
): { name: string; quoted: boolean } | null {
	if (chapter.title?.trim() || chapterRoleOf(chapter.role)) {
		return { name: `"${chapterLabel(chapter, null)}"`, quoted: true };
	}
	return number === null ? null : { name: `Chapter ${number}`, quoted: false };
}

// The shown name of every chapter in a story, in the order given.
export function chapterLabels(
	chapters: readonly LabelledChapter[],
	scenes?: readonly PlacedScene[]
): string[] {
	const numbers = chapterNumbers(chapters, scenes);
	return chapters.map((chapter, index) => chapterLabel(chapter, numbers[index]));
}
