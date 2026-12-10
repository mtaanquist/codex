import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CARD_CLICK_DELAY_MS, focusOnCardClick } from './review-card-click';

describe('focusOnCardClick', () => {
	const inside = { id: 'inside' };
	const card = { contains: (node: unknown) => node === inside };
	let selection: { isCollapsed: boolean; anchorNode: unknown; focusNode: unknown };
	const click = (detail: number) => ({ detail, currentTarget: card }) as unknown as MouseEvent;

	beforeEach(() => {
		vi.useFakeTimers();
		selection = { isCollapsed: true, anchorNode: null, focusNode: null };
		vi.stubGlobal('window', { getSelection: () => selection });
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('jumps once the double-click window has passed', () => {
		const focus = vi.fn();
		focusOnCardClick(click(1), focus);
		expect(focus).not.toHaveBeenCalled();
		vi.advanceTimersByTime(CARD_CLICK_DELAY_MS);
		expect(focus).toHaveBeenCalledOnce();
	});

	it('does not jump for a double click that selects a word', () => {
		const focus = vi.fn();
		focusOnCardClick(click(1), focus);
		focusOnCardClick(click(2), focus);
		vi.advanceTimersByTime(CARD_CLICK_DELAY_MS * 2);
		expect(focus).not.toHaveBeenCalled();
	});

	it('does not jump when the click ends a selection inside the card', () => {
		const focus = vi.fn();
		selection = { isCollapsed: false, anchorNode: inside, focusNode: inside };
		focusOnCardClick(click(1), focus);
		vi.advanceTimersByTime(CARD_CLICK_DELAY_MS);
		expect(focus).not.toHaveBeenCalled();
	});
});
