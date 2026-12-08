import { expect, test } from '@playwright/test';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';

// Leaving the editor (say, to look up an entity on the Plan view) and
// pressing the browser back button returns to the same scroll position,
// not the top of the scene.
test('back button returns to the editor spot it left', async ({ page }) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Spotfall ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Spotfall ${stamp}`);
	await page.getByLabel('New story').fill(`Spots ${stamp}`);
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page).toHaveURL(`/stories/spots-${stamp}`);

	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);

	// Long enough prose that the pane actually scrolls, written through the
	// save API rather than typed out line by line.
	const sceneId = new URL(page.url()).searchParams.get('scene');
	const body = Array.from({ length: 120 }, (_, i) => `Paragraph ${i + 1} of the night.`).join(
		'\n\n'
	);
	const saved = await page.evaluate(
		async ({ id, bodyMd }) => {
			const response = await fetch(`/api/scenes/${id}`, {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ title: 'The long night', bodyMd, markers: [] })
			});
			return response.ok;
		},
		{ id: sceneId, bodyMd: body }
	);
	expect(saved).toBe(true);
	await page.reload();
	await expect(page.locator('.cm-content')).toContainText('Paragraph 1 of the night.');

	// Scroll deep into the scene, then leave for the Plan view.
	await page.locator('.editor-scroll').evaluate((pane) => (pane.scrollTop = 600));
	await expect
		.poll(() => page.locator('.editor-scroll').evaluate((pane) => pane.scrollTop))
		.toBe(600);
	await page.getByRole('link', { name: 'Plan' }).click();
	await expect(page).toHaveURL(/\/plan$/);

	// Back lands where the writer was, give or take a settled layout.
	await page.goBack();
	await expect(page.locator('.cm-content')).toContainText('Paragraph 1 of the night.');
	await expect
		.poll(() => page.locator('.editor-scroll').evaluate((pane) => pane.scrollTop))
		.toBeGreaterThan(400);
});

// Reopening a story from the library lands on the scene the writer last had
// open, with the caret back where it was, even when a later chapter was the
// one edited last (#2236).
test('reopening a story from the library returns to the scene and spot it left', async ({
	page
}) => {
	await gotoReady(page, '/');

	const stamp = Date.now();
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(`Resume ${stamp}`);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await gotoReady(page, '/');
	await startStoryInUniverse(page, `Resume ${stamp}`);
	await page.getByLabel('New story').fill(`Return ${stamp}`);
	await page.getByRole('button', { name: 'Create story' }).click();
	const storyPath = `/stories/return-${stamp}`;
	await expect(page).toHaveURL(storyPath);

	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	const earlyId = new URL(page.url()).searchParams.get('scene')!;
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).not.toHaveURL(new RegExp(`scene=${earlyId}`));
	const lateId = new URL(page.url()).searchParams.get('scene')!;

	// The early scene is long enough to scroll; the late one is saved after
	// it, so it is the scene edited last.
	const save = (id: string, title: string, bodyMd: string) =>
		page.evaluate(
			async ({ id, title, bodyMd }) =>
				(
					await fetch(`/api/scenes/${id}`, {
						method: 'PUT',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ title, bodyMd, markers: [] })
					})
				).ok,
			{ id, title, bodyMd }
		);
	const body = Array.from({ length: 120 }, (_, i) => `Line ${i + 1} of the early scene.`).join(
		'\n\n'
	);
	expect(await save(earlyId, 'Early', body)).toBe(true);
	expect(await save(lateId, 'Late', 'The end of the book.')).toBe(true);

	await gotoReady(page, `${storyPath}?scene=${earlyId}`);
	await expect(page.locator('.cm-content')).toContainText('Line 1 of the early scene.');
	const recorded = page.waitForResponse(
		(r) =>
			r.url().endsWith('/last-place') &&
			/"offset":\d+/.test(r.request().postData() ?? '') &&
			r.status() === 204
	);
	// The caret to the end of the scene, far below the first screen.
	await page.locator('.cm-line', { hasText: 'Line 1 of the early scene.' }).click();
	await page.keyboard.press('ControlOrMeta+End');
	await recorded;

	await gotoReady(page, '/');
	// With more than three stories, the Recent row shows the card a second time.
	await page
		.locator('a.story-card', { hasText: `Return ${stamp}` })
		.first()
		.click();
	// The early scene, scrolled to the caret at its end (the editor only
	// draws the lines in view, so the first ones are gone).
	await expect(page.locator('.cm-content')).toContainText('Line 120 of the early scene.');
	await expect
		.poll(() => page.locator('.editor-scroll').evaluate((pane) => pane.scrollTop))
		.toBeGreaterThan(400);
	await expect(page.locator('.cm-content')).not.toContainText('The end of the book.');
	// The history entry names the scene, so Back from another scene returns
	// to this one rather than to the scene opened last.
	await expect(page).toHaveURL(new RegExp(`scene=${earlyId}`));
	await page.locator('.scene-row', { hasText: 'Late' }).click();
	await expect(page.locator('.cm-content')).toContainText('The end of the book.');
	await page.goBack();
	await expect(page).toHaveURL(new RegExp(`scene=${earlyId}`));
	await expect(page.locator('.cm-content')).toContainText('of the early scene.');
});
