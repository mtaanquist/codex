<script lang="ts">
	import { page } from '$app/state';
	import type { ResolvedPathname } from '$app/types';
	import { refreshAll } from '$app/navigation';
	import { apiErrorMessage, relativeShort } from '#lib/format';
	import { now } from '#lib/now.svelte';
	import { flushEditors, type FlushableEditor } from '#lib/scene-actions';
	import FormStatus from './FormStatus.svelte';
	import { revisionNote, revisionTitle } from '#lib/revision-title';

	type Row = { id: string; reason: string | null; label: string | null; createdAt: Date };
	// waiting: a scene's conflict copy the writer has not chosen on yet.
	type RefusedRow = {
		id: string;
		title: string | null;
		createdAt: Date;
		waiting?: boolean;
		inTrash?: boolean;
		partial?: boolean;
	};

	// The History tab: the open item's timeline, newest first, with a
	// checkpoint form on top. Conflict copies (versions a save could not store
	// because the item changed elsewhere) come first, under their own heading.
	// Previewing happens in the centre column; the rows only link there.
	// onCompare opens a scene's copy side by side with the scene's text.
	let {
		entityType,
		entityId,
		revisions = [],
		refused = [],
		previewId,
		editor = null,
		previewHref,
		onCompare
	}: {
		entityType: string;
		entityId: string;
		revisions?: Row[];
		refused?: RefusedRow[];
		previewId?: string;
		// Builds the link that opens a revision in the centre column.
		previewHref: (revisionId: string) => ResolvedPathname;
		onCompare?: (refusedId: string) => void;
		// The open item's editor, whose latest words a checkpoint must hold.
		editor?: FlushableEditor | null;
	} = $props();

	let label = $state('');
	let saving = $state(false);
	// About the open item: another one starts without it.
	let failure = $derived.by<string | null>(() => {
		void entityId;
		return null;
	});

	// Autosaves coalesce in storage, but older ones still accrue over a long
	// session. Show checkpoints plus the most recent autosave by default; the
	// rest are a click away.
	let showAllAutosaves = $state(false);
	const isAutosave = (row: Row) => (row.reason ?? 'autosave') === 'autosave';
	const latestAutosaveId = $derived(revisions.find(isAutosave)?.id);
	const hiddenAutosaves = $derived(
		revisions.filter((row) => isAutosave(row) && row.id !== latestAutosaveId).length
	);
	const shownRevisions = $derived(
		showAllAutosaves
			? revisions
			: revisions.filter((row) => !isAutosave(row) || row.id === latestAutosaveId)
	);

	const DOT: Record<string, string> = { checkpoint: 'checkpoint', restore: 'import' };

	const NOT_MADE = 'The checkpoint was not made. Try again in a moment.';

	async function checkpoint(event: SubmitEvent) {
		event.preventDefault();
		saving = true;
		failure = null;
		// Read now: the page can move to another item while the save runs.
		const body = JSON.stringify({ entityType, entityId, label });
		try {
			// The checkpoint copies the stored text.
			if (editor && !(await flushEditors([editor]))) {
				failure = 'Your latest words could not be saved, so no checkpoint was made.';
				return;
			}
			const response = await fetch('/api/revisions', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body
			});
			if (response.ok) {
				label = '';
				await refreshAll();
			} else failure = await apiErrorMessage(response, NOT_MADE);
		} catch {
			failure = NOT_MADE;
		} finally {
			// A network-level rejection must not leave the button stuck disabled.
			saving = false;
		}
	}
</script>

