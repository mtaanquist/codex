<script lang="ts">
	import { page } from '$app/state';
	import { relativeShort } from '#lib/format';
	import { now } from '#lib/now.svelte';
	import Icon from './Icon.svelte';

	// The story's scenes whose conflict copy waits for the writer to choose a
	// version (see refused-edits). Each opens the compare dialog.
	let {
		copies,
		onCompare
	}: {
		copies: { id: string; sceneTitle: string | null; createdAt: Date; partial?: boolean }[];
		onCompare: (id: string) => void;
	} = $props();
</script>

<section class="revision-banner ce" aria-labelledby="changed-elsewhere-title">
	<div class="revision-banner-icon"><Icon name="clock" size={16} /></div>
	<div class="revision-banner-main">
		<!-- Takes focus after a choice in the compare dialog, whose opener is gone. -->
		<h2 class="revision-banner-title" id="changed-elsewhere-title" tabindex="-1">
			Scenes with two versions
		</h2>
		<div class="revision-banner-sub">
			{copies.length === 1 ? 'This scene was' : 'These scenes were'} changed in two places, so Codex kept
			both versions. Nothing is lost: compare them, then keep one, or copy what you need from a copy that
			holds only part of a scene.
		</div>
		<ul class="ce-list">
			{#each copies as copy (copy.id)}
				{@const when = relativeShort(copy.createdAt, page.data.timeZone, now())}
				<li>
					<span class="ce-name">{copy.sceneTitle || 'Untitled scene'}</span>
					<span class="ce-when">{when}</span>
					<!-- The time too: one scene can have more than one kept copy. -->
					<button class="btn btn-sm btn-secondary" type="button" onclick={() => onCompare(copy.id)}>
						{copy.partial ? 'Compare and copy' : 'Compare and choose'}<span class="visually-hidden">
							: {copy.sceneTitle || 'Untitled scene'}, {when}
						</span>
					</button>
				</li>
			{/each}
		</ul>
	</div>
</section>

<style>
	.ce h2 {
		margin: 0;
		font-size: inherit;
	}
	.ce-list {
		list-style: none;
		margin: 8px 0 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.ce-list li {
		display: flex;
		align-items: center;
		gap: 10px;
	}
	.ce-name {
		font-weight: 500;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.ce-when {
		color: var(--text-muted);
		font-size: 12px;
		margin-right: auto;
	}
</style>
