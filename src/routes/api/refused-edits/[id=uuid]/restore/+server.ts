import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { throwActionError } from '#lib/server/action-result';
import { queueSceneMentions, queueStoryEmbeddings, queueUniverseMentions } from '#lib/server/jobs';
import { restoreRefusedEdit } from '#lib/server/refused-edit-restore';
import { rateLimitWrites } from '#lib/server/write-guard';
import { readBaseHashes, readJson } from '#lib/server/validation';

// Puts back a version a save refused because the item changed elsewhere. The
// version it replaces is kept in History first. baseHashes, titleHashes: the
// scene text and title the writer compared it with (absent skips the check).
export const POST: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const payload = await readJson<{ baseHashes?: unknown; titleHashes?: unknown }>(request);
	const result = await restoreRefusedEdit(db, locals.user!.id, params.id, {
		baseHashes: readBaseHashes(payload.baseHashes),
		titleHashes: readBaseHashes(payload.titleHashes, 'titleHashes')
	});
	if (!result.ok) throwActionError(result);
	if (result.sceneChanged) {
		await queueSceneMentions(result.entityId);
		await queueStoryEmbeddings(result.sceneChanged.storyId);
	}
	if (result.mentionsUniverseId) await queueUniverseMentions(result.mentionsUniverseId);
	return Response.json({ ok: true });
};
