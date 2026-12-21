import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import DiffView from './DiffView.svelte';

const text = (side?: 'from' | 'to') =>
	render(DiffView, {
		props: { from: 'Kept.\nOld line.\n', to: 'Kept.\nNew line.\n', side }
	}).body.replace(/<!--[^>]*-->/g, '');

describe('DiffView', () => {
	it('shows one version per side of a compare, marking what only it has', () => {
		expect(text('from')).toContain('Old line.');
		expect(text('from')).not.toContain('New line.');
		expect(text('to')).toContain('New line.');
		expect(text('to')).not.toContain('Old line.');
		expect(text('to')).toContain('Only in this version');
	});

	it('shows both, added and removed, without a side', () => {
		expect(text()).toContain('Old line.');
		expect(text()).toContain('New line.');
	});
});
