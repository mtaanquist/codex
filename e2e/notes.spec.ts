import { expect, test, type Page, type Route } from '@playwright/test';
import { gotoReady, waitForHydration } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';

// The Notes view: reach it from the editor's right-rail Notes panel, write a
// note that persists, pin it, and confirm a story note shows under the
// universe view's reach via the "From the universe" peek.
test('write, persist, and pin a story note', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Notefall ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Notefall ${stamp}`);
	await page.getByLabel('New story').fill(`Logs ${stamp}`);
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page).toHaveURL(`/stories/logs-${stamp}`);

	// Notes lives in the right rail: the panel is the way in, and with no
	// notes yet it offers the first one, landing on the Notes page.
	await page.getByRole('tab', { name: 'Notes' }).click();
	await expect(page.locator('.panel-body:not([hidden])')).toContainText('No notes in this story');
	await page.getByRole('link', { name: 'All notes' }).click();
	await page.getByRole('button', { name: 'New note', exact: true }).click();
	await expect(page).toHaveURL(new RegExp(`/stories/logs-${stamp}/notes\\?note=`));

	// The strip on the Notes page lights nothing: Notes is not a mode.
	await expect(page.locator('.mode-strip .seg-btn')).toHaveCount(3);
	await expect(page.locator('.mode-strip .seg-btn.active')).toHaveCount(0);
	await expect(page.locator('.mode-note')).toContainText('Notes sit beside every mode');

	await page.getByPlaceholder('Untitled note').fill('Table talk');
	await page.getByRole('textbox', { name: 'Note text' }).click();
	await page.keyboard.type('The party met at the Broken Crown.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	// It survives a reload.
	await page.reload();
	await expect(page.getByPlaceholder('Untitled note')).toHaveValue('Table talk');
	await expect(page.locator('.cm-content')).toContainText('The party met at the Broken Crown.');

	// Pin it; it lands under the Pinned group in the sidebar.
	await page.getByRole('button', { name: 'Pin' }).click();
	await expect(page.locator('.group-label', { hasText: 'Pinned' })).toBeVisible();

	// One panel applies to a note, so the pane wears a title instead of a strip.
	await expect(page.locator('.pane.right .panel-strip')).toHaveCount(0);
	await expect(page.locator('.pane.right .panel-head-title')).toHaveText('History');
	await expect(page.locator('.pane.right .panel-head-sub')).toHaveText('this note');

	// A universe note shows in the story view under "From the universe".
	await gotoReady(page, `/universes/notefall-${stamp}/notes`);
	await page.getByRole('button', { name: 'New note' }).click();
	await page.getByPlaceholder('Untitled note').fill('World fact');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await gotoReady(page, `/stories/logs-${stamp}/notes`);
	await expect(page.locator('.group-label', { hasText: 'From the universe' })).toBeVisible();
	await expect(page.locator('.note-row', { hasText: 'World fact' })).toBeVisible();
});

// The Notes panel beside the prose: the notes attached to the open scene, and
// one action that makes another.
test('a note on the open scene, from the Notes panel in Write', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Scenenote ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Scenenote ${stamp}`);
	await page.getByLabel('New story').fill(`Attached ${stamp}`);
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page).toHaveURL(`/stories/attached-${stamp}`);

	await page.getByRole('button', { name: 'New chapter' }).click();
	await expect(page.locator('.chapter-name')).toHaveText('Untitled chapter');
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);

	// The Notes panel is always on the strip, and starts empty.
	await expect(page.getByRole('tab', { name: 'Reference' })).toBeVisible();
	await page.getByRole('tab', { name: 'Notes' }).click();
	await expect(page.locator('.panel-body:not([hidden])')).toContainText('No notes in this story');

	// The action opens an empty note over the page, and the panel lists it with a
	// count on the tab once it holds something.
	const card = page.locator('.notes-card');
	await page.getByRole('button', { name: 'New note on this scene' }).click();
	await card.getByLabel('Note title').fill('Check the ledger count');
	await expect(card.getByRole('status')).toHaveText('Saved');
	await card.getByRole('button', { name: 'Close' }).click();
	const notesTab = page.getByRole('tab', { name: 'Notes' });
	await expect(notesTab.locator('.seg-count')).toHaveText('1');
	await notesTab.click();
	await expect(page.locator('.panel-body:not([hidden])')).toContainText('Check the ledger count');

	// Arrow keys walk the strip, and the selected tab carries the state the
	// screen reader hears as well as the skin.
	await notesTab.press('Home');
	await expect(page.getByRole('tab', { name: 'Reference' })).toHaveAttribute(
		'aria-selected',
		'true'
	);
	await expect(notesTab).toHaveAttribute('aria-selected', 'false');

	// The shortcut opens the list with New note highlighted, so Enter starts one.
	// Esc goes back a level each time, and the cursor ends where it was.
	const prose = page.getByRole('textbox', { name: 'Scene text' });
	await prose.click();
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	const search = card.getByRole('combobox', { name: 'Search all notes' });
	await expect(search).toBeFocused();
	await expect(card.getByRole('option', { selected: true })).toHaveText('New note');
	await page.keyboard.press('Enter');
	await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
	await page.keyboard.type(`Ledger follow-up ${stamp}`);
	// Straight back, before the save went out: nothing typed is lost.
	await page.keyboard.press('Escape');
	await expect(search).toBeFocused();
	await expect(card.getByRole('option', { selected: true })).toContainText(
		`Ledger follow-up ${stamp}`
	);
	await expect(page.getByRole('button', { name: 'Notes, 2 made here' })).toBeVisible();
	await expect(notesTab.locator('.seg-count')).toHaveText('2');

	// Opened again with the keys, the cursor is at the end, ready to add.
	await page.keyboard.press('Enter');
	await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
	await page.keyboard.type(' tomorrow');
	await expect(card.getByRole('status')).toHaveText('Saved');
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	await expect(card).toHaveCount(0);
	await expect(prose).toBeFocused();

	// An empty new note leaves nothing, and the arrows reach the others.
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await page.keyboard.press('Enter');
	await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
	await page.keyboard.press('Escape');
	const here = card.getByRole('group', { name: 'On this scene' });
	await expect(here.getByRole('option')).toHaveCount(2);
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('Enter');
	await expect(card.getByLabel('Note title')).toHaveValue('Check the ledger count');

	// The card stays over the next page; search finds a note from anywhere.
	await page.getByRole('link', { name: 'Library', exact: true }).click();
	await expect(page).toHaveURL('/');
	await expect(card.getByLabel('Note title')).toHaveValue('Check the ledger count');
	await card.getByRole('button', { name: 'Close' }).click();
	await page.keyboard.press('ControlOrMeta+KeyK');
	await page.getByRole('combobox', { name: 'Search everything' }).fill(`${stamp} tomorrow`);
	await page.getByRole('option', { name: `Ledger follow-up ${stamp} tomorrow` }).click();
	await expect(card.getByRole('textbox', { name: 'Note text' })).toHaveText(
		`Ledger follow-up ${stamp} tomorrow`
	);

	// On the story's Review page too.
	await gotoReady(page, `/stories/attached-${stamp}/review`);
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await card.getByRole('option', { name: `Ledger follow-up ${stamp} tomorrow` }).click();
	await expect(card.getByRole('textbox', { name: 'Note text' })).toHaveText(
		`Ledger follow-up ${stamp} tomorrow`
	);

	// Taken out of the story, it opens in full among all notes.
	await card.getByLabel('Belongs to').selectOption('No story');
	await card.getByRole('button', { name: 'Open in full' }).click();
	await expect(page).toHaveURL(/\/notes\?note=/);
	await expect(page).not.toHaveURL(/stories/);
	await expect(page.locator('main .cm-content')).toHaveText(`Ledger follow-up ${stamp} tomorrow`);
});

