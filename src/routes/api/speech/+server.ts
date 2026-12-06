import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { serviceVoiceFor } from '#lib/server/tts/listen';

// What the scene player needs to read with the writer's service voice: the
// voice, model, format and chunk size. Null when the default is the device
// voice. Never the key.
export const GET: RequestHandler = async ({ locals }) =>
	json({ service: await serviceVoiceFor(db, locals.user!.id) });
