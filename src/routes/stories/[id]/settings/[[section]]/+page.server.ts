import { CHANGED_ELSEWHERE, PAGE_SLUG, readFieldBases } from '#lib/details-fields';
import { error, fail, redirect } from '@sveltejs/kit';
import { isUuid, slugAddress, withRef } from '#lib/slug';
import { and, eq } from 'drizzle-orm';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { stories } from '#lib/server/db/schema';
import { storyTimeline } from '#lib/server/revisions';
import { effectiveAssetConfig, s3AssetStore, setStoryCover } from '#lib/server/assets';
import { publishStory, readingPageRef } from '#lib/server/publish';
import { deleteDraft, listDrafts, saveDraft, updateDraftDetails } from '#lib/server/story-drafts';
import { rateLimitWrites } from '#lib/server/write-guard';
import { setPenNameIfUnset } from '#lib/server/account';
import { listEditionArtifacts, setDownloadsPublic } from '#lib/server/export-artifacts';
import {
	createReviewInvitation,
	listReviewInvitations,
	revokeReviewInvitation
} from '#lib/server/review';
import { queueExportArtifacts, queueUserExport } from '#lib/server/jobs';
import {
	listUserExports,
	markExportFailed,
	requestExport,
	type ExportFormat
} from '#lib/server/user-exports';
import { exportLimit, uploadLimit } from '#lib/server/rate-limit';
import { accountLimits } from '#lib/server/quotas';
import { imageLimit, MAX_IMAGE_BYTES } from '#lib/quota';
import { STORY_TRASH_DAYS, trashStory } from '#lib/server/story-lifecycle';
import { saveStoryDetails } from '#lib/server/story-details';
import { publications, users } from '#lib/server/db/schema';
import {
	saveStoryPreferences,
	storyPreferenceOverrides,
	userPreferences
} from '#lib/server/preferences';
import { saveStoryPageSetup, storyPageSetupOverrides, userPageSetup } from '#lib/server/page-setup';
import {
	FONT_SIZES,
	GUTTERS,
	LINE_SPACING_CM_MAX,
	LINE_SPACING_CM_MIN,
	LINE_SPACINGS,
	PAGE_FONTS,
	PAGE_MARGINS,
	PAGE_SIZES,
	TEXT_ALIGNS
} from '#lib/page-setup';
import { ownedStory } from '#lib/server/story-access';
import { browseTagSuggestions, saveStoryVisibility } from '#lib/server/browse';
import { browseEnabled } from '#lib/server/settings';
import { assistantLayout, saveStoryLlmOverride } from '#lib/server/llm/config';
import {
	modelsFromForm,
	scopeModelSettings,
	shownProfileFromForm
} from '#lib/server/llm/scope-models';
import { formText } from '#lib/server/validation';
import { saveScopeVoice, SCOPE_VOICE_STALE, scopeVoiceFromForm } from '#lib/server/tts/scope-voice';
import { scopeVoiceSettings } from '#lib/server/tts/scope-voice-page';
import { voiceView } from '#lib/server/tts/settings';
import { isCoverColor } from '#lib/entity-color';
import { normaliseLanguage } from '#lib/writing-languages';
import { readPreferencesForm, readStyleSheetForm } from '#lib/assistant-preferences';
import {
	assistantPreferencesShown,
	liveWarnings,
	OUTDATED_WARNINGS,
	savePreferences,
	saveStyleSheet
} from '#lib/server/assistant-preferences';
import {
	checkTagNames,
	findFandoms,
	listEntries,
	pickListed,
	setStoryList,
	setStoryTags,
	storyTagView
} from '#lib/server/tags';
import { MAX_GENRES } from '#lib/story-tags';
import { ASSETS_OFF_MESSAGE } from '#lib/server/asset-storage-message';
import { storySeriesPlace } from '#lib/server/series';

