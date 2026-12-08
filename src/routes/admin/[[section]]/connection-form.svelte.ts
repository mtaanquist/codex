import type { SubmitFunction } from '$app/forms';
import type { LeaveState } from '#lib/saved-form.svelte';

// The admin forms for a connection (backup storage, asset storage, email
// relay): Save stores the form, and the test button tries what the form holds,
// saved or not. Neither clears what was typed, and while the form holds
// changes not saved it says so, and leaving the page asks first (#2301).
export function connectionForm() {
	let dirty = $state(false);
	let saving = $state(false);
	let lost = $state(false);
	let posting = false;
	// Counts edits, so a save knows whether more were made while it was on its way.
	let edits = 0;
	// The last post was a test, which saves nothing.
	let press = $state(false);
	return {
		get dirty() {
			return dirty;
		},
		// What to say when the last post got no answer.
		get lost(): string | null {
			if (!lost) return null;
			return press
				? 'The test got no answer from the server. Your changes are still in the form. Try again.'
				: 'The server did not answer, so this may not have been saved. Your changes are still in the form. Try again.';
		},
		leaveState(): LeaveState {
			return { unsaved: dirty, saving };
		},
		// A field that is not a setting (the test email's address) is marked
		// data-not-saved and does not count.
		oninput(event: Event) {
			if (event.target instanceof HTMLElement && event.target.hasAttribute('data-not-saved'))
				return;
			dirty = true;
			edits += 1;
		},
		submit: (({ submitter, cancel }) => {
			// One post at a time.
			if (posting) {
				cancel();
				return;
			}
			posting = true;
			press = submitter?.hasAttribute('formaction') === true;
			lost = false;
			if (!press) saving = true;
			const sent = edits;
			return async ({ result, update, formElement }) => {
				try {
					// An error page would replace the form and everything typed in it.
					if (result.type === 'error') {
						lost = true;
						return;
					}
					// Edits made while the save was on its way are still unsaved.
					if (result.type === 'success' && !press && edits === sent) {
						dirty = false;
						// The secret is stored now; its box goes back to "leave blank".
						for (const box of formElement.querySelectorAll<HTMLInputElement>(
							'input[type="password"]'
						)) {
							box.value = '';
						}
					}
					await update({ reset: false });
				} finally {
					saving = false;
					posting = false;
				}
			};
		}) satisfies SubmitFunction
	};
}

export type ConnectionForm = ReturnType<typeof connectionForm>;
