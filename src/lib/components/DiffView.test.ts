import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import DiffView from './DiffView.svelte';

const html = (side?: 'from' | 'to', from = 'Kept.\nOld line.\n', to = 'Kept.\nNew line.\n') =>
	render(DiffView, { props: { from, to, side } }).body.replace(/<!--[^>]*-->/g, '');
// The text as read, without the hidden labels.
const text = (side?: 'from' | 'to') =>
	html(side)
		.replace(/<span class="visually-hidden[^"]*">[^<]*<\/span>/g, '')
		.replace(/<[^>]*>/g, '');

describe('DiffView', () => {
	it('shows one version per side of a compare, marking what only it has', () => {
		expect(text('from')).toContain('Old line.');
		expect(text('from')).not.toContain('New line.');
		expect(text('to')).toContain('New line.');
		expect(text('to')).not.toContain('Old line.');
		expect(html('to')).toContain('Only in this version');
	});

	it('marks only the changed words side by side', () => {
		const from = html('from', 'One two three.', 'One four three.');
		expect(from).toMatch(/Only in this version:\s*<\/span>two</);
		expect(from).toContain('<span>One </span>');
	});

	it('shows both, added and removed, without a side', () => {
		expect(text()).toContain('Old line.');
		expect(text()).toContain('New line.');
	});
});
