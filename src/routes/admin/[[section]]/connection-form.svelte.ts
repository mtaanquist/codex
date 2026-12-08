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
	return {
		get dirty() {
			return dirty;
		},
		// The last post got no answer, so it may not have landed.
		get lost() {
			return lost;
		},
		leaveState(): LeaveState {
			return { unsaved: dirty, saving };
		},
		oninput() {
			dirty = true;
		},
		submit: (({ submitter }) => {
			const press = submitter?.hasAttribute('formaction') === true;
			lost = false;
			if (!press) saving = true;
			return async ({ result, update, formElement }) => {
				try {
					// An error page would replace the form and everything typed in it.
					if (result.type === 'error') {
						lost = true;
						return;
					}
					if (result.type === 'success' && !press) {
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
				}
			};
		}) satisfies SubmitFunction
	};
}

export type ConnectionForm = ReturnType<typeof connectionForm>;
