<script lang="ts">
	import type { ResolvedPathname } from '$app/types';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { beforeNavigate } from '$app/navigation';
	import { flushBeforeNavigate, flushFocusedField } from '#lib/autosave-form';
	import { storyCoverColor } from '#lib/entity-color';
	import { letterFill } from '#lib/entity-badge';
	import AppBar from '#lib/components/AppBar.svelte';
	import { storyPath } from '#lib/chrome';
	import SettingsShell from '#lib/components/SettingsShell.svelte';
	import SettingsDetails from './SettingsDetails.svelte';
	import SettingsEditor from './SettingsEditor.svelte';
	import SettingsPageSetup from './SettingsPageSetup.svelte';
	import SettingsGoals from './SettingsGoals.svelte';
	import SettingsCover from './SettingsCover.svelte';
	import SettingsPublish from './SettingsPublish.svelte';
	import SettingsReview from './SettingsReview.svelte';
	import SettingsExport from './SettingsExport.svelte';
	import SettingsDrafts from './SettingsDrafts.svelte';
	import SettingsHistory from './SettingsHistory.svelte';
	import SettingsDanger from './SettingsDanger.svelte';
	import ScopeModels from '#lib/components/ScopeModels.svelte';
	import ScopeVoice from '#lib/components/ScopeVoice.svelte';
	import NarrateModal from '#lib/components/NarrateModal.svelte';
	import AssistantPreferences from '#lib/components/AssistantPreferences.svelte';
	import StyleSheet from '#lib/components/StyleSheet.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();
	// The narrate prompt in the Voice section.
	let narrating = $state(false);

	// Each section is its own page (/settings/pagesetup, /settings/export, ...);
	// a plain /settings is the details. Forms post to the section they sit on.
	const active = $derived(page.params.section ?? 'details');

	// The help article that covers the open section; the rest fall back to
	// the general one.
	const HELP_BY_SECTION: Record<string, string> = {
		publish: 'publishing',
		cover: 'publishing',
		pagesetup: 'publishing',
		review: 'reviewing',
		preferences: 'assistant-review',
		stylesheet: 'assistant-review',
		assistant: 'assistant-setup',
		voice: 'listening',
		editor: 'editor',
		goals: 'planning',
		drafts: 'drafts'
	};
	const helpTopic = $derived(HELP_BY_SECTION[active] ?? 'getting-started');

	function sectionHref(section: string): ResolvedPathname {
		return resolve('/stories/[id]/settings/[[section]]', {
			id: data.story.slug,
			section: section === 'details' ? undefined : section
		});
	}

	// The settings forms (Editor, Page setup, Goals) save on change instead of
	// with a button; see #lib/autosave-form.
	beforeNavigate(flushBeforeNavigate);

	const coverColor = $derived(storyCoverColor(data.story));

	// Cover uploads need asset storage and publishing needs a public shelf;
	// without those the sections hide entirely rather than explaining server
	// configuration to a writer.
	const NAV = $derived(
		[
			{ id: 'details', label: 'Details' },
			{ id: 'preferences', label: 'Assistant preferences' },
			{ id: 'stylesheet', label: 'Style sheet' },
			{ id: 'editor', label: 'Editor' },
			{ id: 'pagesetup', label: 'Page setup' },
			{ id: 'goals', label: 'Goals' },
			{ id: 'cover', label: 'Cover' },
			{ id: 'publish', label: 'Publish' },
			{ id: 'review', label: 'Review' },
			{ id: 'assistant', label: 'Assistant' },
			{ id: 'voice', label: 'Voice' },
			{ id: 'export', label: 'Export' },
			{ id: 'drafts', label: 'Saved drafts' },
			{ id: 'history', label: 'History' },
			{ id: 'danger', label: 'Danger zone' }
		]
			.filter((item) => item.id !== 'cover' || data.assetsConfigured)
			.filter((item) => item.id !== 'publish' || (data.archive?.enabled && data.archive?.handle))
			.filter((item) => item.id !== 'assistant' || data.assistantModels)
			.filter(
				(item) =>
					(item.id !== 'preferences' && item.id !== 'stylesheet') || data.assistantPreferencesShown
			)
	);
</script>

<svelte:window onpagehide={flushFocusedField} />

<svelte:head>
	<title>{data.story.title} - Settings - Codex</title>
</svelte:head>

