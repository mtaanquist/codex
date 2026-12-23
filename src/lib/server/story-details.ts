import { and, eq } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { stories } from './db/schema.ts';
import { saveWithSlug } from './slugs.ts';
import { BY_WRITER, recordActivityEvent } from './activity-events.ts';
import { settleFields, type FieldConflict } from '../details-fields.ts';
import type { WritingLanguage } from '../writing-languages.ts';

export type StoryDetails = {
	title: string;
	author: string | null;
	brief: string | null;
	descriptionMd: string | null;
	styleNotes: string | null;
	coverColor: string | null;
	// A tag from #lib/writing-languages, or null to use the universe's; left
	// out, unchanged.
	language?: WritingLanguage | null;
};

// The text fields, by the names the form posts them under.
const textFields = (
	row: Pick<StoryDetails, 'title' | 'author' | 'brief' | 'descriptionMd' | 'styleNotes'>
) => ({
	title: row.title,
	author: row.author,
	brief: row.brief,
	description: row.descriptionMd,
	styleNotes: row.styleNotes
});

// Saves the story settings' details form and returns the story's slug, or
// null when the story is gone. The slug follows the title: a rename moves the
// story's URL, an unchanged title leaves it alone. See saveWithSlug for what
// happens to the old slug. With bases (see details-fields), a text field this
// page left alone keeps the stored text, and a conflict saves nothing.
export async function saveStoryDetails(
	db: Database,
	ownerId: string,
	story: { id: string },
	posted: StoryDetails,
	bases: Map<string, string[]> = new Map()
): Promise<string | null | { conflicts: FieldConflict[] }> {
	return db.transaction(async (tx) => {
		const [stored] = await tx
			.select()
			.from(stories)
			.where(and(eq(stories.id, story.id), eq(stories.ownerId, ownerId)))
			.for('update');
		if (!stored) return null;
		const { fields, conflicts } = settleFields(textFields(posted), textFields(stored), bases);
		if (conflicts.length > 0) return { conflicts };
		const details: StoryDetails = {
			...posted,
			title: fields.title!,
			author: fields.author,
			brief: fields.brief,
			descriptionMd: fields.description,
			styleNotes: fields.styleNotes
		};
		return saveWithSlug(tx, 'stories', ownerId, story.id, details.title, async (tx, slug) => {
			await tx
				.update(stories)
				.set({ ...details, slug })
				.where(and(eq(stories.id, story.id), eq(stories.ownerId, ownerId)));
			if (stored.title !== details.title) {
				await recordActivityEvent(tx, {
					...BY_WRITER,
					action: 'renamed',
					itemKind: 'story',
					itemId: story.id,
					previousTitle: stored.title
				});
			}
		});
	});
}
