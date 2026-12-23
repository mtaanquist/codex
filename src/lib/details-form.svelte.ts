import type { SubmitFunction } from '$app/forms';
import { autosaveSubmit } from '#lib/autosave-form';
import { baseField, detailText, PAGE_SLUG, type FieldConflict } from '#lib/details-fields';
import { createSaveBases, type SaveBases } from '#lib/save-bases';

type TextField = HTMLInputElement | HTMLTextAreaElement;

// The page's side of details-fields: keeps each text field's fingerprints for
// one autosaving details form, and holds a conflict until the writer chooses.
// loaded: the fields as the page data has them, by the name they post under;
// slug: the item's slug in the page data.
// shortcut: a text box keeps showing the text it loaded after a save kept newer
// stored text (an edit there then conflicts); show the newer one if writers ask.
export class DetailsForm {
	conflicts = $state<FieldConflict[]>([]);
	#loaded: () => Record<string, string | null>;
	#slug: () => string;
	#bases: Record<string, SaveBases>;
	#seen: Record<string, string>;

	constructor(loaded: () => Record<string, string | null>, slug: () => string) {
		this.#slug = slug;
		this.#loaded = loaded;
		const texts = Object.entries(loaded()).map(([name, text]) => [name, detailText(text)] as const);
		this.#seen = Object.fromEntries(texts);
		this.#bases = Object.fromEntries(texts.map(([name, text]) => [name, createSaveBases(text)]));
	}

	// The form's onfocusin. A reload can put newer stored text into an untouched
	// field: an edit the writer starts now is built on that.
	seen = (event: { currentTarget: HTMLFormElement }) => {
		for (const [name, stored] of Object.entries(this.#loaded())) {
			const text = detailText(stored);
			const field = event.currentTarget.elements.namedItem(name) as TextField;
			const bases = this.#bases[name];
			if (text === this.#seen[name] || detailText(field.value) !== text || bases.unsettled())
				continue;
			this.#seen[name] = text;
			bases.reset(text);
		}
	};

	submit: SubmitFunction = (input) => {
		let queued = false;
		const after = autosaveSubmit({
			...input,
			cancel: () => {
				queued = true;
				input.cancel();
			}
		});
		if (queued) return;
		input.formData.set(PAGE_SLUG, this.#slug());
		const sent = Object.entries(this.#bases).map(([name, bases]) => {
			const { hash, baseHashes } = bases.begin(detailText(String(input.formData.get(name) ?? '')));
			input.formData.set(baseField(name), baseHashes.join(' '));
			return { bases, hash };
		});
		return async (opts) => {
			const { result } = opts;
			const saved = result.type === 'success' || result.type === 'redirect';
			for (const { bases, hash } of sent) {
				if (saved) bases.landed(hash);
				bases.answered(hash, result.type === 'error' ? 500 : 200);
			}
			if (saved) this.conflicts = [];
			else if (result.type === 'failure') this.conflicts = result.data?.conflicts ?? [];
			await (
				await after
			)?.(opts);
		};
	};

	keepMine(form: HTMLFormElement) {
		this.#settle(form);
	}

	useOther(form: HTMLFormElement) {
		for (const { name, stored } of this.conflicts) {
			(form.elements.namedItem(name) as TextField).value = stored;
		}
		this.#settle(form);
	}

	#settle(form: HTMLFormElement) {
		for (const { name, stored } of this.conflicts) this.#bases[name].reset(detailText(stored));
		this.conflicts = [];
		form.requestSubmit();
	}
}
