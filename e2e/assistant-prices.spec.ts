import { expect, test, type Route } from '@playwright/test';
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
	});
}

test('the usage list shows each priced request and the total cost', async ({ page }) => {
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

	await gotoReady(page, '/account/assistant');
	const usage = page.locator('#assistant-usage');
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

// A form sends one save at a time (#1928): Test connection pressed while the
// field's own save is still on its way is sent once that save lands, as a test.
test('Test connection pressed while a save is on its way still tests', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	let first = true;
	await page.route(/\?\/saveAssistantEndpoint$/, async (route) => {
		if (first) {
			first = false;
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}
		await route.continue();
	});
	const posts: string[] = [];
	page.on('request', (request) => {
		if (request.method() === 'POST') posts.push(new URL(request.url()).search);
	});
	const tested = page.waitForResponse(
		(response) => response.url().includes('testAssistant') && response.request().method() === 'POST'
	);
	await page.getByLabel('Spend cap per background run (USD)', { exact: true }).fill('3');
	await page.getByRole('button', { name: 'Test connection' }).click();
	await tested;
	expect(posts).toEqual(['?/saveAssistantEndpoint', '?/testAssistant']);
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
	const keySaved = page.waitForResponse(/\?\/saveEmbeddings$/);
	await key.fill('sk-local');
	await key.blur();
	await keySaved;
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

// Discover models saves nothing, so it goes at once, beside the form's saves
// (#1953), prices typed before the press are saved on their own (#1939), and
// its answer stays on show when a save made while it was on its way lands
// after it (#1940).
test('Discover models pressed while a save is on its way keeps the prices and its answer', async ({
	page
}) => {
	await seed();
	await withDb((pool) =>
		pool.query(`update users set llm_config = llm_config || $2::jsonb where email = $1`, [
			EMAIL,
			JSON.stringify({ models: { chat: 'priced-model' } })
		])
	);
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-models');
	// Each request waits for the test to let it go.
	const held: (() => void)[] = [];
	await page.route(/\?\/(saveAssistantModels|discoverAssistantModels)$/, async (route) => {
		await new Promise<void>((resolve) => held.push(resolve));
		await route.continue();
	});
	const posts: { action: string; body: string }[] = [];
	page.on('request', (request) => {
		if (request.method() === 'POST')
			posts.push({ action: new URL(request.url()).search, body: request.postData() ?? '' });
	});
	const context = section.getByLabel('priced-model context window in tokens');
	await context.fill('32000');
	await context.blur();
	await expect.poll(() => held.length).toBe(1);
	// While that save is on its way: both prices, then Discover, which goes at once.
	await section.getByLabel('priced-model price per million tokens sent, in dollars').fill('2');
	await section.getByLabel('priced-model price per million tokens received, in dollars').fill('10');
	await section.getByRole('button', { name: 'Discover models' }).click();
	await expect.poll(() => posts.length).toBe(2);
	expect(posts[1].action).toBe('?/discoverAssistantModels');
	held.shift()!();
	await expect.poll(() => posts.length).toBe(3);
	expect(posts[2].action).toBe('?/saveAssistantModels');
	expect(posts[2].body).toContain('price-in-priced-model=2&');
	expect(posts[2].body).toContain('price-out-priced-model=10');
	// The context window changes again while Discover is on its way.
	await context.fill('64000');
	await context.blur();
	// Nothing listens at the endpoint, so Discover says why it found nothing.
	held.shift()!();
	const answer = section.locator('.fs-error');
	await expect(answer).toBeVisible();
	const reason = await answer.textContent();
	held.shift()!();
	await expect.poll(() => posts.length).toBe(4);
	expect(posts[3].action).toBe('?/saveAssistantModels');
	const saved = page.waitForResponse(/\?\/saveAssistantModels$/);
	held.shift()!();
	await saved;
	await page.waitForTimeout(300);
	await expect(answer).toHaveText(reason!);
	await page.reload();
	await expect(context).toHaveValue('64000');
	await expect(
		section.getByLabel('priced-model price per million tokens sent, in dollars')
	).toHaveValue('2');
	await expect(
		section.getByLabel('priced-model price per million tokens received, in dollars')
	).toHaveValue('10');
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
	await withDb(async (pool) => {
		const { rows } = await pool.query<{ id: string }>(
			`update users set llm_config = llm_config || $2::jsonb where email = $1 returning id`,
			[EMAIL, JSON.stringify({ tuning: { chat: { extraParams: { top_k: 20 } } } })]
		);
		const name = `Chosen ${Date.now()}`;
		await pool.query(
			`insert into universes (owner_id, name, slug, llm_config) values ($1, $2, $3, $4)`,
			[
				rows[0].id,
				name,
				name.toLowerCase().replace(/\s+/g, '-'),
				JSON.stringify({ models: { chat: 'universe-model' } })
			]
		);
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
	await withDb((pool) =>
		pool.query(`delete from universes where owner_id = (select id from users where email = $1)`, [
			EMAIL
		])
	);
});

// #2008: an Endpoint save refused because another tab changed the provider
// was not made, so the switch made after it does not just say "Saved.".
// A spend cap is not tied to a server, so the box keeps it for the next save
// (#2026).
test('a switch made after a refused Endpoint save says that save did not land', async ({
	page
}) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-endpoint');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"provider":"openai","endpoint":"https://api.openai.com/v1"}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const cap = section.getByLabel('Spend cap per background run (USD)', { exact: true });
	const refused = page.waitForResponse(/\?\/saveAssistantEndpoint$/);
	await cap.fill('7');
	await cap.blur();
	await refused;
	await expect(section.getByLabel('Provider', { exact: true })).toHaveValue('openai');
	await expect(cap).toHaveValue('7');
	const switched = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await section.getByLabel('Provider', { exact: true }).selectOption('deepseek');
	await switched;
	await expect(section.locator('.fs-ok')).toContainText(
		'A change you made on this form just before was not saved'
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
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	// Each change autosaves, and the save's response comes before the page
	// applies it: kit reloads the page data, then moves focus to the page and
	// back. A field filled meanwhile can lose its text or its blur, so each
	// step waits until the save's "Saved." is drawn again, the last thing the
	// update does.
	const saveApplied = async () => {
		await section.locator('form').evaluate((form) => {
			const win = window as unknown as { saveApplied?: Promise<void> };
			win.saveApplied = new Promise<void>((resolve) => {
				const observer = new MutationObserver((records) => {
					const drawn = records.some((record) =>
						[...record.addedNodes].some(
							(node) =>
								node instanceof Element &&
								(node.matches('.fs-ok') || !!node.querySelector('.fs-ok'))
						)
					);
					if (!drawn) return;
					observer.disconnect();
					resolve();
				});
				observer.observe(form, { childList: true, subtree: true });
			});
		});
		return () =>
			page.evaluate(() => (window as unknown as { saveApplied?: Promise<void> }).saveApplied);
	};
	const url = section.getByLabel('Embeddings base URL', { exact: true });
	const model = section.getByLabel('Embeddings model', { exact: true });
	const price = section.getByLabel('Embeddings price per million tokens (USD)', { exact: true });
	const enabled = section.getByLabel('Use embeddings');
	const moved = page.waitForResponse(/\?\/switchEmbeddingsConnection$/);
	await url.fill('http://localhost:11434/v1');
	await url.blur();
	await moved;
	await expect(section.locator('.settings-wait').first()).not.toHaveAttribute('inert', '');
	for (const [field, value] of [
		[model, 'nomic-embed-text'],
		[price, '0']
	] as const) {
		const applied = await saveApplied();
		await field.fill(value);
		await field.blur();
		await applied();
	}
	const applied = await saveApplied();
	await enabled.check();
	await applied();

	await page.reload();
	await expect(enabled).toBeChecked();
	await expect(url).toHaveValue('http://localhost:11434/v1');
	await expect(model).toHaveValue('nomic-embed-text');
	await expect(price).toHaveValue('0');
	await expect(page.getByLabel('Base URL', { exact: true })).toHaveValue(ENDPOINT);
});

test('keys typed at once while another field saves all stay in the field (#1896)', async ({
	page
}) => {
	const section = page.locator('#assistant-embeddings');
	const price = section.getByLabel('Embeddings price per million tokens (USD)', { exact: true });
	const model = section.getByLabel('Embeddings model', { exact: true });
	// The save lands while the keys are still coming.
	await page.route(/\?\/saveEmbeddings$/, async (route) => {
		await new Promise((resolve) => setTimeout(resolve, 60));
		await route.continue();
	});
	for (let run = 0; run < 5; run += 1) {
		await seed();
		await gotoReady(page, '/account/assistant');
		const saved = page.waitForResponse(/\?\/saveEmbeddings$/);
		await price.fill(`0.0${run + 1}`);
		await price.blur();
		await model.click();
		await model.pressSequentially('nomic-embed-text-v1.5-long-name', { delay: 0 });
		await saved;
		await page.waitForTimeout(300);
		await expect(model).toHaveValue('nomic-embed-text-v1.5-long-name');
		await expect(model).toBeFocused();
	}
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
	await page.route('**/api/assistant/jobs', (route) =>
		route.fulfill({
			json: {
				jobs: finished
					? []
					: [{ id: 'index-job', kind: 'embeddings', mode: 'full', title: 'Index', universeId }]
			}
		})
	);
	await page.route('**/api/assistant/job-status**', (route) =>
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
	const saved = page.waitForResponse(/\?\/saveEmbeddings$/);
	await model.fill('mxbai-embed-large');
	await model.blur();
	await saved;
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

// #1919: the key box empties only for the save that carried the key, and only
// while it still holds that key.
for (const form of [
	{
		name: 'Assistant',
		action: /\?\/saveAssistantEndpoint$/,
		key: 'API key',
		other: 'Spend cap per background run (USD)',
		section: '#assistant-endpoint'
	},
	{
		name: 'embeddings',
		action: /\?\/saveEmbeddings$/,
		key: 'Embeddings API key',
		other: 'Embeddings model',
		section: '#assistant-embeddings'
	}
]) {
	test(`the ${form.name} key box keeps a key typed while an earlier save was in flight (#1919)`, async ({
		page
	}) => {
		await seed();
		await gotoReady(page, '/account/assistant');
		const section = page.locator(form.section);
		const key = section.getByLabel(form.key, { exact: true });
		const other = section.getByLabel(form.other, { exact: true });
		// Each save waits for the test to let it go.
		const held: (() => void)[] = [];
		await page.route(form.action, async (route) => {
			await new Promise<void>((resolve) => held.push(resolve));
			await route.continue();
		});
		const response = () => page.waitForResponse(form.action);

		// A: an edit elsewhere saves, the key is typed meanwhile, and the
		// earlier save lands. The key stays in the box.
		const first = response();
		await other.fill(form.name === 'Assistant' ? '5' : 'mxbai-embed');
		await key.click();
		await expect.poll(() => held.length).toBe(1);
		await key.fill('sk-typed-later');
		held.shift()!();
		await first;
		await page.waitForTimeout(300);
		await expect(key).toHaveValue('sk-typed-later');

		// B: the key's own save lands, and the box empties.
		const second = response();
		await key.blur();
		await expect.poll(() => held.length).toBe(1);
		held.shift()!();
		await second;
		await expect(key).toHaveValue('');
		await expect(key).toHaveAttribute('placeholder', 'Saved. Leave blank to keep it.');
	});

	test(`a late ${form.name} save does not empty a key whose own save failed (#1919)`, async ({
		page
	}) => {
		await seed();
		await gotoReady(page, '/account/assistant');
		const section = page.locator(form.section);
		const key = section.getByLabel(form.key, { exact: true });
		const other = section.getByLabel(form.other, { exact: true });
		let calls = 0;
		const held: (() => void)[] = [];
		await page.route(form.action, async (route) => {
			calls += 1;
			// The second save (the key's) fails.
			if (calls === 2) {
				await route.abort();
				return;
			}
			await new Promise<void>((resolve) => held.push(resolve));
			await route.continue();
		});
		await other.fill(form.name === 'Assistant' ? '6' : 'mxbai-embed');
		await key.click();
		await expect.poll(() => held.length).toBe(1);
		await key.fill('sk-unsaved');
		await key.blur();
		// The key's save waits for the earlier one to land (#1928).
		await page.waitForTimeout(300);
		expect(calls).toBe(1);
		held.shift()!();
		await expect.poll(() => calls).toBe(2);
		await expect(section.locator('.fs-error')).toBeVisible();
		// Neither the earlier save landing nor the failed one empties the box,
		// so a retry sends the key again.
		await expect(key).toHaveValue('sk-unsaved');
	});
}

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
		const refused = page.waitForResponse(form.action);
		await key.fill('sk-for-custom');
		await key.blur();
		expect((await (await refused).json()).type).toBe('failure');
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
		const keySaved = page.waitForResponse(form.action);
		await key.fill('sk-for-custom');
		await key.blur();
		await keySaved;
		// The box empties once the save has landed; a key still in it is asked
		// about (see the test below).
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

// #2008: a key still in the embeddings key box when the provider changes is
// for the provider shown, so the question says so and the hint shows after.
test('an embeddings key typed just before a provider switch is named in the question', async ({
	page
}) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	const key = section.getByLabel('Embeddings API key', { exact: true });
	await key.fill('sk-for-custom');
	await section.getByLabel('Embeddings provider', { exact: true }).selectOption('openai');
	const prompt = page.getByRole('alertdialog');
	await expect(prompt).toContainText('The API key you typed is for the settings shown now');
	const switched = page.waitForResponse(/\?\/switchEmbeddingsConnection$/);
	await confirmPrompt(page, 'Switch provider');
	await switched;
	await expect(key).toHaveValue('');
	await expect(section.getByText('The key you typed is not used here')).toBeVisible();
	// Leaving the box saved it for the server shown then, never for the new one.
	await expect(key).not.toHaveAttribute('placeholder', 'Saved. Leave blank to keep it.');
	const keyServer = await withDb(async (pool) => {
		const { rows } = await pool.query<{ server: string | null }>(
			`select llm_config->'embeddings'->>'keyServer' as server from users where email = $1`,
			[EMAIL]
		);
		return rows[0].server;
	});
	expect(keyServer).not.toBe('openai');
});

// #2004 path 2: the switch lands but its reply is lost, so the page cannot
// tell and reloads onto the new provider. The key is still for the provider
// it was typed under, so the box empties once the reload shows the new one
// (#2026).
test('a key left in its box by a switch whose reply was lost is not saved for the new provider', async ({
	page
}) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-endpoint');
	const key = section.getByLabel('API key', { exact: true });
	// Typed without the box keeping focus, so nothing saves it on the way.
	await key.evaluate((box: HTMLInputElement) => {
		box.value = 'sk-for-custom';
		box.dispatchEvent(new Event('input', { bubbles: true }));
	});
	await page.route(
		/\?\/switchAssistantConnection$/,
		async (route) => {
			await route.fetch();
			await route.abort();
		},
		{ times: 1 }
	);
	await section.getByLabel('Provider', { exact: true }).selectOption('openai');
	await confirmPrompt(page, 'Switch provider');
	await expect(section.getByLabel('Provider', { exact: true })).toHaveValue('openai');
	await expect(key).toHaveValue('');
	await expect(section.getByText('The key you typed is not used here')).toBeVisible();
	// Another change on the form saves without it.
	const saved = page.waitForResponse(/\?\/saveAssistantEndpoint$/);
	const cap = section.getByLabel('Spend cap per background run (USD)', { exact: true });
	await cap.fill('3');
	await cap.blur();
	expect((await saved).request().postData() ?? '').not.toContain('sk-for-custom');
	const stored = await withDb((pool) =>
		pool.query<{ provider: string; key: string | null }>(
			`select llm_config->>'provider' as provider, llm_config->>'apiKeyEnc' as key from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0]).toEqual({ provider: 'openai', key: null });
});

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

// Round 14 review L1: a save queued behind one in flight was made before that
// one's reload; putting a value back (10, 50, then 10) is still saved.
test('a spend cap put back while its first change was saving is saved', async ({ page }) => {
	await seed();
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"spendCapUsd":10}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	await gotoReady(page, '/account/assistant');
	const held: (() => void)[] = [];
	await page.route(/\?\/saveAssistantEndpoint$/, async (route) => {
		await new Promise<void>((resolve) => held.push(resolve));
		await route.continue();
	});
	const cap = page.getByLabel('Spend cap per background run (USD)', { exact: true });
	await cap.fill('50');
	await cap.blur();
	await expect.poll(() => held.length).toBe(1);
	await cap.fill('10');
	await cap.blur();
	held.shift()!();
	await expect.poll(() => held.length).toBe(1);
	const last = page.waitForResponse(/\?\/saveAssistantEndpoint$/);
	held.shift()!();
	await last;
	const stored = await withDb((pool) =>
		pool.query<{ cap: number }>(
			`select (llm_config->>'spendCapUsd')::float as cap from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].cap).toBe(10);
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
	const saved = page.waitForResponse(/\?\/saveEmbeddings$/);
	await section.getByLabel(/Embeddings price/).fill('0.02');
	await section.getByLabel(/Embeddings price/).blur();
	await saved;
	await expect(section.getByLabel('Embeddings model', { exact: true })).toHaveValue(
		'mxbai-embed-large'
	);
});

// #2013: the first change lands on the server but its reply is lost; the
// change back, queued meanwhile, is still sent and stored.
test('a spend cap put back after a change whose reply was lost is saved', async ({ page }) => {
	await seed();
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"spendCapUsd":10}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	await gotoReady(page, '/account/assistant');
	let release: (() => void) | null = null;
	await page.route(
		/\?\/saveAssistantEndpoint$/,
		async (route) => {
			await route.fetch();
			await new Promise<void>((resolve) => (release = resolve));
			await route.abort();
		},
		{ times: 1 }
	);
	const section = page.locator('#assistant-endpoint');
	const cap = section.getByLabel('Spend cap per background run (USD)', { exact: true });
	await cap.fill('50');
	await cap.blur();
	await expect.poll(() => release !== null).toBe(true);
	await cap.fill('10');
	await cap.blur();
	const last = page.waitForResponse(/\?\/saveAssistantEndpoint$/);
	release!();
	await last;
	await expect(section.locator('.fs-ok')).toHaveText('Saved.');
	const stored = await withDb((pool) =>
		pool.query<{ cap: number }>(
			`select (llm_config->>'spendCapUsd')::float as cap from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].cap).toBe(10);
});

// #2014: Tune posts only what was changed in it, so a tab loaded earlier
// does not put back the reply length another tab saved.
test('Tune saves only the setting changed in it', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"tuning":{"chat":{"maxTokens":900,"thinking":false}}}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	await page.getByRole('button', { name: 'Tune Rubber duck' }).click();
	const modal = page.getByRole('dialog', { name: 'Tune Rubber duck' });
	await modal.getByRole('checkbox', { name: 'Use the endpoint default' }).uncheck();
	await modal.getByLabel('Temperature', { exact: true }).fill('0.4');
	const saved = page.waitForResponse(/\?\/saveAssistantModels$/);
	await modal.getByRole('button', { name: 'Done' }).click();
	const response = await saved;
	expect(response.status()).toBe(200);
	const posted = [...new URLSearchParams(response.request().postData() ?? '').keys()];
	expect(posted.sort()).toEqual(
		['autosave-order', 'chat-temperature', 'shownEndpoint', 'shownProvider'].sort()
	);
	await expect(page.locator('#assistant-models .fs-ok')).toHaveText('Saved.');
	const stored = await withDb((pool) =>
		pool.query<{ tuning: unknown }>(
			`select llm_config->'tuning'->'chat' as tuning from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].tuning).toEqual({ maxTokens: 900, thinking: false, temperature: 0.4 });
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
	const saved = page.waitForResponse(/\?\/saveAssistantModels$/);
	await modal.getByRole('button', { name: 'Done' }).click();
	expect((await saved).status()).toBe(200);
	await expect(modal).toBeHidden();
});

// #2020, #2021: the Tune window keeps its fields until their save lands, so a
// lost or refused save leaves the change in the window to try again.
test('Tune stays open on a lost save and closes once Done saves', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	await page.route(/\?\/saveAssistantModels$/, (route) => route.abort(), { times: 1 });
	await page.getByRole('button', { name: 'Tune Rubber duck' }).click();
	const modal = page.getByRole('dialog', { name: 'Tune Rubber duck' });
	await modal.getByRole('checkbox', { name: 'Use the endpoint default' }).uncheck();
	await modal.getByLabel('Temperature', { exact: true }).fill('0.4');
	await modal.getByRole('button', { name: 'Done' }).click();
	await expect(modal).toContainText('Not saved. Check your connection and press Done again.');
	await expect(modal.getByLabel('Temperature', { exact: true })).toHaveValue('0.4');
	const saved = page.waitForResponse(/\?\/saveAssistantModels$/);
	await modal.getByRole('button', { name: 'Done' }).click();
	expect((await saved).status()).toBe(200);
	await expect(modal).toBeHidden();
	const stored = await withDb((pool) =>
		pool.query<{ temperature: unknown }>(
			`select llm_config->'tuning'->'chat'->'temperature' as temperature from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].temperature).toBe(0.4);
});

test('Tune stays open with the reason when its save is refused', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	await page.getByRole('button', { name: 'Tune Rubber duck' }).click();
	const modal = page.getByRole('dialog', { name: 'Tune Rubber duck' });
	await modal.getByRole('checkbox', { name: 'Use the endpoint default' }).uncheck();
	await modal.getByLabel('Temperature', { exact: true }).fill('0.4');
	// Another tab moves the endpoint meanwhile.
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"endpoint":"http://elsewhere.local/v1"}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const refused = page.waitForResponse(/\?\/saveAssistantModels$/);
	await modal.getByRole('button', { name: 'Done' }).click();
	await refused;
	await expect(modal).toBeVisible();
	await expect(modal.locator('.fs-error')).not.toBeEmpty();
	await expect(modal.locator('.fs-error')).not.toContainText('Check your connection');
	// The window shows the stored settings again: the change is made again.
	await expect(modal.getByRole('checkbox', { name: 'Use the endpoint default' })).toBeChecked();
	// Cancel asks before it discards a change not yet saved.
	await modal.getByLabel('Longest reply', { exact: true }).fill('900');
	await modal.getByRole('button', { name: 'Cancel' }).click();
	await confirmPrompt(page, 'Discard changes');
	await expect(modal).toBeHidden();
	// #2027: focus goes back to the role's Tune button, built again with the table.
	await expect(page.getByRole('button', { name: 'Tune Rubber duck' })).toBeFocused();
	const stored = await withDb((pool) =>
		pool.query<{ tuning: unknown }>(
			`select llm_config->'tuning'->'chat' as tuning from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].tuning ?? null).toBeNull();
});

// #2025 review M2: prices typed for one server and refused with a 409 after
// another tab moved the endpoint are not put back, so the next change cannot
// store them for the other server.
test('prices refused because the endpoint moved are not sent again', async ({ page }) => {
	await seed();
	await withDb((pool) =>
		pool.query(`update users set llm_config = llm_config || $2::jsonb where email = $1`, [
			EMAIL,
			JSON.stringify({ models: { chat: 'priced-model' } })
		])
	);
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
	await priceIn.fill('2');
	const refused = page.waitForResponse(/\?\/saveAssistantModels$/);
	await priceOut.fill('10');
	await priceOut.blur();
	expect((await refused).status()).toBe(409);
	await expect(priceIn).toHaveValue('');
	await expect(priceOut).toHaveValue('');
	const next = page.waitForResponse(/\?\/saveAssistantModels$/);
	const context = section.getByLabel('priced-model context window in tokens');
	await context.fill('32000');
	await context.blur();
	const body = (await next).request().postData() ?? '';
	expect(body).not.toContain('price-');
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
	await provider.selectOption('openai');
	await switched;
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
	const refused = page.waitForResponse(/\?\/saveAssistantEndpoint$/);
	await cap.fill('7');
	await cap.blur();
	expect((await refused).status()).toBe(409);
	await expect(provider).toHaveValue('custom');
	await expect(section.getByLabel('Base URL', { exact: true })).toHaveValue(
		'http://other-tab.local/v1'
	);
	// A spend cap is not tied to a server: it stays, and goes with the next
	// save (#2026).
	await expect(cap).toHaveValue('7');
	// The key was typed for OpenAI, so it is not kept for the custom server.
	await expect(key).toHaveValue('');
	const stored = await withDb((pool) =>
		pool.query<{ key: unknown }>(
			`select llm_config->'apiKeyEnc' as key from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].key ?? null).toBeNull();
});

test('a 409 shows a box toggled from its label as stored', async ({ page }) => {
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
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = jsonb_set(llm_config, '{embeddings,endpoint}', '"http://other-tab.local/v1"') where email = $1`,
			[EMAIL]
		)
	);
	const enabled = section.getByRole('checkbox', { name: 'Use embeddings' });
	const refused = page.waitForResponse(/\?\/saveEmbeddings$/);
	await section.getByText('Use embeddings', { exact: true }).click();
	expect((await refused).status()).toBe(409);
	// Not tied to a server, so it stays as toggled and goes with the next
	// save (#2026).
	await expect(section.getByLabel('Embeddings base URL', { exact: true })).toHaveValue(
		'http://other-tab.local/v1'
	);
	await expect(enabled).not.toBeChecked();
	const saved = page.waitForResponse(/\?\/saveEmbeddings$/);
	const model = section.getByLabel('Embeddings model', { exact: true });
	await model.fill('mxbai-embed-large');
	await model.blur();
	expect((await saved).status()).toBe(200);
	const stored = await withDb((pool) =>
		pool.query<{ enabled: unknown }>(
			`select llm_config->'embeddings'->'enabled' as enabled from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].enabled).toBe(false);
});

test('a 409 after a move that cleared the prices does not bring them back', async ({ page }) => {
	await seed(PRICED);
	await withDb((pool) =>
		pool.query(`update users set llm_config = llm_config || $2::jsonb where email = $1`, [
			EMAIL,
			JSON.stringify({ models: { chat: 'priced-model' } })
		])
	);
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	const priceIn = models.getByLabel('priced-model price per million tokens sent, in dollars');
	await expect(priceIn).toHaveValue('2');
	const url = page.getByLabel('Base URL', { exact: true });
	await url.fill('http://other.local:11434/v1');
	await url.blur();
	const moved = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await confirmPrompt(page, 'Change base URL');
	await moved;
	await expect(priceIn).toHaveValue('');
	// The reload after the move has landed before the other tab moves on.
	await expect(models.locator('input[name="shownEndpoint"]')).toHaveValue(
		'http://other.local:11434/v1'
	);
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"endpoint":"http://third.local/v1"}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const context = models.getByLabel('priced-model context window in tokens');
	const refused = page.waitForResponse(/\?\/saveAssistantModels$/);
	await context.fill('32000');
	await context.blur();
	expect((await refused).status()).toBe(409);
	await expect(priceIn).toHaveValue('');
	// A context window is not tied to a server, so it stays (#2026).
	await expect(context).toHaveValue('32000');
});

// #2015: a change of provider waits for a Test connection press on its way,
// so the press's answer cannot replace what the change said.
test('a provider switch waits for a Test connection press on its way', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	let release: (() => void) | null = null;
	await page.route(
		/\?\/testAssistant$/,
		async (route) => {
			await new Promise<void>((resolve) => (release = resolve));
			await route.continue();
		},
		{ times: 1 }
	);
	const section = page.locator('#assistant-endpoint');
	await section.getByRole('button', { name: 'Test connection' }).click();
	await expect.poll(() => release !== null).toBe(true);
	let switched = false;
	page.on('request', (request) => {
		if (/\?\/switchAssistantConnection$/.test(request.url())) switched = true;
	});
	await section.getByLabel('Provider', { exact: true }).selectOption('openai');
	await page.waitForTimeout(500);
	expect(switched).toBe(false);
	// #2022: the page says what the change is waiting for.
	await expect(section.getByText('Waiting for Test connection to finish...')).toBeVisible();
	const change = page.waitForResponse(/\?\/switchAssistantConnection$/);
	release!();
	expect((await change).status()).toBe(200);
	await expect(section.getByLabel('Provider', { exact: true })).toHaveValue('openai');
	await expect(section.locator('.fs-ok')).toHaveText('Saved.');
});

// #2015: a change refused because something else was saved meanwhile leaves
// a key typed for the connection still shown in its box.
test('a key typed for the connection shown stays after a switch refused for another reason', async ({
	page
}) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-endpoint');
	const key = section.getByLabel('API key', { exact: true });
	await key.evaluate((box: HTMLInputElement) => {
		box.value = 'sk-for-custom';
		box.dispatchEvent(new Event('input', { bubbles: true }));
	});
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"models":{"chat":"from-tab-2"}}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const refused = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await section.getByLabel('Provider', { exact: true }).selectOption('openai');
	await confirmPrompt(page, 'Switch provider');
	expect((await refused).status()).toBe(409);
	await expect(section.locator('.fs-error')).toContainText('saved somewhere else meanwhile');
	await expect(key).toHaveValue('sk-for-custom');
	await expect(section.getByText('The key you typed is not used here')).toBeHidden();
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

test('a failed price save is not sent after another form reloads a moved endpoint', async ({
	page
}) => {
	await seedPicked();
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	const priceIn = models.getByLabel('priced-model price per million tokens sent, in dollars');
	const priceOut = models.getByLabel('priced-model price per million tokens received, in dollars');
	await page.route(/\?\/saveAssistantModels$/, (route) => route.abort(), { times: 1 });
	await priceIn.fill('2');
	await priceOut.fill('10');
	await priceOut.blur();
	await expect(models.locator('.fs-error')).toBeVisible();
	// Another tab moves the base URL, which clears the typed prices.
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"endpoint":"http://other-host.local/v1","modelPricingManual":{}}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const reloaded = page.waitForResponse(/\?\/saveAssistantIdentity$/);
	const name = page.locator('#assistant-identity').getByLabel('Name', { exact: true });
	await name.fill('Moved');
	await name.blur();
	expect((await reloaded).status()).toBe(200);
	await expect(models.locator('input[name="shownEndpoint"]')).toHaveValue(
		'http://other-host.local/v1'
	);
	await expect(priceIn).toHaveValue('');
	await expect(priceOut).toHaveValue('');
	const next = page.waitForResponse(/\?\/saveAssistantModels$/);
	const context = models.getByLabel('priced-model context window in tokens');
	await context.fill('32000');
	await context.blur();
	const sent = await next;
	expect(sent.status()).toBe(200);
	expect(sent.request().postData() ?? '').not.toContain('price-');
	const stored = await withDb((pool) =>
		pool.query<{ prices: unknown }>(
			`select llm_config->'modelPricingManual' as prices from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].prices ?? {}).toEqual({});
});

test('a failed price save is not sent after a base URL change refused for a stale page', async ({
	page
}) => {
	await seedPicked();
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	const priceIn = models.getByLabel('priced-model price per million tokens sent, in dollars');
	const priceOut = models.getByLabel('priced-model price per million tokens received, in dollars');
	await page.route(/\?\/saveAssistantModels$/, (route) => route.abort(), { times: 1 });
	await priceIn.fill('2');
	await priceOut.fill('10');
	await priceOut.blur();
	await expect(models.locator('.fs-error')).toBeVisible();
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"endpoint":"http://other-host.local/v1"}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const url = page.getByLabel('Base URL', { exact: true });
	await url.fill('http://third.local/v1');
	const refused = page.waitForResponse(/\?\/switchAssistantConnection$/);
	await url.blur();
	await confirmPrompt(page, 'Change base URL');
	expect((await refused).status()).toBe(409);
	await expect(url).toHaveValue('http://other-host.local/v1');
	await expect(priceIn).toHaveValue('');
	const next = page.waitForResponse(/\?\/saveAssistantModels$/);
	const context = models.getByLabel('priced-model context window in tokens');
	await context.fill('32000');
	await context.blur();
	const sent = await next;
	expect(sent.status()).toBe(200);
	expect(sent.request().postData() ?? '').not.toContain('price-');
});

// #2027: a refused save shows the stored value of a field bound to the
// connection again, and focus stays where the writer moved it.
test('an Endpoint save refused with a 409 shows the stored extra settings and keeps focus', async ({
	page
}) => {
	await seed();
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"extraParams":{"top_p":0.9}}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-endpoint');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"endpoint":"http://other-host.local/v1"}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const extra = section.getByLabel('Extra request settings', { exact: true });
	await expect(extra).toHaveValue('{"top_p":0.9}');
	const refused = page.waitForResponse(/\?\/saveAssistantEndpoint$/);
	await extra.fill('{"top_k":5}');
	const warn = section.getByLabel('Warn above (USD)', { exact: true });
	await warn.click();
	expect((await refused).status()).toBe(409);
	await expect(extra).toHaveValue('{"top_p":0.9}');
	await expect(warn).toBeFocused();
});

// #2027 review: a control with no id gets focus back by its name.
test('a rebuild puts focus back on a price box by its name', async ({ page }) => {
	await seedPicked();
	await gotoReady(page, '/account/assistant');
	const models = page.locator('#assistant-models');
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"endpoint":"http://other-host.local/v1"}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const context = models.getByLabel('priced-model context window in tokens');
	const priceOut = models.getByLabel('priced-model price per million tokens received, in dollars');
	const refused = page.waitForResponse(/\?\/saveAssistantModels$/);
	await context.fill('32000');
	await priceOut.click();
	expect((await refused).status()).toBe(409);
	await expect(models.locator('input[name="shownEndpoint"]')).toHaveValue(
		'http://other-host.local/v1'
	);
	await expect(priceOut).toBeFocused();
});

// #2026 review M1: the connection moved while the Tune save was on its way
// and that save failed. The window's edits went with the old connection, so
// it opens again on the stored settings rather than offering Done again.
test('Tune opens again when the connection moved while its save failed', async ({ page }) => {
	await seed();
	await gotoReady(page, '/account/assistant');
	let release: (() => void) | null = null;
	await page.route(
		/\?\/saveAssistantModels$/,
		async (route) => {
			await new Promise<void>((resolve) => (release = resolve));
			await route.abort();
		},
		{ times: 1 }
	);
	await page.getByRole('button', { name: 'Tune Rubber duck' }).click();
	const modal = page.getByRole('dialog', { name: 'Tune Rubber duck' });
	await modal.getByRole('checkbox', { name: 'Use the endpoint default' }).uncheck();
	await modal.getByLabel('Temperature', { exact: true }).fill('0.4');
	await modal.getByRole('button', { name: 'Done' }).click();
	await expect.poll(() => release !== null).toBe(true);
	await withDb((pool) =>
		pool.query(
			`update users set llm_config = llm_config || '{"endpoint":"http://other-host.local/v1"}'::jsonb where email = $1`,
			[EMAIL]
		)
	);
	const reloaded = page.waitForResponse(/\?\/saveAssistantIdentity$/);
	await page.evaluate(() =>
		document
			.querySelector<HTMLFormElement>('form[action$="saveAssistantIdentity"]')!
			.requestSubmit()
	);
	await reloaded;
	await expect(page.locator('#assistant-models input[name="shownEndpoint"]')).toHaveValue(
		'http://other-host.local/v1'
	);
	release!();
	await expect(modal).toContainText('The provider or base URL was changed somewhere else');
	await expect(modal.getByRole('checkbox', { name: 'Use the endpoint default' })).toBeChecked();
	// Made again, the change saves for the stored connection.
	await modal.getByRole('checkbox', { name: 'Use the endpoint default' }).uncheck();
	await modal.getByLabel('Temperature', { exact: true }).fill('0.4');
	const saved = page.waitForResponse(/\?\/saveAssistantModels$/);
	await modal.getByRole('button', { name: 'Done' }).click();
	const sent = await saved;
	expect(sent.status()).toBe(200);
	expect(sent.request().postData() ?? '').toContain('chat-temperature');
	await expect(modal).toBeHidden();
	const stored = await withDb((pool) =>
		pool.query<{ temperature: unknown }>(
			`select llm_config->'tuning'->'chat'->'temperature' as temperature from users where email = $1`,
			[EMAIL]
		)
	);
	expect(stored.rows[0].temperature).toBe(0.4);
});

// #2030: a model changed back to the stored one keeps the stored price.
test('an embeddings model changed back to the stored one shows the stored price', async ({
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
					enabled: true,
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
	const price = section.getByLabel('Embeddings price per million tokens (USD)', { exact: true });
	const model = section.getByLabel('Embeddings model', { exact: true });
	await expect(price).toHaveValue('0.02');
	// Neither edit is saved: each save is refused.
	const refuse = (route: Route) =>
		route.fulfill({
			json: {
				type: 'failure',
				status: 400,
				data: JSON.stringify([{ scope: 1, message: 2 }, 'embeddings', 'Not saved.'])
			}
		});
	await page.route(/\?\/saveEmbeddings$/, refuse);
	let refused = page.waitForResponse(/\?\/saveEmbeddings$/);
	await model.fill('other-model');
	await model.blur();
	await refused;
	refused = page.waitForResponse(/\?\/saveEmbeddings$/);
	await price.fill('0.05');
	await price.blur();
	await refused;
	await page.unroute(/\?\/saveEmbeddings$/, refuse);
	const saved = page.waitForResponse(/\?\/saveEmbeddings$/);
	await model.fill('nomic-embed-text');
	await model.blur();
	expect((await saved).status()).toBe(200);
	await expect(price).toHaveValue('0.02');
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
	const refused = page.waitForResponse(/\?\/saveEmbeddings$/);
	await model.fill('mxbai-embed-large');
	await model.blur();
	expect((await refused).status()).toBe(409);
	await expect(model).toHaveValue('nomic-embed-text');
	await expect(section.getByLabel('Embeddings base URL', { exact: true })).toHaveValue(
		'http://other-tab.local/v1'
	);
});

// #2027: a price whose edit a new embeddings model made meaningless leaves
// the box, rather than staying on show beside "Saved.".
test('a new embeddings model empties a price that was not saved', async ({ page }) => {
	await seedEmbeddings();
	await gotoReady(page, '/account/assistant');
	const section = page.locator('#assistant-embeddings');
	const price = section.getByLabel('Embeddings price per million tokens (USD)', { exact: true });
	await page.route(/\?\/saveEmbeddings$/, (route) => route.abort(), { times: 1 });
	await price.fill('0.02');
	await price.blur();
	await expect(section.locator('.fs-error')).toBeVisible();
	const model = section.getByLabel('Embeddings model', { exact: true });
	const saved = page.waitForResponse(/\?\/saveEmbeddings$/);
	await model.fill('mxbai-embed-large');
	await model.blur();
	expect((await saved).request().postData() ?? '').not.toContain('embeddingsPrice');
	await expect(price).toHaveValue('');
});

// #2027: leaving the page with unsaved changes in a Tune window asks first.
test('leaving the page with unsaved Tune changes asks first and saves nothing', async ({
	page
}) => {
	await seed();
	await gotoReady(page, '/account');
	// In the app, so Back is the app's own navigation.
	await page.locator('.admin-nav').getByRole('link', { name: 'Assistant' }).click();
	await expect(page).toHaveURL(/\/account\/assistant$/);
	let posted = false;
	page.on('request', (request) => {
		if (/\?\/saveAssistantModels$/.test(request.url())) posted = true;
	});
	await page.getByRole('button', { name: 'Tune Rubber duck' }).click();
	const modal = page.getByRole('dialog', { name: 'Tune Rubber duck' });
	await modal.getByRole('checkbox', { name: 'Use the endpoint default' }).uncheck();
	await modal.getByLabel('Temperature', { exact: true }).fill('0.4');
	await page.evaluate(() => history.back());
	await confirmPrompt(page, 'Discard changes');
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
