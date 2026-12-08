import { error, type RequestHandler } from '@sveltejs/kit';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '#lib/server/db';
import { stories, universes } from '#lib/server/db/schema';
import { readAssistantPayload } from '#lib/server/llm/assistant-route';
import { embeddingsSettings } from '#lib/server/llm/embeddings';
import {
	embeddingIndexFor,
	enableEmbeddingIndex,
	estimateEmbeddingIndex,
	estimatedWith,
	removeEmbeddingIndex,
	sameEstimate
} from '#lib/server/llm/embeddings/scene-index';
import { cancelEmbeddingsJobs, queueEmbeddingsIndex, runningJobTitle } from '#lib/server/jobs';
import { isUuid } from '#lib/slug';

// The search index of one universe, from the account page: the writer's own
// stories there, embedded with their embeddings model. POST turns it on and
// queues a full index (with estimate: true it only says what that would
// send, and with which settings; starting one sends those back as estimated);
// DELETE turns it off and drops what was indexed.

// The universe id, when the writer has a live story in that live universe.
async function universeOf(userId: string, raw: unknown): Promise<string> {
	const universeId = typeof raw === 'string' && isUuid(raw) ? raw : '';
	if (!universeId) error(400, 'universeId is required.');
	const [row] = await db
		.select({ id: universes.id })
		.from(universes)
		.innerJoin(stories, eq(stories.universeId, universes.id))
		.where(
			and(
				eq(universes.id, universeId),
				isNull(universes.deletedAt),
				eq(stories.ownerId, userId),
				isNull(stories.deletedAt)
			)
		)
		.limit(1);
	if (!row) error(404, 'Not found.');
	return row.id;
}

export const POST: RequestHandler = async ({ request, locals }) => {
	const { userId, payload } = await readAssistantPayload<{
		universeId?: unknown;
		estimate?: unknown;
		estimated?: unknown;
	}>(request, locals);
	const universeId = await universeOf(userId, payload.universeId);
	const settings = await embeddingsSettings(db, userId);
	if (!settings.ready) error(403, 'Turn on embeddings on the Assistant page first.');
	if (payload.estimate === true) {
		return Response.json(await estimateEmbeddingIndex(db, userId, { universeId }));
	}
	// Not 409: the page reads that as a run already going.
	const expect = estimatedWith(settings);
	if (!sameEstimate(expect, payload.estimated)) {
		error(412, 'Your embeddings settings changed. Check the new estimate.');
	}
	await enableEmbeddingIndex(db, userId, universeId);
	const jobId = await queueEmbeddingsIndex({
		userId,
		universeId,
		expect
	});
	if (jobId === 'coalesced') {
		error(409, 'This universe is already being indexed. It carries on; this started nothing new.');
	}
	if (!jobId) error(503, 'Could not start indexing. Try again in a moment.');
	return Response.json({ ok: true, jobId, title: await runningJobTitle(userId, jobId) });
};

export const DELETE: RequestHandler = async ({ request, locals }) => {
	const { userId, payload } = await readAssistantPayload<{ universeId?: unknown }>(request, locals);
	// An index stays deletable after the writer's stories there are trashed or
	// muted, as the account page still lists it.
	const raw = typeof payload.universeId === 'string' ? payload.universeId : '';
	const indexed = isUuid(raw) && (await embeddingIndexFor(db, userId, raw)) !== null;
	const universeId = indexed ? raw : await universeOf(userId, payload.universeId);
	await cancelEmbeddingsJobs(userId, universeId);
	await removeEmbeddingIndex(db, userId, universeId);
	// Again, for a job an automatic start queued in between: the row it claimed
	// is gone now and the mark keeps another from being claimed, but a job that
	// started meanwhile would send a batch before it noticed.
	await cancelEmbeddingsJobs(userId, universeId);
	return Response.json({ ok: true });
};
