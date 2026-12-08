import { error, redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import type { PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import {
	publicEdition,
	publicSeriesPlace,
	publicStoryRedirect,
	publicUniverseLink,
	type EditionContent
} from '#lib/server/publish';
import { listEditionArtifacts } from '#lib/server/export-artifacts';
import { authorName } from '#lib/author-name';
import { wordCount } from '#lib/word-count';
import { isUuid } from '#lib/slug';
import { OLD_SLUG_REDIRECT_HEADERS } from '#lib/server/slugs';
import { storyTagView } from '#lib/server/tags';
import { browseEnabled } from '#lib/server/settings';
import { similarStories } from '#lib/server/browse';

// The reader view of one frozen edition, at /@handle/<story slug> or, for
// links made before slugs, /@handle/<story id>. Adult work sits behind a
// confirmation link; the page then carries noindex either way. A slug the
// story had before a rename redirects permanently to the current one.
export const load: PageServerLoad = async ({ params, url, setHeaders }) => {
	const handle = params.handle.toLowerCase();
	const ref = params.story.toLowerCase();
	const edition = await publicEdition(db, handle, ref);
	if (!edition) {
		const moved = isUuid(ref) ? null : await publicStoryRedirect(db, handle, ref);
		if (moved) {
			setHeaders(OLD_SLUG_REDIRECT_HEADERS);
			redirect(308, resolve('/@[handle]/[story=ref]', { handle, story: moved }) + url.search);
		}
		error(404, 'Not found');
	}
	// Links built here use the story's own address: the slug when it is
	// listed, the id when it is unlisted.
	const story = edition.address;
	// Only a public story may be listed by search engines; an unlisted one is
	// for whoever has the link.
	const listed = edition.visibility === 'public';

	// The reader chrome names the author: their own credit on the story if they
	// gave one, else the name on their account. Never the raw handle.
	const author = edition.author?.trim() || authorName(edition);

	// Genres and tags are the story's live choice; warnings are the edition's.
	const shownTags = await storyTagView(db, edition.storyId);
	const labels = {
		genres: shownTags.genres.map(({ name, slug }) => ({ name, slug })),
		fandoms: shownTags.fandoms.map(({ name, slug }) => ({ name, slug })),
		tags: shownTags.tags.map(({ name, slug }) => ({ name, slug })),
		contentWarnings: edition.contentWarnings
	};

	// "Book N of" its series with links to the neighbouring books, counted
	// among the books the series page shows. An unlisted story gets none.
	const series = await publicSeriesPlace(db, handle, edition.storyId, edition.seriesId);

	const confirmed = url.searchParams.get('adult') === 'ok';
	if (edition.isAdult && !confirmed) {
		return {
			handle,
			story,
			gate: true as const,
			listed,
			title: edition.title,
			author,
			labels,
			series
		};
	}
	// Reader-facing downloads, only when the author switched them on. The
	// markdown zip is owner-only and never offered here.
	const downloads = edition.downloadsPublic
		? (await listEditionArtifacts(db, edition.id))
				.filter((artifact) => artifact.format !== 'markdown')
				.map((artifact) => ({ id: artifact.id, format: artifact.format }))
		: [];

	const content = edition.content as EditionContent;
	// The byline's word count, taken from the frozen prose so it matches what is
	// on the page rather than the live draft.
	const words =
		content.chapters.reduce(
			(sum, chapter) =>
				sum + chapter.scenes.reduce((chapterSum, scene) => chapterSum + wordCount(scene.bodyMd), 0),
			0
		) + content.unfiled.reduce((sum, scene) => sum + wordCount(scene.bodyMd), 0);

	// The universe's public page, when it has one (some story in it is listed
	// on the shelf). The id comes from the edition, so this never names a
	// universe the reader could not already reach.
	const universe = await publicUniverseLink(db, handle, edition.universeId);

	// Listed stories like this one while Browse is on (null when it is off).
	// Adult work only on a confirmed adult story; a reader who chose to include
	// it in Browse gets it from the similar endpoint once the page has loaded.
	const similarAdult = edition.isAdult;
	const similar = (await browseEnabled(db))
		? await similarStories(db, edition.storyId, { adult: similarAdult })
		: null;

	return {
		handle,
		story,
		gate: false as const,
		listed,
		universe,
		series,
		title: edition.title,
		author,
		words,
		descriptionMd: edition.descriptionMd,
		isAdult: edition.isAdult,
		labels,
		versionLabel: edition.versionLabel,
		publishedAt: edition.publishedAt,
		coverAssetId: edition.coverAssetId,
		downloads,
		similar,
		similarAdult,
		content
	};
};
