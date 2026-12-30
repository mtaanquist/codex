import { fail, redirect } from '@sveltejs/kit';
import { db } from './db';
import { createStoryEntity, nameTakenMessage } from './create-entity';
import { entryNamed, type EntityType } from './entity-lookups';
import { trashEntity } from './entity-trash';
import { queueUniverseMentions } from './jobs';
import { formText } from './validation';
import { isUuid } from '../slug';
import { nameKey } from '../fold-quotes';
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

// The create actions behind a Plan sidebar and the open entry's delete, shared by the story and
// universe scopes. resolveScope owns the access check and 404s on a
// foreign id; the actions themselves only differ by scope.
export function planActions(resolveScope: (event: PlanEvent) => Promise<PlanScope>) {
	const create = (type: EntityType, noName: string) => async (event: PlanEvent) => {
		const { planPath, ...scope } = await resolveScope(event);
		const data = await event.request.formData();
		const name = formText(data, 'name').trim();
		const categoryId = type === 'lore_entry' ? formText(data, 'categoryId') : undefined;
		const refuse = (message: string) =>
			type === 'lore_entry'
				? fail(400, { kind: 'lore', categoryId, message })
				: fail(400, { kind: type, message });
		if (!name) return refuse(noName);
		if (titleTooLong(name)) return refuse(TITLE_TOO_LONG);
		if (categoryId !== undefined && !isUuid(categoryId)) {
			return refuse('That category does not exist.');
		}
		// Two entries may share a name on purpose, so this only asks once. The form
		// comes back holding the name it asked about.
		const existing =
			nameKey(formText(data, 'sameName')) === nameKey(name)
				? null
				: await entryNamed(db, scope.universeId, name);
		if (existing) {
			return fail(409, {
				kind: type === 'lore_entry' ? 'lore' : type,
				categoryId,
				message: nameTakenMessage(existing),
				name,
				existingId: existing.id
			});
		}
		const created = await createStoryEntity(db, scope, type, name, { categoryId });
		if (!created.ok) return refuse(created.reason);
		// The new name may already appear in existing scenes.
		await queueUniverseMentions(scope.universeId);
		redirect(303, `${planPath}?entity=${created.id}`);
	};
	return {
		createCharacter: create('character', 'Give the character a name.'),
		createPlace: create('place', 'Give the place a name.'),
		createLoreEntry: create('lore_entry', 'Give the entry a title.'),
		deleteEntity: async (event: PlanEvent) => {
			const { planPath, universeId, ownerId } = await resolveScope(event);
			const entityId = formText(await event.request.formData(), 'entityId');
			if (!isUuid(entityId) || !(await trashEntity(db, ownerId, universeId, entityId))) {
				return fail(404, { kind: 'delete', message: 'This entry no longer exists.' });
			}
			await queueUniverseMentions(universeId);
			redirect(303, planPath);
		}
	};
}
