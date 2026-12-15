import { error, type RequestHandler } from '@sveltejs/kit';
import { db } from '#lib/server/db';
import {
	CHAT_PROFILE_CHANGED,
	chatModelState,
	deleteChat,
	getChat,
	listChat,
	setChatEffort,
	setChatSettings
} from '#lib/server/llm/chat-history';
import { readJson } from '#lib/server/validation';
import { rateLimitWrites } from '#lib/server/write-guard';
import { hasChatSummary } from '#lib/server/llm/chat-summary';
import { CHAT_MISSING, readChatSettings } from '#lib/assistant-chat';
import { ownedStory } from '#lib/server/story-access';
import { ownedUniverse } from '#lib/server/universe-access';

// One of the writer's Assistant chats: GET loads its turns when the panel
// switches to it, PATCH saves the model chosen for it (or only its effort), DELETE removes it. Reading and deleting stored turns need no
// Assistant gate, only that the chat is the writer's own and its story or
// universe is not in the trash, like every other Assistant route.

async function liveChat(userId: string, id: string) {
	const chat = await getChat(db, userId, id);
	if (!chat) error(404, CHAT_MISSING);
	if ('storyId' in chat.scope) await ownedStory(chat.scope.storyId, userId);
	else await ownedUniverse(chat.scope.universeId, userId);
	return chat;
}

export const GET: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) error(401, 'Sign in first.');
	const chat = await liveChat(locals.user.id, params.id!);
	const [messages, summarised] = await Promise.all([
		listChat(db, locals.user.id, chat.id),
		hasChatSummary(db, locals.user.id, chat.id)
	]);
	return Response.json({ messages, summarised, settings: chat.settings });
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) error(401, 'Sign in first.');
	const chat = await liveChat(locals.user.id, params.id!);
	if (!(await deleteChat(db, locals.user.id, chat.id))) error(404, CHAT_MISSING);
	return Response.json({ ok: true });
};

export const PATCH: RequestHandler = async ({ params, request, locals }) => {
	if (!locals.user) error(401, 'Sign in first.');
	rateLimitWrites(locals.user.id);
	const chat = await liveChat(locals.user.id, params.id!);
	const body = await readJson<{ settings?: unknown; effort?: unknown; profileId?: unknown }>(
		request
	);
	// The effort alone, from the chip's effort row: the stored model stays.
	if (body.settings === undefined && body.effort !== undefined) {
		const { effort } = readChatSettings({ effort: body.effort });
		if (!effort) error(400, 'Send an effort level.');
		await setChatEffort(db, locals.user.id, chat.id, effort);
		return Response.json({ ok: true });
	}
	// Clearing takes an explicit {}: a missing or malformed setting is refused.
	if (!body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
		error(400, 'Send the settings to save.');
	}
	// The profile the chip's model list came from; absent (an older tab) skips the check.
	const profileId =
		typeof body.profileId === 'string' || body.profileId === null ? body.profileId : undefined;
	const settings = readChatSettings(body.settings);
	if (!(await setChatSettings(db, locals.user.id, chat.id, settings, profileId))) {
		const current = await chatModelState(db, locals.user.id, chat.scope);
		return Response.json({ message: CHAT_PROFILE_CHANGED, ...current }, { status: 409 });
	}
	return Response.json({ ok: true });
};
