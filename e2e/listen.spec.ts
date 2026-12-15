import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { e2eDatabaseUrl } from './database';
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
		finishAudio: () => void;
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
	await player.getByRole('button', { name: 'Next paragraph' }).click();
	await expect(player).toContainText('Paragraph 2 of 2');
	// Paused, Previous moves back and stays paused.
	await player.getByRole('button', { name: 'Pause', exact: true }).click();
	await player.getByRole('button', { name: 'Previous paragraph' }).click();
	await expect(player).toContainText('Paragraph 1 of 2');
	await expect(player.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
	await player.getByRole('button', { name: 'Next paragraph' }).click();
	await expect(player).toContainText('Paragraph 2 of 2');
	await player.getByRole('button', { name: 'Stop', exact: true }).click();
	// Stopped: the next Play starts from the top, and the player says so.
	await expect(player).toContainText('Paragraph 1 of 2');
	await expect(player.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
	const stop = player.getByRole('button', { name: 'Stop', exact: true });
	await expect(stop).toHaveAttribute('aria-disabled', 'true');
	// Stopped with the start moved on, Stop rewinds it.
	await player.getByRole('button', { name: 'Next paragraph' }).click();
	await expect(stop).toHaveAttribute('aria-disabled', 'false');
	await stop.click();
	await expect(player).toContainText('Paragraph 1 of 2');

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

test('a story can choose the device voice that reads it', async ({ page }) => {
	await stubSpeech(page);
	await openNewScene(page, `Story voice ${Date.now()}`);
	const storyPath = new URL(page.url()).pathname;
	await page.locator('.cm-content').click();
	await page.keyboard.type('One paragraph.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	async function chooseDeviceVoice(name: string) {
		await gotoReady(page, `${storyPath}/settings/voice`);
		const select = page.getByLabel('Voice', { exact: true });
		await expect(select.locator('option').first()).toHaveText(
			/Use the voice from the universe or your account/
		);
		if ((await select.inputValue()) !== 'device') {
			await select.selectOption('device');
			await expect(page.getByText('Saved.')).toBeVisible();
		}
		const box = page.getByLabel('Device voice name (optional)');
		await box.fill(name);
		// "Saved." may still show from the pick above, so wait for the name's
		// own save to answer.
		const answered = page.waitForResponse((res) => res.url().includes('saveVoice'));
		await box.blur();
		expect((await answered).ok()).toBe(true);
		await expect(page.getByText('Saved.')).toBeVisible();
	}

	await chooseDeviceVoice('Cloud Voice');
	// Leaving Device voice and coming back keeps the name, and saves it with
	// the pick, before the name box is even shown again.
	const select = page.getByLabel('Voice', { exact: true });
	const box = page.getByLabel('Device voice name (optional)');
	const save = async (action: () => Promise<unknown>) => {
		const answered = page.waitForResponse((res) => res.url().includes('saveVoice'));
		await action();
		await answered;
	};
	await expect(box).toHaveValue('Cloud Voice');
	await save(() => select.selectOption(''));
	await expect(box).toBeHidden();
	await save(() => select.selectOption('device'));
	await page.reload();
	await expect(box).toHaveValue('Cloud Voice');
	await gotoReady(page, storyPath);
	await page.getByRole('button', { name: 'Listen', exact: true }).click();
	const player = page.getByRole('region', { name: 'Listen to this scene' });
	await expect(player.getByLabel('Voice')).toHaveValue('cloud-1');
	await player.getByRole('button', { name: 'Play', exact: true }).click();
	expect(await page.evaluate(() => window.spoken.at(-1)?.voice)).toBe('cloud-1');

	// A voice this device does not have: its own voice reads, and the player
	// says so.
	await chooseDeviceVoice('Missing Voice');
	await gotoReady(page, storyPath);
	await page.getByRole('button', { name: 'Listen', exact: true }).click();
	await expect(player).toContainText('"Missing Voice", is not on this device');
});

// Either wording, as the account reads with a connection or the device voice.
const STALE_HINT =
	/belongs to another server than your voice connection uses now|is from a voice service, and your account reads with the device voice/;

test('a voice from a server the account no longer uses can be cleared', async ({ page }) => {
	const name = `Stale voice ${Date.now()}`;
	await openNewScene(page, name);
	const storyPath = new URL(page.url()).pathname;
	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	try {
		await pool.query(
			// Kept for the connection the account reads with now (none: the device voice).
			`update stories s set voice_config = jsonb_build_object('byProfile',
			   jsonb_build_object(coalesce(u.narration_profile_id::text, 'none'), $1::jsonb))
			 from users u where u.id = s.owner_id
			   and s.universe_id = (select id from universes where name = $2)`,
			[
				JSON.stringify({
					voice: { kind: 'provider', provider: 'elevenlabs', id: 'old', name: 'Old' }
				}),
				name
			]
		);
	} finally {
		await pool.end();
	}
	await gotoReady(page, `${storyPath}/settings/voice`);
	const select = page.getByLabel('Voice', { exact: true });
	await expect(select).toHaveValue('stale');
	await expect(page.getByText(STALE_HINT)).toBeVisible();
	await select.selectOption('');
	await expect(page.getByText('Saved.')).toBeVisible();
	await page.reload();
	await expect(select).toHaveValue('');
	await expect(page.getByText(STALE_HINT)).toBeHidden();
});

test('Listen is not offered where the browser cannot read aloud', async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, 'speechSynthesis', { value: undefined, configurable: true });
	});
	await openNewScene(page, `No speech ${Date.now()}`);
	await expect(page.getByRole('button', { name: 'Bold (Ctrl+B)' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Listen', exact: true })).toHaveCount(0);
});

test('without speech in the browser, a voice lookup that fails leaves nothing to read with', async ({
	page
}) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, 'speechSynthesis', { value: undefined, configurable: true });
	});
	// The editor's lookup finds the service voice, so Listen is offered; the
	// player's own lookup then fails.
	let lookups = 0;
	await page.route(/\/api\/speech(\?|$)/, (route) => {
		lookups += 1;
		if (lookups > 1) return route.fulfill({ status: 500, json: { message: 'Down.' } });
		return route.fulfill({
			json: {
				service: {
					service: 'ElevenLabs',
					voiceId: 'voice-1',
					voiceName: 'Narrator',
					model: 'eleven_multilingual_v2',
					format: 'mp3_44100_64',
					limit: 10000
				},
				deviceVoiceName: null,
				notice: null
			}
		});
	});
	await openNewScene(page, `No voice ${Date.now()}`);
	await page.getByRole('button', { name: 'Listen', exact: true }).click();
	const player = page.getByRole('region', { name: 'Listen to this scene' });
	await expect(player).toContainText(
		'Your voice settings could not be reached, so there is no voice to read with.'
	);
	await expect(player.getByRole('button', { name: 'Play', exact: true })).toHaveAttribute(
		'aria-disabled',
		'true'
	);
});

