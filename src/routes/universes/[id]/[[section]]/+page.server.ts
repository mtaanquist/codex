import { CHANGED_ELSEWHERE, PAGE_SLUG, readFieldBases } from '#lib/details-fields';
import { error, fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { ownedUniverse } from '#lib/server/universe-access';
import { saveUniverseDetails } from '#lib/server/universe-details';
import { TIMELINE_FILTERS, universeTimeline, universeRevisionCount } from '#lib/server/revisions';
import { listCategories, saveCategories, universeContents } from '#lib/server/categories';
import { trashUniverse, UNIVERSE_TRASH_DAYS } from '#lib/server/universe-lifecycle';
import { destroyEntity, listTrashedEntities, restoreEntity } from '#lib/server/entity-trash';
import type { ImportPlan } from '#lib/import-markdown';
import { parseDocumentInWorker, DocumentImportError } from '#lib/server/import-document';
import { previewImport, runImport } from '#lib/server/import-story';
import { quotaFailure } from '#lib/server/quotas';
import { effectiveAssetConfig } from '#lib/server/assets';
import { listUserExports, markExportFailed, requestExport } from '#lib/server/user-exports';
import { queueUserExport } from '#lib/server/jobs';
import { exportLimit, importLimit } from '#lib/server/rate-limit';
import { hasNullCharacter } from '#lib/server/prose-limit';
import { formText } from '#lib/server/validation';
import { saveScopeVoice, SCOPE_VOICE_STALE, scopeVoiceFromForm } from '#lib/server/tts/scope-voice';
import { scopeVoiceSettings } from '#lib/server/tts/scope-voice-page';
import { voiceView } from '#lib/server/tts/settings';
import { assistantLayout, saveUniverseModels } from '#lib/server/llm/config';
import {
	modelsFromForm,
	scopeModelSettings,
	shownProfileFromForm
} from '#lib/server/llm/scope-models';
import { decideEntitySuggestion } from '#lib/server/entity-suggestions';
import {
	decideEntityProposal,
	decideSplitProposal,
	decideSummaryProposal,
	listProposals
} from '#lib/server/proposals';
import { queueSceneMentions, queueUniverseMentions } from '#lib/server/jobs';
import { isUuid, slugAddress, withRef } from '#lib/slug';
import { normaliseLanguage } from '#lib/writing-languages';
import {
	readPreferencesForm,
	readStyleSheetForm,
	USE_UNIVERSE_NOTES
} from '#lib/assistant-preferences';
import {
	assistantPreferencesShown,
	liveWarnings,
	OUTDATED_WARNINGS,
	savePreferences,
	saveStyleSheet
} from '#lib/server/assistant-preferences';
import { pickableFandom, setUniverseFandom, universeFandom } from '#lib/server/tags';
import { embeddingsSettings } from '#lib/server/llm/embeddings';
import { embeddingIndexStatus } from '#lib/server/llm/embeddings/scene-index';
import {
	createSeries,
	deleteSeries,
	listSeries,
	reorderSeries,
	setStorySeries,
	STORY_MOVED,
	updateSeries
} from '#lib/server/series';
import { series, stories } from '#lib/server/db/schema';
import { and, asc, eq, isNull } from 'drizzle-orm';

// The universe's live stories in no series, oldest first: the ones a series
// can take in, and the list shown after the series.
async function storiesOutsideSeries(universeId: string) {
	return db
		.select({ id: stories.id, slug: stories.slug, title: stories.title })
		.from(stories)
		.where(
			and(eq(stories.universeId, universeId), isNull(stories.deletedAt), isNull(stories.seriesId))
		)
		.orderBy(asc(stories.createdAt), asc(stories.id));
}

// A form's series id when it names one of this universe's series, else null.
// The series module checks the owner; this keeps each page to its own universe.
async function seriesHere(
	data: FormData,
	universeId: string,
	field = 'seriesId'
): Promise<string | null> {
	const id = formText(data, field);
	if (!isUuid(id)) return null;
	const [row] = await db
		.select({ id: series.id })
		.from(series)
		.where(and(eq(series.id, id), eq(series.universeId, universeId)));
	return row?.id ?? null;
}

// Same for a story id: one of this universe's stories.
// With live, a story in the trash reads as gone: Add offers only live
// stories, so a page that still lists one trashed since cannot add it.
async function storyHere(
	data: FormData,
	universeId: string,
	options: { live?: boolean } = {}
): Promise<string | null> {
	const id = formText(data, 'storyId');
	if (!isUuid(id)) return null;
	const [row] = await db
		.select({ id: stories.id })
		.from(stories)
		.where(
			and(
				eq(stories.id, id),
				eq(stories.universeId, universeId),
				options.live ? isNull(stories.deletedAt) : undefined
			)
		);
	return row?.id ?? null;
}

const SERIES_GONE = 'That series is no longer there.';

// The universe's search index, while embeddings are ready (which needs the
// Assistant on). Null when they are not, or when the writer has no story with
// scene text here and no index to show.
async function searchIndex(userId: string, universeId: string) {
	const settings = await embeddingsSettings(db, userId);
	if (!settings.ready) return null;
	const [status] = await embeddingIndexStatus(db, userId, { universeId, settings });
	return status ? { status, autoIndex: settings.autoIndex } : null;
}

// The uploaded file, parsed into a plan: a Codex export zip, or a Word, OpenDocument or EPUB
// manuscript by its extension. Returns a fail() the action passes straight back.
async function planFromUpload(userId: string, data: FormData) {
	if (!importLimit(userId).allowed) {
		return {
			fail: fail(429, {
				action: 'import' as const,
				message: 'Too many imports just now. Try again shortly.'
			})
		};
	}
	const file = data.get('archive');
	if (!(file instanceof File) || file.size === 0) {
		return { fail: fail(400, { action: 'import' as const, message: 'Choose a file first.' }) };
	}
	const bytes = new Uint8Array(await file.arrayBuffer());
	try {
		return { plan: await parseDocumentInWorker(bytes, file.name) };
	} catch (err) {
		if (err instanceof DocumentImportError) {
			return { fail: fail(400, { action: 'import' as const, message: err.message }) };
		}
		throw err;
	}
}

const ENTRY_NOT_IN_TRASH = 'That entry is not in the trash.';

const TIMELINE_ROWS = 100;

export const load: PageServerLoad = async ({ params, locals, url }) => {
	// Details rests on /universes/<slug> itself; the other sections have
	// their own page.
	if (
		params.section !== undefined &&
		![
			'preferences',
			'stylesheet',
			'categories',
			'suggestions',
			'assistant',
			'voice',
			'history',
			'export'
		].includes(params.section)
	)
		error(404, 'Not found');
	const universe = await ownedUniverse(params.id, locals.user!.id);
	// A page reached by id moves to its slug address, where its links and a
	// rename's redirect expect it to be (#1691).
	if (params.id !== slugAddress(universe)) redirect(303, withRef(url, slugAddress(universe)));
	const wanted = url.searchParams.get('filter');
	const historyFilter = TIMELINE_FILTERS.find((filter) => filter === wanted) ?? 'all';
	const [contents, categories, timeline, revisionCount, assistant, searchIndexShown] =
		await Promise.all([
			universeContents(db, universe.id),
			listCategories(db, universe.id),
			universeTimeline(db, universe.id, TIMELINE_ROWS, historyFilter),
			universeRevisionCount(db, universe.id),
			assistantLayout(db, locals.user!.id),
			// Only Details shows it.
			params.section === undefined ? searchIndex(locals.user!.id, universe.id) : null
		]);
	// The section shows only with the Assistant set up, so its page does too.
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
			? await scopeModelSettings(db, locals.user!.id, { universeId: universe.id })
			: null,
		assistantPreferencesShown: preferencesShown,
		// The Voice section's picker.
		voiceSettings:
			params.section === 'voice'
				? await scopeVoiceSettings(db, locals.user!.id, { universeId: universe.id })
				: null,
		// The content warnings the preferences set a limit on, in list order.
		contentWarnings: preferencesShown
			? (await liveWarnings(db)).map(({ slug, name, merged }) => ({ slug, name, merged }))
			: [],
		universe,
		contents,
		categories,
		// Entries and scene splits the Assistant or a connected app proposed.
		proposals: await listProposals(db, locals.user!.id, universe.id),
		// The known setting the universe is linked to, if any.
		fandom: await universeFandom(db, universe.id),
		timeline,
		historyFilter,
		timelineCut: timeline.length === TIMELINE_ROWS,
		revisionCount,
		trashDays: UNIVERSE_TRASH_DAYS,
		// Only Details shows them.
		trashedEntities:
			params.section === undefined
				? await listTrashedEntities(db, locals.user!.id, universe.id)
				: [],
		assetsConfigured: (await effectiveAssetConfig(db)) !== null,
		searchIndex: searchIndexShown,
		// Details lists the series and the stories outside them; the
		// standalone-stories universe has no Series block.
		...(params.section === undefined && !universe.standalone
			? {
					series: await listSeries(db, universe.id),
					looseStories: await storiesOutsideSeries(universe.id)
				}
			: { series: [], looseStories: [] }),
		exports: await listUserExports(db, locals.user!.id, {
			scope: 'universe',
			targetId: universe.id
		})
	};
};

