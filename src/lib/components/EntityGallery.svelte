<script lang="ts" module>
	export type GalleryImage = { id: string; caption: string; descriptionMd: string };
</script>

<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { resolve } from '$app/paths';
	import { del, put, upload } from '#lib/api';
	import { createAutosave, UnretryableSaveError, type SaveStatus } from '#lib/autosave';
	import { createGalleryTextSave } from '#lib/gallery-text-save';
	import { GALLERY_IMAGE_BYTES, shrinkImage } from '#lib/image-shrink';
	import { askConfirm } from '#lib/confirm.svelte';
	import { modal } from '#lib/modal';
	import Icon from './Icon.svelte';
	import FormStatus from './FormStatus.svelte';

	// An entity's gallery: reference images with a caption and an optional
	// longer description each. Uploads, order and removal post straight to the
	// gallery endpoint; captions and descriptions go through the shared
	// autosave queue, like the rest of the entry. The list comes with the
	// page; this component owns it from then on.
	let {
		entityId,
		initial,
		onStatus
	}: {
		entityId: string;
		initial: GalleryImage[];
		onStatus?: (status: SaveStatus) => void;
	} = $props();

	type Image = GalleryImage;

	// Matches MAX_GALLERY_IMAGES and the text limits in the server module.
	const MAX_IMAGES = 50;
	const MAX_CAPTION = 200;
	const MAX_DESCRIPTION = 4000;

	// Copied once: the editor is keyed on the entry, and later page loads must
	// not undo an order or caption being saved.
	// svelte-ignore state_referenced_locally
	let images = $state<Image[]>(
		initial.map(({ id, caption, descriptionMd }) => ({ id, caption, descriptionMd }))
	);
	let uploading = $state(false);
	let removing = $state(false);
	// A new order is being saved; moving again waits, so two orders cannot race.
	let reordering = $state(false);
	// Any change to the list waits for the one in flight, so a move cannot send
	// an order that misses an upload, or restore an image that was removed.
	const busy = $derived(uploading || reordering || removing);
	let announcement = $state('');
	let list = $state<HTMLUListElement>();
	// A refused upload, move or removal, and a caption or description save
	// that failed, are kept apart: a list change must not hide a save that is
	// still failing. Both show when both apply.
	let actionError = $state<string | null>(null);
	let saveError = $state<string | null>(null);
	const error = $derived([actionError, saveError].filter(Boolean).join(' ') || null);
	let addButton = $state<HTMLButtonElement>();
	let viewing = $state<Image | null>(null);
	let fileInput = $state<HTMLInputElement>();

	const base = $derived(`/api/entities/${entityId}/gallery`);

	const texts = createGalleryTextSave({
		url: (id) => `${base}/${id}`,
		current: (id) => images.find((image) => image.id === id)
	});
	let saveProblem = '';
	// The entry's editor asks about its unsaved text before leaving.
	export const autosave = createAutosave({
		debounceMs: 800,
		onStatus: (status) => {
			onStatus?.(status);
			if (status === 'error') saveError = saveProblem;
			else if (status === 'saved') saveError = null;
		},
		save: async (opts) => {
			try {
				await texts.save(opts);
			} catch (err) {
				saveProblem =
					err instanceof UnretryableSaveError
						? 'Your change to a caption or description could not be saved. Edit it again to retry, or reload the page.'
						: 'Your change to a caption or description is not saved yet. Keep this page open; it is tried again shortly.';
				throw err;
			}
		}
	});

	function edit(image: Image) {
		texts.mark(image.id);
		autosave.schedule();
	}

	onMount(() => () => void autosave.teardown());

	async function addImages(event: Event) {
		const input = event.target as HTMLInputElement;
		const files = [...(input.files ?? [])];
		input.value = '';
		if (files.length === 0) return;
		actionError = null;
		uploading = true;
		try {
			for (const file of files) {
				const data = new FormData();
				data.set('file', await shrinkImage(file, GALLERY_IMAGE_BYTES));
				const result = await upload<{ id: string }>(
					base,
					data,
					'Could not upload the image. Try again.'
				);
				if (!result.ok) {
					actionError = result.message;
					break;
				}
				images.push({ id: result.id, caption: '', descriptionMd: '' });
			}
		} finally {
			uploading = false;
		}
	}

	async function move(index: number, by: -1 | 1) {
		if (busy) return;
		const next = [...images];
		const [moved] = next.splice(index, 1);
		next.splice(index + by, 0, moved);
		const previous = images;
		const name = label(moved, index);
		images = next;
		actionError = null;
		announcement = '';
		reordering = true;
		try {
			const result = await put(
				base,
				{ ids: next.map((image) => image.id) },
				'Could not change the order. Try again.'
			);
			if (result.ok) {
				announcement = `${name} moved to place ${index + by + 1} of ${next.length}.`;
			} else {
				images = previous;
				actionError = result.message;
			}
		} finally {
			reordering = false;
		}
		// Keep focus on the image that moved (the buttons were disabled while the
		// order saved), on the other move button when this one is now at the end.
		await tick();
		const buttons = list?.querySelectorAll<HTMLButtonElement>(`[data-move="${moved.id}"]`);
		const same = buttons?.[by === -1 ? 0 : 1];
		(same && !same.disabled ? same : buttons?.[by === -1 ? 1 : 0])?.focus();
	}

	async function remove(image: Image) {
		const ok = await askConfirm({
			title: 'Remove this image?',
			body: 'It is taken out of the gallery, with its caption and description.',
			confirmLabel: 'Remove image',
			danger: true
		});
		if (!ok) return;
		actionError = null;
		announcement = '';
		removing = true;
		const index = images.findIndex((other) => other.id === image.id);
		const name = label(image, index);
		let removed = false;
		try {
			const result = await del(`${base}/${image.id}`, 'Could not remove the image. Try again.');
			if (result.ok) removed = true;
			else actionError = result.message;
		} finally {
			removing = false;
			// Refused or thrown: the button was disabled while the removal ran, so
			// it gets focus back once it is enabled again.
			if (!removed) {
				void tick().then(() =>
					list?.querySelector<HTMLButtonElement>(`[data-remove="${image.id}"]`)?.focus()
				);
			}
		}
		if (!removed) return;
		texts.forget(image.id);
		images = images.filter((other) => other.id !== image.id);
		// A failed save of this image's caption has nothing left to retry.
		if (!texts.waiting()) {
			autosave.discard();
			saveError = null;
		}
		announcement = `${name} removed. ${images.length} ${images.length === 1 ? 'image' : 'images'} left.`;
		// Focus goes to the Remove button of the image that took its place, or
		// the one before it, or the add button when the gallery is now empty.
		await tick();
		const buttons = list?.querySelectorAll<HTMLButtonElement>('[data-remove]');
		(buttons?.[Math.min(index, buttons.length - 1)] ?? addButton)?.focus();
	}

	const src = (image: Image) => resolve('/assets/[id=uuid]', { id: image.id });
	const label = (image: Image, index: number) => image.caption || `Image ${index + 1}`;
