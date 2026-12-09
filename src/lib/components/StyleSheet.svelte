<script lang="ts">
	// The "Style sheet" section of a story's or a universe's settings: the
	// writer's list of word decisions, which review, copyedit and the pattern
	// pass check the text against. On a story, the universe's sheet also
	// applies, shown read-only below it; the story's entries win where the two
	// differ.
	import { untrack } from 'svelte';
	import FormStatus from '#lib/components/FormStatus.svelte';
	import { enhance } from '#lib/enhance';
	import { autosaveSubmit, autosubmitForm, ownAction } from '#lib/autosave-form';
	import { MAX_STYLE_SHEET, normaliseNotes } from '#lib/assistant-preferences';

	let {
		level,
		sheet,
		inherited = null,
		standalone = false,
		saved = false,
		error = null
	}: {
		level: 'story' | 'universe';
		sheet: string | null;
		// The universe's sheet, for a story.
		inherited?: string | null;
		// A standalone story, or the universe that holds them.
		standalone?: boolean;
		saved?: boolean;
		error?: string | null;
	} = $props();

	// Read once (the page keys this component by story or universe), so a
	// save's refresh cannot write over newer typing.
	const initial = untrack(() => sheet ?? '');
	// Counted as the server counts it. The field has no maxlength: a browser
	// would cut a long paste in silence, where the server refuses it and keeps
	// what was typed in the field.
	let length = $state(normaliseNotes(initial)?.length ?? 0);
	const fromUniverse = $derived(normaliseNotes(inherited));
	const id = (key: string) => `${level}-style-sheet-${key}`;
</script>

<div class="admin-block-head">
	<h2 class="admin-block-title">Style sheet</h2>
	<p class="admin-block-sub">
		{#if level === 'universe' && standalone}
			How words are written in your standalone stories: spellings of names and made-up words,
			hyphens, capital letters, and which spelling to use where there is a choice. A story can add
			its own list.
		{:else if level === 'universe'}
			How words are written in this universe: spellings of names and made-up words, hyphens, capital
			letters, and which spelling to use where there is a choice. A story can add its own list.
		{:else}
			How words are written in this story: spellings of names and made-up words, hyphens, capital
			letters, and which spelling to use where there is a choice.
		{/if}
	</p>
</div>
<!-- Each page's own form style: story sections sit in a card, universe ones do not. -->
{#if level === 'universe'}
	{@render body()}
{:else}
	<div class="settings-group">{@render body()}</div>
{/if}

{#snippet body()}
	<form
		method="POST"
		action={ownAction('saveStyleSheet')}
		use:enhance={autosaveSubmit}
		onchange={autosubmitForm}
	>
		<div class="field">
			<label for={id('text')}>Word list</label>
			<textarea
				id={id('text')}
				class="input"
				name="styleSheet"
				rows="10"
				value={initial}
				oninput={(e) => (length = normaliseNotes(e.currentTarget.value)?.length ?? 0)}></textarea>
			<p class="field-hint">
				One entry per line, for example "firebolt, one word", "the Order, capital O" or "grey, not
				gray". Reviews check your text against this list. Up to {MAX_STYLE_SHEET} characters ({length}
				used).
				{#if level === 'story' && fromUniverse}
					The {standalone ? 'list for all your standalone stories' : "universe's list"} below also applies.
					Where the two lists differ, this story's list wins.
				{/if}
			</p>
		</div>
		{#if level === 'story' && fromUniverse}
			<div class="field">
				<label for={id('universe')}>
					{standalone
						? 'Also applies: the list for all your standalone stories'
						: "Also applies: the universe's list"}
				</label>
				<textarea id={id('universe')} class="input" rows="6" readonly value={fromUniverse}
				></textarea>
				<p class="field-hint">
					{standalone
						? 'Set in the settings for all your standalone stories.'
						: "Set in the universe's settings."} You can change it there.
				</p>
			</div>
		{/if}
		<div class="settings-actions">
			<FormStatus {error} success={saved ? 'Saved.' : null} />
		</div>
	</form>
{/snippet}
