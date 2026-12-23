import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { confirmPrompt } from './confirm';
import { e2eDatabaseUrl } from './database';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';

// Runs as the account with the Assistant switched on.
test.use({ storageState: 'e2e/.auth/assistant.json' });

// A writer with two earlier chats in a universe opens the newest, switches to
// the other from the chat list (searching it), starts a new chat, and deletes
// one. The chats are seeded straight into the database; no reply is needed.
test('the Assistant keeps several chats and switches between them', async ({ page }) => {
	await gotoReady(page, '/');

	const name = `Chats ${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(name);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${name} - settings`);

	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	let universeId: string;
	try {
		const { rows } = await pool.query<{ id: string; owner_id: string }>(
			'select id, owner_id from universes where name = $1',
			[name]
		);
		universeId = rows[0].id;
		const seed = async (title: string, at: string, turns: [string, string][]) => {
			const chat = await pool.query<{ id: string }>(
				`insert into assistant_chats (universe_id, user_id, title, created_at, updated_at)
				 values ($1, $2, $3, $4, $4) returning id`,
				[universeId, rows[0].owner_id, title, at]
			);
			for (const [role, content] of turns) {
				await pool.query(
					`insert into assistant_chat_messages (chat_id, universe_id, user_id, role, content, created_at)
					 values ($1, $2, $3, $4, $5, $6)`,
					[chat.rows[0].id, universeId, rows[0].owner_id, role, content, at]
				);
			}
		};
		await seed('About the harbour', '2026-11-01T10:00:00Z', [
			['user', 'About the harbour'],
			['assistant', 'The harbour freezes in winter.']
		]);
		await seed('Who is Marra?', '2026-11-02T10:00:00Z', [
			['user', 'Who is Marra?'],
			['assistant', 'Marra is a ferrywoman.']
		]);
	} finally {
		await pool.end();
	}

	await gotoReady(page, `/universes/${universeId}/insights`);
	const panel = page.locator('.assistant');
	const picker = panel.locator('.chat-title');
	// The most recent chat opens.
	await expect(picker).toHaveText('Who is Marra?');
	await expect(panel.locator('.chat-scroll')).toContainText('Marra is a ferrywoman.');

	// The list shows both, newest first; a search narrows it.
	await panel.getByRole('button', { name: 'Chat history' }).click();
	const list = page.getByRole('dialog', { name: 'Your chats' });
	await expect(list.locator('.chat-row-title')).toHaveText(['Who is Marra?', 'About the harbour']);
	// Arrow keys move between the search box and the rows.
	const search = list.getByLabel('Search chats');
	await search.focus();
	await page.keyboard.press('ArrowDown');
	await expect(list.locator('.chat-row').first()).toBeFocused();
	await page.keyboard.press('ArrowDown');
	await expect(list.locator('.chat-row').nth(1)).toBeFocused();
	await page.keyboard.press('Home');
	await expect(list.locator('.chat-row').first()).toBeFocused();
	await page.keyboard.press('ArrowUp');
	await expect(search).toBeFocused();
	await search.fill('harb');
	await expect(list.locator('.chat-row-title')).toHaveText(['About the harbour']);
	await list.locator('.chat-row').click();
	await expect(picker).toHaveText('About the harbour');
	await expect(panel.locator('.chat-scroll')).toContainText('The harbour freezes in winter.');
	await expect(panel.locator('.chat-scroll')).not.toContainText('ferrywoman');

	// A new chat starts empty and the earlier ones stay listed.
	await panel.getByRole('button', { name: 'New chat' }).click();
	await expect(picker).toHaveText('New chat');
	await expect(panel.locator('.chat-scroll')).not.toContainText('harbour freezes');

	// Deleting a chat removes it from the list, and it stays gone on a reload.
	await panel.getByRole('button', { name: 'Chat history' }).click();
	await list.locator('.chat-row', { hasText: 'About the harbour' }).click();
	await panel.getByRole('button', { name: 'Chat commands' }).click();
	await panel.getByRole('option', { name: /Delete chat/ }).click();
	await confirmPrompt(page, 'Delete chat');
	await expect(picker).toHaveText('New chat');
	await page.reload();
	await expect(picker).toHaveText('Who is Marra?');
	await panel.getByRole('button', { name: 'Chat history' }).click();
	await expect(list.locator('.chat-row-title')).toHaveText(['Who is Marra?']);
});