</script>

<svelte:window onpagehide={autosave.flushOnPageHide} onbeforeunload={autosave.warnBeforeUnload} />

<div class="section-label">Gallery</div>
<p class="field-hint">
	Add pictures of this entry, such as a reference sheet or an item they carry. Give each one a
	caption, and a description of what it shows: the Assistant reads these when it cannot see the
	picture.
</p>

{#if images.length > 0}
	<ul class="gallery" bind:this={list}>
		{#each images as image, index (image.id)}
			<li class="gallery-item">
				<button
					type="button"
					class="gallery-thumb"
					aria-label="View {label(image, index)} full size"
					onclick={() => (viewing = image)}
				>
					<img src={src(image)} alt={image.caption} loading="lazy" />
				</button>
				<div class="gallery-fields">
					<input
						class="input"
						type="text"
						maxlength={MAX_CAPTION}
						placeholder="Caption"
						aria-label="Caption for image {index + 1}"
						bind:value={image.caption}
						oninput={() => edit(image)}
						onblur={autosave.flushSoon}
					/>
					<textarea
						class="textarea"
						rows="3"
						maxlength={MAX_DESCRIPTION}
						placeholder="What the picture shows (optional)"
						aria-label="Description for image {index + 1}"
						bind:value={image.descriptionMd}
						oninput={() => edit(image)}
						onblur={autosave.flushSoon}></textarea>
					<div class="gallery-actions">
						<button
							type="button"
							class="btn btn-ghost btn-sm"
							data-move={image.id}
							aria-label="Move earlier: {label(image, index)}"
							disabled={index === 0 || busy}
							onclick={() => move(index, -1)}
						>
							Move earlier
						</button>
						<button
							type="button"
							class="btn btn-ghost btn-sm"
							data-move={image.id}
							aria-label="Move later: {label(image, index)}"
							disabled={index === images.length - 1 || busy}
							onclick={() => move(index, 1)}
						>
							Move later
						</button>
						<button
							type="button"
							class="btn btn-ghost btn-sm danger"
							data-remove={image.id}
							aria-label="Remove {label(image, index)}"
							disabled={busy}
							onclick={() => remove(image)}
						>
							Remove
						</button>
					</div>
				</div>
			</li>
		{/each}
	</ul>
{/if}

<FormStatus {error} live />
<p class="visually-hidden" role="status">{announcement}</p>

{#if images.length < MAX_IMAGES}
	<input
		bind:this={fileInput}
		class="visually-hidden"
		type="file"
		accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
		multiple
		tabindex="-1"
		aria-hidden="true"
		onchange={addImages}
	/>
	<button
		bind:this={addButton}
		type="button"
		class="chip dashed"
		disabled={busy}
		aria-busy={uploading}
		onclick={() => fileInput?.click()}
	>
		{uploading ? 'Uploading...' : '+ Add images'}
	</button>
{:else}
	<p class="field-hint">The gallery is full. Remove an image to add another.</p>
{/if}

{#if viewing}
	{@const shown = viewing}
	<div
		class="modal-backdrop"
		role="presentation"
		onclick={(event) => {
			if (event.target === event.currentTarget) viewing = null;
		}}
	>
		<div
			class="modal-panel modal-lg"
			role="dialog"
			aria-modal="true"
			aria-labelledby="gallery-view-title"
			use:modal={{ close: () => (viewing = null) }}
		>
			<div class="modal-head">
				<div class="modal-head-main">
					<h2 class="modal-title" id="gallery-view-title">
						{shown.caption || 'Image'}
					</h2>
				</div>
				<button
					class="icon-btn sm"
					type="button"
					aria-label="Close"
					onclick={() => (viewing = null)}
				>
					<Icon name="close" size={14} />
				</button>
			</div>
			<div class="modal-body">
				<img class="gallery-full" src={src(shown)} alt={shown.caption} />
				{#if shown.descriptionMd}
					<p class="gallery-description">{shown.descriptionMd}</p>
				{/if}
			</div>
		</div>
	</div>
{/if}

<style>
	.gallery {
		list-style: none;
		margin: 0 0 10px;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.gallery-item {
		display: grid;
		grid-template-columns: 96px 1fr;
		gap: 12px;
		align-items: start;
	}
	.gallery-thumb {
		width: 96px;
		height: 96px;
		padding: 0;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		background: var(--bg-inset);
		overflow: hidden;
		cursor: zoom-in;
	}
	.gallery-thumb img {
		width: 100%;
		height: 100%;
		object-fit: cover;
		display: block;
	}
	.gallery-fields {
		display: flex;
		flex-direction: column;
		gap: 6px;
		min-width: 0;
	}
	.gallery-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
	}
	.gallery-full {
		display: block;
		max-width: 100%;
		max-height: 70vh;
		margin: 0 auto;
		object-fit: contain;
	}
	.gallery-description {
		white-space: pre-wrap;
		margin: 12px 0 0;
	}
</style>