<div class="right-scroll">
	<form class="cp-form" onsubmit={checkpoint}>
		<input
			type="text"
			placeholder="Checkpoint name (optional)"
			bind:value={label}
			aria-label="Checkpoint name"
		/>
		<button class="btn btn-sm btn-secondary" type="submit" disabled={saving}>Checkpoint now</button>
	</form>
	{#if failure}<FormStatus error={failure} block />{/if}
	{#if refused.length > 0}
		<div class="r-sub hist-sub">
			{refused.some((row) => row.inTrash)
				? 'Kept edits: changed elsewhere or typed in the trash'
				: 'Conflict copies: changed elsewhere'}
		</div>
		<div class="hist-list">
			{#each refused as row (row.id)}
				<div class="hist-row" class:previewing={row.id === previewId}>
					<span class="revision-dot revision-dot-refused"></span>
					<div class="hist-main">
						<div class="hist-label">
							{(row.inTrash
								? 'Typed in the trash'
								: row.partial
									? 'Conflict copy, part of the scene'
									: 'Conflict copy') +
								(row.title === ''
									? ' (title cleared)'
									: row.title
										? ` (title "${row.title}")`
										: '')}
						</div>
						<div class="hist-meta">
							<span>{relativeShort(row.createdAt, page.data.timeZone, now())}</span>
							{#if row.waiting}
								<span class="hist-note">Waiting for your choice</span>
							{/if}
						</div>
						<div class="hist-actions">
							{#if onCompare && row.waiting}
								<button
									class="btn btn-sm btn-secondary"
									type="button"
									onclick={() => onCompare(row.id)}
								>
									Compare<span class="visually-hidden">
										the conflict copy from {relativeShort(row.createdAt, page.data.timeZone, now())}
									</span>
								</button>
							{/if}
							{#if row.id !== previewId}
								<a class="btn btn-sm btn-secondary" href={previewHref(row.id)}>
									Preview<span class="visually-hidden">
										the {row.inTrash ? 'edit typed in the trash' : 'conflict copy'} from {relativeShort(
											row.createdAt,
											page.data.timeZone,
											now()
										)}
									</span>
								</a>
							{/if}
						</div>
					</div>
				</div>
			{/each}
		</div>
		<div class="r-sub hist-sub">Saved versions</div>
	{/if}
	<div class="hist-list">
		{#each shownRevisions as row (row.id)}
			<div class="hist-row" class:previewing={row.id === previewId}>
				<span class="revision-dot revision-dot-{DOT[row.reason ?? ''] ?? 'autosave'}"></span>
				<div class="hist-main">
					<div class="hist-label">{revisionTitle(row)}</div>
					<div class="hist-meta">
						<span>{relativeShort(row.createdAt, page.data.timeZone, now())}</span>
						{#if revisionNote(row)}
							<span class="hist-note">{revisionNote(row)}</span>
						{/if}
					</div>
					{#if row.id !== previewId}
						<div class="hist-actions">
							<a class="btn btn-sm btn-secondary" href={previewHref(row.id)}>Preview</a>
						</div>
					{/if}
				</div>
			</div>
		{/each}
	</div>
	{#if hiddenAutosaves > 0}
		<button
			class="btn btn-sm btn-ghost show-all"
			type="button"
			onclick={() => (showAllAutosaves = !showAllAutosaves)}
		>
			{showAllAutosaves ? 'Show fewer' : `Show all autosaves (${hiddenAutosaves} more)`}
		</button>
	{/if}
	<div class="hist-foot">
		{revisions.length === 0
			? 'Saved versions appear here as you write.'
			: 'Checkpoints and the latest autosave show here; checkpoint to mark a version.'}
	</div>
</div>

<style>
	.cp-form {
		display: flex;
		gap: 6px;
		padding: 2px 0 10px;
	}
	.cp-form input {
		flex: 1;
		min-width: 0;
		background: var(--bg-inset);
		border: 1px solid var(--border);
		border-radius: var(--radius-sm, 6px);
		color: var(--text);
		font-size: 12.5px;
		padding: 5px 8px;
		outline: none;
	}
	.cp-form input:focus {
		border-color: var(--accent-line);
	}
	.cp-form input::placeholder {
		color: var(--text-faint);
	}
	.hist-sub {
		margin-top: 8px;
	}
	.revision-dot-refused {
		background: var(--status-draft);
	}
	.show-all {
		width: 100%;
		margin-top: 6px;
	}
</style>
