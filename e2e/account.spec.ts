import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { e2eDatabaseUrl } from './database';
import { openRowMenu } from './context-menu';
import { gotoReady, waitForHydration } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';
import { acceptPrompts, confirmPrompt } from './confirm';

// The kill switch is a plain form post, so the page loads again: the status
// shows the new state before the new page hydrates, and a control used in
// that window does nothing (#1938).
async function setAssistant(page: Page, on: boolean) {
	const status = page.locator('.ks-status');
	await expect(status).toBeVisible();
	const want = on ? 'Assistant on' : 'Assistant off';
	if ((await status.textContent())?.trim() !== want) {
		await page.locator('label.toggle-xl').click();
		await expect(status).toHaveText(want);
	}
	await waitForHydration(page);
}

test('account settings: rename and see the current session', async ({ page }) => {
	await gotoReady(page, '/');

	await page.getByLabel('Account menu').click();
	await page.getByRole('menuitem', { name: 'Account settings' }).click();
	await expect(page).toHaveURL('/account');
	// The sidebar shows who is signed in.
	await expect(page.getByRole('complementary').getByText('e2e@example.com')).toBeVisible();

	// Profile is the default section. Fields save when they lose focus; the
	// name alternates between two values so a repeated run against a
	// persistent database still changes it (an unchanged field fires no
	// change event and has nothing to save).
	const nameField = page.getByLabel('Display name');
	const savedName = await nameField.inputValue();
	await nameField.fill(savedName === 'E2E Tester' ? 'E2E Tester II' : 'E2E Tester');
	await nameField.blur();
	await expect(page.getByRole('status')).toContainText('Saved');

	// The top-right avatar opens the account menu; Esc closes it and returns
	// focus to the avatar. While closed, its items are neither rendered nor
	// reachable with Tab (regression: they were only hidden with opacity).
	const avatar = page.getByRole('button', { name: 'Account menu' });
	await expect(avatar).toHaveAttribute('aria-expanded', 'false');
	await expect(page.getByRole('menuitem', { name: 'Account settings' })).toHaveCount(0);
	await avatar.focus();
	await page.keyboard.press('Tab');
	expect(await page.evaluate(() => !!document.activeElement?.closest('.avatar-menu'))).toBe(false);
	await avatar.click();
	await expect(avatar).toHaveAttribute('aria-expanded', 'true');
	await expect(page.getByRole('menuitem', { name: 'Account settings' })).toBeVisible();
	await expect(page.getByRole('menuitem', { name: 'Sign out' })).toBeVisible();
	await page.getByRole('menuitem', { name: 'Account settings' }).focus();
	await page.keyboard.press('Escape');
	await expect(avatar).toHaveAttribute('aria-expanded', 'false');
	await expect(avatar).toBeFocused();
	await expect(page.getByRole('menuitem', { name: 'Account settings' })).toHaveCount(0);

	// The author bar has no theme button and the account menu no theme
	// choices: the theme is set under Account > Appearance > Display.
	await expect(page.getByRole('button', { name: /^Theme/ })).toHaveCount(0);
	await avatar.click();
	await expect(page.getByRole('menuitemradio')).toHaveCount(0);
	await page.keyboard.press('Escape');

	// Sessions live under Security, on its own page; the signed-in device
	// shows as current.
	await page.getByRole('link', { name: 'Security' }).click();
	await expect(page).toHaveURL(/\/account\/security$/);
	await expect(page.getByText('Current', { exact: true })).toBeVisible();

	// A made-up section is a clean 404, not an empty page.
	const bogus = await page.request.get('/account/nonsense');
	expect(bogus.status()).toBe(404);

	// Notifications: the matrix saves a per-kind channel choice and reads it
	// back, auto-saving on each toggle. The admin-only row is absent for a
	// regular account.
	await page.getByRole('link', { name: 'Notifications' }).click();
	const replyEmail = page.getByLabel('Replies to your review comments by email');
	await expect(page.getByLabel('New accounts awaiting approval in app')).toHaveCount(0);
	await replyEmail.uncheck();
	await expect(page.getByRole('status')).toContainText('Saved');
	await expect(replyEmail).not.toBeChecked();
	await replyEmail.check();
	await expect(page.getByRole('status')).toContainText('Saved');

	// Appearance groups Display and Editor; a saved theme applies app-wide via
	// the data-theme attribute and persists across a reload.
	await expect(page.getByRole('group', { name: 'Appearance' })).toBeVisible();
	await page.getByRole('link', { name: 'Display', exact: true }).click();
	await expect(page).toHaveURL(/\/account\/display$/);
	await expect(page.getByRole('link', { name: 'Display', exact: true })).toHaveAttribute(
		'aria-current',
		'page'
	);
	await page.getByLabel('Theme', { exact: true }).selectOption('warm');
	await expect(page.getByRole('status')).toContainText('Saved');
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'warm');
	await page.reload();
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'warm');

	// The reader bar keeps a theme picker of its own; signed in, its choice
	// saves to the account and survives a reload (regression: it used to
	// write only localStorage, so the next server render reverted it).
	await gotoReady(page, '/@e2e-tester');
	const themeButton = page.getByRole('button', { name: /^Theme/ });
	await themeButton.click();
	const dark = page.getByRole('menuitemradio', { name: 'Dark' });
	const themeSave = page.waitForResponse((r) => r.url().includes('/api/appearance') && r.ok());
	await dark.click();
	await themeSave;
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
	await page.reload();
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
	await themeButton.click();
	await expect(page.getByRole('menuitemradio', { name: 'Dark' })).toHaveAttribute(
		'aria-checked',
		'true'
	);
	await page.keyboard.press('Escape');
	await gotoReady(page, '/account/display');
	await expect(page.getByLabel('Theme', { exact: true })).toHaveValue('dark');

	// System follows the device, and keeps following it while the page is open.
	await page.emulateMedia({ colorScheme: 'dark' });
	await page.getByLabel('Theme', { exact: true }).selectOption('system');
	await expect(page.getByRole('status')).toContainText('Saved');
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
	await page.emulateMedia({ colorScheme: 'light' });
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

	// Reset so repeated runs start from a known theme: the save is already
	// System, so reload and check it held.
	await page.reload();
	await expect(page.locator('#theme-pref')).toHaveValue('system');
});

