import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { e2eDatabaseUrl } from './database';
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

async function withDb<T>(run: (pool: pg.Pool) => Promise<T>): Promise<T> {
	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl(), max: 1 });
	try {
		return await run(pool);
	} finally {
		await pool.end();
	}
}

// A custom endpoint with no key and no model picks, the given typed prices,
// and no usage rows.
async function seed(modelPricingManual: Record<string, unknown> = {}) {
	await withDb(async (pool) => {
		await pool.query(`update users set llm_config = $2 where email = $1`, [
			EMAIL,
			JSON.stringify({ enabled: true, provider: 'custom', endpoint: ENDPOINT, modelPricingManual })
		]);
		await pool.query(
			`delete from assistant_usage where user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		// Models a failed run left on a universe or story would make every
		// provider switch ask first on the retry.
		for (const table of ['universes', 'stories']) {
			await pool.query(
				`update ${table} set llm_config = llm_config - 'models'
				 where owner_id = (select id from users where email = $1) and llm_config ? 'models'`,
				[EMAIL]
			);
		}
	});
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

test('moving the endpoint to another server clears typed prices and says so', async ({ page }) => {
	await seed(PRICED);
	await gotoReady(page, '/account/assistant');

	const urlField = page.getByLabel('Base URL', { exact: true });
	await expect(urlField).toHaveValue(ENDPOINT);
	await urlField.fill('http://other.local:11434/v1');
	await urlField.blur();
	const prompt = page.getByRole('alertdialog');
	await expect(prompt).toContainText('This clears the prices you typed.');
	const saved = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await confirmPrompt(page, 'Change base URL');
	await saved;
	await expect(
		page.getByText(
			'The prices you typed for priced-model were cleared because the endpoint changed.'
		)
	).toBeVisible();

	const left = await withDb(async (pool) => {
		const { rows } = await pool.query<{ prices: unknown }>(
			`select llm_config->'modelPricingManual' as prices from users where email = $1`,
			[EMAIL]
		);
		return rows[0].prices;
	});
	expect(left ?? {}).toEqual({});
});

// The provider and base URL change on their own, never with a save of the
// rest of the form, which waits while the change is on its way.
test('a provider switch posts only the connection, and the form waits for it', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-endpoint');
	const provider = section.getByLabel('Provider', { exact: true });
	let release: () => void = () => {};
	await page.route(/\?\/switchAssistantConnection$/, async (route) => {
		await new Promise<void>((resolve) => (release = resolve));
		await route.continue();
	});
	const posted = page.waitForRequest(/\?\/switchAssistantConnection$/);
	await provider.selectOption('openai');
	const body = (await posted).postData() ?? '';
	expect(body).toContain('openai');
	expect(body).not.toContain('spendCapUsd');
	expect(body).not.toContain('apiKey');
	// The rest of the form, and the Models form, cannot be changed meanwhile.
	await expect(section.locator('.settings-wait')).toHaveAttribute('inert', '');
	await expect(page.locator('#assistant-models .settings-wait')).toHaveAttribute('inert', '');
	await expect(provider).toBeDisabled();
	const answered = page.waitForResponse(/\?\/switchAssistantConnection$/);
	release();
	await answered;
	await expect(section.locator('.settings-wait')).not.toHaveAttribute('inert', '');
	await expect(provider).toHaveValue('openai');
	await expect(section.getByLabel('Base URL', { exact: true })).toHaveValue(
		'https://api.openai.com/v1'
	);
	const stored = await withDb((pool) =>
		pool.query<{ provider: string }>(
			`select llm_config->>'provider' as provider from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].provider).toBe('openai');
});

test('a new base URL applies when the box is left, and Cancel puts the old one back', async ({
	page
}) => {
	await seed();
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || jsonb_build_object('apiKeyEnc', 'x') where email = $1`,
			[EMAIL]
		)
	);
	await gotoReady(page, '/account/assistant');
	const url = page.getByLabel('Base URL', { exact: true });
	const prompt = page.getByRole('alertdialog');
	// Another server would get no key, so it asks first.
	await url.fill('http://moved.local:11434/v1');
	await url.press('Enter');
	await expect(prompt).toContainText('This clears your API key.');
	await prompt.getByRole('button', { name: 'Cancel' }).click();
	await expect(url).toHaveValue(ENDPOINT);
	// Text that is not a URL is refused, and stays in the box to correct.
	const refused = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await url.fill('not a url');
	await url.blur();
	await refused;
	await expect(page.locator('#assistant-endpoint .fs-error')).toContainText(
		'Enter a valid endpoint URL.'
	);
	await expect(url).toHaveValue('not a url');
	// The same server on another path keeps the key, so it does not ask.
	const saved = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await url.fill('http://ollama.local:11434/v2');
	await url.blur();
	await saved;
	await expect(prompt).toHaveCount(0);
	await expect(url).toHaveValue('http://ollama.local:11434/v2');
	const stored = await withDb((pool) =>
		pool.query<{ endpoint: string; key: string | null }>(
			`select llm_config->>'endpoint' as endpoint, llm_config->>'apiKeyEnc' as key from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0]).toEqual({ endpoint: 'http://ollama.local:11434/v2', key: 'x' });
});

// The key saved for one embeddings server stays with it: another provider
// does not get it, and it is in use again back on its server.
test('an embeddings key stays with the server it was saved for (#1976)', async ({ page }) => {
	await withDb((pool) =>
		pool.query(`update users set llm_config = $2 where email = $1`, [
			EMAIL,
			JSON.stringify({
				enabled: true,
				provider: 'custom',
				endpoint: ENDPOINT,
				embeddings: { enabled: false, provider: 'custom', endpoint: 'http://localhost:11434/v1' }
			})
		])
	);
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	const key = section.getByLabel('Embeddings API key', { exact: true });
	const provider = section.getByLabel('Embeddings provider', { exact: true });
	const saved = 'Saved. Leave blank to keep it.';
	await key.fill('sk-local');
	await save(page, '#assistant-embeddings');
	await expect(key).toHaveAttribute('placeholder', saved);

	const switched = page.waitForResponse(/\?\/switchEmbeddingsConnection$/);
	await provider.selectOption('openai');
	await switched;
	await expect(key).not.toHaveAttribute('placeholder', saved);
	// Back to custom, the base URL it had is put back (#2008), and the key is
	// for that server.
	const back = page.waitForResponse(/\?\/switchEmbeddingsConnection$/);
	await provider.selectOption('custom');
	expect((await back).request().postData()).toContain('http://localhost:11434/v1');
	const url = section.getByLabel('Embeddings base URL', { exact: true });
	await expect(url).toHaveValue('http://localhost:11434/v1');
	await expect(key).toHaveAttribute('placeholder', saved);
});

