<script lang="ts" module>
	// reload: the server refused, as when the scene changed again since the
	// comparison loaded, so the dialog shows the latest text.
	export type Refusal = { message: string; reload?: boolean };
</script>

<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { formatDateTime } from '#lib/format';
	import { modal } from '#lib/modal';
	import DiffView from './DiffView.svelte';
	import Icon from './Icon.svelte';

	// A scene's conflict copy next to the scene's text now (see refused-edits):
	// what happened in plain words, both versions side by side with what only
	// one has marked, and a choice of which to keep. The other stays in History.
	let {
		id,
		onKeepCopy,
		onKeepScene,
		onClose,
		beforeLoad
	}: {
		id: string;
		// Each resolves to why the choice was not made, or null once it is.
		// current: the scene's text the copy was compared with, so a scene changed
		// since is not overwritten.
		onKeepCopy: (copy: {
			id: string;
			sceneId: string;
			current: { title: string | null; bodyMd: string };
		}) => Promise<Refusal | null>;
		onKeepScene: (copy: { id: string; sceneId: string }) => Promise<Refusal | null>;
		onClose: () => void;
		beforeLoad: () => Promise<unknown>;
	} = $props();

	type Copy = {
		id: string;
		sceneId: string;
		createdAt: string;
		title: string | null;
		bodyMd: string;
		// From before the scene was merged or split: only copied from.
		partial?: boolean;
		current: { title: string | null; bodyMd: string };
	};
	let copy = $state<Copy | null>(null);
	let note = $state<string | null>(null);
	let busy = $state(false);

	async function load() {
		try {
			const response = await fetch(`/api/refused-edits/${id}`);
			if (response.ok) copy = (await response.json()) as Copy;
			// A refused choice's own reason stays over a failed reload's.
			else note ??= 'This version is no longer kept, or its scene is in the trash.';
		} catch {
			note ??= 'Could not load the two versions. Check your connection and try again.';
		}
	}
	// This tab's own typing lands first, so the comparison is with what is stored.
	onMount(async () => {
		await beforeLoad();
		await load();
	});

	// null: the copy left the title as it was.
	const copyTitle = $derived(copy && copy.title !== null ? copy.title : copy?.current.title);
	const titlesDiffer = $derived(copy !== null && (copyTitle ?? '') !== (copy.current.title ?? ''));

	async function choose(choice: () => Promise<Refusal | null>) {
		busy = true;
		note = null;
		try {
			const refusal = await choice();
			note = refusal?.message ?? null;
			if (refusal?.reload) await load();
		} finally {
			busy = false;
		}
	}
	let copied = $state(false);
	let copiedTimer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => () => clearTimeout(copiedTimer));
	async function copyText() {
		try {
			await navigator.clipboard.writeText(copy!.bodyMd);
			copied = true;
			clearTimeout(copiedTimer);
			copiedTimer = setTimeout(() => (copied = false), 3000);
		} catch {
			note = 'Could not copy. Select the text in the conflict copy and copy it instead.';
		}
	}
	function close() {
		if (!busy) onClose();
	}
</script>

<div
	class="modal-backdrop"
	role="presentation"
	data-over-menus
	onclick={(event) => {
		if (event.target === event.currentTarget) close();
	}}
