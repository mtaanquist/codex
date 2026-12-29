import { expect, test } from '@playwright/test';
import { gotoReady, waitForHydration } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';
import { addEntity } from './plan';

// The scene board: a story's plan shows its scenes in status lanes, and
// moving a card changes the scene's status for good.
test('scene board: a card moves along the status ladder and stays there', async ({ page }) => {
	await gotoReady(page, '/');

	const universeName = `Board Test ${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(universeName);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${universeName} - settings`);
	await gotoReady(page, '/');
	await startStoryInUniverse(page, universeName);
	await page.getByLabel('New story').fill('Lanes');
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page.locator('.story-title')).toHaveText('Lanes');
	const storyId = page.url().match(/stories\/([^/?]+)/)![1];

	// One scene with a title and a few words.
	await page.getByRole('button', { name: 'New chapter' }).click();
	await expect(page.locator('.chapter-name')).toHaveText('Untitled chapter');
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);
	await page.getByPlaceholder('Untitled scene').fill('The crossing');
	await page.locator('.cm-content').click();
	// Leaving the title field flushes a title-only save, so wait for the
	// save that actually carries the prose.
	const save = page.waitForResponse(
		(response) =>
			response.url().includes('/api/scenes/') &&
			response.request().method() === 'PUT' &&
			response.ok() &&
			(response.request().postData() ?? '').includes('Across they went.')
	);
	await page.keyboard.type('Across they went.');
	await save;

	// The plan opens on the board; a new scene starts in Draft.
	await gotoReady(page, `/stories/${storyId}/plan`);
	const draftLane = page.getByRole('region', { name: 'Draft scenes' });
	const card = page.locator('.card', { hasText: 'The crossing' });
	await expect(draftLane.locator('.card', { hasText: 'The crossing' })).toBeVisible();
	await expect(card).toContainText('3 words');

	// The card's arrow moves it to Revised, and the move sticks.
	await card.hover();
	await card.getByRole('button', { name: 'Move to Revised' }).click();
	const revisedLane = page.getByRole('region', { name: 'Revised scenes' });
	await expect(revisedLane.locator('.card', { hasText: 'The crossing' })).toBeVisible();
	await page.reload();
	await waitForHydration(page);
	await expect(revisedLane.locator('.card', { hasText: 'The crossing' })).toBeVisible();

	// Issue #626: a refused move says so, and the card stays where it was.
	await page.route('**/api/scenes/*', (route) =>
		route.request().method() === 'PATCH'
			? route.fulfill({ status: 429, json: { message: 'Too many requests. Try again shortly.' } })
			: route.fallback()
	);
	await card.hover();
	await card.getByRole('button', { name: 'Move to Final' }).click();
	await expect(page.locator('.board-error [role="alert"]')).toHaveText(
		'Too many requests. Try again shortly.'
	);
	await expect(revisedLane.locator('.card', { hasText: 'The crossing' })).toBeVisible();
	await page.unroute('**/api/scenes/*');

	// The card's title opens the scene in the editor.
	await page.locator('.card-title', { hasText: 'The crossing' }).click();
	await expect(page).toHaveURL(/scene=/);
	await expect(page.getByPlaceholder('Untitled scene')).toHaveValue('The crossing');

	// Opening an entity replaces the board; the pinned sidebar row brings
	// it back. On the board the right pane keeps Notes (the Assistant is off
	// here), with the story's notes and the universe's own in separate cards;
	// Reference and History are about an entry, so they wait for one (#2404).
	await gotoReady(page, `/stories/${storyId}/plan`);
	const pane = page.locator('.pane.right');
	await expect(pane.locator('.panel-head-title')).toHaveText('Notes');
	await expect(pane.locator('.panel-head-sub')).toHaveText('this story');
	await expect(pane.getByRole('region', { name: 'In this story' })).toContainText(
		'No notes in this story yet.'
	);
	await expect(pane.getByRole('region', { name: 'In this universe' })).toContainText(
		'No notes for the whole universe yet.'
	);
	await expect(page.getByRole('tab', { name: 'Reference' })).toHaveCount(0);
	await expect(page.getByRole('tab', { name: 'History' })).toHaveCount(0);
	// A note made from the universe card belongs to the universe, not the story.
	await pane
		.getByRole('region', { name: 'In this universe' })
		.getByRole('button', { name: 'New note' })
		.click();
	const notesCard = page.locator('.notes-card');
	await notesCard.getByLabel('Note title').fill('Tides');
	await expect(pane.getByRole('region', { name: 'In this universe' })).toContainText('Tides');
	await notesCard.getByRole('button', { name: 'Close' }).click();
	await expect(pane.getByRole('region', { name: 'In this story' })).toContainText(
		'No notes in this story yet.'
	);
	await addEntity(page, 'Add character', 'Ferry');
	await expect(page).toHaveURL(/entity=/);
	await expect(page.locator('.board')).toHaveCount(0);
	await expect(page.getByRole('tab', { name: 'Reference' })).toBeVisible();
	await expect(page.getByRole('tab', { name: 'History' })).toBeVisible();
	await expect(page.getByRole('tab', { name: 'Notes' })).toBeVisible();
	await page.getByRole('link', { name: 'Scene board' }).click();
	await expect(revisedLane.locator('.card', { hasText: 'The crossing' })).toBeVisible();

	// The plan sidebar's filter narrows the entity lists by name.
	await page.getByLabel('Filter characters, places, lore...').fill('ferry');
	await expect(page.locator('.ent-row')).toHaveCount(1);
	await expect(page.locator('.ent-row .name')).toHaveText('Ferry');
	await page.getByLabel('Filter characters, places, lore...').fill('zzz-nobody');
	await expect(page.locator('.empty-state-text', { hasText: 'Nothing matches.' })).toBeVisible();
	await page.getByRole('button', { name: 'Clear' }).click();

	// The universe plan shows the story board: this story sits in the lane
	// of its derived status, and its card opens the story.
	const universeSlug = `board-test-${universeName.split(' ').pop()}`;
	await gotoReady(page, `/universes/${universeSlug}/plan`);
	const revisingLane = page.getByRole('region', { name: 'Revising stories' });
	await expect(revisingLane.locator('.card', { hasText: 'Lanes' })).toBeVisible();
	await page.locator('.card-title', { hasText: 'Lanes' }).click();
	await expect(page.locator('.story-title')).toHaveText('Lanes');

	// The book switcher: a second story in the universe makes the sidebar
	// header a menu that jumps between them.
	await gotoReady(page, '/');
	await startStoryInUniverse(page, universeName);
	await page.getByLabel('New story').fill('Detours');
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page.locator('.story-title')).toHaveText('Detours');
	await page.locator('.story-switch').click();
	await page.locator('.story-menu button', { hasText: 'Lanes' }).click();
	await expect(page.locator('.story-title')).toHaveText('Lanes');
	await expect(page).toHaveURL(/\/stories\/lanes/);
});
