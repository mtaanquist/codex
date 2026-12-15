import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { confirmPrompt } from './confirm';

// Runs as an account of its own, which starts each run with no connections.
test.use({ storageState: 'e2e/.auth/connections.json' });

test('connections: add, test, rename, duplicate, and delete only with a replacement', async ({
	page
}) => {
	await gotoReady(page, '/account/connections');
	const assistant = page.locator('#connections-assistant');

	// With none yet, the add form is there at once.
	await assistant.getByLabel('Provider').selectOption('custom');
	await assistant.getByLabel('Base URL').fill('http://127.0.0.1:9/v1');
	await assistant.getByRole('button', { name: 'Add connection' }).click();
	// The site's egress policy refuses a server on this machine when it is saved.
	await expect(assistant.getByRole('status')).toContainText('private or local network');

	await assistant.getByLabel('Base URL').fill('');
	await assistant.getByLabel('Name').fill('Local server');
	await assistant.getByRole('button', { name: 'Add connection' }).click();
	const row = assistant.locator('.list-row', { hasText: 'Local server' });
	await expect(row).toContainText('In use');
	await expect(row).toContainText('No base URL yet');
	await expect(assistant.getByLabel('Connection the Assistant uses')).toHaveValue(/.+/);

	await row.getByRole('link', { name: 'Manage' }).click();
	await expect(page.getByRole('heading', { name: 'Local server' })).toBeVisible();
	await page.getByRole('button', { name: 'Test connection' }).click();
	await expect(page.getByText('Configure an endpoint first.')).toBeVisible();

	await page.getByLabel('Name', { exact: true }).fill('Home server');
	await page.getByRole('button', { name: 'Rename' }).click();
	await expect(page.getByRole('heading', { name: 'Home server' })).toBeVisible();

	await page.getByLabel('Name of the copy').fill('Home server copy');
	await page.getByRole('button', { name: 'Duplicate' }).click();
	await expect(page.getByRole('heading', { name: 'Home server copy' })).toBeVisible();
	await expect(page).toHaveURL(/connection=/);

	await page.getByRole('link', { name: 'All connections' }).click();
	await assistant
		.locator('.list-row', { hasText: /Home server\s*In use/ })
		.getByRole('link', { name: 'Manage' })
		.click();
	await expect(page.getByRole('heading', { name: 'Home server' })).toBeVisible();

	// In use: the delete waits until the writer picks what is used instead.
	const replacement = page.getByLabel('Use instead');
	await page.getByRole('button', { name: 'Delete connection' }).click();
	expect(await replacement.evaluate((el: HTMLSelectElement) => el.validity.valid)).toBe(false);
	await expect(page.getByRole('heading', { name: 'Home server' })).toBeVisible();

	await replacement.selectOption({ label: 'Home server copy' });
	await page.getByRole('button', { name: 'Delete connection' }).click();
	await confirmPrompt(page, 'Delete connection');
	await expect(page).not.toHaveURL(/connection=/);
	await expect(assistant.locator('.list-row')).toHaveCount(1);
	await expect(assistant.locator('.list-row')).toContainText('Home server copy');
	await expect(assistant.locator('.list-row')).toContainText('In use');
});
