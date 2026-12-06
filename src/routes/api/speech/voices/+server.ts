import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { testVoiceConnection } from '#lib/server/tts/settings';

// The voices on the writer's voice service, for the voice pickers on a
// universe's or a story's settings page. Never the key.
export const GET: RequestHandler = async ({ locals, request }) => {
	const result = await testVoiceConnection(db, locals.user!.id, { signal: request.signal });
	if (!result.ok) return json({ voices: [], message: result.reason });
	return json({
		voices: result.voices.map((voice) => ({
			id: voice.id,
			name: voice.name,
			category: voice.category ?? ''
		}))
	});
};
