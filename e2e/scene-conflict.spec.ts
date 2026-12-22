import { expect, test, type Page } from '@playwright/test';
import { gotoReady } from './navigate';
import { newStory, seedStory, seedUniverse } from './library';
import { withDb } from './database';

// A scene changed in another window while this one has edits: saves wait for
// the writer's choice, and putting the edits back keeps the other window's
// rename when the title was not changed here.

const isScenePut = (url: string, method: string) =>
	url.includes('/api/scenes/') && method === 'PUT';
const saved = (page: Page) =>
	page.waitForResponse((r) => isScenePut(r.url(), r.request().method()) && r.ok());

test('a conflict holds saves, and putting edits back keeps a rename made elsewhere', async ({
	page
}) => {
	test.slow();
	await newStory(page, `Quay ${Date.now()}`);
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	let landed = saved(page);
	await editor.click();
	await page.keyboard.type('The ferry left at dawn.');
	await landed;

	// Another window renames the scene and adds a line.
	const other = await page.context().newPage();
	await gotoReady(other, page.url());
	const otherEditor = other.getByRole('textbox', { name: 'Scene text' });
	await expect(otherEditor).toContainText('The ferry left at dawn.');
	landed = saved(other);
	await other.locator('.editor-title-input').fill('Renamed elsewhere');
	await otherEditor.click();
	await other.keyboard.press('ControlOrMeta+Home');
	await other.keyboard.type('Rain. ');
	await landed;
	await expect(async () => {
		await gotoReady(other, page.url());
		await expect(other.locator('.editor-title-input')).toHaveValue('Renamed elsewhere');
		await expect(otherEditor).toContainText('Rain. The ferry');
	}).toPass({ timeout: 15_000 });
	await other.close();

	const refused = page.waitForResponse(
		(r) => isScenePut(r.url(), r.request().method()) && r.status() === 409
	);
	await editor.click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' It was late.');
	await refused;
	await expect(page.getByText('This scene was changed in another window').first()).toBeVisible();

	// More typing while the notice shows sends nothing: each save would only
	// be refused again.
	const puts: string[] = [];
	page.on('request', (request) => {
		if (isScenePut(request.url(), request.method())) puts.push(request.url());
	});
	await page.keyboard.type(' The gulls followed.');
	await page.waitForTimeout(4000);
	expect(puts).toEqual([]);

	// Loading the newer version first sends those edits, which are refused
	// and kept.
	const sentFirst = page.waitForResponse(
		(r) => isScenePut(r.url(), r.request().method()) && r.status() === 409
	);
	await page.getByRole('button', { name: 'Load newer version' }).click();
	await sentFirst;
	await expect(editor).toContainText('Rain. The ferry left at dawn.');
	await expect(editor).not.toContainText('The gulls followed.');
	await expect(page.locator('.editor-title-input')).toHaveValue('Renamed elsewhere');
	// Focus moves to the new notice, not off the page with the button.
	await expect(
		page.locator('.revision-banner').getByRole('button', { name: 'Put my edits back' })
	).toBeFocused();

	// Putting the edits back brings the text back, but not the old title.
	landed = saved(page);
	await page.getByRole('button', { name: 'Put my edits back' }).click();
	await landed;
	await expect(editor).toContainText('It was late. The gulls followed.');
	await expect(page.locator('.cm-content')).toBeFocused();
	await expect(page.locator('.editor-title-input')).toHaveValue('Renamed elsewhere');
	await expect(async () => {
		await page.reload();
		await expect(page.locator('.editor-title-input')).toHaveValue('Renamed elsewhere');
		await expect(editor).toContainText('The gulls followed.');
	}).toPass({ timeout: 15_000 });
});

