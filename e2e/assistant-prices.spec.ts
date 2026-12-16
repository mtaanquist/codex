import { expect, test, type Page } from '@playwright/test';
import type pg from 'pg';
import { withDb } from './database';
import { gotoReady } from './navigate';
import { confirmPrompt } from './confirm';

// #1323: what the account Assistant page says about prices and cost, and the
// out-of-date arc hint. Runs as an account of its own, since these tests
// rewrite its endpoint, prices and usage rows; each test seeds what it needs.
test.use({ storageState: 'e2e/.auth/prices.json' });
test.describe.configure({ mode: 'serial' });

const EMAIL = 'prices-e2e@example.com';
const ENDPOINT = 'http://ollama.local:11434/v1';
// Two dollars per million sent, ten per million received.
const PRICED = { 'priced-model': { prompt: 0.000002, completion: 0.00001 } };

// Presses Save on a form and waits until its answer is on show.
async function save(page: Page, section: string) {
	const form = page.locator(section);
	const save = form.getByRole('button', { name: /^(Save|Saving\.\.\.)$/ });
	const answered = page.waitForResponse(
		(response) => response.request().method() === 'POST' && /\?\/save/.test(response.url())
	);
	await save.click();
	const response = await answered;
	await expect(save).toHaveText('Save');
	return response;
}

// Saves the Embeddings form with another model, which asks first.
async function saveNewModel(page: Page) {
	const answered = page.waitForResponse(/\?\/saveEmbeddings$/);
	await page
		.locator('#assistant-embeddings')
		.getByRole('button', { name: 'Save', exact: true })
		.click();
	await confirmPrompt(page, 'Change model');
	return answered;
}

