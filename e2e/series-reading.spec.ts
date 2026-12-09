import { expect, test } from '@playwright/test';
import pg from 'pg';
import { e2eDatabaseUrl } from './database';
import { gotoReady } from './navigate';

// A signed-out reader moves through a series: the series page lists the
// public books in order, and each reading page links the previous and next
// public book, skipping an unlisted one. The series and editions are written
// straight to the database, since the series page only reads them.
test.use({ storageState: { cookies: [], origins: [] } });

test('a reader follows a series from book to book', async ({ page }) => {
	const stamp = Date.now();
	const titles = [`First ${stamp}`, `Hidden ${stamp}`, `Second ${stamp}`];
	const slugs = [`first-${stamp}`, `hidden-${stamp}`, `second-${stamp}`];
	const seriesTitle = `Cycle ${stamp}`;
	const pool = new pg.Pool({ connectionString: e2eDatabaseUrl() });
	let seriesId: string;
	try {
		const {
			rows: [owner]
		} = await pool.query<{ id: string }>(`select id from users where handle = 'e2e-tester'`);
		const {
			rows: [universe]
		} = await pool.query<{ id: string }>(
			`insert into universes (owner_id, name, slug) values ($1, $2, $3) returning id`,
			[owner.id, `Series world ${stamp}`, `series-world-${stamp}`]
		);
		const {
			rows: [series]
		} = await pool.query<{ id: string }>(
			`insert into series (universe_id, owner_id, title) values ($1, $2, $3) returning id`,
			[universe.id, owner.id, seriesTitle]
		);
		seriesId = series.id;
		for (const [index, title] of titles.entries()) {
			const {
				rows: [story]
			} = await pool.query<{ id: string }>(
				`insert into stories (universe_id, owner_id, title, slug, visibility, series_id, position_in_series)
				 values ($1, $2, $3, $4, $5, $6, $7) returning id`,
				[
					universe.id,
					owner.id,
					title,
					slugs[index],
					index === 1 ? 'unlisted' : 'public',
					series.id,
					index + 1
				]
			);
			await pool.query(
				`insert into publications (story_id, owner_id, handle, title, content)
				 values ($1, $2, 'e2e-tester', $3, $4)`,
				[
					story.id,
					owner.id,
					title,
					JSON.stringify({
						chapters: [{ title: null, scenes: [{ title: null, bodyMd: 'The bell rang.' }] }],
						unfiled: []
					})
				]
			);
		}
	} finally {
		await pool.end();
	}

	await gotoReady(page, `/@e2e-tester/series/${seriesId}`);
	await expect(page.locator('h1')).toHaveText(seriesTitle);
	await expect(page.locator('.shelf-item-title')).toHaveText([titles[0], titles[2]]);
	await expect(page.getByText(titles[1])).toHaveCount(0);

	await page.locator('.shelf-item', { hasText: titles[0] }).click();
	await expect(page).toHaveURL(`/@e2e-tester/${slugs[0]}`);
	await expect(page.locator('.reader-byline').first()).toHaveText(`Book 1 of ${seriesTitle}`);
	const nav = page.getByRole('navigation', { name: `Books in ${seriesTitle}` });
	await expect(nav.getByRole('link', { name: /Previous book/ })).toHaveCount(0);
	await nav.getByRole('link', { name: /Next book/ }).click();

	await expect(page).toHaveURL(`/@e2e-tester/${slugs[2]}`);
	await expect(page.locator('.reader-byline').first()).toHaveText(`Book 2 of ${seriesTitle}`);
	await expect(nav.getByRole('link', { name: /Next book/ })).toHaveCount(0);
	await nav.getByRole('link', { name: /Previous book/ }).click();
	await expect(page).toHaveURL(`/@e2e-tester/${slugs[0]}`);

	await page.getByRole('link', { name: seriesTitle }).first().click();
	await expect(page).toHaveURL(`/@e2e-tester/series/${seriesId}`);
});
