// The notification kinds and their account-page labels, shared by the
// preference matrix, the bell, and the server fan-out.

export const NOTIFICATION_KINDS = [
	'review_activity',
	'review_reply',
	'account_pending',
	'publication_report',
	'assistant_review',
	'assistant_summaries',
	'assistant_enrich',
	'assistant_draft',
	'assistant_reply',
	'export_ready',
	'narration'
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const NOTIFICATION_LABELS: Record<NotificationKind, string> = {
	review_activity: 'Review activity on your stories',
	review_reply: 'Replies to your review comments',
	account_pending: 'New accounts awaiting approval',
	publication_report: 'Reports about published stories',
	assistant_review: 'Assistant reviews you asked for',
	assistant_summaries: 'Assistant summaries you asked for',
	assistant_enrich: 'Assistant entry suggestions and character arcs you asked for',
	assistant_draft: 'Assistant scene and chapter drafts you asked for',
	assistant_reply: 'Assistant answers in your review that could not be written',
	export_ready: 'Exports you asked for are ready',
	narration: 'Chapters and stories you asked to have narrated'
};

// Only admins approve accounts, so only they see that row.
export const ADMIN_KINDS: NotificationKind[] = ['account_pending'];
// Reports go to admins and moderators, so only they see that row.
export const MODERATOR_KINDS: NotificationKind[] = ['publication_report'];

// The rows of the preference matrix a role sees.
export function notificationKindsFor(role: string | undefined): NotificationKind[] {
	return NOTIFICATION_KINDS.filter((kind) => {
		if (ADMIN_KINDS.includes(kind)) return role === 'admin';
		if (MODERATOR_KINDS.includes(kind)) return role === 'admin' || role === 'moderator';
		return true;
	});
}

export type NotificationChannels = { inApp: boolean; email: boolean };
export type NotificationMatrix = Record<NotificationKind, NotificationChannels>;

// What a notification carries for display and navigation. href is absent
// when there is nowhere to send the reader (a guest reviewer's thread is
// only reachable through their review link). threadId, suggestionId and
// commentId name the review note (and, for a reply, the comment) a review
// notification is about; they are never shown, and let the email digest leave
// out notes that were cleared or deleted before it went out.
export type NotificationPayload = {
	title: string;
	detail?: string;
	href?: string;
	threadId?: string;
	suggestionId?: string;
	commentId?: string;
};

// The bell's wire shape.
export type NotificationItem = {
	id: string;
	kind: NotificationKind;
	title: string;
	detail: string | null;
	href: string | null;
	read: boolean;
	createdAt: string;
};

// A comment body cut down to a one-line teaser for the bell, the digest
// emails, and anywhere else a snippet stands in for the full text. One
// helper, one length, so the same comment never truncates differently in
// two surfaces.
const TEASER_MAX = 120;
export function teaser(body: string, max = TEASER_MAX): string {
	const line = body.replace(/\s+/g, ' ').trim();
	return line.length > max ? `${line.slice(0, max)}...` : line;
}
