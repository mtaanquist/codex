import { error, type RequestHandler } from '@sveltejs/kit';
import { MAX_REWRITE_CHARS } from '#lib/assistant-slash';
import { db } from '#lib/server/db';
import {
	readAssistantPayload,
	requestSignal,
	requireAssistantStory,
	throwAssistantError
} from '#lib/server/llm/assistant-route';
import { assembleContext, buildSystemMessage } from '#lib/server/llm/context/assemble';
import { contextBudgetTokens } from '#lib/server/llm/context/budgets';
import { modelContextWindow, resolveLlmConfig } from '#lib/server/llm/config';
import { buildCoauthorMessage, readCoauthorReference } from '#lib/server/llm/prompts/coauthor';
import { completeDetailed, type CompletionResult } from '#lib/server/llm/gateway';
import type { ChatMessage } from '#lib/server/llm/providers/types';
import { storyLanguage } from '#lib/server/language';
import { storyAssistantPreferences } from '#lib/server/assistant-preferences';
import { isUuid } from '#lib/slug';

// Co-author: the writer gives a brief and the Assistant drafts a passage,
// grounded in the assembled world and the current scene. The result is returned
// for the writer to insert, edit, or reject in the panel - never written to the
// prose here. Buffered and tool-free, like continuation.

const MAX_COAUTHOR_TOKENS = 900;

export const POST: RequestHandler = async ({ request, locals }) => {
	const { userId, payload } = await readAssistantPayload<{
		storyId?: unknown;
		sceneId?: unknown;
		instruction?: unknown;
		reference?: unknown;
		rewrite?: unknown;
	}>(request, locals);
	const sceneId = typeof payload.sceneId === 'string' ? payload.sceneId : undefined;
	if (sceneId !== undefined && !isUuid(sceneId)) error(400, 'sceneId must name a scene.');
	const instruction = typeof payload.instruction === 'string' ? payload.instruction.trim() : '';
	// Where the writer is in the prose; an unusable reference is just dropped.
	const reference = readCoauthorReference(payload.reference);
	const rewrite = payload.rewrite === true;
	const passage = (payload.reference as { text?: unknown } | null | undefined)?.text;
	if (rewrite && typeof passage === 'string' && passage.trim().length > MAX_REWRITE_CHARS) {
		error(400, 'That passage is too long to rewrite in one go.');
	}
	if (!instruction) error(400, 'Tell the Assistant what to write.');
	if (instruction.length > 2000) error(400, 'That brief is too long.');
	const story = await requireAssistantStory(userId, payload.storyId);

	// precedingProse anchors voice and continuity on the previous scene's prose,
	// the missing piece when the writer drafts into an empty or short scene.
	const resolved = await resolveLlmConfig(db, userId, story.id);
	const context = await assembleContext(db, {
		userId,
		storyId: story.id,
		sceneId,
		precedingProse: true,
		budgetTokens: contextBudgetTokens(modelContextWindow(resolved.config, 'coauthor'))
	});
	const task: ChatMessage = {
		role: 'user',
		content: buildCoauthorMessage(instruction, reference, {
			rewrite,
			language: await storyLanguage(db, story.id, userId),
			preferences: await storyAssistantPreferences(db, story.id, userId)
		})
	};
	const messages: ChatMessage[] = context ? [buildSystemMessage(context), task] : [task];

	let result: CompletionResult;
	try {
		result = await completeDetailed(db, {
			userId,
			storyId: story.id,
			role: 'coauthor',
			enableTools: false,
			messages,
			maxTokens: MAX_COAUTHOR_TOKENS,
			signal: requestSignal(request)
		});
	} catch (err) {
		throwAssistantError(err, 'The Assistant could not draft that passage.');
	}

	return new Response(
		JSON.stringify({ text: result.content.trim(), cutOff: result.cutOff === true }),
		{
			headers: { 'content-type': 'application/json' }
		}
	);
};