// Switching to another story of the universe from the outline keeps the page
// mounted; the Assistant panel must follow to the new story's chats rather
// than keep the old ones.
test('the Assistant panel follows a switch to another story', async ({ page }) => {
	await gotoReady(page, '/');

	const name = `Switch ${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(name);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${name} - settings`);
	for (const title of ['Ashfall', 'Birchwood']) {
		await gotoReady(page, '/');
		await startStoryInUniverse(page, name);
		await page.getByLabel('New story').fill(title);
		await page.getByRole('button', { name: 'Create story' }).click();
		await expect(page.locator('.story-title')).toHaveText(title);
	}

	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	try {
		const { rows } = await pool.query<{ id: string; owner_id: string }>(
			`select s.id, s.owner_id from stories s join universes u on u.id = s.universe_id
			 where u.name = $1 and s.title = 'Ashfall'`,
			[name]
		);
		const chat = await pool.query<{ id: string }>(
			`insert into assistant_chats (story_id, user_id, title) values ($1, $2, 'Ash questions')
			 returning id`,
			[rows[0].id, rows[0].owner_id]
		);
		for (const [role, content] of [
			['user', 'Ash questions'],
			['assistant', 'The ash falls for a week.']
		]) {
			await pool.query(
				`insert into assistant_chat_messages (chat_id, story_id, user_id, role, content)
				 values ($1, $2, $3, $4, $5)`,
				[chat.rows[0].id, rows[0].id, rows[0].owner_id, role, content]
			);
		}
	} finally {
		await pool.end();
	}

	await page.locator('.story-switch').click();
	await page.locator('.story-menu button', { hasText: 'Ashfall' }).click();
	await expect(page.locator('.story-title')).toHaveText('Ashfall');
	const tab = page.locator('.right-head .seg-btn', { hasText: 'Assistant' });
	const panel = page.locator('.assistant');
	const picker = panel.locator('.chat-title');
	await expect(async () => {
		await tab.click();
		await expect(picker).toHaveText('Ash questions', { timeout: 2000 });
	}).toPass();
	await expect(panel.locator('.chat-scroll')).toContainText('The ash falls for a week.');

	await page.locator('.story-switch').click();
	await page.locator('.story-menu button', { hasText: 'Birchwood' }).click();
	await expect(page.locator('.story-title')).toHaveText('Birchwood');
	await expect(picker).toHaveText('New chat');
	await expect(panel.locator('.chat-scroll')).not.toContainText('ash falls');
	await panel.getByRole('button', { name: 'Chat history' }).click();
	await expect(
		page.getByRole('dialog', { name: 'Your chats' }).locator('.chat-row-title')
	).toHaveCount(0);
});

// Starts a story in a fresh universe and opens the Assistant tab on a new
// chat.
async function freshStoryPanel(page: Page, label: string, storyTitle = 'Cinders') {
	await gotoReady(page, '/');

	const name = `${label} ${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(name);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${name} - settings`);
	await gotoReady(page, '/');
	await startStoryInUniverse(page, name);
	await page.getByLabel('New story').fill(storyTitle);
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page.locator('.story-title')).toHaveText(storyTitle);

	const tab = page.locator('.right-head .seg-btn', { hasText: 'Assistant' });
	const panel = page.locator('.assistant');
	const picker = panel.locator('.chat-title');
	await expect(async () => {
		await tab.click();
		await expect(picker).toHaveText('New chat', { timeout: 2000 });
	}).toPass();

	return { panel, picker };
}

// A recap that fails in a new chat stores nothing, and the server drops the
// chat it made for it; the panel must not hold on to that chat, or the next
// question would be sent to a chat that is gone.
test('a failed catch-up in a new chat leaves the next question in a new chat', async ({ page }) => {
	const { panel, picker } = await freshStoryPanel(page, 'Recap');

	// The endpoint fails mid-recap; the server has already dropped the chat.
	let recapChatId: string | undefined;
	await page.route('**/api/assistant/recap', (route) => {
		recapChatId = (route.request().postDataJSON() as { newChatId?: string }).newChatId;
		return route.fulfill({
			status: 200,
			headers: {
				'content-type': 'text/event-stream',
				'x-chat-id': '00000000-0000-4000-8000-000000000001',
				'x-chat-created': '1',
				'x-chat-title': 'Catch%20me%20up'
			},
			body: `data: ${JSON.stringify({ type: 'error', message: 'The endpoint failed.' })}\n\n`
		});
	});
	await panel.getByRole('button', { name: 'Chat commands' }).click();
	await panel.getByRole('option', { name: /Catch me up/ }).click();
	await expect(panel.locator('.chat-scroll')).toContainText('The endpoint failed.');
	await expect(picker).toHaveText('New chat');

	let posted: { chatId?: string | null; newChatId?: string } | null = null;
	await page.route('**/api/assistant/chat', async (route) => {
		posted = route.request().postDataJSON();
		await route.fulfill({
			status: 200,
			headers: { 'content-type': 'text/event-stream' },
			body: `data: ${JSON.stringify({ type: 'done' })}\n\n`
		});
	});
	const composer = page.getByPlaceholder('Ask about your story', { exact: false });
	await composer.fill('Who lit the fire?');
	await composer.press('Enter');
	await expect.poll(() => posted).not.toBeNull();
	expect(posted!.chatId ?? null).toBeNull();
	// A fresh id, so the question cannot land in the chat the server is dropping.
	expect(recapChatId).toBeTruthy();
	expect(posted!.newChatId).not.toBe(recapChatId);
});

