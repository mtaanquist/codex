import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc, eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	chapters,
	reviewComments,
	reviewSuggestions,
	reviewThreads,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

process.env.APP_SECRET = process.env.APP_SECRET || 'pattern-pass-test-secret';

import type {
	ChatMessage,
	Provider,
	ProviderResponse
} from '../../src/lib/server/llm/providers/types';
import { saveModelPricing, saveAccountLlmConfig } from './llm-seed';

const { saveStoryLlmOverride } = await import('../../src/lib/server/llm/config');
const { reviewStoryScenes } = await import('../../src/lib/server/llm/scene-review');
const { loadReviewRun } = await import('../../src/lib/server/review-runs');
const { estimateStoryReview, wholeBookCheck } = await import('../../src/lib/server/llm/estimate');
const { planBookPass } = await import('../../src/lib/server/llm/pattern-pass');

let pool: pg.Pool;
let db: Database;
let userId: string;
let storyId: string;
let sceneIds: string[];

const MODEL = 'review-model';
const asked = (messages: ChatMessage[]) =>
	messages
		.filter((m) => m.role === 'user')
		.map((m) => m.content)
		.join('\n');
const isSurvey = (m: ChatMessage[]) => asked(m).includes('survey stage of a chapter pattern pass');
const isApply = (m: ChatMessage[]) => asked(m).includes('apply stage of a pattern pass');

// Answers the survey with one pattern across the chapter's first two scenes,
// each apply turn with one suggest_edit for "sighed" in the scene it is shown
// (then plain text), and every scene review with no notes.
function patternProvider(
	onRequest?: (messages: ChatMessage[]) => void | Promise<unknown>,
	opts: {
		editScene?: (shown: string) => string;
		failFor?: () => string;
		surveyIds?: () => string[];
	} = {}
): {
	provider: Provider;
	seen: ChatMessage[][];
} {
	const seen: ChatMessage[][] = [];
	const provider: Provider = {
		async *chatStream() {
			yield { type: 'done' };
		},
		async respond(req): Promise<ProviderResponse> {
			seen.push(req.messages);
			await onRequest?.(req.messages);
			// $1 a request at the tests' price, while what a request is held to
			// before it is sent (its own size) stays a few cents.
			const usage = { promptTokens: 100_000, completionTokens: 0 };
			if (isSurvey(req.messages)) {
				return {
					content: JSON.stringify([
						{
							name: 'Sighing',
							description: 'Characters sigh to show every feeling.',
							sceneIds: opts.surveyIds?.() ?? [sceneIds[0], sceneIds[1], 'invented-id'],
							examples: ['Mara sighed.']
						}
					]),
					toolCalls: [],
					usage
				};
			}
			if (isApply(req.messages)) {
				if (req.messages.some((m) => m.role === 'tool')) {
					return { content: 'done', toolCalls: [], usage };
				}
				const shown = /\(id: ([0-9a-f-]{36})\)/.exec(asked(req.messages))![1];
				if (opts.failFor?.() === shown) throw new Error('Endpoint fell over.');
				const sceneId = opts.editScene?.(shown) ?? shown;
				return {
					content: '',
					toolCalls: [
						{
							id: `e-${sceneId}`,
							name: 'suggest_edit',
							arguments: JSON.stringify({ sceneId, original: 'sighed', replacement: 'paused' })
						}
					],
					usage
				};
			}
			return { content: 'no notes', toolCalls: [], usage };
		},
		async listModels() {
			return [];
		}
	};
	return { provider, seen };
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table assistant_review_runs, review_suggestions, review_comments, review_threads, scenes, chapters, stories, universes, users cascade'
	);
	const [user] = await db
		.insert(users)
		.values({ email: 'p@example.com', displayName: 'Pat', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	userId = user.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'U' })
		.returning({ id: universes.id });
	const [story] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId: userId, title: 'S' })
		.returning({ id: stories.id });
	storyId = story.id;
	const [chapter] = await db
		.insert(chapters)
		.values({ storyId, title: 'One', position: 1 })
		.returning({ id: chapters.id });
	sceneIds = [];
	const bodies = ['Mara sighed. The rain fell.', 'Tom sighed at the door.', 'A quiet morning.'];
	for (const [i, bodyMd] of bodies.entries()) {
		const [scene] = await db
			.insert(scenes)
			.values({
				storyId,
				chapterId: chapter.id,
				globalPosition: i + 1,
				title: `Scene ${i + 1}`,
				bodyMd,
				summaryMd: `Summary ${i + 1}.`
			})
			.returning({ id: scenes.id });
		sceneIds.push(scene.id);
	}
	await saveAccountLlmConfig(db, userId, {
		enabled: true,
		assistantName: '',
		persona: 'balanced',
		endpoint: 'https://api.example.com/v1',
		apiKey: 'sk',
		models: { reviewer: MODEL },
		toolCallBudget: 8
	});
});

afterAll(async () => {
	await pool.end();
});

