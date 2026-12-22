import type { RequestHandler } from './$types';
import { handleEntityLanded, handleEntityPut } from '#lib/server/entity-put';

// Debounced autosave target for the place editor; the shared
// handler parses, saves, and queues the mention reindex.
export const PUT: RequestHandler = async ({ params, request, locals }) => {
	return await handleEntityPut('place', params.id, request, locals.user!.id);
};

export const GET: RequestHandler = async ({ params, url, locals }) => {
	return await handleEntityLanded('place', params.id, url, locals.user!.id);
};