// A first question stopped before any reply reaches the panel may already be
// stored, so the next question goes to the same chat, under the first one's
// title as the server stored it.
test('a question after a stopped first send lands in the same chat', async ({ page }) => {
	const { panel, picker } = await freshStoryPanel(page, 'Stopped');

	const ids: (string | undefined)[] = [];
	await page.route('**/api/assistant/chat', async (route) => {
		const body = route.request().postDataJSON() as { newChatId?: string };
		ids.push(body.newChatId);
		if (ids.length === 1) {
			await route.abort();
			return;
		}
		await route.fulfill({
			status: 200,
			headers: {
				'content-type': 'text/event-stream',
				'x-chat-id': body.newChatId ?? '',
				'x-chat-created': '0',
				'x-chat-title': encodeURIComponent('Who lit the fire?')
			},
			body:
				`data: ${JSON.stringify({ type: 'token', text: 'Nobody knows.' })}\n\n` +
				`data: ${JSON.stringify({ type: 'done' })}\n\n`
		});
	});
	const composer = page.getByPlaceholder('Ask about your story', { exact: false });
	await composer.fill('Who lit the fire?');
	await composer.press('Enter');
	await expect.poll(() => ids.length).toBe(1);
	await expect(panel.locator('.chat-scroll')).toContainText('may not have been sent');
	await composer.fill('And why?');
	await composer.press('Enter');
	await expect(panel.locator('.chat-scroll')).toContainText('Nobody knows.');
	expect(ids[1]).toBe(ids[0]);
	await expect(picker).toHaveText('Who lit the fire?');
});

// The model chip picks a model for this chat only: it rides with the chat's
// messages, and a new chat starts on the default again.
test('the model chip sets the model for one chat', async ({ page }) => {
	const { panel } = await freshStoryPanel(page, 'Model');
	await page.route('**/api/assistant/models*', (route) =>
		route.fulfill({ json: { models: ['big-model', 'small-model'], complete: true } })
	);
	const settings: unknown[] = [];
	await page.route('**/api/assistant/chat', async (route) => {
		settings.push((route.request().postDataJSON() as { settings?: unknown }).settings);
		await route.fulfill({
			status: 200,
			headers: { 'content-type': 'text/event-stream' },
			body: `data: ${JSON.stringify({ type: 'done' })}\n\n`
		});
	});

	const chip = panel.getByRole('button', { name: /Model for this chat/ });
	const menu = page.getByRole('menu', { name: 'Model for this chat' });
	// The chip toggles its menu.
	await chip.click();
	await expect(menu).toBeVisible();
	await chip.click();
	await expect(menu).toHaveCount(0);
	await chip.click();
	await expect(menu.getByRole('menuitemradio', { name: /Default/ })).toHaveAttribute(
		'aria-checked',
		'true'
	);
	await menu.getByRole('menuitemradio', { name: 'small-model' }).click();
	await expect(menu).toHaveCount(0);
	await expect(chip).toContainText('small-model');

	const composer = page.getByPlaceholder('Ask about your story', { exact: false });
	await composer.fill('Who lit the fire?');
	await composer.press('Enter');
	await expect.poll(() => settings.length).toBe(1);
	expect(settings[0]).toEqual({ model: 'small-model' });

	await panel.getByRole('button', { name: 'New chat' }).click();
	await expect(chip).not.toContainText('small-model');
});

// Context from the + button: a story opens its own options, the pick shows as
// a chip, goes with the next message only, and stays on that message.
test('context added from the picker goes with the next message', async ({ page }) => {
	const title = `Ember ${Date.now()}`;
	const { panel } = await freshStoryPanel(page, 'Context', title);
	const posted: { attachments?: unknown }[][] = [];
	await page.route('**/api/assistant/chat', async (route) => {
		const body = route.request().postDataJSON() as { messages: { attachments?: unknown }[] };
		posted.push(body.messages);
		const first = posted.length === 1;
		const attachments = body.messages.at(-1)?.attachments as { id: string }[] | undefined;
		await route.fulfill({
			status: 200,
			headers: {
				'content-type': 'text/event-stream',
				// The whole book was sent, cut to fit.
				...(first && attachments
					? {
							// Renamed since it was picked; the chip follows.
							'x-chat-attachments': `story:${attachments[0].id}:book!=${encodeURIComponent(`${title}, retitled`)}`
						}
					: {})
			},
			body:
				`data: ${JSON.stringify({ type: 'token', text: 'Read it.' })}\n\n` +
				`data: ${JSON.stringify({ type: 'done' })}\n\n`
		});
	});

	await panel.getByRole('button', { name: 'Add context' }).click();
	const search = page.getByLabel('Search for context to add');
	await expect(search).toBeFocused();
	await search.fill(title);
	await expect(page.getByRole('option', { name: new RegExp(title) })).toBeVisible();
	await page.keyboard.press('Enter');
	await expect(page.getByRole('option', { name: /Outline and summaries/ })).toBeVisible();
	await page.getByRole('option', { name: /Whole book/ }).click();
	const chip = panel.locator('.composer .context-chip');
	await expect(chip).toHaveText(new RegExp(`${title} \\(whole book\\)`));

	const composer = page.getByPlaceholder('Ask about your story', { exact: false });
	await composer.fill('What is this book about?');
	await composer.press('Enter');
	await expect(panel.locator('.msg.user .msg-attachment')).toHaveText(
		`${title}, retitled (whole book) (shortened)`
	);
	await expect(chip).toHaveCount(0);
	expect(posted[0].at(-1)?.attachments).toEqual([
		expect.objectContaining({ kind: 'story', depth: 'book', label: title })
	]);

	await composer.fill('And the ending?');
	await composer.press('Enter');
	await expect.poll(() => posted.length).toBe(2);
	expect(posted[1].at(-1)?.attachments).toBeUndefined();
});

