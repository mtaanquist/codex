import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';
import { addEntity } from './plan';
import { savedWith } from './saves';

// The story import round trip: write a story, download its export zip, and
// import the zip back through the library's import modal preview flow.
test('story import: preview and import a story export zip', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	const universeName = `Importland ${stamp}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(universeName);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${universeName} - settings`);
	await gotoReady(page, '/');
	await startStoryInUniverse(page, universeName);
	await page.getByLabel('New story').fill('Roundtrip');
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page.locator('.story-title')).toHaveText('Roundtrip');
	const storySlug = page.url().match(/stories\/([^/?]+)/)![1];

	// One chapter, one scene with prose, and a story note on a character.
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	await page.getByPlaceholder('Untitled scene').fill('Tollgate');
	await page.locator('.cm-content').click();
	const save = page.waitForResponse(
		(response) =>
			response.url().includes('/api/scenes/') &&
			response.request().method() === 'PUT' &&
			response.ok() &&
			(response.request().postData() ?? '').includes('They paid in silver.')
	);
	await page.keyboard.type('They paid in silver.');
	await save;

	await gotoReady(page, `/stories/${storySlug}/plan`);
	await addEntity(page, 'Add character', 'Bram');
	const noteSave = savedWith(page, '/api/characters/', 'Keeps the gate.');
	await page.getByPlaceholder('Notes that apply only to this story.').fill('Keeps the gate.');
	await noteSave;

	// Prepare the export (built in the worker), wait for it to land, then feed
	// it back through the import form.
	const exportUrl = `/stories/${storySlug}/settings/export`;
	await gotoReady(page, exportUrl);
	await page.getByRole('button', { name: 'Prepare markdown (.zip)' }).click();
	const downloadLink = page.locator('.export-row a', { hasText: 'Download' }).first();
	await expect(async () => {
		// Navigate by GET; page.reload() here would re-submit the prepare POST.
		await gotoReady(page, exportUrl);
		await expect(downloadLink).toBeVisible({ timeout: 1000 });
	}).toPass({ timeout: 60_000 });
	const archive = await page.request.get((await downloadLink.getAttribute('href'))!);
	expect(archive.status()).toBe(200);
	const zipBytes = await archive.body();

	// Feed it back through the import modal, opened from the universe's New
	// story menu on the library. Picking a file previews it at once.
	await gotoReady(page, '/');
	await page
		.locator('.universe-section', { hasText: universeName })
		.getByRole('button', { name: 'New story', exact: true })
		.click();
	await page.getByRole('menuitem', { name: 'Import a story into this universe...' }).click();
	const dialog = page.getByRole('dialog', { name: 'Import a story' });
	await expect(dialog).toBeVisible();
	await dialog.locator('input[name="archive"]').setInputFiles({
		name: 'roundtrip.zip',
		mimeType: 'application/zip',
		buffer: zipBytes
	});

	const report = dialog.locator('.import-report');
	await expect(report).toContainText('"Roundtrip": 1 chapter, 1 scene');
	await expect(report).toContainText('A story named "Roundtrip" already exists');
	await expect(report).toContainText('Bram');
	await expect(report).toContainText('matches an existing entry');

	await page.getByRole('button', { name: 'Import story' }).click();
	await expect(report).toContainText('Imported 1 scene and 1 story note');
	await page.getByRole('link', { name: 'Open the story' }).click();

	// The imported copy carries the chapter, scene, and prose.
	await expect(page.locator('.story-title')).toHaveText('Roundtrip');
	await expect(page.locator('.chapter-name')).toHaveText('Chapter 1');
	await page.locator('.scene-row', { hasText: 'Tollgate' }).click();
	await expect(page.locator('.cm-content')).toContainText('They paid in silver.');
});