test('a voice lookup that fails reads with a device voice and says so', async ({ page }) => {
	await stubSpeech(page);
	await page.route(/\/api\/speech(\?|$)/, (route) =>
		route.fulfill({ status: 500, json: { message: 'Down.' } })
	);
	await openNewScene(page, `Lookup failed ${Date.now()}`);
	await page.locator('.cm-content').click();
	await page.keyboard.type('Read by the device.');
	await page.getByRole('button', { name: 'Listen', exact: true }).click();
	const player = page.getByRole('region', { name: 'Listen to this scene' });
	await expect(player).toContainText(
		'Your voice settings could not be reached, so a voice on this device reads instead.'
	);
	await player.getByRole('button', { name: 'Play', exact: true }).click();
	await expect
		.poll(() => page.evaluate(() => window.spoken.at(-1)?.text))
		.toBe('Read by the device.');
});

// A silent WAV of a few samples: enough for the audio element to load.
function silentWav(): Buffer {
	const samples = 8;
	const buffer = Buffer.alloc(44 + samples * 2);
	buffer.write('RIFF', 0);
	buffer.writeUInt32LE(36 + samples * 2, 4);
	buffer.write('WAVEfmt ', 8);
	buffer.writeUInt32LE(16, 16);
	buffer.writeUInt16LE(1, 20);
	buffer.writeUInt16LE(1, 22);
	buffer.writeUInt32LE(8000, 24);
	buffer.writeUInt32LE(16000, 28);
	buffer.writeUInt16LE(2, 32);
	buffer.writeUInt16LE(16, 34);
	buffer.write('data', 36);
	buffer.writeUInt32LE(samples * 2, 40);
	return buffer;
}