// One Assistant connection, a custom endpoint with no key, the given typed
// prices and no model picks, and no usage rows. Embeddings start off; the
// other uses' picks under byProfile stay.
async function seed(modelPricingManual: Record<string, unknown> = {}) {
	const models = Object.fromEntries(
		Object.entries(modelPricingManual).map(([model, price]) => [model, { priceManual: price }])
	);
	await withDb(async (pool) => {
		await pool.query(
			`delete from connection_profiles where type = 'assistant' and user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		await pool.query(
			`with made as (
			   insert into connection_profiles (type, user_id, name, provider, endpoint, models)
			   select 'assistant', id, 'Assistant - e2e', 'custom', $2, $3 from users where email = $1
			   returning id, user_id)
			 update users set assistant_profile_id = made.id,
			   llm_config = jsonb_build_object('enabled', true,
			     'byProfile', coalesce(llm_config->'byProfile', '{}') || jsonb_build_object(made.id::text, '{}'::jsonb))
			 from made where users.id = made.user_id`,
			[EMAIL, ENDPOINT, JSON.stringify(models)]
		);
		await pool.query(
			`delete from assistant_usage where user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		// A search index an earlier test left would make an embeddings save say
		// it went out of date.
		await pool.query(
			`delete from embedding_indexes where user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
	});
}

// Lays picks (models, tuning) over those saved for the connection in use.
async function setPicks(picks: Record<string, unknown>) {
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = jsonb_set(llm_config, array['byProfile', assistant_profile_id::text],
			   coalesce(llm_config->'byProfile'->(assistant_profile_id::text), '{}') || $2::jsonb)
			 where email = $1`,
			[EMAIL, JSON.stringify(picks)]
		)
	);
}

// Another tab puts the Assistant on another connection, which it adds.
async function switchElsewhere() {
	await withDb((pool) =>
		pool.query(
			`with made as (
			   insert into connection_profiles (type, user_id, name, provider, endpoint)
			   select 'assistant', id, 'Other tab', 'custom', 'http://other-host.local/v1' from users where email = $1
			   returning id, user_id)
			 update users set assistant_profile_id = made.id from made where users.id = made.user_id`,
			[EMAIL]
		)
	);
}

// What is saved for the connection in use.
async function storedPicks(): Promise<{
	models?: Record<string, string>;
	tuning?: Record<string, unknown>;
}> {
	return withDb(async (pool) => {
		const { rows } = await pool.query(
			`select llm_config->'byProfile'->(assistant_profile_id::text) as picks from users where email = $1`,
			[EMAIL]
		);
		return rows[0].picks ?? {};
	});
}

// The embeddings use as saves leave it: one Embeddings profile per server
// given, the first in use, each with the model picked under it. Returns the
// writer's id and the profiles' ids.
async function seedEmbeddingsUse(
	pool: pg.Pool,
	enabled: boolean,
	profiles: { endpoint: string; model: string }[] = [
		{ endpoint: 'http://localhost:11434/v1', model: 'nomic-embed-text' }
	]
): Promise<{ ownerId: string; ids: string[] }> {
	const { rows } = await pool.query<{ id: string }>(`select id from users where email = $1`, [
		EMAIL
	]);
	const ownerId = rows[0].id;
	await pool.query(`delete from connection_profiles where user_id = $1 and type = 'embeddings'`, [
		ownerId
	]);
	// Each test starts with no index, whatever ran before it.
	await pool.query(`delete from embedding_indexes where user_id = $1`, [ownerId]);
	const ids: string[] = [];
	for (const [n, profile] of profiles.entries()) {
		const made = await pool.query<{ id: string }>(
			`insert into connection_profiles (type, user_id, name, provider, endpoint)
			 values ('embeddings', $1, $2, 'custom', $3) returning id`,
			[ownerId, `Embeddings ${n + 1}`, profile.endpoint]
		);
		ids.push(made.rows[0].id);
	}
	// Merged, so the Assistant's picks (seed) stay whichever ran first.
	await pool.query(
		`update users set embeddings_profile_id = $2,
		   llm_config = llm_config || jsonb_build_object('enabled', true, 'embeddings', $3::jsonb,
		     'byProfile', coalesce(llm_config->'byProfile', '{}') || $4::jsonb)
		 where id = $1`,
		[
			ownerId,
			ids[0],
			JSON.stringify({ enabled }),
			JSON.stringify(Object.fromEntries(ids.map((id, n) => [id, { model: profiles[n].model }])))
		]
	);
	return { ownerId, ids };
}

test('the Usage page lists each priced request and the total cost', async ({ page }) => {
	await seed(PRICED);
	await withDb((pool) =>
		pool.query(
			`insert into assistant_usage (user_id, role, model, prompt_tokens, completion_tokens, created_at)
			 select id, 'chat', $2, $3, $4, now() - $5::interval from users where email = $1`,
			[EMAIL, 'priced-model', 100000, 20000, '2 minutes']
		)
	);
	await withDb((pool) =>
		pool.query(
			`insert into assistant_usage (user_id, role, model, prompt_tokens, completion_tokens, created_at)
			 select id, 'chat', $2, $3, $4, now() - $5::interval from users where email = $1`,
			[EMAIL, 'unpriced-model', 5000, 100, '1 minute']
		)
	);

	await gotoReady(page, '/account/usage');
	const usage = page.locator('#usage-assistant');
	// 100,000 sent at $2 per million and 20,000 received at $10 per million.
	const row = (model: string) =>
		usage
			.locator('.list-row')
			.filter({ has: page.locator('.list-title').getByText(model, { exact: true }) });
	const priced = row('priced-model');
	await expect(priced.locator('.list-sub')).toContainText('about $0.4000');
	// A model with no price shows its tokens and no cost.
	const unpriced = row('unpriced-model');
	await expect(unpriced.locator('.list-sub')).toContainText('5,000 in / 100 out');
	await expect(unpriced.locator('.list-sub')).not.toContainText('$');
	// The total counts only what has a price, and says the rest is left out.
	await expect(usage.getByText(/Last 30 days: 2 requests/)).toContainText(
		'about $0.40, and some requests could not be priced'
	);
});

test('a character arc written from older scenes says it is out of date', async ({ page }) => {
	await seed();
	const { universeId, characterId } = await withDb(async (pool) => {
		const name = `Arcs ${Date.now()}`;
		const universe = await pool.query<{ id: string; owner_id: string }>(
			`insert into universes (owner_id, name, slug)
			 select id, $2, $3 from users where email = $1 returning id, owner_id`,
			[EMAIL, name, name.toLowerCase().replace(/\s+/g, '-')]
		);
		const character = await pool.query<{ id: string }>(
			`insert into characters (universe_id, owner_id, name, arc_summary_md, arc_summary_input, arc_summary_at)
			 values ($1, $2, 'Mara', 'Mara leaves the harbour and comes back changed.', 'an older request', now())
			 returning id`,
			[universe.rows[0].id, universe.rows[0].owner_id]
		);
		return { universeId: universe.rows[0].id, characterId: character.rows[0].id };
	});

	await gotoReady(page, `/universes/${universeId}/plan?entity=${characterId}`);
	await expect(page.getByText('Mara leaves the harbour and comes back changed.')).toBeVisible();
	await expect(page.getByText('This is out of date.')).toContainText(
		'Select Refresh arc to write it again from the scenes as they are now.'
	);
	await expect(page.getByRole('button', { name: 'Refresh arc' })).toBeVisible();
});

test('the embeddings form saves on its own and leaves the Assistant endpoint alone', async ({
	page
}) => {
	await seed();
	await withDb((pool) =>
		seedEmbeddingsUse(pool, false, [{ endpoint: 'http://localhost:11434/v1', model: '' }])
	);
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	const model = section.getByLabel('Embeddings model', { exact: true });
	const enabled = section.getByLabel('Use embeddings');
	await expect(section.getByLabel('Embeddings connection', { exact: true })).toHaveValue(/./);
	await model.fill('nomic-embed-text');
	await enabled.check();
	const saved = await save(page, '#assistant-embeddings');
	expect(saved.status()).toBe(200);
	await expect(section.locator('.fs-ok')).toBeVisible();

	await page.reload();
	await expect(enabled).toBeChecked();
	await expect(model).toHaveValue('nomic-embed-text');
	await expect(
		page
			.locator('#assistant-endpoint')
			.getByLabel('Connection', { exact: true })
			.locator('option:checked')
	).toHaveText('Assistant - e2e');
});

test('the search index list reloads when indexing found running after a reload ends', async ({
	page
}) => {
	const { universeId, universeName } = await withDb(async (pool) => {
		// Off, so the e2e worker never runs upkeep on this index (it would fail
		// against no server and hand the universe back).
		const { ownerId } = await seedEmbeddingsUse(pool, false);
		const name = `Index ${Date.now()}`;
		const universe = await pool.query<{ id: string }>(
			`insert into universes (owner_id, name, slug) values ($1, $2, $3) returning id`,
			[ownerId, name, name.toLowerCase().replace(/\s+/g, '-')]
		);
		const id = universe.rows[0].id;
		const story = await pool.query<{ id: string }>(
			`insert into stories (universe_id, owner_id, title, slug) values ($1, $2, 'Tides', $3) returning id`,
			[id, ownerId, `tides-${Date.now()}`]
		);
		await pool.query(
			`insert into scenes (story_id, global_position, body_md) values ($1, 0, 'The sea came in.')`,
			[story.rows[0].id]
		);
		// Turned on, its first full index not finished yet.
		await pool.query(`insert into embedding_indexes (user_id, universe_id) values ($1, $2)`, [
			ownerId,
			id
		]);
		return { universeId: id, universeName: name };
	});

	// The page finds the index running, as after a reload, and it then ends.
	let finished = false;
	await page.route('**/api/jobs', (route) =>
		route.fulfill({
			json: {
				jobs: finished
					? []
					: [{ id: 'index-job', kind: 'embeddings', mode: 'full', title: 'Index', universeId }]
			}
		})
	);
	await page.route('**/api/jobs/status**', (route) =>
		route.fulfill({ json: { state: finished ? 'done' : 'running' } })
	);

	await gotoReady(page, '/account/assistant');
	const row = page
		.locator('#assistant-embeddings-index .list-row')
		.filter({ has: page.locator('.list-title', { hasText: universeName }) });
	await expect(row.locator('.list-sub')).toContainText('Indexing:');

	await withDb((pool) =>
		pool.query(
			`update embedding_indexes set model = 'nomic-embed-text', server = 'custom http://localhost:11434', completed_at = now() where universe_id = $1`,
			[universeId]
		)
	);
	finished = true;
	await expect(row.locator('.list-sub')).toContainText('Catching up');
	await expect(row.locator('.list-sub')).not.toContainText('Indexing stopped');
});

test('switching to an embeddings connection on another server asks first, and switching back makes the index current (#1917)', async ({
	page
}) => {
	const universeName = await withDb(async (pool) => {
		const { ownerId } = await seedEmbeddingsUse(pool, true, [
			{ endpoint: 'http://localhost:11434/v1', model: 'nomic-embed-text' },
			{ endpoint: 'http://127.0.0.1:11434/v1', model: 'nomic-embed-text' }
		]);
		const name = `Moved ${Date.now()}`;
		const universe = await pool.query<{ id: string }>(
			`insert into universes (owner_id, name, slug) values ($1, $2, $3) returning id`,
			[ownerId, name, name.toLowerCase().replace(/\s+/g, '-')]
		);
		await pool.query(
			`insert into stories (universe_id, owner_id, title, slug) values ($1, $2, 'Tides', $3)`,
			[universe.rows[0].id, ownerId, `tides-${Date.now()}`]
		);
		await pool.query(
			`insert into embedding_indexes (user_id, universe_id, model, server, completed_at)
			values ($1, $2, 'nomic-embed-text', 'custom http://localhost:11434', now())`,
			[ownerId, universe.rows[0].id]
		);
		return name;
	});
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	const pick = section.getByLabel('Embeddings connection', { exact: true });
	const prompt = page.getByRole('alertdialog');
	const row = page
		.locator('#assistant-embeddings-index .list-row')
		.filter({ has: page.locator('.list-title', { hasText: universeName }) });
	await expect(row.locator('.list-sub')).not.toContainText('another embeddings model or server');

	// The same machine under another name is another server: it asks first.
	await pick.selectOption({ label: 'Embeddings 2' });
	await expect(prompt).toContainText('search by meaning needs a new index');
	await prompt.getByRole('button', { name: 'Cancel' }).click();
	await expect(pick).toHaveValue(/./);
	await expect(pick.locator('option:checked')).toHaveText('Embeddings 1');

	await pick.selectOption({ label: 'Embeddings 2' });
	const switched = page.waitForResponse(/\?\/useConnection$/);
	await confirmPrompt(page, 'Switch connection');
	await switched;
	await expect(section.locator('.fs-ok').first()).toContainText(
		'Your search index was made with another model or server.'
	);
	await expect(row.locator('.list-sub')).toContainText('another embeddings model or server');

	// Back on the first connection the index is current again.
	await pick.selectOption({ label: 'Embeddings 1' });
	const back = page.waitForResponse(/\?\/useConnection$/);
	await confirmPrompt(page, 'Switch connection');
	await back;
	await expect(section.locator('.fs-ok').first()).toContainText('Your search index is current.');
	await expect(row.locator('.list-sub')).not.toContainText('another embeddings model or server');
});

// #2629: a pick refused because the connection went in another tab puts the
// select back on the one in use, and the gone one leaves the list.
test('a refused connection pick shows the connection in use again', async ({ page }) => {
	await seed();
	await withDb((pool) =>
		pool.query(
			`insert into connection_profiles (type, user_id, name, provider, endpoint)
			 select 'assistant', id, 'Gone e2e', 'custom', 'http://gone.local/v1' from users where email = $1`,
			[EMAIL]
		)
	);
	await gotoReady(page, '/account/assistant');
	const pick = page.locator('#assistant-endpoint').getByLabel('Connection', { exact: true });
	await withDb((pool) =>
		pool.query(
			`delete from connection_profiles where name = 'Gone e2e'
			   and user_id = (select id from users where email = $1)`,
			[EMAIL]
		)
	);
	const refused = page.waitForResponse(/\?\/useConnection$/);
	await pick.selectOption({ label: 'Gone e2e' });
	expect((await refused).ok()).toBe(false);
	await expect(pick.locator('option:checked')).toHaveText('Assistant - e2e');
	await expect(pick.locator('option', { hasText: 'Gone e2e' })).toHaveCount(0);
});

// A pick that got no answer still lets the writer leave the page.
test('a connection pick with no answer does not hold navigation', async ({ page }) => {
	await seed();
	await withDb((pool) =>
		pool.query(
			`insert into connection_profiles (type, user_id, name, provider, endpoint)
			 select 'assistant', id, 'Lost e2e', 'custom', 'http://lost.local/v1' from users where email = $1`,
			[EMAIL]
		)
	);
	await gotoReady(page, '/account/assistant');
	await page.route(/\?\/useConnection$/, (route) => route.abort());
	const pick = page.locator('#assistant-endpoint').getByLabel('Connection', { exact: true });
	const lost = page.waitForEvent('requestfailed', (request) =>
		request.url().endsWith('?/useConnection')
	);
	await pick.selectOption({ label: 'Lost e2e' });
	await lost;
	await expect(pick.locator('option:checked')).toHaveText('Assistant - e2e');
	await page.unroute(/\?\/useConnection$/);
	await page.locator('.admin-nav').getByRole('link', { name: 'Display', exact: true }).click();
	const prompt = page.getByRole('alertdialog');
	// The lost pick may ask once before leaving; either way the page goes.
	await Promise.race([
		page.waitForURL(/\/account\/display$/),
		prompt
			.waitFor()
			.then(() => confirmPrompt(page, 'Leave without saving'))
			// The page went without asking: nothing left to wait for.
			.catch(() => {})
	]);
	await expect(page).toHaveURL(/\/account\/display$/);
});

// #2607: picking another connection on the page waits while a form holds
// changes kept for the connection in use, so they are not dropped.
test('a connection pick waits for unsaved connection settings on the page', async ({ page }) => {
	await seed();
	await withDb((pool) =>
		pool.query(
			`insert into connection_profiles (type, user_id, name, provider, endpoint)
			 select 'assistant', id, 'Second e2e', 'custom', 'http://second.local/v1' from users where email = $1`,
			[EMAIL]
		)
	);
	await gotoReady(page, '/account/assistant');
	const pick = page.locator('#assistant-endpoint').getByLabel('Connection', { exact: true });
	const extras = page
		.locator('#assistant-endpoint')
		.getByLabel('Extra request settings', { exact: true });
	await extras.fill('{"top_p":0.9}');
	await pick.selectOption({ label: 'Second e2e' });
	await expect(page.locator('#assistant-endpoint')).toContainText(
		'Save or discard your changes under Assistant: Connection first, then try again.'
	);
	await expect(pick.locator('option:checked')).toHaveText('Assistant - e2e');
	await expect(extras).toHaveValue('{"top_p":0.9}');

	// Once they are saved, the pick goes through.
	expect((await save(page, '#assistant-endpoint')).status()).toBe(200);
	const switched = page.waitForResponse(/\?\/useConnection$/);
	await pick.selectOption({ label: 'Second e2e' });
	expect((await switched).status()).toBe(200);
	await expect(pick.locator('option:checked')).toHaveText('Second e2e');
});

// #2594: a pick changed again while the question is open is the one the
// answer goes for.
test('the embeddings pick showing when the question is answered is the one used', async ({
	page
}) => {
	const ids = await withDb(
		async (pool) =>
			(
				await seedEmbeddingsUse(
					pool,
					true,
					[1, 2, 3].map((n) => ({
						endpoint: `http://localhost:1143${n}/v1`,
						model: 'nomic-embed-text'
					}))
				)
			).ids
	);
	await gotoReady(page, '/account/assistant');
	const pick = page.locator('#assistant-embeddings').getByLabel('Embeddings connection', {
		exact: true
	});
	await pick.selectOption({ label: 'Embeddings 2' });
	await expect(page.getByRole('alertdialog')).toBeVisible();
	// The dialog is modal, so the second change is made as a script would.
	await pick.evaluate((select: HTMLSelectElement, id) => {
		select.value = id;
		select.dispatchEvent(new Event('change', { bubbles: true }));
	}, ids[2]);
	const switched = page.waitForResponse(/\?\/useConnection$/);
	await confirmPrompt(page, 'Switch connection');
	await switched;
	await expect(pick.locator('option:checked')).toHaveText('Embeddings 3');
	const stored = await withDb((pool) =>
		pool.query<{ id: string }>(`select embeddings_profile_id as id from users where email = $1`, [
			EMAIL
		])
	);
	expect(stored.rows[0].id).toBe(ids[2]);
});

// A connection added in use under Embeddings, with none in use, leaves the
// Embeddings form usable once it has landed.
test('an embeddings connection added in use leaves the form usable', async ({ page }) => {
	await seed();
	await withDb(async (pool) => {
		await seedEmbeddingsUse(pool, false);
		await pool.query(`update users set embeddings_profile_id = null where email = $1`, [EMAIL]);
	});
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	await section.getByRole('button', { name: 'Add a connection' }).click();
	await section.getByLabel('Provider', { exact: true }).selectOption('custom');
	await section.getByLabel('Name', { exact: true }).fill('Embeddings added');
	await section.getByLabel('Base URL', { exact: true }).fill('http://ollama.local:11434/v1');
	const created = page.waitForResponse(/\?\/createConnection$/);
	await section.getByRole('button', { name: 'Add connection' }).click();
	await confirmPrompt(page, 'Use connection');
	expect((await created).ok()).toBe(true);
	await expect(
		section.getByLabel('Embeddings connection', { exact: true }).locator('option:checked')
	).toHaveText('Embeddings added');
	const model = section.getByLabel('Embeddings model', { exact: true });
	await model.fill('nomic-embed-text');
	await expect(model).toHaveValue('nomic-embed-text');
	await expect(section.locator('.settings-wait')).not.toHaveAttribute('inert');
});

// #2590: after a save refused because the Assistant moved to another
// connection, a universe's pickers list that connection's models.
test("a universe's model pickers list the models of the connection now in use", async ({
	page
}) => {
	await seed();
	const universeId = await withDb(async (pool) => {
		const { rows } = await pool.query<{ id: string }>(
			`insert into universes (owner_id, name, slug)
			 select id, 'Switched', $2 from users where email = $1 returning id`,
			[EMAIL, `switched-${Date.now()}`]
		);
		return rows[0].id;
	});
	let listing = ['old-model'];
	await page.route('**/api/assistant/models*', (route) =>
		route.fulfill({ json: { models: listing, complete: true } })
	);
	await gotoReady(page, `/universes/${universeId}/assistant`);
	const background = page.getByRole('combobox', { name: 'Background work' });
	await expect(background.locator('option', { hasText: 'old-model' })).toHaveCount(1);

	listing = ['new-model'];
	await switchElsewhere();
	const refused = page.waitForResponse(/\?\/saveAssistantModels$/);
	await background.selectOption('old-model');
	expect((await refused).status()).toBe(409);
	await expect(background.locator('option', { hasText: 'new-model' })).toHaveCount(1);
	await expect(background.locator('option', { hasText: 'old-model' })).toHaveCount(0);
});

test('the index question closes when the embeddings settings change, and a stale start asks again (#1942)', async ({
	page
}) => {
	const universeName = await withDb(async (pool) => {
		const { ownerId } = await seedEmbeddingsUse(pool, true);
		const name = `Asked ${Date.now()}`;
		const universe = await pool.query<{ id: string }>(
			`insert into universes (owner_id, name, slug) values ($1, $2, $3) returning id`,
			[ownerId, name, name.toLowerCase().replace(/\s+/g, '-')]
		);
		await pool.query(
			`insert into stories (universe_id, owner_id, title, slug) values ($1, $2, 'Tides', $3)`,
			[universe.rows[0].id, ownerId, `tides-${Date.now()}`]
		);
		return name;
	});
	// A large estimate made with the settings as saved; a start is refused as
	// made with settings that changed since.
	let estimates = 0;
	let starts = 0;
	await page.route('**/api/assistant/embeddings-index', async (route) => {
		const body = route.request().postDataJSON() as { estimate?: boolean };
		if (body.estimate) {
			estimates += 1;
			const model = await page
				.locator('#assistant-embeddings')
				.getByLabel('Embeddings model', { exact: true })
				.inputValue();
			await route.fulfill({
				json: {
					model,
					server: 'custom http://localhost:11434',
					price: null,
					scenes: 1,
					estTokens: 500000,
					confirm: true
				}
			});
			return;
		}
		starts += 1;
		await route.fulfill({
			status: 412,
			json: { message: 'Your embeddings settings changed. Check the new estimate.' }
		});
	});

	await gotoReady(page, '/account/assistant');
	const model = page
		.locator('#assistant-embeddings')
		.getByLabel('Embeddings model', { exact: true });
	const row = page
		.locator('#assistant-embeddings-index .list-row')
		.filter({ has: page.locator('.list-title', { hasText: universeName }) });
	const question = row.getByText('Indexing sends 1 scene, about 500,000 tokens');

	await row.getByRole('button', { name: 'Index', exact: true }).click();
	await expect(question).toBeVisible();
	// Another model saved: the estimate no longer holds, so the question goes.
	await model.fill('mxbai-embed-large');
	await saveNewModel(page);
	await expect(question).toHaveCount(0);

	// A start the server refuses as stale shows why, and the new estimate.
	await row.getByRole('button', { name: 'Index', exact: true }).click();
	await expect(question).toBeVisible();
	await row.getByRole('button', { name: 'Index', exact: true }).click();
	await expect(row).toContainText('Your embeddings settings changed. Check the new estimate.');
	await expect(question).toBeVisible();
	expect(starts).toBe(1);
	expect(estimates).toBe(3);
});

// Round 14 review M2: a tab loaded before another tab's change does not put
// the old model back with an unrelated save.
test('an embeddings save from a tab loaded earlier keeps the model another tab saved', async ({
	page
}) => {
	await withDb((pool) => seedEmbeddingsUse(pool, false));
	await gotoReady(page, '/account/assistant');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = jsonb_set(llm_config, array['byProfile', embeddings_profile_id::text, 'model'], '"mxbai-embed-large"') where email = $1`,
			[EMAIL]
		)
	);
	const section = page.locator('#assistant-embeddings');
	await section.getByLabel('Use embeddings').check();
	const saved = await save(page, '#assistant-embeddings');
	// Only the edited field is posted, so the model another tab saved stays.
	expect(saved.request().postData()).not.toContain('embeddingsModel');
	await expect(section.getByLabel('Embeddings model', { exact: true })).toHaveValue(
		'mxbai-embed-large'
	);
});

// #2014: Done hands the change to the Models form, and Save posts only what
// was changed, so a tab loaded earlier does not put back the reply length
// another tab saved. Cancel discards the window's changes.
test('Tune changes wait for Save, which posts only them', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	await setPicks({ tuning: { chat: { maxTokens: 900, thinking: false } } });
	let posted = false;
	page.on('request', (request) => {
		if (/\?\/saveAssistantModels$/.test(request.url())) posted = true;
	});
	const tune = page.getByRole('button', { name: 'Tune Rubber duck' });
	const modal = page.getByRole('dialog', { name: 'Tune Rubber duck' });
	const summary = page
		.locator('.role-row')
		.filter({ hasText: 'Rubber duck' })
		.locator('.role-row-summary');
	// Cancel asks, and discards.
	await tune.click();
	await modal.getByRole('checkbox', { name: 'Use the endpoint default' }).uncheck();
	await modal.getByLabel('Temperature', { exact: true }).fill('0.7');
	await modal.getByRole('button', { name: 'Cancel' }).click();
	await confirmPrompt(page, 'Discard changes');
	await expect(modal).toBeHidden();
	await expect(summary).toHaveText('Defaults');
	// Done keeps the change on the page, not saved yet.
	await tune.click();
	await modal.getByRole('checkbox', { name: 'Use the endpoint default' }).uncheck();
	await modal.getByLabel('Temperature', { exact: true }).fill('0.4');
	await modal.getByRole('button', { name: 'Done' }).click();
	await expect(modal).toBeHidden();
	await expect(summary).toHaveText('Temperature 0.4 (not saved)');
	expect(posted).toBe(false);
	// Opened again, the window shows it.
	await tune.click();
	await expect(modal.getByLabel('Temperature', { exact: true })).toHaveValue('0.4');
	await modal.getByRole('button', { name: 'Done' }).click();
	const response = await save(page, '#assistant-models');
	expect(response.status()).toBe(200);
	const keys = [...new URLSearchParams(response.request().postData() ?? '').keys()];
	expect(keys.sort()).toEqual(['chat-temperature', 'shownProfile'].sort());
	await expect(page.locator('#assistant-models .fs-ok')).toHaveText('Saved.');
	expect((await storedPicks()).tuning?.chat).toEqual({
		maxTokens: 900,
		thinking: false,
		temperature: 0.4
	});
	await expect(summary).toHaveText('Thinking off, Temperature 0.4, 900 tokens');
});

// #2020: extra settings the server would refuse keep the Tune window open, so
// the value is still there to fix.
test('Tune stays open on extra settings the server would refuse', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	await page.getByRole('button', { name: 'Tune Rubber duck' }).click();
	const modal = page.getByRole('dialog', { name: 'Tune Rubber duck' });
	const extra = modal.getByLabel('Extra settings', { exact: true });
	let posted = false;
	page.on('request', (request) => {
		if (/\?\/saveAssistantModels$/.test(request.url())) posted = true;
	});
	for (const text of ['{"max_tokens": 500}', '[1]']) {
		await extra.fill(text);
		await modal.getByRole('button', { name: 'Done' }).click();
		await expect(modal).toBeVisible();
		expect(await extra.evaluate((box: HTMLTextAreaElement) => box.validity.valid)).toBe(false);
	}
	expect(posted).toBe(false);
	await extra.fill('{"top_p": 0.9}');
	await modal.getByRole('button', { name: 'Done' }).click();
	await expect(modal).toBeHidden();
	expect(posted).toBe(false);
	expect((await save(page, '#assistant-models')).status()).toBe(200);
});

test('a 409 shows a box toggled from its label as stored', async ({ page }) => {
	await seedEmbeddings();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	await embeddingsElsewhere();
	const enabled = section.getByRole('checkbox', { name: 'Use embeddings' });
	await section.getByText('Use embeddings', { exact: true }).click();
	await expect(enabled).not.toBeChecked();
	expect((await save(page, '#assistant-embeddings')).status()).toBe(409);
	await expect(section.getByLabel('Embeddings model', { exact: true })).toHaveValue('other-model');
	await expect(enabled).toBeChecked();
	const stored = await withDb((pool) =>
		pool.query<{ enabled: unknown }>(
			`select llm_config->'embeddings'->'enabled' as enabled from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].enabled).toBe(true);
});