// A line that only looks like a command stays in the chat box, a space in
// front sends it as a message, and a new typed filter highlights its first match.
test('a message starting with a slash is not lost, and the typed menu follows the filter', async ({
	page
}) => {
	const { panel } = await freshStoryPanel(page, 'Slash');
	const composer = page.getByPlaceholder('Ask about your story', { exact: false });

	await composer.fill('/r/fantasy says this trope is overdone');
	await composer.press('Enter');
	await expect(panel.locator('.msg.assistant-msg').last()).toContainText(
		'I do not know the command "/r/fantasy"'
	);
	await expect(composer).toHaveValue('/r/fantasy says this trope is overdone');

	// Words after a command that takes none are kept too, and it does not run.
	await composer.fill('/new idea for chapter three');
	await composer.press('Enter');
	await expect(panel.locator('.msg.assistant-msg').last()).toContainText(
		'/new takes nothing after it'
	);
	await expect(composer).toHaveValue('/new idea for chapter three');
	await expect(panel.locator('.chat-scroll')).toContainText('I do not know the command');

	// A command that needs words and has none stays to be finished.
	// (Enter on a bare "/who" picks it from the menu, which leaves "/who ".)
	await composer.fill('/who ');
	await composer.press('Enter');
	await expect(panel.locator('.msg.assistant-msg').last()).toContainText('Name who to look up');
	await expect(composer).toHaveValue('/who ');

	const posted: { content: string }[][] = [];
	await page.route('**/api/assistant/chat', (route) => {
		posted.push(route.request().postDataJSON().messages);
		return route.fulfill({ status: 429, contentType: 'application/json', body: '{}' });
	});
	await composer.fill(' /r/fantasy says this trope is overdone');
	await composer.press('Enter');
	await expect.poll(() => posted.length).toBe(1);
	expect(posted[0].at(-1)?.content).toBe('/r/fantasy says this trope is overdone');
	// Turned away, it comes back with the space that keeps it a message.
	await expect(panel.locator('.msg.assistant-msg').last()).toContainText(
		'Your message was not sent.'
	);
	await expect(composer).toHaveValue(' /r/fantasy says this trope is overdone');

	// Arrow down the full list, then narrow it: the highlight is the first match.
	await composer.fill('/');
	await composer.press('ArrowDown');
	await composer.pressSequentially('h');
	await expect(composer).toHaveValue('/h');
	await expect(composer).toHaveAttribute('aria-activedescendant', /-history$/);
});

test('the command menu and Tab keep a draft, and a refused send comes back', async ({ page }) => {
	const { panel } = await freshStoryPanel(page, 'Draft');
	const composer = page.getByPlaceholder('Ask about your story', { exact: false });

	// A command from the menu leaves the draft alone; one that takes input
	// goes in front of it.
	await composer.fill('Mira');
	await panel.getByRole('button', { name: 'Chat commands' }).click();
	await page.getByRole('option', { name: /Add context/ }).click();
	await page.keyboard.press('Escape');
	await expect(composer).toHaveValue('Mira');
	await panel.getByRole('button', { name: 'Chat commands' }).click();
	await page.getByRole('option', { name: /Character or place sheet/ }).click();
	await expect(composer).toHaveValue('/who Mira');

	// Tab completes a typed command without running it.
	await composer.fill('/mu');
	await composer.press('Tab');
	await expect(composer).toHaveValue('/mute');
	await expect(panel.getByRole('button', { name: 'Chat commands' })).toBeVisible();

	// A send the server turns away goes back in the chat box.
	await page.route('**/api/assistant/chat', (route) =>
		route.fulfill({
			status: 429,
			contentType: 'application/json',
			body: JSON.stringify({ message: 'Too many Assistant requests in a short time.' })
		})
	);
	await composer.fill('Where does it end?');
	await composer.press('Enter');
	await expect(panel.locator('.msg.assistant-msg').last()).toContainText(
		'Your message was not sent. Too many Assistant requests'
	);
	await expect(composer).toHaveValue('Where does it end?');
	await expect(panel.locator('.msg.user')).toHaveCount(0);

	// So does one the server could not store.
	await page.unroute('**/api/assistant/chat');
	await page.route('**/api/assistant/chat', (route) =>
		route.fulfill({
			status: 500,
			contentType: 'application/json',
			headers: { 'x-chat-stored': '0' },
			body: JSON.stringify({ message: 'Something went wrong before your message was stored.' })
		})
	);
	await composer.fill('What about the start?');
	await composer.press('Enter');
	await expect(panel.locator('.msg.assistant-msg').last()).toContainText(
		'Your message was not sent. Something went wrong before'
	);
	await expect(composer).toHaveValue('What about the start?');
	await expect(panel.locator('.msg.user')).toHaveCount(0);

	// So does one that never reaches the server. Its first message may have
	// started the chat, so deleting the chat asks first.
	await page.unroute('**/api/assistant/chat');
	await page.route('**/api/assistant/chat', (route) => route.abort('internetdisconnected'));
	await composer.fill('And the middle?');
	await composer.press('Enter');
	await expect(composer).toHaveValue('And the middle?');
	await expect(panel.locator('.msg.user')).toHaveCount(0);
	await expect(panel.locator('.msg.assistant-msg').last()).toContainText(
		'Your message may not have been sent.'
	);
	const deletes: string[] = [];
	await page.route('**/api/assistant/chats/*', (route) => {
		if (route.request().method() !== 'DELETE') return route.continue();
		deletes.push(route.request().url());
		return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
	});
	await composer.fill('/delete');
	await composer.press('Enter');
	await expect(page.getByRole('alertdialog')).toContainText('Delete this chat?');
	expect(deletes).toHaveLength(0);
	await confirmPrompt(page, 'Delete chat');
	await expect.poll(() => deletes.length).toBe(1);
	await expect(panel.locator('.msg.assistant-msg').last()).toContainText("I've read your codex");
	await page.unroute('**/api/assistant/chats/*');

	// A /rewrite that cannot go ahead keeps the line.
	await composer.fill('/rewrite cut the adverbs');
	await composer.press('Enter');
	await expect(panel.locator('.msg.assistant-msg').last()).toContainText('to use /rewrite');
	await expect(composer).toHaveValue('/rewrite cut the adverbs');
});

