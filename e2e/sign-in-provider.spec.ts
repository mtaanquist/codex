import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { e2eDatabaseUrl } from './database';
import { confirmPrompt } from './confirm';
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

// Plays the person at the fake provider's sign-in form. The fake marks every
// email it sends as verified.
async function signInAtProvider(
	page: Page,
	who: { subject: string; email: string } = { subject: SUBJECT, email: 'writer@provider.test' }
) {
	await expect(page.getByRole('heading', { name: 'Fake provider' })).toBeVisible();
	await page.getByLabel('Subject').fill(who.subject);
	await page.getByLabel('Email').fill(who.email);
	await page.getByRole('button', { name: 'Sign in at the provider' }).click();
}

async function approve(email: string) {
	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	try {
		await pool.query('update users set approved_at = now() where email = $1', [email]);
	} finally {
		await pool.end();
	}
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
		await confirmPrompt(page, 'Disconnect');
		await expect(provider.getByText('Disconnected.')).toBeVisible();
	}

	// A retry after a failed attempt can find the provider still connected.
	await expect(connectForm.or(row)).toBeVisible();
	if (await row.isVisible()) await disconnect();

	await connectForm.getByLabel('Current password').fill('e2e-password');
	await connectForm.getByRole('button', { name: `Connect ${OIDC_E2E_NAME}` }).click();
	await signInAtProvider(page);
	await expect(page).toHaveURL(/\/account\/security/);
	await expect(
		provider.getByText(`${OIDC_E2E_NAME} is connected as writer@provider.test.`)
	).toBeVisible();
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

// Someone new signs in through the provider: the suite's sign-up mode is the
// default (approval), so the account is made and waits for an admin. Once
// approved, they sign in with the provider and have no password, so Security
// asks them to confirm with the provider. The confirmation has to survive the
// round trip: back on the page it shows as confirmed and setting a first
// password goes through with no password typed. The new password then signs
// in on its own. Open mode is left to the integration tests, since switching
// the instance-wide mode would race the other specs.
test('sign-in provider: a new account confirms with the provider and sets a password', async ({
	page
}) => {
	const stamp = Date.now();
	const who = { subject: `oidc-new-${stamp}`, email: `oidc-new-${stamp}@provider.test` };

	await gotoReady(page, '/login');
	await page.getByRole('link', { name: `Sign in with ${OIDC_E2E_NAME}` }).click();
	await signInAtProvider(page, who);
	await expect(page).toHaveURL(/\/login/);
	await expect(page.getByRole('status')).toContainText('An administrator reviews it');

	await approve(who.email);
	await page.getByRole('link', { name: `Sign in with ${OIDC_E2E_NAME}` }).click();
	await signInAtProvider(page, who);
	await expect(page).toHaveURL('/');
	await waitForHydration(page);
	await openSecurity(page);

	// No password yet: the sensitive forms wait for a confirmation.
	const setPassword = page.getByRole('button', { name: 'Set password' });
	await expect(setPassword).toBeDisabled();
	await page.getByRole('button', { name: `Confirm with ${OIDC_E2E_NAME}` }).click();
	await signInAtProvider(page, who);
	await expect(page).toHaveURL(/\/account\/security/);
	await expect(
		page.getByRole('status').filter({ hasText: `Confirmed with ${OIDC_E2E_NAME}.` })
	).toBeVisible();

	await page.getByLabel('New password').fill('a first password');
	await expect(setPassword).toBeEnabled();
	await setPassword.click();
	await expect(page.getByText('Password saved.')).toBeVisible();

	await page.getByRole('button', { name: 'Sign out', exact: true }).click();
	await expect(page).toHaveURL('/login');
	await page.getByLabel('Email').fill(who.email);
	await page.getByLabel('Password').fill('a first password');
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await expect(page).toHaveURL('/');
});
