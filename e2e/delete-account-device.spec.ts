import { expect, test, type Page } from '@playwright/test';
import { gotoReady, waitForHydration } from './navigate';
import { withDb } from './database';
import { confirmPrompt } from './confirm';

// A deleted or signed-out account's data leaves the device: once the writer
// agreed, every page load removes what the account kept there, whichever tab
// kept it. A refused deletion removes nothing.

test.use({ storageState: { cookies: [], origins: [] } });

const unsaved = (page: Page, account: string) =>
	page.evaluate(
		(account) =>
			new Promise<number>((resolve, reject) => {
				const open = indexedDB.open('codex-local');
				open.onsuccess = () => {
					const db = open.result;
					if (!db.objectStoreNames.contains('unsaved')) return (db.close(), resolve(0));
					const all = db
						.transaction('unsaved')
						.objectStore('unsaved')
						.getAll(IDBKeyRange.bound([account], [account, []]));
					all.onsuccess = () => (db.close(), resolve(all.result.length));
					all.onerror = () => reject(all.error);
				};
			}),
		account
	);

// The account, and a note of its own: a copy of a note the server does not
// hold would become a "deleted elsewhere" notice once the first sync ends.
async function leavingAccount(page: Page) {
	const email = `leaving-${crypto.randomUUID().slice(0, 8)}@example.com`;
	const [account, noteId] = await withDb(async (pool) => {
		const { rows } = await pool.query<{ id: string }>(
			`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at)
			 select $1, 'Leaving', password_hash, 'user', now(), now() from users where email = 'tfa-e2e@example.com'
			 returning id`,
			[email]
		);
		const note = await pool.query<{ id: string }>(
			`with u as (insert into universes (owner_id, name, slug) values ($1, 'Leaving', $2) returning id)
			 insert into notes (owner_id, universe_id, title, body_md) select $1, id, 'Ferry', '' from u returning id`,
			[rows[0].id, `leaving-${crypto.randomUUID().slice(0, 8)}`]
		);
		return [rows[0].id, note.rows[0].id] as const;
	});
	await gotoReady(page, '/login');
	await page.getByLabel('Email').fill(email);
	await page.getByLabel('Password').fill('e2e-password');
	await page.getByRole('button', { name: 'Sign in' }).click();
	await expect(page).toHaveURL('/');
	return { account, noteId };
}

// A note's words typed on this device, not yet saved.
const typeOffline = (page: Page, account: string, noteId: string) =>
	page.evaluate(
		({ account, noteId }) =>
			new Promise<void>((resolve, reject) => {
				const open = indexedDB.open('codex-local');
				open.onsuccess = () => {
					const tx = open.result.transaction('unsaved', 'readwrite');
					tx.objectStore('unsaved').put({
						account,
						target: `note:${noteId}`,
						source: 'e2e',
						savedAt: Date.now(),
						data: { title: 'Ferry', bodyMd: 'Ask about the ferry.' },
						baseHashes: [],
						order: { source: 'e2e', seq: 1 }
					});
					tx.oncomplete = () => (open.result.close(), resolve());
					tx.onerror = () => reject(tx.error);
				};
			}),
		{ account, noteId }
	);

test('deleting the account wipes its data from this device', async ({ page }) => {
	const { account, noteId } = await leavingAccount(page);
	await gotoReady(page, '/account/security');
	await typeOffline(page, account, noteId);
	expect(await unsaved(page, account)).toBe(1);

	// A wrong password: the deletion is refused, and nothing leaves the device.
	await page.locator('#delete-password').fill('not the password');
	await page.getByRole('button', { name: 'Delete my account' }).click();
	await confirmPrompt(page, 'Delete my account');
	await confirmPrompt(page, 'Delete and remove them');
	await expect(page.getByText('That password is not right.')).toBeVisible();
	await waitForHydration(page);
	expect(await unsaved(page, account)).toBe(1);
	// Nor on a later load: the server ended no session.
	await gotoReady(page, '/account/security');
	expect(await unsaved(page, account)).toBe(1);

	await page.locator('#delete-password').fill('e2e-password');
	await page.getByRole('button', { name: 'Delete my account' }).click();
	await confirmPrompt(page, 'Delete my account');
	await expect(page.getByRole('alertdialog')).toContainText('1 note: changes only on this device');
	const deleted = page.waitForResponse(
		(r) => r.request().method() === 'POST' && r.url().includes('/deleteAccount')
	);
	await confirmPrompt(page, 'Delete and remove them');
	// As signing out does: the browser drops pages it cached with the account's text.
	expect((await (await deleted).allHeaders())['clear-site-data']).toBe('"cache"');

	await expect(page).toHaveURL('/login');
	await waitForHydration(page);
	await expect.poll(() => unsaved(page, account)).toBe(0);
});

