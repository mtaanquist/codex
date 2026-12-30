import { expect, test } from '@playwright/test';
import pg from 'pg';
import { e2eDatabaseUrl } from './database';
import { gotoReady } from './navigate';
import { confirmPrompt } from './confirm';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';

// Entries a connected app suggested wait under Suggestions in the universe's
// settings. The writer accepts one, which adds it to the universe, and
// dismisses another. The suggestions are seeded straight into the database,
// as an app would leave them through the endpoint.
test('a writer accepts one suggested entry and dismisses another', async ({ page }) => {
	await gotoReady(page, '/');
	const stamp = Date.now();
	const name = `Suggest ${stamp}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(name);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page).toHaveURL(`/universes/suggest-${stamp}`);

	// Nothing waits yet.
	await page.getByRole('link', { name: 'Suggestions', exact: true }).click();
	await expect(page).toHaveURL(/\/suggestions$/);
	await expect(page.getByText('No suggested entries are waiting.')).toBeVisible();
	await expect(page.getByText('No proposed splits are waiting.')).toBeVisible();

	let universeId: string;
	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	try {
		const universe = await pool.query<{ id: string; owner_id: string }>(
			'select id, owner_id from universes where name = $1',
			[name]
		);
		universeId = universe.rows[0].id;
		for (const [kind, entry, description, seenIn] of [
			[
				'character',
				'Old Marit',
				'The lamplighter on the quay.\nShe keeps the harbour light.',
				'The Quay: "She lit the lantern."'
			],
			['place', 'Saltmere', null, null]
		]) {
			await pool.query(
				`insert into entity_proposals
				 (owner_id, universe_id, kind, name, description_md, seen_in, from_name)
				 values ($1, $2, $3, $4, $5, $6, 'E2E Desk (localhost)')`,
				[universe.rows[0].owner_id, universeId, kind, entry, description, seenIn]
			);
		}
	} finally {
		await pool.end();
	}

	// The library says something is waiting, and leads to it.
	await gotoReady(page, '/');
	const waiting = page.getByRole('link', { name: `2 suggestions waiting in ${name}` });
	await expect(waiting).toHaveText('2 suggestions');
	await waiting.click();
	await expect(page).toHaveURL(`/universes/suggest-${stamp}/suggestions`);
	await expect(page.getByText('No drafts from apps are waiting.')).toBeVisible();

	// The link an app hands the writer names the universe by its id.
	await gotoReady(page, `/universes/${universeId}/suggestions`);
	await expect(page.getByRole('link', { name: 'Suggestions (2)' })).toBeVisible();
	const marit = page.locator('.list-row', { hasText: 'Old Marit' });
	await expect(marit).toContainText('Character. Suggested by E2E Desk (localhost).');
	await expect(marit).toContainText('The lamplighter on the quay.');
	// A description in several lines keeps them.
	await expect(marit.getByText('She keeps the harbour light.')).toHaveCSS(
		'white-space',
		'pre-line'
	);
	await expect(marit).toContainText('Seen in: The Quay');

	// The outcome is read out from a status region that was already in the
	// page, and focus moves on to the next suggestion.
	const status = page.getByRole('status').filter({ hasText: /./ });
	await marit.getByRole('button', { name: 'Accept Old Marit' }).press('Enter');
	await expect(status).toContainText('Added to this universe.');
	await expect(page.locator('.list-row', { hasText: 'Old Marit' })).toHaveCount(0);
	await expect(page.getByRole('link', { name: 'Suggestions (1)' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Accept Saltmere' })).toBeFocused();

	// Deciding the last one leaves focus on the list's heading.
	await page.getByRole('button', { name: 'Dismiss Saltmere' }).click();
	await expect(status).toContainText('Dismissed.');
	await expect(page.getByText('No suggested entries are waiting.')).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Suggested entries' })).toBeFocused();

	// The accepted entry is in Plan with its description; the dismissed one is not.
	await gotoReady(page, `/universes/suggest-${stamp}/plan`);
	await expect(page.locator('.ent-row', { hasText: 'Old Marit' })).toBeVisible();
	await expect(page.locator('.ent-row', { hasText: 'Saltmere' })).toHaveCount(0);

	// With nothing left, the library shows no count.
	await gotoReady(page, '/');
	await expect(page.getByRole('link', { name: `waiting in ${name}` })).toHaveCount(0);
});

// A change to an entry the universe has waits in the same place and on the
// entry, showing the words it replaces.
test('a writer accepts a suggested change to an entry, in Suggestions and on the entry', async ({
	page
}) => {
	await gotoReady(page, '/');
	const stamp = Date.now();
	const name = `Change ${stamp}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(name);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page).toHaveURL(`/universes/change-${stamp}`);

	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	let characterId: string;
	try {
		const { rows } = await pool.query<{ id: string }>(
			`insert into characters (universe_id, owner_id, name, details, body_md)
			 select id, owner_id, 'Mira', '[{"label":"Eyes","value":"green"}]', 'Her coat is red. She sings.'
			 from universes where name = $1 returning id`,
			[name]
		);
		characterId = rows[0].id;
		for (const [field, label, value, replaces] of [
			['detail', 'Eyes', 'grey', 'green'],
			['description', null, 'coat is blue', 'coat is red']
		]) {
			await pool.query(
				`insert into entity_suggestions
				 (owner_id, universe_id, entity_kind, entity_id, field, label, value, replaces, seen_in, from_name)
				 select owner_id, universe_id, 'character', id, $2, $3, $4, $5, 'The Quay', 'E2E Desk (localhost)'
				 from characters where id = $1`,
				[characterId, field, label, value, replaces]
			);
		}
	} finally {
		await pool.end();
	}

	await gotoReady(page, `/universes/change-${stamp}/suggestions`);
	const eyes = page.locator('.list-row', { hasText: 'Eyes' });
	await expect(eyes).toContainText('Now: green');
	await expect(eyes).toContainText('Suggested: grey');
	await eyes.getByRole('button', { name: 'Accept the change to Mira: Eyes' }).click();
	await expect(eyes).toHaveCount(0);

	// The other one is accepted on the entry, which shows both.
	await page.getByRole('link', { name: 'Mira' }).click();
	await expect(page).toHaveURL(new RegExp(`entity=${characterId}`));
	await expect(page.locator('html[data-hydrated="true"]')).toBeAttached();
	await expect(page.getByText('Suggested by E2E Desk (localhost).')).toBeVisible();
	await page.getByRole('button', { name: 'Accept', exact: true }).click();
	await expect(page.locator('.cm-content')).toContainText('Her coat is blue. She sings.');
	await page.reload();
	await expect(page.locator('.cm-content')).toContainText('Her coat is blue. She sings.');
	await expect(page.getByText('Suggested by E2E Desk')).toHaveCount(0);
	await expect(page.locator('input[value="grey"], textarea')).not.toHaveCount(0);
});

