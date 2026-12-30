<script lang="ts">
	import { withQuery } from '#lib/href';
	import type { ResolvedPathname } from '$app/types';
	import { askConfirm, confirmSubmit } from '#lib/confirm.svelte';
	import type { SubmitFunction } from '$app/forms';
	import NewMenu from '#lib/components/NewMenu.svelte';
	import { bookLabel, movedOrder } from '#lib/series';
	import { beforeNavigate, goto, invalidateAll, refreshAll } from '$app/navigation';
	import { tick, untrack } from 'svelte';
	import { enhance } from '#lib/enhance';
	import { DetailsForm } from '#lib/details-form.svelte';
	import DetailsConflict from '#lib/components/DetailsConflict.svelte';
	import {
		autosubmitForm,
		flushBeforeNavigate,
		flushFocusedField,
		reloadKeepingTyped
	} from '#lib/autosave-form';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { CATEGORY_COLORS, entityColor } from '#lib/entity-color';
	import { WRITING_LANGUAGES } from '#lib/writing-languages';
	import AssistantPreferences from '#lib/components/AssistantPreferences.svelte';
	import StyleSheet from '#lib/components/StyleSheet.svelte';
	import FormStatus from '#lib/components/FormStatus.svelte';
	import HelpLink from '#lib/components/HelpLink.svelte';
	import SearchIndexAsk from '#lib/components/SearchIndexAsk.svelte';
	import { indexActionLabel, indexStatusLabel, indexStatusText } from '#lib/search-index';
	import { indexRunning, reloadWhenIndexingEnds, SearchIndexFlow } from '#lib/search-index.svelte';
	import { letterFill } from '#lib/entity-badge';
	import Icon from '#lib/components/Icon.svelte';
	import FandomSuggest from '#lib/components/FandomSuggest.svelte';
	import ImportStoryModal from '#lib/components/ImportStoryModal.svelte';
	import ExportPanel from '#lib/components/ExportPanel.svelte';
	import AppBar from '#lib/components/AppBar.svelte';
	import { universePath } from '#lib/chrome';
	import SettingsShell from '#lib/components/SettingsShell.svelte';
	import ScopeModels from '#lib/components/ScopeModels.svelte';
	import ScopeVoice from '#lib/components/ScopeVoice.svelte';
	import UniverseSuggestions from '#lib/components/UniverseSuggestions.svelte';
	import { post } from '#lib/api';
	import { flashActivity } from '#lib/activity.svelte';
	import { dayKey, formatLongDate, formatNumber, formatTime } from '#lib/format';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// The Details form's known setting and the canon flag it ticks.
	let fandomId = $derived<string | null>(data.universe.fandomId);
	let fandomName = $derived<string | null>(data.fandom?.name ?? null);
	let fandomQuery = $state('');
	let established = $derived(data.universe.establishedSetting);
	let detailsForm = $state<HTMLFormElement>();
	// Afresh for another universe, not on a refresh of this one.
	const universeId = $derived(data.universe.id);
	const details = $derived.by(() => {
		void universeId;
		return untrack(
			() =>
				new DetailsForm(
					() => ({
						name: data.universe.name,
						description: data.universe.descriptionMd
					}),
					() => data.universe.slug
				)
		);
	});

	// The Details forms save on change instead of with a button; see
	// #lib/autosave-form.
	beforeNavigate(flushBeforeNavigate);

	// The setting picker fills a hidden field from script, which fires no
	// change event, so a pick or an unlink saves the form itself. Typing in
	// its search box only searches.
	async function saveDetails() {
		await tick();
		detailsForm?.requestSubmit();
	}
	function onDetailsChange(event: Event & { currentTarget: HTMLFormElement }) {
		if ((event.target as HTMLElement | null)?.id === 'u-fandom') return;
		autosubmitForm(event);
	}

	// Each section is its own page (/universes/<slug>/categories, ...);
	// a plain /universes/<slug> is the details. Forms post to the section
	// they sit on, so a reload lands where the form lives.
	type Section =
		| 'details'
		| 'preferences'
		| 'stylesheet'
		| 'categories'
		| 'suggestions'
		| 'assistant'
		| 'voice'
		| 'history'
		| 'export';
	const waiting = $derived(
		data.proposals.entities.length + data.proposals.splits.length + data.proposals.drafts.length
	);
	// The Assistant section shows once the Assistant is set up on the account.
	const NAV: { id: Section; label: string }[] = $derived(
		[
			{ id: 'details' as const, label: 'Details' },
			{ id: 'preferences' as const, label: 'Assistant preferences' },
			{ id: 'stylesheet' as const, label: 'Style sheet' },
			{ id: 'categories' as const, label: 'Entity categories' },
			{
				id: 'suggestions' as const,
				label: waiting > 0 ? `Suggestions (${waiting})` : 'Suggestions'
			},
			{ id: 'assistant' as const, label: 'Assistant' },
			{ id: 'voice' as const, label: 'Voice' },
			{ id: 'history' as const, label: 'History' },
			{ id: 'export' as const, label: 'Import and export' }
		]
			.filter((item) => item.id !== 'assistant' || data.assistantModels)
			.filter(
				(item) =>
					(item.id !== 'preferences' && item.id !== 'stylesheet') || data.assistantPreferencesShown
			)
	);
	let active: Section = $derived((page.params.section as Section) ?? 'details');

	function sectionHref(section: Section): ResolvedPathname {
		return resolve('/universes/[id]/[[section]]', {
			id: data.universe.slug,
			section: section === 'details' ? undefined : section
		});
	}

	// The import runs in the shared modal; opening it hands over this universe.
	let importFor = $state<{ slug: string; name: string; standalone?: boolean } | null>(null);

	const universeColor = $derived(entityColor(data.universe.name));

	// The category editor works on a local copy.
	type CategoryDraft = {
		key: number;
		id: string | null;
		name: string;
		color: string | null;
		entries: number;
	};
	let nextKey = 0;
	const storedDrafts = (): CategoryDraft[] =>
		data.categories.map((category) => ({
			key: nextKey++,
			id: category.id,
			name: category.name,
			color: category.color,
			entries: category.entries
		}));
	let drafts = $state(storedDrafts());
	// Posted by id: a category this page never loaded is not one the writer deleted.
	let deletedCategories = $state<CategoryDraft[]>([]);
	let savingCategories = $state(false);
	// Another universe opened on this same page: its own list, not these edits.
	let draftsOf = untrack(() => data.universe.id);
	$effect.pre(() => {
		if (draftsOf === data.universe.id) return;
		draftsOf = data.universe.id;
		untrack(() => (drafts = storedDrafts()));
		deletedCategories = [];
	});

	function deleteDraft(draft: CategoryDraft) {
		drafts = drafts.filter((row) => row !== draft);
		if (draft.id) deletedCategories.push(draft);
	}

	// A refusal keeps the edited list; a save shows it as stored.
	const categoriesSubmit: SubmitFunction = () => {
		savingCategories = true;
		return async ({ result, update }) => {
			await reloadKeepingTyped(() => update({ reset: false }));
			savingCategories = false;
			if (result.type === 'failure' && result.data?.inUse) {
				// Not deletable after all: back in the list, or every later save is refused.
				const back = deletedCategories.filter((row) => row.id === result.data!.inUse);
				deletedCategories = deletedCategories.filter((row) => !back.includes(row));
				drafts = [...drafts, ...back];
			}
			if (result.type !== 'success') return;
			drafts = storedDrafts();
			deletedCategories = [];
		};
	};

	const categoriesPayload = $derived(
		JSON.stringify(drafts.map((draft) => ({ id: draft.id, name: draft.name, color: draft.color })))
	);

	function moveDraft(index: number, direction: -1 | 1) {
		const to = index + direction;
		if (to < 0 || to >= drafts.length) return;
		[drafts[index], drafts[to]] = [drafts[to], drafts[index]];
	}

	// The Series block: which series has its edit form open, and the new one.
	let editingSeries = $state<string | null>(null);
	let creatingSeries = $state(false);
	// A refusal shows by the series it was about, or above the list when that
	// series is gone or the refusal was about making one.
	const seriesFailure = $derived(
		form?.action === 'series' && 'message' in form && form.message
			? { seriesId: ('seriesId' in form ? form.seriesId : null) ?? null, message: form.message }
			: null
	);
	const seriesErrorFor = (id: string) =>
		seriesFailure?.seriesId === id ? seriesFailure.message : null;
	const seriesErrorAbove = $derived(
		seriesFailure && !data.series.some((item) => item.id === seriesFailure.seriesId)
			? seriesFailure.message
			: null
	);

	const SERIES_SECTION = '#series-heading';
	const seriesHeading = (id: string) => `#series-${id}`;
	const editButton = (id: string) => `[data-series-edit="${id}"]`;
	const addPicker = (id: string) => `[data-series-add="${id}"]`;
	const NEW_SERIES = '[data-series-new] button';
	const NEW_SERIES_NOTE = 'A series holds stories from this universe in reading order.';

	// Hands focus on once the list has re-rendered: to the first candidate on
	// the page and enabled, else the section heading, which is always there,
	// so focus never falls to the page body (a series may have gone meanwhile).
	async function focusAfterReload(...candidates: string[]) {
		await tick();
		for (const selector of [...candidates, SERIES_SECTION]) {
			const el = document.querySelector<HTMLElement>(selector);
			if (el && !(el as HTMLButtonElement).disabled) {
				el.focus();
				return;
			}
		}
	}

	// Every series form is enhanced. Its reload goes through reloadKeepingTyped
	// so typing in the autosaving Details form survives it; a refusal because
	// the series changed or went away reloads the list too. Then `after` closes
	// what the action finished and names where focus goes, in order of choice.
	function seriesSubmit(
		after: (ok: boolean, data: Record<string, unknown> | undefined) => string[]
	): SubmitFunction {
		return ({ formElement }) =>
			async ({ result, update }) => {
				const ok = result.type === 'success';
				await reloadKeepingTyped(() => update(), ok ? formElement : undefined);
				if (result.type === 'failure' && (result.status === 404 || result.status === 409)) {
					await reloadKeepingTyped(invalidateAll);
				}
				// A series deleted elsewhere takes its open edit form with it.
				if (editingSeries && !data.series.some((item) => item.id === editingSeries)) {
					editingSeries = null;
				}
				await focusAfterReload(...after(ok, 'data' in result ? result.data : undefined));
			};
	}

	function closeCreate() {
		creatingSeries = false;
		focusAfterReload(NEW_SERIES);
	}

	function closeEdit(id: string) {
		editingSeries = null;
		focusAfterReload(editButton(id), seriesHeading(id));
	}

	const createSubmit = seriesSubmit((ok, result) => {
		if (!ok) return ['#series-new-title'];
		creatingSeries = false;
		return typeof result?.created === 'string' ? [seriesHeading(result.created)] : [];
	});

	const editSubmit = (id: string) =>
		seriesSubmit((ok) => {
			if (ok) editingSeries = null;
			return [`#series-title-${id}`, editButton(id), seriesHeading(id)];
		});

	// A move puts focus back on the moved story's button, or its other one
	// when that end is reached.
	function moveSubmit(seriesId: string, storyId: string, direction: 'up' | 'down') {
		const other = direction === 'up' ? 'down' : 'up';
		return seriesSubmit(() => [
			`[data-move="${storyId}:${direction}"]`,
			`[data-move="${storyId}:${other}"]`,
			seriesHeading(seriesId)
		]);
	}

	// Adding or removing a story: back to the series' Add picker, or its
	// heading once there is nothing left to add.
	const addOrRemoveSubmit = (id: string) => seriesSubmit(() => [addPicker(id), seriesHeading(id)]);

	function deleteSubmit(id: string, title: string): SubmitFunction {
		const submit = seriesSubmit(() => [editButton(id)]);
		return async (input) => {
			const ok = await askConfirm({
				title: `Delete the series "${title}"?`,
				body: 'Its stories stay in this universe, outside any series.',
				confirmLabel: 'Delete series',
				danger: true
			});
			if (!ok) {
				input.cancel();
				return;
			}
			return submit(input);
		};
	}

	const FILTERS = [
		{ id: 'all', label: 'All' },
		{ id: 'checkpoints', label: 'Checkpoints only' },
		{ id: 'week', label: 'Last 7 days' },
		{ id: 'world', label: 'Worldbuilding only' }
	] as const;

	function showHistory(filter: (typeof FILTERS)[number]['id']) {
		const path = resolve('/universes/[id]/[[section]]', {
			id: page.params.id!,
			section: 'history'
		});
		void goto(filter === 'all' ? path : withQuery(path, { filter }), {
			replace: true,
			reset: false
		});
	}

	const KIND_LABELS: Record<string, string> = {
		scene: 'Scene',
		character: 'Character',
		place: 'Place',
		lore_entry: 'Lore'
	};

	// Rows grouped under Today / Yesterday / the day's date.
	const timelineGroups = $derived.by(() => {
		const groups: { label: string; rows: typeof data.timeline }[] = [];
		const timeZone = page.data.timeZone;
		const today = dayKey(new Date(), timeZone);
		const yesterday = dayKey(new Date(Date.now() - 86_400_000), timeZone);
		for (const row of data.timeline) {
			const day = dayKey(row.createdAt, timeZone);
			const label =
				day === today
					? 'Today'
					: day === yesterday
						? 'Yesterday'
						: formatLongDate(row.createdAt, timeZone);
			const last = groups[groups.length - 1];
			if (last && last.label === label) last.rows.push(row);
			else groups.push({ label, rows: [row] });
		}
		return groups;
	});

	function entryTime(row: (typeof data.timeline)[number]): string {
		return formatTime(row.createdAt, page.data.timeZone);
	}

	function previewHref(row: (typeof data.timeline)[number]): ResolvedPathname {
		if (row.entityType === 'scene' && row.storySlug) {
			return withQuery(resolve('/stories/[id]', { id: row.storySlug }), {
				scene: row.entityId,
				revision: row.id
			});
		}
		return withQuery(resolve('/universes/[id]/plan', { id: data.universe.slug }), {
			entity: row.entityId,
			revision: row.id
		});
	}

	// The search index block on Details, shown to the owner while embeddings
	// are ready. Indexing runs in the background; the page reloads when it ends.
	const reloadIndex = () => reloadKeepingTyped(invalidateAll);
	const indexFlow = new SearchIndexFlow(reloadIndex);
	reloadWhenIndexingEnds(() => (data.searchIndex ? [data.universe.id] : []), reloadIndex);

	let restoring = $state<string | null>(null);
	async function restoreRow(row: (typeof data.timeline)[number]) {
		restoring = row.id;
		try {
			const result = await post(
				`/api/revisions/${row.id}/restore`,
				{ entityType: row.entityType, entityId: row.entityId },
				'Look at the text before you try again.'
			);
			if (result.ok) await refreshAll();
			else flashActivity('failed', 'That version may not have been restored', result.message);
		} finally {
			restoring = null;
		}
	}