test('a scene is read in the service voice, and a refusal is said in plain words', async ({
	page
}) => {
	await stubSpeech(page);
	// Playback is the browser's job: the stub "plays" a chunk until the test
	// ends it, and the chunk is handed over whole (no streaming source).
	await page.addInitScript(() => {
		const played: HTMLMediaElement[] = [];
		window.finishAudio = () => played.at(-1)?.dispatchEvent(new Event('ended'));
		HTMLMediaElement.prototype.play = function () {
			played.push(this);
			return Promise.resolve();
		};
		HTMLMediaElement.prototype.pause = function () {};
		Object.defineProperty(window, 'MediaSource', { value: undefined, configurable: true });
	});
	await page.route(/\/api\/speech(\?|$)/, (route) =>
		route.fulfill({
			json: {
				service: {
					service: 'ElevenLabs',
					voiceId: 'voice-1',
					voiceName: 'Narrator',
					model: 'eleven_multilingual_v2',
					format: 'mp3_44100_64',
					limit: 10000
				},
				deviceVoiceName: null,
				notice: null
			}
		})
	);
	const asked: URL[] = [];
	await page.route('**/api/scenes/*/speech/*', (route) => {
		const url = new URL(route.request().url());
		if (route.request().headers()['x-codex-speech'] !== '1') {
			return route.fulfill({ status: 403, json: { message: 'No player header.' } });
		}
		asked.push(url);
		if (url.pathname.endsWith('/speech/0')) {
			return route.fulfill({
				body: silentWav(),
				headers: { 'content-type': 'audio/wav', 'x-speech-request-id': 'req-0' }
			});
		}
		return route.fulfill({
			status: 402,
			json: { kind: 'cap', message: 'Listening has reached your monthly spend cap.' }
		});
	});
	await openNewScene(page, `Service voice ${Date.now()}`);

	await page.locator('.cm-content').click();
	await page.keyboard.type('The first paragraph.');
	await page.keyboard.press('Enter');
	await page.keyboard.type('The second paragraph.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await page.getByRole('button', { name: 'Listen', exact: true }).click();
	const player = page.getByRole('region', { name: 'Listen to this scene' });
	const voice = player.getByLabel('Voice');
	await expect(voice.locator('optgroup[label="ElevenLabs"] option')).toHaveText(['Narrator']);
	await expect(voice).toHaveValue('service');
	await expect(player).toContainText('Reads the saved scene with ElevenLabs');

	await player.getByRole('button', { name: 'Play', exact: true }).click();
	await expect(player).toContainText('Paragraph 1 of 2');
	// The first chunk, then the next fetched ahead with the first one's id.
	await expect.poll(() => asked.length).toBe(2);
	expect(asked[0].pathname).toMatch(/\/api\/scenes\/[0-9a-f-]+\/speech\/0$/);
	expect(asked[0].searchParams.get('hash')).toMatch(/^[0-9a-f]{64}$/);
	expect(asked[1].pathname).toMatch(/\/speech\/1$/);
	expect(asked[1].searchParams.get('prev')).toBe('req-0');
	expect(await page.evaluate(() => window.spoken.length)).toBe(0);

	// The second paragraph was refused: the player stops there and says why.
	await page.evaluate(() => window.finishAudio());
	await expect(player.getByRole('status')).toHaveText(
		'Listening has reached your monthly spend cap.'
	);
	// Stopped there: Play carries on from the refused paragraph.
	await expect(player).toContainText('Paragraph 2 of 2');
	await expect(player.getByRole('button', { name: 'Play', exact: true })).toBeVisible();

	// The device voice can still be picked, and carries on from there.
	await voice.selectOption('local-1');
	await player.getByRole('button', { name: 'Play', exact: true }).click();
	await expect
		.poll(() => page.evaluate(() => window.spoken.at(-1)?.text))
		.toBe('The second paragraph.');
});

test('Play with the service voice saves the latest edit first', async ({ page }) => {
	await stubSpeech(page);
	await page.addInitScript(() => {
		HTMLMediaElement.prototype.play = () => Promise.resolve();
		HTMLMediaElement.prototype.pause = function () {};
		Object.defineProperty(window, 'MediaSource', { value: undefined, configurable: true });
	});
	await page.route(/\/api\/speech(\?|$)/, (route) =>
		route.fulfill({
			json: {
				service: {
					service: 'ElevenLabs',
					voiceId: 'voice-1',
					voiceName: 'Narrator',
					model: 'eleven_multilingual_v2',
					format: 'mp3_44100_64',
					limit: 10000
				},
				deviceVoiceName: null,
				notice: null
			}
		})
	);
	const events: string[] = [];
	await page.route('**/api/scenes/*/speech/*', (route) => {
		events.push('chunk');
		return route.fulfill({ body: silentWav(), headers: { 'content-type': 'audio/wav' } });
	});
	await openNewScene(page, `Save before play ${Date.now()}`);
	await page.locator('.cm-content').click();
	await page.keyboard.type('Saved once.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	// The save's answer arrives before Play goes on to ask for the first chunk.
	page.on('response', (response) => {
		const request = response.request();
		if (request.method() === 'PUT' && /\/api\/scenes\/[0-9a-f-]+$/.test(request.url())) {
			events.push('save');
		}
	});
	await page.getByRole('button', { name: 'Listen', exact: true }).click();
	const player = page.getByRole('region', { name: 'Listen to this scene' });
	await expect(player.getByLabel('Voice')).toHaveValue('service');
	// An edit still inside the autosave pause when Play is pressed.
	await page.locator('.cm-content').click();
	await page.keyboard.press('End');
	await page.keyboard.type(' And again.');
	await player.getByRole('button', { name: 'Play', exact: true }).click();
	await expect.poll(() => events).toContain('chunk');
	expect(events[0]).toBe('save');
});

test('Stop while Play waits for the save keeps the player stopped', async ({ page }) => {
	await stubSpeech(page);
	await page.addInitScript(() => {
		HTMLMediaElement.prototype.play = () => Promise.resolve();
		HTMLMediaElement.prototype.pause = function () {};
		Object.defineProperty(window, 'MediaSource', { value: undefined, configurable: true });
	});
	await page.route(/\/api\/speech(\?|$)/, (route) =>
		route.fulfill({
			json: {
				service: {
					service: 'ElevenLabs',
					voiceId: 'voice-1',
					voiceName: 'Narrator',
					model: 'eleven_multilingual_v2',
					format: 'mp3_44100_64',
					limit: 10000
				},
				deviceVoiceName: null,
				notice: null
			}
		})
	);
	let chunks = 0;
	const paths: string[] = [];
	await page.route('**/api/scenes/*/speech/*', (route) => {
		chunks++;
		paths.push(new URL(route.request().url()).pathname);
		return route.fulfill({ body: silentWav(), headers: { 'content-type': 'audio/wav' } });
	});
	await openNewScene(page, `Stop during save ${Date.now()}`);
	await page.locator('.cm-content').click();
	await page.keyboard.type('One paragraph.');
	await page.keyboard.press('Enter');
	await page.keyboard.type('Another paragraph.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	// Every save from here on takes 2.5 seconds to land.
	let saves = 0;
	await page.route(/\/api\/scenes\/[0-9a-f-]+$/, async (route) => {
		if (route.request().method() !== 'PUT') return route.fallback();
		await new Promise((resolve) => setTimeout(resolve, 2500));
		saves++;
		return route.fallback();
	});
	await page.getByRole('button', { name: 'Listen', exact: true }).click();
	const player = page.getByRole('region', { name: 'Listen to this scene' });
	await expect(player.getByLabel('Voice')).toHaveValue('service');
	const edit = async (text: string) => {
		await page.locator('.cm-content').click();
		await page.keyboard.press('Control+End');
		await page.keyboard.type(text);
	};
	// The save has landed in the page once the bar says so: the player starts
	// (or not) as that same save resolves, so a chunk request would be out by
	// then.
	const settle = async (count: number) => {
		await expect.poll(() => saves, { timeout: 10_000 }).toBeGreaterThanOrEqual(count);
		await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	};
	// No chunk request follows: the count holds over a few page round trips
	// after the save landed.
	const noChunkFollows = async (expected: number) => {
		for (let i = 0; i < 3; i++) {
			expect(chunks).toBe(expected);
			await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
		}
		expect(chunks).toBe(expected);
	};

	// From idle: Stop during the wait means nothing starts once the save lands.
	await edit(' More.');
	await player.getByRole('button', { name: 'Play', exact: true }).click();
	await player.getByRole('button', { name: 'Stop', exact: true }).click();
	await settle(1);
	await noChunkFollows(0);
	await expect(player.getByRole('button', { name: 'Play', exact: true })).toBeVisible();

	// Paused: Play resumes at once without waiting, and a Stop then holds.
	await player.getByRole('button', { name: 'Play', exact: true }).click();
	await expect(player.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
	await expect.poll(() => chunks).toBeGreaterThan(0);
	await player.getByRole('button', { name: 'Pause', exact: true }).click();
	await edit(' Again.');
	const before = saves;
	await player.getByRole('button', { name: 'Play', exact: true }).click();
	await expect(player.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
	expect(saves).toBe(before);
	await player.getByRole('button', { name: 'Stop', exact: true }).click();
	const asked = chunks;
	await settle(before + 1);
	await noChunkFollows(asked);
	await expect(player.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
	await expect(player).toContainText('Paragraph 1 of 2');

	// Next during the wait moves where the reading starts once the save lands.
	await edit(' Once more.');
	const waited = saves;
	await player.getByRole('button', { name: 'Play', exact: true }).click();
	await player.getByRole('button', { name: 'Next paragraph' }).click();
	await expect(player).toContainText('Paragraph 2 of 2');
	const first = paths.length;
	await settle(waited + 1);
	await expect.poll(() => paths.length).toBeGreaterThan(first);
	expect(paths[first]).toMatch(/\/speech\/1$/);
	await expect(player.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
	await expect(player).toContainText('Paragraph 2 of 2');
});

test('switching to a device voice mid-reading keeps the place', async ({ page }) => {
	await stubSpeech(page);
	await page.addInitScript(() => {
		const played: HTMLMediaElement[] = [];
		window.finishAudio = () => played.at(-1)?.dispatchEvent(new Event('ended'));
		HTMLMediaElement.prototype.play = function () {
			played.push(this);
			return Promise.resolve();
		};
		HTMLMediaElement.prototype.pause = function () {};
		Object.defineProperty(window, 'MediaSource', { value: undefined, configurable: true });
	});
	await page.route(/\/api\/speech(\?|$)/, (route) =>
		route.fulfill({
			json: {
				service: {
					service: 'ElevenLabs',
					voiceId: 'voice-1',
					voiceName: 'Narrator',
					model: 'eleven_multilingual_v2',
					format: 'mp3_44100_64',
					limit: 10000
				},
				deviceVoiceName: null,
				notice: null
			}
		})
	);
	await page.route('**/api/scenes/*/speech/*', (route) =>
		route.fulfill({ body: silentWav(), headers: { 'content-type': 'audio/wav' } })
	);
	await openNewScene(page, `Switch voice ${Date.now()}`);
	await page.locator('.cm-content').click();
	await page.keyboard.type('First.');
	await page.keyboard.press('Enter');
	await page.keyboard.type('Second.');
	await page.keyboard.press('Enter');
	await page.keyboard.type('Third.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await page.getByRole('button', { name: 'Listen', exact: true }).click();
	const player = page.getByRole('region', { name: 'Listen to this scene' });
	const voice = player.getByLabel('Voice');
	await expect(voice).toHaveValue('service');
	await player.getByRole('button', { name: 'Play', exact: true }).click();
	await expect(player).toContainText('Paragraph 1 of 3');
	await expect(player.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
	await page.evaluate(() => window.finishAudio());
	await expect(player).toContainText('Paragraph 2 of 3');

	// The switch stops at paragraph 2, and Play reads it with the device voice.
	await voice.selectOption('local-1');
	await expect(player.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
	await expect(player).toContainText('Paragraph 2 of 3');
	await player.getByRole('button', { name: 'Play', exact: true }).click();
	await expect.poll(() => page.evaluate(() => window.spoken.at(-1)?.text)).toBe('Second.');
	expect(await page.evaluate(() => window.spoken.at(-1)?.voice)).toBe('local-1');
});

test('Next during the first save wait after opening picks where reading starts', async ({
	page
}) => {
	await stubSpeech(page);
	await page.addInitScript(() => {
		HTMLMediaElement.prototype.play = () => Promise.resolve();
		HTMLMediaElement.prototype.pause = function () {};
		Object.defineProperty(window, 'MediaSource', { value: undefined, configurable: true });
	});
	await page.route(/\/api\/speech(\?|$)/, (route) =>
		route.fulfill({
			json: {
				service: {
					service: 'ElevenLabs',
					voiceId: 'voice-1',
					voiceName: 'Narrator',
					model: 'eleven_multilingual_v2',
					format: 'mp3_44100_64',
					limit: 10000
				},
				deviceVoiceName: null,
				notice: null
			}
		})
	);
	const paths: string[] = [];
	await page.route('**/api/scenes/*/speech/*', (route) => {
		paths.push(new URL(route.request().url()).pathname);
		return route.fulfill({ body: silentWav(), headers: { 'content-type': 'audio/wav' } });
	});
	await openNewScene(page, `First wait ${Date.now()}`);
	await page.locator('.cm-content').click();
	await page.keyboard.type('One paragraph.');
	await page.keyboard.press('Enter');
	await page.keyboard.type('Another paragraph.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	// Saves from here on take 2.5 seconds to land.
	let saves = 0;
	await page.route(/\/api\/scenes\/[0-9a-f-]+$/, async (route) => {
		if (route.request().method() !== 'PUT') return route.fallback();
		await new Promise((resolve) => setTimeout(resolve, 2500));
		saves++;
		return route.fallback();
	});
	await page.getByRole('button', { name: 'Listen', exact: true }).click();
	const player = page.getByRole('region', { name: 'Listen to this scene' });
	await expect(player.getByLabel('Voice')).toHaveValue('service');
	await page.locator('.cm-content').click();
	await page.keyboard.press('Control+End');
	await page.keyboard.type(' More.');

	await player.getByRole('button', { name: 'Play', exact: true }).click();
	await player.getByRole('button', { name: 'Next paragraph' }).click();
	await expect(player).toContainText('Paragraph 2 of 2');
	expect(paths).toEqual([]);
	await expect.poll(() => saves, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
	await expect.poll(() => paths.length).toBeGreaterThan(0);
	expect(paths[0]).toMatch(/\/speech\/1$/);
	await expect(player.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
});