// New note is a plain form post, so the note opens on a full page load and its
// title field is typeable before the client takes over (#2259). Holding the
// client scripts back makes that window wide enough to type in every time.
test('a note title typed before the page is ready still saves', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Earlytype ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, `/universes/earlytype-${stamp}/notes`);

	await page.route('**/_app/immutable/**', async (route) => {
		await new Promise((resolve) => setTimeout(resolve, 1500));
		await route.continue();
	});
	await page.getByRole('button', { name: 'New note' }).click();
	await page.getByPlaceholder('Untitled note').fill('Typed early');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await page.unrouteAll({ behavior: 'ignoreErrors' });
	await page.reload();
	await expect(page.getByPlaceholder('Untitled note')).toHaveValue('Typed early');
});

test('keeping my text after a conflict keeps a rename made in another window', async ({ page }) => {
	test.slow();
	await gotoReady(page, '/');
	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Renamevale ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, `/universes/renamevale-${stamp}/notes`);
	await page.getByRole('button', { name: 'New note' }).click();
	await page.getByPlaceholder('Untitled note').fill('First name');
	await page.getByRole('textbox', { name: 'Note text' }).click();
	await page.keyboard.type('Old text.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	// Another window renames the note.
	const other = await page.context().newPage();
	await gotoReady(other, page.url());
	await expect(other.getByPlaceholder('Untitled note')).toHaveValue('First name');
	await other.getByPlaceholder('Untitled note').fill('Renamed elsewhere');
	await expect(other.locator('.saved')).toHaveText(/Saved just now/);
	await other.close();

	// This window edits only the text, is refused, and keeps its text.
	await page.getByRole('textbox', { name: 'Note text' }).click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' Mine.');
	await page.getByRole('button', { name: 'Keep mine' }).click();
	await expect(page.getByPlaceholder('Untitled note')).toHaveValue('Renamed elsewhere');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	await page.reload();
	await expect(page.getByPlaceholder('Untitled note')).toHaveValue('Renamed elsewhere');
	await expect(page.locator('.cm-content')).toContainText('Old text. Mine.');
});

