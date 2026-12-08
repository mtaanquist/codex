import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	SETTINGS_CONTENTS_KEY,
	setSettingsContentsOpen,
	settingsContents,
	syncSettingsContents
} from './settings-contents.svelte';

let stored: Map<string, string>;
let dataset: Record<string, string>;

beforeEach(() => {
	stored = new Map();
	dataset = {};
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => stored.get(key) ?? null,
		setItem: (key: string, value: string) => stored.set(key, value),
		removeItem: (key: string) => stored.delete(key)
	});
	vi.stubGlobal('document', { documentElement: { dataset } });
	settingsContents.open = true;
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('settings contents choice', () => {
	it('is open until the writer closes it, and the close is remembered', () => {
		syncSettingsContents();
		expect(settingsContents.open).toBe(true);
		setSettingsContentsOpen(false);
		expect(stored.get(SETTINGS_CONTENTS_KEY)).toBe('closed');
		expect(dataset.settingsContents).toBe('closed');
		settingsContents.open = true;
		syncSettingsContents();
		expect(settingsContents.open).toBe(false);
	});

	it('forgets the close when reopened', () => {
		setSettingsContentsOpen(false);
		setSettingsContentsOpen(true);
		expect(stored.has(SETTINGS_CONTENTS_KEY)).toBe(false);
		expect(dataset.settingsContents).toBeUndefined();
	});

	it('keeps the pre-paint attribute in step with storage on sync', () => {
		dataset.settingsContents = 'closed';
		syncSettingsContents();
		expect(settingsContents.open).toBe(true);
		expect(dataset.settingsContents).toBeUndefined();
		stored.set(SETTINGS_CONTENTS_KEY, 'closed');
		syncSettingsContents();
		expect(settingsContents.open).toBe(false);
		expect(dataset.settingsContents).toBe('closed');
	});

	it('is applied before first paint from the same storage key', () => {
		const html = readFileSync('src/app.html', 'utf8');
		expect(html).toMatch(
			new RegExp(
				`localStorage\\.getItem\\(['"]${SETTINGS_CONTENTS_KEY}['"]\\)\\s*===\\s*['"]closed['"]`
			)
		);
	});
});
