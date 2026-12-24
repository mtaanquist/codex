<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { page } from '$app/state';
	import { localCopyKeeper, storedScene, unedited } from '#lib/local-copies';
	import { keepSavedScene } from '#lib/offline-copy';
	import { EditorView } from '@codemirror/view';
	import { Compartment, EditorState } from '@codemirror/state';
	import ReviewSceneHead from './ReviewSceneHead.svelte';
	import ReviewMarginRail from './ReviewMarginRail.svelte';
	import ReviewSelectionToolbar from './ReviewSelectionToolbar.svelte';
	import EditorToolbar from './EditorToolbar.svelte';
	import ConflictBanner from './ConflictBanner.svelte';
	import { guardConflictLeaving } from '#lib/conflict-leave';
	import type { ViewItem } from './ViewMenu.svelte';
	import {
		changeTo,
		commandMarkerExtensions,
		nonPrintingFor,
		proseExtensions,
		showNewerText,
		type MarkVisibility
	} from '#lib/editor';
	import { mentionExtensions, type MentionEntity } from '#lib/editor-mentions';
	import { landsWhilePaused, pausedExtension } from '#lib/editor-paused';
	import {
		anchorsAsShown,
		buildReviewMarks,
		remapReviewMarks,
		removeReviewMarks,
		reviewMarksExtension,
		setReviewMarksOn,
		type ReviewMarksHandle
	} from '#lib/editor-review-marks';
	import { createAutosave, PAGE_HIDE_WAIT_MS, type NotSent, type SaveStatus } from '#lib/autosave';
	import {
		createSceneSaver,
		MAX_BASE_HASHES,
		SCENE_GONE_NOTICE,
		SCENE_IN_TRASH_NOTICE,
		SceneGoneError,
		SceneInTrashError,
		watchStoredScene,
		type SceneConflict
	} from '#lib/scene-saver';
	import FormStatus from './FormStatus.svelte';
	import { textHash } from '#lib/text-hash';
	import { showsText, storedOffset, toLf } from '#lib/line-endings';
	import {
		toggleCommandMarkers as toggleCommandMarkersView,
		toggleNonPrintingMarks
	} from '#lib/editor-view';
	import {
		nudgeMarkers,
		isWholeSceneNote,
		insertionFits,
		changeOverTyping,
		isServerChange,
		authorColor,
		suggestionAuthor,
		threadAuthor,
		type RailMarker,
		type ReviewFilter,
		type ReviewSuggestion,
		type ReviewThread
	} from '#lib/review-ui';

	let {
		scene,
		chapterTitle,
		threads,
		suggestions,
		filter,
		focusedId,
		setFocused,
		canSuggest,
		entities,
		mentionMembers,
		mentionPins,
		entityHref,
		nonPrintingMarks = 'hidden',
		commandMarkers = 'shown',
		editorStyle,
		viewMenu,
		onStartComment,
		onStartSuggest,
		onStatus = () => {},
		paused = false
	}: {
		scene: { id: string; title: string | null; bodyMd: string };
		chapterTitle: string;
		threads: ReviewThread[];
		suggestions: ReviewSuggestion[];
		filter: ReviewFilter;
		focusedId: string | null;
		setFocused: (id: string | null) => void;
		canSuggest: boolean;
		// The editor view toggles, shared with the Write editor and persisted per
		// user; mirrored locally so a toggle takes effect at once.
		nonPrintingMarks?: MarkVisibility;
		commandMarkers?: MarkVisibility;
		// The writer's editor-appearance CSS variables (font, line spacing,
		// default alignment), so the review centre matches the Write editor.
		// Absent for guest reviewers, who keep the default typography.
		editorStyle?: string;
		// The View dropdown (Edit, Preview, Focus, Print), the same as the Write
		// toolbar.
		viewMenu?: ViewItem[];
		entities: MentionEntity[];
		mentionMembers: string[];
		mentionPins: Record<string, string>;
		// Where a mention's hover card links to Plan view; null for reviewers.
		entityHref: ((entity: MentionEntity) => string) | null;
		onStartComment: (sel: { start: number; end: number; text: string }) => void;
		onStartSuggest: (sel: { start: number; end: number; text: string }) => void;
		// Save feedback for the app bar, same contract as SceneEditor's.
		onStatus?: (status: SaveStatus) => void;
		// Set while the page saves and then replaces the scene (a merge or
		// duplicate); the editor takes no typing until it is done.
		paused?: boolean;
	} = $props();

	// Autosave fires on a pause, not every keystroke; revisions coalesce a burst.
	const SAVE_DEBOUNCE_MS = 1500;

	let editorEl = $state<HTMLDivElement>();
	let docEl = $state<HTMLElement>();
	let view: EditorView | undefined;
	let handle: ReviewMarksHandle | undefined;

	// The last body the editor took from the server, so an external change (an
	// accepted suggestion rewrites the prose) is told apart from the author's
	// own typing. Seeded from the initial prop on purpose.
	// svelte-ignore state_referenced_locally
	let appliedBody = scene.bodyMd;
	// The scene.bodyMd the sync below last saw. Only a new value is the server's
	// change: a save moves appliedBody on while the prop stays stale until the
	// page data reloads, and a focus or filter change must not then put the
	// stale text back.
	// svelte-ignore state_referenced_locally
	let seenBody = scene.bodyMd;
	// The fingerprints of every text the editor has held as the server's this
	// session, so a reload that read the scene before a later save landed
	// does not put the older text back over the writer's.
	// Plain bookkeeping, not rendered.
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	const heldBodies = new Set<string>();
	function settle(body: string) {
		appliedBody = body;
		heldBodies.add(textHash(body));
	}
	settle(appliedBody);

	// Set when a save was refused because the scene changed elsewhere.
	let conflict = $state<SceneConflict | null>(null);
	// Set when edits typed since a refusal could not be sent (offline).
	let notSent = $state<NotSent>(false);
	// Set when a save was refused because the scene is in the trash.
	let inTrash = $state(false);
	// Set when a save found the scene deleted for good: nothing keeps the text.
	let gone = $state(false);
	// svelte-ignore state_referenced_locally
	const saver = createSceneSaver(
		scene.id,
		scene.bodyMd,
		(next) => {
			conflict = next;
			// A held version predates the merge or split too (#2706).
			if (next?.partial) kept = null;
		},
		undefined,
		// The offline copy follows what landed (offline-copy.ts).
		(fields) => void keepSavedScene(page.data.user?.id, scene.id, fields).catch(() => {})
	);
	// The texts of the latest saves, by fingerprint, so a change the server made
	// on top of a save still on its way can be found against that text. As
	// many as the saver may count as the server's.
	// Plain bookkeeping, not rendered.
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	const sentBodies = new Map<string, string>();
	function sent(body: string) {
		sentBodies.set(textHash(body), body);
		if (sentBodies.size > MAX_BASE_HASHES) sentBodies.delete(sentBodies.keys().next().value!);
	}
	// The review centre's own copy, apart from the Write pane's, which also
	// keeps the title.
	// svelte-ignore state_referenced_locally
	const local = localCopyKeeper<{ bodyMd: string }>({
		account: page.data.user?.id,
		target: `review:${scene.id}`,
		snapshot: () =>
			view ? { data: { bodyMd: view.state.doc.toString() }, ...saver.position() } : null
	});
	const autosave = createAutosave({
		local,
		debounceMs: SAVE_DEBOUNCE_MS,
		// Each save would only be refused again until the writer chooses.
		held: () => conflict !== null,
		onStatus: (status) => onStatus(status),
		save: async ({ keepalive }) => {
			if (!view) return;
			const body = view.state.doc.toString();
			// No markers field: the review centre does not load scene markers,
			// and the endpoint leaves the stored anchors untouched when it is
			// absent.
			sent(body);
			// No title: the review centre does not edit it, and the stored one
			// may have been renamed since this page loaded.
			try {
				await saver.save({ keepalive, bodyMd: body });
			} catch (err) {
				if (err instanceof SceneInTrashError) {
					inTrash = true;
					// Kept in the trash after all: an earlier 404's "not saved anywhere" no longer holds.
					gone = false;
				}
				if (err instanceof SceneGoneError) gone = true;
				throw err;
			}
			inTrash = gone = false;
			// What we just persisted is now the server's truth, so the external
			// sync below does not mistake it for someone else's change.
			settle(body);
		}
	});

	// Text this account left unsaved on this device goes out again as an edit,
	// built on what it was built on (see SceneEditor's restoreLocalCopy).
	// Set as the editor goes: a copy read late is not put into it.
	let tornDown = false;
	let restoreSkipped = false;
	async function restoreLocalCopy() {
		const copy = await local.read(() => void restoreLocalCopy());
		// While typing is paused: again once it is not (see below).
		if (copy && paused) restoreSkipped = true;
		// Typed here already, even if saved: an older copy must not go over it.
		if (!copy || !view || tornDown || paused || autosave.hasUnsaved() || autosave.edits() > 0)
			return;
		const { bodyMd } = copy.data;
		if (typeof bodyMd !== 'string') return;
		// A copy that changed nothing would only meet a newer text as a conflict.
		const now = view.state.doc.toString();
		// Nor one whose save landed after all (see SceneEditor's restoreLocalCopy).
		const edited = bodyMd !== now && !unedited(copy.baseHashes, bodyMd, now);
		const landed = edited && (await storedScene(scene.id, copy))?.landed === true;
		if (paused) restoreSkipped = true;
		if (
			!view ||
			tornDown ||
			paused ||
			autosave.hasUnsaved() ||
			autosave.edits() > 0 ||
			view.state.doc.toString() !== now
		)
			return;
		if (edited && !landed) {
			view.dispatch({ changes: changeTo(view.state, bodyMd) });
			// A filtered dispatch would leave the copy as the only place its text is.
			if (view.state.doc.toString() !== view.state.toText(bodyMd).toString()) return;
			saver.resume(copy);
			local.writeNow();
		}
		local.drop(copy);
	}

	// The writer's own text, held after they loaded the newer version.
	let kept = $state<string | null>(null);

	// Swap in the newer text. The edits made here are held, to put back; the
	// server kept them when it refused them (refused-edits, shown in History).
	let settling = false;
	async function loadNewer() {
		if (!view || !conflict || paused || settling) return;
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
			if (paused) return;
			notSent = delivered ? false : autosave.notSentReason();
			if (!delivered) return;
			// A second conflict must not replace the writer's own version with
			// the newer one shown since. Part of the scene is not held to put
			// back: its copy waits on the story's list to copy from.
			if (!conflict.partial) {
				kept ??= view.state.doc.toString();
				saver.holdCopies();
			}
			const newer = conflict.bodyMd;
			saver.adopt(newer);
			settle(newer);
			// Undo history goes with it (see showNewerText), or undo would bring the
			// replaced version back and save it.
			showNewerText(view, newer, historyCompartment);
			// What is shown now is what the server holds: nothing to save.
			autosave.discard();
		} finally {
			settling = false;
		}
	}

	// The held text replaces the newer one, which stays in History. Words
	// typed since Load newer version go out first, or they would be replaced unsent.
	async function putBack() {
		if (!view || kept === null || paused || settling) return;
		settling = true;
		try {
			const delivered = await autosave.settle();
			// A save refused again shows its own conflict; the held version waits.
			if (!view || kept === null || paused || conflict) return;
			notSent = delivered ? false : autosave.notSentReason();
			if (!delivered) return;
			const mine = kept;
			kept = null;
			showNewerText(view, mine, historyCompartment);
			saver.keepMine();
			autosave.schedule();
			void autosave.flush();
		} finally {
			settling = false;
		}
	}

	function keepMine() {
		if (!conflict || conflict.partial || paused) return;
		notSent = false;
		heldBodies.add(textHash(conflict.bodyMd));
		saver.keepMine(conflict.bodyMd);
		void autosave.flush();
	}
	// True while the doc is being replaced with the server's text.
	let syncingFromServer = false;
	const scheduleSave = () => {
		if (!syncingFromServer) autosave.schedule();
	};
	guardConflictLeaving(
		'scene',
		() => (conflict ? 'conflict' : kept !== null ? 'kept' : null),
		autosave,
		{ local }
	);

	// Same contract as SceneEditor's, so the page can land pending saves before
	// an action that reads the stored text.
	export async function flushSave(): Promise<void> {
		await autosave.flush();
		// Briefly, so the leave guard does not count a page-hide save lost.
		await autosave.pageHideSettled(PAGE_HIDE_WAIT_MS);
	}
	export function isDirty(): boolean {
		return autosave.hasUnsaved();
	}

	// View toggles, mirrored locally and persisted for the user the same way the
	// Write editor does, so the choice carries between the two.
	// svelte-ignore state_referenced_locally
	let nonPrinting = $state<MarkVisibility>(nonPrintingMarks);
	// svelte-ignore state_referenced_locally
	let commands = $state<MarkVisibility>(commandMarkers);
	const nonPrintingCompartment = new Compartment();
	const alignmentCompartment = new Compartment();
	const historyCompartment = new Compartment();
	const pausedCompartment = new Compartment();

	function toggleNonPrinting() {
		nonPrinting = toggleNonPrintingMarks(nonPrinting);
	}
	function toggleCommandMarkers() {
		commands = toggleCommandMarkersView(commands);
	}

	// Folds suggestions the server just accepted into the live document, at
	// their anchors as mapped through any typing the author has done meanwhile.
	// Without this the editor only learns of an accept when the page data
	// reloads, and an autosave of the still-old document in that window (or of
	// unsaved edits from before the accept) would silently overwrite the
	// accepted text. Applied one at a time in the server's order, so a later
	// anchor maps through an earlier application the same way it did there.
	// accepted is the scene text the server saved with the change, and the
	// fingerprint of the text it was applied to. When that was the text this
	// editor last saved and the same change lands here, the next save builds on
	// the new text; otherwise the save check reports the difference.
	// replacements carries the author's own wording for an edit accepted with
	// changes (the guided pass's Edit), keyed by suggestion id.
	// An edit already decided (one put back or reworded after its accept) has
	// no mark to apply at. With nothing typed here waiting, the server's text is
	// taken; over unsaved typing, its change is made here only when the typing
	// is apart from it (changeOverTyping), and otherwise the save check reports
	// the difference.
	function foldOverTyping(accepted: { bodyMd: string; baseHash: string } | null): boolean {
		if (!view || !accepted || conflict) return false;
		// The text the server changed: the last one this editor settled on, or
		// one it sent in a save that landed before the server's answer came.
		const base =
			textHash(appliedBody) === accepted.baseHash
				? appliedBody
				: saver.knows(accepted.baseHash)
					? sentBodies.get(accepted.baseHash)
					: undefined;
		if (base === undefined) return false;
		const change = changeOverTyping(toLf(base), view.state.doc.toString(), toLf(accepted.bodyMd));
		if (!change) return false;
		view.dispatch({ changes: change, annotations: landsWhilePaused.of(true) });
		return true;
	}

	export function applyAccepted(
		ids: string[],
		accepted: { bodyMd: string; baseHash: string } | null = null,
		replacements: Record<string, string> = {}
	) {
		if (!view || !handle) return;
		// A change to another scene (accepted from a pass or a card while this
		// scene is open) is not this editor's: its text must never land here.
		if (ids.some((id) => !suggestions.some((s) => s.id === id))) return;
		// Nothing typed here is waiting to be saved, so the editor showed the
		// text the server changed.
		const wasClean = !autosave.hasUnsaved() && !conflict;
		let applied = true;
		for (const id of ids) {
			const suggestion = suggestions.find((s) => s.id === id);
			if (suggestion && suggestion.status !== 'pending') {
				applied = !wasClean && ids.length === 1 && foldOverTyping(accepted);
				continue;
			}
			const mark = suggestion?.status === 'pending' ? handle.anchorOf(view, id) : null;
			if (!suggestion || !mark) {
				applied = false;
				continue;
			}
			// The mark leaves out the white space at the edges of the range; the
			// server replaced the whole range, so widen back to it. When the text
			// there is not what the suggestion replaced, the same change cannot
			// be made here.
			// Counted the way the editor reads line breaks.
			const original = toLf(suggestion.original);
			const from = mark.start - (original.length - original.trimStart().length);
			const to = mark.end + (original.length - original.trimEnd().length);
			if (from < 0 || to > view.state.doc.length || view.state.sliceDoc(from, to) !== original) {
				applied = false;
				continue;
			}
			const insert = replacements[id] ?? suggestion.replacement;
			// An insertion has no text of its own to check its place against.
			// Over unsaved typing it lands only when it was the one change, made
			// on the text this editor last saved, and the text around the mark
			// still reads as it did there. Otherwise it is left out, and the save
			// check reports the difference, rather than risk it landing in the
			// wrong place.
			if (
				original === '' &&
				!wasClean &&
				!(
					ids.length === 1 &&
					accepted &&
					!conflict &&
					textHash(appliedBody) === accepted.baseHash &&
					insertionFits(appliedBody, view.state.doc.toString(), accepted.bodyMd, from, insert)
				)
			) {
				applied = false;
				continue;
			}
			// The server already holds this change, so it lands even while a
			// merge or duplicate has typing paused; dropped, the next save
			// would build on text the editor does not show.
			// With nothing unsaved it is also not an edit to save: the editor
			// stays clean, so a second accept right behind this one is applied
			// the same way.
			syncingFromServer = wasClean;
			try {
				view.dispatch({
					changes: { from, to, insert },
					effects: removeReviewMarks.of([id]),
					annotations: landsWhilePaused.of(true)
				});
			} finally {
				syncingFromServer = false;
			}
		}
		if (!accepted) return;
		// With nothing unsaved, and the change made on the text this editor
		// saved, the editor must now show exactly what the server stored. Where
		// a change could not be made here (an edit with no mark, such as one
		// that only removes a space), take the server's text. A change made on
		// other text (another window, a merge since) is left to the reload.
		if (
			wasClean &&
			saver.knows(accepted.baseHash) &&
			!showsText(view.state.doc.toString(), accepted.bodyMd)
		) {
			syncingFromServer = true;
			try {
				view.dispatch({
					changes: { from: 0, to: view.state.doc.length, insert: accepted.bodyMd },
					annotations: landsWhilePaused.of(true)
				});
			} finally {
				syncingFromServer = false;
			}
			applied = true;
		}
		// With unsaved typing and a change that could not be made here, the save
		// check is left alone: the next save reports the difference.
		if (applied && saver.knows(accepted.baseHash)) {
			saver.rebase(accepted.bodyMd, accepted.baseHash);
			settle(accepted.bodyMd);
		}
	}

	// The scene body the marks were last built from. The anchors in the page
	// data belong to scene.bodyMd, which an autosave does not refresh, so the
	// marks are built against it and mapped through any typing the editor
	// holds past it; until it changes, against the text they were last set on.
	// They count a stored \r\n as two characters and the editor as one, so
	// they are moved across first.
	let markedBody: string | null = null;
	function rebuildMarks() {
		if (!view || !handle) return;
		const doc = view.state.doc.toString();
		const build = (text: string) =>
			buildReviewMarks(
				anchorsAsShown(threads, scene.bodyMd),
				anchorsAsShown(suggestions, scene.bodyMd),
				filter,
				text,
				focusedId
			);
		if (showsText(doc, scene.bodyMd) || scene.bodyMd !== markedBody) {
			markedBody = scene.bodyMd;
			const base = toLf(scene.bodyMd);
			view.dispatch({ effects: setReviewMarksOn.of({ base, marks: build(base) }) });
		} else {
			view.dispatch({ effects: remapReviewMarks.of(build(handle.baseDoc(view))) });
		}
	}

	// ---- margin rail + floating selection toolbar, positioned from CM ----
	let markers = $state<RailMarker[]>([]);
	let sel = $state<{ left: number; top: number; start: number; end: number; text: string } | null>(
		null
	);

	function recomputeGeometry() {
		if (!view || !docEl) return;
		const docRect = docEl.getBoundingClientRect();
		const raw: RailMarker[] = [];

		for (const thread of threads) {
			if (thread.resolvedAt !== null) continue;
			if (filter !== 'all' && filter !== 'comments') continue;
			const a = handle?.anchorOf(view, thread.id);
			if (!a) continue;
			const c = view.coordsAtPos(a.start);
			if (!c) continue;
			raw.push({
				id: thread.id,
				kind: 'comment',
				color: authorColor(threadAuthor(thread)),
				top: c.top - docRect.top
			});
		}
		for (const suggestion of suggestions) {
			if (suggestion.status !== 'pending') continue;
			if (filter !== 'all' && filter !== 'suggestions') continue;
			const a = handle?.anchorOf(view, suggestion.id);
			if (!a) continue;
			const c = view.coordsAtPos(a.start);
			if (!c) continue;
			raw.push({
				id: suggestion.id,
				kind: 'suggest',
				color: authorColor(suggestionAuthor(suggestion)),
				top: c.top - docRect.top
			});
		}
		markers = nudgeMarkers(raw);

		const range = view.state.selection.main;
		if (range.empty) {
			sel = null;
			return;
		}
		const to = view.coordsAtPos(range.to);
		if (!to) {
			sel = null;
			return;
		}
		sel = {
			left: to.right - docRect.left,
			top: to.top - docRect.top,
			start: range.from,
			end: range.to,
			text: view.state.sliceDoc(range.from, range.to)
		};
	}

	// A new comment or edit anchors against the saved text, so flush first; the
	// offsets we captured then line up with the body the server holds, once
	// counted the way it stores line breaks (see storedOffset).
	async function flushedSelection() {
		if (!sel) return null;
		const captured = sel;
		sel = null;
		window.getSelection()?.removeAllRanges();
		await autosave.flush();
		const stored = view && showsText(view.state.doc.toString(), appliedBody) ? appliedBody : null;
		if (!stored) return captured;
		return {
			start: storedOffset(stored, captured.start),
			end: storedOffset(stored, captured.end),
			text: captured.text
		};
	}
	async function startComment() {
		const captured = await flushedSelection();
		if (captured) onStartComment(captured);
	}
	async function startSuggest() {
		const captured = await flushedSelection();
		if (captured) onStartSuggest(captured);
	}

	// Rebuild marks (with the focus highlight baked in) on every data, filter, or
	// focus change, and sync the doc when the prose changed under us (an accept
	// rewrote it server-side). Local unsaved edits win, so "build on an accepted
	// suggestion" works: accept first, the reload brings the new prose, then edit.
	$effect(() => {
		const incoming = scene.bodyMd;
		// Track the inputs so the effect reruns when they change.
		void threads;
		void suggestions;
		void filter;
		void focusedId;
		if (!view) return;
		const changed = isServerChange(incoming, seenBody, appliedBody, (body) =>
			heldBodies.has(textHash(body))
		);
		seenBody = incoming;
		if (changed) {
			if (!autosave.hasUnsaved()) {
				if (!showsText(view.state.doc.toString(), incoming)) {
					// The server's own text, so it lands even while typing is paused,
					// and it is not an edit to save: a save queued for it would be
					// refused when a second change lands before it goes.
					syncingFromServer = true;
					try {
						showNewerText(view, incoming, historyCompartment, landsWhilePaused.of(true));
					} finally {
						syncingFromServer = false;
					}
				}
				// Only once the editor shows it, or the next save would build on
				// text the writer never saw.
				if (showsText(view.state.doc.toString(), incoming)) saver.adopt(incoming);
			}
			// With unsaved edits, a save still on its way included (#1374), the
			// save is refused as a conflict, and the banner lets the author choose.
			settle(incoming);
		}
		rebuildMarks();
		recomputeGeometry();
	});

	// Flip the view toggles at runtime by reconfiguring their compartments.
	$effect(() => {
		const extension = nonPrintingFor(nonPrinting);
		if (!view) return;
		view.dispatch({ effects: nonPrintingCompartment.reconfigure(extension) });
	});
	$effect(() => {
		const extension = commandMarkerExtensions(commands);
		if (!view) return;
		view.dispatch({ effects: alignmentCompartment.reconfigure(extension) });
	});
	$effect(() => {
		const extension = pausedExtension(paused);
		if (!view) return;
		view.dispatch({ effects: pausedCompartment.reconfigure(extension) });
	});
	// A copy skipped while typing was paused (the editor mounted during a
	// merge or a scene switch called off) goes back once it is not.
	$effect(() => {
		if (paused || !restoreSkipped) return;
		restoreSkipped = false;
		untrack(() => void restoreLocalCopy());
	});

	// Bring the focused passage into view when focus arrives from the panel/nav.
	// A whole-scene comment has no anchor, so take the reader to the scene start.
	$effect(() => {
		const id = focusedId;
		if (!id || !view) return;
		if (isWholeSceneNote(id, threads, suggestions)) {
			view.dispatch({ effects: EditorView.scrollIntoView(0, { y: 'start' }) });
			return;
		}
		const a = handle?.anchorOf(view, id);
		if (a) view.dispatch({ effects: EditorView.scrollIntoView(a.start, { y: 'center' }) });
	});

	onMount(() => {
		handle = reviewMarksExtension({
			onFocusMark: setFocused,
			onGeometry: recomputeGeometry
		});
		view = new EditorView({
			parent: editorEl,
			state: EditorState.create({
				doc: scene.bodyMd,
				extensions: [
					...proseExtensions({
						label: 'Scene text',
						placeholder: 'This scene has not been drafted yet.',
						onDocChanged: () => {
							scheduleSave();
							recomputeGeometry();
						},
						editingMode: 'markdown',
						nonPrintingMarks: nonPrinting,
						commandMarkers: commands,
						compartments: {
							nonPrinting: nonPrintingCompartment,
							alignment: alignmentCompartment,
							history: historyCompartment
						}
					}),
					pausedCompartment.of(pausedExtension(paused)),
					mentionExtensions(entities, {
						storyMembers: mentionMembers,
						pins: mentionPins,
						// The hover card's Plan view link resolves the entity back to its
						// page; reviewers get no link.
						entityHref: entityHref
							? (ref) => {
									const full = entities.find((e) => e.id === ref.id);
									return full ? entityHref(full) : '#';
								}
							: undefined
					}),
					handle.extension
				]
			})
		});
		rebuildMarks();
		recomputeGeometry();
		void restoreLocalCopy();
		// Only while the trash notice shows (this page syncs newer text its own
		// way): once the scene is back, the refused text goes out again.
		const watcher = watchStoredScene(scene.id, {
			idle: () => inTrash,
			version: () => '',
			known: () => '',
			show: () => {},
			inTrash: (trashed) => {
				inTrash = trashed;
				if (!trashed) void autosave.flush();
			}
		});
		return () => {
			tornDown = true;
			watcher.stop();
			// Last-chance flush so navigating away does not lose the tail edit.
			void autosave.teardown().then(() => {
				view?.destroy();
				view = undefined;
			});
		};
	});

	const openComments = $derived(threads.filter((t) => t.resolvedAt === null).length);
	const openSugg = $derived(suggestions.filter((s) => s.status === 'pending').length);