// A model that could not be saved does not stay on the chip, and a starter
// suggestion leaves a typed draft in the chat box.
test('a failed model save reverts the chip, and a suggestion keeps the draft', async ({ page }) => {
	const { panel } = await freshStoryPanel(page, 'Revert');
	const composer = page.getByPlaceholder('Ask about your story', { exact: false });

	await page.route('**/api/assistant/chat', (route) =>
		route.fulfill({
			status: 200,
			headers: {
				'content-type': 'text/event-stream',
				'x-chat-id': '00000000-0000-4000-8000-000000000001',
				'x-chat-title': 'Suggested'
			},
			body: `data: ${JSON.stringify({ type: 'done' })}\n\n`
		})
	);
	await composer.fill('My own question');
	await panel.locator('.suggest-chip').first().click();
	await expect(panel.locator('.msg.user')).toHaveCount(1);
	await expect(composer).toHaveValue('My own question');

	await page.route('**/api/assistant/models*', (route) =>
		route.fulfill({ json: { models: ['big-model', 'small-model'], complete: true } })
	);
	await page.route('**/api/assistant/chats/*', (route) =>
		route.request().method() === 'PATCH' ? route.fulfill({ status: 500 }) : route.continue()
	);
	const chip = panel.getByRole('button', { name: /Model for this chat/ });
	await chip.click();
	await page
		.getByRole('menu', { name: 'Model for this chat' })
		.getByRole('menuitemradio', { name: 'small-model' })
		.click();
	await expect(page.getByText('Could not save the model')).toBeVisible();
	await expect(chip).not.toContainText('small-model');
});

// A model picked in a new chat is saved to the chat a catch-up starts, and the
// command menu's headings and options do not share ids.
test('a catch-up keeps the model picked for a new chat', async ({ page }) => {
	const { panel } = await freshStoryPanel(page, 'Recap model');
	await page.route('**/api/assistant/models*', (route) =>
		route.fulfill({ json: { models: ['big-model', 'small-model'], complete: true } })
	);
	const recapId = '00000000-0000-4000-8000-000000000002';
	await page.route('**/api/assistant/recap', (route) =>
		route.fulfill({
			status: 200,
			headers: {
				'content-type': 'text/event-stream',
				'x-chat-id': recapId,
				'x-chat-created': '1',
				'x-chat-title': 'Catch%20me%20up'
			},
			body:
				`data: ${JSON.stringify({ type: 'token', text: 'So far...' })}\n\n` +
				`data: ${JSON.stringify({ type: 'done' })}\n\n`
		})
	);
	const patched: { url: string; body: unknown }[] = [];
	await page.route('**/api/assistant/chats/*', (route) => {
		if (route.request().method() !== 'PATCH') return route.continue();
		patched.push({ url: route.request().url(), body: route.request().postDataJSON() });
		return route.fulfill({ json: { ok: true } });
	});

	const chip = panel.getByRole('button', { name: /Model for this chat/ });
	await chip.click();
	await page
		.getByRole('menu', { name: 'Model for this chat' })
		.getByRole('menuitemradio', { name: 'small-model' })
		.click();

	await panel.getByRole('button', { name: 'Chat commands' }).click();
	const duplicates = await panel.evaluate((root) => {
		const ids = [...root.querySelectorAll('[id]')].map((el) => el.id);
		return ids.filter((id, i) => ids.indexOf(id) !== i);
	});
	expect(duplicates).toEqual([]);
	await panel.getByRole('option', { name: /Catch me up/ }).click();
	await expect(panel.locator('.chat-scroll')).toContainText('So far...');
	await expect.poll(() => patched.length).toBe(1);
	expect(patched[0].url).toContain(recapId);
	expect(patched[0].body).toEqual({
		settings: { model: 'small-model' },
		profileId: expect.any(String)
	});
	await expect(chip).toContainText('small-model');
});

