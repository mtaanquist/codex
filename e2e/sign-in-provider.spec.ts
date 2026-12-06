import { expect, test, type Page } from '@playwright/test';
import { gotoReady, waitForHydration } from './navigate';
import { OIDC_E2E_NAME } from './oidc-provider';

// These journeys start signed out; skip the shared session.
test.use({ storageState: { cookies: [], origins: [] } });

const EMAIL = 'oidc-e2e@example.com';
// Who the spec is at the fake provider. A fixed subject keeps reruns the same;
// global setup clears the account's connection before each run.
const SUBJECT = 'oidc-e2e-subject';

async function openSecurity(page: Page) {
	await page.getByLabel('Account menu').click();
	await page.getByRole('menuitem', { name: 'Account settings' }).click();
	await page.getByRole('link', { name: 'Security' }).click();
	await expect(page.getByRole('heading', { name: 'Sign-in provider' })).toBeVisible();
}

// Plays the person at the fake provider's sign-in form.
async function signInAtProvider(page: Page) {
	await expect(page.getByRole('heading', { name: 'Fake provider' })).toBeVisible();
	await page.getByLabel('Subject').fill(SUBJECT);
	await page.getByLabel('Email').fill('writer@provider.test');
	await page.getByRole('button', { name: 'Sign in at the provider' }).click();
}

// Connect the provider from Account > Security, sign out, sign back in through
// the provider (no password typed), then disconnect it. Connecting navigates
// to the provider from the page rather than through a form redirect, which the
// page policy would stop in Chromium; reaching the provider and coming back
// connected shows that holds.
test('sign-in provider: connect, sign in with it, disconnect', async ({ page }) => {
	await gotoReady(page, '/login');
	await page.getByLabel('Email').fill(EMAIL);
	await page.getByLabel('Password').fill('e2e-password');
	await page.getByRole('button', { name: 'Sign in' }).click();
	await expect(page).toHaveURL('/');
	await openSecurity(page);

	const provider = page.locator('#security-provider');
	const connectForm = provider.locator('form', {
		has: page.getByRole('button', { name: `Connect ${OIDC_E2E_NAME}` })
	});
	const row = provider.locator('.user-row', { hasText: OIDC_E2E_NAME });
	async function disconnect() {
		await row.getByLabel('Current password').fill('e2e-password');
		await row.getByRole('button', { name: 'Disconnect' }).click();
		await expect(provider.getByText('Disconnected.')).toBeVisible();
	}

	// A retry after a failed attempt can find the provider still connected.
	await expect(connectForm.or(row)).toBeVisible();
	if (await row.isVisible()) await disconnect();

	await connectForm.getByLabel('Current password').fill('e2e-password');
	await connectForm.getByRole('button', { name: `Connect ${OIDC_E2E_NAME}` }).click();
	await signInAtProvider(page);
	await expect(page).toHaveURL(/\/account\/security/);
	await expect(provider.getByText(`${OIDC_E2E_NAME} is connected.`)).toBeVisible();
	await expect(provider.getByText(/writer@provider\.test - Connected/)).toBeVisible();

	// Sign out, then back in with the provider's button alone.
	await page.getByRole('button', { name: 'Sign out', exact: true }).click();
	await expect(page).toHaveURL('/login');
	await page.getByRole('link', { name: `Sign in with ${OIDC_E2E_NAME}` }).click();
	await signInAtProvider(page);
	await expect(page).toHaveURL('/');
	await waitForHydration(page);

	// Disconnect, which asks for the password, so the account is left as it
	// started.
	await openSecurity(page);
	await disconnect();
	await expect(provider.getByRole('button', { name: `Connect ${OIDC_E2E_NAME}` })).toBeVisible();
});
