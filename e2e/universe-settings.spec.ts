import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu } from './library';
import { addEntity } from './plan';
import { confirmPrompt } from './confirm';

// The universe settings page: contents tiles, the category manager, the
// history panel, the export download, and the trash round trip.
test('universe settings: contents, categories, history, export, and the trash', async ({
	page
}) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	const name = `Settle ${stamp}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(name);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page).toHaveURL(`/universes/settle-${stamp}`);
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${name} - settings`);

	// Contents: the five tiles, all empty so far except the seeded category.
	await expect(page.locator('.stat-tile')).toHaveCount(5);
	await expect(page.locator('.stat-tile').first()).toContainText('stories');

	// Categories: rename a seeded one, add a third, save, all persist.
	// New universes seed "Lore" and "Faction". Each section is its own page.
	await page.getByRole('link', { name: 'Entity categories' }).click();
	await expect(page).toHaveURL(/\/categories$/);
	// The "no colour" swatch stays a circle. Regression: the global .empty
	// helper's padding once stretched it into a tall oval (#302).
	const swatch = await page.locator('.category-color-dot.no-colour').first().boundingBox();
	expect(Math.round(swatch!.width)).toBe(Math.round(swatch!.height));
	await expect(page.locator('.category-name-input')).toHaveCount(2);
	await expect(page.locator('.category-name-input').nth(0)).toHaveValue('Lore');
	await expect(page.locator('.category-name-input').nth(1)).toHaveValue('Faction');
	await page.locator('.category-name-input').first().fill('Mythos');
	await page.getByRole('button', { name: 'Add category' }).click();
	// A refused save keeps the edited list.
	await page.locator('.category-name-input').nth(2).fill('x'.repeat(61));
	await page.getByRole('button', { name: 'Save categories' }).click();
	await expect(page.getByRole('alert')).toContainText('at most 60 characters');
	await expect(page.locator('.category-name-input').first()).toHaveValue('Mythos');
	await page.locator('.category-name-input').nth(2).fill('Spells');
	await page.getByRole('button', { name: 'Save categories' }).click();
	await expect(page.locator('.category-name-input')).toHaveCount(3);
	await expect(page.locator('.category-name-input').nth(0)).toHaveValue('Mythos');
	await expect(page.locator('.category-name-input').nth(1)).toHaveValue('Faction');
	await expect(page.locator('.category-name-input').nth(2)).toHaveValue('Spells');

	// History: a worldbuilding change shows up with its kind chip. Creating
	// alone records nothing; the first edit does.
	await gotoReady(page, `/universes/settle-${stamp}/plan`);
	await addEntity(page, 'Add character', 'Histor');
	await expect(page.locator('.ent-row', { hasText: 'Histor' })).toBeVisible();
	const entitySave = page.waitForResponse(
		(response) =>
			response.url().includes('/api/characters/') &&
			response.request().method() === 'PUT' &&
			response.ok()
	);
	await page
		.getByPlaceholder('One or two lines. Shown when a mention is hovered.')
		.fill('Keeper of the record.');
	await entitySave;
	await gotoReady(page, `/universes/settle-${stamp}`);
	await page.getByRole('link', { name: 'History' }).click();
	const entry = page.locator('.revision-entry', { hasText: 'Histor' }).first();
	await expect(entry).toBeVisible();
	await expect(entry.locator('.pill')).toHaveText('Character');
	await page.getByRole('button', { name: 'Checkpoints only' }).click();
	await expect(page.locator('.revision-entry', { hasText: 'Histor' })).toHaveCount(0);
	await expect(page).toHaveURL(/filter=checkpoints/);
	await page.getByRole('button', { name: 'All', exact: true }).click();
	await expect(entry).toBeVisible();

	// Export: prepare the archive (built in the worker), then download it.
	const exportUrl = `/universes/settle-${stamp}/export`;
	await gotoReady(page, exportUrl);
	await page.getByRole('button', { name: 'Prepare markdown archive (.zip)' }).click();
	const downloadLink = page.locator('.export-row a', { hasText: 'Download' }).first();
	await expect(async () => {
		// Navigate by GET; page.reload() here would re-submit the prepare POST.
		await gotoReady(page, exportUrl);
		await expect(downloadLink).toBeVisible({ timeout: 1000 });
	}).toPass({ timeout: 60_000 });
	const archive = await page.request.get((await downloadLink.getAttribute('href'))!);
	expect(archive.status()).toBe(200);
	expect(archive.headers()['content-type']).toBe('application/zip');

	// The trash round trip: delete, restore from the library, delete forever.
	await page.getByRole('link', { name: 'Import and export' }).click();
	await page.getByRole('button', { name: 'Delete universe' }).click();
	await confirmPrompt(page, 'Delete universe');
	await expect(page).toHaveURL('/');
	const trashRow = page.locator('.trash-uni', { hasText: name });
	await expect(trashRow).toBeVisible();
	await expect(page.locator('.universe-name', { hasText: name })).toHaveCount(0);
	await trashRow.getByRole('button', { name: 'Restore' }).click();
	await expect(page.locator('.universe-name', { hasText: name })).toHaveCount(1);
	await expect(page.locator('.trash-uni', { hasText: name })).toHaveCount(0);

	// Gone for good.
	await gotoReady(page, `/universes/settle-${stamp}`);
	await page.getByRole('link', { name: 'Import and export' }).click();
	await page.getByRole('button', { name: 'Delete universe' }).click();
	await confirmPrompt(page, 'Delete universe');
	await expect(page).toHaveURL('/');
	await page
		.locator('.trash-uni', { hasText: name })
		.getByRole('button', { name: 'Delete forever' })
		.click();
	await confirmPrompt(page, 'Delete forever');
	await expect(page.locator('.trash-uni', { hasText: name })).toHaveCount(0);
	const gone = await gotoReady(page, `/universes/settle-${stamp}`);
	expect(gone!.status()).toBe(404);
});