// #2026: edits on the forms that belong to a connection go once the page
// shows another stored connection, however it learnt of it, so a later save
// cannot post them under the new one.
async function seedPicked() {
	await seed(PRICED);
	await setPicks({ models: { chat: 'priced-model' } });
}

// #2415: a save made for the connection the page showed is refused once
// another tab put the Assistant on another one; the form is built again from
// what is saved for that one.
test('a Models save refused with a 409 shows the picks of the connection in use', async ({
	page
}) => {
	await seedPicked();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-models');
	const pick = section.getByLabel('Reviewer model', { exact: true });
	await pick.selectOption('priced-model');
	await switchElsewhere();
	expect((await save(page, '#assistant-models')).status()).toBe(409);
	await expect(section.locator('.fs-error')).toContainText('another connection');
	await expect(section.getByLabel('Rubber duck model', { exact: true })).toHaveValue('');
	await expect(pick).toHaveValue('');
	await expect(section.getByRole('button', { name: 'Discard changes' })).toHaveCount(0);
	expect((await storedPicks()).models ?? {}).toEqual({});
});

// #2026, #2415: unsaved picks go once the page shows another connection in
// use, however it learnt of it, and the form says so.
test('another connection in use drops unsaved picks and says so', async ({ page }) => {
	await seedPicked();
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	await models.getByLabel('Reviewer model', { exact: true }).selectOption('priced-model');
	await switchElsewhere();
	const name = page.locator('#assistant-identity').getByLabel('Name', { exact: true });
	await name.fill('Moved');
	expect((await save(page, '#assistant-identity')).status()).toBe(200);
	await expect(models.locator('.fs-error')).toContainText(
		'Your unsaved changes to models and settings were dropped'
	);
	await expect(models.getByLabel('Reviewer model', { exact: true })).toHaveValue('');
	await expect(models.getByRole('button', { name: 'Discard changes' })).toHaveCount(0);
});

