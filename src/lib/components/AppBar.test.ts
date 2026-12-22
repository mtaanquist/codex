import { describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
import AppBar from './AppBar.svelte';
import { syncStatus } from '#lib/sync-status.svelte';

vi.mock('$app/state', () => ({
	page: { data: { user: { id: 'writer', displayName: 'W' } }, url: new URL('http://codex.test/') }
}));

// The bar's text, without Svelte's markers.
const bar = (saveStatus: 'saving' | 'offline' | 'saved') =>
	render(AppBar, { props: { saveStatus } }).body.replace(/<!--[^>]*-->/g, '');

describe('AppBar save indicator', () => {
	it('keeps the notices button beside the save pill, which speaks for the text', () => {
		Object.assign(syncStatus, {
			notices: [{ id: 'n1', at: 1, message: 'Changed.' }],
			scenes: 1,
			online: false
		});
		const html = bar('offline');
		expect(html).toContain('Offline, kept on this device');
		expect(html).toContain('Changed elsewhere (1)');
		expect(html).not.toContain('1 scene waiting');
		expect(html).toMatch(/aria-live="polite"[^>]*>Offline, kept on this device/);
		Object.assign(syncStatus, { notices: [], scenes: 0, online: true });
	});

	it('says the editor saved when nothing else waits', () => {
		expect(bar('saved')).toContain('Saved just now');
	});
});