test('edits that cannot be sent keep the newer version from loading', async ({ page }) => {
	test.slow();
	await newStory(page, `Wharf ${Date.now()}`);
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	let landed = saved(page);
	await editor.click();
	await page.keyboard.type('The ferry left at dawn.');
	await landed;

	const other = await page.context().newPage();
	await gotoReady(other, page.url());
	const otherEditor = other.getByRole('textbox', { name: 'Scene text' });
	await expect(otherEditor).toContainText('The ferry left at dawn.');
	landed = saved(other);
	await otherEditor.click();
	await other.keyboard.press('ControlOrMeta+Home');
	await other.keyboard.type('Rain. ');
	await landed;
	await other.close();

	const refused = page.waitForResponse(
		(r) => isScenePut(r.url(), r.request().method()) && r.status() === 409
	);
	await editor.click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' It was late.');
	await refused;

	// The connection drops before the next edits can go out.
	await page.route('**/api/scenes/**', (route) =>
		route.request().method() === 'PUT' ? route.abort() : route.continue()
	);
	await page.keyboard.type(' The gulls followed.');
	await page.getByRole('button', { name: 'Load newer version' }).click();
	await expect(page.getByText('Your latest edits could not be sent.')).toBeVisible();
	await expect(editor).toContainText('It was late. The gulls followed.');
	await expect(page.getByRole('button', { name: 'Put my edits back' })).toHaveCount(0);

	// Back online, the edits go out and the newer version loads.
	await page.unroute('**/api/scenes/**');
	await page.getByRole('button', { name: 'Load newer version' }).click();
	await expect(editor).toContainText('Rain. The ferry left at dawn.');
	await expect(page.getByRole('button', { name: 'Put my edits back' })).toBeVisible();
});

// Two scenes; the first changed in another window after this one saved it,
// and this window's next edit refused. Returns both scene addresses.
async function refusedScene(page: Page, name: string) {
	await newStory(page, name);
	const firstUrl = page.url();
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page.locator('.scene-row')).toHaveCount(2);
	await expect(page).not.toHaveURL(firstUrl);
	const secondUrl = page.url();
	await gotoReady(page, firstUrl);
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	let landed = saved(page);
	await editor.click();
	await page.keyboard.type('The ferry left at dawn.');
	await landed;

	const other = await page.context().newPage();
	await gotoReady(other, firstUrl);
	const otherEditor = other.getByRole('textbox', { name: 'Scene text' });
	await expect(otherEditor).toContainText('The ferry left at dawn.');
	landed = saved(other);
	await otherEditor.click();
	await other.keyboard.press('ControlOrMeta+Home');
	await other.keyboard.type('Rain. ');
	await landed;
	await other.close();

	const refused = page.waitForResponse(
		(r) => isScenePut(r.url(), r.request().method()) && r.status() === 409
	);
	await editor.click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' It was late.');
	await refused;
	return { secondUrl };
}

test('leaving during a conflict asks once, and the edits wait in History', async ({ page }) => {
	test.slow();
	const { secondUrl } = await refusedScene(page, `Pier ${Date.now()}`);
	await page.keyboard.type(' The gulls followed.');

	// Only the app's own question, not the browser's "lose them" one. The
	// edits typed since the refusal go out first, and are refused and kept.
	const dialogs: string[] = [];
	page.on('dialog', (dialog) => {
		dialogs.push(dialog.message());
		void dialog.dismiss();
	});
	const sentFirst = page.waitForResponse(
		(r) => isScenePut(r.url(), r.request().method()) && r.status() === 409
	);
	await page.locator('.scene-row').nth(1).click();
	await sentFirst;
	const prompt = page.getByRole('alertdialog');
	await expect(prompt).toContainText('Leave your edits in History?');
	expect(dialogs).toEqual([]);
	await prompt.getByRole('button', { name: 'Leave', exact: true }).click();
	await expect(page).toHaveURL(secondUrl);
	expect(dialogs).toEqual([]);
	await expect(page.getByRole('alertdialog')).toHaveCount(0);
});

test('leaving during a conflict with edits that cannot be sent offers to stay', async ({
	page
}) => {
	test.slow();
	const { secondUrl } = await refusedScene(page, `Jetty ${Date.now()}`);
	await page.route('**/api/scenes/**', (route) =>
		route.request().method() === 'PUT' ? route.abort() : route.continue()
	);
	await page.keyboard.type(' The gulls followed.');
	const firstUrl = page.url();
	await page.locator('.scene-row').nth(1).click();
	const prompt = page.getByRole('alertdialog');
	await expect(prompt).toContainText('Leave without your latest edits?');
	await expect(prompt).not.toContainText('History');
	await prompt.getByRole('button', { name: 'Cancel' }).click();
	await expect(page).toHaveURL(firstUrl);
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	await expect(editor).toContainText('It was late. The gulls followed.');

	// Back online, the edits go out and the usual question follows.
	await page.unroute('**/api/scenes/**');
	await page.locator('.scene-row').nth(1).click();
	await expect(prompt).toContainText('Leave your edits in History?');
	await prompt.getByRole('button', { name: 'Leave', exact: true }).click();
	await expect(page).toHaveURL(secondUrl);
});

