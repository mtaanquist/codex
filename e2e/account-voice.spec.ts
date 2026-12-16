import { expect, test } from '@playwright/test';
import { withDb } from './database';
import { gotoReady, waitForHydration } from './navigate';
import { seedStory, seedUniverse } from './library';

// Runs as an account of its own: connecting a voice service on the shared
// account would change what the listening and palette specs see.
test.use({ storageState: 'e2e/.auth/voice.json' });

test('account voice: pick a connection, save its voice, and switch back to find it kept', async ({
	page
}) => {
	const EMAIL = 'voice-e2e@example.com';
	// From no connection, whatever an earlier run left.
	await withDb((pool) =>
		pool.query(
			`delete from connection_profiles where user_id = (select id from users where email = $1)`,
			[EMAIL]
		)
	);
	await gotoReady(page, '/account/voice');
	const voice = page.locator('#voice-service');

	// With none yet, adding one is the first step, and it is put in use.
	await voice.getByLabel('Provider').selectOption('elevenlabs');
	await voice.getByLabel('Name').fill('E2E ElevenLabs');
	await voice.getByLabel('API key', { exact: true }).fill('sk_e2e-not-a-real-key');
	await voice.getByRole('button', { name: 'Add connection' }).click();
	const connection = voice.getByLabel('Connection', { exact: true });
	await expect(connection.locator('option:checked')).toHaveText('E2E ElevenLabs');
	await expect(voice.getByLabel('Model', { exact: true })).toHaveValue('eleven_multilingual_v2');
	await expect(voice.getByLabel('Audio format', { exact: true })).toHaveValue('mp3_44100_64');
	// The key lives on the connection, not here.
	await expect(voice.getByLabel('API key', { exact: true })).toHaveCount(0);

	await voice.getByLabel('Monthly spend cap (USD)').fill('3');
	await voice.getByRole('button', { name: 'Save' }).click();
	await expect(voice.getByRole('status')).toContainText('Saved');
	// A cap with no price on the connection stops paid reading, and the page says so.
	await expect(voice.getByText('You have a spend cap but no price')).toBeVisible();

	// A voice listed by Test connection (put in by hand here, as the key is not
	// real) saves with its name, and the pick is not reported as dropped.
	const defaultVoice = voice.getByLabel('Default voice');
	await expect(defaultVoice).toHaveValue('device');
	await defaultVoice.evaluate((select) => {
		const option = document.createElement('option');
		option.value = 'e2e-opaque-voice-id';
		option.dataset.name = 'Rachel';
		option.textContent = 'Rachel (premade)';
		select.append(option);
	});
	await defaultVoice.selectOption('e2e-opaque-voice-id');
	await expect(voice.getByText('no longer on this form')).toHaveCount(0);
	await voice.getByRole('button', { name: 'Save' }).click();
	await expect(voice.getByRole('status')).toContainText('Saved');
	await expect(voice.getByText('no longer on this form')).toHaveCount(0);
	await page.reload();
	await expect(defaultVoice).toHaveValue('e2e-opaque-voice-id');
	await expect(defaultVoice.locator('option:checked')).toHaveText('Rachel');
	await expect(voice.getByLabel('Monthly spend cap (USD)')).toHaveValue('3');

	// Another connection has picks of its own; the cap is the Voice's.
	await withDb((pool) =>
		pool.query(
			`insert into connection_profiles (type, user_id, name, provider, endpoint)
			 select 'narration', id, 'E2E speech server', 'openai-compatible', 'http://speech-one.test:8880/v1'
			 from users where email = $1`,
			[EMAIL]
		)
	);
	await page.reload();
	// A pick before hydration, or under the first load's own refresh, is lost.
	await waitForHydration(page);
	await page.waitForLoadState('networkidle');
	await connection.selectOption({ label: 'E2E speech server' });
	const voiceBox = voice.getByLabel('Default voice');
	await expect(voiceBox).toHaveValue('');
	await expect(voice.getByLabel('Monthly spend cap (USD)')).toHaveValue('3');
	await voiceBox.fill('my_clone');
	await voice.getByLabel('Audio format', { exact: true }).selectOption('wav');
	// A pick waits for the unsaved voice, which it would drop (#2607).
	await connection.selectOption({ label: 'E2E ElevenLabs' });
	await expect(page.getByText('Save or discard your changes under Voice first')).toBeVisible();
	await expect(connection.locator('option:checked')).toHaveText('E2E speech server');
	await expect(voiceBox).toHaveValue('my_clone');
	// The picker's own "Saved." may still show, and a pick waits while this
	// save is under way (#2607), so wait for its answer.
	const saved = page.waitForResponse((response) => response.url().includes('saveVoice'));
	await voice.getByRole('button', { name: 'Save' }).click();
	expect((await saved).ok()).toBe(true);
	await expect(voice.getByRole('button', { name: /^(Save|Saving\.\.\.)$/ })).toHaveText('Save');

	// Switching back restores what was picked there, and nothing was cleared.
	await connection.selectOption({ label: 'E2E ElevenLabs' });
	await expect(defaultVoice).toHaveValue('e2e-opaque-voice-id');
	await connection.selectOption({ label: 'E2E speech server' });
	await expect(voiceBox).toHaveValue('my_clone');

	// An unsaved cap does not hold a pick of another connection, where it
	// stays, but holds the device voice, which takes the whole form.
	const cap = voice.getByLabel('Monthly spend cap (USD)');
	await cap.fill('4');
	await connection.selectOption({ label: 'E2E ElevenLabs' });
	await expect(defaultVoice).toHaveValue('e2e-opaque-voice-id');
	await connection.selectOption({ label: 'The device voice' });
	await expect(page.getByText('Save or discard your changes under Voice first')).toBeVisible();
	await expect(connection.locator('option:checked')).toHaveText('E2E ElevenLabs');
	await expect(cap).toHaveValue('4');
	await voice.getByRole('button', { name: 'Discard changes' }).click();

	// The device voice needs no connection.
	await connection.selectOption({ label: 'The device voice' });
	await expect(voice.getByLabel('Default voice')).toHaveCount(0);
});