// A save shows its answer: a refusal keeps what was typed, and so does a save
// with no answer, which says to press Save again.
test('a refused or lost Endpoint save keeps what was typed', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-endpoint');
	const extra = section.getByLabel('Extra request settings', { exact: true });
	const cap = section.getByLabel('Spend cap per background run (USD)', { exact: true });
	await extra.fill('not json');
	await cap.fill('6');
	expect((await save(page, '#assistant-endpoint')).status()).toBe(400);
	await expect(section.locator('.fs-error')).toContainText('Extra settings must be a JSON object');
	await expect(extra).toHaveValue('not json');
	await expect(cap).toHaveValue('6');
	await extra.fill('{"top_p": 0.9}');
	await page.route(/\?\/saveAssistantEndpoint$/, (route) => route.abort(), { times: 1 });
	await section.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(section.locator('.fs-error')).toHaveText(
		'May not have been saved. Check your connection and press Save again.'
	);
	await expect(extra).toHaveValue('{"top_p": 0.9}');
	await expect(cap).toHaveValue('6');
	const saved = await save(page, '#assistant-endpoint');
	expect(saved.status()).toBe(200);
	const body = new URLSearchParams(saved.request().postData() ?? '');
	expect(body.get('spendCapUsd')).toBe('6');
	expect(body.has('toolCallLimit')).toBe(false);
	await expect(section.locator('.fs-ok')).toHaveText('Saved.');
	await expect(section.getByRole('button', { name: 'Discard changes' })).toHaveCount(0);
	// The cap is the Assistant's, the extra settings the connection's.
	const stored = await withDb((pool) =>
		pool.query<{ cap: number; extra: unknown }>(
			`select (u.llm_config->>'spendCapUsd')::float as cap, p.settings->'extraParams' as extra
			 from users u join connection_profiles p on p.id = u.assistant_profile_id where u.email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0]).toEqual({ cap: 6, extra: { top_p: 0.9 } });
});

// Two connections, the first in use; embeddingsElsewhere puts the second in use
// as another tab would.
async function seedEmbeddings() {
	await withDb((pool) =>
		seedEmbeddingsUse(pool, true, [
			{ endpoint: 'http://localhost:11434/v1', model: 'nomic-embed-text' },
			{ endpoint: 'http://other-tab.local/v1', model: 'other-model' }
		])
	);
}
const embeddingsElsewhere = () =>
	withDb((pool) =>
		pool.query(
			`update users set embeddings_profile_id = (select id from connection_profiles cp where cp.user_id = users.id and cp.name = 'Embeddings 2') where email = $1`,
			[EMAIL]
		)
	);

test('an Embeddings save refused with a 409 shows the stored model', async ({ page }) => {
	await seedEmbeddings();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	await embeddingsElsewhere();
	const model = section.getByLabel('Embeddings model', { exact: true });
	await model.fill('mxbai-embed-large');
	expect((await saveNewModel(page)).status()).toBe(409);
	await expect(model).toHaveValue('other-model');
});

// Leaving with changes not saved asks first, and Cancel stays.
test('leaving the page with unsaved changes asks first and saves nothing', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account');
	// In the app, so Back is the app's own navigation.
	await page.locator('.admin-nav').getByRole('link', { name: 'Assistant' }).click();
	await expect(page).toHaveURL(/\/account\/assistant$/);
	let posted = false;
	page.on('request', (request) => {
		if (request.method() === 'POST') posted = true;
	});
	const name = page.locator('#assistant-identity').getByLabel('Name', { exact: true });
	await name.fill('Unsaved');
	await page.locator('.admin-nav').getByRole('link', { name: 'Display', exact: true }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
	await expect(page).toHaveURL(/\/account\/assistant$/);
	await expect(name).toHaveValue('Unsaved');
	// A Tune window holding changes counts too.
	await page
		.locator('#assistant-identity')
		.getByRole('button', { name: 'Discard changes' })
		.click();
	await page.getByRole('button', { name: 'Tune Rubber duck' }).click();
	const modal = page.getByRole('dialog', { name: 'Tune Rubber duck' });
	await modal.getByRole('checkbox', { name: 'Use the endpoint default' }).uncheck();
	await page.evaluate(() => history.back());
	await confirmPrompt(page, 'Leave without saving');
	await expect(page).toHaveURL(/\/account$/);
	expect(posted).toBe(false);
	expect((await storedPicks()).tuning ?? null).toBeNull();
});

// Review of #2036: filtering the model list never drops a pick not saved yet.
test('a pick hidden by the model filter stays picked and is saved', async ({ page }) => {
	await seed(
		Object.fromEntries(
			[
				...Array.from({ length: 12 }, (_, i) => `claude-${i}`),
				...Array.from({ length: 12 }, (_, i) => `gpt-${i}`)
			].map((id) => [id, { prompt: 0.000001, completion: 0.000002 }])
		)
	);
	await setPicks({ models: { chat: 'stored-model' } });
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	const filter = models.getByLabel('Filter models', { exact: true });
	const pick = models.getByLabel('Rubber duck model', { exact: true });
	await filter.fill('claude');
	await pick.selectOption('claude-3');
	await filter.fill('gpt');
	await expect(pick).toHaveValue('claude-3');
	await filter.fill('');
	await expect(pick).toHaveValue('claude-3');
	const saved = await save(page, '#assistant-models');
	expect(new URLSearchParams(saved.request().postData() ?? '').get('chat')).toBe('claude-3');
	expect((await storedPicks()).models?.chat).toBe('claude-3');
});

// Review of #2036: Enter in a text box saves the form, never a test or a
// discovery.
test('Enter in a text box saves its form', async ({ page }) => {
	await seedPicked();
	// The model as stored, so its save asks nothing.
	await withDb((pool) => seedEmbeddingsUse(pool, false));
	await gotoReady(page, '/account/assistant');
	const posts: string[] = [];
	page.on('request', (request) => {
		if (request.method() === 'POST') posts.push(new URL(request.url()).search);
	});
	for (const [section, label, value, action] of [
		['#assistant-endpoint', 'Spend cap per background run (USD)', '3', 'saveAssistantEndpoint'],
		['#assistant-embeddings', 'Embeddings model', 'nomic-embed-text', 'saveEmbeddings']
	] as const) {
		const box = page.locator(section).getByLabel(label, { exact: true });
		await box.fill(value);
		const answered = page.waitForResponse((response) => response.url().endsWith(`?/${action}`));
		await box.press('Enter');
		expect((await answered).status()).toBe(200);
		await expect(page.locator(section).locator('.fs-ok')).toHaveText('Saved.');
	}
	expect(posts).toEqual(['?/saveAssistantEndpoint', '?/saveEmbeddings']);
});

// Review round 19 (#2037): an unsaved pick stays listed and picked when a
// reload takes away the stored pick it was listed for.
test('an unsaved pick stays picked when another tab changes the role it was listed for', async ({
	page
}) => {
	await seed();
	await setPicks({ models: { reviewer: 'model-s' } });
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	const chat = models.getByLabel('Rubber duck model', { exact: true });
	await chat.selectOption('model-s');
	await setPicks({ models: { reviewer: 'model-t' } });
	const name = page.locator('#assistant-identity').getByLabel('Name', { exact: true });
	await name.fill('Reloads');
	await save(page, '#assistant-identity');
	await expect(models.locator('option[value="model-t"]').first()).toBeAttached();
	await expect(chat).toHaveValue('model-s');
	await expect(models.getByRole('button', { name: 'Discard changes' })).toBeVisible();
	const sent = await save(page, '#assistant-models');
	expect(new URLSearchParams(sent.request().postData() ?? '').get('chat')).toBe('model-s');
	await expect(models.locator('.fs-ok')).toHaveText('Saved.');
});

// #2037: Enter in the model filter narrows the list and saves nothing.
test('Enter in the model filter does not save the form', async ({ page }) => {
	await seed(
		Object.fromEntries(
			Array.from({ length: 24 }, (_, i) => [`model-${i}`, { prompt: 0.000001, completion: 0 }])
		)
	);
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	let saved = false;
	page.on('request', (request) => {
		if (/\?\/saveAssistantModels$/.test(request.url())) saved = true;
	});
	const filter = models.getByLabel('Filter models', { exact: true });
	await filter.fill('model-1');
	await filter.press('Enter');
	await expect(filter).toHaveValue('model-1');
	await expect(models.locator('.fs-ok')).toHaveCount(0);
	expect(saved).toBe(false);
});

// #2037: a save with no answer may have landed, so Discard shows what is
// stored now.
test('Discard after a save with no answer shows what is stored', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-endpoint');
	const cap = section.getByLabel('Spend cap per background run (USD)', { exact: true });
	await cap.fill('7');
	// The save reaches the server, and its answer is lost.
	await page.route(
		/\?\/saveAssistantEndpoint$/,
		async (route) => {
			await route.fetch();
			await route.abort();
		},
		{ times: 1 }
	);
	await section.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(section.locator('.fs-error')).toHaveText(
		'May not have been saved. Check your connection and press Save again.'
	);
	await section.getByRole('button', { name: 'Discard changes' }).click();
	await expect(section.getByRole('button', { name: 'Discard changes' })).toHaveCount(0);
	await expect(cap).toHaveValue('7');
});

// #2224: the Assistant page links to the Usage page, whose lists page apart.
test('the Usage page pages through older requests', async ({ page }) => {
	await seed();
	await withDb((pool) =>
		pool.query(
			`insert into assistant_usage (user_id, role, model, prompt_tokens, completion_tokens, created_at)
			 select u.id, 'chat', 'paged-model', 10, 10, now() - (n || ' minutes')::interval
			 from users u, generate_series(1, 51) n where u.email = $1`,
			[EMAIL]
		)
	);
	await gotoReady(page, '/account/assistant');
	await page
		.locator('.admin-section.active')
		.getByRole('link', { name: 'Usage', exact: true })
		.click();
	await expect(page).toHaveURL(/\/account\/usage$/);
	const usage = page.locator('#usage-assistant');
	await expect(usage.locator('.list-row')).toHaveCount(50);
	await expect(usage.getByText(/Last 30 days: 51 requests/)).toBeVisible();
	await usage.getByRole('link', { name: 'Older Assistant requests', exact: true }).click();
	await expect(page).toHaveURL(/\/account\/usage\?assistant=1#usage-assistant$/);
	await expect(usage.locator('.list-row')).toHaveCount(1);
	await usage.getByRole('link', { name: 'Newer Assistant requests', exact: true }).click();
	await expect(page).toHaveURL(/\/account\/usage#usage-assistant$/);
	await expect(usage.locator('.list-row')).toHaveCount(50);
});

// #2262: paging one source keeps the page the other source is on.
test('paging one Usage source keeps the other source on its page', async ({ page }) => {
	await seed();
	await withDb((pool) =>
		pool.query(
			`insert into assistant_usage (user_id, role, model, prompt_tokens, completion_tokens, created_at)
			 select u.id, r.role, 'paged-model', 10, 10, now() - (n || ' minutes')::interval
			 from users u, generate_series(1, 51) n, (values ('chat'), ('embeddings')) r(role)
			 where u.email = $1`,
			[EMAIL]
		)
	);
	try {
		await gotoReady(page, '/account/usage?embeddings=1');
		const embeddings = page.locator('#usage-embeddings');
		await expect(embeddings.locator('.list-row')).toHaveCount(1);
		await page
			.locator('#usage-assistant')
			.getByRole('link', { name: 'Older Assistant requests', exact: true })
			.click();
		await expect(page).toHaveURL(/[?&]assistant=1(&|#)/);
		expect(new URL(page.url()).searchParams.get('embeddings')).toBe('1');
		await expect(page.locator('#usage-assistant .list-row')).toHaveCount(1);
		await expect(embeddings.locator('.list-row')).toHaveCount(1);
		await expect(
			embeddings.getByRole('link', { name: 'Newer Embeddings requests', exact: true })
		).toBeVisible();
	} finally {
		await withDb((pool) =>
			pool.query(
				`delete from assistant_usage where user_id = (select id from users where email = $1)`,
				[EMAIL]
			)
		);
	}
});

// #2224: the link to Usage leaves the Assistant page, so unsaved changes ask first.
test('the Usage link asks before leaving unsaved changes', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const name = page.locator('#assistant-identity').getByLabel('Name', { exact: true });
	await name.fill('Unsaved');
	await page
		.locator('.admin-section.active')
		.getByRole('link', { name: 'Usage', exact: true })
		.click();
	await expect(page.getByRole('alertdialog')).toContainText('Leave without saving?');
	await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
	await expect(page).toHaveURL(/\/account\/assistant$/);
	await expect(name).toHaveValue('Unsaved');
	await page
		.locator('.admin-section.active')
		.getByRole('link', { name: 'Usage', exact: true })
		.click();
	await confirmPrompt(page, 'Leave without saving');
	await expect(page).toHaveURL(/\/account\/usage$/);
});

// #2224: embeddings requests list on their own, priced at the stored price.
test('the Usage page lists an embeddings request under Embeddings', async ({ page }) => {
	await seed();
	await withDb((pool) =>
		pool.query(
			`insert into assistant_usage (user_id, role, provider, model, prompt_tokens, price)
			 select id, 'embeddings', 'openai', 'embed-model', 500000, $2::jsonb from users where email = $1`,
			[EMAIL, JSON.stringify({ prompt: 0.0000001, completion: 0 })]
		)
	);
	await gotoReady(page, '/account/usage');
	const embeddings = page.locator('#usage-embeddings');
	const row = embeddings.locator('.list-row').filter({ hasText: 'embed-model' });
	// 500,000 tokens at $0.10 per million.
	await expect(row.locator('.list-sub')).toContainText('Embeddings - 500,000 tokens');
	await expect(row.locator('.list-sub')).toContainText('about $0.0500');
	await expect(embeddings.getByText(/Last 30 days: 1 request,/)).toContainText('about $0.05');
	await expect(page.locator('#usage-assistant')).toContainText(
		'Requests show here once the Assistant sends one.'
	);
});

// Leaving while a save is still under way discards once it ends: a save that
// is lost leaves no edit behind in the hidden section.
test('leaving during a save discards once the save ends', async ({ page }) => {
	await seed();
	await withDb(async (pool) => {
		await pool.query(
			`delete from connection_profiles where type = 'narration'
			   and user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		await pool.query(
			`with made as (
			   insert into connection_profiles (type, user_id, name, provider, endpoint)
			   select 'narration', id, 'Voice', 'elevenlabs', 'https://api.elevenlabs.io'
			   from users where email = $1 returning id, user_id)
			 update users u set narration_profile_id = made.id from made where u.id = made.user_id`,
			[EMAIL]
		);
	});
	await gotoReady(page, '/account/voice');
	const nav = page.locator('.admin-nav');
	const voice = page.locator('#voice-service');
	const cap = voice.getByLabel('Monthly spend cap (USD)');
	const savedCap = await cap.inputValue();
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route(/\?\/saveVoice$/, async (route) => {
		await held;
		await route.abort();
	});
	await cap.fill('0.3');
	await voice.getByRole('button', { name: 'Save' }).click();
	await expect(voice.getByRole('button', { name: 'Saving...' })).toBeVisible();
	await nav.getByRole('link', { name: 'Display', exact: true }).click();
	await confirmPrompt(page, 'Leave without saving');
	await expect(page).toHaveURL(/\/account\/display$/);
	release();
	await nav.getByRole('link', { name: 'Voice', exact: true }).click();
	await expect(page).toHaveURL(/\/account\/voice$/);
	await expect(cap).toHaveValue(savedCap);
	await expect(voice.getByRole('button', { name: 'Discard changes' })).toHaveCount(0);
});

