import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { listenToChunk } from '#lib/server/tts/listen';
import { requestTimeZone } from '#lib/server/timezone';

// One chunk of the saved scene, read aloud in the writer's service voice and
// streamed as it arrives. The query names the hash the player expects and the
// previous request ids for a continuous voice.
export const GET: RequestHandler = ({ params, url, locals, cookies, request }) =>
	listenToChunk(db, {
		userId: locals.user!.id,
		sceneId: params.id,
		chunk: params.chunk,
		hash: url.searchParams.get('hash'),
		previous: url.searchParams.get('prev'),
		timeZone: requestTimeZone(cookies),
		signal: request.signal
	});