// #2003: with the base URL box emptied, a new one is judged against the
// server set before, as the save does, so a price it would clear is asked about.
test('an embeddings base URL entered after the box was emptied asks before clearing the price', async ({
	page
}) => {
	await withDb((pool) =>
		pool.query(`update users set llm_config = $2 where email = $1`, [
			EMAIL,
			JSON.stringify({
				enabled: true,
				provider: 'custom',
				endpoint: ENDPOINT,
				embeddings: {
					enabled: false,
					provider: 'custom',
					endpoint: '',
					lastServer: 'custom http://localhost:11434',
					pricePerToken: 0.00000002
				}
			})
		])
	);
	await gotoReady(page, '/account/assistant');
	const url = page.locator('#assistant-embeddings').getByLabel('Embeddings base URL', {
		exact: true
	});
	const prompt = page.getByRole('alertdialog');
	await url.fill('http://other-server:11434/v1');
	await url.blur();
	await expect(prompt).toContainText('This clears the price you typed.');
	await prompt.getByRole('button', { name: 'Cancel' }).click();
	await expect(url).toHaveValue('');
	// The server it was on before asks nothing.
	const saved = page.waitForResponse(/\?\/switchEmbeddingsConnection$/);
	await url.fill('http://localhost:11434/v2');
	await url.blur();
	await saved;
	await expect(prompt).toHaveCount(0);
});

// Discover models saves nothing, so it leaves unsaved prices in their boxes
// for Save to post.
test('Discover models leaves unsaved prices for Save', async ({ page }) => {
	await seedPicked();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-models');
	const priceIn = section.getByLabel('priced-model price per million tokens sent, in dollars');
	const priceOut = section.getByLabel('priced-model price per million tokens received, in dollars');
	const posts: string[] = [];
	page.on('request', (request) => {
		if (request.method() === 'POST') posts.push(new URL(request.url()).search);
	});
	await priceIn.fill('2');
	await priceOut.fill('10');
	const discovered = page.waitForResponse(/\?\/discoverAssistantModels$/);
	await section.getByRole('button', { name: 'Discover models' }).click();
	await discovered;
	// Nothing listens at the endpoint, so Discover says why it found nothing.
	await expect(section.locator('.fs-error')).toBeVisible();
	expect(posts).toEqual(['?/discoverAssistantModels']);
	await expect(priceIn).toHaveValue('2');
	await expect(priceOut).toHaveValue('10');
	const saved = await save(page, '#assistant-models');
	expect(saved.request().postData()).toContain('price-in-priced-model=2');
	await page.reload();
	await expect(priceIn).toHaveValue('2');
	await expect(priceOut).toHaveValue('10');
});

test('switching provider asks first when only typed prices would be lost', async ({ page }) => {
	await seed(PRICED);
	await gotoReady(page, '/account/assistant');
	const provider = page.getByLabel('Provider', { exact: true });

	// No key and no model picks: the typed prices alone make it ask.
	await provider.selectOption('anthropic');
	const prompt = page.getByRole('alertdialog');
	await expect(prompt).toContainText('This clears the prices you typed.');
	await prompt.getByRole('button', { name: 'Cancel' }).click();
	await expect(prompt).toBeHidden();
	await expect(provider).toHaveValue('custom');

	const saved = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await provider.selectOption('anthropic');
	await confirmPrompt(page, 'Switch provider');
	await saved;
	await page.reload();
	await expect(provider).toHaveValue('anthropic');
});

// #2006: a switch also clears the models chosen on universes and stories and
// the extra request settings, so those alone make it ask, and the reply names them.
test('switching provider asks first when only universe choices and extra settings would be lost', async ({
	page
}) => {
	await seed();
	const universeId = await withDb(async (pool) => {
		const { rows } = await pool.query<{ id: string }>(
			`update users set llm_config = llm_config || $2::jsonb where email = $1 returning id`,
			[EMAIL, JSON.stringify({ tuning: { chat: { extraParams: { top_k: 20 } } } })]
		);
		const name = `Chosen ${Date.now()}`;
		const universe = await pool.query<{ id: string }>(
			`insert into universes (owner_id, name, slug, llm_config) values ($1, $2, $3, $4) returning id`,
			[
				rows[0].id,
				name,
				name.toLowerCase().replace(/\s+/g, '-'),
				JSON.stringify({ models: { chat: 'universe-model' } })
			]
		);
		return universe.rows[0].id;
	});
	await gotoReady(page, '/account/assistant');
	const provider = page.getByLabel('Provider', { exact: true });
	await provider.selectOption('openai');
	await expect(page.getByRole('alertdialog')).toContainText(
		'This clears the models chosen for your universes and stories, and your extra request settings.'
	);
	const saved = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await confirmPrompt(page, 'Switch provider');
	await saved;
	await expect(page.locator('#assistant-endpoint .fs-ok')).toContainText(
		'The models chosen for your universes and stories, and your extra request settings were cleared'
	);
	// Only the universe this test made: a bare delete of every universe the
	// user owns fails on one another test (or an earlier attempt) gave
	// characters, which reference it (#2237).
	await withDb((pool) => pool.query(`delete from universes where id = $1`, [universeId]));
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
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	const url = section.getByLabel('Embeddings base URL', { exact: true });
	const model = section.getByLabel('Embeddings model', { exact: true });
	const price = section.getByLabel('Embeddings price per million tokens (USD)', { exact: true });
	const enabled = section.getByLabel('Use embeddings');
	const moved = page.waitForResponse(/\?\/switchEmbeddingsConnection$/);
	await url.fill('http://localhost:11434/v1');
	await url.blur();
	await moved;
	await expect(section.locator('.settings-wait').first()).not.toHaveAttribute('inert', '');
	await model.fill('nomic-embed-text');
	await price.fill('0');
	await enabled.check();
	const saved = await save(page, '#assistant-embeddings');
	expect(saved.status()).toBe(200);
	await expect(section.locator('.fs-ok')).toBeVisible();

	await page.reload();
	await expect(enabled).toBeChecked();
	await expect(url).toHaveValue('http://localhost:11434/v1');
	await expect(model).toHaveValue('nomic-embed-text');
	await expect(price).toHaveValue('0');
	await expect(page.getByLabel('Base URL', { exact: true })).toHaveValue(ENDPOINT);
});

