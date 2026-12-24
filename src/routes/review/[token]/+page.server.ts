import { fail, type Cookies } from '@sveltejs/kit';
import { isUuid } from '#lib/slug';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { stories } from '#lib/server/db/schema';
import { eq } from 'drizzle-orm';
import {
	addComment,
	createSuggestion,
	createThread,
	deleteComment,
	deleteSuggestion,
	ensureReviewer,
	ensureSuggestionThread,
	invitationByToken,
	issueReviewerToken,
	listSuggestions,
	listThreads,
	readReviewerToken,
	reviewerAccess,
	reviewerCookie
} from '#lib/server/review';
import { gatherStory } from '#lib/server/export';
import { reviewMentionData } from '#lib/server/mention-entities';
import { createAnchorMapper, WRITER_DIFF_BUDGET } from '#lib/review-anchor';
import { shownNameOf } from '#lib/server/shown-name';
import { addressKey, rateLimit } from '#lib/server/rate-limit';
import { notifyReviewActivity } from '#lib/server/notify';
import { formText } from '#lib/server/validation';

// The guest's door into a review: the magic link. A bad, revoked, or expired
// link gets a plain message; a fresh guest is asked for a name; after that
// the manuscript renders read-only with the comment threads.

const COMMENT_LIMIT = 30;
const COMMENT_WINDOW_MS = 5 * 60 * 1000;
// Each join makes a new reviewer with a fresh comment budget, so joins are
// capped per client address to keep the per-reviewer limit meaningful.
const JOIN_IP_LIMIT = 10;
const JOIN_WINDOW_MS = 60 * 60 * 1000;

const cookieOptions = {
	path: '/',
	httpOnly: true,
	sameSite: 'lax' as const,
	maxAge: 30 * 24 * 60 * 60
};

// The reviewer for this request, when the story's cookie holds one with live access
// to the invitation's story.
async function currentReviewer(token: string, cookies: Cookies) {
	const resolved = await invitationByToken(db, token);
	if (resolved.status !== 'ok') return { resolved, access: null };
	const reviewerId = readReviewerToken(
		cookies.get(reviewerCookie(resolved.invitation.storyId)) ??
			// Guests who joined before 5.0.5 hold the one shared cookie.
			cookies.get('reviewer')
	);
	if (!reviewerId) return { resolved, access: null };
	const access = await reviewerAccess(db, reviewerId, resolved.invitation.storyId);
	return { resolved, access };
}

export const load: PageServerLoad = async ({ params, cookies, locals }) => {
	const { resolved, access } = await currentReviewer(params.token, cookies);
	if (resolved.status !== 'ok') {
		return { state: resolved.status };
	}

	let reviewer = access?.reviewer ?? null;
	// A signed-in user joins under the name others see them by, without a form.
	if (!reviewer && locals.user) {
		reviewer = await ensureReviewer(db, resolved.invitation.id, {
			userId: locals.user.id,
			displayName: await shownNameOf(db, locals.user.id)
		});
		if (reviewer)
			cookies.set(
				reviewerCookie(resolved.invitation.storyId),
				issueReviewerToken(reviewer.id),
				cookieOptions
			);
	}
	if (!reviewer) {
		return { state: 'join' as const, storyTitle: resolved.storyTitle };
	}

	const storyId = resolved.invitation.storyId;
	const [story] = await db.select().from(stories).where(eq(stories.id, storyId));
	const content = await gatherStory(db, story);
	const scenes = content.scenes.map((scene) => ({
		id: scene.id!,
		chapterId: scene.chapterId,
		title: scene.title,
		status: scene.status,
		bodyMd: scene.bodyMd
	}));
	// Mentions, notes and suggestions are for these scenes only: a note on a scene in
	// the trash quotes text the author took out.
	const sceneIds = scenes.map((scene) => scene.id);
	// A guest sees only the cast that actually appears in the manuscript, and
	// only the quick card - never the author's full worldbuilding.
	const mentions = await reviewMentionData(db, {
		universeId: story.universeId,
		storyId,
		sceneIds,
		restrictToMentioned: true
	});
	// Threads and suggestions re-anchor against the same scene revisions, so one
	// mapper covers both and each revision is diffed once for the page.
	const anchors = createAnchorMapper(WRITER_DIFF_BUDGET);
	return {
		state: 'review' as const,
		storyTitle: resolved.storyTitle,
		reviewerName: reviewer.displayName,
		canSuggest: resolved.invitation.canSuggest,
		// Titles only: a chapter summary is the author's working material.
		chapters: content.chapters.map(({ id, title, role }) => ({ id, title, role })),
		scenes,
		threads: await listThreads(db, storyId, anchors, { reviewerId: reviewer.id }, { sceneIds }),
		suggestions: await listSuggestions(db, storyId, { reviewerId: reviewer.id }, anchors, {
			sceneIds
		}),
		mentionEntities: mentions.entities,
		mentionMembers: mentions.storyMembers,
		mentionPins: mentions.pins
	};
};

