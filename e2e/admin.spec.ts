import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';

// The seeded e2e account is a regular user, so it must not reach the admin
// area. The approve/reject behaviour itself is covered by integration tests.
test('the admin area is hidden from non-admins', async ({ page }) => {
	await gotoReady(page, '/');

	const response = await gotoReady(page, '/admin');
	expect(response?.status()).toBe(404);
});

test.describe('signed in with a role', () => {
	test.use({ storageState: { cookies: [], origins: [] } });

	// A field filled before the page hydrates is reset by hydration, and the
	// sign-in then fails (#1938).
	async function signIn(page: import('@playwright/test').Page, email: string) {
		await gotoReady(page, '/login');
		await page.getByLabel('Email').fill(email);
		await page.getByLabel('Password').fill('e2e-password');
		await page.getByRole('button', { name: 'Sign in', exact: true }).click();
		await expect(page).toHaveURL('/');
	}

	test('an admin sees every section, moderation included', async ({ page }) => {
		await signIn(page, 'admin-e2e@example.com');
		await gotoReady(page, '/admin');
		const nav = page.locator('.admin-nav');
		await expect(nav.getByRole('link', { name: /Users/ })).toBeVisible();
		await expect(nav.getByRole('link', { name: 'Site settings' })).toBeVisible();
		await expect(page).toHaveTitle('Site admin - Codex');
		await expect(page.locator('.admin-sidebar-title .tt')).toHaveText('Site admin');
		await nav.getByRole('link', { name: 'Published' }).click();
		await expect(page).toHaveURL('/admin/published');
		await expect(page.getByRole('heading', { name: 'Published editions' })).toBeVisible();
	});

	test('a moderator sees only the moderation pages', async ({ page }) => {
		await signIn(page, 'moderator-e2e@example.com');
		await gotoReady(page, '/admin');
		await expect(page).toHaveURL('/admin/reports');
		await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
		const nav = page.locator('.admin-nav');
		await expect(nav.getByRole('link', { name: /Users/ })).toHaveCount(0);
		const response = await gotoReady(page, '/admin/users');
		expect(response?.status()).toBe(404);
	});

	test('a moderator finds the seeded genre and content warning lists', async ({ page }) => {
		await signIn(page, 'moderator-e2e@example.com');
		await gotoReady(page, '/admin/genres');
		await expect(page.getByRole('heading', { name: 'Genres', level: 1 })).toBeVisible();
		await expect(page.locator('.list-title', { hasText: 'Fantasy' })).toBeVisible();
		await page.locator('.admin-nav').getByRole('link', { name: 'Content warnings' }).click();
		await expect(page).toHaveURL('/admin/warnings');
		await expect(page.locator('.list-title', { hasText: 'Graphic violence' })).toBeVisible();
	});

	test('a tag list page past the end links back to the first page', async ({ page }) => {
		await signIn(page, 'moderator-e2e@example.com');
		await gotoReady(page, '/admin/genres?page=50');
		await expect(page.getByText('No genres on this page.')).toBeVisible();
		await page.getByRole('link', { name: 'Go to the first page' }).click();
		await expect(page).toHaveURL('/admin/genres');
		await expect(page.locator('.list-title', { hasText: 'Fantasy' })).toBeVisible();
	});

	// Test connection tries what the form holds and keeps it there (#2301).
	test('a storage test before saving keeps what was typed', async ({ page }) => {
		await signIn(page, 'admin-e2e@example.com');
		await gotoReady(page, '/admin/backups');
		// Every section stays mounted; only the one shown counts.
		const shown = page.locator('.admin-section.active');
		await shown.getByLabel('Endpoint').fill('http://127.0.0.1:9');
		await shown.getByLabel('Bucket').fill('typed-bucket');
		await shown.getByLabel('Access key id').fill('typed-key');
		await shown.getByLabel('Secret access key').fill('typed-secret');
		await expect(shown.getByText('Unsaved changes')).toBeVisible();

		await shown.getByRole('button', { name: 'Test connection' }).click();
		await expect(shown.getByRole('alert')).toContainText('Could not reach the bucket');
		await expect(shown.getByLabel('Bucket')).toHaveValue('typed-bucket');
		await expect(shown.getByLabel('Secret access key')).toHaveValue('typed-secret');
		await expect(shown.getByText('Unsaved changes')).toBeVisible();

		// Leaving with the changes asks first; staying keeps them.
		await page.locator('.admin-nav').getByRole('link', { name: 'Overview' }).click();
		const ask = page.getByRole('alertdialog', { name: 'Leave without saving?' });
		await expect(ask).toBeVisible();
		await ask.getByRole('button', { name: 'Cancel' }).click();
		await expect(page).toHaveURL('/admin/backups');
		await expect(shown.getByLabel('Bucket')).toHaveValue('typed-bucket');
	});

	test('the test email address is not an unsaved change', async ({ page }) => {
		await signIn(page, 'admin-e2e@example.com');
		await gotoReady(page, '/admin/instance');
		const shown = page.locator('.admin-section.active');
		await shown.getByLabel('Send the test to').fill('someone@example.com');
		await expect(shown.getByText('Unsaved changes')).toHaveCount(0);
		await shown.getByLabel('Host').fill('smtp.example.com');
		await expect(shown.getByText('Unsaved changes')).toBeVisible();
	});
});
