import { expect, test } from '@playwright/test';
import pg from 'pg';
import { e2eDatabaseUrl } from './database';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';
import { confirmPrompt } from './confirm';

// #301: the author opens their own story in review mode and leaves their own
// comment and a suggested edit, then accepts the suggestion - the same surface
// guests use, now driven by the logged-in author on the three-column workspace.
test('the author can comment and suggest in their own review mode', async ({ page }) => {
	// Retracting a comment asks for confirmation.
	await gotoReady(page, '/');
	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Selfreview ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Selfreview ${stamp}`);
	await page.getByLabel('New story').fill('Solo');
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page.locator('.story-title')).toHaveText('Solo');
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	const storyPath = new URL(page.url()).pathname;

	await page.locator('.cm-content').click();
	await page.keyboard.type('The original sentence.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	// Enter the author's review mode via the new Review tab. The author's centre
	// is the real editor (CodeMirror), so the manuscript is editable in place.
	await page.getByRole('link', { name: 'Review', exact: true }).click();
	await expect(page).toHaveURL(`${storyPath}/review`);
	const prose = page.locator('.review-edit .cm-content');
	await expect(prose).toContainText('The original sentence.');

	// A real drag across the line selects it and raises the floating toolbar
	// (the editor positions it from CodeMirror's selection).
	async function selectProse() {
		const line = prose.locator('.cm-line').first();
		const box = (await line.boundingBox())!;
		await page.mouse.move(box.x + 3, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width - 3, box.y + box.height / 2, { steps: 10 });
		await page.mouse.up();
	}

	// Select the passage and leave a comment from the draft card.
	await selectProse();
	await page.locator('.rv-seltool').getByRole('button', { name: 'Comment' }).click();
	await page.getByLabel('Your comment').fill('Tighten this line.');
	const post = page
		.locator('.rv-card.is-draft')
		.getByRole('button', { name: 'Comment', exact: true });
	// A post that fails keeps the words in the box and says so.
	await page.route(/\?\/comment/, (route) => route.abort(), { times: 1 });
	await post.click();
	await expect(page.locator('.rv-card.is-draft').getByRole('alert')).toBeVisible();
	await expect(page.getByLabel('Your comment')).toHaveValue('Tighten this line.');
	await post.click();
	const card = page.locator('.rv-card:not(.is-draft)', { hasText: 'Tighten this line.' });
	await expect(card).toBeVisible();
	// Attributed to the author.
	await expect(card.locator('.rv-role')).toHaveText('Author');

	// The author retracts their own comment from its card.
	await card.getByRole('button', { name: 'Delete your comment' }).click();
	await confirmPrompt(page, 'Delete comment');
	await expect(card).toHaveCount(0);

	// Select again and suggest a replacement.
	await selectProse();
	await page.locator('.rv-seltool').getByRole('button', { name: 'Suggest edit' }).click();
	await page.getByLabel('Suggested text').fill('The revised sentence.');
	await page.getByRole('button', { name: 'Save suggestion' }).click();
	await expect(page.locator('.rv-diff-ins')).toHaveText('The revised sentence.');

	// A pending suggestion's card takes replies: the discussion thread is
	// created on the first one and renders on the card.
	const suggCard = page.locator('.rv-card.sugg');
	await suggCard.getByLabel('Reply', { exact: true }).fill('Thinking about this one.');
	await suggCard.getByRole('button', { name: 'Send reply' }).click();
	await expect(suggCard.locator('.rv-reply-body')).toHaveText('Thinking about this one.');

	// Accept the pending edit from its card; the editable prose updates in
	// place. Wait for the accept's data refresh before reading the text: the
	// pending suggestion's ghost widget also renders the replacement, so the
	// text check alone passes before the document itself has it - and typing
	// into the stale document would win over the accepted text (local edits
	// win). The Accept button leaves with the pending suggestion, which only
	// happens once the refresh has landed.
	await suggCard.getByRole('button', { name: 'Accept suggestion' }).click();
	await expect(suggCard.getByRole('button', { name: 'Accept suggestion' })).toHaveCount(0);
	await expect(prose).toContainText('The revised sentence.');

	// The author can now build on the accepted text: type into the manuscript
	// and it persists across a reload (the review save omits markers but keeps
	// the prose). Locator-based key presses focus the editor themselves, so a
	// lost click cannot send the typing elsewhere (a CI flake); and the reload
	// waits for the save request that actually carries the clause, since the
	// accept's own doc sync schedules an earlier, clause-less save.
	const clauseSaved = page.waitForResponse(
		(response) =>
			response.url().includes('/api/scenes/') &&
			response.request().method() === 'PUT' &&
			response.ok() &&
			(response.request().postData() ?? '').includes('A new clause.')
	);
	await prose.press('End');
	await prose.pressSequentially(' A new clause.');
	await expect(prose).toContainText('A new clause.');
	await clauseSaved;
	await page.reload();
	await expect(page.locator('.review-edit .cm-content')).toContainText(
		'The revised sentence. A new clause.'
	);
});

// Accepting the last note in a scene must not yank the view to the next active
// scene: the author should stay on the change to keep editing it.
test('accepting the last suggestion in a scene keeps the view on that scene', async ({ page }) => {
	await gotoReady(page, '/');
	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Stay ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Stay ${stamp}`);
	await page.getByLabel('New story').fill('Stay');
	await page.getByRole('button', { name: 'Create story' }).click();
	await page.getByRole('button', { name: 'New chapter' }).click();

	// Two scenes, each with a unique tail token the edit never touches.
	// The editor remounts per scene, so wait until it holds the new, empty scene
	// before typing: typing into the previous scene's body still on screen was
	// how this used to reach Review with the two scenes' text run together, and
	// the shared saved indicator (already reading "Saved just now" from the first
	// scene) waved it through.
	async function typeScene(text: string, previous?: string) {
		await page.getByRole('button', { name: 'New scene' }).click();
		if (previous) await expect(page.locator('.cm-content')).not.toContainText(previous);
		await page.locator('.cm-content').click();
		await page.keyboard.type(text);
		await expect(page.locator('.saved')).toHaveText(/Saved just now/);
		await expect(page.locator('.cm-content')).toHaveText(text);
	}

	await typeScene('Sceneword ONETAIL closing.');
	await typeScene('Sceneword TWOTAIL closing.', 'ONETAIL');

	await page.getByRole('link', { name: 'Review', exact: true }).click();
	const prose = page.locator('.review-edit .cm-content');
	await prose.waitFor();

	async function suggestHere(replacement: string) {
		const line = prose.locator('.cm-line').first();
		const box = (await line.boundingBox())!;
		await page.mouse.move(box.x + 3, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 8 });
		await page.mouse.up();
		await page.locator('.rv-seltool').getByRole('button', { name: 'Suggest edit' }).click();
		await page.getByLabel('Suggested text').fill(replacement);
		await page.getByRole('button', { name: 'Save suggestion' }).click();
		await expect(page.locator('.rv-diff-ins').filter({ hasText: replacement })).toBeVisible();
	}

	// A pending suggestion in each scene; scene two reached through the outline.
	await suggestHere('EDITONE');
	await page.locator('.scene-row').nth(1).click();
	await expect(prose).toContainText('TWOTAIL');
	await suggestHere('EDITTWO');

	// Reload so the workspace defaults to the first active scene (scene one).
	await page.reload();
	await expect(prose).toContainText('ONETAIL');

	// Accept scene one's only suggestion; the centre stays on scene one.
	await page
		.locator('.rv-card')
		.filter({ hasText: 'EDITONE' })
		.getByRole('button', { name: 'Accept suggestion' })
		.click();
	await expect(prose).toContainText('ONETAIL');
	await expect(prose).not.toContainText('TWOTAIL');
});

