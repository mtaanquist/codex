import { expect, test } from '@playwright/test';
import pg from 'pg';
import { e2eDatabaseUrl } from './database';
import { gotoReady } from './navigate';
import { confirmPrompt } from './confirm';
import { violations } from './axe';

// Runs as an account of its own, which starts each run with no connections.
test.use({ storageState: 'e2e/.auth/connections.json' });

test('connections: add, test, rename, duplicate, and delete only with a replacement', async ({
	page
}) => {
	// From none, also on a retry.
	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl(), max: 1 });
	try {
		await pool.query(
			`delete from connection_profiles where user_id = (select id from users where email = $1)`,
			['connections-e2e@example.com']
		);
	} finally {
		await pool.end();
	}
	await gotoReady(page, '/account/connections');
	const assistant = page.locator('#connections-assistant');
	const detail = page.locator('#connection-detail');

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

	await row.getByRole('link', { name: 'Local server' }).click();
	await expect(detail.getByRole('heading', { name: 'Local server' })).toBeVisible();

	// A model row added and typed into stays through other forms' presses.
	await detail.getByLabel('Model to add').fill('chat-model');
	await detail.getByRole('button', { name: 'Add model' }).click();
	const priceIn = detail.getByLabel('chat-model price per million tokens sent, in dollars');
	await priceIn.fill('1');
	await detail.getByLabel('chat-model price per million tokens received, in dollars').fill('2');
	// The profile page, with its models table and "Use instead" select, in
	// both palettes (set on the page, as in accessibility.spec.ts).
	await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
	for (const theme of ['light', 'dark']) {
		await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
		expect(await violations(page), theme).toEqual([]);
	}

	await detail.getByRole('button', { name: 'Test connection' }).click();
	await expect(detail.getByText('Configure an endpoint first.')).toBeVisible();
	await expect(priceIn).toHaveValue('1');

	await detail.getByLabel('Name', { exact: true }).fill('Home server');
	await detail.getByRole('button', { name: 'Rename' }).click();
	await expect(detail.getByRole('heading', { name: 'Home server' })).toBeVisible();
	await expect(priceIn).toHaveValue('1');

	// Leaving the profile (same path, other query) with the prices unsaved asks.
	await detail.getByRole('link', { name: 'All connections' }).click();
	await expect(page.getByRole('alertdialog')).toContainText('Leave without saving?');
	await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
	await expect(page).toHaveURL(/connection=/);
	await detail.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(detail.getByText('Saved.')).toBeVisible();

	await detail.getByLabel('Name of the copy').fill('Home server copy');
	await detail.getByRole('button', { name: 'Duplicate' }).click();
	await expect(detail.getByRole('heading', { name: 'Home server copy' })).toBeVisible();
	await expect(page).toHaveURL(/connection=/);

	await detail.getByRole('link', { name: 'All connections' }).click();
	await assistant
		.locator('.list-row', { hasText: /Home server\s*In use/ })
		.getByRole('link', { name: 'Home server', exact: true })
		.click();
	await expect(detail.getByRole('heading', { name: 'Home server' })).toBeVisible();

	// In use: the delete waits until the writer picks what is used instead.
	const replacement = detail.getByLabel('Use instead');
	await detail.getByRole('button', { name: 'Delete connection' }).click();
	expect(await replacement.evaluate((el: HTMLSelectElement) => el.validity.valid)).toBe(false);
	await expect(detail.getByRole('heading', { name: 'Home server' })).toBeVisible();

	await replacement.selectOption({ label: 'Home server copy' });
	await detail.getByRole('button', { name: 'Delete connection' }).click();
	await confirmPrompt(page, 'Delete connection');
	await expect(page).not.toHaveURL(/connection=/);
	await expect(assistant.locator('.list-row')).toHaveCount(1);
	await expect(assistant.locator('.list-row')).toContainText('Home server copy');
	await expect(assistant.locator('.list-row')).toContainText('In use');
});