test('keeping mine after renaming only keeps the words written in another window', async ({
	page
}) => {
	test.slow();
	await newStory(page, `Mole ${Date.now()}`);
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	let landed = saved(page);
	await editor.click();
	await page.keyboard.type('The ferry left at dawn.');
	await landed;

	// Another window adds words to the text.
	const other = await page.context().newPage();
	await gotoReady(other, page.url());
	const otherEditor = other.getByRole('textbox', { name: 'Scene text' });
	await expect(otherEditor).toContainText('The ferry left at dawn.');
	landed = saved(other);
	await otherEditor.click();
	await other.keyboard.press('ControlOrMeta+End');
	await other.keyboard.type(' Five hundred new words.');
	await landed;
	await other.close();

	// This window only renames the scene, is refused, and keeps its title.
	const refused = page.waitForResponse(
		(r) => isScenePut(r.url(), r.request().method()) && r.status() === 409
	);
	await page.locator('.editor-title-input').fill('Renamed here');
	await refused;
	landed = saved(page);
	await page.getByRole('button', { name: 'Keep mine' }).click();
	await landed;
	await expect(editor).toContainText('The ferry left at dawn. Five hundred new words.');
	await expect(page.locator('.editor-title-input')).toHaveValue('Renamed here');
	await page.reload();
	await expect(page.locator('.editor-title-input')).toHaveValue('Renamed here');
	await expect(editor).toContainText('The ferry left at dawn. Five hundred new words.');
});

test('leaving with edits held after loading the newer version asks once', async ({ page }) => {
	test.slow();
	const { secondUrl } = await refusedScene(page, `Slip ${Date.now()}`);
	await page.getByRole('button', { name: 'Load newer version' }).click();
	await expect(page.getByRole('button', { name: 'Put my edits back' })).toBeVisible();

	// An edit on the newer version that cannot be sent: only the conflict
	// question, not the page's own "leave unsaved" one as well.
	const dialogs: string[] = [];
	page.on('dialog', (dialog) => {
		dialogs.push(dialog.message());
		void dialog.dismiss();
	});
	await page.route('**/api/scenes/**', (route) =>
		route.request().method() === 'PUT' ? route.abort() : route.continue()
	);
	await page.getByRole('textbox', { name: 'Scene text' }).click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' Later.');
	await page.locator('.scene-row').nth(1).click();
	const prompt = page.getByRole('alertdialog');
	await expect(prompt).toContainText('Leave without your latest edits?');
	expect(dialogs).toEqual([]);
	await page.unroute('**/api/scenes/**');
	await prompt.getByRole('button', { name: 'Leave without them' }).click();
	await expect(page).toHaveURL(secondUrl);
	expect(dialogs).toEqual([]);
});

test('edits sent by Load newer version that are taken stay on screen', async ({ page }) => {
	test.slow();
	await newStory(page, `Quayside ${Date.now()}`);
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	const titleInput = page.locator('.editor-title-input');
	const original = await titleInput.inputValue();
	let landed = saved(page);
	await editor.click();
	await page.keyboard.type('The ferry left at dawn.');
	await landed;

	// Another window renames the scene.
	const other = await page.context().newPage();
	await gotoReady(other, page.url());
	await expect(other.getByRole('textbox', { name: 'Scene text' })).toContainText(
		'The ferry left at dawn.'
	);
	landed = saved(other);
	await other.locator('.editor-title-input').fill('Renamed elsewhere');
	await landed;
	await other.close();

	// This window writes and renames too, and the rename clashes.
	const refused = page.waitForResponse(
		(r) => isScenePut(r.url(), r.request().method()) && r.status() === 409
	);
	await editor.click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' Mine.');
	await titleInput.fill('Renamed here');
	await refused;

	// The writer takes the rename back, so the text alone goes out and lands.
	await titleInput.fill(original);
	landed = saved(page);
	await page.getByRole('button', { name: 'Load newer version' }).click();
	await landed;
	await expect(editor).toContainText('The ferry left at dawn. Mine.');
	await expect(page.getByRole('button', { name: 'Put my edits back' })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Load newer version' })).toHaveCount(0);

	// Later edits save without a conflict.
	landed = saved(page);
	await editor.click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' Later.');
	await landed;
	await page.reload();
	await expect(editor).toContainText('The ferry left at dawn. Mine. Later.');
});

