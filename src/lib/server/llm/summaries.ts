import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { errorFields, logEvent } from '../log.ts';
import { chapters, scenes, stories } from '../db/schema.ts';
import {
	AssistantDisabledError,
	completeDetailed,
	endpointAnswered,
	NoModelError,
	type GatewayDeps
} from './gateway.ts';
import { buildSceneSummaryMessage, type SummaryLength } from './prompts/summary.ts';
import { storyAssistantPreferences } from '../assistant-preferences.ts';
import { storyLanguage } from '../language.ts';
import { SpendCapError, spentFields, type SpendMeter } from './spend.ts';
import { jobSpendMeter } from './job-spend.ts';
import type { ChatMessage } from './providers/types.ts';
import { resolveLlmConfig, roleReplySettings } from './config.ts';
import { requestHash, unusableReplyMark } from './request-hash.ts';
import { MAX_FAILURES_IN_A_ROW } from './enrich.ts';
import { storyIsLive } from '../universe-scope.ts';
import { summaryIsCurrent, type SceneSummarySource } from '../summary-currency.ts';
import {
	chapterSummaryRequest,
	generatedChapterSummaryIsCurrent
} from './chapter-summary-request.ts';

// Summary maintenance for the background job: scene and chapter summary_md are generated
// metadata, written directly but never over one the writer wrote (see needsSummary), and
// without touching updated_at. A scene summary is stamped with the updated_at it was
// written from and lands only if the row is unchanged (summary-currency.ts). A chapter
// summary stores the fingerprint of its request (summary_input) and is stale once that
// differs (chapter-summary-request.ts). An empty or cut-off reply is not kept: its request
// is stored as unusableReplyMark, on either row.

// A detailed summary (the writer's summary length) runs to a paragraph.
const MAX_SUMMARY_TOKENS = { short: 200, detailed: 500 };

export type SummaryResult = {
	scenes: number;
	chapters: number;
	failed: number;
	// Set when a run's spend ceiling was reached and the rest of the pass was
	// left for a later run, with what it had spent by then.
	capped?: boolean;
	spentUsd?: number;
	// Set when spentUsd includes estimated counts, not only reported ones.
	spentEstimated?: boolean;
	// Set when the request held back could alone cost more than the whole cap.
	overCap?: boolean;
	// Why a cap that was set could not be enforced. Only reported when the run
	// metered itself; a caller that passed its own meter reads it from that.
	capNotApplied?: string;
	// Set when the job was stopped part-way.
	aborted?: boolean;
	// Summaries written but not saved because the row changed while the model
	// was writing; the next run looks at them again.
	changed?: number;
	// Summaries left as they were because the reply came back empty or cut off,
	// in this run or in an earlier one with the same request.
	unusable?: number;
	// Set when the pass stopped because no model is chosen, or the Assistant
	// is turned off: every later call would be refused the same way.
	noModel?: boolean;
	disabled?: boolean;
	// Set when the pass gave up after MAX_FAILURES_IN_A_ROW failed summaries.
	stoppedFailing?: boolean;
};

function blank(value: string | null): boolean {
	return !value || !value.trim();
}

// Whether the summary job should write this summary. It fills a blank summary
// and refreshes one it generated when what it was written from has changed; it
// leaves a non-blank summary it did not generate alone (the writer's own).
export function needsSummary(opts: {
	summaryMd: string | null;
	summaryGeneratedAt: Date | null;
	changedSince: boolean;
}): boolean {
	if (blank(opts.summaryMd)) return true;
	if (!opts.summaryGeneratedAt) return false;
	return opts.changedSince;
}

// The summary, or null when the reply came back empty or cut off.
async function generate(
	db: Database,
	opts: {
		userId: string;
		storyId: string;
		messages: ChatMessage[];
		length: SummaryLength;
		meter?: SpendMeter;
		signal?: AbortSignal;
	},
	deps: GatewayDeps
): Promise<string | null> {
	const result = await completeDetailed(
		db,
		{
			userId: opts.userId,
			storyId: opts.storyId,
			role: 'utility',
			enableTools: false,
			messages: opts.messages,
			maxTokens: MAX_SUMMARY_TOKENS[opts.length],
			meter: opts.meter,
			signal: opts.signal
		},
		deps
	);
	return result.cutOff ? null : result.content.trim() || null;
}

