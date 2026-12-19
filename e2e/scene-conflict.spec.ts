import { expect, test, type Page } from '@playwright/test';
import { gotoReady } from './navigate';
import { newStory } from './library';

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
	await compare.getByRole('button', { name: 'Keep the kept copy' }).click();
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