// A suggested scene summary shows beside the current one, and can be changed
// before it is accepted.
test('a writer edits and accepts a suggested scene summary', async ({ page }) => {
	await gotoReady(page, '/');
	const name = `Summary ${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(name);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${name} - settings`);
	await gotoReady(page, '/');
	await startStoryInUniverse(page, name);
	await page.getByLabel('New story').fill('Tides');
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page.locator('.story-title')).toHaveText('Tides');

	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	try {
		const { rows } = await pool.query<{ id: string; universe_id: string }>(
			`insert into scenes (story_id, global_position, title, body_md, summary_md)
			 select st.id, 0, 'The quay', 'The lamp goes out.', 'Mine.'
			 from stories st join universes u on u.id = st.universe_id where u.name = $1
			 returning id, (select universe_id from stories where id = story_id) as universe_id`,
			[name]
		);
		expect(rows).toHaveLength(1);
		await pool.query(
			`insert into scene_summary_proposals (owner_id, scene_id, summary_md, scene_updated_at)
			 select st.owner_id, sc.id, 'The lamp burns.', sc.updated_at
			 from scenes sc join stories st on st.id = sc.story_id where sc.id = $1`,
			[rows[0].id]
		);
		await gotoReady(page, `/universes/${rows[0].universe_id}/suggestions`);
		const row = page.locator('.list-row', { hasText: 'The quay' });
		await expect(row).toContainText('Now: Mine.');
		await expect(row).toContainText('Accepting replaces your text.');
		await row.getByLabel('New summary of').fill('The lamp goes out.');
		// Leaving asks first: the change is kept only by accepting it.
		await row.getByRole('link').first().click();
		await confirmPrompt(page, 'Cancel');
		await expect(row.getByLabel('New summary of')).toHaveValue('The lamp goes out.');
		// The app sends a newer one meanwhile: the writer's words stay, and can be accepted.
		await pool.query('delete from scene_summary_proposals where scene_id = $1', [rows[0].id]);
		await pool.query(
			`insert into scene_summary_proposals (owner_id, scene_id, summary_md, scene_updated_at)
			 select st.owner_id, sc.id, 'The lamp is out.', sc.updated_at
			 from scenes sc join stories st on st.id = sc.story_id where sc.id = $1`,
			[rows[0].id]
		);
		await row.getByRole('button', { name: 'Replace mine' }).click();
		await expect(row).toContainText('As suggested: The lamp is out.');
		await expect(row.getByLabel('New summary of')).toHaveValue('The lamp goes out.');
		await row.getByRole('button', { name: 'Replace mine' }).click();
		await expect(page.getByText('No suggested summaries are waiting.')).toBeVisible();
		const stored = await pool.query('select summary_md from scenes where id = $1', [rows[0].id]);
		expect(stored.rows[0].summary_md).toBe('The lamp goes out.');

		// The next one for the same scene shows its own text, on the page still open.
		await pool.query(
			`insert into scene_summary_proposals (owner_id, scene_id, summary_md, scene_updated_at)
			 select st.owner_id, sc.id, 'The lamp fails.', sc.updated_at
			 from scenes sc join stories st on st.id = sc.story_id where sc.id = $1`,
			[rows[0].id]
		);
		const sections = page.getByRole('navigation', { name: 'Universe settings' });
		await sections.getByRole('link').first().click();
		await expect(page.getByText('Suggested scene summaries')).toBeHidden();
		await sections.getByRole('link', { name: /^Suggestions/ }).click();
		await expect(row.getByLabel('New summary of')).toHaveValue('The lamp fails.');
		// Leaving without a changed one drops the change, and does not ask again.
		await row.getByLabel('New summary of').fill('Not this.');
		await sections.getByRole('link').first().click();
		await page.getByRole('alertdialog').locator('.confirm-ok').click();
		await expect(page.getByText('Suggested scene summaries')).toBeHidden();
		await sections.getByRole('link', { name: /^Suggestions/ }).click();
		await expect(row.getByLabel('New summary of')).toHaveValue('The lamp fails.');
	} finally {
		await pool.end();
	}
});
