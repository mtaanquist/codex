// Pure mention detection, shared by the server-side index rebuild and the
// editor's live underlines so both agree on what counts as a mention.

import { foldQuotes } from './fold-quotes.ts';

export type MentionTarget = {
	id: string;
	type: 'character' | 'place' | 'lore_entry';
	// Name first, then aliases and keywords.
	names: string[];
};

export type MentionMatch = {
	targetType: MentionTarget['type'];
	targetId: string;
	position: number;
	length: number;
	text: string;
	// Present when the matched text belongs to more than one entity: the
	// full candidate set, attributed winner first.
	candidates?: { type: MentionTarget['type']; id: string }[];
};

// Context that settles shared names. Detection itself is context-free;
// these only decide which entity an ambiguous match is attributed to.
export type MentionContext = {
	// Entities declared in the story outrank the rest.
	storyMembers?: Set<string>;
	// The author's explicit per-story picks: matched text -> target id.
	pins?: Map<string, string>;
};

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// When a name belongs to several entities, attribution is deterministic: a
// pinned pick wins outright; otherwise entities declared in the story come
// first, then characters before places before lore, then the entity whose
// primary name (rather than an alias) matched, then the stable id order.
const TYPE_RANK: Record<MentionTarget['type'], number> = {
	character: 0,
	place: 1,
	lore_entry: 2
};

// 0 for the spelling as written, 1 for the same name with another style of
// apostrophe or quote, 2 when an alias matched.
function isPrimary(target: MentionTarget, text: string): number {
	const name = target.names[0]?.trim() ?? '';
	return name === text ? 0 : foldQuotes(name) === foldQuotes(text) ? 1 : 2;
}

// The pin for this spelling, or for the name in another quote style.
function pinnedFor(text: string, pins: MentionContext['pins']): string | undefined {
	if (!pins?.size) return undefined;
	const exact = pins.get(text);
	if (exact) return exact;
	const folded = foldQuotes(text);
	for (const [name, id] of pins) if (foldQuotes(name) === folded) return id;
	return undefined;
}

function attribute(
	candidates: { name: string; target: MentionTarget }[],
	text: string,
	context: MentionContext
): MentionTarget[] {
	const ordered = [...candidates].sort((a, b) => {
		const aMember = context.storyMembers?.has(a.target.id) ? 0 : 1;
		const bMember = context.storyMembers?.has(b.target.id) ? 0 : 1;
		if (aMember !== bMember) return aMember - bMember;
		// The spelling as written before a name that only matches in another quote style.
		const aWritten = a.target.names.some((name) => name.trim() === text) ? 0 : 1;
		const bWritten = b.target.names.some((name) => name.trim() === text) ? 0 : 1;
		if (aWritten !== bWritten) return aWritten - bWritten;
		if (TYPE_RANK[a.target.type] !== TYPE_RANK[b.target.type]) {
			return TYPE_RANK[a.target.type] - TYPE_RANK[b.target.type];
		}
		const aPrimary = isPrimary(a.target, text);
		const bPrimary = isPrimary(b.target, text);
		if (aPrimary !== bPrimary) return aPrimary - bPrimary;
		return a.target.id < b.target.id ? -1 : 1;
	});
	const pinned = pinnedFor(text, context.pins);
	if (pinned) {
		const index = ordered.findIndex((entry) => entry.target.id === pinned);
		if (index > 0) ordered.unshift(...ordered.splice(index, 1));
	}
	return ordered.map((entry) => entry.target);
}

type Candidate = { name: string; target: MentionTarget };

type Matcher = {
	pattern: RegExp;
	// Matched text, with quotes folded -> the distinct entities carrying it. One entity can carry
	// the same string as both name and alias; that is not an ambiguity.
	byName: Map<string, Candidate[]>;
};

// Building the alternation of every name is the expensive part, so it is
// done once per target list. The editor and the worker pass the same array on
// every call; a new array (an edited entity) builds a new matcher, so a
// target list is never changed in place once it has been scanned with.
const matchers = new WeakMap<MentionTarget[], Matcher | null>();