test('account assistant: kill switch, identity, and endpoint persist', async ({ page }) => {
	await gotoReady(page, '/account/assistant');
	await expect(page.getByRole('heading', { name: 'Assistant', level: 1 })).toBeVisible();

	// The real checkbox is a zero-size hidden input behind the toggle track, so
	// drive it by clicking the wrapping label (the visible switch); toggle-xl is
	// unique to this control. The status span (one element, exact text) reads the
	// state back without the substring ambiguity a loose getByText would hit.
	const killToggle = page.locator('label.toggle-xl');
	const status = page.locator('.ks-status');
	const gated = page.locator('[data-ai-gated]');

	// Normalize to off first: this test mutates account state, and a prior retry
	// may have left the Assistant on.
	await setAssistant(page, false);
	await expect(gated).toHaveClass(/off/);

	// Turning the kill switch off enables the Assistant; the toggle auto-submits
	// and the page reloads with the config lit up.
	await killToggle.click();
	await expect(status).toHaveText('Assistant on');
	await waitForHydration(page);
	await expect(gated).not.toHaveClass(/off/);

	// Identity saves with its Save button. Exact labels: "Name" otherwise also
	// matches "Display name" and "Pen name".
	await page.getByLabel('Name', { exact: true }).fill('Margin');
	await page.getByLabel('Style', { exact: true }).selectOption('concise');
	await page.locator('#assistant-identity').getByRole('button', { name: 'Save' }).click();
	await expect(page.locator('#assistant-identity').getByRole('status')).toContainText('Saved');
	await page.reload();
	await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Margin');

	// A provider preset prefills and locks the base URL, and picking one saves
	// at once. Switching asks first whenever a key or model picks are saved, as
	// they are on a repeated run; accept every time.
	await acceptPrompts(page);
	// Scoped to the Assistant's endpoint form: the Voice form on the same page
	// has a Base URL and an API key too, which another spec may show meanwhile.
	const endpoint = page.locator('#assistant-endpoint');
	await endpoint.getByLabel('Provider', { exact: true }).selectOption('anthropic');
	const presetUrl = endpoint.getByLabel('Base URL', { exact: true });
	await expect(presetUrl).toHaveValue('https://api.anthropic.com');
	await expect(presetUrl).toHaveAttribute('readonly', '');
	await expect(endpoint.getByRole('status')).toContainText('Saved');
	await page.reload();
	await expect(endpoint.getByLabel('Provider', { exact: true })).toHaveValue('anthropic');
	await expect(endpoint.getByLabel('Base URL', { exact: true })).toHaveValue(
		'https://api.anthropic.com'
	);

	// Claude reports no prices, so each model a role runs on has price boxes,
	// the suggested ones included. The pair saves together and is still there
	// after a reload.
	const priceIn = page.getByLabel('claude-opus-5-5 price per million tokens sent, in dollars');
	const priceOut = page.getByLabel('claude-opus-5-5 price per million tokens received, in dollars');
	let modelSaves = 0;
	page.on('request', (request) => {
		if (request.url().includes('saveAssistantModels')) modelSaves += 1;
	});
	const models = page.locator('#assistant-models');
	await priceIn.fill('4');
	const pricesSaved = page.waitForResponse(
		(response) =>
			response.url().includes('saveAssistantModels') && response.request().method() === 'POST'
	);
	await priceOut.fill('20');
	await models.getByRole('button', { name: 'Save' }).click();
	expect((await pricesSaved).ok()).toBe(true);
	expect(modelSaves).toBe(1);
	await page.reload();
	await expect(priceIn).toHaveValue('4');
	await expect(priceOut).toHaveValue('20');
	// Emptied again, so a repeated run starts from no price.
	const pricesCleared = page.waitForResponse(
		(response) =>
			response.url().includes('saveAssistantModels') && response.request().method() === 'POST'
	);
	await priceIn.fill('');
	await priceOut.fill('');
	await models.getByRole('button', { name: 'Save' }).click();
	expect((await pricesCleared).ok()).toBe(true);

	// A key saved for Claude empties the box, and switching away asks first and
	// never sends that key along as the next provider's.
	const keyField = endpoint.getByLabel('API key', { exact: true });
	const keySaved = page.waitForResponse(
		(response) =>
			response.url().includes('saveAssistantEndpoint') && response.request().method() === 'POST'
	);
	await keyField.fill('sk-ant-e2e');
	await endpoint.getByRole('button', { name: 'Save' }).click();
	await keySaved;
	await expect(keyField).toHaveValue('');
	const switchSaved = page.waitForResponse(
		(response) =>
			response.url().includes('switchAssistantConnection') && response.request().method() === 'POST'
	);

	// Back to a custom endpoint: switching the provider changes it at once
	// (with an empty URL), then typing the URL and leaving the field changes
	// it again. The reload below must not race that second change, so wait for
	// its response. A key is saved, so this switch always asks.
	await page.removeLocatorHandler(page.getByRole('alertdialog'));
	await endpoint.getByLabel('Provider', { exact: true }).selectOption('custom');
	await confirmPrompt(page, 'Switch provider');
	expect((await switchSaved).request().postData()).not.toContain('sk-ant-e2e');
	const urlField = endpoint.getByLabel('Base URL', { exact: true });
	await urlField.fill('http://ollama.local:11434/v1');
	const endpointSaved = page.waitForResponse(
		(response) =>
			response.url().includes('switchAssistantConnection') && response.request().method() === 'POST'
	);
	await urlField.blur();
	await endpointSaved;
	await page.reload();
	await expect(endpoint.getByLabel('Base URL', { exact: true })).toHaveValue(
		'http://ollama.local:11434/v1'
	);

	// Extra request settings ride with the endpoint: what is typed comes back as
	// stored JSON, and a blank box clears it again.
	const extras = endpoint.getByLabel('Extra request settings', { exact: true });
	const extrasSaved = page.waitForResponse(
		(response) =>
			response.url().includes('saveAssistantEndpoint') && response.request().method() === 'POST'
	);
	await extras.fill('{"top_p": 0.9}');
	await endpoint.getByRole('button', { name: 'Save' }).click();
	await extrasSaved;
	await page.reload();
	await expect(endpoint.getByLabel('Extra request settings', { exact: true })).toHaveValue(
		'{"top_p":0.9}'
	);
	const extrasCleared = page.waitForResponse(
		(response) =>
			response.url().includes('saveAssistantEndpoint') && response.request().method() === 'POST'
	);
	await endpoint.getByLabel('Extra request settings', { exact: true }).fill('');
	await endpoint.getByRole('button', { name: 'Save' }).click();
	await extrasCleared;
	await page.reload();
	await expect(endpoint.getByLabel('Extra request settings', { exact: true })).toHaveValue('');

	// Turn it back off so repeated runs start from the known default.
	await killToggle.click();
	await expect(status).toHaveText('Assistant off');
});