// Draft and refresh the summaries for a whole story's scenes, then its chapters
// (chapter summaries draw on the scene summaries, so scenes go first). Owner
// scoped through the story. A review passes the meter it shares across its
// phases; called on its own, the run meters itself against the account's cap.
// Per-item errors are caught so one unreachable turn does not abandon the rest;
// the result reports how many summaries were written and how many failed.
export async function summariseStory(
	db: Database,
	opts: {
		userId: string;
		storyId: string;
		// Only this scene, whose Assistant summary is written again though nothing
		// changed: the writer asked. Its chapter's follows on the next whole pass.
		sceneId?: string;
		meter?: SpendMeter;
		// The queued job's id, so a retry carries on from what it already spent.
		jobId?: string;
		signal?: AbortSignal;
	},
	deps: GatewayDeps = {}
): Promise<SummaryResult> {
	const { userId, storyId, sceneId, signal } = opts;
	const ownMeter = !opts.meter;
	const meter = opts.meter ?? (await jobSpendMeter(db, { userId, jobId: opts.jobId }));
	let written = 0;
	let chaptersWritten = 0;
	let failed = 0;
	let capped = false;
	let changed = 0;
	let unusable = 0;
	let noModel = false;
	let disabled = false;
	let failedInARow = 0;
	let stoppedFailing = false;
	// The gate refusal and the spend cap end the pass; anything else is one
	// item's failure.
	const stopsPass = (err: unknown): boolean => {
		if (err instanceof SpendCapError) capped = true;
		else if (err instanceof NoModelError) noModel = true;
		else if (err instanceof AssistantDisabledError) disabled = true;
		else return false;
		return true;
	};
	// An endpoint that is down fails every item, so a few in a row end the pass.
	const givesUp = (err: unknown): boolean => {
		failed += 1;
		failedInARow = endpointAnswered(err) ? 0 : failedInARow + 1;
		return failedInARow >= MAX_FAILURES_IN_A_ROW;
	};
	const language = await storyLanguage(db, storyId, userId);
	const length = (await storyAssistantPreferences(db, storyId, userId)).summaryLength ?? 'short';
	// The model and settings the requests go out on, resolved when first needed.
	let settings: string | undefined;
	const replySettings = async () =>
		(settings ??= roleReplySettings(
			(await resolveLlmConfig(db, userId, storyId)).config,
			'utility'
		));
	const sceneRows = await db
		.select({
			id: scenes.id,
			title: scenes.title,
			bodyMd: scenes.bodyMd,
			summaryMd: scenes.summaryMd,
			summaryGeneratedAt: scenes.summaryGeneratedAt,
			summaryUnusable: scenes.summaryUnusable,
			updatedAt: scenes.updatedAt,
			// As text, so the write below compares to the microsecond.
			updatedAtText: sql<string>`${scenes.updatedAt}::text`,
			generatedAtText: sql<string | null>`${scenes.summaryGeneratedAt}::text`
		})
		.from(scenes)
		.innerJoin(stories, eq(scenes.storyId, stories.id))
		.where(
			and(
				eq(scenes.storyId, storyId),
				sceneId ? eq(scenes.id, sceneId) : undefined,
				eq(stories.ownerId, userId),
				storyIsLive(),
				isNull(scenes.deletedAt)
			)
		)
		.orderBy(asc(scenes.globalPosition));

	for (const scene of sceneRows) {
		if (signal?.aborted) break;
		// Between summaries is the boundary where stopping leaves nothing partial.
		if (meter.capReached) {
			capped = true;
			break;
		}
		if (blank(scene.bodyMd)) {
			// An Assistant summary of a scene since emptied tells of text that is
			// gone. Cleared under the same checks as a write, so text typed or a
			// summary given since the read keeps the row as it is. The writer's
			// own summary (no summary_generated_at) stays.
			if (scene.summaryGeneratedAt && scene.summaryMd !== null) {
				await db.execute(sql`
					update scenes set summary_md = null, summary_generated_at = null
					where id = ${scene.id}
						and updated_at = ${scene.updatedAtText}::timestamptz
						and summary_md is not distinct from ${scene.summaryMd}
						and summary_generated_at = ${scene.generatedAtText}::timestamptz
						and deleted_at is null
				`);
			}
			continue;
		}
		const changedSince = scene.summaryGeneratedAt
			? !!sceneId || !summaryIsCurrent(scene.summaryGeneratedAt, scene.updatedAt)
			: false;
		if (
			!needsSummary({
				summaryMd: scene.summaryMd,
				summaryGeneratedAt: scene.summaryGeneratedAt,
				changedSince
			})
		) {
			continue;
		}
		const messages: ChatMessage[] = [
			{
				role: 'user',
				content: buildSceneSummaryMessage(scene.title, scene.bodyMd, language, length)
			}
		];
		try {
			const mark = unusableReplyMark(requestHash(messages), await replySettings());
			if (scene.summaryUnusable === mark && !sceneId) {
				unusable += 1;
				continue;
			}
			const text = await generate(db, { userId, storyId, messages, length, meter, signal }, deps);
			failedInARow = 0;
			if (!text) {
				unusable += 1;
				// Raw SQL so updated_at's $onUpdate does not fire. The mark names the
				// text it was sent for, so it does nothing for one edited meanwhile.
				await db.execute(sql`update scenes set summary_unusable = ${mark} where id = ${scene.id}`);
				continue;
			}
			// Raw SQL so updated_at's $onUpdate does not fire. A scene edited, or
			// given a summary, since it was read keeps what it has; the next run
			// looks at it again. The chapter's summary and the arcs that read this
			// one need no telling: their requests no longer match.
			const { rows } = await db.execute(sql`
				update scenes set summary_md = ${text}, summary_generated_at = updated_at
				where id = ${scene.id}
					and updated_at = ${scene.updatedAtText}::timestamptz
					and summary_md is not distinct from ${scene.summaryMd}
					and summary_generated_at is not distinct from ${scene.generatedAtText}::timestamptz
					and deleted_at is null
				returning id
			`);
			const stored = rows.length > 0;
			if (!stored) {
				changed += 1;
				continue;
			}
			written += 1;
		} catch (err) {
			if (stopsPass(err)) break;
			logEvent('error', 'summaries.scene_failed', { sceneId: scene.id, ...errorFields(err) });
			if (givesUp(err)) {
				stoppedFailing = true;
				break;
			}
		}
	}

	const chapterRows = await db
		.select({
			id: chapters.id,
			title: chapters.title,
			summaryMd: chapters.summaryMd,
			summaryGeneratedAt: chapters.summaryGeneratedAt,
			summaryInput: chapters.summaryInput,
			// As text, so the write below compares to the microsecond.
			generatedAtText: sql<string | null>`${chapters.summaryGeneratedAt}::text`
		})
		.from(chapters)
		.innerJoin(stories, eq(chapters.storyId, stories.id))
		.where(and(eq(chapters.storyId, storyId), eq(stories.ownerId, userId), storyIsLive()))
		.orderBy(asc(chapters.position));

	// Every chapter's scene summaries in one read, read after the scene pass so
	// the summaries it just wrote are included.
	const summariesByChapter = new Map<string, SceneSummarySource[]>();
	if (chapterRows.length > 0) {
		const sceneSummaries = await db
			.select({
				chapterId: scenes.chapterId,
				summaryMd: scenes.summaryMd,
				summaryGeneratedAt: scenes.summaryGeneratedAt,
				updatedAt: scenes.updatedAt
			})
			.from(scenes)
			.where(
				and(
					inArray(
						scenes.chapterId,
						chapterRows.map((c) => c.id)
					),
					isNull(scenes.deletedAt)
				)
			)
			.orderBy(asc(scenes.globalPosition));
		for (const row of sceneSummaries) {
			if (!row.chapterId) continue;
			const list = summariesByChapter.get(row.chapterId) ?? [];
			list.push(row);
			summariesByChapter.set(row.chapterId, list);
		}
	}

	for (const chapter of sceneId || noModel || disabled || stoppedFailing ? [] : chapterRows) {
		if (signal?.aborted) break;
		if (meter.capReached) {
			capped = true;
			break;
		}
		const request = chapterSummaryRequest(
			chapter.title,
			summariesByChapter.get(chapter.id) ?? [],
			length
		);
		if (!request) continue;
		// A summary kept through the upgrade (the 4.4.0 baseline, formerly migration 0094) gets its real
		// fingerprint, with no call.
		if (chapter.summaryGeneratedAt && chapter.summaryInput === request.inputAtUpgrade) {
			await db.execute(sql`
				update chapters set summary_input = ${request.input}
				where id = ${chapter.id} and summary_input = ${chapter.summaryInput}
			`);
			continue;
		}
		if (
			!needsSummary({
				summaryMd: chapter.summaryMd,
				summaryGeneratedAt: chapter.summaryGeneratedAt,
				changedSince: !generatedChapterSummaryIsCurrent(chapter, request)
			})
		) {
			continue;
		}
		try {
			// The fingerprint leaves out the length, so the mark names it.
			const mark = unusableReplyMark(
				request.input,
				length === 'short' ? await replySettings() : `${await replySettings()}|${length}`
			);
			if (chapter.summaryInput === mark) {
				unusable += 1;
				continue;
			}
			const text = await generate(
				db,
				{ userId, storyId, messages: request.messages, length, meter, signal },
				deps
			);
			failedInARow = 0;
			if (!text) {
				unusable += 1;
				// Kept from being sent again as it is (see unusableReplyMark). The
				// summary is left as it was, under the same checks as a write.
				await db.execute(sql`
					update chapters set summary_input = ${mark}
					where id = ${chapter.id}
						and summary_md is not distinct from ${chapter.summaryMd}
						and summary_generated_at is not distinct from ${chapter.generatedAtText}::timestamptz
				`);
				continue;
			}
			// Stored with the fingerprint of the request that was sent, so a scene
			// added, removed, moved or summarised again while the model was writing
			// leaves the summary out of date. The checks keep a summary the writer
			// typed meanwhile.
			const { rows } = await db.execute(sql`
				update chapters
				set summary_md = ${text}, summary_generated_at = now(), summary_input = ${request.input}
				where id = ${chapter.id}
					and summary_md is not distinct from ${chapter.summaryMd}
					and summary_generated_at is not distinct from ${chapter.generatedAtText}::timestamptz
				returning id
			`);
			if (rows.length > 0) chaptersWritten += 1;
			else changed += 1;
		} catch (err) {
			if (stopsPass(err)) break;
			logEvent('error', 'summaries.chapter_failed', { chapterId: chapter.id, ...errorFields(err) });
			// Only a stop with chapters still to go.
			if (givesUp(err) && chapter !== chapterRows.at(-1)) {
				stoppedFailing = true;
				break;
			}
		}
	}

	if (ownMeter) await meter.flush();
	return {
		scenes: written,
		chapters: chaptersWritten,
		failed,
		...(signal?.aborted ? { aborted: true } : {}),
		...(capped ? { capped: true, ...spentFields(meter) } : {}),
		...(changed ? { changed } : {}),
		...(unusable ? { unusable } : {}),
		...(noModel ? { noModel: true } : {}),
		...(disabled ? { disabled: true } : {}),
		...(stoppedFailing ? { stoppedFailing: true } : {}),
		...(ownMeter && meter.notApplied ? { capNotApplied: meter.notAppliedMessage } : {})
	};
}
