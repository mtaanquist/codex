<script lang="ts">
	import type { ResolvedPathname } from '$app/types';
	import { onDestroy, onMount, tick } from 'svelte';
	import { refreshAll } from '$app/navigation';
	import { EditorView } from '@codemirror/view';
	import { Compartment, EditorState } from '@codemirror/state';
	import { proseExtensions, showNewerText } from '#lib/editor';
	import TagInput from './TagInput.svelte';
	import FormStatus from './FormStatus.svelte';
	import SuggestedChange from './SuggestedChange.svelte';
	import { replaceOnce } from '#lib/entity-snapshot';
	import { nameKey } from '#lib/fold-quotes';
	import EntityBadgePicker from './EntityBadgePicker.svelte';
	import EntityGallery, { type GalleryImage } from './EntityGallery.svelte';
	import EntityRelationships, {
		type RelationTypeOption,
		type RelationshipRow
	} from './EntityRelationships.svelte';
	import { createAutosave, PAGE_HIDE_WAIT_MS, worstSaveStatus } from '#lib/autosave';
	import { createRecordSaver, restoreLocalCopy } from '#lib/record-saver';
	import { page } from '$app/state';
	import { localCopyKeeper, type LocalKeeper } from '#lib/local-copies';
	import {
		MAX_TITLE,
		entityFields,
		entityFieldsText,
		halfFilledDetails,
		savedCategory,
		shownDetails,
		type EntityFields
	} from '#lib/record-fields';
	import {
		MAX_DETAIL_LABEL,
		MAX_DETAIL_VALUE,
		MAX_DETAILS,
		type EntityKind
	} from '#lib/entity-snapshot';
	import { RecordConflict } from '#lib/record-conflict.svelte';
	import ConflictBanner from './ConflictBanner.svelte';
	import { guardConflictLeaving } from '#lib/conflict-leave';
	import type { SaveStatus } from '#lib/autosave';
	import { post, put } from '#lib/api';
	import { askConfirm } from '#lib/confirm.svelte';
	import { enhance } from '#lib/enhance';
	import type { SubmitFunction } from '$app/forms';
	import { flashActivity } from '#lib/activity.svelte';
	import { apiErrorMessage, formatNumber, pluralSuffix } from '#lib/format';
	import { startArcJob, startDetailsJob } from '#lib/assistant-actions';
	import { renderReplyMarkdown } from '#lib/markdown';

	let {
		kind: openKind,
		entity,
		categories = [],
		assetsConfigured = false,
		gallery = [],
		relationTypes = [],
		relationships = [],
		targets = {},
		storyId: openStoryId,
		storyNotesMd,
		membership = null,
		entityHref,
		universeRef,
		assistantEnabled = false,
		assistantSuggestions = [],
		arc = null,
		onStatus
	}: {
		kind: EntityKind;
		entity: {
			id: string;
			name: string;
			aliases?: string[];
			keywords?: string[];
			categoryId?: string | null;
			summaryMd: string | null;
			bodyMd: string;
			details?: { label: string; value: string }[];
			universeId?: string;
			badgeColor?: string | null;
			badgeAssetId?: string | null;
		};
		categories?: { id: string; name: string; color: string | null }[];
		// Image uploads only appear when an asset bucket is configured.
		assetsConfigured?: boolean;
		// The entry's gallery images, in order, loaded with the page.
		gallery?: GalleryImage[];
		relationTypes?: RelationTypeOption[];
		relationships?: RelationshipRow[];
		// Entities a relationship can point at, keyed by entity type.
		targets?: Record<string, { id: string; name: string; aliases?: string[] }[]>;
		// Absent at universe scope; the "In this book" notes need a story.
		storyId?: string;
		storyNotesMd?: string;
		// The entity's standing in the story; characters and places only.
		membership?: { member: boolean; mentioned: boolean } | null;
		// Builds the Plan link for a related entity, scoped to story or universe.
		entityHref?: (entityId: string) => ResolvedPathname;
		// When set, a settled rename offers to replace the old name across the
		// universe's prose (the universe slug for the API path).
		universeRef?: string;
		// The Assistant can suggest aliases, details, and a summary for this entity
		// from where it appears: in the story when storyId is set, otherwise across
		// the universe named by universeRef. Needs the Assistant on.
		assistantEnabled?: boolean;
		// Pending Assistant suggestions for this entity, awaiting accept or reject.
		assistantSuggestions?: AssistantSuggestion[];
		// A character's arc across the universe's stories, written by the
		// Assistant, and whether a scene that mentions them changed since.
		arc?: { summaryMd: string | null; stale: boolean; staleSummaryStories: string[] } | null;
		onStatus: (status: SaveStatus) => void;
	} = $props();

	// Scene summaries an arc refresh would read around: updating them after the
	// refresh puts the arc out of date again.
	const staleSummaryNote = $derived.by(() => {
		const titles = arc?.staleSummaryStories ?? [];
		if (!titles.length) return '';
		const where = titles.map((title) => `"${title}"`).join(', ');
		const those = titles.length === 1 ? 'that story' : 'those stories';
		return `Some scene summaries in ${where} are missing or out of date. Choose Update summaries from the command menu in ${those} before you refresh the arc, or it will be out of date again once they are updated.`;
	});

	// An entry's fields as the suggestion endpoint returns them.
	type StoredFields = {
		name: string;
		tags: string[];
		summaryMd: string | null;
		bodyMd: string;
		details: { label: string; value: string }[];
		categoryId: string | null;
	};

	type AssistantSuggestion = {
		id: string;
		field: 'alias' | 'detail' | 'summary' | 'description';
		label: string | null;
		value: string;
		replaces: string | null;
		seenIn: string | null;
		from: string | null;
	};

	const SAVE_DEBOUNCE_MS = 800;
	// Read once: the page keys this component by entity and story, and the last
	// save runs after the page has moved on, when the props already name the next.
	// svelte-ignore state_referenced_locally
	const kind = openKind;
	// svelte-ignore state_referenced_locally
	const storyId = openStoryId;
	// svelte-ignore state_referenced_locally
	const entityId = entity.id;
	const ENDPOINT = kind === 'character' ? 'characters' : kind === 'place' ? 'places' : 'lore';
	const noun = kind === 'lore' ? 'lore entry' : kind;
	const BODY_PLACEHOLDER =
		kind === 'character'
			? 'Who are they? History, voice, appearance, secrets...'
			: kind === 'place'
				? 'What is this place? Geography, mood, who holds it...'
				: 'What is it? Rules, history, how it matters...';

	let editorEl: HTMLDivElement;
	let view: EditorView | undefined;
	// The editor owns the values after mount; the page keys this component by
	// entity id, so a different entity means a fresh instance.
	// svelte-ignore state_referenced_locally
	let name = $state(entity.name);
	// svelte-ignore state_referenced_locally
	const openedName = entity.name;
	// Another entry of the universe that goes by the name this one was given (#3072).
	let nameTwin = $state<string>();
	function findNameTwin() {
		const given = nameKey(name);
		if (given === nameKey(openedName)) return undefined;
		return Object.values(targets)
			.flat()
			.find(
				(other) =>
					other.id !== entityId &&
					[other.name, ...(other.aliases ?? [])].some((known) => nameKey(known) === given)
			)?.name;
	}
	// svelte-ignore state_referenced_locally
	let aliases = $state([...(entity.aliases ?? [])]);
	// svelte-ignore state_referenced_locally
	let keywords = $state([...(entity.keywords ?? [])]);
	// svelte-ignore state_referenced_locally
	let categoryValue = $state(entity.categoryId ?? '');
	// svelte-ignore state_referenced_locally
	let summary = $state(entity.summaryMd ?? '');
	// svelte-ignore state_referenced_locally
	let details = $state((entity.details ?? []).map((detail) => ({ ...detail })));
	// svelte-ignore state_referenced_locally
	let notes = $state(storyNotesMd ?? '');

	// Assistant suggestions for this entity. Seeded from the prop, then grown by
	// "Suggest details" and pruned as the writer accepts or rejects each one.
	// svelte-ignore state_referenced_locally
	let suggestions = $state<AssistantSuggestion[]>([...assistantSuggestions]);
	// A suggested new summary is only offered while the entry has none, so accepting
	// it can never replace the writer's own (typed but unsaved included).
	const shownSuggestions = $derived(
		summary.trim()
			? suggestions.filter((s) => s.field !== 'summary' || s.replaces !== null)
			: suggestions
	);
	let enriching = $state(false);
	let enrichNote = $state('');
	// Why a suggestion could not be decided.
	let suggestNote = $state('');

	// What a read would send, from the server's count. The scenes read is the
	// button's own; the whole book is offered only when it fits the model.
	type ReadEstimate = { scenes: number; requests: number; estTokens: number; estCostUsd?: number };
	type EnrichEstimate = {
		scenes: ReadEstimate;
		book?: ReadEstimate;
		confirm: boolean;
	};
	type EnrichMode = 'scenes' | 'book';
	// The read waiting for a yes, with its estimate.
	let enrichAsk = $state<{ mode: EnrichMode; read: ReadEstimate } | null>(null);
	// Set once an estimate says the whole book fits, so the choice can be shown.
	let bookRead = $state<ReadEstimate | null>(null);
	const enrichScope = () =>
		storyId ? { storyId, entityId } : { universeId: universeRef, entityId };

	async function postEnrich(body: Record<string, unknown>) {
		return await fetch('/api/assistant/enrich', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...enrichScope(), ...body })
		});
	}

	function readPhrase(read: ReadEstimate) {
		const size = `${read.scenes} scene${read.scenes === 1 ? '' : 's'}, about ${formatNumber(read.estTokens)} tokens`;
		if (read.estCostUsd === undefined) return size;
		return read.estCostUsd < 0.01
			? `${size} (less than $0.01)`
			: `${size} (about $${read.estCostUsd.toFixed(2)})`;
	}

	// The button: count first, then read at once when it is small, or ask.
	async function startEnrich() {
		if (enriching || !(storyId || universeRef)) return;
		enriching = true;
		enrichNote = '';
		enrichAsk = null;
		let estimate: EnrichEstimate | null = null;
		try {
			const response = await postEnrich({ estimate: true });
			if (response.ok) estimate = (await response.json()) as EnrichEstimate;
			else enrichNote = await apiErrorMessage(response, 'The Assistant could not count the read.');
		} catch {
			enrichNote = 'Something went wrong reaching the Assistant.';
		}
		// Without a count nothing is read: the size could not be shown first.
		if (!estimate) {
			enriching = false;
			return;
		}
		bookRead = estimate.book ?? null;
		if (estimate.scenes.scenes === 0) {
			enrichNote = `No scene in this ${storyId ? 'story' : 'universe'} mentions this entry yet.`;
			enriching = false;
			return;
		}
		if (estimate.confirm) {
			enrichAsk = { mode: 'scenes', read: estimate.scenes };
			enriching = false;
			return;
		}
		// Left while it was counted: no read starts for an entry no longer open.
		if (mounted) await runEnrich('scenes');
	}

	// Queues the read and follows it in the activity card. It runs in the
	// background, so the writer can leave the page; when it settles while this
	// entry is still open, the page data reloads and the new suggestions show.
	async function runEnrich(mode: EnrichMode) {
		enriching = true;
		enrichNote = '';
		enrichAsk = null;
		try {
			await startDetailsJob({
				entityId,
				request: storyId ? { storyId } : { universeId: universeRef ?? '' },
				scope: storyId ? { storyId } : { universeId: entity.universeId ?? universeRef ?? '' },
				mode,
				name
			});
			if (!mounted) return;
			await refreshAll();
			await tick();
			const fresh = assistantSuggestions.filter((s) => !suggestions.some((p) => p.id === s.id));
			suggestions = [...suggestions, ...fresh];
			if (fresh.length === 0) {
				enrichNote = 'No new suggestions. Your notifications say how the read went.';
			}
			if (mode === 'book') bookRead = null;
		} finally {
			enriching = false;
		}
	}

	// Apply an accepted suggestion to the open editor's state so it shows at once;
	// the server already persisted it, so this does not trigger a save.
	function applyLocally(s: AssistantSuggestion) {
		if (s.field === 'summary') {
			summary = replaceOnce(summary, s.replaces, s.value) ?? summary;
		} else if (s.field === 'description') {
			const body = view?.state.doc.toString() ?? '';
			const changed = replaceOnce(body, s.replaces, s.value);
			if (changed === null) return;
			const from = s.replaces === null ? 0 : body.indexOf(s.replaces);
			const to = s.replaces === null ? body.length : from + s.replaces.length;
			view?.dispatch({ changes: { from, to, insert: s.value } });
		} else if (s.field === 'detail' && s.replaces !== null) {
			const at = details.findIndex(
				(d) => nameKey(d.label) === nameKey(s.label ?? '') && d.value.trim() === s.replaces
			);
			if (at !== -1) details[at].value = s.value;
		} else if (s.field === 'detail') {
			details = [...details, { label: s.label?.trim() || 'Detail', value: s.value }];
		} else if (kind === 'lore') {
			if (!keywords.includes(s.value)) keywords = [...keywords, s.value];
		} else {
			if (!aliases.includes(s.value)) aliases = [...aliases, s.value];
		}
	}

	// An accept on its way: saves wait for it (except one sent as the page
	// hides), so the editor has rebased on the entry it leaves before saving
	// over it, and its own accept never shows as a change made elsewhere.
	let accepting: Promise<void> | null = null;

	async function decideSuggestion(s: AssistantSuggestion, decision: 'accept' | 'reject') {
		suggestNote = '';
		if (decision === 'reject') {
			const response = await postDecision(s, decision).catch(() => null);
			if (response?.ok) suggestions = suggestions.filter((p) => p.id !== s.id);
			else suggestNote = 'Could not update that suggestion.';
			return;
		}
		// The server would apply it to the other window's version while the
		// writer has not chosen yet (the button is disabled then).
		if (flow.conflict) return;
		// This editor's saves land first, then wait until the accept is done.
		await autosave.flush();
		// That save may itself have found the entry changed elsewhere.
		if (flow.conflict) return;
		const done = acceptSuggestion(s);
		accepting = done;
		try {
			await done;
		} finally {
			if (accepting === done) accepting = null;
		}
	}

	async function postDecision(s: AssistantSuggestion, decision: 'accept' | 'reject') {
		return await fetch(`/api/assistant/entity-suggestions/${s.id}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ decision })
		});
	}

	async function acceptSuggestion(s: AssistantSuggestion) {
		const response = await postDecision(s, 'accept').catch(() => null);
		if (!response?.ok) {
			suggestNote = response
				? await apiErrorMessage(response, 'Could not update that suggestion.')
				: 'Could not update that suggestion.';
			return;
		}
		applyLocally(s);
		// The entry as stored just before and after the accept. When this
		// editor had saved the before, it builds on the after.
		const answer = (await response.json().catch(() => null)) as {
			before?: StoredFields;
			after?: StoredFields;
		} | null;
		if (answer?.before && answer.after) {
			const notesMd = saver.saved().storyNotesMd ?? '';
			saver.rebase(
				fieldsOf({ ...answer.before, storyNotesMd: notesMd }),
				fieldsOf({ ...answer.after, storyNotesMd: notesMd })
			);
			// A save the accept got ahead of was refused; send it again on the
			// new base.
			if (autosave.isDirty()) scheduleSave();
		}
		suggestions = suggestions.filter((p) => p.id !== s.id);
	}

	// Queues the arc and follows it in the activity card; once it settles, the
	// page data reloads so the new arc shows, unless the writer has moved on to
	// another entry in the meantime.
	let writingArc = $state(false);
	let mounted = true;
	onDestroy(() => (mounted = false));
	async function writeArc() {
		if (writingArc || !entity.universeId) return;
		writingArc = true;
		try {
			await startArcJob({ characterId: entityId, universeId: entity.universeId, name });
			if (mounted) await refreshAll();
		} finally {
			writingArc = false;
		}
	}

	function suggestionLabel(s: AssistantSuggestion): string {
		if (s.field === 'summary') return 'Summary';
		if (s.field === 'description') return 'Description';
		if (s.field === 'detail') return s.label ?? 'Detail';
		return kind === 'lore' ? 'Keyword' : 'Alias';
	}

	// The category's colour tints the badge when no override is set.
	const categoryColor = $derived(categories.find((c) => c.id === categoryValue)?.color ?? null);

	// Set as the editor goes: a copy read late is not put into it.
	let tornDown = false;
	const flow = new RecordConflict<EntityFields>(() => ({
		saver,
		autosave,
		shown: () => (view && !tornDown ? editorFields(view.state.doc.toString()) : null),
		show,
		held,
		local,
		// A rename made elsewhere is not the writer's to spread.
		adopting: (fields, on) => {
			if (on === 'load' || fields.name !== name.trim()) renameFrom = fields.name;
		}
	}));
	// svelte-ignore state_referenced_locally
	const saver = createRecordSaver<EntityFields>({
		url: `/api/${ENDPOINT}/${entityId}`,
		initial: fieldsOf({
			name: entity.name,
			tags: entity.aliases ?? entity.keywords ?? [],
			summaryMd: entity.summaryMd,
			bodyMd: entity.bodyMd,
			details: entity.details ?? [],
			categoryId: entity.categoryId ?? null,
			storyNotesMd: storyNotesMd ?? ''
		}),
		text: entityFieldsText,
		onConflict: (stored) => (flow.conflict = stored)
	});

	// The entry and its gallery save on separate queues but share the page's
	// one indicator.
	let entryStatus: SaveStatus = 'idle';
	let galleryStatus: SaveStatus = 'idle';
	// Per story too: the "In this book" notes belong to the story it was opened in.
	const local = localCopyKeeper<EntityFields>({
		account: page.data.user?.id,
		target: `${ENDPOINT}:${entityId}:${storyId ?? ''}`,
		snapshot: () =>
			view
				? {
						data: editorFields(view.state.doc.toString()),
						base: saver.saved(),
						...saver.position()
					}
				: null
	});
	const held: LocalKeeper<EntityFields> = localCopyKeeper({
		account: page.data.user?.id,
		target: `${ENDPOINT}:${entityId}:${storyId ?? ''}:held`,
		snapshot: () => flow.heldCopy()
	});
	const autosave = createAutosave({
		local,
		debounceMs: SAVE_DEBOUNCE_MS,
		// Each save would only be refused again until the writer chooses.
		held: () => flow.conflict !== null,
		onStatus: (status) => {
			if (status === 'saved') flow.saved();
			entryStatus = status;
			onStatus(worstSaveStatus(entryStatus, galleryStatus));
		},
		save: async ({ keepalive }) => {
			// A page being hidden has no time to wait: that save goes at once. If
			// the accept landed first it is refused and kept in History.
			if (accepting && !keepalive) await accepting;
			if (!view) return;
			const bodyMd = view.state.doc.toString();
			await saver.save({ keepalive, fields: editorFields(bodyMd), body: savePayload(bodyMd) });
		},
		// Only a settled rename makes the offer; mid-typing saves skip it.
		onSettled: () => void checkRename()
	});
	const scheduleSave = autosave.schedule;
	let galleryEditor = $state<EntityGallery>();
	guardConflictLeaving(noun, flow.holding, autosave, {
		local,
		other: () => galleryEditor?.autosave,
		unfinished: () =>
			halfFilledDetails(details).length > 0
				? {
						title: 'Leave with a detail half filled in?',
						body: 'A detail needs both a label and a value to be saved. If you leave now, the half-filled one is lost.',
						confirmLabel: 'Leave without it'
					}
				: null
	});

	// Same contract as SceneEditor's, for the checkpoint form.
	export async function flushSave(): Promise<void> {
		await autosave.flush();
		await autosave.pageHideSettled(PAGE_HIDE_WAIT_MS);
	}
	export function isDirty(): boolean {
		return autosave.hasUnsaved();
	}

	async function setMembership(member: boolean) {
		const result = await put(
			`/api/stories/${storyId}/members`,
			{ kind, entityId, member },
			'Try again in a moment.'
		);
		if (result.ok) await refreshAll();
		else flashActivity('failed', 'That was not changed', result.message);
	}

	const deleteEntry: SubmitFunction = async ({ cancel }) => {
		const sure = await askConfirm({
			title: `Delete "${name.trim() || entity.name}"?`,
			body: "It leaves every story of this universe and goes to the trash with its details, relationships, pictures, story notes and History. You can restore it from the universe's settings.",
			confirmLabel: `Delete ${noun}`,
			danger: true
		});
		if (!sure) return cancel();
		// What was typed last goes to the trash with it.
		await Promise.all([flushSave(), galleryEditor?.autosave.flush()]);
		if (
			flow.holding() ||
			autosave.hasUnsaved() ||
			galleryEditor?.autosave.hasUnsaved() ||
			halfFilledDetails(details).length > 0
		) {
			flashActivity('failed', 'That was not deleted', 'Something on this page is not saved yet.');
			return cancel();
		}
		return async ({ result, update }) => {
			await update();
			if (result.type === 'failure') {
				flashActivity('failed', 'That was not deleted', String(result.data?.message ?? ''));
			}
		};
	};

	// Rename propagation: once a rename settles (a save lands and no edit
	// followed), offer to sweep the old name out of the universe's prose.
	// The baseline is the name this editor opened with, or the last one a
	// sweep or dismissal accepted.
	// svelte-ignore state_referenced_locally
	let renameFrom = $state(entity.name);
	let renameOffer = $state<{ from: string; scenes: number; occurrences: number } | null>(null);
	let renameBusy = $state(false);
	// What the last sweep left alone, said once it has run.
	let renameNote = $state('');

	async function checkRename() {
		nameTwin = findNameTwin();
		renameNote = '';
		const from = renameFrom;
		const to = name.trim();
		if (!universeRef || !to || to === from) return;
		const response = await fetch(
			`/api/universes/${universeRef}/prose-replace?q=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`
		);
		if (!response.ok) return;
		const counts = (await response.json()) as { scenes: number; occurrences: number };
		if (counts.occurrences === 0) {
			// Nothing to sweep; the new name becomes the baseline quietly.
			renameFrom = to;
			renameOffer = null;
			return;
		}
		renameOffer = { from, ...counts };
	}

	async function applyRename() {
		if (!renameOffer || renameBusy) return;
		renameBusy = true;
		try {
			const result = await post<{ tooLong: { title: string | null }[] }>(
				`/api/universes/${universeRef}/prose-replace`,
				{ find: renameOffer.from, replace: name.trim() },
				// A lost answer may hide a replace that went through.
				'Look at the text before you try again.'
			);
			if (!result.ok) {
				flashActivity('failed', 'The old name may not have been replaced', result.message);
				return;
			}
			const { tooLong } = result;
			renameNote =
				tooLong.length === 0
					? ''
					: `Not replaced in ${tooLong.map((scene) => scene.title || 'an untitled scene').join(', ')}: the change would make it too long to save. Split it first.`;
			renameFrom = name.trim();
			renameOffer = null;
			await refreshAll();
		} finally {
			renameBusy = false;
		}
	}

	function dismissRename() {
		renameFrom = name.trim();
		renameOffer = null;
	}

	// The details grid shows saved cells read-only and edits one at a time.
	// Edits write straight into the array (the debounced autosave already
	// covers them); closing just prunes rows left fully blank.
	let editingDetail = $state<number | null>(null);

	function focusOnMount(node: HTMLElement) {
		node.focus();
	}

	function pruneEmptyDetails() {
		const before = details.length;
		for (let i = details.length - 1; i >= 0; i--) {
			if (!details[i].label.trim() && !details[i].value.trim()) details.splice(i, 1);
		}
		if (details.length !== before) scheduleSave();
	}

	// By identity, because pruning the abandoned blank row shifts indexes.
	function openDetail(target: { label: string; value: string }) {
		pruneEmptyDetails();
		const index = details.indexOf(target);
		editingDetail = index >= 0 ? index : null;
	}

	// Saves keep no more than this many.
	const detailsFull = $derived(details.length >= MAX_DETAILS);

	function addDetail() {
		details.push({ label: '', value: '' });
		editingDetail = details.length - 1;
	}

	function closeDetails() {
		editingDetail = null;
		pruneEmptyDetails();
	}

	function onDetailKeydown(event: KeyboardEvent) {
		if (event.key === 'Enter') {
			event.preventDefault();
			// Save & add another; a blank row just closes instead of piling up.
			const current = editingDetail === null ? null : details[editingDetail];
			if (!current || (!current.label.trim() && !current.value.trim()) || detailsFull)
				closeDetails();
			else addDetail();
		} else if (event.key === 'Escape') {
			event.preventDefault();
			closeDetails();
		}
	}

	// Focus leaving the editing cell closes it. Deferred, because moving
	// between the cell's own inputs (or into the replacement cell after
	// "add another") is not leaving.
	function onDetailFocusOut() {
		setTimeout(() => {
			if (editingDetail === null) return;
			const active = document.activeElement;
			if (active instanceof HTMLElement && active.closest('.detail-editing')) return;
			closeDetails();
		}, 0);
	}

	// The fields a save carries, as record-fields compares them: the category
	// as the server takes it, the story notes only at story scope.
	function fieldsOf(input: {
		name: string;
		tags: string[];
		summaryMd: string | null;
		bodyMd: string;
		details: { label: string; value: string }[];
		categoryId: string | null;
		storyNotesMd: string;
	}): EntityFields {
		return entityFields({
			...input,
			categoryId: savedCategory(kind, input.categoryId),
			storyNotesMd: storyId ? input.storyNotesMd : undefined
		});
	}

	// shortcut: a half-filled detail row (label or value still empty) is left
	// out, here and so in the device copy, and is lost if the tab crashes before
	// it is filled in (#2727); keep the raw rows in the copy if writers report it.
	function editorFields(bodyMd: string): EntityFields {
		return fieldsOf({
			name,
			tags: kind === 'lore' ? keywords : aliases,
			summaryMd: summary,
			bodyMd,
			details,
			categoryId: categoryValue || null,
			storyNotesMd: notes
		});
	}

	const historyCompartment = new Compartment();
	// Undo history is cleared with the text (see showNewerText), or undo would bring
	// the replaced version back and save it.
	function show(fields: EntityFields) {
		name = fields.name;
		if (kind === 'lore') keywords = [...fields.tags];
		else aliases = [...fields.tags];
		summary = fields.summaryMd ?? '';
		const nextDetails = fields.details && shownDetails(details, fields.details);
		if (nextDetails) {
			// A half-filled row stays, so the one being edited stays open.
			const editing = editingDetail === null ? null : details[editingDetail];
			details = nextDetails;
			const index = editing ? details.indexOf(editing) : -1;
			editingDetail = index >= 0 ? index : null;
		}
		if (fields.categoryId !== undefined) categoryValue = fields.categoryId ?? '';
		if (fields.storyNotesMd !== undefined) notes = fields.storyNotesMd;
		if (view && view.state.doc.toString() !== fields.bodyMd)
			showNewerText(view, fields.bodyMd, historyCompartment);
	}

	// The full set of editable fields, shared by the debounced save and the
	// page-hide flush so both write the same shape.
	function savePayload(bodyMd: string): Record<string, unknown> {
		const payload: Record<string, unknown> = {
			name,
			summaryMd: summary,
			bodyMd,
			details
		};
		if (storyId) {
			payload.storyId = storyId;
			payload.storyNotesMd = notes;
		}
		if (kind === 'character' || kind === 'place') {
			payload.aliases = aliases;
		}
		if (kind === 'lore') {
			payload.keywords = keywords;
		}
		payload.categoryId = categoryValue || null;
		return payload;
	}
	// The fields as stored, before hydration binds anything typed early.
	const storedPayload = JSON.stringify(savePayload(''));

	// A half-filled detail row is in no save, so closing the tab asks first.
	function warnBeforeUnload(event: BeforeUnloadEvent) {
		if (halfFilledDetails(details).length > 0) event.preventDefault();
		else autosave.warnBeforeUnload(event);
	}

	onMount(() => {
		view = new EditorView({
			parent: editorEl,
			state: EditorState.create({
				doc: entity.bodyMd,
				extensions: proseExtensions({
					label: 'Description',
					placeholder: BODY_PLACEHOLDER,
					onDocChanged: scheduleSave,
					// Descriptions are notes, not manuscript: plain prose with no
					// markdown styling. Existing text is stored untouched.
					plain: true,
					compartments: { history: historyCompartment }
				})
			})
		});
		// A field typed into before hydration reaches its state through
		// bind:value, but its input event fired before the handler was attached,
		// so nothing scheduled a save for it. The fields have autocomplete off, so
		// browser form restoration cannot put stale text there to be saved.
		if (JSON.stringify(savePayload('')) !== storedPayload) scheduleSave();
		void restoreLocalCopy({
			local,
			saver,
			autosave,
			text: entityFieldsText,
			// Not once torn down: a copy read late stays for the next open.
			shown: () => (view && !tornDown ? editorFields(view.state.doc.toString()) : null),
			show,
			story: storyId ?? undefined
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

<svelte:window onpagehide={autosave.flushOnPageHide} onbeforeunload={warnBeforeUnload} />

<div class="detail">
	{#if flow.conflict}
		<ConflictBanner
			{noun}
			onLoadNewer={flow.loadNewer}
			onKeepMine={flow.keepMine}
			notSent={flow.notSent}
		/>
	{:else if flow.kept}
		<ConflictBanner
			{noun}
			onPutBack={flow.putBack}
			onDismiss={flow.dismiss}
			notSent={flow.notSent}
		/>
	{/if}
	<div class="detail-head">
		<EntityBadgePicker
			{entityId}
			name={entity.name}
			{assetsConfigured}
			{categoryColor}
			badgeColor={entity.badgeColor ?? null}
			badgeAssetId={entity.badgeAssetId ?? null}
		/>
		<input
			class="detail-title-input"
			type="text"
			placeholder="Name"
			aria-label="Name"
			autocomplete="off"
			maxlength={MAX_TITLE}
			bind:value={name}
			oninput={scheduleSave}
		/>
	</div>

	{#if nameTwin}
		<div class="rename-offer" role="status">
			<span class="rename-text">
				This universe already has an entry that goes by that name: "{nameTwin}". You can keep both.
			</span>
		</div>
	{/if}

	{#if renameOffer}
		<div class="rename-offer" role="status">
			<span class="rename-text">
				Renamed from "{renameOffer.from}". Replace it in the text? {renameOffer.occurrences}
				place{pluralSuffix(renameOffer.occurrences)} in {renameOffer.scenes}
				scene{pluralSuffix(renameOffer.scenes)}.
			</span>
			<span class="rename-actions">
				<button class="btn btn-primary" type="button" disabled={renameBusy} onclick={applyRename}>
					Replace
				</button>
				<button class="btn btn-secondary" type="button" onclick={dismissRename}>Dismiss</button>
			</span>
		</div>
	{:else if renameNote}
		<div class="rename-offer" role="status">
			<span class="rename-text">{renameNote}</span>
			<button class="btn btn-secondary" type="button" onclick={() => (renameNote = '')}>
				Dismiss
			</button>
		</div>
	{/if}

	{#if assistantEnabled && (storyId || universeRef)}
		<div class="assist-enrich">
			<button class="btn btn-secondary" type="button" disabled={enriching} onclick={startEnrich}>
				{enriching ? 'Reading...' : 'Suggest details with the Assistant'}
			</button>
			{#if enrichNote}
				<span class="assist-note">{enrichNote}</span>
			{/if}
			{#if bookRead && !enriching && !enrichAsk}
				<button
					class="btn btn-secondary"
					type="button"
					onclick={() => (enrichAsk = { mode: 'book', read: bookRead! })}
				>
					Read the whole book
				</button>
			{/if}
		</div>
		{#if enrichAsk}
			<div class="assist-ask">
				<p class="field-hint">
					{enrichAsk.mode === 'book'
						? `The Assistant will read the whole book: ${readPhrase(enrichAsk.read)}.`
						: `The Assistant will read the scenes that mention this entry and the ones next to them: ${readPhrase(enrichAsk.read)}.`}
					{#if enrichAsk.read.requests > 1}
						It is too long to read at once, so it is read in {enrichAsk.read.requests} parts.
					{/if}
				</p>
				<span class="assist-ask-actions">
					<button class="btn btn-primary" type="button" onclick={() => runEnrich(enrichAsk!.mode)}>
						Read
					</button>
					<button class="btn btn-secondary" type="button" onclick={() => (enrichAsk = null)}>
						Cancel
					</button>
				</span>
			</div>
		{/if}
	{/if}

	{#if shownSuggestions.length > 0}
		<div class="assist-suggestions">
			<div class="section-label">Assistant suggestions</div>
			<p class="field-hint">
				{#if flow.conflict}
					Choose a version in the notice above before you accept a suggestion.
				{:else}
					From your Assistant or a connected app. Nothing changes until you accept.
				{/if}
			</p>
			<FormStatus live error={suggestNote} />
			{#each shownSuggestions as s (s.id)}
				<div class="assist-row">
					<span class="assist-kind">{suggestionLabel(s)}</span>
					<div class="assist-value" id="suggestion-{s.id}">
						<SuggestedChange change={s} />
						{#if s.from}<div class="field-hint">Suggested by {s.from}.</div>{/if}
					</div>
					<span class="assist-actions">
						<button
							class="btn btn-primary btn-sm"
							type="button"
							aria-describedby="suggestion-{s.id}"
							disabled={flow.conflict !== null}
							onclick={() => decideSuggestion(s, 'accept')}
						>
							Accept
						</button>
						<button
							class="btn btn-secondary btn-sm"
							type="button"
							aria-describedby="suggestion-{s.id}"
							onclick={() => decideSuggestion(s, 'reject')}
						>
							Reject
						</button>
					</span>
				</div>
			{/each}
		</div>
	{/if}

	{#if kind === 'character' || kind === 'place'}
		<div class="section-label">Aliases</div>
		<p class="field-hint">
			{kind === 'character'
				? 'Nicknames and variants used to spot mentions in your prose.'
				: 'Nicknames and local names used to spot mentions in your prose.'}
		</p>
		<TagInput
			values={aliases}
			onChange={(next) => {
				aliases = next;
				scheduleSave();
			}}
			addLabel="Add alias"
			ariaLabel="Add alias"
		/>
	{/if}

	{#if kind === 'lore'}
		<div class="section-label">Keywords</div>
		<p class="field-hint">
			Other names and terms that refer to this entry; they work like aliases and are used to spot
			mentions in your prose.
		</p>
		<TagInput
			values={keywords}
			onChange={(next) => {
				keywords = next;
				scheduleSave();
			}}
			addLabel="Add keyword"
			ariaLabel="Add keyword"
		/>
	{/if}

	<!-- Lore entries live in a category; for characters and places, who
	     already are their own kind, the same field only lends the sidebar
	     badge its colour, so it is named for what it does. -->
	{#if categories.length > 0}
		{@const label = kind === 'lore' ? 'Category' : 'Colour group'}
		<div class="section-label">{label}</div>
		{#if kind !== 'lore'}
			<p class="field-hint">Tints this name's badge in the sidebar with the group's colour.</p>
		{/if}
		<select
			class="line-input"
			bind:value={categoryValue}
			autocomplete="off"
			onchange={scheduleSave}
			aria-label={label}
		>
			{#if kind !== 'lore'}
				<option value="">None</option>
			{/if}
			{#each categories as category (category.id)}
				<option value={category.id}>{category.name}</option>
			{/each}
		</select>
	{/if}

	<div class="section-label">Summary</div>
	<textarea
		class="area-input"
		rows="2"
		placeholder="One or two lines. Shown when a mention is hovered."
		aria-label="Summary"
		bind:value={summary}
		autocomplete="off"
		oninput={scheduleSave}></textarea>

	<div class="section-label">Description</div>
	<div class="editor-cm" bind:this={editorEl}></div>

	<EntityRelationships {kind} {entityId} {relationTypes} {relationships} {targets} {entityHref} />

	<div class="section-label">Details</div>
	<p class="field-hint">Short facts shown with this entry, like Status or Age.</p>
	{#if details.length > 0}
		<div class="fields">
			{#each details as detail, index (index)}
				{#if editingDetail === index}
					<div class="field detail-editing" onfocusout={onDetailFocusOut}>
						<input
							class="detail-k"
							type="text"
							placeholder="Label"
							maxlength={MAX_DETAIL_LABEL}
							bind:value={detail.label}
							oninput={scheduleSave}
							onkeydown={onDetailKeydown}
							use:focusOnMount
							aria-label="Detail label"
						/>
						<div class="detail-v-row">
							<input
								class="detail-v"
								type="text"
								placeholder="Value"
								maxlength={MAX_DETAIL_VALUE}
								bind:value={detail.value}
								oninput={scheduleSave}
								onkeydown={onDetailKeydown}
								aria-label="Detail value"
							/>
							<button
								class="detail-remove"
								type="button"
								title="Remove detail"
								onclick={() => {
									details.splice(index, 1);
									editingDetail = null;
									scheduleSave();
								}}
							>
								&times;
							</button>
						</div>
					</div>
				{:else}
					<button type="button" class="field detail-cell" onclick={() => openDetail(detail)}>
						<div class="k">{detail.label}</div>
						<div class="v">{detail.value}</div>
					</button>
				{/if}
			{/each}
			{#if details.length % 2 === 1}
				<div class="field detail-filler"></div>
			{/if}
		</div>
	{/if}
	{#if editingDetail !== null}
		<p class="details-foot">
			{#if !detailsFull}
				<kbd>&#9166;</kbd> save & add another <span class="sep">&middot;</span>
			{/if}
			<kbd>esc</kbd> done
		</p>
	{:else if detailsFull}
		<p class="field-hint">
			An entry holds at most {MAX_DETAILS} details.{details.length > MAX_DETAILS
				? ' The last one here is not saved.'
				: ''}
		</p>
	{:else}
		<button type="button" class="chip dashed detail-add-chip" onclick={addDetail}>
			+ Add detail
		</button>
	{/if}

	{#if assetsConfigured}
		<EntityGallery
			bind:this={galleryEditor}
			{entityId}
			initial={gallery}
			onStatus={(status) => {
				galleryStatus = status;
				onStatus(worstSaveStatus(entryStatus, galleryStatus));
			}}
		/>
	{/if}

	{#if kind === 'character' && (assistantEnabled || arc?.summaryMd)}
		<div class="section-label">Arc across the stories</div>
		{#if arc?.summaryMd}
			<!-- eslint-disable-next-line svelte/no-at-html-tags (reply renderer escapes raw HTML) -->
			<div class="arc-text reply-md">{@html renderReplyMarkdown(arc.summaryMd)}</div>
			{#if arc.stale}
				<p class="field-hint">
					This is out of date.
					{#if assistantEnabled && entity.universeId}
						Select Refresh arc to write it again from the scenes as they are now.
					{/if}
				</p>
			{/if}
			{#if assistantEnabled && entity.universeId && staleSummaryNote}
				<p class="field-hint">{staleSummaryNote}</p>
			{/if}
		{:else}
			<p class="field-hint">
				The Assistant can write what happens to this character across your stories, from the scenes
				they appear in.
			</p>
		{/if}
		{#if assistantEnabled && entity.universeId}
			<div class="assist-enrich">
				<button class="btn btn-secondary" type="button" disabled={writingArc} onclick={writeArc}>
					{writingArc ? 'Writing...' : arc?.summaryMd ? 'Refresh arc' : 'Write arc'}
				</button>
			</div>
		{/if}
	{/if}

	{#if storyId}
		<div class="section-label">In this book</div>
		{#if membership}
			<div class="member-row">
				{#if membership.member}
					<span class="member-note">Declared in this story.</span>
					<button class="member-btn" type="button" onclick={() => setMembership(false)}>
						Remove from this story
					</button>
				{:else}
					{#if membership.mentioned}
						<span class="member-note">Mentioned in this story's prose.</span>
					{/if}
					<button class="member-btn" type="button" onclick={() => setMembership(true)}>
						Appears in this story
					</button>
				{/if}
			</div>
		{/if}
		<textarea
			class="area-input"
			rows="3"
			placeholder="Notes that apply only to this story."
			aria-label="In this book"
			bind:value={notes}
			autocomplete="off"
			oninput={scheduleSave}></textarea>
	{/if}

	<form class="delete-row" method="POST" action="?/deleteEntity" use:enhance={deleteEntry}>
		<input type="hidden" name="entityId" value={entityId} />
		<button class="btn btn-danger btn-sm" type="submit" disabled={flow.conflict !== null}>
			Delete {noun}
		</button>
	</form>
</div>

<style>
	.delete-row {
		margin-top: 28px;
	}
	.assist-enrich {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-wrap: wrap;
		margin: 12px 0 0;
	}
	.arc-text {
		margin: 4px 0 0;
		font-size: 13.5px;
		line-height: 1.55;
		color: var(--text);
	}
	.assist-ask {
		margin: 8px 0 0;
	}
	.assist-ask-actions {
		display: flex;
		gap: 8px;
		margin-top: 6px;
	}
	.assist-note {
		font-size: 12.5px;
		color: var(--text-faint);
	}
	.assist-suggestions {
		margin-top: 12px;
		padding: 10px 12px;
		border: 1px solid var(--accent-line);
		border-radius: 10px;
		background: var(--bg-card);
	}
	.assist-row {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 7px 0;
		border-top: 1px solid var(--border);
	}
	.assist-row:first-of-type {
		border-top: 0;
	}
	.assist-kind {
		flex: none;
		min-width: 64px;
		font-size: 11px;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--text-faint);
	}
	.assist-value {
		flex: 1;
		font-size: 13.5px;
		color: var(--text);
	}
	.assist-actions {
		display: inline-flex;
		gap: 6px;
		flex: none;
	}
	.btn-sm {
		padding: 4px 10px;
		font-size: 12.5px;
	}

	.rename-offer {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		flex-wrap: wrap;
		margin: 10px 0 0;
		padding: 10px 12px;
		border: 1px solid var(--accent-line, var(--accent));
		border-radius: var(--radius, 9px);
		background: var(--accent-soft);
		font-size: 13px;
	}
	.rename-text {
		flex: 1;
		min-width: 200px;
	}
	.rename-actions {
		display: inline-flex;
		gap: 8px;
		flex: none;
	}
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
	.field-hint {
		color: var(--text-faint);
		font-size: 12.5px;
		margin: -4px 0 4px;
	}
	.line-input,
	.area-input {
		width: 100%;
		background: var(--bg-inset);
		border: 1px solid var(--border);
		border-radius: var(--radius-sm, 6px);
		color: var(--text);
		font-size: 13.5px;
		line-height: 1.55;
		padding: 8px 10px;
		outline: none;
		resize: vertical;
	}
	.line-input:focus,
	.area-input:focus {
		border-color: var(--accent-line);
	}
	.line-input::placeholder,
	.area-input::placeholder {
		color: var(--text-faint);
	}
	.editor-cm {
		min-height: 180px;
		padding: 4px 0 12px;
	}
	/* Editable cells inside the design system's .fields grid: the inputs
	   carry the .k / .v typography. */
	.detail-k,
	.detail-v {
		width: 100%;
		border: 0;
		background: none;
		color: var(--text);
		outline: none;
		padding: 0;
	}
	.detail-k {
		font-size: 11px;
		letter-spacing: 0.07em;
		text-transform: uppercase;
		color: var(--text-faint);
		margin-bottom: 4px;
	}
	.detail-k::placeholder,
	.detail-v::placeholder {
		color: var(--text-faint);
		text-transform: none;
		letter-spacing: normal;
	}
	.detail-v {
		font-size: 14px;
	}
	.detail-v-row {
		display: flex;
		align-items: center;
		gap: 6px;
	}
	.detail-remove {
		border: 0;
		background: none;
		color: var(--text-faint);
		font-size: 14px;
		line-height: 1;
		padding: 0 2px;
		cursor: pointer;
	}
	.detail-remove:hover {
		color: var(--text);
	}
	.detail-add-chip {
		margin-top: 10px;
	}
	/* Saved details read as plain cells; click one to edit it. */
	.detail-cell {
		display: block;
		width: 100%;
		text-align: left;
		border: 0;
		font: inherit;
		cursor: pointer;
	}
	.detail-cell:hover {
		background: var(--bg-hover);
	}
	.detail-editing {
		box-shadow: inset 0 0 0 1.5px var(--accent-line);
	}
	/* Completes the row when the count is odd, so the grid's gap colour
	   never shows as a big empty block. */
	.detail-filler {
		background: var(--bg-inset);
	}
	.details-foot {
		display: flex;
		align-items: center;
		gap: 6px;
		color: var(--text-faint);
		font-family: var(--font-ui);
		font-size: 11.5px;
		margin: 8px 0 0;
	}
	.details-foot kbd {
		font-family: var(--font-mono);
		font-size: 10.5px;
		border: 1px solid var(--border);
		border-radius: 4px;
		padding: 0 4px;
	}
	.details-foot .sep {
		color: var(--text-faint);
	}
	.member-row {
		display: flex;
		align-items: center;
		gap: 10px;
		font-size: 13px;
		margin-bottom: 8px;
	}
	.member-note {
		color: var(--text-muted);
	}
	.member-btn {
		border: 1px solid var(--border);
		border-radius: var(--radius-sm, 6px);
		background: none;
		color: var(--text-muted);
		font-size: 12.5px;
		padding: 5px 10px;
		cursor: pointer;
	}
	.member-btn:hover {
		color: var(--text);
		border-color: var(--accent-line);
	}
</style>
