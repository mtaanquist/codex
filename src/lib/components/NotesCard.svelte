<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { afterNavigate, beforeNavigate, goto, invalidate, onNavigate } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { navigating, page } from '$app/state';
	import type { ResolvedPathname } from '$app/types';
	import Icon from './Icon.svelte';
	import NoteEditor from './NoteEditor.svelte';
	import NoteLine from './NoteLine.svelte';
	import type { SaveStatus } from '#lib/autosave';
	import type { NewNote, NoteCardItem, NoteListItem } from '#lib/wire-types';
	import {
		closeNotes,
		cursorElsewhere,
		leaving,
		newNoteHere,
		notesCard,
		notesPlace,
		openNote,
		openNotes
	} from '#lib/notes-card.svelte';
	import { originLabel } from '#lib/note-name';
	import { dropDraftForm, readDraftForm } from '#lib/draft-forms';
	import { apiErrorMessage } from '#lib/format';

	// The writer's notes in one small card over whatever page is open: a list
	// with search, and the note opened from it. It stays open across pages and
	// while the writer types elsewhere. Esc goes back one level.

	type OpenNote = {
		// Bumped per opening, so each gets an editor of its own.
		key: number;
		note: { id: string; title: string | null; bodyMd: string };
		create: NewNote | null;
		prefill: string;
		origin: { label: string; href: string | null } | null;
		belongs: Belongs;
		// Where it was first asked for, once moved before its first save was
		// answered: that save may have made it there.
		movedFrom?: Belongs;
	};
	type Belongs = { storyId: string | null; universeId: string | null; name: string };

	const SAVE_TEXT: Record<SaveStatus, string> = {
		idle: '',
		saving: 'Saving...',
		saved: 'Saved',
		offline: 'Offline, kept on this device',
		reload: 'Reload the page to keep saving',
		error: 'Not saved yet'
	};
	const NO_STORY: Belongs = { storyId: null, universeId: null, name: 'No story' };
	const listId = $props.id();

	let card = $state<HTMLElement>();
	let searchEl = $state<HTMLInputElement>();
	let listEl = $state<HTMLElement>();
	let editor = $state<NoteEditor>();

	let query = $state('');
	let items = $state.raw<NoteCardItem[]>([]);
	// The query the shown items are for; null before the first answer.
	let itemsQuery = $state<string | null>(null);
	let listFailed = $state(false);
	// 0 is New note; the notes follow.
	let selected = $state(0);
	// The note just left, marked once the list has it, until the writer moves on.
	let toMark: string | undefined;
	let open = $state.raw<OpenNote | null>(null);
	let status = $state<SaveStatus>('idle');
	let message = $state('');
	// What had focus before the card took it, and where the caret goes back.
	let restoreTo: HTMLElement | null = null;
	let listSeq = 0;
	let openSeq = 0;
	let searchTimer: ReturnType<typeof setTimeout> | undefined;
	// A change made in the open note was stored, so the page's own lists are old:
	// read again once the note is left (see freshNotes).
	let changed = false;
	// Notes saved here since their own page was last gone to, each with its last
	// save once it is left. Reading a note waits for that: before it, a note just
	// left would come back as it was.
	const saves: Record<string, Promise<unknown> | undefined> = {};
	leaving.allowed = () => editor?.mayClose() ?? true;
	// The ask the open note answers.
	let asked: string | null = null;

	const searching = $derived(query.trim() !== itemsQuery);
	const groups = $derived.by(() => {
		const { spot, story, universe } = notesPlace();
		const heading = {
			spot:
				spot?.kind === 'chat'
					? 'In this chat'
					: spot?.kind === 'scene'
						? 'On this scene'
						: `On ${spot?.name}`,
			chat: 'In the open chat',
			story: `In ${story?.name || 'this story'}`,
			universe: `In ${universe?.name || 'this universe'}`,
			other: story || universe || spot ? 'Everywhere else' : 'Your notes'
		};
		const shown: { name: string; items: { note: NoteCardItem; index: number }[] }[] = [];
		let last: string | null = null;
		items.forEach((note, at) => {
			if (note.group !== last) shown.push({ name: heading[note.group], items: [] });
			last = note.group;
			shown[shown.length - 1].items.push({ note, index: at + 1 });
		});
		return shown;
	});

	let newestLoad: Promise<void> = Promise.resolve();
	function load(): Promise<void> {
		return (newestLoad = loadList());
	}
	async function loadList() {
		clearTimeout(searchTimer);
		const seq = ++listSeq;
		const q = query.trim();
		const { spot, chat, story, universe } = notesPlace();
		const params = Object.entries({
			q,
			spot: spot?.id,
			chat: chat?.id,
			story: story?.id,
			universe: universe?.id
		}).flatMap(([name, value]) => (value ? [`${name}=${encodeURIComponent(value)}`] : []));
		const data = (await fetch(`/api/notes?${params.join('&')}`)
			.then((response) => (response.ok ? response.json() : null))
			.catch(() => null)) as { notes: NoteCardItem[] } | null;
		// Whoever waits for this one waits for the one that took its place.
		if (seq !== listSeq) return newestLoad;
		const newQuery = itemsQuery !== q;
		listFailed = !data;
		// Offline or failed: the notes already listed stay, for the same search.
		const marked = toMark ?? items[selected - 1]?.id;
		if (data || newQuery) items = data?.notes ?? [];
		itemsQuery = q;
		// A search means finding: Enter then opens the first match.
		if (newQuery && !toMark) selected = q && items.length > 0 ? 1 : 0;
		// The mark stays on its note, wherever that is now; on New note without one.
		else selected = items.findIndex((note) => note.id === marked) + 1;
	}

	// A note's last save can land after it was left.
	$effect(() => {
		void notesCard.changes;
		untrack(() => {
			if (notesCard.view === 'list') void load();
		});
	});

	function onSearch() {
		toMark = undefined;
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => void load(), 150);
	}

	// Lets the open note go: its last words are saved, and the lists that show
	// it read again. The note's own editor finishes the save as it closes.
	function leaveNote() {
		const saved = editor?.flushSave() ?? Promise.resolve();
		openSeq++;
		if (!open) return;
		const { id } = open.note;
		// With the one before, when it was left and opened again quickly.
		saves[id] = Promise.all([saved, saves[id]]);
		open = null;
		asked = null;
		if (changed) notesCard.changes++;
		changed = false;
	}

	async function showList() {
		if (!(await leaving.allowed())) return;
		toMark = open?.note.id;
		leaveNote();
		notesCard.view = 'list';
		await tick();
		if (!cursorElsewhere()) searchEl?.focus();
		await load();
	}

	// To another page: the cursor does not go back.
	function closeFor() {
		restoreTo = null;
		notesCard.view = 'closed';
	}

	function belongsNow(note: NewNote): Belongs {
		const { story, universe } = notesPlace();
		if (note.storyId && story) return { ...note, name: story.name };
		if (note.universeId && universe) return { ...note, name: universe.name };
		return NO_STORY;
	}

	async function show(id: string, isNew: boolean, forUniverse: boolean) {
		if (open) leaveNote();
		const seq = ++openSeq;
		message = '';
		status = 'idle';
		// At once, so Esc works from the card while the note is on its way, and the
		// editor can tell later that the writer went back to the page.
		card?.focus();
		if (isNew) {
			const create = newNoteHere(!!restoreTo?.closest('.assistant'), forUniverse);
			// shortcut: a quick note left unsaved in this tab before 6.0.0 starts the
			// next new note in its story; remove once no tab from before is open.
			const left = create.storyId
				? readDraftForm('quick-note', create.storyId, (value) =>
						typeof value === 'string' ? value : undefined
					)
				: undefined;
			asked = id;
			open = {
				key: seq,
				note: { id, title: null, bodyMd: '' },
				create,
				prefill: left ?? '',
				origin: { label: originLabel(create.origin), href: null },
				belongs: belongsNow(create)
			};
			return;
		}
		await saves[id];
		const response = await fetch(`/api/notes/${id}?open`).catch(() => null);
		const note = response?.ok
			? ((await response.json().catch(() => null)) as
					(Omit<NoteListItem, 'updatedAt'> & { bodyMd: string }) | null)
			: null;
		if (seq !== openSeq || notesCard.view !== 'note') return;
		if (!note) {
			message = response
				? await apiErrorMessage(response, 'That note could not be opened. Try again.')
				: 'That note could not be opened. Check your connection.';
			return;
		}
		asked = id;
		open = {
			key: seq,
			note: { id: note.id, title: note.title, bodyMd: note.bodyMd },
			create: null,
			prefill: '',
			origin: note.origin && { label: originLabel(note.origin), href: note.origin.href },
			belongs: {
				storyId: note.storyId,
				universeId: note.universeId,
				name: note.storyTitle ?? note.universeName ?? NO_STORY.name
			}
		};
	}

	// Each ask from outside or from the list.
	let wasClosed = true;
	// Before the card goes, while its editor can still save and it holds the focus.
	$effect.pre(() => {
		if (notesCard.view !== 'closed') return;
		untrack(() => {
			if (wasClosed) return;
			wasClosed = true;
			leaveNote();
			if (card?.contains(document.activeElement) && restoreTo?.isConnected) restoreTo.focus();
			restoreTo = null;
		});
	});
	$effect(() => {
		void notesCard.asks;
		untrack(() => {
			const { view, note, isNew, forUniverse } = notesCard;
			if (view === 'closed') return;
			const active = document.activeElement as HTMLElement | null;
			const opening = wasClosed;
			wasClosed = false;
			if (opening) {
				place();
				query = '';
				itemsQuery = null;
				items = [];
				selected = 0;
				toMark = undefined;
			}
			if (view === 'list') {
				searchEl?.focus();
				if (opening) void load();
			} else if (note === asked && open) {
				if (!active?.closest('.nc-note :is(input, .cm-editor)')) editor?.focusEnd();
			} else if (note && navigating.to?.url.searchParams.get('note') === note) {
				// Its own page is on the way.
				closeFor();
			} else if (note && page.data.selected?.id === note) {
				// Open on its own page already: two editors of one note would conflict.
				closeFor();
				document.querySelector<HTMLElement>('#main .cm-content')?.focus();
			} else if (note) {
				void show(note, isNew, forUniverse);
			}
		});
	});

	function choose(index: number) {
		if (index === 0) return void openNote('new', { fromList: true });
		// Results of an earlier search: Enter waits for this one's.
		if (searching) return;
		const note = items[index - 1];
		if (note) void openNote(note.id, { fromList: true });
	}

	async function onEnter() {
		// Pressed before the matches came: it means the first of them.
		const q = query.trim();
		if (searching && q) {
			await load();
			if (
				cursorElsewhere() ||
				query.trim() !== q ||
				searching ||
				listFailed ||
				notesCard.view !== 'list'
			)
				return;
		}
		choose(selected);
	}

	function onListKey(event: KeyboardEvent) {
		if (event.isComposing) return;
		if (event.key.startsWith('Arrow')) toMark = undefined;
		if (event.key === 'ArrowDown') selected = Math.min(selected + 1, items.length);
		else if (event.key === 'ArrowUp') selected = Math.max(selected - 1, 0);
		else if (event.key === 'Enter') void onEnter();
		else return;
		event.preventDefault();
	}
	$effect(() => {
		void selected;
		listEl?.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
	});

	// Each time the cursor comes into the card, from wherever the writer was last.
	function onCardFocus({ relatedTarget: from }: FocusEvent) {
		if (!(from instanceof HTMLElement)) return;
		if (!card?.contains(from) && !from.closest('[aria-modal="true"]')) restoreTo = from;
	}

	function onCardKey(event: KeyboardEvent) {
		// A find panel or a menu in the note took the key.
		if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
		event.preventDefault();
		event.stopPropagation();
		if (notesCard.view === 'note' && notesCard.fromList) void showList();
		else void closeNotes();
	}

	function onWindowKey(event: KeyboardEvent) {
		// The physical key, as Option changes the typed character on a Mac. Not
		// AltGr, which reads as Ctrl+Alt on Windows and types letters there.
		if (!(event.metaKey || event.ctrlKey) || !event.altKey || event.code !== 'KeyN') return;
		if (event.getModifierState('AltGraph') || event.repeat) return;
		// A dialog keeps the keyboard until it closes.
		if (document.querySelector('[aria-modal="true"]')) return;
		event.preventDefault();
		openNotes();
	}

	async function expand() {
		const id = open?.note.id;
		const from = navigations;
		await editor?.flushSave();
		// Read again: the note may have been made, or moved, since it opened.
		const note = await fetch(`/api/notes/${id}?open`)
			.then((response) => (response.ok ? response.json() : null))
			.catch(() => null);
		// The writer went somewhere else meanwhile.
		if (open?.note.id !== id || from !== navigations) return;
		if (!note) {
			message = 'That note is not saved yet, so its page cannot open.';
			return;
		}
		// beforeNavigate saves and closes the card first, as for any way there. The
		// server builds the address as an app path.
		await goto(note.href as ResolvedPathname);
	}

	// What the note can belong to from here, and what it belongs to now.
	const choices = $derived.by((): Belongs[] => {
		if (!open) return [];
		const { story, universe } = notesPlace();
		const list: Belongs[] = [];
		if (story) list.push({ storyId: story.id, universeId: universe?.id ?? null, name: story.name });
		if (universe) list.push({ storyId: null, universeId: universe.id, name: universe.name });
		list.push(NO_STORY);
		return list.some((choice) => keyOf(choice) === keyOf(open!.belongs))
			? list
			: [open.belongs, ...list];
	});
	const keyOf = (belongs: Belongs) => belongs.storyId ?? belongs.universeId ?? '';

	async function sendMove(id: string, { storyId, universeId }: Belongs): Promise<boolean> {
		const response = await fetch(`/api/notes/${id}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ storyId, universeId })
		}).catch(() => null);
		return response?.ok ?? false;
	}

	let moving = $state(false);
	async function move(to: Belongs) {
		const at = open;
		if (!at) return;
		moving = true;
		message = '';
		// So a first save on its way is answered, and the note is there or is not.
		await editor?.flushSave();
		const ask = { storyId: to.storyId, universeId: to.universeId };
		if (open === at && at.create) {
			open = {
				...at,
				belongs: to,
				movedFrom: at.movedFrom ?? at.belongs,
				create: { ...at.create, ...ask }
			};
		} else {
			const ok = await sendMove(at.note.id, to);
			if (ok) notesCard.changes++;
			if (open?.key === at.key) {
				if (ok) {
					open = { ...open, belongs: to };
				} else {
					// The menu goes back to what the note belongs to.
					open = { ...open };
					message = 'The note could not be moved. Try again.';
				}
			}
		}
		moving = false;
	}

	async function onCreated({ key, note, belongs, movedFrom }: OpenNote) {
		const { storyId } = movedFrom ?? belongs;
		if (storyId) dropDraftForm('quick-note', storyId);
		if (open?.key === key) open = { ...open, create: null, movedFrom: undefined };
		if (movedFrom && !(await sendMove(note.id, belongs)) && open?.key === key) {
			open = { ...open, belongs: movedFrom };
			message = 'The note could not be moved. Try again.';
		}
		notesCard.changes++;
	}

	// Beside the right pane, so the Assistant's message box stays free, until
	// the writer moves the card.
	let right = $state(18);
	let moved = $state<{ x: number; y: number } | null>(null);
	function place() {
		const pane = document.querySelector('.pane.right')?.getBoundingClientRect();
		const beside = pane && pane.width > 0 ? window.innerWidth - pane.left : 0;
		// Not where that leaves too little room for the card.
		right = window.innerWidth - beside > 420 ? beside + 18 : 12;
	}
	// Going to the page of the note open here, or on its way: saved and closed
	// first, or that page would load the text from before.
	let navigations = 0;
	beforeNavigate(async (navigation) => {
		const { to, willUnload, cancel } = navigation;
		const mine = ++navigations;
		const note = to?.url.searchParams.get('note');
		const here = notesCard.view === 'note' && note === notesCard.note;
		if (willUnload || !to || !note || !(here || saves[note])) return;
		cancel();
		const delta = navigation.type === 'popstate' ? navigation.delta : 0;
		// Kit undoes a held Back or Forward press with a history step of its own.
		const undone =
			delta && new Promise((done) => window.addEventListener('popstate', done, { once: true }));
		if (here) {
			if (!(await leaving.allowed())) return;
			closeFor();
			await tick();
		}
		await saves[note];
		await undone;
		// The writer went somewhere else meanwhile.
		if (mine !== navigations) return;
		saves[note] = undefined;
		// Kit may hold that page as it was, read when the pointer passed over a link
		// to it. Both drop that; this one reads nothing again.
		if (delta) {
			await invalidate(() => false);
			return history.go(delta);
		}
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- where the writer was going
		await goto(to.url, { refreshAll: true });
	});
	$effect(() => {
		void page.url;
		const pane = notesCard.view !== 'closed' && document.querySelector('.pane.right');
		if (!pane) return;
		const watch = new ResizeObserver(place);
		watch.observe(pane);
		return () => watch.disconnect();
	});
	// Kit takes the focus as a page change lands, also from a card opened, or
	// typed in, while the page was still loading.
	onNavigate(() => {
		const held = document.activeElement as HTMLElement | null;
		if (!card?.contains(held)) return;
		return () => {
			if (held?.isConnected && !cursorElsewhere()) held.focus();
		};
	});
	afterNavigate(() => {
		place();
		if (notesCard.view === 'list') void load();
	});

	function moveTo(x: number, y: number) {
		if (!card) return;
		moved = {
			x: Math.min(Math.max(x, 0), window.innerWidth - card.offsetWidth),
			y: Math.min(Math.max(y, 0), window.innerHeight - 48)
		};
	}
	let drag: { dx: number; dy: number } | null = null;
	function onDragStart(event: PointerEvent) {
		if (event.button !== 0 || !card) return;
		const box = card.getBoundingClientRect();
		drag = { dx: event.clientX - box.left, dy: event.clientY - box.top };
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
	}
	function onDragKey(event: KeyboardEvent) {
		const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[
			event.key
		];
		if (!by || !card) return;
		event.preventDefault();
		const box = card.getBoundingClientRect();
		moveTo(box.left + by[0] * 24, box.top + by[1] * 24);
	}
	function onResize() {
		place();
		if (moved) moveTo(moved.x, moved.y);
	}
</script>

<svelte:window onkeydown={onWindowKey} onresize={onResize} />

{#snippet grip()}
	<button
		class="icon-btn sm nc-grip"
		type="button"
		title="Move (drag, or arrow keys)"
		aria-label="Move the notes card with the arrow keys"
		onpointerdown={onDragStart}
		onpointermove={(event) => drag && moveTo(event.clientX - drag.dx, event.clientY - drag.dy)}
		onlostpointercapture={() => (drag = null)}
		onkeydown={onDragKey}
	>
		<Icon name="grip" size={14} />
	</button>
{/snippet}

{#snippet closeButton()}
	<button
		class="icon-btn sm"
		type="button"
		title="Close"
		aria-label="Close"
		onclick={() => void closeNotes()}
	>
		<Icon name="close" size={14} />
	</button>
{/snippet}

{#snippet noteTools()}
	<button
		class="icon-btn sm"
		type="button"
		title="New note"
		aria-label="New note"
		onclick={() => void openNote('new', { fromList: notesCard.fromList })}
	>
		<Icon name="plus" size={14} />
	</button>
	<button
		class="icon-btn sm"
		type="button"
		title="Back to the list"
		aria-label="Back to the list"
		onclick={() => void showList()}
	>
		<Icon name="list" size={14} />
	</button>
	<button
		class="icon-btn sm"
		type="button"
		title="Open in full"
		aria-label="Open in full"
		onclick={() => void expand()}
	>
		<Icon name="expand" size={14} />
	</button>
	{@render closeButton()}
{/snippet}

{#if notesCard.view !== 'closed'}
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<section
		bind:this={card}
		class="notes-card"
		tabindex="-1"
		aria-label="Notes"
		style:right={moved ? undefined : `${right}px`}
		style:left={moved ? `${moved.x}px` : undefined}
		style:top={moved ? `${moved.y}px` : undefined}
		style:bottom={moved ? 'auto' : undefined}
		style:max-height={moved ? `min(540px, calc(100dvh - ${moved.y}px))` : undefined}
		onkeydown={onCardKey}
		onfocusin={onCardFocus}
	>
		{#if notesCard.view === 'list'}
			<div class="nc-head">
				{@render grip()}
				<span class="nc-title">Notes</span>
				{@render closeButton()}
			</div>
			<div class="nc-search">
				<Icon name="search" size={14} />
				<input
					bind:this={searchEl}
					bind:value={query}
					type="text"
					placeholder="Search all notes"
					aria-label="Search all notes"
					autocomplete="off"
					role="combobox"
					aria-expanded="true"
					aria-controls="{listId}-list"
					aria-activedescendant="{listId}-{selected}"
					oninput={onSearch}
					onkeydown={onListKey}
				/>
			</div>
			<div class="nc-list" id="{listId}-list" role="listbox" aria-label="Notes" bind:this={listEl}>
				<button
					class="nc-row nc-new"
					class:active={selected === 0}
					id="{listId}-0"
					role="option"
					aria-selected={selected === 0}
					tabindex="-1"
					type="button"
					onclick={() => choose(0)}
				>
					<Icon name="plus" size={13} /> New note
				</button>
				{#each groups as group (group.name)}
					<div role="group" aria-label={group.name}>
						<div class="nc-label" aria-hidden="true">{group.name}</div>
						{#each group.items as { note, index } (note.id)}
							<button
								class="nc-row"
								class:active={selected === index}
								id="{listId}-{index}"
								role="option"
								aria-selected={selected === index}
								tabindex="-1"
								type="button"
								onclick={() => void openNote(note.id, { fromList: true })}
							>
								<NoteLine
									{note}
									origin={note.group !== 'spot' && note.group !== 'chat'}
									belongs={note.group === 'other'}
								/>
							</button>
						{/each}
					</div>
				{/each}
			</div>
			{#if listFailed}
				<p class="nc-message" role="alert">
					Your notes could not be loaded. You can still write a new one.
				</p>
			{:else if items.length === 0 && itemsQuery !== null}
				<p class="nc-message" role="status">
					{itemsQuery ? 'No notes match.' : 'No notes yet.'}
				</p>
			{/if}
			<div class="nc-foot">
				<span class="nc-keys">
					<kbd>&uarr;</kbd><kbd>&darr;</kbd> to choose, <kbd>Enter</kbd> to open
				</span>
				<a href={resolve('/notes')} onclick={closeFor}>All notes</a>
			</div>
		{:else if open}
			<!-- An each, not a key block: its item keeps its value after it is removed, and
			     the editor still reads its props for the last save then. -->
			{#each [open] as at (at.key)}
				<div class="nc-note">
					{@render grip()}
					<NoteEditor
						bind:this={editor}
						card
						note={at.note}
						create={at.create}
						prefill={at.prefill}
						onStatus={(next) => {
							if (next === 'saving') saves[at.note.id] ??= Promise.resolve();
							if (open?.key === at.key) {
								status = next;
								if (next === 'saved') changed = true;
							} else if (next === 'saved') notesCard.changes++;
						}}
						onCreated={() => onCreated(at)}
						tools={noteTools}
					/>
				</div>
				{#if message}<p class="nc-message" role="alert">{message}</p>{/if}
				<div class="nc-foot">
					<select
						class="nc-belongs"
						aria-label="Belongs to"
						disabled={moving}
						value={keyOf(at.belongs)}
						onchange={(event) => {
							const to = choices.find((choice) => keyOf(choice) === event.currentTarget.value);
							if (to) void move(to);
						}}
					>
						{#each choices as choice (keyOf(choice))}
							<option value={keyOf(choice)}>{choice.name}</option>
						{/each}
					</select>
					{#if at.origin}
						<span class="nc-origin">
							from
							{#if at.origin.href}
								<!-- The server builds the address as an app path. -->
								<a href={at.origin.href as ResolvedPathname}>{at.origin.label}</a>
							{:else}
								{at.origin.label}
							{/if}
						</span>
					{/if}
					<span class="nc-status" role="status">{SAVE_TEXT[status]}</span>
				</div>
			{/each}
		{:else}
			<div class="nc-head">
				<span class="nc-title">Note</span>
				{@render noteTools()}
			</div>
			<p class="nc-message" role={message ? 'alert' : 'status'}>{message || 'Opening...'}</p>
		{/if}
	</section>
{/if}

<style>
	.notes-card {
		position: fixed;
		bottom: 24px;
		/* Under the dialogs (100), over the page's own menus. */
		z-index: 80;
		width: min(360px, calc(100vw - 24px));
		max-height: min(540px, calc(100dvh - 90px));
		display: flex;
		flex-direction: column;
		background: var(--bg-elevated);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-lg);
		box-shadow: var(--shadow);
		overflow: hidden;
		outline: none;
	}
	.nc-head,
	.notes-card :global(.card-head) {
		display: flex;
		align-items: center;
		gap: 2px;
		flex: none;
		margin: 0;
		padding: 8px 10px 8px 34px;
		min-height: 45px;
		background: var(--bg-inset);
		border-bottom: 1px solid var(--border);
	}
	.nc-title {
		flex: 1;
		font-size: 13.5px;
		font-weight: 650;
	}
	.notes-card :global(.nc-grip) {
		position: absolute;
		top: 8px;
		left: 6px;
		cursor: grab;
		touch-action: none;
	}
	.nc-note {
		display: flex;
		flex-direction: column;
		min-height: 0;
	}
	.nc-search {
		display: flex;
		align-items: center;
		gap: 8px;
		flex: none;
		margin: 10px 12px 6px;
		padding: 0 10px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--bg-inset);
		color: var(--text-faint);
	}
	.nc-search:focus-within {
		outline: 2px solid color-mix(in oklab, var(--accent) 55%, transparent);
		outline-offset: 1px;
	}
	.nc-search input {
		flex: 1;
		min-width: 0;
		padding: 7px 0;
		border: 0;
		background: none;
		color: var(--text);
		font-size: 13.5px;
		outline: none;
	}
	.nc-list {
		padding: 0 6px 8px;
		overflow-y: auto;
	}
	.nc-label {
		padding: 8px 8px 3px;
		font-size: 11px;
		font-weight: 650;
		letter-spacing: 0.05em;
		text-transform: uppercase;
		color: var(--text-muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.nc-row {
		display: flex;
		align-items: center;
		width: 100%;
		padding: 7px 8px;
		border: 0;
		border-radius: var(--radius-sm, 6px);
		background: none;
		cursor: pointer;
	}
	.nc-row:hover {
		background: var(--bg-hover);
	}
	.nc-row.active {
		background: var(--accent-soft);
	}
	.nc-new {
		gap: 6px;
		color: var(--accent-ink);
		font-size: 13.5px;
		font-weight: 550;
	}
	.nc-message {
		margin: 0;
		padding: 8px 14px;
		font-size: 12.5px;
		color: var(--text-muted);
	}
	.nc-foot {
		display: flex;
		align-items: center;
		gap: 10px;
		flex: none;
		padding: 9px 12px;
		border-top: 1px solid var(--border);
		font-size: 12px;
		color: var(--text-muted);
	}
	.nc-foot a {
		color: var(--accent-ink);
	}
	.nc-keys {
		flex: 1;
	}
	.nc-belongs {
		max-width: 40%;
		padding: 3px 6px;
		border: 1px solid var(--border);
		border-radius: 99px;
		background: var(--bg-inset);
		color: var(--text);
		font: inherit;
		text-overflow: ellipsis;
	}
	.nc-origin {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.nc-status {
		margin-left: auto;
	}
	@media print {
		.notes-card {
			display: none;
		}
	}
</style>
