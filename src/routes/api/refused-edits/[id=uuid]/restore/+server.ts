import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { throwActionError } from '#lib/server/action-result';
import { queueSceneMentions, queueStoryEmbeddings, queueUniverseMentions } from '#lib/server/jobs';
import { restoreRefusedEdit } from '#lib/server/refused-edit-restore';
import { rateLimitWrites } from '#lib/server/write-guard';

// Puts back a version a save refused because the item changed elsewhere. The
// version it replaces is kept in History first.
export const POST: RequestHandler = async ({ params, locals }) => {
	rateLimitWrites(locals.user!.id);
	const result = await restoreRefusedEdit(db, locals.user!.id, params.id);
	if (!result.ok) throwActionError(result);
	if (result.sceneChanged) {
		await queueSceneMentions(result.entityId);
		await queueStoryEmbeddings(result.sceneChanged.storyId);
	}
	if (result.mentionsUniverseId) await queueUniverseMentions(result.mentionsUniverseId);
	return Response.json({ ok: true });
};
