// Client-side helpers for the review workspace: turning a scene's threads and
// suggestions into inline marks over its text, colouring notes by who left
// them, and the filter maths the jump-list and thread panel share. Pure logic
// with no I/O so it unit-tests directly. The author colours are derived, not
// stored: owner and assistant get fixed tints, guests hash their name through
// the same palette the plan sidebar uses.
import type { ActionResult } from '$app/forms';
import { entityColor } from './entity-color';
import { patternNoteName } from './review-shape';

export type ReviewFilter = 'all' | 'comments' | 'suggestions' | 'resolved';

// Just enough of a comment/suggestion author to colour and label it.
// isApp marks an outside app the writer connected; name is then its name and
// host.
export type AuthorRef = { isOwner: boolean; isAssistant: boolean; isApp?: boolean; name: string };

export type SuggestionKind = 'insert' | 'delete' | 'replace';

// A stable key for an author, so the same person colours consistently across
// marks and cards. Guests collapse by display name; that is enough to tint by.
export function authorKey(author: AuthorRef): string {
	if (author.isAssistant) return 'assistant';
	if (author.isOwner) return 'owner';
	if (author.isApp) return `app:${author.name}`;
	return `reviewer:${author.name}`;
}

// The CSS colour for an author, as a token so it cannot inject style. The
// owner is the accent, the assistant a fixed violet, guests a hashed tint.
export function authorColor(author: AuthorRef): string {
	if (author.isAssistant) return 'var(--cat-violet)';
	if (author.isOwner) return 'var(--accent)';
	return entityColor(author.name);
}

// One or two initials for the avatar.
// The byline role chip next to an author's name.
export function roleLabel(author: AuthorRef): string {
	if (author.isApp) return 'App';
	return author.isAssistant ? 'Assistant' : author.isOwner ? 'Author' : 'Reviewer';
}

// An app's label is its name with its host in brackets ("Desk (app.example)",
// see clientDisplayName), or the host alone when it gave no name. The two
// are shown apart on a card, so a long name cannot push the host out of view.
export function appAuthorParts(label: string): { name: string; host: string | null } {
	const match = /^(.*) \(([^()]*)\)$/.exec(label.trim());
	return match ? { name: match[1], host: match[2] } : { name: label.trim(), host: null };
}

// The initials on an author's avatar. An app's come from its own name; its
// host is not part of what it is called.
export function avatarInitials(author: AuthorRef): string {
	return authorInitials(author.isApp ? appAuthorParts(author.name).name : author.name);
}

