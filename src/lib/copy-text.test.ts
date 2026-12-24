import { afterEach, expect, it, vi } from 'vitest';
import { activity } from './activity.svelte';
import { copyText } from './copy-text';

afterEach(() => vi.unstubAllGlobals());

it('copies, or says it could not', async () => {
	const writeText = vi.fn(async () => {});
	vi.stubGlobal('navigator', { clipboard: { writeText } });
	expect(await copyText('a link')).toBe(true);
	expect(writeText).toHaveBeenCalledWith('a link');
	expect(activity.items).toEqual([]);

	// Plain http has no clipboard at all.
	vi.stubGlobal('navigator', {});
	expect(await copyText('a link')).toBe(false);
	expect(activity.items).toMatchObject([{ state: 'failed', label: 'Could not copy' }]);
});
