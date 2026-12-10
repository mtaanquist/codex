import { endsSelectionIn } from './review-ui';

// How long a review card waits after a click before it jumps to its passage,
// so the first click of a double-click (selecting a word) does not jump.
export const CARD_CLICK_DELAY_MS = 250;

// A click on one of these inside a card is for the control, not the card.
const CONTROLS = 'input, textarea, select, button, a, label, [contenteditable]';

let pending: ReturnType<typeof setTimeout> | undefined;

// A click on a review card jumps to its passage, unless the click was part of
// selecting words in the card (a drag that ends a selection, or a double or
// triple click) or went to a control in it, such as the reply field. Checked
// once the delay has passed, by which time a second click has either come or
// not.
export function focusOnCardClick(event: MouseEvent, focus: () => void): void {
	cancelCardClick();
	if (event.detail > 1) return;
	if ((event.target as Element | null)?.closest?.(CONTROLS)) return;
	const card = event.currentTarget as Element;
	pending = setTimeout(() => {
		pending = undefined;
		// A card that was resolved or decided in the meantime is gone.
		if (card.isConnected && !endsSelectionIn(window.getSelection(), card)) focus();
	}, CARD_CLICK_DELAY_MS);
}

// A click on a button inside a card stops a jump the card is still waiting
// to make.
export function cancelCardClick(): void {
	clearTimeout(pending);
	pending = undefined;
}
