import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';

// The command palette: Ctrl+K opens it anywhere, search jumps to what it
// finds, and the contextual commands act on the open story.
test('command palette: search jumps to a story, commands create a scene', async ({ page }) => {
	await gotoReady(page, '/');

	const universeName = `Palette Test ${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(universeName);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${universeName} - settings`);
	const storyTitle = `Needle ${Date.now()}`;
	await gotoReady(page, '/');
	await startStoryInUniverse(page, universeName);
	await page.getByLabel('New story').fill(storyTitle);
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page.locator('.story-title')).toHaveText(storyTitle);

	// From the library, the topbar button opens the palette; search finds
	// the story and opens it.
	await gotoReady(page, '/');
	await page.getByRole('button', { name: /Search and commands/ }).click();
	await page.getByLabel('Search everything').fill(storyTitle);
	await expect(page.getByRole('option', { name: new RegExp(`Story ${storyTitle}`) })).toBeVisible();
	await page.getByRole('option', { name: new RegExp(`Story ${storyTitle}`) }).click();
	await expect(page.locator('.story-title')).toHaveText(storyTitle);

	// On the story, the palette's commands act on it: a new scene appears.
	await page.getByRole('button', { name: /Search and commands/ }).click();
	await page.getByLabel('Search everything').fill('new scene');
	await page.getByRole('option', { name: 'Command New scene' }).click();
	await expect(page).toHaveURL(/scene=/);

	// Narrate opens the same prompt as the chapter menu, which says why it
	// cannot start without a voice connection.
	await page.keyboard.press('ControlOrMeta+k');
	await page.getByLabel('Search everything').fill('narrate');
	await page.getByRole('option', { name: 'Command Narrate the story' }).click();
	const narrate = page.getByRole('dialog', { name: `Narrate "${storyTitle}"` });
	await expect(narrate.getByText(/needs a voice connection/)).toBeVisible();
	await expect(narrate.getByRole('button', { name: 'Narrate', exact: true })).toHaveAttribute(
		'aria-disabled',
		'true'
	);
	await narrate.getByRole('button', { name: 'Cancel' }).click();
	await expect(narrate).toHaveCount(0);

	// While Narrate is starting, the prompt cannot be closed, so a refusal
	// still has somewhere to show. The voice service is faked here.
	let release = () => {};
	const started = new Promise<void>((resolve) => (release = resolve));
	let estimates = 0;
	await page.route('**/api/speech/narrate**', async (route) => {
		if (route.request().method() === 'GET') {
			estimates += 1;
			return route.fulfill({
				json: {
					available: true,
					service: 'ElevenLabs',
					voiceName: 'Rachel',
					scenes: 1,
					chunks: 1,
					saved: 0,
					characters: 10,
					costUsd: 0.01,
					spentUsd: 0,
					capUsd: null,
					credits: null,
					expect: { voiceKey: 'k', price: 1 }
				}
			});
		}
		await started;
		return route.fulfill({
			status: 412,
			json: { message: 'Your Voice settings changed. Check the new estimate.' }
		});
	});
	await page.keyboard.press('ControlOrMeta+k');
	await page.getByLabel('Search everything').fill('narrate');
	await page.getByRole('option', { name: 'Command Narrate the story' }).click();
	const starting = narrate.getByRole('button', { name: 'Narrate', exact: true });
	await starting.click();
	const busy = narrate.getByRole('button', { name: 'Starting...' });
	await expect(busy).toHaveAttribute('aria-disabled', 'true');
	await page.keyboard.press('Escape');
	// Forced: Playwright waits for an aria-disabled button to be enabled.
	await narrate.getByRole('button', { name: 'Cancel' }).click({ force: true });
	await narrate.getByRole('button', { name: 'Close' }).click({ force: true });
	await expect(narrate).toHaveCount(1);
	release();
	await expect(narrate.getByText('Your Voice settings changed.')).toBeVisible();
	// Refused again from the keyboard: Narrate keeps focus while the new
	// estimate loads.
	await expect(starting).toHaveAttribute('aria-disabled', 'false');
	const before = estimates;
	await starting.focus();
	await page.keyboard.press('Enter');
	await expect.poll(() => estimates).toBe(before + 1);
	await expect(starting).toHaveAttribute('aria-disabled', 'false');
	await expect(starting).toBeFocused();
	await page.unroute('**/api/speech/narrate**');
	await narrate.getByRole('button', { name: 'Cancel' }).click();
	await expect(narrate).toHaveCount(0);

	// Focus mode toggles from the palette; Escape leaves it.
	await page.keyboard.press('ControlOrMeta+k');
	await page.getByLabel('Search everything').fill('focus');
	await page.getByRole('option', { name: 'Command Focus mode' }).click();
	await expect(page.locator('.app.focus-mode')).toHaveCount(1);
	// Escape in the palette closes only the palette, not focus mode.
	await page.keyboard.press('ControlOrMeta+k');
	await expect(page.getByLabel('Search everything')).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page.getByLabel('Search everything')).not.toBeVisible();
	await expect(page.locator('.app.focus-mode')).toHaveCount(1);
	await page.keyboard.press('Escape');
	await expect(page.locator('.app.focus-mode')).toHaveCount(0);

	// Escape closes the palette without acting.
	await page.keyboard.press('ControlOrMeta+k');
	await expect(page.getByLabel('Search everything')).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page.getByLabel('Search everything')).not.toBeVisible();
});

// The palette is a modal: focus stays inside it, only the search box is a tab
// stop, the highlighted result is announced, and closing returns focus.
test('command palette: keyboard focus stays inside and returns on close', async ({ page }) => {
	await gotoReady(page, '/');
	const opener = page.getByRole('button', { name: /Search and commands/ });
	await opener.focus();
	await page.keyboard.press('Enter');
	const dialog = page.getByRole('dialog', { name: 'Command palette' });
	const input = page.getByLabel('Search everything');
	await expect(dialog).toHaveAttribute('aria-modal', 'true');
	await expect(input).toBeFocused();

	for (let i = 0; i < 6; i++) {
		await page.keyboard.press('Tab');
		expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(
			true
		);
	}
	// The results are not tab stops, so focus has nowhere to go but the box.
	await expect(input).toBeFocused();

	await expect(page.getByRole('option').first()).toBeVisible();
	await expect(input).toHaveAttribute('aria-activedescendant', 'palette-option-0');
	await page.keyboard.press('ArrowDown');
	await expect(input).toHaveAttribute('aria-activedescendant', 'palette-option-1');

	await page.keyboard.press('Shift+Tab');
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	await expect(opener).toBeFocused();
});

test('command palette: says when a search failed', async ({ page }) => {
	await gotoReady(page, '/');
	await page.route('**/api/search?*', (route) => route.fulfill({ status: 500, json: {} }));
	await page.keyboard.press('ControlOrMeta+k');
	await page.getByLabel('Search everything').fill('zzz nothing is called this');
	await expect(page.getByRole('alert').filter({ hasText: 'Could not search' })).toBeVisible();
});