describe('the chapter pattern pass', () => {
	it('is off unless asked for', async () => {
		const { provider, seen } = patternProvider();
		await reviewStoryScenes(db, { userId, storyId }, { provider });
		expect(seen.some(isSurvey)).toBe(false);
	});

	it('leaves one note per pattern, with edits in each scene linked to it', async () => {
		const { provider, seen } = patternProvider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter' },
			{ provider }
		);

		expect(seen.filter(isSurvey)).toHaveLength(1);
		const threads = await db
			.select({ id: reviewThreads.id, sceneId: reviewThreads.sceneId, body: reviewComments.bodyMd })
			.from(reviewThreads)
			.innerJoin(reviewComments, eq(reviewComments.threadId, reviewThreads.id))
			.where(eq(reviewComments.assistant, true));
		const notes = threads.filter((t) => t.body.startsWith('Pattern note'));
		expect(notes).toHaveLength(1);
		expect(notes[0].sceneId).toBe(sceneIds[0]);
		expect(notes[0].body).toContain('Pattern note (Sighing)');
		expect(notes[0].body).toContain('Shows up in: Scene 1, Scene 2.');

		const edits = await db
			.select({
				sceneId: reviewSuggestions.sceneId,
				patternThreadId: reviewSuggestions.patternThreadId
			})
			.from(reviewSuggestions)
			.orderBy(asc(reviewSuggestions.createdAt));
		expect(edits.map((e) => e.sceneId)).toEqual([sceneIds[0], sceneIds[1]]);
		expect(edits.every((e) => e.patternThreadId === notes[0].id)).toBe(true);
		// The note and its two edits.
		expect(result.notes).toBe(3);
	});

	it('hands each scene review the pattern note as already said', async () => {
		const { provider, seen } = patternProvider();
		await reviewStoryScenes(db, { userId, storyId, patterns: 'chapter' }, { provider });
		const reviews = seen.filter((m) => !isSurvey(m) && !isApply(m));
		expect(reviews).toHaveLength(3);
		for (const messages of reviews) expect(asked(messages)).toContain('Pattern note (Sighing)');
	});

	it('does not report a pattern again while its note is open', async () => {
		const first = patternProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter' },
			{ provider: first.provider }
		);
		const second = patternProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter' },
			{ provider: second.provider }
		);
		expect(asked(second.seen.find(isSurvey)!)).toContain('already have open notes');
		const notes = await db
			.select({ body: reviewComments.bodyMd })
			.from(reviewComments)
			.where(eq(reviewComments.assistant, true));
		expect(notes.filter((n) => n.body.startsWith('Pattern note'))).toHaveLength(1);
	});

	it('resumes a stopped run without surveying again or repeating an edit', async () => {
		const controller = new AbortController();
		let applies = 0;
		const first = patternProvider((messages) => {
			if (isApply(messages) && !messages.some((m) => m.role === 'tool')) {
				applies += 1;
				if (applies === 2) controller.abort();
			}
		});
		const stopped = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'resume-1', signal: controller.signal },
			{ provider: first.provider }
		);
		expect(stopped.aborted).toBe(true);
		// The note and the first scene's fix were staged before the stop.
		expect(stopped.notes).toBeGreaterThanOrEqual(2);
		const saved = await loadReviewRun(db, 'resume-1');
		expect(saved?.patterns?.[0].surveyed).toBe(true);

		const second = patternProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'resume-1' },
			{ provider: second.provider }
		);
		expect(second.seen.some(isSurvey)).toBe(false);
		const edits = await db.select({ sceneId: reviewSuggestions.sceneId }).from(reviewSuggestions);
		expect(edits.map((e) => e.sceneId).sort()).toEqual([sceneIds[0], sceneIds[1]].sort());
		const notes = await db
			.select({ body: reviewComments.bodyMd })
			.from(reviewComments)
			.where(eq(reviewComments.assistant, true));
		expect(notes.filter((n) => n.body.startsWith('Pattern note'))).toHaveLength(1);
	});

	it('stops at the spend cap before the edits', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { reviewer: MODEL },
			toolCallBudget: 8,
			spendCapUsd: 0.5
		});
		await saveModelPricing(db, userId, { [MODEL]: { prompt: 0.00001, completion: 0 } });
		const { provider, seen } = patternProvider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter' },
			{ provider }
		);
		expect(result.capped).toBe(true);
		expect(seen).toHaveLength(1);
		expect(isSurvey(seen[0])).toBe(true);
	});

	it('stops before an edit request that could pass the cap, as capped (#1331)', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { reviewer: MODEL },
			toolCallBudget: 8,
			// The survey's $1 leaves a tenth of a cent, less than any request.
			spendCapUsd: 1.001
		});
		await saveModelPricing(db, userId, { [MODEL]: { prompt: 0.00001, completion: 0 } });
		const { provider, seen } = patternProvider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter' },
			{ provider }
		);
		expect(result.capped).toBe(true);
		expect(seen).toHaveLength(1);
		expect(isSurvey(seen[0])).toBe(true);
		expect(result.failures).toHaveLength(0);
	});

	it('counts the edit a fix round staged before the cap stopped it (#2190)', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { reviewer: MODEL },
			toolCallBudget: 8,
			// The survey and the first fix round spend $2; the round after is held.
			spendCapUsd: 2.001
		});
		await saveModelPricing(db, userId, { [MODEL]: { prompt: 0.00001, completion: 0 } });
		const { provider, seen } = patternProvider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter' },
			{ provider }
		);
		expect(result.capped).toBe(true);
		expect(seen.map(isApply)).toEqual([false, true]);
		const edits = await db
			.select({ id: reviewSuggestions.id })
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.sceneId, sceneIds[0]));
		expect(edits).toHaveLength(1);
		// The pattern note and the edit staged before the hold.
		expect(result.notes).toBe(2);
	});

	it('counts the edit a fix round staged before it failed', async () => {
		// Scene 1's round stages its edit, then the request after it fails.
		const { provider } = patternProvider((messages) => {
			if (
				isApply(messages) &&
				messages.some((m) => m.role === 'tool') &&
				asked(messages).includes(`(id: ${sceneIds[0]})`)
			) {
				throw new Error('Endpoint fell over.');
			}
		});
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter' },
			{ provider }
		);
		expect(result.failures.some((f) => f.sceneId === sceneIds[0])).toBe(true);
		const edits = await db.select({ id: reviewSuggestions.id }).from(reviewSuggestions);
		expect(edits).toHaveLength(2);
		// The pattern note and both edits, the failed round's included.
		expect(result.notes).toBe(3);
	});

	it('shows a continued fix round the edits the stopped one staged', async () => {
		const capTo = async (spendCapUsd: number) => {
			await saveAccountLlmConfig(db, userId, {
				enabled: true,
				assistantName: '',
				persona: 'balanced',
				endpoint: 'https://api.example.com/v1',
				apiKey: 'sk',
				models: { reviewer: MODEL },
				toolCallBudget: 8,
				spendCapUsd
			});
			await saveModelPricing(db, userId, { [MODEL]: { prompt: 0.00001, completion: 0 } });
		};
		// Held after the first fix round staged its edit in scene 1.
		await capTo(2.001);
		const first = patternProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'dup-1' },
			{ provider: first.provider }
		);

		await capTo(100);
		const second = patternProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'dup-2' },
			{ provider: second.provider }
		);
		// The recorded messages grow as a turn goes on; asked reads the user turn.
		const applies = second.seen.filter(isApply);
		const again = applies.find((m) => asked(m).includes(`(id: ${sceneIds[0]})`));
		expect(again && asked(again)).toContain('You already staged these edits in this scene');
		expect(again && asked(again)).toContain('- replace "sighed" with "paused"');
		const other = applies.find((m) => asked(m).includes(`(id: ${sceneIds[1]})`));
		expect(other && asked(other)).not.toContain('already staged');
	});

	it('shows a continued fix round the edits the writer turned down', async () => {
		const capTo = async (spendCapUsd: number) => {
			await saveAccountLlmConfig(db, userId, {
				enabled: true,
				assistantName: '',
				persona: 'balanced',
				endpoint: 'https://api.example.com/v1',
				apiKey: 'sk',
				models: { reviewer: MODEL },
				toolCallBudget: 8,
				spendCapUsd
			});
			await saveModelPricing(db, userId, { [MODEL]: { prompt: 0.00001, completion: 0 } });
		};
		await capTo(2.001);
		const first = patternProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'rej-1' },
			{ provider: first.provider }
		);
		// The writer puts back the edit staged before the hold, after accepting
		// it in their own wording: the proposal is what was turned down.
		await db
			.update(reviewSuggestions)
			.set({ status: 'rejected', replacement: 'halted', proposedReplacement: 'paused' })
			.where(eq(reviewSuggestions.sceneId, sceneIds[0]));

		await capTo(100);
		const second = patternProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'rej-2' },
			{ provider: second.provider }
		);
		const again = second.seen
			.filter(isApply)
			.find((m) => asked(m).includes(`(id: ${sceneIds[0]})`));
		expect(again && asked(again)).toContain('The writer turned down these edits in this scene');
		expect(again && asked(again)).toContain('- replace "sighed" with "paused"');
		expect(again && asked(again)).not.toContain('already staged');
		expect(again && asked(again)).not.toContain('halted');
	});

	it('continues a capped run under a new job without surveying again', async () => {
		const capTo = async (spendCapUsd: number) => {
			await saveAccountLlmConfig(db, userId, {
				enabled: true,
				assistantName: '',
				persona: 'balanced',
				endpoint: 'https://api.example.com/v1',
				apiKey: 'sk',
				models: { reviewer: MODEL },
				toolCallBudget: 8,
				spendCapUsd
			});
			await saveModelPricing(db, userId, { [MODEL]: { prompt: 0.00001, completion: 0 } });
		};
		await capTo(0.5);
		const first = patternProvider();
		const capped = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'cap-1' },
			{ provider: first.provider }
		);
		expect(capped.capped).toBe(true);

		await capTo(100);
		const second = patternProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'cap-2' },
			{ provider: second.provider }
		);
		expect(second.seen.some(isSurvey)).toBe(false);
		const edits = await db.select({ sceneId: reviewSuggestions.sceneId }).from(reviewSuggestions);
		expect(edits.map((e) => e.sceneId).sort()).toEqual([sceneIds[0], sceneIds[1]].sort());
		const notes = await db
			.select({ body: reviewComments.bodyMd })
			.from(reviewComments)
			.where(eq(reviewComments.assistant, true));
		expect(notes.filter((n) => n.body.startsWith('Pattern note'))).toHaveLength(1);
	});

	it('records a failed fix and carries on with the next scene and the scene reviews', async () => {
		const { provider, seen } = patternProvider(undefined, { failFor: () => sceneIds[0] });
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter' },
			{ provider }
		);
		expect(result.failures.some((f) => f.sceneId === sceneIds[0])).toBe(true);
		const edits = await db.select({ sceneId: reviewSuggestions.sceneId }).from(reviewSuggestions);
		expect(edits.map((e) => e.sceneId)).toEqual([sceneIds[1]]);
		const reviews = seen.filter((m) => !isSurvey(m) && !isApply(m));
		for (const messages of reviews) expect(asked(messages)).toContain('Pattern note (Sighing)');
	});

	it('stops asking for fixes after three in a row fail, and still reviews the scenes (#2798)', async () => {
		for (let i = 0; i < 2; i++) {
			const [{ chapterId }] = await db.select({ chapterId: scenes.chapterId }).from(scenes);
			const [scene] = await db
				.insert(scenes)
				.values({ storyId, chapterId, globalPosition: 5 + i, bodyMd: 'Ana sighed.' })
				.returning({ id: scenes.id });
			sceneIds.push(scene.id);
		}
		const { provider, seen } = patternProvider(
			(messages) => {
				if (isApply(messages)) throw new Error('Endpoint returned 401: no');
			},
			{ surveyIds: () => sceneIds }
		);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter' },
			{ provider }
		);
		expect(seen.filter(isApply)).toHaveLength(3);
		expect(result).toMatchObject({ reviewed: 5, total: 5 });
		expect(result.stoppedFailing).toBeUndefined();
		expect(result.failures.at(-1)?.message).toContain('search for repeated habits stopped');
	});

	it('asks for fixes against the scene as it reads now, and skips one deleted since', async () => {
		// The writer edits one scene and deletes another while the survey runs.
		const { provider, seen } = patternProvider(async (messages) => {
			if (!isSurvey(messages)) return;
			await db
				.update(scenes)
				.set({ bodyMd: 'Mara sighed, then laughed. The rain had stopped.' })
				.where(eq(scenes.id, sceneIds[0]));
			await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, sceneIds[1]));
		});
		await reviewStoryScenes(db, { userId, storyId, patterns: 'chapter' }, { provider });
		const applies = seen.filter(isApply);
		expect(applies.length).toBeGreaterThan(0);
		for (const messages of applies) {
			expect(asked(messages)).toContain('Mara sighed, then laughed. The rain had stopped.');
			expect(asked(messages)).not.toContain('The rain fell.');
			expect(asked(messages)).not.toContain(sceneIds[1]);
		}
		const edits = await db.select({ sceneId: reviewSuggestions.sceneId }).from(reviewSuggestions);
		expect(edits.map((e) => e.sceneId)).toEqual([sceneIds[0]]);
	});

	// Grows the chapter to this many scenes, every one of them with the habit.
	async function sighingChapter(total: number) {
		const [{ chapterId }] = await db
			.select({ chapterId: scenes.chapterId })
			.from(scenes)
			.where(eq(scenes.id, sceneIds[0]));
		await db.update(scenes).set({ bodyMd: 'Ana sighed.' }).where(eq(scenes.id, sceneIds[2]));
		const added = await db
			.insert(scenes)
			.values(
				Array.from({ length: total - sceneIds.length }, (_, i) => ({
					storyId,
					chapterId,
					globalPosition: sceneIds.length + i + 1,
					title: `Scene ${sceneIds.length + i + 1}`,
					bodyMd: 'Someone sighed.',
					summaryMd: 'Summary.'
				}))
			)
			.returning({ id: scenes.id, position: scenes.globalPosition });
		added.sort((a, b) => a.position - b.position);
		sceneIds.push(...added.map((row) => row.id));
	}

	// A pass over a chapter where every scene has the habit and the writer
	// deletes the second scene while the survey runs.
	async function passWithSceneDeletedMidSurvey(total: number) {
		await sighingChapter(total);
		const { provider } = patternProvider(
			async (messages) => {
				if (!isSurvey(messages)) return;
				await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, sceneIds[1]));
			},
			{ surveyIds: () => sceneIds }
		);
		await reviewStoryScenes(db, { userId, storyId, patterns: 'chapter' }, { provider });
		const [note] = (
			await db
				.select({ body: reviewComments.bodyMd })
				.from(reviewComments)
				.where(eq(reviewComments.assistant, true))
		).filter((n) => n.body.startsWith('Pattern note'));
		const edits = await db.select({ sceneId: reviewSuggestions.sceneId }).from(reviewSuggestions);
		return { note: note.body, fixed: new Set(edits.map((e) => e.sceneId)) };
	}

	it('says "first 25" by the scenes that still exist, and fixes that many', async () => {
		const { note, fixed } = await passWithSceneDeletedMidSurvey(27);
		expect(note).toContain('Fixes are suggested in the first 25 of those scenes.');
		expect(note).not.toContain('Scene 2,');
		// The deleted scene takes no place: the 26th live scene is the first left out.
		const expected = sceneIds.filter((_, i) => i !== 1 && i !== 26);
		expect([...fixed].sort()).toEqual([...expected].sort());
	});

	it('leaves the "first 25" line out when 25 scenes are left after a deletion', async () => {
		const { note, fixed } = await passWithSceneDeletedMidSurvey(26);
		expect(note).not.toContain('Fixes are suggested in the first');
		expect(fixed.size).toBe(25);
	});

	it('sends no fix request for a scene emptied since the run started', async () => {
		const { provider, seen } = patternProvider(async (messages) => {
			if (!isSurvey(messages)) return;
			await db.update(scenes).set({ bodyMd: ' \n' }).where(eq(scenes.id, sceneIds[1]));
		});
		await reviewStoryScenes(db, { userId, storyId, patterns: 'chapter' }, { provider });
		const applies = seen.filter(isApply).map(asked);
		expect(applies.length).toBeGreaterThan(0);
		expect(applies.some((text) => text.includes(sceneIds[1]))).toBe(false);
	});

	it('drops a habit quietly when every scene it showed in is gone', async () => {
		const { provider, seen } = patternProvider(async (messages) => {
			if (!isSurvey(messages)) return;
			await db.update(scenes).set({ bodyMd: '' }).where(eq(scenes.id, sceneIds[0]));
			await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, sceneIds[1]));
		});
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter' },
			{ provider }
		);
		expect(seen.filter(isApply)).toHaveLength(0);
		expect(result.failures.filter((f) => f.message.includes('could not be left'))).toEqual([]);
		expect(await db.select({ id: reviewThreads.id }).from(reviewThreads)).toHaveLength(0);
	});

	it('leaves the note and its fixes when a dropped habit is restored before the run goes on', async () => {
		const controller = new AbortController();
		const first = patternProvider(async (messages) => {
			if (isSurvey(messages)) {
				await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, sceneIds[0]));
				await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, sceneIds[1]));
			} else if (!isApply(messages)) controller.abort();
		});
		const stopped = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'dropped-1', signal: controller.signal },
			{ provider: first.provider }
		);
		expect(stopped.aborted).toBe(true);
		expect(await db.select({ id: reviewThreads.id }).from(reviewThreads)).toHaveLength(0);
		await db.update(scenes).set({ deletedAt: null });

		const second = patternProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'dropped-1' },
			{ provider: second.provider }
		);
		expect(second.seen.some(isSurvey)).toBe(false);
		// The note is not left without the fixes it describes.
		expect(await db.select({ id: reviewThreads.id }).from(reviewThreads)).toHaveLength(1);
		const edits = await db.select({ sceneId: reviewSuggestions.sceneId }).from(reviewSuggestions);
		expect(edits.map((e) => e.sceneId).sort()).toEqual([sceneIds[0], sceneIds[1]].sort());
	});

	it('fixes only the scenes the note lists when the run is continued', async () => {
		const controller = new AbortController();
		const first = patternProvider(async (messages) => {
			if (isSurvey(messages)) {
				await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, sceneIds[1]));
			} else if (!isApply(messages)) controller.abort();
		});
		const stopped = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'restore-1', signal: controller.signal },
			{ provider: first.provider }
		);
		expect(stopped.aborted).toBe(true);
		await db.update(scenes).set({ deletedAt: null }).where(eq(scenes.id, sceneIds[1]));

		const second = patternProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'restore-1' },
			{ provider: second.provider }
		);
		expect(second.seen.some(isSurvey)).toBe(false);
		// The note was left while the second scene was in the trash, so it does
		// not list it, and the restored scene gets no fix.
		const edits = await db.select({ sceneId: reviewSuggestions.sceneId }).from(reviewSuggestions);
		expect(edits.map((e) => e.sceneId)).toEqual([sceneIds[0]]);
	});

	it('keeps each fix in the scene it was asked about', async () => {
		const { provider } = patternProvider(undefined, { editScene: () => sceneIds[1] });
		await reviewStoryScenes(db, { userId, storyId, patterns: 'chapter' }, { provider });
		const edits = await db.select({ sceneId: reviewSuggestions.sceneId }).from(reviewSuggestions);
		// The apply turn for scene 1 aimed at scene 2 and was refused.
		expect(edits.map((e) => e.sceneId)).toEqual([sceneIds[1]]);
	});

	it('stops asking for fixes once the writer resolves the note mid-run', async () => {
		let applies = 0;
		const { provider } = patternProvider(async (messages) => {
			if (!isApply(messages) || messages.some((m) => m.role === 'tool')) return;
			applies += 1;
			// The writer resolves the note while the first fix is being asked for.
			if (applies === 1) await db.update(reviewThreads).set({ resolvedAt: new Date() });
		});
		await reviewStoryScenes(db, { userId, storyId, patterns: 'chapter' }, { provider });
		// Two scenes carry the habit; the second is never asked about.
		expect(applies).toBe(1);
	});

	it('gives no more fixes to a note the writer resolved before the run went on', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { reviewer: MODEL },
			toolCallBudget: 8,
			spendCapUsd: 0.5
		});
		await saveModelPricing(db, userId, { [MODEL]: { prompt: 0.00001, completion: 0 } });
		const first = patternProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'closed-1' },
			{ provider: first.provider }
		);
		await db.update(reviewThreads).set({ resolvedAt: new Date() });

		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { reviewer: MODEL },
			toolCallBudget: 8,
			spendCapUsd: 1000
		});
		const second = patternProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'chapter', jobId: 'closed-2' },
			{ provider: second.provider }
		);
		expect(second.seen.some(isApply)).toBe(false);
		expect(await db.select().from(reviewSuggestions)).toHaveLength(0);
		const reviews = second.seen.filter((m) => !isSurvey(m) && !isApply(m));
		for (const messages of reviews) expect(asked(messages)).not.toContain('Pattern note (Sighing)');
	});
});

