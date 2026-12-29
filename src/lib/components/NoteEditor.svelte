<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import { page } from '$app/state';
	import { localCopyKeeper, type LocalKeeper } from '#lib/local-copies';
	import { EditorView } from '@codemirror/view';
	import { Compartment, EditorState } from '@codemirror/state';
	import { proseExtensions, showNewerText } from '#lib/editor';
	import { createAutosave, PAGE_HIDE_WAIT_MS, type SaveStatus } from '#lib/autosave';
	import { createRecordSaver, restoreLocalCopy } from '#lib/record-saver';
	import { MAX_TITLE, noteFields, noteFieldsText, type NoteFields } from '#lib/record-fields';
	import { RecordConflict } from '#lib/record-conflict.svelte';
	import ConflictBanner from './ConflictBanner.svelte';
	import { conflictLeaveQuestion, guardConflictLeaving } from '#lib/conflict-leave';
	import { cursorElsewhere, noteSaves } from '#lib/notes-card.svelte';
	import { askConfirm } from '#lib/confirm.svelte';
	import type { NewNote } from '#lib/wire-types';

	let {
		note,
		onStatus,
		card = false,
		create = null,
		prefill = '',
		onCreated,
		tools
	}: {
		note: { id: string; title: string | null; bodyMd: string };
		onStatus: (status: SaveStatus) => void;
		// In the notes card: small, with its tools beside the title. The card
		// outlives the page, so going to another one does not close the note.
		card?: boolean;
		// A note not stored yet, made by its first save once it holds something.
		create?: NewNote | null;
		// Text the new note starts with, not saved anywhere yet.
		prefill?: string;
		onCreated?: () => void;
		tools?: Snippet;
	} = $props();

	// svelte-ignore state_referenced_locally
	let created = !create;
	// Whose note this is: another account may be signed in by the time it is made.
	const account = page.data.user?.id;
	// What the first save adds. Not a state proxy: the device copy cannot hold one.
	const creating = () => (created ? {} : { create: $state.snapshot(create) });

	const SAVE_DEBOUNCE_MS = 800;

	let editorEl: HTMLDivElement;
	let view: EditorView | undefined;
	// The editor owns the values after mount; the page keys this component by
	// note id, so a different note means a fresh instance.
	// svelte-ignore state_referenced_locally
	let title = $state(note.title ?? '');
	// Set as the editor goes: a copy read late is not put into it.
	let tornDown = false;
	const flow = new RecordConflict<NoteFields>(() => ({
		saver,
		autosave,
		shown: () => (view && !tornDown ? noteFields(title, view.state.doc.toString()) : null),
		show,
		held,
		local
	}));
	// svelte-ignore state_referenced_locally
	const saver = createRecordSaver<NoteFields>({
		url: `/api/notes/${note.id}`,
		initial: noteFields(note.title, note.bodyMd),
		text: noteFieldsText,
		onConflict: (stored) => (flow.conflict = stored)
	});
	// svelte-ignore state_referenced_locally
	const local = localCopyKeeper<NoteFields>({
		account: page.data.user?.id,
		target: `note:${note.id}`,
		snapshot: () =>
			view
				? {
						// With what makes a new note, so the outbox can make it too.
						data: { ...noteFields(title, view.state.doc.toString()), ...creating() },
						base: saver.saved(),
						...saver.position()
					}
				: null
	});
	// svelte-ignore state_referenced_locally
	const held: LocalKeeper<NoteFields> = localCopyKeeper({
		account: page.data.user?.id,
		target: `note:${note.id}:held`,
		snapshot: () => flow.heldCopy()
	});
	const autosave = createAutosave({
		local,
		debounceMs: SAVE_DEBOUNCE_MS,
		// Each save would only be refused again until the writer chooses.
		held: () => flow.conflict !== null,
		onStatus: (status) => {
			if (status === 'saved') flow.saved();
			onStatus(status);
		},
		save: async ({ keepalive }) => {
			if (!view) return;
			const bodyMd = view.state.doc.toString();
			// Typed and taken out again before a save: nothing to make a note of.
			if (!created && !title.trim() && !bodyMd.trim()) return;
			await saver.save({
				keepalive,
				fields: noteFields(title, bodyMd),
				body: { title, bodyMd, ...(created ? {} : { account, ...creating() }) }
			});
			if (created) return;
			created = true;
			onCreated?.();
		}
	});
	const scheduleSave = autosave.schedule;
	// svelte-ignore state_referenced_locally
	if (!card) guardConflictLeaving('note', flow.holding, autosave, { local });

	// Same contract as SceneEditor's, for the checkpoint form.
	export async function flushSave(): Promise<void> {
		await autosave.flush();
		await autosave.pageHideSettled(PAGE_HIDE_WAIT_MS);
	}
	export function isDirty(): boolean {
		return autosave.hasUnsaved();
	}

	// For the card, as guardConflictLeaving does for a page: asks before text that
	// is neither saved nor kept on this device goes.
	export function mayClose(): true | Promise<boolean> {
		return !autosave.hasUnsaved() || askToClose();
	}
	async function askToClose(): Promise<boolean> {
		if (autosave.isDirty()) local.writeNow();
		if (await local.kept()) return true;
		const sent = (await autosave.settle()) || autosave.notSentReason();
		if (!autosave.hasUnsaved()) return true;
		return askConfirm(conflictLeaveQuestion('note', flow.holding() ?? 'kept', sent));
	}

	export function focusText() {
		view?.focus();
	}
	export function focusEnd() {
		if (!view) return;
		view.focus();
		view.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: true });
	}

	const historyCompartment = new Compartment();
	// Undo history is cleared with the text (see showNewerText), or undo would bring
	// the replaced version back and save it.
	function show(fields: NoteFields) {
		title = fields.title ?? '';
		if (view && view.state.doc.toString() !== fields.bodyMd)
			showNewerText(view, fields.bodyMd, historyCompartment);
	}

	onMount(() => {
		view = new EditorView({
			parent: editorEl,
			state: EditorState.create({
				doc: prefill || note.bodyMd,
				// In the card the writer adds to the note, also when it is focused later.
				selection: { anchor: card ? (prefill || note.bodyMd).length : 0 },
				extensions: proseExtensions({
					label: 'Note text',
					placeholder: 'Jot anything: ideas, threads to pull, things to remember...',
					onDocChanged: scheduleSave,
					compartments: { history: historyCompartment }
				})
			})
		});
		// A title typed into the server-rendered field before hydration reaches
		// `title` through bind:value, but its input event fired before the
		// handler was attached, so nothing scheduled a save for it. The field has autocomplete off, so
		// browser form restoration cannot put stale text there to be saved.
		if (title !== (note.title ?? '') || prefill) scheduleSave();
		if (card && !cursorElsewhere()) focusEnd();
		void restoreLocalCopy({
			local,
			saver,
			autosave,
			text: noteFieldsText,
			// Not once torn down: a copy read late stays for the next open.
			shown: () => (view && !tornDown ? noteFields(title, view.state.doc.toString()) : null),
			show
		});
		void flow.restoreHeld();
		return () => {
			tornDown = true;
			held.release();
			// Last-chance flush so navigating away does not lose the tail edit.
			const gone = autosave.teardown().then(() => {
				view?.destroy();
				view = undefined;
			});
			if (autosave.edits() === 0) return;
			// With the one before, when it was left and opened again quickly.
			const before = noteSaves[note.id];
			noteSaves[note.id] = Promise.all([before, gone, autosave.pageHideSettled(PAGE_HIDE_WAIT_MS)]);
		};
	});
</script>

<svelte:window onpagehide={autosave.flushOnPageHide} onbeforeunload={autosave.warnBeforeUnload} />

{#snippet head()}
	<div class="detail-head" class:card-head={card}>
		<input
			class="detail-title-input"
			type="text"
			placeholder={create ? 'New note' : 'Untitled note'}
			aria-label="Note title"
			autocomplete="off"
			maxlength={MAX_TITLE}
			bind:value={title}
			oninput={scheduleSave}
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