test('leaving a section without saving drops its changes, and Cancel keeps them', async ({
	page
}) => {
	await seed();
	// A Voice connection in use, so the Voice form shows.
	await withDb(async (pool) => {
		await pool.query(
			`delete from connection_profiles where type = 'narration'
			   and user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		await pool.query(
			`with made as (
			   insert into connection_profiles (type, user_id, name, provider, endpoint)
			   select 'narration', id, 'Voice', 'elevenlabs', 'https://api.elevenlabs.io'
			   from users where email = $1 returning id, user_id)
			 update users u set narration_profile_id = made.id from made where u.id = made.user_id`,
			[EMAIL]
		);
	});
	await gotoReady(page, '/account/assistant');
	const nav = page.locator('.admin-nav');
	const prompt = page.getByRole('alertdialog');
	const name = page.locator('#assistant-identity').getByLabel('Name', { exact: true });
	const savedName = await name.inputValue();
	await name.fill('Unsaved');
	// The sections stay mounted, but leaving one without saving drops its
	// edits, so none linger hidden (or hold a connection change, #2607).
	await nav.getByRole('link', { name: 'Voice', exact: true }).click();
	await confirmPrompt(page, 'Leave without saving');
	await expect(page).toHaveURL(/\/account\/voice$/);
	await expect(name).toHaveValue(savedName);
	const cap = page.locator('#voice-service').getByLabel('Monthly spend cap (USD)');
	const savedCap = await cap.inputValue();
	await cap.fill('0.2');

	// Cancel stays with the changes.
	await nav.getByRole('link', { name: 'Display', exact: true }).click();
	await expect(prompt).toHaveCount(1);
	await prompt.getByRole('button', { name: 'Cancel' }).click();
	await expect(prompt).toHaveCount(0);
	await expect(page).toHaveURL(/\/account\/voice$/);
	await expect(cap).toHaveValue('0.2');

	// A Cancel leaves nothing confirmed: the next try asks again, once.
	await nav.getByRole('link', { name: 'Display', exact: true }).click();
	await expect(prompt).toHaveCount(1);
	await confirmPrompt(page, 'Leave without saving');
	await expect(page).toHaveURL(/\/account\/display$/);
	await expect(prompt).toHaveCount(0);
	await nav.getByRole('link', { name: 'Voice', exact: true }).click();
	await expect(page).toHaveURL(/\/account\/voice$/);
	await expect(cap).toHaveValue(savedCap);
});