// One form field per chip, so a name that contains a comma stays whole.
function chipValues(data: FormData, name: string): string[] {
	return data
		.getAll(name)
		.map((value) => (typeof value === 'string' ? value.trim() : ''))
		.filter(Boolean);
}

// The current edition, if the story has been published.
async function currentEdition(storyId: string) {
	const [edition] = await db
		.select({
			id: publications.id,
			versionLabel: publications.versionLabel,
			downloadsPublic: publications.downloadsPublic,
			publishedAt: publications.publishedAt,
			artifactErrors: publications.artifactErrors,
			// A takedown, and the reason the author is told.
			removedAt: publications.removedAt,
			removedReason: publications.removedReason
		})
		.from(publications)
		.where(and(eq(publications.storyId, storyId), eq(publications.isCurrent, true)));
	return edition ?? null;
}

const SECTIONS = [
	'preferences',
	'stylesheet',
	'editor',
	'pagesetup',
	'goals',
	'cover',
	'publish',
	'review',
	'assistant',
	'voice',
	'export',
	'drafts',
	'history',
	'danger'
];

export const load: PageServerLoad = async ({ params, locals, url }) => {
	// Details rests on /settings itself; the other sections have their own page.
	if (params.section !== undefined && !SECTIONS.includes(params.section)) error(404, 'Not found');
	const { story, universe } = await ownedStory(params.id, locals.user!.id);
	// A page reached by id moves to its slug address, where its links and a
	// rename's redirect expect it to be (#1691).
	if (params.id !== slugAddress(story)) redirect(303, withRef(url, slugAddress(story)));
	// These reads are independent; only the artifact list depends on the
	// edition, so run the rest together and fetch artifacts after.
	const [
		timeline,
		[archive],
		edition,
		reviewInvitations,
		preferenceOverrides,
		accountPreferences,
		pageSetupOverrides,
		accountPageSetup,
		assistant,
		drafts
	] = await Promise.all([
		storyTimeline(db, story.id, 30),
		db
			.select({
				handle: users.handle,
				enabled: users.publicArchiveEnabled,
				penName: users.penName,
				hiddenFromBrowse: users.hiddenFromBrowse
			})
			.from(users)
			.where(eq(users.id, locals.user!.id)),
		currentEdition(story.id),
		listReviewInvitations(db, story.id),
		storyPreferenceOverrides(db, story.id),
		userPreferences(db, locals.user!.id),
		storyPageSetupOverrides(db, story.id),
		userPageSetup(db, locals.user!.id),
		assistantLayout(db, locals.user!.id, story.id),
		listDrafts(db, story.id)
	]);
	const assetsConfigured = (await effectiveAssetConfig(db)) !== null;
	// These sections hide when their feature is off, so their pages do too.
	if (params.section === 'cover' && !assetsConfigured) error(404, 'Not found');
	if (params.section === 'publish' && !(archive?.enabled && archive?.handle))
		error(404, 'Not found');
	if (params.section === 'assistant' && !assistant.tabEnabled) error(404, 'Not found');
	// The Assistant preferences section, shown wherever the preferences apply.
	const preferencesShown = await assistantPreferencesShown(
		db,
		locals.user!.id,
		assistant.tabEnabled
	);
	if ((params.section === 'preferences' || params.section === 'stylesheet') && !preferencesShown)
		error(404, 'Not found');
	return {
		// The model pickers of the Assistant section; null hides the section.
		assistantModels: assistant.tabEnabled
			? await scopeModelSettings(db, locals.user!.id, { storyId: story.id })
			: null,
		assistantPreferencesShown: preferencesShown,
		// The Voice section's picker.
		voiceSettings:
			params.section === 'voice'
				? await scopeVoiceSettings(db, locals.user!.id, { storyId: story.id })
				: null,
		// The content warnings the preferences set a limit on, in list order.
		contentWarnings: preferencesShown
			? (await liveWarnings(db)).map(({ slug, name, merged }) => ({ slug, name, merged }))
			: [],
		story,
		universe,
		// The story's place in its series, shown read only in Details.
		seriesPlace: await storySeriesPlace(db, story.id),
		timeline,
		trashDays: STORY_TRASH_DAYS,
		assetsConfigured,
		// Only the Cover section uses it.
		maxImageBytes:
			params.section === 'cover'
				? imageLimit(await accountLimits(db, locals.user!.id))
				: MAX_IMAGE_BYTES,
		archive,
		// The first publish with no pen name set asks what name goes public.
		displayName: locals.user!.displayName,
		edition,
		// Null while readers cannot open it: no edition, private, taken down,
		// or the author suspended.
		reading: edition ? await readingPageRef(db, story.id) : null,
		artifacts: edition ? await listEditionArtifacts(db, edition.id) : [],
		exports: await listUserExports(db, locals.user!.id, { scope: 'story', targetId: story.id }),
		reviewInvitations,
		// For the Editor section: which keys this story overrides, and the
		// account values the inherit options fall back to.
		preferenceOverrides,
		accountPreferences,
		// Same shape for the Page setup section.
		pageSetupOverrides,
		accountPageSetup,
		// Whether to offer "Review this story" in the Review section.
		assistant,
		drafts,
		// The Publish section's labels and the curated lists to pick from.
		storyTags: params.section === 'publish' ? await storyTagView(db, story.id) : null,
		lists:
			params.section === 'publish'
				? {
						genres: await listEntries(db, 'genre'),
						warnings: await listEntries(db, 'warning'),
						fandoms: (await listEntries(db, 'fandom')).map((entry) => entry.name),
						// Only tags readers can already find on Browse.
						tags: (await browseEnabled(db)) ? await browseTagSuggestions(db) : []
					}
				: { genres: [], warnings: [], fandoms: [], tags: [] }
	};
};

