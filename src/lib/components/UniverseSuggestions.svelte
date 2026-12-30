<script lang="ts">
	import { tick } from 'svelte';
	import type { SubmitFunction } from '$app/forms';
	import { beforeNavigate, invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { enhance } from '#lib/enhance';
	import { withQuery } from '#lib/href';
	import { leaveGuard } from '#lib/saved-form.svelte';
	import FormStatus from './FormStatus.svelte';
	import SuggestedChange from './SuggestedChange.svelte';
	import type { listProposals } from '#lib/server/proposals';

	// What the Assistant or a connected app proposed for this universe and the
	// writer has not decided: entries it may be missing, changes to entries, scene
	// summaries, and scene splits. The forms post to the page's own actions
	// (?/decideEntity, ?/decideChange, ?/decideSummary, ?/decideSplit).
	// Drafts from apps are decided on their scene, so they are only listed.
	type Proposals = Awaited<ReturnType<typeof listProposals>>;
	let {
		universeId,
		entities,
		changes,
		summaries,
		splits,
		drafts,
		message = '',
		done = ''
	}: {
		universeId: string;
		entities: Proposals['entities'];
		changes: Proposals['changes'];
		summaries: Proposals['summaries'];
		splits: Proposals['splits'];
		drafts: Proposals['drafts'];
		// The outcome of the last decision.
		message?: string;
		done?: string;
	} = $props();

	// A decision takes its row away. Focus goes to the row that takes its
	// place (or the one before, once the last is gone), and to the list's
	// heading once the list is empty, so a keyboard or screen reader user
	// carries on from where they were.
	const decide: SubmitFunction = ({ formElement }) => {
		const block = formElement.closest('.admin-block');
		const row = formElement.closest('.list-row');
		const index = row ? Array.from(block?.querySelectorAll('.list-row') ?? []).indexOf(row) : -1;
		return async ({ result, update }) => {
			await update();
			// A refusal means the row shows something older: update() reloads only on success.
			if (result.type === 'failure') await invalidateAll();
			await tick();
			const lost = !document.activeElement || document.activeElement === document.body;
			if (result.type !== 'success' && !lost) return;
			const rows = block?.querySelectorAll<HTMLElement>('.list-row') ?? [];
			const next = rows[index] ?? rows[rows.length - 1];
			const target =
				next?.querySelector<HTMLElement>('button') ??
				block?.querySelector<HTMLElement>('.admin-block-title');
			target?.focus();
		};
	};

	// A summary changed here is kept only by accepting it. By slot, so the writer's
	// words stay when a newer suggestion takes the place of the one they changed.
	let edited = $state<Record<string, string>>({});
	const changed = (item: Proposals['summaries'][number]) =>
		(edited[item.slot] ?? item.summary) !== item.summary;
	const holdsLeaving = leaveGuard(() => ({ unsaved: summaries.some(changed), saving: false }), {
		// This stays mounted behind the other settings sections.
		onLeave: () => (edited = {})
	});
	beforeNavigate((navigation) => void holdsLeaving(navigation));

	const KIND: Record<Proposals['entities'][number]['kind'], string> = {
		character: 'Character',
		place: 'Place',
		lore: 'Lore entry'
	};
	const FIELD = { summary: 'Summary', description: 'Description', alias: 'Another name' };
</script>

<FormStatus live error={message || null} success={done || null} />

<div class="admin-block">
	<div class="admin-block-head">
		<h2 class="admin-block-title" tabindex="-1">Suggested entries</h2>
		<p class="admin-block-sub">
			Characters, places and lore entries that your Assistant or a connected app found in your
			writing. Accept one to add it to this universe, or dismiss it. Nothing is added until you
			accept.
		</p>
	</div>
	{#if entities.length === 0}
		<div class="admin-card">
			<div class="empty-state tight">
				<p class="empty-state-text">No suggested entries are waiting.</p>
			</div>
		</div>
	{:else}
		<div class="admin-card tight">
			<div class="attn-list">
				{#each entities as entry (entry.id)}
					<div class="list-row">
						<div class="list-main">
							<div class="list-title">{entry.name}</div>
							<div class="list-sub">{KIND[entry.kind]}. Suggested by {entry.from}.</div>
							{#if entry.description}
								<div class="list-sub keep-lines">{entry.description}</div>
							{/if}
							{#if entry.seenIn}
								<div class="list-sub">Seen in: {entry.seenIn}</div>
							{/if}
						</div>
						<form method="POST" action="?/decideEntity" class="list-actions" use:enhance={decide}>
							<input type="hidden" name="id" value={entry.id} />
							<button
								type="submit"
								name="decision"
								value="accept"
								class="btn btn-primary btn-sm"
								aria-label="Accept {entry.name}"
							>
								Accept
							</button>
							<button
								type="submit"
								name="decision"
								value="dismiss"
								class="btn btn-ghost btn-sm"
								aria-label="Dismiss {entry.name}"
							>
								Dismiss
							</button>
						</form>
					</div>
				{/each}
			</div>
		</div>
	{/if}
</div>

<div class="admin-block">
	<div class="admin-block-head">
		<h2 class="admin-block-title" tabindex="-1">Suggested changes to entries</h2>
		<p class="admin-block-sub">
			Corrections and additions to entries you already have. They wait on the entry in Plan too. An
			entry stays as it is until you accept.
		</p>
	</div>
	{#if changes.length === 0}
		<div class="admin-card">
			<div class="empty-state tight">
				<p class="empty-state-text">No suggested changes are waiting.</p>
			</div>
		</div>
	{:else}
		<div class="admin-card tight">
			<div class="attn-list">
				{#each changes as change (change.id)}
					{@const what =
						change.field === 'detail' ? (change.label ?? 'Detail') : FIELD[change.field]}
					<div class="list-row">
						<div class="list-main">
							<div class="list-title">
								<a
									href={withQuery(resolve('/universes/[id]/plan', { id: universeId }), {
										entity: change.entityId
									})}
								>
									{change.name}
								</a>
							</div>
							<div class="list-sub">{what}. Suggested by {change.from}.</div>
							<div id="change-{change.id}"><SuggestedChange {change} /></div>
						</div>
						<form method="POST" action="?/decideChange" class="list-actions" use:enhance={decide}>
							<input type="hidden" name="id" value={change.id} />
							<button
								type="submit"
								name="decision"
								value="accept"
								class="btn btn-primary btn-sm"
								aria-describedby="change-{change.id}"
								aria-label="Accept the change to {change.name}: {what}"
							>
								Accept
							</button>
							<button
								type="submit"
								name="decision"
								value="dismiss"
								class="btn btn-ghost btn-sm"
								aria-describedby="change-{change.id}"
								aria-label="Dismiss the change to {change.name}: {what}"
							>
								Dismiss
							</button>
						</form>
					</div>
				{/each}
			</div>
		</div>
	{/if}
</div>

<div class="admin-block">
	<div class="admin-block-head">
		<h2 class="admin-block-title" tabindex="-1">Suggested scene summaries</h2>
		<p class="admin-block-sub">
			The Assistant reads scene summaries to know what happens in your story. Accept one as it is,
			or change it first. One you change counts as your own and is never rewritten.
		</p>
	</div>
	{#if summaries.length === 0}
		<div class="admin-card">
			<div class="empty-state tight">
				<p class="empty-state-text">No suggested summaries are waiting.</p>
			</div>
		</div>
	{:else}
		<div class="admin-card tight">
			<div class="attn-list">
				{#each summaries as item (item.slot)}
					{@const sceneName = item.sceneTitle ?? 'Untitled scene'}
					<form
						method="POST"
						action="?/decideSummary"
						class="list-row summary-row"
						use:enhance={(input) => {
							const { slot } = item;
							const after = decide(input);
							return async (outcome) => {
								await (
									await after
								)?.(outcome);
								// After the update, whose form reset writes to the box.
								if (outcome.result.type === 'success') delete edited[slot];
							};
						}}
					>
						<div class="list-main">
							<div class="list-title">
								<a
									href={withQuery(resolve('/stories/[id]', { id: item.storyId }), {
										scene: item.sceneId
									})}
								>
									{sceneName}
								</a>
								in {item.storyTitle}
							</div>
							<div class="list-sub">Suggested by {item.from}.</div>
							{#if item.sceneChanged}
								<div class="list-sub">The scene has changed since this was suggested.</div>
							{/if}
							<div class="list-sub keep-lines">
								Now: {item.current.trim() || 'no summary'}
							</div>
							{#if item.writersOwn}
								<div class="list-sub">
									You wrote the current summary. Accepting replaces your text.
								</div>
							{/if}
							<input type="hidden" name="id" value={item.id} />
							<input type="hidden" name="replaces" value={item.current} />
							<input type="hidden" name="replacesOwn" value={item.writersOwn} />
							<label class="field-label" for="summary-{item.id}">New summary of {sceneName}</label>
							<textarea
								class="input"
								id="summary-{item.id}"
								name="summary"
								rows="3"
								bind:value={
									() => edited[item.slot] ?? item.summary,
									(value) => {
										if (value === item.summary) delete edited[item.slot];
										else edited[item.slot] = value;
									}
								}></textarea>
							{#if changed(item)}
								<div class="list-sub keep-lines">As suggested: {item.summary}</div>
							{/if}
						</div>
						<div class="list-actions">
							<button
								type="submit"
								name="decision"
								value="accept"
								class="btn btn-primary btn-sm"
								aria-label="{item.writersOwn
									? 'Replace mine with'
									: 'Accept'} the summary of {sceneName}"
							>
								{item.writersOwn ? 'Replace mine' : 'Accept'}
							</button>
							<button
								type="submit"
								name="decision"
								value="dismiss"
								class="btn btn-ghost btn-sm"
								aria-label="Dismiss the summary of {sceneName}"
							>
								Dismiss
							</button>
						</div>
					</form>
				{/each}
			</div>
		</div>
	{/if}
</div>

<div class="admin-block">
	<div class="admin-block-head">
		<h2 class="admin-block-title" tabindex="-1">Proposed scene splits</h2>
		<p class="admin-block-sub">
			Places where a connected app thinks a scene should become two. Select "Split here" to split
			the scene at the quoted words, or dismiss the proposal. The scene stays as it is until you
			split it.
		</p>
	</div>
	{#if splits.length === 0}
		<div class="admin-card">
			<div class="empty-state tight">
				<p class="empty-state-text">No proposed splits are waiting.</p>
			</div>
		</div>
	{:else}
		<div class="admin-card tight">
			<div class="attn-list">
				{#each splits as split (split.id)}
					{@const sceneName = split.sceneTitle ?? 'Untitled scene'}
					<div class="list-row">
						<div class="list-main">
							<div class="list-title">
								<a
									href={withQuery(resolve('/stories/[id]', { id: split.storyId }), {
										scene: split.sceneId
									})}
								>
									{sceneName}
								</a>
								in {split.storyTitle}
							</div>
							<div class="list-sub">Proposed by {split.from}.</div>
							{#if split.rationale}
								<div class="list-sub">{split.rationale}</div>
							{/if}
							<div class="list-sub">The new scene would start at: "{split.before}"</div>
						</div>
						<form method="POST" action="?/decideSplit" class="list-actions" use:enhance={decide}>
							<input type="hidden" name="id" value={split.id} />
							<button
								type="submit"
								name="decision"
								value="confirm"
								class="btn btn-primary btn-sm"
								aria-label="Split here: {sceneName}"
							>
								Split here
							</button>
							<button
								type="submit"
								name="decision"
								value="dismiss"
								class="btn btn-ghost btn-sm"
								aria-label="Dismiss the split of {sceneName}"
							>
								Dismiss
							</button>
						</form>
					</div>
				{/each}
			</div>
		</div>
	{/if}
</div>

<div class="admin-block">
	<div class="admin-block-head">
		<h2 class="admin-block-title">Scene drafts from apps</h2>
		<p class="admin-block-sub">
			Drafts a connected app wrote for a scene. Open the scene to read the draft, then keep or
			discard it there. The scene stays as it is until you keep the draft.
		</p>
	</div>
	{#if drafts.length === 0}
		<div class="admin-card">
			<div class="empty-state tight">
				<p class="empty-state-text">No drafts from apps are waiting.</p>
			</div>
		</div>
	{:else}
		<div class="admin-card tight">
			<div class="attn-list">
				{#each drafts as draft (draft.id)}
					{@const sceneName = draft.sceneTitle ?? 'Untitled scene'}
					<div class="list-row">
						<div class="list-main">
							<div class="list-title">
								{sceneName} in {draft.storyTitle}
							</div>
							{#if draft.note}
								<div class="list-sub">{draft.note}</div>
							{/if}
						</div>
						<div class="list-actions">
							<a
								class="btn btn-ghost btn-sm"
								href={withQuery(resolve('/stories/[id]', { id: draft.storyId }), {
									scene: draft.sceneId,
									draft: 'show'
								})}
								aria-label="Open the draft for {sceneName}"
							>
								Open draft
							</a>
						</div>
					</div>
				{/each}
			</div>
		</div>
	{/if}
</div>

<style>
	/* A description is plain text that may come in several lines. */
	.keep-lines {
		white-space: pre-line;
	}
</style>