// The first save lands while the writer is back in the page, and the plus starts
// another note before the first was stored.
test('a new note saving leaves the cursor alone, and the plus starts another', async ({ page }) => {
	await gotoReady(page, '/notes');
	const stamp = Date.now();
	const card = page.locator('.notes-card');
	const text = card.getByRole('textbox', { name: 'Note text' });
	const filter = page.getByPlaceholder('Filter by title or first words...');
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await page.keyboard.press('Enter');
	await expect(text).toBeFocused();
	await page.keyboard.type(`First ${stamp}`);
	await card.getByRole('button', { name: 'New note' }).click();
	await expect(text).toHaveText(/^Jot anything|^$/);
	await expect(text).toBeFocused();
	await page.keyboard.type(`Second ${stamp}`);
	await filter.click();
	await expect(card.getByRole('status')).toHaveText('Saved');
	await expect(page.locator('.note-row', { hasText: String(stamp) })).toHaveCount(2);
	await expect(filter).toBeFocused();

	// Its own page takes over from the card, with what was just typed.
	await text.click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' and more');
	await page.locator('.note-row', { hasText: `Second ${stamp}` }).click();
	await expect(page.locator('#main .cm-content')).toHaveText(`Second ${stamp} and more`);
	await expect(card).toHaveCount(0);

	// Back and forward keep working around it.
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await page.goBack();
	await expect(page).toHaveURL('/notes');
	await card.getByRole('option', { name: new RegExp(`Second ${stamp}`) }).click();
	await expect(text).toHaveText(`Second ${stamp} and more`);
	await page.goForward();
	await expect(page.locator('#main .cm-content')).toHaveText(`Second ${stamp} and more`);
	await expect(card).toHaveCount(0);
	// Opened while the page change is still loading, the card keeps the cursor.
	await page.route('**/__data.json*', async (route) => {
		await new Promise((done) => setTimeout(done, 600));
		await route.continue();
	});
	await page.goBack();
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await expect(card.getByRole('combobox')).toBeFocused();
	await expect(page.locator('#main .cm-content')).toHaveCount(0);
	await expect(card.getByRole('combobox')).toBeFocused();

	// Enter pressed before the matches came opens the first of them.
	await page.keyboard.type(`First ${stamp}`);
	await page.keyboard.press('Enter');
	await expect(text).toHaveText(`First ${stamp}`);
	await page.unrouteAll({ behavior: 'wait' });

	// Changed in the card after the pointer passed over the link to its page, which
	// Kit read then: the page still opens with the new words.
	const first = page.locator('.note-row', { hasText: `First ${stamp}` });
	await first.hover();
	await page.waitForTimeout(500);
	await text.focus();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' again');
	await expect(card.getByRole('status')).toHaveText('Saved');
	await card.getByRole('button', { name: 'Close' }).dispatchEvent('click');
	await first.dispatchEvent('click');
	await expect(page.locator('#main .cm-content')).toHaveText(`First ${stamp} again`);
});

// Neither the server nor the device takes the text: closing asks first.
test('the notes card asks before closing would lose text', async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, 'indexedDB', { value: undefined });
		// As on plain http, which has no crypto.randomUUID.
		Object.defineProperty(crypto, 'randomUUID', { value: undefined });
	});
	await gotoReady(page, '/');
	const card = page.locator('.notes-card');
	const text = card.getByRole('textbox', { name: 'Note text' });
	await page.route('**/api/notes/**', (route) => route.abort());
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await page.keyboard.press('Enter');
	await expect(text).toBeFocused();
	await page.keyboard.type('Only here.');
	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: 'Cancel' }).click();
	await expect(text).toHaveText('Only here.');
	await page.unrouteAll({ behavior: 'ignoreErrors' });
	await card.getByRole('button', { name: 'Close' }).click();
	await expect(card).toHaveCount(0);
	await gotoReady(page, '/notes');
	await expect(page.locator('.note-row', { hasText: 'Only here.' }).first()).toBeVisible();
});

// Saved once, then the connection goes: leaving must not load the page again.
test('leaving a note whose last words are not saved keeps the page', async ({ page }) => {
	await gotoReady(page, '/');
	const card = page.locator('.notes-card');
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await page.keyboard.press('Enter');
	await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
	await page.keyboard.type(`Weigh the grain ${Date.now()}.`);
	await expect(card.getByRole('status')).toHaveText('Saved');
	await page.route('**/api/notes/**', (route) => route.abort());
	await page.route('**/__data.json*', (route) => route.abort());
	await page.evaluate(() => document.body.setAttribute('data-same-page', ''));
	await page.keyboard.type(' Twice.');
	await expect(card.getByRole('status')).not.toHaveText(/^(Saving\.\.\.|Saved|)$/);
	await page.keyboard.press('Escape');
	await expect(card.getByRole('combobox')).toBeFocused();
	await page.waitForTimeout(500);
	await expect(page.locator('body[data-same-page]')).toHaveCount(1);
});

// Everything below holds the network back, so the writer always acts first.
const slowly = (page: Page, url: string, ms = 700) =>
	page.route(url, async (route) => {
		await new Promise((done) => setTimeout(done, ms));
		await route.continue().catch(() => {});
	});

