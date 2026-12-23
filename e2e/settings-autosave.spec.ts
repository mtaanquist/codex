import { expect, test, type Browser, type Page } from '@playwright/test';
import { gotoReady } from './navigate';
import { seedStory, seedUniverse } from './library';

// The Details forms save as the writer moves between fields (#1573). A save
// landing while the writer types elsewhere, or in the same field again, must
// not move focus or put back an older value.

// Holds each Details save back, so it lands while the writer is typing.
async function slowSaves(page: Page) {
	await page.route(/\?\/update$/, async (route) => {
		await new Promise((resolve) => setTimeout(resolve, 400));
		await route.continue();
	});
}

// A page that has not run its script (a slow load, or a script that failed).
async function withoutScript(browser: Browser, baseURL: string | undefined) {
	const context = await browser.newContext({
		baseURL,
		javaScriptEnabled: false,
		storageState: 'e2e/.auth/e2e.json'
	});
	return { context, page: await context.newPage() };
}

async function newStory(page: Page) {
	const stamp = Date.now();
	const universe = await seedUniverse(`Autosave world ${stamp}`);
	const { slug } = await seedStory(universe.id, `Autosave ${stamp}`);
	await gotoReady(page, `/stories/${slug}/settings`);
	return { slug, stamp, universeUrl: `/universes/${universe.slug}` };
}

test('typing in the next field while a save lands keeps focus and text', async ({ page }) => {
	await newStory(page);
	await slowSaves(page);
	await page.locator('#st-description').fill('A courier races the ash north.');
	await page.locator('#st-style-notes').click();
	const text = 'Epic fantasy serial, omniscient narrator, formal prose.';
	const saved = page.waitForResponse(/\?\/update$/);
	await page.keyboard.type(text, { delay: 25 });
	await saved;
	await expect(page.locator('#st-style-notes')).toHaveValue(text);
	await expect(page.locator('#st-style-notes')).toBeFocused();
	// Leaving the field saves it, once.
	let posts = 0;
	page.on('request', (request) => {
		if (request.method() === 'POST' && request.url().endsWith('?/update')) posts += 1;
	});
	const final = page.waitForResponse(/\?\/update$/);
	await page.locator('#st-style-notes').press('Tab');
	await final;
	await page.waitForTimeout(200);
	expect(posts).toBe(1);
	await expect(page.getByRole('status')).toHaveText('Saved.');
	await page.reload();
	await expect(page.locator('#st-description')).toHaveValue('A courier races the ash north.');
	await expect(page.locator('#st-style-notes')).toHaveValue(text);
});

test('going back into a field before its save lands keeps the newer text', async ({ page }) => {
	await newStory(page);
	await slowSaves(page);
	const field = page.locator('#st-brief');
	await field.fill('First half');
	await field.press('Tab');
	const saved = page.waitForResponse(/\?\/update$/);
	await field.click();
	await page.keyboard.press('End');
	await page.keyboard.type(', second half', { delay: 25 });
	await saved;
	await page.waitForTimeout(300);
	await expect(field).toHaveValue('First half, second half');
	const final = page.waitForResponse(/\?\/update$/);
	await field.press('Tab');
	await final;
	await expect(page.getByRole('status')).toHaveText('Saved.');
	await page.reload();
	await expect(page.locator('#st-brief')).toHaveValue('First half, second half');
});

// Each save posts every field, so two saves of one form in flight at once
// could reach the server out of order and keep the older text (#1928). The
// second save waits for the first to land.
test('a save made while another is slow to reach the server keeps the newer text', async ({
	page
}) => {
	await newStory(page);
	let first = true;
	await page.route(/\?\/update$/, async (route) => {
		if (first) {
			first = false;
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}
		await route.continue();
	});
	const posts: string[] = [];
	page.on('requestfinished', (request) => {
		if (request.method() === 'POST' && request.url().endsWith('?/update'))
			posts.push(request.postData() ?? '');
	});
	await page.locator('#st-description').fill('A courier races the ash north.');
	await page.locator('#st-style-notes').click();
	await page.keyboard.type('Omniscient narrator.');
	await page.locator('#st-description').click();
	await expect.poll(() => posts.length).toBe(2);
	expect(posts[1]).toContain('styleNotes=Omniscient+narrator.');
	await expect(page.getByRole('status')).toHaveText('Saved.');
	await page.reload();
	await expect(page.locator('#st-description')).toHaveValue('A courier races the ash north.');
	await expect(page.locator('#st-style-notes')).toHaveValue('Omniscient narrator.');
});