test('keeping a kept copy while another scene holds a conflict asks nothing more', async ({
	page
}) => {
	test.slow();
	const { secondUrl } = await refusedScene(page, `Jetty ${Date.now()}`);
	const firstUrl = page.url();
	await page.locator('.scene-row').nth(1).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Leave', exact: true }).click();
	await expect(page).toHaveURL(secondUrl);

	// The second scene is changed in another window too, and held here.
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	let landed = saved(page);
	await editor.click();
	await page.keyboard.type('The tide turned.');
	await landed;
	const other = await page.context().newPage();
	await gotoReady(other, secondUrl);
	const otherEditor = other.getByRole('textbox', { name: 'Scene text' });
	await expect(otherEditor).toContainText('The tide turned.');
	landed = saved(other);
	await otherEditor.click();
	await other.keyboard.press('ControlOrMeta+Home');
	await other.keyboard.type('Fog. ');
	await landed;
	await other.close();
	const refused = page.waitForResponse(
		(r) => isScenePut(r.url(), r.request().method()) && r.status() === 409
	);
	await editor.click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' Boats came in.');
	await refused;

	// The first scene's copy, listed since the move, is the oldest.
	await page
		.locator('.ce-list li')
		.last()
		.getByRole('button', { name: /Compare and choose/ })
		.click();
	const compare = page.getByRole('dialog');
	await expect(compare).toContainText('It was late.');
	await compare.getByRole('button', { name: 'Keep the conflict copy' }).click();
	await expect(compare).toHaveCount(0);
	await expect(page).toHaveURL(firstUrl);
	await expect(page.getByRole('alertdialog')).toHaveCount(0);
	await expect(editor).toContainText('The ferry left at dawn. It was late.');
	await expect(editor).not.toContainText('Rain.');
});

test('the comparison shows words typed after the refusal', async ({ page }) => {
	test.slow();
	await refusedScene(page, `Quay ${Date.now()}`);
	// The copy is listed as soon as the save is refused.
	const list = page.locator('.ce-list li');
	await expect(list).toHaveCount(1);
	await page.keyboard.type(' The gulls followed.');
	await list
		.first()
		.getByRole('button', { name: /Compare and choose/ })
		.click();
	await expect(page.getByRole('dialog')).toContainText('It was late. The gulls followed.');
});

test('keeping the scene’s version over a held editor settles the copy for good', async ({
	page
}) => {
	test.slow();
	await refusedScene(page, `Slip ${Date.now()}`);
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	await page
		.locator('.ce-list li')
		.getByRole('button', { name: /Compare and choose/ })
		.click();
	const compare = page.getByRole('dialog');
	await expect(compare).toContainText('It was late.');
	await compare.getByRole('button', { name: "Keep the scene's version" }).click();
	await expect(compare).toHaveCount(0);
	// The editor shows the scene's text and holds nothing more.
	await expect(editor).toContainText('Rain. The ferry left at dawn.');
	await expect(editor).not.toContainText('It was late.');
	await expect(page.getByRole('button', { name: 'Load newer version' })).toHaveCount(0);
	// Coming back does not bring the copy back to wait.
	await page.reload();
	await expect(editor).toContainText('Rain. The ferry left at dawn.');
	await expect(page.locator('.ce-list li')).toHaveCount(0);
});

