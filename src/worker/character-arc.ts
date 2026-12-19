// The assistant-enrich job that rewrites one character's arc.
import type { JobWithMetadata } from 'pg-boss';
import { and, eq } from 'drizzle-orm';
import { ASSISTANT_ENRICH_QUEUE } from '../lib/server/queues.ts';
import * as schema from '../lib/server/db/schema.ts';
import { errorFields, logEvent } from '../lib/server/log.ts';
import {
	AssistantDisabledError,
	NoModelError,
	ReplyCutOffError,
	ReplyRefusedError
} from '../lib/server/llm/gateway.ts';
import { EndpointReplyError } from '../lib/server/llm/providers/types.ts';
import { insertNotifications } from '../lib/server/notify-core.ts';
import { capStopPhrase } from '../lib/format.ts';
import { withJobRunSignal } from './job-guard.ts';
import { PICK_MODEL, type HandlerContext } from './handler-context.ts';
import type { AssistantEnrichData } from './handlers.ts';

// The arc button reads Write arc or Refresh arc, so the notices name neither.
const ARC_AGAIN = "try again from the character's entry in Plan";

// One character's arc, from an assistant-enrich job that names it.
export async function characterArc(
	ctx: HandlerContext,
	job: JobWithMetadata<AssistantEnrichData>,
	characterId: string
) {
	const { db, boss, services, notifyWriter, queueDigests } = ctx;
	const { userId, universeId } = job.data;
	const [character] = await db
		.select({ name: schema.characters.name })
		.from(schema.characters)
		.where(and(eq(schema.characters.id, characterId), eq(schema.characters.ownerId, userId)));
	if (!character) {
		logEvent('warn', 'assistant.arc_skipped', { characterId, userId, reason: 'gone' });
		return;
	}
	const href = `/universes/${universeId}/plan?entity=${characterId}`;
	let title: string;
	try {
		const result = await withJobRunSignal(boss, job, (signal) =>
			services.summariseCharacterArc(db, {
				userId,
				characterId,
				jobId: job.id,
				signal
			})
		);
		if (result.outcome === 'missing') {
			logEvent('warn', 'assistant.arc_skipped', { characterId, userId, reason: 'not owner' });
			return;
		}
		title =
			result.outcome === 'capped'
				? `The Assistant did not write the arc for ${character.name}: it stopped ${capStopPhrase(result.spentUsd ?? 0)}. Raise the cap in settings, then ${ARC_AGAIN}.`
				: result.outcome === 'empty'
					? `The Assistant found no scenes that mention ${character.name}, so there is no arc to write yet.`
					: result.skippedBooks
						? `The Assistant wrote the arc for ${character.name}, but not the arc for ${result.skippedBooks === 1 ? 'one book' : `${result.skippedBooks} books`} of a series: ${ARC_AGAIN}.`
						: `The Assistant wrote the arc for ${character.name}.`;
	} catch (error) {
		logEvent('error', 'assistant.arc_failed', { characterId, ...errorFields(error) });
		if (
			error instanceof ReplyCutOffError ||
			error instanceof ReplyRefusedError ||
			error instanceof EndpointReplyError
		) {
			// A retry would stop at the same limit, be declined again (and billed
			// again), or get the same answer back, so say why and end here. The
			// job is settled as completed with a failed output, which the
			// activity card reads as failed, and pg-boss does not run it again.
			await boss.complete(ASSISTANT_ENRICH_QUEUE, job, { failed: true });
			await queueDigests(
				await insertNotifications(db, [userId], 'assistant_enrich', {
					title:
						error instanceof ReplyCutOffError
							? `The Assistant could not write the arc for ${character.name}. ${error.message}`
							: error instanceof ReplyRefusedError
								? `The model declined to write the arc for ${character.name}, so nothing was saved.`
								: `The Assistant could not write the arc for ${character.name}: the endpoint did not send a reply. Check the endpoint in your settings, then ${ARC_AGAIN}.`,
					href
				})
			);
			return;
		}
		if (error instanceof AssistantDisabledError) {
			// A retry would be refused the same way, so end here, settled as
			// failed like a cut-off.
			await boss.complete(ASSISTANT_ENRICH_QUEUE, job, { failed: true });
			await queueDigests(
				await insertNotifications(db, [userId], 'assistant_enrich', {
					title:
						error instanceof NoModelError
							? `No model is chosen for the Assistant, so it did not write the arc for ${character.name}. ${PICK_MODEL}, then ${ARC_AGAIN}.`
							: `The Assistant is turned off, so it did not write the arc for ${character.name}. Switch it back on in your settings, then ${ARC_AGAIN}.`,
					href
				})
			);
			return;
		}
		if (!job.signal?.aborted && job.retryCount < job.retryLimit) {
			// pg-boss runs it again, and a retry usually writes the arc (a
			// passing endpoint fault has cleared), so say nothing until the last
			// attempt. notifyWriter would not hold
			// this back: a thrown job is still active when it runs.
			throw error;
		}
		if (job.signal?.aborted) {
			title = `Writing the arc for ${character.name} was stopped before it finished.`;
		} else {
			title = `The Assistant could not write the arc for ${character.name}. Check the endpoint in your settings.`;
		}
		// notifyWriter holds the notice back only when pg-boss has already
		// queued the retry (an expiry or abort). The job is failed either
		// way, so the activity card shows it did not work.
		await notifyWriter(ASSISTANT_ENRICH_QUEUE, job, userId, 'assistant_enrich', { title, href });
		throw error;
	}
	await notifyWriter(ASSISTANT_ENRICH_QUEUE, job, userId, 'assistant_enrich', { title, href });
	logEvent('info', 'assistant.arc', { characterId });
}
