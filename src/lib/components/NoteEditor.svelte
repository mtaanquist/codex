<script lang="ts">
	import { onMount } from 'svelte';
	import { EditorView } from '@codemirror/view';
	import { EditorState } from '@codemirror/state';
	import { proseExtensions } from '#lib/editor';
	import { createAutosave, type NotSent, type SaveStatus } from '#lib/autosave';
	import { createRecordSaver } from '#lib/record-saver';
	import {
		holdEdits,
		keptFields,
		noteFields,
		noteFieldsText,
		type HeldEdits,
		type NoteFields
	} from '#lib/record-fields';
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
	// The stored note, when a save was refused because it changed elsewhere.
	let conflict = $state<NoteFields | null>(null);
	// Set when edits typed since a refusal could not be sent (offline).
	let notSent = $state<NotSent>(false);
	// The writer's own version, held after they loaded the newer one (see
	// holdEdits).
	let kept = $state<HeldEdits<NoteFields> | null>(null);
	// svelte-ignore state_referenced_locally
	const saver = createRecordSaver<NoteFields>({
		url: `/api/notes/${note.id}`,
		initial: noteFields(note.title, note.bodyMd),
		text: noteFieldsText,
		onConflict: (stored) => (conflict = stored)
	});
	const autosave = createAutosave({
		debounceMs: SAVE_DEBOUNCE_MS,
		// Each save would only be refused again until the writer chooses.
		held: () => conflict !== null,
		onStatus: (status) => onStatus(status),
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
	guardConflictLeaving('note', () => (conflict ? 'conflict' : kept ? 'kept' : null), autosave);

	function show(fields: NoteFields) {
		title = fields.title ?? '';
		if (view && view.state.doc.toString() !== fields.bodyMd)
			view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: fields.bodyMd } });
	}

	let settling = false;
	async function loadNewer() {
		if (!view || !conflict || settling) return;
		settling = true;
		try {
			// Edits typed since the refusal go out first: refused, the server
			// keeps them with this window's other refused versions (shown in
			// History). If they could not be sent, nothing is loaded.
			const delivered = await autosave.settle();
			// No conflict left: those edits were taken, so nothing loads.
			if (!view || !conflict) {
				notSent = false;
				return;
			}
			notSent = delivered ? false : autosave.notSentReason();
			if (!delivered) return;
			// A second load keeps the writer's own version, not the newer one
			// shown since.
			kept = holdEdits(kept, noteFields(title, view.state.doc.toString()), saver.base());
			const stored = conflict;
			saver.adopt(stored);
			show(stored);
			// What is shown now is what the server holds: nothing to save.
			autosave.discard();
		} finally {
			settling = false;
		}
	}

	function keepMine() {
		if (!conflict) return;
		notSent = false;
		// A field not changed here is not the writer's to keep: the other
		// window's stands, so a rename made there is not undone.
		if (view)
			show(keptFields(noteFields(title, view.state.doc.toString()), saver.base(), conflict));
		saver.keepMine(conflict);
		scheduleSave();
		void autosave.flush();
	}

	// The held version replaces the newer one, which stays in History. Only
	// the fields changed in this window go back; the rest stay as shown.
	function putBack() {
		if (!kept || !view) return;
		show(keptFields(kept.mine, kept.base, noteFields(title, view.state.doc.toString())));
		kept = null;
		saver.keepMine();
		scheduleSave();
		void autosave.flush();
	}

	onMount(() => {
		view = new EditorView({
			parent: editorEl,
			state: EditorState.create({
				doc: note.bodyMd,
				extensions: proseExtensions({
					label: 'Note text',
					placeholder: 'Jot anything: ideas, threads to pull, things to remember...',
					onDocChanged: scheduleSave
				})
			})
		});
		// A title typed into the server-rendered field before hydration reaches
		// `title` through bind:value, but its input event fired before the
		// handler was attached, so nothing scheduled a save for it. The field has autocomplete off, so
		// browser form restoration cannot put stale text there to be saved.
		if (title !== (note.title ?? '')) scheduleSave();
		return () => {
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
	{#if conflict}
		<ConflictBanner noun="note" onLoadNewer={loadNewer} onKeepMine={keepMine} {notSent} />
	{:else if kept}
		<ConflictBanner noun="note" onPutBack={putBack} onDismiss={() => (kept = null)} />
	{/if}
	<div class="detail-head">
		<input
			class="detail-title-input"
			type="text"
			placeholder="Untitled note"
			autocomplete="off"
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