describe('the chapter names a whole-book pass sends', () => {
	it('names untitled chapters as the story shows them', async () => {
		await db
			.update(chapters)
			.set({ title: null, role: 'prologue' })
			.where(eq(chapters.storyId, storyId));
		const [regular] = await db
			.insert(chapters)
			.values({ storyId, title: '  ', position: 2 })
			.returning({ id: chapters.id });
		const [one] = await db.select().from(chapters).where(eq(chapters.position, 1));
		// An empty chapter takes no number, so the regular one holds a scene.
		await db.update(scenes).set({ chapterId: regular.id }).where(eq(scenes.id, sceneIds[1]));
		const { unit } = await planBookPass(db, {
			userId,
			storyId,
			scenes: [
				{ id: sceneIds[0], title: 'A', bodyMd: 'a', chapterId: one.id },
				{ id: sceneIds[1], title: 'B', bodyMd: 'b', chapterId: regular.id }
			],
			contextWindow: 100_000,
			budgetTokens: 10_000,
			replyTokens: 1000
		});
		expect(unit.scenes.map((scene) => scene.chapterTitle)).toEqual(['Prologue', 'Chapter 1']);
	});
});

describe('the whole-book pattern pass', () => {
	const isBookSurvey = (m: ChatMessage[]) => asked(m).includes('whole-book pattern pass');

	// Answers a survey with one pattern over the scenes it was shown that sigh,
	// and an apply turn with one edit, as above.
	function bookProvider(failSurvey?: (text: string, n: number) => boolean): {
		provider: Provider;
		seen: ChatMessage[][];
	} {
		let surveys = 0;
		const seen: ChatMessage[][] = [];
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req): Promise<ProviderResponse> {
				seen.push(req.messages);
				const text = asked(req.messages);
				if (isBookSurvey(req.messages)) {
					surveys += 1;
					if (failSurvey?.(text, surveys)) throw new Error('Context length exceeded.');
					const ids = [...text.matchAll(/\(id: ([0-9a-f-]{36})\)\n([^\n]*)/g)]
						.filter((m) => m[2].includes('sighed'))
						.map((m) => m[1]);
					return {
						content: JSON.stringify(
							ids.length
								? [
										{
											name: 'Sighing',
											description: 'Sighs everywhere.',
											sceneIds: ids,
											examples: []
										}
									]
								: []
						),
						toolCalls: [],
						usage: { promptTokens: 100_000, completionTokens: 0 }
					};
				}
				if (isApply(req.messages) && !req.messages.some((m) => m.role === 'tool')) {
					const sceneId = /\(id: ([0-9a-f-]{36})\)/.exec(text)![1];
					return {
						content: '',
						toolCalls: [
							{
								id: `e-${sceneId}`,
								name: 'suggest_edit',
								arguments: JSON.stringify({ sceneId, original: 'sighed', replacement: 'paused' })
							}
						]
					};
				}
				return { content: 'no notes', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		return { provider, seen };
	}

	async function addSecondChapter() {
		const [chapter] = await db
			.insert(chapters)
			.values({ storyId, title: 'Two', position: 2 })
			.returning({ id: chapters.id });
		for (const [i, bodyMd] of ['Ana sighed loudly.', 'Ben sighed twice.'].entries()) {
			const [scene] = await db
				.insert(scenes)
				.values({
					storyId,
					chapterId: chapter.id,
					globalPosition: 10 + i,
					title: `Two ${i + 1}`,
					bodyMd,
					summaryMd: 'Summary.'
				})
				.returning({ id: scenes.id });
			sceneIds.push(scene.id);
		}
	}

	async function windowOf(tokens: number) {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { reviewer: MODEL },
			toolCallBudget: 8,
			modelContextManual: { [MODEL]: tokens }
		});
	}

	async function patternNotes() {
		return (
			await db
				.select({
					sceneId: reviewThreads.sceneId,
					body: reviewComments.bodyMd,
					id: reviewThreads.id
				})
				.from(reviewThreads)
				.innerJoin(reviewComments, eq(reviewComments.threadId, reviewThreads.id))
				.where(eq(reviewComments.assistant, true))
		).filter((n) => n.body.startsWith('Pattern note'));
	}

	it('reads a book that fits in one request and links fixes across chapters', async () => {
		await addSecondChapter();
		await windowOf(1_000_000);
		const { provider, seen } = bookProvider();
		await reviewStoryScenes(db, { userId, storyId, patterns: 'book' }, { provider });

		const surveys = seen.filter(isBookSurvey);
		expect(surveys).toHaveLength(1);
		expect(asked(surveys[0])).toContain('## One');
		expect(asked(surveys[0])).toContain('## Two');
		const notes = await patternNotes();
		expect(notes).toHaveLength(1);
		expect(notes[0].sceneId).toBe(sceneIds[0]);
		expect(notes[0].body).toContain('Shows up in: One, Two.');
		const edits = await db
			.select({ sceneId: reviewSuggestions.sceneId, link: reviewSuggestions.patternThreadId })
			.from(reviewSuggestions);
		expect(edits.map((e) => e.sceneId).sort()).toEqual(
			[sceneIds[0], sceneIds[1], sceneIds[3], sceneIds[4]].sort()
		);
		expect(edits.every((e) => e.link === notes[0].id)).toBe(true);
	});

	it('sends nothing more once the story is muted mid-run (#1322)', async () => {
		await addSecondChapter();
		await windowOf(1_000_000);
		const { provider, seen } = bookProvider();
		const muting: Provider = {
			...provider,
			async respond(...args) {
				const reply = await provider.respond(...args);
				if (seen.length === 1) await saveStoryLlmOverride(db, storyId, { enabled: false });
				return reply;
			}
		};
		await reviewStoryScenes(db, { userId, storyId, patterns: 'book' }, { provider: muting }).catch(
			() => undefined
		);
		// The survey that was in flight, and nothing after it.
		expect(seen).toHaveLength(1);
		expect(isBookSurvey(seen[0])).toBe(true);
	});

	it('goes chapter by chapter when the book does not fit, carrying patterns forward', async () => {
		await addSecondChapter();
		// Long enough that the book overruns the share, short enough that each
		// scene's fix request still fits.
		await pool.query(`update scenes set body_md = body_md || repeat(' And so on.', 1300)`);
		await windowOf(20000);
		const { provider, seen } = bookProvider();
		await reviewStoryScenes(db, { userId, storyId, patterns: 'book' }, { provider });

		const surveys = seen.filter(isBookSurvey);
		expect(surveys.length).toBeGreaterThan(1);
		const later = surveys.filter((m) => asked(m).includes('Two 1'));
		expect(later.length).toBeGreaterThan(0);
		expect(asked(later[0])).toContain('- Sighing: Sighs everywhere.');
		const notes = await patternNotes();
		expect(notes).toHaveLength(1);
		expect(notes[0].body).toContain('Shows up in: One, Two.');
		const edits = await db.select({ sceneId: reviewSuggestions.sceneId }).from(reviewSuggestions);
		expect(edits).toHaveLength(4);
	});

	it('looks at the chapter alone when a chapter review asks for the whole book', async () => {
		await addSecondChapter();
		await windowOf(1_000_000);
		const chapterId = (
			await db
				.select({ chapterId: scenes.chapterId })
				.from(scenes)
				.where(eq(scenes.id, sceneIds[0]))
		)[0].chapterId!;
		const { provider, seen } = bookProvider();
		await reviewStoryScenes(db, { userId, storyId, chapterId, patterns: 'book' }, { provider });
		expect(seen.some(isBookSurvey)).toBe(false);
		expect(seen.some(isSurvey)).toBe(true);
	});

	it('is offered by window: fits, chapters, or not at all', async () => {
		await windowOf(1_000_000);
		expect(await wholeBookCheck(db, { userId, storyId })).toBe('fits');
		await windowOf(400);
		expect(await wholeBookCheck(db, { userId, storyId })).toBe('chapters');
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { reviewer: MODEL },
			toolCallBudget: 8,
			modelContextManual: {}
		});
		expect(await wholeBookCheck(db, { userId, storyId })).toBe('unavailable');
	});

	it('prices the whole-book survey in the estimate and says how it reads', async () => {
		await addSecondChapter();
		await windowOf(1_000_000);
		const estimate = await estimateStoryReview(db, { userId, storyId, patterns: 'book' });
		expect(estimate.wholeBook).toBe('fits');
		expect(estimate.lines.map((l) => l.label)).toContain(
			'Reading the whole book for repeated habits'
		);
	});

	it('is left out of the estimate and the offer when the endpoint cannot call tools', async () => {
		await addSecondChapter();
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { reviewer: MODEL },
			toolCallBudget: 8,
			modelContextManual: { [MODEL]: 1_000_000 },
			supportsTools: false
		});
		expect(await wholeBookCheck(db, { userId, storyId })).toBe('unavailable');
		const estimate = await estimateStoryReview(db, { userId, storyId, patterns: 'book' });
		expect(estimate.wholeBook).toBeUndefined();
		expect(estimate.lines.map((l) => l.label).join(' ')).not.toContain('habits');
	});

	it('falls back to the chapters when the single request over the book fails', async () => {
		await addSecondChapter();
		await windowOf(1_000_000);
		const whole = (text: string) => text.includes('## One') && text.includes('## Two');
		const { provider, seen } = bookProvider(whole);
		const result = await reviewStoryScenes(db, { userId, storyId, patterns: 'book' }, { provider });
		// The whole-book request failed, then one survey per chapter.
		const surveys = seen.filter(isBookSurvey).map(asked);
		expect(surveys.filter(whole).length).toBeGreaterThan(0);
		expect(surveys.filter((t) => !whole(t))).toHaveLength(2);
		expect(await patternNotes()).toHaveLength(1);
		expect(result.failures.some((f) => f.message.includes('repeated habits'))).toBe(false);
	});

	it('searches the book when a run that found the endpoint down is carried on', async () => {
		await addSecondChapter();
		// Whether the book goes in one request (then falls back) or by chapter.
		for (const window of [1_000_000, 20_000]) {
			if (window === 20_000) {
				await pool.query('truncate table assistant_review_runs, review_threads cascade');
				await pool.query(`update scenes set body_md = body_md || repeat(' And so on.', 1300)`);
			}
			await windowOf(window);
			const run = (jobId: string, provider: Provider) =>
				reviewStoryScenes(db, { userId, storyId, patterns: 'book', jobId }, { provider });
			const down: Provider = {
				...bookProvider().provider,
				async respond() {
					throw new Error('Endpoint returned 401: no');
				}
			};
			expect(await run(`down-${window}`, down)).toMatchObject({ stoppedFailing: true });
			const { provider } = bookProvider();
			const carried = await run(`up-${window}`, provider);
			expect(carried).toMatchObject({ reviewed: 5, failures: [] });
			expect(await patternNotes()).toHaveLength(1);
			const saved = await loadReviewRun(db, `up-${window}`);
			expect(saved?.patterns).toMatchObject([{ surveyed: true }]);
		}
	});

	it('searches the chapters an outage kept back, and drops the failures it made good', async () => {
		await addSecondChapter();
		await windowOf(20_000);
		await pool.query(`update scenes set body_md = body_md || repeat(' And so on.', 1300)`);
		const run = (jobId: string, provider: Provider) =>
			reviewStoryScenes(db, { userId, storyId, patterns: 'book', jobId }, { provider });
		// The first chapter is searched, then the endpoint goes down.
		const first = bookProvider();
		let calls = 0;
		const goingDown: Provider = {
			...first.provider,
			async respond(...args) {
				if (isBookSurvey(args[0].messages) && calls++ === 0) return first.provider.respond(...args);
				throw new Error('Endpoint returned 401: no');
			}
		};
		expect(await run('goes-down', goingDown)).toMatchObject({ stoppedFailing: true, reviewed: 0 });
		const up = bookProvider();
		expect(await run('carried', up.provider)).toMatchObject({ reviewed: 5, failures: [] });
		// Only the three parts not searched yet are.
		expect(first.seen.filter(isBookSurvey)).toHaveLength(1);
		expect(up.seen.filter(isBookSurvey)).toHaveLength(3);
		expect(await patternNotes()).toHaveLength(1);
	});

	it('records a chapter whose survey fails and carries on with the next', async () => {
		await addSecondChapter();
		await pool.query(`update scenes set body_md = body_md || repeat(' And so on.', 1300)`);
		await windowOf(20000);
		const { provider } = bookProvider((text) => text.includes('### Scene 1 '));
		const result = await reviewStoryScenes(db, { userId, storyId, patterns: 'book' }, { provider });
		expect(result.failures.some((f) => f.message.includes('skipped "One"'))).toBe(true);
		const notes = await patternNotes();
		expect(notes).toHaveLength(1);
		expect(notes[0].sceneId).toBe(sceneIds[3]);
	});

	it('resumes a capped chapter-by-chapter survey from the next chapter', async () => {
		await addSecondChapter();
		await pool.query(`update scenes set body_md = body_md || repeat(' And so on.', 900)`);
		const configure = async (spendCapUsd: number) => {
			await saveAccountLlmConfig(db, userId, {
				enabled: true,
				assistantName: '',
				persona: 'balanced',
				endpoint: 'https://api.example.com/v1',
				apiKey: 'sk',
				models: { reviewer: MODEL },
				toolCallBudget: 8,
				modelContextManual: { [MODEL]: 20000 },
				spendCapUsd
			});
			await saveModelPricing(db, userId, { [MODEL]: { prompt: 0.00001, completion: 0 } });
		};
		await configure(0.5);
		const first = bookProvider();
		const capped = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'book', jobId: 'book-1' },
			{ provider: first.provider }
		);
		expect(capped.capped).toBe(true);
		expect(first.seen.filter(isBookSurvey)).toHaveLength(1);

		await configure(1000);
		const second = bookProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'book', jobId: 'book-2' },
			{ provider: second.provider }
		);
		const surveys = second.seen.filter(isBookSurvey);
		expect(surveys).toHaveLength(1);
		expect(asked(surveys[0])).toContain('Two 1');
		expect(asked(surveys[0])).not.toContain('### Scene 1 ');
		const notes = await patternNotes();
		expect(notes).toHaveLength(1);
		expect(notes[0].body).toContain('Shows up in: One, Two.');
	});

	it('resumes by chapter, not by count, when a chapter was added in front', async () => {
		await addSecondChapter();
		await pool.query(`update scenes set body_md = body_md || repeat(' And so on.', 900)`);
		const configure = async (spendCapUsd: number) => {
			await saveAccountLlmConfig(db, userId, {
				enabled: true,
				assistantName: '',
				persona: 'balanced',
				endpoint: 'https://api.example.com/v1',
				apiKey: 'sk',
				models: { reviewer: MODEL },
				toolCallBudget: 8,
				modelContextManual: { [MODEL]: 20000 },
				spendCapUsd
			});
			await saveModelPricing(db, userId, { [MODEL]: { prompt: 0.00001, completion: 0 } });
		};
		await configure(0.5);
		const capped = await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'book', jobId: 'front-1' },
			{ provider: bookProvider().provider }
		);
		expect(capped.capped).toBe(true);

		// A prologue goes in ahead of the chapter already surveyed.
		const [chapter] = await db
			.insert(chapters)
			.values({ storyId, title: 'Zero', position: 0 })
			.returning({ id: chapters.id });
		await db.insert(scenes).values({
			storyId,
			chapterId: chapter.id,
			globalPosition: 0,
			title: 'Zero 1',
			bodyMd: 'Cal sighed.' + ' And so on.'.repeat(900),
			summaryMd: 'Summary.'
		});

		await configure(1000);
		const second = bookProvider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, patterns: 'book', jobId: 'front-2' },
			{ provider: second.provider }
		);
		const surveys = second.seen.filter(isBookSurvey).map(asked);
		expect(surveys.some((text) => text.includes('### Zero 1 '))).toBe(true);
		expect(surveys.some((text) => text.includes('### Two 1 '))).toBe(true);
		expect(surveys.some((text) => text.includes('### Scene 1 '))).toBe(false);
	});

	it('does not send the whole book again after an unreadable reply', async () => {
		await addSecondChapter();
		await windowOf(1_000_000);
		const whole = (text: string) => text.includes('## One') && text.includes('## Two');
		const seen: ChatMessage[][] = [];
		const inner = bookProvider().provider;
		const provider: Provider = {
			...inner,
			async respond(req, conn, http, signal) {
				if (isBookSurvey(req.messages) && whole(asked(req.messages))) {
					seen.push(req.messages);
					return { content: 'Here are my thoughts, in prose.', toolCalls: [] };
				}
				return inner.respond(req, conn, http, signal);
			}
		};
		await reviewStoryScenes(db, { userId, storyId, patterns: 'book' }, { provider });
		expect(seen).toHaveLength(1);
		expect(await patternNotes()).toHaveLength(1);
	});

	it('skips the pass when the endpoint cannot call tools', async () => {
		await addSecondChapter();
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { reviewer: MODEL },
			toolCallBudget: 8,
			modelContextManual: { [MODEL]: 1_000_000 },
			supportsTools: false
		});
		const { provider, seen } = bookProvider();
		await reviewStoryScenes(db, { userId, storyId, patterns: 'book' }, { provider });
		expect(seen.some(isBookSurvey)).toBe(false);
	});
});

