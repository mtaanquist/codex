import { and, eq } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { universes } from './db/schema.ts';
import { saveWithSlug } from './slugs.ts';
import { BY_WRITER, recordActivityEvent } from './activity-events.ts';
import { settleFields, type FieldConflict } from '../details-fields.ts';
import type { WritingLanguage } from '../writing-languages.ts';

export type UniverseDetails = {
	name: string;
	descriptionMd: string | null;
	establishedSetting: boolean;
	// A tag from #lib/writing-languages, or null for not set; left out, unchanged.
	language?: WritingLanguage | null;
};

// The text fields, by the names the form posts them under.
const textFields = (row: Pick<UniverseDetails, 'name' | 'descriptionMd'>) => ({
	name: row.name,
	description: row.descriptionMd
});

// Saves the universe settings' details form and returns the universe's slug,
// or null when the universe is gone. The slug follows the name: a rename
// moves the universe's URL, an unchanged name leaves it alone. See
// saveWithSlug for what happens to the old slug. With bases (see
// details-fields), a text field this page left alone keeps the stored text,
// and a conflict saves nothing.
export async function saveUniverseDetails(
	db: Database,
	ownerId: string,
	universe: { id: string },
	posted: UniverseDetails,
	bases: Map<string, string[]> = new Map()
): Promise<string | null | { conflicts: FieldConflict[] }> {
	return db.transaction(async (tx) => {
		const [stored] = await tx
			.select()
			.from(universes)
			.where(and(eq(universes.id, universe.id), eq(universes.ownerId, ownerId)))
			.for('update');
		if (!stored) return null;
		const { fields, conflicts } = settleFields(textFields(posted), textFields(stored), bases);
		if (conflicts.length > 0) return { conflicts };
		const details: UniverseDetails = {
			...posted,
			name: fields.name!,
			descriptionMd: fields.description
		};
		return saveWithSlug(tx, 'universes', ownerId, universe.id, details.name, async (tx, slug) => {
			await tx
				.update(universes)
				.set({ ...details, slug })
				.where(and(eq(universes.id, universe.id), eq(universes.ownerId, ownerId)));
			if (stored.name !== details.name) {
				await recordActivityEvent(tx, {
					...BY_WRITER,
					action: 'renamed',
					itemKind: 'universe',
					itemId: universe.id,
					previousTitle: stored.name
				});
			}
		});
	});
}