function compileMatcher(targets: MentionTarget[]): Matcher | null {
	const byName = new Map<string, Candidate[]>();
	for (const target of targets) {
		for (const raw of target.names) {
			const name = foldQuotes(raw.trim());
			if (name.length <= 1) continue;
			const entries = byName.get(name) ?? [];
			if (!entries.some((entry) => entry.target.id === target.id)) {
				entries.push({ name, target });
			}
			byName.set(name, entries);
		}
	}
	if (byName.size === 0) return null;
	// Longest first, so the alternation prefers the longer overlapping name.
	const names = [...byName.keys()].sort((a, b) => b.length - a.length);
	const pattern = new RegExp(
		`(?<![\\p{L}\\p{N}_])(${names.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}_])`,
		'gu'
	);
	return { pattern, byName };
}

function matcherFor(targets: MentionTarget[]): Matcher | null {
	let matcher = matchers.get(targets);
	if (matcher === undefined) {
		matcher = compileMatcher(targets);
		matchers.set(targets, matcher);
	}
	return matcher;
}

// Finds non-overlapping, word-bounded, case-sensitive occurrences, whatever style
// of apostrophe or quote the name or the text has. Longer
// names win where they overlap ("Alice Vane" beats "Alice" at the same spot).
// Single-character names are ignored. offset is added to every position, for
// a caller scanning a slice of a larger document.
export function detectMentions(
	body: string,
	targets: MentionTarget[],
	context: MentionContext = {},
	offset = 0
): MentionMatch[] {
	const matcher = matcherFor(targets);
	if (!matcher) return [];
	// The cached pattern is shared, so this call keeps its own cursor.
	const pattern = new RegExp(matcher.pattern);

	const folded = foldQuotes(body);
	const matches: MentionMatch[] = [];
	let match;
	while ((match = pattern.exec(folded)) !== null) {
		const candidates = matcher.byName.get(match[1]);
		if (!candidates) continue;
		const text = body.slice(match.index, match.index + match[1].length);
		const ordered = attribute(candidates, text, context);
		const winner = ordered[0];
		matches.push({
			targetType: winner.type,
			targetId: winner.id,
			position: match.index + offset,
			length: text.length,
			text,
			...(ordered.length > 1
				? { candidates: ordered.map((target) => ({ type: target.type, id: target.id })) }
				: {})
		});
	}
	return matches;
}

export function mentionSnippet(
	body: string,
	position: number,
	length: number,
	radius = 40
): string {
	const start = Math.max(0, position - radius);
	const end = Math.min(body.length, position + length + radius);
	let before = body.slice(start, position);
	let after = body.slice(position + length, end);
	// A word the cut goes through is dropped: half a name reads as another name. Not a long
	// run, which is a whole phrase in a language written without spaces.
	if (start > 0 && /\S/.test(body[start - 1])) before = before.replace(/^\S{1,30}(?=\s)/, '');
	if (end < body.length && /\S/.test(body[end])) after = after.replace(/(?<=\s)\S{1,30}$/, '');
	const prefix = start > 0 ? '...' : '';
	const suffix = end < body.length ? '...' : '';
	return `${prefix}${before}${body.slice(position, position + length)}${after}${suffix}`;
}

// The paragraph around a mention (and any its snippet reaches into), from a window of the scene text that holds its stored
// snippet. An edge of the window with no line break before it is a cut, so the word
// there is dropped. The snippet itself when the window does not hold it.
export function mentionPassage(window: string | null, snippet: string): string {
	const found = snippetText(snippet);
	const at = found ? (window ?? '').indexOf(found) : -1;
	const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();
	if (!window || at < 0) return tidy(snippet);
	const start = window.lastIndexOf('\n', at);
	const end = window.indexOf('\n', at + found.length - 1);
	let before = window.slice(start + 1, Math.max(at, start + 1));
	let after = window.slice(at + found.length, end < 0 ? undefined : end);
	if (start < 0) before = `...${before.replace(/^\S{1,30}(?=\s)/, '').trimStart()}`;
	if (end < 0) after = `${after.replace(/(?<=\s)\S{1,30}$/, '').trimEnd()}...`;
	return tidy(`${before}${found}${after}`);
}

// A stored snippet without the dots that mark where it was cut.
export function snippetText(snippet: string): string {
	return snippet.replace(/^\.\.\.|\.\.\.$/g, '');
}