// #1674: a run reads the language, the preferences and the style notes once when
// it opens, so an edit made while it runs reaches neither the story frame nor
// the pattern pass.
describe('settings read when the run opens', () => {
	it('keeps them for the frame and the pattern pass when they change mid-run', async () => {
		await db
			.update(stories)
			.set({
				language: 'en-GB',
				styleNotes: 'Spare and terse.',
				assistantNotes: 'Keep the serial commas.'
			})
			.where(eq(stories.id, storyId));
		await db.update(users).set({ nativeLanguage: 'da' }).where(eq(users.id, userId));
		// A stale summary, so the run asks for one before the frame and the pass.
		await db.update(scenes).set({ summaryMd: null }).where(eq(scenes.id, sceneIds[2]));
		const { provider, seen } = patternProvider(async (messages) => {
			if (!asked(messages).includes('Summarise')) return;
			await db
				.update(stories)
				.set({
					language: 'da',
					styleNotes: 'Lush and ornate.',
					assistantNotes: 'Drop the serial commas.'
				})
				.where(eq(stories.id, storyId));
		});
		await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['prose'], patterns: 'chapter' },
			{ provider }
		);

		const system = (messages: ChatMessage[]) =>
			messages
				.filter((m) => m.role === 'system')
				.map((m) => m.content)
				.join('\n');
		const survey = seen.find(isSurvey);
		const apply = seen.find(isApply);
		const reviews = seen.filter(
			(m) => !isSurvey(m) && !isApply(m) && !asked(m).includes('Summarise')
		);
		expect(survey && apply).toBeTruthy();
		expect(reviews).toHaveLength(3);
		for (const messages of [survey!, ...reviews]) {
			expect(system(messages)).toContain('Spare and terse.');
			expect(system(messages)).not.toContain('Lush and ornate.');
		}
		expect(asked(survey!)).toContain('Keep the serial commas.');
		expect(asked(survey!)).not.toContain('Drop the serial commas.');
		// The native-language hint holds only while the story is in another language.
		expect(asked(survey!)).toContain("The writer's native language is Danish.");
		expect(asked(apply!)).toContain('The story is written in British English.');
		expect(asked(apply!)).not.toContain('The story is written in Danish.');
	});
});