test('signing out wipes what another tab kept for the account after it', async ({ page }) => {
	const { account, noteId } = await leavingAccount(page);
	// Another account's stories, signed in here before without signing out:
	// a page load signed in to this one removes them.
	const theirRows = (row?: object) =>
		page.evaluate(
			(row) =>
				new Promise<number>((resolve, reject) => {
					const open = indexedDB.open('codex-local');
					open.onsuccess = () => {
						const tx = open.result.transaction('rows', 'readwrite');
						const store = tx.objectStore('rows');
						if (row) store.put(row);
						const all = store.count(IDBKeyRange.bound(['someone-else'], ['someone-else', []]));
						tx.oncomplete = () => (open.result.close(), resolve(all.result));
						tx.onerror = () => reject(tx.error);
					};
				}),
			row
		);
	const story = { kind: 'stories', id: 'theirs', storyId: 'theirs', value: { title: 'Theirs' } };
	expect(await theirRows({ account: 'someone-else', ...story })).toBe(1);
	await gotoReady(page, '/');
	await expect.poll(() => theirRows()).toBe(0);

	const other = await page.context().newPage();
	await gotoReady(other, '/');
	await gotoReady(page, '/account');
	await page.getByRole('button', { name: 'Sign out', exact: true }).click();
	await expect(page).toHaveURL('/login');
	await waitForHydration(page);
	// The other tab, still showing the account, writes a copy after the wipe.
	await typeOffline(other, account, noteId);
	expect(await unsaved(other, account)).toBe(1);
	// The next page load anywhere removes it.
	await gotoReady(other, '/login');
	await expect.poll(() => unsaved(other, account)).toBe(0);
});

test('a sign-out that skipped its check after a refused deletion removes nothing unasked', async ({
	page
}) => {
	const { account, noteId } = await leavingAccount(page);
	await gotoReady(page, '/account/security');
	await page.locator('#delete-password').fill('not the password');
	await page.getByRole('button', { name: 'Delete my account' }).click();
	await confirmPrompt(page, 'Delete my account');
	await expect(page.getByText('That password is not right.')).toBeVisible();
	await waitForHydration(page);
	// Typed after the refusal, then signed out without the sign-out check (as
	// a click before the page is ready would): nothing was asked, so it stays.
	await typeOffline(page, account, noteId);
	await gotoReady(page, '/account');
	await page.evaluate(() =>
		HTMLFormElement.prototype.submit.call(document.querySelector('form[action="/logout"]')!)
	);
	await expect(page).toHaveURL('/login');
	await waitForHydration(page);
	expect(await unsaved(page, account)).toBe(1);
});

test('a sign-out from a page of an account replaced in this browser removes nothing', async ({
	page,
	context
}) => {
	const { account, noteId } = await leavingAccount(page);
	await gotoReady(page, '/account');
	await typeOffline(page, account, noteId);
	// Another account signs in in another tab; this one still shows the first.
	await context.clearCookies();
	const other = await context.newPage();
	await leavingAccount(other);
	await page.getByRole('button', { name: 'Sign out', exact: true }).click();
	await expect(page.getByRole('alertdialog')).toContainText('Another account is signed in');
	await confirmPrompt(page, 'OK');
	expect(await unsaved(page, account)).toBe(1);
	// The other account is still signed in.
	await gotoReady(other, '/account');
	await expect(other).toHaveURL('/account');
});

test('a sign-out the server refuses says why, and removes nothing', async ({ page }) => {
	const { account, noteId } = await leavingAccount(page);
	await gotoReady(page, '/account');
	await typeOffline(page, account, noteId);
	// A form naming a session that is not this browser's (a page of an earlier
	// sign-in), sent past the check as a stale tab's could be.
	await page.evaluate(() => {
		const form = document.querySelector<HTMLFormElement>('form[action="/logout"]')!;
		form.querySelector<HTMLInputElement>('input[name="agreed-session"]')!.value =
			crypto.randomUUID();
		HTMLFormElement.prototype.submit.call(form);
	});
	await expect(page).toHaveURL('/logout/refused');
	await expect(page.getByRole('heading', { name: 'Nothing was changed' })).toBeVisible();
	await expect(page.getByText('This page was from an earlier sign-in')).toBeVisible();
	expect(await unsaved(page, account)).toBe(1);
	await gotoReady(page, '/account');
	await expect(page).toHaveURL('/account');
});

// #2703: an account deleted on another device leaves its unsent words here,
// for a sign-in that never comes. The sign-in page offers them for download or
// discards them, showing only how many there are.
test('the sign-in page offers unsent writing from an earlier sign-in', async ({ page }) => {
	const account = crypto.randomUUID();
	await gotoReady(page, '/login');
	await typeOffline(page, account, crypto.randomUUID());
	await gotoReady(page, '/login');
	const notice = page.getByRole('region', { name: 'Unsent writing in this browser' });
	await expect(notice).toContainText('1 note');
	await expect(notice).not.toContainText('Ask about the ferry.');

	const downloading = page.waitForEvent('download');
	await notice.getByRole('button', { name: 'Download' }).click();
	const file = await (await downloading).createReadStream();
	let text = '';
	for await (const chunk of file) text += chunk;
	expect(text).toContain('## Note “Ferry”');
	expect(text).toContain('Ask about the ferry.');

	await notice.getByRole('button', { name: 'Discard' }).click();
	await confirmPrompt(page, 'Discard writing');
	await expect(page.getByText('The unsent writing was removed from this browser.')).toBeVisible();
	await expect(notice).toBeHidden();
	expect(await unsaved(page, account)).toBe(0);
});
