import { expect, test, type Page } from '@playwright/test';
import { confirmPrompt } from './confirm';
import { gotoReady } from './navigate';
import { seedStory, seedUniverse } from './library';
import { withDb } from './database';

// Every story is kept on the device (#2053): with no connection the library
// and a story open from that copy, the writer edits and adds scenes, and on
// reconnect everything lands (#2054), or is kept as a conflict copy.

test.use({ serviceWorkers: 'allow' });

async function seed(title: string, body: string) {
	const universe = await seedUniverse(`Offline ${Date.now()}`);
	const story = await seedStory(universe.id, title, { scene: true });
	await withDb((pool) =>
		pool.query(`update scenes set body_md = $2, title = 'Opening' where id = $1`, [
			story.sceneId,
			body
		])
	);
	return story;
}

// Online, until the worker controls the page and the copy holds the story.
async function keptOnDevice(page: Page, title: string) {
	await gotoReady(page, '/');
	await page.evaluate(async () => {
		await navigator.serviceWorker.ready;
		if (!navigator.serviceWorker.controller) {
			await new Promise((resolve) =>
				navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })
			);
		}
	});
	await expect
		.poll(
			() =>
				page.evaluate(async (title) => {
					const shell = await (await caches.open('codex-app-shell')).match('/offline-app');
					const titles = await new Promise<string[]>((resolve) => {
						const open = indexedDB.open('codex-local');
						open.onsuccess = () => {
							const db = open.result;
							if (!db.objectStoreNames.contains('rows')) return (db.close(), resolve([]));
							const all = db.transaction('rows').objectStore('rows').getAll();
							all.onsuccess = () => {
								db.close();
								resolve(all.result.map((row) => String(row.value.title)));
							};
						};
					});
					return Boolean(shell) && titles.includes(title);
				}, title),
			{ timeout: 20_000 }
		)
		.toBe(true);
}

const sceneText = (sceneId: string) =>
	withDb(async (pool) => {
		const { rows } = await pool.query<{ body_md: string }>(
			`select body_md from scenes where id = $1`,
			[sceneId]
		);
		return rows[0]?.body_md ?? null;
	});

test('a story never opened opens offline, takes edits and a new scene, and lands', async ({
	page,
	context
}) => {
	test.slow();
	const title = `Kept ${crypto.randomUUID().slice(0, 8)}`;
	const story = await seed(title, 'Written online.');
	await keptOnDevice(page, title);

	await context.setOffline(true);
	await page.goto('/');
	await page.getByRole('link', { name: title }).click();
	await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	await expect(editor).toContainText('Written online.');
	await editor.click();
	await page.keyboard.press('End');
	await page.keyboard.type(' Written offline.');
	await expect(page.locator('.saved')).toHaveText(/Offline, kept on this device/);

	// Neither the new scene nor the hand-over, both leaving unsent text that is
	// on the device, gives a "Leave site?" prompt.
	const dialogs: string[] = [];
	page.on('dialog', (dialog) => {
		dialogs.push(dialog.type());
		void dialog.dismiss();
	});
	await page.getByRole('button', { name: /^New scene in / }).click();
	await expect(page).toHaveURL(/scene=/);
	const newScene = new URL(page.url()).searchParams.get('scene')!;
	expect(newScene).not.toBe(story.sceneId);
	await page.getByRole('textbox', { name: 'Scene text' }).click();
	await page.keyboard.type('A scene made offline.');
	await expect(page.locator('.saved')).toHaveText(/Offline, kept on this device/);

	await context.setOffline(false);
	// The story page itself opens, and sends what waits; the new scene shows.
	// shortcut: it opens on another scene, as the new one is made only once the
	// page's outbox is sent; open the new scene there if writers miss it.
	await expect(page).toHaveURL(/\/stories\/[^?]+\?scene=/);
	await expect.poll(() => sceneText(story.sceneId!)).toBe('Written online. Written offline.');
	await expect.poll(() => sceneText(newScene)).toBe('A scene made offline.');
	await expect(page.locator('.scene-name', { hasText: 'Untitled scene' })).toBeVisible();
	expect(dialogs).toEqual([]);
});

