import { flashActivity } from '#lib/activity.svelte';

// Puts text on the clipboard and resolves to whether it got there. A refusal,
// or a page on plain http (which has no clipboard), says so in a card.
export async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		flashActivity('failed', 'Could not copy', 'Select the text and copy it instead.');
		return false;
	}
}