>
	<div
		class="modal-panel cc-panel"
		role="dialog"
		aria-modal="true"
		aria-labelledby="conflict-copy-title"
		aria-describedby="conflict-copy-what"
		use:modal={{ close }}
	>
		<div class="modal-head">
			<div class="modal-head-main">
				<h2 class="modal-title" id="conflict-copy-title">
					This scene has two versions{copy?.current.title ? `: ${copy.current.title}` : ''}
				</h2>
			</div>
			<button class="icon-btn sm" type="button" aria-label="Close" onclick={close}>
				<Icon name="close" size={14} />
			</button>
		</div>
		<div class="modal-body">
			<div id="conflict-copy-what">
				{#if copy?.partial}
					<p>
						This copy was kept when the scene was changed in two places. It was written on a text
						from before the scene was merged with another scene or split in two, or on one much
						older than the scene's recent changes, so it may not hold the whole scene as it is now.
						Keeping it would replace the whole scene, so Codex does not offer that.
					</p>
					<p>
						Compare them below, and copy what you need from the conflict copy into the scene. When
						you are done, choose "I'm done with this copy". It then stays in the scene's History for
						up to 90 days.
					</p>
				{:else}
					<p>
						This scene was changed in two places: on another device or in another tab, and here (or
						while you were offline). Codex could not put both into the scene, so it kept both
						versions.
					</p>
					<p>
						Compare them below: the parts only one version has are marked. You can select and copy
						text from either side. Then choose the version to keep. The other one stays in the
						scene's History for up to 90 days, so you can go back to it.
					</p>
				{/if}
			</div>
			{#if note}
				<p class="form-error" role="alert">{note}</p>
			{/if}
			{#if copy}
				<div class="cc-columns">
					<section class="cc-column" aria-labelledby="cc-scene-head">
						<div class="cc-head">
							<h3 id="cc-scene-head">In the scene now</h3>
							{#if !copy.partial}
								<button
									class="btn btn-sm btn-secondary"
									type="button"
									disabled={busy}
									onclick={() => choose(() => onKeepScene(copy!))}
								>
									Keep the scene's version
								</button>
							{/if}
						</div>
						{#if titlesDiffer}
							<p class="cc-title">Title: {copy.current.title || 'none'}</p>
						{/if}
						<!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling column is
						     focused so the keyboard can scroll it) -->
						<div class="cc-text" tabindex="0" role="region" aria-label="The scene's text">
							<DiffView
								class="prose-historical"
								from={copy.current.bodyMd}
								to={copy.bodyMd}
								side="from"
							/>
						</div>
					</section>
					<section class="cc-column" aria-labelledby="cc-copy-head">
						<div class="cc-head">
							<h3 id="cc-copy-head">
								Conflict copy, {formatDateTime(copy.createdAt, page.data.timeZone)}
							</h3>
							{#if copy.partial}
								<button class="btn btn-sm btn-secondary" type="button" onclick={copyText}>
									{copied ? 'Copied' : 'Copy its text'}
								</button>
								<span class="visually-hidden" role="status">{copied ? 'Copied' : ''}</span>
							{:else}
								<button
									class="btn btn-sm btn-secondary"
									type="button"
									disabled={busy}
									onclick={() =>
										choose(() =>
											onKeepCopy({ id: copy!.id, sceneId: copy!.sceneId, current: copy!.current })
										)}
								>
									Keep the conflict copy
								</button>
							{/if}
						</div>
						{#if titlesDiffer}
							<p class="cc-title">Title: {copyTitle || 'none'}</p>
						{/if}
						<!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling column is
						     focused so the keyboard can scroll it) -->
						<div class="cc-text" tabindex="0" role="region" aria-label="The conflict copy's text">
							<DiffView
								class="prose-historical"
								from={copy.current.bodyMd}
								to={copy.bodyMd}
								side="to"
							/>
						</div>
					</section>
				</div>
			{:else if !note}
				<p role="status">Loading the two versions...</p>
			{/if}
		</div>
		<div class="modal-foot">
			<div class="modal-foot-note">The scene stays as it is until you choose.</div>
			{#if copy?.partial}
				<button
					class="btn btn-sm btn-secondary"
					type="button"
					disabled={busy}
					onclick={() => choose(() => onKeepScene(copy!))}
				>
					I'm done with this copy
				</button>
			{/if}
			<button class="btn btn-sm btn-secondary" type="button" disabled={busy} onclick={close}>
				Decide later
			</button>
		</div>
	</div>
</div>

<style>
	.cc-panel {
		width: min(1100px, 100%);
		max-width: min(1100px, 100%);
		max-height: 90vh;
	}
	.cc-columns {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
		gap: var(--space-3, 12px);
		margin-top: var(--space-3, 12px);
	}
	.cc-column {
		min-width: 0;
		border: 1px solid var(--border);
		border-radius: var(--radius, 9px);
		padding: 10px 14px;
	}
	.cc-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		margin-bottom: 8px;
	}
	.cc-head h3 {
		margin: 0;
		font-size: 13px;
	}
	.cc-title {
		margin: 0 0 8px;
		font-size: 12.5px;
		color: var(--text-muted);
	}
	.cc-text {
		max-height: 50vh;
		overflow-y: auto;
	}
</style>