export function authorInitials(name: string): string {
	const parts = name.trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return '?';
	if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
	return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

// The kind of edit a suggestion makes, read from its text: nothing removed is
// an insertion, nothing added is a deletion, otherwise a replacement.
export function suggestionKind(suggestion: {
	original: string;
	replacement: string;
}): SuggestionKind {
	if (!suggestion.original) return 'insert';
	if (!suggestion.replacement) return 'delete';
	return 'replace';
}

// The one span that turns base into live: the lengths of the text the two
// share at the start and, after that, at the end.
export function editSpan(base: string, live: string): { prefix: number; suffix: number } {
	const most = Math.min(base.length, live.length);
	let prefix = 0;
	while (prefix < most && base[prefix] === live[prefix]) prefix++;
	let suffix = 0;
	while (
		suffix < most - prefix &&
		base[base.length - 1 - suffix] === live[live.length - 1 - suffix]
	)
		suffix++;
	return { prefix, suffix };
}

// Whether an insertion the server made can be made at the point at in live,
// the editor's text: base (the text the server inserted into) with the
// writer's unsaved typing since. The typing must not touch the point, so the
// text on both sides of it still reads as in base, and inserting there must
// give stored, the server's text.
export function insertionFits(
	base: string,
	live: string,
	stored: string,
	at: number,
	insert: string
): boolean {
	let place = at;
	if (live !== base) {
		const { prefix, suffix } = editSpan(base, live);
		if (at < prefix) place = at;
		else if (at > live.length - suffix) place = at - (live.length - base.length);
		else return false;
	}
	return base.slice(0, place) + insert + base.slice(place) === stored;
}

// A change the server made to base (giving stored), as one change to live,
// the editor's text: base with the writer's unsaved typing since. Null unless
// the two are apart, so the server's change cannot land on anything the
// writer typed. Used for an accepted edit put back or reworded, which has no
// mark in the editor to apply at. Typing may touch the change, as the server
// allows (see reviseAcceptedSuggestion): "very " typed before "swift" is
// kept, but only while the character next to the change still reads as in
// base, so "swift" made "swiftest" is not.
export function changeOverTyping(
	base: string,
	live: string,
	stored: string
): { from: number; to: number; insert: string } | null {
	const server = editSpan(base, stored);
	const from = server.prefix;
	const to = base.length - server.suffix;
	const insert = stored.slice(server.prefix, stored.length - server.suffix);
	if (live === base) return { from, to, insert };
	const typed = editSpan(base, live);
	const typedEnd = base.length - typed.suffix;
	const shift = live.length - base.length;
	// Both at one point: which goes first is a guess.
	if (from === to && typed.prefix === typedEnd && from === typed.prefix) return null;
	if (to < typed.prefix) return { from, to, insert };
	if (to === typed.prefix && live.charAt(to) === base.charAt(to)) return { from, to, insert };
	if (from > typedEnd) return { from: from + shift, to: to + shift, insert };
	if (from === typedEnd && live.charAt(from + shift - 1) === base.charAt(from - 1)) {
		return { from: from + shift, to: to + shift, insert };
	}
	return null;
}

// Whether a scene body from a page data reload is a change made elsewhere
// that the review editor must take: a new value of the prop (seen is the one
// it last saw) that is neither the text the editor last took from or saved to
// the server (applied) nor an earlier one it held there (held). A reload
// whose read ran before this editor's later save landed brings such an older
// text back, and it must not replace the writer's newer words. Should the
// server really hold that text again, the next save reports the difference.
export function isServerChange(
	incoming: string,
	seen: string,
	applied: string,
	held: (body: string) => boolean
): boolean {
	return incoming !== seen && incoming !== applied && !held(incoming);
}

// The client shapes of a thread and a suggestion, matching what listThreads
// and listSuggestions return once serialised to the page.
export type ReviewComment = {
	id: string;
	body: string;
	authorName: string;
	isOwner: boolean;
	isAssistant: boolean;
	isApp?: boolean;
	// The current viewer authored this comment, so they may retract it.
	mine: boolean;
	createdAt: Date | string;
};
export type ReviewThread = {
	id: string;
	sceneId: string;
	// Set when the thread is a suggestion's discussion; it renders on that
	// suggestion's card and stays out of the standalone comment list.
	suggestionId: string | null;
	anchor: { start: number; end: number } | null;
	anchorLost: boolean;
	// Where it sits in the current text, also for a decided edit that left
	// nothing to mark; null when lost.
	position?: number | null;
	// Lost only because that part of the scene could not be compared with
	// the version it was made on.
	anchorNotSought?: boolean;
	resolvedAt: Date | string | null;
	createdAt: Date | string;
	comments: ReviewComment[];
};
export type ReviewSuggestion = {
	id: string;
	sceneId: string;
	reviewerName: string;
	isOwner: boolean;
	isAssistant: boolean;
	isApp?: boolean;
	// The current viewer authored this suggestion, so they may retract it while
	// it is still pending.
	mine: boolean;
	original: string;
	replacement: string;
	// Sent back with an accept, so the server can tell the replacement is the
	// one shown here.
	stamp?: string;
	status: 'pending' | 'accepted' | 'rejected';
	anchor: { start: number; end: number } | null;
	anchorLost: boolean;
	// Where it sits in the current text, also for a decided edit that left
	// nothing to mark (an accepted removal).
	position?: number | null;
	// Lost only because that part of the scene could not be compared with
	// the version it was made on.
	anchorNotSought?: boolean;
	// The Assistant pattern note this edit belongs to, if any.
	patternThreadId: string | null;
	// The edit whose re-read after an accept staged this one, if any.
	followsId: string | null;
	// The writer's comment whose thread answer staged this edit, if any.
	askedIn?: string;
	// The Assistant's short reason for the change, if it gave one.
	reason: string | null;
	// The writer can change their mind about it: an accepted edit can be put
	// back or reworded, a rejected pattern-note edit reopened.
	reopenable?: boolean;
	// A rejected follow-up that an undo of the edit it follows took back,
	// rather than one the writer turned down.
	withdrawn?: boolean;
	// A rejected follow-up the writer turned down, kept from Reopen while the
	// edit it follows is not accepted.
	followedNotAccepted?: boolean;
	createdAt: Date | string;
};

// Why a rejected edit offers no Reopen, when the reason is not plain: a
// follow-up taken back by an undo, or one waiting on the edit it follows.
export function closedFollowUpNote(suggestion: {
	status: string;
	withdrawn?: boolean;
	followedNotAccepted?: boolean;
}): string | null {
	if (suggestion.status !== 'rejected') return null;
	if (suggestion.withdrawn) return 'Withdrawn when you put back the change it followed.';
	if (suggestion.followedNotAccepted) {
		return 'This builds on an earlier change that is not in the text now. Accept that change again to reopen this one.';
	}
	return null;
}

// A thread is coloured by whoever opened it (its first comment).
export function threadAuthor(thread: ReviewThread): AuthorRef {
	const first = thread.comments[0];
	return first
		? {
				isOwner: first.isOwner,
				isAssistant: first.isAssistant,
				isApp: first.isApp,
				name: first.authorName
			}
		: { isOwner: false, isAssistant: false, name: 'Reviewer' };
}
export function suggestionAuthor(suggestion: ReviewSuggestion): AuthorRef {
	return {
		isOwner: suggestion.isOwner,
		isAssistant: suggestion.isAssistant,
		isApp: suggestion.isApp,
		name: suggestion.reviewerName
	};
}

export type MarkThread = {
	id: string;
	anchor: { start: number; end: number } | null;
	author: AuthorRef;
};
export type MarkSuggestion = {
	id: string;
	anchor: { start: number; end: number } | null;
	status: 'pending' | 'accepted' | 'rejected';
	original: string;
	replacement: string;
	author: AuthorRef;
};

// An ordered run of the scene text. Plain runs render as-is; the rest carry the
// id of the note they belong to (so a click can focus its card) and the author
// colour. A replace keeps both halves so the panel and centre agree.
export type ReviewMark =
	| { kind: 'plain'; text: string }
	| { kind: 'comment'; text: string; id: string; color: string }
	| { kind: 'ins'; text: string; id: string; color: string }
	| { kind: 'del'; text: string; id: string; color: string }
	| { kind: 'replace'; before: string; after: string; id: string; color: string };

type MarkOp = { start: number; end: number; build: (text: string) => ReviewMark };

// The sorted, deduplicated mark operations for a scene: open comment anchors
// and pending suggestion ranges, gated by the filter. Shared by reviewMarks
// and reviewProse so they always agree on what is marked.
// An anchor's edge whitespace is left out of the painted range: a selection
// that grabbed the space before a word would otherwise tint it, which in
// justified prose reads as a stray indent. The stored anchor is untouched.
export function trimAnchorEdges(
	text: string,
	start: number,
	end: number
): { start: number; end: number } {
	while (start < end && /\s/.test(text[start])) start++;
	while (end > start && /\s/.test(text[end - 1])) end--;
	return { start, end };
}

function markOps(
	bodyMd: string,
	threads: MarkThread[],
	suggestions: MarkSuggestion[],
	filter: ReviewFilter
): MarkOp[] {
	const ops: MarkOp[] = [];

	if (filter === 'all' || filter === 'comments') {
		for (const thread of threads) {
			if (!thread.anchor) continue;
			const color = authorColor(thread.author);
			const a = trimAnchorEdges(bodyMd, thread.anchor.start, thread.anchor.end);
			ops.push({
				start: a.start,
				end: a.end,
				build: (text) => ({ kind: 'comment', text, id: thread.id, color })
			});
		}
	}

	if (filter === 'all' || filter === 'suggestions') {
		for (const suggestion of suggestions) {
			if (suggestion.status !== 'pending' || !suggestion.anchor) continue;
			const color = authorColor(suggestion.author);
			const kind = suggestionKind(suggestion);
			if (kind === 'insert') {
				ops.push({
					start: suggestion.anchor.start,
					end: suggestion.anchor.start,
					build: () => ({ kind: 'ins', text: suggestion.replacement, id: suggestion.id, color })
				});
			} else if (kind === 'delete') {
				const a = trimAnchorEdges(bodyMd, suggestion.anchor.start, suggestion.anchor.end);
				ops.push({
					start: a.start,
					end: a.end,
					build: (text) => ({ kind: 'del', text, id: suggestion.id, color })
				});
			} else {
				const a = trimAnchorEdges(bodyMd, suggestion.anchor.start, suggestion.anchor.end);
				ops.push({
					start: a.start,
					end: a.end,
					build: (text) => ({
						kind: 'replace',
						before: text,
						after: suggestion.replacement,
						id: suggestion.id,
						color
					})
				});
			}
		}
	}

	ops.sort((a, b) => a.start - b.start || a.end - a.start - (b.end - b.start));
	return ops;
}

// Overlays open comment anchors and pending suggestion ranges onto the scene
// text, returning ordered non-overlapping runs. Accepted suggestions are
// already folded into the text server-side, and resolved/decided notes drop
// out, so only live work shows. Overlapping anchors keep the earlier one and
// skip the rest, matching how the marks render.
export function reviewMarks(
	bodyMd: string,
	threads: MarkThread[],
	suggestions: MarkSuggestion[],
	filter: ReviewFilter
): ReviewMark[] {
	const ops = markOps(bodyMd, threads, suggestions, filter);
	const out: ReviewMark[] = [];
	let ptr = 0;
	for (const op of ops) {
		if (op.start < ptr) continue; // overlaps the previous mark: skip it
		if (op.start > ptr) out.push({ kind: 'plain', text: bodyMd.slice(ptr, op.start) });
		out.push(op.build(bodyMd.slice(op.start, op.end)));
		ptr = op.end;
	}
	if (ptr < bodyMd.length) out.push({ kind: 'plain', text: bodyMd.slice(ptr) });
	return out;
}

// A detected entity mention: where it sits in the scene text and which entity
// it points at. The same shape detectMentions returns (position, length,
// targetId), so the surface can pass matches straight through.
export type ProseMention = { position: number; length: number; targetId: string };

export type ReviewProseRun = ReviewMark | { kind: 'mention'; text: string; entityId: string };

// Like reviewMarks, but also threads entity-mention highlights through the
// plain stretches between marks. Review marks always win: a mention that would
// fall inside a comment or suggestion run is dropped rather than nested, so the
// prose never carries an interactive span inside another.
export function reviewProse(
	bodyMd: string,
	threads: MarkThread[],
	suggestions: MarkSuggestion[],
	filter: ReviewFilter,
	mentions: ProseMention[]
): ReviewProseRun[] {
	const ops = markOps(bodyMd, threads, suggestions, filter);
	const sortedMentions = [...mentions].sort((a, b) => a.position - b.position);
	const out: ReviewProseRun[] = [];

	// Emit a plain stretch [from, to), splitting out any mention that sits
	// wholly inside it.
	let mi = 0;
	function emitPlain(from: number, to: number) {
		let p = from;
		while (mi < sortedMentions.length && sortedMentions[mi].position < from) mi++;
		while (mi < sortedMentions.length) {
			const m = sortedMentions[mi];
			if (m.position >= to) break;
			if (m.position + m.length > to) {
				mi++;
				continue;
			}
			if (m.position > p) out.push({ kind: 'plain', text: bodyMd.slice(p, m.position) });
			out.push({
				kind: 'mention',
				text: bodyMd.slice(m.position, m.position + m.length),
				entityId: m.targetId
			});
			p = m.position + m.length;
			mi++;
		}
		if (p < to) out.push({ kind: 'plain', text: bodyMd.slice(p, to) });
	}

	let ptr = 0;
	for (const op of ops) {
		if (op.start < ptr) continue;
		if (op.start > ptr) emitPlain(ptr, op.start);
		out.push(op.build(bodyMd.slice(op.start, op.end)));
		ptr = op.end;
	}
	if (ptr < bodyMd.length) emitPlain(ptr, bodyMd.length);
	return out;
}

// ---- filters shared by the jump-list and the thread panel ----

export function threadInFilter(
	thread: { resolvedAt: Date | string | null },
	filter: ReviewFilter
): boolean {
	if (filter === 'resolved') return thread.resolvedAt !== null;
	if (filter === 'suggestions') return false;
	return thread.resolvedAt === null; // all or comments
}

export function suggestionInFilter(
	suggestion: { status: 'pending' | 'accepted' | 'rejected' },
	filter: ReviewFilter
): boolean {
	if (filter === 'resolved') return suggestion.status !== 'pending';
	if (filter === 'comments') return false;
	return suggestion.status === 'pending'; // all or suggestions
}

// Sort key for document order within a scene; whole-scene notes (no anchor)
// float to the top.
export function anchorPos(anchor: { start: number; end: number } | null): number {
	return anchor ? anchor.start : -1;
}

// A short, single-line description of a suggestion for the jump-list.
export function suggestionSnippet(suggestion: { original: string; replacement: string }): string {
	const kind = suggestionKind(suggestion);
	const clip = (text: string, n: number) => text.trim().replace(/\s+/g, ' ').slice(0, n);
	if (kind === 'insert') return `Insert "${clip(suggestion.replacement, 40)}"`;
	if (kind === 'delete') return `Delete "${clip(suggestion.original, 40)}"`;
	return `"${clip(suggestion.original, 22)}" to "${clip(suggestion.replacement, 22)}"`;
}

// Nudges stacked margin markers apart so each stays clickable: sorted by
// top, each marker sits at least the spacing below the previous one.
export function nudgeMarkers<M extends { top: number }>(markers: M[], spacing = 32): M[] {
	const sorted = [...markers].sort((a, b) => a.top - b.top);
	let last = -Infinity;
	for (const marker of sorted) {
		if (marker.top < last + spacing) marker.top = last + spacing;
		last = marker.top;
	}
	return sorted;
}

// A jump marker in the margin rail: which note it points at, how to draw it,
// and where it sits. The top is filled in by the caller from its own position
// source (rendered marks on the surface, CM coordinates in the editor).
export type RailMarker = { id: string; kind: 'comment' | 'suggest'; color: string; top: number };

// Whether the focused note covers the whole scene rather than a passage, so a
// jump takes the reader to the scene start instead of an inline mark.
export function isWholeSceneNote(
	id: string,
	threads: ReviewThread[],
	suggestions: ReviewSuggestion[]
): boolean {
	return (
		threads.some((thread) => thread.id === id && !thread.anchor) ||
		suggestions.some((suggestion) => suggestion.id === id && !suggestion.anchor)
	);
}

// The edits a thread answer staged from each edit's own discussion, keyed by
// the discussed edit's id, oldest first. Only edits in the given list on both
// sides, so the caller decides which are shown.
export function stagedInDiscussions<
	S extends { id: string; askedIn?: string; createdAt: Date | string }
>(suggestions: S[], discussions: Map<string, { comments: { id: string }[] }>): Map<string, S[]> {
	const listed = new Set(suggestions.map((s) => s.id));
	const discussedBy = new Map<string, string>();
	for (const [suggestionId, thread] of discussions) {
		if (!listed.has(suggestionId)) continue;
		for (const comment of thread.comments) discussedBy.set(comment.id, suggestionId);
	}
	const staged = new Map<string, S[]>();
	for (const s of suggestions) {
		const parent = s.askedIn ? discussedBy.get(s.askedIn) : undefined;
		if (!parent || parent === s.id) continue;
		staged.set(parent, [...(staged.get(parent) ?? []), s]);
	}
	for (const list of staged.values()) {
		list.sort(
			(a, b) =>
				new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() ||
				a.id.localeCompare(b.id)
		);
	}
	return staged;
}

// ---- the guided pass over a pattern note ----

// How many pending edits each pattern note still has, keyed by the note's
// thread id; a note with none left offers no pass.
export function pendingPatternCounts(
	suggestions: { patternThreadId: string | null; status: string }[]
): Map<string, number> {
	const counts = new Map<string, number>();
	for (const suggestion of suggestions) {
		if (!suggestion.patternThreadId || suggestion.status !== 'pending') continue;
		counts.set(suggestion.patternThreadId, (counts.get(suggestion.patternThreadId) ?? 0) + 1);
	}
	return counts;
}

// Every edit of one pattern note, decided or not, in the order the guided pass
// takes them. The note's own edits come first in reading order: by the scene's
// place in the story, then by where the edit sits in the scene. An edit whose
// passage was rewritten (no anchor) goes last in its scene; a scene not in the
// order (in the deleted list) goes last of all. A decided edit that left
// nothing to mark (an accepted deletion) keeps its place by its position. Follow-ups staged by the
// re-read after an accept come after all of those, oldest first, so a
// follow-up never takes the pass back to a spot already done.
export function patternEdits<
	S extends {
		id: string;
		sceneId: string;
		patternThreadId: string | null;
		followsId: string | null;
		askedFor?: boolean;
		createdAt: Date | string;
		anchor: { start: number; end: number } | null;
		position?: number | null;
	}
>(suggestions: S[], threadId: string, sceneOrder: string[]): S[] {
	const rank = new Map(sceneOrder.map((id, i) => [id, i]));
	const sceneRank = (s: S) => rank.get(s.sceneId) ?? sceneOrder.length;
	const time = (s: S) => new Date(s.createdAt).getTime();
	const at = (s: S) => s.anchor?.start ?? s.position ?? Number.MAX_SAFE_INTEGER;
	// Follow-ups and edits the writer asked for in a discussion arrive while a
	// pass runs, so they go after the note's own edits, oldest first: the pass
	// only moves forward.
	const late = (s: S) => s.followsId !== null || s.askedFor === true;
	return suggestions
		.filter((s) => s.patternThreadId === threadId)
		.sort((a, b) => {
			const order = Number(late(a)) - Number(late(b));
			if (order !== 0) return order;
			if (late(a)) return time(a) - time(b) || a.id.localeCompare(b.id);
			return sceneRank(a) - sceneRank(b) || at(a) - at(b);
		});
}

// The pending edits of one pattern note, in the order of patternEdits.
export function patternQueue<
	S extends {
		id: string;
		sceneId: string;
		patternThreadId: string | null;
		followsId: string | null;
		askedFor?: boolean;
		createdAt: Date | string;
		status: string;
		anchor: { start: number; end: number } | null;
	}
>(suggestions: S[], threadId: string, sceneOrder: string[]): S[] {
	return patternEdits(suggestions, threadId, sceneOrder).filter((s) => s.status === 'pending');
}

// A guided pass remembers what it accepted until the page data says so. Once
// the data has shown such an edit decided (landed), seeing it pending again
// means it was put back and reopened elsewhere, such as in another tab, so it
// leaves done and is offered again. Skipped edits are pending by design and
// stay. Changes done and landed in place.
// One case is left over: if the reload after an accept fails, the edit never
// lands here, so a reopen elsewhere before the next good reload keeps it
// showing as Accepted. Telling that apart from a reload still in flight would
// need the data's age; stopping and starting the pass clears it.
export function reconcilePassDone(
	edits: { id: string; status: string }[],
	pass: { done: Set<string>; skipped: Set<string>; landed: Set<string> }
): void {
	for (const edit of edits) {
		if (!pass.done.has(edit.id) || pass.skipped.has(edit.id)) continue;
		if (edit.status !== 'pending') pass.landed.add(edit.id);
		else if (pass.landed.has(edit.id)) {
			pass.done.delete(edit.id);
			pass.landed.delete(edit.id);
		}
	}
}

// The note's name for the pass header: the label in its opening
// "Pattern note (...):", or the start of its first line.
export function patternName(body: string): string {
	const labelled = patternNoteName(body);
	if (labelled) return labelled;
	const line = body.trim().split('\n')[0] ?? '';
	return line.length > 60 ? `${line.slice(0, 60).trimEnd()}...` : line;
}

export function editCount(n: number): string {
	return n === 1 ? '1 edit' : `${n} edits`;
}

// What the decide dialog says after a bulk accept or reject: how many went
// through and, for the rest, the server's own reasons, each said once.
export function bulkDecisionNote(
	decided: number,
	failedReasons: string[],
	accept: boolean
): string {
	const verb = accept ? 'accepted' : 'rejected';
	const done = `${editCount(decided)} ${verb}.`;
	if (failedReasons.length === 0) return done;
	const reasons = [...new Set(failedReasons.filter((r) => r.trim()))];
	const why = reasons.length > 0 ? ` ${reasons.join(' ')}` : '';
	return `${done} ${editCount(failedReasons.length)} could not be ${verb}.${why}`;
}

// What the reply box says when a reply did not go through, or null when it
// did. A failure keeps the typed text, so the writer can fix it and send again.
export const REPLY_NOT_SENT =
	'Your reply may not have been sent. Check your connection and try again.';
export function replyFailure(result: ActionResult): string | null {
	if (result.type === 'success' || result.type === 'redirect') return null;
	if (result.type === 'failure' && typeof result.data?.message === 'string') {
		return result.data.message;
	}
	return REPLY_NOT_SENT;
}

// Whether putting back edit id would lose wording the writer typed on a
// follow-up still waiting on it: the undo withdraws that follow-up for good.
export function followUpWithDraft(
	id: string,
	edits: readonly { id: string; followsId: string | null; status: string }[],
	drafts: ReadonlyMap<string, { text: string; from: string }>
): boolean {
	return edits.some((edit) => {
		if (edit.followsId !== id || edit.status !== 'pending') return false;
		const draft = drafts.get(edit.id);
		return draft !== undefined && draft.text !== draft.from;
	});
}

// True when a click on a review card ends a text selection inside it: the
// writer was selecting words in the card, not asking to jump to its passage.
export function endsSelectionIn(
	selection: Pick<Selection, 'isCollapsed' | 'anchorNode' | 'focusNode'> | null,
	card: { contains(node: Node | null): boolean }
): boolean {
	if (!selection || selection.isCollapsed) return false;
	return card.contains(selection.anchorNode) || card.contains(selection.focusNode);
}
