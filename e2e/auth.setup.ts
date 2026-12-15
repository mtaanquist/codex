import { expect, test as setup } from '@playwright/test';
import { gotoReady } from './navigate';

// Signs in once per account and saves the session for the specs. One login
// per run keeps the suite clear of the per-email login rate limit, which the
// specs were spending sixteen attempts against.
for (const [email, path] of [
	['e2e@example.com', 'e2e/.auth/e2e.json'],
	['assistant-e2e@example.com', 'e2e/.auth/assistant.json'],
	['prices-e2e@example.com', 'e2e/.auth/prices.json'],
	['voice-e2e@example.com', 'e2e/.auth/voice.json'],
	['connections-e2e@example.com', 'e2e/.auth/connections.json'],
	['admin-e2e@example.com', 'e2e/.auth/admin.json']
]) {
	setup(`sign in as ${email}`, async ({ page }) => {
		await gotoReady(page, '/login');
		await page.getByLabel('Email').fill(email);
		await page.getByLabel('Password').fill('e2e-password');
		await page.getByRole('button', { name: 'Sign in', exact: true }).click();
		await expect(page).toHaveURL('/');
		await page.context().storageState({ path });
	});
}