// #2719: the held version held that copy's text, so Put back must not bring it back.
test('keeping the scene’s version over a held version lets the held version go', async ({
	page
}) => {
	test.slow();
	await refusedScene(page, `Strand ${Date.now()}`);
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	await page.getByRole('button', { name: 'Load newer version' }).click();
	await expect(page.getByRole('button', { name: 'Put my edits back' })).toBeVisible();
	await page
		.locator('.ce-list li')
		.getByRole('button', { name: /Compare and choose/ })
		.click();
	const compare = page.getByRole('dialog');
	await expect(compare).toContainText('It was late.');
	await compare.getByRole('button', { name: "Keep the scene's version" }).click();
	await expect(compare).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Put my edits back' })).toHaveCount(0);
	await expect(editor).toContainText('Rain. The ferry left at dawn.');
	await expect(editor).not.toContainText('It was late.');
});

// #2706: a tab still on the text from before a merge offers no Keep mine.
test('edits built before a merge cannot replace the merged scene', async ({ page }) => {
	test.slow();
	const universe = await seedUniverse(`Ness ${Date.now()}vale`);
	const { slug, sceneId } = await seedStory(universe.id, `Ness ${Date.now()} Book`, {
		scene: true
	});
	await gotoReady(page, `/stories/${slug}?scene=${sceneId}`);
	const editor = page.getByRole('textbox', { name: 'Scene text' });
	await expect(editor).toBeVisible();
	// Merged elsewhere meanwhile: the scene's record starts with the merged text.
	await withDb((pool) =>
		pool.query(
			`update scenes set body_md = 'Merged text.', texts_since_restructure = '[]' where id = $1`,
			[sceneId]
		)
	);
	const refused = page.waitForResponse(
		(r) => isScenePut(r.url(), r.request().method()) && r.status() === 409
	);
	await editor.click();
	await page.keyboard.type('Typed in the old tab.');
	await refused;
	await expect(page.getByText('so your latest edits here may hold only part of it')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Keep mine' })).toHaveCount(0);
	await page.getByRole('button', { name: 'Load newer version' }).click();
	await expect(editor).toContainText('Merged text.');
	await expect(page.getByRole('button', { name: 'Put my edits back' })).toHaveCount(0);
	// The edits wait on the story's list, to copy from.
	await expect(page.getByRole('button', { name: /Compare and copy/ })).toHaveCount(1);
});

test('a copy from before a merge is only copied from, then settled', async ({ page, context }) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	const universe = await seedUniverse(`Weir ${Date.now()}vale`);
	const { slug, sceneId } = await seedStory(universe.id, `Weir ${Date.now()} Book`, {
		scene: true
	});
	const copyId = await withDb(async (pool) => {
		await pool.query(`update scenes set body_md = 'Merged text.' where id = $1`, [sceneId]);
		const { rows } = await pool.query<{ id: string }>(
			`insert into refused_edits (owner_id, entity_type, entity_id, body_md, partial)
			 select owner_id, 'scene', $1, 'One part, offline.', true from stories where slug = $2
			 returning id`,
			[sceneId, slug]
		);
		return rows[0].id;
	});
	await gotoReady(page, `/stories/${slug}?scene=${sceneId}`);
	await page.getByRole('button', { name: /Compare and copy/ }).click();
	const compare = page.getByRole('dialog');
	await expect(compare).toContainText('written on a text from before the scene was merged');
	await expect(compare.getByRole('button', { name: 'Keep the conflict copy' })).toHaveCount(0);

	// Copied by hand, the text comes without the labels read to screen readers.
	await compare.getByRole('region', { name: "The conflict copy's text" }).selectText();
	await page.keyboard.press('ControlOrMeta+c');
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('One part, offline.');

	await compare.getByRole('button', { name: 'Copy its text' }).click();
	await expect(compare.getByRole('button', { name: 'Copied' })).toBeVisible();
	await expect(compare.getByRole('status')).toHaveText('Copied');
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('One part, offline.');

	await compare.getByRole('button', { name: "I'm done with this copy" }).click();
	await expect(compare).toHaveCount(0);
	await expect(page.getByRole('button', { name: /Compare and copy/ })).toHaveCount(0);
	const row = await withDb(async (pool) => {
		const { rows } = await pool.query<{ settled: boolean; body: string }>(
			`select r.settled_at is not null as settled, s.body_md as body
			 from refused_edits r join scenes s on s.id = r.entity_id where r.id = $1`,
			[copyId]
		);
		return rows[0];
	});
	expect(row).toEqual({ settled: true, body: 'Merged text.' });
});
