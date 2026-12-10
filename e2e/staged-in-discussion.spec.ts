import { expect, test } from '@playwright/test';
import pg from 'pg';
import { e2eDatabaseUrl } from './database';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';
import { violations } from './axe';

// #2437: an edit the Assistant staged because the writer asked for it in the
// discussion under a standalone edit is listed right under that edit, as a
// card the writer can accept there. The writer's question goes through the page; the
// answer and the staged edit are seeded straight into the database, so no
// model is needed.

test('an edit asked for under a standalone edit shows in its discussion', async ({ page }) => {
	await gotoReady(page, '/');
	const name = `Staged ${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(name);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, name);
	await page.getByLabel('New story').fill('Foxes');
	await page.getByRole('button', { name: 'Create story' }).click();
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	const text = 'The quick fox ran past the lazy dog.';
	await page.locator('.cm-content').click();
	await page.keyboard.type(text);
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	const storyPath = new URL(page.url()).pathname;

	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	try {
		const {
			rows: [scene]
		} = await pool.query<{ id: string; story_id: string }>(
			`select s.id, s.story_id from scenes s join stories st on st.id = s.story_id
			 join universes u on u.id = st.universe_id where u.name = $1`,
			[name]
		);
		const {
			rows: [revision]
		} = await pool.query<{ id: string }>(
			`insert into revisions (entity_type, entity_id, body_md, reason)
			 values ('scene', $1, $2, 'autosave') returning id`,
			[scene.id, text]
		);
		const edit = async (word: string, replacement: string, askedIn: string | null) => {
			const start = text.indexOf(word);
			await pool.query(
				`insert into review_suggestions
				 (story_id, scene_id, assistant, base_revision_id, range_start, range_end, replacement,
				  staged_for_comment_id)
				 values ($1, $2, true, $3, $4, $5, $6, $7)`,
				[scene.story_id, scene.id, revision.id, start, start + word.length, replacement, askedIn]
			);
		};
		await edit('quick', 'swift', null);

		await gotoReady(page, `${storyPath}/review?scene=${scene.id}`);
		const parent = page.locator('.rv-card.sugg').filter({ hasText: 'swift' }).first();
		const ask = parent.getByPlaceholder('Reply...');
		await ask.fill('File one for "lazy" too.');
		await ask.press('Enter');
		await expect(parent.locator('.rv-replies')).toContainText('File one for "lazy" too.');

		const {
			rows: [question]
		} = await pool.query<{ id: string; thread_id: string }>(
			`select c.id, c.thread_id from review_comments c
			 join review_threads t on t.id = c.thread_id where t.scene_id = $1`,
			[scene.id]
		);
		await pool.query(
			`insert into review_comments (thread_id, assistant, body_md, answers_comment_id)
			 values ($1, true, 'I staged 1 suggested edit.', $2)`,
			[question.thread_id, question.id]
		);
		await edit('lazy', 'idle', question.id);
	} finally {
		await pool.end();
	}

	await page.reload();
	const cards = page.locator('.rv-panel-scroll > *');
	const parentAt = await cards.evaluateAll((els) =>
		els.findIndex((el) => el.querySelector('.rv-diff-ins')?.textContent === 'swift')
	);
	expect(parentAt).toBeGreaterThanOrEqual(0);
	await expect(cards.nth(parentAt + 1)).toHaveText('Asked for in the discussion above');
	const staged = cards.nth(parentAt + 2);
	await expect(staged).toHaveClass(/rv-staged-card/);
	await expect(staged.locator('.rv-diff-ins')).toHaveText('idle');
	// Shown once, and not inside the parent card, which is itself a button.
	await expect(page.locator('.rv-diff-ins', { hasText: 'idle' })).toHaveCount(1);
	await expect(cards.nth(parentAt).locator('.rv-staged-card')).toHaveCount(0);
	expect(await violations(page)).toEqual([]);

	await staged.getByRole('button', { name: 'Accept suggestion' }).click();
	// Once accepted it leaves the open list with the discussion still pending.
	await expect(page.locator('.rv-diff-ins', { hasText: 'idle' })).toHaveCount(0);
	await expect(page.getByText('Asked for in the discussion above')).toHaveCount(0);
	await expect(page.locator('.review-edit .cm-content')).toContainText('the idle dog');
});
