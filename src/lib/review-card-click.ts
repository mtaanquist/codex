import { endsSelectionIn } from './review-ui';

// How long a review card waits after a click before it jumps to its passage,
// so the first click of a double-click (selecting a word) does not jump.
export const CARD_CLICK_DELAY_MS = 250;

let pending: ReturnType<typeof setTimeout> | undefined;

// A click on a review card jumps to its passage, unless the click was part of
// selecting words in the card: a drag that ends a selection, or a double or
// triple click. Checked once the delay has passed, by which time a second
// click has either come or not.
export function focusOnCardClick(event: MouseEvent, focus: () => void): void {
	clearTimeout(pending);
	pending = undefined;
	if (event.detail > 1) return;
	const card = event.currentTarget as Element;
	pending = setTimeout(() => {
		pending = undefined;
		if (!endsSelectionIn(window.getSelection(), card)) focus();
	}, CARD_CLICK_DELAY_MS);
}