test('leaving a scene the device could not keep asks first', async ({ page, context }) => {
	test.slow();
	const title = `Full ${crypto.randomUUID().slice(0, 8)}`;
	await seed(title, 'Base.');
	await keptOnDevice(page, title);

	await context.setOffline(true);
	await page.goto('/');
	await page.getByRole('link', { name: title }).click();
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	await expect(editor).toContainText('Base.');
	// Storage full: reads work, writes do not.
	await page.evaluate(() => {
		IDBObjectStore.prototype.put = () => {
			throw new DOMException('full', 'QuotaExceededError');
		};
	});
	await editor.click();
	await page.keyboard.press('End');
	await page.keyboard.type(' Mine.');
	const library = page.getByRole('link', { name: 'Library', exact: true });
	await library.click();
	await confirmPrompt(page, 'Cancel');
	await expect(editor).toContainText('Base. Mine.');
	await library.click();
	await confirmPrompt(page, 'Leave without them');
	await expect(editor).toHaveCount(0);
});

test('a scene changed elsewhere while offline keeps both versions', async ({ page, context }) => {
	test.slow();
	const title = `Both ${crypto.randomUUID().slice(0, 8)}`;
	const story = await seed(title, 'Base.');
	await keptOnDevice(page, title);

	await context.setOffline(true);
	await page.goto('/');
	await page.getByRole('link', { name: title }).click();
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	await expect(editor).toContainText('Base.');
	await editor.click();
	await page.keyboard.press('End');
	await page.keyboard.type(' Mine.');
	await expect(page.locator('.saved')).toHaveText(/Offline, kept on this device/);
	// Leave the scene, so the outbox sends its text.
	await page.getByRole('link', { name: 'Library', exact: true }).click();
	await expect(page.locator('.saved')).toHaveText(/Offline, 1 scene waiting/);

	await withDb((pool) =>
		pool.query(`update scenes set body_md = 'Theirs.' where id = $1`, [story.sceneId])
	);
	await context.setOffline(false);
	await expect(page.locator('.saved')).toHaveText(/Changed elsewhere \(1\)/);
	expect(await sceneText(story.sceneId!)).toBe('Theirs.');
	const kept = await withDb(async (pool) => {
		const { rows } = await pool.query<{ body_md: string }>(
			`select body_md from refused_edits where entity_type = 'scene' and entity_id = $1`,
			[story.sceneId]
		);
		return rows.map((row) => row.body_md);
	});
	expect(kept).toContain('Base. Mine.');
});

test('a scene trashed elsewhere comes back with text left when the session ended', async ({
	page,
	context
}) => {
	test.slow();
	const title = `Ended ${crypto.randomUUID().slice(0, 8)}`;
	const story = await seed(title, 'Base.');
	await keptOnDevice(page, title);

	await context.setOffline(true);
	await page.goto('/');
	await page.getByRole('link', { name: title }).click();
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	await expect(editor).toContainText('Base.');
	await editor.click();
	await page.keyboard.press('End');
	await page.keyboard.type(' Mine.');
	await expect(page.locator('.saved')).toHaveText(/Offline, kept on this device/);
	await page.getByRole('link', { name: 'Library', exact: true }).click();
	await expect(page.locator('.saved')).toHaveText(/Offline, 1 scene waiting/);

	// The session ends without the sign-out form: the stories leave the device.
	const cookies = await context.cookies();
	await context.clearCookies();
	await context.setOffline(false);
	// Back online, the page may move to the sign-in page itself.
	await expect(async () => {
		await page.goto('/login');
	}).toPass();
	await expect(page.getByRole('button', { name: /sign in/i }).first()).toBeVisible();
	await withDb((pool) =>
		pool.query(`update scenes set deleted_at = now() where id = $1`, [story.sceneId])
	);
	// Signed in again, the text brings its scene back.
	await context.addCookies(cookies);
	await gotoReady(page, '/');
	await expect.poll(() => sceneText(story.sceneId!)).toBe('Base. Mine.');
	const trashed = await withDb(async (pool) => {
		const { rows } = await pool.query<{ deleted_at: Date | null }>(
			`select deleted_at from scenes where id = $1`,
			[story.sceneId]
		);
		return rows[0].deleted_at;
	});
	expect(trashed).toBeNull();
	await expect(page.locator('.saved')).toHaveText(/Changed elsewhere \(1\)/);
});

