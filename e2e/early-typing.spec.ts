import { expect, test } from '@playwright/test';
import { gotoReady, waitForHydration } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';
import { addEntity } from './plan';

// A field is typeable as soon as the server-rendered page shows, before the
// client takes over (#2261). Holding the client scripts back makes that window
// wide enough to type in every time; what was typed must still save.
test('a scene title typed before the page is ready still saves', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Earlyscene ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Earlyscene ${stamp}`);
	await page.getByLabel('New story').fill(`Early ${stamp}`);
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page).toHaveURL(`/stories/early-${stamp}`);
	await page.getByRole('button', { name: 'New chapter' }).click();
	await expect(page.locator('.chapter-name')).toHaveText('Untitled chapter');
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	const sceneUrl = page.url();

	await page.route('**/_app/immutable/**', async (route) => {
		await new Promise((resolve) => setTimeout(resolve, 1500));
		await route.continue();
	});
	await page.goto(sceneUrl, { waitUntil: 'commit' });
	await page.getByPlaceholder('Untitled scene').fill('Typed early');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await page.unrouteAll({ behavior: 'ignoreErrors' });
	await page.reload();
	await expect(page.getByPlaceholder('Untitled scene')).toHaveValue('Typed early');
});

test('an entity summary typed before the page is ready still saves', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Earlyentity ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, `/universes/earlyentity-${stamp}/plan`);
	await addEntity(page, 'Add character', 'Maren');
	await expect(page).toHaveURL(/entity=/);
	const entityUrl = page.url();

	await page.route('**/_app/immutable/**', async (route) => {
		await new Promise((resolve) => setTimeout(resolve, 1500));
		await route.continue();
	});
	await page.goto(entityUrl, { waitUntil: 'commit' });
	const summary = page.getByPlaceholder('One or two lines. Shown when a mention is hovered.');
	await summary.fill('A ferrywoman.');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await page.unrouteAll({ behavior: 'ignoreErrors' });
	await page.reload();
	await expect(summary).toHaveValue('A ferrywoman.');
});

// The check for early typing stays quiet on a plain load: opening a note or an
// entry with nothing typed sends no save.
test('opening a note or an entity without typing sends no save', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Quietload ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, `/universes/quietload-${stamp}/plan`);
	await addEntity(page, 'Add character', 'Maren');
	await expect(page).toHaveURL(/entity=/);
	const entityUrl = page.url();
	await gotoReady(page, `/universes/quietload-${stamp}/notes`);
	await page.getByRole('button', { name: 'New note' }).click();
	await expect(page).toHaveURL(/note=/);
	const noteUrl = page.url();

	const saves: string[] = [];
	page.on('request', (request) => {
		if (request.method() === 'PUT') saves.push(request.url());
	});
	for (const url of [entityUrl, noteUrl]) {
		await gotoReady(page, url);
		// Past the 800ms autosave pause.
		await page.waitForTimeout(1500);
	}
	expect(saves).toEqual([]);
	await expect(page.locator('.saved')).toHaveCount(0);
});

// Typing over a name selected before the client takes over replaces it (#2720).
// Svelte drops the server-rendered value attribute on hydration and puts the
// value back, which collapsed the selection: the typing landed after the old
// name ("VeyraMaren"). The scripts are held until the name is selected, so the
// client always takes over between the select and the typing.
test('a name selected before the page is ready is replaced by what is typed', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Earlyname ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, `/universes/earlyname-${stamp}/plan`);
	await addEntity(page, 'Add character', 'Veyra');
	await expect(page).toHaveURL(/entity=/);
	const entityUrl = page.url();

	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route('**/_app/immutable/**', async (route) => {
		await held;
		await route.continue();
	});
	await page.goto(entityUrl, { waitUntil: 'commit' });
	const name = page.getByPlaceholder('Name', { exact: true });
	await expect(name).toHaveValue('Veyra');
	await name.evaluate((el: HTMLInputElement) => el.select());
	release();
	await waitForHydration(page);
	await page.keyboard.insertText('Maren');
	await expect(name).toHaveValue('Maren');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);

	await page.unrouteAll({ behavior: 'ignoreErrors' });
	await page.reload();
	await expect(name).toHaveValue('Maren');
});
