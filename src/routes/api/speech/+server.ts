import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { isUuid } from '#lib/slug';
import { ownedScene } from '#lib/server/scene-access';
import { playerVoiceFor } from '#lib/server/tts/listen';

// What the scene player needs to read with: the service voice (voice, model,
// format and chunk size), or null for a device voice, with the device voice's
// name when one was chosen. ?scene= names the scene, whose story and universe
// may choose their own voice; without it the account's voice is given. Never
// the key.
export const GET: RequestHandler = async ({ locals, url }) => {
	const userId = locals.user!.id;
	const sceneId = url.searchParams.get('scene');
	if (sceneId === null) return json(await playerVoiceFor(db, userId));
	const scene = isUuid(sceneId) ? await ownedScene(db, userId, sceneId) : null;
	if (!scene) return json({ message: 'Scene not found.' }, { status: 404 });
	return json(await playerVoiceFor(db, userId, { storyId: scene.storyId }));
};
