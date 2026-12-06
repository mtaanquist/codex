import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { listenToChunk } from '#lib/server/tts/listen';
import { requestTimeZone } from '#lib/server/timezone';
import { SPEECH_CLIENT_HEADER } from '#lib/speech-server';

// One chunk of the saved scene, read aloud in the writer's service voice and
// streamed as it arrives. The query names the hash the player expects and the
// previous request ids for a continuous voice.
export const GET: RequestHandler = ({ params, url, locals, cookies, request }) => {
	// A GET that spends the writer's credits: only the player, which adds this
	// header, may make it, never a link or page on another site.
	if (request.headers.get(SPEECH_CLIENT_HEADER) !== '1') {
		return Response.json(
			{ kind: 'bad-request', message: 'Listen from the player in the editor.' },
			{ status: 403 }
		);
	}
	return listenToChunk(db, {
		userId: locals.user!.id,
		sceneId: params.id,
		chunk: params.chunk,
		hash: url.searchParams.get('hash'),
		previous: url.searchParams.get('prev'),
		timeZone: requestTimeZone(cookies),
		signal: request.signal
	});
};
