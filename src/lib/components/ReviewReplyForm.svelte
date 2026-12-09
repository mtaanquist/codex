<script lang="ts">
	import { enhance } from '#lib/enhance';
	import type { ActionResult } from '$app/forms';
	import { trackedJobs } from '#lib/activity.svelte';
	import { replyFailure } from '#lib/review-ui';
	import { MAX_COMMENT_LENGTH } from '#lib/review-shape';
	import FormStatus from './FormStatus.svelte';
	import Icon from './Icon.svelte';

	// The reply row shared by the comment and suggestion cards: the text field,
	// the "Assistant is replying..." note, and the post-submit trigger that asks
	// the Assistant to answer in its own threads. The cards differ only in the
	// action, the hidden id field, and how the thread id comes back. The
	// Assistant answers in the background, so the note also shows for an answer
	// asked for before the page was loaded.
	let {
		action,
		fieldName,
		fieldValue,
		threadId = null,
		placeholder = 'Reply...',
		assistant = null,
		assistantAnswers = false,
		threadIdFromResult,
		onAssistantReply = null
	}: {
		// The form action, e.g. "?/reply" or "?/replySuggestion".
		action: string;
		// The hidden id the action needs ("threadId" or "suggestionId").
		fieldName: string;
		fieldValue: string;
		// The thread the replies land in, once there is one.
		threadId?: string | null;
		placeholder?: string;
		// Set when the Assistant answers here; carries its name for the note.
		assistant?: { name: string } | null;
		// Whether a successful reply should trigger the Assistant's turn.
		assistantAnswers?: boolean;
		// The thread id to answer in, read from the reply result, or null to skip.
		threadIdFromResult: (result: ActionResult) => string | null;
		onAssistantReply?: ((threadId: string) => Promise<void>) | null;
	} = $props();

	let replyText = $state('');
	// While a reply is on its way the box keeps its text and the button waits,
	// so a failed reply can be fixed and sent again.
	let sending = $state(false);
	let failure = $state<string | null>(null);
	// Requests for an answer still in flight: from the post until the job they
	// queued settles. Every question is sent, also one asked while an answer
	// is on its way (the server folds it into a reply not yet started), so
	// several can be in flight at once.
	let asking = $state(0);
	// The tracked jobs also cover an answer asked for before the page was
	// loaded.
	const answering = $derived(
		asking > 0 ||
			(threadId !== null &&
				trackedJobs.list.some((job) => job.kind === 'reply' && job.threadId === threadId))
	);

	async function triggerAssistant(threadId: string) {
		if (!onAssistantReply) return;
		asking += 1;
		try {
			await onAssistantReply(threadId);
		} finally {
			asking -= 1;
		}
	}
</script>

{#if answering && assistant}
	<div class="rv-assistant-wait">
		<Icon name="sparkles" size={12} />
		{assistant.name} is replying...
	</div>
{/if}
<form
	method="POST"
	{action}
	class="rv-reply"
	use:enhance={({ formData }) => {
		const sent = String(formData.get('body') ?? '');
		sending = true;
		failure = null;
		return async ({ result, update }) => {
			sending = false;
			// Said under the box, so it is not handed to the page as well.
			failure = replyFailure(result);
			if (failure) return;
			// Only typing added while it was sent stays.
			replyText = replyText.startsWith(sent) ? replyText.slice(sent.length).trimStart() : replyText;
			await update({ reset: false });
			const threadId = threadIdFromResult(result);
			if (assistantAnswers && threadId) void triggerAssistant(threadId);
		};
	}}
>
	<input type="hidden" name={fieldName} value={fieldValue} />
	<input
		type="text"
		name="body"
		{placeholder}
		aria-label="Reply"
		bind:value={replyText}
		maxlength={MAX_COMMENT_LENGTH}
		required
	/>
	<button
		class="rv-reply-send"
		type="submit"
		disabled={sending || !replyText.trim()}
		aria-label="Send reply"
	>
		<Icon name="reply" size={15} />
	</button>
</form>
<!-- Only while there is something to say: an idle reply box adds no status
     region to the panel. The alert is read out when it appears. -->
{#if failure}<FormStatus error={failure} block />{/if}
