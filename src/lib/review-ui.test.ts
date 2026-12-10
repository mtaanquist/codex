import { describe, it, expect } from 'vitest';
import {
	endsSelectionIn,
	followUpWithDraft,
	replyFailure,
	REPLY_NOT_SENT,
	bulkDecisionNote,
	nudgeMarkers,
	authorColor,
	appAuthorParts,
	authorInitials,
	avatarInitials,
	authorKey,
	roleLabel,
	reviewMarks,
	reviewProse,
	suggestionKind,
	insertionFits,
	changeOverTyping,
	isServerChange,
	suggestionSnippet,
	suggestionInFilter,
	threadInFilter,
	isWholeSceneNote,
	patternName,
	patternEdits,
	patternQueue,
	pendingPatternCounts,
	stagedInDiscussions,
	closedFollowUpNote,
	reconcilePassDone,
	type MarkSuggestion,
	type MarkThread,
	type ReviewSuggestion,
	type ReviewThread
} from './review-ui';

const OWNER = { isOwner: true, isAssistant: false, name: 'Mara' };
const ASSISTANT = { isOwner: false, isAssistant: true, name: 'Codex' };
const GUEST = { isOwner: false, isAssistant: false, name: 'Jo Reeve' };

const BASE = 'The quick brown fox jumps over the lazy dog.';
const FOX = BASE.indexOf('brown'); // 10
const FOX_END = FOX + 'brown fox'.length; // 19

function comment(id: string, start: number, end: number, author = GUEST): MarkThread {
	return { id, anchor: { start, end }, author };
}
function suggestion(
	id: string,
	start: number,
	end: number,
	original: string,
	replacement: string,
	extra: Partial<MarkSuggestion> = {}
): MarkSuggestion {
	return {
		id,
		anchor: { start, end },
		status: 'pending',
		original,
		replacement,
		author: GUEST,
		...extra
	};
}

