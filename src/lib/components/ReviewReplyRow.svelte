<script lang="ts">
	import { page } from '$app/state';
	import { enhance } from '#lib/enhance';
	import { confirmEnhance } from '#lib/confirm.svelte';
	import Icon from './Icon.svelte';
	import ReviewAvatar from './ReviewAvatar.svelte';
	import { formatDateTime } from '#lib/format';
	import { renderReplyMarkdown } from '#lib/markdown';

	// One reply in a card's discussion list, shared by the comment and
	// suggestion cards. retractAction names the form action for deleting your
	// own reply; null hides the control.
	let {
		reply,
		retractAction = null
	}: {
		reply: {
			id: string;
			authorName: string;
			isOwner: boolean;
			isAssistant: boolean;
			isApp?: boolean;
			mine: boolean;
			body: string;
			// In a pattern note, the edit of the note it is about.
			suggestionId?: string | null;
			createdAt: Date | string;
		};
		retractAction?: string | null;
	} = $props();
</script>

<div class="rv-reply-row">
	<ReviewAvatar
		author={{
			isOwner: reply.isOwner,
			isAssistant: reply.isAssistant,
			isApp: reply.isApp,
			name: reply.authorName
		}}
		size={20}
	/>
	<div class="rv-reply-main">
		<div class="rv-reply-head">
			<span class="rv-reply-name">{reply.authorName}</span>
			<span class="rv-reply-when">{formatDateTime(reply.createdAt, page.data.timeZone)}</span>
			{#if reply.suggestionId}<span class="rv-reply-when">About one of the edits</span>{/if}
			{#if reply.mine && retractAction}
				<form
					method="POST"
					action={retractAction}
					class="rv-reply-del"
					use:enhance={confirmEnhance({
						title: 'Delete your reply?',
						body: 'This cannot be undone.',
						confirmLabel: 'Delete reply',
						danger: true
					})}
				>
					<input type="hidden" name="commentId" value={reply.id} />
					<button type="submit" title="Delete your reply" aria-label="Delete your reply">
						<Icon name="trash" size={12} />
					</button>
				</form>
			{/if}
		</div>
		{#if reply.isAssistant || reply.isApp}
			<!-- eslint-disable-next-line svelte/no-at-html-tags (reply renderer escapes raw HTML) -->
			<div class="rv-reply-body reply-md">{@html renderReplyMarkdown(reply.body)}</div>
		{:else}
			<div class="rv-reply-body">{reply.body}</div>
		{/if}
	</div>
</div>
