<script lang="ts" module>
	// Re-exported from the shared autosave queue so existing imports stand.
	import type { NotSent, SaveStatus as AutosaveStatus } from '#lib/autosave';
	export type SaveStatus = AutosaveStatus;
</script>

<script lang="ts">
	import { pausedExtension } from '#lib/editor-paused';
	import type { ResolvedPathname } from '$app/types';
	import { onMount, untrack } from 'svelte';
	import { createAutosave, PAGE_HIDE_WAIT_MS } from '#lib/autosave';
	import {
		createSceneSaver,
		SCENE_GONE_NOTICE,
		SCENE_IN_TRASH_NOTICE,
		SceneGoneError,
		SceneInTrashError,
		storedFingerprint,
		watchStoredScene,
		type SceneConflict
	} from '#lib/scene-saver';
	import { textHash } from '#lib/text-hash';
	import { refreshAll } from '$app/navigation';
	import { page } from '$app/state';
	import { editedFields, localCopyKeeper, storedScene } from '#lib/local-copies';
	import { keepSavedScene } from '#lib/offline-copy';
	import { EditorView, keymap } from '@codemirror/view';
	import { Compartment, EditorState, Prec, Transaction } from '@codemirror/state';
	import {
		proseExtensions,
		changeTo,
		commandMarkerExtensions,
		nonPrintingFor,
		showNewerText,
		type EditingMode,
		type MarkVisibility
	} from '#lib/editor';
	import { mentionExtensions, type MentionEntity, type MentionOptions } from '#lib/editor-mentions';
	import { autocompleteExtensions, type AutocompleteMode } from '#lib/editor-autocomplete';
	import { continuationExtensions } from '#lib/editor-continuation';
	import {
		hasPendingUploads,
		imageUploadExtension,
		storedText,
		withoutUndoAdvice
	} from '#lib/editor-images';
	import {
		markerExtensions,
		rebuiltMarkers,
		unsavedChanges,
		type MarkerHandle,
		type SceneMarker
	} from '#lib/editor-markers';
	import { searchScopeChanged, type WiderSearch } from '#lib/editor-search-scope';
	import EditorToolbar from './EditorToolbar.svelte';
	import CoauthorPanel from './CoauthorPanel.svelte';
	import ScenePlayer from './ScenePlayer.svelte';
	import { deviceSpeechAvailable } from '#lib/speech-device';
	import { loadPlayerVoice } from '#lib/speech-server';
	import { partsGiven, withoutCopy, type HeldPart } from '#lib/held-version';
	import ConflictBanner from './ConflictBanner.svelte';
	import { guardConflictLeaving, type ConflictHolding } from '#lib/conflict-leave';
	import FormStatus from './FormStatus.svelte';
	import SelectionMenu from './SelectionMenu.svelte';
	import type { ViewItem } from './ViewMenu.svelte';
	import { MAX_TITLE } from '#lib/record-fields';

	let {
		sceneId,
		storyId,
		title,
		body,
		entities = [],
		mentionOptions = {},
		assistantContinuation = false,
		autocompleteMode = 'popup',
		editingMode = 'markdown',
		spellCheck = 'off',
		writingLanguage = '',
		markers = [],
		markersVersion = null,
		imageUniverseId,
		findText = null,
		findAt = null,
		compact = false,
		editorStyle,
		loreCategories = [],
		onCrossBoundary,
		onCreateEntity,
		onAskAssistant,
		onSplitScene,
		onFocus,
		onCaret,
		storyView,
		viewMenu,
		nonPrintingMarks = 'hidden',
		commandMarkers = 'shown',
		onToggleNonPrinting,
		onToggleCommandMarkers,
		onStatus,
		onConflict,
		widerSearch,
		leaving = false,
		offline = false
	}: {
		sceneId: string;
		// The owning story; continuation posts it so the server can gate and scope.
		storyId: string;
		title: string | null;
		body: string;
		entities?: MentionEntity[];
		// Disambiguation context and the pin callback for shared names.
		mentionOptions?: MentionOptions;
		// When true, Ctrl/Cmd+J asks the Assistant to continue the prose at the
		// cursor (ghost-text, Tab to accept). Off unless the Assistant is live.
		assistantContinuation?: boolean;
		autocompleteMode?: AutocompleteMode;
		editingMode?: EditingMode;
		spellCheck?: 'on' | 'off';
		writingLanguage?: string;
		markers?: SceneMarker[];
		// The fingerprint of the text the markers' anchors count into.
		markersVersion?: string | null;
		// The page is switching to another scene: the text stays on screen but
		// takes no input, so nothing is typed into a scene about to be replaced.
		leaving?: boolean;
		// The offline page: saves are not tried, the text stays on the device
		// for the outbox, which sends it after the changes it may depend on.
		offline?: boolean;
		// The story page's find and replace across the chapter or the story,
		// offered from the find panel.
		widerSearch?: WiderSearch;
		// When set, pasted and dropped images upload into this universe and
		// land as markdown.
		imageUniverseId?: string;
		// Text a search jump arrived with; the first occurrence gets selected.
		findText?: string | null;
		// Character offset an appears-in jump arrived with; the word there
		// gets selected.
		findAt?: number | null;
		// The continuous story view stitches one editor per scene: no title
		// input, no toolbar, and vertical arrows at the edges hand focus to
		// neighbours.
		compact?: boolean;
		// Inline CSS variables that style the writing surface (font, line
		// spacing, default alignment), built by the page from the writer's
		// editor-appearance preferences. Absent in the entity editors, which
		// keep the editor's own typography.
		editorStyle?: string;
		// The universe's categories; with more than one, the selection menu's
		// lore item grows a submenu to pick where the entry files.
		loreCategories?: { id: string; name: string }[];
		onCrossBoundary?: (direction: 'up' | 'down') => void;
		// Create an entity from the right-click selection menu. Resolves to an
		// error message, or null when it worked.
		onCreateEntity?: (
			type: 'character' | 'place' | 'lore_entry',
			name: string,
			categoryId?: string
		) => Promise<string | null>;
		// When set, the selection menu offers an Assistant submenu whose "Ask
		// the Assistant about this" hands the raw selected text over (the page
		// puts it into the chat composer as a reference).
		onAskAssistant?: (text: string) => void;
		// Called with the caret offset whenever the selection or the text
		// changes, so the page can remember where the writer is.
		onCaret?: (sceneId: string, offset: number) => void;
		// When set, the toolbar offers splitting the scene at the cursor.
		onSplitScene?: () => void;
		// The continuous view's shared toolbar acts on whichever stitched
		// editor last took focus; this reports that.
		onFocus?: () => void;
		// Editor-view controls carried on the formatting bar.
		storyView?: { active: boolean; toggleHref: ResolvedPathname };
		// The View dropdown (Edit, Preview, Focus, Print) on the formatting bar.
		viewMenu?: ViewItem[];
		// The prose-view toggles, shared across every editor in the story. The
		// toggle callbacks are only passed where the toolbar is shown (the
		// scene editor); the stitched editors just take the values.
		nonPrintingMarks?: MarkVisibility;
		commandMarkers?: MarkVisibility;
		onToggleNonPrinting?: () => void;
		onToggleCommandMarkers?: () => void;
		onStatus: (status: SaveStatus) => void;
		// A save was refused as a conflict (the server keeps a conflict copy), or
		// this editor's copies were settled: the story's list of them changed.
		onConflict?: () => void;
	} = $props();

	// Autosave fires on a pause, not on every keystroke; the revision history
	// coalesces these so a burst of saves is one timeline entry.
	const SAVE_DEBOUNCE_MS = 1500;

	// Swappable behaviour goes in compartments from day one, so mentions and
	// autocomplete can be reconfigured at runtime in later phases.
	const mentionsCompartment = new Compartment();
	const autocompleteCompartment = new Compartment();
	const markersCompartment = new Compartment();
	const historyCompartment = new Compartment();
	// The toolbar toggles flip these at runtime.
	const nonPrintingCompartment = new Compartment();
	const alignmentCompartment = new Compartment();
	const leavingCompartment = new Compartment();
	// svelte-ignore state_referenced_locally
	let markerHandle: MarkerHandle = markerExtensions(markers, markSelection);
	// Edits since the text the server holds, so a new marker is placed only
	// when the server's anchors count into the text on screen.
	// svelte-ignore state_referenced_locally
	const unsaved = unsavedChanges(body);
	// Bumped when this editor's own save lands with nothing typed since, so
	// new markers waiting on it are placed (see the marker rebuild below).
	let saveSettled = $state(0);

	// Bound from one of two mutually exclusive branches (compact or full),
	// hence the state wrapper.
	let editorEl = $state<HTMLDivElement>();
	// The pane's scroll container (full editor only); the page snapshot
	// reads and restores its position across history navigation.
	let scrollEl = $state<HTMLDivElement>();
	let view: EditorView | undefined;

	// Co-author: a toolbar-opened panel that drafts a passage to a brief, which
	// the writer inserts at the cursor, edits, or discards (see CoauthorPanel).
	// The open state bridges the toolbar toggle and the panel.
	let coauthorOpen = $state(false);
	function toggleCoauthor() {
		coauthorOpen = !coauthorOpen;
	}

	// Listen: the player that reads the scene aloud with the device's voices or
	// the writer's service voice.
	// Offered where the browser has a speech API, which is known after mount, or
	// failing that where the writer has a service voice set up.
	let speechAvailable = $state(false);
	let listenOpen = $state(false);
	let listenButton = $state<HTMLButtonElement>();

	// The editor owns the value after mount; the page keys this component by
	// scene id, so a different scene means a fresh instance.
	// svelte-ignore state_referenced_locally
	let titleValue = $state(title ?? '');
	// Set when a save was refused because the scene changed elsewhere.
	let conflict = $state<SceneConflict | null>(null);
	// Set when edits typed since a refusal could not be sent (offline).
	let notSent = $state<NotSent>(false);
	// Set when a save was refused because the scene is in the trash.
	let inTrash = $state(false);
	// Set when the last save was refused that way: the server kept its text.
	let trashKept = false;
	// Set when a save found the scene deleted for good: nothing keeps the text.
	let gone = $state(false);
	// Counts saves that landed, so a check for newer text can tell one landed
	// while it was out.
	let landed = 0;
	// The writer's own text and title, held after they loaded the newer version.
	// bodyEdited, titleEdited: which of them was changed in this window. Putting
	// the edits back puts back only those; the other window's version of the
	// rest stands.
	let kept = $state<{
		bodyMd: string;
		title: string;
		bodyEdited: boolean;
		titleEdited: boolean;
	} | null>(null);
	// The conflict copies whose text kept holds, and which parts of it each gave
	// (see loadNewer).
	let keptCopies: HeldPart[] = [];
	let tornDown = false;
	// svelte-ignore state_referenced_locally
	const saver = createSceneSaver(
		sceneId,
		body,
		(next) => {
			conflict = next;
			// A held version predates the merge or split too: putting it back
			// would replace the whole scene with part of it (#2706).
			if (next?.partial) kept = null;
			if (next) onConflict?.();
		},
		title ?? null,
		// The offline copy follows what landed (offline-copy.ts).
		(fields) => void keepSavedScene(page.data.user?.id, sceneId, fields).catch(() => {}),
		() => onConflict?.()
	);
	// The check for newer text (see watchStoredScene), set on mount.
	let checkStored = () => {};
	// svelte-ignore state_referenced_locally
	const local = localCopyKeeper<{ bodyMd: string; title: string }>({
		account: page.data.user?.id,
		target: `scene:${sceneId}`,
		snapshot: () =>
			view
				? { data: { bodyMd: storedText(view.state).text, title: titleValue }, ...saver.position() }
				: null
	});
	const autosave = createAutosave({
		local,
		debounceMs: SAVE_DEBOUNCE_MS,
		// Each save would only be refused again until the writer chooses.
		held: () => conflict !== null,
		onPageHideAnswered: () => checkStored(),
		// Once this editor is torn down the pill belongs to the next scene, so a
		// late failure here must not show there. 'saved' still refreshes the tree.
		onStatus: (status) => {
			if (!tornDown || status === 'saved') onStatus(status);
		},
		onSettled: () => {
			if (!tornDown) saveSettled++;
		},
		save: async ({ keepalive }) => {
			if (offline) throw new TypeError('offline: kept on this device');
			if (!view) return;
			const stored = storedText(view.state);
			unsaved.sent(textHash(stored.text), stored.cuts);
			try {
				await saver.save({
					keepalive,
					title: titleValue,
					bodyMd: stored.text,
					// Marker anchors as the editor mapped them through edits.
					markers: markerHandle.anchors(view).map((marker) => ({
						...marker,
						anchorStart: stored.mapPos(marker.anchorStart),
						anchorEnd: stored.mapPos(marker.anchorEnd)
					}))
				});
			} catch (err) {
				trashKept = err instanceof SceneInTrashError;
				if (trashKept && !tornDown) inTrash = true;
				// Kept in the trash after all: an earlier 404's "not saved anywhere" no longer holds.
				if (trashKept) gone = false;
				if (err instanceof SceneGoneError && !tornDown) gone = true;
				throw err;
			}
			landed++;
			inTrash = trashKept = gone = false;
			unsaved.landed();
		}
	});

	// Text this account left unsaved on this device (a reload or crash while
	// offline) goes out again as an edit, built on what it was built on: a
	// change made elsewhere since meets the conflict check.
	// Skipped once the writer has typed here: the copy stays for the next open.
	let restoreSkipped = false;
	async function restoreLocalCopy() {
		const copy = await local.read(() => void restoreLocalCopy());
		// While the page swaps scenes: again if the swap is called off (see below).
		if (copy && leaving) restoreSkipped = true;
		// Typed here already, even if saved: an older copy must not go over it.
		if (!copy || !view || tornDown || leaving || autosave.hasUnsaved() || autosave.edits() > 0)
			return;
		if (typeof copy.data.bodyMd !== 'string' || typeof copy.data.title !== 'string') return;
		const before = storedText(view.state).text;
		// A save of this text or title its page never heard back about may have
		// landed, and newer ones been saved on top of it: then it is not put back.
		const stored =
			!offline && (copy.data.bodyMd !== before || copy.data.title.trim() !== titleValue.trim())
				? await storedScene(sceneId, copy)
				: null;
		if (leaving) restoreSkipped = true;
		if (
			!view ||
			tornDown ||
			leaving ||
			autosave.hasUnsaved() ||
			autosave.edits() > 0 ||
			storedText(view.state).text !== before
		)
			return;
		const { bodyMd, title: keptTitle } = editedFields(
			copy,
			{ bodyMd: before, title: titleValue },
			stored ?? {}
		);
		// Unless the server already holds it (a page-hide save that landed).
		if (bodyMd !== storedText(view.state).text || keptTitle !== titleValue) {
			view.dispatch({ changes: changeTo(view.state, bodyMd) });
			// A filtered dispatch would leave the copy as the only place its text is.
			if (storedText(view.state).text !== view.state.toText(bodyMd).toString()) return;
			saver.resume(copy);
			titleValue = keptTitle;
			scheduleSave();
			local.writeNow();
		}
		local.drop(copy);
	}

	// Swap in the newer text. The edits made here are held, to put back; the
	// server kept them when it refused them (refused-edits, shown in History).
	// Both wait while the page swaps the scene: the paused editor would drop
	// the swap-in, and the save would then overwrite the newer text.
	let settling = false;
	async function loadNewer() {
		if (!view || !conflict || leaving || settling) return;
		settling = true;
		try {
			// Edits typed since the refusal go out first: refused, the server
			// keeps them with this window's other refused versions (shown in
			// History). If they could not be sent, nothing is loaded.
			const delivered = await autosave.settle();
			if (!view || leaving) return;
			if (!conflict) {
				// They were taken (the writer undid the change that clashed, such
				// as a title edit): the scene holds this text, so the older text
				// the notice reported must not replace it.
				notSent = false;
				return;
			}
			notSent = delivered ? false : autosave.notSentReason();
			if (!delivered) return;
			markError = null;
			// Part of the scene is not held to put back: its copy waits on the
			// story's list to copy from.
			if (conflict.partial) {
				showServerText(view, conflict);
				return;
			}
			// On a second load, the held version keeps what it held; a part it
			// did not change but the writer has changed since is held now.
			const now = editedHere();
			// The copies whose text the held version holds: the newest, for the
			// parts it gave the held version (all of them on a first load).
			const newest = saver.copies().at(-1);
			if (!kept) keptCopies = [];
			const gave = partsGiven(kept, now);
			if (newest && (gave.body || gave.title)) keptCopies.push({ id: newest, ...gave });
			kept = !kept
				? now
				: {
						bodyMd: kept.bodyEdited ? kept.bodyMd : now.bodyMd,
						bodyEdited: kept.bodyEdited || now.bodyEdited,
						title: kept.titleEdited ? kept.title : now.title,
						titleEdited: kept.titleEdited || now.titleEdited
					};
			saver.holdCopies();
			showServerText(view, conflict);
		} finally {
			settling = false;
		}
	}

	// The held version replaces the newer one, which stays in History. Words
	// typed since Load newer version go out first, or they would be replaced unsent.
	async function putBack() {
		if (!view || !kept || leaving || settling) return;
		settling = true;
		try {
			const delivered = await autosave.settle();
			// A save refused again shows its own conflict; the held version waits.
			if (!view || !kept || leaving || conflict) return;
			notSent = delivered ? false : autosave.notSentReason();
			if (!delivered) return;
			const mine = kept;
			kept = null;
			markError = null;
			if (mine.titleEdited) titleValue = mine.title;
			if (mine.bodyEdited) showNewerText(view, mine.bodyMd, historyCompartment);
			saver.keepMine();
			scheduleSave();
			void autosave.flush();
		} finally {
			settling = false;
		}
	}

	// Undo history is cleared (see showNewerText), so nothing from before can
	// be undone onto the other window's words.
	// The bases take the text as stored, \r\n and all, since the server
	// checks its fingerprint; the editor shows it with plain newlines.
	function showServerText(view: EditorView, newer: SceneConflict) {
		saver.adopt(newer.bodyMd, newer.title);
		titleValue = newer.title ?? '';
		showNewerText(view, newer.bodyMd, historyCompartment);
		lostImages = lostImages.map(withoutUndoAdvice);
		unsaved.reset(textHash(newer.bodyMd));
		swaps++;
		// What is shown now is what the server holds: nothing to save.
		autosave.discard();
	}

	function keepMine() {
		if (!view || !conflict || conflict.partial || leaving) return;
		notSent = false;
		// The text or title not changed here is not the writer's to keep: the
		// other window's stands, so new words or a rename made there are not
		// undone (the same rule as notes and entries, see keptFields).
		const newer = conflict;
		const { titleEdited, bodyEdited } = editedHere();
		saver.keepMine(newer.bodyMd, newer.title);
		if (!titleEdited) titleValue = newer.title ?? '';
		if (!bodyEdited) {
			showNewerText(view, newer.bodyMd, historyCompartment);
			lostImages = lostImages.map(withoutUndoAdvice);
			unsaved.reset(textHash(newer.bodyMd));
			swaps++;
		}
		markError = null;
		void autosave.flush();
	}
	// The writer's text and title, and which of them were changed in this
	// window. An image still uploading counts as a change to the text, so
	// taking the other window's text does not drop it.
	function editedHere() {
		const bodyMd = view ? storedText(view.state).text : '';
		return {
			bodyMd,
			title: titleValue,
			bodyEdited: saver.bodyEdited(bodyMd) || (view ? hasPendingUploads(view.state) : false),
			titleEdited: saver.titleEdited(titleValue)
		};
	}

	// An edit after a hand-over (keepOnDevice) is not on the device yet.
	const scheduleSave = () => {
		handedOver = false;
		autosave.schedule();
	};
	// The writer's own version waits for their choice, or is held to put back.
	const holding = (): ConflictHolding => (conflict ? 'conflict' : kept ? 'kept' : null);
	const holdsOwnVersion = () => holding() !== null;
	// The story page asks about unsaved text itself; the offline page does not.
	// svelte-ignore state_referenced_locally
	guardConflictLeaving('scene', holding, autosave, offline ? { local } : undefined);

	// Why the last Ctrl/Cmd+Alt+M made no marker; cleared by the next edit.
	let markError = $state<string | null>(null);
	// Images that finished uploading but could not be added. Kept until the
	// writer dismisses them, so the next keystroke does not hide them.
	let lostImages = $state<string[]>([]);
	// Bumped when the newer text from another window replaces this editor's.
	let swaps = 0;
	const CHANGED_ELSEWHERE =
		'This scene was changed in another window. Choose which version to keep, then mark the words again.';
	const LOADED_NEWER =
		'This scene was changed in another window and now shows the newer version. Select the words and mark them again.';
	const WAIT_FOR_IMAGE =
		'This scene was changed in another window. Wait for the image to finish uploading, then mark the words again.';

	// A new marker's anchors must count into the text the server holds. The
	// prose is flushed first, and the selection is then mapped onto the text
	// this editor last saved (the writer can keep typing meanwhile, and a save
	// can fail). The server refuses the marker when it holds another text by
	// then, and sends that text. With nothing here waiting to save, it was
	// changed elsewhere (another window, the review centre, find and replace)
	// and there is nothing to lose: the editor shows it and the writer marks
	// again. A save is never forced, since an idle editor's text may be the
	// older one. Otherwise the mark is tried once more after the waiting save,
	// which reports a conflict if there is one. While the scene was changed in
	// another window and this editor has edits of its own, nothing is marked
	// until the writer picks a version. The page data refresh then re-renders
	// the highlights.
	async function markSelection(from: number, to: number) {
		markError = null;
		if (conflict) {
			markError = CHANGED_ELSEWHERE;
			return;
		}
		const pinned = unsaved.pin(from, to);
		const started = swaps;
		// Whether the text changed under this mark, and if so, says what to do:
		// choose a version, or mark again on the newer text already on screen
		// (another mark or Load newer version brought it in).
		const overtaken = () => {
			const why = conflict ? CHANGED_ELSEWHERE : swaps !== started ? LOADED_NEWER : null;
			if (why) markError = why;
			return why !== null;
		};
		// Set when the newer text could not be shown because an image is still
		// uploading, which marking again cannot get past.
		let uploading = false;
		try {
			for (let attempt = 0; attempt < 2; attempt++) {
				await autosave.flush();
				if (overtaken()) return;
				uploading = false;
				const anchor = pinned.at();
				if (!anchor) {
					markError = 'These words are not saved yet. Mark them once the scene has saved.';
					return;
				}
				const response = await fetch(`/api/scenes/${sceneId}/markers`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						anchorStart: anchor.from,
						anchorEnd: anchor.to,
						baseHash: unsaved.version
					})
				}).catch(() => null);
				if (response?.ok) {
					await refreshAll();
					return;
				}
				if (response?.status !== 409) break;
				const newer = (await response.json().catch(() => null)) as SceneConflict | null;
				if (overtaken()) return;
				// Nothing here is waiting to save, so the newer text replaces only
				// what this editor already stored.
				if (
					view &&
					newer &&
					typeof newer.bodyMd === 'string' &&
					textHash(newer.bodyMd) !== unsaved.version &&
					!autosave.hasUnsaved() &&
					!leaving
				) {
					uploading = hasPendingUploads(view.state);
					if (!uploading) {
						showServerText(view, newer);
						markError = LOADED_NEWER;
						return;
					}
				}
			}
			markError = uploading ? WAIT_FOR_IMAGE : 'The TODO marker could not be made. Try again.';
		} finally {
			pinned.release();
		}
	}

	// At the visual top or bottom of this editor, vertical arrows hand
	// focus to the neighbouring scene instead of dying at the edge. High
	// precedence, because the default keymap consumes an edge ArrowDown to
	// record its goal column and would eat the first press.
	function boundaryKeymap() {
		if (!onCrossBoundary) return [];
		const cross = (forward: boolean) => (view: EditorView) => {
			const range = view.state.selection.main;
			if (!range.empty) return false;
			const moved = view.moveVertically(range, forward);
			if (moved.head !== range.head) return false;
			onCrossBoundary!(forward ? 'down' : 'up');
			return true;
		};
		return Prec.high(
			keymap.of([
				{ key: 'ArrowDown', run: cross(true) },
				{ key: 'ArrowUp', run: cross(false) }
			])
		);
	}

	// Where the writer was, for the page's history snapshot: the browser
	// back button then returns to the same scroll position and caret
	// instead of the top of the scene.
	export function getViewPosition(): { anchor: number; scroll: number } | null {
		if (!view) return null;
		return { anchor: view.state.selection.main.head, scroll: scrollEl?.scrollTop ?? 0 };
	}

	// Set once the writer does anything in this editor (types, clicks, moves
	// the caret, focuses it), or once a place has been put back.
	let placeSettled = false;

	// Puts the caret back where the writer left the scene on an earlier visit
	// and scrolls it into view. Only a freshly opened editor the writer has not
	// touched yet, and only once: it never moves the caret mid-writing.
	// Selection only, no text change, and no focus.
	export function resumeAt(offset: number) {
		if (!view || placeSettled) return;
		placeSettled = true;
		const anchor = Math.min(offset, view.state.doc.length);
		view.dispatch({
			selection: { anchor },
			effects: EditorView.scrollIntoView(anchor, { y: 'center' })
		});
	}

	export function restoreViewPosition(position: { anchor: number; scroll: number }) {
		placeSettled = true;
		if (!view) return;
		// Clamped: the text may have changed under the history entry.
		view.dispatch({ selection: { anchor: Math.min(position.anchor, view.state.doc.length) } });
		if (scrollEl) scrollEl.scrollTop = position.scroll;
	}

	// For splitting at the cursor: where the caret is, the fingerprint of the
	// text it is in (the server refuses the split if the stored text differs),
	// and a way to land the pending autosave first.
	export function cursorOffset(): { offset: number; length: number; baseHash: string } | null {
		if (!view) return null;
		const stored = storedText(view.state);
		return {
			offset: stored.mapPos(view.state.selection.main.head),
			length: stored.text.length,
			baseHash: textHash(stored.text)
		};
	}

	export async function flushSave(): Promise<void> {
		await autosave.flush();
		// A page-hide save still on its way (a page back from the back-forward
		// cache) is waited for briefly too, so the leave guard does not count it
		// lost; past that it still counts as unsaved, as before.
		await autosave.pageHideSettled(PAGE_HIDE_WAIT_MS);
	}

	// Whether any words are not yet stored: an edit waiting in the debounce
	// window, a failed save, or one still on its way. The page uses this to
	// flush before navigating away, so a quick scene round-trip never reloads
	// stale prose and a save that fails late is not lost with the editor.
	export function isDirty(): boolean {
		return autosave.hasUnsaved();
	}

	// Whether a save was refused as a conflict and the edits wait for the
	// writer's choice, or are held after loading the newer version: the
	// conflict guard asks before leaving, with the same test.
	export function holdsConflict(): boolean {
		return holdsOwnVersion();
	}

	// Sends edits held on a conflict, so the server keeps them as a conflict
	// copy before the page remounts this editor; false when they could not be sent.
	export async function sendHeld(): Promise<boolean> {
		if (!conflict) return true;
		const delivered = await autosave.settle();
		// The page's message names no scene: this banner says whose edits were not sent.
		if (!delivered && conflict) notSent = autosave.notSentReason();
		return delivered;
	}

	// The conflict copies that hold this editor's held edits, the newest
	// (holding them as sendHeld last sent them) last; none when none is held.
	export function heldCopies(): string[] {
		return conflict ? saver.copies() : [];
	}

	// The writer kept the scene's version over the copies that hold these
	// edits (sent with sendHeld): the editor takes the scene's text, which
	// settles them and ends the conflict, and does not send its edits again
	// as it closes, which would make a copy wait for a choice again.
	export function dropHeld() {
		if (view && conflict) showServerText(view, conflict);
	}

	// The writer kept the scene's version over copy id: the parts of the held
	// version that copy gave are let go, so Put back cannot bring them back, and
	// the held version with them once nothing of it is left. Other copies wait
	// for their own choice (#2719).
	export function dropKept(id: string) {
		kept = withoutCopy(kept, keptCopies, id);
	}

	export function keptInTrash(): boolean {
		return trashKept;
	}

	export function isUploading(): boolean {
		return view ? hasPendingUploads(view.state) : false;
	}

	// Closing the tab asks first while words or an image are not yet stored.
	function warnBeforeUnload(event: BeforeUnloadEvent) {
		if (handedOver) return;
		if (isUploading()) event.preventDefault();
		else autosave.warnBeforeUnload(event);
	}

	// Writes the text to this device now, for the offline page to hand over:
	// once it is there, leaving needs no warning (the next page restores it).
	// 'busy': the writer kept typing through every write; try again on a pause.
	let handedOver = false;
	export async function keepOnDevice(): Promise<boolean | 'busy'> {
		// An edit typed during the wait is not in that write: written again, a few times at most.
		for (let tries = 0; tries < 5; tries++) {
			const edits = autosave.edits();
			local.writeNow();
			const kept = await local.kept();
			if (!kept || edits === autosave.edits()) return (handedOver = kept);
		}
		return 'busy';
	}

	// The continuous view's shared formatting toolbar runs its commands on
	// this view when this editor holds the caret.
	export function getView(): EditorView | undefined {
		return view;
	}

	// Inserts text at the caret, like the coauthor panel's Insert does; the
	// Assistant tab uses it to drop a chat reply into the scene.
	export function insertAtCursor(text: string) {
		if (!view || !text || leaving) return;
		const head = view.state.selection.main.head;
		view.dispatch({
			changes: { from: head, insert: text },
			selection: { anchor: head + text.length },
			scrollIntoView: true
		});
		scheduleSave();
		view.focus();
	}

	// The current selection's text, or null when nothing is selected. The
	// Assistant tab's /rewrite command reads it to rewrite the chosen passage.
	export function getSelectionText(): string | null {
		if (!view) return null;
		const { from, to } = view.state.selection.main;
		if (from === to) return null;
		return view.state.sliceDoc(from, to);
	}

	// Puts text in place of the selected passage, which must still be `original`
	// (trimmed; the space around it in the selection stays). False when it is
	// not. The /rewrite affordance drops its rewrite in with it.
	export function replaceSelection(text: string, original: string): boolean {
		if (!view || !text || leaving) return false;
		const { from, to } = view.state.selection.main;
		const selected = view.state.sliceDoc(from, to);
		if (selected.trim() !== original) return false;
		const start = from + selected.indexOf(original);
		view.dispatch({
			changes: { from: start, to: start + original.length, insert: text },
			selection: { anchor: start + text.length },
			scrollIntoView: true
		});
		scheduleSave();
		view.focus();
		return true;
	}

	// Lets the page place the caret when focus crosses a scene boundary.
	export function focusEdge(edge: 'start' | 'end') {
		if (!view) return;
		view.focus();
		view.dispatch({
			selection: { anchor: edge === 'start' ? 0 : view.state.doc.length },
			scrollIntoView: true
		});
	}

	// Checking a marker off elsewhere (or creating one) changes the set of
	// ids; rebuild the highlights. Markers the editor already shows keep their
	// own mapped positions, which are newer than the server's. New ones are
	// placed only once the text on screen is the one their anchors count into,
	// with nothing typed since (see rebuiltMarkers); until then they wait for
	// this editor's save to land. The server maps them through that save, so
	// the markers are then read again, once for each pair of texts, and fit as
	// they are. Same-set updates keep the editor's positions as they are.
	const idSet = (ids: string[]) => [...ids].sort().join(',');
	let refreshedFor = '';
	$effect(() => {
		void saveSettled;
		const incoming = idSet(markers.map((marker) => marker.id));
		const settled = unsaved.settledFrom(markersVersion);
		const current = idSet(markerHandle.ids);
		if (!view || incoming === current) return;
		const rebuilt = rebuiltMarkers(markers, markerHandle.anchors(view), markerHandle.ids, settled);
		const next = idSet(rebuilt.map((marker) => marker.id));
		if (next !== current) {
			markerHandle = markerExtensions(rebuilt, markSelection);
			view.dispatch({ effects: markersCompartment.reconfigure(markerHandle.extension) });
		}
		// Some wait, though this editor's save has landed with nothing typed
		// since: their anchors count into an older text, so read them again.
		const pair = `${markersVersion}>${unsaved.version}`;
		if (next !== incoming && unsaved.settledFrom(unsaved.version) && refreshedFor !== pair) {
			refreshedFor = pair;
			void refreshAll();
		}
	});

	// The toolbar's view toggles, flipped from any editor in the story; each
	// editor reconfigures its own compartment to match. The prop is read before
	// the view guard so it is tracked even on the first (pre-mount) run.
	$effect(() => {
		const extension = nonPrintingFor(nonPrintingMarks);
		if (!view) return;
		view.dispatch({ effects: nonPrintingCompartment.reconfigure(extension) });
	});
	$effect(() => {
		const extension = pausedExtension(leaving);
		if (!view) return;
		view.dispatch({ effects: leavingCompartment.reconfigure(extension) });
	});
	// A scene switch called off leaves this editor in place: the copy it skipped goes back now.
	$effect(() => {
		if (leaving || !restoreSkipped) return;
		restoreSkipped = false;
		untrack(() => void restoreLocalCopy());
	});
	$effect(() => {
		const extension = commandMarkerExtensions(commandMarkers);
		if (!view) return;
		view.dispatch({ effects: alignmentCompartment.reconfigure(extension) });
	});
	// Moving the scene into or out of a chapter updates an open find panel's
	// chapter button.
	$effect(() => {
		widerSearch?.hasChapter();
		if (!view) return;
		view.dispatch({ effects: searchScopeChanged.of(null) });
	});

	// A search jump selects the first occurrence of the text it arrived
	// with, so the match is visible rather than somewhere off-screen.
	function applyFind() {
		if (!findText || !view) return;
		const at = view.state.doc.toString().toLowerCase().indexOf(findText.toLowerCase());
		if (at < 0) return;
		view.dispatch({
			selection: { anchor: at, head: at + findText.length },
			scrollIntoView: true
		});
		view.focus();
	}

	// An appears-in jump lands on a mention's offset; select the word there.
	// Clamped, because the text may have moved since the index was built.
	function applyFindAt() {
		if (findAt === null || !view) return;
		const at = Math.min(findAt, view.state.doc.length);
		const word = view.state.wordAt(at);
		view.dispatch({
			selection: word ? { anchor: word.from, head: word.to } : { anchor: at },
			scrollIntoView: true
		});
		view.focus();
	}

	// Reapply when the jump target changes on an already-open scene. On a
	// fresh mount these run before onMount has created the view, so they bail
	// here and the selection is applied from onMount instead (view is a plain
	// variable, not reactive, so assigning it does not re-run an effect).
	$effect(() => {
		applyFind();
	});
	$effect(() => {
		applyFindAt();
	});

	// Pinning a shared name or creating an entity changes the underlines at
	// once: the page data refresh delivers new pins or entities, and the
	// mentions compartment reloads. The whole entity counts, since the hover
	// card shows its summary, details and colour, and autocomplete offers it.
	function mentionFingerprint() {
		return JSON.stringify([mentionOptions.pins ?? {}, entities]);
	}
	let appliedMentions = mentionFingerprint();
	$effect(() => {
		const incoming = mentionFingerprint();
		if (!view || incoming === appliedMentions) return;
		appliedMentions = incoming;
		view.dispatch({
			effects: [
				mentionsCompartment.reconfigure(mentionExtensions(entities, mentionOptions)),
				autocompleteCompartment.reconfigure(autocompleteExtensions(entities, autocompleteMode))
			]
		});
	});

	// The right-click selection menu: quick formatting plus create-from-
	// selection. Only an actual selection hijacks the native menu, so the
	// browser's spelling suggestions stay reachable on a plain caret click.
	// The handler sits on the pane wrapper rather than the prose column, so
	// the margins around the centered text behave like the text itself.
	let selectionMenu = $state<{
		x: number;
		y: number;
		name: string;
		raw: string;
		keyboard: boolean;
	} | null>(null);

	function onPaneContextMenu(event: MouseEvent) {
		if (view) openSelectionMenu(event, view);
	}

	function openSelectionMenu(event: MouseEvent, editor: EditorView): boolean {
		const range = editor.state.selection.main;
		if (range.empty) return false;
		const raw = editor.state.sliceDoc(range.from, range.to);
		const name = raw.replace(/\s+/g, ' ').trim();
		if (!name) return false;
		event.preventDefault();
		selectionMenu = {
			x: Math.min(event.clientX, window.innerWidth - 240),
			y: Math.min(event.clientY, window.innerHeight - 230),
			name,
			raw,
			// The menu key fires contextmenu at (0, 0).
			keyboard: event.clientX === 0 && event.clientY === 0
		};
		return true;
	}

	function closeSelectionMenu() {
		selectionMenu = null;
	}

	// Leaving the title field commits the rename at once instead of waiting
	// out the debounce, so a rename right before a reload is already saved.
	const flushTitle = autosave.flushSoon;

	onMount(() => {
		speechAvailable = !compact && deviceSpeechAvailable();
		if (!compact && !speechAvailable) {
			loadPlayerVoice(sceneId)
				.then(({ service }) => {
					if (service && !tornDown) speechAvailable = true;
				})
				.catch(() => {});
		}
		// The page keys the editor by scene, so this one stays on its scene.
		const mountedSceneId = sceneId;
		view = new EditorView({
			parent: editorEl,
			state: EditorState.create({
				doc: body,
				extensions: [
					...proseExtensions({
						label: 'Scene text',
						placeholder: 'Start writing...',
						onDocChanged: scheduleSave,
						editingMode,
						spellCheck: { enabled: spellCheck === 'on', language: writingLanguage },
						nonPrintingMarks,
						commandMarkers,
						compartments: {
							nonPrinting: nonPrintingCompartment,
							alignment: alignmentCompartment,
							history: historyCompartment
						},
						// Read through the prop each time, so the page can change it.
						widerSearch: widerSearch
							? {
									hasChapter: () => widerSearch?.hasChapter() ?? false,
									open: (scope, query) => widerSearch?.open(scope, query)
								}
							: undefined
					}),
					mentionsCompartment.of(mentionExtensions(entities, mentionOptions)),
					autocompleteCompartment.of(autocompleteExtensions(entities, autocompleteMode)),
					markersCompartment.of(markerHandle.extension),
					leavingCompartment.of(pausedExtension(leaving)),
					assistantContinuation && storyId ? continuationExtensions(storyId) : [],
					boundaryKeymap(),
					EditorView.updateListener.of((update) => {
						if (
							update.docChanged ||
							(update.focusChanged && update.view.hasFocus) ||
							update.transactions.some((tr) => tr.annotation(Transaction.userEvent))
						) {
							placeSettled = true;
						}
						if (onCaret && (update.selectionSet || update.docChanged)) {
							onCaret(mountedSceneId, update.state.selection.main.head);
						}
						if (!update.docChanged) return;
						unsaved.record(update.changes);
						markError = null;
					}),
					onFocus
						? EditorView.updateListener.of((update) => {
								if (update.focusChanged && update.view.hasFocus) onFocus();
							})
						: [],
					imageUniverseId
						? imageUploadExtension(
								imageUniverseId,
								(message) => {
									lostImages = [...lostImages, message];
								},
								(message) => {
									const at = lostImages.indexOf(message);
									if (at !== -1) lostImages = lostImages.filter((_, i) => i !== at);
								}
							)
						: []
				]
			})
		});
		// Apply any jump the scene mounted with: the find effects already ran
		// (and bailed) before the view existed, and will not re-run on their own.
		applyFind();
		applyFindAt();
		// A title typed before hydration reaches titleValue through bind:value,
		// but its input event fired before the handler was attached. The field has
		// autocomplete off, so form restoration cannot put stale text there.
		if (titleValue !== (title ?? '')) scheduleSave();
		if (findText || findAt !== null) placeSettled = true;
		const watcher = watchStoredScene(mountedSceneId, {
			idle: () =>
				!!view &&
				!leaving &&
				!settling &&
				!conflict &&
				// Refused only for the trash: still asks whether the scene is back.
				(!autosave.hasUnsaved() || trashKept) &&
				!hasPendingUploads(view.state),
			version: () => `${landed}:${swaps}`,
			known: () => storedFingerprint(titleValue, view ? storedText(view.state).text : ''),
			inTrash: (trashed) => {
				inTrash = trashed;
				// Back from the trash: the refused text goes out again, as a save.
				if (!trashed && trashKept) {
					trashKept = false;
					void autosave.flush();
				}
			},
			show: (stored) => {
				// Never over text still to be saved.
				if (autosave.hasUnsaved()) return;
				if (view && (saver.bodyEdited(stored.bodyMd) || saver.titleEdited(stored.title))) {
					showServerText(view, stored);
				}
			}
		});
		checkStored = () => void watcher.check();
		void restoreLocalCopy();
		return () => {
			watcher.stop();
			// Last-chance flush so navigating away does not lose the tail edit.
			tornDown = true;
			void autosave.teardown().then(() => {
				view?.destroy();
				view = undefined;
			});
		};
	});
