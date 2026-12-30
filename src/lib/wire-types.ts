// Wire types shared between server loaders and client components, defined
// client-side (the review-ui.ts pattern) so no component imports from
// #lib/server. The server modules that produce these shapes import the types
// from here.

import type { EntityKind } from '#lib/entity-snapshot';

// A note row in the sidebar list (notes.ts).
export type NoteListItem = {
	id: string;
	title: string | null;
	pinned: boolean;
	// Text once it has been through /api/notes.
	updatedAt: Date | string;
	// The start of the text, for the list line under the title.
	excerpt: string;
	// What the note belongs to; all null for one that belongs to no story.
	storyId: string | null;
	storyTitle: string | null;
	universeId: string | null;
	universeName: string | null;
	// The Notes page that opens it.
	href: string;
	origin: NoteOrigin | null;
};

export type NoteOriginKind = 'scene' | 'character' | 'place' | 'lore' | 'chat' | 'page';

// Where a note was made. href is null once that is gone, and for a chat or page.
export type NoteOrigin = {
	kind: NoteOriginKind;
	id: string | null;
	name: string;
	href: string | null;
};

// What the first save of a note made in the notes card carries, for the server
// to make the note from (see notes.ts).
export type NewNote = {
	storyId: string | null;
	universeId: string | null;
	origin: Pick<NoteOrigin, 'kind' | 'id' | 'name'>;
};

// A row of the notes card (/api/notes) and the heading it goes under: made on
// the open spot, in the open chat, in the story, in the universe, or elsewhere.
export type NoteCardItem = NoteListItem & {
	group: 'spot' | 'chat' | 'story' | 'universe' | 'other';
};

// A command-palette search hit (search.ts).
export type SearchResult = {
	type: 'universe' | 'story' | 'scene' | 'character' | 'place' | 'lore' | 'passage' | 'note';
	// A note's, which opens in the notes card, and an entry's.
	id?: string;
	label: string;
	sublabel: string | null;
	href: string;
	// The stories a character or place is added to.
	stories?: { id: string; title: string }[];
};

// A search-by-meaning hit (search-meaning.ts): a scene and its nearest passage.
export type MeaningResult = {
	sceneId: string;
	sceneTitle: string | null;
	storyTitle: string;
	passage: string;
	href: string;
};

// The editor's read-only entity quick card (plan-data.ts).
export type EntityCardData = {
	id: string;
	kind: EntityKind;
	name: string;
	categoryName: string | null;
	categoryColor: string | null;
	badgeColor: string | null;
	badgeAssetId: string | null;
	aliases: string[];
	summaryMd: string | null;
	bodyMd: string;
	details: { label: string; value: string }[];
	related: { id: string; name: string; kind: EntityKind; label: string }[];
};

// Find and replace across a chapter or a story (story-replace.ts).
type StoryFindMatch = {
	start: number;
	end: number;
	before: string;
	text: string;
	after: string;
};
export type StoryFindScene = {
	sceneId: string;
	title: string | null;
	chapterId: string | null;
	// Fingerprint of the stored text the matches were found in; the replace
	// leaves the scene alone when the text has changed since.
	baseHash: string;
	matches: StoryFindMatch[];
};
export type StoryFindResult = {
	scenes: StoryFindScene[];
	matchCount: number;
	// More matches than the preview lists; only the listed ones can be replaced.
	truncated: boolean;
};
export type StoryReplaceResult = {
	scenesChanged: number;
	replaced: number;
	// Scenes left alone: changed (or gone) since the search, or the replace
	// would make them longer than a scene can be saved.
	skipped: { sceneId: string; title: string | null; reason: 'changed' | 'too_long' }[];
};
