import { randomUUID } from 'node:crypto';
import { type Page } from '@playwright/test';
import { slugify } from '../src/lib/slug';
import { withDb } from './database';
import { gotoReady } from './navigate';

// The library makes new things from a collection's own header: a New menu in the
// page header, and a New story menu on every universe row. Both open the same
// inline title form, so the specs share these two steps rather than spelling the
// menu out twenty times.

/** Opens the library header's New menu and picks one of its rows. */
export async function pickFromLibraryMenu(page: Page, item: string) {
	await page.getByRole('button', { name: 'New', exact: true }).click();
	await page.getByRole('menuitem', { name: item }).click();
}

/** Opens a universe row's New story menu and picks "New story in <universe>". */
export async function startStoryInUniverse(page: Page, universeName: string) {
	await page
		.locator('.universe-section', { hasText: universeName })
		.getByRole('button', { name: 'New story', exact: true })
		.click();
	await page.getByRole('menuitem', { name: `New story in ${universeName}` }).click();
}

// Specs about what happens inside a universe or story, rather than about making
// one, seed it straight into the database: the clicks through the library cost
// seconds per spec and are covered by the specs that are about them. Rows are
// shaped as the library makes them (createUniverse, createStoryInUniverse,
// createChapter, createScene); `email` is the account the spec signs in as.

// Random, not a timestamp: specs run in parallel workers, and two seeds in one
// millisecond would get the same slug.
const slugSuffix = () => randomUUID().slice(0, 8);

/** A universe as the library makes it; returns its id and slug. */
export async function seedUniverse(name: string, email = 'e2e@example.com') {
	return await withDb(async (pool) => {
		const { rows } = await pool.query<{ id: string; slug: string; owner_id: string }>(
			`insert into universes (owner_id, name, slug)
			 select id, $2, $3 from users where email = $1 returning id, slug, owner_id`,
			// Suffixed like a story's slug, so two callers with one name do not collide.
			[email, name, `${slugify(name, 'universe')}-${slugSuffix()}`]
		);
		const universe = rows[0];
		await pool.query(
			`insert into entity_categories (universe_id, owner_id, name, sort_order)
			 values ($1, $2, 'Lore', 0), ($1, $2, 'Faction', 1)`,
			[universe.id, universe.owner_id]
		);
		return { id: universe.id, slug: universe.slug };
	});
}

/** A story in the universe; with `scene`, also a chapter holding one empty
 * scene. Returns the story's slug and the scene's id. */
export async function seedStory(universeId: string, title: string, { scene = false } = {}) {
	return await withDb(async (pool) => {
		const { rows } = await pool.query<{ id: string; slug: string }>(
			`insert into stories (universe_id, owner_id, title, slug)
			 select id, owner_id, $2, $3 from universes where id = $1 returning id, slug`,
			// Suffixed: titles repeat across specs and retries, and a slug is unique
			// per account (the library would pick the next free one).
			[universeId, title, `${slugify(title, 'story')}-${slugSuffix()}`]
		);
		const story = rows[0];
		if (!scene) return { slug: story.slug, sceneId: null };
		const scenes = await pool.query<{ id: string }>(
			`with chapter as (insert into chapters (story_id, position) values ($1, 1) returning id)
			 insert into scenes (story_id, chapter_id, position_in_chapter, global_position)
			 select $1, id, 1, 1 from chapter returning id`,
			[story.id]
		);
		return { slug: story.slug, sceneId: scenes.rows[0].id };
	});
}

/** A universe and story with one chapter and one empty scene, open on that
 * scene; returns the story's path. */
export async function newStory(page: Page, name: string) {
	const universe = await seedUniverse(`${name}vale`);
	const { slug, sceneId } = await seedStory(universe.id, `${name} Book`, { scene: true });
	await gotoReady(page, `/stories/${slug}?scene=${sceneId}`);
	return `/stories/${slug}`;
}
