import { expect, test } from '@playwright/test';
import pg from 'pg';
import { e2eDatabaseUrl } from './database';
import { gotoReady } from './navigate';
import { acceptPrompts } from './confirm';

// Runs as an account of its own: connecting a voice service on the shared
// account would change what the listening and palette specs see.
test.use({ storageState: 'e2e/.auth/voice.json' });

async function withDb<T>(run: (pool: pg.Pool) => Promise<T>): Promise<T> {
	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl(), max: 1 });
	try {
		return await run(pool);
	} finally {
		await pool.end();
	}
}

test('account voice: connect a service, save its settings, and disconnect', async ({ page }) => {
	await gotoReady(page, '/account/voice');
	const voice = page.locator('#voice-service');
	const service = voice.getByLabel('Voice service', { exact: true });
	// Switching away asks first when something would be cleared, as it is on a
	// repeated run; accept every time.
	await acceptPrompts(page);

	// Start from no service, whatever an earlier run left.
	if ((await service.inputValue()) !== '') {
		await service.selectOption('');
		await expect(voice.getByRole('status')).toContainText('Saved');
	}
	await expect(voice.getByLabel('API key', { exact: true })).toHaveCount(0);

	await service.selectOption('elevenlabs');
	await expect(voice.getByRole('status')).toContainText('Saved');
	await expect(voice.getByLabel('Model', { exact: true })).toHaveValue('eleven_multilingual_v2');
	await expect(voice.getByLabel('Audio format', { exact: true })).toHaveValue('mp3_44100_64');

	await voice.getByLabel('API key', { exact: true }).fill('sk_e2e-not-a-real-key');
	await voice.getByLabel('Price per 1,000 characters (USD)').fill('0.1');
	await voice.getByLabel('Monthly spend cap (USD)').fill('3');
	await voice.getByRole('button', { name: 'Save' }).click();
	await expect(voice.getByRole('status')).toContainText('Saved');

	await page.reload();
	const key = voice.getByLabel('API key', { exact: true });
	// The key is never sent back: the box stays empty and says one is saved.
	await expect(key).toHaveValue('');
	await expect(key).toHaveAttribute('placeholder', 'Saved. Leave blank to keep it.');
	await expect(voice.getByLabel('Price per 1,000 characters (USD)')).toHaveValue('0.1');
	await expect(voice.getByLabel('Monthly spend cap (USD)')).toHaveValue('3');
	await expect(voice.getByLabel('Default voice')).toHaveValue('device');

	// A voice listed by Test connection (put in by hand here, as the key is not
	// real) saves with its name, and the pick is not reported as dropped.
	const defaultVoice = voice.getByLabel('Default voice');
	await defaultVoice.evaluate((select) => {
		const option = document.createElement('option');
		option.value = 'e2e-opaque-voice-id';
		option.dataset.name = 'Rachel';
		option.textContent = 'Rachel (premade)';
		select.append(option);
	});
	await defaultVoice.selectOption('e2e-opaque-voice-id');
	await expect(voice.getByText('no longer on this form')).toHaveCount(0);
	await voice.getByRole('button', { name: 'Save' }).click();
	await expect(voice.getByRole('status')).toContainText('Saved');
	await expect(voice.getByText('no longer on this form')).toHaveCount(0);
	await page.reload();
	await expect(defaultVoice).toHaveValue('e2e-opaque-voice-id');
	await expect(defaultVoice.locator('option:checked')).toHaveText('Rachel');

	// A cap with no price stops paid reading, and the page says so.
	const price = voice.getByLabel('Price per 1,000 characters (USD)');
	const capWarning = voice.getByText('You have a spend cap but no price');
	await price.fill('');
	await voice.getByRole('button', { name: 'Save' }).click();
	await expect(capWarning).toBeVisible();
	await price.fill('0.1');
	await voice.getByRole('button', { name: 'Save' }).click();
	await expect(capWarning).toHaveCount(0);

	// Disconnecting clears the key and the price; the cap stays, which the
	// prompt says.
	await page.removeLocatorHandler(page.getByRole('alertdialog'));
	await service.selectOption('');
	const prompt = page.getByRole('alertdialog');
	await expect(prompt).toContainText('Your monthly spend cap stays');
	await prompt.locator('.confirm-ok').click();
	await expect(voice.getByRole('status')).toContainText(
		'cleared because the service or its address changed'
	);
	await expect(voice.getByLabel('API key', { exact: true })).toHaveCount(0);
});

