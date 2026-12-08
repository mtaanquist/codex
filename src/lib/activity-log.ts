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
