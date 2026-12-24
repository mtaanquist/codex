import { fail } from '@sveltejs/kit';
import { isUuid } from '#lib/slug';
import { ownedStory } from '#lib/server/story-access';
import { readingPageRef } from '#lib/server/publish';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import {
	reviewSeenCutoff,
	addComment,
	clearReviews,
	createSuggestion,
	createThread,
	BULK_DECISION_MAX,
	decideSuggestion,
	decideSuggestions,
	deleteComment,
	deleteSuggestion,
	ensureSuggestionThread,
	listSuggestions,
	listThreads,
	reopenRejectedSuggestion,
	reviseAcceptedSuggestion,
	setThreadResolved,
	SUGGESTION_CHANGED
} from '#lib/server/review';
import { gatherStory } from '#lib/server/export';
import { storyPreferences } from '#lib/server/preferences';
import { storyPageSetup } from '#lib/server/page-setup';
import { reviewMentionData } from '#lib/server/mention-entities';
import { createAnchorMapper, WRITER_DIFF_BUDGET } from '#lib/review-anchor';
import { queueSceneMentions } from '#lib/server/jobs';
import { assistantLayout, saveStoryLlmOverride } from '#lib/server/llm/config';
import { loadAssistantChat } from '#lib/server/llm/chat-history';
import { notifySuggestionDiscussion, notifyThreadReviewers } from '#lib/server/notify';
import { shownNameOf } from '#lib/server/shown-name';
import { teaser } from '#lib/notifications';
import { listTrashedScenes } from '#lib/server/scene-lifecycle';
import { sceneManageActions } from '#lib/server/scene-manage-actions';
import { formText } from '#lib/server/validation';
import { toLf } from '#lib/line-endings';

// The author's side of a review: every thread guests have left on the
// story, against the current text, with reply and resolve.

export const load: PageServerLoad = async ({ params, locals }) => {
	const { story, universe } = await ownedStory(params.id, locals.user!.id);
	// One parallel wave rather than a serial chain: the review page is as hot a
	// navigation as the editor. The author's review takes the full cast
	// (restrictToMentioned is false), so reviewMentionData needs no scene ids and
	// nothing here waits on gatherStory.
	// Threads and suggestions re-anchor against the same scene revisions, so one
	// mapper covers both and each revision is diffed once for the page.
	const anchors = createAnchorMapper(WRITER_DIFF_BUDGET);
	// Taken before the notes are read: "Clear review notes" only clears what
	// was on the page, so a note posted after this moment is kept.
	const seenAt = await reviewSeenCutoff(db);
	const [
		content,
		mentions,
		trashedScenes,
		threads,
		suggestions,
		preferences,
		pageSetup,
		assistant
	] = await Promise.all([
		gatherStory(db, story),
		reviewMentionData(db, {
			universeId: story.universeId,
			storyId: story.id,
			sceneIds: [],
			restrictToMentioned: false
		}),
		listTrashedScenes(db, story.id),
		listThreads(db, story.id, anchors, { userId: locals.user!.id }),
		listSuggestions(db, story.id, { userId: locals.user!.id }, anchors),
		storyPreferences(db, locals.user!.id, story.id),
		storyPageSetup(db, story.id),
		assistantLayout(db, locals.user!.id, story.id)
	]);
	const scenes = content.scenes.map((scene) => ({
		id: scene.id!,
		chapterId: scene.chapterId,
		title: scene.title,
		status: scene.status,
		bodyMd: scene.bodyMd
	}));
	// The stored conversation seeds the review page's Assistant tab, the same
	// transcript as the Write editor's; nothing to load when the tab is off.
	const assistantChat = assistant.tabEnabled
		? await loadAssistantChat(db, locals.user!.id, { storyId: story.id })
		: null;
	return {
		story: { id: story.id, slug: story.slug, title: story.title, universeId: story.universeId },
		universe: { slug: universe.slug, name: universe.name },
		reading: await readingPageRef(db, story.id),
		chapters: content.chapters,
		scenes,
		// The author's sidebar manages structure here too, trash included.
		trashedScenes,
		threads,
		suggestions,
		seenAt,
		mentionEntities: mentions.entities,
		mentionMembers: mentions.storyMembers,
		mentionPins: mentions.pins,
		// The editor view toggles, shared with the Write editor.
		preferences,
		// The default text alignment for the editable centre, like the Write editor.
		pageSetup,
		// Whether the Assistant answers in its threads here, and under what name.
		assistant,
		// The stored chat transcript for the Assistant tab.
		assistantChat
	};
};