test('changes to a note deleted elsewhere are kept as a notice', async ({ page }) => {
	const title = `Noted ${crypto.randomUUID().slice(0, 8)}`;
	const story = await seed(title, 'Base.');
	const { account, noteId } = await withDb(async (pool) => {
		const { rows } = await pool.query<{ account: string; note_id: string }>(
			`insert into notes (owner_id, story_id, title, body_md)
				select owner_id, story_id, 'Ferry', 'Ask.' from scenes join stories on stories.id = scenes.story_id where scenes.id = $1
				returning owner_id as account, id as note_id`,
			[story.sceneId]
		);
		return { account: rows[0].account, noteId: rows[0].note_id };
	});
	await keptOnDevice(page, title);
	// Words typed into the note on this device, not yet saved.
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
	await withDb((pool) => pool.query(`delete from notes where id = $1`, [noteId]));

	await gotoReady(page, '/');
	await page.getByRole('button', { name: /Changed elsewhere \(1\)/ }).click();
	await expect(page.getByText('“Ferry” was deleted elsewhere')).toBeVisible();
	await expect(page.getByRole('textbox', { name: 'Your words, kept on this device' })).toHaveValue(
		'Ferry\n\nAsk about the ferry.'
	);
});

test('changes to an entry opened in a story deleted for good are kept as a notice', async ({
	page
}) => {
	const title = `Gone ${crypto.randomUUID().slice(0, 8)}`;
	const story = await seed(title, 'Base.');
	const { account, storyId } = await withDb(async (pool) => {
		const { rows } = await pool.query<{ account: string; story_id: string }>(
			`select owner_id as account, story_id from scenes join stories on stories.id = scenes.story_id where scenes.id = $1`,
			[story.sceneId]
		);
		return { account: rows[0].account, storyId: rows[0].story_id };
	});
	await keptOnDevice(page, title);
	// Words typed into an entry opened in that story, not yet saved.
	await page.evaluate(
		({ account, storyId }) =>
			new Promise<void>((resolve, reject) => {
				const open = indexedDB.open('codex-local');
				open.onsuccess = () => {
					const tx = open.result.transaction('unsaved', 'readwrite');
					tx.objectStore('unsaved').put({
						account,
						target: `characters:${crypto.randomUUID()}:${storyId}`,
						source: 'e2e',
						savedAt: Date.now(),
						data: { name: 'Mara', bodyMd: 'Hates boats.' },
						baseHashes: [],
						order: { source: 'e2e', seq: 1 }
					});
					tx.oncomplete = () => (open.result.close(), resolve());
					tx.onerror = () => reject(tx.error);
				};
			}),
		{ account, storyId }
	);
	await withDb(async (pool) => {
		for (const table of ['scenes', 'chapters'])
			await pool.query(`delete from ${table} where story_id = $1`, [storyId]);
		await pool.query(`delete from stories where id = $1`, [storyId]);
	});

	await gotoReady(page, '/');
	await page.getByRole('button', { name: /Changed elsewhere \(1\)/ }).click();
	await expect(page.getByText('“Mara” was deleted elsewhere')).toBeVisible();
	await expect(page.getByRole('textbox', { name: 'Your words, kept on this device' })).toHaveValue(
		'Mara\n\nHates boats.'
	);
});

