// The account activity log (#2225): one row per item the writer changed on a
// day, with the change in its word count. Built from version history, so it
// covers what Codex keeps a history of: scenes, chapters, notes, characters,
// places and lore entries.

export type ActivityKind = 'scene' | 'chapter' | 'note' | 'character' | 'place' | 'lore_entry';

export const ACTIVITY_DAYS = 30;
export const ACTIVITY_PAGE_SIZE = 50;

export const ACTIVITY_KIND_LABELS: Record<ActivityKind, string> = {
	scene: 'Scene',
	chapter: 'Chapter',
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

export type ItemDayChange = ItemDay & { change: number };

/**
 * Each item-day's change in words: its end-of-day count minus its count at
 * the end of the item's previous day with a save, or its count from before
 * the window (`baseline`), or zero for an item first saved in the window.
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
		const before = previous.get(k) ?? baseline.get(k) ?? 0;
		out.push({ ...row, change: row.words - before });
		previous.set(k, row.words);
	}
	return out.sort(
		(a, b) =>
			b.day.localeCompare(a.day) ||
			Math.abs(b.change) - Math.abs(a.change) ||
			key(a).localeCompare(key(b))
	);
}