// A save queued behind a slow one posts the form as it was when the writer
// left the field, so a title still being typed when the earlier save lands is
// not saved half-typed and does not move the story's address (#1941).
test('a save queued while the title is being typed does not rename the story', async ({ page }) => {
	const { slug, stamp } = await newStory(page);
	const held: (() => void)[] = [];
	await page.route(/\?\/update$/, async (route) => {
		await new Promise<void>((resolve) => held.push(resolve));
		await route.continue();
	});
	const posts: string[] = [];
	page.on('request', (request) => {
		if (request.method() === 'POST' && request.url().endsWith('?/update'))
			posts.push(request.postData() ?? '');
	});
	await page.locator('#st-description').fill('A courier races the ash north.');
	await page.locator('#st-style-notes').click();
	await expect.poll(() => held.length).toBe(1);
	await page.locator('#st-style-notes').fill('Omniscient narrator.');
	const title = page.locator('#st-title');
	await title.click();
	await page.keyboard.press('ControlOrMeta+a');
	await page.keyboard.type('The Lo');
	// The first save lands while the title is half-typed, and the queued one goes.
	held.shift()!();
	await expect.poll(() => held.length).toBe(1);
	expect(posts[1]).toContain('styleNotes=Omniscient+narrator.');
	expect(posts[1]).toContain(`title=Autosave+${stamp}`);
	held.shift()!();
	await expect(page.getByRole('status')).toHaveText('Saved.');
	await expect(page).toHaveURL(`/stories/${slug}/settings`);
	await expect(title).toBeFocused();
	await page.keyboard.type(`ng Road ${stamp}`);
	await title.press('Tab');
	await expect.poll(() => held.length).toBe(1);
	expect(posts[2]).toContain(`title=The+Long+Road+${stamp}`);
	held.shift()!();
	await expect(page).toHaveURL(`/stories/the-long-road-${stamp}/settings`);
	expect(posts).toHaveLength(3);
});

test('renaming and typing in the next field keeps both', async ({ page }) => {
	const { stamp } = await newStory(page);
	await slowSaves(page);
	await page.locator('#st-title').fill(`Renamed ${stamp}`);
	await page.locator('#st-title').press('Tab');
	await expect(page.locator('#st-author')).toBeFocused();
	const renamed = page.waitForResponse(/\?\/update$/);
	await page.keyboard.type('A. Writer', { delay: 50 });
	await renamed;
	await expect(page).toHaveURL(`/stories/renamed-${stamp}/settings`);
	await expect(page.locator('#st-author')).toHaveValue('A. Writer');
	await page.locator('#st-author').press('Tab');
	await expect(page.getByRole('status')).toHaveText('Saved.');
	await gotoReady(page, `/stories/renamed-${stamp}/settings`);
	await expect(page.locator('#st-author')).toHaveValue('A. Writer');
});

test('renaming and then leaving by a sidebar link does not end on a missing page', async ({
	page
}) => {
	const { stamp } = await newStory(page);
	await slowSaves(page);
	await page.locator('#st-title').fill(`Moved ${stamp}`);
	await page
		.getByRole('navigation', { name: 'Story settings' })
		.getByRole('link', { name: 'Editor' })
		.click();
	// The rename saves first, then the link goes on to the new address.
	await expect(page).toHaveURL(`/stories/moved-${stamp}/settings/editor`);
	await expect(page.getByLabel('Editing mode')).toBeVisible();
});

