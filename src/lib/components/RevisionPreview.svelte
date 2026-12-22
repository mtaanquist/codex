<script lang="ts">
	import { page } from '$app/state';
	import type { ResolvedPathname } from '$app/types';
	import { formatDateTime } from '#lib/format';
	import DiffView from './DiffView.svelte';
	import { goto, invalidateAll } from '$app/navigation';
	import { textHash } from '#lib/text-hash';
	import Icon from './Icon.svelte';
	import type { EntitySnapshot } from '#lib/entity-snapshot';
	import { post } from '#lib/api';

	// The centre column while a past revision is open: banner, the
	// revision's text (read-only), and a toggle that diffs it against what
	// is live now. Entity revisions also carry a snapshot of the structured
	// fields, shown above the text. Restore swaps the live content and
	// stacks a new revision.
	let {
		revision,
		currentBody,
		currentTitle,
		entityType,
		entityId,
		exitHref
	}: {
		revision: {
			id: string;
			label: string | null;
			createdAt: Date;
			bodyMd: string;
			snapshot?: EntitySnapshot | null;
			// A version a save could not store because the item changed in
			// another window (see RevisionHistory).
			refused?: true;
			// A conflict copy holding only part of a scene, which the server never
			// restores over it.
			partial?: boolean;
		};
		currentBody: string;
		// A scene's stored title, so a restore does not undo a rename made since.
		currentTitle?: string | null;
		entityType: string;
		entityId: string;
		exitHref: ResolvedPathname;
	} = $props();

	const snapshot = $derived(revision.snapshot ?? null);
	const snapshotTags = $derived(snapshot?.aliases ?? snapshot?.keywords ?? []);

	let showDiff = $state(false);
	let restoring = $state(false);

	const paragraphs = $derived(revision.bodyMd.split(/\n\n+/).filter((part) => part.trim() !== ''));

	let copied = $state(false);
	let copiedTimer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => () => clearTimeout(copiedTimer));
	let copyFailed = $state(false);
	async function copyText() {
		try {
			await navigator.clipboard.writeText(revision.bodyMd);
			copied = true;
			clearTimeout(copiedTimer);
			copiedTimer = setTimeout(() => (copied = false), 3000);
			copyFailed = false;
		} catch {
			copyFailed = true;
		}
	}

	async function restore() {
		restoring = true;
		// A network-level rejection must not leave the button stuck disabled.
		try {
			const result = revision.refused
				? await post(
						`/api/refused-edits/${revision.id}/restore`,
						// A scene changed since this page loaded is left as it is (#2727).
						entityType === 'scene'
							? {
									baseHashes: [textHash(currentBody)],
									...(currentTitle !== undefined
										? { titleHashes: [textHash(currentTitle ?? '')] }
										: {})
								}
							: {},
						'Could not restore this version.'
					)
				: await post(
						`/api/revisions/${revision.id}/restore`,
						{ entityType, entityId },
						'Could not restore this revision.'
					);
			if (result.ok) {
				await goto(exitHref, { refreshAll: true });
			} else {
				alert(result.message);
				// The scene may have changed: show its latest text to compare with.
				if (revision.refused) await invalidateAll();
			}
		} catch {
			alert('Could not restore this revision.');
		} finally {
			restoring = false;
		}
	}
</script>

<div class="revision-banner">
	<div class="revision-banner-icon"><Icon name="clock" size={16} /></div>
	<div class="revision-banner-main">
		<div class="revision-banner-title">
			{revision.refused ? 'Conflict copy: changed elsewhere' : 'Viewing a past revision'}
		</div>
		<div class="revision-banner-sub">
			{formatDateTime(revision.createdAt, page.data.timeZone)}{revision.label
				? ` - ${revision.label}`
				: ''}
		</div>
		{#if revision.partial}
			<div class="revision-banner-sub">
				It holds only part of the scene, so it cannot replace it. Copy what you need.
			</div>
		{/if}
		{#if copyFailed}
			<p class="form-error" role="alert">Could not copy. Select the text below and copy it.</p>
		{/if}
	</div>
	<div class="revision-banner-actions">
		<button class="btn btn-sm btn-secondary" type="button" onclick={() => (showDiff = !showDiff)}>
			{showDiff ? 'Show text' : 'Show changes'}
		</button>
		<a class="btn btn-sm btn-secondary" href={exitHref}>Exit preview</a>
		{#if revision.partial}
			<button class="btn btn-sm btn-primary" type="button" onclick={copyText}>
				{copied ? 'Copied' : 'Copy its text'}
			</button>
			<span class="visually-hidden" role="status">{copied ? 'Copied' : ''}</span>
		{:else}
			<button class="btn btn-sm btn-primary" type="button" disabled={restoring} onclick={restore}>
				Restore this version
			</button>
		{/if}
	</div>
</div>

{#if snapshot}
	<div class="snap">
		<div class="snap-row">
			<span class="snap-k">Name</span>
			<span class="snap-v">{snapshot.name}</span>
		</div>
		{#if snapshotTags.length > 0}
			<div class="snap-row">
				<span class="snap-k">{snapshot.aliases ? 'Aliases' : 'Keywords'}</span>
				<span class="snap-v">{snapshotTags.join(', ')}</span>
			</div>
		{/if}
		{#if snapshot.categoryName}
			<div class="snap-row">
				<span class="snap-k">Category</span>
				<span class="snap-v">{snapshot.categoryName}</span>
			</div>
		{/if}
		{#if snapshot.summaryMd}
			<div class="snap-row">
				<span class="snap-k">Summary</span>
				<span class="snap-v">{snapshot.summaryMd}</span>
			</div>
		{/if}
		{#each snapshot.details as detail, index (index)}
			<div class="snap-row">
				<span class="snap-k">{detail.label}</span>
				<span class="snap-v">{detail.value}</span>
			</div>
		{/each}
		{#if snapshot.storyNotes}
			<div class="snap-row">
				<span class="snap-k">In this book ({snapshot.storyNotes.storyTitle})</span>
				<span class="snap-v">{snapshot.storyNotes.notesMd}</span>
			</div>
		{/if}
		{#each snapshot.relationships as relationship, index (index)}
			<div class="snap-row">
				<span class="snap-k">{relationship.label || 'Related'}</span>
				<span class="snap-v">
					{relationship.otherName}{relationship.notesMd ? ` - ${relationship.notesMd}` : ''}
				</span>
			</div>
		{/each}
	</div>
{/if}

{#if showDiff}
	<DiffView class="prose-historical" from={currentBody} to={revision.bodyMd} />
{:else}
	<div class="prose-historical">
		{#each paragraphs as paragraph, index (index)}
			<p>{paragraph}</p>
		{/each}
		{#if paragraphs.length === 0}
			<div class="empty-state tight">
				<p class="empty-state-text">This revision is empty.</p>
			</div>
		{/if}
	</div>
{/if}

<style>
	.snap {
		border: 1px solid var(--border);
		border-radius: var(--radius, 9px);
		padding: 10px 14px;
		margin-bottom: 18px;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.snap-row {
		display: flex;
		gap: 10px;
		font-size: 13px;
		line-height: 1.5;
	}
	.snap-k {
		flex: 0 0 110px;
		font-size: 11px;
		letter-spacing: 0.07em;
		text-transform: uppercase;
		color: var(--text-faint);
		padding-top: 2px;
	}
	.snap-v {
		color: var(--text);
		min-width: 0;
	}
</style>
