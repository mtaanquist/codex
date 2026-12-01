// The fields a settings form with a Save button posts: only the ones the
// writer edited since the form last loaded or saved, plus the hidden fields it
// always sends (the connection it was shown with). Its server writes only what
// is posted, so a field the writer did not touch keeps whatever is stored,
// even when another tab changed it meanwhile. The account Assistant forms use
// it.

// The field names an edit of a control stands for: the names in its
// data-edits (one name, or a JSON array of names when a name may hold a
// space, as a model id can), or else its own name. Each box of a price pair
// names both, so a pair is always posted whole.
export function editedNames(control: { name?: string; dataset?: DOMStringMap }): string[] {
	const edits = control.dataset?.edits;
	if (!edits) return control.name ? [control.name] : [];
	if (!edits.startsWith('[')) return [edits];
	try {
		const names: unknown = JSON.parse(edits);
		if (Array.isArray(names)) return names.filter((name) => typeof name === 'string' && name);
	} catch {
		// Not a list: no names.
	}
	return [];
}

// Leaves in `data` only the edited fields and the ones always sent. An edited
// checkbox left unchecked posts an empty value (an unchecked box is otherwise
// left out of the post, which would read as not edited).
export function keepEdited(
	data: FormData,
	edited: ReadonlySet<string>,
	always: readonly string[],
	unchecked: readonly string[] = []
): void {
	for (const name of new Set(data.keys())) {
		if (!edited.has(name) && !always.includes(name)) data.delete(name);
	}
	for (const name of unchecked) if (edited.has(name) && !data.has(name)) data.set(name, '');
}
