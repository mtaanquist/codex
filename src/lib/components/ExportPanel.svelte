<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { formatDateTime } from '#lib/format';
	type ExportItem = {
		id: string;
		format: 'zip' | 'epub';
		status: 'pending' | 'ready' | 'failed';
		filename: string | null;
		error: string | null;
		createdAt: string | Date;
	};

	let {
		scope,
		targetId = null,
		formats,
		exports,
		assetsConfigured
	}: {
		scope: 'account' | 'story' | 'universe' | 'library';
		targetId?: string | null;
		formats: { format: 'zip' | 'epub'; label: string }[];
		exports: ExportItem[];
		assetsConfigured: boolean;
	} = $props();
</script>

{#if !assetsConfigured}
	<p class="field-hint">
		Exports need image storage set up on this site. Ask an administrator to configure it.
	</p>
{:else}
	<p class="field-hint">
		Preparing an export runs in the background. It appears below when it is ready; reload the page
		to check.
	</p>
	<div class="export-actions">
		{#each formats as choice (choice.format)}
			<form method="POST" action="?/requestExport">
				<input type="hidden" name="scope" value={scope} />
				{#if targetId}<input type="hidden" name="targetId" value={targetId} />{/if}
				<input type="hidden" name="format" value={choice.format} />
				<button type="submit" class="btn btn-secondary">Prepare {choice.label}</button>
			</form>
		{/each}
	</div>

	{#if exports.length > 0}
		<ul class="export-list">
			{#each exports as item (item.id)}
				<li class="export-row">
					<span class="export-name">{item.filename ?? `${item.format.toUpperCase()} export`}</span>
					<span class="export-meta">{formatDateTime(item.createdAt, page.data.timeZone)}</span>
					{#if item.status === 'ready'}
						<a
							class="btn btn-ghost btn-sm"
							href={resolve('/exports/[id=uuid]', { id: item.id })}
							download
						>
							Download
						</a>
					{:else if item.status === 'pending'}
						<span class="export-status">Preparing...</span>
					{:else}
						<span class="export-status export-failed" title={item.error ?? ''}>Failed</span>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
{/if}

<style>
	.export-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		margin: 0.75rem 0;
	}
	.export-list {
		list-style: none;
		margin: 0.5rem 0 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}
	.export-row {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		padding: 0.4rem 0;
		border-top: 1px solid var(--border);
	}
	.export-name {
		font-weight: 500;
	}
	.export-meta {
		color: var(--text-muted);
		font-size: 0.85em;
		margin-right: auto;
	}
	.export-status {
		color: var(--text-muted);
		font-size: 0.9em;
	}
	.export-failed {
		color: var(--danger-ink);
	}
</style>
