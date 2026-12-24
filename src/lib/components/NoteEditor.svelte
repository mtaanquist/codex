<script lang="ts">
	import { onMount } from 'svelte';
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
	import { guardConflictLeaving } from '#lib/conflict-leave';

	let {
		note,
		onStatus
	}: {
		note: { id: string; title: string | null; bodyMd: string };
		onStatus: (status: SaveStatus) => void;
	} = $props();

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
						data: noteFields(title, view.state.doc.toString()),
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
			await saver.save({
				keepalive,
				fields: noteFields(title, bodyMd),
				body: { title, bodyMd }
			});
		}
	});
	const scheduleSave = autosave.schedule;
	guardConflictLeaving('note', flow.holding, autosave, { local });

	// Same contract as SceneEditor's, for the checkpoint form.
	export async function flushSave(): Promise<void> {
		await autosave.flush();
		await autosave.pageHideSettled(PAGE_HIDE_WAIT_MS);
	}
	export function isDirty(): boolean {
		return autosave.hasUnsaved();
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
				doc: note.bodyMd,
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
		if (title !== (note.title ?? '')) scheduleSave();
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
			void autosave.teardown().then(() => {
				view?.destroy();
				view = undefined;
			});
		};
	});
</script>

<svelte:window onpagehide={autosave.flushOnPageHide} onbeforeunload={autosave.warnBeforeUnload} />

<div class="detail">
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
	<div class="detail-head">
		<input
			class="detail-title-input"
			type="text"
			placeholder="Untitled note"
			aria-label="Note title"
			autocomplete="off"
			maxlength={MAX_TITLE}
			bind:value={title}
			oninput={scheduleSave}
		/>
	</div>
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
</style>
