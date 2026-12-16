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

	// #2608: once there is one, a connection added here is only saved, also
	// while none is in use.
	const uses = assistant.getByLabel('Connection the Assistant uses');
	await uses.selectOption({ label: 'None' });
	await expect(assistant.locator('.list-row')).not.toContainText('In use');
	await assistant.getByRole('button', { name: 'Add a connection' }).click();
	await assistant.getByLabel('Provider').selectOption('custom');
	await assistant.getByLabel('Name').fill('Later server');
	await assistant.getByRole('button', { name: 'Add connection' }).click();
	await expect(assistant.locator('.list-row')).toHaveCount(2);
	await expect(assistant.locator('.list-row', { hasText: 'In use' })).toHaveCount(0);
	await expect(uses).toHaveValue('');

	// A press with no answer says it may or may not have gone through, on its
	// own form, until another connection opens (no edit, so nothing asks).
	await assistant.getByRole('link', { name: 'Later server', exact: true }).click();
	await page.route(/\?\/testConnection$/, (route) => route.abort());
	const testForm = detail.locator('form[action="?/testConnection"]');
	await testForm.getByRole('button', { name: 'Test connection' }).click();
	await expect(testForm.getByText('No answer came')).toBeVisible();
	await detail.getByRole('link', { name: 'All connections' }).click();
	await expect(page).not.toHaveURL(/connection=/);
	await assistant.getByRole('link', { name: 'Home server copy', exact: true }).click();
	await expect(detail.getByRole('heading', { name: 'Home server copy' })).toBeVisible();
	await expect(testForm.getByText('No answer came')).toHaveCount(0);
});