// Back pressed from a renamed title saves it, replaces the old settings
// address, and goes on to the story at its new address (#1723).
test('renaming and then pressing Back lands on the renamed story', async ({ page }) => {
	const { slug, stamp } = await newStory(page);
	await gotoReady(page, `/stories/${slug}`);
	await page.evaluate((href) => {
		const link = document.createElement('a');
		link.href = href;
		link.id = 'to-settings';
		link.textContent = 'Settings';
		document.body.append(link);
	}, `/stories/${slug}/settings`);
	await page.locator('#to-settings').click();
	await expect(page).toHaveURL(`/stories/${slug}/settings`);
	await slowSaves(page);
	await page.locator('#st-title').fill(`Backed ${stamp}`);
	await page.evaluate(() => history.back());
	await expect(page).toHaveURL(`/stories/backed-${stamp}`);
	await expect(page.locator('.story-title')).toHaveText(`Backed ${stamp}`);
	// The old settings address was replaced in the history by the new one.
	await page.evaluate(() => history.back());
	await expect(page).toHaveURL(`/stories/backed-${stamp}/settings`);
	await expect(page.locator('#st-title')).toHaveValue(`Backed ${stamp}`);
});

// A settings page reached by id (as the Assistant links a universe's
// suggestions) moves to its slug address, so a rename followed by a sidebar
// link still lands on the renamed page (#1691).
test('a settings page reached by id moves to its slug address', async ({ page }) => {
	const { slug, stamp } = await newStory(page);
	// The Details form posts by id.
	const action = await page.locator('form:has(#st-title)').getAttribute('action');
	const id = action!.split('/')[2];
	expect(id).not.toBe(slug);
	await gotoReady(page, `/stories/${id}/settings`);
	await expect(page).toHaveURL(`/stories/${slug}/settings`);
	await slowSaves(page);
	await page.locator('#st-title').fill(`Moved ${stamp}`);
	await page
		.getByRole('navigation', { name: 'Story settings' })
		.getByRole('link', { name: 'Editor' })
		.click();
	await expect(page).toHaveURL(`/stories/moved-${stamp}/settings/editor`);
	await expect(page.getByLabel('Editing mode')).toBeVisible();
});

// A Details save refreshes the page data; a genre ticked on Publish, not yet
// saved, must stay ticked (#1651).
test('a genre ticked on Publish stays ticked when a Details save lands', async ({ page }) => {
	await newStory(page);
	const sections = page.getByRole('navigation', { name: 'Story settings' });
	await sections.getByRole('link', { name: 'Publish' }).click();
	await expect(page).toHaveURL(/\/settings\/publish$/);
	const fantasy = page.getByRole('checkbox', { name: 'Fantasy' });
	await fantasy.check();
	await sections.getByRole('link', { name: 'Details' }).click();
	const description = page.locator('#st-description');
	await description.fill('A courier races the ash north.');
	const refreshed = page.waitForResponse(/__data\.json/);
	await description.press('Tab');
	await refreshed;
	await sections.getByRole('link', { name: 'Publish' }).click();
	await expect(fantasy).toBeChecked();
});

// The rename commits at once but its answer arrives late, so the next field's
// save is posted, and answered, while the page still has its old address. That
// save must land and the page must stay (#1667).
async function slowRenameAnswer(page: Page) {
	let first = true;
	await page.route(/\?\/update$/, async (route) => {
		if (!first) return route.continue();
		first = false;
		const response = await route.fetch();
		await new Promise((resolve) => setTimeout(resolve, 1500));
		await route.fulfill({ response });
	});
}

test('a story field saved while a rename is still saving is kept', async ({ page }) => {
	const { stamp } = await newStory(page);
	await slowRenameAnswer(page);
	await page.locator('#st-title').fill(`Raced ${stamp}`);
	await page.locator('#st-title').press('Tab');
	await expect(page.locator('#st-author')).toBeFocused();
	await page.keyboard.type('A. Writer');
	const second = page.waitForResponse(
		(response) =>
			/\?\/update$/.test(response.url()) &&
			(response.request().postData() ?? '').includes('author=A.+Writer')
	);
	await page.keyboard.press('Tab');
	expect((await second).ok()).toBe(true);
	await expect(page).toHaveURL(`/stories/raced-${stamp}/settings`);
	await expect(page.locator('#st-author')).toHaveValue('A. Writer');
	await gotoReady(page, `/stories/raced-${stamp}/settings`);
	await expect(page.locator('#st-title')).toHaveValue(`Raced ${stamp}`);
	await expect(page.locator('#st-author')).toHaveValue('A. Writer');
});