export const actions: Actions = {
	join: async ({ params, request, cookies, getClientAddress }) => {
		const resolved = await invitationByToken(db, params.token);
		if (resolved.status !== 'ok') return fail(403, { message: 'This link no longer works.' });
		if (
			!rateLimit(`review:join:ip:${addressKey(getClientAddress())}`, JOIN_IP_LIMIT, JOIN_WINDOW_MS)
				.allowed
		) {
			return fail(429, { message: 'Slow down a moment, then try again.' });
		}
		const data = await request.formData();
		const reviewer = await ensureReviewer(db, resolved.invitation.id, {
			displayName: formText(data, 'displayName'),
			email: formText(data, 'email')
		});
		if (!reviewer) return fail(400, { message: 'Enter a name to review under.' });
		cookies.set(
			reviewerCookie(resolved.invitation.storyId),
			issueReviewerToken(reviewer.id),
			cookieOptions
		);
		return { joined: true };
	},
	comment: async ({ params, request, cookies }) => {
		const { resolved, access } = await currentReviewer(params.token, cookies);
		if (resolved.status !== 'ok' || !access) {
			return fail(403, { message: 'This link no longer works.' });
		}
		if (!rateLimit(`review:${access.reviewer.id}`, COMMENT_LIMIT, COMMENT_WINDOW_MS).allowed) {
			return fail(429, { message: 'Slow down a moment, then try again.' });
		}
		const data = await request.formData();
		const start = Number(data.get('start'));
		const end = Number(data.get('end'));
		const anchor =
			Number.isInteger(start) && Number.isInteger(end) && end > start && start >= 0
				? { start, end }
				: null;
		const sceneId = formText(data, 'sceneId');
		if (!isUuid(sceneId)) return fail(400, { message: 'That scene does not exist.' });
		const body = formText(data, 'body');
		const result = await createThread(db, {
			storyId: resolved.invitation.storyId,
			sceneId,
			anchor,
			original: data.has('original') ? formText(data, 'original') : undefined,
			author: { reviewerId: access.reviewer.id },
			body
		});
		if (!result.ok) return fail(400, { message: result.reason });
		await notifyReviewActivity(
			db,
			resolved.invitation.storyId,
			access.reviewer.displayName,
			'commented',
			{ threadId: result.threadId },
			body
		);
		return { commented: true };
	},
	suggest: async ({ params, request, cookies }) => {
		const { resolved, access } = await currentReviewer(params.token, cookies);
		if (resolved.status !== 'ok' || !access) {
			return fail(403, { message: 'This link no longer works.' });
		}
		// The link in the URL decides, as it does for the page: the cookie may
		// come from an earlier invitation to the same story.
		if (!resolved.invitation.canSuggest) {
			return fail(403, { message: 'This review link is for comments only.' });
		}
		if (!rateLimit(`review:${access.reviewer.id}`, COMMENT_LIMIT, COMMENT_WINDOW_MS).allowed) {
			return fail(429, { message: 'Slow down a moment, then try again.' });
		}
		const data = await request.formData();
		const sceneId = formText(data, 'sceneId');
		if (!isUuid(sceneId)) return fail(400, { message: 'That scene does not exist.' });
		const result = await createSuggestion(db, {
			storyId: resolved.invitation.storyId,
			sceneId,
			author: { reviewerId: access.reviewer.id },
			range: { start: Number(data.get('start')), end: Number(data.get('end')) },
			// The passage the writer selected, so a range that no longer holds it
			// is refused rather than applied somewhere else.
			original: data.has('original') ? formText(data, 'original') : undefined,
			replacement: formText(data, 'replacement')
		});
		if (!result.ok) return fail(400, { message: result.reason });
		await notifyReviewActivity(
			db,
			resolved.invitation.storyId,
			access.reviewer.displayName,
			'suggested an edit',
			{ suggestionId: result.suggestionId }
		);
		return { suggested: true };
	},
	reply: async ({ params, request, cookies }) => {
		const { resolved, access } = await currentReviewer(params.token, cookies);
		if (resolved.status !== 'ok' || !access) {
			return fail(403, { message: 'This link no longer works.' });
		}
		if (!rateLimit(`review:${access.reviewer.id}`, COMMENT_LIMIT, COMMENT_WINDOW_MS).allowed) {
			return fail(429, { message: 'Slow down a moment, then try again.' });
		}
		const data = await request.formData();
		const threadId = formText(data, 'threadId');
		if (!isUuid(threadId)) return fail(400, { message: 'That thread does not exist.' });
		const body = formText(data, 'body');
		const result = await addComment(db, {
			storyId: resolved.invitation.storyId,
			threadId,
			author: { reviewerId: access.reviewer.id },
			body
		});
		if (!result.ok) return fail(400, { message: result.reason });
		await notifyReviewActivity(
			db,
			resolved.invitation.storyId,
			access.reviewer.displayName,
			'replied',
			{ threadId, commentId: result.commentId },
			body
		);
		return { commented: true };
	},
	// A reviewer replying on a suggestion's card: the discussion thread is
	// created on the first reply. Guests discuss here like in any thread; the
	// Assistant only ever answers when the owner replies, never a guest.
	replySuggestion: async ({ params, request, cookies }) => {
		const { resolved, access } = await currentReviewer(params.token, cookies);
		if (resolved.status !== 'ok' || !access) {
			return fail(403, { message: 'This link no longer works.' });
		}
		if (!rateLimit(`review:${access.reviewer.id}`, COMMENT_LIMIT, COMMENT_WINDOW_MS).allowed) {
			return fail(429, { message: 'Slow down a moment, then try again.' });
		}
		const data = await request.formData();
		const suggestionId = formText(data, 'suggestionId');
		if (!isUuid(suggestionId)) return fail(400, { message: 'That suggestion does not exist.' });
		const body = formText(data, 'body');
		const thread = await ensureSuggestionThread(db, {
			storyId: resolved.invitation.storyId,
			suggestionId,
			body
		});
		if (!thread.ok) return fail(400, { message: thread.reason });
		const result = await addComment(db, {
			storyId: resolved.invitation.storyId,
			threadId: thread.threadId,
			author: { reviewerId: access.reviewer.id },
			body
		});
		if (!result.ok) return fail(400, { message: result.reason });
		await notifyReviewActivity(
			db,
			resolved.invitation.storyId,
			access.reviewer.displayName,
			'replied',
			{ threadId: thread.threadId, commentId: result.commentId },
			body
		);
		return { commented: true };
	},
	// A reviewer retracting a comment of their own.
	deleteComment: async ({ params, request, cookies }) => {
		const { resolved, access } = await currentReviewer(params.token, cookies);
		if (resolved.status !== 'ok' || !access) {
			return fail(403, { message: 'This link no longer works.' });
		}
		const data = await request.formData();
		const commentId = formText(data, 'commentId');
		if (!isUuid(commentId)) return fail(400, { message: 'That comment does not exist.' });
		const result = await deleteComment(
			db,
			{ reviewerId: access.reviewer.id },
			resolved.invitation.storyId,
			commentId
		);
		if (!result.ok) return fail(400, { message: result.reason });
		return { deleted: true };
	},
	// A reviewer retracting a suggestion of their own while it is still pending.
	deleteSuggestion: async ({ params, request, cookies }) => {
		const { resolved, access } = await currentReviewer(params.token, cookies);
		if (resolved.status !== 'ok' || !access) {
			return fail(403, { message: 'This link no longer works.' });
		}
		const data = await request.formData();
		const suggestionId = formText(data, 'suggestionId');
		if (!isUuid(suggestionId)) return fail(400, { message: 'That suggestion does not exist.' });
		const result = await deleteSuggestion(
			db,
			{ reviewerId: access.reviewer.id },
			resolved.invitation.storyId,
			suggestionId
		);
		if (!result.ok) return fail(400, { message: result.reason });
		return { deleted: true };
	}
};