// Third in this file for the reason the second is second: it mutates the same
// shared account Assistant state.
test('assistant role tuning: the modal holds its changes until Save', async ({ page }) => {
	await gotoReady(page, '/account/assistant');
	const killToggle = page.locator('label.toggle-xl');
	const status = page.locator('.ks-status');
	await setAssistant(page, true);

	// Temperature and extra settings are the OpenAI-compatible controls; the
	// Claude provider shows effort in their place.
	// The test before leaves it on custom; a change is only posted when it is not.
	await acceptPrompts(page);
	const endpoint = page.locator('#assistant-endpoint');
	await endpoint.getByLabel('Provider', { exact: true }).selectOption('custom');
	await expect(endpoint.getByLabel('Provider', { exact: true })).toHaveValue('custom');
	await expect(page.locator('#assistant-endpoint .settings-wait')).not.toHaveAttribute('inert', '');
	await page.removeLocatorHandler(page.getByRole('alertdialog'));

	// The row says what the role is tuned to without opening anything.
	const row = page.locator('.role-row').filter({ hasText: 'Rubber duck' });
	const summary = row.locator('.role-row-summary');
	await expect(summary).toHaveText('Defaults');

	// Opening a role to read what it is set to and closing again writes nothing:
	// a save here would report a change that never happened.
	await page.getByRole('button', { name: 'Tune Rubber duck' }).click();
	let posted = false;
	const countPosts = (request: import('@playwright/test').Request) => {
		if (request.url().includes('saveAssistantModels')) posted = true;
	};
	page.on('request', countPosts);
	await page.keyboard.press('Escape');
	await expect(page.getByRole('dialog', { name: 'Tune Rubber duck' })).toBeHidden();
	expect(posted).toBe(false);
	page.off('request', countPosts);

	await page.getByRole('button', { name: 'Tune Rubber duck' }).click();
	const modal = page.getByRole('dialog', { name: 'Tune Rubber duck' });
	const slider = modal.getByLabel('Temperature slider');
	const box = modal.getByLabel('Temperature', { exact: true });

	// The slider is inert until the value comes off the endpoint default, which
	// seeds it; the box then takes a figure the slider's own step cannot land on.
	await expect(slider).toBeDisabled();
	await modal.getByRole('checkbox', { name: 'Use the endpoint default' }).uncheck();
	await expect(slider).toBeEnabled();
	await expect(box).toHaveValue('1');
	await box.fill('0.35');
	await modal.getByLabel('Thinking', { exact: true }).selectOption('off');

	// Still nothing saved: the summary behind the modal has not moved.
	await expect(summary).toHaveText('Defaults');

	// A figure the server would clamp away holds the modal open rather than
	// closing over it, so the browser can point at the field.
	await box.fill('7');
	await modal.getByRole('button', { name: 'Done' }).click();
	await expect(modal).toBeVisible();
	await box.fill('0.35');

	const models = page.locator('#assistant-models');
	const tuningSaved = page.waitForResponse(
		(response) =>
			response.url().includes('saveAssistantModels') && response.request().method() === 'POST'
	);
	await modal.getByRole('button', { name: 'Done' }).click();
	await expect(modal).toBeHidden();
	await models.getByRole('button', { name: 'Save' }).click();
	await tuningSaved;
	await page.reload();
	await expect(row.locator('.role-row-summary')).toHaveText('Thinking off, Temperature 0.35');

	// Handing both settings back clears them, so the row reads as untouched again.
	await page.getByRole('button', { name: 'Tune Rubber duck' }).click();
	const reopened = page.getByRole('dialog', { name: 'Tune Rubber duck' });
	await expect(reopened.getByLabel('Temperature', { exact: true })).toHaveValue('0.35');
	await reopened.getByRole('checkbox', { name: 'Use the endpoint default' }).check();
	await reopened.getByLabel('Thinking', { exact: true }).selectOption('');
	const tuningCleared = page.waitForResponse(
		(response) =>
			response.url().includes('saveAssistantModels') && response.request().method() === 'POST'
	);
	await reopened.getByRole('button', { name: 'Done' }).click();
	await models.getByRole('button', { name: 'Save' }).click();
	await tuningCleared;
	await page.reload();
	await expect(row.locator('.role-row-summary')).toHaveText('Defaults');

	// Leave the Assistant as the other tests in this file expect to find it.
	await killToggle.click();
	await expect(status).toHaveText('Assistant off');
});

