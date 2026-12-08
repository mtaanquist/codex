// Book series on the page: grouping a universe's stories by series in reading
// order, and the "Book N of <Series>" line.

export type SeriesRef = { id: string; title: string };

export type SeriesGroup<S> = { series: SeriesRef; stories: (S & { number: number })[] };

/**
 * Splits stories into one group per series, in the order the series are given,
 * then the stories in none. Stories must already be in reading order; each one
 * in a series gets its reading number, its rank among the stories passed in.
 * Series with no stories here are left out.
 */
export function groupBySeries<S extends { seriesId: string | null }>(
	seriesList: SeriesRef[],
	stories: S[]
): { groups: SeriesGroup<S>[]; loose: S[] } {
	const known = new Set(seriesList.map((s) => s.id));
	const loose = stories.filter((story) => !story.seriesId || !known.has(story.seriesId));
	const groups = seriesList
		.map((s) => ({
			series: { id: s.id, title: s.title },
			stories: stories
				.filter((story) => story.seriesId === s.id)
				.map((story, index) => ({ ...story, number: index + 1 }))
		}))
		.filter((group) => group.stories.length > 0);
	return { groups, loose };
}

export function bookLabel(number: number, seriesTitle: string): string {
	return `Book ${number} of ${seriesTitle}`;
}

/** The series' story ids with the one at `index` moved one place up or down. */
export function movedOrder(ids: string[], index: number, direction: -1 | 1): string[] {
	const to = index + direction;
	if (index < 0 || index >= ids.length || to < 0 || to >= ids.length) return ids;
	const next = [...ids];
	[next[index], next[to]] = [next[to], next[index]];
	return next;
}
