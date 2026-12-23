import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, seedStory, seedUniverse } from './library';
import { addEntity } from './plan';
import { confirmPrompt } from './confirm';

const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64'
);

// The gallery needs image storage, which CI provides (RustFS).
test('an entry gallery uploads, saves a caption, reorders and removes', async ({ page }) => {
	test.skip(!process.env.ASSET_S3_BUCKET, 'needs image storage (ASSET_S3_BUCKET)');
	const stamp = Date.now();
	await gotoReady(page, '/');
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Gallery ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page).toHaveURL(`/universes/gallery-${stamp}`);
	await gotoReady(page, `/universes/gallery-${stamp}/plan`);
	await addEntity(page, 'Add character', 'Ines');
	await expect(page).toHaveURL(/\?entity=/);
	const entryUrl = page.url();

	await page.locator('input[type="file"][accept*="image/avif"]').setInputFiles([
		{ name: 'one.png', mimeType: 'image/png', buffer: PNG },
		{ name: 'two.png', mimeType: 'image/png', buffer: PNG }
	]);
	const items = page.locator('.gallery-item');
	await expect(items).toHaveCount(2);

	// A caption saves on its own after a pause in typing.
	const patched = page.waitForResponse(
		(r) => /\/gallery\/[^/]+$/.test(r.url()) && r.request().method() === 'PATCH' && r.ok()
	);
	await page.getByLabel('Caption for image 1').fill('Sword');
	await patched;
	await gotoReady(page, entryUrl);
	await expect(page.getByLabel('Caption for image 1')).toHaveValue('Sword');

	// Moving keeps focus on the image that moved, and the order sticks.
	const reordered = page.waitForResponse(
		(r) => r.url().endsWith('/gallery') && r.request().method() === 'PUT' && r.ok()
	);
	await page.getByRole('button', { name: 'Move later: Sword' }).click();
	await reordered;
	await expect(page.getByLabel('Caption for image 2')).toHaveValue('Sword');
	await expect(page.getByRole('button', { name: 'Move earlier: Sword' })).toBeFocused();
	await expect(page.getByRole('status').filter({ hasText: 'Sword moved' })).toHaveText(
		'Sword moved to place 2 of 2.'
	);
	await gotoReady(page, entryUrl);
	await expect(page.getByLabel('Caption for image 1')).toHaveValue('');
	await expect(page.getByLabel('Caption for image 2')).toHaveValue('Sword');

	await page.getByRole('button', { name: 'Remove Sword' }).click();
	await confirmPrompt(page, 'Remove image');
	await expect(items).toHaveCount(1);
	// Focus moves to the image before it, and the removal is read out.
	await expect(page.getByRole('button', { name: 'Remove Image 1' })).toBeFocused();
	await expect(page.getByRole('status').filter({ hasText: 'Sword removed' })).toHaveText(
		'Sword removed. 1 image left.'
	);
	await gotoReady(page, entryUrl);
	await expect(items).toHaveCount(1);
	await expect(page.getByLabel('Caption for image 1')).toHaveValue('');

	// With the last one gone, focus moves to the add button.
	await page.getByRole('button', { name: 'Remove Image 1' }).click();
	await confirmPrompt(page, 'Remove image');
	await expect(items).toHaveCount(0);
	await expect(page.getByRole('button', { name: '+ Add images' })).toBeFocused();
});

// The last save goes out after the page has moved on to the next entry.
test('a caption typed just before opening another entry is saved', async ({ page }) => {
	test.skip(!process.env.ASSET_S3_BUCKET, 'needs image storage (ASSET_S3_BUCKET)');
	const universe = await seedUniverse('Late caption');
	const story = await seedStory(universe.id, 'Captions');
	await gotoReady(page, `/stories/${story.slug}/plan`);
	await addEntity(page, 'Add character', 'Ines');
	await expect(page).toHaveURL(/entity=/);
	const first = page.url();
	await addEntity(page, 'Add character', 'Yuri');
	await expect(page).not.toHaveURL(first);
	const row = (name: string) => page.locator('.ent-row', { hasText: name });
	await row('Ines').click();
	await expect(page).toHaveURL(first);
	await page
		.locator('input[type="file"][accept*="image/avif"]')
		.setInputFiles([{ name: 'one.png', mimeType: 'image/png', buffer: PNG }]);
	await expect(page.locator('.gallery-item')).toHaveCount(1);

	const patched = page.waitForResponse((r) => r.request().method() === 'PATCH');
	await page.getByLabel('Caption for image 1').fill('Sword');
	await row('Yuri').click();
	expect((await patched).ok()).toBe(true);
	await gotoReady(page, first);
	await expect(page.getByLabel('Caption for image 1')).toHaveValue('Sword');
});