</script>

<svelte:window onpagehide={flushFocusedField} />

<svelte:head>
	<title>{data.universe.name} - Codex</title>
</svelte:head>

<SettingsShell wide={active === 'details'}>
	{#snippet topbar()}
		<AppBar
			crumbs={universePath(data.universe, {
				universeAt: active === 'export' ? 'export' : 'settings'
			})}
			helpTopic={active === 'export'
				? 'getting-started'
				: active === 'preferences' || active === 'stylesheet'
					? 'assistant-review'
					: active === 'voice'
						? 'listening'
						: active === 'assistant'
							? 'assistant-setup'
							: 'planning'}
			helpLabel="universe settings"
		/>
	{/snippet}
	{#snippet sidebar()}
		<div class="admin-sidebar-title">
			<span
				class="ic badge sm"
				style="background: {letterFill(universeColor)}; color: var(--on-color);"
			>
				{data.universe.name.slice(0, 1).toUpperCase()}
			</span>
			<div>
				<div class="tt">{data.universe.name}</div>
				<div class="st">Universe</div>
			</div>
		</div>
		<div class="side-nav-label" id="universe-settings-label">Universe settings</div>
		<nav class="side-nav" aria-labelledby="universe-settings-label">
			{#each NAV as item (item.id)}
				<a href={sectionHref(item.id)} aria-current={active === item.id ? 'page' : undefined}>
					{item.label}
				</a>
			{/each}
		</nav>
		<div class="side-nav-label" id="universe-back-label">Back to the universe</div>
		<nav class="side-nav" aria-labelledby="universe-back-label">
			<a href={resolve('/universes/[id]/plan', { id: data.universe.slug })}>Plan</a>
			<a href={resolve('/universes/[id]/insights', { id: data.universe.slug })}>Insights</a>
		</nav>
	{/snippet}

	<div class="admin-head">
		<p class="admin-eyebrow">Universe</p>
		<h1 class="admin-title">{data.universe.name} - settings</h1>
		<p class="admin-lede">The world your stories share, and everything about it.</p>
	</div>

	<section class="admin-section" class:active={active === 'details'}>
		<div class="admin-block">
			<div class="admin-block-head">
				<h2 class="admin-block-title">About this universe</h2>
				<p class="admin-block-sub">
					The universe is the container that holds your shared worldbuilding. Every story you write
					belongs to one.
				</p>
			</div>
			<!-- Posted by id: a save made while a rename is in flight must not use the old slug. -->
			<form
				method="POST"
				action="{resolve('/universes/[id]/[[section]]', { id: data.universe.id })}?/update"
				bind:this={detailsForm}
				use:enhance={(input) => details.submit(input)}
				onfocusin={(event) => details.seen(event)}
				onchange={onDetailsChange}
			>
				<!-- Keyed by universe, so moving to another universe's settings starts
				its fields afresh. The text box starts from the stored text, read once
				per universe: a value renders on the server, unlike defaultValue, and
				reading it once keeps a refresh from writing over newer typing. -->
				{#key data.universe.id}
					{@const initialDescription = untrack(() => data.universe.descriptionMd ?? '')}
					<div class="field">
						<label for="u-name">Name</label>
						<input
							id="u-name"
							class="input"
							type="text"
							name="name"
							defaultValue={data.universe.name}
							data-renames
						/>
						<span class="field-hint">
							The web address follows the name: /universes/{data.universe.slug}. Renaming moves the
							address; the old one stops working.
						</span>
					</div>
					<div class="field">
						<label for="u-description">Description</label>
						<textarea
							id="u-description"
							class="input"
							name="description"
							rows="6"
							value={initialDescription}></textarea>
						<span class="field-hint">Markdown is fine. Shown on the library card.</span>
					</div>
				{/key}
				<div class="field">
					<label for="u-language">Language</label>
					<select
						id="u-language"
						class="select"
						name="language"
						value={data.universe.language ?? ''}
					>
						<option value="">Not set</option>
						{#each WRITING_LANGUAGES as language (language.tag)}
							<option value={language.tag}>{language.label}</option>
						{/each}
					</select>
					<span class="field-hint">
						The language and spelling {data.universe.standalone
							? 'your standalone stories are'
							: 'your stories here are'} written in. The Assistant writes and checks spelling in it, and
						the editor's spell-check uses it. A story can choose its own in its settings. If you leave
						it unset, the Assistant works it out from the text.
					</span>
				</div>
				<!-- An administrator keeps the list; a library on the desktop has none. -->
				{#if !data.local}
					<div class="field">
						<label for="u-fandom">Known setting</label>
						<input type="hidden" name="fandomId" value={fandomId ?? ''} />
						{#if fandomName}
							<p class="fandom-linked">
								Set in <strong>{fandomName}</strong>.
								<button
									class="btn btn-ghost btn-sm"
									type="button"
									onclick={() => {
										fandomId = null;
										fandomName = null;
										saveDetails();
									}}
								>
									Unlink
								</button>
							</p>
						{/if}
						<FandomSuggest
							bind:value={fandomQuery}
							inputId="u-fandom"
							placeholder={fandomName ? 'Pick a different setting' : 'Search the list'}
							onPick={(fandom) => {
								fandomId = fandom.id;
								fandomName = fandom.name;
								fandomQuery = '';
								established = true;
								saveDetails();
							}}
						/>
						<span class="field-hint">
							If the universe is set in a known world from the site's list, pick it here. Every
							story in the universe then shows it as a fandom to readers. Picking one also ticks
							Established setting.
						</span>
					</div>
				{/if}
				<div class="field">
					<label class="check-row">
						<input type="checkbox" name="establishedSetting" bind:checked={established} />
						Established setting
					</label>
					<span class="field-hint">
						Tick this when the universe is an existing published setting, such as Forgotten Realms
						or Azeroth, rather than your own invention. The Assistant will then also use what it
						knows about that setting's canon, and your own material here wins wherever the two
						differ.
					</span>
				</div>
				<DetailsConflict {details} labels={{ name: 'Name', description: 'Description' }} />
				<div class="settings-actions">
					<FormStatus
						error={form?.action === 'update' && form.message ? form.message : null}
						success={form?.action === 'update' && form.saved ? 'Saved.' : null}
					/>
				</div>
			</form>
		</div>

		<!-- The standalone-stories universe holds no series. -->
		{#if !data.universe.standalone}
			<div class="admin-block" id="series">
				<div class="admin-block-head">
					<div>
						<h2 class="admin-block-title" id="series-heading" tabindex="-1">
							Series <HelpLink topic="series" label="series" />
						</h2>
						<p class="admin-block-sub">
							Group stories into a series to give them a reading order, such as the books of a
							trilogy. A story can be in one series at a time.
						</p>
					</div>
					<span data-series-new>
						<NewMenu
							label="New series"
							items={[{ label: 'New series', onSelect: () => (creatingSeries = true) }]}
							note={NEW_SERIES_NOTE}
						/>
					</span>
				</div>
				<FormStatus live error={seriesErrorAbove} />
				{#if creatingSeries}
					<form
						class="admin-card series-card"
						method="POST"
						action="?/createSeries"
						use:enhance={createSubmit}
					>
						<div class="field">
							<label for="series-new-title">Series title</label>
							<!-- svelte-ignore a11y_autofocus (the field only appears on the menu pick) -->
							<input
								id="series-new-title"
								class="input"
								type="text"
								name="title"
								required
								autofocus
								onkeydown={(e) => {
									if (e.key === 'Escape') closeCreate();
								}}
							/>
						</div>
						<div class="row-actions">
							<button class="btn btn-primary btn-sm" type="submit">Create series</button>
							<button class="btn btn-ghost btn-sm" type="button" onclick={closeCreate}>
								Cancel
							</button>
						</div>
					</form>
				{/if}
				{#if data.series.length === 0 && !creatingSeries}
					<!-- The one variant: an empty collection repeats its header's menu. -->
					<div class="collection-empty">
						<p class="collection-empty-text">
							No series yet. A series puts stories from this universe in reading order, such as the
							books of a trilogy.
						</p>
						<span data-series-new>
							<NewMenu
								label="New series"
								variant="primary"
								size="md"
								align="start"
								items={[{ label: 'New series', onSelect: () => (creatingSeries = true) }]}
								note={NEW_SERIES_NOTE}
							/>
						</span>
					</div>
				{/if}
				{#each data.series as item (item.id)}
					{@const ids = item.stories.map((story) => story.id)}
					<div class="admin-card series-card">
						{#if editingSeries === item.id}
							<form method="POST" action="?/updateSeries" use:enhance={editSubmit(item.id)}>
								<input type="hidden" name="seriesId" value={item.id} />
								<div class="field">
									<label for="series-title-{item.id}">Title</label>
									<!-- svelte-ignore a11y_autofocus (the field only appears on the Edit click) -->
									<input
										id="series-title-{item.id}"
										class="input"
										type="text"
										name="title"
										value={item.title}
										required
										autofocus
										onkeydown={(e) => {
											if (e.key === 'Escape') closeEdit(item.id);
										}}
									/>
								</div>
								<div class="field">
									<label for="series-description-{item.id}">Description</label>
									<textarea
										id="series-description-{item.id}"
										class="input"
										name="description"
										rows="3"
										value={item.descriptionMd ?? ''}></textarea>
									<span class="field-hint">
										Markdown is fine. Shown on the series' public page once a story in it is public.
										Images in it do not show to readers.
									</span>
								</div>
								<div class="row-actions">
									<button class="btn btn-primary btn-sm" type="submit">Save series</button>
									<button
										class="btn btn-ghost btn-sm"
										type="button"
										onclick={() => closeEdit(item.id)}
									>
										Cancel
									</button>
								</div>
							</form>
						{:else}
							<div class="series-head">
								<div class="list-main">
									<h3 class="series-title" id="series-{item.id}" tabindex="-1">{item.title}</h3>
									{#if item.descriptionMd}
										<p class="list-sub series-description">{item.descriptionMd}</p>
									{/if}
								</div>
								<div class="list-actions">
									<button
										class="btn btn-ghost btn-sm"
										type="button"
										aria-label="Edit {item.title}"
										data-series-edit={item.id}
										onclick={() => (editingSeries = item.id)}
									>
										Edit
									</button>
									<form
										method="POST"
										action="?/deleteSeries"
										use:enhance={deleteSubmit(item.id, item.title)}
									>
										<input type="hidden" name="seriesId" value={item.id} />
										<button
											class="btn btn-ghost btn-sm"
											type="submit"
											aria-label="Delete {item.title}"
										>
											Delete
										</button>
									</form>
								</div>
							</div>
						{/if}
						{#if item.stories.length === 0}
							<p class="field-hint">No stories in this series yet. Add one below.</p>
						{:else}
							<ol class="series-stories" aria-label="Reading order of {item.title}">
								{#each item.stories as story, index (story.id)}
									<li class="list-row">
										<span class="series-move">
											<form
												method="POST"
												action="?/reorderSeries"
												use:enhance={moveSubmit(item.id, story.id, 'up')}
											>
												<input type="hidden" name="seriesId" value={item.id} />
												{#each movedOrder(ids, index, -1) as id (id)}
													<input type="hidden" name="storyId" value={id} />
												{/each}
												<button
													class="icon-btn sm turn-up"
													type="submit"
													title="Move up"
													aria-label="Move {story.title} up"
													data-move="{story.id}:up"
													disabled={index === 0}
												>
													<Icon name="chevron" size={12} />
												</button>
											</form>
											<form
												method="POST"
												action="?/reorderSeries"
												use:enhance={moveSubmit(item.id, story.id, 'down')}
											>
												<input type="hidden" name="seriesId" value={item.id} />
												{#each movedOrder(ids, index, 1) as id (id)}
													<input type="hidden" name="storyId" value={id} />
												{/each}
												<button
													class="icon-btn sm turn-down"
													type="submit"
													title="Move down"
													aria-label="Move {story.title} down"
													data-move="{story.id}:down"
													disabled={index === item.stories.length - 1}
												>
													<Icon name="chevron" size={12} />
												</button>
											</form>
										</span>
										<div class="list-main">
											<div class="list-title">
												<a href={resolve('/stories/[id]', { id: story.slug })}>{story.title}</a>
											</div>
											<div class="list-sub">{bookLabel(story.number, item.title)}</div>
										</div>
										<form
											method="POST"
											action="?/setStorySeries"
											use:enhance={addOrRemoveSubmit(item.id)}
										>
											<input type="hidden" name="storyId" value={story.id} />
											<input type="hidden" name="seriesId" value="" />
											<!-- Which card shows a refusal. -->
											<input type="hidden" name="fromSeriesId" value={item.id} />
											<button
												class="btn btn-ghost btn-sm"
												type="submit"
												aria-label="Remove {story.title} from {item.title}"
											>
												Remove
											</button>
										</form>
									</li>
								{/each}
							</ol>
						{/if}
						{#if data.looseStories.length > 0}
							<form
								class="series-add"
								method="POST"
								action="?/setStorySeries"
								use:enhance={addOrRemoveSubmit(item.id)}
							>
								<input type="hidden" name="seriesId" value={item.id} />
								<select
									class="select"
									name="storyId"
									aria-label="Story to add to {item.title}"
									data-series-add={item.id}
								>
									{#each data.looseStories as story (story.id)}
										<option value={story.id}>{story.title}</option>
									{/each}
								</select>
								<button class="btn btn-secondary btn-sm" type="submit">Add to series</button>
							</form>
						{/if}
						<FormStatus live error={seriesErrorFor(item.id)} />
					</div>
				{/each}
				{#if data.series.length > 0 && data.looseStories.length > 0}
					<h3 class="series-loose-title">Not in a series</h3>
					<ul class="series-loose">
						{#each data.looseStories as story (story.id)}
							<li>
								<a href={resolve('/stories/[id]', { id: story.slug })}>{story.title}</a>
							</li>
						{/each}
					</ul>
				{/if}
			</div>
		{/if}

		<div class="admin-block">
			<div class="admin-block-head">
				<h2 class="admin-block-title">Contents</h2>
			</div>
			<div class="stat-grid">
				<div class="stat-tile">
					<div class="n">{formatNumber(data.contents.stories)}</div>
					<div class="l">{data.contents.stories === 1 ? 'story' : 'stories'}</div>
				</div>
				<div class="stat-tile">
					<div class="n">{formatNumber(data.contents.characters)}</div>
					<div class="l">{data.contents.characters === 1 ? 'character' : 'characters'}</div>
				</div>
				<div class="stat-tile">
					<div class="n">{formatNumber(data.contents.places)}</div>
					<div class="l">{data.contents.places === 1 ? 'place' : 'places'}</div>
				</div>
				<div class="stat-tile">
					<div class="n">{formatNumber(data.contents.lore)}</div>
					<div class="l">{data.contents.lore === 1 ? 'lore entry' : 'lore entries'}</div>
				</div>
				<div class="stat-tile">
					<div class="n">{formatNumber(data.contents.words)}</div>
					<div class="l">total words</div>
				</div>
			</div>
		</div>

		{#if data.searchIndex}
			{@const index = data.searchIndex.status}
			{@const running = indexRunning(index.universeId)}
			{@const action = indexActionLabel(index)}
			<div class="admin-block" id="search-index">
				<div class="admin-block-head">
					<h2 class="admin-block-title">
						Search index <HelpLink topic="search-by-meaning" label="the search index" />
					</h2>
					<p class="admin-block-sub">
						Index this universe to search your stories here by what a scene is about, not only by
						its words. Each scene is sent to your embeddings model once, and again when you change
						it.
					</p>
				</div>
				<div class="admin-card tight">
					<div class="list-row">
						<div class="list-main">
							<div class="list-title">
								<span class="pill" class:pill-accent={index.state === 'current' && !running}>
									{indexStatusLabel(index, running)}
								</span>
							</div>
							<div class="list-sub">
								{indexStatusText(index, {
									running,
									ready: true,
									autoIndex: data.searchIndex.autoIndex
								})}
							</div>
							<SearchIndexAsk flow={indexFlow} universeId={index.universeId} />
						</div>
						{#if !running && action && indexFlow.ask?.index.universeId !== index.universeId}
							<button
								type="button"
								class="btn btn-secondary btn-sm"
								disabled={indexFlow.busy === index.universeId}
								onclick={() => indexFlow.askIndex(index)}
							>
								{action}
							</button>
						{/if}
					</div>
				</div>
			</div>
		{/if}

		{#if data.trashedEntities.length > 0 || form?.action === 'trash'}
			<div class="admin-block" id="trash">
				<div class="admin-block-head">
					<h2 class="admin-block-title">Deleted entries</h2>
					<p class="admin-block-sub">
						Characters, places and lore entries you deleted. Each is kept for {data.trashDays} days, then
						deleted for good.
					</p>
				</div>
				<FormStatus
					error={form?.action === 'trash' ? (form.message ?? null) : null}
					success={form?.action === 'trash' ? (form.done ?? null) : null}
				/>
				{#if data.trashedEntities.length > 0}
					<div class="admin-card tight">
						<div class="attn-list">
							{#each data.trashedEntities as item (item.id)}
								<div class="list-row">
									<div class="list-main">
										<div class="list-title">{item.name}</div>
										<div class="list-sub">
											{KIND_LABELS[item.type]},
											{item.daysLeft > 0
												? `kept for ${item.daysLeft} more ${item.daysLeft === 1 ? 'day' : 'days'}`
												: 'about to be deleted for good'}
										</div>
									</div>
									<div class="list-actions">
										<form method="POST" action="?/restoreEntity">
											<input type="hidden" name="id" value={item.id} />
											<button
												class="btn btn-secondary btn-sm"
												type="submit"
												aria-label="Restore {item.name}"
											>
												Restore
											</button>
										</form>
										<form
											method="POST"
											action="?/destroyEntity"
											onsubmit={confirmSubmit({
												title: `Delete "${item.name}" forever?`,
												body: 'Its details, relationships, story notes and History go and cannot be restored after this.',
												confirmLabel: 'Delete forever',
												danger: true
											})}
										>
											<input type="hidden" name="id" value={item.id} />
											<button
												class="btn btn-ghost btn-sm"
												type="submit"
												aria-label="Delete {item.name} forever"
											>
												Delete forever
											</button>
										</form>
									</div>
								</div>
							{/each}
						</div>
					</div>
				{/if}
			</div>
		{/if}
	</section>

	{#if data.assistantPreferencesShown}
		<section class="admin-section" class:active={active === 'preferences'}>
			<div class="admin-block">
				{#key data.universe.id}
					<AssistantPreferences
						level="universe"
						standalone={data.universe.standalone}
						warnings={data.contentWarnings}
						stored={data.universe.assistantPreferences}
						notes={data.universe.assistantNotes}
						saved={form?.action === 'assistant-preferences' && form.saved === true}
						notice={form?.action === 'assistant-preferences' && 'notice' in form
							? form.notice
							: null}
						error={form?.action === 'assistant-preferences' && form.message ? form.message : null}
						submitted={form?.action === 'assistant-preferences' && 'submitted' in form
							? form.submitted
							: null}
					/>
				{/key}
			</div>
		</section>
	{/if}

	{#if data.assistantPreferencesShown}
		<section class="admin-section" class:active={active === 'stylesheet'}>
			<div class="admin-block">
				{#key data.universe.id}
					<StyleSheet
						level="universe"
						standalone={data.universe.standalone}
						sheet={data.universe.styleSheet}
						saved={form?.action === 'style-sheet' && form.saved === true}
						error={form?.action === 'style-sheet' && form.message ? form.message : null}
					/>
				{/key}
			</div>
		</section>
	{/if}

	<section class="admin-section" class:active={active === 'categories'}>
		<div class="admin-block">
			<div class="admin-block-head">
				<h2 class="admin-block-title">Entity categories</h2>
				<p class="admin-block-sub">
					Categories group your lore entries and colour their sidebar dots, mention underlines, and
					badges. A category can only be deleted once nothing uses it.
				</p>
			</div>
			<form
				method="POST"
				action="?/saveCategories"
				use:enhance={categoriesSubmit}
				inert={savingCategories}
			>
				{#if form?.action === 'categories' && form.message}
					<p class="form-error" role="alert">{form.message}</p>
				{/if}
				{#if form?.action === 'categories' && form.saved}
					<p class="form-saved" role="status">Saved.</p>
				{/if}
				<div class="category-list">
					{#each drafts as draft, index (draft.key)}
						<div class="category-row">
							<span class="category-tools">
								<button
									class="icon-btn sm turn-up"
									type="button"
									title="Move category up"
									aria-label="Move category up"
									disabled={index === 0}
									onclick={() => moveDraft(index, -1)}
								>
									<Icon name="chevron" size={12} />
								</button>
								<button
									class="icon-btn sm turn-down"
									type="button"
									title="Move category down"
									aria-label="Move category down"
									disabled={index === drafts.length - 1}
									onclick={() => moveDraft(index, 1)}
								>
									<Icon name="chevron" size={12} />
								</button>
							</span>
							<!-- No inline background when colourless: the shorthand would
										     blank out the no-colour slash. -->
							<span
								class="category-color-dot"
								class:no-colour={!draft.color}
								style={draft.color ? `background: ${draft.color}` : ''}
							></span>
							<select
								class="category-color-select"
								aria-label="Category colour"
								bind:value={draft.color}
							>
								<option value={null}>No colour</option>
								{#each CATEGORY_COLORS as choice (choice.token)}
									<option value={choice.token}>{choice.label}</option>
								{/each}
							</select>
							<input
								class="category-name-input"
								type="text"
								aria-label="Category name"
								bind:value={draft.name}
								required
							/>
							<span class="category-count">
								{formatNumber(draft.entries)}
								{draft.entries === 1 ? 'entry' : 'entries'}
							</span>
							<button
								class="category-delete"
								type="button"
								title={draft.entries > 0
									? 'Move or delete its entries first, those in the trash too'
									: 'Delete category'}
								aria-label="Delete category"
								disabled={draft.entries > 0}
								onclick={() => deleteDraft(draft)}
							>
								<Icon name="plus" size={13} />
							</button>
						</div>
					{/each}
				</div>
				<button
					class="card-add category-add"
					type="button"
					onclick={() =>
						(drafts = [
							...drafts,
							{
								key: nextKey++,
								id: null,
								name: '',
								color: null,
								entries: 0
							}
						])}
				>
					<span class="plus">+</span><span>Add category</span>
				</button>
				<input type="hidden" name="categories" value={categoriesPayload} />
				<input
					type="hidden"
					name="deleted"
					value={JSON.stringify(deletedCategories.map((row) => row.id))}
				/>
				<div class="settings-actions">
					<button class="btn btn-primary" type="submit">Save categories</button>
				</div>
			</form>
		</div>
	</section>

	<section class="admin-section" class:active={active === 'suggestions'}>
		<UniverseSuggestions
			universeId={data.universe.id}
			entities={data.proposals.entities}
			changes={data.proposals.changes}
			summaries={data.proposals.summaries}
			splits={data.proposals.splits}
			drafts={data.proposals.drafts}
			message={form?.action === 'suggestions' ? (form.message ?? '') : ''}
			done={form?.action === 'suggestions' && 'done' in form ? form.done : ''}
		/>
	</section>

	{#if data.assistantModels}
		<section class="admin-section" class:active={active === 'assistant'}>
			<div class="admin-block">
				{#key data.universe.id}
					<ScopeModels
						level="universe"
						settings={data.assistantModels}
						modelsQuery="universeId={data.universe.id}"
						active={active === 'assistant'}
						saved={form?.action === 'assistant-models' && form.saved}
						error={form?.action === 'assistant-models' && 'message' in form
							? (form.message ?? null)
							: null}
					/>
				{/key}
			</div>
		</section>
	{/if}

	{#if data.voiceSettings}
		<section class="admin-section" class:active={active === 'voice'}>
			<div class="admin-block">
				{#key data.universe.id}
					<ScopeVoice
						level="universe"
						settings={data.voiceSettings}
						active={active === 'voice'}
						error={form?.action === 'voice' && 'message' in form ? (form.message ?? null) : null}
						saved={form?.action === 'voice' && 'saved' in form && form.saved === true}
					/>
				{/key}
			</div>
		</section>
	{/if}

	<section class="admin-section" class:active={active === 'history'}>
		<div class="admin-block">
			<div class="admin-block-head">
				<h2 class="admin-block-title">History</h2>
				<p class="admin-block-sub">
					Every change across every story, character, place, and lore entry in this universe. For a
					single item's history, open it and use its History tab.
				</p>
			</div>
			<div class="revision-filters">
				<span class="revision-filter-label">Filter</span>
				<div class="seg">
					{#each FILTERS as filter (filter.id)}
						<button
							class="seg-btn"
							class:active={data.historyFilter === filter.id}
							aria-pressed={data.historyFilter === filter.id}
							type="button"
							onclick={() => showHistory(filter.id)}
						>
							{filter.label}
						</button>
					{/each}
				</div>
			</div>
			{#if data.timeline.length === 0}
				<div class="empty-state tight">
					<p class="empty-state-text">
						{data.historyFilter === 'all'
							? 'Nothing recorded yet. Changes appear here as you work.'
							: 'No change matches this filter.'}
					</p>
				</div>
			{:else}
				<div class="revision-panel">
					{#each timelineGroups as group (group.label)}
						<div class="revision-group-label">{group.label}</div>
						{#each group.rows as row (row.id)}
							<div class="revision-entry">
								<span
									class="revision-dot"
									class:revision-dot-checkpoint={row.reason === 'checkpoint'}
									class:revision-dot-autosave={row.reason !== 'checkpoint'}
								></span>
								<div class="revision-main">
									<div class="revision-source">
										<span class="pill">
											{KIND_LABELS[row.entityType] ?? row.entityType}
										</span>
										{row.entityName ?? 'Untitled'}
									</div>
									<div class="revision-meta">
										<span class="revision-time">{entryTime(row)}</span>
										<span class="revision-kind">{row.storyTitle ?? 'Universe'}</span>
										{#if row.label}
											<span class="revision-note revision-note-checkpoint">
												"{row.label}"
											</span>
										{:else if row.reason && row.reason !== 'autosave'}
											<span class="revision-note">{row.reason}</span>
										{/if}
									</div>
									{#if row.reason === 'checkpoint'}
										<div class="revision-actions">
											<a class="btn btn-ghost btn-sm" href={previewHref(row)}>Preview</a>
											<button
												class="btn btn-secondary btn-sm"
												type="button"
												disabled={restoring === row.id}
												onclick={() => restoreRow(row)}
											>
												{restoring === row.id ? 'Restoring...' : 'Restore'}
											</button>
										</div>
									{/if}
								</div>
							</div>
						{/each}
					{/each}
					<div class="revision-footer">
						{#if data.timelineCut}The latest {data.timeline.length} are shown.{/if}
						{formatNumber(data.revisionCount)} revisions across this universe
					</div>
				</div>
			{/if}
		</div>
	</section>

	<section class="admin-section" class:active={active === 'export'}>
		<div class="admin-block">
			<div class="admin-block-head">
				<h2 class="admin-block-title">Export universe</h2>
				<p class="admin-block-sub">
					This universe and its stories as they are now, in a single archive. History, the trash,
					review comments, drafts that wait for your answer and Assistant chats are not in it.
				</p>
			</div>
			<p class="danger-row-body">
				A zip of markdown files organised into folders: characters, places, lore, and one folder per
				story, each with YAML front matter and bundled images.
			</p>
			<ExportPanel
				scope="universe"
				targetId={data.universe.id}
				formats={[{ format: 'zip', label: 'markdown archive (.zip)' }]}
				exports={data.exports}
				assetsConfigured={data.assetsConfigured}
			/>
		</div>

		<div class="admin-block" id="import-story">
			<div class="admin-block-head">
				<h2 class="admin-block-title">Import a story</h2>
				<p class="admin-block-sub">
					Bring a manuscript in as a new story in this universe: a Codex export zip, a Word document
					(.docx), an OpenDocument file (.odt), or an EPUB (.epub). You check a preview of what is
					coming before anything is written.
				</p>
			</div>
			<button
				class="btn btn-secondary"
				type="button"
				onclick={() =>
					(importFor = {
						slug: data.universe.slug,
						name: data.universe.name,
						standalone: data.universe.standalone
					})}
			>
				Import a story...
			</button>
		</div>

		<div class="admin-block danger">
			<div class="admin-block-head">
				<h2 class="admin-block-title">Danger zone</h2>
				<p class="admin-block-sub">
					Deleting a universe removes every story, character, place, and lore entry inside it.
				</p>
			</div>
			<div class="danger-row">
				<div class="danger-row-text">
					<h3 class="danger-row-title">Delete this universe</h3>
					<p class="danger-row-body">
						All {formatNumber(data.contents.stories)}
						{data.contents.stories === 1 ? 'story' : 'stories'},
						{formatNumber(data.contents.characters)}
						{data.contents.characters === 1 ? 'character' : 'characters'},
						{formatNumber(data.contents.places)}
						{data.contents.places === 1 ? 'place' : 'places'}, and
						{formatNumber(data.contents.lore)}
						{data.contents.lore === 1 ? 'lore entry' : 'lore entries'} go with it. The universe sits in
						your library's deleted list for {data.trashDays} days, where you can restore it; after that
						everything is deleted for good. Export an archive first if in doubt.
					</p>
				</div>
				<div class="danger-row-actions">
					<form
						method="POST"
						action="?/delete"
						onsubmit={confirmSubmit({
							title: 'Delete this universe and everything in it?',
							body: `You can restore it from the library for ${data.trashDays} days.`,
							confirmLabel: 'Delete universe',
							danger: true
						})}
					>
						<button class="btn btn-danger" type="submit">Delete universe</button>
					</form>
				</div>
			</div>
		</div>
	</section>
</SettingsShell>

<ImportStoryModal universe={importFor} onClose={() => (importFor = null)} />

<style>
	.category-tools,
	.series-move {
		display: inline-flex;
		gap: 1px;
		flex: none;
	}
	.category-tools .icon-btn.turn-up :global(svg),
	.series-move .icon-btn.turn-up :global(svg) {
		transform: rotate(-90deg);
	}
	.category-tools .icon-btn.turn-down :global(svg),
	.series-move .icon-btn.turn-down :global(svg) {
		transform: rotate(90deg);
	}
	.series-card {
		margin-bottom: var(--space-3);
	}
	.series-head {
		display: flex;
		align-items: flex-start;
		gap: var(--space-3);
	}
	.series-description {
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
		white-space: pre-line;
	}
	.series-title {
		font-family: var(--font-serif);
		font-size: var(--text-lg);
		font-weight: 600;
		margin: 0;
	}
	.series-stories {
		list-style: none;
		margin: var(--space-2) 0 0;
		padding: 0;
	}
	.series-add {
		display: flex;
		gap: var(--space-2);
		align-items: center;
		margin-top: var(--space-3);
	}
	.series-add .select {
		width: auto;
		min-width: 0;
		flex: 1;
	}
	.series-loose-title {
		font-size: var(--text-sm);
		font-weight: 600;
		color: var(--text-muted);
		margin: var(--space-5) 0 var(--space-2);
	}
	.series-loose {
		margin: 0;
		padding-left: var(--space-5);
		font-size: var(--text-base);
	}
	.category-color-dot {
		width: 16px;
		height: 16px;
		border-radius: 50%;
		border: 1px solid var(--border);
		flex: none;
	}
	/* The classic "no colour" swatch: a hollow circle with a diagonal slash.
	   The modifier is "no-colour", not "empty", to avoid the global .empty
	   helper (theme.css), whose padding would stretch the swatch into an oval. */
	.category-color-dot.no-colour {
		background: linear-gradient(
			135deg,
			transparent calc(50% - 1px),
			var(--border-strong) calc(50% - 1px),
			var(--border-strong) calc(50% + 1px),
			transparent calc(50% + 1px)
		);
	}
	.category-color-select {
		height: 28px;
		padding: 0 6px;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: var(--bg-inset);
		color: var(--text);
		cursor: pointer;
		flex: none;
	}
	.category-delete {
		display: grid;
		place-items: center;
		width: 24px;
		height: 24px;
		border: 0;
		border-radius: 6px;
		background: none;
		color: var(--text-faint);
		cursor: pointer;
		flex: none;
	}
	.category-delete :global(svg) {
		transform: rotate(45deg);
	}
	.category-delete:hover:not(:disabled) {
		color: var(--danger-ink);
		background: var(--bg-hover);
	}
	.category-delete:disabled {
		opacity: 0.35;
		cursor: default;
	}
	.category-add {
		margin-top: 10px;
		min-height: 42px;
		width: 100%;
		cursor: pointer;
		font-family: inherit;
	}
	.fandom-linked {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		margin: 0 0 var(--space-2);
		font-size: var(--text-sm);
	}
</style>