// Lives in this file (not its own spec) so it never runs concurrently with the
// kill-switch test above: both mutate the shared account Assistant state, and
// tests within one file run serially.
test('assistant tab: gated by the account switch and muted per story', async ({ page }) => {
	const killToggle = page.locator('label.toggle-xl');
	const status = page.locator('.ks-status');

	// Turn the Assistant on first: the endpoint config below the kill switch is
	// dimmed and not interactable while it is off. Then set an endpoint (no
	// network: nothing is sent until a message is actually asked). The tab needs
	// both an endpoint and the master on.
	await gotoReady(page, '/account/assistant');
	await setAssistant(page, true);
	// The first test normally leaves the custom Ollama endpoint saved; set it
	// only when absent, since an unchanged field fires no change event.
	const endpoint = page.locator('#assistant-endpoint');
	const urlField = endpoint.getByLabel('Base URL', { exact: true });
	if ((await urlField.inputValue()) !== 'http://ollama.local:11434/v1') {
		await acceptPrompts(page);
		await endpoint.getByLabel('Provider', { exact: true }).selectOption('custom');
		await urlField.fill('http://ollama.local:11434/v1');
		await urlField.blur();
		await expect(endpoint.getByRole('status')).toContainText('Saved');
	}

	// A throwaway story to open the editor against.
	const universeName = `AI gate ${Date.now()}`;
	await gotoReady(page, '/');
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(universeName);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${universeName} - settings`);
	await gotoReady(page, '/');
	await startStoryInUniverse(page, universeName);
	await page.getByLabel('New story').fill('Gatekeeper');
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page.locator('.story-title')).toHaveText('Gatekeeper');
	const storyUrl = page.url();

	// With the account on, the Assistant tab shows; opening it reveals the chat.
	// The click retries: right after the create-story navigation the page may
	// not be hydrated yet, and a pre-hydration click goes nowhere.
	const tab = page.locator('.right-head .seg-btn', { hasText: 'Assistant' });
	await expect(tab).toBeVisible();
	await expect(async () => {
		await tab.click();
		await expect(page.getByPlaceholder('Ask about your story', { exact: false })).toBeVisible({
			timeout: 2000
		});
	}).toPass();

	// The recap and summary actions live in the command menu, which a filter
	// narrows and Escape closes.
	await page.getByRole('button', { name: 'Chat commands' }).click();
	await expect(page.getByRole('option', { name: /Catch me up/ })).toBeVisible();
	await expect(page.getByRole('option', { name: /Update summaries/ })).toBeVisible();
	await page.getByLabel('Filter commands').fill('catch');
	await expect(page.getByRole('option')).toHaveCount(1);
	await page.keyboard.press('Escape');
	await expect(page.getByRole('option', { name: /Catch me up/ })).toHaveCount(0);
	// Typing "/" in the composer opens the same list.
	const chatBox = page.getByPlaceholder('Ask about your story', { exact: false });
	await chatBox.fill('/summ');
	await expect(page.getByRole('option')).toHaveText([/Update summaries/]);
	await chatBox.fill('');

	// With the Assistant live, a text selection's right-click menu offers an
	// Assistant submenu; asking about the selection puts a reference chip into
	// the chat composer, removable before sending.
	await page.getByRole('button', { name: 'New chapter' }).click();
	await expect(page.locator('.chapter-name')).toHaveText('Untitled chapter');
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	await page.locator('.cm-content').click();
	await page.keyboard.type('The gate stood open.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	await page.keyboard.press('ControlOrMeta+a');
	await page.locator('.cm-content').click({ button: 'right' });
	await expect(page.locator('.sel-menu')).toBeVisible();
	await page.locator('.sel-menu').getByRole('menuitem', { name: 'Assistant' }).hover();
	await page
		.locator('.sel-submenu')
		.getByRole('menuitem', { name: 'Ask the Assistant about this' })
		.click();
	await expect(page.locator('.sel-menu')).not.toBeVisible();
	await expect(page.locator('.context-chip')).toContainText('The gate stood open.');
	await page.getByRole('button', { name: 'Remove the passage' }).click();
	await expect(page.locator('.context-chip')).toHaveCount(0);

	// The sidebar row menu groups its assistant actions the same way.
	await openRowMenu(page, page.locator('.scene-row').first());
	await page.locator('.row-menu').getByRole('menuitem', { name: 'Assistant' }).hover();
	await expect(
		page.locator('.row-submenu').getByRole('menuitem', { name: 'Review with the Assistant...' })
	).toBeVisible();
	// "Suggest where to split" fills the composer for the writer to edit rather
	// than sending.
	const sentBefore = await page.locator('.msg.user').count();
	await page
		.locator('.row-submenu')
		.getByRole('menuitem', { name: 'Suggest where to split' })
		.click();
	const composer = page.getByPlaceholder('Ask about your story', { exact: false });
	await expect(composer).toBeFocused();
	await expect(composer).toHaveValue(/^Suggest a natural place to split .* in two\./);
	await expect(page.locator('.msg.user')).toHaveCount(sentBefore);
	await composer.fill('');

	// The Write panel captures where the cursor sits as a removable reference,
	// so "continue from here" has something to continue from.
	await page.locator('.cm-content').click();
	await page.keyboard.press('ControlOrMeta+End');
	await page
		.getByRole('toolbar', { name: 'Formatting' })
		.getByRole('button', { name: 'Write', exact: true })
		.click();
	await expect(page.locator('.coauthor-ref')).toContainText('Continuing from:');
	await expect(page.locator('.coauthor-ref')).toContainText('The gate stood open.');
	await page.getByRole('button', { name: 'Remove the reference' }).click();
	await expect(page.locator('.coauthor-ref')).toHaveCount(0);
	await page.locator('.coauthor-x').click();

	// The command palette carries the Assistant's quick actions while it is on.
	await page.keyboard.press('ControlOrMeta+k');
	await expect(page.locator('.modal-panel')).toBeVisible();
	await expect(page.locator('.modal-panel .menu-item', { hasText: 'Catch me up' })).toBeVisible();
	await page.locator('.modal-panel .menu-item', { hasText: 'Review with the Assistant' }).click();

	// The review modal keeps keyboard focus inside it both ways, its level
	// radios counting as one stop, and Escape closes it.
	const review = page.getByRole('dialog', { name: 'Review with the Assistant' });
	await expect(review).toBeVisible();
	// Start from the last level, so Shift+Tab has the rest of the group behind it.
	await review.getByRole('radio').last().check();
	const focusInside = () =>
		page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'));
	for (const key of ['Shift+Tab', 'Tab']) {
		for (let i = 0; i < 12; i++) {
			await page.keyboard.press(key);
			expect(await focusInside()).toBe(true);
		}
	}
	await page.keyboard.press('Escape');
	await expect(review).toHaveCount(0);

	// Muting subtracts the chat but keeps the tab as the un-mute switch.
	await page.getByRole('button', { name: 'Chat commands' }).click();
	await page.getByRole('option', { name: /Mute for this story/ }).click();
	await expect(page.locator('.assistant-muted')).toBeVisible();
	await expect(tab).toBeVisible();
	await page.getByRole('button', { name: 'Turn on for this story' }).click();
	await expect(page.getByPlaceholder('Ask about your story', { exact: false })).toBeVisible();

	// Turning the account switch off removes the tab entirely (gated, not greyed).
	await gotoReady(page, '/account/assistant');
	await killToggle.click();
	await expect(status).toHaveText('Assistant off');
	await gotoReady(page, storyUrl);
	await expect(page.locator('.story-title')).toHaveText('Gatekeeper');
	await expect(page.locator('.right-head .seg-btn', { hasText: 'Assistant' })).toHaveCount(0);

	// And the menus carry no Assistant entries while it is off.
	await expect(page.locator('.cm-content')).toBeVisible();
	await page.locator('.cm-content').click();
	await page.keyboard.press('ControlOrMeta+a');
	await page.locator('.cm-content').click({ button: 'right' });
	await expect(page.locator('.sel-menu')).toBeVisible();
	await expect(page.locator('.sel-menu').getByRole('menuitem', { name: 'Assistant' })).toHaveCount(
		0
	);
	await page.keyboard.press('Escape');
	await openRowMenu(page, page.locator('.scene-row').first());
	await expect(page.locator('.row-menu').getByRole('menuitem', { name: 'Assistant' })).toHaveCount(
		0
	);
	await page.keyboard.press('Escape');

	// And the palette drops the Assistant commands.
	await page.keyboard.press('ControlOrMeta+k');
	await expect(page.locator('.modal-panel')).toBeVisible();
	await expect(page.locator('.modal-panel .menu-item', { hasText: 'Focus mode' })).toBeVisible();
	await expect(page.locator('.modal-panel .menu-item', { hasText: 'Catch me up' })).toHaveCount(0);
});

test('account activity: lists recent edits by day', async ({ page }) => {
	const stamp = Date.now();
	const name = `Harbourmaster ${stamp}`;
	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	let universeId = '';
	try {
		const { rows } = await pool.query<{ universe: string; character: string }>(
			`with owner as (select id from users where email = 'e2e@example.com'),
				u as (insert into universes (owner_id, name, slug)
					select id, $1, $2 from owner returning id, owner_id)
			insert into characters (universe_id, owner_id, name, body_md)
			select id, owner_id, $3, '' from u returning universe_id as universe, id as character`,
			[`Activity ${stamp}`, `activity-${stamp}`, name]
		);
		universeId = rows[0].universe;
		// A save from before the window and a larger change today than any other
		// spec makes, so the row leads the first page.
		await pool.query(
			`insert into revisions (entity_type, entity_id, body_md, word_count, created_at)
			 values ('character', $1, '', 40, now() - interval '40 days'),
			        ('character', $1, '', 100040, now())`,
			[rows[0].character]
		);
		// A move the writer made, with the universe it was in.
		await pool.query(
			`insert into activity_events (owner_id, actor, action, item_kind, item_id, title, destination, context)
			 select owner_id, 'writer', 'moved', 'character', id, name, 'Lighthouse', $2
			 from characters where id = $1`,
			[rows[0].character, `Activity ${stamp}`]
		);

		await gotoReady(page, '/account');
		const nav = page.getByRole('navigation', { name: 'Account settings' });
		await nav.getByRole('link', { name: 'Activity', exact: true }).click();
		await expect(page).toHaveURL(/\/account\/activity$/);
		await expect(page.getByRole('heading', { name: 'Activity', level: 1 })).toBeVisible();
		await expect(nav.getByRole('link', { name: 'Activity', exact: true })).toHaveAttribute(
			'aria-current',
			'page'
		);
		const row = page.locator('#activity-writing .list-row', { hasText: name });
		await expect(row).toContainText('+100,000 words');
		await expect(row).toContainText(`Activity ${stamp}`);
		// The sentence and its context read as two sentences.
		const event = page.locator('#activity-events .list-row', { hasText: name });
		await expect(event.locator('.list-sub')).toHaveText(
			`Moved by you, to Lighthouse. In Activity ${stamp}.`
		);
		await row.getByRole('link', { name }).click();
		await expect(page).toHaveURL(new RegExp(`/universes/activity-${stamp}/plan\\?entity=`));
	} finally {
		if (universeId) {
			await pool.query(
				`delete from revisions where entity_id in (select id from characters where universe_id = $1)`,
				[universeId]
			);
			await pool.query(
				`delete from activity_events where item_id in (select id from characters where universe_id = $1)`,
				[universeId]
			);
			await pool.query(`delete from characters where universe_id = $1`, [universeId]);
			await pool.query(`delete from universes where id = $1`, [universeId]);
		}
		await pool.end();
	}
});

// #2262: Usage has its own sidebar item and page.
test('account usage: the sidebar opens the Usage page', async ({ page }) => {
	await gotoReady(page, '/account');
	const nav = page.getByRole('navigation', { name: 'Account settings' });
	await nav.getByRole('link', { name: 'Usage', exact: true }).click();
	await expect(page).toHaveURL(/\/account\/usage$/);
	await expect(page.getByRole('heading', { name: 'Usage', level: 1 })).toBeVisible();
	await expect(nav.getByRole('link', { name: 'Usage', exact: true })).toHaveAttribute(
		'aria-current',
		'page'
	);
});