test('a universe field saved while a rename is still saving is kept', async ({ page }) => {
	const stamp = Date.now();
	const universe = await seedUniverse(`Race world ${stamp}`);
	await gotoReady(page, `/universes/${universe.slug}`);
	await slowRenameAnswer(page);
	await page.locator('#u-name').fill(`Raced world ${stamp}`);
	await page.locator('#u-name').press('Tab');
	await expect(page.locator('#u-description')).toBeFocused();
	await page.keyboard.type('Ash and bells.');
	const second = page.waitForResponse(
		(response) =>
			/\?\/update$/.test(response.url()) &&
			(response.request().postData() ?? '').includes('description=Ash+and+bells.')
	);
	await page.keyboard.press('Tab');
	expect((await second).ok()).toBe(true);
	await expect(page).toHaveURL(`/universes/raced-world-${stamp}`);
	await expect(page.locator('#u-description')).toHaveValue('Ash and bells.');
	await gotoReady(page, `/universes/raced-world-${stamp}`);
	await expect(page.locator('#u-description')).toHaveValue('Ash and bells.');
});

// Moving to another universe's settings in the app starts its fields afresh,
// so a name typed on the first is not saved as a rename of the second (#1699).
test("moving to another universe's settings shows that universe's name", async ({ page }) => {
	const stamp = Date.now();
	const create = async (name: string) => `/universes/${(await seedUniverse(name)).slug}`;
	const other = await create(`Other world ${stamp}`);
	await gotoReady(page, await create(`First world ${stamp}`));
	await page.locator('#u-name').fill(`Renamed world ${stamp}`);
	await page.locator('#u-name').press('Tab');
	await expect(page).toHaveURL(`/universes/renamed-world-${stamp}`);
	// No link in the app reaches another universe's settings yet.
	await page.evaluate((href) => {
		const link = document.createElement('a');
		link.href = href;
		link.id = 'to-other-universe';
		link.textContent = 'Other';
		document.body.append(link);
	}, other);
	await page.locator('#to-other-universe').click();
	await expect(page).toHaveURL(other);
	await expect(page.locator('#u-name')).toHaveValue(`Other world ${stamp}`);
});

// The text boxes hold the stored text before the page's script runs, so they
// never show empty and a save from that state does not post them empty (#1683).
test('the Details text boxes hold the stored text before the script runs', async ({
	page,
	browser,
	baseURL
}) => {
	const { slug, universeUrl } = await newStory(page);
	const description = 'A courier races the ash north.';
	const style = 'Epic fantasy serial, omniscient narrator.';
	await page.locator('#st-description').fill(description);
	await page.locator('#st-style-notes').fill(style);
	const saved = page.waitForResponse(
		(response) =>
			/\?\/update$/.test(response.url()) &&
			(response.request().postData() ?? '').includes('styleNotes=Epic')
	);
	await page.locator('#st-style-notes').press('Tab');
	expect((await saved).ok()).toBe(true);
	await gotoReady(page, universeUrl);
	await page.locator('#u-description').fill('Ash and bells.');
	const universeSaved = page.waitForResponse(/\?\/update$/);
	await page.locator('#u-description').press('Tab');
	expect((await universeSaved).ok()).toBe(true);

	const plain = await withoutScript(browser, baseURL);
	try {
		await plain.page.goto(`/stories/${slug}/settings`);
		await expect(plain.page.locator('#st-description')).toHaveValue(description);
		await expect(plain.page.locator('#st-style-notes')).toHaveValue(style);

		await plain.page.goto(universeUrl);
		await expect(plain.page.locator('#u-description')).toHaveValue('Ash and bells.');
	} finally {
		await plain.context.close();
	}
});

