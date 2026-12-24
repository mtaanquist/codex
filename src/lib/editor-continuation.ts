import { Decoration, EditorView, keymap, WidgetType } from '@codemirror/view';
import { dismissActivity, resolveActivity, startActivity } from '#lib/activity.svelte';
import { apiErrorMessage } from '#lib/format';
import { Prec, StateEffect, StateField, type Extension } from '@codemirror/state';

// LLM continuation: on the request key the Assistant offers grey inline prose at the
// cursor; Tab accepts, Esc, typing or moving dismisses. Same look as the entity ghost
// text, different source. Requested on demand only, not on every pause, since the
// endpoint is metered, and buffered rather than streamed.

// How much preceding prose to send as the thing to continue.
const LOOKBEHIND = 4000;
// Cap the continuation so one request cannot run away on a slow endpoint.
const MAX_TOKENS = 220;

class GhostWidget extends WidgetType {
	constructor(readonly text: string) {
		super();
	}
	eq(other: GhostWidget) {
		return other.text === this.text;
	}
	toDOM() {
		const span = document.createElement('span');
		// Shares the entity ghost-text styling.
		span.className = 'cm-ghost-text';
		span.textContent = this.text;
		return span;
	}
}

type Suggestion = { text: string; from: number };

const setSuggestion = StateEffect.define<Suggestion | null>();

const suggestionField = StateField.define<Suggestion | null>({
	create: () => null,
	update(value, tr) {
		for (const effect of tr.effects) if (effect.is(setSuggestion)) return effect.value;
		// Any edit, or moving the caret off the anchor, makes a pending suggestion
		// stale.
		if (value) {
			if (tr.docChanged) return null;
			if (tr.selection && tr.state.selection.main.head !== value.from) return null;
		}
		return value;
	},
	provide: (field) =>
		EditorView.decorations.from(field, (value) =>
			value
				? Decoration.set([
						Decoration.widget({ widget: new GhostWidget(value.text), side: 1 }).range(value.from)
					])
				: Decoration.none
		)
});

// The Assistant continuation behaviour for one editor, scoped to a story. Lives
// behind the surfaces gate (the caller only adds it when the Assistant is on
// for the story), so the request key does nothing when the Assistant is off.
export function continuationExtensions(storyId: string): Extension {
	let pending: AbortController | null = null;

	const requestKey = keymap.of([
		{
			key: 'Mod-j',
			run: (view) => {
				const selection = view.state.selection.main;
				if (!selection.empty) return false;
				const head = selection.head;
				const before = view.state.sliceDoc(Math.max(0, head - LOOKBEHIND), head);
				if (!before.trim()) return false;
				pending?.abort();
				const controller = new AbortController();
				pending = controller;
				// Clear any showing suggestion while the next one is fetched.
				view.dispatch({ effects: setSuggestion.of(null) });
				const card = startActivity('Continuing your text');
				const failed = (detail: string) =>
					resolveActivity(card, {
						state: 'failed',
						label: 'The Assistant could not continue your text',
						detail
					});
				fetch('/api/assistant/continuation', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ storyId, textBefore: before, maxTokens: MAX_TOKENS }),
					signal: controller.signal
				})
					.then(async (response) => {
						if (!response.ok) {
							failed(await apiErrorMessage(response, 'Try again in a moment.'));
							return;
						}
						const data = (await response.json()) as { text?: string };
						const text = (data.text ?? '').replace(/\s+$/, '');
						if (!text) return failed('The Assistant returned nothing to use.');
						dismissActivity(card);
						// Only show it if the caret is still where the request was made.
						if (view.state.selection.main.head === head && !view.state.field(suggestionField)) {
							view.dispatch({ effects: setSuggestion.of({ text, from: head }) });
						}
					})
					.catch(() => {
						if (controller.signal.aborted) dismissActivity(card);
						else failed('Try again in a moment.');
					})
					.finally(() => {
						if (pending === controller) pending = null;
					});
				return true;
			}
		}
	]);

	const acceptKey = keymap.of([
		{
			key: 'Tab',
			run: (view) => {
				const suggestion = view.state.field(suggestionField);
				if (!suggestion) return false;
				view.dispatch({
					changes: { from: suggestion.from, insert: suggestion.text },
					selection: { anchor: suggestion.from + suggestion.text.length },
					effects: setSuggestion.of(null)
				});
				return true;
			}
		}
	]);

	const dismissKey = keymap.of([
		{
			key: 'Escape',
			run: (view) => {
				if (!view.state.field(suggestionField)) return false;
				pending?.abort();
				view.dispatch({ effects: setSuggestion.of(null) });
				return true;
			}
		}
	]);

	return [suggestionField, Prec.high(acceptKey), Prec.high(requestKey), Prec.high(dismissKey)];
}