test('the search index list reloads when indexing found running after a reload ends', async ({
	page
}) => {
	const { universeId, universeName } = await withDb(async (pool) => {
		const { rows } = await pool.query<{ id: string }>(
			`update users set llm_config = $2 where email = $1 returning id`,
			[
				EMAIL,
				JSON.stringify({
					enabled: true,
					provider: 'custom',
					endpoint: ENDPOINT,
					// Off, so the e2e worker never runs upkeep on this index (it
					// would fail against no server and hand the universe back).
					embeddings: {
						enabled: false,
						provider: 'custom',
						endpoint: 'http://localhost:11434/v1',
						model: 'nomic-embed-text'
					}
				})
			]
		);
		const ownerId = rows[0].id;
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

test('moving embeddings to another server keeps the search index and says it needs indexing again (#1917)', async ({
	page
}) => {
	const universeName = await withDb(async (pool) => {
		const { rows } = await pool.query<{ id: string }>(
			`update users set llm_config = $2 where email = $1 returning id`,
			[
				EMAIL,
				JSON.stringify({
					enabled: true,
					provider: 'custom',
					endpoint: ENDPOINT,
					embeddings: {
						enabled: true,
						provider: 'custom',
						endpoint: 'http://localhost:11434/v1',
						model: 'nomic-embed-text'
					}
				})
			]
		);
		const ownerId = rows[0].id;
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
	const url = section.getByLabel('Embeddings base URL', { exact: true });
	const prompt = page.getByRole('alertdialog');
	const row = page
		.locator('#assistant-embeddings-index .list-row')
		.filter({ has: page.locator('.list-title', { hasText: universeName }) });

	// The same machine under another name is another server. It saves without
	// asking, and the index reads as made with another server.
	const saved = page.waitForResponse(/\?\/switchEmbeddingsConnection$/);
	await url.fill('http://127.0.0.1:11434/v1');
	await url.blur();
	await saved;
	await expect(section.locator('.fs-ok')).toContainText(
		'Your search index was made with the previous model or server.'
	);
	await expect(prompt).toHaveCount(0);
	await expect(row.locator('.list-sub')).toContainText('another embeddings model or server');

	// Back on the old server it is current again.
	const back = page.waitForResponse(/\?\/switchEmbeddingsConnection$/);
	await url.fill('http://localhost:11434/v1');
	await url.blur();
	await back;
	await expect(row.locator('.list-sub')).not.toContainText('another embeddings model or server');

	// A provider switch asks only about the model name it clears.
	await section.getByLabel('Embeddings provider').selectOption('openai');
	await expect(prompt).toContainText('This clears the model name.');
	const switched = page.waitForResponse(/\?\/switchEmbeddingsConnection$/);
	await confirmPrompt(page, 'Switch provider');
	await switched;
	await expect(section.locator('.fs-ok')).toContainText('The model name was cleared');
	await expect(row.locator('.list-sub')).toContainText('another embeddings model or server');
});

// The switch clears the model and the price on the server, and nothing else
// on the form can be changed while it is on its way (#1951).
test('the embeddings form waits while a provider switch is on its way, and the switch clears the model and price', async ({
	page
}) => {
	await withDb((pool) =>
		pool.query(`update users set llm_config = $2 where email = $1`, [
			EMAIL,
			JSON.stringify({
				enabled: true,
				provider: 'custom',
				endpoint: ENDPOINT,
				embeddings: {
					enabled: false,
					provider: 'custom',
					endpoint: 'http://localhost:11434/v1',
					model: 'nomic-embed-text',
					pricePerToken: 0.00000002
				}
			})
		])
	);
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	let release: () => void = () => {};
	await page.route(/\?\/switchEmbeddingsConnection$/, async (route) => {
		await new Promise<void>((resolve) => (release = resolve));
		await route.continue();
	});
	const posted = page.waitForRequest(/\?\/switchEmbeddingsConnection$/);
	await section.getByLabel('Embeddings provider').selectOption('openai');
	await confirmPrompt(page, 'Switch provider');
	await posted;
	const waiting = section.locator('.settings-wait');
	await expect(waiting.first()).toHaveAttribute('inert', '');
	await expect(waiting.last()).toHaveAttribute('inert', '');
	const answered = page.waitForResponse(/\?\/switchEmbeddingsConnection$/);
	release();
	await answered;
	await expect(waiting.last()).not.toHaveAttribute('inert', '');
	await expect(section.getByLabel('Embeddings model', { exact: true })).toHaveValue('');
	await expect(section.getByLabel(/Embeddings price/)).toHaveValue('');
	const stored = await withDb((pool) =>
		pool.query<{ embeddings: Record<string, unknown> }>(
			`select llm_config->'embeddings' as embeddings from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].embeddings).toMatchObject({ provider: 'openai', model: '' });
	expect(stored.rows[0].embeddings.pricePerToken).toBeUndefined();
});

// A switch that fails changes nothing: the form shows the stored provider,
// model and price again (#1958).
test('a failed embeddings provider switch leaves the provider, model and price as they were', async ({
	page
}) => {
	await withDb((pool) =>
		pool.query(`update users set llm_config = $2 where email = $1`, [
			EMAIL,
			JSON.stringify({
				enabled: true,
				provider: 'custom',
				endpoint: ENDPOINT,
				embeddings: {
					enabled: false,
					provider: 'custom',
					endpoint: 'http://localhost:11434/v1',
					model: 'nomic-embed-text',
					pricePerToken: 0.00000002
				}
			})
		])
	);
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	await page.route(
		/\?\/switchEmbeddingsConnection$/,
		(route) => route.fulfill({ status: 502, body: '' }),
		{ times: 1 }
	);
	const failed = page.waitForResponse(/\?\/switchEmbeddingsConnection$/);
	await section.getByLabel('Embeddings provider').selectOption('openai');
	await confirmPrompt(page, 'Switch provider');
	await failed;
	await expect(section.locator('.fs-error')).toBeVisible();
	await expect(section.getByLabel('Embeddings provider')).toHaveValue('custom');
	await expect(section.getByLabel('Embeddings model', { exact: true })).toHaveValue(
		'nomic-embed-text'
	);
	await expect(section.getByLabel(/Embeddings price/)).toHaveValue('0.02');
	const stored = await withDb((pool) =>
		pool.query<{ embeddings: Record<string, unknown> }>(
			`select llm_config->'embeddings' as embeddings from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].embeddings).toMatchObject({
		provider: 'custom',
		model: 'nomic-embed-text',
		pricePerToken: 0.00000002
	});
});

test('the index question closes when the embeddings settings change, and a stale start asks again (#1942)', async ({
	page
}) => {
	const universeName = await withDb(async (pool) => {
		const { rows } = await pool.query<{ id: string }>(
			`update users set llm_config = $2 where email = $1 returning id`,
			[
				EMAIL,
				JSON.stringify({
					enabled: true,
					provider: 'custom',
					endpoint: ENDPOINT,
					embeddings: {
						enabled: true,
						provider: 'custom',
						endpoint: 'http://localhost:11434/v1',
						model: 'nomic-embed-text'
					}
				})
			]
		);
		const name = `Asked ${Date.now()}`;
		const universe = await pool.query<{ id: string }>(
			`insert into universes (owner_id, name, slug) values ($1, $2, $3) returning id`,
			[rows[0].id, name, name.toLowerCase().replace(/\s+/g, '-')]
		);
		await pool.query(
			`insert into stories (universe_id, owner_id, title, slug) values ($1, $2, 'Tides', $3)`,
			[universe.rows[0].id, rows[0].id, `tides-${Date.now()}`]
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
	await save(page, '#assistant-embeddings');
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

for (const form of [
	{
		name: 'Assistant',
		action: /\?\/saveAssistantEndpoint$/,
		switchAction: /\?\/switchAssistantConnection$/,
		key: 'API key',
		provider: 'Provider',
		section: '#assistant-endpoint',
		// Another tab's switch to OpenAI.
		switchElsewhere: `update users set llm_config = llm_config || '{"provider":"openai","endpoint":"https://api.openai.com/v1"}'::jsonb where email = $1`,
		stored: `select llm_config->>'provider' as provider, llm_config->>'apiKeyEnc' as key from users where email = $1`
	},
	{
		name: 'embeddings',
		action: /\?\/saveEmbeddings$/,
		switchAction: /\?\/switchEmbeddingsConnection$/,
		key: 'Embeddings API key',
		provider: 'Embeddings provider',
		section: '#assistant-embeddings',
		switchElsewhere: `update users set llm_config = jsonb_set(llm_config, '{embeddings}', '{"enabled":false,"provider":"openai","endpoint":"https://api.openai.com/v1"}'::jsonb) where email = $1`,
		stored: `select llm_config->'embeddings'->>'provider' as provider, llm_config->'embeddings'->>'apiKeyEnc' as key from users where email = $1`
	}
]) {
	const storedNow = () =>
		withDb(async (pool) => {
			const { rows } = await pool.query<{ provider: string | null; key: string | null }>(
				form.stored,
				[EMAIL]
			);
			return { provider: rows[0].provider ?? 'custom', hasKey: !!rows[0].key };
		});

	// #1990: a key typed for the provider the page shows, after another tab
	// switched provider, is refused, and must not stay in the box for the
	// next save to store for the new provider. #1991: the hint does not ask
	// for the same key again.
	test(`a ${form.name} key typed after another tab switched provider leaves the box (#1990)`, async ({
		page
	}) => {
		await seed();
		await gotoReady(page, '/account/assistant');
		const section = page.locator(form.section);
		const key = section.getByLabel(form.key, { exact: true });
		await withDb((pool) => pool.query(form.switchElsewhere, [EMAIL]));
		await key.fill('sk-for-custom');
		const refused = await save(page, form.section);
		expect(refused.status()).toBe(409);
		await expect(section.locator('.fs-error')).toContainText('Not saved');
		await expect(section.getByLabel(form.provider, { exact: true })).toHaveValue('openai');
		await expect(key).toHaveValue('');
		await expect(section.getByText('The key you typed is not used here')).toBeVisible();
		expect(await storedNow()).toEqual({ provider: 'openai', hasKey: false });
	});

	// #2004: a reload of the page data can bring in another tab's switch while
	// the writer is still typing. The key is for the provider shown when it
	// was typed, so the box empties and says so (#2026).
	test(`a ${form.name} key typed before a reload brought in another tab's switch is not saved for it (#2004)`, async ({
		page
	}) => {
		await seed();
		await gotoReady(page, '/account/assistant');
		const section = page.locator(form.section);
		const key = section.getByLabel(form.key, { exact: true });
		await key.fill('sk-for-custom');
		await withDb((pool) => pool.query(form.switchElsewhere, [EMAIL]));
		// Another form's save reloads the page data while the box keeps focus.
		const reloaded = page.waitForResponse(/\?\/saveAssistantIdentity$/);
		await page.evaluate(() =>
			document
				.querySelector<HTMLFormElement>('form[action$="saveAssistantIdentity"]')!
				.requestSubmit()
		);
		await reloaded;
		await expect(section.getByLabel(form.provider, { exact: true })).toHaveValue('openai');
		await expect(key).toHaveValue('');
		await expect(section.getByText('The key you typed is not used here')).toBeVisible();
		expect(await storedNow()).toEqual({ provider: 'openai', hasKey: false });
	});

	// #2005: the switch applies to the provider the question was asked about,
	// not to one a reload brought in while it was open.
	test(`a ${form.name} switch asked about one provider is refused once another tab switched (#2005)`, async ({
		page
	}) => {
		await seed();
		// Something to ask about: a saved key, or a model name.
		await withDb((pool) =>
			pool.query(
				form.name === 'Assistant'
					? `update users set llm_config = llm_config || '{"apiKeyEnc":"x"}'::jsonb where email = $1`
					: `update users set llm_config = llm_config || '{"embeddings":{"provider":"custom","endpoint":"http://localhost:11434/v1","model":"m"}}'::jsonb where email = $1`,
				[EMAIL]
			)
		);
		await gotoReady(page, '/account/assistant');
		const section = page.locator(form.section);
		await section
			.getByLabel(form.provider, { exact: true })
			.selectOption(form.name === 'Assistant' ? 'anthropic' : 'voyage');
		await expect(page.getByRole('alertdialog')).toBeVisible();
		await withDb((pool) => pool.query(form.switchElsewhere, [EMAIL]));
		const reloaded = page.waitForResponse(/\?\/saveAssistantIdentity$/);
		await page.evaluate(() =>
			document
				.querySelector<HTMLFormElement>('form[action$="saveAssistantIdentity"]')!
				.requestSubmit()
		);
		await reloaded;
		const refused = page.waitForResponse(form.switchAction);
		await confirmPrompt(page, 'Switch provider');
		expect((await refused).status()).toBe(409);
		await expect(section.getByLabel(form.provider, { exact: true })).toHaveValue('openai');
		expect(await storedNow()).toEqual({
			provider: 'openai',
			hasKey: form.name === 'Assistant'
		});
	});

	// A second tab showing the old provider cannot switch from it (#1997).
	test(`a ${form.name} switch from a stale second tab is refused`, async ({ page }) => {
		await seed();
		await gotoReady(page, '/account/assistant');
		const section = page.locator(form.section);
		const provider = section.getByLabel(form.provider, { exact: true });
		await withDb((pool) => pool.query(form.switchElsewhere, [EMAIL]));
		const refused = page.waitForResponse(form.switchAction);
		await provider.selectOption(form.name === 'Assistant' ? 'anthropic' : 'voyage');
		expect((await refused).status()).toBe(409);
		await expect(section.locator('.fs-error')).toContainText('changed somewhere else');
		await expect(provider).toHaveValue('openai');
		expect((await storedNow()).provider).toBe('openai');
	});

	// A key typed for one provider is saved for that one, and a switch after it
	// never carries it to the next (#1998).
	test(`a ${form.name} key typed just before a switch is never saved for the new provider`, async ({
		page
	}) => {
		await seed();
		await gotoReady(page, '/account/assistant');
		const section = page.locator(form.section);
		const key = section.getByLabel(form.key, { exact: true });
		const provider = section.getByLabel(form.provider, { exact: true });
		await key.fill('sk-for-custom');
		await save(page, form.section);
		// The box empties once the save has landed.
		await expect(key).toHaveValue('');
		const posted = page.waitForRequest(form.switchAction);
		await provider.selectOption('openai');
		// A saved key makes the Assistant switch ask first; the embeddings key
		// stays with its own server, so that one does not.
		if (form.name === 'Assistant') await confirmPrompt(page, 'Switch provider');
		expect((await posted).postData()).not.toContain('sk-for-custom');
		await expect(provider).toHaveValue('openai');
		await expect(key).toHaveValue('');
		await expect(key).not.toHaveAttribute('placeholder', 'Saved. Leave blank to keep it.');
		expect(await storedNow()).toEqual({
			provider: 'openai',
			hasKey: form.name === 'embeddings'
		});
	});
}

// #2008: Custom endpoint, a provider, and back puts the custom base URL back.
test('switching from a custom endpoint to a provider and back puts the base URL back', async ({
	page
}) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const provider = page.getByLabel('Provider', { exact: true });
	const away = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await provider.selectOption('openai');
	await away;
	const back = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await provider.selectOption('custom');
	await back;
	await expect(page.getByLabel('Base URL', { exact: true })).toHaveValue(ENDPOINT);
	const stored = await withDb((pool) =>
		pool.query<{ endpoint: string }>(
			`select llm_config->>'endpoint' as endpoint from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].endpoint).toBe(ENDPOINT);
});

// Round 14 review M1: a switch asks about what the page shows; a key saved in
// another tab since is not cleared without asking.
test('a switch is refused when another tab saved something it would clear', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"apiKeyEnc":"x"}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const section = page.locator('#assistant-endpoint');
	const refused = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await section.getByLabel('Provider', { exact: true }).selectOption('openai');
	expect((await refused).status()).toBe(409);
	await expect(section.locator('.fs-error')).toContainText('saved somewhere else meanwhile');
	await expect(section.getByLabel('Provider', { exact: true })).toHaveValue('custom');
	// Asked again, it names the key.
	await section.getByLabel('Provider', { exact: true }).selectOption('openai');
	await expect(page.getByRole('alertdialog')).toContainText('This clears your API key.');
});

// Round 14 review M2: a tab loaded before another tab's change does not put
// the old model back with an unrelated save.
test('an embeddings save from a tab loaded earlier keeps the model another tab saved', async ({
	page
}) => {
	await withDb((pool) =>
		pool.query(`update users set llm_config = $2 where email = $1`, [
			EMAIL,
			JSON.stringify({
				enabled: true,
				provider: 'custom',
				endpoint: ENDPOINT,
				embeddings: {
					enabled: false,
					provider: 'custom',
					endpoint: 'http://localhost:11434/v1',
					model: 'nomic-embed-text'
				}
			})
		])
	);
	await gotoReady(page, '/account/assistant');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = jsonb_set(llm_config, '{embeddings,model}', '"mxbai-embed-large"') where email = $1`,
			[EMAIL]
		)
	);
	const section = page.locator('#assistant-embeddings');
	await section.getByLabel(/Embeddings price/).fill('0.02');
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
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"tuning":{"chat":{"maxTokens":900,"thinking":false}}}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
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
	expect(keys.sort()).toEqual(['chat-temperature', 'shownEndpoint', 'shownProvider'].sort());
	await expect(page.locator('#assistant-models .fs-ok')).toHaveText('Saved.');
	const stored = await withDb((pool) =>
		pool.query<{ tuning: unknown }>(
			`select llm_config->'tuning'->'chat' as tuning from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].tuning).toEqual({ maxTokens: 900, thinking: false, temperature: 0.4 });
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

// A save refused because another tab moved the endpoint builds the form again
// from what is stored and says so; the writer makes the change again.
test('a Models save refused with a 409 shows the stored settings and the reason', async ({
	page
}) => {
	await seedPicked();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-models');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"endpoint":"http://other-host.local/v1"}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const priceIn = section.getByLabel('priced-model price per million tokens sent, in dollars');
	const priceOut = section.getByLabel('priced-model price per million tokens received, in dollars');
	const context = section.getByLabel('priced-model context window in tokens');
	await priceIn.fill('2');
	await priceOut.fill('10');
	await context.fill('32000');
	expect((await save(page, '#assistant-models')).status()).toBe(409);
	await expect(section.locator('.fs-error')).toContainText('Not saved');
	await expect(section.locator('input[name="shownEndpoint"]')).toHaveValue(
		'http://other-host.local/v1'
	);
	await expect(priceIn).toHaveValue('');
	await expect(priceOut).toHaveValue('');
	await expect(context).toHaveValue('');
	await expect(section.getByRole('button', { name: 'Discard changes' })).toHaveCount(0);
	// Nothing is left to send: Save posts no price.
	const next = await save(page, '#assistant-models');
	expect(next.request().postData() ?? '').not.toContain('price-');
	const stored = await withDb((pool) =>
		pool.query<{ prices: unknown }>(
			`select llm_config->'modelPricingManual' as prices from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].prices ?? {}).toEqual({});
});

// #2025 review: a 409 builds the form again from the stored settings, so no
// control keeps a value from before a change that landed.
test('after a landed switch and a 409 the provider shows what is stored', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-endpoint');
	const provider = section.getByLabel('Provider', { exact: true });
	const switched = page.waitForResponse(/\?\/switchAssistantConnection$/);
	// The page reloads its data after the switch answers. A reload that ran
	// after the other tab's change below would show that change, so the save
	// would not be stale (#2237).
	const reloaded = page.waitForResponse(/\/__data\.json/);
	await provider.selectOption('openai');
	await switched;
	await reloaded;
	await expect(provider).toHaveValue('openai');
	// Another tab goes back to a custom endpoint.
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"provider":"custom","endpoint":"http://other-tab.local/v1"}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const key = section.getByLabel('API key', { exact: true });
	await key.fill('sk-for-openai');
	const cap = section.getByLabel('Spend cap per background run (USD)', { exact: true });
	await cap.fill('7');
	expect((await save(page, '#assistant-endpoint')).status()).toBe(409);
	await expect(provider).toHaveValue('custom');
	await expect(section.getByLabel('Base URL', { exact: true })).toHaveValue(
		'http://other-tab.local/v1'
	);
	// The form shows what is stored; the writer makes the change again.
	await expect(cap).toHaveValue('');
	// The key was typed for OpenAI, so it is not kept for the custom server.
	await expect(key).toHaveValue('');
	await expect(section.getByText('The key you typed is not used here')).toBeVisible();
	const stored = await withDb((pool) =>
		pool.query<{ key: unknown }>(
			`select llm_config->'apiKeyEnc' as key from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].key ?? null).toBeNull();
});

test('a 409 shows a box toggled from its label as stored', async ({ page }) => {
	await seedEmbeddings();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = jsonb_set(llm_config, '{embeddings,endpoint}', '"http://other-tab.local/v1"') where email = $1`,
			[EMAIL]
		)
	);
	const enabled = section.getByRole('checkbox', { name: 'Use embeddings' });
	await section.getByText('Use embeddings', { exact: true }).click();
	await expect(enabled).not.toBeChecked();
	expect((await save(page, '#assistant-embeddings')).status()).toBe(409);
	await expect(section.getByLabel('Embeddings base URL', { exact: true })).toHaveValue(
		'http://other-tab.local/v1'
	);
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
	await seed();
	await withDb((pool) =>
		pool.query(`update users set llm_config = llm_config || $2::jsonb where email = $1`, [
			EMAIL,
			JSON.stringify({ models: { chat: 'priced-model' } })
		])
	);
}

// #2026: unsaved edits of fields bound to the connection go once the page
// shows another stored connection, however it learnt of it, and the form says
// so; other unsaved edits stay.
test('another stored connection drops unsaved prices and says so', async ({ page }) => {
	await seedPicked();
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	const priceIn = models.getByLabel('priced-model price per million tokens sent, in dollars');
	const priceOut = models.getByLabel('priced-model price per million tokens received, in dollars');
	const context = models.getByLabel('priced-model context window in tokens');
	await priceIn.fill('2');
	await priceOut.fill('10');
	await context.fill('32000');
	// Another tab moves the base URL, which clears the typed prices.
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"endpoint":"http://other-host.local/v1","modelPricingManual":{}}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const name = page.locator('#assistant-identity').getByLabel('Name', { exact: true });
	await name.fill('Moved');
	expect((await save(page, '#assistant-identity')).status()).toBe(200);
	await expect(models.locator('input[name="shownEndpoint"]')).toHaveValue(
		'http://other-host.local/v1'
	);
	await expect(models.locator('.fs-error')).toContainText(
		'Your unsaved changes to models, prices and extra settings were dropped'
	);
	await expect(priceIn).toHaveValue('');
	await expect(priceOut).toHaveValue('');
	await expect(context).toHaveValue('32000');
	const sent = await save(page, '#assistant-models');
	expect(sent.status()).toBe(200);
	expect(sent.request().postData() ?? '').not.toContain('price-');
	expect(sent.request().postData() ?? '').toContain('context-priced-model=32000');
});

// A change of provider clears what belongs to the old one, so it waits until
// the forms it clears have nothing unsaved.
test('a provider switch is turned down while a form holds unsaved changes', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const endpoint = page.locator('#assistant-endpoint');
	const provider = endpoint.getByLabel('Provider', { exact: true });
	let switched = false;
	page.on('request', (request) => {
		if (/\?\/switchAssistantConnection$/.test(request.url())) switched = true;
	});
	await endpoint.getByLabel('Spend cap per background run (USD)', { exact: true }).fill('4');
	await provider.selectOption('openai');
	await expect(endpoint.locator('.fs-error')).toHaveText('Save or discard your changes first.');
	await expect(provider).toHaveValue('custom');
	expect(switched).toBe(false);
	// Discarded, the switch goes.
	await endpoint.getByRole('button', { name: 'Discard changes' }).click();
	await expect(
		endpoint.getByLabel('Spend cap per background run (USD)', { exact: true })
	).toHaveValue('');
	const done = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await provider.selectOption('openai');
	await done;
	await expect(provider).toHaveValue('openai');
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
	const stored = await withDb((pool) =>
		pool.query<{ cap: number; extra: unknown }>(
			`select (llm_config->>'spendCapUsd')::float as cap, llm_config->'extraParams' as extra from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0]).toEqual({ cap: 6, extra: { top_p: 0.9 } });
});

async function seedEmbeddings() {
	await withDb((pool) =>
		pool.query(`update users set llm_config = $2 where email = $1`, [
			EMAIL,
			JSON.stringify({
				enabled: true,
				provider: 'custom',
				endpoint: ENDPOINT,
				embeddings: {
					enabled: true,
					provider: 'custom',
					endpoint: 'http://localhost:11434/v1',
					model: 'nomic-embed-text'
				}
			})
		])
	);
}

test('an Embeddings save refused with a 409 shows the stored model', async ({ page }) => {
	await seedEmbeddings();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = jsonb_set(llm_config, '{embeddings,endpoint}', '"http://other-tab.local/v1"') where email = $1`,
			[EMAIL]
		)
	);
	const model = section.getByLabel('Embeddings model', { exact: true });
	await model.fill('mxbai-embed-large');
	expect((await save(page, '#assistant-embeddings')).status()).toBe(409);
	await expect(model).toHaveValue('nomic-embed-text');
	await expect(section.getByLabel('Embeddings base URL', { exact: true })).toHaveValue(
		'http://other-tab.local/v1'
	);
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
	const stored = await withDb((pool) =>
		pool.query<{ tuning: unknown }>(
			`select llm_config->'tuning'->'chat' as tuning from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].tuning ?? null).toBeNull();
});

// An action's answer as kit sends it: its data flattened the way devalue
// writes it (plain objects, arrays, strings and numbers only).
function actionAnswer(data: unknown) {
	const out: unknown[] = [];
	const add = (value: unknown): number => {
		const at = out.length;
		out.push(null);
		if (Array.isArray(value)) out[at] = value.map(add);
		else if (value && typeof value === 'object') {
			out[at] = Object.fromEntries(Object.entries(value).map(([key, v]) => [key, add(v)]));
		} else out[at] = value;
		return at;
	};
	add(data);
	return { type: 'success', status: 200, data: JSON.stringify(out) };
}

// Review of #2036: filtering the model list never drops a pick not saved yet.
test('a pick hidden by the model filter stays picked and is saved', async ({ page }) => {
	await seed();
	await withDb((pool) =>
		pool.query(`update users set llm_config = llm_config || $2::jsonb where email = $1`, [
			EMAIL,
			JSON.stringify({ models: { chat: 'stored-model' } })
		])
	);
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	const ids = [
		...Array.from({ length: 12 }, (_, i) => `claude-${i}`),
		...Array.from({ length: 12 }, (_, i) => `gpt-${i}`)
	];
	await page.route(/\?\/discoverAssistantModels$/, (route) =>
		route.fulfill({
			json: actionAnswer({
				scope: 'assistant-discover',
				models: ids.map((id) => ({ id })),
				connection: `custom ${ENDPOINT}`
			})
		})
	);
	await models.getByRole('button', { name: 'Discover models' }).click();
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
	const stored = await withDb((pool) =>
		pool.query<{ chat: string }>(
			`select llm_config->'models'->>'chat' as chat from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].chat).toBe('claude-3');
});

// Review of #2036: a price typed for one embeddings model is not saved for a
// model another tab saved meanwhile.
test('a new embeddings model saved elsewhere drops an unsaved price and says so', async ({
	page
}) => {
	await seedEmbeddings();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	const price = section.getByLabel('Embeddings price per million tokens (USD)', { exact: true });
	await price.fill('0.02');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = jsonb_set(llm_config, '{embeddings,model}', '"mxbai-embed-large"') where email = $1`,
			[EMAIL]
		)
	);
	const name = page.locator('#assistant-identity').getByLabel('Name', { exact: true });
	await name.fill('Reloads');
	await save(page, '#assistant-identity');
	await expect(section.getByLabel('Embeddings model', { exact: true })).toHaveValue(
		'mxbai-embed-large'
	);
	await expect(price).toHaveValue('');
	await expect(section.locator('.fs-error')).toContainText('price');
	const sent = await save(page, '#assistant-embeddings');
	expect(sent.request().postData() ?? '').not.toContain('embeddingsPrice');
});

// Review of #2036: Enter in a text box saves the form, never a test or a
// discovery.
test('Enter in a text box saves its form', async ({ page }) => {
	await seedPicked();
	await gotoReady(page, '/account/assistant');
	const posts: string[] = [];
	page.on('request', (request) => {
		if (request.method() === 'POST') posts.push(new URL(request.url()).search);
	});
	for (const [section, label, value, action] of [
		['#assistant-endpoint', 'Spend cap per background run (USD)', '3', 'saveAssistantEndpoint'],
		['#assistant-models', 'priced-model context window in tokens', '32000', 'saveAssistantModels'],
		['#assistant-embeddings', 'Embeddings model', 'nomic-embed-text', 'saveEmbeddings']
	] as const) {
		const box = page.locator(section).getByLabel(label, { exact: true });
		await box.fill(value);
		const answered = page.waitForResponse((response) => response.url().endsWith(`?/${action}`));
		await box.press('Enter');
		expect((await answered).status()).toBe(200);
		await expect(page.locator(section).locator('.fs-ok')).toHaveText('Saved.');
	}
	expect(posts).toEqual(['?/saveAssistantEndpoint', '?/saveAssistantModels', '?/saveEmbeddings']);
});

// Review round 19 (#2037): an unsaved pick stays listed and picked when a
// reload takes away the stored pick it was listed for.
test('an unsaved pick stays picked when another tab changes the role it was listed for', async ({
	page
}) => {
	await seed();
	await withDb((pool) =>
		pool.query(`update users set llm_config = llm_config || $2::jsonb where email = $1`, [
			EMAIL,
			JSON.stringify({ models: { reviewer: 'model-s' } })
		])
	);
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	const chat = models.getByLabel('Rubber duck model', { exact: true });
	await chat.selectOption('model-s');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = jsonb_set(llm_config, '{models,reviewer}', '"model-t"') where email = $1`,
			[EMAIL]
		)
	);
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

// #2037: an edit whose control leaves the form goes with a note.
test('an unsaved price for a model taken off every role elsewhere goes with a note', async ({
	page
}) => {
	await seedPicked();
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	await models.getByLabel('priced-model price per million tokens sent, in dollars').fill('2');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = jsonb_set(llm_config, '{models,chat}', '"other-model"') where email = $1`,
			[EMAIL]
		)
	);
	const name = page.locator('#assistant-identity').getByLabel('Name', { exact: true });
	await name.fill('Reloads');
	await save(page, '#assistant-identity');
	await expect(models.getByLabel('other-model context window in tokens')).toBeVisible();
	await expect(models.locator('.fs-error')).toContainText('were dropped');
	await expect(models.getByRole('button', { name: 'Discard changes' })).toHaveCount(0);
});

// #2037: Enter in the model filter narrows the list and saves nothing.
test('Enter in the model filter does not save the form', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	await page.route(/\?\/discoverAssistantModels$/, (route) =>
		route.fulfill({
			json: actionAnswer({
				scope: 'assistant-discover',
				models: Array.from({ length: 24 }, (_, i) => ({ id: `model-${i}` })),
				connection: `custom ${ENDPOINT}`
			})
		})
	);
	let saved = false;
	page.on('request', (request) => {
		if (/\?\/saveAssistantModels$/.test(request.url())) saved = true;
	});
	await models.getByRole('button', { name: 'Discover models' }).click();
	const filter = models.getByLabel('Filter models', { exact: true });
	await filter.fill('model-1');
	await filter.press('Enter');
	await expect(filter).toHaveValue('model-1');
	await expect(models.locator('.fs-ok')).toHaveText('Found 24 models.');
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

// #2037: a save that leaves a price unfinished keeps that price unsaved.
test('a price left half typed stays marked unsaved after the rest saves', async ({ page }) => {
	await seedPicked();
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	const priceIn = models.getByLabel('priced-model price per million tokens sent, in dollars');
	const priceOut = models.getByLabel('priced-model price per million tokens received, in dollars');
	await priceIn.fill('3');
	await models.getByLabel('priced-model context window in tokens').fill('32000');
	expect((await save(page, '#assistant-models')).status()).toBe(200);
	await expect(models.locator('.fs-error')).toContainText(
		'Saved, except the price for priced-model'
	);
	await expect(priceIn).toHaveValue('3');
	await expect(models.getByRole('button', { name: 'Discard changes' })).toBeVisible();
	await priceOut.fill('15');
	const sent = await save(page, '#assistant-models');
	const body = new URLSearchParams(sent.request().postData() ?? '');
	expect(body.get('price-in-priced-model')).toBe('3');
	expect(body.get('price-out-priced-model')).toBe('15');
	expect(body.has('context-priced-model')).toBe(false);
	await expect(models.locator('.fs-ok')).toHaveText('Saved.');
});

// #2037: a base URL turned down for unsaved changes goes back to the stored
// one, and the note names what was typed so it can be entered again.
test('a base URL turned down for unsaved changes is named in the note', async ({ page }) => {
	await seedEmbeddings();
	await gotoReady(page, '/account/assistant');
	const endpoint = page.locator('#assistant-endpoint');
	const url = endpoint.getByLabel('Base URL', { exact: true });
	await endpoint.getByLabel('Spend cap per background run (USD)', { exact: true }).fill('4');
	await url.fill('http://ollama.local:11435/v1');
	await url.blur();
	await expect(endpoint.locator('.fs-error')).toHaveText(
		'Save or discard your changes first, then enter http://ollama.local:11435/v1 again.'
	);
	await expect(url).toHaveValue(ENDPOINT);

	const embeddings = page.locator('#assistant-embeddings');
	const embeddingsUrl = embeddings.getByLabel('Embeddings base URL', { exact: true });
	await embeddings.getByLabel('Embeddings model', { exact: true }).fill('other-embed');
	await embeddingsUrl.fill('http://localhost:11435/v1');
	await embeddingsUrl.blur();
	await expect(embeddings.locator('.fs-error')).toHaveText(
		'Save or discard your changes first, then enter http://localhost:11435/v1 again.'
	);
	await expect(embeddingsUrl).toHaveValue('http://localhost:11434/v1');
});

// #2037: a key saved after a base URL was turned down goes with the stored
// connection, which is the one the form shows.
test('a key saved after a base URL was turned down is stored for the stored URL', async ({
	page
}) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const endpoint = page.locator('#assistant-endpoint');
	const url = endpoint.getByLabel('Base URL', { exact: true });
	await endpoint.getByLabel('Spend cap per background run (USD)', { exact: true }).fill('4');
	await url.fill('http://ollama.local:11435/v1');
	await url.blur();
	await expect(endpoint.locator('.fs-error')).toContainText('then enter');
	await endpoint.getByLabel('API key', { exact: true }).fill('sk-typed');
	const sent = await save(page, '#assistant-endpoint');
	expect(new URLSearchParams(sent.request().postData() ?? '').get('shownEndpoint')).toBe(ENDPOINT);
	await expect(endpoint.locator('.fs-ok')).toHaveText('Saved.');
	await expect(url).toHaveValue(ENDPOINT);
	const stored = await withDb((pool) =>
		pool.query<{ endpoint: string; key: string | null }>(
			`select llm_config->>'endpoint' as endpoint, llm_config->>'apiKeyEnc' as key from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].endpoint).toBe(ENDPOINT);
	expect(stored.rows[0].key).not.toBeNull();
});

test('unsaved changes in Assistant and Voice ask once, and Cancel keeps both', async ({ page }) => {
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
	await name.fill('Unsaved');
	// Moving to another section keeps the page, and the Assistant's edits, mounted.
	await nav.getByRole('link', { name: 'Voice', exact: true }).click();
	await confirmPrompt(page, 'Leave without saving');
	await expect(page).toHaveURL(/\/account\/voice$/);
	const price = page.locator('#voice-service').getByLabel('Monthly spend cap (USD)');
	await price.fill('0.2');

	// Both sections hold changes: one question, and Cancel stays with both.
	await nav.getByRole('link', { name: 'Display', exact: true }).click();
	await expect(prompt).toHaveCount(1);
	await prompt.getByRole('button', { name: 'Cancel' }).click();
	await expect(prompt).toHaveCount(0);
	await expect(page).toHaveURL(/\/account\/voice$/);
	await expect(price).toHaveValue('0.2');
	await expect(name).toHaveValue('Unsaved');

	// A Cancel leaves nothing confirmed: the next try asks again, once.
	await nav.getByRole('link', { name: 'Display', exact: true }).click();
	await expect(prompt).toHaveCount(1);
	await confirmPrompt(page, 'Leave without saving');
	await expect(page).toHaveURL(/\/account\/display$/);
	await expect(prompt).toHaveCount(0);
});