// Accepting a suggestion and typing straight away must keep both: the accepted
// text is folded into the live editor the moment the server confirms it, so an
// autosave of the in-flight typing can never revert the accept.
test('typing immediately after an accept keeps the accepted text', async ({ page }) => {
	await gotoReady(page, '/');
	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Race ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Race ${stamp}`);
	await page.getByLabel('New story').fill('Race');
	await page.getByRole('button', { name: 'Create story' }).click();
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await page.locator('.cm-content').click();
	await page.keyboard.type('Keyword BASETAIL closing.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await page.getByRole('link', { name: 'Review', exact: true }).click();
	const prose = page.locator('.review-edit .cm-content');
	await prose.waitFor();

	// Select the opening of the line and suggest a replacement for it.
	const line = prose.locator('.cm-line').first();
	const box = (await line.boundingBox())!;
	await page.mouse.move(box.x + 3, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 8 });
	await page.mouse.up();
	await page.locator('.rv-seltool').getByRole('button', { name: 'Suggest edit' }).click();
	await page.getByLabel('Suggested text').fill('REPLACED');
	await page.getByRole('button', { name: 'Save suggestion' }).click();
	await expect(page.locator('.rv-diff-ins')).toHaveText('REPLACED');

	// Accept and type at once, with no wait for the page data to refresh - the
	// exact window where a stale autosave used to overwrite the accept. The
	// save that persists the typing must carry the accepted text too.
	const saved = page.waitForResponse(
		(response) =>
			response.url().includes('/api/scenes/') &&
			response.request().method() === 'PUT' &&
			response.ok() &&
			(response.request().postData() ?? '').includes('TYPEDTAIL') &&
			(response.request().postData() ?? '').includes('REPLACED')
	);
	await page.getByRole('button', { name: 'Accept suggestion' }).click();
	await prose.press('End');
	await prose.pressSequentially(' TYPEDTAIL');
	await saved;
	await page.reload();
	await expect(page.locator('.review-edit .cm-content')).toContainText('REPLACED');
	await expect(page.locator('.review-edit .cm-content')).toContainText('TYPEDTAIL');
});

// #1368: an insertion (here staged by the Assistant) accepted while the
// author keeps typing elsewhere lands alongside the typing, with no conflict.
test('typing while an insertion is accepted keeps both', async ({ page }) => {
	await gotoReady(page, '/');
	const name = `Insert ${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(name);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, name);
	await page.getByLabel('New story').fill('Insert');
	await page.getByRole('button', { name: 'Create story' }).click();
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await page.locator('.cm-content').click();
	await page.keyboard.type('Alpha beta. Gamma delta.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	const storyPath = new URL(page.url()).pathname;

	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	let sceneId: string;
	try {
		const { rows } = await pool.query<{ id: string; story_id: string; body_md: string }>(
			`select s.id, s.story_id, s.body_md from scenes s join stories st on st.id = s.story_id
			 join universes u on u.id = st.universe_id where u.name = $1`,
			[name]
		);
		const [scene] = rows;
		sceneId = scene.id;
		const revision = await pool.query<{ id: string }>(
			`insert into revisions (entity_type, entity_id, body_md, reason)
			 values ('scene', $1, $2, 'autosave') returning id`,
			[scene.id, scene.body_md]
		);
		await pool.query(
			`insert into review_suggestions
			 (story_id, scene_id, assistant, base_revision_id, range_start, range_end, replacement)
			 values ($1, $2, true, $3, 12, 12, 'INSERTED ')`,
			[scene.story_id, scene.id, revision.rows[0].id]
		);
	} finally {
		await pool.end();
	}
	await gotoReady(page, `${storyPath}/review?scene=${sceneId}`);
	const prose = page.locator('.review-edit .cm-content');
	await expect(prose).toContainText('Gamma delta.');

	// Hold the accept's answer until the author has typed.
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	let arrived!: () => void;
	const accepting = new Promise<void>((resolve) => (arrived = resolve));
	await page.route(
		(url) => url.search.includes('acceptSuggestion'),
		async (route) => {
			const response = await route.fetch();
			arrived();
			await held;
			await route.fulfill({ response });
		}
	);
	const saved = page.waitForResponse(
		(response) =>
			response.url().includes('/api/scenes/') &&
			response.request().method() === 'PUT' &&
			response.ok() &&
			(response.request().postData() ?? '').includes('INSERTED Gamma') &&
			(response.request().postData() ?? '').includes('TYPEDTAIL')
	);
	await page
		.locator('.rv-card')
		.filter({ hasText: 'INSERTED' })
		.getByRole('button', { name: 'Accept suggestion' })
		.click();
	await accepting;
	await prose.click();
	await prose.press('ControlOrMeta+End');
	await prose.pressSequentially(' TYPEDTAIL');
	release();
	await saved;
	await expect(page.getByText('This scene was changed in another window')).toHaveCount(0);
	await page.reload();
	await expect(page.locator('.review-edit .cm-content')).toHaveText(
		'Alpha beta. INSERTED Gamma delta. TYPEDTAIL'
	);
});

// #1356: once an accept's page refresh lands, the editor keeps focus, so keys
// typed after it reach the text and are saved, not dropped while the pill
// reads "Saved".
test('typing after an accept refresh lands is kept', async ({ page }) => {
	await gotoReady(page, '/');
	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Focus ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Focus ${stamp}`);
	await page.getByLabel('New story').fill('Focus');
	await page.getByRole('button', { name: 'Create story' }).click();
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await page.locator('.cm-content').click();
	await page.keyboard.type('Keyword BASETAIL closing.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await page.getByRole('link', { name: 'Review', exact: true }).click();
	const prose = page.locator('.review-edit .cm-content');
	await prose.waitFor();

	const line = prose.locator('.cm-line').first();
	const box = (await line.boundingBox())!;
	await page.mouse.move(box.x + 3, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 8 });
	await page.mouse.up();
	await page.locator('.rv-seltool').getByRole('button', { name: 'Suggest edit' }).click();
	await page.getByLabel('Suggested text').fill('REPLACED');
	await page.getByRole('button', { name: 'Save suggestion' }).click();
	await expect(page.locator('.rv-diff-ins')).toHaveText('REPLACED');

	// Hold the page data refresh that follows the accept, so the writer is
	// already back in the editor and typing when it lands.
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route('**/__data.json*', async (route) => {
		await held;
		await route.continue();
	});
	const refreshed = page.waitForResponse((response) => response.url().includes('__data.json'));
	await page.getByRole('button', { name: 'Accept suggestion' }).click();
	await expect(prose).toContainText('REPLACED');
	await prose.press('End');
	await page.keyboard.type(' BEFORE');
	release();
	await refreshed;
	await expect(page.locator('.rv-diff-ins')).toHaveCount(0);
	await page.unroute('**/__data.json*');
	// A writer pauses before typing on; by then kit's focus reset has had its
	// later turn at clearing the selection.
	await page.waitForTimeout(200);

	// No click back into the editor: the keys go wherever focus now is.
	await page.keyboard.type(' AFTER');
	await expect(prose).toContainText('BEFORE AFTER');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	await page.reload();
	await expect(page.locator('.review-edit .cm-content')).toContainText('REPLACED');
	await expect(page.locator('.review-edit .cm-content')).toContainText('BEFORE AFTER');
});

// #823: the author clears finished notes, keeping open ones, then clears
// everything, from one dialog.
test('the author can clear finished review notes, then all of them', async ({ page }) => {
	await gotoReady(page, '/');
	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Clear ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Clear ${stamp}`);
	await page.getByLabel('New story').fill('Clear');
	await page.getByRole('button', { name: 'Create story' }).click();
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await page.locator('.cm-content').click();
	await page.keyboard.type('Something to talk about.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	await page.getByRole('link', { name: 'Review', exact: true }).click();
	await page.locator('.review-edit .cm-content').waitFor();

	async function sceneComment(text: string) {
		await page.getByRole('button', { name: 'On the whole scene' }).click();
		await page.getByLabel('Your comment').fill(text);
		await page
			.locator('.rv-card.is-draft')
			.getByRole('button', { name: 'Comment', exact: true })
			.click();
		await expect(page.locator('.rv-card').filter({ hasText: text })).toBeVisible();
	}
	await sceneComment('Still open.');
	await sceneComment('Dealt with.');
	await page
		.locator('.rv-card')
		.filter({ hasText: 'Dealt with.' })
		.getByRole('button', { name: 'Resolve comment' })
		.click();
	await expect(page.locator('.rv-card').filter({ hasText: 'Dealt with.' })).toHaveCount(0);

	await page.getByRole('button', { name: 'Clear review notes...' }).click();
	const dialog = page.getByRole('dialog', { name: 'Clear review notes' });
	await expect(dialog.getByLabel(/Finished notes only \(1 note\)/)).toBeChecked();
	await dialog.getByRole('button', { name: 'Clear notes' }).click();
	await expect(dialog).toHaveCount(0);
	await expect(page.locator('.rv-card').filter({ hasText: 'Still open.' })).toBeVisible();
	await page.getByRole('button', { name: /^Done/ }).click();
	await expect(page.getByText('Nothing resolved in this scene yet.')).toBeVisible();

	await page.getByRole('button', { name: 'Clear review notes...' }).click();
	await dialog.getByLabel(/Everything/).check();
	await dialog.getByRole('button', { name: 'Clear notes' }).click();
	await expect(dialog).toHaveCount(0);
	await page.getByRole('button', { name: /^Open/ }).click();
	await expect(page.locator('.rv-card')).toHaveCount(0);
	// Nothing left to clear, so the action goes away.
	await expect(page.getByRole('button', { name: 'Clear review notes...' })).toHaveCount(0);
});

// The review toolbar lists a scene's pending edits and decides on the ticked
// ones together: the accepted ones land in the open editor and persist, and
// one left unticked stays pending.
test('the author accepts several suggestions together and leaves one out', async ({ page }) => {
	await gotoReady(page, '/');
	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Bulk ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Bulk ${stamp}`);
	await page.getByLabel('New story').fill('Bulk');
	await page.getByRole('button', { name: 'Create story' }).click();
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await page.locator('.cm-content').click();
	for (const tail of ['ONETAIL', 'TWOTAIL', 'THREETAIL']) {
		await page.keyboard.type(`Lineword ${tail} closing.`);
		await page.keyboard.press('Enter');
	}
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await page.getByRole('link', { name: 'Review', exact: true }).click();
	const prose = page.locator('.review-edit .cm-content');
	await prose.waitFor();

	async function suggestOn(tail: string, replacement: string) {
		const line = prose.locator('.cm-line').filter({ hasText: tail });
		const box = (await line.boundingBox())!;
		await page.mouse.move(box.x + 3, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 8 });
		await page.mouse.up();
		await page.locator('.rv-seltool').getByRole('button', { name: 'Suggest edit' }).click();
		await page.getByLabel('Suggested text').fill(replacement);
		await page.getByRole('button', { name: 'Save suggestion' }).click();
		await expect(page.locator('.rv-diff-ins').filter({ hasText: replacement })).toBeVisible();
	}
	await suggestOn('ONETAIL', 'EDITONE');
	await suggestOn('TWOTAIL', 'EDITTWO');
	await suggestOn('THREETAIL', 'EDITTHREE');

	const toolbar = page.getByRole('group', { name: 'Suggested edits' });
	await expect(toolbar).toContainText('3 suggested edits');
	await toolbar.getByRole('button', { name: 'Decide together...' }).click();
	const dialog = page.getByRole('dialog', { name: 'Decide on suggested edits' });
	await expect(dialog.getByRole('listitem')).toHaveCount(3);
	await dialog
		.getByRole('listitem')
		.filter({ hasText: 'EDITTHREE' })
		.getByRole('checkbox')
		.uncheck();
	await expect(dialog).toContainText('2 of 3 ticked');
	await dialog.getByRole('button', { name: 'Accept 2 edits' }).click();
	await expect(dialog).toHaveCount(0);

	// Two are in the text; the third is still a pending card, and one pending
	// edit needs no toolbar.
	await expect(prose.locator('.cm-line').filter({ hasText: 'ONETAIL' })).toContainText('EDITONE');
	await expect(prose.locator('.cm-line').filter({ hasText: 'TWOTAIL' })).toContainText('EDITTWO');
	await expect(page.locator('.rv-card.sugg')).toHaveCount(1);
	await expect(page.locator('.rv-card.sugg')).toContainText('EDITTHREE');
	await expect(toolbar).toHaveCount(0);

	// Typing straight after builds on the accepted text, and both survive a reload.
	await prose.press('Control+End');
	await page.keyboard.type('AFTERWORD');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	await page.reload();
	await expect(prose).toContainText('AFTERWORD');
	const text = await prose.innerText();
	expect(text).toContain('EDITONE');
	expect(text).toContain('EDITTWO');
	expect(text).toContain('ONETAIL closing.');
	// The pending edit's replacement shows as a ghost; its original is intact.
	expect(text).toContain('THREETAIL closing.');

	// The last one is accepted from its card. The editor already holds what
	// the server stored, so nothing is left to save and typing builds on it.
	await page.getByRole('button', { name: 'Accept suggestion' }).click();
	await expect(prose.locator('.cm-line').filter({ hasText: 'THREETAIL' })).toContainText(
		'EDITTHREE'
	);
	await prose.press('Control+End');
	await page.keyboard.type('LASTWORD');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	await page.reload();
	await expect(prose).toContainText('EDITTHREE');
	await expect(prose).toContainText('LASTWORD');
});

// A suggestion's range can end in a space, which the mark in the manuscript
// leaves out. The accept has to replace the whole range in the open editor as
// it does on the server, or the editor's next save puts a doubled space back.
test('accepting an edit whose range ends in a space leaves one space', async ({ page }) => {
	await gotoReady(page, '/');
	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Edge ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Edge ${stamp}`);
	await page.getByLabel('New story').fill('Edge');
	await page.getByRole('button', { name: 'Create story' }).click();
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await page.locator('.cm-content').click();
	await page.keyboard.type('Lineword ONETAIL closing.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await page.getByRole('link', { name: 'Review', exact: true }).click();
	const prose = page.locator('.review-edit .cm-content');
	await prose.waitFor();

	// Select "Lineword " with its trailing space, by keyboard so the range is exact.
	await prose.click();
	await page.keyboard.press('Control+Home');
	for (let i = 0; i < 'Lineword '.length; i++) await page.keyboard.press('Shift+ArrowRight');
	await page.locator('.rv-seltool').getByRole('button', { name: 'Suggest edit' }).click();
	await page.getByLabel('Suggested text').fill('Changed ');
	await page.getByRole('button', { name: 'Save suggestion' }).click();
	const card = page.locator('.rv-card.sugg');
	await card.getByRole('button', { name: 'Accept suggestion' }).click();
	await expect(card.getByRole('button', { name: 'Accept suggestion' })).toHaveCount(0);
	// toHaveText would fold a doubled space into one.
	const exact = () =>
		prose
			.locator('.cm-line')
			.first()
			.evaluate((el) => el.textContent);
	await expect.poll(exact).toBe('Changed ONETAIL closing.');

	await prose.press('Control+End');
	await page.keyboard.type(' AFTERWORD');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	await page.reload();
	await expect.poll(exact).toBe('Changed ONETAIL closing. AFTERWORD');
});