// A scene to write in, with one note made on it.
async function sceneWithNote(page: Page, stamp: number) {
	await gotoReady(page, '/');
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Slow ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Slow ${stamp}`);
	await page.getByLabel('New story').fill(`Slowly ${stamp}`);
	await page.getByRole('button', { name: 'Create story' }).click();
	await page.getByRole('button', { name: 'New chapter' }).click();
	await expect(page.locator('.chapter-name')).toHaveText('Untitled chapter');
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	await page.getByRole('tab', { name: 'Notes' }).click();
	const card = page.locator('.notes-card');
	await page.getByRole('button', { name: 'New note on this scene' }).click();
	await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
	await page.keyboard.type(`Toll ${stamp}`);
	await expect(card.getByRole('status')).toHaveText('Saved');
	const prose = page.getByRole('textbox', { name: 'Scene text' });
	return { card, prose, option: card.getByRole('option', { name: `Toll ${stamp}` }) };
}

test('a slow note leaves the cursor in the scene the writer went back to', async ({ page }) => {
	const stamp = Date.now();
	const { card, prose, option } = await sceneWithNote(page, stamp);

	// The page's own list follows without the page being read again.
	const reads: string[] = [];
	page.on('request', (request) => {
		if (request.url().includes('__data.json')) reads.push(request.url());
	});
	await card.getByRole('button', { name: 'Close' }).click();
	const listed = page.locator('.panel-body:not([hidden]) .r-line', { hasText: `Toll ${stamp}` });
	await expect(listed).toBeVisible();
	expect(reads).toEqual([]);

	// Opened from the page, then back to the scene while it is on its way.
	await slowly(page, '**/api/notes/*?open');
	await listed.click();
	await expect(card.getByRole('status')).toHaveText('Opening...');
	await prose.click();
	await page.keyboard.type('The bell ');
	await expect(card.getByRole('textbox', { name: 'Note text' })).toHaveText(`Toll ${stamp}`);
	await page.keyboard.type('rang.');
	await expect(prose).toHaveText('The bell rang.');

	// The card's own Close button gives the cursor back to the scene.
	await card.getByRole('button', { name: 'Close' }).click();
	await expect(prose).toBeFocused();

	// Enter in a search still on its way opens nothing over the scene either.
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await expect(option).toBeVisible();
	await slowly(page, /\/api\/notes\?q=/);
	await page.keyboard.type(`Toll ${stamp}`);
	await page.keyboard.press('Enter');
	// Not its middle, which the card can cover.
	await prose.click({ position: { x: 4, y: 4 } });
	await expect(option).toHaveAttribute('aria-selected', 'true');
	await page.waitForTimeout(300);
	await expect(card.getByRole('combobox')).toBeVisible();
	await expect(prose).toBeFocused();
});

test('a slow note does not take the cursor from the command palette', async ({ page }) => {
	const stamp = Date.now();
	const { card } = await sceneWithNote(page, stamp);
	await card.getByRole('button', { name: 'Close' }).click();
	await slowly(page, '**/api/notes/*?open');
	await page.locator('.panel-body:not([hidden]) .r-line', { hasText: `Toll ${stamp}` }).click();
	await page.keyboard.press('ControlOrMeta+KeyK');
	const palette = page.getByRole('combobox', { name: 'Search everything' });
	await expect(palette).toBeFocused();
	await page.keyboard.type('find ');
	await expect(card.getByLabel('Note title')).toBeAttached();
	await page.keyboard.type('the bell');
	await expect(palette).toHaveValue('find the bell');
	await expect(card.locator('.cm-content')).toHaveText(`Toll ${stamp}`);
	// Out of the palette, the next words go to the note.
	await page.keyboard.press('Escape');
	await page.keyboard.type(' paid');
	await expect(card.locator('.cm-content')).toHaveText(`Toll ${stamp} paid`);
});

test('a note left while its save is slow comes back with its last words', async ({ page }) => {
	const stamp = Date.now();
	const { card } = await sceneWithNote(page, stamp);
	await gotoReady(page, '/notes');
	const row = page.locator('.note-row', { hasText: `Toll ${stamp}` });
	const text = card.getByRole('textbox', { name: 'Note text' });
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await card.getByRole('option', { name: `Toll ${stamp}` }).click();
	await expect(text).toBeFocused();

	// From the card to its page: the first save fails, the last one is slow.
	let tries = 0;
	await page.route('**/api/notes/*', async (route) => {
		if (route.request().method() !== 'PUT') return route.continue();
		if (++tries === 1) return route.fulfill({ status: 503, body: '' });
		await new Promise((done) => setTimeout(done, 1500));
		await route.continue();
	});
	await page.keyboard.type(' one');
	await card.getByRole('button', { name: 'Close' }).click();
	await row.click();
	const own = page.locator('#main .cm-content');
	await expect(own).toHaveText(`Toll ${stamp} one`);

	// From its page to the card.
	await own.click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' two');
	await page.getByRole('link', { name: 'Library', exact: true }).click();
	await expect(page).toHaveURL('/');
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await card.getByRole('option', { name: `Toll ${stamp}` }).click();
	await expect(text).toHaveText(`Toll ${stamp} one two`);
	await page.keyboard.type(' three');
	await expect(card.getByRole('status')).toHaveText('Saved');
	await expect(page.locator('.revision-banner')).toHaveCount(0);
});

test('Back to a note changed in the card shows the change', async ({ page }) => {
	const stamp = Date.now();
	const { card } = await sceneWithNote(page, stamp);
	await card.getByRole('button', { name: 'New note' }).click();
	await expect(card.getByLabel('Note title')).toHaveValue('');
	await card.getByLabel('Note title').fill(`Other ${stamp}`);
	await expect(card.getByRole('status')).toHaveText('Saved');
	await gotoReady(page, '/notes');
	const row = page.locator('.note-row', { hasText: `Toll ${stamp}` });
	await row.click();
	await expect(page.locator('#main .cm-content')).toHaveText(`Toll ${stamp}`);
	await page.locator('.note-row', { hasText: `Other ${stamp}` }).click();
	await expect(page.locator('#main').getByLabel('Note title')).toHaveValue(`Other ${stamp}`);

	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await card.getByRole('option', { name: `Toll ${stamp}` }).click();
	await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
	// Kit reads the note's page as the pointer passes over its link.
	const read = page.waitForResponse(/__data\.json/);
	await row.hover();
	await read;
	await page.keyboard.type(' again');
	await expect(card.getByRole('status')).toHaveText('Saved');
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	await expect(card).toHaveCount(0);
	await page.goBack();
	await expect(page.locator('#main .cm-content')).toHaveText(`Toll ${stamp} again`);
});

test('the mark in the notes list stays on its note when the list is read again', async ({
	page
}) => {
	const stamp = Date.now();
	const { card, option } = await sceneWithNote(page, stamp);
	// Back to the list and out, then in again before the list has been read.
	await slowly(page, /\/api\/notes\?/);
	await page.keyboard.type(' and tax');
	await card.getByRole('button', { name: 'Back to the list' }).click();
	await expect(card.getByRole('combobox')).toBeFocused();
	await page.keyboard.press('Escape');
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await expect(option).toBeVisible();
	await page.waitForTimeout(1500);
	await expect(card.getByRole('option', { selected: true })).toHaveText('New note');
	await page.keyboard.press('ArrowDown');
	await expect(option).toHaveAttribute('aria-selected', 'true');

	// Another note goes above it: the mark moves along.
	await page.evaluate(async (title) => {
		const url = new URL(location.href);
		await fetch(`/api/notes/${crypto.randomUUID()}`, {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				title,
				bodyMd: 'Above.',
				create: {
					storyId: null,
					universeId: null,
					origin: { kind: 'scene', id: url.searchParams.get('scene'), name: 'Scene' }
				}
			})
		});
	}, `Newer ${stamp}`);
	await page.getByRole('link', { name: 'Library', exact: true }).click();
	await expect(card.getByRole('option', { name: `Newer ${stamp}` })).toBeVisible();
	await expect(option).toHaveAttribute('aria-selected', 'true');
});

test('a note opened in full takes along what is typed meanwhile', async ({ page }) => {
	const stamp = Date.now();
	const { card } = await sceneWithNote(page, stamp);
	await slowly(page, '**/api/notes/**');
	await card.getByRole('button', { name: 'Open in full' }).click();
	await card.getByRole('textbox', { name: 'Note text' }).click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' paid twice');
	await expect(page).toHaveURL(/notes\?note=/);
	await expect(page.locator('#main .cm-content')).toHaveText(`Toll ${stamp} paid twice`);
	await expect(card).toHaveCount(0);
	await expect(page.locator('.revision-banner')).toHaveCount(0);
	await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a note on its way to the card is not also open on its page', async ({ page }) => {
	const stamp = Date.now();
	await sceneWithNote(page, stamp);
	await gotoReady(page, '/notes');
	const card = page.locator('.notes-card');
	const row = page.locator('.note-row', { hasText: `Toll ${stamp}` });
	const option = card.getByRole('option', { name: `Toll ${stamp}` });

	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await slowly(page, '**/api/notes/*?open');
	await option.click();
	await row.click();
	await expect(page.locator('#main .cm-content')).toHaveText(`Toll ${stamp}`);
	await page.waitForTimeout(1000);
	await expect(card).toHaveCount(0);

	// The other way round: its page is on the way, and the card is asked for it.
	await gotoReady(page, '/notes');
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await expect(option).toBeVisible();
	await slowly(page, '**/__data.json*');
	await row.click();
	await option.click();
	await expect(page.locator('#main .cm-content')).toHaveText(`Toll ${stamp}`);
	await expect(card).toHaveCount(0);
});

test('a note first saved while a page loads is in the list on that page', async ({ page }) => {
	await gotoReady(page, '/');
	const text = `Oats ${Date.now()}`;
	const card = page.locator('.notes-card');
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await page.keyboard.press('Enter');
	await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
	// The page's data is read before the note is made, and arrives after it.
	await page.route('**/notes/__data.json*', async (route) => {
		const response = await route.fetch();
		await new Promise((done) => setTimeout(done, 2000));
		await route.fulfill({ response });
	});
	const asked = page.waitForRequest(/\/notes\/__data\.json/);
	await page.evaluate(() => {
		const link = Object.assign(document.createElement('a'), { href: '/notes' });
		document.body.append(link);
		link.click();
		link.remove();
	});
	await asked;
	await page.keyboard.type(text);
	await expect(card.getByRole('status')).toHaveText('Saved');
	await expect(page).toHaveURL('/notes');
	await expect(page.locator('.note-row', { hasText: text })).toHaveCount(1);
});

// The note of sceneWithNote, and another, on the All notes page.
async function twoNotes(page: Page, stamp: number) {
	const { card } = await sceneWithNote(page, stamp);
	await card.getByRole('button', { name: 'New note' }).click();
	await expect(card.getByLabel('Note title')).toHaveValue('');
	await card.getByLabel('Note title').fill(`Other ${stamp}`);
	await expect(card.getByRole('status')).toHaveText('Saved');
	await gotoReady(page, '/notes');
	const row = (name: string) => page.locator('.note-row', { hasText: `${name} ${stamp}` });
	return { card, row, own: page.locator('#main .cm-content') };
}

test('Back goes one page, with unsaved text here and the note there changed in the card', async ({
	page
}) => {
	const stamp = Date.now();
	const { card, row, own } = await twoNotes(page, stamp);
	await row('Toll').click();
	await expect(own).toHaveText(`Toll ${stamp}`);
	await row('Other').click();
	await expect(page.locator('#main').getByLabel('Note title')).toHaveValue(`Other ${stamp}`);
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await card.getByRole('option', { name: `Toll ${stamp}` }).click();
	await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
	await page.keyboard.type(' paid');
	await expect(card.getByRole('status')).toHaveText('Saved');
	await card.getByRole('button', { name: 'Close' }).click();
	await own.click();
	await page.keyboard.type('Unsaved.');
	await page.goBack();
	await expect(own).toHaveText(`Toll ${stamp} paid`);
	await page.waitForTimeout(500);
	await expect(page).toHaveURL(/note=/);
	await page.goForward();
	await expect(own).toHaveText('Unsaved.');
});

test('a note opened in full while another page loads is open once', async ({ page }) => {
	const stamp = Date.now();
	const { card, row, own } = await twoNotes(page, stamp);
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await card.getByRole('option', { name: `Toll ${stamp}` }).click();
	const text = card.getByRole('textbox', { name: 'Note text' });
	await expect(text).toBeFocused();
	await slowly(page, '**/__data.json*', 1000);
	await row('Other').click();
	await card.getByRole('button', { name: 'Open in full' }).click();
	await text.click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' to');
	await expect(card).toHaveCount(0);
	// The page took it over, cursor and all.
	await expect(own).toBeFocused();
	await page.keyboard.type(' the last');
	await expect(own).toHaveText(`Toll ${stamp} to the last`);
	await page.keyboard.press('ControlOrMeta+KeyZ');
	await expect(own).not.toHaveText(`Toll ${stamp} to the last`);
	await expect(page.locator('.revision-banner')).toHaveCount(0);
});

test('a save that never answers holds up nothing', async ({ page }) => {
	const stamp = Date.now();
	const { card, row, own } = await twoNotes(page, stamp);
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await card.getByRole('option', { name: `Toll ${stamp}` }).click();
	await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
	const held: Route[] = [];
	let answers = false;
	await page.route('**/api/notes/*', (route) => {
		if (route.request().method() === 'PUT' && !answers) held.push(route);
		else void route.continue();
	});
	await page.keyboard.type(' kept');
	await card.getByRole('button', { name: 'Close' }).click();
	await row('Toll').click();
	await expect(own).toHaveText(`Toll ${stamp} kept`, { timeout: 3000 });
	await row('Other').click();
	await expect(page.locator('#main').getByLabel('Note title')).toHaveValue(`Other ${stamp}`, {
		timeout: 3000
	});
	// Its row follows once the save lands, though the note was left long before.
	await expect(row('Toll')).not.toContainText('kept');
	answers = true;
	for (const route of held) await route.continue();
	await expect(row('Toll')).toContainText('kept');
});

test('a title being typed goes on in the title when the page takes the note over', async ({
	page
}) => {
	const stamp = Date.now();
	const { card, own } = await twoNotes(page, stamp);
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await card.getByRole('option', { name: `Toll ${stamp}` }).click();
	await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
	await slowly(page, '**/__data.json*', 1000);
	await card.getByRole('button', { name: 'Open in full' }).click();
	await card.getByLabel('Note title').click();
	await page.keyboard.type('Ab');
	await page.keyboard.press('ArrowLeft');
	await expect(card).toHaveCount(0);
	await page.keyboard.type('xyz');
	await expect(page.locator('#main').getByLabel('Note title')).toHaveValue('Axyzb');
	await expect(own).toHaveText(`Toll ${stamp}`);
});

// Changes a note as another device would.
const changeElsewhere = (page: Page, id: string, bodyMd: string) =>
	page.evaluate(
		([id, bodyMd]) =>
			fetch(`/api/notes/${id}`, {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ title: null, bodyMd })
			}),
		[id, bodyMd]
	);

test('the newest reading of a note is shown, wherever it was open', async ({ page }) => {
	const stamp = Date.now();
	const { card, row, own } = await twoNotes(page, stamp);
	const id = new URL((await row('Toll').getAttribute('href'))!, page.url()).searchParams.get(
		'note'
	)!;
	const text = card.getByRole('textbox', { name: 'Note text' });
	const openInCard = async () => {
		await page.keyboard.press('ControlOrMeta+Alt+KeyN');
		await card.getByRole('option', { name: `Toll ${stamp}` }).click();
		await expect(text).toBeFocused();
	};

	// Open here and not touched, changed elsewhere, then its page opened.
	await openInCard();
	await changeElsewhere(page, id, `Toll ${stamp} elsewhere`);
	await card.getByRole('button', { name: 'Open in full' }).click();
	await expect(own).toHaveText(`Toll ${stamp} elsewhere`);

	// The newer version loaded after a conflict, not the page read before it.
	await gotoReady(page, '/notes');
	await openInCard();
	const read = page.waitForResponse(/__data\.json/);
	await row('Toll').hover();
	await read;
	await changeElsewhere(page, id, `Toll ${stamp} again`);
	await page.keyboard.type(' mine');
	await card.getByRole('button', { name: 'Load newer version' }).click();
	await expect(text).toHaveText(`Toll ${stamp} again`);
	await card.locator('.revision-banner').getByRole('button', { name: 'Close' }).click();
	await card.getByRole('button', { name: 'Close' }).click();
	await row('Toll').click();
	await expect(own).toHaveText(`Toll ${stamp} again`);

	// Also while a version of the writer's own waits to be put back.
	await gotoReady(page, '/notes');
	await openInCard();
	await changeElsewhere(page, id, `Toll ${stamp} third`);
	await page.keyboard.type(' mine');
	await card.getByRole('button', { name: 'Load newer version' }).click();
	await expect(text).toHaveText(`Toll ${stamp} third`);
	await changeElsewhere(page, id, `Toll ${stamp} fourth`);
	await card.getByRole('button', { name: 'Open in full' }).click();
	await expect(own).toHaveText(`Toll ${stamp} fourth`);
	await expect(page.locator('#main .revision-banner')).toBeVisible();
});

test('a note given up but still open goes on saving what is typed next', async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, 'indexedDB', { value: undefined });
	});
	await gotoReady(page, '/notes');
	const stamp = Date.now();
	const card = page.locator('.notes-card');
	const text = card.getByRole('textbox', { name: 'Note text' });
	let refusing = true;
	await page.route('**/api/notes/*', async (route) => {
		if (route.request().method() !== 'PUT' || !refusing) return route.continue();
		await new Promise((done) => setTimeout(done, 700));
		await route.fulfill({ status: 503, body: '' });
	});
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await page.keyboard.press('Enter');
	await expect(text).toBeFocused();
	await page.keyboard.type(`Barge ${stamp}`);
	await card.getByRole('button', { name: 'New note' }).click();
	await page.getByPlaceholder('Filter by title or first words...').click();
	await page.getByRole('button', { name: 'Leave without them' }).click();
	await expect(text).toHaveText(`Barge ${stamp}`);
	await text.click();
	await page.keyboard.press('ControlOrMeta+End');
	const failed = page.waitForResponse(
		(response) => response.status() === 503 && !!response.request().postData()?.includes('and tow')
	);
	await page.keyboard.type(' and tow');
	await failed;
	refusing = false;
	await expect(card.getByRole('status')).toHaveText('Saved', { timeout: 15_000 });
	const row = page.locator('.note-row', { hasText: `Barge ${stamp} and tow` });
	await expect(row).toBeVisible();

	// Given up again, stored all the same, and taken over by its page.
	refusing = true;
	await text.click();
	await page.keyboard.type(' it');
	await card.getByRole('button', { name: 'New note' }).click();
	await page.getByPlaceholder('Filter by title or first words...').click();
	await page.getByRole('button', { name: 'Leave without them' }).click();
	refusing = false;
	await expect(card.getByRole('status')).toHaveText('Saved', { timeout: 15_000 });
	await row.click();
	const own = page.locator('#main .cm-content');
	await expect(own).toContainText(`Barge ${stamp}`);
	await expect(card).toHaveCount(0);
	refusing = true;
	await own.click();
	const refused = page.waitForResponse((response) => response.status() === 503);
	await page.keyboard.type('Late. ');
	await refused;
	refusing = false;
	await expect(page.locator('.saved')).toHaveText(/Saved just now/, { timeout: 15_000 });
});

test('a note left unsaved asks nothing, and says so when it is refused', async ({ page }) => {
	const stamp = Date.now();
	const { card, row } = await twoNotes(page, stamp);
	const idOf = async (name: string) =>
		new URL((await row(name).getAttribute('href'))!, page.url()).searchParams.get('note')!;
	const ids = [await idOf('Toll'), await idOf('Other')];
	const other = await page.context().newPage();
	await gotoReady(other, '/account');
	let away = true;
	await page.route('**/api/notes/*', (route) =>
		route.request().method() === 'PUT' && away ? route.abort() : route.continue()
	);
	let asked = 0;
	page.on('dialog', (dialog) => {
		asked++;
		void dialog.accept();
	});
	const writeAndLeave = async (name: string) => {
		await page.keyboard.press('ControlOrMeta+Alt+KeyN');
		await card.getByRole('option', { name: `${name} ${stamp}` }).click();
		await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
		await page.keyboard.type(' mine');
		await expect(card.getByRole('status')).toHaveText('Offline, kept on this device');
		await card.getByRole('button', { name: 'Close' }).click();
		await expect(card).toHaveCount(0);
	};

	await writeAndLeave('Toll');
	await writeAndLeave('Other');
	for (const id of ids) await changeElsewhere(other, id, `${stamp} elsewhere`);
	away = false;
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
	// One notice for each, also with both let go at once.
	const notices = page.getByRole('button', { name: 'Changed elsewhere' });
	await expect(notices).toContainText('(2)', { timeout: 30_000 });
	await page.waitForTimeout(1000);
	await expect(notices).toContainText('(2)');

	await gotoReady(page, '/notes');
	away = true;
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await page.keyboard.press('Enter');
	await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
	await page.keyboard.type('Third');
	await expect(card.getByRole('status')).toHaveText('Offline, kept on this device');
	await card.getByRole('button', { name: 'Close' }).click();
	await page.waitForTimeout(500);
	await page.reload();
	expect(asked).toBe(0);
});

test('the save status follows a note while a revision of it is open', async ({ page }) => {
	const stamp = Date.now();
	const { row, own } = await twoNotes(page, stamp);
	await row('Toll').click();
	await expect(own).toHaveText(`Toll ${stamp}`);
	await page.getByRole('button', { name: 'Checkpoint now' }).click();
	const preview = page.getByRole('link', { name: 'Preview' }).first();
	await expect(preview).toBeVisible();
	let refusing = true;
	await page.route('**/api/notes/*', (route) =>
		refusing && route.request().method() === 'PUT'
			? route.fulfill({ status: 503, body: '' })
			: route.continue()
	);
	await own.click();
	await page.keyboard.type('Late. ');
	await preview.click();
	await expect(page.locator('.revision-banner-title')).toHaveText('Viewing a past revision');
	const status = page.locator('.saved');
	await expect(status).toHaveText(/Not saved/);
	refusing = false;
	await expect(status).toHaveText(/Saved just now/, { timeout: 15_000 });
});

test('Open in full finds a note moved elsewhere meanwhile', async ({ page }) => {
	const stamp = Date.now();
	const { card } = await sceneWithNote(page, stamp);
	const row = card.getByRole('option', { name: `Toll ${stamp}` });
	await card.getByRole('button', { name: 'Close' }).click();
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await row.click();
	const text = card.getByRole('textbox', { name: 'Note text' });
	await expect(text).toBeFocused();
	const id = await page.evaluate(async (stamp) => {
		const { notes } = await (await fetch('/api/notes?of=all')).json();
		const { id } = notes.find((note: unknown) => JSON.stringify(note).includes(`Toll ${stamp}`));
		const answer = await fetch(`/api/notes/${id}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ storyId: null, universeId: null })
		});
		return answer.ok ? id : null;
	}, stamp);
	expect(id).toBeTruthy();
	await card.getByRole('button', { name: 'Open in full' }).click();
	await expect(page).toHaveURL(`/notes?note=${id}`);
	await expect(page.locator('#main .cm-content')).toHaveText(`Toll ${stamp}`);
});