// A save that fails (no connection, a server fault) keeps the page and the
// typed text, says it was not saved, and the next blur saves it (#1681).
test('a failed save keeps the page and the text, and the next blur retries', async ({ page }) => {
	await newStory(page);
	await page.route(/\?\/update$/, (route) => route.abort());
	const field = page.locator('#st-description');
	await field.fill('A courier races the ash north.');
	await field.press('Tab');
	await expect(page.getByRole('alert')).toHaveText(
		'Your change was not saved. Check your connection and try again.'
	);
	await expect(page.locator('#st-title')).toBeVisible();
	await expect(field).toHaveValue('A courier races the ash north.');
	await page.unroute(/\?\/update$/);
	const saved = page.waitForResponse(/\?\/update$/);
	await page.keyboard.press('Tab');
	await saved;
	await expect(page.getByRole('status')).toHaveText('Saved.');
	await page.reload();
	await expect(page.locator('#st-description')).toHaveValue('A courier races the ash north.');
});

// Following a link while a save has failed tries the save again first, and
// stays on the page if it fails again, so the change is not lost (#1692).
test('leaving after a failed save waits for the save, and stays if it fails', async ({ page }) => {
	const { slug } = await newStory(page);
	await page.route(/\?\/update$/, (route) => route.abort());
	const field = page.locator('#st-description');
	await field.fill('A courier races the ash north.');
	await field.press('Tab');
	const alert = page.getByRole('alert');
	await expect(alert).toHaveText('Your change was not saved. Check your connection and try again.');
	const editorLink = page
		.getByRole('navigation', { name: 'Story settings' })
		.getByRole('link', { name: 'Editor' });
	await editorLink.click();
	await expect(alert).toHaveText('Your change was not saved. Check your connection and try again.');
	await page.waitForTimeout(300);
	await expect(page).toHaveURL(`/stories/${slug}/settings`);
	await expect(field).toHaveValue('A courier races the ash north.');
	// Once the connection is back, the same link saves and then goes on.
	await page.unroute(/\?\/update$/);
	await editorLink.click();
	await expect(page).toHaveURL(`/stories/${slug}/settings/editor`);
	await gotoReady(page, `/stories/${slug}/settings`);
	await expect(page.locator('#st-description')).toHaveValue('A courier races the ash north.');
});

// Another form's save reloads the page data, which writes the stored value
// back into a field showing `value={data...}`. Text whose save failed is put
// back, so the retry on leaving saves it and not the old value (#1907).
test('text whose save failed survives another form saving, and is what the retry sends', async ({
	page
}) => {
	const { slug } = await newStory(page);
	await gotoReady(page, `/stories/${slug}/settings/goals`);
	await page.route(/\?\/saveGoals$/, (route) => route.abort());
	const target = page.locator('#goal-target');
	await target.fill('50000');
	await target.press('Tab');
	await expect(page.getByRole('alert')).toHaveText(
		'Your change was not saved. Check your connection and try again.'
	);
	// The Details form sits on the same page (its section is hidden); a change
	// there saves it, and that is the first reload since the page loaded.
	const details = page.waitForResponse(/\?\/update$/);
	await page.locator('#st-brief').evaluate((input: HTMLInputElement) => {
		input.value = 'A courier races the ash north.';
		input.dispatchEvent(new Event('change', { bubbles: true }));
	});
	expect((await details).ok()).toBe(true);
	// The Details form says it saved once the reload that follows the save is
	// done, and the goal is checked after that.
	await expect(page.locator('form:has(#st-brief) [role="status"]')).toHaveText('Saved.');
	await expect(target).toHaveValue('50000');
	await page.unroute(/\?\/saveGoals$/);
	const retry = page.waitForRequest(/\?\/saveGoals$/);
	await page
		.getByRole('navigation', { name: 'Story settings' })
		.getByRole('link', { name: 'Editor' })
		.click();
	const sent = new URLSearchParams((await retry).postDataBuffer()?.toString() ?? '');
	expect(sent.get('targetWords')).toBe('50000');
	await expect(page).toHaveURL(`/stories/${slug}/settings/editor`);
	await gotoReady(page, `/stories/${slug}/settings/goals`);
	await expect(page.locator('#goal-target')).toHaveValue('50000');
});