test('a reply half written keeps the page open on reconnect, then lands', async ({
	page,
	context
}) => {
	test.slow();
	const title = `Reply ${crypto.randomUUID().slice(0, 8)}`;
	const story = await seed(title, 'Noted.');
	await withDb(async (pool) => {
		const {
			rows: [thread]
		} = await pool.query<{ id: string }>(
			`insert into review_threads (story_id, scene_id)
			 select story_id, id from scenes where id = $1 returning id`,
			[story.sceneId]
		);
		await pool.query(
			`insert into review_comments (thread_id, assistant, body_md) values ($1, true, 'Look here.')`,
			[thread.id]
		);
	});
	await keptOnDevice(page, title);

	await context.setOffline(true);
	await page.goto('/');
	await page.getByRole('link', { name: title }).click();
	await page.getByRole('button', { name: /^New scene in / }).click();
	await expect(page.getByRole('link', { name: 'Untitled scene' })).toBeVisible();
	// The chapter is renamed in place, and focus goes back to its button.
	await page.getByRole('button', { name: 'Rename Chapter 1' }).click();
	await page.getByLabel('Name of Chapter 1').fill('Arrival');
	await page.keyboard.press('Enter');
	await expect(page.getByRole('heading', { level: 2, name: 'Arrival' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Rename Arrival' })).toBeFocused();
	await page.getByRole('link', { name: 'Opening' }).click();
	await page.getByRole('link', { name: 'Review' }).click();
	await expect(page.getByText('Look here.')).toBeVisible();
	await page.getByLabel('Reply').fill('Half a thought');
	// A device whose storage is full keeps the reply in the box and says so.
	await page.evaluate(() => {
		const proto = IDBObjectStore.prototype as unknown as Record<string, unknown>;
		proto.realPut = proto.put;
		proto.realAdd = proto.add;
		proto.put = proto.add = () => {
			throw new DOMException('Full', 'QuotaExceededError');
		};
	});
	await page.getByRole('button', { name: 'Reply', exact: true }).click();
	await expect(page.getByText(/Your reply could not be kept on this device/)).toBeVisible();
	expect(await page.getByLabel('Reply').inputValue()).toBe('Half a thought');
	await page.evaluate(() => {
		const proto = IDBObjectStore.prototype as unknown as Record<string, unknown>;
		proto.put = proto.realPut;
		proto.add = proto.realAdd;
	});

	await context.setOffline(false);
	await expect(
		page.getByText('Post or clear your reply, or save the chapter name, then open the story.')
	).toBeVisible();
	await expect(page).toHaveURL(/\/offline-app/);
	await expect(page.getByRole('link', { name: 'Untitled scene' })).toBeVisible();
	expect(await page.getByLabel('Reply').inputValue()).toBe('Half a thought');

	// Pressed twice in a row, it is still one reply.
	await page.getByRole('button', { name: 'Reply', exact: true }).dblclick();
	await expect(page).toHaveURL(/\/stories\//);
	const replies = () =>
		withDb(async (pool) => {
			const { rows } = await pool.query<{ body_md: string }>(
				`select c.body_md from review_comments c join review_threads t on t.id = c.thread_id
				 where t.scene_id = $1`,
				[story.sceneId]
			);
			return rows.map((row) => row.body_md);
		});
	await expect.poll(replies).toContain('Half a thought');
	expect((await replies()).filter((body) => body === 'Half a thought')).toHaveLength(1);
	const chapters = () =>
		withDb(async (pool) => {
			const { rows } = await pool.query<{ title: string | null }>(
				`select c.title from chapters c join scenes s on s.chapter_id = c.id where s.id = $1`,
				[story.sceneId]
			);
			return rows.map((row) => row.title);
		});
	await expect.poll(chapters).toEqual(['Arrival']);
});