test('Back after a full page load shows the note as it was saved', async ({ page }) => {
	const stamp = Date.now();
	const { row, own } = await twoNotes(page, stamp);
	await gotoReady(page, (await row('Toll').getAttribute('href'))!);
	await own.click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' paid');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	await gotoReady(page, '/account');
	await page.goBack();
	await expect(own).toHaveText(`Toll ${stamp} paid`);
});

// Written while the server cannot be reached and left: the outbox makes it later.
test('a new note written offline is made once the server is back', async ({ page }) => {
	await gotoReady(page, '/');
	const text = `Ask the miller ${Date.now()}.`;
	const card = page.locator('.notes-card');
	await page.route('**/api/notes/**', (route) => route.abort());
	await page.keyboard.press('ControlOrMeta+Alt+KeyN');
	await page.keyboard.press('Enter');
	await expect(card.getByRole('textbox', { name: 'Note text' })).toBeFocused();
	await page.keyboard.type(text);
	await expect(card.getByRole('status')).not.toHaveText(/^(Saving\.\.\.|Saved|)$/);
	// Back to the list: with nothing saved, the page is not loaded again, which
	// would leave it when there is no connection.
	await page.route('**/__data.json*', (route) => route.abort());
	await page.evaluate(() => document.body.setAttribute('data-same-page', ''));
	await page.keyboard.press('Escape');
	await expect(card.getByRole('combobox')).toBeFocused();
	await page.waitForTimeout(500);
	await expect(page.locator('body[data-same-page]')).toHaveCount(1);
	await page.unrouteAll({ behavior: 'ignoreErrors' });
	await page.reload();
	await waitForHydration(page);
	await expect(async () => {
		await gotoReady(page, '/notes');
		await expect(page.locator('.note-row', { hasText: text })).toHaveCount(1, { timeout: 1000 });
	}).toPass();
});

test('undo after loading a newer version does not bring the replaced text back', async ({
	page
}) => {
	test.slow();
	await gotoReady(page, '/');
	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Undovale ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, `/universes/undovale-${stamp}/notes`);
	await page.getByRole('button', { name: 'New note' }).click();
	const text = page.getByRole('textbox', { name: 'Note text' });
	await text.click();
	await page.keyboard.type('Old text.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	const other = await page.context().newPage();
	await gotoReady(other, page.url());
	await other.getByRole('textbox', { name: 'Note text' }).click();
	await other.keyboard.press('ControlOrMeta+End');
	await other.keyboard.type(' Newer.');
	await expect(other.locator('.saved')).toHaveText(/Saved just now/);
	await other.close();

	await text.click();
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' Mine.');
	await page.getByRole('button', { name: 'Load newer version' }).click();
	await expect(text).toHaveText('Old text. Newer.');
	await text.click();
	await page.keyboard.press('ControlOrMeta+z');
	await expect(text).toHaveText('Old text. Newer.');
	// Typing here still undoes.
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type(' More.');
	await page.keyboard.press('ControlOrMeta+z');
	await expect(text).toHaveText('Old text. Newer.');
});
