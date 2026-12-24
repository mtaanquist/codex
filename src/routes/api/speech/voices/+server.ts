import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { rateLimitLookups } from '#lib/server/write-guard';
import { listServiceVoices } from '#lib/server/tts/settings';
import { SPEECH_CLIENT_HEADER } from '#lib/speech-server';

// The voices on the writer's voice service, for the voice pickers on a
// universe's or a story's settings page. Only the list: never a sample, which
// the service may charge for. Never the key.
export const GET: RequestHandler = async ({ locals, request }) => {
	// It uses the writer's key: only the page, which adds this header, may ask,
	// never a link or page on another site.
	if (request.headers.get(SPEECH_CLIENT_HEADER) !== '1') {
		return json({ voices: [], message: 'Open the voice picker in Codex.' }, { status: 403 });
	}
	rateLimitLookups(locals.user!.id);
	const result = await listServiceVoices(db, locals.user!.id, { signal: request.signal });
	if (!result.ok) return json({ voices: [], message: result.reason });
	return json({
		voices: result.voices.map((voice) => ({
			id: voice.id,
			name: voice.name,
			category: voice.category ?? ''
		}))
	});
};
