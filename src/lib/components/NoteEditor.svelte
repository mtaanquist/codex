<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import { page } from '$app/state';
	import type { EditorView } from '@codemirror/view';
	import type { SaveStatus } from '#lib/autosave';
	import { openNoteSession, type OpenedNote } from '#lib/note-session.svelte';
	import { MAX_TITLE } from '#lib/record-fields';
	import ConflictBanner from './ConflictBanner.svelte';
	import { conflictLeaveQuestion, guardConflictLeaving } from '#lib/conflict-leave';
	import { cursorElsewhere } from '#lib/notes-card.svelte';
	import { askConfirm } from '#lib/confirm.svelte';
	import type { NewNote } from '#lib/wire-types';

	let {
		note,
		onStatus,
		card = false,
		create = null,
		prefill = '',
		onCreated,
		onTaken,
		tools
	}: {
		note: OpenedNote;
		onStatus: (status: SaveStatus) => void;
		// In the notes card: small, with its tools beside the title. The card
		// outlives the page, so going to another one does not close the note.
		card?: boolean;
		// A note not stored yet, made by its first save once it holds something.
		create?: NewNote | null;
		// Text the new note starts with, not saved anywhere yet.
		prefill?: string;
		onCreated?: () => void;
		// The note is now shown somewhere else.
		onTaken?: () => void;
		tools?: Snippet;
	} = $props();

	// The note as this window has it; the page keys this component by note id, so
	// a different note means a fresh instance.
	// svelte-ignore state_referenced_locally
	const session = openNoteSession(note, { account: page.data.user?.id, create, prefill });
	const { autosave, flow } = session;
	// It can be moved before it is made.
	$effect.pre(() => {
		if (create) session.create = create;
	});
	$effect(() => onStatus(session.status));

	let editorEl: HTMLDivElement;
	let view: EditorView | undefined;
	// Unsaved text needs no question here: the note goes on saving after it is left.
	// svelte-ignore state_referenced_locally
	if (!card) guardConflictLeaving('note', flow.holding, autosave);

	// Same contract as SceneEditor's, for the checkpoint form.
	export const flushSave = () => session.flush();
	export function isDirty(): boolean {
		return autosave.hasUnsaved();
	}

	// For the card: asks before text that is neither saved nor kept on this device
	// goes.
	export function mayClose(): true | Promise<boolean> {
		return !autosave.hasUnsaved() || askToClose();
	}
	// The edits the writer agreed to lose. The note can still stay open, and more
	// be typed.
	let givenUp: number | null = null;
	async function askToClose(): Promise<boolean> {
		if (autosave.isDirty()) session.local.writeNow();
		if (await session.local.kept()) return true;
		const sent = (await autosave.settle()) || autosave.notSentReason();
		if (!autosave.hasUnsaved()) return true;
		const leave = await askConfirm(conflictLeaveQuestion('note', flow.holding() ?? 'kept', sent));
		if (leave) givenUp = autosave.edits();
		return leave;
	}

	export function focusText() {
		view?.focus();
	}
	export function focusEnd() {
		view?.focus();
		toEnd();
	}
	function toEnd() {
		view?.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: true });
	}

	onMount(() => {
		if (onCreated) session.onCreated = onCreated;
		const shown = (view = session.attach(editorEl, onTaken));
		if (card) {
			toEnd();
			if (!cursorElsewhere()) view.focus();
		}
		return () => {
			if (givenUp === autosave.edits()) session.drop();
			session.detach(shown);
		};
	});
</script>

{#snippet head()}
	<div class="detail-head" class:card-head={card}>
		<input
			class="detail-title-input"
			type="text"
			placeholder={create ? 'New note' : 'Untitled note'}
			aria-label="Note title"
			autocomplete="off"
			maxlength={MAX_TITLE}
			bind:value={session.title}
			oninput={autosave.schedule}
		/>
		{@render tools?.()}
	</div>
{/snippet}

{#if card}{@render head()}{/if}
<div class="detail" class:card>
	{#if flow.conflict}
		<ConflictBanner
			noun="note"
			onLoadNewer={flow.loadNewer}
			onKeepMine={flow.keepMine}
			notSent={flow.notSent}
		/>
	{:else if flow.kept}
		<ConflictBanner
			noun="note"
			onPutBack={flow.putBack}
			onDismiss={flow.dismiss}
			notSent={flow.notSent}
		/>
	{/if}
	{#if !card}{@render head()}{/if}
	<div class="editor-cm" bind:this={editorEl}></div>
</div>

<style>
	.detail-title-input {
		flex: 1;
		min-width: 0;
		border: 0;
		background: none;
		color: var(--text);
		font-size: 24px;
		font-weight: 650;
		letter-spacing: -0.015em;
		outline: none;
	}
	.detail-title-input::placeholder {
		color: var(--text-faint);
	}
	.editor-cm {
		min-height: 320px;
		padding: 4px 0 12px;
	}
	.detail.card {
		width: auto;
		max-width: none;
		margin: 0;
		padding: 10px 14px;
		overflow-y: auto;
	}
	.card .editor-cm {
		min-height: 120px;
		padding: 0;
	}
	.card .editor-cm :global(.cm-content) {
		font-size: 15.5px;
		line-height: 1.6;
	}
	.card-head .detail-title-input {
		font-size: 13.5px;
		letter-spacing: 0;
	}
</style>