test('account voice: point Codex at an OpenAI-compatible speech server', async ({ page }) => {
	await gotoReady(page, '/account/voice');
	const voice = page.locator('#voice-service');
	const service = voice.getByLabel('Voice service', { exact: true });
	await acceptPrompts(page);
	if ((await service.inputValue()) !== '') {
		await service.selectOption('');
		await expect(voice.getByRole('status')).toContainText('Saved');
	}

	await service.selectOption('openai-compatible');
	await expect(voice.getByRole('status')).toContainText('Saved');
	const baseUrl = voice.getByLabel('Base URL', { exact: true });
	await expect(baseUrl).toHaveValue('');
	await expect(voice.getByLabel('Model', { exact: true })).toHaveValue('tts-1');
	await expect(voice.getByLabel('Audio format', { exact: true })).toHaveValue('mp3');

	// The address applies on leaving the box.
	await baseUrl.fill('http://speech-one.test:8880/v1');
	await baseUrl.press('Enter');
	await expect(voice.getByRole('status')).toContainText('Saved');

	const voiceBox = voice.getByLabel('Default voice');
	await voiceBox.fill('my_clone');
	await voice.getByLabel('Audio format', { exact: true }).selectOption('wav');
	await voice.getByLabel('API key', { exact: true }).fill('sk_e2e-not-a-real-key');
	await voice.getByRole('button', { name: 'Save' }).click();
	await expect(voice.getByRole('status')).toContainText('Saved');

	await page.reload();
	await expect(baseUrl).toHaveValue('http://speech-one.test:8880/v1');
	await expect(voiceBox).toHaveValue('my_clone');
	await expect(voice.getByLabel('Audio format', { exact: true })).toHaveValue('wav');

	// Another server clears what was saved for the old one, after asking.
	await baseUrl.fill('http://speech-two.test:8000/v1');
	await baseUrl.press('Enter');
	await expect(voice.getByRole('status')).toContainText(
		'cleared because the service or its address changed'
	);
	await expect(baseUrl).toHaveValue('http://speech-two.test:8000/v1');
	await expect(voiceBox).toHaveValue('');
	await expect(voice.getByLabel('API key', { exact: true })).toHaveAttribute(
		'placeholder',
		'Leave blank if your server needs no key'
	);

	await service.selectOption('');
	await expect(voice.getByLabel('Base URL', { exact: true })).toHaveCount(0);
});

// #2248: Voice sits under Workspace in the sidebar, and what the voice service
// read is listed on the Usage page.
test('account voice: the sidebar opens Voice, and Usage lists what was read', async ({ page }) => {
	const EMAIL = 'voice-e2e@example.com';
	await withDb(async (pool) => {
		await pool.query(
			`delete from speech_usage where user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		await pool.query(
			`insert into speech_usage
			   (user_id, provider, model, voice_id, characters, estimated, price_per_1k_chars_usd, cost_usd, created_at)
			 select id, 'elevenlabs', 'e2e-priced-voice-model', 'v', 1234, false, 0.1, 0.1234, now() - interval '2 minutes'
			 from users where email = $1`,
			[EMAIL]
		);
		await pool.query(
			`insert into speech_usage (user_id, provider, model, voice_id, characters, created_at)
			 select id, 'elevenlabs', 'e2e-unpriced-voice-model', 'v', 500, now() - interval '1 minute'
			 from users where email = $1`,
			[EMAIL]
		);
	});
	try {
		await gotoReady(page, '/account');
		const nav = page.getByRole('navigation', { name: 'Account settings' });
		await nav.getByRole('link', { name: 'Voice', exact: true }).click();
		await expect(page).toHaveURL(/\/account\/voice$/);
		await expect(page.getByRole('heading', { name: 'Voice', level: 1 })).toBeVisible();
		await expect(nav.getByRole('link', { name: 'Voice', exact: true })).toHaveAttribute(
			'aria-current',
			'page'
		);

		await page.locator('.admin-section.active').getByRole('link', { name: 'Usage' }).click();
		await expect(page).toHaveURL(/\/account\/usage$/);
		const usage = page.locator('#usage-voice');
		await expect(usage.getByRole('heading', { name: 'Voice' })).toBeVisible();
		const row = (model: string) =>
			usage
				.locator('.list-row')
				.filter({ has: page.locator('.list-title').getByText(model, { exact: true }) });
		await expect(row('e2e-priced-voice-model').locator('.list-sub')).toContainText(
			'Read aloud - 1,234 characters - about $0.1234'
		);
		const unpriced = row('e2e-unpriced-voice-model').locator('.list-sub');
		await expect(unpriced).toContainText('500 characters, estimated');
		await expect(unpriced).not.toContainText('$');
		await expect(usage.getByText(/Last 30 days: 2 requests/)).toContainText(
			'1,734 characters, about $0.12, and some requests could not be priced'
		);
	} finally {
		await withDb((pool) =>
			pool.query(
				`delete from speech_usage where user_id = (select id from users where email = $1)`,
				[EMAIL]
			)
		);
	}
});