// A pick refused because the Assistant profile changed in another tab (#2583):
// the chip takes the profile's usual model and says why.
test('a model pick refused for a changed profile resets the chip', async ({ page }) => {
	const { panel } = await freshStoryPanel(page, 'Profile switch');
	await page.route('**/api/assistant/models*', (route) =>
		route.fulfill({ json: { models: ['big-model', 'small-model'], complete: true } })
	);
	await page.route('**/api/assistant/recap', (route) =>
		route.fulfill({
			status: 200,
			headers: {
				'content-type': 'text/event-stream',
				'x-chat-id': '00000000-0000-4000-8000-000000000003',
				'x-chat-created': '1',
				'x-chat-title': 'Catch%20me%20up'
			},
			body:
				`data: ${JSON.stringify({ type: 'token', text: 'So far...' })}\n\n` +
				`data: ${JSON.stringify({ type: 'done' })}\n\n`
		})
	);
	const message = 'The Assistant profile was changed in another window.';
	await page.route('**/api/assistant/chats/*', (route) =>
		route.request().method() === 'PATCH'
			? route.fulfill({
					status: 409,
					json: {
						message,
						profileId: null,
						model: { model: 'other-default', effort: null, claude: false }
					}
				})
			: route.continue()
	);

	const chip = panel.getByRole('button', { name: /Model for this chat/ });
	await chip.click();
	await page
		.getByRole('menu', { name: 'Model for this chat' })
		.getByRole('menuitemradio', { name: 'small-model' })
		.click();
	await panel.getByRole('button', { name: 'Chat commands' }).click();
	await panel.getByRole('option', { name: /Catch me up/ }).click();
	await expect(panel.locator('.chat-scroll')).toContainText('So far...');
	await expect(chip).toContainText('other-default');
	await expect(page.getByText(message)).toBeVisible();
});

