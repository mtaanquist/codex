<script lang="ts">
	import { tick } from 'svelte';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import type { PageData, ActionData } from './$types';
	import { enhance } from '#lib/enhance';
	import { connectionForm } from './connection-form.svelte';
	import { withQuery } from '#lib/href';
	import { formatBytes, formatDate, formatNumber } from '#lib/format';
	import { megabytesValue, NO_LIMITS } from '#lib/quota';
	import S3Fields from './S3Fields.svelte';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	const storage = connectionForm();
	export const leaveState = storage.leaveState;

	const usage = $derived(data.usage ?? { accounts: [], total: 0, page: 0, hasMore: false });
	const query = $derived(page.url.searchParams.get('q') ?? '');
	function usagePageHref(n: number) {
		return withQuery(resolve('/admin/[[section]]', { section: 'usage' }), {
			q: query,
			page: n > 0 ? n : null
		});
	}

	// The recount runs one batch of accounts per request. With scripts on, the
	// form posts the next batch itself until every account is done; without,
	// each batch comes back with a button to go on.
	let recountForm = $state<HTMLFormElement>();
	let recounting = $state<{ done: number; next: string } | null>(null);
	const recountResult = $derived(
		form?.scope === 'usage' && 'recounted' in form && typeof form.recounted === 'number'
			? { done: form.recounted, next: form.next ?? null }
			: null
	);
	const recountCursor = $derived(recounting ?? recountResult);

	const defaultPlan = $derived(data.plans.find((plan) => plan.isDefault));
	const planOf = (planId: string | null) =>
		planId ? data.plans.find((plan) => plan.id === planId) : defaultPlan;

	function usageText(used: number, limit: number | null, format: (n: number) => string) {
		return limit === null ? format(used) : `${format(used)} of ${format(limit)}`;
	}
</script>