// #2628: a save refused because the base URL moved elsewhere keeps the stored
// prices on show, so the next Save does not erase them; the key box empties.
// The server's side of the refusal is covered in the integration tests.
test('connections: a refused save keeps the stored settings on show', async ({ page }) => {
	const EMAIL = 'connections-e2e@example.com';
	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl(), max: 1 });
	const models = () =>
		pool
			.query<{ models: Record<string, { priceManual?: { prompt: number } }> }>(
				`select models from connection_profiles where name = 'Priced server'
				   and user_id = (select id from users where email = $1)`,
				[EMAIL]
			)
			.then((result) => result.rows[0].models);
	try {
		await pool.query(
			`delete from connection_profiles where user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		const made = await pool.query<{ id: string }>(
			`insert into connection_profiles (type, user_id, name, provider, endpoint, models)
			 select 'assistant', id, 'Priced server', 'custom', 'http://priced.local/v1', $2
			 from users where email = $1 returning id`,
			[
				EMAIL,
				JSON.stringify({
					'model-a': { priceManual: { prompt: 0.000001, completion: 0.000002 } },
					'model-b': { priceManual: { prompt: 0.000003, completion: 0.000004 } }
				})
			]
		);
		await gotoReady(page, `/account/connections?connection=${made.rows[0].id}`);
		const detail = page.locator('#connection-detail');
		const priceA = detail.getByLabel('model-a price per million tokens sent, in dollars');
		const priceB = detail.getByLabel('model-b price per million tokens sent, in dollars');
		await expect(priceB).toHaveValue('3');

		// The refusal another tab's base URL move brings, made here so it does
		// not race the page's own reloads: once, as the server answers it.
		const refuse = (action: string, scope: string) =>
			page.route(
				new RegExp(`\\?/${action}$`),
				(route) =>
					route.fulfill({
						status: 409,
						contentType: 'application/json',
						body: JSON.stringify({
							type: 'failure',
							status: 409,
							data: JSON.stringify([{ scope: 1, message: 2 }, scope, 'Check it and try again.'])
						})
					}),
				{ times: 1 }
			);
		await refuse('saveConnectionModels', 'connection-models');
		await priceA.fill('5');
		await detail.getByRole('button', { name: 'Save', exact: true }).click();
		const modelsForm = detail.locator('form[action="?/saveConnectionModels"]');
		await expect(modelsForm.getByText('Check it and try again.')).toBeVisible();
		await expect(priceB).toHaveValue('3');
		await expect(priceA).toHaveValue('5');
		const saved = page.waitForResponse(/\?\/saveConnectionModels$/);
		await detail.getByRole('button', { name: 'Save', exact: true }).click();
		expect((await (await saved).json()).type).toBe('success');
		const stored = await models();
		expect(stored['model-a']?.priceManual?.prompt).toBeCloseTo(0.000005);
		expect(stored['model-b']?.priceManual?.prompt).toBeCloseTo(0.000003);

		// A key typed for the old base URL is not kept for the new one.
		await refuse('connectionKey', 'connection-key');
		const key = detail.getByLabel('API key', { exact: true });
		await key.fill('sk-e2e-stale');
		const keyForm = detail.locator('form[action="?/connectionKey"]');
		await keyForm.getByRole('button', { name: 'Save key' }).click();
		await expect(keyForm.getByText('Check it and try again.')).toBeVisible();
		await expect(key).toHaveValue('');

		// A key typed, not saved, goes when the base URL changes under it.
		await key.fill('sk-e2e-typed');
		await pool.query(
			`update connection_profiles set endpoint = 'http://other.local/v1' where id = $1`,
			[made.rows[0].id]
		);
		await detail.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(detail.getByLabel('Base URL', { exact: true })).toHaveValue(
			'http://other.local/v1'
		);
		await expect(key).toHaveValue('');

		// A move of this tab's refused because another tab moved first: the key
		// typed for the old server goes.
		const urlForm = detail.locator('form[action="?/moveConnection"]');
		const baseUrl = detail.getByLabel('Base URL', { exact: true });
		await page.waitForLoadState('networkidle');
		await key.fill('sk-e2e-old-server');
		await pool.query(
			`update connection_profiles set endpoint = 'http://third.local/v1' where id = $1`,
			[made.rows[0].id]
		);
		await baseUrl.fill('http://mine.local/v1');
		await urlForm.getByRole('button', { name: 'Change base URL' }).click();
		await confirmPrompt(page, 'Change base URL');
		await expect(urlForm.getByText('Check it and try again.')).toBeVisible();
		await expect(key).toHaveValue('');

		// This tab's own move keeps a key typed for the new server.
		await page.waitForLoadState('networkidle');
		await key.fill('sk-e2e-new-server');
		// (Added, so its row stays when the move clears the stored prices.)
		await detail.getByLabel('Model to add').fill('model-c');
		await detail.getByRole('button', { name: 'Add model' }).click();
		await detail.getByLabel('model-c context window in tokens').fill('4000');
		await baseUrl.fill('http://new.local/v1');
		await urlForm.getByRole('button', { name: 'Change base URL' }).click();
		await confirmPrompt(page, 'Change base URL');
		await expect(urlForm.getByText(/^Saved/)).toBeVisible();
		await expect(baseUrl).toHaveValue('http://new.local/v1');
		await expect(key).toHaveValue('sk-e2e-new-server');
		// A price typed before this tab's own move saves for the new server.
		const afterMove = page.waitForResponse(/\?\/saveConnectionModels$/);
		await detail.getByRole('button', { name: 'Save', exact: true }).click();
		expect((await (await afterMove).json()).type).toBe('success');
	} finally {
		await pool.end();
	}
});

// #2636: two tabs save prices of different models; the second is refused,
// keeps its edits on show over the first's, and its next Save stores both.
// #2637: a form is inert while it saves, and what is typed in another
// meanwhile stays, with the leave guard still asking for it.
test('connections: two tabs saving prices keep both, and typing during a save stays', async ({
	page
}) => {
	const EMAIL = 'connections-e2e@example.com';
	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl(), max: 1 });
	try {
		await pool.query(
			`delete from connection_profiles where user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		const made = await pool.query<{ id: string }>(
			`insert into connection_profiles (type, user_id, name, provider, endpoint, models)
			 select 'assistant', id, 'Two tabs', 'custom', 'http://tabs.local/v1', $2
			 from users where email = $1 returning id`,
			[
				EMAIL,
				JSON.stringify({
					'model-a': { priceManual: { prompt: 0.000001, completion: 0.000002 } },
					'model-b': { priceManual: { prompt: 0.000003, completion: 0.000004 } }
				})
			]
		);
		const url = `/account/connections?connection=${made.rows[0].id}`;
		const other = await page.context().newPage();
		for (const tab of [page, other]) {
			await gotoReady(tab, url);
			await tab.waitForLoadState('networkidle');
		}
		const priceIn = (tab: typeof page, model: string) =>
			tab
				.locator('#connection-detail')
				.getByLabel(`${model} price per million tokens sent, in dollars`);
		const save = (tab: typeof page) =>
			tab.locator('#connection-detail').getByRole('button', { name: 'Save', exact: true }).click();

		// The other tab renames, sets model-a and empties model-b, whose row goes.
		const otherDetail = other.locator('#connection-detail');
		await otherDetail.getByLabel('Name', { exact: true }).fill('Theirs');
		await otherDetail.getByRole('button', { name: 'Rename' }).click();
		await expect(otherDetail.getByRole('heading', { name: 'Theirs' })).toBeVisible();
		await priceIn(other, 'model-a').fill('5');
		await priceIn(other, 'model-b').fill('');
		await otherDetail.getByLabel('model-b price per million tokens received, in dollars').fill('');
		await save(other);
		await expect(otherDetail.getByText('Saved.')).toBeVisible();
		await other.close();

		// This tab's unsaved name stays through the 409's reload, and so does
		// the model-b row it typed into.
		const detail = page.locator('#connection-detail');
		const name = detail.getByLabel('Name', { exact: true });
		await name.fill('Mine');
		await priceIn(page, 'model-b').fill('7');
		await save(page);
		await expect(detail.getByText(/changed somewhere else/)).toBeVisible();
		await expect(detail.getByRole('heading', { name: 'Theirs' })).toBeVisible();
		await expect(name).toHaveValue('Mine');
		await expect(priceIn(page, 'model-b')).toHaveValue('7');
		await expect(priceIn(page, 'model-a')).toHaveValue('5');
		await detail.getByLabel('model-b price per million tokens received, in dollars').fill('8');
		await save(page);
		await expect(detail.getByText('Saved.')).toBeVisible();
		const stored = (
			await pool.query<{ models: Record<string, { priceManual?: { prompt: number } }> }>(
				`select models from connection_profiles where id = $1`,
				[made.rows[0].id]
			)
		).rows[0].models;
		expect(stored['model-a']?.priceManual?.prompt).toBeCloseTo(0.000005);
		expect(stored['model-b']?.priceManual?.prompt).toBeCloseTo(0.000007);

		// #2646: this tab's own Rename reloads the page with another tab's save
		// in it; the Models edit made before still answers to that save.
		await priceIn(page, 'model-a').fill('9');
		const third = await page.context().newPage();
		await gotoReady(third, url);
		await third.waitForLoadState('networkidle');
		await priceIn(third, 'model-a').fill('4');
		await save(third);
		await expect(third.locator('#connection-detail').getByText('Saved.')).toBeVisible();
		await third.close();
		await name.fill('Renamed here');
		await detail.getByRole('button', { name: 'Rename' }).click();
		await expect(detail.getByRole('heading', { name: 'Renamed here' })).toBeVisible();
		await expect(priceIn(page, 'model-a')).toHaveValue('9');
		await save(page);
		await expect(detail.getByText(/changed somewhere else/)).toBeVisible();
		await expect(priceIn(page, 'model-a')).toHaveValue('9');
		await save(page);
		await expect(detail.getByText('Saved.')).toHaveCount(1);

		// A slow save: its form waits, and a name typed meanwhile stays.
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		await page.route(/\?\/saveConnectionModels$/, async (route) => {
			await held;
			await route.continue();
		});
		const modelsWait = detail.locator('form[action="?/saveConnectionModels"] .settings-wait');
		await priceIn(page, 'model-a').fill('6');
		await save(page);
		await expect(modelsWait).toHaveAttribute('inert');
		await name.fill('Typed meanwhile');
		release();
		await expect(modelsWait).not.toHaveAttribute('inert');
		await expect(detail.getByText('Saved.')).toBeVisible();
		await expect(name).toHaveValue('Typed meanwhile');
		await detail.getByRole('link', { name: 'All connections' }).click();
		await expect(page.getByRole('alertdialog')).toContainText('Leave without saving?');
	} finally {
		await pool.end();
	}
});