<SettingsShell>
	{#snippet topbar()}
		<AppBar
			crumbs={storyPath(
				data.universe,
				{ ...data.story, reading: data.reading },
				{
					storyAt: active === 'export' ? 'export' : active === 'drafts' ? 'drafts' : 'settings'
				}
			)}
			{helpTopic}
			helpLabel="story settings"
		/>
	{/snippet}
	{#snippet sidebar()}
		<div class="admin-sidebar-title">
			<span
				class="ic badge sm"
				style="background: {letterFill(coverColor)}; color: var(--on-color);"
			>
				{data.story.title.slice(0, 1).toUpperCase()}
			</span>
			<div>
				<div class="tt">{data.story.title}</div>
				<div class="st">{data.universe.name}</div>
			</div>
		</div>
		<div class="side-nav-label" id="story-settings-label">Story settings</div>
		<nav class="side-nav" aria-labelledby="story-settings-label">
			{#each NAV as item (item.id)}
				<a href={sectionHref(item.id)} aria-current={active === item.id ? 'page' : undefined}>
					{item.label}
				</a>
			{/each}
		</nav>
	{/snippet}

	<div class="admin-head">
		<p class="admin-eyebrow">{data.universe.name}</p>
		<h1 class="admin-title">Story settings</h1>
		<p class="admin-lede">Everything about "{data.story.title}" that is not its prose.</p>
	</div>

	<div class="admin-block" class:active={active === 'details'} id="details">
		{#key data.story.id}
			<SettingsDetails {data} {form} />
		{/key}
	</div>

	{#if data.assistantPreferencesShown}
		<div class="admin-block" class:active={active === 'preferences'} id="preferences">
			{#key data.story.id}
				<AssistantPreferences
					level="story"
					stored={data.story.assistantPreferences}
					notes={data.story.assistantNotes}
					inherited={{
						preferences: data.universe.assistantPreferences,
						notes: data.universe.assistantNotes
					}}
					standalone={data.universe.standalone}
					warnings={data.contentWarnings}
					saved={form?.action === 'assistant-preferences' && form.saved === true}
					notice={form?.action === 'assistant-preferences' && 'notice' in form ? form.notice : null}
					error={form?.action === 'assistant-preferences' && form.message ? form.message : null}
					submitted={form?.action === 'assistant-preferences' && 'submitted' in form
						? form.submitted
						: null}
				/>
			{/key}
		</div>
	{/if}

	{#if data.assistantPreferencesShown}
		<div class="admin-block" class:active={active === 'stylesheet'} id="stylesheet">
			{#key data.story.id}
				<StyleSheet
					level="story"
					sheet={data.story.styleSheet}
					inherited={data.universe.styleSheet}
					standalone={data.universe.standalone}
					saved={form?.action === 'style-sheet' && form.saved === true}
					error={form?.action === 'style-sheet' && form.message ? form.message : null}
				/>
			{/key}
		</div>
	{/if}

	<div class="admin-block" class:active={active === 'editor'} id="editor">
		<SettingsEditor {data} {form} />
	</div>

	<div class="admin-block" class:active={active === 'pagesetup'} id="pagesetup">
		<SettingsPageSetup {data} {form} />
	</div>

	<div class="admin-block" class:active={active === 'goals'} id="goals">
		<SettingsGoals {data} {form} />
	</div>

	{#if data.assetsConfigured}
		<div class="admin-block" class:active={active === 'cover'} id="cover">
			<SettingsCover {data} {form} />
		</div>
	{/if}

	{#if data.archive.enabled && data.archive.handle}
		<div class="admin-block" class:active={active === 'publish'} id="publish">
			<SettingsPublish {data} {form} />
		</div>
	{/if}

	<div class="admin-block" class:active={active === 'review'} id="review">
		<SettingsReview {data} {form} />
	</div>

	{#if data.assistantModels}
		<div class="admin-block" class:active={active === 'assistant'} id="assistant">
			{#key data.story.id}
				<ScopeModels
					level="story"
					settings={data.assistantModels}
					modelsQuery="storyId={data.story.id}"
					active={active === 'assistant'}
					saved={form?.action === 'assistant-models' && form.saved === true}
					error={form?.action === 'assistant-models' && 'message' in form
						? (form.message ?? null)
						: null}
				/>
			{/key}
		</div>
	{/if}

	{#if data.voiceSettings}
		<div class="admin-block" class:active={active === 'voice'} id="voice">
			{#key data.story.id}
				<ScopeVoice
					level="story"
					settings={data.voiceSettings}
					active={active === 'voice'}
					error={form?.action === 'voice' && 'message' in form ? (form.message ?? null) : null}
					saved={form?.action === 'voice' && 'saved' in form && form.saved === true}
				/>
			{/key}
			<div class="settings-group">
				<header class="settings-group-header">
					<h3 class="settings-group-title">Narrate the story</h3>
					<p class="settings-group-subtitle">
						Have every scene read in your service voice now and saved, so each one plays at once
						when you press Play. You see the cost before it starts, and it runs in Background jobs.
						To narrate one chapter, right-click it in the sidebar in Write and choose "Narrate
						chapter...", or press Ctrl+K in Write and run "Narrate this chapter".
					</p>
				</header>
				<div class="settings-actions">
					<button class="btn btn-sm btn-secondary" type="button" onclick={() => (narrating = true)}>
						Narrate the story...
					</button>
				</div>
			</div>
			{#if narrating}
				<NarrateModal
					storyId={data.story.id}
					label={`"${data.story.title}"`}
					onClose={() => (narrating = false)}
				/>
			{/if}
		</div>
	{/if}

	<div class="admin-block" class:active={active === 'export'} id="export">
		<SettingsExport {data} />
	</div>

	<div class="admin-block" class:active={active === 'drafts'} id="drafts">
		<SettingsDrafts {data} {form} />
	</div>

	<div class="admin-block" class:active={active === 'history'} id="history">
		<SettingsHistory {data} />
	</div>

	<div class="admin-block danger-block" class:active={active === 'danger'} id="danger">
		<SettingsDanger trashDays={data.trashDays} />
	</div>
</SettingsShell>

<style>
	/* One section at a time; the URL picks which. The .admin-main wrapper is
	   rendered by SettingsShell, so it is global from this page's view. */
	:global(.admin-main) .admin-block:not(.active) {
		display: none;
	}

	.danger-block {
		border-color: color-mix(in oklab, var(--danger) 35%, var(--border));
	}
</style>