</script>

<div class="md-editor review-editor">
	<EditorToolbar
		view={() => view}
		{viewMenu}
		nonPrintingActive={nonPrinting === 'shown'}
		onToggleNonPrinting={toggleNonPrinting}
		commandMarkersActive={commands === 'shown'}
		onToggleCommandMarkers={toggleCommandMarkers}
	/>

	<div class="editor-scroll review-scroll">
		<div class="review-doc" bind:this={docEl}>
			{#if conflict}
				<ConflictBanner
					onLoadNewer={loadNewer}
					onKeepMine={keepMine}
					partial={conflict.partial}
					{notSent}
					{paused}
				/>
			{:else if kept !== null}
				<ConflictBanner
					onPutBack={putBack}
					{notSent}
					onDismiss={() => {
						kept = null;
						saver.releaseHeld();
					}}
					{paused}
				/>
			{/if}
			<FormStatus error={gone ? SCENE_GONE_NOTICE : inTrash ? SCENE_IN_TRASH_NOTICE : null} live />
			<ReviewSceneHead
				{chapterTitle}
				sceneTitle={scene.title}
				{openComments}
				openSuggestions={openSugg}
			/>

			<div class="review-edit editor-cm" style={editorStyle} bind:this={editorEl}></div>

			<ReviewMarginRail {markers} {focusedId} {setFocused} />

			{#if sel}
				<ReviewSelectionToolbar
					left={sel.left}
					top={sel.top}
					{canSuggest}
					onComment={startComment}
					onSuggest={startSuggest}
				/>
			{/if}
		</div>
	</div>
</div>

<svelte:window onpagehide={autosave.flushOnPageHide} onbeforeunload={autosave.warnBeforeUnload} />
