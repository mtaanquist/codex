import { expect, test } from '@playwright/test';
import { withDb } from './database';
import { gotoReady } from './navigate';
import { pickFromLibraryMenu, startStoryInUniverse } from './library';

// The read-only entity card: hovering a mention and choosing "Open full
// details" replaces the right column with the entity's card; Back returns
// to the tabs.
test('entity card: open from a mention, then back to the tabs', async ({ page }) => {
	await gotoReady(page, '/');

	const universeName = `Card Test ${Date.now()}`;
	await pickFromLibraryMenu(page, 'New universe');
	await page.getByLabel('New universe').fill(universeName);
	await page.getByRole('button', { name: 'Create universe' }).click();
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${universeName} - settings`);
	await gotoReady(page, '/');
	await startStoryInUniverse(page, universeName);
	await page.getByLabel('New story').fill('Cards');
	await page.getByRole('button', { name: 'Create story' }).click();
	await expect(page.locator('.story-title')).toHaveText('Cards');
	await page.getByRole('button', { name: 'New chapter' }).click();
	await expect(page.locator('.chapter-name')).toHaveText('Untitled chapter');
	await page.getByRole('button', { name: 'New scene' }).click();
	await expect(page).toHaveURL(/scene=/);

	// Write a name and make it a character; it underlines in place.
	await page.locator('.cm-content').click();
	await page.keyboard.type('Veylan');
	await expect(page.locator('.saved')).toHaveText(/Saved just now/);
	await page.keyboard.press('ControlOrMeta+a');
	await page.locator('.cm-content').click({ button: 'right' });
	await expect(page.locator('.sel-menu')).toBeVisible();
	await page.getByRole('menuitem', { name: 'New character' }).click();
	const mention = page.locator('.cm-content .ref-word', { hasText: 'Veylan' });
	await expect(mention).toBeVisible();

	// Two details may carry the same label; the card still has to open.
	await withDb((pool) =>
		pool.query(
			`update characters set details = '[{"label":"Job","value":"Smith"},{"label":"Job","value":"Spy"}]'
			 where name = 'Veylan' and universe_id = (select id from universes where name = $1)`,
			[universeName]
		)
	);

	// Hover the mention and open its full details: the card takes over the
	// right column.
	await mention.hover();
	await expect(page.locator('.entity-card .pop-footer a.pop-link')).toHaveAttribute(
		'href',
		/\/stories\/[^/]+\/plan\?entity=/
	);
	const openLink = page.getByRole('button', { name: 'Open full details' });
	await expect(openLink).toBeVisible();
	await openLink.click();

	const card = page.locator('.inspector');
	await expect(card).toBeVisible();
	await expect(card.locator('.insp-name')).toHaveText('Veylan');
	await expect(card.locator('.insp-field')).toHaveText([/Job\s*Smith/, /Job\s*Spy/]);
	await expect(card.locator('.insp-open')).toBeVisible();
	// The tabs are replaced while the card is open.
	await expect(page.locator('.right-head .seg')).toHaveCount(0);

	// Back returns to the tabbed panel.
	await card.locator('.back-btn').click();
	await expect(card).toHaveCount(0);
	await expect(page.locator('.right-head .seg')).toBeVisible();
});
