import { error, json } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { chapters } from '#lib/server/db/schema';
import { ownedStory } from '#lib/server/story-access';
import { readJson } from '#lib/server/validation';
import { rateLimitLookups, rateLimitWrites } from '#lib/server/write-guard';
import { requestTimeZone } from '#lib/server/timezone';
import { queueNarration, runningJobTitle } from '#lib/server/jobs';
import {
	estimateNarration,
	narrationExpect,
	narrationHasText,
	narrationSetup,
	NOTHING_TO_NARRATE_MESSAGE,
	sameExpect,
	type NarrationScope
} from '#lib/server/tts/narrate';
import { isUuid } from '#lib/slug';

// Narrating a chapter or a whole story ahead of time in the writer's service
// voice. GET says what it would send and cost (only what is not saved yet),
// or why it cannot be offered; POST queues it, with the voice and price of the
// estimate the writer confirmed (refused with 412 when they changed since).

async function scopeOf(userId: string, storyRef: unknown, chapterRef: unknown) {
	const ref = typeof storyRef === 'string' ? storyRef : '';
	if (!ref) error(400, 'storyId is required.');
	const { story } = await ownedStory(ref, userId);
	const scope: NarrationScope = { storyId: story.id };
	if (chapterRef !== undefined && chapterRef !== null && chapterRef !== '') {
		const chapterId = typeof chapterRef === 'string' && isUuid(chapterRef) ? chapterRef : '';
		const [chapter] = chapterId
			? await db
					.select({ id: chapters.id })
					.from(chapters)
					.where(and(eq(chapters.id, chapterId), eq(chapters.storyId, story.id)))
			: [];
		if (!chapter) error(404, 'Chapter not found.');
		scope.chapterId = chapter.id;
	}
	return scope;
}

export const GET: RequestHandler = async ({ url, locals, cookies }) => {
	const userId = locals.user!.id;
	rateLimitLookups(userId);
	const scope = await scopeOf(
		userId,
		url.searchParams.get('storyId'),
		url.searchParams.get('chapterId')
	);
	return json(await estimateNarration(db, userId, scope, { timeZone: requestTimeZone(cookies) }), {
		headers: { 'cache-control': 'no-store' }
	});
};

export const POST: RequestHandler = async ({ request, locals, cookies }) => {
	const userId = locals.user!.id;
	rateLimitWrites(userId);
	const payload = await readJson<{ storyId?: unknown; chapterId?: unknown; expect?: unknown }>(
		request
	);
	const scope = await scopeOf(userId, payload.storyId, payload.chapterId);
	const ready = await narrationSetup(db, userId, scope.storyId);
	if (!ready.ok) error(400, ready.message);
	// Not 409: the page reads that as a narration already going.
	const expect = narrationExpect(ready);
	if (!sameExpect(expect, payload.expect)) {
		error(412, 'Your voice settings changed. Check the new estimate.');
	}
	if (!(await narrationHasText(db, userId, scope, ready))) error(400, NOTHING_TO_NARRATE_MESSAGE);
	const jobId = await queueNarration({
		userId,
		...scope,
		expect,
		timeZone: requestTimeZone(cookies)
	});
	if (jobId === 'coalesced') {
		error(
			409,
			'Something in this story is already being narrated. Narrate this once it has finished. You can follow it in Background jobs.'
		);
	}
	if (!jobId) error(503, 'Could not start narrating. Try again in a moment.');
	return json({ ok: true, jobId, title: await runningJobTitle(userId, jobId) });
};
