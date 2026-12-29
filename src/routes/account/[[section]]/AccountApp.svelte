<script lang="ts">
	import {
		BACK_UP,
		BACKUP_FOLDER,
		CHANGE_PLACE,
		LIBRARY_FOLDER,
		desktopApp
	} from '#lib/desktop-app';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const app = desktopApp();
	const ZOOMS = [80, 90, 100, 110, 125, 150, 175, 200];
	let settings = $state<{ zoom: number; backupFolder: string | null }>();
	// Zooming with the keyboard ends up between these.
	const zooms = $derived([...new Set([...ZOOMS, settings?.zoom ?? 100])].toSorted((a, b) => a - b));

	async function refresh() {
		settings = await app?.settings();
	}
	$effect(() => void refresh());

	async function run(command: string) {
		await app?.run(command);
		await refresh();
	}
</script>

<!-- A change of the zoom resizes the page, also one made with the keyboard. -->
<svelte:window onresize={refresh} />

{#snippet action({ command, label }: { command: string; label: string })}
	<button class="btn btn-secondary" type="button" onclick={() => run(command)}>{label}</button>
{/snippet}

<div class="admin-head">
	<p class="admin-eyebrow">Appearance</p>
	<h1 class="admin-title">Desktop app</h1>
	<p class="admin-lede">
		{#if settings}
			What is only in the app on this computer.
		{:else}
			These settings show when you open this page in the desktop app.
		{/if}
	</p>
</div>

{#if settings}
	<div class="admin-block">
		<div class="admin-block-head">
			<h2 class="admin-block-title">Window</h2>
		</div>
		<div class="settings-group">
			<div class="field" style="margin-bottom:0;">
				<label for="app-zoom">Zoom</label>
				<select
					id="app-zoom"
					class="select"
					value={settings.zoom}
					onchange={(event) => app?.setZoom(Number(event.currentTarget.value))}
				>
					{#each zooms as zoom (zoom)}
						<option value={zoom}>{zoom}%</option>
					{/each}
				</select>
				<p class="field-hint">
					The size of everything in the app. It stays when you start the app again.
				</p>
			</div>
			<div class="settings-actions">
				{@render action({ command: 'full-screen', label: 'Full screen' })}
			</div>
		</div>
	</div>

	<div class="admin-block">
		<div class="admin-block-head">
			<h2 class="admin-block-title">Where your library is stored</h2>
		</div>
		<div class="settings-group">
			<p class="field-hint">
				{data.local
					? 'On this computer. You can also use a library on a Codex server, or open a library file.'
					: 'On a Codex server. You can also keep a library on this computer.'}
			</p>
			<div class="settings-actions">{@render action(CHANGE_PLACE)}</div>
		</div>
	</div>

	{#if data.local}
		<div class="admin-block">
			<div class="admin-block-head">
				<h2 class="admin-block-title">Backups</h2>
			</div>
			<div class="settings-group">
				<p class="field-hint">
					{#if settings.backupFolder}
						Every day the app is open, and when you quit after writing, it saves a backup in {settings.backupFolder}.
					{:else}
						Your library is only on this computer. Choose a folder, best on another disk or one that
						is synced elsewhere, and the app saves a backup there every day it is open and when you
						quit after writing.
					{/if}
				</p>
				<div class="settings-actions">
					{#if settings.backupFolder}{@render action(BACK_UP)}{/if}
					{@render action(BACKUP_FOLDER)}
					{@render action(LIBRARY_FOLDER)}
				</div>
			</div>
		</div>
	{/if}
{/if}