export const actions: Actions = {
	// The sidebar's chapter and scene management, shared with the Write route;
	// the outline posts to these relative actions. They land back on the review
	// page rather than the editor.
	...sceneManageActions((slug) => `/stories/${slug}/review`),
	// The author leaving their own note, like a guest reviewer would. A null
	// anchor is a whole-scene comment; a range is a selection.
	comment: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const start = Number(data.get('start'));
		const end = Number(data.get('end'));
		const anchor =
			Number.isInteger(start) && Number.isInteger(end) && end > start && start >= 0
				? { start, end }
				: null;
		const sceneId = formText(data, 'sceneId');
		if (!isUuid(sceneId)) return fail(400, { message: 'That scene does not exist.' });
		const result = await createThread(db, {
			storyId: story.id,
			sceneId,
			anchor,
			original: data.has('original') ? formText(data, 'original') : undefined,
			author: { userId: locals.user!.id },
			body: formText(data, 'body')
		});
		if (!result.ok) return fail(400, { message: result.reason });
		return { done: true };
	},
	// The author proposing an edit on their own story; guests reviewing see it
	// like any other suggestion. The author owns the story, so no canSuggest gate.
	suggest: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const sceneId = formText(data, 'sceneId');
		if (!isUuid(sceneId)) return fail(400, { message: 'That scene does not exist.' });
		const result = await createSuggestion(db, {
			storyId: story.id,
			sceneId,
			author: { userId: locals.user!.id },
			range: { start: Number(data.get('start')), end: Number(data.get('end')) },
			// The passage the writer selected, so a range that no longer holds it
			// is refused rather than applied somewhere else.
			original: data.has('original') ? formText(data, 'original') : undefined,
			replacement: formText(data, 'replacement')
		});
		if (!result.ok) return fail(400, { message: result.reason });
		return { done: true };
	},
	reply: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const threadId = formText(data, 'threadId');
		if (!isUuid(threadId)) return fail(400, { message: 'That thread does not exist.' });
		const result = await addComment(db, {
			storyId: story.id,
			threadId,
			author: { userId: locals.user!.id },
			body: formText(data, 'body')
		});
		if (!result.ok) return fail(400, { message: result.reason });
		// Reviewers in the thread hear back; their review link is the way in,
		// so the notification informs without navigating.
		await notifyThreadReviewers(db, threadId, {
			title: `${await shownNameOf(db, locals.user!.id)} replied to your comment on "${story.title}"`,
			detail: teaser(formText(data, 'body')),
			threadId,
			commentId: result.commentId
		});
		return { done: true };
	},
	// The author replying on a suggestion (its card, or an edit in the guided
	// pass): its discussion thread is
	// created on the first reply. Returns the thread id so the client can have
	// the Assistant answer in it when the suggestion is the Assistant's.
	replySuggestion: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const suggestionId = formText(data, 'suggestionId');
		if (!isUuid(suggestionId)) return fail(400, { message: 'That suggestion does not exist.' });
		const body = formText(data, 'body');
		const thread = await ensureSuggestionThread(db, { storyId: story.id, suggestionId, body });
		if (!thread.ok) return fail(400, { message: thread.reason });
		const result = await addComment(db, {
			storyId: story.id,
			threadId: thread.threadId,
			author: { userId: locals.user!.id },
			body
		});
		if (!result.ok) return fail(400, { message: result.reason });
		// The suggestion's reviewer hears about the discussion even before they
		// have commented in it; so does everyone already in the thread.
		await notifySuggestionDiscussion(
			db,
			{ suggestionId, threadId: thread.threadId },
			{
				title: `${await shownNameOf(db, locals.user!.id)} replied on your suggested edit on "${story.title}"`,
				detail: teaser(body),
				threadId: thread.threadId,
				commentId: result.commentId
			}
		);
		return { done: true, threadId: thread.threadId };
	},
	resolve: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const threadId = formText(data, 'threadId');
		if (
			!isUuid(threadId) ||
			!(await setThreadResolved(db, locals.user!.id, story.id, threadId, true))
		) {
			return fail(400, { message: 'That thread could not be resolved.' });
		}
		return { done: true };
	},
	reopen: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const threadId = formText(data, 'threadId');
		if (
			!isUuid(threadId) ||
			!(await setThreadResolved(db, locals.user!.id, story.id, threadId, false))
		) {
			return fail(400, { message: 'That thread could not be reopened.' });
		}
		return { done: true };
	},
	acceptSuggestion: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const suggestionId = formText(data, 'suggestionId');
		if (!isUuid(suggestionId)) return fail(400, { message: 'That suggestion does not exist.' });
		// The guided pass's Edit sends the author's own wording to accept instead.
		// A form sends a textarea's line breaks as \r\n; the editor has \n.
		const override = data.has('replacement') ? toLf(formText(data, 'replacement')) : undefined;
		// Which replacement the writer was shown. An accept without it is not
		// taken: the text could be one they never read.
		const seen = formText(data, 'seen');
		if (!seen) return fail(400, { message: SUGGESTION_CHANGED });
		const result = await decideSuggestion(
			db,
			locals.user!.id,
			story.id,
			suggestionId,
			true,
			override,
			seen
		);
		if (!result.ok) return fail(400, { message: result.reason });
		// The body changed; keep the mention index in step.
		if (result.sceneId) await queueSceneMentions(result.sceneId);
		// The editor rebases its save check onto this text, so the accepted
		// change does not read as an edit from another window.
		return { done: true, bodyMd: result.bodyMd, baseHash: result.baseHash };
	},
	rejectSuggestion: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const suggestionId = formText(data, 'suggestionId');
		if (!isUuid(suggestionId)) return fail(400, { message: 'That suggestion does not exist.' });
		const result = await decideSuggestion(db, locals.user!.id, story.id, suggestionId, false);
		if (!result.ok) return fail(400, { message: result.reason });
		return { done: true };
	},
	// The author changing their mind about an accepted edit: undo=1 puts back
	// the original, replacement sends new wording (pattern-note edits only).
	reviseSuggestion: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const suggestionId = formText(data, 'suggestionId');
		if (!isUuid(suggestionId)) return fail(400, { message: 'That suggestion does not exist.' });
		const seen = formText(data, 'seen');
		if (!seen) return fail(400, { message: SUGGESTION_CHANGED });
		const change =
			formText(data, 'undo') === '1'
				? ({ undo: true } as const)
				: data.has('replacement')
					? { wording: toLf(formText(data, 'replacement')) }
					: null;
		if (!change) return fail(400, { message: 'Choose to put back the original or reword.' });
		const result = await reviseAcceptedSuggestion(
			db,
			locals.user!.id,
			story.id,
			suggestionId,
			change,
			seen
		);
		if (!result.ok) return fail(400, { message: result.reason });
		await queueSceneMentions(result.sceneId);
		return { done: true, bodyMd: result.bodyMd, baseHash: result.baseHash };
	},
	// A rejected edit back to pending: a pattern-note edit in the guided pass,
	// or one put back with Undo on a suggestion card.
	reopenSuggestion: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const suggestionId = formText(data, 'suggestionId');
		if (!isUuid(suggestionId)) return fail(400, { message: 'That suggestion does not exist.' });
		const result = await reopenRejectedSuggestion(db, locals.user!.id, story.id, suggestionId);
		if (!result.ok) return fail(400, { message: result.reason });
		return { done: true };
	},
	// The review toolbar: the author's decision on several suggestions at once.
	decideSuggestions: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const decision = formText(data, 'decision');
		const ids = data.getAll('suggestionId').filter((id) => typeof id === 'string');
		if (decision !== 'accept' && decision !== 'reject') {
			return fail(400, { message: 'Choose to accept or reject.' });
		}
		if (ids.length > BULK_DECISION_MAX) {
			return fail(400, {
				message: `Decide on up to ${BULK_DECISION_MAX} suggestions at a time. Untick some and try again.`
			});
		}
		if (ids.length === 0 || !ids.every(isUuid)) {
			return fail(400, { message: 'Tick the suggestions to decide on.' });
		}
		// For an accept, each one says which replacement the writer was shown.
		let seen: Record<string, string> | undefined;
		if (decision === 'accept') {
			seen = Object.fromEntries(ids.map((id) => [id, formText(data, `seen:${id}`)]));
			if (Object.values(seen).some((stamp) => !stamp)) {
				return fail(400, {
					message: 'Some suggestions changed. Close this, read them again, and try again.'
				});
			}
		}
		// The body changed; keep the mention index in step, also for the
		// accepts stored before a failure part way through.
		const changedScenes = new Set<string>();
		let result;
		try {
			result = await decideSuggestions(
				db,
				locals.user!.id,
				story.id,
				ids,
				decision === 'accept',
				seen,
				changedScenes
			);
		} finally {
			for (const sceneId of changedScenes) await queueSceneMentions(sceneId);
		}
		return {
			done: true,
			decided: result.decided,
			failed: result.failed,
			// The editor rebases its save check onto this text, as for one accept.
			bodyMd: result.accepted?.bodyMd ?? null,
			baseHash: result.accepted?.baseHash ?? null
		};
	},
	// The author retracting a comment of their own.
	deleteComment: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const commentId = formText(data, 'commentId');
		if (!isUuid(commentId)) return fail(400, { message: 'That comment does not exist.' });
		const result = await deleteComment(db, { userId: locals.user!.id }, story.id, commentId);
		if (!result.ok) return fail(400, { message: result.reason });
		return { done: true };
	},
	// The author retracting a suggestion of their own while it is still pending.
	deleteSuggestion: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const suggestionId = formText(data, 'suggestionId');
		if (!isUuid(suggestionId)) return fail(400, { message: 'That suggestion does not exist.' });
		const result = await deleteSuggestion(db, { userId: locals.user!.id }, story.id, suggestionId);
		if (!result.ok) return fail(400, { message: result.reason });
		return { done: true };
	},
	// Clears the story's finished review notes, or all of them.
	clearReviews: async ({ params, request, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const scope = formText(data, 'scope');
		if (scope !== 'finished' && scope !== 'all') {
			return fail(400, { message: 'Pick what to clear.' });
		}
		const seenBefore = formText(data, 'seenAt');
		if (!seenBefore || Number.isNaN(Date.parse(seenBefore))) {
			return fail(400, { message: 'Reload the page and try again.' });
		}
		await clearReviews(db, story.id, scope, seenBefore);
		return { done: true };
	},
	// The Assistant tab's mute and un-mute, the same per-story override as the
	// Write editor's; the gate re-renders on the returned scope.
	muteAssistant: async ({ params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		await saveStoryLlmOverride(db, story.id, { enabled: false });
		return { scope: 'assistant-mute' };
	},
	unmuteAssistant: async ({ params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		await saveStoryLlmOverride(db, story.id, { enabled: null });
		return { scope: 'assistant-mute' };
	}
};
