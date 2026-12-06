import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { acceptPrompts } from './confirm';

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
	await voice.getByLabel('Spend cap per listen (USD)').fill('3');
	await voice.getByRole('button', { name: 'Save' }).click();
	await expect(voice.getByRole('status')).toContainText('Saved');

	await page.reload();
	const key = voice.getByLabel('API key', { exact: true });
	// The key is never sent back: the box stays empty and says one is saved.
	await expect(key).toHaveValue('');
	await expect(key).toHaveAttribute('placeholder', 'Saved. Leave blank to keep it.');
	await expect(voice.getByLabel('Price per 1,000 characters (USD)')).toHaveValue('0.1');
	await expect(voice.getByLabel('Spend cap per listen (USD)')).toHaveValue('3');
	await expect(voice.getByLabel('Default voice')).toHaveValue('device');

	// Disconnecting clears the key and the price; the cap stays.
	await service.selectOption('');
	await expect(voice.getByRole('status')).toContainText('cleared because the service changed');
	await expect(voice.getByLabel('API key', { exact: true })).toHaveCount(0);
});