// A new chat's first send refused because its model pick was for another
// Assistant profile (#2583): the message goes back in the chat box with its
// passage and context, and the chip takes the profile in use.
test('a first send refused for a changed profile comes back with its passage and context', async ({
	page
}) => {
	const title = `Gatehouse ${Date.now()}`;
	const { panel } = await freshStoryPanel(page, 'Profile send', title);
	await page.route('**/api/assistant/models*', (route) =>
		route.fulfill({
			json: { models: ['big-model', 'small-model'], complete: true, profileId: null }
		})
	);
	const posted: { settings?: unknown; profileId?: unknown }[] = [];
	const message = 'The Assistant profile was changed in another window.';
	await page.route('**/api/assistant/chat', (route) => {
		posted.push(route.request().postDataJSON());
		return route.fulfill({
			status: 409,
			headers: { 'x-chat-stored': '0' },
			json: {
				message,
				profileId: null,
				model: { model: 'other-default', effort: null, claude: false }
			}
		});
	});

	// A passage from the scene, and the whole book as context.
	await page.getByRole('button', { name: 'New chapter' }).click();
	await expect(page.locator('.chapter-name')).toHaveText('Untitled chapter');
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	await page.locator('.cm-content').click();
	await page.keyboard.type('The gate stood open.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	await page.keyboard.press('ControlOrMeta+a');
	await page.locator('.cm-content').click({ button: 'right' });
	await page.locator('.sel-menu').getByRole('menuitem', { name: 'Assistant' }).hover();
	await page
		.locator('.sel-submenu')
		.getByRole('menuitem', { name: 'Ask the Assistant about this' })
		.click();
	await panel.getByRole('button', { name: 'Add context' }).click();
	await page.getByLabel('Search for context to add').fill(title);
	await expect(page.getByRole('option', { name: new RegExp(title) })).toBeVisible();
	await page.keyboard.press('Enter');
	await page.getByRole('option', { name: /Whole book/ }).click();
	const chips = panel.locator('.composer .context-chip');
	await expect(chips).toHaveCount(2);

	const chip = panel.getByRole('button', { name: /Model for this chat/ });
	await chip.click();
	await page
		.getByRole('menu', { name: 'Model for this chat' })
		.getByRole('menuitemradio', { name: 'small-model' })
		.click();
	await expect(chip).toContainText('small-model');

	const composer = page.getByPlaceholder('Ask about your story', { exact: false });
	await composer.fill('Who left it open?');
	await composer.press('Enter');
	await expect(panel.locator('.msg.assistant-msg').last()).toContainText(
		`Your message was not sent. ${message}`
	);
	await expect(composer).toHaveValue('Who left it open?');
	await expect(chips).toHaveCount(2);
	await expect(chips.first()).toContainText('The gate stood open.');
	await expect(chips.last()).toContainText(`${title} (whole book)`);
	await expect(panel.locator('.msg.user')).toHaveCount(0);
	await expect(chip).toContainText('other-default');
	// The pick went with the profile its list came from.
	expect(posted[0]).toMatchObject({ settings: { model: 'small-model' }, profileId: null });
});

// A reply the server did not store stays on screen, with a note when some of
// it arrived (which can still be inserted), and the next question does not
// send it back as part of the chat: a stream that ends in an error partway, one that closes without
// saying it finished, and an error before any text.
const UNFINISHED = [
	{
		name: 'ends in an error partway',
		frames: [
			{ type: 'token', text: 'The boat is at' },
			{ type: 'error', message: 'The connection closed before the reply finished.' }
		],
		shows: 'This reply was not saved.',
		insertable: true
	},
	{
		name: 'closes without finishing',
		frames: [{ type: 'token', text: 'The boat is at' }],
		shows: 'This reply was not saved.',
		insertable: true
	},
	{
		name: 'finishes but fails to save',
		frames: [
			{ type: 'token', text: 'The boat is at' },
			{ type: 'done' },
			{ type: 'error', message: 'The reply could not be saved.' }
		],
		shows: 'This reply was not saved.',
		insertable: true
	},
	{
		name: 'fails before any text',
		frames: [{ type: 'error', message: 'The connection closed before the reply finished.' }],
		shows: 'The connection closed before the reply finished.',
		insertable: false
	}
];

for (const unfinished of UNFINISHED) {
	test(`a reply that ${unfinished.name} is not sent back with the next question`, async ({
		page
	}) => {
		const { panel } = await freshStoryPanel(page, 'Broken');
		// An open scene, so a reply that can be inserted shows its button.
		await page.getByRole('button', { name: 'New chapter' }).click();
		await expect(page.locator('.chapter-name')).toHaveText('Untitled chapter');
		await page.getByRole('button', { name: 'New scene' }).click();
		await expect(page).toHaveURL(/scene=/);
		const sent: { role: string; content: string }[][] = [];
		await page.route('**/api/assistant/chat', async (route) => {
			const body = route.request().postDataJSON() as {
				newChatId?: string;
				chatId?: string;
				messages: { role: string; content: string }[];
			};
			sent.push(body.messages);
			const frames =
				sent.length === 1
					? unfinished.frames
					: [{ type: 'token', text: 'The boat is at the quay.' }, { type: 'done' }];
			await route.fulfill({
				status: 200,
				headers: {
					'content-type': 'text/event-stream',
					'x-chat-id': body.chatId ?? body.newChatId ?? '',
					'x-chat-created': sent.length === 1 ? '1' : '0',
					'x-chat-title': encodeURIComponent('Where is the boat?')
				},
				body: frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')
			});
		});
		const composer = page.getByPlaceholder('Ask about your story', { exact: false });
		await composer.fill('Where is the boat?');
		await composer.press('Enter');
		const chat = panel.locator('.chat-scroll');
		await expect(chat).toContainText(unfinished.shows);
		const insert = panel.getByRole('button', { name: 'Insert at cursor' });
		await expect(insert).toHaveCount(unfinished.insertable ? 1 : 0);

		await composer.fill('Where is the boat?');
		await composer.press('Enter');
		await expect(chat).toContainText('The boat is at the quay.');
		await expect(insert).toHaveCount(unfinished.insertable ? 2 : 1);
		expect(sent[1]).toEqual([...sent[0], sent[0].at(-1)]);
	});
}

// A command's help text is not part of the chat the next question sends, and a
// command typed while a reply is on its way waits, so the reply cannot land in
// the command's message.
test('help text is not sent back, and waits while a reply is on its way', async ({ page }) => {
	const { panel } = await freshStoryPanel(page, 'Help');
	const sent: { role: string; content: string }[][] = [];
	let release = () => {};
	await page.route('**/api/assistant/chat', async (route) => {
		const body = route.request().postDataJSON() as {
			newChatId?: string;
			chatId?: string;
			messages: { role: string; content: string }[];
		};
		sent.push(body.messages);
		await new Promise<void>((resolve) => (release = resolve));
		await route.fulfill({
			status: 200,
			headers: {
				'content-type': 'text/event-stream',
				'x-chat-id': body.chatId ?? body.newChatId ?? '',
				'x-chat-created': sent.length === 1 ? '1' : '0',
				'x-chat-title': encodeURIComponent('Where is the boat?')
			},
			body:
				`data: ${JSON.stringify({ type: 'token', text: 'At the quay.' })}\n\n` +
				`data: ${JSON.stringify({ type: 'done' })}\n\n`
		});
	});
	const composer = page.getByPlaceholder('Ask about your story', { exact: false });
	const chat = panel.locator('.chat-scroll');
	await composer.fill('/help');
	await composer.press('Enter');
	await expect(chat).toContainText('Commands you can type here');

	// The highlighted command is read out as it is typed.
	await composer.fill('/cont');
	await expect(panel.locator('.composer [aria-live="polite"]')).toContainText('/context');

	await composer.fill('Where is the boat?');
	await composer.press('Enter');
	await expect.poll(() => sent.length).toBe(1);
	expect(sent[0].some((m) => m.content.includes('Commands you can type here'))).toBe(false);
	await composer.fill('/who');
	await composer.press('Enter');
	await expect(composer).toHaveValue('/who');
	// Words after it would be answered with a message, so that line waits too.
	await composer.fill('/context chapter three');
	await composer.press('Enter');
	await expect(composer).toHaveValue('/context chapter three');
	await expect(chat).not.toContainText('takes nothing after it');
	// Adding context only opens a list, so it does not wait; closing the list
	// goes back to the chat box it was opened from.
	await composer.fill('/context');
	await composer.press('Enter');
	await expect(composer).toHaveValue('');
	const search = panel.getByRole('combobox', { name: 'Search for context to add' });
	await expect(search).toBeFocused();
	await search.press('Escape');
	await expect(composer).toBeFocused();
	release();
	await expect(chat).toContainText('At the quay.');
	await expect(chat).not.toContainText('Name who to look up');
});

// A stored reply that was cut short before any text shows a line in its
// place, which is not offered as text to insert and is not sent back with the
// next question.
test('a stored reply cut short with no text shows a line that is not sent back', async ({
	page
}) => {
	await gotoReady(page, '/');
	const name = `Cut short ${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(name);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${name} - settings`);

	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	let universeId: string;
	try {
		const { rows } = await pool.query<{ id: string; owner_id: string }>(
			'select id, owner_id from universes where name = $1',
			[name]
		);
		universeId = rows[0].id;
		const chat = await pool.query<{ id: string }>(
			`insert into assistant_chats (universe_id, user_id, title) values ($1, $2, 'First') returning id`,
			[universeId, rows[0].owner_id]
		);
		const turns: [string, string, string | null, string][] = [
			['user', 'First', null, '2026-11-01T10:00:00Z'],
			['assistant', '', JSON.stringify({ stopped: 'context' }), '2026-11-01T10:00:01Z']
		];
		for (const [role, content, meta, at] of turns) {
			await pool.query(
				`insert into assistant_chat_messages (chat_id, universe_id, user_id, role, content, meta, created_at)
				 values ($1, $2, $3, $4, $5, $6, $7)`,
				[chat.rows[0].id, universeId, rows[0].owner_id, role, content, meta, at]
			);
		}
	} finally {
		await pool.end();
	}

	await gotoReady(page, `/universes/${universeId}/insights`);
	const panel = page.locator('.assistant');
	const cut = panel.locator('.msg.assistant-msg').last();
	await expect(cut).toContainText('The Assistant did not return a response.');
	await expect(cut.locator('.msg-insert')).toHaveCount(0);

	const sent: { role: string; content: string }[][] = [];
	await page.route('**/api/assistant/chat', async (route) => {
		const body = route.request().postDataJSON() as {
			chatId?: string;
			messages: { role: string; content: string }[];
		};
		sent.push(body.messages);
		await route.fulfill({
			status: 200,
			headers: { 'content-type': 'text/event-stream', 'x-chat-id': body.chatId ?? '' },
			body:
				`data: ${JSON.stringify({ type: 'token', text: 'Here.' })}\n\n` +
				`data: ${JSON.stringify({ type: 'done' })}\n\n`
		});
	});
	const composer = page.getByPlaceholder('Ask about this universe', { exact: false });
	await composer.fill('Second');
	await composer.press('Enter');
	await expect(panel.locator('.chat-scroll')).toContainText('Here.');
	expect(sent[0].map((m) => m.content)).toEqual(['First', 'Second']);
});

