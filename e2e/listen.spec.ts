import { expect, test, type Page } from '@playwright/test';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';

// Listening to a scene with the device's voices. The browser's speech API is
// replaced by a stub that records what it is asked to say and finishes a
// paragraph only when the test says so, so the run is silent and exact.
declare global {
	interface Window {
		spoken: { text: string; voice: string | null }[];
		speechPaused: boolean;
		finishParagraph: () => void;
	}
}

function stubSpeech(page: Page) {
	return page.addInitScript(() => {
		const voices = [
			{
				voiceURI: 'local-1',
				name: 'Local Voice',
				lang: 'en-GB',
				localService: true,
				default: true
			},
			{
				voiceURI: 'cloud-1',
				name: 'Cloud Voice',
				lang: 'en-US',
				localService: false,
				default: false
			}
		];
		let current: { onend?: () => void } | null = null;
		window.spoken = [];
		window.speechPaused = false;
		window.finishParagraph = () => {
			const utterance = current;
			current = null;
			utterance?.onend?.();
		};
		class Utterance {
			text: string;
			voice: { voiceURI: string } | null = null;
			lang = '';
			onend?: () => void;
			onerror?: (event: { error: string }) => void;
			constructor(text: string) {
				this.text = text;
			}
		}
		const synth = new EventTarget() as EventTarget & Record<string, unknown>;
		Object.assign(synth, {
			paused: false,
			getVoices: () => voices,
			speak: (utterance: Utterance) => {
				window.spoken.push({ text: utterance.text, voice: utterance.voice?.voiceURI ?? null });
				current = utterance;
			},
			pause: () => (window.speechPaused = true),
			resume: () => (window.speechPaused = false),
			cancel: () => {
				const utterance = current as Utterance | null;
				current = null;
				utterance?.onerror?.({ error: 'interrupted' });
			}
		});
		Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
		Object.defineProperty(window, 'SpeechSynthesisUtterance', {
			value: Utterance,
			configurable: true
		});
	});
}

async function openNewScene(page: Page, name: string) {
	await gotoReady(page, '/');
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(name);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, name);
	await page.getByLabel('New story').fill('Read aloud');
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page.locator('.story-title')).toHaveText('Read aloud');
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
}

test('a scene is read aloud paragraph by paragraph with a device voice', async ({ page }) => {
	await stubSpeech(page);
	await openNewScene(page, `Listen ${Date.now()}`);

	await page.locator('.cm-content').click();
	await page.keyboard.type('The **first** paragraph.');
	await page.keyboard.press('Enter');
	await page.keyboard.type('TODO: fix this');
	await page.keyboard.press('Enter');
	await page.keyboard.type('The second paragraph.');
	const text = await page.locator('.cm-content').innerText();
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	// Listening must not change the scene, so nothing is saved from here on.
	let saves = 0;
	page.on('request', (request) => {
		if (request.url().includes('/api/scenes/') && request.method() === 'PUT') saves++;
	});

	await page.getByRole('button', { name: 'Listen', exact: true }).click();
	const player = page.getByRole('region', { name: 'Listen to this scene' });
	await expect(player).toBeVisible();
	const voice = player.getByLabel('Voice');
	await expect(voice.locator('optgroup[label="On this device"] option')).toHaveText([
		'Local Voice (en-GB)'
	]);
	await expect(voice.locator('optgroup[label^="Online"] option')).toHaveText([
		'Cloud Voice (en-US), online'
	]);

	await player.getByRole('button', { name: 'Play', exact: true }).click();
	await expect(player).toContainText('Paragraph 1 of 2');
	expect(await page.evaluate(() => window.spoken.map((s) => s.text))).toEqual([
		'The first paragraph.'
	]);

	await page.evaluate(() => window.finishParagraph());
	await expect(player).toContainText('Paragraph 2 of 2');
	expect(await page.evaluate(() => window.spoken.at(-1)?.text)).toBe('The second paragraph.');

	await player.getByRole('button', { name: 'Pause', exact: true }).click();
	expect(await page.evaluate(() => window.speechPaused)).toBe(true);
	await player.getByRole('button', { name: 'Play', exact: true }).click();
	expect(await page.evaluate(() => window.speechPaused)).toBe(false);

	await player.getByRole('button', { name: 'Previous paragraph' }).click();
	await expect(player).toContainText('Paragraph 1 of 2');
	await player.getByRole('button', { name: 'Stop', exact: true }).click();
	await expect(player).not.toContainText('Paragraph');

	// An online voice is marked, and the pick is remembered in this browser.
	await voice.selectOption('cloud-1');
	await expect(player).toContainText('your text is sent to the voice');
	await player.getByRole('button', { name: 'Play', exact: true }).click();
	expect(await page.evaluate(() => window.spoken.at(-1)?.voice)).toBe('cloud-1');
	await player.getByRole('button', { name: 'Close the player' }).click();
	await expect(player).toBeHidden();
	await expect(page.getByRole('button', { name: 'Listen', exact: true })).toBeFocused();

	// Listening never touches the text.
	expect(await page.locator('.cm-content').innerText()).toBe(text);
	expect(saves).toBe(0);

	await page.reload();
	await page.getByRole('button', { name: 'Listen', exact: true }).click();
	await expect(page.getByLabel('Voice')).toHaveValue('cloud-1');
});

test('Listen is not offered where the browser cannot read aloud', async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, 'speechSynthesis', { value: undefined, configurable: true });
	});
	await openNewScene(page, `No speech ${Date.now()}`);
	await expect(page.getByRole('button', { name: 'Bold (Ctrl+B)' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Listen', exact: true })).toHaveCount(0);
});
