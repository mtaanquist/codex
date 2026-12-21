import { expect, test, type Page } from '@playwright/test';
import { gotoReady, waitForHydration } from './navigate';
import { withDb } from './database';
import { confirmPrompt } from './confirm';

// A deleted account's data leaves the device: the sign-in page the deletion
// lands on, in the tab that asked for it, wipes what the account kept there.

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

test('deleting the account wipes its data from this device', async ({ page }) => {
	const email = `leaving-${crypto.randomUUID().slice(0, 8)}@example.com`;
	// The account, and a note of its own: a copy of a note the server does not
	// hold would become a "deleted elsewhere" notice once the first sync ends.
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
	await gotoReady(page, '/account/security');
	// A note's words typed on this device, not yet saved.
	await page.evaluate(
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
	expect(await unsaved(page, account)).toBe(1);

	await page.locator('#delete-password').fill('e2e-password');
	await page.getByRole('button', { name: 'Delete my account' }).click();
	await confirmPrompt(page, 'Delete my account');
	await expect(page.getByRole('alertdialog')).toContainText('1 note: changes only on this device');
	await confirmPrompt(page, 'Delete and remove them');

	await expect(page).toHaveURL('/login');
	await waitForHydration(page);
	await expect.poll(() => unsaved(page, account)).toBe(0);
});