// "Replace selection" swaps the whole selection, so it is offered only for a
// rewrite of all of it.
test('a rewrite is never offered for part of a selection', async ({ page }) => {
	const { panel } = await freshStoryPanel(page, 'Rewrite');
	await page.getByRole('button', { name: 'New chapter' }).click();
	await expect(page.locator('.chapter-name')).toHaveText('Untitled chapter');
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	const composer = page.getByPlaceholder('Ask about', { exact: false });
	const last = panel.locator('.msg.assistant-msg').last();
	const rewrite = async (text: string) => {
		await editor.fill(text);
		await editor.press('ControlOrMeta+a');
		await composer.fill('/rewrite tighten it');
		await composer.press('Enter');
	};
	const replies = [
		{ text: 'Half a sent', cutOff: true },
		{ text: 'The gate held.', cutOff: false }
	];
	await page.route('**/api/assistant/coauthor', (route) =>
		route.fulfill({ status: 200, json: replies.shift() })
	);

	await rewrite('The gate stood. '.repeat(130));
	await expect(last).toContainText('too long to rewrite in one go');
	expect(replies).toHaveLength(2);

	const replace = panel.getByRole('button', { name: 'Replace selection' });
	await rewrite('The gate stood open.');
	await expect(last).toContainText('stopped at the length limit');
	await expect(replace).toHaveCount(0);

	await rewrite('The gate stood open.');
	await expect(last).toContainText('The gate held.');
	// Only over the passage that was rewritten, not whatever is selected now.
	await editor.press('End');
	await replace.click();
	await expect(page.getByText('Select the passage again')).toBeVisible();
	await expect(editor).toHaveText('The gate stood open.');
	await editor.press('ControlOrMeta+a');
	await replace.click();
	await expect(editor).toHaveText('The gate held.');
});