</script>

{#snippet lostImagesNotice()}
	{#if lostImages.length > 0}
		<div class="lost-images" role="alert">
			{#each lostImages as message, i (i)}
				<p class="field-hint lost-images-text">{message}</p>
			{/each}
			<button class="btn btn-sm btn-secondary" type="button" onclick={() => (lostImages = [])}>
				Dismiss
			</button>
		</div>
	{/if}
{/snippet}

{#if compact}
	<div
		class="editor compact"
		class:is-leaving={leaving}
		role="presentation"
		style={editorStyle}
		oncontextmenu={onPaneContextMenu}
	>
		{#if conflict}
			<ConflictBanner
				onLoadNewer={loadNewer}
				onKeepMine={keepMine}
				partial={conflict.partial}
				{notSent}
				paused={leaving}
			/>
		{:else if kept}
			<ConflictBanner
				onPutBack={putBack}
				{notSent}
				onDismiss={() => {
					kept = null;
					saver.releaseHeld();
				}}
				paused={leaving}
			/>
		{/if}
		<FormStatus
			error={gone ? SCENE_GONE_NOTICE : inTrash ? SCENE_IN_TRASH_NOTICE : markError}
			live
		/>
		{@render lostImagesNotice()}
		<div class="editor-cm" bind:this={editorEl}></div>
	</div>
{:else}
	<!-- The prototype's editor frame: a full-width toolbar pinned to the
	     pane top, with the centered prose column scrolling underneath. -->
	<div class="md-editor">
		<EditorToolbar
			view={() => view}
			{onSplitScene}
			{storyView}
			{viewMenu}
			nonPrintingActive={nonPrintingMarks === 'shown'}
			{onToggleNonPrinting}
			commandMarkersActive={commandMarkers === 'shown'}
			{onToggleCommandMarkers}
			onCoauthor={assistantContinuation && storyId ? toggleCoauthor : undefined}
			coauthorActive={coauthorOpen}
			onListen={speechAvailable ? () => (listenOpen = !listenOpen) : undefined}
			listenActive={listenOpen}
			bind:listenButton
		/>
		{#if listenOpen}
			<ScenePlayer
				{sceneId}
				getText={() => (view ? storedText(view.state).text : '')}
				saveFirst={autosave.flush}
				language={writingLanguage}
				onClose={() => {
					listenOpen = false;
					listenButton?.focus();
				}}
			/>
		{/if}
		{#if coauthorOpen}
			<CoauthorPanel
				getView={() => view}
				{storyId}
				{sceneId}
				onInserted={scheduleSave}
				onClose={() => (coauthorOpen = false)}
				paused={leaving}
			/>
		{/if}
		<div
			class="editor-scroll"
			role="presentation"
			bind:this={scrollEl}
			oncontextmenu={onPaneContextMenu}
		>
			<div class="editor" class:is-leaving={leaving} style={editorStyle}>
				{#if conflict}
					<ConflictBanner
						onLoadNewer={loadNewer}
						onKeepMine={keepMine}
						partial={conflict.partial}
						{notSent}
						paused={leaving}
					/>
				{:else if kept}
					<ConflictBanner
						onPutBack={putBack}
						{notSent}
						onDismiss={() => {
							kept = null;
							saver.releaseHeld();
						}}
						paused={leaving}
					/>
				{/if}
				<input
					class="editor-title-input"
					type="text"
					placeholder="Untitled scene"
					autocomplete="off"
					maxlength={MAX_TITLE}
					bind:value={titleValue}
					readonly={leaving}
					oninput={scheduleSave}
					onchange={flushTitle}
				/>
				<FormStatus
					error={gone ? SCENE_GONE_NOTICE : inTrash ? SCENE_IN_TRASH_NOTICE : markError}
					live
				/>
				{@render lostImagesNotice()}
				<div class="editor-cm" bind:this={editorEl}></div>
			</div>
		</div>
	</div>
{/if}

<svelte:window onpagehide={autosave.flushOnPageHide} onbeforeunload={warnBeforeUnload} />

{#if selectionMenu}
	<SelectionMenu
		menu={selectionMenu}
		getView={() => view}
		{onCreateEntity}
		{onAskAssistant}
		{loreCategories}
		onClose={closeSelectionMenu}
	/>
{/if}

<style>
	.lost-images {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 12px;
		margin-bottom: 8px;
	}
	.lost-images-text {
		color: var(--danger-ink);
		margin: 0;
	}
	.editor-title-input {
		width: 100%;
		border: 0;
		background: none;
		color: var(--text);
		font-family: var(--font-content);
		font-size: 32px;
		font-weight: 600;
		letter-spacing: -0.015em;
		padding: 0 0 14px;
		outline: none;
	}
	.editor-title-input::placeholder {
		color: var(--text-faint);
	}
	/* Dims at once and drops the caret, so it is plain that typing is paused. */
	.editor.is-leaving {
		opacity: 0.55;
		cursor: progress;
		transition: opacity 0.1s ease;
	}
	.editor.is-leaving :global(.cm-cursorLayer) {
		visibility: hidden;
	}
	.editor.compact :global(.editor-cm) {
		min-height: 0;
	}
</style>