// A link clicked straight from an edited field (no Tab first) starts the save
// on the way; the navigation waits for it, and stays if it fails (#1697).
test('a link clicked straight from a field whose save fails stays on the page', async ({
	page
}) => {
	const { slug } = await newStory(page);
	await page.route(/\?\/update$/, (route) => route.abort());
	const field = page.locator('#st-description');
	await field.fill('A courier races the ash north.');
	const libraryLink = page.getByRole('banner').getByRole('link', { name: 'Library', exact: true });
	await libraryLink.click();
	const alert = page.getByRole('alert');
	await expect(alert).toHaveText('Your change was not saved. Check your connection and try again.');
	await expect(alert).toBeInViewport();
	await page.waitForTimeout(300);
	await expect(page).toHaveURL(`/stories/${slug}/settings`);
	await expect(field).toHaveValue('A courier races the ash north.');
	await page.unroute(/\?\/update$/);
	await libraryLink.click();
	await expect(page).not.toHaveURL(/\/settings/);
	await gotoReady(page, `/stories/${slug}/settings`);
	await expect(page.locator('#st-description')).toHaveValue('A courier races the ash north.');
});

test('a sidebar link clicked straight from a field whose save fails keeps the section', async ({
	page
}) => {
	const { slug } = await newStory(page);
	await page.route(/\?\/update$/, (route) => route.abort());
	const field = page.locator('#st-style-notes');
	await field.fill('Omniscient narrator, formal prose.');
	const editorLink = page
		.getByRole('navigation', { name: 'Story settings' })
		.getByRole('link', { name: 'Editor' });
	await editorLink.click();
	const alert = page.getByRole('alert');
	await expect(alert).toHaveText('Your change was not saved. Check your connection and try again.');
	await expect(alert).toBeInViewport();
	await page.waitForTimeout(300);
	await expect(page).toHaveURL(`/stories/${slug}/settings`);
	await expect(field).toBeVisible();
	await expect(field).toHaveValue('Omniscient narrator, formal prose.');
	await page.unroute(/\?\/update$/);
	await editorLink.click();
	await expect(page).toHaveURL(`/stories/${slug}/settings/editor`);
	await gotoReady(page, `/stories/${slug}/settings`);
	await expect(page.locator('#st-style-notes')).toHaveValue('Omniscient narrator, formal prose.');
});

// A link clicked straight from an edited field while the save is slow goes on
// once the save lands.
test('a link clicked straight from a field waits for a slow save, then goes on', async ({
	page
}) => {
	const { slug } = await newStory(page);
	await slowSaves(page);
	await page.locator('#st-brief').fill('Ash and bells.');
	await page
		.getByRole('navigation', { name: 'Story settings' })
		.getByRole('link', { name: 'Editor' })
		.click();
	await expect(page).toHaveURL(`/stories/${slug}/settings/editor`);
	await gotoReady(page, `/stories/${slug}/settings`);
	await expect(page.locator('#st-brief')).toHaveValue('Ash and bells.');
});

test('closing the tab after a failed save asks first', async ({ page }) => {
	await newStory(page);
	await page.route(/\?\/update$/, (route) => route.abort());
	await page.locator('#st-description').fill('A courier races the ash north.');
	await page.locator('#st-description').press('Tab');
	await expect(page.getByRole('alert')).toBeVisible();
	const dialog = page.waitForEvent('dialog');
	await page.close({ runBeforeUnload: true });
	const asked = await dialog;
	expect(asked.type()).toBe('beforeunload');
	await asked.accept();
});