export const actions: Actions = {
	createSeries: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const data = await request.formData();
		const result = await createSeries(db, locals.user!.id, universe.id, {
			title: formText(data, 'title'),
			descriptionMd: formText(data, 'description')
		});
		if (!result) error(404, 'Not found');
		if (!result.ok) return fail(400, { action: 'series', message: result.reason });
		return { action: 'series', created: result.id };
	},
	updateSeries: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const data = await request.formData();
		const seriesId = await seriesHere(data, universe.id);
		const result = seriesId
			? await updateSeries(db, locals.user!.id, seriesId, {
					title: formText(data, 'title'),
					descriptionMd: formText(data, 'description')
				})
			: null;
		if (!result) return fail(404, { action: 'series', seriesId, message: SERIES_GONE });
		if (!result.ok) return fail(400, { action: 'series', seriesId, message: result.reason });
		return { action: 'series', seriesId, saved: true };
	},
	deleteSeries: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const seriesId = await seriesHere(await request.formData(), universe.id);
		if (!seriesId || !(await deleteSeries(db, locals.user!.id, seriesId))) {
			return fail(404, { action: 'series', seriesId, message: SERIES_GONE });
		}
		return { action: 'series', deleted: true };
	},
	// Adds a story to a series, or with an empty seriesId takes it out.
	setStorySeries: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const data = await request.formData();
		const leaving = formText(data, 'seriesId') === '';
		const seriesId = leaving ? null : await seriesHere(data, universe.id);
		if (!leaving && !seriesId) {
			return fail(404, { action: 'series', seriesId, message: SERIES_GONE });
		}
		// Removing posts the series it came from, so a refusal shows in its card,
		// and the story only leaves if it is still in that series. Adding only
		// offers stories in no series, so it only adds one that still is in none.
		const shownFor = leaving ? await seriesHere(data, universe.id, 'fromSeriesId') : seriesId;
		const guarded = !leaving || formText(data, 'fromSeriesId') !== '';
		if (guarded && !shownFor) {
			return fail(409, { action: 'series', seriesId: null, message: STORY_MOVED });
		}
		const storyId = await storyHere(data, universe.id, { live: !leaving });
		const result = storyId
			? await setStorySeries(
					db,
					locals.user!.id,
					storyId,
					seriesId,
					guarded ? { from: leaving ? shownFor : null } : {}
				)
			: null;
		if (!result) {
			return fail(404, {
				action: 'series',
				seriesId: shownFor,
				message: 'That story is no longer there.'
			});
		}
		if (!result.ok) {
			// A story moved in another tab gets 409, so the page reloads its list.
			const status = result.reason === STORY_MOVED ? 409 : 400;
			return fail(status, { action: 'series', seriesId: shownFor, message: result.reason });
		}
		return { action: 'series', seriesId, saved: true };
	},
	// The series' stories in their new reading order, one storyId field each.
	reorderSeries: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const data = await request.formData();
		const seriesId = await seriesHere(data, universe.id);
		const storyIds = data.getAll('storyId').map(String);
		if (storyIds.some((id) => !isUuid(id))) {
			return fail(400, { action: 'series', seriesId, message: 'Could not read the new order.' });
		}
		const result = seriesId ? await reorderSeries(db, locals.user!.id, seriesId, storyIds) : null;
		if (!result) return fail(404, { action: 'series', seriesId, message: SERIES_GONE });
		if (!result.ok) return fail(409, { action: 'series', seriesId, message: result.reason });
		return { action: 'series', seriesId, saved: true };
	},
	requestExport: async ({ params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		if (!exportLimit(locals.user!.id).allowed) {
			return fail(429, {
				action: 'export',
				message: 'Too many exports just now. Try again shortly.'
			});
		}
		const result = await requestExport(db, locals.user!.id, {
			scope: 'universe',
			targetId: universe.id,
			format: 'zip'
		});
		if (!result.ok) return fail(400, { action: 'export', message: result.reason });
		if (!(await queueUserExport(result.id))) {
			await markExportFailed(db, result.id, 'Could not start the export.');
			return fail(503, { action: 'export', message: 'Could not start the export. Try again.' });
		}
		return { action: 'export', queued: true };
	},
	saveAssistantPreferences: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const read = readPreferencesForm(
			await request.formData(),
			(await liveWarnings(db)).map(({ slug }) => slug)
		);
		// The universe's own notes are always used, so the story-only choice is
		// not stored here.
		if (read.ok) delete read.changes[USE_UNIVERSE_NOTES];
		if (!read.ok) {
			return fail(400, {
				action: 'assistant-preferences',
				message: read.reason,
				submitted: read.submitted
			});
		}
		const result = await savePreferences(db, locals.user!.id, { universeId: universe.id }, read);
		if (result === 'missing') error(404, 'Not found');
		// Saved, with a notice that the limits were left alone.
		if (read.outdated || result === 'outdated') {
			return { action: 'assistant-preferences', saved: true, notice: OUTDATED_WARNINGS };
		}
		return { action: 'assistant-preferences', saved: true };
	},
	saveStyleSheet: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const read = readStyleSheetForm(await request.formData());
		if (!read.ok) return fail(400, { action: 'style-sheet', message: read.reason });
		const result = await saveStyleSheet(
			db,
			locals.user!.id,
			{ universeId: universe.id },
			read.styleSheet
		);
		if (result === 'missing') error(404, 'Not found');
		return { action: 'style-sheet', saved: true };
	},
	update: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const data = await request.formData();
		const name = formText(data, 'name').trim();
		const descriptionMd = formText(data, 'description').trim() || null;
		const establishedSetting = data.get('establishedSetting') === 'on';
		const languageRaw = formText(data, 'language');
		// A post without the field leaves the stored language alone.
		const language = data.has('language') ? normaliseLanguage(languageRaw) : undefined;
		if (!name) {
			return fail(400, { action: 'update', message: 'The universe needs a name.' });
		}
		if (languageRaw && !language) {
			return fail(400, { action: 'update', message: 'Pick a language from the list.' });
		}
		// The known setting: an empty field unlinks it. Linking ticks
		// Established setting. Checked first, so a fandom no longer on the list
		// refuses the whole save rather than half of it.
		const fandomId = data.has('fandomId') ? formText(data, 'fandomId') || null : universe.fandomId;
		const fandomChanged = fandomId !== universe.fandomId;
		if (fandomChanged && fandomId !== null && !(await pickableFandom(db, fandomId))) {
			return fail(400, {
				action: 'update',
				message: 'That setting is no longer on the list. Pick another.'
			});
		}
		const bases = readFieldBases(data, ['name', 'description']);
		if (!bases) error(400, 'The form was not understood.');
		const saved = await saveUniverseDetails(
			db,
			locals.user!.id,
			universe,
			{
				name,
				descriptionMd,
				establishedSetting,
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
		if (fandomChanged) await setUniverseFandom(db, universe.id, fandomId);
		// A changed slug moves this page's own URL, also when another window changed it.
		if (slug !== (data.get(PAGE_SLUG) ?? universe.slug)) redirect(303, `/universes/${slug}`);
		return { action: 'update', saved: true };
	},
	saveCategories: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const data = await request.formData();
		let rows, deleted;
		try {
			rows = JSON.parse(formText(data, 'categories')) as unknown;
			deleted = JSON.parse(formText(data, 'deleted') || '[]') as unknown;
		} catch {
			return fail(400, { action: 'categories', message: 'Could not read the category list.' });
		}
		if (
			!Array.isArray(rows) ||
			!Array.isArray(deleted) ||
			hasNullCharacter(rows) ||
			rows.some(
				(row) =>
					typeof row !== 'object' ||
					row === null ||
					typeof (row as { name?: unknown }).name !== 'string'
			)
		) {
			return fail(400, { action: 'categories', message: 'Could not read the category list.' });
		}
		const result = await saveCategories(
			db,
			{ universeId: universe.id, ownerId: locals.user!.id },
			(rows as { id?: unknown; name: string; color?: unknown }[]).map((row) => ({
				id: typeof row.id === 'string' ? row.id : null,
				name: row.name,
				color: typeof row.color === 'string' && row.color !== '' ? row.color : null
			})),
			deleted.filter((id) => typeof id === 'string')
		);
		if (!result.ok) {
			return fail(400, { action: 'categories', message: result.reason, inUse: result.inUse });
		}
		return { action: 'categories', saved: true };
	},
	saveAssistantModels: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const data = await request.formData();
		const saved = await saveUniverseModels(
			db,
			universe.id,
			modelsFromForm(data),
			shownProfileFromForm(data)
		);
		if (!saved.ok) {
			return fail(saved.stale ? 409 : 400, {
				action: 'assistant-models' as const,
				message: saved.reason
			});
		}
		return { action: 'assistant-models' as const, saved: true };
	},
	saveVoice: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const account = await voiceView(db, locals.user!.id);
		const read = scopeVoiceFromForm(await request.formData(), account);
		if (!read.ok)
			return fail(read.stale ? 409 : 400, { action: 'voice' as const, message: read.reason });
		// Nothing to store yet (see scopeVoiceFromForm), so nothing is said.
		if ('unchanged' in read) return { action: 'voice' as const, saved: false };
		if (!(await saveScopeVoice(db, { universeId: universe.id }, account.profileId, read.voice))) {
			return fail(409, { action: 'voice' as const, message: SCOPE_VOICE_STALE });
		}
		return { action: 'voice' as const, saved: true };
	},
	delete: async ({ params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		await trashUniverse(db, locals.user!.id, universe.id);
		redirect(303, '/');
	},
	restoreEntity: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const id = formText(await request.formData(), 'id');
		if (!isUuid(id) || !(await restoreEntity(db, locals.user!.id, universe.id, id))) {
			return fail(404, { action: 'trash', message: ENTRY_NOT_IN_TRASH });
		}
		await queueUniverseMentions(universe.id);
		return { action: 'trash', done: 'Restored.' };
	},
	destroyEntity: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const id = formText(await request.formData(), 'id');
		if (!isUuid(id) || !(await destroyEntity(db, locals.user!.id, universe.id, id))) {
			return fail(404, { action: 'trash', message: ENTRY_NOT_IN_TRASH });
		}
		return { action: 'trash', done: 'Deleted for good.' };
	},
	// Accept or dismiss a suggested entry. Accepting adds it to the universe.
	decideEntity: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const data = await request.formData();
		const id = formText(data, 'id');
		const accept = formText(data, 'decision') === 'accept';
		// Only one of this universe's is found; anything else decides nothing.
		const result = isUuid(id)
			? await decideEntityProposal(
					db,
					locals.user!.id,
					universe.id,
					id,
					accept ? 'accept' : 'dismiss'
				)
			: null;
		if (!result || (!result.ok && result.code === 'not_found')) {
			return fail(404, {
				action: 'suggestions',
				message: 'That suggestion is no longer there.'
			});
		}
		if (!result.ok) return fail(409, { action: 'suggestions', message: result.reason });
		// The new name may already appear in existing scenes.
		if (result.entityId) await queueUniverseMentions(universe.id);
		return {
			action: 'suggestions',
			done: accept ? 'Added to this universe. Find it in Plan.' : 'Dismissed.'
		};
	},
	// Accept or dismiss a suggested change to an entry.
	decideChange: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const data = await request.formData();
		const id = formText(data, 'id');
		const decision = formText(data, 'decision') === 'accept' ? 'accept' : 'reject';
		const result = isUuid(id)
			? await decideEntitySuggestion(db, locals.user!.id, id, decision, universe.id)
			: null;
		if (!result || (!result.ok && result.code === 'not_found')) {
			return fail(404, {
				action: 'suggestions',
				message: 'That suggestion is no longer there.'
			});
		}
		if (!result.ok) return fail(409, { action: 'suggestions', message: result.reason });
		if (result.reindexUniverseId) await queueUniverseMentions(result.reindexUniverseId);
		return {
			action: 'suggestions',
			done: decision === 'accept' ? 'The entry is changed.' : 'Dismissed.'
		};
	},
	// Accept a suggested scene summary, as it is or edited, or dismiss it.
	decideSummary: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const data = await request.formData();
		const id = formText(data, 'id');
		const accept = formText(data, 'decision') === 'accept';
		const result = isUuid(id)
			? await decideSummaryProposal(
					db,
					locals.user!.id,
					universe.id,
					id,
					accept
						? {
								accept,
								summary: formText(data, 'summary'),
								replaces: formText(data, 'replaces'),
								replacesOwn: formText(data, 'replacesOwn') === 'true'
							}
						: { accept }
				)
			: null;
		if (!result || (!result.ok && result.code === 'not_found')) {
			return fail(404, {
				action: 'suggestions',
				message: 'That suggestion is no longer there.'
			});
		}
		if (!result.ok) return fail(409, { action: 'suggestions', message: result.reason });
		return {
			action: 'suggestions',
			done: accept ? 'The scene has the new summary.' : 'Dismissed.'
		};
	},
	// Split a scene where an app proposed, or dismiss the proposal.
	decideSplit: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const data = await request.formData();
		const id = formText(data, 'id');
		const confirm = formText(data, 'decision') === 'confirm';
		const result = isUuid(id)
			? await decideSplitProposal(
					db,
					locals.user!.id,
					universe.id,
					id,
					confirm ? 'confirm' : 'dismiss'
				)
			: null;
		if (!result || (!result.ok && result.code === 'not_found')) {
			return fail(404, {
				action: 'suggestions',
				message: 'That proposal is no longer there.'
			});
		}
		if (!result.ok) return fail(409, { action: 'suggestions', message: result.reason });
		for (const sceneId of [result.splitSceneId, result.newSceneId]) {
			if (sceneId) await queueSceneMentions(sceneId);
		}
		return { action: 'suggestions', done: confirm ? 'The scene is split in two.' : 'Dismissed.' };
	},
	previewImport: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const upload = await planFromUpload(locals.user!.id, await request.formData());
		if (upload.fail) return upload.fail;
		return {
			action: 'import' as const,
			preview: await previewImport(db, universe, upload.plan as ImportPlan)
		};
	},
	runImport: async ({ request, params, locals }) => {
		const universe = await ownedUniverse(params.id, locals.user!.id);
		const upload = await planFromUpload(locals.user!.id, await request.formData());
		if (upload.fail) return upload.fail;
		try {
			return {
				action: 'import' as const,
				imported: await runImport(db, universe, upload.plan as ImportPlan)
			};
		} catch (err) {
			const message = quotaFailure(err);
			if (message === undefined) throw err;
			return fail(403, { action: 'import' as const, message });
		}
	}
};