// #2417: the player reads with the voice picked for the connection in use,
// and a switch on the Voice page changes it without anything else.
test('account voice: listening after a switch uses the voice of the new connection', async ({
	page
}) => {
	const EMAIL = 'voice-e2e@example.com';
	await withDb(async (pool) => {
		await pool.query(
			`delete from connection_profiles where user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		await pool.query(
			`insert into connection_profiles (type, user_id, name, provider, endpoint)
			 select 'narration', u.id, v.name, 'openai-compatible', v.endpoint
			 from users u, (values ('Speech one', 'http://speech-one.test:8880/v1'),
			   ('Speech two', 'http://speech-two.test:8880/v1')) as v(name, endpoint)
			 where u.email = $1`,
			[EMAIL]
		);
	});
	const universe = await seedUniverse(`Switch ${Date.now()}`, EMAIL);
	const { slug, sceneId } = await seedStory(universe.id, 'Switched', { scene: true });
	const scenePath = `/stories/${slug}?scene=${sceneId}`;

	await gotoReady(page, '/account/voice');
	const voice = page.locator('#voice-service');
	const connection = voice.getByLabel('Connection', { exact: true });
	const pick = async (name: string, shows: string) => {
		const used = page.waitForResponse((response) => response.url().includes('useConnection'));
		await connection.selectOption({ label: name });
		await used;
		await expect(connection.locator('option:checked')).toHaveText(name);
		await expect(voice.getByLabel('Default voice')).toHaveValue(shows);
	};
	for (const [name, voiceName] of [
		['Speech one', 'voice_one'],
		['Speech two', 'voice_two']
	]) {
		await pick(name, '');
		await voice.getByLabel('Default voice').fill(voiceName);
		// The picker's own "Saved." may still show, so wait for this save's answer.
		const saved = page.waitForResponse((response) => response.url().includes('saveVoice'));
		await voice.getByRole('button', { name: 'Save' }).click();
		expect((await saved).ok()).toBe(true);
		await expect(voice.getByRole('button', { name: /^(Save|Saving\.\.\.)$/ })).toHaveText('Save');
	}

	const serviceVoice = async () => {
		await gotoReady(page, scenePath);
		await page.getByRole('button', { name: 'Listen', exact: true }).click();
		return page
			.getByRole('region', { name: 'Listen to this scene' })
			.getByLabel('Voice')
			.locator('option[value="service"]');
	};
	await expect(await serviceVoice()).toHaveText('voice_two');

	await gotoReady(page, '/account/voice');
	await pick('Speech one', 'voice_one');
	await expect(await serviceVoice()).toHaveText('voice_one');
});

// #2609: a story's voice picker shows the pick and the voices of the
// connection in use, also after a switch made elsewhere.
test('account voice: a story voice picker follows a switch of connection made elsewhere', async ({
	page
}) => {
	const EMAIL = 'voice-e2e@example.com';
	const ids = await withDb(async (pool) => {
		await pool.query(
			`delete from connection_profiles where user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		const { rows } = await pool.query<{ id: string; name: string }>(
			`insert into connection_profiles (type, user_id, name, provider, endpoint)
			 select 'narration', u.id, v.name, 'openai-compatible', v.endpoint
			 from users u, (values ('Speech one', 'http://speech-one.test:8880/v1'),
			   ('Speech two', 'http://speech-two.test:8880/v1')) as v(name, endpoint)
			 where u.email = $1 returning id, name`,
			[EMAIL]
		);
		const byName = Object.fromEntries(rows.map((row) => [row.name, row.id]));
		await pool.query(`update users set narration_profile_id = $2 where email = $1`, [
			EMAIL,
			byName['Speech one']
		]);
		return byName;
	});
	const universe = await seedUniverse(`Voice switch ${Date.now()}`, EMAIL);
	const { slug } = await seedStory(universe.id, 'Voice switch');
	// Each connection lists a voice of its own.
	let listing = 'one';
	await page.route('**/api/speech/voices', (route) =>
		route.fulfill({
			json: { voices: [{ id: `voice_${listing}`, name: `Voice ${listing}`, category: '' }] }
		})
	);

	await gotoReady(page, `/stories/${slug}/settings/voice`);
	const select = page.getByLabel('Voice', { exact: true });
	await expect(select.locator('option[value="service:voice_one"]')).toHaveCount(1);
	const saved = page.waitForResponse((response) => response.url().includes('saveVoice'));
	await select.selectOption('service:voice_one');
	expect((await saved).ok()).toBe(true);
	// The reload after the save must finish before the switch, or it reads the new connection.
	await expect(page.getByText('Saved.')).toBeVisible();

	// Switched in another tab: the next save is refused, and the picker then
	// shows the new connection's (empty) pick and its voices, not the old ones.
	await withDb((pool) =>
		pool.query(`update users set narration_profile_id = $2 where email = $1`, [
			EMAIL,
			ids['Speech two']
		])
	);
	listing = 'two';
	const refused = page.waitForResponse((response) => response.url().includes('saveVoice'));
	await select.selectOption('device');
	expect((await refused).status()).toBe(409);
	await expect(select).toHaveValue('');
	await expect(select.locator('option[value="service:voice_two"]')).toHaveCount(1);
	await expect(select.locator('option[value="service:voice_one"]')).toHaveCount(0);
});

// #2248: Voice sits under Workspace in the sidebar, and what the voice service
// read is listed on the Usage page.
test('account voice: the sidebar opens Voice, and Usage lists what was read', async ({ page }) => {
	const EMAIL = 'voice-e2e@example.com';
	await withDb(async (pool) => {
		await pool.query(
			`delete from speech_usage where user_id = (select id from users where email = $1)`,
			[EMAIL]
		);
		await pool.query(
			`insert into speech_usage
			   (user_id, provider, model, voice_id, characters, estimated, price_per_1k_chars_usd, cost_usd, created_at)
			 select id, 'elevenlabs', 'e2e-priced-voice-model', 'v', 1234, false, 0.1, 0.1234, now() - interval '2 minutes'
			 from users where email = $1`,
			[EMAIL]
		);
		await pool.query(
			`insert into speech_usage (user_id, provider, model, voice_id, characters, created_at)
			 select id, 'elevenlabs', 'e2e-unpriced-voice-model', 'v', 500, now() - interval '1 minute'
			 from users where email = $1`,
			[EMAIL]
		);
	});
	try {
		await gotoReady(page, '/account');
		const nav = page.getByRole('navigation', { name: 'Account settings' });
		await nav.getByRole('link', { name: 'Voice', exact: true }).click();
		await expect(page).toHaveURL(/\/account\/voice$/);
		await expect(page.getByRole('heading', { name: 'Voice', level: 1 })).toBeVisible();
		await expect(nav.getByRole('link', { name: 'Voice', exact: true })).toHaveAttribute(
			'aria-current',
			'page'
		);

		await page.locator('.admin-section.active').getByRole('link', { name: 'Usage' }).click();
		await expect(page).toHaveURL(/\/account\/usage$/);
		const usage = page.locator('#usage-voice');
		await expect(usage.getByRole('heading', { name: 'Voice' })).toBeVisible();
		const row = (model: string) =>
			usage
				.locator('.list-row')
				.filter({ has: page.locator('.list-title').getByText(model, { exact: true }) });
		await expect(row('e2e-priced-voice-model').locator('.list-sub')).toContainText(
			'Read aloud - 1,234 characters - about $0.1234'
		);
		const unpriced = row('e2e-unpriced-voice-model').locator('.list-sub');
		await expect(unpriced).toContainText('500 characters, estimated');
		await expect(unpriced).not.toContainText('$');
		await expect(usage.getByText(/Last 30 days: 2 requests/)).toContainText(
			'1,734 characters, about $0.12, and some requests could not be priced'
		);
	} finally {
		await withDb((pool) =>
			pool.query(
				`delete from speech_usage where user_id = (select id from users where email = $1)`,
				[EMAIL]
			)
		);
	}
});