// Back pressed from a field on one story's settings saves that field to that
// story, not to the story the Back press was going to (#1721).
test('a field saved by a Back press goes to its own story, not the one Back goes to', async ({
	page
}) => {
	const first = await newStory(page);
	const second = await newStory(page);
	await gotoReady(page, `/stories/${first.slug}/settings/goals`);
	const target = page.getByLabel('Target words (optional)');
	await expect(target).toHaveValue('');
	// Move to the second story's Goals in the app, as the command palette does.
	await page.evaluate((href) => {
		const link = document.createElement('a');
		link.href = href;
		link.id = 'to-other-story';
		link.textContent = 'Other';
		document.body.append(link);
	}, `/stories/${second.slug}/settings/goals`);
	await page.locator('#to-other-story').click();
	await expect(page).toHaveURL(`/stories/${second.slug}/settings/goals`);
	await target.fill('42000');
	const saved = page.waitForRequest(
		(request) => request.method() === 'POST' && request.url().includes('?/saveGoals')
	);
	await page.evaluate(() => history.back());
	expect(new URL((await saved).url()).pathname).toBe(`/stories/${second.slug}/settings/goals`);
	await expect(page).toHaveURL(`/stories/${first.slug}/settings/goals`);
	await gotoReady(page, `/stories/${second.slug}/settings/goals`);
	await expect(target).toHaveValue('42000');
	await gotoReady(page, `/stories/${first.slug}/settings/goals`);
	await expect(target).toHaveValue('');
});

// Two windows on the same form: each save posts every field (#2764).
test('a details page left open does not replace text written in another window', async ({
	page
}) => {
	const { universeUrl } = await newStory(page);
	const other = await page.context().newPage();
	await gotoReady(other, page.url());
	const save = async (on: Page, action: () => Promise<unknown>) => {
		const answered = on.waitForResponse(/\?\/update$/);
		await action();
		await answered;
		await expect(on.getByText('Saving...')).toBeHidden();
	};
	const fill = (on: Page, field: string, text: string) =>
		save(on, async () => {
			await on.locator(field).fill(text);
			await on.locator(field).blur();
		});

	await fill(other, '#st-description', 'Written in the other window.');
	const oldUrl = page.url();
	await fill(other, '#st-title', `Renamed ${crypto.randomUUID().slice(0, 8)}`);
	await expect(other).not.toHaveURL(oldUrl);
	// Another field here: the description stays, and the page follows the rename.
	await fill(page, '#st-author', 'A. Vane');
	await expect(page).toHaveURL(other.url());
	await page.reload();
	await expect(page.locator('#st-description')).toHaveValue('Written in the other window.');
	await expect(page.locator('#st-author')).toHaveValue('A. Vane');

	// The same field in both: nothing is replaced until the writer chooses.
	await fill(other, '#st-description', 'Longer, in the other window.');
	const answered = page.waitForResponse(/\?\/update$/);
	const chosenAt = page.url();
	const library = page.getByRole('link', { name: 'Library' }).first();
	await page.locator('#st-description').fill('Mine.');
	await library.click();
	await answered;
	const notice = page.getByRole('group', { name: 'Changed in another window' });
	await expect(notice.getByRole('textbox')).toHaveValue('Longer, in the other window.');
	await expect(page.locator('#st-description')).toHaveValue('Mine.');
	await expect(notice).toBeInViewport();
	// Leaving waits for the choice, then goes on.
	await library.click();
	expect(page.url()).toBe(chosenAt);
	await notice.getByRole('button', { name: 'Keep what I wrote here' }).click();
	await expect(page).toHaveURL('/');
	await gotoReady(page, chosenAt);
	await expect(page.locator('#st-description')).toHaveValue('Mine.');

	// A universe's form too, taking the other version.
	await gotoReady(page, universeUrl);
	await gotoReady(other, universeUrl);
	await fill(other, '#u-description', 'A world, in the other window.');
	await page.locator('#u-description').fill('My world.');
	await page.locator('#u-description').blur();
	await save(page, () => notice.getByRole('button', { name: 'Use the other version' }).click());
	await page.reload();
	await expect(page.locator('#u-description')).toHaveValue('A world, in the other window.');
});