<div class="admin-head">
	<p class="admin-eyebrow">Data</p>
	<h1 class="admin-title">Usage &amp; storage</h1>
	<p class="admin-lede">
		Where uploaded images and stored export files are kept.
		{#if data.assetStorage.source === 'environment'}
			Currently taking values from the environment; saving here overrides them.
		{:else if data.assetStorage.source === 'none'}
			Not configured yet; until a bucket is set below, image uploads are off.
		{/if}
	</p>
</div>

{#if form?.scope === 'storage' && form.message}
	<div class="status-banner error" role="alert">
		<span class="x">{form.message}</span>
	</div>
{:else if form?.scope === 'storage' && form.saved}
	<div class="status-banner ok" role="status">
		<span class="dot"></span><span class="v">Saved.</span>
	</div>
{:else if form?.scope === 'storage' && form.tested}
	<div class="status-banner ok" role="status">
		<span class="dot"></span><span class="v">The bucket is reachable and writable.</span>
	</div>
{:else if form?.scope === 'storage' && form.migrating}
	<div class="status-banner ok" role="status">
		<span class="dot"></span><span class="v">
			Copy started. The worker copies every stored file; check back here for the result.
		</span>
	</div>
{/if}

{#if storage.lost}
	<div class="status-banner error" role="alert">
		<span class="x">
			The server did not answer, so this may not have been saved. Your changes are still in the
			form. Try again.
		</span>
	</div>
{/if}

{#if data.assetMigrationPending}
	<div class="status-banner warn">
		<span class="x">
			Files uploaded before the storage change are still in the old location. Copy them to the new
			storage, or dismiss this if you moved them yourself.
		</span>
		<span class="when" style="display:flex;gap:8px;">
			<form method="POST" action="?/migrateAssets">
				<button type="submit" class="btn btn-primary btn-sm">Copy files</button>
			</form>
			<form method="POST" action="?/dismissMigration">
				<button type="submit" class="btn btn-ghost btn-sm">Dismiss</button>
			</form>
		</span>
	</div>
{/if}

{#if data.assetMigration}
	<p class="admin-block-sub">
		Last copy finished {formatDate(data.assetMigration.finishedAt, page.data.timeZone)}: {data
			.assetMigration.copied} copied,
		{data.assetMigration.failed} failed{data.assetMigration.failed > 0
			? '. Failures are listed in the worker log; run the copy again to retry.'
			: '.'}
	</p>
{/if}

{#if !data.secretsAvailable}
	<div class="status-banner warn">
		<span class="x">
			Set APP_SECRET on the server to store a secret key here. Without it you can still seed asset
			storage from environment variables.
		</span>
	</div>
{/if}

<div class="admin-block">
	<div class="admin-block-head">
		<div>
			<h2 class="admin-block-title">Asset storage</h2>
			<p class="admin-block-sub">
				Any S3-compatible bucket works: S3, Backblaze B2, RustFS, R2. Use a different bucket than
				the one holding backups, so a database restore keeps every image link valid.
			</p>
		</div>
	</div>
	<div class="admin-card">
		<form
			method="POST"
			action="?/saveAssets"
			use:enhance={storage.submit}
			oninput={storage.oninput}
		>
			<S3Fields idPrefix="asset" view={data.assetStorage} />
			<div class="settings-actions">
				{#if storage.dirty}
					<span class="field-hint unsaved-hint" role="status">Unsaved changes</span>
				{/if}
				<button type="submit" formaction="?/testAssets" class="btn btn-ghost">
					Test connection
				</button>
				<button type="submit" class="btn btn-primary">Save</button>
			</div>
		</form>
	</div>
</div>

<div class="admin-block">
	<div class="admin-block-head">
		<div>
			<h2 class="admin-block-title">Saved audio</h2>
			<p class="admin-block-sub">
				When writers listen to a scene in a voice from a voice service, each paragraph's audio is
				saved in the asset storage above, so listening again costs them nothing. Set how much saved
				audio each writer may have. Once a writer reaches it, listening still works but new audio is
				not saved, and the player tells them why. Saved audio nobody has played for 90 days is
				deleted, which makes room again. Leave it empty for no limit, or enter 0 to never save
				audio. Saved audio does not count toward image storage.
			</p>
		</div>
	</div>

	{#if form?.scope === 'audio' && form.message}
		<div class="status-banner error" role="alert">
			<span class="x">{form.message}</span>
		</div>
	{:else if form?.scope === 'audio' && form.saved}
		<div class="status-banner ok" role="status">
			<span class="dot"></span><span class="v">Saved.</span>
		</div>
	{/if}

	<div class="admin-card">
		<form method="POST" action="?/saveAudioLimit">
			<!-- The stored size, kept as it is when the rounded MB field is not edited. -->
			<input type="hidden" name="limitBytes" value={data.savedAudioLimit ?? ''} />
			<div class="field">
				<label for="audio-limit">Limit per writer (MB)</label>
				<div>
					<input
						id="audio-limit"
						class="input short"
						type="number"
						name="limitMb"
						min="0"
						step="0.1"
						placeholder="No limit"
						value={megabytesValue(data.savedAudioLimit)}
					/>
					<span class="field-hint">
						About 0.5 MB holds a minute of audio at the default quality.
					</span>
				</div>
			</div>
			<div class="settings-actions">
				<button type="submit" class="btn btn-primary">Save</button>
			</div>
		</form>
	</div>
</div>

<div class="admin-block">
	<div class="admin-block-head">
		<div>
			<h2 class="admin-block-title">
				Accounts <span class="n">{formatNumber(usage.total)}</span>
			</h2>
			<p class="admin-block-sub">
				What each account uses against its plan. Universes and stories in the trash do not count.
				Images count until they are deleted. A daily check deletes an image once nothing has used it
				for 30 days in a row and it was uploaded more than 30 days ago. That includes a replaced
				avatar, badge or cover, and the images of a story or universe deleted for good. Deleting an
				account deletes its images at once. Set limits under Plans.
			</p>
		</div>
	</div>

	{#if form?.scope === 'usage' && form.message}
		<div class="status-banner error" role="alert">
			<span class="x">{form.message}</span>
		</div>
	{:else if !recounting && recountResult && recountResult.next === null}
		<div class="status-banner ok" role="status">
			<span class="dot"></span><span class="v">
				Image storage recounted from the stored files for {formatNumber(recountResult.done)}
				account{recountResult.done === 1 ? '' : 's'}.
			</span>
		</div>
	{/if}

	<form method="GET" class="admin-search" role="search">
		<input
			class="input short"
			type="search"
			name="q"
			value={query}
			placeholder="Email or name"
			aria-label="Find an account by email or name"
		/>
		<button type="submit" class="btn btn-secondary btn-sm">Find</button>
		{#if query}
			<a class="btn btn-ghost btn-sm" href={usagePageHref(0)}>Show all</a>
		{/if}
	</form>

	<div class="admin-card usage-card">
		<table class="admin-table usage-table">
			<thead>
				<tr>
					<th>Account</th>
					<th>Plan</th>
					<th class="num">Universes</th>
					<th class="num">Stories</th>
					<th class="num">Images</th>
				</tr>
			</thead>
			<tbody>
				{#each usage.accounts as account (account.id)}
					{@const limits = planOf(account.planId)?.limits ?? NO_LIMITS}
					<tr>
						<td>
							<div class="cell-name">{account.displayName}</div>
							<div class="cell-mail">{account.email}</div>
						</td>
						<td data-label="Plan">
							<form method="POST" action="?/setUserPlan" class="plan-form">
								<input type="hidden" name="userId" value={account.id} />
								<select
									class="select"
									name="planId"
									aria-label="Plan for {account.email}"
									value={account.planId ?? ''}
								>
									<option value="">Default ({defaultPlan?.name ?? 'no limits'})</option>
									{#each data.plans as plan (plan.id)}
										<option value={plan.id}>{plan.name}</option>
									{/each}
								</select>
								<button type="submit" class="btn btn-ghost btn-sm">Set</button>
							</form>
						</td>
						<td class="num cell-nowrap" data-label="Universes">
							{usageText(account.universes, limits.max_universes, formatNumber)}
						</td>
						<td class="num cell-nowrap" data-label="Stories">
							{usageText(account.stories, limits.max_stories, formatNumber)}
						</td>
						<td class="num cell-nowrap" data-label="Images">
							{usageText(account.storageBytes, limits.storage_bytes, formatBytes)}
						</td>
					</tr>
				{/each}
				{#if usage.accounts.length === 0}
					<tr>
						<td colspan="5" class="field-hint">
							{query ? 'No account matches that search.' : 'No accounts yet.'}
						</td>
					</tr>
				{/if}
			</tbody>
		</table>
		{#if usage.page > 0 || usage.hasMore}
			<div class="settings-actions">
				{#if usage.page > 0}
					<a class="btn btn-ghost btn-sm" href={usagePageHref(usage.page - 1)}>Previous</a>
				{/if}
				{#if usage.hasMore}
					<a class="btn btn-ghost btn-sm" href={usagePageHref(usage.page + 1)}>Next</a>
				{/if}
			</div>
		{/if}
		<form
			method="POST"
			action="?/recountStorage"
			class="settings-actions"
			bind:this={recountForm}
			use:enhance={() =>
				async ({ result, update }) => {
					if (result.type === 'success' && typeof result.data?.next === 'string') {
						recounting = { done: Number(result.data.recounted), next: result.data.next };
						await tick();
						recountForm?.requestSubmit();
						return;
					}
					recounting = null;
					await update();
				}}
		>
			<input type="hidden" name="after" value={recountCursor?.next ?? ''} />
			<input type="hidden" name="done" value={recountCursor?.next ? recountCursor.done : 0} />
			<span class="field-hint" role="status">
				{#if recountCursor?.next}
					Recounting: {formatNumber(recountCursor.done)} account{recountCursor.done === 1
						? ''
						: 's'} done so far.
				{:else}
					If the image totals look wrong, recount them from the image records each account has.
				{/if}
			</span>
			<button
				type="submit"
				class="btn btn-ghost btn-sm"
				aria-disabled={recounting !== null}
				aria-busy={recounting !== null}
				onclick={(event) => {
					if (recounting) event.preventDefault();
				}}
			>
				{#if recounting}
					Recounting...
				{:else if recountCursor?.next}
					Recount the rest
				{:else}
					Recount images
				{/if}
			</button>
		</form>
	</div>
</div>

<style>
	.plan-form {
		display: inline-flex;
		align-items: center;
		gap: 4px;
	}
	.plan-form .select {
		max-width: 12rem;
		padding: 3px 6px;
		font-size: 12.5px;
	}
	/* Below about 600px each account stacks, a label beside each value. */
	.usage-card {
		container-type: inline-size;
	}
	@container (max-width: 600px) {
		.usage-table thead {
			display: none;
		}
		.usage-table,
		.usage-table tbody,
		.usage-table tr,
		.usage-table td {
			display: block;
		}
		.usage-table tr {
			padding: 10px 0;
			border-bottom: 1px solid var(--border);
		}
		.usage-table td {
			padding: 4px 0;
			border-bottom: 0;
			text-align: left;
		}
		.usage-table td[data-label] {
			display: flex;
			align-items: center;
			gap: 12px;
		}
		.usage-table td[data-label]::before {
			content: attr(data-label);
			flex: none;
			width: 6rem;
			font-size: 12px;
			color: var(--text-faint);
		}
	}
</style>
