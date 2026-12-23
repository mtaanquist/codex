// The longest title a quick note takes from its first line.
export const MAX_QUICK_NOTE_TITLE = 120;

// The first line names the note; the rest is its body. A first line too long for
// a title is cut there, so the body then holds the whole text.
export function splitQuickNote(draft: string): { title: string; bodyMd: string } {
	const [first, ...rest] = draft.split('\n');
	const line = first.trim();
	const title = line.slice(0, MAX_QUICK_NOTE_TITLE);
	const bodyMd = line.length > title.length ? draft.trim() : rest.join('\n').trim();
	return { title, bodyMd: bodyMd || title };
}
