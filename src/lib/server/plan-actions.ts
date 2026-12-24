import { fail, redirect } from '@sveltejs/kit';
import { db } from './db';
import { queueUniverseMentions } from './jobs';
import {
	characters,
	characterStoryMemberships,
	loreEntries,
	places,
	placeStoryMemberships
} from './db/schema';
import { categoryInUniverse } from './entity-lookups';
import { formText } from './validation';
import { isUuid } from '../slug';
import { TITLE_TOO_LONG, titleTooLong } from '../record-fields';

type PlanScope = {
	universeId: string;
	ownerId: string;
	// Where the page lives, for redirecting to the entity just created.
	planPath: string;
	// At story scope, a created character or place is declared a member of
	// the story right away.
	storyId?: string;
};

// The structural slice of the route's RequestEvent the actions need; both
// plan routes have an [id] param.
type PlanEvent = {
	request: Request;
	params: { id: string };
	locals: App.Locals;
};

// The create actions behind a Plan sidebar, shared by the story and
// universe scopes. resolveScope owns the access check and 404s on a
// foreign id; the actions themselves only differ by scope.
export function planActions(resolveScope: (event: PlanEvent) => Promise<PlanScope>) {
	return {
		createCharacter: async (event: PlanEvent) => {
			const scope = await resolveScope(event);
			const data = await event.request.formData();
			const name = formText(data, 'name').trim();
			if (!name) {
				return fail(400, { kind: 'character', message: 'Give the character a name.' });
			}
			if (titleTooLong(name, null))
				return fail(400, { kind: 'character', message: TITLE_TOO_LONG });
			const [character] = await db
				.insert(characters)
				.values({ universeId: scope.universeId, ownerId: scope.ownerId, name })
				.returning({ id: characters.id });
			if (scope.storyId) {
				await db
					.insert(characterStoryMemberships)
					.values({ characterId: character.id, storyId: scope.storyId });
			}
			// The new name may already appear in existing scenes.
			await queueUniverseMentions(scope.universeId);
			redirect(303, `${scope.planPath}?entity=${character.id}`);
		},
		createPlace: async (event: PlanEvent) => {
			const scope = await resolveScope(event);
			const data = await event.request.formData();
			const name = formText(data, 'name').trim();
			if (!name) {
				return fail(400, { kind: 'place', message: 'Give the place a name.' });
			}
			if (titleTooLong(name, null)) return fail(400, { kind: 'place', message: TITLE_TOO_LONG });
			const [place] = await db
				.insert(places)
				.values({ universeId: scope.universeId, ownerId: scope.ownerId, name })
				.returning({ id: places.id });
			if (scope.storyId) {
				await db
					.insert(placeStoryMemberships)
					.values({ placeId: place.id, storyId: scope.storyId });
			}
			// The new name may already appear in existing scenes.
			await queueUniverseMentions(scope.universeId);
			redirect(303, `${scope.planPath}?entity=${place.id}`);
		},
		createLoreEntry: async (event: PlanEvent) => {
			const scope = await resolveScope(event);
			const data = await event.request.formData();
			const title = formText(data, 'name').trim();
			const categoryId = formText(data, 'categoryId');
			if (!title) {
				return fail(400, { kind: 'lore', categoryId, message: 'Give the entry a title.' });
			}
			if (titleTooLong(title, null)) {
				return fail(400, { kind: 'lore', categoryId, message: TITLE_TOO_LONG });
			}
			if (!isUuid(categoryId) || !(await categoryInUniverse(db, categoryId, scope.universeId))) {
				return fail(400, { kind: 'lore', categoryId, message: 'That category does not exist.' });
			}
			const [entry] = await db
				.insert(loreEntries)
				.values({ universeId: scope.universeId, ownerId: scope.ownerId, categoryId, title })
				.returning({ id: loreEntries.id });
			// The new name may already appear in existing scenes.
			await queueUniverseMentions(scope.universeId);
			redirect(303, `${scope.planPath}?entity=${entry.id}`);
		}
	};
}
