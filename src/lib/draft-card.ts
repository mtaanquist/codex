import { tick } from 'svelte';
import { pollPause } from './activity.svelte';
import { apiErrorMessage } from './format';

// What the Assistant's scene and chapter draft cards (AssistantDraft,
// AssistantChapterDraft) share.

// What a GET answers under `key`: null when there is none, undefined when it
// could not be read (offline, a server fault), which is not the same as none.
export async function readDraftState<T>(
	path: string,
	query: Record<string, string>,
	key: string
): Promise<T | null | undefined> {
	try {
		const response = await fetch(`${path}?${new URLSearchParams(query)}`);
		if (!response.ok) return undefined;
		return ((await response.json()) as Record<string, T | null>)[key];
	} catch {
		return undefined;
	}
}

// Reads, trying again until there is an answer; `unread` says whether the
// last try failed. Null also when the card has gone meanwhile; callers check
// that it is still alive.
export async function readSurely<T>(
	read: () => Promise<T | null | undefined>,
	alive: () => boolean,
	unread: (value: boolean) => void
): Promise<T | null> {
	const startedAt = Date.now();
	for (;;) {
		const found = await read();
		if (!alive()) return null;
		if (found !== undefined) {
			unread(false);
			return found;
		}
		unread(true);
		await pollPause(startedAt);
		if (!alive()) return null;
	}
}

// Runs a change to what a card shows, and keeps keyboard focus when the
// control that had it went away: on the card while it still shows, else back
// with the panel (onClose).
export async function stepKeepingFocus(
	card: () => HTMLElement | undefined,
	change: () => void,
	onClose?: () => void
): Promise<void> {
	const inside = card()?.contains(document.activeElement) ?? false;
	change();
	await tick();
	if (!inside || card()?.contains(document.activeElement)) return;
	const shown = card();
	if (shown) shown.focus();
	else onClose?.();
}

export async function revealCard(card: () => HTMLElement | undefined): Promise<void> {
	await tick();
	card()?.scrollIntoView({ block: 'nearest' });
}

// Counts what a draft would send before anything runs. Counts are numbered:
// one that comes back after a newer count or a drop(), or when `current` says
// the form has changed meanwhile, is the cost of something else and gives no
// estimate.
export function draftCost<E>(url: string) {
	let counts = 0;
	return {
		// Forgets any count under way, as when the form opens again.
		drop() {
			counts += 1;
		},
		async count(
			body: Record<string, unknown>,
			current: () => boolean
		): Promise<{ estimate: E | null; error: string }> {
			const mine = ++counts;
			try {
				const response = await fetch(url, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ ...body, estimate: true })
				});
				if (!response.ok) {
					const error = await apiErrorMessage(response, 'The Assistant could not count the draft.');
					return { estimate: null, error };
				}
				const counted = (await response.json()) as E;
				return { estimate: mine === counts && current() ? counted : null, error: '' };
			} catch {
				return { estimate: null, error: 'Something went wrong reaching the Assistant.' };
			}
		}
	};
}