export const actions: Actions = {
	requestExport: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		if (!exportLimit(locals.user!.id).allowed) {
			return fail(429, {
				action: 'export',
				message: 'Too many exports just now. Try again shortly.'
			});
		}
		const data = await request.formData();
		const format = String(data.get('format') ?? 'zip');
		if (format !== 'zip' && format !== 'epub') {
			return fail(400, { action: 'export', message: 'Choose a zip or an EPUB.' });
		}
		const result = await requestExport(db, locals.user!.id, {
			scope: 'story',
			targetId: story.id,
			format: format as ExportFormat
		});
		if (!result.ok) return fail(400, { action: 'export', message: result.reason });
		if (!(await queueUserExport(result.id))) {
			await markExportFailed(db, result.id, 'Could not start the export.');
			return fail(503, { action: 'export', message: 'Could not start the export. Try again.' });
		}
		return { action: 'export', queued: true };
	},
	update: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const title = formText(data, 'title').trim();
		const author = formText(data, 'author').trim() || null;
		const brief = formText(data, 'brief').trim() || null;
		const descriptionMd = formText(data, 'description').trim() || null;
		const styleNotes = formText(data, 'styleNotes').trim() || null;
		const languageRaw = formText(data, 'language');
		// A post without the field leaves the stored language alone.
		const language = data.has('language') ? normaliseLanguage(languageRaw) : undefined;
		if (!title) {
			return fail(400, { action: 'update', message: 'The story needs a title.' });
		}
		if (languageRaw && !language) {
			return fail(400, { action: 'update', message: 'Pick a language from the list.' });
		}
		// The colour field only shows while the story has no artwork; a form
		// without it leaves the stored colour alone.
		const coverColor = data.has('coverColor') ? data.get('coverColor') : story.coverColor;
		if (coverColor !== null && !isCoverColor(coverColor)) {
			return fail(400, { action: 'update', message: 'Pick a cover colour from the list.' });
		}
		const bases = readFieldBases(data, ['title', 'author', 'brief', 'description', 'styleNotes']);
		if (!bases) error(400, 'The form was not understood.');
		const saved = await saveStoryDetails(
			db,
			locals.user!.id,
			story,
			{
				title,
				author,
				brief,
				descriptionMd,
				styleNotes,
				coverColor,
				language
			},
			bases
		);
		if (!saved) error(404, 'Not found');
		if (typeof saved !== 'string') {
			// Not 409: that reloads the page data over what the writer has not saved.
			return fail(422, {
				action: 'update',
				message: CHANGED_ELSEWHERE,
				conflicts: saved.conflicts
			});
		}
		const slug = saved;
		// A changed slug moves this page's own URL, also when another window changed it.
		if (slug !== (data.get(PAGE_SLUG) ?? story.slug)) redirect(303, `/stories/${slug}/settings`);
		return { action: 'update', saved: true };
	},
	saveAssistantPreferences: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const read = readPreferencesForm(
			await request.formData(),
			(await liveWarnings(db)).map(({ slug }) => slug)
		);
		if (!read.ok) {
			return fail(400, {
				action: 'assistant-preferences',
				message: read.reason,
				submitted: read.submitted
			});
		}
		const result = await savePreferences(db, locals.user!.id, { storyId: story.id }, read);
		if (result === 'missing') error(404, 'Not found');
		// Saved, with a notice that the limits were left alone.
		if (read.outdated || result === 'outdated') {
			return { action: 'assistant-preferences', saved: true, notice: OUTDATED_WARNINGS };
		}
		return { action: 'assistant-preferences', saved: true };
	},
	saveStyleSheet: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const read = readStyleSheetForm(await request.formData());
		if (!read.ok) return fail(400, { action: 'style-sheet', message: read.reason });
		const result = await saveStyleSheet(
			db,
			locals.user!.id,
			{ storyId: story.id },
			read.styleSheet
		);
		if (result === 'missing') error(404, 'Not found');
		return { action: 'style-sheet', saved: true };
	},
	saveGoals: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const rawTarget = formText(data, 'targetWords').trim();
		const rawDeadline = formText(data, 'deadline').trim();
		let targetWords: number | null = null;
		if (rawTarget !== '') {
			const n = Number(rawTarget);
			if (!Number.isFinite(n) || n < 0) {
				return fail(400, { action: 'goals', message: 'Enter a word target of zero or more.' });
			}
			// The column is a 32-bit integer.
			if (n > 2_147_483_647) {
				return fail(400, { action: 'goals', message: 'That word target is too large.' });
			}
			targetWords = Math.trunc(n) > 0 ? Math.trunc(n) : null;
		}
		// A day that does not exist (2026-02-31) reads back as another one, or none.
		const day = new Date(`${rawDeadline}T00:00:00Z`);
		const deadline =
			!Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === rawDeadline
				? rawDeadline
				: null;
		await db.update(stories).set({ targetWords, deadline }).where(eq(stories.id, story.id));
		return { action: 'goals', saved: true };
	},
	saveAssistantModels: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const saved = await saveStoryLlmOverride(
			db,
			story.id,
			{ models: modelsFromForm(data) },
			shownProfileFromForm(data)
		);
		if (!saved.ok) {
			return fail(saved.stale ? 409 : 400, { action: 'assistant-models', message: saved.reason });
		}
		return { action: 'assistant-models', saved: true };
	},
	saveVoice: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const account = await voiceView(db, locals.user!.id);
		const read = scopeVoiceFromForm(await request.formData(), account);
		if (!read.ok) return fail(read.stale ? 409 : 400, { action: 'voice', message: read.reason });
		// Nothing to store yet (see scopeVoiceFromForm), so nothing is said.
		if ('unchanged' in read) return { action: 'voice', saved: false };
		if (!(await saveScopeVoice(db, { storyId: story.id }, account.profileId, read.voice))) {
			return fail(409, { action: 'voice', message: SCOPE_VOICE_STALE });
		}
		return { action: 'voice', saved: true };
	},
	savePreferences: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const mode = formText(data, 'entityAutocomplete');
		const marks = formText(data, 'continuousSceneMarks');
		const editing = formText(data, 'editingMode');
		const spell = formText(data, 'spellCheck');
		// The "browser" sentinel distinguishes an explicit follow-the-browser
		// override from inheriting the account language.
		const languageRaw = formText(data, 'writingLanguage');
		// An empty value clears the override, so the account setting applies.
		if (mode !== '' && mode !== 'popup' && mode !== 'ghost' && mode !== 'off') {
			return fail(400, { action: 'prefs', message: 'Pick an autocomplete option.' });
		}
		if (marks !== '' && marks !== 'shown' && marks !== 'hidden') {
			return fail(400, { action: 'prefs', message: 'Pick a scene marks option.' });
		}
		if (editing !== '' && editing !== 'markdown' && editing !== 'rich') {
			return fail(400, { action: 'prefs', message: 'Pick an editing mode.' });
		}
		if (spell !== '' && spell !== 'on' && spell !== 'off') {
			return fail(400, { action: 'prefs', message: 'Pick a spell-check option.' });
		}
		await saveStoryPreferences(db, story.id, {
			entityAutocomplete: mode || null,
			continuousSceneMarks: marks || null,
			editingMode: editing || null,
			spellCheck: spell || null,
			writingLanguage: languageRaw === '' ? null : languageRaw === 'browser' ? '' : languageRaw
		});
		return { action: 'prefs', saved: true };
	},
	savePageSetup: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		// An empty value clears the override, so the account setting applies.
		// Enum values outside the option tables clear too, rather than storing
		// junk for the normaliser to clean up later.
		const enumValue = (name: string, table: Record<string, unknown>) => {
			const value = formText(data, name);
			return value !== '' && value in table ? value : null;
		};
		const triState = (name: string) => {
			const value = formText(data, name);
			return value === 'on' ? true : value === 'off' ? false : null;
		};
		const fontSizeRaw = formText(data, 'fontSize');
		const fontSize = FONT_SIZES.includes(Number(fontSizeRaw) as (typeof FONT_SIZES)[number])
			? Number(fontSizeRaw)
			: null;
		const font = enumValue('font', PAGE_FONTS);
		const lineSpacing = enumValue('lineSpacing', LINE_SPACINGS);
		// The companion inputs only carry an override when their select selects
		// the custom option; otherwise they clear so the account value applies.
		const fontCustom = font === 'custom' ? formText(data, 'fontCustom').slice(0, 50) : null;
		const lineSpacingCmRaw = Number(data.get('lineSpacingCm'));
		const lineSpacingCm =
			lineSpacing === 'custom' &&
			Number.isFinite(lineSpacingCmRaw) &&
			lineSpacingCmRaw >= LINE_SPACING_CM_MIN &&
			lineSpacingCmRaw <= LINE_SPACING_CM_MAX
				? lineSpacingCmRaw
				: null;
		await saveStoryPageSetup(db, story.id, {
			pageSize: enumValue('pageSize', PAGE_SIZES),
			margins: enumValue('margins', PAGE_MARGINS),
			font,
			fontCustom,
			fontSize,
			paragraphStyle: enumValue('paragraphStyle', { indent: true, spaced: true }),
			lineSpacing,
			lineSpacingCm,
			textAlign: enumValue('textAlign', TEXT_ALIGNS),
			gutter: enumValue('gutter', GUTTERS),
			sceneBreak:
				formText(data, 'sceneBreakMode') === 'custom'
					? formText(data, 'sceneBreak').trim().slice(0, 20)
					: null,
			pageNumbers: triState('pageNumbers'),
			runningHeader: triState('runningHeader')
		});
		return { action: 'pagesetup', saved: true };
	},
	setVisibility: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const visibility = formText(data, 'visibility');
		if (visibility !== 'private' && visibility !== 'unlisted' && visibility !== 'public') {
			return fail(400, { action: 'publish', message: 'Pick a visibility.' });
		}
		const isAdult = data.get('isAdult') === 'on';
		// The Browse choice is saved only when the form showed the box. The page
		// may have loaded on a process with a stale copy of the setting, or before
		// an admin changed it, so a tick is saved only while Browse is on now; an
		// untick always is, since taking a story off Browse is always safe.
		// Otherwise the stored choice is kept while the story stays public; an
		// unlisted or private story is always taken off Browse
		// (saveStoryVisibility).
		const boxShown = data.get('browseBox') === '1';
		const ticked = data.get('listedInBrowse') === 'on';
		const listed = !boxShown
			? null
			: !ticked
				? false
				: (await browseEnabled(db, { fresh: true }))
					? true
					: null;
		await saveStoryVisibility(db, story.id, visibility, isAdult, listed);
		return { action: 'publish', saved: true };
	},
	saveTags: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const view = await storyTagView(db, story.id);
		// Checked before anything is written, so a refused name saves nothing.
		const checked = await checkTagNames(db, chipValues(data, 'tags'), view.tags.length);
		const genres = await pickListed(db, 'genre', data.getAll('genres'));
		// Like fandoms, a story already over the limit (after an unmerge) may
		// keep what it has but not add more.
		if (genres.length > Math.max(MAX_GENRES, view.genres.length)) {
			return fail(400, { action: 'tags', message: `Pick up to ${MAX_GENRES} genres.` });
		}
		const warnings = await pickListed(db, 'warning', data.getAll('contentWarnings'));
		if (!checked.ok) return fail(400, { action: 'tags', message: checked.message });
		const shown = view.fandoms;
		const fandoms = await findFandoms(
			db,
			chipValues(data, 'fandoms'),
			shown.filter((tag) => tag.inherited).map((tag) => tag.slug),
			shown.length
		);
		if (!fandoms.ok) return fail(400, { action: 'tags', message: fandoms.message });
		const { skipped } = await db.transaction(async (tx) => {
			await setStoryList(tx, story.id, 'fandom', fandoms.ids);
			await setStoryList(tx, story.id, 'genre', genres);
			await setStoryList(tx, story.id, 'warning', warnings);
			return await setStoryTags(tx, story.id, checked.tags);
		});
		return { action: 'tags', saved: true, skipped };
	},
	publish: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const versionLabel = formText(data, 'versionLabel');
		const draftId = formText(data, 'draftId');
		if (draftId && !isUuid(draftId)) {
			return fail(400, { action: 'publish', message: 'That saved draft no longer exists.' });
		}
		// The first publish asks what name goes public; the chosen name rides
		// the form and lands as the pen name, unless one is already set.
		const penName = formText(data, 'penName');
		if (penName) await setPenNameIfUnset(db, locals.user!.id, penName);
		const result = await publishStory(db, locals.user!.id, story.id, versionLabel, draftId || null);
		if (!result.ok) {
			return fail(400, { action: 'publish', message: result.reason });
		}
		// The worker stores the edition's download files; best-effort, since the
		// settings page offers "generate again" if they never appear.
		if (await effectiveAssetConfig(db)) await queueExportArtifacts(result.publicationId);
		return { action: 'publish', published: true };
	},
	regenerateExports: async ({ params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const edition = await currentEdition(story.id);
		if (!edition) {
			return fail(400, { action: 'exports', message: 'Publish an edition first.' });
		}
		if (!(await effectiveAssetConfig(db))) {
			return fail(400, { action: 'exports', message: ASSETS_OFF_MESSAGE });
		}
		if (!(await queueExportArtifacts(edition.id))) {
			return fail(500, { action: 'exports', message: 'Could not queue the export run.' });
		}
		return { action: 'exports', queued: true };
	},
	setDownloads: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const edition = await currentEdition(story.id);
		if (!edition) {
			return fail(400, { action: 'exports', message: 'Publish an edition first.' });
		}
		const data = await request.formData();
		await setDownloadsPublic(db, locals.user!.id, edition.id, data.get('downloadsPublic') === 'on');
		return { action: 'exports', saved: true };
	},
	createReviewInvite: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const expiresRaw = formText(data, 'expiresDays').trim();
		const expiresDays = expiresRaw === '' ? 0 : Number(expiresRaw);
		if (!Number.isInteger(expiresDays) || expiresDays < 0 || expiresDays > 365) {
			return fail(400, {
				action: 'review',
				message: 'Leave expiry blank for a link that does not expire, or use 1 to 365 days.'
			});
		}
		const { token } = await createReviewInvitation(db, {
			storyId: story.id,
			createdBy: locals.user!.id,
			email: formText(data, 'note'),
			canSuggest: data.get('canSuggest') === 'on',
			expiresAt: expiresDays > 0 ? new Date(Date.now() + expiresDays * 86_400_000) : null
		});
		// The raw token exists only in this response; the row keeps its hash.
		return { action: 'review', reviewLink: `/review/${token}` };
	},
	revokeReviewInvite: async ({ request, params, locals }) => {
		await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const invitationId = formText(data, 'invitationId');
		if (
			!isUuid(invitationId) ||
			!(await revokeReviewInvitation(db, locals.user!.id, invitationId))
		) {
			return fail(400, { action: 'review', message: 'That invitation could not be revoked.' });
		}
		return { action: 'review', revoked: true };
	},
	setCover: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		if (!uploadLimit(locals.user!.id).allowed) {
			return fail(429, {
				action: 'cover',
				message: 'Too many uploads just now. Try again shortly.'
			});
		}
		const config = await effectiveAssetConfig(db);
		if (!config) {
			return fail(400, { action: 'cover', message: ASSETS_OFF_MESSAGE });
		}
		const data = await request.formData();
		const file = data.get('cover');
		if (!(file instanceof File) || file.size === 0) {
			return fail(400, { action: 'cover', message: 'Choose an image file.' });
		}
		const created = await setStoryCover(db, s3AssetStore(config), config, locals.user!.id, story, {
			filename: file.name,
			contentType: file.type,
			bytes: Buffer.from(await file.arrayBuffer())
		});
		if (!created.ok) {
			return fail(created.code === 'over_limit' ? 403 : 400, {
				action: 'cover',
				message: created.reason
			});
		}
		return { action: 'cover', saved: true };
	},
	saveDraft: async ({ request, params, locals }) => {
		rateLimitWrites(locals.user!.id);
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const label = formText(data, 'label');
		const note = formText(data, 'note');
		const result = await saveDraft(db, locals.user!.id, story.id, { label, note });
		// The typed name and note come back, so a failed save loses neither.
		if (!result.ok) return fail(400, { action: 'drafts', message: result.reason, label, note });
		return { action: 'drafts', savedDraftId: result.id };
	},
	updateDraft: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const data = await request.formData();
		const draftId = formText(data, 'draftId');
		if (!isUuid(draftId)) {
			return fail(400, { action: 'drafts', message: 'That saved draft no longer exists.' });
		}
		const result = await updateDraftDetails(db, story.id, draftId, {
			label: formText(data, 'label'),
			note: formText(data, 'note')
		});
		if (!result.ok) return fail(400, { action: 'drafts', draftId, message: result.reason });
		return { action: 'drafts', draftId, saved: true };
	},
	deleteDraft: async ({ request, params, locals }) => {
		const { story } = await ownedStory(params.id, locals.user!.id);
		const draftId = formText(await request.formData(), 'draftId');
		if (!isUuid(draftId)) {
			return fail(400, { action: 'drafts', message: 'That saved draft no longer exists.' });
		}
		const result = await deleteDraft(db, story.id, draftId);
		if (!result.ok) return fail(400, { action: 'drafts', message: result.reason });
		return { action: 'drafts', deleted: true };
	},
	delete: async ({ params, locals }) => {
		const { story, universe } = await ownedStory(params.id, locals.user!.id);
		await trashStory(db, locals.user!.id, story.id);
		redirect(303, `/universes/${universe.slug}`);
	}
};
