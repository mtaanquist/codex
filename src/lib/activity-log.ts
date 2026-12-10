// The account activity log (#2225): one row per item the writer changed on a
// day, with the change in its word count. Built from version history, so it
// covers what Codex keeps a history of: scenes, notes, characters, places
// and lore entries.

export type ActivityKind = 'scene' | 'note' | 'character' | 'place' | 'lore_entry';

export const ACTIVITY_DAYS = 30;
export const ACTIVITY_PAGE_SIZE = 50;

export const ACTIVITY_KIND_LABELS: Record<ActivityKind, string> = {
	scene: 'Scene',
	note: 'Note',
	character: 'Character',
	place: 'Place',
	lore_entry: 'Lore'
};

// An item's last saved word count on one day.
export type ItemDay = {
	kind: ActivityKind;
	id: string;
	day: string;
	words: number;
};

// `change` is null on an item's first save on record: with nothing earlier to
// compare with (an imported scene, or one saved before version history), its
// whole text would count as written that day.
export type ItemDayChange = ItemDay & { change: number | null };

/**
 * Each item-day's change in words: its end-of-day count minus its count at
 * the end of the item's previous day with a save, or its count from before
 * the window (`baseline`), or null for the first save on record.
 * Newest day first; within a day, the larger change first.
 */
export function itemDayChanges(
	rows: readonly ItemDay[],
	baseline: ReadonlyMap<string, number>
): ItemDayChange[] {
	const key = (row: { kind: string; id: string }) => `${row.kind}:${row.id}`;
	const sorted = [...rows].sort((a, b) =>
		key(a) === key(b) ? a.day.localeCompare(b.day) : key(a).localeCompare(key(b))
	);
	const previous = new Map<string, number>();
	const out: ItemDayChange[] = [];
	for (const row of sorted) {
		const k = key(row);
		const before = previous.get(k) ?? baseline.get(k);
		out.push({ ...row, change: before === undefined ? null : row.words - before });
		previous.set(k, row.words);
	}
	return out.sort(
		(a, b) =>
			b.day.localeCompare(a.day) ||
			Math.abs(b.change ?? b.words) - Math.abs(a.change ?? a.words) ||
			key(a).localeCompare(key(b))
	);
}

// The events in the same log (#2227): a change to the writer's work made by
// someone else, accepted or confirmed by the writer (an Assistant edit, a
// connected app's draft, a reviewer's suggestion), and every delete, rename
// and move of an item, whoever made it. Codex has no co-editors, so the
// writer, the Assistant, connected apps and reviewers are every source.
// Events hold no prose: the item, its titles at the time, and who did it.

export const ACTIVITY_EVENT_DAYS = 90;

export const ACTIVITY_ACTORS = ['writer', 'assistant', 'app', 'reviewer'] as const;
export type ActivityActor = (typeof ACTIVITY_ACTORS)[number];

export const ACTIVITY_ACTIONS = [
	'edited',
	'drafted',
	'created',
	'split',
	'trashed',
	'restored',
	'deleted',
	'destroyed',
	'merged',
	'renamed',
	'moved'
] as const;
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number];

export const ACTIVITY_ITEM_KINDS = [
	'scene',
	'chapter',
	'character',
	'place',
	'lore_entry',
	'note',
	'story',
	'universe',
	'series'
] as const;
export type ActivityItemKind = (typeof ACTIVITY_ITEM_KINDS)[number];

export const ACTIVITY_ITEM_LABELS: Record<ActivityItemKind, string> = {
	...ACTIVITY_KIND_LABELS,
	chapter: 'Chapter',
	story: 'Story',
	universe: 'Universe',
	series: 'Series'
};

// The destination of a story taken out of its series.
export const OUT_OF_SERIES = 'out of its series';

// Who made a change, as the log names them mid-sentence. The app's and the
// reviewer's names are the ones they had at the time.
export function actorLabel(actor: ActivityActor, name: string | null): string {
	if (actor === 'writer') return 'you';
	if (actor === 'assistant') return 'the Assistant';
	if (actor === 'app') return name || 'a connected app';
	return name ? `${name} (reviewer)` : 'a reviewer';
}

export type ActivityEventText = {
	action: ActivityAction;
	actor: ActivityActor;
	actorName: string | null;
	previousTitle: string | null;
	destination: string | null;
	// Accepted edits shown as one row.
	count?: number;
};

// What happened to the item, as a sentence that follows its name.
export function eventSentence(event: ActivityEventText): string {
	const by = actorLabel(event.actor, event.actorName);
	switch (event.action) {
		case 'edited':
			return event.count && event.count > 1
				? `Changed by ${by} ${event.count} times. You accepted the changes.`
				: `Changed by ${by}. You accepted the change.`;
		case 'drafted':
			return `Drafted by ${by}. You kept the draft.`;
		case 'created':
			return `Suggested by ${by}. You added it.`;
		case 'split':
			return `Split where ${by} proposed. You confirmed it.`;
		case 'trashed':
			return `Moved to the trash by ${by}.`;
		case 'deleted':
			return `Deleted by ${by}.`;
		case 'restored':
			return `Restored from the trash by ${by}.`;
		case 'destroyed':
			return `Deleted for good by ${by}.`;
		case 'merged':
			return event.destination
				? `Merged by ${by} into "${event.destination}".`
				: `Merged by ${by} into an earlier scene with no title.`;
		case 'renamed':
			return event.previousTitle
				? `Renamed by ${by}, from "${event.previousTitle}".`
				: `Renamed by ${by}.`;
		case 'moved':
			if (event.destination === OUT_OF_SERIES) return `Moved by ${by}, ${OUT_OF_SERIES}.`;
			return event.destination ? `Moved by ${by}, to ${event.destination}.` : `Moved by ${by}.`;
	}
}
