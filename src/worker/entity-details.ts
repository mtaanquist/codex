// The assistant-enrich job that reads one entity's scenes in full for details.
import type { JobWithMetadata } from 'pg-boss';
import { ASSISTANT_ENRICH_QUEUE } from '../lib/server/queues.ts';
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

const DETAILS_AGAIN = 'select "Suggest details with the Assistant" on the entry again';

// A full-text read of one entity for details, from an assistant-enrich job
// that names it. What each part finds is staged as it is read, so every
// notice says what was left behind.
export async function entityDetails(
	ctx: HandlerContext,
	job: JobWithMetadata<AssistantEnrichData>,
	read: NonNullable<AssistantEnrichData['read']>
) {
	const { db, boss, services, notifyWriter, queueDigests } = ctx;
	const { userId, universeId } = job.data;
	const { entityId, name } = read;
	const scope = read.storyId ? { storyId: read.storyId } : { universeId };
	const href = read.storyId
		? `/stories/${read.storyId}/plan?entity=${entityId}`
		: `/universes/${universeId}/plan?entity=${entityId}`;
	const count = (n: number) => `${n} ${n === 1 ? 'suggestion' : 'suggestions'}`;
	let title: string;
	try {
		const result = await withJobRunSignal(boss, job, (signal) =>
			services.enrichEntityFromText(db, {
				userId,
				scope,
				entityId,
				mode: read.mode,
				jobId: job.id,
				signal
			})
		);
		if (result.missing) {
			logEvent('warn', 'assistant.details_skipped', { entityId, userId });
			return;
		}
		const staged = result.suggestions.length;
		const left = staged > 0 ? `, with ${count(staged)} left on the entry` : '';
		if (result.capped) {
			title = `The Assistant stopped reading for details about ${name} ${capStopPhrase(result.spentUsd ?? 0)}${left}. Raise the cap in settings, then ${DETAILS_AGAIN}.`;
		} else if (result.partial) {
			title = `The Assistant stopped partway through reading for details about ${name}${left}. ${result.partialNote ?? `To read the rest, ${DETAILS_AGAIN}.`}`;
		} else if (result.skipped === 'all') {
			// States the current state only: nothing records when a story was muted
			// or trashed, or whether the mentions in a readable story were removed.
			// A read scoped to a story reads that story alone.
			title = read.storyId
				? `The Assistant read nothing for ${name}, because the story it would read has the Assistant turned off or is in the trash. Turn the Assistant back on for the story, or restore it from the trash, then ${DETAILS_AGAIN}.`
				: `The Assistant read nothing for ${name}, because the stories it would read have the Assistant turned off or are in the trash. Turn the Assistant back on for one of those stories, or restore it from the trash, then ${DETAILS_AGAIN}.`;
		} else if (result.scenes === 0) {
			title = `The Assistant found no scenes that mention ${name}, so there was nothing to read.`;
		} else if (result.skipped === 'summary') {
			const found =
				staged > 0
					? `left ${count(staged)} for ${name}, but no summary`
					: `found nothing new to suggest for ${name}, and no summary`;
			title = `The Assistant ${found}, because a story was muted for the Assistant or moved to the trash while it was reading. To get a summary, ${DETAILS_AGAIN}.`;
		} else if (staged === 0) {
			title = `The Assistant read ${result.scenes} ${result.scenes === 1 ? 'scene' : 'scenes'} and found nothing new to suggest for ${name}.`;
		} else {
			title = `The Assistant left ${count(staged)} for ${name}. Open the entry to accept or reject them.`;
		}
		logEvent('info', 'assistant.details', {
			entityId,
			scenes: result.scenes,
			requests: result.requests,
			...(result.related ? { related: result.related } : {}),
			staged,
			...(result.skipped ? { skipped: result.skipped } : {}),
			...(result.partial ? { partial: true } : {}),
			...(result.capped ? { capped: true } : {})
		});
	} catch (error) {
		// Thrown only when nothing was found before the failure.
		logEvent('error', 'assistant.details_failed', { entityId, ...errorFields(error) });
		const settled =
			error instanceof ReplyCutOffError ||
			error instanceof ReplyRefusedError ||
			error instanceof EndpointReplyError ||
			error instanceof AssistantDisabledError;
		if (settled) {
			// A retry would end the same way, so say why and end here, settled
			// as completed with a failed output like an arc.
			await boss.complete(ASSISTANT_ENRICH_QUEUE, job, { failed: true });
			await queueDigests(
				await insertNotifications(db, [userId], 'assistant_enrich', {
					title:
						error instanceof ReplyCutOffError
							? `The Assistant could not read for details about ${name}. ${error.message}`
							: error instanceof ReplyRefusedError
								? `The model declined to read for details about ${name}, so nothing was suggested.`
								: error instanceof EndpointReplyError
									? `The Assistant could not read for details about ${name}: the endpoint did not send a reply. Check the endpoint in your settings, then ${DETAILS_AGAIN}.`
									: error instanceof NoModelError
										? `No model is chosen for the Assistant, so it did not read for details about ${name}. ${PICK_MODEL}, then ${DETAILS_AGAIN}.`
										: `The Assistant is turned off, so it did not read for details about ${name}. Switch it back on in your settings, then ${DETAILS_AGAIN}.`,
					href
				})
			);
			return;
		}
		// Nothing was found, so a retry repeats no kept work. Say nothing
		// until the last attempt.
		if (!job.signal?.aborted && job.retryCount < job.retryLimit) throw error;
		title = job.signal?.aborted
			? `Reading for details about ${name} was stopped before anything was found.`
			: `The Assistant could not read for details about ${name}. Check the endpoint in your settings.`;
		await notifyWriter(ASSISTANT_ENRICH_QUEUE, job, userId, 'assistant_enrich', { title, href });
		throw error;
	}
	await notifyWriter(ASSISTANT_ENRICH_QUEUE, job, userId, 'assistant_enrich', { title, href });
}
