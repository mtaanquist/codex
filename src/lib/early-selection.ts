// Hydration resets server-rendered field values (Svelte drops an input's value
// attribute, or a textarea's text, and puts the value back), which collapses a
// selection made before the client took over: typing over a selected name then
// added to it ("VeyraMaren", #2720). Call this as hydration starts; the returned
// function, called once it is done, puts the focused field's selection back.
export function keepEarlySelection(): () => void {
	const el = document.activeElement;
	if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return () => {};
	const { value, selectionStart: start, selectionEnd: end, selectionDirection } = el;
	if (start === null || end === null) return () => {};
	// shortcut: relies on Svelte queueing remove_input_defaults as a microtask
	// before this one; re-check (e2e/early-typing.spec.ts) when upgrading Svelte.
	return () =>
		queueMicrotask(() => {
			if (document.activeElement !== el || el.value !== value) return;
			// Leave an untouched selection alone so an IME composition is not cut short.
			if (el.selectionStart === start && el.selectionEnd === end) return;
			el.setSelectionRange(start, end, selectionDirection ?? undefined);
		});
}