// #2416: every change of the Embeddings connection asks first, as it stops
// indexing that is running, and the note after it says how the index stands.
test('connections: embeddings changes ask first and say how the index stands', async ({ page }) => {
	const EMAIL = 'connections-e2e@example.com';
	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl(), max: 1 });
	// The model picked under each Embeddings connection, as the Assistant page saves it.
	const pickModel = (name: string) =>
		pool.query(
			`update users set llm_config = coalesce(llm_config, '{}') || jsonb_build_object('byProfile',
			   coalesce(llm_config->'byProfile', '{}') || jsonb_build_object(
			     (select id::text from connection_profiles cp where cp.user_id = users.id and cp.name = $2),
			     '{"model":"nomic-embed-text"}'::jsonb))
			 where email = $1`,
			[EMAIL, name]
		);
	try {
		await pool.query(
			`delete from connection_profiles where type = 'embeddings' and user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		await pool.query(
			`delete from universes where owner_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		// A finished index made on the first connection's server.
		await pool.query(
			`with u as (insert into universes (owner_id, name, slug)
			   select id, 'Indexed', 'indexed' from users where email = $1 returning id, owner_id)
			 insert into embedding_indexes (user_id, universe_id, model, server, completed_at)
			 select owner_id, id, 'nomic-embed-text', 'custom http://embed-one.invalid', now() from u`,
			[EMAIL]
		);

		await gotoReady(page, '/account/connections');
		const embeddings = page.locator('#connections-embeddings');
		const detail = page.locator('#connection-detail');
		const prompt = page.getByRole('alertdialog');

		// The first one, added with none in use, is put in use after asking.
		await embeddings.getByLabel('Provider').selectOption('custom');
		await embeddings.getByLabel('Name').fill('Embed one');
		await embeddings.getByLabel('Base URL').fill('http://embed-one.invalid/v1');
		await embeddings.getByRole('button', { name: 'Add connection' }).click();
		await expect(prompt).toContainText('search by meaning needs a new index');
		await confirmPrompt(page, 'Use connection');
		await expect(embeddings.locator('.list-row', { hasText: 'Embed one' })).toContainText('In use');

		// A second one is only saved.
		await embeddings.getByRole('button', { name: 'Add a connection' }).click();
		await embeddings.getByLabel('Provider').selectOption('custom');
		await embeddings.getByLabel('Name').fill('Embed two');
		await embeddings.getByLabel('Base URL').fill('http://embed-two.invalid/v1');
		await embeddings.getByRole('button', { name: 'Add connection' }).click();
		await expect(embeddings.locator('.list-row', { hasText: 'Embed two' })).not.toContainText(
			'In use'
		);
		await pickModel('Embed one');
		await pickModel('Embed two');

		// A new path on the same server asks, and the index stays current.
		await embeddings.getByRole('link', { name: 'Embed one' }).click();
		await detail.getByLabel('Base URL', { exact: true }).fill('http://embed-one.invalid/v2');
		await detail.getByRole('button', { name: 'Change base URL' }).click();
		await expect(prompt).toContainText('search by meaning needs a new index');
		await confirmPrompt(page, 'Change base URL');
		await expect(detail.getByText('Your search index is current.')).toBeVisible();

		// Deleting it for one on another server asks, and the list says the
		// index is out of date.
		await detail.getByLabel('Use instead').selectOption({ label: 'Embed two' });
		await detail.getByRole('button', { name: 'Delete connection' }).click();
		await expect(prompt).toContainText('search by meaning needs a new index');
		await confirmPrompt(page, 'Delete connection');
		await expect(page).not.toHaveURL(/connection=/);
		await expect(embeddings.locator('.fs-ok')).toContainText(
			'Your search index was made with another model or server'
		);
	} finally {
		await pool.end();
	}
});