describe('authorColor / authorKey / authorInitials', () => {
	it('gives the owner the accent and the assistant a fixed tint', () => {
		expect(authorColor(OWNER)).toBe('var(--accent)');
		expect(authorColor(ASSISTANT)).toBe('var(--cat-violet)');
		expect(authorKey(OWNER)).toBe('owner');
		expect(authorKey(ASSISTANT)).toBe('assistant');
	});

	it('colours a guest deterministically from their name', () => {
		expect(authorColor(GUEST)).toBe(authorColor({ ...GUEST }));
		expect(authorColor(GUEST)).toMatch(/^var\(--cat-/);
		expect(authorKey(GUEST)).toBe('reviewer:Jo Reeve');
	});

	it('tells an outside app from a guest of the same name', () => {
		const app = { isOwner: false, isAssistant: false, isApp: true, name: 'Jo Reeve' };
		expect(authorKey(app)).toBe('app:Jo Reeve');
		expect(roleLabel(app)).toBe('App');
		expect(roleLabel(GUEST)).toBe('Reviewer');
	});

	it('builds one or two initials', () => {
		expect(authorInitials('Jo Reeve')).toBe('JR');
		expect(authorInitials('Mara')).toBe('MA');
		expect(authorInitials('   ')).toBe('?');
	});

	it('names an app by its own name, with the host apart', () => {
		expect(appAuthorParts('Writing Desk (app.example)')).toEqual({
			name: 'Writing Desk',
			host: 'app.example'
		});
		expect(appAuthorParts('My script (personal token)')).toEqual({
			name: 'My script',
			host: 'personal token'
		});
		// A name with brackets of its own keeps them.
		expect(appAuthorParts('Desk (beta) (app.example)')).toEqual({
			name: 'Desk (beta)',
			host: 'app.example'
		});
		// An app with no name of its own is shown by its host alone.
		expect(appAuthorParts('app.example')).toEqual({ name: 'app.example', host: null });
	});

	it('takes an apps initials from its name, not its host', () => {
		const app = (name: string) => ({ isOwner: false, isAssistant: false, isApp: true, name });
		expect(avatarInitials(app('Writing Desk (app.example)'))).toBe('WD');
		expect(avatarInitials(app('W (app.example)'))).toBe('W');
		expect(avatarInitials(app('Claude (claude.ai)'))).toBe('CL');
		expect(avatarInitials({ isOwner: false, isAssistant: false, name: 'Jo (Reeve)' })).toBe('J(');
	});
});

describe('suggestionKind', () => {
	it('reads insert, delete, and replace from the text', () => {
		expect(suggestionKind({ original: '', replacement: 'new' })).toBe('insert');
		expect(suggestionKind({ original: 'old', replacement: '' })).toBe('delete');
		expect(suggestionKind({ original: 'old', replacement: 'new' })).toBe('replace');
	});
});

describe('insertionFits', () => {
	const base = 'One two. Three four.';
	// The server inserted "Big " before "Three".
	const stored = 'One two. Big Three four.';

	it('fits with no typing', () => {
		expect(insertionFits(base, base, stored, 9, 'Big ')).toBe(true);
	});

	it('fits around typing after the point', () => {
		const live = 'One two. Three four. More';
		expect(insertionFits(base, live, stored, 9, 'Big ')).toBe(true);
	});

	it('fits around typing before the point', () => {
		const live = 'Well, one two. Three four.';
		expect(insertionFits(base, live, stored, 15, 'Big ')).toBe(true);
	});

	it('does not fit where the typing touches the point', () => {
		// Typed "x" right at the point; the mark may sit on either side of it.
		expect(insertionFits(base, 'One two. xThree four.', stored, 9, 'Big ')).toBe(false);
		expect(insertionFits(base, 'One two. xThree four.', stored, 10, 'Big ')).toBe(false);
	});

	it('does not fit when the point is not where the server inserted', () => {
		const live = 'One two. Three four. More';
		expect(insertionFits(base, live, stored, 4, 'Big ')).toBe(false);
	});

	it('does not fit with typing on both sides of the point', () => {
		const live = 'Well, one two. Three four. More';
		expect(insertionFits(base, live, stored, 15, 'Big ')).toBe(false);
	});

	it('fits at the end of the text', () => {
		expect(insertionFits('Ab', 'Ab', 'Ab cd', 2, ' cd')).toBe(true);
		expect(insertionFits('Ab', 'Xy Ab', 'Ab cd', 5, ' cd')).toBe(true);
	});
});

describe('reviewMarks', () => {
	it('returns the whole text as one plain run with no notes', () => {
		expect(reviewMarks(BASE, [], [], 'all')).toEqual([{ kind: 'plain', text: BASE }]);
	});

	it('wraps a comment anchor and keeps the surrounding text', () => {
		const marks = reviewMarks(BASE, [comment('t1', FOX, FOX_END)], [], 'all');
		expect(marks).toEqual([
			{ kind: 'plain', text: 'The quick ' },
			{ kind: 'comment', text: 'brown fox', id: 't1', color: authorColor(GUEST) },
			{ kind: 'plain', text: ' jumps over the lazy dog.' }
		]);
		// Concatenating the runs reproduces the text exactly.
		expect(marks.map((m) => ('text' in m ? m.text : '')).join('')).toBe(BASE);
	});

	it('renders a replace as before+after and a delete as struck text', () => {
		const replace = reviewMarks(
			BASE,
			[],
			[suggestion('s1', FOX, FOX_END, 'brown fox', 'red hen')],
			'all'
		);
		expect(replace.find((m) => m.kind === 'replace')).toEqual({
			kind: 'replace',
			before: 'brown fox',
			after: 'red hen',
			id: 's1',
			color: authorColor(GUEST)
		});

		const del = reviewMarks(BASE, [], [suggestion('s2', FOX, FOX_END, 'brown fox', '')], 'all');
		expect(del.find((m) => m.kind === 'del')).toMatchObject({ kind: 'del', text: 'brown fox' });
	});

	it('inserts replacement text at a point without consuming the body', () => {
		const at = BASE.indexOf('fox') + 3; // after "fox"
		const marks = reviewMarks(BASE, [], [suggestion('s3', at, at, '', ' (a vixen)')], 'all');
		const ins = marks.find((m) => m.kind === 'ins');
		expect(ins).toMatchObject({ kind: 'ins', text: ' (a vixen)' });
		// The plain runs still spell out the original text.
		expect(
			marks
				.filter((m) => m.kind === 'plain')
				.map((m) => (m as { text: string }).text)
				.join('')
		).toBe(BASE);
	});

	it('keeps the first of two overlapping anchors and skips the rest', () => {
		const marks = reviewMarks(
			BASE,
			[comment('a', FOX, FOX_END), comment('b', FOX + 2, FOX_END + 5)],
			[],
			'all'
		);
		const ids = marks.filter((m) => m.kind === 'comment').map((m) => (m as { id: string }).id);
		expect(ids).toEqual(['a']);
	});

	it('hides suggestions when filtering to comments and vice versa', () => {
		const threads = [comment('t1', FOX, FOX_END)];
		const suggs = [suggestion('s1', 0, 3, 'The', 'A')];
		expect(reviewMarks(BASE, threads, suggs, 'comments').some((m) => m.kind === 'comment')).toBe(
			true
		);
		expect(reviewMarks(BASE, threads, suggs, 'comments').some((m) => m.kind === 'replace')).toBe(
			false
		);
		expect(reviewMarks(BASE, threads, suggs, 'suggestions').some((m) => m.kind === 'comment')).toBe(
			false
		);
		expect(reviewMarks(BASE, threads, suggs, 'suggestions').some((m) => m.kind === 'replace')).toBe(
			true
		);
	});

	it('drops a comment whose anchor was lost', () => {
		const marks = reviewMarks(BASE, [{ id: 't1', anchor: null, author: GUEST }], [], 'all');
		expect(marks).toEqual([{ kind: 'plain', text: BASE }]);
	});
});

describe('reviewProse', () => {
	// "brown" = [10, 15), "fox" = [16, 19) in BASE.
	const brown = { position: 10, length: 5, targetId: 'e-brown' };
	const fox = { position: 16, length: 3, targetId: 'e-fox' };

	it('highlights mentions in plain text and keeps the text whole', () => {
		const runs = reviewProse(BASE, [], [], 'all', [brown, fox]);
		expect(
			runs.filter((r) => r.kind === 'mention').map((r) => (r as { text: string }).text)
		).toEqual(['brown', 'fox']);
		expect(runs.map((r) => ('text' in r ? r.text : '')).join('')).toBe(BASE);
	});

	it('drops a mention that falls inside a comment mark', () => {
		// Comment on "brown fox" [10,19); the mentions sit inside it.
		const runs = reviewProse(BASE, [comment('t1', 10, 19)], [], 'all', [brown, fox]);
		expect(runs.some((r) => r.kind === 'mention')).toBe(false);
		expect(runs.some((r) => r.kind === 'comment')).toBe(true);
		expect(
			runs.map((r) => ('text' in r ? r.text : 'before' in r ? r.before : '')).join('')
		).toContain('brown fox');
	});

	it('keeps a mention that sits beside a mark', () => {
		// Comment on "The" [0,3); "brown"/"fox" mentions remain highlighted.
		const runs = reviewProse(BASE, [comment('t1', 0, 3)], [], 'all', [brown, fox]);
		expect(runs.filter((r) => r.kind === 'mention')).toHaveLength(2);
		expect(runs.filter((r) => r.kind === 'comment')).toHaveLength(1);
	});
});

describe('threadInFilter / suggestionInFilter', () => {
	const open = { resolvedAt: null };
	const done = { resolvedAt: new Date() };
	it('routes open threads to all/comments and resolved ones to resolved', () => {
		expect(threadInFilter(open, 'all')).toBe(true);
		expect(threadInFilter(open, 'comments')).toBe(true);
		expect(threadInFilter(open, 'suggestions')).toBe(false);
		expect(threadInFilter(open, 'resolved')).toBe(false);
		expect(threadInFilter(done, 'resolved')).toBe(true);
		expect(threadInFilter(done, 'all')).toBe(false);
	});
	it('routes pending suggestions to all/suggestions and decided ones to resolved', () => {
		expect(suggestionInFilter({ status: 'pending' }, 'all')).toBe(true);
		expect(suggestionInFilter({ status: 'pending' }, 'suggestions')).toBe(true);
		expect(suggestionInFilter({ status: 'pending' }, 'comments')).toBe(false);
		expect(suggestionInFilter({ status: 'accepted' }, 'resolved')).toBe(true);
		expect(suggestionInFilter({ status: 'rejected' }, 'resolved')).toBe(true);
		expect(suggestionInFilter({ status: 'pending' }, 'resolved')).toBe(false);
	});
});

describe('suggestionSnippet', () => {
	it('summarises each kind of edit', () => {
		expect(suggestionSnippet({ original: '', replacement: 'a vixen' })).toBe('Insert "a vixen"');
		expect(suggestionSnippet({ original: 'brown fox', replacement: '' })).toBe(
			'Delete "brown fox"'
		);
		expect(suggestionSnippet({ original: 'brown fox', replacement: 'red hen' })).toBe(
			'"brown fox" to "red hen"'
		);
	});
});

describe('nudgeMarkers', () => {
	it('spreads stacked markers and keeps separated ones in place', () => {
		const nudged = nudgeMarkers([{ top: 100 }, { top: 10 }, { top: 12 }, { top: 30 }]);
		expect(nudged.map((m) => m.top)).toEqual([10, 42, 74, 106]);
	});

	it('leaves well-separated markers untouched', () => {
		expect(nudgeMarkers([{ top: 0 }, { top: 50 }]).map((m) => m.top)).toEqual([0, 50]);
	});
});

describe('isWholeSceneNote', () => {
	const thread = (id: string, anchor: { start: number; end: number } | null) =>
		({ id, anchor }) as ReviewThread;
	const suggestion = (id: string, anchor: { start: number; end: number } | null) =>
		({ id, anchor }) as ReviewSuggestion;

	it('is true for an anchorless thread or suggestion', () => {
		expect(isWholeSceneNote('t1', [thread('t1', null)], [])).toBe(true);
		expect(isWholeSceneNote('s1', [], [suggestion('s1', null)])).toBe(true);
	});

	it('is false when the matching note has an anchor', () => {
		expect(isWholeSceneNote('t1', [thread('t1', { start: 0, end: 3 })], [])).toBe(false);
	});

	it('is false when no note matches the id', () => {
		expect(isWholeSceneNote('x', [thread('t1', null)], [suggestion('s1', null)])).toBe(false);
	});
});

describe('stagedInDiscussions (#2437)', () => {
	const edit = (id: string, askedIn?: string, createdAt = '2026-12-10T10:00:00Z') => ({
		id,
		createdAt,
		...(askedIn ? { askedIn } : {})
	});
	const thread = (...ids: string[]) => ({ comments: ids.map((id) => ({ id })) });

	it('groups edits under the edit whose discussion asked for them, oldest first', () => {
		const staged = stagedInDiscussions(
			[
				edit('parent'),
				edit('later', 'q2', '2026-12-10T10:05:00Z'),
				edit('first', 'q1', '2026-12-10T10:01:00Z'),
				edit('elsewhere', 'note-comment'),
				edit('plain')
			],
			new Map([['parent', thread('q1', 'answer', 'q2')]])
		);
		expect([...staged.keys()]).toEqual(['parent']);
		expect(staged.get('parent')!.map((s) => s.id)).toEqual(['first', 'later']);
	});

	it('leaves an edit alone when the discussed edit is not in the list', () => {
		const staged = stagedInDiscussions([edit('child', 'q1')], new Map([['parent', thread('q1')]]));
		expect(staged.size).toBe(0);
	});

	// Under an edit of a pattern note the new edits join the note too, and still
	// show under the edit whose discussion asked for them.
	it('groups edits under an edit of a pattern note the same way', () => {
		const staged = stagedInDiscussions(
			[
				{ ...edit('pass-edit'), patternThreadId: 'note' },
				{ ...edit('asked', 'q1'), patternThreadId: 'note' }
			],
			new Map([['pass-edit', thread('q1')]])
		);
		expect(staged.get('pass-edit')!.map((s) => s.id)).toEqual(['asked']);
	});

	it('nests a chain: an edit staged from a staged edit discussion', () => {
		const staged = stagedInDiscussions(
			[edit('a'), edit('b', 'qa'), edit('c', 'qb')],
			new Map([
				['a', thread('qa')],
				['b', thread('qb')]
			])
		);
		expect(staged.get('a')!.map((s) => s.id)).toEqual(['b']);
		expect(staged.get('b')!.map((s) => s.id)).toEqual(['c']);
	});
});

describe('the guided pass over a pattern note', () => {
	const edit = (
		id: string,
		sceneId: string,
		start: number | null,
		over: Partial<{
			patternThreadId: string | null;
			status: string;
			followsId: string | null;
			askedFor: boolean;
			createdAt: string;
			position: number | null;
		}> = {}
	) => ({
		id,
		sceneId,
		patternThreadId: 'note',
		followsId: null as string | null,
		createdAt: '2026-11-20T10:00:00Z',
		status: 'pending',
		anchor: start === null ? null : { start, end: start + 1 },
		...over
	});

	it('counts the pending edits of each note', () => {
		const counts = pendingPatternCounts([
			edit('a', 's1', 1),
			edit('b', 's1', 2),
			edit('c', 's1', 3, { status: 'accepted' }),
			edit('d', 's1', 4, { patternThreadId: 'other' }),
			edit('e', 's1', 5, { patternThreadId: null })
		]);
		expect(counts.get('note')).toBe(2);
		expect(counts.get('other')).toBe(1);
		expect(counts.size).toBe(2);
	});

	it('orders the queue by scene, then by position, lost anchors and unknown scenes last', () => {
		const queue = patternQueue(
			[
				edit('late', 's2', 40),
				edit('lost', 's1', null),
				edit('early', 's2', 3),
				edit('first', 's1', 10),
				edit('trashed', 'gone', 0),
				edit('decided', 's1', 0, { status: 'rejected' }),
				edit('elsewhere', 's1', 1, { patternThreadId: 'other' })
			],
			'note',
			['s1', 's2']
		);
		expect(queue.map((s) => s.id)).toEqual(['first', 'lost', 'early', 'late', 'trashed']);
	});

	it('lists every edit of the note, decided ones in their reading place', () => {
		const edits = patternEdits(
			[
				edit('late', 's2', 40),
				edit('accepted', 's1', 20, { status: 'accepted' }),
				edit('first', 's1', 10),
				edit('rejected', 's2', 1, { status: 'rejected' }),
				edit('elsewhere', 's1', 1, { patternThreadId: 'other' })
			],
			'note',
			['s1', 's2']
		);
		expect(edits.map((s) => s.id)).toEqual(['first', 'accepted', 'rejected', 'late']);
	});

	it('keeps a decided edit with nothing left to mark in its reading place', () => {
		const edits = patternEdits(
			[
				edit('late', 's1', 40),
				edit('deleted', 's1', null, { status: 'accepted', position: 20 }),
				edit('first', 's1', 10)
			],
			'note',
			['s1']
		);
		expect(edits.map((s) => s.id)).toEqual(['first', 'deleted', 'late']);
	});

	it("puts edits the writer asked for after the note's own edits, with the follow-ups", () => {
		const queue = patternQueue(
			[
				edit('asked', 's1', 0, { askedFor: true, createdAt: '2026-11-20T10:02:00Z' }),
				edit('late', 's2', 40),
				edit('follow', 's2', 99, { followsId: 'b', createdAt: '2026-11-20T10:01:00Z' }),
				edit('first', 's1', 10)
			],
			'note',
			['s1', 's2']
		);
		expect(queue.map((s) => s.id)).toEqual(['first', 'late', 'follow', 'asked']);
	});

	it("puts follow-ups after the note's own edits, oldest first", () => {
		const queue = patternQueue(
			[
				edit('newer', 's1', 0, { followsId: 'a', createdAt: '2026-11-20T10:02:00Z' }),
				edit('late', 's2', 40),
				edit('older', 's2', 99, { followsId: 'b', createdAt: '2026-11-20T10:01:00Z' }),
				edit('first', 's1', 10)
			],
			'note',
			['s1', 's2']
		);
		expect(queue.map((s) => s.id)).toEqual(['first', 'late', 'older', 'newer']);
	});

	it('names the pattern from its label, or from the first line', () => {
		expect(patternName('Pattern note (POV epithets): Kara is often called the elf.')).toBe(
			'POV epithets'
		);
		expect(patternName('The narration leans on "seemed".\nMore here.')).toBe(
			'The narration leans on "seemed".'
		);
		expect(patternName('x'.repeat(80))).toBe(`${'x'.repeat(60)}...`);
	});
});

describe('reconcilePassDone', () => {
	const fresh = (done: string[], skipped: string[] = []) => ({
		done: new Set(done),
		skipped: new Set(skipped),
		landed: new Set<string>()
	});

	it('keeps an accept the page data has not caught up with', () => {
		const pass = fresh(['a']);
		reconcilePassDone([{ id: 'a', status: 'pending' }], pass);
		expect(pass.done.has('a')).toBe(true);
	});

	it('offers again an accepted edit that was reopened in another tab (#2375)', () => {
		const pass = fresh(['a']);
		reconcilePassDone([{ id: 'a', status: 'accepted' }], pass);
		expect(pass.done.has('a')).toBe(true);
		reconcilePassDone([{ id: 'a', status: 'pending' }], pass);
		expect(pass.done.has('a')).toBe(false);
	});

	it('leaves skipped edits in done', () => {
		const pass = fresh(['a'], ['a']);
		reconcilePassDone([{ id: 'a', status: 'pending' }], pass);
		expect(pass.done.has('a')).toBe(true);
	});
});

describe('closedFollowUpNote', () => {
	it('explains a withdrawn follow-up and one waiting on the edit it follows (#2374)', () => {
		expect(closedFollowUpNote({ status: 'rejected', withdrawn: true })).toBe(
			'Withdrawn when you put back the change it followed.'
		);
		expect(closedFollowUpNote({ status: 'rejected', followedNotAccepted: true })).toContain(
			'Accept that change again to reopen this one.'
		);
		expect(closedFollowUpNote({ status: 'rejected' })).toBeNull();
		expect(closedFollowUpNote({ status: 'pending', withdrawn: true })).toBeNull();
	});
});

describe('bulkDecisionNote', () => {
	it('says how many went through when none failed', () => {
		expect(bulkDecisionNote(3, [], true)).toBe('3 edits accepted.');
		expect(bulkDecisionNote(1, [], false)).toBe('1 edit rejected.');
	});

	it("gives the server's reasons, each once", () => {
		const decided = 'That suggestion was already decided.';
		const changed = 'This suggestion changed. Read it again.';
		expect(bulkDecisionNote(1, [decided, decided], true)).toBe(
			`1 edit accepted. 2 edits could not be accepted. ${decided}`
		);
		expect(bulkDecisionNote(0, [decided, changed], false)).toBe(
			`0 edits rejected. 2 edits could not be rejected. ${decided} ${changed}`
		);
	});

	it('still counts a failure that came with no reason', () => {
		expect(bulkDecisionNote(2, [''], true)).toBe('2 edits accepted. 1 edit could not be accepted.');
	});
});

describe('isServerChange', () => {
	// The editor saved B, then C. A reload whose read ran before C landed
	// brings B after C's save has finished: it is older than the editor's
	// text, not a change made elsewhere.
	it('ignores an older text this editor saved, brought back by a stale reload', () => {
		const held = new Set(['A', 'B', 'C']);
		expect(isServerChange('B', 'A', 'C', (body) => held.has(body))).toBe(false);
	});

	it('takes a text it never held (an accept made on the server, another window)', () => {
		const held = new Set(['A', 'C']);
		expect(isServerChange('D', 'A', 'C', (body) => held.has(body))).toBe(true);
	});

	it('ignores the prop when it has not changed, or matches what was saved', () => {
		const held = new Set(['A', 'C']);
		expect(isServerChange('A', 'A', 'C', (body) => held.has(body))).toBe(false);
		expect(isServerChange('C', 'A', 'C', (body) => held.has(body))).toBe(false);
	});
});

describe('changeOverTyping', () => {
	// The server put back "quick" where "swift" was.
	const base = 'The swift fox. It ran.';
	const stored = 'The quick fox. It ran.';
	const apply = (live: string, change: { from: number; to: number; insert: string } | null) =>
		change && live.slice(0, change.from) + change.insert + live.slice(change.to);

	it('is the server change itself with no typing', () => {
		expect(apply(base, changeOverTyping(base, base, stored))).toBe(stored);
	});

	it('lands around typing after it', () => {
		const live = 'The swift fox. It ran away.';
		expect(apply(live, changeOverTyping(base, live, stored))).toBe('The quick fox. It ran away.');
	});

	it('lands around typing before it', () => {
		const live = 'Then: The swift fox. It ran.';
		expect(apply(live, changeOverTyping(base, live, stored))).toBe('Then: The quick fox. It ran.');
	});

	it('lands next to typing that leaves the characters beside it alone', () => {
		const before = 'The very swift fox. It ran.';
		expect(apply(before, changeOverTyping(base, before, stored))).toBe(
			'The very quick fox. It ran.'
		);
		const after = 'The swift and sly fox. It ran.';
		expect(apply(after, changeOverTyping(base, after, stored))).toBe(
			'The quick and sly fox. It ran.'
		);
	});

	it('gives up when the typing changes the words or a character beside them', () => {
		expect(changeOverTyping(base, 'The swiftest fox. It ran.', stored)).toBeNull();
		expect(changeOverTyping(base, 'The swoft fox. It ran.', stored)).toBeNull();
		expect(changeOverTyping(base, 'The aswift fox. It ran.', stored)).toBeNull();
		expect(changeOverTyping(base, 'Theswift fox. It ran.', stored)).toBeNull();
	});

	it('gives up on typing at the very point the server inserted at', () => {
		const removed = 'The fox. It ran.';
		expect(changeOverTyping(removed, 'The big fox. It ran.', 'The swift fox. It ran.')).toBeNull();
	});
});

describe('replyFailure (#2388)', () => {
	const at = { location: '/stories/s/review' };
	it('is null for a reply that was posted', () => {
		expect(replyFailure({ ...at, type: 'success', status: 200, data: { done: true } })).toBeNull();
		expect(replyFailure({ type: 'redirect', status: 303, location: '/' })).toBeNull();
	});

	it("shows the server's refusal", () => {
		expect(
			replyFailure({
				...at,
				type: 'failure',
				status: 400,
				data: { message: 'That comment is too long.' }
			})
		).toBe('That comment is too long.');
		expect(replyFailure({ ...at, type: 'failure', status: 400 })).toBe(REPLY_NOT_SENT);
	});

	it('says a reply with no answer may not have been sent', () => {
		expect(replyFailure({ type: 'error', error: { message: 'timeout', status: 500 } })).toBe(
			REPLY_NOT_SENT
		);
	});
});

describe('followUpWithDraft (#2389)', () => {
	const edits = [
		{ id: 'a', followsId: null, status: 'accepted' as const },
		{ id: 'b', followsId: 'a', status: 'pending' as const },
		{ id: 'c', followsId: 'a', status: 'rejected' as const }
	];

	it('finds wording typed on a follow-up still waiting on the edit', () => {
		const drafts = new Map([['b', { text: 'Kara herself', from: 'Kara' }]]);
		expect(followUpWithDraft('a', edits, drafts)).toBe(true);
	});

	it('ignores a box opened but not changed, a decided follow-up, and other edits', () => {
		expect(followUpWithDraft('a', edits, new Map([['b', { text: 'Kara', from: 'Kara' }]]))).toBe(
			false
		);
		expect(followUpWithDraft('a', edits, new Map([['c', { text: 'x', from: 'y' }]]))).toBe(false);
		expect(followUpWithDraft('b', edits, new Map([['b', { text: 'x', from: 'y' }]]))).toBe(false);
	});
});

describe('endsSelectionIn', () => {
	const inside = { id: 'inside' } as unknown as Node;
	const outside = { id: 'outside' } as unknown as Node;
	const card = { contains: (node: Node | null) => node === inside };

	it('is false with no selection or a collapsed one', () => {
		expect(endsSelectionIn(null, card)).toBe(false);
		expect(
			endsSelectionIn({ isCollapsed: true, anchorNode: inside, focusNode: inside }, card)
		).toBe(false);
	});

	it('is true when the selected text starts or ends inside the card', () => {
		expect(
			endsSelectionIn({ isCollapsed: false, anchorNode: inside, focusNode: inside }, card)
		).toBe(true);
		expect(
			endsSelectionIn({ isCollapsed: false, anchorNode: outside, focusNode: inside }, card)
		).toBe(true);
	});

	it('is false for a selection elsewhere on the page', () => {
		expect(
			endsSelectionIn({ isCollapsed: false, anchorNode: outside, focusNode: outside }, card)
		).toBe(false);
	});
});
