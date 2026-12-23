<script lang="ts">
	import type { ResolvedPathname } from '$app/types';
	import { onDestroy, onMount } from 'svelte';
	import { refreshAll } from '$app/navigation';
	import { modLabel } from '#lib/keys';
	import { quickNote, openQuickNote, closeQuickNote } from '#lib/quick-note.svelte';
	import { apiErrorMessage } from '#lib/format';
	import { dropDraftForm, keepDraftForm, readDraftForm } from '#lib/draft-forms';
	import { splitQuickNote } from '#lib/quick-note-draft';

	// The quick-note jot: a small card floating over the editor, opened with
	// Ctrl/Cmd+Alt+N or from the command palette, that saves a thought to the
	// story's notes (attached to the open scene when there is one) and hands
	// focus straight back. The draft survives closing the card unsaved and
	// leaving the page (see draft-forms); only saving or clearing empties it.

	let {
		storyId,
		sceneId = null
	}: {
		// The page keys the card by it: each story has a draft of its own.
		storyId: string;
		// The open scene; a note made while one is open attaches to it.
		sceneId?: string | null;
	} = $props();

	function storedDraft(story: string): string {
		return (
			readDraftForm('quick-note', story, (value) =>
				typeof value === 'string' ? value : undefined
			) ?? ''
		);
	}
	// Set once the writer leaves the story: a save answered later must not touch
	// the card of the page they are on now.
	let gone = false;
	onDestroy(() => (gone = true));

	// The platform's command modifier for the hint line; SSR says Ctrl.
	let mod = $state<'Cmd' | 'Ctrl'>('Ctrl');
	onMount(() => (mod = modLabel()));

	// svelte-ignore state_referenced_locally
	let text = $state(storedDraft(storyId));
	let saving = $state(false);
	let message = $state<string | null>(null);
	// The open scene was trashed: the card offers a story note instead.
	let sceneTrashed = $state(false);
	let savedHref = $state<ResolvedPathname | null>(null);
	let textarea = $state<HTMLTextAreaElement>();
	let restoreTo: HTMLElement | null = null;

	// Focus the jot on open, and hand focus back on close.
	$effect(() => {
		if (quickNote.open) {
			restoreTo = document.activeElement as HTMLElement | null;
			savedHref = null;
			message = null;
			sceneTrashed = false;
			textarea?.focus();
		}
	});

	function close() {
		closeQuickNote();
		restoreTo?.focus?.();
		restoreTo = null;
	}

	async function save(onStory = false) {
		const draft = text.trim();
		if (!draft || saving) return;
		// Read now: the writer may be in another story when the answer comes.
		const noteStoryId = storyId;
		saving = true;
		message = null;
		try {
			const { title, bodyMd } = splitQuickNote(draft);
			let response: Response;
			try {
				response = await fetch('/api/notes', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						storyId: noteStoryId,
						sceneId: onStory ? null : sceneId,
						title,
						bodyMd
					})
				});
			} catch {
				message = 'Could not reach Codex. Your text is still here; try again.';
				return;
			}
			if (!response.ok) {
				sceneTrashed = response.status === 409 && !onStory && sceneId !== null;
				message = await apiErrorMessage(response, 'Could not save the note. Try again.');
				return;
			}
			sceneTrashed = false;
			const data = (await response.json()) as { href: ResolvedPathname };
			text = '';
			// Back in the story before the answer, the writer may have added to it.
			// shortcut: a card opened before the answer still shows the saved text and
			// can save it twice, tell the open card once writers report doubles.
			if (storedDraft(noteStoryId).trim() === draft) dropDraftForm('quick-note', noteStoryId);
			savedHref = data.href;
			// The Notes panel behind the card picks up the new note.
			await refreshAll();
			if (!gone) close();
		} finally {
			saving = false;
		}
	}

	function onWindowKeydown(event: KeyboardEvent) {
		// Mod+Alt+N; code, not key, because Alt changes the typed character on
		// some layouts.
		if ((event.metaKey || event.ctrlKey) && event.altKey && event.code === 'KeyN') {
			event.preventDefault();
			if (quickNote.open) close();
			else openQuickNote();
		}
	}

	function onCardKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			event.preventDefault();
			close();
		} else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			void save();
		}
	}
</script>

<svelte:window onkeydown={onWindowKeydown} />

{#if quickNote.open}
	<section class="quick-note" aria-label="Quick note">
		<header class="qn-head">
			<span class="qn-title">Quick note</span>
			<span class="qn-scope">{sceneId ? 'on this scene' : 'on this story'}</span>
		</header>
		<textarea
			bind:this={textarea}
			bind:value={text}
			class="qn-text"
			rows="4"
			placeholder="Jot it down; the first line becomes the title."
			readonly={saving}
			oninput={(event) => keepDraftForm('quick-note', storyId, event.currentTarget.value)}
			onkeydown={onCardKeydown}></textarea>
		{#if message}
			<p class="qn-error" role="alert">{message}</p>
		{/if}
		<footer class="qn-foot">
			<span class="qn-hint">{mod}+Enter saves, Esc closes.</span>
			<button class="btn btn-sm btn-ghost" type="button" onclick={close}>Close</button>
			{#if sceneTrashed}
				<button
					class="btn btn-sm btn-secondary"
					type="button"
					disabled={saving || !text.trim()}
					onclick={() => save(true)}
				>
					Save as story note
				</button>
			{/if}
			<button
				class="btn btn-sm btn-primary"
				type="button"
				disabled={saving || !text.trim()}
				onclick={() => save()}
			>
				Save note
			</button>
		</footer>
	</section>
{:else if savedHref}
	<div class="quick-note qn-saved" role="status">
		Saved. <a href={savedHref}>Open the note</a>
		<button
			class="qn-dismiss"
			type="button"
			aria-label="Dismiss"
			onclick={() => (savedHref = null)}
		>
			&times;
		</button>
	</div>
{/if}

<style>
	.quick-note {
		position: fixed;
		right: 18px;
		bottom: 18px;
		z-index: 90;
		width: min(340px, calc(100vw - 36px));
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 12px;
		background: var(--bg-elevated);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-lg);
		box-shadow: var(--shadow);
	}
	.qn-head {
		display: flex;
		align-items: baseline;
		gap: 8px;
	}
	.qn-title {
		font-size: var(--text-sm);
		font-weight: 650;
	}
	.qn-scope {
		font-size: var(--text-meta);
		color: var(--text-faint);
	}
	.qn-text {
		width: 100%;
		resize: vertical;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--bg);
		color: var(--text);
		font-family: var(--font-content);
		font-size: var(--text-base);
		line-height: 1.5;
		padding: 8px 10px;
	}
	.qn-text:focus {
		outline: 2px solid color-mix(in oklab, var(--accent) 55%, transparent);
		outline-offset: 1px;
	}
	.qn-error {
		margin: 0;
		font-size: var(--text-meta);
		color: var(--danger-ink);
	}
	.qn-foot {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.qn-hint {
		flex: 1;
		font-size: var(--text-meta);
		color: var(--text-faint);
	}
	.qn-saved {
		flex-direction: row;
		align-items: center;
		font-size: var(--text-sm);
		color: var(--text-muted);
	}
	.qn-saved a {
		color: var(--accent-ink);
	}
	.qn-dismiss {
		margin-left: auto;
		border: 0;
		background: none;
		color: var(--text-faint);
		font-size: 15px;
		cursor: pointer;
		padding: 0 2px;
	}
</style>
